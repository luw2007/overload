import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { createWork, getAttention, getAttentionMaterial, getWork, upsertAttention } from "../control/store";
import { consumeDecision, getTarget, registerTarget } from "../decision-bot/mailbox";
import { reconcileProactiveOutbox } from "../proactive/outbox-bridge";
import { ProactiveStore } from "../proactive/store";
import { sanitizeOutboundCardPayload, stripPrivateLinesForOutbound } from "../proactive/privacy-strip";
import { loadProactiveConfig } from "../proactive/types";
import { GRANT_ITEM_PREFIX } from "./grant-cards";
import { replyAnchor } from "./feishu";
import { recordOutboundMessage, type Conversation } from "./store";
import type { ChannelAdapter, ChannelAddress, ChannelMessage, DecisionFormField, SessionHandle, SessionReference } from "./types";

export async function consumeProactiveOutboxOp(
  db: Database,
  proactiveStateDir: string | undefined,
  clock: () => number,
): Promise<void> {
  const hasPending = db
    .query("SELECT 1 FROM answers a JOIN approval_targets t ON t.approval_id=a.approval_id AND t.consumer_owner='proactive' WHERE t.state='active' LIMIT 1")
    .get();
  if (!hasPending) return;
  const pConfig = loadProactiveConfig(proactiveStateDir);
  const pStore = new ProactiveStore(pConfig.stateDir, { db });
  await reconcileProactiveOutbox(pConfig, pStore, { now: clock() });
}

export async function consumeAnswersOp(
  db: Database,
  handles: Map<string, SessionHandle>,
  token: string,
): Promise<void> {
  const rows = db
    .query("SELECT * FROM runtime_decisions WHERE dispatch_state='pending'")
    .all() as {
    item_id: string;
    conversation_id: string;
    turn_id: string;
    request_id: string;
  }[];
  for (const row of rows) {
    const handle = handles.get(row.conversation_id);
    if (!handle?.answer) continue;
    const lease = db
      .query("SELECT owner_token FROM runtime_ownership WHERE session_id=? AND expires_at>?")
      .get(handle.reference.sessionId, Date.now()) as { owner_token: string } | null;
    if (lease?.owner_token !== token) continue;
    const receipt = db
      .transaction(() => {
        const target = getTarget(db, "extension", row.item_id);
        if (!target) return null;
        const answer = consumeDecision(db, {
          consumerOwner: "extension",
          approvalId: row.item_id,
          targetVersion: target.targetVersion,
          policyHash: "human",
          liveValid: () => true,
          contractValid: (t) => {
            const w = t.workId ? getWork(db, t.workId) : null;
            return w?.revision === t.contractRevision;
          },
          policyValid: () => false,
        });
        if (!answer) return null;
        db.run(
          "UPDATE runtime_decisions SET receipt_id=?,dispatch_state='submitting' WHERE item_id=? AND dispatch_state='pending'",
          [answer.receiptId, row.item_id],
        );
        const item = getAttention(db, row.item_id);
        if (item) {
          const {
            revision,
            created_at,
            updated_at,
            defer_until,
            acknowledged_at,
            ...values
          } = item;
          upsertAttention(db, {
            ...values,
            expected_revision: revision,
            state: "applying",
            effect_state: "applying",
          });
        }
        return answer;
      })
      .immediate();
    if (!receipt) continue;
    let result;
    try {
      result = await handle.answer(row.request_id, receipt.answer);
    } catch {
      result = { state: "unknown" };
    }
    db.run("UPDATE runtime_decisions SET dispatch_state=? WHERE item_id=?", [
      result.state,
      row.item_id,
    ]);
    db.run(
      "UPDATE conversation_turns SET state=? WHERE id=? AND state NOT IN ('completed','failed')",
      [result.state === "accepted" ? "running" : "unknown", row.turn_id],
    );
    if (result.state !== "accepted") {
      const item = getAttention(db, row.item_id);
      if (item && item.state === "applying") {
        const {
          revision,
          created_at,
          updated_at,
          defer_until,
          acknowledged_at,
          ...values
        } = item;
        upsertAttention(db, {
          ...values,
          expected_revision: revision,
          state: "open",
          effect_state: "unknown",
          evidence: { ...item.evidence, dispatch_state: result.state },
        });
      }
    }
  }
}

export function projectGateTargetsOp(db: Database): void {
  const rows = db
    .query(
      "SELECT t.*,b.session_id,b.turn_id,b.tool_call_id bound_tool FROM approval_targets t JOIN approval_channel_bindings b ON b.consumer_owner=t.consumer_owner AND b.approval_id=t.approval_id AND b.target_version=t.target_version WHERE t.consumer_owner='extension' AND t.state='active' AND t.expires_at>? AND b.state='active'",
    )
    .all(Date.now()) as Array<{
    approval_id: string;
    question: string;
    options: string;
    expires_at: number;
    target_version: string;
    evidence: string;
    tool_call_id: string | null;
    request_uid: string | null;
    session_id: string;
    turn_id: string;
    bound_tool: string;
  }>;
  for (const row of rows) {
    let evidence: Record<string, unknown>;
    try {
      evidence = JSON.parse(row.evidence);
    } catch {
      continue;
    }
    const sessionId = row.session_id,
      turnId = row.turn_id,
      toolCallId = row.bound_tool;
    if (
      evidence.session_id !== sessionId ||
      evidence.turn_id !== turnId ||
      evidence.toolCallId !== toolCallId ||
      row.tool_call_id !== toolCallId ||
      typeof row.request_uid !== "string" ||
      !row.request_uid.endsWith("#" + toolCallId)
    )
      continue;
    const conversation = db
      .query(
        "SELECT c.* FROM conversations c JOIN conversation_turns t ON t.conversation_id=c.id WHERE json_extract(c.session_reference,'$.sessionId')=? AND t.id=? AND t.state IN ('submitting','running')",
      )
      .get(sessionId, turnId) as Conversation | null;
    if (!conversation) continue;
    const existing = getAttention(db, row.approval_id);
    if (existing?.evidence.target_version === row.target_version) continue;
    if (existing && existing.effect_state !== "not_started") continue;
    let work = conversation.work_id ? getWork(db, conversation.work_id) : null;
    if (!work) {
      work = createWork(db, {
        title: row.question.slice(0, 120),
        source: "channel",
        source_id: conversation.id,
        contract: {
          objective: row.question,
          acceptance: [
            {
              id: "effect",
              kind: "artifact",
              description: "Observe the real gated tool result",
            },
          ],
          non_goals: [],
          scope: {
            cwd: (JSON.parse(conversation.session_reference!) as SessionReference).cwd,
            human_only_effects: ["gated_tool"],
          },
          budget: {},
          stop_conditions: [],
          decision_owner: conversation.owner_id,
        },
      });
      db.run("UPDATE conversations SET work_id=? WHERE id=?", [work.work_id, conversation.id]);
    }
    upsertAttention(db, {
      item_id: row.approval_id,
      ...(existing ? { expected_revision: existing.revision } : {}),
      work_id: work.work_id,
      state: "open",
      effect_state: "not_started",
      urgency: "now",
      conclusion: row.question,
      trigger: "Runtime business approval gate",
      impact: "The original tool call remains blocked until this decision is consumed.",
      recommendation: null,
      options: JSON.parse(row.options),
      owner: conversation.owner_id,
      expires_at: row.expires_at,
      source_link: null,
      approval_id: row.approval_id,
      consumer_owner: "extension",
      contract_revision: work.revision,
      decision_mode: "human_only",
      evidence: { ...evidence, target_version: row.target_version },
    });
    db.run(
      "INSERT OR IGNORE INTO channel_card_bindings(item_id,conversation_id) VALUES(?,?)",
      [row.approval_id, conversation.id],
    );
  }
}

export function decisionState(state: string, effectState: string, evidence: Record<string, unknown>): string {
  if (state === "superseded" && evidence.tool_executed === false) {
    if (evidence.gate_outcome === "denied" && evidence.superseded_reason === "gate_denied" && effectState === "succeeded") return "Denied";
    if (evidence.gate_outcome === "expired" && evidence.superseded_reason === "gate_expired" && effectState === "not_started") return "Expired";
    if (evidence.gate_outcome === "cancelled" && evidence.superseded_reason === "gate_cancelled" && effectState === "not_started") return "Cancelled";
  }
  if (state === "superseded" && evidence.superseded_reason === "cli_ask_expired") return "已超时";
  if (state === "superseded" && evidence.superseded_reason === "cli_ask_cancelled") return "已取消";
  if (state === "superseded" && typeof evidence.superseded_reason === "string" && evidence.superseded_reason.startsWith("grant_")) {
    const labels: Record<string, string> = { grant_revoked: "已撤销", grant_cancelled: "已取消", grant_ended: "授权已结束（会话结束或重启）", grant_expired: "授权已过期" };
    return labels[evidence.superseded_reason] ?? "授权已结束";
  }
  if (state === "applying" || effectState === "applying") return "Applying";
  if (effectState === "unknown") return "执行结果未知，请返回原现场核实结果；不要重复执行原决定。";
  if (effectState === "succeeded") {
    const effects = Array.isArray(evidence.occurred_effects) ? evidence.occurred_effects : [];
    for (let i = effects.length - 1; i >= 0; i--) {
      const rec = effects[i] as { evidence?: { cli_ask_answer?: unknown } } | undefined;
      if (typeof rec?.evidence?.cli_ask_answer === "string" && rec.evidence.cli_ask_answer.trim()) {
        return rec.evidence.cli_ask_answer.trim().slice(0, 200);
      }
    }
    return "Applied";
  }
  if (effectState === "failed") return "Failed";
  if (state === "open" && typeof evidence.grant_kind === "string") return evidence.grant_state === "active" ? "Active（已授权）" : "Awaiting confirmation";
  return state === "open" ? "Awaiting decision" : state;
}

export function projectCardsOp(db: Database, itemId?: string): void {
  const rows = (
    itemId
      ? db
          .query(
            "SELECT b.*,c.address FROM channel_card_bindings b JOIN conversations c ON c.id=b.conversation_id WHERE b.item_id=?",
          )
          .all(itemId)
      : db
          .query(
            "SELECT b.*,c.address FROM channel_card_bindings b JOIN conversations c ON c.id=b.conversation_id",
          )
          .all()
  ) as {
    item_id: string;
    conversation_id: string;
    message_id: string | null;
    last_revision: number;
    last_state: string | null;
    material_fingerprint: string | null;
    address: string;
  }[];
  for (const row of rows) {
    const item = getAttention(db, row.item_id);
    if (!item) continue;
    const material = getAttentionMaterial(db, item.item_id);
    if (!material) continue;
    const state = decisionState(item.state, item.effect_state, item.evidence);
    if (row.last_revision === item.revision && row.last_state === state && row.material_fingerprint === material.fingerprint)
      continue;
    const id = randomUUID();
    const message: ChannelMessage = {
      deliveryId: id,
      address: JSON.parse(row.address) as ChannelAddress,
      text: item.conclusion,
      replaceMessageId: row.message_id ?? undefined,
      importance: item.urgency === "now" ? "important" : undefined,
      terminal: item.state !== "open",
      decision: {
        itemId: item.item_id,
        revision: item.revision,
        materialFingerprint: material.fingerprint,
        title: item.conclusion,
        owner: item.owner,
        options:
          item.state === "open" && item.effect_state === "not_started"
            ? item.options
            : [],
        ...(item.state !== "open" && item.options.length > 0 ? { originalOptions: item.options } : {}),
        state,
        ...(typeof item.evidence.request_method === "string"
          ? { requestMethod: item.evidence.request_method as "select" | "confirm" | "input" | "editor" }
          : {}),
        ...(Array.isArray(item.evidence.form_fields)
          ? { formFields: item.evidence.form_fields as DecisionFormField[] }
          : {}),
        ...(item.item_id.startsWith(GRANT_ITEM_PREFIX)
          ? { detail: item.impact }
          : item.item_id.startsWith("proactive:")
            ? { detail: item.trigger ? `${item.impact}\n${item.trigger}` : item.impact }
            : item.item_id.startsWith("cli-ask:")
              ? { detail: item.impact }
              : {}),
        expiresAt: item.expires_at ?? undefined,
      },
    };
    db.run(
      "INSERT OR IGNORE INTO channel_deliveries(id,conversation_id,business_key,payload) VALUES(?,?,?,?)",
      [
        id,
        row.conversation_id,
        "card:" + row.item_id + ":" + item.revision + ":" + state + ":" + material.fingerprint,
        JSON.stringify(message),
      ],
    );
  }
}

export function allocateDecisionCardSequence(db: Database, itemId: string, step = 1): number {
 const row = db
  .query("UPDATE channel_card_bindings SET card_sequence = card_sequence + ? WHERE item_id = ? RETURNING card_sequence")
  .get(step, itemId) as { card_sequence: number } | null;
 if (!row) throw new Error("card_binding_not_found");
 return row.card_sequence;
}

export async function flushDeliveriesOp(
  db: Database,
  channels: ChannelAdapter[],
  isStopping: () => boolean,
  options?: { itemId?: string },
): Promise<void> {
  const now = Date.now();
  const rows = (
    options?.itemId
      ? db
          .query(
            "SELECT * FROM channel_deliveries WHERE state IN ('pending','retryable') AND next_at<=? AND json_extract(payload,'$.decision.itemId')=? ORDER BY rowid LIMIT 25",
          )
          .all(now, options.itemId)
      : db
          .query(
            "SELECT * FROM channel_deliveries WHERE state IN ('pending','retryable') AND next_at<=? ORDER BY rowid LIMIT 25",
          )
          .all(now)
  ) as { id: string; conversation_id: string; payload: string; attempts: number }[];
  for (const row of rows) {
    if (isStopping()) break;
    const message = JSON.parse(row.payload) as ChannelMessage;
    message.text = stripPrivateLinesForOutbound(message.text);
    const rawCard = (message as ChannelMessage & { card?: Record<string, unknown> }).card;
    if (rawCard && typeof rawCard === "object") {
      const sc = sanitizeOutboundCardPayload(rawCard);
      if (!sc.ok) {
        db.run("UPDATE channel_deliveries SET state='failed',reason=? WHERE id=?", [sc.error, row.id]);
        continue;
      }
      (message as ChannelMessage & { card?: Record<string, unknown> }).card = sc.card;
    } else if (!message.decision && !message.text.trim()) {
      db.run("UPDATE channel_deliveries SET state='failed',reason=? WHERE id=?", ["empty_after_privacy_strip", row.id]);
      continue;
    }
    message.deliveryUuid = "overload-" + row.id.replaceAll("-", "").slice(0, 32);
    const channel = channels.find((c) => c.instanceId === message.address.instanceId);
    if (!channel) continue;
    if (message.decision) {
      const binding = db
        .query("SELECT message_id,card_id,card_sequence FROM channel_card_bindings WHERE item_id=?")
        .get(message.decision.itemId) as { message_id: string | null; card_id: string | null; card_sequence: number } | null;
      message.replaceMessageId = binding?.message_id ?? undefined;
      message.replaceCardId = binding?.card_id ?? undefined;
      message.replaceCardSequence = binding?.card_sequence ?? undefined;
      if (binding?.card_id) {
        message.allocateSequence = () => allocateDecisionCardSequence(db, message.decision!.itemId);
      }
      const previous = db
        .query(
          "SELECT 1 FROM channel_deliveries WHERE json_extract(payload,'$.decision.itemId')=? AND state IN ('sending','unknown','retryable') AND id<>?",
        )
        .get(message.decision.itemId, row.id);
      if (previous) continue;
    }
    if (
      !db.run(
        "UPDATE channel_deliveries SET state='sending',attempts=attempts+1 WHERE id=? AND state IN ('pending','retryable')",
        [row.id],
      ).changes
    )
      continue;
    let receipt;
    try {
      receipt = await channel.send(message);
    } catch {
      receipt = { state: "unknown", reason: "send_exception" } as const;
    }
    const state = receipt.state === "retryable" && row.attempts >= 4 ? "failed" : receipt.state;
    db
      .transaction(() => {
        db.run(
          "UPDATE channel_deliveries SET state=?,message_id=?,reason=?,next_at=? WHERE id=?",
          [
            state,
            receipt.state === "sent" ? receipt.messageId : null,
            receipt.state === "sent" ? null : receipt.reason,
            Date.now() + Math.max(
              Math.min(60000, 1000 * 2 ** row.attempts),
              receipt.state === "retryable" && Number.isFinite(receipt.retryAfterMs) ? receipt.retryAfterMs! : 0,
            ),
            row.id,
          ],
        );
        if (receipt.state === "sent") {
          const conv = db.query("SELECT work_id FROM conversations WHERE id=?").get(row.conversation_id) as { work_id: string | null } | null;
          recordOutboundMessage(db, {
            messageId: receipt.messageId,
            chatId: message.address.chatId,
            rootMessageId: replyAnchor(message.address) ?? null,
            threadId: message.address.threadId ?? null,
            conversationId: row.conversation_id,
            workId: conv?.work_id ?? null,
            itemId: message.decision?.itemId ?? null,
            cardKind: message.decision ? "decision" : "turn_reply",
            identityMode: "bot",
          });
        }
        if (receipt.state === "sent" && message.decision)
          db.run(
            "UPDATE channel_card_bindings SET message_id=?,card_id=COALESCE(?,card_id),card_sequence=MAX(card_sequence,COALESCE(?,card_sequence)),last_revision=?,last_state=?,material_fingerprint=? WHERE item_id=?",
            [
              receipt.messageId,
              receipt.cardId ?? null,
              receipt.cardSequence ?? null,
              message.decision.revision,
              message.decision.state,
              message.decision.materialFingerprint ?? null,
              message.decision.itemId,
            ],
          );
      })
      .immediate();
  }
}

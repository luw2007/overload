import type { Database } from "bun:sqlite";
import { OutcomeReturnPath } from "../personal-agent/return-path";
import {
  cancelProcessGroup,
  scanAndPlanStaleRecoveries,
  type StaleRecoveryPlan,
} from "../personal-agent/session-recovery";
import { PersonalTopicService } from "../personal-agent/topics";
import { ProactiveStore } from "../proactive/store";
import { issueExchangeTicket } from "../web/auth-tickets";
import type { ChannelCardTransportPort } from "./outcome-return";
import { enqueueDelivery } from "./store";
import type { ChannelAdapter, ChannelAddress, SessionHandle } from "./types";

export function planStaleRecoveriesOp(
  db: Database,
  nowMs: number,
  staleAfterMs = 60_000,
): StaleRecoveryPlan {
  const rows = db
    .query(
      `SELECT t.id AS turn_id, t.state, COALESCE(t.started_at, t.created_at) AS last_activity_at,
              json_extract(c.session_reference,'$.sessionId') AS session_id,
              json_extract(c.session_reference,'$.pgid') AS pgid
       FROM conversation_turns t
       JOIN conversations c ON c.id = t.conversation_id
       WHERE t.state IN ('submitting','running')`,
    )
    .all() as Array<{
    turn_id: string;
    state: string;
    last_activity_at: number;
    session_id: string | null;
    pgid: number | null;
  }>;
  const sessions = rows.map((row) => {
    const toolStepCount = row.session_id
      ? ((db
          .query(
            "SELECT COUNT(*) AS n FROM channel_runtime_events WHERE session_id=? AND json_extract(payload,'$.kind') IN ('tool_started','tool_finished')",
          )
          .get(row.session_id) as { n: number } | null)?.n ?? 0)
      : 0;
    return {
      sessionId: row.session_id ?? row.turn_id,
      taskId: row.turn_id,
      status: (row.state === "submitting" ? "queued" : "running") as "queued" | "running",
      toolStepCount,
      lastActivityAtMs: row.last_activity_at,
      pgid: typeof row.pgid === "number" ? row.pgid : undefined,
    };
  });
  return scanAndPlanStaleRecoveries(sessions, { nowMs, staleAfterMs });
}

export async function cancelSessionProcessGroupOp(
  sessionReference: string | null | undefined,
): Promise<string | null> {
  if (!sessionReference) return null;
  try {
    const ref = JSON.parse(sessionReference) as { pgid?: unknown; pid?: unknown };
    const pgid =
      typeof ref.pgid === "number" ? ref.pgid : typeof ref.pid === "number" ? ref.pid : null;
    if (pgid && Number.isInteger(pgid) && pgid > 1) {
      const pgRes = await cancelProcessGroup(pgid);
      if (pgRes.ok) {
        return `已向进程组 -${pgid} 发送终止信号（${pgRes.status}）。`;
      }
    }
  } catch {
    // ignore malformed session_reference
  }
  return null;
}

export interface StaleRecoveryExecutionResult {
  readonly plan: StaleRecoveryPlan;
  readonly requeuedTurnIds: readonly string[];
  readonly heldTurnIds: readonly string[];
  readonly cancelledPgidCount: number;
}

/**
 * Executes the INV-10 two-pole stale recovery plan idempotently:
 * - Pole A (`auto_requeue`, toolStepCount === 0): terminates stale process group (if any),
 *   resets turn state to `queued` for silent retry, and writes an idempotent audit event.
 * - Pole B (`hold_in_now`, toolStepCount > 0): terminates stale process group (if any),
 *   marks turn `failed` (`stale_recovery_hold_in_now`), writes an idempotent audit event,
 *   and enqueues an owner notification (never silent replay).
 */
export async function executeStaleRecoveriesOp(params: {
  db: Database;
  nowMs: number;
  staleAfterMs?: number;
  handles?: Map<string, SessionHandle>;
}): Promise<StaleRecoveryExecutionResult> {
  const plan = planStaleRecoveriesOp(params.db, params.nowMs, params.staleAfterMs ?? 60_000);
  const requeuedTurnIds: string[] = [];
  const heldTurnIds: string[] = [];
  let cancelledPgidCount = 0;

  for (const decision of plan.decisions) {
    const turnId = decision.taskId;
    if (!turnId) continue;

    const row = params.db
      .query(
        `SELECT t.id, t.conversation_id, t.state, c.session_reference, c.address
         FROM conversation_turns t
         JOIN conversations c ON c.id = t.conversation_id
         WHERE t.id = ? AND t.state IN ('submitting','running')`,
      )
      .get(turnId) as {
      id: string;
      conversation_id: string;
      state: string;
      session_reference: string | null;
      address: string;
    } | null;
    if (!row) continue;

    const refForCancel =
      row.session_reference ??
      (typeof decision.pgid === "number" ? JSON.stringify({ pgid: decision.pgid }) : null);
    const cancelNote = await cancelSessionProcessGroupOp(refForCancel);
    if (cancelNote) cancelledPgidCount += 1;

    const liveHandle = params.handles?.get(row.conversation_id);
    if (liveHandle) {
      params.handles?.delete(row.conversation_id);
      await liveHandle.close().catch(() => {});
    }
    params.db.run("DELETE FROM runtime_ownership WHERE session_id=?", [decision.sessionId]);

    if (decision.action === "auto_requeue") {
      const updated = params.db.run(
        "UPDATE conversation_turns SET state='queued', started_at=NULL, reason='stale_recovery_auto_requeue' WHERE id=? AND state IN ('submitting','running')",
        [row.id],
      );
      if (updated.changes === 0) continue;
      requeuedTurnIds.push(row.id);
      params.db.run(
        "INSERT OR IGNORE INTO channel_runtime_events(event_id,session_id,payload) VALUES(?,?,?)",
        [
          `stale_recovery:auto_requeue:${row.id}`,
          decision.sessionId,
          JSON.stringify({
            kind: "stale_recovery",
            invariant: decision.invariant,
            pole: decision.pole,
            action: decision.action,
            turnId: row.id,
            conversationId: row.conversation_id,
            toolStepCount: decision.toolStepCount,
            staleForMs: decision.staleForMs,
            cancelNote,
            at: params.nowMs,
          }),
        ],
      );
      continue;
    }

    const updated = params.db.run(
      "UPDATE conversation_turns SET state='failed', reason='stale_recovery_hold_in_now', reaction_state=CASE WHEN reaction_state='active' THEN 'done_pending' ELSE reaction_state END WHERE id=? AND state IN ('submitting','running')",
      [row.id],
    );
    if (updated.changes === 0) continue;
    heldTurnIds.push(row.id);

    params.db.run(
      "INSERT OR IGNORE INTO channel_runtime_events(event_id,session_id,payload) VALUES(?,?,?)",
      [
        `stale_recovery:hold_in_now:${row.id}`,
        decision.sessionId,
        JSON.stringify({
          kind: "stale_recovery",
          invariant: decision.invariant,
          pole: decision.pole,
          action: decision.action,
          turnId: row.id,
          conversationId: row.conversation_id,
          toolStepCount: decision.toolStepCount,
          staleForMs: decision.staleForMs,
          cancelNote,
          at: params.nowMs,
        }),
      ],
    );

    try {
      const address = JSON.parse(row.address) as ChannelAddress;
      const lines = [
        `任务僵死已阻断并挂起待确认（INV-10）：该轮次已执行 ${decision.toolStepCount} 次工具步骤，禁止静默重放。`,
        cancelNote,
        "请核对外部状态后决定是否重新发起。",
      ].filter((line): line is string => Boolean(line));
      enqueueDelivery(
        params.db,
        row.conversation_id,
        `stale_recovery:hold:${row.id}`,
        address,
        lines.join("\n"),
        { importance: "important", terminal: true },
      );
    } catch {
      // ignore malformed conversation address
    }
  }

  return { plan, requeuedTurnIds, heldTurnIds, cancelledPgidCount };
}

/** Builds a concise human-readable fallback summary for CardKit 2.0 payloads (never raw JSON). */
export function summarizeOutcomeCardText(card: unknown): string {
  if (!card || typeof card !== "object") {
    return "后台任务结果已回流，请查看详情卡片。";
  }
  const obj = card as {
    header?: { title?: { content?: unknown }; subtitle?: { content?: unknown } };
    body?: { elements?: Array<{ tag?: unknown; content?: unknown; text?: { content?: unknown } }> };
  };
  const title =
    typeof obj.header?.title?.content === "string" ? obj.header.title.content.trim() : "";
  const subtitle =
    typeof obj.header?.subtitle?.content === "string" ? obj.header.subtitle.content.trim() : "";
  let firstBodyLine = "";
  for (const el of obj.body?.elements ?? []) {
    const raw =
      typeof el?.content === "string"
        ? el.content
        : typeof el?.text?.content === "string"
          ? el.text.content
          : "";
    const cleaned = raw.replace(/\s+/g, " ").trim();
    if (cleaned) {
      firstBodyLine = cleaned;
      break;
    }
  }
  const parts = [title, subtitle, firstBodyLine].filter(Boolean);
  const summary = parts.length > 0 ? parts.join(" — ") : "后台任务结果已回流，请查看详情卡片。";
  return summary.length > 240 ? `${summary.slice(0, 237)}...` : summary;
}

export async function reconcileOutcomeReturnPathsOp(params: {
  db: Database;
  proactiveStateDir?: string;
  channels: readonly ChannelAdapter[];
  webBaseUrl?: string;
  ownerDmAddress?: (
    ownerId: string,
    instanceId: string,
    tenantId: string,
    excludeChatId?: string,
  ) => ChannelAddress | null;
  nowMs: number;
}): Promise<void> {
  if (!params.proactiveStateDir || !params.channels.length) return;
  const primaryChannel = params.channels[0]!;
  const store = new ProactiveStore(params.proactiveStateDir, { db: params.db });
  const returnPath = new OutcomeReturnPath(store);
  const outcomes = returnPath.reconcile(params.nowMs);
  if (!outcomes.length) return;
  const topics = new PersonalTopicService(store);
  const webBase = (params.webBaseUrl ?? "http://127.0.0.1:4870").replace(/\/+$/, "");
  const transport: ChannelCardTransportPort = {
    sendCard: async (req) => {
      const conv = params.db
        .query(
          "SELECT address FROM conversations WHERE json_extract(address,'$.chatId')=? ORDER BY created_at DESC LIMIT 1",
        )
        .get(req.chatId) as { address: string } | null;
      if (!conv) return { state: "failed", reason: "conversation_address_not_found" };
      const address = JSON.parse(conv.address) as ChannelAddress;
      const receipt = await primaryChannel.send({
        deliveryId: req.deliveryId,
        address,
        card: req.card as unknown as Record<string, unknown>,
        text: summarizeOutcomeCardText(req.card),
        importance: "important",
        terminal: true,
      });
      return receipt.state === "sent"
        ? { state: "sent", messageId: receipt.messageId }
        : { state: receipt.state, reason: receipt.reason, retryAfterMs: receipt.retryAfterMs };
    },
  };
  await returnPath.deliverChannelOutcomes(
    outcomes,
    { db: params.db, transport },
    (outcome) => {
      if (!outcome.topicId) return null;
      const topic = topics.getTopicDetail(outcome.topicId)?.topic;
      if (!topic?.feishuRootOmId) return null;
      const conv = params.db
        .query(
          "SELECT id,owner_id,address FROM conversations WHERE json_extract(address,'$.rootMessageId')=? LIMIT 1",
        )
        .get(topic.feishuRootOmId) as { id: string; owner_id: string; address: string } | null;
      if (!conv) return null;
      const address = JSON.parse(conv.address) as ChannelAddress;
      const ownerDm = params.ownerDmAddress?.(
        conv.owner_id,
        address.instanceId,
        address.tenantId,
        address.chatId,
      );
      const targetPath = `/?topic=${encodeURIComponent(topic.id)}`;
      const focusRef = `topic:${topic.id}:${conv.owner_id}`;
      const threadTicket = issueExchangeTicket(params.db, {
        targetPath,
        focusRef,
        nowMs: params.nowMs,
      });
      const deepLinkTicket = issueExchangeTicket(params.db, {
        targetPath,
        focusRef,
        nowMs: params.nowMs,
      });
      return {
        conversationId: conv.id,
        sourceChatId: address.chatId,
        sourceChatType: ownerDm ? "group" : "p2p",
        rootMessageId: topic.feishuRootOmId,
        threadId: topic.feishuOmtId,
        threadUrl: `${webBase}${threadTicket.exchangePath}`,
        webDeepLinkUrl: `${webBase}${deepLinkTicket.exchangePath}`,
        ownerP2pChatId: ownerDm?.chatId,
        nowMs: params.nowMs,
      };
    },
  );
}

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { classifyDecisionClass, requiresTwoStepArmForClass } from "../control/decision-class";
import {
  listDispatchAttemptsForAttention,
  reconcileUnknownAttempt,
  reserveDispatchAttempt,
  settleDispatchAttempt,
} from "../control/dispatch-attempts";
import { schedulePostDecisionLivenessCheck } from "../control/post-decision-liveness";
import { findPlanOverlaps } from "../domain/plan-overlap";
import { actOnAttention, getAttention } from "../control/store";
import { writeHumanAnswer } from "../decision-bot/mailbox";
import { markWorkNoteVerified } from "../personal-agent/memory";
import { tableExists } from "../shared/sqlite-helpers";
import {
  requireOperatorMutationAuth,
  verifyOperatorSession,
  type OperatorAuthOptions,
} from "./auth-middleware";

export interface FocusCardPatchEvent {
  readonly itemId: string;
  readonly revision: number;
  readonly decision: "approve" | "deny" | "defer";
  readonly state: "resolved" | "deferred";
  readonly actor: string;
  readonly conversationId?: string;
  readonly messageId?: string | null;
  readonly cardId?: string | null;
  readonly cardSequence?: number;
}

export type OnFocusCardPatch = (event: FocusCardPatchEvent) => void | Promise<void>;

export interface FocusRouteDeps {
  readonly db: Database;
  readonly auth: OperatorAuthOptions;
  readonly onFocusCardPatch?: OnFocusCardPatch;
  readonly nowIso?: () => string;
  readonly publishFocusEvent: (payload: Record<string, unknown>) => void;
}

function jsonRes(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function readJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await req.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function safeJsonParse(raw: unknown): unknown {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function deriveWhyOwner(row: Record<string, unknown>, evidence: Record<string, unknown> | null): string {
  const verdict = classifyDecisionClass({
    explicit: typeof evidence?.why_owner === "string" ? evidence.why_owner : null,
    effect: typeof evidence?.effect === "string" ? evidence.effect : null,
    trigger: typeof row.trigger === "string" ? row.trigger : null,
    impact: typeof row.impact === "string" ? row.impact : null,
    conclusion: typeof row.conclusion === "string" ? row.conclusion : null,
    decisionMode: typeof row.decision_mode === "string" ? row.decision_mode : null,
    approvalId: typeof row.approval_id === "string" ? row.approval_id : null,
  });
  return verdict.decisionClass;
}

function deriveFollowUpStage(state: string, effectState: string): string {
  if (effectState === "unknown") return "unknown";
  if (effectState === "failed") return "failed";
  if (state === "resolved" || state === "superseded") {
    return effectState === "succeeded" ? "archived" : "recorded";
  }
  if (state === "applying" || effectState === "applying") return "applying";
  return "open";
}

function ensureFocusUpcomingDecisionsTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS focus_upcoming_decisions(
      item_id TEXT PRIMARY KEY,
      upcoming_key TEXT NOT NULL,
      decision TEXT NOT NULL,
      actor TEXT NOT NULL,
      decision_source TEXT NOT NULL DEFAULT 'web',
      defer_until INTEGER,
      decided_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

async function patchFeishuCardBinding(
  deps: FocusRouteDeps,
  event: {
    readonly itemId: string;
    readonly revision: number;
    readonly decision: "approve" | "deny" | "defer";
    readonly state: "resolved" | "deferred";
    readonly actor: string;
  },
): Promise<{ bindingUpdated: boolean; cardPatched: boolean }> {
  let binding: {
    conversation_id: string;
    message_id: string | null;
    card_id: string | null;
    card_sequence: number;
  } | null = null;
  let bindingUpdated = false;

  if (tableExists(deps.db, "channel_card_bindings")) {
    try {
      binding = deps.db.query<
        { conversation_id: string; message_id: string | null; card_id: string | null; card_sequence: number },
        [string]
      >(
        "SELECT conversation_id, message_id, card_id, card_sequence FROM channel_card_bindings WHERE item_id=?",
      ).get(event.itemId);
      if (binding) {
        const lastState =
          event.decision === "defer" ? "Deferred" : event.decision === "approve" ? "Approved" : "Denied";
        const nextSeq = Number(binding.card_sequence ?? 0) + 1;
        deps.db.query(
          "UPDATE channel_card_bindings SET last_revision=?, last_state=?, card_sequence=? WHERE item_id=?",
        ).run(event.revision, lastState, nextSeq, event.itemId);
        binding = { ...binding, card_sequence: nextSeq };
        bindingUpdated = true;
      }
    } catch {}
  }

  let cardPatched = false;
  if (deps.onFocusCardPatch) {
    try {
      await deps.onFocusCardPatch({
        itemId: event.itemId,
        revision: event.revision,
        decision: event.decision,
        state: event.state,
        actor: event.actor,
        ...(binding
          ? {
              conversationId: binding.conversation_id,
              messageId: binding.message_id,
              cardId: binding.card_id,
              cardSequence: binding.card_sequence,
            }
          : {}),
      });
      cardPatched = true;
    } catch {}
  }
  return { bindingUpdated, cardPatched };
}

export async function handleFocusDecision(req: Request, deps: FocusRouteDeps): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const itemId = typeof body.itemId === "string" ? body.itemId.trim() : "";
  const decision = typeof body.decision === "string" ? body.decision.trim() : "";
  if (!itemId || !["approved", "denied", "deferred", "approve", "deny", "defer"].includes(decision)) {
    return jsonRes({ ok: false, error: "invalid_focus_decision" }, 400);
  }

  const normalized: "approve" | "deny" | "defer" =
    decision === "approved" || decision === "approve"
      ? "approve"
      : decision === "denied" || decision === "deny"
        ? "deny"
        : "defer";
  const now = Date.now();
  const deferUntil =
    typeof body.deferUntil === "number" && Number.isSafeInteger(body.deferUntil) && body.deferUntil > now
      ? body.deferUntil
      : now + 3_600_000;

  // Branch 1: upcoming:* — persist decision durably in SQLite
  if (itemId.startsWith("upcoming:")) {
    const upcomingKey = itemId.slice("upcoming:".length).trim();
    if (!upcomingKey) return jsonRes({ ok: false, error: "invalid_focus_decision" }, 400);
    ensureFocusUpcomingDecisionsTable(deps.db);
    const persistedDecision = normalized === "defer" ? "deferred" : normalized;
    deps.db.query(
      `INSERT INTO focus_upcoming_decisions(item_id, upcoming_key, decision, actor, decision_source, defer_until, decided_at, updated_at)
       VALUES (?, ?, ?, ?, 'web', ?, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET
         decision = excluded.decision,
         actor = excluded.actor,
         decision_source = 'web',
         defer_until = excluded.defer_until,
         updated_at = excluded.updated_at`,
    ).run(itemId, upcomingKey, persistedDecision, auth.session.actor, normalized === "defer" ? deferUntil : null, now, now);

    if (tableExists(deps.db, "proactive_events")) {
      try {
        deps.db.query(
          "INSERT INTO proactive_events(id, kind, message, entity_id, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          `evt-focus-${now}-${Math.random().toString(36).slice(2, 8)}`,
          "focus.upcoming_decision",
          `Upcoming item ${upcomingKey} marked ${persistedDecision} via web`,
          itemId,
          JSON.stringify({ itemId, upcomingKey, decision: persistedDecision, actor: auth.session.actor, decision_source: "web" }),
          deps.nowIso?.() ?? new Date(now).toISOString(),
        );
      } catch {}
    }
    deps.publishFocusEvent({ itemId, decision: persistedDecision, decisionSource: "web" });
    return jsonRes({
      ok: true,
      itemId,
      decision: persistedDecision,
      persisted: true,
      decidedAt: now,
      decisionSource: "web",
    });
  }

  // Branch 2: task:<id> — update proactive_tasks directly instead of 404 on control_attention
  if (itemId.startsWith("task:")) {
    const taskId = itemId.slice("task:".length).trim();
    if (!taskId || !tableExists(deps.db, "proactive_tasks")) {
      return jsonRes({ ok: false, error: "not_found" }, 404);
    }
    const taskRow = deps.db.query<{ id: string; status: string }, [string]>(
      "SELECT id, status FROM proactive_tasks WHERE id=?",
    ).get(taskId);
    if (!taskRow) return jsonRes({ ok: false, error: "not_found" }, 404);

    const nextStatus = normalized === "approve" ? "ready" : normalized === "deny" ? "cancelled" : "retry_wait";
    const nextRunAt = normalized === "defer" ? new Date(deferUntil).toISOString() : null;
    const nextError = normalized === "deny" ? "denied via web focus" : null;
    const updatedAtIso = deps.nowIso?.() ?? new Date(now).toISOString();

    deps.db.query(
      "UPDATE proactive_tasks SET status=?, next_run_at=?, error=?, updated_at=? WHERE id=?",
    ).run(nextStatus, nextRunAt, nextError, updatedAtIso, taskId);

    if (tableExists(deps.db, "proactive_events")) {
      try {
        deps.db.query(
          "INSERT INTO proactive_events(id, kind, message, entity_id, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          `evt-task-${now}-${Math.random().toString(36).slice(2, 8)}`,
          "focus.task_decision",
          `Task ${taskId} ${normalized} via web focus`,
          taskId,
          JSON.stringify({ taskId, decision: normalized, status: nextStatus, actor: auth.session.actor, decision_source: "web" }),
          updatedAtIso,
        );
      } catch {}
    }
    deps.publishFocusEvent({ itemId, taskId, decision: normalized === "defer" ? "deferred" : normalized, status: nextStatus, decisionSource: "web" });
    return jsonRes({
      ok: true,
      itemId,
      taskId,
      decision: normalized === "defer" ? "deferred" : normalized,
      status: nextStatus,
      decisionSource: "web",
    });
  }

  // Branch 3: control_attention item (approval gate or generic attention)
  try {
    const item = getAttention(deps.db, itemId);
    if (!item) return jsonRes({ ok: false, error: "not_found" }, 404);
    if (item.state !== "open") {
      return jsonRes(
        { ok: false, error: "already_resolved", state: item.state, currentRevision: item.revision },
        409,
      );
    }
    if (
      typeof body.expectedRevision === "number"
      && Number.isSafeInteger(body.expectedRevision)
      && body.expectedRevision !== item.revision
    ) {
      return jsonRes({ ok: false, error: "stale_attention", currentRevision: item.revision }, 409);
    }

    if (normalized === "defer") {
      const deferred = actOnAttention(deps.db, itemId, item.revision, "defer", { defer_until: deferUntil }, auth.session.actor, now);
      const nextEvidence = {
        ...(deferred.evidence ?? {}),
        decision_source: "web",
        decision_channel: "web",
        deferred_at: now,
        defer_until: deferUntil,
        decision_actor: auth.session.actor,
      };
      deps.db.query("UPDATE control_attention SET evidence=? WHERE item_id=? AND revision=?").run(
        JSON.stringify(nextEvidence),
        itemId,
        deferred.revision,
      );
      const { cardPatched } = await patchFeishuCardBinding(deps, {
        itemId,
        revision: deferred.revision,
        decision: "defer",
        state: "deferred",
        actor: auth.session.actor,
      });
      deps.publishFocusEvent({ itemId, decision: "deferred", revision: deferred.revision, decisionSource: "web" });
      return jsonRes({
        ok: true,
        itemId,
        decision: "deferred",
        state: "deferred",
        revision: deferred.revision,
        deferUntil,
        decisionSource: "web",
        cardPatched,
      });
    }

    const hasDispatchLedger = tableExists(deps.db, "dispatch_attempts");
    let reservedAttemptId: string | null = null;
    if (hasDispatchLedger) {
      const canonicalTarget = String(item.evidence?.canonical_target || item.approval_id || item.item_id);
      const idempotencyKey =
        typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()
          ? body.idempotencyKey.trim()
          : `${itemId}:r${item.revision}:${normalized}`;
      const reserved = reserveDispatchAttempt(deps.db, {
        attentionItemId: itemId,
        idempotencyKey,
        canonicalTarget,
        payload: {
          decision: normalized,
          conclusion: item.conclusion,
          targetVersion: item.evidence?.target_version ?? null,
          preview: item.evidence?.preview ?? null,
        },
        nowMs: now,
      });
      if (!reserved.ok) {
        if (reserved.reason === "inherited_unknown_locked" && item.effect_state !== "unknown") {
          deps.db.query(
            "UPDATE control_attention SET effect_state='unknown', effect_detail=?, updated_at=? WHERE item_id=? AND state='open'",
          ).run(`inherited_unknown_from:${reserved.lockedAttempt.attemptId}`, now, itemId);
        }
        return jsonRes(
          {
            ok: false,
            error: reserved.reason,
            lockedAttemptId: reserved.lockedAttempt.attemptId,
            effectState: "unknown",
          },
          409,
        );
      }
      reservedAttemptId = reserved.attempt.attemptId;
    }

    const nextRevision = item.revision + 1;
    const nextEvidence = {
      ...(item.evidence ?? {}),
      selected_option: normalized,
      decision_source: "web",
      decision_channel: "web",
      decision_actor: auth.session.actor,
      decided_at: now,
      decision_reason: typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "workbench focus triage",
    };

    const txResult = deps.db.transaction((): { ok: true } | { ok: false; error: string } => {
      if (item.approval_id && item.consumer_owner) {
        const targetVersion = typeof item.evidence?.target_version === "string" ? item.evidence.target_version : undefined;
        const webActor = auth.session.actor.startsWith("web:") ? auth.session.actor : `web:${auth.session.actor}`;
        const ans = writeHumanAnswer(
          deps.db,
          item.consumer_owner,
          item.approval_id,
          normalized,
          webActor,
          now,
          targetVersion,
        );
        if (!ans.ok) return { ok: false, error: ans.reason };
      }

      const upd = deps.db.query(
        "UPDATE control_attention SET state='resolved', effect_state='succeeded', revision=?, defer_until=NULL, evidence=?, updated_at=? WHERE item_id=? AND revision=? AND state='open'",
      ).run(nextRevision, JSON.stringify(nextEvidence), now, itemId, item.revision);
      if (upd.changes !== 1) {
        throw new Error("stale_attention_cas_conflict");
      }
      if (tableExists(deps.db, "control_attention_events")) {
        try {
          deps.db.query(
            "INSERT INTO control_attention_events(item_id, revision, kind, detail, created_at) VALUES (?, ?, 'resolved', ?, ?)",
          ).run(
            itemId,
            nextRevision,
            JSON.stringify({ selected_option: normalized, actor: auth.session.actor, decision_source: "web" }),
            now,
          );
        } catch {}
      }
      if (normalized === "approve" && typeof item.work_id === "string" && item.work_id.trim()) {
        markWorkNoteVerified(deps.db, item.work_id, auth.session.actor || "owner", new Date(now).toISOString());
      }
      return { ok: true };
    });

    let committed: { ok: true } | { ok: false; error: string };
    try {
      committed = txResult();
    } catch (txErr) {
      if (reservedAttemptId) {
        settleDispatchAttempt(deps.db, reservedAttemptId, {
          state: "none",
          errorDetail: txErr instanceof Error ? txErr.message : "tx_aborted",
          nowMs: now,
        });
      }
      if (txErr instanceof Error && txErr.message === "stale_attention_cas_conflict") {
        return jsonRes({ ok: false, error: "stale_attention" }, 409);
      }
      throw txErr;
    }
    if (!committed.ok) {
      if (reservedAttemptId) {
        settleDispatchAttempt(deps.db, reservedAttemptId, {
          state: "none",
          errorDetail: committed.error,
          nowMs: now,
        });
      }
      return jsonRes({ ok: false, error: committed.error }, 409);
    }
    if (reservedAttemptId) {
      const extMsgId = typeof item.evidence?.external_message_id === "string" ? item.evidence.external_message_id : null;
      settleDispatchAttempt(deps.db, reservedAttemptId, {
        state: "confirmed",
        externalMsgId: extMsgId,
        nowMs: now,
      });
    }

    const { cardPatched } = await patchFeishuCardBinding(deps, {
      itemId,
      revision: nextRevision,
      decision: normalized,
      state: "resolved",
      actor: auth.session.actor,
    });
    if (normalized === "approve" && item.approval_id) {
      schedulePostDecisionLivenessCheck(
        deps.db,
        {
          attentionItemId: itemId,
          approvalId: item.approval_id,
          consumerOwner: item.consumer_owner,
          sessionId: typeof item.evidence?.session_id === "string" ? item.evidence.session_id : null,
        },
        (outcome) => {
          if (outcome.reopenedForJump) {
            deps.publishFocusEvent({
              itemId,
              event: "liveness_still_blocked",
              recommendedAction: "jump_terminal",
              checkedAt: outcome.checkedAt,
            });
          }
        },
      );
    }
    deps.publishFocusEvent({ itemId, decision: normalized, state: "resolved", revision: nextRevision, decisionSource: "web" });
    return jsonRes({
      ok: true,
      itemId,
      decision: normalized,
      state: "resolved",
      revision: nextRevision,
      decisionSource: "web",
      cardPatched,
    });
  } catch (err) {
    return jsonRes({ ok: false, error: err instanceof Error ? err.message : "focus_decision_failed" }, 409);
  }
}

export function handleFocusList(req: Request, deps: FocusRouteDeps): Response {
  const session = verifyOperatorSession(req, deps.auth);
  if (!session.ok) return jsonRes({ ok: false, error: "unauthorized", reason: session.reason }, 401);

  const now = Date.now();
  const items: Array<Record<string, unknown>> = [];
  const doneItems: Array<Record<string, unknown>> = [];

  if (tableExists(deps.db, "control_attention")) {
    const openRows = deps.db.query<Record<string, unknown>, []>(
      `SELECT item_id, conclusion, trigger, impact, recommendation, options, owner, expires_at,
              urgency, state, effect_state, effect_detail, decision_mode, source_link,
              defer_until, revision, evidence, created_at, updated_at, approval_id, work_id
       FROM control_attention
       WHERE state IN ('open', 'applying')
       ORDER BY created_at DESC LIMIT 50`,
    ).all();
    const doneRows = deps.db.query<Record<string, unknown>, []>(
      `SELECT item_id, conclusion, trigger, impact, recommendation, options, owner, expires_at,
              urgency, state, effect_state, effect_detail, decision_mode, source_link,
              defer_until, revision, evidence, created_at, updated_at, approval_id, work_id
       FROM control_attention
       WHERE state IN ('resolved', 'superseded')
       ORDER BY updated_at DESC LIMIT 20`,
    ).all();

    const materialMap = new Map<string, string>();
    if (tableExists(deps.db, "control_attention_material")) {
      try {
        const matRows = deps.db.query<{ item_id: string; fingerprint: string }, []>(
          "SELECT item_id, fingerprint FROM control_attention_material",
        ).all();
        for (const m of matRows) materialMap.set(String(m.item_id), String(m.fingerprint));
      } catch {}
    }

    for (const row of [...openRows, ...doneRows]) {
      const itemId = String(row.item_id);
      const rawState = String(row.state || "open");
      const rawUrgency = String(row.urgency || "").toLowerCase();
      const effectState = String(row.effect_state || "not_started");
      const evidenceObj = (safeJsonParse(row.evidence) as Record<string, unknown> | null) ?? null;
      const optionsParsed = safeJsonParse(row.options);
      const options = Array.isArray(optionsParsed) ? optionsParsed.map(String) : [];

      const isClosed = rawState === "resolved" || rawState === "superseded";
      const deferUntil = row.defer_until !== null && row.defer_until !== undefined ? Number(row.defer_until) : null;
      const isDeferred = !isClosed && deferUntil !== null && Number.isFinite(deferUntil) && deferUntil > now;
      const selectedOption = typeof evidenceObj?.selected_option === "string" ? evidenceObj.selected_option : "";
      const status = isClosed
        ? (selectedOption === "deny" || selectedOption === "denied" ? "denied" : "approved")
        : isDeferred
          ? "deferred"
          : "pending";
      const bucket = isClosed ? "done" : (isDeferred || rawUrgency === "inbox") ? "inbox" : "now";
      const createdAtIso = row.created_at ? new Date(Number(row.created_at)).toISOString() : undefined;
      const updatedAtIso = row.updated_at ? new Date(Number(row.updated_at)).toISOString() : undefined;
      const expiresAtIso = row.expires_at ? new Date(Number(row.expires_at)).toISOString() : undefined;
      const targetDigest =
        materialMap.get(itemId)
        || (typeof evidenceObj?.material_fingerprint === "string" ? evidenceObj.material_fingerprint : "")
        || (typeof evidenceObj?.target_version === "string" ? evidenceObj.target_version : "")
        || `r${Number(row.revision ?? 1)}`;
      const detailParts = [
        typeof evidenceObj?.summary === "string" ? evidenceObj.summary : "",
        typeof evidenceObj?.preview === "string" ? `拟外发预览：${evidenceObj.preview}` : "",
        row.effect_detail ? String(row.effect_detail) : "",
      ].filter(Boolean);
      const isCliAsk = itemId.startsWith("cli-ask:");
      const whyOwner = isCliAsk ? "direction" : deriveWhyOwner(row, evidenceObj);
      const stillBlockedForJump = evidenceObj?.still_blocked_after_decision === true || row.effect_detail === "still_blocked_after_decision";
      const isHighRiskGate = !isCliAsk && !stillBlockedForJump && (Boolean(row.approval_id) || requiresTwoStepArmForClass(whyOwner));
      const category = isHighRiskGate ? "gate" : rawUrgency === "now" || rawUrgency === "urgent" || stillBlockedForJump || isCliAsk ? "now" : "gate";
      const riskLevel = isCliAsk ? "low" : (requiresTwoStepArmForClass(whyOwner) || Boolean(row.approval_id) ? "high" : "medium");
      const externalMessageId =
        typeof evidenceObj?.external_message_id === "string" ? evidenceObj.external_message_id : undefined;
      const livenessCheckedAt =
        typeof evidenceObj?.liveness_checked_at === "number" ? evidenceObj.liveness_checked_at : undefined;
      const postDecisionLiveness =
        typeof evidenceObj?.post_decision_liveness === "string" ? evidenceObj.post_decision_liveness : undefined;
      const recommendedAction =
        typeof evidenceObj?.recommended_action === "string" ? evidenceObj.recommended_action : undefined;

      const clarifications = Array.isArray(evidenceObj?.clarifications) ? evidenceObj.clarifications : [];
      const latestAttempts = effectState === "unknown" ? listDispatchAttemptsForAttention(deps.db, itemId) : [];
      const unknownAttemptId = latestAttempts.find((a) => a.effectState === "unknown")?.attemptId;

      const projected = {
        id: itemId,
        category,
        bucket,
        title: String(row.conclusion || itemId),
        summary: String(row.trigger || row.impact || ""),
        detail: detailParts.length > 0 ? detailParts.join(" · ") : undefined,
        status,
        riskLevel,
        owner: row.owner ? String(row.owner) : "owner",
        impact: row.impact ? String(row.impact) : undefined,
        recommendation: row.recommendation ? String(row.recommendation) : undefined,
        options,
        decisionMode: row.decision_mode ? String(row.decision_mode) : "human_only",
        whyOwner,
        effectState,
        followUpStage: deriveFollowUpStage(rawState, effectState),
        targetDigest,
        revision: Number(row.revision ?? 1),
        ...(clarifications.length > 0 ? { clarifications } : {}),
        ...(isCliAsk && typeof evidenceObj?.session_id === "string" ? { sessionId: evidenceObj.session_id } : {}),
        ...(unknownAttemptId ? { unknownAttemptId } : {}),
        ...(expiresAtIso ? { expiresAt: expiresAtIso } : {}),
        ...(isDeferred ? { deferUntil } : {}),
        ...(row.work_id ? { topicId: String(row.work_id) } : {}),
        ...(row.source_link ? { sourceLink: String(row.source_link) } : {}),
        ...(externalMessageId ? { externalMessageId } : {}),
        ...(livenessCheckedAt ? { livenessCheckedAt } : {}),
        ...(postDecisionLiveness ? { postDecisionLiveness } : {}),
        ...(recommendedAction ? { recommendedAction } : {}),
        ...(createdAtIso ? { createdAt: createdAtIso, waitingSince: updatedAtIso || createdAtIso } : {}),
      };
      if (isClosed) doneItems.push(projected);
      else items.push(projected);
    }
  }
  if (tableExists(deps.db, "proactive_tasks")) {
    const rows = deps.db.query<Record<string, unknown>, []>(
      "SELECT id, title, description, status, next_run_at, created_at, updated_at FROM proactive_tasks WHERE status IN ('waiting_human', 'waiting_approval', 'blocked', 'paused', 'retry_wait') ORDER BY updated_at DESC LIMIT 30",
    ).all();
    for (const row of rows) {
      const taskId = String(row.id);
      const taskTitle = String(row.title || taskId);
      const taskStatus = String(row.status || "");
      const isDeferred = taskStatus === "retry_wait" || taskStatus === "paused";
      const overlapMatch = findPlanOverlaps(deps.db, { title: taskTitle, excludeIds: [taskId], limit: 1 })[0];
      const overlapWarning = overlapMatch
        ? { workId: overlapMatch.workId, title: overlapMatch.title, kind: overlapMatch.kind, matchReason: overlapMatch.matchReason }
        : undefined;
      items.push({
        id: `task:${taskId}`,
        category: "now",
        bucket: isDeferred ? "inbox" : "now",
        pole: "B",
        sessionId: taskId,
        title: taskTitle,
        summary: String(row.description || ""),
        status: isDeferred ? "deferred" : "pending",
        owner: "owner",
        whyOwner: taskStatus === "waiting_approval" ? "human_only" : "in_person",
        effectState: "not_started",
        followUpStage: "open",
        ...(overlapWarning ? { overlapWarning } : {}),
        ...(row.created_at ? { createdAt: String(row.created_at) } : {}),
        ...(row.updated_at ? { waitingSince: String(row.updated_at) } : {}),
      });
    }
  }
  let backpressure: { heldCount: number; heldReason?: string; staleSources: string[] } | undefined;
  if (tableExists(deps.db, "proactive_settings") || tableExists(deps.db, "proactive_source_health")) {
    let heldCount = 0;
    let heldReason: string | undefined;
    const staleSources: string[] = [];
    if (tableExists(deps.db, "proactive_settings")) {
      try {
        const settingRow = deps.db
          .query<{ value: string }, []>("SELECT value FROM proactive_settings WHERE key='pre_admission:held_summary'")
          .get();
        const parsed = safeJsonParse(settingRow?.value);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          heldCount = Number(rec.heldCount ?? 0) || 0;
          if (typeof rec.heldReason === "string" && rec.heldReason.trim()) heldReason = rec.heldReason.trim();
        }
      } catch {}
    }
    if (tableExists(deps.db, "proactive_source_health")) {
      try {
        const errRows = deps.db
          .query<{ source: string }, []>("SELECT source FROM proactive_source_health WHERE status='error' ORDER BY source")
          .all();
        for (const r of errRows) staleSources.push(String(r.source));
      } catch {}
    }
    if (heldCount > 0 || staleSources.length > 0) {
      backpressure = { heldCount, ...(heldReason ? { heldReason } : {}), staleSources };
    }
  }
  return jsonRes({ ok: true, items, doneItems, ...(backpressure ? { backpressure } : {}) }, 200);
}

const CLARIFY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * In-place clarification on an open AttentionItem (Persona `ApprovalQuestion` / `prepared_approvals` rule):
 * records question/answer without bumping `revision` or voiding the open approval card.
 */
export async function handleFocusClarify(req: Request, deps: FocusRouteDeps): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const itemId = typeof body.itemId === "string" ? body.itemId.trim() : "";
  const question = typeof body.question === "string" ? body.question.trim() : "";
  const answer = typeof body.answer === "string" && body.answer.trim() ? body.answer.trim() : undefined;
  if (!itemId || !question || question.length > 1000) {
    return jsonRes({ ok: false, error: "invalid_clarification_input" }, 400);
  }

  const item = getAttention(deps.db, itemId);
  if (!item) return jsonRes({ ok: false, error: "not_found" }, 404);
  if (item.state !== "open") {
    return jsonRes({ ok: false, error: "already_resolved", state: item.state }, 409);
  }

  const now = Date.now();
  const prevList = Array.isArray(item.evidence?.clarifications)
    ? (item.evidence.clarifications as Array<Record<string, unknown>>)
    : [];
  const entry = {
    id: `clr_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    question,
    ...(answer ? { answer, answeredAt: new Date(now).toISOString() } : {}),
    actor: auth.session.actor,
    askedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + CLARIFY_WINDOW_MS).toISOString(),
  };
  const nextList = [...prevList.slice(-19), entry];
  const nextEvidence = {
    ...(item.evidence ?? {}),
    clarifications: nextList,
  };

  // Deliberately keeps `revision` and `state='open'` untouched so Allow/Deny stay valid!
  deps.db.query("UPDATE control_attention SET evidence=?, updated_at=? WHERE item_id=? AND state='open'").run(
    JSON.stringify(nextEvidence),
    now,
    itemId,
  );
  deps.publishFocusEvent({ itemId, event: "clarified", clarificationId: entry.id });
  return jsonRes({
    ok: true,
    itemId,
    revision: item.revision,
    state: item.state,
    clarification: entry,
    clarifications: nextList,
  });
}

/**
 * Operator / read-only check reconciliation for `unknown` dispatch attempts:
 *   - `seen` -> confirms dispatch and resolves the AttentionItem cleanly
 *   - `known_unseen` -> clears the unknown lock so the operator may safely retry
 */
export async function handleFocusCheckUnknown(req: Request, deps: FocusRouteDeps): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const itemId = typeof body.itemId === "string" ? body.itemId.trim() : "";
  const verdict = typeof body.verdict === "string" ? body.verdict.trim() : "";
  const externalMsgId = typeof body.externalMsgId === "string" && body.externalMsgId.trim() ? body.externalMsgId.trim() : null;
  if (!itemId || !["seen", "known_unseen", "still_unknown"].includes(verdict)) {
    return jsonRes({ ok: false, error: "invalid_check_verdict" }, 400);
  }

  const item = getAttention(deps.db, itemId);
  if (!item) return jsonRes({ ok: false, error: "not_found" }, 404);
  const now = Date.now();
  const explicitAttemptId = typeof body.attemptId === "string" && body.attemptId.trim() ? body.attemptId.trim() : null;
  const attempts = listDispatchAttemptsForAttention(deps.db, itemId);
  const targetAttemptId = explicitAttemptId ?? attempts.find((a) => a.effectState === "unknown")?.attemptId ?? null;
  const reconciled = targetAttemptId
    ? reconcileUnknownAttempt(deps.db, targetAttemptId, verdict as "seen" | "known_unseen" | "still_unknown", {
        externalMsgId,
        nowMs: now,
      })
    : null;

  if (verdict === "seen") {
    const nextEvidence = {
      ...(item.evidence ?? {}),
      checked_verdict: "seen",
      checked_by: auth.session.actor,
      checked_at: now,
      ...(externalMsgId ? { external_message_id: externalMsgId } : {}),
    };
    deps.db.query(
      "UPDATE control_attention SET state='resolved', effect_state='succeeded', effect_detail='reconciled_seen', revision=revision+1, evidence=?, updated_at=? WHERE item_id=?",
    ).run(JSON.stringify(nextEvidence), now, itemId);
  } else if (verdict === "known_unseen") {
    const nextEvidence = {
      ...(item.evidence ?? {}),
      checked_verdict: "known_unseen",
      checked_by: auth.session.actor,
      checked_at: now,
    };
    deps.db.query(
      "UPDATE control_attention SET effect_state='not_started', effect_detail='reconciled_known_unseen', evidence=?, updated_at=? WHERE item_id=? AND effect_state='unknown'",
    ).run(JSON.stringify(nextEvidence), now, itemId);
  }

  deps.publishFocusEvent({ itemId, event: "unknown_reconciled", verdict });
  return jsonRes({ ok: true, itemId, verdict, attempt: reconciled });
}

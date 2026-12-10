import type { Database, SQLQueryBindings } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  recallExternalMessage,
  type RecallExternalMessageResult,
  type RecallMessageTransport,
} from "../adapters/message-recaller";
import { actOnAttention, getAttention } from "../control/store";
import { writeHumanAnswer } from "../decision-bot/mailbox";
import type { ConsumerOwner } from "../decision-bot/schema";
import {
  listMemoryRevisions,
  patchMemoryDoc,
  PersonalMemoryStore,
  rollbackMemoryDoc,
  TopicWriteLockedError,
  type MemoryActor,
  type MemoryPatchOperation,
  type MemoryResource,
} from "../personal-agent/memory";
import {
  parseMemoryDocKey,
  RESOURCE_MAX_BYTES,
  type MemoryDocument,
} from "../personal-agent/memory-markdown";
import { PersonalTopicService } from "../personal-agent/topics";
import { DEFAULT_ATTENTION_BREAKER_CONFIG, evaluateQuietHours } from "../proactive/attention-breaker";
import { ProactiveStore } from "../proactive/store";
import { tableExists } from "../shared/sqlite-helpers";
import {
  requireOperatorMutationAuth,
  verifyOperatorSession,
  type OperatorAuthOptions,
} from "./auth-middleware";
import type { TakeoverProxyPool } from "./takeover-proxy";
import { collectV2HealthMetrics } from "./v2-health-metrics";
import {
  handleMemoryDoc,
  handleMemoryPatch,
  handleMemoryRevisions,
  handleMemoryRollback,
} from "./v2-memory-routes";

export type V2EventCategory = "focus" | "topic" | "memory" | "governance";
const VALID_CATEGORIES = new Set<V2EventCategory>(["focus", "topic", "memory", "governance"]);

export interface V2StreamEvent {
  readonly id?: string;
  readonly category: V2EventCategory;
  readonly event: string;
  readonly timestamp: string;
  readonly payload: Record<string, unknown>;
}

export type V2EventSubscriber = (event: V2StreamEvent) => void;
export interface V2EventStreamSource {
  subscribe(listener: V2EventSubscriber): () => void;
  snapshot?(): readonly V2StreamEvent[];
}
export interface V2EventBus extends V2EventStreamSource {
  publish(event: Omit<V2StreamEvent, "timestamp"> & { timestamp?: string }): V2StreamEvent;
  subscriberCount(): number;
}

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

export interface V2ApiRouteContext {
  readonly db: Database;
  readonly auth: OperatorAuthOptions;
  readonly stateDir?: string;
  readonly takeoverPool?: TakeoverProxyPool;
  readonly onFocusCardPatch?: OnFocusCardPatch;
  readonly recallTransport?: RecallMessageTransport;
  readonly recallOwnerId?: string;
  readonly recallAuthorizedActors?: readonly string[];
  readonly eventSource?: V2EventStreamSource;
  readonly heartbeatIntervalMs?: number;
  readonly signal?: AbortSignal;
  readonly nowIso?: () => string;
}

const RECALL_FAIL_STATUS: Record<Extract<RecallExternalMessageResult, { ok: false }>["reason"], number> = {
  invalid_input: 400,
  unauthorized: 403,
  not_found: 404,
  already_recalled: 409,
  transport_timeout: 504,
  transport_failed: 502,
  ledger_update_failed: 500,
};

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

export function createV2EventBus(initialSnapshot: readonly V2StreamEvent[] = []): V2EventBus {
  const listeners = new Set<V2EventSubscriber>();
  let seq = 0;
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => initialSnapshot,
    publish(input) {
      seq += 1;
      const frame: V2StreamEvent = {
        id: input.id ?? `evt-${seq}`,
        category: input.category,
        event: input.event,
        timestamp: input.timestamp ?? new Date().toISOString(),
        payload: input.payload,
      };
      for (const listener of listeners) {
        try { listener(frame); } catch {}
      }
      return frame;
    },
    subscriberCount: () => listeners.size,
  };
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

function publishFocusEvent(ctx: V2ApiRouteContext, payload: Record<string, unknown>): void {
  const bus = ctx.eventSource as V2EventBus | undefined;
  if (bus && typeof bus.publish === "function") {
    bus.publish({ category: "focus", event: "focus_decided", payload });
  }
}

async function patchFeishuCardBinding(
  ctx: V2ApiRouteContext,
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

  if (tableExists(ctx.db, "channel_card_bindings")) {
    try {
      binding = ctx.db.query<
        { conversation_id: string; message_id: string | null; card_id: string | null; card_sequence: number },
        [string]
      >(
        "SELECT conversation_id, message_id, card_id, card_sequence FROM channel_card_bindings WHERE item_id=?",
      ).get(event.itemId);
      if (binding) {
        const lastState =
          event.decision === "defer" ? "Deferred" : event.decision === "approve" ? "Approved" : "Denied";
        const nextSeq = Number(binding.card_sequence ?? 0) + 1;
        ctx.db.query(
          "UPDATE channel_card_bindings SET last_revision=?, last_state=?, card_sequence=? WHERE item_id=?",
        ).run(event.revision, lastState, nextSeq, event.itemId);
        binding = { ...binding, card_sequence: nextSeq };
        bindingUpdated = true;
      }
    } catch {}
  }

  let cardPatched = false;
  if (ctx.onFocusCardPatch) {
    try {
      await ctx.onFocusCardPatch({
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

async function handleFocusDecision(req: Request, ctx: V2ApiRouteContext): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, ctx.auth);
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
    ensureFocusUpcomingDecisionsTable(ctx.db);
    const persistedDecision = normalized === "defer" ? "deferred" : normalized;
    ctx.db.query(
      `INSERT INTO focus_upcoming_decisions(item_id, upcoming_key, decision, actor, decision_source, defer_until, decided_at, updated_at)
       VALUES (?, ?, ?, ?, 'web', ?, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET
         decision = excluded.decision,
         actor = excluded.actor,
         decision_source = 'web',
         defer_until = excluded.defer_until,
         updated_at = excluded.updated_at`,
    ).run(itemId, upcomingKey, persistedDecision, auth.session.actor, normalized === "defer" ? deferUntil : null, now, now);

    if (tableExists(ctx.db, "proactive_events")) {
      try {
        ctx.db.query(
          "INSERT INTO proactive_events(id, kind, message, entity_id, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          `evt-focus-${now}-${Math.random().toString(36).slice(2, 8)}`,
          "focus.upcoming_decision",
          `Upcoming item ${upcomingKey} marked ${persistedDecision} via web`,
          itemId,
          JSON.stringify({ itemId, upcomingKey, decision: persistedDecision, actor: auth.session.actor, decision_source: "web" }),
          ctx.nowIso?.() ?? new Date(now).toISOString(),
        );
      } catch {}
    }
    publishFocusEvent(ctx, { itemId, decision: persistedDecision, decisionSource: "web" });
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
    if (!taskId || !tableExists(ctx.db, "proactive_tasks")) {
      return jsonRes({ ok: false, error: "not_found" }, 404);
    }
    const taskRow = ctx.db.query<{ id: string; status: string }, [string]>(
      "SELECT id, status FROM proactive_tasks WHERE id=?",
    ).get(taskId);
    if (!taskRow) return jsonRes({ ok: false, error: "not_found" }, 404);

    const nextStatus = normalized === "approve" ? "ready" : normalized === "deny" ? "cancelled" : "retry_wait";
    const nextRunAt = normalized === "defer" ? new Date(deferUntil).toISOString() : null;
    const nextError = normalized === "deny" ? "denied via web focus" : null;
    const updatedAtIso = ctx.nowIso?.() ?? new Date(now).toISOString();

    ctx.db.query(
      "UPDATE proactive_tasks SET status=?, next_run_at=?, error=?, updated_at=? WHERE id=?",
    ).run(nextStatus, nextRunAt, nextError, updatedAtIso, taskId);

    if (tableExists(ctx.db, "proactive_events")) {
      try {
        ctx.db.query(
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
    publishFocusEvent(ctx, { itemId, taskId, decision: normalized === "defer" ? "deferred" : normalized, status: nextStatus, decisionSource: "web" });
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
    const item = getAttention(ctx.db, itemId);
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
      const deferred = actOnAttention(ctx.db, itemId, item.revision, "defer", { defer_until: deferUntil }, auth.session.actor, now);
      const nextEvidence = {
        ...(deferred.evidence ?? {}),
        decision_source: "web",
        decision_channel: "web",
        deferred_at: now,
        defer_until: deferUntil,
        decision_actor: auth.session.actor,
      };
      ctx.db.query("UPDATE control_attention SET evidence=? WHERE item_id=? AND revision=?").run(
        JSON.stringify(nextEvidence),
        itemId,
        deferred.revision,
      );
      const { cardPatched } = await patchFeishuCardBinding(ctx, {
        itemId,
        revision: deferred.revision,
        decision: "defer",
        state: "deferred",
        actor: auth.session.actor,
      });
      publishFocusEvent(ctx, { itemId, decision: "deferred", revision: deferred.revision, decisionSource: "web" });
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

    const txResult = ctx.db.transaction((): { ok: true } | { ok: false; error: string } => {
      if (item.approval_id && item.consumer_owner) {
        const targetVersion = typeof item.evidence?.target_version === "string" ? item.evidence.target_version : undefined;
        const webActor = auth.session.actor.startsWith("web:") ? auth.session.actor : `web:${auth.session.actor}`;
        const ans = writeHumanAnswer(
          ctx.db,
          item.consumer_owner,
          item.approval_id,
          normalized,
          webActor,
          now,
          targetVersion,
        );
        if (!ans.ok) return { ok: false, error: ans.reason };
      }

      const upd = ctx.db.query(
        "UPDATE control_attention SET state='resolved', effect_state='succeeded', revision=?, defer_until=NULL, evidence=?, updated_at=? WHERE item_id=? AND revision=? AND state='open'",
      ).run(nextRevision, JSON.stringify(nextEvidence), now, itemId, item.revision);
      if (upd.changes !== 1) {
        throw new Error("stale_attention_cas_conflict");
      }
      if (tableExists(ctx.db, "control_attention_events")) {
        try {
          ctx.db.query(
            "INSERT INTO control_attention_events(item_id, revision, kind, detail, created_at) VALUES (?, ?, 'resolved', ?, ?)",
          ).run(
            itemId,
            nextRevision,
            JSON.stringify({ selected_option: normalized, actor: auth.session.actor, decision_source: "web" }),
            now,
          );
        } catch {}
      }
      return { ok: true };
    });

    let committed: { ok: true } | { ok: false; error: string };
    try {
      committed = txResult();
    } catch (txErr) {
      if (txErr instanceof Error && txErr.message === "stale_attention_cas_conflict") {
        return jsonRes({ ok: false, error: "stale_attention" }, 409);
      }
      throw txErr;
    }
    if (!committed.ok) {
      return jsonRes({ ok: false, error: committed.error }, 409);
    }

    const { cardPatched } = await patchFeishuCardBinding(ctx, {
      itemId,
      revision: nextRevision,
      decision: normalized,
      state: "resolved",
      actor: auth.session.actor,
    });
    publishFocusEvent(ctx, { itemId, decision: normalized, state: "resolved", revision: nextRevision, decisionSource: "web" });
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

async function handleMessageRecall(req: Request, ctx: V2ApiRouteContext): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, ctx.auth);
  if (!auth.ok) return auth.response;
  if (!ctx.recallTransport) return jsonRes({ ok: false, error: "recall_transport_unavailable" }, 503);
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const result = await recallExternalMessage(
    ctx.db,
    {
      receiptId: typeof body.receiptId === "string" ? body.receiptId : undefined,
      externalMessageId: typeof body.externalMessageId === "string" ? body.externalMessageId : undefined,
      consumerOwner: typeof body.consumerOwner === "string" ? (body.consumerOwner as ConsumerOwner) : undefined,
      approvalId: typeof body.approvalId === "string" ? body.approvalId : undefined,
      actor: auth.session.actor,
      ownerId: ctx.recallOwnerId,
      authorizedActors: ctx.recallAuthorizedActors,
      recalledAt: ctx.nowIso?.(),
    },
    ctx.recallTransport,
  );
  return result.ok
    ? jsonRes(result, 200)
    : jsonRes({ ...result, error: result.error ?? result.reason }, RECALL_FAIL_STATUS[result.reason] ?? 500);
}

function formatSseFrame(frame: V2StreamEvent): string {
  const idLine = frame.id ? `id: ${frame.id.replace(/[\r\n]/g, "")}\n` : "";
  const data = JSON.stringify({ category: frame.category, event: frame.event, timestamp: frame.timestamp, payload: frame.payload });
  return `${idLine}event: ${frame.category}\ndata: ${data}\n\n`;
}

function handleEventsStream(req: Request, url: URL, ctx: V2ApiRouteContext): Response {
  const session = verifyOperatorSession(req, ctx.auth);
  if (!session.ok) return jsonRes({ ok: false, error: "unauthorized", reason: session.reason }, 401);

  const rawCat = url.searchParams.get("categories");
  const filter = new Set<V2EventCategory>(
    rawCat
      ? rawCat.split(",").map((c) => c.trim() as V2EventCategory).filter((c) => VALID_CATEGORIES.has(c))
      : VALID_CATEGORIES,
  );
  const encoder = new TextEncoder();
  const heartbeatMs = ctx.heartbeatIntervalMs ?? 15_000;
  const signals = [req.signal, ctx.signal].filter((s): s is AbortSignal => Boolean(s));
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let unsubscribe: (() => void) | null = null;
      let timer: ReturnType<typeof setInterval> | null = null;
      const teardown = () => {
        if (closed) return;
        closed = true;
        if (timer) { clearInterval(timer); timer = null; }
        if (unsubscribe) { unsubscribe(); unsubscribe = null; }
        for (const sig of signals) sig.removeEventListener("abort", teardown);
        try { controller.close(); } catch {}
      };
      cleanup = teardown;
      const emit = (chunk: string) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(chunk)); } catch { teardown(); }
      };
      if (signals.some((sig) => sig.aborted)) { teardown(); return; }
      for (const sig of signals) sig.addEventListener("abort", teardown, { once: true });

      emit(": connected\n\n");
      const sendFrame = (frame: V2StreamEvent) => {
        if (VALID_CATEGORIES.has(frame.category) && filter.has(frame.category)) emit(formatSseFrame(frame));
      };
      for (const frame of ctx.eventSource?.snapshot?.() ?? []) sendFrame(frame);
      if (ctx.eventSource) unsubscribe = ctx.eventSource.subscribe(sendFrame);
      if (heartbeatMs > 0) {
        timer = setInterval(() => emit(`: heartbeat ${ctx.nowIso?.() ?? new Date().toISOString()}\n\n`), heartbeatMs);
        timer.unref?.();
      }
    },
    cancel() { cleanup(); },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

function handleFocusList(req: Request, ctx: V2ApiRouteContext): Response {
  const session = verifyOperatorSession(req, ctx.auth);
  if (!session.ok) return jsonRes({ ok: false, error: "unauthorized", reason: session.reason }, 401);

  const now = Date.now();
  const items: Array<Record<string, unknown>> = [];
  if (tableExists(ctx.db, "control_attention")) {
    const rows = ctx.db.query<Record<string, unknown>, []>(
      "SELECT item_id, conclusion, trigger, impact, urgency, state, defer_until, revision, created_at, approval_id, work_id FROM control_attention WHERE state = 'open' ORDER BY created_at DESC LIMIT 50",
    ).all();
    for (const row of rows) {
      const rawUrgency = String(row.urgency || "").toLowerCase();
      const category = rawUrgency === "now" || rawUrgency === "urgent" ? "now" : "gate";
      const deferUntil = row.defer_until !== null && row.defer_until !== undefined ? Number(row.defer_until) : null;
      const isDeferred = deferUntil !== null && Number.isFinite(deferUntil) && deferUntil > now;
      const createdAtIso = row.created_at ? new Date(Number(row.created_at)).toISOString() : undefined;
      items.push({
        id: String(row.item_id),
        category,
        title: String(row.conclusion || row.item_id),
        summary: String(row.trigger || row.impact || ""),
        status: isDeferred ? "deferred" : "pending",
        revision: Number(row.revision ?? 1),
        ...(isDeferred ? { deferUntil } : {}),
        ...(row.work_id ? { topicId: String(row.work_id) } : {}),
        ...(createdAtIso ? { createdAt: createdAtIso, waitingSince: createdAtIso } : {}),
      });
    }
  }
  if (tableExists(ctx.db, "proactive_tasks")) {
    const rows = ctx.db.query<Record<string, unknown>, []>(
      "SELECT id, title, description, status, next_run_at, created_at, updated_at FROM proactive_tasks WHERE status IN ('waiting_human', 'waiting_approval', 'blocked', 'paused', 'retry_wait') ORDER BY updated_at DESC LIMIT 30",
    ).all();
    for (const row of rows) {
      const taskStatus = String(row.status || "");
      const isDeferred = taskStatus === "retry_wait" || taskStatus === "paused";
      items.push({
        id: `task:${String(row.id)}`,
        category: "now",
        pole: "B",
        sessionId: String(row.id),
        title: String(row.title || row.id),
        summary: String(row.description || ""),
        status: isDeferred ? "deferred" : "pending",
        ...(row.created_at ? { createdAt: String(row.created_at) } : {}),
        ...(row.updated_at ? { waitingSince: String(row.updated_at) } : {}),
      });
    }
  }
  return jsonRes({ ok: true, items }, 200);
}

function handleTopicsList(req: Request, url: URL, ctx: V2ApiRouteContext): Response {
  const session = verifyOperatorSession(req, ctx.auth);
  if (!session.ok) return jsonRes({ ok: false, error: "unauthorized", reason: session.reason }, 401);

  if (!tableExists(ctx.db, "personal_memory_docs")) {
    return jsonRes({ ok: true, topics: [], activeTopicId: null, timeline: [], evidence: null }, 200);
  }
  const store = new ProactiveStore(ctx.stateDir ?? join(homedir(), ".overload"), { db: ctx.db });
  const service = new PersonalTopicService(store);
  const topics = service.listTopics();
  const requestedId = url.searchParams.get("topicId")?.trim() || null;
  const activeTopic = (requestedId ? topics.find((t) => t.id === requestedId) : null) ?? topics[0] ?? null;
  const activeTopicId = activeTopic?.id ?? null;

  const timeline: Array<Record<string, unknown>> = [];
  if (activeTopicId && tableExists(ctx.db, "proactive_events")) {
    const detail = service.getTopicDetail(activeTopicId);
    const entityIds = Array.from(
      new Set(
        [activeTopicId, detail?.topic.currentTaskId, ...(detail?.topic.previousTaskIds ?? [])].filter(
          (id): id is string => Boolean(id),
        ),
      ),
    );
    if (entityIds.length > 0) {
      const placeholders = entityIds.map(() => "?").join(",");
      const events = ctx.db.query<Record<string, unknown>, SQLQueryBindings[]>(
        `SELECT kind, message, entity_id, created_at FROM proactive_events WHERE entity_id IN (${placeholders}) ORDER BY created_at DESC, id DESC LIMIT 30`,
      ).all(...entityIds);
      for (const ev of events) {
        timeline.push({
          kind: String(ev.kind || "progress"),
          body: String(ev.message || ""),
          at: ev.created_at ? String(ev.created_at) : undefined,
        });
      }
    }
  }
  return jsonRes({ ok: true, topics, activeTopicId, timeline, evidence: null }, 200);
}

async function handleTopicContinue(req: Request, topicId: string, ctx: V2ApiRouteContext): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, ctx.auth);
  if (!auth.ok) return auth.response;
  const body = (await readJsonObject(req)) ?? {};

  const store = new ProactiveStore(ctx.stateDir ?? join(homedir(), ".overload"), { db: ctx.db });
  const service = new PersonalTopicService(store);
  const detail = service.getTopicDetail(topicId);
  if (!detail) return jsonRes({ ok: false, error: "topic_not_found", topicId }, 404);
  if (!detail.topic.allowAgentWrites) {
    return jsonRes({ ok: false, error: "topic_write_locked", topicId }, 403);
  }

  const prompt = typeof body.prompt === "string" && body.prompt.trim()
    ? body.prompt.trim()
    : `Continue topic ${detail.topic.title}`;
  const invocationId = typeof body.invocationId === "string" && body.invocationId.trim()
    ? body.invocationId.trim()
    : `web-continue-${topicId}-${Date.now()}`;

  const result = service.startTopic({ topicId, task: prompt, invocationId });
  if (result.status === "refused") {
    return jsonRes({ ok: false, error: result.reason, topicId }, result.reason === "write_locked" ? 403 : 400);
  }
  const bus = ctx.eventSource as V2EventBus | undefined;
  if (bus && typeof bus.publish === "function") {
    bus.publish({ category: "topic", event: "topic_continued", payload: { topicId, taskId: result.taskId } });
  }
  return jsonRes({ ok: true, ...result }, 200);
}

function handleGovernanceState(req: Request, ctx: V2ApiRouteContext): Response {
  const session = verifyOperatorSession(req, ctx.auth);
  if (!session.ok) return jsonRes({ ok: false, error: "unauthorized", reason: session.reason }, 401);

  const receipts: Array<Record<string, unknown>> = [];
  if (tableExists(ctx.db, "decision_receipts")) {
    const rows = ctx.db.query<Record<string, unknown>, []>(
      "SELECT receipt_id, consumer_owner, approval_id, external_message_id, outcome, consumed_at, recalled_at, recall_actor FROM decision_receipts ORDER BY consumed_at DESC LIMIT 50",
    ).all();
    for (const row of rows) {
      receipts.push({
        receiptId: row.receipt_id ? String(row.receipt_id) : undefined,
        externalMessageId: row.external_message_id ? String(row.external_message_id) : "",
        effectState: row.recalled_at ? "recalled" : String(row.outcome || "sent"),
        channel: row.consumer_owner ? String(row.consumer_owner) : undefined,
        sentAt: row.consumed_at ? String(row.consumed_at) : undefined,
        recalledAt: row.recalled_at ? String(row.recalled_at) : undefined,
        recallActor: row.recall_actor ? String(row.recall_actor) : undefined,
      });
    }
  }

  let pendingGateCount = 0;
  if (tableExists(ctx.db, "control_attention")) {
    const row = ctx.db.query<{ n: number }, []>(
      "SELECT COUNT(*) AS n FROM control_attention WHERE state = 'open'",
    ).get();
    pendingGateCount = row?.n ?? 0;
  }

  const quiet = evaluateQuietHours(
    Date.now(),
    DEFAULT_ATTENTION_BREAKER_CONFIG.quietStart,
    DEFAULT_ATTENTION_BREAKER_CONFIG.quietEnd,
    DEFAULT_ATTENTION_BREAKER_CONFIG.timezoneOffsetMinutes,
  );
  const breaker = {
    quietHoursActive: quiet.inQuietHours,
    quietWindow: `${DEFAULT_ATTENTION_BREAKER_CONFIG.quietStart}–${DEFAULT_ATTENTION_BREAKER_CONFIG.quietEnd}`,
    pendingGateCount,
    pendingGateLimit: 3,
    dailyElasticSentCount: 0,
    dailyQuota: DEFAULT_ATTENTION_BREAKER_CONFIG.maxDailyElasticPushes,
  };

  const takeoverSessions = ctx.takeoverPool?.listPublicSessions() ?? [];
  const metrics = collectV2HealthMetrics(ctx.db, ctx.nowIso?.());
  return jsonRes({ ok: true, receipts, breaker, takeoverSessions, metrics }, 200);
}

function handleHealthMetrics(req: Request, ctx: V2ApiRouteContext): Response {
  const session = verifyOperatorSession(req, ctx.auth);
  if (!session.ok) return jsonRes({ ok: false, error: "unauthorized", reason: session.reason }, 401);
  return jsonRes({ ok: true, ...collectV2HealthMetrics(ctx.db, ctx.nowIso?.()) }, 200);
}

/** Framework-agnostic v2 API router (Web Request / Response). Returns `null` if unmatched. */
export async function handleV2ApiRoute(req: Request, ctx: V2ApiRouteContext): Promise<Response | null> {
  const url = new URL(req.url);
  const { pathname } = url;

  if (pathname === "/api/proactive/context" && (req.method === "GET" || req.method === "POST")) {
    return jsonRes({ error: "route_removed", replacement: "/api/v2/events/stream" }, 410);
  }
  if (pathname === "/api/v2/focus") {
    return req.method === "GET" ? handleFocusList(req, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/focus/decide") {
    return req.method === "POST" ? handleFocusDecision(req, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/topics") {
    return req.method === "GET" ? handleTopicsList(req, url, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  const topicContinueMatch = pathname.match(/^\/api\/v2\/topics\/([^/]+)\/continue$/);
  if (topicContinueMatch) {
    return req.method === "POST"
      ? handleTopicContinue(req, decodeURIComponent(topicContinueMatch[1]), ctx)
      : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/memory/doc") {
    return req.method === "GET" ? handleMemoryDoc(req, url, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/governance") {
    return req.method === "GET" ? handleGovernanceState(req, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/metrics") {
    return req.method === "GET" ? handleHealthMetrics(req, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/memory/patch") {
    return req.method === "POST" ? handleMemoryPatch(req, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/memory/revisions") {
    return req.method === "GET" ? handleMemoryRevisions(req, url, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/memory/rollback") {
    return req.method === "POST" ? handleMemoryRollback(req, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/messages/recall") {
    return req.method === "POST" ? handleMessageRecall(req, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/events/stream") {
    return req.method === "GET" ? handleEventsStream(req, url, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  return null;
}

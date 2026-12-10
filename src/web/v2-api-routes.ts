import type { Database } from "bun:sqlite";
import {
  recallExternalMessage,
  type RecallExternalMessageResult,
  type RecallMessageTransport,
} from "../adapters/message-recaller";
import { loadAskModelConfig, saveAskModelConfig } from "../cli/ask-composer";
import type { ConsumerOwner } from "../decision-bot/schema";
import { DEFAULT_ATTENTION_BREAKER_CONFIG, evaluateQuietHours } from "../proactive/attention-breaker";
import { tableExists } from "../shared/sqlite-helpers";
import {
  requireOperatorMutationAuth,
  verifyOperatorSession,
  type OperatorAuthOptions,
} from "./auth-middleware";
import type { TakeoverProxyPool } from "./takeover-proxy";
import {
  handleFocusCheckUnknown,
  handleFocusClarify,
  handleFocusDecision,
  handleFocusList,
  type FocusCardPatchEvent,
  type FocusRouteDeps,
  type OnFocusCardPatch,
} from "./v2-focus-routes";
import { collectV2HealthMetrics } from "./v2-health-metrics";
import {
  handleMemoryDoc,
  handleMemoryPatch,
  handleMemoryRevisions,
  handleMemoryRollback,
} from "./v2-memory-routes";
import type { LaunchExecutor } from "../manage/launch";
import {
  createWorkRepo,
  handleSessionJump,
  handleTopicContinue,
  handleTopicsList,
  handleWorkArchive,
  handleWorkContinue,
  handleWorkContract,
  handleWorkCreate,
  handleWorkHandoff,
  handleWorkHandoffAbandon,
  handleWorkHandoffLaunch,
  handleWorkOverlapCheck,
  handleWorksList,
  handleWorkStop,
  handleWorkTurnSend,
  type WorkRouteDeps,
} from "./v2-work-routes";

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

export type { FocusCardPatchEvent, OnFocusCardPatch };

export interface V2ApiRouteContext {
  readonly db: Database;
  readonly auth: OperatorAuthOptions;
  readonly stateDir?: string;
  readonly configPath?: string;
  readonly ledgerPath?: string;
  readonly takeoverPool?: TakeoverProxyPool;
  readonly onFocusCardPatch?: OnFocusCardPatch;
  readonly recallTransport?: RecallMessageTransport;
  readonly recallOwnerId?: string;
  readonly recallAuthorizedActors?: readonly string[];
  readonly eventSource?: V2EventStreamSource;
  readonly heartbeatIntervalMs?: number;
  readonly signal?: AbortSignal;
  readonly nowIso?: () => string;
  readonly handoffExecutor?: LaunchExecutor;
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

function toFocusRouteDeps(ctx: V2ApiRouteContext): FocusRouteDeps {
  return {
    db: ctx.db,
    auth: ctx.auth,
    onFocusCardPatch: ctx.onFocusCardPatch,
    nowIso: ctx.nowIso,
    publishFocusEvent: (payload) => {
      const bus = ctx.eventSource as V2EventBus | undefined;
      if (bus && typeof bus.publish === "function") {
        bus.publish({ category: "focus", event: "focus_decided", payload });
      }
    },
  };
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

function toWorkRouteDeps(ctx: V2ApiRouteContext): WorkRouteDeps {
  return {
    db: ctx.db,
    auth: ctx.auth,
    stateDir: ctx.stateDir,
    ledgerPath: ctx.ledgerPath,
    nowIso: ctx.nowIso,
    handoffExecutor: ctx.handoffExecutor,
    publishEvent: (event, payload) => {
      const bus = ctx.eventSource as V2EventBus | undefined;
      if (bus && typeof bus.publish === "function") {
        bus.publish({ category: "topic", event, payload });
      }
    },
  };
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
  const executionFabric = createWorkRepo(toWorkRouteDeps(ctx)).getExecutionFabric();
  const askConfig = loadAskModelConfig({ stateDir: ctx.stateDir, configPath: ctx.configPath });
  return jsonRes({ ok: true, receipts, breaker, takeoverSessions, metrics, executionFabric, askConfig }, 200);
}

async function handleSaveAskConfig(req: Request, ctx: V2ApiRouteContext): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, ctx.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);
  const update: { enabled?: boolean; model?: string; timeoutMs?: number } = {};
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") return jsonRes({ ok: false, error: "invalid_enabled" }, 400);
    update.enabled = body.enabled;
  }
  if (body.model !== undefined) {
    if (typeof body.model !== "string") return jsonRes({ ok: false, error: "invalid_model" }, 400);
    update.model = body.model;
  }
  if (body.timeoutMs !== undefined) {
    const num = Number(body.timeoutMs);
    if (!Number.isInteger(num)) return jsonRes({ ok: false, error: "invalid_timeout_ms" }, 400);
    update.timeoutMs = num;
  }
  try {
    const askConfig = saveAskModelConfig(update, { stateDir: ctx.stateDir, configPath: ctx.configPath });
    return jsonRes({ ok: true, askConfig }, 200);
  } catch (err) {
    return jsonRes({ ok: false, error: err instanceof Error ? err.message : "save_failed" }, 400);
  }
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
    return req.method === "GET" ? handleFocusList(req, toFocusRouteDeps(ctx)) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/focus/decide") {
    return req.method === "POST" ? handleFocusDecision(req, toFocusRouteDeps(ctx)) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/focus/clarify") {
    return req.method === "POST" ? handleFocusClarify(req, toFocusRouteDeps(ctx)) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/focus/check-unknown") {
    return req.method === "POST" ? handleFocusCheckUnknown(req, toFocusRouteDeps(ctx)) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/works/overlap") {
    return req.method === "GET" ? handleWorkOverlapCheck(req, url, toWorkRouteDeps(ctx)) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/works") {
    const workDeps = toWorkRouteDeps(ctx);
    if (req.method === "GET") return handleWorksList(req, url, workDeps);
    if (req.method === "POST") return handleWorkCreate(req, workDeps);
    return jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  const workActionMatch = pathname.match(/^\/api\/v2\/works\/([^/]+)\/(continue|archive|stop|contract|handoff|turns)$/);
  if (workActionMatch) {
    if (req.method !== "POST") return jsonRes({ ok: false, error: "method_not_allowed" }, 405);
    const workDeps = toWorkRouteDeps(ctx);
    const targetId = decodeURIComponent(workActionMatch[1]);
    const action = workActionMatch[2];
    if (action === "continue") return handleWorkContinue(req, targetId, workDeps);
    if (action === "archive") return handleWorkArchive(req, targetId, workDeps);
    if (action === "contract") return handleWorkContract(req, targetId, workDeps);
    if (action === "handoff") return handleWorkHandoff(req, targetId, workDeps);
    if (action === "turns") return handleWorkTurnSend(req, targetId, workDeps);
    return handleWorkStop(req, targetId, workDeps);
  }
  const workHandoffOpMatch = pathname.match(/^\/api\/v2\/works\/([^/]+)\/handoffs\/([^/]+)\/(launch|abandon)$/);
  if (workHandoffOpMatch) {
    if (req.method !== "POST") return jsonRes({ ok: false, error: "method_not_allowed" }, 405);
    const workDeps = toWorkRouteDeps(ctx);
    const workId = decodeURIComponent(workHandoffOpMatch[1]);
    const handoffId = decodeURIComponent(workHandoffOpMatch[2]);
    return workHandoffOpMatch[3] === "launch"
      ? handleWorkHandoffLaunch(req, workId, handoffId, workDeps)
      : handleWorkHandoffAbandon(req, workId, handoffId, workDeps);
  }
  const sessionJumpMatch = pathname.match(/^\/api\/v2\/sessions\/([^/]+)\/jump$/);
  if (sessionJumpMatch) {
    if (req.method !== "POST") return jsonRes({ ok: false, error: "method_not_allowed" }, 405);
    return handleSessionJump(req, decodeURIComponent(sessionJumpMatch[1]), toWorkRouteDeps(ctx));
  }
  if (pathname === "/api/v2/topics") {
    return req.method === "GET" ? handleTopicsList(req, url, toWorkRouteDeps(ctx)) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  const topicContinueMatch = pathname.match(/^\/api\/v2\/topics\/([^/]+)\/continue$/);
  if (topicContinueMatch) {
    return req.method === "POST"
      ? handleTopicContinue(req, decodeURIComponent(topicContinueMatch[1]), toWorkRouteDeps(ctx))
      : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/memory/doc") {
    return req.method === "GET" ? handleMemoryDoc(req, url, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/governance") {
    return req.method === "GET" ? handleGovernanceState(req, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (pathname === "/api/v2/governance/ask-config") {
    return req.method === "POST" ? handleSaveAskConfig(req, ctx) : jsonRes({ ok: false, error: "method_not_allowed" }, 405);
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

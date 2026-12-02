import type { Database } from "bun:sqlite";
import {
  recallExternalMessage,
  type RecallExternalMessageResult,
  type RecallMessageTransport,
} from "../adapters/message-recaller";
import type { ConsumerOwner } from "../decision-bot/schema";
import {
  listMemoryRevisions,
  patchMemoryDoc,
  rollbackMemoryDoc,
  TopicWriteLockedError,
  type MemoryActor,
  type MemoryPatchOperation,
} from "../personal-agent/memory";
import {
  requireOperatorMutationAuth,
  verifyOperatorSession,
  type OperatorAuthOptions,
} from "./auth-middleware";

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

export interface V2ApiRouteContext {
  readonly db: Database;
  readonly auth: OperatorAuthOptions;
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

function resolveMemoryActor(raw: unknown, fallback: string): MemoryActor {
  return raw === "agent" || raw === "owner" ? raw : fallback === "agent" ? "agent" : "owner";
}

function memoryRejectStatus(reason: string): number {
  if (reason === "not_found" || reason === "revision_not_found") return 404;
  if (reason === "too_large") return 413;
  return reason === "writes_disabled" ? 403 : 400;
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

function mapMemoryWriteResponse(
  work: () => ReturnType<typeof patchMemoryDoc> | ReturnType<typeof rollbackMemoryDoc>,
): Response {
  try {
    const result = work();
    if (result.ok) return jsonRes(result, 200);
    if (result.status === "conflict") return jsonRes({ ...result, error: "revision_conflict" }, 409);
    return jsonRes({ ...result, error: result.reason }, memoryRejectStatus(result.reason));
  } catch (err) {
    if (err instanceof TopicWriteLockedError) {
      return jsonRes({ ok: false, error: "topic_write_locked", code: err.code, topicId: err.topicId, message: err.message }, 403);
    }
    throw err;
  }
}

async function handleMemoryPatch(req: Request, ctx: V2ApiRouteContext): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, ctx.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const docKey = typeof body.docKey === "string" ? body.docKey.trim() : "";
  const expectedRevision = body.expectedRevision;
  if (!docKey || (typeof expectedRevision !== "number" && typeof expectedRevision !== "string")) {
    return jsonRes({ ok: false, error: "missing_docKey_or_expectedRevision" }, 400);
  }
  return mapMemoryWriteResponse(() =>
    patchMemoryDoc(ctx.db, {
      docKey,
      expectedRevision,
      operations: Array.isArray(body.operations) ? (body.operations as MemoryPatchOperation[]) : undefined,
      operation: body.operation && typeof body.operation === "object" ? (body.operation as MemoryPatchOperation) : undefined,
      actor: resolveMemoryActor(body.actor, auth.session.actor),
      summary: typeof body.summary === "string" ? body.summary : undefined,
      maxBytes: typeof body.maxBytes === "number" ? body.maxBytes : undefined,
      createIfMissing: typeof body.createIfMissing === "boolean" ? body.createIfMissing : undefined,
      title: typeof body.title === "string" ? body.title : undefined,
      nowIso: ctx.nowIso?.(),
    }),
  );
}

function handleMemoryRevisions(req: Request, url: URL, ctx: V2ApiRouteContext): Response {
  const session = verifyOperatorSession(req, ctx.auth);
  if (!session.ok) return jsonRes({ ok: false, error: "unauthorized", reason: session.reason }, 401);
  const docKey = url.searchParams.get("docKey")?.trim() ?? "";
  if (!docKey) return jsonRes({ ok: false, error: "missing_docKey" }, 400);

  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit !== null ? Number(rawLimit) : undefined;
  if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
    return jsonRes({ ok: false, error: "invalid_limit" }, 400);
  }
  return jsonRes({ ok: true, docKey, revisions: listMemoryRevisions(ctx.db, docKey, limit) }, 200);
}

async function handleMemoryRollback(req: Request, ctx: V2ApiRouteContext): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, ctx.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const docKey = typeof body.docKey === "string" ? body.docKey.trim() : "";
  const toRevision = body.toRevision;
  if (!docKey || (typeof toRevision !== "number" && typeof toRevision !== "string")) {
    return jsonRes({ ok: false, error: "missing_docKey_or_toRevision" }, 400);
  }
  return mapMemoryWriteResponse(() =>
    rollbackMemoryDoc(ctx.db, {
      docKey,
      toRevision,
      expectedRevision:
        typeof body.expectedRevision === "number" || typeof body.expectedRevision === "string"
          ? body.expectedRevision
          : undefined,
      actor: resolveMemoryActor(body.actor, auth.session.actor),
      summary: typeof body.summary === "string" ? body.summary : undefined,
      nowIso: ctx.nowIso?.(),
    }),
  );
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

/** Framework-agnostic v2 API router (Web Request / Response). Returns `null` if unmatched. */
export async function handleV2ApiRoute(req: Request, ctx: V2ApiRouteContext): Promise<Response | null> {
  const url = new URL(req.url);
  const { pathname } = url;

  if (pathname === "/api/proactive/context" && (req.method === "GET" || req.method === "POST")) {
    return jsonRes({ error: "route_removed", replacement: "/api/v2/events/stream" }, 410);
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

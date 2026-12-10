#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { RecallMessageTransport } from "../adapters/message-recaller";
import { openStore } from "../control/store";
import { publishControlEvents } from "../control/outbox";
import { ingestContextSpool } from "../control/context-ingest";
import { reconcileEffectEvents, reconcileExtensionGateClosures } from "../decision-bot/mailbox";
import { initializeLedger } from "../ingest/ingest";
import { notificationCapability } from "../notify/nudge";
import { openAnswersDb } from "../orchestrator/approval";
import { SpoolWriter } from "../orchestrator/spool";
import { PluginSidecarManager, pluginRoute } from "../plugins";
import { openSqliteDb, registerPersistentDb, resolveControlDbPath, unregisterPersistentDb } from "../shared/sqlite";
import { conditionWaitsEnabled } from "../waits/gate";
import { redeemExchangeTicket } from "./auth-tickets";
import {
  buildStaticPageHeaders,
  DEFAULT_EXCHANGE_ENDPOINT,
  handleAuthExchange,
  handleAuthSession,
  requireOperatorMutationAuth,
  verifyOperatorSession,
  verifySameOrigin,
  WEB_OPERATOR_COOKIE,
  type OperatorAuthOptions,
} from "./auth-middleware";
import { handleControlAndDecisionRoutes } from "./control-routes";
import {
  bindOrRelease,
  checkOrigin,
  ensureCloseouts,
  ensureWebOperatorToken,
  envPort,
  isAgentFacingWriteRoute,
  validPort,
  warnInvalidConfig,
  type WebConfig,
} from "./http-helpers";
import { handleSelectionRoute, SelectionChipStore, type RouteAuthCheck } from "./selection-routes";
import { handleTakeoverRoute, TakeoverProxyPool } from "./takeover-proxy";
import {
  createV2EventBus,
  handleV2ApiRoute,
  type OnFocusCardPatch,
  type V2EventStreamSource,
} from "./v2-api-routes";
import { handoffRoute } from "./wait-routes";

export const DEFAULT_WEB_PORT = 4173;
export { WEB_OPERATOR_COOKIE, type WebConfig };

const DEFAULT_STATIC_ROOT = fileURLToPath(new URL("./static/", import.meta.url));
const WORKBENCH_PAGE_ROUTE_RE = /^\/(?:focus|now|inbox|done|topics|works|memory|governance|dashboard|plugins)(?:\/.*)?$/;
const PLUGIN_SIDECAR_PATH_RE = /^\/plugins\/[^/]+\/sidecar(?:\/|$)/;
const TAKEOVER_PATH_RE = /^\/takeover\/([^/]+)(\/.*)?$/;

export async function loadWebConfig(
  configPath = join(homedir(), ".overload", "config.json"),
  env: { OVERLOAD_WEB_PORT?: string } = process.env,
): Promise<WebConfig> {
  let value: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(configPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed;
    else warnInvalidConfig(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnInvalidConfig(configPath);
  }
  if (value.web_port !== undefined && !validPort(value.web_port)) warnInvalidConfig(configPath);
  if (validPort(value.web_port)) return { web_port: value.web_port };
  return { web_port: envPort(env.OVERLOAD_WEB_PORT) ?? DEFAULT_WEB_PORT };
}

export interface OverloadV2WebHandlerDeps {
  readonly db: Database;
  readonly operatorToken: string;
  readonly actor?: string;
  readonly cookieName?: string;
  readonly hmacSecret?: string;
  readonly allowedOrigins?: readonly string[];
  readonly staticRoot?: string;
  readonly selectionStore?: SelectionChipStore;
  readonly takeoverPool?: TakeoverProxyPool;
  readonly recallTransport?: RecallMessageTransport;
  readonly onFocusCardPatch?: OnFocusCardPatch;
  readonly recallOwnerId?: string;
  readonly recallAuthorizedActors?: readonly string[];
  readonly eventSource?: V2EventStreamSource;
  readonly heartbeatIntervalMs?: number;
  readonly nowMs?: () => number;
  readonly nowIso?: () => string;
  readonly controlPath?: string;
  readonly ledgerPath?: string;
  readonly orchestratorPath?: string;
  readonly policyPath?: string;
  readonly spoolRoot?: string;
  readonly pluginsDir?: string;
  readonly pluginSidecars?: PluginSidecarManager;
  readonly conditionWaits?: boolean;
  readonly boundPort?: () => number;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function contentTypeForFile(filePath: string): string {
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".json")) return "application/json; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

function extractRawPathname(rawUrl: string): string {
  const withoutOrigin = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, "");
  return withoutOrigin.split(/[?#]/)[0] || "/";
}

function hasPathTraversal(rawSubPath: string): boolean {
  let decoded = rawSubPath;
  try {
    decoded = decodeURIComponent(rawSubPath);
  } catch {
    return true;
  }
  return (
    rawSubPath.includes("..")
    || decoded.includes("..")
    || rawSubPath.includes("\\")
    || decoded.includes("\\")
    || rawSubPath.includes("\0")
    || decoded.includes("\0")
  );
}

function serveStaticUnderRoot(baseDir: string, rawSubPath: string): Response {
  if (!rawSubPath || hasPathTraversal(rawSubPath)) {
    return jsonResponse({ error: "invalid_path" }, 400);
  }
  const cleanRel = decodeURIComponent(rawSubPath).replace(/^\/+/, "");
  if (!cleanRel) return jsonResponse({ error: "invalid_path" }, 400);

  const rootResolved = resolve(baseDir);
  const targetResolved = resolve(rootResolved, cleanRel);
  if (targetResolved !== rootResolved && !targetResolved.startsWith(`${rootResolved}${sep}`)) {
    return jsonResponse({ error: "invalid_path" }, 400);
  }
  if (!existsSync(targetResolved) || !statSync(targetResolved).isFile()) {
    return jsonResponse({ error: "not_found" }, 404);
  }
  return new Response(readFileSync(targetResolved), {
    status: 200,
    headers: {
      "content-type": contentTypeForFile(targetResolved),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function buildRouteAuthCheck(authOptions: OperatorAuthOptions): RouteAuthCheck {
  return (req: Request): Response | boolean => {
    if (req.method === "GET" || req.method === "HEAD") {
      const session = verifyOperatorSession(req, authOptions);
      if (!session.ok) {
        return jsonResponse({ ok: false, error: "unauthorized", reason: session.reason }, 401);
      }
      return true;
    }
    const mutation = requireOperatorMutationAuth(req, authOptions);
    return mutation.ok ? true : mutation.response;
  };
}

export type TakeoverUpgradeAuthResult =
  | { readonly ok: true; readonly method: "session" | "ticket"; readonly sanitizedSearch: string }
  | { readonly ok: false; readonly response: Response };

/**
 * Enforces INV-08 operator authentication before upgrading `/takeover/:handle` to WebSocket.
 * Accepts either a valid operator session (HttpOnly cookie / Bearer token) or a single-use
 * exchange ticket (`?ticket=` or `x-auth-ticket`), stripping the ticket before upstream forwarding.
 */
function stripTicketFromSearch(searchParams: URLSearchParams): string {
  const cleaned = new URLSearchParams(searchParams);
  cleaned.delete("ticket");
  const qs = cleaned.toString();
  return qs ? `?${qs}` : "";
}

function matchesTakeoverTicketTargetPath(requestPathname: string, ticketTargetPath: string): boolean {
  const reqMatch = requestPathname.match(TAKEOVER_PATH_RE);
  if (!reqMatch) return false;
  let reqHandle: string;
  try {
    reqHandle = decodeURIComponent(reqMatch[1]);
  } catch {
    return false;
  }
  const cleanTarget = ticketTargetPath.split(/[?#]/)[0] || "";
  const ticketMatch = cleanTarget.match(TAKEOVER_PATH_RE);
  if (!ticketMatch) return false;
  let ticketHandle: string;
  try {
    ticketHandle = decodeURIComponent(ticketMatch[1]);
  } catch {
    return false;
  }
  return ticketHandle === reqHandle;
}

export function authorizeTakeoverUpgradeRequest(
  request: Request,
  db: Database,
  authOptions: OperatorAuthOptions,
  ticketOptions: { readonly hmacSecret?: string; readonly nowMs?: number } = {},
): TakeoverUpgradeAuthResult {
  const url = new URL(request.url);
  const session = verifyOperatorSession(request, authOptions);
  if (session.ok) {
    if (session.method === "cookie") {
      const originCheck = verifySameOrigin(request, authOptions, session.method);
      if (!originCheck.ok) {
        return {
          ok: false,
          response: jsonResponse({ ok: false, error: "forbidden_origin", reason: originCheck.reason }, 403),
        };
      }
    }
    return { ok: true, method: "session", sanitizedSearch: stripTicketFromSearch(url.searchParams) };
  }

  const rawTicket = url.searchParams.get("ticket")?.trim() || request.headers.get("x-auth-ticket")?.trim() || "";
  if (rawTicket) {
    const redeemed = redeemExchangeTicket(
      db,
      rawTicket,
      ticketOptions.nowMs ?? Date.now(),
      ticketOptions.hmacSecret ? { hmacSecret: ticketOptions.hmacSecret } : undefined,
    );
    if (redeemed.ok) {
      if (!matchesTakeoverTicketTargetPath(url.pathname, redeemed.targetPath)) {
        return {
          ok: false,
          response: jsonResponse(
            { ok: false, error: "forbidden_ticket_scope", reason: "ticket_target_mismatch" },
            403,
          ),
        };
      }
      return { ok: true, method: "ticket", sanitizedSearch: stripTicketFromSearch(url.searchParams) };
    }
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "unauthorized", reason: redeemed.reason }, 401),
    };
  }

  return {
    ok: false,
    response: jsonResponse({ ok: false, error: "unauthorized", reason: session.reason }, 401),
  };
}

/**
 * Thin-wiring Overload 2.0 Web Request dispatcher (zero port binding required for E2E tests).
 * Enforces INV-08 (`GET /` never emits `Set-Cookie`), mounts `/auth/exchange`, `/api/v2/*`,
 * `/api/proactive/context` (410 Gone), `/api/v2/selection/*`, `/api/v2/takeover/*`,
 * `/takeover/:handle`, `/api/plugins*`, live extension control-plane routes, and static `/v2/*`.
 */
export function createOverloadV2WebHandler(
  deps: OverloadV2WebHandlerDeps,
): (request: Request) => Promise<Response> {
  const staticRoot = resolve(deps.staticRoot ?? DEFAULT_STATIC_ROOT);
  const v2StaticRoot = join(staticRoot, "v2");
  const selectionStore = deps.selectionStore ?? new SelectionChipStore({ db: deps.db });
  const takeoverPool = deps.takeoverPool ?? new TakeoverProxyPool();
  const eventSource = deps.eventSource ?? createV2EventBus();
  const ownedSidecars = deps.pluginSidecars ? null : new PluginSidecarManager();
  const sidecars = deps.pluginSidecars ?? ownedSidecars!;

  const authOptions: OperatorAuthOptions = {
    operatorToken: deps.operatorToken,
    actor: deps.actor ?? "owner",
    cookieName: deps.cookieName ?? WEB_OPERATOR_COOKIE,
    allowedOrigins: deps.allowedOrigins,
    strictOriginForCookie: true,
  };
  const routeAuthCheck = buildRouteAuthCheck(authOptions);

  return async function handleOverloadV2Request(request: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return jsonResponse({ error: "invalid_url" }, 400);
    }

    const rawPath = extractRawPathname(request.url);
    const { pathname } = url;

    try {
      // 1. Static /v2/* ES Modules (check rawPath before URL normalization to block /v2/../../etc/passwd)
      if (request.method === "GET" && (rawPath.startsWith("/v2/") || pathname.startsWith("/v2/"))) {
        const sub = rawPath.startsWith("/v2/") ? rawPath.slice(4) : pathname.slice(4);
        return serveStaticUnderRoot(v2StaticRoot, sub);
      }

      // 2. Static /static/* assets
      if (request.method === "GET" && (rawPath.startsWith("/static/") || pathname.startsWith("/static/"))) {
        const sub = rawPath.startsWith("/static/") ? rawPath.slice(8) : pathname.slice(8);
        return serveStaticUnderRoot(staticRoot, sub);
      }

      // 3. INV-08: GET / and workbench SPA routes NEVER emit Set-Cookie (preserve /plugins/:id/sidecar/* for plugin proxy)
      if (
        request.method === "GET" &&
        (pathname === "/" || (WORKBENCH_PAGE_ROUTE_RE.test(pathname) && !PLUGIN_SIDECAR_PATH_RE.test(pathname)))
      ) {
        const indexPath = join(staticRoot, "index.html");
        if (!existsSync(indexPath)) return jsonResponse({ error: "index_not_found" }, 404);
        return new Response(readFileSync(indexPath), {
          status: 200,
          headers: buildStaticPageHeaders(),
        });
      }

      // 4. INV-08: Single-use ticket exchange (GET|POST /auth/exchange)
      if (pathname === DEFAULT_EXCHANGE_ENDPOINT) {
        return await handleAuthExchange(request, deps.db, {
          operatorToken: deps.operatorToken,
          cookieName: authOptions.cookieName,
          hmacSecret: deps.hmacSecret,
          nowMs: deps.nowMs?.(),
        });
      }

      if (pathname === "/auth/session") {
        return await handleAuthSession(request, { ...authOptions, maxAgeSec: 604800 });
      }

      // 5. Internal extension capability probe
      if (request.method === "GET" && pathname === "/api/capabilities") {
        return jsonResponse({
          notifications: notificationCapability(),
          web: { available: true, bind: "127.0.0.1", port: deps.boundPort?.() ?? DEFAULT_WEB_PORT },
        });
      }

      // 6. Modular v2 API routes (410 /api/proactive/context, focus/works/topics/memory/governance, recall, SSE)
      const v2Response = await handleV2ApiRoute(request, {
        db: deps.db,
        auth: authOptions,
        stateDir: deps.spoolRoot,
        ledgerPath: deps.ledgerPath,
        takeoverPool,
        onFocusCardPatch: deps.onFocusCardPatch,
        recallTransport: deps.recallTransport,
        recallOwnerId: deps.recallOwnerId,
        recallAuthorizedActors: deps.recallAuthorizedActors,
        eventSource,
        heartbeatIntervalMs: deps.heartbeatIntervalMs,
        nowIso: deps.nowIso,
      });
      if (v2Response) return v2Response;

      // 7. Cross-pane selection chips routes (/api/v2/selection/*)
      const selectionResponse = await handleSelectionRoute(request, selectionStore, routeAuthCheck);
      if (selectionResponse) return selectionResponse;

      // 8. Loopback noVNC takeover routes (/api/v2/takeover/* & /takeover/:handle)
      const takeoverResponse = await handleTakeoverRoute(request, takeoverPool, routeAuthCheck);
      if (takeoverResponse) return takeoverResponse;

      // 9. Plugin routes (/api/plugins/* & /plugins/:id/sidecar/*)
      if (pathname === "/api/plugins" || pathname.startsWith("/api/plugins/") || pathname.startsWith("/plugins/")) {
        const authResult = await routeAuthCheck(request);
        if (authResult instanceof Response) return authResult;
        if (authResult === false) return jsonResponse({ ok: false, error: "unauthorized" }, 401);
        const pluginRes = await pluginRoute(request, url, {
          stateDir: deps.spoolRoot,
          pluginsDir: deps.pluginsDir,
          sidecars,
        });
        if (pluginRes) return pluginRes;
      }

      // 10. Live internal extension control-plane routes (/api/permission/*, /api/decision/*, /api/handoff/*)
      if (deps.controlPath) {
        const port = deps.boundPort?.() ?? (Number(url.port) || DEFAULT_WEB_PORT);
        const isExtensionRoute = isAgentFacingWriteRoute(pathname);
        if (isExtensionRoute) {
          const originErr = checkOrigin(request, port);
          if (originErr) return originErr;
        }
        const handoffRes = await handoffRoute(request, url, deps.controlPath);
        if (handoffRes) return handoffRes;

        if (!isExtensionRoute) {
          const authResult = await routeAuthCheck(request);
          if (authResult instanceof Response) return authResult;
          if (authResult === false) return jsonResponse({ ok: false, error: "unauthorized" }, 401);
        }
        const controlRes = await handleControlAndDecisionRoutes(request, url, {
          controlPath: deps.controlPath,
          ledgerPath: deps.ledgerPath ?? join(dirname(deps.controlPath), "ledger.db"),
          orchestratorPath: deps.orchestratorPath ?? deps.controlPath,
          policyPath: deps.policyPath,
          actor: deps.actor,
          options: { conditionWaits: deps.conditionWaits },
        });
        if (controlRes) return controlRes;
      }

      return jsonResponse({ error: "not_found" }, 404);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`overload web: ${request.method} ${pathname}: ${msg}`);
      return jsonResponse({ error: "internal_server_error" }, 500);
    }
  };
}

export interface StartWebServerOptions extends Partial<OverloadV2WebHandlerDeps> {
  readonly port?: number;
  readonly dbPath?: string;
  readonly controlPath?: string;
  readonly ledgerPath?: string;
  readonly orchestratorPath?: string;
  readonly policyPath?: string;
  readonly operatorTokenPath?: string;
  readonly spoolRoot?: string;
  readonly pluginsDir?: string;
  readonly publishIntervalMs?: number;
  readonly contextIngest?: { max_files?: number; max_lines?: number; max_bytes?: number };
  readonly conditionWaits?: boolean;
  readonly onMutation?: () => void;
}

interface TakeoverWsData {
  readonly upstreamUrl: string;
  readonly headers: Record<string, string>;
  readonly protocols?: string[];
  upstream?: WebSocket;
  pending: Array<string | ArrayBuffer | Uint8Array>;
}

/** Starts the loopback-only Overload 2.0 Web server with noVNC WebSocket tunneling and plugin sidecars. */
export function startWebServer(options: StartWebServerOptions = {}) {
  const explicitControlPath = options.controlPath ?? options.dbPath;
  const ownsDb = !options.db;
  const isMemoryDb = explicitControlPath === ":memory:";
  const controlPath = options.db
    ? (explicitControlPath && !isMemoryDb ? explicitControlPath : undefined)
    : (isMemoryDb ? undefined : (explicitControlPath ?? resolveControlDbPath(undefined, { caller: "startWebServer" })));

  const db = options.db ?? (controlPath ? openAnswersDb(controlPath) : new Database(":memory:"));
  if (ownsDb && controlPath) registerPersistentDb(controlPath, db);

  const ledgerPath = options.ledgerPath ?? process.env.OVERLOAD_LEDGER_PATH ?? (controlPath ? join(dirname(controlPath), "ledger.db") : join(homedir(), ".overload", "ledger.db"));
  const orchestratorPath = options.orchestratorPath ?? process.env.OVERLOAD_ORCHESTRATOR_PATH ?? controlPath;
  const spoolRoot = options.spoolRoot ?? process.env.OVERLOAD_SPOOL_ROOT ?? join(homedir(), ".overload");
  const operatorTokenPath = options.operatorTokenPath ?? process.env.OVERLOAD_WEB_TOKEN_PATH ?? (controlPath ? join(dirname(controlPath), "web.token") : undefined);
  const operatorToken = options.operatorToken ?? (operatorTokenPath ? ensureWebOperatorToken(operatorTokenPath) : randomBytes(32).toString("hex"));
  const actor = options.actor ?? process.env.OVERLOAD_ACTOR ?? undefined;
  const port = options.port ?? DEFAULT_WEB_PORT;
  const conditionWaits = options.conditionWaits ?? conditionWaitsEnabled();

  const persistentOrchestrator = controlPath && orchestratorPath && orchestratorPath !== controlPath
    ? openStore(orchestratorPath)
    : null;
  if (persistentOrchestrator && orchestratorPath) registerPersistentDb(orchestratorPath, persistentOrchestrator);

  let timer: ReturnType<typeof setInterval> | null = null;
  let ingestTimer: ReturnType<typeof setInterval> | null = null;
  if (controlPath && orchestratorPath) {
    const ledger = openSqliteDb(ledgerPath, { caller: "web.initLedger" });
    try { initializeLedger(ledger); } finally { ledger.close(); }
    ensureCloseouts(ledgerPath);
    let publishing = false;
    const publish = () => {
      if (publishing) return;
      publishing = true;
      const control = openAnswersDb(controlPath);
      const orchestrator = openStore(orchestratorPath);
      const spool = new SpoolWriter(orchestrator, spoolRoot);
      try {
        reconcileEffectEvents(control, ledgerPath);
        reconcileExtensionGateClosures(control);
        publishControlEvents(control, ledgerPath, (detail) => spool.emit(`control:${String(detail.event_id)}`, "control_event", detail));
      } finally {
        spool.close();
        orchestrator.close();
        control.close();
        publishing = false;
      }
    };
    publish();
    timer = setInterval(publish, options.publishIntervalMs ?? 10_000);
    timer.unref?.();

    let spoolReady = false;
    try {
      const probeOrch = openStore(orchestratorPath);
      try { new SpoolWriter(probeOrch, spoolRoot).close(); spoolReady = true; } finally { probeOrch.close(); }
    } catch {}
    if (spoolReady) {
      const ingest = () => {
        let control: Database | null = null;
        try {
          control = openAnswersDb(controlPath);
          const orchestrator = openStore(orchestratorPath);
          try {
            const spool = new SpoolWriter(orchestrator, spoolRoot);
            try { ingestContextSpool(control, spool.dir, options.contextIngest); } finally { spool.close(); }
          } finally { orchestrator.close(); }
        } catch {} finally { control?.close(); }
      };
      ingest();
      ingestTimer = setInterval(ingest, options.publishIntervalMs ?? 10_000);
      ingestTimer.unref?.();
    }
  }

  const pluginSidecars = options.pluginSidecars ?? new PluginSidecarManager();
  const takeoverPool = options.takeoverPool ?? new TakeoverProxyPool();
  let boundServerPort = port;

  const handler = createOverloadV2WebHandler({
    ...options,
    db,
    operatorToken,
    actor,
    controlPath,
    ledgerPath,
    orchestratorPath,
    spoolRoot,
    pluginSidecars,
    takeoverPool,
    conditionWaits,
    boundPort: () => boundServerPort,
  });

  const cleanup = () => {
    pluginSidecars.stopAll();
    if (timer) clearInterval(timer);
    if (ingestTimer) clearInterval(ingestTimer);
    if (ownsDb) {
      if (controlPath) unregisterPersistentDb(controlPath, db);
      try { db.close(); } catch {}
    }
    if (persistentOrchestrator && orchestratorPath) {
      unregisterPersistentDb(orchestratorPath, persistentOrchestrator);
      try { persistentOrchestrator.close(); } catch {}
    }
  };

  const wsAuthOptions: OperatorAuthOptions = {
    operatorToken,
    actor: actor ?? "owner",
    cookieName: options.cookieName ?? WEB_OPERATOR_COOKIE,
    allowedOrigins: options.allowedOrigins,
    strictOriginForCookie: true,
  };

  const server = bindOrRelease(() => Bun.serve<TakeoverWsData>({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 255,
    async fetch(request, srv) {
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const url = new URL(request.url);
        const match = url.pathname.match(TAKEOVER_PATH_RE);
        if (match) {
          const authCheck = authorizeTakeoverUpgradeRequest(request, db, wsAuthOptions, {
            hmacSecret: options.hmacSecret,
            nowMs: options.nowMs?.(),
          });
          if (!authCheck.ok) return authCheck.response;
          let handle: string;
          try {
            handle = decodeURIComponent(match[1]);
          } catch {
            return jsonResponse({ error: "invalid_takeover_handle" }, 400);
          }
          const forward = takeoverPool.buildUpstreamForwardRequest(
            handle,
            `${match[2] ?? "/"}${authCheck.sanitizedSearch}`,
            request.headers,
          );
          if (!forward.ok) return jsonResponse({ error: forward.error }, forward.status);
          const wsUrl = forward.url.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
          const protoHeader = request.headers.get("sec-websocket-protocol");
          const protocols = protoHeader ? protoHeader.split(",").map((p) => p.trim()).filter(Boolean) : undefined;
          const upgraded = srv.upgrade(request, {
            data: {
              upstreamUrl: wsUrl,
              headers: Object.fromEntries(forward.headers.entries()),
              protocols,
              pending: [],
            },
          });
          if (upgraded) return undefined as unknown as Response;
          return jsonResponse({ error: "websocket_upgrade_failed" }, 400);
        }
      }
      const response = await handler(request);
      if (
        options.onMutation &&
        response.status < 400 &&
        request.method !== "GET" &&
        request.method !== "HEAD" &&
        request.method !== "OPTIONS"
      ) {
        options.onMutation();
      }
      return response;
    },
    websocket: {
      open(ws) {
        const { upstreamUrl, headers, protocols } = ws.data;
        const upstream = new WebSocket(upstreamUrl, { headers, protocols } as unknown as string[]);
        upstream.binaryType = "arraybuffer";
        ws.data.upstream = upstream;
        upstream.addEventListener("open", () => {
          for (const queued of ws.data.pending) upstream.send(queued);
          ws.data.pending.length = 0;
        });
        upstream.addEventListener("message", (event) => {
          try { ws.send(event.data as string | ArrayBuffer); } catch {}
        });
        upstream.addEventListener("close", (event) => {
          try { ws.close(event.code, event.reason); } catch {}
        });
        upstream.addEventListener("error", () => {
          try { ws.close(1011, "upstream_websocket_error"); } catch {}
        });
      },
      message(ws, message) {
        const upstream = ws.data.upstream;
        if (!upstream) return;
        if (upstream.readyState === WebSocket.OPEN) {
          upstream.send(message);
        } else if (upstream.readyState === WebSocket.CONNECTING) {
          ws.data.pending.push(message);
        }
      },
      close(ws, code, reason) {
        try { ws.data.upstream?.close(code, reason); } catch {}
      },
    },
  }), cleanup);

  boundServerPort = server.port ?? port;
  if (boundServerPort > 0) takeoverPool.setBoundPort(boundServerPort);

  const originalStop = server.stop.bind(server);
  server.stop = ((closeActiveConnections?: boolean) => {
    cleanup();
    return originalStop(closeActiveConnections);
  }) as typeof server.stop;

  return server;
}

if (import.meta.main) {
  const config = await loadWebConfig();
  const server = startWebServer({ port: config.web_port });
  console.log(`overload web listening on http://${server.hostname}:${server.port}`);
}

import { randomBytes } from "node:crypto";
import type { RouteAuthCheck } from "./selection-routes";

export const DEFAULT_TAKEOVER_HOST = "127.0.0.1";
export const DEFAULT_TAKEOVER_PORT = 6080;
export const DEFAULT_TAKEOVER_TTL_MS = 15 * 60_000;
export const MAX_TAKEOVER_TTL_MS = 4 * 60 * 60_000;

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);
const SESSION_HANDLE_REGEX = /^[a-f0-9]{64}$/;
const MAX_REVOKED_HISTORY = 1000;

const STRIPPED_CLIENT_HEADERS = new Set([
  "authorization", "proxy-authorization", "x-vnc-password", "x-takeover-secret", "x-api-key",
  "x-auth-ticket",
  "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "forwarded",
  "host", "cookie", "keep-alive", "transfer-encoding", "te", "trailer",
]);

export type TakeoverFetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface TakeoverProxyPoolOptions {
  readonly bindHost?: string;
  readonly port?: number;
  readonly defaultTtlMs?: number;
  readonly now?: () => number;
  readonly fetcher?: TakeoverFetcher;
}

export interface CreateTakeoverSessionInput {
  readonly topicId: string;
  readonly upstreamUrl: string;
  readonly upstreamSecret: string;
  readonly ttlMs?: number;
  readonly authHeaderName?: string;
  readonly authScheme?: string;
}

export interface TakeoverSessionPublicView {
  readonly sessionHandle: string;
  readonly topicId: string;
  readonly entryUrl: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly status: "active";
}

interface TakeoverSessionInternal {
  readonly sessionHandle: string;
  readonly topicId: string;
  readonly upstreamUrl: URL;
  readonly upstreamSecret: string;
  readonly authHeaderName: string;
  readonly authScheme: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export type ForwardRequestResult =
  | { readonly ok: true; readonly url: string; readonly headers: Headers; readonly sessionHandle: string; readonly topicId: string }
  | { readonly ok: false; readonly status: 400 | 404 | 410; readonly error: "invalid_path" | "session_not_found" | "session_expired" | "session_revoked" };

/** INV-08: Enforces strict loopback-only bind host (`127.0.0.1` or `localhost`). */
export function assertLoopbackHost(rawHost: string): "127.0.0.1" | "localhost" {
  if (typeof rawHost !== "string") throw new Error("INV-08 violation: bind host must be 127.0.0.1 or localhost");
  const normalized = rawHost.trim().toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(normalized)) {
    throw new Error(`INV-08 violation: takeover proxy refuses non-loopback host "${rawHost}"; only 127.0.0.1 or localhost is permitted`);
  }
  return normalized as "127.0.0.1" | "localhost";
}

function assertValidPort(port: number): number {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid takeover proxy port: ${String(port)}`);
  return port;
}

function assertUpstreamLoopbackHost(rawHost: string): void {
  const host = rawHost.trim().toLowerCase();
  if (host !== "[::1]" && host !== "::1") {
    assertLoopbackHost(rawHost);
  }
}

function parseUpstreamUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) throw new Error("upstreamUrl is required");
  let parsed: URL;
  try { parsed = new URL(rawUrl.trim()); } catch { throw new Error("upstreamUrl must be a valid http(s) URL"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`Unsupported upstreamUrl protocol: ${parsed.protocol}`);
  if (parsed.username || parsed.password) throw new Error("INV-08 violation: upstreamUrl must not embed credentials in URL");
  assertUpstreamLoopbackHost(parsed.hostname);
  return parsed;
}

function hasDotDotTraversal(raw: string): boolean {
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { return true; }
  for (const candidate of [raw, decoded]) {
    const pathOnly = candidate.split(/[?#]/)[0] ?? "";
    const segments = pathOnly.split("/");
    if (segments.some(seg => seg === ".." || seg === ".")) return true;
  }
  return false;
}

function normalizeForwardPath(pathAndQuery: string): string | null {
  const raw = pathAndQuery || "/";
  if (/[\r\n\\\0]/.test(raw) || /^https?:\/\//i.test(raw) || raw.startsWith("//")) return null;
  if (hasDotDotTraversal(raw)) return null;
  return raw.startsWith("/") ? raw : `/${raw}`;
}

function combineUpstreamUrl(base: URL, normalizedPath: string): string {
  assertUpstreamLoopbackHost(base.hostname);
  const basePath = base.pathname.endsWith("/") ? base.pathname.slice(0, -1) : base.pathname;
  const qIdx = normalizedPath.indexOf("?");
  const subPath = qIdx === -1 ? normalizedPath : normalizedPath.slice(0, qIdx);
  const query = qIdx === -1 ? "" : normalizedPath.slice(qIdx);
  return `${base.origin}${basePath}${subPath}${query}`;
}

export class TakeoverProxyPool {
  readonly bindHost: "127.0.0.1" | "localhost";
  readonly port: number;
  #publicPort: number | null;
  readonly #defaultTtlMs: number;
  readonly #now: () => number;
  readonly #fetcher: TakeoverFetcher;
  readonly #sessions = new Map<string, TakeoverSessionInternal>();
  readonly #revokedHandles = new Set<string>();

  constructor(options: TakeoverProxyPoolOptions = {}) {
    this.bindHost = assertLoopbackHost(options.bindHost ?? DEFAULT_TAKEOVER_HOST);
    this.port = assertValidPort(options.port ?? DEFAULT_TAKEOVER_PORT);
    this.#publicPort = options.port !== undefined ? this.port : null;
    this.#defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TAKEOVER_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#fetcher = options.fetcher ?? ((url, init) => fetch(url, init));
  }

  /** Updates the bound server port used to derive `entryUrl` after `Bun.serve` binds. */
  setBoundPort(port: number): void {
    this.#publicPort = assertValidPort(port);
  }

  get activeCount(): number {
    this.pruneExpired();
    return this.#sessions.size;
  }

  /** Creates a session keeping `upstreamSecret` strictly in private process memory (`#sessions`). */
  createSession(input: CreateTakeoverSessionInput): TakeoverSessionPublicView {
    const topicId = typeof input.topicId === "string" ? input.topicId.trim() : "";
    if (!topicId) throw new Error("topicId is required");
    const upstreamUrl = parseUpstreamUrl(input.upstreamUrl);
    if (typeof input.upstreamSecret !== "string" || input.upstreamSecret.length === 0) throw new Error("upstreamSecret is required");

    const ttlMs = input.ttlMs ?? this.#defaultTtlMs;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TAKEOVER_TTL_MS) throw new Error(`Invalid ttlMs: ${String(ttlMs)}`);

    const authHeaderName = (input.authHeaderName ?? "authorization").trim().toLowerCase() || "authorization";
    const authScheme = input.authScheme !== undefined ? input.authScheme.trim() : "Bearer";
    const nowMs = this.#now();
    this.pruneExpired(nowMs);

    const sessionHandle = randomBytes(32).toString("hex");
    const internal: TakeoverSessionInternal = {
      sessionHandle, topicId, upstreamUrl, upstreamSecret: input.upstreamSecret,
      authHeaderName, authScheme, createdAt: nowMs, expiresAt: Math.floor(nowMs + ttlMs),
    };
    this.#sessions.set(sessionHandle, internal);
    return this.toPublicView(internal);
  }

  toPublicView(session: Pick<TakeoverSessionInternal, "sessionHandle" | "topicId" | "createdAt" | "expiresAt">): TakeoverSessionPublicView {
    const entryUrl = this.#publicPort !== null
      ? `http://${this.bindHost}:${this.#publicPort}/takeover/${session.sessionHandle}/`
      : `/takeover/${session.sessionHandle}/`;
    return {
      sessionHandle: session.sessionHandle, topicId: session.topicId,
      entryUrl,
      createdAt: session.createdAt, expiresAt: session.expiresAt, status: "active",
    };
  }

  getPublicSession(sessionHandle: string): TakeoverSessionPublicView | null {
    const session = this.#sessions.get(sessionHandle);
    if (!session) return null;
    if (session.expiresAt <= this.#now()) {
      this.#eraseSession(sessionHandle);
      return null;
    }
    return this.toPublicView(session);
  }

  listPublicSessions(): TakeoverSessionPublicView[] {
    this.pruneExpired();
    const views: TakeoverSessionPublicView[] = [];
    for (const session of this.#sessions.values()) views.push(this.toPublicView(session));
    return views;
  }

  /** Strips forged client headers and injects `upstreamSecret` from private memory in a single hop. */
  buildUpstreamForwardRequest(
    sessionHandle: string,
    pathAndQuery = "/",
    incomingHeaders?: Headers | Record<string, string>,
  ): ForwardRequestResult {
    if (!SESSION_HANDLE_REGEX.test(sessionHandle)) return { ok: false, status: 404, error: "session_not_found" };
    const session = this.#sessions.get(sessionHandle);
    if (!session) {
      return this.#revokedHandles.has(sessionHandle)
        ? { ok: false, status: 410, error: "session_revoked" }
        : { ok: false, status: 404, error: "session_not_found" };
    }
    if (session.expiresAt <= this.#now()) {
      this.#eraseSession(sessionHandle);
      return { ok: false, status: 410, error: "session_expired" };
    }
    const normalizedPath = normalizeForwardPath(pathAndQuery);
    if (!normalizedPath) return { ok: false, status: 400, error: "invalid_path" };

    const headers = new Headers();
    const rawHeaders = incomingHeaders instanceof Headers ? incomingHeaders : new Headers(incomingHeaders ?? {});
    const isWsUpgrade = rawHeaders.get("upgrade")?.trim().toLowerCase() === "websocket";

    for (const [key, value] of rawHeaders.entries()) {
      const lower = key.toLowerCase();
      if (lower === "connection") {
        if (isWsUpgrade) headers.set("connection", "Upgrade");
        continue;
      }
      if (STRIPPED_CLIENT_HEADERS.has(lower) || lower === session.authHeaderName) continue;
      headers.set(key, value);
    }

    headers.set(session.authHeaderName, session.authScheme ? `${session.authScheme} ${session.upstreamSecret}` : session.upstreamSecret);
    headers.set("x-vnc-password", session.upstreamSecret);
    return {
      ok: true, url: combineUpstreamUrl(session.upstreamUrl, normalizedPath),
      headers, sessionHandle: session.sessionHandle, topicId: session.topicId,
    };
  }

  async forwardRequest(req: Request, forward: Extract<ForwardRequestResult, { ok: true }>): Promise<Response> {
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const upstreamRes = await this.#fetcher(forward.url, {
      method: req.method, headers: forward.headers, body: hasBody ? req.body : undefined, redirect: "manual",
    });
    const safeHeaders = new Headers(upstreamRes.headers);
    safeHeaders.delete("authorization");
    safeHeaders.delete("x-vnc-password");
    safeHeaders.delete("x-takeover-secret");
    return new Response(upstreamRes.body, { status: upstreamRes.status, statusText: upstreamRes.statusText, headers: safeHeaders });
  }

  revokeSession(sessionHandle: string): boolean {
    if (!this.#sessions.has(sessionHandle)) return false;
    this.#eraseSession(sessionHandle);
    return true;
  }

  revokeAll(): number {
    const count = this.#sessions.size;
    for (const handle of this.#sessions.keys()) this.#markRevoked(handle);
    this.#sessions.clear();
    return count;
  }

  pruneExpired(nowMs = this.#now()): number {
    let pruned = 0;
    for (const [handle, session] of this.#sessions) {
      if (session.expiresAt <= nowMs) { this.#eraseSession(handle); pruned += 1; }
    }
    return pruned;
  }

  toJSON(): { bindHost: string; port: number; activeCount: number } {
    return { bindHost: this.bindHost, port: this.port, activeCount: this.activeCount };
  }

  #eraseSession(sessionHandle: string): void {
    this.#sessions.delete(sessionHandle);
    this.#markRevoked(sessionHandle);
  }

  #markRevoked(sessionHandle: string): void {
    this.#revokedHandles.add(sessionHandle);
    if (this.#revokedHandles.size > MAX_REVOKED_HISTORY) {
      const oldest = this.#revokedHandles.values().next().value;
      if (oldest !== undefined) this.#revokedHandles.delete(oldest);
    }
  }
}

function extractRawPathnameFromRequestUrl(rawUrl: string): string {
  const withoutOrigin = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, "");
  return (withoutOrigin.split(/[?#]/)[0] ?? "") || "/";
}

function hasRawTraversalOrForbiddenChars(rawSegment: string): boolean {
  if (!rawSegment) return false;
  if (/(?:\.\.|%2e|%252e|%00|[\\\0\r\n])/i.test(rawSegment)) return true;
  return hasDotDotTraversal(rawSegment);
}

export async function handleTakeoverRoute(req: Request, pool: TakeoverProxyPool, authCheck?: RouteAuthCheck): Promise<Response | null> {
  const url = new URL(req.url);
  const { pathname } = url;
  const rawPath = extractRawPathnameFromRequestUrl(req.url);
  const isSessions = pathname === "/api/v2/takeover/sessions";
  const deleteMatch = pathname.match(/^\/api\/v2\/takeover\/sessions\/([^/]+)$/);
  const rawProxyMatch = rawPath.match(/^\/takeover\/([^/?#]+)(\/[^?#]*)?$/);
  const proxyMatch = pathname.match(/^\/takeover\/([^/]+)(\/.*)?$/);
  if (!isSessions && !deleteMatch && !rawProxyMatch && !proxyMatch) return null;

  // Enforce operator session authentication BEFORE `/takeover/:handle` forwarding or path inspection!
  if (authCheck) {
    const auth = await authCheck(req);
    if (auth instanceof Response) return auth;
    if (auth === false) return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  if (rawProxyMatch || proxyMatch) {
    const rawHandleSeg = rawProxyMatch?.[1] ?? proxyMatch?.[1] ?? "";
    const rawSubOnly = rawProxyMatch ? (rawProxyMatch[2] ?? "/") : (proxyMatch?.[2] ?? "/");
    if (hasRawTraversalOrForbiddenChars(rawHandleSeg) || hasRawTraversalOrForbiddenChars(rawSubOnly)) {
      return Response.json({ error: "invalid_path" }, { status: 400 });
    }

    let handle: string;
    try { handle = decodeURIComponent(rawHandleSeg); } catch { return Response.json({ error: "invalid_path" }, { status: 400 }); }
    const rawSubPath = extractRawTakeoverSubPath(req.url, rawHandleSeg) ?? `${rawSubOnly}${url.search}`;
    if (hasRawTraversalOrForbiddenChars(rawSubPath.split("?")[0] ?? "")) {
      return Response.json({ error: "invalid_path" }, { status: 400 });
    }
    const forward = pool.buildUpstreamForwardRequest(handle, rawSubPath, req.headers);
    if (!forward.ok) return Response.json({ error: forward.error }, { status: forward.status });
    return pool.forwardRequest(req, forward);
  }

  if (isSessions && req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return Response.json({ error: "invalid_body" }, { status: 400 });
      body = parsed as Record<string, unknown>;
    } catch { return Response.json({ error: "invalid_json" }, { status: 400 }); }
    try {
      const view = pool.createSession({
        topicId: body.topicId as string, upstreamUrl: body.upstreamUrl as string, upstreamSecret: body.upstreamSecret as string,
        ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : undefined,
        authHeaderName: typeof body.authHeaderName === "string" ? body.authHeaderName : undefined,
        authScheme: typeof body.authScheme === "string" ? body.authScheme : undefined,
      });
      return Response.json(view, { status: 201 });
    } catch (error) {
      return Response.json({ error: "invalid_takeover_session", message: error instanceof Error ? error.message : "Invalid session" }, { status: 400 });
    }
  }
  if (isSessions && req.method === "GET") {
    const sessions = pool.listPublicSessions();
    return Response.json({ count: sessions.length, sessions });
  }
  if (deleteMatch && req.method === "DELETE") {
    const handle = decodeURIComponent(deleteMatch[1]);
    if (!pool.revokeSession(handle)) return Response.json({ error: "session_not_found" }, { status: 404 });
    return Response.json({ revoked: true, sessionHandle: handle });
  }
  return Response.json({ error: "method_not_allowed" }, { status: 405 });
}

function extractRawTakeoverSubPath(rawUrl: string, rawHandleSegment: string): string | null {
  const withoutOrigin = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, "").split("#")[0] ?? "";
  const prefix = `/takeover/${rawHandleSegment}`;
  if (!withoutOrigin.startsWith(prefix)) return null;
  const rest = withoutOrigin.slice(prefix.length);
  return rest || "/";
}

import type { Database } from "bun:sqlite";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  DEFAULT_EXCHANGE_ENDPOINT,
  redeemExchangeTicket,
  type ExchangeTicketRejectReason,
  type RedeemExchangeTicketResult,
} from "./auth-tickets";

export const WEB_OPERATOR_COOKIE = "overload_operator";
export { DEFAULT_EXCHANGE_ENDPOINT };

export interface OperatorAuthOptions {
  readonly operatorToken: string;
  readonly cookieName?: string;
  readonly actor?: string;
  readonly allowedOrigins?: readonly string[];
  readonly strictOriginForCookie?: boolean;
  readonly localNoAuth?: boolean;
  readonly verifySessionToken?: (token: string) => boolean;
}

export interface AuthSessionOptions extends OperatorAuthOptions {
  readonly maxAgeSec?: number;
  readonly secure?: boolean;
}

export interface AuthExchangeOptions {
  readonly operatorToken: string;
  readonly cookieName?: string;
  readonly hmacSecret?: string;
  readonly nowMs?: number;
  readonly maxAgeSec?: number;
  readonly secure?: boolean;
  readonly issueSessionToken?: (
    redeemed: Extract<RedeemExchangeTicketResult, { ok: true }>,
  ) => string;
}

export interface VerifiedOperatorSession {
  readonly ok: true;
  readonly method: "bearer" | "cookie" | "local";
  readonly actor: string;
  readonly token: string;
}

export type OperatorSessionResult =
  | VerifiedOperatorSession
  | { readonly ok: false; readonly reason: "missing_credentials" | "invalid_credentials" };

export type SameOriginResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "cross_site_fetch" | "origin_mismatch" | "missing_origin" };

export type RequireMutationAuthResult =
  | { readonly ok: true; readonly session: VerifiedOperatorSession }
  | { readonly ok: false; readonly response: Response };

export interface StaticPageHeaderOptions {
  readonly contentType?: string;
  readonly extraHeaders?: Record<string, string>;
}

function jsonNoStore(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function constantTimeEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

export function parseCookies(cookieHeader: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      cookies.set(key, decodeURIComponent(rawVal));
    } catch {
      cookies.set(key, rawVal);
    }
  }
  return cookies;
}

function extractBearerToken(req: Request): string | null {
  const match = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token || null;
}

const PROXY_FORWARD_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
  "forwarded",
  "cf-connecting-ip",
] as const;

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function extractHostHeaderName(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    return closeIdx > 0 ? trimmed.slice(0, closeIdx + 1) : "";
  }
  const colonIdx = trimmed.indexOf(":");
  return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

/** Checks that a request is direct loopback (no proxy headers, no DNS rebinding, no cross-site origin). */
export function isTrustedLoopbackRequest(
  req: Request,
  allowedOrigins?: readonly string[],
): boolean {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return false;
  }
  if (!isLoopbackHost(url.hostname)) return false;

  const hostHeader = req.headers.get("host");
  if (hostHeader && !isLoopbackHost(extractHostHeaderName(hostHeader))) return false;

  for (const h of PROXY_FORWARD_HEADERS) {
    if (req.headers.get(h)) return false;
  }
  if (req.headers.get("sec-fetch-site")?.trim().toLowerCase() === "cross-site") {
    return false;
  }

  const originHeader = req.headers.get("origin")?.trim();
  if (originHeader) {
    if (originHeader === "null") return false;
    const allowed = new Set<string>([url.origin]);
    for (const o of allowedOrigins ?? []) {
      if (o.trim()) allowed.add(o.trim());
    }
    if (!allowed.has(originHeader)) return false;
  }
  return true;
}

/** Verifies operator session via `Authorization: Bearer`, `HttpOnly` cookie, or opt-in loopback bypass. */
export function verifyOperatorSession(
  req: Request,
  options: OperatorAuthOptions,
): OperatorSessionResult {
  const actor = options.actor?.trim() || "owner";
  const cookieName = options.cookieName?.trim() || WEB_OPERATOR_COOKIE;
  const check = (candidate: string): boolean =>
    options.verifySessionToken
      ? options.verifySessionToken(candidate)
      : constantTimeEquals(candidate, options.operatorToken);

  const bearer = extractBearerToken(req);
  if (bearer) {
    return check(bearer)
      ? { ok: true, method: "bearer", actor, token: bearer }
      : { ok: false, reason: "invalid_credentials" };
  }

  const cookieVal = parseCookies(req.headers.get("cookie")).get(cookieName);
  if (cookieVal && check(cookieVal)) {
    return { ok: true, method: "cookie", actor, token: cookieVal };
  }

  if (options.localNoAuth && isTrustedLoopbackRequest(req, options.allowedOrigins)) {
    return { ok: true, method: "local", actor, token: options.operatorToken };
  }

  if (cookieVal) {
    return { ok: false, reason: "invalid_credentials" };
  }
  return { ok: false, reason: "missing_credentials" };
}

/** Enforces same-origin CSRF checks on mutating requests. */
export function verifySameOrigin(
  req: Request,
  options?: Pick<OperatorAuthOptions, "allowedOrigins" | "strictOriginForCookie">,
  authMethod?: "bearer" | "cookie" | "local",
): SameOriginResult {
  if (req.headers.get("sec-fetch-site")?.trim().toLowerCase() === "cross-site") {
    return { ok: false, reason: "cross_site_fetch" };
  }

  const allowed = new Set<string>();
  try {
    allowed.add(new URL(req.url).origin);
  } catch {
    return { ok: false, reason: "origin_mismatch" };
  }
  for (const origin of options?.allowedOrigins ?? []) {
    if (origin.trim()) allowed.add(origin.trim());
  }

  const originHeader = req.headers.get("origin")?.trim();
  if (originHeader) {
    return originHeader !== "null" && allowed.has(originHeader)
      ? { ok: true }
      : { ok: false, reason: "origin_mismatch" };
  }

  const refererHeader = req.headers.get("referer")?.trim();
  if (refererHeader) {
    try {
      return allowed.has(new URL(refererHeader).origin)
        ? { ok: true }
        : { ok: false, reason: "origin_mismatch" };
    } catch {
      return { ok: false, reason: "origin_mismatch" };
    }
  }

  if (options?.strictOriginForCookie && authMethod === "cookie") {
    return { ok: false, reason: "missing_origin" };
  }
  return { ok: true };
}

/** Guards mutating APIs: requires valid session credential AND same-origin check. */
export function requireOperatorMutationAuth(
  req: Request,
  options: OperatorAuthOptions,
): RequireMutationAuthResult {
  const session = verifyOperatorSession(req, options);
  if (!session.ok) {
    return {
      ok: false,
      response: jsonNoStore({ ok: false, error: "unauthorized", reason: session.reason }, 401),
    };
  }
  const originCheck = verifySameOrigin(req, options, session.method);
  if (!originCheck.ok) {
    return {
      ok: false,
      response: jsonNoStore({ ok: false, error: "forbidden_origin", reason: originCheck.reason }, 403),
    };
  }
  return { ok: true, session };
}

export async function handleAuthSession(req: Request, options: AuthSessionOptions): Promise<Response> {
  if (req.method !== "POST") return jsonNoStore({ ok: false, error: "method_not_allowed" }, 405);
  const originCheck = verifySameOrigin(
    req,
    { ...options, strictOriginForCookie: options.strictOriginForCookie ?? true },
    "cookie",
  );
  if (!originCheck.ok) {
    return jsonNoStore({ ok: false, error: "forbidden_origin", reason: originCheck.reason }, 403);
  }

  const type = req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  let token = "";
  if (type === "application/json") {
    const body = await req.json().catch(() => null);
    if (typeof body?.token === "string") token = body.token.trim();
  } else if (type === "application/x-www-form-urlencoded") {
    token = new URLSearchParams(await req.text().catch(() => "")).get("token")?.trim() || "";
  }
  if (!token || !(options.verifySessionToken ? options.verifySessionToken(token) : constantTimeEquals(token, options.operatorToken))) {
    return jsonNoStore({ ok: false, error: "invalid_credentials" }, 401);
  }

  const name = options.cookieName?.trim() || WEB_OPERATOR_COOKIE;
  const maxAge = options.maxAgeSec !== undefined && Number.isFinite(options.maxAgeSec) && options.maxAgeSec > 0
    ? Math.floor(options.maxAgeSec)
    : 604800;
  const secure = options.secure ?? new URL(req.url).protocol === "https:";
  const response = jsonNoStore({ ok: true }, 200);
  response.headers.set("set-cookie", `${name}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`);
  return response;
}

/** INV-08 Guard: Builds headers for static page responses (`GET /`) with NO `Set-Cookie`. */
export function buildStaticPageHeaders(options: StaticPageHeaderOptions = {}): Headers {
  const headers = new Headers();
  if (options.extraHeaders) {
    for (const [key, value] of Object.entries(options.extraHeaders)) {
      if (key.toLowerCase() !== "set-cookie") headers.set(key, value);
    }
  }
  headers.set("content-type", options.contentType ?? "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "same-origin");
  headers.delete("set-cookie");
  return headers;
}

function buildSafeRedirectLocation(targetPath: string, focusRef: string | null): string {
  const trimmed = targetPath.trim();
  const safePath =
    trimmed.startsWith("/") && !trimmed.startsWith("//") && !/[\r\n\\]/.test(trimmed)
      ? trimmed
      : "/";
  const resolved = new URL(safePath, "http://overload.local");
  if (focusRef?.trim()) resolved.searchParams.set("focus", focusRef.trim());
  return `${resolved.pathname}${resolved.search}${resolved.hash}`;
}

async function extractExchangeTicket(req: Request): Promise<string | null> {
  const fromQuery = new URL(req.url).searchParams.get("ticket")?.trim();
  if (fromQuery) return fromQuery;
  if (req.method !== "POST") return null;

  const contentType = req.headers.get("content-type")?.toLowerCase() ?? "";
  try {
    if (contentType.includes("application/json")) {
      const body = (await req.json()) as { ticket?: unknown } | null;
      return typeof body?.ticket === "string" && body.ticket.trim() ? body.ticket.trim() : null;
    }
    if (contentType.includes("application/x-www-form-urlencoded")) {
      return new URLSearchParams(await req.text()).get("ticket")?.trim() || null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * INV-08 Exchange Handler (`GET|POST /auth/exchange`): atomically redeems a single-use
 * ticket, sets `HttpOnly; SameSite=Lax; Path=/` cookie, and returns `302 Found` to a safe
 * same-origin path (with `?focus=<focusRef>` when present). Rejects missing/expired/replayed
 * tickets with `401 Unauthorized` and NEVER emits `Set-Cookie`.
 */
export async function handleAuthExchange(
  req: Request,
  db: Database,
  options: AuthExchangeOptions,
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "POST") {
    return jsonNoStore({ ok: false, error: "method_not_allowed" }, 405);
  }
  const rawTicket = await extractExchangeTicket(req);
  if (!rawTicket) {
    return jsonNoStore({ ok: false, error: "missing_ticket" }, 401);
  }

  const redeemed = redeemExchangeTicket(db, rawTicket, options.nowMs ?? Date.now(), {
    hmacSecret: options.hmacSecret,
  });
  if (!redeemed.ok) {
    const reason: ExchangeTicketRejectReason = redeemed.reason;
    return jsonNoStore({ ok: false, error: "invalid_exchange_ticket", reason }, 401);
  }

  const sessionToken = (
    options.issueSessionToken ? options.issueSessionToken(redeemed) : options.operatorToken
  ).trim();
  if (!sessionToken) {
    return jsonNoStore({ ok: false, error: "session_token_unavailable" }, 500);
  }

  const cookieName = options.cookieName?.trim() || WEB_OPERATOR_COOKIE;
  const cookieParts = [`${cookieName}=${encodeURIComponent(sessionToken)}`, "HttpOnly", "SameSite=Lax", "Path=/"];
  if (options.maxAgeSec !== undefined && Number.isFinite(options.maxAgeSec) && options.maxAgeSec > 0) {
    cookieParts.push(`Max-Age=${Math.floor(options.maxAgeSec)}`);
  }
  if (options.secure ?? new URL(req.url).protocol === "https:") {
    cookieParts.push("Secure");
  }

  return new Response(null, {
    status: 302,
    headers: {
      location: buildSafeRedirectLocation(redeemed.targetPath, redeemed.focusRef),
      "set-cookie": cookieParts.join("; "),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

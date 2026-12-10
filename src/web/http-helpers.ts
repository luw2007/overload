import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { ControlError } from "../control/store";
import type { AttentionItem, StaleAttentionBody } from "../control/types";
import type { LaunchLeases } from "../shared/launch-lease";
import { openSqliteDb } from "../shared/sqlite";

export const DEFAULT_WEB_PORT = 4173;
/** The list is a launchpad for drill-down, not an inventory: 1000 rows serve nobody. */
export const SESSION_LIST_LIMIT = 100;
let warnedInvalidConfig = false;
let warnedInvalidWebPort = false;

export type WebConfig = {
  web_port: number;
  web_local_no_auth?: boolean;
};

function parseBoolEnv(raw: string | undefined): boolean | null {
  if (raw === undefined) return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
  if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
  return null;
}

/** Port precedence is config.json > OVERLOAD_WEB_PORT > 4173. config.json wins because it is
 *  the only setting the extension also reads when it resolves the control-plane port, so it is
 *  the one that keeps both sides agreeing. The env var is a fallback for manual runs; the
 *  LaunchAgent never sees it, since the plists carry only OVERLOAD_ROOT and OVERLOAD_BUN. */
export async function loadWebConfig(
  path = join(homedir(), ".overload", "config.json"),
  env: { OVERLOAD_WEB_PORT?: string; OVERLOAD_WEB_LOCAL_NO_AUTH?: string } = process.env,
): Promise<WebConfig> {
  let value: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed;
    else warnInvalidConfig(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnInvalidConfig(path);
  }
  if (value.web_port !== undefined && !validPort(value.web_port)) warnInvalidConfig(path);
  const web_port = validPort(value.web_port)
    ? value.web_port
    : (envPort(env.OVERLOAD_WEB_PORT) ?? DEFAULT_WEB_PORT);
  const web_local_no_auth =
    typeof value.web_local_no_auth === "boolean"
      ? value.web_local_no_auth
      : (parseBoolEnv(env.OVERLOAD_WEB_LOCAL_NO_AUTH) ?? false);
  return { web_port, web_local_no_auth };
}

/** An unusable value is reported and ignored: a listener that refuses to start is a worse
 *  answer than the default port, and silently doing nothing is what this var used to do. */
export function envPort(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const parsed = Number(raw);
  if (raw.trim() !== "" && validPort(parsed)) return parsed;
  if (!warnedInvalidWebPort) {
    warnedInvalidWebPort = true;
    console.error(`overload web: ignoring invalid OVERLOAD_WEB_PORT ${JSON.stringify(raw)}`);
  }
  return null;
}

export function validPort(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 65535;
}

export function warnInvalidConfig(path: string): void {
  if (warnedInvalidConfig) return;
  warnedInvalidConfig = true;
  console.error(`overload web: ignoring invalid config ${path}`);
}




export function json(value: unknown, init?: ResponseInit): Response {
  return Response.json(value, init);
}

export function withReadonlyDb<T>(path: string, query: (db: Database) => T): T {
  const db = openSqliteDb(path, { readonly: true, caller: "web.readonlyDb" });
  try { return query(db); } finally { db.close(); }
}

/** Launch leases for read-only resume capability: a missing or unopenable control DB holds none. */
export function withReadonlyLeases<T>(controlPath: string, query: (leases: LaunchLeases | null) => T): T {
  let db: Database | null = null;
  try { db = openSqliteDb(controlPath, { readonly: true, caller: "web.readonlyLeases" }); } catch { /* no control DB yet → no lease */ }
  try { return query(db && { db, now: Date.now }); } finally { db?.close(); }
}

export function routeParameter(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

export function ensureCloseouts(path: string): void {
  const db = openSqliteDb(path, { caller: "web.closeouts" });
  try { db.exec("CREATE TABLE IF NOT EXISTS closeouts(stable_id TEXT PRIMARY KEY, closed_at INTEGER NOT NULL)"); } finally { db.close(); }
}

/** CSRF hygiene, not caller binding (plan §5.1): Host blocks DNS rebinding, Origin
 *  blocks cross-site POST. Any same-UID local process can still supply both headers. */
export function controlError(error: unknown): Response {
  if (error instanceof ControlError) {
    const status = error.code === "not_found" ? 404 : error.code === "invalid" ? 400 : 409;
    return json({ error: error.code, message: error.message }, { status });
  }
  throw error;
}

export function staleAttentionBody(item: AttentionItem, expectedRevision: number): StaleAttentionBody {
  return {
    error: "conflict",
    message: "stale attention revision",
    code: "stale_attention",
    item_id: item.item_id,
    expected_revision: expectedRevision,
    current_revision: item.revision,
    current_state: item.state,
    current_effect_state: item.effect_state,
    decision_package_url: `/api/v2/focus?item_id=${encodeURIComponent(item.item_id)}&work_id=${encodeURIComponent(item.work_id)}`,
  };
}

export async function bodyObject(request: Request): Promise<Record<string, unknown>> {
  const value = await request.json();
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ControlError("invalid", "JSON object required");
  return value as Record<string, unknown>;
}

export function expectedRevision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new ControlError("invalid", "expected_revision must be a positive integer");
  return value;
}


export const WEB_OPERATOR_COOKIE = "overload_operator";

export function ensureWebOperatorToken(tokenPath: string): string {
  mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 });
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 32) {
      try { chmodSync(tokenPath, 0o600); } catch {}
      return existing;
    }
  }
  const minted = randomBytes(32).toString("hex");
  writeFileSync(tokenPath, `${minted}\n`, { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  return minted;
}

export function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

export function extractOperatorToken(request: Request): string | undefined {
  const bearer = request.headers.get("authorization");
  if (bearer && bearer.toLowerCase().startsWith("bearer ")) {
    const token = bearer.slice(7).trim();
    if (token) return token;
  }
  const custom = request.headers.get("x-overload-operator-token")?.trim();
  if (custom) return custom;
  const cookieHeader = request.headers.get("cookie");
  if (cookieHeader) {
    for (const part of cookieHeader.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const name = part.slice(0, idx).trim();
      if (name === WEB_OPERATOR_COOKIE) {
        const value = part.slice(idx + 1).trim();
        if (value) return value;
      }
    }
  }
  return undefined;
}

export function isAgentFacingWriteRoute(pathname: string): boolean {
  if (pathname === "/api/permission/check" || pathname === "/api/permission/effect") return true;
  if (
    pathname === "/api/decision/target" ||
    pathname === "/api/decision/effect" ||
    pathname.startsWith("/api/decision/consume/") ||
    pathname.startsWith("/api/decision/cancel/")
  ) {
    return true;
  }
  if (pathname === "/api/handoff" || pathname.startsWith("/api/handoff/")) return true;
  if (pathname === "/api/external-observations") return true;
  if (/^\/api\/attention\/[^/]+\/semantic-assessments(?:\/(?:claim|settle))?$/.test(pathname)) return true;
  return false;
}

export function checkOperatorMutationAuth(request: Request, url: URL, expectedToken: string): Response | null {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return null;
  if (isAgentFacingWriteRoute(url.pathname)) return null;
  const supplied = extractOperatorToken(request);
  if (!supplied || !constantTimeEquals(supplied, expectedToken)) {
    return json({ error: "forbidden", message: "operator session token required" }, { status: 403 });
  }
  return null;
}

export function checkOrigin(request: Request, port: number): Response | null {
  if (request.headers.get("host") !== `127.0.0.1:${port}`) return json({ error: "forbidden" }, { status: 403 });
  if (request.method === "GET") return null;
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (origin ? origin !== `http://127.0.0.1:${port}` : fetchSite !== "same-origin") return json({ error: "forbidden" }, { status: 403 });
  return null;
}


/** A refused bind (EADDRINUSE) must not leave this instance's publish/ingest timers behind: a
 *  caller that survives the failure — the adapter daemon, which keeps its channel up when the
 *  `web` agent already serves the port — would otherwise keep duplicating that instance's
 *  publish and ingest work every second. */
export function bindOrRelease<T>(bind: () => T, release: () => void): T {
  try { return bind(); } catch (error) { release(); throw error; }
}


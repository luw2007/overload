import type { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { canonicalWriteTarget, isWithinWriteRoot } from "../extension/overload";

/**
 * Session-scoped permission grants (Always / Full access).
 *
 * Trust model: a grant row is created ONLY by `createGrant`, which the channel service calls after an
 * authenticated owner button click. No HTTP route creates or activates one, so an agent cannot forge a grant.
 * A grant is bound to (session_id, owner_id, instance_id, owner_token). `owner_token` is the daemon incarnation
 * lease, so a daemon restart, /new, stop or lost runtime ends the grant by real binding; the TTL is only a backstop.
 */
export type GrantKind = "always" | "full_access";
export type GrantState = "pending" | "active" | "revoked" | "ended" | "expired" | "cancelled";
/** require: needs approval; boundary: blocked by allowed_write_roots but offered for approval; block: configured hard deny. */
export type RuleClass = "require" | "boundary" | "block";
export type GrantScope = { tool: "fs_write"; root: string } | { tool: "bash"; command: string; cwd: string } | null;
export type SessionGrant = {
  grantId: string; kind: GrantKind; state: GrantState; sessionId: string; ownerId: string; instanceId: string;
  ownerToken: string; rule: string | null; scope: GrantScope; sourceApprovalId: string | null; itemId: string | null;
  createdAt: number; activatedAt: number | null; expiresAt: number; endedAt: number | null; endedBy: string | null; endReason: string | null;
};

export const GRANT_TTL_MS = 8 * 3_600_000;
const WRITE_TOOLS = /^(write|edit)$/i;

export function ensureGrantSchema(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS session_permission_grants(grant_id TEXT PRIMARY KEY,kind TEXT NOT NULL,state TEXT NOT NULL,session_id TEXT NOT NULL,owner_id TEXT NOT NULL,instance_id TEXT NOT NULL,owner_token TEXT NOT NULL,rule TEXT,scope TEXT,source_approval_id TEXT,item_id TEXT,created_at INTEGER NOT NULL,activated_at INTEGER,expires_at INTEGER NOT NULL,ended_at INTEGER,ended_by TEXT,end_reason TEXT);
CREATE INDEX IF NOT EXISTS session_permission_grants_session ON session_permission_grants(session_id,state);
CREATE TABLE IF NOT EXISTS session_permission_secrets(session_id TEXT PRIMARY KEY,secret TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS permission_grant_uses(use_id TEXT PRIMARY KEY,grant_id TEXT NOT NULL,session_id TEXT NOT NULL,tool_call_id TEXT NOT NULL,tool TEXT NOT NULL,target TEXT NOT NULL,rule TEXT NOT NULL,rule_class TEXT NOT NULL,token_hash TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'issued',evidence TEXT,created_at INTEGER NOT NULL,observed_at INTEGER,UNIQUE(session_id,tool_call_id),FOREIGN KEY(grant_id) REFERENCES session_permission_grants(grant_id));`);
}

/**
 * Per-session runtime credential. The daemon mints it once per session, hands it only to the runtime it spawns
 * (never through a model-visible channel) and the server demands it on every permission check, so a caller that
 * merely knows a session id (or can set Sec-Fetch headers) cannot mint use tokens.
 */
export function ensureSessionSecret(db: Database, sessionId: string, now = Date.now()): string {
  db.run("INSERT OR IGNORE INTO session_permission_secrets(session_id,secret,created_at) VALUES(?,?,?)", [sessionId, randomBytes(32).toString("hex"), now]);
  return (db.query("SELECT secret FROM session_permission_secrets WHERE session_id=?").get(sessionId) as { secret: string }).secret;
}
export function dropSessionSecret(db: Database, sessionId: string): void {
  db.run("DELETE FROM session_permission_secrets WHERE session_id=?", [sessionId]);
}
export function verifySessionSecret(db: Database, sessionId: string, candidate: unknown): boolean {
  if (typeof candidate !== "string" || !candidate) return false;
  const row = db.query("SELECT secret FROM session_permission_secrets WHERE session_id=?").get(sessionId) as { secret: string } | null;
  if (!row) return false;
  // Equal-length digests keep the comparison constant time regardless of candidate length.
  return timingSafeEqual(createHash("sha256").update(row.secret).digest(), createHash("sha256").update(candidate).digest());
}

/** Rules the server itself never lets any grant cover, whatever the caller claims. */
const SEALED_RULES: Record<string, true> = { misconfigured: true, "unresolvable write path": true };

/** Canonical resource scope for the call that triggered the card; throws when the resource cannot be resolved. */
export function resourceScope(input: { tool: string; path?: string; command?: string; cwd: string }): GrantScope {
  if (WRITE_TOOLS.test(input.tool)) {
    if (!input.path) throw new Error("write path required");
    // Filesystem-order resolution (symlinks and ".." applied); the grant covers the target's canonical directory.
    return { tool: "fs_write", root: dirname(canonicalWriteTarget(input.path, input.cwd)) };
  }
  if (input.tool.toLowerCase() === "bash") {
    const command = (input.command ?? "").trim();
    if (!command) throw new Error("bash command required");
    return { tool: "bash", command, cwd: input.cwd };
  }
  throw new Error("unsupported tool");
}

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

type GrantRow = { grant_id: string; kind: GrantKind; state: GrantState; session_id: string; owner_id: string; instance_id: string; owner_token: string; rule: string | null; scope: string | null; source_approval_id: string | null; item_id: string | null; created_at: number; activated_at: number | null; expires_at: number; ended_at: number | null; ended_by: string | null; end_reason: string | null };
function fromRow(r: GrantRow): SessionGrant {
  return {
    grantId: r.grant_id, kind: r.kind, state: r.state, sessionId: r.session_id, ownerId: r.owner_id, instanceId: r.instance_id,
    ownerToken: r.owner_token, rule: r.rule ?? null, scope: r.scope ? JSON.parse(r.scope) : null, sourceApprovalId: r.source_approval_id ?? null,
    itemId: r.item_id ?? null, createdAt: r.created_at, activatedAt: r.activated_at ?? null, expiresAt: r.expires_at,
    endedAt: r.ended_at ?? null, endedBy: r.ended_by ?? null, endReason: r.end_reason ?? null,
  };
}
export function getGrant(db: Database, grantId: string): SessionGrant | null {
  const row = db.query("SELECT * FROM session_permission_grants WHERE grant_id=?").get(grantId) as GrantRow | null;
  return row ? fromRow(row) : null;
}
export function listGrants(db: Database, sessionId: string, states: GrantState[] = ["active", "pending"]): SessionGrant[] {
  const marks = states.map(() => "?").join(",");
  return (db.query(`SELECT * FROM session_permission_grants WHERE session_id=? AND state IN (${marks}) ORDER BY created_at DESC,grant_id`).all(sessionId, ...states) as GrantRow[]).map(fromRow);
}
export type CreateGrantInput = {
  grantId?: string;
  kind: GrantKind; state: "pending" | "active"; sessionId: string; ownerId: string; instanceId: string; ownerToken: string;
  rule: string | null; scope: GrantScope; sourceApprovalId: string | null; itemId: string | null; now?: number; ttlMs?: number;
};
/** Only entry point that mints a grant. Callers must have authenticated the owner (see AdapterService.accept). */
export function createGrant(db: Database, input: CreateGrantInput): SessionGrant {
  const now = input.now ?? Date.now();
  if (input.kind === "always" && (!input.scope || !input.rule)) throw new Error("always grant requires rule and resource scope");
  if (input.kind === "full_access" && (input.scope || input.rule)) throw new Error("full access carries no rule or resource scope");
  const grantId = input.grantId ?? randomUUID();
  return db.transaction(() => {
    // One standing grant of each kind per session and rule/scope: re-granting replaces, never stacks.
    if (input.state === "active") {
      db.run("UPDATE session_permission_grants SET state='ended',ended_at=?,ended_by='system',end_reason='superseded_by_new_grant' WHERE session_id=? AND kind=? AND state IN ('active','pending') AND COALESCE(rule,'')=COALESCE(?,'') AND COALESCE(scope,'')=COALESCE(?,'')",
        [now, input.sessionId, input.kind, input.rule, input.scope ? JSON.stringify(input.scope) : null]);
    }
    db.run("INSERT INTO session_permission_grants(grant_id,kind,state,session_id,owner_id,instance_id,owner_token,rule,scope,source_approval_id,item_id,created_at,activated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [grantId, input.kind, input.state, input.sessionId, input.ownerId, input.instanceId, input.ownerToken, input.rule,
        input.scope ? JSON.stringify(input.scope) : null, input.sourceApprovalId, input.itemId, now, input.state === "active" ? now : null, now + (input.ttlMs ?? GRANT_TTL_MS)]);
    return getGrant(db, grantId)!;
  }).immediate();
}

/** Second phase of Full access: only the pending grant's own owner may activate it. */
export function activateGrant(db: Database, grantId: string, ownerId: string, now = Date.now()): boolean {
  return db.run("UPDATE session_permission_grants SET state='active',activated_at=?,expires_at=? WHERE grant_id=? AND state='pending' AND owner_id=? AND expires_at>?",
    [now, now + GRANT_TTL_MS, grantId, ownerId, now]).changes === 1;
}
export function cancelPendingGrant(db: Database, grantId: string, ownerId: string, now = Date.now()): boolean {
  return db.run("UPDATE session_permission_grants SET state='cancelled',ended_at=?,ended_by=?,end_reason='owner_cancelled' WHERE grant_id=? AND state='pending' AND owner_id=?",
    [now, ownerId, grantId, ownerId]).changes === 1;
}

function settleOpenUses(db: Database, where: string, params: unknown[], now: number): void {
  db.run(`UPDATE permission_grant_uses SET state='unknown',observed_at=?,evidence=? WHERE state='issued' AND grant_id IN (SELECT grant_id FROM session_permission_grants WHERE ${where})`,
    [now, JSON.stringify({ reason: "grant_ended_before_tool_result" }), ...params]);
}
/** Owner revocation. Only the grant's owner may revoke; ending is idempotent. */
export function revokeGrant(db: Database, grantId: string, actor: string, reason = "owner_revoked", now = Date.now()): boolean {
  return db.transaction(() => {
    const changed = db.run("UPDATE session_permission_grants SET state='revoked',ended_at=?,ended_by=?,end_reason=? WHERE grant_id=? AND owner_id=? AND state IN ('active','pending')",
      [now, actor, reason, grantId, actor]).changes === 1;
    if (changed) settleOpenUses(db, "grant_id=?", [grantId], now);
    return changed;
  }).immediate();
}
/** Session end / replacement / lost runtime. Returns the grants that were ended so callers can retire their cards. */
export function endGrantsForSession(db: Database, sessionId: string, reason: string, now = Date.now()): SessionGrant[] {
  return db.transaction(() => {
    const live = listGrants(db, sessionId);
    db.run("UPDATE session_permission_grants SET state='ended',ended_at=?,ended_by='system',end_reason=? WHERE session_id=? AND state IN ('active','pending')", [now, reason, sessionId]);
    settleOpenUses(db, "session_id=?", [sessionId], now);
    return live;
  }).immediate();
}
/** Daemon stop: every grant minted under this incarnation token dies with it. */
export function endGrantsForToken(db: Database, token: string, reason: string, now = Date.now()): SessionGrant[] {
  return db.transaction(() => {
    const rows = (db.query("SELECT * FROM session_permission_grants WHERE state IN ('active','pending') AND owner_token=?").all(token) as GrantRow[]).map(fromRow);
    for (const grant of rows) {
      db.run("UPDATE session_permission_grants SET state='ended',ended_at=?,ended_by='system',end_reason=? WHERE grant_id=?", [now, reason, grant.grantId]);
      settleOpenUses(db, "grant_id=?", [grant.grantId], now);
    }
    return rows;
  }).immediate();
}

/**
 * A grant (pending or active) is live only while the exact runtime it was minted for is still current: same
 * session, lease token, conversation owner and channel instance, and the conversation still points at that session.
 */
export function grantIsLive(db: Database, grant: SessionGrant, now = Date.now()): boolean {
  if ((grant.state !== "active" && grant.state !== "pending") || grant.expiresAt <= now) return false;
  const lease = db.query("SELECT owner_token FROM runtime_ownership WHERE session_id=? AND expires_at>?").get(grant.sessionId, now) as { owner_token: string } | null;
  if (lease?.owner_token !== grant.ownerToken) return false;
  const conversation = db.query("SELECT owner_id,address,json_extract(session_reference,'$.sessionId') current_session FROM conversations WHERE json_extract(session_reference,'$.sessionId')=?").get(grant.sessionId) as { owner_id: string; address: string; current_session: string } | null;
  return !!conversation && conversation.current_session === grant.sessionId && conversation.owner_id === grant.ownerId && (JSON.parse(conversation.address) as { instanceId?: string }).instanceId === grant.instanceId;
}
/** Ends every active/pending grant whose runtime binding no longer holds (new session, stop, restart, lost lease, TTL). */
export function reconcileGrants(db: Database, now = Date.now()): SessionGrant[] {
  const ended: SessionGrant[] = [];
  const rows = (db.query("SELECT * FROM session_permission_grants WHERE state IN ('active','pending')").all() as GrantRow[]).map(fromRow);
  for (const grant of rows) {
    if (grantIsLive(db, grant, now)) continue;
    const reason = grant.expiresAt <= now ? "expired" : "session_binding_lost";
    db.transaction(() => {
      db.run("UPDATE session_permission_grants SET state=?,ended_at=?,ended_by='system',end_reason=? WHERE grant_id=? AND state IN ('active','pending')", [reason === "expired" ? "expired" : "ended", now, reason, grant.grantId]);
      settleOpenUses(db, "grant_id=?", [grant.grantId], now);
    }).immediate();
    ended.push(grant);
  }
  return ended;
}

export type PermissionCheck = { secret: string; sessionId: string; toolCallId: string; tool: string; path?: string; command?: string; cwd: string; rule: string; ruleClass: RuleClass };
export type PermissionDecision = { allowed: false } | { allowed: true; useId: string; token: string; grantId: string; kind: GrantKind; target?: string };

function coversAlways(grant: SessionGrant, check: PermissionCheck): boolean {
  if (check.ruleClass === "block" || grant.rule !== check.rule || !grant.scope) return false;
  try {
    if (grant.scope.tool === "fs_write") {
      if (!WRITE_TOOLS.test(check.tool) || !check.path) return false;
      return isWithinWriteRoot(canonicalWriteTarget(check.path, check.cwd), grant.scope.root);
    }
    const requested = resourceScope({ tool: check.tool, command: check.command, cwd: check.cwd });
    return requested?.tool === "bash" && requested.command === grant.scope.command && requested.cwd === grant.scope.cwd;
  } catch {
    return false;
  }
}
/**
 * Decides whether a live grant covers one call and, if so, issues a single-use audit receipt. Fail-closed:
 * any unresolved path, missing binding or duplicate tool call yields `allowed:false` and the normal gate runs.
 * Always covers its own rule and canonical resource only; Full access also covers hard block rules. The extension never
 * asks about sealed (misconfigured/unresolvable) rules, and nothing here widens OS or sandbox permissions.
 */
export function checkPermission(db: Database, check: PermissionCheck, now = Date.now()): PermissionDecision {
  return db.transaction((): PermissionDecision => {
    if (!verifySessionSecret(db, check.sessionId, check.secret) || SEALED_RULES[check.rule]) return { allowed: false };
    // Independent of the extension: only known tools, an absolute cwd inside the session's cwd, and a resolvable write target.
    const reference = db.query("SELECT json_extract(session_reference,'$.cwd') cwd FROM conversations WHERE json_extract(session_reference,'$.sessionId')=?").get(check.sessionId) as { cwd: string | null } | null;
    if (!reference?.cwd || !isAbsolute(check.cwd) || !isWithinWriteRoot(check.cwd, reference.cwd)) return { allowed: false };
    let target: string | undefined;
    if (WRITE_TOOLS.test(check.tool)) {
      try { target = canonicalWriteTarget(check.path ?? "", check.cwd); } catch { return { allowed: false }; }
    } else if (check.tool.toLowerCase() !== "bash" || !(check.command ?? "").trim()) return { allowed: false };
    for (const grant of listGrants(db, check.sessionId, ["active"])) {
      if (!grantIsLive(db, grant, now)) continue;
      if (grant.kind === "always" && !coversAlways(grant, check)) continue;
      const useId = randomUUID(), token = randomBytes(24).toString("hex");
      const shown = check.command ?? check.path ?? "";
      if (db.run("INSERT OR IGNORE INTO permission_grant_uses(use_id,grant_id,session_id,tool_call_id,tool,target,rule,rule_class,token_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        [useId, grant.grantId, check.sessionId, check.toolCallId, check.tool, shown.slice(0, 500), check.rule, check.ruleClass, sha(token), now]).changes !== 1) return { allowed: false };
      return { allowed: true, useId, token, grantId: grant.grantId, kind: grant.kind, ...(target ? { target } : {}) };
    }
    return { allowed: false };
  }).immediate();
}

/** Tool result for a grant-covered call. Needs the use token minted at check time; terminal states never change. */
export function reportUseEffect(db: Database, input: { useId: string; token: string; state: "succeeded" | "failed" | "unknown"; evidence?: Record<string, unknown> }, now = Date.now()): boolean {
  return db.run("UPDATE permission_grant_uses SET state=?,evidence=?,observed_at=? WHERE use_id=? AND token_hash=? AND state='issued'",
    [input.state, JSON.stringify(input.evidence ?? {}), now, input.useId, sha(input.token)]).changes === 1;
}
export function grantUseSummary(db: Database, grantId: string): Record<string, number> {
  const rows = db.query("SELECT state,COUNT(*) n FROM permission_grant_uses WHERE grant_id=? GROUP BY state").all(grantId) as { state: string; n: number }[];
  return Object.fromEntries(rows.map((row) => [row.state, row.n]));
}

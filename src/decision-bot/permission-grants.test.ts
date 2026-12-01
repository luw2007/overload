import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMailbox } from "./mailbox";
import { ensureAdapterSchema } from "../adapters/store";
import {
  activateGrant, cancelPendingGrant, checkPermission, createGrant, endGrantsForSession, endGrantsForToken, getGrant,
  grantIsLive, reconcileGrants, reportUseEffect, resourceScope, revokeGrant, ensureSessionSecret,
} from "./permission-grants";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grants-")));
  const db = openMailbox(join(root, "m.db"));
  ensureAdapterSchema(db);
  const lease = (token = "tok", session = "s1", instance = "feishu") => {
    db.run("INSERT OR REPLACE INTO runtime_ownership(session_id,owner_token,expires_at) VALUES(?,?,?)", [session, token, Date.now() + 60_000]);
    db.run("INSERT OR REPLACE INTO conversations(id,binding_key,address,owner_id,session_reference,created_at) VALUES(?,?,?,?,?,?)",
      [`c-${session}`, `b-${session}`, JSON.stringify({ instanceId: instance }), "owner", JSON.stringify({ sessionId: session, cwd: root }), 1]);
    ensureSessionSecret(db, session);
  };
  return { root, db, lease, secret: () => ensureSessionSecret(db, "s1") };
}
const base = { sessionId: "s1", ownerId: "owner", instanceId: "feishu", ownerToken: "tok", sourceApprovalId: null, itemId: null } as const;

test("always grant covers its rule and canonical directory only; traversal and symlink escapes do not match", () => {
  const { root, db, lease, secret } = fixture();
  lease();
  const allowed = join(root, "out"); mkdirSync(allowed);
  const secretDir = join(root, "secret"); mkdirSync(secretDir);
  symlinkSync(secretDir, join(allowed, "link"));
  const scope = resourceScope({ tool: "write", path: join(allowed, "a.txt"), cwd: root });
  createGrant(db, { ...base, kind: "always", state: "active", rule: "outside allowed_write_roots", scope });
  const check = (path: string, rule = "outside allowed_write_roots", ruleClass: "boundary" | "require" | "block" = "boundary", id = path) =>
    checkPermission(db, { secret: secret(), sessionId: "s1", toolCallId: id, tool: "write", path, cwd: root, rule, ruleClass });
  expect(check(join(allowed, "sub", "b.txt")).allowed).toBe(true);
  expect(check(join(allowed, "..", "secret", "x")).allowed).toBe(false);
  expect(check(join(allowed, "link", "x")).allowed).toBe(false);
  expect(check(join(root, "outside-sibling", "x")).allowed).toBe(false);
  expect(check(join(allowed, "c.txt"), "other rule").allowed).toBe(false);
  expect(check(join(allowed, "d.txt"), "block_write_paths", "block").allowed).toBe(false);
});

test("always grant for bash is exact command + cwd; full access also covers hard block rules", () => {
  const { root, db, lease, secret } = fixture();
  lease();
  createGrant(db, { ...base, kind: "always", state: "active", rule: "git push", scope: resourceScope({ tool: "bash", command: "git push origin main", cwd: root }) });
  const bash = (command: string, id: string, ruleClass: "require" | "block" = "require") =>
    checkPermission(db, { secret: secret(), sessionId: "s1", toolCallId: id, tool: "bash", command, cwd: root, rule: "git push", ruleClass });
  expect(bash("git push origin main", "1").allowed).toBe(true);
  expect(bash("git push origin other", "2").allowed).toBe(false);
  expect(bash("git push origin main", "3", "block").allowed).toBe(false);
  createGrant(db, { ...base, kind: "full_access", state: "active", rule: null, scope: null });
  expect(bash("rm -rf x", "4", "block").allowed).toBe(true);
  expect(checkPermission(db, { secret: secret(), sessionId: "s1", toolCallId: "sealed", tool: "bash", command: "x", cwd: root, rule: "misconfigured", ruleClass: "block" }).allowed).toBe(false);
  expect(checkPermission(db, { secret: "forged", sessionId: "s1", toolCallId: "foreign-secret", tool: "bash", command: "x", cwd: root, rule: "git push", ruleClass: "block" }).allowed).toBe(false);
  expect(checkPermission(db, { secret: secret(), sessionId: "s1", toolCallId: "outside-cwd", tool: "bash", command: "x", cwd: "/", rule: "git push", ruleClass: "block" }).allowed).toBe(false);
});

test("full access needs a pending phase owned by the same owner; cancelled or foreign activation fails", () => {
  const { root, db, lease, secret } = fixture();
  lease();
  const pending = createGrant(db, { ...base, kind: "full_access", state: "pending", rule: null, scope: null });
  expect(checkPermission(db, { secret: secret(), sessionId: "s1", toolCallId: "t", tool: "bash", command: "x", cwd: root, rule: "r", ruleClass: "block" }).allowed).toBe(false);
  expect(activateGrant(db, pending.grantId, "intruder")).toBe(false);
  expect(cancelPendingGrant(db, pending.grantId, "intruder")).toBe(false);
  expect(activateGrant(db, pending.grantId, "owner")).toBe(true);
  expect(activateGrant(db, pending.grantId, "owner")).toBe(false);
  expect(() => createGrant(db, { ...base, kind: "full_access", state: "active", rule: "x", scope: null })).toThrow();
});

test("binding loss ends grants: revoke, session replacement, token stop, lease loss, new owner token, expiry", () => {
  const { root, db, lease, secret } = fixture();
  lease();
  const live = () => createGrant(db, { ...base, kind: "full_access", state: "active", rule: null, scope: null });
  const call = (id: string) => checkPermission(db, { secret: secret(), sessionId: "s1", toolCallId: id, tool: "bash", command: "x", cwd: root, rule: "r", ruleClass: "require" });

  let grant = live();
  expect(call("a").allowed).toBe(true);
  expect(revokeGrant(db, grant.grantId, "intruder")).toBe(false);
  expect(revokeGrant(db, grant.grantId, "owner")).toBe(true);
  expect(call("b").allowed).toBe(false);

  grant = live();
  endGrantsForSession(db, "s1", "session_replaced");
  expect(getGrant(db, grant.grantId)!.state).toBe("ended");

  grant = live();
  endGrantsForToken(db, "tok", "daemon_stopped");
  expect(call("c").allowed).toBe(false);

  grant = live();
  lease("other-daemon"); // restarted daemon holds the lease under a new token
  expect(grantIsLive(db, getGrant(db, grant.grantId)!)).toBe(false);
  expect(reconcileGrants(db).map((g) => g.grantId)).toContain(grant.grantId);
  expect(getGrant(db, grant.grantId)!.endReason).toBe("session_binding_lost");

  lease();
  grant = createGrant(db, { ...base, kind: "full_access", state: "active", rule: null, scope: null, ttlMs: -1 });
  expect(call("d").allowed).toBe(false);
  reconcileGrants(db);
  expect(getGrant(db, grant.grantId)!.state).toBe("expired");
});

test("a grant never covers another session or a different instance", () => {
  const { root, db, lease, secret } = fixture();
  lease(); lease("tok", "s2");
  createGrant(db, { ...base, kind: "full_access", state: "active", rule: null, scope: null });
  expect(checkPermission(db, { secret: ensureSessionSecret(db, "s2"), sessionId: "s2", toolCallId: "x", tool: "bash", command: "x", cwd: root, rule: "r", ruleClass: "require" }).allowed).toBe(false);
  lease("tok", "s1", "other-instance");
  expect(checkPermission(db, { secret: secret(), sessionId: "s1", toolCallId: "y", tool: "bash", command: "x", cwd: root, rule: "r", ruleClass: "require" }).allowed).toBe(false);
});

test("pending Full access ends when its conversation moves to a new session", () => {
  const { db, lease } = fixture();
  lease();
  const pending = createGrant(db, { ...base, kind: "full_access", state: "pending", rule: null, scope: null });
  db.run("UPDATE conversations SET session_reference=? WHERE id='c-s1'", [JSON.stringify({ sessionId: "s2" })]);
  expect(reconcileGrants(db).map((grant) => grant.grantId)).toContain(pending.grantId);
  expect(getGrant(db, pending.grantId)!.state).toBe("ended");
});

test("use receipts: single use per tool call, token required, terminal state immutable, open uses settle unknown on end", () => {
  const { root, db, lease, secret } = fixture();
  lease();
  const grant = createGrant(db, { ...base, kind: "full_access", state: "active", rule: null, scope: null });
  const check = (id: string) => checkPermission(db, { secret: secret(), sessionId: "s1", toolCallId: id, tool: "write", path: join(root, "x"), cwd: root, rule: "r", ruleClass: "require" });
  const first = check("t1");
  if (!first.allowed) throw new Error("expected allowed");
  expect(check("t1").allowed).toBe(false); // replayed tool call id cannot mint a second use
  expect(reportUseEffect(db, { useId: first.useId, token: "forged", state: "succeeded" })).toBe(false);
  expect(reportUseEffect(db, { useId: first.useId, token: first.token, state: "succeeded" })).toBe(true);
  expect(reportUseEffect(db, { useId: first.useId, token: first.token, state: "failed" })).toBe(false);
  const second = check("t2");
  if (!second.allowed) throw new Error("expected allowed");
  revokeGrant(db, grant.grantId, "owner");
  const row = db.query("SELECT state FROM permission_grant_uses WHERE use_id=?").get(second.useId) as { state: string };
  expect(row.state).toBe("unknown");
  expect(reportUseEffect(db, { useId: second.useId, token: second.token, state: "succeeded" })).toBe(false);
});

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWork, getConditionWait, listConditionWaits, openControl, upsertAttention } from "../control/store";
import type { Contract, GithubPrMergedCondition, PrBaseline, WaitBaselineSnapshot, WaitSourceAdapter, WaitSourceAdapters } from "../control/types";
import { checkpointReference, getTarget, grantApproval, resumeGrantScope } from "../decision-bot/mailbox";
import { probeCheckpoint } from "../shared/checkpoint";
import type { CheckpointProbe, ProcessProbe } from "../shared/resume";
import { startWebServer } from "./server";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = readFileSync(join(__dirname, "../ingest/schema.sql"), "utf8");
const DAY = 86_400_000;
const contract: Contract = {
  objective: "ship", acceptance: [{ id: "ci", kind: "check", description: "ci green" }], non_goals: [],
  scope: { cwd: "." }, budget: {}, stop_conditions: [], decision_owner: "owner",
};
const roots: string[] = [];
const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = [];
afterEach(() => {
  delete process.env.OVERLOAD_ACTOR;
  for (const server of servers.splice(0)) server.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Fixture = { root: string; ledgerPath: string; controlPath: string; workId: string; items: string[] };

function fixture(itemIds: string[]): Fixture {
  const root = mkdtempSync(join(tmpdir(), "overload-web-waits-grant-")); roots.push(root);
  writeFileSync(join(root, "host"), "local\n");
  const ledgerPath = join(root, "ledger.db");
  const ledger = new Database(ledgerPath); ledger.exec(SCHEMA_SQL); ledger.close();
  const controlPath = join(root, "control.db");
  const control = openControl(controlPath);
  const work = createWork(control, { title: "Release train", source: "test", contract });
  for (const itemId of itemIds) {
    upsertAttention(control, { item_id: itemId, work_id: work.work_id, state: "open", effect_state: "not_started", urgency: "inbox",
      conclusion: `Decide ${itemId}`, trigger: "pr", impact: "release blocked", recommendation: null, options: ["continue", "stop"], owner: "owner", expires_at: null,
      source_link: null, approval_id: null, consumer_owner: null, contract_revision: work.revision, decision_mode: "human_only", evidence: {} });
  }
  control.close();
  return { root, ledgerPath, controlPath, workId: work.work_id, items: itemIds };
}

const pr = (number: number): GithubPrMergedCondition => ({ kind: "github_pr_merged", source: { provider: "github", host: "github.com", owner: "acme", repo: "app", number } });
function openSnapshot(condition: GithubPrMergedCondition, at: number): WaitBaselineSnapshot<PrBaseline> {
  return { baseline: { ...condition.source, state: "OPEN", merged_at: null, updated_at: "2026-09-27T00:00:00Z", observed_at: at }, baseline_generation: at, fingerprint: `pr:${condition.source.number}:open`, established_at: at };
}

function adapters(calls: { baseline: number }, fail?: Error): WaitSourceAdapters {
  const github: WaitSourceAdapter<GithubPrMergedCondition, PrBaseline> = {
    kind: "github_pr_merged",
    async establishBaseline(condition) { calls.baseline++; if (fail) throw fail; return openSnapshot(condition, Date.now() - 5); },
    async observe() { throw new Error("the Web never observes"); },
  };
  const unused = (kind: string) => ({ kind, async establishBaseline() { throw new Error(`unexpected ${kind}`); }, async observe() { throw new Error("unexpected"); } });
  return { github_pr_merged: github, check_new_result: unused("check_new_result"), work_completed: unused("work_completed") } as unknown as WaitSourceAdapters;
}

const waitCookies = new Map<string, string>();

async function call(base: string, path: string, body?: unknown, origin = base): Promise<{ status: number; data: any }> {
  let cookie = waitCookies.get(base);
  if (!cookie && body !== undefined) {
    const landing = await fetch(`${base}/`);
    cookie = (landing.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    if (cookie) waitCookies.set(base, cookie);
  }
  const response = await fetch(base + path, body === undefined ? undefined : {
    method: "POST",
    headers: { "content-type": "application/json", origin, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

const GRANT_STABLE_ID = "local:pi:grant-session";
const GRANT_RUNTIME_SESSION = "grant-runtime-session";
const GRANT_PID = 4242;
type GrantFixture = Fixture & { itemId: string; sessionFile: string; checkpointProbe: CheckpointProbe };

function grantFixture(): GrantFixture {
  const f = fixture([]);
  const control = openControl(f.controlPath);
  try {
    upsertAttention(control, { item_id: "item-g", work_id: f.workId, state: "open", effect_state: "not_started", urgency: "inbox",
      conclusion: "Resume after merge", trigger: "pr", impact: "release blocked", recommendation: null, options: [], owner: "owner", expires_at: null,
      source_link: null, approval_id: "ap-g", consumer_owner: "orchestrator", contract_revision: 1, decision_mode: "human_only", evidence: {} });
  } finally { control.close(); }
  const ledger = new Database(f.ledgerPath);
  try {
    const t0 = Date.now() - 60_000;
    ledger.run("INSERT INTO sessions(stable_id,host,runtime,session,origin,cwd,branch,created_at,first_seen_at) VALUES(?,?,?,?,?,?,?,?,?)",
      [GRANT_STABLE_ID, "local", "pi", GRANT_RUNTIME_SESSION, "human", "/repo", "main", t0, t0]);
    ledger.run("INSERT INTO session_incarnations(stable_id,writer_id,liveness_domain,pid,proc_boot_id,started_at,last_seen_at) VALUES(?,?,?,?,?,?,?)",
      [GRANT_STABLE_ID, "writer-1", "process", GRANT_PID, "boot-1", t0, t0]);
    ledger.run("INSERT INTO journal(host,emitter_id,seq,at,stable_id,writer_id,kind) VALUES(?,?,?,?,?,?,?)", ["local", "writer-1", 1, t0, GRANT_STABLE_ID, "writer-1", "session_ended"]);
  } finally { ledger.close(); }
  const sessionRoots = { pi: join(f.root, "pi-sessions"), omp: join(f.root, "omp-sessions") };
  mkdirSync(join(sessionRoots.pi, "--repo--"), { recursive: true });
  mkdirSync(sessionRoots.omp, { recursive: true });
  const sessionFile = join(sessionRoots.pi, "--repo--", `2026-09-28T00-00-00-000Z_${GRANT_RUNTIME_SESSION}.jsonl`);
  writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: GRANT_RUNTIME_SESSION, cwd: "/repo", timestamp: "2026-09-28T00:00:00.000Z" })}\n${JSON.stringify({ type: "message", id: "e1" })}\n`);
  return { ...f, itemId: "item-g", sessionFile, checkpointProbe: (input) => probeCheckpoint(input, { sessionRoots }) };
}

function bootGrant(f: GrantFixture, options: { actor?: string; waitAdapters?: WaitSourceAdapters; processAlive?: ProcessProbe } = {}): string {
  const server = startWebServer({ ledgerPath: f.ledgerPath, controlPath: f.controlPath, orchestratorPath: join(f.root, "orch.db"), spoolRoot: f.root,
    publishIntervalMs: 60_000, port: 0, actor: options.actor, waitAdapters: options.waitAdapters ?? adapters({ baseline: 0 }), conditionWaits: true,
    processAlive: options.processAlive ?? (() => false), checkpointProbe: f.checkpointProbe });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

const grantBody = (f: GrantFixture, extra: Record<string, unknown> = {}) =>
  ({ work_id: f.workId, item_id: f.itemId, condition: pr(9), deadline_at: Date.now() + DAY, stable_id: GRANT_STABLE_ID, ...extra });

function assertNothingCreated(f: GrantFixture) {
  const db = openControl(f.controlPath);
  try {
    const mailbox = !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='approval_targets'").get();
    expect(mailbox ? getTarget(db, "orchestrator", "ap-g") : null).toBeNull();
    expect(listConditionWaits(db)).toEqual([]);
  } finally { db.close(); }
}

describe("POST /api/waits/resume-grant", () => {
  test("501 without a server actor; client-supplied checkpoint, grant or identity fields are 400; nothing is pinned", async () => {
    const f = grantFixture();
    const calls = { baseline: 0 };
    expect((await call(bootGrant(f, { waitAdapters: adapters(calls) }), "/api/waits/resume-grant", grantBody(f))).status).toBe(501);
    const base = bootGrant(f, { actor: "owner", waitAdapters: adapters(calls) });
    for (const field of ["checkpoint_reference", "disposition", "authorization", "attempt_id", "execution_owner", "actor", "file", "byte_len", "last_entry_id"]) {
      const refused = await call(base, "/api/waits/resume-grant", grantBody(f, { [field]: "client" }));
      expect(refused).toMatchObject({ status: 400, data: { error: "invalid", code: "server_derived_field" } });
    }
    expect(calls.baseline).toBe(0);
    assertNothingCreated(f);
  });

  test("403 for a non-owner actor, before any checkpoint pin or baseline read", async () => {
    const f = grantFixture();
    const calls = { baseline: 0 };
    const refused = await call(bootGrant(f, { actor: "intruder", waitAdapters: adapters(calls) }), "/api/waits/resume-grant", grantBody(f));
    expect(refused).toMatchObject({ status: 403, data: { error: "forbidden" } });
    expect(calls.baseline).toBe(0);
    assertNothingCreated(f);
  });

  test("409 checkpoint_unavailable for a missing checkpoint or unproven liveness; nothing is pinned", async () => {
    const f = grantFixture();
    const calls = { baseline: 0 };
    const alive = await call(bootGrant(f, { actor: "owner", waitAdapters: adapters(calls), processAlive: (pid) => pid === GRANT_PID }), "/api/waits/resume-grant", grantBody(f));
    expect(alive).toMatchObject({ status: 409, data: { error: "conflict", code: "checkpoint_unavailable" } });
    expect(alive.data.message).toContain("liveness_unknown");
    rmSync(f.sessionFile);
    const missing = await call(bootGrant(f, { actor: "owner", waitAdapters: adapters(calls) }), "/api/waits/resume-grant", grantBody(f));
    expect(missing).toMatchObject({ status: 409, data: { error: "conflict", code: "checkpoint_unavailable" } });
    expect(missing.data.message).toContain("no_session_file");
    expect(calls.baseline).toBe(0);
    assertNothingCreated(f);
  });

  test("success pins the server-probed checkpoint grant with the owner's approval and creates the authorized_resume wait bound to it", async () => {
    const f = grantFixture();
    const base = bootGrant(f, { actor: "owner" });
    const created = await call(base, "/api/waits/resume-grant", grantBody(f));
    expect(created.status).toBe(201);
    expect(created.data.wait).toMatchObject({ disposition: "authorized_resume", has_resume_grant: true, state: "watching", item_id: f.itemId, actor: "owner" });
    expect("resume_grant" in created.data.wait).toBe(false);
    expect(JSON.stringify(created.data)).not.toContain(f.sessionFile);
    const db = openControl(f.controlPath);
    try {
      const target = getTarget(db, "orchestrator", "ap-g")!;
      const scope = resumeGrantScope(target)!;
      expect(target).toMatchObject({ effect: "resume_checkpoint", state: "active", stableId: GRANT_STABLE_ID, workId: f.workId, contractRevision: 1 });
      expect(scope).toMatchObject({ stable_id: GRANT_STABLE_ID, runtime: "pi", session: GRANT_RUNTIME_SESSION, cwd: "/repo", file: f.sessionFile,
        last_entry_id: "e1", byte_len: readFileSync(f.sessionFile).byteLength, item_id: f.itemId, execution_owner: "maintenance", condition: pr(9) });
      expect(grantApproval(db, "orchestrator", "ap-g")).toEqual({ answer: "approve", actor: "owner" });
      const wait = getConditionWait(db, created.data.wait.wait_id)!;
      expect(wait.resume_grant).toMatchObject({
        consumer_owner: "orchestrator", approval_id: "ap-g", target_version: target.targetVersion, approved_effect: "resume_checkpoint",
        attempt_id: target.attemptId, checkpoint_reference: checkpointReference(scope),
        execution_owner: "maintenance", expires_at: wait.deadline_at,
      });
      const duplicate = await call(base, "/api/waits/resume-grant", grantBody(f));
      expect(duplicate).toMatchObject({ status: 409, data: { code: "active_wait_exists", wait_id: wait.wait_id } });
      expect(getTarget(db, "orchestrator", "ap-g")).toMatchObject({ state: "active", targetVersion: target.targetVersion });
    } finally { db.close(); }
  });

  test("a wait that cannot bind its baseline closes the just-pinned grant", async () => {
    const f = grantFixture();
    const failure = Object.assign(new Error("rate limited"), { error_kind: "rate_limited", retry_after_at: null });
    const refused = await call(bootGrant(f, { actor: "owner", waitAdapters: adapters({ baseline: 0 }, failure) }), "/api/waits/resume-grant", grantBody(f));
    expect(refused).toMatchObject({ status: 409, data: { code: "baseline_unbindable", error_kind: "rate_limited" } });
    const db = openControl(f.controlPath);
    try {
      expect(getTarget(db, "orchestrator", "ap-g")).toMatchObject({ effect: "resume_checkpoint", state: "closed" });
      expect(listConditionWaits(db)).toEqual([]);
    } finally { db.close(); }
  });
});

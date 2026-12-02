import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterService } from "../adapters/service";
import type { AgentRuntime, ChannelAdapter, SessionHandle, SessionReference } from "../adapters/types";
import {
  ControlError, createConditionWait, createWork, expireConditionWait, getAttention, getConditionWait, getWork, observeConditionWait, preflightConditionWait,
  reviseContract, upsertAttention,
} from "../control/store";
import type { ConditionWait, Contract, CreateWaitInput, PrBaseline, WaitBaselineSnapshot, WaitSourceAdapters } from "../control/types";
import {
  cancelTarget, checkpointReference, consumeDecision, getTarget, openMailbox, registerResumeGrant, registerTarget, writeHumanAnswer, type ResumeGrantScope,
} from "../decision-bot/mailbox";
import { probeCheckpoint, type Checkpoint } from "../shared/checkpoint";
import { inspectResume, resumeSession, type CheckpointProbe, type ResumeExecutor } from "../shared/resume";
import { createWait } from "./create";
import {
  createResumeGrant, dispatchAuthorizedRecovery, inspectWaitRecovery, listRecoveriesInFlight, observeRecoveryEffect, processRecoveryEffect,
  processWaitDisposition, RECOVERY_EFFECT_WINDOW_MS, revalidateReadyWait, type ReadyDisposition,
} from "./recovery";
import { observeDueWaits } from "./runner";

const T = 1_700_000_000_000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const SOURCE = { provider: "github", host: "github.com", owner: "acme", repo: "app", number: 7 } as const;
const LEDGER_SCHEMA = readFileSync(join(import.meta.dir, "../ingest/schema.sql"), "utf8");
const STABLE_ID = "local:pi:session-1";
const RUNTIME_SESSION = "runtime-session-1";
const CONDITION = { kind: "github_pr_merged", source: { ...SOURCE } } as const;
const PID = 4242;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const contractWith = (extra: Partial<Contract> = {}): Contract => ({
  objective: "ship", acceptance: [{ id: "ci", kind: "check", description: "ci green" }], non_goals: [], scope: { repo: "acme/app" }, budget: {}, stop_conditions: [], decision_owner: "owner", ...extra,
});

/**
 * Real control, mailbox and ledger SQLite files plus real pi/omp session roots holding one intact pi session file.
 * Separate control and mailbox files by default (B06); `shared` uses production's single answers DB for both.
 */
function stores(options: { contract?: Contract; consumer?: "orchestrator" | "extension"; approval?: boolean; shared?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "waits-recovery-")); dirs.push(dir);
  const mailboxPath = join(dir, "mailbox.db");
  const mailbox = openMailbox(mailboxPath);
  const control = new Database(options.shared ? mailboxPath : join(dir, "control.db"), { create: true });
  control.exec("PRAGMA busy_timeout=5000");
  const ledgerPath = join(dir, "ledger.db");
  const ledger = new Database(ledgerPath, { create: true });
  ledger.exec(LEDGER_SCHEMA);
  const roots = { pi: join(dir, "pi-sessions"), omp: join(dir, "omp-sessions") };
  mkdirSync(join(roots.pi, "--repo--"), { recursive: true });
  mkdirSync(roots.omp, { recursive: true });
  const file = join(roots.pi, "--repo--", `2026-09-28T00-00-00-000Z_${RUNTIME_SESSION}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "session", id: RUNTIME_SESSION, cwd: "/repo", timestamp: "2026-09-28T00:00:00.000Z" })}\n${JSON.stringify({ type: "message", id: "e1" })}\n`);
  // The real runtime probe over temporary session roots: a byte-exact checkpoint, never a string check.
  const checkpointProbe: CheckpointProbe = (input) => probeCheckpoint(input, { sessionRoots: roots });
  const work = createWork(control, { title: "w", source: "test", contract: options.contract ?? contractWith() }, T);
  const item = upsertAttention(control, { item_id: "item-1", work_id: work.work_id, state: "open", effect_state: "not_started", urgency: "inbox",
    conclusion: "decide after merge", trigger: "pr", impact: "blocked", recommendation: null, options: [], owner: "owner", expires_at: null, source_link: null,
    approval_id: options.approval === false ? null : "ap-1", consumer_owner: options.approval === false ? null : options.consumer ?? "orchestrator",
    contract_revision: work.revision, decision_mode: "human_only", evidence: {} }, T);
  return { dir, mailboxPath, ledgerPath, control, mailbox, ledger, work, item, roots, file, checkpointProbe };
}

function seedSession(ledger: Database, options: { host?: string; runtime?: string; origin?: string; pid?: number; ended?: boolean; requestUid?: string } = {}) {
  ledger.run("INSERT INTO sessions(stable_id,host,runtime,session,origin,cwd,branch,created_at,first_seen_at) VALUES(?,?,?,?,?,?,?,?,?)",
    [STABLE_ID, options.host ?? "local", options.runtime ?? "pi", RUNTIME_SESSION, options.origin ?? "human", "/repo", "main", T, T]);
  if (options.pid !== undefined) {
    ledger.run("INSERT INTO session_incarnations(stable_id,writer_id,liveness_domain,pid,proc_boot_id,started_at,last_seen_at) VALUES(?,?,?,?,?,?,?)",
      [STABLE_ID, "writer-1", "process", options.pid, "boot-1", T, T]);
  }
  if (options.ended) ledger.run("INSERT INTO journal(host,emitter_id,seq,at,stable_id,writer_id,kind) VALUES(?,?,?,?,?,?,?)", ["local", "writer-1", 1, T, STABLE_ID, "writer-1", "session_ended"]);
  if (options.requestUid) {
    ledger.run("INSERT INTO requests(request_uid,stable_id,writer_id,request_id,kind,state,created_at) VALUES(?,?,?,?,?,?,?)",
      [options.requestUid, STABLE_ID, "writer-1", "call-1", "ask", "pending", T]);
  }
}

function baseline(at: number): WaitBaselineSnapshot<PrBaseline> {
  return { baseline: { ...SOURCE, state: "OPEN", merged_at: null, updated_at: "2023-11-14T22:13:20Z", observed_at: at }, baseline_generation: at, fingerprint: "pr:OPEN", established_at: at };
}
function makeWait(control: Database, workId: string, itemId: string, actor: string, at: number, disposition?: CreateWaitInput["disposition"]): ConditionWait {
  return createConditionWait(control, { work_id: workId, item_id: itemId, deadline_at: at + DAY, condition: { kind: "github_pr_merged", source: { ...SOURCE } },
    ...(disposition ? { disposition } : {}) }, { actor, baseline: baseline(at - 100), now: at });
}
function makeReady(control: Database, wait: ConditionWait, at: number): ConditionWait {
  return observeConditionWait(control, wait.wait_id, wait.version, { kind: "ready", observed: { ...SOURCE, state: "MERGED" }, fingerprint: "pr:MERGED",
    source_generation: at, observed_at: at }, { next_check_at: null }, at).wait;
}
const grant = (attentionRevision: number, extra: Record<string, unknown> = {}): CreateWaitInput["disposition"] => ({
  kind: "authorized_resume",
  authorization: { consumer_owner: "orchestrator", approval_id: "ap-1", target_version: "tv-1", approved_effect: "resume_checkpoint", work_revision: 1,
    attention_revision: attentionRevision, attempt_id: "att-1", checkpoint_reference: "cp-1", execution_owner: "maintenance", expires_at: T + 60 * MIN, ...extra },
} as CreateWaitInput["disposition"]);
function resumeTarget(mailbox: Database, workId: string, extra: Record<string, unknown> = {}) {
  return registerTarget(mailbox, { consumerOwner: "orchestrator", approvalId: "ap-1", targetVersion: "tv-1", stableId: STABLE_ID, question: "resume after merge?",
    options: ["approve"], effect: "resume_checkpoint", scope: { attempt_id: "att-1" }, evidence: {}, expiresAt: T + 60 * MIN, workId, contractRevision: 1, attemptId: "att-1", ...extra });
}
const outboxKinds = (control: Database, waitId: string) =>
  (control.query("SELECT kind FROM control_outbox WHERE entity_id=? ORDER BY entity_version, kind").all(waitId) as Array<{ kind: string }>).map((row) => row.kind);
const receipts = (mailbox: Database) => (mailbox.query("SELECT COUNT(*) n FROM decision_receipts").get() as { n: number }).n;
const SERVER = { actor: "maintenance", actor_source: "server" as const };
const probe = (alive: number[]) => (pid: number) => alive.includes(pid);

/**
 * Pins a frozen resume grant straight through the mailbox primitive (the matrix below varies session facts that the
 * grant-creation route would refuse up front): the owner's approval of exactly this checkpoint, Attention revision,
 * post-condition and execution owner.
 */
function pinGrant(s: ReturnType<typeof stores>, checkpoint: Checkpoint, extra: Record<string, unknown> = {}) {
  const condition = preflightConditionWait(s.control, { work_id: s.work.work_id, item_id: s.item.item_id, condition: CONDITION, deadline_at: T + DAY },
    { actor: "owner", now: T }).condition;
  const scope: ResumeGrantScope = {
    stable_id: STABLE_ID, runtime: checkpoint.runtime, session: checkpoint.session, cwd: checkpoint.cwd, file: checkpoint.file,
    last_entry_id: checkpoint.last_entry_id, byte_len: checkpoint.byte_len, attention_revision: s.item.revision, expires_at: T + 60 * MIN,
    item_id: s.item.item_id, execution_owner: "maintenance", condition,
  };
  const target = registerResumeGrant(s.mailbox, { consumerOwner: "orchestrator", approvalId: "ap-1", workId: s.work.work_id, contractRevision: 1,
    attemptId: "att-1", question: "resume after merge?", scope, actor: "owner", now: T });
  return grant(s.item.revision, { target_version: target.targetVersion, checkpoint_reference: checkpointReference(scope), ...extra });
}
const probed = (s: ReturnType<typeof stores>): Checkpoint => {
  const result = s.checkpointProbe({ runtime: "pi", session: RUNTIME_SESSION, cwd: "/repo" });
  if (!result.valid) throw new Error(`fixture checkpoint invalid: ${result.reason}`);
  return result.checkpoint;
};
/** Re-registers the grant target with the same content except `extra`. */
const reregister = (s: ReturnType<typeof stores>, extra: Record<string, unknown>) => {
  const { targetVersion, evidenceHash, state: _state, ...target } = getTarget(s.mailbox, "orchestrator", "ap-1")!;
  return registerTarget(s.mailbox, { ...target, targetVersion, evidenceHash, ...extra });
};

/** An authorized ready wait whose frozen grant binding holds: terminated local pi session, intact pinned checkpoint, active exact target. */
function authorizedReady(options: { contract?: Contract; grant?: Record<string, unknown>; session?: Parameters<typeof seedSession>[1] | null; shared?: boolean } = {}) {
  const s = stores({ contract: options.contract, shared: options.shared });
  const disposition = pinGrant(s, probed(s), options.grant);
  if (options.session !== null) seedSession(s.ledger, options.session ?? { pid: PID, ended: true });
  const wait = makeReady(s.control, makeWait(s.control, s.work.work_id, s.item.item_id, "owner", T + 1000, disposition), T + 5000);
  const targetVersion = getTarget(s.mailbox, "orchestrator", "ap-1")!.targetVersion;
  return { ...s, wait, disposition, targetVersion };
}

describe("B06 revalidateReadyWait: default re-decision and fail-closed authorization", () => {
  test("a ready redecide wait returns the original responsibility to its owner; the mailbox is never consumed", async () => {
    const s = stores();
    resumeTarget(s.mailbox, s.work.work_id);
    const wait = makeReady(s.control, makeWait(s.control, s.work.work_id, s.item.item_id, "owner", T + 1000), T + 5000);
    expect(revalidateReadyWait(s.control, s.mailbox, s.ledger, wait, { ...SERVER, now: T + 6000 }))
      .toEqual({ kind: "redecide", reason: "condition ready: the original decision returns to its owner", item_id: "item-1", attention_revision: s.item.revision });
    const outcome = await processWaitDisposition({ control: s.control, mailbox: s.mailbox, ledger: s.ledger, actor: "maintenance", now: () => T + 6000, signal: new AbortController().signal }, wait);
    expect(outcome.kind).toBe("redecision_recorded");
    expect(outcome.wait).toMatchObject({ state: "ready", disposition_state: "redecision_recorded", version: wait.version + 1 });
    const item = getAttention(s.control, "item-1")!;
    expect(item).toMatchObject({ revision: s.item.revision + 1, state: "open", effect_state: "not_started" });
    expect(item.evidence.wait_redecision).toMatchObject({ wait_id: wait.wait_id, wait_state: "ready", reason: "condition ready: the original decision returns to its owner" });
    expect(outboxKinds(s.control, wait.wait_id)).toEqual(["wait.created", "wait.ready", "wait.disposition_redecision"]);
    expect(s.mailbox.query("SELECT state,consumed_at FROM approval_targets WHERE approval_id='ap-1'").get()).toEqual({ state: "active", consumed_at: null });
    expect(receipts(s.mailbox)).toBe(0);
  });

  test("unavailable/expired waits always re-decide, even with a pre-existing grant", async () => {
    const s = stores();
    resumeTarget(s.mailbox, s.work.work_id);
    const watching = makeWait(s.control, s.work.work_id, s.item.item_id, "owner", T + 1000, grant(s.item.revision));
    const expired = expireConditionWait(s.control, watching.wait_id, watching.version, "deadline", T + 1000 + DAY);
    const disposition = revalidateReadyWait(s.control, s.mailbox, s.ledger, expired, { ...SERVER, now: T + 1000 + DAY });
    expect(disposition).toEqual({ kind: "redecide", reason: "wait expired: deadline", item_id: "item-1", attention_revision: s.item.revision });
    const outcome = await processWaitDisposition({ control: s.control, mailbox: s.mailbox, ledger: s.ledger, actor: "maintenance", now: () => T + 1000 + DAY, signal: new AbortController().signal }, expired);
    expect(outcome.wait.disposition_state).toBe("redecision_recorded");
    expect(outboxKinds(s.control, expired.wait_id)).toEqual(["wait.created", "wait.expired", "wait.disposition_redecision"]);
    expect(receipts(s.mailbox)).toBe(0);
  });

  const NOW = T + 6000;
  const cases: Array<{ name: string; reason: Extract<ReadyDisposition, { kind: "blocked" }>["reason"]; setup?: (s: ReturnType<typeof authorizedReady>) => void; fixture?: Parameters<typeof authorizedReady>[0]; now?: number; ledger?: null; alive?: number[] }> = [
    { name: "the frozen grant holds, but control and mailbox are separate stores: no effect observer can land the result", reason: "capability_unavailable" },
    { name: "Work declares a retry/cost budget this path cannot measure", reason: "capability_unavailable",
      fixture: { shared: true, contract: contractWith({ budget: { retry_limit: 2 } }) } },
    { name: "Work contract revised after ready", reason: "stale_contract",
      setup: (s) => { reviseContract(s.control, s.work.work_id, 1, contractWith({ objective: "ship v2" }), "scope change", T + 5500); } },
    { name: "decision owner changed after ready", reason: "stale_contract",
      setup: (s) => { reviseContract(s.control, s.work.work_id, 1, contractWith({ decision_owner: "someone-else" }), "handoff", T + 5500); } },
    { name: "Attention revised after the grant", reason: "stale_target",
      setup: (s) => { const { revision, created_at: _c, updated_at: _u, defer_until: _d, acknowledged_at: _a, ...rest } = getAttention(s.control, "item-1")!;
        upsertAttention(s.control, { ...rest, conclusion: "changed", expected_revision: revision }, T + 5500); } },
    { name: "observed evidence contradicts the ready fingerprint", reason: "stale_evidence",
      setup: (s) => { s.control.run("UPDATE control_waits SET observed_fingerprint='pr:CLOSED' WHERE wait_id=?", [s.wait.wait_id]); } },
    { name: "Work deadline budget exhausted", reason: "budget_exhausted", fixture: { contract: contractWith({ budget: { deadline_at: T + 10 * MIN } }) }, now: T + 10 * MIN },
    { name: "approved effect is human-only in the Contract", reason: "permission_denied", fixture: { contract: contractWith({ scope: { human_only_effects: ["resume_checkpoint"] } }) } },
    { name: "approved effect is outside the Contract allowed effects", reason: "permission_denied", fixture: { contract: contractWith({ scope: { repo: "acme/app", allowed_effects: ["write"] } }) } },
    { name: "mailbox target is human-only", reason: "permission_denied", setup: (s) => { reregister(s, { decisionMode: "human_only" }); } },
    { name: "grant expired", reason: "approval_expired", now: T + 60 * MIN },
    { name: "mailbox target version replaced before claim", reason: "stale_target", setup: (s) => { reregister(s, { targetVersion: "tv-2" }); } },
    { name: "mailbox receipt consumed before claim", reason: "approval_consumed",
      setup: (s) => { s.mailbox.run("INSERT INTO decision_receipts(receipt_id,consumer_owner,approval_id,target_version,answer,actor,consumed_at) VALUES ('r1','orchestrator','ap-1',?,'approve','owner',?)", [s.targetVersion, T + 5500]); } },
    { name: "mailbox target revoked before claim", reason: "stale_target", setup: (s) => { expect(cancelTarget(s.mailbox, "orchestrator", "ap-1", s.targetVersion)).toBe(true); } },
    { name: "the target is not a pinned resume grant (plain resume target)", reason: "permission_denied",
      setup: (s) => { reregister(s, { scope: { attempt_id: "att-1" } }); } },
    { name: "the grant was pinned for another post-condition", reason: "permission_denied",
      setup: (s) => { const scope = getTarget(s.mailbox, "orchestrator", "ap-1")!.scope as { resume_grant: ResumeGrantScope };
        reregister(s, { scope: { resume_grant: { ...scope.resume_grant, condition: { kind: "github_pr_merged", source: { ...SOURCE, number: 8 } } } } }); } },
    { name: "the decision owner's approval was withdrawn", reason: "permission_denied", setup: (s) => { s.mailbox.run("DELETE FROM answers WHERE approval_id='ap-1'"); } },
    { name: "the approval was recorded by someone other than the decision owner", reason: "permission_denied",
      setup: (s) => { s.mailbox.run("UPDATE answers SET actor='intruder' WHERE approval_id='ap-1'"); } },
    { name: "the authorization's checkpoint reference is not the pinned one", reason: "stale_target", fixture: { grant: { checkpoint_reference: "checkpoint:other" } } },
    { name: "an earlier effect of this approval is unknown", reason: "effect_unknown",
      setup: (s) => {
        s.mailbox.run("INSERT INTO decision_receipts(receipt_id,consumer_owner,approval_id,target_version,answer,actor,consumed_at) VALUES ('r0','orchestrator','ap-1','tv-0','approve','owner',?)", [T]);
        s.mailbox.run("INSERT INTO receipt_effect_observations(receipt_id,tool_call_id,state,evidence,observed_at) VALUES ('r0','tc-0','unknown','{}',?)", [T]);
      } },
    { name: "service actor is not the granted execution owner", reason: "execution_owner_mismatch", fixture: { grant: { execution_owner: "runner" } } },
    { name: "session process is alive", reason: "process_alive", fixture: { session: { pid: PID } }, alive: [PID] },
    { name: "session has no termination evidence (dead pid, no session_ended)", reason: "liveness_unknown", fixture: { session: { pid: PID } } },
    { name: "ledger unavailable", reason: "liveness_unknown", ledger: null },
    { name: "remote session", reason: "runtime_unsupported", fixture: { session: { host: "devbox", pid: PID, ended: true } } },
    { name: "orchestrator-owned session", reason: "runtime_unsupported", fixture: { session: { origin: "orch:task:t1:a1", pid: PID, ended: true } } },
    { name: "unsupported runtime", reason: "runtime_unsupported", fixture: { session: { runtime: "claude", pid: PID, ended: true } } },
    { name: "stale checkpoint: the session file was appended after the grant", reason: "checkpoint_invalid",
      setup: (s) => { appendFileSync(s.file, `${JSON.stringify({ type: "message", id: "e2" })}\n`); } },
    { name: "stale checkpoint: the session file is gone", reason: "checkpoint_invalid", setup: (s) => { rmSync(s.file); } },
    { name: "stale checkpoint: the session tail is truncated", reason: "checkpoint_invalid", setup: (s) => { appendFileSync(s.file, `{"type":"message","id":"e2"`); } },
  ];
  for (const c of cases) {
    test(`authorized ready wait blocks → re-decision: ${c.name}`, async () => {
      const s = authorizedReady(c.fixture);
      c.setup?.(s);
      const now = c.now ?? NOW;
      const ledger = c.ledger === null ? null : s.ledger;
      const alive = probe(c.alive ?? []);
      const receiptsBefore = receipts(s.mailbox);
      const targetBefore = s.mailbox.query("SELECT target_version,state,consumed_at FROM approval_targets WHERE approval_id='ap-1'").get();
      const executed: string[][] = [];
      const executor: ResumeExecutor = async (_command, args) => { executed.push(args); return { ok: true }; };
      expect(revalidateReadyWait(s.control, s.mailbox, ledger, s.wait, { ...SERVER, now }, alive, s.checkpointProbe)).toEqual({ kind: "blocked", reason: c.reason });
      const before = getAttention(s.control, "item-1")!;
      const outcome = await processWaitDisposition({ control: s.control, mailbox: s.mailbox, ledger, actor: "maintenance", now: () => now, signal: new AbortController().signal,
        processAlive: alive, checkpointProbe: s.checkpointProbe, executor }, s.wait);
      expect(outcome).toMatchObject({ kind: "redecision_recorded", disposition: { kind: "blocked", reason: c.reason } });
      expect(outcome.wait).toMatchObject({ disposition_state: "redecision_recorded", disposition_claim_id: null, dispatch_id: null });
      expect(outcome.wait.disposition_detail).toMatchObject({ blocked_reason: c.reason, redecision: { from: "pending", attention_revision: before.revision + 1 } });
      expect(outboxKinds(s.control, s.wait.wait_id)).toEqual(["wait.created", "wait.ready", "wait.disposition_blocked", "wait.disposition_redecision"]);
      expect(getAttention(s.control, "item-1")).toMatchObject({ revision: before.revision + 1, state: "open" });
      // No consumption, no claim, no process: the mailbox is exactly as the revalidation found it.
      expect(receipts(s.mailbox)).toBe(receiptsBefore);
      expect(s.mailbox.query("SELECT target_version,state,consumed_at FROM approval_targets WHERE approval_id='ap-1'").get()).toEqual(targetBefore);
      expect(executed).toEqual([]);
    });
  }

  test("each check re-reads the explicit mailbox DB; stale consent cannot move to a new wait", async () => {
    const s = authorizedReady({ shared: true });
    const check = () => revalidateReadyWait(s.control, s.mailbox, s.ledger, s.wait, { ...SERVER, now: NOW }, probe([]), s.checkpointProbe);
    expect(check()).toMatchObject({ kind: "resume_checkpoint", stable_id: STABLE_ID, approval_id: "ap-1" });
    s.mailbox.run("INSERT INTO decision_receipts(receipt_id,consumer_owner,approval_id,target_version,answer,actor,consumed_at) VALUES ('r1','orchestrator','ap-1',?,'approve','owner',?)", [s.targetVersion, NOW]);
    expect(check()).toEqual({ kind: "blocked", reason: "approval_consumed" });
    await processWaitDisposition({ control: s.control, mailbox: s.mailbox, ledger: s.ledger, actor: "maintenance", now: () => NOW, signal: new AbortController().signal,
      processAlive: probe([]), checkpointProbe: s.checkpointProbe }, s.wait);
    // The redecision advanced the Attention revision, so the old consent no longer binds a new wait.
    expect(() => makeWait(s.control, s.work.work_id, "item-1", "owner", NOW + 1000, s.disposition)).toThrow(/authorization scope does not match/);
  });

  test("revalidation rejects client identity, stale wait objects and unsettled waits", () => {
    const s = authorizedReady();
    const context = { actor: "maintenance", actor_source: "client", now: NOW } as unknown as Parameters<typeof revalidateReadyWait>[4];
    expect(() => revalidateReadyWait(s.control, s.mailbox, s.ledger, s.wait, context)).toThrow(ControlError);
    const stale = { ...s.wait, version: s.wait.version - 1 };
    expect(() => revalidateReadyWait(s.control, s.mailbox, s.ledger, stale, { ...SERVER, now: NOW })).toThrow(/stale wait version/);
    const fresh = stores();
    const watching = makeWait(fresh.control, fresh.work.work_id, "item-1", "owner", T + 2000);
    expect(() => revalidateReadyWait(fresh.control, fresh.mailbox, fresh.ledger, watching, { ...SERVER, now: NOW })).toThrow(/wait disposition is not started/);
  });

  test("processWaitDisposition is at-most-once and never writes after abort", async () => {
    const s = authorizedReady();
    const aborted = new AbortController(); aborted.abort();
    const deps = { control: s.control, mailbox: s.mailbox, ledger: s.ledger, actor: "maintenance", now: () => NOW, processAlive: probe([]), checkpointProbe: s.checkpointProbe };
    expect(await processWaitDisposition({ ...deps, signal: aborted.signal }, s.wait)).toMatchObject({ kind: "skipped", reason: "aborted" });
    expect(getConditionWait(s.control, s.wait.wait_id)).toMatchObject({ version: s.wait.version, disposition_state: "pending" });
    const first = await processWaitDisposition({ ...deps, signal: new AbortController().signal }, s.wait);
    expect(first.kind).toBe("redecision_recorded");
    await expect(processWaitDisposition({ ...deps, signal: new AbortController().signal }, s.wait)).rejects.toThrow(/stale wait version/);
    expect(await processWaitDisposition({ ...deps, signal: new AbortController().signal }, first.wait)).toMatchObject({ kind: "skipped", reason: "not_pending" });
    expect(outboxKinds(s.control, s.wait.wait_id).filter((kind) => kind === "wait.disposition_redecision")).toHaveLength(1);
  });
});

/** Real AdapterService on the daemon's shared control+mailbox file; the fake runtime only counts calls. */

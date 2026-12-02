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

/** Stub source adapters: recovery never observes a source, it only acts on waits that are already ready. */
const unusedAdapters = (establish?: () => WaitBaselineSnapshot<PrBaseline>) => Object.fromEntries((["github_pr_merged", "check_new_result", "work_completed"] as const)
  .map((kind) => [kind, { kind, establishBaseline: async () => { if (!establish) throw new Error(`unused ${kind}`); return establish(); },
    observe: async () => { throw new Error(`unused ${kind}`); } }])) as unknown as WaitSourceAdapters; // test stub: only `kind` and the PR baseline are exercised
const outboxCount = (control: Database, waitId: string, kind: string) =>
  (control.query("SELECT COUNT(*) n FROM control_outbox WHERE entity_id=? AND kind=?").get(waitId, kind) as { n: number }).n;
const sessionStarted = (ledger: Database, at: number, writer = "writer-2", stableId = STABLE_ID) =>
  ledger.run("INSERT INTO journal(host,emitter_id,seq,at,stable_id,writer_id,kind) VALUES('local',?,?,?,?,?, 'session_started')", [writer, at, at, stableId, writer]);
const grow = (file: string) => appendFileSync(file, `${JSON.stringify({ type: "message", id: "resumed" })}\n`);

describe("B08 authorized resume (part 2): dispatch, maintenance, and races", () => {
  const NOW = T + 6000;
  /** Production layout: control and mailbox share the answers DB, so the effect observer is registered. */
  function launched() {
    const s = authorizedReady({ shared: true });
    const calls: string[][] = [];
    const executor: ResumeExecutor = async (_command, args) => { calls.push(args); return { ok: true }; };
    const deps = { control: s.control, mailbox: s.mailbox, ledger: s.ledger, actor: "maintenance", now: () => NOW, signal: new AbortController().signal,
      processAlive: probe([]), checkpointProbe: s.checkpointProbe, executor };
    return { ...s, calls, executor, deps };
  }
  const effectDeps = (s: ReturnType<typeof launched>, at: number) =>
    ({ control: s.control, mailbox: s.mailbox, ledger: s.ledger, now: () => at, signal: new AbortController().signal, checkpointProbe: s.checkpointProbe });

  test("effect succeeded only with a new session_started for the same runtime session AND growth of the granted file", async () => {
    const s = launched();
    const pinnedSize = readFileSync(s.file).byteLength;
    sessionStarted(s.ledger, T + 100, "writer-0"); // the original start, before dispatch: not new
    let wait = (await processWaitDisposition(s.deps, s.wait)).wait;
    expect(await processRecoveryEffect(effectDeps(s, NOW + 10_000), wait)).toMatchObject({ kind: "skipped", reason: "awaiting_evidence" });
    grow(s.file);
    expect(await processRecoveryEffect(effectDeps(s, NOW + 20_000), wait)).toMatchObject({ kind: "skipped", reason: "awaiting_evidence" });
    sessionStarted(s.ledger, NOW + 15_000);
    const outcome = await processRecoveryEffect(effectDeps(s, NOW + 30_000), wait);
    expect(outcome).toMatchObject({ kind: "effect_recorded", state: "succeeded" });
    wait = outcome.wait;
    expect(wait).toMatchObject({ disposition_state: "effect_succeeded", effect_observed_at: NOW + 30_000 });
    const effect = wait.disposition_detail?.effect as { evidence: Record<string, unknown> };
    expect(effect.evidence).toMatchObject({ dispatch_id: wait.dispatch_id, session: RUNTIME_SESSION, file: s.file, accepted_at: NOW,
      session_started: { writer_id: "writer-2", at: NOW + 15_000 }, byte_len_before: pinnedSize, byte_len_after: readFileSync(s.file).byteLength, last_entry_id: "resumed" });
    expect(readFileSync(s.file).byteLength).toBeGreaterThan(pinnedSize);
    // Receipt → mailbox observation → Attention projection, bound to the same dispatch.
    expect(getAttention(s.control, "item-1")).toMatchObject({ state: "resolved", effect_state: "succeeded",
      evidence: { effect_projection: { tool_call_id: `resume_checkpoint:${wait.dispatch_id}`, state: "succeeded" } } });
    expect(s.mailbox.query("SELECT outcome FROM decision_receipts WHERE approval_id='ap-1'").get()).toEqual({ outcome: "succeeded" });
    expect(outboxCount(s.control, wait.wait_id, "wait.effect_observed")).toBe(1);
    expect(listRecoveriesInFlight(s.control, 10)).toEqual([]);
    expect(await processRecoveryEffect(effectDeps(s, NOW + 40_000), wait)).toMatchObject({ kind: "skipped", reason: "not_in_flight" });
    expect(s.calls).toHaveLength(1);
  });

  test("no evidence within 120s → unknown: the Attention reopens for verification and nothing is retried", async () => {
    const s = launched();
    const wait = (await processWaitDisposition(s.deps, s.wait)).wait;
    sessionStarted(s.ledger, NOW + RECOVERY_EFFECT_WINDOW_MS + 1); // too late to count
    expect(await processRecoveryEffect(effectDeps(s, NOW + RECOVERY_EFFECT_WINDOW_MS - 1), wait)).toMatchObject({ kind: "skipped", reason: "awaiting_evidence" });
    const outcome = await processRecoveryEffect(effectDeps(s, NOW + RECOVERY_EFFECT_WINDOW_MS), wait);
    expect(outcome).toMatchObject({ kind: "effect_recorded", state: "unknown", wait: { disposition_state: "effect_unknown" } });
    expect((outcome.wait.disposition_detail?.effect as { evidence: { reason: string } }).evidence.reason)
      .toBe("no session_started in the window; the session file did not grow");
    expect(getAttention(s.control, "item-1")).toMatchObject({ state: "open", effect_state: "unknown" });
    expect(s.mailbox.query("SELECT outcome FROM decision_receipts WHERE approval_id='ap-1'").get()).toEqual({ outcome: "unknown" });
    // Late evidence cannot flip the decision; no path dispatches again.
    grow(s.file);
    expect(await processRecoveryEffect(effectDeps(s, NOW + 3 * RECOVERY_EFFECT_WINDOW_MS), outcome.wait)).toMatchObject({ kind: "skipped", reason: "not_in_flight" });
    expect(await processWaitDisposition(s.deps, outcome.wait)).toMatchObject({ kind: "skipped", reason: "not_pending" });
    expect(s.calls).toHaveLength(1);
  });

  test("a failed launch is unknown, never re-dispatched", async () => {
    const s = launched();
    const outcome = await processWaitDisposition({ ...s.deps, executor: async (_command, args) => { s.calls.push(args); return { ok: false, error: "cmux exited 1" }; } }, s.wait);
    expect(outcome).toMatchObject({ kind: "dispatch_recorded", dispatch: { state: "unknown", reason: "launch outcome unknown: cmux exited 1" }, wait: { disposition_state: "effect_unknown" } });
    expect(getAttention(s.control, "item-1")).toMatchObject({ state: "open", effect_state: "unknown" });
    expect(listRecoveriesInFlight(s.control, 10)).toEqual([]);
    expect(await processWaitDisposition(s.deps, outcome.wait)).toMatchObject({ kind: "skipped", reason: "not_pending" });
    expect(s.calls).toHaveLength(1);
  });

  test("an aborted launch never records a late success and its consumed grant is never re-dispatched", async () => {
    const s = launched();
    const aborted = new AbortController();
    const release = Promise.withResolvers<{ ok: boolean }>();
    const running = processWaitDisposition({ ...s.deps, signal: aborted.signal, executor: async (_command, args) => {
      s.calls.push(args);
      return release.promise;
    } }, s.wait);
    aborted.abort();
    const outcome = await Promise.race([running, Bun.sleep(200).then(() => null)]);
    release.resolve({ ok: true });
    await running;
    expect(outcome).toMatchObject({ kind: "skipped", reason: "aborted" });
    const claimed = getConditionWait(s.control, s.wait.wait_id)!;
    expect(claimed.disposition_state).toBe("dispatching");
    expect(await processWaitDisposition(s.deps, claimed)).toMatchObject({ kind: "skipped", reason: "not_pending" });
    expect(await processRecoveryEffect(effectDeps(s, NOW + RECOVERY_EFFECT_WINDOW_MS), claimed))
      .toMatchObject({ kind: "dispatch_settled", dispatch: { state: "unknown" }, wait: { disposition_state: "effect_unknown" } });
    expect(getAttention(s.control, "item-1")).toMatchObject({ state: "open", effect_state: "unknown" });
    expect(s.calls).toHaveLength(1);
  });

  test("maintenance honors its deadline while the resume executor remains unresolved", async () => {
    const s = launched();
    const release = Promise.withResolvers<{ ok: boolean }>();
    const started = performance.now();
    let now = NOW;
    const deps = { controlPath: s.mailboxPath, orchestratorPath: join(s.dir, "orchestrator.db"), ledgerPath: s.ledgerPath,
      mailboxPath: s.mailboxPath, adapters: unusedAdapters(), now: () => now,
      recovery: { processAlive: probe([]), checkpointProbe: s.checkpointProbe, executor: async (_command: string, args: string[]) => { s.calls.push(args); return release.promise; } } };
    const round = observeDueWaits(deps, { runBudgetMs: 80, itemTimeoutMs: 20 });
    const result = await Promise.race([round, Bun.sleep(250).then(() => null)]);
    release.resolve({ ok: true });
    await round;
    expect(result).not.toBeNull();
    expect(result?.timed_out).toBe(1);
    expect(performance.now() - started).toBeLessThan(200);
    expect(getConditionWait(s.control, s.wait.wait_id)?.disposition_state).toBe("dispatching");
    expect(s.calls).toHaveLength(1);
    now += RECOVERY_EFFECT_WINDOW_MS;
    await observeDueWaits(deps);
    expect(getConditionWait(s.control, s.wait.wait_id)?.disposition_state).toBe("effect_unknown");
    expect(getAttention(s.control, "item-1")).toMatchObject({ state: "open", effect_state: "unknown" });
    await observeDueWaits(deps);
    expect(s.calls).toHaveLength(1);
  });

  test("a claim interrupted before its outcome settles only after the window, as unknown once the approval was consumed", async () => {
    const s = launched();
    // A round that died inside the executor: claimed and consumed, launch outcome never recorded.
    const hung = processWaitDisposition({ ...s.deps, executor: async (_command, args) => { s.calls.push(args); return new Promise(() => {}); } }, s.wait);
    void hung;
    await Bun.sleep(5);
    const claimed = getConditionWait(s.control, s.wait.wait_id)!;
    expect(claimed.disposition_state).toBe("dispatching");
    expect(await processRecoveryEffect(effectDeps(s, NOW + 60_000), claimed)).toMatchObject({ kind: "skipped", reason: "awaiting_evidence" });
    const settled = await processRecoveryEffect(effectDeps(s, NOW + RECOVERY_EFFECT_WINDOW_MS), claimed);
    expect(settled).toMatchObject({ kind: "dispatch_settled", dispatch: { state: "unknown" }, wait: { disposition_state: "effect_unknown" } });
    expect(getAttention(s.control, "item-1")).toMatchObject({ effect_state: "unknown" });
    expect(s.calls).toHaveLength(1);
  });

  test("the frozen wrappers refuse an unclaimed wait, a past result deadline and an unlaunched dispatch without side effects", async () => {
    const s = launched();
    const disposition = revalidateReadyWait(s.control, s.mailbox, s.ledger, s.wait, { ...SERVER, now: NOW }, probe([]), s.checkpointProbe);
    if (disposition.kind !== "resume_checkpoint") throw new Error(`expected a verified grant, got ${disposition.kind}`);
    const deps = { ledger: s.ledger, control: s.control, executor: s.executor, processProbe: probe([]), checkpointProbe: s.checkpointProbe, now: () => NOW };
    expect(await dispatchAuthorizedRecovery({ wait: s.wait, disposition, result_deadline_at: NOW + RECOVERY_EFFECT_WINDOW_MS }, deps))
      .toEqual({ state: "rejected", reason: "the wait is not claimed for dispatch" });
    const claimed = { ...s.wait, disposition_state: "dispatching" as const, dispatch_id: "d-1", disposition_at: NOW };
    expect(await dispatchAuthorizedRecovery({ wait: claimed, disposition, result_deadline_at: NOW }, deps))
      .toEqual({ state: "rejected", reason: "the result deadline is not after dispatch", dispatch_id: "d-1" });
    expect(s.calls).toEqual([]);
    await expect(observeRecoveryEffect("d-unknown", new AbortController().signal, effectDeps(s, NOW))).rejects.toThrow(/dispatch not found/);
    expect(receipts(s.mailbox)).toBe(0);
  });

  test("maintenance rounds: round 1 dispatches once, later rounds only observe until the window decides", async () => {
    const s = launched();
    let now = NOW;
    const round = () => observeDueWaits({ controlPath: s.mailboxPath, orchestratorPath: join(s.dir, "orchestrator.db"), ledgerPath: s.ledgerPath, mailboxPath: s.mailboxPath,
      adapters: unusedAdapters(), now: () => now, recovery: { executor: s.executor, processAlive: probe([]), checkpointProbe: s.checkpointProbe } });
    await round();
    expect(getConditionWait(s.control, s.wait.wait_id)).toMatchObject({ disposition_state: "dispatched" });
    now = NOW + 60_000;
    await round();
    expect(getConditionWait(s.control, s.wait.wait_id)).toMatchObject({ disposition_state: "dispatched" });
    now = NOW + RECOVERY_EFFECT_WINDOW_MS + 1;
    await round();
    expect(getConditionWait(s.control, s.wait.wait_id)).toMatchObject({ disposition_state: "effect_unknown" });
    await round();
    expect(s.calls).toHaveLength(1);
  });

  test("MAJOR-1: a Web resume racing a wait dispatch launches the checkpoint exactly once, whichever starts first", async () => {
    for (const webFirst of [true, false]) {
      const s = launched();
      const web = () => resumeSession(s.ledger, STABLE_ID, { db: s.control, now: () => NOW }, s.executor, probe([]), s.checkpointProbe);
      const [first, second] = webFirst
        ? await Promise.all([web(), processWaitDisposition(s.deps, s.wait)])
        : await Promise.all([processWaitDisposition(s.deps, s.wait), web()]);
      expect(s.calls).toHaveLength(1);
      if (webFirst) {
        expect(first).toEqual({ resumed: true });
        // The wait claimed and consumed its grant, but the lease rejected the launch before the executor.
        expect(second).toMatchObject({ kind: "dispatch_recorded", dispatch: { state: "rejected", reason: expect.stringMatching(/^checkpoint re-probe failed: launch_in_flight/) } });
      } else {
        expect(first).toMatchObject({ kind: "dispatch_recorded", dispatch: { state: "accepted" } });
        expect(second).toEqual({ resumed: false, reason: "launch_in_flight" });
      }
    }
  });
});

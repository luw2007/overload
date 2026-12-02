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

describe("B08 authorized resume: frozen grant binding, single dispatch, bound effect", () => {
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

  test("grant creation pins the probed checkpoint scope and the owner's approval; createWait accepts exactly that binding", async () => {
    const s = stores({ shared: true });
    seedSession(s.ledger, { pid: PID, ended: true });
    const request = { work_id: s.work.work_id, item_id: s.item.item_id, condition: CONDITION, stable_id: STABLE_ID, attempt_id: "att-1",
      execution_owner: "maintenance", expires_at: T + 60 * MIN };
    const context = { actor: "owner", actor_source: "server" as const, now: T, processAlive: probe([]), checkpointProbe: s.checkpointProbe };
    expect(() => createResumeGrant(s.control, s.mailbox, s.ledger, request, { ...context, actor_source: "client" as never })).toThrow(/server-bound actor/);
    expect(() => createResumeGrant(s.control, s.mailbox, s.ledger, request, { ...context, processAlive: probe([PID]) })).toThrow(/checkpoint_unavailable: liveness_unknown/);

    const disposition = createResumeGrant(s.control, s.mailbox, s.ledger, request, context);
    const target = getTarget(s.mailbox, "orchestrator", "ap-1")!;
    const scope = (target.scope as { resume_grant: ResumeGrantScope }).resume_grant;
    const size = readFileSync(s.file).byteLength;
    expect(scope).toEqual({
      stable_id: STABLE_ID, runtime: "pi", session: RUNTIME_SESSION, cwd: "/repo", file: s.file, last_entry_id: "e1", byte_len: size,
      attention_revision: s.item.revision, expires_at: T + 60 * MIN, item_id: "item-1", execution_owner: "maintenance",
      condition: { kind: "github_pr_merged", source: { ...SOURCE } },
    });
    expect(target).toMatchObject({ effect: "resume_checkpoint", state: "active", stableId: STABLE_ID, workId: s.work.work_id, contractRevision: 1, attemptId: "att-1" });
    expect(disposition.authorization).toEqual({
      consumer_owner: "orchestrator", approval_id: "ap-1", target_version: target.targetVersion, approved_effect: "resume_checkpoint",
      work_revision: 1, attention_revision: s.item.revision, attempt_id: "att-1", checkpoint_reference: checkpointReference(scope),
      execution_owner: "maintenance", expires_at: T + 60 * MIN,
    });
    expect(s.mailbox.query("SELECT answer,actor FROM answers WHERE approval_id='ap-1'").get()).toEqual({ answer: "approve", actor: "owner" });
    expect(receipts(s.mailbox)).toBe(0);

    const create = (grant: CreateWaitInput["disposition"]) => createWait(s.control, { work_id: s.work.work_id, item_id: s.item.item_id, condition: CONDITION,
      deadline_at: T + DAY, disposition: grant }, { actor: "owner", adapters: unusedAdapters(() => baseline(T + 900)), mailbox: s.mailbox, now: () => T + 1000,
      signal: new AbortController().signal });
    // Any field that differs from the pinned scope is refused before a wait exists.
    await expect(create({ ...disposition, authorization: { ...disposition.authorization, checkpoint_reference: "checkpoint:other" } })).rejects.toThrow(/invalid authorization: the checkpoint reference/);
    await expect(create({ ...disposition, authorization: { ...disposition.authorization, execution_owner: "runner" } })).rejects.toThrow(/invalid authorization: the execution owner/);
    const wait = await create(disposition);
    expect(wait).toMatchObject({ disposition: "authorized_resume", resume_grant: disposition.authorization, state: "watching" });

    // A plain resume target (no pinned grant scope) never authorizes a wait.
    const other = stores({ shared: true });
    resumeTarget(other.mailbox, other.work.work_id);
    await expect(createWait(other.control, { work_id: other.work.work_id, item_id: other.item.item_id, condition: CONDITION, deadline_at: T + DAY,
      disposition: grant(other.item.revision) }, { actor: "owner", adapters: unusedAdapters(() => baseline(T + 900)), mailbox: other.mailbox,
      now: () => T + 1000, signal: new AbortController().signal })).rejects.toThrow(/invalid authorization: the approval does not pin a resume checkpoint/);
  });

  test("createResumeGrant refuses a session without an intact runtime checkpoint", () => {
    const s = stores({ shared: true });
    seedSession(s.ledger, { pid: PID, ended: true });
    rmSync(s.file);
    expect(() => createResumeGrant(s.control, s.mailbox, s.ledger, { work_id: s.work.work_id, item_id: s.item.item_id, condition: CONDITION,
      stable_id: STABLE_ID, attempt_id: "att-1", execution_owner: "maintenance", expires_at: T + 60 * MIN },
    { actor: "owner", actor_source: "server", now: T, processAlive: probe([]), checkpointProbe: s.checkpointProbe })).toThrow(/checkpoint_unavailable: no_session_file/);
    expect(getTarget(s.mailbox, "orchestrator", "ap-1")).toBeNull();
  });

  test("a verified grant dispatches once: claim, consume, re-probe, one background launch; accepted is only applying", async () => {
    const s = launched();
    expect(revalidateReadyWait(s.control, s.mailbox, s.ledger, s.wait, { ...SERVER, now: NOW }, probe([]), s.checkpointProbe)).toEqual({
      kind: "resume_checkpoint", stable_id: STABLE_ID, runtime: "pi", checkpoint_reference: s.disposition!.kind === "authorized_resume" ? s.disposition!.authorization.checkpoint_reference : "",
      approval_id: "ap-1", target_version: s.targetVersion,
    });
    const outcome = await processWaitDisposition(s.deps, s.wait);
    expect(outcome).toMatchObject({ kind: "dispatch_recorded", dispatch: { state: "accepted", accepted_at: NOW } });
    expect(s.calls).toEqual([["new-workspace", "--cwd", "/repo", "--command", `'pi' '--session' '${s.file}'`, "--focus", "false"]]);
    expect(outcome.wait).toMatchObject({ disposition_state: "dispatched", version: s.wait.version + 2 });
    expect(getAttention(s.control, "item-1")).toMatchObject({ state: "applying", effect_state: "applying" });
    expect(getTarget(s.mailbox, "orchestrator", "ap-1")?.state).toBe("consumed");
    expect(s.mailbox.query("SELECT answer,actor FROM decision_receipts WHERE approval_id='ap-1'").all()).toEqual([{ answer: "approve", actor: "owner" }]);
    expect(outboxKinds(s.control, s.wait.wait_id).filter((kind) => kind.startsWith("wait.disposition"))).toEqual(["wait.disposition_claimed", "wait.disposition_dispatched"]);
    expect(listRecoveriesInFlight(s.control, 10).map((wait) => wait.wait_id)).toEqual([s.wait.wait_id]);
  });

  test("stale checkpoint at dispatch: the re-probe differs from the grant, so the executor is never called", async () => {
    const s = launched();
    let probes = 0;
    const racing: CheckpointProbe = (input) => {
      // The session file changes between revalidation (probe 1) and the dispatch re-probe (probe 2).
      if (++probes === 2) grow(s.file);
      return s.checkpointProbe(input);
    };
    const outcome = await processWaitDisposition({ ...s.deps, checkpointProbe: racing }, s.wait);
    expect(probes).toBe(2);
    expect(outcome).toMatchObject({ kind: "dispatch_recorded", dispatch: { state: "rejected", reason: expect.stringMatching(/^checkpoint_invalid/) } });
    expect(s.calls).toEqual([]);
    expect(outcome.wait).toMatchObject({ disposition_state: "redecision_recorded" });
    expect(getAttention(s.control, "item-1")).toMatchObject({ state: "open" });
    // The consumed approval records that nothing was launched; it can never be consumed again.
    expect(s.mailbox.query("SELECT state,evidence FROM receipt_effect_observations").all()).toEqual([
      { state: "failed", evidence: expect.stringContaining('"executed":false') }]);
    expect(consumeDecision(s.mailbox, { consumerOwner: "orchestrator", approvalId: "ap-1", targetVersion: s.targetVersion, policyHash: "p", now: NOW,
      liveValid: () => true, policyValid: () => true })).toBeNull();
  });

  test("duplicate and replayed dispatch consume the grant once (in-process CAS)", async () => {
    const s = launched();
    // Both contenders pass revalidation on the same wait version; only one CAS claim and one mailbox consumption can win.
    const second = { control: new Database(s.mailboxPath), mailbox: openMailbox(s.mailboxPath) };
    second.control.exec("PRAGMA busy_timeout=5000");
    const settled = await Promise.allSettled([processWaitDisposition(s.deps, s.wait), processWaitDisposition({ ...s.deps, ...second }, s.wait)]);
    expect(settled.map((entry) => entry.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = settled.find((entry) => entry.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(ControlError);
    expect((lost.reason as ControlError).code).toBe("conflict");
    expect(s.calls).toHaveLength(1);
    expect(receipts(s.mailbox)).toBe(1);
    expect(outboxCount(s.control, s.wait.wait_id, "wait.disposition_claimed")).toBe(1);
    // Replays: the stale snapshot is refused, the current row is no longer pending, the approval is spent.
    await expect(processWaitDisposition(s.deps, s.wait)).rejects.toThrow(/stale wait version/);
    const current = getConditionWait(s.control, s.wait.wait_id)!;
    expect(await processWaitDisposition(s.deps, current)).toMatchObject({ kind: "skipped", reason: "not_pending" });
    expect(s.calls).toHaveLength(1);
    second.control.close(); second.mailbox.close();
  });

  test("one consumption under concurrency: two separate processes race the same ready wait", async () => {
    const s = launched();
    const callsFile = join(s.dir, "executor-calls.log");
    const modules = { store: join(import.meta.dir, "../control/store.ts"), mailbox: join(import.meta.dir, "../decision-bot/mailbox.ts"),
      checkpoint: join(import.meta.dir, "../shared/checkpoint.ts"), recovery: join(import.meta.dir, "recovery.ts") };
    const worker = `
      import { Database } from "bun:sqlite";
      import { appendFileSync, existsSync, writeFileSync } from "node:fs";
      const cfg = JSON.parse(process.env.RECOVERY_WORKER);
      const { getConditionWait } = await import(cfg.modules.store);
      const { openMailbox } = await import(cfg.modules.mailbox);
      const { probeCheckpoint } = await import(cfg.modules.checkpoint);
      const { processWaitDisposition } = await import(cfg.modules.recovery);
      const control = new Database(cfg.mailboxPath); control.exec("PRAGMA busy_timeout=5000");
      const mailbox = openMailbox(cfg.mailboxPath);
      const ledger = new Database(cfg.ledgerPath, { readonly: true });
      const wait = getConditionWait(control, cfg.waitId);
      writeFileSync(cfg.dir + "/ready-" + cfg.id, "");
      while (!existsSync(cfg.dir + "/go")) await Bun.sleep(1);
      try {
        const outcome = await processWaitDisposition({ control, mailbox, ledger, actor: "maintenance", now: () => cfg.now, signal: new AbortController().signal,
          processAlive: () => false, checkpointProbe: (input) => probeCheckpoint(input, { sessionRoots: cfg.roots }),
          executor: async (_command, args) => { appendFileSync(cfg.callsFile, JSON.stringify(args) + "\\n"); return { ok: true }; } }, wait);
        console.log(JSON.stringify({ kind: outcome.kind, dispatch: outcome.dispatch?.state ?? null }));
      } catch (error) { console.log(JSON.stringify({ error: error.code ?? "error", message: error.message })); }
    `;
    const spawn = (id: number) => Bun.spawn(["bun", "-e", worker], { stdout: "pipe", stderr: "pipe", env: { ...process.env, RECOVERY_WORKER: JSON.stringify({
      id, modules, dir: s.dir, mailboxPath: s.mailboxPath, ledgerPath: s.ledgerPath, waitId: s.wait.wait_id, now: NOW, roots: s.roots, callsFile }) } });
    const procs = [spawn(1), spawn(2)];
    const ready = async () => { while (!(await Bun.file(join(s.dir, "ready-1")).exists() && await Bun.file(join(s.dir, "ready-2")).exists())) await Bun.sleep(2); };
    await ready();
    writeFileSync(join(s.dir, "go"), "");
    await Promise.all(procs.map((proc) => proc.exited));
    const results = await Promise.all(procs.map(async (proc) => JSON.parse((await new Response(proc.stdout).text()).trim()) as Record<string, unknown>));
    expect(results.filter((result) => result.kind === "dispatch_recorded")).toEqual([{ kind: "dispatch_recorded", dispatch: "accepted" }]);
    expect(results.filter((result) => result.error === "conflict")).toHaveLength(1);
    expect(readFileSync(callsFile, "utf8").trim().split("\n")).toHaveLength(1);
    expect(receipts(s.mailbox)).toBe(1);
    expect(outboxCount(s.control, s.wait.wait_id, "wait.disposition_claimed")).toBe(1);
    expect(getConditionWait(s.control, s.wait.wait_id)).toMatchObject({ disposition_state: "dispatched" });
  });

});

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

function adapterHarness() {
  const dir = mkdtempSync(join(tmpdir(), "waits-recovery-adapter-")); dirs.push(dir);
  const path = join(dir, "answers.db");
  const db = openMailbox(path);
  const calls = { start: 0, connect: 0, answers: [] as Array<[string, string]>, submitted: [] as string[] };
  const handles = new Map<string, SessionHandle>();
  const runtime: AgentRuntime = {
    kind: "pi",
    capabilities: { restore: false, answer: true, steer: false },
    async start(request) {
      calls.start++;
      const handle: SessionHandle = {
        reference: { ...request, runtimeKind: "pi" },
        events: { async *[Symbol.asyncIterator]() { await Promise.withResolvers<void>().promise; } },
        async submit(turn) { calls.submitted.push(turn.turnId); return { state: "accepted", commandId: turn.turnId }; },
        async cancel(id) { return { state: "rejected", commandId: id }; },
        async answer(requestId, value) { calls.answers.push([requestId, value]); return { state: "accepted", commandId: requestId }; },
        async close() {},
      };
      handles.set(request.sessionId, handle);
      return handle;
    },
    async connect(reference) {
      calls.connect++;
      const handle = handles.get(reference.sessionId);
      if (!handle) throw new Error("not owned");
      return handle;
    },
  };
  const channel: ChannelAdapter = { kind: "test", instanceId: "channel-one", capabilities: { update: true, actions: true },
    async start() {}, async stop() {}, async send(message) { return { state: "sent", messageId: message.replaceMessageId ?? "message-1" }; } };
  const service = new AdapterService(db, { runtime, channels: [channel], cwd: dir, authorize: (identity) => (identity.userId === "owner" ? "operator" : null) });
  return { path, db, service, calls };
}

/** Drives a real adapter turn into a native blocked ask; control and mailbox are separate connections to the daemon's store file. */
async function blockedAdapterAsk(h: ReturnType<typeof adapterHarness>) {
  const control = new Database(h.path);
  const mailbox = openMailbox(h.path);
  await h.service.start();
  await h.service.accept({ kind: "message", eventId: "m1", identity: { instanceId: "channel-one", tenantId: "tenant", userId: "owner" },
    address: { instanceId: "channel-one", tenantId: "tenant", chatId: "chat" }, messageId: "m1", text: "do it", receivedAt: Date.now() });
  await h.service.tick();
  const conversation = h.db.query("SELECT id,session_reference FROM conversations").get() as { id: string; session_reference: string };
  const reference = JSON.parse(conversation.session_reference) as SessionReference;
  h.service.recordRuntimeEvent(conversation.id, { eventId: "blocked", sessionId: reference.sessionId, turnId: h.calls.submitted[0], kind: "blocked",
    requestId: "q", requestMethod: "confirm", options: ["yes", "no"], text: "Proceed?" });
  await h.service.tick();
  const itemId = `runtime:${reference.sessionId}:q`;
  const item = getAttention(control, itemId)!;
  const owner = getWork(control, item.work_id)!.contract!.decision_owner;
  return { control, mailbox, itemId, item, owner };
}

describe("B07 live blocked ask: existing answer consumer or jump, never a second process", () => {
  test("adapter-owned blocked ask is answerable only through mailbox → AdapterService → SessionHandle.answer", async () => {
    const h = adapterHarness();
    const { control, mailbox, itemId, item, owner } = await blockedAdapterAsk(h);
    try {
      const created = Date.now();
      const wait = makeReady(control, makeWait(control, item.work_id, itemId, owner, created), created + 1);
      expect(inspectWaitRecovery(control, mailbox, null, wait, { now: Date.now() })).toEqual({ state: "available", action: "answer_live_request" });

      const landed = await processWaitDisposition({ control, mailbox, ledger: null, actor: "maintenance", now: () => Date.now() + 2, signal: new AbortController().signal }, wait);
      expect(landed).toMatchObject({ kind: "redecision_recorded", disposition: { kind: "redecide" } });
      expect(getAttention(control, itemId)).toMatchObject({ state: "open", revision: item.revision + 1 });
      expect(h.calls.answers).toEqual([]);

      // The ownership lease is the durable proof of the live consumer; without it the ask is unknown, not answerable.
      mailbox.run("UPDATE runtime_ownership SET expires_at=0");
      expect(inspectWaitRecovery(control, mailbox, null, wait, { now: Date.now() })).toEqual({ state: "unknown", reason: "consumer_unavailable", jump_url: null });
      await h.service.tick();
      expect(inspectWaitRecovery(control, mailbox, null, wait, { now: Date.now() })).toEqual({ state: "available", action: "answer_live_request" });

      expect(writeHumanAnswer(mailbox, "extension", itemId, "yes", owner)).toMatchObject({ ok: true });
      await h.service.tick();
      expect(h.calls.answers).toEqual([["q", "yes"]]);
      expect({ start: h.calls.start, connect: h.calls.connect }).toEqual({ start: 1, connect: 0 });
      expect(inspectWaitRecovery(control, mailbox, null, wait, { now: Date.now() })).toEqual({ state: "unknown", reason: "request_not_pending", jump_url: null });
    } finally {
      await h.service.stop();
      control.close(); mailbox.close(); h.db.close();
    }
  });

  test("a pre-authorized answer_blocked_request over a live adapter ask is denied: native asks are human-only; no answer, receipt or process", async () => {
    const h = adapterHarness();
    const { control, mailbox, itemId, item, owner } = await blockedAdapterAsk(h);
    try {
      const target = getTarget(mailbox, "extension", itemId)!;
      const created = Date.now();
      const authorized = grant(item.revision, { consumer_owner: "extension", approval_id: itemId, target_version: target.targetVersion,
        approved_effect: "answer_blocked_request", work_revision: item.contract_revision, attempt_id: target.attemptId, expires_at: target.expiresAt });
      const wait = makeReady(control, makeWait(control, item.work_id, itemId, owner, created, authorized), created + 1);
      // AdapterService registers native asks with effect 'runtime-native-answer' and decision_mode 'human_only'.
      expect(target).toMatchObject({ effect: "runtime-native-answer", decisionMode: "human_only" });
      expect(revalidateReadyWait(control, mailbox, null, wait, { ...SERVER, now: created + 2 })).toEqual({ kind: "blocked", reason: "permission_denied" });
      const landed = await processWaitDisposition({ control, mailbox, ledger: null, actor: "maintenance", now: () => created + 2, signal: new AbortController().signal }, wait);
      expect(landed).toMatchObject({ kind: "redecision_recorded", disposition: { kind: "blocked", reason: "permission_denied" } });
      await h.service.tick();
      expect(h.calls.answers).toEqual([]);
      expect(receipts(mailbox)).toBe(0);
      expect({ start: h.calls.start, connect: h.calls.connect }).toEqual({ start: 1, connect: 0 });
      // The human can still answer the same live ask through the existing consumer.
      expect(inspectWaitRecovery(control, mailbox, null, wait, { now: Date.now() })).toEqual({ state: "available", action: "answer_live_request" });
    } finally {
      await h.service.stop();
      control.close(); mailbox.close(); h.db.close();
    }
  });

  test("ordinary ledger Q1 without an adapter consumer offers only the request jump", async () => {
    const s = stores({ consumer: "extension" });
    registerTarget(s.mailbox, { consumerOwner: "extension", approvalId: "ap-1", stableId: STABLE_ID, requestUid: "req-1", question: "ok?", options: ["approve", "deny"],
      effect: "gated_tool", scope: {}, evidence: {}, expiresAt: T + DAY });
    seedSession(s.ledger, { pid: PID, requestUid: "req-1" });
    const wait = makeReady(s.control, makeWait(s.control, s.work.work_id, s.item.item_id, "owner", T + 1000), T + 5000);
    expect(inspectWaitRecovery(s.control, s.mailbox, s.ledger, wait, { now: T + 6000, processAlive: probe([PID]) }))
      .toEqual({ state: "unknown", reason: "answer_consumer_unverified", jump_url: "/api/jump/req-1" });
    const outcome = await processWaitDisposition({ control: s.control, mailbox: s.mailbox, ledger: s.ledger, actor: "maintenance", now: () => T + 6000, signal: new AbortController().signal, processAlive: probe([PID]) }, wait);
    expect(outcome).toMatchObject({ kind: "redecision_recorded", disposition: { kind: "redecide" } });
    expect(receipts(s.mailbox)).toBe(0);
  });

  test("a live session that is not blocked on the request is shown with a session jump, never resumed", () => {
    const s = stores();
    resumeTarget(s.mailbox, s.work.work_id);
    seedSession(s.ledger, { pid: PID });
    const wait = makeWait(s.control, s.work.work_id, s.item.item_id, "owner", T + 1000);
    expect(inspectWaitRecovery(s.control, s.mailbox, s.ledger, wait, { now: T + 2000, processAlive: probe([PID]) }))
      .toEqual({ state: "unsupported", reason: "process_alive", jump_url: `/api/jump-session/${encodeURIComponent(STABLE_ID)}` });
  });
});

describe("B08/B09 recovery capability: a wait card never offers manual Resume; unsupported and unknown stay explicit", () => {
  const jump = `/api/jump-session/${encodeURIComponent(STABLE_ID)}`;
  const cases: Array<{ name: string; session?: Parameters<typeof seedSession>[1] | null; alive?: number[]; ledger?: null; approval?: false; noFile?: true; resumable?: true; expected: unknown }> = [
    { name: "B08: a resumable terminated local pi session resumes only through a grant pinned before the wait", session: { pid: PID, ended: true }, resumable: true,
      expected: { state: "unsupported", reason: "resume_requires_prior_grant", jump_url: jump } },
    { name: "checkpoint unknown: the recorded runtime session has no session file", session: { pid: PID, ended: true }, noFile: true,
      expected: { state: "unknown", reason: "no_session_file", jump_url: jump } },
    { name: "liveness unknown: dead pid without session_ended", session: { pid: PID }, expected: { state: "unknown", reason: "liveness_unknown", jump_url: jump } },
    { name: "liveness unknown: no incarnation recorded", session: {}, expected: { state: "unknown", reason: "liveness_unknown", jump_url: jump } },
    { name: "liveness unknown: pid still visible after session_ended", session: { pid: PID, ended: true }, alive: [PID],
      expected: { state: "unknown", reason: "liveness_unknown", jump_url: jump } },
    { name: "runtime unsupported", session: { runtime: "claude", pid: PID, ended: true }, expected: { state: "unsupported", reason: "runtime_unsupported", jump_url: jump } },
    { name: "remote session", session: { host: "devbox", pid: PID, ended: true }, expected: { state: "unsupported", reason: "remote_host_unsupported", jump_url: jump } },
    { name: "orchestrator-owned session", session: { origin: "orch:task:t1:a1", pid: PID, ended: true }, expected: { state: "unsupported", reason: "orchestrator_owned", jump_url: jump } },
    { name: "session missing from the ledger", session: null, expected: { state: "unknown", reason: "session_not_found", jump_url: null } },
    { name: "ledger unavailable", ledger: null, expected: { state: "unknown", reason: "ledger_unavailable", jump_url: null } },
    { name: "Attention has no session link", approval: false, expected: { state: "unsupported", reason: "no_session_link", jump_url: null } },
  ];
  for (const c of cases) {
    test(c.name, () => {
      const s = stores({ approval: c.approval });
      if (c.approval !== false) resumeTarget(s.mailbox, s.work.work_id);
      if (c.session !== null) seedSession(s.ledger, c.session ?? {});
      if (c.noFile) rmSync(s.file);
      const wait = makeWait(s.control, s.work.work_id, s.item.item_id, "owner", T + 1000, c.approval === false ? undefined : grant(s.item.revision));
      expect(inspectWaitRecovery(s.control, s.mailbox, c.ledger === null ? null : s.ledger, wait,
        { now: T + 2000, processAlive: probe(c.alive ?? []), checkpointProbe: s.checkpointProbe })).toEqual(c.expected as never);
    });
  }

  test("B09: generic Sessions Resume reads the same gate as wait recovery — same class and reason, executor never called", async () => {
    for (const c of cases.filter((row) => row.session && row.ledger !== null && row.approval !== false && !row.resumable)) {
      const s = stores();
      resumeTarget(s.mailbox, s.work.work_id);
      seedSession(s.ledger, c.session!);
      if (c.noFile) rmSync(s.file);
      const wait = makeWait(s.control, s.work.work_id, s.item.item_id, "owner", T + 1000, grant(s.item.revision));
      const processAlive = probe(c.alive ?? []);
      const recovery = inspectWaitRecovery(s.control, s.mailbox, s.ledger, wait, { now: T + 2000, processAlive, checkpointProbe: s.checkpointProbe });
      if (recovery.state === "available") throw new Error(`${c.name}: a wait card offered ${recovery.action}`);
      const calls: string[][] = [];
      expect(inspectResume(s.ledger, STABLE_ID, processAlive, s.checkpointProbe)).toEqual({ resumable: false, state: recovery.state, reason: recovery.reason } as never);
      expect(await resumeSession(s.ledger, STABLE_ID, { db: s.control, now: () => T + 2000 }, async (_command, args) => { calls.push(args); return { ok: true }; }, processAlive, s.checkpointProbe))
        .toEqual({ resumed: false, reason: recovery.reason });
      expect(calls).toEqual([]);
    }
  });
});


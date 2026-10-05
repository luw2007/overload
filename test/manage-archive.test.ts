import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { ensureControlSchema } from "../src/control/store";
import { createDiscoveredWork, bindExecution } from "../src/manage/store";
import { deriveCloseoutAndArchive } from "../src/manage/archive";
import { aliasWork } from "../src/manage/relations";
import { reduceJournal } from "../src/ingest/reducer";

const sid = "local:pi:x";
function event(ledger: Database, kind: string, at: number, writer = "wr", detail: unknown = {}): number {
  const seq = (ledger.query("SELECT coalesce(max(ingest_seq),0)+1 n FROM journal").get() as { n: number }).n;
  ledger.query("INSERT INTO journal(host,emitter_id,seq,at,stable_id,writer_id,kind,detail) VALUES('local',?,?,?,?,?,?,?)")
    .run(writer, seq, at, sid, writer, kind, JSON.stringify(detail));
  return seq;
}
function fixture(opts: { coverage?: string; state?: string; observed?: number; ledger?: boolean; drained?: boolean; terminal?: boolean } = {}) {
  const db = new Database(":memory:"); ensureControlSchema(db);
  const work = createDiscoveredWork(db, sid, "x", 1);
  const execution = bindExecution(db, { workId: work, stableId: sid, writerId: "wr", agent: "pi", cwd: null,
    coverage: opts.coverage ?? "ledger_full", state: "running", startedAt: 1, observedAt: opts.observed ?? 1, evidence: {} });
  let ledger: Database | null = null;
  if (opts.ledger !== false) {
    ledger = new Database(":memory:"); ledger.exec(readFileSync(new URL("../src/ingest/schema.sql", import.meta.url), "utf8"));
    ledger.query("INSERT INTO sessions(stable_id,host,runtime,session,origin,cwd,first_seen_at) VALUES (?,'local','pi','x','human','/tmp',1)").run(sid);
    ledger.query("INSERT INTO session_incarnations(stable_id,writer_id,liveness_domain,pid,started_at) VALUES (?,'wr','process',4242,1)").run(sid);
    event(ledger, "session_started", 1); event(ledger, "settled", opts.observed ?? 1);
    const state = opts.state ?? "done";
    if (opts.terminal ?? ["done", "failed", "ended", "completed"].includes(state)) event(ledger, "session_ended", opts.observed ?? 1);
    if (opts.drained) event(ledger, "emitter_drained", opts.observed ?? 1, "admin", { stable_id: sid, emitter_id: "wr" });
    reduceJournal(ledger);
    ledger.query("UPDATE current SET state=?,last_event_at=? WHERE stable_id=?").run(state, opts.observed ?? 1, sid);
  }
  return { db, ledger, work, execution };
}
type Fixture = ReturnType<typeof fixture>;
const derive = (f: Fixture, now: number, opts: Parameters<typeof deriveCloseoutAndArchive>[2] = {}) =>
  deriveCloseoutAndArchive(f.db, f.ledger, { now, archiveGraceMs: 10, drainGraceMs: 10, processAlive: () => false, ...opts });
const profile = (f: Fixture) => f.db.query("SELECT track_state FROM mgmt_work_profile WHERE work_id=?").get(f.work);

describe("management archive", () => {
  test("real reducer done state derives closeout then archives after grace without rewriting control state", () => {
    const f = fixture({ observed: 10 });
    expect(derive(f, 20)).toEqual({ ended: 1, archived: 0 });
    expect(f.db.query("SELECT exec_state,ended_at FROM mgmt_executions").get()).toEqual({ exec_state: "ended_ok", ended_at: 20 });
    expect(derive(f, 30)).toEqual({ ended: 0, archived: 1 });
    expect(profile(f)).toEqual({ track_state: "archived" });
    expect(f.db.query("SELECT state FROM control_works").get()).toEqual({ state: "candidate" });
  });

  test("old file activity without a ledger remains uncertain instead of being guessed successful", () => {
    const f = fixture({ ledger: false }); f.db.query("UPDATE mgmt_executions SET exec_state='unknown'").run();
    expect(derive(f, 100)).toEqual({ ended: 0, archived: 0 });
    expect(f.db.query("SELECT exec_state,closeout_evidence FROM mgmt_executions").get()).toEqual({ exec_state: "unknown", closeout_evidence: null });
    expect(profile(f)).toEqual({ track_state: "tracking" });
  });

  test("idle execution needs a drained writer and grace before deriving success", () => {
    const f = fixture({ state: "idle", observed: 10, drained: true });
    expect(derive(f, 19)).toEqual({ ended: 0, archived: 0 });
    expect(derive(f, 20)).toEqual({ ended: 1, archived: 0 });
    const evidence = JSON.parse((f.db.query("SELECT closeout_evidence FROM mgmt_executions").get() as any).closeout_evidence);
    expect(evidence).toMatchObject({ derived: true, verdict: "ended_ok", writer_proof: { kind: "emitter_drained" } });
    expect(derive(f, 30)).toEqual({ ended: 0, archived: 1 });
  });

  test.each(["idle", "working", "awaiting_human", "vanished"])("stale %s state with a dead pid alone does not prove success", state => {
    const f = fixture({ state }); expect(derive(f, 1_000_000)).toEqual({ ended: 0, archived: 0 });
  });

  test.each(["file_only", "ledger_stale", "gapped"])("%s coverage prevents closeout and archive", coverage => {
    const f = fixture({ coverage }); expect(derive(f, 100)).toEqual({ ended: 0, archived: 0 });
    f.db.query("UPDATE mgmt_executions SET exec_state='ended_ok',ended_at=1,closeout_evidence='{}'").run();
    expect(derive(f, 100)).toEqual({ ended: 0, archived: 0 });
  });

  test("missing current, incarnation or journal proof cannot close a quiet execution", () => {
    for (const table of ["current", "session_incarnations", "journal"]) {
      const f = fixture(); f.ledger!.query(`DELETE FROM ${table}`).run();
      expect(derive(f, 100)).toEqual({ ended: 0, archived: 0 });
    }
  });

  test("live process, pending ask, newer writer, outage and telemetry gap block closeout", () => {
    const mutations = [
      (f: Fixture) => f.ledger!.query("INSERT INTO requests(request_uid,stable_id,writer_id,state) VALUES('ask',?,'wr','pending')").run(sid),
      (f: Fixture) => f.ledger!.query("UPDATE current SET writer_id='new-writer'").run(),
      (f: Fixture) => f.ledger!.query("INSERT INTO incidents(source,opened_at) VALUES('pi',1)").run(),
      (f: Fixture) => f.ledger!.query("INSERT INTO coverage_gaps(stable_id,emitter_id,to_at,reason) VALUES(?,'wr',1,'telemetry_gap')").run(sid),
    ];
    for (const mutate of mutations) { const f = fixture(); mutate(f); expect(derive(f, 100)).toEqual({ ended: 0, archived: 0 }); }
    expect(derive(fixture(), 100, { processAlive: () => true })).toEqual({ ended: 0, archived: 0 });
  });

  test("a drain coverage record alone is not a telemetry failure, while failed settle remains failed", () => {
    const f = fixture({ state: "idle", drained: true });
    f.ledger!.query("INSERT INTO coverage_gaps(stable_id,emitter_id,to_at,reason) VALUES(?,'wr',1,'emitter_drained')").run(sid);
    f.ledger!.query("UPDATE journal SET detail='{\"error\":true}' WHERE kind='settled'").run();
    expect(derive(f, 20)).toEqual({ ended: 1, archived: 0 });
    expect(f.db.query("SELECT exec_state FROM mgmt_executions").get()).toEqual({ exec_state: "ended_failed" });
  });

  test("explicit failed terminal is retained as failed", () => {
    const f = fixture({ state: "failed" }); expect(derive(f, 20)).toEqual({ ended: 1, archived: 0 });
    expect(f.db.query("SELECT exec_state FROM mgmt_executions").get()).toEqual({ exec_state: "ended_failed" });
  });

  test("a later drain preserves the explicit terminal outcome", () => {
    const f = fixture({ drained: true });
    f.ledger!.query("UPDATE journal SET detail='{\"outcome\":\"failed\"}' WHERE kind='session_ended'").run();
    expect(derive(f, 20)).toEqual({ ended: 1, archived: 0 });
    expect(f.db.query("SELECT exec_state FROM mgmt_executions").get()).toEqual({ exec_state: "ended_failed" });
    expect(derive(f, 30)).toEqual({ ended: 0, archived: 1 });
  });

  test("open management attention blocks archive", () => {
    const f = fixture(); f.db.query(`INSERT INTO control_attention(item_id,work_id,revision,state,effect_state,urgency,conclusion,trigger,impact,options,owner,contract_revision,decision_mode,evidence,created_at,updated_at)
      VALUES('mgmt:block',?,1,'open','not_started','inbox','c','t','i','[]','owner',0,'human_only','{}',1,1)`).run(f.work);
    expect(derive(f, 20)).toEqual({ ended: 1, archived: 0 }); expect(derive(f, 30)).toEqual({ ended: 0, archived: 0 });
    expect(profile(f)).toEqual({ track_state: "tracking" });
  });

  test.each(["pending", "pushed"])("%s submission retains work until its result is known", state => {
    const f = fixture(); derive(f, 20);
    f.db.query("INSERT INTO mgmt_manifests(manifest_id,work_id,verification,built_by,built_at) VALUES('manifest',?,'[]','owner',1)").run(f.work);
    f.db.query("INSERT INTO mgmt_acceptances(acceptance_id,work_id,manifest_id,verdict,actor,evidence) VALUES('accept',?,'manifest','accepted','owner','{}')").run(f.work);
    f.db.query("INSERT INTO mgmt_submissions(submission_id,acceptance_id,manifest_id,target_kind,target,state,steps,submitted_manifest_digest) VALUES('submit','accept','manifest','pr','repo',?,'[]','manifest')").run(state);
    expect(derive(f, 30)).toEqual({ ended: 0, archived: 0 }); expect(profile(f)).toEqual({ track_state: "tracking" });
    f.db.query("UPDATE mgmt_submissions SET state='pr_created'").run(); expect(derive(f, 40)).toEqual({ ended: 0, archived: 1 });
  });

  test("missing ended_at cannot bypass archive grace and coordinator closeout stays owned", () => {
    const f = fixture(); derive(f, 20); f.db.query("UPDATE mgmt_executions SET ended_at=NULL").run();
    expect(derive(f, 100)).toEqual({ ended: 0, archived: 0 });
    f.db.query("UPDATE mgmt_executions SET ended_at=20").run();
    f.db.query("UPDATE mgmt_work_profile SET closeout_owner='coordinator'").run();
    expect(derive(f, 100)).toEqual({ ended: 0, archived: 0 }); expect(profile(f)).toEqual({ track_state: "tracking" });
  });

  test("new ledger activity revokes the proof and reopens the original archived work", () => {
    const f = fixture({ state: "idle", drained: true }); derive(f, 20); derive(f, 30);
    const seq = event(f.ledger!, "working", 40); f.ledger!.query("UPDATE current SET state='working',last_event_at=40,last_ingest_seq=?").run(seq);
    expect(derive(f, 40)).toEqual({ ended: 0, archived: 0 }); expect(profile(f)).toEqual({ track_state: "tracking" });
    const execution = f.db.query("SELECT exec_state,ended_at,closeout_evidence FROM mgmt_executions").get() as any;
    expect(execution).toMatchObject({ exec_state: "running", ended_at: null });
    expect(JSON.parse(execution.closeout_evidence)).toMatchObject({ verdict: "ended_ok", revoked_at: 40, writer_proof: { kind: "emitter_drained" } });
    expect(derive(f, 100)).toEqual({ ended: 0, archived: 0 });
  });

  test("canonical archive considers live executions in aliased work", () => {
    const f = fixture(); derive(f, 20);
    const alias = createDiscoveredWork(f.db, "local:pi:alias", "alias", 1);
    bindExecution(f.db, { workId: alias, stableId: "local:pi:alias", writerId: "other", agent: "pi", cwd: null, coverage: "file_only", state: "running", startedAt: 1, observedAt: 1, evidence: {} });
    aliasWork(f.db, alias, f.work, { actor: "owner", reason: "same task", now: 21 });
    expect(derive(f, 100)).toEqual({ ended: 0, archived: 0 }); expect(profile(f)).toEqual({ track_state: "tracking" });
  });

  test("successive writers can both close without borrowing the latest writer's failure", () => {
    const f = fixture(); derive(f, 20);
    const newer = bindExecution(f.db, { workId: f.work, stableId: sid, writerId: "new", agent: "pi", cwd: null,
      coverage: "ledger_full", state: "running", startedAt: 21, observedAt: 21, evidence: {} });
    f.ledger!.query("INSERT INTO session_incarnations(stable_id,writer_id,liveness_domain,pid,started_at) VALUES (?,'new','process',4243,21)").run(sid);
    event(f.ledger!, "session_started", 21, "new");
    f.ledger!.query("UPDATE current SET writer_id='new',state='working',last_event_at=21").run();
    expect(derive(f, 30)).toEqual({ ended: 0, archived: 0 });
    const seq = event(f.ledger!, "session_ended", 35, "new", { outcome: "failed" });
    f.ledger!.query("UPDATE current SET state='failed',last_event_at=35,last_ingest_seq=?").run(seq);
    expect(derive(f, 40)).toEqual({ ended: 1, archived: 0 });
    expect(f.db.query("SELECT exec_state FROM mgmt_executions WHERE execution_id=?").get(f.execution)).toEqual({ exec_state: "ended_ok" });
    expect(f.db.query("SELECT exec_state FROM mgmt_executions WHERE execution_id=?").get(newer)).toEqual({ exec_state: "ended_failed" });
    expect(derive(f, 50)).toEqual({ ended: 0, archived: 1 });
  });

  test.each([
    ["external:ask", "open", "not_started"], ["native:approval", "applying", "applying"],
    ["external:unknown", "resolved", "unknown"], ["external:failed", "resolved", "failed"],
    ["external:unverified", "resolved", "succeeded"],
  ])("unsettled attention %s retains work regardless of its namespace", (item, state, effect) => {
    const f = fixture(); derive(f, 20);
    f.db.query(`INSERT INTO control_attention(item_id,work_id,revision,state,effect_state,urgency,conclusion,trigger,impact,options,owner,contract_revision,decision_mode,evidence,created_at,updated_at)
      VALUES(?,?,1,?,?,'inbox','c','t','i','[]','owner',0,'human_only','{}',1,1)`).run(item, f.work, state, effect);
    expect(derive(f, 30)).toEqual({ ended: 0, archived: 0 }); expect(profile(f)).toEqual({ track_state: "tracking" });
  });

  test("an active native approval attached only by stable_id retains work", () => {
    const f = fixture(); derive(f, 20);
    f.db.exec("CREATE TABLE approval_targets(approval_id TEXT,stable_id TEXT,state TEXT)");
    f.db.query("INSERT INTO approval_targets VALUES('native',?,'active')").run(sid);
    expect(derive(f, 30)).toEqual({ ended: 0, archived: 0 });
    f.db.query("UPDATE approval_targets SET state='consumed'").run();
    expect(derive(f, 40)).toEqual({ ended: 0, archived: 1 });
  });
});

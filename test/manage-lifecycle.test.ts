import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { scanOnce, type ManageConfig } from "../src/manage/manage";
import { reduceJournal } from "../src/ingest/reducer";
import type { SourceFs } from "../src/manage/source";
import { createDiscoveredWork } from "../src/manage/store";

const sid = "local:pi:session", sourcePath = "/home/test/.pi/agent/sessions/session.jsonl";
const line = (value: unknown) => JSON.stringify(value) + "\n";
const cfg: ManageConfig = {
  enabled: true, agents: ["pi"], hosts: [{ host: "local", kind: "local" }], lookback_ms: 1_000_000, follow_new: true,
  snapshot: { file_max_bytes: 10_000, work_max_bytes: 100_000, retain_ms: 100 }, archive_grace_ms: 10, freshness_ms: 100,
  snapshot_root: "/tmp/overload-lifecycle-test", home_root: "/home/test",
};
function fixture() {
  const db = new Database(":memory:"), ledger = new Database(":memory:");
  ledger.exec(readFileSync(new URL("../src/ingest/schema.sql", import.meta.url), "utf8"));
  ledger.query("INSERT INTO sessions(stable_id,host,runtime,session,origin,cwd,first_seen_at) VALUES(?,'local','pi','session','human','/repo',1)").run(sid);
  ledger.query("INSERT INTO session_incarnations(stable_id,writer_id,liveness_domain,pid,started_at) VALUES (?,'first','process',2000000000,1)").run(sid);
  const files = { [sourcePath]: line({ type: "session", id: "session", cwd: "/repo", timestamp: 1 })
    + line({ type: "message", timestamp: 2, message: { role: "user", content: "do the work" } }) };
  const enc = new TextEncoder(); let generation = "file";
  const source: SourceFs = {
    host: cfg.hosts[0]!, listFiles: async () => [{ path: sourcePath, mtimeMs: 10, size: enc.encode(files[sourcePath]).length }],
    readRange: async (_path, from, max) => { const bytes = enc.encode(files[sourcePath]); return { bytes: bytes.slice(from, from + max), nextByte: Math.min(bytes.length, from + max), eof: from + max >= bytes.length, generation }; },
    readFile: async () => null, exec: async () => ({ code: 1, stdout: "", stderr: "not a git repository" }),
  };
  const event = (kind: string, at: number, writer = "first") => {
    const seq = (ledger.query("SELECT coalesce(max(ingest_seq),0)+1 n FROM journal").get() as { n: number }).n;
    ledger.query("INSERT INTO journal(host,emitter_id,seq,at,stable_id,writer_id,kind,detail) VALUES('local',?,?,?,?,?,?,'{}')")
      .run(writer, seq, at, sid, writer, kind);
    reduceJournal(ledger);
  };
  event("session_started", 1);
  const scan = (now: number) => scanOnce(db, ledger, cfg, { now, fsFor: () => source });
  return { db, ledger, files, event, scan, source, replaceGeneration: () => { generation = "replacement"; } };
}

describe("management execution lifecycle", () => {
  test("first discovery of an ended session records validated proof and enforces archive grace", async () => {
    const f = fixture(); f.event("session_ended", 10);
    expect((await f.scan(20)).archived).toBe(0);
    const execution = f.db.query("SELECT exec_state,ended_at,closeout_evidence FROM mgmt_executions").get() as any;
    expect(execution).toMatchObject({ exec_state: "ended_ok", ended_at: 20 });
    expect(JSON.parse(execution.closeout_evidence)).toMatchObject({ writer_proof: { kind: "session_ended" } });
    expect((await f.scan(30)).archived).toBe(1);
  });

  test("new source input reopens its archived work and cannot reuse an old ledger end", async () => {
    const f = fixture(); f.event("session_ended", 10); await f.scan(20); await f.scan(30);
    f.files[sourcePath] += line({ type: "message", timestamp: 40, message: { role: "user", content: "continue with this correction" } });
    expect((await f.scan(40)).archived).toBe(0);
    expect(f.db.query("SELECT track_state,archived_at,archive_reason FROM mgmt_work_profile").get())
      .toEqual({ track_state: "tracking", archived_at: null, archive_reason: "reopened:source_activity" });
    const execution = f.db.query("SELECT exec_state,ended_at,closeout_evidence FROM mgmt_executions").get() as any;
    expect(execution).toMatchObject({ exec_state: "running", ended_at: null });
    expect(JSON.parse(execution.closeout_evidence)).toMatchObject({ revoked_at: 40, writer_proof: { kind: "session_ended" } });
    expect(f.db.query("SELECT count(*) n FROM mgmt_inputs").get()).toEqual({ n: 2 });
    expect((await f.scan(100)).archived).toBe(0);
  });

  test("a resumed writer gets a distinct execution within the same original work", async () => {
    const f = fixture(); f.event("session_ended", 10); await f.scan(20); await f.scan(30);
    f.ledger.query("INSERT INTO session_incarnations(stable_id,writer_id,liveness_domain,pid,started_at) VALUES (?,'second','process',2000000001,40)").run(sid);
    f.event("session_started", 40, "second"); f.event("working", 41, "second");
    f.files[sourcePath] += line({ type: "message", timestamp: 41, message: { role: "user", content: "resume the same task" } });
    const report = await f.scan(42);
    expect(report).toMatchObject({ discovered: 0, executions: 1, archived: 0 });
    expect(f.db.query("SELECT writer_id,exec_state FROM mgmt_executions ORDER BY writer_id").all())
      .toEqual([{ writer_id: "first", exec_state: "ended_ok" }, { writer_id: "second", exec_state: "running" }]);
    expect(f.db.query("SELECT count(DISTINCT work_id) n FROM mgmt_executions").get()).toEqual({ n: 1 });
    expect(f.db.query("SELECT track_state FROM mgmt_work_profile").get()).toEqual({ track_state: "tracking" });
    f.event("session_ended", 50, "second"); expect((await f.scan(51)).archived).toBe(0);
    expect((await f.scan(61)).archived).toBe(1);
  });

  test("source replacement reopens only when it discovers new input", async () => {
    const f = fixture(); f.event("session_ended", 10); await f.scan(20); await f.scan(30);
    f.replaceGeneration(); await f.scan(40);
    expect(f.db.query("SELECT track_state FROM mgmt_work_profile").get()).toEqual({ track_state: "archived" });
    f.files[sourcePath] = line({ type: "session", id: "session", cwd: "/repo", timestamp: 1 })
      + line({ type: "message", timestamp: 50, message: { role: "user", content: "new" } });
    expect((await f.scan(50)).archived).toBe(0);
    expect(f.db.query("SELECT track_state FROM mgmt_work_profile").get()).toEqual({ track_state: "tracking" });
    expect(f.db.query("SELECT exec_state FROM mgmt_executions").get()).toEqual({ exec_state: "running" });
  });

  test("another work's version arriving during filesystem collection cannot reopen an ended execution", async () => {
    const f = fixture(); f.event("session_ended", 10); await f.scan(20); await f.scan(30);
    const work = (f.db.query("SELECT work_id FROM mgmt_executions WHERE stable_id=?").get(sid) as { work_id: string }).work_id;
    const other = createDiscoveredWork(f.db, "local:pi:other", "other work", 35);
    f.replaceGeneration();
    f.source.exec = async () => {
      await Promise.resolve();
      f.db.query("INSERT INTO mgmt_artifacts(artifact_id,work_id,kind,canonical_key,display_path,created_at) VALUES('other-artifact',?,'file','/other/out.txt','/other/out.txt',40)").run(other);
      f.db.query(`INSERT INTO mgmt_artifact_versions(version_id,artifact_id,content_kind,content_sha256,snapshot_state,producer,observed_at)
        VALUES('other-version','other-artifact','content','sha','reference_only','unknown',40)`).run();
      return { code: 1, stdout: "", stderr: "not a git repository" };
    };
    expect((await f.scan(40)).archived).toBe(0);
    expect(f.db.query("SELECT track_state,archive_reason FROM mgmt_work_profile WHERE work_id=?").get(work))
      .toEqual({ track_state: "archived", archive_reason: "all_executions_ended" });
    expect(f.db.query("SELECT exec_state,ended_at FROM mgmt_executions WHERE stable_id=?").get(sid))
      .toEqual({ exec_state: "ended_ok", ended_at: 20 });
    expect(f.db.query("SELECT count(*) n FROM mgmt_artifact_versions").get()).toEqual({ n: 1 });
  });
});

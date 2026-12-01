import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { initializeLedger } from "../ingest/ingest";
import { ackRequest, queryHealth, queryHung, queryJumpTarget, querySession, querySessions, queryQ1, requestSession, queryArchive, queryZombie, sessionCutoff, SESSION_WINDOW_MS } from "./queries";

const NOW = 1_755_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function sessionFixture(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE sessions(stable_id TEXT PRIMARY KEY, origin TEXT, runtime TEXT, created_at INTEGER, cwd TEXT, branch TEXT, first_seen_at INTEGER)");
  db.run("CREATE TABLE current(stable_id TEXT PRIMARY KEY, state TEXT, queue TEXT, q5_reason TEXT, last_event_at INTEGER, last_heartbeat_at INTEGER, last_progress_at INTEGER)");
  db.run("CREATE TABLE session_hosts(stable_id TEXT, app TEXT, session_id TEXT, tty TEXT)");
  db.run("CREATE TABLE attachments(stable_id TEXT, binding TEXT, observed_at INTEGER, valid INTEGER)");
  db.run("CREATE TABLE session_incarnations(stable_id TEXT, writer_id TEXT, liveness_domain TEXT, pid INTEGER, proc_boot_id TEXT, started_at INTEGER, last_seen_at INTEGER)");
  db.run("CREATE TABLE requests(stable_id TEXT, request_uid TEXT, kind TEXT, created_at INTEGER, resolved_at INTEGER, detail TEXT, state TEXT)");
  db.run("CREATE TABLE journal(ingest_seq INTEGER PRIMARY KEY, stable_id TEXT, at INTEGER, emitter_id TEXT, writer_id TEXT, kind TEXT, detail TEXT)");
  db.run("CREATE VIEW journal_all AS SELECT * FROM journal");
  return db;
}

describe("ackRequest", () => {
  test("uses a distinct acked terminal without rewriting source cancellation", () => {
    const db = sessionFixture();
    db.run("INSERT INTO requests(request_uid, state) VALUES ('local-ack', 'pending'), ('source-cancel', 'cancelled')");

    expect(ackRequest(db, "local-ack").changes).toBe(1);
    expect(db.query("SELECT request_uid, state FROM requests ORDER BY request_uid").all()).toEqual([
      { request_uid: "local-ack", state: "acked" },
      { request_uid: "source-cancel", state: "cancelled" },
    ]);
  });
});

describe("queryJumpTarget", () => {
  test("preserves a host terminal that has only a tty binding", () => {
    const db = sessionFixture();
    db.run("ALTER TABLE sessions ADD COLUMN host TEXT");
    db.run("ALTER TABLE attachments ADD COLUMN platform TEXT");
    db.run("INSERT INTO sessions(stable_id, host) VALUES ('tty-only', 'local')");
    db.run("INSERT INTO session_hosts(stable_id, app, session_id, tty) VALUES ('tty-only', 'Ghostty', NULL, '/dev/ttys007')");

    expect(queryJumpTarget(db, "tty-only")).toEqual({
      host: "local", source: "host", platform: "ghostty", binding: "/dev/ttys007", tty: "/dev/ttys007", host_probe_error: null,
    });
    db.run("INSERT INTO requests(request_uid, stable_id, kind, created_at, state) VALUES ('tty-request', 'tty-only', 'ask', ?, 'pending')", [NOW]);
    db.run("INSERT INTO current VALUES ('tty-only', 'working', 'q5', 'turn_hung', ?, ?, ?)", [NOW, NOW, NOW]);
    expect(queryQ1(db)[0]).toMatchObject({ binding: "/dev/ttys007", platform: "ghostty" });
    expect(querySession(db, "tty-only")?.session).toMatchObject({ binding: "/dev/ttys007", app: "Ghostty" });
    expect(queryHung(db, NOW)[0]).toMatchObject({ binding: "/dev/ttys007" });
  });

  test("surfaces only the latest session-start probe failure when no binding exists", () => {
    const db = sessionFixture();
    db.run("ALTER TABLE sessions ADD COLUMN host TEXT");
    db.run("ALTER TABLE attachments ADD COLUMN platform TEXT");
    db.run("INSERT INTO sessions(stable_id) VALUES ('failed'), ('no-host')");
    db.run(`INSERT INTO journal(ingest_seq, stable_id, kind, detail) VALUES
      (1, 'failed', 'session_started', '{"host_probe_error":"ps_failed"}'),
      (2, 'failed', 'session_started', '{"host_probe_error":"ps_timeout"}'),
      (3, 'no-host', 'session_started', '{}')`);

    expect(queryJumpTarget(db, "failed")?.host_probe_error).toBe("ps_timeout");
    expect(queryJumpTarget(db, "no-host")?.host_probe_error).toBeNull();
  });

  test("leaves an existing binding unaffected", () => {
    const db = sessionFixture();
    db.run("ALTER TABLE sessions ADD COLUMN host TEXT");
    db.run("ALTER TABLE attachments ADD COLUMN platform TEXT");
    db.run("INSERT INTO sessions(stable_id, origin) VALUES ('bound', 'pi')");
    db.run("INSERT INTO session_hosts(stable_id, app, session_id) VALUES ('bound', 'cmux', 'surface-1')");
    db.run(`INSERT INTO journal(ingest_seq, stable_id, kind, detail) VALUES
      (1, 'bound', 'session_started', '{"host_probe_error":"ps_failed"}')`);

    expect(queryJumpTarget(db, "bound")).toEqual({
      host: null,
      source: "host",
      platform: "cmux",
      binding: "surface-1",
      tty: null,
      host_probe_error: null,
    });
  });
});

describe("querySession", () => {
  test("merges addressed events with recon findings that point at the session", () => {
    const db = sessionFixture();
    const target = "local:omp:session-a";
    db.run("INSERT INTO sessions VALUES (?, 'local', 'omp', ?, '/tmp', 'main', ?)", [target, NOW, NOW]);
    db.run("INSERT INTO session_hosts(stable_id, app, session_id) VALUES (?, 'cmux', 'surface-7')", [target]);
    db.run("INSERT INTO journal VALUES (2, ?, ?, 'omp', 'writer', 'heartbeat', '{}')", [target, NOW + 1]);
    db.run("INSERT INTO journal VALUES (3, 'local:overload:session-a', ?, 'recon', 'recon', 'turn_hung', ?)",
      [NOW + 2, JSON.stringify({ stable_id: target, reason: "no progress" })]);
    // This row matches both predicates and must still appear only once.
    db.run("INSERT INTO journal VALUES (4, ?, ?, 'recon', 'recon', 'dead_connection', ?)",
      [target, NOW + 3, JSON.stringify({ stable_id: target })]);
    db.run("INSERT INTO journal VALUES (5, 'local:overload:other', ?, 'recon', 'recon', 'turn_hung', ?)",
      [NOW + 4, JSON.stringify({ stable_id: "local:omp:other" })]);
    db.run("INSERT INTO journal VALUES (6, ?, ?, 'omp', 'writer', 'model_output', '{}')", [target, NOW + 5]);
    db.run("INSERT INTO journal VALUES (7, ?, ?, 'omp', 'writer', 'heartbeat', '{}')", [target, NOW + 6]);

    const detail = querySession(db, target, 3);

    expect(detail?.session.app).toBe("cmux");
    expect(detail?.events.map((event) => event.ingest_seq)).toEqual([6, 4, 3]);
    expect(detail?.events[2]).toMatchObject({
      kind: "turn_hung",
      detail: { stable_id: target, reason: "no progress" },
    });
  });
  test("exposes latest settled handoff fields", () => {
    const db = sessionFixture();
    const target = "local:pi:handoff";
    db.run("INSERT INTO sessions VALUES (?, 'local', 'pi', ?, '/repo', 'main', ?)", [target, NOW, NOW]);
    db.run("INSERT INTO current VALUES (?, 'idle', 'q5', 'handoff_blocked', ?, ?, ?)", [target, NOW + 2, NOW + 2, NOW + 2]);
    db.run("INSERT INTO journal VALUES (1, ?, ?, 'pi', 'writer', 'settled', ?)", [target, NOW + 1, JSON.stringify({ handoff: { path: "/repo/HANDOFF.md", status: "blocked", uncertainties: 2, next_owner: "ops", task: "finish" } })]);
    expect(querySession(db, target)?.session.handoff).toEqual({ path: "/repo/HANDOFF.md", status: "blocked", uncertainties: 2, next_owner: "ops", task: "finish" });
  });
});

describe("queryHealth", () => {
  test("counts only recent gaps while keeping old open incidents", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE incidents(source TEXT, opened_at INTEGER, closed_at INTEGER, detail TEXT)");
    db.run("CREATE TABLE coverage_gaps(stable_id TEXT, emitter_id TEXT, from_at INTEGER)");
    db.run("CREATE TABLE journal(at INTEGER, kind TEXT, detail TEXT)");
    db.run("CREATE VIEW journal_all AS SELECT * FROM journal");
    const now = Date.now();
    const recent = now - HOUR;
    const stale = now - 25 * HOUR;

    db.run("INSERT INTO incidents VALUES ('recon', ?, NULL, '{}')", [stale]);
    db.run("INSERT INTO coverage_gaps VALUES ('recent-session', 'emitter', ?)", [recent]);
    db.run("INSERT INTO coverage_gaps VALUES ('stale-session', 'emitter', ?)", [stale]);
    db.run("INSERT INTO journal VALUES (?, 'telemetry_gap', ?)", [recent, JSON.stringify({ native_id: "recent-terminal" })]);
    db.run("INSERT INTO journal VALUES (?, 'telemetry_gap', ?)", [stale, JSON.stringify({ native_id: "stale-terminal" })]);

    expect(queryHealth(db)).toMatchObject({
      open_incidents: [{ source: "recon", opened_at: stale }],
      coverage_gaps: 1,
      telemetry_gaps: 1,
    });
  });
});

describe("queryHung", () => {
  function hungFixture(): Database {
    const db = new Database(":memory:");
    db.run("CREATE TABLE current(stable_id TEXT PRIMARY KEY, state TEXT, queue TEXT, q5_reason TEXT, last_event_at INTEGER, last_progress_at INTEGER)");
    db.run("CREATE TABLE sessions(stable_id TEXT PRIMARY KEY, host TEXT)");
    db.run("CREATE TABLE journal(ingest_seq INTEGER PRIMARY KEY, stable_id TEXT, kind TEXT, detail TEXT)");
    db.run("CREATE VIEW journal_all AS SELECT * FROM journal");
    db.run("CREATE TABLE session_hosts(stable_id TEXT, app TEXT, session_id TEXT, tty TEXT)");
    db.run("CREATE TABLE attachments(stable_id TEXT, platform TEXT, binding TEXT, observed_at INTEGER, valid INTEGER)");
    return db;
  }

  test("tiered finding lookup seeks by kind instead of indexing the entire retained journal", () => {
    const db = new Database(":memory:");
    initializeLedger(db);
    db.run("INSERT INTO sessions(stable_id,host) VALUES ('stuck','local')");
    db.run("INSERT INTO current(stable_id,state,queue,q5_reason,last_event_at,last_progress_at) VALUES ('stuck','working','q5','turn_hung',?,?)", [NOW, NOW - HOUR]);
    for (const [table, ingestSeq, kind, detail] of [
      ["journal_30d", 1, "turn_hung", { stable_id: "stuck", evidence: "old" }],
      ["journal_7d", 2, "turn_hung", { stable_id: "stuck", evidence: "latest" }],
      ["journal", 3, "dead_connection", { stable_id: "stuck", evidence: "wrong reason" }],
      ["journal", 4, "turn_hung", { stable_id: "other", evidence: "wrong session" }],
      ["journal", 5, "tool_activity", { stable_id: "stuck", evidence: "noise" }],
    ] as const) {
      db.run(`INSERT INTO ${table}(ingest_seq,host,emitter_id,seq,at,stable_id,writer_id,kind,detail)
        VALUES (?,'local','recon',?,?,'local:overload:admin','recon',?,?)`, [ingestSeq, ingestSeq, NOW, kind, JSON.stringify(detail)]);
    }
    const query = spyOn(db, "query");
    try {
      expect(queryHung(db, NOW)[0]?.detail).toEqual({ stable_id: "stuck", evidence: "latest" });
      const sql = query.mock.calls[0]![0];
      query.mockRestore();
      const plan = db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>;
      for (const tier of ["journal", "journal_7d", "journal_30d"]) {
        expect(plan.some((step) => step.detail.startsWith(`SEARCH ${tier} USING INDEX ${tier}_kind_ingest_seq`))).toBe(true);
        expect(plan.some((step) => new RegExp(`SCAN ${tier}(?:$|\\s)`).test(step.detail))).toBe(false);
      }
    } finally {
      query.mockRestore();
      db.close();
    }
  });

  test("reports hung age and the finding evidence, ignoring other q5 reasons", () => {
    const db = hungFixture();
    db.run("INSERT INTO sessions VALUES ('local:omp:a','local')");
    db.run("INSERT INTO current VALUES ('local:omp:a','working','q5','dead_connection',?,?)", [NOW, NOW - 2 * HOUR]);
    db.run("INSERT INTO current VALUES ('local:pi:b','idle','q5','stalled',?,?)", [NOW, NOW]);
    db.run("INSERT INTO session_hosts(stable_id, app, session_id) VALUES ('local:omp:a','cmux','surface-9')");
    db.run("INSERT INTO journal VALUES (1,'local:omp:a','dead_connection',?)",
      [JSON.stringify({ stable_id: "local:omp:a", local: "192.168.1.5:55373", peer: "192.168.1.20:20128" })]);

    const rows = queryHung(db, NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stable_id: "local:omp:a", q5_reason: "dead_connection", binding: "surface-9" });
    expect(rows[0]!.hung_ms).toBe(2 * HOUR);
    expect(rows[0]!.detail).toMatchObject({ local: "192.168.1.5:55373" });
  });
});

test("HungRow declares the complete hung payload including resume capability", () => {
  const source = readFileSync(join(import.meta.dir, "queries.ts"), "utf8");
  const declaration = source.match(/export type HungRow = \{[^}]+\}/s)?.[0];
  expect(declaration).toContain("resume_capability?: ResumeCapability | null");
});

describe("session list / inbox / archive surfaces", () => {
  test("querySessions orders by last event and attaches the latest settled handoff", () => {
    const db = sessionFixture();
    db.run("INSERT INTO sessions VALUES (?, 'local', 'pi', ?, '/repo', 'main', ?)", ["local:pi:a", NOW, NOW]);
    db.run("INSERT INTO sessions VALUES (?, 'local', 'pi', ?, '/repo', 'main', ?)", ["local:pi:b", NOW + 1000, NOW + 1000]);
    db.run("INSERT INTO current VALUES (?, 'idle', 'q3', NULL, ?, ?, ?)", ["local:pi:a", NOW, NOW, NOW]);
    db.run("INSERT INTO current VALUES (?, 'idle', 'q3', NULL, ?, ?, ?)", ["local:pi:b", NOW + 1000, NOW + 1000, NOW + 1000]);
    db.run("INSERT INTO journal VALUES (1, 'local:pi:a', ?, 'pi', 'w', 'settled', ?)", [NOW, JSON.stringify({ handoff: { path: "/h", status: "complete", uncertainties: 0 } })]);

    const rows = querySessions(db, -1, NOW);
    expect(rows.map((r) => r.stable_id)).toEqual(["local:pi:b", "local:pi:a"]);
    expect(rows.find((r) => r.stable_id === "local:pi:a")?.handoff).toEqual({ path: "/h", status: "complete", uncertainties: 0 });
    expect(rows.find((r) => r.stable_id === "local:pi:b")?.handoff).toBeNull();
    db.close();
  });

  test("queryQ1 returns pending requests with parsed summary/options and jump binding", () => {
    const db = sessionFixture();
    db.run("ALTER TABLE sessions ADD COLUMN host TEXT");
    db.run("ALTER TABLE attachments ADD COLUMN platform TEXT");
    db.run("INSERT INTO sessions(stable_id, origin, runtime, created_at, cwd, branch, first_seen_at, host) VALUES ('local:pi:a', 'local', 'pi', ?, '/repo', 'main', ?, 'local')", [NOW, NOW]);
    db.run("INSERT INTO requests(request_uid, stable_id, kind, created_at, detail, state) VALUES ('r1', 'local:pi:a', 'ask', ?, ?, 'pending')",
      [NOW, JSON.stringify({ summary: "Pick a runtime", options: ["pi", "omp"] })]);
    db.run("INSERT INTO session_hosts(stable_id, app, session_id) VALUES ('local:pi:a', 'cmux', 'surface-1')");

    const rows = queryQ1(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ request_uid: "r1", summary: "Pick a runtime", options: ["pi", "omp"], platform: "cmux", binding: "surface-1" });
    db.close();
  });

  test("requestSession resolves a request uid to its stable id and null when absent", () => {
    const db = sessionFixture();
    db.run("INSERT INTO requests(request_uid, stable_id, kind, created_at, detail, state) VALUES ('r1', 'local:pi:a', 'ask', ?, '{}', 'pending')", [NOW]);
    expect(requestSession(db, "r1")).toBe("local:pi:a");
    expect(requestSession(db, "missing")).toBeNull();
    db.close();
  });

  test("queryArchive lists terminal rows without closeouts table", () => {
    const db = sessionFixture();
    db.run("ALTER TABLE current ADD COLUMN origin TEXT");
    db.run("INSERT INTO sessions VALUES (?, 'local', 'pi', ?, '/repo', 'main', ?)", ["local:pi:a", NOW, NOW]);
    db.run("INSERT INTO sessions VALUES (?, 'local', 'pi', ?, '/repo', 'main', ?)", ["local:pi:b", NOW, NOW]);
    db.run("INSERT INTO current VALUES ('local:pi:a', 'idle', 'q2', NULL, ?, ?, ?, 'agent')", [NOW, NOW, NOW]);
    db.run("INSERT INTO current VALUES ('local:pi:b', 'idle', 'q4', NULL, ?, ?, ?, 'agent')", [NOW, NOW, NOW]);

    expect(queryArchive(db, NOW).map((r) => r.stable_id)).toEqual(["local:pi:b"]);
    db.close();
  });

  test("queryZombie groups q5 rows, drops hung from groups, and lists orphaned requests", () => {
    const db = sessionFixture();
    db.run("INSERT INTO sessions VALUES (?, 'local', 'pi', ?, '/repo', 'main', ?)", ["local:pi:a", NOW, NOW]);
    db.run("INSERT INTO sessions VALUES (?, 'local', 'pi', ?, '/repo', 'main', ?)", ["local:pi:b", NOW, NOW]);
    db.run("INSERT INTO current VALUES (?, 'idle', 'q5', 'stalled', ?, ?, ?)", ["local:pi:a", NOW, NOW, NOW]);
    db.run("INSERT INTO current VALUES (?, 'working', 'q5', 'turn_hung', ?, ?, ?)", ["local:pi:b", NOW, NOW, NOW]);
    db.run("INSERT INTO requests(request_uid, stable_id, kind, created_at, detail, state, resolved_at) VALUES ('o1', 'local:pi:a', 'ask', ?, '{}', 'orphaned', ?)", [NOW, NOW]);

    const view = queryZombie(db, NOW);
    expect(view.groups.map((g) => g.q5_reason)).toEqual(["stalled"]);
    expect(view.groups[0].rows.map((r) => r.stable_id)).toEqual(["local:pi:a"]);
    expect(view.orphaned_requests.map((r) => r.request_uid)).toEqual(["o1"]);
    db.close();
  });
});

describe("30-day session window", () => {
  test("querySessions keeps rows at or inside the cutoff, including exactly 30 days old", () => {
    const db = sessionFixture();
    const edge = NOW - 30 * DAY;
    expect(sessionCutoff(NOW)).toBe(edge);
    for (const [stableId, lastEvent] of [
      ["fresh", NOW],
      ["inside", NOW - 29 * DAY],
      ["edge", edge],
      ["ancient", NOW - 31 * DAY],
    ] as Array<[string, number]>) {
      db.run("INSERT INTO sessions VALUES (?, 'local', 'pi', ?, '/repo', 'main', ?)", [stableId, lastEvent, lastEvent]);
      db.run("INSERT INTO current VALUES (?, 'idle', 'q3', NULL, ?, ?, ?)", [stableId, lastEvent, lastEvent, lastEvent]);
    }
    // No current row: first_seen_at is the decision time, same rule applies.
    db.run("INSERT INTO sessions VALUES ('ghost-old', 'local', 'pi', ?, '/repo', 'main', ?)", [NOW - 40 * DAY, NOW - 40 * DAY]);
    db.run("INSERT INTO sessions VALUES ('ghost-fresh', 'local', 'pi', ?, '/repo', 'main', ?)", [NOW - 5 * DAY, NOW - 5 * DAY]);

    const rows = querySessions(db, -1, NOW);
    expect(rows.map((r) => r.stable_id)).toEqual(["fresh", "ghost-fresh", "inside", "edge"]);
    db.close();
  });

  test("Q1 pending requests and hung turns ignore the window", () => {
    const db = sessionFixture();
    db.run("ALTER TABLE sessions ADD COLUMN host TEXT");
    db.run("ALTER TABLE attachments ADD COLUMN platform TEXT");
    const old = NOW - 60 * DAY;
    db.run("INSERT INTO sessions VALUES ('ancient', 'local', 'pi', ?, '/repo', 'main', ?, 'local')", [old, old]);
    db.run("INSERT INTO requests(request_uid, stable_id, kind, created_at, detail, state) VALUES ('r-old', 'ancient', 'ask', ?, '{}', 'pending')", [old]);
    db.run("INSERT INTO current VALUES ('ancient', 'working', 'q5', 'turn_hung', ?, ?, ?)", [old, old, old]);

    expect(queryQ1(db).map((r) => r.request_uid)).toEqual(["r-old"]);
    expect(queryHung(db, NOW).map((r) => r.stable_id)).toEqual(["ancient"]);
    db.close();
  });
});

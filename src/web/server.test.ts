import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { getTarget, openMailbox, registerTarget } from "../decision-bot/mailbox";
import { activateGrant, createGrant, ensureSessionSecret } from "../decision-bot/permission-grants";
import { ensureAdapterSchema } from "../adapters/store";
import { loadPolicy, proposePolicyCandidate } from "../decision-bot/policy";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queryArchive } from "../shared/queries";
import { createWork, getWork, getAttention, getAttentionMaterial, openControl, upsertAttention } from "../control/store";
import { startWebServer } from "./server";

const roots: string[] = [];
const SCHEMA_SQL = readFileSync(join(import.meta.dir, "../ingest/schema.sql"), "utf8");
const servers: Array<{ stop(closeActiveConnectionsConnections?: boolean): void }> = [];
const originalHome = process.env.HOME;

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  delete process.env.OVERLOAD_ANSWERS_PATH;
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
});

function seedLedger(): string {
  const now = Date.now();
  // All seeded session activity sits 25 hours in the past: inside the default 30d session window.
  const HOUR = 3_600_000;
  const t = (offset: number) => now - 25 * HOUR + offset;
  const root = mkdtempSync(join(tmpdir(), "overload-web-"));
  roots.push(root);
  const path = join(root, "ledger.db");
  const db = new Database(path);
  db.exec(SCHEMA_SQL);
  db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ["remote:pi:alpha", "buildbox", "pi", "alpha", "agent", "/repo", "main", t(0), t(0)]);
  db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ["local:pi:dead", "local", "pi", "pi-session", "agent", "/repo/pi", "main", t(100), t(100)]);
  db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ["local:omp:dead", "local", "omp", "omp-session", "agent", "/repo/omp", "main", t(200), t(200)]);
  db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ["local:pi:live", "local", "pi", "live-session", "agent", "/repo/live", "main", t(300), t(300)]);
  db.run("INSERT INTO session_incarnations VALUES (?, ?, ?, ?, ?, ?, ?)", ["local:pi:live", "writer-live", "process", 4242, "boot", t(300), t(300)]);
  db.run("INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, ?)", ["req-1", "remote:pi:alpha", "writer", "emitter", "one", "decision", t(1000), JSON.stringify({ question: "ship?" })]);
  db.run("INSERT INTO attachments VALUES ('remote:pi:alpha', 'cmux', 'workspace-42', ?, 1)", [t(2000)]);
  db.run("INSERT INTO session_hosts VALUES ('remote:pi:alpha', 'cmux', 'terminal-7', '/dev/ttys007', ?)", [t(3000)]);
  db.run("INSERT INTO current VALUES ('done:pi:beta', 'writer', 'done', 'q2', NULL, 'agent', 2, ?, NULL, NULL)", [t(3000)]);
  db.run("INSERT INTO incidents VALUES (1, 'recon', ?, NULL, ?)", [t(4000), JSON.stringify({ reason: "adapter unavailable" })]);
  db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ["remote:pi:new", "remote", "pi", "new", "agent", "/repo", "main", t(500), t(500)]);
  db.run("INSERT INTO current VALUES ('remote:pi:new', 'writer-new', 'working', 'q3', NULL, 'agent', 5, ?, ?, ?)", [t(10000), t(10000), t(10000)]);
  db.run("INSERT INTO session_hosts VALUES ('remote:pi:new', 'cmux', 'terminal-7', '/dev/ttys007', ?)", [t(6000)]);
  db.run("INSERT INTO coverage_gaps VALUES (1, 'remote:pi:alpha', 'emitter', 1, ?, ?, 'missing_seq')", [now - 60_000, now]);
  db.run("INSERT INTO journal(ingest_seq, host, emitter_id, seq, at, stable_id, writer_id, kind, detail) VALUES (1, 'local', 'emitter', 1, ?, 'remote:pi:alpha', 'writer', 'telemetry_gap', ?)", [now - 60_000, JSON.stringify({ platform: "cmux", native_id: "term-9" })]);
  db.run("INSERT INTO current VALUES ('remote:pi:alpha', 'writer', 'working', 'q5', 'turn_hung', 'agent', 9, ?, ?, ?)", [t(9000), t(9000), t(5000)]);
  db.run("INSERT INTO journal(ingest_seq, host, emitter_id, seq, at, stable_id, writer_id, kind, detail) VALUES (2, 'local', 'emitter', 2, ?, 'remote:pi:alpha', 'writer', 'tool_activity', ?)", [t(5000), JSON.stringify({ tool: "bash" })]);
  db.run("INSERT INTO journal(ingest_seq, host, emitter_id, seq, at, stable_id, writer_id, kind, detail) VALUES (3, 'local', 'emitter', 3, ?, 'remote:pi:alpha', 'writer', 'heartbeat', '{}')", [t(9000)]);
  db.close();
  return path;
}

async function runningServer(path: string, jumpOrOptions?: ((target: { source: "host" | "attachment"; platform: string | null; binding: string | null; tty: string | null; host: string | null }) => Promise<{ opened: boolean }>) | { controlPath: string; policyPath?: string; actor?: string }) {
  const options = typeof jumpOrOptions === "function" ? { jump: jumpOrOptions } : jumpOrOptions ?? {};
  const root = join(path, ".."); writeFileSync(join(root, "host"), "local\n");
  const server = startWebServer({ ledgerPath: path, controlPath: process.env.OVERLOAD_ANSWERS_PATH ?? join(root, "control.db"), orchestratorPath: join(root, "web-orchestrator.db"), spoolRoot: root, publishIntervalMs: 60_000, port: 0, ...options });
  servers.push(server);
  return { server, base: `http://127.0.0.1:${server.port}` };
}

test("permission HTTP check observes the live lease and effect requires the issued one-time token", async () => {
  const ledger = seedLedger();
  const controlPath = join(ledger, "../grants.db");
  const db = openMailbox(controlPath);
  ensureAdapterSchema(db);
  const now = Date.now();
  db.run("INSERT INTO runtime_ownership(session_id,owner_token,expires_at) VALUES(?,?,?)", ["isolated-session", "isolated-lease", now + 60_000]);
  db.run("INSERT INTO conversations(id,binding_key,address,owner_id,session_reference,created_at) VALUES(?,?,?,?,?,?)", ["isolated-conversation", "isolated-binding", JSON.stringify({ instanceId: "isolated-channel" }), "isolated-owner", JSON.stringify({ sessionId: "isolated-session", cwd: join(ledger, "..") }), now]);
  const grant = createGrant(db, { sessionId: "isolated-session", ownerId: "isolated-owner", instanceId: "isolated-channel", ownerToken: "isolated-lease", kind: "full_access", state: "pending", rule: null, scope: null, sourceApprovalId: null, itemId: null });
  const secret = ensureSessionSecret(db, "isolated-session");
  const { base } = await runningServer(ledger, { controlPath });
  const post = async (route: string, body: object, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) => fetch(`${base}/api/permission/${route}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const check = (tool_call_id: string, credential?: string) => ({ session_id: "isolated-session", tool_call_id, tool: "bash", command: "git push", cwd: join(ledger, ".."), rule: "configured block", rule_class: "block", ...(credential ? { secret: credential } : {}) });
  expect((await post("check", check("pending", secret), {})).status).toBe(403);
  expect((await (await post("check", check("pending", secret))).json()).allowed).toBe(false);
  expect(activateGrant(db, grant.grantId, "isolated-owner")).toBe(true);
  expect((await post("check", check("missing-secret"))).status).toBe(400);
  expect((await (await post("check", check("forged-header", "wrong-secret"))).json()).allowed).toBe(false);
  const allowed = await (await post("check", check("issued", secret))).json() as { allowed: boolean; useId: string; token: string };
  expect(allowed.allowed).toBe(true);
  expect((await (await post("check", check("issued", secret))).json()).allowed).toBe(false);
  expect((await (await post("effect", { use_id: allowed.useId, token: "forgery", state: "succeeded" })).json()).observed).toBe(false);
  expect((await (await post("effect", { use_id: allowed.useId, token: allowed.token, state: "unknown" })).json()).observed).toBe(true);
  expect((await (await post("effect", { use_id: allowed.useId, token: allowed.token, state: "succeeded" })).json()).observed).toBe(false);
  db.run("UPDATE runtime_ownership SET owner_token='replacement' WHERE session_id='isolated-session'");
  expect((await (await post("check", check("lost-lease", secret))).json()).allowed).toBe(false);
  db.close();
});

describe("web API", () => {
  test("binds loopback and exposes summary counts", async () => {
    const { server, base } = await runningServer(seedLedger());
    expect(server.hostname).toBe("127.0.0.1");
    const response = await fetch(`${base}/api/summary`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ q1: 1, q2: 1, hung: 1, open_incidents: 1, coverage_gaps: 1, telemetry_gaps: 1 });
  });

  test("queries fresh readonly ledgers without the optional closeouts table", async () => {
    const root = mkdtempSync(join(tmpdir(), "overload-web-fresh-"));
    roots.push(root);
    const path = join(root, "ledger.db");
    const writable = new Database(path);
    writable.exec(await Bun.file(new URL("../ingest/schema.sql", import.meta.url)).text());
    writable.run("INSERT INTO current(stable_id, writer_id, state, queue, origin, last_event_at) VALUES ('known', 'w', 'done', 'q2', 'agent', 2), ('unknown', 'w', 'done', 'q2', 'unknown', 1)");
    writable.close();
    const readonly = new Database(path, { readonly: true });
    expect(queryArchive(readonly, 0)).toEqual([{ stable_id: "unknown", origin: "unknown", last_event_at: 1 }]);
    readonly.close();
  });

  test("closeout moves q2 work to archive", async () => {
    const path = seedLedger();
    const { base } = await runningServer(path);
    const headers = { origin: base };
    expect(await (await fetch(`${base}/api/closeout/done:pi:beta`, { method: "POST", headers })).json()).toEqual({ closed: true });
    expect(await (await fetch(`${base}/api/archive`)).json()).toContainEqual(expect.objectContaining({ stable_id: "done:pi:beta", origin: "agent", closed_out: true }));
    expect((await fetch(`${base}/api/closeout/missing`, { method: "POST", headers })).status).toBe(404);
  });

  test("rejects an answer without a registered actionable target", async () => {
    const path = seedLedger();
    const answerPath = join(roots[roots.length - 1], "answers.db");
    process.env.OVERLOAD_ANSWERS_PATH = answerPath;
    const { base } = await runningServer(path);
    const id = "stable#writer#tool";
    const post = await fetch(`${base}/api/orchestrator/answer/${encodeURIComponent(id)}`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ answer: "approve" }) });
    expect(post.status).toBe(400);
    expect((await fetch(`${base}/api/orchestrator/answer/${encodeURIComponent(id)}`)).status).toBe(404);
    expect((await fetch(`${base}/api/orchestrator/answer/${encodeURIComponent(id)}`, { method: "DELETE", headers: { origin: base } })).status).toBe(404);
  });
  test("archive includes q4 and unproven q2 rows", async () => {
    const path = seedLedger();
    const db = new Database(path);
    const recent = Date.now() - 2 * 3_600_000;
    db.run("INSERT INTO current VALUES ('done:pi:unknown', 'writer', 'done', 'q2', NULL, 'unknown', 3, ?, NULL, NULL)", [recent]);
    db.run("INSERT INTO current VALUES ('done:pi:autoverified', 'writer', 'done', 'q4', NULL, 'agent', 4, ?, NULL, NULL)", [recent + 1000]);
    db.close();
    const { base } = await runningServer(path);

    expect(await (await fetch(`${base}/api/archive`)).json()).toEqual([
      { stable_id: "done:pi:autoverified", origin: "agent", last_event_at: recent + 1000 },
      { stable_id: "done:pi:unknown", origin: "unknown", last_event_at: recent },
    ]);
  });

  test("serves legacy archive route with the dashboard shell", async () => {
    const { base } = await runningServer(seedLedger());
    const response = await fetch(`${base}/archive`);

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('id="main"');
    expect(html).toContain('Decide');
    expect(html).toContain('Agents');
  });

  test("Q1 JSON preserves the CLI query semantics", async () => {
    const { base } = await runningServer(seedLedger());
    const response = await fetch(`${base}/api/q1`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{
      request_uid: "req-1",
      stable_id: "remote:pi:alpha",
      host: "buildbox",
      kind: "decision",
      created_at: expect.any(Number),
      detail: { question: "ship?" },
      binding: "terminal-7",
      summary: null,
      options: null,
      host_probe_error: null,
    }]);
  });

  test("surfaces a pending decision", async () => {
    const { base } = await runningServer(seedLedger());
    const response = await fetch(`${base}/api/summary`);
    expect(await response.json()).toMatchObject({ q1: 1 });
  });

  test("prefers a structured host target over a reconciliation attachment", async () => {
    let target: unknown;
    const { base } = await runningServer(seedLedger(), async (input) => {
      target = input;
      return { opened: true };
    });
    const response = await fetch(`${base}/api/jump/req-1`, { method: "POST", headers: { origin: base } });
    expect(await response.json()).toEqual({ opened: true });
    expect(target).toEqual({ source: "host", platform: "cmux", binding: "terminal-7", tty: "/dev/ttys007", host: "buildbox", host_probe_error: null });
  });
  test("exposes host context as the Q1 jump identifier", async () => {
    const { base } = await runningServer(seedLedger());
    const response = await fetch(`${base}/api/q1`);
    expect((await response.json())[0].binding).toBe("terminal-7");
  });
  test("keeps a tty jump binding when the host lacks a session id", async () => {
    const path = seedLedger();
    const db = new Database(path);
    db.run("UPDATE session_hosts SET session_id=NULL, tty='/dev/ttys007' WHERE stable_id='remote:pi:alpha'");
    db.run("DELETE FROM attachments WHERE stable_id='remote:pi:alpha'");
    db.close();
    const { base } = await runningServer(path);
    expect((await (await fetch(`${base}/api/q1`)).json())[0].binding).toBe("/dev/ttys007");
  });
  test("ack moves a pending request to the acked terminal and is idempotent", async () => {
    const path = seedLedger();
    const { base } = await runningServer(path);
    const first = await fetch(`${base}/api/ack/req-1`, { method: "POST", headers: { origin: base } });
    expect(await first.json()).toEqual({ acked: true });
    const db = new Database(path, { readonly: true });
    expect(db.query("SELECT state FROM requests WHERE request_uid='req-1'").get()).toEqual({ state: "acked" });
    db.close();
    const second = await fetch(`${base}/api/ack/req-1`, { method: "POST", headers: { origin: base } });
    expect(await second.json()).toEqual({ acked: false });
  });

  describe("SEC-1: Origin/Host guard", () => {
    test("correct headers: POST /api/ack/<uid> succeeds and mutates state", async () => {
      const path = seedLedger();
      const { base } = await runningServer(path);
      const response = await fetch(`${base}/api/ack/req-1`, { method: "POST", headers: { origin: base, host: new URL(base).host } });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ acked: true });
      const db = new Database(path, { readonly: true });
      expect(db.query("SELECT state FROM requests WHERE request_uid='req-1'").get()).toEqual({ state: "acked" });
      db.close();
    });

    test("wrong Origin: 403 and no state change", async () => {
      const path = seedLedger();
      const { base } = await runningServer(path);
      const response = await fetch(`${base}/api/ack/req-1`, { method: "POST", headers: { origin: "https://evil.example" } });
      expect(response.status).toBe(403);
      const db = new Database(path, { readonly: true });
      expect(db.query("SELECT state FROM requests WHERE request_uid='req-1'").get()).toEqual({ state: "pending" });
      db.close();
    });

    test("wrong Host: 403", async () => {
      const { server } = await runningServer(seedLedger());
      const response = await fetch(`http://127.0.0.1:${server.port}/api/ack/req-1`, { method: "POST", headers: { origin: `http://127.0.0.1:${server.port}`, host: "evil.example" } });
      expect(response.status).toBe(403);
    });

    test("missing Origin: 403", async () => {
      const { base } = await runningServer(seedLedger());
      const response = await fetch(`${base}/api/ack/req-1`, { method: "POST" });
      expect(response.status).toBe(403);
    });

    test("GET /api/q1: correct Host succeeds, wrong Host 403", async () => {
      const { server } = await runningServer(seedLedger());
      const ok = await fetch(`http://127.0.0.1:${server.port}/api/q1`, { headers: { host: `127.0.0.1:${server.port}` } });
      expect(ok.status).toBe(200);
      const bad = await fetch(`http://127.0.0.1:${server.port}/api/q1`, { headers: { host: "evil.example" } });
      expect(bad.status).toBe(403);
    });
  });

  test("Sessions resume capability and POST /api/resume-session share the conservative gate: unproven sessions never reach the executor", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const ledgerPath = seedLedger(); const root = join(ledgerPath, ".."); writeFileSync(join(root, "host"), "local\n");
    const db = new Database(ledgerPath);
    // local:omp:dead is authoritatively terminated (session_ended, pid gone); local:pi:crashed only has a dead pid.
    db.run("INSERT INTO session_incarnations VALUES ('local:omp:dead', 'writer-omp', 'process', 5151, 'boot', 1, 1)");
    db.run("INSERT INTO journal(host, emitter_id, seq, at, stable_id, writer_id, kind, detail) VALUES ('local', 'emitter-omp', 1, 2, 'local:omp:dead', 'writer-omp', 'session_ended', '{}')");
    db.run("INSERT INTO sessions VALUES ('local:pi:crashed', 'local', 'pi', 'crashed-session', 'agent', '/repo/crashed', 'main', ?, ?)", [Date.now() - 3_600_000, Date.now() - 3_600_000]);
    db.run("INSERT INTO session_incarnations VALUES ('local:pi:crashed', 'writer-crashed', 'process', 6161, 'boot', ?, ?)", [Date.now() - 3_600_000, Date.now() - 3_600_000]);
    db.close();
    const server = startWebServer({ ledgerPath, controlPath: join(root, "control.db"), orchestratorPath: join(root, "resume-orchestrator.db"), spoolRoot: root, publishIntervalMs: 60_000, port: 0, processAlive: (pid) => pid === 4242, resume: async (command, args) => {
      calls.push({ command, args });
      return { ok: true };
    } });
    servers.push(server);

    const expected: Record<string, { state: string; reason: string }> = {
      "local:pi:dead": { state: "unknown", reason: "liveness_unknown" },
      "local:pi:crashed": { state: "unknown", reason: "liveness_unknown" },
      // Authoritative termination is not enough: the recorded omp session id has no session file behind it.
      "local:omp:dead": { state: "unknown", reason: "no_session_file" },
      "local:pi:live": { state: "unsupported", reason: "process_alive" },
      "remote:pi:alpha": { state: "unsupported", reason: "remote_host_unsupported" },
    };
    const sessions = await (await fetch(`${server.url}api/sessions`)).json() as Array<{ stable_id: string; resume_capability: unknown }>;
    const origin = `http://127.0.0.1:${server.port}`;
    for (const [stableId, { state, reason }] of Object.entries(expected)) {
      expect(sessions.find((row) => row.stable_id === stableId)?.resume_capability).toEqual({ resumable: false, state, reason });
      const response = await fetch(`${server.url}api/resume-session/${encodeURIComponent(stableId)}`, { method: "POST", headers: { origin } });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ resumed: false, reason });
    }
    expect(calls).toEqual([]);
  });

  test("serves session detail and returns 404 for missing resources", async () => {
    const { base } = await runningServer(seedLedger());
    const detail = await fetch(`${base}/api/sessions/${encodeURIComponent("remote:pi:alpha")}`);
    expect(detail.status).toBe(200);
    const view = await detail.json();
    expect(view.session).toMatchObject({
      stable_id: "remote:pi:alpha", state: "working", queue: "q5", q5_reason: "turn_hung",
      last_progress_at: expect.any(Number), app: "cmux", binding: "terminal-7",
    });
    // Newest first, heartbeat-free: the top row must be what the turn last did.
    expect(view.events.map((row: { kind: string }) => row.kind)).toEqual(["tool_activity", "telemetry_gap"]);
    expect(view.pending_requests).toHaveLength(1);
    expect(view.latest_surface_session).toMatchObject({ stable_id: "remote:pi:new", state: "working", last_event_at: expect.any(Number) });
    const latest = await (await fetch(`${base}/api/sessions/${encodeURIComponent("remote:pi:new")}`)).json();
    expect(latest.latest_surface_session).toBeNull();
    expect((await fetch(`${base}/api/sessions/missing`)).status).toBe(404);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  test("returns pending decisions newest-first", async () => {
    const path = seedLedger();
    const db = new Database(path);
    db.run("INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ["req-2", "remote:pi:alpha", "writer", "emitter", "request-2", "decision", "pending", Date.now() + 1000, null, "{}"]);
    db.close();
    const { base } = await runningServer(path);
    expect((await (await fetch(`${base}/api/q1`)).json()).map((row: { request_uid: string }) => row.request_uid)).toEqual(["req-2", "req-1"]);
  });

  test("serves dashboard routes for zones, legacy tabs, and session deep links", async () => {
    const { base } = await runningServer(seedLedger());
    for (const path of ["/now", "/inbox", "/done", "/sessions", "/health", "/q1", "/archive", "/hung", "/zombie", `/sessions/${encodeURIComponent("remote:pi:alpha")}`]) {
      const response = await fetch(`${base}${path}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('id="main"');
    }
  });

  test("bounds the session list and carries queue state for drill-down", async () => {
    const { base } = await runningServer(seedLedger());
    const rows = await (await fetch(`${base}/api/sessions`)).json();
    expect(rows).toHaveLength(5);
    expect(rows.find((row: { stable_id: string }) => row.stable_id === "remote:pi:alpha")).toMatchObject({ stable_id: "remote:pi:alpha", state: "working", queue: "q5", q5_reason: "turn_hung" });
  });

  describe("extension target authority", () => {
    test("enabled exact rule derives scoped_auto while spoof cannot lower contract human-only", async () => {
      const ledger = seedLedger(); const root = join(ledger, ".."); process.env.HOME = root; mkdirSync(join(root, ".overload")); writeFileSync(join(root, ".overload", "config.json"), JSON.stringify({ decision_bot: { enabled:true, model:"test", timeout_ms:1000, max_output_bytes:1024, rules:[] } })); const controlPath = join(root, "control.db"); const mailbox = openMailbox(controlPath);
      const rule = { id:"safe", consumer_owner:"extension" as const, gate:"action", effect:"write", answers:["allow"], cwd:"/repo", command:"echo ok" };
      const candidate = proposePolicyCandidate(mailbox, rule, 1); mailbox.run("UPDATE policy_candidates SET approved_by='owner',approved_at=2,observation_until=3,enabled_at=4 WHERE candidate_id=?", candidate.candidateId);
      const askRule = { id:"ask-green", consumer_owner:"extension" as const, gate:"ask", effect:"ask_answer", answers:["Green"], cwd:"/repo", path:"plan.md" };
      const askCandidate = proposePolicyCandidate(mailbox, askRule, 1); mailbox.run("UPDATE policy_candidates SET approved_by='owner',approved_at=2,observation_until=3,enabled_at=4 WHERE candidate_id=?", askCandidate.candidateId); mailbox.close();
      const { base } = await runningServer(ledger, { controlPath, policyPath: join(root, ".overload", "config.json") });
      const headers = { "sec-fetch-site":"same-origin", "content-type":"application/json" };
      const payload = { consumerOwner:"extension", approvalId:"auto", options:["allow"], question:"write?", effect:"write", scope:{gate:"action",cwd:"/repo"}, evidence:{command:"echo ok"}, expiresAt:Date.now()+60_000, decisionMode:"human_only" };
      expect((await fetch(`${base}/api/decision/target`, {method:"POST",headers,body:JSON.stringify(payload)})).status).toBe(200);
      const check = openMailbox(controlPath); expect(getTarget(check,"extension","auto")?.decisionMode).toBe("scoped_auto");
      // Even an enabled rule for gate "ask" never lets the bot answer a structured ask.
      expect((await fetch(`${base}/api/decision/target`, {method:"POST",headers,body:JSON.stringify({ consumerOwner:"extension", approvalId:"ask", options:["Green","Blue"], question:"Green or Blue?", effect:"ask_answer", scope:{gate:"ask",cwd:"/repo"}, evidence:{path:"plan.md"}, expiresAt:Date.now()+60_000, decisionMode:"human_only" })})).status).toBe(200);
      const askCheck = openMailbox(controlPath); expect(getTarget(askCheck,"extension","ask")?.decisionMode).toBe("human_only"); askCheck.close();
      const work=createWork(check,{title:"guard",source:"test",contract:{objective:"guard",acceptance:[{id:"human",kind:"human",description:"owner accepts"}],non_goals:[],scope:{human_only_effects:["write"]},budget:{},stop_conditions:[],decision_owner:"owner"}}); check.run("INSERT INTO control_attention(item_id,work_id,revision,state,effect_state,urgency,conclusion,trigger,impact,recommendation,options,owner,contract_revision,decision_mode,evidence,created_at,updated_at,approval_id,consumer_owner) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",["attn",work.work_id,1,"open","not_started","inbox","c","t","i",null,"[]","owner",1,"human_only","{}",1,1,"human","extension"]); check.close();
      expect((await fetch(`${base}/api/decision/target`, {method:"POST",headers,body:JSON.stringify({...payload,approvalId:"human",decisionMode:"scoped_auto"})})).status).toBe(200);
      const final = openMailbox(controlPath); expect(getTarget(final,"extension","human")?.decisionMode).toBe("human_only");
      const auto=getTarget(final,"extension","auto")!, policy=loadPolicy(join(root, ".overload", "config.json"),final);final.run("INSERT INTO bot_attempts VALUES('web-try','bot','extension','auto',?,'owner',9999999999999,?,?, 'proposed',NULL,1,2)",[auto.targetVersion,policy.hash,auto.evidenceHash]);final.run("INSERT INTO bot_proposals(attempt_id,consumer_owner,approval_id,target_version,action,answer,reason,evidence_refs,policy_hash,created_at,invalidated_at,rule_id) VALUES('web-try','extension','auto',?,'answer','allow','ok',?, ?,1,NULL,NULL)",[auto.targetVersion,JSON.stringify([auto.evidenceHash]),policy.hash]); final.close();
      const consumed=await fetch(`${base}/api/decision/consume/auto`,{method:"POST",headers,body:JSON.stringify({consumer_owner:"extension",target_version:auto.targetVersion})});expect(consumed.status).toBe(200);expect((await consumed.json()).actor).toBe("decision-bot");
    });
  });

  describe("POST /api/orchestrator/answer/:approval_id", () => {
    function answersDb(root: string): string {
      const path = join(root, "answers.db");
      const db = new Database(path);
      db.exec("CREATE TABLE IF NOT EXISTS answers(approval_id TEXT PRIMARY KEY, answer TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL)");
      db.close();
      return path;
    }

    test("valid request inserts row and returns 200", async () => {
      const root = mkdtempSync(join(tmpdir(), "overload-answer-"));
      roots.push(root);
      const aPath = answersDb(root);
      const mailbox=openMailbox(aPath);registerTarget(mailbox,{consumerOwner:"orchestrator",approvalId:"test-approval-1",question:"approve?",options:["approve"],effect:"push_and_create_pr",scope:{gate:"ready",repo:"/repo"},evidence:{},expiresAt:Date.now()+60000});mailbox.close();
      process.env.OVERLOAD_ANSWERS_PATH = aPath;
      const { server } = await runningServer(seedLedger());
      const base = `http://127.0.0.1:${server.port}`;
      const response = await fetch(`${base}/api/orchestrator/answer/test-approval-1`, {
        method: "POST",
        headers: { origin: base, host: `127.0.0.1:${server.port}`, "content-type": "application/json", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" },
        body: JSON.stringify({ answer: "approve" }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      const db = new Database(aPath, { readonly: true });
      const row = db.query("SELECT approval_id, answer, actor FROM answers WHERE approval_id='test-approval-1'").get() as { approval_id: string; answer: string; actor: string } | null;
      db.close();
      expect(row).toEqual({ approval_id: "test-approval-1", answer: "approve", actor: "ui" });
      delete process.env.OVERLOAD_ANSWERS_PATH;
    });

    test("missing Sec-Fetch-* headers returns 403", async () => {
      const root = mkdtempSync(join(tmpdir(), "overload-answer-"));
      roots.push(root);
      const aPath = answersDb(root);
      process.env.OVERLOAD_ANSWERS_PATH = aPath;
      const { server } = await runningServer(seedLedger());
      const base = `http://127.0.0.1:${server.port}`;
      const response = await fetch(`${base}/api/orchestrator/answer/test-approval-2`, {
        method: "POST",
        headers: { origin: base, host: `127.0.0.1:${server.port}`, "content-type": "application/json" },
        body: JSON.stringify({ answer: "approve" }),
      });
      expect(response.status).toBe(403);
      delete process.env.OVERLOAD_ANSWERS_PATH;
    });

    test("wrong Origin returns 403 (reuses checkOrigin)", async () => {
      const root = mkdtempSync(join(tmpdir(), "overload-answer-"));
      roots.push(root);
      answersDb(root);
      process.env.OVERLOAD_ANSWERS_PATH = join(root, "answers.db");
      const { server } = await runningServer(seedLedger());
      const response = await fetch(`http://127.0.0.1:${server.port}/api/orchestrator/answer/test-approval-3`, {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" },
        body: JSON.stringify({ answer: "approve" }),
      });
      expect(response.status).toBe(403);
      delete process.env.OVERLOAD_ANSWERS_PATH;
    });

    test("missing answers.db is created", async () => {
      process.env.OVERLOAD_ANSWERS_PATH = join(tmpdir(), "nonexistent-" + Date.now(), "answers.db");
      const mailbox=openMailbox(process.env.OVERLOAD_ANSWERS_PATH);registerTarget(mailbox,{consumerOwner:"orchestrator",approvalId:"test-approval-4",question:"approve?",options:["approve"],effect:"push_and_create_pr",scope:{gate:"ready",repo:"/repo"},evidence:{},expiresAt:Date.now()+60000});mailbox.close();
      const { server } = await runningServer(seedLedger());
      const base = `http://127.0.0.1:${server.port}`;
      const response = await fetch(`${base}/api/orchestrator/answer/test-approval-4`, {
        method: "POST",
        headers: { origin: base, host: `127.0.0.1:${server.port}`, "content-type": "application/json", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" },
        body: JSON.stringify({ answer: "approve" }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(existsSync(process.env.OVERLOAD_ANSWERS_PATH)).toBe(true);
      delete process.env.OVERLOAD_ANSWERS_PATH;
    });

    test("malformed JSON body returns 400", async () => {
      const root = mkdtempSync(join(tmpdir(), "overload-answer-"));
      roots.push(root);
      const aPath = answersDb(root);
      process.env.OVERLOAD_ANSWERS_PATH = aPath;
      const { server } = await runningServer(seedLedger());
      const base = `http://127.0.0.1:${server.port}`;
      const response = await fetch(`${base}/api/orchestrator/answer/test-approval-5`, {
        method: "POST",
        headers: { origin: base, host: `127.0.0.1:${server.port}`, "content-type": "application/json", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" },
        body: "not json",
      });
      expect(response.status).toBe(400);
      delete process.env.OVERLOAD_ANSWERS_PATH;
    });

    test("missing answer field returns 400", async () => {
      const root = mkdtempSync(join(tmpdir(), "overload-answer-"));
      roots.push(root);
      const aPath = answersDb(root);
      process.env.OVERLOAD_ANSWERS_PATH = aPath;
      const { server } = await runningServer(seedLedger());
      const base = `http://127.0.0.1:${server.port}`;
      const response = await fetch(`${base}/api/orchestrator/answer/test-approval-6`, {
        method: "POST",
        headers: { origin: base, host: `127.0.0.1:${server.port}`, "content-type": "application/json", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" },
        body: JSON.stringify({ wrong: "field" }),
      });
      expect(response.status).toBe(400);
      delete process.env.OVERLOAD_ANSWERS_PATH;
    });
  });
});

test("follow-up attention API returns actionable effect stages newest first and excludes verified completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "overload-follow-up-web-")); roots.push(root);
  const controlPath = join(root, "control.db");
  const control = openMailbox(controlPath);
  const work = createWork(control, { title: "release", source: "test", contract: { objective: "release", acceptance: [{ id: "verify", kind: "check", description: "verified", evidence: "passed" }], non_goals: [], scope: { cwd: "/tmp" }, budget: {}, stop_conditions: [], decision_owner: "operator" } }, 1);
  const add = (item_id: string, state: "open" | "applying", effect_state: "not_started" | "applying" | "succeeded" | "failed", evidence: Record<string, unknown>, now: number) => upsertAttention(control, {
    item_id, work_id: work.work_id, state, effect_state, urgency: "now", conclusion: `Follow ${item_id}`, trigger: "answer", impact: "release", recommendation: null,
    options: ["continue"], owner: "operator", expires_at: null, source_link: null, approval_id: item_id, consumer_owner: "orchestrator",
    contract_revision: work.revision, decision_mode: "human_only", evidence,
  }, now);
  add("answer-recorded", "open", "not_started", {}, 100);
  add("applying", "applying", "applying", {}, 400);
  add("failed", "open", "failed", { remaining_responsibility: "Review provider failure" }, 300);
  add("verified-complete", "applying", "succeeded", { effect_verified_at: 250 }, 200);
  for (const id of ["answer-recorded", "failed"]) registerTarget(control, { consumerOwner: "orchestrator", approvalId: id, question: "continue?", options: ["continue"], effect: "apply", scope: {}, evidence: {}, expiresAt: Date.now() + 60_000 });
  control.query("INSERT INTO decision_receipts VALUES (?,?,?,?,?,?,?,?,?,?)").run("receipt-recorded", "orchestrator", "answer-recorded", "v1", "continue", "operator", null, 110, null, null);
  control.query("INSERT INTO decision_receipts VALUES (?,?,?,?,?,?,?,?,?,?)").run("receipt-failed", "orchestrator", "failed", "v1", "continue", "operator", null, 310, 320, "failed");
  control.query("INSERT INTO receipt_effect_observations VALUES (?,?,?,?,?,?)").run("receipt-failed", "deploy", null, "succeeded", JSON.stringify({ effect: "PR created" }), 315);
  control.close();

  const { base } = await runningServer(seedLedger(), { controlPath, actor: "operator" });
  const response = await fetch(`${base}/api/control/attention?zone=follow_up`);
  expect(response.status).toBe(200);
  const body = await response.json() as { items: Array<Record<string, any>> };
  expect(body.items.map((entry) => [entry.item.item_id, entry.stage])).toEqual([
    ["applying", "applying"], ["failed", "failed"], ["answer-recorded", "answer_recorded"],
  ]);
  expect(body.items.find((entry) => entry.item.item_id === "failed")).toMatchObject({
    occurred_effects: [{ kind: "deploy", evidence: { effect: "PR created", state: "succeeded", observed_at: 315 } }],
    remaining_responsibility: "Review provider failure",
    next_action: "Review the failure without creating replacement Work.",
  });
  expect(body.items.some((entry) => entry.item.item_id === "verified-complete")).toBe(false);
});

test("generic stop changes work state and stale decision conflicts", async () => {
  const root = mkdtempSync(join(tmpdir(), "overload-control-web-")); roots.push(root);
  const controlPath = join(root, "control.db");
  const control = openControl(controlPath);
  const work = createWork(control, { title: "release", source: "test", contract: { objective: "release train", acceptance: [{ id: "a1", kind: "human", description: "done" }], non_goals: [], scope: { cwd: "/tmp" }, budget: {}, stop_conditions: [], decision_owner: "operator" } }, 100);
  const item = upsertAttention(control, { item_id: "item-1", work_id: work.work_id, state: "open", effect_state: "not_started", urgency: "inbox", conclusion: "Choose release", trigger: "gate", impact: "deployment waits", recommendation: "approve", options: ["continue", "narrow", "stop"], owner: "operator", expires_at: Date.now() + 10000, source_link: null, approval_id: null, consumer_owner: null, contract_revision: work.revision, decision_mode: "human_only", evidence: { check: "passed" } }, 100);
  control.close();
  const { base } = await runningServer(seedLedger(), { controlPath, actor: "operator" });
  const inbox = await (await fetch(`${base}/api/attention/inbox`)).json();
  expect(inbox).toHaveLength(1);
  const decisionPackage = await (await fetch(`${base}/api/context/decision-package?item_id=item-1&work_id=${encodeURIComponent(work.work_id)}`)).json() as Record<string, unknown>;
  const selected = await fetch(`${base}/api/attention/item-1/resolve`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ attention_revision: decisionPackage.attention_revision, material_fingerprint: decisionPackage.material_fingerprint, selected_option: "stop" }) });
  expect(selected.status).toBe(200);
  const inspect = openControl(controlPath); const event = inspect.query("SELECT detail FROM control_attention_events WHERE item_id=? AND kind='applying'").get("item-1") as {detail:string}; expect(JSON.parse(event.detail).selected_option).toBe("stop"); expect(getWork(inspect, work.work_id)?.state).toBe("stopped"); inspect.close();
  const stale = await fetch(`${base}/api/attention/item-1/resolve`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ attention_revision: decisionPackage.attention_revision, material_fingerprint: decisionPackage.material_fingerprint, selected_option: "continue" }) });
  expect(stale.status).toBe(409);
  const conflict = await stale.json() as Record<string, unknown>;
  expect(conflict).toMatchObject({
    error: "conflict",
    message: "stale attention revision",
    code: "stale_attention",
    item_id: "item-1",
    expected_revision: item.revision,
    current_state: "resolved",
    current_effect_state: "succeeded",
  });
  expect(conflict.current_revision).toBeGreaterThan(item.revision);
  expect(conflict.decision_package_url).toContain("/api/context/decision-package?");
});

test("generic narrow without replacement contract stays open", async () => {
  const root=mkdtempSync(join(tmpdir(),"overload-narrow-web-"));roots.push(root);const controlPath=join(root,"control.db"),control=openControl(controlPath);const work=createWork(control,{title:"scope",source:"test"});const item=upsertAttention(control,{item_id:"narrow-item",work_id:work.work_id,state:"open",effect_state:"not_started",urgency:"inbox",conclusion:"scope",trigger:"change",impact:"work",recommendation:"narrow",options:["continue","narrow","stop"],owner:"operator",expires_at:null,source_link:null,approval_id:null,consumer_owner:null,contract_revision:work.revision,decision_mode:"human_only",evidence:{} });control.close();const {base}=await runningServer(seedLedger(),{controlPath,actor:"operator"});const response=await fetch(`${base}/api/attention/narrow-item/resolve`,{method:"POST",headers:{origin:base,"content-type":"application/json"},body:JSON.stringify({expected_revision:item.revision,selected_option:"narrow"})});expect(response.status).toBe(400);const inspect=openControl(controlPath);expect(getAttention(inspect,"narrow-item")?.state).toBe("open");inspect.close();
});

test("approval-linked option writes human answer and leaves attention open", async () => {
  const root = mkdtempSync(join(tmpdir(), "overload-approval-web-")); roots.push(root);
  const controlPath = join(root, "control.db"), control = openMailbox(controlPath);
  const work = createWork(control, { title: "approve", source: "test" });
  const target = registerTarget(control, { consumerOwner: "extension", approvalId: "approval-1", question: "continue?", options: ["continue", "stop"], effect: "write", scope: { gate: "action" }, evidence: {}, expiresAt: Date.now() + 60000, decisionMode: "human_only" });
  const item = upsertAttention(control, { item_id: "approval-item", work_id: work.work_id, state: "open", effect_state: "not_started", urgency: "inbox", conclusion: "approve", trigger: "gate", impact: "wait", recommendation: "continue", options: ["continue", "stop"], owner: "operator", expires_at: Date.now() + 60000, source_link: null, approval_id: "approval-1", consumer_owner: "extension", contract_revision: work.revision, decision_mode: "human_only", evidence: { target_version: target.targetVersion } });
  const fingerprint = getAttentionMaterial(control, item.item_id)!.fingerprint;
  control.close();
  const { base } = await runningServer(seedLedger(), { controlPath, actor: "operator" });
  const answer = await fetch(`${base}/api/orchestrator/answer/approval-1`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify({ answer: "continue", consumer_owner: "extension", attention_revision: item.revision, material_fingerprint: fingerprint }) });
  expect(answer.status).toBe(200);
  const inspect = openMailbox(controlPath);
  try { expect(inspect.query("SELECT answer,actor FROM answers WHERE approval_id=?").get("approval-1")).toEqual({ answer: "continue", actor: "operator" }); expect(getAttention(inspect, "approval-item")?.state).toBe("open"); } finally { inspect.close(); }
});


test("hung and zombie API rows expose resume capability", async () => {
  const path = seedLedger();
  const db = new Database(path);
  db.run("INSERT INTO current VALUES ('local:pi:dead', 'writer-dead', 'idle', 'q5', 'stalled', 'agent', 10, ?, ?, ?)", [Date.now(), Date.now(), Date.now()]);
  db.close();
  const { base } = await runningServer(path);

  const hung = await (await fetch(`${base}/api/hung`)).json();
  expect(hung[0]).toHaveProperty("resume_capability");
  const zombie = await (await fetch(`${base}/api/zombie`)).json();
  expect(zombie.groups[0].rows[0]).toMatchObject({
    stable_id: "local:pi:dead",
    resume_capability: { resumable: false, state: "unknown", reason: "liveness_unknown" },
  });
});

test("POST resolve without server-side actor → 501, attention unchanged", async () => {
  delete process.env.OVERLOAD_ACTOR;
  const root = mkdtempSync(join(tmpdir(), "overload-noactor-")); roots.push(root);
  const controlPath = join(root, "control.db");
  const control = openControl(controlPath);
  const work = createWork(control, { title: "w", source: "test", contract: { objective: "decide", acceptance: [{ id: "a1", kind: "human", description: "done" }], non_goals: [], scope: { cwd: "/tmp" }, budget: {}, stop_conditions: [], decision_owner: "operator" } }, 100);
  const item = upsertAttention(control, { item_id: "noactor-item", work_id: work.work_id, state: "open", effect_state: "not_started", urgency: "inbox", conclusion: "decide", trigger: "t", impact: "i", recommendation: null, options: ["continue", "stop"], owner: "operator", expires_at: null, source_link: null, approval_id: null, consumer_owner: null, contract_revision: work.revision, decision_mode: "human_only", evidence: {} }, 100);
  const materialBefore = control.query("SELECT fingerprint,generation,computed_at FROM control_attention_material WHERE item_id=?").get(item.item_id);
  control.close();
  const { base } = await runningServer(seedLedger(), { controlPath });
  const res = await fetch(`${base}/api/attention/noactor-item/resolve`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ expected_revision: item.revision + 99, material_fingerprint: "sensitive-stale-identity", selected_option: "stop" }) });
  expect(res.status).toBe(501);
  const body = await res.json();
  expect(body.error).toBe("not_implemented");
  const inspect = openControl(controlPath);
  expect(getAttention(inspect, "noactor-item")).toMatchObject({ state: "open", effect_state: "not_started", revision: item.revision });
  expect(inspect.query("SELECT fingerprint,generation,computed_at FROM control_attention_material WHERE item_id=?").get(item.item_id)).toEqual(materialBefore);
  inspect.close();
});

test("POST resolve with server-side actor → 200", async () => {
  const root = mkdtempSync(join(tmpdir(), "overload-actor-ok-")); roots.push(root);
  const controlPath = join(root, "control.db");
  const control = openControl(controlPath);
  const work = createWork(control, { title: "w", source: "test", contract: { objective: "decide", acceptance: [{ id: "a1", kind: "human", description: "done" }], non_goals: [], scope: { cwd: "/tmp" }, budget: {}, stop_conditions: [], decision_owner: "operator" } }, 100);
  const item = upsertAttention(control, { item_id: "actorok-item", work_id: work.work_id, state: "open", effect_state: "not_started", urgency: "inbox", conclusion: "decide", trigger: "t", impact: "i", recommendation: null, options: ["continue", "stop"], owner: "operator", expires_at: null, source_link: null, approval_id: null, consumer_owner: null, contract_revision: work.revision, decision_mode: "human_only", evidence: {} }, 100);
  control.close();
  const { base } = await runningServer(seedLedger(), { controlPath, actor: "operator" });
  const decisionPackage = await (await fetch(`${base}/api/context/decision-package?item_id=actorok-item&work_id=${encodeURIComponent(work.work_id)}`)).json() as Record<string, unknown>;
  const res = await fetch(`${base}/api/attention/actorok-item/resolve`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ attention_revision: decisionPackage.attention_revision, material_fingerprint: decisionPackage.material_fingerprint, selected_option: "stop" }) });
  expect(res.status).toBe(200);
});

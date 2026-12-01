import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openMailbox } from "../decision-bot/mailbox";
import { activateGrant, createGrant, ensureSessionSecret } from "../decision-bot/permission-grants";
import { ensureAdapterSchema } from "../adapters/store";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queryArchive } from "../shared/queries";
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
  const resolvedControlPath = ("controlPath" in options && options.controlPath) ? options.controlPath : (process.env.OVERLOAD_ANSWERS_PATH ?? join(root, "control.db"));
  const server = startWebServer({ ledgerPath: path, controlPath: resolvedControlPath, orchestratorPath: join(root, "web-orchestrator.db"), spoolRoot: root, publishIntervalMs: 60_000, port: 0, ...options });
  servers.push(server);
  const token = readFileSync(join(resolvedControlPath, "..", "web.token"), "utf8").trim();
  const base = `http://127.0.0.1:${server.port}`;
  return { server, base, token, auth: { origin: base, authorization: `Bearer ${token}` } };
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
    const { base, auth } = await runningServer(path);
    const headers = auth;
    expect(await (await fetch(`${base}/api/closeout/done:pi:beta`, { method: "POST", headers })).json()).toEqual({ closed: true });
    expect(await (await fetch(`${base}/api/archive`)).json()).toContainEqual(expect.objectContaining({ stable_id: "done:pi:beta", origin: "agent", closed_out: true }));
    expect((await fetch(`${base}/api/closeout/missing`, { method: "POST", headers })).status).toBe(404);
  });

  test("rejects an answer without a registered actionable target", async () => {
    const path = seedLedger();
    const answerPath = join(roots[roots.length - 1], "answers.db");
    process.env.OVERLOAD_ANSWERS_PATH = answerPath;
    const { base, auth } = await runningServer(path);
    const id = "stable#writer#tool";
    const post = await fetch(`${base}/api/orchestrator/answer/${encodeURIComponent(id)}`, { method: "POST", headers: { ...auth, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ answer: "approve" }) });
    expect(post.status).toBe(400);
    expect((await fetch(`${base}/api/orchestrator/answer/${encodeURIComponent(id)}`)).status).toBe(404);
    expect((await fetch(`${base}/api/orchestrator/answer/${encodeURIComponent(id)}`, { method: "DELETE", headers: auth })).status).toBe(404);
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
    const { base, auth } = await runningServer(seedLedger(), async (input) => {
      target = input;
      return { opened: true };
    });
    const response = await fetch(`${base}/api/jump/req-1`, { method: "POST", headers: auth });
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
    const { base, auth } = await runningServer(path);
    const first = await fetch(`${base}/api/ack/req-1`, { method: "POST", headers: auth });
    expect(await first.json()).toEqual({ acked: true });
    const db = new Database(path, { readonly: true });
    expect(db.query("SELECT state FROM requests WHERE request_uid='req-1'").get()).toEqual({ state: "acked" });
    db.close();
    const second = await fetch(`${base}/api/ack/req-1`, { method: "POST", headers: auth });
    expect(await second.json()).toEqual({ acked: false });
  });

  describe("SEC-1: Origin/Host guard", () => {
    test("correct headers: POST /api/ack/<uid> succeeds and mutates state", async () => {
      const path = seedLedger();
      const { base, auth } = await runningServer(path);
      const response = await fetch(`${base}/api/ack/req-1`, { method: "POST", headers: { ...auth, host: new URL(base).host } });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ acked: true });
      const db = new Database(path, { readonly: true });
      expect(db.query("SELECT state FROM requests WHERE request_uid='req-1'").get()).toEqual({ state: "acked" });
      db.close();
    });

    test("spoofed Sec-Fetch-Site/Origin without operator token returns 403 and mutates nothing", async () => {
      const path = seedLedger();
      const { base } = await runningServer(path);
      const response = await fetch(`${base}/api/ack/req-1`, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin", host: new URL(base).host } });
      expect(response.status).toBe(403);
      const db = new Database(path, { readonly: true });
      expect(db.query("SELECT state FROM requests WHERE request_uid='req-1'").get()).toEqual({ state: "pending" });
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
    const resumeToken = readFileSync(join(root, "web.token"), "utf8").trim();
    for (const [stableId, { state, reason }] of Object.entries(expected)) {
      expect(sessions.find((row) => row.stable_id === stableId)?.resume_capability).toEqual({ resumable: false, state, reason });
      const response = await fetch(`${server.url}api/resume-session/${encodeURIComponent(stableId)}`, { method: "POST", headers: { origin, authorization: `Bearer ${resumeToken}` } });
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
});

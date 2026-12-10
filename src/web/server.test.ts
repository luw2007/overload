import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openControl } from "../control/store";
import { openMailbox } from "../decision-bot/mailbox";
import { activateGrant, createGrant, ensureSessionSecret } from "../decision-bot/permission-grants";
import { ensureAdapterSchema } from "../adapters/store";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queryArchive } from "../shared/queries";
import { issueExchangeTicket } from "./auth-tickets";
import { startWebServer, WEB_OPERATOR_COOKIE } from "./server";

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

async function runningServer(
  path: string,
  options: { controlPath?: string; policyPath?: string; actor?: string; localNoAuth?: boolean } = {},
) {
  const root = join(path, "..");
  writeFileSync(join(root, "host"), "local\n");
  const resolvedControlPath = options.controlPath ?? process.env.OVERLOAD_ANSWERS_PATH ?? join(root, "control.db");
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
  test("binds loopback and serves V2 4-tab workbench without Set-Cookie (INV-08)", async () => {
    const { server, base } = await runningServer(seedLedger());
    expect(server.hostname).toBe("127.0.0.1");
    for (const path of ["/", "/focus", "/topics", "/memory", "/governance"]) {
      const response = await fetch(`${base}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(response.headers.get("content-type")).toContain("text/html");
      const html = await response.text();
      expect(html).toContain('data-workbench="overload-v2"');
      expect(html).toContain("/v2/boot.js");
    }
    const bootJs = await fetch(`${base}/v2/boot.js`);
    expect(bootJs.status).toBe(200);
    expect(bootJs.headers.get("content-type")).toContain("javascript");
    expect((await fetch(`${base}/v2/..%2fpackage.json`)).status).toBe(400);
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

  test("auth exchange redeems single-use ticket into HttpOnly cookie and rejects replay", async () => {
    const ledger = seedLedger();
    const root = join(ledger, "..");
    const controlPath = join(root, "control.db");
    const { base } = await runningServer(ledger, { controlPath });
    const db = openControl(controlPath);
    const issued = issueExchangeTicket(db, { targetPath: "/focus", focusRef: "item-1" });
    db.close();

    const exchanged = await fetch(`${base}${issued.exchangePath}`, { redirect: "manual" });
    expect(exchanged.status).toBe(302);
    const setCookie = exchanged.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${WEB_OPERATOR_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    const cookieHeader = setCookie.split(";")[0]!;

    const replay = await fetch(`${base}${issued.exchangePath}`, { redirect: "manual" });
    expect(replay.status).toBe(401);

    const authed = await fetch(`${base}/api/plugins`, { headers: { cookie: cookieHeader } });
    expect(authed.status).toBe(200);
  });

  test("returns 410 Gone on retired /api/proactive/context", async () => {
    const { base, auth } = await runningServer(seedLedger());
    const res = await fetch(`${base}/api/proactive/context`, { headers: { authorization: auth.authorization } });
    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ error: "route_removed", replacement: "/api/v2/events/stream" });
  });

  test("GET /api/capabilities reports notifications and loopback web bind/port", async () => {
    const { server, base } = await runningServer(seedLedger());
    const res = await fetch(`${base}/api/capabilities`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      notifications: expect.any(Object),
      web: { available: true, bind: "127.0.0.1", port: server.port },
    });
  });

  test("pluginRoute requires operator auth and lists plugins", async () => {
    const { base, auth } = await runningServer(seedLedger());
    expect((await fetch(`${base}/api/plugins`)).status).toBe(401);
    const res = await fetch(`${base}/api/plugins`, { headers: { authorization: auth.authorization } });
    expect(res.status).toBe(200);
    const body = await res.json() as { plugins: unknown[] };
    expect(Array.isArray(body.plugins)).toBe(true);
  });

  describe("SEC-1: operator auth and Origin guard on V2 mutating routes", () => {
    test("unauthenticated POST returns 401; wrong Origin or cross-site returns 403", async () => {
      const { base, auth } = await runningServer(seedLedger());
      expect((await fetch(`${base}/api/v2/selection`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ key: "k", value: "v" }),
      })).status).toBe(401);

      expect((await fetch(`${base}/api/v2/selection`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://evil.example", authorization: auth.authorization },
        body: JSON.stringify({ key: "k", value: "v" }),
      })).status).toBe(403);

      expect((await fetch(`${base}/api/v2/selection`, {
        method: "POST",
        headers: { "content-type": "application/json", "sec-fetch-site": "cross-site", origin: base, authorization: auth.authorization },
        body: JSON.stringify({ key: "k", value: "v" }),
      })).status).toBe(403);
    });

    test("localNoAuth allows direct loopback requests without token while blocking cross-site/proxy/evil-origin", async () => {
      const { base } = await runningServer(seedLedger(), { localNoAuth: true });
      expect((await fetch(`${base}/api/plugins`)).status).toBe(200);
      expect((await fetch(`${base}/api/v2/selection/chips`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ panel: "focus", text: "hello" }),
      })).status).toBe(201);

      expect((await fetch(`${base}/api/plugins`, {
        headers: { "sec-fetch-site": "cross-site" },
      })).status).toBe(401);
      expect((await fetch(`${base}/api/plugins`, {
        headers: { "x-forwarded-for": "1.2.3.4" },
      })).status).toBe(401);
      expect((await fetch(`${base}/api/plugins`, {
        headers: { origin: "https://evil.example" },
      })).status).toBe(401);
      expect((await fetch(`${base}/api/v2/selection/chips`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify({ panel: "focus", text: "hello" }),
      })).status).toBe(401);
    });
  });
});

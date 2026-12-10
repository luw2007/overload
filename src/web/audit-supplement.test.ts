import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWork, getAttention, getWork, openControl, upsertAttention } from "../control/store";
import { loadWebConfig, startWebServer } from "./server";

const roots: string[] = [];
const servers: Array<{ stop(c?: boolean): void }> = [];
const SCHEMA_SQL = readFileSync(join(import.meta.dir, "../ingest/schema.sql"), "utf8");

afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  delete process.env.OVERLOAD_ANSWERS_PATH;
});

function seedLedger(): string {
  const root = mkdtempSync(join(tmpdir(), "overload-audit-"));
  roots.push(root);
  const path = join(root, "ledger.db");
  const db = new Database(path);
  db.exec(SCHEMA_SQL);
  db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ["remote:pi:alpha", "buildbox", "pi", "alpha", "agent", "/repo", "main", 1_700_000_000_000, 1_700_000_000_000]);
  db.run("INSERT INTO current VALUES ('remote:pi:alpha', 'writer', 'working', 'q5', 'turn_hung', 'agent', 9, 1_700_000_000_900, 1_700_000_000_900, 1_700_000_000_500)");
  db.run("INSERT INTO current VALUES ('done:pi:beta', 'writer', 'done', 'q2', NULL, 'agent', 2, 1_700_000_003_000, NULL, NULL)");
  db.run("INSERT INTO incidents VALUES (1, 'recon', 1_700_000_004_000, NULL, ?)", [JSON.stringify({ reason: "x" })]);
  db.run("INSERT INTO coverage_gaps VALUES (1, 'remote:pi:alpha', 'emitter', 1, 1_700_000_000_000, 1_700_000_000_000, 'missing_seq')");
  db.close();
  return path;
}

async function boot(path: string, controlPath?: string, policyPath?: string) {
  const root = join(path, "..");
  writeFileSync(join(root, "host"), "local\n");
  const resolvedControl = controlPath ?? join(root, "control.db");
  const server = startWebServer({ ledgerPath: path, controlPath: resolvedControl, policyPath, orchestratorPath: join(root, "orch.db"), spoolRoot: root, publishIntervalMs: 60_000, port: 0 });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  const token = readFileSync(join(resolvedControl, "..", "web.token"), "utf8").trim();
  return { server, base, token };
}

describe("WEB-01 loadWebConfig", () => {
  test("custom positive web_port wins; missing/invalid fall back to 4173", async () => {
    const root = mkdtempSync(join(tmpdir(), "overload-webcfg-"));
    roots.push(root);
    const good = join(root, "good.json");
    writeFileSync(good, JSON.stringify({ web_port: 9999 }));
    expect((await loadWebConfig(good)).web_port).toBe(9999);

    const missing = join(root, "does-not-exist.json");
    expect((await loadWebConfig(missing)).web_port).toBe(4173);

    const bad = join(root, "bad.json");
    writeFileSync(bad, JSON.stringify({ web_port: "not-a-number" }));
    expect((await loadWebConfig(bad)).web_port).toBe(4173);

    const zero = join(root, "zero.json");
    writeFileSync(zero, JSON.stringify({ web_port: 0 }));
    expect((await loadWebConfig(zero)).web_port).toBe(4173);
  });

  test("TCP port bounds keep server and extension configuration consistent", async () => {
    const root = mkdtempSync(join(tmpdir(), "overload-webcfg-bounds-"));
    roots.push(root);
    const path = join(root, "config.json");
    for (const web_port of [1, 65535]) {
      writeFileSync(path, JSON.stringify({ web_port }));
      expect((await loadWebConfig(path, { OVERLOAD_WEB_PORT: "5100" })).web_port).toBe(web_port);
    }
    for (const web_port of [65536, Number.MAX_SAFE_INTEGER]) {
      writeFileSync(path, JSON.stringify({ web_port }));
      expect((await loadWebConfig(path, { OVERLOAD_WEB_PORT: "5100" })).web_port).toBe(5100);
    }
  });

  // OVERLOAD_WEB_PORT used to be read by the adapter daemon alone, so exporting it and
  // expecting the dashboard to move silently did nothing. It is now the fallback between
  // config.json and the built-in default. config.json still wins: it is the only setting
  // the extension also honours when it resolves the control-plane port.
  test("OVERLOAD_WEB_PORT is the fallback when config.json sets no web_port", async () => {
    const root = mkdtempSync(join(tmpdir(), "overload-webcfg-"));
    roots.push(root);
    const missing = join(root, "does-not-exist.json");
    const empty = join(root, "empty.json");
    writeFileSync(empty, JSON.stringify({}));

    expect((await loadWebConfig(missing, { OVERLOAD_WEB_PORT: "5100" })).web_port).toBe(5100);
    expect((await loadWebConfig(empty, { OVERLOAD_WEB_PORT: "5100" })).web_port).toBe(5100);
  });

  test("config.json web_port wins over OVERLOAD_WEB_PORT", async () => {
    const root = mkdtempSync(join(tmpdir(), "overload-webcfg-"));
    roots.push(root);
    const good = join(root, "good.json");
    writeFileSync(good, JSON.stringify({ web_port: 9999 }));
    expect((await loadWebConfig(good, { OVERLOAD_WEB_PORT: "5100" })).web_port).toBe(9999);
  });

  test("an unusable OVERLOAD_WEB_PORT falls back to 4173 rather than crashing the listener", async () => {
    const root = mkdtempSync(join(tmpdir(), "overload-webcfg-"));
    roots.push(root);
    const missing = join(root, "does-not-exist.json");
    for (const raw of ["not-a-number", "0", "-1", "", "4870.5", "65536", String(Number.MAX_SAFE_INTEGER)]) {
      expect((await loadWebConfig(missing, { OVERLOAD_WEB_PORT: raw })).web_port).toBe(4173);
    }
    expect((await loadWebConfig(missing, {})).web_port).toBe(4173);
  });

  test("web_local_no_auth defaults false and honours config.json over OVERLOAD_WEB_LOCAL_NO_AUTH", async () => {
    const root = mkdtempSync(join(tmpdir(), "overload-webcfg-noauth-"));
    roots.push(root);
    const missing = join(root, "missing.json");
    const cfgTrue = join(root, "true.json");
    const cfgFalse = join(root, "false.json");
    writeFileSync(cfgTrue, JSON.stringify({ web_local_no_auth: true }));
    writeFileSync(cfgFalse, JSON.stringify({ web_local_no_auth: false }));

    expect((await loadWebConfig(missing, {})).web_local_no_auth).toBe(false);
    expect((await loadWebConfig(missing, { OVERLOAD_WEB_LOCAL_NO_AUTH: "1" })).web_local_no_auth).toBe(true);
    expect((await loadWebConfig(cfgTrue, { OVERLOAD_WEB_LOCAL_NO_AUTH: "0" })).web_local_no_auth).toBe(true);
    expect((await loadWebConfig(cfgFalse, { OVERLOAD_WEB_LOCAL_NO_AUTH: "1" })).web_local_no_auth).toBe(false);
  });

});

describe("WEB-03/04 SPA shell + static", () => {
  test("GET / returns the V2 SPA shell as text/html", async () => {
    const { base } = await boot(seedLedger());
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toContain('id="workbench-root"');
  });

  test("static assets serve with correct types and traversal is blocked", async () => {
    const { base } = await boot(seedLedger());
    const js = await fetch(`${base}/v2/boot.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    const css = await fetch(`${base}/static/styles.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
    const trap = await fetch(`${base}/static/..%2fpackage.json`);
    expect(trap.status).toBe(400);
  });
});

describe("WEB-08 capabilities", () => {
  test("GET /api/capabilities reports notifications + web bind/port", async () => {
    const { base } = await boot(seedLedger());
    const res = await fetch(`${base}/api/capabilities`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.web).toMatchObject({ available: true, bind: "127.0.0.1" });
    expect(typeof body.web.port).toBe("number");
    expect(body).toHaveProperty("notifications");
  });
});

describe("WEB-14 works list/create", () => {
  test("GET /api/works lists and POST creates a 201", async () => {
    const path = seedLedger();
    const ctrl = join(join(path, ".."), "control.db");
    const control = openControl(ctrl);
    createWork(control, { title: "existing", source: "test" });
    control.close();
    const { base, token } = await boot(path, ctrl);
    const list = await fetch(`${base}/api/works`, { headers: { authorization: `Bearer ${token}` } });
    expect(list.status).toBe(200);
    expect((await list.json()).length).toBe(1);

    const created = await fetch(`${base}/api/works`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ title: "new", source: "audit" }),
    });
    expect(created.status).toBe(201);
    const list2 = await (await fetch(`${base}/api/works`, { headers: { authorization: `Bearer ${token}` } })).json();
    expect(list2.length).toBe(2);
  });
});

describe("WEB-16/18 promote + attention ack/defer/feedback", () => {
  test("promote requires expected_revision", async () => {
    const path = seedLedger();
    const ctrl = join(join(path, ".."), "control.db");
    const control = openControl(ctrl);
    const work = createWork(control, { title: "p", source: "test" });
    control.close();
    const { base, token } = await boot(path, ctrl);
    const contract = { objective: "x", acceptance: [], non_goals: [], scope: {}, budget: {}, stop_conditions: [], decision_owner: "op" };
    const bad = await fetch(`${base}/api/works/${work.work_id}/promote`, {
      method: "POST", headers: { origin: base, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ expected_revision: 999, contract, reason: "r" }),
    });
    expect(bad.status).toBe(409);
  });

  test("attention ack/defer/feedback mutate via the route", async () => {
    const path = seedLedger();
    const ctrl = join(join(path, ".."), "control.db");
    const control = openControl(ctrl);
    const work = createWork(control, { title: "a", source: "test" });
    const item = upsertAttention(control, { item_id: "it-1", work_id: work.work_id, state: "open", effect_state: "not_started", urgency: "inbox", conclusion: "c", trigger: "t", impact: "i", recommendation: "r", options: ["a", "b"], owner: "op", expires_at: null, source_link: null, approval_id: null, consumer_owner: null, contract_revision: work.revision, decision_mode: "human_only", evidence: {} }, 1);
    control.close();
    const { base, token } = await boot(path, ctrl);
    const h = { origin: base, "content-type": "application/json", authorization: `Bearer ${token}` };
    function mkItem(id: string) {
      const c2 = openControl(ctrl);
      const it = upsertAttention(c2, { item_id: id, work_id: work.work_id, state: "open", effect_state: "not_started", urgency: "inbox", conclusion: "c", trigger: "t", impact: "i", recommendation: "r", options: ["a", "b"], owner: "op", expires_at: null, source_link: null, approval_id: null, consumer_owner: null, contract_revision: work.revision, decision_mode: "human_only", evidence: {} }, 1);
      c2.close();
      return it.revision;
    }
    const ackRev = mkItem("it-ack");
    const ack = await fetch(`${base}/api/attention/it-ack/ack`, { method: "POST", headers: h, body: JSON.stringify({ expected_revision: ackRev }) });
    expect(ack.status).toBe(200);

    const fbRev = mkItem("it-fb");
    const fb = await fetch(`${base}/api/attention/it-fb/feedback`, { method: "POST", headers: h, body: JSON.stringify({ expected_revision: fbRev, useful: true, reason: "helpful" }) });
    expect(fb.status).toBe(200);

    const deferRev = mkItem("it-defer");
    const defer = await fetch(`${base}/api/attention/it-defer/defer`, { method: "POST", headers: h, body: JSON.stringify({ expected_revision: deferRev, defer_until: 9_999_999_999_999 }) });
    expect(defer.status).toBe(200);
  });
});

describe("WEB-11 rules report over HTTP", () => {
  test("GET /api/rules returns the rules report shape", async () => {
    const path = seedLedger();
    const root = join(path, "..");
    const ctrl = join(root, "control.db");
    writeFileSync(join(root, "config.json"), JSON.stringify({ decision_bot: { enabled: true, model: "t", timeout_ms: 1000, max_output_bytes: 1024, rules: [] } }));
    const { base, token } = await boot(path, ctrl, join(root, "config.json"));
    const res = await fetch(`${base}/api/rules`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty("rules");
    expect(Array.isArray(body.rules)).toBe(true);
  });
});

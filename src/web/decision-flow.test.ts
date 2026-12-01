import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createWork, getAttention, getAttentionMaterial, getWork, upsertAttention } from "../control/store";
import { getTarget, openMailbox, registerTarget } from "../decision-bot/mailbox";
import { startWebServer } from "./server";

const roots: string[] = [];
const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const flowTokens = new Map<string, string>();

function fixture(linked = false, approvalId = "linked") {
  const root = mkdtempSync(join(tmpdir(), "overload-decision-flow-")); roots.push(root);
  writeFileSync(join(root, "host"), "local\n");
  const ledgerPath = join(root, "ledger.db"), controlPath = join(root, "control.db");
  const ledger = new Database(ledgerPath); ledger.exec(readFileSync(join(import.meta.dir, "../ingest/schema.sql"), "utf8")); ledger.close();
  const db = openMailbox(controlPath);
  const contract = { objective: "review scope", acceptance: [{ id: "a", kind: "human" as const, description: "owner reviews" }], non_goals: [], scope: { cwd: root }, budget: {}, stop_conditions: [], decision_owner: "owner" };
  const work = createWork(db, { title: "review", source: "test", contract });
  const target = linked ? registerTarget(db, { consumerOwner: "extension", approvalId, question: "approve?", options: ["approve", "deny"], effect: "runtime-native-answer", scope: {}, evidence: {}, expiresAt: Date.now() + 60000, workId: work.work_id, contractRevision: work.revision, decisionMode: "human_only" }) : null;
  const item = upsertAttention(db, { item_id: linked ? approvalId : "scope-card", work_id: work.work_id, state: "open", effect_state: "not_started", urgency: "now", conclusion: "review scope", trigger: "boundary changed", impact: "work waits", recommendation: null, options: linked ? ["approve", "deny"] : ["continue", "narrow", "stop"], owner: "owner", expires_at: null, source_link: null, approval_id: linked ? approvalId : null, consumer_owner: linked ? "extension" : null, contract_revision: work.revision, decision_mode: "human_only", evidence: target ? { target_version: target.targetVersion } : {} });
  db.close();
  function boot(actor = "owner") {
    const server = startWebServer({ ledgerPath, controlPath, orchestratorPath: join(root, "orch.db"), spoolRoot: root, actor, port: 0, publishIntervalMs: 60000 }); servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    flowTokens.set(base, readFileSync(join(root, "web.token"), "utf8").trim());
    return base;
  }
  return { root, ledgerPath, controlPath, contract, work, item, target, boot };
}

async function post(base: string, path: string, body: unknown) {
  const token = flowTokens.get(base);
  return fetch(base + path, { method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin", "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
}

// Execute the real app's routing, event handlers and decision submissions. Only the DOM shell is
// replaced; fetch still reaches the real loopback API and its decision package/contract guards.
function app(base: string, path = "/decide") {
  const token = flowTokens.get(base);
  const elements: Record<string, any> = {};
  const events = new Map<string, Array<(event: any) => void>>();
  const location = new URL(base + path);
  const element = (id: string) => elements[id] ??= { id, value: "", checked: false, hidden: false, open: false, innerHTML: "", textContent: "", closest() { return null; }, close() { this.open = false; }, showModal() { this.open = true; }, append() {}, setAttribute() {}, scrollIntoView() {}, focus() { document.activeElement = this; } };
  const document: any = { hidden: false, activeElement: null, getElementById: element, querySelectorAll: (selector: string) => selector === '[data-item-id]' ? [...element('main').innerHTML.matchAll(/data-item-id="([^"]+)"/g)].map(match => ({ ...element('row:' + match[1]), dataset: { itemId: match[1] } })) : [], querySelector: (selector: string) => element(selector), addEventListener: (name: string, listener: (event: any) => void) => events.set(name, [...events.get(name) ?? [], listener]), createElement: () => element("created") };
  const history = { replaceState(_a: unknown, _b: unknown, url: string) { location.href = new URL(url, base).href; }, pushState(_a: unknown, _b: unknown, url: string) { location.href = new URL(url, base).href; } };
  const window: any = { addEventListener() {}, scrollTo() {} };
  let frame = 0;
  const source = readFileSync(join(import.meta.dir, "static/app.js"), "utf8").replace(/  restoreRoute\(\);\s*\}\)\(\);\s*$/, "  globalThis.appTest = { state, restoreRoute, refresh, render, resolveItem, previewEditor, applyEditor, navigate };\n})();");
  const context: any = { document, window, location, history, URL, URLSearchParams, console, setInterval() {}, setTimeout() {}, requestAnimationFrame() { return ++frame; }, cancelAnimationFrame() {}, fetch: (path: string, options?: any) => fetch(new URL(path, base), { ...options, headers: { ...options?.headers, origin: base, "sec-fetch-site": "same-origin", ...(token ? { authorization: `Bearer ${token}` } : {}) } }) };
  runInNewContext(source, context);
  return { ...context.appTest, elements, element, document, location, fetch: context.fetch, setFetch(handler: typeof fetch) { context.fetch = handler; }, input(id: string, value: string) { const target = element(id); target.value = value; for (const listener of events.get("input") ?? []) listener({ target }); } };
}

test("narrow editor submits the reviewed material and successfully applies the contract", async () => {
  const f = fixture(), client = app(f.boot()); await client.restoreRoute();
  await client.resolveItem(f.item.item_id, "narrow");
  client.element("replacement").value = JSON.stringify({ ...f.contract, objective: "narrower scope" });
  client.element("reason").value = "reviewed boundary";
  await client.previewEditor(); client.element("approve-contract").checked = true;
  await client.applyEditor();
  const db = openMailbox(f.controlPath);
  try { expect(getWork(db, f.work.work_id)?.contract?.objective).toBe("narrower scope"); expect(getAttention(db, f.item.item_id)?.state).toBe("resolved"); } finally { db.close(); }
});

test("runtime card answer includes the observed revision and material", async () => {
  const f = fixture(true, "runtime:session:ask"), client = app(f.boot()); await client.restoreRoute();
  await client.resolveItem(f.item.item_id, "approve");
  const db = openMailbox(f.controlPath);
  try { expect(db.query("SELECT answer,actor FROM answers WHERE approval_id=?").get(f.item.item_id)).toEqual({ answer: "approve", actor: "owner" }); expect(getAttention(db, f.item.item_id)?.state).toBe("open"); } finally { db.close(); }
});

test("Manager item links preserve the target, reveal a quiet waiting card and expand it", async () => {
  const f = fixture(), db = openMailbox(f.controlPath);
  upsertAttention(db, { ...f.item, urgency: "inbox", expected_revision: f.item.revision }); db.close();
  const client = app(f.boot(), "/decide?item=scope-card");
  await client.restoreRoute();
  client.state.waits = [{ wait: { wait_id: "quiet", item_id: f.item.item_id, state: "watching" } }]; client.render();
  expect(client.location.search).toBe("?item=scope-card");
  expect(client.element("main").innerHTML).toContain('aria-expanded="true"');
  expect(client.element("main").innerHTML).toContain('<section aria-label="Inbox">');
  expect(client.document.activeElement?.dataset.itemId).toBe(f.item.item_id);
});

test("Manager draft survives blur, refresh and navigation", async () => {
  const f = fixture(), client = app(f.boot(), "/manager"); await client.restoreRoute();
  client.input("manager-text", "帮我判断这个范围\n保留这条草稿");
  client.document.activeElement = null; await client.refresh();
  expect(client.element("main").innerHTML).toContain("帮我判断这个范围\n保留这条草稿");
  await client.navigate("decide"); await client.navigate("manager");
  expect(client.element("main").innerHTML).toContain("帮我判断这个范围\n保留这条草稿");
});

test("linked mailbox answers enforce trusted owner and the current material before writing", async () => {
  const f = fixture(true), db = openMailbox(f.controlPath);
  const material = getAttentionMaterial(db, f.item.item_id)!;
  const basis = { item_id: f.item.item_id, attention_revision: f.item.revision, material_fingerprint: material.fingerprint, consumer_owner: "extension", answer: "approve", actor: "owner" };
  try {
    expect((await post(f.boot("intruder"), "/api/orchestrator/answer/linked", basis)).status).toBe(409);
    expect((await post(f.boot(""), "/api/orchestrator/answer/linked", basis)).status).toBe(501);
    expect(db.query("SELECT * FROM answers").all()).toEqual([]);
    const owner = f.boot();
    expect((await post(owner, "/api/orchestrator/answer/linked", { ...basis, material_fingerprint: "old-material" })).status).toBe(409);
    expect((await post(owner, "/api/orchestrator/answer/linked", { ...basis, attention_revision: f.item.revision + 1 })).status).toBe(409);
    expect(db.query("SELECT * FROM answers").all()).toEqual([]);
    expect((await post(owner, "/api/orchestrator/answer/linked", basis)).status).toBe(200);
    expect(db.query("SELECT answer,actor FROM answers").get()).toEqual({ answer: "approve", actor: "owner" });
    const target = getTarget(db, "extension", "linked")!;
    registerTarget(db, { ...target, targetVersion: "replacement-version", question: "different request" });
    expect((await post(owner, "/api/orchestrator/answer/linked", basis)).status).toBe(409);
  } finally { db.close(); }
});

test.each(["narrow", "defer", "stop", "continue"])("a native %s option stays an answer to the original ask", async option => {
  const f = fixture(true, "runtime:session:collision"), db = openMailbox(f.controlPath);
  const target = getTarget(db, "extension", f.item.item_id)!;
  const changed = registerTarget(db, { ...target, options: [option, "deny"], targetVersion: undefined });
  upsertAttention(db, { ...f.item, options: [option, "deny"], evidence: { target_version: changed.targetVersion }, expected_revision: f.item.revision }); db.close();
  const client = app(f.boot()); await client.restoreRoute(); await client.resolveItem(f.item.item_id, option);
  const inspect = openMailbox(f.controlPath);
  try { expect(inspect.query("SELECT answer FROM answers").get()).toEqual({ answer: option }); expect(getWork(inspect, f.work.work_id)?.revision).toBe(1); } finally { inspect.close(); }
});

test.each(["applying", "resolved", "superseded", "expired", "stopped-work", "unversioned"])("linked answer rejects %s decision state", async state => {
  const f = fixture(true), db = openMailbox(f.controlPath);
  if (state === "expired") db.run("UPDATE control_attention SET expires_at=? WHERE item_id=?", [Date.now() - 1000, f.item.item_id]);
  else if (state === "stopped-work") db.run("UPDATE control_works SET state='stopped' WHERE work_id=?", f.work.work_id);
  else if (state === "unversioned") db.run("UPDATE control_attention SET evidence='{}' WHERE item_id=?", f.item.item_id);
  else db.run("UPDATE control_attention SET state=? WHERE item_id=?", [state, f.item.item_id]);
  const fingerprint = getAttentionMaterial(db, f.item.item_id)!.fingerprint;
  try {
    expect((await post(f.boot(), "/api/orchestrator/answer/linked", { item_id: f.item.item_id, attention_revision: f.item.revision, material_fingerprint: fingerprint, consumer_owner: "extension", answer: "approve" })).status).toBe(409);
    expect(db.query("SELECT * FROM answers").all()).toEqual([]);
  } finally { db.close(); }
});

test("Now and Inbox retain their separate attention timing", async () => {
  const f = fixture(), db = openMailbox(f.controlPath);
  upsertAttention(db, { ...f.item, item_id: "later-card", urgency: "inbox", conclusion: "review later" }); db.close();
  const client = app(f.boot()); await client.restoreRoute();
  const html = client.element("main").innerHTML;
  expect(html.split('<section aria-label="Now">')[1].split('</section>')[0]).toContain('data-item-id="scope-card"');
  expect(html.split('<section aria-label="Now">')[1].split('</section>')[0]).not.toContain('data-item-id="later-card"');
  expect(html.split('<section aria-label="Inbox">')[1].split('</section>')[0]).toContain('data-item-id="later-card"');
});

test("a slow Tasks route cannot replace a newer Decide route", async () => {
  const f = fixture(), client = app(f.boot(), "/tasks");
  let release!: (response: Response) => void;
  const slow = new Promise<Response>(resolve => { release = resolve; });
  client.setFetch((path: any, options: any) => String(path).startsWith("/api/mgmt/works?") ? slow : client.fetch(path, options));
  const oldRoute = client.restoreRoute();
  await client.navigate("decide"); release(Response.json([])); await oldRoute;
  expect(client.location.pathname).toBe("/decide");
  expect(client.state.page).toBe("decide");
  expect(client.element("main").innerHTML).toContain("<h1>Decide</h1>");
});

test("Q1 diagnostics return to a linked Attention card instead of bypassing its decision review", async () => {
  const f = fixture(true), ledger = new Database(f.ledgerPath), now = Date.now();
  ledger.run("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?)", ["local:pi:linked", "local", "pi", "linked", "agent", f.root, "main", now, now]);
  ledger.run("INSERT INTO requests VALUES (?,?,?,?,?,?,'pending',?,NULL,?)", ["linked-request", "local:pi:linked", "writer", "emitter", "ask", "decision", now, JSON.stringify({ summary: "linked ask", options: ["approve", "deny"], approval_id: "linked", consumer_owner: "extension" })]);
  ledger.close();
  const base = f.boot(), rows = await (await fetch(base + "/api/q1")).json();
  expect(rows[0].decision_item_id).toBe(f.item.item_id);
  const client = app(base, "/agents"); await client.restoreRoute();
  expect(client.element("main").innerHTML).toContain('href="/decide?item=linked"');
  expect(client.element("main").innerHTML).not.toContain('class="btn primary answer"');
});

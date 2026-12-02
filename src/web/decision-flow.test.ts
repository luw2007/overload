import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWork, getAttentionMaterial, upsertAttention } from "../control/store";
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

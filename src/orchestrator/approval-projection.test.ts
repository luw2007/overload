import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWork, getAttention, getAttentionMaterial, upsertAttention } from "../control/store";
import { closeTarget, consumeDecision, getTarget, openMailbox, registerTarget, writeHumanAnswer } from "../decision-bot/mailbox";
import { startWebServer } from "../web/server";
import { requestApproval, repairApprovalIntents, type ApprovalGate } from "./approval";
import { AnomalyMonitor, repairAnomalyIntents } from "./anomaly-monitor";
import { SpoolWriter } from "./spool";
import { addTask, getTask, openStore } from "../control/store";

const producers = ["ready", "ci_anomaly", "confirm_stopped", "keep_held", "anomaly"] as const;
function fixture(producer: typeof producers[number]) {
  const root = mkdtempSync(join(tmpdir(), "approval-projection-"));
  writeFileSync(join(root, "host"), "local\n");
  const controlPath = join(root, "answers.db"), orchestratorPath = join(root, "orchestrator.db");
  const answers = openMailbox(controlPath), db = openStore(orchestratorPath), spool = new SpoolWriter(db, root);
  const work = createWork(answers, { title: "controlled task", source: "test", contract: {
    objective: "finish the task", acceptance: [{ id: "check", kind: "check", description: "checks pass" }],
    non_goals: [], scope: { repo: root }, budget: {}, stop_conditions: [], decision_owner: "owner",
  } });
  const task = addTask(db, "task", root, "a".repeat(40), Date.now(), { workId: work.work_id, contractRevision: work.revision });
  db.run("UPDATE tasks SET state='awaiting_human',attempt_id='attempt',worktree=? WHERE task_id=?", [root, task.task_id]);
  let approvalId: string, itemId: string;
  if (producer === "anomaly") {
    const oldPath = process.env.OVERLOAD_ANSWERS_PATH;
    process.env.OVERLOAD_ANSWERS_PATH = controlPath;
    try {
      const monitor = new AnomalyMonitor(db, spool, join(root, "ledger.db"), async () => ({ ok: true, stdout: "", stderr: "" }), root, root);
      monitor.projectCard(getTask(db, task.task_id)!, { kind: "fix_loop_exhausted", confidence: "machine", fingerprint: "failure", snapshot: null, blocked_invariant: null }, "stopped", Date.now());
    } finally {
      if (oldPath === undefined) delete process.env.OVERLOAD_ANSWERS_PATH; else process.env.OVERLOAD_ANSWERS_PATH = oldPath;
    }
    approvalId = itemId = `anomaly:${work.work_id}:fix_loop_exhausted:failure`;
  } else {
    approvalId = requestApproval(db, spool, task.task_id, producer as ApprovalGate, "Owner decision required", ["approve", "reject"], 60_000, answers);
    itemId = `orchestrator:${approvalId}`;
  }
  const servers: ReturnType<typeof startWebServer>[] = [];
  return {
    db, answers, approvalId, itemId, work,
    repair: () => producer === "anomaly" ? repairAnomalyIntents(db, answers) : repairApprovalIntents(db, answers),
    legacy() {
      const item = getAttention(answers, itemId)!;
      const { target_version, ...evidence } = item.evidence;
      return upsertAttention(answers, { ...item, evidence, expected_revision: item.revision });
    },
    async answer(actor = "owner", credentials?: { attention_revision: number; material_fingerprint: string }) {
      const item = getAttention(answers, itemId)!, material = getAttentionMaterial(answers, itemId)!;
      const server = startWebServer({ ledgerPath: join(root, "ledger.db"), controlPath, orchestratorPath, spoolRoot: root, actor, port: 0, publishIntervalMs: 60_000 });
      servers.push(server);
      const token = readFileSync(join(root, "web.token"), "utf8").trim();
      const base = `http://127.0.0.1:${server.port}`;
      return fetch(`${base}/api/orchestrator/answer/${encodeURIComponent(approvalId)}`, {
        method: "POST", headers: { origin: base, "sec-fetch-site": "same-origin", "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ item_id: itemId, answer: item.options[0], attention_revision: item.revision, material_fingerprint: material.fingerprint, ...credentials }),
      });
    },
    cleanup() { for (const server of servers) server.stop(true); spool.close(); answers.close(); db.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test.each(producers)("%s producer projects the target credential into its card and outbox", producer => {
  const f = fixture(producer);
  try {
    const item = getAttention(f.answers, f.itemId)!, target = getTarget(f.answers, "orchestrator", f.approvalId)!;
    expect(item.evidence.target_version).toBe(target.targetVersion);
    const rows = f.answers.query("SELECT payload FROM control_outbox WHERE item_id=? AND entity_version=? AND kind IN ('attention.created','attention.opened')").all(f.itemId, item.revision) as { payload: string }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(JSON.parse(row.payload).attention.evidence.target_version).toBe(target.targetVersion);
    expect(f.repair()).toBe(0);
    expect(getAttention(f.answers, f.itemId)?.revision).toBe(item.revision);
  } finally { f.cleanup(); }
});

test.each(producers)("%s producer can be answered by its owner through the real Web route", async producer => {
  const f = fixture(producer);
  try {
    expect((await f.answer("intruder")).status).toBe(409);
    expect(f.answers.query("SELECT * FROM answers WHERE approval_id=?").get(f.approvalId)).toBeNull();
    const response = await f.answer();
    expect({ status: response.status, body: await response.json() }).toEqual({ status: 200, body: { ok: true } });
    expect(f.answers.query("SELECT actor FROM answers WHERE approval_id=?").get(f.approvalId)).toEqual({ actor: "owner" });
  } finally { f.cleanup(); }
});

test.each(["ready", "anomaly"] as const)("%s cards with a stale target credential remain rejected", async producer => {
  const f = fixture(producer);
  try {
    const target = getTarget(f.answers, "orchestrator", f.approvalId)!;
    registerTarget(f.answers, { ...target, targetVersion: "newer-target", question: "A changed decision" });
    expect((await f.answer()).status).toBe(409);
    expect(f.answers.query("SELECT * FROM answers WHERE approval_id=?").get(f.approvalId)).toBeNull();
  } finally { f.cleanup(); }
});

test.each(producers)("%s already repaired legacy card receives its unchanged live credential once", async producer => {
  const f = fixture(producer);
  try {
    const legacy = f.legacy(), target = getTarget(f.answers, "orchestrator", f.approvalId)!;
    const oldCredentials = { attention_revision: legacy.revision, material_fingerprint: getAttentionMaterial(f.answers, f.itemId)!.fingerprint };
    expect(f.repair()).toBe(1);
    const updated = getAttention(f.answers, f.itemId)!;
    expect(updated.revision).toBe(legacy.revision + 1);
    expect(updated.evidence.target_version).toBe(target.targetVersion);
    expect(getTarget(f.answers, "orchestrator", f.approvalId)).toEqual(target);
    const table = producer === "anomaly" ? "anomaly_card_intents" : "approval_intents";
    const key = producer === "anomaly" ? "item_id" : "approval_id";
    const source = f.db.query(`SELECT control_event_id FROM ${table} WHERE ${key}=?`).get(f.approvalId) as { control_event_id: string };
    const event = f.answers.query("SELECT payload FROM control_outbox WHERE event_id=?").get(source.control_event_id) as { payload: string };
    expect(JSON.parse(event.payload).attention).toEqual(updated);
    expect(f.repair()).toBe(0);
    expect(getAttention(f.answers, f.itemId)?.revision).toBe(updated.revision);
    expect((await f.answer("owner", oldCredentials)).status).toBe(409);
    expect((await f.answer()).status).toBe(200);
  } finally { f.cleanup(); }
});

test.each(["ready", "anomaly"] as const)("%s legacy repair leaves consumed and terminal credentials untouched", producer => {
  const f = fixture(producer);
  try {
    const legacy = f.legacy(), target = getTarget(f.answers, "orchestrator", f.approvalId)!;
    expect(writeHumanAnswer(f.answers, "orchestrator", f.approvalId, target.options[0], "owner").ok).toBe(true);
    expect(consumeDecision(f.answers, { consumerOwner: "orchestrator", approvalId: f.approvalId, targetVersion: target.targetVersion,
      policyHash: "human_only", liveValid: () => true, policyValid: () => false })).toBeTruthy();
    const consumed = getTarget(f.answers, "orchestrator", f.approvalId)!;
    expect(f.repair()).toBe(0);
    expect(getAttention(f.answers, f.itemId)).toEqual(legacy);
    expect(getTarget(f.answers, "orchestrator", f.approvalId)).toEqual(consumed);
  } finally { f.cleanup(); }
});

test("pending approval replay compares canonical content, independent of object key order", () => {
  const f = fixture("ready");
  try {
    const target = getTarget(f.answers, "orchestrator", f.approvalId)!;
    f.db.run("UPDATE approval_intents SET repaired_at=NULL WHERE approval_id=?", f.approvalId);
    expect(f.repair()).toBe(1);
    expect(getTarget(f.answers, "orchestrator", f.approvalId)).toEqual(target);
    expect(getAttention(f.answers, f.itemId)?.evidence.target_version).toBe(target.targetVersion);
    expect(f.repair()).toBe(0);
  } finally { f.cleanup(); }
});

test.each(["ready", "anomaly"] as const)("%s legacy repair leaves closed target credentials untouched", producer => {
  const f = fixture(producer);
  try {
    const legacy = f.legacy();
    closeTarget(f.answers, "orchestrator", f.approvalId, "cancelled");
    const target = getTarget(f.answers, "orchestrator", f.approvalId)!;
    expect(f.repair()).toBe(0);
    expect(getAttention(f.answers, f.itemId)).toEqual(legacy);
    expect(getTarget(f.answers, "orchestrator", f.approvalId)).toEqual(target);
  } finally { f.cleanup(); }
});

for (const producer of ["ready", "anomaly"] as const) {
  test.each(["applying", "unknown"] as const)(`${producer} legacy repair does not replace a %s effect binding`, effect => {
    const f = fixture(producer);
    try {
      const legacy = f.legacy();
      const changed = upsertAttention(f.answers, { ...legacy, effect_state: effect, state: "applying", expected_revision: legacy.revision });
      const target = getTarget(f.answers, "orchestrator", f.approvalId)!;
      expect(f.repair()).toBe(0);
      expect(getAttention(f.answers, f.itemId)).toEqual(changed);
      expect(getTarget(f.answers, "orchestrator", f.approvalId)).toEqual(target);
    } finally { f.cleanup(); }
  });
  test.each(["question", "evidence", "attemptId"] as const)(`${producer} legacy repair refuses a conflicting target %s`, field => {
    const f = fixture(producer);
    try {
      const legacy = f.legacy(), target = getTarget(f.answers, "orchestrator", f.approvalId)!;
      const changed = registerTarget(f.answers, { ...target, targetVersion: "different-credential", [field]: field === "evidence" ? { changed: true } : "different" });
      expect(f.repair()).toBe(0);
      expect(getAttention(f.answers, f.itemId)).toEqual(legacy);
      expect(getTarget(f.answers, "orchestrator", f.approvalId)).toEqual(changed);
    } finally { f.cleanup(); }
  });
  test.each(["evidence", "options", "owner"] as const)(`${producer} legacy repair refuses conflicting card %s`, field => {
    const f = fixture(producer);
    try {
      const legacy = f.legacy();
      const changed = upsertAttention(f.answers, { ...legacy, [field]: field === "evidence" ? { changed: true } : field === "options" ? ["stop"] : "intruder", expected_revision: legacy.revision });
      expect(f.repair()).toBe(0);
      expect(getAttention(f.answers, f.itemId)).toEqual(changed);
    } finally { f.cleanup(); }
  });
}

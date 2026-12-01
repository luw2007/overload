import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { getTarget, openMailbox, registerTarget } from "../decision-bot/mailbox";
import { loadPolicy, proposePolicyCandidate } from "../decision-bot/policy";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWork, getAttention, getAttentionMaterial, getWork, openControl, upsertAttention } from "../control/store";
import { startWebServer } from "./server";

const roots: string[] = [];
const SCHEMA_SQL = readFileSync(join(import.meta.dir, "../ingest/schema.sql"), "utf8");
const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = [];
const originalHome = process.env.HOME;

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  delete process.env.OVERLOAD_ANSWERS_PATH;
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
});

function seedLedger(): string {
  const now = Date.now();
  const HOUR = 3_600_000;
  const t = (offset: number) => now - 25 * HOUR + offset;
  const root = mkdtempSync(join(tmpdir(), "overload-web-dec-"));
  roots.push(root);
  const path = join(root, "ledger.db");
  const db = new Database(path);
  db.exec(SCHEMA_SQL);
  db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ["remote:pi:alpha", "buildbox", "pi", "alpha", "agent", "/repo", "main", t(0), t(0)]);
  db.run("INSERT INTO current VALUES ('remote:pi:alpha', 'writer', 'working', 'q5', 'turn_hung', 'agent', 9, ?, ?, ?)", [t(9000), t(9000), t(5000)]);
  db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ["local:pi:dead", "local", "pi", "pi-session", "agent", "/repo/pi", "main", t(100), t(100)]);
  db.close();
  return path;
}

async function runningServer(path: string, options: { controlPath?: string; policyPath?: string; actor?: string } = {}) {
  const root = join(path, "..");
  writeFileSync(join(root, "host"), "local\n");
  const resolvedControlPath = options.controlPath ?? process.env.OVERLOAD_ANSWERS_PATH ?? join(root, "control.db");
  const server = startWebServer({ ledgerPath: path, controlPath: resolvedControlPath, orchestratorPath: join(root, "web-orchestrator.db"), spoolRoot: root, publishIntervalMs: 60_000, port: 0, ...options });
  servers.push(server);
  const token = readFileSync(join(resolvedControlPath, "..", "web.token"), "utf8").trim();
  const base = `http://127.0.0.1:${server.port}`;
  return { server, base, token, auth: { origin: base, authorization: `Bearer ${token}` } };
}

describe("web decision and orchestrator answer API", () => {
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
      const { server, token } = await runningServer(seedLedger());
      const base = `http://127.0.0.1:${server.port}`;
      const response = await fetch(`${base}/api/orchestrator/answer/test-approval-1`, {
        method: "POST",
        headers: { origin: base, host: `127.0.0.1:${server.port}`, "content-type": "application/json", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", authorization: `Bearer ${token}` },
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
      const { server, token } = await runningServer(seedLedger());
      const base = `http://127.0.0.1:${server.port}`;
      const response = await fetch(`${base}/api/orchestrator/answer/test-approval-4`, {
        method: "POST",
        headers: { origin: base, host: `127.0.0.1:${server.port}`, "content-type": "application/json", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", authorization: `Bearer ${token}` },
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
      const { server, token } = await runningServer(seedLedger());
      const base = `http://127.0.0.1:${server.port}`;
      const response = await fetch(`${base}/api/orchestrator/answer/test-approval-5`, {
        method: "POST",
        headers: { origin: base, host: `127.0.0.1:${server.port}`, "content-type": "application/json", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", authorization: `Bearer ${token}` },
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
      const { server, token } = await runningServer(seedLedger());
      const base = `http://127.0.0.1:${server.port}`;
      const response = await fetch(`${base}/api/orchestrator/answer/test-approval-6`, {
        method: "POST",
        headers: { origin: base, host: `127.0.0.1:${server.port}`, "content-type": "application/json", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", authorization: `Bearer ${token}` },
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
  const { base, auth } = await runningServer(seedLedger(), { controlPath, actor: "operator" });
  const inbox = await (await fetch(`${base}/api/attention/inbox`)).json();
  expect(inbox).toHaveLength(1);
  const decisionPackage = await (await fetch(`${base}/api/context/decision-package?item_id=item-1&work_id=${encodeURIComponent(work.work_id)}`)).json() as Record<string, unknown>;
  const selected = await fetch(`${base}/api/attention/item-1/resolve`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ attention_revision: decisionPackage.attention_revision, material_fingerprint: decisionPackage.material_fingerprint, selected_option: "stop" }) });
  expect(selected.status).toBe(200);
  const inspect = openControl(controlPath); const event = inspect.query("SELECT detail FROM control_attention_events WHERE item_id=? AND kind='applying'").get("item-1") as {detail:string}; expect(JSON.parse(event.detail).selected_option).toBe("stop"); expect(getWork(inspect, work.work_id)?.state).toBe("stopped"); inspect.close();
  const stale = await fetch(`${base}/api/attention/item-1/resolve`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ attention_revision: decisionPackage.attention_revision, material_fingerprint: decisionPackage.material_fingerprint, selected_option: "continue" }) });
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
  const root=mkdtempSync(join(tmpdir(),"overload-narrow-web-"));roots.push(root);const controlPath=join(root,"control.db"),control=openControl(controlPath);const work=createWork(control,{title:"scope",source:"test"});const item=upsertAttention(control,{item_id:"narrow-item",work_id:work.work_id,state:"open",effect_state:"not_started",urgency:"inbox",conclusion:"scope",trigger:"change",impact:"work",recommendation:"narrow",options:["continue","narrow","stop"],owner:"operator",expires_at:null,source_link:null,approval_id:null,consumer_owner:null,contract_revision:work.revision,decision_mode:"human_only",evidence:{} });control.close();const {base,auth}=await runningServer(seedLedger(),{controlPath,actor:"operator"});const response=await fetch(`${base}/api/attention/narrow-item/resolve`,{method:"POST",headers:{...auth,"content-type":"application/json"},body:JSON.stringify({expected_revision:item.revision,selected_option:"narrow"})});expect(response.status).toBe(400);const inspect=openControl(controlPath);expect(getAttention(inspect,"narrow-item")?.state).toBe("open");inspect.close();
});

test("approval-linked option writes human answer and leaves attention open", async () => {
  const root = mkdtempSync(join(tmpdir(), "overload-approval-web-")); roots.push(root);
  const controlPath = join(root, "control.db"), control = openMailbox(controlPath);
  const work = createWork(control, { title: "approve", source: "test" });
  const target = registerTarget(control, { consumerOwner: "extension", approvalId: "approval-1", question: "continue?", options: ["continue", "stop"], effect: "write", scope: { gate: "action" }, evidence: {}, expiresAt: Date.now() + 60000, decisionMode: "human_only" });
  const item = upsertAttention(control, { item_id: "approval-item", work_id: work.work_id, state: "open", effect_state: "not_started", urgency: "inbox", conclusion: "approve", trigger: "gate", impact: "wait", recommendation: "continue", options: ["continue", "stop"], owner: "operator", expires_at: Date.now() + 60000, source_link: null, approval_id: "approval-1", consumer_owner: "extension", contract_revision: work.revision, decision_mode: "human_only", evidence: { target_version: target.targetVersion } });
  const fingerprint = getAttentionMaterial(control, item.item_id)!.fingerprint;
  control.close();
  const { base, auth } = await runningServer(seedLedger(), { controlPath, actor: "operator" });
  const answer = await fetch(`${base}/api/orchestrator/answer/approval-1`, { method: "POST", headers: { ...auth, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify({ answer: "continue", consumer_owner: "extension", attention_revision: item.revision, material_fingerprint: fingerprint }) });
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
  const { base, auth } = await runningServer(seedLedger(), { controlPath });
  const res = await fetch(`${base}/api/attention/noactor-item/resolve`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ expected_revision: item.revision + 99, material_fingerprint: "sensitive-stale-identity", selected_option: "stop" }) });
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
  const { base, auth } = await runningServer(seedLedger(), { controlPath, actor: "operator" });
  const decisionPackage = await (await fetch(`${base}/api/context/decision-package?item_id=actorok-item&work_id=${encodeURIComponent(work.work_id)}`)).json() as Record<string, unknown>;
  const res = await fetch(`${base}/api/attention/actorok-item/resolve`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ attention_revision: decisionPackage.attention_revision, material_fingerprint: decisionPackage.material_fingerprint, selected_option: "stop" }) });
  expect(res.status).toBe(200);
});

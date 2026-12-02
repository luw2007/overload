import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeTarget, consumeDecisionResult, openMailbox, registerTarget, writeHumanAnswer } from "../decision-bot/mailbox";
import { CARDKIT_MAX_CONTENT_BYTES, utf8ByteLength } from "./feishu-cardkit";
import { AdapterService } from "./service";
import { flushProgressOp } from "./service-progress";
import { recordRuntimeEventOp } from "./service-runtime";
import { getProgress } from "./progress";
import type {
 AgentRuntime,
 ChannelAdapter,
 ChannelMessage,
 DeliveryReceipt,
 ProgressMessage,
 RuntimeEvent,
 SessionHandle,
} from "./types";

const T0 = 1_700_000_000_000;
const ADDRESS = { instanceId: "fake", tenantId: "t", chatId: "oc_1", rootMessageId: "om_root" };

// A fake channel that records every progress call and lets a test script the next receipts.
function harness(opts: { silent?: (id: string) => boolean; streamingProgress?: boolean } = {}) {
 const db = openMailbox(join(mkdtempSync(join(tmpdir(), "progress-")), "control.db"));
 let clock = T0;
 const creates: ProgressMessage[] = [];
 const patches: { messageId: string; message: ProgressMessage; at: number }[] = [];
 const sent: ChannelMessage[] = [];
 const script = { create: [] as DeliveryReceipt[], patch: [] as DeliveryReceipt[] };
 let seq = 0;
 const channel: ChannelAdapter = {
  kind: "fake",
  instanceId: "fake",
  capabilities: { update: true, actions: true, ...(opts.streamingProgress ? { streamingProgress: true } : {}) },
  async start() {},
  async stop() {},
  async send(m) {
   sent.push(m);
   return { state: "sent", messageId: "m-" + sent.length };
  },
  async createProgress(m) {
   creates.push(m);
   return script.create.shift() ?? { state: "sent", messageId: "card-" + creates.length, ...(opts.streamingProgress ? { cardId: "cid-1", cardSequence: 0 } : {}) };
  },
  async updateProgress(messageId, m) {
   patches.push({ messageId, message: m, at: clock });
   return script.patch.shift() ?? { state: "sent", messageId, ...(opts.streamingProgress ? { cardId: m.cardId, cardSequence: ++seq } : {}) };
  },
 };
 const handle = (sessionId: string): SessionHandle => ({
  reference: { runtimeKind: "test", sessionId, ownerId: "o", cwd: "/" },
  events: { async *[Symbol.asyncIterator]() { await Promise.withResolvers<void>().promise; } },
  async submit(t) { return { state: "accepted", commandId: t.turnId }; },
  async cancel(id) { return { state: "rejected", commandId: id }; },
  async close() {},
 });
 const runtime: AgentRuntime = {
  kind: "test",
  capabilities: { restore: false, answer: false, steer: false },
  async start(r) { return handle(r.sessionId); },
  async connect(r) { return handle(r.sessionId); },
 };
 const make = () =>
  new AdapterService(db, { runtime, channels: [channel], cwd: "/", authorize: () => "o", now: () => clock, silentTurn: opts.silent });
 let service = make();
 let n = 0;
 const turn = (id: string, state = "running") => {
  const cid = "c-" + id;
  db.run("INSERT INTO conversations(id,binding_key,address,owner_id,session_reference,created_at) VALUES(?,?,?,?,?,?)", [
   cid, "b-" + id, JSON.stringify(ADDRESS), "o",
   JSON.stringify({ runtimeKind: "test", sessionId: "s-" + id, ownerId: "o", cwd: "/" }), T0,
  ]);
  db.run("INSERT INTO conversation_turns(id,conversation_id,sequence,text,state,created_at) VALUES(?,?,?,?,?,?)", [id, cid, 1, "SECRET user text", state, T0]);
  return cid;
 };
 const tool = (id: string, kind: "tool_started" | "tool_finished", name = "read") =>
  service.recordRuntimeEvent("c-" + id, { eventId: "e" + ++n, sessionId: "s-" + id, turnId: id, kind, toolName: name } as RuntimeEvent);
 const finish = (id: string, kind: "completed" | "failed" = "completed") =>
  service.recordRuntimeEvent("c-" + id, { eventId: "e" + ++n, sessionId: "s-" + id, turnId: id, kind, text: "done" } as RuntimeEvent);
 const output = (id: string, text: string) =>
  service.recordRuntimeEvent("c-" + id, { eventId: "e" + ++n, sessionId: "s-" + id, turnId: id, kind: "output", text } as RuntimeEvent);
 return {
  db, channel, creates, patches, sent, script, turn, tool, finish, output,
  get service() { return service; },
  restart: () => { service = make(); },
  at: (ms: number) => { clock = T0 + ms; },
  tick: () => service.tick(),
  row: (id: string) => getProgress(db, id)!,
 };
}

// Non-E2E mailbox fixture: no Feishu, model, callback or approval API is invoked.
function bindActionGate(h: { db: Database }, turnId: string, id: string, expiresAt = T0 + 60_000) {
 const target = registerTarget(h.db, {
  consumerOwner: "extension", approvalId: id, question: "Run the action?",
  options: ["approve", "deny"], effect: "tool", scope: { gate: "action" }, evidence: {}, expiresAt,
 });
 h.db.run("INSERT INTO approval_channel_bindings VALUES('extension',?,?,?,?,?,'active',?)", [
  id, target.targetVersion, "s-" + turnId, turnId, "tool-" + id, T0,
 ]);
 return target;
}

test("AdapterService progress projects unexecuted expired, denied and cancelled action gates", async () => {
 for (const outcome of ["expired", "denied", "cancelled"] as const) {
  const h = harness();
  h.turn("t1");
  const target = bindActionGate(h, "t1", "gate", outcome === "expired" ? T0 + 15_000 : T0 + 60_000);
  h.at(10_000);
  await h.tick();
  expect(h.creates.at(-1)?.title).toBe("正在处理");
  if (outcome === "denied") {
   expect(writeHumanAnswer(h.db, "extension", "gate", "deny", "fixture", T0 + 11_000, target.targetVersion)).toEqual({ ok: true, gateEpoch: 1, targetVersion: target.targetVersion });
   expect(consumeDecisionResult(h.db, {
    consumerOwner: "extension", approvalId: "gate", targetVersion: target.targetVersion,
    policyHash: "fixture", now: T0 + 12_000, liveValid: () => true, policyValid: () => false,
   }).ok).toBe(true);
  } else if (outcome === "cancelled") closeTarget(h.db, "extension", "gate", "cancelled");
  h.finish("t1");
  h.at(20_000);
  await h.tick();
  expect(h.patches.at(-1)?.message.title).toBe("已结束，审批未通过");
  expect(JSON.parse(h.row("t1").desired_view_json!).terminal).toBe(true);
  expect(h.patches.at(-1)?.message.text).toContain("对应操作没有执行");
  expect(h.row("t1").sent_version).toBe(h.row("t1").desired_version);
  h.db.close();
 }
});

test("AdapterService progress keeps approved and ordinary completions, but any failed gate wins over approval", async () => {
 for (const gates of [[], ["approve"], ["approve", "expired"], ["expired", "approve"]] as const) {
  const h = harness();
  h.turn("t1");
  const targets = gates.map((kind, index) => ({ kind, target: bindActionGate(h, "t1", `gate-${index}`, kind === "expired" ? T0 + 15_000 : T0 + 60_000) }));
  h.at(10_000);
  await h.tick();
  for (const { kind, target } of targets) if (kind === "approve") {
   expect(writeHumanAnswer(h.db, "extension", target.approvalId, "approve", "fixture", T0 + 11_000, target.targetVersion)).toEqual({ ok: true, gateEpoch: 1, targetVersion: target.targetVersion });
   expect(consumeDecisionResult(h.db, {
    consumerOwner: "extension", approvalId: target.approvalId, targetVersion: target.targetVersion,
    policyHash: "fixture", now: T0 + 12_000, liveValid: () => true, policyValid: () => false,
   }).ok).toBe(true);
  }
  h.finish("t1");
  h.at(20_000);
  await h.tick();
  const expected = gates.includes("expired") ? "已结束，审批未通过" : "已完成";
  expect(h.patches.at(-1)?.message.title).toBe(expected);
  expect(h.row("t1").sent_version).toBe(h.row("t1").desired_version);
  h.db.close();
 }
});

test("AdapterService progress applies denied > cancelled > expired independent of gate order", async () => {
 for (const [order, expected] of [
  [["denied", "expired"], "审批已被拒绝"],
  [["expired", "denied"], "审批已被拒绝"],
  [["cancelled", "expired"], "审批已取消"],
  [["expired", "cancelled"], "审批已取消"],
  [["cancelled", "denied"], "审批已被拒绝"],
  [["denied", "cancelled"], "审批已被拒绝"],
 ] as const) {
  const h = harness();
  h.turn("t1");
  const targets = order.map((kind, index) => ({ kind, target: bindActionGate(h, "t1", `gate-${index}`, kind === "expired" ? T0 + 15_000 : T0 + 60_000) }));
  h.at(10_000);
  await h.tick();
  for (const { kind, target } of targets) {
   if (kind === "cancelled") closeTarget(h.db, "extension", target.approvalId, "cancelled");
   else if (kind === "denied") {
    expect(writeHumanAnswer(h.db, "extension", target.approvalId, "deny", "fixture", T0 + 11_000, target.targetVersion)).toEqual({ ok: true, gateEpoch: 1, targetVersion: target.targetVersion });
    expect(consumeDecisionResult(h.db, {
     consumerOwner: "extension", approvalId: target.approvalId, targetVersion: target.targetVersion,
     policyHash: "fixture", now: T0 + 12_000, liveValid: () => true, policyValid: () => false,
    }).ok).toBe(true);
   }
  }
  h.finish("t1");
  h.at(20_000);
  await h.tick();
  expect(h.patches.at(-1)?.message.title).toBe("已结束，审批未通过");
  expect(h.patches.at(-1)?.message.text).toContain(expected);
  expect(h.patches.at(-1)?.message.text).toContain("对应操作没有执行");
  h.db.close();
 }
});

test("one card for a whole turn; intermediate activity collapses into the latest snapshot", async () => {
 const h = harness();
 h.turn("t1");
 h.at(5_000);
 await h.tick();
 expect(h.creates).toHaveLength(0); // under 10s: no card
 for (let i = 0; i < 10; i++) { h.tool("t1", "tool_started"); h.tool("t1", "tool_finished"); }
 h.at(10_000);
 await h.tick();
 expect(h.creates).toHaveLength(1);
 expect(h.creates[0].address.rootMessageId).toBe("om_root");
 expect(h.creates[0].deliveryUuid).toBe(h.row("t1").create_uuid);
 expect(h.creates[0].text).toContain("已完成 10 个工具");
 // 20 more events inside the 5s gap: one desired view, nothing sent yet.
 const before = h.row("t1").desired_version;
 for (let i = 0; i < 10; i++) { h.tool("t1", "tool_started"); h.tool("t1", "tool_finished"); }
 h.at(12_000);
 await h.tick();
 expect(h.patches).toHaveLength(0);
 expect(h.row("t1").desired_version).toBe(before + 1);
 h.at(15_000);
 await h.tick();
 expect(h.patches).toHaveLength(1);
 expect(h.patches[0].message.text).toContain("已完成 20 个工具");
 expect(h.row("t1").sent_version).toBe(h.row("t1").desired_version);
 // same hash: another tick sends nothing
 h.at(16_000);
 await h.tick();
 expect(h.patches).toHaveLength(1);
 // terminal: result message plus a final PATCH, still one card
 h.finish("t1");
 h.at(17_000);
 await h.tick();
 expect(h.creates).toHaveLength(1);
 expect(h.patches.at(-1)!.message.title).toBe("已完成");
 expect(h.sent.map((m) => m.text)).toEqual(["done"]);
 for (const text of [...h.creates, ...h.patches.map((p) => p.message)].map((m) => m.title + m.text))
  expect(text).not.toContain("SECRET");
});

test("state transitions send after 1s, plain activity waits 5s", async () => {
 const h = harness();
 h.turn("t1");
 h.at(10_000);
 await h.tick();
 h.tool("t1", "tool_started");
 h.at(12_000);
 await h.tick();
 expect(h.patches).toHaveLength(0); // same state (running), 2s < 5s
 h.at(15_000);
 await h.tick();
 expect(h.patches).toHaveLength(1);
 h.finish("t1");
 h.at(15_500);
 await h.tick();
 expect(h.patches).toHaveLength(1); // terminal, but 0.5s < 1s
 h.at(16_000);
 await h.tick();
 expect(h.patches).toHaveLength(2);
});

test("stale view is sent without waiting for the 5s gap", async () => {
 const h = harness();
 h.turn("t1");
 h.at(10_000);
 await h.tick();
 h.at(15_000);
 h.tool("t1", "tool_started"); // activity at 15s
 h.at(20_000);
 await h.tick(); // patch at 20s
 h.at(135_000); // 120s idle
 await h.tick();
 const last = h.patches.at(-1)!;
 expect(last.message.title).toBe("疑似卡住");
 // stale right after a previous send (<5s) is not delayed by the activity gap
 expect(h.row("t1").view_state).toBe("stale");
});

test("global budget: 20 turns → 2 progress calls per second; results and decisions are not blocked", async () => {
 const h = harness();
 for (let i = 0; i < 20; i++) h.turn("t" + i);
 h.turn("done");
 h.finish("done"); // enqueues a result delivery
 h.at(10_000);
 await h.tick();
 expect(h.creates).toHaveLength(2);
 expect(h.sent.map((m) => m.text)).toEqual(["done"]); // result went out despite the exhausted budget
 await h.tick(); // same instant: window still full
 expect(h.creates).toHaveLength(2);
 h.at(10_500);
 await h.tick();
 expect(h.creates).toHaveLength(2);
 h.at(11_000);
 await h.tick();
 expect(h.creates).toHaveLength(4);
});

test("429 backs off by retryAfterMs; transient failures stop after 4 attempts", async () => {
 const h = harness();
 h.turn("t1");
 h.at(10_000);
 await h.tick();
 h.tool("t1", "tool_started");
 h.script.patch.push({ state: "retryable", reason: "rate_limited", retryAfterMs: 20_000 });
 h.at(15_000);
 await h.tick();
 expect(h.patches).toHaveLength(1);
 expect(h.row("t1").next_at).toBe(T0 + 35_000);
 h.at(34_000);
 await h.tick();
 expect(h.patches).toHaveLength(1);
 h.script.patch.push(
  { state: "retryable", reason: "not_connected" },
  { state: "retryable", reason: "not_connected" },
  { state: "retryable", reason: "not_connected" },
 );
 for (let t = 35_000, i = 0; i < 12; i++, t += 70_000) { h.at(t); await h.tick(); }
 const attempts = h.patches.length - 1; // minus the 429 one
 expect(h.row("t1").degraded).toBe(1);
 expect(h.patches.length).toBeLessThanOrEqual(4);
 expect(attempts).toBeGreaterThan(0);
});

test("message_not_found degrades the card; the final result is still sent", async () => {
 const h = harness();
 h.turn("t1");
 h.at(10_000);
 await h.tick();
 h.tool("t1", "tool_started");
 h.script.patch.push({ state: "failed", reason: "message_not_found" });
 h.at(15_000);
 await h.tick();
 expect(h.row("t1").degraded).toBe(1);
 h.finish("t1");
 h.at(20_000);
 await h.tick();
 expect(h.patches).toHaveLength(1); // no more progress calls
 expect(h.sent.map((m) => m.text)).toEqual(["done"]);
 expect(h.creates).toHaveLength(1);
});

test("unknown create degrades without a second card or plain-text fallback", async () => {
 const h = harness();
 h.turn("t1");
 h.script.create.push({ state: "unknown", reason: "timeout" });
 h.at(10_000);
 await h.tick();
 expect(h.row("t1")).toMatchObject({ create_state: "unknown", degraded: 1 });
 h.tool("t1", "tool_started");
 for (const ms of [20_000, 40_000]) { h.at(ms); await h.tick(); }
 expect(h.creates).toHaveLength(1);
 expect(h.patches).toHaveLength(0);
 expect(h.sent).toHaveLength(0);
 h.finish("t1");
 h.at(50_000);
 await h.tick();
 expect(h.sent.map((m) => m.text)).toEqual(["done"]);
});

test("a retryable create (server confirmed not created) is retried a limited number of times", async () => {
 const h = harness();
 h.turn("t1");
 h.script.create.push({ state: "retryable", reason: "rate_limited", retryAfterMs: 3_000 });
 h.at(10_000);
 await h.tick();
 expect(h.row("t1").create_state).toBe("none");
 h.at(12_000);
 await h.tick();
 expect(h.creates).toHaveLength(1);
 h.at(13_000);
 await h.tick();
 expect(h.creates).toHaveLength(2);
 expect(h.row("t1").create_state).toBe("sent");
});

test("PATCH cap: after 60 only the terminal PATCH goes out", async () => {
 const h = harness();
 h.turn("t1");
 h.at(10_000);
 await h.tick();
 h.db.run("UPDATE channel_progress SET patch_count=60 WHERE turn_id='t1'");
 h.tool("t1", "tool_started");
 h.at(20_000);
 await h.tick();
 expect(h.patches).toHaveLength(0);
 h.finish("t1");
 h.at(30_000);
 await h.tick();
 expect(h.patches).toHaveLength(1);
 expect(h.patches[0].message.title).toBe("已完成");
 h.at(60_000);
 await h.tick();
 expect(h.patches).toHaveLength(1);
});

test("a version that advances during the PATCH is not confirmed by it", async () => {
 const h = harness();
 h.turn("t1");
 h.at(10_000);
 await h.tick();
 h.tool("t1", "tool_started");
 const original = h.service.config.channels[0].updateProgress!;
 h.service.config.channels[0].updateProgress = async (id, m) => {
  h.tool("t1", "tool_finished"); // activity lands while the PATCH is in flight
  h.service.projectProgressViews();
  return original(id, m);
 };
 h.at(15_000);
 await h.tick();
 const row = h.row("t1");
 expect(row.desired_version).toBeGreaterThan(row.sent_version);
 h.service.config.channels[0].updateProgress = original;
 h.at(20_000);
 await h.tick();
 expect(h.row("t1").sent_version).toBe(h.row("t1").desired_version);
 expect(h.patches.at(-1)!.message.text).toContain("已完成 1 个工具");
});

test("silent turn never gets a card", async () => {
 const h = harness({ silent: () => true });
 h.turn("t1");
 h.at(30_000);
 await h.tick();
 expect(h.creates).toHaveLength(0);
});

test("turn already final at 10s: no card", async () => {
 const h = harness();
 h.turn("t1");
 h.finish("t1");
 h.at(10_000);
 await h.tick();
 expect(h.creates).toHaveLength(0);
 expect(h.sent).toHaveLength(1);
});

test("late tool event cannot turn a final card back into running", async () => {
 const h = harness();
 h.turn("t1");
 h.at(10_000);
 await h.tick();
 h.finish("t1");
 h.at(12_000);
 await h.tick();
 const version = h.row("t1").desired_version;
 h.tool("t1", "tool_started");
 h.at(20_000);
 await h.tick();
 expect(h.row("t1")).toMatchObject({ view_state: "completed", desired_version: version });
 expect(h.patches.at(-1)!.message.title).toBe("已完成");
});

test("restart: create in flight becomes unknown/degraded and is never re-created", async () => {
 const h = harness();
 h.turn("t1");
 h.at(10_000);
 h.service.projectProgressViews();
 h.db.run("UPDATE channel_progress SET create_state='sending',attempts=1 WHERE turn_id='t1'");
 h.restart();
 await h.service.start();
 expect(h.row("t1")).toMatchObject({ create_state: "unknown", degraded: 1 });
 h.at(30_000);
 await h.tick();
 expect(h.creates).toHaveLength(0);
});

test("restart: running turn with a lost owner becomes unknown and its card is closed out", async () => {
 const h = harness();
 h.turn("t1");
 h.at(10_000);
 await h.tick();
 h.db.run("DELETE FROM runtime_ownership");
 h.restart();
 await h.service.start();
 h.at(20_000);
 await h.tick();
 expect(h.db.query("SELECT state,reason FROM conversation_turns WHERE id='t1'").get()).toEqual({ state: "unknown", reason: "owner_lost_before_receipt" });
 expect(h.patches.at(-1)!.message.title).toBe("结果未知");
 expect(h.row("t1").sent_version).toBe(h.row("t1").desired_version);
});

test("restart: completed turn whose last PATCH never went out gets its terminal PATCH", async () => {
 const h = harness();
 h.turn("t1");
 h.at(10_000);
 await h.tick();
 h.finish("t1");
 // the process died before the terminal view was even projected
 h.restart();
 await h.service.start();
 h.at(20_000);
 await h.tick();
 expect(h.creates).toHaveLength(1);
 expect(h.patches.at(-1)!.message.title).toBe("已完成");
});

test("streamingProgress: first output creates card before 10s, streams deltas at 500ms, and terminal closes without duplicate result", async () => {
 const h = harness({ streamingProgress: true });
 h.turn("t1");
 h.output("t1", "Hello ");
 h.at(200);
 await h.tick();
 expect(h.creates).toHaveLength(1);
 expect(h.creates[0].outputText).toBe("Hello ");
 expect(h.row("t1")).toMatchObject({ card_id: "cid-1", card_sequence: 0, streamed_output_len: 6 });

 h.output("t1", "world");
 h.at(400);
 await h.tick();
 expect(h.patches).toHaveLength(0);

 h.at(700);
 await h.tick();
 expect(h.patches).toHaveLength(1);
 expect(h.patches[0].message).toMatchObject({ outputText: "Hello world", cardId: "cid-1", cardSequence: 0 });
 expect(h.row("t1")).toMatchObject({ card_sequence: 1, streamed_output_len: 11 });

 h.finish("t1");
 h.at(2_000);
 await h.tick();
 expect(h.patches).toHaveLength(2);
 expect(h.patches[1].message).toMatchObject({ terminal: true, outputText: "done", cardId: "cid-1", cardSequence: 1 });
 expect(h.sent).toHaveLength(0);
});

test("streamingProgress: terminal update degradation enqueues fallback result delivery", async () => {
 const h = harness({ streamingProgress: true });
 h.turn("t1");
 h.output("t1", "partial");
 h.at(200);
 await h.tick();
 expect(h.creates).toHaveLength(1);

 h.finish("t1");
 h.script.patch.push({ state: "failed", reason: "message_not_found" });
 h.at(2_000);
 await h.tick();
 expect(h.row("t1").degraded).toBe(1);
 await h.service.flush();
 expect(h.sent.map((m) => m.text)).toEqual(["done"]);
});

test("streamingProgress: trailing scheduleFlush fires for throttled delta and gateBlocked preserves streamed output", async () => {
 const h = harness({ streamingProgress: true });
 h.turn("t1");
 h.output("t1", "streamed part ");
 h.at(200);
 await h.tick();
 expect(h.creates).toHaveLength(1);

 h.output("t1", "tail");
 h.at(350);
 const scheduled: number[] = [];
 await flushProgressOp({
  db: h.db,
  channels: [h.channel],
  clock: () => 350,
  progressCalls: [],
  progressLast: new Map([["t1", { at: 200, state: "running" }]]),
  isStopping: () => false,
  scheduleFlush: (ms) => scheduled.push(ms),
 });
 expect(scheduled).toEqual([350]);

 h.db.run("UPDATE conversation_turns SET state='blocked' WHERE id='t1'");
 recordRuntimeEventOp(
  h.db,
  undefined,
  () => 500,
  "c-t1",
  { eventId: "ev-gate-done", sessionId: "s-t1", turnId: "t1", kind: "completed" },
  () => true,
 );
 const row = h.db.query("SELECT output FROM conversation_turns WHERE id='t1'").get() as { output: string };
 expect(row.output).toBe("streamed part tail");
});

test("streamingProgress: terminal output >28k chars caps primary card and enqueues idempotent overflow deliveries", async () => {
 const h = harness({ streamingProgress: true });
 h.turn("t1");
 const longText = Array.from({ length: 800 }, (_, i) => `line ${i} ` + "x".repeat(40)).join("\n");
 expect(utf8ByteLength(longText)).toBeGreaterThan(CARDKIT_MAX_CONTENT_BYTES);
 h.output("t1", longText);
 h.at(200);
 await h.tick();

 h.service.recordRuntimeEvent("c-t1", {
  eventId: "ev-long-done",
  sessionId: "s-t1",
  turnId: "t1",
  kind: "completed",
 });
 h.at(2_000);
 await h.tick();
 expect(h.patches).toHaveLength(1);
 expect(utf8ByteLength(h.patches[0].message.outputText!)).toBeLessThanOrEqual(CARDKIT_MAX_CONTENT_BYTES);
 expect(h.patches[0].message.outputText).toContain("剩余内容已续发在下方");

 await h.service.flush();
 expect(h.sent.length).toBeGreaterThanOrEqual(1);
 const overflowRows = h.db
  .query("SELECT business_key FROM channel_deliveries WHERE business_key LIKE 'overflow:t1:%'")
  .all() as { business_key: string }[];
 expect(overflowRows.length).toBe(h.sent.length);
});

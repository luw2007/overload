import { expect, test } from "bun:test";
import { getTarget, openMailbox, registerTarget } from "../decision-bot/mailbox";
import { createWork, getAttention, getAttentionMaterial, projectAttentionMaterial, upsertAttention } from "../control/store";
import { canonicalWriteTarget } from "../extension/overload";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AdapterService } from "./service";
import { Database } from "bun:sqlite";
import { startWebServer } from "../web/server";
import type {
 AgentRuntime,
 SessionHandle,
 ChannelAdapter,
 ChannelEvent,
 ChannelMessage,
 SessionReference,
 RuntimePolicy,
} from "./types";
function harness() {
 const root = mkdtempSync(join(tmpdir(), "adapter-core-")),
  db = openMailbox(join(root, "control.db"));
 const submitted: string[] = [],
  sent: ChannelMessage[] = [],
  handles = new Map<string, SessionHandle>();
 const runtime: AgentRuntime = {
  kind: "test",
  capabilities: { restore: false, answer: true, steer: false },
  async start(r) {
   const handle: SessionHandle = {
    reference: { ...r, runtimeKind: "test" },
    events: {
     async *[Symbol.asyncIterator]() {
      await Promise.withResolvers<void>().promise;
     },
    },
    async submit(t) {
     submitted.push(t.turnId);
     return { state: "accepted", commandId: t.turnId };
    },
    async cancel(id) {
     return { state: "rejected", commandId: id };
    },
    async answer(id) {
     return { state: "accepted", commandId: id };
    },
    async close() {},
   };
   handles.set(r.sessionId, handle);
   return handle;
  },
  async connect(r) {
   const h = handles.get(r.sessionId);
   if (!h) throw new Error("not owned");
   return h;
  },
 };
 const channel: ChannelAdapter = {
  kind: "test",
  instanceId: "channel-one",
  capabilities: { update: true, actions: true },
  async start() {},
  async stop() {},
  async send(m) {
   sent.push(m);
   return {
    state: "sent",
    messageId: m.replaceMessageId ?? "message-" + sent.length,
   };
  },
 };
 const service = new AdapterService(db, {
  runtime,
  channels: [channel],
  cwd: root,
  authorize: (i) => (i.userId === "owner" ? "operator" : null),
 });
 const event = (id: string, chatId = "chat"): ChannelEvent => ({
  kind: "message",
  eventId: id,
  identity: { instanceId: "channel-one", tenantId: "tenant", userId: "owner" },
  address: { instanceId: "channel-one", tenantId: "tenant", chatId },
  messageId: id,
  text: "question " + id,
  receivedAt: Date.now(),
 });
 return {
  root,
  db,
  service,
  event,
  submitted,
  sent,
  runtime,
  channel,
  async close() {
   await service.stop();
   db.close();
   rmSync(root, { recursive: true, force: true });
  },
 };
}
test("commands reply through delivery queue and do not create turns", async () => {
 const h = harness();
 try {
  h.service.config.allowedModels = ["openai/gpt-5", "anthropic/claude"];
  await h.service.accept({ ...h.event("help"), text: "/help" });
  await h.service.accept({ ...h.event("model"), text: "/model" });
  await h.service.accept({ ...h.event("status"), text: "/model status" });
  await h.service.accept({ ...h.event("provider"), text: "/model openai" });
  await h.service.accept({ ...h.event("unknown"), text: "/model unknown" });
  await h.service.accept({ ...h.event("set"), text: "/model openai/gpt-5" });
  await h.service.tick();
  expect(
   h.db.query("SELECT count(*) AS count FROM conversation_turns").get(),
  ).toEqual({ count: 0 });
  expect(h.db.query("SELECT provider,model FROM conversations").get()).toEqual({
   provider: "openai",
   model: "gpt-5",
  });
  expect(h.sent.map((message) => message.text)).toEqual([
   "/help：查看帮助\n/new：保留历史；下一条普通消息启动全新运行时\n/model、/model status：查看当前生效模型\n/model <provider>：列出该 provider 可用模型\n/model <provider>/<model>：设置下次全新运行时模型\n/cancel：取消当前运行\n/next <指令>：将后续指令加入优先插队队列（/next clear 清空）；个人记忆/目标/专题/提醒直接用自然语言对话\n可用模型：openai/gpt-5、anthropic/claude",
   "当前生效模型：default",
   "当前生效模型：default",
   "openai 可用模型：openai/gpt-5",
   "unknown 没有配置模型。",
   "下次运行模型：openai/gpt-5",
  ]);
 } finally {
  await h.close();
 }
});
test("new closes owned runtime and preserves turns", async () => {
 const h = harness();
 try {
  await h.service.accept(h.event("first"));
  await h.service.tick();
  h.db.run("UPDATE conversation_turns SET state='completed'");
  await h.service.accept({ ...h.event("new"), text: "/new" });
  await h.service.tick();
  expect(
   h.db.query("SELECT session_reference FROM conversations").get(),
  ).toEqual({ session_reference: null });
  expect(
   h.db.query("SELECT count(*) AS count FROM conversation_turns").get(),
  ).toEqual({ count: 1 });
  expect(
   h.db.query("SELECT count(*) AS count FROM runtime_ownership").get(),
  ).toEqual({ count: 0 });
 } finally {
  await h.close();
 }
});
test("queued turns restore a stopped runtime and submit only once", async () => {
 const h = harness();
 try {
  await h.service.start();
  await h.service.accept(h.event("first"));
  await h.service.tick();
  const c = h.db.query("SELECT id,session_reference FROM conversations").get() as { id: string; session_reference: string };
  const reference = JSON.parse(c.session_reference) as SessionReference;
  h.service.recordRuntimeEvent(c.id, {
   eventId: "first-complete", sessionId: reference.sessionId,
   turnId: h.submitted[0], kind: "completed", text: "done",
  });
  await h.service.accept(h.event("second"));
  await h.service.stop();
  const resumed = new AdapterService(h.db, {
   runtime: h.runtime, channels: [h.channel], cwd: h.root,
   authorize: (identity) => identity.userId === "owner" ? "operator" : null,
  });
  let restores = 0;
  Object.assign(h.runtime, {
   capabilities: { restore: true, answer: true, steer: false },
   async connect() { throw new Error("runtime_not_live"); },
   async restore(_reference: SessionReference, _policy: RuntimePolicy) { restores++; return await this.start(reference); },
  });
  await resumed.start();
  await resumed.tick();
  expect(restores).toBe(1);
  expect(h.submitted).toHaveLength(2);
  expect(h.db.query("SELECT sequence,state FROM conversation_turns ORDER BY sequence").all()).toEqual([
   { sequence: 1, state: "completed" },
   { sequence: 2, state: "running" },
  ]);
  await resumed.stop();
 } finally {
  await h.close();
 }
});

test("a slow thread does not block another thread in the same chat", async () => {
 const h = harness();
 const started = Promise.withResolvers<void>();
 const release = Promise.withResolvers<void>();
 const secondSubmitted = Promise.withResolvers<void>();
 const originalStart = h.runtime.start.bind(h.runtime);
 h.runtime.start = async (request) => {
  const conversation = h.db.query("SELECT binding_key FROM conversations WHERE id=?").get(request.ownerId) as { binding_key: string };
  if (JSON.parse(conversation.binding_key)[3] === "thread-one") {
   started.resolve();
   await release.promise;
   return originalStart(request);
  }
  const handle = await originalStart(request);
  const originalSubmit = handle.submit.bind(handle);
  handle.submit = async (turn) => {
   const receipt = await originalSubmit(turn);
   secondSubmitted.resolve();
   return receipt;
  };
  return handle;
 };
 try {
  await h.service.accept({ ...h.event("first"), address: { ...h.event("first").address, threadId: "thread-one" } });
  await h.service.accept({ ...h.event("second"), address: { ...h.event("second").address, threadId: "thread-two" } });
  const tick = h.service.tick();
  await started.promise;
  await secondSubmitted.promise;
  expect(h.submitted).toContain(h.db.query("SELECT id FROM conversation_turns WHERE source_message_id='second'").get()?.id);
  release.resolve();
  await tick;
  expect(h.submitted).toHaveLength(2);
 } finally {
  release.resolve();
  await h.close();
 }
});

test("message acceptance does not wait for a slow reaction", async () => {
 const h = harness();
 const release = Promise.withResolvers<void>();
 try {
  h.channel.addReaction = async () => {
   await release.promise;
   return "reaction-id";
  };
  h.channel.removeReaction = async () => {};
  await h.service.start();
  const outcome = await Promise.race([
   h.service.accept(h.event("fast-ack")).then(() => "accepted"),
   Bun.sleep(100).then(() => "blocked"),
  ]);
  expect(outcome).toBe("accepted");
  expect(h.db.query("SELECT text FROM conversation_turns WHERE source_message_id='fast-ack'").get()).toEqual({
   text: "question fast-ack",
  });
 } finally {
  release.resolve();
  await h.service.tick();
  await h.close();
 }
});

test("new rejects unresolved runtime states", async () => {
 const h = harness();
 try {
  await h.service.accept(h.event("first"));
  await h.service.tick();
  for (const state of [
   "submitting",
   "running",
   "blocked",
   "cancelling",
   "unknown",
  ]) {
   h.db.run("UPDATE conversation_turns SET state=?", [state]);
   await h.service.accept({ ...h.event("new-" + state), text: "/new" });
  }
  await h.service.tick();
  expect(h.sent.map((message) => message.text)).toEqual([
   "当前运行未结束，不能新建会话。",
   "当前运行未结束，不能新建会话。",
   "当前运行未结束，不能新建会话。",
   "当前运行未结束，不能新建会话。",
   "当前运行未结束，不能新建会话。",
  ]);
  expect(
   h.db.query("SELECT session_reference FROM conversations").get(),
  ).toEqual({ session_reference: expect.any(String) });
 } finally {
  await h.close();
 }
});
test("requester authorization may submit text but cannot decide cards", async () => {
 const h = harness();
 try {
  const requester = {
   ...h.event("requester"),
   identity: {
    instanceId: "channel-one",
    tenantId: "tenant",
    userId: "requester",
   },
  };
  h.service.config.authorize = (i) =>
   i.userId === "requester"
    ? { ownerId: "operator", role: "requester" }
    : "operator";
  await h.service.accept(requester);
  expect(h.db.query("SELECT text FROM conversation_turns").get()).toEqual({
   text: "question requester",
  });
  await expect(
   h.service.accept({
    kind: "decision",
    eventId: "decision",
    identity: requester.identity,
    address: requester.address,
    messageId: "card",
    receivedAt: Date.now(),
    itemId: "missing",
    revision: 1,
    materialFingerprint: "unauthorized-material",
    answer: "approve",
   }),
  ).rejects.toThrow("decision_owner_mismatch");
 } finally {
  await h.close();
 }
});

test("delivery uuid is stable across retry and terminal results reply to their source", async () => {
 const h = harness();
 try {
  let attempts = 0;
  h.channel.send = async (message) => {
   h.sent.push(message);
   return ++attempts === 1
    ? { state: "retryable", reason: "rate_limited" }
    : { state: "sent", messageId: "sent" };
  };
  await h.service.start();
  await h.service.accept(h.event("source"));
  await h.service.tick();
  const c = h.db
   .query("SELECT id,session_reference FROM conversations")
   .get() as { id: string; session_reference: string };
  const reference = JSON.parse(c.session_reference) as SessionReference;
  h.service.recordRuntimeEvent(c.id, {
   eventId: "done",
   sessionId: reference.sessionId,
   turnId: h.submitted[0],
   kind: "completed",
   text: "done",
  });
  await h.service.tick();
  h.db.run("UPDATE channel_deliveries SET next_at=0 WHERE state='retryable'");
  await h.service.tick();
  const deliveries = h.sent.filter((message) => message.text === "done");
  expect(deliveries).toHaveLength(2);
  expect(deliveries[0].deliveryUuid).toBe(deliveries[1].deliveryUuid);
  expect(deliveries[0].deliveryUuid!.length).toBeLessThanOrEqual(50);
  expect(deliveries[0]).toMatchObject({
   replyTo: "source",
   importance: "important",
   terminal: true,
  });
 } finally {
  await h.close();
 }
});

test("terminal completion before reaction acknowledgement converges to DONE", async () => {
 const h = harness();
 try {
  const reactions: string[] = [];
  let attempts = 0;
  h.channel.addReaction = async (_messageId, emoji) => {
   reactions.push(emoji);
   if (emoji === "GoGoGo" && ++attempts === 1)
    throw new Error("transient reaction failure");
   return emoji === "GoGoGo" ? "reaction-id" : "done-id";
  };
  h.channel.removeReaction = async (_messageId, reactionId) => {
   reactions.push("remove:" + reactionId);
  };
  await h.service.start();
  await h.service.accept(h.event("source"));
  await h.service.tick();
  const conversation = h.db
   .query("SELECT id,session_reference FROM conversations")
   .get() as { id: string; session_reference: string };
  const reference = JSON.parse(
   conversation.session_reference,
  ) as SessionReference;
  h.service.recordRuntimeEvent(conversation.id, {
   eventId: "done-before-ack",
   sessionId: reference.sessionId,
   turnId: h.submitted[0],
   kind: "completed",
  });
  await h.service.tick();
  expect(reactions).toEqual(["GoGoGo", "GoGoGo", "DONE", "remove:reaction-id"]);
  expect(
   h.db.query("SELECT reaction_state FROM conversation_turns").get(),
  ).toEqual({ reaction_state: "done" });
 } finally {
  await h.close();
 }
});

test("duplicate messages execute once and same conversation serializes turns", async () => {
 const f = harness();
 try {
  await f.service.start();
  await f.service.accept(f.event("one"));
  await f.service.tick();
  await f.service.accept(f.event("one"));
  await f.service.accept(f.event("two"));
  await f.service.tick();
  expect(f.submitted).toHaveLength(1);
  const c = f.db
   .query("SELECT id,session_reference FROM conversations")
   .get() as { id: string; session_reference: string };
  const ref = JSON.parse(c.session_reference) as SessionReference;
  f.service.recordRuntimeEvent(c.id, {
   eventId: "done1",
   sessionId: ref.sessionId,
   turnId: f.submitted[0],
   kind: "completed",
   text: "first result",
  });
  await f.service.tick();
  expect(f.submitted).toHaveLength(2);
  expect(f.db.query("SELECT COUNT(*) n FROM conversations").get()).toEqual({
   n: 1,
  });
  expect(f.sent[0].text).toBe("first result");
 } finally {
  await f.close();
 }
});
test("generic channel decisions resolve with trusted revision and material tokens", async () => {
 const h = harness();
 try {
  await h.service.start();
  await h.service.accept(h.event("one"));
  const conversation = h.db.query("SELECT id FROM conversations").get();
  if (!conversation || typeof conversation !== "object" || !("id" in conversation)
   || typeof conversation.id !== "string") throw new Error("missing conversation");
  const work = createWork(h.db, {
   title: "generic decision",
   source: "test",
   contract: {
    objective: "choose",
    acceptance: [{ id: "check", kind: "check", description: "choice applied" }],
    non_goals: [],
    scope: { cwd: h.root },
    budget: {},
    stop_conditions: [],
    decision_owner: "operator",
   },
  });
  h.db.run("UPDATE conversations SET work_id=? WHERE id=?", [work.work_id, conversation.id]);
  const item = upsertAttention(h.db, {
   item_id: "generic", work_id: work.work_id, state: "open", effect_state: "not_started", urgency: "inbox",
   conclusion: "Continue?", trigger: "choice", impact: "work changes", recommendation: "continue",
   options: ["continue", "stop"], owner: "operator", expires_at: null, source_link: null,
   approval_id: null, consumer_owner: null, contract_revision: work.revision, decision_mode: "human_only", evidence: {},
  });
  projectAttentionMaterial(h.db, item.item_id, {
   risk: item.impact,
   decision: item.conclusion,
   option_effects: item.options.map((option) => ({ option, effect: option })),
   decisive_evidence: [],
   validity: { expires_at: null, expired: false },
   consequence: item.impact,
  });
  const materialFingerprint = getAttentionMaterial(h.db, item.item_id)!.fingerprint;
  h.db.run("INSERT INTO channel_card_bindings(item_id,conversation_id,message_id,last_revision,material_fingerprint) VALUES(?,?,?,?,?)", [item.item_id, conversation.id, "card-generic", item.revision, materialFingerprint]);
  const input = h.event("choose");
  await h.service.accept({ ...input, messageId: "card-generic", kind: "decision", itemId: item.item_id, revision: item.revision, materialFingerprint, answer: "continue" });
  expect(getAttention(h.db, item.item_id)).toMatchObject({ state: "resolved", effect_state: "succeeded" });
  expect(h.db.query("SELECT COUNT(*) n FROM channel_inbound WHERE event_id='choose'").get()).toEqual({ n: 1 });
 } finally {
  await h.close();
 }
});

test("unknown fences queued work and owner rejection does not persist event", async () => {
 const f = harness();
 try {
  await f.service.start();
  const evil = {
   ...f.event("evil"),
   identity: {
    instanceId: "channel-one",
    tenantId: "tenant",
    userId: "intruder",
   },
  };
  await expect(f.service.accept(evil)).rejects.toThrow("unauthorized");
  await f.service.accept(f.event("one"));
  await f.service.tick();
  const c = f.db
   .query("SELECT id,session_reference FROM conversations")
   .get() as { id: string; session_reference: string };
  const ref = JSON.parse(c.session_reference) as SessionReference;
  f.service.recordRuntimeEvent(c.id, {
   eventId: "lost",
   sessionId: ref.sessionId,
   turnId: f.submitted[0],
   kind: "unknown",
  });
  await f.service.accept(f.event("two"));
  await f.service.tick();
  expect(f.submitted).toHaveLength(1);
  expect(f.db.query("SELECT COUNT(*) n FROM channel_inbound").get()).toEqual({
   n: 2,
  });
 } finally {
  await f.close();
 }
});
test("native approval projects success but keeps independent human acceptance visible", async () => {
 const f = harness();
 try {
  await f.service.start();
  await f.service.accept(f.event("one"));
  await f.service.tick();
  const c = f.db
   .query("SELECT id,session_reference FROM conversations")
   .get() as { id: string; session_reference: string };
  const ref = JSON.parse(c.session_reference) as SessionReference;
  f.service.recordRuntimeEvent(c.id, {
   eventId: "blocked",
   sessionId: ref.sessionId,
   turnId: f.submitted[0],
   kind: "blocked",
   requestId: "q",
   requestMethod: "confirm",
   options: ["yes", "no"],
   text: "Proceed?",
  });
  await f.service.tick();
  const card = f.sent.find((m) => m.decision);
  expect(card?.decision?.options).toEqual(["yes", "no"]);
  const cardMessage = (
   f.db
    .query("SELECT message_id FROM channel_card_bindings WHERE item_id=?")
    .get(card!.decision!.itemId) as { message_id: string }
  ).message_id;
  const input = f.event("approve");
  await f.service.accept({
   ...input,
   messageId: cardMessage,
   kind: "decision",
   itemId: card!.decision!.itemId,
   revision: card!.decision!.revision,
   materialFingerprint: card!.decision!.materialFingerprint,
   answer: "yes",
  });
  await f.service.tick();
  f.service.recordRuntimeEvent(c.id, {
   eventId: "done",
   sessionId: ref.sessionId,
   turnId: f.submitted[0],
   kind: "completed",
   text: "verified",
  });
  await f.service.tick();
  const updates = f.sent.filter((m) => m.decision);
  expect(updates.at(-1)?.replaceMessageId).toBeTruthy();
  expect(updates.at(-1)?.decision?.state).toBe("Applying");
  expect(
   f.db
    .query(
     "SELECT message_id,last_revision,last_state,material_fingerprint FROM channel_card_bindings WHERE item_id=?",
    )
    .get(card!.decision!.itemId),
  ).toEqual({
   message_id: updates.at(-1)?.replaceMessageId,
   last_revision: updates.at(-1)?.decision?.revision,
   last_state: "Applying",
   material_fingerprint: updates.at(-1)?.decision?.materialFingerprint,
  });
  expect(f.db.query("SELECT COUNT(*) n FROM decision_receipts").get()).toEqual({
   n: 1,
  });
  const attentionRow = f.db.query("SELECT state,effect_state,evidence FROM control_attention WHERE item_id=?")
   .get(card!.decision!.itemId);
  expect(attentionRow).toMatchObject({ state: "applying", effect_state: "succeeded" });
  if (!attentionRow || typeof attentionRow !== "object" || !("evidence" in attentionRow)
   || typeof attentionRow.evidence !== "string") throw new Error("missing attention evidence");
  const evidence = JSON.parse(attentionRow.evidence) as Record<string, unknown>;
  expect(evidence.remaining_responsibility).toBe("Operator reviews returned execution evidence");
  expect(evidence.occurred_effects).toEqual([
   expect.objectContaining({ kind: "q", state: "succeeded", evidence: expect.objectContaining({ runtime_event: "done" }) }),
  ]);
  expect(evidence.effect_projection).toMatchObject({
   receipt_id: expect.any(String),
   tool_call_id: "q",
   state: "succeeded",
   audit_link: expect.objectContaining({
    work_id: expect.any(String),
    item_id: card!.decision!.itemId,
    approval_id: card!.decision!.itemId,
    outbox_event_id: expect.any(String),
   }),
  });
  const projected = f.db.query("SELECT COUNT(*) n FROM control_outbox WHERE item_id=? AND kind='attention.effect_projected'")
   .get(card!.decision!.itemId);
  expect(projected).toEqual({ n: 1 });
  f.service.recordRuntimeEvent(c.id, {
   eventId: "done",
   sessionId: ref.sessionId,
   turnId: f.submitted[0],
   kind: "completed",
   text: "verified",
  });
  expect(f.db.query("SELECT COUNT(*) n FROM control_outbox WHERE item_id=? AND kind='attention.effect_projected'")
   .get(card!.decision!.itemId)).toEqual({ n: 1 });
 } finally {
  await f.close();
 }
});
test("native failed and unknown effects reopen the same attention", async () => {
 for (const kind of ["failed", "unknown"] as const) {
  const f = harness();
  try {
   await f.service.start();
   await f.service.accept(f.event(`one-${kind}`));
   await f.service.tick();
   const conversation = f.db.query("SELECT id,session_reference FROM conversations").get();
   if (!conversation || typeof conversation !== "object" || !("id" in conversation)
    || typeof conversation.id !== "string" || !("session_reference" in conversation)
    || typeof conversation.session_reference !== "string") throw new Error("missing conversation");
   const reference = JSON.parse(conversation.session_reference) as SessionReference;
   f.service.recordRuntimeEvent(conversation.id, {
    eventId: `blocked-${kind}`,
    sessionId: reference.sessionId,
    turnId: f.submitted[0],
    kind: "blocked",
    requestId: `q-${kind}`,
    requestMethod: "confirm",
    options: ["yes", "no"],
    text: "Proceed?",
   });
   await f.service.tick();
   const card = f.sent.find((message) => message.decision);
   if (!card?.decision) throw new Error("missing decision card");
   const cardMessage = (f.db.query("SELECT message_id FROM channel_card_bindings WHERE item_id=?")
    .get(card.decision.itemId) as { message_id: string }).message_id;
   const input = f.event(`approve-${kind}`);
   await f.service.accept({
    ...input,
    messageId: cardMessage,
    kind: "decision",
    itemId: card.decision.itemId,
    revision: card.decision.revision,
    materialFingerprint: card.decision.materialFingerprint,
    answer: "yes",
   });
   await f.service.tick();
   f.service.recordRuntimeEvent(conversation.id, {
    eventId: `terminal-${kind}`,
    sessionId: reference.sessionId,
    turnId: f.submitted[0],
    kind,
    text: `${kind} result`,
   });
   await f.service.tick();
   const item = getAttention(f.db, card.decision.itemId);
   expect(item).toMatchObject({ item_id: card.decision.itemId, state: "open", effect_state: kind });
   expect(item?.evidence.occurred_effects).toEqual([
    expect.objectContaining({
     kind: `q-${kind}`,
     state: kind,
     evidence: expect.objectContaining({ runtime_event: `terminal-${kind}` }),
    }),
   ]);
   expect(f.db.query("SELECT outcome FROM decision_receipts").get()).toEqual({ outcome: kind });
   expect(f.db.query("SELECT COUNT(*) n FROM control_works").get()).toEqual({ n: 1 });
   expect(f.db.query("SELECT COUNT(*) n FROM control_attention WHERE item_id=?").get(card.decision.itemId)).toEqual({ n: 1 });
   expect(f.db.query("SELECT COUNT(*) n FROM control_outbox WHERE item_id=? AND kind='attention.effect_projected'")
    .get(card.decision.itemId)).toEqual({ n: 1 });
  } finally {
   await f.close();
  }
 }
});

test("idle session whose broker exited does not spam runtime-unavailable on tick and restores on next message", async () => {
 const f = harness();
 let restores = 0;
 try {
  const baseRuntime = f.service.config.runtime;
  f.service.config.runtime = {
   ...baseRuntime,
   capabilities: { restore: true, answer: true, steer: false },
   async connect() {
    throw new Error("runtime_not_live");
   },
   async restore(reference) {
    restores++;
    return baseRuntime.start({
     sessionId: reference.sessionId,
     ownerId: reference.ownerId,
     cwd: reference.cwd,
    });
   },
  };
  await f.service.start();
  await f.service.accept(f.event("first"));
  await f.service.tick();
  const c = f.db.query("SELECT id,session_reference FROM conversations").get() as { id: string; session_reference: string };
  const ref = JSON.parse(c.session_reference) as SessionReference;
  f.service.recordRuntimeEvent(c.id, {
   eventId: "done-1",
   sessionId: ref.sessionId,
   turnId: f.submitted[0],
   kind: "completed",
   text: "ok-1",
  });
  await f.service.tick();
  // Simulate broker idle exit: stop service handles & clear lease without restarting DB.
  await f.service.stop();
  await f.service.start();
  const sentBefore = f.sent.length;
  await f.service.tick();
  await f.service.tick();
  expect(f.sent.slice(sentBefore)).toEqual([]);
  expect(restores).toBe(0);
  // Next message transparently restores the stopped session.
  await f.service.accept(f.event("second"));
  await f.service.tick();
  expect(restores).toBe(1);
  expect(f.submitted).toHaveLength(2);
 } finally {
  await f.close();
 }
});

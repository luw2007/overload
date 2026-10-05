import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWork, getAttention, getAttentionMaterial, projectAttentionMaterial, upsertAttention } from "../control/store";
import { getTarget, openMailbox, registerTarget } from "../decision-bot/mailbox";
import { AdapterService } from "./service";
import { enqueueDelivery } from "./store";
import type { AgentRuntime, ChannelAdapter, ChannelEvent, ChannelMessage, SessionHandle, SessionReference } from "./types";

function fixture() {
 const root = mkdtempSync(join(tmpdir(), "adapter-recovery-"));
 const db = openMailbox(join(root, "control.db"));
 const loss = Promise.withResolvers<void>(), drained = Promise.withResolvers<void>();
 const sent: ChannelMessage[] = [];
 let handle: SessionHandle;
 let answers = 0, submissions = 0;
 const runtime: AgentRuntime = {
  kind: "test", capabilities: { restore: false, answer: true, steer: false },
  async start(request) {
   handle = {
    reference: { ...request, runtimeKind: "test" },
    events: { async *[Symbol.asyncIterator]() {
     try { await loss.promise; throw new Error("stream_lost"); }
     finally { drained.resolve(); }
    } },
    async submit(turn) { submissions++; return { state: "accepted", commandId: turn.turnId }; },
    async cancel(id) { return { state: "accepted", commandId: id }; },
    async answer(id) { answers++; return { state: "accepted", commandId: id }; },
    async close() { loss.resolve(); },
   };
   return handle;
  },
  async connect() { return handle; },
 };
 const channel: ChannelAdapter = {
  kind: "test", instanceId: "channel", capabilities: { update: true, actions: true },
  async start() {}, async stop() {},
  async send(message) {
   sent.push(message);
   return { state: "sent", messageId: message.replaceMessageId ?? `message-${sent.length}` };
  },
 };
 const config = { runtime, channels: [channel], cwd: root, authorize: () => "owner" };
 const service = new AdapterService(db, config);
 const event: Extract<ChannelEvent, { kind: "message" }> = {
  kind: "message", eventId: "start", identity: { instanceId: "channel", tenantId: "tenant", userId: "owner" },
  address: { instanceId: "channel", tenantId: "tenant", chatId: "chat" },
  messageId: "source", text: "work", receivedAt: Date.now(),
 };
 const current = () => {
  const conversation = db.query("SELECT id,session_reference FROM conversations").get() as { id: string; session_reference: string };
  const turn = db.query("SELECT id,state FROM conversation_turns").get() as { id: string; state: string };
  return { conversation, turn, reference: JSON.parse(conversation.session_reference) as SessionReference };
 };
 const callback = (card: ChannelMessage, id = "answer"): Extract<ChannelEvent, { kind: "decision" }> => {
  const message = db.query("SELECT message_id FROM channel_card_bindings WHERE item_id=?").get(card.decision!.itemId) as { message_id: string };
  return { ...event, kind: "decision", eventId: id, messageId: message.message_id,
   itemId: card.decision!.itemId, revision: card.decision!.revision,
   materialFingerprint: card.decision!.materialFingerprint, answer: "yes" };
 };
 return { db, root, runtime, channel, config, service, event, current, callback, sent, loss, drained,
  counts: () => ({ answers, submissions }),
  async close() { await service.stop(); db.close(); rmSync(root, { recursive: true, force: true }); },
 };
}

async function genericDecision(f: ReturnType<typeof fixture>) {
 await f.service.start(); await f.service.accept(f.event); await f.service.tick();
 const { conversation } = f.current();
 const work = createWork(f.db, { title: "decision", source: "test", contract: {
  objective: "choose", acceptance: [{ id: "effect", kind: "check", description: "choice applied" }],
  non_goals: [], scope: { cwd: f.root }, budget: {}, stop_conditions: [], decision_owner: "owner",
 } });
 f.db.run("UPDATE conversations SET work_id=? WHERE id=?", [work.work_id, conversation.id]);
 const item = upsertAttention(f.db, { item_id: "material", work_id: work.work_id, state: "open", effect_state: "not_started",
  urgency: "now", conclusion: "Proceed?", trigger: "review", impact: "work changes", recommendation: "continue", options: ["continue", "stop"],
  owner: "owner", expires_at: null, source_link: null, approval_id: null, consumer_owner: null,
  contract_revision: work.revision, decision_mode: "human_only", evidence: {} });
 f.db.run("INSERT INTO channel_card_bindings(item_id,conversation_id) VALUES(?,?)", [item.item_id, conversation.id]);
 await f.service.tick();
 return { item, card: f.sent.find(message => message.decision?.itemId === item.item_id)! };
}

test("same-revision material changes refresh the original card and reject its older observed basis", async () => {
 const f = fixture();
 try {
  const { item, card } = await genericDecision(f);
  const before = getAttentionMaterial(f.db, item.item_id)!;
  const callback = { ...f.callback(card), materialFingerprint: before.fingerprint, answer: "continue" };
  projectAttentionMaterial(f.db, item.item_id, { ...before.inputs, risk: "new decisive risk" });
  const current = getAttentionMaterial(f.db, item.item_id)!;
  expect(current.fingerprint).not.toBe(before.fingerprint);
  expect(getAttention(f.db, item.item_id)?.revision).toBe(item.revision);
  await expect(f.service.accept(callback)).rejects.toThrow("stale_decision");
  await expect(f.service.accept({ ...callback, eventId: "borrow-current", materialFingerprint: current.fingerprint }))
   .rejects.toThrow("stale_decision");
  expect(getAttention(f.db, item.item_id)?.state).toBe("open");
  await f.service.tick(); await f.service.tick();
  const cards = f.sent.filter(message => message.decision?.itemId === item.item_id);
  expect(cards).toHaveLength(2);
  expect(cards[1]).toMatchObject({ replaceMessageId: callback.messageId,
   decision: { revision: item.revision, materialFingerprint: current.fingerprint } });
  expect(f.db.query("SELECT material_fingerprint FROM channel_card_bindings WHERE item_id=?").get(item.item_id))
   .toEqual({ material_fingerprint: current.fingerprint });
  await expect(f.service.accept({ ...callback, eventId: "old-after-refresh" })).rejects.toThrow("stale_decision");
  await f.service.accept({ ...f.callback(cards[1], "fresh-basis"), answer: "continue" });
  expect(getAttention(f.db, item.item_id)).toMatchObject({ state: "resolved", effect_state: "succeeded" });
 } finally { await f.close(); }
});

test("missing callback or delivered material fingerprints require a refreshed card", async () => {
 const f = fixture();
 try {
  const { item, card } = await genericDecision(f);
  const callback = { ...f.callback(card), answer: "continue" };
  await expect(f.service.accept({ ...callback, materialFingerprint: undefined })).rejects.toThrow("stale_decision");
  // Model a pre-fingerprint delivery already persisted by an earlier app version.
  f.db.run("UPDATE channel_deliveries SET business_key=?,payload=json_remove(payload,'$.decision.materialFingerprint') WHERE json_extract(payload,'$.decision.itemId')=?",
   [`card:${item.item_id}:${item.revision}:${card.decision!.state}`, item.item_id]);
  f.db.run("UPDATE channel_card_bindings SET material_fingerprint=NULL WHERE item_id=?", [item.item_id]);
  await expect(f.service.accept({ ...callback, eventId: "no-delivered-basis" })).rejects.toThrow("stale_decision");
  expect(getAttention(f.db, item.item_id)?.state).toBe("open");
  expect(f.db.query("SELECT COUNT(*) n FROM channel_inbound WHERE event_id IN ('answer','no-delivered-basis')").get())
   .toEqual({ n: 0 });
  await f.service.tick();
  const refreshed = f.sent.filter(message => message.decision?.itemId === item.item_id).at(-1)!;
  await f.service.accept({ ...f.callback(refreshed, "refreshed-legacy-card"), answer: "continue" });
  expect(getAttention(f.db, item.item_id)?.state).toBe("resolved");
 } finally { await f.close(); }
});

test("decision/result delivery honors Retry-After without resetting the five-attempt budget", async () => {
 const f = fixture();
 try {
  await f.service.accept(f.event);
  const conversation = f.db.query("SELECT id FROM conversations").get() as { id: string };
  enqueueDelivery(f.db, conversation.id, "result", f.event.address, "result");
  let attempts = 0;
  f.channel.send = async () => { attempts++; return { state: "retryable", reason: "rate_limited", retryAfterMs: 60_000 }; };
  const before = Date.now();
  await f.service.flush();
  const row = f.db.query("SELECT next_at FROM channel_deliveries").get() as { next_at: number };
  expect(row.next_at).toBeGreaterThanOrEqual(before + 60_000);
  await f.service.flush();
  expect(attempts).toBe(1);
  for (let n = 0; n < 6; n++) {
   f.db.run("UPDATE channel_deliveries SET next_at=0");
   await f.service.flush();
  }
  expect(attempts).toBe(5);
  expect(f.db.query("SELECT state,attempts,reason FROM channel_deliveries").get())
   .toEqual({ state: "failed", attempts: 5, reason: "rate_limited" });
 } finally { await f.close(); }
});

for (const path of ["event-stream", "restart"] as const) {
 test(`accepted native answer returns unknown to its original decision after ${path} loss`, async () => {
  const f = fixture();
  let restarted: AdapterService | undefined;
  try {
   await f.service.start(); await f.service.accept(f.event); await f.service.tick();
   const { conversation, turn, reference } = f.current();
   f.service.recordRuntimeEvent(conversation.id, { eventId: "blocked", sessionId: reference.sessionId, turnId: turn.id,
    kind: "blocked", requestId: "approve", options: ["yes", "no"], text: "Proceed?" });
   await f.service.tick();
   const card = f.sent.find(message => message.decision)!;
   const answer = f.callback(card);
   const original = getAttention(f.db, answer.itemId)!;
   await f.service.accept(answer); await f.service.tick();
   expect(getAttention(f.db, answer.itemId)).toMatchObject({ state: "applying", effect_state: "applying" });
   let active = f.service;
   if (path === "event-stream") {
    f.loss.resolve(); await f.drained.promise; await Promise.resolve();
   } else {
    await f.service.stop();
    f.runtime.connect = async () => { throw new Error("runtime_not_live"); };
    restarted = new AdapterService(f.db, f.config);
    await restarted.start(); active = restarted;
   }
   await active.tick(); await active.tick();
   const item = getAttention(f.db, answer.itemId)!;
   expect(item).toMatchObject({ state: "open", effect_state: "unknown", work_id: original.work_id });
   expect(item.conclusion).toBe(original.conclusion);
   expect(item.recommendation).toContain("重复");
   expect(item.evidence.occurred_effects).toEqual([expect.objectContaining({ state: "unknown" })]);
   expect(f.db.query("SELECT outcome FROM decision_receipts").get()).toEqual({ outcome: "unknown" });
   const updates = f.sent.filter(message => message.decision?.itemId === answer.itemId);
   expect(updates.at(-1)).toMatchObject({ replaceMessageId: answer.messageId, decision: { options: [] } });
   expect(updates.at(-1)?.decision?.state).toContain("返回原现场");
   await expect(active.accept(f.callback(updates.at(-1)!, "again"))).rejects.toThrow("already_consumed");
   expect(f.counts()).toEqual({ answers: 1, submissions: 1 });
   expect(f.db.query("SELECT COUNT(*) n FROM control_attention").get()).toEqual({ n: 1 });
   expect(f.db.query("SELECT COUNT(*) n FROM receipt_effect_observations").get()).toEqual({ n: 1 });
   if (path === "event-stream") {
    active.recordRuntimeEvent(conversation.id, { eventId: "real-terminal-after-loss", sessionId: reference.sessionId,
     turnId: turn.id, kind: "completed", text: "confirmed result" });
    await active.tick();
    expect(getAttention(f.db, answer.itemId)).toMatchObject({ effect_state: "succeeded", conclusion: original.conclusion });
    expect(f.db.query("SELECT outcome FROM decision_receipts").get()).toEqual({ outcome: "succeeded" });
    expect(f.counts()).toEqual({ answers: 1, submissions: 1 });
   }
  } finally { await restarted?.stop(); await f.close(); }
 });
}

test("a refreshed gate replaces the original card and rejects its previous target version", async () => {
 const f = fixture();
 try {
  await f.service.start(); await f.service.accept(f.event); await f.service.tick();
  const { conversation, turn, reference } = f.current();
  const input = {
   consumerOwner: "extension" as const, approvalId: "gate", question: "Proceed v1?", options: ["yes"], effect: "gated_tool",
   scope: { cwd: f.root, gate: "business" }, evidence: { session_id: reference.sessionId, turn_id: turn.id, toolCallId: "tool" },
   expiresAt: Date.now() + 60_000, toolCallId: "tool", requestUid: "session#tool",
  };
  const bind = (version: string) => f.db.run("INSERT INTO approval_channel_bindings VALUES('extension',?,?,?,?,?,'active',?)",
   ["gate", version, reference.sessionId, turn.id, "tool", Date.now()]);
  const first = registerTarget(f.db, input); bind(first.targetVersion);
  await f.service.tick();
  const card = f.sent.find(message => message.decision?.itemId === "gate")!;
  const callback = f.callback(card);
  const before = getAttention(f.db, "gate")!;
  const next = registerTarget(f.db, { ...input, question: "Proceed v2?", options: ["yes", "no"] }); bind(next.targetVersion);
  await expect(f.service.accept(callback)).rejects.toThrow("target_version_mismatch");
  expect(f.db.query("SELECT COUNT(*) n FROM answers").get()).toEqual({ n: 0 });
  await f.service.tick(); await f.service.tick();
  const after = getAttention(f.db, "gate")!;
  expect(after).toMatchObject({ state: "open", effect_state: "not_started", work_id: before.work_id, conclusion: "Proceed v2?",
   evidence: { target_version: next.targetVersion }, options: ["yes", "no"] });
  expect(after.revision).toBe(before.revision + 1);
  const cards = f.sent.filter(message => message.decision?.itemId === "gate");
  expect(cards).toHaveLength(2);
  expect(cards[1]).toMatchObject({ replaceMessageId: callback.messageId, decision: { revision: after.revision, options: ["yes", "no"] } });
  await expect(f.service.accept({ ...callback, eventId: "old-card" })).rejects.toThrow("stale_decision");
  await f.service.accept(f.callback(cards[1], "new-card"));
  expect(f.db.query("SELECT answer FROM answers").get()).toEqual({ answer: "yes" });
  expect(f.db.query("SELECT COUNT(*) n FROM control_attention").get()).toEqual({ n: 1 });

  // Upgrade rows already superseded by the former projection without moving to a second card.
  const { revision, created_at, updated_at, defer_until, acknowledged_at, ...values } = after;
  const superseded = upsertAttention(f.db, { ...values, expected_revision: revision, state: "superseded" });
  const third = registerTarget(f.db, { ...input, question: "Proceed v3?" }); bind(third.targetVersion);
  await f.service.tick();
  const restored = getAttention(f.db, "gate")!;
  expect(restored).toMatchObject({ state: "open", conclusion: "Proceed v3?", evidence: { target_version: third.targetVersion } });
  expect(restored.revision).toBe(superseded.revision + 1);
  expect(f.sent.at(-1)).toMatchObject({ replaceMessageId: callback.messageId, decision: { itemId: "gate", options: ["yes"] } });

  const { revision: restoredRevision, created_at: restoredCreated, updated_at: restoredUpdated,
   defer_until: restoredDefer, acknowledged_at: restoredAck, ...restoredValues } = restored;
  upsertAttention(f.db, { ...restoredValues, expected_revision: restoredRevision, effect_state: "unknown" });
  const fourth = registerTarget(f.db, { ...input, question: "Proceed v4?" }); bind(fourth.targetVersion);
  await f.service.tick();
  expect(getAttention(f.db, "gate")).toMatchObject({ effect_state: "unknown", conclusion: "Proceed v3?",
   evidence: { target_version: third.targetVersion } });
  expect(f.sent.at(-1)?.decision?.options).toEqual([]);
 } finally { await f.close(); }
});

for (const version of [undefined, "", " "]) {
 test(`a legacy native card without a target version is rejected (${JSON.stringify(version)})`, async () => {
  const f = fixture();
  try {
   await f.service.start(); await f.service.accept(f.event); await f.service.tick();
   const { conversation, turn, reference } = f.current();
   f.service.recordRuntimeEvent(conversation.id, { eventId: "blocked", sessionId: reference.sessionId, turnId: turn.id,
    kind: "blocked", requestId: "legacy", options: ["yes", "no"], text: "Proceed?" });
   await f.service.tick();
   const card = f.sent.find(message => message.decision)!;
   const callback = f.callback(card);
   const original = getAttention(f.db, callback.itemId)!;
   const { target_version, ...evidence } = original.evidence;
   const { revision, created_at, updated_at, defer_until, acknowledged_at, ...values } = original;
   const legacy = upsertAttention(f.db, { ...values, expected_revision: revision,
    evidence: { ...evidence, ...(version === undefined ? {} : { target_version: version }) } });
   const target = getTarget(f.db, "extension", callback.itemId)!;
   const { targetVersion, evidenceHash, state, ...targetValues } = target;
   registerTarget(f.db, { ...targetValues, question: "A new decision basis" });
   await expect(f.service.accept({ ...callback, revision: legacy.revision })).rejects.toThrow("stale_decision");
   expect(f.db.query("SELECT COUNT(*) n FROM answers").get()).toEqual({ n: 0 });
   expect(f.db.query("SELECT COUNT(*) n FROM decision_receipts").get()).toEqual({ n: 0 });
   expect(f.counts().answers).toBe(0);
  } finally { await f.close(); }
 });
}

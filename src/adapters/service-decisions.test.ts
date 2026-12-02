import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMailbox } from "../decision-bot/mailbox";
import { createWork, upsertAttention } from "../control/store";
import { AdapterService } from "./service";
import type { AgentRuntime, ChannelAdapter, ChannelMessage, SessionHandle } from "./types";

test("decision acceptance immediately projects and flushes updated card without waiting for tick", async () => {
  const root = mkdtempSync(join(tmpdir(), "adapter-dec-flush-"));
  const db = openMailbox(join(root, "control.db"));
  const sent: ChannelMessage[] = [];
  const runtime: AgentRuntime = {
    kind: "test",
    capabilities: { restore: false, answer: true, steer: false },
    async start(r) {
      return {
        reference: { ...r, runtimeKind: "test" },
        events: { async *[Symbol.asyncIterator]() { await Promise.withResolvers<void>().promise; } },
        async submit(t) { return { state: "accepted", commandId: t.turnId }; },
        async cancel(id) { return { state: "rejected", commandId: id }; },
        async answer(id) { return { state: "accepted", commandId: id }; },
        async close() {},
      } as SessionHandle;
    },
    async connect() { throw new Error("not owned"); },
  };
  const channel: ChannelAdapter = {
    kind: "test",
    instanceId: "channel-one",
    capabilities: { update: true, actions: true },
    async start() {},
    async stop() {},
    async send(m) {
      sent.push(m);
      return { state: "sent", messageId: m.replaceMessageId ?? "message-" + sent.length };
    },
  };
  const service = new AdapterService(db, {
    runtime,
    channels: [channel],
    cwd: root,
    authorize: (i) => (i.userId === "owner" ? "operator" : null),
  });
  try {
    await service.start();
    await service.accept({
      kind: "message",
      eventId: "msg-1",
      identity: { instanceId: "channel-one", tenantId: "tenant", userId: "owner" },
      address: { instanceId: "channel-one", tenantId: "tenant", chatId: "chat" },
      messageId: "msg-1",
      text: "hello",
      receivedAt: Date.now(),
    });
    await service.tick();
    const conv = db.query("SELECT id FROM conversations LIMIT 1").get() as { id: string };
    const work = createWork(db, {
      title: "Decision work",
      source: "channel",
      source_id: conv.id,
      contract: {
        objective: "Confirm action",
        acceptance: [{ id: "a", kind: "human", description: "ok" }],
        non_goals: [],
        scope: { cwd: root },
        budget: {},
        stop_conditions: [],
        decision_owner: "operator",
      },
    });
    db.run("UPDATE conversations SET work_id=? WHERE id=?", [work.work_id, conv.id]);
    upsertAttention(db, {
      item_id: "att-immediate",
      work_id: work.work_id,
      state: "open",
      effect_state: "not_started",
      urgency: "now",
      conclusion: "Proceed with release?",
      trigger: "Manual check",
      impact: "Ships release",
      recommendation: "continue",
      options: ["continue", "stop"],
      owner: "operator",
      expires_at: Date.now() + 60_000,
      source_link: null,
      approval_id: null,
      consumer_owner: null,
      contract_revision: work.revision,
      decision_mode: "human_only",
      evidence: {},
    });
    db.run("INSERT INTO channel_card_bindings(item_id,conversation_id) VALUES(?,?)", ["att-immediate", conv.id]);
    await service.tick();
    const binding = db.query("SELECT message_id FROM channel_card_bindings WHERE item_id='att-immediate'").get() as { message_id: string };
    const card = sent.at(-1)!.decision!;
    const beforeCount = sent.length;
    await service.accept({
      kind: "decision",
      eventId: "dec-immediate",
      identity: { instanceId: "channel-one", tenantId: "tenant", userId: "owner" },
      address: { instanceId: "channel-one", tenantId: "tenant", chatId: "chat" },
      messageId: binding.message_id,
      itemId: card.itemId,
      revision: card.revision,
      materialFingerprint: card.materialFingerprint,
      answer: "continue",
      receivedAt: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent.length).toBeGreaterThan(beforeCount);
    expect(sent.at(-1)?.decision?.options).toEqual([]);
  } finally {
    await service.stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

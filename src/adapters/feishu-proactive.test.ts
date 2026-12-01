import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInteractiveBriefCard } from "../proactive/brief";
import { ProactiveCardStore } from "../proactive/card-state";
import { MessageFilterStore } from "../proactive/message-filters";
import { ProactiveStore } from "../proactive/store";
import { SignalTriageRuleStore } from "../proactive/triage-rules";
import { FeishuChannel } from "./feishu";
import { createFeishuTestHarness, raw } from "./feishu-test-helpers";
import type { ChannelEvent } from "./types";

const h = createFeishuTestHarness();
const config = h.config;

test("proactive message filters require the exact authenticated owner and persist original source evidence, not callback chat/sample fields", async () => {
  const root = mkdtempSync(join(tmpdir(), "overload-feishu-filters-"));
  const originalAuth = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
  const authFile = join(root, "auth.json");
  process.env.OVERLOAD_CHANNEL_AUTH_FILE = authFile;
  const store = new ProactiveStore(root);
  const filters = new MessageFilterStore(store.database);
  const observationId = store.ingest({ source: "messages", coverage: "complete", observations: [{
    id: "seed", source: "messages", externalId: "msg:seed", title: "构建通知群",
    body: "每日构建消息：所有测试均已通过，请按需查看详细报告。", occurredAt: "2026-11-30T12:00:00Z",
    metadata: { chatId: "oc_source_group", chatName: "构建通知群", chatType: "group" },
  }] }).ids[0]!;
  const instance = new FeishuChannel({ ...config, proactiveStateDir: root });
  let accepted = 0;
  try {
    await instance.start(async () => { accepted++; });
    const fake = h.getFake();
    const owner = { appId: config.appId, instanceId: config.instanceId, tenantId: "tenant-1", userId: "owner", chatId: "owner-dm", role: "owner" };
    const card = proactiveTestCard(observationId, 2);
    new ProactiveCardStore(store.database).register("card-1", card);
    const values = proactiveButtons(card);
    const action = { messageId: "card-1", chatId: "owner-dm", operator: { openId: "owner" }, action: { tag: "button", value: {
      ...values[0]!.find(b => b.value.filterKind === "chat")!.value,
      chatId: "oc_forged", sample: "forged",
    } }, raw: raw("filter-event") };
    for (const patch of [{ role: "requester" }, { tenantId: "other-tenant" }, { appId: "other-app" }, { instanceId: "other-instance" }, { userId: "other-user" }, { chatId: "other-chat" }]) {
      writeFileSync(authFile, JSON.stringify([{ ...owner, ...patch }]));
      await fake.emit("cardAction", action);
      expect(filters.list()).toHaveLength(0);
      expect((fake.sent.at(-1)!.input as any).markdown).toContain("仅会话 Owner");
    }
    writeFileSync(authFile, JSON.stringify([owner]));
    await fake.emit("cardAction", action);
    await fake.emit("cardAction", action);
    expect(filters.list()).toHaveLength(1);
    expect(filters.list()[0]!.chatId).toBe("oc_source_group");
    expect(fake.sent).toHaveLength(6);
    expect(fake.updates).toHaveLength(2);
    const updated = fake.updates.at(-1)!;
    expect(updated.messageId).toBe("card-1");
    expect(updated.card).toMatchObject({ header: card.header });
    const firstRow = proactiveButtons(updated.card)[0]!;
    expect(firstRow.every(b => b.disabled && !b.value && !b.confirm)).toBeTrue();
    expect(firstRow.find(b => b.type === "primary")!.text.content).toContain("✓ 已选中 · 🔕 屏蔽此群");
    expect(proactiveButtons(updated.card)[1]!.every(b => !b.disabled)).toBeTrue();
    for (const value of [values[0]!.find(b => b.value.filterKind === "similar")!.value, values[0]![0]!.value]) {
      await fake.emit("cardAction", { ...action, action: { ...action.action, value } });
      expect(filters.list()).toHaveLength(1);
    }
    await fake.emit("cardAction", { ...action, action: { ...action.action, value: values[1]!.find(b => b.value.filterKind === "similar")!.value } });
    expect(filters.list()).toHaveLength(2);
    expect(filters.list().find(rule => rule.kind === "similar")!.sample).toContain("每日构建消息");
    await expect(fake.emit("cardAction", { ...action, action: { ...action.action, value: { ...action.action.value, observationId: "missing" } } })).rejects.toThrow("does not match");
    expect(filters.list()).toHaveLength(2);
    expect(fake.sent).toHaveLength(6);
    expect(accepted).toBe(0);
  } finally {
    await instance.stop();
    store.close();
    if (originalAuth === undefined) delete process.env.OVERLOAD_CHANNEL_AUTH_FILE;
    else process.env.OVERLOAD_CHANNEL_AUTH_FILE = originalAuth;
    rmSync(root, { recursive: true, force: true });
  }
});

function proactiveTestCard(observationId?: string, count = 1): Record<string, unknown> {
  return buildInteractiveBriefCard("Original title", {
    overview: "Original overview", agenda: ["Original agenda"],
    items: Array.from({ length: count }, (_, i) => ({ category: "messages", title: `事项 ${i}`, fact: "Original evidence", suggestion: "Original suggestion", actionLabel: "推进", actionPrompt: `推进事项 ${i}`, ignoreRule: "忽略普通构建通知", ...(observationId ? { messageObservation: { id: observationId, canBlockChat: true } } : {}) })),
  }, "messages:2");
}
function proactiveButtons(card: any): any[][] {
  return card.body.elements.filter((element: any) => element.tag === "column_set").map((element: any) => element.columns.flatMap((column: any) => column.elements).filter((element: any) => element.tag === "button"));
}

async function proactiveHarness(legacy = false, useProfile = false) {
  const root = mkdtempSync(join(tmpdir(), "overload-card-update-"));
  const originalAuth = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
  const authFile = join(root, "auth.json");
  process.env.OVERLOAD_CHANNEL_AUTH_FILE = authFile;
  writeFileSync(authFile, JSON.stringify([{ appId: config.appId, instanceId: config.instanceId, tenantId: "tenant-1", userId: "owner", chatId: "owner-dm", role: "owner" }]));
  const store = new ProactiveStore(root);
  const observationId = store.ingest({ source: "messages", coverage: "complete", observations: [{ id: "seed", source: "messages", externalId: "msg:seed", title: "构建通知群", body: "每日构建消息：所有测试均已通过，请按需查看详细报告。", occurredAt: "2026-11-30T12:00:00Z", metadata: { chatId: "oc_source_group", chatName: "构建通知群", chatType: "group" } }] }).ids[0]!;
  const channelConfig = { ...config, proactiveStateDir: root, profilePath: join(root, "USER_PROFILE.md") };
  const instance = new FeishuChannel(channelConfig);
  const accepted: ChannelEvent[] = [];
  const behavior: { acceptError?: Error } = {};
  await instance.start(async event => { accepted.push(event); if (behavior.acceptError) throw behavior.acceptError; });
  const fake = h.getFake();
  const card = proactiveTestCard(useProfile ? undefined : observationId, legacy ? 1 : 2);
  if (legacy) for (const row of proactiveButtons(card)) for (const button of row) delete button.value.cardItemId;
  const cards = new ProactiveCardStore(store.database);
  if (legacy) fake.originalCards.set("original-card", { chatId: "owner-dm", card });
  else cards.register("original-card", card);
  const values = proactiveButtons(card);
  const action = (value: any, event = "choice-event") => ({ messageId: "original-card", chatId: "owner-dm", operator: { openId: "owner" }, action: { tag: "button", value }, raw: raw(event) });
  return { root, fake, store, instance, cards, values, card, action, accepted, behavior, channelConfig, restore: async () => {
    await instance.stop(); store.close();
    if (originalAuth === undefined) delete process.env.OVERLOAD_CHANNEL_AUTH_FILE;
    else process.env.OVERLOAD_CHANNEL_AUTH_FILE = originalAuth;
    rmSync(root, { recursive: true, force: true });
  } };
}

test("proactive card PATCH failures retain the choice across restart without a new message or changed side effect", async () => {
  const ctx = await proactiveHarness();
  let restarted: FeishuChannel | undefined;
  try {
    const filters = new MessageFilterStore(ctx.store.database);
    const chat = ctx.values[0]!.find(b => b.value.filterKind === "chat")!.value;
    ctx.fake.updateError = new Error("429 rate limit");
    await expect(ctx.fake.emit("cardAction", ctx.action(chat))).rejects.toThrow("429");
    expect(filters.list()).toHaveLength(1);
    expect(ctx.fake.sent).toHaveLength(0);
    expect(ctx.store.listEvents().some(event => event.kind === "proactive_card_update_failed")).toBeTrue();
    filters.remove(filters.list()[0]!.id);
    await ctx.instance.stop();
    restarted = new FeishuChannel(ctx.channelConfig);
    await restarted.start(async event => { ctx.accepted.push(event); });
    const fake2 = h.getFake();
    const similar = ctx.values[0]!.find(b => b.value.filterKind === "similar")!.value;
    await fake2.emit("cardAction", ctx.action(similar, "stale-other-choice"));
    expect(filters.list()).toHaveLength(0);
    expect(fake2.sent).toHaveLength(0);
    expect(fake2.cardReads).toHaveLength(0);
    expect(fake2.updates[0]!.messageId).toBe("original-card");
    expect(proactiveButtons(fake2.updates[0]!.card)[0]!.find(b => b.type === "primary")!.text.content).toContain("屏蔽此群");
    expect(ctx.accepted).toHaveLength(0);
  } finally { await restarted?.stop(); await ctx.restore(); }
});

test("an interrupted pending filter can recover idempotently without permitting a different selection", async () => {
  const ctx = await proactiveHarness();
  try {
    const chat = ctx.values[0]!.find(b => b.value.filterKind === "chat")!.value;
    ctx.cards.select("original-card", chat);
    await ctx.fake.emit("cardAction", ctx.action(ctx.values[0]!.find(b => b.value.filterKind === "similar")!.value));
    const rules = new MessageFilterStore(ctx.store.database).list();
    expect(rules).toHaveLength(1);
    expect(rules[0]!.kind).toBe("chat");
    expect(ctx.fake.sent).toHaveLength(0);
    expect(proactiveButtons(ctx.fake.updates[0]!.card)[0]!.find(b => b.type === "primary")!.text.content).toContain("屏蔽此群");
  } finally { await ctx.restore(); }
});

test("concurrent choices update a multi-item card in order and preserve both selected rows", async () => {
  const ctx = await proactiveHarness();
  let release!: () => void;
  try {
    ctx.fake.updateBarrier = new Promise<void>(resolve => { release = resolve; });
    const first = ctx.fake.emit("cardAction", ctx.action(ctx.values[0]!.find(b => b.value.filterKind === "chat")!.value, "first"));
    for (let i = 0; i < 50 && !ctx.fake.updates.length; i++) await Bun.sleep(1);
    expect(ctx.fake.updates).toHaveLength(1);
    const second = ctx.fake.emit("cardAction", ctx.action(ctx.values[1]!.find(b => b.value.filterKind === "similar")!.value, "second"));
    await Bun.sleep(5);
    expect(ctx.fake.updates).toHaveLength(1);
    expect(new MessageFilterStore(ctx.store.database).list()).toHaveLength(1);
    release();
    await Promise.all([first, second]);
    const rows = proactiveButtons(ctx.fake.updates.at(-1)!.card);
    expect(rows.every(row => row.every(b => b.disabled))).toBeTrue();
    expect(rows[0]!.find(b => b.type === "primary")!.text.content).toContain("屏蔽此群");
    expect(rows[1]!.find(b => b.type === "primary")!.text.content).toContain("屏蔽相似内容");
    expect(ctx.fake.sent).toHaveLength(0);
  } finally { release?.(); await ctx.restore(); }
});

test("dispatch and profile-ignore acknowledge in-place once, and a failed dispatch is not replayed", async () => {
  const ctx = await proactiveHarness(false, true);
  try {
    const ignore = ctx.values[0]!.find(b => b.value.actionType === "ignore")!.value;
    await ctx.fake.emit("cardAction", ctx.action(ignore));
    await ctx.fake.emit("cardAction", ctx.action(ignore, "duplicate-ignore"));
    const triageRules = new SignalTriageRuleStore(ctx.store.database).list();
    expect(triageRules).toHaveLength(1);
    expect(triageRules[0]!.pattern).toContain("忽略普通构建通知");
    expect(ctx.fake.sent).toHaveLength(0);
    const dispatch = ctx.values[1]![0]!.value;
    await ctx.fake.emit("cardAction", ctx.action(dispatch, "dispatch"));
    await ctx.fake.emit("cardAction", ctx.action(dispatch, "duplicate-dispatch"));
    await ctx.fake.emit("cardAction", ctx.action(ctx.values[1]![1]!.value, "other-choice"));
    expect(ctx.accepted).toHaveLength(1);
    expect(ctx.accepted[0]).toMatchObject({ kind: "message", text: "推进事项 1", address: { rootMessageId: "sent-1" } });
    expect(ctx.fake.sent).toHaveLength(1);
    expect(JSON.stringify(ctx.fake.updates.at(-1)!.card)).toContain("推进");
    const failureCard = proactiveTestCard();
    ctx.cards.register("failure-card", failureCard);
    ctx.behavior.acceptError = new Error("submission outcome unknown");
    const failure = { ...ctx.action(proactiveButtons(failureCard)[0]![0]!.value), messageId: "failure-card" };
    await ctx.fake.emit("cardAction", failure);
    await ctx.fake.emit("cardAction", { ...failure, raw: raw("late-failed-dispatch") });
    expect(ctx.accepted).toHaveLength(2);
    expect(JSON.stringify(ctx.fake.updates.at(-1)!.card)).toContain("结果未确认");
    expect(ctx.fake.sent).toHaveLength(2);
  } finally { await ctx.restore(); }
});

test("an already-delivered card is loaded once and updated in-place; unreadable originals never execute", async () => {
  const ctx = await proactiveHarness(true);
  try {
    const choice = ctx.values[0]!.find(b => b.value.filterKind === "chat")!.value;
    await ctx.fake.emit("cardAction", ctx.action(choice));
    await ctx.fake.emit("cardAction", ctx.action(choice, "duplicate-old-card"));
    expect(ctx.fake.cardReads).toEqual(["original-card"]);
    expect(ctx.fake.updates.at(-1)!.card).toMatchObject({ header: ctx.card.header });
    const rendered = JSON.stringify(ctx.fake.updates.at(-1)!.card);
    expect(rendered).toContain("Original overview");
    expect(rendered).toContain("Original evidence");
    expect(rendered).toContain("Original agenda");
    await expect(ctx.fake.emit("cardAction", { ...ctx.action(choice), messageId: "missing-card" })).rejects.toThrow("unavailable");
    expect(new MessageFilterStore(ctx.store.database).list()).toHaveLength(1);
    expect(ctx.fake.sent).toHaveLength(0);
  } finally { await ctx.restore(); }
});

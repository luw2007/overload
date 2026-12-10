import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInteractiveBriefCard } from "../proactive/brief";
import { ProactiveCardStore } from "../proactive/card-state";
import { MessageFilterStore } from "../proactive/message-filters";
import { ProactiveStore } from "../proactive/store";
import { SignalTriageRuleStore } from "../proactive/triage-rules";
import { extractButtonCallbackValue } from "./feishu-cardkit";
import { FeishuChannel } from "./feishu";
import { createFeishuTestHarness, raw } from "./feishu-test-helpers";
import type { ChannelEvent } from "./types";

const btnVal = (b: any) => extractButtonCallbackValue(b)!;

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
      ...btnVal(values[0]!.find(b => btnVal(b).filterKind === "chat")!),
      chatId: "oc_forged", sample: "forged",
    } }, raw: raw("filter-event") };
    for (const patch of [{ role: "requester" }, { tenantId: "other-tenant" }, { appId: "other-app" }, { instanceId: "other-instance" }, { userId: "other-user" }, { chatId: "other-chat" }]) {
      writeFileSync(authFile, JSON.stringify([{ ...owner, ...patch }]));
      const res = await fake.emit("cardAction", action);
      expect(filters.list()).toHaveLength(0);
      expect(res?.toast).toMatchObject({ type: "warning" });
      expect(res?.toast?.content).toContain("仅会话 Owner");
    }
    expect(fake.sent).toHaveLength(0);
    writeFileSync(authFile, JSON.stringify([owner]));
    const firstRes = await fake.emit("cardAction", action);
    expect(firstRes?.toast).toMatchObject({ type: "success" });
    await fake.emit("cardAction", action);
    expect(filters.list()).toHaveLength(1);
    expect(filters.list()[0]!.chatId).toBe("oc_source_group");
    expect(fake.sent).toHaveLength(0);
    expect(fake.updates).toHaveLength(2);
    const updated = fake.updates.at(-1)!;
    expect(updated.messageId).toBe("card-1");
    expect(updated.card).toMatchObject({ header: card.header });
    const firstRow = proactiveButtons(updated.card)[0]!;
    expect(firstRow.every(b => b.disabled && !b.behaviors && !b.value && !b.confirm)).toBeTrue();
    expect(firstRow.find(b => b.type === "primary")!.text.content).toContain("✓ 已选中 · 🔕 屏蔽此群");
    expect(proactiveButtons(updated.card)[1]!.every(b => !b.disabled)).toBeTrue();
    for (const value of [btnVal(values[0]!.find(b => btnVal(b).filterKind === "similar")!), btnVal(values[0]![0]!)]) {
      await fake.emit("cardAction", { ...action, action: { ...action.action, value } });
      expect(filters.list()).toHaveLength(1);
    }
    await fake.emit("cardAction", { ...action, action: { ...action.action, value: btnVal(values[1]!.find(b => btnVal(b).filterKind === "similar")!) } });
    expect(filters.list()).toHaveLength(2);
    expect(filters.list().find(rule => rule.kind === "similar")!.sample).toContain("每日构建消息");
    await expect(fake.emit("cardAction", { ...action, action: { ...action.action, value: { ...action.action.value, observationId: "missing" } } })).rejects.toThrow("does not match");
    expect(filters.list()).toHaveLength(2);
    expect(fake.sent).toHaveLength(0);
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
  if (legacy) for (const row of proactiveButtons(card)) for (const button of row) {
    const val = btnVal(button);
    delete val.cardItemId;
    delete button.behaviors;
    button.value = val;
  }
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
    const chat = btnVal(ctx.values[0]!.find(b => btnVal(b).filterKind === "chat")!);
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
    const similar = btnVal(ctx.values[0]!.find(b => btnVal(b).filterKind === "similar")!);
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
    const chat = btnVal(ctx.values[0]!.find(b => btnVal(b).filterKind === "chat")!);
    ctx.cards.select("original-card", chat);
    await ctx.fake.emit("cardAction", ctx.action(btnVal(ctx.values[0]!.find(b => btnVal(b).filterKind === "similar")!)));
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
    const first = ctx.fake.emit("cardAction", ctx.action(btnVal(ctx.values[0]!.find(b => btnVal(b).filterKind === "chat")!), "first"));
    for (let i = 0; i < 50 && !ctx.fake.updates.length; i++) await Bun.sleep(1);
    expect(ctx.fake.updates).toHaveLength(1);
    const second = ctx.fake.emit("cardAction", ctx.action(btnVal(ctx.values[1]!.find(b => btnVal(b).filterKind === "similar")!), "second"));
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
    const ignore = btnVal(ctx.values[0]!.find(b => btnVal(b).actionType === "ignore")!);
    await ctx.fake.emit("cardAction", ctx.action(ignore));
    await ctx.fake.emit("cardAction", ctx.action(ignore, "duplicate-ignore"));
    const triageRules = new SignalTriageRuleStore(ctx.store.database).list();
    expect(triageRules).toHaveLength(1);
    expect(triageRules[0]!.pattern).toContain("忽略普通构建通知");
    expect(ctx.fake.sent).toHaveLength(0);
    const dispatch = btnVal(ctx.values[1]![0]!);
    const dispatchRes = await ctx.fake.emit("cardAction", ctx.action(dispatch, "dispatch"));
    expect(dispatchRes?.toast).toMatchObject({ type: "success" });
    expect(dispatchRes?.toast?.content).toContain("正在创建独立事项话题");
    await ctx.instance.flushBackgroundTasks();
    await ctx.fake.emit("cardAction", ctx.action(dispatch, "duplicate-dispatch"));
    await ctx.fake.emit("cardAction", ctx.action(btnVal(ctx.values[1]![1]!), "other-choice"));
    expect(ctx.accepted).toHaveLength(1);
    expect(ctx.accepted[0]).toMatchObject({ kind: "message", text: "推进事项 1", address: { rootMessageId: "sent-1" } });
    expect(ctx.fake.sent).toHaveLength(1);
    expect(JSON.stringify(ctx.fake.updates.at(-1)!.card)).toContain("推进");
    const failureCard = proactiveTestCard();
    ctx.cards.register("failure-card", failureCard);
    ctx.behavior.acceptError = new Error("submission outcome unknown");
    const failure = { ...ctx.action(btnVal(proactiveButtons(failureCard)[0]![0]!)), messageId: "failure-card" };
    await ctx.fake.emit("cardAction", failure);
    await ctx.instance.flushBackgroundTasks();
    await ctx.fake.emit("cardAction", { ...failure, raw: raw("late-failed-dispatch") });
    expect(ctx.accepted).toHaveLength(2);
    expect(JSON.stringify(ctx.fake.updates.at(-1)!.card)).toContain("结果未确认");
    expect(ctx.fake.sent).toHaveLength(2);
  } finally { await ctx.restore(); }
});

test("legacy proactive card patch does not return duplicate raw card payload", async () => {
  const ctx = await proactiveHarness(true);
  try {
    const choice = btnVal(ctx.values[0]!.find(b => btnVal(b).filterKind === "chat")!);
    const res = await ctx.fake.emit("cardAction", ctx.action(choice));
    expect(res?.toast).toMatchObject({ type: "success" });
    expect(res?.card).toBeUndefined();
    expect(ctx.fake.updates).toHaveLength(1);
  } finally { await ctx.restore(); }
});

test("14-day expired CardKit entity and non-inline message.get reference return friendly Web Pulse toast", async () => {
  const ctx = await proactiveHarness();
  try {
    const expiredCard = proactiveTestCard();
    ctx.cards.register("expired-card", expiredCard, "card_expired_1");
    ctx.fake.updateError = Object.assign(new Error("expired"), {
      response: { status: 400, data: { code: 300301, msg: "card expired" } },
    });
    const expiredRes = await ctx.fake.emit("cardAction", {
      ...ctx.action(btnVal(proactiveButtons(expiredCard)[0]![1]!)),
      messageId: "expired-card",
    });
    expect(expiredRes?.toast).toMatchObject({ type: "warning" });
    expect(expiredRes?.toast?.content).toContain("14 天有效期");

    ctx.fake.originalCards.set("cardkit-ref-only", {
      chatId: "owner-dm",
      card: { type: "card", data: { card_id: "card_remote_only" } },
    });
    const refRes = await ctx.fake.emit("cardAction", {
      ...ctx.action(btnVal(proactiveButtons(expiredCard)[0]![0]!)),
      messageId: "cardkit-ref-only",
    });
    expect(refRes?.toast).toMatchObject({ type: "warning" });
    expect(refRes?.toast?.content).toContain("Web Pulse");
  } finally { await ctx.restore(); }
});

test("consecutive dispatch clicks return immediate Toast without waiting for in-flight send and render both rows", async () => {
  const ctx = await proactiveHarness(false, true);
  let releaseSend!: () => void;
  const gate = new Promise<void>(resolve => { releaseSend = resolve; });
  const origSend = ctx.fake.send.bind(ctx.fake);
  let sendCalls = 0;
  ctx.fake.send = async (...args) => {
    sendCalls++;
    if (sendCalls === 1) await gate;
    return await origSend(...args);
  };
  try {
    const d1 = btnVal(ctx.values[0]![0]!);
    const d2 = btnVal(ctx.values[1]![0]!);
    const r1 = await ctx.fake.emit("cardAction", ctx.action(d1, "disp-1"));
    const r2 = await ctx.fake.emit("cardAction", ctx.action(d2, "disp-2"));
    expect(r1?.toast).toMatchObject({ type: "success" });
    expect(r2?.toast).toMatchObject({ type: "success" });
    releaseSend();
    await ctx.instance.flushBackgroundTasks();
    expect(ctx.accepted).toHaveLength(2);
    const rows = proactiveButtons(ctx.fake.updates.at(-1)!.card);
    expect(rows[0]!.every(b => b.disabled)).toBeTrue();
    expect(rows[1]!.every(b => b.disabled)).toBeTrue();
  } finally {
    releaseSend?.();
    await ctx.restore();
  }
});

test("an already-delivered card is loaded once and updated in-place; unreadable originals never execute", async () => {
  const ctx = await proactiveHarness(true);
  try {
    const choice = btnVal(ctx.values[0]!.find(b => btnVal(b).filterKind === "chat")!);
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

test("degraded CardKit 2.0 message.get fallback returns Web Pulse warning without poisoning card store", async () => {
  const ctx = await proactiveHarness();
  try {
    const degradedFallback = {
      title: "Overload 外部强信号提醒",
      elements: [[
        { tag: "img", image_key: "img_v3_test" },
        { tag: "text", text: "请升级至最新版本客户端，以查看内容" },
        { tag: "text", text: "" },
      ]],
    };
    const clickValue = {
      kind: "proactive_action",
      actionType: "dispatch",
      cardItemId: "degraded-item-1",
      label: "投研盘前研究异常 (2026-12-02)",
      prompt: "核对投研信号",
      source: "invest",
    };

    ctx.fake.originalCards.set("degraded-unregistered", {
      chatId: "owner-dm",
      card: degradedFallback,
    });
    const res1 = await ctx.fake.emit("cardAction", {
      ...ctx.action(clickValue, "degraded-1"),
      messageId: "degraded-unregistered",
    });
    expect(res1?.toast).toMatchObject({ type: "warning" });
    expect(res1?.toast?.content).toContain("未在本实例注册或已过期");
    expect(ctx.cards.has("degraded-unregistered")).toBeFalse();
    const row1 = ctx.store.database
      .query("SELECT message_id FROM proactive_brief_cards WHERE message_id=?")
      .get("degraded-unregistered");
    expect(row1).toBeNull();

    // Simulate a previously poisoned degraded row already persisted in proactive_brief_cards
    ctx.cards.register("poisoned-degraded-card", degradedFallback);
    expect(ctx.cards.has("poisoned-degraded-card")).toBeFalse();
    ctx.fake.originalCards.set("poisoned-degraded-card", {
      chatId: "owner-dm",
      card: degradedFallback,
    });
    const res2 = await ctx.fake.emit("cardAction", {
      ...ctx.action(clickValue, "degraded-2"),
      messageId: "poisoned-degraded-card",
    });
    expect(res2?.toast).toMatchObject({ type: "warning" });
    expect(res2?.toast?.content).toContain("Web Pulse");
  } finally { await ctx.restore(); }
});

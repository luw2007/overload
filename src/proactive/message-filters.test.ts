import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { proactiveRoute } from "../web/proactive-routes";
import { extractButtonCallbackValue } from "../adapters/feishu-cardkit";
import { buildInteractiveBriefCard, runDailyBrief, runWatch } from "./brief";
import { filterCollectedMessages, ingestSignalsToStore, parseMessageSignals, type CollectedSignals } from "./collect";
import { MessageFilterStore, matchesMessageFilter, similarMessage } from "./message-filters";
import { ProactiveStore } from "./store";
import { ProactiveCardStore } from "./card-state";

const roots: string[] = [];
const stores: ProactiveStore[] = [];
afterEach(() => {
  stores.splice(0).forEach(store => store.close());
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});
const sample = "每日构建通知：任务编号12345 已完成，测试全部通过，报告时间 2026-11-30 09:15。";
const nextSample = "每日构建通知：任务编号67890 已完成，测试全部通过，报告时间 2026-12-01 10:20。";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "overload-message-filters-"));
  roots.push(root);
  const store = new ProactiveStore(root);
  stores.push(store);
  const parsed = parseMessageSignals([
    { message_id: "m1", chat_id: "oc_group", chat_name: "构建通知", chat_type: "group", text: sample, create_time: "2026-11-30T10:00:00Z" },
    { message_id: "m2", chat_id: "oc_other", chat_name: "构建通知", chat_type: "group", text: "需要审批新的生产发布，请核实变更范围与回滚预算", create_time: "2026-11-30T09:00:00Z" },
  ]);
  const signals: CollectedSignals = { collectedAt: "2026-11-30T10:00:00Z", windowHours: 24, sources: [parsed.summary], items: parsed.items };
  ingestSignalsToStore(signals, store);
  return { root, store, signals, observation: store.getObservationByExternalId("messages", "msg:m1")!, filters: new MessageFilterStore(store.database) };
}

function buttons(card: Record<string, unknown>): any[] {
  return (card.body as any).elements.filter((el: any) => el.tag === "column_set").flatMap((el: any) => el.columns.flatMap((col: any) => col.elements));
}

describe("persistent message filtering", () => {
  test("matches templates across changed dates/numbers, not short fragments, different subjects, or escalations", () => {
    expect(similarMessage(sample, nextSample)).toBeTrue();
    expect(similarMessage(sample, sample.replace("：", ":").replace("，", ","))).toBeTrue();
    expect(similarMessage("通知", "通知")).toBeFalse();
    expect(similarMessage(sample, "需要审批新的生产发布，请核实变更范围与回滚预算")).toBeFalse();
    for (const marker of ["P0", "P1", "Ｐ０", "告警", "阻塞", "urgent", "@负责人", "@operator"]) {
      expect(similarMessage(sample, `${marker} ${nextSample}`)).toBeFalse();
    }
    expect(similarMessage(`P1 ${sample}`, `P0 ${nextSample}`)).toBeFalse();
  });

  test("chat rules persist, dedupe, survive renames, do not match namesakes, and can be removed without deleting history", () => {
    const { root, store, observation, filters } = fixture();
    const rule = filters.addFromObservation(observation, "chat");
    expect(filters.addFromObservation(observation, "chat").id).toBe(rule.id);
    const peer = new ProactiveStore(root);
    expect(new MessageFilterStore(peer.database).list()).toHaveLength(1);
    peer.close();
    expect(matchesMessageFilter({ chatId: "oc_group", chatName: "改名后的群", text: "完全不同的新消息" }, filters.list())).toBeTrue();
    expect(matchesMessageFilter({ chatId: "oc_other", chatName: "构建通知", text: sample }, filters.list())).toBeFalse();
    expect(store.listObservations(1)[0]!.externalId).toBe("msg:m2");
    expect(store.getObservation(observation.id)).toBeDefined();
    expect(store.ingest({ source: "messages", coverage: "complete", observations: [{ ...observation, externalId: "new-message", body: "P0 urgent 完全不同", metadata: { ...observation.metadata, urgent: true } }] }).inserted).toBe(0);
    expect(filters.remove(rule.id)).toBeTrue();
    expect(store.listObservations()).toHaveLength(2);
    expect(filters.remove(rule.id)).toBeFalse();
  });

  test("similar-content rules filter other groups and legacy messages, not other sources; reject unsafe targets", () => {
    const { store, observation, filters } = fixture();
    filters.addFromObservation(observation, "similar");
    expect(matchesMessageFilter({ chatId: "oc_new", text: nextSample }, filters.list())).toBeTrue();
    const dedup = filters.addFromObservation({ ...observation, body: nextSample, metadata: {} }, "similar");
    expect(dedup.id).toBe(filters.list()[0]!.id);
    expect(store.ingest({ source: "messages", coverage: "complete", observations: [{ ...observation, externalId: "legacy", body: nextSample, metadata: {} }] }).inserted).toBe(0);
    expect(store.ingest({ source: "mail", coverage: "complete", observations: [{ ...observation, source: "mail", externalId: "mail", body: nextSample }] }).inserted).toBe(1);
    expect(store.listObservations().some(o => o.source === "mail")).toBeTrue();
    expect(() => filters.addFromObservation({ ...observation, metadata: {} }, "chat")).toThrow("Group chat ID");
    expect(() => filters.addFromObservation({ ...observation, metadata: { chatId: "dm", chatType: "p2p" } }, "chat")).toThrow("Group chat ID");
    expect(() => filters.addFromObservation({ ...observation, source: "mail" }, "chat")).toThrow("Only messages");
    expect(() => filters.addFromObservation({ ...observation, body: "通知", metadata: {} }, "similar")).toThrow("too short");
  });

  test("collector preserves source identity/full sample, parses JSON bodies, and filters before its item cap", () => {
    const { filters, observation } = fixture();
    filters.addFromObservation(observation, "chat");
    const rows = Array.from({ length: 30 }, (_, i) => ({ message_id: `muted-${i}`, chat_id: "oc_group", text: "different" }));
    const parsed = parseMessageSignals([...rows, {
      message_id: "visible", chat: { id: "oc_visible", name: "正常群", type: "group" }, body: { content: JSON.stringify({ text: sample.repeat(8) }) },
    }], filters.list());
    expect(parsed.summary).toMatchObject({ count: 1, filteredOut: 30 });
    expect(parsed.items[0]!.message?.chatId).toBe("oc_visible");
    expect(parsed.items[0]!.message?.text.length).toBeGreaterThan(220);
    expect(parsed.items[0]!.summary.length).toBe(220);
    expect(parsed.items[0]!.id).toBe("msg:visible");
  });

  test("rules remove signals from watch and daily synthesis, including an injected collector", async () => {
    const { store, signals, observation, filters } = fixture();
    const urgent = { ...signals, items: [ { ...signals.items[0]!, urgent: true } ] };
    filters.addFromObservation(observation, "chat");
    expect(filterCollectedMessages(urgent, store).sources[0]).toMatchObject({ count: 0, filteredOut: 1 });
    const watch = await runWatch({ store, stateDir: store.stateDir, dryRun: true, skipInvestScan: true, collectFn: async () => urgent, sendCard: async () => { throw new Error("must not send"); } });
    expect(watch.count).toBe(0);
    expect(watch.pushed).toBeFalse();
    let prompt = "";
    const brief = await runDailyBrief({ store, stateDir: store.stateDir, dryRun: true, collectFn: async () => signals, synthesizeFn: async text => { prompt = text; return JSON.stringify({ overview: "", items: [] }); } });
    expect(prompt).not.toContain(sample);
    expect(brief.signals.items.map(item => item.id)).toEqual(["msg:m2"]);
  });

  test("message cards carry original observation IDs and both rule choices; daily synthesis IDs are validated", async () => {
    const { store, signals, observation } = fixture();
    const brief = await runDailyBrief({ store, stateDir: store.stateDir, dryRun: true, collectFn: async () => signals, synthesizeFn: async () => JSON.stringify({ items: [{ title: "每日构建", sourceId: "msg:m1" }] }) });
    const card = buildInteractiveBriefCard("test", brief.brief, "messages:2");
    const btnVal = (b: any) => extractButtonCallbackValue(b)!;
    const filters = buttons(card).filter(b => btnVal(b).actionType === "filter_messages");
    expect(filters.map(b => btnVal(b).filterKind).sort()).toEqual(["chat", "similar"]);
    expect(filters.every(b => btnVal(b).observationId === observation.id && b.confirm)).toBeTrue();
    expect(filters.every(b => !btnVal(b).chatId && !btnVal(b).sample)).toBeTrue();
    const invalid = await runDailyBrief({ store, stateDir: store.stateDir, dryRun: true, collectFn: async () => signals, synthesizeFn: async () => JSON.stringify({ items: [{ sourceId: "invented-id" }] }) });
    expect(invalid.brief.items[0]!.messageObservation).toBeUndefined();
    let watchCard: Record<string, unknown> = {};
    await runWatch({ store, stateDir: store.stateDir, now: new Date(2026, 10, 30, 12), skipInvestScan: true, collectFn: async () => ({ ...signals, items: [{ ...signals.items[0]!, urgent: true }] }), sendCard: async card => { watchCard = card; return "watch-card"; } });
    expect(buttons(watchCard).filter(b => btnVal(b).actionType === "filter_messages")).toHaveLength(2);
    const cardStore = new ProactiveCardStore(store.database);
    expect(cardStore.render("watch-card")).toEqual(watchCard);
    let dailyCard: Record<string, unknown> = {};
    await runDailyBrief({ store, stateDir: store.stateDir, collectFn: async () => signals,
      synthesizeFn: async () => JSON.stringify({ items: [{ title: "每日构建", sourceId: "msg:m1" }] }),
      sendCard: async card => { dailyCard = card; return "daily-card"; },
    });
    expect(cardStore.render("daily-card")).toEqual(dailyCard);
  });

  test("JSON API creates/removes evidence-based filters and immediately updates the aggregate observation list", async () => {
    const { root, observation, store } = fixture();
    const call = async (path = "", method = "GET", body?: unknown) => {
      const request = new Request(`https://overload.local/api/proactive${path}`, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
      return (await proactiveRoute(request, new URL(request.url), { stateDir: root }))!;
    };
    const create = await call("/message-filters", "POST", { observationId: observation.id, kind: "chat", chatId: "oc_forged" });
    expect(create.status).toBe(201);
    const { item } = await create.json();
    expect(item.chatId).toBe("oc_group");
    const dashboard = await (await call()).json();
    expect(dashboard.messageFilters).toHaveLength(1);
    expect(dashboard.observations.map((o: any) => o.externalId)).toEqual(["msg:m2"]);
    expect((await call("/message-filters", "POST", { observationId: "missing", kind: "chat" })).status).toBe(404);
    expect((await call("/message-filters", "POST", { observationId: observation.id, kind: "arbitrary" })).status).toBe(400);
    expect((await call("/message-filters", "POST", { kind: "chat", chatId: "oc_forged" })).status).toBe(400);
    expect((await call("/message-filters", "POST", { observationId: observation.id, kind: "similar" })).status).toBe(201);
    expect((await (await call("/message-filters")).json()).items).toHaveLength(2);
    expect((await call(`/message-filters/${item.id}`, "DELETE")).status).toBe(200);
    expect(store.getObservation(observation.id)).toBeDefined();
  });

  test("Pulse renders actions, escapes samples, confirms scope, submits rule kind, and removes rules", async () => {
    const { store, observation, filters } = fixture();
    const window: any = {};
    let allow = true;
    let confirmation = "";
    runInNewContext(readFileSync("src/web/static/pulse.js", "utf8"), { window, document: { addEventListener() {} }, confirm: (text: string) => { confirmation = text; return allow; } });
    const state: any = { proactive: { observations: [observation] }, pulseTab: "overview" };
    const calls: any[] = [];
    const e = (value: unknown) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
    const ctx: any = { state, e, empty: (text: string) => text, head: () => "", formatTime: () => "", render() {}, refresh: async () => {}, post: async (...args: any[]) => calls.push(args), fetchJson: async (...args: any[]) => calls.push(args) };
    const html = window.OverloadPulse.render(ctx);
    expect(html).toContain("屏蔽此群");
    expect(html).toContain("屏蔽相似内容");
    allow = false;
    await window.OverloadPulse.handleAction("pulse-message-filter-chat", observation.id, {}, ctx);
    expect(calls).toHaveLength(0);
    allow = true;
    await window.OverloadPulse.handleAction("pulse-message-filter-chat", observation.id, {}, ctx);
    expect(confirmation).toContain("含高优消息");
    expect(calls[0]).toEqual(["/api/proactive/message-filters", { observationId: observation.id, kind: "chat" }]);
    await window.OverloadPulse.handleAction("pulse-message-filter-similar", observation.id, {}, ctx);
    expect(calls[1][1].kind).toBe("similar");
    const rule = filters.addFromObservation(observation, "similar");
    state.pulseTab = "settings";
    state.proactive.messageFilters = [{ ...rule, sample: "<script>alert(1)</script>" }];
    state.proactiveConfig = { config: {} };
    const settings = window.OverloadPulse.render(ctx);
    expect(settings).toContain("解除屏蔽");
    expect(settings).toContain("&lt;script>");
    expect(settings).not.toContain("<script>");
    await window.OverloadPulse.handleAction("pulse-message-filter-remove", rule.id, {}, ctx);
    expect(calls[2]).toEqual([`/api/proactive/message-filters/${rule.id}`, { method: "DELETE" }]);
    expect(store.listObservations()).toHaveLength(1);
  });
});

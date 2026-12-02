import { expect, test } from "bun:test";
import { EventDispatcher, LoggerLevel } from "@larksuiteoapi/node-sdk";
import { buildInteractiveBriefCard } from "../proactive/brief";
import { FeishuChannel } from "./feishu";
import {
  buildDecisionCard,
  buildReplyCard,
  buildSpawnRootCard,
  buildTurnStreamCard,
  CARDKIT_MAX_CONTENT_BYTES,
  splitCardChunks,
  utf8ByteLength,
} from "./feishu-cardkit";
import {
  classifyFeishuError,
  probeFeishuCardKitPermission,
  receipt,
  registerFeishuDispatcherHandlers,
  type FeishuRawClient,
} from "./feishu-helpers";

const CHAT = "oc_chat00000000000000000000000001";
const ROOT = "om_root00000000000000000000000001";
const TOPIC = "omt_topic000000000000000000000001";

type RecordedRequest = { url?: string; method?: string; data?: Record<string, unknown> };

function realSdk(respond: (request: RecordedRequest) => unknown) {
  const requests: RecordedRequest[] = [];
  const httpInstance = {
    async post(url: string) {
      if (url.includes("tenant_access_token"))
        return { code: 0, tenant_access_token: "t-test", expire: 7200 };
      throw new Error("unexpected post " + url);
    },
    async request(request: RecordedRequest) {
      requests.push(request);
      return respond(request);
    },
  };
  const instance = new FeishuChannel({
    appId: "cli_0123456789abcdef",
    appSecret: "secret",
    instanceId: "feishu-main",
    sdkOptions: {
      httpInstance: httpInstance as never,
      loggerLevel: LoggerLevel.fatal,
      logger: { error() {}, warn() {}, info() {}, debug() {}, trace() {} },
      cache: new Map() as never,
    },
  });
  return { instance, requests };
}

function httpError(status: number, code: number, headers: Record<string, string> = {}) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data: { code, msg: "error" }, headers },
  });
}

const progress = {
  deliveryUuid: "overload-progress-4f1c2a",
  address: { instanceId: "feishu-main", tenantId: "tenant", chatId: CHAT, rootMessageId: ROOT, threadId: TOPIC },
  title: "正在处理",
  text: "- 当前：正在处理",
};

test("CardKit streaming: streams element content, closes streaming_mode on terminal, and recovers from 300309", async () => {
  const { instance, requests } = realSdk(() => ({ code: 0, data: {} }));
  expect(
    await instance.updateProgress(ROOT, {
      ...progress,
      cardId: "card_stream_1",
      cardSequence: 0,
      streamOnly: true,
      outputText: "streaming chunk",
    }),
  ).toEqual({ state: "sent", messageId: ROOT, cardId: "card_stream_1", cardSequence: 1 });
  expect(requests[0].method).toBe("PUT");
  expect(requests[0].url).toEndWith("/open-apis/cardkit/v1/cards/card_stream_1/elements/reply_content/content");
  expect(requests[0].data).toMatchObject({ content: "streaming chunk", sequence: 1 });

  expect(
    await instance.updateProgress(ROOT, {
      ...progress,
      cardId: "card_stream_1",
      cardSequence: 1,
      terminal: true,
      state: "completed",
      outputText: "final answer",
    }),
  ).toEqual({ state: "sent", messageId: ROOT, cardId: "card_stream_1", cardSequence: 3 });
  expect(requests[1].method).toBe("PATCH");
  expect(requests[1].url).toEndWith("/open-apis/cardkit/v1/cards/card_stream_1/settings");
  expect(JSON.parse(requests[1].data!.settings as string)).toMatchObject({ config: { streaming_mode: false } });
  expect(requests[2].method).toBe("PUT");
  expect(requests[2].url).toEndWith("/open-apis/cardkit/v1/cards/card_stream_1");

  let first = true;
  const fallback = realSdk(() => {
    if (first) {
      first = false;
      throw httpError(400, 300309);
    }
    return { code: 0, data: {} };
  });
  expect(
    await fallback.instance.updateProgress(ROOT, {
      ...progress,
      cardId: "card_stream_2",
      cardSequence: 4,
      streamOnly: true,
      outputText: "late chunk",
    }),
  ).toEqual({ state: "sent", messageId: ROOT, cardId: "card_stream_2", cardSequence: 6 });
  expect(fallback.requests[1].method).toBe("PUT");
  expect(fallback.requests[1].url).toEndWith("/open-apis/cardkit/v1/cards/card_stream_2");
});

test("300317 sequence mismatch advances pre-allocated sequence and recovers inline", async () => {
  let seq = 0;
  let attempts = 0;
  const { instance, requests } = realSdk((request) => {
    if (request.url?.includes("/cardkit/v1/cards/card_seq_1/elements/")) {
      attempts++;
      if (attempts === 1) throw httpError(400, 300317);
    }
    return { code: 0, data: {} };
  });
  const receipt = await instance.updateProgress(ROOT, {
    ...progress,
    cardId: "card_seq_1",
    cardSequence: 0,
    allocateSequence: () => ++seq,
    streamOnly: true,
    outputText: "hello",
  });
  expect(receipt).toEqual({ state: "sent", messageId: ROOT, cardId: "card_seq_1", cardSequence: 2 });
  expect(seq).toBe(2);
  expect(requests.map((r) => r.data?.sequence)).toEqual([1, 2]);
});

test("missing cardkit:card:write (99991672) downgrades plain reply to im.v1 interactive card", async () => {
  const { instance, requests } = realSdk((request) => {
    if (request.url?.includes("/cardkit/v1/cards")) throw httpError(403, 99991672);
    return { code: 0, data: { message_id: "om_downgraded_1" } };
  });
  const res = await instance.send({
    deliveryId: "d",
    deliveryUuid: "overload-perm-1",
    address: progress.address,
    text: "plain reply",
  });
  expect(res).toEqual({ state: "sent", messageId: "om_downgraded_1" });
  const msgReq = requests.find((r) => r.url?.includes("/im/v1/messages"));
  expect(msgReq?.data?.msg_type).toBe("interactive");
  expect(msgReq?.data?.uuid).toBe("overload-perm-1-i");
});

test("EventDispatcher.invoke handles im.message.receive_v1 and card.action.trigger with dedupe and Toast", async () => {
  const dispatcher = new EventDispatcher({});
  const messages: string[] = [];
  const actions: string[] = [];
  registerFeishuDispatcherHandlers(
    dispatcher,
    { openId: "ou_bot", name: "Overload" },
    {
      onMessage: (m) => {
        messages.push(m.messageId);
      },
      onCardAction: async (a) => {
        actions.push(a.messageId);
        return { toast: { type: "success", content: "ok" } };
      },
    },
  );
  const msgPayload = {
    schema: "2.0",
    header: { event_id: "ev_msg_1", event_type: "im.message.receive_v1", tenant_key: "t1" },
    event: {
      sender: { sender_id: { open_id: "ou_user" } },
      message: {
        message_id: "om_in_1",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "hello" }),
        create_time: String(Date.now()),
      },
    },
  };
  await dispatcher.invoke(msgPayload);
  await dispatcher.invoke(msgPayload);
  expect(messages).toEqual(["om_in_1"]);

  const actionPayload = {
    schema: "2.0",
    header: { event_id: "ev_act_1", event_type: "card.action.trigger", tenant_key: "t1" },
    event: {
      operator: { open_id: "ou_user" },
      action: { tag: "button", value: { itemId: "item-1", revision: 1, answer: "approve" } },
      context: { open_message_id: "om_card_1", open_chat_id: "oc_1" },
    },
  };
  const first = await dispatcher.invoke(actionPayload);
  const dup = await dispatcher.invoke(actionPayload);
  expect(first).toEqual({ toast: { type: "success", content: "ok" } });
  expect(dup).toBeUndefined();
  expect(actions).toEqual(["om_card_1"]);
});

test("Card 2.0 builders include config.summary, text_tag_list, hidden empty placeholder, and terminal collapsible_panel", () => {
  const reply = buildReplyCard("第一行摘要\n正文内容");
  expect((reply.config as any).summary).toEqual({ content: "第一行摘要" });

  const decision = buildDecisionCard({
    deliveryId: "d1",
    address: progress.address,
    text: "需要确认",
    decision: { itemId: "i1", revision: 1, title: "审批发布", owner: "ou_1", options: ["approve", "deny"], state: "Awaiting decision" },
  });
  expect((decision.config as any).summary).toEqual({ content: "审批发布" });
  expect((decision.header as any).text_tag_list[0].text.content).toBe("待决策");

  const emptyStreaming = buildTurnStreamCard({ title: "处理中", statusText: "- 正在读取文件", streaming: true });
  expect(JSON.stringify(emptyStreaming)).not.toContain("正在生成回复");
  expect(emptyStreaming.body.elements.find((e) => e.element_id === "reply_content")?.content).toBe(" ");
  expect(emptyStreaming.config.width_mode).toBe("fill");
  expect(emptyStreaming.config.wide_screen_mode).toBeUndefined();
  expect(reply.config.width_mode).toBe("fill");
  expect(reply.config.wide_screen_mode).toBeUndefined();
  expect(decision.config.width_mode).toBe("fill");
  expect(decision.config.wide_screen_mode).toBeUndefined();
  const spawn = buildSpawnRootCard({ label: "派发任务", sourceMessageId: "om_1", promptText: "run" });
  expect(spawn.config.width_mode).toBe("fill");
  expect(spawn.config.wide_screen_mode).toBeUndefined();

  const terminalCard = buildTurnStreamCard({
    title: "已完成",
    statusText: "- 已完成 2 步",
    outputText: "最终回答",
    state: "completed",
    streaming: false,
  });
  expect(terminalCard.body.elements[0]).toMatchObject({ element_id: "reply_content", content: "最终回答" });
  expect(terminalCard.body.elements[1]).toMatchObject({ tag: "collapsible_panel", expanded: false });
});

test("probeFeishuCardKitPermission detects 99991672 in HTTP-200 payload and treats 300301 as available", async () => {
  const deniedClient = {
    cardkit: { v1: { card: { settings: async () => ({ code: 99991672, msg: "missing scope" }) } } },
  } as unknown as FeishuRawClient;
  expect(await probeFeishuCardKitPermission(deniedClient)).toEqual({ ok: false, reason: "99991672" });

  const missingCardClient = {
    cardkit: { v1: { card: { settings: async () => ({ code: 300301, msg: "card not found" }) } } },
  } as unknown as FeishuRawClient;
  expect(await probeFeishuCardKitPermission(missingCardClient)).toEqual({ ok: true });
});

test("missing cardkit:card:write (99991672) downgrades decision card creation to im.v1 interactive card", async () => {
  const { instance, requests } = realSdk((request) => {
    if (request.url?.includes("/cardkit/v1/cards")) throw httpError(403, 99991672);
    return { code: 0, data: { message_id: "om_dec_downgraded_1" } };
  });
  const res = await instance.send({
    deliveryId: "d-dec",
    deliveryUuid: "overload-dec-perm-1",
    address: progress.address,
    text: "need approval",
    decision: { itemId: "i1", revision: 1, title: "Approve?", owner: "ou_1", options: ["approve", "deny"], state: "open" },
  });
  expect(res).toEqual({ state: "sent", messageId: "om_dec_downgraded_1" });
  const msgReq = requests.find((r) => r.url?.includes("/im/v1/messages"));
  expect(msgReq?.data?.msg_type).toBe("interactive");
  expect(msgReq?.data?.uuid).toBe("overload-dec-perm-1-i");
});

test("splitCardChunks splits multi-byte CJK text by UTF-8 byte budget without corrupting characters", () => {
  const cjk = "中".repeat(12_000); // 12k chars = 36,000 UTF-8 bytes > 24,000 byte cap
  const parts = splitCardChunks(cjk);
  expect(parts.length).toBeGreaterThan(1);
  for (const part of parts) {
    expect(utf8ByteLength(part)).toBeLessThanOrEqual(CARDKIT_MAX_CONTENT_BYTES);
    expect(part).not.toContain("\uFFFD");
  }
  expect(parts.join("")).toBe(cjk);
});

test("200810 is retryable card_busy, 200860/300302/300315/300316 are format_error, and 200850 reopens streaming", async () => {
  expect(receipt(httpError(400, 200810))).toEqual({ state: "retryable", reason: "card_busy", retryAfterMs: 500 });
  for (const code of [200860, 300302, 300315, 300316]) {
    expect(classifyFeishuError(httpError(400, code)).kind).toBe("format_error");
  }

  let first = true;
  const { instance, requests } = realSdk(() => {
    if (first) {
      first = false;
      throw httpError(400, 200850);
    }
    return { code: 0, data: {} };
  });
  const res = await instance.updateProgress(ROOT, {
    ...progress,
    cardId: "card_timeout_1",
    cardSequence: 2,
    streamOnly: true,
    outputText: "resumed chunk",
  });
  expect(res).toEqual({ state: "sent", messageId: ROOT, cardId: "card_timeout_1", cardSequence: 5 });
  expect(requests[1].method).toBe("PATCH");
  expect(requests[1].url).toEndWith("/open-apis/cardkit/v1/cards/card_timeout_1/settings");
  expect(JSON.parse(requests[1].data!.settings as string)).toEqual({ config: { streaming_mode: true } });
  expect(requests[2].method).toBe("PUT");
  expect(requests[2].url).toEndWith("/open-apis/cardkit/v1/cards/card_timeout_1/elements/reply_content/content");
});

test("buildInteractiveBriefCard uses width_mode fill and enforces <30KB UTF-8 payload cap", () => {
  const card = buildInteractiveBriefCard(
    "简报",
    {
      overview: "概览",
      items: Array.from({ length: 30 }, (_, i) => ({
        category: "work",
        title: `超长事项 ${i}`,
        fact: "事实描述：".repeat(80),
        suggestion: "建议动作：".repeat(80),
        actionLabel: "立即推进",
        actionPrompt: "执行任务 ".repeat(40),
        ignoreRule: "忽略",
      })),
      agenda: ["日程 1"],
    },
    "overload:30",
  );
  expect((card.config as any).width_mode).toBe("fill");
  expect((card.config as any).wide_screen_mode).toBeUndefined();
  expect(Buffer.byteLength(JSON.stringify(card), "utf8")).toBeLessThanOrEqual(30_720);
});

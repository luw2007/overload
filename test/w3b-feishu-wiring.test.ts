import { describe, expect, test } from "bun:test";
import { FeishuChannel } from "../src/adapters/feishu";
import { loadFeishuConfig } from "../src/adapters/feishu-config";
import { parseMechanicalCommand } from "../src/adapters/feishu-router";
import { FakeFeishuTransport } from "../src/adapters/feishu-test-helpers";
import { FEISHU_CARD_HARD_LIMIT_BYTES, utf8JsonBytes } from "../src/adapters/cards-v2";
import { PersonalTopicService } from "../src/personal-agent/topics";
import { ProactiveStore } from "../src/proactive/store";
import { redeemExchangeTicket } from "../src/web/auth-tickets";
import type { ChannelEvent, ChannelMessage } from "../src/adapters/types";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMorningBriefCardV2, type FeishuCardV2 } from "../src/adapters/cards-v2";
import { saveFeishuConfig } from "../src/adapters/feishu-config";
import {
  createFeishuTransportPortFromClient,
  routeFeishuInboundV2,
  type FeishuRawClientLike,
} from "../src/adapters/feishu";
import type {
  FeishuPatchCardRequest,
  FeishuReplyCardRequest,
  FeishuSendCardRequest,
  FeishuTransportPort,
} from "../src/adapters/feishu-ports";
import { adaptFeishuTransportToChannelCardPort } from "../src/adapters/feishu-transport-adapter";
import { dispatchChannelDelivery } from "../src/adapters/outcome-return";
import { lookupOutboundMessage } from "../src/adapters/store";
import {
  deliverMorningBriefViaUnifiedChannel,
  resolveBriefFeishuChatId,
} from "../src/proactive/brief";
import { verifyEvidenceEnvelope } from "../src/proactive/evidence-envelope";
import {
  evaluatePulseAttentionGate,
  freezePulseSignalEvidence,
} from "../src/proactive/pulse";

function sampleCard(): FeishuCardV2 {
  return buildMorningBriefCardV2({
    cardId: "card_sample",
    items: [{ id: "sig_1", title: "测试信号", summary: "摘要内容" }],
  });
}

function makeTempStateDir(): string {
  return mkdtempSync(join(tmpdir(), "overload-w3b-"));
}

describe("Wave 3B: adaptFeishuTransportToChannelCardPort (feishu-transport-adapter.ts)", () => {
  test("maps deliveryId -> uuid, enforces om_* reply anchor guard, and folds timeouts/unknown errors to unknown (INV-07)", async () => {
    const sent: FeishuSendCardRequest[] = [];
    const replied: FeishuReplyCardRequest[] = [];
    const baseTransport: FeishuTransportPort = {
      async sendCard(req) {
        sent.push(req);
        return { messageId: "om_sent_101", chatId: req.chatId };
      },
      async replyCard(req) {
        replied.push(req);
        return { messageId: "om_reply_202", threadId: "omt_t_1", chatId: req.chatId };
      },
      async patchCard(_req: FeishuPatchCardRequest) {},
      async recallMessage(_id: string) {},
      async getChatInfo(_chatId: string) {
        return null;
      },
    };

    const port = adaptFeishuTransportToChannelCardPort(baseTransport);
    const card = sampleCard();

    // 1. sendCard maps deliveryId -> uuid
    const sRes = await port.sendCard({
      chatId: "oc_chat_1",
      card,
      businessKey: "brief:2026-12-02",
      deliveryId: "deliv-uuid-1234",
    });
    expect(sRes).toEqual({ state: "sent", messageId: "om_sent_101" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.uuid).toBe("deliv-uuid-1234");

    // 2. replyCard forwards rootMessageId -> replyToMessageId with om_* guard
    const rOk = await port.replyCard!({
      chatId: "oc_chat_1",
      rootMessageId: "om_root_1",
      replyInThread: true,
      card,
      businessKey: "outcome:t1:r1:thread",
      deliveryId: "deliv-uuid-5678",
    });
    expect(rOk).toEqual({ state: "sent", messageId: "om_reply_202" });
    expect(replied).toHaveLength(1);
    expect(replied[0]!.replyToMessageId).toBe("om_root_1");
    expect(replied[0]!.uuid).toBe("deliv-uuid-5678");

    // 3. Illegal omt_ thread ID as rootMessageId is blocked before hitting transport.replyCard
    const rBad = await port.replyCard!({
      chatId: "oc_chat_1",
      rootMessageId: "omt_illegal_thread",
      card,
      businessKey: "outcome:t1:r2:thread",
      deliveryId: "deliv-uuid-bad",
    });
    expect(rBad.state).toBe("failed");
    expect(rBad.reason).toContain("omt_");
    expect(replied).toHaveLength(1);

    // 4. INV-07: network timeout & unknown exception fold to `{ state: "unknown" }`
    const timeoutErr = Object.assign(new Error("socket hang up timed out"), { code: "ETIMEDOUT" });
    const timeoutPort = adaptFeishuTransportToChannelCardPort({
      ...baseTransport,
      async sendCard() {
        throw timeoutErr;
      },
    });
    const tRes = await timeoutPort.sendCard({
      chatId: "oc_chat_1",
      card,
      businessKey: "k_timeout",
      deliveryId: "deliv-timeout",
    });
    expect(tRes.state).toBe("unknown");

    const unknownPort = adaptFeishuTransportToChannelCardPort({
      ...baseTransport,
      async sendCard() {
        throw new Error("unexpected gateway EOF");
      },
    });
    const uRes = await unknownPort.sendCard({
      chatId: "oc_chat_1",
      card,
      businessKey: "k_unknown",
      deliveryId: "deliv-unknown",
    });
    expect(uRes.state).toBe("unknown");

    // 5. Rate-limit (429) maps to retryable; permission_denied (403) maps to failed
    const ratePort = adaptFeishuTransportToChannelCardPort({
      ...baseTransport,
      async sendCard() {
        throw { status: 429, headers: { "retry-after": "3" } };
      },
    });
    const rlRes = await ratePort.sendCard({
      chatId: "oc_chat_1",
      card,
      businessKey: "k_rl",
      deliveryId: "deliv-rl",
    });
    expect(rlRes.state).toBe("retryable");
    expect(rlRes.retryAfterMs).toBe(3000);

    // Verify unknown state persists in channel_deliveries and blocks auto-retry
    const db = new Database(":memory:");
    const d1 = await dispatchChannelDelivery(
      {
        businessKey: "inv07:brief:1",
        conversationId: "brief:oc_chat_1",
        chatId: "oc_chat_1",
        card,
        cardKind: "brief",
      },
      { db, transport: timeoutPort },
    );
    expect(d1.ok).toBe(false);
    expect(d1.state).toBe("unknown");
    const d2 = await dispatchChannelDelivery(
      {
        businessKey: "inv07:brief:1",
        conversationId: "brief:oc_chat_1",
        chatId: "oc_chat_1",
        card,
        cardKind: "brief",
      },
      { db, transport: port },
    );
    expect(d2.deduplicated).toBe(true);
    expect(d2.state).toBe("unknown");
    db.close();
  });
});

describe("Wave 3B: brief.ts unified delivery, deduplication, and wild client removal", () => {
  test("deliverMorningBriefViaUnifiedChannel uses loadFeishuConfig + channel_deliveries idempotency", async () => {
    const dir = makeTempStateDir();
    try {
      saveFeishuConfig(
        {
          appId: "cli_unified_01",
          appSecret: "sec_unified_01",
          ownerOpenId: "ou_owner_01",
          ownerChatId: "oc_owner_dm_01",
          ambientWake: false,
        },
        { stateDir: dir },
      );

      expect(resolveBriefFeishuChatId({ stateDir: dir })).toBe("oc_owner_dm_01");

      const db = new Database(":memory:");
      let sendCount = 0;
      const transport: FeishuTransportPort = {
        async sendCard(req) {
          sendCount += 1;
          expect(req.chatId).toBe("oc_owner_dm_01");
          expect(req.card.schema).toBe("2.0");
          expect(req.uuid).toBeDefined();
          return { messageId: `om_brief_${sendCount}`, chatId: req.chatId };
        },
        async replyCard() {
          throw new Error("unused");
        },
        async patchCard() {},
        async recallMessage() {},
        async getChatInfo() {
          return null;
        },
      };

      const input = {
        cardId: "morning_2026_12_02",
        businessKey: "brief:2026-12-02:daily",
        dateLabel: "2026-12-02",
        feishuConfigOptions: { stateDir: dir },
        items: [
          {
            id: "sig_1",
            title: "数据库主从延迟告警",
            summary: "主从同步延迟达到 4.2s",
            chatId: "oc_ops",
            chatName: "SRE 群",
          },
        ],
      };

      const first = await deliverMorningBriefViaUnifiedChannel(db, input, transport);
      expect(first.ok).toBe(true);
      expect(first.deduplicated).toBe(false);
      expect(first.messageId).toBe("om_brief_1");
      expect(sendCount).toBe(1);

      // Outbound ledger recorded the sent brief card
      const hit = lookupOutboundMessage(db, "om_brief_1");
      expect(hit?.card_kind).toBe("brief");
      expect(hit?.chat_id).toBe("oc_owner_dm_01");

      // Second call with identical businessKey short-circuits via channel_deliveries
      const second = await deliverMorningBriefViaUnifiedChannel(db, input, transport);
      expect(second.ok).toBe(true);
      expect(second.deduplicated).toBe(true);
      expect(second.messageId).toBe("om_brief_1");
      expect(sendCount).toBe(1);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("brief.ts no longer embeds wild @larksuiteoapi/node-sdk client or hardcoded two-file auth", () => {
    const source = readFileSync(join(import.meta.dir, "../src/proactive/brief.ts"), "utf8");
    expect(source).not.toContain("@larksuiteoapi/node-sdk");
    expect(source).not.toContain("feishu-app.json");
    expect(source).not.toContain("feishu-auth.json");
    expect(source).not.toContain("tenant_access_token");
  });
});

describe("Wave 3B: pulse.ts INV-09 attention breaker & evidence envelope wiring", () => {
  test("evaluatePulseAttentionGate enforces pending-gate backpressure, quiet hours, rigid bypass, and dedup", () => {
    // Gate 3: pending approval gate suppresses elastic nudge
    const suppressed = evaluatePulseAttentionGate(
      { signalId: "s1", kind: "elastic_nudge", dedupKey: "k1" },
      { now: "2026-12-02T03:00:00.000Z", pendingGateCount: 2, dailyElasticSentCount: 0 },
    );
    expect(suppressed.decision).toBe("suppress");
    expect(suppressed.triggeredGate).toBe("gate3_pending_gate_backpressure");

    // Gate 2: quiet hours (23:00 UTC+8 = 15:00 UTC) defers elastic nudge
    const deferred = evaluatePulseAttentionGate(
      { signalId: "s2", kind: "elastic_nudge", dedupKey: "k2" },
      { now: "2026-12-02T15:00:00.000Z", pendingGateCount: 0, dailyElasticSentCount: 0 },
    );
    expect(deferred.decision).toBe("defer");
    expect(deferred.triggeredGate).toBe("gate2_quiet_hours");

    // Gate 1: rigid_upcoming within 36h bypasses quiet hours and pending gates
    const bypassed = evaluatePulseAttentionGate(
      {
        signalId: "s3",
        kind: "rigid_upcoming",
        dedupKey: "k3",
        dueAt: "2026-12-03T01:00:00.000Z",
      },
      { now: "2026-12-02T15:00:00.000Z", pendingGateCount: 3, dailyElasticSentCount: 99 },
    );
    expect(bypassed.decision).toBe("allow");
    expect(bypassed.rigidBypassApplied).toBe(true);
  });

  test("freezePulseSignalEvidence freezes both SignalItem-like and EvidenceEnvelopeInput objects", () => {
    const env1 = freezePulseSignalEvidence({
      id: "sig_pulse_1",
      source: "messages",
      title: "生产网关告警",
      summary: "延迟 P99 升至 1.8s",
      chatId: "oc_sre",
      messageIds: ["om_2", "om_1"],
      timestamp: "2026-12-02T08:00:00.000Z",
    });
    expect(Object.isFrozen(env1)).toBe(true);
    expect(env1.messageIds).toEqual(["om_1", "om_2"]);
    expect(verifyEvidenceEnvelope(env1).valid).toBe(true);

    const env2 = freezePulseSignalEvidence({
      signalId: "sig_pulse_2",
      chatId: "oc_dev",
      messageIds: ["om_9"],
      title: "发布窗口确认",
      summary: "今晚 21:00 冻结主干",
      capturedAt: "2026-12-02T09:00:00.000Z",
    });
    expect(verifyEvidenceEnvelope(env2).valid).toBe(true);
  });
});

describe("Wave 3B: feishu.ts createFeishuTransportPortFromClient & routeFeishuInboundV2", () => {
  test("createFeishuTransportPortFromClient bridges send/reply/patch/recall/getChatInfo with om_* guard", async () => {
    const calls: string[] = [];
    const mockClient: FeishuRawClientLike = {
      im: {
        v1: {
          message: {
            async create(payload) {
              calls.push(`create:${payload.data.receive_id}:${payload.data.uuid ?? ""}`);
              return { code: 0, data: { message_id: "om_created_1", chat_id: payload.data.receive_id } };
            },
            async reply(payload) {
              calls.push(`reply:${payload.path.message_id}:${payload.data.reply_in_thread}`);
              return { code: 0, data: { message_id: "om_replied_2", thread_id: "omt_99" } };
            },
            async patch(payload) {
              calls.push(`patch:${payload.path.message_id}`);
              return { code: 0 };
            },
            async delete(payload) {
              calls.push(`delete:${payload.path.message_id}`);
              return { code: 0 };
            },
          },
          chat: {
            async get(payload) {
              calls.push(`chat.get:${payload.path.chat_id}`);
              return { code: 0, data: { chat_type: "group", chat_mode: "topic", name: "研发话题群" } };
            },
          },
        },
      },
    };

    const port = createFeishuTransportPortFromClient(mockClient);
    const card = sampleCard();

    const s = await port.sendCard({ chatId: "oc_1", card, uuid: "u_1" });
    expect(s.messageId).toBe("om_created_1");

    const r = await port.replyCard({ replyToMessageId: "om_created_1", replyInThread: true, card });
    expect(r.messageId).toBe("om_replied_2");
    expect(r.threadId).toBe("omt_99");

    await expect(
      port.replyCard({ replyToMessageId: "omt_99", replyInThread: true, card }),
    ).rejects.toThrow(/om_/);

    await port.patchCard({ messageId: "om_created_1", card });
    await port.recallMessage("om_created_1");

    const info = await port.getChatInfo("oc_1");
    expect(info?.chat_mode).toBe("topic");
    expect(info?.name).toBe("研发话题群");

    expect(calls).toEqual([
      "create:oc_1:u_1",
      "reply:om_created_1:true",
      "patch:om_created_1",
      "delete:om_created_1",
      "chat.get:oc_1",
    ]);

    // Fallback recall via client.request DELETE /open-apis/im/v1/messages/:message_id
    const reqCalls: Array<{ method: string; url: string }> = [];
    const fallbackPort = createFeishuTransportPortFromClient({
      async request(p) {
        reqCalls.push(p);
        return { code: 0 };
      },
    });
    await fallbackPort.recallMessage("om_fallback_77");
    expect(reqCalls).toEqual([
      { method: "DELETE", url: "/open-apis/im/v1/messages/om_fallback_77" },
    ]);
  });

  test("routeFeishuInboundV2 delegates to decideFeishuRoute hydrated from unified loadFeishuConfig", () => {
    const dir = makeTempStateDir();
    try {
      saveFeishuConfig(
        {
          appId: "cli_v2",
          appSecret: "sec_v2",
          ownerOpenId: "ou_owner_v2",
          followOpenIds: ["ou_vip_boss"],
          ambientWake: false,
        },
        { stateDir: dir },
      );

      // Owner mechanical command
      const cmd = routeFeishuInboundV2(
        {
          messageId: "om_1",
          chatId: "oc_dm",
          chatType: "p2p",
          senderOpenId: "ou_owner_v2",
          text: "/status",
        },
        { selfOpenId: "ou_bot", feishuConfigOptions: { stateDir: dir } },
      );
      expect(cmd.kind).toBe("mechanical_command");

      // VIP follow signal
      const vip = routeFeishuInboundV2(
        {
          messageId: "om_2",
          chatId: "oc_group",
          chatType: "group",
          senderOpenId: "ou_vip_boss",
          text: "明天上午评审架构方案",
        },
        { selfOpenId: "ou_bot", feishuConfigOptions: { stateDir: dir } },
      );
      expect(vip.kind).toBe("vip_follow_signal");

      // Ambient non-mention message stays silent
      const amb = routeFeishuInboundV2(
        {
          messageId: "om_3",
          chatId: "oc_group",
          chatType: "group",
          senderOpenId: "ou_random_user",
          text: "下午喝咖啡吗",
        },
        { selfOpenId: "ou_bot", feishuConfigOptions: { stateDir: dir } },
      );
      expect(amb.kind).toBe("ambient_observe");
      if (amb.kind === "ambient_observe") expect(amb.ambientWake).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("200p Remediation Closure: P0-4 / P1-1 / P2-1 / P2-2 / P2-3", () => {
  test("P0-4: FeishuChannel.send sends structured outbound.card and CardKit 2.0 JSON text as interactive with <=28KB budget", async () => {
    const fake = new FakeFeishuTransport();
    const channel = new FeishuChannel({
      appId: "cli_p04",
      appSecret: "sec_p04",
      instanceId: "inst_p04",
      enableOAuthAutoRefresh: false,
      createTransport: () => fake,
    });
    const addr = { instanceId: "inst_p04", tenantId: "t_1", chatId: "oc_p04" };
    const hugeCard: FeishuCardV2 = {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: { title: { tag: "plain_text", content: "超大回流卡片" }, template: "blue" },
      body: {
        direction: "vertical",
        elements: [{ tag: "markdown", content: "测试内容 ".repeat(6000) }],
      },
    };
    expect(utf8JsonBytes(hugeCard)).toBeGreaterThan(FEISHU_CARD_HARD_LIMIT_BYTES);

    // 1) Explicit outbound.card
    const msgWithCard = {
      deliveryId: "d_p04_1",
      address: addr,
      text: "可读降级摘要",
      card: hugeCard as unknown as Record<string, unknown>,
    } as ChannelMessage & { card?: Record<string, unknown> };
    const r1 = await channel.send(msgWithCard);
    expect(r1.state).toBe("sent");
    expect(fake.createdCards.length).toBe(1);
    const createdCard1 = fake.createdCards[0]!.card;
    expect(createdCard1.schema).toBe("2.0");
    expect(utf8JsonBytes(createdCard1)).toBeLessThanOrEqual(FEISHU_CARD_HARD_LIMIT_BYTES);
    expect((fake.sent[0]!.input as Record<string, unknown>).card).toBeDefined();

    // 2) Serialized CardKit 2.0 JSON string in outbound.text
    const r2 = await channel.send({
      deliveryId: "d_p04_2",
      address: addr,
      text: JSON.stringify(sampleCard()),
    });
    expect(r2.state).toBe("sent");
    expect(fake.createdCards.length).toBe(2);
    const createdCard2 = fake.createdCards[1]!.card;
    expect(createdCard2.schema).toBe("2.0");
    expect((fake.sent[1]!.input as Record<string, unknown>).card).toBeDefined();
  });

  test("P1-1: spawnTopicThreadTx, V2 gate/mutation cards, and security_gate_decision + revoke_external_message + mutation_receipt_action callbacks", async () => {
    const dir = makeTempStateDir();
    const prevAuth = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
    const prevCfg = process.env.OVERLOAD_FEISHU_CONFIG_FILE;
    try {
      const cfgPath = join(dir, "feishu.json");
      saveFeishuConfig(
        {
          appId: "cli_p11",
          appSecret: "sec_p11",
          ownerOpenId: "ou_owner_p11",
          ownerChatId: "oc_p11",
          instanceId: "inst_p11",
          tenantKey: "t_p11",
        },
        { configPath: cfgPath },
      );
      delete process.env.OVERLOAD_CHANNEL_AUTH_FILE;
      process.env.OVERLOAD_FEISHU_CONFIG_FILE = cfgPath;

      const store = new ProactiveStore(dir);
      const topics = new PersonalTopicService(store);
      const startedTopic = topics.startTopic({ title: "P1-1 线程事务测试", task: "验证 M0/M1 绑定", invocationId: "inv_p11_1" });
      if (startedTopic.status !== "started" && startedTopic.status !== "reused") throw new Error("startTopic failed");
      const topic = { id: startedTopic.topicId };
      const fake = new FakeFeishuTransport();
      let seqMsg = 0;
      fake.send = async (to, input, options = {}) => { fake.sent.push({ to, input, options }); return { messageId: `om_fake_${++seqMsg}` }; };
      const origReply = fake.client.im.v1.message.reply;
      fake.client.im.v1.message.reply = async (payload) => { const r = await origReply(payload); return { ...r, data: { ...r.data, thread_id: "omt_spawn_1" } }; };
      const events: ChannelEvent[] = [];
      let undoTokenSeen = "";
      const recalledIds: string[] = [];

      const channel = new FeishuChannel({
        appId: "cli_p11",
        appSecret: "sec_p11",
        instanceId: "inst_p11",
        proactiveStateDir: dir,
        db: store.database,
        enableOAuthAutoRefresh: false,
        createTransport: () => fake,
        executeUndo: (token) => {
          undoTokenSeen = token;
          return { ok: true, summary: `已回滚变更 ${token}` };
        },
        recallTransport: async (extId) => {
          recalledIds.push(extId);
          return { ok: true, statusCode: 200 };
        },
      });
      await channel.start(async (ev) => {
        events.push(ev);
      });

      // 1) spawnTopicThread -> spawnTopicThreadTx
      const spawned = await channel.spawnTopicThread(
        { instanceId: "inst_p11", tenantId: "t_p11", chatId: "oc_p11" },
        { label: "M0/M1 话题", promptText: "执行测试", uuid: "u_spawn_1", topicId: topic.id, db: store.database },
      );
      expect(spawned.rootMessageId.startsWith("om_")).toBe(true);
      const refreshedTopic = topics.getTopicDetail(topic.id)!.topic;
      expect(refreshedTopic.feishuRootOmId).toBe(spawned.rootMessageId);

      // 2) sendSecurityGateCard & sendMutationReceiptCard
      const gateReceipt = await channel.sendSecurityGateCard(
        { instanceId: "inst_p11", tenantId: "t_p11", chatId: "oc_p11" },
        {
          cardId: "card_gate_1",
          itemId: "item_gate_1",
          approvalId: "appr_gate_1",
          targetVersion: 2,
          title: "删除生产配置",
          humanConclusion: "请求执行高危删除",
          canonicalTarget: "/etc/prod.conf",
          expiresAt: Date.now() + 60_000,
          evidenceDetails: ["diff: -10 lines"],
        },
      );
      expect(gateReceipt.state).toBe("sent");
      const mutReceipt = await channel.sendMutationReceiptCard(
        { instanceId: "inst_p11", tenantId: "t_p11", chatId: "oc_p11" },
        {
          cardId: "card_mut_1",
          mutationId: "mut_1",
          resourceLabel: "MEMORY.md",
          fromRevision: 3,
          toRevision: 4,
          summary: "追加偏好规则",
        },
      );
      expect(mutReceipt.state).toBe("sent");

      // 3) V2 security_gate_decision callback
      const gateToast = await fake.emit("cardAction", {
        messageId: "om_gate_msg",
        chatId: "oc_p11",
        operator: { openId: "ou_owner_p11" },
        action: {
          value: {
            kind: "security_gate_decision",
            cardId: "card_gate_1",
            itemId: "item_gate_1",
            approvalId: "appr_gate_1",
            targetVersion: 2,
            answer: "approve",
            grantScope: "once",
          },
        },
        raw: { header: { event_id: "ev_gate_1", tenant_key: "t_p11" } },
      });
      expect(gateToast?.toast?.type).toBe("success");
      expect(events.some((e) => e.kind === "decision" && e.itemId === "item_gate_1")).toBe(true);

      // 4) V2 revoke_external_message callback -> message-recaller.ts
      const task = store.createTask({ title: "外发任务", description: "测试外发撤回" });
      const appr = store.createApproval(task.id, { kind: "deliver_local", payload: { to: "oc_p11" } });
      store.recordExternalMessageReceipt({
        approvalId: appr.id,
        externalMessageId: "om_ext_recall_1",
        targetChatId: "oc_p11",
        sentAt: new Date().toISOString(),
      });
      const recallToast = await fake.emit("cardAction", {
        messageId: "om_gate_msg",
        chatId: "oc_p11",
        operator: { openId: "ou_owner_p11" },
        action: {
          value: {
            kind: "revoke_external_message",
            approvalId: appr.id,
            externalMessageId: "om_ext_recall_1",
          },
        },
        raw: { header: { event_id: "ev_recall_1", tenant_key: "t_p11" } },
      });
      expect(recallToast?.toast?.type).toBe("success");
      expect(recalledIds).toEqual(["om_ext_recall_1"]);

      // Second recall click is idempotently deduplicated
      const recallToast2 = await fake.emit("cardAction", {
        messageId: "om_gate_msg",
        chatId: "oc_p11",
        operator: { openId: "ou_owner_p11" },
        action: {
          value: {
            kind: "revoke_external_message",
            approvalId: appr.id,
            externalMessageId: "om_ext_recall_1",
          },
        },
        raw: { header: { event_id: "ev_recall_2", tenant_key: "t_p11" } },
      });
      expect(recallToast2?.toast?.type).toBe("info");
      expect(recalledIds.length).toBe(1);

      // 5) mutation_receipt_action callback -> buildMutationReceiptCardV2(reverted: true)
      const undoToast = await fake.emit("cardAction", {
        messageId: "om_mut_msg",
        chatId: "oc_p11",
        operator: { openId: "ou_owner_p11" },
        action: {
          value: {
            kind: "mutation_receipt_action",
            mutationId: "mut_1",
            resourceLabel: "MEMORY.md",
            fromRevision: 3,
            toRevision: 4,
          },
        },
        raw: { header: { event_id: "ev_undo_1", tenant_key: "t_p11" } },
      });
      expect(undoToast?.toast?.type).toBe("success");
      expect(undoTokenSeen).toBe("mut_1");
      const lastPatch = fake.patches[fake.patches.length - 1]!;
      expect(JSON.stringify(lastPatch.card)).toContain("变更已撤销");

      await channel.stop();
      store.close();
    } finally {
      if (prevAuth === undefined) delete process.env.OVERLOAD_CHANNEL_AUTH_FILE;
      else process.env.OVERLOAD_CHANNEL_AUTH_FILE = prevAuth;
      if (prevCfg === undefined) delete process.env.OVERLOAD_FEISHU_CONFIG_FILE;
      else process.env.OVERLOAD_FEISHU_CONFIG_FILE = prevCfg;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("P2-1: User OAuth 10m background auto-refresh persists token, cleans timer on stop(), and fetches history messages", async () => {
    const dir = makeTempStateDir();
    try {
      const cfgPath = join(dir, "feishu.json");
      saveFeishuConfig(
        {
          appId: "cli_oauth",
          appSecret: "sec_oauth",
          ownerOpenId: "ou_owner",
          oauth: {
            userAccessToken: "u_old_token",
            refreshToken: "r_old_token",
            expiresAt: Date.now() + 60_000, // expiring within 10m buffer
          },
        },
        { configPath: cfgPath },
      );

      let refreshCalls = 0;
      const fake = new FakeFeishuTransport();
      const channel = new FeishuChannel({
        appId: "cli_oauth",
        appSecret: "sec_oauth",
        instanceId: "inst_oauth",
        createTransport: () => fake,
        oauthConfigOptions: { configPath: cfgPath },
        oauthRefreshIntervalMs: 30,
        oauthRefreshFn: async ({ refreshToken, nowMs }) => {
          refreshCalls++;
          return {
            userAccessToken: `u_refreshed_${refreshCalls}`,
            refreshToken: `${refreshToken}_next`,
            expiresAt: nowMs + 7200_000,
          };
        },
        oauthFetchImpl: (async (_url: string, init?: RequestInit) => {
          const authHeader = (init?.headers as Record<string, string>)?.Authorization ?? "";
          expect(authHeader).toMatch(/^Bearer u_refreshed_/);
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  {
                    message_id: "om_hist_1",
                    chat_id: "oc_hist",
                    msg_type: "text",
                    create_time: "1733200000000",
                    sender: { id: "ou_sender_1", sender_type: "user" },
                    body: { content: JSON.stringify({ text: "历史上下文消息" }) },
                  },
                ],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }) as unknown as typeof fetch,
      });

      await channel.start(async () => {});
      await new Promise((r) => setTimeout(r, 80));
      await channel.stop();

      const callsAfterStop = refreshCalls;
      expect(callsAfterStop).toBeGreaterThanOrEqual(1);
      const persisted = loadFeishuConfig({ configPath: cfgPath });
      expect(persisted?.oauth?.userAccessToken).toMatch(/^u_refreshed_/);

      // Verify timer stopped cleanly (no further refreshes after stop)
      await new Promise((r) => setTimeout(r, 80));
      expect(refreshCalls).toBe(callsAfterStop);

      // Verify User OAuth history plane fetch
      const history = await channel.fetchChatHistory("oc_hist", { pageSize: 10 });
      expect(history.ok).toBe(true);
      if (history.ok) {
        expect(history.messages.length).toBe(1);
        expect(history.messages[0]!.messageId).toBe("om_hist_1");
        expect(history.messages[0]!.text).toBe("历史上下文消息");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("P2-2 & P2-3: Business group silent ambient/VIP persistence (0 group replies) + /manager HMAC deep link & triage_now", async () => {
    const dir = makeTempStateDir();
    const prevAuth = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
    const prevCfg = process.env.OVERLOAD_FEISHU_CONFIG_FILE;
    try {
      const cfgPath = join(dir, "feishu.json");
      saveFeishuConfig(
        {
          appId: "cli_p2",
          appSecret: "sec_p2",
          ownerOpenId: "ou_owner_p2",
          ownerChatId: "oc_dm_p2",
          instanceId: "inst_p2",
          tenantKey: "t_p2",
          followOpenIds: ["ou_vip_p2"],
        },
        { configPath: cfgPath },
      );
      delete process.env.OVERLOAD_CHANNEL_AUTH_FILE;
      process.env.OVERLOAD_FEISHU_CONFIG_FILE = cfgPath;

      const store = new ProactiveStore(dir);
      const fake = new FakeFeishuTransport();
      const channel = new FeishuChannel({
        appId: "cli_p2",
        appSecret: "sec_p2",
        instanceId: "inst_p2",
        proactiveStateDir: dir,
        db: store.database,
        webBaseUrl: "http://127.0.0.1:4870",
        followOpenIds: ["ou_vip_p2"],
        enableOAuthAutoRefresh: false,
        createTransport: () => fake,
      });
      await channel.start(async () => {});

      // P2-2a: Ambient non-mention message in group -> persisted silently, 0 replies
      await fake.emit("message", {
        messageId: "om_amb_1",
        chatId: "oc_biz_group",
        chatType: "group",
        senderId: "ou_colleague",
        content: "今天发布窗口定在晚上 8 点",
        createTime: Date.now(),
        mentionedBot: false,
        raw: { header: { event_id: "ev_amb_1", tenant_key: "t_p2" } },
      });

      // P2-2b: VIP non-mention message in group -> persisted with isVip + feishu_vip_signal event, 0 replies
      await fake.emit("message", {
        messageId: "om_vip_1",
        chatId: "oc_biz_group",
        chatType: "group",
        senderId: "ou_vip_p2",
        content: "请优先对齐 Q4 架构评审结论",
        createTime: Date.now(),
        mentionedBot: false,
        raw: { header: { event_id: "ev_vip_1", tenant_key: "t_p2" } },
      });

      expect(fake.sent.length).toBe(0); // Strict zero group spam!
      const obs = store.listObservations(20);
      expect(obs.some((o) => o.externalId === "om_amb_1")).toBe(true);
      const vipObs = obs.find((o) => o.externalId === "om_vip_1");
      expect(vipObs).toBeDefined();
      expect((vipObs?.metadata as Record<string, unknown>)?.isVip).toBe(true);
      expect(store.getSetting("feishu:ambient_cursor:oc_biz_group")).toBeTruthy();
      expect(store.listEvents(20).some((e) => e.kind === "feishu_vip_signal")).toBe(true);

      // P2-3a: Router parses /manager & /triage_now
      expect(parseMechanicalCommand("/manager")?.command).toBe("manager");
      expect(parseMechanicalCommand("/triage_now")?.command).toBe("triage_now");
      expect(parseMechanicalCommand("/triage")?.command).toBe("triage_now");

      // P2-3b: Owner /manager -> JSON 2.0 summary card with HMAC exchange ticket deep link
      await fake.emit("message", {
        messageId: "om_mgr_1",
        chatId: "oc_dm_p2",
        chatType: "p2p",
        senderId: "ou_owner_p2",
        content: "/manager",
        createTime: Date.now(),
        mentionedBot: false,
        raw: { header: { event_id: "ev_mgr_1", tenant_key: "t_p2" } },
      });
      expect(fake.createdCards.length).toBe(1);
      const mgrCardRaw = JSON.stringify(fake.createdCards[0]!.card);
      expect(mgrCardRaw).toContain("/auth/exchange?ticket=");
      expect(mgrCardRaw).toContain("triage_now");
      const ticketMatch = /\/auth\/exchange\?ticket=([^"\s&]+)/.exec(mgrCardRaw);
      expect(ticketMatch).not.toBeNull();
      const redeemed = redeemExchangeTicket(store.database, decodeURIComponent(ticketMatch![1]!));
      expect(redeemed.ok).toBe(true);

      // P2-3c: Owner /triage_now command -> immediate triage convergence & receipt card
      await fake.emit("message", {
        messageId: "om_triage_1",
        chatId: "oc_dm_p2",
        chatType: "p2p",
        senderId: "ou_owner_p2",
        content: "/triage_now",
        createTime: Date.now(),
        mentionedBot: false,
        raw: { header: { event_id: "ev_triage_1", tenant_key: "t_p2" } },
      });
      expect(fake.createdCards.length).toBe(2);
      expect(JSON.stringify(fake.createdCards[1]!.card)).toContain("即时分诊收敛回执");
      expect(store.listEvents(20).some((e) => e.kind === "triage_now_executed")).toBe(true);

      // P2-3d: triage_now card button action -> returns success toast & sends receipt card
      const triageToast = await fake.emit("cardAction", {
        messageId: "om_mgr_card",
        chatId: "oc_dm_p2",
        operator: { openId: "ou_owner_p2" },
        action: { value: { kind: "triage_now", action: "triage_now", chatId: "oc_dm_p2" } },
        raw: { header: { event_id: "ev_triage_btn_1", tenant_key: "t_p2" } },
      });
      expect(triageToast?.toast?.type).toBe("success");
      expect(fake.createdCards.length).toBe(3);

      await channel.stop();
      store.close();
    } finally {
      if (prevAuth === undefined) delete process.env.OVERLOAD_CHANNEL_AUTH_FILE;
      else process.env.OVERLOAD_CHANNEL_AUTH_FILE = prevAuth;
      if (prevCfg === undefined) delete process.env.OVERLOAD_FEISHU_CONFIG_FILE;
      else process.env.OVERLOAD_FEISHU_CONFIG_FILE = prevCfg;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

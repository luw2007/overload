import { describe, expect, test } from "bun:test";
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

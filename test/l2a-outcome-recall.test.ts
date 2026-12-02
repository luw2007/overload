import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  buildMorningBriefCardV2,
  type FeishuCardV2,
} from "../src/adapters/cards-v2";
import {
  buildOutcomeBusinessKey,
  deliverOutcomeReturnPath,
  dispatchChannelDelivery,
  type ChannelCardTransportPort,
  type ReplyCardPortRequest,
  type SendCardPortRequest,
} from "../src/adapters/outcome-return";
import {
  assertNoAutoRetryOnUnknown,
  createFeishuMessageRecallTransport,
  recallExternalMessage,
  resolveUnknownEffectPolicy,
  UnknownEffectAutoRetryError,
} from "../src/adapters/message-recaller";
import { lookupOutboundMessage } from "../src/adapters/store";
import {
  consumeGateAnswer,
  ensureDecisionBotSchema,
  getExternalMessageReceipt,
  recordExternalMessageReceipt,
  submitGateAnswer,
  upsertGateTarget,
} from "../src/decision-bot/schema";

function seedExternalMessageReceipt(db: Database, externalMessageId: string): {
  receiptId: string;
  approvalId: string;
} {
  ensureDecisionBotSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS proactive_approvals(
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      action TEXT NOT NULL,
      digest TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      result TEXT
    );
  `);
  ensureDecisionBotSchema(db);

  const approvalId = `app-${externalMessageId}`;
  const now = 1_764_662_400_000;
  db.run(
    "INSERT INTO proactive_approvals(id,task_id,action,digest,status,created_at,updated_at,result) VALUES(?,?,?,?,?,?,?,NULL)",
    [
      approvalId,
      "task-outbox-1",
      JSON.stringify({ kind: "lark_message" }),
      "sha256:outbox-1",
      "executing",
      "2026-12-02T08:00:00.000Z",
      "2026-12-02T08:00:00.000Z",
    ],
  );

  const target = upsertGateTarget(db, {
    consumerOwner: "proactive",
    approvalId,
    question: "[Outbox] Send Feishu update",
    options: ["approve", "deny"],
    effect: "outbox:lark_message",
    scope: { gate: "outbox", action_kind: "lark_message", digest: "sha256:outbox-1" },
    evidence: { command: "lark.send", digest: "sha256:outbox-1" },
    expiresAt: now + 60_000,
    toolCallId: `outbox:${approvalId}`,
  });

  const answered = submitGateAnswer(
    db,
    "proactive",
    approvalId,
    "approve",
    "ou_owner_01",
    now + 1_000,
    target.targetVersion,
  );
  expect(answered.ok).toBe(true);

  const consumed = consumeGateAnswer(db, {
    consumerOwner: "proactive",
    approvalId,
    expectedGateEpoch: target.gateEpoch,
    now: now + 2_000,
  });
  expect(consumed.ok).toBe(true);
  if (!consumed.ok) {
    throw new Error("failed to consume gate answer");
  }

  const recorded = recordExternalMessageReceipt(db, {
    receiptId: consumed.receipt.receiptId,
    consumerOwner: "proactive",
    approvalId,
    externalMessageId,
    nowIso: "2026-12-02T08:01:00.000Z",
  });
  expect(recorded).not.toBeNull();
  return { receiptId: consumed.receipt.receiptId, approvalId };
}

describe("Layer 2A: Dual-Path Outcome Return & Unified Delivery (@l2a-outcome-recall)", () => {
  test("1. Delivers full thread card + compact owner P2P card for group topic, records ledgers, and deduplicates repeat delivery", async () => {
    const db = new Database(":memory:");
    const sentCards: SendCardPortRequest[] = [];
    const repliedCards: ReplyCardPortRequest[] = [];
    let seq = 0;

    const transport: ChannelCardTransportPort = {
      async sendCard(req) {
        sentCards.push(req);
        seq += 1;
        return { state: "sent", messageId: `om_p2p_${seq}` };
      },
      async replyCard(req) {
        repliedCards.push(req);
        seq += 1;
        return { state: "sent", messageId: `om_thread_${seq}` };
      },
    };

    const input = {
      topicId: "topic-arch-01",
      runId: "run-99",
      workId: "work-42",
      title: "Workflow 2.0 架构收口",
      status: "done" as const,
      conclusionLines: [
        "完成双路自动回流与幂等去重",
        "完成 INV-07 不确定态零自动重放守卫",
        "所有单测 100% 通过",
      ],
      openQuestions: ["Wave 2B 接线时确认群聊默认静默窗口"],
      sourceChatId: "oc_group_001",
      sourceChatType: "group" as const,
      rootMessageId: "om_root_100",
      threadId: "omt_thread_100",
      threadUrl: "https://applink.feishu.cn/client/message/open?id=om_root_100",
      webDeepLinkUrl: "https://overload.local/web/topics/topic-arch-01?ticket=t1",
      ownerP2pChatId: "oc_p2p_owner",
      nowMs: 1_764_662_400_000,
    };

    const first = await deliverOutcomeReturnPath(input, { db, transport });
    expect(first.ok).toBe(true);
    expect(first.deduplicated).toBe(false);
    expect(first.outcomeKey).toBe("outcome:topic-arch-01:run-99");
    expect(first.thread.ok).toBe(true);
    expect(first.thread.deduplicated).toBe(false);
    expect(first.thread.businessKey).toBe(
      buildOutcomeBusinessKey("topic-arch-01", "run-99", "thread"),
    );
    expect(first.thread.messageId).toBe("om_thread_1");
    expect(first.ownerP2p).not.toBeNull();
    expect(first.ownerP2p?.ok).toBe(true);
    expect(first.ownerP2p?.businessKey).toBe(
      buildOutcomeBusinessKey("topic-arch-01", "run-99", "owner_p2p"),
    );
    expect(first.ownerP2p?.messageId).toBe("om_p2p_2");

    // Verify transport calls: thread leg used replyCard, owner P2P leg used sendCard with Web deep-link
    expect(repliedCards).toHaveLength(1);
    expect(repliedCards[0]!.rootMessageId).toBe("om_root_100");
    expect(repliedCards[0]!.replyInThread).toBe(true);
    expect(sentCards).toHaveLength(1);
    expect(sentCards[0]!.chatId).toBe("oc_p2p_owner");
    expect(JSON.stringify(sentCards[0]!.card)).toContain(input.webDeepLinkUrl);
    expect(JSON.stringify(sentCards[0]!.card)).toContain("ack_outcome");

    // Verify SQLite channel_deliveries & channel_outbound_ledger
    const deliveryRows = db
      .query("SELECT business_key,state,message_id,attempts FROM channel_deliveries ORDER BY business_key ASC")
      .all() as Array<{
      business_key: string;
      state: string;
      message_id: string;
      attempts: number;
    }>;
    expect(deliveryRows).toEqual([
      {
        business_key: "outcome:topic-arch-01:run-99:owner_p2p",
        state: "sent",
        message_id: "om_p2p_2",
        attempts: 1,
      },
      {
        business_key: "outcome:topic-arch-01:run-99:thread",
        state: "sent",
        message_id: "om_thread_1",
        attempts: 1,
      },
    ]);
    expect(lookupOutboundMessage(db, "om_thread_1")?.card_kind).toBe("turn_reply");
    expect(lookupOutboundMessage(db, "om_p2p_2")?.card_kind).toBe("action_message");

    // Repeat delivery hits idempotency short-circuit with zero additional outbound calls
    const duplicate = await deliverOutcomeReturnPath(input, { db, transport });
    expect(duplicate.ok).toBe(true);
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.thread.deduplicated).toBe(true);
    expect(duplicate.thread.messageId).toBe("om_thread_1");
    expect(duplicate.ownerP2p?.deduplicated).toBe(true);
    expect(duplicate.ownerP2p?.messageId).toBe("om_p2p_2");
    expect(repliedCards).toHaveLength(1);
    expect(sentCards).toHaveLength(1);

    db.close();
  });

  test("2. Skips owner P2P leg for non-group topics and supports unified morning brief dispatch with INV-07 unknown short-circuit", async () => {
    const db = new Database(":memory:");
    let sendCalls = 0;
    let mode: "sent" | "unknown" | "retryable" = "sent";

    const transport: ChannelCardTransportPort = {
      async sendCard() {
        sendCalls += 1;
        if (mode === "unknown") {
          return { state: "unknown", reason: "gateway_eof_after_submit" };
        }
        if (mode === "retryable") {
          return { state: "retryable", reason: "rate_limited", retryAfterMs: 2_000 };
        }
        return { state: "sent", messageId: `om_unified_${sendCalls}` };
      },
    };

    // P2P topic skips secondary owner P2P push
    const p2pOnly = await deliverOutcomeReturnPath(
      {
        topicId: "topic-p2p-1",
        runId: "run-1",
        title: "私聊单路任务",
        conclusionLines: ["已完成单路结果汇总"],
        sourceChatId: "oc_p2p_owner",
        sourceChatType: "p2p",
        threadUrl: "https://applink.feishu.cn/client/message/open?id=om_p2p_root",
        webDeepLinkUrl: "https://overload.local/web/topics/topic-p2p-1",
        ownerP2pChatId: "oc_p2p_owner",
      },
      { db, transport },
    );
    expect(p2pOnly.ok).toBe(true);
    expect(p2pOnly.ownerP2p).toBeNull();
    expect(p2pOnly.skippedOwnerP2pReason).toBe("not_group_topic");
    expect(sendCalls).toBe(1);

    // Unified morning brief dispatch via dispatchChannelDelivery (for Wave 2B brief.ts replacement)
    const briefCard: FeishuCardV2 = buildMorningBriefCardV2({
      cardId: "brief:2026-12-02",
      dateLabel: "2026-12-02",
      items: [
        {
          id: "sig-1",
          title: "核心接口延迟上升",
          summary: "P99 超过 800ms，建议派单排查",
        },
      ],
    });

    mode = "retryable";
    const retryableRes = await dispatchChannelDelivery(
      {
        businessKey: "brief:2026-12-02:owner",
        conversationId: "owner_p2p:oc_p2p_owner",
        chatId: "oc_p2p_owner",
        card: briefCard,
        cardKind: "brief",
        nowMs: 1_764_662_400_000,
      },
      { db, transport },
    );
    expect(retryableRes.ok).toBe(false);
    expect(retryableRes.state).toBe("retryable");

    // Explicit retry after retryable error succeeds on attempt 2
    mode = "sent";
    const briefSent = await dispatchChannelDelivery(
      {
        businessKey: "brief:2026-12-02:owner",
        conversationId: "owner_p2p:oc_p2p_owner",
        chatId: "oc_p2p_owner",
        card: briefCard,
        cardKind: "brief",
        nowMs: 1_764_662_405_000,
      },
      { db, transport },
    );
    expect(briefSent.ok).toBe(true);
    expect(briefSent.deduplicated).toBe(false);
    expect(lookupOutboundMessage(db, briefSent.messageId!)?.card_kind).toBe("brief");

    // Unknown delivery state short-circuits repeat calls (fail-closed, zero auto-replay)
    mode = "unknown";
    const unknownFirst = await dispatchChannelDelivery(
      {
        businessKey: "brief:2026-12-02:unknown-test",
        conversationId: "owner_p2p:oc_p2p_owner",
        chatId: "oc_p2p_owner",
        card: briefCard,
        cardKind: "brief",
      },
      { db, transport },
    );
    expect(unknownFirst.ok).toBe(false);
    expect(unknownFirst.state).toBe("unknown");
    const callsBeforeReplay = sendCalls;

    mode = "sent";
    const unknownReplay = await dispatchChannelDelivery(
      {
        businessKey: "brief:2026-12-02:unknown-test",
        conversationId: "owner_p2p:oc_p2p_owner",
        chatId: "oc_p2p_owner",
        card: briefCard,
        cardKind: "brief",
      },
      { db, transport },
    );
    expect(unknownReplay.ok).toBe(false);
    expect(unknownReplay.deduplicated).toBe(true);
    expect(unknownReplay.state).toBe("unknown");
    expect(sendCalls).toBe(callsBeforeReplay);

    db.close();
  });
});

describe("Layer 2A: INV-07 Fail-Closed Unknown Policy & One-Click Message Recaller", () => {
  test("3. INV-07 enforces autoRetryCount === 0 and allowAutoRetry === false on unknown effectState", () => {
    const unknownPolicy = resolveUnknownEffectPolicy("unknown");
    expect(unknownPolicy.effectState).toBe("unknown");
    expect(unknownPolicy.autoRetryCount).toBe(0);
    expect(unknownPolicy.allowAutoRetry).toBe(false);
    expect(unknownPolicy.requiresHumanVerification).toBe(true);
    expect(unknownPolicy.recallRecommended).toBe(true);
    expect(unknownPolicy.guidance).toContain("INV-07");

    // Zero-retry check passes and returns fail-closed policy
    const safeCheck = assertNoAutoRetryOnUnknown({
      effectState: "unknown",
      autoRetryCount: 0,
      allowAutoRetry: false,
      externalMessageId: "om_uncertain_001",
    });
    expect(safeCheck.autoRetryCount).toBe(0);
    expect(safeCheck.allowAutoRetry).toBe(false);

    // Any attempt to auto-retry when effectState === "unknown" throws UnknownEffectAutoRetryError
    expect(() =>
      assertNoAutoRetryOnUnknown({
        effectState: "unknown",
        autoRetryCount: 1,
        externalMessageId: "om_uncertain_001",
      }),
    ).toThrow(UnknownEffectAutoRetryError);

    expect(() =>
      assertNoAutoRetryOnUnknown({
        effectState: "unknown",
        allowAutoRetry: true,
        operation: "send_lark_card",
      }),
    ).toThrow(UnknownEffectAutoRetryError);

    // Explicit retryable state allows controlled retry
    const retryablePolicy = resolveUnknownEffectPolicy("retryable");
    expect(retryablePolicy.allowAutoRetry).toBe(true);
    expect(retryablePolicy.autoRetryCount).toBeGreaterThan(0);
  });

  test("4. One-click recall checks permissions, preserves ledger on API timeout/error, commits on success, and deduplicates second recall", async () => {
    const db = new Database(":memory:");
    const { receiptId, approvalId } = seedExternalMessageReceipt(db, "om_outbox_recall_001");
    let transportCalls = 0;

    // 4a. Unauthorized actor is blocked before touching transport or DB
    const denied = await recallExternalMessage(
      db,
      {
        externalMessageId: "om_outbox_recall_001",
        actor: "ou_stranger_99",
        ownerId: "ou_owner_01",
      },
      async () => {
        transportCalls += 1;
        return { ok: true };
      },
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.reason).toBe("unauthorized");
    expect(transportCalls).toBe(0);

    // 4b. Upstream timeout preserves unrecalled state in SQLite (never fabricates success)
    const timedOut = await recallExternalMessage(
      db,
      {
        externalMessageId: "om_outbox_recall_001",
        actor: "ou_owner_01",
        ownerId: "ou_owner_01",
      },
      async () => {
        transportCalls += 1;
        const err = new Error("request timed out after 8000ms");
        err.name = "AbortError";
        throw err;
      },
    );
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.reason).toBe("transport_timeout");
    expect(transportCalls).toBe(1);
    expect(getExternalMessageReceipt(db, { receiptId })?.recalledAt).toBeNull();

    // 4c. Upstream API error response also preserves unrecalled state
    const apiFailed = await recallExternalMessage(
      db,
      {
        approvalId,
        consumerOwner: "proactive",
        actor: "ou_owner_01",
        ownerId: "ou_owner_01",
      },
      async () => {
        transportCalls += 1;
        return { ok: false, statusCode: 502, errorCode: "230011", errorMessage: "upstream bad gateway" };
      },
    );
    expect(apiFailed.ok).toBe(false);
    if (!apiFailed.ok) {
      expect(apiFailed.reason).toBe("transport_failed");
      expect(apiFailed.statusCode).toBe(502);
      expect(apiFailed.errorCode).toBe("230011");
    }
    expect(getExternalMessageReceipt(db, { receiptId })?.recalledAt).toBeNull();

    // 4d. Authorized recall succeeds and commits recalled_at + recall_actor in both tables
    const recalledIds: string[] = [];
    const recalled = await recallExternalMessage(
      db,
      {
        externalMessageId: "om_outbox_recall_001",
        actor: "ou_owner_01",
        ownerId: "ou_owner_01",
        recalledAt: "2026-12-02T08:10:00.000Z",
      },
      async extMsgId => {
        transportCalls += 1;
        recalledIds.push(extMsgId);
        return { ok: true, statusCode: 200 };
      },
    );
    expect(recalled.ok).toBe(true);
    if (!recalled.ok) throw new Error("expected recall ok");
    expect(recalled.externalMessageId).toBe("om_outbox_recall_001");
    expect(recalled.recalledAt).toBe("2026-12-02T08:10:00.000Z");
    expect(recalled.recallActor).toBe("ou_owner_01");
    expect(recalledIds).toEqual(["om_outbox_recall_001"]);

    const persisted = getExternalMessageReceipt(db, { receiptId });
    expect(persisted?.recalledAt).toBe("2026-12-02T08:10:00.000Z");
    expect(persisted?.recallActor).toBe("ou_owner_01");
    const proactiveRow = db
      .query("SELECT recalled_at,recall_actor FROM proactive_approvals WHERE id=?")
      .get(approvalId) as { recalled_at: string | null; recall_actor: string | null };
    expect(proactiveRow).toEqual({
      recalled_at: "2026-12-02T08:10:00.000Z",
      recall_actor: "ou_owner_01",
    });

    // 4e. Second recall attempt returns idempotent already_recalled without calling transport
    const callsBeforeSecond = transportCalls;
    const secondRecall = await recallExternalMessage(
      db,
      {
        externalMessageId: "om_outbox_recall_001",
        actor: "ou_owner_01",
        ownerId: "ou_owner_01",
      },
      async () => {
        transportCalls += 1;
        return { ok: true };
      },
    );
    expect(secondRecall.ok).toBe(false);
    if (!secondRecall.ok) expect(secondRecall.reason).toBe("already_recalled");
    expect(transportCalls).toBe(callsBeforeSecond);

    db.close();
  });

  test("5. createFeishuMessageRecallTransport invokes DELETE /open-apis/im/v1/messages/:message_id cleanly", async () => {
    const requests: Array<{ url: string; method?: string; auth?: string | null }> = [];
    const transport = createFeishuMessageRecallTransport({
      getTenantAccessToken: async () => "t-secret-token",
      apiBaseUrl: "https://open.feishu.cn",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(url),
          method: init?.method,
          auth: new Headers(init?.headers).get("Authorization"),
        });
        return new Response(JSON.stringify({ code: 0, msg: "success" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });

    const okRes = await transport("om_feishu_999");
    expect(okRes?.ok).toBe(true);
    expect(requests).toEqual([
      {
        url: "https://open.feishu.cn/open-apis/im/v1/messages/om_feishu_999",
        method: "DELETE",
        auth: "Bearer t-secret-token",
      },
    ]);

    const failingTransport = createFeishuMessageRecallTransport({
      getTenantAccessToken: async () => "t-secret-token",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ code: 230011, msg: "message already withdrawn" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch,
    });
    const failRes = await failingTransport("om_feishu_999");
    expect(failRes?.ok).toBe(false);
    expect(failRes?.errorCode).toBe("230011");
  });
});

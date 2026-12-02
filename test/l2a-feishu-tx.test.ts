import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  assertFeishuReplyAnchorId,
  replyCardWithAnchorGuard,
  type FeishuChatInfo,
  type FeishuPatchCardRequest,
  type FeishuReplyCardRequest,
  type FeishuSendCardRequest,
  type FeishuSendResult,
  type FeishuTransportPort,
} from "../src/adapters/feishu-ports";
import {
  ProgressCardGate,
  spawnTopicThreadTx,
  type SpawnTopicThreadTxInput,
} from "../src/adapters/feishu-thread-tx";
import { buildThreadContractCardM1 } from "../src/adapters/cards-v2";
import { ensurePersonalAgentSchema } from "../src/personal-agent/schema";
import { PersonalMemoryStore } from "../src/personal-agent/memory";
import { findTopicByFeishuAnchor } from "../src/personal-agent/topics";

interface MockTransportHooks {
  sendCard?: (req: FeishuSendCardRequest) => Promise<FeishuSendResult>;
  replyCard?: (req: FeishuReplyCardRequest) => Promise<FeishuSendResult>;
  patchCard?: (req: FeishuPatchCardRequest) => Promise<void>;
  recallMessage?: (messageId: string) => Promise<void>;
  getChatInfo?: (chatId: string) => Promise<FeishuChatInfo | null>;
}

function createMockTransport(hooks: MockTransportHooks = {}) {
  const sent: FeishuSendCardRequest[] = [];
  const replied: FeishuReplyCardRequest[] = [];
  const patched: FeishuPatchCardRequest[] = [];
  const recalled: string[] = [];
  let seq = 1;

  const transport: FeishuTransportPort = {
    async sendCard(req) {
      sent.push(req);
      if (hooks.sendCard) return hooks.sendCard(req);
      return { messageId: `om_sent_${seq++}`, chatId: req.chatId };
    },
    async replyCard(req) {
      replied.push(req);
      if (hooks.replyCard) return hooks.replyCard(req);
      const n = seq++;
      return {
        messageId: `om_reply_${n}`,
        threadId: `omt_thread_${n}`,
        rootId: req.replyToMessageId,
        chatId: req.chatId,
      };
    },
    async patchCard(req) {
      patched.push(req);
      if (hooks.patchCard) return hooks.patchCard(req);
    },
    async recallMessage(messageId) {
      recalled.push(messageId);
      if (hooks.recallMessage) return hooks.recallMessage(messageId);
    },
    async getChatInfo(chatId) {
      if (hooks.getChatInfo) return hooks.getChatInfo(chatId);
      return { chatId, chat_type: "group", chat_mode: "group" };
    },
  };

  return { transport, sent, replied, patched, recalled };
}

function createTopicDb(topicId = "topic_alpha", title = "迁移支付网关"): Database {
  const db = new Database(":memory:");
  ensurePersonalAgentSchema(db);
  const memory = new PersonalMemoryStore(db);
  memory.create("topics", topicId, { title }, "2026-12-02T08:00:00.000Z");
  return db;
}

function baseSpawnInput(
  db: Database,
  transport: FeishuTransportPort,
  overrides: Partial<SpawnTopicThreadTxInput> = {},
): SpawnTopicThreadTxInput {
  return {
    db,
    transport,
    chatId: "oc_team_001",
    topicId: "topic_alpha",
    workId: "work_001",
    title: "迁移支付网关",
    workspaceSummary: ".worktrees/wt-l2a-feishu-tx",
    workspacePath: "/working_dir/overload/.worktrees/wt-l2a-feishu-tx",
    branchName: "v2/l2a-feishu-tx",
    guardrails: ["严禁触碰旧巨石文件 feishu.ts 或 service.ts"],
    humanOnlyEffects: ["outbox:feishu_send"],
    buildThreadUrl: (tid) => `https://applink.feishu.cn/client/chat/open?threadId=${tid}`,
    nowIso: "2026-12-02T08:30:00.000Z",
    ...overrides,
  };
}

describe("Layer 2A Feishu Anchor Guard & M0/M1 Atomic Thread Spawn (feishu-thread-tx.ts)", () => {
  test("M0 -> M1 -> DB happy path binds root om_ and omt_ atomically and activates M0", async () => {
    const db = createTopicDb("topic_alpha", "迁移支付网关");
    const mock = createMockTransport();

    const res = await spawnTopicThreadTx(baseSpawnInput(db, mock.transport));
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.m0MessageId).toBe("om_sent_1");
    expect(res.m1MessageId).toBe("om_reply_2");
    expect(res.threadId).toBe("omt_thread_2");
    expect(res.m0Activated).toBe(true);
    expect(res.topic.feishuRootOmId).toBe("om_sent_1");
    expect(res.topic.feishuOmtId).toBe("omt_thread_2");

    // Stage 1 sent M0 in spawning state (`wathet`)
    expect(mock.sent).toHaveLength(1);
    expect(mock.sent[0]!.card.header.template).toBe("wathet");
    expect(mock.sent[0]!.card.header.title.content).toContain("正在创建专属话题");

    // Stage 2 replied in thread anchored to M0 (`om_*`) with blue M1 contract card
    expect(mock.replied).toHaveLength(1);
    expect(mock.replied[0]!.replyToMessageId).toBe("om_sent_1");
    expect(mock.replied[0]!.replyInThread).toBe(true);
    expect(mock.replied[0]!.card.header.template).toBe("blue");

    // Stage 3 persisted in SQLite and resolvable by both anchors
    expect(findTopicByFeishuAnchor(db, "omt_thread_2")?.id).toBe("topic_alpha");
    expect(findTopicByFeishuAnchor(db, "om_sent_1")?.id).toBe("topic_alpha");

    // Post-commit M0 activation patched M0 to `active`
    expect(mock.patched).toHaveLength(1);
    expect(mock.patched[0]!.messageId).toBe("om_sent_1");
    expect(mock.patched[0]!.card.header.title.content).toContain("话题推进中");
    expect(mock.recalled).toHaveLength(0);
    db.close();
  });

  test("rejects illegal omt_ thread IDs used as replyToMessageId and blocks M1 when M0 returns omt_", async () => {
    expect(() => assertFeishuReplyAnchorId("omt_thread_999")).toThrow(/om_/);
    expect(() => assertFeishuReplyAnchorId("")).toThrow(/om_/);
    expect(assertFeishuReplyAnchorId(" om_valid_123 ")).toBe("om_valid_123");

    const mockDirect = createMockTransport();
    const dummyCard = buildThreadContractCardM1({
      cardId: "m1:test",
      topicId: "topic_alpha",
      title: "Guard Test",
      workspacePath: "/tmp/ws",
      guardrails: ["read-only"],
    });
    await expect(
      replyCardWithAnchorGuard(mockDirect.transport, {
        replyToMessageId: "omt_illegal_anchor",
        replyInThread: true,
        card: dummyCard,
      }),
    ).rejects.toThrow(/never "omt_\*"/);
    expect(mockDirect.replied).toHaveLength(0);

    // If transport.sendCard returns an `omt_` instead of `om_`, abort before Stage 2 & DB
    const db = createTopicDb("topic_alpha");
    const mockBadM0 = createMockTransport({
      sendCard: async () => ({ messageId: "omt_wrong_prefix_1" }),
    });
    const res = await spawnTopicThreadTx(baseSpawnInput(db, mockBadM0.transport));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.stage).toBe("m0_validate");
      expect(res.rolledBack).toBe(false);
      expect(res.error).toContain("omt_");
    }
    expect(mockBadM0.replied).toHaveLength(0);
    expect(mockBadM0.patched).toHaveLength(0);
    expect(findTopicByFeishuAnchor(db, "omt_wrong_prefix_1")).toBeNull();
    db.close();
  });

  test("M1 failure rolls back M0 via patchCard(failed), falls back to recallMessage, or recalls directly", async () => {
    // (a) Default `patch_failed` mode patches M0 to red `failed` card
    const db1 = createTopicDb("topic_alpha");
    const mockPatch = createMockTransport({
      replyCard: async () => {
        throw new Error("feishu 230002 thread creation denied");
      },
    });
    const r1 = await spawnTopicThreadTx(baseSpawnInput(db1, mockPatch.transport));
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.stage).toBe("m1_reply");
      expect(r1.rolledBack).toBe(true);
      expect(r1.rollbackAction).toBe("patched_failed");
      expect(r1.m0MessageId).toBe("om_sent_1");
      expect(r1.error).toContain("230002");
    }
    expect(mockPatch.patched).toHaveLength(1);
    expect(mockPatch.patched[0]!.card.header.template).toBe("red");
    expect(mockPatch.recalled).toHaveLength(0);
    expect(findTopicByFeishuAnchor(db1, "om_sent_1")).toBeNull();
    db1.close();

    // (b) `patch_failed` degrades to `recallMessage` when `patchCard` also fails
    const db2 = createTopicDb("topic_alpha");
    const mockFallback = createMockTransport({
      replyCard: async () => ({ messageId: "om_m1_1", threadId: "om_not_omt" }),
      patchCard: async () => {
        throw new Error("patch 400 card expired");
      },
    });
    const r2 = await spawnTopicThreadTx(baseSpawnInput(db2, mockFallback.transport));
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.stage).toBe("m1_reply");
      expect(r2.rolledBack).toBe(true);
      expect(r2.rollbackAction).toBe("recalled_fallback");
      expect(r2.rollbackError).toContain("patch 400");
    }
    expect(mockFallback.recalled).toEqual(["om_sent_1"]);
    db2.close();

    // (c) Explicit `rollbackMode: "recall"` recalls M0 directly without patching
    const db3 = createTopicDb("topic_alpha");
    const mockRecall = createMockTransport({
      replyCard: async () => {
        throw new Error("network timeout");
      },
    });
    const r3 = await spawnTopicThreadTx(
      baseSpawnInput(db3, mockRecall.transport, { rollbackMode: "recall" }),
    );
    expect(r3.ok).toBe(false);
    if (!r3.ok) {
      expect(r3.stage).toBe("m1_reply");
      expect(r3.rolledBack).toBe(true);
      expect(r3.rollbackAction).toBe("recalled");
    }
    expect(mockRecall.patched).toHaveLength(0);
    expect(mockRecall.recalled).toEqual(["om_sent_1"]);
    db3.close();
  });

  test("DB bind failure (missing topic or SQLite error) rolls back M0 without leaving dangling state", async () => {
    // (a) Missing topic causes attachTopicFeishuThread -> null -> rollback via patchCard(failed)
    const dbMissing = createTopicDb("other_topic");
    const mockPatch = createMockTransport();
    const r1 = await spawnTopicThreadTx(
      baseSpawnInput(dbMissing, mockPatch.transport, { topicId: "missing_topic" }),
    );
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.stage).toBe("db_bind");
      expect(r1.rolledBack).toBe(true);
      expect(r1.rollbackAction).toBe("patched_failed");
      expect(r1.m0MessageId).toBe("om_sent_1");
      expect(r1.m1MessageId).toBe("om_reply_2");
    }
    expect(mockPatch.patched).toHaveLength(1);
    expect(mockPatch.patched[0]!.messageId).toBe("om_sent_1");
    expect(mockPatch.patched[0]!.card.header.template).toBe("red");
    expect(findTopicByFeishuAnchor(dbMissing, "omt_thread_2")).toBeNull();
    dbMissing.close();

    // (b) Closed DB throws -> patchCard throws -> degrades cleanly to recallMessage
    const dbClosed = createTopicDb("topic_alpha");
    dbClosed.close();
    const mockFallback = createMockTransport({
      patchCard: async () => {
        throw new Error("feishu rate limit");
      },
    });
    const r2 = await spawnTopicThreadTx(baseSpawnInput(dbClosed, mockFallback.transport));
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.stage).toBe("db_bind");
      expect(r2.rolledBack).toBe(true);
      expect(r2.rollbackAction).toBe("recalled_fallback");
    }
    expect(mockFallback.recalled).toEqual(["om_sent_1"]);
  });
});

describe("Layer 2A INV-04 ProgressCardGate (feishu-thread-tx.ts)", () => {
  test("INV-04 short turn (< 10,000ms) creates 0 progress cards across updates and finish", async () => {
    let clock = 1_700_000_000_000;
    const mock = createMockTransport();
    const gate = new ProgressCardGate({
      transport: mock.transport,
      target: { kind: "reply", replyToMessageId: "om_root_1", replyInThread: true },
      cardId: "prog_short",
      title: "快速查询状态",
      startedAtMs: clock,
      now: () => clock,
    });

    const u1 = await gate.update({ currentStep: "读取配置" });
    expect(u1.action).toBe("suppressed");
    expect(u1.createdCount).toBe(0);

    clock += 4_500;
    const u2 = await gate.update({ currentStep: "汇总结果", readFiles: ["src/index.ts"] });
    expect(u2.action).toBe("suppressed");

    clock += 5_499; // 9,999ms total (< 10,000ms)
    const done = await gate.finish({ phase: "completed", currentStep: "完成" });
    expect(done.action).toBe("suppressed");
    expect(done.createdCount).toBe(0);
    expect(done.patchCount).toBe(0);

    expect(mock.sent).toHaveLength(0);
    expect(mock.replied).toHaveLength(0);
    expect(mock.patched).toHaveLength(0);
    expect(gate.getState().createdCount).toBe(0);
  });

  test("INV-04 long turn (>= 10,000ms) creates exactly 1 progress card then patches in place", async () => {
    let clock = 1_700_000_000_000;
    const mock = createMockTransport();
    const gate = new ProgressCardGate({
      transport: mock.transport,
      target: { kind: "reply", replyToMessageId: "om_root_1", replyInThread: true, chatId: "oc_1" },
      cardId: "prog_long",
      title: "全量单测回归",
      topicId: "topic_alpha",
      startedAtMs: clock,
      now: () => clock,
    });

    clock += 6_000;
    expect((await gate.update({ currentStep: "编译中" })).action).toBe("suppressed");
    expect(mock.replied).toHaveLength(0);

    // Exactly 10,000ms -> emits first card once
    clock += 4_000;
    const created = await gate.update({ currentStep: "执行单元测试", readFiles: ["test/a.test.ts"] });
    expect(created.action).toBe("created");
    expect(created.createdCount).toBe(1);
    expect(created.patchCount).toBe(0);
    expect(created.messageId).toBe("om_reply_1");
    expect(created.card?.header.template).toBe("blue");

    // Subsequent updates patch in place (including >=120s stall warning -> orange)
    clock += 115_000; // 125,000ms elapsed
    const patchedStall = await gate.update({ currentStep: "等待慢测试收敛" });
    expect(patchedStall.action).toBe("patched");
    expect(patchedStall.createdCount).toBe(1);
    expect(patchedStall.patchCount).toBe(1);
    expect(patchedStall.card?.header.template).toBe("orange");

    // Finish patches same card to green
    clock += 5_000;
    const finished = await gate.finish({ phase: "completed", currentStep: "全部测试通过" });
    expect(finished.action).toBe("patched");
    expect(finished.createdCount).toBe(1);
    expect(finished.patchCount).toBe(2);
    expect(finished.card?.header.template).toBe("green");

    // Post-finish updates are ignored cleanly
    expect((await gate.update({ currentStep: "late update" })).action).toBe("ignored");
    expect(mock.replied).toHaveLength(1);
    expect(mock.patched).toHaveLength(2);
  });

  test("terminal denied | cancelled | expired strictly forces carmine card header color", async () => {
    for (const outcome of ["denied", "cancelled", "expired"] as const) {
      let clock = 1_700_000_000_000;
      const mock = createMockTransport();
      const gate = new ProgressCardGate({
        transport: mock.transport,
        target: { kind: "chat", chatId: "oc_team_001" },
        cardId: `prog_${outcome}`,
        title: "审批受控动作",
        startedAtMs: clock,
        now: () => clock,
      });

      clock += 10_000;
      await gate.update({ phase: "waiting_gate", currentStep: "等待 Owner 审批" });
      clock += 2_000;
      const fin = await gate.finish({
        phase: "completed",
        currentStep: "门禁终止",
        gateOutcome: outcome,
      });
      expect(fin.action).toBe("patched");
      expect(fin.card?.header.template).toBe("carmine");
      expect(mock.sent).toHaveLength(1);
      expect(mock.patched).toHaveLength(1);
      expect(mock.patched[0]!.card.header.template).toBe("carmine");
    }

    // Even `phase: "cancelled"` without explicit `gateOutcome` enforces `carmine`
    let clock = 1_700_000_000_000;
    const mockCancel = createMockTransport();
    const cancelGate = new ProgressCardGate({
      transport: mockCancel.transport,
      target: { kind: "chat", chatId: "oc_team_001" },
      cardId: "prog_phase_cancelled",
      title: "手动中止任务",
      startedAtMs: clock,
      now: () => clock,
    });
    clock += 11_000;
    await cancelGate.update({ currentStep: "执行中" });
    clock += 1_000;
    const finCancel = await cancelGate.finish({ phase: "cancelled", currentStep: "用户执行 /cancel" });
    expect(finCancel.card?.header.template).toBe("carmine");
  });
});

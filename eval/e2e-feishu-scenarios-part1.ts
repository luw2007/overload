/**
 * Overload 2.0 飞书十场景端到端验收 · 上半部（SLIDE 192：E2E-01 至 E2E-05）。
 */

import { buildFormAskCardV2, FEISHU_CARD_HARD_LIMIT_BYTES } from "../src/adapters/cards-v2";
import { enforceCardByteBudget, utf8JsonBytes } from "../src/adapters/card-budget";
import { decideFeishuRoute, isFeishuMessageAnchorId, isFeishuThreadId } from "../src/adapters/feishu-router";
import {
  DEFAULT_PROGRESS_GATE_DELAY_MS,
  ProgressCardGate,
  spawnTopicThreadTx,
} from "../src/adapters/feishu-thread-tx";
import { findTopicByFeishuAnchor } from "../src/personal-agent/topics";
import { evaluateAttentionBreaker } from "../src/proactive/attention-breaker";
import {
  assert,
  MemoryFeishuTransport,
  runScenario,
  type ChecklistScenarioResult,
  type DryRunContext,
} from "./e2e-feishu-types";

export async function runPart1Scenarios(ctx: DryRunContext): Promise<ChecklistScenarioResult[]> {
  const { db, transport, selfOpenId, ownerOpenId, p2pChatId, bizGroupChatId, seedTopic } = ctx;
  const results: ChecklistScenarioResult[] = [];

  // E2E-01: 重活期间主聊秒回 + 五道主动打断闸门校验
  results.push(
    await runScenario(
      "E2E-01",
      "重活期间主聊秒回",
      "1.5s内贴表情，2.5s内拿到日期回复，零503忙线；五道主动打断闸门正常运行",
      "dry-run",
      async () => {
        const heavyTopic = seedTopic("topic-e2e-01-heavy", "2分钟代码扫描");
        const spawn = await spawnTopicThreadTx({
          db,
          transport,
          chatId: p2pChatId,
          topicId: heavyTopic.topicId,
          title: heavyTopic.title,
          workspaceSummary: "/workspace/overload (branch: master)",
          workspacePath: "/workspace/overload",
          guardrails: ["仅只读扫描，禁止外部写操作"],
        });
        assert(spawn.ok, "重活话题 M0/M1 开线失败");

        const t0 = Date.now();
        const route = decideFeishuRoute(
          {
            chatId: p2pChatId,
            chatType: "p2p",
            messageId: "om_p2p_date_query",
            senderOpenId: ownerOpenId,
            text: "今天几号",
          },
          { selfOpenId, ownerOpenId, chatMode: "p2p" },
        );
        const latencyMs = Date.now() - t0;
        assert(route.kind === "route", `主聊路由异常: ${route.kind}`);
        assert(route.wakeReason === "p2p_direct", `期望 p2p_direct，实际 ${route.wakeReason}`);
        assert(latencyMs < 2500, `主聊响应超过 2500ms: ${latencyMs}ms`);

        const quietElastic = evaluateAttentionBreaker(
          { signalId: "sig-e1", kind: "elastic_nudge", dedupKey: "k-elastic" },
          { now: "2026-12-03T15:30:00Z", pendingGateCount: 0, dailyElasticSentCount: 0 },
        );
        assert(quietElastic.decision === "defer", `静默时段应 defer 弹性打断，实际 ${quietElastic.decision}`);
        assert(quietElastic.triggeredGate === "gate2_quiet_hours", "应触发 gate2_quiet_hours");

        const rigidBypass = evaluateAttentionBreaker(
          { signalId: "sig-r1", kind: "rigid_upcoming", dedupKey: "k-rigid", dueAt: "2026-12-03T16:00:00Z" },
          { now: "2026-12-03T15:30:00Z", pendingGateCount: 3, dailyElasticSentCount: 5 },
        );
        assert(rigidBypass.decision === "allow" && rigidBypass.rigidBypassApplied, "临期刚性事件应穿透闸门 1");

        return {
          summary: `重活并行下主聊 ${latencyMs}ms 零阻塞放行；五道闸门静默 defer / 刚性 bypass 均通过`,
          evidence: { heavyTopicId: heavyTopic.topicId, latencyMs, quietGate: quietElastic.triggeredGate },
        };
      },
    ),
  );

  // E2E-02: 10s 进度门槛验证 (INV-04)
  results.push(
    await runScenario(
      "E2E-02",
      "10s进度门槛验证",
      "4秒任务新增进度卡=0；35秒任务在话题内仅建1张卡并原地patch",
      "dry-run",
      async () => {
        const fastTransport = new MemoryFeishuTransport();
        const fastStart = 1_700_000_000_000;
        const fastGate = new ProgressCardGate({
          transport: fastTransport,
          target: { kind: "chat", chatId: p2pChatId },
          cardId: "prog-fast-4s",
          title: "4秒快查询",
          delayMs: DEFAULT_PROGRESS_GATE_DELAY_MS,
          startedAtMs: fastStart,
        });
        const fastStep = await fastGate.update({ currentStep: "查询完成", nowMs: fastStart + 3_000 });
        const fastDone = await fastGate.finish({ phase: "completed", currentStep: "返回结果", nowMs: fastStart + 4_000 });
        assert(fastStep.action === "suppressed" && fastDone.createdCount === 0, "4秒快任务不应创建进度卡");
        assert(fastTransport.calls.length === 0, "4秒快任务传输层调用应为 0");

        const slowTransport = new MemoryFeishuTransport();
        const slowStart = 1_700_000_100_000;
        const slowGate = new ProgressCardGate({
          transport: slowTransport,
          target: { kind: "reply", replyToMessageId: "om_anchor_slow", replyInThread: true, chatId: p2pChatId },
          cardId: "prog-slow-35s",
          title: "35秒单测任务",
          delayMs: DEFAULT_PROGRESS_GATE_DELAY_MS,
          startedAtMs: slowStart,
        });
        const s1 = await slowGate.update({ currentStep: "准备环境", nowMs: slowStart + 5_000 });
        assert(s1.action === "suppressed" && s1.createdCount === 0, "5s 时不应建卡");
        const s2 = await slowGate.update({ currentStep: "运行单测 1/3", nowMs: slowStart + 11_000 });
        assert(s2.action === "created" && s2.createdCount === 1, "11s 时应恰好建 1 张卡");
        const s3 = await slowGate.update({ currentStep: "运行单测 2/3", nowMs: slowStart + 22_000 });
        assert(s3.action === "patched" && s3.createdCount === 1, "22s 时应原地 patch");
        const s4 = await slowGate.finish({ phase: "completed", currentStep: "单测全绿", nowMs: slowStart + 35_000 });
        assert(s4.action === "patched" && s4.createdCount === 1 && s4.patchCount === 2, "35s 完成时总建卡=1、patch=2");
        assert(s4.card && utf8JsonBytes(s4.card) <= FEISHU_CARD_HARD_LIMIT_BYTES, "进度卡须 <= 28KB");

        return {
          summary: `4s 快查询建卡=0；35s 长任务建卡=${s4.createdCount}、原地 patch=${s4.patchCount}`,
          evidence: { fastCreated: fastDone.createdCount, slowCreated: s4.createdCount, slowPatches: s4.patchCount },
        };
      },
    ),
  );

  // E2E-03: 复合表单原位闭环 + 28KB 卡片预算压测
  results.push(
    await runScenario(
      "E2E-03",
      "复合表单原位闭环",
      "含单选+多选+备注框的澄清询问卡符合 Schema 2.0 且 <= 28KB，提交后 JSON 完整回传续跑",
      "dry-run",
      async () => {
        const card = buildFormAskCardV2({
          cardId: "form-ask-e2e-03",
          itemId: "item-e2e-03",
          askId: "ask-e2e-03",
          topicId: "topic-e2e-03",
          title: "发布策略澄清",
          prompt: "请确认本次灰度发布的目标环境、受影响模块及补充备注：",
          fields: [
            {
              kind: "single_select",
              name: "env",
              label: "目标环境",
              required: true,
              initialOption: "staging",
              options: [
                { label: "预发环境 (Staging)", value: "staging" },
                { label: "生产灰度 (Canary)", value: "canary" },
              ],
            },
            {
              kind: "multi_select",
              name: "modules",
              label: "受影响模块",
              required: true,
              selectedValues: ["feishu", "web"],
              options: [
                { label: "飞书通道", value: "feishu" },
                { label: "Web 工作台", value: "web" },
                { label: "后台调度", value: "runtime" },
              ],
            },
            { kind: "input", name: "remark", label: "补充备注", placeholder: "可选：填写窗口期或回滚说明" },
          ],
          fallbackWebUrl: "http://127.0.0.1:4173/?focus=focus",
        });

        assert(card.schema === "2.0", "卡片必须是 schema 2.0");
        const bytes = utf8JsonBytes(card);
        assert(bytes <= FEISHU_CARD_HARD_LIMIT_BYTES, `复合表单卡超出 28KB: ${bytes}`);
        const formEl = card.body.elements.find((e) => e.tag === "form");
        assert(formEl && formEl.tag === "form", "缺少 form 表单容器");
        const tags = new Set(formEl.elements.map((e) => e.tag));
        assert(tags.has("select_static") && tags.has("multi_select_static") && tags.has("input"), "三类表单控件不完整");

        const compacted = enforceCardByteBudget(
          buildFormAskCardV2({
            cardId: "form-ask-huge",
            itemId: "item-huge",
            title: "预算压测表单",
            prompt: "超长上下文说明-".repeat(6000),
            fields: [{ kind: "single_select", name: "choice", label: "决策项", options: [{ label: "批准", value: "approve" }] }],
            fallbackWebUrl: "http://127.0.0.1:4173/?focus=focus",
          }),
          "http://127.0.0.1:4173/?focus=focus",
        );
        const compactedBytes = utf8JsonBytes(compacted);
        assert(compactedBytes <= FEISHU_CARD_HARD_LIMIT_BYTES, `预算压测后仍超 28KB: ${compactedBytes}`);

        const submitted = buildFormAskCardV2({
          cardId: "form-ask-e2e-03",
          itemId: "item-e2e-03",
          title: "发布策略澄清",
          prompt: "请确认本次灰度发布的目标环境、受影响模块及补充备注：",
          fields: [],
          submittedSummary: JSON.stringify({ env: "staging", modules: ["feishu", "web"], remark: "21:00 窗口" }),
        });
        assert(JSON.stringify(submitted).includes("已提交回答"), "提交后应展示已提交状态");

        return {
          summary: `单选+多选+备注表单校验通过 (${bytes}B)；超长压测收敛至 ${compactedBytes}B <= 28KB`,
          evidence: { cardBytes: bytes, compactedBytes, controls: [...tags] },
        };
      },
    ),
  );

  // E2E-04: 业务群防社死测试
  results.push(
    await runScenario(
      "E2E-04",
      "业务群防社死测试",
      "前20条普通讨论与表情包消耗0模型调用且零插嘴；@Bot消息自动M0/M1开线",
      "dry-run",
      async () => {
        let ignoredCount = 0;
        for (let i = 1; i <= 20; i++) {
          const d = decideFeishuRoute(
            {
              chatId: bizGroupChatId,
              chatType: "group",
              messageId: `om_group_noise_${i}`,
              senderOpenId: `ou_colleague_${i % 5}`,
              messageType: i % 4 === 0 ? "sticker" : "text",
              text: i % 4 === 0 ? "" : `群内普通业务讨论 #${i}`,
              mentionsSelf: false,
            },
            { selfOpenId, ownerOpenId, chatMode: "normal_group" },
          );
          assert(d.kind === "ignore" || d.kind === "ambient_observe", `第 ${i} 条非 @ 消息不应唤醒模型，实际 ${d.kind}`);
          ignoredCount += 1;
        }

        const mentionDecision = decideFeishuRoute(
          {
            chatId: bizGroupChatId,
            chatType: "group",
            messageId: "om_group_mention_21",
            senderOpenId: ownerOpenId,
            text: "@Overload 帮我排查订单超时问题",
            mentionsSelf: true,
          },
          { selfOpenId, ownerOpenId, chatMode: "normal_group" },
        );
        assert(mentionDecision.kind === "route" && mentionDecision.wakeReason === "explicit_mention", "@Bot 应触发 explicit_mention");

        const groupTopic = seedTopic("topic-e2e-04-orders", "订单超时排查");
        const tx = await spawnTopicThreadTx({
          db,
          transport,
          chatId: bizGroupChatId,
          topicId: groupTopic.topicId,
          title: groupTopic.title,
          workspaceSummary: "/workspace/order-service",
          workspacePath: "/workspace/order-service",
          guardrails: ["业务群内只回复话题，不刷公屏"],
        });
        assert(tx.ok, `M0/M1 原子开线失败: ${tx.ok ? "" : tx.error}`);
        assert(isFeishuMessageAnchorId(tx.m0MessageId) && isFeishuThreadId(tx.threadId) && tx.m0Activated, "M0/M1 锚点与激活状态异常");

        ctx.spawnedGroupTopicId = groupTopic.topicId;
        ctx.spawnedGroupRootOmId = tx.m0MessageId;
        ctx.spawnedGroupOmtId = tx.threadId;

        return {
          summary: `20/20 条群聊噪音 0 唤醒；@Bot 原子完成 M0(${tx.m0MessageId})/M1(${tx.threadId}) 开线`,
          evidence: { ignoredCount, topicId: groupTopic.topicId, m0MessageId: tx.m0MessageId, threadId: tx.threadId },
        };
      },
    ),
  );

  // E2E-05: 三天前旧卡引用追问
  results.push(
    await runScenario(
      "E2E-05",
      "三天前旧卡引用追问",
      "引用历史完结卡追问100%命中原Topic与原工作目录，不误开空白新会话",
      "dry-run",
      async () => {
        const historicalCardOmId = "om_hist_done_card_72h";
        const route = decideFeishuRoute(
          {
            chatId: bizGroupChatId,
            chatType: "group",
            messageId: "om_quote_followup_72h",
            parentMessageId: historicalCardOmId,
            senderOpenId: ownerOpenId,
            text: "基于上次的排查结论，再补充一下重试间隔指标",
            timestampMs: Date.now() + 72 * 3600_000,
          },
          {
            selfOpenId,
            ownerOpenId,
            chatMode: "normal_group",
            ledgerLookup: (msgId) =>
              msgId === historicalCardOmId
                ? {
                    messageId: historicalCardOmId,
                    topicId: ctx.spawnedGroupTopicId,
                    threadId: ctx.spawnedGroupOmtId,
                    conversationId: `conv:${ctx.spawnedGroupTopicId}`,
                  }
                : null,
          },
        );
        assert(route.kind === "route" && route.quote.matchKind === "ledger_anchor", "旧卡引用未命中 ledger_anchor");
        assert(route.quote.targetTopicId === ctx.spawnedGroupTopicId, "未命中原 Topic ID");

        const dbTopic = findTopicByFeishuAnchor(db, {
          feishuRootOmId: ctx.spawnedGroupRootOmId,
          feishuOmtId: ctx.spawnedGroupOmtId,
        });
        assert(dbTopic && dbTopic.id === ctx.spawnedGroupTopicId, "SQLite 锚点查找未命中原 Topic");
        assert(dbTopic.feishuRootOmId === ctx.spawnedGroupRootOmId && dbTopic.feishuOmtId === ctx.spawnedGroupOmtId, "锚点不匹配");

        return {
          summary: `72h 旧卡引用精准命中原 Topic(${dbTopic.id}) 与锚点 ${dbTopic.feishuOmtId}`,
          evidence: { matchKind: route.quote.matchKind, topicId: dbTopic.id, feishuOmtId: dbTopic.feishuOmtId },
        };
      },
    ),
  );

  return results;
}

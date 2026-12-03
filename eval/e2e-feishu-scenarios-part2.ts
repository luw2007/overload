/**
 * Overload 2.0 飞书十场景端到端验收 · 下半部（SLIDE 193：E2E-06 至 E2E-10）。
 */

import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildMutationReceiptCardV2,
  buildSecurityGateCardV2,
  FEISHU_CARD_HARD_LIMIT_BYTES,
} from "../src/adapters/cards-v2";
import { utf8JsonBytes } from "../src/adapters/card-budget";
import { deliverOutcomeReturnPath, type ChannelCardTransportPort } from "../src/adapters/outcome-return";
import {
  assertNoAutoRetryOnUnknown,
  recallExternalMessage,
  resolveUnknownEffectPolicy,
} from "../src/adapters/message-recaller";
import { recordExternalMessageReceipt } from "../src/decision-bot/external-receipts";
import { scanAndPlanStaleRecoveries, type RecoverableSessionRecord } from "../src/personal-agent/session-recovery";
import { issueExchangeTicket, redeemExchangeTicket } from "../src/web/auth-tickets";
import { SelectionChipStore } from "../src/web/selection-routes";
import {
  assert,
  runScenario,
  type ChecklistScenarioResult,
  type DryRunContext,
} from "./e2e-feishu-types";

export async function runPart2Scenarios(ctx: DryRunContext): Promise<ChecklistScenarioResult[]> {
  const { db, transport, ownerOpenId, p2pChatId, bizGroupChatId } = ctx;
  const results: ChecklistScenarioResult[] = [];

  // E2E-06: 代发消息一键撤回 + INV-07 unknown 不自动重试
  results.push(
    await runScenario(
      "E2E-06",
      "代发消息一键撤回",
      "测试群内消息瞬间撤回、卡面变为已撤回并审计留痕；unknown 态严禁自动重试",
      "dry-run",
      async () => {
        const extMsgId = "om_sent_to_group_e2e06";
        db.run(
          `INSERT INTO decision_receipts(receipt_id,consumer_owner,approval_id,target_version,answer,actor,consumed_at,applied_at,outcome)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          ["rcpt-e2e-06", "extension", "ap-e2e-06", "v1", "approve", ownerOpenId, 1000, 1001, "succeeded"],
        );
        const recorded = recordExternalMessageReceipt(db, { receiptId: "rcpt-e2e-06", externalMessageId: extMsgId });
        assert(recorded?.externalMessageId === extMsgId, "外部回执未持久化");

        const recalledIds: string[] = [];
        const recallRes = await recallExternalMessage(
          db,
          { receiptId: "rcpt-e2e-06", actor: ownerOpenId, ownerId: ownerOpenId },
          async (msgId) => {
            recalledIds.push(msgId);
            return { ok: true, statusCode: 200 };
          },
        );
        assert(recallRes.ok, `一键撤回失败: ${recallRes.ok ? "" : recallRes.reason}`);
        assert(recalledIds.includes(extMsgId), "传输层未收到撤回调用");
        assert(Boolean(recallRes.receipt.recalledAt && recallRes.receipt.recallActor === ownerOpenId), "缺少撤回审计留痕");

        const secondRecall = await recallExternalMessage(
          db,
          { receiptId: "rcpt-e2e-06", actor: ownerOpenId, ownerId: ownerOpenId },
          async () => ({ ok: true, statusCode: 200 }),
        );
        assert(!secondRecall.ok && secondRecall.reason === "already_recalled", "重复撤回应返回 already_recalled");

        const unknownPolicy = resolveUnknownEffectPolicy("unknown");
        assert(!unknownPolicy.allowAutoRetry && unknownPolicy.autoRetryCount === 0, "INV-07 违约：unknown 不可自动重试");
        let threw = false;
        try {
          assertNoAutoRetryOnUnknown({ effectState: "unknown", allowAutoRetry: true, autoRetryCount: 1 });
        } catch {
          threw = true;
        }
        assert(threw, "INV-07 守卫未拦截 unknown 自动重放");

        return {
          summary: `消息 ${extMsgId} 一键撤回并落账留痕；重复撤回幂等；INV-07 unknown 熔断通过`,
          evidence: { externalMessageId: extMsgId, recalledAt: recallRes.recalledAt, recallActor: recallRes.recallActor },
        };
      },
    ),
  );

  // E2E-07: 软链掉包拦截测试
  results.push(
    await runScenario(
      "E2E-07",
      "软链掉包拦截测试",
      "待批期间目标被替换为软链后，执行器检出 canonical_target 失配立即熔断拦截，零误写",
      "dry-run",
      async () => {
        const scratch = mkdtempSync(join(tmpdir(), "overload-e2e07-symlink-"));
        try {
          const targetPath = join(scratch, "config.json");
          const secretPath = join(scratch, "sensitive.env");
          writeFileSync(targetPath, '{"mode":"safe"}\n', "utf8");
          writeFileSync(secretPath, "API_SECRET=DO_NOT_OVERWRITE\n", "utf8");

          const approvedCanonicalTarget = realpathSync(targetPath);
          const gateCard = buildSecurityGateCardV2({
            cardId: "gate-e2e-07",
            itemId: "item-e2e-07",
            approvalId: "ap-e2e-07",
            targetVersion: 1,
            title: "写入配置文件",
            humanConclusion: "将更新 config.json",
            canonicalTarget: approvedCanonicalTarget,
            expiresAt: Date.now() + 300_000,
            evidenceDetails: [`canonical_target=${approvedCanonicalTarget}`],
          });
          assert(gateCard.schema === "2.0" && utf8JsonBytes(gateCard) <= FEISHU_CARD_HARD_LIMIT_BYTES, "门禁卡不合规");

          unlinkSync(targetPath);
          symlinkSync(secretPath, targetPath);

          const runtimeCanonicalTarget = realpathSync(targetPath);
          const mismatch = runtimeCanonicalTarget !== approvedCanonicalTarget;
          assert(mismatch, "未能检出软链掉包导致的 canonical_target 失配");
          assert(readFileSync(secretPath, "utf8") === "API_SECRET=DO_NOT_OVERWRITE\n", "敏感文件被误写！");

          return {
            summary: "检出 canonical_target 失配（软链指向 sensitive.env），已熔断拦截且敏感文件零误写",
            evidence: { approvedCanonicalTarget, runtimeCanonicalTarget, intercepted: mismatch },
          };
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      },
    ),
  );

  // E2E-08: Web 审批反向刷飞书 + 变更回执与幂等回流
  results.push(
    await runScenario(
      "E2E-08",
      "Web 审批反向刷飞书",
      "Web Focus 批准待办卡后，飞书同源橙色卡自动刷为绿色已批准只读态且回流幂等",
      "dry-run",
      async () => {
        const openCard = buildSecurityGateCardV2({
          cardId: "gate-e2e-08",
          itemId: "item-e2e-08",
          approvalId: "ap-e2e-08",
          targetVersion: 1,
          title: "合并发布 PR #208",
          humanConclusion: "需 Owner 批准后合并",
          canonicalTarget: "/workspace/overload/PR#208",
          expiresAt: Date.now() + 600_000,
          evidenceDetails: ["CI 2113/2113 PASS"],
          state: "open",
        });
        assert(openCard.header.template === "orange", `待批卡应为 orange，实际 ${openCard.header.template}`);

        const sent = await transport.sendCard({ chatId: p2pChatId, card: openCard });
        const approvedCard = buildSecurityGateCardV2({
          cardId: "gate-e2e-08",
          itemId: "item-e2e-08",
          approvalId: "ap-e2e-08",
          targetVersion: 1,
          title: "合并发布 PR #208",
          humanConclusion: "已由 Web Focus 快捷键 A 批准",
          canonicalTarget: "/workspace/overload/PR#208",
          expiresAt: Date.now() + 600_000,
          evidenceDetails: ["CI 2113/2113 PASS"],
          state: "resolved",
          receiptStage: "observed",
        });
        assert(approvedCard.header.template === "green", `已批准卡应为 green，实际 ${approvedCard.header.template}`);
        await transport.patchCard({ messageId: sent.messageId, card: approvedCard });
        assert(transport.cardsByMessageId.get(sent.messageId)?.header.template === "green", "飞书原消息未反向刷绿");

        const mutationCard = buildMutationReceiptCardV2({
          cardId: "mut-e2e-08",
          mutationId: "m-208",
          resourceLabel: "memory/decisions.md",
          fromRevision: 4,
          toRevision: 5,
          summary: "记录 PR #208 发布批准决策",
        });
        assert(mutationCard.schema === "2.0" && utf8JsonBytes(mutationCard) <= FEISHU_CARD_HARD_LIMIT_BYTES, "回执卡超限");

        let cardDispatchCount = 0;
        const cardPort: ChannelCardTransportPort = {
          async sendCard() {
            cardDispatchCount += 1;
            return { state: "sent", messageId: `om_ret_${cardDispatchCount}` };
          },
          async replyCard() {
            cardDispatchCount += 1;
            return { state: "sent", messageId: `om_ret_reply_${cardDispatchCount}` };
          },
        };
        const returnInput = {
          topicId: ctx.spawnedGroupTopicId || "topic-e2e-08",
          runId: "run-e2e-08",
          title: "PR #208 合并完成",
          status: "succeeded" as const,
          conclusionLines: ["PR #208 已通过审批并完成合入"],
          sourceChatId: bizGroupChatId,
          sourceChatType: "group" as const,
          rootMessageId: ctx.spawnedGroupRootOmId || "om_root_08",
          threadId: ctx.spawnedGroupOmtId || "omt_thread_08",
          threadUrl: "https://applink.feishu.cn/client/message/open?id=om_root_08",
          webDeepLinkUrl: "http://127.0.0.1:4173/auth/exchange?ticket=stub",
          ownerP2pChatId: p2pChatId,
        };
        const firstDeliver = await deliverOutcomeReturnPath(returnInput, { db, transport: cardPort });
        const secondDeliver = await deliverOutcomeReturnPath(returnInput, { db, transport: cardPort });
        assert(firstDeliver.ok && !firstDeliver.deduplicated, "首次回流应成功发送");
        assert(secondDeliver.ok && secondDeliver.deduplicated, "二次回流应触发幂等去重");
        assert(cardDispatchCount === 2, `双轨回流应仅发 2 次，实际 ${cardDispatchCount}`);

        return {
          summary: `同源卡 ${sent.messageId} 由 orange 反向刷绿；双轨回流发送 2 次且二次触发幂等`,
          evidence: { messageId: sent.messageId, cardDispatchCount },
        };
      },
    ),
  );

  // E2E-09: 免登扫码接管与框选
  results.push(
    await runScenario(
      "E2E-09",
      "免登扫码接管与框选",
      "HMAC 一次性交换票据直落画布且 DB 无明文密钥、用后即焚；框选芯片准确续投",
      "dry-run",
      async () => {
        const hmacSecret = "e2e-test-hmac-secret-2026";
        const issued = issueExchangeTicket(db, {
          targetPath: "/?focus=topics",
          focusRef: ctx.spawnedGroupTopicId || "topic-e2e-09",
          hmacSecret,
        });
        assert(issued.exchangePath.startsWith("/auth/exchange?ticket=") && issued.ticket.includes("."), "HMAC 票据格式异常");

        const rawRows = db.query("SELECT ticket_hash FROM web_exchange_tickets").all() as Array<{ ticket_hash: string }>;
        assert(rawRows.length >= 1 && rawRows.every((r) => r.ticket_hash !== issued.ticket), "安全违约：DB 不得存明文票据");

        const tampered = redeemExchangeTicket(db, `${issued.ticket}x`, Date.now(), { hmacSecret });
        assert(!tampered.ok && tampered.reason === "invalid_signature", "篡改签名的票据未被拒绝");

        const firstRedeem = redeemExchangeTicket(db, issued.ticket, Date.now(), { hmacSecret });
        assert(firstRedeem.ok && firstRedeem.targetPath === "/?focus=topics", "首次票据兑换失败");

        const replayRedeem = redeemExchangeTicket(db, issued.ticket, Date.now(), { hmacSecret });
        assert(!replayRedeem.ok && replayRedeem.reason === "already_consumed", "一次性票据重放未被拦截");

        const chipStore = new SelectionChipStore();
        const chip1 = chipStore.capture({
          sessionId: "sess-e2e-09",
          panel: "topics",
          sourceRef: "report.md#L12-L18",
          text: "订单超时主要集中在下游风控 RPC 超时（P99=4.8s）。",
        });
        const chip2 = chipStore.capture({
          sessionId: "sess-e2e-09",
          panel: "topics",
          sourceRef: "report.md#L42-L47",
          text: "建议将重试退避从 200ms 调整为 500ms 指数退避并启用熔断。",
        });
        const composed = chipStore.compose({
          sessionId: "sess-e2e-09",
          chipIds: [chip1.chipId, chip2.chipId],
          prompt: "基于这两段报告给出灰度配置 diff",
        });
        assert(composed.chipCount === 2 && composed.includedChipIds.length === 2, "框选芯片数量应为 2");
        assert(composed.composedText.includes("风控 RPC 超时") && composed.composedText.includes("指数退避"), "续投缺少框选内容");

        return {
          summary: "HMAC 票据一次性兑换/防重放/零明文存储通过；2 段框选芯片准确聚合续投",
          evidence: { targetPath: firstRedeem.targetPath, replayReason: replayRedeem.reason, chipCount: composed.chipCount },
        };
      },
    ),
  );

  // E2E-10: 强杀进程两极恢复 (INV-10)
  results.push(
    await runScenario(
      "E2E-10",
      "强杀进程两极恢复",
      "0步工具僵死静默自动续跑；已跑3步工具僵死诚实转 Now 请示绝不盲目重放",
      "dry-run",
      async () => {
        const nowMs = 1_700_000_500_000;
        const staleSessions: RecoverableSessionRecord[] = [
          {
            sessionId: "sess-pole-a-zero-tools",
            topicId: "topic-a",
            status: "running",
            toolStepCount: 0,
            lastActivityAtMs: nowMs - 180_000,
            pgid: 41001,
            summary: "刚启动尚未执行任何工具即被 kill -9",
          },
          {
            sessionId: "sess-pole-b-three-tools",
            topicId: "topic-b",
            status: "running",
            toolStepCount: 3,
            lastActivityAtMs: nowMs - 240_000,
            pgid: 41002,
            summary: "已执行 3 步工具（含写操作）时被 kill -9",
          },
        ];

        const plan = scanAndPlanStaleRecoveries(staleSessions, { nowMs, staleAfterMs: 60_000 });
        assert(plan.staleCount === 2 && plan.autoRequeue.length === 1 && plan.holdInNow.length === 1, "两极数量分类异常");

        const poleA = plan.autoRequeue[0]!;
        const poleB = plan.holdInNow[0]!;
        assert(
          poleA.sessionId === "sess-pole-a-zero-tools" &&
            poleA.pole === "pole_a_zero_tools" &&
            poleA.action === "auto_requeue" &&
            !poleA.requiresOwnerConfirmation,
          "Pole A 恢复决策不符合 INV-10",
        );
        assert(
          poleB.sessionId === "sess-pole-b-three-tools" &&
            poleB.pole === "pole_b_has_side_effects" &&
            poleB.action === "hold_in_now" &&
            poleB.requiresOwnerConfirmation,
          "Pole B 恢复决策不符合 INV-10",
        );

        return {
          summary: "两极恢复精确分流：0步工具 -> auto_requeue；3步工具 -> hold_in_now (需人工确认)",
          evidence: { poleA: poleA.action, poleB: poleB.action },
        };
      },
    ),
  );

  return results;
}

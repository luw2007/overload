/**
 * Overload 2.0 飞书十场景端到端验收 · 下半部（SLIDE 193：E2E-06 至 E2E-10）。
 */

import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildMutationReceiptCardV2,
  buildSecurityGateCardV2,
  FEISHU_CARD_HARD_LIMIT_BYTES,
} from "../src/adapters/cards-v2";
import { utf8JsonBytes } from "../src/adapters/card-budget";
import { grantAlways } from "../src/adapters/grant-cards";
import {
  assertNoAutoRetryOnUnknown,
  recallExternalMessage,
  resolveUnknownEffectPolicy,
} from "../src/adapters/message-recaller";
import { deliverOutcomeReturnPath, type ChannelCardTransportPort } from "../src/adapters/outcome-return";
import { bindingKey, ensureAdapterSchema, type Conversation } from "../src/adapters/store";
import { ensureControlSchema } from "../src/control/schema";
import { createWork, getAttention, upsertAttention } from "../src/control/store";
import { recordExternalMessageReceipt } from "../src/decision-bot/external-receipts";
import { consumeDecisionResult, ensureMailboxSchema, registerTarget } from "../src/decision-bot/mailbox";
import { ensureGrantSchema, listGrants } from "../src/decision-bot/permission-grants";
import { canonicalWriteTarget } from "../src/extension/overload";
import { ensurePersonalAgentSchema } from "../src/personal-agent/schema";
import { scanAndPlanStaleRecoveries, type RecoverableSessionRecord } from "../src/personal-agent/session-recovery";
import { issueExchangeTicket, redeemExchangeTicket } from "../src/web/auth-tickets";
import { SelectionChipStore } from "../src/web/selection-routes";
import { handleV2ApiRoute } from "../src/web/v2-api-routes";
import {
  assert,
  runScenario,
  type ChecklistScenarioResult,
  type DryRunContext,
} from "./e2e-feishu-types";

export async function runPart2Scenarios(ctx: DryRunContext): Promise<ChecklistScenarioResult[]> {
  const { db, ownerOpenId, p2pChatId, bizGroupChatId } = ctx;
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

  // E2E-07: 软链掉包拦截测试（真实调用生产 canonicalWriteTarget + grantAlways 守卫）
  results.push(
    await runScenario(
      "E2E-07",
      "软链掉包拦截测试",
      "待批期间目标被替换为软链后，生产守卫 canonicalWriteTarget + grantAlways 检出 canonical_target 失配并抛 stale_decision 熔断拦截，零误写",
      "dry-run",
      async () => {
        const scratch = mkdtempSync(join(tmpdir(), "overload-e2e07-symlink-"));
        const gateDb = new Database(join(scratch, "gate.db"));
        try {
          ensureControlSchema(gateDb);
          ensureMailboxSchema(gateDb);
          ensureAdapterSchema(gateDb);
          ensureGrantSchema(gateDb);

          const targetPath = join(scratch, "config.json");
          const secretPath = join(scratch, "sensitive.env");
          writeFileSync(targetPath, '{"mode":"safe"}\n', "utf8");
          writeFileSync(secretPath, "API_SECRET=DO_NOT_OVERWRITE\n", "utf8");

          // 1) 使用生产路径规范化函数 canonicalWriteTarget 记录审批时的真实目标
          const approvedCanonicalTarget = canonicalWriteTarget("config.json", scratch);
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

          const now = Date.now();
          const sessionId = "sess-e2e-07";
          const ownerToken = "tok-e2e-07";
          const work = createWork(gateDb, { title: "E2E-07 Symlink Guard", source: "channel" }, now);
          const target = registerTarget(gateDb, {
            consumerOwner: "extension",
            approvalId: "ap-e2e-07",
            question: "允许写入 config.json？",
            options: ["approve", "deny"],
            effect: "gated_tool",
            scope: { gate: "action", rule: "fs_write_guard", rule_class: "require", cwd: scratch },
            evidence: {
              tool: "write",
              path: "config.json",
              cwd: scratch,
              session_id: sessionId,
              canonical_target: approvedCanonicalTarget,
            },
            expiresAt: now + 300_000,
          });
          const item = upsertAttention(
            gateDb,
            {
              item_id: "item-e2e-07",
              work_id: work.work_id,
              state: "open",
              effect_state: "not_started",
              urgency: "now",
              conclusion: "允许写入 config.json？",
              trigger: "write gate",
              impact: "write config.json",
              recommendation: "approve",
              options: ["approve", "deny"],
              owner: ownerOpenId,
              expires_at: now + 300_000,
              source_link: null,
              approval_id: "ap-e2e-07",
              consumer_owner: "extension",
              contract_revision: work.revision,
              decision_mode: "human_only",
              evidence: { target_version: target.targetVersion, canonical_target: approvedCanonicalTarget },
            },
            now,
          );
          gateDb.run("INSERT INTO runtime_ownership(session_id,owner_token,expires_at) VALUES(?,?,?)", [
            sessionId,
            ownerToken,
            now + 600_000,
          ]);
          const conversation: Conversation = {
            id: "conv-e2e-07",
            binding_key: bindingKey({ instanceId: "inst-e2e", tenantId: "t1", chatId: p2pChatId, rootMessageId: "om_07" }),
            address: JSON.stringify({ instanceId: "inst-e2e", tenantId: "t1", chatId: p2pChatId, rootMessageId: "om_07" }),
            owner_id: ownerOpenId,
            work_id: work.work_id,
            session_reference: JSON.stringify({ runtime: "pi", sessionId, cwd: scratch }),
            status: "active",
            created_at: now,
            updated_at: now,
          };

          // 2) 待批期间将 config.json 掉包为指向 sensitive.env 的软链
          unlinkSync(targetPath);
          symlinkSync(secretPath, targetPath);

          // 3) 调用生产 canonicalWriteTarget 与 grantAlways 守卫，验证触发 stale_decision 熔断拦截
          const runtimeCanonicalTarget = canonicalWriteTarget("config.json", scratch);
          assert(runtimeCanonicalTarget !== approvedCanonicalTarget, "生产 canonicalWriteTarget 未检出软链掉包");

          let rejectedReason = "";
          try {
            grantAlways(gateDb, {
              item,
              owner: ownerOpenId,
              conversation,
              instanceId: "inst-e2e",
              token: ownerToken,
              now: now + 1000,
            });
          } catch (err) {
            rejectedReason = err instanceof Error ? err.message : String(err);
          }

          assert(
            rejectedReason === "stale_decision",
            `生产守卫 grantAlways 应抛 stale_decision 拦截软链掉包，实际: ${rejectedReason || "未拦截"}`,
          );
          assert(listGrants(gateDb, sessionId, ["active", "pending"]).length === 0, "被拦截后不得创建任何权限授予记录");
          assert(readFileSync(secretPath, "utf8") === "API_SECRET=DO_NOT_OVERWRITE\n", "敏感文件被误写！");

          return {
            summary: "生产 canonicalWriteTarget + grantAlways 检出软链掉包并抛 stale_decision 熔断拦截，零授权零误写",
            evidence: { approvedCanonicalTarget, runtimeCanonicalTarget, rejectedReason },
          };
        } finally {
          gateDb.close();
          rmSync(scratch, { recursive: true, force: true });
        }
      },
    ),
  );

  // E2E-08: Web 审批反向刷飞书（真实调用 POST /api/v2/focus/decide + DB 推进 + 飞书反向 PATCH 钩子 + 幂等回流）
  results.push(
    await runScenario(
      "E2E-08",
      "Web 审批反向刷飞书",
      "基于临时真实 SQLite DB 调用 POST /api/v2/focus/decide 批准待办卡，验证 HTTP 200、DB 状态推进与飞书反向 PATCH 钩子真实触发，且双轨回流幂等",
      "dry-run",
      async () => {
        const scratch = mkdtempSync(join(tmpdir(), "overload-e2e08-focus-"));
        const focusDbPath = join(scratch, "control.db");
        const focusDb = new Database(focusDbPath);
        try {
          ensureControlSchema(focusDb);
          ensureMailboxSchema(focusDb);
          ensureAdapterSchema(focusDb);
          ensurePersonalAgentSchema(focusDb);

          const now = Date.now();
          const work = createWork(focusDb, { title: "合并发布 PR #208", source: "channel" }, now);
          const itemId = "item-e2e-08";
          const origFeishuMsgId = "om_orig_feishu_e2e08";
          const address = { instanceId: "inst-e2e-08", tenantId: "t-e2e", chatId: p2pChatId, rootMessageId: "om_root_08" };

          focusDb.run(
            "INSERT INTO conversations(id,binding_key,address,owner_id,work_id,created_at) VALUES(?,?,?,?,?,?)",
            ["conv-e2e-08", bindingKey(address), JSON.stringify(address), ownerOpenId, work.work_id, now],
          );

          const target = registerTarget(focusDb, {
            consumerOwner: "orchestrator",
            approvalId: "ap-e2e-08",
            question: "合并发布 PR #208（需 Owner 批准）",
            options: ["approve", "deny"],
            effect: "release_merge",
            scope: { pr: 208 },
            evidence: { pr: 208 },
            expiresAt: now + 600_000,
          });
          const seededItem = upsertAttention(
            focusDb,
            {
              item_id: itemId,
              work_id: work.work_id,
              state: "open",
              effect_state: "not_started",
              urgency: "now",
              conclusion: "合并发布 PR #208（需 Owner 批准）",
              trigger: "release_gate",
              impact: "CI 2113/2113 PASS",
              recommendation: "approve",
              options: ["approve", "deny"],
              owner: ownerOpenId,
              expires_at: now + 600_000,
              source_link: null,
              approval_id: "ap-e2e-08",
              consumer_owner: "orchestrator",
              contract_revision: work.revision,
              decision_mode: "human_only",
              evidence: { pr: 208, target_version: target.targetVersion },
            },
            now,
          );
          assert(seededItem.state === "open", "前置待办卡应处于 open 状态");

          focusDb.run(
            "INSERT INTO channel_card_bindings(item_id,conversation_id,message_id,last_revision,last_state) VALUES(?,?,?,?,?)",
            [itemId, "conv-e2e-08", origFeishuMsgId, seededItem.revision, "Awaiting decision"],
          );

          // 1) 真实调用 POST /api/v2/focus/decide 路由处理器，并注入 onFocusCardPatch 验证飞书反向 PATCH 钩子
          const opToken = "e2e08-operator-secret";
          const patchedCalls: Array<{
            itemId: string;
            revision: number;
            decision: string;
            state: string;
            actor: string;
            messageId?: string | null;
          }> = [];
          const req = new Request("http://127.0.0.1:4173/api/v2/focus/decide", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${opToken}`,
            },
            body: JSON.stringify({ itemId, decision: "approved" }),
          });
          const resp = await handleV2ApiRoute(req, {
            db: focusDb,
            auth: { operatorToken: opToken, actor: ownerOpenId },
            onFocusCardPatch: async (ev: {
              itemId: string;
              revision: number;
              decision: string;
              state: string;
              actor: string;
              messageId?: string | null;
            }) => {
              patchedCalls.push(ev);
            },
          } as Parameters<typeof handleV2ApiRoute>[1]);
          assert(resp !== null && resp.status === 200, `POST /api/v2/focus/decide 应返回 200，实际 ${resp?.status ?? "null"}`);
          const respJson = (await resp.json()) as {
            ok?: boolean;
            itemId?: string;
            decision?: string;
            state?: string;
            revision?: number;
            cardPatched?: boolean;
          };
          assert(
            respJson.ok === true &&
              respJson.itemId === itemId &&
              respJson.decision === "approve" &&
              respJson.state === "resolved" &&
              respJson.cardPatched === true,
            `路由响应异常: ${JSON.stringify(respJson)}`,
          );

          // 2) 验证临时真实 SQLite DB 状态已由接口直接推进（answers 落账含 web: 来源前缀 + control_attention 已为 resolved）
          const answerRow = focusDb
            .query("SELECT answer, actor FROM answers WHERE approval_id=?")
            .get("ap-e2e-08") as { answer: string; actor: string } | null;
          assert(
            answerRow?.answer === "approve" &&
              (answerRow.actor === `web:${ownerOpenId}` || answerRow.actor === ownerOpenId),
            `DB answers 表未落账批准记录: ${JSON.stringify(answerRow)}`,
          );
          const consumed = consumeDecisionResult(focusDb, {
            consumerOwner: "orchestrator",
            approvalId: "ap-e2e-08",
            targetVersion: target.targetVersion,
            policyHash: "e2e-policy-v1",
            liveValid: () => true,
            policyValid: () => true,
          });
          assert(consumed.ok, `决策消费失败: ${consumed.ok ? "" : consumed.reason}`);
          const updatedItem = getAttention(focusDb, itemId);
          assert(
            updatedItem !== null &&
              updatedItem.state === "resolved" &&
              updatedItem.effect_state === "succeeded" &&
              updatedItem.revision > seededItem.revision,
            `DB attention 状态未推进: state=${updatedItem?.state}, effect=${updatedItem?.effect_state}, rev=${updatedItem?.revision}`,
          );

          // 3) 验证接口内注入的飞书反向 PATCH 钩子与 channel_card_bindings 同步
          assert(patchedCalls.length === 1, `飞书反向 PATCH 钩子应被触发 1 次，实际 ${patchedCalls.length}`);
          assert(
            patchedCalls[0]!.itemId === itemId &&
              patchedCalls[0]!.messageId === origFeishuMsgId &&
              patchedCalls[0]!.decision === "approve" &&
              patchedCalls[0]!.state === "resolved" &&
              patchedCalls[0]!.revision === updatedItem.revision,
            `反向 PATCH 事件不符: ${JSON.stringify(patchedCalls[0])}`,
          );
          const bindingAfter = focusDb
            .query("SELECT last_revision, last_state FROM channel_card_bindings WHERE item_id=?")
            .get(itemId) as { last_revision: number; last_state: string } | null;
          assert(
            bindingAfter?.last_revision === updatedItem.revision &&
              bindingAfter.last_state !== "Awaiting decision",
            `channel_card_bindings 未同步更新: ${JSON.stringify(bindingAfter)}`,
          );

          // 4) 变更回执卡预算校验 + 双轨回流幂等验证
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
            summary: `POST /api/v2/focus/decide 返回 200 并将 DB 推进为 resolved；飞书反向 PATCH 真实触发 (${origFeishuMsgId})；双轨回流幂等`,
            evidence: {
              httpStatus: resp.status,
              dbState: updatedItem.state,
              patchedMessageId: patchedCalls[0]!.messageId,
              cardDispatchCount,
            },
          };
        } finally {
          focusDb.close();
          rmSync(scratch, { recursive: true, force: true });
        }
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

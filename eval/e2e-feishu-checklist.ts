#!/usr/bin/env bun
/**
 * Overload 2.0 飞书为主 × Web 为辅 · 十场景端到端验收脚本
 *
 * 规格来源：Overload 2.0 产品发展决策会 200 页蓝皮书 SLIDE 192 & SLIDE 193
 * (docs/presentations/overload-decision-deck-200p/index.html)
 *
 * 用法：
 *   bun eval/e2e-feishu-checklist.ts --dry-run [--json]   # 默认：本地 SQLite + 内存桩通道 10/10 契约演练
 *   bun eval/e2e-feishu-checklist.ts --live    [--json]   # 真实飞书凭据连通性与实机打点检查（严禁回退 dry-run）
 */

import { Database } from "bun:sqlite";
import { buildSecurityGateCardV2, FEISHU_CARD_HARD_LIMIT_BYTES } from "../src/adapters/cards-v2";
import { utf8JsonBytes } from "../src/adapters/card-budget";
import { loadFeishuConfig, resolveFeishuConfigPath } from "../src/adapters/feishu-config";
import { ensureDecisionBotSchema } from "../src/decision-bot/schema";
import { ensurePersonalAgentSchema } from "../src/personal-agent/schema";
import { runPart1Scenarios } from "./e2e-feishu-scenarios-part1";
import { runPart2Scenarios } from "./e2e-feishu-scenarios-part2";
import {
  assert,
  MemoryFeishuTransport,
  runScenario,
  type ChecklistRunReport,
  type ChecklistScenarioResult,
  type DryRunContext,
} from "./e2e-feishu-types";

export type { ChecklistRunReport, ChecklistScenarioResult };

export interface LiveChecklistOptions {
  readonly fetchImpl?: typeof fetch;
  readonly env?: Record<string, string | undefined>;
  readonly ignoreConfigFile?: boolean;
  readonly apiBaseUrl?: string;
}

export async function runDryRunChecklist(): Promise<ChecklistRunReport> {
  const db = new Database(":memory:");
  ensurePersonalAgentSchema(db);
  ensureDecisionBotSchema(db);

  const ctx: DryRunContext = {
    db,
    transport: new MemoryFeishuTransport(),
    selfOpenId: "ou_bot_overload",
    ownerOpenId: "ou_owner_operator",
    p2pChatId: "oc_p2p_owner",
    bizGroupChatId: "oc_group_biz_01",
    seedTopic: (topicId: string, title: string) => {
      const nowIso = new Date().toISOString();
      db.query("INSERT INTO personal_topics(topic_id,title,created_at,updated_at) VALUES (?,?,?,?)").run(
        topicId,
        title,
        nowIso,
        nowIso,
      );
      return { topicId, title };
    },
    spawnedGroupTopicId: "",
    spawnedGroupRootOmId: "",
    spawnedGroupOmtId: "",
  };

  try {
    const part1 = await runPart1Scenarios(ctx);
    const part2 = await runPart2Scenarios(ctx);
    const results = [...part1, ...part2];
    const passedCount = results.filter((r) => r.passed).length;
    return {
      mode: "dry-run",
      timestamp: new Date().toISOString(),
      passedCount,
      totalCount: results.length,
      allPassed: passedCount === results.length,
      results,
    };
  } finally {
    db.close();
  }
}

export async function runLiveChecklist(
  opts: LiveChecklistOptions = {},
): Promise<{ report?: ChecklistRunReport; missingConfig?: string[] }> {
  const env = opts.env ?? process.env;
  const rawFetch = opts.fetchImpl ?? fetch;
  const fetchImpl: typeof fetch = (input, init) =>
    rawFetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(15_000) });
  const apiBaseUrl = (opts.apiBaseUrl ?? "https://open.feishu.cn").replace(/\/+$/, "");

  const cfgPath = resolveFeishuConfigPath();
  const cfg = opts.ignoreConfigFile ? null : loadFeishuConfig();
  const appId = env.FEISHU_APP_ID?.trim() || cfg?.appId?.trim() || "";
  const appSecret = env.FEISHU_APP_SECRET?.trim() || cfg?.appSecret?.trim() || "";
  const testChatId = env.FEISHU_TEST_CHAT_ID?.trim() || "";
  const ownerOpenId = env.FEISHU_OWNER_OPEN_ID?.trim() || cfg?.ownerOpenId?.trim() || "";

  const missing: string[] = [];
  if (!appId) missing.push(`FEISHU_APP_ID (或在 ${cfgPath} 配置 appId)`);
  if (!appSecret) missing.push(`FEISHU_APP_SECRET (或在 ${cfgPath} 配置 appSecret)`);
  if (!ownerOpenId) missing.push(`FEISHU_OWNER_OPEN_ID (或在 ${cfgPath} 配置 ownerOpenId)`);
  if (!testChatId) missing.push("FEISHU_TEST_CHAT_ID (用于真机验收的专用测试群 chat_id，避免打扰生产群)");

  if (missing.length > 0) return { missingConfig: missing };

  const results: ChecklistScenarioResult[] = [];
  let tenantAccessToken = "";
  let sentMessageId = "";

  // LIVE-01: 真实 tenant_access_token 换取
  results.push(
    await runScenario(
      "LIVE-01",
      "飞书租户凭据鉴权 (tenant_access_token)",
      "调用 open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal 返回有效 token",
      "live",
      async () => {
        const res = await fetchImpl(`${apiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        });
        const json = (await res.json()) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
        assert(
          res.ok && json.code === 0 && typeof json.tenant_access_token === "string" && json.tenant_access_token.length > 0,
          `tenant_access_token 获取失败: HTTP ${res.status}, code=${json.code}, msg=${json.msg ?? "unknown"}`,
        );
        tenantAccessToken = json.tenant_access_token;
        return {
          summary: `成功获取真实 tenant_access_token (expire=${json.expire ?? "unknown"}s)`,
          evidence: { httpStatus: res.status, expire: json.expire },
        };
      },
    ),
  );

  // LIVE-02: 真实机器人身份探活 (bot/v3/info)
  results.push(
    await runScenario(
      "LIVE-02",
      "飞书机器人身份与启用态校验 (bot/v3/info)",
      "使用真实 token 查询机器人身份并确认已启用且返回 open_id",
      "live",
      async () => {
        assert(tenantAccessToken.length > 0, "前置 LIVE-01 鉴权失败，无法继续实机检查");
        const res = await fetchImpl(`${apiBaseUrl}/open-apis/bot/v3/info`, {
          method: "GET",
          headers: { Authorization: `Bearer ${tenantAccessToken}` },
        });
        const json = (await res.json()) as {
          code?: number;
          msg?: string;
          bot?: { open_id?: string; app_name?: string; activate_status?: number };
        };
        assert(
          res.ok && json.code === 0 && Boolean(json.bot?.open_id),
          `bot/v3/info 查询失败: HTTP ${res.status}, code=${json.code}, msg=${json.msg ?? "unknown"}`,
        );
        return {
          summary: `机器人在线: ${json.bot?.app_name ?? "unknown"} (${json.bot?.open_id})`,
          evidence: { botOpenId: json.bot?.open_id, activateStatus: json.bot?.activate_status },
        };
      },
    ),
  );

  // LIVE-03: 真实测试群可达性校验 (im/v1/chats/:chat_id)
  results.push(
    await runScenario(
      "LIVE-03",
      "测试群可达性校验 (im/v1/chats/:chat_id)",
      "机器人可读取 FEISHU_TEST_CHAT_ID 群元信息",
      "live",
      async () => {
        assert(tenantAccessToken.length > 0, "前置 LIVE-01 鉴权失败，无法继续实机检查");
        const res = await fetchImpl(`${apiBaseUrl}/open-apis/im/v1/chats/${encodeURIComponent(testChatId)}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${tenantAccessToken}` },
        });
        const json = (await res.json()) as { code?: number; msg?: string; data?: { name?: string; chat_mode?: string } };
        assert(
          res.ok && json.code === 0,
          `测试群 ${testChatId} 不可达: HTTP ${res.status}, code=${json.code}, msg=${json.msg ?? "unknown"}`,
        );
        return {
          summary: `测试群可达: ${json.data?.name ?? testChatId} (mode=${json.data?.chat_mode ?? "group"})`,
          evidence: { chatId: testChatId, chatName: json.data?.name },
        };
      },
    ),
  );

  // LIVE-04: 真实发送 Schema 2.0 门禁卡片到测试群
  results.push(
    await runScenario(
      "LIVE-04",
      "实机发送 Schema 2.0 交互卡 (im/v1/messages)",
      "向测试群发送待批橙色 Schema 2.0 卡并获取真实 message_id",
      "live",
      async () => {
        assert(tenantAccessToken.length > 0, "前置 LIVE-01 鉴权失败，无法继续实机检查");
        const card = buildSecurityGateCardV2({
          cardId: `live-probe-${Date.now()}`,
          itemId: `live-item-${Date.now()}`,
          approvalId: `live-ap-${Date.now()}`,
          targetVersion: 1,
          title: "Overload 2.0 Live 验收探针",
          humanConclusion: `自动化实机探针（owner=${ownerOpenId}），随后将自动反向刷绿并撤回`,
          canonicalTarget: "/live/probe",
          expiresAt: Date.now() + 60_000,
          evidenceDetails: ["mode=live", `chat=${testChatId}`],
          state: "open",
        });
        assert(utf8JsonBytes(card) <= FEISHU_CARD_HARD_LIMIT_BYTES, "实机探针卡超出飞书 30KB 预算");
        const res = await fetchImpl(`${apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tenantAccessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            receive_id: testChatId,
            msg_type: "interactive",
            content: JSON.stringify(card),
          }),
        });
        const json = (await res.json()) as { code?: number; msg?: string; data?: { message_id?: string } };
        assert(
          res.ok && json.code === 0 && typeof json.data?.message_id === "string" && json.data.message_id.length > 0,
          `发送实机卡片失败: HTTP ${res.status}, code=${json.code}, msg=${json.msg ?? "unknown"}`,
        );
        sentMessageId = json.data.message_id;
        return {
          summary: `已向 ${testChatId} 发送真实 Schema 2.0 卡片 (${sentMessageId})`,
          evidence: { chatId: testChatId, messageId: sentMessageId },
        };
      },
    ),
  );

  // LIVE-05: 真实反向 PATCH 卡片为已批准绿色只读态
  results.push(
    await runScenario(
      "LIVE-05",
      "实机反向 PATCH 刷绿 (PATCH im/v1/messages/:id)",
      "对 LIVE-04 真实消息执行 PATCH 更新为 green/resolved 只读态",
      "live",
      async () => {
        assert(tenantAccessToken.length > 0 && sentMessageId.length > 0, "缺少 LIVE-04 真实 message_id，无法执行 PATCH");
        const resolvedCard = buildSecurityGateCardV2({
          cardId: `live-probe-resolved-${Date.now()}`,
          itemId: `live-item-resolved-${Date.now()}`,
          approvalId: `live-ap-resolved-${Date.now()}`,
          targetVersion: 1,
          title: "Overload 2.0 Live 验收探针",
          humanConclusion: "实机反向 PATCH 刷绿成功，即将自动撤回",
          canonicalTarget: "/live/probe",
          expiresAt: Date.now() + 60_000,
          evidenceDetails: ["mode=live", "patched=green"],
          state: "resolved",
          receiptStage: "observed",
        });
        const res = await fetchImpl(`${apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(sentMessageId)}`, {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${tenantAccessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: JSON.stringify(resolvedCard) }),
        });
        const json = (await res.json()) as { code?: number; msg?: string };
        assert(
          res.ok && json.code === 0,
          `实机反向 PATCH 失败: HTTP ${res.status}, code=${json.code}, msg=${json.msg ?? "unknown"}`,
        );
        return {
          summary: `真实消息 ${sentMessageId} 已反向 PATCH 为 green 只读态`,
          evidence: { messageId: sentMessageId, template: resolvedCard.header.template },
        };
      },
    ),
  );

  // LIVE-06: 真实撤回清理测试消息 (DELETE im/v1/messages/:id)
  results.push(
    await runScenario(
      "LIVE-06",
      "实机一键撤回清理 (DELETE im/v1/messages/:id)",
      "撤回 LIVE-04 发送的探针消息，保持测试群零残留",
      "live",
      async () => {
        assert(tenantAccessToken.length > 0 && sentMessageId.length > 0, "缺少 LIVE-04 真实 message_id，无法执行撤回");
        const res = await fetchImpl(`${apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(sentMessageId)}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${tenantAccessToken}` },
        });
        const json = (await res.json()) as { code?: number; msg?: string };
        assert(
          res.ok && json.code === 0,
          `实机撤回消息失败: HTTP ${res.status}, code=${json.code}, msg=${json.msg ?? "unknown"}`,
        );
        return {
          summary: `真实消息 ${sentMessageId} 已撤回清理`,
          evidence: { messageId: sentMessageId, recalled: true },
        };
      },
    ),
  );

  const passedCount = results.filter((r) => r.passed).length;
  return {
    report: {
      mode: "live",
      timestamp: new Date().toISOString(),
      passedCount,
      totalCount: results.length,
      allPassed: passedCount === results.length,
      results,
    },
  };
}

function formatMatrix(report: ChecklistRunReport): string {
  const lines: string[] = [
    `Overload 2.0 飞书端到端验收矩阵 (${report.mode.toUpperCase()})`,
    `时间: ${report.timestamp} | 通过: ${report.passedCount}/${report.totalCount}`,
    "",
    "| 编号 | 场景名称 | 结果 | 耗时 | 实测摘要 |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const r of report.results) {
    const status = r.passed ? "PASS" : "FAIL";
    const detail = r.passed ? r.summary : `ERROR: ${r.error ?? "unknown"}`;
    lines.push(`| ${r.id} | ${r.name} | ${status} | ${r.durationMs}ms | ${detail} |`);
  }
  lines.push("");
  lines.push(report.allPassed ? `RESULT: ${report.passedCount}/${report.totalCount} PASS` : `RESULT: FAILED (${report.passedCount}/${report.totalCount})`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const isLive = args.has("--live");
  const isJson = args.has("--json");

  if (isLive) {
    try {
      const res = await runLiveChecklist();
      if (res.missingConfig) {
        const msg = [
          "Overload 2.0 飞书实机验收 (--live) 缺少前置凭据配置，已拒绝执行（严禁回退 dry-run）：",
          ...res.missingConfig.map((m) => `  - ${m}`),
          "",
          "请先完成以下配置后重跑：",
          "  1. 运行 `overload feishu setup` 或在 ~/.overload/feishu.json 填写 appId / appSecret / ownerOpenId；",
          "  2. 设置测试群环境变量：`export FEISHU_TEST_CHAT_ID=oc_xxx`；",
          "  3. 如需无外部网络的本地契约演练，请显式运行：`bun eval/e2e-feishu-checklist.ts --dry-run`。",
        ].join("\n");
        if (isJson) console.log(JSON.stringify({ mode: "live", ready: false, missingConfig: res.missingConfig }, null, 2));
        else console.error(msg);
        process.exit(2);
      }
      if (res.report) {
        console.log(isJson ? JSON.stringify(res.report, null, 2) : formatMatrix(res.report));
        process.exit(res.report.allPassed ? 0 : 1);
      }
    } catch (err) {
      console.error(`--live 执行失败: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    return;
  }

  const report = await runDryRunChecklist();
  console.log(isJson ? JSON.stringify(report, null, 2) : formatMatrix(report));
  process.exit(report.allPassed ? 0 : 1);
}

const isDirectCli =
  Boolean((import.meta as { main?: boolean }).main) ||
  Boolean(process.argv[1]?.endsWith("e2e-feishu-checklist.ts"));

if (isDirectCli) {
  await main();
}

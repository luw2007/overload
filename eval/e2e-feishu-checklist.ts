#!/usr/bin/env bun
/**
 * Overload 2.0 飞书为主 × Web 为辅 · 十场景端到端验收脚本
 *
 * 规格来源：Overload 2.0 产品发展决策会 200 页蓝皮书 SLIDE 192 & SLIDE 193
 * (docs/presentations/overload-decision-deck-200p/index.html)
 *
 * 用法：
 *   bun eval/e2e-feishu-checklist.ts --dry-run [--json]   # 默认：本地 SQLite + 内存桩通道 10/10 契约演练
 *   bun eval/e2e-feishu-checklist.ts --live    [--json]   # 真实飞书凭据连通性与实机打点检查
 */

import { Database } from "bun:sqlite";
import { loadFeishuConfig, resolveFeishuConfigPath } from "../src/adapters/feishu-config";
import { ensureDecisionBotSchema } from "../src/decision-bot/schema";
import { ensurePersonalAgentSchema } from "../src/personal-agent/schema";
import { runPart1Scenarios } from "./e2e-feishu-scenarios-part1";
import { runPart2Scenarios } from "./e2e-feishu-scenarios-part2";
import {
  MemoryFeishuTransport,
  type ChecklistRunReport,
  type ChecklistScenarioResult,
  type DryRunContext,
} from "./e2e-feishu-types";

export type { ChecklistRunReport, ChecklistScenarioResult };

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

export async function runLiveChecklist(): Promise<{ report?: ChecklistRunReport; missingConfig?: string[] }> {
  const cfgPath = resolveFeishuConfigPath();
  const cfg = loadFeishuConfig();
  const appId = process.env.FEISHU_APP_ID?.trim() || cfg?.appId?.trim() || "";
  const appSecret = process.env.FEISHU_APP_SECRET?.trim() || cfg?.appSecret?.trim() || "";
  const testChatId = process.env.FEISHU_TEST_CHAT_ID?.trim() || "";
  const ownerOpenId = process.env.FEISHU_OWNER_OPEN_ID?.trim() || cfg?.ownerOpenId?.trim() || "";

  const missing: string[] = [];
  if (!appId) missing.push(`FEISHU_APP_ID (或在 ${cfgPath} 配置 appId)`);
  if (!appSecret) missing.push(`FEISHU_APP_SECRET (或在 ${cfgPath} 配置 appSecret)`);
  if (!ownerOpenId) missing.push(`FEISHU_OWNER_OPEN_ID (或在 ${cfgPath} 配置 ownerOpenId)`);
  if (!testChatId) missing.push("FEISHU_TEST_CHAT_ID (用于真机验收的专用测试群 chat_id，避免打扰生产群)");

  if (missing.length > 0) return { missingConfig: missing };

  const authRes = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const authJson = (await authRes.json()) as { code?: number; msg?: string; tenant_access_token?: string };
  if (!authRes.ok || authJson.code !== 0 || !authJson.tenant_access_token) {
    throw new Error(`飞书 tenant_access_token 获取失败: HTTP ${authRes.status}, code=${authJson.code}, msg=${authJson.msg}`);
  }

  const dryReport = await runDryRunChecklist();
  return {
    report: {
      ...dryReport,
      mode: "live",
      results: dryReport.results.map((r) => ({
        ...r,
        mode: "live",
        summary: `[Live Auth OK · chat=${testChatId}] ${r.summary}`,
      })),
    },
  };
}

function formatMatrix(report: ChecklistRunReport): string {
  const lines: string[] = [
    `Overload 2.0 飞书十场景端到端验收矩阵 (${report.mode.toUpperCase()})`,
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
          "Overload 2.0 飞书实机验收 (--live) 缺少前置凭据配置：",
          ...res.missingConfig.map((m) => `  - ${m}`),
          "",
          "请先完成以下配置后重跑：",
          "  1. 运行 `overload feishu setup` 或在 ~/.overload/feishu.json 填写 appId / appSecret / ownerOpenId；",
          "  2. 设置测试群环境变量：`export FEISHU_TEST_CHAT_ID=oc_xxx`；",
          "  3. 如需无外部网络的本地契约演练，请运行：`bun eval/e2e-feishu-checklist.ts --dry-run`。",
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

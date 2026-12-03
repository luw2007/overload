import type { Database } from "bun:sqlite";
import { tableExists } from "../shared/sqlite-helpers";

export interface HealthIndicatorMetric {
  readonly rate: number | null;
  readonly target: number;
  readonly sampleSize: number;
  readonly numerator: number;
  readonly detail: string;
}

export interface V2HealthMetricsSnapshot {
  readonly spec: "P.195";
  readonly generatedAt: string;
  readonly northStar: {
    readonly completedTopicsCount: number;
    readonly humanInterruptCount: number;
    readonly autonomyRatio: number;
  };
  readonly medianDecisionLatencySec: number | null;
  readonly feishuZeroWebJumpRate: number | null;
  readonly unknownEffectCount: number;
  readonly recalledCount: number;
  readonly indicators: {
    readonly noiseFoldingRate: HealthIndicatorMetric;
    readonly feishuInlineClosureRate: HealthIndicatorMetric;
    readonly postApprovalSuccessRate: HealthIndicatorMetric;
    readonly verifiableReceiptRate: HealthIndicatorMetric;
  };
}

function roundRatio(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  const clamped = Math.max(0, Math.min(1, numerator / denominator));
  return Math.round(clamped * 10_000) / 10_000;
}

function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(raw * 100) / 100;
}

function countQuery(db: Database, sql: string): number {
  try {
    const row = db.query<{ n: number }, []>(sql).get();
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/**
 * Aggregates Overload 2.0 Post-Launch Health Telemetry (Blueprint P.195).
 * Pure read-only SQLite aggregation; gracefully handles empty or partial schemas.
 */
export function collectV2HealthMetrics(db: Database, nowIso?: string): V2HealthMetricsSnapshot {
  const generatedAt = nowIso ?? new Date().toISOString();

  // 1. North Star: Autonomous output / Human interruptions
  let completedTopicsCount = 0;
  if (tableExists(db, "proactive_tasks")) {
    completedTopicsCount += countQuery(
      db,
      "SELECT COUNT(*) AS n FROM proactive_tasks WHERE status IN ('done', 'completed', 'succeeded')",
    );
  }
  if (tableExists(db, "control_works")) {
    completedTopicsCount += countQuery(
      db,
      "SELECT COUNT(*) AS n FROM control_works WHERE state IN ('completed', 'done', 'closed')",
    );
  }

  let humanInterruptCount = 0;
  const latenciesSec: number[] = [];
  if (tableExists(db, "control_attention")) {
    humanInterruptCount = countQuery(db, "SELECT COUNT(*) AS n FROM control_attention");
    try {
      const rows = db
        .query<{ created_at: number | null; updated_at: number | null }, []>(
          "SELECT created_at, updated_at FROM control_attention WHERE state IN ('resolved', 'approved', 'denied') AND created_at IS NOT NULL AND updated_at IS NOT NULL ORDER BY updated_at DESC LIMIT 200",
        )
        .all();
      for (const row of rows) {
        const start = Number(row.created_at);
        const end = Number(row.updated_at);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          latenciesSec.push((end - start) / 1000);
        }
      }
    } catch {}
  }

  const autonomyRatio = Math.round((completedTopicsCount / Math.max(1, humanInterruptCount)) * 100) / 100;

  // 2. Noise folding rate (target >= 96%): absorbed process events vs outbound cards
  const totalProcessEvents = tableExists(db, "proactive_events")
    ? countQuery(db, "SELECT COUNT(*) AS n FROM proactive_events")
    : 0;
  const outboundCardCount = tableExists(db, "channel_outbound_ledger")
    ? countQuery(db, "SELECT COUNT(*) AS n FROM channel_outbound_ledger")
    : 0;
  const foldedEvents = Math.max(0, totalProcessEvents - outboundCardCount);
  const noiseFoldingRateVal = roundRatio(foldedEvents, totalProcessEvents);

  // 3. Decision receipts & external effect metrics
  let totalReceipts = 0;
  let feishuInlineCount = 0;
  let postApprovalSuccessCount = 0;
  let externalSentCount = 0;
  let verifiableReceiptCount = 0;
  let unknownEffectCount = 0;
  let recalledCount = 0;

  if (tableExists(db, "decision_receipts")) {
    try {
      const rows = db
        .query<
          {
            consumer_owner: string | null;
            external_message_id: string | null;
            outcome: string | null;
            recalled_at: string | null;
          },
          []
        >("SELECT consumer_owner, external_message_id, outcome, recalled_at FROM decision_receipts")
        .all();

      totalReceipts = rows.length;
      for (const row of rows) {
        const owner = String(row.consumer_owner || "").toLowerCase();
        const outcome = String(row.outcome || "sent").toLowerCase();
        const hasExtId = Boolean(row.external_message_id && String(row.external_message_id).trim());
        const isRecalled = Boolean(row.recalled_at);
        const isUnknown = outcome === "unknown" || outcome === "unverified";
        const isFailed = outcome === "failed" || outcome === "error" || isUnknown;

        if (isRecalled) recalledCount += 1;
        if (isUnknown) unknownEffectCount += 1;
        if (owner !== "web") feishuInlineCount += 1;
        if (!isFailed && !isRecalled) postApprovalSuccessCount += 1;

        if (hasExtId || isUnknown) {
          externalSentCount += 1;
          if (hasExtId && !isUnknown) verifiableReceiptCount += 1;
        }
      }
    } catch {}
  }

  const feishuInlineRateVal = roundRatio(feishuInlineCount, totalReceipts);
  const postApprovalRateVal = roundRatio(postApprovalSuccessCount, totalReceipts);
  const verifiableRateVal = roundRatio(verifiableReceiptCount, externalSentCount);

  return {
    spec: "P.195",
    generatedAt,
    northStar: {
      completedTopicsCount,
      humanInterruptCount,
      autonomyRatio,
    },
    medianDecisionLatencySec: computeMedian(latenciesSec),
    feishuZeroWebJumpRate: feishuInlineRateVal,
    unknownEffectCount,
    recalledCount,
    indicators: {
      noiseFoldingRate: {
        rate: noiseFoldingRateVal,
        target: 0.96,
        sampleSize: totalProcessEvents,
        numerator: foldedEvents,
        detail:
          totalProcessEvents > 0
            ? `已折叠 ${foldedEvents}/${totalProcessEvents} 条过程事件（外发卡片 ${outboundCardCount}）`
            : "暂无过程事件采样（目标 ≥ 96%）",
      },
      feishuInlineClosureRate: {
        rate: feishuInlineRateVal,
        target: 0.85,
        sampleSize: totalReceipts,
        numerator: feishuInlineCount,
        detail:
          totalReceipts > 0
            ? `飞书端原位闭环 ${feishuInlineCount}/${totalReceipts} 次决策`
            : "暂无决策闭环采样（目标 ~85%）",
      },
      postApprovalSuccessRate: {
        rate: postApprovalRateVal,
        target: 0.98,
        sampleSize: totalReceipts,
        numerator: postApprovalSuccessCount,
        detail:
          totalReceipts > 0
            ? `批准后一次续跑成功 ${postApprovalSuccessCount}/${totalReceipts}`
            : "暂无批准续跑采样（目标 ≥ 98%）",
      },
      verifiableReceiptRate: {
        rate: verifiableRateVal,
        target: 1.0,
        sampleSize: externalSentCount,
        numerator: verifiableReceiptCount,
        detail:
          externalSentCount > 0
            ? `可验证外部回执 ${verifiableReceiptCount}/${externalSentCount}（未知 ${unknownEffectCount}）`
            : "暂无外部副作用采样（目标 100%）",
      },
    },
  };
}

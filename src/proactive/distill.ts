import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { createWork, getAttention, getWork, upsertAttention, type AttentionItem, type Work } from "../control/store";
import { immediateTx } from "../shared/sqlite";

export interface DistillationCandidate {
  proposalId: string;
  itemId: string;
  kind: "repeated_rejection" | "negative_feedback" | "repeated_cancellation";
  patternKey: string;
  sampleCount: number;
  proposedEffect: "mute" | "downgrade_inbox";
  summary: string;
  attention?: AttentionItem;
}

export interface DistillResult {
  evaluatedReceipts: number;
  evaluatedFeedback: number;
  evaluatedCancellations: number;
  nominated: DistillationCandidate | null;
}

function ensureDistillWork(db: Database, owner: string, now: number): Work {
  const workId = `distill:governance:${owner}`;
  const existing = getWork(db, workId);
  if (existing && existing.state === "active" && existing.contract) return existing;
  return createWork(
    db,
    {
      work_id: workId,
      title: "受监督规则摩擦蒸馏建议",
      source: "proactive_distill",
      source_id: workId,
      authority: "approved_proposal",
      origin: {
        source_kind: "distill",
        source_ids: [],
        verbatim_text: "Supervised distillation of repeated decision rejections and negative attention feedback.",
      },
      contract: {
        objective: "将重复拒绝或负向反馈模式提炼为待人工确认的结构化分诊/降级规则",
        acceptance: [{ id: "human", kind: "human", description: "责任人审阅并确认是否采纳建议规则" }],
        non_goals: ["未经人工确认自动改写系统提示词或静默启用屏蔽规则"],
        scope: { allowed_effects: ["propose_triage_rule"] },
        budget: {},
        stop_conditions: [{ id: "dismiss", kind: "judgment", description: "责任人忽略该规则提名" }],
        decision_owner: owner,
      },
    },
    now,
  );
}

/**
 * Mines `decision_receipts` (repeated human `deny`/`reject`) and `control_feedback` (`useful = 0`)
 * to nominate at most `<= 1` structured rule proposal per pass into `Inbox`.
 */
export function distillDecisionFriction(
  db: Database,
  options?: { owner?: string; windowMs?: number; minSamples?: number; now?: number; dryRun?: boolean },
): DistillResult {
  const now = options?.now ?? Date.now();
  const windowMs = options?.windowMs ?? 14 * 86_400_000;
  const minSamples = options?.minSamples ?? 2;
  const owner = options?.owner?.trim() || "operator";
  const since = now - windowMs;

  const tables = new Set(
    (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(r => r.name),
  );

  let evaluatedReceipts = 0;
  let evaluatedFeedback = 0;
  let evaluatedCancellations = 0;

  type CandidateDraft = Omit<DistillationCandidate, "attention">;
  const drafts: CandidateDraft[] = [];

  if (tables.has("decision_receipts") && tables.has("approval_targets")) {
    const receiptRows = db
      .query(
        `SELECT r.receipt_id, r.answer, r.actor, r.consumed_at, t.consumer_owner, t.effect, t.question
         FROM decision_receipts r
         JOIN approval_targets t ON t.consumer_owner = r.consumer_owner AND t.approval_id = r.approval_id AND t.target_version = r.target_version
         WHERE r.consumed_at >= ? AND r.actor <> 'decision-bot' AND r.answer IN ('deny', 'reject', 'abandon')`,
      )
      .all(since) as Array<{
      receipt_id: string;
      answer: string;
      actor: string;
      consumed_at: number;
      consumer_owner: string;
      effect: string;
      question: string;
    }>;
    evaluatedReceipts = receiptRows.length;

    const grouped = new Map<string, { count: number; effect: string; sampleQuestion: string }>();
    for (const row of receiptRows) {
      const normalizedPrefix = row.question.replace(/\s+/g, " ").trim().slice(0, 36);
      const key = `${row.consumer_owner}:${row.effect}:${normalizedPrefix}`;
      const cur = grouped.get(key) ?? { count: 0, effect: row.effect, sampleQuestion: normalizedPrefix };
      cur.count++;
      grouped.set(key, cur);
    }

    for (const [patternKey, stat] of grouped) {
      if (stat.count < minSamples) continue;
      const hash = createHash("sha256").update(`reject:${patternKey}`).digest("hex").slice(0, 16);
      const itemId = `distill:proposal:${hash}`;
      if (tables.has("control_attention") && getAttention(db, itemId)) continue;
      drafts.push({
        proposalId: hash,
        itemId,
        kind: "repeated_rejection",
        patternKey,
        sampleCount: stat.count,
        proposedEffect: "downgrade_inbox",
        summary: `近 ${Math.round(windowMs / 86_400_000)} 天内连续 ${stat.count} 次人工拒绝「${stat.sampleQuestion}」(${stat.effect})`,
      });
    }
  }

  if (tables.has("control_feedback") && tables.has("control_attention")) {
    const fbRows = db
      .query(
        `SELECT fb.item_id, fb.revision, fb.reason, ca.consumer_owner, ca.conclusion
         FROM control_feedback fb
         JOIN control_attention ca ON ca.item_id = fb.item_id
         WHERE fb.useful = 0 AND fb.created_at >= ?`,
      )
      .all(since) as Array<{
      item_id: string;
      revision: number;
      reason: string | null;
      consumer_owner: string | null;
      conclusion: string;
    }>;
    evaluatedFeedback = fbRows.length;

    const groupedFb = new Map<string, { count: number; conclusionPrefix: string }>();
    for (const row of fbRows) {
      const prefix = row.conclusion.replace(/\s+/g, " ").trim().slice(0, 32);
      const key = `${row.consumer_owner ?? "control"}:${prefix}`;
      const cur = groupedFb.get(key) ?? { count: 0, conclusionPrefix: prefix };
      cur.count++;
      groupedFb.set(key, cur);
    }

    for (const [patternKey, stat] of groupedFb) {
      if (stat.count < minSamples) continue;
      const hash = createHash("sha256").update(`feedback:${patternKey}`).digest("hex").slice(0, 16);
      const itemId = `distill:proposal:${hash}`;
      if (getAttention(db, itemId)) continue;
      drafts.push({
        proposalId: hash,
        itemId,
        kind: "negative_feedback",
        patternKey,
        sampleCount: stat.count,
        proposedEffect: "mute",
        summary: `「${stat.conclusionPrefix}」累计收到 ${stat.count} 次无用反馈`,
      });
    }
  }

  if (tables.has("proactive_tasks")) {
    const sinceIso = new Date(since).toISOString();
    const cancelledRows = db
      .query(
        `SELECT id, title, category, error, updated_at
         FROM proactive_tasks
         WHERE status = 'cancelled' AND updated_at >= ?`,
      )
      .all(sinceIso) as Array<{
      id: string;
      title: string;
      category: string;
      error: string | null;
      updated_at: string;
    }>;
    evaluatedCancellations = cancelledRows.length;

    const groupedCancelled = new Map<string, { count: number; category: string; sampleTitle: string }>();
    for (const row of cancelledRows) {
      const normalizedTitle = row.title.replace(/\s+/g, " ").trim().slice(0, 32);
      const category = (row.category || "general").trim();
      const key = `${category}:${normalizedTitle}`;
      const cur = groupedCancelled.get(key) ?? { count: 0, category, sampleTitle: normalizedTitle };
      cur.count++;
      groupedCancelled.set(key, cur);
    }

    for (const [patternKey, stat] of groupedCancelled) {
      if (stat.count < minSamples) continue;
      const hash = createHash("sha256").update(`cancel:${patternKey}`).digest("hex").slice(0, 16);
      const itemId = `distill:proposal:${hash}`;
      if (tables.has("control_attention") && getAttention(db, itemId)) continue;
      drafts.push({
        proposalId: hash,
        itemId,
        kind: "repeated_cancellation",
        patternKey,
        sampleCount: stat.count,
        proposedEffect: "downgrade_inbox",
        summary: `近 ${Math.round(windowMs / 86_400_000)} 天内连续 ${stat.count} 次取消同类任务「${stat.sampleTitle}」(${stat.category})`,
      });
    }
  }

  drafts.sort((a, b) => b.sampleCount - a.sampleCount || a.proposalId.localeCompare(b.proposalId));
  const best = drafts[0] ?? null;
  if (!best) {
    return { evaluatedReceipts, evaluatedFeedback, evaluatedCancellations, nominated: null };
  }
  if (options?.dryRun) {
    return { evaluatedReceipts, evaluatedFeedback, evaluatedCancellations, nominated: best };
  }

  const attention = immediateTx(db, () => {
    const work = ensureDistillWork(db, owner, now);
    return upsertAttention(
      db,
      {
        item_id: best.itemId,
        work_id: work.work_id,
        state: "open",
        effect_state: "not_started",
        urgency: "inbox",
        conclusion: `[规则蒸馏建议] ${best.summary}`,
        trigger: `模式键 ${best.patternKey} 满足摩擦阈值 (n=${best.sampleCount})`,
        impact: "不处理将维持现状；确认采纳后可将该模式写入 signal_triage_rules 降噪，随时可一键撤销。",
        recommendation: "approve_rule",
        options: ["approve_rule", "dismiss"],
        owner,
        expires_at: null,
        source_link: "/inbox",
        approval_id: null,
        consumer_owner: "proactive",
        contract_revision: work.revision,
        decision_mode: "human_only",
        evidence: {
          kind: "distill_proposal",
          proposal_id: best.proposalId,
          friction_kind: best.kind,
          pattern_key: best.patternKey,
          sample_count: best.sampleCount,
          proposed_effect: best.proposedEffect,
        },
      },
      now,
    );
  });

  return {
    evaluatedReceipts,
    evaluatedFeedback,
    evaluatedCancellations,
    nominated: { ...best, attention },
  };
}

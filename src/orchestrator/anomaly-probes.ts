import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { enqueueControlEvent, getAttention, getTask, getWork, upsertAttention, type Task } from "../control/store";
import type { AttentionItem } from "../control/types";
import { getTarget, registerTarget } from "../decision-bot/mailbox";
import { normalizeFingerprint, THRESHOLD_VERSION, type AnomalyResult, type AnomalyThresholds, type SignalSample } from "./anomaly";
import { getAnomalyBudget, getSignalSamples } from "./anomaly-store";
import { repairAttentionTargetBinding } from "./approval-binding";
import { taskOrigin } from "./runner";

const CARD_TTL_MS = 24 * 60 * 60 * 1000;

export type WeakProbeState = {
  windowAt: number;
  repeatTool: number;
  errorFp: number;
  noGrowth: number;
  projected: boolean;
};

export type CardIntentRow = {
  item_id: string;
  task_id: string;
  work_id: string | null;
  signal_kind: string;
  fingerprint: string | null;
  stop_state: string;
  evidence: string;
  threshold_version: string;
  created_at: number;
  repaired_at: number | null;
  control_event_id: string | null;
};

export function repairAnomalyIntents(db: Database, answers: Database, now: number = Date.now()): number {
  let repaired = 0;
  const rows = db.query("SELECT * FROM anomaly_card_intents WHERE repaired_at IS NULL").all() as CardIntentRow[];
  const legacy = answers.query("SELECT item_id FROM control_attention WHERE consumer_owner='orchestrator' AND item_id LIKE 'anomaly:%' AND state='open' AND effect_state='not_started' AND json_type(evidence,'$.target_version') IS NULL").all() as { item_id: string }[];
  const source = db.query("SELECT * FROM anomaly_card_intents WHERE item_id=? AND repaired_at IS NOT NULL");
  for (const item of legacy) {
    const row = source.get(item.item_id) as CardIntentRow | null;
    if (row) rows.push(row);
  }
  for (const row of rows) {
    const existing = getAttention(answers, row.item_id);
    if (row.repaired_at !== null && (!existing || existing.evidence.target_version !== undefined || existing.state !== "open" || existing.effect_state !== "not_started")) continue;
    let evidence: Record<string, unknown>;
    try {
      evidence = JSON.parse(row.evidence) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!row.work_id) continue;
    const work = getWork(answers, row.work_id);
    if (!work || work.state !== "active") continue;
    const task = getTask(db, row.task_id);
    const owner = work.contract?.decision_owner ?? "operator";
    const conclusion = typeof evidence.conclusion === "string" ? evidence.conclusion : `异常信号触发：${row.signal_kind}`;
    const options = Array.isArray(evidence.options) ? (evidence.options as string[]) : ["stop"];
    const urgency = row.stop_state === "stop_unconfirmed" ? "now" : "inbox";
    const intent = {
      consumerOwner: "orchestrator" as const,
      approvalId: row.item_id,
      question: conclusion,
      options,
      effect: "anomaly_decision",
      scope: { task_id: row.task_id, work_id: row.work_id, signal_kind: row.signal_kind },
      evidence,
      expiresAt: row.repaired_at !== null ? existing!.expires_at ?? 0 : now + CARD_TTL_MS,
      decisionMode: "human_only" as const,
      workId: row.work_id,
      contractRevision: work.revision,
      attemptId: task?.attempt_id ?? undefined,
    };
    if (row.repaired_at !== null) {
      const eventId = answers.transaction(() => repairAttentionTargetBinding(answers, getAttention(answers, row.item_id), intent, "conclusion", now)).immediate();
      if (eventId) {
        db.run("UPDATE anomaly_card_intents SET control_event_id=? WHERE item_id=?", [eventId, row.item_id]);
        repaired++;
      }
      continue;
    }
    let item: AttentionItem;
    let eventId: string | undefined;
    answers.transaction(() => {
      const existing = getAttention(answers, row.item_id);
      const current = getTarget(answers, "orchestrator", row.item_id);
      if ((current && current.state !== "active") || (existing && (existing.state !== "open" || existing.effect_state !== "not_started"))) return;
      const target = registerTarget(answers, intent);
      item = upsertAttention(
        answers,
        {
          item_id: row.item_id,
          work_id: row.work_id!,
          state: "open",
          effect_state: "not_started",
          urgency,
          conclusion,
          trigger: `异常信号触发：${row.signal_kind}`,
          impact: `继续运行预计持续消耗预算，现场可能继续偏离验收。stop_state=${row.stop_state}`,
          recommendation: options.includes("clean_restart") ? "clean_restart" : options[0] ?? "stop",
          options,
          owner,
          expires_at: intent.expiresAt,
          source_link: `cmux://work/${row.work_id}/task/${row.task_id}`,
          approval_id: row.item_id,
          consumer_owner: "orchestrator",
          contract_revision: work.revision,
          decision_mode: "human_only",
          evidence: { ...evidence, target_version: target.targetVersion },
          ...(existing ? { expected_revision: existing.revision } : {}),
        },
        now,
      );
      eventId = enqueueControlEvent(
        answers,
        { entity_id: item.item_id, entity_version: item.revision, kind: "attention.opened", work_id: row.work_id!, item_id: item.item_id, payload: { attention: item } },
        now,
      );
    }).immediate();
    if (!eventId) continue;
    db.run("UPDATE anomaly_card_intents SET repaired_at=?, control_event_id=? WHERE item_id=?", [now, eventId!, row.item_id]);
    repaired++;
  }
  return repaired;
}

export function probeRepeatedToolOp(ledgerPath: string, task: Task): boolean {
  if (!task.attempt_id) return false;
  let db: Database | null = null;
  try {
    db = new Database(ledgerPath, { readonly: true });
    const origin = taskOrigin(task.task_id, task.attempt_id);
    const session = db.query("SELECT stable_id FROM sessions WHERE origin=? ORDER BY created_at DESC LIMIT 1").get(origin) as { stable_id: string } | undefined;
    if (!session) return false;
    const rows = db
      .query("SELECT detail FROM journal_all WHERE stable_id=? AND kind='tool_activity' ORDER BY ingest_seq DESC LIMIT 20")
      .all(session.stable_id) as { detail: string | null }[];
    if (rows.length < 3) return false;
    const tools: string[] = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      try {
        const d = JSON.parse(rows[i].detail ?? "{}") as { tool?: string; tool_name?: string; change?: boolean };
        if (d.change === true) { tools.push("__change__"); continue; }
        const tool = d.tool ?? d.tool_name;
        if (tool) tools.push(String(tool));
      } catch {}
    }
    let run = 1;
    for (let i = tools.length - 1; i > 0; i--) {
      if (tools[i] === tools[i - 1] && tools[i] !== "__change__") run++;
      else break;
    }
    return run >= 3;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export function probeRepeatedErrorFpOp(artifactsDir: string, task: Task): boolean {
  const dir = join(artifactsDir, task.task_id);
  let names: string[];
  try {
    names = readdirSync(dir).filter((f) => /^runner-.*\.log$/.test(f));
  } catch {
    return false;
  }
  if (names.length === 0) return false;
  let latest: string | null = null;
  let latestMtime = -1;
  for (const n of names) {
    try {
      const st = statSync(join(dir, n));
      if (st.mtimeMs > latestMtime) { latestMtime = st.mtimeMs; latest = n; }
    } catch {}
  }
  if (!latest) return false;
  let text: string;
  try { text = readFileSync(join(dir, latest), "utf8"); } catch { return false; }
  const counts = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (!/error|fail|exception|traceback/i.test(line)) continue;
    const fp = normalizeFingerprint(line);
    counts.set(fp, (counts.get(fp) ?? 0) + 1);
  }
  for (const n of counts.values()) if (n >= 3) return true;
  return false;
}

export function probeNoGrowthOp(samples: SignalSample[]): boolean {
  if (samples.length < 3) return false;
  const last = samples.slice(-3);
  const ccGrew = last[2].commit_count > last[0].commit_count;
  const d0 = last[0].diff_added + last[0].diff_deleted;
  const d2 = last[2].diff_added + last[2].diff_deleted;
  return !ccGrew && d2 <= d0;
}

export function detectWeakSignalsOp(
  weakProbes: Map<string, WeakProbeState>,
  thresholds: AnomalyThresholds,
  ledgerPath: string,
  artifactsDir: string,
  task: Task,
  samples: SignalSample[],
  now: number,
): string | null {
  const latestWindowAt = samples.length ? samples[samples.length - 1].window_at : now;
  const state = weakProbes.get(task.task_id) ?? { windowAt: -1, repeatTool: 0, errorFp: 0, noGrowth: 0, projected: false };
  if (state.windowAt === latestWindowAt) return state.projected ? null : null;
  state.windowAt = latestWindowAt;

  let repeatTool = false;
  try { repeatTool = probeRepeatedToolOp(ledgerPath, task); } catch { repeatTool = false; }
  let errorFp = false;
  try { errorFp = probeRepeatedErrorFpOp(artifactsDir, task); } catch { errorFp = false; }
  let noGrowth = false;
  try { noGrowth = probeNoGrowthOp(samples); } catch { noGrowth = false; }

  state.repeatTool = repeatTool ? state.repeatTool + 1 : 0;
  state.errorFp = errorFp ? state.errorFp + 1 : 0;
  state.noGrowth = noGrowth ? state.noGrowth + 1 : 0;

  const threshold = thresholds.invariant_flat_windows;
  const fired: string | null =
    state.repeatTool >= threshold ? "repeated_tool"
    : state.errorFp >= threshold ? "repeated_error_fp"
    : state.noGrowth >= threshold ? "no_growth"
    : null;

  if (fired) {
    state.projected = true;
  } else if (!repeatTool && !errorFp && !noGrowth) {
    state.projected = false;
  }
  weakProbes.set(task.task_id, state);
  return fired;
}

export function computeChurnTotalOp(db: Database, workId: string | null | undefined): number {
  if (!workId) return 0;
  const rows = getSignalSamples(db, workId, 100);
  return rows.reduce((acc, s) => acc + s.diff_added + s.diff_deleted, 0);
}

export function buildAnomalyEvidenceOp(db: Database, task: Task, result: AnomalyResult, stopState: string, churnTotal: number): Record<string, unknown> {
  const kind = result.kind ?? "weak";
  let conclusion: string;
  if (kind === "fix_loop_exhausted") {
    conclusion = `同一检查连续 ${result.snapshot?.fix_rounds_same_fingerprint ?? 0} 轮未通过，改动未带来新进展`;
  } else if (kind === "divergence_detected") {
    conclusion = `近 ${result.snapshot?.sampled_windows ?? 0} 窗改动量上升至常态 ${(result.snapshot?.churn_rate ?? 0).toFixed(1)} 倍，无检查项转为通过`;
  } else {
    conclusion = "无机器可验结论，依据为行为重复";
  }
  const options = result.confidence === "machine"
    ? ["clean_restart", "continue_with_budget", "narrow_or_redirect", "stop"]
    : ["stop"];
  const budgetNow = task.work_id ? getAnomalyBudget(db, task.work_id) : null;
  const budgetConsumed = {
    fix_rounds: result.snapshot?.fix_rounds_same_fingerprint ?? budgetNow?.fix_rounds_consumed ?? 0,
    churn_total: churnTotal,
    duration_ms: result.snapshot ? Math.max(0, result.snapshot.triggered_at - result.snapshot.first_seen_at) : 0,
    trigger_count: budgetNow?.trigger_count ?? 0,
  };
  return {
    signal_kind: result.kind,
    signal_confidence: result.confidence,
    fingerprint: result.fingerprint,
    signal_snapshot: result.snapshot,
    budget_consumed: budgetConsumed,
    blocked_invariant: result.blocked_invariant,
    task_id: task.task_id,
    attempt_id: task.attempt_id,
    stop_state: stopState,
    resume_state: "stopped",
    threshold_version: THRESHOLD_VERSION,
    conclusion,
    options,
  };
}

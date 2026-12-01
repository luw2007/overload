import { Database } from "bun:sqlite";
import {
  beginProgressCreate,
  gateOutcome,
  listDueProgress,
  markProgressCreated,
  markProgressCreateFailed,
  markProgressDegraded,
  markProgressPatched,
  markProgressRetry,
  openRuntimeDecision,
  projectProgress,
  type ProgressRow,
  type ProgressView,
} from "./progress";
import type { ChannelAdapter, ChannelAddress } from "./types";

const PROGRESS_TRANSITION_GAP_MS = 1000;
const PROGRESS_ACTIVITY_GAP_MS = 5000;
const PROGRESS_PATCH_CAP = 60;
const PROGRESS_BUDGET_PER_SECOND = 2;
const PROGRESS_MAX_ATTEMPTS = 4;
const PROGRESS_LEASE_MS = 30000;
const ACTIVE_TURN_STATES = "'queued','submitting','running','blocked','cancelling'";
const NEXT_STEP: Record<string, string> = {
  queued: "等待前序任务",
  running: "等待工具返回",
  waiting_decision: "请查看下方决策卡",
  completed: "请查看结果消息",
  failed: "请查看结果消息",
  cancelled: "请查看结果消息",
  unknown: "请查看结果消息",
};

export type ProgressFlushContext = {
  db: Database;
  channels: ChannelAdapter[];
  silentTurn?: (turnId: string) => boolean;
  clock: () => number;
  progressCalls: number[];
  progressLast: Map<string, { at: number; state: string }>;
  isStopping: () => boolean;
};

export function projectProgressViewsOp(db: Database, clock: () => number): void {
  const now = clock();
  const ids = db
    .query(
      `SELECT id turn_id FROM conversation_turns WHERE state IN (${ACTIVE_TURN_STATES})
       UNION SELECT turn_id FROM channel_progress WHERE degraded=0 AND view_state NOT IN ('completed','failed','cancelled','unknown')`,
    )
    .all() as { turn_id: string }[];
  for (const { turn_id } of ids) {
    projectProgress(db, turn_id, {
      now,
      openDecision: openRuntimeDecision(db, turn_id),
      gate: gateOutcome(db, turn_id, now),
    });
  }
}

function progressBudgetOpen(ctx: ProgressFlushContext, now: number): boolean {
  const filtered = ctx.progressCalls.filter((at) => at > now - 1000);
  ctx.progressCalls.length = 0;
  ctx.progressCalls.push(...filtered);
  return ctx.progressCalls.length < PROGRESS_BUDGET_PER_SECOND;
}

function lastProgressAt(ctx: ProgressFlushContext, row: ProgressRow): number {
  return Math.max(row.last_patch_at ?? 0, ctx.progressLast.get(row.turn_id)?.at ?? 0);
}

function progressThrottled(ctx: ProgressFlushContext, row: ProgressRow, view: ProgressView, now: number): boolean {
  if (view.terminal) return now - lastProgressAt(ctx, row) < PROGRESS_TRANSITION_GAP_MS;
  if (row.patch_count >= PROGRESS_PATCH_CAP) return true;
  if (view.state === "stale") return false;
  const changed = ctx.progressLast.get(row.turn_id)?.state !== view.state;
  return now - lastProgressAt(ctx, row) < (changed ? PROGRESS_TRANSITION_GAP_MS : PROGRESS_ACTIVITY_GAP_MS);
}

function progressMessage(db: Database, row: ProgressRow, view: ProgressView) {
  const conversation = db
    .query("SELECT address FROM conversations WHERE id=?")
    .get(row.conversation_id) as { address: string };
  const lines = view.summary.split("；").map((part) => "- " + part);
  const next = NEXT_STEP[view.state];
  if (next) lines.push("- 下一步：" + next);
  return {
    deliveryUuid: row.create_uuid,
    address: JSON.parse(conversation.address) as ChannelAddress,
    title: view.title,
    text: lines.join("\n"),
  };
}

async function createProgressCard(
  ctx: ProgressFlushContext,
  channel: ChannelAdapter,
  row: ProgressRow,
  view: ProgressView,
  now: number,
): Promise<void> {
  if (!beginProgressCreate(ctx.db, row.turn_id, now)) return;
  ctx.progressCalls.push(now);
  const version = row.desired_version;
  let receipt;
  try {
    receipt = await channel.createProgress!(progressMessage(ctx.db, row, view));
  } catch {
    receipt = { state: "unknown", reason: "create_exception" } as const;
  }
  const done = ctx.clock();
  if (receipt.state === "sent") {
    markProgressCreated(ctx.db, row.turn_id, receipt.messageId, version, done);
    ctx.progressLast.set(row.turn_id, { at: done, state: view.state });
    return;
  }
  if (receipt.state === "retryable" && row.attempts + 1 < PROGRESS_MAX_ATTEMPTS) {
    ctx.db.run(
      "UPDATE channel_progress SET create_state='none',next_at=?,reason=?,updated_at=? WHERE turn_id=? AND create_state='sending'",
      [done + (receipt.retryAfterMs ?? Math.min(60000, 1000 * 2 ** row.attempts)), receipt.reason, done, row.turn_id],
    );
    return;
  }
  markProgressCreateFailed(ctx.db, row.turn_id, receipt.state === "unknown" ? "unknown" : "failed", receipt.reason, done);
  markProgressDegraded(ctx.db, row.turn_id, receipt.reason, done);
}

async function patchProgressCard(
  ctx: ProgressFlushContext,
  channel: ChannelAdapter,
  row: ProgressRow,
  view: ProgressView,
  now: number,
): Promise<void> {
  const claimed = ctx.db.run(
    "UPDATE channel_progress SET next_at=? WHERE turn_id=? AND next_at=? AND create_state='sent' AND degraded=0 AND sent_version<desired_version",
    [now + PROGRESS_LEASE_MS, row.turn_id, row.next_at],
  ).changes;
  if (!claimed) return;
  ctx.progressCalls.push(now);
  const version = row.desired_version;
  let receipt;
  try {
    receipt = await channel.updateProgress!(row.message_id!, progressMessage(ctx.db, row, view));
  } catch {
    receipt = { state: "unknown", reason: "patch_exception" } as const;
  }
  const done = ctx.clock();
  if (receipt.state === "sent") {
    markProgressPatched(ctx.db, row.turn_id, version, done);
    ctx.progressLast.set(row.turn_id, { at: done, state: view.state });
    return;
  }
  if (receipt.state === "retryable" && row.attempts + 1 < PROGRESS_MAX_ATTEMPTS) {
    markProgressRetry(
      ctx.db,
      row.turn_id,
      row.attempts,
      done + (receipt.retryAfterMs ?? Math.min(60000, 1000 * 2 ** row.attempts)),
      receipt.reason,
      done,
    );
    return;
  }
  markProgressDegraded(ctx.db, row.turn_id, receipt.reason, done);
}

export async function flushProgressOp(ctx: ProgressFlushContext): Promise<void> {
  const rank = (view: ProgressView) => (view.terminal ? 0 : view.state === "stale" ? 1 : 2);
  const due = listDueProgress(ctx.db, ctx.clock(), ctx.silentTurn, 200)
    .filter((row) => row.desired_view_json)
    .map((row) => ({ row, view: JSON.parse(row.desired_view_json!) as ProgressView }))
    .sort((a, b) => rank(a.view) - rank(b.view));
  for (const { row, view } of due) {
    if (ctx.isStopping()) break;
    const now = ctx.clock();
    const channel = ctx.channels.find((c) => c.instanceId === row.channel_instance_id);
    if (row.create_state === "none" ? !channel?.createProgress : !channel?.updateProgress) continue;
    if (row.create_state === "sent" && progressThrottled(ctx, row, view, now)) continue;
    if (!progressBudgetOpen(ctx, now)) break;
    if (row.create_state === "none") await createProgressCard(ctx, channel!, row, view, now);
    else await patchProgressCard(ctx, channel!, row, view, now);
  }
}

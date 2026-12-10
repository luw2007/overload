import { Database } from "bun:sqlite";
import { CARDKIT_MAX_CONTENT_BYTES, OVERFLOW_NOTICE, splitCardChunks, utf8ByteLength } from "./feishu-cardkit";
import { replyAnchor } from "./feishu-helpers";
import type { FeishuTransportPort } from "./feishu-ports";
import { DEFAULT_PROGRESS_GATE_DELAY_MS, ProgressCardGate } from "./feishu-thread-tx";
import {
  allocateProgressCardSequence,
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
import { enqueueDelivery, recordOutboundMessage } from "./store";
import { stripPrivateLinesForOutbound } from "../proactive/privacy-strip";
import type { ChannelAdapter, ChannelAddress, ProgressMessage } from "./types";

const PROGRESS_TRANSITION_GAP_MS = 1000;
const PROGRESS_ACTIVITY_GAP_MS = 5000;
const PROGRESS_STREAM_GAP_MS = 500;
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
  scheduleFlush?: (delayMs: number) => void;
  onOverflowEnqueued?: () => void;
  webBaseUrl?: string;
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

function progressThrottleRemainingMs(
  ctx: ProgressFlushContext,
  row: ProgressRow,
  view: ProgressView,
  now: number,
  hasNewOutput = false,
): number {
  if (view.terminal) return Math.max(0, PROGRESS_TRANSITION_GAP_MS - (now - lastProgressAt(ctx, row)));
  if (hasNewOutput) {
    return Math.max(0, PROGRESS_STREAM_GAP_MS - (now - lastProgressAt(ctx, row)));
  }
  if (row.patch_count >= PROGRESS_PATCH_CAP) return Infinity;
  if (view.state === "stale") return 0;
  const changed = ctx.progressLast.get(row.turn_id)?.state !== view.state;
  return Math.max(0, (changed ? PROGRESS_TRANSITION_GAP_MS : PROGRESS_ACTIVITY_GAP_MS) - (now - lastProgressAt(ctx, row)));
}

function progressMessage(
  db: Database,
  row: ProgressRow,
  view: ProgressView,
  streamOnly = false,
  streamingProgress = false,
  webBaseUrl?: string,
): ProgressMessage {
  const conversation = db
    .query("SELECT address,work_id FROM conversations WHERE id=?")
    .get(row.conversation_id) as { address: string; work_id: string | null };
  const turn = streamingProgress
    ? (db.query("SELECT output FROM conversation_turns WHERE id=?").get(row.turn_id) as { output: string | null } | null)
    : null;
  const outputText = streamingProgress && turn?.output ? stripPrivateLinesForOutbound(turn.output) : (streamingProgress ? undefined : undefined);
  const lines = view.summary.split("；").map((part) => "- " + stripPrivateLinesForOutbound(part));
  const next = NEXT_STEP[view.state];
  if (next && !(streamingProgress && view.terminal && outputText)) lines.push("- 下一步：" + next);
  const reviewUrl =
    view.state === "stale" && webBaseUrl
      ? `${webBaseUrl.replace(/\/$/, "")}${conversation.work_id ? `/work/${conversation.work_id}` : "/pulse"}`
      : undefined;
  return {
    deliveryUuid: row.create_uuid,
    address: JSON.parse(conversation.address) as ChannelAddress,
    title: stripPrivateLinesForOutbound(view.title),
    text: lines.join("\n"),
    ...(reviewUrl ? { reviewUrl } : {}),
    ...(streamingProgress
      ? {
          state: view.state,
          ...(outputText !== undefined ? { outputText } : {}),
          terminal: view.terminal,
          ...(row.card_id ? { cardId: row.card_id } : {}),
          cardSequence: row.card_sequence,
          streamOnly,
          titleChanged: row.sent_title !== null && row.sent_title !== view.title,
        }
      : {}),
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
  const streaming = Boolean(channel.capabilities.streamingProgress);
  const msg = progressMessage(ctx.db, row, view, false, streaming, ctx.webBaseUrl);
  let receipt;
  try {
    receipt = await channel.createProgress!(msg);
  } catch {
    receipt = { state: "unknown", reason: "create_exception" } as const;
  }
  const done = ctx.clock();
  if (receipt.state === "sent") {
    markProgressCreated(ctx.db, row.turn_id, receipt.messageId, version, done, {
      cardId: receipt.cardId,
      cardSequence: receipt.cardSequence ?? 0,
      streamedOutputLen: streaming ? (msg.outputText ?? "").length : 0,
      sentTitle: view.title,
    });
    const conv = ctx.db.query("SELECT work_id FROM conversations WHERE id=?").get(row.conversation_id) as { work_id: string | null } | null;
    recordOutboundMessage(ctx.db, {
      messageId: receipt.messageId,
      chatId: msg.address.chatId,
      rootMessageId: replyAnchor(msg.address) ?? null,
      threadId: msg.address.threadId ?? null,
      conversationId: row.conversation_id,
      workId: conv?.work_id ?? null,
      cardKind: "progress",
      identityMode: "bot",
    });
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
  const streaming = Boolean(channel.capabilities.streamingProgress);
  const turn = ctx.db
    .query("SELECT output,source_message_id FROM conversation_turns WHERE id=?")
    .get(row.turn_id) as { output: string | null; source_message_id: string | null } | null;
  const outputLen = streaming ? (turn?.output ?? "").length : 0;
  const streamOnly = streaming && row.desired_version === row.sent_version && outputLen > row.streamed_output_len;
  const claimed = ctx.db.run(
    "UPDATE channel_progress SET next_at=? WHERE turn_id=? AND next_at=? AND create_state='sent' AND degraded=0 AND (sent_version<desired_version OR (1=? AND streamed_output_len<?))",
    [now + PROGRESS_LEASE_MS, row.turn_id, row.next_at, streaming ? 1 : 0, outputLen],
  ).changes;
  if (!claimed) return;
  ctx.progressCalls.push(now);
  const version = row.desired_version;
  const msg = progressMessage(ctx.db, row, view, streamOnly, streaming, ctx.webBaseUrl);
  if (streaming && row.card_id) {
    msg.allocateSequence = () => allocateProgressCardSequence(ctx.db, row.turn_id);
  }
  const fullOutput = turn?.output ?? "";
  let overflowParts: string[] = [];
  if (streaming && view.terminal && utf8ByteLength(fullOutput) > CARDKIT_MAX_CONTENT_BYTES) {
    const parts = splitCardChunks(fullOutput, CARDKIT_MAX_CONTENT_BYTES - utf8ByteLength(OVERFLOW_NOTICE));
    if (parts.length > 1) {
      msg.outputText = `${parts[0]}${OVERFLOW_NOTICE}`;
      overflowParts = parts.slice(1);
    }
  }
  let receipt;
  try {
    receipt = await channel.updateProgress!(row.message_id!, msg);
  } catch {
    receipt = { state: "unknown", reason: "patch_exception" } as const;
  }
  const done = ctx.clock();
  if (receipt.state === "sent") {
    markProgressPatched(ctx.db, row.turn_id, version, done, {
      cardSequence: receipt.cardSequence,
      streamedOutputLen: streaming ? fullOutput.length : 0,
      sentTitle: view.title,
      streamOnly,
    });
    if (overflowParts.length > 0) {
      const overflowReplyTo = replyAnchor(msg.address) ?? turn?.source_message_id ?? undefined;
      for (const [index, part] of overflowParts.entries()) {
        enqueueDelivery(
          ctx.db,
          row.conversation_id,
          `overflow:${row.turn_id}:${index + 1}`,
          msg.address,
          part,
          { replyTo: overflowReplyTo, importance: "important", terminal: true },
        );
      }
      ctx.onOverflowEnqueued?.();
    }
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
  if (view.terminal && channel.capabilities.streamingProgress) {
    enqueueDelivery(
      ctx.db,
      row.conversation_id,
      "result:" + row.turn_id + ":" + view.state,
      msg.address,
      turn?.output ?? view.summary,
      {
        replyTo: turn?.source_message_id ?? undefined,
        importance: "important",
        terminal: true,
      },
    );
  }
}

const progressGatesByDb = new WeakMap<Database, Map<string, ProgressCardGate>>();

const NOOP_GATE_TRANSPORT: FeishuTransportPort = {
  async sendCard() {
    throw new Error("progress_gate_transport_unused");
  },
  async replyCard() {
    throw new Error("progress_gate_transport_unused");
  },
  async patchCard() {
    throw new Error("progress_gate_transport_unused");
  },
  async recallMessage() {
    throw new Error("progress_gate_transport_unused");
  },
  async getChatInfo() {
    return null;
  },
};

function getOrCreateProgressGate(
  db: Database,
  row: ProgressRow,
  view: ProgressView,
  clock: () => number,
): ProgressCardGate {
  let map = progressGatesByDb.get(db);
  if (!map) {
    map = new Map<string, ProgressCardGate>();
    progressGatesByDb.set(db, map);
  }
  const existing = map.get(row.turn_id);
  if (existing) return existing;
  const turn = db
    .query("SELECT created_at, started_at FROM conversation_turns WHERE id=?")
    .get(row.turn_id) as { created_at: number; started_at: number | null } | null;
  const startedAtMs = turn?.started_at ?? turn?.created_at ?? row.created_at;
  const gate = new ProgressCardGate({
    transport: NOOP_GATE_TRANSPORT,
    target: { kind: "chat", chatId: row.conversation_id },
    cardId: `progress:${row.turn_id}`,
    title: view.title,
    delayMs: DEFAULT_PROGRESS_GATE_DELAY_MS,
    startedAtMs,
    now: clock,
  });
  map.set(row.turn_id, gate);
  return gate;
}

export async function flushProgressOp(ctx: ProgressFlushContext): Promise<void> {
  const rank = (view: ProgressView) => (view.terminal ? 0 : view.state === "stale" ? 1 : 2);
  const due = listDueProgress(ctx.db, ctx.clock(), ctx.silentTurn, 200)
    .filter((row) => row.desired_view_json)
    .map((row) => ({ row, view: JSON.parse(row.desired_view_json!) as ProgressView }))
    .sort((a, b) => rank(a.view) - rank(b.view));
  let minRetryDelayMs = Infinity;
  for (const { row, view } of due) {
    if (ctx.isStopping()) break;
    const now = ctx.clock();
    const channel = ctx.channels.find((c) => c.instanceId === row.channel_instance_id);
    if (!channel || (row.create_state === "none" ? !channel.createProgress : !channel.updateProgress)) continue;
    const outRow = channel.capabilities.streamingProgress
      ? (ctx.db
          .query("SELECT LENGTH(COALESCE(output,'')) len FROM conversation_turns WHERE id=?")
          .get(row.turn_id) as { len: number } | null)
      : null;
    const hasNewOutput = Boolean(channel.capabilities.streamingProgress) && (outRow?.len ?? 0) > row.streamed_output_len;
    if (row.create_state === "none" && !hasNewOutput) {
      // INV-04: Enforce ProgressCardGate 10s delay; short turns (<10s) emit zero progress cards.
      const gate = getOrCreateProgressGate(ctx.db, row, view, ctx.clock);
      if (view.terminal) {
        await gate.finish({
          phase: view.state === "failed" ? "failed" : view.state === "cancelled" ? "cancelled" : "completed",
          currentStep: view.summary,
          nowMs: now,
        });
        progressGatesByDb.get(ctx.db)?.delete(row.turn_id);
        continue;
      }
      const elapsed = gate.elapsedMs(now);
      if (elapsed < DEFAULT_PROGRESS_GATE_DELAY_MS) {
        const suppressed = await gate.update({ phase: "running", currentStep: view.summary, nowMs: now });
        if (suppressed.action === "suppressed") {
          minRetryDelayMs = Math.min(minRetryDelayMs, Math.max(10, DEFAULT_PROGRESS_GATE_DELAY_MS - elapsed));
          continue;
        }
      }
    }
    if (row.create_state === "sent") {
      const remaining = progressThrottleRemainingMs(ctx, row, view, now, hasNewOutput);
      if (remaining > 0) {
        if (Number.isFinite(remaining)) minRetryDelayMs = Math.min(minRetryDelayMs, remaining);
        continue;
      }
    }
    if (!progressBudgetOpen(ctx, now)) break;
    if (row.create_state === "none") await createProgressCard(ctx, channel!, row, view, now);
    else await patchProgressCard(ctx, channel!, row, view, now);
    if (view.terminal) {
      progressGatesByDb.get(ctx.db)?.delete(row.turn_id);
    }
  }
  if (Number.isFinite(minRetryDelayMs) && !ctx.isStopping()) {
    ctx.scheduleFlush?.(Math.max(10, minRetryDelayMs));
  }
}

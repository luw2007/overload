/**
 * Layer 2A Core: M0/M1 Atomic Topic Thread Transaction & INV-04 Progress Card Gate.
 * Reuses Layer 1 cards-v2, feishu-router, and personal-agent/topics via FeishuTransportPort.
 */

import type { Database } from "bun:sqlite";
import {
  buildProgressCardV2,
  buildSpawnRootCardM0,
  buildThreadContractCardM1,
  type FeishuCardV2,
  type ProgressGateOutcome,
  type ProgressPhase,
  type SpawnRootStatus,
} from "./cards-v2";
import { isFeishuMessageAnchorId, isFeishuThreadId } from "./feishu-router";
import {
  assertFeishuReplyAnchorId,
  replyCardWithAnchorGuard,
  type FeishuReceiveIdType,
  type FeishuSendResult,
  type FeishuTransportPort,
} from "./feishu-ports";
import { attachTopicFeishuThread, type TopicRecord } from "../personal-agent/topics";

export { assertFeishuReplyAnchorId, replyCardWithAnchorGuard };
export const DEFAULT_PROGRESS_GATE_DELAY_MS = 10_000;

// --- M0 / M1 Two-Phase Atomic Topic Thread Spawn Transaction ---

export type SpawnRollbackMode = "patch_failed" | "recall";
export type SpawnTxFailureStage = "m0_send" | "m0_validate" | "m1_reply" | "db_bind";
export type SpawnRollbackAction = "none" | "patched_failed" | "recalled" | "recalled_fallback" | "failed";

export interface SpawnTopicThreadTxInput {
  readonly db: Database;
  readonly transport: FeishuTransportPort;
  readonly chatId: string;
  readonly receiveIdType?: FeishuReceiveIdType | undefined;
  readonly topicId: string;
  readonly workId?: string | undefined;
  readonly title: string;
  readonly workspaceSummary: string;
  readonly workspacePath: string;
  readonly branchName?: string | undefined;
  readonly guardrails: ReadonlyArray<string>;
  readonly humanOnlyEffects?: ReadonlyArray<string> | undefined;
  readonly allowedCommandsHint?: string | undefined;
  readonly initialProgressLine?: string | undefined;
  readonly activeProgressLine?: string | undefined;
  readonly fallbackWebUrl?: string | undefined;
  readonly buildThreadUrl?: ((threadId: string, m0MessageId: string) => string | undefined) | undefined;
  readonly rollbackMode?: SpawnRollbackMode | undefined;
  readonly activateM0OnSuccess?: boolean | undefined;
  readonly nowIso?: string | undefined;
}

export type SpawnTopicThreadTxResult =
  | {
      readonly ok: true;
      readonly topicId: string;
      readonly m0MessageId: string;
      readonly m1MessageId: string;
      readonly threadId: string;
      readonly topic: TopicRecord;
      readonly m0Activated: boolean;
    }
  | {
      readonly ok: false;
      readonly stage: SpawnTxFailureStage;
      readonly rolledBack: boolean;
      readonly rollbackAction: SpawnRollbackAction;
      readonly error: string;
      readonly m0MessageId?: string | undefined;
      readonly m1MessageId?: string | undefined;
      readonly rollbackError?: string | undefined;
    };

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const makeM0Card = (
  i: SpawnTopicThreadTxInput,
  status: SpawnRootStatus,
  progressLine: string,
  mutSeq: number,
  threadUrl?: string,
): FeishuCardV2 =>
  buildSpawnRootCardM0({
    cardId: `m0:${i.topicId}`,
    topicId: i.topicId,
    title: i.title,
    status,
    workspaceSummary: i.workspaceSummary,
    progressLine,
    threadUrl,
    fallbackWebUrl: i.fallbackWebUrl,
    mutSeq,
  });

async function rollbackM0(
  input: SpawnTopicThreadTxInput,
  m0MessageId: string,
  stage: SpawnTxFailureStage,
  reason: string,
): Promise<{ rolledBack: boolean; rollbackAction: SpawnRollbackAction; rollbackError?: string }> {
  if ((input.rollbackMode ?? "patch_failed") === "recall") {
    try {
      await input.transport.recallMessage(m0MessageId);
      return { rolledBack: true, rollbackAction: "recalled" };
    } catch (err) {
      return { rolledBack: false, rollbackAction: "failed", rollbackError: errMsg(err) };
    }
  }
  try {
    await input.transport.patchCard({
      messageId: m0MessageId,
      card: makeM0Card(input, "failed", `开线失败（${stage}）：${reason}`, 1),
    });
    return { rolledBack: true, rollbackAction: "patched_failed" };
  } catch (patchErr) {
    try {
      await input.transport.recallMessage(m0MessageId);
      return { rolledBack: true, rollbackAction: "recalled_fallback", rollbackError: errMsg(patchErr) };
    } catch (recallErr) {
      return {
        rolledBack: false,
        rollbackAction: "failed",
        rollbackError: `patch failed: ${errMsg(patchErr)}; recall failed: ${errMsg(recallErr)}`,
      };
    }
  }
}

export async function spawnTopicThreadTx(input: SpawnTopicThreadTxInput): Promise<SpawnTopicThreadTxResult> {
  // Stage 1 (M0): Send root card in `spawning` status
  let m0Result: FeishuSendResult;
  try {
    m0Result = await input.transport.sendCard({
      chatId: input.chatId,
      receiveIdType: input.receiveIdType,
      card: makeM0Card(input, "spawning", input.initialProgressLine ?? "正在初始化专属话题与工作区契约…", 0),
    });
  } catch (err) {
    return { ok: false, stage: "m0_send", rolledBack: false, rollbackAction: "none", error: errMsg(err) };
  }

  const m0MessageId = typeof m0Result?.messageId === "string" ? m0Result.messageId.trim() : "";
  if (!isFeishuMessageAnchorId(m0MessageId)) {
    return {
      ok: false,
      stage: "m0_validate",
      rolledBack: false,
      rollbackAction: "none",
      error: `Invalid M0 messageId "${m0MessageId || "<empty>"}": must start with "om_" and never "omt_"`,
    };
  }

  // Stage 2 (M1): Reply in thread with workspace contract card
  let m1MessageId = "";
  let threadId = "";
  try {
    const m1Res = await replyCardWithAnchorGuard(input.transport, {
      replyToMessageId: m0MessageId,
      replyInThread: true,
      chatId: input.chatId,
      card: buildThreadContractCardM1({
        cardId: `m1:${input.topicId}`,
        topicId: input.topicId,
        workId: input.workId,
        title: input.title,
        workspacePath: input.workspacePath,
        branchName: input.branchName,
        guardrails: input.guardrails,
        humanOnlyEffects: input.humanOnlyEffects,
        allowedCommandsHint: input.allowedCommandsHint,
        fallbackWebUrl: input.fallbackWebUrl,
        mutSeq: 0,
      }),
    });
    m1MessageId = typeof m1Res?.messageId === "string" ? m1Res.messageId.trim() : "";
    threadId = typeof m1Res?.threadId === "string" ? m1Res.threadId.trim() : "";
    if (!isFeishuMessageAnchorId(m1MessageId)) throw new Error(`Invalid M1 messageId "${m1MessageId || "<empty>"}": expected "om_*"`);
    if (!isFeishuThreadId(threadId)) throw new Error(`Invalid M1 threadId "${threadId || "<empty>"}": expected "omt_*"`);
  } catch (err) {
    const error = errMsg(err);
    return { ok: false, stage: "m1_reply", error, m0MessageId, ...(await rollbackM0(input, m0MessageId, "m1_reply", error)) };
  }

  // Stage 3 (DB Bind): Persist `feishu_root_om_id` and `feishu_omt_id` atomically
  let topic: TopicRecord | null = null;
  try {
    topic = attachTopicFeishuThread(input.db, {
      topicId: input.topicId,
      feishuRootOmId: m0MessageId,
      feishuOmtId: threadId,
      nowIso: input.nowIso,
    });
    if (!topic) throw new Error(`Topic "${input.topicId}" not found for Feishu thread binding`);
  } catch (err) {
    const error = errMsg(err);
    return { ok: false, stage: "db_bind", error, m0MessageId, m1MessageId, ...(await rollbackM0(input, m0MessageId, "db_bind", error)) };
  }

  // Best-effort M0 transition: `spawning` -> `active`
  let m0Activated = false;
  if (input.activateM0OnSuccess !== false) {
    try {
      await input.transport.patchCard({
        messageId: m0MessageId,
        card: makeM0Card(input, "active", input.activeProgressLine ?? "专属话题已就绪，请进入话题查看工作区契约与实时进展", 1, input.buildThreadUrl?.(threadId, m0MessageId)),
      });
      m0Activated = true;
    } catch {
      m0Activated = false;
    }
  }

  return { ok: true, topicId: input.topicId, m0MessageId, m1MessageId, threadId, topic, m0Activated };
}

// --- INV-04 Short-Turn Zero Progress Card Gate ---

export type ProgressCardTarget =
  | { readonly kind: "chat"; readonly chatId: string; readonly receiveIdType?: FeishuReceiveIdType | undefined }
  | { readonly kind: "reply"; readonly replyToMessageId: string; readonly replyInThread?: boolean | undefined; readonly chatId?: string | undefined };

export interface ProgressCardGateOptions {
  readonly transport: FeishuTransportPort;
  readonly target: ProgressCardTarget;
  readonly cardId: string;
  readonly title: string;
  readonly topicId?: string | undefined;
  readonly workId?: string | undefined;
  readonly fallbackWebUrl?: string | undefined;
  readonly delayMs?: number | undefined;
  readonly startedAtMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export interface ProgressCardStepInput {
  readonly phase?: ProgressPhase | undefined;
  readonly currentStep: string;
  readonly readFiles?: ReadonlyArray<string> | undefined;
  readonly gateOutcome?: ProgressGateOutcome | undefined;
  readonly nowMs?: number | undefined;
}

export interface ProgressCardFinishInput extends Omit<ProgressCardStepInput, "phase"> {
  readonly phase: "completed" | "failed" | "cancelled";
}

export interface ProgressCardGateResult {
  readonly action: "suppressed" | "created" | "patched" | "ignored";
  readonly elapsedMs: number;
  readonly createdCount: number;
  readonly patchCount: number;
  readonly messageId?: string | undefined;
  readonly card?: FeishuCardV2 | undefined;
}

const isCarmineTerminal = (phase: ProgressPhase, gateOutcome?: ProgressGateOutcome): boolean =>
  gateOutcome === "denied" || gateOutcome === "cancelled" || gateOutcome === "expired" || phase === "cancelled";

/** Pure state machine guarding INV-04: <10s creates 0 cards; >=10s creates 1 card then patches in place. */
export class ProgressCardGate {
  private readonly delayMs: number;
  private readonly startedAtMs: number;
  private readonly now: () => number;
  private messageId: string | undefined;
  private createdCount = 0;
  private patchCount = 0;
  private mutSeq = 0;
  private finished = false;
  private lastCard: FeishuCardV2 | undefined;

  constructor(private readonly opts: ProgressCardGateOptions) {
    this.delayMs = typeof opts.delayMs === "number" && opts.delayMs >= 0 ? opts.delayMs : DEFAULT_PROGRESS_GATE_DELAY_MS;
    this.now = opts.now ?? (() => Date.now());
    this.startedAtMs = opts.startedAtMs ?? this.now();
  }

  elapsedMs(nowMs?: number): number {
    return Math.max(0, (nowMs ?? this.now()) - this.startedAtMs);
  }

  getState() {
    return {
      messageId: this.messageId, createdCount: this.createdCount, patchCount: this.patchCount,
      finished: this.finished, delayMs: this.delayMs, startedAtMs: this.startedAtMs, lastCard: this.lastCard,
    } as const;
  }

  async update(input: ProgressCardStepInput): Promise<ProgressCardGateResult> {
    const elapsed = this.elapsedMs(input.nowMs);
    if (this.finished) return this.snap("ignored", elapsed);
    if (!this.messageId && elapsed < this.delayMs) return this.snap("suppressed", elapsed);
    return this.emit(input.phase ?? "running", input.currentStep, elapsed, input.readFiles, input.gateOutcome);
  }

  async finish(input: ProgressCardFinishInput): Promise<ProgressCardGateResult> {
    const elapsed = this.elapsedMs(input.nowMs);
    if (this.finished) return this.snap("ignored", elapsed);
    this.finished = true;
    if (!this.messageId && elapsed < this.delayMs) return this.snap("suppressed", elapsed);
    return this.emit(input.phase, input.currentStep, elapsed, input.readFiles, input.gateOutcome);
  }

  private async emit(
    phase: ProgressPhase,
    currentStep: string,
    elapsed: number,
    readFiles?: ReadonlyArray<string>,
    gateOutcome?: ProgressGateOutcome,
  ): Promise<ProgressCardGateResult> {
    let card = buildProgressCardV2({
      cardId: this.opts.cardId, title: this.opts.title, phase, currentStep, elapsedMs: elapsed,
      readFiles, gateOutcome, topicId: this.opts.topicId, workId: this.opts.workId,
      fallbackWebUrl: this.opts.fallbackWebUrl, mutSeq: this.mutSeq++,
    });
    if (isCarmineTerminal(phase, gateOutcome) && card.header.template !== "carmine") {
      card = { ...card, header: { ...card.header, template: "carmine" } };
    }
    if (!this.messageId) {
      const sent = this.opts.target.kind === "reply"
        ? await replyCardWithAnchorGuard(this.opts.transport, {
            replyToMessageId: this.opts.target.replyToMessageId,
            replyInThread: this.opts.target.replyInThread,
            chatId: this.opts.target.chatId,
            card,
          })
        : await this.opts.transport.sendCard({ chatId: this.opts.target.chatId, receiveIdType: this.opts.target.receiveIdType, card });
      this.messageId = assertFeishuReplyAnchorId(sent.messageId, "progressCard.messageId");
      this.createdCount += 1;
      this.lastCard = card;
      return this.snap("created", elapsed, card);
    }
    await this.opts.transport.patchCard({ messageId: this.messageId, card });
    this.patchCount += 1;
    this.lastCard = card;
    return this.snap("patched", elapsed, card);
  }

  private snap(action: ProgressCardGateResult["action"], elapsedMs: number, card?: FeishuCardV2): ProgressCardGateResult {
    return {
      action, elapsedMs, createdCount: this.createdCount, patchCount: this.patchCount,
      ...(this.messageId ? { messageId: this.messageId } : {}),
      ...(card ? { card } : {}),
    };
  }
}

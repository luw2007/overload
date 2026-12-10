import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { runImmediate } from "../shared/sqlite-helpers";
import { buildOutcomeReturnCardV2, type FeishuCardV2 } from "./cards-v2";
import { sanitizeOutboundCardPayload, stripPrivateLinesForOutbound } from "../proactive/privacy-strip";
import { ensureAdapterSchema, recordOutboundMessage, type OutboundCardKind } from "./store";

export type ChannelDeliveryState = "pending" | "sending" | "sent" | "retryable" | "failed" | "unknown";
export type OutcomeDeliveryLeg = "thread" | "owner_p2p";
export type OutcomeReturnStatus = "succeeded" | "partial" | "failed";

export interface CardDispatchReceipt {
  readonly state: "sent" | "retryable" | "failed" | "unknown";
  readonly messageId?: string;
  readonly reason?: string;
  readonly retryAfterMs?: number;
}

export interface SendCardPortRequest {
  readonly chatId: string;
  readonly card: FeishuCardV2;
  readonly businessKey: string;
  readonly deliveryId: string;
  readonly metadata?: Record<string, unknown>;
}

export interface ReplyCardPortRequest extends SendCardPortRequest {
  readonly rootMessageId: string;
  readonly threadId?: string;
  readonly replyInThread?: boolean;
}

/** Decoupled outbound card transport port injected by channel adapters in Wave 2B. */
export interface ChannelCardTransportPort {
  sendCard(request: SendCardPortRequest): Promise<CardDispatchReceipt>;
  replyCard?: (request: ReplyCardPortRequest) => Promise<CardDispatchReceipt>;
}

export interface ChannelDeliveryDispatchInput {
  readonly businessKey: string;
  readonly conversationId: string;
  readonly chatId: string;
  readonly card: FeishuCardV2;
  readonly cardKind: OutboundCardKind;
  readonly rootMessageId?: string;
  readonly threadId?: string;
  readonly replyInThread?: boolean;
  readonly workId?: string;
  readonly itemId?: string;
  readonly identityMode?: "bot" | "user";
  readonly metadata?: Record<string, unknown>;
  readonly nowMs?: number;
}

export interface ChannelDeliveryStateEvent {
  readonly deliveryId: string;
  readonly businessKey: string;
  readonly state: ChannelDeliveryState;
  readonly deduplicated: boolean;
  readonly messageId?: string;
  readonly reason?: string;
}

export interface ChannelDeliveryDispatchDeps {
  readonly db: Database;
  readonly transport: ChannelCardTransportPort;
  readonly onDeliveryStateChange?: (event: ChannelDeliveryStateEvent) => void;
}

export interface ChannelDeliveryDispatchResult extends ChannelDeliveryStateEvent {
  readonly ok: boolean;
}

export interface OutcomeReturnDeliveryInput {
  readonly topicId: string;
  readonly runId: string;
  readonly outcomeId?: string;
  readonly workId?: string;
  readonly conversationId?: string;
  readonly title: string;
  readonly status?: OutcomeReturnStatus | "done" | "blocked" | "cancelled";
  readonly conclusionLines: ReadonlyArray<string>;
  readonly openQuestions?: ReadonlyArray<string>;
  readonly sourceChatId: string;
  readonly sourceChatType: "group" | "p2p";
  readonly rootMessageId?: string;
  readonly threadId?: string;
  readonly threadUrl: string;
  readonly webDeepLinkUrl: string;
  readonly ownerP2pChatId?: string;
  readonly includeAckButton?: boolean;
  readonly mode?: string;
  readonly nowMs?: number;
}

export interface OutcomeReturnDeliveryResult {
  readonly ok: boolean;
  readonly deduplicated: boolean;
  readonly outcomeKey: string;
  readonly thread: ChannelDeliveryDispatchResult;
  readonly ownerP2p: ChannelDeliveryDispatchResult | null;
  readonly skippedOwnerP2pReason?: "not_group_topic" | "missing_owner_p2p_chat" | "same_as_source_chat";
}

interface DeliveryRow { id: string; state: ChannelDeliveryState; message_id: string | null; reason: string | null }
const SHORT_CIRCUIT_STATES = new Set<ChannelDeliveryState>(["sent", "sending", "unknown"]);

export function buildOutcomeBusinessKey(topicId: string, runId: string, leg: OutcomeDeliveryLeg): string {
  const cleanTopic = topicId.trim();
  const cleanRun = runId.trim();
  if (!cleanTopic || !cleanRun) throw new Error("topicId and runId are required");
  return `outcome:${cleanTopic}:${cleanRun}:${leg}`;
}

export function normalizeOutcomeStatus(status?: OutcomeReturnDeliveryInput["status"]): OutcomeReturnStatus {
  if (status === "failed" || status === "cancelled") return "failed";
  if (status === "partial" || status === "blocked") return "partial";
  return "succeeded";
}

/**
 * Unified outbound delivery dispatcher backed by `channel_deliveries` (business_key idempotency)
 * and `channel_outbound_ledger`. Shared by outcome return, morning briefs, and intraday signals.
 */
export async function dispatchChannelDelivery(
  input: ChannelDeliveryDispatchInput,
  deps: ChannelDeliveryDispatchDeps,
): Promise<ChannelDeliveryDispatchResult> {
  const businessKey = input.businessKey.trim();
  const chatId = input.chatId.trim();
  if (!businessKey || !chatId) throw new Error("businessKey and chatId are required");

  const sanitizedCard = sanitizeOutboundCardPayload(input.card as unknown as Record<string, unknown>);
  if (!sanitizedCard.ok) {
    return {
      ok: false,
      deduplicated: false,
      state: "failed",
      deliveryId: `blocked:${businessKey}`,
      businessKey,
      reason: sanitizedCard.error,
    };
  }
  const safeCard = sanitizedCard.card as FeishuCardV2;

  const nowMs = input.nowMs ?? Date.now();
  ensureAdapterSchema(deps.db);

  const claim = runImmediate(deps.db, () => {
    const existing = deps.db
      .query("SELECT id,state,message_id,reason FROM channel_deliveries WHERE business_key=?")
      .get(businessKey) as DeliveryRow | null;

    if (existing && SHORT_CIRCUIT_STATES.has(existing.state)) {
      const reason = existing.reason ?? (existing.state === "unknown" ? "unknown_effect_no_auto_retry" : undefined);
      return {
        deliveryId: existing.id,
        shortCircuit: {
          ok: existing.state === "sent",
          deduplicated: true,
          state: existing.state,
          deliveryId: existing.id,
          businessKey,
          messageId: existing.message_id ?? undefined,
          reason,
        } satisfies ChannelDeliveryDispatchResult,
      };
    }

    const payloadJson = JSON.stringify({
      chatId, rootMessageId: input.rootMessageId ?? null, threadId: input.threadId ?? null,
      cardKind: input.cardKind, workId: input.workId ?? null, itemId: input.itemId ?? null,
      card: safeCard, metadata: input.metadata ?? null,
    });

    if (existing) {
      deps.db.run(
        "UPDATE channel_deliveries SET payload=?,state='sending',attempts=attempts+1,next_at=0,reason=NULL WHERE id=?",
        [payloadJson, existing.id],
      );
      return { deliveryId: existing.id, shortCircuit: null };
    }

    const deliveryId = randomUUID();
    deps.db.run(
      "INSERT INTO channel_deliveries(id,conversation_id,business_key,payload,state,attempts,next_at) VALUES(?,?,?,?,'sending',1,0)",
      [deliveryId, input.conversationId, businessKey, payloadJson],
    );
    return { deliveryId, shortCircuit: null };
  });

  if (claim.shortCircuit) {
    deps.onDeliveryStateChange?.(claim.shortCircuit);
    return claim.shortCircuit;
  }

  let receipt: CardDispatchReceipt;
  try {
    const baseReq: SendCardPortRequest = {
      chatId, card: safeCard, businessKey, deliveryId: claim.deliveryId, metadata: input.metadata,
    };
    receipt = input.rootMessageId && deps.transport.replyCard
      ? await deps.transport.replyCard({
          ...baseReq, rootMessageId: input.rootMessageId, threadId: input.threadId,
          replyInThread: input.replyInThread ?? true,
        })
      : await deps.transport.sendCard(baseReq);
  } catch (err) {
    receipt = { state: "failed", reason: err instanceof Error ? err.message : String(err) };
  }

  const finalResult = runImmediate(deps.db, (): ChannelDeliveryDispatchResult => {
    if (receipt.state === "sent" && receipt.messageId) {
      deps.db.run("UPDATE channel_deliveries SET state='sent',message_id=?,next_at=0,reason=NULL WHERE id=?", [
        receipt.messageId, claim.deliveryId,
      ]);
      recordOutboundMessage(deps.db, {
        messageId: receipt.messageId, chatId, rootMessageId: input.rootMessageId ?? null,
        threadId: input.threadId ?? null, conversationId: input.conversationId, workId: input.workId ?? null,
        itemId: input.itemId ?? null, cardKind: input.cardKind, identityMode: input.identityMode ?? "bot",
        createdAt: nowMs,
      });
      return { ok: true, deduplicated: false, state: "sent", deliveryId: claim.deliveryId, businessKey, messageId: receipt.messageId };
    }

    const finalState: ChannelDeliveryState = receipt.state === "sent" ? "failed" : receipt.state;
    const reason = receipt.reason ?? (
      receipt.state === "sent" ? "missing_message_id_in_sent_receipt"
        : finalState === "unknown" ? "unknown_delivery_effect" : "delivery_failed"
    );
    const nextAt = finalState === "retryable" ? nowMs + Math.max(1_000, receipt.retryAfterMs ?? 5_000) : 0;

    deps.db.run("UPDATE channel_deliveries SET state=?,next_at=?,reason=? WHERE id=?", [
      finalState, nextAt, reason, claim.deliveryId,
    ]);
    return { ok: false, deduplicated: false, state: finalState, deliveryId: claim.deliveryId, businessKey, reason };
  });

  deps.onDeliveryStateChange?.(finalResult);
  return finalResult;
}

/**
 * Dual-path automatic outcome return orchestrator:
 * (a) Full outcome card in the originating topic thread;
 * (b) Compact summary card with Web deep-link to Owner P2P when `sourceChatType === "group"`
 *     and `ownerP2pChatId` is configured. Idempotent via `outcome:${topicId}:${runId}:${leg}`.
 */
export async function deliverOutcomeReturnPath(
  input: OutcomeReturnDeliveryInput,
  deps: ChannelDeliveryDispatchDeps,
): Promise<OutcomeReturnDeliveryResult> {
  const status = normalizeOutcomeStatus(input.status);
  const outcomeKey = `outcome:${input.topicId.trim()}:${input.runId.trim()}`;
  if (input.mode === "interrupt") {
    const threadKey = buildOutcomeBusinessKey(input.topicId, input.runId, "thread");
    return {
      ok: true,
      deduplicated: true,
      outcomeKey,
      thread: {
        ok: true,
        deduplicated: true,
        state: "sent",
        deliveryId: `interrupt:${threadKey}`,
        businessKey: threadKey,
        reason: "interrupt_turn_silenced",
      },
      ownerP2p: null,
    };
  }
  const outcomeId = input.outcomeId?.trim() || outcomeKey;
  const conversationId = input.conversationId?.trim() || `topic:${input.topicId.trim()}`;
  const safeTitle = stripPrivateLinesForOutbound(input.title) || input.topicId;
  const safeConclusions = input.conclusionLines.map(stripPrivateLinesForOutbound).filter(Boolean);
  const safeQuestions = input.openQuestions?.map(stripPrivateLinesForOutbound).filter(Boolean);
  const baseCard = {
    outcomeId, topicId: input.topicId, workId: input.workId, title: safeTitle, status,
    threadUrl: input.threadUrl, webDeepLinkUrl: input.webDeepLinkUrl,
  };

  const threadKey = buildOutcomeBusinessKey(input.topicId, input.runId, "thread");
  const threadResult = await dispatchChannelDelivery(
    {
      businessKey: threadKey, conversationId, chatId: input.sourceChatId,
      rootMessageId: input.rootMessageId, threadId: input.threadId, replyInThread: true,
      card: buildOutcomeReturnCardV2({
        ...baseCard, cardId: threadKey, conclusionLines: safeConclusions,
        openQuestions: safeQuestions, includeAckButton: input.includeAckButton ?? false,
      }),
      cardKind: "turn_reply", workId: input.workId, itemId: outcomeId,
      metadata: { leg: "thread", topicId: input.topicId, runId: input.runId, status },
      nowMs: input.nowMs,
    },
    deps,
  );

  const ownerP2pChatId = input.ownerP2pChatId?.trim();
  const skippedOwnerP2pReason =
    input.sourceChatType !== "group" ? "not_group_topic"
      : !ownerP2pChatId ? "missing_owner_p2p_chat"
        : ownerP2pChatId === input.sourceChatId.trim() ? "same_as_source_chat" : undefined;

  let ownerP2pResult: ChannelDeliveryDispatchResult | null = null;
  if (!skippedOwnerP2pReason && ownerP2pChatId) {
    const p2pKey = buildOutcomeBusinessKey(input.topicId, input.runId, "owner_p2p");
    ownerP2pResult = await dispatchChannelDelivery(
      {
        businessKey: p2pKey, conversationId: `owner_p2p:${ownerP2pChatId}`, chatId: ownerP2pChatId,
        card: buildOutcomeReturnCardV2({
          ...baseCard, cardId: p2pKey, conclusionLines: safeConclusions.slice(0, 2),
          openQuestions: safeQuestions?.slice(0, 2), includeAckButton: input.includeAckButton ?? true,
        }),
        cardKind: "action_message", workId: input.workId, itemId: outcomeId,
        metadata: { leg: "owner_p2p", topicId: input.topicId, runId: input.runId, sourceChatId: input.sourceChatId, status },
        nowMs: input.nowMs,
      },
      deps,
    );
  }

  return {
    ok: threadResult.ok && (!ownerP2pResult || ownerP2pResult.ok),
    deduplicated: threadResult.deduplicated && (!ownerP2pResult || ownerP2pResult.deduplicated),
    outcomeKey,
    thread: threadResult,
    ownerP2p: ownerP2pResult,
    ...(skippedOwnerP2pReason ? { skippedOwnerP2pReason } : {}),
  };
}

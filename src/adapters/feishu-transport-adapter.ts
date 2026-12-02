/**
 * Wave 3B Thin Adapter: Bridges `FeishuTransportPort` (Layer 2A) to `ChannelCardTransportPort`
 * (Outcome Return / Unified `channel_deliveries` dispatcher).
 *
 * Invariants enforced:
 * - Maps `deliveryId` -> Feishu `uuid` (<= 50 chars) for server-side idempotency.
 * - Routes `replyCard` through `replyCardWithAnchorGuard` (`rootMessageId -> replyToMessageId`),
 *   strictly enforcing `om_*` message anchors and rejecting `omt_*` thread IDs.
 * - Folds network timeouts and unknown/ambiguous errors to `{ state: "unknown" }` (INV-07)
 *   so callers never auto-retry an uncertain external side effect.
 */

import { classifyFeishuError, field } from "./feishu-helpers";
import { replyCardWithAnchorGuard, type FeishuTransportPort } from "./feishu-ports";
import type {
  CardDispatchReceipt,
  ChannelCardTransportPort,
  ReplyCardPortRequest,
  SendCardPortRequest,
} from "./outcome-return";

const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "ABORT_ERR",
]);

const TIMEOUT_MSG_RE = /\b(timed?\s*out|timeout|aborted)\b/i;

function isTimeoutError(error: unknown): boolean {
  const code = field(error, "code");
  if (typeof code === "string" && TIMEOUT_ERROR_CODES.has(code.toUpperCase())) return true;
  const name = field(error, "name");
  if (name === "TimeoutError" || name === "AbortError") return true;
  const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return TIMEOUT_MSG_RE.test(msg);
}

function isAnchorValidationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes("Invalid replyToMessageId") ||
    error.message.includes("invalid_feishu_reply_anchor_omt")
  );
}

function toCardDispatchReceipt(error: unknown): CardDispatchReceipt {
  const rawMessage = error instanceof Error ? error.message : String(error);

  if (isAnchorValidationError(error)) {
    return { state: "failed", reason: rawMessage };
  }

  // INV-07: Network timeouts may have already been accepted by Feishu -> never auto-retry.
  if (isTimeoutError(error)) {
    return { state: "unknown", reason: rawMessage || "feishu_network_timeout" };
  }

  const classified = classifyFeishuError(error);
  if (classified.kind === "unknown") {
    return { state: "unknown", reason: rawMessage || classified.code };
  }
  if (classified.kind === "rate_limited" || classified.kind === "not_connected") {
    return {
      state: "retryable",
      reason: classified.code || classified.kind,
      ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
    };
  }
  return { state: "failed", reason: classified.code || classified.kind };
}

export function adaptFeishuTransportToChannelCardPort(
  transport: FeishuTransportPort,
): ChannelCardTransportPort {
  return {
    async sendCard(request: SendCardPortRequest): Promise<CardDispatchReceipt> {
      try {
        const res = await transport.sendCard({
          chatId: request.chatId,
          card: request.card,
          uuid: request.deliveryId.slice(0, 50),
        });
        const messageId = typeof res?.messageId === "string" ? res.messageId.trim() : "";
        if (!messageId) {
          return { state: "unknown", reason: "missing_message_id_in_feishu_response" };
        }
        return { state: "sent", messageId };
      } catch (error) {
        return toCardDispatchReceipt(error);
      }
    },

    async replyCard(request: ReplyCardPortRequest): Promise<CardDispatchReceipt> {
      try {
        const res = await replyCardWithAnchorGuard(transport, {
          replyToMessageId: request.rootMessageId,
          replyInThread: request.replyInThread ?? true,
          chatId: request.chatId,
          card: request.card,
          uuid: request.deliveryId.slice(0, 50),
        });
        const messageId = typeof res?.messageId === "string" ? res.messageId.trim() : "";
        if (!messageId) {
          return { state: "unknown", reason: "missing_message_id_in_feishu_reply" };
        }
        return { state: "sent", messageId };
      } catch (error) {
        return toCardDispatchReceipt(error);
      }
    },
  };
}

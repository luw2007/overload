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

import { Client as LarkClient } from "@larksuiteoapi/node-sdk";
import { loadFeishuConfig, requireFeishuConfig, type FeishuConfig, type FeishuConfigOptions } from "./feishu-config";
import { classifyFeishuError, field, receivedAt, requiredString, type FeishuSdkMessage } from "./feishu-helpers";
import {
  assertFeishuReplyAnchorId,
  replyCardWithAnchorGuard,
  type FeishuChatInfo,
  type FeishuSendResult,
  type FeishuTransportPort,
} from "./feishu-ports";
import {
  decideFeishuRoute,
  type FeishuInboundEvent,
  type FeishuMentionItem,
  type FeishuOutboundLedgerHit,
  type FeishuRouteContext,
  type FeishuRouteDecision,
} from "./feishu-router";
import { createFeishuMessageRecallTransport, type RecallMessageTransport } from "./message-recaller";
import { sanitizeOutboundCardPayload } from "../proactive/privacy-strip";
import type { OutboundLedgerRow } from "./store";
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

export { createFeishuMessageRecallTransport, type RecallMessageTransport };

export interface FeishuRawClientLike {
  readonly im?: {
    readonly v1?: {
      readonly message?: {
        create(payload: {
          params: { receive_id_type: string };
          data: { receive_id: string; msg_type: string; content: string; uuid?: string };
        }): Promise<unknown>;
        reply(payload: {
          path: { message_id: string };
          data: { msg_type: string; content: string; reply_in_thread: boolean; uuid?: string };
        }): Promise<unknown>;
        patch(payload: {
          path: { message_id: string };
          data: { content: string };
        }): Promise<unknown>;
        delete?: (payload: { path: { message_id: string } }) => Promise<unknown>;
      };
      readonly chat?: {
        get?: (payload: { path: { chat_id: string } }) => Promise<unknown>;
      };
    };
  };
  readonly request?: (payload: { method: string; url: string }) => Promise<unknown>;
}

function assertFeishuApiOk(response: unknown): unknown {
  const code = field(response, "code");
  if (typeof code === "number" && code !== 0) throw response;
  return field(response, "data");
}

function parseSendResult(response: unknown, fallbackChatId?: string): FeishuSendResult {
  const data = assertFeishuApiOk(response);
  const messageId = requiredString(field(data, "message_id"), "message_id");
  const threadId = typeof field(data, "thread_id") === "string" ? String(field(data, "thread_id")) : undefined;
  const rootId = typeof field(data, "root_id") === "string" ? String(field(data, "root_id")) : undefined;
  const chatId = typeof field(data, "chat_id") === "string" ? String(field(data, "chat_id")) : fallbackChatId;
  return {
    messageId,
    ...(threadId ? { threadId } : {}),
    ...(rootId ? { rootId } : {}),
    ...(chatId ? { chatId } : {}),
  };
}

/**
 * Thin adapter exposing an existing Lark SDK client (or `FeishuTransport["client"]`)
 * as a pure `FeishuTransportPort`, including `DELETE /im/v1/messages/:message_id` recall.
 */
export function createFeishuTransportPortFromClient(client: FeishuRawClientLike): FeishuTransportPort {
  const msgApi = client.im?.v1?.message;
  const chatApi = client.im?.v1?.chat;
  return {
    async sendCard(req) {
      if (!msgApi) throw new Error("feishu_message_api_unavailable");
      const sanitized = sanitizeOutboundCardPayload(req.card as unknown as Record<string, unknown>);
      if (!sanitized.ok) throw new Error(sanitized.error);
      const res = await msgApi.create({
        params: { receive_id_type: req.receiveIdType ?? "chat_id" },
        data: {
          receive_id: req.chatId,
          msg_type: "interactive",
          content: JSON.stringify(sanitized.card),
          ...(req.uuid ? { uuid: req.uuid } : {}),
        },
      });
      return parseSendResult(res, req.chatId);
    },
    async replyCard(req) {
      if (!msgApi) throw new Error("feishu_message_api_unavailable");
      const anchor = assertFeishuReplyAnchorId(req.replyToMessageId);
      const sanitized = sanitizeOutboundCardPayload(req.card as unknown as Record<string, unknown>);
      if (!sanitized.ok) throw new Error(sanitized.error);
      const res = await msgApi.reply({
        path: { message_id: anchor },
        data: {
          msg_type: "interactive",
          content: JSON.stringify(sanitized.card),
          reply_in_thread: req.replyInThread ?? true,
          ...(req.uuid ? { uuid: req.uuid } : {}),
        },
      });
      return parseSendResult(res, req.chatId);
    },
    async patchCard(req) {
      if (!msgApi) throw new Error("feishu_message_api_unavailable");
      const sanitized = sanitizeOutboundCardPayload(req.card as unknown as Record<string, unknown>);
      if (!sanitized.ok) throw new Error(sanitized.error);
      const res = await msgApi.patch({
        path: { message_id: req.messageId },
        data: { content: JSON.stringify(sanitized.card) },
      });
      assertFeishuApiOk(res);
    },
    async recallMessage(messageId) {
      const anchor = assertFeishuReplyAnchorId(messageId, "messageId");
      if (typeof msgApi?.delete === "function") {
        assertFeishuApiOk(await msgApi.delete({ path: { message_id: anchor } }));
        return;
      }
      if (typeof client.request === "function") {
        assertFeishuApiOk(
          await client.request({ method: "DELETE", url: `/open-apis/im/v1/messages/${encodeURIComponent(anchor)}` }),
        );
        return;
      }
      throw new Error("feishu_recall_api_unavailable");
    },
    async getChatInfo(chatId): Promise<FeishuChatInfo | null> {
      if (typeof chatApi?.get !== "function") return null;
      const data = assertFeishuApiOk(await chatApi.get({ path: { chat_id: chatId } }));
      if (!data || typeof data !== "object") return null;
      const d = data as Record<string, unknown>;
      return {
        chatId,
        chat_type: typeof d.chat_type === "string" ? d.chat_type : undefined,
        chat_mode: typeof d.chat_mode === "string" ? d.chat_mode : undefined,
        group_message_type: typeof d.group_message_type === "string" ? d.group_message_type : undefined,
        name: typeof d.name === "string" ? d.name : undefined,
        ownerId: typeof d.owner_id === "string" ? d.owner_id : undefined,
      };
    },
  };
}

/** Creates a `FeishuTransportPort` from unified `loadFeishuConfig` credentials. */
export function createFeishuTransportPortFromConfig(options?: FeishuConfigOptions | string): FeishuTransportPort {
  const cfg = requireFeishuConfig(options);
  return createFeishuTransportPortFromClient(
    new LarkClient({ appId: cfg.appId, appSecret: cfg.appSecret }) as unknown as FeishuRawClientLike,
  );
}

/** Adapts a Lark SDK client into a `RecallMessageTransport` for `message-recaller.ts`. */
export function createFeishuRecallTransportFromClient(client: FeishuRawClientLike): RecallMessageTransport {
  const port = createFeishuTransportPortFromClient(client);
  return async (externalMessageId: string) => {
    try {
      await port.recallMessage(externalMessageId);
      return { ok: true, statusCode: 200 };
    } catch (error) {
      const classified = classifyFeishuError(error);
      return {
        ok: false,
        errorCode: classified.code,
        errorMessage: error instanceof Error ? error.message : String(error),
        retryable: classified.kind === "rate_limited" || classified.kind === "not_connected" || classified.kind === "unknown",
        timedOut: isTimeoutError(error),
      };
    }
  };
}

export interface RouteFeishuInboundV2Context extends Partial<FeishuRouteContext> {
  readonly selfOpenId: string;
  readonly feishuConfig?: FeishuConfig | null | undefined;
  readonly feishuConfigOptions?: FeishuConfigOptions | string | undefined;
}

/**
 * Thin zero-token inbound router delegating directly to Layer 1 `decideFeishuRoute`
 * hydrated with unified `loadFeishuConfig` settings (`ownerOpenId`, `followOpenIds`, `ambientWake`).
 */
export function routeFeishuInboundV2(
  event: FeishuInboundEvent,
  ctx: RouteFeishuInboundV2Context,
): FeishuRouteDecision {
  const cfg = ctx.feishuConfig !== undefined ? ctx.feishuConfig : loadFeishuConfig(ctx.feishuConfigOptions);
  return decideFeishuRoute(event, {
    ...ctx,
    ownerOpenId: ctx.ownerOpenId ?? cfg?.ownerOpenId,
    followOpenIds: ctx.followOpenIds ?? cfg?.followOpenIds,
    ambientWake: ctx.ambientWake ?? cfg?.ambientWake ?? false,
  });
}

export function extractFeishuInboundEvent(
  message: FeishuSdkMessage,
  eventId: string,
  chatId: string,
): FeishuInboundEvent {
  const rawEvent = field(message.raw, "event");
  const rawMsg = field(rawEvent, "message") ?? field(message.raw, "message");
  const rawSender = field(rawEvent, "sender") ?? field(message.raw, "sender");
  const senderType = typeof field(rawSender, "sender_type") === "string" ? String(field(rawSender, "sender_type")) : undefined;
  const parentId = typeof field(rawMsg, "parent_id") === "string" ? String(field(rawMsg, "parent_id")) : undefined;
  const quotedSender = field(rawMsg, "quoted_sender") ?? field(field(rawMsg, "parent"), "sender");
  const quotedSenderType =
    typeof field(quotedSender, "sender_type") === "string" ? String(field(quotedSender, "sender_type")) : undefined;
  const quotedSenderId =
    typeof field(field(quotedSender, "sender_id"), "open_id") === "string"
      ? String(field(field(quotedSender, "sender_id"), "open_id"))
      : typeof field(quotedSender, "id") === "string"
        ? String(field(quotedSender, "id"))
        : undefined;
  const rawMentions = field(rawMsg, "mentions");
  const mentions: FeishuMentionItem[] | undefined = Array.isArray(rawMentions)
    ? rawMentions.map((m) => ({
        key: typeof field(m, "key") === "string" ? String(field(m, "key")) : undefined,
        openId:
          typeof field(field(m, "id"), "open_id") === "string"
            ? String(field(field(m, "id"), "open_id"))
            : typeof field(m, "open_id") === "string"
              ? String(field(m, "open_id"))
              : undefined,
        name: typeof field(m, "name") === "string" ? String(field(m, "name")) : undefined,
      }))
    : undefined;
  return {
    eventId,
    messageId: requiredString(message.messageId, "message"),
    chatId,
    chatType: message.chatType,
    senderType,
    senderOpenId: message.senderId,
    messageType: typeof field(rawMsg, "message_type") === "string" ? String(field(rawMsg, "message_type")) : undefined,
    text: message.content ?? "",
    mentions,
    mentionsSelf: message.mentionedBot,
    rootMessageId: message.rootId,
    parentMessageId: parentId,
    threadId: message.threadId,
    quotedSenderType,
    quotedSenderOpenId: quotedSenderId,
    timestampMs: receivedAt(message.createTime),
  };
}

export function adaptOutboundLedgerRow(row: OutboundLedgerRow | null): FeishuOutboundLedgerHit | null {
  if (!row) return null;
  return {
    messageId: row.message_id,
    ...(row.work_id ? { workId: row.work_id } : {}),
    ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
    ...(row.root_message_id ? { topicId: row.root_message_id } : {}),
  };
}

import { field } from "./feishu-helpers";
import type { ChatContainerMode } from "./feishu-route";
import type { OutboundLedgerRow } from "./store";

export type ChatModeProbeApi = {
  chat?: {
    get(payload: { path: { chat_id: string } }): Promise<unknown>;
  };
  message?: {
    list?(payload: {
      params: { container_id_type: "chat"; container_id: string; page_size?: number; sort_type?: string };
    }): Promise<unknown>;
  };
};

export class ChatModeCache {
  private readonly entries = new Map<string, { mode: ChatContainerMode; expiresAt: number }>();

  constructor(private readonly ttlMs = 30 * 60_000) {}

  get(chatId: string, now = Date.now()): ChatContainerMode | undefined {
    const entry = this.entries.get(chatId);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(chatId);
      return undefined;
    }
    return entry.mode;
  }

  set(chatId: string, mode: ChatContainerMode, now = Date.now()): ChatContainerMode {
    this.entries.set(chatId, { mode, expiresAt: now + this.ttlMs });
    return mode;
  }
}

/**
 * Classifies a Feishu chat into p2p / group / topic using a 3-layer probe:
 * 1) p2p shortcut (0 API calls), 2) chat.get (chat_mode / group_message_type="thread"),
 * 3) 20-message sample where >=90% non-system items carry thread_id.
 */
export async function classifyChatMode(
  chatId: string,
  chatType: string | undefined,
  api: ChatModeProbeApi | undefined,
  cache: ChatModeCache,
  now = Date.now(),
): Promise<ChatContainerMode> {
  if (chatType === "p2p") return "p2p";
  const cached = cache.get(chatId, now);
  if (cached) return cached;
  if (!api?.chat?.get) return "group";
  try {
    const chatRes = await api.chat.get({ path: { chat_id: chatId } });
    const data = field(chatRes, "data") ?? chatRes;
    const chatMode = field(data, "chat_mode");
    const groupMsgType = field(data, "group_message_type");
    if (chatMode === "p2p") return cache.set(chatId, "p2p", now);
    if (chatMode === "topic" || groupMsgType === "thread") {
      return cache.set(chatId, "topic", now);
    }
    if (api.message?.list) {
      const listRes = await api.message.list({
        params: { container_id_type: "chat", container_id: chatId, page_size: 20, sort_type: "ByCreateTimeDesc" },
      });
      const items = field(field(listRes, "data"), "items");
      if (Array.isArray(items)) {
        const nonSystem = items.filter((item) => field(item, "msg_type") !== "system");
        if (nonSystem.length >= 3) {
          const withThread = nonSystem.filter((item) => {
            const tid = field(item, "thread_id");
            return typeof tid === "string" && tid.length > 0;
          }).length;
          if (withThread / nonSystem.length >= 0.9) {
            return cache.set(chatId, "topic", now);
          }
        }
      }
    }
    return cache.set(chatId, "group", now);
  } catch {
    return "group";
  }
}

export type QuoteTraceResult =
  | { kind: "in_thread"; rootMessageId: string; workId?: string; conversationId?: string; fromLedger: boolean }
  | {
      kind: "cross_thread";
      rootMessageId: string;
      crossThreadQuoteId: string;
      workId?: string;
      conversationId?: string;
      fromLedger: true;
    }
  | { kind: "foreign_bot"; ignore: true }
  | { kind: "none" };

export function resolveFeishuQuote(input: {
  chatMode: ChatContainerMode;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  quotedSenderType?: string;
  quotedSenderId?: string;
  botOpenId?: string;
  lookupOutbound?: (messageId: string) => OutboundLedgerRow | null;
}): QuoteTraceResult {
  const lookup = input.lookupOutbound;
  const parentHit = input.parentId && lookup ? lookup(input.parentId) : null;
  const rootHit = !parentHit && input.rootId && lookup ? lookup(input.rootId) : null;
  const hit = parentHit ?? rootHit;
  if (hit) {
    const targetRoot = hit.root_message_id ?? hit.message_id;
    if (input.chatMode === "group" && !input.rootId && parentHit && input.parentId) {
      return {
        kind: "cross_thread",
        rootMessageId: targetRoot,
        crossThreadQuoteId: input.parentId,
        ...(hit.work_id ? { workId: hit.work_id } : {}),
        ...(hit.conversation_id ? { conversationId: hit.conversation_id } : {}),
        fromLedger: true,
      };
    }
    return {
      kind: "in_thread",
      rootMessageId: targetRoot,
      ...(hit.work_id ? { workId: hit.work_id } : {}),
      ...(hit.conversation_id ? { conversationId: hit.conversation_id } : {}),
      fromLedger: true,
    };
  }
  if (
    input.parentId &&
    (input.quotedSenderType === "app" || input.quotedSenderType === "bot") &&
    (!input.botOpenId || input.quotedSenderId !== input.botOpenId)
  ) {
    return { kind: "foreign_bot", ignore: true };
  }
  if (input.rootId) {
    return { kind: "in_thread", rootMessageId: input.rootId, fromLedger: false };
  }
  return { kind: "none" };
}

export type EntityDecision =
  | { kind: "direct_chat"; rootMessageId?: undefined; threadId?: undefined }
  | {
      kind: "reuse_thread";
      rootMessageId: string;
      threadId?: string;
      workId?: string;
      crossThreadQuoteId?: string;
    };

export function decideFeishuEntity(input: {
  chatMode: ChatContainerMode;
  messageId: string;
  rootId?: string;
  threadId?: string;
  quoteTrace: QuoteTraceResult;
}): EntityDecision {
  if (input.chatMode === "p2p") {
    if (input.quoteTrace.kind === "in_thread" || input.quoteTrace.kind === "cross_thread") {
      return {
        kind: "reuse_thread",
        rootMessageId: input.quoteTrace.rootMessageId,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.quoteTrace.workId ? { workId: input.quoteTrace.workId } : {}),
        ...(input.quoteTrace.kind === "cross_thread" ? { crossThreadQuoteId: input.quoteTrace.crossThreadQuoteId } : {}),
      };
    }
    return { kind: "direct_chat" };
  }
  if (input.chatMode === "topic") {
    const rootMessageId =
      input.quoteTrace.kind === "in_thread" || input.quoteTrace.kind === "cross_thread"
        ? input.quoteTrace.rootMessageId
        : (input.rootId ?? input.messageId);
    return {
      kind: "reuse_thread",
      rootMessageId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.quoteTrace.kind === "in_thread" || input.quoteTrace.kind === "cross_thread"
        ? { ...(input.quoteTrace.workId ? { workId: input.quoteTrace.workId } : {}) }
        : {}),
    };
  }
  // Group mode
  if (input.quoteTrace.kind === "cross_thread") {
    return {
      kind: "reuse_thread",
      rootMessageId: input.quoteTrace.rootMessageId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.quoteTrace.workId ? { workId: input.quoteTrace.workId } : {}),
      crossThreadQuoteId: input.quoteTrace.crossThreadQuoteId,
    };
  }
  if (input.quoteTrace.kind === "in_thread") {
    return {
      kind: "reuse_thread",
      rootMessageId: input.quoteTrace.rootMessageId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.quoteTrace.workId ? { workId: input.quoteTrace.workId } : {}),
    };
  }
  return {
    kind: "reuse_thread",
    rootMessageId: input.rootId ?? input.messageId,
    ...(input.threadId ? { threadId: input.threadId } : {}),
  };
}

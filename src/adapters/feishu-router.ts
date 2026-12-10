/**
 * Layer 1 Pure Primitive: Zero-Token Feishu Inbound Router & Chat Mode Classifier
 * 100% pure functions, 0 I/O, 0 LLM tokens. Strictly separates `om_` anchors from `omt_` threads.
 */

export type FeishuChatMode = "p2p" | "normal_group" | "topic_group";
export type ChatContainerMode = "p2p" | "group" | "topic";
export type FeishuActorRole = "owner" | "requester" | "unauthorized";
export type MechanicalCommandName = "cancel" | "revoke" | "status" | "new" | "next" | "manager" | "triage_now";

export function toChatContainerMode(mode: FeishuChatMode): ChatContainerMode {
  if (mode === "p2p") return "p2p";
  if (mode === "topic_group") return "topic";
  return "group";
}

export interface FeishuMessageSample {
  message_id?: string | null | undefined;
  messageId?: string | null | undefined;
  thread_id?: string | null | undefined;
  threadId?: string | null | undefined;
}

export interface FeishuChatMetaInput {
  chat_type?: string | null | undefined;
  chatType?: string | null | undefined;
  chat_mode?: string | null | undefined;
  chatMode?: string | null | undefined;
  group_message_type?: string | null | undefined;
  groupMessageType?: string | null | undefined;
  recentSamples?: ReadonlyArray<FeishuMessageSample> | undefined;
  recentMessages?: ReadonlyArray<FeishuMessageSample> | undefined;
}

export interface ChatModeCacheOptions {
  ttlMs?: number | undefined;
  maxEntries?: number | undefined;
}

const DEFAULT_CHAT_MODE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CHAT_MODE_MAX_ENTRIES = 2048;

export function classifyFeishuChatMode(meta: FeishuChatMetaInput = {}): FeishuChatMode {
  const chatType = normLower(meta.chat_type ?? meta.chatType);
  if (chatType === "p2p" || chatType === "private") return "p2p";

  const chatMode = normLower(meta.chat_mode ?? meta.chatMode);
  const groupMsgType = normLower(meta.group_message_type ?? meta.groupMessageType);
  if (chatMode === "topic" || groupMsgType === "thread") return "topic_group";

  const samples = meta.recentSamples ?? meta.recentMessages ?? [];
  if (samples.length >= 5) {
    let threaded = 0;
    for (const s of samples) {
      const tid = (s.thread_id ?? s.threadId ?? "").trim();
      if (tid.length > 0 && !tid.startsWith("om_")) threaded += 1;
    }
    if (threaded / samples.length >= 0.9) return "topic_group";
  }
  return "normal_group";
}

export class ChatModeCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly store = new Map<string, { mode: FeishuChatMode; expiresAt: number }>();

  constructor(options: ChatModeCacheOptions = {}) {
    this.ttlMs = options.ttlMs && options.ttlMs > 0 ? options.ttlMs : DEFAULT_CHAT_MODE_TTL_MS;
    this.maxEntries =
      options.maxEntries && options.maxEntries > 0
        ? Math.floor(options.maxEntries)
        : DEFAULT_CHAT_MODE_MAX_ENTRIES;
  }

  get(chatId: string, now = Date.now()): FeishuChatMode | undefined {
    const key = chatId.trim();
    if (!key) return undefined;
    const hit = this.store.get(key);
    if (!hit) return undefined;
    if (now >= hit.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return hit.mode;
  }

  set(chatId: string, mode: FeishuChatMode, now = Date.now()): FeishuChatMode {
    const key = chatId.trim();
    if (!key) return mode;
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, { mode, expiresAt: now + this.ttlMs });
    return mode;
  }

  getOrClassify(chatId: string, meta: FeishuChatMetaInput, now = Date.now()): FeishuChatMode {
    return this.get(chatId, now) ?? this.set(chatId, classifyFeishuChatMode(meta), now);
  }

  invalidate(chatId: string): boolean {
    return this.store.delete(chatId.trim());
  }

  clear(): void {
    this.store.clear();
  }

  size(now = Date.now()): number {
    for (const [k, v] of this.store.entries()) {
      if (now >= v.expiresAt) this.store.delete(k);
    }
    return this.store.size;
  }
}

export function isFeishuMessageAnchorId(id?: string | null): id is string {
  if (typeof id !== "string") return false;
  const t = id.trim();
  return t.startsWith("om_") && !t.startsWith("omt_") && t.length > 3;
}

export function isFeishuThreadId(id?: string | null): id is string {
  if (typeof id !== "string") return false;
  const t = id.trim();
  return t.startsWith("omt_") && t.length > 4;
}

export interface FeishuMentionItem {
  key?: string | undefined;
  openId?: string | undefined;
  id?: string | undefined;
  name?: string | undefined;
  isSelf?: boolean | undefined;
}

export interface FeishuBoundThreadHit {
  threadId: string;
  topicId?: string | undefined;
  workId?: string | undefined;
  conversationId?: string | undefined;
}

export interface FeishuOutboundLedgerHit {
  messageId: string;
  topicId?: string | undefined;
  workId?: string | undefined;
  conversationId?: string | undefined;
  threadId?: string | undefined;
  cardId?: string | undefined;
  itemId?: string | undefined;
  senderKind?: "self_bot" | "external_bot" | undefined;
}

export interface FeishuInboundEvent {
  eventId?: string | undefined;
  messageId: string;
  chatId: string;
  chatType?: string | null | undefined;
  chatMode?: string | null | undefined;
  groupMessageType?: string | null | undefined;
  senderType?: "user" | "bot" | "app" | "system" | string | null | undefined;
  senderOpenId?: string | null | undefined;
  messageType?: string | null | undefined;
  text?: string | null | undefined;
  mentions?: ReadonlyArray<FeishuMentionItem> | undefined;
  mentionsSelf?: boolean | undefined;
  rootMessageId?: string | null | undefined;
  parentMessageId?: string | null | undefined;
  threadId?: string | null | undefined;
  crossThreadQuoteId?: string | null | undefined;
  quotedSenderType?: "user" | "bot" | "app" | "system" | string | null | undefined;
  quotedSenderOpenId?: string | null | undefined;
  quotedThreadId?: string | null | undefined;
  isSystemEvent?: boolean | undefined;
  timestampMs?: number | undefined;
}

export interface FeishuQuoteLookupContext {
  selfOpenId: string;
  boundThreads?:
    | ReadonlyMap<string, FeishuBoundThreadHit | string>
    | Readonly<Record<string, FeishuBoundThreadHit | string>>
    | undefined;
  boundThreadLookup?: ((threadId: string) => FeishuBoundThreadHit | undefined | null) | undefined;
  ledgerLookup?: ((messageId: string) => FeishuOutboundLedgerHit | undefined | null) | undefined;
}

export interface FeishuRouteContext extends FeishuQuoteLookupContext {
  ownerOpenId?: string | undefined;
  ownerOpenIds?: ReadonlyArray<string> | ReadonlySet<string> | undefined;
  requesterOpenIds?: ReadonlyArray<string> | ReadonlySet<string> | undefined;
  allowUnlistedGroupRequesters?: boolean | undefined;
  followOpenIds?: ReadonlyArray<string> | ReadonlySet<string> | undefined;
  chatMode?: FeishuChatMode | undefined;
  chatMeta?: FeishuChatMetaInput | undefined;
  chatModeCache?: ChatModeCache | undefined;
  ambientWake?: boolean | undefined;
  nowMs?: number | undefined;
}

export type FeishuQuoteMatchKind =
  | "bound_thread"
  | "ledger_anchor"
  | "cross_thread_quote"
  | "external_bot_quote"
  | "self_reply_untracked"
  | "none";

export interface FeishuQuoteResolution {
  tier: 1 | 2 | 3 | null;
  matchKind: FeishuQuoteMatchKind;
  threadId?: string | undefined;
  rootMessageId?: string | undefined;
  parentMessageId?: string | undefined;
  anchorMessageId?: string | undefined;
  crossThreadQuoteId?: string | undefined;
  boundThread?: FeishuBoundThreadHit | undefined;
  ledgerHit?: FeishuOutboundLedgerHit | undefined;
  targetTopicId?: string | undefined;
  targetWorkId?: string | undefined;
  targetConversationId?: string | undefined;
  repliesToSelfBot: boolean;
  isExternalBotQuote: boolean;
}

export type FeishuIgnoreReason =
  | "self_or_bot_echo"
  | "non_actionable_message"
  | "external_bot_quote";

export type FeishuRejectReason = "command_owner_mismatch" | "unauthorized_actor";
export type FeishuRouteWakeReason =
  | "p2p_direct"
  | "bound_thread"
  | "ledger_reply"
  | "self_reply"
  | "explicit_mention";

export type FeishuRouteDecision =
  | {
      kind: "ignore";
      reason: FeishuIgnoreReason;
      chatMode: FeishuChatMode;
      quote?: FeishuQuoteResolution | undefined;
    }
  | {
      kind: "reject_unauthorized";
      reason: FeishuRejectReason;
      actorRole: Exclude<FeishuActorRole, "owner">;
      chatMode: FeishuChatMode;
      command?: MechanicalCommandName | undefined;
    }
  | {
      kind: "mechanical_command";
      command: MechanicalCommandName;
      body?: string | undefined;
      actorRole: "owner";
      chatMode: FeishuChatMode;
      quote: FeishuQuoteResolution;
    }
  | {
      kind: "route";
      target: "coordinator" | "topic";
      actorRole: "owner" | "requester";
      chatMode: FeishuChatMode;
      wakeReason: FeishuRouteWakeReason;
      text: string;
      requiresOwnerEscalation: boolean;
      escalationPolicy: "none" | "escalate_to_owner";
      topicId?: string | undefined;
      workId?: string | undefined;
      conversationId?: string | undefined;
      quote: FeishuQuoteResolution;
    }
  | {
      kind: "vip_follow_signal";
      chatMode: FeishuChatMode;
      senderOpenId: string;
      actorRole: FeishuActorRole;
      silentPublicReply: true;
      text: string;
      quote: FeishuQuoteResolution;
    }
  | {
      kind: "ambient_observe";
      chatMode: FeishuChatMode;
      ambientWake: false;
      advanceCursorOnly: true;
      text: string;
      quote: FeishuQuoteResolution;
    };

export function parseMechanicalCommand(
  rawText: string,
): { command: MechanicalCommandName; body?: string } | null {
  const cleaned = rawText.replace(/^(?:\s*@_user_\d+\s*)+/i, "").trim();
  if (!cleaned.startsWith("/")) return null;

  const basic = /^\/(cancel|revoke|status|new|manager|triage_now|triage)(?:\s+([\s\S]*))?$/i.exec(cleaned);
  if (basic) {
    const rawCmd = basic[1]!.toLowerCase();
    const command = (rawCmd === "triage" ? "triage_now" : rawCmd) as Exclude<MechanicalCommandName, "next">;
    const arg = (basic[2] ?? "").trim();
    return arg.length > 0 ? { command, body: arg } : { command };
  }

  const next = /^\/next(?:\s+([\s\S]*))?$/i.exec(cleaned);
  if (next) {
    const body = (next[1] ?? "").trim();
    return body.length > 0 ? { command: "next", body } : null;
  }
  return null;
}

export function resolveFeishuQuote(
  event: FeishuInboundEvent,
  context: FeishuQuoteLookupContext,
): FeishuQuoteResolution {
  const threadId = isFeishuThreadId(event.threadId) ? event.threadId.trim() : undefined;
  const rootMessageId = isFeishuMessageAnchorId(event.rootMessageId)
    ? event.rootMessageId.trim()
    : undefined;
  const parentMessageId = isFeishuMessageAnchorId(event.parentMessageId)
    ? event.parentMessageId.trim()
    : undefined;
  const quotedThreadId = isFeishuThreadId(event.quotedThreadId)
    ? event.quotedThreadId.trim()
    : undefined;
  const explicitCrossQuoteId = isFeishuMessageAnchorId(event.crossThreadQuoteId)
    ? event.crossThreadQuoteId.trim()
    : undefined;
  const mentionsSelf = detectMentionsSelf(event, context.selfOpenId);

  const anchors: string[] = [];
  if (parentMessageId) anchors.push(parentMessageId);
  if (rootMessageId && rootMessageId !== parentMessageId) anchors.push(rootMessageId);

  let matchedAnchorId: string | undefined;
  let ledgerHit: FeishuOutboundLedgerHit | undefined;
  if (context.ledgerLookup) {
    for (const id of anchors) {
      const hit = context.ledgerLookup(id);
      if (hit) {
        matchedAnchorId = id;
        ledgerHit = hit;
        break;
      }
    }
  }

  const qType = normLower(event.quotedSenderType);
  const qSender = (event.quotedSenderOpenId ?? "").trim();
  const selfId = context.selfOpenId.trim();
  const extByEvent =
    (qType === "bot" || qType === "app") &&
    qSender !== selfId &&
    ledgerHit?.senderKind !== "self_bot" &&
    !ledgerHit;
  const isExternalBotQuote =
    (extByEvent || ledgerHit?.senderKind === "external_bot") && !mentionsSelf;

  const baseIds = {
    ...(threadId ? { threadId } : {}),
    ...(rootMessageId ? { rootMessageId } : {}),
    ...(parentMessageId ? { parentMessageId } : {}),
  };

  if (isExternalBotQuote) {
    const anchor = matchedAnchorId ?? parentMessageId ?? rootMessageId;
    return {
      tier: 3,
      matchKind: "external_bot_quote",
      ...baseIds,
      ...(anchor ? { anchorMessageId: anchor } : {}),
      ...(explicitCrossQuoteId ? { crossThreadQuoteId: explicitCrossQuoteId } : {}),
      repliesToSelfBot: false,
      isExternalBotQuote: true,
    };
  }

  const ledgerThreadId = isFeishuThreadId(ledgerHit?.threadId)
    ? ledgerHit.threadId.trim()
    : undefined;
  const primaryAnchor = parentMessageId ?? rootMessageId;
  let crossThreadQuoteId = explicitCrossQuoteId;
  if (!crossThreadQuoteId && primaryAnchor) {
    if (
      (threadId && quotedThreadId && threadId !== quotedThreadId) ||
      (threadId && ledgerThreadId && threadId !== ledgerThreadId) ||
      (!threadId && (quotedThreadId || ledgerThreadId))
    ) {
      crossThreadQuoteId = primaryAnchor;
    }
  }

  if (threadId) {
    const bound = lookupBoundThread(threadId, context);
    if (bound) {
      const anchor = matchedAnchorId ?? primaryAnchor;
      const targetTopicId = bound.topicId ?? ledgerHit?.topicId;
      const targetWorkId = bound.workId ?? ledgerHit?.workId;
      const targetConversationId = bound.conversationId ?? ledgerHit?.conversationId;
      return {
        tier: 1,
        matchKind: "bound_thread",
        ...baseIds,
        threadId,
        ...(anchor ? { anchorMessageId: anchor } : {}),
        ...(crossThreadQuoteId ? { crossThreadQuoteId } : {}),
        boundThread: bound,
        ...(ledgerHit ? { ledgerHit } : {}),
        ...(targetTopicId ? { targetTopicId } : {}),
        ...(targetWorkId ? { targetWorkId } : {}),
        ...(targetConversationId ? { targetConversationId } : {}),
        repliesToSelfBot: Boolean(ledgerHit || (selfId && qSender === selfId)),
        isExternalBotQuote: false,
      };
    }
  }

  if (ledgerHit && matchedAnchorId) {
    return {
      tier: 2,
      matchKind: "ledger_anchor",
      ...baseIds,
      anchorMessageId: matchedAnchorId,
      ...(crossThreadQuoteId ? { crossThreadQuoteId } : {}),
      ledgerHit,
      ...(ledgerHit.topicId ? { targetTopicId: ledgerHit.topicId } : {}),
      ...(ledgerHit.workId ? { targetWorkId: ledgerHit.workId } : {}),
      ...(ledgerHit.conversationId ? { targetConversationId: ledgerHit.conversationId } : {}),
      repliesToSelfBot: true,
      isExternalBotQuote: false,
    };
  }

  if (crossThreadQuoteId) {
    return {
      tier: 3,
      matchKind: "cross_thread_quote",
      ...baseIds,
      anchorMessageId: primaryAnchor ?? crossThreadQuoteId,
      crossThreadQuoteId,
      repliesToSelfBot: Boolean(selfId && qSender === selfId),
      isExternalBotQuote: false,
    };
  }

  if (primaryAnchor && selfId && qSender === selfId) {
    return {
      tier: 3,
      matchKind: "self_reply_untracked",
      ...baseIds,
      anchorMessageId: primaryAnchor,
      repliesToSelfBot: true,
      isExternalBotQuote: false,
    };
  }

  return {
    tier: null,
    matchKind: "none",
    ...baseIds,
    ...(primaryAnchor ? { anchorMessageId: primaryAnchor } : {}),
    repliesToSelfBot: false,
    isExternalBotQuote: false,
  };
}

export function decideFeishuRoute(
  event: FeishuInboundEvent,
  context: FeishuRouteContext,
): FeishuRouteDecision {
  const chatMode = resolveEffectiveChatMode(event, context);
  const selfOpenId = context.selfOpenId.trim();
  const senderOpenId = (event.senderOpenId ?? "").trim();
  const senderType = normLower(event.senderType);

  // Step 1: Self-loop, bot echo & non-actionable noise filter
  if (
    senderType === "bot" ||
    senderType === "app" ||
    (selfOpenId.length > 0 && senderOpenId === selfOpenId)
  ) {
    return { kind: "ignore", reason: "self_or_bot_echo", chatMode };
  }

  const mentionsSelf = detectMentionsSelf(event, selfOpenId);
  if (isNonActionableEvent(event)) {
    return { kind: "ignore", reason: "non_actionable_message", chatMode };
  }

  const rawText = event.text ?? "";
  const cleanedText = stripMentionPlaceholders(rawText, event.mentions, selfOpenId).trim();
  const isMediaMessage = isActionableMediaMessageType(event.messageType);
  if (cleanedText.length === 0 && !mentionsSelf && !isMediaMessage) {
    return { kind: "ignore", reason: "non_actionable_message", chatMode };
  }

  const actorRole = resolveActorRole(senderOpenId, chatMode, context);
  const quote = resolveFeishuQuote(event, context);

  // Step 2: Mechanical escape-hatch commands (owner only)
  const mechanical = parseMechanicalCommand(rawText) ?? parseMechanicalCommand(cleanedText);
  if (mechanical) {
    if (actorRole !== "owner") {
      return {
        kind: "reject_unauthorized",
        reason: "command_owner_mismatch",
        actorRole,
        chatMode,
        command: mechanical.command,
      };
    }
    return {
      kind: "mechanical_command",
      command: mechanical.command,
      ...(mechanical.body !== undefined ? { body: mechanical.body } : {}),
      actorRole: "owner",
      chatMode,
      quote,
    };
  }

  // Step 3: External unrelated bot quote guard
  if (quote.isExternalBotQuote && !mentionsSelf) {
    return { kind: "ignore", reason: "external_bot_quote", chatMode, quote };
  }

  if (isPureEmojiOrStickerText(cleanedText) && !mentionsSelf) {
    return { kind: "ignore", reason: "non_actionable_message", chatMode };
  }

  // Step 4: Actor role & explicit wake / P2P direct / bound thread routing
  const isAwake =
    chatMode === "p2p" ||
    mentionsSelf ||
    quote.tier === 1 ||
    quote.tier === 2 ||
    quote.repliesToSelfBot;

  if (isAwake) {
    if (actorRole === "unauthorized") {
      return {
        kind: "reject_unauthorized",
        reason: "unauthorized_actor",
        actorRole: "unauthorized",
        chatMode,
      };
    }
    const hasTopic = Boolean(quote.tier === 1 || quote.targetTopicId || quote.targetWorkId);
    const wakeReason: FeishuRouteWakeReason =
      quote.tier === 1
        ? "bound_thread"
        : quote.tier === 2
          ? "ledger_reply"
          : chatMode === "p2p"
            ? "p2p_direct"
            : quote.repliesToSelfBot
              ? "self_reply"
              : "explicit_mention";

    return {
      kind: "route",
      target: hasTopic ? "topic" : "coordinator",
      actorRole,
      chatMode,
      wakeReason,
      text: cleanedText,
      requiresOwnerEscalation: actorRole === "requester",
      escalationPolicy: actorRole === "requester" ? "escalate_to_owner" : "none",
      ...(quote.targetTopicId ? { topicId: quote.targetTopicId } : {}),
      ...(quote.targetWorkId ? { workId: quote.targetWorkId } : {}),
      ...(quote.targetConversationId ? { conversationId: quote.targetConversationId } : {}),
      quote,
    };
  }

  // Step 5: VIP watched sender signal (`followOpenIds`)
  if (senderOpenId.length > 0 && hasId(senderOpenId, context.followOpenIds)) {
    return {
      kind: "vip_follow_signal",
      chatMode,
      senderOpenId,
      actorRole,
      silentPublicReply: true,
      text: cleanedText,
      quote,
    };
  }

  // Step 6: Default silent reservoir (`ambientWake = false`)
  return {
    kind: "ambient_observe",
    chatMode,
    ambientWake: false,
    advanceCursorOnly: true,
    text: cleanedText,
    quote,
  };
}

function normLower(v?: string | null): string {
  return typeof v === "string" ? v.trim().toLowerCase() : "";
}

function hasId(id: string, col?: ReadonlyArray<string> | ReadonlySet<string>): boolean {
  if (!id || !col) return false;
  return col instanceof Set ? col.has(id) : (col as ReadonlyArray<string>).includes(id);
}

function resolveActorRole(
  senderOpenId: string,
  chatMode: FeishuChatMode,
  ctx: FeishuRouteContext,
): FeishuActorRole {
  if (!senderOpenId) return "unauthorized";
  if ((ctx.ownerOpenId && senderOpenId === ctx.ownerOpenId.trim()) || hasId(senderOpenId, ctx.ownerOpenIds)) {
    return "owner";
  }
  if (ctx.requesterOpenIds !== undefined) {
    return hasId(senderOpenId, ctx.requesterOpenIds) ? "requester" : "unauthorized";
  }
  return chatMode !== "p2p" && ctx.allowUnlistedGroupRequesters !== false ? "requester" : "unauthorized";
}

function resolveEffectiveChatMode(event: FeishuInboundEvent, ctx: FeishuRouteContext): FeishuChatMode {
  if (ctx.chatMode) return ctx.chatMode;
  const meta: FeishuChatMetaInput = {
    chat_type: event.chatType ?? ctx.chatMeta?.chat_type ?? ctx.chatMeta?.chatType,
    chat_mode: event.chatMode ?? ctx.chatMeta?.chat_mode ?? ctx.chatMeta?.chatMode,
    group_message_type:
      event.groupMessageType ?? ctx.chatMeta?.group_message_type ?? ctx.chatMeta?.groupMessageType,
    recentSamples: ctx.chatMeta?.recentSamples ?? ctx.chatMeta?.recentMessages,
  };
  if (ctx.chatModeCache && event.chatId) {
    return ctx.chatModeCache.getOrClassify(
      event.chatId,
      meta,
      ctx.nowMs ?? event.timestampMs ?? Date.now(),
    );
  }
  return classifyFeishuChatMode(meta);
}

function lookupBoundThread(
  threadId: string,
  ctx: FeishuQuoteLookupContext,
): FeishuBoundThreadHit | undefined {
  const fromFn = ctx.boundThreadLookup?.(threadId);
  if (fromFn) return fromFn;
  if (!ctx.boundThreads) return undefined;
  const entry =
    ctx.boundThreads instanceof Map
      ? ctx.boundThreads.get(threadId)
      : (ctx.boundThreads as Readonly<Record<string, FeishuBoundThreadHit | string>>)[threadId];
  if (!entry) return undefined;
  return typeof entry === "string" ? { threadId, topicId: entry } : entry;
}

function detectMentionsSelf(event: FeishuInboundEvent, selfOpenId: string): boolean {
  if (event.mentionsSelf === true) return true;
  for (const m of event.mentions ?? []) {
    if (m.isSelf === true) return true;
    if (selfOpenId.length > 0 && (m.openId ?? m.id ?? "").trim() === selfOpenId) return true;
  }
  return false;
}

const BRACKET_EMOJI_RE = /^(?:\s*\[[^\[\]\s]{1,16}\]\s*)+$/;
const UNICODE_EMOJI_RE = /^[\s\p{Extended_Pictographic}\p{Emoji_Modifier}\u200D\uFE0E\uFE0F]+$/u;

function isPureEmojiOrStickerText(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (t.startsWith("/")) return false;
  return BRACKET_EMOJI_RE.test(t) || UNICODE_EMOJI_RE.test(t);
}

function isActionableMediaMessageType(messageType?: string | null): boolean {
  const msgType = normLower(messageType);
  return msgType === "image" || msgType === "file" || msgType === "media" || msgType === "audio" || msgType === "post";
}

function isNonActionableEvent(event: FeishuInboundEvent): boolean {
  if (event.isSystemEvent === true || normLower(event.senderType) === "system") return true;
  const msgType = normLower(event.messageType);
  if (msgType === "system" || msgType === "sticker") return true;
  if (isActionableMediaMessageType(msgType)) return false;
  const raw = (event.text ?? "").trim();
  if (!raw) return true;
  if (!event.mentionsSelf && (!event.mentions || event.mentions.length === 0)) {
    return isPureEmojiOrStickerText(raw);
  }
  return false;
}

function stripMentionPlaceholders(
  text: string,
  mentions: ReadonlyArray<FeishuMentionItem> | undefined,
  selfOpenId: string,
): string {
  let out = text;
  for (const m of mentions ?? []) {
    const isSelf =
      m.isSelf === true || (selfOpenId.length > 0 && (m.openId ?? m.id ?? "").trim() === selfOpenId);
    if (isSelf && m.key) out = out.split(m.key).join(" ");
  }
  return out.replace(/@_user_\d+/g, " ").replace(/\s+/g, " ");
}

const READ_ONLY_QUESTION_PREFIX =
  /^(为什么|为何|怎么查看|如何查看|解释|什么是|请问|帮我看看|查看一下|查一下|读一下|why\b|what\b|how to check\b|explain\b)/i;
const WRITE_INTENT_PATTERN =
  /(修改|改动|重构|删除|删掉|部署|发布|合并|提交|推送|重启|执行迁移|改配置|授权|新建|写入|改代码|修复并提交|\b(edit|modify|delete|remove|deploy|push|merge|commit|restart|migrate|write|apply|patch|create|update)\b)/i;

/** Classifies a group requester's message into read-only query vs mutating write request. */
export function classifyRequesterIntent(text: string): "read_only" | "write_request" {
  const trimmed = text.trim();
  if (!trimmed) return "read_only";
  if (READ_ONLY_QUESTION_PREFIX.test(trimmed) && !/(请|帮我)(修改|删除|部署|合并|推送|重启|写入)/.test(trimmed)) {
    return "read_only";
  }
  return WRITE_INTENT_PATTERN.test(trimmed) ? "write_request" : "read_only";
}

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

function prop(obj: unknown, key: string): unknown {
  return obj && typeof obj === "object" ? (obj as Record<string, unknown>)[key] : undefined;
}

/**
 * Classifies a Feishu chat into p2p / normal_group / topic_group using a 3-layer probe:
 * 1) p2p shortcut (0 API calls), 2) chat.get (chat_mode / group_message_type="thread"),
 * 3) 20-message sample where >=90% non-system items carry thread_id.
 */
export async function classifyChatMode(
  chatId: string,
  chatType: string | undefined,
  api: ChatModeProbeApi | undefined,
  cache: ChatModeCache,
  now = Date.now(),
): Promise<FeishuChatMode> {
  if (chatType === "p2p" || chatType === "private") return "p2p";
  const cached = cache.get(chatId, now);
  if (cached) return cached;
  if (!api?.chat?.get) return "normal_group";
  try {
    const chatRes = await api.chat.get({ path: { chat_id: chatId } });
    const data = prop(chatRes, "data") ?? chatRes;
    const chatMode = prop(data, "chat_mode");
    const groupMsgType = prop(data, "group_message_type");
    if (chatMode === "p2p") return cache.set(chatId, "p2p", now);
    if (chatMode === "topic" || groupMsgType === "thread") {
      return cache.set(chatId, "topic_group", now);
    }
    if (api.message?.list) {
      const listRes = await api.message.list({
        params: { container_id_type: "chat", container_id: chatId, page_size: 20, sort_type: "ByCreateTimeDesc" },
      });
      const items = prop(prop(listRes, "data"), "items");
      if (Array.isArray(items)) {
        const nonSystem = items.filter((item) => prop(item, "msg_type") !== "system");
        if (nonSystem.length >= 3) {
          const withThread = nonSystem.filter((item) => {
            const tid = prop(item, "thread_id");
            return typeof tid === "string" && tid.length > 0;
          }).length;
          if (withThread / nonSystem.length >= 0.9) {
            return cache.set(chatId, "topic_group", now);
          }
        }
      }
    }
    return cache.set(chatId, "normal_group", now);
  } catch {
    return "normal_group";
  }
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
  chatMode: FeishuChatMode | ChatContainerMode;
  messageId: string;
  rootId?: string;
  threadId?: string;
  quote: FeishuQuoteResolution;
}): EntityDecision {
  const { quote } = input;
  const hasQuoteAnchor =
    quote.tier === 1 || quote.tier === 2 || quote.matchKind === "cross_thread_quote";
  const resolvedRoot = quote.rootMessageId ?? quote.anchorMessageId ?? input.rootId ?? input.messageId;
  const resolvedThreadId = input.threadId ?? quote.threadId;

  if (input.chatMode === "p2p") {
    if (hasQuoteAnchor) {
      return {
        kind: "reuse_thread",
        rootMessageId: resolvedRoot,
        ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
        ...(quote.targetWorkId ? { workId: quote.targetWorkId } : {}),
        ...(quote.crossThreadQuoteId ? { crossThreadQuoteId: quote.crossThreadQuoteId } : {}),
      };
    }
    return { kind: "direct_chat" };
  }
  if (input.chatMode === "topic_group" || input.chatMode === "topic") {
    return {
      kind: "reuse_thread",
      rootMessageId: hasQuoteAnchor ? resolvedRoot : (input.rootId ?? input.messageId),
      ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
      ...(hasQuoteAnchor && quote.targetWorkId ? { workId: quote.targetWorkId } : {}),
    };
  }
  // Normal group mode
  if (quote.crossThreadQuoteId) {
    return {
      kind: "reuse_thread",
      rootMessageId: resolvedRoot,
      ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
      ...(quote.targetWorkId ? { workId: quote.targetWorkId } : {}),
      crossThreadQuoteId: quote.crossThreadQuoteId,
    };
  }
  if (quote.tier === 1 || quote.tier === 2) {
    return {
      kind: "reuse_thread",
      rootMessageId: resolvedRoot,
      ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
      ...(quote.targetWorkId ? { workId: quote.targetWorkId } : {}),
    };
  }
  return {
    kind: "reuse_thread",
    rootMessageId: input.rootId ?? input.messageId,
    ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
  };
}

import type { Database } from "bun:sqlite";
import {
  assertOkResponse,
  boundStreamingOutput,
  buildDecisionCard,
  buildReplyCard,
  buildSpawnRootCard,
  buildTurnStreamCard,
  cardReferenceContent,
  createCardEntity,
  executeCardKitProgressUpdate,
  splitCardChunks,
  toastResponse,
  updateCardEntity,
  type FeishuCardCallbackResponse,
} from "./feishu-cardkit";
import {
  assertValidFeishuReplyTo,
  classifyFeishuError,
  createNativeFeishuTransport,
  derivedUuid,
  field,
  isCardKitPermissionError,
  isSequenceMismatchError,
  missingAnchor,
  rawIdentity,
  receipt,
  receivedAt,
  replyAnchor,
  requiredString,
  type FeishuChannelConfig,
  type FeishuErrorKind,
  type FeishuSdkAction,
  type FeishuSdkMessage,
  type FeishuTransport,
  type FeishuTransportFactory,
} from "./feishu-helpers";
import { sanitizeOutboundCardPayload, stripPrivateLinesForOutbound } from "../proactive/privacy-strip";
import { FORM_SUBMIT_ANSWER, decodeFormAnswer, extractFormValue, stripSubmitButtonEcho } from "./feishu-forms";
import {
  buildFormAskCardV2,
  buildInlineChoiceCardV2,
  buildMutationReceiptCardV2,
  buildSecurityGateCardV2,
  type FormAskCardV2Input,
  type InlineChoiceCardV2Input,
  type MutationReceiptCardV2Input,
  type SecurityGateCardV2Input,
} from "./cards-v2";
import { loadFeishuConfig } from "./feishu-config";
import {
  formatInboundMediaContext,
  materializeFeishuInboundMedia,
} from "./feishu-inbound-media";
import {
  fetchFeishuHistoryMessagesWithUserOAuth,
  startFeishuOAuthAutoRefresh,
  type FeishuHistoryMessage,
  type FeishuOAuthAutoRefresher,
} from "./feishu-oauth";
import {
  buildOutboundDecisionCardV2,
  dispatchFeishuV2CardAction,
  handleFeishuV2MechanicalCommand,
  recordFeishuAmbientOrVipSignal,
  resolveStructuredOutboundCard,
} from "./feishu-v2-ops";
import { handleCliAskQuoteReply, resolveCardActionValue } from "./feishu-cli-ask";
import {
  createFeishuBoundThreadLookup,
  createFeishuOutboundLookup,
} from "./feishu-lookup";
import {
  FeishuVipDebounceBatcher,
} from "./feishu-vip-batcher";
import { executeSpawnTopicThread } from "./feishu-topic-spawn";
import {
  handleProactiveCardAction,
  resolveFeishuChannelOwnerIds,
} from "./feishu-proactive-action";
import {
  ChatModeCache,
  classifyChatMode,
  decideFeishuEntity,
  toChatContainerMode,
} from "./feishu-router";
import { spawnTopicThreadTx } from "./feishu-thread-tx";
import {
  adaptOutboundLedgerRow,
  createFeishuMessageRecallTransport,
  createFeishuRecallTransportFromClient,
  createFeishuTransportPortFromClient,
  createFeishuTransportPortFromConfig,
  extractFeishuInboundEvent,
  routeFeishuInboundV2,
  type FeishuRawClientLike,
  type RecallMessageTransport,
  type RouteFeishuInboundV2Context,
} from "./feishu-transport-adapter";
import type { OutboundLedgerEntry } from "./store";
import type {
  ChannelAdapter,
  ChannelAddress,
  ChannelEvent,
  ChannelMessage,
  DeliveryReceipt,
  ProgressMessage,
} from "./types";

export {
  assertValidFeishuReplyTo,
  classifyFeishuError,
  createFeishuMessageRecallTransport,
  createFeishuRecallTransportFromClient,
  createFeishuTransportPortFromClient,
  createFeishuTransportPortFromConfig,
  replyAnchor,
  routeFeishuInboundV2,
  type FeishuChannelConfig,
  type FeishuErrorKind,
  type FeishuRawClientLike,
  type FeishuTransport,
  type FeishuTransportFactory,
  type RecallMessageTransport,
  type RouteFeishuInboundV2Context,
};

function rawMessageId(response: unknown): string {
  assertOkResponse(response);
  return requiredString(field(field(response, "data"), "message_id"), "message_id");
}

export class FeishuChannel implements ChannelAdapter {
  readonly kind = "feishu";
  readonly capabilities = { update: true, actions: true, streamingProgress: true };
  readonly instanceId: string;
  private readonly transport: FeishuTransport;
  private accept: ((event: ChannelEvent) => Promise<void>) | null = null;
  private started = false;
  private cardkitPermissionWarned = false;
  private readonly proactiveCardQueues = new Map<string, Promise<unknown>>();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly chatModeCache = new ChatModeCache();
  private readonly vipBatcher: FeishuVipDebounceBatcher;
  private oauthRefresher: FeishuOAuthAutoRefresher | null = null;

  constructor(readonly config: FeishuChannelConfig) {
    this.instanceId = config.instanceId;
    const factory = config.createTransport ?? createNativeFeishuTransport;
    this.transport = factory(config);
    this.vipBatcher = new FeishuVipDebounceBatcher({
      debounceMs: config.vipDebounceMs,
      cooldownMs: config.vipCooldownMs,
      onFlush: async (envelope) => {
        const cfg = loadFeishuConfig(this.config.oauthConfigOptions);
        if (!cfg?.ownerOpenId && !cfg?.ownerChatId) return;
        await this.sendPrivateCardToOperator(
          cfg.ownerOpenId ?? "",
          "",
          envelope.chatId,
          envelope.card as unknown as Record<string, unknown>,
          envelope.fallbackText,
        ).catch((err) => {
          console.warn(
            "[feishu] VIP digest delivery failed:",
            err instanceof Error ? err.message : String(err),
          );
        });
      },
    });
  }

  async start(accept: (event: ChannelEvent) => Promise<void>): Promise<void> {
    if (this.started) throw new Error("feishu_channel_already_started");
    this.accept = accept;
    try {
      await this.transport.start({
        onMessage: (message) => this.handleMessage(message),
        onCardAction: (action) => this.handleAction(action),
      });
      this.started = true;
      this.startOAuthAutoRefreshIfConfigured();
    } catch (error) {
      this.accept = null;
      throw error;
    }
  }

  private async handleProactiveAction(
    action: FeishuSdkAction,
    requested: Record<string, unknown>,
  ): Promise<FeishuCardCallbackResponse> {
    return handleProactiveCardAction(
      {
        instanceId: this.instanceId,
        config: this.config,
        client: this.transport.client,
        accept: this.accept,
        sendPlainCardOrFallback: (address, replyTo, card, fallbackText, uuid) =>
          this.sendPlainCardOrFallback(address, replyTo, card, fallbackText, uuid),
        enqueueProactiveCardUpdate: (messageId, task) =>
          this.enqueueProactiveCardUpdate(messageId, task),
        trackBackground: (task) => this.trackBackground(task),
        withSequenceRetry: (nextSeq, op) => this.withSequenceRetry(nextSeq, op),
      },
      action,
      requested,
    );
  }

  async addReaction(messageId: string, emojiType: string): Promise<string> {
    const res = await this.transport.client.im.v1.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emojiType } },
    });
    assertOkResponse(res);
    const rid = field(field(res, "data"), "reaction_id") ?? field(res, "reaction_id");
    return requiredString(rid, "reaction_id");
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    const res = await this.transport.client.im.v1.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    });
    assertOkResponse(res);
  }

  async flushBackgroundTasks(): Promise<void> {
    while (this.backgroundTasks.size > 0) {
      await Promise.allSettled([...this.backgroundTasks]);
    }
  }

  private enqueueProactiveCardUpdate<T>(messageId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.proactiveCardQueues.get(messageId) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(fn);
    this.proactiveCardQueues.set(messageId, pending);
    return pending.finally(() => {
      if (this.proactiveCardQueues.get(messageId) === pending) {
        this.proactiveCardQueues.delete(messageId);
      }
    });
  }

  private trackBackground(task: Promise<void>): void {
    this.backgroundTasks.add(task);
    void task.finally(() => {
      this.backgroundTasks.delete(task);
    });
  }

  private warnCardkitPermissionOnce(error: unknown): void {
    if (this.cardkitPermissionWarned) return;
    this.cardkitPermissionWarned = true;
    const classified = classifyFeishuError(error);
    console.warn(
      `[feishu] cardkit:card:write permission missing (${classified.code}); downgrading plain reply to im.v1`,
    );
  }

  private async withSequenceRetry<T>(
    nextSeq: () => number,
    fn: (seq: number) => Promise<T>,
    maxRetries = 2,
  ): Promise<{ result: T; seq: number }> {
    for (let attempt = 0; ; attempt++) {
      const seq = nextSeq();
      try {
        return { result: await fn(seq), seq };
      } catch (error) {
        if (attempt < maxRetries && isSequenceMismatchError(error)) continue;
        throw error;
      }
    }
  }

  private async sendPlainCardOrFallback(
    address: ChannelAddress,
    replyTo: string | undefined,
    card: Record<string, unknown>,
    fallbackText: string,
    uuid: string | undefined,
  ): Promise<{ messageId: string; cardId?: string }> {
    const sanitized = sanitizeOutboundCardPayload(card);
    if (!sanitized.ok) throw new Error(sanitized.error);
    card = sanitized.card;
    fallbackText = stripPrivateLinesForOutbound(fallbackText) || "Overload 通知";
    try {
      return await this.sendCardEntity(address, replyTo, card, uuid);
    } catch (error) {
      if (isCardKitPermissionError(error)) {
        this.warnCardkitPermissionOnce(error);
        try {
          const messageId = await this.rawSend(
            address,
            replyTo,
            "interactive",
            JSON.stringify(card),
            derivedUuid(uuid, "-i"),
          );
          return { messageId };
        } catch (patchErr) {
          if (classifyFeishuError(patchErr).kind !== "format_error") throw patchErr;
        }
      } else if (classifyFeishuError(error).kind !== "format_error") {
        throw error;
      }
      const messageId = await this.rawSend(
        address,
        replyTo,
        "text",
        JSON.stringify({ text: fallbackText }),
        derivedUuid(uuid, "-t"),
      );
      return { messageId };
    }
  }

  private startOAuthAutoRefreshIfConfigured(): void {
    if (this.config.enableOAuthAutoRefresh === false) return;
    if (this.oauthRefresher) return;
    const cfg = loadFeishuConfig(this.config.oauthConfigOptions);
    const shouldStart =
      Boolean(this.config.oauthRefreshFn) ||
      Boolean(cfg?.oauth?.refreshToken);
    if (!shouldStart) return;
    this.oauthRefresher = startFeishuOAuthAutoRefresh({
      configOptions: this.config.oauthConfigOptions,
      intervalMs: this.config.oauthRefreshIntervalMs,
      fetchImpl: this.config.oauthFetchImpl,
      refreshFn: this.config.oauthRefreshFn,
      runImmediately: true,
    });
  }

  private async sendPrivateCardToOperator(
    operatorOpenId: string,
    tenantId: string,
    excludeChatId: string,
    card: Record<string, unknown>,
    fallbackText: string,
  ): Promise<boolean> {
    const cfg = loadFeishuConfig(this.config.oauthConfigOptions);
    if (cfg?.ownerChatId && cfg.ownerChatId !== excludeChatId) {
      await this.sendPlainCardOrFallback(
        { instanceId: this.instanceId, tenantId, chatId: cfg.ownerChatId },
        undefined,
        card,
        fallbackText,
        undefined,
      );
      return true;
    }
    try {
      const cardId = await createCardEntity(this.transport.client.cardkit.v1, card);
      const res = await this.transport.client.im.v1.message.create({
        params: { receive_id_type: "open_id" },
        data: {
          receive_id: operatorOpenId,
          msg_type: "interactive",
          content: cardReferenceContent(cardId),
        },
      });
      assertOkResponse(res);
      return true;
    } catch (error) {
      if (isCardKitPermissionError(error)) {
        this.warnCardkitPermissionOnce(error);
        const res = await this.transport.client.im.v1.message.create({
          params: { receive_id_type: "open_id" },
          data: {
            receive_id: operatorOpenId,
            msg_type: "interactive",
            content: JSON.stringify(card),
          },
        });
        assertOkResponse(res);
        return true;
      }
      return false;
    }
  }

  async fetchChatHistory(
    chatId: string,
    opts?: { pageSize?: number; startTimeSec?: number; endTimeSec?: number },
  ): Promise<{ ok: true; messages: FeishuHistoryMessage[] } | { ok: false; reason: string }> {
    return fetchFeishuHistoryMessagesWithUserOAuth({
      chatId,
      pageSize: opts?.pageSize,
      startTimeSec: opts?.startTimeSec,
      endTimeSec: opts?.endTimeSec,
      configOptions: this.config.oauthConfigOptions,
      fetchImpl: this.config.oauthFetchImpl,
      refreshFn: this.config.oauthRefreshFn,
    });
  }

  async stop(): Promise<void> {
    this.vipBatcher.stop();
    this.oauthRefresher?.stop();
    this.oauthRefresher = null;
    await this.flushBackgroundTasks();
    this.accept = null;
    if (this.started) {
      this.started = false;
      await this.transport.stop();
    }
  }

  private async sendCardEntity(
    address: ChannelAddress,
    replyTo: string | undefined,
    card: Record<string, unknown>,
    uuid: string | undefined,
  ): Promise<{ messageId: string; cardId: string }> {
    const cardId = await createCardEntity(this.transport.client.cardkit.v1, card);
    const messageId = await this.rawSend(
      address,
      replyTo,
      "interactive",
      cardReferenceContent(cardId),
      uuid,
    );
    return { messageId, cardId };
  }

  private async handleMessage(message: FeishuSdkMessage): Promise<void> {
    if (!this.accept) return;
    const identity = rawIdentity(message.raw, message.messageId);
    const chatId = requiredString(message.chatId, "chat");
    const chatMode = await classifyChatMode(
      chatId,
      message.chatType,
      this.transport.client.im.v1,
      this.chatModeCache,
    );
    const chatContainerMode = toChatContainerMode(chatMode);
    const lookupOutbound = createFeishuOutboundLookup(this.config);
    const lookupBoundThread = createFeishuBoundThreadLookup(this.config);
    const ownerOpenIds = resolveFeishuChannelOwnerIds({
      appId: this.config.appId,
      instanceId: this.instanceId,
      tenantId: identity.tenantId,
      chatId,
    });
    const inboundEvent = extractFeishuInboundEvent(message, identity.eventId, chatId);
    const decision = routeFeishuInboundV2(inboundEvent, {
      selfOpenId: this.config.botOpenId ?? "",
      chatMode,
      chatModeCache: this.chatModeCache,
      ...(ownerOpenIds.length ? { ownerOpenIds } : {}),
      followOpenIds: this.config.followOpenIds,
      ambientWake: this.config.ambientWake,
      boundThreadLookup: (tid) => lookupBoundThread(tid),
      ledgerLookup: (id) => adaptOutboundLedgerRow(lookupOutbound(id)),
    });
    if (decision.kind === "ignore") {
      return;
    }
    if (decision.kind === "ambient_observe" || decision.kind === "vip_follow_signal") {
      recordFeishuAmbientOrVipSignal({
        config: this.config,
        message,
        chatId,
        chatMode,
        kind: decision.kind,
        text: decision.text,
      });
      if (decision.kind === "vip_follow_signal") {
        this.vipBatcher.enqueue({
          chatId,
          senderOpenId: decision.senderOpenId,
          messageId: message.messageId,
          text: decision.text,
          occurredAtMs: receivedAt(message.createTime),
          ...(message.threadId ? { threadId: message.threadId } : {}),
          ...(message.rootId ? { rootId: message.rootId } : {}),
        });
      }
      return;
    }
    if (
      decision.kind === "mechanical_command" &&
      (await handleFeishuV2MechanicalCommand({
        instanceId: this.instanceId,
        config: this.config,
        command: decision.command,
        message,
        chatId,
        tenantId: identity.tenantId,
        eventId: identity.eventId,
        sendCard: (addr, replyTo, card, fallback) =>
          this.sendPlainCardOrFallback(addr, replyTo, card, fallback, undefined),
        sendPrivateCard: (operatorOpenId, card, fallback) =>
          this.sendPrivateCardToOperator(operatorOpenId, identity.tenantId, chatId, card, fallback),
      }))
    ) {
      return;
    }
    if (decision.kind === "reject_unauthorized") {
      const rejectAddr: ChannelAddress = {
        instanceId: this.instanceId,
        tenantId: identity.tenantId,
        chatId,
        ...(message.rootId ? { rootMessageId: message.rootId } : {}),
        ...(message.threadId ? { threadId: message.threadId } : {}),
      };
      const rejectTarget = message.rootId ?? message.messageId;
      const notice =
        decision.reason === "command_owner_mismatch"
          ? "仅会话 Owner 可以执行该命令。"
          : "此会话尚未获得 Overload 执行授权，消息未提交给 Agent。请联系操作员配置访问权限。";
      await this.sendPlainCardOrFallback(rejectAddr, rejectTarget, buildReplyCard(notice), notice, undefined);
      return;
    }
    const entity = decideFeishuEntity({
      chatMode,
      messageId: message.messageId,
      rootId: message.rootId,
      threadId: message.threadId,
      quote: decision.quote,
    });
    const rootMessageId = entity.rootMessageId;
    const threadId = entity.threadId;
    const address: ChannelAddress = {
      instanceId: this.instanceId,
      tenantId: identity.tenantId,
      chatId,
      ...(rootMessageId ? { rootMessageId } : {}),
      ...(threadId ? { threadId } : {}),
    };
    const replyTarget = rootMessageId ?? message.messageId;
    const materializedMedia = await materializeFeishuInboundMedia({
      client: this.transport.client,
      message,
      workspaceDir: this.config.workspaceDir,
      inboundMediaDir: this.config.inboundMediaDir,
    });
    const mediaContext = formatInboundMediaContext(materializedMedia);
    const baseText = typeof message.content === "string" ? message.content.trim() : "";
    const effectiveText = mediaContext
      ? baseText
        ? `${baseText}\n\n${mediaContext}`
        : mediaContext
      : requiredString(message.content, "content");
    if (await handleCliAskQuoteReply({ config: this.config, instanceId: this.instanceId, tenantId: identity.tenantId, chatId, address, message, inboundEvent, replyTarget, text: effectiveText, receivedAtMs: receivedAt(message.createTime), addReaction: (mid, emoji) => this.addReaction(mid, emoji), sendNotice: (addr, r, card, fb) => this.sendPlainCardOrFallback(addr, r, card, fb, undefined) })) return;
    try {
      await this.accept({
        kind: "message",
        eventId: identity.eventId,
        identity: {
          instanceId: this.instanceId,
          tenantId: identity.tenantId,
          userId: requiredString(message.senderId, "sender"),
        },
        address,
        messageId: requiredString(message.messageId, "message"),
        text: effectiveText,
        receivedAt: receivedAt(message.createTime),
        chatMode: chatContainerMode,
        ...(entity.kind === "reuse_thread" && entity.workId ? { quotedWorkId: entity.workId } : {}),
        ...(entity.kind === "reuse_thread" && entity.crossThreadQuoteId ? { crossThreadQuoteId: entity.crossThreadQuoteId } : {}),
      });
    } catch (error) {
      if (error instanceof Error && error.message === "unauthorized_channel_identity") {
        const notice = "此会话尚未获得 Overload 执行授权，消息未提交给 Agent。请联系操作员配置访问权限。";
        await this.sendPlainCardOrFallback(address, replyTarget, buildReplyCard(notice), notice, undefined);
        return;
      }
      if (error instanceof Error && error.message === "command_owner_mismatch") {
        const notice = "仅会话 Owner 可以执行该命令。";
        await this.sendPlainCardOrFallback(address, replyTarget, buildReplyCard(notice), notice, undefined);
        return;
      }
      throw error;
    }
  }

  private async handleAction(action: FeishuSdkAction): Promise<FeishuCardCallbackResponse | void> {
    if (!this.accept) return;
    const value = resolveCardActionValue(this.config.db, action);
    if (!value) return;
    if (value.kind === "proactive_action") {
      // Serialize the synchronous read/choose/update flow per card so concurrent updates
      // cannot overwrite one another with an older projection.
      return await this.enqueueProactiveCardUpdate(action.messageId, () =>
        this.handleProactiveAction(action, value),
      );
    }
    const identity = rawIdentity(
      action.raw,
      `card:${action.messageId}:${action.operator.openId}:${JSON.stringify(action.action.value)}`,
    );
    if (value.kind === "light_choice") {
      const chosen = requiredString(value.answer, "answer");
      const rootMessageId = typeof value.rootMessageId === "string" && value.rootMessageId ? value.rootMessageId : undefined;
      const threadId = typeof value.threadId === "string" && value.threadId ? value.threadId : undefined;
      await this.accept({
        kind: "message",
        eventId: identity.eventId,
        identity: { instanceId: this.instanceId, tenantId: identity.tenantId, userId: requiredString(action.operator.openId, "operator") },
        address: {
          instanceId: this.instanceId,
          tenantId: identity.tenantId,
          chatId: requiredString(action.chatId, "chat"),
          ...(rootMessageId ? { rootMessageId } : {}),
          ...(threadId ? { threadId } : {}),
        },
        messageId: requiredString(action.messageId, "message"),
        text: chosen,
        receivedAt: Date.now(),
      });
      return toastResponse("success", `已选择：${chosen.slice(0, 32)}`);
    }
    const v2ActionResult = await dispatchFeishuV2CardAction({
      instanceId: this.instanceId,
      config: this.config,
      client: this.transport.client,
      accept: this.accept,
      sendCard: (addr, replyTo, card, fallback) =>
        this.sendPlainCardOrFallback(addr, replyTo, card, fallback, undefined),
      trackBackground: (task) => this.trackBackground(task),
      action,
      value,
      identity,
    });
    if (v2ActionResult) return v2ActionResult;
    const itemId = requiredString(value.itemId, "item_id");
    const revision = value.revision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision))
      throw new Error("invalid_feishu_revision");
    const rawAnswer = requiredString(value.answer, "answer");
    let answer = rawAnswer;
    let formValue: Record<string, unknown> | undefined;
    if (rawAnswer === FORM_SUBMIT_ANSWER) {
      const rawFormValue = extractFormValue(action.raw) ?? extractFormValue(action);
      formValue = rawFormValue ? stripSubmitButtonEcho(rawFormValue) : undefined;
      const decoded = formValue ? decodeFormAnswer(formValue) : null;
      if (!decoded || !formValue) {
        return toastResponse("warning", "请填写内容后再提交。");
      }
      answer = decoded;
    }
    const threadId = typeof value.threadId === "string" && value.threadId ? value.threadId : undefined;
    const rootMessageId =
      typeof value.rootMessageId === "string" && value.rootMessageId ? value.rootMessageId : undefined;
    try {
      await this.accept({
        kind: "decision",
        eventId: identity.eventId,
        identity: {
          instanceId: this.instanceId,
          tenantId: identity.tenantId,
          userId: requiredString(action.operator.openId, "operator"),
        },
        address: {
          instanceId: this.instanceId,
          tenantId: identity.tenantId,
          chatId: requiredString(action.chatId, "chat"),
          ...(rootMessageId ? { rootMessageId } : {}),
          ...(threadId ? { threadId } : {}),
        },
        messageId: requiredString(action.messageId, "message"),
        itemId,
        revision,
        ...(typeof value.materialFingerprint === "string"
          ? { materialFingerprint: value.materialFingerprint }
          : {}),
        answer,
        ...(formValue ? { formValue } : {}),
        receivedAt: Date.now(),
      });
      return toastResponse("success", "决定已提交，正在处理…");
    } catch (error) {
      if (error instanceof Error && error.message === "decision_owner_mismatch") {
        return toastResponse("warning", "仅会话 Owner 可以提交决定。");
      }
      if (
        error instanceof Error &&
        (error.message === "stale_decision" ||
          error.message === "stale attention revision" ||
          error.message === "target_version_mismatch" ||
          error.message === "decision_material_unavailable")
      ) {
        return toastResponse("warning", "该决定已更新或失效，请刷新后查看当前状态。");
      }
      if (
        error instanceof Error &&
        (error.message === "already_consumed" ||
          error.message === "expired" ||
          error.message === "owner_conflict")
      ) {
        return toastResponse(
          "info",
          error.message === "already_consumed"
            ? "该决定已在其他入口被记录，本次回答不会重复生效；卡片显示的是当前状态。"
            : error.message === "expired"
              ? "该决定已过期，本次回答不会生效；请刷新后查看当前状态。"
              : "该决定由其他入口的所有者持有，本次回答不会生效；请刷新后查看当前状态。",
        );
      }
      throw error;
    }
  }

  async send(message: ChannelMessage): Promise<DeliveryReceipt> {
    const client = this.transport.client;
    message = { ...message, text: stripPrivateLinesForOutbound(message.text) };
    if (!message.decision && !(message as ChannelMessage & { card?: unknown }).card && !message.text.trim()) {
      return { state: "failed", reason: "empty_after_privacy_strip" };
    }
    try {
      assertValidFeishuReplyTo(message.replyTo);
      const structuredCard = message.decision ? null : resolveStructuredOutboundCard(message);
      if (message.replaceMessageId) {
        try {
          if (structuredCard) {
            const cardJson = structuredCard.card as unknown as Record<string, unknown>;
            if (message.replaceCardId) {
              let localSeq = message.replaceCardSequence ?? 0;
              const nextSeq = message.allocateSequence ?? (() => ++localSeq);
              const { seq } = await this.withSequenceRetry(nextSeq, (s) =>
                updateCardEntity(
                  client.cardkit.v1,
                  message.replaceCardId!,
                  cardJson,
                  s,
                  derivedUuid(message.deliveryUuid, `-s${s}`),
                ),
              );
              return { state: "sent", messageId: message.replaceMessageId, cardId: message.replaceCardId, cardSequence: seq };
            }
            const patchRes = await client.im.v1.message.patch({
              path: { message_id: message.replaceMessageId },
              data: { content: JSON.stringify(cardJson) },
            });
            assertOkResponse(patchRes);
            return { state: "sent", messageId: message.replaceMessageId };
          }
          if (message.decision) {
            const cardJson = buildOutboundDecisionCardV2(message) ?? buildDecisionCard(message);
            if (message.replaceCardId) {
              let localSeq = message.replaceCardSequence ?? 0;
              const nextSeq = message.allocateSequence ?? (() => ++localSeq);
              const { seq } = await this.withSequenceRetry(nextSeq, (s) =>
                updateCardEntity(
                  client.cardkit.v1,
                  message.replaceCardId!,
                  cardJson,
                  s,
                  derivedUuid(message.deliveryUuid, `-s${s}`),
                ),
              );
              return {
                state: "sent",
                messageId: message.replaceMessageId,
                cardId: message.replaceCardId,
                cardSequence: seq,
              };
            }
            const patchRes = await client.im.v1.message.patch({
              path: { message_id: message.replaceMessageId },
              data: { content: JSON.stringify(cardJson) },
            });
            assertOkResponse(patchRes);
            return { state: "sent", messageId: message.replaceMessageId };
          }
          if (message.replaceCardId) {
            let localSeq = message.replaceCardSequence ?? 0;
            const nextSeq = message.allocateSequence ?? (() => ++localSeq);
            const { seq } = await this.withSequenceRetry(nextSeq, (s) =>
              updateCardEntity(
                client.cardkit.v1,
                message.replaceCardId!,
                buildReplyCard(message.text),
                s,
                derivedUuid(message.deliveryUuid, `-s${s}`),
              ),
            );
            return {
              state: "sent",
              messageId: message.replaceMessageId,
              cardId: message.replaceCardId,
              cardSequence: seq,
            };
          }
          const patchRes = await client.im.v1.message.patch({
            path: { message_id: message.replaceMessageId },
            data: { content: JSON.stringify(buildReplyCard(message.text)) },
          });
          assertOkResponse(patchRes);
          return { state: "sent", messageId: message.replaceMessageId };
        } catch (error) {
          if (
            !missingAnchor(error) ||
            message.decision?.state.startsWith("open") ||
            !message.terminal ||
            message.importance !== "important"
          )
            throw error;
        }
      }

      const fresh = Boolean(message.replaceMessageId);
      const replyTo = fresh ? undefined : (replyAnchor(message.address) ?? message.replyTo);
      const uuid = message.deliveryUuid;
      if (message.decision) {
        const cardJson = buildOutboundDecisionCardV2(message) ?? buildDecisionCard(message);
        try {
          const sent = await this.sendCardEntity(message.address, replyTo, cardJson, uuid);
          return { state: "sent", messageId: sent.messageId, cardId: sent.cardId, cardSequence: 0 };
        } catch (error) {
          if (!isCardKitPermissionError(error)) throw error;
          this.warnCardkitPermissionOnce(error);
          const messageId = await this.rawSend(
            message.address,
            replyTo,
            "interactive",
            JSON.stringify(cardJson),
            derivedUuid(uuid, "-i"),
          );
          return { state: "sent", messageId };
        }
      }

      if (structuredCard) {
        const sent = await this.sendPlainCardOrFallback(
          message.address,
          replyTo,
          structuredCard.card as unknown as Record<string, unknown>,
          structuredCard.fallbackText,
          uuid,
        );
        return {
          state: "sent",
          messageId: sent.messageId,
          ...(sent.cardId ? { cardId: sent.cardId, cardSequence: 0 } : {}),
        };
      }

      let first: string | undefined;
      let firstCardId: string | undefined;
      for (const [index, chunk] of splitCardChunks(message.text).entries()) {
        const chunkUuid = index ? derivedUuid(uuid, "-" + index) : uuid;
        const sent = await this.sendPlainCardOrFallback(
          message.address,
          replyTo,
          buildReplyCard(chunk),
          chunk,
          chunkUuid,
        );
        first ??= sent.messageId;
        if (sent.cardId) firstCardId ??= sent.cardId;
      }
      return {
        state: "sent",
        messageId: first!,
        ...(firstCardId ? { cardId: firstCardId, cardSequence: 0 } : {}),
      };
    } catch (error) {
      return receipt(error);
    }
  }

  private async rawSend(
    address: ChannelAddress,
    replyTo: string | undefined,
    msgType: string,
    content: string,
    uuid: string | undefined,
  ): Promise<string> {
    assertValidFeishuReplyTo(replyTo);
    const api = this.transport.client.im.v1.message;
    const dedupe = uuid ? { uuid } : {};
    if (replyTo) {
      try {
        return rawMessageId(
          await api.reply({
            path: { message_id: replyTo },
            data: { msg_type: msgType, content, reply_in_thread: true, ...dedupe },
          }),
        );
      } catch (error) {
        if (!missingAnchor(error)) throw error;
      }
    }
    return rawMessageId(
      await api.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: address.chatId, msg_type: msgType, content, ...dedupe },
      }),
    );
  }

  /**
   * Creates a CardKit 2.0 streaming progress card with a stable deliveryUuid.
   * No anchor fallback and no hidden retry here: an unknown result must never spawn a duplicate card.
   */
  async createProgress(message: ProgressMessage): Promise<DeliveryReceipt> {
    const client = this.transport.client;
    const api = client.im.v1.message;
    const boundedOutput = !message.terminal ? boundStreamingOutput(message.outputText) : message.outputText;
    const cardJson = buildTurnStreamCard({
      title: message.title,
      statusText: message.text,
      outputText: boundedOutput,
      state: message.state,
      streaming: !message.terminal,
      reviewUrl: message.reviewUrl,
    });
    const root = replyAnchor(message.address);
    try {
      const cardId = await createCardEntity(client.cardkit.v1, cardJson);
      const content = cardReferenceContent(cardId);
      const response = root
        ? await api.reply({
            path: { message_id: root },
            data: {
              msg_type: "interactive",
              content,
              reply_in_thread: true,
              uuid: message.deliveryUuid,
            },
          })
        : await api.create({
            params: { receive_id_type: "chat_id" },
            data: {
              receive_id: message.address.chatId,
              msg_type: "interactive",
              content,
              uuid: message.deliveryUuid,
            },
          });
      return { state: "sent", messageId: rawMessageId(response), cardId, cardSequence: 0 };
    } catch (error) {
      return receipt(error);
    }
  }

  async spawnTopicThread(
    address: Pick<ChannelAddress, "instanceId" | "tenantId" | "chatId">,
    opts: {
      label: string;
      sourceBriefId?: string;
      cwd?: string;
      promptText: string;
      uuid: string;
      workId?: string;
      db?: Database;
      topicId?: string;
      guardrails?: ReadonlyArray<string>;
      recordLedger?: (entry: OutboundLedgerEntry) => void;
      onInitThread?: (rootMessageId: string) => Promise<void>;
    },
  ): Promise<{ rootMessageId: string; threadId?: string }> {
    return executeSpawnTopicThread(this.transport.client, this.config, address, opts);
  }

  async sendSecurityGateCard(
    address: ChannelAddress,
    input: SecurityGateCardV2Input,
    opts?: { replyTo?: string; uuid?: string },
  ): Promise<DeliveryReceipt> {
    try {
      const card = buildSecurityGateCardV2(input);
      const sent = await this.sendPlainCardOrFallback(
        address,
        opts?.replyTo ?? replyAnchor(address),
        card as unknown as Record<string, unknown>,
        `安全门禁审批：${input.title}`,
        opts?.uuid,
      );
      return { state: "sent", messageId: sent.messageId, ...(sent.cardId ? { cardId: sent.cardId, cardSequence: 0 } : {}) };
    } catch (error) {
      return receipt(error);
    }
  }

  async sendMutationReceiptCard(
    address: ChannelAddress,
    input: MutationReceiptCardV2Input,
    opts?: { replyTo?: string; uuid?: string },
  ): Promise<DeliveryReceipt> {
    try {
      const card = buildMutationReceiptCardV2(input);
      const sent = await this.sendPlainCardOrFallback(
        address,
        opts?.replyTo ?? replyAnchor(address),
        card as unknown as Record<string, unknown>,
        `变更回执：${input.resourceLabel} — ${input.summary}`,
        opts?.uuid,
      );
      return { state: "sent", messageId: sent.messageId, ...(sent.cardId ? { cardId: sent.cardId, cardSequence: 0 } : {}) };
    } catch (error) {
      return receipt(error);
    }
  }

  async sendInlineChoiceCard(
    address: ChannelAddress,
    input: InlineChoiceCardV2Input,
    opts?: { replyTo?: string; uuid?: string },
  ): Promise<DeliveryReceipt> {
    try {
      const card = buildInlineChoiceCardV2(input);
      const sent = await this.sendPlainCardOrFallback(
        address,
        opts?.replyTo ?? replyAnchor(address),
        card as unknown as Record<string, unknown>,
        `快速选择：${input.title}`,
        opts?.uuid,
      );
      return { state: "sent", messageId: sent.messageId, ...(sent.cardId ? { cardId: sent.cardId, cardSequence: 0 } : {}) };
    } catch (error) {
      return receipt(error);
    }
  }

  async sendFormAskCard(
    address: ChannelAddress,
    input: FormAskCardV2Input,
    opts?: { replyTo?: string; uuid?: string },
  ): Promise<DeliveryReceipt> {
    try {
      const card = buildFormAskCardV2(input);
      const sent = await this.sendPlainCardOrFallback(
        address,
        opts?.replyTo ?? replyAnchor(address),
        card as unknown as Record<string, unknown>,
        `需要你的决策：${input.title}`,
        opts?.uuid,
      );
      return { state: "sent", messageId: sent.messageId, ...(sent.cardId ? { cardId: sent.cardId, cardSequence: 0 } : {}) };
    } catch (error) {
      return receipt(error);
    }
  }

    async updateProgress(messageId: string, message: ProgressMessage): Promise<DeliveryReceipt> {
    const client = this.transport.client;
    try {
      if (message.cardId) {
        return await executeCardKitProgressUpdate(client.cardkit.v1, messageId, message, (nextSeq, fn) =>
          this.withSequenceRetry(nextSeq, fn),
        );
      }
      const response = await client.im.v1.message.patch({
        path: { message_id: messageId },
        data: {
          content: JSON.stringify(
            buildTurnStreamCard({
              title: message.title,
              statusText: message.text,
              outputText: message.outputText,
              state: message.state,
              streaming: false,
              reviewUrl: message.reviewUrl,
            }),
          ),
        },
      });
      assertOkResponse(response);
      return { state: "sent", messageId };
    } catch (error) {
      return receipt(error);
    }
  }
}

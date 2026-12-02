import { readFileSync } from "node:fs";
import { ProactiveStore } from "../proactive/store";
import { loadProactiveConfig } from "../proactive/types";
import {
  assertOkResponse,
  boundStreamingOutput,
  buildDecisionCard,
  buildReplyCard,
  buildSpawnRootCard,
  buildTurnStreamCard,
  CARDKIT_MAX_CONTENT_BYTES,
  cardReferenceContent,
  closeCardStreaming,
  createCardEntity,
  OVERFLOW_NOTICE,
  PROGRESS_STATUS_ELEMENT_ID,
  reopenCardStreaming,
  REPLY_CONTENT_ELEMENT_ID,
  splitCardChunks,
  streamCardElementContent,
  summarizeText,
  toastResponse,
  updateCardEntity,
  utf8ByteLength,
  type FeishuCardCallbackResponse,
} from "./feishu-cardkit";
import {
  actionValue,
  assertValidFeishuReplyTo,
  classifyFeishuError,
  createNativeFeishuTransport,
  derivedUuid,
  field,
  isCardKitPermissionError,
  isSequenceMismatchError,
  isStreamingClosedError,
  isStreamingTimeoutError,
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
import { FORM_SUBMIT_ANSWER, decodeFormAnswer, extractFormValue } from "./feishu-forms";
import { handleProactiveCardAction } from "./feishu-proactive-action";
import { decideFeishuRoute } from "./feishu-route";
import { ChatModeCache, classifyChatMode, decideFeishuEntity, resolveFeishuQuote } from "./feishu-topology";
import { lookupOutboundMessage, type OutboundLedgerEntry } from "./store";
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
  replyAnchor,
  type FeishuChannelConfig,
  type FeishuErrorKind,
  type FeishuTransport,
  type FeishuTransportFactory,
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

  constructor(readonly config: FeishuChannelConfig) {
    this.instanceId = config.instanceId;
    const factory = config.createTransport ?? createNativeFeishuTransport;
    this.transport = factory(config);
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

  async stop(): Promise<void> {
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
    // Support both nested raw envelopes (raw.event.message) and EventDispatcher flattened payloads (raw.message).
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
    const chatId = requiredString(message.chatId, "chat");
    const chatMode = await classifyChatMode(
      chatId,
      message.chatType,
      this.transport.client.im.v1,
      this.chatModeCache,
    );
    const lookupOutbound =
      this.config.lookupOutbound ??
      ((id: string) => {
        try {
          const cfg = loadProactiveConfig(this.config.proactiveStateDir, { controlPath: this.config.controlPath });
          const store = new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath });
          try {
            return lookupOutboundMessage(store.database, id);
          } finally {
            store.close();
          }
        } catch {
          return null;
        }
      });
    const quoteTrace = resolveFeishuQuote({
      chatMode,
      rootId: message.rootId,
      parentId,
      threadId: message.threadId,
      quotedSenderType,
      quotedSenderId,
      botOpenId: this.config.botOpenId,
      lookupOutbound,
    });
    if (quoteTrace.kind === "foreign_bot") return;
    const inKnownThread = (quoteTrace.kind === "in_thread" || quoteTrace.kind === "cross_thread") && quoteTrace.fromLedger;
    const route = decideFeishuRoute({
      chatMode,
      senderType,
      senderId: message.senderId,
      botOpenId: this.config.botOpenId,
      mentionedBot: message.mentionedBot,
      inKnownThread,
      ambientWake: this.config.ambientWake,
      followOpenIds: this.config.followOpenIds ? new Set(this.config.followOpenIds) : undefined,
      text: message.content ?? "",
    });
    if (route.action === "ignore") return;
    const entity = decideFeishuEntity({
      chatMode,
      messageId: message.messageId,
      rootId: message.rootId,
      threadId: message.threadId,
      quoteTrace,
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
        text: requiredString(message.content, "content"),
        receivedAt: receivedAt(message.createTime),
        chatMode,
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
    const value = actionValue(action.action.value);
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
    if (value.kind === "undo_action") {
      const token = requiredString(value.undoToken, "undo_token");
      const authFile = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
      if (authFile) {
        let allowed = false;
        try {
          const rows = JSON.parse(readFileSync(authFile, "utf8")) as Array<{ appId?: string; instanceId?: string; tenantId?: string; userId?: string; chatId?: string; role?: string }>;
          allowed = rows.some((r) => r.appId === this.config.appId && r.instanceId === this.instanceId && r.tenantId === identity.tenantId && r.userId === action.operator.openId && r.chatId === action.chatId && (r.role === undefined || r.role === "owner"));
        } catch { allowed = false; }
        if (!allowed) return toastResponse("warning", "仅会话 Owner 可以撤销此操作。");
      }
      const result = this.config.executeUndo ? this.config.executeUndo(token) : { ok: false, summary: "撤销能力未配置。" };
      if (result.ok) {
        await this.transport.client.im.v1.message.patch({
          path: { message_id: action.messageId },
          data: {
            content: JSON.stringify({
              schema: "2.0",
              config: { wide_screen_mode: true, update_multi: true },
              header: { title: { tag: "plain_text", content: "已撤销" }, template: "grey" },
              body: { elements: [{ tag: "markdown", content: result.summary }] },
            }),
          },
        }).catch(() => {});
      }
      return toastResponse(result.ok ? "success" : "warning", result.summary);
    }
    const itemId = requiredString(value.itemId, "item_id");
    const revision = value.revision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision))
      throw new Error("invalid_feishu_revision");
    const rawAnswer = requiredString(value.answer, "answer");
    let answer = rawAnswer;
    let formValue: Record<string, unknown> | undefined;
    if (rawAnswer === FORM_SUBMIT_ANSWER) {
      formValue = extractFormValue(action.raw) ?? extractFormValue(action);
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
    try {
      assertValidFeishuReplyTo(message.replyTo);
      if (message.replaceMessageId) {
        try {
          if (message.decision) {
            const cardJson = buildDecisionCard(message);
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
        const cardJson = buildDecisionCard(message);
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
      recordLedger?: (entry: OutboundLedgerEntry) => void;
      onInitThread?: (rootMessageId: string) => Promise<void>;
    },
  ): Promise<{ rootMessageId: string }> {
    const client = this.transport.client;
    const spawnCard = buildSpawnRootCard({
      label: opts.label,
      sourceBriefId: opts.sourceBriefId,
      cwd: opts.cwd,
      promptText: opts.promptText,
    });
    const spawnRes = await client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: address.chatId,
        msg_type: "interactive",
        content: JSON.stringify(spawnCard),
        uuid: opts.uuid,
      },
    });
    const rootMessageId = rawMessageId(spawnRes);
    const ledgerEntry: OutboundLedgerEntry = {
      messageId: rootMessageId,
      chatId: address.chatId,
      rootMessageId,
      workId: opts.workId ?? null,
      cardKind: "spawn_root",
      identityMode: "bot",
    };
    if (opts.recordLedger) opts.recordLedger(ledgerEntry);
    else this.config.recordOutbound?.(ledgerEntry);
    if (opts.onInitThread) {
      try {
        await opts.onInitThread(rootMessageId);
      } catch (err) {
        await client.im.v1.message.patch({
          path: { message_id: rootMessageId },
          data: {
            content: JSON.stringify({
              schema: "2.0",
              config: { wide_screen_mode: true, update_multi: true },
              header: { title: { tag: "plain_text", content: `话题初始化失败 · ${opts.label.slice(0, 32)}` }, template: "red" },
              body: { elements: [{ tag: "markdown", content: "话题初始化失败，请重试。" }] },
            }),
          },
        }).catch(() => {});
        throw err;
      }
    }
    return { rootMessageId };
  }

  async updateProgress(messageId: string, message: ProgressMessage): Promise<DeliveryReceipt> {
    const client = this.transport.client;
    try {
      if (message.cardId) {
        let localSeq = message.cardSequence ?? 0;
        const nextSeq = message.allocateSequence ?? (() => ++localSeq);
        let lastSeq = localSeq;
        const cardkit = client.cardkit.v1;

        if (message.terminal) {
          const rawOut = message.outputText ?? "";
          const parts =
            utf8ByteLength(rawOut) > CARDKIT_MAX_CONTENT_BYTES
              ? splitCardChunks(rawOut, CARDKIT_MAX_CONTENT_BYTES - utf8ByteLength(OVERFLOW_NOTICE))
              : [rawOut];
          const primaryText =
            parts.length > 1 ? `${parts[0]}${OVERFLOW_NOTICE}` : (parts[0] ?? "");
          try {
            const closeRes = await this.withSequenceRetry(nextSeq, (s) =>
              closeCardStreaming(
                cardkit,
                message.cardId!,
                s,
                summarizeText(primaryText, message.title),
                derivedUuid(message.deliveryUuid, `-s${s}`),
              ),
            );
            lastSeq = closeRes.seq;
          } catch (error) {
            if (!isStreamingClosedError(error)) throw error;
          }
          const updateRes = await this.withSequenceRetry(nextSeq, (s) =>
            updateCardEntity(
              cardkit,
              message.cardId!,
              buildTurnStreamCard({
                title: message.title,
                statusText: message.text,
                outputText: primaryText,
                state: message.state,
                streaming: false,
                reviewUrl: message.reviewUrl,
              }),
              s,
              derivedUuid(message.deliveryUuid, `-u${s}`),
            ),
          );
          lastSeq = updateRes.seq;
          return { state: "sent", messageId, cardId: message.cardId, cardSequence: lastSeq };
        }

        const boundedOutput = boundStreamingOutput(message.outputText);
        const fallbackFullUpdate = async () => {
          const res = await this.withSequenceRetry(nextSeq, (s) =>
            updateCardEntity(
              cardkit,
              message.cardId!,
              buildTurnStreamCard({
                title: message.title,
                statusText: message.text,
                outputText: boundedOutput,
                state: message.state,
                streaming: false,
                reviewUrl: message.reviewUrl,
              }),
              s,
              derivedUuid(message.deliveryUuid, `-f${s}`),
            ),
          );
          lastSeq = res.seq;
        };

        const runStreamingStep = async () => {
          if (message.streamOnly && !message.titleChanged && boundedOutput !== undefined) {
            const res = await this.withSequenceRetry(nextSeq, (s) =>
              streamCardElementContent(
                cardkit,
                message.cardId!,
                REPLY_CONTENT_ELEMENT_ID,
                boundedOutput,
                s,
                derivedUuid(message.deliveryUuid, `-r${s}`),
              ),
            );
            lastSeq = res.seq;
          } else if (!message.titleChanged) {
            const pRes = await this.withSequenceRetry(nextSeq, (s) =>
              streamCardElementContent(
                cardkit,
                message.cardId!,
                PROGRESS_STATUS_ELEMENT_ID,
                message.text,
                s,
                derivedUuid(message.deliveryUuid, `-p${s}`),
              ),
            );
            lastSeq = pRes.seq;
            if (boundedOutput !== undefined) {
              const rRes = await this.withSequenceRetry(nextSeq, (s) =>
                streamCardElementContent(
                  cardkit,
                  message.cardId!,
                  REPLY_CONTENT_ELEMENT_ID,
                  boundedOutput,
                  s,
                  derivedUuid(message.deliveryUuid, `-r${s}`),
                ),
              );
              lastSeq = rRes.seq;
            }
          } else {
            const tRes = await this.withSequenceRetry(nextSeq, (s) =>
              updateCardEntity(
                cardkit,
                message.cardId!,
                buildTurnStreamCard({
                  title: message.title,
                  statusText: message.text,
                  outputText: boundedOutput,
                  state: message.state,
                  streaming: true,
                }),
                s,
                derivedUuid(message.deliveryUuid, `-t${s}`),
              ),
            );
            lastSeq = tRes.seq;
          }
        };

        try {
          await runStreamingStep();
        } catch (error) {
          if (isStreamingTimeoutError(error)) {
            try {
              const reopenRes = await this.withSequenceRetry(nextSeq, (s) =>
                reopenCardStreaming(
                  cardkit,
                  message.cardId!,
                  s,
                  derivedUuid(message.deliveryUuid, `-o${s}`),
                ),
              );
              lastSeq = reopenRes.seq;
              await runStreamingStep();
            } catch (retryErr) {
              if (!isStreamingClosedError(retryErr)) throw retryErr;
              await fallbackFullUpdate();
            }
          } else if (isStreamingClosedError(error)) {
            await fallbackFullUpdate();
          } else {
            throw error;
          }
        }
        return { state: "sent", messageId, cardId: message.cardId, cardSequence: lastSeq };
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

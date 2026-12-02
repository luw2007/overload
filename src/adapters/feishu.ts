import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ProactiveCardStore } from "../proactive/card-state";
import { loadDomains, matchDomainForSignal } from "../proactive/domains";
import { MessageFilterStore } from "../proactive/message-filters";
import { ProactiveStore } from "../proactive/store";
import { SignalTriageRuleStore } from "../proactive/triage-rules";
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
  isEntityExpiredError,
  isSequenceMismatchError,
  isStreamingClosedError,
  isStreamingTimeoutError,
  missingAnchor,
  rawIdentity,
  receipt,
  receivedAt,
  record,
  replyAnchor,
  requiredString,
  type FeishuChannelConfig,
  type FeishuErrorKind,
  type FeishuSdkAction,
  type FeishuSdkMessage,
  type FeishuTransport,
  type FeishuTransportFactory,
} from "./feishu-helpers";
import { lookupOutboundMessage, recordOutboundMessage } from "./store";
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
    const identity = rawIdentity(
      action.raw,
      `card:${action.messageId}:${action.operator.openId}:${JSON.stringify(action.action.value)}`,
    );
    const chatId = requiredString(action.chatId, "chat");
    const messageId = requiredString(action.messageId, "message");
    const userId = requiredString(action.operator.openId, "operator");
    const authFile = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
    const authorized = (() => {
      if (!authFile) return false;
      try {
        const rows = JSON.parse(readFileSync(authFile, "utf8")) as Array<{
          appId?: string;
          instanceId?: string;
          tenantId?: string;
          userId?: string;
          chatId?: string;
          role?: string;
        }>;
        return rows.some(
          (r) =>
            r.appId === this.config.appId &&
            r.instanceId === this.instanceId &&
            r.tenantId === identity.tenantId &&
            r.userId === userId &&
            r.chatId === chatId &&
            (r.role === undefined || r.role === "owner"),
        );
      } catch {
        return false;
      }
    })();
    if (!authorized) {
      return toastResponse("warning", "仅会话 Owner 可以操作此卡片。");
    }

    const cfg = loadProactiveConfig(this.config.proactiveStateDir, { controlPath: this.config.controlPath });
    const store = new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath });
    const cards = new ProactiveCardStore(store.database);
    const client = this.transport.client;
    try {
      if (!cards.has(messageId)) {
        const response = await client.im.v1.message.get({ path: { message_id: messageId } });
        assertOkResponse(response);
        const items = field(field(response, "data"), "items");
        const message = Array.isArray(items) ? items[0] : undefined;
        if (field(message, "chat_id") !== chatId || field(message, "msg_type") !== "interactive")
          throw new Error("Original card message is unavailable");
        const content = field(field(message, "body"), "content");
        if (typeof content !== "string") throw new Error("Original card document is unavailable");
        let parsed: Record<string, unknown>;
        try {
          parsed = record(JSON.parse(content));
        } catch {
          throw new Error("Original card document is unavailable");
        }
        const bodyObj = field(parsed, "body");
        const hasElements =
          Array.isArray(parsed.elements) ||
          (bodyObj && typeof bodyObj === "object" && Array.isArray((bodyObj as Record<string, unknown>).elements));
        if (parsed.type === "card" || !hasElements) {
          return toastResponse(
            "warning",
            "该简报卡片未在本实例注册或已过期，请前往 Web Pulse 查看与操作。",
          );
        }
        cards.register(messageId, parsed);
      }

      const choice = cards.select(messageId, requested);
      const value = choice.action;
      let toastType: "success" | "error" | "info" = choice.fresh ? "success" : "info";
      let toastText = choice.fresh ? "操作已完成" : "该项已处理";

      if (choice.fresh || (choice.phase === "selected" && value.actionType === "filter_messages")) {
        try {
          if (value.actionType === "filter_messages") {
            store.atomic(() => {
              if (
                typeof value.observationId !== "string" ||
                (value.filterKind !== "chat" && value.filterKind !== "similar")
              )
                throw new Error("无效的消息屏蔽选项");
              const observation = store.getObservation(value.observationId);
              if (!observation) throw new Error("原消息记录已不可用，请在 Pulse 中重新选择");
              const rule = new MessageFilterStore(store.database).addFromObservation(
                observation,
                value.filterKind,
              );
              const detail =
                rule.kind === "chat"
                  ? `已屏蔽群「${rule.chatName || rule.chatId}」的后续消息（含高优消息）；可在 Pulse 设置解除。`
                  : "已屏蔽各群中的相似内容；新增紧急风险标记不屏蔽，可在 Pulse 设置解除。";
              cards.finish(messageId, choice.key, "succeeded", detail);
              toastText = rule.kind === "chat" ? "已屏蔽此群后续消息" : "已屏蔽相似内容";
            });
          } else if (
            value.actionType === "ignore" &&
            typeof value.ignoreRule === "string" &&
            value.ignoreRule.trim()
          ) {
            const rule = value.ignoreRule.trim().slice(0, 160);
            const created = new SignalTriageRuleStore(store.database).addRule({
              source: typeof value.source === "string" ? value.source : undefined,
              pattern: rule,
              effect: "mute",
              createdBy: userId,
              sourceMessageId: messageId,
            });
            cards.finish(messageId, choice.key, "succeeded", `已写入结构化忽略规则：${created.pattern}`, {
              ruleId: created.ruleId,
            });
            toastText = "已写入忽略规则";
          } else if (
            value.actionType === "revoke_triage_rule" &&
            typeof value.ruleId === "string" &&
            value.ruleId.trim()
          ) {
            const revoked = new SignalTriageRuleStore(store.database).revokeRule(value.ruleId.trim());
            cards.revoke(
              messageId,
              choice.key,
              `已撤销忽略规则${revoked ? `：${revoked.pattern}` : ""}`,
            );
            toastText = "已撤销忽略规则";
          } else if (
            value.actionType === "dispatch" &&
            typeof value.prompt === "string" &&
            value.prompt.trim()
          ) {
            const promptText = value.prompt.trim();
            const label =
              typeof value.label === "string" && value.label.trim() ? value.label.trim() : "主动派发事项";
            const domains = loadDomains(cfg.stateDir, cfg.sources.repositories);
            const sourceStr = typeof value.source === "string" ? value.source : "proactive";
            const matchedDomain =
              (typeof value.domainId === "string" ? domains.find((d) => d.id === value.domainId) : undefined) ??
              matchDomainForSignal({ source: sourceStr, title: label, summary: promptText }, domains);
            const targetCwd =
              (typeof value.cwd === "string" && value.cwd.trim() ? value.cwd.trim() : undefined) ??
              matchedDomain?.cwd;
            const obs =
              typeof value.sourceId === "string" && value.sourceId
                ? store.getObservationByExternalId(sourceStr, value.sourceId) ??
                  store.getObservation(value.sourceId)
                : undefined;
            const spawnedTask = store.createTask({
              title: label,
              description: promptText,
              category: "dispatch",
              authority: "owner_instruction",
              status: "inbox",
              sourceIds: obs ? [obs.id] : [],
              workspaceKey: matchedDomain?.id,
              cwd: targetCwd,
              origin: {
                source_kind: sourceStr,
                source_ids: obs ? [obs.id] : typeof value.sourceId === "string" ? [value.sourceId] : [],
                verbatim_text: obs
                  ? `[${obs.source}:${obs.externalId}] ${obs.title}\n${obs.body}`
                  : `${label}\n${promptText}`,
                ...(matchedDomain?.id ? { workspace_key: matchedDomain.id } : {}),
                ...(targetCwd ? { cwd: targetCwd } : {}),
                created_by: userId,
              },
            });
            const spawnUuid =
              "ovspawn-" +
              createHash("sha256").update(`${messageId}:${choice.key}`).digest("hex").slice(0, 32);
            const spawnCard = buildSpawnRootCard({
              label,
              sourceMessageId: messageId,
              targetCwd,
              promptText,
            });
            const spawnAddr: ChannelAddress = {
              instanceId: this.instanceId,
              tenantId: identity.tenantId,
              chatId,
            };
            const accept = this.accept;
            const bgTask = (async () => {
              let outcome: "succeeded" | "failed" = "succeeded";
              let detail = "";
              const bgStore = new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath });
              try {
                try {
                  const sent = await this.sendPlainCardOrFallback(
                    spawnAddr,
                    undefined,
                    spawnCard,
                    promptText,
                    spawnUuid,
                  );
                  const spawnRootMessageId = sent.messageId;
                  recordOutboundMessage(bgStore.database, {
                    messageId: spawnRootMessageId,
                    chatId,
                    rootMessageId: spawnRootMessageId,
                    workId: spawnedTask.id,
                    cardKind: "spawn_root",
                    identityMode: "bot",
                  });
                  await accept!({
                    kind: "message",
                    eventId: identity.eventId,
                    identity: { instanceId: this.instanceId, tenantId: identity.tenantId, userId },
                    address: {
                      instanceId: this.instanceId,
                      tenantId: identity.tenantId,
                      chatId,
                      rootMessageId: spawnRootMessageId,
                    },
                    messageId: spawnRootMessageId,
                    text: promptText,
                    receivedAt: Date.now(),
                    ...(targetCwd ? { cwd: targetCwd } : {}),
                    spawnedWorkId: spawnedTask.id,
                  });
                  detail = `已开启独立事项话题（${spawnRootMessageId.slice(0, 14)}…）并在目标工作区推进。`;
                } catch (error) {
                  outcome = "failed";
                  const errText = error instanceof Error ? error.message : String(error);
                  detail = `操作未完成或结果未确认：${errText}。不会自动重试，请在原现场核查。`;
                  bgStore.addEvent("proactive_card_action_failed", errText, messageId);
                }
                await this.enqueueProactiveCardUpdate(messageId, async () => {
                  const bgCards = new ProactiveCardStore(bgStore.database);
                  bgCards.finish(messageId, choice.key, outcome, detail);
                  const rendered = bgCards.render(messageId);
                  const meta = bgCards.getCardMeta(messageId);
                  if (meta?.cardId) {
                    try {
                      await this.withSequenceRetry(
                        () => bgCards.advanceCardSequence(messageId),
                        (nextSeq) =>
                          updateCardEntity(
                            client.cardkit.v1,
                            meta.cardId!,
                            rendered,
                            nextSeq,
                            derivedUuid(`pa-${messageId}`, `-${nextSeq}`),
                          ),
                      );
                    } catch (error) {
                      if (isEntityExpiredError(error)) {
                        bgStore.addEvent("proactive_card_expired", "card_entity_expired", messageId);
                      } else {
                        bgStore.addEvent(
                          "proactive_card_update_failed",
                          error instanceof Error ? error.message : String(error),
                          messageId,
                        );
                      }
                    }
                  } else {
                    try {
                      const patchRes = await client.im.v1.message.patch({
                        path: { message_id: messageId },
                        data: { content: JSON.stringify(rendered) },
                      });
                      assertOkResponse(patchRes);
                    } catch (error) {
                      bgStore.addEvent(
                        "proactive_card_update_failed",
                        error instanceof Error ? error.message : String(error),
                        messageId,
                      );
                    }
                  }
                });
              } finally {
                bgStore.close();
              }
            })();
            this.trackBackground(bgTask);
            return toastResponse("success", "已受理，正在创建独立事项话题…");
          } else {
            throw new Error("无效的卡片操作");
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          cards.finish(
            messageId,
            choice.key,
            "failed",
            `操作未完成或结果未确认：${detail}。不会自动重试，请在原现场核查。`,
          );
          store.addEvent("proactive_card_action_failed", detail, messageId);
          toastType = "error";
          toastText = `操作未完成：${detail.slice(0, 60)}`;
        }
      }

      const rendered = cards.render(messageId);
      const meta = cards.getCardMeta(messageId);
      if (meta?.cardId) {
        try {
          await this.withSequenceRetry(
            () => cards.advanceCardSequence(messageId),
            (nextSeq) =>
              updateCardEntity(
                client.cardkit.v1,
                meta.cardId!,
                rendered,
                nextSeq,
                derivedUuid(`pa-${messageId}`, `-${nextSeq}`),
              ),
          );
        } catch (error) {
          if (isEntityExpiredError(error)) {
            store.addEvent("proactive_card_expired", "card_entity_expired", messageId);
            return toastResponse(
              "warning",
              "该卡片已超过飞书 14 天有效期，操作已记录，请前往 Web Pulse 查看最新状态。",
            );
          }
          throw error;
        }
        return toastResponse(toastType, toastText);
      }
      const patchRes = await client.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(rendered) },
      });
      assertOkResponse(patchRes);
      return toastResponse(toastType, toastText);
    } catch (error) {
      store.addEvent(
        "proactive_card_update_failed",
        error instanceof Error ? error.message : String(error),
        messageId,
      );
      throw error;
    } finally {
      store.close();
    }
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
    if (message.chatType === "group" && !message.mentionedBot) return;
    const identity = rawIdentity(message.raw, message.messageId);
    // Support both nested raw envelopes (raw.event.message) and EventDispatcher flattened payloads (raw.message).
    const rawMsg = field(field(message.raw, "event"), "message") ?? field(message.raw, "message");
    const parentId = typeof field(rawMsg, "parent_id") === "string" ? String(field(rawMsg, "parent_id")) : undefined;
    let ledgerRoot: string | undefined;
    if (parentId || message.rootId) {
      try {
        const cfg = loadProactiveConfig(this.config.proactiveStateDir, { controlPath: this.config.controlPath });
        const store = new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath });
        try {
          const hit =
            (parentId && lookupOutboundMessage(store.database, parentId)) ||
            (message.rootId && lookupOutboundMessage(store.database, message.rootId));
          if (hit?.root_message_id) ledgerRoot = hit.root_message_id;
          else if (hit?.card_kind === "spawn_root") ledgerRoot = hit.message_id;
        } finally {
          store.close();
        }
      } catch {}
    }
    const rootMessageId =
      ledgerRoot ?? message.rootId ?? (message.chatType === "group" ? message.messageId : undefined);
    const threadId = message.threadId;
    const address: ChannelAddress = {
      instanceId: this.instanceId,
      tenantId: identity.tenantId,
      chatId: requiredString(message.chatId, "chat"),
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
    const itemId = requiredString(value.itemId, "item_id");
    const revision = value.revision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision))
      throw new Error("invalid_feishu_revision");
    const answer = requiredString(value.answer, "answer");
    const identity = rawIdentity(
      action.raw,
      `card:${action.messageId}:${action.operator.openId}:${JSON.stringify(action.action.value)}`,
    );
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

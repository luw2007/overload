import { createLarkChannel } from "@larksuiteoapi/node-sdk";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ProactiveCardStore } from "../proactive/card-state";
import { loadDomains, matchDomainForSignal } from "../proactive/domains";
import { MessageFilterStore } from "../proactive/message-filters";
import { ProactiveStore } from "../proactive/store";
import { SignalTriageRuleStore } from "../proactive/triage-rules";
import { loadProactiveConfig } from "../proactive/types";
import { lookupOutboundMessage, recordOutboundMessage } from "./store";
import {
  actionValue,
  assertValidFeishuReplyTo,
  chunks,
  classifyFeishuError,
  decisionLines,
  derivedUuid,
  field,
  GATE_LABELS,
  missingAnchor,
  post,
  rawIdentity,
  receipt,
  receivedAt,
  record,
  replyAnchor,
  requiredString,
  type FeishuChannelConfig,
  type FeishuChannelFactory,
  type FeishuErrorKind,
  type FeishuRawMessageApi,
  type FeishuSdkAction,
  type FeishuSdkChannel,
  type FeishuSdkMessage,
} from "./feishu-helpers";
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
  type FeishuChannelFactory,
  type FeishuErrorKind,
};
function rawMessageId(response: unknown): string {
 const code = field(response, "code");
 if (typeof code === "number" && code !== 0) throw response;
 return requiredString(field(field(response, "data"), "message_id"), "message_id");
}

export class FeishuChannel implements ChannelAdapter {
 readonly kind = "feishu";
 readonly capabilities = { update: true, actions: true };
 readonly instanceId: string;
 private readonly channel: FeishuSdkChannel;
 private accept: ((event: ChannelEvent) => Promise<void>) | null = null;
 private unsubscribe: () => void = () => {};
 private started = false;
 private readonly proactiveCardQueues = new Map<string, Promise<void>>();
 constructor(readonly config: FeishuChannelConfig) {
  this.instanceId = config.instanceId;
  const factory =
   config.createChannel ??
   (createLarkChannel as unknown as FeishuChannelFactory);
  this.channel = factory({
   appId: config.appId,
   appSecret: config.appSecret,
   transport: "websocket",
   includeRawEvent: true,
   policy: { requireMention: true, dmMode: "open" },
  });
 }
 async start(accept: (event: ChannelEvent) => Promise<void>): Promise<void> {
  if (this.started) throw new Error("feishu_channel_already_started");
  this.accept = accept;
  const onMessage = (message: FeishuSdkMessage) => this.handleMessage(message);
  const onAction = (action: FeishuSdkAction) => this.handleAction(action);
  const removeMessage = this.channel.on("message", onMessage);
  const removeAction = this.channel.on("cardAction", onAction);
  this.unsubscribe = () => {
   removeMessage();
   removeAction();
  };
  try {
   await this.channel.connect();
   this.started = true;
  } catch (error) {
   this.unsubscribe();
   this.unsubscribe = () => {};
   this.accept = null;
   throw error;
  }
 }
 private async handleProactiveAction(action: FeishuSdkAction, requested: Record<string, unknown>): Promise<void> {
  const identity = rawIdentity(action.raw, `card:${action.messageId}:${action.operator.openId}:${JSON.stringify(action.action.value)}`);
  const chatId = requiredString(action.chatId, "chat");
  const messageId = requiredString(action.messageId, "message");
  const userId = requiredString(action.operator.openId, "operator");
  const authFile = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
  const authorized = (() => {
   if (!authFile) return false;
   try {
    const rows = JSON.parse(readFileSync(authFile, "utf8")) as Array<{ appId?: string; instanceId?: string; tenantId?: string; userId?: string; chatId?: string; role?: string }>;
    return rows.some(r => r.appId === this.config.appId && r.instanceId === this.instanceId && r.tenantId === identity.tenantId && r.userId === userId && r.chatId === chatId && (r.role === undefined || r.role === "owner"));
   } catch { return false; }
  })();
  if (!authorized) {
   await this.channel.send(chatId, { markdown: "仅会话 Owner 可以操作此卡片。" }, { replyTo: messageId });
   return;
  }
  const cfg = loadProactiveConfig(this.config.proactiveStateDir, { controlPath: this.config.controlPath });
  const store = new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath });
  const cards = new ProactiveCardStore(store.database);
  try {
   if (!cards.has(messageId)) {
    // Upgrade already-delivered cards from their actual message document, not a new
    // summary card. If Feishu cannot return the document, fail without executing.
    const response = await this.channel.rawClient.im.v1.message.get({ path: { message_id: messageId } });
    const code = field(response, "code");
    if (typeof code === "number" && code !== 0) throw response;
    const items = field(field(response, "data"), "items");
    const message = Array.isArray(items) ? items[0] : undefined;
    if (field(message, "chat_id") !== chatId || field(message, "msg_type") !== "interactive") throw new Error("Original card message is unavailable");
    const content = field(field(message, "body"), "content");
    if (typeof content !== "string") throw new Error("Original card document is unavailable");
    cards.register(messageId, record(JSON.parse(content)));
   }
   const choice = cards.select(messageId, requested);
   const value = choice.action;
   // A pending filter can safely recover after a crash (the rule has a dedupe key).
   // Dispatch/profile writes never replay an uncertain first attempt.
   if (choice.fresh || (choice.phase === "selected" && value.actionType === "filter_messages")) {
    try {
     if (value.actionType === "filter_messages") {
      store.atomic(() => {
       if (typeof value.observationId !== "string" || (value.filterKind !== "chat" && value.filterKind !== "similar")) throw new Error("无效的消息屏蔽选项");
       const observation = store.getObservation(value.observationId);
       if (!observation) throw new Error("原消息记录已不可用，请在 Pulse 中重新选择");
       const rule = new MessageFilterStore(store.database).addFromObservation(observation, value.filterKind);
       cards.finish(messageId, choice.key, "succeeded", rule.kind === "chat"
        ? `已屏蔽群「${rule.chatName || rule.chatId}」的后续消息（含高优消息）；可在 Pulse 设置解除。`
        : "已屏蔽各群中的相似内容；新增紧急风险标记不屏蔽，可在 Pulse 设置解除。");
      });
     } else if (value.actionType === "ignore" && typeof value.ignoreRule === "string" && value.ignoreRule.trim()) {
      const rule = value.ignoreRule.trim().slice(0, 160);
      const created = new SignalTriageRuleStore(store.database).addRule({
       source: typeof value.source === "string" ? value.source : undefined,
       pattern: rule,
       effect: "mute",
       createdBy: userId,
       sourceMessageId: messageId,
      });
      cards.finish(messageId, choice.key, "succeeded", `已写入结构化忽略规则：${created.pattern}`, { ruleId: created.ruleId });
     } else if (value.actionType === "revoke_triage_rule" && typeof value.ruleId === "string" && value.ruleId.trim()) {
      const revoked = new SignalTriageRuleStore(store.database).revokeRule(value.ruleId.trim());
      cards.revoke(messageId, choice.key, `已撤销忽略规则${revoked ? `：${revoked.pattern}` : ""}`);
     } else if (value.actionType === "dispatch" && typeof value.prompt === "string" && value.prompt.trim()) {
      const promptText = value.prompt.trim();
      const label = typeof value.label === "string" && value.label.trim() ? value.label.trim() : "主动派发事项";
      const domains = loadDomains(cfg.stateDir, cfg.sources.repositories);
      const sourceStr = typeof value.source === "string" ? value.source : "proactive";
      const matchedDomain =
       (typeof value.domainId === "string" ? domains.find(d => d.id === value.domainId) : undefined)
       ?? matchDomainForSignal({ source: sourceStr, title: label, summary: promptText }, domains);
      const targetCwd =
       (typeof value.cwd === "string" && value.cwd.trim() ? value.cwd.trim() : undefined)
       ?? matchedDomain?.cwd;
      const obs =
       typeof value.sourceId === "string" && value.sourceId
        ? store.getObservationByExternalId(sourceStr, value.sourceId) ?? store.getObservation(value.sourceId)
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
        source_ids: obs ? [obs.id] : (typeof value.sourceId === "string" ? [value.sourceId] : []),
        verbatim_text: obs ? `[${obs.source}:${obs.externalId}] ${obs.title}\n${obs.body}` : `${label}\n${promptText}`,
        ...(matchedDomain?.id ? { workspace_key: matchedDomain.id } : {}),
        ...(targetCwd ? { cwd: targetCwd } : {}),
        created_by: userId,
       },
      });
      const spawnUuid = "ovspawn-" + createHash("sha256").update(`${messageId}:${choice.key}`).digest("hex").slice(0, 32);
      const spawnCard = {
       schema: "2.0",
       config: { wide_screen_mode: true, update_multi: true },
       header: {
        title: { tag: "plain_text", content: `事项专属话题 · ${label.slice(0, 40)}` },
        template: "wathet",
       },
       body: {
        elements: [
         {
          tag: "markdown",
          content: [
           `**来源简报**：\`${messageId.slice(0, 18)}…\``,
           ...(targetCwd ? [`**绑定工作区**：\`${targetCwd}\``] : []),
           `**执行指令**：\n${promptText}`,
           "<font color='grey'>本话题为该事项独立隔离会话；后续进度、审批与追问均在此话题内闭环。</font>",
          ].join("\n"),
         },
        ],
       },
      };
      const spawnRes = await this.channel.rawClient.im.v1.message.create({
       params: { receive_id_type: "chat_id" },
       data: {
        receive_id: chatId,
        msg_type: "interactive",
        content: JSON.stringify(spawnCard),
        uuid: spawnUuid,
       },
      });
      const spawnRootMessageId = rawMessageId(spawnRes);
      recordOutboundMessage(store.database, {
       messageId: spawnRootMessageId,
       chatId,
       rootMessageId: spawnRootMessageId,
       workId: spawnedTask.id,
       cardKind: "spawn_root",
       identityMode: "bot",
      });
      await this.accept!({
       kind: "message",
       eventId: identity.eventId,
       identity: { instanceId: this.instanceId, tenantId: identity.tenantId, userId },
       address: { instanceId: this.instanceId, tenantId: identity.tenantId, chatId, rootMessageId: spawnRootMessageId },
       messageId: spawnRootMessageId,
       text: promptText,
       receivedAt: Date.now(),
       ...(targetCwd ? { cwd: targetCwd } : {}),
       spawnedWorkId: spawnedTask.id,
      });
      cards.finish(
       messageId,
       choice.key,
       "succeeded",
       `已开启独立事项话题（${spawnRootMessageId.slice(0, 14)}…）并在目标工作区推进。`,
      );
     } else throw new Error("无效的卡片操作");
    } catch (error) {
     const detail = error instanceof Error ? error.message : String(error);
     cards.finish(messageId, choice.key, "failed", `操作未完成或结果未确认：${detail}。不会自动重试，请在原现场核查。`);
     store.addEvent("proactive_card_action_failed", detail, messageId);
    }
   }
   // No new acknowledgement message, including when an old callback loses the race.
   await this.channel.updateCard(messageId, cards.render(messageId));
  } catch (error) {
   store.addEvent("proactive_card_update_failed", error instanceof Error ? error.message : String(error), messageId);
   throw error; // Never substitute a fresh message or replay the selected action.
  } finally { store.close(); }
 }
 async addReaction(messageId: string, emojiType: string): Promise<string> {
  return this.channel.addReaction(messageId, emojiType);
 }
 async removeReaction(messageId: string, reactionId: string): Promise<void> {
  await this.channel.removeReaction(messageId, reactionId);
 }
 async stop(): Promise<void> {
  this.unsubscribe();
  this.unsubscribe = () => {};
  this.accept = null;
  if (this.started) {
   this.started = false;
   await this.channel.disconnect();
  }
 }
 private async handleMessage(message: FeishuSdkMessage): Promise<void> {
  if (!this.accept) return;
  if (message.chatType === "group" && !message.mentionedBot) return;
  const identity = rawIdentity(message.raw, message.messageId);
  // A group message with no root starts its own topic, so it is the root. A direct message with no root
  // stays keyed on the chat, as before.
  const rawMsg = field(field(message.raw, "event"), "message");
  const parentId = typeof field(rawMsg, "parent_id") === "string" ? String(field(rawMsg, "parent_id")) : undefined;
  let ledgerRoot: string | undefined;
  if (parentId || message.rootId) {
   try {
    const cfg = loadProactiveConfig(this.config.proactiveStateDir, { controlPath: this.config.controlPath });
    const store = new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath });
    try {
     const hit = (parentId && lookupOutboundMessage(store.database, parentId))
      || (message.rootId && lookupOutboundMessage(store.database, message.rootId));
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
  const reply = { replyTo: rootMessageId ?? message.messageId };
  try {
   await this.accept({
    kind: "message",
    eventId: identity.eventId,
    identity: {
     instanceId: this.instanceId,
     tenantId: identity.tenantId,
     userId: requiredString(message.senderId, "sender"),
    },
    address: {
     instanceId: this.instanceId,
     tenantId: identity.tenantId,
     chatId: requiredString(message.chatId, "chat"),
     ...(rootMessageId ? { rootMessageId } : {}),
     ...(threadId ? { threadId } : {}),
    },
    messageId: requiredString(message.messageId, "message"),
    text: requiredString(message.content, "content"),
    receivedAt: receivedAt(message.createTime),
   });
  } catch (error) {
   if (
    error instanceof Error &&
    error.message === "unauthorized_channel_identity"
   ) {
    await this.channel.send(
     message.chatId,
     {
      markdown:
       "此会话尚未获得 Overload 执行授权，消息未提交给 Agent。请联系操作员配置访问权限。",
     },
     reply,
    );
    return;
   }
   if (error instanceof Error && error.message === "command_owner_mismatch") {
    await this.channel.send(
     message.chatId,
     { markdown: "仅会话 Owner 可以执行该命令。" },
     reply,
    );
    return;
   }
   throw error;
  }
 }
 private async handleAction(action: FeishuSdkAction): Promise<void> {
  if (!this.accept) return;
  const value = actionValue(action.action.value);
  if (value.kind === "proactive_action") {
   // Serialize the full read/choose/PATCH flow so two independent rows cannot overwrite
   // one another with an older projection of this multi-item card.
   const previous = this.proactiveCardQueues.get(action.messageId) ?? Promise.resolve();
   const pending = previous.catch(() => {}).then(() => this.handleProactiveAction(action, value));
   this.proactiveCardQueues.set(action.messageId, pending);
   try { await pending; }
   finally { if (this.proactiveCardQueues.get(action.messageId) === pending) this.proactiveCardQueues.delete(action.messageId); }
   return;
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
  const threadId =
   typeof value.threadId === "string" && value.threadId
    ? value.threadId
    : undefined;
  const rootMessageId =
   typeof value.rootMessageId === "string" && value.rootMessageId
    ? value.rootMessageId
    : undefined;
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
    ...(typeof value.materialFingerprint === "string" ? { materialFingerprint: value.materialFingerprint } : {}),
    answer,
    receivedAt: Date.now(),
   });
  } catch (error) {
   if (error instanceof Error && error.message === "decision_owner_mismatch") {
    await this.channel.send(
     action.chatId,
     { markdown: "仅会话 Owner 可以提交决定。" },
     { replyTo: action.messageId },
    );
    return;
   }
   if (
    error instanceof Error &&
    (error.message === "stale_decision" ||
     error.message === "stale attention revision" ||
     error.message === "target_version_mismatch" ||
     error.message === "decision_material_unavailable")
   ) {
    await this.channel.send(
     action.chatId,
     { markdown: "该决定已更新或失效，请刷新后查看当前状态。" },
     { replyTo: action.messageId },
    );
    return;
   }
   // Plan §4.5: another entry already consumed this decision, or the target can no longer accept it.
   // Local mailbox facts win, so Feishu reports current state and never retries the answer — returning
   // here (rather than rethrowing) is what keeps the channel from re-delivering it.
   if (
    error instanceof Error &&
    (error.message === "already_consumed" ||
     error.message === "expired" ||
     error.message === "owner_conflict")
   ) {
    await this.channel.send(
     action.chatId,
     {
      markdown: error.message === "already_consumed"
       ? "该决定已在其他入口被记录，本次回答不会重复生效；卡片显示的是当前状态。"
       : error.message === "expired"
        ? "该决定已过期，本次回答不会生效；请刷新后查看当前状态。"
        : "该决定由其他入口的所有者持有，本次回答不会生效；请刷新后查看当前状态。",
     },
     { replyTo: action.messageId },
    );
    return;
   }
   throw error;
  }
 }
private card(message: ChannelMessage): object {
 const decision = message.decision;
 if (!decision) throw new Error("decision_required");
 const gate = decision.options.includes("approve") && decision.options.includes("deny");
 const actions = decision.options.map((answer) => ({
  tag: "button",
  text: { tag: "plain_text", content: gate || !["approve", "deny"].includes(answer) ? (GATE_LABELS[answer] ?? answer) : answer },
  type: "primary",
  value: {
   itemId: decision.itemId,
   revision: decision.revision,
   materialFingerprint: decision.materialFingerprint,
   answer,
   threadId: message.address.threadId,
   rootMessageId: message.address.rootMessageId,
  },
 }));
 return {
  config: { wide_screen_mode: true, update_multi: true },
  header: { title: { tag: "plain_text", content: decision.title } },
  elements: [
   {
    tag: "markdown",
    content: decisionLines(decision, actions.map((action) => action.text.content)).join("\n"),
   },
   ...(actions.length ? [{ tag: "action", actions }] : []),
  ],
 };
}
 async send(message: ChannelMessage): Promise<DeliveryReceipt> {
  try {
   assertValidFeishuReplyTo(message.replyTo);
   if (message.replaceMessageId) {
    try {
     if (message.decision)
      await this.channel.updateCard(
       message.replaceMessageId,
       this.card(message),
      );
     else
      await this.channel.editMessage(message.replaceMessageId, message.text);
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
   const replyTo = fresh
    ? undefined
    : (replyAnchor(message.address) ?? message.replyTo);
   const uuid = message.deliveryUuid;
   if (message.decision)
    return {
     state: "sent",
     messageId: await this.rawSend(message.address, replyTo, "interactive", JSON.stringify(this.card(message)), uuid),
    };
   // Long text is split like the SDK did; each chunk has its own uuid, so a retried delivery re-sends only
   // what Feishu has not already accepted.
   let first: string | undefined;
   for (const [index, chunk] of chunks(message.text).entries()) {
    const chunkUuid = index ? derivedUuid(uuid, "-" + index) : uuid;
    let id: string;
    try {
     id = await this.rawSend(message.address, replyTo, "post", post(chunk), chunkUuid);
    } catch (error) {
     // Same fallback the SDK had: a rejected post goes out once more as plain text.
     if (classifyFeishuError(error).kind !== "format_error") throw error;
     id = await this.rawSend(
      message.address,
      replyTo,
      "text",
      JSON.stringify({ text: chunk }),
      derivedUuid(chunkUuid, "-t"),
     );
    }
    first ??= id;
   }
   return { state: "sent", messageId: first! };
  } catch (error) {
   return receipt(error);
  }
 }
 /**
  * One new message through the raw API, with no retry: the delivery outbox owns retries. A reply whose
  * anchor is gone is re-sent to the chat under the same uuid, since the reply was never created.
  */
 private async rawSend(
  address: ChannelAddress,
  replyTo: string | undefined,
  msgType: string,
  content: string,
  uuid: string | undefined,
 ): Promise<string> {
  assertValidFeishuReplyTo(replyTo);
  const api = this.channel.rawClient.im.v1.message;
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
 private progressCard(message: ProgressMessage): string {
  // No mentions, no actions: the progress card is low-noise status, and decisions keep their own card.
  return JSON.stringify({
   config: { wide_screen_mode: true, update_multi: true },
   header: { title: { tag: "plain_text", content: message.title } },
   elements: [{ tag: "markdown", content: message.text }],
  });
 }
 /**
  * Creates a progress card through the raw message API so the stable uuid reaches Feishu. There is no
  * anchor fallback and no retry here: an unknown result must never be answered with a second card.
  */
 async createProgress(message: ProgressMessage): Promise<DeliveryReceipt> {
  const api = this.channel.rawClient.im.v1.message;
  const content = this.progressCard(message);
  const root = replyAnchor(message.address);
  try {
   const response = root
    ? await api.reply({
       path: { message_id: root },
       data: { msg_type: "interactive", content, reply_in_thread: true, uuid: message.deliveryUuid },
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
   return { state: "sent", messageId: rawMessageId(response) };
  } catch (error) {
   return receipt(error);
  }
 }
 async updateProgress(messageId: string, message: ProgressMessage): Promise<DeliveryReceipt> {
  try {
   const response = await this.channel.rawClient.im.v1.message.patch({
    path: { message_id: messageId },
    data: { content: this.progressCard(message) },
   });
   const code = field(response, "code");
   if (typeof code === "number" && code !== 0) throw response;
   return { state: "sent", messageId };
  } catch (error) {
   return receipt(error);
  }
 }
}

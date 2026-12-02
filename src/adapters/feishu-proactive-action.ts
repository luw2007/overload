import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ProactiveCardStore } from "../proactive/card-state";
import { loadDomains, matchDomainForSignal } from "../proactive/domains";
import { MessageFilterStore } from "../proactive/message-filters";
import { ProactiveStore } from "../proactive/store";
import { SignalTriageRuleStore } from "../proactive/triage-rules";
import { loadProactiveConfig } from "../proactive/types";
import {
  isFeishuOwnerAuthorized,
  loadFeishuConfig,
  toFeishuAuthorizationEntries,
} from "./feishu-config";
import {
  assertOkResponse,
  buildSpawnRootCard,
  toastResponse,
  updateCardEntity,
  type FeishuCardCallbackResponse,
  type FeishuCardJson2,
} from "./feishu-cardkit";
import {
  derivedUuid,
  field,
  isEntityExpiredError,
  rawIdentity,
  record,
  requiredString,
  type FeishuChannelConfig,
  type FeishuRawClient,
  type FeishuSdkAction,
} from "./feishu-helpers";
import { recordOutboundMessage } from "./store";
import type { ChannelAddress, ChannelEvent } from "./types";

export type ProactiveActionHost = {
  instanceId: string;
  config: FeishuChannelConfig;
  client: FeishuRawClient;
  accept: ((event: ChannelEvent) => Promise<void>) | null;
  sendPlainCardOrFallback: (
    address: ChannelAddress,
    replyTo: string | undefined,
    card: FeishuCardJson2,
    fallbackText: string,
    uuid: string | undefined,
  ) => Promise<{ messageId: string; cardId?: string }>;
  enqueueProactiveCardUpdate: <T>(messageId: string, task: () => Promise<T>) => Promise<T>;
  trackBackground: (task: Promise<void>) => void;
  withSequenceRetry: <T>(
    nextSeq: () => number,
    op: (seq: number) => Promise<T>,
  ) => Promise<{ result: T; seq: number }>;
};

export function isFeishuChannelOwnerAuthorized(params: {
  appId: string;
  instanceId: string;
  tenantId: string;
  userId: string;
  chatId: string;
}): boolean {
  const authFile = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
  if (authFile) {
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
          r.appId === params.appId &&
          r.instanceId === params.instanceId &&
          r.tenantId === params.tenantId &&
          r.userId === params.userId &&
          r.chatId === params.chatId &&
          (r.role === undefined || r.role === "owner"),
      );
    } catch {
      return false;
    }
  }
  const cfg = loadFeishuConfig();
  if (!cfg) return false;
  const entries = toFeishuAuthorizationEntries(cfg);
  if (
    entries.some(
      (r) =>
        (!r.appId || r.appId === params.appId) &&
        (!r.instanceId || r.instanceId === params.instanceId) &&
        (!r.tenantId || r.tenantId === params.tenantId) &&
        r.userId === params.userId &&
        r.chatId === params.chatId &&
        (r.role === undefined || r.role === "owner"),
    )
  ) {
    return true;
  }
  return isFeishuOwnerAuthorized(cfg, params);
}

export function resolveFeishuChannelOwnerIds(params: {
  appId: string;
  instanceId: string;
  tenantId?: string;
  chatId?: string;
}): string[] {
  const owners = new Set<string>();
  const authFile = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
  if (authFile) {
    try {
      const rows = JSON.parse(readFileSync(authFile, "utf8")) as Array<{
        appId?: string;
        instanceId?: string;
        tenantId?: string;
        userId?: string;
        chatId?: string;
        role?: string;
      }>;
      for (const r of rows) {
        if (
          r.appId === params.appId &&
          r.instanceId === params.instanceId &&
          (!params.tenantId || !r.tenantId || r.tenantId === params.tenantId) &&
          (!params.chatId || !r.chatId || r.chatId === params.chatId) &&
          (r.role === undefined || r.role === "owner") &&
          typeof r.userId === "string" &&
          r.userId.trim()
        ) {
          owners.add(r.userId.trim());
        }
      }
    } catch {
      // ignore malformed auth file
    }
  }
  const cfg = loadFeishuConfig();
  if (cfg) {
    if (cfg.ownerOpenId?.trim()) owners.add(cfg.ownerOpenId.trim());
    for (const r of toFeishuAuthorizationEntries(cfg)) {
      if (
        (!r.appId || r.appId === params.appId) &&
        (!r.instanceId || r.instanceId === params.instanceId) &&
        (!params.tenantId || !r.tenantId || r.tenantId === params.tenantId) &&
        (!params.chatId || !r.chatId || r.chatId === params.chatId) &&
        (r.role === undefined || r.role === "owner") &&
        r.userId?.trim()
      ) {
        owners.add(r.userId.trim());
      }
    }
  }
  return [...owners];
}

export async function handleProactiveCardAction(
  host: ProactiveActionHost,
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
  const authorized = isFeishuChannelOwnerAuthorized({
    appId: host.config.appId,
    instanceId: host.instanceId,
    tenantId: identity.tenantId,
    userId,
    chatId,
  });
  if (!authorized) {
    return toastResponse("warning", "仅会话 Owner 可以操作此卡片。");
  }

  const cfg = loadProactiveConfig(host.config.proactiveStateDir, { controlPath: host.config.controlPath });
  const store = new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath });
  const cards = new ProactiveCardStore(store.database);
  const client = host.client;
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
            instanceId: host.instanceId,
            tenantId: identity.tenantId,
            chatId,
          };
          const accept = host.accept;
          const bgTask = (async () => {
            let outcome: "succeeded" | "failed" = "succeeded";
            let detail = "";
            const bgStore = new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath });
            try {
              try {
                const sent = await host.sendPlainCardOrFallback(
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
                  identity: { instanceId: host.instanceId, tenantId: identity.tenantId, userId },
                  address: {
                    instanceId: host.instanceId,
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
              await host.enqueueProactiveCardUpdate(messageId, async () => {
                const bgCards = new ProactiveCardStore(bgStore.database);
                bgCards.finish(messageId, choice.key, outcome, detail);
                const rendered = bgCards.render(messageId);
                const meta = bgCards.getCardMeta(messageId);
                if (meta?.cardId) {
                  try {
                    await host.withSequenceRetry(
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
          host.trackBackground(bgTask);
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
        await host.withSequenceRetry(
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

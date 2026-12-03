import type { Database } from "bun:sqlite";
import { ProactiveStore } from "../proactive/store";
import { loadProactiveConfig } from "../proactive/types";
import { issueExchangeTicket } from "../web/auth-tickets";
import { enforceCardByteBudget } from "./card-budget";
import {
  FEISHU_CARD_HARD_LIMIT_BYTES,
  btnRow,
  cbBtn,
  escapeCardMarkdown,
  md,
  plain,
  urlBtn,
  type FeishuCardV2,
} from "./card-types";
import {
  buildMutationReceiptCardV2,
  buildSecurityGateCardV2,
} from "./cards-v2";
import { toastResponse, type FeishuCardCallbackResponse } from "./feishu-cardkit";
import {
  receivedAt,
  requiredString,
  type FeishuChannelConfig,
  type FeishuRawClient,
  type FeishuSdkAction,
  type FeishuSdkMessage,
} from "./feishu-helpers";
import { isFeishuChannelOwnerAuthorized } from "./feishu-proactive-action";
import {
  createFeishuRecallTransportFromClient,
  type FeishuRawClientLike,
} from "./feishu-transport-adapter";
import { recallExternalMessage } from "./message-recaller";
import type { ChannelEvent, ChannelMessage } from "./types";

const DEFAULT_WEB_BASE_URL = "http://127.0.0.1:4870";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isCardKit2Object(value: unknown): value is FeishuCardV2 {
  if (!isPlainRecord(value)) return false;
  if (value.schema === "2.0") return true;
  return isPlainRecord(value.body) && Array.isArray(value.body.elements);
}

function extractCardFallbackText(card: Record<string, unknown>, defaultText: string): string {
  const header = isPlainRecord(card.header) ? card.header : undefined;
  const title = header && isPlainRecord(header.title) ? header.title.content : undefined;
  if (typeof title === "string" && title.trim()) {
    return title.trim();
  }
  return defaultText.trim() || "Overload 交互卡片通知";
}

/**
 * P0-4: Extracts a structured CardKit 2.0 payload from either `(outbound as { card? }).card`
 * or a serialized CardKit 2.0 JSON string in `outbound.text`, enforcing the 28 KB UTF-8 budget.
 */
export function resolveStructuredOutboundCard(
  message: ChannelMessage,
): { card: FeishuCardV2; fallbackText: string } | null {
  const explicitCard = (message as ChannelMessage & { card?: Record<string, unknown> }).card;
  if (isCardKit2Object(explicitCard)) {
    const budgeted = enforceCardByteBudget(explicitCard, undefined, FEISHU_CARD_HARD_LIMIT_BYTES);
    const fallbackText =
      typeof message.text === "string" && message.text.trim() && !message.text.trim().startsWith("{")
        ? message.text.trim()
        : extractCardFallbackText(budgeted as unknown as Record<string, unknown>, message.text);
    return { card: budgeted, fallbackText };
  }

  const trimmed = typeof message.text === "string" ? message.text.trim() : "";
  if (trimmed.startsWith("{") && trimmed.endsWith("}") && trimmed.includes('"schema"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isCardKit2Object(parsed)) {
        const budgeted = enforceCardByteBudget(parsed, undefined, FEISHU_CARD_HARD_LIMIT_BYTES);
        return {
          card: budgeted,
          fallbackText: extractCardFallbackText(budgeted as unknown as Record<string, unknown>, "Overload 交互卡片"),
        };
      }
    } catch {
      // Fall through to normal text reply
    }
  }
  return null;
}

function openProactiveStoreIfConfigured(config: FeishuChannelConfig): { store: ProactiveStore; owned: boolean } | null {
  try {
    if (config.db) {
      const stateDir = config.proactiveStateDir ?? loadProactiveConfig(undefined, { controlPath: config.controlPath }).stateDir;
      return { store: new ProactiveStore(stateDir, { db: config.db }), owned: false };
    }
    if (!config.proactiveStateDir && !config.controlPath) {
      return null;
    }
    const cfg = loadProactiveConfig(config.proactiveStateDir, { controlPath: config.controlPath });
    return { store: new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath }), owned: true };
  } catch {
    return null;
  }
}

/**
 * P2-2: Persists business group non-mention messages (ambient_observe & vip_follow_signal)
 * into ProactiveStore observations & VIP signal events strictly silently (0 group replies).
 */
export function recordFeishuAmbientOrVipSignal(params: {
  config: FeishuChannelConfig;
  message: FeishuSdkMessage;
  chatId: string;
  chatMode: string;
  kind: "ambient_observe" | "vip_follow_signal";
  text: string;
}): { persisted: boolean; observationId?: string; isVip: boolean } {
  const isVip = params.kind === "vip_follow_signal";
  const handle = openProactiveStoreIfConfigured(params.config);
  if (!handle) {
    return { persisted: false, isVip };
  }
  try {
    const { store } = handle;
    const occurredMs = receivedAt(params.message.createTime);
    const snippet = params.text.replace(/\s+/g, " ").trim().slice(0, 80) || "(空消息)";
    const title = isVip
      ? `[VIP] ${params.message.senderId || "unknown"}: ${snippet}`
      : `[旁听] ${params.chatId}: ${snippet}`;
    const ingested = store.ingest({
      source: "feishu",
      coverage: isVip ? "vip_realtime" : "ambient_reservoir",
      observations: [
        {
          source: "feishu",
          externalId: params.message.messageId,
          title,
          body: params.text || params.message.content || "",
          occurredAt: new Date(occurredMs).toISOString(),
          metadata: {
            chatId: params.chatId,
            chatMode: params.chatMode,
            senderId: params.message.senderId ?? "",
            ...(params.message.rootId ? { rootId: params.message.rootId } : {}),
            ...(params.message.threadId ? { threadId: params.message.threadId } : {}),
            signalKind: params.kind,
            isVip,
            silentPublicReply: true,
          },
        },
      ],
    });
    if (isVip) {
      store.addEvent("feishu_vip_signal", title, params.message.messageId, {
        chatId: params.chatId,
        senderId: params.message.senderId ?? "",
        observationId: ingested.ids[0] ?? null,
        silentPublicReply: true,
      });
    } else {
      store.setSetting(`feishu:ambient_cursor:${params.chatId}`, {
        lastMessageId: params.message.messageId,
        updatedAt: Date.now(),
      });
    }
    return { persisted: true, observationId: ingested.ids[0], isVip };
  } catch {
    return { persisted: false, isVip };
  } finally {
    if (handle.owned) handle.store.close();
  }
}

/**
 * P1-1: Builds a V2 reverted mutation receipt card using `buildMutationReceiptCardV2`.
 */
export function buildRevertedMutationReceiptCard(params: {
  cardId: string;
  mutationId: string;
  resourceLabel: string;
  fromRevision: number;
  toRevision: number;
  summary: string;
}): FeishuCardV2 {
  return buildMutationReceiptCardV2({
    cardId: params.cardId,
    mutationId: params.mutationId,
    resourceLabel: params.resourceLabel,
    fromRevision: params.fromRevision,
    toRevision: params.toRevision,
    summary: params.summary,
    reverted: true,
  });
}

/**
 * P1-1: Handles V2 Security Gate decision callbacks (`kind === "security_gate_decision"`).
 */
export async function handleSecurityGateDecisionCallback(params: {
  instanceId: string;
  config: FeishuChannelConfig;
  client: FeishuRawClient;
  accept: (event: ChannelEvent) => Promise<void>;
  action: FeishuSdkAction;
  value: Record<string, unknown>;
  identity: { eventId: string; tenantId: string };
}): Promise<FeishuCardCallbackResponse> {
  const operatorId = requiredString(params.action.operator.openId, "operator");
  const chatId = requiredString(params.action.chatId, "chat");
  const allowed = isFeishuChannelOwnerAuthorized({
    appId: params.config.appId,
    instanceId: params.instanceId,
    tenantId: params.identity.tenantId,
    userId: operatorId,
    chatId,
  });
  if (!allowed) {
    return toastResponse("warning", "仅会话 Owner 可以审批安全门禁。");
  }
  const itemId = requiredString(params.value.itemId, "item_id");
  const rawRev = params.value.revision ?? params.value.targetVersion;
  const parsedRev = typeof rawRev === "number" ? rawRev : Number.parseInt(String(rawRev ?? "1"), 10);
  const revision = Number.isSafeInteger(parsedRev) ? parsedRev : 1;
  const answer = requiredString(params.value.answer ?? params.value.optionId, "answer");
  const grantScope = typeof params.value.grantScope === "string" ? params.value.grantScope : undefined;
  const digest = typeof params.value.digest === "string" ? params.value.digest : undefined;
  const rootMessageId =
    typeof params.value.rootMessageId === "string" && params.value.rootMessageId
      ? params.value.rootMessageId
      : undefined;
  const threadId =
    typeof params.value.threadId === "string" && params.value.threadId ? params.value.threadId : undefined;

  await params.accept({
    kind: "decision",
    eventId: params.identity.eventId,
    identity: { instanceId: params.instanceId, tenantId: params.identity.tenantId, userId: operatorId },
    address: {
      instanceId: params.instanceId,
      tenantId: params.identity.tenantId,
      chatId,
      ...(rootMessageId ? { rootMessageId } : {}),
      ...(threadId ? { threadId } : {}),
    },
    messageId: requiredString(params.action.messageId, "message"),
    itemId,
    revision,
    ...(digest ? { materialFingerprint: digest } : {}),
    answer: grantScope && answer === "approve" ? `${answer}:${grantScope}` : answer,
    receivedAt: Date.now(),
  });

  const isDenied = answer === "deny" || answer === "reject";
  const updatedCard = buildSecurityGateCardV2({
    cardId: typeof params.value.cardId === "string" ? params.value.cardId : params.action.messageId,
    itemId,
    approvalId: typeof params.value.approvalId === "string" ? params.value.approvalId : itemId,
    targetVersion: revision,
    digest,
    title: isDenied ? "安全门禁已拒绝" : "安全门禁已批准",
    humanConclusion: isDenied ? "Owner 已拒绝此高危操作请求。" : `Owner 已批准此操作（${grantScope ?? "once"}）。`,
    canonicalTarget: typeof params.value.canonicalTarget === "string" ? params.value.canonicalTarget : "(已记录)",
    expiresAt: Date.now(),
    evidenceDetails: [`操作人: ${operatorId}`, `决定: ${answer}`],
    state: isDenied ? "denied" : "resolved",
    receiptStage: "recorded",
  });
  await params.client.im.v1.message
    .patch({
      path: { message_id: params.action.messageId },
      data: { content: JSON.stringify(updatedCard) },
    })
    .catch(() => {});

  return toastResponse("success", isDenied ? "已拒绝该高危操作。" : "已批准，正在执行…");
}

/**
 * P1-1: Handles one-click external message recall callbacks (`kind === "revoke_external_message"`).
 */
export async function handleRevokeExternalMessageCallback(params: {
  instanceId: string;
  config: FeishuChannelConfig;
  client: FeishuRawClient;
  action: FeishuSdkAction;
  value: Record<string, unknown>;
  identity: { eventId: string; tenantId: string };
}): Promise<FeishuCardCallbackResponse> {
  const operatorId = requiredString(params.action.operator.openId, "operator");
  const chatId = requiredString(params.action.chatId, "chat");
  const allowed = isFeishuChannelOwnerAuthorized({
    appId: params.config.appId,
    instanceId: params.instanceId,
    tenantId: params.identity.tenantId,
    userId: operatorId,
    chatId,
  });
  if (!allowed) {
    return toastResponse("warning", "仅会话 Owner 可以撤回外发消息。");
  }
  const externalMessageId =
    typeof params.value.externalMessageId === "string" && params.value.externalMessageId.trim()
      ? params.value.externalMessageId.trim()
      : undefined;
  const approvalId =
    typeof params.value.approvalId === "string" && params.value.approvalId.trim()
      ? params.value.approvalId.trim()
      : undefined;
  const receiptId =
    typeof params.value.receiptId === "string" && params.value.receiptId.trim()
      ? params.value.receiptId.trim()
      : undefined;

  const handle = openProactiveStoreIfConfigured(params.config);
  if (!handle) {
    return toastResponse("error", "未配置控制数据库，无法执行消息撤回。");
  }
  try {
    const recallTransport =
      params.config.recallTransport ??
      createFeishuRecallTransportFromClient(params.client as unknown as FeishuRawClientLike);
    const result = await recallExternalMessage(
      handle.store.database,
      {
        receiptId,
        externalMessageId,
        approvalId,
        actor: operatorId,
        ownerId: operatorId,
        authorizedActors: [operatorId],
      },
      recallTransport,
    );
    if (!result.ok) {
      if (result.reason === "already_recalled") {
        return toastResponse("info", "该外发消息此前已撤回，无需重复操作。");
      }
      if (result.reason === "not_found") {
        return toastResponse("warning", "未找到对应的外发消息回执，无法撤回。");
      }
      if (result.reason === "unauthorized") {
        return toastResponse("warning", "当前账号无权撤回此消息。");
      }
      return toastResponse("error", `消息撤回失败：${result.error ?? result.reason}`);
    }

    const recalledCard = buildSecurityGateCardV2({
      cardId: typeof params.value.cardId === "string" ? params.value.cardId : params.action.messageId,
      itemId: typeof params.value.itemId === "string" ? params.value.itemId : result.externalMessageId,
      approvalId: approvalId ?? result.receipt.approvalId ?? result.externalMessageId,
      targetVersion: typeof params.value.targetVersion === "number" ? params.value.targetVersion : 1,
      title: "外发消息已撤回",
      humanConclusion: `外发消息 \`${result.externalMessageId}\` 已由 Owner 撤回并记入审计台账。`,
      canonicalTarget: result.externalMessageId,
      expiresAt: result.recalledAt,
      evidenceDetails: [`撤回人: ${result.recallActor}`, `撤回时间: ${result.recalledAt}`],
      state: "resolved",
      receiptStage: "observed",
      externalMessageId: result.externalMessageId,
      messageRecalled: true,
    });
    await params.client.im.v1.message
      .patch({
        path: { message_id: params.action.messageId },
        data: { content: JSON.stringify(recalledCard) },
      })
      .catch(() => {});

    return toastResponse("success", `已撤回外发消息 ${result.externalMessageId.slice(0, 14)}…`);
  } finally {
    if (handle.owned) handle.store.close();
  }
}

/**
 * P2-3: Builds the `/manager` summary card with an HMAC-signed `issueExchangeTicket` Web deep link
 * and a `triage_now` immediate triage trigger button.
 */
export function buildManagerSummaryCardV2(params: {
  config: FeishuChannelConfig;
  chatId: string;
}): { card: FeishuCardV2; fallbackText: string; deepLinkUrl: string } {
  const webBaseUrl = (params.config.webBaseUrl ?? process.env.OVERLOAD_WEB_BASE_URL ?? DEFAULT_WEB_BASE_URL).replace(
    /\/+$/,
    "",
  );
  let pendingApprovals = 0;
  let activeTasks = 0;
  let totalObservations = 0;
  let vipSignals = 0;
  let deepLinkUrl = `${webBaseUrl}/v2/`;

  const handle = openProactiveStoreIfConfigured(params.config);
  if (handle) {
    try {
      const { store } = handle;
      pendingApprovals = store.listPendingApprovals().length;
      const tasks = store.listTasks();
      activeTasks = tasks.filter((t) => t.status === "running" || t.status === "queued" || t.status === "inbox").length;
      const obs = store.listObservations(100);
      totalObservations = obs.length;
      vipSignals = obs.filter((o) => Boolean((o.metadata as Record<string, unknown> | undefined)?.isVip)).length;
      const issued = issueExchangeTicket(store.database, {
        targetPath: "/v2/",
        focusRef: "manager",
      });
      deepLinkUrl = `${webBaseUrl}${issued.exchangePath}`;
    } catch {
      // Fallback to un-ticketed base URL only if store unavailable
    } finally {
      if (handle.owned) handle.store.close();
    }
  }

  const lines = [
    `**待拍板门禁**：${pendingApprovals} 项`,
    `**进行中/待处理任务**：${activeTasks} 项`,
    `**近期旁听材料池**：${totalObservations} 条（含 VIP 信号 ${vipSignals} 条）`,
  ];
  const card = enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain("🧭 Overload 管理台摘要"),
        subtitle: plain("安全交换票据已签发 · 单次有效 15 分钟"),
        template: "blue",
      },
      body: {
        direction: "vertical",
        elements: [
          md(lines.join("\n")),
          btnRow([
            urlBtn("打开 Web 工作台", deepLinkUrl, "primary"),
            cbBtn("⚡ 立即分诊 (triage_now)", "default", {
              kind: "triage_now",
              action: "triage_now",
              chatId: params.chatId,
            }),
          ]),
        ],
      },
    },
    deepLinkUrl,
    FEISHU_CARD_HARD_LIMIT_BYTES,
  );
  return {
    card,
    fallbackText: `Overload 管理台摘要：待审批 ${pendingApprovals}，任务 ${activeTasks}，旁听 ${totalObservations}（VIP ${vipSignals}）。工作台：${deepLinkUrl}`,
    deepLinkUrl,
  };
}

/**
 * P2-3: Executes immediate proactive triage convergence (`triage_now`) and returns a JSON 2.0 receipt card.
 */
export async function executeFeishuTriageNow(params: {
  config: FeishuChannelConfig;
  chatId: string;
  actorId: string;
}): Promise<{ card: FeishuCardV2; summary: string }> {
  let summary = "";
  let scannedObservations = 0;
  let vipCount = 0;
  let pendingApprovals = 0;

  if (params.config.executeTriageNow) {
    const custom = await params.config.executeTriageNow({
      chatId: params.chatId,
      actorId: params.actorId,
    });
    summary = custom.summary;
    scannedObservations = custom.scannedObservations ?? 0;
    vipCount = custom.vipCount ?? 0;
    pendingApprovals = custom.pendingApprovals ?? 0;
  } else {
    const handle = openProactiveStoreIfConfigured(params.config);
    if (handle) {
      try {
        const { store } = handle;
        const obs = store.listObservations(50);
        scannedObservations = obs.length;
        vipCount = obs.filter((o) => Boolean((o.metadata as Record<string, unknown> | undefined)?.isVip)).length;
        pendingApprovals = store.listPendingApprovals().length;
        summary = `已收敛 ${scannedObservations} 条观测记录（含 ${vipCount} 条 VIP 信号），当前待审批门禁 ${pendingApprovals} 项。`;
        store.addEvent("triage_now_executed", summary, params.chatId, {
          actorId: params.actorId,
          scannedObservations,
          vipCount,
          pendingApprovals,
        });
      } finally {
        if (handle.owned) handle.store.close();
      }
    } else {
      summary = "已完成即时分诊收敛（当前未挂载持久化观测库）。";
    }
  }

  const card = enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain("⚡ 即时分诊收敛回执 (triage_now)"),
        subtitle: plain(`触发人 ${params.actorId}`),
        template: "turquoise",
      },
      body: {
        direction: "vertical",
        elements: [
          md(
            [
              `**收敛结论**：${escapeCardMarkdown(summary)}`,
              `- 扫描观测：${scannedObservations} 条`,
              `- VIP 信号：${vipCount} 条`,
              `- 待拍板门禁：${pendingApprovals} 项`,
            ].join("\n"),
          ),
        ],
      },
    },
    undefined,
    FEISHU_CARD_HARD_LIMIT_BYTES,
  );
  return { card, summary };
}

/** Dispatches V2 card action callbacks (security_gate_decision, revoke_external_message, triage_now, undo/mutation_receipt). Returns null if not handled. */
export async function dispatchFeishuV2CardAction(params: {
  instanceId: string;
  config: FeishuChannelConfig;
  client: FeishuRawClient;
  accept: (event: ChannelEvent) => Promise<void>;
  sendCard: (
    address: { instanceId: string; tenantId: string; chatId: string },
    replyTo: string | undefined,
    card: Record<string, unknown>,
    fallbackText: string,
  ) => Promise<unknown>;
  action: FeishuSdkAction;
  value: Record<string, unknown>;
  identity: { eventId: string; tenantId: string };
}): Promise<FeishuCardCallbackResponse | null> {
  const { value, action, identity } = params;
  if (value.kind === "security_gate_decision") {
    return handleSecurityGateDecisionCallback(params);
  }
  if (value.kind === "revoke_external_message") {
    return handleRevokeExternalMessageCallback(params);
  }
  if (value.kind === "triage_now") {
    const operatorId = requiredString(action.operator.openId, "operator");
    const chatId = requiredString(action.chatId, "chat");
    const allowed = isFeishuChannelOwnerAuthorized({
      appId: params.config.appId,
      instanceId: params.instanceId,
      tenantId: identity.tenantId,
      userId: operatorId,
      chatId,
    });
    if (!allowed) return toastResponse("warning", "仅会话 Owner 可以触发立即分诊。");
    const triaged = await executeFeishuTriageNow({ config: params.config, chatId, actorId: operatorId });
    await params.sendCard(
      { instanceId: params.instanceId, tenantId: identity.tenantId, chatId },
      action.messageId,
      triaged.card as unknown as Record<string, unknown>,
      triaged.summary,
    ).catch(() => {});
    return toastResponse("success", triaged.summary.slice(0, 60));
  }
  if (value.kind === "undo_action" || value.kind === "mutation_receipt_action") {
    const token = requiredString(value.undoToken ?? value.mutationId, "undo_token");
    const allowed = isFeishuChannelOwnerAuthorized({
      appId: params.config.appId,
      instanceId: params.instanceId,
      tenantId: identity.tenantId,
      userId: requiredString(action.operator.openId, "operator"),
      chatId: requiredString(action.chatId, "chat"),
    });
    if (!allowed) return toastResponse("warning", "仅会话 Owner 可以撤销此操作。");
    const result = params.config.executeUndo ? params.config.executeUndo(token) : { ok: false, summary: "撤销能力未配置。" };
    if (result.ok) {
      const revertedCard = buildRevertedMutationReceiptCard({
        cardId: typeof value.cardId === "string" ? value.cardId : action.messageId,
        mutationId: token,
        resourceLabel: typeof value.resourceLabel === "string" ? value.resourceLabel : "变更回执",
        fromRevision: typeof value.fromRevision === "number" ? value.fromRevision : 0,
        toRevision: typeof value.toRevision === "number" ? value.toRevision : 1,
        summary: result.summary,
      });
      await params.client.im.v1.message
        .patch({ path: { message_id: action.messageId }, data: { content: JSON.stringify(revertedCard) } })
        .catch(() => {});
    }
    return toastResponse(result.ok ? "success" : "warning", result.summary);
  }
  return null;
}

/** Handles /manager and /triage_now mechanical commands directly without LLM tokens. Returns true if handled. */
export async function handleFeishuV2MechanicalCommand(params: {
  instanceId: string;
  config: FeishuChannelConfig;
  command: string;
  message: FeishuSdkMessage;
  chatId: string;
  tenantId: string;
  sendCard: (
    address: { instanceId: string; tenantId: string; chatId: string; rootMessageId?: string; threadId?: string },
    replyTo: string | undefined,
    card: Record<string, unknown>,
    fallbackText: string,
  ) => Promise<unknown>;
}): Promise<boolean> {
  if (params.command !== "manager" && params.command !== "triage_now") return false;
  const addr = {
    instanceId: params.instanceId,
    tenantId: params.tenantId,
    chatId: params.chatId,
    ...(params.message.rootId ? { rootMessageId: params.message.rootId } : {}),
    ...(params.message.threadId ? { threadId: params.message.threadId } : {}),
  };
  const replyTo = params.message.rootId ?? params.message.messageId;
  if (params.command === "manager") {
    const built = buildManagerSummaryCardV2({ config: params.config, chatId: params.chatId });
    await params.sendCard(addr, replyTo, built.card as unknown as Record<string, unknown>, built.fallbackText);
    return true;
  }
  const triaged = await executeFeishuTriageNow({
    config: params.config,
    chatId: params.chatId,
    actorId: requiredString(params.message.senderId, "sender"),
  });
  await params.sendCard(addr, replyTo, triaged.card as unknown as Record<string, unknown>, triaged.summary);
  return true;
}

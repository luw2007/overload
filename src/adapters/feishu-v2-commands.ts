import type { Database } from "bun:sqlite";
import { SignalTriageRuleStore } from "../proactive/triage-rules";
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
  assertOkResponse,
  toastResponse,
  type FeishuCardCallbackResponse,
} from "./feishu-cardkit";
import { loadFeishuConfig } from "./feishu-config";
import {
  receivedAt,
  requiredString,
  type FeishuChannelConfig,
  type FeishuRawClient,
  type FeishuSdkAction,
  type FeishuSdkMessage,
} from "./feishu-helpers";
import {
  isFeishuChannelOwnerAuthorized,
  resolveFeishuChannelOwnerIds,
} from "./feishu-proactive-action";
import {
  resolveDefaultWebBaseUrl,
  resolveWebTicketHmacSecret,
} from "./service-lifecycle-bridge";
import { ensureAdapterSchema } from "./store";
import type { ChannelEvent } from "./types";
import {
  buildRevertedMutationReceiptCard,
  handleRevokeExternalMessageCallback,
  handleSecurityGateDecisionCallback,
  openProactiveStoreIfConfigured,
  updateFeishuV2Card,
} from "./feishu-v2-ops";

/**
 * P0-8: Builds the `/manager` summary card with an HMAC-signed `issueExchangeTicket` Web deep link
 * targeting `/` (index.html) and a `triage_now` immediate triage trigger button.
 */
export function buildManagerSummaryCardV2(params: {
  config: FeishuChannelConfig;
  chatId: string;
}): { card: FeishuCardV2; fallbackText: string; deepLinkUrl: string } {
  const webBaseUrl = resolveDefaultWebBaseUrl(params.config.webBaseUrl);
  let pendingApprovals = 0;
  let activeTasks = 0;
  let totalObservations = 0;
  let vipSignals = 0;
  let deepLinkUrl = `${webBaseUrl}/`;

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
      const hmacSecret = resolveWebTicketHmacSecret(store.database);
      const issued = issueExchangeTicket(store.database, {
        targetPath: "/",
        focusRef: "manager",
        hmacSecret,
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

function buildGroupManagerNoticeCard(sentToPrivate: boolean): { card: FeishuCardV2; fallbackText: string } {
  const bodyText = sentToPrivate
    ? "已通过**私聊**向您发送管理台安全入口卡片（为保护一次性免登票据，群聊中不展示登录链接）。"
    : "为保护一次性免登票据，`/manager` 不会在群聊中公开下发登录链接。请**私聊机器人**并发送 `/manager` 获取安全入口。";
  const card = enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain("🔒 管理台入口安全提示"),
        subtitle: plain(sentToPrivate ? "已转私聊发送" : "请在私聊中执行 /manager"),
        template: "wathet",
      },
      body: {
        direction: "vertical",
        elements: [md(bodyText)],
      },
    },
    undefined,
    FEISHU_CARD_HARD_LIMIT_BYTES,
  );
  return {
    card,
    fallbackText: sentToPrivate
      ? "已通过私聊向您发送管理台安全入口卡片（群聊中不公开展示一次性免登票据）。"
      : "为保护一次性免登票据，/manager 不会在群聊中公开下发登录链接。请私聊机器人并发送 /manager 获取安全入口。",
  };
}

/**
 * Runs real rule-based proactive triage convergence over recent observations using `SignalTriageRuleStore`.
 */
export function runProactiveTriageConvergence(
  store: ProactiveStore,
  params: { chatId: string; actorId: string; nowMs?: number },
): {
  summary: string;
  scannedObservations: number;
  vipCount: number;
  pendingApprovals: number;
  mutedCount: number;
  boostedCount: number;
  matchedRuleCount: number;
} {
  const nowMs = params.nowMs ?? Date.now();
  const obs = store.listObservations(50);
  const scannedObservations = obs.length;
  const vipCount = obs.filter((o) => Boolean((o.metadata as Record<string, unknown> | undefined)?.isVip)).length;
  const pendingApprovals = store.listPendingApprovals().length;

  const triageRules = new SignalTriageRuleStore(store.database);
  const candidateSignals = obs.map((o) => {
    const meta = (o.metadata ?? {}) as Record<string, unknown>;
    return {
      id: o.id,
      source: o.source,
      title: o.title,
      summary: o.body.slice(0, 280),
      urgent: Boolean(meta.isVip || meta.urgent),
      message: {
        chatId: typeof meta.chatId === "string" ? meta.chatId : undefined,
        chatName: typeof meta.chatName === "string" ? meta.chatName : undefined,
        text: o.body,
      },
    };
  });

  const triaged = triageRules.applyToSignals(candidateSignals, nowMs);
  const boostedCount = triaged.items.filter((item) => item.urgent).length;
  const matchedRuleCount = triaged.matchedRuleIds.length;
  const keptCount = triaged.items.length;

  store.setSetting(`feishu:triage_cursor:${params.chatId}`, {
    triagedAt: nowMs,
    actorId: params.actorId,
    scannedObservations,
    keptCount,
    mutedCount: triaged.mutedCount,
    boostedCount,
    matchedRuleIds: triaged.matchedRuleIds,
  });

  const summary = `已完成分诊收敛：扫描 ${scannedObservations} 条观测，保留 ${keptCount} 条（高优/VIP ${boostedCount} 条），规则静默 ${triaged.mutedCount} 条（命中 ${matchedRuleCount} 条规则），待审批门禁 ${pendingApprovals} 项。`;
  store.addEvent("triage_now_executed", summary, params.chatId, {
    actorId: params.actorId,
    scannedObservations,
    vipCount,
    pendingApprovals,
    keptCount,
    mutedCount: triaged.mutedCount,
    boostedCount,
    matchedRuleIds: triaged.matchedRuleIds,
  });

  return {
    summary,
    scannedObservations,
    vipCount,
    pendingApprovals,
    mutedCount: triaged.mutedCount,
    boostedCount,
    matchedRuleCount,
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
        const res = runProactiveTriageConvergence(handle.store, {
          chatId: params.chatId,
          actorId: params.actorId,
        });
        summary = res.summary;
        scannedObservations = res.scannedObservations;
        vipCount = res.vipCount;
        pendingApprovals = res.pendingApprovals;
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
    ).catch((err) => {
      console.warn("[feishu-v2-ops] triage_now sendCard failed:", err instanceof Error ? err.message : String(err));
    });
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
      const explicitCardId = typeof value.cardId === "string" ? value.cardId : undefined;
      const revertedCard = buildRevertedMutationReceiptCard({
        cardId: explicitCardId ?? action.messageId,
        mutationId: token,
        resourceLabel: typeof value.resourceLabel === "string" ? value.resourceLabel : "变更回执",
        fromRevision: typeof value.fromRevision === "number" ? value.fromRevision : 0,
        toRevision: typeof value.toRevision === "number" ? value.toRevision : 1,
        summary: result.summary,
      });
      await updateFeishuV2Card({
        client: params.client,
        db: params.config.db,
        messageId: action.messageId,
        explicitCardId,
        card: revertedCard,
        contextLabel: "undo_action",
      });
    }
    return toastResponse(result.ok ? "success" : "warning", result.summary);
  }
  return null;
}

/**
 * Handles /manager and /triage_now mechanical commands directly without LLM tokens.
 * - Deduplicates via `channel_inbound` when a database is available.
 * - Never broadcasts one-time `/manager` auth tickets into group chats (`chatType !== "p2p"`).
 * Returns true if handled.
 */
export async function handleFeishuV2MechanicalCommand(params: {
  instanceId: string;
  config: FeishuChannelConfig;
  command: string;
  message: FeishuSdkMessage;
  chatId: string;
  tenantId: string;
  eventId?: string;
  sendCard: (
    address: { instanceId: string; tenantId: string; chatId: string; rootMessageId?: string; threadId?: string },
    replyTo: string | undefined,
    card: Record<string, unknown>,
    fallbackText: string,
  ) => Promise<unknown>;
  sendPrivateCard?: (
    operatorOpenId: string,
    card: Record<string, unknown>,
    fallbackText: string,
  ) => Promise<boolean>;
}): Promise<boolean> {
  if (params.command !== "manager" && params.command !== "triage_now") return false;

  // P2: Durable deduplication in `channel_inbound` for `/manager` and `/triage_now`.
  const dedupeEventId =
    params.eventId?.trim() || `mechanical:${params.command}:${params.message.messageId}`;
  const dedupeHandle = openProactiveStoreIfConfigured(params.config);
  if (dedupeHandle) {
    try {
      const db = dedupeHandle.store.database;
      ensureAdapterSchema(db);
      const inserted = db.run(
        "INSERT OR IGNORE INTO channel_inbound(instance_id,event_id,payload,received_at) VALUES(?,?,?,?)",
        [
          params.instanceId,
          dedupeEventId,
          JSON.stringify({
            kind: "mechanical_command",
            command: params.command,
            messageId: params.message.messageId,
            chatId: params.chatId,
          }),
          receivedAt(params.message.createTime),
        ],
      );
      if (inserted.changes === 0) {
        return true;
      }
    } finally {
      if (dedupeHandle.owned) dedupeHandle.store.close();
    }
  }

  const addr = {
    instanceId: params.instanceId,
    tenantId: params.tenantId,
    chatId: params.chatId,
    ...(params.message.rootId ? { rootMessageId: params.message.rootId } : {}),
    ...(params.message.threadId ? { threadId: params.message.threadId } : {}),
  };
  const replyTo = params.message.rootId ?? params.message.messageId;

  if (params.command === "manager") {
    const isP2p = params.message.chatType === "p2p";
    if (isP2p) {
      const built = buildManagerSummaryCardV2({ config: params.config, chatId: params.chatId });
      await params.sendCard(addr, replyTo, built.card as unknown as Record<string, unknown>, built.fallbackText);
      return true;
    }

    // P0-8: Group chat — NEVER broadcast one-time auth tickets in public groups.
    const operatorOpenId = params.message.senderId?.trim();
    let deliveredPrivately = false;
    if (params.sendPrivateCard && operatorOpenId) {
      const built = buildManagerSummaryCardV2({ config: params.config, chatId: params.chatId });
      try {
        deliveredPrivately = await params.sendPrivateCard(
          operatorOpenId,
          built.card as unknown as Record<string, unknown>,
          built.fallbackText,
        );
      } catch (err) {
        console.warn(
          "[feishu-v2-ops] /manager private P2P delivery failed:",
          err instanceof Error ? err.message : String(err),
        );
        deliveredPrivately = false;
      }
    }
    const notice = buildGroupManagerNoticeCard(deliveredPrivately);
    await params.sendCard(addr, replyTo, notice.card as unknown as Record<string, unknown>, notice.fallbackText);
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

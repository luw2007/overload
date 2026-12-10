import type { Database } from "bun:sqlite";
import type { ProactiveStore } from "../proactive/store";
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
  buildFormAskCardV2,
  buildInlineChoiceCardV2,
  buildThreadContractCardM1,
} from "./cards-v2";
import {
  assertOkResponse,
  toastResponse,
  type FeishuCardCallbackResponse,
} from "./feishu-cardkit";
import { loadFeishuConfig } from "./feishu-config";
import { resolveStoredCardContent } from "./feishu-cli-ask";
import {
  decodeFormAnswer,
  extractFormValue,
  formatFormSummary,
  stripSubmitButtonEcho,
} from "./feishu-forms";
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

function mapDecisionAcceptErrorToToast(error: unknown): FeishuCardCallbackResponse | null {
  const code = error instanceof Error ? error.message : String(error);
  if (code === "decision_owner_mismatch") {
    return toastResponse("warning", "仅会话 Owner 可以提交决定。");
  }
  if (
    code === "stale_decision" ||
    code === "stale attention revision" ||
    code === "target_version_mismatch" ||
    code === "decision_material_unavailable" ||
    code === "decision_card_mismatch" ||
    code === "decision_conversation_mismatch"
  ) {
    return toastResponse("warning", "该决定已更新或失效，请刷新后查看当前状态。");
  }
  if (code === "already_consumed" || code === "expired" || code === "owner_conflict") {
    return toastResponse(
      "info",
      code === "already_consumed"
        ? "该决定已在其他入口被记录，本次回答不会重复生效。"
        : code === "expired"
          ? "该决定已过期，本次回答不会生效。"
          : "该决定由其他入口持有，本次回答不会生效。",
    );
  }
  if (code === "invalid_option") {
    return toastResponse("warning", "不支持的选项，请刷新卡片后重试。");
  }
  return null;
}

function parseOptionalRevision(value: Record<string, unknown>): number | null {
  const raw = value.revision ?? value.targetVersion;
  if (typeof raw === "number" && Number.isSafeInteger(raw)) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return null;
}

function runInBackgroundOrAwait(
  trackBackground: ((task: Promise<void>) => void) | undefined,
  work: () => Promise<void>,
): Promise<void> | void {
  const task = work().catch((err) => {
    console.warn("[feishu-v2-commands] background card update failed:", err instanceof Error ? err.message : String(err));
  });
  if (trackBackground) {
    trackBackground(task);
    return;
  }
  return task;
}

/**
 * Dispatches V2 card action callbacks:
 * - `security_gate_decision`, `revoke_external_message`, `triage_now`, `undo_action`/`mutation_receipt_action`
 * - `ask_inline_choice`, `ask_form_submit`, `topic_control`
 * Fast-acks with sync Toast (<2.5s) and performs card PATCH asynchronously via `trackBackground`.
 * Returns null if not handled.
 */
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
  trackBackground?: (task: Promise<void>) => void;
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

  if (value.kind === "ask_inline_choice") {
    const operatorId = requiredString(action.operator.openId, "operator");
    const chatId = requiredString(action.chatId, "chat");
    const messageId = requiredString(action.messageId, "message");
    const allowed = isFeishuChannelOwnerAuthorized({
      appId: params.config.appId,
      instanceId: params.instanceId,
      tenantId: identity.tenantId,
      userId: operatorId,
      chatId,
    });
    if (!allowed) return toastResponse("warning", "仅会话 Owner 可以提交选择。");

    const chosen = requiredString(value.answer ?? value.optionId, "answer");
    const itemId = typeof value.itemId === "string" && value.itemId ? value.itemId : undefined;
    const askId = typeof value.askId === "string" && value.askId ? value.askId : itemId;
    const explicitCardId = typeof value.cardId === "string" ? value.cardId : undefined;
    const rootMessageId = typeof value.rootMessageId === "string" && value.rootMessageId ? value.rootMessageId : undefined;
    const threadId = typeof value.threadId === "string" && value.threadId ? value.threadId : undefined;
    const revision = parseOptionalRevision(value);
    const address = {
      instanceId: params.instanceId,
      tenantId: identity.tenantId,
      chatId,
      ...(rootMessageId ? { rootMessageId } : {}),
      ...(threadId ? { threadId } : {}),
    };

    try {
      if (itemId && revision !== null && typeof value.materialFingerprint === "string") {
        await params.accept({
          kind: "decision",
          eventId: identity.eventId,
          identity: { instanceId: params.instanceId, tenantId: identity.tenantId, userId: operatorId },
          address,
          messageId,
          itemId,
          revision,
          materialFingerprint: value.materialFingerprint,
          answer: chosen,
          receivedAt: Date.now(),
        });
      } else {
        await params.accept({
          kind: "message",
          eventId: identity.eventId,
          identity: { instanceId: params.instanceId, tenantId: identity.tenantId, userId: operatorId },
          address,
          messageId,
          text: chosen,
          receivedAt: Date.now(),
        });
      }
    } catch (error) {
      const mapped = mapDecisionAcceptErrorToToast(error);
      if (mapped) return mapped;
      throw error;
    }

    const storedChoice = resolveStoredCardContent(params.config.db, itemId, {
      title: typeof value.title === "string" && value.title ? value.title : "快速选择",
      prompt: typeof value.prompt === "string" && value.prompt ? value.prompt : `已选择：${chosen}`,
      options: [chosen],
    });
    const updatedCard = buildInlineChoiceCardV2({
      cardId: explicitCardId ?? messageId,
      itemId: itemId ?? messageId,
      askId: askId ?? messageId,
      title: storedChoice.title,
      prompt: storedChoice.prompt,
      options: storedChoice.options.map((opt) => ({ label: opt, value: opt })),
      selectedValue: chosen,
      mutSeq: 1,
    });
    await runInBackgroundOrAwait(params.trackBackground, async () => {
      await updateFeishuV2Card({
        client: params.client,
        db: params.config.db,
        messageId,
        explicitCardId,
        card: updatedCard,
        contextLabel: "ask_inline_choice",
      });
    });
    return toastResponse("success", `已选择：${chosen.slice(0, 32)}`);
  }

  if (value.kind === "ask_form_submit") {
    const operatorId = requiredString(action.operator.openId, "operator");
    const chatId = requiredString(action.chatId, "chat");
    const messageId = requiredString(action.messageId, "message");
    const allowed = isFeishuChannelOwnerAuthorized({
      appId: params.config.appId,
      instanceId: params.instanceId,
      tenantId: identity.tenantId,
      userId: operatorId,
      chatId,
    });
    if (!allowed) return toastResponse("warning", "仅会话 Owner 可以提交表单。");

    const rawFormValue = extractFormValue(action.raw) ?? extractFormValue(action);
    if (!rawFormValue) {
      return toastResponse("warning", "请填写内容后再提交。");
    }
    const cleanedFormValue = stripSubmitButtonEcho(rawFormValue);
    const decoded = decodeFormAnswer(cleanedFormValue);
    if (!decoded) {
      return toastResponse("warning", "请填写内容后再提交。");
    }
    const submittedSummary = formatFormSummary(cleanedFormValue);

    const itemId = typeof value.itemId === "string" && value.itemId ? value.itemId : undefined;
    const askId = typeof value.askId === "string" && value.askId ? value.askId : itemId;
    const explicitCardId = typeof value.cardId === "string" ? value.cardId : undefined;
    const rootMessageId = typeof value.rootMessageId === "string" && value.rootMessageId ? value.rootMessageId : undefined;
    const threadId = typeof value.threadId === "string" && value.threadId ? value.threadId : undefined;
    const revision = parseOptionalRevision(value);
    const address = {
      instanceId: params.instanceId,
      tenantId: identity.tenantId,
      chatId,
      ...(rootMessageId ? { rootMessageId } : {}),
      ...(threadId ? { threadId } : {}),
    };

    try {
      if (itemId && revision !== null && typeof value.materialFingerprint === "string") {
        await params.accept({
          kind: "decision",
          eventId: identity.eventId,
          identity: { instanceId: params.instanceId, tenantId: identity.tenantId, userId: operatorId },
          address,
          messageId,
          itemId,
          revision,
          materialFingerprint: value.materialFingerprint,
          answer: decoded,
          formValue: cleanedFormValue,
          receivedAt: Date.now(),
        });
      } else {
        await params.accept({
          kind: "message",
          eventId: identity.eventId,
          identity: { instanceId: params.instanceId, tenantId: identity.tenantId, userId: operatorId },
          address,
          messageId,
          text: decoded,
          receivedAt: Date.now(),
        });
      }
    } catch (error) {
      const mapped = mapDecisionAcceptErrorToToast(error);
      if (mapped) return mapped;
      throw error;
    }

    const storedForm = resolveStoredCardContent(params.config.db, itemId, {
      title: typeof value.title === "string" && value.title ? value.title : "表单提交",
      prompt: typeof value.prompt === "string" && value.prompt ? value.prompt : "已完成信息收集",
    });
    const updatedCard = buildFormAskCardV2({
      cardId: explicitCardId ?? messageId,
      itemId: itemId ?? messageId,
      askId: askId ?? messageId,
      title: storedForm.title,
      prompt: storedForm.prompt,
      fields: storedForm.fields,
      submittedSummary,
      submittedValues: cleanedFormValue,
      mutSeq: 1,
    });
    await runInBackgroundOrAwait(params.trackBackground, async () => {
      await updateFeishuV2Card({
        client: params.client,
        db: params.config.db,
        messageId,
        explicitCardId,
        card: updatedCard,
        contextLabel: "ask_form_submit",
      });
    });
    return toastResponse("success", `已提交：${submittedSummary.slice(0, 40)}`);
  }

  if (value.kind === "topic_control") {
    const operatorId = requiredString(action.operator.openId, "operator");
    const chatId = requiredString(action.chatId, "chat");
    const messageId = requiredString(action.messageId, "message");
    const allowed = isFeishuChannelOwnerAuthorized({
      appId: params.config.appId,
      instanceId: params.instanceId,
      tenantId: identity.tenantId,
      userId: operatorId,
      chatId,
    });
    if (!allowed) return toastResponse("warning", "仅会话 Owner 可以操作话题控制。");

    const controlAction = String(value.action ?? value.command ?? "").trim().toLowerCase();
    const topicId = typeof value.topicId === "string" ? value.topicId : "";
    const workId = typeof value.workId === "string" ? value.workId : undefined;
    const explicitCardId = typeof value.cardId === "string" ? value.cardId : undefined;
    let rootMessageId = typeof value.rootMessageId === "string" && value.rootMessageId ? value.rootMessageId : undefined;
    let threadId = typeof value.threadId === "string" && value.threadId ? value.threadId : undefined;

    if (!rootMessageId || !threadId) {
      const resolveHandle = openProactiveStoreIfConfigured(params.config);
      if (resolveHandle) {
        try {
          const db = resolveHandle.store.database;
          if (topicId) {
            try {
              const topicRow = db
                .query("SELECT feishu_root_om_id, feishu_omt_id FROM personal_topics WHERE id=? LIMIT 1")
                .get(topicId) as { feishu_root_om_id: string | null; feishu_omt_id: string | null } | null;
              if (!rootMessageId && topicRow?.feishu_root_om_id) rootMessageId = topicRow.feishu_root_om_id;
              if (!threadId && topicRow?.feishu_omt_id) threadId = topicRow.feishu_omt_id;
            } catch {
              // personal_topics may not exist in adapter-only databases
            }
          }
          if (!rootMessageId || !threadId) {
            try {
              ensureAdapterSchema(db);
              if (workId) {
                const convRow = db
                  .query("SELECT address FROM conversations WHERE work_id=? ORDER BY created_at DESC LIMIT 1")
                  .get(workId) as { address: string } | null;
                if (convRow?.address) {
                  const parsed = JSON.parse(convRow.address) as { rootMessageId?: string; threadId?: string };
                  if (!rootMessageId && parsed.rootMessageId) rootMessageId = parsed.rootMessageId;
                  if (!threadId && parsed.threadId) threadId = parsed.threadId;
                }
              }
              if (!rootMessageId || !threadId) {
                const ledgerRow = db
                  .query("SELECT root_message_id, thread_id FROM channel_outbound_ledger WHERE message_id=? LIMIT 1")
                  .get(messageId) as { root_message_id: string | null; thread_id: string | null } | null;
                if (!rootMessageId && ledgerRow?.root_message_id) rootMessageId = ledgerRow.root_message_id;
                if (!threadId && ledgerRow?.thread_id) threadId = ledgerRow.thread_id;
              }
            } catch {
              // ignore adapter lookup errors
            }
          }
        } finally {
          if (resolveHandle.owned) resolveHandle.store.close();
        }
      }
    }

    const address = {
      instanceId: params.instanceId,
      tenantId: identity.tenantId,
      chatId,
      ...(rootMessageId ? { rootMessageId } : {}),
      ...(threadId ? { threadId } : {}),
    };

    if (controlAction === "cancel") {
      try {
        await params.accept({
          kind: "message",
          eventId: identity.eventId,
          identity: { instanceId: params.instanceId, tenantId: identity.tenantId, userId: operatorId },
          address,
          messageId,
          text: "/cancel",
          receivedAt: Date.now(),
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg === "conversation_not_found") {
          return toastResponse("info", "当前话题没有进行中的任务。");
        }
        return toastResponse("warning", `中止任务失败：${msg}`);
      }

      const cancelledCard = buildThreadContractCardM1({
        cardId: explicitCardId ?? messageId,
        topicId: topicId || messageId,
        workId,
        rootMessageId,
        threadId,
        title: `已中止 · ${topicId || "话题任务"}`,
        workspacePath: typeof value.workspacePath === "string" ? value.workspacePath : "(已中止)",
        guardrails: ["Owner 已通过话题控制按钮发起中止请求。"],
        mutSeq: 1,
      });
      await runInBackgroundOrAwait(params.trackBackground, async () => {
        await updateFeishuV2Card({
          client: params.client,
          db: params.config.db,
          messageId,
          explicitCardId,
          card: cancelledCard,
          contextLabel: "topic_control_cancel",
        });
      });
      return toastResponse("success", "已发起中止任务请求。");
    }

    if (controlAction === "status" || controlAction === "refresh") {
      let statusLine = "话题状态正常，暂无活跃异常。";
      const handle = openProactiveStoreIfConfigured(params.config);
      if (handle) {
        try {
          const db = handle.store.database;
          ensureAdapterSchema(db);
          const turn = (threadId
            ? db
                .query(
                  `SELECT t.state, t.reason FROM conversation_turns t
                   JOIN conversations c ON c.id=t.conversation_id
                   WHERE json_extract(c.address,'$.chatId')=? AND json_extract(c.address,'$.threadId')=?
                   ORDER BY t.created_at DESC LIMIT 1`,
                )
                .get(chatId, threadId)
            : rootMessageId
              ? db
                  .query(
                    `SELECT t.state, t.reason FROM conversation_turns t
                     JOIN conversations c ON c.id=t.conversation_id
                     WHERE json_extract(c.address,'$.chatId')=? AND json_extract(c.address,'$.rootMessageId')=?
                     ORDER BY t.created_at DESC LIMIT 1`,
                  )
                  .get(chatId, rootMessageId)
              : workId
                ? db
                    .query(
                      `SELECT t.state, t.reason FROM conversation_turns t
                       JOIN conversations c ON c.id=t.conversation_id
                       WHERE c.work_id=?
                       ORDER BY t.created_at DESC LIMIT 1`,
                    )
                    .get(workId)
                : db
                    .query(
                      `SELECT t.state, t.reason FROM conversation_turns t
                       JOIN conversations c ON c.id=t.conversation_id
                       WHERE json_extract(c.address,'$.chatId')=?
                       ORDER BY t.created_at DESC LIMIT 1`,
                    )
                    .get(chatId)) as { state: string; reason: string | null } | null;
          if (turn) {
            statusLine = `最新回合状态：${turn.state}${turn.reason ? `（${turn.reason}）` : ""}`;
          }
        } catch {
          // keep default statusLine
        } finally {
          if (handle.owned) handle.store.close();
        }
      }

      const refreshedCard = buildThreadContractCardM1({
        cardId: explicitCardId ?? messageId,
        topicId: topicId || messageId,
        workId,
        rootMessageId,
        threadId,
        title: typeof value.title === "string" && value.title ? value.title : (topicId || "话题工作区契约"),
        workspacePath: typeof value.workspacePath === "string" ? value.workspacePath : "(当前工作区)",
        guardrails: [statusLine, `刷新时间：${new Date().toISOString().replace("T", " ").slice(0, 19)} UTC`],
        mutSeq: 1,
      });
      await runInBackgroundOrAwait(params.trackBackground, async () => {
        await updateFeishuV2Card({
          client: params.client,
          db: params.config.db,
          messageId,
          explicitCardId,
          card: refreshedCard,
          contextLabel: "topic_control_status",
        });
      });
      return toastResponse("info", statusLine.slice(0, 60));
    }

    return toastResponse("warning", `不支持的话题控制动作：${controlAction || "unknown"}`);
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
    await runInBackgroundOrAwait(params.trackBackground, async () => {
      await params.sendCard(
        { instanceId: params.instanceId, tenantId: identity.tenantId, chatId },
        action.messageId,
        triaged.card as unknown as Record<string, unknown>,
        triaged.summary,
      );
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
      await runInBackgroundOrAwait(params.trackBackground, async () => {
        await updateFeishuV2Card({
          client: params.client,
          db: params.config.db,
          messageId: action.messageId,
          explicitCardId,
          card: revertedCard,
          contextLabel: "undo_action",
        });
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

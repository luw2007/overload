import type { Database } from "bun:sqlite";
import { getAttention } from "../control/store";
import { getExternalMessageReceipt } from "../decision-bot/external-receipts";
import { findTopicByFeishuAnchor } from "../personal-agent/topics";
import { ProactiveStore } from "../proactive/store";
import { SignalTriageRuleStore } from "../proactive/triage-rules";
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
  buildFormAskCardV2,
  buildInlineChoiceCardV2,
  buildMutationReceiptCardV2,
  buildSecurityGateCardV2,
  type FormAskFieldSpec,
} from "./cards-v2";
import {
  assertOkResponse,
  toastResponse,
  updateCardEntity,
  type FeishuCardCallbackResponse,
} from "./feishu-cardkit";
import { loadFeishuConfig } from "./feishu-config";
import { isFormDecision } from "./feishu-forms";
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
import type { FeishuBoundThreadHit } from "./feishu-router";
import {
  createFeishuRecallTransportFromClient,
  type FeishuRawClientLike,
} from "./feishu-transport-adapter";
import { recallExternalMessage } from "./message-recaller";
import {
  resolveDefaultWebBaseUrl,
  resolveWebTicketHmacSecret,
} from "./service-lifecycle-bridge";
import {
  ensureAdapterSchema,
  lookupOutboundMessage,
} from "./store";
import type { ChannelAddress, ChannelEvent, ChannelMessage } from "./types";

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

function isCardKitEntityId(cardId: string | undefined | null, messageId: string): cardId is string {
  if (!cardId || typeof cardId !== "string") return false;
  const trimmed = cardId.trim();
  // Reject empty, message IDs (`om_*`), and local synthetic business IDs (`ask:*`, `m1:*`, `gate:*`, etc.).
  if (!trimmed || trimmed === messageId || trimmed.startsWith("om_") || trimmed.includes(":")) return false;
  return true;
}

/**
 * Updates a Feishu V2 card in place: prefers CardKit 2.0 `cardkit.v1.card.update` when a CardKit
 * entity `cardId` is present, falling back to `im.v1.message.patch` for inline interactive cards.
 * Never swallows failures silently; logs warnings and returns update status.
 */
export async function updateFeishuV2Card(params: {
  client: FeishuRawClient;
  db?: Database;
  messageId: string;
  explicitCardId?: string;
  card: FeishuCardV2;
  contextLabel: string;
}): Promise<{ ok: boolean; via: "cardkit" | "patch"; error?: string }> {
  let cardId = isCardKitEntityId(params.explicitCardId, params.messageId)
    ? params.explicitCardId.trim()
    : undefined;
  let nextSequence = 1;

  if (params.db) {
    try {
      ensureAdapterSchema(params.db);
      const binding = params.db
        .query("SELECT card_id, card_sequence FROM channel_card_bindings WHERE message_id=? LIMIT 1")
        .get(params.messageId) as { card_id: string | null; card_sequence: number } | null;
      if (isCardKitEntityId(binding?.card_id, params.messageId)) {
        cardId = binding!.card_id!.trim();
      }
      if (binding && typeof binding.card_sequence === "number") {
        nextSequence = Math.max(1, binding.card_sequence + 1);
      }
    } catch {
      // ignore lookup error; proceed with best-known cardId
    }
  }

  if (cardId && params.client.cardkit?.v1?.card?.update) {
    try {
      await updateCardEntity(
        params.client.cardkit.v1,
        cardId,
        params.card as unknown as Record<string, unknown>,
        nextSequence,
      );
      if (params.db) {
        try {
          params.db.run(
            "UPDATE channel_card_bindings SET card_sequence=? WHERE message_id=?",
            [nextSequence, params.messageId],
          );
        } catch {
          // best-effort sequence sync
        }
      }
      return { ok: true, via: "cardkit" };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[feishu-v2-ops] ${params.contextLabel} CardKit update failed (cardId=${cardId}): ${msg}`);
      return { ok: false, via: "cardkit", error: msg };
    }
  }

  try {
    const res = await params.client.im.v1.message.patch({
      path: { message_id: params.messageId },
      data: { content: JSON.stringify(params.card) },
    });
    assertOkResponse(res);
    return { ok: true, via: "patch" };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[feishu-v2-ops] ${params.contextLabel} message.patch failed (messageId=${params.messageId}): ${msg}`);
    return { ok: false, via: "patch", error: msg };
  }
}

/**
 * Normalizes Security Gate V2 button answers to the canonical option strings accepted by AdapterService.
 */
export function normalizeSecurityGateAnswer(rawAnswer: string, grantScope?: string): string {
  const answer = rawAnswer.trim().toLowerCase();
  const scope = grantScope?.trim().toLowerCase();
  if (answer === "approve" || answer === "allow") {
    if (scope === "always" || scope === "session_directory") return "always";
    if (scope === "full_access") return "full_access";
    return "approve";
  }
  if (answer === "reject") return "deny";
  return rawAnswer.trim();
}

/**
 * Tier 1 quote resolution lookup: resolves a Feishu `omt_*` thread ID to its bound Topic/Work/Conversation
 * across `personal_topics`, `conversations`, and `channel_outbound_ledger`.
 */
export function lookupBoundThreadByFeishuId(
  db: Database,
  threadId: string,
): FeishuBoundThreadHit | null {
  const cleanThreadId = threadId.trim();
  if (!cleanThreadId) return null;

  let topicId: string | undefined;
  let workId: string | undefined;
  let conversationId: string | undefined;
  let rootOmId: string | undefined;

  try {
    const topic = findTopicByFeishuAnchor(db, { feishuOmtId: cleanThreadId });
    if (topic) {
      topicId = topic.id;
      rootOmId = topic.feishuRootOmId;
    }
  } catch {
    // personal_topics table may not exist in adapter-only databases
  }

  try {
    ensureAdapterSchema(db);
    const conv = (db
      .query(
        "SELECT id, work_id FROM conversations WHERE json_extract(address,'$.threadId')=? ORDER BY created_at DESC LIMIT 1",
      )
      .get(cleanThreadId) ??
      (rootOmId
        ? db
            .query(
              "SELECT id, work_id FROM conversations WHERE json_extract(address,'$.rootMessageId')=? ORDER BY created_at DESC LIMIT 1",
            )
            .get(rootOmId)
        : null)) as { id: string; work_id: string | null } | null;
    if (conv) {
      conversationId = conv.id;
      if (conv.work_id) workId = conv.work_id;
    }
    if (!conversationId || !workId) {
      const ledger = db
        .query(
          "SELECT conversation_id, work_id, root_message_id FROM channel_outbound_ledger WHERE thread_id=? ORDER BY created_at DESC LIMIT 1",
        )
        .get(cleanThreadId) as {
        conversation_id: string | null;
        work_id: string | null;
        root_message_id: string | null;
      } | null;
      if (ledger) {
        if (!conversationId && ledger.conversation_id) conversationId = ledger.conversation_id;
        if (!workId && ledger.work_id) workId = ledger.work_id;
        if (!topicId && ledger.root_message_id) topicId = ledger.root_message_id;
      }
    }
  } catch {
    // ignore schema/lookup errors
  }

  if (!topicId && !workId && !conversationId) return null;
  return {
    threadId: cleanThreadId,
    ...(topicId ? { topicId } : {}),
    ...(workId ? { workId } : {}),
    ...(conversationId ? { conversationId } : {}),
  };
}

/**
 * Production V2 ask/clarification card selector for `ChannelMessage.decision`:
 * - Form decisions (`input`/`editor`/`formFields`) -> `buildFormAskCardV2` (no illegal `behaviors` on submit)
 * - Lightweight non-gate 2–4 option `select` decisions -> `buildInlineChoiceCardV2`
 * - Returns null for security gates / grants / confirm cards so they continue using `buildDecisionCard`.
 */
export function buildOutboundDecisionCardV2(
  message: ChannelMessage,
): Record<string, unknown> | null {
  const decision = message.decision;
  if (!decision) return null;
  const activeOrOriginalOptions =
    decision.options.length > 0 ? decision.options : (decision.originalOptions ?? []);
  const isGate =
    activeOrOriginalOptions.includes("approve") && activeOrOriginalOptions.includes("deny");
  if (isGate || decision.itemId.startsWith("grant:")) return null;

  const cardPrompt = decision.detail ? `${decision.title}\n${decision.detail}` : decision.title;
  const extraActionValue: Record<string, unknown> = {
    revision: decision.revision,
    ...(decision.materialFingerprint !== undefined
      ? { materialFingerprint: decision.materialFingerprint }
      : {}),
    ...(message.address.threadId ? { threadId: message.address.threadId } : {}),
    ...(message.address.rootMessageId ? { rootMessageId: message.address.rootMessageId } : {}),
    ...(decision.itemId.startsWith("cli-ask:")
      ? { title: decision.title.slice(0, 80), prompt: cardPrompt.slice(0, 300) }
      : {}),
  };
  const isTerminal = Boolean(message.terminal) || decision.options.length === 0;
  const cardId = message.replaceCardId ?? `ask:${decision.itemId}`;

  if (isFormDecision(decision)) {
    const fields: FormAskFieldSpec[] = decision.formFields?.length
      ? decision.formFields.map((f): FormAskFieldSpec => {
          if (f.kind === "select") {
            return {
              kind: "single_select",
              name: f.name,
              label: f.label,
              placeholder: f.placeholder,
              required: f.required,
              initialOption: f.defaultValue,
              options: (f.options ?? []).map((opt) => ({ label: opt, value: opt })),
            };
          }
          if (f.kind === "multi_select") {
            return {
              kind: "multi_select",
              name: f.name,
              label: f.label,
              placeholder: f.placeholder,
              required: f.required,
              options: (f.options ?? []).map((opt) => ({ label: opt, value: opt })),
            };
          }
          return {
            kind: "input",
            name: f.name,
            label: f.label,
            placeholder: f.placeholder,
            required: f.required,
            defaultValue: f.defaultValue,
          };
        })
      : [
          {
            kind: "input",
            name: "answer",
            label: decision.requestMethod === "editor" ? "输入内容" : "回复内容",
            placeholder: "请输入内容后点击提交…",
            required: true,
          },
        ];

    const card = buildFormAskCardV2({
      cardId,
      itemId: decision.itemId,
      askId: decision.itemId,
      targetVersion: decision.revision,
      title: decision.title,
      prompt: decision.detail ? `${decision.title}\n${decision.detail}` : decision.title,
      fields,
      ...(isTerminal ? { submittedSummary: decision.state } : {}),
      extraActionValue,
      fallbackWebUrl: decision.reviewUrl,
    });
    return card as unknown as Record<string, unknown>;
  }

  if (
    decision.requestMethod === "select" &&
    activeOrOriginalOptions.length >= 2 &&
    activeOrOriginalOptions.length <= 4
  ) {
    const card = buildInlineChoiceCardV2({
      cardId,
      itemId: decision.itemId,
      askId: decision.itemId,
      targetVersion: decision.revision,
      title: decision.title,
      prompt: decision.detail ? `${decision.title}\n${decision.detail}` : decision.title,
      options: activeOrOriginalOptions.map((opt) => ({ label: opt, value: opt })),
      ...(isTerminal ? { selectedValue: decision.state } : {}),
      extraActionValue,
      fallbackWebUrl: decision.reviewUrl,
    });
    return card as unknown as Record<string, unknown>;
  }

  return null;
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

export function openProactiveStoreIfConfigured(config: FeishuChannelConfig): { store: ProactiveStore; owned: boolean } | null {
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
      coverage: "partial",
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

function ensureSecurityGateCardBinding(params: {
  db: Database;
  itemId: string;
  messageId: string;
  cardId?: string;
  revision: number;
  materialFingerprint?: string;
  chatId: string;
  rootMessageId?: string;
}): void {
  ensureAdapterSchema(params.db);
  const existing = params.db
    .query("SELECT item_id, message_id, card_id, last_revision, material_fingerprint FROM channel_card_bindings WHERE item_id=?")
    .get(params.itemId) as {
    item_id: string;
    message_id: string | null;
    card_id: string | null;
    last_revision: number;
    material_fingerprint: string | null;
  } | null;

  const validCardId = isCardKitEntityId(params.cardId, params.messageId) ? params.cardId.trim() : null;

  if (existing) {
    if (!existing.message_id || !existing.material_fingerprint || existing.last_revision === 0 || (!existing.card_id && validCardId)) {
      params.db.run(
        `UPDATE channel_card_bindings
         SET message_id=COALESCE(message_id, ?),
             card_id=COALESCE(card_id, ?),
             last_revision=CASE WHEN last_revision=0 THEN ? ELSE last_revision END,
             material_fingerprint=COALESCE(material_fingerprint, ?)
         WHERE item_id=?`,
        [params.messageId, validCardId, params.revision, params.materialFingerprint ?? null, params.itemId],
      );
    }
    return;
  }

  const conv = (params.rootMessageId
    ? params.db
        .query("SELECT id FROM conversations WHERE json_extract(address,'$.chatId')=? AND json_extract(address,'$.rootMessageId')=? LIMIT 1")
        .get(params.chatId, params.rootMessageId)
    : null) ??
    params.db
      .query("SELECT id FROM conversations WHERE json_extract(address,'$.chatId')=? ORDER BY created_at DESC LIMIT 1")
      .get(params.chatId);

  const conversationId = (conv as { id?: string } | null)?.id;
  if (!conversationId) return;

  params.db.run(
    `INSERT OR IGNORE INTO channel_card_bindings(
       item_id, conversation_id, message_id, card_id, card_sequence, last_revision, last_state, material_fingerprint
     ) VALUES(?,?,?,?,0,?,'open',?)`,
    [
      params.itemId,
      conversationId,
      params.messageId,
      validCardId,
      params.revision,
      params.materialFingerprint ?? null,
    ],
  );
}

/**
 * P1-5: Handles V2 Security Gate decision callbacks (`kind === "security_gate_decision"`).
 */
export async function handleSecurityGateDecisionCallback(params: {
  instanceId: string;
  config: FeishuChannelConfig;
  client: FeishuRawClient;
  accept: (event: ChannelEvent) => Promise<void>;
  trackBackground?: (task: Promise<void>) => void;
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
  const rawAnswer = requiredString(params.value.answer ?? params.value.optionId, "answer");
  const grantScope = typeof params.value.grantScope === "string" ? params.value.grantScope : undefined;
  const normalizedAnswer = normalizeSecurityGateAnswer(rawAnswer, grantScope);
  const digest = typeof params.value.digest === "string" ? params.value.digest : undefined;
  const explicitCardId = typeof params.value.cardId === "string" ? params.value.cardId : undefined;
  const messageId = requiredString(params.action.messageId, "message");
  const rootMessageId =
    typeof params.value.rootMessageId === "string" && params.value.rootMessageId
      ? params.value.rootMessageId
      : undefined;
  const threadId =
    typeof params.value.threadId === "string" && params.value.threadId ? params.value.threadId : undefined;

  const storeHandle = openProactiveStoreIfConfigured(params.config);
  try {
    if (storeHandle) {
      ensureSecurityGateCardBinding({
        db: storeHandle.store.database,
        itemId,
        messageId,
        cardId: explicitCardId,
        revision,
        materialFingerprint: digest,
        chatId,
        rootMessageId,
      });
    }

    try {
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
        messageId,
        itemId,
        revision,
        ...(digest ? { materialFingerprint: digest } : {}),
        answer: normalizedAnswer,
        receivedAt: Date.now(),
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      if (code === "decision_owner_mismatch") {
        return toastResponse("warning", "仅会话 Owner 可以审批安全门禁。");
      }
      if (
        code === "stale_decision" ||
        code === "stale attention revision" ||
        code === "target_version_mismatch" ||
        code === "decision_material_unavailable" ||
        code === "decision_card_mismatch" ||
        code === "decision_conversation_mismatch"
      ) {
        return toastResponse("warning", "该安全门禁已更新或失效，请刷新后查看当前状态。");
      }
      if (code === "already_consumed" || code === "expired" || code === "owner_conflict") {
        return toastResponse(
          "info",
          code === "already_consumed"
            ? "该安全门禁已在其他入口被处理，本次操作不会重复生效。"
            : code === "expired"
              ? "该安全门禁已过期，本次操作不会生效。"
              : "该安全门禁由其他入口持有，本次操作不会生效。",
        );
      }
      if (code === "invalid_option") {
        return toastResponse("warning", `不支持的审批选项：${normalizedAnswer}`);
      }
      console.warn(`[feishu-v2-ops] security_gate_decision accept failed (itemId=${itemId}): ${code}`);
      return toastResponse("error", `安全门禁提交失败：${code}`);
    }

    const isDenied = normalizedAnswer === "deny" || normalizedAnswer === "no";
    const updatedCard = buildSecurityGateCardV2({
      cardId: explicitCardId ?? messageId,
      itemId,
      approvalId: typeof params.value.approvalId === "string" ? params.value.approvalId : itemId,
      targetVersion: revision,
      digest,
      title: isDenied ? "安全门禁已拒绝" : "安全门禁已批准",
      humanConclusion: isDenied
        ? "Owner 已拒绝此高危操作请求。"
        : `Owner 已批准此操作（${grantScope ?? (normalizedAnswer === "always" ? "always" : "once")}）。`,
      canonicalTarget: typeof params.value.canonicalTarget === "string" ? params.value.canonicalTarget : "(已记录)",
      expiresAt: Date.now(),
      evidenceDetails: [`操作人: ${operatorId}`, `决定: ${normalizedAnswer}`],
      state: isDenied ? "denied" : "resolved",
      receiptStage: "recorded",
    });
    const patchTask = async (): Promise<{ ok: boolean }> => {
      try {
        const res = await updateFeishuV2Card({
          client: params.client,
          db: params.config.db,
          messageId,
          explicitCardId,
          card: updatedCard,
          contextLabel: "security_gate_decision",
        });
        return { ok: res.ok };
      } catch (err) {
        console.warn(
          "[feishu-v2-ops] security_gate_decision background patch failed:",
          err instanceof Error ? err.message : String(err),
        );
        return { ok: false };
      }
    };
    if (params.trackBackground) {
      params.trackBackground(patchTask().then(() => undefined));
      return toastResponse("success", isDenied ? "已拒绝该高危操作。" : "已批准，正在执行…");
    }
    const updateRes = await patchTask();
    if (!updateRes.ok) {
      return toastResponse(
        "warning",
        isDenied
          ? "已拒绝该高危操作（卡片刷新失败，请稍后刷新查看）。"
          : "已批准，正在执行…（卡片刷新失败，请稍后刷新查看）",
      );
    }
    return toastResponse("success", isDenied ? "已拒绝该高危操作。" : "已批准，正在执行…");
  } finally {
    if (storeHandle?.owned) storeHandle.store.close();
  }
}

/**
 * P1-5: Handles one-click external message recall callbacks (`kind === "revoke_external_message"`).
 * Enforces true receipt ownership and tenant/chat boundaries without bypassing `recallExternalMessage`.
 */
export async function handleRevokeExternalMessageCallback(params: {
  instanceId: string;
  config: FeishuChannelConfig;
  client: FeishuRawClient;
  trackBackground?: (task: Promise<void>) => void;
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
    const db = handle.store.database;
    const receipt = getExternalMessageReceipt(db, { receiptId, externalMessageId, approvalId });
    if (!receipt) {
      return toastResponse("warning", "未找到对应的外发消息回执，无法撤回。");
    }

    // Resolve true authorized owner identities from channel auth & Feishu config (never blindly trust operatorId).
    const channelOwnerIds = resolveFeishuChannelOwnerIds({
      appId: params.config.appId,
      instanceId: params.instanceId,
      tenantId: params.identity.tenantId,
      chatId,
    });
    const feishuCfg = loadFeishuConfig(params.config.oauthConfigOptions);
    const authorizedOwners = new Set<string>(channelOwnerIds);
    if (feishuCfg?.ownerOpenId) authorizedOwners.add(feishuCfg.ownerOpenId);

    // Check receipt ownership against attention record & outbound ledger conversation/tenant boundaries.
    let expectedOwnerId: string | undefined;
    if (receipt.approvalId) {
      const attention = getAttention(db, receipt.approvalId);
      if (attention?.owner) {
        expectedOwnerId = attention.owner;
      }
    }

    const ledgerEntry = lookupOutboundMessage(db, receipt.externalMessageId);
    if (ledgerEntry) {
      if (ledgerEntry.conversation_id) {
        const conv = db
          .query("SELECT owner_id, address FROM conversations WHERE id=?")
          .get(ledgerEntry.conversation_id) as { owner_id: string; address: string } | null;
        if (conv) {
          const convAddr = JSON.parse(conv.address) as ChannelAddress;
          if (convAddr.tenantId && params.identity.tenantId && convAddr.tenantId !== params.identity.tenantId) {
            return toastResponse("warning", "跨租户边界，无权撤回此消息。");
          }
          if (!expectedOwnerId) expectedOwnerId = conv.owner_id;
        }
      }
      if (ledgerEntry.chat_id && ledgerEntry.chat_id !== chatId) {
        const isOwnerOfTargetChat = isFeishuChannelOwnerAuthorized({
          appId: params.config.appId,
          instanceId: params.instanceId,
          tenantId: params.identity.tenantId,
          userId: operatorId,
          chatId: ledgerEntry.chat_id,
        });
        const isConfiguredOwnerP2p = Boolean(feishuCfg?.ownerChatId && chatId === feishuCfg.ownerChatId);
        if (!isOwnerOfTargetChat && !isConfiguredOwnerP2p) {
          return toastResponse("warning", "跨群聊边界，当前操作员无权撤回目标会话的外发消息。");
        }
      }
    }

    // Map config ownerId alias to ownerOpenId only when explicitly configured as the same owner.
    if (expectedOwnerId) {
      const ownerMatchesOperator =
        expectedOwnerId === operatorId ||
        (Boolean(feishuCfg?.ownerId) &&
          feishuCfg?.ownerId === expectedOwnerId &&
          feishuCfg?.ownerOpenId === operatorId);
      if (!ownerMatchesOperator) {
        return toastResponse("warning", "当前账号并非该回执归属 Owner，无权撤回此消息。");
      }
    }

    const effectiveOwnerId =
      expectedOwnerId && feishuCfg?.ownerId === expectedOwnerId && feishuCfg?.ownerOpenId
        ? feishuCfg.ownerOpenId
        : expectedOwnerId ?? feishuCfg?.ownerOpenId ?? channelOwnerIds[0];

    const recallTransport =
      params.config.recallTransport ??
      createFeishuRecallTransportFromClient(params.client as unknown as FeishuRawClientLike);
    const result = await recallExternalMessage(
      db,
      {
        receiptId,
        externalMessageId: receipt.externalMessageId,
        approvalId: approvalId ?? receipt.approvalId ?? undefined,
        actor: operatorId,
        ...(effectiveOwnerId ? { ownerId: effectiveOwnerId } : {}),
        authorizedActors: [...authorizedOwners],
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

    const explicitCardId = typeof params.value.cardId === "string" ? params.value.cardId : undefined;
    const recalledCard = buildSecurityGateCardV2({
      cardId: explicitCardId ?? params.action.messageId,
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
    const patchRecalled = async () => {
      await updateFeishuV2Card({
        client: params.client,
        db: params.config.db,
        messageId: params.action.messageId,
        explicitCardId,
        card: recalledCard,
        contextLabel: "revoke_external_message",
      });
    };
    if (params.trackBackground) {
      params.trackBackground(patchRecalled().catch(() => undefined));
    } else {
      await patchRecalled();
    }

    return toastResponse("success", `已撤回外发消息 ${result.externalMessageId.slice(0, 14)}…`);
  } finally {
    if (handle.owned) handle.store.close();
  }
}

export {
  buildManagerSummaryCardV2,
  dispatchFeishuV2CardAction,
  executeFeishuTriageNow,
  handleFeishuV2MechanicalCommand,
  runProactiveTriageConvergence,
} from "./feishu-v2-commands";

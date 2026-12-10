import type { Database } from "bun:sqlite";
import { getAttention, getAttentionMaterial } from "../control/store";
import { writeHumanAnswer } from "../decision-bot/mailbox";
import { buildReplyCard } from "./feishu-cardkit";
import type { FormAskFieldSpec } from "./cards-v2";
import { extractFormValue } from "./feishu-forms";
import { actionValue, type FeishuChannelConfig, type FeishuSdkAction, type FeishuSdkMessage } from "./feishu-helpers";
import {
  isFeishuChannelOwnerAuthorized,
  resolveFeishuChannelOwnerIds,
} from "./feishu-proactive-action";
import type { FeishuInboundEvent } from "./feishu-router";
import { ensureAdapterSchema } from "./store";
import type { ChannelAddress, DecisionFormField } from "./types";

export type CliAskQuoteReplyOutcome =
  | { kind: "none" }
  | { kind: "answered"; itemId: string }
  | { kind: "stale"; itemId: string; reason: string };

/**
 * Intercepts an owner quote/thread reply targeting an open `cli-ask:*` card so long text or
 * media replies in Feishu resolve the CLI ask directly instead of waking the Overload chat runtime.
 */
export function tryAnswerCliAskByQuote(params: {
  db?: Database;
  config: FeishuChannelConfig;
  instanceId: string;
  tenantId: string;
  chatId: string;
  senderOpenId?: string;
  parentMessageId?: string | null;
  rootMessageId?: string | null;
  text: string;
  receivedAtMs: number;
}): CliAskQuoteReplyOutcome {
  const db = params.db;
  const senderOpenId = params.senderOpenId?.trim();
  const text = params.text.trim();
  if (!db || !senderOpenId || !text) return { kind: "none" };
  const parentId = params.parentMessageId?.trim() || "";
  const rootId = params.rootMessageId?.trim() || "";
  if (!parentId && !rootId) return { kind: "none" };

  ensureAdapterSchema(db);

  type Candidate = {
    itemId: string;
    chatId: string;
    direct: boolean;
  };
  let candidate: Candidate | null = null;

  if (parentId) {
    const direct = db
      .query(
        `SELECT b.item_id, c.address
         FROM channel_card_bindings b
         JOIN conversations c ON c.id = b.conversation_id
         WHERE b.message_id = ? AND b.item_id LIKE 'cli-ask:%'
         LIMIT 1`,
      )
      .get(parentId) as { item_id: string; address: string } | null;
    if (direct) {
      let boundChatId = "";
      try {
        boundChatId = (JSON.parse(direct.address) as Partial<ChannelAddress>).chatId ?? "";
      } catch {}
      candidate = { itemId: direct.item_id, chatId: boundChatId, direct: true };
    }
  }

  if (!candidate && rootId) {
    const rootLedger = db
      .query(
        `SELECT work_id, chat_id FROM channel_outbound_ledger
         WHERE message_id = ? AND item_id LIKE 'cli-ask:%'
         LIMIT 1`,
      )
      .get(rootId) as { work_id: string | null; chat_id: string } | null;
    if (rootLedger?.work_id) {
      const openRow = db
        .query(
          `SELECT item_id FROM control_attention
           WHERE work_id = ? AND item_id LIKE 'cli-ask:%' AND state = 'open'
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(rootLedger.work_id) as { item_id: string } | null;
      if (openRow) {
        candidate = { itemId: openRow.item_id, chatId: rootLedger.chat_id, direct: false };
      }
    }
  }

  if (!candidate) return { kind: "none" };
  if (candidate.chatId && candidate.chatId !== params.chatId) return { kind: "none" };

  const item = getAttention(db, candidate.itemId);
  if (!item || !item.approval_id || !item.consumer_owner) return { kind: "none" };

  const ownerOpenIds = resolveFeishuChannelOwnerIds({
    appId: params.config.appId,
    instanceId: params.instanceId,
    tenantId: params.tenantId,
    chatId: params.chatId,
    configOptions: params.config.oauthConfigOptions,
  });
  const authorized =
    isFeishuChannelOwnerAuthorized({
      appId: params.config.appId,
      instanceId: params.instanceId,
      tenantId: params.tenantId,
      userId: senderOpenId,
      chatId: params.chatId,
      configOptions: params.config.oauthConfigOptions,
    }) || (ownerOpenIds.length === 0 && item.owner === senderOpenId);
  if (!authorized) return { kind: "none" };

  if (item.state !== "open" || (item.expires_at !== null && item.expires_at <= params.receivedAtMs)) {
    return candidate.direct
      ? { kind: "stale", itemId: item.item_id, reason: item.state !== "open" ? item.state : "expired" }
      : { kind: "none" };
  }

  const targetVersion =
    typeof item.evidence.target_version === "string" && item.evidence.target_version.trim()
      ? item.evidence.target_version.trim()
      : undefined;
  const result = writeHumanAnswer(
    db,
    item.consumer_owner,
    item.approval_id,
    text,
    item.owner,
    params.receivedAtMs,
    targetVersion,
  );
  if (result.ok) {
    return { kind: "answered", itemId: item.item_id };
  }
  return candidate.direct
    ? { kind: "stale", itemId: item.item_id, reason: result.reason }
    : { kind: "none" };
}

export async function handleCliAskQuoteReply(params: {
  config: FeishuChannelConfig;
  instanceId: string;
  tenantId: string;
  chatId: string;
  address: ChannelAddress;
  message: FeishuSdkMessage;
  inboundEvent: FeishuInboundEvent;
  replyTarget: string;
  text: string;
  receivedAtMs: number;
  addReaction: (messageId: string, emoji: string) => Promise<unknown>;
  sendNotice: (address: ChannelAddress, replyTo: string, card: Record<string, unknown>, fallback: string) => Promise<unknown>;
}): Promise<boolean> {
  const outcome = tryAnswerCliAskByQuote({
    db: params.config.db,
    config: params.config,
    instanceId: params.instanceId,
    tenantId: params.tenantId,
    chatId: params.chatId,
    senderOpenId: params.message.senderId,
    parentMessageId: params.inboundEvent.parentMessageId,
    rootMessageId: params.inboundEvent.rootMessageId,
    text: params.text,
    receivedAtMs: params.receivedAtMs,
  });
  if (outcome.kind === "answered") {
    if (params.message.messageId) void params.addReaction(params.message.messageId, "OK").catch(() => {});
    return true;
  }
  if (outcome.kind === "stale") {
    const notice = "该 CLI 提问已结束或超时，无需再回复。";
    await params.sendNotice(params.address, params.message.messageId ?? params.replyTarget, buildReplyCard(notice), notice);
    return true;
  }
  return false;
}

/**
 * Resolves a CardKit 2.0 form submit or inline `<input>` callback whose `action.value` was
 * omitted by Feishu (e.g., pressing Enter inside `<input>` or submitting a legacy form card
 * without `behaviors`) by looking up the bound `channel_card_bindings` row by `messageId`.
 * Returns `null` when the callback is a benign non-action input event with no bound form.
 */
export function resolveMissingFormActionValue(
  db: Database | undefined,
  action: FeishuSdkAction,
): Record<string, unknown> | null {
  const formValue = extractFormValue(action.raw) ?? extractFormValue(action);
  if (!formValue || !db || !action.messageId) return null;
  ensureAdapterSchema(db);
  const binding = db
    .query(
      `SELECT b.item_id, b.card_id, b.last_revision, b.material_fingerprint, c.address
       FROM channel_card_bindings b
       JOIN conversations c ON c.id = b.conversation_id
       WHERE b.message_id = ?
       LIMIT 1`,
    )
    .get(action.messageId) as {
    item_id: string;
    card_id: string | null;
    last_revision: number;
    material_fingerprint: string | null;
    address: string;
  } | null;
  if (!binding) return null;
  const item = getAttention(db, binding.item_id);
  if (!item) return null;
  const materialFingerprint =
    binding.material_fingerprint ?? getAttentionMaterial(db, item.item_id)?.fingerprint;
  let parsedAddr: Partial<ChannelAddress> = {};
  try {
    parsedAddr = JSON.parse(binding.address) as Partial<ChannelAddress>;
  } catch {}
  return {
    kind: "ask_form_submit",
    action: "submit_ask_form",
    itemId: item.item_id,
    askId: item.item_id,
    revision: item.revision,
    ...(binding.card_id ? { cardId: binding.card_id } : {}),
    ...(materialFingerprint ? { materialFingerprint } : {}),
    ...(parsedAddr.rootMessageId ? { rootMessageId: parsedAddr.rootMessageId } : {}),
    ...(parsedAddr.threadId ? { threadId: parsedAddr.threadId } : {}),
    title: item.conclusion.slice(0, 80),
    prompt: (item.impact ? `${item.conclusion}\n${item.impact}` : item.conclusion).slice(0, 300),
  };
}

export function resolveCardActionValue(
  db: Database | undefined,
  action: FeishuSdkAction,
): Record<string, unknown> | null {
  const raw = action.action.value;
  if (
    (typeof raw === "string" && raw.trim().length > 0) ||
    (Boolean(raw) && typeof raw === "object" && !Array.isArray(raw))
  ) {
    return actionValue(raw);
  }
  return resolveMissingFormActionValue(db, action);
}

function toFormAskFieldSpecs(
  rawFields: DecisionFormField[] | undefined,
  requestMethod: unknown,
): FormAskFieldSpec[] {
  if (rawFields?.length) {
    return rawFields.map((f): FormAskFieldSpec => {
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
    });
  }
  if (requestMethod === "input" || requestMethod === "editor") {
    return [
      {
        kind: "input",
        name: "answer",
        label: requestMethod === "editor" ? "输入内容" : "回复内容",
        placeholder: "请输入内容后点击提交…",
        required: true,
      },
    ];
  }
  return [];
}

/**
 * Loads the authoritative historical title, prompt, options, and form fields from `control_attention`
 * so optimistic card updates preserve original controls in disabled+selected state instead of overwriting them.
 */
export function resolveStoredCardContent(
  db: Database | undefined,
  itemId: string | undefined,
  fallback: { title: string; prompt: string; options?: string[] },
): { title: string; prompt: string; options: string[]; fields: FormAskFieldSpec[] } {
  if (db && itemId) {
    try {
      const item = getAttention(db, itemId);
      if (item) {
        const prompt = item.impact ? `${item.conclusion}\n${item.impact}` : item.conclusion;
        const options = item.options.filter((o) => o !== "__freeform__");
        const rawFields = Array.isArray(item.evidence.form_fields)
          ? (item.evidence.form_fields as DecisionFormField[])
          : undefined;
        const fields = toFormAskFieldSpecs(rawFields, item.evidence.request_method);
        return {
          title: item.conclusion || fallback.title,
          prompt: prompt || fallback.prompt,
          options: options.length > 0 ? options : (fallback.options ?? []),
          fields,
        };
      }
    } catch {}
  }
  return {
    title: fallback.title,
    prompt: fallback.prompt,
    options: fallback.options ?? [],
    fields: [],
  };
}

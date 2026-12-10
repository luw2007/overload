import type { Database } from "bun:sqlite";
import { getAttention } from "../control/store";
import { writeHumanAnswer } from "../decision-bot/mailbox";
import { buildReplyCard } from "./feishu-cardkit";
import type { FeishuChannelConfig, FeishuSdkMessage } from "./feishu-helpers";
import type { FeishuInboundEvent } from "./feishu-router";
import {
  isFeishuChannelOwnerAuthorized,
  resolveFeishuChannelOwnerIds,
} from "./feishu-proactive-action";
import { ensureAdapterSchema } from "./store";
import type { ChannelAddress } from "./types";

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

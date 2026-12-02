import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { createWork, getWork, upsertAttention } from "../control/store";
import { classifyRequesterIntent } from "./feishu-router";
import { acceptCommand, acceptMessage, bindingKey, clearQueuedTurns, enqueueDelivery } from "./store";
import type { ChannelAddress, ChannelEvent } from "./types";

export function handleNextCommandOp(
  db: Database,
  event: Extract<ChannelEvent, { kind: "message" }>,
  owner: string,
  workId: string | null,
  command: string,
  onSyncReactions: () => void,
): void {
  const rest = command.slice(5).trim();
  if (rest === "clear") {
    const accepted = acceptCommand(db, event, owner, workId);
    if (!accepted.duplicate) {
      const cleared = clearQueuedTurns(db, accepted.conversation.id);
      enqueueDelivery(
        db,
        accepted.conversation.id,
        `next-clear:${event.eventId}`,
        event.address,
        cleared > 0 ? `已清空 ${cleared} 条排队中的指令。` : "当前没有排队中的指令。",
      );
    }
    return;
  }
  if (!rest) {
    const accepted = acceptCommand(db, event, owner, workId);
    if (!accepted.duplicate) {
      enqueueDelivery(
        db,
        accepted.conversation.id,
        `next-usage:${event.eventId}`,
        event.address,
        "用法：/next <指令>（加入优先插队队列）或 /next clear（清空排队）。",
      );
    }
    return;
  }
  const accepted = acceptMessage(db, { ...event, text: rest }, owner, workId, 1);
  if (!accepted.duplicate && accepted.conversationId) {
    const hasActive = db
      .query(
        "SELECT 1 FROM conversation_turns WHERE conversation_id=? AND state IN ('submitting','running','blocked','cancelling') LIMIT 1",
      )
      .get(accepted.conversationId);
    if (hasActive) {
      enqueueDelivery(
        db,
        accepted.conversationId,
        `next-queued:${event.eventId}`,
        event.address,
        "已加入优先插队队列，将在当前轮次结束后优先执行。",
      );
    }
    onSyncReactions();
  }
}

export function handleRequesterWriteOp(
  db: Database,
  event: Extract<ChannelEvent, { kind: "message" }>,
  owner: string,
  workId: string | null,
  defaultCwd: string,
  ownerDmAddress?: (ownerId: string, instanceId: string, tenantId: string, excludeChatId?: string) => ChannelAddress | null,
): boolean {
  if (classifyRequesterIntent(event.text) !== "write_request") return false;
  const accepted = acceptCommand(db, event, owner, workId);
  if (accepted.duplicate) return true;
  const c = accepted.conversation;
  const itemId = `requester:${event.eventId}`;
  let work = c.work_id ? getWork(db, c.work_id) : null;
  if (!work) {
    work = createWork(db, {
      title: event.text.slice(0, 120),
      source: "channel",
      source_id: c.id,
      contract: {
        objective: event.text,
        acceptance: [{ id: "owner", kind: "human", description: "Owner reviews requester change proposal" }],
        non_goals: [],
        scope: { cwd: c.cwd ?? defaultCwd },
        budget: {},
        stop_conditions: [{ id: "approval", kind: "judgment", description: "Requester write requires Owner confirmation" }],
        decision_owner: owner,
      },
    });
    db.run("UPDATE conversations SET work_id=? WHERE id=?", [work.work_id, c.id]);
  }
  upsertAttention(db, {
    item_id: itemId,
    work_id: work.work_id,
    state: "open",
    effect_state: "not_started",
    urgency: "inbox",
    conclusion: `协作者变更请求：${event.text.slice(0, 80)}`,
    trigger: `群协作者 ${event.identity.userId} 发起写请求`,
    impact: "仅在 Owner 确认后才会派发执行；不会在群内直接改动代码或配置。",
    recommendation: null,
    options: ["approve", "deny"],
    owner,
    expires_at: Date.now() + 86_400_000,
    source_link: null,
    approval_id: null,
    consumer_owner: null,
    contract_revision: work.revision,
    decision_mode: "human_only",
    evidence: {
      requester_id: event.identity.userId,
      source_chat_id: event.address.chatId,
      source_message_id: event.messageId,
      requested_text: event.text,
    },
  });
  let targetConvId = c.id;
  const dmAddr = ownerDmAddress?.(owner, event.identity.instanceId, event.identity.tenantId, event.address.chatId);
  if (dmAddr) {
    const dmKey = bindingKey(dmAddr);
    let dmConv = db.query("SELECT id FROM conversations WHERE binding_key=?").get(dmKey) as { id: string } | null;
    if (!dmConv) {
      const dmId = randomUUID();
      db.run(
        "INSERT INTO conversations(id,binding_key,address,owner_id,work_id,created_at) VALUES(?,?,?,?,?,?)",
        [dmId, dmKey, JSON.stringify(dmAddr), owner, work.work_id, Date.now()],
      );
      dmConv = { id: dmId };
    }
    targetConvId = dmConv.id;
  }
  db.run(
    "INSERT OR IGNORE INTO channel_card_bindings(item_id,conversation_id) VALUES(?,?)",
    [itemId, targetConvId],
  );
  enqueueDelivery(
    db,
    c.id,
    `requester-inbox:${event.eventId}`,
    event.address,
    "已收到你的变更请求，已转交会话 Owner 确认（加入 Inbox 候选单）；在 Owner 批准前不会执行写入操作。",
    { replyTo: event.messageId },
  );
  return true;
}

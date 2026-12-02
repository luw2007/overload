import type { Database } from "bun:sqlite";
import { OutcomeReturnPath } from "../personal-agent/return-path";
import {
  cancelProcessGroup,
  scanAndPlanStaleRecoveries,
  type StaleRecoveryPlan,
} from "../personal-agent/session-recovery";
import { PersonalTopicService } from "../personal-agent/topics";
import { ProactiveStore } from "../proactive/store";
import type { ChannelCardTransportPort } from "./outcome-return";
import type { ChannelAdapter, ChannelAddress } from "./types";

export function planStaleRecoveriesOp(
  db: Database,
  nowMs: number,
  staleAfterMs = 60_000,
): StaleRecoveryPlan {
  const rows = db
    .query(
      `SELECT t.id AS turn_id, t.state, t.created_at,
              json_extract(c.session_reference,'$.sessionId') AS session_id,
              json_extract(c.session_reference,'$.pgid') AS pgid
       FROM conversation_turns t
       JOIN conversations c ON c.id = t.conversation_id
       WHERE t.state IN ('submitting','running')`,
    )
    .all() as Array<{
    turn_id: string;
    state: string;
    created_at: number;
    session_id: string | null;
    pgid: number | null;
  }>;
  const sessions = rows.map((row) => {
    const toolStepCount = row.session_id
      ? ((db
          .query(
            "SELECT COUNT(*) AS n FROM channel_runtime_events WHERE session_id=? AND json_extract(payload,'$.kind') IN ('tool_started','tool_finished')",
          )
          .get(row.session_id) as { n: number } | null)?.n ?? 0)
      : 0;
    return {
      sessionId: row.session_id ?? row.turn_id,
      taskId: row.turn_id,
      status: (row.state === "submitting" ? "queued" : "running") as "queued" | "running",
      toolStepCount,
      lastActivityAtMs: row.created_at,
      pgid: typeof row.pgid === "number" ? row.pgid : undefined,
    };
  });
  return scanAndPlanStaleRecoveries(sessions, { nowMs, staleAfterMs });
}

export async function cancelSessionProcessGroupOp(
  sessionReference: string | null | undefined,
): Promise<string | null> {
  if (!sessionReference) return null;
  try {
    const ref = JSON.parse(sessionReference) as { pgid?: unknown; pid?: unknown };
    const pgid =
      typeof ref.pgid === "number" ? ref.pgid : typeof ref.pid === "number" ? ref.pid : null;
    if (pgid && Number.isInteger(pgid) && pgid > 1) {
      const pgRes = await cancelProcessGroup(pgid);
      if (pgRes.ok) {
        return `已向进程组 -${pgid} 发送终止信号（${pgRes.status}）。`;
      }
    }
  } catch {
    // ignore malformed session_reference
  }
  return null;
}

export async function reconcileOutcomeReturnPathsOp(params: {
  db: Database;
  proactiveStateDir?: string;
  channels: readonly ChannelAdapter[];
  webBaseUrl?: string;
  ownerDmAddress?: (
    ownerId: string,
    instanceId: string,
    tenantId: string,
    excludeChatId?: string,
  ) => ChannelAddress | null;
  nowMs: number;
}): Promise<void> {
  if (!params.proactiveStateDir || !params.channels.length) return;
  const primaryChannel = params.channels[0]!;
  const store = new ProactiveStore(params.proactiveStateDir, { db: params.db });
  const returnPath = new OutcomeReturnPath(store);
  const outcomes = returnPath.reconcile(params.nowMs);
  if (!outcomes.length) return;
  const topics = new PersonalTopicService(store);
  const webBase = params.webBaseUrl ?? "http://127.0.0.1:4870";
  const transport: ChannelCardTransportPort = {
    sendCard: async (req) => {
      const conv = params.db
        .query(
          "SELECT address FROM conversations WHERE json_extract(address,'$.chatId')=? ORDER BY updated_at DESC LIMIT 1",
        )
        .get(req.chatId) as { address: string } | null;
      if (!conv) return { state: "failed", reason: "conversation_address_not_found" };
      const address = JSON.parse(conv.address) as ChannelAddress;
      const receipt = await primaryChannel.send({
        deliveryId: req.deliveryId,
        address,
        text: JSON.stringify(req.card),
        importance: "important",
        terminal: true,
      });
      return receipt.state === "sent"
        ? { state: "sent", messageId: receipt.messageId }
        : { state: receipt.state, reason: receipt.reason, retryAfterMs: receipt.retryAfterMs };
    },
  };
  await returnPath.deliverChannelOutcomes(
    outcomes,
    { db: params.db, transport },
    (outcome) => {
      if (!outcome.topicId) return null;
      const topic = topics.getTopicDetail(outcome.topicId)?.topic;
      if (!topic?.feishuRootOmId) return null;
      const conv = params.db
        .query(
          "SELECT id,owner_id,address FROM conversations WHERE json_extract(address,'$.rootMessageId')=? LIMIT 1",
        )
        .get(topic.feishuRootOmId) as { id: string; owner_id: string; address: string } | null;
      if (!conv) return null;
      const address = JSON.parse(conv.address) as ChannelAddress;
      const ownerDm = params.ownerDmAddress?.(
        conv.owner_id,
        address.instanceId,
        address.tenantId,
        address.chatId,
      );
      return {
        conversationId: conv.id,
        sourceChatId: address.chatId,
        sourceChatType: ownerDm ? "group" : "p2p",
        rootMessageId: topic.feishuRootOmId,
        threadId: topic.feishuOmtId,
        threadUrl: `${webBase}/?topic=${encodeURIComponent(topic.id)}`,
        webDeepLinkUrl: `${webBase}/?topic=${encodeURIComponent(topic.id)}`,
        ownerP2pChatId: ownerDm?.chatId,
        nowMs: params.nowMs,
      };
    },
  );
}

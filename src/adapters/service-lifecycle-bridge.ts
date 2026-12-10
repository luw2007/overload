import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { OutcomeReturnPath } from "../personal-agent/return-path";
import {
  cancelProcessGroup,
  scanAndPlanStaleRecoveries,
  type StaleRecoveryPlan,
} from "../personal-agent/session-recovery";
import { PersonalTopicService } from "../personal-agent/topics";
import { ProactiveStore } from "../proactive/store";
import { issueExchangeTicket } from "../web/auth-tickets";
import { buildFeishuAppLink } from "./feishu-vip-batcher";
import type { ChannelCardTransportPort } from "./outcome-return";
import { enqueueDelivery, ensureAdapterSchema } from "./store";
import type { ChannelAdapter, ChannelAddress, SessionHandle } from "./types";

export const DEFAULT_STALE_RECOVERY_MS = 60_000;
export const DEFAULT_LIVE_STALE_RECOVERY_MS = 15 * 60_000;
export const MAX_STALE_AUTO_REQUEUE_ATTEMPTS = 3;
export const DEFAULT_WEB_PORT = 4173;
export const DEFAULT_WEB_BASE_URL = `http://127.0.0.1:${DEFAULT_WEB_PORT}`;

export function resolveDefaultWebBaseUrl(explicit?: string): string {
  const fromExplicit = explicit?.trim();
  if (fromExplicit) return fromExplicit.replace(/\/+$/, "");
  const fromEnvBase = process.env.OVERLOAD_WEB_BASE_URL?.trim();
  if (fromEnvBase) return fromEnvBase.replace(/\/+$/, "");
  const fromEnvPort = process.env.OVERLOAD_WEB_PORT?.trim();
  if (fromEnvPort && /^\d+$/.test(fromEnvPort)) {
    return `http://127.0.0.1:${fromEnvPort}`;
  }
  return DEFAULT_WEB_BASE_URL;
}

/**
 * Resolves a stable HMAC secret for Web exchange tickets:
 * 1. Explicit `OVERLOAD_WEB_TICKET_SECRET` env var if set;
 * 2. Otherwise atomically loads or persists a 256-bit key in SQLite `adapter_runtime_secrets`
 *    so tickets never degrade to unsigned random strings across restarts or processes sharing control.db.
 */
export function resolveWebTicketHmacSecret(db: Database): string {
  const fromEnv = process.env.OVERLOAD_WEB_TICKET_SECRET?.trim();
  if (fromEnv) return fromEnv;
  db.exec(
    "CREATE TABLE IF NOT EXISTS adapter_runtime_secrets(key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at INTEGER NOT NULL);",
  );
  const existing = db
    .query("SELECT value FROM adapter_runtime_secrets WHERE key='web_ticket_hmac_secret'")
    .get() as { value: string } | null;
  if (existing?.value?.trim()) return existing.value.trim();
  const generated = randomBytes(32).toString("hex");
  db.run(
    "INSERT OR IGNORE INTO adapter_runtime_secrets(key,value,created_at) VALUES('web_ticket_hmac_secret',?,?)",
    [generated, Date.now()],
  );
  const stored = db
    .query("SELECT value FROM adapter_runtime_secrets WHERE key='web_ticket_hmac_secret'")
    .get() as { value: string } | null;
  return stored?.value?.trim() || generated;
}

export interface PlanStaleRecoveriesOptions {
  /** Threshold for turns that have an active in-process handle and valid ownership lease (default 15m). */
  liveStaleAfterMs?: number;
  /** Conversation IDs currently backed by a live in-process SessionHandle. */
  activeConversationIds?: ReadonlySet<string>;
}

export function planStaleRecoveriesOp(
  db: Database,
  nowMs: number,
  staleAfterMs = DEFAULT_STALE_RECOVERY_MS,
  options?: PlanStaleRecoveriesOptions,
): StaleRecoveryPlan {
  ensureAdapterSchema(db);
  const liveThresholdMs = Math.max(
    staleAfterMs,
    options?.liveStaleAfterMs ?? DEFAULT_LIVE_STALE_RECOVERY_MS,
  );
  const wallNow = Date.now();
  const rows = db
    .query(
      `SELECT t.id AS turn_id, t.conversation_id, t.state,
              MAX(
                COALESCE(t.last_activity_at, 0),
                COALESCE(p.last_activity_at, 0),
                COALESCE(t.started_at, 0),
                COALESCE(t.created_at, 0)
              ) AS last_activity_at,
              json_extract(c.session_reference,'$.sessionId') AS session_id,
              json_extract(c.session_reference,'$.pgid') AS pgid,
              o.expires_at AS lease_expires_at
       FROM conversation_turns t
       JOIN conversations c ON c.id = t.conversation_id
       LEFT JOIN channel_progress p ON p.turn_id = t.id
       LEFT JOIN runtime_ownership o ON o.session_id = json_extract(c.session_reference,'$.sessionId')
       WHERE t.state IN ('submitting','running')`,
    )
    .all() as Array<{
    turn_id: string;
    conversation_id: string;
    state: string;
    last_activity_at: number;
    session_id: string | null;
    pgid: number | null;
    lease_expires_at: number | null;
  }>;

  const sessions = rows
    .filter((row) => {
      const hasLiveHandle = Boolean(options?.activeConversationIds?.has(row.conversation_id));
      const hasActiveLease =
        typeof row.lease_expires_at === "number" && row.lease_expires_at > wallNow;
      if (hasLiveHandle && hasActiveLease) {
        // Live, leased turns must not be killed at the 60s orphan threshold or 120s "疑似卡住" warning;
        // only recover them if they exceed the hard live stall cap.
        return nowMs - row.last_activity_at >= liveThresholdMs;
      }
      return true;
    })
    .map((row) => {
      const toolStepCount = row.session_id
        ? ((db
            .query(
              "SELECT COUNT(*) AS n FROM channel_runtime_events WHERE session_id=? AND json_extract(payload,'$.kind') IN ('tool_started','tool_finished') AND (json_extract(payload,'$.turnId') IS NULL OR json_extract(payload,'$.turnId')=?)",
            )
            .get(row.session_id, row.turn_id) as { n: number } | null)?.n ?? 0)
        : 0;
      return {
        sessionId: row.session_id ?? row.turn_id,
        taskId: row.turn_id,
        status: (row.state === "submitting" ? "queued" : "running") as "queued" | "running",
        toolStepCount,
        lastActivityAtMs: row.last_activity_at,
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

export interface StaleRecoveryExecutionResult {
  readonly plan: StaleRecoveryPlan;
  readonly requeuedTurnIds: readonly string[];
  readonly heldTurnIds: readonly string[];
  readonly exhaustedTurnIds: readonly string[];
  readonly cancelledPgidCount: number;
}

/**
 * Executes the INV-10 two-pole stale recovery plan idempotently:
 * - Pole A (`auto_requeue`, toolStepCount === 0): terminates stale process group (if any),
 *   resets turn state to `queued` for bounded silent retry (capped by `maxAutoRequeueAttempts`),
 *   or marks terminal `failed` (`stale_recovery_max_retries_exceeded`) when retries are exhausted.
 * - Pole B (`hold_in_now`, toolStepCount > 0): terminates stale process group (if any),
 *   marks turn `failed` (`stale_recovery_hold_in_now`), writes an idempotent audit event,
 *   and enqueues an owner notification (never silent replay).
 */
export async function executeStaleRecoveriesOp(params: {
  db: Database;
  nowMs: number;
  staleAfterMs?: number;
  liveStaleAfterMs?: number;
  maxAutoRequeueAttempts?: number;
  handles?: Map<string, SessionHandle>;
}): Promise<StaleRecoveryExecutionResult> {
  const maxAttempts = Math.max(
    1,
    Math.floor(params.maxAutoRequeueAttempts ?? MAX_STALE_AUTO_REQUEUE_ATTEMPTS),
  );
  const plan = planStaleRecoveriesOp(
    params.db,
    params.nowMs,
    params.staleAfterMs ?? DEFAULT_STALE_RECOVERY_MS,
    {
      liveStaleAfterMs: params.liveStaleAfterMs,
      activeConversationIds: params.handles ? new Set(params.handles.keys()) : undefined,
    },
  );
  const requeuedTurnIds: string[] = [];
  const heldTurnIds: string[] = [];
  const exhaustedTurnIds: string[] = [];
  let cancelledPgidCount = 0;

  for (const decision of plan.decisions) {
    const turnId = decision.taskId;
    if (!turnId) continue;

    const row = params.db
      .query(
        `SELECT t.id, t.conversation_id, t.state, COALESCE(t.recovery_attempts, 0) AS recovery_attempts, c.session_reference, c.address
         FROM conversation_turns t
         JOIN conversations c ON c.id = t.conversation_id
         WHERE t.id = ? AND t.state IN ('submitting','running')`,
      )
      .get(turnId) as {
      id: string;
      conversation_id: string;
      state: string;
      recovery_attempts: number;
      session_reference: string | null;
      address: string;
    } | null;
    if (!row) continue;

    const refForCancel =
      row.session_reference ??
      (typeof decision.pgid === "number" ? JSON.stringify({ pgid: decision.pgid }) : null);
    const cancelNote = await cancelSessionProcessGroupOp(refForCancel);
    if (cancelNote) cancelledPgidCount += 1;

    const liveHandle = params.handles?.get(row.conversation_id);
    if (liveHandle) {
      params.handles?.delete(row.conversation_id);
      await liveHandle.close().catch(() => {});
    }
    params.db.run("DELETE FROM runtime_ownership WHERE session_id=?", [decision.sessionId]);

    if (decision.action === "auto_requeue") {
      if (row.recovery_attempts >= maxAttempts) {
        const updated = params.db.run(
          "UPDATE conversation_turns SET state='failed', reason='stale_recovery_max_retries_exceeded', reaction_state=CASE WHEN reaction_state='active' THEN 'done_pending' ELSE reaction_state END WHERE id=? AND state IN ('submitting','running')",
          [row.id],
        );
        if (updated.changes === 0) continue;
        heldTurnIds.push(row.id);
        exhaustedTurnIds.push(row.id);
        params.db.run(
          "INSERT OR IGNORE INTO channel_runtime_events(event_id,session_id,payload) VALUES(?,?,?)",
          [
            `stale_recovery:max_retries_exceeded:${row.id}`,
            decision.sessionId,
            JSON.stringify({
              kind: "stale_recovery",
              invariant: decision.invariant,
              pole: decision.pole,
              action: "max_retries_exceeded",
              turnId: row.id,
              conversationId: row.conversation_id,
              toolStepCount: decision.toolStepCount,
              recoveryAttempts: row.recovery_attempts,
              maxAutoRequeueAttempts: maxAttempts,
              staleForMs: decision.staleForMs,
              cancelNote,
              at: params.nowMs,
            }),
          ],
        );
        try {
          const address = JSON.parse(row.address) as ChannelAddress;
          const lines = [
            `任务连续僵死重试已达上限（${row.recovery_attempts}/${maxAttempts} 次），已终止自动重试并标记为失败。`,
            cancelNote,
            "请排查运行时或网络状态后手动重新发起。",
          ].filter((line): line is string => Boolean(line));
          enqueueDelivery(
            params.db,
            row.conversation_id,
            `stale_recovery:exhausted:${row.id}`,
            address,
            lines.join("\n"),
            { importance: "important", terminal: true },
          );
        } catch {
          // ignore malformed conversation address
        }
        continue;
      }

      const nextAttempt = row.recovery_attempts + 1;
      const updated = params.db.run(
        "UPDATE conversation_turns SET state='queued', started_at=NULL, last_activity_at=NULL, recovery_attempts=?, reason='stale_recovery_auto_requeue' WHERE id=? AND state IN ('submitting','running')",
        [nextAttempt, row.id],
      );
      if (updated.changes === 0) continue;
      requeuedTurnIds.push(row.id);
      params.db.run(
        "INSERT OR IGNORE INTO channel_runtime_events(event_id,session_id,payload) VALUES(?,?,?)",
        [
          `stale_recovery:auto_requeue:${row.id}:${nextAttempt}`,
          decision.sessionId,
          JSON.stringify({
            kind: "stale_recovery",
            invariant: decision.invariant,
            pole: decision.pole,
            action: decision.action,
            turnId: row.id,
            conversationId: row.conversation_id,
            toolStepCount: decision.toolStepCount,
            recoveryAttempt: nextAttempt,
            maxAutoRequeueAttempts: maxAttempts,
            staleForMs: decision.staleForMs,
            cancelNote,
            at: params.nowMs,
          }),
        ],
      );
      continue;
    }

    const updated = params.db.run(
      "UPDATE conversation_turns SET state='failed', reason='stale_recovery_hold_in_now', reaction_state=CASE WHEN reaction_state='active' THEN 'done_pending' ELSE reaction_state END WHERE id=? AND state IN ('submitting','running')",
      [row.id],
    );
    if (updated.changes === 0) continue;
    heldTurnIds.push(row.id);

    params.db.run(
      "INSERT OR IGNORE INTO channel_runtime_events(event_id,session_id,payload) VALUES(?,?,?)",
      [
        `stale_recovery:hold_in_now:${row.id}`,
        decision.sessionId,
        JSON.stringify({
          kind: "stale_recovery",
          invariant: decision.invariant,
          pole: decision.pole,
          action: decision.action,
          turnId: row.id,
          conversationId: row.conversation_id,
          toolStepCount: decision.toolStepCount,
          staleForMs: decision.staleForMs,
          cancelNote,
          at: params.nowMs,
        }),
      ],
    );

    try {
      const address = JSON.parse(row.address) as ChannelAddress;
      const lines = [
        `任务僵死已阻断并挂起待确认（INV-10）：该轮次已执行 ${decision.toolStepCount} 次工具步骤，禁止静默重放。`,
        cancelNote,
        "请核对外部状态后决定是否重新发起。",
      ].filter((line): line is string => Boolean(line));
      enqueueDelivery(
        params.db,
        row.conversation_id,
        `stale_recovery:hold:${row.id}`,
        address,
        lines.join("\n"),
        { importance: "important", terminal: true },
      );
    } catch {
      // ignore malformed conversation address
    }
  }

  return { plan, requeuedTurnIds, heldTurnIds, exhaustedTurnIds, cancelledPgidCount };
}

/** Builds a concise human-readable fallback summary for CardKit 2.0 payloads (never raw JSON). */
export function summarizeOutcomeCardText(card: unknown): string {
  if (!card || typeof card !== "object") {
    return "后台任务结果已回流，请查看详情卡片。";
  }
  const obj = card as {
    header?: { title?: { content?: unknown }; subtitle?: { content?: unknown } };
    body?: { elements?: Array<{ tag?: unknown; content?: unknown; text?: { content?: unknown } }> };
  };
  const title =
    typeof obj.header?.title?.content === "string" ? obj.header.title.content.trim() : "";
  const subtitle =
    typeof obj.header?.subtitle?.content === "string" ? obj.header.subtitle.content.trim() : "";
  let firstBodyLine = "";
  for (const el of obj.body?.elements ?? []) {
    const raw =
      typeof el?.content === "string"
        ? el.content
        : typeof el?.text?.content === "string"
          ? el.text.content
          : "";
    const cleaned = raw.replace(/\s+/g, " ").trim();
    if (cleaned) {
      firstBodyLine = cleaned;
      break;
    }
  }
  const parts = [title, subtitle, firstBodyLine].filter(Boolean);
  const summary = parts.length > 0 ? parts.join(" — ") : "后台任务结果已回流，请查看详情卡片。";
  return summary.length > 240 ? `${summary.slice(0, 237)}...` : summary;
}

export async function reconcileOutcomeReturnPathsOp(params: {
  db: Database;
  proactiveStateDir?: string;
  store?: ProactiveStore;
  returnPath?: OutcomeReturnPath;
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
  if ((!params.proactiveStateDir && !params.store) || !params.channels.length) return;
  const primaryChannel = params.channels[0]!;
  const store = params.store ?? new ProactiveStore(params.proactiveStateDir!, { db: params.db });
  const returnPath = params.returnPath ?? new OutcomeReturnPath(store);
  const outcomes = returnPath.reconcile(params.nowMs);
  if (!outcomes.length) return;
  const topics = new PersonalTopicService(store);
  const webBase = resolveDefaultWebBaseUrl(params.webBaseUrl);
  const hmacSecret = resolveWebTicketHmacSecret(params.db);

  const addressByRoot = new Map<string, ChannelAddress>();
  const baseAddressByChat = new Map<string, ChannelAddress>();
  let fallbackTenantId = "";

  const resolveChatBaseAddress = (chatId: string): ChannelAddress | null => {
    const cached = baseAddressByChat.get(chatId);
    if (cached) return { instanceId: cached.instanceId, tenantId: cached.tenantId, chatId };
    const p2pRow = params.db
      .query(
        "SELECT address FROM conversations WHERE json_extract(address,'$.chatId')=? AND json_extract(address,'$.rootMessageId') IS NULL ORDER BY created_at DESC LIMIT 1",
      )
      .get(chatId) as { address: string } | null;
    if (p2pRow) {
      const parsed = JSON.parse(p2pRow.address) as ChannelAddress;
      return { instanceId: parsed.instanceId, tenantId: parsed.tenantId, chatId };
    }
    const anyRow = params.db
      .query(
        "SELECT address FROM conversations WHERE json_extract(address,'$.chatId')=? ORDER BY created_at DESC LIMIT 1",
      )
      .get(chatId) as { address: string } | null;
    if (anyRow) {
      const parsed = JSON.parse(anyRow.address) as ChannelAddress;
      // Strip rootMessageId/threadId so sendCard never leaks into an unrelated topic thread.
      return { instanceId: parsed.instanceId, tenantId: parsed.tenantId, chatId };
    }
    if (fallbackTenantId) {
      return { instanceId: primaryChannel.instanceId, tenantId: fallbackTenantId, chatId };
    }
    return null;
  };

  const resolveThreadAddress = (
    chatId: string,
    rootMessageId: string,
    threadId?: string,
  ): ChannelAddress | null => {
    const cached = addressByRoot.get(rootMessageId);
    if (cached) {
      return {
        instanceId: cached.instanceId,
        tenantId: cached.tenantId,
        chatId: cached.chatId || chatId,
        rootMessageId,
        ...(threadId ?? cached.threadId ? { threadId: threadId ?? cached.threadId } : {}),
      };
    }
    const conv = params.db
      .query(
        "SELECT address FROM conversations WHERE json_extract(address,'$.rootMessageId')=? LIMIT 1",
      )
      .get(rootMessageId) as { address: string } | null;
    if (conv) {
      const parsed = JSON.parse(conv.address) as ChannelAddress;
      return {
        instanceId: parsed.instanceId,
        tenantId: parsed.tenantId,
        chatId: parsed.chatId || chatId,
        rootMessageId,
        ...(threadId ?? parsed.threadId ? { threadId: threadId ?? parsed.threadId } : {}),
      };
    }
    const base = resolveChatBaseAddress(chatId);
    if (!base) return null;
    return {
      ...base,
      rootMessageId,
      ...(threadId ? { threadId } : {}),
    };
  };

  const transport: ChannelCardTransportPort = {
    sendCard: async (req) => {
      const address = resolveChatBaseAddress(req.chatId);
      if (!address) return { state: "failed", reason: "conversation_address_not_found" };
      const receipt = await primaryChannel.send({
        deliveryId: req.deliveryId,
        address,
        card: req.card as unknown as Record<string, unknown>,
        text: summarizeOutcomeCardText(req.card),
        importance: "important",
        terminal: true,
      });
      return receipt.state === "sent"
        ? { state: "sent", messageId: receipt.messageId }
        : { state: receipt.state, reason: receipt.reason, retryAfterMs: receipt.retryAfterMs };
    },
    replyCard: async (req) => {
      const address = resolveThreadAddress(req.chatId, req.rootMessageId, req.threadId);
      if (!address) return { state: "failed", reason: "conversation_address_not_found" };
      const receipt = await primaryChannel.send({
        deliveryId: req.deliveryId,
        address,
        replyTo: req.rootMessageId,
        card: req.card as unknown as Record<string, unknown>,
        text: summarizeOutcomeCardText(req.card),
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
      fallbackTenantId = fallbackTenantId || address.tenantId;
      addressByRoot.set(topic.feishuRootOmId, {
        ...address,
        rootMessageId: topic.feishuRootOmId,
        ...(topic.feishuOmtId ? { threadId: topic.feishuOmtId } : {}),
      });
      baseAddressByChat.set(address.chatId, {
        instanceId: address.instanceId,
        tenantId: address.tenantId,
        chatId: address.chatId,
      });

      const ownerDm = params.ownerDmAddress?.(
        conv.owner_id,
        address.instanceId,
        address.tenantId,
        address.chatId,
      );
      if (ownerDm) {
        baseAddressByChat.set(ownerDm.chatId, {
          instanceId: ownerDm.instanceId,
          tenantId: ownerDm.tenantId,
          chatId: ownerDm.chatId,
        });
      }

      const targetPath = `/?topic=${encodeURIComponent(topic.id)}`;
      const focusRef = `topic:${topic.id}:${conv.owner_id}`;
      const deepLinkTicket = issueExchangeTicket(params.db, {
        targetPath,
        focusRef,
        nowMs: params.nowMs,
        hmacSecret,
      });
      return {
        conversationId: conv.id,
        sourceChatId: address.chatId,
        sourceChatType: ownerDm ? "group" : "p2p",
        rootMessageId: topic.feishuRootOmId,
        threadId: topic.feishuOmtId,
        threadUrl: buildFeishuAppLink({ chatId: address.chatId, messageId: topic.feishuRootOmId }),
        webDeepLinkUrl: `${webBase}${deepLinkTicket.exchangePath}`,
        ownerP2pChatId: ownerDm?.chatId,
        nowMs: params.nowMs,
      };
    },
  );
}

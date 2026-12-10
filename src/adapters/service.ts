import { GRANT_ANSWERS, GRANT_ITEM_PREFIX, answerGrantCard, grantAlways, requestFullAccess, syncGrantCards } from "./grant-cards";
import { executePluginChannelCommand } from "../plugins/runtime";
import { handleNextCommandOp, handleRequesterWriteOp } from "./service-guardrails";
import { cancelConversationOp, commandConversationOp, grantCommandOp } from "./service-commands";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
 getAttention,
 getAttentionMaterial,
 resolveAttention,
 upsertAttention,
} from "../control/store";
import {
 endGrantsForSession,
 dropSessionSecret,
 ensureSessionSecret,
 endGrantsForToken,
} from "../decision-bot/permission-grants";
import {
 writeHumanAnswer,
 reconcileExtensionGateClosures,
} from "../decision-bot/mailbox";
import {
 ensureAdapterSchema,
 acceptMessage,
 bindSession,
 enqueueDelivery,
 type Conversation,
 type StoredTurn,
} from "./store";
import type {
 AgentRuntime,
 ChannelAdapter,
 ChannelEvent,
 ChannelIdentity,
 ChannelAddress,
 SessionHandle,
 SessionReference,
 RuntimeEvent,
 CoordinatorBinding,
} from "./types";
import type { AttentionItem } from "../control/types";
import { syncConversationReactionsOp } from "./service-reactions";
import type { StaleRecoveryPlan } from "../personal-agent/session-recovery";
import {
 executeStaleRecoveriesOp,
 planStaleRecoveriesOp,
 reconcileOutcomeReturnPathsOp,
 type StaleRecoveryExecutionResult,
} from "./service-lifecycle-bridge";
import {
  markProgressDegraded,
  repairProgressOnStart,
} from "./progress";
import { finalizeLostRuntimeOp, recordRuntimeEventOp } from "./service-runtime";
import { flushProgressOp, projectProgressViewsOp } from "./service-progress";
import {
 consumeAnswersOp,
 consumeProactiveOutboxOp,
 flushDeliveriesOp,
 projectCardsOp,
 projectGateTargetsOp,
} from "./service-decisions";
import { OutcomeReturnPath } from "../personal-agent/return-path";
import { ProactiveStore } from "../proactive/store";

const RUNTIME_LEASE_TTL_MS = 60_000;
export type ChannelAuthorization = {
 ownerId: string;
 role?: "owner" | "requester";
 // A conversation bound to a coordinator work only ever carries that work.
 workId?: string | null;
};
export type AdapterServiceConfig = {
 runtime: AgentRuntime;
 channels: ChannelAdapter[];
 cwd: string;
 authorize: (
  identity: ChannelIdentity,
  address: ChannelAddress,
 ) => string | ChannelAuthorization | null;
 runtimeConfig?: (conversation: Conversation) => { configPath: string; requiredApprovalGate?: boolean; approvalRoot?: string } | undefined;
 provider?: string;
 model?: string;
 allowedModels?: string[];
 coordinator?: (
  conversation: Conversation,
  reference: SessionReference,
 ) => CoordinatorBinding | undefined;
 silentTurn?: (turnId: string) => boolean;
 // Clock for the progress paths only (throttles, budget, backoff); tests inject one, production uses Date.now.
 now?: () => number;
 coordinatorDecision?: (
  item: AttentionItem,
  answer: string,
  actor: string,
 ) => boolean;
 proactiveStateDir?: string;
 webBaseUrl?: string;
 ownerDmAddress?: (ownerId: string, instanceId: string, tenantId: string, excludeChatId?: string) => ChannelAddress | null;
 requesterGuardrails?: boolean;
 onWake?: () => void;
};
export class AdapterService {
 readonly token = randomUUID();
 private handles = new Map<string, SessionHandle>();
 private busy = new Set<string>();
 private stopping = false;
 private sending = false;
 private reactionSync: Promise<void> | null = null;
 private progressSending = false;
 // Timestamps of recent progress calls (create or PATCH): the global "2 per second" window.
 private progressCalls: number[] = [];
 // Per-turn last send, for the 1s / 5s gaps. Lost on restart, which only makes the next send a transition.
 private progressLast = new Map<string, { at: number; state: string }>();
 private progressFlushTimer: ReturnType<typeof setTimeout> | null = null;
 private progressFlushDueAt = Infinity;
 private proactiveStore: ProactiveStore | null = null;
 private outcomeReturnPath: OutcomeReturnPath | null = null;
 private notifyWake(): void {
  if (!this.stopping) this.config.onWake?.();
 }
 constructor(
  readonly db: Database,
  readonly config: AdapterServiceConfig,
 ) {
  if (
   new Set(config.channels.map((channel) => channel.instanceId)).size !==
   config.channels.length
  )
   throw new Error("duplicate_channel_instance");
  ensureAdapterSchema(db);
 }
 async start(): Promise<void> {
  this.stopping = false;
  const now = Date.now();
  const lostRows = this.db.query(
   "SELECT c.id AS conversation_id, json_extract(c.session_reference,'$.sessionId') AS expected_session_id FROM conversations c JOIN conversation_turns t ON t.conversation_id=c.id WHERE t.state IN ('submitting','running','cancelling') AND (c.session_reference IS NULL OR json_extract(c.session_reference,'$.sessionId') NOT IN (SELECT session_id FROM runtime_ownership WHERE expires_at>?))",
  ).all(now) as Array<{ conversation_id: string; expected_session_id: string | null }>;
  for (const row of lostRows)
   this.finalizeLostRuntime(row.conversation_id, row.expected_session_id, "owner_lost_before_receipt", true);
  await this.reconcileStaleRecoveries(now);
  this.db.run(
   "UPDATE channel_deliveries SET state='unknown',reason='delivery_receipt_lost' WHERE state='sending'",
  );
  // A create in flight at exit has an unknown outcome: it degrades the card and is never re-created.
  repairProgressOnStart(this.db, now);
  for (const row of this.db
   .query("SELECT turn_id FROM channel_progress WHERE create_state IN ('unknown','failed') AND degraded=0")
   .all() as { turn_id: string }[])
   markProgressDegraded(this.db, row.turn_id, "create_not_confirmed", now);
  const lost = this.db
   .query(
    "SELECT item_id FROM runtime_decisions WHERE dispatch_state='submitting'",
   )
   .all() as { item_id: string }[];
  for (const row of lost) {
   this.db.run(
    "UPDATE runtime_decisions SET dispatch_state='unknown' WHERE item_id=?",
    [row.item_id],
   );
   const item = getAttention(this.db, row.item_id);
   if (item?.state === "applying") {
    const {
     revision,
     created_at,
     updated_at,
     defer_until,
     acknowledged_at,
     ...values
    } = item;
    upsertAttention(this.db, {
     ...values,
     expected_revision: revision,
     state: "open",
     effect_state: "unknown",
    });
   }
  }
  const started: ChannelAdapter[] = [];
  try {
   for (const channel of this.config.channels) {
    await channel.start((event) => this.accept(event));
    started.push(channel);
   }
   await this.syncReactions();
  } catch (error) {
   this.stopping = true;
   await Promise.allSettled(started.map((channel) => channel.stop()));
   throw error;
  }
 }
 async stop(): Promise<void> {
  this.stopping = true;
  if (this.progressFlushTimer) {
   clearTimeout(this.progressFlushTimer);
   this.progressFlushTimer = null;
  }
  this.progressFlushDueAt = Infinity;
  for (const channel of this.config.channels) await channel.stop();
  for (const handle of this.handles.values()) await handle.close();
  this.handles.clear();
  endGrantsForToken(this.db, this.token, "daemon_stopped");
  this.db.run("DELETE FROM runtime_ownership WHERE owner_token=?", [
   this.token,
  ]);
 }
 async accept(event: ChannelEvent): Promise<void> {
  await this.acceptInternal(event);
  this.notifyWake();
 }
 private async acceptInternal(event: ChannelEvent): Promise<void> {
  const authorization = this.config["authorize"](event.identity, event.address);
  if (!authorization) throw new Error("unauthorized_channel_identity");
  const { ownerId: owner, role, workId = null } =
   typeof authorization === "string"
    ? { ownerId: authorization, role: "owner" as const, workId: null }
    : authorization;
  if (
   event.identity.instanceId !== event.address.instanceId ||
   event.identity.tenantId !== event.address.tenantId
  )
   throw new Error("channel_identity_mismatch");
  if (event.kind === "message") {
   const command = event.text.trim();
   if (command.startsWith("/") && role === "requester")
    throw new Error("command_owner_mismatch");
   if (command === "/revoke" || command === "/fullaccess") {
    this.grantCommand(event, owner, command);
    return;
   }
   if (command === "/cancel") {
    await this.cancelConversation(event, owner);
    return;
   }
   if (
    command === "/help" ||
    command === "/new" ||
    command === "/model" ||
    command === "/model status" ||
    command.startsWith("/model ")
   ) {
    await this.commandConversation(event, owner, command, workId);
    return;
   }
   if (command === "/next" || command.startsWith("/next ")) {
    await handleNextCommandOp(
     this.db,
     event,
     owner,
     workId,
     command,
     () => void this.syncReactions().catch(() => {}),
     {
      steerActiveTurn: async (conversationId, turnId, instruction) => {
       if (!this.config.runtime.capabilities.steer) return null;
       const handle = this.handles.get(conversationId);
       if (!handle?.steer) return null;
       const lease = this.db
        .query("SELECT owner_token FROM runtime_ownership WHERE session_id=? AND expires_at>?")
        .get(handle.reference.sessionId, Date.now()) as { owner_token: string } | null;
       if (lease?.owner_token !== this.token) return null;
       return handle.steer(turnId, instruction);
      },
     },
    );
    return;
   }
   if (
    await executePluginChannelCommand(this.db, event, owner, command, workId, {
     proactiveStateDir: this.config.proactiveStateDir,
    })
   ) {
    return;
   }
  }
  if (event.kind === "message") {
   if (
    role === "requester" &&
    this.config.requesterGuardrails !== false &&
    handleRequesterWriteOp(this.db, event, owner, workId, this.config.cwd, this.config.ownerDmAddress)
   ) {
    return;
   }
   const accepted = acceptMessage(
    this.db,
    role === "requester" ? { ...event, requesterReadOnly: true } : event,
    owner,
    workId,
   );
   if (!accepted.duplicate) void this.syncReactions().catch(() => {});
   return;
  }
  if (role === "requester") throw new Error("decision_owner_mismatch");
  this.db
   .transaction(() => {
    if (
     this.db
      .query("SELECT 1 FROM channel_inbound WHERE instance_id=? AND event_id=?")
      .get(event.identity.instanceId, event.eventId)
    )
     return;
    const item = getAttention(this.db, event.itemId);
    if (!item || item.owner !== owner)
     throw new Error("decision_owner_mismatch");
    if (
     item.revision !== event.revision ||
     item.state !== "open" ||
     (item.expires_at !== null && item.expires_at <= Date.now())
    )
     throw new Error("stale_decision");
    // A decision is only valid from the card it was projected to: bind by card message, then confirm the
    // callback came from that card's chat (and thread, when the platform reports one).
    const conversation = this.db
     .query(
      "SELECT c.*,b.last_revision delivered_revision,b.material_fingerprint delivered_material_fingerprint FROM channel_card_bindings b JOIN conversations c ON c.id=b.conversation_id WHERE b.item_id=? AND b.message_id=?",
     )
     .get(event.itemId, event.messageId) as (Conversation & { delivered_revision: number; delivered_material_fingerprint: string | null }) | null;
    if (!conversation) throw new Error("decision_card_mismatch");
    const address = JSON.parse(conversation.address) as ChannelAddress;
    if (
     address.instanceId !== event.address.instanceId ||
     address.tenantId !== event.address.tenantId ||
     address.chatId !== event.address.chatId ||
     (event.address.threadId !== undefined &&
      event.address.threadId !== address.threadId) ||
     conversation.owner_id !== owner ||
     conversation.work_id !== item.work_id
    )
     throw new Error("decision_conversation_mismatch");
    const material = getAttentionMaterial(this.db, item.item_id);
    if (!material) throw new Error("decision_material_unavailable");
    if (
     typeof event.materialFingerprint !== "string" || !event.materialFingerprint.trim() ||
     conversation.delivered_revision !== event.revision ||
     conversation.delivered_material_fingerprint !== event.materialFingerprint ||
     material.fingerprint !== event.materialFingerprint
    ) throw new Error("stale_decision");
    const grantContext = { item, owner, conversation, token: this.token, now: Date.now() };
    if (item.item_id.startsWith(GRANT_ITEM_PREFIX)) {
     if (!GRANT_ANSWERS[event.answer]) throw new Error("invalid_option");
     answerGrantCard(this.db, { ...grantContext, answer: event.answer });
    } else if (event.answer === "always" || event.answer === "full_access") {
     // Grants are minted only here, from an owner-authenticated callback bound to the delivered card.
     if (item.consumer_owner !== "extension" || !item.approval_id || !item.options.includes(event.answer)) throw new Error("invalid_option");
     if (event.answer === "always") grantAlways(this.db, { ...grantContext, instanceId: event.identity.instanceId });
     else requestFullAccess(this.db, { ...grantContext, instanceId: event.identity.instanceId });
    } else
    if (this.config.coordinatorDecision?.(item, event.answer, owner)) {
     // The coordinator consumed the decision against its own contract.
    } else if (item.approval_id && item.consumer_owner) {
     const targetVersion = item.evidence.target_version;
     // A historical card without its projected version cannot authorize the current target.
     // Require a refreshed decision basis instead of borrowing the mailbox's latest version.
     if (typeof targetVersion !== "string" || !targetVersion.trim()) throw new Error("stale_decision");
     const answer = writeHumanAnswer(
      this.db,
      item.consumer_owner,
      item.approval_id,
      event.answer,
      owner,
      Date.now(),
      targetVersion,
     );
     if (!answer.ok) throw new Error(answer.reason);
    } else {
     if (event.answer === "narrow") throw new Error("contract_review_required");
     // Apply exactly the material basis the delivered card carried and the operator returned.
     // The transaction above compared it with both delivery truth and current control truth.
     resolveAttention(this.db, item.item_id, {
      selected_option: event.answer,
      reason: "channel operator decision",
      attention_revision: item.revision,
      material_fingerprint: event.materialFingerprint,
     }, owner);
    }
    if (
     this.db
      .query("SELECT 1 FROM runtime_decisions WHERE item_id=?")
      .get(item.item_id)
    )
     queueMicrotask(() => void this.consumeAnswers());
    if (item.consumer_owner === "proactive") {
     queueMicrotask(() => void this.consumeProactiveOutbox().then(() => {
      this.projectCards();
      return this.flush();
     }).catch(() => {}));
    } else {
     queueMicrotask(() => {
      if (!this.stopping) {
       reconcileExtensionGateClosures(this.db, this.clock());
       this.projectGateTargets();
       this.projectCards();
       void this.flush();
      }
     });
    }
    // The projected card itself is updated in place with the decision state; no separate receipt message.
    this.db.run("INSERT INTO channel_inbound VALUES(?,?,?,?)", [
     event.identity.instanceId,
     event.eventId,
     JSON.stringify(event),
     event.receivedAt,
    ]);
   })
   .immediate();
 }
private grantCommand(event: Extract<ChannelEvent, { kind: "message" }>, owner: string, command: string): void {
 grantCommandOp(this.db, this.token, event, owner, command);
}
 private async commandConversation(
  event: Extract<ChannelEvent, { kind: "message" }>,
  owner: string,
  command: string,
  workId: string | null,
 ): Promise<void> {
  await commandConversationOp({
   db: this.db,
   handles: this.handles,
   provider: this.config.provider,
   model: this.config.model,
   allowedModels: this.config.allowedModels,
   event,
   owner,
   command,
   workId,
  });
 }
 private async cancelConversation(
  event: Extract<ChannelEvent, { kind: "message" }>,
  owner: string,
 ): Promise<void> {
  await cancelConversationOp({
   db: this.db,
   handles: this.handles,
   token: this.token,
   event,
   owner,
  });
 }
 async pump(conversationId: string): Promise<void> {
  if (this.stopping || this.busy.has(conversationId)) return;
  this.busy.add(conversationId);
  try {
   const c = this.db
    .query("SELECT * FROM conversations WHERE id=?")
    .get(conversationId) as Conversation | null;
   if (!c) return;
   const waiting = this.db
    .query(
     "SELECT 1 FROM conversation_turns WHERE conversation_id=? AND state IN ('submitting','running','unknown','blocked','cancelling')",
    )
    .get(c.id);
   const turn = this.db
    .query(
     "SELECT * FROM conversation_turns WHERE conversation_id=? AND state='queued' ORDER BY priority DESC, sequence ASC LIMIT 1",
    )
    .get(c.id) as StoredTurn | null;
   if (!turn && !c.session_reference) return;
   let handle = this.handles.get(c.id);
   if (!handle && (!turn || waiting)) {
    const hasLiveTurn = this.db
     .query(
      "SELECT 1 FROM conversation_turns WHERE conversation_id=? AND state IN ('submitting','running','blocked','cancelling')",
     )
     .get(c.id);
    // An idle or unknown-fenced session with no live turn needs no reconnection.
    if (!hasLiveTurn) return;
   }
   const effectiveCwd = c.cwd ?? this.config.cwd;
   const reference = c.session_reference
    ? (JSON.parse(c.session_reference) as SessionReference)
    : {
       runtimeKind: this.config.runtime.kind,
       sessionId: randomUUID(),
       ownerId: c.id,
       cwd: effectiveCwd,
      };
   const now = Date.now();
   const leased = this.db.run(
    "INSERT INTO runtime_ownership(session_id,owner_token,expires_at) VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET owner_token=excluded.owner_token,expires_at=excluded.expires_at WHERE runtime_ownership.owner_token=? OR runtime_ownership.expires_at<?",
    [reference.sessionId, this.token, now + RUNTIME_LEASE_TTL_MS, this.token, now],
   );
   if (!leased.changes) return;
   if (!handle) {
    if (c.session_reference) {
     try {
      handle = await this.config.runtime.connect(reference);
     } catch (error) {
      if (!turn || waiting || !this.config.runtime.capabilities.restore || !this.config.runtime.restore || !(error instanceof Error) || error.message !== "runtime_not_live") throw error;
      handle = await this.config.runtime.restore(reference, { ...this.config.runtimeConfig?.(c), permissionSecret: ensureSessionSecret(this.db, reference.sessionId) });
     }
     if (handle.reference) {
      this.db.run("UPDATE conversations SET session_reference=? WHERE id=?", [
       JSON.stringify(handle.reference),
       c.id,
      ]);
     }
    } else {
     const sessionId = reference.sessionId;
     bindSession(this.db, c.id, reference);
     handle = await this.config.runtime.start({
      sessionId,
      ownerId: c.id,
      cwd: effectiveCwd,
      provider: c.provider ?? this.config.provider,
      model: c.model ?? this.config.model,
      coordinator: this.config.coordinator?.(c, reference),
      ...this.config.runtimeConfig?.(c),
      permissionSecret: ensureSessionSecret(this.db, sessionId),
     });
     this.db.run("UPDATE conversations SET session_reference=? WHERE id=?", [
      JSON.stringify(handle.reference),
      c.id,
     ]);
    }
    this.handles.set(c.id, handle);
    void this.observe(c.id, handle);
   }
   this.projectCards();
   await this.flush();
   if (waiting || !turn) return;
   // Socket liveness (or a cached handle) does not authorize another turn.
   // Re-read server-selected policy at the submission boundary, sharing the
   // runtime's strict metadata/config check with restore.
   const policy = this.config.runtimeConfig?.(c) ?? {};
   if (this.config.runtime.validatePolicy) {
    await this.config.runtime.validatePolicy(handle.reference, policy);
   } else if (policy.requiredApprovalGate === true) {
    throw new Error("runtime_policy_validation_unavailable");
   }
   if (
    !this.db.run(
     "UPDATE conversation_turns SET state='submitting', last_activity_at=? WHERE id=? AND state='queued'",
     [this.clock(), turn.id],
    ).changes
   )
    return;
   let receipt;
   try {
    receipt = await handle.submit({ turnId: turn.id, text: turn.text });
   } catch (error) {
    receipt = {
     state: "unknown",
     reason: error instanceof Error ? error.message : "runtime_submit_failed",
    };
   }
   const nextTurnState =
    receipt.state === "accepted"
     ? "running"
     : receipt.state === "rejected"
       ? "failed"
       : "unknown";
   const turnNow = this.clock();
   this.db.run(
    "UPDATE conversation_turns SET state=?,reason=?,started_at=CASE WHEN ?='running' AND started_at IS NULL THEN ? ELSE started_at END,last_activity_at=CASE WHEN ?='running' THEN ? ELSE last_activity_at END WHERE id=? AND state='submitting'",
    [
     nextTurnState,
     receipt.reason ?? null,
     nextTurnState,
     turnNow,
     nextTurnState,
     turnNow,
     turn.id,
    ],
   );
   if (receipt.state !== "accepted")
    enqueueDelivery(
     this.db,
     c.id,
     "submit:" + turn.id,
     JSON.parse(c.address) as ChannelAddress,
     receipt.state === "unknown"
      ? "执行接收结果未知，已暂停；不会自动重跑。"
      : "执行请求被拒绝：" + receipt.reason,
    );
  } catch (error) {
   const c = this.db
    .query("SELECT * FROM conversations WHERE id=?")
    .get(conversationId) as Conversation | null;
   if (c)
    enqueueDelivery(
     this.db,
     c.id,
     "runtime-unavailable:" + conversationId,
     JSON.parse(c.address) as ChannelAddress,
     "现场不可连接；已保留排队消息。" +
      (error instanceof Error ? error.message : "runtime unavailable"),
    );
  } finally {
   this.busy.delete(conversationId);
  }
 }
 private async observe(
  conversationId: string,
  handle: SessionHandle,
 ): Promise<void> {
  try {
   for await (const event of handle.events) {
    if (this.stopping) return;
    const lease = this.db
     .query(
      "SELECT owner_token FROM runtime_ownership WHERE session_id=? AND expires_at>?",
     )
     .get(event.sessionId, Date.now()) as { owner_token: string } | null;
    if (lease?.owner_token !== this.token) return;
    this.recordRuntimeEvent(conversationId, event);
    if (
      event.kind === "output" ||
      event.kind === "completed" ||
      event.kind === "failed" ||
      event.kind === "unknown"
    ) {
      queueMicrotask(() => {
        if (!this.stopping) {
          this.projectProgressViews();
          void this.flushProgress();
        }
      });
    }
    if (event.kind === "blocked") {
     this.projectCards();
     await this.flush();
     this.notifyWake();
    }
    if (event.kind === "completed" || event.kind === "failed" || event.kind === "unknown") {
     queueMicrotask(() => void this.pump(conversationId));
     this.notifyWake();
    }
   }
   // The stream ending without stop/replacement means the runtime connection is gone: that ends the session.
   if (!this.stopping) {
    this.endRuntimeSession(conversationId, handle.reference.sessionId, "event_stream_ended");
    this.notifyWake();
   }
  } catch (error) {
   if (!this.stopping) {
    this.finalizeLostRuntime(
     conversationId,
     handle.reference.sessionId,
     error instanceof Error ? error.message : "event_stream_lost",
    );
    queueMicrotask(() => void this.pump(conversationId));
    this.notifyWake();
   }
  }
 }
 // Authoritative runtime loss: ends grants (pending too), settles open uses, drops the cached handle and the
 // lease we renew for it, so a dead session can never keep authorizing anything.
 private endRuntimeSession(conversationId: string, sessionId: string, reason: string): void {
  endGrantsForSession(this.db, sessionId, reason);
  dropSessionSecret(this.db, sessionId);
  if (this.handles.get(conversationId)?.reference.sessionId === sessionId) this.handles.delete(conversationId);
  this.db.run("DELETE FROM runtime_ownership WHERE session_id=? AND owner_token=?", [sessionId, this.token]);
 }
 private streamingProgressChannel = (instanceId: string): boolean =>
  Boolean(this.config.channels.find((c) => c.instanceId === instanceId)?.capabilities.streamingProgress);
 recordRuntimeEvent(conversationId: string, event: RuntimeEvent): void {
  recordRuntimeEventOp(
   this.db,
   this.config.silentTurn,
   () => this.clock(),
   conversationId,
   event,
   this.streamingProgressChannel,
  );
 }
 private finalizeLostRuntime(
  conversationId: string,
  expectedSessionId: string | null,
  reason: string,
  fromStart = false,
 ): void {
  finalizeLostRuntimeOp(
   this.db,
   this.handles,
   this.token,
   conversationId,
   expectedSessionId,
   reason,
   fromStart,
   this.streamingProgressChannel,
  );
 }
 private syncReactions(): Promise<void> {
  if (this.reactionSync) return this.reactionSync;
  return (this.reactionSync = syncConversationReactionsOp(
   this.db,
   this.config.channels,
  ).finally(() => {
   this.reactionSync = null;
  }));
 }
 async tick(): Promise<void> {
  if (this.stopping) return;
  this.db.run("UPDATE runtime_ownership SET expires_at=? WHERE owner_token=?", [
   Date.now() + RUNTIME_LEASE_TTL_MS,
   this.token,
  ]);
  await this.reconcileStaleRecoveries(this.clock());
  const conversations = this.db.query("SELECT id FROM conversations").all() as {
   id: string;
  }[];
  await Promise.all(conversations.map((c) => this.pump(c.id)));
  await this.consumeAnswers();
  await this.consumeProactiveOutbox();
  await this.reconcileOutcomeReturnPaths();
  reconcileExtensionGateClosures(this.db, this.clock());
  syncGrantCards(this.db, this.clock());
  this.projectGateTargets();
  this.projectCards();
  await this.flush();
  await this.syncReactions();
  // Progress runs strictly after decisions, results and reactions: it must never delay them (§8.3).
  this.projectProgressViews();
  await this.flushProgress();
 }
 private clock(): number {
  return this.config.now?.() ?? Date.now();
 }
 projectProgressViews(): void {
  projectProgressViewsOp(this.db, () => this.clock());
 }
 private scheduleProgressFlush(delayMs: number): void {
  if (this.stopping) return;
  const dueAt = Date.now() + delayMs;
  if (this.progressFlushTimer && this.progressFlushDueAt <= dueAt) return;
  if (this.progressFlushTimer) clearTimeout(this.progressFlushTimer);
  this.progressFlushDueAt = dueAt;
  this.progressFlushTimer = setTimeout(() => {
   this.progressFlushTimer = null;
   this.progressFlushDueAt = Infinity;
   if (!this.stopping) {
    this.projectProgressViews();
    void this.flushProgress();
   }
  }, delayMs);
  this.progressFlushTimer.unref?.();
 }
 async flushProgress(): Promise<void> {
  if (this.progressSending || this.stopping) return;
  this.progressSending = true;
  try {
   await flushProgressOp({
    db: this.db,
    channels: this.config.channels,
    silentTurn: this.config.silentTurn,
    clock: () => this.clock(),
    progressCalls: this.progressCalls,
    progressLast: this.progressLast,
    isStopping: () => this.stopping,
    webBaseUrl: this.config.webBaseUrl,
    scheduleFlush: (ms) => this.scheduleProgressFlush(ms),
    onOverflowEnqueued: () => {
     queueMicrotask(() => {
      if (!this.stopping) void this.flush();
     });
    },
   });
  } finally {
   this.progressSending = false;
  }
 }
 private async consumeProactiveOutbox(): Promise<void> {
  if (this.stopping) return;
  await consumeProactiveOutboxOp(this.db, this.config.proactiveStateDir, () => this.clock());
 }
 planStaleRecoveries(nowMs = this.clock(), staleAfterMs = 60_000, liveStaleAfterMs?: number): StaleRecoveryPlan {
  return planStaleRecoveriesOp(this.db, nowMs, staleAfterMs, {
   liveStaleAfterMs,
   activeConversationIds: new Set(this.handles.keys()),
  });
 }
 async reconcileStaleRecoveries(
  nowMs = this.clock(),
  staleAfterMs = 60_000,
  options?: { liveStaleAfterMs?: number; maxAutoRequeueAttempts?: number },
 ): Promise<StaleRecoveryExecutionResult> {
  return executeStaleRecoveriesOp({
   db: this.db,
   nowMs,
   staleAfterMs,
   liveStaleAfterMs: options?.liveStaleAfterMs,
   maxAutoRequeueAttempts: options?.maxAutoRequeueAttempts,
   handles: this.handles,
  });
 }
 private async reconcileOutcomeReturnPaths(): Promise<void> {
  if (this.stopping || !this.config.proactiveStateDir) return;
  if (!this.proactiveStore) {
   this.proactiveStore = new ProactiveStore(this.config.proactiveStateDir, { db: this.db });
  }
  if (!this.outcomeReturnPath) {
   this.outcomeReturnPath = new OutcomeReturnPath(this.proactiveStore);
  }
  await reconcileOutcomeReturnPathsOp({
   db: this.db,
   proactiveStateDir: this.config.proactiveStateDir,
   store: this.proactiveStore,
   returnPath: this.outcomeReturnPath,
   channels: this.config.channels,
   webBaseUrl: this.config.webBaseUrl,
   ownerDmAddress: this.config.ownerDmAddress,
   nowMs: this.clock(),
  });
 }
 private async consumeAnswers(): Promise<void> {
  await consumeAnswersOp(this.db, this.handles, this.token);
 }
 private projectGateTargets(): void {
  projectGateTargetsOp(this.db);
 }
 private projectCards(): void {
  projectCardsOp(this.db);
 }
 async flush(): Promise<void> {
  if (this.sending || this.stopping) return;
  this.sending = true;
  try {
   await flushDeliveriesOp(this.db, this.config.channels, () => this.stopping);
  } finally {
   this.sending = false;
  }
 }
}

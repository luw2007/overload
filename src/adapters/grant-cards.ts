import type { Database } from "bun:sqlite";
import { canonicalWriteTarget } from "../extension/overload";
import { createWork, getAttention, getWork, supersedeAttentionById, upsertAttention } from "../control/store";
import type { AttentionItem } from "../control/types";
import { getTarget, writeHumanAnswer } from "../decision-bot/mailbox";
import {
  activateGrant, cancelPendingGrant, createGrant, getGrant, listGrants, reconcileGrants,
  resourceScope, revokeGrant, type GrantScope, type SessionGrant,
} from "../decision-bot/permission-grants";
import type { Conversation } from "./store";
import type { SessionReference } from "./types";

/** Two-phase Full access: the request card lives this long before an unconfirmed grant is dropped. */
export const FULL_ACCESS_CONFIRM_MS = 10 * 60_000;
export const GRANT_ITEM_PREFIX = "grant:";
export const GRANT_ANSWERS: Record<string, true> = { confirm_full_access: true, cancel_full_access: true, revoke: true };

const scopeText = (scope: GrantScope): string => !scope ? "" : scope.tool === "fs_write" ? `目录 ${scope.root}（含子目录）` : `命令 ${scope.command}（cwd ${scope.cwd}）`;
const beijing = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ") + " (UTC+8)";

/** Conversation + runtime binding this process owns right now; anything else cannot mint or activate a grant. */
function ownedSession(db: Database, token: string, conversation: Conversation, now: number): SessionReference {
  if (!conversation.session_reference) throw new Error("runtime_not_owned");
  const reference = JSON.parse(conversation.session_reference) as SessionReference;
  const lease = db.query("SELECT owner_token FROM runtime_ownership WHERE session_id=? AND expires_at>?").get(reference.sessionId, now) as { owner_token: string } | null;
  if (lease?.owner_token !== token) throw new Error("runtime_not_owned");
  return reference;
}

function ensureWork(db: Database, conversation: Conversation, reference: SessionReference, title: string) {
  const existing = conversation.work_id ? getWork(db, conversation.work_id) : null;
  if (existing) return existing;
  const work = createWork(db, {
    title: title.slice(0, 120), source: "channel", source_id: conversation.id,
    contract: {
      objective: title, acceptance: [{ id: "effect", kind: "artifact", description: "Observe the real gated tool result" }], non_goals: [],
      scope: { cwd: reference.cwd, human_only_effects: ["gated_tool"] }, budget: {}, stop_conditions: [], decision_owner: conversation.owner_id,
    },
  });
  db.run("UPDATE conversations SET work_id=? WHERE id=?", [work.work_id, conversation.id]);
  return work;
}

function grantCardText(grant: SessionGrant): { conclusion: string; impact: string } {
  const until = `有效期至 ${beijing(grant.expiresAt)}`;
  if (grant.kind === "full_access") {
    return {
      conclusion: grant.state === "pending" ? "确认开启 Full access？" : "Full access 已开启",
      impact: `本会话内所有 bash/write/edit 审批将被跳过，包括被配置拦截的 bash 与写入根外路径；不改变 OS/沙箱权限。会话结束、新会话、服务重启、撤销或${until}后失效，每次放行都会留下审计记录。`,
    };
  }
  return {
    conclusion: "Always 已开启",
    impact: `仅放行规则「${grant.rule}」下的 ${scopeText(grant.scope)}；其他规则与范围仍需审批。会话结束、新会话、服务重启、撤销或${until}后失效，每次放行都会留下审计记录。`,
  };
}

function upsertGrantCard(db: Database, grant: SessionGrant, conversation: Conversation, workId: string, contractRevision: number, now: number): void {
  const itemId = grant.itemId!;
  const text = grantCardText(grant);
  const existing = getAttention(db, itemId);
  upsertAttention(db, {
    item_id: itemId, ...(existing ? { expected_revision: existing.revision } : {}),
    work_id: workId, state: "open", effect_state: "not_started", urgency: "now",
    conclusion: text.conclusion, trigger: grant.kind === "full_access" ? "Owner requested Full access" : "Owner chose Always on an approval gate",
    impact: text.impact, recommendation: null,
    options: grant.state === "pending" ? ["confirm_full_access", "cancel_full_access"] : ["revoke"],
    owner: conversation.owner_id, expires_at: grant.expiresAt, source_link: null, approval_id: null, consumer_owner: null,
    contract_revision: contractRevision, decision_mode: "human_only",
    evidence: { grant_id: grant.grantId, grant_kind: grant.kind, grant_state: grant.state, session_id: grant.sessionId },
  }, now);
  db.run("INSERT OR IGNORE INTO channel_card_bindings(item_id,conversation_id) VALUES(?,?)", [itemId, conversation.id]);
}

type GateTarget = { sessionId: string; scope: GrantScope; rule: string; ruleClass: string };
function gateTarget(db: Database, item: AttentionItem): GateTarget {
  const target = item.approval_id ? getTarget(db, "extension", item.approval_id) : null;
  if (!target || target.state !== "active" || target.scope.gate !== "action" || target.targetVersion !== item.evidence.target_version) throw new Error("stale_decision");
  const evidence = target.evidence as { tool?: string; path?: string; command?: string; cwd?: string; session_id?: string; canonical_target?: string };
  if (typeof evidence.session_id !== "string" || typeof evidence.tool !== "string" || typeof target.scope.rule !== "string" || typeof target.scope.cwd !== "string") throw new Error("stale_decision");
  const ruleClass = String(target.scope.rule_class ?? "require");
  // Evidence is re-derived here, never taken from the button payload; unresolvable resources cannot be granted.
  const scope = resourceScope({ tool: evidence.tool, path: evidence.path, command: evidence.command, cwd: target.scope.cwd });
  // The resource the owner is shown must be the one the runtime resolved when it asked; a path re-pointed since is stale.
  if (scope?.tool === "fs_write" && (typeof evidence.canonical_target !== "string" || !evidence.path || canonicalWriteTarget(evidence.path, target.scope.cwd) !== evidence.canonical_target)) throw new Error("stale_decision");
  return { sessionId: evidence.session_id, scope, rule: target.scope.rule, ruleClass };
}

/** Always: grants the triggering rule + canonical resource for the rest of this session, then approves this call. */
export function grantAlways(db: Database, input: { item: AttentionItem; owner: string; conversation: Conversation; instanceId: string; token: string; now: number }): void {
  const { item, owner, conversation, now } = input;
  const reference = ownedSession(db, input.token, conversation, now);
  const gate = gateTarget(db, item);
  if (gate.sessionId !== reference.sessionId || gate.ruleClass === "block") throw new Error("grant_not_allowed");
  const work = getWork(db, item.work_id);
  if (!work) throw new Error("stale_decision");
  const grant = createGrant(db, {
    kind: "always", state: "active", sessionId: reference.sessionId, ownerId: owner, instanceId: input.instanceId, ownerToken: input.token,
    rule: gate.rule, scope: gate.scope, sourceApprovalId: item.approval_id, itemId: null, now,
  });
  // The card id is derived from the grant id so the two are bound without a lookup table.
  db.run("UPDATE session_permission_grants SET item_id=? WHERE grant_id=?", [`${GRANT_ITEM_PREFIX}${grant.grantId}`, grant.grantId]);
  upsertGrantCard(db, getGrant(db, grant.grantId)!, conversation, work.work_id, work.revision, now);
  const answer = writeHumanAnswer(db, "extension", item.approval_id!, "approve", owner, now, String(item.evidence.target_version));
  if (!answer.ok) throw new Error(answer.reason);
}

/** Phase one of Full access: a pending grant and a confirm card. The originating gate (if any) stays pending. */
export function requestFullAccess(db: Database, input: { item?: AttentionItem; owner: string; conversation: Conversation; instanceId: string; token: string; now: number }): SessionGrant {
  const { item, owner, conversation, now } = input;
  const reference = ownedSession(db, input.token, conversation, now);
  if (item && gateTarget(db, item).sessionId !== reference.sessionId) throw new Error("grant_not_allowed");
  if (listGrants(db, reference.sessionId, ["pending"]).some((pending) => pending.kind === "full_access")) throw new Error("grant_already_pending");
  const work = item ? getWork(db, item.work_id)! : ensureWork(db, conversation, reference, "Full access request");
  const grant = createGrant(db, {
    kind: "full_access", state: "pending", sessionId: reference.sessionId, ownerId: owner, instanceId: input.instanceId, ownerToken: input.token,
    rule: null, scope: null, sourceApprovalId: item?.approval_id ?? null, itemId: null, now, ttlMs: FULL_ACCESS_CONFIRM_MS,
  });
  db.run("UPDATE session_permission_grants SET item_id=? WHERE grant_id=?", [`${GRANT_ITEM_PREFIX}${grant.grantId}`, grant.grantId]);
  upsertGrantCard(db, getGrant(db, grant.grantId)!, conversation, work.work_id, work.revision, now);
  return grant;
}

/** Answers on a grant card: confirm / cancel the pending Full access, or revoke an active grant. */
export function answerGrantCard(db: Database, input: { item: AttentionItem; answer: string; owner: string; conversation: Conversation; token: string; now: number }): void {
  const { item, answer, owner, conversation, now } = input;
  const grantId = String(item.evidence.grant_id ?? "");
  const grant = getGrant(db, grantId);
  if (!grant || grant.itemId !== item.item_id || grant.ownerId !== owner) throw new Error("decision_owner_mismatch");
  const close = (reason: string) => supersedeAttentionById(db, item.item_id, item.revision, { reason, actor: owner, evidence: { tool_executed: false } }, now);
  if (answer === "revoke") {
    if (!revokeGrant(db, grantId, owner, "owner_revoked", now)) throw new Error("stale_decision");
    close("grant_revoked");
    return;
  }
  if (grant.state !== "pending") throw new Error("stale_decision");
  if (answer === "cancel_full_access") {
    // Cancelling never answers the originating gate: it stays pending for a normal approve/deny.
    if (!cancelPendingGrant(db, grantId, owner, now)) throw new Error("stale_decision");
    close("grant_cancelled");
    return;
  }
  if (answer !== "confirm_full_access") throw new Error("invalid_option");
  const reference = ownedSession(db, input.token, conversation, now);
  const source = grant.sourceApprovalId ? getTarget(db, "extension", grant.sourceApprovalId) : null;
  // A grant requested from a gate is only valid while that gate is still the runtime's live wait.
  if (grant.ownerToken !== input.token || grant.sessionId !== reference.sessionId || (grant.sourceApprovalId && source?.state !== "active")) {
    cancelPendingGrant(db, grantId, owner, now);
    close("grant_cancelled");
    return;
  }
  if (!activateGrant(db, grantId, owner, now)) throw new Error("stale_decision");
  const active = getGrant(db, grantId)!;
  const work = getWork(db, item.work_id)!;
  upsertGrantCard(db, active, conversation, work.work_id, work.revision, now);
  // Every action gate this session is parked on is released; later calls pass through checkPermission.
  const parked = db.query(`SELECT t.approval_id,t.target_version FROM approval_targets t JOIN approval_channel_bindings b
    ON b.consumer_owner=t.consumer_owner AND b.approval_id=t.approval_id AND b.target_version=t.target_version
    WHERE t.consumer_owner='extension' AND t.state='active' AND b.state='active' AND b.session_id=? AND json_extract(t.scope,'$.gate')='action'`)
    .all(reference.sessionId) as { approval_id: string; target_version: string }[];
  for (const gate of parked) writeHumanAnswer(db, "extension", gate.approval_id, "approve", owner, now, gate.target_version);
}

/** Retire cards of grants whose runtime binding is gone. Also the single place binding loss is detected. */
export function syncGrantCards(db: Database, now: number): void {
  reconcileGrants(db, now);
  const rows = db.query("SELECT grant_id,state,end_reason,item_id FROM session_permission_grants WHERE item_id IS NOT NULL AND state NOT IN ('active','pending')").all() as { grant_id: string; state: string; end_reason: string | null; item_id: string }[];
  for (const row of rows) {
    const item = getAttention(db, row.item_id);
    if (!item || item.state !== "open") continue;
    supersedeAttentionById(db, item.item_id, item.revision, { reason: `grant_${row.state}`, actor: "system", evidence: { tool_executed: false, grant_end_reason: row.end_reason } }, now);
  }
}

/** The owner's own /revoke: ends every grant of the conversation's session. */
export function revokeSessionGrants(db: Database, sessionId: string, owner: string, now: number): number {
  let count = 0;
  for (const grant of listGrants(db, sessionId, ["active", "pending"])) if (revokeGrant(db, grant.grantId, owner, "owner_revoked", now)) count++;
  syncGrantCards(db, now);
  return count;
}

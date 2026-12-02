import { Database } from "bun:sqlite";
import { controlPayloadHash } from "../control/outbox";
import { getAttention, getWork, projectAttentionEffect, supersedeAttentionById } from "../control/store";
import type { AttentionItem } from "../control/types";
import {
  canonical,
  digest,
  getTarget,
  registerTarget,
  writeHumanAnswer,
  type ApprovalTarget,
  type ConsumerOwner,
  type EffectObservation,
} from "./mailbox";

export function observeReceiptEffect(db: Database, observation: EffectObservation): boolean {
  return db.transaction(() => {
    type EffectReceiptRow = { receipt_id: string; attempt_id: string | null; tool_call_id: string | null; target_attempt: string | null; evidence: string };
    const receiptRow = db.query(`SELECT r.receipt_id,r.attempt_id,t.tool_call_id,t.attempt_id target_attempt,t.evidence
      FROM decision_receipts r JOIN approval_targets t
      ON t.consumer_owner=r.consumer_owner AND t.approval_id=r.approval_id
      WHERE r.receipt_id=? AND t.target_version=r.target_version`).get(observation.receiptId) as EffectReceiptRow | null;
    if (!receiptRow) return false;
    const expectedTool = receiptRow.tool_call_id ?? JSON.parse(receiptRow.evidence).toolCallId;
    if (expectedTool && expectedTool !== observation.toolCallId && !observation.toolCallId.startsWith(`${expectedTool}:`)) return false;
    const expectedAttempt = receiptRow.target_attempt ?? receiptRow.attempt_id;
    if (expectedAttempt && expectedAttempt !== observation.attemptId) return false;
    const evidence = canonical(observation.evidence);
    const prior = db.query("SELECT state,evidence,observed_at FROM receipt_effect_observations WHERE receipt_id=? AND tool_call_id=?")
      .get(observation.receiptId, observation.toolCallId) as { state: string; evidence: string; observed_at: number } | null;
    if (prior && (prior.state !== observation.state || prior.evidence !== evidence)) throw new Error("conflicting_effect_observation");
    if (!prior) {
      db.run("INSERT INTO receipt_effect_observations VALUES(?,?,?,?,?,?)", [
        observation.receiptId, observation.toolCallId, observation.attemptId ?? null,
        observation.state, evidence, observation.observedAt,
      ]);
      db.run("UPDATE decision_receipts SET applied_at=?,outcome=? WHERE receipt_id=? AND (applied_at IS NULL OR applied_at<=?)", [
        observation.observedAt, observation.state, observation.receiptId, observation.observedAt,
      ]);
    }
    return true;
  })();
}

function isRetirableGateTarget(target: ApprovalTarget): boolean {
  return (target.consumerOwner === "extension" && target.scope.gate === "action")
    || (target.consumerOwner === "proactive" && target.scope.gate === "outbox");
}

function expectedGateItemId(target: ApprovalTarget): string {
  return target.consumerOwner === "proactive" ? `proactive:${target.approvalId}` : target.approvalId;
}

function matchingActionGate(db: Database, target: ApprovalTarget, item: AttentionItem): boolean {
  const versionMatches =
    item.evidence.target_version === target.targetVersion
    || (typeof item.evidence.gate_epoch === "number" && item.evidence.gate_epoch === target.gateEpoch);
  if (!isRetirableGateTarget(target)
    || item.item_id !== expectedGateItemId(target) || item.approval_id !== target.approvalId
    || item.consumer_owner !== target.consumerOwner || !versionMatches
    || (target.workId && target.workId !== item.work_id)
    || (target.contractRevision !== undefined && target.contractRevision !== item.contract_revision)) return false;
  const work = getWork(db, item.work_id);
  return !!work && work.revision === item.contract_revision;
}

export function observeAndProjectReceiptEffect(db: Database, observation: EffectObservation): boolean {
  return db.transaction(() => {
    const denial = observation.evidence.gate_outcome === "denied";
    const decision = db.query("SELECT consumer_owner,approval_id,target_version,answer,actor FROM decision_receipts WHERE receipt_id=?")
      .get(observation.receiptId) as { consumer_owner: ConsumerOwner; approval_id: string; target_version: string; answer: string; actor: string } | null;
    const target = decision ? getTarget(db, decision.consumer_owner, decision.approval_id) : null;
    if (denial && (!decision || !target || decision.answer !== "deny" || target.state !== "consumed"
      || !isRetirableGateTarget(target)
      || decision.target_version !== target.targetVersion || observation.state !== "succeeded"
      || observation.evidence.tool_executed !== false || observation.evidence.reason !== "denied_by_owner"
      || observation.evidence.actor !== decision.actor
      || observation.toolCallId !== (target.toolCallId ?? target.evidence.toolCallId))) return false;
    if (!observeReceiptEffect(db, observation)) return false;
    const stored = db.query("SELECT observed_at FROM receipt_effect_observations WHERE receipt_id=? AND tool_call_id=?")
      .get(observation.receiptId, observation.toolCallId) as { observed_at: number };
    const accepted = { ...observation, observedAt: stored.observed_at };
    const linked = db.query(`SELECT a.item_id FROM decision_receipts r JOIN control_attention a
      ON a.approval_id=r.approval_id AND a.consumer_owner=r.consumer_owner WHERE r.receipt_id=?`).all(observation.receiptId) as { item_id: string }[];
    const sourceQuery = db.query(`SELECT event_id FROM control_outbox WHERE item_id=? AND entity_version<=?
      AND kind IN ('attention.created','attention.updated') ORDER BY entity_version DESC LIMIT 1`);
    for (const row of linked) {
      const item = getAttention(db, row.item_id);
      if (!item || item.state === "superseded") continue;
      if (denial && (!target || !matchingActionGate(db, target, item))) continue;
      const source = sourceQuery.get(item.item_id, item.revision) as { event_id: string } | null;
      if (!source) throw new Error(`effect source event missing: ${item.item_id}`);
      const projected = projectAttentionEffect(db, { work_id: item.work_id, item_id: item.item_id, item_revision: item.revision,
        approval_id: item.approval_id, receipt_id: observation.receiptId, outbox_event_id: source.event_id }, accepted, accepted.observedAt);
      if (denial) supersedeAttentionById(db, projected.item_id, projected.revision, {
        reason: "gate_denied", actor: decision!.actor,
        evidence: { gate_outcome: "denied", tool_executed: false, gate_closure: {
          receipt_id: observation.receiptId, tool_call_id: observation.toolCallId,
          target_version: target!.targetVersion, gate_epoch: target!.gateEpoch, observed_at: accepted.observedAt, evidence: accepted.evidence,
        } },
      }, accepted.observedAt);
    }
    return true;
  }).immediate();
}

export function reconcileOutstandingReceipts(db: Database, deadline: number, now = Date.now()): number {
  return db.run("UPDATE decision_receipts SET applied_at=?,outcome='unknown' WHERE applied_at IS NULL AND consumed_at<=?", [now, deadline]).changes;
}

export function reconcileEffectEvents(mailbox: Database, ledgerPath: string, now = Date.now()): void {
  const ledger = new Database(ledgerPath, { readonly: true });
  try {
    const cursor = (mailbox.query("SELECT ingest_seq FROM effect_reconcile_cursor WHERE id=1").get() as { ingest_seq: number } | null)?.ingest_seq ?? 0;
    const tables = new Set((ledger.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(row => row.name));
    const reduced = tables.has("reducer_cursor") && tables.has("applied_control_events")
      ? (ledger.query("SELECT journal_seq FROM reducer_cursor WHERE id=1").get() as { journal_seq: number } | null)?.journal_seq ?? 0
      : 0;
    const rows = reduced > cursor
      ? ledger.query("SELECT ingest_seq,detail,at FROM journal_all WHERE kind='control_event' AND ingest_seq>? AND ingest_seq<=? ORDER BY ingest_seq").all(cursor, reduced) as Array<{ ingest_seq: number; detail: string; at: number }>
      : [];
    const applied = rows.length ? ledger.query("SELECT payload_hash FROM applied_control_events WHERE event_id=?") : null;
    mailbox.transaction(() => {
      for (const row of rows) {
        let envelope: any;
        try { envelope = JSON.parse(row.detail); } catch { continue; }
        if (envelope?.event_kind !== "effect_observed") continue;
        const d = envelope.payload;
        if (typeof envelope.event_id !== "string" || typeof envelope.payload_hash !== "string" || !d || typeof d !== "object" || Array.isArray(d)) continue;
        const confirmed = applied!.get(envelope.event_id) as { payload_hash: string } | null;
        if (!confirmed || confirmed.payload_hash !== envelope.payload_hash || controlPayloadHash(d) !== envelope.payload_hash) continue;
        if (typeof d.receipt_id !== "string" || typeof d.toolCallId !== "string" || !["succeeded", "failed", "unknown"].includes(d.effect_state) || !d.evidence || typeof d.evidence !== "object") continue;
        try {
          observeAndProjectReceiptEffect(mailbox, { receiptId: d.receipt_id, toolCallId: d.toolCallId, attemptId: typeof d.attempt_id === "string" ? d.attempt_id : undefined, state: d.effect_state, evidence: d.evidence, observedAt: Number.isSafeInteger(row.at) ? row.at : now });
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "conflicting_effect_observation") throw error;
        }
      }
      const high = Math.max(cursor, reduced);
      mailbox.run("INSERT INTO effect_reconcile_cursor(id,ingest_seq) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET ingest_seq=excluded.ingest_seq", [high]);
      mailbox.run("UPDATE decision_receipts SET applied_at=?,outcome='unknown' WHERE applied_at IS NULL AND EXISTS(SELECT 1 FROM approval_targets t WHERE t.consumer_owner=decision_receipts.consumer_owner AND t.approval_id=decision_receipts.approval_id AND t.expires_at<=?)", [now, now]);
    })();
  } finally { ledger.close(); }
}

export function markReceipt(db: Database, id: string, outcome: string, now = Date.now()): void {
  if (outcome === "applied") outcome = "unknown";
  if (!["succeeded", "failed", "unknown"].includes(outcome)) throw new Error("invalid receipt outcome");
  db.run("UPDATE decision_receipts SET applied_at=COALESCE(applied_at,?),outcome=? WHERE receipt_id=?", [now, outcome, id]);
}

export function closeTarget(db: Database, owner: ConsumerOwner, id: string, outcome: string): void {
  db.run("UPDATE approval_targets SET state=CASE WHEN state='consumed' THEN state ELSE 'closed' END,outcome=? WHERE consumer_owner=? AND approval_id=?", [outcome, owner, id]);
}

export function expireActiveTargets(db: Database, now: number): number {
  return db.run("UPDATE approval_targets SET state='closed',outcome='expired' WHERE state='active' AND expires_at<=?", [now]).changes;
}

export function reconcileExtensionGateClosures(db: Database, now = Date.now()): number {
  return db.transaction(() => {
    expireActiveTargets(db, now);
    const rows = db.query(`SELECT consumer_owner,approval_id,outcome FROM approval_targets
      WHERE consumer_owner IN ('extension','proactive') AND state='closed' AND outcome IN ('expired','cancelled')`)
      .all() as { consumer_owner: "extension" | "proactive"; approval_id: string; outcome: "expired" | "cancelled" }[];
    let count = 0;
    for (const row of rows) {
      const target = getTarget(db, row.consumer_owner, row.approval_id)!;
      const item = getAttention(db, expectedGateItemId(target));
      if (!item || item.state !== "open" || item.effect_state !== "not_started"
        || !matchingActionGate(db, target, item)
        || (row.outcome === "expired" && target.expiresAt > now)
        || db.query("SELECT 1 FROM decision_receipts WHERE consumer_owner=? AND approval_id=? AND target_version=?")
          .get(row.consumer_owner, target.approvalId, target.targetVersion)) continue;
      supersedeAttentionById(db, item.item_id, item.revision, {
        reason: `gate_${row.outcome}`, actor: "extension_gate_reconciler",
        evidence: { gate_outcome: row.outcome, tool_executed: false, gate_closure: {
          target_version: target.targetVersion, gate_epoch: target.gateEpoch, expires_at: target.expiresAt, closed_at: now,
        } },
      }, now);
      count++;
    }
    return count;
  }).immediate();
}

export function setBotDisabled(db: Database, disabled: boolean, reason: string, now = Date.now()): void {
  db.transaction(() => {
    db.run("INSERT INTO bot_control(id,disabled,changed_at,reason) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET disabled=excluded.disabled,changed_at=excluded.changed_at,reason=excluded.reason", [disabled ? 1 : 0, now, reason]);
    if (disabled) db.run("UPDATE bot_proposals SET invalidated_at=? WHERE invalidated_at IS NULL", now);
  })();
}

export function botDisabled(db: Database): boolean {
  return !!(db.query("SELECT disabled FROM bot_control WHERE id=1").get() as any)?.disabled;
}

export type ResumeGrantScope = {
  stable_id: string; runtime: "pi" | "omp"; session: string; cwd: string; file: string; last_entry_id: string | null; byte_len: number;
  attention_revision: number; expires_at: number; item_id: string; execution_owner: string; condition: unknown;
};
export type CheckpointPin = Pick<ResumeGrantScope, "stable_id" | "runtime" | "session" | "cwd" | "file" | "last_entry_id" | "byte_len">;
export const RESUME_GRANT_EFFECT = "resume_checkpoint";
export const RESUME_GRANT_ANSWER = "approve";
export const RESUME_GRANT_TOOL = "resume_checkpoint";

export function checkpointReference(pin: CheckpointPin): string {
  const { stable_id, runtime, session, cwd, file, last_entry_id, byte_len } = pin;
  return `checkpoint:${digest({ stable_id, runtime, session, cwd, file, last_entry_id, byte_len })}`;
}

export function resumeGrantScope(target: ApprovalTarget): ResumeGrantScope | null {
  const scope = (target.scope as { resume_grant?: unknown } | null)?.resume_grant;
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return null;
  const fields = scope as Record<string, unknown>;
  const text = (key: string) => typeof fields[key] === "string" && fields[key] !== "";
  const integer = (key: string) => Number.isSafeInteger(fields[key]) && (fields[key] as number) >= 0;
  if (!["stable_id", "session", "cwd", "file", "item_id", "execution_owner"].every(text)) return null;
  if (fields.runtime !== "pi" && fields.runtime !== "omp") return null;
  if (fields.last_entry_id !== null && !text("last_entry_id")) return null;
  if (!["byte_len", "attention_revision", "expires_at"].every(integer) || fields.condition === undefined) return null;
  return fields as ResumeGrantScope;
}

export function grantApproval(db: Database, owner: ConsumerOwner, id: string): { answer: string; actor: string } | null {
  return db.query(`SELECT a.answer,a.actor FROM answers a LEFT JOIN answer_metadata m ON m.approval_id=a.approval_id
    JOIN approval_targets t ON t.approval_id=a.approval_id AND t.consumer_owner=?
    WHERE a.approval_id=? AND (m.consumer_owner=? OR m.consumer_owner IS NULL)
    AND (m.target_version IS NULL OR m.target_version=t.target_version OR (m.gate_epoch IS NOT NULL AND m.gate_epoch=t.gate_epoch)) LIMIT 1`).get(owner, id, owner) as { answer: string; actor: string } | null;
}

export function registerResumeGrant(db: Database, input: {
  consumerOwner: ConsumerOwner; approvalId: string; workId: string; contractRevision: number; attemptId: string;
  question: string; scope: ResumeGrantScope; actor: string; now: number;
}): ApprovalTarget {
  return db.transaction(() => {
    const prior = getTarget(db, input.consumerOwner, input.approvalId);
    if (prior && (prior.effect !== RESUME_GRANT_EFFECT || prior.state === "consumed")) {
      throw new Error(`approval ${input.approvalId} is not an open resume grant slot`);
    }
    const target = registerTarget(db, {
      consumerOwner: input.consumerOwner, approvalId: input.approvalId, stableId: input.scope.stable_id, question: input.question,
      options: [RESUME_GRANT_ANSWER], effect: RESUME_GRANT_EFFECT, scope: { resume_grant: input.scope },
      evidence: { checkpoint_reference: checkpointReference(input.scope) }, expiresAt: input.scope.expires_at,
      workId: input.workId, contractRevision: input.contractRevision, toolCallId: RESUME_GRANT_TOOL, attemptId: input.attemptId,
    });
    const answered = writeHumanAnswer(db, input.consumerOwner, input.approvalId, RESUME_GRANT_ANSWER, input.actor, input.now);
    if (!answered.ok) throw new Error(`resume grant approval not recorded: ${answered.reason}`);
    return target;
  }).immediate();
}

/**
 * Write-ahead dispatch attempts ledger with frozen payload hashing and inherited `unknown` lock.
 * Distilled from Persona's `sent_messages` + `inbox_suggestion_attempt` invariants into a single
 * minimal SQLite table (`dispatch_attempts`, Control DB v13):
 *   1. Persist `applying` BEFORE any external side effect.
 *   2. Timeout/crash/uncertain failure transitions to `unknown` (NEVER auto-resend).
 *   3. Any subsequent proposal targeting the same `(canonical_target, frozen_payload_hash)` — even
 *      under a new `idempotency_key` or new `attention_item_id` — inherits the `unknown` lock.
 *   4. Only an explicit read-only check (`seen` -> confirmed, `known_unseen` -> none) unlocks it.
 */
import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { tableExists } from "../shared/sqlite-helpers";

export type DispatchEffectState = "applying" | "confirmed" | "none" | "unknown";

export interface DispatchAttemptRecord {
  readonly attemptId: string;
  readonly attentionItemId: string | null;
  readonly idempotencyKey: string;
  readonly canonicalTarget: string;
  readonly frozenPayloadJson: string;
  readonly frozenPayloadHash: string;
  readonly effectState: DispatchEffectState;
  readonly inheritedUnknownFromId: string | null;
  readonly externalMsgId: string | null;
  readonly errorDetail: string | null;
  readonly startedAt: number;
  readonly settledAt: number | null;
  readonly resolvedByCheckAt: number | null;
}

export type ReserveDispatchResult =
  | { readonly ok: true; readonly reused: boolean; readonly attempt: DispatchAttemptRecord }
  | {
      readonly ok: false;
      readonly reason: "unknown_locked" | "inherited_unknown_locked" | "in_flight";
      readonly lockedAttempt: DispatchAttemptRecord;
      readonly attempt?: DispatchAttemptRecord;
    };

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(rec[k])}`).join(",")}}`;
}

export function canonicalPayloadHash(payload: unknown): { readonly json: string; readonly hash: string } {
  const json = canonicalize(payload ?? {});
  const hash = createHash("sha256").update(json).digest("hex");
  return { json, hash };
}

function rowToAttempt(row: Record<string, unknown>): DispatchAttemptRecord {
  return {
    attemptId: String(row.attempt_id),
    attentionItemId: row.attention_item_id ? String(row.attention_item_id) : null,
    idempotencyKey: String(row.idempotency_key),
    canonicalTarget: String(row.canonical_target),
    frozenPayloadJson: String(row.frozen_payload_json),
    frozenPayloadHash: String(row.frozen_payload_hash),
    effectState: String(row.effect_state) as DispatchEffectState,
    inheritedUnknownFromId: row.inherited_unknown_from_id ? String(row.inherited_unknown_from_id) : null,
    externalMsgId: row.external_msg_id ? String(row.external_msg_id) : null,
    errorDetail: row.error_detail ? String(row.error_detail) : null,
    startedAt: Number(row.started_at),
    settledAt: row.settled_at !== null && row.settled_at !== undefined ? Number(row.settled_at) : null,
    resolvedByCheckAt:
      row.resolved_by_check_at !== null && row.resolved_by_check_at !== undefined
        ? Number(row.resolved_by_check_at)
        : null,
  };
}

export function findActiveUnknownLock(
  db: Database,
  canonicalTarget: string,
  frozenPayloadHash: string,
): DispatchAttemptRecord | null {
  if (!tableExists(db, "dispatch_attempts")) return null;
  const row = db.query<Record<string, unknown>, [string, string]>(
    `SELECT * FROM dispatch_attempts
     WHERE canonical_target = ? AND frozen_payload_hash = ? AND effect_state IN ('unknown', 'applying')
     ORDER BY started_at ASC LIMIT 1`,
  ).get(canonicalTarget, frozenPayloadHash);
  return row ? rowToAttempt(row) : null;
}

export function listDispatchAttemptsForAttention(
  db: Database,
  attentionItemId: string,
): DispatchAttemptRecord[] {
  if (!tableExists(db, "dispatch_attempts")) return [];
  const rows = db.query<Record<string, unknown>, [string]>(
    "SELECT * FROM dispatch_attempts WHERE attention_item_id = ? ORDER BY started_at DESC LIMIT 20",
  ).all(attentionItemId);
  return rows.map(rowToAttempt);
}

/**
 * Atomically creates a write-ahead dispatch reservation (`applying`) before any side effect,
 * or fails closed if an existing `unknown`/`applying` attempt locks the same key or `(target, payload_hash)`.
 */
export function reserveDispatchAttempt(
  db: Database,
  input: {
    readonly attentionItemId?: string | null;
    readonly idempotencyKey: string;
    readonly canonicalTarget: string;
    readonly payload: unknown;
    readonly nowMs?: number;
  },
): ReserveDispatchResult {
  const now = input.nowMs ?? Date.now();
  const { json, hash } = canonicalPayloadHash(input.payload);
  const key = input.idempotencyKey.trim();
  const target = input.canonicalTarget.trim();

  const tx = db.transaction((): ReserveDispatchResult => {
    const byKey = db.query<Record<string, unknown>, [string]>(
      "SELECT * FROM dispatch_attempts WHERE idempotency_key = ?",
    ).get(key);
    if (byKey) {
      const existing = rowToAttempt(byKey);
      if (existing.effectState === "confirmed") {
        return { ok: true, reused: true, attempt: existing };
      }
      if (existing.effectState === "unknown") {
        return { ok: false, reason: "unknown_locked", lockedAttempt: existing };
      }
      if (existing.effectState === "applying") {
        return { ok: false, reason: "in_flight", lockedAttempt: existing };
      }
      // `none` (proven zero side effect): allow safe retry with frozen payload after checking peer locks
      const peerLock = findActiveUnknownLock(db, target, existing.frozenPayloadHash);
      if (peerLock) {
        return { ok: false, reason: "inherited_unknown_locked", lockedAttempt: peerLock };
      }
      db.query(
        "UPDATE dispatch_attempts SET effect_state='applying', error_detail=NULL, started_at=?, settled_at=NULL WHERE attempt_id=?",
      ).run(now, existing.attemptId);
      const refreshed = db.query<Record<string, unknown>, [string]>(
        "SELECT * FROM dispatch_attempts WHERE attempt_id = ?",
      ).get(existing.attemptId)!;
      return { ok: true, reused: false, attempt: rowToAttempt(refreshed) };
    }

    // Cross-proposal uncertainty inheritance (prevents new UUID / re-issued card double-send)
    const activeLock = findActiveUnknownLock(db, target, hash);
    if (activeLock) {
      const attemptId = `da_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const rootLockId = activeLock.inheritedUnknownFromId ?? activeLock.attemptId;
      db.query(
        `INSERT INTO dispatch_attempts(
           attempt_id, attention_item_id, idempotency_key, canonical_target,
           frozen_payload_json, frozen_payload_hash, effect_state, inherited_unknown_from_id,
           error_detail, started_at, settled_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?, ?)`,
      ).run(
        attemptId,
        input.attentionItemId ?? null,
        key,
        target,
        json,
        hash,
        rootLockId,
        `inherited_unknown_from:${rootLockId}`,
        now,
        now,
      );
      const inserted = db.query<Record<string, unknown>, [string]>(
        "SELECT * FROM dispatch_attempts WHERE attempt_id = ?",
      ).get(attemptId)!;
      return {
        ok: false,
        reason: "inherited_unknown_locked",
        lockedAttempt: activeLock,
        attempt: rowToAttempt(inserted),
      };
    }

    const attemptId = `da_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    db.query(
      `INSERT INTO dispatch_attempts(
         attempt_id, attention_item_id, idempotency_key, canonical_target,
         frozen_payload_json, frozen_payload_hash, effect_state, started_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'applying', ?)`,
    ).run(attemptId, input.attentionItemId ?? null, key, target, json, hash, now);
    const created = db.query<Record<string, unknown>, [string]>(
      "SELECT * FROM dispatch_attempts WHERE attempt_id = ?",
    ).get(attemptId)!;
    return { ok: true, reused: false, attempt: rowToAttempt(created) };
  });

  return tx.immediate();
}

export function settleDispatchAttempt(
  db: Database,
  attemptId: string,
  outcome:
    | { readonly state: "confirmed"; readonly externalMsgId?: string | null; readonly nowMs?: number }
    | { readonly state: "none"; readonly errorDetail?: string | null; readonly nowMs?: number }
    | { readonly state: "unknown"; readonly errorDetail?: string | null; readonly nowMs?: number },
): DispatchAttemptRecord | null {
  const now = outcome.nowMs ?? Date.now();
  const externalMsgId = outcome.state === "confirmed" ? (outcome.externalMsgId ?? null) : null;
  const errorDetail = outcome.state === "confirmed" ? null : (outcome.errorDetail ?? null);
  db.query(
    `UPDATE dispatch_attempts
     SET effect_state = ?, external_msg_id = COALESCE(?, external_msg_id), error_detail = ?, settled_at = ?
     WHERE attempt_id = ?`,
  ).run(outcome.state, externalMsgId, errorDetail, now, attemptId);
  const row = db.query<Record<string, unknown>, [string]>(
    "SELECT * FROM dispatch_attempts WHERE attempt_id = ?",
  ).get(attemptId);
  return row ? rowToAttempt(row) : null;
}

/**
 * Reconciles an `unknown` attempt (and all attempts that inherited its lock) after a read-only
 * check against the external target (`seen` -> confirmed, `known_unseen` -> none).
 */
export function reconcileUnknownAttempt(
  db: Database,
  attemptId: string,
  verdict: "seen" | "known_unseen" | "still_unknown",
  options: { readonly externalMsgId?: string | null; readonly nowMs?: number } = {},
): DispatchAttemptRecord | null {
  const now = options.nowMs ?? Date.now();
  const tx = db.transaction((): DispatchAttemptRecord | null => {
    const raw = db.query<Record<string, unknown>, [string]>(
      "SELECT * FROM dispatch_attempts WHERE attempt_id = ?",
    ).get(attemptId);
    if (!raw) return null;
    const target = rowToAttempt(raw);
    if (verdict === "still_unknown") return target;

    const rootId = target.inheritedUnknownFromId ?? target.attemptId;
    const nextState: DispatchEffectState = verdict === "seen" ? "confirmed" : "none";
    const externalMsgId = verdict === "seen" ? (options.externalMsgId ?? target.externalMsgId ?? null) : null;
    db.query(
      `UPDATE dispatch_attempts
       SET effect_state = ?,
           external_msg_id = COALESCE(?, external_msg_id),
           error_detail = CASE WHEN ? = 'confirmed' THEN NULL ELSE 'reconciled_known_unseen' END,
           settled_at = ?,
           resolved_by_check_at = ?
       WHERE (attempt_id = ? OR inherited_unknown_from_id = ?) AND effect_state = 'unknown'`,
    ).run(nextState, externalMsgId, nextState, now, now, rootId, rootId);

    const updated = db.query<Record<string, unknown>, [string]>(
      "SELECT * FROM dispatch_attempts WHERE attempt_id = ?",
    ).get(attemptId);
    return updated ? rowToAttempt(updated) : null;
  });
  return tx.immediate();
}

/** Startup/recovery guard: marks orphaned in-flight `applying` rows older than `beforeMs` as `unknown`. */
export function recoverStaleApplyingAttempts(db: Database, beforeMs: number, nowMs = Date.now()): number {
  if (!tableExists(db, "dispatch_attempts")) return 0;
  const res = db.query(
    `UPDATE dispatch_attempts
     SET effect_state = 'unknown',
         error_detail = COALESCE(error_detail, 'process_interrupted_in_flight'),
         settled_at = ?
     WHERE effect_state = 'applying' AND started_at < ?`,
  ).run(nowMs, beforeMs);
  return res.changes;
}

import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { canonicalJson, controlPayloadHash, enqueueControlEvent } from "./outbox";
import { ControlError, ensureControlSchema } from "./schema";
import { attentionFrom, emitAttention, emitWork, parseObject, persistAttention, staleAttentionError } from "./store-helpers";
import { getWork } from "./work-store";
import { deriveAttentionMaterialInputs, getAttention, projectAttentionMaterialLocked } from "./attention-material";
import {
  assertCreatableAt,
  assertDecisionOwner,
  assertWaitTargetLocked,
  boundedText,
  exactId,
  normalizeCreateWaitInput,
  normalizeWaitDisposition,
  plainFields,
  safeInteger,
  STALE_WAIT,
  validateBaselineSnapshot,
  WAIT_BACKOFF_CAP_MS,
  WAIT_ERROR_CLASS,
  WAIT_ERROR_DETAIL_MAX,
  WAIT_JITTER_MS,
  WAIT_LIST_DEFAULT_LIMIT,
  WAIT_LIST_MAX_LIMIT,
  WAIT_POLL_INTERVAL_MS,
  WAIT_STATES,
  waitConflict,
  waitFrom,
} from "./wait-validation";
import type {
  AttentionItem,
  ConditionWait,
  CreateWaitInput,
  RecoveryDispatchResult,
  WaitBaselineSnapshot,
  WaitDispositionInput,
  WaitDispositionState,
  WaitErrorKind,
  WaitObservation,
  WaitState,
} from "./types";

export function createConditionWait(
  db: Database,
  input: CreateWaitInput,
  context: { actor: string; baseline: WaitBaselineSnapshot; now?: number },
): ConditionWait {
  ensureControlSchema(db);
  const normalized = normalizeCreateWaitInput(input);
  const actor = exactId(context?.actor, "actor");
  const snapshot = validateBaselineSnapshot(normalized.condition, context.baseline);
  // created_at is taken after the baseline sample; a regressed clock rejects instead of rewriting the sample time.
  const now = context.now === undefined ? Date.now() : safeInteger(context.now, "now", 0);
  if (snapshot.established_at > now) throw new ControlError("invalid", "baseline sample is later than wait creation (clock regression)");
  assertCreatableAt(normalized, now);
  return db.transaction(() => {
    const work = assertWaitTargetLocked(db, normalized, actor);
    const waitId = randomUUID();
    const grant = normalized.disposition.kind === "authorized_resume" ? normalized.disposition.authorization : null;
    // DDL requires next_check_at < deadline_at: the first check is the earlier of one interval or the last pre-deadline instant.
    const nextCheckAt = Math.min(now + WAIT_POLL_INTERVAL_MS, normalized.deadline_at - 1);
    db.query(`INSERT INTO control_waits(wait_id,work_id,item_id,condition_kind,condition_json,source_identity,source_identity_hash,
      baseline_json,baseline_established_at,baseline_generation,source_generation,observed_json,observed_fingerprint,observed_generation,
      unchanged_count,last_observed_at,last_confirmed_at,state,deadline_at,next_check_at,transient_failures,transient_budget,version,
      actor,decision_owner,disposition,authorization_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,0,?,?,'watching',?,?,0,?,1,?,?,?,?,?,?)`).run(
      waitId, work.work_id, normalized.item_id, normalized.condition.kind, canonicalJson(normalized.condition),
      canonicalJson(normalized.condition.source), controlPayloadHash(normalized.condition.source),
      canonicalJson(snapshot.baseline), snapshot.established_at, snapshot.baseline_generation, snapshot.baseline_generation,
      canonicalJson(snapshot.baseline), snapshot.fingerprint, snapshot.established_at, snapshot.established_at,
      normalized.deadline_at, nextCheckAt, normalized.transient_budget, actor, work.contract!.decision_owner,
      normalized.disposition.kind, grant ? canonicalJson(grant) : null, now, now,
    );
    const wait = waitFrom(db.query("SELECT * FROM control_waits WHERE wait_id=?").get(waitId) as Record<string, unknown>);
    enqueueControlEvent(db, { entity_id: wait.wait_id, entity_version: wait.version, kind: "wait.created", work_id: wait.work_id, item_id: wait.item_id, payload: { wait } }, now);
    return wait;
  }).immediate() as ConditionWait;
}

export function loadWait(db: Database, waitId: string, now: number): ConditionWait {
  const row = db.query("SELECT * FROM control_waits WHERE wait_id=?").get(waitId) as Record<string, unknown> | null;
  if (!row) throw new ControlError("not_found", "wait not found");
  const wait = waitFrom(row);
  if (now < wait.created_at) throw new ControlError("invalid", "mutation time precedes wait creation");
  return wait;
}

/** CAS-writes the next version and publishes it in the same transaction; one version may carry several event kinds. */
export function writeWait(db: Database, before: ConditionWait, after: ConditionWait, ...kinds: string[]): ConditionWait {
  const changed = db.query(`UPDATE control_waits SET source_generation=?,observed_json=?,observed_fingerprint=?,observed_generation=?,
    unchanged_count=?,last_observed_at=?,last_confirmed_at=?,state=?,state_reason=?,ready_at=?,ready_observation_fingerprint=?,
    next_check_at=?,transient_failures=?,last_error_kind=?,last_error_detail=?,retry_after_at=?,version=?,disposition_state=?,
    disposition_claim_id=?,dispatch_id=?,disposition_detail=?,disposition_at=?,effect_observed_at=?,updated_at=?
    WHERE wait_id=? AND version=?`).run(
    after.source_generation, after.observed ? canonicalJson(after.observed) : null, after.observed_fingerprint, after.observed_generation,
    after.unchanged_count, after.last_observed_at, after.last_confirmed_at, after.state, after.state_reason, after.ready_at,
    after.ready_observation_fingerprint, after.next_check_at, after.transient_failures, after.last_error_kind, after.last_error_detail,
    after.retry_after_at, before.version + 1, after.disposition_state, after.disposition_claim_id, after.dispatch_id,
    after.disposition_detail ? canonicalJson(after.disposition_detail) : null, after.disposition_at, after.effect_observed_at,
    after.updated_at, before.wait_id, before.version,
  );
  if (!changed.changes) throw new ControlError("conflict", STALE_WAIT);
  const wait = waitFrom(db.query("SELECT * FROM control_waits WHERE wait_id=?").get(before.wait_id) as Record<string, unknown>);
  for (const kind of kinds) {
    enqueueControlEvent(db, { entity_id: wait.wait_id, entity_version: wait.version, kind, work_id: wait.work_id, item_id: wait.item_id, payload: { wait } }, wait.updated_at);
  }
  return wait;
}

export function getConditionWait(db: Database, waitId: string): ConditionWait | null {
  ensureControlSchema(db);
  const row = db.query("SELECT * FROM control_waits WHERE wait_id=?").get(waitId) as Record<string, unknown> | null;
  return row ? waitFrom(row) : null;
}

export function listConditionWaits(
  db: Database,
  filter: { work_id?: string; item_id?: string; state?: WaitState; limit?: number } = {},
): ConditionWait[] {
  ensureControlSchema(db);
  const fields = plainFields(filter, ["work_id", "item_id", "state", "limit"], "wait filter");
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (fields.work_id !== undefined) { clauses.push("work_id=?"); params.push(exactId(fields.work_id, "work_id")); }
  if (fields.item_id !== undefined) { clauses.push("item_id=?"); params.push(exactId(fields.item_id, "item_id")); }
  if (fields.state !== undefined) {
    if (!WAIT_STATES.includes(fields.state as WaitState)) throw new ControlError("invalid", "invalid wait state filter");
    clauses.push("state=?"); params.push(fields.state as WaitState);
  }
  const limit = fields.limit === undefined ? WAIT_LIST_DEFAULT_LIMIT : Math.min(safeInteger(fields.limit, "limit", 1), WAIT_LIST_MAX_LIMIT);
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return (db.query(`SELECT * FROM control_waits ${where} ORDER BY updated_at DESC, wait_id DESC LIMIT ?`).all(...params, limit) as Record<string, unknown>[]).map(waitFrom);
}

export function listDueConditionWaits(db: Database, now: number, limit: number): ConditionWait[] {
  ensureControlSchema(db);
  safeInteger(now, "now", 0);
  const bounded = Math.min(safeInteger(limit, "limit", 1), WAIT_LIST_MAX_LIMIT);
  return (db.query("SELECT * FROM control_waits WHERE state='watching' AND next_check_at<=? ORDER BY next_check_at, wait_id LIMIT ?")
    .all(now, bounded) as Record<string, unknown>[]).map(waitFrom);
}

/** Oldest-first settled waits whose disposition was never recorded (e.g. a crash between the settle CAS and redecision). */
export function listPendingWaitDispositions(db: Database, limit: number): ConditionWait[] {
  ensureControlSchema(db);
  const bounded = Math.min(safeInteger(limit, "limit", 1), WAIT_LIST_MAX_LIMIT);
  return (db.query("SELECT * FROM control_waits WHERE disposition_state='pending' ORDER BY updated_at, wait_id LIMIT ?")
    .all(bounded) as Record<string, unknown>[]).map(waitFrom);
}

export function cancelConditionWait(
  db: Database,
  waitId: string,
  expectedVersion: number,
  context: { actor: string; reason: string; now?: number },
): ConditionWait {
  ensureControlSchema(db);
  exactId(waitId, "wait_id");
  safeInteger(expectedVersion, "expected version", 1);
  const actor = exactId(context?.actor, "actor");
  const reason = boundedText(context.reason, "reason");
  const now = context.now === undefined ? Date.now() : safeInteger(context.now, "now", 0);
  return db.transaction(() => {
    const before = loadWait(db, waitId, now);
    assertDecisionOwner(getWork(db, before.work_id)!, actor);
    if (before.state !== "watching") throw new ControlError("conflict", "wait is not cancellable", waitConflict("wait_not_cancellable", before));
    if (before.version !== expectedVersion) throw new ControlError("conflict", STALE_WAIT);
    return writeWait(db, before, { ...before, state: "cancelled", state_reason: reason, next_check_at: null, retry_after_at: null, updated_at: now }, "wait.cancelled");
  }).immediate() as ConditionWait;
}

export function validateWaitObservation(value: unknown): WaitObservation {
  const kind = (value as { kind?: unknown } | null)?.kind;
  if (kind === "error") {
    const observation = plainFields(value, ["kind", "error_kind", "detail", "observed_at", "retry_after_at"], "observation");
    const errorKind = observation.error_kind as WaitErrorKind;
    if (typeof errorKind !== "string" || !Object.hasOwn(WAIT_ERROR_CLASS, errorKind)) throw new ControlError("invalid", "invalid observation.error_kind");
    if (typeof observation.detail !== "string" || !observation.detail.trim()) throw new ControlError("invalid", "invalid observation.detail");
    return {
      kind: "error", error_kind: errorKind, detail: observation.detail, observed_at: safeInteger(observation.observed_at, "observation.observed_at", 0),
      ...(observation.retry_after_at === undefined ? {} : { retry_after_at: safeInteger(observation.retry_after_at, "observation.retry_after_at", 0) }),
    };
  }
  if (kind !== "same" && kind !== "changed_not_ready" && kind !== "ready") throw new ControlError("invalid", "invalid observation kind");
  const observation = plainFields(value, ["kind", "observed", "fingerprint", "source_generation", "observed_at"], "observation");
  const observed = observation.observed;
  if (!observed || typeof observed !== "object" || Array.isArray(observed)) throw new ControlError("invalid", "invalid observation.observed");
  if (typeof observation.fingerprint !== "string" || !observation.fingerprint) throw new ControlError("invalid", "invalid observation.fingerprint");
  return {
    kind, observed: observed as Record<string, unknown>, fingerprint: observation.fingerprint,
    source_generation: safeInteger(observation.source_generation, "observation.source_generation", 0),
    observed_at: safeInteger(observation.observed_at, "observation.observed_at", 0),
  };
}

export function recordWaitFailure(db: Database, before: ConditionWait, observation: Extract<WaitObservation, { kind: "error" }>, now: number): ConditionWait {
  // Errors never touch observed/last_observed/last_confirmed: the last verified snapshot is retained (§3.3).
  const failed: ConditionWait = { ...before, last_error_kind: observation.error_kind, last_error_detail: observation.detail.slice(0, WAIT_ERROR_DETAIL_MAX), updated_at: now };
  const settle = (state: "unavailable" | "expired", reason: string, transientFailures: number, kind: string) => writeWait(db, before,
    { ...failed, state, state_reason: reason, transient_failures: transientFailures, next_check_at: null, retry_after_at: null, disposition_state: "pending" }, kind);
  if (WAIT_ERROR_CLASS[observation.error_kind] === "permanent") return settle("unavailable", observation.error_kind, before.transient_failures, "wait.unavailable");
  const failures = before.transient_failures + 1;
  if (failures >= before.transient_budget) return settle("expired", "transient_budget_exhausted", failures, "wait.expired");
  const hint = observation.retry_after_at !== undefined && observation.retry_after_at > now ? Math.min(observation.retry_after_at, before.deadline_at) : null;
  const jitter = Number.parseInt(createHash("sha256").update(before.wait_id).digest("hex").slice(0, 8), 16) % WAIT_JITTER_MS;
  const retryAt = hint ?? now + Math.min(WAIT_POLL_INTERVAL_MS * 2 ** (failures - 1), WAIT_BACKOFF_CAP_MS) + jitter;
  if (retryAt >= before.deadline_at) return settle("expired", "deadline", failures, "wait.expired");
  return writeWait(db, before, { ...failed, transient_failures: failures, retry_after_at: retryAt, next_check_at: retryAt }, "wait.observation_failed");
}

export function observeConditionWait(
  db: Database,
  waitId: string,
  expectedVersion: number,
  observation: WaitObservation,
  schedule: { next_check_at: number | null },
  now = Date.now(),
): { wait: ConditionWait; became_ready: boolean } {
  ensureControlSchema(db);
  exactId(waitId, "wait_id");
  safeInteger(expectedVersion, "expected version", 1);
  safeInteger(now, "now", 0);
  const incoming = validateWaitObservation(observation);
  const requested = plainFields(schedule, ["next_check_at"], "schedule").next_check_at;
  const nextCheckAt = requested === null ? null : safeInteger(requested, "schedule.next_check_at", 0);
  return db.transaction(() => {
    const before = loadWait(db, waitId, now);
    if (before.version !== expectedVersion) throw new ControlError("conflict", STALE_WAIT);
    if (before.state !== "watching") throw new ControlError("conflict", `wait is ${before.state}`);
    if (now >= before.deadline_at) throw new ControlError("conflict", "wait deadline reached; expire it without observing");
    const floor = incoming.kind === "error" ? before.baseline_established_at : before.last_observed_at ?? before.baseline_established_at;
    if (incoming.observed_at < floor || incoming.observed_at > now) throw new ControlError("invalid", "observation time is outside the wait chronology");
    if (incoming.kind === "error") return { wait: recordWaitFailure(db, before, incoming, now), became_ready: false };
    const fingerprintChanged = incoming.fingerprint !== before.observed_fingerprint;
    const confirmed: ConditionWait = {
      ...before, observed: incoming.observed, observed_fingerprint: incoming.fingerprint, source_generation: incoming.source_generation,
      observed_generation: before.observed_generation + (fingerprintChanged ? 1 : 0), last_observed_at: incoming.observed_at,
      last_confirmed_at: incoming.observed_at, transient_failures: 0, last_error_kind: null, last_error_detail: null, retry_after_at: null, updated_at: now,
    };
    if (incoming.kind === "ready") {
      if (incoming.source_generation <= before.baseline_generation || incoming.source_generation <= before.source_generation) {
        throw new ControlError("invalid", "ready observation must advance past the baseline and persisted source generation");
      }
      return { wait: writeWait(db, before, { ...confirmed, unchanged_count: 0, state: "ready", ready_at: now, ready_observation_fingerprint: incoming.fingerprint,
        next_check_at: null, disposition_state: "pending" }, "wait.ready"), became_ready: true };
    }
    if (incoming.source_generation < before.source_generation) throw new ControlError("invalid", "observation regresses the source generation");
    // Same fingerprint and same generation is `same` regardless of poll time; a grown generation is never `same`.
    const unchanged = !fingerprintChanged && incoming.source_generation === before.source_generation;
    if (incoming.kind === "same" && !unchanged) throw new ControlError("invalid", "same observation must repeat the persisted fingerprint and source generation");
    const observed: ConditionWait = { ...confirmed, unchanged_count: unchanged ? before.unchanged_count + 1 : 0 };
    if (nextCheckAt === null || nextCheckAt >= before.deadline_at) {
      return { wait: writeWait(db, before, { ...observed, state: "expired", state_reason: "deadline", next_check_at: null, disposition_state: "pending" }, "wait.expired"), became_ready: false };
    }
    if (nextCheckAt < now) throw new ControlError("invalid", "next check must not precede the observation");
    return { wait: writeWait(db, before, { ...observed, next_check_at: nextCheckAt }, "wait.observed"), became_ready: false };
  }).immediate() as { wait: ConditionWait; became_ready: boolean };
}

export function expireConditionWait(
  db: Database,
  waitId: string,
  expectedVersion: number,
  reason: "deadline" | "transient_budget_exhausted",
  now = Date.now(),
): ConditionWait {
  ensureControlSchema(db);
  exactId(waitId, "wait_id");
  safeInteger(expectedVersion, "expected version", 1);
  safeInteger(now, "now", 0);
  if (reason !== "deadline" && reason !== "transient_budget_exhausted") throw new ControlError("invalid", "invalid expiry reason");
  return db.transaction(() => {
    const before = loadWait(db, waitId, now);
    if (before.version !== expectedVersion) throw new ControlError("conflict", STALE_WAIT);
    if (before.state !== "watching") throw new ControlError("conflict", `wait is ${before.state}`);
    const reached = reason === "deadline" ? now >= before.deadline_at : before.transient_failures >= before.transient_budget;
    if (!reached) throw new ControlError("conflict", `wait has not reached its ${reason}`);
    return writeWait(db, before, { ...before, state: "expired", state_reason: reason, next_check_at: null, retry_after_at: null, disposition_state: "pending", updated_at: now }, "wait.expired");
  }).immediate() as ConditionWait;
}

/** Effect state of a re-landed responsibility: failed/unknown outcomes stay visible; in-flight or unverified effects are never erased. */
export function redecisionEffectState(item: AttentionItem, from: WaitDispositionState | null): AttentionItem["effect_state"] {
  if (from === "effect_failed") return "failed";
  if (from === "effect_unknown") return "unknown";
  return item.effect_state === "applying" || item.effect_state === "unknown" ? item.effect_state : "not_started";
}

/** Lands the wait outcome on the original Attention (the single responsibility chain, §8.2) in the caller's transaction. */
export function landWaitResponsibility(db: Database, wait: ConditionWait, item: AttentionItem, reason: string, now: number, effectState: AttentionItem["effect_state"]): void {
  const work = getWork(db, wait.work_id)!;
  // A late condition outcome is history once a verified human decision closed the responsibility.
  const settled = (item.state === "resolved" || item.state === "superseded") && item.effect_state === "succeeded"
    && effectState !== "failed" && effectState !== "unknown" && effectState !== "applying";
  const landed: AttentionItem = {
    ...item, revision: item.revision + 1, state: settled ? item.state : "open", effect_state: settled ? item.effect_state : effectState,
    contract_revision: settled ? item.contract_revision : work.revision, owner: settled ? item.owner : work.contract?.decision_owner ?? item.owner,
    defer_until: null, acknowledged_at: null, updated_at: now,
    evidence: { ...item.evidence, wait_redecision: {
      wait_id: wait.wait_id, wait_version: wait.version, condition_kind: wait.condition.kind, wait_state: wait.state,
      state_reason: wait.state_reason, ready_at: wait.ready_at, last_confirmed_at: wait.last_confirmed_at,
      last_error_kind: wait.last_error_kind, observed: wait.observed, reason, recorded_at: now,
    } },
  };
  persistAttention(db, item, landed, "wait_redecision", { wait_id: wait.wait_id, wait_version: wait.version, reason }, now);
  projectAttentionMaterialLocked(db, landed, deriveAttentionMaterialInputs(db, landed, now), now);
}

export function waitAttention(db: Database, wait: ConditionWait): AttentionItem {
  const item = getAttention(db, wait.item_id);
  if (!item) throw new ControlError("not_found", "attention item not found");
  if (item.work_id !== wait.work_id) throw new ControlError("conflict", "attention item moved to another work");
  return item;
}

export function recordWaitRedecision(
  db: Database,
  waitId: string,
  expectedVersion: number,
  input: { attention_revision: number; reason: string; now?: number },
): ConditionWait {
  ensureControlSchema(db);
  exactId(waitId, "wait_id");
  safeInteger(expectedVersion, "expected version", 1);
  const fields = plainFields(input, ["attention_revision", "reason", "now"], "redecision input");
  const attentionRevision = safeInteger(fields.attention_revision, "attention_revision", 1);
  const reason = boundedText(fields.reason, "reason");
  const now = fields.now === undefined ? Date.now() : safeInteger(fields.now, "now", 0);
  return db.transaction(() => {
    const before = loadWait(db, waitId, now);
    if (before.version !== expectedVersion) throw new ControlError("conflict", STALE_WAIT);
    const from = before.disposition_state;
    if (from !== "pending" && from !== "effect_failed" && from !== "effect_unknown") throw new ControlError("conflict", `wait disposition is ${from ?? "not started"}`);
    const item = waitAttention(db, before);
    if (item.revision !== attentionRevision) throw staleAttentionError(item, attentionRevision);
    // An authorized wait that returns to a human before any claim is a blocked auto disposition (§8.1).
    const blocked = before.state === "ready" && before.disposition === "authorized_resume" && from === "pending";
    const after: ConditionWait = {
      ...before, disposition_state: "redecision_recorded", disposition_at: now, updated_at: now, version: before.version + 1,
      disposition_detail: { ...(before.disposition_detail ?? {}), ...(blocked ? { blocked_reason: reason } : {}),
        redecision: { reason, from, attention_item_id: item.item_id, attention_revision: item.revision + 1 } },
    };
    landWaitResponsibility(db, after, item, reason, now, redecisionEffectState(item, from));
    return writeWait(db, before, after, ...(blocked ? ["wait.disposition_blocked", "wait.disposition_redecision"] : ["wait.disposition_redecision"]));
  }).immediate() as ConditionWait;
}

export function claimWaitDispatch(
  db: Database,
  waitId: string,
  expectedVersion: number,
  claimId: string,
  dispatchId: string,
  now = Date.now(),
): ConditionWait {
  ensureControlSchema(db);
  exactId(waitId, "wait_id");
  safeInteger(expectedVersion, "expected version", 1);
  exactId(claimId, "claim_id");
  exactId(dispatchId, "dispatch_id");
  safeInteger(now, "now", 0);
  return db.transaction(() => {
    const before = loadWait(db, waitId, now);
    if (before.version !== expectedVersion) throw new ControlError("conflict", STALE_WAIT);
    if (before.state !== "ready" || before.disposition !== "authorized_resume" || before.disposition_state !== "pending") {
      throw new ControlError("conflict", "only a pending authorized ready wait can be claimed for dispatch");
    }
    return writeWait(db, before, { ...before, disposition_state: "dispatching", disposition_claim_id: claimId, dispatch_id: dispatchId, disposition_at: now, updated_at: now }, "wait.disposition_claimed");
  }).immediate() as ConditionWait;
}

export function validateDispatchResult(value: unknown): RecoveryDispatchResult {
  const state = (value as { state?: unknown } | null)?.state;
  if (state === "accepted") {
    const result = plainFields(value, ["state", "dispatch_id", "accepted_at"], "dispatch result");
    return { state, dispatch_id: exactId(result.dispatch_id, "dispatch_id"), accepted_at: safeInteger(result.accepted_at, "accepted_at", 0) };
  }
  if (state !== "rejected" && state !== "unknown") throw new ControlError("invalid", "invalid dispatch result");
  const result = plainFields(value, ["state", "reason", "dispatch_id"], "dispatch result");
  return { state, reason: boundedText(result.reason, "dispatch reason"), ...(result.dispatch_id === undefined ? {} : { dispatch_id: exactId(result.dispatch_id, "dispatch_id") }) };
}

export function recordWaitDispatch(
  db: Database,
  waitId: string,
  expectedVersion: number,
  claimId: string,
  result: RecoveryDispatchResult,
  now = Date.now(),
): ConditionWait {
  ensureControlSchema(db);
  exactId(waitId, "wait_id");
  safeInteger(expectedVersion, "expected version", 1);
  exactId(claimId, "claim_id");
  safeInteger(now, "now", 0);
  const outcome = validateDispatchResult(result);
  return db.transaction(() => {
    const before = loadWait(db, waitId, now);
    if (before.version !== expectedVersion) throw new ControlError("conflict", STALE_WAIT);
    if (before.disposition_state !== "dispatching") throw new ControlError("conflict", "wait is not dispatching");
    if (before.disposition_claim_id !== claimId) throw new ControlError("conflict", "dispatch claim mismatch");
    if (outcome.dispatch_id !== undefined && outcome.dispatch_id !== before.dispatch_id) throw new ControlError("conflict", "dispatch id mismatch");
    const item = waitAttention(db, before);
    const base: ConditionWait = { ...before, disposition_at: now, updated_at: now, version: before.version + 1,
      disposition_detail: { ...(before.disposition_detail ?? {}), dispatch: outcome } };
    if (outcome.state === "accepted") {
      if (outcome.accepted_at < before.disposition_at!) throw new ControlError("invalid", "dispatch acceptance precedes its claim");
      // Launch acceptance only moves the original responsibility to applying; success needs a bound effect (§8.4).
      persistAttention(db, item, { ...item, revision: item.revision + 1, state: "applying", effect_state: "applying", updated_at: now,
        evidence: { ...item.evidence, wait_dispatch: { wait_id: before.wait_id, wait_version: base.version, dispatch_id: before.dispatch_id, accepted_at: outcome.accepted_at } } },
      "wait_dispatch_accepted", { wait_id: before.wait_id, dispatch_id: before.dispatch_id }, now);
      return writeWait(db, before, { ...base, disposition_state: "dispatched" }, "wait.disposition_dispatched");
    }
    const reason = `dispatch ${outcome.state}: ${outcome.reason}`;
    if (outcome.state === "rejected") {
      const after: ConditionWait = { ...base, disposition_state: "redecision_recorded", disposition_detail: { ...base.disposition_detail, blocked_reason: reason,
        redecision: { reason, from: "dispatching", attention_item_id: item.item_id, attention_revision: item.revision + 1 } } };
      landWaitResponsibility(db, after, item, reason, now, redecisionEffectState(item, "dispatching"));
      return writeWait(db, before, after, "wait.disposition_blocked", "wait.disposition_redecision");
    }
    // Unknown acceptance may already have an external effect: keep the slot occupied (no replay) and hand verification to a human.
    const after: ConditionWait = { ...base, disposition_state: "effect_unknown", effect_observed_at: now, disposition_detail: { ...base.disposition_detail, blocked_reason: reason } };
    landWaitResponsibility(db, after, item, reason, now, "unknown");
    return writeWait(db, before, after, "wait.disposition_blocked");
  }).immediate() as ConditionWait;
}

export function recordWaitEffect(
  db: Database,
  waitId: string,
  expectedVersion: number,
  claimId: string,
  effect: { state: "succeeded" | "failed" | "unknown"; evidence: Record<string, unknown>; observed_at: number },
): ConditionWait {
  ensureControlSchema(db);
  exactId(waitId, "wait_id");
  safeInteger(expectedVersion, "expected version", 1);
  exactId(claimId, "claim_id");
  const fields = plainFields(effect, ["state", "evidence", "observed_at"], "effect");
  if (fields.state !== "succeeded" && fields.state !== "failed" && fields.state !== "unknown") throw new ControlError("invalid", "invalid effect state");
  const evidence = fields.evidence;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) throw new ControlError("invalid", "invalid effect evidence");
  const record: { state: "succeeded" | "failed" | "unknown"; evidence: Record<string, unknown>; observed_at: number } = {
    state: fields.state, evidence: evidence as Record<string, unknown>, observed_at: safeInteger(fields.observed_at, "effect.observed_at", 0) };
  return db.transaction(() => {
    const before = loadWait(db, waitId, Math.max(Date.now(), record.observed_at));
    const now = Math.max(Date.now(), record.observed_at, before.updated_at);
    if (before.disposition_claim_id !== claimId) throw new ControlError("conflict", "dispatch claim mismatch");
    const recorded = before.disposition_detail?.effect;
    if (recorded !== undefined) {
      if (canonicalJson(recorded) === canonicalJson(record)) return before;
      throw new ControlError("conflict", "conflicting effect evidence");
    }
    if (before.version !== expectedVersion) throw new ControlError("conflict", STALE_WAIT);
    // effect_unknown without a recorded effect comes from an unknown dispatch result and reconciles by the same dispatch.
    if (before.disposition_state !== "dispatched" && before.disposition_state !== "effect_unknown") throw new ControlError("conflict", "wait has no dispatched effect to record");
    if (record.observed_at < before.created_at) throw new ControlError("invalid", "effect observation precedes wait creation");
    return writeWait(db, before, { ...before, disposition_state: `effect_${record.state}`, effect_observed_at: record.observed_at, updated_at: now,
      disposition_detail: { ...(before.disposition_detail ?? {}), effect: record } }, "wait.effect_observed");
  }).immediate() as ConditionWait;
}


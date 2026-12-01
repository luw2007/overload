import { Database } from "bun:sqlite";
import { canonicalJson, controlPayloadHash } from "./outbox";
import { ControlError, ensureControlSchema } from "./schema";
import { emitAttention, emitWork, parseObject } from "./store-helpers";
import { getActiveDependencyEdge, getWork } from "./work-store";
import { getAttention } from "./attention-material";
import type {
  AttentionItem,
  CheckBaseline,
  ConditionWait,
  CreateWaitInput,
  PrBaseline,
  WaitBaseline,
  WaitBaselineSnapshot,
  WaitCondition,
  WaitConflictBody,
  WaitDispositionInput,
  WaitDispositionState,
  WaitErrorKind,
  WaitResumeGrant,
  WaitState,
  Work,
  WorkBaseline,
} from "./types";

export const WAIT_POLL_INTERVAL_MS = 5 * 60_000;
export const WAIT_BACKOFF_CAP_MS = 30 * 60_000;
export const WAIT_JITTER_MS = 30_000;
export const WAIT_LIST_DEFAULT_LIMIT = 100;
export const WAIT_LIST_MAX_LIMIT = 200;
export const WAIT_TEXT_MAX = 500;
export const WAIT_ERROR_DETAIL_MAX = 2000;
export const WAIT_STATES: readonly WaitState[] = ["watching", "ready", "unavailable", "expired", "cancelled"];
// §7.2: permanent errors settle to unavailable; transient/rate-limit/unknown consume the persisted budget.
export const WAIT_ERROR_CLASS: Record<WaitErrorKind, "permanent" | "transient"> = {
  permission_denied: "permanent", unsupported_provider: "permanent", configuration: "permanent",
  invalid_response: "permanent", identity_mismatch: "permanent", source_missing: "permanent",
  transient: "transient", rate_limited: "transient", unknown: "transient",
};
// Same predicate as the partial unique index control_waits_exact_unsettled.
export const UNSETTLED_WAIT = "(state='watching' OR disposition_state IN ('pending','dispatching','dispatched','effect_failed','effect_unknown'))";
export const GITHUB_HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/;
export const GITHUB_NAME = /^[a-z0-9._-]+$/;
export const STALE_WAIT = "stale wait version";

export function plainFields(value: unknown, allowed: readonly string[], name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ControlError("invalid", `invalid ${name}`);
  const extra = Object.keys(value).find((key) => !allowed.includes(key));
  if (extra !== undefined) throw new ControlError("invalid", `unexpected ${name}.${extra}`);
  return value as Record<string, unknown>;
}
export function exactId(value: unknown, name: string): string {
  if (typeof value !== "string" || !value || value !== value.trim()) throw new ControlError("invalid", `invalid ${name}`);
  return value;
}
export function safeInteger(value: unknown, name: string, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new ControlError("invalid", `invalid ${name}`);
  return value;
}
export function boundedText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > WAIT_TEXT_MAX) throw new ControlError("invalid", `invalid ${name}`);
  return value.trim();
}
export function githubName(value: unknown, name: string, pattern: RegExp): string {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!pattern.test(normalized) || normalized === "." || normalized === "..") throw new ControlError("invalid", `invalid ${name}`);
  return normalized;
}

export function normalizeWaitCondition(value: unknown): WaitCondition {
  const condition = plainFields(value, ["kind", "source"], "condition");
  if (condition.kind === "github_pr_merged") {
    const source = plainFields(condition.source, ["provider", "host", "owner", "repo", "number"], "condition.source");
    if (source.provider !== "github") throw new ControlError("invalid", "invalid condition.source.provider");
    return { kind: "github_pr_merged", source: {
      provider: "github",
      host: githubName(source.host, "condition.source.host", GITHUB_HOST),
      owner: githubName(source.owner, "condition.source.owner", GITHUB_NAME),
      repo: githubName(source.repo, "condition.source.repo", GITHUB_NAME),
      number: safeInteger(source.number, "condition.source.number", 1),
    } };
  }
  if (condition.kind === "check_new_result") {
    const source = plainFields(condition.source, ["orchestrator_db", "work_id", "task_id", "attempt_id", "check_id", "check_def_version"], "condition.source");
    if (source.orchestrator_db !== "local") throw new ControlError("invalid", "invalid condition.source.orchestrator_db");
    const checkDefVersion = exactId(source.check_def_version, "condition.source.check_def_version");
    if (checkDefVersion === "unknown") throw new ControlError("invalid", "check_def_version must identify an exact check definition");
    return { kind: "check_new_result", source: {
      orchestrator_db: "local",
      work_id: exactId(source.work_id, "condition.source.work_id"),
      task_id: exactId(source.task_id, "condition.source.task_id"),
      attempt_id: exactId(source.attempt_id, "condition.source.attempt_id"),
      check_id: exactId(source.check_id, "condition.source.check_id"),
      check_def_version: checkDefVersion,
    } };
  }
  if (condition.kind === "work_completed") {
    const source = plainFields(condition.source, ["prerequisite_work_id", "dependency_revision"], "condition.source");
    return { kind: "work_completed", source: {
      prerequisite_work_id: exactId(source.prerequisite_work_id, "condition.source.prerequisite_work_id"),
      dependency_revision: safeInteger(source.dependency_revision, "condition.source.dependency_revision", 1),
    } };
  }
  throw new ControlError("invalid", "unsupported condition kind");
}

export function normalizeWaitDisposition(value: unknown): WaitDispositionInput {
  if (value === undefined) return { kind: "redecide" };
  const disposition = plainFields(value, ["kind", "authorization"], "disposition");
  if (disposition.kind === "redecide" && disposition.authorization === undefined) return { kind: "redecide" };
  if (disposition.kind !== "authorized_resume") throw new ControlError("invalid", "invalid disposition");
  const grant = plainFields(disposition.authorization, ["consumer_owner", "approval_id", "target_version", "approved_effect", "work_revision",
    "attention_revision", "attempt_id", "checkpoint_reference", "execution_owner", "expires_at"], "disposition.authorization");
  if (grant.consumer_owner !== "extension" && grant.consumer_owner !== "orchestrator") throw new ControlError("invalid", "invalid authorization.consumer_owner");
  if (grant.approved_effect !== "answer_blocked_request" && grant.approved_effect !== "resume_checkpoint") throw new ControlError("invalid", "invalid authorization.approved_effect");
  return { kind: "authorized_resume", authorization: {
    consumer_owner: grant.consumer_owner,
    approval_id: exactId(grant.approval_id, "authorization.approval_id"),
    target_version: exactId(grant.target_version, "authorization.target_version"),
    approved_effect: grant.approved_effect,
    work_revision: safeInteger(grant.work_revision, "authorization.work_revision", 1),
    attention_revision: safeInteger(grant.attention_revision, "authorization.attention_revision", 1),
    attempt_id: exactId(grant.attempt_id, "authorization.attempt_id"),
    checkpoint_reference: exactId(grant.checkpoint_reference, "authorization.checkpoint_reference"),
    execution_owner: exactId(grant.execution_owner, "authorization.execution_owner"),
    expires_at: safeInteger(grant.expires_at, "authorization.expires_at", 1),
  } };
}

/** Closed-union validation; rejects client-supplied actor/owner/identity fields by construction. */
export function normalizeCreateWaitInput(value: unknown): Required<CreateWaitInput> {
  const input = plainFields(value, ["work_id", "item_id", "condition", "deadline_at", "disposition", "transient_budget"], "wait input");
  const budget = input.transient_budget === undefined ? 3 : safeInteger(input.transient_budget, "transient_budget", 1);
  if (budget > 3) throw new ControlError("invalid", "invalid transient_budget");
  return {
    work_id: exactId(input.work_id, "work_id"),
    item_id: exactId(input.item_id, "item_id"),
    condition: normalizeWaitCondition(input.condition),
    deadline_at: safeInteger(input.deadline_at, "deadline_at", 1),
    disposition: normalizeWaitDisposition(input.disposition),
    transient_budget: budget,
  };
}

export function assertCreatableAt(input: Required<CreateWaitInput>, now: number): void {
  if (input.deadline_at <= now) throw new ControlError("invalid", "deadline_at must be in the future");
  if (input.disposition.kind === "authorized_resume" && input.disposition.authorization.expires_at <= now) throw new ControlError("blocked", "authorization has expired");
}

export function assertDecisionOwner(work: Work, actor: string): void {
  const owner = work.contract?.decision_owner;
  if (!owner) throw new ControlError("blocked", "work has no decision owner");
  if (actor !== owner) throw new ControlError("forbidden", "actor is not the work decision owner");
}

export function validateBaselineSnapshot(condition: WaitCondition, value: unknown): WaitBaselineSnapshot {
  const snapshot = plainFields(value, ["baseline", "baseline_generation", "fingerprint", "established_at"], "baseline snapshot");
  const generation = safeInteger(snapshot.baseline_generation, "baseline_generation", 0);
  if (typeof snapshot.fingerprint !== "string" || !snapshot.fingerprint) throw new ControlError("invalid", "invalid baseline fingerprint");
  const establishedAt = safeInteger(snapshot.established_at, "established_at", 0);
  const mismatch = new ControlError("invalid", "baseline does not match the condition identity");
  if (condition.kind === "github_pr_merged") {
    const baseline = plainFields(snapshot.baseline, ["provider", "host", "owner", "repo", "number", "state", "merged_at", "updated_at", "observed_at"], "baseline");
    const source = condition.source;
    if (baseline.provider !== source.provider || baseline.host !== source.host || baseline.owner !== source.owner
      || baseline.repo !== source.repo || baseline.number !== source.number) throw mismatch;
    const merged = baseline.state === "MERGED";
    if (!["OPEN", "CLOSED", "MERGED"].includes(baseline.state as string) || merged !== (typeof baseline.merged_at === "string")
      || (merged ? Number.isNaN(Date.parse(baseline.merged_at as string)) : baseline.merged_at !== null)
      || typeof baseline.updated_at !== "string" || Number.isNaN(Date.parse(baseline.updated_at))) throw new ControlError("invalid", "invalid PR baseline");
    safeInteger(baseline.observed_at, "baseline.observed_at", 0);
    return { baseline: baseline as PrBaseline, baseline_generation: generation, fingerprint: snapshot.fingerprint, established_at: establishedAt };
  }
  if (condition.kind === "check_new_result") {
    const baseline = plainFields(snapshot.baseline, ["attempt_id", "check_id", "check_def_version", "result_set_version", "observed_at"], "baseline");
    const source = condition.source;
    if (baseline.attempt_id !== source.attempt_id || baseline.check_id !== source.check_id || baseline.check_def_version !== source.check_def_version) throw mismatch;
    if (safeInteger(baseline.result_set_version, "baseline.result_set_version", 0) !== generation) throw new ControlError("invalid", "check baseline generation must equal result_set_version");
    if (baseline.observed_at !== null) safeInteger(baseline.observed_at, "baseline.observed_at", 0);
    return { baseline: baseline as CheckBaseline, baseline_generation: generation, fingerprint: snapshot.fingerprint, established_at: establishedAt };
  }
  const baseline = plainFields(snapshot.baseline, ["prerequisite_work_id", "dependency_revision", "work_revision", "state", "observed_at"], "baseline");
  if (baseline.prerequisite_work_id !== condition.source.prerequisite_work_id || baseline.dependency_revision !== condition.source.dependency_revision) throw mismatch;
  if (safeInteger(baseline.work_revision, "baseline.work_revision", 1) !== generation) throw new ControlError("invalid", "work baseline generation must equal work_revision");
  if (!["candidate", "active", "stopped", "completed"].includes(baseline.state as string)) throw new ControlError("invalid", "invalid work baseline state");
  safeInteger(baseline.observed_at, "baseline.observed_at", 0);
  return { baseline: baseline as WorkBaseline, baseline_generation: generation, fingerprint: snapshot.fingerprint, established_at: establishedAt };
}

export function waitFrom(row: Record<string, unknown>): ConditionWait {
  const object = (value: unknown) => value === null ? null : parseObject<Record<string, unknown>>(value as string);
  return {
    wait_id: row.wait_id as string, work_id: row.work_id as string, item_id: row.item_id as string,
    condition: parseObject<WaitCondition>(row.condition_json as string),
    source_identity: parseObject<Record<string, unknown>>(row.source_identity as string),
    baseline_established_at: row.baseline_established_at as number,
    baseline: parseObject<WaitBaseline>(row.baseline_json as string),
    baseline_generation: row.baseline_generation as number, source_generation: row.source_generation as number,
    observed: object(row.observed_json), observed_fingerprint: row.observed_fingerprint as string | null,
    observed_generation: row.observed_generation as number, unchanged_count: row.unchanged_count as number,
    last_observed_at: row.last_observed_at as number | null, last_confirmed_at: row.last_confirmed_at as number | null,
    state: row.state as WaitState, state_reason: row.state_reason as string | null,
    ready_at: row.ready_at as number | null, ready_observation_fingerprint: row.ready_observation_fingerprint as string | null,
    deadline_at: row.deadline_at as number, next_check_at: row.next_check_at as number | null,
    transient_failures: row.transient_failures as number, transient_budget: row.transient_budget as number,
    last_error_kind: row.last_error_kind as WaitErrorKind | null, last_error_detail: row.last_error_detail as string | null,
    retry_after_at: row.retry_after_at as number | null,
    version: row.version as number, actor: row.actor as string, decision_owner: row.decision_owner as string,
    disposition: row.disposition as ConditionWait["disposition"],
    resume_grant: object(row.authorization_json) as WaitResumeGrant | null,
    disposition_state: row.disposition_state as WaitDispositionState | null,
    disposition_claim_id: row.disposition_claim_id as string | null, dispatch_id: row.dispatch_id as string | null,
    disposition_detail: object(row.disposition_detail),
    disposition_at: row.disposition_at as number | null, effect_observed_at: row.effect_observed_at as number | null,
    created_at: row.created_at as number, updated_at: row.updated_at as number,
  };
}

export function waitConflict(code: WaitConflictBody["code"], wait: ConditionWait): WaitConflictBody {
  return { error: "conflict", code, message: code === "active_wait_exists" ? "active wait exists" : "wait is not cancellable",
    wait_id: wait.wait_id, version: wait.version, state: wait.state, disposition_state: wait.disposition_state };
}

/** Locked create checks shared by preflight and insert: Work/owner/item/edge/uniqueness (§3.3, §4.2). */
export function assertWaitTargetLocked(db: Database, input: Required<CreateWaitInput>, actor: string): Work {
  const work = getWork(db, input.work_id);
  if (!work) throw new ControlError("not_found", "work not found");
  if (work.state !== "active") throw new ControlError("conflict", "work is not active");
  assertDecisionOwner(work, actor);
  const item = getAttention(db, input.item_id);
  if (!item) throw new ControlError("not_found", "attention item not found");
  if (item.work_id !== work.work_id) throw new ControlError("invalid", "attention item belongs to another work");
  if (item.state !== "open" && item.state !== "applying") throw new ControlError("conflict", "attention item is not an open responsibility");
  if (item.contract_revision !== work.revision) throw new ControlError("conflict", "stale contract revision");
  const condition = input.condition;
  if (condition.kind === "work_completed") {
    if (condition.source.prerequisite_work_id === work.work_id) throw new ControlError("invalid", "work cannot wait on its own completion");
    const edge = getActiveDependencyEdge(db, work.work_id, condition.source.prerequisite_work_id);
    if (!edge) throw new ControlError("blocked", "no active dependency edge for this prerequisite");
    if (edge.revision !== condition.source.dependency_revision) throw new ControlError("conflict", "stale dependency revision");
  }
  if (condition.kind === "check_new_result" && !getWork(db, condition.source.work_id)) throw new ControlError("not_found", "check source work not found");
  if (input.disposition.kind === "authorized_resume") {
    const grant = input.disposition.authorization;
    if (grant.work_revision !== work.revision || grant.attention_revision !== item.revision
      || item.approval_id !== grant.approval_id || item.consumer_owner !== grant.consumer_owner) {
      throw new ControlError("blocked", "authorization scope does not match the current work and attention");
    }
  }
  const identityJson = canonicalJson(condition.source);
  const identityHash = controlPayloadHash(condition.source);
  if (db.query("SELECT 1 FROM control_waits WHERE source_identity_hash=? AND source_identity<>? LIMIT 1").get(identityHash, identityJson)) {
    throw new ControlError("blocked", "wait source identity hash collision");
  }
  const existing = db.query(`SELECT * FROM control_waits WHERE work_id=? AND item_id=? AND condition_kind=? AND source_identity_hash=? AND ${UNSETTLED_WAIT}`)
    .get(work.work_id, item.item_id, condition.kind, identityHash) as Record<string, unknown> | null;
  if (existing) throw new ControlError("conflict", "active_wait_exists", waitConflict("active_wait_exists", waitFrom(existing)));
  return work;
}

/**
 * Non-mutating create checks run before any source IO (`createWait`), so an unauthorized or
 * duplicate request never reaches an external provider. Returns the canonical input.
 */
export function preflightConditionWait(db: Database, input: CreateWaitInput, context: { actor: string; now?: number }): Required<CreateWaitInput> {
  ensureControlSchema(db);
  const normalized = normalizeCreateWaitInput(input);
  const actor = exactId(context?.actor, "actor");
  assertCreatableAt(normalized, context.now === undefined ? Date.now() : safeInteger(context.now, "now", 0));
  assertWaitTargetLocked(db, normalized, actor);
  return normalized;
}


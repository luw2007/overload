import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { openAnswersDb } from "../orchestrator/approval";
import { cancelTarget } from "../decision-bot/mailbox";
import { openControl, cancelConditionWait, ControlError, getAttention, getConditionWait, getWork, listConditionWaits } from "../control/store";
import { acknowledgeHandoff, createHandoffRequest, expireStaleHandoffs, listHandoffReturns, listHandoffs, listPendingHandoffs, markHandoffRead, recordHandoffConclusion } from "../control/handoff";
import type { HandoffAckDecision, HandoffConclusionKind, HandoffSourceKind, HandoffState } from "../control/handoff-types";
import type { AttentionItem, ConditionWait, CreateWaitInput, WaitBaseline, WaitCondition, WaitDispositionInput, WaitErrorKind, WaitSourceAdapters, WaitState } from "../control/types";
import type { CheckpointProbe, ProcessProbe } from "../shared/resume";
import { createWait } from "../waits/create";
import { createResumeGrant, inspectWaitRecovery, type WaitRecoveryCapability } from "../waits/recovery";
import { WAIT_SERVICE_ACTOR } from "../waits/runner";
import { bodyObject, controlError, json, routeParameter } from "./http-helpers";

// ── Phase B condition waits (docs/plans/overload-20260926-phaseB-contract.md §10) ──

/**
 * §10.1: `resume_grant` never leaves the server; only its presence is reported. Field-level redaction for a
 * non-owner actor reduces the condition to its kind and drops the baseline.
 */
export type WebConditionWait = Omit<ConditionWait, "resume_grant" | "condition" | "baseline"> & {
  condition: WaitCondition | { kind: WaitCondition["kind"] };
  baseline: WaitBaseline | null;
  has_resume_grant: boolean;
};

/** §10.1 read model. Every field is server-derived; the UI renders Answer/Resume only from `actions`. */
export type ConditionWaitReadModel = {
  wait: WebConditionWait;
  condition_summary: string;
  latest_observation: { summary: string; observed_at: number | null; confirmed_at: number | null };
  /**
   * `next_check_at` is null while observation is paused: a disabled observer promises no next check. The raw
   * row value stays on `wait.next_check_at` as the persisted schedule that resumes once re-enabled (§14.3).
   */
  schedule: { next_check_at: number | null; deadline_at: number };
  /** §14.3: `paused` only for a `watching` row on a server whose condition-wait gate is off. */
  observation: { state: "active" | "paused" | "stopped"; reason: "condition_waits_disabled" | null };
  error: { kind: WaitErrorKind; detail: string; failures: number; budget: number; retry_after_at: number | null } | null;
  attention: { item_id: string; current_revision: number; state: AttentionItem["state"]; effect_state: AttentionItem["effect_state"] } | null;
  recovery_capability: WaitRecoveryCapability;
  actions: { cancel: boolean; jump_url: string | null; answer: boolean; resume: boolean };
};

/** `observing` is this server's resolved §14.1 gate (`OVERLOAD_CONDITION_WAITS`), never a request input. */
type WaitReadContext = { control: Database; mailbox: Database; ledger: Database | null; actor: string; now: number; processAlive?: ProcessProbe; checkpointProbe?: CheckpointProbe; observing: boolean };

const WAIT_ERROR_KINDS: Record<string, true> = {
  transient: true, rate_limited: true, permission_denied: true, unsupported_provider: true, configuration: true,
  invalid_response: true, identity_mismatch: true, source_missing: true, unknown: true,
};
/** Bounded, never a full stderr: source adapters already sanitize, the Web additionally caps what it returns. */
export const WAIT_TEXT_LIMIT = 500;
/** One live baseline read per create; the adapter child is killed when this (or the client) aborts. */
export const WAIT_BASELINE_TIMEOUT_MS = 15_000;
export const WAIT_ROUTE = /^\/api\/waits(?:\/([^/]+)(?:\/([^/]+))?)?$/;
/** Wait ids are UUIDs, so this literal segment never shadows `/api/waits/:wait_id`. */
export const WAIT_GRANT_ROUTE = "/api/waits/resume-grant";
/**
 * The only client-settable fields of a resume-grant wait. The checkpoint (runtime/session/cwd/file/last entry/bytes and
 * its reference), the grant, its attempt and execution owner are all server-derived; anything else is rejected (§8.1 rule 4).
 */
const RESUME_GRANT_FIELDS: Record<string, true> = { work_id: true, item_id: true, condition: true, deadline_at: true, stable_id: true, transient_budget: true };
const REDACTED_CONDITION: Record<WaitCondition["kind"], string> = {
  github_pr_merged: "A GitHub pull request is merged",
  check_new_result: "A new check result is recorded",
  work_completed: "A prerequisite Work completes",
};

export function boundedWaitText(value: string): string {
  return value.length > WAIT_TEXT_LIMIT ? `${value.slice(0, WAIT_TEXT_LIMIT - 1)}…` : value;
}

export function waitConditionSummary(condition: WaitCondition): string {
  if (condition.kind === "github_pr_merged") {
    const s = condition.source;
    return `GitHub PR ${s.host === "github.com" ? "" : `${s.host}/`}${s.owner}/${s.repo}#${s.number} is merged`;
  }
  if (condition.kind === "check_new_result") {
    const s = condition.source;
    return `New ${s.check_id} result (definition ${s.check_def_version}) for attempt ${s.attempt_id}`;
  }
  return `Work ${condition.source.prerequisite_work_id} completes (dependency r${condition.source.dependency_revision})`;
}

/** Summarizes the last identity-verified source snapshot; errors never replace it (§3.3 `observed_json`). */
export function waitObservationSummary(wait: ConditionWait): string {
  const observed = wait.observed ?? {};
  const fact = (key: string): string | null => typeof observed[key] === "string" || typeof observed[key] === "number" ? String(observed[key]) : null;
  let summary: string;
  if (wait.condition.kind === "github_pr_merged") {
    summary = fact("merged_at") ? `PR merged at ${fact("merged_at")}` : `PR ${(fact("state") ?? "state unknown").toLowerCase()} · updated ${fact("updated_at") ?? "unknown"}`;
  } else if (wait.condition.kind === "check_new_result") {
    summary = fact("status") ? `Result ${fact("status")} in result set v${fact("result_set_version")}` : `No new result after result set v${fact("result_set_version") ?? "?"}`;
  } else {
    summary = `Prerequisite is ${fact("state") ?? "in an unknown state"} at revision ${fact("work_revision") ?? "?"}`;
  }
  return wait.unchanged_count > 0 ? `${summary} · unchanged for ${wait.unchanged_count} check${wait.unchanged_count === 1 ? "" : "s"}` : summary;
}

/** Field-level visibility (§10.1): only the wait's or the Work's current decision owner sees source identity and raw facts. */
export function webConditionWait(wait: ConditionWait, visible: boolean): WebConditionWait {
  const { resume_grant, ...rest } = wait;
  const projected: WebConditionWait = {
    ...rest, has_resume_grant: resume_grant !== null,
    last_error_detail: rest.last_error_detail === null ? null : boundedWaitText(rest.last_error_detail),
  };
  if (visible) return projected;
  return {
    ...projected, condition: { kind: wait.condition.kind }, source_identity: {}, baseline: null,
    observed: null, disposition_detail: null, last_error_detail: null,
  };
}

export function waitRecoveryCapability(ctx: WaitReadContext, wait: ConditionWait): WaitRecoveryCapability {
  try {
    return inspectWaitRecovery(ctx.control, ctx.mailbox, ctx.ledger, wait, { now: ctx.now, processAlive: ctx.processAlive, checkpointProbe: ctx.checkpointProbe });
  } catch (error) {
    // Recovery facts that cannot be read are unknown: never a guessed button.
    console.error(`overload web: wait ${wait.wait_id} recovery inspection failed: ${(error as Error).message}`);
    return { state: "unknown", reason: "recovery_inspection_failed", jump_url: null };
  }
}

export function waitReadModel(ctx: WaitReadContext, wait: ConditionWait): ConditionWaitReadModel {
  const owner = getWork(ctx.control, wait.work_id)?.contract?.decision_owner ?? null;
  const visible = ctx.actor === wait.decision_owner || ctx.actor === owner;
  const item = getAttention(ctx.control, wait.item_id);
  const capability = waitRecoveryCapability(ctx, wait);
  // A cancelled wait is history only; everything else keeps the original item's exits.
  const live = visible && wait.state !== "cancelled";
  const paused = wait.state === "watching" && !ctx.observing;
  return {
    wait: webConditionWait(wait, visible),
    condition_summary: visible ? waitConditionSummary(wait.condition) : REDACTED_CONDITION[wait.condition.kind],
    latest_observation: {
      summary: visible ? waitObservationSummary(wait) : "Source facts are visible to the decision owner only.",
      observed_at: wait.last_observed_at, confirmed_at: wait.last_confirmed_at,
    },
    schedule: { next_check_at: paused ? null : wait.next_check_at, deadline_at: wait.deadline_at },
    observation: { state: wait.state !== "watching" ? "stopped" : paused ? "paused" : "active", reason: paused ? "condition_waits_disabled" : null },
    error: wait.last_error_kind === null ? null : {
      kind: wait.last_error_kind, detail: visible ? boundedWaitText(wait.last_error_detail ?? "") : "", failures: wait.transient_failures,
      budget: wait.transient_budget, retry_after_at: wait.retry_after_at,
    },
    attention: item ? { item_id: item.item_id, current_revision: item.revision, state: item.state, effect_state: item.effect_state } : null,
    recovery_capability: visible || capability.state === "available" ? capability : { ...capability, jump_url: null },
    actions: {
      cancel: wait.state === "watching" && owner !== null && ctx.actor === owner,
      jump_url: live && capability.state !== "available" ? capability.jump_url : null,
      answer: live && capability.state === "available" && capability.action === "answer_live_request",
      // Never a Web button: an authorized resume is dispatched only by the maintenance runner (dispatchAuthorizedRecovery,
      // effect proof by observeRecoveryEffect) once the condition holds; the Web only pins the grant (POST WAIT_GRANT_ROUTE).
      resume: false,
    },
  };
}

/** Source adapters (github-pr, check-result, work-complete) throw typed errors carrying the §7.2 classification. */
export function sourceError(error: unknown): { kind: WaitErrorKind; message: string; retry_after_at: number | null } | null {
  if (!(error instanceof Error) || !("error_kind" in error) || typeof error.error_kind !== "string" || !Object.hasOwn(WAIT_ERROR_KINDS, error.error_kind)) return null;
  const retryAfter = "retry_after_at" in error && typeof error.retry_after_at === "number" ? error.retry_after_at : null;
  return { kind: error.error_kind as WaitErrorKind, message: boundedWaitText(error.message), retry_after_at: retryAfter };
}

/** 409 for a wait that exists but cannot take the requested change; always carries the current row (§10.2). */
export function waitConflict(ctx: WaitReadContext, error: ControlError, waitId: string | null, extra: Record<string, unknown> = {}): Response {
  const details = error.details && "wait_id" in error.details ? error.details : null;
  const current = getConditionWait(ctx.control, details?.wait_id ?? waitId ?? "");
  return json({
    error: "conflict",
    code: details?.code ?? "stale_wait",
    message: error.message,
    ...extra,
    ...(current ? { wait_id: current.wait_id, version: current.version, state: current.state, disposition_state: current.disposition_state } : {}),
    current: current ? waitReadModel(ctx, current) : null,
  }, { status: 409 });
}

export function waitCreateError(ctx: WaitReadContext, error: unknown, signal: AbortSignal): Response {
  if (error instanceof ControlError) {
    if (error.code === "forbidden") return json({ error: "forbidden", message: error.message }, { status: 403 });
    if (error.code === "invalid") return json({ error: "invalid", message: error.message }, { status: 400 });
    if (error.details && "wait_id" in error.details) return waitConflict(ctx, error, null);
    const stale = !/authorization/.test(error.message);
    return json({ error: "conflict", code: stale ? "stale_work_item" : "invalid_authorization", message: error.message }, { status: 409 });
  }
  const source = sourceError(error);
  if (source?.kind === "unsupported_provider") {
    return json({ error: "unsupported_source", error_kind: source.kind, message: source.message }, { status: 422 });
  }
  if (source || signal.aborted) {
    return json({
      error: "conflict", code: "baseline_unbindable", error_kind: source?.kind ?? "transient",
      message: source?.message ?? "live baseline read did not finish before the deadline",
      ...(source?.retry_after_at ? { retry_after_at: source.retry_after_at } : {}),
    }, { status: 409 });
  }
  throw error;
}

/**
 * `/api/waits` routes (§10.1). The trusted actor comes only from `startWebServer` options/env, never from the
 * request; baseline reads use server-owned adapters. There is intentionally no ready/observe/resume route:
 * `POST /api/waits/resume-grant` only pins the owner's consent to a future resume, which maintenance dispatches.
 */
export async function waitRoute(request: Request, url: URL, deps: {
  controlPath: string; ledgerPath: string; actor: string | undefined; adapters: WaitSourceAdapters; processAlive?: ProcessProbe; checkpointProbe?: CheckpointProbe; conditionWaits: boolean;
}): Promise<Response> {
  const match = url.pathname.match(WAIT_ROUTE);
  const waitId = match?.[1] === undefined ? null : routeParameter(match[1]);
  const operation = match?.[2];
  const grantRoute = url.pathname === WAIT_GRANT_ROUTE;
  const known = grantRoute ? request.method === "POST" : !!match && (request.method === "GET" ? operation === undefined
    : request.method === "POST" && (waitId === null || operation === "cancel"));
  if (!known) return json({ error: "not_found" }, { status: 404 });
  // §14.1 gate: creation is refused before any body parse, DB open, or baseline adapter read. Reads and
  // cancels of existing rows stay available so a disabled deployment can still inspect and withdraw them.
  if (request.method === "POST" && (waitId === null || grantRoute) && !deps.conditionWaits) {
    return json({ error: "disabled", code: "condition_waits_disabled", message: "condition waits are disabled on this server (set OVERLOAD_CONDITION_WAITS=1 to enable)" }, { status: 503 });
  }
  const actor = deps.actor?.trim();
  if (!actor) return json({ error: "not_implemented", message: "condition waits require a server-side actor identity" }, { status: 501 });
  let input: Record<string, unknown> = {};
  if (request.method === "POST") {
    try { input = await bodyObject(request); } catch { return json({ error: "invalid", message: "JSON object required" }, { status: 400 }); }
  }
  const control = openControl(deps.controlPath);
  const mailbox = openAnswersDb(deps.controlPath);
  let ledger: Database | null = null;
  try { ledger = new Database(deps.ledgerPath, { readonly: true }); } catch { /* recovery reports ledger_unavailable */ }
  const ctx: WaitReadContext = { control, mailbox, ledger, actor, now: Date.now(), processAlive: deps.processAlive, checkpointProbe: deps.checkpointProbe, observing: deps.conditionWaits };
  try {
    if (grantRoute) return await createResumeGrantWait(ctx, input, request.signal, deps.adapters);
    if (request.method === "GET" && waitId === null) {
      const [workId, itemId, state, limit] = ["work_id", "item_id", "state", "limit"].map((key) => url.searchParams.get(key));
      const filter = {
        ...(workId ? { work_id: workId } : {}),
        ...(itemId ? { item_id: itemId } : {}),
        // Validated by listConditionWaits against the closed WaitState set.
        ...(state ? { state: state as WaitState } : {}),
        ...(limit ? { limit: Number(limit) } : {}),
      };
      // The gate is server-resolved; the UI shows create/observation state only from this field.
      const gate = { enabled: deps.conditionWaits, reason: deps.conditionWaits ? null : "condition_waits_disabled" };
      return json({ items: listConditionWaits(control, filter).map((wait) => waitReadModel(ctx, wait)), gate });
    }
    if (request.method === "GET") {
      const wait = getConditionWait(control, waitId!);
      return wait ? json(waitReadModel(ctx, wait)) : json({ error: "not_found" }, { status: 404 });
    }
    if (waitId === null) {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(WAIT_BASELINE_TIMEOUT_MS)]);
      try {
        const wait = await createWait(control, input as CreateWaitInput, { actor, adapters: deps.adapters, mailbox, signal });
        const model = waitReadModel({ ...ctx, now: Date.now() }, wait);
        return json({ wait: model.wait, recovery_capability: model.recovery_capability }, { status: 201 });
      } catch (error) { return waitCreateError(ctx, error, signal); }
    }
    const extra = Object.keys(input).find((key) => key !== "expected_version" && key !== "reason");
    if (extra !== undefined) return json({ error: "invalid", message: `unexpected field ${extra}` }, { status: 400 });
    try {
      const wait = cancelConditionWait(control, waitId!, input.expected_version as number, { actor, reason: input.reason as string });
      return json({ wait: webConditionWait(wait, true) });
    } catch (error) {
      if (!(error instanceof ControlError)) throw error;
      if (error.code === "not_found") return json({ error: "not_found", message: error.message }, { status: 404 });
      if (error.code === "forbidden") return json({ error: "forbidden", message: error.message }, { status: 403 });
      if (error.code === "invalid") return json({ error: "invalid", message: error.message }, { status: 400 });
      return waitConflict(ctx, error, waitId, { expected_version: input.expected_version });
    }
  } catch (error) {
    if (error instanceof ControlError && error.code === "invalid") return json({ error: "invalid", message: error.message }, { status: 400 });
    throw error;
  } finally {
    ledger?.close(); mailbox.close(); control.close();
  }
}

/**
 * Creates an `authorized_resume` wait for the decision owner (§4.2 rule 5, §8.4): pins the resume grant for the
 * server-probed checkpoint of `stable_id` (`createResumeGrant`, owner-checked like wait creation), then creates the
 * wait bound to it. A wait that cannot be created closes the just-pinned grant so no consent outlives its wait —
 * unless a concurrent request already bound an unsettled wait to that exact target version.
 */
export async function createResumeGrantWait(ctx: WaitReadContext, input: Record<string, unknown>, requestSignal: AbortSignal, adapters: WaitSourceAdapters): Promise<Response> {
  const extra = Object.keys(input).find((key) => !Object.hasOwn(RESUME_GRANT_FIELDS, key));
  if (extra !== undefined) {
    return json({ error: "invalid", code: "server_derived_field", message: `unexpected field ${extra}: the checkpoint, grant and execution identity are server-derived` }, { status: 400 });
  }
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(WAIT_BASELINE_TIMEOUT_MS)]);
  let disposition: Extract<WaitDispositionInput, { kind: "authorized_resume" }>;
  try {
    disposition = createResumeGrant(ctx.control, ctx.mailbox, ctx.ledger, {
      work_id: input.work_id as string, item_id: input.item_id as string, condition: input.condition as WaitCondition,
      stable_id: input.stable_id as string, attempt_id: `resume-grant:${randomUUID()}`, execution_owner: WAIT_SERVICE_ACTOR,
      expires_at: input.deadline_at as number,
    }, { actor: ctx.actor, actor_source: "server", now: Date.now(), processAlive: ctx.processAlive, checkpointProbe: ctx.checkpointProbe });
  } catch (error) {
    if (error instanceof ControlError && error.code === "blocked" && error.message.startsWith("checkpoint_unavailable")) {
      return json({ error: "conflict", code: "checkpoint_unavailable", message: error.message }, { status: 409 });
    }
    return waitCreateError(ctx, error, signal);
  }
  const { consumer_owner: owner, approval_id: approvalId, target_version: version } = disposition.authorization;
  try {
    const wait = await createWait(ctx.control, {
      work_id: input.work_id as string, item_id: input.item_id as string, condition: input.condition as WaitCondition,
      deadline_at: input.deadline_at as number, disposition,
      ...(input.transient_budget === undefined ? {} : { transient_budget: input.transient_budget as number }),
    }, { actor: ctx.actor, adapters, mailbox: ctx.mailbox, signal });
    const model = waitReadModel({ ...ctx, now: Date.now() }, wait);
    return json({ wait: model.wait, recovery_capability: model.recovery_capability }, { status: 201 });
  } catch (error) {
    const bound = listConditionWaits(ctx.control, { work_id: input.work_id as string, item_id: input.item_id as string })
      .some((wait) => (wait.state === "watching" || wait.state === "ready")
        && wait.resume_grant?.approval_id === approvalId && wait.resume_grant.target_version === version);
    if (!bound) cancelTarget(ctx.mailbox, owner, approvalId, version);
    return waitCreateError(ctx, error, signal);
  }
}

export function trustedTargetBinding(db: Database, approvalId: string, effect: string): { workId?: string; contractRevision?: number; humanOnly: boolean } {
  const row = db.query("SELECT work_id,contract_revision FROM control_attention WHERE consumer_owner='extension' AND approval_id=? ORDER BY updated_at DESC LIMIT 1").get(approvalId) as { work_id:string; contract_revision:number } | null;
  if (!row) return { humanOnly: false };
  const work = getWork(db, row.work_id);
  const current = !!work?.contract && work.revision === row.contract_revision;
  return { workId: row.work_id, contractRevision: row.contract_revision, humanOnly: !current || !!work.contract!.scope.human_only_effects?.includes(effect) };
}


// Context handoff (docs/plans/overload-20260928-manager-chat.md §1.5): a brief
// delivered to a receiver session. Not a priority change, not an interruption.
export async function handoffRoute(request: Request, url: URL, controlPath: string): Promise<Response | null> {
  if (url.pathname !== "/api/handoff" && !url.pathname.startsWith("/api/handoff/")) return null;
  if (request.method === "POST" && !request.headers.get("sec-fetch-site") && !request.headers.get("sec-fetch-mode")) return json({ error: "forbidden" }, { status: 403 });
  let input: Record<string, unknown> = {};
  if (request.method === "POST") { try { input = await bodyObject(request); } catch { return json({ error: "invalid", message: "JSON object required" }, { status: 400 }); } }
  const control = openControl(controlPath);
  try {
    if (request.method === "POST" && url.pathname === "/api/handoff") {
      const receipt = createHandoffRequest(control, { source_kind: input.source_kind as HandoffSourceKind, source_id: input.source_id as string, target_kind: input.target_kind as "session", target_id: input.target_id as string, brief: input.brief as never, original_message: (input.original_message ?? null) as string | null });
      return json(receipt, { status: 201 });
    }
    if (request.method === "GET" && url.pathname === "/api/handoff") {
      expireStaleHandoffs(control);
      return json({ items: listHandoffs(control, (url.searchParams.get("state") || undefined) as HandoffState | undefined) });
    }
    if (request.method === "GET" && url.pathname === "/api/handoff/pending") {
      const targetId = url.searchParams.get("target_id");
      if (url.searchParams.get("target_kind") !== "session" || !targetId) return json({ error: "invalid", message: "target_kind=session and target_id are required" }, { status: 400 });
      expireStaleHandoffs(control);
      return json({ items: listPendingHandoffs(control, { target_kind: "session", target_id: targetId }) });
    }
    if (request.method === "GET" && url.pathname === "/api/handoff/returns") {
      const kind = url.searchParams.get("destination_kind"), id = url.searchParams.get("destination_id");
      if (!kind || !id) return json({ error: "invalid", message: "destination_kind and destination_id are required" }, { status: 400 });
      return json({ items: listHandoffReturns(control, { destination_kind: kind, destination_id: id }) });
    }
    const action = url.pathname.match(/^\/api\/handoff\/([^/]+)\/(read|ack|conclude)$/);
    if (request.method === "POST" && action) {
      const id = routeParameter(action[1]!);
      if (action[2] === "read") return json(markHandoffRead(control, id));
      if (action[2] === "ack") return json(acknowledgeHandoff(control, id, input.decision as HandoffAckDecision, typeof input.reason === "string" ? input.reason : ""));
      return json(recordHandoffConclusion(control, id, input.kind as HandoffConclusionKind, input.text as string));
    }
    return json({ error: "not found" }, { status: 404 });
  } catch (error) {
    return controlError(error);
  } finally { control.close(); }
}

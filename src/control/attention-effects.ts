import { Database } from "bun:sqlite";
import type { EffectObservation } from "../decision-bot/mailbox";
import { canonicalJson, enqueueControlEvent } from "./outbox";
import { ControlError, ensureControlSchema } from "./schema";
import {
  affectedAttention,
  assertNoInFlightAttention,
  attentionFrom,
  emitAttention,
  emitWork,
  parseObject,
  persistAttention,
  staleAttentionError,
  supersedeAttention,
  validateCardSnapshot,
  validateContract,
  validateStringArray,
  verifyAffectedSnapshot,
  workFrom,
} from "./store-helpers";
import { getWork } from "./work-store";
import {
  deriveAttentionMaterialInputs,
  getAttention,
  getAttentionMaterial,
  projectAttentionMaterialLocked,
} from "./attention-material";
import type {
  AttentionAuditLink,
  AttentionCardSnapshot,
  AttentionDecisionInput,
  AttentionItem,
  Contract,
  Work,
} from "./types";

export function explicitRemainingResponsibility(db: Database, item: AttentionItem, evidence: Record<string, unknown>): string {
  const observed = evidence.remaining_responsibility;
  if (typeof observed === "string" && observed.trim()) return observed.trim();
  const recorded = item.evidence.remaining_responsibility;
  if (typeof recorded === "string" && recorded.trim()) return recorded.trim();
  const work = getWork(db, item.work_id);
  const pendingHuman = work?.contract?.acceptance.filter((criterion) => criterion.kind === "human" && !criterion.evidence) ?? [];
  return pendingHuman.map((criterion) => criterion.description.trim()).filter(Boolean).join("; ");
}

/**
 * Projects a mailbox-accepted effect observation into Attention truth. The
 * supplied outbox_event_id is the source effect event correlation; this
 * projection enqueues its own deterministic `attention.effect_projected`
 * event in the same immediate transaction.
 */
export function projectAttentionEffect(
  db: Database,
  link: AttentionAuditLink,
  observation: EffectObservation,
  now = Date.now(),
): AttentionItem {
  ensureControlSchema(db);
  if (!link || typeof link !== "object" || !link.work_id?.trim() || !link.item_id?.trim()
    || !Number.isSafeInteger(link.item_revision) || link.item_revision < 1
    || !link.outbox_event_id?.trim()) throw new ControlError("invalid", "invalid attention audit link");
  if (!observation || typeof observation !== "object" || !observation.receiptId?.trim()
    || !observation.toolCallId?.trim() || !["succeeded", "failed", "unknown"].includes(observation.state)
    || !Number.isSafeInteger(observation.observedAt) || observation.observedAt < 0
    || !observation.evidence || typeof observation.evidence !== "object" || Array.isArray(observation.evidence)) {
    throw new ControlError("invalid", "invalid effect observation");
  }
  if (link.receipt_id !== observation.receiptId) throw new ControlError("invalid", "effect receipt does not match audit link");

  return db.transaction(() => {
    const accepted = db.query(`SELECT state,evidence,observed_at FROM receipt_effect_observations
      WHERE receipt_id=? AND tool_call_id=?`).get(observation.receiptId, observation.toolCallId) as
      { state: string; evidence: string; observed_at: number } | null;
    if (!accepted || accepted.state !== observation.state || accepted.observed_at !== observation.observedAt
      || accepted.evidence !== canonicalJson(observation.evidence)) {
      throw new ControlError("blocked", "effect observation was not accepted by mailbox");
    }
    const old = getAttention(db, link.item_id);
    if (!old) throw new ControlError("not_found", "attention item not found");
    if (old.work_id !== link.work_id || old.approval_id !== link.approval_id) throw new ControlError("invalid", "attention audit link does not match item");

    const prior = old.evidence.effect_projection as Record<string, unknown> | undefined;
    const sameObservation = prior?.receipt_id === observation.receiptId
      && prior?.tool_call_id === observation.toolCallId
      && prior?.observed_at === observation.observedAt
      && prior?.state === observation.state;
    if (sameObservation) return old;
    if (old.revision !== link.item_revision) throw staleAttentionError(old, link.item_revision);
    const priorObservedAt = typeof prior?.observed_at === "number" ? prior.observed_at : -1;
    if (observation.observedAt < priorObservedAt) return old;
    if (observation.observedAt === priorObservedAt) {
      throw new ControlError("conflict", "effect observations at the same time disagree");
    }

    const remaining = explicitRemainingResponsibility(db, old, observation.evidence);
    const succeeded = observation.state === "succeeded";
    const nextState: AttentionItem["state"] = succeeded ? (remaining ? "applying" : "resolved") : "open";
    const effectRecord = {
      kind: observation.toolCallId,
      evidence: observation.evidence,
      state: observation.state,
      observed_at: observation.observedAt,
    };
    const priorEffects = Array.isArray(old.evidence.occurred_effects) ? old.evidence.occurred_effects : [];
    const auditLink = { ...link };
    const item: AttentionItem = {
      ...old,
      revision: old.revision + 1,
      state: nextState,
      effect_state: observation.state,
      effect_detail: typeof observation.evidence.reason === "string" ? observation.evidence.reason : null,
      evidence: {
        ...old.evidence,
        occurred_effects: [...priorEffects, effectRecord],
        remaining_responsibility: remaining || undefined,
        effect_projection: {
          receipt_id: observation.receiptId,
          tool_call_id: observation.toolCallId,
          observed_at: observation.observedAt,
          state: observation.state,
          audit_link: auditLink,
        },
        ...(succeeded && !remaining ? { effect_verified_at: observation.observedAt } : {}),
      },
      updated_at: now,
    };
    if (!db.query(`UPDATE control_attention SET revision=?,state=?,effect_state=?,effect_detail=?,evidence=?,updated_at=?
      WHERE item_id=? AND revision=?`).run(item.revision, item.state, item.effect_state, item.effect_detail, JSON.stringify(item.evidence), now, item.item_id, old.revision).changes) {
      throw staleAttentionError(getAttention(db, item.item_id) ?? old, link.item_revision);
    }
    const detail = { audit_link: auditLink, observation: effectRecord, remaining_responsibility: remaining };
    db.query("INSERT INTO control_attention_events(item_id,revision,kind,detail,created_at) VALUES (?,?,?,?,?)")
      .run(item.item_id, item.revision, "effect_projected", JSON.stringify(detail), now);
    enqueueControlEvent(db, {
      entity_id: item.item_id,
      entity_version: item.revision,
      kind: "attention.effect_projected",
      work_id: item.work_id,
      item_id: item.item_id,
      payload: { attention: item, audit_link: auditLink, observation: effectRecord },
    }, now);
    return item;
  }).immediate() as AttentionItem;
}

// 权威收口：对一张 attention 卡做一次带 revision CAS 的结论落地。
// accepted → resolved/succeeded；rejected → superseded/succeeded（拒绝已生效，不表示提交成功）。
// 写 control_attention_events + enqueue outbox(attention.resolved)，替代 manage 层裸写。
export function recordAttentionResolution(
  db: Database,
  itemId: string,
  expectedRevision: number,
  input: { verdict: "accepted" | "rejected"; actor: string; evidence: Record<string, unknown> },
  now = Date.now(),
): AttentionItem {
  ensureControlSchema(db);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new ControlError("invalid", "expected revision must be a positive integer");
  if (input.verdict !== "accepted" && input.verdict !== "rejected") throw new ControlError("invalid", "verdict must be accepted or rejected");
  if (typeof input.actor !== "string" || !input.actor.trim()) throw new ControlError("invalid", "actor is required");
  if (!input.evidence || typeof input.evidence !== "object" || Array.isArray(input.evidence)) throw new ControlError("invalid", "invalid evidence");
  const accepted = input.verdict === "accepted";
  const tx = db.transaction(() => {
    const old = getAttention(db, itemId);
    if (!old) throw new ControlError("not_found", "attention item not found");
    if (old.revision !== expectedRevision) throw new ControlError("conflict", "stale attention revision");
    if (old.state !== "open" || old.effect_state !== "not_started") throw new ControlError("blocked", "attention decision is already settled");
    if (old.expires_at !== null && old.expires_at <= now) throw new ControlError("blocked", "attention decision has expired");
    const item: AttentionItem = {
      ...old,
      revision: old.revision + 1,
      state: accepted ? "resolved" : "superseded",
      effect_state: "succeeded",
      acknowledged_at: accepted ? now : old.acknowledged_at,
      evidence: { ...old.evidence, ...input.evidence, selected_option: accepted ? "accept" : "reject", decided_at: now,
        decision_actor: input.actor, effect_verified_at: now, resolution: { verdict: input.verdict, actor: input.actor, resolved_at: now } },
      updated_at: now,
    };
    persistAttention(db, old, item, "resolved", { verdict: input.verdict, actor: input.actor, evidence: input.evidence }, now);
    const actorClean = input.actor.trim();
    if (accepted && old.work_id && !["agent", "system", "bot", "worker"].includes(actorClean.toLowerCase())) {
      const hasVerifiedCol = db
        .query("SELECT 1 FROM pragma_table_info('personal_memory_docs') WHERE name='verified_at'")
        .get();
      if (hasVerifiedCol) {
        db.query(
          "UPDATE personal_memory_docs SET verified_at=?, verified_by=? WHERE resource='topics' AND doc_id=? AND deleted=0",
        ).run(new Date(now).toISOString(), actorClean, old.work_id);
      }
    }
    return item;
  });
  return tx.immediate() as AttentionItem;
}

export type SupersedeInput = { reason: string; actor: string; evidence?: Record<string, unknown> };

export function validateSupersedeInput(input: SupersedeInput): void {
  if (typeof input.reason !== "string" || !input.reason.trim()) throw new ControlError("invalid", "reason is required");
  if (typeof input.actor !== "string" || !input.actor.trim()) throw new ControlError("invalid", "actor is required");
  if (input.evidence !== undefined && (!input.evidence || typeof input.evidence !== "object" || Array.isArray(input.evidence))) throw new ControlError("invalid", "invalid evidence");
}

// 单卡权威 supersede：open/applying → superseded，带 revision CAS + events(attention.superseded) + outbox。
// 与合同修订触发的 private supersedeAttention 不同：manage 层触发（work alias、manifest 漂移）没有 work revision 语义，
// 因此不写 superseded_by_work_revision，改写 superseded_reason / superseded_by_actor。
// 幂等：同 reason 重复 supersede 已 superseded 的卡，直接返回旧卡，不 bump revision、不重复发事件。
export function supersedeAttentionById(
  db: Database,
  itemId: string,
  expectedRevision: number,
  input: SupersedeInput,
  now = Date.now(),
): AttentionItem {
  ensureControlSchema(db);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new ControlError("invalid", "expected revision must be a positive integer");
  validateSupersedeInput(input);
  const tx = db.transaction(() => {
    const old = getAttention(db, itemId);
    if (!old) throw new ControlError("not_found", "attention item not found");
    const existingReason = (old.evidence as Record<string, unknown>)?.superseded_reason;
    if (old.state === "superseded" && existingReason === input.reason) return old;
    if (old.revision !== expectedRevision) throw new ControlError("conflict", "stale attention revision");
    if (old.state === "superseded") throw new ControlError("conflict", "attention card already superseded");
    const detail: Record<string, unknown> = { reason: input.reason, actor: input.actor, ...(input.evidence ?? {}) };
    const item: AttentionItem = {
      ...old,
      revision: old.revision + 1,
      state: "superseded",
      updated_at: now,
      evidence: { ...old.evidence, ...(input.evidence ?? {}), superseded_reason: input.reason, superseded_by_actor: input.actor },
    };
    persistAttention(db, old, item, "superseded", detail, now);
    return item;
  });
  return tx.immediate() as AttentionItem;
}

// 批量 supersede：把某 work 下所有 open/applying 的卡逐张 CAS supersede。
// 用于 aliasWork/redirect：旧 work 的 attention 被新 work 取代。resolved/superseded 卡不动。
// 返回实际 supersede 的张数。逐张调 supersedeAttentionById，保留 per-card 事件与 outbox。
export function supersedeOpenAttentionByWork(
  db: Database,
  workId: string,
  input: SupersedeInput,
  now = Date.now(),
): number {
  ensureControlSchema(db);
  if (typeof workId !== "string" || !workId.trim()) throw new ControlError("invalid", "work_id is required");
  validateSupersedeInput(input);
  const rows = db.query("SELECT item_id FROM control_attention WHERE work_id=? AND state IN ('open','applying') ORDER BY item_id").all(workId) as { item_id: string }[];
  let count = 0;
  for (const row of rows) {
    const old = getAttention(db, row.item_id);
    if (!old) continue;
    supersedeAttentionById(db, row.item_id, old.revision, input, now);
    count++;
  }
  return count;
}

// 外部效果确认式 resolve：open/applying → resolved/succeeded，带 CAS + events(attention.resolved) + outbox。
// 语义守卫：effect_state=failed 的卡不得写成 succeeded；superseded 的卡不得被外部成功复活。
// 幂等：已 resolved/succeeded 且 revision 匹配 → 返回旧卡；已 superseded → 返回旧卡（不覆盖）。
// 调用方先用 getAttention 读 expectedRevision；卡缺失由调用方自行 no-op（与原裸 UPDATE 0 行等价）。
export function resolveAttentionByExternalSuccess(
  db: Database,
  itemId: string,
  expectedRevision: number,
  input: { actor: string; evidence?: Record<string, unknown> },
  now = Date.now(),
): AttentionItem {
  ensureControlSchema(db);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new ControlError("invalid", "expected revision must be a positive integer");
  if (typeof input.actor !== "string" || !input.actor.trim()) throw new ControlError("invalid", "actor is required");
  if (input.evidence !== undefined && (!input.evidence || typeof input.evidence !== "object" || Array.isArray(input.evidence))) throw new ControlError("invalid", "invalid evidence");
  const tx = db.transaction(() => {
    const old = getAttention(db, itemId);
    if (!old) throw new ControlError("not_found", "attention item not found");
    if (old.effect_state === "failed") throw new ControlError("invalid", "cannot resolve a failed effect as succeeded");
    if (old.state === "superseded") return old;
    if (old.state === "resolved" && old.effect_state === "succeeded") {
      if (old.revision !== expectedRevision) throw new ControlError("conflict", "stale attention revision");
      return old;
    }
    if (old.state !== "open" && old.state !== "applying") throw new ControlError("invalid", "attention card is not resolvable");
    if (old.revision !== expectedRevision) throw new ControlError("conflict", "stale attention revision");
    const detail: Record<string, unknown> = { actor: input.actor, ...(input.evidence ?? {}), external_success: true };
    const item: AttentionItem = {
      ...old,
      revision: old.revision + 1,
      state: "resolved",
      effect_state: "succeeded",
      updated_at: now,
      evidence: { ...old.evidence, ...(input.evidence ?? {}), resolved_externally_by: input.actor, resolved_at: now },
    };
    persistAttention(db, old, item, "resolved", detail, now);
    return item;
  });
  return tx.immediate() as AttentionItem;
}

export function resolveAttentionDecision(db: Database, itemId: string, expectedRevision: number, input: AttentionDecisionInput, now = Date.now(), actor?: string): AttentionItem {
  ensureControlSchema(db);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !input || typeof input !== "object" || typeof input.selected_option !== "string" || !input.selected_option.trim()) throw new ControlError("invalid", "selected_option is required");
  if (input.expected_contract_revision !== undefined && (!Number.isSafeInteger(input.expected_contract_revision) || input.expected_contract_revision < 1)) throw new ControlError("invalid", "expected contract revision must be a positive integer");
  const snapshot = input.affected_cards === undefined ? undefined : validateCardSnapshot(input.affected_cards);
  const tx = db.transaction(() => {
    const old = getAttention(db, itemId);
    if (!old) throw new ControlError("not_found", "attention item not found");
    if (old.revision !== expectedRevision) throw new ControlError("conflict", "stale attention revision");
    if (input.material_fingerprint !== undefined && getAttentionMaterial(db, itemId)?.fingerprint !== input.material_fingerprint) {
      throw staleAttentionError(old, expectedRevision);
    }
    if (old.state !== "open" || old.effect_state !== "not_started") throw new ControlError("blocked", "attention decision is not open");
    if (old.expires_at !== null && old.expires_at <= now) throw new ControlError("blocked", "attention decision has expired; refresh the decision basis");
    if (old.approval_id) throw new ControlError("blocked", "approval-linked attention must use answer consumer");
    if (!old.options.includes(input.selected_option)) throw new ControlError("invalid", "selected_option is not an available option");
    if (!["stop", "continue", "narrow"].includes(input.selected_option)) throw new ControlError("invalid", "unsupported generic decision option");
    if (input.selected_option === "narrow") {
      if (!input.replacement_contract || typeof input.reason !== "string" || !input.reason.trim()) throw new ControlError("invalid", "narrow requires replacement_contract and reason");
      validateContract(input.replacement_contract);
    } else if (input.replacement_contract !== undefined || snapshot !== undefined) {
      throw new ControlError("invalid", "contract revision fields are only valid for narrow");
    }
    const work = getWork(db, old.work_id);
    if (!work) throw new ControlError("not_found", "work not found");
    if (work.revision !== old.contract_revision) throw new ControlError("conflict", "attention contract revision is stale");
    // 三入口同步复验（内联，避免循环导入 context-propagation.ts）。
    // 读-检查-消费绑定在同一 immediate 事务内，避免"检查后变化"竞态。
    // context 域判定：attention 带 context 证据对象，或 work 在 context-pool 中登记了问题。
    // 纯 legacy（无 contract/decision_owner 且无 context 对象）保持兼容；其余一律 fail-closed。
    const evidenceObjId = typeof old.evidence.object_id === "string" ? (old.evidence.object_id as string) : null;
    const evidenceRev = typeof old.evidence.revision === "number" ? old.evidence.revision : null;
    const workHasContext = !!db.query("SELECT 1 FROM control_context_problems WHERE work_id=? LIMIT 1").get(old.work_id);
    const isContextDecision = !!evidenceObjId || workHasContext;
    const decisionOwner = work.contract?.decision_owner;

    // 3a. 权限复验 fail-closed。
    if (actor !== undefined && actor !== null && actor.trim()) {
      // actor 已提供。仅当 work 有 decision_owner 或涉及 context 时才强制授权；
      // 纯 legacy（无 contract/decision_owner 且无 context）保持兼容。
      const needsAuth = !!decisionOwner || isContextDecision;
      if (needsAuth) {
        const trimmedActor = actor.trim();
        // shares 是对象级跨 work 引用授权（无 actor 列），不能充当 work 级决策入口授权。
        // 决策 resolve 仅 decision_owner 本人可执行，与 context-assembler.assertWorkAccess 一致；非 owner 一律 fail-closed。
        if (!(decisionOwner && decisionOwner === trimmedActor)) {
          throw new ControlError("blocked", "permission_denied: actor not authorized for this work");
        }
      }
    } else if (decisionOwner || isContextDecision) {
      throw new ControlError("blocked", "permission_denied: actor identity required");
    }
    // context 决策必须有 decision_owner；无 owner 却访问 context 对象 → 拒绝。
    if (isContextDecision && !decisionOwner) {
      throw new ControlError("blocked", "permission_denied: work has no decision_owner but context access required");
    }

    // 3b. contract 版本复验 fail-closed。
    // staleness 已由上方无条件的 work.revision === old.contract_revision 绑定兜底
    // （attention 创建时即记录 contract_revision，漂移即拒）。客户端如额外携带
    // expected_contract_revision，必须与当前 work.revision 一致，否则拒绝。
    if (input.expected_contract_revision !== undefined && input.expected_contract_revision !== work.revision) {
      throw new ControlError("blocked", "stale_or_revoked: contract revision mismatch");
    }

    // 3c. 证据复验：context 证据对象未被 purged。
    if (evidenceObjId && typeof evidenceRev === "number") {
      const purgedRow = db.query("SELECT purged_at FROM control_context_objects WHERE object_id=? AND purged_at IS NOT NULL").get(evidenceObjId) as { purged_at: string } | null;
      if (purgedRow) throw new ControlError("blocked", "evidence_mismatch: evidence has been purged");
    }
    if (work.state !== "active") throw new ControlError("blocked", "work is not active");
    const workRevision = work.revision + 1;
    assertNoInFlightAttention(db, work.work_id, workRevision);
    const applicable = affectedAttention(db, work.work_id, workRevision, itemId);
    verifyAffectedSnapshot(snapshot, old, applicable);
    const applying: AttentionItem = { ...old, revision: old.revision + 1, state: "applying", effect_state: "applying", updated_at: now, evidence: { ...old.evidence, selected_option: input.selected_option, decision_reason: input.reason ?? null, decided_at: now, decision_actor: actor?.trim() ?? null } };
    persistAttention(db, old, applying, "applying", { selected_option: input.selected_option }, now);
    let contract = work.contract;
    let state: Work["state"] = work.state;
    let workKind = "work.continued";
    if (input.selected_option === "stop") { state = "stopped"; workKind = "work.stopped"; }
    if (input.selected_option === "narrow") { contract = input.replacement_contract!; workKind = "contract.revised"; db.query("INSERT INTO control_contract_revisions VALUES (?,?,?,?,?)").run(work.work_id, workRevision, JSON.stringify(contract), input.reason, now); }
    if (!db.query("UPDATE control_works SET revision=?,state=?,contract=?,updated_at=? WHERE work_id=? AND revision=? AND state='active'").run(workRevision, state, contract ? JSON.stringify(contract) : null, now, work.work_id, work.revision).changes) throw new ControlError("conflict", "stale work revision");
    for (const prior of applicable) supersedeAttention(db, prior, workRevision, { superseded_by_item_id: itemId, superseded_reason: input.reason ?? null }, now);
    const changedWork: Work = { ...work, revision: workRevision, state, contract, updated_at: now };
    emitWork(db, changedWork, workKind);
    const resolved: AttentionItem = { ...applying, revision: applying.revision + 1, state: "resolved", effect_state: "succeeded", contract_revision: workRevision, updated_at: now, evidence: { ...applying.evidence, effect_verified_at: now } };
    persistAttention(db, applying, resolved, "resolved", { selected_option: input.selected_option, work_revision: workRevision }, now);
    return resolved;
  });
  return tx.immediate() as AttentionItem;
}

export function resolveAttention(
  db: Database,
  itemId: string,
  input: AttentionDecisionInput,
  actor: string,
  now = Date.now(),
): AttentionItem {
  ensureControlSchema(db);
  if (!Number.isSafeInteger(input?.attention_revision) || input.attention_revision! < 1) {
    throw new ControlError("invalid", "attention_revision is required");
  }
  const current = getAttention(db, itemId);
  if (!current) throw new ControlError("not_found", "attention item not found");
  if (current.revision !== input.attention_revision) throw staleAttentionError(current, input.attention_revision!);
  const material = getAttentionMaterial(db, itemId);
  if (!input.material_fingerprint || !material || material.fingerprint !== input.material_fingerprint) {
    throw staleAttentionError(current, input.attention_revision!);
  }
  return resolveAttentionDecision(db, itemId, input.attention_revision!, input, now, actor);
}

export function actOnAttention(db: Database, itemId: string, expectedRevision: number, action: "ack" | "defer" | "resolve", input: { defer_until?: number; reason?: string; selected_option?: string; replacement_contract?: Contract; expected_contract_revision?: number; affected_cards?: AttentionCardSnapshot[] } = {}, actor?: string, now = Date.now()): AttentionItem {
  if (action === "resolve") return resolveAttentionDecision(db, itemId, expectedRevision, input as AttentionDecisionInput, now, actor);
  ensureControlSchema(db);
  const tx = db.transaction(() => {
    const old = getAttention(db, itemId);
    if (!old) throw new ControlError("not_found", "attention item not found");
    if (old.revision !== expectedRevision) throw new ControlError("conflict", "stale attention revision");
    if (action === "defer" && (!Number.isSafeInteger(input.defer_until) || input.defer_until! <= now)) throw new ControlError("invalid", "defer_until must be an integer timestamp in future");
    const item = { ...old, revision: old.revision + 1, updated_at: now };
    if (action === "ack") item.acknowledged_at = now;
    else if (action === "defer") item.defer_until = input.defer_until!;
    else throw new ControlError("invalid", "unsupported attention action");
    persistAttention(db, old, item, action, input as Record<string, unknown>, now);
    return item;
  });
  return tx.immediate() as AttentionItem;
}
export function recordAttentionFeedback(db:Database,itemId:string,expectedRevision:number,useful:boolean,reason?:string,now=Date.now()):void {ensureControlSchema(db);const tx=db.transaction(()=>{const item=getAttention(db,itemId);if(!item)throw new ControlError("not_found","attention item not found");if(item.revision!==expectedRevision)throw new ControlError("conflict","stale attention revision");try{db.query("INSERT INTO control_feedback VALUES (?,?,?,?,?)").run(itemId,expectedRevision,useful?1:0,reason??null,now);}catch{throw new ControlError("conflict","feedback already recorded");}enqueueControlEvent(db,{entity_id:itemId,entity_version:expectedRevision,kind:"attention.feedback",work_id:item.work_id,item_id:itemId,payload:{item_id:itemId,revision:expectedRevision,useful,reason:reason??null}},now);});tx.immediate();}

/** Atomically activate a candidate and publish the same audited revision as contract edits. */

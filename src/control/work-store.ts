import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { ensureRootProblem } from "./context-pool";
import { canonicalJson, enqueueControlEvent } from "./outbox";
import { workDependencyEntityId } from "./projection";
import { ControlError, ensureControlSchema } from "./schema";
import {
  affectedAttention,
  assertNoInFlightAttention,
  emitWork,
  ensureRootProblemLocked,
  parseObject,
  supersedeAttention,
  validateContract,
  workFrom,
} from "./store-helpers";
import { getAttention, upsertAttention } from "./attention-material";
import {
  assertDecisionOwner,
  boundedText,
  exactId,
  plainFields,
  safeInteger,
  UNSETTLED_WAIT,
} from "./wait-validation";
import type {
  AttentionCardSnapshot,
  AttentionItem,
  Contract,
  ContractRevisionPreview,
  Work,
  WorkAuthority,
  WorkDependencyEdge,
  WorkOrigin,
} from "./types";

export function createWork(
  db: Database,
  input: {
    work_id?: string;
    title: string;
    source: string;
    source_id?: string;
    contract?: Contract;
    candidate?: boolean;
    parent_work_id?: string | null;
    authority?: WorkAuthority;
    origin?: WorkOrigin | null;
    priority?: number;
    dedupe_key?: string | null;
    next_run_at?: number | null;
    goal_digest?: string | null;
  },
  now = Date.now(),
): Work {
  ensureControlSchema(db);
  if (typeof input.title!=="string"||!input.title.trim()||typeof input.source!=="string"||!input.source.trim()||input.source_id!==undefined&&(typeof input.source_id!=="string"||!input.source_id.trim())||input.candidate!==undefined&&typeof input.candidate!=="boolean") throw new ControlError("invalid", "invalid work input");
  if (input.authority!==undefined&&!["clue","owner_instruction","approved_proposal"].includes(input.authority)) throw new ControlError("invalid", "invalid work authority");
  if (input.contract) validateContract(input.contract);
  const tx=db.transaction(()=>{
    if (input.source_id) {
      const existing=db.query("SELECT * FROM control_works WHERE source=? AND source_id=?").get(input.source,input.source_id) as Record<string,unknown>|null;
      if (existing) {
        const work=workFrom(existing);const requestedState=input.candidate?"candidate":"active";const requestedContract=input.contract??null;
        if(work.title!==input.title||work.state!==requestedState||JSON.stringify(work.contract)!==JSON.stringify(requestedContract))throw new ControlError("conflict","source identity already bound to different work");
        if(work.state==="active") ensureRootProblemLocked(db,work.work_id,now);
        return work;
      }
    }
    if (input.dedupe_key) {
      const deduped=db.query("SELECT * FROM control_works WHERE dedupe_key=?").get(input.dedupe_key) as Record<string,unknown>|null;
      if (deduped) return workFrom(deduped);
    }
    const workId = input.work_id?.trim() || randomUUID();
    const authority: WorkAuthority = input.authority ?? (input.candidate ? "clue" : "owner_instruction");
    const priority = input.priority ?? 3;
    db.query(
      `INSERT INTO control_works(
        work_id,title,source,source_id,state,revision,contract,
        parent_work_id,authority,origin_json,priority,dedupe_key,attempt_count,next_run_at,goal_digest,
        created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?)`,
    ).run(
      workId,
      input.title,
      input.source,
      input.source_id ?? null,
      input.candidate ? "candidate" : "active",
      1,
      input.contract ? JSON.stringify(input.contract) : null,
      input.parent_work_id ?? null,
      authority,
      input.origin ? JSON.stringify(input.origin) : null,
      priority,
      input.dedupe_key ?? null,
      input.next_run_at ?? null,
      input.goal_digest ?? null,
      now,
      now,
    );
    const work = workFrom(db.query("SELECT * FROM control_works WHERE work_id=?").get(workId) as Record<string, unknown>);
    if(work.contract) db.query("INSERT INTO control_contract_revisions VALUES (?,?,?,?,?)").run(work.work_id,1,JSON.stringify(work.contract),"created",now);
    if(work.state==="active") ensureRootProblemLocked(db, work.work_id, now);
    emitWork(db,work,"work.created"); return work;
  }); return tx.immediate() as Work;
}
export function getWork(db:Database,workId:string):Work|null { ensureControlSchema(db); const row=db.query("SELECT * FROM control_works WHERE work_id=?").get(workId) as Record<string,unknown>|null; return row?workFrom(row):null; }
export function listWorks(db:Database):Work[] { ensureControlSchema(db); return (db.query("SELECT * FROM control_works ORDER BY updated_at DESC,work_id").all() as Record<string,unknown>[]).map(workFrom); }

export function reviseContract(db: Database, workId: string, expectedRevision: number, contract: Contract, reason: string, now = Date.now()): Work {
  ensureControlSchema(db);
  validateContract(contract);
  if (typeof reason !== "string" || !reason.trim()) throw new ControlError("invalid", "reason is required");
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new ControlError("invalid", "expected revision must be a positive integer");
  const tx = db.transaction(() => {
    const old = getWork(db, workId);
    if (!old) throw new ControlError("not_found", "work not found");
    if (old.revision !== expectedRevision) throw new ControlError("conflict", "stale work revision");
    const revision = old.revision + 1;
    assertNoInFlightAttention(db, workId, revision);
    if (!db.query("UPDATE control_works SET revision=?,contract=?,updated_at=? WHERE work_id=? AND revision=?").run(revision, JSON.stringify(contract), now, workId, expectedRevision).changes) throw new ControlError("conflict", "stale work revision");
    db.query("INSERT INTO control_contract_revisions VALUES (?,?,?,?,?)").run(workId, revision, JSON.stringify(contract), reason, now);
    const stale = affectedAttention(db, workId, revision);
    for (const item of stale) supersedeAttention(db, item, revision, { superseded_reason: reason }, now);
    const work = { ...old, revision, contract, updated_at: now };
    emitWork(db, work, "contract.revised");
    return work;
  });
  return tx.immediate() as Work;
}

export function redirectWork(db:Database,workId:string,expectedRevision:number,input:{reason:string;affected_work_ids:string[];action:"activate"|"pause"|"stop";evidence?:Record<string,unknown>},now=Date.now()):Work {
  ensureControlSchema(db); if(!Number.isSafeInteger(expectedRevision)||expectedRevision<1||!input||typeof input!=="object"||typeof input.reason!=="string"||!input.reason.trim()||!Array.isArray(input.affected_work_ids)||input.affected_work_ids.some(id=>typeof id!=="string"||!id.trim())||!["activate","pause","stop"].includes(input.action)||input.evidence!==undefined&&(!input.evidence||typeof input.evidence!=="object"||Array.isArray(input.evidence))) throw new ControlError("invalid","invalid redirect input");
  const tx=db.transaction(()=>{const old=getWork(db,workId);if(!old)throw new ControlError("not_found","work not found");if(old.revision!==expectedRevision)throw new ControlError("conflict","stale work revision");
    const revision=old.revision+1; const state=input.action==="activate"?"active":input.action==="stop"?"stopped":old.state;
    if(!db.query("UPDATE control_works SET revision=?,state=?,updated_at=? WHERE work_id=? AND revision=?").run(revision,state,now,workId,expectedRevision).changes)throw new ControlError("conflict","stale work revision");
    // activate 可把 candidate/stopped/completed 翻成 active，激活瞬间必须有根 problem，否则 orchestrator 注入后 fact 断流。
    if(state==="active") ensureRootProblemLocked(db,workId,now);
    db.query("INSERT INTO control_redirects VALUES (?,?,?,?,?,?,?)").run(workId,revision,input.reason,JSON.stringify(input.affected_work_ids),input.action,JSON.stringify(input.evidence??{}),now);
    const work={...old,revision,state,updated_at:now};emitWork(db,work,"work.redirected");return work;});return tx.immediate() as Work;
}

export function recordStopCondition(db:Database,workId:string,conditionId:string,evidence:Record<string,unknown>,now=Date.now(),expectedRevision?:number):AttentionItem {
  ensureControlSchema(db);if(expectedRevision!==undefined&&(!Number.isSafeInteger(expectedRevision)||expectedRevision<1))throw new ControlError("invalid","expected revision must be a positive integer");if(!evidence||typeof evidence!=="object"||Array.isArray(evidence))throw new ControlError("invalid","invalid stop evidence");
  const tx=db.transaction(()=>{const work=getWork(db,workId);if(!work||!work.contract)throw new ControlError("not_found","work contract not found");if(expectedRevision!==undefined&&work.revision!==expectedRevision)throw new ControlError("conflict","stale work revision");const condition=work.contract.stop_conditions.find(x=>x.id===conditionId);if(!condition)throw new ControlError("invalid","unknown stop condition");
    const itemId=`stop:${workId}:${conditionId}`;const existing=getAttention(db,itemId);
    return upsertAttention(db,{item_id:itemId,work_id:workId,state:"open",effect_state:"not_started",urgency:condition.kind==="hard"?"now":"inbox",conclusion:`Stop condition triggered: ${condition.description}`,trigger:condition.description,impact:condition.kind==="hard"?"New controlled effects must stop until resolved.":"Continuation requires owner judgment.",recommendation:condition.kind==="hard"?"stop":"review",options:["continue","narrow","stop"],owner:work.contract.decision_owner,expires_at:null,source_link:null,approval_id:null,consumer_owner:null,contract_revision:work.revision,decision_mode:"human_only",evidence,...(existing?{expected_revision:existing.revision}:{})},now);
  });return tx.immediate() as AttentionItem;
}


export function previewContractRevision(db: Database, workId: string, expectedRevision: number, replacementContract: Contract): ContractRevisionPreview {
  ensureControlSchema(db);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new ControlError("invalid", "expected revision must be a positive integer");
  validateContract(replacementContract);
  const work = getWork(db, workId);
  if (!work) throw new ControlError("not_found", "work not found");
  if (work.revision !== expectedRevision) throw new ControlError("conflict", "stale work revision");
  assertNoInFlightAttention(db, workId, expectedRevision + 1);
  return {
    current_contract: work.contract,
    current_revision: work.revision,
    affected_cards: affectedAttention(db, workId, expectedRevision + 1).map(({ item_id, conclusion, revision }) => ({ item_id, conclusion, revision })),
  };
}


export function promoteWork(db: Database, workId: string, expectedRevision: number, contract: Contract, reason: string, now = Date.now()): Work {
  return db.transaction(() => {
    const work = getWork(db, workId);
    if (!work) throw new ControlError("not_found", "work not found");
    if (work.state !== "candidate") throw new ControlError("conflict", "work is not a candidate");
    if (work.revision !== expectedRevision) throw new ControlError("conflict", "work revision changed");
    validateContract(contract);
    reviseContract(db, workId, expectedRevision, contract, reason, now);
    db.run("UPDATE control_works SET state='active',updated_at=? WHERE work_id=? AND state='candidate'", [now,workId]);
    const promoted = getWork(db, workId)!;
    ensureRootProblemLocked(db, workId, now);
    emitWork(db, promoted, "work.promoted", {reason});
    return getWork(db, workId)!;
  }).immediate();
}

// ── Phase B: condition waits, prerequisite edges and Work completion (phaseB contract §§3–7) ──


export function edgeFrom(row: Record<string, unknown>): WorkDependencyEdge {
  return { work_id: row.work_id as string, prerequisite_work_id: row.prerequisite_work_id as string, revision: row.revision as number,
    state: row.state as WorkDependencyEdge["state"], created_by: row.created_by as string, created_at: row.created_at as number };
}

export function getActiveDependencyEdge(db: Database, workId: string, prerequisiteWorkId: string): WorkDependencyEdge | null {
  ensureControlSchema(db);
  const row = db.query("SELECT * FROM control_work_dependencies WHERE work_id=? AND prerequisite_work_id=? AND state='active'").get(workId, prerequisiteWorkId) as Record<string, unknown> | null;
  return row ? edgeFrom(row) : null;
}

export function createWorkDependency(
  db: Database,
  input: { work_id: string; prerequisite_work_id: string; actor: string; now?: number },
): WorkDependencyEdge {
  ensureControlSchema(db);
  const fields = plainFields(input, ["work_id", "prerequisite_work_id", "actor", "now"], "dependency input");
  const workId = exactId(fields.work_id, "work_id");
  const prerequisiteWorkId = exactId(fields.prerequisite_work_id, "prerequisite_work_id");
  const actor = exactId(fields.actor, "actor");
  const now = fields.now === undefined ? Date.now() : safeInteger(fields.now, "now", 0);
  if (workId === prerequisiteWorkId) throw new ControlError("invalid", "work cannot depend on itself");
  return db.transaction(() => {
    const work = getWork(db, workId);
    if (!work) throw new ControlError("not_found", "work not found");
    if (!getWork(db, prerequisiteWorkId)) throw new ControlError("not_found", "prerequisite work not found");
    assertDecisionOwner(work, actor);
    const select = db.query("SELECT * FROM control_work_dependencies WHERE work_id=? AND prerequisite_work_id=?");
    const row = select.get(workId, prerequisiteWorkId) as Record<string, unknown> | null;
    if (!row) {
      db.query("INSERT INTO control_work_dependencies(work_id,prerequisite_work_id,revision,state,created_by,created_at,updated_at) VALUES (?,?,1,'active',?,?,?)")
        .run(workId, prerequisiteWorkId, actor, now, now);
    } else {
      const prior = edgeFrom(row);
      if (prior.state === "active") throw new ControlError("conflict", "dependency is already active");
      // Re-activation is a new active relation: new revision, so waits bound to an older revision stay unavailable.
      if (!db.query("UPDATE control_work_dependencies SET revision=?,state='active',created_by=?,created_at=?,updated_at=? WHERE work_id=? AND prerequisite_work_id=? AND revision=? AND state='revoked'")
        .run(prior.revision + 1, actor, now, now, workId, prerequisiteWorkId, prior.revision).changes) throw new ControlError("conflict", "stale dependency revision");
    }
    const edge = edgeFrom(select.get(workId, prerequisiteWorkId) as Record<string, unknown>);
    enqueueControlEvent(db, { entity_id: workDependencyEntityId(workId, prerequisiteWorkId), entity_version: edge.revision, kind: "work.dependency_created", work_id: workId, payload: { edge, actor } }, now);
    return edge;
  }).immediate() as WorkDependencyEdge;
}

export function revokeWorkDependency(
  db: Database,
  workId: string,
  prerequisiteWorkId: string,
  expectedRevision: number,
  input: { actor: string; reason: string; now?: number },
): WorkDependencyEdge {
  ensureControlSchema(db);
  exactId(workId, "work_id");
  exactId(prerequisiteWorkId, "prerequisite_work_id");
  safeInteger(expectedRevision, "expected revision", 1);
  const fields = plainFields(input, ["actor", "reason", "now"], "dependency revoke input");
  const actor = exactId(fields.actor, "actor");
  const reason = boundedText(fields.reason, "reason");
  const now = fields.now === undefined ? Date.now() : safeInteger(fields.now, "now", 0);
  return db.transaction(() => {
    const select = db.query("SELECT * FROM control_work_dependencies WHERE work_id=? AND prerequisite_work_id=?");
    const row = select.get(workId, prerequisiteWorkId) as Record<string, unknown> | null;
    if (!row) throw new ControlError("not_found", "dependency not found");
    assertDecisionOwner(getWork(db, workId)!, actor);
    const prior = edgeFrom(row);
    if (prior.state !== "active") throw new ControlError("conflict", "dependency is already revoked");
    if (prior.revision !== expectedRevision) throw new ControlError("conflict", "stale dependency revision");
    if (!db.query("UPDATE control_work_dependencies SET revision=?,state='revoked',updated_at=? WHERE work_id=? AND prerequisite_work_id=? AND revision=? AND state='active'")
      .run(prior.revision + 1, now, workId, prerequisiteWorkId, prior.revision).changes) throw new ControlError("conflict", "stale dependency revision");
    const edge = edgeFrom(select.get(workId, prerequisiteWorkId) as Record<string, unknown>);
    enqueueControlEvent(db, { entity_id: workDependencyEntityId(workId, prerequisiteWorkId), entity_version: edge.revision, kind: "work.dependency_revoked", work_id: workId, payload: { edge, actor, reason } }, now);
    return edge;
  }).immediate() as WorkDependencyEdge;
}

/**
 * The only control-owned `active -> completed` writer (§6.3, §12.1): owner-authorized, CAS on revision,
 * all human acceptance and remaining Attention/effect/wait responsibility closed, `work.completed` in the same transaction.
 */
export function completeWork(
  db: Database,
  workId: string,
  expectedRevision: number,
  input: { actor: string; evidence: Record<string, unknown>; now?: number },
): Work {
  ensureControlSchema(db);
  exactId(workId, "work_id");
  safeInteger(expectedRevision, "expected revision", 1);
  const fields = plainFields(input, ["actor", "evidence", "now"], "completion input");
  const actor = exactId(fields.actor, "actor");
  const now = fields.now === undefined ? Date.now() : safeInteger(fields.now, "now", 0);
  if (!fields.evidence || typeof fields.evidence !== "object" || Array.isArray(fields.evidence) || !Object.keys(fields.evidence).length) {
    throw new ControlError("invalid", "completion evidence must be a non-empty object");
  }
  let evidence: Record<string, unknown>;
  try { evidence = JSON.parse(canonicalJson(fields.evidence)); } catch { throw new ControlError("invalid", "completion evidence must be JSON"); }
  return db.transaction(() => {
    const work = getWork(db, workId);
    if (!work) throw new ControlError("not_found", "work not found");
    if (work.revision !== expectedRevision) throw new ControlError("conflict", "stale work revision");
    if (work.state !== "active") throw new ControlError("conflict", "work is not active");
    assertDecisionOwner(work, actor);
    const pendingHuman = work.contract!.acceptance.filter((criterion) => criterion.kind === "human" && !criterion.evidence?.trim()).map((criterion) => criterion.id);
    if (pendingHuman.length) throw new ControlError("blocked", `human acceptance is not closed: ${pendingHuman.join(",")}`);
    const open = db.query("SELECT item_id FROM control_attention WHERE work_id=? AND (state IN ('open','applying') OR effect_state IN ('applying','unknown')) ORDER BY item_id LIMIT 1")
      .get(workId) as { item_id: string } | null;
    if (open) throw new ControlError("blocked", `attention responsibility is still open: ${open.item_id}`);
    const wait = db.query(`SELECT wait_id FROM control_waits WHERE work_id=? AND ${UNSETTLED_WAIT} ORDER BY wait_id LIMIT 1`).get(workId) as { wait_id: string } | null;
    if (wait) throw new ControlError("blocked", `condition wait is unsettled: ${wait.wait_id}`);
    if (!db.query("UPDATE control_works SET revision=?,state='completed',updated_at=? WHERE work_id=? AND revision=? AND state='active'")
      .run(work.revision + 1, now, workId, expectedRevision).changes) throw new ControlError("conflict", "stale work revision");
    const completed: Work = { ...work, revision: work.revision + 1, state: "completed", updated_at: now };
    enqueueControlEvent(db, { entity_id: workId, entity_version: completed.revision, kind: "work.completed", work_id: workId, payload: { work: completed, actor, evidence } }, now);
    return completed;
  }).immediate() as Work;
}

// ── Unified Execution / Repo-Task Store (D1-B + D4-C single-DB convergence) ──


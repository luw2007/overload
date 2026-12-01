import { Database } from "bun:sqlite";
import { ensureRootProblem } from "./context-pool";
import { enqueueControlEvent } from "./outbox";
import { ControlError, ensureControlSchema } from "./schema";
import type { AttentionCardSnapshot, AttentionItem, Contract, StaleAttentionBody, Work, WorkAuthority, WorkOrigin } from "./types";

export function parseObject<T>(value: string): T { return JSON.parse(value) as T; }
export function validateStringArray(value:unknown,name:string):asserts value is string[]{if(!Array.isArray(value)||value.some(entry=>typeof entry!=="string"||!entry.trim()))throw new ControlError("invalid",`invalid ${name}`);}
export function validateContract(contract: Contract): void {
  if (!contract || typeof contract!=="object" || Array.isArray(contract) || typeof contract.objective !== "string" || !contract.objective.trim() || !Array.isArray(contract.acceptance) || contract.acceptance.length===0
    || !Array.isArray(contract.non_goals) || !contract.scope || typeof contract.scope!=="object" || Array.isArray(contract.scope) || !contract.budget || typeof contract.budget!=="object" || Array.isArray(contract.budget) || !Array.isArray(contract.stop_conditions)
    || typeof contract.decision_owner !== "string" || !contract.decision_owner.trim()) throw new ControlError("invalid", "invalid contract");
  validateStringArray(contract.non_goals,"non_goals");if(contract.beneficiary!==undefined&&(typeof contract.beneficiary!=="string"||!contract.beneficiary.trim()))throw new ControlError("invalid","invalid beneficiary");
  const scope=contract.scope;if(scope.repo!==undefined&&(typeof scope.repo!=="string"||!scope.repo.trim()))throw new ControlError("invalid","invalid scope.repo");if(scope.cwd!==undefined&&(typeof scope.cwd!=="string"||!scope.cwd.trim()))throw new ControlError("invalid","invalid scope.cwd");if(scope.allowed_effects!==undefined)validateStringArray(scope.allowed_effects,"scope.allowed_effects");if(scope.human_only_effects!==undefined)validateStringArray(scope.human_only_effects,"scope.human_only_effects");if(scope.repo===undefined&&scope.cwd===undefined&&scope.allowed_effects===undefined&&scope.human_only_effects===undefined)throw new ControlError("invalid","scope must declare a boundary");
  const budget=contract.budget;if(budget.retry_limit!==undefined&&(!Number.isSafeInteger(budget.retry_limit)||budget.retry_limit<0))throw new ControlError("invalid","invalid budget.retry_limit");if(budget.deadline_at!==undefined&&(!Number.isSafeInteger(budget.deadline_at)||budget.deadline_at<=0))throw new ControlError("invalid","invalid budget.deadline_at");if(budget.cost_limit!==undefined&&(!Number.isFinite(budget.cost_limit)||budget.cost_limit<0))throw new ControlError("invalid","invalid budget.cost_limit");if(budget.cost_mode!==undefined&&!['hard','soft','unknown'].includes(budget.cost_mode))throw new ControlError("invalid","invalid budget.cost_mode");if(budget.cost_limit!==undefined&&budget.cost_mode===undefined)throw new ControlError("invalid","cost_limit requires explicit cost_mode");if(budget.cost_mode==='hard'&&budget.cost_limit===undefined)throw new ControlError("invalid","hard cost_mode requires cost_limit");
  const ids = new Set<string>();
  for (const criterion of contract.acceptance) {
    if (!criterion || typeof criterion!=="object" || typeof criterion.id!=="string" || !criterion.id.trim() || ids.has(criterion.id) || !["check", "artifact", "human"].includes(criterion.kind) || typeof criterion.description!=="string" || !criterion.description.trim() || criterion.evidence!==undefined&&typeof criterion.evidence!=="string") throw new ControlError("invalid", "invalid acceptance criterion");
    ids.add(criterion.id);
  }
  ids.clear();
  for (const condition of contract.stop_conditions) {
    if (!condition || typeof condition!=="object" || typeof condition.id!=="string" || !condition.id.trim() || ids.has(condition.id) || !["hard", "judgment"].includes(condition.kind) || typeof condition.description!=="string" || !condition.description.trim()) throw new ControlError("invalid", "invalid stop condition");
    ids.add(condition.id);
  }
}
export function workFrom(row: Record<string, unknown>): Work {
  const base: Work = {
    work_id: row.work_id as string,
    title: row.title as string,
    source: row.source as string,
    source_id: (row.source_id ?? null) as string | null,
    state: row.state as Work["state"],
    revision: row.revision as number,
    contract: row.contract ? parseObject<Contract>(row.contract as string) : null,
    created_at: row.created_at as number,
    updated_at: row.updated_at as number,
  };
  if (row.parent_work_id != null) base.parent_work_id = row.parent_work_id as string;
  if (typeof row.authority === "string") base.authority = row.authority as WorkAuthority;
  if (typeof row.origin_json === "string" && row.origin_json) base.origin = parseObject<WorkOrigin>(row.origin_json);
  if (typeof row.priority === "number") base.priority = row.priority;
  if (row.dedupe_key != null) base.dedupe_key = row.dedupe_key as string;
  if (typeof row.attempt_count === "number") base.attempt_count = row.attempt_count;
  if (row.next_run_at != null) base.next_run_at = row.next_run_at as number;
  if (row.goal_digest != null) base.goal_digest = row.goal_digest as string;
  return base;
}
export function attentionFrom(row: Record<string, unknown>): AttentionItem {
  return { item_id:row.item_id as string,work_id:row.work_id as string,revision:row.revision as number,state:row.state as AttentionItem["state"],
    effect_state:row.effect_state as AttentionItem["effect_state"],effect_detail:(row.effect_detail??null) as string|null,urgency:row.urgency as AttentionItem["urgency"],conclusion:row.conclusion as string,
    trigger:row.trigger as string,impact:row.impact as string,recommendation:row.recommendation as string|null,options:parseObject<string[]>(row.options as string),
    owner:row.owner as string,expires_at:row.expires_at as number|null,defer_until:row.defer_until as number|null,acknowledged_at:row.acknowledged_at as number|null,
    source_link:row.source_link as string|null,approval_id:row.approval_id as string|null,consumer_owner:row.consumer_owner as AttentionItem["consumer_owner"],
    contract_revision:row.contract_revision as number,decision_mode:row.decision_mode as AttentionItem["decision_mode"],evidence:parseObject<Record<string,unknown>>(row.evidence as string),
    created_at:row.created_at as number,updated_at:row.updated_at as number };
}
export function emitWork(db: Database, work: Work, kind: string): void { enqueueControlEvent(db,{entity_id:work.work_id,entity_version:work.revision,kind,work_id:work.work_id,payload:{work}} ,work.updated_at); }
export function emitAttention(db: Database, item: AttentionItem, kind: string): void { enqueueControlEvent(db,{entity_id:item.item_id,entity_version:item.revision,kind,work_id:item.work_id,item_id:item.item_id,payload:{attention:item}},item.updated_at); }

// 必须在已有事务内调用：work 进入 active 时同事务建立根 problem（不另开外层事务）。
export function ensureRootProblemLocked(db: Database, workId: string, now: number): void {
  ensureRootProblem(db, workId, now);
}

export function tableExists(db: Database, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}


export function affectedAttention(db: Database, workId: string, nextRevision: number, excludeItemId?: string): AttentionItem[] {
  const rows = excludeItemId === undefined
    ? db.query("SELECT * FROM control_attention WHERE work_id=? AND state='open' AND effect_state='not_started' AND contract_revision<? ORDER BY item_id").all(workId, nextRevision)
    : db.query("SELECT * FROM control_attention WHERE work_id=? AND item_id<>? AND state='open' AND effect_state='not_started' AND contract_revision<? ORDER BY item_id").all(workId, excludeItemId, nextRevision);
  return (rows as Record<string, unknown>[]).map(attentionFrom);
}

export function validateCardSnapshot(value: unknown): AttentionCardSnapshot[] {
  if (!Array.isArray(value)) throw new ControlError("invalid", "affected_cards must be an array");
  const seen = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new ControlError("invalid", "invalid affected card");
    const card = entry as Record<string, unknown>;
    if (typeof card.item_id !== "string" || !card.item_id.trim() || seen.has(card.item_id)
      || !Number.isSafeInteger(card.revision) || (card.revision as number) < 1) throw new ControlError("invalid", "invalid affected card");
    seen.add(card.item_id);
    return { item_id: card.item_id, revision: card.revision as number };
  });
}

export function assertNoInFlightAttention(db: Database, workId: string, nextRevision: number): void {
  const row = db.query("SELECT item_id FROM control_attention WHERE work_id=? AND contract_revision<? AND (state='applying' OR effect_state IN ('applying','unknown')) LIMIT 1").get(workId, nextRevision) as { item_id: string } | null;
  if (row) throw new ControlError("blocked", `attention effect is still in flight: ${row.item_id}`);
}

export function supersedeAttention(db: Database, prior: AttentionItem, workRevision: number, detail: Record<string, unknown>, now: number): void {
  const superseded: AttentionItem = {
    ...prior,
    revision: prior.revision + 1,
    state: "superseded",
    updated_at: now,
    evidence: { ...prior.evidence, superseded_by_work_revision: workRevision, ...detail },
  };
  persistAttention(db, prior, superseded, "superseded", detail, now);
}


export function verifyAffectedSnapshot(snapshot: AttentionCardSnapshot[] | undefined, selectedItem: AttentionItem, applicable: AttentionItem[]): void {
  if (snapshot === undefined) return;
  const selected = snapshot.find((card) => card.item_id === selectedItem.item_id);
  if (!selected || selected.revision !== selectedItem.revision) throw new ControlError("conflict", "selected attention card changed");
  if (snapshot.length !== applicable.length + 1) throw new ControlError("conflict", "affected attention cards changed");
  const expected = new Map(applicable.map((item) => [item.item_id, item.revision]));
  for (const card of snapshot) {
    if (card.item_id === selectedItem.item_id) continue;
    if (expected.get(card.item_id) !== card.revision) throw new ControlError("conflict", "affected attention cards changed");
  }
}

export function persistAttention(db: Database, old: AttentionItem, item: AttentionItem, kind: string, detail: Record<string, unknown>, now: number): void {
  if (!db.query("UPDATE control_attention SET revision=?,state=?,effect_state=?,contract_revision=?,owner=?,evidence=?,defer_until=?,acknowledged_at=?,updated_at=? WHERE item_id=? AND revision=?").run(item.revision, item.state, item.effect_state, item.contract_revision, item.owner, JSON.stringify(item.evidence), item.defer_until, item.acknowledged_at, now, item.item_id, old.revision).changes) throw new ControlError("conflict", "stale attention revision");
  db.query("INSERT INTO control_attention_events(item_id,revision,kind,detail,created_at) VALUES (?,?,?,?,?)").run(item.item_id, item.revision, kind, JSON.stringify(detail), now); emitAttention(db, item, `attention.${kind}`);
}
export function staleAttentionError(item: AttentionItem, expectedRevision: number): ControlError {
  const body: StaleAttentionBody = {
    error: "conflict",
    message: "stale attention revision",
    code: "stale_attention",
    item_id: item.item_id,
    expected_revision: expectedRevision,
    current_revision: item.revision,
    current_state: item.state,
    current_effect_state: item.effect_state,
    decision_package_url: `/api/context/decision-package?item_id=${encodeURIComponent(item.item_id)}&work_id=${encodeURIComponent(item.work_id)}`,
  };
  return new ControlError("conflict", body.message, body);
}


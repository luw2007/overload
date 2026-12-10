import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { deriveAttentionDecisionOptions, deriveAttentionMaterialInputs, ensureControlSchema, getAttention, getWork, projectAttentionMaterial } from "./store";
import type { AttentionItem, DecisionOption, Work } from "./types";
import { listSemanticAssessments, type SemanticAssessment } from "./semantic-assessments";
import {
  getProblemTree,
  listObjectsByProblem,
  queryLiveOverviewRows,
  type ContextCtype,
  type ContextObject,
  type LiveOverviewRow,
  type ObjectVersion,
} from "./context-pool";
import { checkVisibility, type VisibilityLevel, type Purpose } from "./visibility-policy";
import { fetchOnDemand, beginFetchSession } from "./on-demand-fetcher";
import { reverifyBeforeAction } from "./context-propagation";

// ========== 类型 ==========

export type PackageType = "decision_view" | "agent_task" | "recovery";
export type ConsumerType = "decision_ui" | "agent_task" | "recovery";

export interface AssemblyBudget {
  max_bytes?: number;
  max_fetch_count?: number;
  deadline_ms?: number;
}

export interface TriggerEvidence {
  object_id: string;
  fact_subtype: string;
  summary: string;
  reference: string;
  revision: number;
  stale?: boolean;
}

export interface SceneEntry {
  reference: string;
  summary: string;
  jump_target?: string;
}

export interface PriorDecision {
  object_id: string;
  summary: string;
  revision: number;
}

export interface ArtifactRef {
  object_id: string;
  reference: string;
  content_hash: string;
}

export interface StaleObjectEntry {
  object_id: string;
  current_revision: number;
  linked_revision: number;
}


export interface DecisionViewPackage {
  package_type: "decision_view";
  consumer_id: string;
  work_id: string;
  contract_revision: number;
  attention_revision: number;
  material_fingerprint: string;
  conclusion: string;
  trigger: string;
  trigger_evidence: TriggerEvidence[];
  impact: string;
  recommendation: string | null;
  owner: string;
  expires_at: number | null;
  options: DecisionOption[];
  stale_objects: StaleObjectEntry[];
  source_link: string | null;
  scene_entry: SceneEntry | null;
  prior_decisions: PriorDecision[];
  artifacts: ArtifactRef[];
  effect_state: AttentionItem["effect_state"];
  /** Inspection is not an executable answer or a grant to restart a runtime. */
  context_review?: { kind: string; task_id: string };
  budget_limited?: boolean;
  /** Advisory-only shadow assessment receipts; never decision options or authority. */
  semantic_assessments?: SemanticAssessment[];
}

export interface ObjectiveEntry {
  reference: string;
  summary: string;
  contract_revision: number;
}

export interface ConstraintsEntry {
  non_goals: string[];
  scope: Record<string, unknown>;
  budget: Record<string, unknown>;
  stop_conditions: Array<{ id: string; kind: string; description: string }>;
  human_only_effects?: string[];
  reference: string;
}

export interface RelevantFact {
  object_id: string;
  fact_subtype: string;
  summary: string;
  reference: string;
  revision: number;
  expires_at?: number;
}

export interface PriorDecisionWithOwner {
  object_id: string;
  summary: string;
  owner: string;
  revision: number;
}

export interface SceneCheckpoint {
  reference: string;
  session_reference?: string;
  checkpoint?: string;
}

export const DEFAULT_LIVE_OVERVIEW_MAX_CHARS = 9000;
export const MAX_LIVE_OVERVIEW_CHARS = 9000;

export interface FrozenEntityRef {
  readonly kind: string;
  readonly id: string;
}

export interface FrozenRawEvidence {
  readonly source: string;
  readonly excerpt: string;
  readonly sha256: string;
}

export interface FrozenEvidencePack {
  readonly snapshotId: string;
  readonly frozenAt: number;
  readonly entityRefs: ReadonlyArray<FrozenEntityRef>; // 仅 *_id / *_ids
  readonly rawEvidence: ReadonlyArray<FrozenRawEvidence>;
  // 禁止声明或透传 upstreamReasoning / inferredSummary 等未验证推理字段
}

export interface LiveOverviewSlice {
  readonly generatedAt: number;
  readonly maxChars: number; // 默认 9000，硬封顶 9000
  readonly page: number;
  readonly rows: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly status: string;
    readonly title: string;
    readonly updatedAt: number;
  }>;
  readonly truncated: boolean;
}

export interface AgentTaskPackage {
  package_type: "agent_task";
  consumer_id: string;
  work_id: string;
  problem_id?: string;
  objective: ObjectiveEntry;
  constraints: ConstraintsEntry;
  relevant_facts: RelevantFact[];
  prior_decisions: PriorDecisionWithOwner[];
  artifacts: ArtifactRef[];
  scene_checkpoint: SceneCheckpoint | null;
  frozen_evidence?: FrozenEvidencePack;
  live_overview?: LiveOverviewSlice;
  budget_limited?: boolean;
}

export type RecommendedAction = "resume_from_checkpoint" | "reconcile_first" | "escalate_to_human";

export interface ConfirmedEffect {
  description: string;
  ledger_reference?: string;
  content_hash?: string;
}

export interface IncompleteStep {
  description: string;
  reason?: string;
}

export interface RecoveryBudgetState {
  attempts: number;
  unknown_ticks: number;
  retry_budget_remaining: number;
}

export interface RecoveryPackage {
  package_type: "recovery";
  consumer_id: string;
  work_id: string;
  problem_id?: string;
  checkpoint_reference: string;
  session_reference: string;
  binding: Record<string, unknown>;
  confirmed_effects: ConfirmedEffect[];
  incomplete_steps: IncompleteStep[];
  unknown_items: IncompleteStep[];
  recovery_budget: RecoveryBudgetState;
  recommended_action: RecommendedAction;
  all_long: true;
}

export type ContextPackage = DecisionViewPackage | AgentTaskPackage | RecoveryPackage;

export type AssemblyBlockedCode = "needs_context" | "forbidden" | "unavailable" | "stale_or_revoked";

export type AssemblyResult =
  | { ok: true; package: ContextPackage; budget_limited?: boolean }
  | { ok: false; blocked: true; reason: string; code: AssemblyBlockedCode };

// Recovery 聚合数据由 Execution 侧（T7）从 orchestrator DB 聚合后传入，Core 不直读 orchestrator DB。
export interface RecoveryAggregated {
  checkpoint_reference: string;
  session_reference: string;
  binding: Record<string, unknown>;
  confirmed_effects: ConfirmedEffect[];
  incomplete_steps: IncompleteStep[];
  unknown_items: IncompleteStep[];
  recovery_budget: RecoveryBudgetState;
  recommended_action: RecommendedAction;
  contract_revision?: number;
}

export interface GetContextPackageInput {
  consumer_type: ConsumerType;
  consumer_id: string;
  work_id: string;
  problem_id?: string;
  package_type: PackageType;
  actor: string;
  purpose?: string;
  channel?: string;
  target_model?: string;
  budget?: AssemblyBudget;
  db: Database;
  recovery_aggregated?: RecoveryAggregated;
}

// ========== 内部工具 ==========

type PoolEntry = { object: ContextObject; version: ObjectVersion; role: ContextCtype };

function blocked(reason: string, code: AssemblyBlockedCode): AssemblyResult {
  return { ok: false, blocked: true, reason, code };
}

// 服务端运行时主体：orchestrator 在服务器侧注入（非 LLM/用户可控），只允许装配
// server-side 包（agent_task），不允许打开人类 decision_view。
const RUNTIME_ACTOR = "orchestrator";

/**
 * 权限预检：进入 work 的上下文包。
 *
 * 安全红线：control_context_shares 是「对象级跨 work 引用授权」（A work 把某个
 * object@rev 共享给 B work），由 per-object 的 checkVisibility 逐对象判定。它**不是**
 * 「work 级入口授权」——一条 A→B 的 share 绝不能让任意 actor 打开 B 的整个上下文包。
 * 旧实现 `WHERE shared_with_work=? LIMIT 1` 仅凭 B 名下存在任意 share 即放行所有
 * actor（mallory 也能拿到 B 的 fact 摘要），已修复。
 *
 * shares 表无 actor 列，无法表达「针对某个 actor 的 work 级授权」，故入口 fail-closed：
 *   - decision_view（人类决策面）：actor 必须是该 work 的 decision_owner 本人。
 *   - agent_task（服务端运行时注入 prompt）：decision_owner 或服务器运行时主体。
 * 跨 work 可见对象在 projectEntry 层由 hasShare(object_id+revision+shared_with_work) 精确放行。
 */
function assertWorkAccess(
  db: Database,
  work_id: string,
  actor: string,
  package_type: "decision_view" | "agent_task" | "recovery",
): { ok: true; work: Work } | { ok: false } {
  const work = getWork(db, work_id);
  if (!work) return { ok: false };
  const owner = work.contract?.decision_owner ?? null;
  if (owner && actor === owner) return { ok: true, work };
  // 服务端运行时主体仅能装配 agent_task；人类 decision_view 不接受运行时主体。
  if (package_type === "agent_task" && actor === RUNTIME_ACTOR) return { ok: true, work };
  return { ok: false };
}

/** 按 work_id + 可选 problem_id 从 pool 选对象。无 problem_id 时聚合该 work 全部问题的对象。 */
function selectPoolObjects(db: Database, work_id: string, problem_id?: string): PoolEntry[] {
  if (problem_id) return listObjectsByProblem(db, problem_id);
  const problems = getProblemTree(db, work_id);
  const all: PoolEntry[] = [];
  for (const p of problems) all.push(...listObjectsByProblem(db, p.problem_id));
  return all;
}

type Projection =
  | { allowed: true; visibility: VisibilityLevel; summary: string }
  | { allowed: false };

/** 对单个 pool 对象做 visibility ladder 投影。无权限/unknown/full 源不可取 → allowed:false（不返回摘要）。 */
function projectEntry(db: Database, args: {
  actor: string;
  work_id: string;
  problem_id?: string;
  entry: PoolEntry;
  purpose: Purpose;
  channel?: string;
  target_model?: string;
  requested: VisibilityLevel;
  budget?: AssemblyBudget;
}): Projection {
  const { entry } = args;
  const vis = checkVisibility({
    db,
    actor: args.actor,
    work_id: args.work_id,
    problem_id: args.problem_id,
    object: entry.object,
    version: entry.version,
    purpose: args.purpose,
    channel: args.channel,
    target_model: args.target_model,
    requested_level: args.requested,
  });
  if (!vis.allowed) return { allowed: false };
  if (vis.visibility === "hide") return { allowed: false };

  if (vis.visibility === "full") {
    const fetch = fetchOnDemand({
      reference: entry.version.reference,
      visibility: "full",
      actor: args.actor,
      work_id: args.work_id,
      problem_id: args.problem_id,
      purpose: args.purpose,
      channel: args.channel,
      target_model: args.target_model,
      budget: args.budget,
      version_pin: { object_id: entry.object.object_id, revision: entry.version.revision },
      db,
    });
    if ("blocked" in fetch) return { allowed: false };
    return { allowed: true, visibility: vis.visibility, summary: fetch.payload };
  }
  if (vis.visibility === "long") {
    return { allowed: true, visibility: vis.visibility, summary: entry.version.summary_long ?? entry.version.summary_short ?? "" };
  }
  return { allowed: true, visibility: vis.visibility, summary: entry.version.summary_short ?? "" };
}

/** 构建 stale 映射：problem_objects 锁定版本 < objects 当前版本即为 stale。 */
function buildStaleMap(entries: PoolEntry[]): Map<string, StaleObjectEntry> {
  const map = new Map<string, StaleObjectEntry>();
  for (const e of entries) {
    if (e.version.revision < e.object.revision) {
      map.set(e.object.object_id, {
        object_id: e.object.object_id,
        current_revision: e.object.revision,
        linked_revision: e.version.revision,
      });
    }
  }
  return map;
}


// ========== 包类型 1: DecisionViewPackage ==========

export function assembleDecisionView(db: Database, input: GetContextPackageInput): AssemblyResult {
  ensureControlSchema(db);
  const access = assertWorkAccess(db, input.work_id, input.actor, "decision_view");
  if (!access.ok) return blocked("actor is not decision owner and has no valid share", "forbidden");
  const item = getAttention(db, input.consumer_id);
  if (!item || item.work_id !== input.work_id) return blocked("attention item not found", "needs_context");
  const contextKind = item.evidence.kind;
  const contextTask = item.evidence.task_id;
  const contextReview = item.consumer_owner === "orchestrator" && item.options.length === 0
    && typeof contextTask === "string" && contextTask.trim()
    && typeof contextKind === "string" && ["context.pending", "context.recovery_jump", "context.recovery_package", "context.recovery_reconcile", "context.recovery_blocked"].includes(contextKind)
    ? { kind: contextKind, task_id: contextTask } : null;
  if (!item.conclusion || !item.trigger || !item.impact || (!item.options?.length && !contextReview) || !item.owner) return blocked("required decision field unavailable", "needs_context");

  const purpose: Purpose = (input.purpose ?? input.package_type) as Purpose;
  const entries = selectPoolObjects(db, input.work_id, input.problem_id);
  const staleMap = buildStaleMap(entries);
  const budget: AssemblyBudget = input.budget ?? { max_bytes: 2048 };
  const trigger_evidence: TriggerEvidence[] = [], prior_decisions: PriorDecision[] = [], artifacts: ArtifactRef[] = [];
  let scene_entry: SceneEntry | null = null;
  for (const entry of entries) {
    const { object, version, role } = entry;
    const proj = projectEntry(db, { actor: input.actor, work_id: input.work_id, problem_id: input.problem_id, entry, purpose, channel: input.channel, target_model: input.target_model, requested: "short", budget });
    if (!proj.allowed) continue;
    if (role === "fact" && object.fact_subtype) trigger_evidence.push({ object_id: object.object_id, fact_subtype: object.fact_subtype, summary: proj.summary, reference: version.reference, revision: version.revision, ...(staleMap.has(object.object_id) ? { stale: true } : {}) });
    else if (role === "decision") prior_decisions.push({ object_id: object.object_id, summary: proj.summary, revision: version.revision });
    else if (role === "artifact") artifacts.push({ object_id: object.object_id, reference: version.reference, content_hash: version.content_hash });
    else if (role === "scene" && !scene_entry) scene_entry = { reference: version.reference, summary: proj.summary, ...(item.source_link ? { jump_target: item.source_link } : {}) };
  }
  const options = deriveAttentionDecisionOptions(db, item);
  if (!options) return blocked("decision option semantics unavailable", "needs_context");
  const fingerprint = projectAttentionMaterial(db, item.item_id, deriveAttentionMaterialInputs(db, item)).fingerprint;
  const semanticAssessments = listSemanticAssessments(db, item.item_id)
    .filter((assessment) => assessment.attention_revision === item.revision && assessment.material_fingerprint === fingerprint);
  const pkg: DecisionViewPackage = {
    package_type: "decision_view", consumer_id: item.item_id, work_id: item.work_id,
    contract_revision: item.contract_revision, attention_revision: item.revision, material_fingerprint: fingerprint,
    conclusion: item.conclusion, trigger: item.trigger, trigger_evidence, impact: item.impact,
    recommendation: item.recommendation, owner: item.owner, expires_at: item.expires_at,
    options, stale_objects: [...staleMap.values()], source_link: item.source_link,
    scene_entry, prior_decisions, artifacts, effect_state: item.effect_state,
    ...(contextReview ? { context_review: contextReview } : {}),
    ...(semanticAssessments.length ? { semantic_assessments: semanticAssessments } : {}),
  };
  if (budget.max_bytes !== undefined && estimatePackageSize(pkg) > budget.max_bytes) pkg.budget_limited = true;
  return { ok: true, package: pkg, ...(pkg.budget_limited ? { budget_limited: true } : {}) };
}


// ========== 包类型 2: AgentTaskPackage ==========

function assembleObjectiveField(
  entries: PoolEntry[],
  db: Database,
  input: GetContextPackageInput,
  work: Work,
  purpose: Purpose,
): { objective: ObjectiveEntry } | { missing: true } {
  const poolObjective = entries.find((e) => e.object.ctype === "objective");
  if (poolObjective) {
    const proj = projectEntry(db, {
      actor: input.actor, work_id: input.work_id, problem_id: input.problem_id,
      entry: poolObjective, purpose, channel: input.channel, target_model: input.target_model,
      requested: "long", budget: input.budget,
    });
    if (proj.allowed) {
      return {
        objective: {
          reference: poolObjective.version.reference,
          summary: proj.summary,
          contract_revision: work.revision,
        },
      };
    }
  }
  // 回退：从 contract 直接构造
  if (work.contract?.objective) {
    return {
      objective: {
        reference: `contract:${work.work_id}@${work.revision}`,
        summary: work.contract.objective,
        contract_revision: work.revision,
      },
    };
  }
  return { missing: true };
}

function assembleConstraintsField(
  entries: PoolEntry[],
  db: Database,
  input: GetContextPackageInput,
  work: Work,
  purpose: Purpose,
): { constraints: ConstraintsEntry } | { missing: true } {
  const poolConstraints = entries.find((e) => e.object.ctype === "constraints");
  if (poolConstraints) {
    const proj = projectEntry(db, {
      actor: input.actor, work_id: input.work_id, problem_id: input.problem_id,
      entry: poolConstraints, purpose, channel: input.channel, target_model: input.target_model,
      requested: "long", budget: input.budget,
    });
    if (proj.allowed) {
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = proj.summary ? (JSON.parse(proj.summary) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }
      const scoped = (parsed?.scope ?? {}) as Record<string, unknown>;
      return {
        constraints: {
          non_goals: Array.isArray(parsed?.non_goals) ? (parsed!.non_goals as string[]) : [],
          scope: typeof scoped === "object" && scoped !== null ? scoped : {},
          budget: (parsed?.budget ?? {}) as Record<string, unknown>,
          stop_conditions: Array.isArray(parsed?.stop_conditions)
            ? (parsed!.stop_conditions as ConstraintsEntry["stop_conditions"])
            : [],
          ...(Array.isArray(parsed?.human_only_effects)
            ? { human_only_effects: parsed!.human_only_effects as string[] }
            : {}),
          reference: poolConstraints.version.reference,
        },
      };
    }
  }
  // 回退：从 contract 直接构造
  if (work.contract) {
    return {
      constraints: {
        non_goals: work.contract.non_goals ?? [],
        scope: work.contract.scope ?? {},
        budget: work.contract.budget ?? {},
        stop_conditions: work.contract.stop_conditions ?? [],
        ...(work.contract.scope?.human_only_effects
          ? { human_only_effects: work.contract.scope.human_only_effects }
          : {}),
        reference: `contract:${work.work_id}@${work.revision}`,
      },
    };
  }
  return { missing: true };
}

export function assembleAgentTask(db: Database, input: GetContextPackageInput): AssemblyResult {
  ensureControlSchema(db);
  const access = assertWorkAccess(db, input.work_id, input.actor, "agent_task");
  if (!access.ok) return blocked("actor is not decision owner and has no valid share", "forbidden");
  const work = access.work;

  const purpose: Purpose = (input.purpose ?? input.package_type) as Purpose;
  const budget: AssemblyBudget = input.budget ?? { max_bytes: 8192 };
  const entries = selectPoolObjects(db, input.work_id, input.problem_id);

  const objectiveResult = assembleObjectiveField(entries, db, input, work, purpose);
  if ("missing" in objectiveResult) return blocked("objective unavailable (no pool object and no contract)", "needs_context");

  const constraintsResult = assembleConstraintsField(entries, db, input, work, purpose);
  if ("missing" in constraintsResult) return blocked("constraints unavailable (no pool object and no contract)", "needs_context");

  const relevant_facts: RelevantFact[] = [];
  const prior_decisions: PriorDecisionWithOwner[] = [];
  const artifacts: ArtifactRef[] = [];
  let scene_checkpoint: SceneCheckpoint | null = null;

  for (const entry of entries) {
    const { object, version, role } = entry;
    if (role === "fact" && object.fact_subtype) {
      const proj = projectEntry(db, {
        actor: input.actor, work_id: input.work_id, problem_id: input.problem_id,
        entry, purpose, channel: input.channel, target_model: input.target_model,
        requested: "short", budget,
      });
      if (!proj.allowed) continue;
      relevant_facts.push({
        object_id: object.object_id,
        fact_subtype: object.fact_subtype,
        summary: proj.summary,
        reference: version.reference,
        revision: version.revision,
        ...(version.expires_at ? { expires_at: version.expires_at } : {}),
      });
    } else if (role === "decision") {
      const proj = projectEntry(db, {
        actor: input.actor, work_id: input.work_id, problem_id: input.problem_id,
        entry, purpose, channel: input.channel, target_model: input.target_model,
        requested: "short", budget,
      });
      if (!proj.allowed) continue;
      prior_decisions.push({
        object_id: object.object_id,
        summary: proj.summary,
        owner: work.contract?.decision_owner ?? input.actor,
        revision: version.revision,
      });
    } else if (role === "artifact") {
      const proj = projectEntry(db, {
        actor: input.actor, work_id: input.work_id, problem_id: input.problem_id,
        entry, purpose, channel: input.channel, target_model: input.target_model,
        requested: "short", budget,
      });
      if (!proj.allowed) continue;
      artifacts.push({
        object_id: object.object_id,
        reference: version.reference,
        content_hash: version.content_hash,
      });
    } else if (role === "scene") {
      const proj = projectEntry(db, {
        actor: input.actor, work_id: input.work_id, problem_id: input.problem_id,
        entry, purpose, channel: input.channel, target_model: input.target_model,
        requested: "long", budget,
      });
      if (!proj.allowed) continue;
      scene_checkpoint = {
        reference: version.reference,
        ...(proj.summary ? { checkpoint: proj.summary } : {}),
      };
    }
  }

  const frozen_evidence = buildFrozenEvidencePack({
    rawEvidence: [
      ...relevant_facts.map((f) => ({
        source: f.reference,
        excerpt: f.summary,
      })),
      ...artifacts.map((a) => ({
        source: a.reference,
        excerpt: `artifact:${a.object_id}`,
        sha256: a.content_hash,
      })),
    ],
    associations: {
      work_id: input.work_id,
      consumer_id: input.consumer_id,
      ...(input.problem_id ? { problem_id: input.problem_id } : {}),
      fact_object_ids: relevant_facts.map((f) => f.object_id),
      decision_object_ids: prior_decisions.map((d) => d.object_id),
      artifact_object_ids: artifacts.map((a) => a.object_id),
    },
  });

  const live_overview = buildLiveOverviewSlice(db, {
    workId: input.work_id,
    maxChars: DEFAULT_LIVE_OVERVIEW_MAX_CHARS,
  });

  const pkg: AgentTaskPackage = {
    package_type: "agent_task",
    consumer_id: input.consumer_id,
    work_id: input.work_id,
    ...(input.problem_id ? { problem_id: input.problem_id } : {}),
    objective: objectiveResult.objective,
    constraints: constraintsResult.constraints,
    relevant_facts,
    prior_decisions,
    artifacts,
    scene_checkpoint,
    frozen_evidence,
    live_overview,
  };

  applyAgentTaskBudget(pkg, budget.max_bytes);
  return { ok: true, package: pkg, ...(pkg.budget_limited ? { budget_limited: true } : {}) };
}

function applyAgentTaskBudget(pkg: AgentTaskPackage, maxBytes?: number): void {
  if (maxBytes === undefined) return;
  if (estimatePackageSize(pkg) <= maxBytes) return;
  pkg.budget_limited = true;
  let guard = 0;
  while (estimatePackageSize(pkg) > maxBytes && guard++ < 100) {
    if (pkg.live_overview && pkg.live_overview.rows.length > 0) {
      pkg.live_overview = Object.freeze({
        ...pkg.live_overview,
        rows: Object.freeze(pkg.live_overview.rows.slice(0, Math.floor(pkg.live_overview.rows.length / 2))),
        truncated: true,
      });
    } else if (pkg.relevant_facts.length > 2) {
      pkg.relevant_facts.length = Math.ceil(pkg.relevant_facts.length / 2);
    } else if (pkg.prior_decisions.length > 1) {
      pkg.prior_decisions.length = Math.floor(pkg.prior_decisions.length / 2);
    } else if (pkg.artifacts.length > 1) {
      pkg.artifacts.length = Math.floor(pkg.artifacts.length / 2);
    } else {
      break;
    }
  }
}

// ========== 包类型 3: RecoveryPackage ==========

export function assembleRecovery(db: Database, input: GetContextPackageInput): AssemblyResult {
  ensureControlSchema(db);
  const agg = input.recovery_aggregated;
  if (!agg) return blocked("recovery aggregated data is required from Execution side", "needs_context");

  // 必需字段：checkpoint_reference / work_id / consumer_id(attempt_id)
  if (!agg.checkpoint_reference || !agg.checkpoint_reference.trim()) {
    return blocked("checkpoint_reference is required", "needs_context");
  }
  if (!input.work_id || !input.consumer_id) {
    return blocked("work_id and attempt_id are required", "needs_context");
  }

  // 入口复验：恢复前同步复验当前安全约束（权限 + contract 版本 + 证据）。
  const reverify = reverifyBeforeAction(db, {
    entry: "resume_from_checkpoint",
    work_id: input.work_id,
    actor: input.actor,
    contract_revision: agg.contract_revision,
    problem_id: input.problem_id,
  });
  if (!reverify.allowed) {
    if (reverify.code === "permission_denied") return blocked(reverify.reason, "forbidden");
    return blocked(reverify.reason, "stale_or_revoked");
  }

  const pkg: RecoveryPackage = {
    package_type: "recovery",
    consumer_id: input.consumer_id,
    work_id: input.work_id,
    ...(input.problem_id ? { problem_id: input.problem_id } : {}),
    checkpoint_reference: agg.checkpoint_reference,
    session_reference: agg.session_reference,
    binding: agg.binding ?? {},
    confirmed_effects: agg.confirmed_effects ?? [],
    incomplete_steps: agg.incomplete_steps ?? [],
    unknown_items: agg.unknown_items ?? [],
    recovery_budget: agg.recovery_budget,
    recommended_action: agg.recommended_action,
    all_long: true,
  };
  return { ok: true, package: pkg };
}

// ========== 主入口 ==========

export function getContextPackage(input: GetContextPackageInput): AssemblyResult {
  // context.assembly_enabled 开关：设为 "false" 时不读不写
  if (process.env.OVERLOAD_CONTEXT_ASSEMBLY_ENABLED === "false") {
    return blocked("context assembly disabled", "unavailable");
  }
  // 每次装配开始：重置取数预算计时/计数，避免跨请求污染。
  beginFetchSession();
  switch (input.package_type) {
    case "decision_view":
      return assembleDecisionView(input.db, input);
    case "agent_task":
      return assembleAgentTask(input.db, input);
    case "recovery":
      return assembleRecovery(input.db, input);
    default:
      return blocked(`unknown package_type: ${input.package_type}`, "needs_context");
  }
}

// ========== 双视图硬隔离：frozen_evidence + live_overview ==========

const ENTITY_ID_KEY_RE = /^([a-z][a-z0-9_]*)_(id|ids)$/i;

/**
 * Extracts ONLY `*_id` / `*_ids` entity references from an arbitrary association bag.
 * All upstream model reasoning, guesses, inferred summaries, or free-form prose fields
 * are mechanically dropped at the boundary.
 */
export function extractEntityIdRefs(
  associations?: Record<string, unknown> | null,
): ReadonlyArray<FrozenEntityRef> {
  if (!associations || typeof associations !== "object") return Object.freeze([]);
  const refs: FrozenEntityRef[] = [];
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(associations)) {
    const match = ENTITY_ID_KEY_RE.exec(key);
    if (!match) continue;
    const kind = match[1]!.toLowerCase();
    const isPlural = match[2]!.toLowerCase() === "ids";
    if (isPlural && Array.isArray(value)) {
      for (const item of value) {
        if (typeof item !== "string") continue;
        const id = item.trim();
        if (!id) continue;
        const dedupe = `${kind}:${id}`;
        if (!seen.has(dedupe)) {
          seen.add(dedupe);
          refs.push(Object.freeze({ kind, id }));
        }
      }
    } else if (!isPlural && typeof value === "string") {
      const id = value.trim();
      if (!id) continue;
      const dedupe = `${kind}:${id}`;
      if (!seen.has(dedupe)) {
        seen.add(dedupe);
        refs.push(Object.freeze({ kind, id }));
      }
    }
  }
  return Object.freeze(refs);
}

/**
 * Freezes raw evidence and `*_id` / `*_ids` entity references at task creation time.
 * Deliberately strips any upstream unverified model reasoning or inferred conclusions.
 */
export function buildFrozenEvidencePack(input: {
  snapshotId?: string;
  frozenAt?: number;
  rawEvidence: ReadonlyArray<{ source: string; excerpt: string; sha256?: string }>;
  associations?: Record<string, unknown> | null;
}): FrozenEvidencePack {
  const frozenAt = input.frozenAt ?? Date.now();
  const entityRefs = extractEntityIdRefs(input.associations);
  const rawEvidence: FrozenRawEvidence[] = [];
  for (const entry of input.rawEvidence) {
    const source = String(entry.source ?? "").trim();
    const excerpt = String(entry.excerpt ?? "");
    if (!source) continue;
    const sha256 =
      typeof entry.sha256 === "string" && entry.sha256.trim()
        ? entry.sha256.trim()
        : createHash("sha256").update(`${source}\0${excerpt}`).digest("hex");
    rawEvidence.push(Object.freeze({ source, excerpt, sha256 }));
  }
  const frozenEvidenceList = Object.freeze(rawEvidence);
  const snapshotId =
    input.snapshotId?.trim() ||
    createHash("sha256")
      .update(
        JSON.stringify({
          entityRefs,
          hashes: frozenEvidenceList.map((e) => e.sha256),
        }),
      )
      .digest("hex")
      .slice(0, 24);
  return Object.freeze({
    snapshotId,
    frozenAt,
    entityRefs,
    rawEvidence: frozenEvidenceList,
  });
}

function formatOverviewLine(row: Pick<LiveOverviewRow, "id" | "kind" | "status" | "title">): string {
  return `[${row.kind}] ${row.id} | ${row.status} | ${row.title}`;
}

/**
 * Pure SQL paginated `live_overview` directory, strictly capped at <= 9,000 chars.
 * Zero LLM summarization.
 */
export function buildLiveOverviewSlice(
  db: Database,
  opts: { page?: number; pageSize?: number; maxChars?: number; workId?: string; nowTs?: number } = {},
): LiveOverviewSlice {
  const page = Number.isSafeInteger(opts.page) && (opts.page ?? 1) >= 1 ? opts.page! : 1;
  const maxChars = Math.max(
    128,
    Math.min(opts.maxChars ?? DEFAULT_LIVE_OVERVIEW_MAX_CHARS, MAX_LIVE_OVERVIEW_CHARS),
  );
  const generatedAt = opts.nowTs ?? Date.now();
  const { rows: fetched, hasMore } = queryLiveOverviewRows(db, {
    page,
    pageSize: opts.pageSize ?? 50,
    workId: opts.workId,
  });

  const kept: LiveOverviewRow[] = [];
  let charBudgetUsed = 0;
  let truncated = hasMore;

  for (const row of fetched) {
    const lineCost = formatOverviewLine(row).length + 1;
    if (charBudgetUsed + lineCost > maxChars) {
      truncated = true;
      break;
    }
    kept.push(row);
    charBudgetUsed += lineCost;
  }

  return Object.freeze({
    generatedAt,
    maxChars,
    page,
    rows: Object.freeze(kept),
    truncated,
  });
}

/** Renders a LiveOverviewSlice into compact text guaranteed <= slice.maxChars (<= 9,000). */
export function formatLiveOverview(slice: LiveOverviewSlice): string {
  const limit = Math.min(slice.maxChars, MAX_LIVE_OVERVIEW_CHARS);
  const text = slice.rows.map((r) => formatOverviewLine(r as LiveOverviewRow)).join("\n");
  return text.length <= limit ? text : text.slice(0, limit);
}

// ========== 辅助函数 ==========

/** 估算渲染文本字节数（JSON.stringify 近似）。 */
export function estimatePackageSize(pkg: ContextPackage): number {
  return Buffer.byteLength(JSON.stringify(pkg), "utf8");
}

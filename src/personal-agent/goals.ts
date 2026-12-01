export type GoalCategory =
  | "health"
  | "relationships"
  | "finance"
  | "career"
  | "interests"
  | "productivity"
  | "custom";

export type GoalStatus = "active" | "paused" | "completed";

export interface GoalStep {
  id: string;
  title: string;
  done: boolean;
}

export interface Goal {
  id: string;
  title: string;
  description: string;
  category?: GoalCategory;
  parent_id?: string;
  status: GoalStatus;
  steps: GoalStep[];
  topic_id?: string;
  created_at: string;
  updated_at: string;
}

const VALID_CATEGORIES = new Set<GoalCategory>([
  "health",
  "relationships",
  "finance",
  "career",
  "interests",
  "productivity",
  "custom",
]);
const VALID_STATUSES = new Set<GoalStatus>(["active", "paused", "completed"]);
const ID_RE = /^[\w-]{1,80}$/;

export const GOAL_FOLLOWUP_POLICY = {
  /** Active goal untouched for at least 7 days becomes eligible for follow-up. */
  staleAfterMs: 7 * 86_400_000,
  /** At most one goal follow-up globally every 3 days. */
  globalGapMs: 3 * 86_400_000,
  /** At most one follow-up for the same goal every 7 days. */
  perGoalGapMs: 7 * 86_400_000,
};

export const EMPTY_GOALS_DOC = JSON.stringify({ version: 1, goals: [] }, null, 2);

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * Validates and parses the `GOALS` memory document.
 * Throws on malformed input so callers never overwrite broken data with an empty list.
 */
export function parseGoalsDocument(content: string): Goal[] {
  if (!content.trim()) return [];
  if (content.length > 64_000) throw new Error("GOALS document exceeds 64000 characters");
  const parsed = JSON.parse(content) as unknown;
  if (!isObj(parsed) || parsed.version !== 1 || !Array.isArray(parsed.goals)) {
    throw new Error("GOALS document must be { version: 1, goals: [...] }");
  }
  if (parsed.goals.length > 100) throw new Error("GOALS document exceeds 100 goals");

  const goals: Goal[] = [];
  const ids = new Set<string>();

  for (const raw of parsed.goals) {
    if (!isObj(raw)) throw new Error("Goal entry must be an object");
    if (typeof raw.id !== "string" || !ID_RE.test(raw.id)) throw new Error("Invalid goal id");
    if (ids.has(raw.id)) throw new Error(`Duplicate goal id: ${raw.id}`);
    ids.add(raw.id);

    if (typeof raw.title !== "string" || !raw.title.trim() || raw.title.length > 160) {
      throw new Error(`Invalid goal title for ${raw.id}`);
    }
    if (typeof raw.description !== "string" || raw.description.length > 8_000) {
      throw new Error(`Invalid goal description for ${raw.id}`);
    }
    if (raw.category !== undefined && (typeof raw.category !== "string" || !VALID_CATEGORIES.has(raw.category as GoalCategory))) {
      throw new Error(`Invalid goal category for ${raw.id}`);
    }
    if (raw.parent_id !== undefined && (typeof raw.parent_id !== "string" || !ID_RE.test(raw.parent_id))) {
      throw new Error(`Invalid goal parent_id for ${raw.id}`);
    }
    if (typeof raw.status !== "string" || !VALID_STATUSES.has(raw.status as GoalStatus)) {
      throw new Error(`Invalid goal status for ${raw.id}`);
    }
    if (!Array.isArray(raw.steps) || raw.steps.length > 40) {
      throw new Error(`Invalid goal steps for ${raw.id}`);
    }
    const stepIds = new Set<string>();
    const steps: GoalStep[] = raw.steps.map(step => {
      if (!isObj(step) || typeof step.id !== "string" || !ID_RE.test(step.id)) {
        throw new Error(`Invalid step id in goal ${raw.id}`);
      }
      if (stepIds.has(step.id)) throw new Error(`Duplicate step id ${step.id} in goal ${raw.id}`);
      stepIds.add(step.id);
      if (typeof step.title !== "string" || !step.title.trim() || step.title.length > 160) {
        throw new Error(`Invalid step title in goal ${raw.id}`);
      }
      if (typeof step.done !== "boolean") throw new Error(`Invalid step done flag in goal ${raw.id}`);
      return { id: step.id, title: step.title.trim(), done: step.done };
    });

    if (typeof raw.created_at !== "string" || !Number.isFinite(Date.parse(raw.created_at))) {
      throw new Error(`Invalid created_at for goal ${raw.id}`);
    }
    if (typeof raw.updated_at !== "string" || !Number.isFinite(Date.parse(raw.updated_at))) {
      throw new Error(`Invalid updated_at for goal ${raw.id}`);
    }

    goals.push({
      id: raw.id,
      title: raw.title.trim(),
      description: raw.description,
      ...(raw.category ? { category: raw.category as GoalCategory } : {}),
      ...(raw.parent_id ? { parent_id: raw.parent_id } : {}),
      status: raw.status as GoalStatus,
      steps,
      ...(typeof raw.topic_id === "string" && raw.topic_id.trim() ? { topic_id: raw.topic_id.trim() } : {}),
      created_at: raw.created_at,
      updated_at: raw.updated_at,
    });
  }

  // Acyclic parent_id verification
  const byId = new Map(goals.map(g => [g.id, g]));
  for (const goal of goals) {
    let parent = goal.parent_id;
    const seen = new Set([goal.id]);
    while (parent) {
      if (!byId.has(parent) || seen.has(parent)) {
        throw new Error(`Invalid or cyclic parent_id on goal ${goal.id}`);
      }
      seen.add(parent);
      parent = byId.get(parent)!.parent_id;
    }
  }

  return goals;
}

export function serializeGoalsDocument(goals: Goal[]): string {
  const content = JSON.stringify({ version: 1, goals }, null, 2);
  parseGoalsDocument(content);
  return content;
}

/**
 * Selects the active goal that has gone the longest without an update (at least `staleAfterMs`),
 * excluding any goal IDs recently followed up within `perGoalGapMs`.
 */
export function findStaleGoal(
  goals: Goal[],
  now = Date.now(),
  recentlyFollowedIds: ReadonlySet<string> = new Set(),
): Goal | undefined {
  const cutoff = now - GOAL_FOLLOWUP_POLICY.staleAfterMs;
  const candidates = goals
    .filter(g => g.status === "active" && !recentlyFollowedIds.has(g.id))
    .map(g => ({ goal: g, updatedMs: Date.parse(g.updated_at) }))
    .filter(entry => Number.isFinite(entry.updatedMs) && entry.updatedMs <= cutoff)
    .sort((a, b) => a.updatedMs - b.updatedMs || a.goal.id.localeCompare(b.goal.id));
  return candidates[0]?.goal;
}

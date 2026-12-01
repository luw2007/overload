import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Task, TaskState } from "../control/store";
import type { AttentionItem, Work } from "../control/types";

export type ChildKind = "ship" | "scout";
export type ChildDisposition = "local" | "pr";
export type ChildScope = {
  repo: string;
  cwd?: string;
  allowed_effects: string[];
};
export type CoordinatorBindingInput = {
  work_id: string;
  conversation_id: string;
  session_id: string;
  contract_revision: number;
};
export type CoordinatorRoot = CoordinatorBindingInput & { created_at: number; updated_at: number };
export type CoordinatorDispatchInput = {
  work_id: string;
  request_id: string;
  title: string;
  repo: string;
  base_ref?: string;
  kind: ChildKind;
  scope: ChildScope;
  acceptance: string[];
  disposition?: ChildDisposition;
};
export type CoordinatorReviewEvidence = { path: string; sha256: string };
export type CoordinatorReviewInput = {
  work_id: string;
  task_id: string;
  attempt_id: string;
  state: TaskState;
  verdict: "accept" | "rework" | "escalate";
  reason: string;
  evidence: CoordinatorReviewEvidence[];
};
export type CoordinatorTransition = {
  id: number;
  task_id: string;
  event: string;
  to_state: TaskState;
  detail: Record<string, unknown>;
};
export type CoordinatorReview = {
  review_id: string;
  task_id: string;
  attempt_id: string;
  contract_revision: number;
  expected_state: TaskState;
  verdict: CoordinatorReviewInput["verdict"];
  reason: string;
  evidence: CoordinatorReviewEvidence[];
  evidence_digest: string;
  created_at: number;
};
export type CoordinatorChild = {
  task_id: string;
  request_id: string;
  work_id: string;
  kind: ChildKind;
  disposition: ChildDisposition;
  scope: ChildScope;
  acceptance: string[];
  contract_revision: number;
  report_path: string | null;
  task: Task;
  review: CoordinatorReview | null;
  unknown: boolean;
};
export type CoordinatorStatus = {
  root: CoordinatorRoot;
  work: Work;
  children: CoordinatorChild[];
  ready: boolean;
  pending: string[];
  evidence: Array<{ task_id: string; files: CoordinatorReviewEvidence[] }>;
};
export type CoordinatorDelivery = {
  status: "awaiting_human" | "already_pending" | "completed";
  work_id: string;
  item_id?: string;
  revision?: number;
  attention?: AttentionItem;
};
export type CoordinatorAcceptance = { work: Work; attention: AttentionItem };

const TASK_STATES = new Set<TaskState>(["queued", "starting", "running", "awaiting_human", "submitted", "blocked", "done", "failed", "abandoned"]);

export function ensureCoordinatorSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS coordinator_roots(
      work_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      contract_revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS coordinator_roots_conversation ON coordinator_roots(conversation_id);
    CREATE UNIQUE INDEX IF NOT EXISTS coordinator_roots_session ON coordinator_roots(session_id);
    CREATE TABLE IF NOT EXISTS coordinator_children(
      task_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('ship','scout')),
      disposition TEXT NOT NULL CHECK(disposition IN ('local','pr')),
      scope TEXT NOT NULL,
      acceptance TEXT NOT NULL,
      contract_revision INTEGER NOT NULL,
      report_path TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(work_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS coordinator_children_work ON coordinator_children(work_id, created_at, task_id);
    CREATE TABLE IF NOT EXISTS coordinator_reviews(
      review_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      contract_revision INTEGER NOT NULL,
      expected_state TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK(verdict IN ('accept','rework','escalate')),
      reason TEXT NOT NULL,
      evidence TEXT NOT NULL,
      evidence_digest TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(task_id, attempt_id)
    );
    CREATE INDEX IF NOT EXISTS coordinator_reviews_task ON coordinator_reviews(task_id, created_at);
  `);
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name}_object_required`);
  return value as Record<string, unknown>;
}
export function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name}_required`);
  return value.trim();
}
export function safeId(value: unknown, name: string): string {
  const result = text(value, name);
  if (result.length > 256) throw new Error(`${name}_too_long`);
  return result;
}
export function integer(value: unknown, name: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new Error(`${name}_invalid`);
  return value as number;
}
function stringArray(value: unknown, name: string, required = true): string[] {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || value.some(entry => typeof entry !== "string" || !entry.trim())) throw new Error(`${name}_invalid`);
  const result = value.map(entry => (entry as string).trim());
  if (new Set(result).size !== result.length) throw new Error(`${name}_duplicate`);
  if (required && result.length === 0) throw new Error(`${name}_required`);
  return result;
}
function parseScope(value: unknown): ChildScope {
  const input = record(value, "scope");
  const repo = text(input.repo, "scope_repo");
  const cwd = input.cwd === undefined ? undefined : text(input.cwd, "scope_cwd");
  const effects = input.allowed_effects === undefined ? input.effects : input.allowed_effects;
  const allowed_effects = stringArray(effects, "scope_allowed_effects", false);
  for (const key of Object.keys(input)) if (!["repo", "cwd", "allowed_effects", "effects"].includes(key)) throw new Error("scope_field_unsupported");
  return { repo, ...(cwd ? { cwd } : {}), allowed_effects };
}
export function parseBinding(value: unknown): CoordinatorBindingInput {
  const input = record(value, "binding");
  return { work_id: safeId(input.work_id, "work_id"), conversation_id: safeId(input.conversation_id, "conversation_id"), session_id: safeId(input.session_id, "session_id"), contract_revision: integer(input.contract_revision, "contract_revision", 1) };
}
export function parseDispatch(value: unknown): CoordinatorDispatchInput {
  const input = record(value, "dispatch");
  const kind = input.kind;
  if (kind !== "ship" && kind !== "scout") throw new Error("kind_invalid");
  const disposition = input.disposition === undefined ? "local" : input.disposition;
  if (disposition !== "local" && disposition !== "pr") throw new Error("disposition_invalid");
  const base_ref = input.base_ref === undefined ? "HEAD" : text(input.base_ref, "base_ref");
  return {
    work_id: safeId(input.work_id, "work_id"), request_id: safeId(input.request_id, "request_id"), title: text(input.title, "title"), repo: text(input.repo, "repo"), base_ref,
    kind, scope: parseScope(input.scope), acceptance: stringArray(input.acceptance, "acceptance"), disposition,
  };
}
export function parseReview(value: unknown): CoordinatorReviewInput {
  const input = record(value, "review");
  const state = text(input.state, "state") as TaskState;
  if (!TASK_STATES.has(state)) throw new Error("state_invalid");
  const verdict = input.verdict;
  if (verdict !== "accept" && verdict !== "rework" && verdict !== "escalate") throw new Error("verdict_invalid");
  const evidenceInput = input.evidence;
  if (!Array.isArray(evidenceInput) || evidenceInput.length === 0) throw new Error("evidence_required");
  const evidence = evidenceInput.map((entry, index) => {
    const item = record(entry, `evidence_${index}`);
    const path = text(item.path, `evidence_${index}_path`);
    const sha256 = text(item.sha256, `evidence_${index}_sha256`).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`evidence_${index}_sha256_invalid`);
    return { path, sha256 };
  });
  return { work_id: safeId(input.work_id, "work_id"), task_id: safeId(input.task_id, "task_id"), attempt_id: safeId(input.attempt_id, "attempt_id"), state, verdict, reason: text(input.reason, "reason"), evidence };
}
export function parseDeliver(value: unknown): { work_id: string; summary: string } {
  const input = record(value, "deliver");
  return { work_id: safeId(input.work_id, "work_id"), summary: text(input.summary, "summary") };
}
export function parseJson<T>(value: string, fallback: T): T {
  try { return JSON.parse(value) as T; } catch { return fallback; }
}
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const row = value as Record<string, unknown>;
  return `{${Object.keys(row).sort().map(key => `${JSON.stringify(key)}:${canonical(row[key])}`).join(",")}}`;
}
export function digest(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }

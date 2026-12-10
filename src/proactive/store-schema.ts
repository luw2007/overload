import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Contract, Work, WorkAuthority, WorkOrigin } from "../control/store";
import { ensurePersonalAgentSchema } from "../personal-agent/schema";
import { isSchemaEnsured, markSchemaEnsured } from "../shared/sqlite";
import { PROACTIVE_CARD_SCHEMA } from "./card-state";
import { MESSAGE_FILTER_SCHEMA } from "./message-filters";
import { ensureSignalTriageSchema } from "./triage-rules";
import type { Approval, TaskStatus } from "./types";

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

export function payloadDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function required(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export interface TaskRow {
  id: string;
  title: string;
  description: string;
  category: string;
  level: number;
  priority: number;
  status: TaskStatus;
  source_ids: string;
  parent_id: string | null;
  dependencies: string;
  created_at: string;
  updated_at: string;
  attempts: number;
  next_run_at: string | null;
  error: string | null;
  artifact: string | null;
  plan: string | null;
  dedupe_key: string | null;
  authority?: string | null;
  origin_json?: string | null;
  workspace_key?: string | null;
  cwd?: string | null;
  goal_digest?: string | null;
}

export interface RunRow {
  id: string;
  task_id: string;
  runtime: string;
  status: string;
  started_at: string;
  ended_at: string | null;
  attempt: number | null;
  error: string | null;
  usage: string | null;
  workspace: string | null;
  artifact: string | null;
}

export interface ApprovalRow {
  id: string;
  task_id: string;
  action: string;
  digest: string;
  status: Approval["status"];
  created_at: string;
  updated_at: string;
  result: string | null;
}

export interface ObservationRow {
  id: string;
  source: string;
  external_id: string;
  title: string;
  body: string;
  url: string | null;
  occurred_at: string;
  metadata: string;
}

export interface ToolRow {
  id: string;
  run_id: string;
  name: string;
  input: string;
  output: string;
  status: string;
  created_at: string;
}

export interface EventRow {
  id: string;
  kind: string;
  message: string;
  entity_id: string | null;
  data: string | null;
  created_at: string;
}

export interface SettingRow {
  value: string;
}

export interface CountRow {
  n: number;
}

export const VALID_ACTION_KINDS = new Set([
  "deliver_local",
  "lark_message",
  "lark_task",
  "github_comment",
  "github_pull_request",
  "plugin_action",
]);

export const PROACTIVE_SCHEMA = `
  ${MESSAGE_FILTER_SCHEMA}
  ${PROACTIVE_CARD_SCHEMA}
  CREATE TABLE IF NOT EXISTS proactive_observations(
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    external_id TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    url TEXT,
    occurred_at TEXT NOT NULL,
    metadata TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(source, external_id, fingerprint)
  );
  CREATE TABLE IF NOT EXISTS proactive_source_health(
    source TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    last_success_at TEXT,
    error TEXT,
    coverage TEXT,
    details TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS proactive_settings(
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS proactive_tasks(
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    category TEXT NOT NULL,
    level INTEGER NOT NULL,
    priority INTEGER NOT NULL,
    status TEXT NOT NULL,
    source_ids TEXT NOT NULL,
    parent_id TEXT,
    dependencies TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_run_at TEXT,
    error TEXT,
    artifact TEXT,
    plan TEXT,
    dedupe_key TEXT UNIQUE,
    authority TEXT NOT NULL DEFAULT 'owner_instruction',
    origin_json TEXT,
    workspace_key TEXT,
    cwd TEXT,
    goal_digest TEXT
  );
  CREATE TABLE IF NOT EXISTS proactive_runs(
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES proactive_tasks(id),
    runtime TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    attempt INTEGER,
    error TEXT,
    usage TEXT,
    workspace TEXT,
    artifact TEXT
  );
  CREATE TABLE IF NOT EXISTS proactive_tools(
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES proactive_runs(id),
    name TEXT NOT NULL,
    input TEXT NOT NULL,
    output TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS proactive_approvals(
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES proactive_tasks(id),
    action TEXT NOT NULL,
    digest TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    result TEXT
  );
  CREATE TABLE IF NOT EXISTS proactive_events(
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    entity_id TEXT,
    data TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS proactive_tasks_claim_idx ON proactive_tasks(status, next_run_at, priority, created_at);
  CREATE INDEX IF NOT EXISTS proactive_runs_task_idx ON proactive_runs(task_id);
  CREATE INDEX IF NOT EXISTS proactive_runs_task_started_idx ON proactive_runs(task_id, started_at DESC, id);
  CREATE INDEX IF NOT EXISTS proactive_approvals_status_idx ON proactive_approvals(status, created_at DESC);
  CREATE INDEX IF NOT EXISTS proactive_events_created_idx ON proactive_events(created_at);
`;

export function ensureProactiveSchema(db: Database): void {
  if (
    isSchemaEnsured(db, "proactive") &&
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proactive_tasks'").get()
  ) {
    ensureSignalTriageSchema(db);
    return;
  }
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  db.exec(PROACTIVE_SCHEMA);
  const cols = new Set(
    (db.query("PRAGMA table_info(proactive_tasks)").all() as Array<{ name: string }>).map(c => c.name),
  );
  for (const [col, def] of [
    ["authority", "TEXT NOT NULL DEFAULT 'owner_instruction'"],
    ["origin_json", "TEXT"],
    ["workspace_key", "TEXT"],
    ["cwd", "TEXT"],
    ["goal_digest", "TEXT"],
  ] as const) {
    if (!cols.has(col)) db.exec(`ALTER TABLE proactive_tasks ADD COLUMN ${col} ${def}`);
  }
  ensurePersonalAgentSchema(db);
  ensureSignalTriageSchema(db);
  markSchemaEnsured(db, "proactive");
}

export function workStateForTaskStatus(status: TaskStatus): Work["state"] {
  if (status === "done") return "completed";
  if (status === "cancelled") return "stopped";
  if (status === "inbox") return "candidate";
  return "active";
}

export function defaultProactiveWorkContract(title: string, cwd: string, owner = "operator"): Contract {
  return {
    objective: title,
    acceptance: [{ id: "verified", kind: "artifact", description: "Verified task execution artifact or receipt" }],
    non_goals: ["Unapproved external side effects"],
    scope: {
      cwd,
      human_only_effects: [
        "outbox:deliver_local",
        "outbox:lark_message",
        "outbox:lark_task",
        "outbox:github_comment",
        "outbox:github_pull_request",
      ],
    },
    budget: {},
    stop_conditions: [{ id: "owner_deny", kind: "judgment", description: "Owner rejected or cancelled the work" }],
    decision_owner: owner,
  };
}

export function writeFrozenGoalFile(
  stateDir: string,
  taskId: string,
  title: string,
  description: string,
  authority: WorkAuthority,
  origin: WorkOrigin,
): string {
  const wsDir = join(stateDir, "workspaces", taskId);
  mkdirSync(wsDir, { recursive: true, mode: 0o700 });
  const goalPath = join(wsDir, "GOAL.md");
  if (!existsSync(goalPath)) {
    const content = [
      `# ${title}`,
      "",
      `- WorkId: \`${taskId}\``,
      `- Authority: \`${authority}\``,
      ...(origin.workspace_key ? [`- WorkspaceKey: \`${origin.workspace_key}\``] : []),
      ...(origin.cwd ? [`- Cwd: \`${origin.cwd}\``] : []),
      "",
      "## Description",
      description,
      "",
      "## Frozen Verbatim Origin",
      origin.verbatim_text,
      "",
    ].join("\n");
    writeFileSync(goalPath, content, { mode: 0o600 });
  }
  return createHash("sha256").update(readFileSync(goalPath)).digest("hex");
}

export function verifyFrozenGoalFile(stateDir: string, taskId: string, expectedDigest?: string): void {
  if (!expectedDigest) return;
  const goalPath = join(stateDir, "workspaces", taskId, "GOAL.md");
  if (!existsSync(goalPath)) return;
  const actual = createHash("sha256").update(readFileSync(goalPath)).digest("hex");
  if (actual !== expectedDigest) {
    throw new Error(`GOAL.md digest mismatch for ${taskId}: expected ${expectedDigest.slice(0, 12)}, got ${actual.slice(0, 12)}`);
  }
}

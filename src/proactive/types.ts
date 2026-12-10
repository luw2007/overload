import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  resolveControlDbPath as resolveSharedControlDbPath,
  resolveOverloadStateDir,
} from "../shared/sqlite";
import type { WorkAuthority, WorkOrigin } from "../control/types";

export {
  migrateLegacyProactiveControlDbIfNeeded,
  type LegacyControlDbMigrationResult,
} from "./control-db-migration";

export type ModelRole = "routine" | "complex" | "review";
export type ModelStage = "discover" | "plan" | "execute" | "verify" | "adjudicate";
export type Difficulty = "routine" | "complex" | "adjudication";

export interface ModelSelection {
  role: ModelRole;
  model: string;
  effort: "medium" | "xhigh";
  maxOutputTokens: number;
  inputTokenTarget: number;
}

export interface ModelRoutingConfig {
  routine: ModelSelection;
  complex: ModelSelection;
  review: ModelSelection;
  maxHighCallsPerDay: number;
  highReserve: number;
  maxCallsPerRun: number;
  maxCallsPerTask: number;
  maxToolsPerTask: number;
  highConcurrency: number;
}

export interface ProactiveConfig {
  stateDir: string;
  controlPath: string;
  actor: string;
  pollSeconds: number;
  briefHour: number;
  briefMinute: number;
  quietStart: string;
  quietEnd: string;
  briefModel: string;
  concurrency: number;
  maxRunsPerDay: number;
  maxRunSeconds: number;
  maxAttempts: number;
  routing: ModelRoutingConfig;
  sourceLimit: number;
  sources: {
    calendar: boolean;
    mail: boolean;
    messages: boolean;
    documents: boolean;
    tasks: boolean;
    github: boolean;
    repositories: string[];
    localInbox: string;
  };
  paused: boolean;
  github?: { account: string; repository: string };
}

export interface Observation {
  id: string;
  source: string;
  externalId: string;
  title: string;
  body: string;
  url?: string;
  occurredAt: string;
  metadata?: Record<string, unknown>;
}

export interface SourceResult {
  source: string;
  observations: Observation[];
  cursor?: string;
  coverage: "complete" | "partial";
  details?: string;
}

export interface SourceHealthRecord {
  source: string;
  status: "healthy" | "error";
  lastSuccessAt: string | null;
  error: string | null;
  coverage: string | null;
  details: string | null;
  sourceStale?: boolean;
}

export type TaskStatus =
  | "inbox"
  | "ready"
  | "running"
  | "waiting_approval"
  | "retry_wait"
  | "blocked"
  | "done"
  | "failed"
  | "cancelled";

export interface PlanNode {
  id: string;
  title: string;
  instructions: string;
  kind: "analyze" | "research" | "document" | "code";
  dependencies: string[];
}

export interface Task {
  id: string;
  title: string;
  description: string;
  category: string;
  level: number;
  priority: number;
  status: TaskStatus;
  sourceIds: string[];
  parentId?: string;
  dependencies: string[];
  createdAt: string;
  updatedAt: string;
  attempts: number;
  nextRunAt?: string;
  error?: string;
  artifact?: string;
  plan?: PlanNode[];
  dedupeKey?: string;
  authority?: WorkAuthority;
  origin?: WorkOrigin;
  workspaceKey?: string;
  cwd?: string;
  goalDigest?: string;
}

export interface Run {
  id: string;
  taskId: string;
  runtime: string;
  status: string;
  startedAt: string;
  endedAt?: string;
  attempt?: number;
  error?: string;
  usage?: unknown;
  workspace?: string;
  artifact?: string;
}

export interface ToolRecord {
  id: string;
  runId: string;
  name: string;
  input: unknown;
  output: unknown;
  status: string;
  createdAt: string;
}

export type ActionKind =
  | "deliver_local"
  | "lark_message"
  | "lark_task"
  | "github_comment"
  | "github_pull_request"
  | "plugin_action";

export interface Action {
  kind: ActionKind;
  payload: Record<string, unknown>;
}

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "executing"
  | "succeeded"
  | "failed"
  | "uncertain";

export interface Approval {
  id: string;
  taskId: string;
  action: Action;
  digest: string;
  status: ApprovalStatus;
  createdAt: string;
  updatedAt: string;
  result?: unknown;
}

export interface EventRecord {
  id: string;
  kind: string;
  message: string;
  entityId?: string;
  data?: unknown;
  createdAt: string;
}

export interface DiscoveredTask {
  title: string;
  description: string;
  category: string;
  level: number;
  priority: number;
  sourceIds: string[];
  dedupeKey?: string;
  difficulty?: "routine" | "complex";
  routingReason?: string;
}

export interface ExecutionResult {
  status: "done" | "waiting_approval" | "blocked";
  artifact?: string;
  summary: string;
  plan?: PlanNode[];
  actions?: Action[];
  context?: unknown;
  discoveredTasks?: DiscoveredTask[];
}

export const DEFAULT_ROUTING: ModelRoutingConfig = {
  routine: {
    role: "routine",
    model: "group/work",
    effort: "medium",
    maxOutputTokens: 2048,
    inputTokenTarget: 6000,
  },
  complex: {
    role: "complex",
    model: "group/work",
    effort: "xhigh",
    maxOutputTokens: 4096,
    inputTokenTarget: 12000,
  },
  review: {
    role: "review",
    model: "group/work",
    effort: "xhigh",
    maxOutputTokens: 2048,
    inputTokenTarget: 10000,
  },
  maxHighCallsPerDay: 24,
  highReserve: 6,
  maxCallsPerRun: 6,
  maxCallsPerTask: 8,
  maxToolsPerTask: 10,
  highConcurrency: 1,
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validEnvValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === "undefined" || trimmed === "null") return undefined;
  return trimmed;
}

export function defaultOverloadStateDir(): string {
  return resolveOverloadStateDir();
}

export function defaultProactiveStateDir(): string {
  const envProactive = validEnvValue(process.env.OVERLOAD_PROACTIVE_DIR);
  if (envProactive) return resolve(envProactive);
  return join(defaultOverloadStateDir(), "proactive");
}

/**
 * Resolves the single authoritative SQLite control database (`orchestrator-answers.db`)
 * shared across Web, Adapter daemon, and Proactive modules (INV-03), converging on
 * `src/shared/sqlite.ts`'s path and environment variable precedence rules.
 */
export function resolveControlDbPath(stateDir?: string): string {
  const overloadHome = resolveOverloadStateDir();
  const defaultNestedProactive = join(overloadHome, "proactive");
  const explicitDir = validEnvValue(stateDir);
  const normalized = explicitDir ? resolve(explicitDir) : undefined;
  const hasProactiveDirEnv = Boolean(validEnvValue(process.env.OVERLOAD_PROACTIVE_DIR));

  if (!normalized || normalized === overloadHome || (!hasProactiveDirEnv && normalized === defaultNestedProactive)) {
    const resolved = resolveSharedControlDbPath(undefined, {
      stateDir: overloadHome,
      caller: "proactive.resolveControlDbPath",
    });
    const hasEnvOverride = Boolean(
      validEnvValue(process.env.OVERLOAD_CONTROL_PATH) ||
      validEnvValue(process.env.OVERLOAD_ANSWERS_PATH) ||
      validEnvValue(process.env.OVERLOAD_ORCHESTRATOR_PATH),
    );
    if (!hasEnvOverride && resolved === join(overloadHome, "control.db")) {
      return join(overloadHome, "orchestrator-answers.db");
    }
    return resolved;
  }

  return join(resolveOverloadStateDir(normalized), "orchestrator-answers.db");
}

export function defaultProactiveControlPath(stateDirOverride?: string): string {
  return resolveControlDbPath(stateDirOverride);
}

function loadDomainRepositories(overloadDir: string): string[] {
  try {
    const req = createRequire(import.meta.url);
    const domainsMod = req("./domains") as {
      loadDomains?: (dir: string) => Array<{ cwd?: string }>;
    };
    if (typeof domainsMod?.loadDomains === "function") {
      return domainsMod
        .loadDomains(overloadDir)
        .map(d => d.cwd)
        .filter((v): v is string => typeof v === "string" && v.length > 0);
    }
  } catch {
    // Fallback to direct domains.json inspection if ./domains is unavailable
  }

  const domainsPath = join(overloadDir, "domains.json");
  if (!existsSync(domainsPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(domainsPath, "utf8")) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.domains)
        ? parsed.domains
        : [];
    return list
      .map(entry => (isRecord(entry) && typeof entry.cwd === "string" ? entry.cwd.trim() : ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function loadProactiveConfig(
  stateDirOverride?: string,
  options?: { controlPath?: string; actor?: string },
): ProactiveConfig {
  const overloadDir = defaultOverloadStateDir();
  const stateDir = stateDirOverride || defaultProactiveStateDir();
  const controlPath = options?.controlPath?.trim() || defaultProactiveControlPath(stateDirOverride);
  const envActor = options?.actor?.trim() || process.env.OVERLOAD_ACTOR?.trim() || "";
  const defaults: ProactiveConfig = {
    stateDir,
    controlPath,
    actor: envActor || "operator",
    pollSeconds: 900,
    briefHour: 9,
    briefMinute: 30,
    quietStart: "22:30",
    quietEnd: "08:30",
    briefModel: "",
    concurrency: 2,
    maxRunsPerDay: 40,
    maxRunSeconds: 300,
    maxAttempts: 3,
    routing: structuredClone(DEFAULT_ROUTING),
    sourceLimit: 30,
    sources: {
      calendar: true,
      mail: true,
      messages: true,
      documents: true,
      tasks: true,
      github: true,
      repositories: loadDomainRepositories(overloadDir),
      localInbox: join(overloadDir, "inbox"),
    },
    paused: false,
    github: {
      account: process.env.OVERLOAD_GITHUB_ACCOUNT?.trim() || "operator",
      repository: process.env.OVERLOAD_GITHUB_REPO?.trim() || "operator/overload",
    },
  };

  const configPath = join(stateDir, "config.json");
  if (!existsSync(configPath)) return defaults;

  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    if (!isRecord(raw)) return defaults;
    const sources = isRecord(raw.sources) ? raw.sources : {};
    const github = isRecord(raw.github)
      && typeof raw.github.account === "string"
      && typeof raw.github.repository === "string"
      ? { account: raw.github.account, repository: raw.github.repository }
      : defaults.github;

    const mergedRouting: ModelRoutingConfig = structuredClone(defaults.routing);
    if (isRecord(raw.routing)) {
      const r = raw.routing;
      for (const roleKey of ["routine", "complex", "review"] as const) {
        const entry = r[roleKey];
        if (isRecord(entry)) {
          if (typeof entry.model === "string" && entry.model.trim()) {
            mergedRouting[roleKey].model = entry.model.trim().slice(0, 120);
          }
          if (entry.effort === "medium" || entry.effort === "xhigh") {
            mergedRouting[roleKey].effort = entry.effort;
          }
        }
      }
      if (typeof r.maxHighCallsPerDay === "number") {
        mergedRouting.maxHighCallsPerDay = Math.min(200, Math.max(1, Math.floor(r.maxHighCallsPerDay)));
      }
      if (typeof r.highReserve === "number") {
        mergedRouting.highReserve = Math.min(mergedRouting.maxHighCallsPerDay, Math.max(0, Math.floor(r.highReserve)));
      }
      if (typeof r.maxCallsPerRun === "number") {
        mergedRouting.maxCallsPerRun = Math.min(30, Math.max(1, Math.floor(r.maxCallsPerRun)));
      }
      if (typeof r.maxCallsPerTask === "number") {
        mergedRouting.maxCallsPerTask = Math.min(40, Math.max(1, Math.floor(r.maxCallsPerTask)));
      }
      if (typeof r.maxToolsPerTask === "number") {
        mergedRouting.maxToolsPerTask = Math.min(40, Math.max(1, Math.floor(r.maxToolsPerTask)));
      }
    }

    const hhmm = (v: unknown, fallback: string): string =>
      typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim()) ? v.trim() : fallback;

    const fileActor = typeof raw.actor === "string" && raw.actor.trim() ? raw.actor.trim() : "";

    return {
      ...defaults,
      actor: envActor || fileActor || defaults.actor,
      pollSeconds: typeof raw.pollSeconds === "number" ? Math.max(60, Math.min(86400, Math.floor(raw.pollSeconds))) : defaults.pollSeconds,
      briefHour: typeof raw.briefHour === "number" ? Math.max(0, Math.min(23, Math.floor(raw.briefHour))) : defaults.briefHour,
      briefMinute: typeof raw.briefMinute === "number" ? Math.max(0, Math.min(59, Math.floor(raw.briefMinute))) : defaults.briefMinute,
      quietStart: hhmm(raw.quietStart, defaults.quietStart),
      quietEnd: hhmm(raw.quietEnd, defaults.quietEnd),
      briefModel: typeof raw.briefModel === "string" ? raw.briefModel.trim().slice(0, 120) : defaults.briefModel,
      concurrency: typeof raw.concurrency === "number" ? Math.max(1, Math.min(4, Math.floor(raw.concurrency))) : defaults.concurrency,
      maxRunsPerDay: typeof raw.maxRunsPerDay === "number" ? Math.max(1, Math.floor(raw.maxRunsPerDay)) : defaults.maxRunsPerDay,
      maxRunSeconds: typeof raw.maxRunSeconds === "number" ? Math.max(30, Math.floor(raw.maxRunSeconds)) : defaults.maxRunSeconds,
      maxAttempts: typeof raw.maxAttempts === "number" ? Math.max(1, Math.min(5, Math.floor(raw.maxAttempts))) : defaults.maxAttempts,
      sourceLimit: typeof raw.sourceLimit === "number" ? Math.max(5, Math.min(100, Math.floor(raw.sourceLimit))) : defaults.sourceLimit,
      paused: typeof raw.paused === "boolean" ? raw.paused : defaults.paused,
      routing: mergedRouting,
      github,
      sources: {
        calendar: typeof sources.calendar === "boolean" ? sources.calendar : defaults.sources.calendar,
        mail: typeof sources.mail === "boolean" ? sources.mail : defaults.sources.mail,
        messages: typeof sources.messages === "boolean" ? sources.messages : defaults.sources.messages,
        documents: typeof sources.documents === "boolean" ? sources.documents : defaults.sources.documents,
        tasks: typeof sources.tasks === "boolean" ? sources.tasks : defaults.sources.tasks,
        github: typeof sources.github === "boolean" ? sources.github : defaults.sources.github,
        repositories: Array.isArray(sources.repositories)
          ? sources.repositories.filter((v): v is string => typeof v === "string" && v.length > 0)
          : defaults.sources.repositories,
        localInbox: typeof sources.localInbox === "string" && sources.localInbox.trim()
          ? sources.localInbox.trim()
          : defaults.sources.localInbox,
      },
    };
  } catch {
    return defaults;
  }
}

export function saveProactiveConfig(config: ProactiveConfig): void {
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  const configPath = join(config.stateDir, "config.json");
  const { stateDir: _stateDir, controlPath: _controlPath, ...serializable } = config;
  const tmpPath = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(serializable, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, configPath);
}

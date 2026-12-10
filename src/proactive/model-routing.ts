import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PersonalMemoryStore } from "../personal-agent/memory";
import { canonicalJson, type ProactiveStore } from "./store";
import { SignalTriageRuleStore } from "./triage-rules";
import {
  isRecord,
  type Difficulty,
  type ModelRoutingConfig,
  type ModelSelection,
  type ModelStage,
  type Run,
  type Task,
} from "./types";

export interface RouteDecision {
  difficulty: Difficulty;
  reason: string;
  recoveryUsed: boolean;
  adjudicationApproved: boolean;
}

const DAY = () => new Date().toISOString().slice(0, 10);
const resetAt = () => new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString();
const ledgerKey = "model-routing:daily-ledger";
const lockKey = "model-routing:high-lock";
const hintKey = (taskId: string) => `model-routing:task:${taskId}:hint`;
const recoveryKey = (taskId: string) => `model-routing:task:${taskId}:recovery`;

const words = (task: Task) => `${task.title}\n${task.description}`.toLowerCase();
export const DEFAULT_COMPLEX_PATTERN =
  /\b(root[ -]?cause|cross[ -]?module|security|auth(?:entication|orization)?|state(?:ful| machine)?|persistence|migration|database|race condition|concurren(?:cy|t)|incident|regression|investigat(?:e|ion)|multi[- ](?:deliverable|step)|architecture|ci)\b|根因|跨模块|权限|状态机|持久化|迁移|数据库|并发|安全|审计|多(?:个)?交付物/;

const MAX_ROUTING_KEYWORDS = 80;
const MAX_ROUTING_KEYWORD_CHARS = 64;

export interface ModelRoutingRulesFile {
  complexKeywords?: string[];
  routineOverrides?: string[];
  replaceDefault?: boolean;
}

export interface LoadedModelRoutingRules {
  complexPattern: RegExp;
  routineOverridePattern: RegExp | null;
  source: "default" | "file";
}

function escapeLiteralKeyword(keyword: string): string {
  return keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeKeywordList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length > MAX_ROUTING_KEYWORDS) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || cleaned.length > MAX_ROUTING_KEYWORD_CHARS) continue;
    out.push(cleaned);
  }
  return out;
}

function compileLiteralKeywordPattern(keywords: string[]): RegExp | null {
  if (!keywords.length) return null;
  const parts = keywords.map(kw => {
    const escaped = escapeLiteralKeyword(kw);
    return /^[a-z0-9]/.test(kw) && /[a-z0-9]$/.test(kw) ? `\\b${escaped}\\b` : escaped;
  });
  return new RegExp(parts.join("|"));
}

/**
 * Loads optional external routing keyword rules from `<stateDir>/model_routing_rules.json`.
 * All keywords are literally escaped before regex compilation (ReDoS-safe) and fall back
 * cleanly to `DEFAULT_COMPLEX_PATTERN` when the file is absent or malformed.
 */
export function loadModelRoutingRules(stateDir?: string): LoadedModelRoutingRules {
  if (!stateDir?.trim()) {
    return { complexPattern: DEFAULT_COMPLEX_PATTERN, routineOverridePattern: null, source: "default" };
  }
  const rulesPath = join(stateDir, "model_routing_rules.json");
  try {
    if (!existsSync(rulesPath)) {
      return { complexPattern: DEFAULT_COMPLEX_PATTERN, routineOverridePattern: null, source: "default" };
    }
    const parsed = JSON.parse(readFileSync(rulesPath, "utf8")) as unknown;
    if (!isRecord(parsed)) {
      return { complexPattern: DEFAULT_COMPLEX_PATTERN, routineOverridePattern: null, source: "default" };
    }
    const complexList = parsed.complexKeywords === undefined ? [] : sanitizeKeywordList(parsed.complexKeywords);
    const routineList = parsed.routineOverrides === undefined ? [] : sanitizeKeywordList(parsed.routineOverrides);
    if (complexList === null || routineList === null) {
      return { complexPattern: DEFAULT_COMPLEX_PATTERN, routineOverridePattern: null, source: "default" };
    }
    const replaceDefault = parsed.replaceDefault === true && complexList.length > 0;
    const extraComplex = compileLiteralKeywordPattern(complexList);
    const complexPattern = replaceDefault
      ? extraComplex!
      : extraComplex
        ? new RegExp(`${DEFAULT_COMPLEX_PATTERN.source}|${extraComplex.source}`)
        : DEFAULT_COMPLEX_PATTERN;
    const routineOverridePattern = compileLiteralKeywordPattern(routineList);
    return { complexPattern, routineOverridePattern, source: "file" };
  } catch {
    return { complexPattern: DEFAULT_COMPLEX_PATTERN, routineOverridePattern: null, source: "default" };
  }
}

type Reservation = {
  id: string;
  runId: string;
  taskId: string;
  stage: ModelStage;
  high: boolean;
  sent: boolean;
  createdAt: string;
};
type Ledger = { day: string; reservations: Reservation[] };
type HighLock = { runId: string; acquiredAt: string };

export type ToolResult = {
  sourceId: string;
  request: { name: string; input: Record<string, unknown> };
  result: unknown;
  status: "succeeded" | "failed";
  reused?: boolean;
};

export class ModelWaitError extends Error {
  constructor(
    public readonly retryAt: string,
    public readonly reason: string,
  ) {
    super(reason);
    this.name = "ModelWaitError";
  }
}

export class ModelSemanticError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ModelSemanticError";
  }
}

export function rememberTaskRoute(
  taskId: string,
  store: ProactiveStore,
  hint: { difficulty: Difficulty; reason: string; adjudicationApproved?: boolean },
): void {
  if (!taskId || !hint.reason.trim()) throw new Error("Routing hint requires task ID and reason");
  store.atomic(() =>
    store.setSetting(hintKey(taskId), {
      difficulty: hint.difficulty,
      reason: hint.reason.slice(0, 2000),
      adjudicationApproved: hint.adjudicationApproved === true,
    }),
  );
}

export function resolveTaskRoute(task: Task, store: ProactiveStore): RouteDecision {
  const saved = store.getSetting(hintKey(task.id));
  const recovery = store.getSetting(recoveryKey(task.id));
  const recoveryUsed = isRecord(recovery);
  const approved = isRecord(saved) && saved.adjudicationApproved === true;
  if (approved) {
    return { difficulty: "adjudication", reason: "Operator-approved adjudication route.", recoveryUsed, adjudicationApproved: true };
  }
  const routingRules = loadModelRoutingRules((store as { stateDir?: string } | undefined)?.stateDir);
  const text = words(task);
  const sourceScopeUnknown =
    task.category === "code"
    && (!task.description.trim() || /\b(unknown|tbd|unspecified|figure out|investigate)\b|未知|待定|不明确/.test(text));
  const multiStepPlan = (task.plan?.length ?? 0) > 1;
  const routineOverridden = !sourceScopeUnknown && !multiStepPlan && Boolean(routingRules.routineOverridePattern?.test(text));
  const structurallyComplex = sourceScopeUnknown || multiStepPlan || (!routineOverridden && routingRules.complexPattern.test(text));
  if (structurallyComplex) {
    return {
      difficulty: "complex",
      reason: sourceScopeUnknown ? "Code scope is not bounded." : "Task has a structural complex-work criterion.",
      recoveryUsed,
      adjudicationApproved: false,
    };
  }
  if (isRecord(saved)) {
    if ((saved.difficulty === "routine" || saved.difficulty === "complex") && typeof saved.reason === "string" && saved.reason.trim()) {
      return { difficulty: saved.difficulty, reason: saved.reason, recoveryUsed, adjudicationApproved: false };
    }
  }
  return { difficulty: "routine", reason: "Clearly bounded task without complex-work criteria.", recoveryUsed, adjudicationApproved: false };
}

export function relevantContext(task: Task, store: ProactiveStore): unknown {
  const triageRules = new SignalTriageRuleStore(store.database)
    .list({ includeDisabled: false })
    .slice(0, 20)
    .map(r => ({ source: r.source, matchKind: r.matchKind, pattern: r.pattern, effect: r.effect, targetDomain: r.targetDomain }));
  const memoryDoc = new PersonalMemoryStore(store.database).get("memory", "default");
  const leads = task.origin
    ? [
        {
          sourceKind: task.origin.source_kind,
          sourceIds: task.origin.source_ids,
          workspaceKey: task.origin.workspace_key ?? null,
          cwd: task.origin.cwd ?? null,
        },
      ]
    : [];
  return {
    preferences: triageRules,
    memorySummary: memoryDoc ? memoryDoc.summary : null,
    leads,
    note: "Context is assembled from structured triage rules, authoritative core memory, and frozen WorkOrigin references.",
  };
}

function validReservation(value: unknown): value is Reservation {
  return (
    isRecord(value)
    && typeof value.id === "string"
    && typeof value.runId === "string"
    && typeof value.taskId === "string"
    && typeof value.stage === "string"
    && typeof value.high === "boolean"
    && typeof value.sent === "boolean"
    && typeof value.createdAt === "string"
  );
}

function readLedger(store: ProactiveStore): Ledger {
  const saved = store.getSetting(ledgerKey);
  if (!isRecord(saved) || saved.day !== DAY()) return { day: DAY(), reservations: [] };
  const reservations = Array.isArray(saved.reservations) ? saved.reservations.filter(validReservation) : [];
  return { day: DAY(), reservations };
}

function purgeStale(store: ProactiveStore, value: Ledger): Ledger {
  const status = new Map(store.listRuns().map(run => [run.id, run.status]));
  return { ...value, reservations: value.reservations.filter(item => item.sent || status.get(item.runId) === "running") };
}

function isHigh(choice: ModelSelection) {
  return choice.role !== "routine";
}

function choiceFor(route: RouteDecision, stage: ModelStage, config: ModelRoutingConfig): ModelSelection {
  if (stage === "verify" || stage === "adjudicate") return config.review;
  if (route.difficulty === "complex" || route.difficulty === "adjudication" || route.recoveryUsed) return config.complex;
  return config.routine;
}

function ledgerCounts(value: Ledger) {
  return {
    high: value.reservations.filter(i => i.high).length,
    sent: value.reservations.filter(i => i.high && i.sent).length,
    total: value.reservations.length,
  };
}

export function routeAdmission(
  task: Task,
  config: ModelRoutingConfig,
  store: ProactiveStore,
): { allowed: boolean; reason?: string; retryAt?: string } {
  const phase = store.getSetting(`task-phase:${task.id}`);
  if (task.category === "read" || task.category === "discovery" || (isRecord(phase) && phase.phase === "done")) {
    return { allowed: true };
  }
  const route = resolveTaskRoute(task, store);
  const current = ledgerCounts(purgeStale(store, readLedger(store)));
  const awaitingVerify = isRecord(phase) && phase.phase === "verify";
  const initialHigh = route.difficulty === "complex" || route.difficulty === "adjudication" || route.recoveryUsed;
  const neededHigh = awaitingVerify ? 1 : initialHigh ? 2 : 1;
  const protectedReserve = !awaitingVerify && initialHigh && !route.recoveryUsed ? config.highReserve : 0;
  if (current.high + neededHigh > config.maxHighCallsPerDay - protectedReserve) {
    return { allowed: false, reason: "Daily high-model budget is reserved or exhausted.", retryAt: resetAt() };
  }
  return { allowed: true };
}

export function routingStatus(config: ModelRoutingConfig, store: ProactiveStore) {
  const current = ledgerCounts(purgeStale(store, readLedger(store)));
  return {
    day: DAY(),
    highCallsUsed: current.high,
    highCallsSent: current.sent,
    maxHighCallsPerDay: config.maxHighCallsPerDay,
    highReserve: config.highReserve,
    remainingHigh: Math.max(0, config.maxHighCallsPerDay - current.high),
    resetsAt: resetAt(),
  };
}

export class ModelSession {
  private readonly decision: RouteDecision;
  private readonly seenTools: ToolResult[] = [];
  private closed = false;
  private recoveryReason: string | undefined;
  private runCalls = 0;

  constructor(
    private readonly config: { routing: ModelRoutingConfig; maxRunSeconds: number },
    private readonly store: ProactiveStore,
    private readonly task: Task,
    private readonly run: Run,
    private readonly signal: AbortSignal,
  ) {
    this.decision = resolveTaskRoute(task, store);
    const existing = store.getSetting(recoveryKey(task.id));
    if (isRecord(existing) && typeof existing.reason === "string") {
      this.recoveryReason = existing.reason;
    }
  }

  get route(): RouteDecision {
    return { ...this.decision, recoveryUsed: this.recoveryReason !== undefined };
  }

  get toolResults(): ToolResult[] {
    return [...this.seenTools];
  }

  selection(stage: ModelStage): ModelSelection {
    return choiceFor(this.route, stage, this.config.routing);
  }

  close(): void {
    this.closed = true;
    this.snapshot();
  }

  snapshot(): Record<string, unknown> {
    const snap = {
      runId: this.run.id,
      taskId: this.task.id,
      route: this.route,
      runCalls: this.runCalls,
      toolCount: this.seenTools.length,
      closed: this.closed,
      updatedAt: new Date().toISOString(),
    };
    this.store.setSetting(`run-routing:${this.run.id}`, snap);
    return snap;
  }

  async call<T>(stage: ModelStage, invoke: (choice: ModelSelection, requestId: string) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("Model session is closed");
    if (this.signal.aborted) throw new Error("Run cancelled or timed out");
    if (this.runCalls >= this.config.routing.maxCallsPerRun) {
      throw new Error("Per-run model call budget exhausted");
    }
    const choice = this.selection(stage);
    const reservation = this.reserve(stage, choice);
    this.runCalls++;
    let locked = false;
    try {
      if (isHigh(choice)) {
        await this.acquireHighLock();
        locked = true;
      }
      this.store.atomic(() => {
        this.markSent(reservation.id);
        this.store.recordTool({
          runId: this.run.id,
          name: "model_route",
          input: { requestId: reservation.id, stage, difficulty: this.route.difficulty, model: choice.model, effort: choice.effort },
          output: { status: "started" },
          status: "started",
        });
      });
      const value = await invoke(choice, reservation.id);
      this.store.recordTool({
        runId: this.run.id,
        name: "model_route",
        input: { requestId: reservation.id, stage },
        output: { status: "success" },
        status: "succeeded",
      });
      return value;
    } catch (error) {
      this.store.recordTool({
        runId: this.run.id,
        name: "model_route",
        input: { requestId: reservation.id, stage },
        output: { status: "error", error: error instanceof Error ? error.message : String(error) },
        status: "failed",
      });
      throw error;
    } finally {
      if (locked) this.releaseHighLock();
    }
  }

  recover(error: unknown): boolean {
    if (!(error instanceof ModelSemanticError) || this.recoveryReason !== undefined) return false;
    if (this.route.difficulty === "adjudication") return false;
    this.recoveryReason =
      this.route.difficulty === "routine"
        ? "Semantic failure: one recovery upgrades execution to complex role."
        : "Semantic failure: one complex-role recovery is permitted.";
    this.store.atomic(() =>
      this.store.setSetting(recoveryKey(this.task.id), {
        reason: this.recoveryReason,
        at: new Date().toISOString(),
        error: error.message,
      }),
    );
    return true;
  }

  async readTool(
    request: { name: string; input: Record<string, unknown> },
    invoke: () => Promise<unknown>,
  ): Promise<{ sourceId: string; request: { name: string; input: Record<string, unknown> }; result: unknown }> {
    const prior = this.seenTools.find(
      item => item.status === "succeeded" && item.request.name === request.name && canonicalJson(item.request.input) === canonicalJson(request.input),
    );
    if (prior) {
      return { sourceId: prior.sourceId, request: prior.request, result: prior.result };
    }
    if (this.seenTools.length >= this.config.routing.maxToolsPerTask) {
      throw new Error("Task evidence-tool budget exhausted.");
    }
    const sourceId = `tool:${this.seenTools.length + 1}`;
    const result = await invoke();
    if (isRecord(result) && Object.hasOwn(result, "error")) {
      this.seenTools.push({ sourceId, request, result, status: "failed" });
      throw new Error(String(result.error));
    }
    this.seenTools.push({ sourceId, request, result, status: "succeeded" });
    return { sourceId, request, result };
  }

  private reserve(stage: ModelStage, choice: ModelSelection): Reservation {
    return this.store.atomic(() => {
      const current = purgeStale(this.store, readLedger(this.store));
      const taskCalls = current.reservations.filter(r => r.taskId === this.task.id).length;
      if (taskCalls >= this.config.routing.maxCallsPerTask) {
        throw new Error("Per-task model call budget exhausted");
      }
      if (isHigh(choice)) {
        const usedHigh = current.reservations.filter(r => r.high).length;
        if (usedHigh + 1 > this.config.routing.maxHighCallsPerDay) {
          throw new ModelWaitError(resetAt(), "Daily high-model budget exhausted.");
        }
      }
      const res: Reservation = {
        id: randomUUID(),
        runId: this.run.id,
        taskId: this.task.id,
        stage,
        high: isHigh(choice),
        sent: false,
        createdAt: new Date().toISOString(),
      };
      current.reservations.push(res);
      this.store.setSetting(ledgerKey, current);
      return res;
    });
  }

  private markSent(id: string) {
    const current = readLedger(this.store);
    const found = current.reservations.find(r => r.id === id);
    if (found) found.sent = true;
    this.store.setSetting(ledgerKey, current);
  }

  private async acquireHighLock() {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (this.signal.aborted) throw new Error("Cancelled while waiting for high-model lock");
      const acquired = this.store.atomic(() => {
        const current = this.store.getSetting(lockKey) as HighLock | undefined;
        const stale = !current || !this.store.listRuns().some(r => r.id === current.runId && r.status === "running");
        if (stale || current?.runId === this.run.id) {
          this.store.setSetting(lockKey, { runId: this.run.id, acquiredAt: new Date().toISOString() });
          return true;
        }
        return false;
      });
      if (acquired) return;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new ModelWaitError(new Date(Date.now() + 30_000).toISOString(), "High-model concurrency lock busy.");
  }

  private releaseHighLock() {
    this.store.atomic(() => {
      const current = this.store.getSetting(lockKey) as HighLock | undefined;
      if (current?.runId === this.run.id) {
        this.store.setSetting(lockKey, null);
      }
    });
  }
}

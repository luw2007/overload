import { evaluateRetryBudget } from "../control/retry-classifier";
import { ModelWaitError, rememberTaskRoute, routeAdmission, routingStatus } from "./model-routing";
import { cancelTaskOutboxApprovals, projectOutboxApproval } from "./outbox-bridge";
import { POLICY_BLOCKED_PREFIX, policyBlockedMessage } from "./runtime-state";
import type { ProactiveStore } from "./store";
import type { Approval, ExecutionResult, ProactiveConfig, Run, Task } from "./types";

export interface SchedulerHooks {
  onApprovalCreated?: (approval: Approval, task: Task) => Promise<void> | void;
}

export class ProactiveScheduler {
  private readonly active = new Map<string, AbortController>();
  private tickInProgress = false;
  private interval: ReturnType<typeof setInterval> | undefined;
  private started = false;

  constructor(
    private readonly store: ProactiveStore,
    private readonly config: ProactiveConfig,
    private readonly execute: (task: Task, run: Run, signal: AbortSignal) => Promise<ExecutionResult>,
    private readonly hooks: SchedulerHooks = {},
  ) {}

  start() {
    if (this.started) return;
    this.started = true;
    this.store.recoverInterrupted();
    this.interval = setInterval(() => void this.tick(), 1000);
    void this.tick();
  }

  async stop() {
    this.started = false;
    clearInterval(this.interval);
    this.interval = undefined;
    for (const controller of this.active.values()) controller.abort();
    await Promise.allSettled([...this.active.keys()].map(taskId => this.waitForTask(taskId)));
  }

  /** Runs a single scheduling pass (usable both in daemon mode and one-shot CLI `tick`). */
  async tick(options?: { allowWhenStopped?: boolean; waitForCompletion?: boolean }) {
    if (!this.started && !options?.allowWhenStopped) return;
    if (this.tickInProgress) return;
    this.tickInProgress = true;
    const spawned: Promise<void>[] = [];
    try {
      for (const task of this.store.listTasks()) {
        if (task.plan?.length && task.status !== "done" && task.status !== "cancelled") {
          this.store.refreshParent(task.id);
        }
      }
      if (this.config.paused || this.store.getSetting("paused") === true) return;

      for (const task of this.store.listTasks()) {
        if (task.status === "retry_wait" && task.attempts >= this.config.maxAttempts) {
          this.store.updateTask(task.id, {
            status: "failed",
            nextRunAt: undefined,
            error: task.error || "automatic attempt budget exhausted after interruption",
          });
        }
      }

      while (this.active.size < this.config.concurrency && this.store.dailyRunCount() < this.config.maxRunsPerDay) {
        const nowIso = new Date().toISOString();
        const candidate = this.store.listTasks().find(
          task =>
            (task.status === "ready" || task.status === "retry_wait")
            && (!task.nextRunAt || task.nextRunAt <= nowIso)
            && task.dependencies.every(dep => this.store.getTask(dep)?.status === "done")
            && routeAdmission(task, this.config.routing, this.store).allowed,
        );
        if (!candidate) break;
        const claimed = this.store.claimTask(candidate.id);
        if (!claimed) break;
        spawned.push(this.run(claimed));
      }
    } finally {
      this.tickInProgress = false;
    }
    if (options?.waitForCompletion && spawned.length) {
      await Promise.allSettled(spawned);
    }
  }

  async cancel(taskId: string) {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error("task not found");
    this.active.get(taskId)?.abort();
    this.store.updateTask(taskId, { status: "cancelled", error: "cancelled by operator", nextRunAt: undefined });
    cancelTaskOutboxApprovals(this.store, taskId);
    for (const child of this.store.listTasks().filter(c => c.parentId === taskId && c.status !== "done")) {
      await this.cancel(child.id);
    }
  }

  retry(taskId: string): Task {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error("task not found");
    if (!["failed", "blocked", "retry_wait"].includes(task.status)) throw new Error("task is not retryable");
    if (this.store.listApprovals().some(a => a.taskId === taskId)) {
      throw new Error("task has an approval history and cannot be retried");
    }
    if (task.plan?.length) {
      throw new Error("task already has a plan; retry the failed or blocked child instead");
    }
    return this.store.updateTask(taskId, { status: "ready", error: undefined, nextRunAt: undefined });
  }

  status() {
    const dailyRunCount = this.store.dailyRunCount();
    return {
      running: [...this.active.keys()],
      started: this.started,
      concurrency: this.config.concurrency,
      paused: this.config.paused || this.store.getSetting("paused") === true,
      dailyRunCount,
      maxRunsPerDay: this.config.maxRunsPerDay,
      budgetExhausted: dailyRunCount >= this.config.maxRunsPerDay,
      budgetResetsAt: new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString(),
      modelRouting: routingStatus(this.config.routing, this.store),
      waiting: this.store
        .listTasks()
        .filter(t => ["ready", "retry_wait"].includes(t.status))
        .flatMap(task => {
          const admission = routeAdmission(task, this.config.routing, this.store);
          return admission.allowed ? [] : [{ taskId: task.id, reason: admission.reason, retryAt: admission.retryAt }];
        }),
    };
  }

  private async run(task: Task) {
    const controller = new AbortController();
    this.active.set(task.id, controller);
    const run = this.store.startRun(task.id, "pi");
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      timeout = setTimeout(() => controller.abort(), Math.max(1, this.config.maxRunSeconds) * 1000);
      const result = await this.execute(task, run, controller.signal);
      if (this.store.getTask(task.id)?.status === "cancelled") {
        this.store.finishRun(run.id, { status: "cancelled", error: "cancelled by operator" });
        return;
      }
      if (controller.signal.aborted) {
        this.fail(task, run.id, "execution timed out");
        return;
      }
      await this.complete(task, run.id, result);
    } catch (error) {
      if (this.store.getTask(task.id)?.status === "cancelled") {
        this.store.finishRun(run.id, { status: "cancelled", error: "cancelled" });
      } else if (error instanceof ModelWaitError) {
        this.store.finishRun(run.id, { status: "waiting_budget", error: error.reason });
        this.store.updateTask(task.id, { status: "ready", nextRunAt: error.retryAt, error: error.reason });
      } else {
        this.fail(task, run.id, controller.signal.aborted ? "execution timed out" : error instanceof Error ? error.message : String(error));
      }
    } finally {
      clearTimeout(timeout);
      this.active.delete(task.id);
      if (this.started) void this.tick();
    }
  }

  private async complete(task: Task, runId: string, result: ExecutionResult) {
    if (result.discoveredTasks) {
      for (const discovered of result.discoveredTasks.slice(0, 8)) {
        if (
          !discovered.title?.trim()
          || !discovered.description?.trim()
          || !Array.isArray(discovered.sourceIds)
          || !Number.isInteger(discovered.level)
          || discovered.level < 1
          || discovered.level > 5
          || !Number.isInteger(discovered.priority)
          || discovered.priority < 1
          || discovered.priority > 5
        ) {
          continue;
        }
        const created = this.store.createTask({ ...discovered, status: "ready" });
        if (discovered.difficulty) {
          rememberTaskRoute(created.id, this.store, {
            difficulty: discovered.difficulty,
            reason: discovered.routingReason || "Discovery difficulty recommendation",
          });
        }
      }
    }
    if (result.context !== undefined) this.store.saveContext(result.context);
    if (result.plan?.length) {
      this.store.createPlanChildren(task.id, result.plan);
      this.store.finishRun(runId, { status: "planned", artifact: result.artifact });
      return;
    }
    if (result.actions?.length) {
      const createdApprovals: Approval[] = [];
      const updated = this.store.atomic(() => {
        for (const action of result.actions!) {
          createdApprovals.push(this.store.createApproval(task.id, action));
        }
        const nextTask = this.store.updateTask(task.id, {
          status: "waiting_approval",
          artifact: result.artifact,
          error: result.summary,
        });
        this.store.finishRun(runId, { status: "waiting_approval", artifact: result.artifact });
        for (const approval of createdApprovals) {
          projectOutboxApproval(this.store, approval, nextTask, { actor: this.config.actor });
        }
        return nextTask;
      });
      if (this.hooks.onApprovalCreated) {
        for (const approval of createdApprovals) {
          try {
            await this.hooks.onApprovalCreated(approval, updated);
          } catch {
            // Notification failure never invalidates the persisted approval
          }
        }
      }
      return;
    }
    const status = result.status === "done" ? "done" : result.status;
    this.store.updateTask(task.id, {
      status,
      artifact: result.artifact,
      error: result.status === "done" ? undefined : result.summary,
    });
    this.store.finishRun(runId, {
      status,
      artifact: result.artifact,
      error: result.status === "done" ? undefined : result.summary,
    });
    if (task.parentId) this.store.refreshParent(task.parentId);
  }

  private fail(task: Task, runId: string, message: string) {
    const current = this.store.getTask(task.id);
    if (!current || current.status === "cancelled") return;
    const policyBlocked = message.startsWith(POLICY_BLOCKED_PREFIX) ? message : policyBlockedMessage(message);
    if (policyBlocked) {
      this.store.finishRun(runId, { status: "blocked", error: policyBlocked });
      this.store.updateTask(task.id, { status: "blocked", error: policyBlocked, nextRunAt: undefined });
      if (current.parentId) this.store.refreshParent(current.parentId);
      return;
    }
    const priorRuns = this.store
      .listRuns(task.id)
      .filter(prev => prev.id !== runId && ["failed_retryable", "failed"].includes(prev.status));
    let consecutiveSameError = 0;
    for (const prev of priorRuns) {
      if (prev.error === message) consecutiveSameError += 1;
      else break;
    }
    const maxRetries = Math.max(0, this.config.maxAttempts - 1);
    const decision = evaluateRetryBudget({
      errText: message,
      attempts: Math.max(0, current.attempts - 1),
      consecutiveNoOpRounds: consecutiveSameError > 0 ? consecutiveSameError + 1 : 0,
      policy: {
        maxTransientRetries: Math.min(4, maxRetries),
        maxRateLimitRetries: Math.min(2, maxRetries),
        maxUnknownRetries: Math.min(1, maxRetries),
        baseDelayMs: 30_000,
        maxDelayMs: 3_600_000,
      },
    });
    const retryable = decision.shouldRetry && current.attempts < this.config.maxAttempts;
    if (!retryable && (decision.reason === "no_op_circuit_breaker" || decision.category === "permanent" || decision.category === "account_exhausted")) {
      this.store.addEvent(
        "retry_stopped",
        decision.reason === "no_op_circuit_breaker"
          ? "相同错误连续触发熔断，停止自动重试，等待人工检查。"
          : `错误分类为 ${decision.category}（${decision.reason}），停止自动重试，等待人工检查。`,
        task.id,
        { error: message, attempts: current.attempts, category: decision.category, reason: decision.reason },
      );
    }
    const delayMs = decision.delayMs > 0 ? decision.delayMs : Math.min(3_600_000, 30_000 * 2 ** Math.max(0, current.attempts - 1));
    this.store.finishRun(runId, { status: retryable ? "failed_retryable" : "failed", error: message });
    this.store.updateTask(
      task.id,
      retryable
        ? { status: "retry_wait", nextRunAt: new Date(Date.now() + delayMs).toISOString(), error: message }
        : { status: "failed", error: message },
    );
    if (current.parentId) this.store.refreshParent(current.parentId);
  }

  private async waitForTask(taskId: string) {
    while (this.active.has(taskId)) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}

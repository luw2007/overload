import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { rootProblemId } from "../control/context-pool";
import { getRecovery, getTask, resetUnknown, type Task, type TransitionDetail } from "../control/store";
import { openAnswersDb, requestApproval } from "./approval";
import { collectAndSpool } from "./context-collector";
import type { ManagedRunner } from "./orchestrator";
import { checkPr } from "./pr";
import { probeRunnerLiveness } from "./runner";
import type { SpoolWriter } from "./spool";
import { submitTask } from "./submit";
import { defaultPidAlive, type CommandExecutor } from "./worktree";

export type OrchestratorReconcileContext = {
  db: Database;
  spool: SpoolWriter;
  owner: string;
  ledgerPath: string;
  worktreeExec: CommandExecutor;
  artifactsDir: string;
  managedRunner?: ManagedRunner;
  started: Set<string>;
  lastCiCheck: Map<string, number>;
  reconciled: Set<string>;
  ciCheckInterval: number;
  mine: (task: Task, now: number) => boolean;
  casTransition: (id: string, event: string, detail?: TransitionDetail, now?: number) => Task | null;
  bumpUnknownAndMaybeBlock: (task: Task, now: number, reason: string) => void;
  collectAndResolve: (task: Task, now: number) => Promise<void>;
};

export async function reconcileStartingOp(ctx: OrchestratorReconcileContext, task: Task, now: number): Promise<void> {
  if (ctx.managedRunner?.owns(task) && getRecovery(ctx.db, task.task_id)) {
    if (task.stop_state === "stopped_confirmed") {
      ctx.casTransition(task.task_id, "spawn_fail", { reason: task.stop_reason ?? "managed_start_failed" }, now);
      return;
    }
    if (task.stop_state === "stop_unconfirmed" || task.stop_state === "stop_requested") {
      const current = getTask(ctx.db, task.task_id);
      if (current?.attempt_id === task.attempt_id && current.owner_instance !== ctx.owner && ctx.mine(current, now)) {
        ctx.db.run(
          "UPDATE tasks SET owner_instance=?,lease_expires_at=? WHERE task_id=? AND attempt_id=? AND (owner_instance IS NULL OR lease_expires_at IS NULL OR lease_expires_at<=?)",
          [ctx.owner, now + 60_000, task.task_id, task.attempt_id, now],
        );
      }
      const acquired = getTask(ctx.db, task.task_id);
      if (
        acquired?.owner_instance === ctx.owner &&
        acquired.attempt_id === task.attempt_id &&
        (!ctx.started.has(task.task_id) || current?.owner_instance !== ctx.owner) &&
        (await ctx.managedRunner.cleanupCreated?.(acquired)) === "confirmed"
      ) {
        ctx.casTransition(task.task_id, "spawn_fail", { reason: acquired.stop_reason ?? "managed_start_failed" }, now);
        return;
      }
      ctx.bumpUnknownAndMaybeBlock(task, now, "spawn_unverified");
      return;
    }
    const state = await ctx.managedRunner.probe(task);
    if (state === "ended") {
      ctx.casTransition(task.task_id, "session_bound", {}, now);
      await ctx.collectAndResolve(getTask(ctx.db, task.task_id)!, now);
    } else if (state === "running") {
      ctx.casTransition(task.task_id, "session_bound", {}, now);
    } else {
      ctx.bumpUnknownAndMaybeBlock(task, now, "spawn_unverified");
    }
    return;
  }
  const recovery = getRecovery(ctx.db, task.task_id);
  if (!recovery) {
    if (task.runner_pid == null && task.stable_id == null) return;
  } else if (recovery.spawn_state === "failed") return;
  if (!task.attempt_id) return;
  const p = probeRunnerLiveness(ctx.ledgerPath, task.task_id, task.attempt_id);
  if (p.kind === "found" && p.has_incarnation && p.pid != null && p.ended) {
    resetUnknown(ctx.db, task.task_id);
    ctx.casTransition(task.task_id, "session_bound", { stable_id: p.stable_id, runner_pid: p.pid, runner_boot_id: p.boot_id }, now);
    const bound = getTask(ctx.db, task.task_id);
    if (bound) await ctx.collectAndResolve(bound, now);
    return;
  }
  if (p.kind === "found" && p.has_incarnation && p.pid != null && defaultPidAlive(p.pid)) {
    resetUnknown(ctx.db, task.task_id);
    ctx.casTransition(task.task_id, "session_bound", { stable_id: p.stable_id, runner_pid: p.pid, runner_boot_id: p.boot_id }, now);
    return;
  }
  if (p.kind === "found" && p.has_incarnation && p.pid != null && !defaultPidAlive(p.pid)) {
    resetUnknown(ctx.db, task.task_id);
    ctx.casTransition(task.task_id, "runner_dead", {}, now);
    return;
  }
  ctx.bumpUnknownAndMaybeBlock(task, now, "spawn_unverified");
}

export async function reconcileRunningOp(ctx: OrchestratorReconcileContext, task: Task, now: number): Promise<void> {
  if (ctx.managedRunner?.owns(task)) {
    const state = await ctx.managedRunner.probe(task);
    if (state === "ended") await ctx.collectAndResolve(task, now);
    else if (state === "unknown") ctx.bumpUnknownAndMaybeBlock(task, now, "liveness_unknown");
    return;
  }
  if (task.runner_pid == null || !defaultPidAlive(task.runner_pid)) return;
  if (!task.attempt_id) return;
  const p = probeRunnerLiveness(ctx.ledgerPath, task.task_id, task.attempt_id);
  if (p.kind === "found" && p.ended) {
    resetUnknown(ctx.db, task.task_id);
    await ctx.collectAndResolve(task, now);
    return;
  }
  if (p.kind === "found" && p.has_incarnation && p.pid === task.runner_pid && p.boot_id === task.runner_boot_id) {
    resetUnknown(ctx.db, task.task_id);
    return;
  }
  if (p.kind === "found" && p.has_incarnation) {
    resetUnknown(ctx.db, task.task_id);
    ctx.reconciled.add(task.task_id);
    ctx.casTransition(task.task_id, "runner_dead", {}, now);
    return;
  }
  ctx.bumpUnknownAndMaybeBlock(task, now, "liveness_unknown");
}

export async function pollSubmittedOp(ctx: OrchestratorReconcileContext, task: Task, now: number): Promise<void> {
  if (!task.pr_url) {
    if (!task.worktree || !task.branch) return;
    const result = await submitTask(task, task.worktree, join(ctx.artifactsDir, task.task_id), ctx.worktreeExec);
    if (result.ok) {
      ctx.casTransition(task.task_id, "push_pr_ok", { pr_url: result.prUrl }, now);
    } else {
      ctx.casTransition(task.task_id, result.reason === "tool_missing" ? "tool_missing" : "push_fail", { reason: result.reason }, now);
    }
    return;
  }
  const lastCheck = ctx.lastCiCheck.get(task.task_id) ?? 0;
  if (now - lastCheck < ctx.ciCheckInterval) return;
  ctx.lastCiCheck.set(task.task_id, now);
  const pr = await checkPr(task.pr_url, ctx.worktreeExec);
  if (pr.status === "merged") {
    ctx.casTransition(task.task_id, "ci_merged", {}, now);
    ctx.lastCiCheck.delete(task.task_id);
  } else if (pr.status === "anomaly") {
    const existing = ctx.db.query("SELECT approval_id FROM approvals WHERE task_id=? AND gate='ci_anomaly' AND consumed_at IS NULL").get(task.task_id);
    if (!existing) requestApproval(ctx.db, ctx.spool, task.task_id, "ci_anomaly", pr.detail ?? "CI anomaly detected", ["recheck", "manual-followup", "abandon"]);
    ctx.casTransition(task.task_id, "ci_anomaly", { reason: pr.detail }, now);
    ctx.lastCiCheck.delete(task.task_id);
  } else if (pr.status === "observation_failed") {
    const failures = task.ci_observation_failures + 1;
    ctx.db.run("UPDATE tasks SET ci_observation_failures=?,updated_at=? WHERE task_id=?", [failures, now, task.task_id]);
    ctx.db.run("INSERT INTO task_events(task_id,at,from_state,to_state,event,detail) VALUES(?,?,?,?,?,?)", [task.task_id, now, task.state, task.state, "ci_observation_failed", JSON.stringify({ failures, reason: pr.detail })]);
    if (failures >= 2) {
      const existing = ctx.db.query("SELECT approval_id FROM approvals WHERE task_id=? AND gate='ci_anomaly' AND consumed_at IS NULL").get(task.task_id);
      if (!existing) requestApproval(ctx.db, ctx.spool, task.task_id, "ci_anomaly", "Unable to confirm PR/CI state", ["recheck", "manual-followup", "abandon"]);
      ctx.casTransition(task.task_id, "ci_anomaly", { reason: "ci_observation_failed", detail: pr.detail }, now);
      ctx.lastCiCheck.delete(task.task_id);
    }
  } else {
    ctx.db.run("UPDATE tasks SET ci_observation_failures=0,updated_at=? WHERE task_id=?", [now, task.task_id]);
  }
}

export function collectContextFactsOp(db: Database, spoolDir: string, owner: string): void {
  try {
    const rows = db.query("SELECT DISTINCT work_id FROM tasks WHERE work_id IS NOT NULL").all() as { work_id: string }[];
    for (const row of rows) {
      collectAndSpool(
        {
          orchestratorDb: db,
          work_id: row.work_id,
          problem_id: rootProblemId(row.work_id),
          actor: "orchestrator",
          runtime_id: owner,
        },
        spoolDir,
      );
    }
  } catch (error) {
    console.error("context collect failed:", error);
  }
}

export function readDecisionOwnerOp(workId: string): string | null {
  let control: Database | null = null;
  try {
    control = openAnswersDb(process.env.OVERLOAD_ANSWERS_PATH);
    const row = control.query("SELECT contract FROM control_works WHERE work_id=?").get(workId) as { contract: string | null } | null;
    if (!row?.contract) return null;
    try {
      const c = JSON.parse(row.contract) as { decision_owner?: string };
      return typeof c.decision_owner === "string" && c.decision_owner ? c.decision_owner : null;
    } catch { return null; }
  } catch {
    return null;
  } finally {
    control?.close();
  }
}

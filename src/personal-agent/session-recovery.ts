/**
 * Two-pole stale session recovery planner & `-pgid` process-group cancellation (INV-10).
 * - Pole A (`toolStepCount === 0`): zero external side-effect risk -> `auto_requeue`.
 * - Pole B (`toolStepCount > 0`): partial side effects possible -> `hold_in_now` (never silent replay).
 * - `/cancel`: `SIGTERM -> graceMs -> SIGKILL` to `-pgid`, protecting `pgid <= 1` and self process group.
 */

import { readFileSync } from "node:fs";

export type RecoverySessionStatus =
  | "running"
  | "queued"
  | "idle"
  | "completed"
  | "failed"
  | "cancelled";

export interface RecoverableSessionRecord {
  readonly sessionId: string;
  readonly topicId?: string;
  readonly taskId?: string;
  readonly status: RecoverySessionStatus;
  readonly toolStepCount: number;
  readonly lastActivityAtMs: number;
  readonly pgid?: number | null;
  readonly summary?: string;
}

export type StaleRecoveryPole = "pole_a_zero_tools" | "pole_b_has_side_effects";
export type StaleRecoveryAction = "auto_requeue" | "hold_in_now";

export interface StaleRecoveryDecision {
  readonly sessionId: string;
  readonly topicId?: string;
  readonly taskId?: string;
  readonly invariant: "INV-10";
  readonly pole: StaleRecoveryPole;
  readonly action: StaleRecoveryAction;
  readonly toolStepCount: number;
  readonly staleForMs: number;
  readonly requiresOwnerConfirmation: boolean;
  readonly reason: string;
  readonly pgid?: number | null;
}

export interface StaleRecoveryScanOptions {
  readonly nowMs: number;
  readonly staleAfterMs: number;
  readonly activeStatuses?: readonly RecoverySessionStatus[];
}

export interface StaleRecoveryPlan {
  readonly scannedCount: number;
  readonly staleCount: number;
  readonly autoRequeue: readonly StaleRecoveryDecision[];
  readonly holdInNow: readonly StaleRecoveryDecision[];
  readonly decisions: readonly StaleRecoveryDecision[];
}

const DEFAULT_ACTIVE_STATUSES: readonly RecoverySessionStatus[] = ["running", "queued"];

/** Classifies a stale session along the INV-10 two-pole boundary (`auto_requeue` vs `hold_in_now`). */
export function classifyStaleSessionRecovery(
  session: RecoverableSessionRecord,
  staleForMs = 0,
): StaleRecoveryDecision {
  const normalizedStaleMs = Math.max(0, Number.isFinite(staleForMs) ? staleForMs : 0);
  const steps = session.toolStepCount;
  const base = {
    sessionId: session.sessionId,
    ...(session.topicId !== undefined ? { topicId: session.topicId } : {}),
    ...(session.taskId !== undefined ? { taskId: session.taskId } : {}),
    ...(session.pgid !== undefined ? { pgid: session.pgid } : {}),
    invariant: "INV-10" as const,
    staleForMs: normalizedStaleMs,
  };

  if (Number.isInteger(steps) && steps === 0) {
    return {
      ...base,
      pole: "pole_a_zero_tools",
      action: "auto_requeue",
      toolStepCount: 0,
      requiresOwnerConfirmation: false,
      reason: "0 tool steps executed before stall; no external side-effect risk, safe to auto-requeue.",
    };
  }

  const safeSteps = Number.isFinite(steps) && steps > 0 ? Math.floor(steps) : -1;
  return {
    ...base,
    pole: "pole_b_has_side_effects",
    action: "hold_in_now",
    toolStepCount: safeSteps,
    requiresOwnerConfirmation: true,
    reason:
      safeSteps > 0
        ? `${safeSteps} tool step(s) already executed; silent replay forbidden, held in Now bar for Owner confirmation.`
        : "Invalid toolStepCount; conservatively held in Now bar for Owner confirmation.",
  };
}

/** Scans candidate sessions and splits stale active sessions into Pole A (`auto_requeue`) and Pole B (`hold_in_now`). */
export function scanAndPlanStaleRecoveries(
  sessions: readonly RecoverableSessionRecord[],
  options: StaleRecoveryScanOptions,
): StaleRecoveryPlan {
  if (!Number.isFinite(options.nowMs)) {
    throw new Error("scanAndPlanStaleRecoveries requires a finite nowMs.");
  }
  if (!Number.isFinite(options.staleAfterMs) || options.staleAfterMs <= 0) {
    throw new Error("scanAndPlanStaleRecoveries requires staleAfterMs > 0.");
  }

  const activeSet = new Set<RecoverySessionStatus>(options.activeStatuses ?? DEFAULT_ACTIVE_STATUSES);
  const autoRequeue: StaleRecoveryDecision[] = [];
  const holdInNow: StaleRecoveryDecision[] = [];
  const decisions: StaleRecoveryDecision[] = [];

  for (const session of sessions) {
    if (!activeSet.has(session.status)) continue;
    const staleForMs = options.nowMs - session.lastActivityAtMs;
    if (!Number.isFinite(staleForMs) || staleForMs < options.staleAfterMs) continue;
    const decision = classifyStaleSessionRecovery(session, staleForMs);
    decisions.push(decision);
    (decision.action === "auto_requeue" ? autoRequeue : holdInNow).push(decision);
  }

  return { scannedCount: sessions.length, staleCount: decisions.length, autoRequeue, holdInNow, decisions };
}

// --- `-pgid` Process Group Root-and-Branch Cancellation (INV-10) ---

export type KillFn = (pid: number, signal?: NodeJS.Signals | number) => boolean | void;
export type SleepFn = (ms: number) => Promise<void>;

export interface CancelProcessGroupOptions {
  readonly graceMs?: number;
  readonly pollIntervalMs?: number;
  readonly killFn?: KillFn;
  readonly sleepFn?: SleepFn;
  readonly selfPid?: number;
  readonly selfPgid?: number | null;
}

export type CancelProcessGroupStatus = "terminated" | "killed" | "already_exited" | "refused";

export interface CancelProcessGroupResult {
  readonly ok: boolean;
  readonly invariant: "INV-10";
  readonly status: CancelProcessGroupStatus;
  readonly pgid: number;
  readonly target: number | null;
  readonly signalsSent: readonly NodeJS.Signals[];
  readonly escalatedToSigkill: boolean;
  readonly reason?: string;
}

const DEFAULT_GRACE_MS = 1500;
const DEFAULT_POLL_INTERVAL_MS = 50;

const isEsrchError = (err: unknown): boolean =>
  Boolean(err && typeof err === "object" && (err as { code?: unknown }).code === "ESRCH");

const defaultSleep: SleepFn = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Cross-platform PGID detection supporting both Linux (`/proc/self/stat`) and macOS/Darwin (`ps -o pgid=`). */
export function resolveCurrentProcessGroupId(): number | null {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync("/proc/self/stat", "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen !== -1) {
        const pgrp = Number(stat.slice(rparen + 2).trim().split(/\s+/)[2]);
        if (Number.isInteger(pgrp) && pgrp > 1) return pgrp;
      }
    } catch {}
  }
  try {
    const out = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(process.pid)], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (out.exitCode === 0) {
      const pgrp = Number(new TextDecoder().decode(out.stdout).trim());
      if (Number.isInteger(pgrp) && pgrp > 1) return pgrp;
    }
  } catch {}
  return null;
}

function isGroupAlive(killFn: KillFn, targetNegPgid: number): boolean {
  try {
    killFn(targetNegPgid, 0);
    return true;
  } catch (err) {
    if (isEsrchError(err)) return false;
    throw err;
  }
}

/**
 * Cancels an entire process group via `-pgid`:
 * refuses `pgid <= 1` and caller's own pid/pgid, sends `SIGTERM`, waits `graceMs`,
 * and escalates to `SIGKILL` if the process group is still alive.
 */
export async function cancelProcessGroup(
  pidOrPgid: number,
  options?: CancelProcessGroupOptions,
): Promise<CancelProcessGroupResult> {
  const refused = (reason: string): CancelProcessGroupResult => ({
    ok: false,
    invariant: "INV-10",
    status: "refused",
    pgid: pidOrPgid,
    target: null,
    signalsSent: [],
    escalatedToSigkill: false,
    reason,
  });

  if (!Number.isInteger(pidOrPgid) || pidOrPgid <= 1) {
    return refused("Refused to signal invalid or protected pgid (must be integer > 1).");
  }

  const selfPid = options?.selfPid ?? process.pid;
  const selfPgid =
    options?.selfPgid !== undefined ? options.selfPgid : resolveCurrentProcessGroupId();
  if (pidOrPgid === selfPid || (selfPgid !== null && pidOrPgid === selfPgid)) {
    return refused(`Refused to signal current process/process-group (${pidOrPgid}).`);
  }

  const killFn: KillFn = options?.killFn ?? ((pid, sig) => process.kill(pid, sig));
  const sleepFn: SleepFn = options?.sleepFn ?? defaultSleep;
  const graceMs = Math.max(0, options?.graceMs ?? DEFAULT_GRACE_MS);
  const pollIntervalMs = Math.max(1, options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const target = -pidOrPgid;
  const signalsSent: NodeJS.Signals[] = [];

  const done = (
    status: Exclude<CancelProcessGroupStatus, "refused">,
    escalatedToSigkill: boolean,
  ): CancelProcessGroupResult => ({
    ok: true,
    invariant: "INV-10",
    status,
    pgid: pidOrPgid,
    target,
    signalsSent,
    escalatedToSigkill,
  });

  try {
    killFn(target, "SIGTERM");
    signalsSent.push("SIGTERM");
  } catch (err) {
    if (isEsrchError(err)) return done("already_exited", false);
    throw err;
  }

  if (graceMs > 0) {
    for (let elapsed = 0; elapsed < graceMs; ) {
      const step = Math.min(pollIntervalMs, graceMs - elapsed);
      await sleepFn(step);
      elapsed += step;
      if (!isGroupAlive(killFn, target)) return done("terminated", false);
    }
  } else if (!isGroupAlive(killFn, target)) {
    return done("terminated", false);
  }

  try {
    killFn(target, "SIGKILL");
    signalsSent.push("SIGKILL");
  } catch (err) {
    if (isEsrchError(err)) return done("terminated", false);
    throw err;
  }

  return done("killed", true);
}

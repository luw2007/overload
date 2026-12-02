/**
 * INV-09: 5-Stage Serial Attention Interruption Circuit Breaker.
 * Pure, side-effect-free evaluation pipeline over immutable snapshots.
 */

export type AttentionSignalKind =
  | "rigid_upcoming"
  | "elastic_nudge"
  | "brief_followup"
  | "ambient_signal";

export type BreakerDecision = "allow" | "suppress" | "defer";

export type BreakerGateId =
  | "gate1_rigid_upcoming_bypass"
  | "gate2_quiet_hours"
  | "gate3_pending_gate_backpressure"
  | "gate4_daily_budget_interval"
  | "gate5_dedup_cooldown";

export interface BreakerGateTrace {
  readonly gate: BreakerGateId;
  readonly outcome: "pass" | "bypass" | "defer" | "suppress";
  readonly detail: string;
}

export interface AttentionCandidate {
  readonly signalId: string;
  readonly kind: AttentionSignalKind;
  readonly dedupKey: string;
  readonly title?: string;
  readonly dueAt?: number | string | Date;
}

export type DedupHistory =
  | Readonly<Record<string, number | string | Date>>
  | ReadonlyMap<string, number | string | Date>;

export interface AttentionBreakerState {
  readonly now: number | string | Date;
  readonly pendingGateCount: number;
  readonly dailyElasticSentCount: number;
  readonly lastInterruptAt?: number | string | Date | null;
  readonly lastElasticSentAt?: number | string | Date | null;
  readonly recentDedupTimestamps?: DedupHistory;
}

export interface AttentionBreakerConfig {
  readonly rigidUpcomingWindowMs: number;
  readonly quietStart: string;
  readonly quietEnd: string;
  readonly timezoneOffsetMinutes: number;
  readonly maxDailyElasticPushes: number;
  readonly minInterruptIntervalMs: number;
  readonly dedupCooldownMs: number;
}

export interface AttentionBreakerResult {
  readonly decision: BreakerDecision;
  readonly triggeredGate?: BreakerGateId;
  readonly reason: string;
  readonly deferUntilIso?: string;
  readonly rigidBypassApplied: boolean;
  readonly auditTrace: readonly BreakerGateTrace[];
}

export interface QuietHoursEvaluation {
  readonly inQuietHours: boolean;
  readonly localMinuteOfDay: number;
  readonly deferUntilIso?: string;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_ATTENTION_BREAKER_CONFIG: Readonly<AttentionBreakerConfig> = Object.freeze({
  rigidUpcomingWindowMs: 36 * 3600_000,
  quietStart: "22:30",
  quietEnd: "08:30",
  timezoneOffsetMinutes: 480,
  maxDailyElasticPushes: 5,
  minInterruptIntervalMs: 45 * MINUTE_MS,
  dedupCooldownMs: 6 * 3600_000,
});

function toEpochMs(value: number | string | Date | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export function parseHhmmToMinutes(hhmm: string): number {
  const match = HHMM_RE.exec(hhmm.trim());
  if (!match) throw new Error(`Invalid HH:MM time format: "${hhmm}"`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function resolveConfig(overrides?: Partial<AttentionBreakerConfig>): AttentionBreakerConfig {
  const merged: AttentionBreakerConfig = {
    ...DEFAULT_ATTENTION_BREAKER_CONFIG,
    ...overrides,
  };
  parseHhmmToMinutes(merged.quietStart);
  parseHhmmToMinutes(merged.quietEnd);
  return merged;
}

/**
 * Evaluates whether `nowMs` falls within `[quietStart, quietEnd)` in the given
 * fixed UTC offset (`timezoneOffsetMinutes`), supporting cross-midnight windows.
 */
export function evaluateQuietHours(
  nowMs: number,
  quietStart: string,
  quietEnd: string,
  timezoneOffsetMinutes: number,
): QuietHoursEvaluation {
  const startMin = parseHhmmToMinutes(quietStart);
  const endMin = parseHhmmToMinutes(quietEnd);
  const offsetMs = timezoneOffsetMinutes * MINUTE_MS;
  const local = new Date(nowMs + offsetMs);
  const localMinuteOfDay = local.getUTCHours() * 60 + local.getUTCMinutes();

  if (startMin === endMin) return { inQuietHours: false, localMinuteOfDay };

  const crossesMidnight = startMin > endMin;
  const inQuietHours = crossesMidnight
    ? localMinuteOfDay >= startMin || localMinuteOfDay < endMin
    : localMinuteOfDay >= startMin && localMinuteOfDay < endMin;

  if (!inQuietHours) return { inQuietHours: false, localMinuteOfDay };

  const localMidnightMs = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const targetMidnightMs = crossesMidnight && localMinuteOfDay >= startMin
    ? localMidnightMs + DAY_MS
    : localMidnightMs;
  const deferUntilUtcMs = targetMidnightMs + endMin * MINUTE_MS - offsetMs;

  return {
    inQuietHours: true,
    localMinuteOfDay,
    deferUntilIso: new Date(deferUntilUtcMs).toISOString(),
  };
}

function lookupDedupTimestamp(history: DedupHistory | undefined, key: string): number | undefined {
  if (!history || !key) return undefined;
  const raw = history instanceof Map
    ? history.get(key)
    : (history as Record<string, number | string | Date>)[key];
  return toEpochMs(raw);
}

function freezeResult(result: AttentionBreakerResult): AttentionBreakerResult {
  return Object.freeze({
    ...result,
    auditTrace: Object.freeze(result.auditTrace.map(step => Object.freeze({ ...step }))),
  });
}

/**
 * Runs the 5-stage INV-09 Attention Breaker pipeline against an immutable snapshot.
 */
export function evaluateAttentionBreaker(
  candidate: AttentionCandidate,
  state: AttentionBreakerState,
  configOverrides?: Partial<AttentionBreakerConfig>,
): AttentionBreakerResult {
  const config = resolveConfig(configOverrides);
  const nowMs = toEpochMs(state.now);
  if (nowMs === undefined) throw new Error("Invalid state.now timestamp");

  const trace: BreakerGateTrace[] = [];

  // Gate 1: Rigid UPCOMING Claim Bypass (0 <= leadTimeMs <= 36h)
  const dueAtMs = toEpochMs(candidate.dueAt);
  const leadTimeMs = dueAtMs !== undefined ? dueAtMs - nowMs : undefined;
  const rigidBypass =
    candidate.kind === "rigid_upcoming" &&
    leadTimeMs !== undefined &&
    leadTimeMs >= 0 &&
    leadTimeMs <= config.rigidUpcomingWindowMs;

  trace.push({
    gate: "gate1_rigid_upcoming_bypass",
    outcome: rigidBypass ? "bypass" : "pass",
    detail: rigidBypass
      ? `rigid_upcoming within ${config.rigidUpcomingWindowMs}ms window (leadTimeMs=${leadTimeMs})`
      : `no rigid bypass (kind=${candidate.kind}, leadTimeMs=${leadTimeMs ?? "n/a"})`,
  });

  if (rigidBypass) {
    trace.push(
      { gate: "gate2_quiet_hours", outcome: "bypass", detail: "bypassed by Gate 1 rigid_upcoming" },
      { gate: "gate3_pending_gate_backpressure", outcome: "bypass", detail: "bypassed by Gate 1 rigid_upcoming" },
      { gate: "gate4_daily_budget_interval", outcome: "bypass", detail: "bypassed by Gate 1 rigid_upcoming" },
    );
  } else {
    // Gate 2: Quiet Hours (22:30-08:30, cross-midnight & custom timezone offset)
    const quiet = evaluateQuietHours(nowMs, config.quietStart, config.quietEnd, config.timezoneOffsetMinutes);
    if (quiet.inQuietHours) {
      trace.push({
        gate: "gate2_quiet_hours",
        outcome: "defer",
        detail: `within quiet hours ${config.quietStart}-${config.quietEnd} (offset=${config.timezoneOffsetMinutes}m)`,
      });
      return freezeResult({
        decision: "defer",
        triggeredGate: "gate2_quiet_hours",
        reason: `quiet_hours_active:${config.quietStart}-${config.quietEnd}`,
        deferUntilIso: quiet.deferUntilIso,
        rigidBypassApplied: false,
        auditTrace: trace,
      });
    }
    trace.push({ gate: "gate2_quiet_hours", outcome: "pass", detail: `outside quiet hours (min=${quiet.localMinuteOfDay})` });

    // Gate 3: Pending-Gate Backpressure Circuit Breaker
    const pendingGates = Math.max(0, Math.floor(state.pendingGateCount));
    if (pendingGates > 0) {
      trace.push({
        gate: "gate3_pending_gate_backpressure",
        outcome: "suppress",
        detail: `suppressed due to ${pendingGates} pending high-risk approval gate(s)`,
      });
      return freezeResult({
        decision: "suppress",
        triggeredGate: "gate3_pending_gate_backpressure",
        reason: `pending_gate_backpressure:count=${pendingGates}`,
        rigidBypassApplied: false,
        auditTrace: trace,
      });
    }
    trace.push({ gate: "gate3_pending_gate_backpressure", outcome: "pass", detail: "no pending approval gates" });

    // Gate 4: Daily Elastic Budget & Min Interruption Interval
    if (state.dailyElasticSentCount >= config.maxDailyElasticPushes) {
      trace.push({
        gate: "gate4_daily_budget_interval",
        outcome: "suppress",
        detail: `daily elastic budget exhausted (${state.dailyElasticSentCount}/${config.maxDailyElasticPushes})`,
      });
      return freezeResult({
        decision: "suppress",
        triggeredGate: "gate4_daily_budget_interval",
        reason: `daily_budget_exhausted:${state.dailyElasticSentCount}/${config.maxDailyElasticPushes}`,
        rigidBypassApplied: false,
        auditTrace: trace,
      });
    }

    const lastInterruptMs = toEpochMs(state.lastInterruptAt ?? state.lastElasticSentAt);
    if (lastInterruptMs !== undefined && lastInterruptMs <= nowMs) {
      const elapsedMs = nowMs - lastInterruptMs;
      if (elapsedMs < config.minInterruptIntervalMs) {
        trace.push({
          gate: "gate4_daily_budget_interval",
          outcome: "suppress",
          detail: `min interrupt interval active (${elapsedMs}ms < ${config.minInterruptIntervalMs}ms)`,
        });
        return freezeResult({
          decision: "suppress",
          triggeredGate: "gate4_daily_budget_interval",
          reason: `min_interval_active:${elapsedMs}ms<${config.minInterruptIntervalMs}ms`,
          rigidBypassApplied: false,
          auditTrace: trace,
        });
      }
    }
    trace.push({
      gate: "gate4_daily_budget_interval",
      outcome: "pass",
      detail: `budget ok (${state.dailyElasticSentCount}/${config.maxDailyElasticPushes}) and interval satisfied`,
    });
  }

  // Gate 5: Semantic Fingerprint Dedup Cooldown (guards both elastic & rigid signals)
  const lastDedupMs = lookupDedupTimestamp(state.recentDedupTimestamps, candidate.dedupKey);
  if (lastDedupMs !== undefined) {
    if (lastDedupMs <= nowMs && nowMs - lastDedupMs < config.dedupCooldownMs) {
      const dedupElapsedMs = nowMs - lastDedupMs;
      trace.push({
        gate: "gate5_dedup_cooldown",
        outcome: "suppress",
        detail: `dedupKey="${candidate.dedupKey}" within cooldown (${dedupElapsedMs}ms < ${config.dedupCooldownMs}ms)`,
      });
      return freezeResult({
        decision: "suppress",
        triggeredGate: "gate5_dedup_cooldown",
        reason: `dedup_cooldown_active:${candidate.dedupKey}`,
        rigidBypassApplied: rigidBypass,
        auditTrace: trace,
      });
    }
  }
  trace.push({ gate: "gate5_dedup_cooldown", outcome: "pass", detail: `dedupKey="${candidate.dedupKey}" clear` });

  return freezeResult({
    decision: "allow",
    ...(rigidBypass ? { triggeredGate: "gate1_rigid_upcoming_bypass" as const } : {}),
    reason: rigidBypass ? "rigid_upcoming_bypass_allowed" : "all_gates_passed",
    rigidBypassApplied: rigidBypass,
    auditTrace: trace,
  });
}

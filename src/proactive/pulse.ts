import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { FeishuCardV2 } from "../adapters/cards-v2";
import {
  isQuietHours,
  loadPulseNotifyState,
  localCalendarDay,
  runDailyBrief,
  runWatch,
  savePulseNotifyState,
  type StructuredBrief,
} from "./brief";
import {
  DEFAULT_ATTENTION_BREAKER_CONFIG,
  evaluateAttentionBreaker,
  type AttentionBreakerConfig,
  type AttentionBreakerResult,
  type AttentionBreakerState,
  type AttentionCandidate,
} from "./attention-breaker";
import {
  freezeEvidenceEnvelope,
  type EvidenceEnvelope,
  type EvidenceEnvelopeInput,
  type FreezeEvidenceOptions,
} from "./evidence-envelope";
import type { CollectedSignals, CollectHighSignalOptions } from "./collect";
import { distillDecisionFriction } from "./distill";
import {
  initiativePolicyFor,
  loadProactivePolicy,
  type InitiativeLevel,
} from "./initiative";
import {
  OutcomeReturnPath,
  runPersonalAgentTick,
  type PersonalAgentTickSummary,
} from "../personal-agent";
import { retireExpiredNoSideEffectCards } from "../control/attention-material";
import { reconcileProactiveOutbox } from "./outbox-bridge";
import type { PiCodeRunnerDeps } from "./pi-runner";
import { executeProactiveTask } from "./runtime";
import { ProactiveScheduler } from "./scheduler";
import { ProactiveStore } from "./store";
import { defaultProactiveStateDir, loadProactiveConfig } from "./types";

export const PULSE_LAST_TICK_KEY = "pulse:last_tick";

export interface PulseOptions {
  stateDir?: string;
  controlPath?: string;
  actor?: string;
  heartbeatPath?: string;
  dryRun?: boolean;
  force?: boolean;
  skipInvestScan?: boolean;
  skipDailyBrief?: boolean;
  initiativeLevel?: InitiativeLevel;
  briefWeekdaysOnly?: boolean;
  skipEmptyBrief?: boolean;
  antiStacking?: boolean;
  now?: Date;
  collectFn?: (windowHours: number, options?: CollectHighSignalOptions) => Promise<CollectedSignals>;
  synthesizeFn?: (prompt: string, model?: string) => Promise<string>;
  sendCard?: (card: FeishuCardV2) => Promise<string>;
  invokeModel?: (prompt: string, signal: AbortSignal) => Promise<string>;
  codeDeps?: PiCodeRunnerDeps;
}

export interface PulseSummary {
  at: string;
  paused: boolean;
  initiativeLevel?: InitiativeLevel;
  retiredExpiredCards?: number;
  recoveredRuns: number;
  outboxReconciled: number;
  watch: {
    pushed: boolean;
    count: number;
    reason?: string;
    messageId?: string;
  };
  dailyBrief: {
    triggered: boolean;
    messageId?: string;
    items?: number;
    reason?: string;
  };
  scheduler: {
    running: number;
    dailyRuns: number;
    pendingApprovals: number;
  };
  personalAgent?: PersonalAgentTickSummary;
  zeroTokenShortCircuit?: boolean;
  distilledProposalId?: string | null;
  attentionGate?: AttentionBreakerResult;
  evidenceEnvelopes?: EvidenceEnvelope[];
  heartbeatPath: string;
}

export type PulseSignalEvidenceInput =
  | EvidenceEnvelopeInput
  | {
      readonly id: string;
      readonly title: string;
      readonly summary: string;
      readonly source?: string;
      readonly chatId?: string;
      readonly messageIds?: readonly string[];
      readonly quotes?: readonly string[];
      readonly sourceLinks?: readonly string[];
      readonly timestamp?: string | number | Date;
      readonly capturedAt?: string | number | Date;
    };

/** Wave 3B Thin Wiring: evaluates INV-09 5-stage attention breaker for proactive pulse candidates. */
export function evaluatePulseAttentionGate(
  candidate: AttentionCandidate,
  state: AttentionBreakerState,
  config?: Partial<AttentionBreakerConfig>,
): AttentionBreakerResult {
  return evaluateAttentionBreaker(candidate, state, config);
}

/** Wave 3B Thin Wiring: freezes a proactive signal into a tamper-evident EvidenceEnvelope. */
export function freezePulseSignalEvidence(
  signal: PulseSignalEvidenceInput,
  options?: FreezeEvidenceOptions,
): EvidenceEnvelope {
  if ("signalId" in signal) {
    return freezeEvidenceEnvelope(signal, options);
  }
  const chatId = signal.chatId?.trim() || (signal.source ? `source:${signal.source}` : "pulse:unknown");
  const capturedAt = signal.capturedAt ?? signal.timestamp ?? new Date().toISOString();
  return freezeEvidenceEnvelope(
    {
      signalId: signal.id,
      chatId,
      messageIds: signal.messageIds ?? [],
      title: signal.title,
      summary: signal.summary,
      quotes: signal.quotes,
      sourceLinks: signal.sourceLinks,
      capturedAt,
    },
    options,
  );
}

export function resolvePulseHeartbeatPath(stateDir: string, explicitPath?: string): string {
  if (explicitPath?.trim()) return explicitPath.trim();
  if (stateDir !== defaultProactiveStateDir()) {
    return join(stateDir, "pulse.heartbeat");
  }
  const overloadRoot = process.env.OVERLOAD_LEDGER_PATH
    ? dirname(process.env.OVERLOAD_LEDGER_PATH)
    : join(homedir(), ".overload");
  return join(overloadRoot, "pulse.heartbeat");
}

function writePulseHeartbeat(path: string, summary: PulseSummary): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

interface OutboundLedgerSnapshot {
  dailyElasticSentCount: number;
  lastInterruptAt: number | null;
  lastElasticSentAt: number | null;
  recentDedupTimestamps: Record<string, number>;
}

function aggregateOutboundLedgerState(
  store: ProactiveStore,
  now: Date,
  dedupWindowMs = DEFAULT_ATTENTION_BREAKER_CONFIG.dedupCooldownMs,
): OutboundLedgerSnapshot {
  const exists = store.database
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_outbound_ledger'")
    .get();
  if (!exists) {
    return {
      dailyElasticSentCount: 0,
      lastInterruptAt: null,
      lastElasticSentAt: null,
      recentDedupTimestamps: {},
    };
  }
  const nowMs = now.getTime();
  const startOfDayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const endOfDayMs = startOfDayMs + 86_400_000;
  const countRow = store.database
    .query<{ n: number }, [number, number]>(
      "SELECT count(*) AS n FROM channel_outbound_ledger WHERE card_kind = 'watch' AND created_at >= ? AND created_at < ?",
    )
    .get(startOfDayMs, endOfDayMs);

  const lastInterruptRow = store.database
    .query<{ ts: number | null }, [number]>(
      "SELECT MAX(created_at) AS ts FROM channel_outbound_ledger WHERE card_kind IN ('watch', 'brief', 'decision', 'action_message') AND created_at <= ?",
    )
    .get(nowMs);

  const lastElasticRow = store.database
    .query<{ ts: number | null }, [number]>(
      "SELECT MAX(created_at) AS ts FROM channel_outbound_ledger WHERE card_kind = 'watch' AND created_at <= ?",
    )
    .get(nowMs);

  const dedupSinceMs = nowMs - dedupWindowMs;
  const recentRows = store.database
    .query<
      { message_id: string; card_kind: string; item_id: string | null; work_id: string | null; created_at: number },
      [number, number]
    >(
      "SELECT message_id, card_kind, item_id, work_id, created_at FROM channel_outbound_ledger WHERE created_at >= ? AND created_at <= ? ORDER BY created_at DESC",
    )
    .all(dedupSinceMs, nowMs);

  const recentDedupTimestamps: Record<string, number> = {};
  const recordKey = (key: string | null | undefined, ts: number): void => {
    if (!key) return;
    const prev = recentDedupTimestamps[key];
    if (prev === undefined || ts > prev) recentDedupTimestamps[key] = ts;
  };

  for (const row of recentRows) {
    recordKey(row.item_id, row.created_at);
    recordKey(row.work_id, row.created_at);
  }

  const hasDeliveries = store.database
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_deliveries'")
    .get();
  if (hasDeliveries) {
    const deliveryRows = store.database
      .query<{ business_key: string; created_at: number }, [number, number]>(
        `SELECT d.business_key, l.created_at
         FROM channel_deliveries d
         JOIN channel_outbound_ledger l ON l.message_id = d.message_id
         WHERE d.state = 'sent' AND l.created_at >= ? AND l.created_at <= ?`,
      )
      .all(dedupSinceMs, nowMs);
    for (const row of deliveryRows) {
      recordKey(row.business_key, row.created_at);
    }
  }

  return {
    dailyElasticSentCount: countRow?.n ?? 0,
    lastInterruptAt: typeof lastInterruptRow?.ts === "number" ? lastInterruptRow.ts : null,
    lastElasticSentAt: typeof lastElasticRow?.ts === "number" ? lastElasticRow.ts : null,
    recentDedupTimestamps,
  };
}

export function shouldTriggerDailyBrief(
  now: Date,
  briefHour: number,
  briefMinute: number,
  quietStart: string,
  quietEnd: string,
  lastBriefDay?: string,
  options?: { weekdaysOnly?: boolean; lastBriefFailedDay?: string },
): { due: boolean; reason?: string } {
  const today = localCalendarDay(now);
  if (lastBriefDay === today) return { due: false, reason: "already_sent_today" };
  if (options?.lastBriefFailedDay === today) return { due: false, reason: "failed_today_backoff" };
  if (options?.weekdaysOnly !== false) {
    const dow = now.getDay();
    if (dow === 0 || dow === 6) return { due: false, reason: "weekend_skipped" };
  }
  if (isQuietHours(now, quietStart, quietEnd)) return { due: false, reason: "quiet_hours" };
  const nowMins = now.getHours() * 60 + now.getMinutes();
  const targetMins = briefHour * 60 + briefMinute;
  if (nowMins < targetMins) return { due: false, reason: "before_brief_time" };
  return { due: true };
}

export async function runProactivePulse(options?: PulseOptions): Promise<PulseSummary> {
  const now = options?.now ?? new Date();
  const config = loadProactiveConfig(options?.stateDir, {
    controlPath: options?.controlPath,
    actor: options?.actor,
  });
  const heartbeatPath = resolvePulseHeartbeatPath(config.stateDir, options?.heartbeatPath);
  const store = new ProactiveStore(config.stateDir, { controlPath: config.controlPath });

  try {
    const recoveredRuns = store.recoverInterrupted();
    const initialReconcile = await reconcileProactiveOutbox(config, store);
    let outboxReconciled = initialReconcile.length;

    if (config.paused && !options?.force) {
      const summary: PulseSummary = {
        at: now.toISOString(),
        paused: true,
        recoveredRuns,
        outboxReconciled,
        watch: { pushed: false, count: 0, reason: "paused" },
        dailyBrief: { triggered: false, reason: "paused" },
        scheduler: {
          running: 0,
          dailyRuns: store.dailyRunCount(),
          pendingApprovals: store.listPendingApprovals().length,
        },
        heartbeatPath,
      };
      store.setSetting(PULSE_LAST_TICK_KEY, JSON.stringify(summary));
      if (!options?.dryRun) writePulseHeartbeat(heartbeatPath, summary);
      return summary;
    }

    const policy = loadProactivePolicy(config.stateDir, store);
    const initiativeLevel = options?.initiativeLevel ?? policy.initiativeLevel;
    const tierPolicy = initiativePolicyFor(initiativeLevel);
    const briefWeekdaysOnly = options?.briefWeekdaysOnly ?? policy.briefWeekdaysOnly;
    const skipEmptyBrief = options?.skipEmptyBrief ?? policy.skipEmptyBrief;
    const antiStacking = options?.antiStacking ?? policy.antiStacking;

    const hasControlAttention = Boolean(
      store.database
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='control_attention'")
        .get(),
    );
    const retiredExpiredCards =
      !options?.dryRun && hasControlAttention
        ? retireExpiredNoSideEffectCards(
            store.database,
            now.getTime(),
            policy.expiredCardGraceHours * 3600_000,
          )
        : 0;

    const pendingGateCount = store.listPendingApprovals().length;
    const ledgerState = aggregateOutboundLedgerState(store, now);
    const dayKey = localCalendarDay(now);
    const attentionCandidate: AttentionCandidate = {
      signalId: `pulse-watch:${dayKey}`,
      kind: "elastic_nudge",
      dedupKey: `pulse-watch:${now.getTime()}`,
    };

    const attentionGate = evaluatePulseAttentionGate(
      attentionCandidate,
      {
        now,
        pendingGateCount,
        dailyElasticSentCount: ledgerState.dailyElasticSentCount,
        lastInterruptAt: ledgerState.lastInterruptAt,
        lastElasticSentAt: ledgerState.lastElasticSentAt,
        recentDedupTimestamps: ledgerState.recentDedupTimestamps,
      },
      {
        quietStart: config.quietStart,
        quietEnd: config.quietEnd,
        timezoneOffsetMinutes: -now.getTimezoneOffset(),
        maxDailyElasticPushes: tierPolicy.maxDailyElasticPushes,
        minInterruptIntervalMs: tierPolicy.minInterruptIntervalMs,
      },
    );

    const watchRes =
      !options?.dryRun && !options?.force && attentionGate.decision !== "allow"
        ? { pushed: false, count: 0, reason: attentionGate.reason }
        : await runWatch({
            dryRun: options?.dryRun,
            stateDir: config.stateDir,
            controlPath: config.controlPath,
            store,
            now,
            initiativeLevel,
            skipInvestScan: options?.skipInvestScan,
            collectFn: options?.collectFn,
            sendCard: options?.sendCard,
          });

    const frozenEvidence: EvidenceEnvelope[] = [];
    if (watchRes.pushed && watchRes.signals?.items.length) {
      for (const item of watchRes.signals.items.filter(s => s.urgent).slice(0, 4)) {
        frozenEvidence.push(
          freezePulseSignalEvidence({
            id: item.id,
            title: item.title,
            summary: item.summary,
            source: item.source,
            chatId: item.message?.chatId,
            messageIds: [item.id],
            quotes: item.message?.text ? [item.message.text] : undefined,
            sourceLinks: item.url ? [item.url] : undefined,
            capturedAt: item.occurredAt ?? now.toISOString(),
          }),
        );
      }
    }

    const personalAgent = runPersonalAgentTick(store, config, {
      now,
      dryRun: options?.dryRun,
      enableGoalFollowUps: tierPolicy.allowGoalFollowUps,
      enableCheckins: tierPolicy.allowCheckins,
      antiStacking,
    });

    const runnableTasks = store
      .listTasks()
      .filter(t => t.status === "ready" || t.status === "retry_wait");
    const allowLegacy = config.stateDir === defaultProactiveStateDir();
    const notifyState = loadPulseNotifyState(store, allowLegacy);
    const briefCheck = options?.skipDailyBrief
      ? { due: false as const, reason: "skipped" }
      : shouldTriggerDailyBrief(
          now,
          config.briefHour,
          config.briefMinute,
          config.quietStart,
          config.quietEnd,
          notifyState.lastBriefDay,
          {
            weekdaysOnly: briefWeekdaysOnly,
            lastBriefFailedDay: notifyState.lastBriefFailedDay,
          },
        );

    const distillRes = distillDecisionFriction(store.database, {
      owner: config.actor,
      now: now.getTime(),
      dryRun: options?.dryRun,
    });

    // D8(A): Zero-LLM short-circuit when 0 new signals, daily brief is not due, and 0 runnable tasks.
    if (
      !watchRes.pushed &&
      (watchRes.signals?.items.length ?? 0) === 0 &&
      !briefCheck.due &&
      runnableTasks.length === 0
    ) {
      if (!options?.dryRun) {
        const postOutcomes = new OutcomeReturnPath(store).reconcile(now.getTime());
        personalAgent.outcomesDelivered += postOutcomes.length;
      }
      const summary: PulseSummary = {
        at: now.toISOString(),
        paused: false,
        initiativeLevel,
        retiredExpiredCards,
        recoveredRuns,
        outboxReconciled,
        watch: {
          pushed: false,
          count: 0,
          reason: watchRes.reason ?? "zero_signal_short_circuit",
        },
        dailyBrief: { triggered: false, reason: briefCheck.reason },
        scheduler: {
          running: 0,
          dailyRuns: store.dailyRunCount(),
          pendingApprovals: store.listPendingApprovals().length,
        },
        personalAgent,
        zeroTokenShortCircuit: true,
        distilledProposalId: distillRes.nominated?.proposalId ?? null,
        attentionGate,
        heartbeatPath,
      };
      store.setSetting(PULSE_LAST_TICK_KEY, JSON.stringify(summary));
      if (!options?.dryRun) writePulseHeartbeat(heartbeatPath, summary);
      return summary;
    }

    let dailyBrief: PulseSummary["dailyBrief"] = { triggered: false, reason: "skipped" };
    if (!options?.skipDailyBrief) {
      const check = briefCheck;
      if (check.due) {
        let briefOut: { messageId?: string; brief: StructuredBrief; skipped?: boolean; reason?: string };
        try {
          briefOut = await runDailyBrief({
            dryRun: options?.dryRun,
            stateDir: config.stateDir,
            controlPath: config.controlPath,
            store,
            now,
            initiativeLevel,
            skipEmptyBrief,
            collectFn: options?.collectFn,
            synthesizeFn: options?.synthesizeFn,
            sendCard: options?.sendCard,
          });
          dailyBrief = briefOut.skipped
            ? {
                triggered: false,
                items: 0,
                reason: briefOut.reason ?? "empty_signals",
              }
            : {
                triggered: !options?.dryRun,
                messageId: briefOut.messageId,
                items: briefOut.brief.items.length,
                reason: options?.dryRun ? "dry_run" : undefined,
              };
        } catch (err) {
          if (!options?.dryRun) {
            const latestState = loadPulseNotifyState(store, allowLegacy);
            latestState.lastBriefFailedDay = dayKey;
            savePulseNotifyState(store, latestState, now.getTime());
          }
          dailyBrief = {
            triggered: false,
            reason: `error:${err instanceof Error ? err.message : String(err)}`,
          };
        }
      } else {
        dailyBrief = { triggered: false, reason: check.reason };
      }
    }

    const scheduler = new ProactiveScheduler(
      store,
      config,
      (task, run, signal) =>
        executeProactiveTask(task, run, config, store, signal, options?.invokeModel, options?.codeDeps),
    );
    await scheduler.tick({ allowWhenStopped: true, waitForCompletion: true });

    const finalReconcile = await reconcileProactiveOutbox(config, store);
    outboxReconciled += finalReconcile.length;

    if (!options?.dryRun) {
      const postOutcomes = new OutcomeReturnPath(store).reconcile(now.getTime());
      personalAgent.outcomesDelivered += postOutcomes.length;
    }

    const schedStatus = scheduler.status();
    const summary: PulseSummary = {
      at: now.toISOString(),
      paused: false,
      initiativeLevel,
      retiredExpiredCards,
      recoveredRuns,
      outboxReconciled,
      watch: {
        pushed: watchRes.pushed,
        count: watchRes.count,
        reason: watchRes.reason,
        messageId: watchRes.messageId,
      },
      dailyBrief,
      scheduler: {
        running: schedStatus.running.length,
        dailyRuns: schedStatus.dailyRunCount,
        pendingApprovals: store.listPendingApprovals().length,
      },
      personalAgent,
      zeroTokenShortCircuit: false,
      distilledProposalId: distillRes.nominated?.proposalId ?? null,
      attentionGate,
      ...(frozenEvidence.length > 0 ? { evidenceEnvelopes: frozenEvidence } : {}),
      heartbeatPath,
    };

    store.setSetting(PULSE_LAST_TICK_KEY, JSON.stringify(summary));
    if (!options?.dryRun) {
      writePulseHeartbeat(heartbeatPath, summary);
    }
    return summary;
  } finally {
    store.close();
  }
}

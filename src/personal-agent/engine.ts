import { randomUUID } from "node:crypto";
import type { ProactiveStore } from "../proactive/store";
import type { ProactiveConfig } from "../proactive/types";
import {
  defaultLocalTimeZone,
  goalClaimKey,
  isQuietHoursInZone,
  localDay,
  ProactiveClaimStore,
  reminderClaimKey,
  validTimeZone,
} from "./claims";
import { findStaleGoal, GOAL_FOLLOWUP_POLICY, parseGoalsDocument } from "./goals";
import { PersonalMemoryStore } from "./memory";
import { OutcomeReturnPath } from "./return-path";
import { PersonalTopicService } from "./topics";
import {
  dueOccurrence,
  parseUpcomingDocument,
  REMINDER_BATCH_LIMIT,
  serializeUpcomingDocument,
  type UpcomingItem,
} from "./upcoming";

export const CHECKIN_MIN_GAP_MS = 18 * 60 * 60 * 1000;

export interface NeedsHumanSnapshot {
  readonly factFingerprint: string;
  readonly questionValid?: boolean;
  readonly updatedAtMs?: number;
}

export interface NeedsHumanResurfaceDecision {
  readonly resurface: boolean;
  readonly reason: "facts_changed" | "question_invalidated" | "unchanged_anti_nag";
}

/**
 * Anti-nag guard for pending `needs_human` items: only update/re-surface when
 * underlying facts changed or the original question became invalid—never solely
 * because time elapsed.
 */
export function shouldResurfaceNeedsHuman(
  previous: NeedsHumanSnapshot,
  current: NeedsHumanSnapshot,
): NeedsHumanResurfaceDecision {
  if (current.questionValid === false) {
    return { resurface: true, reason: "question_invalidated" };
  }
  if (current.factFingerprint !== previous.factFingerprint) {
    return { resurface: true, reason: "facts_changed" };
  }
  return { resurface: false, reason: "unchanged_anti_nag" };
}

function tableExists(db: ProactiveStore["database"], name: string): boolean {
  return Boolean(
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
  );
}

/**
 * Anti-Stacking guard: returns true if the latest proactive outreach (`checkin` / `goal_followup`)
 * is still unacknowledged and no user reply/inbound activity occurred after it.
 */
export function hasUnrepliedProactiveOutreach(
  db: ProactiveStore["database"],
  nowMs: number,
): boolean {
  const latest = db
    .query<{ id: string; acknowledged: number; created_at: string }, []>(
      "SELECT id, acknowledged, created_at FROM personal_coordinator_events WHERE kind IN ('checkin', 'goal_followup') ORDER BY created_at DESC LIMIT 1",
    )
    .get();
  if (!latest || latest.acknowledged === 1) return false;
  const sentMs = Date.parse(latest.created_at);
  if (!Number.isFinite(sentMs) || sentMs > nowMs) return false;

  if (tableExists(db, "conversation_turns")) {
    const reply = db
      .query<{ created_at: number }, [number, number]>(
        "SELECT created_at FROM conversation_turns WHERE created_at > ? AND created_at <= ? LIMIT 1",
      )
      .get(sentMs, nowMs);
    if (reply) return false;
  }
  if (tableExists(db, "channel_inbound")) {
    const inbound = db
      .query<{ received_at: number }, [number, number]>(
        "SELECT received_at FROM channel_inbound WHERE received_at > ? AND received_at <= ? LIMIT 1",
      )
      .get(sentMs, nowMs);
    if (inbound) return false;
  }
  return true;
}

function hasOpenNeedsHumanAttention(db: ProactiveStore["database"]): boolean {
  if (!tableExists(db, "control_attention")) return false;
  return Boolean(
    db
      .query(
        "SELECT 1 FROM control_attention WHERE state='open' AND decision_mode='human_only' LIMIT 1",
      )
      .get(),
  );
}

function lastGoalFollowUpFact(
  db: ProactiveStore["database"],
  goalId: string,
): { lastUpdatedAt?: string; acknowledged: boolean } | undefined {
  const rows = db
    .query<{ metadata: string; acknowledged: number }, []>(
      "SELECT metadata, acknowledged FROM personal_coordinator_events WHERE kind='goal_followup' ORDER BY created_at DESC LIMIT 20",
    )
    .all();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.metadata) as Record<string, unknown>;
      if (parsed?.goalId === goalId) {
        return {
          lastUpdatedAt: typeof parsed.lastUpdatedAt === "string" ? parsed.lastUpdatedAt : undefined,
          acknowledged: row.acknowledged === 1,
        };
      }
    } catch {
      // Ignore malformed metadata
    }
  }
  return undefined;
}

export interface PersonalAgentTickOptions {
  now?: Date;
  timeZone?: string;
  enableCheckins?: boolean;
  enableGoalFollowUps?: boolean;
  antiStacking?: boolean;
  dryRun?: boolean;
}

export interface PersonalAgentTickSummary {
  outcomesDelivered: number;
  upcomingTriggered: number;
  upcomingTasksSpawned: number;
  goalFollowUpTriggered: string | null;
  checkinTriggered: boolean;
  skippedReason?: string;
}

/**
 * Runs one bounded, idempotent Personal-Agent cycle inside Overload's authoritative Control DB:
 * 1. Seeds core personal memory documents (`profile/owner`, `soul`, `memory`, `goals`, `upcoming`)
 *    and prunes expired proactive claims (>8d).
 * 2. Reconciles settled topic worker outcomes through the Return Path (`outcome/<taskId>/<runId>`).
 * 3. Evaluates due `UPCOMING` reminders & recurring autonomous tasks (DST-safe, 36h window, max 5/tick):
 *    - `mode: "task"` spawns an idempotent Topic worker (`startTopic`) so the agent proactively does the work;
 *    - `mode: "reminder"` records a Coordinator reminder event;
 *    - `schedule.kind === "once"` is automatically marked `done` via CAS readback.
 * 4. If no reminder fired and there are no pending approvals or quiet hours, evaluates:
 *    - Stale `GOALS` follow-up (7d untouched, 3d global gap, 7d per-goal gap), taking the day's check-in slot;
 *    - Or a daily `checkin` (max 1/day, >=18h gap) if enabled.
 */
export function runPersonalAgentTick(
  store: ProactiveStore,
  config: ProactiveConfig,
  options?: PersonalAgentTickOptions,
): PersonalAgentTickSummary {
  const nowDate = options?.now ?? new Date();
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const timeZone = validTimeZone(options?.timeZone) ? options!.timeZone : defaultLocalTimeZone();

  const memory = new PersonalMemoryStore(store.database);
  const claims = new ProactiveClaimStore(store.database);
  const topics = new PersonalTopicService(store);
  const returnPath = new OutcomeReturnPath(store);

  const core = memory.ensureCoreDocuments(store.getContext());
  claims.prune(nowMs);

  // Step 1: Outcome Return Path (always runs even during quiet hours so finished work settles cleanly).
  const delivered = options?.dryRun ? [] : returnPath.reconcile(nowMs);

  const summary: PersonalAgentTickSummary = {
    outcomesDelivered: delivered.length,
    upcomingTriggered: 0,
    upcomingTasksSpawned: 0,
    goalFollowUpTriggered: null,
    checkinTriggered: false,
  };

  if (options?.dryRun) {
    summary.skippedReason = "dry_run";
    return summary;
  }

  // Non-interruption guard: never fire reminders/follow-ups/check-ins while an approval awaits human decision.
  const pendingApprovals = store.listPendingApprovals();
  if (pendingApprovals.length > 0) {
    summary.skippedReason = "pending_approvals";
    return summary;
  }

  // Step 2: Due Upcoming reminders & recurring autonomous tasks (top priority).
  let upcomingItems: UpcomingItem[] = [];
  try {
    upcomingItems = parseUpcomingDocument(core.upcoming.text);
  } catch {
    // Never overwrite malformed UPCOMING document; skip safely.
    upcomingItems = [];
  }

  const recentReminderClaims = claims.recent("reminder", nowMs - 2 * 86_400_000, nowMs);
  const lastDeliveredByItem = new Map<string, number>();
  for (const row of recentReminderClaims) {
    const atIdx = row.claim_key.lastIndexOf("@");
    if (atIdx <= 0) continue;
    const itemId = row.claim_key.slice(0, atIdx);
    const ts = Number(row.claim_key.slice(atIdx + 1));
    if (Number.isFinite(ts)) {
      lastDeliveredByItem.set(itemId, Math.max(lastDeliveredByItem.get(itemId) ?? 0, ts));
    }
  }

  const dueItems = upcomingItems
    .flatMap(item => {
      const dueAt = dueOccurrence(item, lastDeliveredByItem.get(item.id) ?? 0, nowMs);
      return dueAt === undefined ? [] : [{ item, dueAt }];
    })
    .slice(0, REMINDER_BATCH_LIMIT);

  const completedOnceIds = new Set<string>();
  for (const { item, dueAt } of dueItems) {
    const claimKey = reminderClaimKey(item.id, dueAt);
    const claimId = `rem-${randomUUID()}`;
    if (!claims.tryClaim("reminder", claimKey, claimId, "pulse", nowMs)) continue;

    summary.upcomingTriggered += 1;
    if (item.mode === "task") {
      const invocationId = `upcoming:${item.id}:${dueAt}`;
      const started = topics.startTopic({
        ...(item.topic_id ? { topicId: item.topic_id } : { title: item.title.slice(0, 80) }),
        task: item.instruction || item.title,
        invocationId,
        priority: 2,
      });
      if (started.status === "started" && !started.duplicate) {
        summary.upcomingTasksSpawned += 1;
      }
      returnPath.recordCoordinatorEvent({
        kind: "upcoming_task",
        topicId: started.status === "started" ? started.topicId : item.topic_id,
        taskId: started.status === "started" ? started.taskId : undefined,
        title: `[定时自主任务] ${item.title}`,
        body: item.instruction || item.title,
        metadata: { upcomingId: item.id, dueAt, status: started.status },
        nowIso,
      });
    } else {
      returnPath.recordCoordinatorEvent({
        kind: "upcoming_reminder",
        topicId: item.topic_id,
        title: `[定时提醒] ${item.title}`,
        body: item.instruction || item.title,
        metadata: { upcomingId: item.id, dueAt, schedule: item.schedule },
        nowIso,
      });
    }

    if (item.schedule.kind === "once") {
      completedOnceIds.add(item.id);
    }
  }

  if (completedOnceIds.size > 0) {
    const latestDoc = memory.get("upcoming", "default");
    if (latestDoc) {
      try {
        const latestItems = parseUpcomingDocument(latestDoc.text);
        const updatedItems = latestItems.map(item =>
          completedOnceIds.has(item.id)
            ? { ...item, status: "done" as const, updated_at: nowIso }
            : item,
        );
        memory.replace(
          "upcoming",
          "default",
          { text: serializeUpcomingDocument(updatedItems) },
          latestDoc.revision,
          { actor: "agent", nowIso },
        );
      } catch {
        // Never overwrite malformed document
      }
    }
  }

  // Due reminders take precedence over check-ins and goal follow-ups.
  if (summary.upcomingTriggered > 0) {
    return summary;
  }

  // Step 3: Quiet hours, Anti-Stacking, and needs_human anti-nag guards for proactive follow-ups & check-ins.
  if (isQuietHoursInZone(nowMs, config.quietStart, config.quietEnd, timeZone)) {
    summary.skippedReason = "quiet_hours";
    return summary;
  }

  if (options?.antiStacking !== false && hasUnrepliedProactiveOutreach(store.database, nowMs)) {
    summary.skippedReason = "anti_stacking_unreplied";
    return summary;
  }

  if (hasOpenNeedsHumanAttention(store.database)) {
    summary.skippedReason = "needs_human_pending";
    return summary;
  }

  const day = localDay(nowMs, timeZone);
  const recentCheckins = claims.recent("checkin", nowMs - 2 * 86_400_000, nowMs);
  const checkinBlocked = recentCheckins.some(
    row => row.claim_key === day || row.created_at > nowMs - CHECKIN_MIN_GAP_MS,
  );
  if (checkinBlocked) {
    summary.skippedReason = "checkin_cooldown";
    return summary;
  }

  // Step 4: Stale Goal follow-up (replaces that day's check-in).
  const allowGoalFollowUps = options?.enableGoalFollowUps ?? true;
  if (allowGoalFollowUps) {
    const recentGoals = claims.recent("goal", nowMs - GOAL_FOLLOWUP_POLICY.perGoalGapMs, nowMs);
    const globalGoalCooldown = recentGoals.some(
      row => row.created_at > nowMs - GOAL_FOLLOWUP_POLICY.globalGapMs,
    );
    if (!globalGoalCooldown) {
      try {
        const goals = parseGoalsDocument(core.goals.text);
        const recentlyFollowedIds = new Set(recentGoals.map(r => r.claim_key.split("@")[0]!));
        const stale = findStaleGoal(goals, nowMs, recentlyFollowedIds);
        if (stale) {
          const prevFollowUp = lastGoalFollowUpFact(store.database, stale.id);
          const resurfaceCheck =
            prevFollowUp && !prevFollowUp.acknowledged && prevFollowUp.lastUpdatedAt
              ? shouldResurfaceNeedsHuman(
                  { factFingerprint: `goal:${stale.id}:${prevFollowUp.lastUpdatedAt}` },
                  { factFingerprint: `goal:${stale.id}:${stale.updated_at}`, updatedAtMs: nowMs },
                )
              : { resurface: true as const, reason: "facts_changed" as const };
          if (!resurfaceCheck.resurface) {
            summary.skippedReason = "needs_human_anti_nag";
            return summary;
          }
          const claimId = `goal-${randomUUID()}`;
          const gKey = goalClaimKey(stale.id, day);
          const gotDay = claims.tryClaim("checkin", day, claimId, "pulse", nowMs);
          const gotGoal = gotDay && claims.tryClaim("goal", gKey, claimId, "pulse", nowMs);
          if (gotDay && gotGoal) {
            summary.goalFollowUpTriggered = stale.id;
            const completedSteps = stale.steps.filter(s => s.done).length;
            returnPath.recordCoordinatorEvent({
              kind: "goal_followup",
              topicId: stale.topic_id,
              title: `[目标跟进] ${stale.title}`,
              body: `目标「${stale.title}」已超过 7 天未更新（进度 ${completedSteps}/${stale.steps.length}）。需要我帮你推进下一步，还是调整计划？`,
              metadata: { goalId: stale.id, lastUpdatedAt: stale.updated_at },
              nowIso,
            });
            return summary;
          } else {
            claims.release(claimId);
          }
        }
      } catch {
        // Malformed GOALS.md is never overwritten
      }
    }
  }

  // Step 5: Opt-in daily Check-in.
  if (options?.enableCheckins === true) {
    const claimId = `chk-${randomUUID()}`;
    if (claims.tryClaim("checkin", day, claimId, "pulse", nowMs)) {
      summary.checkinTriggered = true;
      returnPath.recordCoordinatorEvent({
        kind: "checkin",
        title: "[每日主动同步]",
        body: "今天有什么我可以提前帮你调研、跟进或整理的事情吗？",
        metadata: { day, timeZone },
        nowIso,
      });
    }
  }

  return summary;
}

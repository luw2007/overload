import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CollectedSignals, SignalItem } from "./collect";
import type { ProactiveStore } from "./store";
import { isRecord } from "./types";

export type InitiativeLevel = "quiet" | "normal" | "active";

export interface ProactivePolicyConfig {
  initiativeLevel: InitiativeLevel;
  briefWeekdaysOnly: boolean;
  skipEmptyBrief: boolean;
  antiStacking: boolean;
  expiredCardGraceHours: number;
}

export const DEFAULT_PROACTIVE_POLICY: Readonly<ProactivePolicyConfig> = Object.freeze({
  initiativeLevel: "normal",
  briefWeekdaysOnly: true,
  skipEmptyBrief: true,
  antiStacking: true,
  expiredCardGraceHours: 24,
});

export interface InitiativeTierPolicy {
  readonly level: InitiativeLevel;
  readonly maxDailyElasticPushes: number;
  readonly minInterruptIntervalMs: number;
  readonly allowGoalFollowUps: boolean;
  readonly allowCheckins: boolean;
  readonly suppressAmbientWatch: boolean;
}

const MINUTE_MS = 60_000;

export function parseInitiativeLevel(value: unknown, fallback: InitiativeLevel = "normal"): InitiativeLevel {
  return value === "quiet" || value === "normal" || value === "active" ? value : fallback;
}

export function initiativePolicyFor(level: InitiativeLevel): InitiativeTierPolicy {
  switch (level) {
    case "quiet":
      return {
        level: "quiet",
        maxDailyElasticPushes: 1,
        minInterruptIntervalMs: 180 * MINUTE_MS,
        allowGoalFollowUps: false,
        allowCheckins: false,
        suppressAmbientWatch: true,
      };
    case "active":
      return {
        level: "active",
        maxDailyElasticPushes: 10,
        minInterruptIntervalMs: 20 * MINUTE_MS,
        allowGoalFollowUps: true,
        allowCheckins: true,
        suppressAmbientWatch: false,
      };
    case "normal":
    default:
      return {
        level: "normal",
        maxDailyElasticPushes: 5,
        minInterruptIntervalMs: 45 * MINUTE_MS,
        allowGoalFollowUps: true,
        allowCheckins: false,
        suppressAmbientWatch: false,
      };
  }
}

function mergePolicyRecord(base: ProactivePolicyConfig, raw: Record<string, unknown>): ProactivePolicyConfig {
  const nested = isRecord(raw.proactive) ? raw.proactive : undefined;
  const pick = (key: string): unknown => (nested && key in nested ? nested[key] : raw[key]);
  const graceRaw = pick("expiredCardGraceHours");
  return {
    initiativeLevel: parseInitiativeLevel(pick("initiativeLevel"), base.initiativeLevel),
    briefWeekdaysOnly:
      typeof pick("briefWeekdaysOnly") === "boolean" ? (pick("briefWeekdaysOnly") as boolean) : base.briefWeekdaysOnly,
    skipEmptyBrief:
      typeof pick("skipEmptyBrief") === "boolean" ? (pick("skipEmptyBrief") as boolean) : base.skipEmptyBrief,
    antiStacking:
      typeof pick("antiStacking") === "boolean" ? (pick("antiStacking") as boolean) : base.antiStacking,
    expiredCardGraceHours:
      typeof graceRaw === "number" && Number.isFinite(graceRaw) && graceRaw >= 0
        ? Math.min(168, graceRaw)
        : base.expiredCardGraceHours,
  };
}

export const PROACTIVE_POLICY_SETTING_KEY = "proactive:policy";

export function loadProactivePolicy(stateDir: string, store?: ProactiveStore): ProactivePolicyConfig {
  let policy: ProactivePolicyConfig = { ...DEFAULT_PROACTIVE_POLICY };
  const configPath = join(stateDir, "config.json");
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
      if (isRecord(parsed)) {
        policy = mergePolicyRecord(policy, parsed);
      }
    } catch {
      // Fall back to defaults on unreadable config
    }
  }
  if (store) {
    const rawSetting = store.getSetting(PROACTIVE_POLICY_SETTING_KEY);
    if (typeof rawSetting === "string") {
      try {
        const parsed = JSON.parse(rawSetting) as unknown;
        if (isRecord(parsed)) policy = mergePolicyRecord(policy, parsed);
      } catch {
        // Ignore malformed setting
      }
    } else if (isRecord(rawSetting)) {
      policy = mergePolicyRecord(policy, rawSetting);
    }
  }
  return policy;
}

const DECLINED_RSVP_RE = /\bRSVP:\s*(declined|no|removed)\b/i;
const PLACEHOLDER_EVENT_RE =
  /\b(hold|placeholder|focus\s*time|busy|ooo|out\s*of\s*office|pto|lunch|do\s*not\s*schedule)\b|占位|午休|请假|休假|勿扰|专注时间/i;
const PASSIVE_MEETING_RE =
  /\b(optional|fyi|all[- ]?hands|town\s*hall|standup|weekly\s*sync|sharing)\b|旁听|可选|例会|周会|同步会|分享会/i;

/**
 * Returns true when a calendar signal is declined, a placeholder/focus block,
 * or a passive/optional meeting with no explicit action gap.
 */
export function isPassiveCalendarSignal(item: SignalItem, level: InitiativeLevel = "normal"): boolean {
  if (item.source !== "calendar") return false;
  if (DECLINED_RSVP_RE.test(item.summary)) return true;
  if (item.urgent) return false;
  if (level === "quiet") return true;
  if (PLACEHOLDER_EVENT_RE.test(item.title)) return true;
  if (PASSIVE_MEETING_RE.test(`${item.title} ${item.summary}`)) return true;
  return false;
}

/**
 * Filters passive calendar events (all tiers) and non-urgent ambient external signals
 * (in `quiet` tier), updating per-source counts and filteredOut stats.
 */
export function filterSignalsForInitiative(
  signals: CollectedSignals,
  level: InitiativeLevel = "normal",
): { signals: CollectedSignals; filteredCalendar: number; filteredAmbient: number } {
  const tier = initiativePolicyFor(level);
  const droppedBySource = new Map<string, number>();
  let filteredCalendar = 0;
  let filteredAmbient = 0;

  const kept: SignalItem[] = [];
  for (const item of signals.items) {
    if (isPassiveCalendarSignal(item, level)) {
      filteredCalendar += 1;
      droppedBySource.set(item.source, (droppedBySource.get(item.source) ?? 0) + 1);
      continue;
    }
    if (tier.suppressAmbientWatch && !item.urgent && item.source !== "overload") {
      filteredAmbient += 1;
      droppedBySource.set(item.source, (droppedBySource.get(item.source) ?? 0) + 1);
      continue;
    }
    kept.push(item);
  }

  if (filteredCalendar === 0 && filteredAmbient === 0) {
    return { signals, filteredCalendar: 0, filteredAmbient: 0 };
  }

  return {
    signals: {
      ...signals,
      items: kept,
      sources: signals.sources.map(src => {
        const extra = droppedBySource.get(src.source) ?? 0;
        if (!extra) return src;
        return {
          ...src,
          count: kept.filter(item => item.source === src.source).length,
          filteredOut: (src.filteredOut ?? 0) + extra,
        };
      }),
    },
    filteredCalendar,
    filteredAmbient,
  };
}

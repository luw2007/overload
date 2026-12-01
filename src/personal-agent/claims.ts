import type { Database, SQLQueryBindings } from "bun:sqlite";
import { ensurePersonalAgentSchema } from "./schema";

export type ClaimKind = "checkin" | "reminder" | "goal" | "topic_outcome";

/** Keep claims long enough to outlast every dedup window (36h reminder, 7d per-goal). */
export const CLAIM_RETENTION_MS = 8 * 86_400_000;

export const CLAIM_KEY_PATTERN = /^[\w.:/@+-]{1,160}$/;

export interface ClaimRow {
  kind: ClaimKind;
  claim_key: string;
  claim_id: string;
  claimed_by: string;
  created_at: number;
}

export function reminderClaimKey(itemId: string, occurrenceAt: number): string {
  return `${itemId}@${occurrenceAt}`;
}

export function goalClaimKey(goalId: string, day: string): string {
  return `${goalId}@${day}`;
}

export function validTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 80) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

export function defaultLocalTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return validTimeZone(tz) ? tz : "Asia/Shanghai";
  } catch {
    return "Asia/Shanghai";
  }
}

/** Local calendar date YYYY-MM-DD in the given IANA timezone. */
export function localDay(now: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(now));
  const part = (type: string) => parts.find(entry => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Local hour (0-23) in the given IANA timezone. */
export function localHour(now: number, timeZone?: string): number {
  if (!timeZone) return new Date(now).getHours();
  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hourCycle: "h23",
  })
    .formatToParts(new Date(now))
    .find(entry => entry.type === "hour")?.value;
  return Number(hour) % 24;
}

/** Local minute-of-day (0-1439) in the given IANA timezone. */
export function localMinutesOfDay(now: number, timeZone?: string): number {
  if (!timeZone) {
    const d = new Date(now);
    return d.getHours() * 60 + d.getMinutes();
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const hour = Number(parts.find(p => p.type === "hour")?.value ?? 0) % 24;
  const minute = Number(parts.find(p => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

/** Timezone-aware quiet hours check (handles overnight windows like 22:30 -> 08:30). */
export function isQuietHoursInZone(
  nowMs: number,
  quietStart: string,
  quietEnd: string,
  timeZone?: string,
): boolean {
  const parseHhmm = (value: string): number => {
    const [h, m] = value.split(":").map(Number);
    return (Number.isFinite(h) ? h! : 0) * 60 + (Number.isFinite(m) ? m! : 0);
  };
  const current = localMinutesOfDay(nowMs, timeZone);
  const start = parseHhmm(quietStart);
  const end = parseHhmm(quietEnd);
  if (start === end) return false;
  return start < end ? current >= start && current < end : current >= start || current < end;
}

/**
 * Exactly-once proactive initiation claims backed by SQLite PRIMARY KEY(kind, claim_key),
 * adapted from `chyroc/open-muse`'s `ProactiveClaims`.
 */
export class ProactiveClaimStore {
  constructor(private readonly db: Database) {
    ensurePersonalAgentSchema(db);
  }

  /** Atomically claims `(kind, claimKey)` before dispatching. Returns `true` only for the winner. */
  tryClaim(
    kind: ClaimKind,
    claimKey: string,
    claimId: string,
    claimedBy: string,
    now = Date.now(),
  ): boolean {
    if (!CLAIM_KEY_PATTERN.test(claimKey)) {
      throw new Error(`Invalid claim key: ${claimKey}`);
    }
    const res = this.db
      .query(
        "INSERT OR IGNORE INTO personal_proactive_claims(kind,claim_key,claim_id,claimed_by,created_at) VALUES(?,?,?,?,?)",
      )
      .run(kind, claimKey, claimId, claimedBy, now);
    return res.changes === 1;
  }

  /** Releases a claim if a multi-claim batch could not acquire all required keys. */
  release(claimId: string): number {
    return this.db.query("DELETE FROM personal_proactive_claims WHERE claim_id=?").run(claimId).changes;
  }

  recent(kind: ClaimKind, sinceMs: number, now = Date.now()): ClaimRow[] {
    return this.db
      .query<ClaimRow, SQLQueryBindings[]>(
        "SELECT kind,claim_key,claim_id,claimed_by,created_at FROM personal_proactive_claims WHERE kind=? AND created_at>=? AND created_at<=? ORDER BY created_at DESC",
      )
      .all(kind, sinceMs, now);
  }

  prune(now = Date.now()): number {
    return this.db
      .query("DELETE FROM personal_proactive_claims WHERE created_at<?")
      .run(now - CLAIM_RETENTION_MS).changes;
  }
}

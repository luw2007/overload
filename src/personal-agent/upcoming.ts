import { validTimeZone } from "./claims";

export type UpcomingSchedule =
  | { kind: "once"; at: string }
  | { kind: "daily"; time: string }
  | { kind: "weekly"; days: number[]; time: string }
  | { kind: "monthly"; day: number; time: string }
  | { kind: "yearly"; month: number; day: number; time: string };

export type UpcomingStatus = "active" | "paused" | "done";
export type UpcomingMode = "reminder" | "task";

export interface UpcomingItem {
  id: string;
  title: string;
  instruction: string;
  schedule: UpcomingSchedule;
  time_zone: string;
  status: UpcomingStatus;
  /** `reminder` surfaces to Coordinator/Attention; `task` spawns a proactive topic worker when due. */
  mode?: UpcomingMode;
  topic_id?: string;
  created_at: string;
  updated_at: string;
}

const DAY_MS = 86_400_000;
/** Missed occurrences are not replayed as a burst; only the latest within 36 hours is due. */
export const DELIVERY_WINDOW_MS = 36 * 60 * 60 * 1000;
export const REMINDER_BATCH_LIMIT = 5;

const ISO_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/;
const ID_RE = /^[\w-]{1,80}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export const EMPTY_UPCOMING_DOC = JSON.stringify({ version: 1, items: [] }, null, 2);

export function parseIsoTime(value: string): number {
  const match = ISO_PATTERN.exec(value);
  if (!match) return NaN;
  const [, minute, seconds = "00", fraction = "", zone] = match;
  const offset = zone === "Z" ? "Z" : `${zone.slice(0, 3)}:${zone.slice(-2)}`;
  return Date.parse(`${minute}:${seconds}.${fraction.padEnd(3, "0").slice(0, 3)}${offset}`);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function parseSchedule(raw: unknown): UpcomingSchedule {
  if (!isObj(raw) || typeof raw.kind !== "string") throw new Error("Invalid schedule");
  if (raw.kind === "once") {
    if (typeof raw.at !== "string" || !Number.isFinite(parseIsoTime(raw.at))) {
      throw new Error("Invalid once schedule timestamp");
    }
    return { kind: "once", at: raw.at };
  }
  if (typeof raw.time !== "string" || !TIME_RE.test(raw.time)) {
    throw new Error("Invalid schedule time (expected HH:MM)");
  }
  if (raw.kind === "daily") return { kind: "daily", time: raw.time };
  if (raw.kind === "weekly") {
    if (
      !Array.isArray(raw.days)
      || raw.days.length < 1
      || raw.days.length > 7
      || !raw.days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)
      || new Set(raw.days).size !== raw.days.length
    ) {
      throw new Error("Invalid weekly schedule days");
    }
    return { kind: "weekly", days: raw.days as number[], time: raw.time };
  }
  if (raw.kind === "monthly") {
    if (!Number.isInteger(raw.day) || (raw.day as number) < 1 || (raw.day as number) > 31) {
      throw new Error("Invalid monthly schedule day");
    }
    return { kind: "monthly", day: raw.day as number, time: raw.time };
  }
  if (raw.kind === "yearly") {
    if (
      !Number.isInteger(raw.month)
      || (raw.month as number) < 1
      || (raw.month as number) > 12
      || !Number.isInteger(raw.day)
      || (raw.day as number) < 1
      || (raw.day as number) > 31
    ) {
      throw new Error("Invalid yearly schedule month/day");
    }
    return { kind: "yearly", month: raw.month as number, day: raw.day as number, time: raw.time };
  }
  throw new Error(`Unsupported schedule kind: ${raw.kind}`);
}

export function parseUpcomingDocument(content: string): UpcomingItem[] {
  if (!content.trim()) return [];
  if (content.length > 64_000) throw new Error("UPCOMING document exceeds 64000 characters");
  const parsed = JSON.parse(content) as unknown;
  if (!isObj(parsed) || parsed.version !== 1 || !Array.isArray(parsed.items)) {
    throw new Error("UPCOMING document must be { version: 1, items: [...] }");
  }
  if (parsed.items.length > 100) throw new Error("UPCOMING document exceeds 100 items");

  const ids = new Set<string>();
  const items: UpcomingItem[] = [];
  for (const raw of parsed.items) {
    if (!isObj(raw)) throw new Error("Upcoming entry must be an object");
    if (typeof raw.id !== "string" || !ID_RE.test(raw.id)) throw new Error("Invalid upcoming item id");
    if (ids.has(raw.id)) throw new Error(`Duplicate upcoming item id: ${raw.id}`);
    ids.add(raw.id);

    if (typeof raw.title !== "string" || !raw.title.trim() || raw.title.length > 160) {
      throw new Error(`Invalid upcoming title for ${raw.id}`);
    }
    if (typeof raw.instruction !== "string" || raw.instruction.length > 2_000) {
      throw new Error(`Invalid upcoming instruction for ${raw.id}`);
    }
    if (!validTimeZone(raw.time_zone)) {
      throw new Error(`Invalid IANA time_zone for ${raw.id}`);
    }
    if (raw.status !== "active" && raw.status !== "paused" && raw.status !== "done") {
      throw new Error(`Invalid upcoming status for ${raw.id}`);
    }
    if (typeof raw.created_at !== "string" || !Number.isFinite(parseIsoTime(raw.created_at))) {
      throw new Error(`Invalid created_at for ${raw.id}`);
    }
    if (typeof raw.updated_at !== "string" || !Number.isFinite(parseIsoTime(raw.updated_at))) {
      throw new Error(`Invalid updated_at for ${raw.id}`);
    }
    const mode = raw.mode === "task" || raw.mode === "reminder" ? raw.mode : undefined;
    items.push({
      id: raw.id,
      title: raw.title.trim(),
      instruction: raw.instruction,
      schedule: parseSchedule(raw.schedule),
      time_zone: raw.time_zone,
      status: raw.status,
      ...(mode ? { mode } : {}),
      ...(typeof raw.topic_id === "string" && raw.topic_id.trim() ? { topic_id: raw.topic_id.trim() } : {}),
      created_at: raw.created_at,
      updated_at: raw.updated_at,
    });
  }
  return items;
}

export function serializeUpcomingDocument(items: UpcomingItem[]): string {
  const content = JSON.stringify({ version: 1, items }, null, 2);
  parseUpcomingDocument(content);
  return content;
}

const formatCache = new Map<string, Intl.DateTimeFormat>();
function wallParts(at: number, zone: string) {
  let fmt = formatCache.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatCache.set(zone, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(at).map(part => [part.type, part.value]));
  return {
    year: +p.year,
    month: +p.month,
    day: +p.day,
    wall: Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute),
  };
}

/** DST-safe wall-clock instant lookup: picks earlier instant on repeated hour, skips nonexistent DST gap. */
function wallInstant(wall: number, zone: string): number | undefined {
  const offsets = new Set<number>();
  for (let step = -2; step <= 2; step++) {
    const sample = wall + (step * DAY_MS) / 2;
    offsets.add(wallParts(sample, zone).wall - sample);
  }
  const candidates = [...offsets]
    .map(offset => wall - offset)
    .filter(at => wallParts(at, zone).wall === wall);
  return candidates.length ? Math.min(...candidates) : undefined;
}

/** Computes occurrences in `(from, to]`, oldest first. */
export function occurrences(
  item: Pick<UpcomingItem, "schedule" | "time_zone">,
  from: number,
  to: number,
  limitDays = 400,
): number[] {
  const { schedule, time_zone: zone } = item;
  if (schedule.kind === "once") {
    const at = parseIsoTime(schedule.at);
    return at > from && at <= to ? [at] : [];
  }
  const [hour, minute] = schedule.time.split(":").map(Number);
  const start = wallParts(from, zone);
  const found: number[] = [];
  for (let offset = 0; offset < limitDays; offset++) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    const y = date.getUTCFullYear();
    const m = date.getUTCMonth();
    const d = date.getUTCDate();
    if (schedule.kind === "weekly" && !schedule.days.includes(date.getUTCDay())) continue;
    if (schedule.kind === "monthly") {
      const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      if (d !== Math.min(schedule.day, last)) continue;
    }
    if (schedule.kind === "yearly") {
      if (m !== schedule.month - 1) continue;
      const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      if (d !== Math.min(schedule.day, last)) continue;
    }
    const at = wallInstant(Date.UTC(y, m, d, hour!, minute!), zone);
    if (at === undefined || at <= from) continue;
    if (at > to) break;
    found.push(at);
  }
  return found;
}

/** Returns the latest due occurrence within the 36h delivery window, never replaying paused/missed bursts. */
export function dueOccurrence(item: UpcomingItem, since: number, now: number): number | undefined {
  if (item.status !== "active") return undefined;
  const from = Math.max(
    since,
    parseIsoTime(item.created_at),
    parseIsoTime(item.updated_at),
    now - DELIVERY_WINDOW_MS,
  );
  return occurrences(item, from, now, 4).at(-1);
}

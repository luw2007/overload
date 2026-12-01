import type { Database } from "bun:sqlite";
import { hostname, uptime } from "node:os";
import type { ResumeCapability } from "./resume";

export type SessionLivenessAxis = "alive" | "dead" | "reaped_or_rebooted" | "unknown";
export type TurnActivityAxis = "working" | "idle" | "hung" | "ended";
export type HumanBlockAxis = "none" | "awaiting_human" | "orphaned_ask";

export type SessionProjection = {
  liveness: SessionLivenessAxis;
  turn_activity: TurnActivityAxis;
  human_block: HumanBlockAxis;
};

export type Handoff = { path: string; status: "complete" | "partial" | "blocked" | "unknown"; uncertainties: number; next_owner?: string; task?: string };
export type SessionSummary = { stable_id: string; runtime: string | null; origin: string | null; created_at: number | null; state: string | null; queue: string | null; q5_reason: string | null; last_event_at: number | null; handoff: Handoff | null };
export type IncarnationRow = { writer_id: string; liveness_domain: string; pid: number | null; proc_boot_id: string | null; started_at: number | null; last_seen_at: number | null };
export type PendingRequestRow = { request_uid: string; kind: string; created_at: number; detail: Record<string, unknown> | null };
export type EventRow = { ingest_seq: number; at: number; emitter_id: string; writer_id: string; kind: string; detail: Record<string, unknown> | null };
export type SessionDetail = {
  session: {
    stable_id: string; origin: string | null; runtime: string | null; app: string | null; created_at: number | null;
    cwd: string | null; branch: string | null; state: string | null; queue: string | null; q5_reason: string | null;
    last_event_at: number | null; last_heartbeat_at: number | null; last_progress_at: number | null;
    binding: string | null; host_probe_error: string | null; handoff: Handoff | null;
  };
  latest_surface_session: SessionSummary | null;
  incarnations: IncarnationRow[];
  pending_requests: PendingRequestRow[];
  /** Newest first and heartbeat-free: the question is what the turn last did. */
  events: EventRow[];
  axes?: SessionProjection;
};
export type Q1Row = { request_uid: string; stable_id: string; host: string | null; kind: string; created_at: number; detail: Record<string, unknown> | null; binding: string | null; platform: string | null; host_probe_error: string | null; summary: string | null; options: string[] | null };
export type JumpTarget = { source: "host" | "attachment"; platform: string | null; binding: string | null; tty: string | null; host: string | null; host_probe_error: string | null };
export type ArchiveRow = { stable_id: string; origin: string; last_event_at: number; closed_out?: true };
export type HungRow = { stable_id: string; q5_reason: string; state: string; host: string | null; since: number | null; hung_ms: number; binding: string | null; detail: Record<string, unknown> | null; resume_capability?: ResumeCapability | null };
export type ZombieView = {
  groups: Array<{ q5_reason: string; rows: Array<{ stable_id: string; last_event_at: number; handoff: Handoff | null; resume_capability?: ResumeCapability | null }> }>;
  orphaned_requests: Array<{ request_uid: string; stable_id: string; resolved_at: number | null }>;
};
export type HealthView = {
  open_incidents: Array<{ source: string; opened_at: number; detail: Record<string, unknown> | null }>;
  coverage_gaps: number;
  telemetry_gaps: number;
};

type JsonRow = { detail: string | null };

// Health reflects currently active collection problems; stale gap history must age out.
const HEALTH_GAP_WINDOW_MS = 24 * 60 * 60 * 1000;

// Session views default to the last 30 days: old history stays in the journal but
// stops crowding the attention surfaces. OVERLOAD_SESSION_WINDOW_DAYS overrides;
// invalid or missing values fall back to 30.
const parsedWindowDays = Number.parseInt(process.env.OVERLOAD_SESSION_WINDOW_DAYS ?? "", 10);
export const SESSION_WINDOW_MS = (Number.isFinite(parsedWindowDays) && parsedWindowDays > 0 ? parsedWindowDays : 30) * 24 * 60 * 60 * 1000;
export function sessionCutoff(now: number = Date.now()): number {
  return now - SESSION_WINDOW_MS;
}

function parseDetail(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function withParsedDetail<T extends JsonRow>(row: T): Omit<T, "detail"> & { detail: Record<string, unknown> | null } {
  return { ...row, detail: parseDetail(row.detail) };
}

function hasCloseouts(db: Database): boolean {
  return Boolean(db.query("SELECT 1 present FROM sqlite_master WHERE type='table' AND name='closeouts'").get());
}

function detailSummary(detail: Record<string, unknown> | null): string | null {
  const value = detail?.summary;
  return typeof value === "string" && value ? value : null;
}

function detailOptions(detail: Record<string, unknown> | null): string[] | null {
  const value = detail?.options;
  if (!Array.isArray(value)) return null;
  const labels = value.filter((entry): entry is string => typeof entry === "string");
  return labels.length ? labels : null;
}

function detailHandoff(detail: Record<string, unknown> | null): Handoff | null {
  const value = detail?.handoff;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const handoff = value as Record<string, unknown>;
  if (typeof handoff.path !== "string" || typeof handoff.status !== "string" || typeof handoff.uncertainties !== "number") return null;
  if (!["complete", "partial", "blocked", "unknown"].includes(handoff.status)) return null;
  return {
    path: handoff.path,
    status: handoff.status as Handoff["status"],
    uncertainties: handoff.uncertainties,
    ...(typeof handoff.next_owner === "string" ? { next_owner: handoff.next_owner } : {}),
    ...(typeof handoff.task === "string" ? { task: handoff.task } : {}),
  };
}

function latestSettledHandoff(db: Database, stableId: string): Handoff | null {
  const row = db.query("SELECT detail FROM journal_all WHERE stable_id=? AND kind='settled' ORDER BY ingest_seq DESC LIMIT 1").get(stableId) as JsonRow | null;
  return row ? detailHandoff(parseDetail(row.detail)) : null;
}

function localPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function projectSessionAxes(
  db: Database,
  stableId: string,
  options?: { now?: number; pidAlive?: (pid: number) => boolean },
): SessionProjection {
  const now = options?.now ?? Date.now();
  const pidAlive = options?.pidAlive ?? localPidAlive;
  let current: { state: string | null; queue: string | null; q5_reason: string | null } | null = null;
  try {
    const curCols = new Set((db.query("PRAGMA table_info(current)").all() as Array<{ name: string }>).map((c) => c.name));
    if (curCols.has("state")) {
      const selectCols = [
        "state",
        curCols.has("queue") ? "queue" : "NULL AS queue",
        curCols.has("q5_reason") ? "q5_reason" : "NULL AS q5_reason",
      ].join(", ");
      current = db.query(`SELECT ${selectCols} FROM current WHERE stable_id=?`).get(stableId) as typeof current;
    }
  } catch {}

  let host: string | null = null;
  try {
    const sessCols = db.query("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    if (sessCols.some((c) => c.name === "host")) {
      host = (db.query("SELECT host FROM sessions WHERE stable_id=?").get(stableId) as { host: string | null } | null)?.host ?? null;
    }
  } catch {}

  let incarnations: Array<{ liveness_domain: string; pid: number | null; started_at: number | null }> = [];
  try {
    const incCols = new Set((db.query("PRAGMA table_info(session_incarnations)").all() as Array<{ name: string }>).map((c) => c.name));
    if (incCols.has("pid")) {
      const domainExpr = incCols.has("liveness_domain") ? "liveness_domain" : "'process' AS liveness_domain";
      const startedExpr = incCols.has("started_at") ? "started_at" : "NULL AS started_at";
      const orderExpr = incCols.has("started_at") ? " ORDER BY started_at DESC" : "";
      incarnations = db
        .query(`SELECT ${domainExpr}, pid, ${startedExpr} FROM session_incarnations WHERE stable_id=?${orderExpr}`)
        .all(stableId) as typeof incarnations;
    }
  } catch {}

  let liveness: SessionLivenessAxis = "unknown";
  if (current?.state === "ended" || current?.q5_reason === "dead_incarnation" || current?.q5_reason === "session_vanished") {
    liveness = "dead";
  } else {
    const procRows = incarnations.filter((r) => r.liveness_domain === "process" && r.pid != null && r.pid > 0);
    const isLocalHost = host === null || host === "local" || host === hostname();
    if (procRows.length > 0 && isLocalHost) {
      const currentWall = Date.now();
      const bootTime = Math.abs(now - currentWall) < 60_000 ? currentWall - uptime() * 1000 : null;
      const anyRebooted =
        bootTime !== null &&
        procRows.every((r) => r.started_at != null && r.started_at >= 1_600_000_000_000 && r.started_at < bootTime - 15_000);
      if (anyRebooted) {
        liveness = "reaped_or_rebooted";
      } else if (procRows.some((r) => pidAlive(r.pid!))) {
        liveness = "alive";
      } else {
        liveness = "dead";
      }
    } else if (current) {
      liveness = "alive";
    }
  }

  let turn_activity: TurnActivityAxis = "idle";
  if (current?.state === "ended" || current?.state === "done" || current?.state === "settled" || current?.queue === "q4") {
    turn_activity = "ended";
  } else if (current?.q5_reason === "turn_hung" || current?.q5_reason === "dead_connection") {
    turn_activity = "hung";
  } else if (current?.state === "working") {
    turn_activity = "working";
  }

  const hasPendingReq = Boolean(
    db.query("SELECT 1 FROM requests WHERE stable_id=? AND state='pending' LIMIT 1").get(stableId),
  );
  let human_block: HumanBlockAxis = "none";
  if (hasPendingReq) {
    human_block =
      liveness === "dead" || liveness === "reaped_or_rebooted" || turn_activity === "ended" || current?.q5_reason === "orphaned_request"
        ? "orphaned_ask"
        : "awaiting_human";
  }

  return { liveness, turn_activity, human_block };
}

export function querySessions(db: Database, limit = -1, now = Date.now()): SessionSummary[] {
  const cutoff = sessionCutoff(now);
  const rows = db.query(`SELECT s.stable_id, s.runtime, s.origin, s.created_at,
    c.state, c.queue, c.q5_reason, COALESCE(c.last_event_at, s.first_seen_at) last_event_at
    FROM sessions s LEFT JOIN current c ON c.stable_id=s.stable_id
    WHERE COALESCE(c.last_event_at, s.first_seen_at) >= ?
    ORDER BY last_event_at DESC, s.stable_id LIMIT ?`).all(cutoff, limit) as SessionSummary[];
  return rows.map((row) => ({ ...row, handoff: latestSettledHandoff(db, row.stable_id) }));
}

export function querySession(db: Database, stableId: string, eventLimit = 200): SessionDetail | null {
  const session = db.query(`SELECT s.stable_id, s.origin, s.runtime, h.app, s.created_at, s.cwd, s.branch,
    c.state, c.queue, c.q5_reason, c.last_event_at, c.last_heartbeat_at, c.last_progress_at,
    COALESCE((SELECT COALESCE(session_id, tty) FROM session_hosts h WHERE h.stable_id=s.stable_id AND (h.session_id IS NOT NULL OR h.tty IS NOT NULL)),
      (SELECT binding FROM attachments a WHERE a.stable_id=s.stable_id AND a.valid=1 ORDER BY observed_at DESC LIMIT 1)) binding,
    CASE WHEN COALESCE((SELECT COALESCE(session_id, tty) FROM session_hosts h WHERE h.stable_id=s.stable_id AND (h.session_id IS NOT NULL OR h.tty IS NOT NULL)),
      (SELECT binding FROM attachments a WHERE a.stable_id=s.stable_id AND a.valid=1 ORDER BY observed_at DESC LIMIT 1)) IS NULL
      THEN (SELECT json_extract(j.detail, '$.host_probe_error') FROM journal_all j
        WHERE j.stable_id=s.stable_id AND j.kind='session_started' ORDER BY j.ingest_seq DESC LIMIT 1) END host_probe_error
    FROM sessions s LEFT JOIN current c ON c.stable_id=s.stable_id
    LEFT JOIN session_hosts h ON h.stable_id=s.stable_id AND (h.session_id IS NOT NULL OR h.tty IS NOT NULL)
    WHERE s.stable_id=?`).get(stableId) as SessionDetail["session"] | null;
  if (!session) return null;
  session.handoff = latestSettledHandoff(db, stableId);
  const incarnations = db.query(`SELECT writer_id, liveness_domain, pid, proc_boot_id, started_at, last_seen_at FROM session_incarnations WHERE stable_id=? ORDER BY started_at DESC, writer_id DESC`).all(stableId) as IncarnationRow[];
  const pending = db.query(`SELECT request_uid, kind, created_at, detail FROM requests WHERE stable_id=? AND state='pending' ORDER BY created_at DESC, request_uid DESC`).all(stableId) as Array<PendingRequestRow & JsonRow>;
  // Heartbeats are liveness, not history: 900 of them would bury the one
  // tool_activity that says where the turn actually stopped.
  const events = db.query(`SELECT ingest_seq, at, emitter_id, writer_id, kind, detail FROM journal_all
    WHERE kind<>'heartbeat' AND (stable_id=? OR
      (kind IN ('turn_hung','dead_connection') AND json_extract(detail, '$.stable_id')=?))
    ORDER BY ingest_seq DESC LIMIT ?`).all(stableId, stableId, eventLimit) as Array<EventRow & JsonRow>;
  const latestSurfaceSession = session.binding == null || session.app == null ? null : db.query(`SELECT s.stable_id, s.runtime, s.origin, s.created_at,
    c.state, c.queue, c.q5_reason, COALESCE(c.last_event_at, s.first_seen_at) last_event_at
    FROM session_hosts h JOIN sessions s ON s.stable_id=h.stable_id
    LEFT JOIN current c ON c.stable_id=s.stable_id
    WHERE h.app=? AND (h.session_id=? OR (h.session_id IS NULL AND h.tty=?)) AND h.stable_id<>?
      AND COALESCE(c.last_event_at, s.first_seen_at)>COALESCE(?, 0)
    ORDER BY last_event_at DESC, s.stable_id DESC LIMIT 1`).get(session.app, session.binding, session.binding, stableId, session.last_event_at) as SessionSummary | null;
  if (latestSurfaceSession) latestSurfaceSession.handoff = latestSettledHandoff(db, latestSurfaceSession.stable_id);
  return {
    session,
    latest_surface_session: latestSurfaceSession?.stable_id === stableId ? null : latestSurfaceSession,
    incarnations,
    pending_requests: pending.map(withParsedDetail),
    events: events.map(withParsedDetail),
    axes: projectSessionAxes(db, stableId),
  };
}

export function queryQ1(db: Database, options?: { pidAlive?: (pid: number) => boolean; now?: number }): Q1Row[] {
  const rows = db.query(`SELECT r.request_uid, r.stable_id, s.host, r.kind, r.created_at, r.detail,
    COALESCE((SELECT COALESCE(session_id, tty) FROM session_hosts h WHERE h.stable_id=r.stable_id AND (h.session_id IS NOT NULL OR h.tty IS NOT NULL)),
      (SELECT binding FROM attachments a WHERE a.stable_id=r.stable_id AND a.valid=1 ORDER BY observed_at DESC LIMIT 1)) binding,
    COALESCE((SELECT lower(app) FROM session_hosts h WHERE h.stable_id=r.stable_id AND (h.session_id IS NOT NULL OR h.tty IS NOT NULL)),
      (SELECT platform FROM attachments a WHERE a.stable_id=r.stable_id AND a.valid=1 ORDER BY observed_at DESC LIMIT 1)) platform,
    CASE WHEN NOT EXISTS (SELECT 1 FROM session_hosts h WHERE h.stable_id=r.stable_id AND (h.session_id IS NOT NULL OR h.tty IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.stable_id=r.stable_id AND a.valid=1)
      THEN (SELECT json_extract(j.detail, '$.host_probe_error') FROM journal_all j
        WHERE j.stable_id=r.stable_id AND j.kind='session_started' ORDER BY j.ingest_seq DESC LIMIT 1) END host_probe_error
    FROM requests r
    LEFT JOIN sessions s ON s.stable_id=r.stable_id
    LEFT JOIN current c ON c.stable_id=r.stable_id
    WHERE r.state='pending'
      AND (c.stable_id IS NULL OR (COALESCE(c.state,'')<>'ended' AND COALESCE(c.q5_reason,'') NOT IN ('dead_incarnation','orphaned_request','session_vanished')))
    ORDER BY r.created_at DESC, r.request_uid DESC`).all() as Array<Omit<Q1Row, "detail" | "summary" | "options"> & JsonRow>;
  return rows
    .filter((row) => projectSessionAxes(db, row.stable_id, options).human_block === "awaiting_human")
    .map((row) => {
      const parsed = withParsedDetail(row);
      return { ...parsed, summary: detailSummary(parsed.detail), options: detailOptions(parsed.detail) };
    });
}

/** Keyed by session, not request: a hung turn has no pending request to jump from. */
export function queryJumpTarget(db: Database, stableId: string): JumpTarget | null {
  return db.query(`SELECT s.host,
    CASE WHEN h.stable_id IS NOT NULL THEN 'host' ELSE 'attachment' END source,
    COALESCE(lower(h.app), a.platform) platform,
    COALESCE(h.session_id, h.tty, a.binding) binding,
    h.tty,
    CASE WHEN COALESCE(h.session_id, h.tty, a.binding) IS NULL THEN
      (SELECT json_extract(j.detail, '$.host_probe_error') FROM journal_all j
       WHERE j.stable_id=s.stable_id AND j.kind='session_started' ORDER BY j.ingest_seq DESC LIMIT 1)
    END host_probe_error
    FROM sessions s
    LEFT JOIN session_hosts h ON h.stable_id=s.stable_id AND (h.session_id IS NOT NULL OR h.tty IS NOT NULL)
    LEFT JOIN attachments a ON a.stable_id=s.stable_id AND a.valid=1
      AND a.observed_at=(SELECT MAX(observed_at) FROM attachments WHERE stable_id=s.stable_id AND valid=1)
    WHERE s.stable_id=?`).get(stableId) as JumpTarget | null;
}

export function requestSession(db: Database, requestUid: string): string | null {
  const row = db.query("SELECT stable_id FROM requests WHERE request_uid=?").get(requestUid) as { stable_id: string } | null;
  return row?.stable_id ?? null;
}

/** Q5 sessions whose turn is provably stuck: heartbeat alive, progress frozen. */
export function queryHung(db: Database, now = Date.now()): HungRow[] {
  const rows = db.query(`SELECT c.stable_id, c.q5_reason, c.state, s.host,
    COALESCE(c.last_progress_at, c.last_event_at) since,
    -- A constant kind filter must be pushed into every journal tier. The
    -- correlated equality alone builds a multi-GB automatic index over ALL
    -- retained events before it can find even a single hung-session finding.
    (SELECT j.detail FROM journal_all j WHERE j.kind IN ('turn_hung','dead_connection') AND j.kind=c.q5_reason
       AND json_extract(j.detail, '$.stable_id')=c.stable_id ORDER BY j.ingest_seq DESC LIMIT 1) detail,
    COALESCE((SELECT COALESCE(session_id, tty) FROM session_hosts h WHERE h.stable_id=c.stable_id AND (h.session_id IS NOT NULL OR h.tty IS NOT NULL)),
      (SELECT binding FROM attachments a WHERE a.stable_id=c.stable_id AND a.valid=1 ORDER BY observed_at DESC LIMIT 1)) binding,
    CASE WHEN NOT EXISTS (SELECT 1 FROM session_hosts h WHERE h.stable_id=c.stable_id AND (h.session_id IS NOT NULL OR h.tty IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.stable_id=c.stable_id AND a.valid=1)
      THEN (SELECT json_extract(j.detail, '$.host_probe_error') FROM journal_all j
        WHERE j.stable_id=c.stable_id AND j.kind='session_started' ORDER BY j.ingest_seq DESC LIMIT 1) END host_probe_error
    FROM current c LEFT JOIN sessions s ON s.stable_id=c.stable_id
    WHERE c.q5_reason IN ('turn_hung','dead_connection')
    ORDER BY since DESC, c.stable_id DESC`).all() as Array<Omit<HungRow, "detail" | "hung_ms"> & JsonRow>;
  return rows.map((row) => ({ ...withParsedDetail(row), hung_ms: row.since ? Math.max(0, now - row.since) : 0 }));
}

/** Done: terminal sessions plus operator-closed Q2 work. Audit view, not a todo. */
export function queryArchive(db: Database, now = Date.now()): ArchiveRow[] {
  const cutoff = sessionCutoff(now);
  if (!hasCloseouts(db)) return db.query("SELECT stable_id, origin, last_event_at FROM current WHERE (queue='q4' OR (queue='q2' AND origin='unknown')) AND last_event_at>=? ORDER BY last_event_at DESC, stable_id DESC").all(cutoff) as ArchiveRow[];
  return db.query(`SELECT c.stable_id, c.origin, c.last_event_at, CASE WHEN x.stable_id IS NOT NULL THEN 1 END closed_out
    FROM current c LEFT JOIN closeouts x ON x.stable_id=c.stable_id
    WHERE (c.queue='q4' OR (c.queue='q2' AND (c.origin='unknown' OR x.stable_id IS NOT NULL)))
      AND c.last_event_at>=?
    ORDER BY c.last_event_at DESC, c.stable_id DESC`).all(cutoff).map((row: any) => ({ ...row, ...(row.closed_out ? { closed_out: true as const } : { closed_out: undefined }) }));
}

export function queryZombie(db: Database, now = Date.now()): ZombieView {
  const rows = db.query("SELECT stable_id, q5_reason, last_event_at FROM current WHERE queue='q5' AND last_event_at>=? ORDER BY q5_reason, last_event_at DESC, stable_id DESC").all(sessionCutoff(now)) as Array<{ stable_id: string; q5_reason: string; last_event_at: number }>;
  const groups: ZombieView["groups"] = [];
  for (const row of rows) {
    // Hung turns have their own surface; counting them twice inflates Zombie.
    if (row.q5_reason === "orphaned_request" || row.q5_reason === "turn_hung" || row.q5_reason === "dead_connection") continue;
    let group = groups.at(-1);
    if (!group || group.q5_reason !== row.q5_reason) {
      group = { q5_reason: row.q5_reason, rows: [] };
      groups.push(group);
    }
    group.rows.push({ stable_id: row.stable_id, last_event_at: row.last_event_at, handoff: latestSettledHandoff(db, row.stable_id) });
  }
  const orphaned_requests = db.query(`SELECT request_uid, stable_id, resolved_at FROM requests WHERE state='orphaned' ORDER BY resolved_at DESC, request_uid DESC`).all() as ZombieView["orphaned_requests"];
  return { groups, orphaned_requests };
}

export function queryHealth(db: Database): HealthView {
  const incidents = db.query("SELECT source, opened_at, detail FROM incidents WHERE closed_at IS NULL ORDER BY opened_at DESC, source DESC").all() as Array<HealthView["open_incidents"][number] & JsonRow>;
  // Distinct subjects, not event rows: recon re-reports the same gap hourly, so
  // a raw count says how long a problem has existed, never how many there are.
  // Only recent gaps represent current collection health; open incidents remain
  // unwindowed above because they are unresolved until explicitly closed.
  const cutoff = Date.now() - HEALTH_GAP_WINDOW_MS;
  // bun:sqlite returns untyped rows; these aggregates are shaped by their SQL.
  const coverage = db.query(`SELECT count(DISTINCT COALESCE(stable_id, emitter_id)) n
    FROM coverage_gaps WHERE from_at>=?`).get(cutoff) as { n: number };
  const telemetry = db.query(`SELECT count(DISTINCT json_extract(detail, '$.native_id')) n
    FROM journal_all WHERE kind='telemetry_gap' AND at>=?`).get(cutoff) as { n: number };
  return { open_incidents: incidents.map(withParsedDetail), coverage_gaps: coverage.n, telemetry_gaps: telemetry.n };
}

export function ackRequest(db: Database, requestUid: string): { changes: number } {
  // Historical cancelled rows are intentionally left unchanged: their local-vs-source
  // origin cannot be recovered reliably, so only future local acknowledgements use acked.
  const result = db.query("UPDATE requests SET state='acked', resolved_at=? WHERE request_uid=? AND state='pending'").run(Date.now(), requestUid);
  return { changes: Number(result.changes) };
}

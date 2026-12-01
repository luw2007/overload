import { Database, SQLiteError } from "bun:sqlite";
import { CLASSIFIER_VERSION, classify, queueAfter, type ClassifiableCurrent, type ClassifierEvent } from "./classifier";
import { PROGRESS_KINDS } from "../shared/types";
import { applyControlEvent, ControlProjectionConflictError } from "../control/projection";
import { ControlEventVerificationError } from "../control/outbox";

const SOURCE_TERMINALS = new Set(["resolved", "cancelled", "timed_out"]);
// Losing a terminal attachment does not terminate its runtime: the same writer
// can still continue, settle or report session_ended after the surface returns.
const SESSION_TERMINALS = new Set(["done", "failed"]);
const RECON_EVENTS = new Set(["emitter_dead", "emitter_drained", "emitter_stalled", "telemetry_gap", "session_vanished", "turn_hung", "dead_connection"]);

type JournalRow = { ingest_seq: number; at: number; stable_id: string; writer_id: string; emitter_id: string; kind: string; detail: string | null };
type RequestRow = { state: string };
type CurrentRow = ClassifiableCurrent & { writer_id: string | null; last_ingest_seq: number | null; last_event_at: number | null; last_heartbeat_at: number | null; last_progress_at: number | null };

function objectDetail(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}; }
  catch { return {}; }
}
function stringDetail(detail: Record<string, unknown>, key: string): string | undefined {
  return typeof detail[key] === "string" && (detail[key] as string).length > 0 ? detail[key] as string : undefined;
}
function requestId(detail: Record<string, unknown>): string | undefined { return stringDetail(detail, "request_id"); }
function terminalState(detail: Record<string, unknown>): string | undefined {
  const candidate = detail.state ?? detail.outcome;
  if (typeof candidate === "string" && SOURCE_TERMINALS.has(candidate)) return candidate;
  return detail.error === true ? "cancelled" : undefined;
}
/** The local admin emitter (recon; envelope check binds host to spool/local) probes every host and
 *  is authoritative for all of them; any other emitter may only target its own host. */
function targetStableId(db: Database, row: JournalRow, detail: Record<string, unknown>): string {
  const stableId = stringDetail(detail, "stable_id");
  if (stableId && !row.stable_id.startsWith("local:overload:") && stableId.split(":")[0] !== row.stable_id.split(":")[0]) {
    db.query(`INSERT INTO coverage_gaps(stable_id, emitter_id, from_seq, from_at, to_at, reason)
      VALUES (?, ?, ?, ?, ?, 'cross_host_stable_id')`).run(row.stable_id, row.emitter_id, row.ingest_seq, row.at, row.at);
    return row.stable_id;
  }
  return stableId ?? row.stable_id;
}
function platformFor(stableId: string): string { return stableId.split(":")[1] ?? "unknown"; }
function isIncidentOpen(db: Database, source: string): boolean {
  return db.query("SELECT 1 FROM incidents WHERE source=? AND closed_at IS NULL LIMIT 1").get(source) != null;
}
function ensureCurrent(db: Database, stableId: string, writerId: string, row: JournalRow): CurrentRow {
  const session = db.query("SELECT origin FROM sessions WHERE stable_id=?").get(stableId) as { origin: string | null } | null;
  db.query(`INSERT OR IGNORE INTO current(stable_id, writer_id, state, origin, last_ingest_seq, last_event_at)
    VALUES (?, ?, 'idle', ?, ?, ?)`).run(stableId, writerId, session?.origin ?? "unknown", row.ingest_seq, row.at);
  return db.query("SELECT * FROM current WHERE stable_id=?").get(stableId) as CurrentRow;
}

/** Q4 is deliberately conservative: any recorded change-capable tool or commit
 * keeps the completed session in Q2. Unknown tool details are not evidence. */
function hasChangeEvidence(db: Database, stableId: string, throughSeq: number): boolean {
  const rows = db.query(`SELECT kind, detail FROM journal_all
    WHERE stable_id=? AND ingest_seq<=? AND kind IN ('commit_observed','tool_activity','settled','session_ended')`)
    .all(stableId, throughSeq) as Array<{ kind: string; detail: string | null }>;
  return rows.some((candidate) => {
    if (candidate.kind === "commit_observed") return true;
    const detail = objectDetail(candidate.detail);
    // Review P4 B1: resident flag flushed on settle/end, plus unthrottled
    // change-marked tool_activity, replace the dead 'tool_call' branch.
    if (detail.change === true || detail.change_evidence === true) return true;
    const tool = stringDetail(detail, "tool") ?? stringDetail(detail, "tool_name");
    return tool != null && /^(bash|write|edit)$/i.test(tool);
  });
}

export function reduceJournal(db: Database, batchSize = 500): number {
  let processed = 0;
  const transaction = db.transaction(() => {
    db.query("INSERT OR IGNORE INTO reducer_cursor(id, journal_seq) VALUES (1, 0)").run();
    const cursor = (db.query("SELECT journal_seq FROM reducer_cursor WHERE id=1").get() as { journal_seq: number }).journal_seq;
    const rows = db.query(`SELECT ingest_seq, at, stable_id, writer_id, emitter_id, kind, detail
      FROM journal WHERE ingest_seq > ? ORDER BY ingest_seq LIMIT ?`).all(cursor, batchSize) as JournalRow[];
    for (const row of rows) applyEvent(db, row);
    if (rows.length) db.query("UPDATE reducer_cursor SET journal_seq=? WHERE id=1").run(rows.at(-1)!.ingest_seq);
    processed = rows.length;
  });
  transaction.immediate();
  return processed;
}

function applyEvent(db: Database, row: JournalRow): void {
  const detail = objectDetail(row.detail);
  if (row.kind === "control_event") { applyOrQuarantineControlEvent(db, row, detail); return; }
  if (row.kind === "classifier_activated") {
    const version = typeof detail.version === "number" ? detail.version : CLASSIFIER_VERSION;
    db.query("INSERT OR IGNORE INTO classifier_activations(version, activated_at_journal_seq, activated_at) VALUES (?, ?, ?)").run(version, row.ingest_seq, row.at);
    return;
  }
  if (row.kind === "source_outage" || row.kind === "source_recovered") { applyIncident(db, row, detail); return; }
  if (row.kind === "session_started") applyHost(db, row, detail);
  if (row.kind === "attachment_observed") applyAttachment(db, row, detail);
  const requestEffect = applyRequestEvent(db, row, detail);
  applySessionEvent(db, row, detail, requestEffect);
}

/** A control event that fails verification (hash, identity, envelope) or projection (typed snapshot conflict), or hits
 *  a deterministic SQLite data error (constraint/type/size), can never apply: its projection writes roll back to a
 *  savepoint, it is never recorded as applied, the journal row stays as evidence, and the verdict is made terminal in
 *  rejected_control_events keyed by event_id (with the reason). The publisher reads that table to stop re-leasing,
 *  and any republished copy with the same payload is skipped, so one rejected event yields exactly one coverage gap.
 *  Every other error (storage, programming bugs) aborts the batch so a fix can replay the event. */
function applyOrQuarantineControlEvent(db: Database, row: JournalRow, detail: Record<string, unknown>): void {
  const eventId = typeof detail.event_id === "string" && detail.event_id ? detail.event_id : null;
  const payloadHash = typeof detail.payload_hash === "string" ? detail.payload_hash : null;
  if (eventId) {
    const rejected = db.query("SELECT payload_hash FROM rejected_control_events WHERE event_id=?").get(eventId) as { payload_hash: string | null } | null;
    if (rejected && rejected.payload_hash === payloadHash) return;
  }
  try {
    db.transaction(() => applyControlEvent(db, detail, row.at))();
  } catch (error) {
    const deterministic = error instanceof ControlEventVerificationError || error instanceof ControlProjectionConflictError
      || (error instanceof SQLiteError && /^SQLITE_(CONSTRAINT|MISMATCH|TOOBIG|RANGE)/.test(error.code ?? ""));
    if (!deterministic || !(error instanceof Error)) throw error;
    const reason = error.message;
    const fresh = eventId
      ? db.query(`INSERT INTO rejected_control_events(event_id, payload_hash, reason, ingest_seq, rejected_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(event_id) DO NOTHING`).run(eventId, payloadHash, reason, row.ingest_seq, row.at).changes > 0
      : true;
    if (!fresh) return;
    const inserted = db.query(`INSERT INTO coverage_gaps(stable_id, emitter_id, from_seq, from_at, to_at, reason)
      SELECT ?, ?, ?, ?, ?, 'control_event_rejected'
      WHERE NOT EXISTS (SELECT 1 FROM coverage_gaps
        WHERE stable_id=? AND emitter_id=? AND from_seq=? AND reason='control_event_rejected')`)
      .run(row.stable_id, row.emitter_id, row.ingest_seq, row.at, row.at, row.stable_id, row.emitter_id, row.ingest_seq);
    if (inserted.changes) console.error(`quarantined control_event ingest_seq=${row.ingest_seq} event_id=${String(eventId)}: ${reason}`);
  }
}

function applyIncident(db: Database, row: JournalRow, detail: Record<string, unknown>): void {
  const source = stringDetail(detail, "source");
  if (!source) return;
  if (row.kind === "source_outage") {
    if (!isIncidentOpen(db, source)) db.query("INSERT OR IGNORE INTO incidents(source, opened_at, detail) VALUES (?, ?, ?)").run(source, row.at, row.detail);
  } else {
    db.query("UPDATE incidents SET closed_at=? WHERE source=? AND closed_at IS NULL").run(row.at, source);
  }
}

function applyHost(db: Database, row: JournalRow, detail: Record<string, unknown>): void {
  const host = detail.host;
  if (!host || typeof host !== "object" || Array.isArray(host)) return;
  const app = stringDetail(host as Record<string, unknown>, "app");
  if (!app) return;
  const sessionId = stringDetail(host as Record<string, unknown>, "session_id");
  const tty = stringDetail(host as Record<string, unknown>, "tty");
  db.query(`INSERT INTO session_hosts(stable_id, app, session_id, tty, observed_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(stable_id) DO UPDATE SET app=excluded.app, session_id=excluded.session_id,
    tty=excluded.tty, observed_at=excluded.observed_at`)
    .run(row.stable_id, app, sessionId, tty, row.at);
}

function applyAttachment(db: Database, row: JournalRow, detail: Record<string, unknown>): void {
  const stableId = targetStableId(db, row, detail), platform = stringDetail(detail, "platform"), binding = stringDetail(detail, "binding");
  if (!platform || !binding) return;
  db.query(`INSERT INTO attachments(stable_id, platform, binding, observed_at, valid) VALUES (?, ?, ?, ?, 1)
    ON CONFLICT(stable_id, platform) DO UPDATE SET binding=excluded.binding, observed_at=excluded.observed_at, valid=1`)
    .run(stableId, platform, binding, row.at);
  const parent = stringDetail(detail, "parent");
  if (parent) {
    db.query("UPDATE sessions SET origin=? WHERE stable_id=? AND origin='unknown'").run(parent, stableId);
    db.query("UPDATE current SET origin=? WHERE stable_id=? AND origin='unknown'").run(parent, stableId);
  } else {
    db.query("UPDATE sessions SET origin=CASE WHEN origin='unknown' AND ?='orca' THEN 'agent' ELSE origin END WHERE stable_id=?").run(platform, stableId);
    db.query("UPDATE current SET origin=CASE WHEN origin='unknown' AND ?='orca' THEN 'agent' ELSE origin END WHERE stable_id=?").run(platform, stableId);
  }
}

function applySessionEvent(db: Database, row: JournalRow, detail: Record<string, unknown>, requestEffect: false | "orphaned" | "unrecognized_resolution"): void {
  const relevant = new Set(["session_started", "working", "settled", "decision_requested", "decision_resolved", "session_ended", "session_vanished", "emitter_dead", "emitter_drained", "emitter_stalled", "turn_hung", "dead_connection", "telemetry_gap", "heartbeat", "tool_activity"]);
  if (!relevant.has(row.kind)) return;
  // A platform process without an attributable session is health evidence only;
  // never create a synthetic overload-admin current row for it.
  if (row.kind === "telemetry_gap" && !stringDetail(detail, "stable_id")) return;
  const stableId = targetStableId(db, row, detail);
  if (RECON_EVENTS.has(row.kind) && isIncidentOpen(db, stringDetail(detail, "platform") ?? platformFor(stableId))) return;
  const current = ensureCurrent(db, stableId, row.writer_id, row);
  // Re-reduction retains derived tables. A row already reflected by this
  // subject must not classify against its later state and invent transitions.
  if (current.last_ingest_seq != null && row.ingest_seq <= current.last_ingest_seq) return;
  const reconFinding = RECON_EVENTS.has(row.kind);
  const newerWriter = current.writer_id !== row.writer_id && row.kind === "session_started";
  // Recon uses an admin writer while projecting evidence onto the target's
  // incarnation. Preserve that incarnation instead of rejecting the finding.
  if (current.writer_id !== row.writer_id && !newerWriter && !reconFinding) return;
  const projectedWriter = reconFinding ? current.writer_id ?? row.writer_id : row.writer_id;
  if (SESSION_TERMINALS.has(current.state) && !newerWriter) return;

  let state = newerWriter ? "idle" : current.state;
  let origin = current.origin;
  if (row.kind === "session_started") origin = stringDetail(detail, "parent") ?? stringDetail(detail, "origin") ?? origin;
  if (row.kind === "working") state = "working";
  else if (row.kind === "settled") state = "idle";
  else if (row.kind === "decision_requested" || requestEffect === "unrecognized_resolution") state = "awaiting_human";
  else if (row.kind === "decision_resolved") state = "idle";
  else if (row.kind === "session_ended") state = "done";
  else if (row.kind === "session_vanished") state = "vanished";

  const changeEvidence = hasChangeEvidence(db, stableId, row.ingest_seq);
  const classificationFacts = { has_change_evidence: changeEvidence, orphaned_request: requestEffect === "orphaned" };
  const view = { ...current, stable_id: stableId, state, origin, ...classificationFacts };
  const classifierEvent: ClassifierEvent = { ingest_seq: row.ingest_seq, at: row.at, kind: row.kind, detail };
  for (const transition of classify({ ...current, ...classificationFacts }, classifierEvent)) {
    db.query(`INSERT OR IGNORE INTO queue_transitions(subject, queue, direction, at, source_seq, classifier_version)
      VALUES (?, ?, ?, ?, ?, ?)`).run(transition.subject, transition.queue, transition.direction, transition.at, transition.source_seq, transition.classifier_version);
  }
  const queue = queueAfter(view, classifierEvent);
  const heartbeat = row.kind === "heartbeat" || row.kind === "tool_activity" || row.kind === "working" ? row.at : current.last_heartbeat_at;
  const progress = PROGRESS_KINDS[row.kind] ? row.at : current.last_progress_at;
  // A recon finding is an observation *about* the session, not activity *by*
  // it: letting it stamp last_event_at hides how long the session has been out.
  const lastEventAt = reconFinding ? current.last_event_at ?? row.at : row.at;
  db.query(`UPDATE current SET writer_id=?, state=?, queue=?, q5_reason=?, origin=?, last_ingest_seq=?,
    last_event_at=?, last_heartbeat_at=?, last_progress_at=? WHERE stable_id=?`).run(projectedWriter, state, queue.queue, queue.q5_reason, origin, row.ingest_seq, lastEventAt, heartbeat, progress, stableId);
}

function applyRequestEvent(db: Database, row: JournalRow, detail: Record<string, unknown>): false | "orphaned" | "unrecognized_resolution" {
  if (row.kind === "emitter_drained") return orphanDrainedEmitter(db, row, detail) ? "orphaned" : false;
  if (row.kind === "emitter_dead") {
    const emitterId = stringDetail(detail, "emitter_id");
    if (emitterId) {
      const changed = db
        .query("UPDATE requests SET state='orphaned', resolved_at=? WHERE (origin_emitter_id=? OR writer_id=?) AND state='pending'")
        .run(row.at, emitterId, emitterId).changes;
      if (changed > 0) return "orphaned";
    }
    return false;
  }
  if (row.kind === "session_ended" || (row.kind === "settled" && platformFor(row.stable_id) === "cmux")) {
    db.query("UPDATE requests SET state='orphaned', resolved_at=? WHERE stable_id=? AND writer_id=? AND state='pending'").run(row.at, row.stable_id, row.writer_id);
    return false;
  }
  if (row.kind !== "decision_requested" && row.kind !== "decision_resolved") return false;
  const id = requestId(detail); if (!id) return false;
  const uid = `${row.stable_id}#${row.writer_id}#${id}`;
  const existing = db.query("SELECT state FROM requests WHERE request_uid=?").get(uid) as RequestRow | null;
  const kind = stringDetail(detail, "request_kind") ?? stringDetail(detail, "kind") ?? "decision";
  if (row.kind === "decision_requested") {
    if (!existing) {
      db.query(`INSERT INTO requests(request_uid, stable_id, writer_id, origin_emitter_id, request_id, kind, state, created_at, detail)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(uid, row.stable_id, row.writer_id, row.emitter_id, id, kind, row.at, row.detail);
    }
    return false;
  }
  const state = terminalState(detail);
  if (!state) {
    if (!existing) {
      db.query(`INSERT INTO requests(request_uid, stable_id, writer_id, origin_emitter_id, request_id, kind, state, created_at, detail)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(uid, row.stable_id, row.writer_id, row.emitter_id, id, kind, row.at, row.detail);
    }
    db.query(`INSERT INTO coverage_gaps(stable_id, emitter_id, from_seq, from_at, to_at, reason)
      SELECT ?, ?, ?, ?, ?, 'unrecognized_decision_outcome'
      WHERE NOT EXISTS (SELECT 1 FROM coverage_gaps
        WHERE stable_id=? AND emitter_id=? AND from_seq=? AND reason='unrecognized_decision_outcome')`)
      .run(row.stable_id, row.emitter_id, row.ingest_seq, row.at, row.at, row.stable_id, row.emitter_id, row.ingest_seq);
    return "unrecognized_resolution";
  }
  if (!existing) {
    db.query(`INSERT INTO requests(request_uid, stable_id, writer_id, origin_emitter_id, request_id, kind, state, created_at, resolved_at, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(uid, row.stable_id, row.writer_id, row.emitter_id, id, kind, state, row.at, row.at, row.detail);
  } else if (existing.state === "pending" || existing.state === "orphaned" || existing.state === "acked") {
    db.query("UPDATE requests SET state=?, resolved_at=?, detail=? WHERE request_uid=?").run(state, row.at, row.detail, uid);
  }
  return false;
}

function orphanDrainedEmitter(db: Database, row: JournalRow, detail: Record<string, unknown>): boolean {
  const emitterId = stringDetail(detail, "emitter_id"); if (!emitterId) return false;
  const stableId = stringDetail(detail, "stable_id") ?? null;
  const orphaned = db.query("UPDATE requests SET state='orphaned', resolved_at=? WHERE (origin_emitter_id=? OR writer_id=?) AND state='pending'").run(row.at, emitterId, emitterId).changes > 0;
  const last = db.query("SELECT seq, at FROM journal_all WHERE emitter_id=? AND ingest_seq<? ORDER BY ingest_seq DESC LIMIT 1").get(emitterId, row.ingest_seq) as { seq: number; at: number } | null;
  // Review P2 M3: duplicate emitter_drained findings (recon restart + ingest
  // lag) must not create duplicate tail gaps — one drained tail per emitter.
  db.query(`INSERT INTO coverage_gaps(stable_id, emitter_id, from_seq, from_at, to_at, reason)
    SELECT ?, ?, ?, ?, ?, 'emitter_drained'
    WHERE NOT EXISTS (SELECT 1 FROM coverage_gaps WHERE emitter_id=? AND reason='emitter_drained')`)
    .run(stableId, emitterId, last?.seq ?? null, last?.at ?? null, row.at, emitterId);
  return orphaned;
}

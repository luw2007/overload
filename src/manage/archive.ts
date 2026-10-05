import type { Database } from "bun:sqlite";
import { DRAIN_GRACE_MS } from "../shared/types";
import { defaultProcessProbe, type ProcessProbe } from "../shared/resume";
import { canonicalWorkId, workScope } from "./relations";
import { all } from "./store";

export type ArchiveReport = { ended: number; archived: number };
type Proof = { kind: string; ingest_seq: number; at: number; detail: string | null };
type Current = { writer_id: string; state: string; last_event_at: number | null; last_ingest_seq: number | null };
type Evidence = { current: Current; proof: Proof; sessionEnd: Proof | null; safe: boolean; latestActivity: number; settled: { detail: string | null; ingest_seq: number } | null; failedAfterSettle: boolean };

function previousEvidence(raw: string | null): Record<string, any> {
  try { const value = raw ? JSON.parse(raw) : null; return value && typeof value === "object" && !Array.isArray(value) ? value : {}; } catch { return {}; }
}

function reopenWork(db: Database, workId: string, now: number, cause: string): void {
  db.query(`UPDATE mgmt_work_profile SET track_state='tracking',archived_at=NULL,archive_reason=?,updated_at=?
    WHERE work_id=? AND track_state='archived'`).run(`reopened:${cause}`, now, canonicalWorkId(db, workId));
}

/** New source activity invalidates an inferred closeout while preserving the original proof. */
export function observeExecutionActivity(db: Database, executionId: string, now: number, cause: string, throughSeq = 0): void {
  const execution = db.query("SELECT * FROM mgmt_executions WHERE execution_id=?").get(executionId) as any;
  if (!execution) return;
  let evidence = execution.closeout_evidence;
  if (execution.exec_state === "ended_ok" || execution.exec_state === "ended_failed") {
    evidence = JSON.stringify({ ...previousEvidence(evidence), revoked_at: now, revocation_reason: cause, revoked_through_seq: throughSeq });
  }
  db.query("UPDATE mgmt_executions SET exec_state='running',ended_at=NULL,last_observed_at=?,closeout_evidence=? WHERE execution_id=?")
    .run(now, evidence, executionId);
  reopenWork(db, execution.work_id, now, cause);
}

function ledgerEvidence(ledger: Database, execution: any, processAlive: ProcessProbe, localHosts: string[]): Evidence | null {
  try {
    const current = ledger.query("SELECT writer_id,state,last_event_at,last_ingest_seq FROM current WHERE stable_id=?").get(execution.stable_id) as Current | null;
    if (!current) return null;
    const session = ledger.query("SELECT host,runtime FROM sessions WHERE stable_id=?").get(execution.stable_id) as { host: string; runtime: string } | null;
    if (!session) return null;
    const latestActivity = (ledger.query(`SELECT max(ingest_seq) seq FROM journal_all WHERE stable_id=? AND writer_id=?
      AND kind IN ('session_started','working','tool_activity','decision_requested')`).get(execution.stable_id, execution.writer_id) as { seq: number | null }).seq ?? 0;
    const proof = ledger.query(`SELECT kind,ingest_seq,at,detail FROM journal_all WHERE
      (stable_id=? AND writer_id=? AND kind='session_ended') OR
      (kind='emitter_drained' AND json_extract(detail,'$.stable_id')=? AND json_extract(detail,'$.emitter_id')=?)
      ORDER BY ingest_seq DESC LIMIT 1`).get(execution.stable_id, execution.writer_id, execution.stable_id, execution.writer_id) as Proof | null;
    if (!proof) return null;
    const sessionEnd = ledger.query("SELECT kind,ingest_seq,at,detail FROM journal_all WHERE stable_id=? AND writer_id=? AND kind='session_ended' ORDER BY ingest_seq DESC LIMIT 1")
      .get(execution.stable_id, execution.writer_id) as Proof | null;
    let safe = execution.source_coverage === "ledger_full" && proof.ingest_seq >= latestActivity;
    safe &&= !ledger.query("SELECT 1 FROM requests WHERE stable_id=? AND state='pending' LIMIT 1").get(execution.stable_id);
    safe &&= !ledger.query("SELECT 1 FROM incidents WHERE source=? AND closed_at IS NULL LIMIT 1").get(session.runtime);
    safe &&= !ledger.query("SELECT 1 FROM coverage_gaps WHERE stable_id=? AND reason!='emitter_drained' LIMIT 1").get(execution.stable_id);
    const incarnations = ledger.query("SELECT writer_id,liveness_domain,pid FROM session_incarnations WHERE stable_id=?").all(execution.stable_id) as Array<{ writer_id: string; liveness_domain: string; pid: number | null }>;
    safe &&= incarnations.some(row => row.writer_id === execution.writer_id);
    safe &&= incarnations.some(row => row.writer_id === current.writer_id);
    for (const row of incarnations) {
      const terminal = ledger.query(`SELECT kind,ingest_seq FROM journal_all WHERE
        (stable_id=? AND writer_id=? AND kind='session_ended') OR
        (kind='emitter_drained' AND json_extract(detail,'$.stable_id')=? AND json_extract(detail,'$.emitter_id')=?)
        ORDER BY ingest_seq DESC LIMIT 1`).get(execution.stable_id, row.writer_id, execution.stable_id, row.writer_id) as Proof | null;
      const last = (ledger.query(`SELECT max(ingest_seq) seq FROM journal_all WHERE stable_id=? AND writer_id=?
        AND kind IN ('session_started','working','tool_activity','heartbeat','settled','decision_requested','decision_resolved')`).get(execution.stable_id, row.writer_id) as { seq: number | null }).seq ?? 0;
      if (!terminal || terminal.ingest_seq < last) safe = false;
      if (row.liveness_domain === "process") {
        if (localHosts.includes(session.host) && row.pid !== null) { if (processAlive(row.pid)) safe = false; }
        else if (terminal?.kind !== "emitter_drained") safe = false;
      } else if (row.liveness_domain !== "lifecycle") safe = false;
    }
    const revokedThrough = previousEvidence(execution.closeout_evidence).revoked_through_seq;
    if (typeof revokedThrough === "number" && proof.ingest_seq <= revokedThrough) safe = false;
    const settled = ledger.query("SELECT detail,ingest_seq FROM journal_all WHERE stable_id=? AND writer_id=? AND kind='settled' ORDER BY ingest_seq DESC LIMIT 1")
      .get(execution.stable_id, execution.writer_id) as Evidence["settled"];
    const failedAfterSettle = !!ledger.query("SELECT 1 FROM journal_all WHERE stable_id=? AND writer_id=? AND kind IN ('turn_hung','dead_connection') AND ingest_seq>? LIMIT 1")
      .get(execution.stable_id, execution.writer_id, settled?.ingest_seq ?? 0);
    return { current, proof, sessionEnd, safe, latestActivity, settled, failedAfterSettle };
  } catch { return null; }
}

export function deriveCloseoutAndArchive(db: Database, ledger: Database | null, opts: {
  now?: number; archiveGraceMs?: number; drainGraceMs?: number; processAlive?: ProcessProbe; localHosts?: string[];
} = {}): ArchiveReport {
  const now = opts.now ?? Date.now(), grace = opts.archiveGraceMs ?? 30 * 60_000;
  const idleGrace = Math.max(grace, opts.drainGraceMs ?? DRAIN_GRACE_MS);
  let ended = 0, archived = 0;
  // Missing ledger/coverage is uncertainty, never evidence that a quiet session succeeded.
  if (!ledger) return { ended, archived };
  const safeExecutions = new Set<string>();
  db.transaction(() => {
    for (const execution of all<any>(db, "SELECT * FROM mgmt_executions")) {
      const evidence = ledgerEvidence(ledger, execution, opts.processAlive ?? defaultProcessProbe, opts.localHosts ?? ["local"]);
      if (!evidence) continue;
      const previous = previousEvidence(execution.closeout_evidence);
      if (["ended_ok", "ended_failed"].includes(execution.exec_state) && evidence.latestActivity > (previous.writer_proof?.ingest_seq ?? evidence.proof.ingest_seq)) {
        observeExecutionActivity(db, execution.execution_id, now, "ledger_activity", evidence.latestActivity);
        continue;
      }
      if (evidence.current.writer_id !== execution.writer_id && !["done", "failed", "ended", "completed"].includes(evidence.current.state)) {
        reopenWork(db, execution.work_id, now, "writer_started");
      }
      if (!evidence.safe) continue;
      const currentWriter = evidence.current.writer_id === execution.writer_id;
      const explicitEnd = evidence.sessionEnd !== null && evidence.sessionEnd.ingest_seq >= evidence.latestActivity
        && (!currentWriter || ["done", "failed", "ended", "completed"].includes(evidence.current.state));
      const idleEnd = currentWriter && evidence.current.state === "idle" && evidence.proof.kind === "emitter_drained"
        && evidence.settled !== null && evidence.current.last_event_at !== null && now - evidence.current.last_event_at >= idleGrace;
      const preservedEnd = !currentWriter && ["ended_ok", "ended_failed"].includes(execution.exec_state)
        && previous.writer_proof?.ingest_seq === evidence.proof.ingest_seq;
      if (!explicitEnd && !idleEnd && !preservedEnd) continue;
      if (["running", "unknown"].includes(execution.exec_state)) {
        const settled = previousEvidence(evidence.settled?.detail ?? null);
        const terminal = previousEvidence(evidence.sessionEnd?.detail ?? null);
        const failed = (currentWriter && evidence.current.state === "failed") || terminal.error === true || terminal.outcome === "failed"
          || (idleEnd && (evidence.failedAfterSettle || settled.error === true || settled.isError === true || settled.is_error === true || settled.outcome === "failed" || settled.status === "failed"));
        const state = failed ? "ended_failed" : "ended_ok";
        const closeout = { ...previous, derived: idleEnd, verdict: state, decided_at: now, ledger_state: evidence.current.state,
          last_event_at: evidence.current.last_event_at, writer_proof: evidence.proof, grace_ms: grace };
        const result = db.query(`UPDATE mgmt_executions SET exec_state=?,ended_at=?,closeout_evidence=?
          WHERE execution_id=? AND exec_state IN ('running','unknown')`).run(state, now, JSON.stringify(closeout), execution.execution_id);
        ended += result.changes;
      }
      safeExecutions.add(execution.execution_id);
    }
    for (const work of all<{ work_id: string }>(db, "SELECT work_id FROM mgmt_work_profile WHERE track_state='tracking' AND closeout_owner='mgmt'")) {
      const scope = workScope(db, work.work_id), marks = scope.map(() => "?").join(",");
      const executions = all<any>(db, `SELECT * FROM mgmt_executions WHERE work_id IN (${marks})`, ...scope);
      if (!executions.length || !executions.every(e => safeExecutions.has(e.execution_id) && ["ended_ok", "ended_failed"].includes(e.exec_state)
        && e.source_coverage === "ledger_full" && e.ended_at !== null && e.closeout_evidence !== null && now - e.ended_at >= grace)) continue;
      if (db.query(`SELECT 1 FROM control_attention WHERE work_id IN (${marks}) AND
        (state IN ('open','applying') OR effect_state IN ('applying','failed','unknown') OR
          (effect_state='succeeded' AND json_type(evidence,'$.effect_verified_at') IS NULL)) LIMIT 1`).get(...scope)) continue;
      const approvalColumns = new Set(all<{ name: string }>(db, "PRAGMA table_info(approval_targets)").map(column => column.name));
      if (approvalColumns.has("state")) {
        const clauses = [], values: string[] = [];
        if (approvalColumns.has("work_id")) { clauses.push(`work_id IN (${marks})`); values.push(...scope); }
        if (approvalColumns.has("stable_id")) { clauses.push(`stable_id IN (SELECT stable_id FROM mgmt_executions WHERE work_id IN (${marks}))`); values.push(...scope); }
        if (clauses.length && db.query(`SELECT 1 FROM approval_targets WHERE state='active' AND (${clauses.join(" OR ")}) LIMIT 1`).get(...values)) continue;
      }
      if (db.query(`SELECT 1 FROM mgmt_handoffs WHERE work_id IN (${marks}) AND state IN ('ready_to_launch','launching','launch_unknown','bound') LIMIT 1`).get(...scope)) continue;
      if (db.query(`SELECT 1 FROM mgmt_submissions s JOIN mgmt_acceptances a ON a.acceptance_id=s.acceptance_id WHERE a.work_id IN (${marks}) AND s.state IN ('pending','pushed') LIMIT 1`).get(...scope)) continue;
      archived += db.query(`UPDATE mgmt_work_profile SET track_state='archived',archived_at=?,archive_reason='all_executions_ended',updated_at=?
        WHERE work_id=? AND track_state='tracking' AND closeout_owner='mgmt'`).run(now, now, work.work_id).changes;
    }
  }).immediate();
  return { ended, archived };
}

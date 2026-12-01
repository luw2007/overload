import type { Database } from "bun:sqlite";

/**
 * Authoritative Personal-Agent tables co-located in Overload's single Control DB
 * (`orchestrator-answers.db`) so memory CAS, topic delegation, proactive claims,
 * and outcome return paths participate in atomic IMMEDIATE transactions with
 * `proactive_tasks` and `control_attention`.
 */
export const PERSONAL_AGENT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS personal_memory_docs(
    resource TEXT NOT NULL,
    doc_id TEXT NOT NULL,
    title TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    agent_writes TEXT NOT NULL DEFAULT 'enabled',
    deleted INTEGER NOT NULL DEFAULT 0,
    max_bytes INTEGER NOT NULL DEFAULT 16384,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(resource, doc_id)
  );

  CREATE TABLE IF NOT EXISTS personal_topics(
    topic_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    current_task_id TEXT,
    previous_task_ids TEXT NOT NULL DEFAULT '[]',
    last_invocation_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS personal_topic_invocations(
    invocation_id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS personal_outcomes(
    outcome_key TEXT PRIMARY KEY,
    topic_id TEXT,
    task_id TEXT NOT NULL,
    run_id TEXT,
    status TEXT NOT NULL,
    summary TEXT NOT NULL,
    artifact TEXT,
    delivered_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS personal_proactive_claims(
    kind TEXT NOT NULL,
    claim_key TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    claimed_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(kind, claim_key)
  );

  CREATE TABLE IF NOT EXISTS personal_coordinator_events(
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    topic_id TEXT,
    task_id TEXT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    metadata TEXT NOT NULL DEFAULT '{}',
    acknowledged INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS personal_memory_resource_idx
    ON personal_memory_docs(resource, deleted, updated_at DESC);
  CREATE INDEX IF NOT EXISTS personal_claims_created_idx
    ON personal_proactive_claims(created_at);
  CREATE INDEX IF NOT EXISTS personal_coordinator_events_created_idx
    ON personal_coordinator_events(created_at DESC);
`;

export function ensurePersonalAgentSchema(db: Database): void {
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  db.exec(PERSONAL_AGENT_SCHEMA);
}

import type { Database } from "bun:sqlite";
import { isSchemaEnsured, markSchemaEnsured } from "../shared/sqlite";
import { tableColumns } from "../shared/sqlite-helpers";

/**
 * Authoritative Personal-Agent tables co-located in Overload's single Control DB
 * (`orchestrator-answers.db`) so memory CAS, revision history, topic delegation,
 * Feishu thread anchors, proactive claims, and outcome return paths participate in
 * atomic IMMEDIATE transactions with `proactive_tasks` and `control_attention`.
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
    max_bytes INTEGER NOT NULL DEFAULT 32768,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    verified_at TEXT,
    verified_by TEXT,
    PRIMARY KEY(resource, doc_id)
  );

  CREATE TABLE IF NOT EXISTS personal_memory_revisions(
    doc_key TEXT NOT NULL,
    revision INTEGER NOT NULL,
    content TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT 'owner',
    summary TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(doc_key, revision)
  );

  CREATE TABLE IF NOT EXISTS personal_topics(
    topic_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    current_task_id TEXT,
    previous_task_ids TEXT NOT NULL DEFAULT '[]',
    last_invocation_id TEXT,
    feishu_root_om_id TEXT,
    feishu_omt_id TEXT,
    allow_agent_writes INTEGER NOT NULL DEFAULT 1,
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
  if (
    isSchemaEnsured(db, "personal_agent_v3") &&
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='personal_outcomes'").get()
  ) {
    return;
  }
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  db.exec(PERSONAL_AGENT_SCHEMA);

  const memoryDocCols = tableColumns(db, "personal_memory_docs");
  if (!memoryDocCols.has("verified_at")) {
    db.exec("ALTER TABLE personal_memory_docs ADD COLUMN verified_at TEXT");
  }
  if (!memoryDocCols.has("verified_by")) {
    db.exec("ALTER TABLE personal_memory_docs ADD COLUMN verified_by TEXT");
  }

  const topicCols = tableColumns(db, "personal_topics");
  if (!topicCols.has("feishu_root_om_id")) {
    db.exec("ALTER TABLE personal_topics ADD COLUMN feishu_root_om_id TEXT");
  }
  if (!topicCols.has("feishu_omt_id")) {
    db.exec("ALTER TABLE personal_topics ADD COLUMN feishu_omt_id TEXT");
  }
  if (!topicCols.has("allow_agent_writes")) {
    db.exec("ALTER TABLE personal_topics ADD COLUMN allow_agent_writes INTEGER NOT NULL DEFAULT 1");
    db.exec(`
      UPDATE personal_topics
      SET allow_agent_writes = 0
      WHERE topic_id IN (
        SELECT doc_id FROM personal_memory_docs
        WHERE resource = 'topics' AND agent_writes = 'disabled'
      )
    `);
  }

  const revisionCols = tableColumns(db, "personal_memory_revisions");
  if (!revisionCols.has("actor")) {
    db.exec("ALTER TABLE personal_memory_revisions ADD COLUMN actor TEXT NOT NULL DEFAULT 'owner'");
  }
  if (!revisionCols.has("summary")) {
    db.exec("ALTER TABLE personal_memory_revisions ADD COLUMN summary TEXT NOT NULL DEFAULT ''");
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS personal_topics_feishu_root_om_idx
      ON personal_topics(feishu_root_om_id);
    CREATE INDEX IF NOT EXISTS personal_topics_feishu_omt_idx
      ON personal_topics(feishu_omt_id);
    CREATE INDEX IF NOT EXISTS personal_memory_revisions_lookup_idx
      ON personal_memory_revisions(doc_key, revision DESC);
  `);
  markSchemaEnsured(db, "personal_agent_v3");
}

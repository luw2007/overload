import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { ensureMgmtSchema } from "../manage/schema";
import {
  getPersistentDbLease,
  isSchemaEnsured,
  markSchemaEnsured,
  migrateLegacyOrchestratorDbIfPresent,
  openSqliteDb,
  resolveControlDbPath,
} from "../shared/sqlite";
import { ensureRootProblem, rootProblemId } from "./context-pool";
import { ensureContextReducerSchema } from "./context-reducer";
import { ensureOutbox } from "./outbox";
import { attentionFrom, tableExists } from "./store-helpers";
import { deriveAttentionMaterialInputs, projectAttentionMaterialLocked } from "./attention-material";
import { ensureOrchestratorExecutionSchemaLocked, migrateCheckResultsKey } from "./task-store";
import type { StaleAttentionBody, WaitConflictBody } from "./types";

export class ControlError extends Error {
  constructor(
    public readonly code: "not_found" | "conflict" | "invalid" | "blocked" | "forbidden",
    message: string,
    public readonly details?: StaleAttentionBody | WaitConflictBody,
  ) { super(message); this.name = "ControlError"; }
}

export const CONTROL_SCHEMA_VERSION = 13;
export const CONTROL_SCHEMA = `
CREATE TABLE IF NOT EXISTS control_schema_meta(
  id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, migrated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS control_works(
  work_id TEXT PRIMARY KEY,title TEXT NOT NULL,source TEXT NOT NULL,source_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('candidate','active','stopped','completed')),
  revision INTEGER NOT NULL,contract TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS control_works_source ON control_works(source,source_id) WHERE source_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS control_contract_revisions(
  work_id TEXT NOT NULL,revision INTEGER NOT NULL,contract TEXT NOT NULL,reason TEXT NOT NULL,created_at INTEGER NOT NULL,
  PRIMARY KEY(work_id,revision)
);
CREATE TABLE IF NOT EXISTS control_attention(
  item_id TEXT PRIMARY KEY,work_id TEXT NOT NULL,revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','applying','resolved','superseded')),
  effect_state TEXT NOT NULL CHECK(effect_state IN ('not_started','applying','succeeded','failed','unknown')),effect_detail TEXT,
  urgency TEXT NOT NULL CHECK(urgency IN ('now','inbox')),conclusion TEXT NOT NULL,trigger TEXT NOT NULL,
  impact TEXT NOT NULL,recommendation TEXT,options TEXT NOT NULL,owner TEXT NOT NULL,expires_at INTEGER,
  defer_until INTEGER,acknowledged_at INTEGER,source_link TEXT,approval_id TEXT,consumer_owner TEXT,
  contract_revision INTEGER NOT NULL,decision_mode TEXT NOT NULL CHECK(decision_mode IN ('human_only','scoped_auto')),
  evidence TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS control_attention_work ON control_attention(work_id,state,updated_at);
CREATE INDEX IF NOT EXISTS control_attention_state_updated ON control_attention(state,updated_at DESC,item_id ASC);
CREATE INDEX IF NOT EXISTS control_attention_effect_state ON control_attention(effect_state,updated_at DESC,item_id ASC);
CREATE TABLE IF NOT EXISTS control_attention_events(
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,item_id TEXT NOT NULL,revision INTEGER NOT NULL,
  kind TEXT NOT NULL,detail TEXT NOT NULL,created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS control_feedback(
  item_id TEXT NOT NULL,revision INTEGER NOT NULL,useful INTEGER NOT NULL,reason TEXT,created_at INTEGER NOT NULL,
  PRIMARY KEY(item_id,revision)
);
CREATE TABLE IF NOT EXISTS control_redirects(
  work_id TEXT NOT NULL,revision INTEGER NOT NULL,reason TEXT NOT NULL,affected_work_ids TEXT NOT NULL,
  action TEXT NOT NULL,evidence TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(work_id,revision)
);`;

const CONTROL_V6_SCHEMA = `
CREATE TABLE IF NOT EXISTS control_attention_material (
  item_id TEXT PRIMARY KEY,
  material_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation >= 1),
  inputs TEXT NOT NULL,
  computed_at INTEGER NOT NULL,
  FOREIGN KEY(item_id) REFERENCES control_attention(item_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS control_attention_material_key
  ON control_attention_material(material_key);

CREATE TABLE IF NOT EXISTS control_notifications (
  notification_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  material_key TEXT NOT NULL,
  threshold TEXT NOT NULL CHECK(threshold IN ('new_now','material_change','expires_soon','expired')),
  channel TEXT NOT NULL CHECK(channel IN ('macos','feishu')),
  outcome TEXT NOT NULL CHECK(outcome IN ('shadowed','pending','sent','failed','unknown','suppressed')),
  owner_epoch TEXT NOT NULL,
  work_id TEXT,
  item_id TEXT,
  item_revision INTEGER,
  approval_id TEXT,
  receipt_id TEXT,
  outbox_event_id TEXT,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('attention','legacy_q1','legacy_hung')),
  source_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
  next_attempt_at INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  attempted_at INTEGER,
  completed_at INTEGER,
  UNIQUE(subject, material_key, threshold, owner_epoch)
);
CREATE INDEX IF NOT EXISTS control_notifications_due
  ON control_notifications(outcome, next_attempt_at, created_at);
CREATE INDEX IF NOT EXISTS control_notifications_item
  ON control_notifications(item_id, item_revision, created_at);

CREATE TABLE IF NOT EXISTS control_notification_shadow (
  comparison_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  material_key TEXT NOT NULL,
  threshold TEXT NOT NULL,
  legacy_would_send INTEGER NOT NULL CHECK(legacy_would_send IN (0,1)),
  candidate_would_send INTEGER NOT NULL CHECK(candidate_would_send IN (0,1)),
  legacy_reason TEXT NOT NULL,
  candidate_reason TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('attention','legacy_q1','legacy_hung')),
  source_id TEXT NOT NULL,
  item_id TEXT,
  item_revision INTEGER,
  compared_at INTEGER NOT NULL,
  UNIQUE(subject, material_key, threshold)
);`;

// 上下文对象池（T1）：建表顺序按外键依赖 problems → objects → versions → problem_objects → pins → shares。
// 全部 CREATE TABLE IF NOT EXISTS，不 ALTER 旧表；外键需 PRAGMA foreign_keys=ON。
export const CONTEXT_SCHEMA = `
CREATE TABLE IF NOT EXISTS control_context_problems(
  problem_id         TEXT PRIMARY KEY,
  work_id            TEXT NOT NULL,
  parent_problem_id  TEXT,
  root_problem_id    TEXT NOT NULL,
  title              TEXT NOT NULL,
  state              TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','resolved','superseded')),
  revision           INTEGER NOT NULL DEFAULT 1,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  CHECK (parent_problem_id IS NULL OR parent_problem_id != problem_id),
  FOREIGN KEY (parent_problem_id) REFERENCES control_context_problems(problem_id)
);
CREATE INDEX IF NOT EXISTS idx_context_problems_work ON control_context_problems(work_id, root_problem_id);
CREATE TABLE IF NOT EXISTS control_context_objects(
  object_id              TEXT PRIMARY KEY,
  work_id                TEXT NOT NULL,
  primary_problem_id     TEXT,
  ctype                  TEXT NOT NULL CHECK (ctype IN ('objective','constraints','fact','decision','artifact','scene')),
  fact_subtype           TEXT CHECK (fact_subtype IS NULL OR fact_subtype IN ('code_state','test_result','external_state','observation_evidence')),
  revision               INTEGER NOT NULL DEFAULT 1,
  purged_at              TEXT,
  tombstone_reason       TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  CHECK (ctype != 'fact' OR fact_subtype IS NOT NULL),
  CHECK (ctype = 'fact' OR fact_subtype IS NULL),
  CHECK (purged_at IS NULL OR tombstone_reason IS NOT NULL),
  FOREIGN KEY (primary_problem_id) REFERENCES control_context_problems(problem_id)
);
CREATE TABLE IF NOT EXISTS control_context_object_versions(
  object_id              TEXT NOT NULL,
  revision               INTEGER NOT NULL,
  reference              TEXT NOT NULL,
  source_type            TEXT NOT NULL,
  sensitivity            TEXT NOT NULL DEFAULT 'unknown' CHECK (sensitivity IN ('unknown','clean','suspected','confirmed_secret')),
  shareable              INTEGER NOT NULL DEFAULT 0,
  expires_at             INTEGER,
  staleness_ms           INTEGER,
  collected_at           INTEGER,
  derived_from           TEXT,
  summary_short          TEXT,
  summary_long           TEXT,
  content_hash           TEXT NOT NULL,
  created_at             INTEGER NOT NULL,
  PRIMARY KEY (object_id, revision),
  FOREIGN KEY (object_id) REFERENCES control_context_objects(object_id)
);
CREATE TABLE IF NOT EXISTS control_context_problem_objects(
  problem_id         TEXT NOT NULL,
  object_id          TEXT NOT NULL,
  revision           INTEGER NOT NULL,
  role               TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  PRIMARY KEY (problem_id, object_id, role),
  FOREIGN KEY (problem_id) REFERENCES control_context_problems(problem_id),
  FOREIGN KEY (object_id, revision) REFERENCES control_context_object_versions(object_id, revision)
);
CREATE TABLE IF NOT EXISTS control_context_pins(
  pin_id             TEXT PRIMARY KEY,
  object_id          TEXT NOT NULL,
  revision           INTEGER NOT NULL,
  pinned_by          TEXT NOT NULL,
  purpose            TEXT NOT NULL CHECK (purpose IN ('decision_evidence','recovery_checkpoint','other')),
  expires_at         INTEGER,
  created_at         INTEGER NOT NULL,
  FOREIGN KEY (object_id, revision) REFERENCES control_context_object_versions(object_id, revision)
);
CREATE TABLE IF NOT EXISTS control_context_shares(
  share_id           TEXT PRIMARY KEY,
  object_id          TEXT NOT NULL,
  revision           INTEGER NOT NULL,
  shared_with_work   TEXT NOT NULL,
  granted_by         TEXT NOT NULL,
  granted_at         INTEGER NOT NULL,
  UNIQUE (object_id, revision, shared_with_work),
  FOREIGN KEY (object_id, revision) REFERENCES control_context_object_versions(object_id, revision)
);`;

/** v7 (Phase B §3.2): canonical wait + prerequisite-edge DDL, verbatim from the frozen contract. */
const CONTROL_V7_SCHEMA = `
CREATE TABLE IF NOT EXISTS control_waits (
  wait_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  item_id TEXT NOT NULL,

  condition_kind TEXT NOT NULL
    CHECK (condition_kind IN ('github_pr_merged','check_new_result','work_completed')),
  condition_json TEXT NOT NULL,
  source_identity TEXT NOT NULL,
  source_identity_hash TEXT NOT NULL,
  baseline_json TEXT NOT NULL,
  baseline_established_at INTEGER NOT NULL,
  baseline_generation INTEGER NOT NULL CHECK (baseline_generation >= 0),
  source_generation INTEGER NOT NULL CHECK (source_generation >= baseline_generation),

  observed_json TEXT,
  observed_fingerprint TEXT,
  observed_generation INTEGER NOT NULL DEFAULT 0 CHECK (observed_generation >= 0),
  unchanged_count INTEGER NOT NULL DEFAULT 0 CHECK (unchanged_count >= 0),
  last_observed_at INTEGER,
  last_confirmed_at INTEGER,
  state TEXT NOT NULL DEFAULT 'watching'
    CHECK (state IN ('watching','ready','unavailable','expired','cancelled')),
  state_reason TEXT,
  ready_at INTEGER,
  ready_observation_fingerprint TEXT,

  deadline_at INTEGER NOT NULL,
  next_check_at INTEGER,
  transient_failures INTEGER NOT NULL DEFAULT 0 CHECK (transient_failures >= 0),
  transient_budget INTEGER NOT NULL DEFAULT 3 CHECK (transient_budget BETWEEN 1 AND 3),
  last_error_kind TEXT
    CHECK (last_error_kind IS NULL OR last_error_kind IN
      ('transient','rate_limited','permission_denied','unsupported_provider',
       'configuration','invalid_response','identity_mismatch','source_missing','unknown')),
  last_error_detail TEXT,
  retry_after_at INTEGER,

  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  actor TEXT NOT NULL,
  decision_owner TEXT NOT NULL,
  disposition TEXT NOT NULL
    CHECK (disposition IN ('redecide','authorized_resume')),
  authorization_json TEXT,

  disposition_state TEXT
    CHECK (disposition_state IS NULL OR disposition_state IN
      ('pending','redecision_recorded','dispatching','dispatched',
       'effect_succeeded','effect_failed','effect_unknown')),
  disposition_claim_id TEXT,
  dispatch_id TEXT,
  disposition_detail TEXT,
  disposition_at INTEGER,
  effect_observed_at INTEGER,

  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,

  FOREIGN KEY (work_id) REFERENCES control_works(work_id),
  FOREIGN KEY (item_id) REFERENCES control_attention(item_id),
  CHECK (json_valid(condition_json)),
  CHECK (json_valid(source_identity)),
  CHECK (json_valid(baseline_json)),
  CHECK (observed_json IS NULL OR json_valid(observed_json)),
  CHECK (deadline_at > created_at),
  CHECK (next_check_at IS NULL OR (next_check_at >= created_at AND next_check_at < deadline_at)),
  CHECK (baseline_established_at <= created_at),
  CHECK (last_observed_at IS NULL OR last_observed_at >= baseline_established_at),
  CHECK (last_confirmed_at IS NULL OR last_confirmed_at >= baseline_established_at),
  CHECK (last_confirmed_at IS NULL OR last_observed_at IS NOT NULL),
  CHECK (ready_at IS NULL OR ready_at >= created_at),
  CHECK (retry_after_at IS NULL OR retry_after_at <= deadline_at),
  CHECK (length(wait_id) > 0 AND length(work_id) > 0 AND length(item_id) > 0),
  CHECK (length(source_identity_hash) = 64),
  CHECK (length(actor) > 0 AND length(decision_owner) > 0),
  CHECK (state_reason IS NULL OR length(state_reason) <= 500),
  CHECK (last_error_detail IS NULL OR length(last_error_detail) <= 2000),
  CHECK ((disposition='redecide' AND authorization_json IS NULL) OR
         (disposition='authorized_resume' AND authorization_json IS NOT NULL)),
  CHECK (authorization_json IS NULL OR json_valid(authorization_json)),
  CHECK (disposition_detail IS NULL OR json_valid(disposition_detail)),
  CHECK ((state='ready' AND ready_at IS NOT NULL AND
          ready_observation_fingerprint IS NOT NULL AND next_check_at IS NULL) OR
         (state<>'ready' AND ready_at IS NULL AND
          ready_observation_fingerprint IS NULL)),
  CHECK ((state='watching' AND next_check_at IS NOT NULL) OR
         (state<>'watching' AND next_check_at IS NULL)),
  CHECK ((state IN ('watching','cancelled') AND disposition_state IS NULL) OR
         (state IN ('ready','unavailable','expired') AND disposition_state IS NOT NULL)),
  CHECK (state='ready' OR disposition_state NOT IN
         ('dispatching','dispatched','effect_succeeded','effect_failed','effect_unknown')),
  CHECK ((disposition_state IN ('dispatching','dispatched','effect_succeeded',
          'effect_failed','effect_unknown') AND disposition_claim_id IS NOT NULL
          AND dispatch_id IS NOT NULL) OR
         (disposition_state IS NULL OR disposition_state IN ('pending','redecision_recorded'))),
  CHECK (disposition_at IS NULL OR disposition_at >= created_at),
  CHECK (effect_observed_at IS NULL OR effect_observed_at >= created_at),
  CHECK (disposition_state <> 'redecision_recorded' OR disposition_at IS NOT NULL),
  CHECK (disposition_state NOT IN ('effect_succeeded','effect_failed','effect_unknown')
         OR effect_observed_at IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS control_waits_exact_unsettled
  ON control_waits(work_id, item_id, condition_kind, source_identity_hash)
  WHERE state='watching' OR disposition_state IN ('pending','dispatching','dispatched','effect_failed','effect_unknown');

CREATE INDEX IF NOT EXISTS control_waits_due
  ON control_waits(next_check_at, wait_id)
  WHERE state='watching';

CREATE INDEX IF NOT EXISTS control_waits_item
  ON control_waits(item_id, updated_at DESC, wait_id DESC);

CREATE INDEX IF NOT EXISTS control_waits_work
  ON control_waits(work_id, updated_at DESC, wait_id DESC);

CREATE TABLE IF NOT EXISTS control_work_dependencies (
  work_id TEXT NOT NULL,
  prerequisite_work_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','revoked')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (work_id, prerequisite_work_id),
  FOREIGN KEY (work_id) REFERENCES control_works(work_id),
  FOREIGN KEY (prerequisite_work_id) REFERENCES control_works(work_id),
  CHECK (work_id <> prerequisite_work_id)
);

CREATE INDEX IF NOT EXISTS control_work_dependencies_prerequisite
  ON control_work_dependencies(prerequisite_work_id, state, work_id);
`;

const CONTROL_V9_SCHEMA = `
CREATE TABLE IF NOT EXISTS control_context_ingest_leases(
  spool_key TEXT PRIMARY KEY,
  owner_token TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);`;

function controlSchemaVersion(db:Database):number {
  const exists=db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='control_schema_meta'").get();
  if(!exists)return 0;
  const version=(db.query("SELECT version FROM control_schema_meta WHERE id=1").get() as {version:number}|null)?.version;
  if(version===undefined||!Number.isSafeInteger(version)||version<1)throw new ControlError("blocked","invalid control schema version");
  return version;
}
function databasePath(db:Database):string|null {
  const row=(db.query("PRAGMA database_list").all() as Array<{name:string;file:string}>).find(entry=>entry.name==="main");
  return row?.file&&row.file!==":memory:"?row.file:null;
}
function backupForDestructiveMigration(db:Database,from:number,to:number):string|null {
  const path=databasePath(db);if(!path)return null;
  const backup=`${path}.control-v${from}-to-v${to}-${Date.now()}.bak`;db.query("VACUUM INTO ?").run(backup);chmodSync(backup,0o600);return backup;
}
type ControlMigration={to:number;destructive:boolean;apply(db:Database):void};
const CONTROL_MIGRATIONS:ControlMigration[]=[
  {to:1,destructive:false,apply(db){db.exec(CONTROL_SCHEMA);ensureOutbox(db);db.query("INSERT INTO control_schema_meta(id,version,migrated_at) VALUES (1,?,?)").run(1,Date.now());}},
  {to:2,destructive:false,apply(db){ensureMgmtSchema(db);db.query("UPDATE control_schema_meta SET version=?,migrated_at=? WHERE id=1").run(2,Date.now());}},
  // v3 is the context schema; it also carries effect_detail (why an effect ended the way it did) so both
  // lineages' v3 shapes converge. Both steps are idempotent.
  {to:3,destructive:false,apply(db){db.exec(CONTEXT_SCHEMA);if(!(db.query("PRAGMA table_info(control_attention)").all() as Array<{name:string}>).some(column=>column.name==="effect_detail"))db.exec("ALTER TABLE control_attention ADD COLUMN effect_detail TEXT");db.query("UPDATE control_schema_meta SET version=?,migrated_at=? WHERE id=1").run(3,Date.now());}},
  // The coordinator lineage stamped v3 for effect_detail alone, so such a DB never ran CONTEXT_SCHEMA; replay it (idempotent).
  {to:4,destructive:false,apply(db){db.exec(CONTEXT_SCHEMA);ensureContextReducerSchema(db);db.query("UPDATE control_schema_meta SET version=?,migrated_at=? WHERE id=1").run(4,Date.now());}},
  // v5 回填：collector 无状态、redirectWork 可复活任意状态 work、orchestrator 无条件注入 rootProblemId，
  // 因此全部 work（含 candidate/stopped/completed）都必须有根 problem。这里直接执行迁移内部 SQL，
  // 不能调用公开的 ensureRootProblem：公开 helper 会再次 ensureControlSchema，并把同一连接先推进到 v6。
  {to:5,destructive:false,apply(db){
    const rows=db.query("SELECT work_id FROM control_works").all() as {work_id:string}[];const now=Date.now();
    const existing=db.query("SELECT 1 FROM control_context_problems WHERE work_id=? AND parent_problem_id IS NULL");
    const insert=db.query("INSERT INTO control_context_problems(problem_id,work_id,parent_problem_id,root_problem_id,title,state,revision,created_at,updated_at) VALUES (?,?,NULL,?,?,'open',1,?,?)");
    for(const row of rows){if(existing.get(row.work_id))continue;const rootId=rootProblemId(row.work_id);insert.run(rootId,row.work_id,rootId,"root",now,now);}
    db.query("UPDATE control_schema_meta SET version=?,migrated_at=? WHERE id=1").run(5,Date.now());}},
  {to:6,destructive:false,apply(db){db.exec(CONTROL_V6_SCHEMA);backfillOpenAttentionMaterialLocked(db,Date.now());db.query("UPDATE control_schema_meta SET version=?,migrated_at=? WHERE id=1").run(6,Date.now());}},
  // v7 additive only: wait + prerequisite-edge tables; no backfill, no waits, no recovery.
  {to:7,destructive:false,apply(db){db.exec(CONTROL_V7_SCHEMA);db.query("UPDATE control_schema_meta SET version=?,migrated_at=? WHERE id=1").run(7,Date.now());}},
  // The public lineage reached v7 without effect_detail; converge both lineages on one shape.
  {to:8,destructive:false,apply(db){if(!(db.query("PRAGMA table_info(control_attention)").all() as Array<{name:string}>).some(column=>column.name==="effect_detail"))db.exec("ALTER TABLE control_attention ADD COLUMN effect_detail TEXT");db.query("UPDATE control_schema_meta SET version=?,migrated_at=? WHERE id=1").run(8,Date.now());}},
  // v9 additive only: durable spool-pass ownership prevents concurrent importers from reading or renaming one segment.
  {to:9,destructive:false,apply(db){db.exec(CONTROL_V9_SCHEMA);db.query("UPDATE control_schema_meta SET version=?,migrated_at=? WHERE id=1").run(9,Date.now());}},
  // v10 additive only: keyset pagination and state/effect filtering indexes
  {to:10,destructive:false,apply(db){
    db.exec(`
      CREATE INDEX IF NOT EXISTS control_attention_state_updated ON control_attention(state,updated_at DESC,item_id ASC);
      CREATE INDEX IF NOT EXISTS control_attention_effect_state ON control_attention(effect_state,updated_at DESC,item_id ASC);
      CREATE INDEX IF NOT EXISTS control_attention_unverified_effect ON control_attention(updated_at DESC,item_id ASC)
        WHERE effect_state='succeeded' AND (json_type(evidence,'$.effect_verified_at') IS NULL OR json_type(evidence,'$.effect_verified_at') NOT IN ('integer','real'));
      CREATE INDEX IF NOT EXISTS control_attention_approval ON control_attention(consumer_owner,approval_id);
    `);
    db.query("UPDATE control_schema_meta SET version=?,migrated_at=? WHERE id=1").run(10,Date.now());
  }},
  {to:11,destructive:false,apply(db){
    db.exec("CREATE INDEX IF NOT EXISTS control_attention_done_updated ON control_attention(updated_at DESC,item_id ASC) WHERE state IN ('resolved','superseded')");
    db.query("UPDATE control_schema_meta SET version=?,migrated_at=? WHERE id=1").run(11,Date.now());
  }},
  {to:12,destructive:false,apply(db){
    const workCols=(db.query("PRAGMA table_info(control_works)").all() as Array<{name:string}>).map(c=>c.name);
    for(const [col,def] of [
      ["parent_work_id","TEXT"],
      ["authority","TEXT NOT NULL DEFAULT 'owner_instruction'"],
      ["origin_json","TEXT"],
      ["priority","INTEGER NOT NULL DEFAULT 3"],
      ["dedupe_key","TEXT"],
      ["attempt_count","INTEGER NOT NULL DEFAULT 0"],
      ["next_run_at","INTEGER"],
      ["goal_digest","TEXT"],
    ] as const){
      if(!workCols.includes(col))db.exec(`ALTER TABLE control_works ADD COLUMN ${col} ${def}`);
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS control_works_dedupe ON control_works(dedupe_key) WHERE dedupe_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS control_works_parent ON control_works(parent_work_id) WHERE parent_work_id IS NOT NULL;
    `);
    ensureOrchestratorExecutionSchemaLocked(db);
    db.query("UPDATE control_schema_meta SET version=?,migrated_at=? WHERE id=1").run(12,Date.now());
  }},
  // v13 additive only: write-ahead dispatch_attempts ledger for frozen payload & inherited unknown lock.
  {to:13,destructive:false,apply(db){
    db.exec(`
      CREATE TABLE IF NOT EXISTS dispatch_attempts(
        attempt_id TEXT PRIMARY KEY,
        attention_item_id TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        canonical_target TEXT NOT NULL,
        frozen_payload_json TEXT NOT NULL CHECK(json_valid(frozen_payload_json)),
        frozen_payload_hash TEXT NOT NULL CHECK(length(frozen_payload_hash) = 64),
        effect_state TEXT NOT NULL CHECK(effect_state IN ('applying','confirmed','none','unknown')),
        inherited_unknown_from_id TEXT REFERENCES dispatch_attempts(attempt_id),
        external_msg_id TEXT,
        error_detail TEXT,
        started_at INTEGER NOT NULL,
        settled_at INTEGER,
        resolved_by_check_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS dispatch_attempts_target_hash
        ON dispatch_attempts(canonical_target, frozen_payload_hash, effect_state, started_at DESC);
      CREATE INDEX IF NOT EXISTS dispatch_attempts_attention
        ON dispatch_attempts(attention_item_id, started_at DESC)
        WHERE attention_item_id IS NOT NULL;
    `);
    db.query("UPDATE control_schema_meta SET version=?,migrated_at=? WHERE id=1").run(13,Date.now());
  }},
];
export function ensureControlSchema(db: Database): void {
  const version=controlSchemaVersion(db);
  if(version>CONTROL_SCHEMA_VERSION)throw new ControlError("blocked",`control schema version ${version} is newer than supported ${CONTROL_SCHEMA_VERSION}`);
  if(version===CONTROL_SCHEMA_VERSION){
    backfillOpenAttentionMaterial(db);
    markSchemaEnsured(db,"control");
    return;
  }
  migrateCheckResultsKey(db);
  for(const migration of CONTROL_MIGRATIONS.filter(entry=>entry.to>version)){
    if(migration.destructive)backupForDestructiveMigration(db,migration.to-1,migration.to);
    const tx=db.transaction(()=>{const current=controlSchemaVersion(db);if(current!==migration.to-1)throw new ControlError("conflict",`control schema changed during migration: ${current}`);migration.apply(db);});tx.immediate();
  }
  markSchemaEnsured(db,"control");
}

export function backfillOpenAttentionMaterialLocked(db: Database, now: number): void {
  const select = db.query(`SELECT a.* FROM control_attention a
    LEFT JOIN control_attention_material m ON m.item_id=a.item_id
    WHERE a.state='open' AND m.item_id IS NULL ORDER BY a.created_at,a.item_id LIMIT 100`);
  while (true) {
    const rows = select.all() as Record<string, unknown>[];
    if (rows.length === 0) break;
    for (const row of rows) {
      const item = attentionFrom(row);
      projectAttentionMaterialLocked(db, item, deriveAttentionMaterialInputs(db, item, now), now);
    }
  }
}

/** Reopen repair for open attention items without projected material. Steady state has none (upsertAttention and wait
 *  re-decision project material in their own transaction; v6 backfilled history), so a cheap read-only EXISTS probe
 *  gates it: pure reads never contend for the writer lock. The locked pass re-selects, so a racing writer is harmless. */
export function backfillOpenAttentionMaterial(db: Database, now = Date.now()): void {
  if (!tableExists(db, "control_attention_material")) return;
  const missing = db.query(`SELECT EXISTS(SELECT 1 FROM control_attention a
    LEFT JOIN control_attention_material m ON m.item_id=a.item_id
    WHERE a.state='open' AND m.item_id IS NULL) AS missing`).get() as { missing: number };
  if (!missing.missing) return;
  const tx = db.transaction(() => backfillOpenAttentionMaterialLocked(db, now));
  tx.immediate();
}

export function openControl(path?: string | null): Database {
  const resolved = resolveControlDbPath(path, { caller: "openControl" });
  const leased = getPersistentDbLease(resolved);
  if (leased) {
    ensureControlSchema(leased);
    return leased;
  }
  const db = openSqliteDb(resolved, { caller: "openControl", skipChmod: true });
  ensureControlSchema(db);
  migrateLegacyOrchestratorDbIfPresent(db, resolved);
  if (resolved !== ":memory:") {
    try { chmodSync(resolved, 0o600); } catch { db.close(); throw new ControlError("blocked", `cannot secure control database: ${resolved}`); }
  }
  return db;
}

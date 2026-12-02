import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { tableColumns, tableExists } from "../shared/sqlite-helpers";

export type ConsumerOwner = "extension" | "orchestrator" | "proactive";

export interface GateTargetRecord {
  consumerOwner: ConsumerOwner;
  approvalId: string;
  stableId?: string;
  requestUid?: string;
  targetVersion: string;
  gateEpoch: number;
  question: string;
  options: string[];
  effect: string;
  scope: Record<string, unknown>;
  scopeFingerprint?: string;
  evidence: Record<string, unknown>;
  evidenceHash: string;
  expiresAt: number;
  state: "active" | "consumed" | "closed";
  workId?: string;
  contractRevision?: number;
  decisionMode?: "human_only" | "scoped_auto";
  toolCallId?: string;
  attemptId?: string;
}

export interface GateMaterialInput {
  effect: string;
  options: readonly string[];
  scope: Record<string, unknown>;
  scopeFingerprint?: string;
  evidence: Record<string, unknown>;
  toolCallId?: string;
}

export interface GateAnswerOptions {
  expectedTargetVersion?: string;
  expectedGateEpoch?: number;
}

export type WriteGateAnswerResult =
  | { ok: true; gateEpoch: number; targetVersion: string }
  | { ok: false; reason: string; currentGateEpoch?: number; currentTargetVersion?: string };

export interface GateReceiptRecord {
  receiptId: string;
  consumerOwner: ConsumerOwner;
  approvalId: string;
  targetVersion: string;
  answer: string;
  actor: string;
  attemptId: string | null;
  consumedAt: number;
  appliedAt: number | null;
  outcome: string | null;
  externalMessageId: string | null;
  recalledAt: string | null;
  recallActor: string | null;
}

export interface ExternalMessageReceipt {
  readonly receiptId: string | null;
  readonly consumerOwner: ConsumerOwner | null;
  readonly approvalId: string | null;
  readonly externalMessageId: string;
  readonly recalledAt: string | null;
  readonly recallActor: string | null;
}

export interface RecordExternalMessageReceiptInput {
  readonly receiptId?: string;
  readonly consumerOwner?: ConsumerOwner;
  readonly approvalId?: string;
  readonly externalMessageId: string;
  readonly nowIso?: string;
}

export interface MarkExternalMessageRecalledInput {
  readonly externalMessageId?: string;
  readonly receiptId?: string;
  readonly consumerOwner?: ConsumerOwner;
  readonly approvalId?: string;
  readonly actor?: string;
  readonly recallActor?: string;
  readonly recalledAt?: string;
}

export type MarkExternalMessageRecalledResult =
  | { readonly ok: true; readonly receipt: ExternalMessageReceipt }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "already_recalled" | "missing_external_message_id" | "invalid_input";
      readonly receipt?: ExternalMessageReceipt;
    };

export const DECISION_BOT_CORE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS answers(
    approval_id TEXT PRIMARY KEY,
    answer TEXT NOT NULL,
    actor TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS approval_targets(
    consumer_owner TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    stable_id TEXT,
    request_uid TEXT,
    target_version TEXT NOT NULL,
    gate_epoch INTEGER NOT NULL DEFAULT 1,
    question TEXT NOT NULL,
    options TEXT NOT NULL,
    effect TEXT NOT NULL,
    scope TEXT NOT NULL,
    evidence TEXT NOT NULL,
    evidence_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'active',
    consumed_at INTEGER,
    outcome TEXT,
    PRIMARY KEY(consumer_owner, approval_id)
  );
  CREATE TABLE IF NOT EXISTS answer_metadata(
    approval_id TEXT PRIMARY KEY,
    consumer_owner TEXT,
    provenance TEXT,
    target_version TEXT,
    gate_epoch INTEGER
  );
  CREATE TABLE IF NOT EXISTS bot_identity(
    id INTEGER PRIMARY KEY CHECK(id=1),
    bot_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_control(
    id INTEGER PRIMARY KEY CHECK(id=1),
    disabled INTEGER NOT NULL DEFAULT 0,
    changed_at INTEGER NOT NULL,
    reason TEXT
  );
  CREATE TABLE IF NOT EXISTS bot_attempts(
    attempt_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    consumer_owner TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    target_version TEXT NOT NULL,
    owner_token TEXT NOT NULL,
    lease_expires_at INTEGER NOT NULL,
    policy_hash TEXT NOT NULL,
    evidence_hash TEXT NOT NULL,
    state TEXT NOT NULL,
    reason TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS bot_attempt_once
    ON bot_attempts(consumer_owner, approval_id, target_version);
  CREATE TABLE IF NOT EXISTS bot_proposals(
    attempt_id TEXT PRIMARY KEY,
    consumer_owner TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    target_version TEXT NOT NULL,
    action TEXT NOT NULL,
    answer TEXT,
    reason TEXT NOT NULL,
    evidence_refs TEXT NOT NULL,
    policy_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    invalidated_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS decision_receipts(
    receipt_id TEXT PRIMARY KEY,
    consumer_owner TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    target_version TEXT NOT NULL,
    answer TEXT NOT NULL,
    actor TEXT NOT NULL,
    attempt_id TEXT,
    consumed_at INTEGER NOT NULL,
    applied_at INTEGER,
    outcome TEXT,
    external_message_id TEXT,
    recalled_at TEXT,
    recall_actor TEXT,
    UNIQUE(consumer_owner, approval_id, target_version)
  );
  CREATE TABLE IF NOT EXISTS receipt_effect_observations(
    receipt_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    attempt_id TEXT,
    state TEXT NOT NULL,
    evidence TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    PRIMARY KEY(receipt_id, tool_call_id),
    FOREIGN KEY(receipt_id) REFERENCES decision_receipts(receipt_id)
  );
  CREATE TABLE IF NOT EXISTS policy_candidates(
    candidate_id TEXT PRIMARY KEY,
    rule_json TEXT NOT NULL,
    scope_hash TEXT NOT NULL,
    sample_count INTEGER NOT NULL DEFAULT 0,
    approved_by TEXT,
    approved_at INTEGER,
    observation_until INTEGER,
    enabled_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS policy_candidate_samples(
    candidate_id TEXT NOT NULL,
    receipt_id TEXT NOT NULL,
    evaluated_at INTEGER,
    matched INTEGER,
    PRIMARY KEY(candidate_id, receipt_id),
    FOREIGN KEY(candidate_id) REFERENCES policy_candidates(candidate_id),
    FOREIGN KEY(receipt_id) REFERENCES decision_receipts(receipt_id)
  );
  CREATE TABLE IF NOT EXISTS policy_rule_state(
    operation_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    disabled INTEGER NOT NULL DEFAULT 0,
    disabled_by TEXT,
    disabled_reason TEXT,
    disabled_at INTEGER,
    changed_by TEXT,
    changed_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS policy_rule_events(
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id TEXT NOT NULL,
    source TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    reason TEXT,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS effect_reconcile_cursor(
    id INTEGER PRIMARY KEY CHECK(id=1),
    ingest_seq INTEGER NOT NULL
  );
`;

export function canonicalJsonValue(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonValue).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .filter(k => rec[k] !== undefined)
    .sort()
    .map(k => `${JSON.stringify(k)}:${canonicalJsonValue(rec[k])}`)
    .join(",")}}`;
}

export function sha256Digest(value: unknown): string {
  return createHash("sha256").update(canonicalJsonValue(value)).digest("hex");
}

export function mapReceiptRow(r: Record<string, any>): GateReceiptRecord {
  return {
    receiptId: r.receipt_id,
    consumerOwner: r.consumer_owner,
    approvalId: r.approval_id,
    targetVersion: r.target_version,
    answer: r.answer,
    actor: r.actor,
    attemptId: r.attempt_id ?? null,
    consumedAt: r.consumed_at,
    appliedAt: r.applied_at ?? null,
    outcome: r.outcome ?? null,
    externalMessageId: r.external_message_id ?? null,
    recalledAt: r.recalled_at ?? null,
    recallActor: r.recall_actor ?? null,
  };
}

export function ensureProactiveReceiptColumns(db: Database): void {
  if (!tableExists(db, "proactive_approvals")) return;
  const cols = tableColumns(db, "proactive_approvals");
  for (const [name, def] of [
    ["external_message_id", "TEXT"],
    ["recalled_at", "TEXT"],
    ["recall_actor", "TEXT"],
  ] as const) {
    if (!cols.has(name)) {
      db.exec(`ALTER TABLE proactive_approvals ADD COLUMN ${name} ${def}`);
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS proactive_approvals_ext_msg_idx
      ON proactive_approvals(external_message_id);
  `);
}

/**
 * Idempotently creates/migrates Decision-Bot tables, adding `gate_epoch` on
 * `approval_targets` / `answer_metadata` and outbound recall columns
 * (`external_message_id`, `recalled_at`, `recall_actor`) on `decision_receipts`
 * (and `proactive_approvals` if present).
 */
export function ensureDecisionBotSchema(db: Database): void {
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  db.exec(DECISION_BOT_CORE_SCHEMA);

  const targetCols = tableColumns(db, "approval_targets");
  for (const [name, definition] of [
    ["work_id", "TEXT"],
    ["contract_revision", "INTEGER"],
    ["decision_mode", "TEXT"],
    ["tool_call_id", "TEXT"],
    ["attempt_id", "TEXT"],
    ["scope_fingerprint", "TEXT"],
    ["gate_epoch", "INTEGER NOT NULL DEFAULT 1"],
  ] as const) {
    if (!targetCols.has(name)) {
      db.exec(`ALTER TABLE approval_targets ADD COLUMN ${name} ${definition}`);
    }
  }

  const proposalCols = tableColumns(db, "bot_proposals");
  for (const [name, definition] of [
    ["operation_id", "TEXT"],
    ["rule_id", "TEXT"],
  ] as const) {
    if (!proposalCols.has(name)) {
      db.exec(`ALTER TABLE bot_proposals ADD COLUMN ${name} ${definition}`);
    }
  }

  const metaCols = tableColumns(db, "answer_metadata");
  if (!metaCols.has("target_version")) {
    db.exec("ALTER TABLE answer_metadata ADD COLUMN target_version TEXT");
  }
  if (!metaCols.has("gate_epoch")) {
    db.exec("ALTER TABLE answer_metadata ADD COLUMN gate_epoch INTEGER");
  }

  const answerCols = tableColumns(db, "answers");
  if (answerCols.has("consumer_owner")) {
    db.exec(
      "INSERT OR IGNORE INTO answer_metadata(approval_id,consumer_owner,provenance) SELECT approval_id,consumer_owner,provenance FROM answers",
    );
  }

  const receiptCols = tableColumns(db, "decision_receipts");
  for (const [name, definition] of [
    ["external_message_id", "TEXT"],
    ["recalled_at", "TEXT"],
    ["recall_actor", "TEXT"],
  ] as const) {
    if (!receiptCols.has(name)) {
      db.exec(`ALTER TABLE decision_receipts ADD COLUMN ${name} ${definition}`);
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS decision_receipts_ext_msg_idx
      ON decision_receipts(external_message_id);
  `);

  ensureProactiveReceiptColumns(db);
}

export * from "./gate-epoch";
export * from "./external-receipts";

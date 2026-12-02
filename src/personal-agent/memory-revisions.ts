import type { Database, SQLQueryBindings } from "bun:sqlite";
import { runImmediate } from "../shared/sqlite-helpers";
import {
  mapMemoryDoc,
  parseMemoryDocKey,
  parseRevision,
  SUMMARY_MAX_BYTES,
  utf8Bytes,
  type MemoryActor,
  type MemoryDocRow,
  type MemoryDocument,
} from "./memory-markdown";
import { assertTopicAgentWriteAllowed, TopicWriteLockedError } from "./memory";
import { ensurePersonalAgentSchema } from "./schema";

export const MEMORY_REVISION_HISTORY_LIMIT = 20;

export interface MemoryRevisionSnapshot {
  readonly docKey: string;
  readonly revision: number;
  readonly content: string;
  readonly updatedAt: string;
  readonly actor: string;
  readonly summary: string;
  readonly bytes: number;
}

export interface RollbackMemoryDocInput {
  readonly docKey: string;
  readonly toRevision: number | string;
  readonly expectedRevision?: number | string;
  readonly actor?: MemoryActor;
  readonly summary?: string;
  readonly nowIso?: string;
}

export type RollbackMemoryDocResult =
  | {
      readonly ok: true;
      readonly status: "rolled_back";
      readonly docKey: string;
      readonly revision: number;
      readonly restoredFromRevision: number;
      readonly content: string;
      readonly bytes: number;
      readonly document: MemoryDocument;
    }
  | {
      readonly ok: false;
      readonly status: "conflict";
      readonly docKey: string;
      readonly expectedRevision: number | string;
      readonly currentRevision: number;
      readonly currentContent: string;
      readonly currentSummary: string;
    }
  | {
      readonly ok: false;
      readonly status: "rejected";
      readonly reason:
        | "not_found"
        | "revision_not_found"
        | "invalid_doc_key"
        | "invalid_revision"
        | "too_large"
        | "writes_disabled";
      readonly message: string;
      readonly bytes?: number;
      readonly maxBytes?: number;
    };

interface RevisionRow {
  doc_key: string;
  revision: number;
  content: string;
  updated_at: string;
  actor: string;
  summary: string;
}

function mapRevisionRow(row: RevisionRow): MemoryRevisionSnapshot {
  return {
    docKey: row.doc_key,
    revision: row.revision,
    content: row.content,
    updatedAt: row.updated_at,
    actor: row.actor,
    summary: row.summary,
    bytes: utf8Bytes(row.content),
  };
}

/**
 * Records a document revision snapshot in `personal_memory_revisions` and trims
 * older snapshots beyond `keepLatest` (default 20).
 */
export function recordMemoryRevisionSnapshot(
  db: Database,
  entry: {
    docKey: string;
    revision: number;
    content: string;
    updatedAt: string;
    actor: string;
    summary: string;
  },
  options?: { preserveExisting?: boolean; keepLatest?: number },
): void {
  const keep = Math.max(1, options?.keepLatest ?? MEMORY_REVISION_HISTORY_LIMIT);
  const verb = options?.preserveExisting ? "INSERT OR IGNORE" : "INSERT OR REPLACE";
  db.query(
    `${verb} INTO personal_memory_revisions(doc_key,revision,content,updated_at,actor,summary) VALUES(?,?,?,?,?,?)`,
  ).run(entry.docKey, entry.revision, entry.content, entry.updatedAt, entry.actor, entry.summary);

  db.query(
    `DELETE FROM personal_memory_revisions
     WHERE doc_key=?
       AND revision NOT IN (
         SELECT revision FROM personal_memory_revisions
         WHERE doc_key=?
         ORDER BY revision DESC
         LIMIT ?
       )`,
  ).run(entry.docKey, entry.docKey, keep);
}

/**
 * Lists up to `MEMORY_REVISION_HISTORY_LIMIT` (default 20) stored snapshots for `docKey`,
 * ordered newest-first (`revision DESC`).
 */
export function listMemoryRevisions(
  db: Database,
  docKey: string,
  limit = MEMORY_REVISION_HISTORY_LIMIT,
): MemoryRevisionSnapshot[] {
  ensurePersonalAgentSchema(db);
  const parsed = parseMemoryDocKey(docKey);
  if (!parsed) return [];
  const clamped = Math.max(1, Math.min(limit, MEMORY_REVISION_HISTORY_LIMIT));
  const rows = db
    .query<RevisionRow, SQLQueryBindings[]>(
      "SELECT doc_key,revision,content,updated_at,actor,summary FROM personal_memory_revisions WHERE doc_key=? ORDER BY revision DESC LIMIT ?",
    )
    .all(parsed.docKey, clamped);
  return rows.map(mapRevisionRow);
}

/**
 * Atomically restores `docKey` to the historical `toRevision` content via forward-rolling CAS
 * (`revision = current.revision + 1`) so concurrent writers holding stale revisions never overwrite
 * the rollback, and records the rollback itself as a revision snapshot.
 */
export function rollbackMemoryDoc(
  db: Database,
  input: RollbackMemoryDocInput,
): RollbackMemoryDocResult {
  ensurePersonalAgentSchema(db);
  const parsed = parseMemoryDocKey(input.docKey);
  if (!parsed) {
    return {
      ok: false,
      status: "rejected",
      reason: "invalid_doc_key",
      message: `Invalid memory docKey: ${input.docKey}`,
    };
  }

  const targetRev = parseRevision(input.toRevision);
  if (targetRev === null || targetRev < 1) {
    return {
      ok: false,
      status: "rejected",
      reason: "invalid_revision",
      message: `Invalid target revision: ${String(input.toRevision)}`,
    };
  }

  const actor: MemoryActor = input.actor ?? "owner";
  const nowIso = input.nowIso ?? new Date().toISOString();

  return runImmediate(db, () => {
    if (parsed.resource === "topics") {
      assertTopicAgentWriteAllowed(db, parsed.id, actor);
    }

    const current = db
      .query<MemoryDocRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
      )
      .get(parsed.resource, parsed.id);

    if (!current) {
      return {
        ok: false,
        status: "rejected",
        reason: "not_found",
        message: `Memory document "${parsed.docKey}" not found`,
      };
    }

    if (actor === "agent" && current.agent_writes === "disabled") {
      if (parsed.resource === "topics") {
        throw new TopicWriteLockedError(parsed.id);
      }
      return {
        ok: false,
        status: "rejected",
        reason: "writes_disabled",
        message: `Agent writes are disabled on "${parsed.docKey}"`,
      };
    }

    if (input.expectedRevision !== undefined) {
      const expectedRev = parseRevision(input.expectedRevision);
      if (expectedRev === null || current.revision !== expectedRev) {
        return {
          ok: false,
          status: "conflict",
          docKey: parsed.docKey,
          expectedRevision: input.expectedRevision,
          currentRevision: current.revision,
          currentContent: current.text,
          currentSummary: current.summary,
        };
      }
    }

    const snapshot = db
      .query<RevisionRow, SQLQueryBindings[]>(
        "SELECT doc_key,revision,content,updated_at,actor,summary FROM personal_memory_revisions WHERE doc_key=? AND revision=?",
      )
      .get(parsed.docKey, targetRev);

    if (!snapshot) {
      return {
        ok: false,
        status: "rejected",
        reason: "revision_not_found",
        message: `Revision ${targetRev} not found in history for "${parsed.docKey}"`,
      };
    }

    const restoredBytes = utf8Bytes(snapshot.content);
    if (restoredBytes > current.max_bytes) {
      return {
        ok: false,
        status: "rejected",
        reason: "too_large",
        message: `Snapshot r${targetRev} (${restoredBytes} bytes) exceeds document cap (${current.max_bytes} bytes)`,
        bytes: restoredBytes,
        maxBytes: current.max_bytes,
      };
    }

    recordMemoryRevisionSnapshot(
      db,
      {
        docKey: parsed.docKey,
        revision: current.revision,
        content: current.text,
        updatedAt: current.updated_at,
        actor: "system",
        summary: current.summary,
      },
      { preserveExisting: true },
    );

    const nextRev = current.revision + 1;
    const rollbackSummary = (input.summary ?? `rollback to r${targetRev}`).slice(0, SUMMARY_MAX_BYTES);

    db.query(
      "UPDATE personal_memory_docs SET text=?,summary=?,revision=?,updated_at=? WHERE resource=? AND doc_id=? AND revision=? AND deleted=0",
    ).run(snapshot.content, rollbackSummary, nextRev, nowIso, parsed.resource, parsed.id, current.revision);

    recordMemoryRevisionSnapshot(db, {
      docKey: parsed.docKey,
      revision: nextRev,
      content: snapshot.content,
      updatedAt: nowIso,
      actor,
      summary: rollbackSummary,
    });

    const saved = db
      .query<MemoryDocRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=?",
      )
      .get(parsed.resource, parsed.id)!;
    const document = mapMemoryDoc(saved);

    return {
      ok: true,
      status: "rolled_back",
      docKey: parsed.docKey,
      revision: nextRev,
      restoredFromRevision: targetRev,
      content: snapshot.content,
      bytes: restoredBytes,
      document,
    };
  });
}

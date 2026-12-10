import type { Database, SQLQueryBindings } from "bun:sqlite";
import { runImmediate } from "../shared/sqlite-helpers";
import {
  defaultMaxBytesForDoc,
  formatMemoryDocKey,
  mapMemoryDoc,
  parseMemoryDocKey,
  parseRevision,
  SUMMARY_MAX_BYTES,
  TITLE_MAX_BYTES,
  utf8Bytes,
  type MemoryActor,
  type MemoryDocRow,
  type MemoryDocument,
  type MemoryResource,
} from "./memory-markdown";
import { ensurePersonalAgentSchema } from "./schema";

export const MEMORY_REVISION_HISTORY_LIMIT = 20;

export class TopicWriteLockedError extends Error {
  readonly code = "TOPIC_WRITE_LOCKED" as const;
  readonly topicId: string;

  constructor(topicId: string, message?: string) {
    super(message ?? `Topic "${topicId}" is archived (allow_agent_writes=0); agent write rejected`);
    this.name = "TopicWriteLockedError";
    this.topicId = topicId;
  }
}

export function assertTopicAgentWriteAllowed(
  db: Database,
  topicId: string,
  actor: MemoryActor = "owner",
): void {
  if (actor !== "agent") return;
  const row = db
    .query<{ allow_agent_writes: number }, SQLQueryBindings[]>(
      "SELECT allow_agent_writes FROM personal_topics WHERE topic_id=?",
    )
    .get(topicId);
  if (row && row.allow_agent_writes === 0) {
    throw new TopicWriteLockedError(topicId);
  }
}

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

export type UnifiedMutationOutcome =
  | {
      readonly ok: true;
      readonly docKey: string;
      readonly revision: number;
      readonly previousRevision: number;
      readonly content: string;
      readonly bytes: number;
      readonly maxBytes: number;
      readonly document: MemoryDocument;
    }
  | {
      readonly ok: false;
      readonly status: "conflict";
      readonly docKey: string;
      readonly currentRevision: number;
      readonly currentContent: string;
      readonly currentSummary: string;
    }
  | {
      readonly ok: false;
      readonly status: "rejected";
      readonly reason: "not_found" | "writes_disabled" | "too_large" | "invalid_operation" | "target_not_found" | "revision_not_found";
      readonly field?: "text" | "summary";
      readonly message: string;
      readonly bytes?: number;
      readonly maxBytes?: number;
    };

/**
 * Single unified CAS content-mutation pipeline shared across `patchMemoryDoc`, `rollbackMemoryDoc`,
 * and `PersonalMemoryStore.replace` (eliminates 3-way clone & semantic drift).
 */
export function commitMemoryContentMutation(
  db: Database,
  params: {
    resource: MemoryResource;
    id: string;
    actor: MemoryActor;
    expectedRevision?: number | null;
    requireExpectedRevision: boolean;
    allowZeroRevisionCreate?: boolean;
    titleIfCreated?: string;
    maxBytesOverride?: number;
    nowIso: string;
    computeNext: (current: MemoryDocRow) =>
      | { ok: true; nextText: string; nextSummary: string }
      | { ok: false; reason: "invalid_operation" | "target_not_found" | "revision_not_found"; message: string };
  },
): UnifiedMutationOutcome {
  const docKey = formatMemoryDocKey(params.resource, params.id);
  return runImmediate(db, (): UnifiedMutationOutcome => {
    if (params.resource === "topics") {
      assertTopicAgentWriteAllowed(db, params.id, params.actor);
    }

    let current = db
      .query<MemoryDocRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
      )
      .get(params.resource, params.id);

    if (!current) {
      if (params.allowZeroRevisionCreate && params.expectedRevision === 0) {
        const defaultCap = params.maxBytesOverride ?? defaultMaxBytesForDoc(params.resource, params.id);
        const initialTitle = (params.titleIfCreated?.trim() || params.id).slice(0, TITLE_MAX_BYTES);
        db.query(
          "INSERT INTO personal_memory_docs(resource,doc_id,title,text,summary,revision,agent_writes,deleted,max_bytes,created_at,updated_at) VALUES(?,?,?,'','',0,'enabled',0,?,?,?)",
        ).run(params.resource, params.id, initialTitle, defaultCap, params.nowIso, params.nowIso);
        current = db
          .query<MemoryDocRow, SQLQueryBindings[]>(
            "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
          )
          .get(params.resource, params.id)!;
      } else {
        return {
          ok: false,
          status: "rejected",
          reason: "not_found",
          message: `Memory document "${docKey}" not found`,
        };
      }
    }

    if (params.actor === "agent" && current.agent_writes === "disabled") {
      if (params.resource === "topics") {
        throw new TopicWriteLockedError(params.id);
      }
      return {
        ok: false,
        status: "rejected",
        reason: "writes_disabled",
        message: `Agent writes are disabled on "${docKey}"`,
      };
    }

    if (params.requireExpectedRevision) {
      if (params.expectedRevision === null || params.expectedRevision === undefined || current.revision !== params.expectedRevision) {
        return {
          ok: false,
          status: "conflict",
          docKey,
          currentRevision: current.revision,
          currentContent: current.text,
          currentSummary: current.summary,
        };
      }
    }

    const computed = params.computeNext(current);
    if (!computed.ok) {
      return {
        ok: false,
        status: "rejected",
        reason: computed.reason,
        message: computed.message,
      };
    }

    const effectiveMaxBytes = params.maxBytesOverride ?? current.max_bytes;
    const textBytes = utf8Bytes(computed.nextText);
    if (textBytes > effectiveMaxBytes) {
      return {
        ok: false,
        status: "rejected",
        reason: "too_large",
        field: "text",
        message: `Content (${textBytes} bytes) exceeds limit (${effectiveMaxBytes} bytes) for ${docKey}`,
        bytes: textBytes,
        maxBytes: effectiveMaxBytes,
      };
    }

    const summaryBytes = utf8Bytes(computed.nextSummary);
    if (summaryBytes > SUMMARY_MAX_BYTES) {
      return {
        ok: false,
        status: "rejected",
        reason: "too_large",
        field: "summary",
        message: `Summary (${summaryBytes} bytes) exceeds ${SUMMARY_MAX_BYTES} bytes`,
        bytes: summaryBytes,
        maxBytes: SUMMARY_MAX_BYTES,
      };
    }

    if (current.revision >= 1) {
      recordMemoryRevisionSnapshot(
        db,
        {
          docKey,
          revision: current.revision,
          content: current.text,
          updatedAt: current.updated_at,
          actor: "system",
          summary: current.summary,
        },
        { preserveExisting: true },
      );
    }

    const nextRev = current.revision + 1;
    // Unverified agent writes invalidate prior human-acceptance verification so agent-authored
    // edits can never masquerade as human-accepted experience (P2-3).
    const updateSql =
      params.actor === "agent"
        ? "UPDATE personal_memory_docs SET text=?,summary=?,revision=?,updated_at=?,verified_at=NULL,verified_by=NULL WHERE resource=? AND doc_id=? AND revision=? AND deleted=0"
        : "UPDATE personal_memory_docs SET text=?,summary=?,revision=?,updated_at=? WHERE resource=? AND doc_id=? AND revision=? AND deleted=0";
    const updated = db
      .query(updateSql)
      .run(computed.nextText, computed.nextSummary, nextRev, params.nowIso, params.resource, params.id, current.revision);

    if (!updated.changes) {
      const fresh = db
        .query<MemoryDocRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
        )
        .get(params.resource, params.id);
      if (!fresh) {
        return {
          ok: false,
          status: "rejected",
          reason: "not_found",
          message: `Memory document "${docKey}" disappeared during CAS update`,
        };
      }
      return {
        ok: false,
        status: "conflict",
        docKey,
        currentRevision: fresh.revision,
        currentContent: fresh.text,
        currentSummary: fresh.summary,
      };
    }

    recordMemoryRevisionSnapshot(db, {
      docKey,
      revision: nextRev,
      content: computed.nextText,
      updatedAt: params.nowIso,
      actor: params.actor,
      summary: computed.nextSummary,
    });

    const saved = db
      .query<MemoryDocRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=?",
      )
      .get(params.resource, params.id)!;

    return {
      ok: true,
      docKey,
      revision: nextRev,
      previousRevision: current.revision,
      content: computed.nextText,
      bytes: textBytes,
      maxBytes: effectiveMaxBytes,
      document: mapMemoryDoc(saved),
    };
  });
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

  const hasExpected = input.expectedRevision !== undefined;
  const parsedExpected = hasExpected ? parseRevision(input.expectedRevision!) : null;
  const actor: MemoryActor = input.actor ?? "owner";
  const nowIso = input.nowIso ?? new Date().toISOString();

  const outcome = commitMemoryContentMutation(db, {
    resource: parsed.resource,
    id: parsed.id,
    actor,
    expectedRevision: parsedExpected,
    requireExpectedRevision: hasExpected,
    nowIso,
    computeNext: () => {
      const snapshot = db
        .query<RevisionRow, SQLQueryBindings[]>(
          "SELECT doc_key,revision,content,updated_at,actor,summary FROM personal_memory_revisions WHERE doc_key=? AND revision=?",
        )
        .get(parsed.docKey, targetRev);
      if (!snapshot) {
        return {
          ok: false,
          reason: "revision_not_found",
          message: `Revision ${targetRev} not found in history for "${parsed.docKey}"`,
        };
      }
      const rollbackSummary = (input.summary ?? `rollback to r${targetRev}`).slice(0, SUMMARY_MAX_BYTES);
      return { ok: true, nextText: snapshot.content, nextSummary: rollbackSummary };
    },
  });

  if (!outcome.ok) {
    if (outcome.status === "conflict") {
      return {
        ...outcome,
        expectedRevision: input.expectedRevision ?? "",
      };
    }
    return {
      ok: false,
      status: "rejected",
      reason: outcome.reason as Extract<RollbackMemoryDocResult, { status: "rejected" }>["reason"],
      message: outcome.message,
      ...(outcome.bytes !== undefined ? { bytes: outcome.bytes } : {}),
      ...(outcome.maxBytes !== undefined ? { maxBytes: outcome.maxBytes } : {}),
    };
  }

  return {
    ok: true,
    status: "rolled_back",
    docKey: outcome.docKey,
    revision: outcome.revision,
    restoredFromRevision: targetRev,
    content: outcome.content,
    bytes: outcome.bytes,
    document: outcome.document,
  };
}

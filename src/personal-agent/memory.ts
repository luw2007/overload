import type { Database, SQLQueryBindings } from "bun:sqlite";
import { runImmediate } from "../shared/sqlite-helpers";
import {
  applyMemoryPatchOperations,
  DEFAULT_MEMORY_DOC_MAX_BYTES,
  defaultMaxBytesForDoc,
  formatMemoryDocKey,
  mapMemoryDoc,
  mapMemoryDocMeta,
  parseMemoryDocKey,
  parseRevision,
  PROFILE_OWNER_MAX_BYTES,
  SUMMARY_MAX_BYTES,
  TITLE_MAX_BYTES,
  utf8Bytes,
  validDocumentId,
  type AgentWritesPolicy,
  type MemoryActor,
  type MemoryDocRow,
  type MemoryDocument,
  type MemoryDocumentMeta,
  type MemoryPatchOperation,
  type MemoryResource,
} from "./memory-markdown";
import {
  listMemoryRevisions,
  MEMORY_REVISION_HISTORY_LIMIT,
  recordMemoryRevisionSnapshot,
  rollbackMemoryDoc,
  type MemoryRevisionSnapshot,
  type RollbackMemoryDocInput,
  type RollbackMemoryDocResult,
} from "./memory-revisions";
import { ensurePersonalAgentSchema } from "./schema";

export * from "./memory-markdown";
export * from "./memory-revisions";

export class TopicWriteLockedError extends Error {
  readonly code = "TOPIC_WRITE_LOCKED" as const;
  readonly topicId: string;

  constructor(topicId: string, message?: string) {
    super(message ?? `Topic "${topicId}" is archived (allow_agent_writes=0); agent write rejected`);
    this.name = "TopicWriteLockedError";
    this.topicId = topicId;
  }
}

export interface PatchMemoryDocInput {
  readonly docKey: string;
  readonly expectedRevision: number | string;
  readonly operations?: readonly MemoryPatchOperation[];
  readonly operation?: MemoryPatchOperation;
  readonly actor?: MemoryActor;
  readonly summary?: string;
  readonly maxBytes?: number;
  readonly createIfMissing?: boolean;
  readonly title?: string;
  readonly nowIso?: string;
}

export type PatchMemoryDocResult =
  | {
      readonly ok: true;
      readonly status: "patched";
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
        | "invalid_doc_key"
        | "invalid_operation"
        | "empty_operations"
        | "target_not_found"
        | "too_large"
        | "writes_disabled";
      readonly message: string;
      readonly bytes?: number;
      readonly maxBytes?: number;
    };

export type CreateMemoryResult =
  | { readonly status: "created"; readonly document: MemoryDocument }
  | { readonly status: "exists"; readonly document: MemoryDocument }
  | { readonly status: "deleted" };

export type SaveMemoryResult =
  | { readonly status: "saved"; readonly revision: string; readonly bytes: number; readonly document: MemoryDocument }
  | { readonly status: "conflict"; readonly text: string; readonly summary: string; readonly revision: string }
  | { readonly status: "rejected"; readonly reason: "not_found" | "writes_disabled" | "invalid_id" }
  | {
      readonly status: "rejected";
      readonly reason: "too_large";
      readonly field: "text" | "summary" | "title";
      readonly bytes: number;
      readonly maxBytes: number;
    };

/**
 * INV-05 Guard: When a topic's `allow_agent_writes` lock is `0`, any late or concurrent
 * `actor === "agent"` write MUST throw `TopicWriteLockedError`, while `actor === "owner"`
 * manual edits remain permitted.
 */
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

/**
 * Atomic compare-and-swap partial Markdown patch (`BEGIN IMMEDIATE` + `expectedRevision`).
 * Supports `append_bullet`, `replace_bullet`, and `upsert_section` with UTF-8 byte caps
 * (`profile/owner` defaults to 4096 bytes; other docs default to 32768 bytes; configurable)
 * and automatic 20-version history snapshots in `personal_memory_revisions`.
 */
export function patchMemoryDoc(db: Database, input: PatchMemoryDocInput): PatchMemoryDocResult {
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

  const ops: MemoryPatchOperation[] = [
    ...(input.operations ?? []),
    ...(input.operation ? [input.operation] : []),
  ];
  if (ops.length === 0) {
    return {
      ok: false,
      status: "rejected",
      reason: "empty_operations",
      message: "At least one patch operation is required",
    };
  }

  const expectedRev = parseRevision(input.expectedRevision);
  const actor: MemoryActor = input.actor ?? "owner";
  const nowIso = input.nowIso ?? new Date().toISOString();

  return runImmediate(db, () => {
    if (parsed.resource === "topics") {
      assertTopicAgentWriteAllowed(db, parsed.id, actor);
    }

    let current = db
      .query<MemoryDocRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
      )
      .get(parsed.resource, parsed.id);

    if (!current) {
      if (input.createIfMissing && expectedRev === 0) {
        const defaultCap = input.maxBytes ?? defaultMaxBytesForDoc(parsed.resource, parsed.id);
        const initialTitle = (input.title?.trim() || parsed.id).slice(0, TITLE_MAX_BYTES);
        db.query(
          "INSERT INTO personal_memory_docs(resource,doc_id,title,text,summary,revision,agent_writes,deleted,max_bytes,created_at,updated_at) VALUES(?,?,?,'','',0,'enabled',0,?,?,?)",
        ).run(parsed.resource, parsed.id, initialTitle, defaultCap, nowIso, nowIso);
        current = db
          .query<MemoryDocRow, SQLQueryBindings[]>(
            "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
          )
          .get(parsed.resource, parsed.id)!;
      } else {
        return {
          ok: false,
          status: "rejected",
          reason: "not_found",
          message: `Memory document "${parsed.docKey}" not found`,
        };
      }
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

    const applied = applyMemoryPatchOperations(current.text, ops);
    if (!applied.ok) {
      return {
        ok: false,
        status: "rejected",
        reason: applied.reason,
        message: applied.message,
      };
    }
    const workingText = applied.text;

    const effectiveMaxBytes =
      input.maxBytes
      ?? (parsed.docKey === "profile/owner" ? PROFILE_OWNER_MAX_BYTES : DEFAULT_MEMORY_DOC_MAX_BYTES);
    const nextBytes = utf8Bytes(workingText);
    if (nextBytes > effectiveMaxBytes) {
      return {
        ok: false,
        status: "rejected",
        reason: "too_large",
        message: `Patched content (${nextBytes} bytes) exceeds limit (${effectiveMaxBytes} bytes) for ${parsed.docKey}`,
        bytes: nextBytes,
        maxBytes: effectiveMaxBytes,
      };
    }

    const nextSummary = input.summary !== undefined ? input.summary : current.summary;
    const summaryBytes = utf8Bytes(nextSummary);
    if (summaryBytes > SUMMARY_MAX_BYTES) {
      return {
        ok: false,
        status: "rejected",
        reason: "too_large",
        message: `Summary (${summaryBytes} bytes) exceeds ${SUMMARY_MAX_BYTES} bytes`,
        bytes: summaryBytes,
        maxBytes: SUMMARY_MAX_BYTES,
      };
    }

    if (current.revision >= 1) {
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
    }

    const nextRev = current.revision + 1;
    const updated = db
      .query(
        "UPDATE personal_memory_docs SET text=?,summary=?,revision=?,updated_at=? WHERE resource=? AND doc_id=? AND revision=? AND deleted=0",
      )
      .run(workingText, nextSummary, nextRev, nowIso, parsed.resource, parsed.id, current.revision);

    if (!updated.changes) {
      const fresh = db
        .query<MemoryDocRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
        )
        .get(parsed.resource, parsed.id);
      if (!fresh) {
        return {
          ok: false,
          status: "rejected",
          reason: "not_found",
          message: `Memory document "${parsed.docKey}" disappeared during patch`,
        };
      }
      return {
        ok: false,
        status: "conflict",
        docKey: parsed.docKey,
        expectedRevision: input.expectedRevision,
        currentRevision: fresh.revision,
        currentContent: fresh.text,
        currentSummary: fresh.summary,
      };
    }

    recordMemoryRevisionSnapshot(db, {
      docKey: parsed.docKey,
      revision: nextRev,
      content: workingText,
      updatedAt: nowIso,
      actor,
      summary: nextSummary,
    });

    const saved = db
      .query<MemoryDocRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=?",
      )
      .get(parsed.resource, parsed.id)!;
    const document = mapMemoryDoc(saved);

    return {
      ok: true,
      status: "patched",
      docKey: parsed.docKey,
      revision: nextRev,
      previousRevision: current.revision,
      content: workingText,
      bytes: nextBytes,
      maxBytes: effectiveMaxBytes,
      document,
    };
  });
}

/**
 * Revision-checked document memory store inspired by `diggerhq/openmuse` (CAS / ETag,
 * `agentWrites` archive policy, byte caps) and `chyroc/open-muse` (human-inspectable
 * profile, soul, memory, goals, upcoming documents).
 */
export class PersonalMemoryStore {
  constructor(private readonly db: Database) {
    ensurePersonalAgentSchema(db);
  }

  private atomic<T>(work: () => T): T {
    return runImmediate(this.db, work);
  }

  list(resource: MemoryResource): MemoryDocumentMeta[] {
    const rows = this.db
      .query<MemoryDocRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_memory_docs WHERE resource=? AND deleted=0 ORDER BY updated_at DESC, doc_id ASC",
      )
      .all(resource);
    return rows.map(mapMemoryDocMeta);
  }

  get(resource: MemoryResource, id: string): MemoryDocument | null {
    if (!validDocumentId(id)) return null;
    const row = this.db
      .query<MemoryDocRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
      )
      .get(resource, id);
    return row ? mapMemoryDoc(row) : null;
  }

  /** Conditional create (`If-None-Match: *`): leaves existing document untouched; respects deleted tombstones. */
  create(
    resource: MemoryResource,
    id: string,
    body: { title: string; text?: string; summary?: string; maxBytes?: number; actor?: MemoryActor },
    nowIso = new Date().toISOString(),
  ): CreateMemoryResult {
    if (!validDocumentId(id)) {
      throw new Error(`Invalid memory document id: ${id}`);
    }
    const maxBytes = body.maxBytes ?? defaultMaxBytesForDoc(resource, id);
    const text = body.text ?? "";
    const summary = body.summary ?? "";
    const title = body.title.trim() || id;
    const actor = body.actor ?? "owner";
    if (utf8Bytes(title) > TITLE_MAX_BYTES) throw new Error(`title exceeds ${TITLE_MAX_BYTES} bytes`);
    if (utf8Bytes(summary) > SUMMARY_MAX_BYTES) throw new Error(`summary exceeds ${SUMMARY_MAX_BYTES} bytes`);
    if (utf8Bytes(text) > maxBytes) throw new Error(`text exceeds ${maxBytes} bytes`);

    return this.atomic(() => {
      const existing = this.db
        .query<MemoryDocRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=?",
        )
        .get(resource, id);
      if (existing) {
        return existing.deleted ? { status: "deleted" } : { status: "exists", document: mapMemoryDoc(existing) };
      }
      this.db
        .query(
          "INSERT INTO personal_memory_docs(resource,doc_id,title,text,summary,revision,agent_writes,deleted,max_bytes,created_at,updated_at) VALUES(?,?,?,?,?,1,'enabled',0,?,?,?)",
        )
        .run(resource, id, title, text, summary, maxBytes, nowIso, nowIso);

      recordMemoryRevisionSnapshot(this.db, {
        docKey: formatMemoryDocKey(resource, id),
        revision: 1,
        content: text,
        updatedAt: nowIso,
        actor,
        summary,
      });

      const created = this.db
        .query<MemoryDocRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=?",
        )
        .get(resource, id)!;
      return { status: "created", document: mapMemoryDoc(created) };
    });
  }

  /**
   * Compare-and-swap full-document replacement (`If-Match: <expectedRevision>`).
   * Enforces INV-05: when `resource === 'topics'`, `allow_agent_writes === 0` and `actor === 'agent'`,
   * throws `TopicWriteLockedError` while still allowing `actor === 'owner'` edits.
   */
  replace(
    resource: MemoryResource,
    id: string,
    body: { text: string; summary?: string },
    expectedRevision: string,
    options?: { actor?: MemoryActor; nowIso?: string },
  ): SaveMemoryResult {
    if (!validDocumentId(id)) return { status: "rejected", reason: "invalid_id" };
    const rev = parseRevision(expectedRevision);
    const actor: MemoryActor = options?.actor ?? "owner";
    const nowIso = options?.nowIso ?? new Date().toISOString();

    return this.atomic(() => {
      if (resource === "topics") {
        assertTopicAgentWriteAllowed(this.db, id, actor);
      }

      const current = this.db
        .query<MemoryDocRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
        )
        .get(resource, id);
      if (!current) return { status: "rejected", reason: "not_found" };
      if (actor === "agent" && current.agent_writes === "disabled") {
        return { status: "rejected", reason: "writes_disabled" };
      }
      const textBytes = utf8Bytes(body.text);
      if (textBytes > current.max_bytes) {
        return { status: "rejected", reason: "too_large", field: "text", bytes: textBytes, maxBytes: current.max_bytes };
      }
      const nextSummary = body.summary === undefined ? current.summary : body.summary;
      const summaryBytes = utf8Bytes(nextSummary);
      if (summaryBytes > SUMMARY_MAX_BYTES) {
        return { status: "rejected", reason: "too_large", field: "summary", bytes: summaryBytes, maxBytes: SUMMARY_MAX_BYTES };
      }
      if (rev === null || rev < 1 || current.revision !== rev) {
        return {
          status: "conflict",
          text: current.text,
          summary: current.summary,
          revision: String(current.revision),
        };
      }

      const docKey = formatMemoryDocKey(resource, id);
      recordMemoryRevisionSnapshot(
        this.db,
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

      const nextRev = current.revision + 1;
      const res = this.db
        .query(
          "UPDATE personal_memory_docs SET text=?,summary=?,revision=?,updated_at=? WHERE resource=? AND doc_id=? AND revision=? AND deleted=0",
        )
        .run(body.text, nextSummary, nextRev, nowIso, resource, id, current.revision);
      if (!res.changes) {
        const fresh = this.db
          .query<MemoryDocRow, SQLQueryBindings[]>(
            "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
          )
          .get(resource, id);
        if (!fresh) return { status: "rejected", reason: "not_found" };
        return { status: "conflict", text: fresh.text, summary: fresh.summary, revision: String(fresh.revision) };
      }

      recordMemoryRevisionSnapshot(this.db, {
        docKey,
        revision: nextRev,
        content: body.text,
        updatedAt: nowIso,
        actor,
        summary: nextSummary,
      });

      const saved = this.db
        .query<MemoryDocRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=?",
        )
        .get(resource, id)!;
      const doc = mapMemoryDoc(saved);
      return { status: "saved", revision: doc.revision, bytes: doc.bytes, document: doc };
    });
  }

  /** Owner metadata patch: rename title or toggle `agentWrites` (archive/unarchive). */
  patch(
    resource: MemoryResource,
    id: string,
    patch: { title?: string; agentWrites?: AgentWritesPolicy },
    expectedRevision: string,
    nowIso = new Date().toISOString(),
    options?: { actor?: MemoryActor },
  ): SaveMemoryResult {
    if (!validDocumentId(id)) return { status: "rejected", reason: "invalid_id" };
    const rev = parseRevision(expectedRevision);
    const actor: MemoryActor = options?.actor ?? "owner";

    return this.atomic(() => {
      if (resource === "topics") {
        assertTopicAgentWriteAllowed(this.db, id, actor);
      }

      const current = this.db
        .query<MemoryDocRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
        )
        .get(resource, id);
      if (!current) return { status: "rejected", reason: "not_found" };
      const nextTitle = patch.title !== undefined ? patch.title.trim() : current.title;
      const titleBytes = utf8Bytes(nextTitle);
      if (!nextTitle || titleBytes > TITLE_MAX_BYTES) {
        return { status: "rejected", reason: "too_large", field: "title", bytes: titleBytes, maxBytes: TITLE_MAX_BYTES };
      }
      const nextPolicy = patch.agentWrites ?? current.agent_writes;
      if (rev === null || rev < 1 || current.revision !== rev) {
        return {
          status: "conflict",
          text: current.text,
          summary: current.summary,
          revision: String(current.revision),
        };
      }
      const nextRev = current.revision + 1;
      this.db
        .query(
          "UPDATE personal_memory_docs SET title=?,agent_writes=?,revision=?,updated_at=? WHERE resource=? AND doc_id=? AND revision=? AND deleted=0",
        )
        .run(nextTitle, nextPolicy, nextRev, nowIso, resource, id, current.revision);

      if (resource === "topics" && patch.agentWrites !== undefined) {
        this.db
          .query("UPDATE personal_topics SET allow_agent_writes=?,title=?,updated_at=? WHERE topic_id=?")
          .run(nextPolicy === "disabled" ? 0 : 1, nextTitle, nowIso, id);
      }

      const saved = this.db
        .query<MemoryDocRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=?",
        )
        .get(resource, id)!;
      const doc = mapMemoryDoc(saved);
      return { status: "saved", revision: doc.revision, bytes: doc.bytes, document: doc };
    });
  }

  /** Atomic partial CAS Markdown patch (`append_bullet` / `replace_bullet` / `upsert_section`). */
  patchMemoryDoc(input: PatchMemoryDocInput): PatchMemoryDocResult {
    return patchMemoryDoc(this.db, input);
  }

  /** Lists up to 20 most recent snapshots for `docKey` (`revision DESC`). */
  listMemoryRevisions(docKey: string, limit = MEMORY_REVISION_HISTORY_LIMIT): MemoryRevisionSnapshot[] {
    return listMemoryRevisions(this.db, docKey, limit);
  }

  /** Atomically rolls `docKey` back to `toRevision` under optional `expectedRevision` CAS check. */
  rollbackMemoryDoc(input: RollbackMemoryDocInput): RollbackMemoryDocResult {
    return rollbackMemoryDoc(this.db, input);
  }

  /** Ensures core singleton personal documents exist without overwriting existing content. */
  ensureCoreDocuments(legacyContext?: unknown): {
    profile: MemoryDocument;
    soul: MemoryDocument;
    memory: MemoryDocument;
    goals: MemoryDocument;
    upcoming: MemoryDocument;
  } {
    let initialProfile = "";
    if (legacyContext && typeof legacyContext === "object" && !Array.isArray(legacyContext)) {
      const rec = legacyContext as Record<string, unknown>;
      const prefs = Array.isArray(rec.preferences) ? rec.preferences : [];
      if (prefs.length > 0) {
        initialProfile = [
          "# Owner Profile",
          "",
          "## Migrated Preferences",
          ...prefs.map(p => `- ${typeof p === "string" ? p : JSON.stringify(p)}`),
        ].join("\n");
      }
    }
    const ensure = (resource: MemoryResource, id: string, title: string, text = ""): MemoryDocument => {
      const res = this.create(resource, id, { title, text });
      if (res.status === "deleted") {
        throw new Error(`Core memory document ${resource}/${id} was deleted and cannot be bound`);
      }
      return res.document;
    };
    return {
      profile: ensure("profile", "owner", "Owner Profile", initialProfile),
      soul: ensure("soul", "default", "Assistant Persona (SOUL)", ""),
      memory: ensure("memory", "default", "Long-Term Memory (MEMORY)", ""),
      goals: ensure("goals", "default", "Personal Goals (GOALS)", JSON.stringify({ version: 1, goals: [] }, null, 2)),
      upcoming: ensure("upcoming", "default", "Upcoming Reminders & Recurring Tasks (UPCOMING)", JSON.stringify({ version: 1, items: [] }, null, 2)),
    };
  }
}

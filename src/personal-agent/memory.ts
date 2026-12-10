import { Database, type SQLQueryBindings } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runImmediate } from "../shared/sqlite-helpers";
import {
  applyMemoryPatchOperations,
  defaultMaxBytesForDoc,
  formatMemoryDocKey,
  mapMemoryDoc,
  mapMemoryDocMeta,
  parseMemoryDocKey,
  parseRevision,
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
  assertTopicAgentWriteAllowed,
  commitMemoryContentMutation,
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
export { hasPrivateLineMarker, stripPrivateLinesForOutbound } from "../proactive/privacy-strip";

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

export type MarkMemoryVerifiedResult =
  | { readonly ok: true; readonly document: MemoryDocument }
  | { readonly ok: false; readonly reason: "invalid_doc_key" | "invalid_actor" | "not_found"; readonly message: string };

const NON_HUMAN_ACTORS = new Set(["agent", "system", "bot", "worker"]);

export function isHumanVerifierActor(actor: string | undefined | null): boolean {
  if (typeof actor !== "string") return false;
  const cleaned = actor.trim().toLowerCase();
  return cleaned.length > 0 && !NON_HUMAN_ACTORS.has(cleaned);
}

/**
 * Stamps a memory document / WorkNote with human-acceptance verification metadata (`verified_at`, `verified_by`).
 * Rejects non-human actors (`agent`, `system`, `bot`, `worker`) so agents cannot self-verify experience (P2-3).
 */
export function markMemoryDocVerified(
  db: Database,
  input: { readonly docKey: string; readonly verifiedBy: string; readonly verifiedAt?: string },
): MarkMemoryVerifiedResult {
  ensurePersonalAgentSchema(db);
  const parsed = parseMemoryDocKey(input.docKey);
  if (!parsed) {
    return { ok: false, reason: "invalid_doc_key", message: `Invalid memory docKey: ${input.docKey}` };
  }
  const actor = input.verifiedBy.trim();
  if (!isHumanVerifierActor(actor)) {
    return {
      ok: false,
      reason: "invalid_actor",
      message: `Human verifier required; non-human actor "${input.verifiedBy}" cannot stamp verified_at`,
    };
  }
  const verifiedAt = input.verifiedAt?.trim() || new Date().toISOString();
  return runImmediate(db, () => {
    const updated = db
      .query(
        "UPDATE personal_memory_docs SET verified_at=?, verified_by=? WHERE resource=? AND doc_id=? AND deleted=0",
      )
      .run(verifiedAt, actor, parsed.resource, parsed.id);
    if (!updated.changes) {
      return { ok: false, reason: "not_found", message: `Memory document "${parsed.docKey}" not found` };
    }
    const row = db
      .query<MemoryDocRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
      )
      .get(parsed.resource, parsed.id)!;
    return { ok: true, document: mapMemoryDoc(row) };
  });
}

/**
 * Stamps `topics/<workId>` as human-verified when `personal_memory_docs` exists and `verifiedBy` is human.
 * Safe no-op when the DB has no `personal_memory_docs` table or the work has no topic note.
 */
export function markWorkNoteVerified(
  db: Database,
  workId: string,
  verifiedBy: string,
  verifiedAt = new Date().toISOString(),
): boolean {
  const id = workId.trim();
  const actor = verifiedBy.trim();
  if (!id || !validDocumentId(id) || !isHumanVerifierActor(actor)) return false;
  const hasTable = Boolean(
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='personal_memory_docs'").get(),
  );
  if (!hasTable) return false;
  ensurePersonalAgentSchema(db);
  const res = db
    .query(
      "UPDATE personal_memory_docs SET verified_at=?, verified_by=? WHERE resource='topics' AND doc_id=? AND deleted=0",
    )
    .run(verifiedAt, actor, id);
  return res.changes > 0;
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
  const outcome = commitMemoryContentMutation(db, {
    resource: parsed.resource,
    id: parsed.id,
    actor: input.actor ?? "owner",
    expectedRevision: expectedRev,
    requireExpectedRevision: true,
    allowZeroRevisionCreate: input.createIfMissing,
    titleIfCreated: input.title,
    maxBytesOverride: input.maxBytes,
    nowIso: input.nowIso ?? new Date().toISOString(),
    computeNext: (current) => {
      const applied = applyMemoryPatchOperations(current.text, ops);
      if (!applied.ok) return applied;
      return {
        ok: true,
        nextText: applied.text,
        nextSummary: input.summary !== undefined ? input.summary : current.summary,
      };
    },
  });

  if (!outcome.ok) {
    if (outcome.status === "conflict") {
      return { ...outcome, expectedRevision: input.expectedRevision };
    }
    return {
      ok: false,
      status: "rejected",
      reason: outcome.reason as Extract<PatchMemoryDocResult, { status: "rejected" }>["reason"],
      message: outcome.message,
      ...(outcome.bytes !== undefined ? { bytes: outcome.bytes } : {}),
      ...(outcome.maxBytes !== undefined ? { maxBytes: outcome.maxBytes } : {}),
    };
  }

  return {
    ok: true,
    status: "patched",
    ...outcome,
  };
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
    const outcome = commitMemoryContentMutation(this.db, {
      resource,
      id,
      actor: options?.actor ?? "owner",
      expectedRevision: rev !== null && rev >= 1 ? rev : null,
      requireExpectedRevision: true,
      nowIso: options?.nowIso ?? new Date().toISOString(),
      computeNext: (current) => ({
        ok: true,
        nextText: body.text,
        nextSummary: body.summary === undefined ? current.summary : body.summary,
      }),
    });

    if (!outcome.ok) {
      if (outcome.status === "conflict") {
        return {
          status: "conflict",
          text: outcome.currentContent,
          summary: outcome.currentSummary,
          revision: String(outcome.currentRevision),
        };
      }
      if (outcome.reason === "too_large") {
        return {
          status: "rejected",
          reason: "too_large",
          field: outcome.field ?? "text",
          bytes: outcome.bytes!,
          maxBytes: outcome.maxBytes!,
        };
      }
      return {
        status: "rejected",
        reason: outcome.reason === "writes_disabled" ? "writes_disabled" : "not_found",
      };
    }

    return {
      status: "saved",
      revision: outcome.document.revision,
      bytes: outcome.document.bytes,
      document: outcome.document,
    };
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

  /** Lists human-verified memory documents (optionally filtered by resource), newest verified first. */
  listVerified(resource?: MemoryResource): MemoryDocumentMeta[] {
    const rows = resource
      ? this.db
          .query<MemoryDocRow, SQLQueryBindings[]>(
            "SELECT * FROM personal_memory_docs WHERE resource=? AND deleted=0 AND verified_at IS NOT NULL ORDER BY verified_at DESC, doc_id ASC",
          )
          .all(resource)
      : this.db
          .query<MemoryDocRow, SQLQueryBindings[]>(
            "SELECT * FROM personal_memory_docs WHERE deleted=0 AND verified_at IS NOT NULL ORDER BY verified_at DESC, resource ASC, doc_id ASC",
          )
          .all();
    return rows.map(mapMemoryDocMeta);
  }

  /** Stamps human-acceptance verification metadata (`verified_at`, `verified_by`) on an existing document. */
  markVerified(
    resource: MemoryResource,
    id: string,
    verifiedBy: string,
    verifiedAt = new Date().toISOString(),
  ): MarkMemoryVerifiedResult {
    return markMemoryDocVerified(this.db, {
      docKey: formatMemoryDocKey(resource, id),
      verifiedBy,
      verifiedAt,
    });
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

/** Reads `soul/default` text from an open Control DB; returns trimmed text or undefined when absent/empty. */
export function readSoulText(db: Database): string | undefined {
  const hasTable = Boolean(
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='personal_memory_docs'").get(),
  );
  if (!hasTable) return undefined;
  const row = db
    .query<{ text: string }, []>(
      "SELECT text FROM personal_memory_docs WHERE resource='soul' AND doc_id='default' AND deleted=0",
    )
    .get();
  const trimmed = row?.text?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Materializes `soul/default` from a Control DB (open handle or SQLite path) into `<targetDir>/SOUL.md`
 * (mode 0o600, atomic write only when content changed) for `pi --append-system-prompt`.
 */
export function materializeSoulFile(
  source: Database | string,
  targetDir: string,
): string | undefined {
  let text: string | undefined;
  if (typeof source === "string") {
    if (!existsSync(source)) return undefined;
    const db = new Database(source, { readonly: true });
    try {
      text = readSoulText(db);
    } finally {
      db.close();
    }
  } else {
    text = readSoulText(source);
  }
  if (!text) return undefined;
  const targetPath = join(targetDir, "SOUL.md");
  if (existsSync(targetPath) && readFileSync(targetPath, "utf8") === text) {
    return targetPath;
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, text, { mode: 0o600 });
  renameSync(tmpPath, targetPath);
  return targetPath;
}

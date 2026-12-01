import type { Database, SQLQueryBindings } from "bun:sqlite";
import { ensurePersonalAgentSchema } from "./schema";

export type MemoryResource = "profile" | "soul" | "memory" | "goals" | "upcoming" | "topics";
export type AgentWritesPolicy = "enabled" | "disabled";

export const RESOURCE_MAX_BYTES: Record<MemoryResource, number> = {
  profile: 8_192,
  soul: 8_192,
  memory: 32_768,
  goals: 64_000,
  upcoming: 64_000,
  topics: 16_384,
};

export const SUMMARY_MAX_BYTES = 240;
export const TITLE_MAX_BYTES = 240;

export interface MemoryDocument {
  readonly resource: MemoryResource;
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly summary: string;
  readonly revision: string;
  readonly agentWrites: AgentWritesPolicy;
  readonly bytes: number;
  readonly maxBytes: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MemoryDocumentMeta {
  readonly resource: MemoryResource;
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly revision: string;
  readonly agentWrites: AgentWritesPolicy;
  readonly bytes: number;
  readonly maxBytes: number;
  readonly updatedAt: string;
}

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

interface DocRow {
  resource: MemoryResource;
  doc_id: string;
  title: string;
  text: string;
  summary: string;
  revision: number;
  agent_writes: AgentWritesPolicy;
  deleted: number;
  max_bytes: number;
  created_at: string;
  updated_at: string;
}

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function validDocumentId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

function mapDoc(row: DocRow): MemoryDocument {
  return {
    resource: row.resource,
    id: row.doc_id,
    title: row.title,
    text: row.text,
    summary: row.summary,
    revision: String(row.revision),
    agentWrites: row.agent_writes,
    bytes: utf8Bytes(row.text),
    maxBytes: row.max_bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMeta(row: DocRow): MemoryDocumentMeta {
  return {
    resource: row.resource,
    id: row.doc_id,
    title: row.title,
    summary: row.summary,
    revision: String(row.revision),
    agentWrites: row.agent_writes,
    bytes: utf8Bytes(row.text),
    maxBytes: row.max_bytes,
    updatedAt: row.updated_at,
  };
}

function parseRevision(expectedRevision: string): number | null {
  const cleaned = expectedRevision.trim().replace(/^"|"$/g, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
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
    if (this.db.inTransaction) return work();
    return this.db.transaction(work).immediate();
  }

  list(resource: MemoryResource): MemoryDocumentMeta[] {
    const rows = this.db
      .query<DocRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_memory_docs WHERE resource=? AND deleted=0 ORDER BY updated_at DESC, doc_id ASC",
      )
      .all(resource);
    return rows.map(mapMeta);
  }

  get(resource: MemoryResource, id: string): MemoryDocument | null {
    if (!validDocumentId(id)) return null;
    const row = this.db
      .query<DocRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
      )
      .get(resource, id);
    return row ? mapDoc(row) : null;
  }

  /** Conditional create (`If-None-Match: *`): leaves existing document untouched; respects deleted tombstones. */
  create(
    resource: MemoryResource,
    id: string,
    body: { title: string; text?: string; summary?: string; maxBytes?: number },
    nowIso = new Date().toISOString(),
  ): CreateMemoryResult {
    if (!validDocumentId(id)) {
      throw new Error(`Invalid memory document id: ${id}`);
    }
    const maxBytes = body.maxBytes ?? RESOURCE_MAX_BYTES[resource];
    const text = body.text ?? "";
    const summary = body.summary ?? "";
    const title = body.title.trim() || id;
    if (utf8Bytes(title) > TITLE_MAX_BYTES) throw new Error(`title exceeds ${TITLE_MAX_BYTES} bytes`);
    if (utf8Bytes(summary) > SUMMARY_MAX_BYTES) throw new Error(`summary exceeds ${SUMMARY_MAX_BYTES} bytes`);
    if (utf8Bytes(text) > maxBytes) throw new Error(`text exceeds ${maxBytes} bytes`);

    return this.atomic(() => {
      const existing = this.db
        .query<DocRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=?",
        )
        .get(resource, id);
      if (existing) {
        return existing.deleted ? { status: "deleted" } : { status: "exists", document: mapDoc(existing) };
      }
      this.db
        .query(
          "INSERT INTO personal_memory_docs(resource,doc_id,title,text,summary,revision,agent_writes,deleted,max_bytes,created_at,updated_at) VALUES(?,?,?,?,?,1,'enabled',0,?,?,?)",
        )
        .run(resource, id, title, text, summary, maxBytes, nowIso, nowIso);
      const created = this.db
        .query<DocRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=?",
        )
        .get(resource, id)!;
      return { status: "created", document: mapDoc(created) };
    });
  }

  /**
   * Compare-and-swap full-document replacement (`If-Match: <expectedRevision>`).
   * When `actor === 'agent'`, writes are refused if `agentWrites === 'disabled'` (archive lock).
   */
  replace(
    resource: MemoryResource,
    id: string,
    body: { text: string; summary?: string },
    expectedRevision: string,
    options?: { actor?: "owner" | "agent"; nowIso?: string },
  ): SaveMemoryResult {
    if (!validDocumentId(id)) return { status: "rejected", reason: "invalid_id" };
    const rev = parseRevision(expectedRevision);
    const actor = options?.actor ?? "owner";
    const nowIso = options?.nowIso ?? new Date().toISOString();

    return this.atomic(() => {
      const current = this.db
        .query<DocRow, SQLQueryBindings[]>(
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
      if (rev === null || current.revision !== rev) {
        return {
          status: "conflict",
          text: current.text,
          summary: current.summary,
          revision: String(current.revision),
        };
      }
      const nextRev = current.revision + 1;
      const res = this.db
        .query(
          "UPDATE personal_memory_docs SET text=?,summary=?,revision=?,updated_at=? WHERE resource=? AND doc_id=? AND revision=? AND deleted=0",
        )
        .run(body.text, nextSummary, nextRev, nowIso, resource, id, current.revision);
      if (!res.changes) {
        const fresh = this.db
          .query<DocRow, SQLQueryBindings[]>(
            "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0",
          )
          .get(resource, id);
        if (!fresh) return { status: "rejected", reason: "not_found" };
        return { status: "conflict", text: fresh.text, summary: fresh.summary, revision: String(fresh.revision) };
      }
      const saved = this.db
        .query<DocRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=?",
        )
        .get(resource, id)!;
      const doc = mapDoc(saved);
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
  ): SaveMemoryResult {
    if (!validDocumentId(id)) return { status: "rejected", reason: "invalid_id" };
    const rev = parseRevision(expectedRevision);

    return this.atomic(() => {
      const current = this.db
        .query<DocRow, SQLQueryBindings[]>(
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
      if (rev === null || current.revision !== rev) {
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
      const saved = this.db
        .query<DocRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_memory_docs WHERE resource=? AND doc_id=?",
        )
        .get(resource, id)!;
      const doc = mapDoc(saved);
      return { status: "saved", revision: doc.revision, bytes: doc.bytes, document: doc };
    });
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

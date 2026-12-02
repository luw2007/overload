import type { Database, SQLQueryBindings } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { ProactiveStore } from "../proactive/store";
import type { Task } from "../proactive/types";
import {
  assertTopicAgentWriteAllowed,
  formatMemoryDocKey,
  patchMemoryDoc,
  PersonalMemoryStore,
  TopicWriteLockedError,
  type MemoryActor,
  type MemoryDocument,
  type PatchMemoryDocInput,
  type PatchMemoryDocResult,
  type SaveMemoryResult,
} from "./memory";
import { runImmediate } from "../shared/sqlite-helpers";
import { ensurePersonalAgentSchema } from "./schema";

export { TopicWriteLockedError };

export interface TopicRecord {
  readonly id: string;
  readonly title: string;
  readonly currentTaskId?: string;
  readonly previousTaskIds: readonly string[];
  readonly lastInvocationId?: string;
  readonly feishuRootOmId?: string;
  readonly feishuOmtId?: string;
  readonly allowAgentWrites: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TopicSummary {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly allowAgentWrites: boolean;
  readonly feishuRootOmId?: string;
  readonly feishuOmtId?: string;
  readonly revision: string;
  readonly currentTaskId?: string;
  readonly currentTaskStatus?: Task["status"];
  readonly previousTaskIds: readonly string[];
}

export interface TopicDetail {
  readonly topic: TopicSummary;
  readonly document: MemoryDocument;
  readonly currentTask?: Task;
}

export interface AttachTopicFeishuThreadInput {
  readonly topicId: string;
  readonly feishuRootOmId?: string | null;
  readonly feishuOmtId?: string | null;
  readonly nowIso?: string;
}

export interface FeishuTopicAnchorQuery {
  readonly feishuRootOmId?: string | null;
  readonly feishuOmtId?: string | null;
}

export interface ArchiveTopicLifecycleContext {
  readonly topicId: string;
  readonly currentTaskId?: string;
}

export interface ArchiveTopicCallbacks {
  /** Invoked ONLY AFTER `allow_agent_writes = 0` has been committed in SQLite (INV-05). */
  readonly onAfterWriteLock?: (ctx: ArchiveTopicLifecycleContext) => void;
  /** Alias callback for worker cancellation/unsubscription after write-lock commit (INV-05). */
  readonly terminateWorker?: (ctx: ArchiveTopicLifecycleContext) => void;
  readonly nowIso?: string;
}

export interface ArchiveTopicInput extends ArchiveTopicCallbacks {
  readonly topicId: string;
  readonly archived?: boolean;
  readonly expectedRevision?: string;
}

export interface WriteTopicNotesInput {
  readonly topicId: string;
  readonly text: string;
  readonly summary?: string;
  readonly expectedRevision: string;
  readonly actor?: MemoryActor;
  readonly nowIso?: string;
}

export type PatchTopicNotesInput = Omit<PatchMemoryDocInput, "docKey"> & {
  readonly topicId: string;
};

export type StartTopicResult =
  | {
      readonly status: "started";
      readonly topicId: string;
      readonly title: string;
      readonly taskId: string;
      readonly duplicate: boolean;
      readonly newTopic: boolean;
    }
  | {
      readonly status: "refused";
      readonly reason: "archived" | "not_found" | "invalid_input";
      readonly topicId: string;
    };

interface TopicRow {
  topic_id: string;
  title: string;
  current_task_id: string | null;
  previous_task_ids: string;
  last_invocation_id: string | null;
  feishu_root_om_id: string | null;
  feishu_omt_id: string | null;
  allow_agent_writes: number;
  created_at: string;
  updated_at: string;
}

interface InvocationRow {
  invocation_id: string;
  topic_id: string;
  task_id: string;
  created_at: string;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "topic"
  );
}

function topicIdFor(title: string, invocationId: string): string {
  return `${slugify(title)}-${sha256Hex(invocationId).slice(0, 6)}`;
}

function parseExpectedRevision(raw: string): number | null {
  const cleaned = raw.trim().replace(/^"|"$/g, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function mapTopicRow(row: TopicRow): TopicRecord {
  let prev: string[] = [];
  try {
    const parsed = JSON.parse(row.previous_task_ids);
    if (Array.isArray(parsed)) prev = parsed.filter((x): x is string => typeof x === "string");
  } catch {}
  return {
    id: row.topic_id,
    title: row.title,
    currentTaskId: row.current_task_id ?? undefined,
    previousTaskIds: prev,
    lastInvocationId: row.last_invocation_id ?? undefined,
    ...(row.feishu_root_om_id ? { feishuRootOmId: row.feishu_root_om_id } : {}),
    ...(row.feishu_omt_id ? { feishuOmtId: row.feishu_omt_id } : {}),
    allowAgentWrites: row.allow_agent_writes !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Binds or updates Feishu native thread anchors (`feishu_root_om_id` and/or `feishu_omt_id`)
 * on a Topic record inside an atomic IMMEDIATE transaction.
 */
export function attachTopicFeishuThread(
  db: Database,
  input: AttachTopicFeishuThreadInput,
): TopicRecord | null {
  ensurePersonalAgentSchema(db);
  const topicId = input.topicId.trim();
  if (!topicId) return null;
  const nowIso = input.nowIso ?? new Date().toISOString();

  return runImmediate(db, () => {
    let existing = db
      .query<TopicRow, SQLQueryBindings[]>("SELECT * FROM personal_topics WHERE topic_id=?")
      .get(topicId);

    if (!existing) {
      const memory = new PersonalMemoryStore(db);
      const doc = memory.get("topics", topicId);
      if (!doc) return null;
      const allowWrites = doc.agentWrites === "disabled" ? 0 : 1;
      db.query(
        "INSERT INTO personal_topics(topic_id,title,current_task_id,previous_task_ids,last_invocation_id,feishu_root_om_id,feishu_omt_id,allow_agent_writes,created_at,updated_at) VALUES(?,?,NULL,'[]',NULL,?,?,?,?,?)",
      ).run(
        topicId,
        doc.title,
        input.feishuRootOmId ?? null,
        input.feishuOmtId ?? null,
        allowWrites,
        doc.createdAt,
        nowIso,
      );
      existing = db
        .query<TopicRow, SQLQueryBindings[]>("SELECT * FROM personal_topics WHERE topic_id=?")
        .get(topicId)!;
      return mapTopicRow(existing);
    }

    const nextRootOmId =
      input.feishuRootOmId === undefined
        ? existing.feishu_root_om_id
        : input.feishuRootOmId?.trim() || null;
    const nextOmtId =
      input.feishuOmtId === undefined
        ? existing.feishu_omt_id
        : input.feishuOmtId?.trim() || null;

    db.query(
      "UPDATE personal_topics SET feishu_root_om_id=?,feishu_omt_id=?,updated_at=? WHERE topic_id=?",
    ).run(nextRootOmId, nextOmtId, nowIso, topicId);

    const updated = db
      .query<TopicRow, SQLQueryBindings[]>("SELECT * FROM personal_topics WHERE topic_id=?")
      .get(topicId)!;
    return mapTopicRow(updated);
  });
}

/**
 * Reverse-resolves a Topic by either a single Feishu anchor string (`om_*` or `omt_*`)
 * or explicit `{ feishuRootOmId, feishuOmtId }` coordinates using indexed lookups.
 */
export function findTopicByFeishuAnchor(
  db: Database,
  anchor: string | FeishuTopicAnchorQuery,
): TopicRecord | null {
  ensurePersonalAgentSchema(db);
  if (typeof anchor === "string") {
    const trimmed = anchor.trim();
    if (!trimmed) return null;
    const byRoot = db
      .query<TopicRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_topics WHERE feishu_root_om_id=? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(trimmed);
    if (byRoot) return mapTopicRow(byRoot);
    const byOmt = db
      .query<TopicRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_topics WHERE feishu_omt_id=? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(trimmed);
    return byOmt ? mapTopicRow(byOmt) : null;
  }

  const omtId = anchor.feishuOmtId?.trim() || "";
  const rootOmId = anchor.feishuRootOmId?.trim() || "";

  if (omtId) {
    const byOmt = db
      .query<TopicRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_topics WHERE feishu_omt_id=? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(omtId);
    if (byOmt) return mapTopicRow(byOmt);
  }

  if (rootOmId) {
    const byRoot = db
      .query<TopicRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_topics WHERE feishu_root_om_id=? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(rootOmId);
    if (byRoot) return mapTopicRow(byRoot);
  }

  return null;
}

/**
 * INV-05 Topic Archive Write-Lock Sequence:
 * 1. Inside an IMMEDIATE SQLite transaction, sets `personal_topics.allow_agent_writes = 0` FIRST
 *    (and updates `personal_memory_docs.agent_writes = 'disabled'`) and commits to disk.
 * 2. ONLY AFTER the write-lock is durably persisted on disk, invokes worker unsubscribe/termination
 *    callbacks so no in-flight late tool callback can contaminate the archived topic notes.
 */
export function archiveTopicWithWriteLock(
  db: Database,
  input: ArchiveTopicInput,
): SaveMemoryResult {
  ensurePersonalAgentSchema(db);
  const memory = new PersonalMemoryStore(db);
  const topicId = input.topicId.trim();
  const archived = input.archived !== false;
  const nowIso = input.nowIso ?? new Date().toISOString();

  let currentTaskId: string | undefined;

  const txResult = runImmediate(db, (): SaveMemoryResult => {
    const currentDoc = memory.get("topics", topicId);
    if (!currentDoc) {
      return { status: "rejected", reason: "not_found" };
    }

    const expectedRevStr = input.expectedRevision ?? currentDoc.revision;
    const parsedRev = parseExpectedRevision(expectedRevStr);
    if (parsedRev === null || String(parsedRev) !== currentDoc.revision) {
      return {
        status: "conflict",
        text: currentDoc.text,
        summary: currentDoc.summary,
        revision: currentDoc.revision,
      };
    }

    const existingTopic = db
      .query<TopicRow, SQLQueryBindings[]>("SELECT * FROM personal_topics WHERE topic_id=?")
      .get(topicId);
    currentTaskId = existingTopic?.current_task_id ?? undefined;

    const nextAllowWrites = archived ? 0 : 1;
    // Step 1a (INV-05): Persist `allow_agent_writes` on `personal_topics` FIRST inside transaction.
    if (existingTopic) {
      db.query("UPDATE personal_topics SET allow_agent_writes=?,updated_at=? WHERE topic_id=?").run(
        nextAllowWrites,
        nowIso,
        topicId,
      );
    } else {
      db.query(
        "INSERT INTO personal_topics(topic_id,title,current_task_id,previous_task_ids,last_invocation_id,allow_agent_writes,created_at,updated_at) VALUES(?,?,NULL,'[]',NULL,?,?,?)",
      ).run(topicId, currentDoc.title, nextAllowWrites, currentDoc.createdAt, nowIso);
    }

    // Step 1b: Sync CAS `agent_writes` policy on `personal_memory_docs`.
    return memory.patch(
      "topics",
      topicId,
      { agentWrites: archived ? "disabled" : "enabled" },
      expectedRevStr,
      nowIso,
      { actor: "owner" },
    );
  });

  // Step 2 (INV-05): Execute worker unsubscribe / termination callbacks ONLY AFTER SQLite commit.
  if (txResult.status === "saved" && archived) {
    const ctx: ArchiveTopicLifecycleContext = { topicId, currentTaskId };
    input.onAfterWriteLock?.(ctx);
    input.terminateWorker?.(ctx);
  }

  return txResult;
}

/**
 * Writes full topic notes while enforcing INV-05 (`allow_agent_writes === 0` + `actor === "agent"`
 * throws `TopicWriteLockedError`; `actor === "owner"` remains allowed).
 */
export function writeTopicNotes(db: Database, input: WriteTopicNotesInput): SaveMemoryResult {
  ensurePersonalAgentSchema(db);
  const actor: MemoryActor = input.actor ?? "owner";
  assertTopicAgentWriteAllowed(db, input.topicId, actor);
  const memory = new PersonalMemoryStore(db);
  return memory.replace(
    "topics",
    input.topicId,
    { text: input.text, ...(input.summary !== undefined ? { summary: input.summary } : {}) },
    input.expectedRevision,
    { actor, nowIso: input.nowIso },
  );
}

/**
 * Partially patches topic notes (`append_bullet` / `replace_bullet` / `upsert_section`) with
 * INV-05 actor write-lock enforcement.
 */
export function patchTopicNotes(db: Database, input: PatchTopicNotesInput): PatchMemoryDocResult {
  ensurePersonalAgentSchema(db);
  const actor: MemoryActor = input.actor ?? "owner";
  assertTopicAgentWriteAllowed(db, input.topicId, actor);
  const { topicId, ...rest } = input;
  return patchMemoryDoc(db, {
    ...rest,
    docKey: formatMemoryDocKey("topics", topicId),
    actor,
  });
}

/**
 * Persistent Topic & Worker Delegation service inspired by `diggerhq/openmuse`:
 * - Each topic owns one revision-checked memory document (`topics/<id>`).
 * - `startTopic` is strictly idempotent by `invocationId` so transport or scheduler
 *   retries converge on the exact same topic and worker task without duplicate work.
 * - Archive state enforces INV-05 (`allow_agent_writes = 0` committed FIRST before worker teardown).
 */
export class PersonalTopicService {
  readonly memory: PersonalMemoryStore;
  private readonly db: Database;

  constructor(private readonly store: ProactiveStore) {
    this.db = store.database;
    ensurePersonalAgentSchema(this.db);
    this.memory = new PersonalMemoryStore(this.db);
  }

  startTopic(input: {
    topicId?: string;
    title?: string;
    task: string;
    invocationId: string;
    category?: string;
    priority?: number;
    level?: number;
    sourceIds?: string[];
    feishuRootOmId?: string;
    feishuOmtId?: string;
  }): StartTopicResult {
    const taskText = input.task.trim();
    const topicIdArg = input.topicId?.trim() ?? "";
    const titleArg = input.title?.trim() ?? "";
    const invocationId = input.invocationId.trim();

    if (!invocationId || !taskText || taskText.length > 8_000) {
      return { status: "refused", reason: "invalid_input", topicId: topicIdArg };
    }
    if (Boolean(topicIdArg) === Boolean(titleArg)) {
      return { status: "refused", reason: "invalid_input", topicId: topicIdArg };
    }
    if (titleArg.length > 80 || /[\r\n]/.test(titleArg)) {
      return { status: "refused", reason: "invalid_input", topicId: topicIdArg };
    }

    return this.store.atomic(() => {
      // Idempotency fast-path: identical invocation converges on the original topic + task.
      const prior = this.db
        .query<InvocationRow, SQLQueryBindings[]>(
          "SELECT * FROM personal_topic_invocations WHERE invocation_id=?",
        )
        .get(invocationId);
      if (prior) {
        const doc = this.memory.get("topics", prior.topic_id);
        return {
          status: "started",
          topicId: prior.topic_id,
          title: doc?.title ?? prior.topic_id,
          taskId: prior.task_id,
          duplicate: true,
          newTopic: false,
        };
      }

      let topicId = topicIdArg;
      let newTopic = false;
      let doc: MemoryDocument | null;
      const nowIso = new Date().toISOString();

      if (topicId) {
        doc = this.memory.get("topics", topicId);
      } else {
        topicId = topicIdFor(titleArg, invocationId);
        const created = this.memory.create("topics", topicId, { title: titleArg }, nowIso);
        if (created.status === "deleted") {
          return { status: "refused", reason: "not_found", topicId };
        }
        newTopic = created.status === "created";
        doc = created.document;
      }

      if (!doc) return { status: "refused", reason: "not_found", topicId };

      const existingRecord = this.db
        .query<TopicRow, SQLQueryBindings[]>("SELECT * FROM personal_topics WHERE topic_id=?")
        .get(topicId);

      if (doc.agentWrites === "disabled" || existingRecord?.allow_agent_writes === 0) {
        return { status: "refused", reason: "archived", topicId };
      }

      const dedupeKey = `topic-invocation:${invocationId}`;
      const createdTask = this.store.createTask({
        title: `[Topic: ${doc.title}] ${taskText.slice(0, 80)}`,
        description: taskText,
        category: input.category ?? "general",
        priority: input.priority ?? 2,
        level: input.level ?? 2,
        sourceIds: input.sourceIds ?? [],
        dedupeKey,
      });

      // Bind task -> topic so runtime.ts can inject the topic's notes and enforce write isolation.
      this.store.setSetting(`task-topic:${createdTask.id}`, {
        topicId,
        title: doc.title,
        invocationId,
      });

      if (!existingRecord) {
        this.db
          .query(
            "INSERT INTO personal_topics(topic_id,title,current_task_id,previous_task_ids,last_invocation_id,feishu_root_om_id,feishu_omt_id,allow_agent_writes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?)",
          )
          .run(
            topicId,
            doc.title,
            createdTask.id,
            "[]",
            invocationId,
            input.feishuRootOmId?.trim() || null,
            input.feishuOmtId?.trim() || null,
            nowIso,
            nowIso,
          );
      } else {
        const rec = mapTopicRow(existingRecord);
        const prev =
          rec.currentTaskId && rec.currentTaskId !== createdTask.id
            ? [...rec.previousTaskIds, rec.currentTaskId]
            : [...rec.previousTaskIds];
        this.db
          .query(
            "UPDATE personal_topics SET title=?,current_task_id=?,previous_task_ids=?,last_invocation_id=?,feishu_root_om_id=COALESCE(?,feishu_root_om_id),feishu_omt_id=COALESCE(?,feishu_omt_id),updated_at=? WHERE topic_id=?",
          )
          .run(
            doc.title,
            createdTask.id,
            JSON.stringify(prev),
            invocationId,
            input.feishuRootOmId?.trim() || null,
            input.feishuOmtId?.trim() || null,
            nowIso,
            topicId,
          );
      }

      this.db
        .query(
          "INSERT OR IGNORE INTO personal_topic_invocations(invocation_id,topic_id,task_id,created_at) VALUES(?,?,?,?)",
        )
        .run(invocationId, topicId, createdTask.id, nowIso);

      this.store.addEvent("topic_started", `Topic "${doc.title}" queued worker task`, createdTask.id, {
        topicId,
        invocationId,
        newTopic,
      });

      return {
        status: "started",
        topicId,
        title: doc.title,
        taskId: createdTask.id,
        duplicate: false,
        newTopic,
      };
    });
  }

  attachTopicFeishuThread(input: AttachTopicFeishuThreadInput): TopicRecord | null {
    return attachTopicFeishuThread(this.db, input);
  }

  findTopicByFeishuAnchor(anchor: string | FeishuTopicAnchorQuery): TopicRecord | null {
    return findTopicByFeishuAnchor(this.db, anchor);
  }

  listTopics(): TopicSummary[] {
    const docs = this.memory.list("topics");
    const rows = this.db.query("SELECT * FROM personal_topics").all() as TopicRow[];
    const byId = new Map<string, TopicRecord>(rows.map(r => [r.topic_id, mapTopicRow(r)]));
    return docs.map(doc => {
      const rec = byId.get(doc.id);
      const currentTask = rec?.currentTaskId ? this.store.getTask(rec.currentTaskId) : undefined;
      const allowAgentWrites = rec ? rec.allowAgentWrites && doc.agentWrites !== "disabled" : doc.agentWrites !== "disabled";
      return {
        id: doc.id,
        title: doc.title,
        summary: doc.summary,
        updatedAt: doc.updatedAt,
        archived: !allowAgentWrites,
        allowAgentWrites,
        ...(rec?.feishuRootOmId ? { feishuRootOmId: rec.feishuRootOmId } : {}),
        ...(rec?.feishuOmtId ? { feishuOmtId: rec.feishuOmtId } : {}),
        revision: doc.revision,
        ...(rec?.currentTaskId ? { currentTaskId: rec.currentTaskId } : {}),
        ...(currentTask ? { currentTaskStatus: currentTask.status } : {}),
        previousTaskIds: rec?.previousTaskIds ?? [],
      };
    });
  }

  getTopicDetail(topicId: string): TopicDetail | null {
    const doc = this.memory.get("topics", topicId);
    if (!doc) return null;
    const row = this.db
      .query<TopicRow, SQLQueryBindings[]>("SELECT * FROM personal_topics WHERE topic_id=?")
      .get(topicId);
    const rec = row ? mapTopicRow(row) : undefined;
    const currentTask = rec?.currentTaskId ? this.store.getTask(rec.currentTaskId) : undefined;
    const allowAgentWrites = rec ? rec.allowAgentWrites && doc.agentWrites !== "disabled" : doc.agentWrites !== "disabled";
    return {
      topic: {
        id: doc.id,
        title: doc.title,
        summary: doc.summary,
        updatedAt: doc.updatedAt,
        archived: !allowAgentWrites,
        allowAgentWrites,
        ...(rec?.feishuRootOmId ? { feishuRootOmId: rec.feishuRootOmId } : {}),
        ...(rec?.feishuOmtId ? { feishuOmtId: rec.feishuOmtId } : {}),
        revision: doc.revision,
        ...(rec?.currentTaskId ? { currentTaskId: rec.currentTaskId } : {}),
        ...(currentTask ? { currentTaskStatus: currentTask.status } : {}),
        previousTaskIds: rec?.previousTaskIds ?? [],
      },
      document: doc,
      currentTask,
    };
  }

  /**
   * Archive/unarchive a topic under INV-05: sets `allow_agent_writes = 0` in SQLite FIRST,
   * commits the write-lock, and ONLY THEN triggers worker unsubscribe/termination callbacks.
   */
  setArchived(
    topicId: string,
    archived: boolean,
    expectedRevision: string,
    options?: ArchiveTopicCallbacks,
  ): SaveMemoryResult {
    return archiveTopicWithWriteLock(this.db, {
      topicId,
      archived,
      expectedRevision,
      ...options,
    });
  }

  /** Convenience INV-05 archive entrypoint with optional `expectedRevision` and post-lock callbacks. */
  archiveTopic(
    topicId: string,
    options?: Omit<ArchiveTopicInput, "topicId" | "archived">,
  ): SaveMemoryResult {
    return archiveTopicWithWriteLock(this.db, {
      topicId,
      archived: true,
      ...options,
    });
  }

  /** Direct topic note save with explicit `actor` ("owner" | "agent") check (INV-05). */
  writeTopicNotes(
    topicId: string,
    body: { text: string; summary?: string },
    expectedRevision: string,
    options?: { actor?: MemoryActor; nowIso?: string },
  ): SaveMemoryResult {
    return writeTopicNotes(this.db, {
      topicId,
      text: body.text,
      summary: body.summary,
      expectedRevision,
      actor: options?.actor ?? "owner",
      nowIso: options?.nowIso,
    });
  }

  /** Partial CAS Markdown patch on a topic's notes with INV-05 `actor` check. */
  patchTopicNotes(
    topicId: string,
    input: Omit<PatchMemoryDocInput, "docKey">,
  ): PatchMemoryDocResult {
    return patchTopicNotes(this.db, { ...input, topicId });
  }

  /**
   * Worker-scoped topic note save: enforces INV-05 (`allow_agent_writes === 0` + `actor === "agent"`
   * throws `TopicWriteLockedError`; `actor === "owner"` remains permitted) and strict topic isolation.
   */
  saveWorkerNotes(
    taskId: string,
    targetTopicId: string,
    body: { text: string; summary?: string },
    expectedRevision: string,
    options?: { actor?: MemoryActor; nowIso?: string },
  ): SaveMemoryResult {
    const actor: MemoryActor = options?.actor ?? "agent";
    assertTopicAgentWriteAllowed(this.db, targetTopicId, actor);
    if (actor === "agent") {
      const bound = this.topicForTask(taskId);
      if (!bound || bound.topicId !== targetTopicId) {
        return { status: "rejected", reason: "writes_disabled" };
      }
    }
    return this.memory.replace("topics", targetTopicId, body, expectedRevision, {
      actor,
      nowIso: options?.nowIso,
    });
  }

  /** Resolves the topic ID bound to a given proactive task, if any. */
  topicForTask(taskId: string): { topicId: string; title: string; invocationId?: string } | null {
    const binding = this.store.getSetting(`task-topic:${taskId}`);
    if (
      binding
      && typeof binding === "object"
      && !Array.isArray(binding)
      && typeof (binding as Record<string, unknown>).topicId === "string"
    ) {
      const b = binding as Record<string, unknown>;
      return {
        topicId: String(b.topicId),
        title: typeof b.title === "string" ? b.title : String(b.topicId),
        invocationId: typeof b.invocationId === "string" ? b.invocationId : undefined,
      };
    }
    return null;
  }
}

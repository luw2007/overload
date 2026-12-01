import type { Database, SQLQueryBindings } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { ProactiveStore } from "../proactive/store";
import type { Task } from "../proactive/types";
import { PersonalMemoryStore, type MemoryDocument, type SaveMemoryResult } from "./memory";
import { ensurePersonalAgentSchema } from "./schema";

export interface TopicRecord {
  readonly id: string;
  readonly title: string;
  readonly currentTaskId?: string;
  readonly previousTaskIds: readonly string[];
  readonly lastInvocationId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TopicSummary {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly updatedAt: string;
  readonly archived: boolean;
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Persistent Topic & Worker Delegation service inspired by `diggerhq/openmuse`:
 * - Each topic owns one revision-checked memory document (`topics/<id>`).
 * - `startTopic` is strictly idempotent by `invocationId` so transport or scheduler
 *   retries converge on the exact same topic and worker task without duplicate work.
 * - Archive state is authoritative on the memory document (`agentWrites === "disabled"`).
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
      if (doc.agentWrites === "disabled") {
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

      const existingRecord = this.db
        .query<TopicRow, SQLQueryBindings[]>("SELECT * FROM personal_topics WHERE topic_id=?")
        .get(topicId);

      if (!existingRecord) {
        this.db
          .query(
            "INSERT INTO personal_topics(topic_id,title,current_task_id,previous_task_ids,last_invocation_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
          )
          .run(topicId, doc.title, createdTask.id, "[]", invocationId, nowIso, nowIso);
      } else {
        const rec = mapTopicRow(existingRecord);
        const prev = rec.currentTaskId && rec.currentTaskId !== createdTask.id
          ? [...rec.previousTaskIds, rec.currentTaskId]
          : [...rec.previousTaskIds];
        this.db
          .query(
            "UPDATE personal_topics SET title=?,current_task_id=?,previous_task_ids=?,last_invocation_id=?,updated_at=? WHERE topic_id=?",
          )
          .run(doc.title, createdTask.id, JSON.stringify(prev), invocationId, nowIso, topicId);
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

  listTopics(): TopicSummary[] {
    const docs = this.memory.list("topics");
    const rows = this.db.query<TopicRow, []>("SELECT * FROM personal_topics").all();
    const byId = new Map(rows.map(r => [r.topic_id, mapTopicRow(r)]));
    return docs.map(doc => {
      const rec = byId.get(doc.id);
      const currentTask = rec?.currentTaskId ? this.store.getTask(rec.currentTaskId) : undefined;
      return {
        id: doc.id,
        title: doc.title,
        summary: doc.summary,
        updatedAt: doc.updatedAt,
        archived: doc.agentWrites === "disabled",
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
    return {
      topic: {
        id: doc.id,
        title: doc.title,
        summary: doc.summary,
        updatedAt: doc.updatedAt,
        archived: doc.agentWrites === "disabled",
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
   * Archive/unarchive a topic. Disables `agentWrites` on the memory document FIRST so
   * no active worker can save after archival, matching `diggerhq/openmuse`'s safety invariant.
   */
  setArchived(topicId: string, archived: boolean, expectedRevision: string): SaveMemoryResult {
    return this.memory.patch(
      "topics",
      topicId,
      { agentWrites: archived ? "disabled" : "enabled" },
      expectedRevision,
    );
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

  /**
   * Worker-scoped topic note save: enforces strict topic isolation (a worker may ONLY
   * write to its own bound `topicId`) and checks `agentWrites !== "disabled"` + CAS revision.
   */
  saveWorkerNotes(
    taskId: string,
    targetTopicId: string,
    body: { text: string; summary?: string },
    expectedRevision: string,
  ): SaveMemoryResult {
    const bound = this.topicForTask(taskId);
    if (!bound || bound.topicId !== targetTopicId) {
      return { status: "rejected", reason: "writes_disabled" };
    }
    return this.memory.replace("topics", targetTopicId, body, expectedRevision, { actor: "agent" });
  }
}

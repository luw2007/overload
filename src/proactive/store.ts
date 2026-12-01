import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isRecord,
  type Action,
  type Approval,
  type EventRecord,
  type Observation,
  type PlanNode,
  type Run,
  type SourceHealthRecord,
  type SourceResult,
  type Task,
  type TaskStatus,
  type ToolRecord,
} from "./types";

const now = () => new Date().toISOString();
const json = (value: unknown) => JSON.stringify(value ?? null);
const parse = <T>(value: unknown, fallback: T): T => {
  try {
    return value == null ? fallback : (JSON.parse(String(value)) as T);
  } catch {
    return fallback;
  }
};

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

export function payloadDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function required(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

interface TaskRow {
  id: string;
  title: string;
  description: string;
  category: string;
  level: number;
  priority: number;
  status: TaskStatus;
  source_ids: string;
  parent_id: string | null;
  dependencies: string;
  created_at: string;
  updated_at: string;
  attempts: number;
  next_run_at: string | null;
  error: string | null;
  artifact: string | null;
  plan: string | null;
  dedupe_key: string | null;
}

interface RunRow {
  id: string;
  task_id: string;
  runtime: string;
  status: string;
  started_at: string;
  ended_at: string | null;
  attempt: number | null;
  error: string | null;
  usage: string | null;
  workspace: string | null;
  artifact: string | null;
}

interface ApprovalRow {
  id: string;
  task_id: string;
  action: string;
  digest: string;
  status: Approval["status"];
  created_at: string;
  updated_at: string;
  result: string | null;
}

interface ObservationRow {
  id: string;
  source: string;
  external_id: string;
  title: string;
  body: string;
  url: string | null;
  occurred_at: string;
  metadata: string;
}

interface ToolRow {
  id: string;
  run_id: string;
  name: string;
  input: string;
  output: string;
  status: string;
  created_at: string;
}

interface EventRow {
  id: string;
  kind: string;
  message: string;
  entity_id: string | null;
  data: string | null;
  created_at: string;
}

interface SettingRow {
  value: string;
}

interface CountRow {
  n: number;
}

const VALID_ACTION_KINDS = new Set([
  "deliver_local",
  "lark_message",
  "lark_task",
  "github_comment",
  "github_pull_request",
]);

export class ProactiveStore {
  readonly stateDir: string;
  private db: Database;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try { chmodSync(stateDir, 0o700); } catch {}
    this.db = new Database(join(stateDir, "proactive.sqlite"));
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS observations(
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        external_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        url TEXT,
        occurred_at TEXT NOT NULL,
        metadata TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(source, external_id, fingerprint)
      );
      CREATE TABLE IF NOT EXISTS source_health(
        source TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        last_success_at TEXT,
        error TEXT,
        coverage TEXT,
        details TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks(
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        category TEXT NOT NULL,
        level INTEGER NOT NULL,
        priority INTEGER NOT NULL,
        status TEXT NOT NULL,
        source_ids TEXT NOT NULL,
        parent_id TEXT,
        dependencies TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_run_at TEXT,
        error TEXT,
        artifact TEXT,
        plan TEXT,
        dedupe_key TEXT UNIQUE
      );
      CREATE TABLE IF NOT EXISTS runs(
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        runtime TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        attempt INTEGER,
        error TEXT,
        usage TEXT,
        workspace TEXT,
        artifact TEXT
      );
      CREATE TABLE IF NOT EXISTS tools(
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id),
        name TEXT NOT NULL,
        input TEXT NOT NULL,
        output TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS approvals(
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        action TEXT NOT NULL,
        digest TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        result TEXT
      );
      CREATE TABLE IF NOT EXISTS events(
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        entity_id TEXT,
        data TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_claim_idx ON tasks(status, next_run_at, priority, created_at);
      CREATE INDEX IF NOT EXISTS runs_task_idx ON runs(task_id);
      CREATE INDEX IF NOT EXISTS events_created_idx ON events(created_at);
    `);
  }

  close() {
    this.db.close();
  }

  atomic<T>(work: () => T): T {
    return this.db.transaction(work)();
  }

  private mapTask(row: TaskRow): Task {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      category: row.category,
      level: row.level,
      priority: row.priority,
      status: row.status,
      sourceIds: parse<string[]>(row.source_ids, []),
      parentId: row.parent_id ?? undefined,
      dependencies: parse<string[]>(row.dependencies, []),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      attempts: row.attempts,
      nextRunAt: row.next_run_at ?? undefined,
      error: row.error ?? undefined,
      artifact: row.artifact ?? undefined,
      plan: row.plan ? parse<PlanNode[]>(row.plan, []) : undefined,
      dedupeKey: row.dedupe_key ?? undefined,
    };
  }

  private mapRun(row: RunRow): Run {
    return {
      id: row.id,
      taskId: row.task_id,
      runtime: row.runtime,
      status: row.status,
      startedAt: row.started_at,
      endedAt: row.ended_at ?? undefined,
      attempt: row.attempt ?? undefined,
      error: row.error ?? undefined,
      usage: parse<unknown>(row.usage, undefined),
      workspace: row.workspace ?? undefined,
      artifact: row.artifact ?? undefined,
    };
  }

  private mapApproval(row: ApprovalRow): Approval {
    return {
      id: row.id,
      taskId: row.task_id,
      action: parse<Action>(row.action, { kind: "deliver_local", payload: {} }),
      digest: row.digest,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      result: parse<unknown>(row.result, undefined),
    };
  }

  ingest(result: SourceResult): { inserted: number; ids: string[] } {
    required(result.source && result.coverage, "invalid source result");
    const ids: string[] = [];
    let inserted = 0;
    this.db.transaction(() => {
      for (const o of result.observations) {
        required(o.source === result.source && o.externalId && o.title, "invalid observation");
        const fingerprint = payloadDigest({
          title: o.title,
          body: o.body,
          url: o.url,
          occurredAt: o.occurredAt,
          metadata: o.metadata,
        });
        const id = randomUUID();
        const r = this.db
          .query("INSERT OR IGNORE INTO observations VALUES(?,?,?,?,?,?,?,?,?,?)")
          .run(id, o.source, o.externalId, o.title, o.body, o.url ?? null, o.occurredAt, json(o.metadata ?? {}), fingerprint, now());
        if (r.changes) {
          inserted++;
          ids.push(id);
        }
      }
      if (result.cursor !== undefined) {
        this.setSetting(`cursor:${result.source}`, result.cursor);
      }
      this.db
        .query(
          "INSERT INTO source_health VALUES(?,?,?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET status='healthy',last_success_at=excluded.last_success_at,error=NULL,coverage=excluded.coverage,details=excluded.details,updated_at=excluded.updated_at",
        )
        .run(result.source, "healthy", now(), null, result.coverage, result.details ?? null, now());
    })();
    return { inserted, ids };
  }

  recordSourceError(source: string, error: string) {
    required(source && error, "source and error required");
    this.db
      .query(
        "INSERT INTO source_health VALUES(?,?,?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET status='error',error=excluded.error,updated_at=excluded.updated_at",
      )
      .run(source, "error", null, error, null, null, now());
  }

  listObservations(limit = 100): Observation[] {
    return this.db
      .query<ObservationRow, SQLQueryBindings[]>("SELECT * FROM observations ORDER BY occurred_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(limit, 1000)))
      .map(row => ({
        id: row.id,
        source: row.source,
        externalId: row.external_id,
        title: row.title,
        body: row.body,
        url: row.url ?? undefined,
        occurredAt: row.occurred_at,
        metadata: parse<Record<string, unknown>>(row.metadata, {}),
      }));
  }

  getObservation(id: string): Observation | undefined {
    const row = this.db.query<ObservationRow, SQLQueryBindings[]>("SELECT * FROM observations WHERE id=?").get(id);
    return row
      ? {
          id: row.id,
          source: row.source,
          externalId: row.external_id,
          title: row.title,
          body: row.body,
          url: row.url ?? undefined,
          occurredAt: row.occurred_at,
          metadata: parse<Record<string, unknown>>(row.metadata, {}),
        }
      : undefined;
  }

  sourceHealth(): SourceHealthRecord[] {
    return this.db
      .query<SourceHealthRecord, []>("SELECT source,status,last_success_at AS lastSuccessAt,error,coverage,details FROM source_health ORDER BY source")
      .all();
  }

  createTask(input: Partial<Task> & { title: string; description: string }): Task {
    required(input.title.trim() && input.description.trim(), "title and description required");
    const level = input.level ?? 1;
    const priority = input.priority ?? 3;
    required(Number.isInteger(level) && level >= 1 && level <= 5, "level must be 1..5");
    required(Number.isInteger(priority) && priority >= 1 && priority <= 5, "priority must be 1..5");
    const dependencies = input.dependencies ?? [];
    required(
      Array.isArray(dependencies) && dependencies.every(id => typeof id === "string" && id.length > 0),
      "invalid dependencies",
    );
    for (const dependency of dependencies) {
      required(this.getTask(dependency), "missing dependency");
    }
    const id = input.id ?? randomUUID();
    const time = now();
    try {
      this.db
        .query("INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(
          id,
          input.title,
          input.description,
          input.category ?? "general",
          level,
          priority,
          input.status ?? "ready",
          json(input.sourceIds ?? []),
          input.parentId ?? null,
          json(dependencies),
          time,
          time,
          0,
          input.nextRunAt ?? null,
          null,
          input.artifact ?? null,
          input.plan ? json(input.plan) : null,
          input.dedupeKey ?? null,
        );
    } catch (e) {
      if (input.dedupeKey && String(e).includes("UNIQUE")) {
        const found = this.db.query<TaskRow, SQLQueryBindings[]>("SELECT * FROM tasks WHERE dedupe_key=?").get(input.dedupeKey);
        required(found, "deduplicated task not found");
        return this.mapTask(found);
      }
      throw e;
    }
    return this.getTask(id)!;
  }

  getTask(id: string): Task | undefined {
    const row = this.db.query<TaskRow, SQLQueryBindings[]>("SELECT * FROM tasks WHERE id=?").get(id);
    return row ? this.mapTask(row) : undefined;
  }

  listTasks(): Task[] {
    return this.db.query<TaskRow, []>("SELECT * FROM tasks ORDER BY priority, created_at").all().map(r => this.mapTask(r));
  }

  updateTask(id: string, patch: Partial<Task>): Task {
    const old = this.getTask(id);
    required(old, "task not found");
    const allowed: Record<string, string> = {
      title: "title",
      description: "description",
      category: "category",
      level: "level",
      priority: "priority",
      status: "status",
      sourceIds: "source_ids",
      parentId: "parent_id",
      dependencies: "dependencies",
      nextRunAt: "next_run_at",
      error: "error",
      artifact: "artifact",
      plan: "plan",
      dedupeKey: "dedupe_key",
    };
    const entries = Object.entries(patch).filter(([key]) => key in allowed);
    if (patch.level !== undefined) required(Number.isInteger(patch.level) && patch.level >= 1 && patch.level <= 5, "level must be 1..5");
    if (patch.priority !== undefined) required(Number.isInteger(patch.priority) && patch.priority >= 1 && patch.priority <= 5, "priority must be 1..5");
    if (!entries.length) return old;
    const values: SQLQueryBindings[] = entries.map(([key, value]) =>
      ["sourceIds", "dependencies", "plan"].includes(key)
        ? json(value)
        : typeof value === "string" || typeof value === "number"
          ? value
          : null,
    );
    const sql = entries.map(([key]) => `${allowed[key]}=?`).concat("updated_at=?").join(",");
    this.db.query(`UPDATE tasks SET ${sql} WHERE id=?`).run(...values, now(), id);
    return this.getTask(id)!;
  }

  claimTask(id: string): Task | undefined {
    const time = now();
    const row = this.db
      .query<TaskRow, SQLQueryBindings[]>(
        "UPDATE tasks SET status='running',attempts=attempts+1,updated_at=? WHERE id=? AND status IN ('ready','retry_wait') AND (next_run_at IS NULL OR next_run_at<=?) AND NOT EXISTS (SELECT 1 FROM json_each(tasks.dependencies) d LEFT JOIN tasks dep ON dep.id=d.value WHERE dep.status!='done') RETURNING *",
      )
      .get(time, id, time);
    return row ? this.mapTask(row) : undefined;
  }

  recoverInterrupted() {
    const time = now();
    this.db.transaction(() => {
      this.db
        .query("UPDATE tasks SET status='retry_wait',next_run_at=?,error='interrupted by process restart',updated_at=? WHERE status='running'")
        .run(time, time);
      this.db
        .query("UPDATE runs SET status='interrupted',ended_at=?,error=COALESCE(error,'process restarted') WHERE status='running'")
        .run(time);
      this.db
        .query("UPDATE approvals SET status='uncertain',result=?,updated_at=? WHERE status='executing'")
        .run(json({ error: "process restarted during action execution" }), time);
    })();
  }

  dailyRunCount(): number {
    const row = this.db.query<CountRow, []>("SELECT count(*) AS n FROM runs WHERE started_at>=date('now')").get();
    return row?.n ?? 0;
  }

  startRun(taskId: string, runtime: string): Run {
    const task = this.getTask(taskId);
    required(task?.status === "running", "task must be running");
    const id = randomUUID();
    const startedAt = now();
    this.db
      .query("INSERT INTO runs(id,task_id,runtime,status,started_at,attempt) VALUES(?,?,?,?,?,?)")
      .run(id, taskId, runtime, "running", startedAt, task.attempts);
    const row = this.db.query<RunRow, SQLQueryBindings[]>("SELECT * FROM runs WHERE id=?").get(id);
    required(row, "run not found");
    return this.mapRun(row);
  }

  finishRun(id: string, patch: Partial<Run>): Run {
    this.db
      .query("UPDATE runs SET status=?,ended_at=?,error=?,usage=?,workspace=?,artifact=? WHERE id=? AND status='running'")
      .run(
        patch.status ?? "finished",
        now(),
        patch.error ?? null,
        patch.usage === undefined ? null : json(patch.usage),
        patch.workspace ?? null,
        patch.artifact ?? null,
        id,
      );
    const row = this.db.query<RunRow, SQLQueryBindings[]>("SELECT * FROM runs WHERE id=?").get(id);
    required(row, "run not found");
    return this.mapRun(row);
  }

  listRuns(taskId?: string): Run[] {
    const query = taskId
      ? this.db.query<RunRow, SQLQueryBindings[]>("SELECT * FROM runs WHERE task_id=? ORDER BY started_at DESC")
      : this.db.query<RunRow, []>("SELECT * FROM runs ORDER BY started_at DESC");
    return (taskId ? query.all(taskId) : query.all()).map(r => this.mapRun(r));
  }

  recordTool(record: Partial<ToolRecord> & { runId: string; name: string; input: unknown; output: unknown; status: string }): ToolRecord {
    const id = record.id ?? randomUUID();
    const createdAt = record.createdAt ?? now();
    this.db
      .query("INSERT INTO tools VALUES(?,?,?,?,?,?,?)")
      .run(id, record.runId, record.name, json(record.input), json(record.output), record.status, createdAt);
    return { ...record, id, createdAt };
  }

  listTools(runId?: string): ToolRecord[] {
    const query = runId
      ? this.db.query<ToolRow, SQLQueryBindings[]>("SELECT * FROM tools WHERE run_id=? ORDER BY created_at")
      : this.db.query<ToolRow, []>("SELECT * FROM tools ORDER BY created_at DESC");
    return (runId ? query.all(runId) : query.all()).map(row => ({
      id: row.id,
      runId: row.run_id,
      name: row.name,
      input: parse<unknown>(row.input, null),
      output: parse<unknown>(row.output, null),
      status: row.status,
      createdAt: row.created_at,
    }));
  }

  createApproval(taskId: string, action: Action): Approval {
    required(this.getTask(taskId), "task not found");
    required(
      action && VALID_ACTION_KINDS.has(action.kind) && isRecord(action.payload),
      "invalid action",
    );
    const id = randomUUID();
    const time = now();
    const d = payloadDigest(action);
    this.db
      .query("INSERT INTO approvals VALUES(?,?,?,?,?,?,?,?)")
      .run(id, taskId, canonicalJson(action), d, "pending", time, time, null);
    const row = this.db.query<ApprovalRow, SQLQueryBindings[]>("SELECT * FROM approvals WHERE id=?").get(id);
    required(row, "approval not found");
    return this.mapApproval(row);
  }

  getApproval(id: string): Approval | undefined {
    const row = this.db.query<ApprovalRow, SQLQueryBindings[]>("SELECT * FROM approvals WHERE id=?").get(id);
    return row ? this.mapApproval(row) : undefined;
  }

  listApprovals(): Approval[] {
    return this.db.query<ApprovalRow, []>("SELECT * FROM approvals ORDER BY created_at DESC").all().map(r => this.mapApproval(r));
  }

  listPendingApprovals(): Approval[] {
    return this.db
      .query<ApprovalRow, []>("SELECT * FROM approvals WHERE status='pending' ORDER BY created_at DESC")
      .all()
      .map(r => this.mapApproval(r));
  }

  decideApproval(id: string, decision: "approve" | "reject", d: string): Approval {
    required(decision === "approve" || decision === "reject", "invalid decision");
    return this.db.transaction(() => {
      const status = decision === "approve" ? "approved" : "rejected";
      const row = this.db
        .query<ApprovalRow, SQLQueryBindings[]>(
          "UPDATE approvals SET status=?,updated_at=? WHERE id=? AND status='pending' AND digest=? RETURNING *",
        )
        .get(status, now(), id, d);
      required(row, "approval missing, already decided, or digest mismatch");
      if (decision === "reject" && this.getTask(row.task_id)?.status !== "cancelled") {
        this.updateTask(row.task_id, { status: "blocked", error: "用户已拒绝审批操作；不可自动重试或重新提交。" });
      }
      return this.mapApproval(row);
    })();
  }

  claimApproval(id: string): Approval | undefined {
    const row = this.db
      .query<ApprovalRow, SQLQueryBindings[]>(
        "UPDATE approvals SET status='executing',updated_at=? WHERE id=? AND status='approved' AND EXISTS (SELECT 1 FROM tasks WHERE tasks.id=approvals.task_id AND tasks.status!='cancelled') RETURNING *",
      )
      .get(now(), id);
    return row ? this.mapApproval(row) : undefined;
  }

  finishApproval(id: string, status: "succeeded" | "failed" | "uncertain", result: unknown): Approval {
    const row = this.db
      .query<ApprovalRow, SQLQueryBindings[]>(
        "UPDATE approvals SET status=?,result=?,updated_at=? WHERE id=? AND status='executing' RETURNING *",
      )
      .get(status, json(result), now(), id);
    required(row, "approval not executing");
    return this.mapApproval(row);
  }

  addEvent(kind: string, message: string, entityId?: string, data?: unknown): string {
    const id = randomUUID();
    const createdAt = now();
    this.db
      .query("INSERT INTO events VALUES(?,?,?,?,?,?)")
      .run(id, kind, message, entityId ?? null, data === undefined ? null : json(data), createdAt);
    return id;
  }

  listEvents(limit = 200): EventRecord[] {
    return this.db
      .query<EventRow, SQLQueryBindings[]>("SELECT * FROM events ORDER BY created_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(limit, 1000)))
      .map(row => ({
        id: row.id,
        kind: row.kind,
        message: row.message,
        entityId: row.entity_id ?? undefined,
        data: parse<unknown>(row.data, undefined),
        createdAt: row.created_at,
      }));
  }

  getContext(): unknown {
    return this.getSetting("context") ?? { preferences: [], observations: [] };
  }

  saveContext(value: unknown, source: "inferred" | "user" = "inferred") {
    if (source === "user") {
      required(isRecord(value), "context must be an object");
      this.setSetting("context", value);
      return;
    }
    const previous = this.getContext();
    const prior = isRecord(previous) ? previous : {};
    const incoming = isRecord(value) ? value : {};
    const oldPreferences = Array.isArray(prior.preferences) ? prior.preferences : [];
    const confirmed = oldPreferences.filter(p => isRecord(p) && p.confirmed === true);
    const incomingPreferences = Array.isArray(incoming.preferences)
      ? incoming.preferences.filter(p => !(isRecord(p) && p.confirmed === true))
      : [];
    this.setSetting("context", { ...prior, ...incoming, preferences: [...confirmed, ...incomingPreferences] });
  }

  getSetting(key: string): unknown {
    const row = this.db.query<SettingRow, SQLQueryBindings[]>("SELECT value FROM settings WHERE key=?").get(key);
    return row ? parse<unknown>(row.value, undefined) : undefined;
  }

  setSetting(key: string, value: unknown) {
    this.db
      .query("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
      .run(key, json(value), now());
  }

  createPlanChildren(parentId: string, nodes: PlanNode[]) {
    const parent = this.getTask(parentId);
    required(parent, "parent missing");
    required(!parent.plan, "parent already planned");
    const ids = new Set(nodes.map(n => n.id));
    required(
      ids.size === nodes.length
        && nodes.every(
          n =>
            n.id
            && n.title
            && n.instructions
            && ["analyze", "research", "document", "code"].includes(n.kind)
            && n.dependencies.every(d => ids.has(d) && d !== n.id),
        ),
      "invalid plan nodes",
    );
    const edges = new Map(nodes.map(n => [n.id, n.dependencies]));
    const visiting = new Set<string>();
    const done = new Set<string>();
    const visit = (id: string): void => {
      if (visiting.has(id)) throw new Error("plan dependency cycle");
      if (done.has(id)) return;
      visiting.add(id);
      edges.get(id)!.forEach(visit);
      visiting.delete(id);
      done.add(id);
    };
    nodes.forEach(n => visit(n.id));
    const childIds = new Map(nodes.map(node => [node.id, randomUUID()]));
    const time = now();
    this.db.transaction(() => {
      this.updateTask(parentId, { plan: nodes, status: "blocked" });
      for (const n of nodes) {
        const childId = childIds.get(n.id)!;
        this.db
          .query("INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
          .run(
            childId,
            n.title,
            n.instructions,
            n.kind,
            parent.level,
            parent.priority,
            "ready",
            json(parent.sourceIds),
            parentId,
            json(n.dependencies.map(dep => childIds.get(dep)!)),
            time,
            time,
            0,
            null,
            null,
            null,
            null,
            `plan:${parentId}:${n.id}`,
          );
      }
    })();
  }

  refreshParent(parentId: string): Task | undefined {
    const children = this.listTasks().filter(t => t.parentId === parentId);
    if (!children.length) return this.getTask(parentId);
    if (children.some(c => c.status === "failed" || c.status === "blocked" || c.status === "cancelled")) {
      return this.updateTask(parentId, { status: "blocked", error: "one or more plan children did not complete" });
    }
    if (children.every(c => c.status === "done")) {
      try {
        const artifacts = children.map(child => {
          required(child.artifact, "completed child has no artifact");
          return {
            taskId: child.id,
            path: child.artifact,
            digest: createHash("sha256").update(readFileSync(child.artifact)).digest("hex"),
          };
        });
        const directory = join(this.stateDir, "artifacts", parentId);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const artifact = join(directory, "aggregate.md");
        writeFileSync(
          artifact,
          [
            "# Verified plan aggregate",
            "",
            ...artifacts.flatMap(item => [
              `## ${item.taskId}`,
              `Artifact: ${item.path}`,
              `SHA-256: ${item.digest}`,
              "",
              readFileSync(item.path, "utf8"),
              "",
            ]),
          ].join("\n"),
          { mode: 0o600 },
        );
        readFileSync(artifact, "utf8");
        return this.updateTask(parentId, { status: "done", artifact, error: undefined });
      } catch (error) {
        return this.updateTask(parentId, {
          status: "blocked",
          error: error instanceof Error ? error.message : "aggregate artifact failed",
        });
      }
    }
    return this.updateTask(parentId, { status: "blocked" });
  }
}

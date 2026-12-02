import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syncProactiveWork, type Work, type WorkAuthority, type WorkOrigin } from "../control/store";
import { openMailbox } from "../decision-bot/mailbox";
import {
  ensureProactiveReceiptColumns,
  getExternalMessageReceipt,
  markExternalMessageRecalled,
  recordExternalMessageReceipt,
  type ExternalMessageReceipt,
  type MarkExternalMessageRecalledInput,
  type MarkExternalMessageRecalledResult,
  type RecordExternalMessageReceiptInput,
} from "../decision-bot/schema";
import { loadDomains, matchDomainForSignal } from "./domains";
import { MessageFilterStore, matchesMessageFilter, messageContext } from "./message-filters";
import {
  canonicalJson,
  defaultProactiveWorkContract,
  ensureProactiveSchema,
  payloadDigest,
  PROACTIVE_SCHEMA,
  required,
  VALID_ACTION_KINDS,
  verifyFrozenGoalFile,
  workStateForTaskStatus,
  writeFrozenGoalFile,
  type ApprovalRow,
  type CountRow,
  type EventRow,
  type ObservationRow,
  type RunRow,
  type SettingRow,
  type TaskRow,
  type ToolRow,
} from "./store-schema";
import {
  defaultProactiveControlPath,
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

export {
  canonicalJson,
  ensureProactiveSchema,
  ensureProactiveReceiptColumns,
  getExternalMessageReceipt,
  markExternalMessageRecalled,
  payloadDigest,
  PROACTIVE_SCHEMA,
  recordExternalMessageReceipt,
  type ExternalMessageReceipt,
  type MarkExternalMessageRecalledInput,
  type MarkExternalMessageRecalledResult,
  type RecordExternalMessageReceiptInput,
};

const now = () => new Date().toISOString();
const json = (value: unknown) => JSON.stringify(value ?? null);
const parse = <T>(value: unknown, fallback: T): T => {
  try {
    return value == null ? fallback : (JSON.parse(String(value)) as T);
  } catch {
    return fallback;
  }
};

export interface ProactiveStoreOptions {
  /** Share an already-open Control/Mailbox Database handle without taking close ownership. */
  db?: Database;
  /** Explicit Control/Mailbox SQLite path (defaults to authoritative orchestrator-answers.db, or <stateDir>/control.db in isolated tests). */
  controlPath?: string;
}

export class ProactiveStore {
  readonly stateDir: string;
  readonly controlPath: string;
  private readonly db: Database;
  private readonly ownsDb: boolean;

  constructor(stateDir: string, options?: ProactiveStoreOptions) {
    this.stateDir = stateDir;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try { chmodSync(stateDir, 0o700); } catch {}

    if (options?.db) {
      this.db = options.db;
      this.ownsDb = false;
      this.controlPath = options.controlPath ?? ":shared:";
    } else {
      const resolvedControl = options?.controlPath?.trim() || defaultProactiveControlPath(stateDir);
      this.controlPath = resolvedControl;
      this.db = openMailbox(resolvedControl);
      this.ownsDb = true;
    }
    ensureProactiveSchema(this.db);
    ensureProactiveReceiptColumns(this.db);
  }

  /** Underlying authoritative Control/Mailbox Database connection for atomic cross-domain transactions. */
  get database(): Database {
    return this.db;
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close();
    }
  }

  /** Executes `work` inside an IMMEDIATE SQLite transaction to prevent read-to-write lock upgrade SQLITE_BUSY deadlocks. */
  atomic<T>(work: () => T): T {
    if (this.db.inTransaction) {
      return work();
    }
    return this.db.transaction(work).immediate();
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
      authority: (row.authority as WorkAuthority | null | undefined) ?? undefined,
      origin: row.origin_json ? parse<WorkOrigin | undefined>(row.origin_json, undefined) : undefined,
      workspaceKey: row.workspace_key ?? undefined,
      cwd: row.cwd ?? undefined,
      goalDigest: row.goal_digest ?? undefined,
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
    this.atomic(() => {
      const filters = new MessageFilterStore(this.db).list();
      for (const o of result.observations) {
        required(o.source === result.source && o.externalId && o.title, "invalid observation");
        const message = messageContext(o);
        if (message && matchesMessageFilter(message, filters)) continue;
        const fingerprint = payloadDigest({
          title: o.title,
          body: o.body,
          url: o.url,
          occurredAt: o.occurredAt,
          metadata: o.metadata,
        });
        const id = randomUUID();
        const r = this.db
          .query("INSERT OR IGNORE INTO proactive_observations VALUES(?,?,?,?,?,?,?,?,?,?)")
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
          "INSERT INTO proactive_source_health VALUES(?,?,?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET status='healthy',last_success_at=excluded.last_success_at,error=NULL,coverage=excluded.coverage,details=excluded.details,updated_at=excluded.updated_at",
        )
        .run(result.source, "healthy", now(), null, result.coverage, result.details ?? null, now());
    });
    return { inserted, ids };
  }

  recordSourceError(source: string, error: string): void {
    required(source && error, "source and error required");
    this.atomic(() => {
      this.db
        .query(
          "INSERT INTO proactive_source_health VALUES(?,?,?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET status='error',error=excluded.error,updated_at=excluded.updated_at",
        )
        .run(source, "error", null, error, null, null, now());
    });
  }

  listObservations(limit = 100): Observation[] {
    const filters = new MessageFilterStore(this.db).list();
    const observations: Observation[] = [];
    const max = Math.max(1, Math.min(limit, 1000));
    // Apply rules before the display limit so muted history cannot starve other sources.
    for (const row of this.db.query<ObservationRow, []>("SELECT * FROM proactive_observations ORDER BY occurred_at DESC").iterate()) {
      const observation: Observation = {
        id: row.id, source: row.source, externalId: row.external_id, title: row.title,
        body: row.body, url: row.url ?? undefined, occurredAt: row.occurred_at,
        metadata: parse<Record<string, unknown>>(row.metadata, {}),
      };
      const message = messageContext(observation);
      if (message && matchesMessageFilter(message, filters)) continue;
      observations.push(observation);
      if (observations.length >= max) break;
    }
    return observations;
  }

  getObservation(id: string): Observation | undefined {
    const row = this.db.query<ObservationRow, SQLQueryBindings[]>("SELECT * FROM proactive_observations WHERE id=?").get(id);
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

  getObservationByExternalId(source: string, externalId: string): Observation | undefined {
    const row = this.db.query<{ id: string }, [string, string]>("SELECT id FROM proactive_observations WHERE source=? AND external_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(source, externalId);
    return row ? this.getObservation(row.id) : undefined;
  }

  sourceHealth(): SourceHealthRecord[] {
    return this.db
      .query<SourceHealthRecord, []>("SELECT source,status,last_success_at AS lastSuccessAt,error,coverage,details FROM proactive_source_health ORDER BY source")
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
    return this.atomic(() => {
      for (const dependency of dependencies) {
        required(this.getTask(dependency), "missing dependency");
      }
      const id = input.id ?? randomUUID();
      const time = now();
      const sourceIds = input.sourceIds ?? [];
      const observations = sourceIds.map(sid => this.getObservation(sid)).filter((o): o is Observation => Boolean(o));
      const domains = loadDomains(this.stateDir);
      const matchedDomain =
        (input.workspaceKey ? domains.find(d => d.id === input.workspaceKey) : undefined)
        ?? matchDomainForSignal(
          {
            source: observations[0]?.source ?? input.category ?? "proactive",
            title: input.title,
            summary: input.description,
          },
          domains,
        );
      const workspaceKey = input.workspaceKey ?? matchedDomain?.id;
      const cwd = input.cwd ?? matchedDomain?.cwd ?? this.stateDir;
      const authority: WorkAuthority =
        input.authority ?? (sourceIds.length > 0 && input.status !== "running" ? "clue" : "owner_instruction");
      const verbatimFromObs = observations
        .map(o => `[${o.source}:${o.externalId}] ${o.title}\n${o.body}`)
        .join("\n---\n")
        .trim();
      const origin: WorkOrigin = input.origin ?? {
        source_kind: observations[0]?.source ?? input.category ?? "proactive",
        source_ids: sourceIds,
        verbatim_text: verbatimFromObs || `${input.title}\n${input.description}`,
        ...(workspaceKey ? { workspace_key: workspaceKey } : {}),
        ...(cwd ? { cwd } : {}),
      };
      const status = input.status ?? "ready";
      const goalDigest = writeFrozenGoalFile(this.stateDir, id, input.title, input.description, authority, origin);
      try {
        this.db
          .query(
            `INSERT INTO proactive_tasks(
              id,title,description,category,level,priority,status,source_ids,parent_id,dependencies,
              created_at,updated_at,attempts,next_run_at,error,artifact,plan,dedupe_key,
              authority,origin_json,workspace_key,cwd,goal_digest
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            id,
            input.title,
            input.description,
            input.category ?? "general",
            level,
            priority,
            status,
            json(sourceIds),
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
            authority,
            json(origin),
            workspaceKey ?? null,
            cwd ?? null,
            goalDigest,
          );
      } catch (e) {
        if (input.dedupeKey && String(e).includes("UNIQUE")) {
          const found = this.db.query<TaskRow, SQLQueryBindings[]>("SELECT * FROM proactive_tasks WHERE dedupe_key=?").get(input.dedupeKey);
          required(found, "deduplicated task not found");
          return this.mapTask(found);
        }
        throw e;
      }
      syncProactiveWork(this.db, {
        work_id: id,
        title: input.title,
        source: "proactive",
        source_id: `proactive:task:${id}`,
        state: workStateForTaskStatus(status),
        parent_work_id: input.parentId ?? null,
        authority,
        origin,
        priority,
        dedupe_key: input.dedupeKey ?? null,
        attempt_count: 0,
        next_run_at: input.nextRunAt ? Date.parse(input.nextRunAt) || null : null,
        goal_digest: goalDigest,
        contract: defaultProactiveWorkContract(input.title, cwd),
      });
      return this.getTask(id)!;
    });
  }

  getTask(id: string): Task | undefined {
    const row = this.db.query<TaskRow, SQLQueryBindings[]>("SELECT * FROM proactive_tasks WHERE id=?").get(id);
    return row ? this.mapTask(row) : undefined;
  }

  listTasks(): Task[] {
    return this.db.query<TaskRow, []>("SELECT * FROM proactive_tasks ORDER BY priority, created_at").all().map(r => this.mapTask(r));
  }

  updateTask(id: string, patch: Partial<Task>): Task {
    return this.atomic(() => {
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
        authority: "authority",
        workspaceKey: "workspace_key",
        cwd: "cwd",
      };
      if (patch.status === "done") {
        verifyFrozenGoalFile(this.stateDir, id, old.goalDigest);
      }
      const entries = Object.entries(patch).filter(([key]) => key in allowed);
      if (patch.level !== undefined) required(Number.isInteger(patch.level) && patch.level >= 1 && patch.level <= 5, "level must be 1..5");
      if (patch.priority !== undefined) required(Number.isInteger(patch.priority) && patch.priority >= 1 && priorityOk(patch.priority), "priority must be 1..5");
      if (!entries.length) return old;
      const values: SQLQueryBindings[] = entries.map(([key, value]) =>
        ["sourceIds", "dependencies", "plan"].includes(key)
          ? json(value)
          : typeof value === "string" || typeof value === "number"
            ? value
            : null,
      );
      const sql = entries.map(([key]) => `${allowed[key]}=?`).concat("updated_at=?").join(",");
      this.db.query(`UPDATE proactive_tasks SET ${sql} WHERE id=?`).run(...values, now(), id);
      const updated = this.getTask(id)!;
      syncProactiveWork(this.db, {
        work_id: id,
        title: updated.title,
        source: "proactive",
        source_id: `proactive:task:${id}`,
        state: workStateForTaskStatus(updated.status),
        parent_work_id: updated.parentId ?? null,
        authority: updated.authority ?? "owner_instruction",
        origin: updated.origin ?? null,
        priority: updated.priority,
        dedupe_key: updated.dedupeKey ?? null,
        attempt_count: updated.attempts,
        next_run_at: updated.nextRunAt ? Date.parse(updated.nextRunAt) || null : null,
        goal_digest: updated.goalDigest ?? null,
      });
      return updated;
    });
  }

  claimTask(id: string): Task | undefined {
    return this.atomic(() => {
      const time = now();
      const row = this.db
        .query<TaskRow, SQLQueryBindings[]>(
          "UPDATE proactive_tasks SET status='running',attempts=attempts+1,updated_at=? WHERE id=? AND status IN ('ready','retry_wait') AND (next_run_at IS NULL OR next_run_at<=?) AND NOT EXISTS (SELECT 1 FROM json_each(proactive_tasks.dependencies) d LEFT JOIN proactive_tasks dep ON dep.id=d.value WHERE dep.status!='done') RETURNING *",
        )
        .get(time, id, time);
      if (!row) return undefined;
      const mapped = this.mapTask(row);
      syncProactiveWork(this.db, {
        work_id: mapped.id,
        title: mapped.title,
        source: "proactive",
        source_id: `proactive:task:${mapped.id}`,
        state: "active",
        parent_work_id: mapped.parentId ?? null,
        authority: mapped.authority ?? "owner_instruction",
        origin: mapped.origin ?? null,
        priority: mapped.priority,
        dedupe_key: mapped.dedupeKey ?? null,
        attempt_count: mapped.attempts,
        next_run_at: null,
        goal_digest: mapped.goalDigest ?? null,
      });
      return mapped;
    });
  }

  recoverInterrupted(staleExecutingMs = 90_000): number {
    const time = now();
    const cutoff = new Date(Date.now() - staleExecutingMs).toISOString();
    return this.atomic(() => {
      this.db
        .query("UPDATE proactive_tasks SET status='retry_wait',next_run_at=?,error='interrupted by process restart',updated_at=? WHERE status='running'")
        .run(time, time);
      const runs = this.db
        .query("UPDATE proactive_runs SET status='interrupted',ended_at=?,error=COALESCE(error,'process restarted') WHERE status='running'")
        .run(time);
      this.db
        .query("UPDATE proactive_approvals SET status='uncertain',result=?,updated_at=? WHERE status='executing' AND updated_at<=?")
        .run(json({ error: "process restarted during action execution" }), time, cutoff);
      return runs.changes;
    });
  }

  dailyRunCount(): number {
    const row = this.db.query<CountRow, []>("SELECT count(*) AS n FROM proactive_runs WHERE started_at>=date('now')").get();
    return row?.n ?? 0;
  }

  startRun(taskId: string, runtime: string): Run {
    return this.atomic(() => {
      const task = this.getTask(taskId);
      required(task?.status === "running", "task must be running");
      const id = randomUUID();
      const startedAt = now();
      this.db
        .query("INSERT INTO proactive_runs(id,task_id,runtime,status,started_at,attempt) VALUES(?,?,?,?,?,?)")
        .run(id, taskId, runtime, "running", startedAt, task.attempts);
      const row = this.db.query<RunRow, SQLQueryBindings[]>("SELECT * FROM proactive_runs WHERE id=?").get(id);
      required(row, "run not found");
      return this.mapRun(row);
    });
  }

  finishRun(id: string, patch: Partial<Run>): Run {
    return this.atomic(() => {
      this.db
        .query("UPDATE proactive_runs SET status=?,ended_at=?,error=?,usage=?,workspace=?,artifact=? WHERE id=? AND status='running'")
        .run(
          patch.status ?? "finished",
          now(),
          patch.error ?? null,
          patch.usage === undefined ? null : json(patch.usage),
          patch.workspace ?? null,
          patch.artifact ?? null,
          id,
        );
      const row = this.db.query<RunRow, SQLQueryBindings[]>("SELECT * FROM proactive_runs WHERE id=?").get(id);
      required(row, "run not found");
      return this.mapRun(row);
    });
  }

  listRuns(taskId?: string): Run[] {
    const query = taskId
      ? this.db.query<RunRow, SQLQueryBindings[]>("SELECT * FROM proactive_runs WHERE task_id=? ORDER BY started_at DESC")
      : this.db.query<RunRow, []>("SELECT * FROM proactive_runs ORDER BY started_at DESC");
    return (taskId ? query.all(taskId) : query.all()).map(r => this.mapRun(r));
  }

  recordTool(record: Partial<ToolRecord> & { runId: string; name: string; input: unknown; output: unknown; status: string }): ToolRecord {
    return this.atomic(() => {
      const id = record.id ?? randomUUID();
      const createdAt = record.createdAt ?? now();
      this.db
        .query("INSERT INTO proactive_tools VALUES(?,?,?,?,?,?,?)")
        .run(id, record.runId, record.name, json(record.input), json(record.output), record.status, createdAt);
      return { ...record, id, createdAt };
    });
  }

  listTools(runId?: string): ToolRecord[] {
    const query = runId
      ? this.db.query<ToolRow, SQLQueryBindings[]>("SELECT * FROM proactive_tools WHERE run_id=? ORDER BY created_at")
      : this.db.query<ToolRow, []>("SELECT * FROM proactive_tools ORDER BY created_at DESC");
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
    return this.atomic(() => {
      required(this.getTask(taskId), "task not found");
      required(
        action && VALID_ACTION_KINDS.has(action.kind) && isRecord(action.payload),
        "invalid action",
      );
      const id = randomUUID();
      const time = now();
      const d = payloadDigest(action);
      this.db
        .query("INSERT INTO proactive_approvals(id,task_id,action,digest,status,created_at,updated_at,result) VALUES(?,?,?,?,?,?,?,?)")
        .run(id, taskId, canonicalJson(action), d, "pending", time, time, null);
      const row = this.db.query<ApprovalRow, SQLQueryBindings[]>("SELECT * FROM proactive_approvals WHERE id=?").get(id);
      required(row, "approval not found");
      return this.mapApproval(row);
    });
  }

  getApproval(id: string): Approval | undefined {
    const row = this.db.query<ApprovalRow, SQLQueryBindings[]>("SELECT * FROM proactive_approvals WHERE id=?").get(id);
    return row ? this.mapApproval(row) : undefined;
  }

  listApprovals(): Approval[] {
    return this.db.query<ApprovalRow, []>("SELECT * FROM proactive_approvals ORDER BY created_at DESC").all().map(r => this.mapApproval(r));
  }

  listPendingApprovals(): Approval[] {
    return this.db
      .query<ApprovalRow, []>("SELECT * FROM proactive_approvals WHERE status='pending' ORDER BY created_at DESC")
      .all()
      .map(r => this.mapApproval(r));
  }

  decideApproval(id: string, decision: "approve" | "reject", d: string): Approval {
    required(decision === "approve" || decision === "reject", "invalid decision");
    return this.atomic(() => {
      const status = decision === "approve" ? "approved" : "rejected";
      const row = this.db
        .query<ApprovalRow, SQLQueryBindings[]>(
          "UPDATE proactive_approvals SET status=?,updated_at=? WHERE id=? AND status='pending' AND digest=? RETURNING *",
        )
        .get(status, now(), id, d);
      required(row, "approval missing, already decided, or digest mismatch");
      if (decision === "reject" && this.getTask(row.task_id)?.status !== "cancelled") {
        this.updateTask(row.task_id, { status: "blocked", error: "用户已拒绝审批操作；不可自动重试或重新提交。" });
      }
      return this.mapApproval(row);
    });
  }

  claimApproval(id: string): Approval | undefined {
    return this.atomic(() => {
      const row = this.db
        .query<ApprovalRow, SQLQueryBindings[]>(
          "UPDATE proactive_approvals SET status='executing',updated_at=? WHERE id=? AND status='approved' AND EXISTS (SELECT 1 FROM proactive_tasks WHERE proactive_tasks.id=proactive_approvals.task_id AND proactive_tasks.status!='cancelled') RETURNING *",
        )
        .get(now(), id);
      return row ? this.mapApproval(row) : undefined;
    });
  }

  finishApproval(id: string, status: "succeeded" | "failed" | "uncertain", result: unknown): Approval {
    return this.atomic(() => {
      const row = this.db
        .query<ApprovalRow, SQLQueryBindings[]>(
          "UPDATE proactive_approvals SET status=?,result=?,updated_at=? WHERE id=? AND status='executing' RETURNING *",
        )
        .get(status, json(result), now(), id);
      required(row, "approval not executing");
      return this.mapApproval(row);
    });
  }

  recordExternalMessageReceipt(input: RecordExternalMessageReceiptInput): ExternalMessageReceipt | null {
    return recordExternalMessageReceipt(this.db, input);
  }

  markExternalMessageRecalled(input: MarkExternalMessageRecalledInput): MarkExternalMessageRecalledResult {
    return markExternalMessageRecalled(this.db, input);
  }

  addEvent(kind: string, message: string, entityId?: string, data?: unknown): string {
    return this.atomic(() => {
      const id = randomUUID();
      const createdAt = now();
      this.db
        .query("INSERT INTO proactive_events VALUES(?,?,?,?,?,?)")
        .run(id, kind, message, entityId ?? null, data === undefined ? null : json(data), createdAt);
      return id;
    });
  }

  listEvents(limit = 200): EventRecord[] {
    return this.db
      .query<EventRow, SQLQueryBindings[]>("SELECT * FROM proactive_events ORDER BY created_at DESC LIMIT ?")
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
    // D7(A): `proactive_settings('context')` is retired; migrate/purge any legacy row on read.
    const legacy = this.getSetting("context");
    if (legacy !== undefined) {
      this.atomic(() => {
        this.db.query("DELETE FROM proactive_settings WHERE key='context'").run();
      });
      return isRecord(legacy) ? legacy : { preferences: [], observations: [] };
    }
    return { preferences: [], observations: [] };
  }

  saveContext(_value: unknown, _source: "inferred" | "user" = "inferred"): void {
    // D7(A): Retired dual-track KV context store; ensure no residual `proactive_settings('context')` row remains.
    this.atomic(() => {
      this.db.query("DELETE FROM proactive_settings WHERE key='context'").run();
    });
  }

  getSetting(key: string): unknown {
    const row = this.db.query<SettingRow, SQLQueryBindings[]>("SELECT value FROM proactive_settings WHERE key=?").get(key);
    return row ? parse<unknown>(row.value, undefined) : undefined;
  }

  setSetting(key: string, value: unknown): void {
    this.atomic(() => {
      this.db
        .query("INSERT INTO proactive_settings VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
        .run(key, json(value), now());
    });
  }

  createPlanChildren(parentId: string, nodes: PlanNode[]): void {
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
    this.atomic(() => {
      this.updateTask(parentId, { plan: nodes, status: "blocked" });
      for (const n of nodes) {
        const childId = childIds.get(n.id)!;
        const childAuthority = parent.authority ?? "owner_instruction";
        const childOrigin: WorkOrigin = {
          source_kind: "plan_child",
          source_ids: parent.sourceIds,
          verbatim_text: `${n.title}\n${n.instructions}`,
          ...(parent.workspaceKey ? { workspace_key: parent.workspaceKey } : {}),
          ...(parent.cwd ? { cwd: parent.cwd } : {}),
        };
        const childGoalDigest = writeFrozenGoalFile(this.stateDir, childId, n.title, n.instructions, childAuthority, childOrigin);
        this.db
          .query(
            `INSERT INTO proactive_tasks(
              id,title,description,category,level,priority,status,source_ids,parent_id,dependencies,
              created_at,updated_at,attempts,next_run_at,error,artifact,plan,dedupe_key,
              authority,origin_json,workspace_key,cwd,goal_digest
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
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
            childAuthority,
            json(childOrigin),
            parent.workspaceKey ?? null,
            parent.cwd ?? this.stateDir,
            childGoalDigest,
          );
        syncProactiveWork(this.db, {
          work_id: childId,
          title: n.title,
          source: "proactive",
          source_id: `proactive:task:${childId}`,
          state: "active",
          parent_work_id: parentId,
          authority: childAuthority,
          origin: childOrigin,
          priority: parent.priority,
          dedupe_key: `plan:${parentId}:${n.id}`,
          attempt_count: 0,
          next_run_at: null,
          goal_digest: childGoalDigest,
        });
      }
    });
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

function priorityOk(priority: number): boolean {
  return priority >= 1 && priority <= 5;
}

export { importLegacyProactiveDb } from "./legacy-import";

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { ProactiveStore } from "./store";

const now = () => new Date().toISOString();

/**
 * Idempotent, read-only importer from a legacy standalone `proactive.sqlite` or Super-Intelligence `state.sqlite`
 * into the unified Control DB `proactive_*` tables. Safe to re-run; never mutates the source database.
 */
export interface LegacyImportOptions {
  freezeRunnableTasks?: boolean;
  skipTools?: boolean;
  settingsAllowlist?: string[];
}

export function importLegacyProactiveDb(
  target: ProactiveStore,
  legacySqlitePath: string,
  options?: LegacyImportOptions,
): {
  imported: boolean;
  observations: number;
  tasks: number;
  runs: number;
  tools: number;
  approvals: number;
  events: number;
  settings: number;
} {
  const counts = { imported: false, observations: 0, tasks: 0, runs: 0, tools: 0, approvals: 0, events: 0, settings: 0 };
  if (!existsSync(legacySqlitePath)) return counts;
  const legacy = new Database(legacySqlitePath, { readonly: true });
  try {
    const tables = new Set(
      (legacy.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(r => r.name),
    );
    const db = target.database;
    target.atomic(() => {
      if (tables.has("observations")) {
        const rows = legacy.query("SELECT * FROM observations").all() as Array<Record<string, unknown>>;
        const ins = db.query("INSERT OR IGNORE INTO proactive_observations VALUES(?,?,?,?,?,?,?,?,?,?)");
        for (const r of rows) {
          counts.observations += ins.run(
            String(r.id), String(r.source), String(r.external_id), String(r.title), String(r.body),
            r.url == null ? null : String(r.url), String(r.occurred_at), String(r.metadata ?? "{}"),
            String(r.fingerprint), String(r.created_at ?? now()),
          ).changes;
        }
      }
      if (tables.has("source_health")) {
        const rows = legacy.query("SELECT * FROM source_health").all() as Array<Record<string, unknown>>;
        const ins = db.query("INSERT OR IGNORE INTO proactive_source_health VALUES(?,?,?,?,?,?,?)");
        for (const r of rows) {
          ins.run(
            String(r.source), String(r.status), r.last_success_at == null ? null : String(r.last_success_at),
            r.error == null ? null : String(r.error), r.coverage == null ? null : String(r.coverage),
            r.details == null ? null : String(r.details), String(r.updated_at ?? now()),
          );
        }
      }
      if (tables.has("settings")) {
        const allowlist = options?.settingsAllowlist ? new Set(options.settingsAllowlist) : null;
        const rows = legacy.query("SELECT * FROM settings").all() as Array<Record<string, unknown>>;
        const ins = db.query("INSERT OR IGNORE INTO proactive_settings VALUES(?,?,?)");
        for (const r of rows) {
          const key = String(r.key);
          if (allowlist && !allowlist.has(key)) continue;
          counts.settings += ins.run(key, String(r.value), String(r.updated_at ?? now())).changes;
        }
      }
      if (tables.has("tasks")) {
        const rows = legacy.query("SELECT * FROM tasks ORDER BY CASE WHEN parent_id IS NULL THEN 0 ELSE 1 END, created_at").all() as Array<Record<string, unknown>>;
        const ins = db.query("INSERT OR IGNORE INTO proactive_tasks(id, title, description, category, level, priority, status, source_ids, parent_id, dependencies, created_at, updated_at, attempts, next_run_at, error, artifact, plan, dedupe_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
        for (const r of rows) {
          const rawStatus = String(r.status ?? "ready");
          const freeze = options?.freezeRunnableTasks === true && (rawStatus === "ready" || rawStatus === "retry_wait" || rawStatus === "running");
          const status = freeze ? "cancelled" : rawStatus;
          const error = freeze
            ? (r.error == null ? "archived from legacy super-intelligence (not auto-scheduled)" : String(r.error))
            : (r.error == null ? null : String(r.error));
          counts.tasks += ins.run(
            String(r.id), String(r.title), String(r.description), String(r.category ?? "general"),
            Number(r.level ?? 1), Number(r.priority ?? 3), status,
            String(r.source_ids ?? "[]"), r.parent_id == null ? null : String(r.parent_id),
            String(r.dependencies ?? "[]"), String(r.created_at ?? now()), String(r.updated_at ?? now()),
            Number(r.attempts ?? 0), r.next_run_at == null ? null : String(r.next_run_at),
            error, r.artifact == null ? null : String(r.artifact),
            r.plan == null ? null : String(r.plan), r.dedupe_key == null ? null : String(r.dedupe_key),
          ).changes;
        }
      }
      if (tables.has("runs")) {
        const rows = legacy.query("SELECT * FROM runs").all() as Array<Record<string, unknown>>;
        const ins = db.query("INSERT OR IGNORE INTO proactive_runs VALUES(?,?,?,?,?,?,?,?,?,?,?)");
        for (const r of rows) {
          counts.runs += ins.run(
            String(r.id), String(r.task_id), String(r.runtime ?? "pi"), String(r.status),
            String(r.started_at), r.ended_at == null ? null : String(r.ended_at),
            r.attempt == null ? null : Number(r.attempt), r.error == null ? null : String(r.error),
            r.usage == null ? null : String(r.usage), r.workspace == null ? null : String(r.workspace),
            r.artifact == null ? null : String(r.artifact),
          ).changes;
        }
      }
      if (!options?.skipTools && tables.has("tools")) {
        const rows = legacy.query("SELECT * FROM tools").all() as Array<Record<string, unknown>>;
        const ins = db.query("INSERT OR IGNORE INTO proactive_tools VALUES(?,?,?,?,?,?,?)");
        for (const r of rows) {
          counts.tools += ins.run(
            String(r.id), String(r.run_id), String(r.name), String(r.input ?? "null"),
            String(r.output ?? "null"), String(r.status), String(r.created_at ?? now()),
          ).changes;
        }
      }
      if (tables.has("approvals")) {
        const rows = legacy.query("SELECT * FROM approvals").all() as Array<Record<string, unknown>>;
        const ins = db.query("INSERT OR IGNORE INTO proactive_approvals VALUES(?,?,?,?,?,?,?,?)");
        for (const r of rows) {
          counts.approvals += ins.run(
            String(r.id), String(r.task_id), String(r.action), String(r.digest),
            String(r.status), String(r.created_at ?? now()), String(r.updated_at ?? now()),
            r.result == null ? null : String(r.result),
          ).changes;
        }
      }
      if (tables.has("events")) {
        const rows = legacy.query("SELECT * FROM events").all() as Array<Record<string, unknown>>;
        const ins = db.query("INSERT OR IGNORE INTO proactive_events VALUES(?,?,?,?,?,?)");
        for (const r of rows) {
          counts.events += ins.run(
            String(r.id), String(r.kind), String(r.message),
            r.entity_id == null ? null : String(r.entity_id),
            r.data == null ? null : String(r.data),
            String(r.created_at ?? now()),
          ).changes;
        }
      }
    });
    counts.imported = true;
    return counts;
  } finally {
    legacy.close();
  }
}

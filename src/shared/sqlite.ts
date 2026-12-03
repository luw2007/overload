import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const RAW_DB = Symbol.for("overload.sqlite.rawDb");
const ensuredSchemas = new WeakMap<Database, Set<string>>();
const persistentDbs = new Map<string, Database>();

function normalizeKeyPath(filePath: string): string {
  if (filePath === ":memory:") return filePath;
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

export function unwrapDb(db: Database): Database {
  const raw = (db as unknown as Record<symbol, Database | undefined>)[RAW_DB];
  return raw ?? db;
}

export function isSchemaEnsured(db: Database, domain: string): boolean {
  return ensuredSchemas.get(unwrapDb(db))?.has(domain) ?? false;
}

export function markSchemaEnsured(db: Database, domain: string): void {
  const raw = unwrapDb(db);
  let set = ensuredSchemas.get(raw);
  if (!set) {
    set = new Set<string>();
    ensuredSchemas.set(raw, set);
  }
  set.add(domain);
}

export function createNonClosingDbLease(db: Database): Database {
  const raw = unwrapDb(db);
  return new Proxy(raw, {
    get(target, prop) {
      if (prop === RAW_DB) return target;
      if (prop === "close") return () => {};
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function registerPersistentDb(filePath: string, db: Database): void {
  if (!filePath || filePath === ":memory:") return;
  persistentDbs.set(normalizeKeyPath(filePath), unwrapDb(db));
}

export function unregisterPersistentDb(filePath: string, db?: Database): void {
  if (!filePath || filePath === ":memory:") return;
  const key = normalizeKeyPath(filePath);
  const existing = persistentDbs.get(key);
  if (!existing) return;
  if (!db || existing === unwrapDb(db)) {
    persistentDbs.delete(key);
  }
}

export function getPersistentDbLease(filePath: string): Database | null {
  if (!filePath || filePath === ":memory:") return null;
  const existing = persistentDbs.get(normalizeKeyPath(filePath));
  return existing ? createNonClosingDbLease(existing) : null;
}

export function immediateTx<T>(db: Database, fn: () => T): T {
  const raw = unwrapDb(db);
  if (raw.inTransaction) return fn();
  return raw.transaction(fn).immediate();
}

function validEnvPath(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "undefined" || trimmed === "null") return undefined;
  return trimmed;
}

export function resolveOverloadStateDir(customStateDir?: string | null): string {
  const explicit = customStateDir ? validEnvPath(customStateDir) : undefined;
  if (explicit) return resolve(explicit);
  const envDir = validEnvPath(process.env.OVERLOAD_STATE_DIR);
  if (envDir) return resolve(envDir);
  return join(homedir(), ".overload");
}

export function resolveControlDbPath(
  explicitPath?: string | null,
  options?: { preferOrchestratorEnv?: boolean; caller?: string; stateDir?: string },
): string {
  const caller = options?.caller ?? "openControl";
  if (explicitPath === null || explicitPath === "" || explicitPath === "undefined" || explicitPath === "null") {
    throw new Error(`${caller}: path is required`);
  }
  if (explicitPath !== undefined) {
    if (!explicitPath.trim()) throw new Error(`${caller}: path is required`);
    return explicitPath;
  }
  const controlEnv = validEnvPath(process.env.OVERLOAD_CONTROL_PATH);
  if (controlEnv) return controlEnv;
  if (options?.preferOrchestratorEnv) {
    const orchEnv = validEnvPath(process.env.OVERLOAD_ORCHESTRATOR_PATH);
    if (orchEnv) return orchEnv;
  }
  const answersEnv = validEnvPath(process.env.OVERLOAD_ANSWERS_PATH);
  if (answersEnv) return answersEnv;
  const orchFallback = validEnvPath(process.env.OVERLOAD_ORCHESTRATOR_PATH);
  if (orchFallback) return orchFallback;
  const overloadDir = resolveOverloadStateDir(options?.stateDir);
  const legacyAnswers = join(overloadDir, "orchestrator-answers.db");
  const canonicalControl = join(overloadDir, "control.db");
  if (existsSync(canonicalControl) && !existsSync(legacyAnswers)) return canonicalControl;
  return legacyAnswers;
}

export function openSqliteDb(
  filePath: string,
  options?: { readonly?: boolean; create?: boolean; skipChmod?: boolean; caller?: string },
): Database {
  const caller = options?.caller ?? "openSqliteDb";
  if (!filePath || !filePath.trim() || filePath === "undefined" || filePath === "null") {
    throw new Error(`${caller}: path is required`);
  }
  const isMemory = filePath === ":memory:";
  const readonly = options?.readonly === true;
  if (!readonly && !isMemory) {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  }
  const db = new Database(
    filePath,
    readonly ? { readonly: true } : { create: options?.create ?? true },
  );
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    if (!readonly) {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
      if (!isMemory && !options?.skipChmod) {
        chmodSync(filePath, 0o600);
      }
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const LEGACY_ORCHESTRATOR_TABLES = [
  "tasks",
  "task_events",
  "approvals",
  "task_recovery",
  "applied_receipts",
  "approval_intents",
  "context_collector_cursor",
  "attempt_signal_samples",
  "attempt_check_results",
  "work_anomaly_budget",
  "anomaly_card_intents",
] as const;

export function migrateLegacyOrchestratorDbIfPresent(db: Database, controlPath: string): boolean {
  if (!controlPath || controlPath === ":memory:") return false;
  if (basename(controlPath) === "orchestrator.db") return false;
  const explicitOrch = validEnvPath(process.env.OVERLOAD_ORCHESTRATOR_PATH);
  if (explicitOrch && normalizeKeyPath(explicitOrch) !== normalizeKeyPath(controlPath)) {
    return false;
  }
  const siblingOrch = join(dirname(controlPath), "orchestrator.db");
  if (!existsSync(siblingOrch)) return false;
  if (normalizeKeyPath(siblingOrch) === normalizeKeyPath(controlPath)) return false;

  const raw = unwrapDb(db);
  raw.exec(
    "CREATE TABLE IF NOT EXISTS legacy_db_migrations(source_path TEXT PRIMARY KEY, migrated_at INTEGER NOT NULL)",
  );
  const sourceKey = normalizeKeyPath(siblingOrch);
  const already = raw
    .query("SELECT 1 FROM legacy_db_migrations WHERE source_path = ?")
    .get(sourceKey);
  if (already) return false;

  let legacy: Database | null = null;
  try {
    legacy = openSqliteDb(siblingOrch, { readonly: true, caller: "migrateLegacyOrchestratorDb" });
    const legacyTables = new Set(
      (legacy.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    immediateTx(raw, () => {
      if (raw.query("SELECT 1 FROM legacy_db_migrations WHERE source_path = ?").get(sourceKey)) return;
      for (const table of LEGACY_ORCHESTRATOR_TABLES) {
        if (!legacyTables.has(table)) continue;
        const targetCols = new Set(
          (raw.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
        );
        const srcCols = (legacy!.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
          .map((c) => c.name)
          .filter((name) => targetCols.has(name));
        if (!srcCols.length) continue;
        const rows = legacy!.query(`SELECT ${srcCols.join(",")} FROM ${table}`).all() as Array<
          Record<string, unknown>
        >;
        if (!rows.length) continue;
        const placeholders = srcCols.map(() => "?").join(",");
        const stmt = raw.prepare(
          `INSERT OR IGNORE INTO ${table}(${srcCols.join(",")}) VALUES(${placeholders})`,
        );
        for (const row of rows) {
          stmt.run(...srcCols.map((c) => (row[c] ?? null) as any));
        }
      }
      if (legacyTables.has("spool_seq")) {
        const legacySeq = legacy!
          .query("SELECT seq, segment FROM spool_seq WHERE id = 1")
          .get() as { seq: number; segment: number } | null;
        if (legacySeq) {
          raw.run("INSERT OR IGNORE INTO spool_seq(id, seq, segment) VALUES(1, 0, 0)");
          raw.run(
            "UPDATE spool_seq SET segment = MAX(segment, ?), seq = CASE WHEN ? > segment THEN ? WHEN ? = segment THEN MAX(seq, ?) ELSE seq END WHERE id = 1",
            [legacySeq.segment, legacySeq.segment, legacySeq.seq, legacySeq.segment, legacySeq.seq],
          );
        }
      }
      raw.run("INSERT INTO legacy_db_migrations(source_path, migrated_at) VALUES(?, ?)", [
        sourceKey,
        Date.now(),
      ]);
    });
    return true;
  } catch {
    return false;
  } finally {
    legacy?.close();
  }
}

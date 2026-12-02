import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { defaultProactiveStateDir, resolveControlDbPath } from "./types";

export interface LegacyControlDbMigrationResult {
  migrated: boolean;
  reason:
    | "no_legacy_db"
    | "same_path"
    | "cloned_legacy_db"
    | "merged_legacy_tables"
    | "already_migrated";
  legacyPath: string;
  targetPath: string;
  backupPath?: string;
  tablesCopied: string[];
  rowsCopied: number;
}

function sqlQuoteString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqlQuoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function ensureCreateIfNotExists(sql: string): string {
  return sql
    .replace(/^\s*CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/i, "CREATE TABLE IF NOT EXISTS ")
    .replace(/^\s*CREATE\s+UNIQUE\s+INDEX\s+(?!IF\s+NOT\s+EXISTS\b)/i, "CREATE UNIQUE INDEX IF NOT EXISTS ")
    .replace(/^\s*CREATE\s+INDEX\s+(?!IF\s+NOT\s+EXISTS\b)/i, "CREATE INDEX IF NOT EXISTS ");
}

function ensureLegacyBackup(legacyPath: string, backupPath: string): void {
  if (existsSync(backupPath)) return;
  const tmpBackup = `${backupPath}.${process.pid}.${randomUUID()}.tmp`;
  const srcDb = new Database(legacyPath);
  try {
    srcDb.exec(`VACUUM INTO ${sqlQuoteString(tmpBackup)}`);
  } catch {
    copyFileSync(legacyPath, tmpBackup);
  } finally {
    srcDb.close();
  }
  chmodSync(tmpBackup, 0o600);
  renameSync(tmpBackup, backupPath);
}

function cloneLegacyDbToTarget(
  legacyPath: string,
  targetPath: string,
  backupPath: string,
): LegacyControlDbMigrationResult {
  const tmpTarget = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  const srcDb = new Database(legacyPath);
  const tablesCopied: string[] = [];
  let rowsCopied = 0;

  try {
    const tables = srcDb
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    for (const t of tables) {
      const countRow = srcDb
        .query(`SELECT COUNT(*) AS n FROM ${sqlQuoteIdent(t.name)}`)
        .get() as { n?: number } | null;
      tablesCopied.push(t.name);
      rowsCopied += Number(countRow?.n ?? 0);
    }
    if (statSync(legacyPath).size > 0) {
      srcDb.exec(`VACUUM INTO ${sqlQuoteString(tmpTarget)}`);
    } else {
      copyFileSync(legacyPath, tmpTarget);
    }
  } finally {
    srcDb.close();
  }

  chmodSync(tmpTarget, 0o600);
  renameSync(tmpTarget, targetPath);
  return {
    migrated: true,
    reason: "cloned_legacy_db",
    legacyPath,
    targetPath,
    backupPath,
    tablesCopied,
    rowsCopied,
  };
}

function mergeLegacyTablesIntoTarget(
  legacyPath: string,
  targetPath: string,
  backupPath: string,
): LegacyControlDbMigrationResult {
  const db = new Database(targetPath);
  const tablesCopied: string[] = [];
  let rowsCopied = 0;
  let tablesCreated = 0;

  try {
    db.exec(`ATTACH DATABASE ${sqlQuoteString(legacyPath)} AS legacy`);
    try {
      const legacyTables = db
        .query("SELECT name, sql FROM legacy.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string; sql: string | null }>;

      db.exec("BEGIN IMMEDIATE");
      try {
        for (const tbl of legacyTables) {
          if (!tbl.name || !tbl.sql) continue;
          const existsInMain = db
            .query("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name=?")
            .get(tbl.name);
          if (!existsInMain) {
            db.exec(ensureCreateIfNotExists(tbl.sql));
            const idxRows = db
              .query("SELECT sql FROM legacy.sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL")
              .all(tbl.name) as Array<{ sql: string }>;
            for (const idx of idxRows) {
              if (idx.sql) db.exec(ensureCreateIfNotExists(idx.sql));
            }
            tablesCreated++;
          }

          const qTbl = sqlQuoteIdent(tbl.name);
          const mainCols = db.query(`PRAGMA main.table_info(${qTbl})`).all() as Array<{
            name: string;
            notnull: number;
            dflt_value: unknown;
          }>;
          const legacyCols = (
            db.query(`PRAGMA legacy.table_info(${qTbl})`).all() as Array<{ name: string }>
          ).map(c => c.name);
          const legacyColSet = new Set(legacyCols);

          const hasUnfillableRequired = mainCols.some(
            c => c.notnull === 1 && c.dflt_value === null && !legacyColSet.has(c.name),
          );
          if (hasUnfillableRequired) continue;

          const mainColSet = new Set(mainCols.map(c => c.name));
          const commonCols = legacyCols.filter(c => mainColSet.has(c));
          if (commonCols.length === 0) continue;

          const colSql = commonCols.map(sqlQuoteIdent).join(", ");
          const res = db
            .query(`INSERT OR IGNORE INTO main.${qTbl} (${colSql}) SELECT ${colSql} FROM legacy.${qTbl}`)
            .run();
          if (res.changes > 0) {
            tablesCopied.push(tbl.name);
            rowsCopied += res.changes;
          }
        }
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    } finally {
      try { db.exec("DETACH DATABASE legacy"); } catch {}
    }
  } finally {
    db.close();
  }

  try { chmodSync(targetPath, 0o600); } catch {}
  const migrated = rowsCopied > 0 || tablesCreated > 0;
  return {
    migrated,
    reason: migrated ? "merged_legacy_tables" : "already_migrated",
    legacyPath,
    targetPath,
    backupPath,
    tablesCopied,
    rowsCopied,
  };
}

/**
 * Safely backs up and losslessly migrates a legacy split `<stateDir>/control.db`
 * into the unified `<stateDir>/orchestrator-answers.db` control database.
 * Idempotent and re-entrant: never deletes user data or overwrites newer target rows.
 */
export function migrateLegacyProactiveControlDbIfNeeded(
  stateDir?: string,
): LegacyControlDbMigrationResult {
  const effectiveDir = stateDir?.trim() || defaultProactiveStateDir();
  const legacyPath = join(effectiveDir, "control.db");
  const targetPath = resolveControlDbPath(effectiveDir);

  if (legacyPath === targetPath) {
    return {
      migrated: false,
      reason: "same_path",
      legacyPath,
      targetPath,
      tablesCopied: [],
      rowsCopied: 0,
    };
  }

  if (!existsSync(legacyPath)) {
    return {
      migrated: false,
      reason: "no_legacy_db",
      legacyPath,
      targetPath,
      tablesCopied: [],
      rowsCopied: 0,
    };
  }

  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const backupPath = join(effectiveDir, "control.db.bak");
  ensureLegacyBackup(legacyPath, backupPath);

  const targetMissingOrEmpty = !existsSync(targetPath) || statSync(targetPath).size === 0;
  if (targetMissingOrEmpty) {
    return cloneLegacyDbToTarget(legacyPath, targetPath, backupPath);
  }

  return mergeLegacyTablesIntoTarget(legacyPath, targetPath, backupPath);
}

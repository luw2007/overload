import type { Database } from "bun:sqlite";

/**
 * Returns true if the given SQLite table exists in `sqlite_master`.
 */
export function tableExists(db: Database, table: string): boolean {
  return Boolean(
    db
      .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
      .get(table),
  );
}

/**
 * Returns the set of column names for an existing SQLite table via `PRAGMA table_info`.
 */
export function tableColumns(db: Database, table: string): Set<string> {
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map(r => r.name));
}

/**
 * Executes `work` inside a SQLite `BEGIN IMMEDIATE` transaction.
 * - If the connection is already inside an active transaction, reuses it directly
 *   (no nested `BEGIN IMMEDIATE`) so callers compose cleanly.
 * - Otherwise starts `BEGIN IMMEDIATE`, commits on return, and automatically
 *   executes `ROLLBACK` before rethrowing if `work` throws.
 */
export function runImmediate<T>(db: Database, work: () => T): T {
  if (db.inTransaction) {
    return work();
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.inTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure so the original error propagates intact.
      }
    }
    throw error;
  }
}

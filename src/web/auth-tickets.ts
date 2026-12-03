import type { Database, SQLQueryBindings } from "bun:sqlite";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { runImmediate, tableColumns } from "../shared/sqlite-helpers";

export const DEFAULT_EXCHANGE_TICKET_TTL_MS = 15 * 60_000;
export const DEFAULT_EXCHANGE_ENDPOINT = "/auth/exchange";

export interface IssueExchangeTicketInput {
  readonly targetPath?: string;
  readonly focusRef?: string | null;
  readonly ttlMs?: number;
  readonly nowMs?: number;
  readonly exchangeEndpoint?: string;
  readonly hmacSecret?: string;
}

export interface IssuedExchangeTicket {
  readonly ticket: string;
  readonly expiresAt: number;
  readonly issuedAt: number;
  readonly targetPath: string;
  readonly focusRef: string | null;
  readonly exchangePath: string;
}

export type ExchangeTicketRejectReason =
  | "invalid_ticket"
  | "invalid_signature"
  | "not_found"
  | "already_consumed"
  | "expired";

export type RedeemExchangeTicketResult =
  | {
      readonly ok: true;
      readonly targetPath: string;
      readonly focusRef: string | null;
      readonly issuedAt: number;
      readonly expiresAt: number;
      readonly consumedAt: number;
    }
  | {
      readonly ok: false;
      readonly reason: ExchangeTicketRejectReason;
    };

interface TicketRow {
  ticket_hash: string;
  target_path: string;
  focus_ref: string | null;
  issued_at: number;
  expires_at: number;
  consumed_at: number | null;
}

/**
 * Idempotently creates and migrates `web_exchange_tickets`.
 * SECURITY INVARIANT: Only the SHA-256 hex digest (`ticket_hash`) is ever stored in SQLite;
 * plaintext tickets are NEVER persisted to disk.
 */
export function ensureWebExchangeTicketsSchema(db: Database): void {
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS web_exchange_tickets(
      ticket_hash TEXT PRIMARY KEY,
      target_path TEXT NOT NULL,
      focus_ref TEXT,
      issued_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER
    );
  `);

  const cols = tableColumns(db, "web_exchange_tickets");
  for (const [name, def] of [
    ["target_path", "TEXT NOT NULL DEFAULT '/'"],
    ["focus_ref", "TEXT"],
    ["issued_at", "INTEGER NOT NULL DEFAULT 0"],
    ["expires_at", "INTEGER NOT NULL DEFAULT 0"],
    ["consumed_at", "INTEGER"],
  ] as const) {
    if (!cols.has(name)) {
      db.exec(`ALTER TABLE web_exchange_tickets ADD COLUMN ${name} ${def}`);
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS web_exchange_tickets_expires_idx
      ON web_exchange_tickets(expires_at);
  `);
}

export function hashExchangeTicket(rawTicket: string): string {
  return createHash("sha256").update(rawTicket, "utf8").digest("hex");
}

function sanitizeTargetPath(rawPath?: string): string {
  const trimmed = (rawPath ?? "/").trim() || "/";
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || /[\r\n\\]/.test(trimmed)) {
    throw new Error(`Invalid targetPath "${trimmed}": must be a local relative path starting with '/'`);
  }
  return trimmed;
}

function resolveHmacSecret(explicitSecret?: string, db?: Database): string | undefined {
  const s = explicitSecret ?? process.env.OVERLOAD_WEB_TICKET_SECRET;
  if (typeof s === "string" && s.trim().length > 0) return s.trim();
  if (db) {
    try {
      const row = db
        .query("SELECT value FROM adapter_runtime_secrets WHERE key='web_ticket_hmac_secret'")
        .get() as { value?: string } | null;
      if (typeof row?.value === "string" && row.value.trim().length > 0) {
        return row.value.trim();
      }
    } catch {}
  }
  return undefined;
}

function mintUrlSafeTicket(hmacSecret?: string): string {
  const nonce = randomBytes(32).toString("base64url");
  if (!hmacSecret) return nonce;
  const mac = createHmac("sha256", hmacSecret).update(nonce, "utf8").digest("base64url");
  return `${nonce}.${mac}`;
}

function verifyTicketMacIfConfigured(rawTicket: string, hmacSecret?: string): boolean {
  if (!hmacSecret) return true;
  const dotIdx = rawTicket.indexOf(".");
  if (dotIdx <= 0 || dotIdx !== rawTicket.lastIndexOf(".")) return false;
  const nonce = rawTicket.slice(0, dotIdx);
  const candidateMac = rawTicket.slice(dotIdx + 1);
  if (!nonce || !candidateMac) return false;
  const expectedMac = createHmac("sha256", hmacSecret).update(nonce, "utf8").digest("base64url");
  const expectedBuf = Buffer.from(expectedMac, "utf8");
  const candidateBuf = Buffer.from(candidateMac, "utf8");
  if (expectedBuf.length !== candidateBuf.length) return false;
  return timingSafeEqual(expectedBuf, candidateBuf);
}

/**
 * Mints a single-use, high-entropy URL-safe exchange ticket (`ttlMs` defaults to 15 minutes),
 * stores ONLY `SHA-256(ticket)` in `web_exchange_tickets`, and returns `{ ticket, expiresAt, exchangePath }`.
 */
export function issueExchangeTicket(
  db: Database,
  input: IssueExchangeTicketInput = {},
): IssuedExchangeTicket {
  ensureWebExchangeTicketsSchema(db);
  const targetPath = sanitizeTargetPath(input.targetPath);
  const focusRef =
    input.focusRef !== undefined && input.focusRef !== null && input.focusRef.trim() !== ""
      ? input.focusRef.trim()
      : null;
  const ttlMs = input.ttlMs ?? DEFAULT_EXCHANGE_TICKET_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error(`Invalid ttlMs: ${String(ttlMs)}`);
  }

  const issuedAt = input.nowMs ?? Date.now();
  const expiresAt = Math.floor(issuedAt + ttlMs);
  const secret = resolveHmacSecret(input.hmacSecret, db);
  const ticket = mintUrlSafeTicket(secret);
  const ticketHash = hashExchangeTicket(ticket);
  const endpoint = (input.exchangeEndpoint ?? DEFAULT_EXCHANGE_ENDPOINT).trim() || DEFAULT_EXCHANGE_ENDPOINT;

  runImmediate(db, () => {
    db.query(
      `INSERT INTO web_exchange_tickets(
         ticket_hash, target_path, focus_ref, issued_at, expires_at, consumed_at
       ) VALUES (?, ?, ?, ?, ?, NULL)`,
    ).run(ticketHash, targetPath, focusRef, issuedAt, expiresAt);
  });

  const sep = endpoint.includes("?") ? "&" : "?";
  const exchangePath = `${endpoint}${sep}ticket=${encodeURIComponent(ticket)}`;

  return {
    ticket,
    issuedAt,
    expiresAt,
    targetPath,
    focusRef,
    exchangePath,
  };
}

/**
 * Atomically validates and consumes `rawTicket` inside a `BEGIN IMMEDIATE` SQLite transaction.
 * Guarantees strictly single-use redemption: replay or expired tickets return `{ ok: false, reason }`.
 */
export function redeemExchangeTicket(
  db: Database,
  rawTicket: string,
  nowMs = Date.now(),
  options?: { hmacSecret?: string },
): RedeemExchangeTicketResult {
  ensureWebExchangeTicketsSchema(db);
  if (typeof rawTicket !== "string") {
    return { ok: false, reason: "invalid_ticket" };
  }
  const trimmed = rawTicket.trim();
  if (!trimmed || trimmed.length < 16 || /\s/.test(trimmed)) {
    return { ok: false, reason: "invalid_ticket" };
  }

  const secret = resolveHmacSecret(options?.hmacSecret, db);
  if (!verifyTicketMacIfConfigured(trimmed, secret)) {
    return { ok: false, reason: "invalid_signature" };
  }

  const ticketHash = hashExchangeTicket(trimmed);

  return runImmediate(db, (): RedeemExchangeTicketResult => {
    const row = db
      .query<TicketRow, SQLQueryBindings[]>(
        "SELECT ticket_hash,target_path,focus_ref,issued_at,expires_at,consumed_at FROM web_exchange_tickets WHERE ticket_hash=?",
      )
      .get(ticketHash);

    if (!row) {
      return { ok: false, reason: "not_found" };
    }
    if (row.consumed_at !== null) {
      return { ok: false, reason: "already_consumed" };
    }
    if (row.expires_at <= nowMs) {
      return { ok: false, reason: "expired" };
    }

    const updated = db
      .query(
        "UPDATE web_exchange_tickets SET consumed_at=? WHERE ticket_hash=? AND consumed_at IS NULL AND expires_at>?",
      )
      .run(nowMs, ticketHash, nowMs);

    if (updated.changes !== 1) {
      return { ok: false, reason: "already_consumed" };
    }

    return {
      ok: true,
      targetPath: row.target_path,
      focusRef: row.focus_ref ?? null,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      consumedAt: nowMs,
    };
  });
}

export function pruneExpiredExchangeTickets(db: Database, nowMs = Date.now()): number {
  ensureWebExchangeTicketsSchema(db);
  return db
    .query("DELETE FROM web_exchange_tickets WHERE expires_at<=? OR consumed_at IS NOT NULL")
    .run(nowMs).changes;
}

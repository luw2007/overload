import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";

export const SELECTION_PANELS = ["focus", "topics", "memory", "governance"] as const;
export type SelectionPanel = (typeof SELECTION_PANELS)[number];
export const MAX_CHIP_UTF8_BYTES = 2048;
export const MAX_CHIPS_PER_SESSION = 12;
export const DEFAULT_CHIP_TTL_MS = 30 * 60_000;
export const DEFAULT_SESSION_ID = "default";

const PANEL_SET = new Set<string>(SELECTION_PANELS);

export type RouteAuthCheck = (
  req: Request,
) => boolean | Response | null | undefined | Promise<boolean | Response | null | undefined>;

export interface SelectionChipStoreOptions {
  readonly db?: Database;
  readonly maxBytesPerChip?: number;
  readonly maxChipsPerSession?: number;
  readonly defaultTtlMs?: number;
  readonly now?: () => number;
}

export interface CaptureSelectionInput {
  readonly panel: SelectionPanel;
  readonly text: string;
  readonly sessionId?: string;
  readonly sourceRef?: string;
  readonly label?: string;
  readonly ttlMs?: number;
}

export interface SelectionChip {
  readonly chipId: string;
  readonly sessionId: string;
  readonly panel: SelectionPanel;
  readonly text: string;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly mentionTag: string;
  readonly sourceRef?: string;
  readonly label?: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface ComposeSelectionInput {
  readonly chipIds: readonly string[];
  readonly prompt?: string;
  readonly sessionId?: string;
}

export interface ComposedSelectionResult {
  readonly contextBlock: string;
  readonly composedText: string;
  readonly includedChipIds: readonly string[];
  readonly missingChipIds: readonly string[];
  readonly chipCount: number;
}

export function isSelectionPanel(value: unknown): value is SelectionPanel {
  return typeof value === "string" && PANEL_SET.has(value);
}

/** Strips C0/C1 control characters (preserving \n and \t) and normalizes line endings. */
export function sanitizeSelectionText(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "").trim();
}

/** Truncates a string to at most `maxBytes` UTF-8 bytes without splitting code points. */
export function truncateUtf8Bytes(input: string, maxBytes = MAX_CHIP_UTF8_BYTES): { text: string; byteLength: number; truncated: boolean } {
  const fullBytes = Buffer.byteLength(input, "utf8");
  if (fullBytes <= maxBytes) return { text: input, byteLength: fullBytes, truncated: false };
  let out = "";
  let used = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > maxBytes) break;
    out += ch;
    used += chBytes;
  }
  return { text: out, byteLength: used, truncated: true };
}

/** Escapes XML/HTML structural characters to prevent closing-tag prompt injection. */
export function escapeTagContent(raw: string): string {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttrValue(raw: string): string {
  return escapeTagContent(raw).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function normalizeSessionId(raw?: string | null): string {
  if (typeof raw !== "string") return DEFAULT_SESSION_ID;
  const cleaned = sanitizeSelectionText(raw).replace(/\s+/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 128) : DEFAULT_SESSION_ID;
}

function sanitizeOptionalMeta(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = sanitizeSelectionText(raw).replace(/\n+/g, " ");
  return cleaned.length > 0 ? cleaned.slice(0, maxLen) : undefined;
}

export class SelectionChipStore {
  readonly #db: Database | null;
  readonly #maxBytesPerChip: number;
  readonly #maxChipsPerSession: number;
  readonly #defaultTtlMs: number;
  readonly #now: () => number;
  readonly #chipsById = new Map<string, SelectionChip>();
  readonly #sessionOrder = new Map<string, string[]>();

  constructor(options: SelectionChipStoreOptions = {}) {
    this.#db = options.db ?? null;
    this.#maxBytesPerChip = options.maxBytesPerChip ?? MAX_CHIP_UTF8_BYTES;
    this.#maxChipsPerSession = options.maxChipsPerSession ?? MAX_CHIPS_PER_SESSION;
    this.#defaultTtlMs = options.defaultTtlMs ?? DEFAULT_CHIP_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
    if (this.#db) {
      this.#initSchemaAndHydrate(this.#db);
    }
  }

  #initSchemaAndHydrate(db: Database): void {
    db.exec("PRAGMA busy_timeout=5000;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS web_selection_chips (
        chip_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        panel TEXT NOT NULL,
        text TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        truncated INTEGER NOT NULL DEFAULT 0,
        mention_tag TEXT NOT NULL,
        source_ref TEXT,
        label TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS web_selection_chips_session_idx
        ON web_selection_chips(session_id, created_at);
    `);
    const nowMs = this.#now();
    db.query("DELETE FROM web_selection_chips WHERE expires_at <= ?").run(nowMs);
    const rows = db.query<{
      chip_id: string;
      session_id: string;
      panel: string;
      text: string;
      byte_length: number;
      truncated: number;
      mention_tag: string;
      source_ref: string | null;
      label: string | null;
      created_at: number;
      expires_at: number;
    }, [number]>(
      "SELECT chip_id, session_id, panel, text, byte_length, truncated, mention_tag, source_ref, label, created_at, expires_at FROM web_selection_chips WHERE expires_at > ? ORDER BY created_at ASC, chip_id ASC",
    ).all(nowMs);
    for (const row of rows) {
      if (!isSelectionPanel(row.panel)) continue;
      const chip: SelectionChip = {
        chipId: row.chip_id,
        sessionId: row.session_id,
        panel: row.panel,
        text: row.text,
        byteLength: row.byte_length,
        truncated: row.truncated !== 0,
        mentionTag: row.mention_tag,
        ...(row.source_ref ? { sourceRef: row.source_ref } : {}),
        ...(row.label ? { label: row.label } : {}),
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      };
      this.#chipsById.set(chip.chipId, chip);
      const order = this.#sessionOrder.get(chip.sessionId) ?? [];
      order.push(chip.chipId);
      this.#sessionOrder.set(chip.sessionId, order);
    }
  }

  capture(input: CaptureSelectionInput): SelectionChip {
    if (!isSelectionPanel(input.panel)) throw new Error(`Invalid panel "${String(input.panel)}": expected ${SELECTION_PANELS.join("|")}`);
    if (typeof input.text !== "string") throw new Error("Selection text must be a string");
    const cleaned = sanitizeSelectionText(input.text);
    if (!cleaned) throw new Error("Selection text is empty after sanitization");

    const ttlMs = input.ttlMs ?? this.#defaultTtlMs;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error(`Invalid ttlMs: ${String(ttlMs)}`);

    const sessionId = normalizeSessionId(input.sessionId);
    const nowMs = this.#now();
    this.pruneExpired(nowMs);

    const { text, byteLength, truncated } = truncateUtf8Bytes(cleaned, this.#maxBytesPerChip);
    const chipId = `chip_${randomBytes(8).toString("hex")}`;
    const sourceRef = sanitizeOptionalMeta(input.sourceRef, 256);
    const label = sanitizeOptionalMeta(input.label, 128);
    const chip: SelectionChip = {
      chipId, sessionId, panel: input.panel, text, byteLength, truncated,
      mentionTag: `<mention chip="${chipId}">`,
      ...(sourceRef !== undefined ? { sourceRef } : {}),
      ...(label !== undefined ? { label } : {}),
      createdAt: nowMs, expiresAt: Math.floor(nowMs + ttlMs),
    };

    const order = this.#sessionOrder.get(sessionId) ?? [];
    order.push(chipId);
    while (order.length > this.#maxChipsPerSession) {
      const evictedId = order.shift();
      if (evictedId) {
        this.#chipsById.delete(evictedId);
        this.#db?.query("DELETE FROM web_selection_chips WHERE chip_id = ?").run(evictedId);
      }
    }
    this.#sessionOrder.set(sessionId, order);
    this.#chipsById.set(chipId, chip);
    this.#db?.query(
      `INSERT OR REPLACE INTO web_selection_chips (
        chip_id, session_id, panel, text, byte_length, truncated, mention_tag, source_ref, label, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      chip.chipId,
      chip.sessionId,
      chip.panel,
      chip.text,
      chip.byteLength,
      chip.truncated ? 1 : 0,
      chip.mentionTag,
      chip.sourceRef ?? null,
      chip.label ?? null,
      chip.createdAt,
      chip.expiresAt,
    );
    return chip;
  }

  get(chipId: string): SelectionChip | null {
    const chip = this.#chipsById.get(chipId);
    if (!chip) return null;
    if (chip.expiresAt <= this.#now()) {
      this.#removeInternal(chipId, chip.sessionId);
      return null;
    }
    return chip;
  }

  list(sessionId?: string): SelectionChip[] {
    this.pruneExpired();
    const order = this.#sessionOrder.get(normalizeSessionId(sessionId));
    if (!order || order.length === 0) return [];
    const result: SelectionChip[] = [];
    for (const id of order) {
      const chip = this.#chipsById.get(id);
      if (chip) result.push(chip);
    }
    return result;
  }

  delete(chipId: string, sessionId?: string): boolean {
    this.pruneExpired();
    const chip = this.#chipsById.get(chipId);
    if (!chip) return false;
    if (sessionId !== undefined && chip.sessionId !== normalizeSessionId(sessionId)) return false;
    this.#removeInternal(chipId, chip.sessionId);
    return true;
  }

  compose(input: ComposeSelectionInput): ComposedSelectionResult {
    this.pruneExpired();
    const scopedSession = input.sessionId !== undefined ? normalizeSessionId(input.sessionId) : undefined;
    const included: SelectionChip[] = [];
    const missingChipIds: string[] = [];
    const seen = new Set<string>();

    for (const rawId of input.chipIds) {
      if (typeof rawId !== "string" || !rawId.trim()) continue;
      const id = rawId.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      const chip = this.#chipsById.get(id);
      if (!chip || (scopedSession !== undefined && chip.sessionId !== scopedSession)) {
        missingChipIds.push(id);
        continue;
      }
      included.push(chip);
    }

    const lines: string[] = [`<selection_context count="${included.length}">`];
    for (const chip of included) {
      const attrs = [`id="${escapeAttrValue(chip.chipId)}"`, `panel="${escapeAttrValue(chip.panel)}"`];
      if (chip.sourceRef) attrs.push(`source="${escapeAttrValue(chip.sourceRef)}"`);
      if (chip.label) attrs.push(`label="${escapeAttrValue(chip.label)}"`);
      lines.push(`  <mention_chip ${attrs.join(" ")}>`, `    ${escapeTagContent(chip.text)}`, "  </mention_chip>");
    }
    lines.push("</selection_context>");

    const contextBlock = lines.join("\n");
    const safePrompt = typeof input.prompt === "string" ? sanitizeSelectionText(input.prompt) : "";
    return {
      contextBlock,
      composedText: safePrompt ? `${contextBlock}\n\n${safePrompt}` : contextBlock,
      includedChipIds: included.map((c) => c.chipId),
      missingChipIds,
      chipCount: included.length,
    };
  }

  pruneExpired(nowMs = this.#now()): number {
    let removed = 0;
    for (const [chipId, chip] of this.#chipsById) {
      if (chip.expiresAt <= nowMs) {
        this.#removeInternal(chipId, chip.sessionId);
        removed += 1;
      }
    }
    return removed;
  }

  #removeInternal(chipId: string, sessionId: string): void {
    this.#chipsById.delete(chipId);
    this.#db?.query("DELETE FROM web_selection_chips WHERE chip_id = ?").run(chipId);
    const order = this.#sessionOrder.get(sessionId);
    if (!order) return;
    const idx = order.indexOf(chipId);
    if (idx !== -1) order.splice(idx, 1);
    if (order.length === 0) this.#sessionOrder.delete(sessionId);
  }
}

async function parseJsonObject(req: Request): Promise<Record<string, unknown> | Response> {
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Response.json({ error: "invalid_body", message: "JSON object required" }, { status: 400 });
    }
    return parsed as Record<string, unknown>;
  } catch {
    return Response.json({ error: "invalid_json", message: "Malformed JSON body" }, { status: 400 });
  }
}

export async function handleSelectionRoute(req: Request, store: SelectionChipStore, authCheck?: RouteAuthCheck): Promise<Response | null> {
  const url = new URL(req.url);
  const { pathname } = url;
  const isChips = pathname === "/api/v2/selection/chips";
  const isCompose = pathname === "/api/v2/selection/compose";
  const deleteMatch = pathname.match(/^\/api\/v2\/selection\/chips\/([^/]+)$/);
  if (!isChips && !isCompose && !deleteMatch) return null;

  if (authCheck) {
    const auth = await authCheck(req);
    if (auth instanceof Response) return auth;
    if (auth === false) return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const headerSessionId = req.headers.get("x-session-id") ?? undefined;
  if (isChips && req.method === "POST") {
    const body = await parseJsonObject(req);
    if (body instanceof Response) return body;
    try {
      const chip = store.capture({
        panel: body.panel as SelectionPanel, text: body.text as string,
        sessionId: typeof body.sessionId === "string" ? body.sessionId : headerSessionId,
        sourceRef: typeof body.sourceRef === "string" ? body.sourceRef : undefined,
        label: typeof body.label === "string" ? body.label : undefined,
        ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : undefined,
      });
      return Response.json({ chipId: chip.chipId, mentionTag: chip.mentionTag, chip }, { status: 201 });
    } catch (error) {
      return Response.json({ error: "invalid_selection", message: error instanceof Error ? error.message : "Invalid selection" }, { status: 400 });
    }
  }
  if (isChips && req.method === "GET") {
    const sessionId = url.searchParams.get("sessionId") ?? headerSessionId;
    const chips = store.list(sessionId);
    return Response.json({ sessionId: normalizeSessionId(sessionId), count: chips.length, chips });
  }
  if (deleteMatch && req.method === "DELETE") {
    const chipId = decodeURIComponent(deleteMatch[1]);
    const sessionId = url.searchParams.get("sessionId") ?? headerSessionId;
    if (!store.delete(chipId, sessionId)) return Response.json({ error: "not_found", chipId }, { status: 404 });
    return Response.json({ deleted: true, chipId });
  }
  if (isCompose && req.method === "POST") {
    const body = await parseJsonObject(req);
    if (body instanceof Response) return body;
    if (!Array.isArray(body.chipIds) || body.chipIds.length === 0) {
      return Response.json({ error: "invalid_chip_ids", message: "chipIds must be a non-empty array" }, { status: 400 });
    }
    return Response.json(store.compose({
      chipIds: body.chipIds as string[],
      prompt: typeof body.prompt === "string" ? body.prompt : undefined,
      sessionId: typeof body.sessionId === "string" ? body.sessionId : headerSessionId,
    }));
  }
  return Response.json({ error: "method_not_allowed" }, { status: 405 });
}

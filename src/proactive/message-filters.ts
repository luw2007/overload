import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { Observation } from "./types";

export type MessageFilterKind = "chat" | "similar";
export interface MessageContext {
  chatId?: string;
  chatName?: string;
  chatType?: string;
  text: string;
}
export interface MessageFilter {
  id: string;
  kind: MessageFilterKind;
  chatId?: string;
  chatName?: string;
  sample?: string;
  createdAt: string;
}

export const MESSAGE_FILTER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS proactive_message_filters(
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('chat','similar')),
    target_key TEXT NOT NULL UNIQUE,
    chat_id TEXT,
    chat_name TEXT,
    sample TEXT,
    created_at TEXT NOT NULL
  );
`;

type FilterRow = { id: string; kind: MessageFilterKind; chat_id: string | null; chat_name: string | null; sample: string | null; created_at: string };
const mapFilter = (row: FilterRow): MessageFilter => ({
  id: row.id, kind: row.kind, chatId: row.chat_id ?? undefined,
  chatName: row.chat_name ?? undefined, sample: row.sample ?? undefined, createdAt: row.created_at,
});

function normalizeVariables(text: string): string {
  return text.normalize("NFKC").toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<id>")
    .replace(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:[t\s]+\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?/g, "<date>")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "<time>")
    .replace(/(?<![a-z0-9_])\d+(?:\.\d+)?(?![a-z0-9_])/g, "<n>");
}
/** Deterministic template matching, not an LLM preference or a message-ID blacklist. */
export function normalizeMessageTemplate(text: string): string {
  return normalizeVariables(text).replace(/[\s\p{P}\p{S}]+/gu, "");
}
function substantiveLength(text: string): number {
  return Array.from(normalizeVariables(text).replace(/<(?:date|time|id|n)>|[\s\p{P}\p{S}]/gu, "")).length;
}
function riskMarkers(text: string): string {
  return [...new Set(text.normalize("NFKC").toLowerCase().match(/(?<![\p{L}\p{N}._-])@[\p{L}\p{N}._-]{1,24}|\bp[0-5]\b|\burgent\b|\basap\b|\berror\b|\bfailed\b|告警|阻塞|失败|故障|紧急/gu) ?? [])].sort().join(",");
}
function bigrams(text: string): Set<string> {
  const chars = Array.from(text);
  return new Set(chars.slice(1).map((char, i) => chars[i] + char));
}
export function similarMessage(sample: string, candidate: string): boolean {
  // Don't turn a short/generic fragment into a broad filter or hide a new escalation.
  if (substantiveLength(sample) < 12 || substantiveLength(candidate) < 12 || riskMarkers(sample) !== riskMarkers(candidate)) return false;
  const a = normalizeMessageTemplate(sample), b = normalizeMessageTemplate(candidate);
  if (a === b) return true;
  if (Math.min(a.length, b.length) / Math.max(a.length, b.length) < 0.8) return false;
  const left = bigrams(a), right = bigrams(b);
  const overlap = [...left].filter(pair => right.has(pair)).length;
  return 2 * overlap / (left.size + right.size) >= 0.9;
}

export function canBlockChat(message: MessageContext): boolean {
  return Boolean(message.chatId) && !["p2p", "dm", "private", "direct"].includes(message.chatType?.toLowerCase() ?? "");
}
export function messageContext(observation: Pick<Observation, "source" | "body" | "metadata">): MessageContext | undefined {
  if (observation.source !== "messages") return undefined;
  const meta = observation.metadata ?? {};
  const str = (key: string) => typeof meta[key] === "string" ? meta[key] as string : undefined;
  return { chatId: str("chatId"), chatName: str("chatName"), chatType: str("chatType"), text: str("messageText") ?? observation.body };
}
export function matchesMessageFilter(message: MessageContext, filters: MessageFilter[]): boolean {
  return filters.some(rule => rule.kind === "chat"
    ? Boolean(message.chatId && message.chatId === rule.chatId)
    : Boolean(rule.sample && similarMessage(rule.sample, message.text)));
}

/** Uses the authoritative Control DB; callers create rules only from retained source evidence. */
export class MessageFilterStore {
  constructor(private readonly db: Database) {}
  list(): MessageFilter[] {
    return this.db.query<FilterRow, []>("SELECT * FROM proactive_message_filters ORDER BY created_at DESC, id").all().map(mapFilter);
  }
  addFromObservation(observation: Observation, kind: MessageFilterKind): MessageFilter {
    const message = messageContext(observation);
    if (!message) throw new Error("Only messages observations can be filtered");
    if (kind !== "chat" && kind !== "similar") throw new Error("Filter kind must be chat or similar");
    if (kind === "chat" && !canBlockChat(message)) throw new Error("Group chat ID is unavailable; collect a new message or use similar-content filtering");
    const sample = message.text.trim().slice(0, 4000);
    if (kind === "similar" && substantiveLength(sample) < 12) throw new Error("Message content is too short for a safe similar-content filter");
    const targetKey = kind === "chat" ? `chat:${message.chatId}` : `similar:${createHash("sha256").update(normalizeMessageTemplate(sample)).digest("hex")}`;
    this.db.query("INSERT OR IGNORE INTO proactive_message_filters VALUES(?,?,?,?,?,?,?)")
      .run(randomUUID(), kind, targetKey, kind === "chat" ? message.chatId! : null, message.chatName ?? null, kind === "similar" ? sample : null, new Date().toISOString());
    return mapFilter(this.db.query<FilterRow, [string]>("SELECT * FROM proactive_message_filters WHERE target_key=?").get(targetKey)!);
  }
  remove(id: string): boolean {
    return this.db.query("DELETE FROM proactive_message_filters WHERE id=?").run(id).changes > 0;
  }
}

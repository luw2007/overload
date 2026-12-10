export type MemoryResource = "profile" | "soul" | "memory" | "goals" | "upcoming" | "topics";
export type AgentWritesPolicy = "enabled" | "disabled";
export type MemoryActor = "owner" | "agent";

export const PROFILE_OWNER_MAX_BYTES = 4_096;
export const DEFAULT_MEMORY_DOC_MAX_BYTES = 32_768;
export const SUMMARY_MAX_BYTES = 240;
export const TITLE_MAX_BYTES = 240;

export const RESOURCE_MAX_BYTES: Record<MemoryResource, number> = {
  profile: PROFILE_OWNER_MAX_BYTES,
  soul: DEFAULT_MEMORY_DOC_MAX_BYTES,
  memory: DEFAULT_MEMORY_DOC_MAX_BYTES,
  goals: 64_000,
  upcoming: 64_000,
  topics: DEFAULT_MEMORY_DOC_MAX_BYTES,
};

const VALID_RESOURCES = new Set<MemoryResource>([
  "profile",
  "soul",
  "memory",
  "goals",
  "upcoming",
  "topics",
]);

const SHORTHAND_DOC_KEYS: Record<string, { resource: MemoryResource; id: string }> = {
  user: { resource: "profile", id: "owner" },
  profile: { resource: "profile", id: "owner" },
  "USER_PROFILE.md": { resource: "profile", id: "owner" },
  soul: { resource: "soul", id: "default" },
  "SOUL.md": { resource: "soul", id: "default" },
  memory: { resource: "memory", id: "default" },
  "MEMORY.md": { resource: "memory", id: "default" },
  goals: { resource: "goals", id: "default" },
  "GOALS.md": { resource: "goals", id: "default" },
  upcoming: { resource: "upcoming", id: "default" },
  "UPCOMING.md": { resource: "upcoming", id: "default" },
};

export interface MemoryDocument {
  readonly resource: MemoryResource;
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly summary: string;
  readonly revision: string;
  readonly agentWrites: AgentWritesPolicy;
  readonly bytes: number;
  readonly maxBytes: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly verifiedAt?: string;
  readonly verifiedBy?: string;
}

export interface MemoryDocumentMeta {
  readonly resource: MemoryResource;
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly revision: string;
  readonly agentWrites: AgentWritesPolicy;
  readonly bytes: number;
  readonly maxBytes: number;
  readonly updatedAt: string;
  readonly verifiedAt?: string;
  readonly verifiedBy?: string;
}

export interface MemoryDocRow {
  resource: MemoryResource;
  doc_id: string;
  title: string;
  text: string;
  summary: string;
  revision: number;
  agent_writes: AgentWritesPolicy;
  deleted: number;
  max_bytes: number;
  created_at: string;
  updated_at: string;
  verified_at?: string | null;
  verified_by?: string | null;
}

export type MemoryPatchOperation =
  | { readonly op: "append_bullet"; readonly heading: string; readonly bullet: string }
  | { readonly op: "replace_bullet"; readonly oldBullet: string; readonly newBullet: string; readonly heading?: string }
  | { readonly op: "upsert_section"; readonly heading: string; readonly content: string };

export type ApplyMemoryPatchResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "invalid_operation" | "target_not_found"; readonly message: string };

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function validDocumentId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

export function formatMemoryDocKey(resource: MemoryResource, id: string): string {
  return `${resource}/${id}`;
}

export function parseMemoryDocKey(
  docKey: string,
): { resource: MemoryResource; id: string; docKey: string } | null {
  const trimmed = docKey.trim();
  if (!trimmed) return null;
  if (trimmed in SHORTHAND_DOC_KEYS) {
    const mapped = SHORTHAND_DOC_KEYS[trimmed]!;
    return {
      resource: mapped.resource,
      id: mapped.id,
      docKey: formatMemoryDocKey(mapped.resource, mapped.id),
    };
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx !== trimmed.lastIndexOf("/")) return null;
  const resource = trimmed.slice(0, slashIdx) as MemoryResource;
  const id = trimmed.slice(slashIdx + 1);
  if (!VALID_RESOURCES.has(resource) || !validDocumentId(id)) return null;
  return { resource, id, docKey: formatMemoryDocKey(resource, id) };
}

export function defaultMaxBytesForDoc(resource: MemoryResource, id: string): number {
  if (resource === "profile" && id === "owner") return PROFILE_OWNER_MAX_BYTES;
  return RESOURCE_MAX_BYTES[resource];
}

export function parseRevision(expectedRevision: number | string): number | null {
  if (typeof expectedRevision === "number") {
    return Number.isSafeInteger(expectedRevision) && expectedRevision >= 0 ? expectedRevision : null;
  }
  const cleaned = expectedRevision.trim().replace(/^["rR]|"$/g, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function mapMemoryDoc(row: MemoryDocRow): MemoryDocument {
  return {
    resource: row.resource,
    id: row.doc_id,
    title: row.title,
    text: row.text,
    summary: row.summary,
    revision: String(row.revision),
    agentWrites: row.agent_writes,
    bytes: utf8Bytes(row.text),
    maxBytes: row.max_bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.verified_at ? { verifiedAt: row.verified_at } : {}),
    ...(row.verified_by ? { verifiedBy: row.verified_by } : {}),
  };
}

export function mapMemoryDocMeta(row: MemoryDocRow): MemoryDocumentMeta {
  return {
    resource: row.resource,
    id: row.doc_id,
    title: row.title,
    summary: row.summary,
    revision: String(row.revision),
    agentWrites: row.agent_writes,
    bytes: utf8Bytes(row.text),
    maxBytes: row.max_bytes,
    updatedAt: row.updated_at,
    ...(row.verified_at ? { verifiedAt: row.verified_at } : {}),
    ...(row.verified_by ? { verifiedBy: row.verified_by } : {}),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeHeadingTitle(raw: string): string | null {
  const cleaned = raw.trim().replace(/^#{1,6}\s+/, "").trim();
  if (!cleaned || /[\r\n]/.test(cleaned)) return null;
  return cleaned;
}

interface FenceState {
  char: "`" | "~";
  len: number;
}

/**
 * CommonMark-compliant fenced code block state transition:
 * - Up to 3 leading spaces allowed; 4+ spaces is an indented line, not a fence.
 * - Closing fence must match `char`, have length >= `open.len`, and have NO info string.
 */
function advanceFenceState(current: FenceState | null, line: string): { next: FenceState | null; isFenceLine: boolean } {
  if (!current) {
    const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!openMatch) return { next: null, isFenceLine: false };
    const seq = openMatch[1]!;
    const rest = openMatch[2] ?? "";
    const ch = seq[0] as "`" | "~";
    if (ch === "`" && rest.includes("`")) return { next: null, isFenceLine: false };
    return { next: { char: ch, len: seq.length }, isFenceLine: true };
  }
  const closeRe = current.char === "`"
    ? new RegExp(`^ {0,3}\`{${current.len},}[ \\t]*$`)
    : new RegExp(`^ {0,3}~{${current.len},}[ \\t]*$`);
  if (closeRe.test(line)) {
    return { next: null, isFenceLine: true };
  }
  return { next: current, isFenceLine: false };
}

export function findMarkdownLevel2Section(
  lines: readonly string[],
  headingTitle: string,
): { headerIdx: number; endIdx: number } | null {
  const targetRe = new RegExp(`^##\\s+${escapeRegExp(headingTitle)}\\s*$`);
  let fence: FenceState | null = null;
  let headerIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const step = advanceFenceState(fence, line);
    fence = step.next;
    if (step.isFenceLine || fence !== null) continue;
    if (headerIdx === -1) {
      if (targetRe.test(line)) headerIdx = i;
    } else if (/^#{1,2}\s+\S/.test(line)) {
      return { headerIdx, endIdx: i };
    }
  }
  return headerIdx === -1 ? null : { headerIdx, endIdx: lines.length };
}

function formatBulletLine(rawBullet: string, marker = "-", indent = ""): string | null {
  const normalized = rawBullet.replace(/\r\n/g, "\n").trim();
  if (!normalized || normalized.includes("\n")) return null;
  if (/^[-*+]\s+\S/.test(normalized)) return `${indent}${normalized}`;
  const stripped = normalized.replace(/^[-*+]\s*/, "").trim();
  return stripped ? `${indent}${marker} ${stripped}` : null;
}

function applySinglePatchOperation(currentText: string, op: MemoryPatchOperation): ApplyMemoryPatchResult {
  const normalizedDoc = currentText.replace(/\r\n/g, "\n");
  const lines = normalizedDoc.length > 0 ? normalizedDoc.split("\n") : [];

  if (op.op === "append_bullet") {
    const headingTitle = normalizeHeadingTitle(op.heading);
    if (!headingTitle) {
      return { ok: false, reason: "invalid_operation", message: "append_bullet requires a single-line heading" };
    }
    const bulletLine = formatBulletLine(op.bullet);
    if (!bulletLine) {
      return { ok: false, reason: "invalid_operation", message: "append_bullet requires a single-line non-empty bullet" };
    }

    const found = findMarkdownLevel2Section(lines, headingTitle);
    if (!found) {
      const trimmedEnd = [...lines];
      while (trimmedEnd.length > 0 && trimmedEnd[trimmedEnd.length - 1]!.trim() === "") trimmedEnd.pop();
      if (trimmedEnd.length > 0) trimmedEnd.push("", `## ${headingTitle}`, bulletLine);
      else trimmedEnd.push(`## ${headingTitle}`, bulletLine);
      return { ok: true, text: trimmedEnd.join("\n") };
    }

    let insertAt = found.endIdx;
    while (insertAt > found.headerIdx + 1 && lines[insertAt - 1]!.trim() === "") insertAt--;
    const nextLines = [...lines];
    nextLines.splice(insertAt, 0, bulletLine);
    return { ok: true, text: nextLines.join("\n") };
  }

  if (op.op === "replace_bullet") {
    const oldTrimmed = op.oldBullet.replace(/\r\n/g, "\n").trim();
    if (!oldTrimmed || oldTrimmed.includes("\n")) {
      return { ok: false, reason: "invalid_operation", message: "replace_bullet requires a single-line oldBullet" };
    }
    const oldBare = oldTrimmed.replace(/^[-*+]\s+/, "").trim();
    if (!oldBare) {
      return { ok: false, reason: "invalid_operation", message: "replace_bullet oldBullet cannot be empty" };
    }

    let searchStart = 0;
    let searchEnd = lines.length;
    if (op.heading !== undefined) {
      const headingTitle = normalizeHeadingTitle(op.heading);
      if (!headingTitle) {
        return { ok: false, reason: "invalid_operation", message: "replace_bullet heading is invalid" };
      }
      const section = findMarkdownLevel2Section(lines, headingTitle);
      if (!section) {
        return { ok: false, reason: "target_not_found", message: `Markdown section "## ${headingTitle}" not found` };
      }
      searchStart = section.headerIdx + 1;
      searchEnd = section.endIdx;
    }

    let fence: FenceState | null = null;
    for (let i = 0; i < searchEnd; i++) {
      const line = lines[i]!;
      const step = advanceFenceState(fence, line);
      fence = step.next;
      if (step.isFenceLine || fence !== null || i < searchStart) continue;

      const bulletMatch = line.match(/^(\s*)([-*+])\s+(.*)$/);
      if (!bulletMatch) continue;
      const [, indent = "", marker = "-", itemBody = ""] = bulletMatch;
      if (line.trim() === oldTrimmed || itemBody.trim() === oldBare) {
        const replacement = formatBulletLine(op.newBullet, marker, indent);
        if (!replacement) {
          return { ok: false, reason: "invalid_operation", message: "replace_bullet requires a single-line non-empty newBullet" };
        }
        const nextLines = [...lines];
        nextLines[i] = replacement;
        return { ok: true, text: nextLines.join("\n") };
      }
    }
    return { ok: false, reason: "target_not_found", message: `Bullet matching "${oldBare}" not found` };
  }

  if (op.op === "upsert_section") {
    const headingTitle = normalizeHeadingTitle(op.heading);
    if (!headingTitle) {
      return { ok: false, reason: "invalid_operation", message: "upsert_section requires a single-line heading" };
    }
    const rawBody = op.content.replace(/\r\n/g, "\n").trim();
    const dupHeaderRe = new RegExp(`^##\\s+${escapeRegExp(headingTitle)}\\s*(?:\\n|$)`);
    const cleanBody = rawBody.replace(dupHeaderRe, "").trim();
    const sectionLines = cleanBody ? [`## ${headingTitle}`, ...cleanBody.split("\n")] : [`## ${headingTitle}`];

    const found = findMarkdownLevel2Section(lines, headingTitle);
    if (!found) {
      const trimmedEnd = [...lines];
      while (trimmedEnd.length > 0 && trimmedEnd[trimmedEnd.length - 1]!.trim() === "") trimmedEnd.pop();
      if (trimmedEnd.length > 0) trimmedEnd.push("", ...sectionLines);
      else trimmedEnd.push(...sectionLines);
      return { ok: true, text: trimmedEnd.join("\n") };
    }

    const replacementBlock = found.endIdx < lines.length ? [...sectionLines, ""] : sectionLines;
    const nextLines = [...lines];
    nextLines.splice(found.headerIdx, found.endIdx - found.headerIdx, ...replacementBlock);
    return { ok: true, text: nextLines.join("\n") };
  }

  return { ok: false, reason: "invalid_operation", message: "Unsupported memory patch operation" };
}

/**
 * Pure Markdown patch engine applying a sequence of `append_bullet`, `replace_bullet`,
 * and `upsert_section` operations without touching SQLite.
 */
export function applyMemoryPatchOperations(
  currentText: string,
  operations: readonly MemoryPatchOperation[],
): ApplyMemoryPatchResult {
  let workingText = currentText;
  for (const op of operations) {
    const applied = applySinglePatchOperation(workingText, op);
    if (!applied.ok) return applied;
    workingText = applied.text;
  }
  return { ok: true, text: workingText };
}

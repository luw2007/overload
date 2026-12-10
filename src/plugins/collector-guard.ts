/**
 * Read-only lexical write-verb guard & weak-ID non-reply isolation for plugin collectors (P2-2).
 *
 * Mirrors Persona's `connector.WriteVerb` lexical guard and `subscriptions` weak-ID (`h:`)
 * isolation: plugin collectors run unattended and must never invoke write-verb commands/tools
 * or expose synthetic/positional weak IDs as outbound reply targets.
 */

import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import type { SignalItem } from "../proactive/collect";
import { isRecord } from "../proactive/types";

const WRITE_VERBS = new Set([
  "accept", "add", "append", "apply", "approve", "archive", "assign",
  "attach", "block", "buy", "cancel", "charge", "clear", "close",
  "comment", "confirm", "create", "decline", "delete", "deploy", "destroy",
  "detach", "disable", "dismiss", "drop", "edit", "empty", "enable",
  "erase", "execute", "flag", "follow", "forward", "grant", "insert",
  "invite", "invoke", "kill", "like", "lock", "mark", "merge",
  "modify", "move", "mute", "order", "patch", "pay", "pin", "place",
  "publish", "purchase", "purge", "put", "react", "refund", "reject",
  "remove", "rename", "reopen", "reply", "reserve", "reset", "restart",
  "restore", "revoke", "save", "sell", "send", "set", "share",
  "sign", "snooze", "star", "start", "stop", "submit", "subscribe",
  "trade", "transfer", "trash", "trigger", "unarchive", "unblock",
  "unfollow", "unlock", "unmute", "unpin", "unstar", "unsubscribe",
  "update", "upload", "upsert", "withdraw", "write",
]);

const OS_WRITE_BINS = new Set([
  "rm", "rmdir", "mv", "cp", "chmod", "chown", "touch", "truncate",
  "mkdir", "tee", "dd", "kill", "pkill", "ln", "install",
]);

const SHELL_BINS = new Set(["sh", "bash", "zsh", "dash", "fish"]);
const INTERPRETER_BINS = new Set(["bun", "node", "python", "python3", "deno", "tsx", "uv", "ruby"]);
const GIT_WRITE_SUBCOMMANDS = new Set([
  "push", "commit", "add", "rm", "mv", "reset", "checkout", "switch",
  "merge", "rebase", "cherry-pick", "revert", "tag", "clean", "apply", "am", "init", "clone",
]);
const HTTP_WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const CURL_DATA_FLAGS = new Set([
  "-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "-F", "--form", "-T", "--upload-file", "--json",
]);
const SAFE_VALUE_FLAGS = new Set([
  "--db", "--state-dir", "--stateDir", "--config", "--window", "--window-hours",
  "--limit", "--top", "--format", "--output-format", "--since", "-n", "-C",
]);
const SCRIPT_EXTS = new Set([".py", ".ts", ".js", ".mjs", ".cjs", ".sh", ".rb"]);
const WEAK_PLACEHOLDER_RE =
  /^(?:default|latest|current|item|msg|message|signal|event|row|entry|tmp|temp|unknown|none|null|undefined|n\/a|na)(?:[-_:]?\d*)?$/i;

/** Splits identifier at underscores, hyphens, dots, slashes, colons, spaces, and camelCase transitions. */
export function splitLexicalWords(identifier: string): string[] {
  const words: string[] = [];
  let cur = "";
  const flush = () => {
    if (cur.length > 0) {
      words.push(cur.toLowerCase());
      cur = "";
    }
  };
  for (let i = 0; i < identifier.length; i += 1) {
    const ch = identifier[i]!;
    if (!/[A-Za-z0-9]/.test(ch)) {
      flush();
      continue;
    }
    const isUpper = ch >= "A" && ch <= "Z";
    const prev = cur.length > 0 ? cur[cur.length - 1]! : "";
    const prevLower = prev >= "a" && prev <= "z";
    const prevUpper = prev >= "A" && prev <= "Z";
    const next = i + 1 < identifier.length ? identifier[i + 1]! : "";
    const nextLower = next >= "a" && next <= "z";
    if (isUpper && cur.length > 0 && (prevLower || (prevUpper && nextLower))) {
      flush();
    }
    cur += ch;
  }
  flush();
  return words;
}

/** Returns the first write verb found in a tool/command identifier, or null when read-only. */
export function findLexicalWriteVerb(identifier: string): string | null {
  for (const w of splitLexicalWords(identifier)) {
    if (WRITE_VERBS.has(w)) return w;
  }
  return null;
}

export function assertReadOnlyMcpToolName(toolName: string): void {
  const verb = findLexicalWriteVerb(toolName);
  if (verb) {
    throw new Error(`Read-only MCP tool '${toolName}' blocked by lexical write-verb guard (matched '${verb}')`);
  }
}

function checkInlineScript(code: string, label: string): { ok: true } | { ok: false; verb: string; reason: string } {
  if (/\b(?:writeFileSync|writeFile|appendFileSync|appendFile|rmSync|unlinkSync|mkdirSync|renameSync|rmdirSync)\b/.test(code)) {
    return { ok: false, verb: "write", reason: `${label} inline script contains filesystem write call` };
  }
  const methodMatch = /\bmethod\s*[:=]\s*['"](POST|PUT|PATCH|DELETE)['"]/i.exec(code);
  if (methodMatch) {
    return {
      ok: false,
      verb: methodMatch[1]!.toLowerCase(),
      reason: `${label} inline script uses mutating HTTP method ${methodMatch[1]!.toUpperCase()}`,
    };
  }
  if (/\bopen\s*\([^)]*,\s*['"][wa+]/i.test(code)) {
    return { ok: false, verb: "write", reason: `${label} inline script opens file for writing` };
  }
  const sqlMatch = /\b(INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE|TRUNCATE\s+TABLE)\b/i.exec(code);
  if (sqlMatch) {
    const verb = sqlMatch[1]!.split(/\s+/)[0]!.toLowerCase();
    return { ok: false, verb, reason: `${label} inline script contains mutating SQL (${verb})` };
  }
  return { ok: true };
}

function checkShellCommand(script: string, label: string): { ok: true } | { ok: false; verb: string; reason: string } {
  if (/(?:^|\s)(?:\d*>>?|&>)\s*(?!\/dev\/null\b)\S+/.test(script)) {
    return { ok: false, verb: "write", reason: `${label} shell command performs output redirection` };
  }
  const inlineCheck = checkInlineScript(script, label);
  if (!inlineCheck.ok) return inlineCheck;
  const segments = script.split(/(?:&&|\|\||;|\||\r?\n)/);
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const subCheck = validateReadOnlyCollectorCommand(tokens, label);
    if (!subCheck.ok) return subCheck;
  }
  return { ok: true };
}

/** Validates that a plugin collector / preCollect / readonly command is lexically read-only. */
export function validateReadOnlyCollectorCommand(
  command: readonly string[],
  label = "collector.command",
): { ok: true } | { ok: false; verb: string; reason: string } {
  if (!Array.isArray(command) || command.length === 0 || !command[0]?.trim()) {
    return { ok: false, verb: "invalid", reason: `${label} must be a non-empty command` };
  }
  const binRaw = command[0]!.trim();
  const bin = basename(binRaw).toLowerCase();
  if (OS_WRITE_BINS.has(bin)) {
    return { ok: false, verb: bin, reason: `${label} executable '${bin}' is a mutating OS command` };
  }
  const binVerb = findLexicalWriteVerb(basename(binRaw, extname(binRaw)));
  if (binVerb) {
    return { ok: false, verb: binVerb, reason: `${label} executable '${binRaw}' contains write verb '${binVerb}'` };
  }

  if (SHELL_BINS.has(bin)) {
    for (let i = 1; i < command.length; i += 1) {
      const tok = command[i]!;
      if ((tok === "-c" || tok === "-lc") && i + 1 < command.length) {
        return checkShellCommand(command[i + 1]!, label);
      }
    }
  }

  if (bin === "sqlite3") {
    const sqlText = command.slice(1).join(" ");
    const sqlMatch = /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|ATTACH|VACUUM)\b/i.exec(sqlText);
    if (sqlMatch) {
      const verb = sqlMatch[1]!.toLowerCase();
      return { ok: false, verb, reason: `${label} sqlite3 command contains mutating SQL '${verb}'` };
    }
    return { ok: true };
  }

  if (bin === "git") {
    let skipNext = false;
    for (const tok of command.slice(1)) {
      if (skipNext) { skipNext = false; continue; }
      if (tok === "-C" || tok === "-c" || tok === "--git-dir" || tok === "--work-tree") { skipNext = true; continue; }
      if (tok.startsWith("-")) continue;
      if (GIT_WRITE_SUBCOMMANDS.has(tok.toLowerCase())) {
        return { ok: false, verb: tok.toLowerCase(), reason: `${label} git subcommand '${tok}' is mutating` };
      }
      break;
    }
    return { ok: true };
  }

  const isInterpreter = INTERPRETER_BINS.has(bin);
  let skipNextValue = false;
  let expectingMethod = false;
  for (let i = 1; i < command.length; i += 1) {
    const tok = command[i]!.trim();
    if (!tok) continue;
    if (expectingMethod) {
      expectingMethod = false;
      if (HTTP_WRITE_METHODS.has(tok.toUpperCase())) {
        return { ok: false, verb: tok.toLowerCase(), reason: `${label} uses mutating HTTP method ${tok.toUpperCase()}` };
      }
      continue;
    }
    if (skipNextValue) {
      skipNextValue = false;
      continue;
    }
    if (bin === "curl" || bin === "http" || bin === "httpie") {
      if (CURL_DATA_FLAGS.has(tok) || tok.startsWith("--data")) {
        return { ok: false, verb: "post", reason: `${label} uses mutating upload/data flag '${tok}'` };
      }
    }
    if (tok === "-X" || tok === "--request" || tok === "--method") {
      expectingMethod = true;
      continue;
    }
    const eqMethod = /^--(?:method|request)=(.+)$/i.exec(tok);
    if (eqMethod && HTTP_WRITE_METHODS.has(eqMethod[1]!.toUpperCase())) {
      return { ok: false, verb: eqMethod[1]!.toLowerCase(), reason: `${label} uses mutating HTTP method ${eqMethod[1]!.toUpperCase()}` };
    }
    if (isInterpreter && (tok === "-e" || tok === "--eval" || tok === "-c") && i + 1 < command.length) {
      const res = checkInlineScript(command[i + 1]!, label);
      if (!res.ok) return res;
      skipNextValue = true;
      continue;
    }
    if (SAFE_VALUE_FLAGS.has(tok)) {
      skipNextValue = true;
      continue;
    }
    if (tok === "--mode" && i + 1 < command.length) {
      const modeVal = command[i + 1]!.trim().toLowerCase();
      if (modeVal !== "readonly" && modeVal !== "read-only" && modeVal !== "read") {
        const verb = findLexicalWriteVerb(modeVal) ?? modeVal;
        return { ok: false, verb, reason: `${label} --mode='${modeVal}' is not read-only` };
      }
      skipNextValue = true;
      continue;
    }
    if (tok.startsWith("--")) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx > 2) {
        const k = tok.slice(2, eqIdx);
        const v = tok.slice(eqIdx + 1);
        if (k === "dry-run" || k === "readonly" || k === "read-only") continue;
        const vVerb = findLexicalWriteVerb(v);
        if (vVerb) {
          return { ok: false, verb: vVerb, reason: `${label} flag '${tok}' contains write verb '${vVerb}'` };
        }
      }
      if (tok === "--dry-run" || tok === "--readonly" || tok === "--read-only") continue;
      const flagVerb = findLexicalWriteVerb(tok.slice(2));
      if (flagVerb) {
        return { ok: false, verb: flagVerb, reason: `${label} flag '${tok}' contains write verb '${flagVerb}'` };
      }
      continue;
    }
    if (tok.startsWith("-")) continue;

    // Filesystem path token: inspect only script filename basename (never directory parents), skip data files.
    if (tok.includes("/") || tok.startsWith("~") || tok.startsWith(".")) {
      const ext = extname(tok).toLowerCase();
      if (SCRIPT_EXTS.has(ext)) {
        const scriptVerb = findLexicalWriteVerb(basename(tok, ext));
        if (scriptVerb) {
          return { ok: false, verb: scriptVerb, reason: `${label} script '${basename(tok)}' contains write verb '${scriptVerb}'` };
        }
      }
      continue;
    }

    // URL path/endpoint token (e.g. `notifications?all=false`) — skip query parameters unless HTTP write method specified
    if (/^[a-zA-Z0-9._/-]+\?[a-zA-Z0-9_=&%-]+$/.test(tok)) continue;

    if (HTTP_WRITE_METHODS.has(tok.toUpperCase())) {
      return { ok: false, verb: tok.toLowerCase(), reason: `${label} uses mutating HTTP method ${tok.toUpperCase()}` };
    }
    const argVerb = findLexicalWriteVerb(tok);
    if (argVerb) {
      return { ok: false, verb: argVerb, reason: `${label} argument '${tok}' contains write verb '${argVerb}'` };
    }
  }
  return { ok: true };
}

/** Returns true when a raw collector item ID is missing, positional/numeric, generic placeholder, or weak hash. */
export function isWeakCollectorId(rawId: unknown, pluginId?: string): boolean {
  if (typeof rawId !== "string") return true;
  let cleaned = rawId.trim();
  if (!cleaned) return true;
  if (pluginId && cleaned.startsWith(`${pluginId}:`)) {
    cleaned = cleaned.slice(pluginId.length + 1).trim();
  }
  if (!cleaned || cleaned.startsWith("h:") || cleaned.startsWith("weak:")) return true;
  if (/^\d{1,8}$/.test(cleaned)) return true;
  if (WEAK_PLACEHOLDER_RE.test(cleaned)) return true;
  if (cleaned.length < 3) return true;
  return false;
}

/** Returns true when an emitted SignalItem ID represents a non-replyable weak collector hash/id. */
export function isWeakSignalId(signalId: string | undefined): boolean {
  if (typeof signalId !== "string" || !signalId.trim()) return true;
  const trimmed = signalId.trim();
  if (trimmed.startsWith("h:") || trimmed.startsWith("weak:") || trimmed.includes(":h:")) return true;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    return isWeakCollectorId(trimmed.slice(colonIdx + 1), trimmed.slice(0, colonIdx));
  }
  return isWeakCollectorId(trimmed);
}

function clipStr(s: unknown, max: number): string {
  return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * Normalizes a raw collector JSON row into a `SignalItem`, enforcing weak-ID non-reply isolation:
 * - Missing/positional/placeholder IDs are hashed deterministically under `${pluginId}:h:<digest>`
 * - Weak-ID (and read-only collector) rows are marked `replyable: false` and stripped of reply targets (`message` / `replyTo`).
 */
export function normalizePluginCollectorItem(
  pluginId: string,
  source: string,
  row: Record<string, unknown>,
  readOnlyByDefault = true,
): SignalItem | null {
  const title = clipStr(row.title ?? "", 90);
  if (!title) return null;
  const summary = clipStr(row.summary ?? "", 220);
  const occurredAt = typeof row.occurredAt === "string" && row.occurredAt.trim() ? row.occurredAt.trim() : undefined;
  const url = typeof row.url === "string" && /^https?:\/\//i.test(row.url) ? row.url : undefined;
  const rawSender = typeof row.sender === "string" ? row.sender : typeof row.author === "string" ? row.author : "";

  const weakId = isWeakCollectorId(row.id, pluginId);
  let id: string;
  if (weakId) {
    const hash = createHash("sha256")
      .update(`${title}\0${occurredAt ?? ""}\0${rawSender}\0${url ?? ""}\0${summary}`)
      .digest("hex")
      .slice(0, 20);
    id = `${pluginId}:h:${hash}`;
  } else {
    const rawId = String(row.id).trim();
    id = rawId.startsWith(`${pluginId}:`) ? rawId : `${pluginId}:${rawId}`;
  }

  // Weak-ID items and read-only collectors must never propagate reply anchors/contexts downstream.
  const canAttachReplyContext = !weakId && !readOnlyByDefault && isRecord(row.message) && typeof row.message.chatId === "string";
  const replyable = !weakId && !readOnlyByDefault && Boolean(canAttachReplyContext || (typeof row.replyTo === "string" && row.replyTo.trim()));

  return {
    id,
    source,
    title,
    summary,
    occurredAt,
    url,
    urgent: row.urgent === true,
    weakId,
    replyable,
    ...(canAttachReplyContext
      ? {
          message: {
            chatId: String(row.message!.chatId).trim(),
            chatName: typeof row.message!.chatName === "string" ? row.message!.chatName : undefined,
            chatType: typeof row.message!.chatType === "string" ? row.message!.chatType : undefined,
            text: typeof row.message!.text === "string" ? row.message!.text : summary,
          },
        }
      : {}),
  };
}

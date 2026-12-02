import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { immediateTx, isSchemaEnsured, markSchemaEnsured, openSqliteDb } from "../shared/sqlite";
import { collectInvestSignals, collectLocalInbox } from "./collect-invest";
import { collectUrgentMentionPatterns, findInvestDomain, loadDomains, matchDomainForSignal } from "./domains";
import { MessageFilterStore, matchesMessageFilter, type MessageContext, type MessageFilter } from "./message-filters";
import type { ProactiveStore } from "./store";
import { SignalTriageRuleStore } from "./triage-rules";
import { loadPlugins } from "../plugins/registry";
import { collectPluginSignals } from "../plugins/runtime";
import type { ProactiveConfig } from "./types";

export { collectInvestSignals, collectLocalInbox };

export interface SignalItem {
  id: string;
  source: "overload" | "invest" | "calendar" | "messages" | "mail" | "tasks" | "documents" | "github" | "git" | "local-inbox" | (string & {});
  title: string;
  summary: string;
  occurredAt?: string;
  url?: string;
  urgent?: boolean;
  domainId?: string;
  message?: MessageContext;
}

export interface SourceSummary {
  source: string;
  ok: boolean;
  count: number;
  filteredOut?: number;
  error?: string;
}

export interface CollectedSignals {
  collectedAt: string;
  windowHours: number;
  sources: SourceSummary[];
  items: SignalItem[];
}

export interface SignalCursor {
  source: string;
  watermark: string;
  lastFingerprint: string;
  updatedAt: number;
}

export const SIGNAL_CURSORS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS signal_cursors(
    source TEXT PRIMARY KEY,
    watermark TEXT NOT NULL,
    last_fingerprint TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

export function ensureSignalCursorSchema(db: Database): void {
  if (
    isSchemaEnsured(db, "signal_cursors") &&
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='signal_cursors'").get()
  ) {
    return;
  }
  db.exec(SIGNAL_CURSORS_SCHEMA);
  markSchemaEnsured(db, "signal_cursors");
}

export function getSignalCursor(db: Database, source: string): SignalCursor | undefined {
  ensureSignalCursorSchema(db);
  const row = db
    .query("SELECT source, watermark, last_fingerprint, updated_at FROM signal_cursors WHERE source = ?")
    .get(source) as { source: string; watermark: string; last_fingerprint: string; updated_at: number } | null;
  return row
    ? {
        source: row.source,
        watermark: row.watermark,
        lastFingerprint: row.last_fingerprint,
        updatedAt: row.updated_at,
      }
    : undefined;
}

function sourceItemsFingerprint(items: SignalItem[]): string {
  const normalized = items
    .map(i => `${i.id}|${i.title}|${i.summary}|${i.urgent ? 1 : 0}`)
    .sort()
    .join("\n");
  return createHash("sha256").update(normalized).digest("hex");
}

const LOCAL_BIN_DIR = join(homedir(), ".local", "bin");
const BUN_BIN_DIR = join(homedir(), ".bun", "bin");
const LARK_CLI = existsSync(join(LOCAL_BIN_DIR, "lark-cli")) ? join(LOCAL_BIN_DIR, "lark-cli") : "lark-cli";
const GH_CLI = existsSync("/opt/homebrew/bin/gh") ? "/opt/homebrew/bin/gh" : "gh";
const GIT_CLI = "/usr/bin/git";
const HIGH_SIGNAL_GH_REASONS = new Set(["mention", "review_requested", "assign", "author", "team_mention"]);
const DEFAULT_REPOS: string[] = [];

function buildToolPath(): string {
  return [LOCAL_BIN_DIR, "/opt/homebrew/bin", BUN_BIN_DIR, process.env.PATH || "/usr/local/bin:/usr/bin:/bin"]
    .filter(Boolean)
    .join(":");
}

function rfc3339Local(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const hh = pad(Math.floor(Math.abs(offsetMin) / 60));
  const mm = pad(Math.abs(offsetMin) % 60);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${hh}:${mm}`;
}

async function execCmd(argv: string[], timeoutMs = 25_000, cwd?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const proc = Bun.spawn(argv, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PATH: buildToolPath(),
    },
  });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { ok: !timedOut && code === 0, stdout, stderr: timedOut ? `timeout after ${timeoutMs}ms` : stderr };
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch {
    const idx = trimmed.indexOf("{");
    const arrIdx = trimmed.indexOf("[");
    const start = idx === -1 ? arrIdx : arrIdx === -1 ? idx : Math.min(idx, arrIdx);
    if (start >= 0) return JSON.parse(trimmed.slice(start));
    throw new Error("unparseable json output");
  }
}

function asArray(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];
}

function clip(s: unknown, max = 220): string {
  return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

async function collectCalendar(now: Date): Promise<{ summary: SourceSummary; items: SignalItem[] }> {
  const start = new Date(now.getTime() - 2 * 3600_000);
  const end = new Date(now.getTime() + 28 * 3600_000);
  const res = await execCmd([LARK_CLI, "calendar", "+agenda", "--start", rfc3339Local(start), "--end", rfc3339Local(end), "--as", "user", "--format", "json"]);
  if (!res.ok) return { summary: { source: "calendar", ok: false, count: 0, error: clip(res.stderr || res.stdout, 160) }, items: [] };
  const parsed = parseJson(res.stdout) as Record<string, unknown>;
  const data = (parsed?.data ?? parsed) as Record<string, unknown>;
  const events = asArray(data?.events ?? data?.items ?? parsed);
  const items: SignalItem[] = events.slice(0, 15).map((ev, i) => {
    const st = (ev.start_time as Record<string, unknown> | undefined)?.datetime ?? ev.start_time ?? "";
    const et = (ev.end_time as Record<string, unknown> | undefined)?.datetime ?? ev.end_time ?? "";
    const rsvp = clip(ev.rsvp_status ?? ev.self_rsvp_status ?? "", 30);
    return {
      id: `cal:${clip(ev.event_id ?? ev.id ?? i, 80)}`,
      source: "calendar",
      title: clip(ev.summary ?? ev.title ?? "(无标题日程)", 120),
      summary: `${clip(st, 32)} ~ ${clip(et, 32)}${rsvp ? ` | RSVP: ${rsvp}` : ""}`,
      occurredAt: clip(st, 40) || undefined,
      urgent: rsvp === "needs_action",
    };
  });
  return { summary: { source: "calendar", ok: true, count: items.length }, items };
}

async function collectMessages(
  now: Date,
  windowHours: number,
  filters: MessageFilter[],
  urgentMentions: string[] = [],
  sinceWatermark?: string,
): Promise<{ summary: SourceSummary; items: SignalItem[] }> {
  const defaultStartMs = now.getTime() - windowHours * 3600_000;
  const parsedCursor = sinceWatermark ? Date.parse(sinceWatermark) : Number.NaN;
  const startMs =
    Number.isFinite(parsedCursor) && parsedCursor > defaultStartMs && parsedCursor <= now.getTime()
      ? Math.max(defaultStartMs, parsedCursor - 60_000)
      : defaultStartMs;
  const start = new Date(startMs);
  const res = await execCmd([
    LARK_CLI, "im", "+messages-search",
    "--start", rfc3339Local(start),
    "--end", rfc3339Local(now),
    "--as", "user", "--format", "json",
  ], 35_000);
  if (!res.ok) return { summary: { source: "messages", ok: false, count: 0, error: clip(res.stderr || res.stdout, 160) }, items: [] };
  const parsed = parseJson(res.stdout) as Record<string, unknown>;
  const data = (parsed?.data ?? parsed) as Record<string, unknown>;
  return parseMessageSignals(asArray(data?.messages ?? data?.items ?? parsed), filters, urgentMentions);
}

export function parseMessageSignals(
  msgs: Record<string, unknown>[],
  filters: MessageFilter[] = [],
  urgentMentions: string[] = [],
): { summary: SourceSummary; items: SignalItem[] } {
  const items: SignalItem[] = [];
  let filteredOut = 0;
  for (const m of msgs) {
    const body = m.body as Record<string, unknown> | undefined;
    let content = m.content ?? m.text ?? body?.content ?? m.body ?? "";
    if (typeof content === "string" && content.trim().startsWith("{")) {
      try { content = JSON.parse(content); } catch {}
    }
    if (content && typeof content === "object") content = (content as Record<string, unknown>).text ?? "";
    const text = clip(content, 4000);
    const nestedChat = m.chat as Record<string, unknown> | undefined;
    const chatId = typeof (m.chat_id ?? nestedChat?.chat_id ?? nestedChat?.id) === "string" ? String(m.chat_id ?? nestedChat?.chat_id ?? nestedChat?.id).trim() : undefined;
    const chatName = clip(m.chat_name ?? nestedChat?.name ?? "", 120) || undefined;
    const chatType = clip(m.chat_type ?? nestedChat?.chat_type ?? nestedChat?.type ?? "", 30) || undefined;
    const message: MessageContext = { chatId, chatName, chatType, text };
    const chat = clip(chatName ?? chatId ?? "", 60);
    const sender = clip((m.sender as Record<string, unknown> | undefined)?.name ?? m.sender_name ?? m.sender_id ?? "", 40);
    if (!text || text.includes("此会话尚未获得 Overload 执行授权") || text.includes("验证码通知") || chat.includes("虚拟账号用户群") || matchesMessageFilter(message, filters)) { filteredOut++; continue; }
    const mentionHit = urgentMentions.some(token => token && text.toLowerCase().includes(token.toLowerCase()));
    items.push({
      id: `msg:${clip(m.message_id ?? m.id ?? items.length, 80)}`,
      source: "messages",
      message,
      title: `${chat || "飞书消息"}${sender ? ` (${sender})` : ""}`,
      summary: text.slice(0, 220),
      occurredAt: clip(m.create_time ?? m.created_at ?? "", 40) || undefined,
      urgent: mentionHit || /P0|P1|告警|阻塞|urgent|ASAP/i.test(text),
    });
    if (items.length >= 25) break;
  }
  return { summary: { source: "messages", ok: true, count: items.length, filteredOut }, items };
}

async function collectMail(now: Date, windowHours: number): Promise<{ summary: SourceSummary; items: SignalItem[] }> {
  const start = new Date(now.getTime() - windowHours * 3600_000);
  const filter = JSON.stringify({ time_range: { start_time: rfc3339Local(start), end_time: rfc3339Local(now) } });
  const res = await execCmd([LARK_CLI, "mail", "+triage", "--as", "user", "--format", "json", "--filter", filter], 35_000);
  if (!res.ok) return { summary: { source: "mail", ok: false, count: 0, error: clip(res.stderr || res.stdout, 160) }, items: [] };
  const parsed = parseJson(res.stdout) as Record<string, unknown>;
  const data = (parsed?.data ?? parsed) as Record<string, unknown>;
  const mails = asArray(data?.messages ?? data?.items ?? parsed);
  const items: SignalItem[] = mails.slice(0, 15).map((m, i) => ({
    id: `mail:${clip(m.message_id ?? m.id ?? i, 80)}`,
    source: "mail",
    title: clip(m.subject ?? "(无主题邮件)", 120),
    summary: `${clip(m.from ?? m.sender ?? "", 60)} | ${clip(m.snippet ?? m.summary ?? "", 160)}`,
    occurredAt: clip(m.date ?? "", 40) || undefined,
  }));
  return { summary: { source: "mail", ok: true, count: items.length }, items };
}

async function collectTasks(): Promise<{ summary: SourceSummary; items: SignalItem[] }> {
  let res = await execCmd([LARK_CLI, "task", "+get-my-tasks", "--complete=false", "--page-limit", "20", "--as", "user", "--format", "json"], 25_000);
  if (!res.ok) {
    res = await execCmd([LARK_CLI, "task", "+get-related-tasks", "--include-complete=false", "--page-limit", "20", "--as", "user", "--format", "json"], 25_000);
  }
  if (!res.ok) return { summary: { source: "tasks", ok: false, count: 0, error: clip(res.stderr || res.stdout, 160) }, items: [] };
  const parsed = parseJson(res.stdout) as Record<string, unknown>;
  const data = (parsed?.data ?? parsed) as Record<string, unknown>;
  const tasks = asArray(data?.tasks ?? data?.items ?? parsed);
  const items: SignalItem[] = tasks.slice(0, 15).map((t, i) => ({
    id: `task:${clip(t.guid ?? t.id ?? i, 80)}`,
    source: "tasks",
    title: clip(t.summary ?? t.title ?? "(未命名任务)", 120),
    summary: clip(t.description ?? (t.due ? `截止: ${JSON.stringify(t.due)}` : "进行中"), 180),
    occurredAt: clip(t.updated_at ?? t.created_at ?? "", 40) || undefined,
  }));
  return { summary: { source: "tasks", ok: true, count: items.length }, items };
}

async function collectGithub(ownedPrefixes: string[] = []): Promise<{ summary: SourceSummary; items: SignalItem[] }> {
  const res = await execCmd([GH_CLI, "api", "notifications?all=false&per_page=50"], 20_000);
  if (!res.ok) return { summary: { source: "github", ok: false, count: 0, error: clip(res.stderr || res.stdout, 160) }, items: [] };
  const rows = asArray(parseJson(res.stdout));
  const items: SignalItem[] = [];
  let filteredOut = 0;
  for (const row of rows) {
    const reason = String(row.reason ?? "");
    const repo = String((row.repository as Record<string, unknown> | undefined)?.full_name ?? "");
    const subject = (row.subject as Record<string, unknown> | undefined) ?? {};
    const keep = HIGH_SIGNAL_GH_REASONS.has(reason) || ownedPrefixes.some(prefix => prefix && repo.startsWith(prefix));
    if (!keep) { filteredOut++; continue; }
    items.push({
      id: `gh:${clip(row.id ?? `${repo}:${subject.title}`, 80)}`,
      source: "github",
      title: `[${repo}] ${clip(subject.title ?? "", 110)}`,
      summary: `reason=${reason}, type=${clip(subject.type ?? "", 30)}`,
      occurredAt: clip(row.updated_at ?? "", 40) || undefined,
      url: clip(subject.url ?? "", 200) || undefined,
      urgent: HIGH_SIGNAL_GH_REASONS.has(reason),
    });
  }
  return { summary: { source: "github", ok: true, count: items.length, filteredOut }, items };
}

async function collectGitRepos(repos = DEFAULT_REPOS): Promise<{ summary: SourceSummary; items: SignalItem[] }> {
  const items: SignalItem[] = [];
  for (const repo of repos) {
    if (!existsSync(repo)) continue;
    const [branchRes, statusRes, logRes] = await Promise.all([
      execCmd([GIT_CLI, "-C", repo, "rev-parse", "--abbrev-ref", "HEAD"], 5_000),
      execCmd([GIT_CLI, "-C", repo, "status", "--porcelain"], 5_000),
      execCmd([GIT_CLI, "-C", repo, "log", "--since=24 hours ago", "--oneline", "-n", "5"], 5_000),
    ]);
    const branch = clip(branchRes.stdout, 60);
    const dirtyLines = statusRes.stdout.trim() ? statusRes.stdout.trim().split("\n").length : 0;
    const recentCommits = logRes.stdout.trim() ? logRes.stdout.trim().split("\n") : [];
    if (dirtyLines > 0 || recentCommits.length > 0) {
      items.push({
        id: `git:${basename(repo)}:${branch}`,
        source: "git",
        title: `仓库 ${basename(repo)} (${branch})`,
        summary: `未提交变更 ${dirtyLines} 个；近 24h 提交 ${recentCommits.length} 条${recentCommits[0] ? `（最新: ${clip(recentCommits[0], 80)}）` : ""}`,
      });
    }
  }
  return { summary: { source: "git", ok: true, count: items.length }, items };
}

export function collectOverloadLedger(options: { dbPath?: string; now?: number } = {}): { summary: SourceSummary; items: SignalItem[] } {
  const dbPath = options.dbPath ?? join(homedir(), ".overload", "ledger.db");
  const cutoffMs = (options.now ?? Date.now()) - 48 * 3600_000;
  if (!existsSync(dbPath)) {
    return { summary: { source: "overload", ok: false, count: 0, error: "ledger.db not found" }, items: [] };
  }
  const db = openSqliteDb(dbPath, { readonly: true, caller: "collectSignals" });
  try {
    const items: SignalItem[] = [];
    // 1. Pending requests. Age alone must never hide an awaiting-human ask.
    // Old requests with contradictory/missing session state remain visible for
    // investigation, but are not evidence of a current urgent decision.
    const openReqs = db.query(`
      SELECT r.request_uid, r.stable_id, r.kind, r.state, r.created_at, r.detail,
        s.stable_id AS session_record_id, s.host, s.runtime, s.cwd, s.branch, c.state AS session_state
      FROM requests r LEFT JOIN sessions s ON r.stable_id = s.stable_id
      LEFT JOIN current c ON r.stable_id = c.stable_id
      WHERE r.state = 'pending' AND r.resolved_at IS NULL
      ORDER BY CASE WHEN c.state = 'awaiting_human' OR r.created_at >= ? THEN 0 ELSE 1 END,
        r.created_at DESC, r.request_uid DESC LIMIT 12
    `).all(cutoffMs) as Array<Record<string, unknown>>;
    let filteredOut = 0;
    for (const r of openReqs) {
      const detailStr = String(r.detail ?? "");
      if (detailStr.includes("ccprobe-sess") || detailStr.includes('"tool_name":"unknown"')) { filteredOut++; continue; }
      let summaryText = detailStr;
      try {
        const d = JSON.parse(detailStr) as Record<string, unknown>;
        summaryText = clip(d.summary ?? d.question ?? d.tool_name ?? detailStr, 200);
      } catch {
        summaryText = clip(detailStr, 200);
      }
      const repo = r.cwd ? basename(String(r.cwd)) : "未知工作区";
      const branch = r.branch ? `(${r.branch})` : "";
      const occurredAt = typeof r.created_at === "number" ? new Date(r.created_at).toISOString() : undefined;
      const historical = typeof r.created_at === "number" && r.created_at < cutoffMs && r.session_state !== "awaiting_human";
      const context = historical ? `历史请求（${occurredAt?.slice(0, 10)}），原会话状态=${r.session_state ?? "未核实"}，需核对现场；` : "";
      items.push({
        id: `ov-req:${r.request_uid}`,
        source: "overload",
        title: `${historical ? "待核查历史请求" : "待你决策"} [${r.kind}] ${repo}${branch}`,
        summary: `${context}${summaryText}（session: ${r.stable_id}）`,
        occurredAt,
        url: r.session_record_id ? `http://127.0.0.1:4870/agents/${encodeURIComponent(String(r.stable_id))}` : undefined,
        urgent: !historical,
      });
      if (items.length >= 5) break;
    }

    // 2. Active / working / stalled / recent sessions across local & devbox (last 48h)
    const recentSessions = db.query(`
      SELECT c.stable_id, c.queue, c.state, c.q5_reason, c.last_event_at, s.host, s.runtime, s.cwd, s.branch
      FROM current c JOIN sessions s ON c.stable_id = s.stable_id
      WHERE c.last_event_at >= ? OR c.queue IN ('q1', 'q5')
      ORDER BY CASE c.queue WHEN 'q1' THEN 1 WHEN 'q5' THEN 2 WHEN 'q2' THEN 3 ELSE 4 END, c.last_event_at DESC
      LIMIT 12
    `).all(cutoffMs) as Array<Record<string, unknown>>;
    for (const s of recentSessions) {
      const repo = s.cwd ? basename(String(s.cwd)) : "unknown";
      const branch = s.branch ? `(${s.branch})` : "";
      const queue = String(s.queue ?? "-");
      const state = String(s.state ?? "unknown");
      const reason = s.q5_reason ? `，原因: ${s.q5_reason}` : "";
      items.push({
        id: `ov-sess:${clip(s.stable_id, 80)}`,
        source: "overload",
        title: `Agent 会话 [${s.host}:${s.runtime}] ${repo}${branch}`,
        summary: `状态=${state}，队列=${queue}${reason}（${clip(s.stable_id, 46)}）`,
        occurredAt: typeof s.last_event_at === "number" ? new Date(s.last_event_at).toISOString() : undefined,
        urgent: queue === "q1" || queue === "q5",
      });
    }

    // 3. Open infrastructure incidents (herdr/orca/devbox)
    const incidents = db.query(`
      SELECT id, source, opened_at, detail FROM incidents WHERE closed_at IS NULL ORDER BY opened_at DESC LIMIT 5
    `).all() as Array<Record<string, unknown>>;
    if (incidents.length > 0) {
      const names = incidents.map(i => String(i.source)).join(", ");
      items.push({
        id: `ov-inc:${names}`,
        source: "overload",
        title: `Overload 采集通道异常 (${incidents.length} 项)`,
        summary: `未关闭异常源：${names}（可能影响远端/子会话同步）`,
        occurredAt: typeof incidents[0]?.opened_at === "number" ? new Date(Number(incidents[0].opened_at)).toISOString() : undefined,
      });
    }

    return { summary: { source: "overload", ok: true, count: items.length, filteredOut }, items };
  } catch (err) {
    return { summary: { source: "overload", ok: false, count: 0, error: clip(err, 160) }, items: [] };
  } finally {
    db.close();
  }
}

export async function collectDocuments(now: Date, windowHours = 48): Promise<{ summary: SourceSummary; items: SignalItem[] }> {
  const since = new Date(now.getTime() - Math.max(windowHours, 24) * 3600_000);
  const res = await execCmd([
    LARK_CLI, "drive", "+search",
    "--query", "",
    "--edited-since", rfc3339Local(since),
    "--page-size", "20",
    "--sort", "edit_time_asc",
    "--as", "user",
    "--format", "json",
  ], 35_000);
  if (!res.ok) return { summary: { source: "documents", ok: false, count: 0, error: clip(res.stderr || res.stdout, 140) }, items: [] };
  try {
    const parsed = parseJson(res.stdout) as Record<string, unknown>;
    const data = (parsed?.data ?? parsed) as Record<string, unknown>;
    const results = asArray(data?.results);
    const items: SignalItem[] = results.slice(0, 15).map((entry, idx) => {
      const meta = (entry.result_meta && typeof entry.result_meta === "object" ? entry.result_meta : {}) as Record<string, unknown>;
      const token = String(meta.token ?? idx);
      const title = clip(entry.title_highlighted ?? meta.title ?? "(未命名文档)", 90);
      const docType = String(meta.doc_types ?? entry.entity_type ?? "doc");
      const owner = meta.owner_name ? String(meta.owner_name) : "";
      const editor = meta.edit_user_name ? String(meta.edit_user_name) : "";
      const updated = meta.update_time_iso
        ? String(meta.update_time_iso)
        : typeof meta.update_time === "number"
          ? new Date(meta.update_time * 1000).toISOString()
          : undefined;
      const url = typeof meta.url === "string" && /^https?:\/\//i.test(meta.url) ? meta.url : undefined;
      const summary = [
        `类型:${docType}`,
        owner ? `Owner:${owner}` : "",
        editor && editor !== owner ? `最近编辑:${editor}` : "",
      ].filter(Boolean).join(" | ");
      return {
        id: `doc:${token}`,
        source: "documents",
        title: `文档更新: ${title}`,
        summary: summary || "飞书云文档近期有编辑",
        occurredAt: updated,
        url,
      };
    });
    return { summary: { source: "documents", ok: true, count: items.length }, items };
  } catch (err) {
    return { summary: { source: "documents", ok: false, count: 0, error: clip(err, 120) }, items: [] };
  }
}



export function ingestSignalsToStore(
  signals: CollectedSignals,
  store: ProactiveStore,
): { inserted: number; sourcesRecorded: number; changedSources: number; zeroDelta: boolean } {
  ensureSignalCursorSchema(store.database);
  let inserted = 0;
  let sourcesRecorded = 0;
  let changedSources = 0;
  const nowMs = Date.parse(signals.collectedAt) || Date.now();
  for (const s of signals.sources) {
    sourcesRecorded++;
    if (!s.ok) {
      store.recordSourceError(s.source, s.error || "collection failed");
      continue;
    }
    const sourceItems = signals.items.filter(it => it.source === s.source);
    const nextFingerprint = sourceItemsFingerprint(sourceItems);
    const prevCursor = getSignalCursor(store.database, s.source);
    const fingerprintUnchanged = Boolean(prevCursor && prevCursor.lastFingerprint === nextFingerprint);
    if (!fingerprintUnchanged && sourceItems.length > 0) {
      changedSources++;
    }
    if (fingerprintUnchanged) {
      store.ingest({
        source: s.source,
        observations: [],
        coverage: "complete",
        details: `${s.count} item(s) (unchanged cursor)${s.filteredOut ? ` (${s.filteredOut} filtered)` : ""}`,
      });
    } else {
      const obs = sourceItems.map((it, idx) => {
        const externalId = it.id.trim() || `${s.source}:${idx}`;
        const title = it.title.trim() || "(无标题)";
        const existingObs = !it.occurredAt ? store.getObservationByExternalId(s.source, externalId) : undefined;
        const stableOccurredAt =
          it.occurredAt ??
          (existingObs && existingObs.title === title && existingObs.body === it.summary ? existingObs.occurredAt : signals.collectedAt);
        return {
          id: externalId,
          source: s.source,
          externalId,
          title,
          body: it.summary,
          url: it.url,
          occurredAt: stableOccurredAt,
          metadata: {
            trust: s.source === "overload" || s.source === "invest" ? "local-ledger" : "untrusted-external",
            urgent: Boolean(it.urgent),
            ...(it.message ? { chatId: it.message.chatId, chatName: it.message.chatName, chatType: it.message.chatType, messageText: it.message.text } : {}),
          },
        };
      });
      const res = store.ingest({
        source: s.source,
        observations: obs,
        coverage: "complete",
        details: `${s.count} item(s)${s.filteredOut ? ` (${s.filteredOut} filtered)` : ""}`,
      });
      inserted += res.inserted;
    }
    immediateTx(store.database, () => {
      store.database
        .query(
          "INSERT INTO signal_cursors(source, watermark, last_fingerprint, updated_at) VALUES(?, ?, ?, ?) ON CONFLICT(source) DO UPDATE SET watermark=excluded.watermark, last_fingerprint=excluded.last_fingerprint, updated_at=excluded.updated_at",
        )
        .run(s.source, signals.collectedAt, nextFingerprint, nowMs);
    });
  }
  return { inserted, sourcesRecorded, changedSources, zeroDelta: inserted === 0 && changedSources === 0 };
}

export function filterCollectedMessages(signals: CollectedSignals, store?: ProactiveStore): CollectedSignals {
  if (!store) return signals;
  const filters = new MessageFilterStore(store.database).list();
  let msgFilteredOut = 0;
  const afterMessageFilters = signals.items.filter(item => {
    if (item.source !== "messages" || !matchesMessageFilter(item.message ?? { text: item.summary }, filters)) return true;
    msgFilteredOut++;
    return false;
  });
  const triage = new SignalTriageRuleStore(store.database).applyToSignals(afterMessageFilters);
  const domains = loadDomains(store.stateDir);
  const enriched = triage.items.map(it => {
    if (it.domainId) return it;
    const matched = matchDomainForSignal(it, domains);
    return matched ? { ...it, domainId: matched.id } : it;
  });
  const mutedBySource = new Map<string, number>();
  const keptIds = new Set(enriched.map(i => i.id));
  for (const item of afterMessageFilters) {
    if (!keptIds.has(item.id)) {
      mutedBySource.set(item.source, (mutedBySource.get(item.source) ?? 0) + 1);
    }
  }
  return {
    ...signals,
    items: enriched,
    sources: signals.sources.map(source => {
      const extraMuted = (source.source === "messages" ? msgFilteredOut : 0) + (mutedBySource.get(source.source) ?? 0);
      if (!extraMuted) return source;
      return {
        ...source,
        count: enriched.filter(item => item.source === source.source).length,
        filteredOut: (source.filteredOut ?? 0) + extraMuted,
      };
    }),
  };
}

export interface CollectHighSignalOptions {
  store?: ProactiveStore;
  localInboxDir?: string;
  ledgerPath?: string;
  investBaseDir?: string;
  investDbPath?: string;
  includeOverloadContext?: boolean;
  sources?: Partial<ProactiveConfig["sources"]>;
  now?: Date;
}

export function filterExternalUrgentSignals(
  items: SignalItem[],
  notifiedIds: Record<string, string> = {},
): SignalItem[] {
  return items.filter(it => it.urgent && it.source !== "overload" && !notifiedIds[it.id]);
}

export async function collectHighSignal(
  windowHours = 24,
  options?: CollectHighSignalOptions,
): Promise<CollectedSignals> {
  const now = options?.now ?? new Date();
  const src = options?.sources;
  const includeOverload = options?.includeOverloadContext ?? false;
  const stateDir = options?.store?.stateDir ?? join(homedir(), ".overload");
  const domains = loadDomains(stateDir, src?.repositories ?? DEFAULT_REPOS);
  const investDomain = findInvestDomain(domains);
  const loadedPlugins = loadPlugins(stateDir);
  const pluginCollectors = loadedPlugins.plugins.filter(p => Boolean(p.manifest.collector));
  const hasInvestPlugin = pluginCollectors.some(
    p => p.manifest.id === "invest" || p.manifest.collector?.source === "invest",
  );
  const syncResults: Array<{ summary: SourceSummary; items: SignalItem[] }> = [];

  if (includeOverload) {
    syncResults.push(collectOverloadLedger({ dbPath: options?.ledgerPath, now: now.getTime() }));
  }
  if (!hasInvestPlugin) {
    syncResults.push(
      collectInvestSignals({
        baseDir: options?.investBaseDir ?? investDomain?.investBaseDir,
        dbPath: options?.investDbPath ?? investDomain?.investDbPath,
        now: now.getTime(),
        windowHours,
      }),
    );
  }
  const inboxDir = options?.localInboxDir ?? src?.localInbox;
  syncResults.push(collectLocalInbox(inboxDir));

  const urgentMentions = collectUrgentMentionPatterns(domains);
  const ghPrefixes = [
    ...(process.env.OVERLOAD_GITHUB_ACCOUNT ? [`${process.env.OVERLOAD_GITHUB_ACCOUNT.trim()}/`] : []),
    ...domains.map(d => d.ghOwnerPrefix).filter((p): p is string => Boolean(p)),
  ];
  const msgWatermark = options?.store ? getSignalCursor(options.store.database, "messages")?.watermark : undefined;
  const asyncTasks: Array<Promise<{ summary: SourceSummary; items: SignalItem[] }>> = [];
  for (const plugin of pluginCollectors) {
    asyncTasks.push(collectPluginSignals(plugin.manifest, { windowHours, now, stateDir }));
  }
  if (src?.calendar !== false) asyncTasks.push(collectCalendar(now));
  if (src?.messages !== false) asyncTasks.push(collectMessages(now, windowHours, options?.store ? new MessageFilterStore(options.store.database).list() : [], urgentMentions, msgWatermark));
  if (src?.mail !== false) asyncTasks.push(collectMail(now, windowHours));
  if (src?.tasks !== false) asyncTasks.push(collectTasks());
  if (src?.documents !== false) asyncTasks.push(collectDocuments(now, windowHours));
  if (src?.github !== false) asyncTasks.push(collectGithub(ghPrefixes));
  const repos = src?.repositories?.length ? src.repositories : domains.map(d => d.cwd);
  if (repos.length > 0) asyncTasks.push(collectGitRepos(repos));

  const externalResults = await Promise.all(asyncTasks);
  const results = [...syncResults, ...externalResults];
  const collected = filterCollectedMessages({
    collectedAt: now.toISOString(),
    windowHours,
    sources: results.map(r => r.summary),
    items: results.flatMap(r => r.items),
  }, options?.store);
  if (options?.store) {
    ingestSignalsToStore(collected, options.store);
  }
  return collected;
}

import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { MessageFilterStore, matchesMessageFilter, type MessageContext, type MessageFilter } from "./message-filters";
import type { ProactiveStore } from "./store";
import type { ProactiveConfig } from "./types";

export interface SignalItem {
  id: string;
  source: "overload" | "invest" | "calendar" | "messages" | "mail" | "tasks" | "documents" | "github" | "git" | "local-inbox";
  title: string;
  summary: string;
  occurredAt?: string;
  url?: string;
  urgent?: boolean;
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

const LARK_CLI = existsSync("/Users/example/.local/bin/lark-cli") ? "/Users/example/.local/bin/lark-cli" : "lark-cli";
const GH_CLI = existsSync("/opt/homebrew/bin/gh") ? "/opt/homebrew/bin/gh" : "gh";
const GIT_CLI = "/usr/bin/git";
const HIGH_SIGNAL_GH_REASONS = new Set(["mention", "review_requested", "assign", "author", "team_mention"]);
const OWNED_GH_PREFIX = "luw2007/";
const DEFAULT_REPOS = [
  "/Users/example/go/src/example.com/lark_admin/project-repo",
  "/Users/example/ai/overload",
  "/Users/example/plugins/invest",
];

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
      PATH: "/Users/example/.local/bin:/opt/homebrew/bin:/Users/example/.bun/bin:/usr/local/bin:/usr/bin:/bin",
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

async function collectMessages(now: Date, windowHours: number, filters: MessageFilter[]): Promise<{ summary: SourceSummary; items: SignalItem[] }> {
  const start = new Date(now.getTime() - windowHours * 3600_000);
  const res = await execCmd([
    LARK_CLI, "im", "+messages-search",
    "--start", rfc3339Local(start),
    "--end", rfc3339Local(now),
    "--as", "user", "--format", "json",
  ], 35_000);
  if (!res.ok) return { summary: { source: "messages", ok: false, count: 0, error: clip(res.stderr || res.stdout, 160) }, items: [] };
  const parsed = parseJson(res.stdout) as Record<string, unknown>;
  const data = (parsed?.data ?? parsed) as Record<string, unknown>;
  return parseMessageSignals(asArray(data?.messages ?? data?.items ?? parsed), filters);
}

export function parseMessageSignals(msgs: Record<string, unknown>[], filters: MessageFilter[] = []): { summary: SourceSummary; items: SignalItem[] } {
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
    items.push({
      id: `msg:${clip(m.message_id ?? m.id ?? items.length, 80)}`,
      source: "messages",
      message,
      title: `${chat || "飞书消息"}${sender ? ` (${sender})` : ""}`,
      summary: text.slice(0, 220),
      occurredAt: clip(m.create_time ?? m.created_at ?? "", 40) || undefined,
      urgent: /@负责人|@operator|P0|P1|告警|阻塞|urgent|ASAP/i.test(text),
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

async function collectGithub(): Promise<{ summary: SourceSummary; items: SignalItem[] }> {
  const res = await execCmd([GH_CLI, "api", "notifications?all=false&per_page=50"], 20_000);
  if (!res.ok) return { summary: { source: "github", ok: false, count: 0, error: clip(res.stderr || res.stdout, 160) }, items: [] };
  const rows = asArray(parseJson(res.stdout));
  const items: SignalItem[] = [];
  let filteredOut = 0;
  for (const row of rows) {
    const reason = String(row.reason ?? "");
    const repo = String((row.repository as Record<string, unknown> | undefined)?.full_name ?? "");
    const subject = (row.subject as Record<string, unknown> | undefined) ?? {};
    const keep = HIGH_SIGNAL_GH_REASONS.has(reason) || repo.startsWith(OWNED_GH_PREFIX);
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
  const db = new Database(dbPath, { readonly: true });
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

const INBOX_EXTS = new Set([".md", ".markdown", ".json"]);

function readFileBounded(path: string, maxBytes = 65_536): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function parseSimpleFrontMatter(text: string): { title?: string; date?: string; url?: string; id?: string; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { body: text };
  const fm: { title?: string; date?: string; url?: string; id?: string } = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (key === "title" || key === "date" || key === "url" || key === "id") fm[key] = val;
  }
  return { ...fm, body: text.slice(match[0].length) };
}

export function collectLocalInbox(inboxDir = join(homedir(), ".overload", "inbox")): { summary: SourceSummary; items: SignalItem[] } {
  if (!existsSync(inboxDir)) {
    return { summary: { source: "local-inbox", ok: true, count: 0 }, items: [] };
  }
  try {
    const entries = readdirSync(inboxDir, { withFileTypes: true })
      .filter(d => !d.name.startsWith(".") && d.isFile())
      .map(d => {
        const dot = d.name.lastIndexOf(".");
        const ext = dot > 0 ? d.name.slice(dot).toLowerCase() : "";
        if (!INBOX_EXTS.has(ext)) return null;
        const fullPath = join(inboxDir, d.name);
        try {
          const st = statSync(fullPath);
          return { name: d.name, ext, fullPath, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { name: string; ext: string; fullPath: string; mtimeMs: number } => Boolean(x))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 20);

    const items: SignalItem[] = [];
    for (const file of entries) {
      const text = readFileBounded(file.fullPath);
      const occurredAt = new Date(file.mtimeMs).toISOString();
      if (file.ext === ".json") {
        try {
          const parsed = JSON.parse(text) as unknown;
          const list = Array.isArray(parsed)
            ? parsed
            : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).items)
              ? ((parsed as Record<string, unknown>).items as unknown[])
              : [parsed];
          list.forEach((raw, idx) => {
            if (!raw || typeof raw !== "object") return;
            const rec = raw as Record<string, unknown>;
            const title = clip(rec.title ?? rec.subject ?? rec.summary ?? "", 90);
            if (!title) return;
            const body = clip(rec.body ?? rec.description ?? rec.text ?? rec.details ?? "", 220);
            const url = typeof rec.url === "string" && /^https?:\/\//i.test(rec.url) ? rec.url : undefined;
            const id = rec.id ? `local-inbox:${String(rec.id)}` : `local-inbox:${file.name}#${idx}`;
            items.push({ id, source: "local-inbox", title, summary: body || file.name, occurredAt: typeof rec.occurredAt === "string" ? rec.occurredAt : occurredAt, url, urgent: rec.urgent === true });
          });
        } catch {
          // skip malformed JSON entry
        }
      } else {
        const fm = parseSimpleFrontMatter(text);
        const heading = fm.body.split("\n").map(l => /^#{1,3}\s+(.+)$/.exec(l.trim())?.[1]).find(Boolean);
        const title = clip(fm.title || heading || file.name, 90);
        items.push({
          id: fm.id ? `local-inbox:${fm.id}` : `local-inbox:${file.name}`,
          source: "local-inbox",
          title,
          summary: clip(fm.body, 220) || file.name,
          occurredAt: fm.date || occurredAt,
          url: fm.url && /^https?:\/\//i.test(fm.url) ? fm.url : undefined,
        });
      }
    }
    return { summary: { source: "local-inbox", ok: true, count: items.length }, items };
  } catch (err) {
    return { summary: { source: "local-inbox", ok: false, count: 0, error: clip(err, 120) }, items: [] };
  }
}

const INVEST_PHASE_LABELS: Record<string, string> = {
  premarket: "盘前研究",
  opening: "开盘研究",
  postclose: "盘后复盘",
};

function defaultInvestDbPath(baseDir: string): string {
  const dotfileDb = join(homedir(), "dotfile", "_local", "share", "invest-tools", "invest.sqlite");
  if (existsSync(dotfileDb)) return dotfileDb;
  return join(baseDir, "invest.sqlite");
}

function readJsonFile(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function collectInvestSignals(options?: {
  baseDir?: string;
  dbPath?: string;
  now?: number;
  windowHours?: number;
}): { summary: SourceSummary; items: SignalItem[] } {
  const baseDir = options?.baseDir ?? join(homedir(), ".local", "share", "invest-tools");
  const dbPath = options?.dbPath ?? defaultInvestDbPath(baseDir);
  const now = options?.now ?? Date.now();
  const windowHours = options?.windowHours ?? 24;
  const items: SignalItem[] = [];

  if (!existsSync(baseDir) && !existsSync(dbPath)) {
    return { summary: { source: "invest", ok: true, count: 0 }, items };
  }

  try {
    const dailyRoot = join(baseDir, "daily-runs");
    if (existsSync(dailyRoot)) {
      const dirs = readdirSync(dailyRoot)
        .filter(name => /^\d{8}T\d{6}-/.test(name))
        .sort()
        .reverse()
        .slice(0, 6);
      const maxAgeMs = Math.max(windowHours, 36) * 3600_000;
      let addedDaily = 0;
      for (const name of dirs) {
        if (addedDaily >= 2) break;
        const dir = join(dailyRoot, name);
        try {
          if (!statSync(dir).isDirectory()) continue;
        } catch {
          continue;
        }
        const result = readJsonFile(join(dir, "result.json"));
        if (!result) continue;
        const tsRaw = String(result.finished_at ?? result.started_at ?? "");
        const tsMs = Date.parse(tsRaw);
        if (Number.isFinite(tsMs) && now - tsMs > maxAgeMs) continue;
        const runId = clip(result.run_id ?? name, 80);
        const phase = clip(result.phase ?? "daily", 24);
        const phaseLabel = INVEST_PHASE_LABELS[phase] ?? phase;
        const status = clip(result.status ?? "unknown", 32);
        const day = clip(result.today_asia_shanghai ?? tsRaw.slice(0, 10), 16);
        const gapCount = Number(result.gap_count ?? 0);
        const manifest = readJsonFile(join(dir, "manifest.json"));
        const planRef = (manifest?.plan_ref as Record<string, unknown> | undefined)?.id;
        const recRef = (manifest?.recommendation_ref as Record<string, unknown> | undefined)?.id;
        const reportPath = clip(result.report_path ?? manifest?.report_path ?? "", 180);
        const isFailure = status !== "completed";
        const isFreshPostclose = phase === "postclose" && (!Number.isFinite(tsMs) || now - tsMs <= 12 * 3600_000);
        const details = [
          `状态=${status}`,
          Number.isFinite(gapCount) && gapCount > 0 ? `缺口=${gapCount}` : "",
          planRef ? `计划=${clip(planRef, 48)}` : "",
          recRef ? `建议=${clip(recRef, 48)}` : "",
          reportPath ? `报告=${reportPath}` : "",
        ].filter(Boolean).join(" | ");
        items.push({
          id: `invest-daily:${runId}`,
          source: "invest",
          title: isFailure ? `投研${phaseLabel}异常 (${day})` : `投研${phaseLabel}完成 (${day})`,
          summary: clip(details, 220),
          occurredAt: tsRaw || undefined,
          urgent: isFailure || isFreshPostclose,
        });
        addedDaily++;
      }
    }

    const weeklyRoot = join(baseDir, "weekly-runs");
    if (existsSync(weeklyRoot)) {
      const latestWeekly = readdirSync(weeklyRoot)
        .filter(name => /^\d{8}T\d{6}-/.test(name))
        .sort()
        .reverse()
        .find(name => {
          try { return statSync(join(weeklyRoot, name)).isDirectory(); } catch { return false; }
        });
      if (latestWeekly) {
        const result = readJsonFile(join(weeklyRoot, latestWeekly, "result.json"));
        if (result) {
          const tsRaw = String(result.finished_at ?? result.started_at ?? "");
          const tsMs = Date.parse(tsRaw);
          if (!Number.isFinite(tsMs) || now - tsMs <= 72 * 3600_000) {
            const runId = clip(result.run_id ?? latestWeekly, 80);
            const status = clip(result.status ?? "unknown", 32);
            const day = clip(result.today_asia_shanghai ?? tsRaw.slice(0, 10), 16);
            const gapCount = Number(result.gap_count ?? 0);
            const snapCount = Number(result.snapshot_count ?? 0);
            const reportPath = clip(result.report_path ?? "", 180);
            const isFailure = status !== "completed";
            items.push({
              id: `invest-weekly:${runId}`,
              source: "invest",
              title: isFailure ? `每周观察池复盘异常 (${day})` : `每周观察池复盘完成 (${day})`,
              summary: clip(`状态=${status} | 快照=${Number.isFinite(snapCount) ? snapCount : 0} | 缺口=${Number.isFinite(gapCount) ? gapCount : 0}${reportPath ? ` | 报告=${reportPath}` : ""}`, 220),
              occurredAt: tsRaw || undefined,
              urgent: isFailure,
            });
          }
        }
      }
    }

    if (existsSync(dbPath)) {
      const db = new Database(dbPath, { readonly: true });
      try {
        const planRows = db.query(
          "SELECT id, created_at, payload FROM documents WHERE kind = 'recommendation_plan' ORDER BY created_at DESC LIMIT 3",
        ).all() as Array<{ id: string; created_at: string; payload: string }>;
        for (const row of planRows) {
          const tsMs = Date.parse(row.created_at);
          if (Number.isFinite(tsMs) && now - tsMs > Math.max(windowHours, 36) * 3600_000) continue;
          let payload: Record<string, unknown> = {};
          try { payload = JSON.parse(row.payload) as Record<string, unknown>; } catch {}
          const status = clip(payload.status ?? "unknown", 24);
          const orders = Array.isArray(payload.orders) ? payload.orders.length : 0;
          const blockers = Array.isArray(payload.blockers) ? payload.blockers.length : 0;
          const asOf = clip(payload.as_of ?? row.created_at.slice(0, 10), 16);
          items.push({
            id: `invest-plan:${row.id}`,
            source: "invest",
            title: `投研调仓草案 [${status}] (${asOf})`,
            summary: clip(`id=${row.id} | status=${status} | 建议指令=${orders} | 阻塞项=${blockers}（仅供研究与人工审阅，无自动下单）`, 220),
            occurredAt: row.created_at,
            urgent: status === "ready" && orders > 0 && (!Number.isFinite(tsMs) || now - tsMs <= 12 * 3600_000),
          });
          break;
        }

        const draftRows = db.query(
          "SELECT id, created_at, payload FROM documents WHERE kind = 'screenshot_draft' ORDER BY created_at DESC LIMIT 10",
        ).all() as Array<{ id: string; created_at: string; payload: string }>;
        if (draftRows.length > 0) {
          const snapRows = db.query(
            "SELECT payload FROM documents WHERE kind = 'account_snapshot' ORDER BY created_at DESC LIMIT 30",
          ).all() as Array<{ payload: string }>;
          const confirmedDraftIds = new Set<string>();
          for (const s of snapRows) {
            try {
              const p = JSON.parse(s.payload) as Record<string, unknown>;
              if (typeof p.draft_id === "string") confirmedDraftIds.add(p.draft_id);
            } catch {}
          }
          const pending = draftRows.find(d => {
            const tsMs = Date.parse(d.created_at);
            return !confirmedDraftIds.has(d.id) && (!Number.isFinite(tsMs) || now - tsMs <= 14 * 86400_000);
          });
          if (pending) {
            let payload: Record<string, unknown> = {};
            try { payload = JSON.parse(pending.payload) as Record<string, unknown>; } catch {}
            const account = clip(payload.account ?? "未命名账户", 40);
            const status = clip(payload.status ?? "needs_review", 24);
            items.push({
              id: `invest-draft:${pending.id}`,
              source: "invest",
              title: `待核对账户截图草稿: ${account}`,
              summary: clip(`draft=${pending.id} | 状态=${status} | 创建=${pending.created_at}（需人工核对后再 screenshot.confirm）`, 220),
              occurredAt: pending.created_at,
              urgent: false,
            });
          }
        }
      } finally {
        db.close();
      }
    }

    const signalsEventsPath = join(baseDir, "signals-events.jsonl");
    if (existsSync(signalsEventsPath)) {
      const maxAgeMs = Math.max(windowHours, 24) * 3600_000;
      const lines = readFileSync(signalsEventsPath, "utf8").split("\n").filter(Boolean).slice(-50).reverse();
      const seenEventIds = new Set<string>();
      for (const line of lines) {
        try {
          const ev = JSON.parse(line) as Record<string, unknown>;
          const evId = clip(ev.event_id ?? "", 64);
          if (!evId || seenEventIds.has(evId)) continue;
          const tsRaw = String(ev.triggered_at ?? "");
          const tsMs = Date.parse(tsRaw);
          if (Number.isFinite(tsMs) && now - tsMs > maxAgeMs) continue;
          seenEventIds.add(evId);
          const dir = clip(ev.direction ?? "WATCH", 12).toUpperCase();
          const daysRem = typeof ev.days_remaining === "number" ? ev.days_remaining : null;
          const isUrgent = dir === "BUY" || dir === "SELL" || (daysRem !== null && daysRem <= 1);
          items.unshift({
            id: `invest-signal:${evId}`,
            source: "invest",
            title: clip(ev.title ?? `投研信号 [${dir}]`, 90),
            summary: clip(`${ev.fact ?? ""}（仅研究提醒，不构成自动下单）`, 220),
            occurredAt: tsRaw || undefined,
            urgent: isUrgent,
          });
          if (seenEventIds.size >= 8) break;
        } catch {}
      }
    }

    return { summary: { source: "invest", ok: true, count: items.length }, items };
  } catch (err) {
    return { summary: { source: "invest", ok: false, count: 0, error: clip(err, 160) }, items: [] };
  }
}

export function ingestSignalsToStore(signals: CollectedSignals, store: ProactiveStore): { inserted: number; sourcesRecorded: number } {
  let inserted = 0;
  let sourcesRecorded = 0;
  for (const s of signals.sources) {
    sourcesRecorded++;
    if (!s.ok) {
      store.recordSourceError(s.source, s.error || "collection failed");
      continue;
    }
    const obs = signals.items
      .filter(it => it.source === s.source)
      .map((it, idx) => ({
        id: it.id.trim() || `${s.source}:${idx}`,
        source: s.source,
        externalId: it.id.trim() || `${s.source}:${idx}`,
        title: it.title.trim() || "(无标题)",
        body: it.summary,
        url: it.url,
        occurredAt: it.occurredAt ?? signals.collectedAt,
        metadata: {
          trust: s.source === "overload" || s.source === "invest" ? "local-ledger" : "untrusted-external",
          urgent: Boolean(it.urgent),
          ...(it.message ? { chatId: it.message.chatId, chatName: it.message.chatName, chatType: it.message.chatType, messageText: it.message.text } : {}),
        },
      }));
    const res = store.ingest({
      source: s.source,
      observations: obs,
      coverage: "complete",
      details: `${s.count} item(s)${s.filteredOut ? ` (${s.filteredOut} filtered)` : ""}`,
    });
    inserted += res.inserted;
  }
  return { inserted, sourcesRecorded };
}

export function filterCollectedMessages(signals: CollectedSignals, store?: ProactiveStore): CollectedSignals {
  if (!store) return signals;
  const filters = new MessageFilterStore(store.database).list();
  let filteredOut = 0;
  const items = signals.items.filter(item => {
    if (item.source !== "messages" || !matchesMessageFilter(item.message ?? { text: item.summary }, filters)) return true;
    filteredOut++;
    return false;
  });
  return { ...signals, items, sources: signals.sources.map(source => source.source === "messages"
    ? { ...source, count: items.filter(item => item.source === "messages").length, filteredOut: (source.filteredOut ?? 0) + filteredOut }
    : source) };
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
  const syncResults: Array<{ summary: SourceSummary; items: SignalItem[] }> = [];

  if (includeOverload) {
    syncResults.push(collectOverloadLedger({ dbPath: options?.ledgerPath, now: now.getTime() }));
  }
  syncResults.push(
    collectInvestSignals({
      baseDir: options?.investBaseDir,
      dbPath: options?.investDbPath,
      now: now.getTime(),
      windowHours,
    }),
  );
  const inboxDir = options?.localInboxDir ?? src?.localInbox;
  syncResults.push(collectLocalInbox(inboxDir));

  const asyncTasks: Array<Promise<{ summary: SourceSummary; items: SignalItem[] }>> = [];
  if (src?.calendar !== false) asyncTasks.push(collectCalendar(now));
  if (src?.messages !== false) asyncTasks.push(collectMessages(now, windowHours, options?.store ? new MessageFilterStore(options.store.database).list() : []));
  if (src?.mail !== false) asyncTasks.push(collectMail(now, windowHours));
  if (src?.tasks !== false) asyncTasks.push(collectTasks());
  if (src?.documents !== false) asyncTasks.push(collectDocuments(now, windowHours));
  if (src?.github !== false) asyncTasks.push(collectGithub());
  const repos = src?.repositories ?? DEFAULT_REPOS;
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

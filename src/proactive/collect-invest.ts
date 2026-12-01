import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { openSqliteDb } from "../shared/sqlite";
import type { SignalItem, SourceSummary } from "./collect";

function clip(s: unknown, max = 220): string {
  const text = String(s ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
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
      const db = openSqliteDb(dbPath, { readonly: true, caller: "collectSignals" });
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

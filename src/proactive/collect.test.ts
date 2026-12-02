import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeLedger } from "../ingest/ingest";
import { collectInvestSignals, collectOverloadLedger } from "./collect";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const now = Date.parse("2026-11-30T14:00:00Z");
const old = Date.parse("2026-07-16T06:40:38Z");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "overload-proactive-"));
  roots.push(root);
  const dbPath = join(root, "ledger.db");
  const db = new Database(dbPath);
  initializeLedger(db);
  return { db, dbPath };
}

function request(db: Database, id: string, stableId: string, at = old, state = "pending") {
  db.query("INSERT INTO requests(request_uid, stable_id, kind, state, created_at, detail) VALUES (?, ?, 'question', ?, ?, ?)")
    .run(id, stableId, state, at, JSON.stringify({ summary: "How do you want me to proceed?" }));
}

function current(db: Database, stableId: string, state: string, at = old) {
  db.query("INSERT INTO current(stable_id, state, origin, last_event_at) VALUES (?, ?, 'unknown', ?)").run(stableId, state, at);
}

function collect(dbPath: string) {
  return collectOverloadLedger({ dbPath, now }).items.filter(item => item.id.startsWith("ov-req:"));
}

describe("proactive ledger request signals", () => {
  test("old inconsistent or missing session evidence is investigation, not an urgent decision", () => {
    const { db, dbPath } = fixture();
    const stableId = "local:cmux:claude-35ae0262-227d-42e2-bae8-5f9b54b11c24";
    request(db, "deacon-request", stableId);
    current(db, stableId, "idle");
    request(db, "missing-session", "local:cmux:missing");
    db.close();
    const items = collect(dbPath);
    expect(items).toHaveLength(2);
    expect(items.every(item => item.urgent === false && item.title.startsWith("待核查历史请求"))).toBeTrue();
    expect(items.find(item => item.id === "ov-req:deacon-request")!.summary).toContain(stableId);
    expect(items.find(item => item.id === "ov-req:deacon-request")!.summary).toContain("2026-07-16");
    expect(items.every(item => item.url === undefined)).toBeTrue();
  });

  test("old awaiting-human requests stay urgent: age alone never clears a real pending decision", () => {
    const { db, dbPath } = fixture();
    request(db, "real-old-ask", "devbox:omp:waiting");
    current(db, "devbox:omp:waiting", "awaiting_human");
    db.close();
    const items = collect(dbPath);
    expect(items).toHaveLength(1);
    expect(items[0]!.urgent).toBeTrue();
    expect(items[0]!.title).toStartWith("待你决策");
  });

  test("recent requests stay urgent even when session telemetry has not arrived", () => {
    const { db, dbPath } = fixture();
    request(db, "recent-ask", "local:cmux:recent", now - 60_000);
    db.close();
    expect(collect(dbPath)[0]!.urgent).toBeTrue();
  });

  test("only pending unresolved requests are collected; collection leaves source state unchanged", () => {
    const { db, dbPath } = fixture();
    request(db, "acked", "local:cmux:acked", old, "acked");
    request(db, "orphaned", "local:cmux:orphaned", old, "orphaned");
    request(db, "pending-but-resolved", "local:cmux:resolved");
    db.query("UPDATE requests SET resolved_at=? WHERE request_uid='pending-but-resolved'").run(now);
    request(db, "pending", "local:cmux:pending");
    expect(collect(dbPath).map(item => item.id)).toEqual(["ov-req:pending"]);
    expect(db.query("SELECT state, resolved_at FROM requests WHERE request_uid='pending'").get()).toEqual({ state: "pending", resolved_at: null });
    db.close();
  });

  test("request identities are not truncated, and active asks outrank newer historical inconsistencies", () => {
    const { db, dbPath } = fixture();
    const stableId = "local:cmux:claude-35ae0262-227d-42e2-bae8-5f9b54b11c24";
    db.query("INSERT INTO sessions(stable_id, host, runtime, cwd) VALUES (?, 'local', 'cmux', '/sandbox/deacon')").run(stableId);
    const prefix = `${stableId}#cmux-claude-35ae0262-227d-42e2-bae8-5f9b54b11c24#`;
    request(db, `${prefix}ask-1`, stableId);
    request(db, `${prefix}ask-2`, stableId);
    current(db, stableId, "awaiting_human");
    for (let i = 0; i < 12; i++) {
      request(db, `history-${i}`, `local:cmux:history-${i}`, old + 86400_000);
      current(db, `local:cmux:history-${i}`, "done", old + 86400_000);
    }
    db.close();
    const items = collect(dbPath);
    expect(items[0]!.urgent).toBeTrue();
    expect(items[1]!.urgent).toBeTrue();
    expect(new Set(items.slice(0, 2).map(item => item.id)).size).toBe(2);
    expect(items[0]!.summary).toContain(stableId);
    expect(items[0]!.url).toContain(encodeURIComponent(stableId));
  });
});

describe("proactive invest-tools read-only signals", () => {
  test("routes only explicit decision/watch points instead of treating completed reports as urgent", () => {
    const root = mkdtempSync(join(tmpdir(), "overload-invest-"));
    roots.push(root);
    const dailyDir = join(root, "daily-runs", "20261130T163000-postclose-abc123");
    const weeklyDir = join(root, "weekly-runs", "20261130T103000-wk123");
    mkdirSync(dailyDir, { recursive: true });
    mkdirSync(weeklyDir, { recursive: true });
    const attentionPath = join(dailyDir, "attention.json");
    writeFileSync(attentionPath, JSON.stringify({
      attention_level: "watch",
      summary: "一项变化值得关注，但今天无需决策。",
      decision_points: [],
      watch_points: [{
        id: "material-change",
        title: "关键假设出现新变化",
        change: "新增证据改变了上一阶段的判断强度。",
        why_it_matters: "可能影响后续研究方向。",
        trigger: "补齐估值与账户事实后升级为决策。",
        agent_next_step: "继续核实原始来源并更新评估。",
      }],
      agent_followups: [],
    }));
    writeFileSync(join(dailyDir, "result.json"), JSON.stringify({
      run_id: "20261130T163000-postclose-abc123",
      phase: "postclose",
      today_asia_shanghai: "2026-11-30",
      status: "completed",
      finished_at: "2026-11-30T13:30:00Z",
      gap_count: 1,
      report_path: join(dailyDir, "report.md"),
      attention_path: attentionPath,
    }));
    writeFileSync(join(weeklyDir, "result.json"), JSON.stringify({
      run_id: "20261130T103000-wk123",
      today_asia_shanghai: "2026-11-30",
      status: "completed",
      finished_at: "2026-11-30T02:30:00Z",
      snapshot_count: 19,
      gap_count: 0,
      report_path: join(weeklyDir, "report.md"),
    }));
    const investDb = join(root, "invest.sqlite");
    const db = new Database(investDb);
    db.exec(`
      CREATE TABLE documents (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        payload TEXT NOT NULL
      );
    `);
    db.query("INSERT INTO documents VALUES (?, ?, ?, ?, ?)").run(
      "recommendation_plan_001",
      "recommendation_plan",
      "2026-11-30T13:20:00Z",
      "hash1",
      JSON.stringify({ status: "blocked", mode: "scenario_only", feedback_allowed: false, as_of: "2026-11-30", orders: [], blockers: ["missing_policy"] }),
    );
    db.query("INSERT INTO documents VALUES (?, ?, ?, ?, ?)").run(
      "screenshot_draft_001",
      "screenshot_draft",
      "2026-11-29T08:00:00Z",
      "hash2",
      JSON.stringify({ account: "国盛证券", status: "needs_review" }),
    );
    db.close();

    const res = collectInvestSignals({ baseDir: root, dbPath: investDb, now, windowHours: 24 });
    expect(res.summary.ok).toBeTrue();
    expect(res.items.map(i => i.id)).toEqual([
      "invest-daily:20261130T163000-postclose-abc123:watch:material-change",
      "invest-draft:screenshot_draft_001",
    ]);
    expect(res.items[0]!.urgent).toBeFalse();
    expect(res.items[0]!.title).toContain("投研关注");
    expect(res.items[1]!.title).toContain("国盛证券");

    writeFileSync(attentionPath, JSON.stringify({
      attention_level: "decision",
      summary: "有一项选择需要人工决定。",
      decision_points: [{
        id: "choose-path",
        title: "选择后续路径",
        decision: "是否先核对账户再生成数字计划。",
        why_now: "当前账户事实不足，数字计划继续被阻断。",
        recommendation: "先保持只读，方便时再核对账户。",
        deadline: null,
      }],
      watch_points: [],
      agent_followups: [],
    }));
    const decision = collectInvestSignals({ baseDir: root, dbPath: investDb, now, windowHours: 24 });
    expect(decision.items[0]!.id).toBe("invest-daily:20261130T163000-postclose-abc123:decision:choose-path");
    expect(decision.items[0]!.urgent).toBeTrue();

    writeFileSync(attentionPath, JSON.stringify({
      attention_level: "none",
      summary: "今天无需你操作。",
      decision_points: [],
      watch_points: [],
      agent_followups: [{ id: "agent-task", title: "继续补证" }],
    }));
    const noAttention = collectInvestSignals({ baseDir: root, dbPath: investDb, now, windowHours: 24 });
    expect(noAttention.items.map(i => i.id)).toEqual(["invest-draft:screenshot_draft_001"]);

    writeFileSync(join(root, "signals-events.jsonl"), JSON.stringify({
      event_id: "sig_risk001",
      rule_id: "cap-1",
      direction: "SELL",
      symbol: "HK.00700",
      title: "[风控超仓] 腾讯控股(HK.00700) 仓位 25.00% > 上限 20.0%",
      fact: "快照市值超限，需人工复核",
      triggered_at: "2026-11-30T13:50:00Z",
    }) + "\n");
    const withSig = collectInvestSignals({ baseDir: root, dbPath: investDb, now, windowHours: 24 });
    expect(withSig.items[0]!.id).toBe("invest-signal:sig_risk001");
    expect(withSig.items[0]!.urgent).toBeTrue();
  });
});

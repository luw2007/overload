import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cancelConditionWait, createConditionWait, createWork, expireConditionWait, getConditionWait,
  observeConditionWait, openControl, recordWaitRedecision, upsertAttention,
} from "../control/store";
import type { Contract, GithubPrMergedCondition, PrBaseline, WaitBaselineSnapshot, WaitSourceAdapter, WaitSourceAdapters } from "../control/types";
import { startWebServer } from "./server";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = readFileSync(join(__dirname, "../ingest/schema.sql"), "utf8");
const DAY = 86_400_000;
const contract: Contract = {
  objective: "ship", acceptance: [{ id: "ci", kind: "check", description: "ci green" }], non_goals: [],
  scope: { cwd: "." }, budget: {}, stop_conditions: [], decision_owner: "owner",
};
const roots: string[] = [];
const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = [];
afterEach(() => {
  delete process.env.OVERLOAD_ACTOR;
  for (const server of servers.splice(0)) server.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Fixture = { root: string; ledgerPath: string; controlPath: string; workId: string; items: string[] };

function fixture(itemIds: string[]): Fixture {
  const root = mkdtempSync(join(tmpdir(), "overload-web-waits-ui-")); roots.push(root);
  writeFileSync(join(root, "host"), "local\n");
  const ledgerPath = join(root, "ledger.db");
  const ledger = new Database(ledgerPath); ledger.exec(SCHEMA_SQL); ledger.close();
  const controlPath = join(root, "control.db");
  const control = openControl(controlPath);
  const work = createWork(control, { title: "Release train", source: "test", contract });
  for (const itemId of itemIds) {
    upsertAttention(control, { item_id: itemId, work_id: work.work_id, state: "open", effect_state: "not_started", urgency: "inbox",
      conclusion: `Decide ${itemId}`, trigger: "pr", impact: "release blocked", recommendation: null, options: ["continue", "stop"], owner: "owner", expires_at: null,
      source_link: null, approval_id: null, consumer_owner: null, contract_revision: work.revision, decision_mode: "human_only", evidence: {} });
  }
  control.close();
  return { root, ledgerPath, controlPath, workId: work.work_id, items: itemIds };
}

const pr = (number: number): GithubPrMergedCondition => ({ kind: "github_pr_merged", source: { provider: "github", host: "github.com", owner: "acme", repo: "app", number } });
function openSnapshot(condition: GithubPrMergedCondition, at: number): WaitBaselineSnapshot<PrBaseline> {
  return { baseline: { ...condition.source, state: "OPEN", merged_at: null, updated_at: "2026-09-27T00:00:00Z", observed_at: at }, baseline_generation: at, fingerprint: `pr:${condition.source.number}:open`, established_at: at };
}

function adapters(calls: { baseline: number }, fail?: Error): WaitSourceAdapters {
  const github: WaitSourceAdapter<GithubPrMergedCondition, PrBaseline> = {
    kind: "github_pr_merged",
    async establishBaseline(condition) { calls.baseline++; if (fail) throw fail; return openSnapshot(condition, Date.now() - 5); },
    async observe() { throw new Error("the Web never observes"); },
  };
  const unused = (kind: string) => ({ kind, async establishBaseline() { throw new Error(`unexpected ${kind}`); }, async observe() { throw new Error("unexpected"); } });
  return { github_pr_merged: github, check_new_result: unused("check_new_result"), work_completed: unused("work_completed") } as unknown as WaitSourceAdapters;
}

function boot(f: Fixture, options: { actor?: string; waitAdapters?: WaitSourceAdapters; conditionWaits?: boolean } = {}): string {
  const server = startWebServer({ ledgerPath: f.ledgerPath, controlPath: f.controlPath, orchestratorPath: join(f.root, "orch.db"), spoolRoot: f.root,
    publishIntervalMs: 60_000, port: 0, actor: options.actor, waitAdapters: options.waitAdapters ?? adapters({ baseline: 0 }),
    conditionWaits: "conditionWaits" in options ? options.conditionWaits : true });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

/** Seeds one wait per state directly through the control store (the observer's own API). */
function seedStates(f: Fixture) {
  const control = openControl(f.controlPath);
  try {
    const t0 = Date.now() - 60_000;
    const make = (itemId: string, number: number, deadline = t0 + DAY) => createConditionWait(control, { work_id: f.workId, item_id: itemId, condition: pr(number), deadline_at: deadline },
      { actor: "owner", baseline: openSnapshot(pr(number), t0), now: t0 + 100 });
    const watching = make("item-watch", 1);
    const ready = make("item-ready", 2);
    const merged = observeConditionWait(control, ready.wait_id, 1, { kind: "ready", observed: { ...pr(2).source, state: "MERGED", merged_at: "2026-09-27T01:00:00Z", updated_at: "2026-09-27T01:00:00Z" },
      fingerprint: "pr:2:merged", source_generation: t0 + 500, observed_at: t0 + 500 }, { next_check_at: null }, t0 + 600).wait;
    recordWaitRedecision(control, ready.wait_id, merged.version, { attention_revision: 1, reason: "condition met", now: t0 + 700 });
    const denied = make("item-unavailable", 3);
    const failed = observeConditionWait(control, denied.wait_id, 1, { kind: "error", error_kind: "permission_denied", detail: "gh: HTTP 403 resource not accessible", observed_at: t0 + 500 }, { next_check_at: null }, t0 + 600).wait;
    recordWaitRedecision(control, denied.wait_id, failed.version, { attention_revision: 1, reason: "source unavailable", now: t0 + 700 });
    const late = make("item-expired", 4, t0 + 1_000);
    const expired = expireConditionWait(control, late.wait_id, 1, "deadline", t0 + 1_001);
    recordWaitRedecision(control, late.wait_id, expired.version, { attention_revision: 1, reason: "deadline passed", now: t0 + 1_002 });
    const history = make("item-cancelled", 5);
    cancelConditionWait(control, history.wait_id, 1, { actor: "owner", reason: "merged elsewhere", now: t0 + 200 });
    return { watching: watching.wait_id };
  } finally { control.close(); }
}

/**
 * Real Chromium over the real server. The script pauses on "PAUSE" so the test can advance the wait through the
 * observer's store API (a concurrent runner round) before the stale Cancel is confirmed.
 */
async function browser(base: string, watchingId: string, shots: string, onPause: () => void): Promise<Record<string, any>> {
  const script = String.raw`
import json, sys
from playwright.sync_api import sync_playwright
base, watching, shots = sys.argv[1], sys.argv[2], sys.argv[3]
out = {}
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 1800})
    page_errors = []
    page.on("pageerror", lambda error: page_errors.append(str(error)))
    page.set_default_timeout(10000)
    page.goto(base + "/decide")
    page.locator('.row[data-item-id="item-ready"]').wait_for()
    # Decision packages load per row after the owed list renders; actions exist only once each row's package is in.
    page.wait_for_function("() => ![...document.querySelectorAll('.row[data-item-id] .row-note')].some(n => n.textContent.startsWith('Loading decision context'))")
    main = page.locator("main")
    out["owed_items"] = sorted(page.locator('.row[data-item-id]').evaluate_all("els => els.map(e => e.dataset.itemId)"))
    out["top_line"] = page.locator(".summary").inner_text()
    out["ready_note"] = page.locator('.row[data-item-id="item-ready"] .wait-note').inner_text()
    out["toggle"] = page.locator('[data-action="toggle-waits"]').inner_text()
    out["collapsed_rows"] = page.locator(".row.wait").count()
    out["create_buttons"] = page.locator('[data-action="wait-create"]').count()
    out["create_disabled_notes"] = page.locator(".wait-create-disabled").count()
    page.locator('[data-action="toggle-waits"]').click()
    try:
        page.locator('.row.wait[data-wait-state="watching"]').wait_for()
    except Exception:
        sys.stderr.write(json.dumps({"page_errors": page_errors, "main": main.inner_html()[:4000]}))
        raise
    rows = {}
    for state in ["watching", "ready", "unavailable", "expired", "cancelled"]:
        row = page.locator('.row.wait[data-wait-state="%s"]' % state)
        rows[state] = {"text": row.inner_text(), "buttons": row.locator("button").evaluate_all("els => els.map(e => e.textContent)")}
    out["rows"] = rows
    out["resume_buttons"] = main.locator("button", has_text="Resume").count()
    out["paused_rows"] = page.locator('.row.wait[data-observation="paused"]').count()
    page.screenshot(path=shots + "/decide-waits.png", full_page=True)
    page.locator('.row.wait[data-wait-state="ready"] [data-action="wait-review"]').click()
    out["revealed_in_view"] = page.locator('.row[data-item-id="item-ready"]').evaluate("el => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }")
    page.goto(base + "/works")
    page.locator("details.work summary").click()
    out["work_rows"] = page.locator("details.work .row.wait").count()
    out["work_heading"] = page.locator("details.work h3").inner_text()
    page.screenshot(path=shots + "/work-detail-waits.png", full_page=True)
    page.goto(base + "/decide")
    page.locator('[data-action="toggle-waits"]').click()
    row = page.locator('.row.wait[data-wait-id="%s"]' % watching)
    row.locator('[data-action="wait-cancel"]').click()
    page.fill("#wait-cancel-reason", "no longer needed")
    print("PAUSE", flush=True)
    sys.stdin.readline()
    page.locator('[data-action="wait-cancel-save"]').click()
    page.locator("#error").wait_for(state="visible")
    page.wait_for_function("id => document.querySelector('.row.wait[data-wait-id=\"' + id + '\"]')?.dataset.version === '2'", arg=watching)
    out["stale_error"] = page.locator("#error").inner_text()
    out["stale_row_version"] = row.get_attribute("data-version")
    out["stale_row_state"] = row.get_attribute("data-wait-state")
    page.screenshot(path=shots + "/stale-cancel.png", full_page=True)
    page.reload()
    page.locator('[data-action="toggle-waits"]').click()
    out["after_reload_version"] = page.locator('.row.wait[data-wait-id="%s"]' % watching).get_attribute("data-version")
    browser.close()
print(json.dumps(out), flush=True)
`;
  const proc = Bun.spawn(["python3", "-c", script, base, watchingId, shots], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of proc.stdout) {
    text += decoder.decode(chunk);
    if (text.includes("PAUSE\n") && !text.includes("RESUMED")) { onPause(); proc.stdin.write("go\n"); proc.stdin.flush(); text += "RESUMED\n"; }
  }
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`browser probe failed (${code}): ${stderr}`);
  return JSON.parse(text.split("\n").filter((line) => line.startsWith("{")).pop()!);
}

describe("condition waits in the browser", () => {
  test("watching is quiet, ready/unavailable/expired return with named exits, no Resume, stale cancel shows the current row", async () => {
    const f = fixture(["item-watch", "item-ready", "item-unavailable", "item-expired", "item-cancelled"]);
    const { watching } = seedStates(f);
    const base = boot(f, { actor: "owner" });
    const shots = process.env.OVERLOAD_WAIT_SCREENSHOTS ?? join(f.root, "shots");
    mkdirSync(shots, { recursive: true });
    const dom = await browser(base, watching, shots, () => {
      const control = openControl(f.controlPath);
      try {
        const current = getConditionWait(control, watching)!;
        const now = Date.now();
        observeConditionWait(control, watching, current.version, { kind: "same", observed: current.observed!, fingerprint: current.observed_fingerprint!, source_generation: current.source_generation, observed_at: now }, { next_check_at: now + 300_000 }, now);
      } finally { control.close(); }
    });

    // Quiet watching: the waiting item is not owed and not counted; other items stay owed.
    expect(dom.owed_items).toEqual(["item-cancelled", "item-expired", "item-ready", "item-unavailable"]);
    expect(dom.top_line).toMatch(/^4 decisions owed/);
    expect(dom.toggle).toContain("1 watching");
    expect(dom.collapsed_rows).toBe(0);
    expect(dom.ready_note).toContain("Condition met");

    const { rows } = dom;
    expect(rows.watching.text).toContain("GitHub PR acme/app#1 is merged");
    expect(rows.watching.text).toContain("Watching quietly");
    expect(rows.watching.text).toMatch(/Next check\s+\S/);
    expect(rows.watching.text).toContain("Return the original decision to you to re-decide");
    expect(rows.watching.buttons).toEqual(["Cancel wait"]);
    expect(rows.ready.text).toContain("Condition met");
    expect(rows.ready.text).toContain("original decision returned to you");
    expect(rows.ready.text).toContain("— not watching");
    expect(rows.ready.buttons).toEqual(["Re-decide now"]);
    expect(rows.unavailable.text).toContain("permission_denied: gh: HTTP 403 resource not accessible");
    expect(rows.unavailable.buttons).toEqual(["Decide without this wait"]);
    expect(rows.expired.text).toContain("Deadline passed; the condition was not confirmed");
    expect(rows.expired.buttons).toEqual(["Decide without this wait"]);
    expect(rows.cancelled.text).toContain("merged elsewhere");
    expect(rows.cancelled.buttons).toEqual([]);
    for (const row of Object.values(rows) as Array<{ text: string }>) expect(row.text).toMatch(/Recovery\s+(Unknown|Not supported)/);
    expect(dom.resume_buttons).toBe(0);
    expect(dom.revealed_in_view).toBe(true);
    expect(dom.work_rows).toBe(5);
    expect(dom.work_heading).toContain("1 watching · 5 total");
    // Enabled server: create is offered, nothing is marked paused, the watching row promises a next check.
    expect(dom.create_buttons).toBe(4);
    expect(dom.create_disabled_notes).toBe(0);
    expect(dom.paused_rows).toBe(0);
    expect(rows.watching.text).not.toContain("paused");

    // Stale cancellation: the observer advanced the wait to v2 while the dialog held v1.
    expect(dom.stale_error).toContain("Nothing was cancelled");
    expect(dom.stale_row_version).toBe("2");
    expect(dom.stale_row_state).toBe("watching");
    expect(dom.after_reload_version).toBe("2");
    const control = openControl(f.controlPath);
    try { expect(getConditionWait(control, watching)).toMatchObject({ state: "watching", version: 2 }); } finally { control.close(); }
  }, 60_000);

  test("§14.3: with condition waits disabled, watching rows show observation paused, no next-check promise, no create, and cancel still works", async () => {
    const f = fixture(["item-watch", "item-ready", "item-unavailable", "item-expired", "item-cancelled"]);
    const { watching } = seedStates(f);
    const base = boot(f, { actor: "owner", conditionWaits: false });
    const shots = process.env.OVERLOAD_WAIT_SCREENSHOTS ?? join(f.root, "shots");
    mkdirSync(shots, { recursive: true });
    const script = String.raw`
import json, sys
from playwright.sync_api import sync_playwright
base, watching, shots = sys.argv[1], sys.argv[2], sys.argv[3]
out = {}
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 1800})
    page_errors = []
    page.on("pageerror", lambda error: page_errors.append(str(error)))
    page.set_default_timeout(10000)
    page.goto(base + "/decide")
    page.locator('.row[data-item-id="item-ready"]').wait_for()
    page.wait_for_function("() => ![...document.querySelectorAll('.row[data-item-id] .row-note')].some(n => n.textContent.startsWith('Loading decision context'))")
    out["toggle"] = page.locator('[data-action="toggle-waits"]').inner_text()
    out["create_buttons"] = page.locator('[data-action="wait-create"]').count()
    out["create_disabled_notes"] = page.locator(".wait-create-disabled").evaluate_all("els => els.map(e => e.textContent)")
    page.locator('[data-action="toggle-waits"]').click()
    row = page.locator('.row.wait[data-wait-id="%s"]' % watching)
    row.wait_for()
    out["watching"] = {"text": row.inner_text(), "observation": row.get_attribute("data-observation"), "state": row.get_attribute("data-wait-state"),
        "badge": row.locator(".badge").inner_text(), "next_check": row.locator("dt:text-is('Next check') + dd").inner_text(),
        "buttons": row.locator("button").evaluate_all("els => els.map(e => e.textContent)")}
    ready = page.locator('.row.wait[data-wait-state="ready"]')
    out["ready"] = {"text": ready.inner_text(), "observation": ready.get_attribute("data-observation")}
    out["paused_rows"] = page.locator('.row.wait[data-observation="paused"]').count()
    page.screenshot(path=shots + "/decide-waits-paused.png", full_page=True)
    page.goto(base + "/works")
    page.locator("details.work summary").click()
    out["work_paused_rows"] = page.locator('details.work .row.wait[data-observation="paused"]').count()
    page.screenshot(path=shots + "/work-detail-waits-paused.png", full_page=True)
    page.goto(base + "/decide")
    page.locator('[data-action="toggle-waits"]').click()
    page.locator('.row.wait[data-wait-id="%s"] [data-action="wait-cancel"]' % watching).click()
    page.fill("#wait-cancel-reason", "rollout paused")
    page.locator('[data-action="wait-cancel-save"]').click()
    page.wait_for_function("id => document.querySelector('.row.wait[data-wait-id=\"' + id + '\"]')?.dataset.waitState === 'cancelled'", arg=watching)
    after = page.locator('.row.wait[data-wait-id="%s"]' % watching)
    out["after_cancel"] = {"observation": after.get_attribute("data-observation"), "text": after.inner_text()}
    out["page_errors"] = page_errors
    browser.close()
print(json.dumps(out), flush=True)
`;
    const proc = Bun.spawn(["python3", "-c", script, base, watching, shots], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`browser probe failed (${code}): ${stderr}`);
    const dom = JSON.parse(stdout.trim().split("\n").pop()!);

    expect(dom.page_errors).toEqual([]);
    expect(dom.toggle).toContain("1 watching (observation paused)");
    // Create is never offered; each open item says why instead.
    expect(dom.create_buttons).toBe(0);
    expect(dom.create_disabled_notes).toEqual(Array(4).fill("Condition waits are disabled on this server"));
    expect(dom.watching).toMatchObject({ observation: "paused", state: "watching", badge: "Observation paused", buttons: ["Cancel wait"] });
    expect(dom.watching.text).toContain("Observation paused · condition waits are disabled on this server");
    expect(dom.watching.text).not.toContain("Watching quietly");
    // No next-check promise: the dd carries no timestamp, only the paused explanation.
    expect(dom.watching.next_check).toBe("— paused, no check scheduled while condition waits are disabled");
    expect(dom.watching.text).toMatch(/Last confirmed\s+PR open/);
    // Terminal rows are unaffected by the gate.
    expect(dom.ready.observation).toBeNull();
    expect(dom.ready.text).toContain("Condition met");
    expect(dom.paused_rows).toBe(1);
    expect(dom.work_paused_rows).toBe(1);
    expect(dom.after_cancel.observation).toBeNull();
    expect(dom.after_cancel.text).toContain("rollout paused");
    const control = openControl(f.controlPath);
    try { expect(getConditionWait(control, watching)).toMatchObject({ state: "cancelled", state_reason: "rollout paused" }); } finally { control.close(); }
  }, 60_000);
});

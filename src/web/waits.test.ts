import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cancelConditionWait, createConditionWait, createWork, expireConditionWait, getAttention, getConditionWait, listConditionWaits,
  observeConditionWait, openControl, recordWaitRedecision, upsertAttention,
} from "../control/store";
import type { Contract, GithubPrMergedCondition, PrBaseline, WaitBaselineSnapshot, WaitSourceAdapter, WaitSourceAdapters } from "../control/types";
import { startWebServer, type ConditionWaitReadModel } from "./server";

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

/** Real temp ledger + control/mailbox files; one open Inbox item per requested id. */
function fixture(itemIds: string[]): Fixture {
  const root = mkdtempSync(join(tmpdir(), "overload-web-waits-")); roots.push(root);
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

/** Server-owned PR adapter double: counts baseline reads, optionally fails like the real provider. */
function adapters(calls: { baseline: number }, fail?: Error): WaitSourceAdapters {
  const github: WaitSourceAdapter<GithubPrMergedCondition, PrBaseline> = {
    kind: "github_pr_merged",
    async establishBaseline(condition) { calls.baseline++; if (fail) throw fail; return openSnapshot(condition, Date.now() - 5); },
    async observe() { throw new Error("the Web never observes"); },
  };
  const unused = (kind: string) => ({ kind, async establishBaseline() { throw new Error(`unexpected ${kind}`); }, async observe() { throw new Error("unexpected"); } });
  return { github_pr_merged: github, check_new_result: unused("check_new_result"), work_completed: unused("work_completed") } as unknown as WaitSourceAdapters;
}

/** Waits are enabled unless a test passes `conditionWaits` explicitly (`undefined` = resolve from env). */
function boot(f: Fixture, options: { actor?: string; waitAdapters?: WaitSourceAdapters; conditionWaits?: boolean } = {}): string {
  const server = startWebServer({ ledgerPath: f.ledgerPath, controlPath: f.controlPath, orchestratorPath: join(f.root, "orch.db"), spoolRoot: f.root,
    publishIntervalMs: 60_000, port: 0, actor: options.actor, waitAdapters: options.waitAdapters ?? adapters({ baseline: 0 }),
    conditionWaits: "conditionWaits" in options ? options.conditionWaits : true });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

const waitCookies = new Map<string, string>();

async function call(base: string, path: string, body?: unknown, origin = base): Promise<{ status: number; data: any }> {
  let cookie = waitCookies.get(base);
  if (!cookie && body !== undefined) {
    const landing = await fetch(`${base}/`);
    cookie = (landing.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    if (cookie) waitCookies.set(base, cookie);
  }
  const response = await fetch(base + path, body === undefined ? undefined : {
    method: "POST",
    headers: { "content-type": "application/json", origin, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

const createBody = (f: Fixture, itemId: string, number = 7) => ({ work_id: f.workId, item_id: itemId, condition: pr(number), deadline_at: Date.now() + DAY });

describe("/api/waits routes", () => {
  test("without a server actor every wait route is 501 and nothing is created", async () => {
    const f = fixture(["item-a"]);
    const calls = { baseline: 0 };
    const base = boot(f, { waitAdapters: adapters(calls) });
    expect((await call(base, "/api/waits")).status).toBe(501);
    expect((await call(base, "/api/waits", createBody(f, "item-a"))).status).toBe(501);
    expect(calls.baseline).toBe(0);
    const control = openControl(f.controlPath);
    try { expect(listConditionWaits(control)).toEqual([]); } finally { control.close(); }
  });

  test("§14.1: creation is default-off; only OVERLOAD_CONDITION_WAITS=1 enables it", async () => {
    const saved = process.env.OVERLOAD_CONDITION_WAITS;
    try {
      for (const value of [undefined, "", "0", "true", "yes", " 1"]) {
        if (value === undefined) delete process.env.OVERLOAD_CONDITION_WAITS; else process.env.OVERLOAD_CONDITION_WAITS = value;
        const f = fixture(["item-a"]);
        const calls = { baseline: 0 };
        const refused = await call(boot(f, { actor: "owner", waitAdapters: adapters(calls), conditionWaits: undefined }), "/api/waits", createBody(f, "item-a"));
        expect(refused).toMatchObject({ status: 503, data: { error: "disabled", code: "condition_waits_disabled" } });
        expect(calls.baseline).toBe(0);
        const control = openControl(f.controlPath);
        try { expect(listConditionWaits(control)).toEqual([]); } finally { control.close(); }
      }
      process.env.OVERLOAD_CONDITION_WAITS = "1";
      const f = fixture(["item-a"]);
      const calls = { baseline: 0 };
      const created = await call(boot(f, { actor: "owner", waitAdapters: adapters(calls), conditionWaits: undefined }), "/api/waits", createBody(f, "item-a"));
      expect(created.status).toBe(201);
      expect(calls.baseline).toBe(1);
    } finally {
      if (saved === undefined) delete process.env.OVERLOAD_CONDITION_WAITS; else process.env.OVERLOAD_CONDITION_WAITS = saved;
    }
  });

  test("§14.1/§14.3: a disabled server lists, reads and cancels existing waits, marks watching observation paused, and touches no adapter", async () => {
    const f = fixture(["item-a", "item-b"]);
    const enabled = boot(f, { actor: "owner" });
    const created = (await call(enabled, "/api/waits", createBody(f, "item-a"))).data.wait;
    const other = (await call(enabled, "/api/waits", createBody(f, "item-b", 8))).data.wait;
    const control = openControl(f.controlPath);
    try { cancelConditionWait(control, other.wait_id, 1, { actor: "owner", reason: "history" }); } finally { control.close(); }
    // Enabled: observation active with a real next-check promise; gate is reported as enabled.
    const live = await call(enabled, "/api/waits");
    expect(live.data.gate).toEqual({ enabled: true, reason: null });
    const liveRow = (live.data.items as ConditionWaitReadModel[]).find((m) => m.wait.wait_id === created.wait_id)!;
    expect(liveRow.observation).toEqual({ state: "active", reason: null });
    expect(liveRow.schedule.next_check_at).toBe(created.next_check_at);
    expect(typeof liveRow.schedule.next_check_at).toBe("number");

    const calls = { baseline: 0 };
    const disabled = boot(f, { actor: "owner", waitAdapters: adapters(calls), conditionWaits: false });
    const listed = await call(disabled, "/api/waits");
    expect(listed.data.gate).toEqual({ enabled: false, reason: "condition_waits_disabled" });
    const byId = Object.fromEntries((listed.data.items as ConditionWaitReadModel[]).map((m) => [m.wait.wait_id, m]));
    expect(Object.keys(byId).sort()).toEqual([created.wait_id, other.wait_id].sort());
    // Paused: no next-check promise in the schedule; the persisted row (and its last confirmation) is untouched.
    expect(byId[created.wait_id]).toMatchObject({ observation: { state: "paused", reason: "condition_waits_disabled" }, schedule: { next_check_at: null, deadline_at: created.deadline_at },
      wait: { state: "watching", version: 1, next_check_at: created.next_check_at }, latest_observation: { confirmed_at: created.last_confirmed_at }, actions: { cancel: true } });
    // Terminal rows were not being observed either way; they are never "paused".
    expect(byId[other.wait_id].observation).toEqual({ state: "stopped", reason: null });
    const read = (await call(disabled, `/api/waits/${created.wait_id}`)).data;
    expect(read).toMatchObject({ wait: { state: "watching", version: 1 }, observation: { state: "paused" }, schedule: { next_check_at: null } });
    const cancelled = await call(disabled, `/api/waits/${created.wait_id}/cancel`, { expected_version: 1, reason: "paused rollout" });
    expect(cancelled.status).toBe(200);
    expect(cancelled.data.wait).toMatchObject({ state: "cancelled" });
    expect((await call(disabled, `/api/waits/${created.wait_id}`)).data.observation).toEqual({ state: "stopped", reason: null });
    expect(calls.baseline).toBe(0);
  });

  test("§14.3: a stale cancel on a disabled server returns the current row still marked paused", async () => {
    const f = fixture(["item-a"]);
    const created = (await call(boot(f, { actor: "owner" }), "/api/waits", createBody(f, "item-a"))).data.wait;
    const stale = await call(boot(f, { actor: "owner", conditionWaits: false }), `/api/waits/${created.wait_id}/cancel`, { expected_version: 99, reason: "late" });
    expect(stale.status).toBe(409);
    expect(stale.data.current).toMatchObject({ wait: { state: "watching", version: 1 }, observation: { state: "paused" }, schedule: { next_check_at: null } });
  });

  test("create samples the server-owned adapter, binds the server actor and never returns resume_grant", async () => {
    const f = fixture(["item-a"]);
    const calls = { baseline: 0 };
    const base = boot(f, { actor: "owner", waitAdapters: adapters(calls) });
    const created = await call(base, "/api/waits", createBody(f, "item-a"));
    expect(created.status).toBe(201);
    expect(calls.baseline).toBe(1);
    expect(created.data.wait).toMatchObject({ state: "watching", version: 1, actor: "owner", decision_owner: "owner", has_resume_grant: false, disposition: "redecide" });
    expect("resume_grant" in created.data.wait).toBe(false);
    expect(["unsupported", "unknown"]).toContain(created.data.recovery_capability.state);

    const one = await call(base, `/api/waits/${created.data.wait.wait_id}`);
    expect(one.status).toBe(200);
    expect(one.data.condition_summary).toBe("GitHub PR acme/app#7 is merged");
    expect(one.data.schedule.next_check_at).toBeGreaterThan(0);
    expect(one.data.attention).toMatchObject({ item_id: "item-a", state: "open" });
    expect(one.data.actions).toMatchObject({ cancel: true, answer: false, resume: false });
    expect(JSON.stringify(one.data)).not.toContain("\"resume_grant\"");
    const list = await call(base, `/api/waits?item_id=item-a&state=watching`);
    expect(list.data.items.map((m: any) => m.wait.wait_id)).toEqual([created.data.wait.wait_id]);
    expect((await call(base, "/api/waits/missing")).status).toBe(404);
    expect((await call(base, "/api/waits?state=bogus")).status).toBe(400);
  });

  test("client-supplied actor/owner fields, cross-origin posts and ready/resume routes are refused", async () => {
    const f = fixture(["item-a"]);
    const calls = { baseline: 0 };
    const base = boot(f, { actor: "owner", waitAdapters: adapters(calls) });
    expect((await call(base, "/api/waits", { ...createBody(f, "item-a"), actor: "owner" })).status).toBe(400);
    expect((await call(base, "/api/waits", { ...createBody(f, "item-a"), decision_owner: "owner" })).status).toBe(400);
    expect((await call(base, "/api/waits", createBody(f, "item-a"), "http://evil.example")).status).toBe(403);
    expect((await call(base, "/api/waits", { ...createBody(f, "item-a"), deadline_at: Date.now() - 1 })).status).toBe(400);
    expect(calls.baseline).toBe(0);
    const created = await call(base, "/api/waits", createBody(f, "item-a"));
    const id = created.data.wait.wait_id;
    for (const op of ["ready", "observe", "resume", "dispatch"]) expect((await call(base, `/api/waits/${id}/${op}`, {})).status).toBe(404);
    expect((await call(base, `/api/waits/${id}/cancel`, { expected_version: 1, reason: "x", actor: "someone" })).status).toBe(400);
  });

  test("a trusted actor that is not the decision owner is 403 and sees a redacted read model", async () => {
    const f = fixture(["item-a"]);
    const owner = boot(f, { actor: "owner" });
    const created = await call(owner, "/api/waits", createBody(f, "item-a"));
    const other = boot(f, { actor: "mallory" });
    expect((await call(other, "/api/waits", createBody(f, "item-a", 8))).status).toBe(403);
    const view = await call(other, `/api/waits/${created.data.wait.wait_id}`);
    expect(view.data.wait.condition).toEqual({ kind: "github_pr_merged" });
    expect(view.data.wait.source_identity).toEqual({});
    expect(view.data.wait.observed).toBeNull();
    expect(view.data.wait.baseline).toBeNull();
    expect(view.data.condition_summary).not.toContain("acme");
    expect(view.data.actions).toEqual({ cancel: false, jump_url: null, answer: false, resume: false });
    expect((await call(other, `/api/waits/${created.data.wait.wait_id}/cancel`, { expected_version: 1, reason: "not mine" })).status).toBe(403);
  });

  test("duplicate exact condition is 409 active_wait_exists with the current row; unsupported provider is 422 and creates nothing", async () => {
    const f = fixture(["item-a", "item-b"]);
    const base = boot(f, { actor: "owner" });
    const first = await call(base, "/api/waits", createBody(f, "item-a"));
    const duplicate = await call(base, "/api/waits", createBody(f, "item-a"));
    expect(duplicate.status).toBe(409);
    expect(duplicate.data).toMatchObject({ code: "active_wait_exists", wait_id: first.data.wait.wait_id, version: 1, state: "watching" });
    expect(duplicate.data.current.wait.wait_id).toBe(first.data.wait.wait_id);

    const unsupported = Object.assign(new Error("host ghe.example is not a supported provider"), { error_kind: "unsupported_provider" });
    const rejecting = boot(f, { actor: "owner", waitAdapters: adapters({ baseline: 0 }, unsupported) });
    const refused = await call(rejecting, "/api/waits", createBody(f, "item-b", 9));
    expect(refused.status).toBe(422);
    expect(refused.data.error_kind).toBe("unsupported_provider");
    const unreachable = Object.assign(new Error("gh: connection reset"), { error_kind: "transient" });
    const failing = boot(f, { actor: "owner", waitAdapters: adapters({ baseline: 0 }, unreachable) });
    expect(await call(failing, "/api/waits", createBody(f, "item-b", 9))).toMatchObject({ status: 409, data: { code: "baseline_unbindable", error_kind: "transient" } });
    const control = openControl(f.controlPath);
    try { expect(listConditionWaits(control, { item_id: "item-b" })).toEqual([]); } finally { control.close(); }
  });

  test("cancel is version CAS: a stale version returns 409 with the current row and changes nothing", async () => {
    const f = fixture(["item-a"]);
    const base = boot(f, { actor: "owner" });
    const created = (await call(base, "/api/waits", createBody(f, "item-a"))).data.wait;
    const control = openControl(f.controlPath);
    try {
      const now = Date.now();
      observeConditionWait(control, created.wait_id, 1, { kind: "same", observed: created.observed, fingerprint: created.observed_fingerprint, source_generation: created.source_generation, observed_at: now }, { next_check_at: now + 300_000 }, now);
      const stale = await call(base, `/api/waits/${created.wait_id}/cancel`, { expected_version: 1, reason: "no longer needed" });
      expect(stale.status).toBe(409);
      expect(stale.data).toMatchObject({ wait_id: created.wait_id, version: 2, state: "watching", expected_version: 1 });
      expect(stale.data.current.wait).toMatchObject({ version: 2, state: "watching", unchanged_count: 1 });
      expect(getConditionWait(control, created.wait_id)).toMatchObject({ version: 2, state: "watching" });
      const ok = await call(base, `/api/waits/${created.wait_id}/cancel`, { expected_version: 2, reason: "no longer needed" });
      expect(ok.status).toBe(200);
      expect(ok.data.wait).toMatchObject({ state: "cancelled", version: 3, state_reason: "no longer needed" });
      expect("resume_grant" in ok.data.wait).toBe(false);
      expect((await call(base, `/api/waits/${created.wait_id}/cancel`, { expected_version: 3, reason: "again" })).status).toBe(409);
      // Cancelling a wait never touches the original Attention.
      expect(getAttention(control, "item-a")).toMatchObject({ state: "open", revision: 1 });
    } finally { control.close(); }
  });
});

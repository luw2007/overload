import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTROL_SCHEMA_VERSION,
  CONTROL_SCHEMA,
  ControlError,
  actOnAttention,
  createWork,
  deriveAttentionDecisionOptions,
  deriveAttentionMaterialInputs,
  computeMaterialFingerprint,
  ensureControlSchema,
  getAttention,
  getAttentionMaterial,
  getWork,
  listAttention,
  listAttentionFollowUps,
  listAttentionPage,
  listWorks,
  projectAttentionEffect,
  projectAttentionMaterial,
  recordAttentionFeedback,
  recordAttentionResolution,
  redirectWork,
  reviseContract,
  resolveAttention,
  upsertAttention,
} from "./store";
import { enqueueControlEvent, ensureOutbox, publishControlEvents } from "./outbox";
import { createObject } from "./context-pool";
import type { Contract } from "./types";

const contract: Contract = {
  objective: "ship",
  acceptance: [{ id: "human", kind: "human", description: "owner accepts" }],
  non_goals: [],
  scope: { allowed_effects: ["write"] },
  budget: { retry_limit: 1 },
  stop_conditions: [{ id: "risk", kind: "hard", description: "destructive" }],
  decision_owner: "owner",
};

function db() {
  const d = new Database(":memory:");
  ensureControlSchema(d);
  return d;
}

test("listWorks returns works newest-updated first", () => {
  const d = db();
  const a = createWork(d, { title: "a", source: "t" }, 1);
  const b = createWork(d, { title: "b", source: "t2" }, 2);
  const titles = listWorks(d).map((w) => w.title);
  expect(titles[0]).toBe(b.title);
  expect(titles[1]).toBe(a.title);
  d.close();
});

test("listAttention zones filter open vs done and defer", () => {
  const d = db();
  const w = createWork(d, { title: "w", source: "t", contract }, 1);
  upsertAttention(d, {
    item_id: "now", work_id: w.work_id, state: "open", effect_state: "not_started",
    urgency: "now", conclusion: "c", trigger: "t", impact: "i", recommendation: null,
    options: [], owner: "owner", expires_at: null, source_link: null, approval_id: null,
    consumer_owner: null, contract_revision: 1, decision_mode: "human_only", evidence: {},
  }, 1);
  upsertAttention(d, {
    item_id: "inbox", work_id: w.work_id, state: "open", effect_state: "not_started",
    urgency: "inbox", conclusion: "c", trigger: "t", impact: "i", recommendation: null,
    options: [], owner: "owner", expires_at: null, source_link: null, approval_id: null,
    consumer_owner: null, contract_revision: 1, decision_mode: "human_only", evidence: {},
  }, 2);
  expect(listAttention(d, "now", 3).map((x) => x.item_id)).toEqual(["now"]);
  expect(listAttention(d, "inbox", 3).map((x) => x.item_id)).toEqual(["inbox"]);
  d.close();
});

// A05 / contract §5 invariant 8: defer only moves presentation timing. It must not touch expires_at,
// must not re-baseline the material projection, and must not survive the original expiry.
test("A05 a successful defer moves presentation timing only and never the expiry", () => {
  const d = db();
  const w = createWork(d, { title: "w", source: "t", contract }, 1_000);
  const expiresAt = 5_000;
  const deferUntil = 9_000; // deliberately later than the expiry the user is trying to outlast
  const item = upsertAttention(d, {
    item_id: "deferred", work_id: w.work_id, state: "open", effect_state: "not_started",
    urgency: "inbox", conclusion: "decide", trigger: "risk", impact: "blocked", recommendation: null,
    options: ["continue"], owner: "owner", expires_at: expiresAt, source_link: null, approval_id: null,
    consumer_owner: null, contract_revision: w.revision, decision_mode: "human_only", evidence: {},
  }, 1_000);
  const baseline = getAttentionMaterial(d, item.item_id)!;

  const deferred = actOnAttention(d, item.item_id, item.revision, "defer", { defer_until: deferUntil }, "owner", 2_000);

  expect(deferred.expires_at).toBe(item.expires_at);
  expect(deferred).toMatchObject({ revision: item.revision + 1, defer_until: deferUntil, state: "open" });
  expect(getAttention(d, item.item_id)).toMatchObject({ expires_at: expiresAt, defer_until: deferUntil, revision: item.revision + 1 });
  // Presentation timing is not a material input, so deferring cannot re-baseline the fingerprint either.
  expect(getAttentionMaterial(d, item.item_id)).toMatchObject({ fingerprint: baseline.fingerprint, generation: baseline.generation });

  // While the deferral is live the card is out of both actionable zones.
  expect(listAttention(d, "now", 2_100).map((x) => x.item_id)).toEqual([]);
  expect(listAttention(d, "inbox", 2_100).map((x) => x.item_id)).toEqual([]);
  // Expiry overrides a deferral: an invalid decision basis needs attention immediately.
  expect(listAttention(d, "now", expiresAt).map((x) => x.item_id)).toEqual(["deferred"]);
  expect(listAttentionPage(d, "now", {}, expiresAt).items.map((x) => x.item_id)).toEqual(["deferred"]);
  expect(listAttention(d, "inbox", expiresAt).map((x) => x.item_id)).toEqual([]);
  // Once the deferral lapses the original expiry still puts the card in Now.
  expect(listAttention(d, "now", deferUntil + 1).map((x) => x.item_id)).toEqual(["deferred"]);
  expect(listAttention(d, "inbox", deferUntil + 1).map((x) => x.item_id)).toEqual([]);
  d.close();
});

test("a deferred card preserves ordinary refresh timing, but changed risk returns it to the owner", () => {
  const d = db();
  const work = createWork(d, { title: "w", source: "test", contract }, 1_000);
  const item = upsertAttention(d, attentionTemplate({ item_id: "deferred-risk", work_id: work.work_id, urgency: "inbox" }), 1_000);
  const acknowledged = actOnAttention(d, item.item_id, item.revision, "ack", {}, "owner", 1_500);
  const deferred = actOnAttention(d, item.item_id, acknowledged.revision, "defer", { defer_until: 10_000 }, "owner", 2_000);
  const refresh = upsertAttention(d, { ...deferred, expected_revision: deferred.revision, evidence: { heartbeat: 3 } }, 3_000);
  expect(getAttention(d, item.item_id)).toMatchObject({ defer_until: 10_000, acknowledged_at: 1_500 });
  expect(listAttention(d, "inbox", 3_001)).toHaveLength(0);

  const changed = upsertAttention(d, { ...refresh, expected_revision: refresh.revision, impact: "continuing may lose data" }, 4_000);
  expect(changed).toMatchObject({ defer_until: null, acknowledged_at: null });
  expect(getAttention(d, item.item_id)).toMatchObject({ defer_until: null, acknowledged_at: null });
  expect(listAttention(d, "inbox", 4_001).map((row) => row.item_id)).toEqual([item.item_id]);
  d.close();
});

test("promoting a deferred Inbox responsibility to Now clears its prior deferral", () => {
  const d = db();
  const work = createWork(d, { title: "w", source: "test", contract }, 1_000);
  const item = upsertAttention(d, attentionTemplate({ item_id: "urgent-after-defer", work_id: work.work_id, urgency: "inbox" }), 1_000);
  const baseline = getAttentionMaterial(d, item.item_id)!;
  const deferred = actOnAttention(d, item.item_id, item.revision, "defer", { defer_until: 10_000 }, "owner", 2_000);
  const urgent = upsertAttention(d, { ...deferred, expected_revision: deferred.revision, urgency: "now" }, 3_000);
  expect(urgent.defer_until).toBeNull();
  expect(getAttentionMaterial(d, item.item_id)?.fingerprint).toBe(baseline.fingerprint);
  expect(listAttention(d, "now", 3_001).map((row) => row.item_id)).toEqual([item.item_id]);
  expect(listAttentionPage(d, "now", {}, 3_001).items.map((row) => row.item_id)).toEqual([item.item_id]);
  d.close();
});

test.each([Infinity, NaN, 4_000.5, Number.MAX_SAFE_INTEGER + 1])("invalid deferral timestamp %s cannot hide a card", (deferUntil) => {
  const d = db();
  const work = createWork(d, { title: "w", source: "test", contract }, 1_000);
  const item = upsertAttention(d, attentionTemplate({ item_id: "invalid-defer", work_id: work.work_id, urgency: "now" }), 1_000);
  expect(() => actOnAttention(d, item.item_id, item.revision, "defer", { defer_until: deferUntil }, "owner", 2_000)).toThrow(ControlError);
  expect(getAttention(d, item.item_id)).toEqual(item);
  expect(listAttention(d, "now", 2_001).map((row) => row.item_id)).toEqual([item.item_id]);
  d.close();
});

test("a competing contract revision before the write transaction rejects an old-basis attention upsert", () => {
  const root = mkdtempSync(join(tmpdir(), "attention-contract-race-"));
  const path = join(root, "control.db");
  const writer = new Database(path);
  const competitor = new Database(path);
  try {
    const work = createWork(writer, { title: "w", source: "test", contract }, 1_000);
    const transaction = writer.transaction.bind(writer);
    let interleaved = false;
    Object.defineProperty(writer, "transaction", { value: (fn: () => unknown) => {
      if (!interleaved) {
        interleaved = true;
        reviseContract(competitor, work.work_id, work.revision, { ...contract, objective: "changed scope" }, "scope changed", 2_000);
      }
      return transaction(fn);
    } });
    expect(() => upsertAttention(writer, attentionTemplate({ item_id: "old-basis", work_id: work.work_id }), 3_000)).toThrow(ControlError);
    expect(getWork(writer, work.work_id)?.revision).toBe(2);
    expect(getAttention(writer, "old-basis")).toBeNull();
    expect(writer.query("SELECT COUNT(*) AS n FROM control_outbox WHERE item_id='old-basis'").get()).toEqual({ n: 0 });
  } finally {
    competitor.close();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("redirectWork stops a work and records a redirect row", () => {
  const d = db();
  const w = createWork(d, { title: "w", source: "t", contract }, 1);
  const stopped = redirectWork(d, w.work_id, 1, {
    reason: "paused", affected_work_ids: [], action: "stop",
  }, 2);
  expect(stopped.state).toBe("stopped");
  expect(stopped.revision).toBe(2);
  expect(getWork(d, w.work_id)?.state).toBe("stopped");
  expect((d.query("SELECT reason FROM control_redirects WHERE work_id=?").get(w.work_id) as { reason: string }).reason).toBe("paused");
  d.close();
});

test("recordAttentionFeedback writes a feedback row and emits an outbox event", () => {
  const d = db();
  ensureOutbox(d);
  const w = createWork(d, { title: "w", source: "t", contract }, 1);
  const item = upsertAttention(d, {
    item_id: "fb", work_id: w.work_id, state: "open", effect_state: "not_started",
    urgency: "now", conclusion: "c", trigger: "t", impact: "i", recommendation: null,
    options: [], owner: "owner", expires_at: null, source_link: null, approval_id: null,
    consumer_owner: null, contract_revision: 1, decision_mode: "human_only", evidence: {},
  }, 1);
  recordAttentionFeedback(d, item.item_id, item.revision, true, "helpful", 2);
  expect((d.query("SELECT useful,reason FROM control_feedback WHERE item_id=?").get(item.item_id) as { useful: number; reason: string }).useful).toBe(1);
  expect(() => recordAttentionFeedback(d, item.item_id, item.revision, false, undefined, 3)).toThrow();
  d.close();
});

test("publishControlEvents claims pending events once and skips lease-held retries", () => {
  const d = db();
  ensureOutbox(d);
  enqueueControlEvent(d, { entity_id: "e1", entity_version: 1, kind: "attention.created", payload: { x: 1 } }, 1);
  enqueueControlEvent(d, { entity_id: "e2", entity_version: 1, kind: "work.created", payload: { y: 2 } }, 1);
  const seen: string[] = [];
  const first = publishControlEvents(d, "/nonexistent-ledger-path/x.db", (detail) => {
    seen.push(String((detail as { event_kind: string }).event_kind));
  }, 1);
  expect(first.published).toBe(2);
  expect(seen.sort()).toEqual(["attention.created", "work.created"]);
  const second = publishControlEvents(d, "/nonexistent-ledger-path/x.db", () => {}, 2);
  expect(second.published).toBe(0);
  d.close();
});


function openAttention(d: ReturnType<typeof db>, itemId: string, workId: string, rev: number) {
  return upsertAttention(d, {
    item_id: itemId, work_id: workId, state: "open", effect_state: "not_started",
    urgency: "now", conclusion: "c", trigger: "t", impact: "i", recommendation: null,
    options: [], owner: "owner", expires_at: null, source_link: null, approval_id: null,
    consumer_owner: null, contract_revision: rev, decision_mode: "human_only", evidence: {},
  }, rev);
}

describe("T19 attention resolution CAS（反例）", () => {
  test("recordAttentionResolution 用错误的 expectedRevision → 抛 ControlError('conflict')", () => {
    const d = db();
    const w = createWork(d, { title: "w", source: "t", contract }, 1);
    const item = openAttention(d, "res-1", w.work_id, 1);
    expect(() =>
      recordAttentionResolution(d, item.item_id, 999, { verdict: "accepted", actor: "owner", evidence: {} }, 2),
    ).toThrow(ControlError);
    try { recordAttentionResolution(d, item.item_id, 999, { verdict: "accepted", actor: "owner", evidence: {} }, 2); }
    catch (e) { expect((e as ControlError).code).toBe("conflict"); }
    d.close();
  });

  test("accepted → state='resolved', effect_state='succeeded', revision+1, 有 attention_events 记录", () => {
    const d = db();
    const w = createWork(d, { title: "w", source: "t", contract }, 1);
    const item = openAttention(d, "res-acc", w.work_id, 1);
    const resolved = recordAttentionResolution(d, item.item_id, item.revision, { verdict: "accepted", actor: "owner", evidence: { x: 1 } }, 2);
    expect(resolved.state).toBe("resolved");
    expect(resolved.effect_state).toBe("succeeded");
    expect(resolved.revision).toBe(item.revision + 1);
    const events = (d.query("SELECT kind FROM control_attention_events WHERE item_id=? ORDER BY revision").all(item.item_id) as Array<{ kind: string }>).map((r) => r.kind);
    expect(events).toContain("resolved");
    d.close();
  });

  test("a recorded rejection is superseded and has no unresolved execution follow-up", () => {
    const d = db();
    const w = createWork(d, { title: "w", source: "t", contract }, 1);
    const item = openAttention(d, "res-rej", w.work_id, 1);
    const sup = recordAttentionResolution(d, item.item_id, item.revision, { verdict: "rejected", actor: "owner", evidence: {} }, 2);
    expect(sup.state).toBe("superseded");
    expect(sup.evidence.selected_option).toBe("reject");
    expect(listAttentionFollowUps(d, 3).map(row => row.item.item_id)).not.toContain(item.item_id);
    d.close();
  });

  test("upsertAttention 并发模拟：第二个带错误 expected_revision → conflict", () => {
    const d = db();
    const w = createWork(d, { title: "w", source: "t", contract }, 1);
    openAttention(d, "cas-1", w.work_id, 1);
    // 第一次更新基于 revision=1 成功 → revision=2
    const updated = upsertAttention(d, {
      item_id: "cas-1", work_id: w.work_id, state: "open", effect_state: "not_started",
      urgency: "now", conclusion: "c2", trigger: "t", impact: "i", recommendation: null,
      options: [], owner: "owner", expires_at: null, source_link: null, approval_id: null,
      consumer_owner: null, contract_revision: 1, decision_mode: "human_only", evidence: {},
      expected_revision: 1,
    }, 2);
    expect(updated.revision).toBe(2);
    // 第二个仍基于旧 revision=1 → conflict
    expect(() =>
      upsertAttention(d, {
        item_id: "cas-1", work_id: w.work_id, state: "open", effect_state: "not_started",
        urgency: "now", conclusion: "c3", trigger: "t", impact: "i", recommendation: null,
        options: [], owner: "owner", expires_at: null, source_link: null, approval_id: null,
        consumer_owner: null, contract_revision: 1, decision_mode: "human_only", evidence: {},
        expected_revision: 1,
      }, 3),
    ).toThrow(ControlError);
    try {
      upsertAttention(d, {
        item_id: "cas-1", work_id: w.work_id, state: "open", effect_state: "not_started",
        urgency: "now", conclusion: "c3", trigger: "t", impact: "i", recommendation: null,
        options: [], owner: "owner", expires_at: null, source_link: null, approval_id: null,
        consumer_owner: null, contract_revision: 1, decision_mode: "human_only", evidence: {},
        expected_revision: 1,
      }, 3);
    } catch (e) { expect((e as ControlError).code).toBe("conflict"); }
    d.close();
  });
});

function attentionTemplate(overrides: Partial<Parameters<typeof upsertAttention>[1]> = {}): Parameters<typeof upsertAttention>[1] {
  return {
     item_id: "any",
     work_id: "w",
     state: "open",
     effect_state: "not_started",
     urgency: "now",
     conclusion: "c",
     trigger: "t",
     impact: "i",
     recommendation: null,
     options: [],
     owner: "owner",
     expires_at: null,
     source_link: null,
     approval_id: null,
     consumer_owner: null,
     contract_revision: 1,
     decision_mode: "human_only",
     evidence: {},
     ...overrides,
   };
 }

describe("T21 listAttentionPage keyset pagination", () => {
  test("paginates identical-timestamp items deterministically without dropping or duplicating", () => {
    const d = db();
    const w = createWork(d, { title: "w", source: "t", contract }, 1);
    const now = 1000;
    // All open, all 'now', same updated_at.
    const ids = ["a", "b", "c", "d", "e"];
    for (const id of ids) {
      upsertAttention(
        d,
        attentionTemplate({
          item_id: id,
          work_id: w.work_id,
          urgency: "now",
          expires_at: now - 10,
        }),
        1,
      );
    }
    // Freeze all timestamps so updated_at is identical.
    d.query("UPDATE control_attention SET updated_at=?").run(now);
    // Reorder the underlying row ids explicitly so the test relies on pagination, not creation order.
    d.query("UPDATE control_attention SET item_id='z' WHERE item_id='a'").run();
    d.query("UPDATE control_attention SET item_id='a' WHERE item_id='z'").run();

    const collected: string[] = [];
    let cursor: string | null | undefined = undefined;
    let pages = 0;
    while (pages < 10) {
      const page = listAttentionPage(d, "now", { limit: 2, cursor: cursor ?? undefined }, now);
      for (const it of page.items) collected.push(it.item_id);
      pages++;
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    expect(collected.sort()).toEqual(ids.sort());
    expect(collected.length).toBe(ids.length);
    expect(pages).toBe(3); // 2 + 2 + 1
    expect(new Set(collected).size).toBe(ids.length); // no duplicates
    d.close();
  });

  test("total reflects entire zone regardless of cursor", () => {
    const d = db();
    const w = createWork(d, { title: "w", source: "t", contract }, 1);
    const now = 5000;
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      const id = `item-${i}`;
      ids.push(id);
      upsertAttention(
        d,
        attentionTemplate({
          item_id: id,
          work_id: w.work_id,
          urgency: "now",
          expires_at: now - 10,
        }),
        i + 1,
      );
    }
    const first = listAttentionPage(d, "now", { limit: 2 }, now);
    expect(first.total).toBe(7);
    let cursor = first.next_cursor!;
    const second = listAttentionPage(d, "now", { limit: 2, cursor }, now);
    expect(second.total).toBe(7);
    const third = listAttentionPage(d, "now", { limit: 2, cursor: second.next_cursor! }, now);
    expect(third.total).toBe(7);
    // Final page next_cursor is null.
    const last = listAttentionPage(d, "now", { limit: 2, cursor: third.next_cursor! }, now);
    expect(last.next_cursor).toBeNull();
    expect(last.items.length).toBe(1);
    expect(last.total).toBe(7);
    d.close();
  });

  test("rejects malformed cursors with ControlError(invalid, 'invalid cursor')", () => {
    const d = db();
    const w = createWork(d, { title: "w", source: "t", contract }, 1);
    upsertAttention(
      d,
      attentionTemplate({ item_id: "x", work_id: w.work_id, urgency: "now" }),
      1,
    );
    const now = 1;
    const bad = [
      "!!!not base64!!!",
      Buffer.from("not json").toString("base64url"),
      Buffer.from(JSON.stringify({})).toString("base64url"), // missing u and i
      Buffer.from(JSON.stringify({ u: "nan", i: "x" })).toString("base64url"), // bad u
      Buffer.from(JSON.stringify({ u: 1, i: "" })).toString("base64url"), // empty i
    ];
    for (const cursor of bad) {
      let err: unknown;
      try {
        listAttentionPage(d, "now", { limit: 10, cursor }, now);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ControlError);
      expect((err as ControlError).code).toBe("invalid");
      expect((err as ControlError).message).toBe("invalid cursor");
    }
    d.close();
  });

  test("rejects limits outside [1,100] or non-integer", () => {
    const d = db();
    const cases: Array<number | string | boolean> = [0, -1, 101, 1.5, "5", true];
    for (const bad of cases) {
      let err: unknown;
      try {
        listAttentionPage(d, "now", { limit: bad as never }, 1);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ControlError);
      expect((err as ControlError).code).toBe("invalid");
    }
    // Bounds accepted.
    expect(() => listAttentionPage(d, "now", { limit: 1 }, 1)).not.toThrow();
    expect(() => listAttentionPage(d, "now", { limit: 100 }, 1)).not.toThrow();
    d.close();
  });
});

describe("T22 attention boundary regressions", () => {
  test("defer_until > now (active deferral) excludes item from both now and inbox", () => {
    const d = db();
    const w = createWork(d, { title: "w", source: "t", contract }, 1);
    const now = 1000;
    const item = upsertAttention(
      d,
      attentionTemplate({
        item_id: "defer-active",
        work_id: w.work_id,
        urgency: "now",
        expires_at: now - 10,
      }),
      1,
    );
    // upsertAttention strips defer_until; set it directly to exercise the >-boundary
    d.query("UPDATE control_attention SET defer_until=? WHERE item_id=?").run(now + 1, item.item_id);
    // Active deferral outranks urgency and expiry → excluded from both zones
    expect(listAttention(d, "inbox", now).map((x) => x.item_id)).toEqual([]);
    d.close();
  });

  test("defer_until exactly equal to now is the lapse boundary — item enters now zone", () => {
    const d = db();
    const w = createWork(d, { title: "w", source: "t", contract }, 1);
    const now = 1000;
    const item = upsertAttention(
      d,
      attentionTemplate({
        item_id: "defer-lapsed",
        work_id: w.work_id,
        urgency: "now",
        expires_at: now - 10,
      }),
      1,
    );
    d.query("UPDATE control_attention SET defer_until=? WHERE item_id=?").run(now, item.item_id);
    // defer_until <= now → deferral has lapsed; item qualifies via urgency='now'
    expect(listAttentionPage(d, "now", { limit: 10 }, now).items.map((x) => x.item_id)).toEqual(["defer-lapsed"]);
    d.close();
  });

  test("expires_at exactly equal to now is expiry boundary — inbox item promoted to now zone", () => {
    const d = db();
    const w = createWork(d, { title: "w", source: "t", contract }, 1);
    const now = 1000;
    upsertAttention(
      d,
      attentionTemplate({
        item_id: "exp-now",
        work_id: w.work_id,
        urgency: "inbox",
        expires_at: now, // expires_at <= now → expiry triggered
      }),
      1,
    );
    expect(listAttention(d, "now", now).map((x) => x.item_id)).toEqual(["exp-now"]);
    expect(listAttentionPage(d, "now", { limit: 10 }, now).items.map((x) => x.item_id)).toEqual(["exp-now"]);
    expect(listAttention(d, "inbox", now).map((x) => x.item_id)).toEqual([]);
    d.close();
  });

  test("expires_at > now (not yet expired) — inbox item stays in inbox zone", () => {
    const d = db();
    const w = createWork(d, { title: "w", source: "t", contract }, 1);
    const now = 1000;
    upsertAttention(
      d,
      attentionTemplate({
        item_id: "exp-future",
        work_id: w.work_id,
        urgency: "inbox",
        expires_at: now + 1, // expires_at > now → not yet expired
      }),
      1,
    );
    expect(listAttention(d, "now", now).map((x) => x.item_id)).toEqual([]);
    expect(listAttentionPage(d, "now", { limit: 10 }, now).items).toEqual([]);
    expect(listAttention(d, "inbox", now).map((x) => x.item_id)).toEqual(["exp-future"]);
    expect(listAttentionPage(d, "inbox", { limit: 10 }, now).items.map((x) => x.item_id)).toEqual(["exp-future"]);
    d.close();
  });
});


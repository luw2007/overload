import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordAttentionResolution } from "../src/control/attention-effects";
import { classifyDecisionClass, isHardOwnerOnlyDecisionClass } from "../src/control/decision-class";
import { recoverStaleApplyingAttempts, reserveDispatchAttempt } from "../src/control/dispatch-attempts";
import { verifyPostDecisionLiveness } from "../src/control/post-decision-liveness";
import { createWork, ensureControlSchema, getAttention, upsertAttention } from "../src/control/store";
import { consumeDecision, ensureMailboxSchema, registerTarget, writeHumanAnswer } from "../src/decision-bot/mailbox";
import { archiveUnifiedWork } from "../src/domain/work-mutations";
import { UnifiedWorkRepository } from "../src/domain/work-repository";
import { markMemoryDocVerified, PersonalMemoryStore } from "../src/personal-agent/memory";
import { ensurePersonalAgentSchema } from "../src/personal-agent/schema";
import { assertReadOnlyMcpToolName, normalizePluginCollectorItem, validateReadOnlyCollectorCommand } from "../src/plugins/collector-guard";
import { validatePluginManifest } from "../src/plugins/registry";
import type { CollectedSignals } from "../src/proactive/collect";
import { applyPreAdmissionTriage, getSignalCursor, ingestSignalsToStore } from "../src/proactive/pre-admission";
import { sanitizeOutboundCardPayload, stripPrivateLinesForOutbound } from "../src/proactive/privacy-strip";
import { ProactiveScheduler } from "../src/proactive/scheduler";
import { ProactiveStore } from "../src/proactive/store";
import { loadProactiveConfig } from "../src/proactive/types";
import { startWebServer } from "../src/web/server";
import { armOrConfirmFocusAction, createFocusState, reconcileArmedState } from "../src/web/static/v2/views/focus.js";

let tmpDir = "";
let dbPath = "";
let db: Database;
let proactive: ProactiveStore;
let server: ReturnType<typeof startWebServer>;
let baseUrl = "";

async function httpJson<T = Record<string, any>>(path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}${path}`, body === undefined ? undefined : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
}

function seedAttention(itemId: string, workId: string, overrides: Partial<Parameters<typeof upsertAttention>[1]> = {}) {
  return upsertAttention(db, {
    item_id: itemId, work_id: workId, state: "open", effect_state: "not_started", urgency: "now",
    conclusion: `Decision for ${itemId}`, trigger: "outward_gate", impact: "external_notice",
    recommendation: "approve", options: ["approve", "deny"], owner: "operator", expires_at: null,
    source_link: null, approval_id: null, consumer_owner: null, contract_revision: 1,
    decision_mode: "human_only", evidence: {}, ...overrides,
  });
}

function seedTopic(workId: string, title: string, mem: PersonalMemoryStore, text: string) {
  mem.create("topics", workId, { title, text });
  db.query("INSERT INTO personal_topics(topic_id,title,current_task_id,previous_task_ids,allow_agent_writes,created_at,updated_at) VALUES(?,?,NULL,'[]',1,?,?)")
    .run(workId, title, "2026-12-10T11:00:00.000Z", "2026-12-10T11:00:00.000Z");
}

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "overload-persona-e2e-"));
  dbPath = join(tmpDir, "e2e-control.db");
  db = new Database(dbPath);
  ensureControlSchema(db);
  ensureMailboxSchema(db);
  ensurePersonalAgentSchema(db);
  proactive = new ProactiveStore(tmpDir, { db, controlPath: dbPath });
  server = startWebServer({
    db, port: 0, localNoAuth: true, operatorToken: "persona-e2e-token", actor: "operator",
    spoolRoot: tmpDir, ledgerPath: join(tmpDir, "ledger.db"),
    policyPath: join(tmpDir, "policy.json"), pluginsDir: join(tmpDir, "plugins"),
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  proactive?.close();
  db?.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("Overload P0-P3 Persona Adoption E2E (UC-01 ~ UC-10)", () => {
  test("UC-01 (P0): /now, /inbox, /done, /plugins return 200 with 5-tab index.html", async () => {
    for (const route of ["/now", "/inbox", "/done", "/plugins"]) {
      const res = await fetch(`${baseUrl}${route}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('data-tabs="focus,topics,memory,governance,plugins"');
    }
  });

  test("UC-02 (P0): /api/v2/focus exposes risk fields; armOrConfirmFocusAction arms & invalidates on digest change", async () => {
    const work = createWork(db, { title: "uc02-outward-gate", source: "e2e" });
    seedAttention("att-uc02", work.work_id, {
      conclusion: "Send release announcement", impact: "Visible to 80 group members",
      recommendation: "approve", owner: "operator",
      evidence: { why_owner: "outward", preview: "Release v2.5 live" },
    });

    const { status, body } = await httpJson<{ ok: boolean; items: any[] }>("/api/v2/focus");
    expect(status).toBe(200);
    const card = body.items.find((i) => i.id === "att-uc02");
    expect(card).toMatchObject({
      whyOwner: "outward", owner: "operator", impact: "Visible to 80 group members", recommendation: "approve",
    });
    expect(typeof card.targetDigest).toBe("string");
    expect(card.targetDigest.length).toBeGreaterThan(0);

    const armed = armOrConfirmFocusAction(createFocusState([card]), card.id, "approve");
    expect(armed.status).toBe("armed");
    expect(armed.state.armedAction?.fingerprint).toBe(card.targetDigest);
    expect(reconcileArmedState(armed.state.armedAction, [{ ...armed.item, targetDigest: `${card.targetDigest}-v2` }]))
      .toEqual({ armedAction: null, invalidated: true });
    expect(armOrConfirmFocusAction(armed.state, card.id, "approve").status).toBe("confirmed");
  });

  test("UC-03 (P1-1): applying -> unknown lock returns 409 inherited_unknown_locked; check-unknown unlocks", async () => {
    const work = createWork(db, { title: "uc03-dispatch", source: "e2e" });
    const conclusion = "Send UC-03 release blast";
    const att = seedAttention("att-uc03", work.work_id, {
      conclusion, evidence: { canonical_target: "lark://chat/oc_uc03", preview: "v3.0 ready" },
    });

    const prior = reserveDispatchAttempt(db, {
      attentionItemId: "att-uc03-prior", idempotencyKey: `prior-${randomUUID()}`,
      canonicalTarget: "lark://chat/oc_uc03",
      payload: { decision: "approve", conclusion, targetVersion: null, preview: "v3.0 ready" },
      nowMs: 1_000,
    });
    expect(prior.ok).toBe(true);
    if (!prior.ok) return;
    expect(prior.attempt.effectState).toBe("applying");
    expect(recoverStaleApplyingAttempts(db, 2_000, 2_500)).toBe(1);

    const blocked = await httpJson<{ error: string; effectState: string }>("/api/v2/focus/decide", {
      itemId: att.item_id, decision: "approve", expectedRevision: att.revision, idempotencyKey: randomUUID(),
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({ error: "inherited_unknown_locked", effectState: "unknown" });

    const unlocked = await httpJson("/api/v2/focus/check-unknown", { itemId: att.item_id, verdict: "known_unseen" });
    expect(unlocked.status).toBe(200);
    expect(getAttention(db, att.item_id)?.effect_state).toBe("not_started");

    const retried = await httpJson("/api/v2/focus/decide", {
      itemId: att.item_id, decision: "approve", expectedRevision: att.revision, idempotencyKey: randomUUID(),
    });
    expect(retried.status).toBe(200);
    expect(getAttention(db, att.item_id)?.state).toBe("resolved");
  });

  test("UC-04 (P1-2): /api/v2/focus/clarify records 24h Q&A without bumping revision, then approves", async () => {
    const work = createWork(db, { title: "uc04-clarify", source: "e2e" });
    const att = seedAttention("att-uc04", work.work_id, {
      conclusion: "Approve migration rollout", evidence: { canonical_target: "lark://chat/oc_uc04", preview: "Schema v14" },
    });

    const clar = await httpJson<{ revision: number; state: string; clarification: { askedAt: string; expiresAt: string }; clarifications: unknown[] }>(
      "/api/v2/focus/clarify",
      { itemId: att.item_id, question: "是否已验证回滚脚本？", answer: "已通过演练" },
    );
    expect(clar.status).toBe(200);
    expect(clar.body.revision).toBe(att.revision);
    expect(clar.body.state).toBe("open");
    expect(clar.body.clarifications).toHaveLength(1);
    expect(Date.parse(clar.body.clarification.expiresAt) - Date.parse(clar.body.clarification.askedAt)).toBe(86_400_000);
    expect(getAttention(db, att.item_id)).toMatchObject({ revision: att.revision, state: "open" });

    const decided = await httpJson("/api/v2/focus/decide", { itemId: att.item_id, decision: "approve", expectedRevision: att.revision });
    expect(decided.status).toBe(200);
    expect(getAttention(db, att.item_id)?.state).toBe("resolved");
  });

  test("UC-05 (P1-3): ProactiveScheduler fast-fails 401/insufficient_quota, retries 503, trips same-error breaker", async () => {
    const cfg = { ...loadProactiveConfig(tmpDir, { controlPath: dbPath, actor: "operator" }), maxAttempts: 4, concurrency: 4, paused: false };
    const t401 = proactive.createTask({ title: "UC05 401", description: "auth failure" });
    const tQuota = proactive.createTask({ title: "UC05 quota", description: "billing limit" });
    const t503 = proactive.createTask({ title: "UC05 503", description: "transient error" });

    const scheduler = new ProactiveScheduler(proactive, cfg, async (task) => {
      if (task.id === t401.id) throw new Error("HTTP 401 unauthorized: invalid api key");
      if (task.id === tQuota.id) throw new Error("insufficient_quota: billing exhausted");
      throw new Error("503 service unavailable ECONNRESET");
    });

    await scheduler.tick({ allowWhenStopped: true, waitForCompletion: true });
    expect(proactive.getTask(t401.id)).toMatchObject({ status: "failed", attempts: 1 });
    expect(proactive.getTask(tQuota.id)).toMatchObject({ status: "failed", attempts: 1 });
    expect(proactive.getTask(t503.id)).toMatchObject({ status: "retry_wait", attempts: 1 });

    proactive.updateTask(t503.id, { nextRunAt: new Date(0).toISOString() });
    await scheduler.tick({ allowWhenStopped: true, waitForCompletion: true });
    expect(proactive.getTask(t503.id)).toMatchObject({ status: "failed", attempts: 2 });
    const evt = db.query<{ data: string }, [string]>("SELECT data FROM proactive_events WHERE kind='retry_stopped' AND entity_id=?").get(t503.id);
    expect(evt?.data).toContain("no_op_circuit_breaker");
  });

  test("UC-06 (P2-1): pre-admission timeout holds without hidden rows/cursor advance; stale source keeps prior obs", async () => {
    const base: CollectedSignals = {
      collectedAt: "2026-12-10T10:00:00.000Z", windowHours: 24,
      sources: [{ source: "github", ok: true, count: 1 }],
      items: [{ id: "gh-uc06-1", source: "github", title: "PR #88", summary: "Ready", urgent: false }],
    };
    expect(ingestSignalsToStore(base, proactive).inserted).toBe(1);

    const triaged = await applyPreAdmissionTriage(
      {
        collectedAt: "2026-12-10T11:00:00.000Z", windowHours: 24,
        sources: [{ source: "messages", ok: true, count: 1 }],
        items: [{ id: "msg-uc06-1", source: "messages", title: "Held msg", summary: "Wait", urgent: true }],
      },
      {
        timeoutMs: 30, fallbackOnFailure: "hold",
        classify: (_item, sig) => new Promise((resolve) => {
          const t = setTimeout(() => resolve({ decision: "admit" }), 400);
          sig.addEventListener("abort", () => clearTimeout(t));
        }),
      },
      proactive,
    );
    expect(triaged.heldCount).toBe(1);
    expect(triaged.signals.items).toHaveLength(0);
    expect(ingestSignalsToStore(triaged.signals, proactive).inserted).toBe(0);
    expect(db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM proactive_observations WHERE source='messages'").get()?.c).toBe(0);
    expect(getSignalCursor(db, "messages")).toBeUndefined();

    const errRound: CollectedSignals = {
      collectedAt: "2026-12-10T12:00:00.000Z", windowHours: 24,
      sources: [{ source: "github", ok: false, count: 0, error: "ETIMEDOUT" }], items: [],
    };
    ingestSignalsToStore(errRound, proactive);
    expect(errRound.sources[0]?.sourceStale).toBe(true);
    expect(proactive.getObservationByExternalId("github", "gh-uc06-1")).toBeDefined();

    const { status, body } = await httpJson<{ backpressure?: { heldCount: number; heldReason?: string; staleSources: string[] } }>("/api/v2/focus");
    expect(status).toBe(200);
    expect(body.backpressure?.heldCount).toBe(1);
    expect(body.backpressure?.heldReason).toContain("triage_timeout");
    expect(body.backpressure?.staleSources).toContain("github");
  });

  test("UC-07 (P2-2): write-verb guards reject mutations; weak collector ID hashes to :h:<digest> & strips reply context", () => {
    expect(validatePluginManifest({ id: "bad", name: "Bad", version: "1.0.0", collector: { command: ["curl", "-X", "POST", "https://x.io"] } }).ok).toBe(false);
    expect(validateReadOnlyCollectorCommand(["git", "push", "origin", "main"]).ok).toBe(false);
    expect(validateReadOnlyCollectorCommand(["sqlite3", "/tmp/x.db", "DELETE FROM items"]).ok).toBe(false);
    expect(validateReadOnlyCollectorCommand(["git", "-C", "/tmp/repo", "status"]).ok).toBe(true);
    expect(() => assertReadOnlyMcpToolName("sendMessage")).toThrow(/write-verb/);
    expect(() => assertReadOnlyMcpToolName("list_messages")).not.toThrow();

    const norm = normalizePluginCollectorItem("rss", "rss", {
      id: "123", title: "Release", summary: "v2", message: { chatId: "oc_leak", text: "hi" }, replyTo: "om_leak",
    }, false);
    expect(norm?.id).toMatch(/^rss:h:[0-9a-f]{20}$/);
    expect(norm?.weakId).toBe(true);
    expect(norm?.replyable).toBe(false);
    expect(norm?.message).toBeUndefined();
    expect((norm as Record<string, unknown>)?.replyTo).toBeUndefined();
  });

  test("UC-08 (P2-3): verified_at/verified_by rejects agent/system, stamps on accept/archive, clears on agent write", async () => {
    const mem = new PersonalMemoryStore(db);
    mem.create("memory", "default", { title: "Long-Term Memory", text: "# Notes\n- baseline" });
    expect(markMemoryDocVerified(db, { docKey: "memory/default", verifiedBy: "agent" })).toMatchObject({ ok: false, reason: "invalid_actor" });
    expect(markMemoryDocVerified(db, { docKey: "memory/default", verifiedBy: "system" })).toMatchObject({ ok: false, reason: "invalid_actor" });

    const workAcc = createWork(db, { work_id: "work-uc08-acc", title: "UC08 Accept", source: "e2e" }, 1_000);
    seedTopic(workAcc.work_id, workAcc.title, mem, "## Conclusion\nVerified");
    const att = seedAttention("att-uc08-acc", workAcc.work_id, { contract_revision: workAcc.revision });
    recordAttentionResolution(db, att.item_id, att.revision, { verdict: "accepted", actor: "operator", evidence: {} }, 5_000);
    expect(db.query<{ verified_by: string; verified_at: string }, [string]>("SELECT verified_by, verified_at FROM personal_memory_docs WHERE resource='topics' AND doc_id=?").get(workAcc.work_id))
      .toEqual({ verified_by: "operator", verified_at: new Date(5_000).toISOString() });
    const accDoc = await httpJson<{ verifiedAt?: string; verifiedBy?: string }>(`/api/v2/memory/doc?resource=topics&docKey=topics%2F${workAcc.work_id}`);
    expect(accDoc.body).toMatchObject({ verifiedBy: "operator", verifiedAt: new Date(5_000).toISOString() });

    const workArch = createWork(db, { work_id: "work-uc08-arch", title: "UC08 Archive", source: "e2e" }, 6_000);
    seedTopic(workArch.work_id, workArch.title, mem, "Summary");
    const repo = new UnifiedWorkRepository({ db, stateDir: tmpDir });
    expect(archiveUnifiedWork({ db, stateDir: tmpDir, nowIso: () => "2026-12-10T12:30:00.000Z", getWorkDetail: (id) => repo.getWorkDetail(id) }, workArch.work_id, "operator").ok).toBe(true);
    const archDoc = await httpJson<{ verifiedAt?: string; verifiedBy?: string }>(`/api/v2/memory/doc?resource=topics&docKey=topics%2F${workArch.work_id}`);
    expect(archDoc.body).toMatchObject({ verifiedBy: "operator", verifiedAt: "2026-12-10T12:30:00.000Z" });

    expect(markMemoryDocVerified(db, { docKey: "memory/default", verifiedBy: "operator", verifiedAt: "2026-12-10T12:00:00.000Z" }).ok).toBe(true);
    const patched = await httpJson("/api/v2/memory/patch", {
      docKey: "memory/default", expectedRevision: 1, actor: "agent",
      operation: { op: "append_bullet", heading: "Notes", bullet: "unverified draft" },
    });
    expect(patched.status).toBe(200);
    const cleared = await httpJson<{ verifiedAt?: string; verifiedBy?: string }>("/api/v2/memory/doc?resource=memory&docKey=memory%2Fdefault");
    expect(cleared.body.verifiedAt).toBeUndefined();
    expect(cleared.body.verifiedBy).toBeUndefined();
  });

  test("UC-09 (P2-4): outbound privacy strip removes marked lines & orphan hr, blocks all-private payloads", () => {
    expect(stripPrivateLinesForOutbound(
      ["Public 1", "[private] secret", "[inference] guess", "[用户原话] 吐槽", "[推断·仅供参考] 晚睡", "Public 2"].join("\n"),
    )).toBe("Public 1\nPublic 2");

    const sanitized = sanitizeOutboundCardPayload({
      schema: "2.0",
      body: {
        elements: [
          { tag: "markdown", content: "[private] hidden" },
          { tag: "hr" },
          { tag: "markdown", content: "Visible\n[推断·仅供参考] hidden\n[用户原话] hidden" },
          { tag: "hr" },
        ],
      },
    });
    expect(sanitized.ok).toBe(true);
    if (sanitized.ok) expect(sanitized.card.body.elements).toEqual([{ tag: "markdown", content: "Visible" }]);

    expect(sanitizeOutboundCardPayload({
      schema: "2.0", body: { elements: [{ tag: "markdown", content: "[private] only\n[inference] private" }] },
    }).ok).toBe(false);
  });

  test("UC-10 (P3): liveness reopens stuck gate, CN/EN overlap warns, payment_transfer blocks bot & allows human", async () => {
    const work = createWork(db, { title: "uc10-live-gate", source: "e2e" });
    const live = registerTarget(db, {
      consumerOwner: "extension", approvalId: "ap-uc10-stuck", question: "Allow rm?",
      options: ["approve", "deny"], effect: "gated_tool", scope: {}, evidence: {}, expiresAt: 100_000,
    });
    seedAttention("att-uc10-stuck", work.work_id, {
      state: "resolved", effect_state: "succeeded", approval_id: live.approvalId, consumer_owner: live.consumerOwner,
    });
    const liveness = await verifyPostDecisionLiveness(db, {
      attentionItemId: "att-uc10-stuck", approvalId: live.approvalId, consumerOwner: live.consumerOwner, delayMs: 0, nowMs: () => 9_000,
    });
    expect(liveness).toMatchObject({ status: "still_blocked", reopenedForJump: true });
    expect(getAttention(db, "att-uc10-stuck")).toMatchObject({ state: "open", urgency: "now" });
    expect(getAttention(db, "att-uc10-stuck")?.evidence.recommended_action).toBe("jump_terminal");

    for (const [seedTitle, queryTitle] of [
      ["重构 Feishu 决策卡路由与防重放", "Feishu 决策卡路由防重放重构"],
      ["Refactor billing webhook retry queue", "Billing webhook retry queue refactor"],
    ] as const) {
      expect((await httpJson("/api/v2/works", { title: seedTitle, kind: "work" })).status).toBe(201);
      const ov = await httpJson<{ overlaps: unknown[] }>(`/api/v2/works/overlap?title=${encodeURIComponent(queryTitle)}`);
      expect(ov.status).toBe(200);
      expect(ov.body.overlaps.length).toBeGreaterThanOrEqual(1);
      const dup = await httpJson<{ overlapWarnings?: unknown[] }>("/api/v2/works", { title: queryTitle, kind: "work" });
      expect(dup.status).toBe(201);
      expect(dup.body.overlapWarnings?.length).toBeGreaterThanOrEqual(1);
    }

    for (const cls of ["money", "credentials", "outward", "irreversible", "in_person", "human_only"] as const) {
      expect(isHardOwnerOnlyDecisionClass(cls)).toBe(true);
    }
    expect(classifyDecisionClass({ effect: "payment_transfer" }).decisionClass).toBe("money");

    const pay = registerTarget(db, {
      consumerOwner: "extension", approvalId: "ap-uc10-pay", question: "Transfer $500?", options: ["approve", "deny"],
      effect: "payment_transfer", decisionMode: "scoped_auto", scope: {}, evidence: {}, expiresAt: 100_000,
    });
    db.run("INSERT INTO bot_attempts(attempt_id,bot_id,consumer_owner,approval_id,target_version,owner_token,lease_expires_at,policy_hash,evidence_hash,state,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      ["ba-uc10", "bot-1", "extension", "ap-uc10-pay", pay.targetVersion, "tok", 50_000, "h1", pay.evidenceHash, "proposed", 1_000, null]);
    db.run("INSERT INTO bot_proposals(attempt_id,consumer_owner,approval_id,target_version,action,answer,reason,evidence_refs,policy_hash,created_at,rule_id,operation_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      ["ba-uc10", "extension", "ap-uc10-pay", pay.targetVersion, "answer", "approve", "auto", "[]", "h1", 1_000, "r1", "op1"]);

    const consume = (now: number) => consumeDecision(db, {
      consumerOwner: "extension", approvalId: "ap-uc10-pay", targetVersion: pay.targetVersion,
      now, liveValid: () => true, policyValid: () => true,
    });
    expect(consume(2_000)).toBeNull();
    expect(writeHumanAnswer(db, "extension", "ap-uc10-pay", "approve", "web:operator", 2_500, pay.targetVersion).ok).toBe(true);
    expect(consume(3_000)).not.toBeNull();
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureControlSchema, createWork, getAttention, upsertAttention } from "../src/control/store";
import { openAnswersDb } from "../src/orchestrator/approval";
import { registerTarget } from "../src/decision-bot/mailbox";
import { ensureDecisionBotSchema } from "../src/decision-bot/schema";
import { consumeGateAnswer, submitGateAnswer, upsertGateTarget } from "../src/decision-bot/gate-epoch";
import { recordExternalMessageReceipt } from "../src/decision-bot/external-receipts";
import { initializeLedger, scanOnce } from "../src/ingest/ingest";
import { PersonalMemoryStore } from "../src/personal-agent/memory";
import { attachTopicFeishuThread, PersonalTopicService } from "../src/personal-agent/topics";
import { runProactivePulse } from "../src/proactive/pulse";
import { ProactiveStore } from "../src/proactive/store";
import { ensureProactiveSchema } from "../src/proactive/store-schema";
import { WEB_OPERATOR_COOKIE } from "../src/web/auth-middleware";
import { issueExchangeTicket } from "../src/web/auth-tickets";
import { startWebServer } from "../src/web/server";
import { createV2EventBus } from "../src/web/v2-api-routes";

const OPERATOR_TOKEN = "e2e-services-operator-token-min32-chars";
const HMAC_SECRET = "e2e-services-hmac-secret-v2";

function extractCookiePair(setCookie: string | null): string {
  expect(setCookie).not.toBeNull();
  return setCookie!.split(";")[0]!.trim();
}

function seedExternalReceipt(db: Database, externalMessageId: string): { receiptId: string; approvalId: string } {
  ensureDecisionBotSchema(db);
  const approvalId = `app-${externalMessageId}`;
  const now = Date.now();
  const target = upsertGateTarget(db, {
    consumerOwner: "proactive",
    approvalId,
    question: "[Outbox] Send status update",
    options: ["approve", "deny"],
    effect: "outbox:lark_message",
    scope: { gate: "outbox", action_kind: "lark_message" },
    evidence: { command: "lark.send" },
    expiresAt: now + 60_000,
    toolCallId: `outbox:${approvalId}`,
  });
  const answered = submitGateAnswer(db, "proactive", approvalId, "approve", "owner", now + 100, target.targetVersion);
  expect(answered.ok).toBe(true);
  const consumed = consumeGateAnswer(db, {
    consumerOwner: "proactive",
    approvalId,
    expectedGateEpoch: target.gateEpoch,
    now: now + 200,
  });
  expect(consumed.ok).toBe(true);
  if (!consumed.ok) throw new Error("consumeGateAnswer failed");
  const recorded = recordExternalMessageReceipt(db, {
    receiptId: consumed.receipt.receiptId,
    consumerOwner: "proactive",
    approvalId,
    externalMessageId,
    nowIso: new Date(now + 300).toISOString(),
  });
  expect(recorded).not.toBeNull();
  return { receiptId: consumed.receipt.receiptId, approvalId };
}

describe("E2E Services: Spool/Ingest -> Control/Web -> SSE -> Topics/Memory/Pulse -> Recall/Takeover WS", () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      try {
        await fn();
      } catch {}
    }
  });

  function makeSandbox() {
    const dir = mkdtempSync(join(tmpdir(), "overload-e2e-svc-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const spoolRoot = join(dir, "spool");
    mkdirSync(spoolRoot, { recursive: true });
    writeFileSync(join(dir, "host"), "e2e-host\n", "utf8");
    const controlPath = join(dir, "orchestrator-answers.db");
    const ledgerPath = join(dir, "ledger.db");
    return { dir, spoolRoot, controlPath, ledgerPath };
  }

  test("1. Full pipeline: Spool -> Ingest -> Ledger + Auth Exchange -> Focus Decide -> Live SSE & Metrics", async () => {
    const { dir, spoolRoot, controlPath, ledgerPath } = makeSandbox();

    // 1. Write real spool envelopes and run ingest scanOnce into ledger.db
    const now = Date.now();
    const emitterDir = join(spoolRoot, "e2e-host", "e2e-pi-emitter");
    mkdirSync(emitterDir, { recursive: true });
    const spoolFile = join(emitterDir, "seg-e2e-0001.ndjson");
    const envelopes = [
      {
        v: 1,
        seq: 1,
        at: now - 5_000,
        host: "e2e-host",
        runtime: "pi",
        session: "sess-e2e-001",
        emitter_id: "e2e-pi-emitter",
        writer_id: "e2e-writer-1",
        kind: "session_started",
        detail: { cwd: dir, label: "e2e-session" },
      },
      {
        v: 1,
        seq: 2,
        at: now - 2_000,
        host: "e2e-host",
        runtime: "pi",
        session: "sess-e2e-001",
        emitter_id: "e2e-pi-emitter",
        writer_id: "e2e-writer-1",
        kind: "turn_started",
        detail: { turn_id: "turn-e2e-1", prompt: "deploy release" },
      },
    ];
    writeFileSync(spoolFile, `${envelopes.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

    const ledger = new Database(ledgerPath);
    cleanups.push(() => ledger.close());
    initializeLedger(ledger);
    const ingestRes = await scanOnce(ledger, spoolRoot);
    expect(ingestRes.files).toBe(1);
    expect(ingestRes.inserted).toBe(2);

    const sessionRow = ledger.query("SELECT stable_id, host, runtime FROM sessions WHERE stable_id=?").get("e2e-host:pi:sess-e2e-001") as {
      stable_id: string;
      host: string;
      runtime: string;
    } | null;
    expect(sessionRow?.stable_id).toBe("e2e-host:pi:sess-e2e-001");
    expect(sessionRow?.runtime).toBe("pi");

    // 2. Seed control DB with approval gate + open attention items
    const db = openAnswersDb(controlPath);
    cleanups.push(() => db.close());
    ensureControlSchema(db);
    ensureProactiveSchema(db);

    const work = createWork(db, { title: "E2E Release", source: "pi" }, now);
    registerTarget(db, {
      consumerOwner: "extension",
      approvalId: "ap-e2e-1",
      scope: { gate: "action", repo: dir },
      effect: "deploy_release",
      question: "Approve production deploy?",
      options: ["approve", "deny"],
      evidence: { summary: "all checks green" },
      expiresAt: now + 300_000,
    });
    upsertAttention(db, {
      item_id: "att-e2e-approve",
      work_id: work.work_id,
      state: "open",
      effect_state: "not_started",
      urgency: "now",
      conclusion: "Approve production deploy?",
      trigger: "gate",
      impact: "production",
      owner: "owner",
      decision_mode: "human_only",
      recommendation: null,
      expires_at: null,
      source_link: null,
      evidence: {},
      approval_id: "ap-e2e-1",
      consumer_owner: "extension",
      contract_revision: work.revision,
      options: ["approve", "deny"],
    });
    upsertAttention(db, {
      item_id: "att-e2e-defer",
      work_id: work.work_id,
      state: "open",
      effect_state: "not_started",
      urgency: "inbox",
      conclusion: "Review changelog later?",
      trigger: "review",
      impact: "low",
      owner: "owner",
      decision_mode: "human_only",
      recommendation: null,
      expires_at: null,
      source_link: null,
      evidence: {},
      approval_id: null,
      consumer_owner: null,
      contract_revision: work.revision,
      options: ["approve", "deny"],
    });

    // 3. Start real loopback Web Server with shared eventBus
    const eventBus = createV2EventBus();
    const server = startWebServer({
      port: 0,
      db,
      controlPath,
      ledgerPath,
      spoolRoot: dir,
      operatorToken: OPERATOR_TOKEN,
      hmacSecret: HMAC_SECRET,
      actor: "owner",
      eventSource: eventBus,
      publishIntervalMs: 60_000,
    });
    cleanups.push(() => server.stop(true));

    const baseUrl = `http://127.0.0.1:${server.port}`;

    // Capabilities probe
    const capRes = await fetch(`${baseUrl}/api/capabilities`);
    expect(capRes.status).toBe(200);
    const capJson = (await capRes.json()) as { web: { available: boolean; port: number } };
    expect(capJson.web.available).toBe(true);
    expect(capJson.web.port).toBe(server.port);

    // INV-08: GET / never sets cookie; unauthenticated API returns 401
    const homeRes = await fetch(`${baseUrl}/`);
    expect(homeRes.status).toBe(200);
    expect(homeRes.headers.get("set-cookie")).toBeNull();

    const unauthFocus = await fetch(`${baseUrl}/api/v2/focus`);
    expect(unauthFocus.status).toBe(401);

    // INV-08: Single-use /auth/exchange ticket redemption + replay block
    const ticket = issueExchangeTicket(db, {
      targetPath: "/",
      focusRef: "focus",
      hmacSecret: HMAC_SECRET,
    });
    const ex1 = await fetch(`${baseUrl}${ticket.exchangePath}`, { redirect: "manual" });
    expect(ex1.status).toBe(302);
    const setCookie = ex1.headers.get("set-cookie");
    expect(setCookie).toContain(`${WEB_OPERATOR_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    const cookie = extractCookiePair(setCookie);

    const exReplay = await fetch(`${baseUrl}${ticket.exchangePath}`, { redirect: "manual" });
    expect(exReplay.status).toBe(401);
    expect(exReplay.headers.get("set-cookie")).toBeNull();

    // 4. Subscribe to live SSE stream and trigger Focus decision
    const sseAbort = new AbortController();
    cleanups.push(() => sseAbort.abort());
    const sseRes = await fetch(`${baseUrl}/api/v2/events/stream`, {
      headers: { cookie },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    // List focus items
    const focusRes = await fetch(`${baseUrl}/api/v2/focus`, { headers: { cookie } });
    expect(focusRes.status).toBe(200);
    const focusBody = (await focusRes.json()) as { ok: boolean; items: Array<{ id: string }> };
    expect(focusBody.items.map((i) => i.id)).toContain("att-e2e-approve");
    expect(focusBody.items.map((i) => i.id)).toContain("att-e2e-defer");

    // Decide approve with Cookie + matching Origin
    const approveRes = await fetch(`${baseUrl}/api/v2/focus/decide`, {
      method: "POST",
      headers: {
        cookie,
        origin: baseUrl,
        "content-type": "application/json",
      },
      body: JSON.stringify({ itemId: "att-e2e-approve", decision: "approve" }),
    });
    expect(approveRes.status).toBe(200);

    // Verify DB state updated
    const updatedAtt = getAttention(db, "att-e2e-approve");
    expect(updatedAtt?.state).toBe("resolved");

    // Verify SSE frame arrived containing the focus decision event
    let sseText = "";
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !sseText.includes("att-e2e-approve")) {
      const chunk = await Promise.race([
        reader.read(),
        Bun.sleep(300).then(() => ({ done: false, value: undefined })),
      ]);
      if (chunk.value) sseText += decoder.decode(chunk.value, { stream: true });
    }
    expect(sseText).toContain("event: focus");
    expect(sseText).toContain("att-e2e-approve");
    sseAbort.abort();

    // Verify P.195 metrics endpoint responds cleanly
    const metricsRes = await fetch(`${baseUrl}/api/v2/metrics`, { headers: { cookie } });
    expect(metricsRes.status).toBe(200);
    const metricsJson = (await metricsRes.json()) as { ok: boolean; spec: string; indicators: unknown };
    expect(metricsJson.ok).toBe(true);
    expect(metricsJson.spec).toBe("P.195");
    expect(metricsJson.indicators).toBeDefined();
  });

  test("2. Topics (INV-05 write-lock), Memory CAS/409/Rollback, Selection Chips & Proactive Pulse", async () => {
    const { dir, controlPath, ledgerPath } = makeSandbox();
    const db = openAnswersDb(controlPath);
    cleanups.push(() => db.close());
    ensureControlSchema(db);

    const store = new ProactiveStore(dir, { db });
    const topicSvc = new PersonalTopicService(store);
    const openTopic = topicSvc.startTopic({
      title: "Q4 Launch Plan",
      task: "Prepare launch checklist",
      invocationId: "inv-e2e-open-1",
      feishuRootOmId: "om_e2e_root_1",
      feishuOmtId: "omt_e2e_thread_1",
    });
    expect(openTopic.status).toBe("started");
    if (openTopic.status !== "started") throw new Error("failed to create openTopic");
    const openTopicId = openTopic.topicId;

    const lockedTopic = topicSvc.startTopic({
      title: "Archived Incident",
      task: "Initial triage",
      invocationId: "inv-e2e-locked-1",
    });
    expect(lockedTopic.status).toBe("started");
    if (lockedTopic.status !== "started") throw new Error("failed to create lockedTopic");
    const lockedTopicId = lockedTopic.topicId;
    topicSvc.archiveTopic(lockedTopicId);

    const memStore = new PersonalMemoryStore(db);
    memStore.create("profile", "owner", {
      title: "Owner Profile",
      text: "# Owner\n\n## 偏好与约束\n- 保持最小改动\n",
      actor: "owner",
    });

    const server = startWebServer({
      port: 0,
      db,
      controlPath,
      ledgerPath,
      spoolRoot: dir,
      operatorToken: OPERATOR_TOKEN,
      hmacSecret: HMAC_SECRET,
      actor: "owner",
      publishIntervalMs: 60_000,
    });
    cleanups.push(() => server.stop(true));
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const authHeaders = {
      authorization: `Bearer ${OPERATOR_TOKEN}`,
      "content-type": "application/json",
    };

    // Topics list & continue (writable -> 200, INV-05 archived -> 403)
    const topicsRes = await fetch(`${baseUrl}/api/v2/topics`, { headers: authHeaders });
    expect(topicsRes.status).toBe(200);
    const topicsJson = (await topicsRes.json()) as { topics: Array<{ id: string; allowAgentWrites: boolean }> };
    expect(topicsJson.topics.some((t) => t.id === openTopicId && t.allowAgentWrites)).toBe(true);
    expect(topicsJson.topics.some((t) => t.id === lockedTopicId && !t.allowAgentWrites)).toBe(true);

    const contOk = await fetch(`${baseUrl}/api/v2/topics/${encodeURIComponent(openTopicId)}/continue`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "Follow up on release notes" }),
    });
    expect(contOk.status).toBe(200);

    const contLocked = await fetch(`${baseUrl}/api/v2/topics/${encodeURIComponent(lockedTopicId)}/continue`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "Should be blocked by INV-05" }),
    });
    expect(contLocked.status).toBe(403);

    // Memory CAS patch -> 200, stale revision -> 409, rollback -> 200
    const doc1Res = await fetch(`${baseUrl}/api/v2/memory/doc?resource=profile&docKey=profile/owner`, {
      headers: authHeaders,
    });
    expect(doc1Res.status).toBe(200);
    const doc1 = (await doc1Res.json()) as { revision: string | number; content: string };
    expect(String(doc1.revision)).toBe("1");

    const patchOk = await fetch(`${baseUrl}/api/v2/memory/patch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        docKey: "profile/owner",
        expectedRevision: 1,
        operation: { op: "append_bullet", heading: "偏好与约束", bullet: "所有变更必须有 E2E 覆盖" },
      }),
    });
    expect(patchOk.status).toBe(200);
    const patched = (await patchOk.json()) as { revision: string | number; content: string };
    expect(String(patched.revision)).toBe("2");
    expect(patched.content).toContain("所有变更必须有 E2E 覆盖");

    const patchConflict = await fetch(`${baseUrl}/api/v2/memory/patch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        docKey: "profile/owner",
        expectedRevision: 1,
        operation: { op: "append_bullet", heading: "偏好与约束", bullet: "stale write" },
      }),
    });
    expect(patchConflict.status).toBe(409);

    const rollbackRes = await fetch(`${baseUrl}/api/v2/memory/rollback`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        docKey: "profile/owner",
        toRevision: 1,
        expectedRevision: 2,
      }),
    });
    expect(rollbackRes.status).toBe(200);
    const rolled = (await rollbackRes.json()) as { revision: string | number; content: string };
    expect(String(rolled.revision)).toBe("3");
    expect(rolled.content).not.toContain("所有变更必须有 E2E 覆盖");

    // Cross-pane Selection Chips capture -> compose -> list -> delete
    const capChip = await fetch(`${baseUrl}/api/v2/selection/chips`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        panel: "topics",
        text: "Critical rollout blocker",
        sourceRef: openTopicId,
        label: "Q4 Launch Plan",
      }),
    });
    expect(capChip.status).toBe(201);
    const chipJson = (await capChip.json()) as { chip: { chipId: string; mentionTag: string } };
    expect(chipJson.chip.mentionTag).toContain("<mention");

    const composeRes = await fetch(`${baseUrl}/api/v2/selection/compose`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ chipIds: [chipJson.chip.chipId] }),
    });
    expect(composeRes.status).toBe(200);
    const composed = (await composeRes.json()) as { composedText: string };
    expect(composed.composedText).toContain("Critical rollout blocker");

    const delChip = await fetch(`${baseUrl}/api/v2/selection/chips/${encodeURIComponent(chipJson.chip.chipId)}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delChip.status).toBe(200);

    // Proactive pulse service tick & heartbeat file creation (isolated from external network)
    const heartbeatPath = join(dir, "pulse.heartbeat");
    const pulseSummary = await runProactivePulse({
      stateDir: dir,
      controlPath,
      actor: "owner",
      heartbeatPath,
      now: new Date("2026-12-03T10:00:00+08:00"),
      force: true,
      skipInvestScan: true,
      skipDailyBrief: true,
      collectFn: async () => ({
        collectedAt: "2026-12-03T02:00:00.000Z",
        windowHours: 24,
        items: [],
        sources: [],
      }),
      invokeModel: async () => "E2E mock synthesis",
      sendCard: async () => "om_e2e_pulse_card",
    });
    expect(pulseSummary.heartbeatPath).toBe(heartbeatPath);
    expect(existsSync(heartbeatPath)).toBe(true);
    const hb = JSON.parse(readFileSync(heartbeatPath, "utf8")) as { at: string };
    expect(typeof hb.at).toBe("string");
  });

  test("3. Governance Recall + Loopback noVNC Takeover HTTP Proxy & Live WebSocket Tunnel", async () => {
    const { dir, controlPath, ledgerPath } = makeSandbox();
    const db = openAnswersDb(controlPath);
    cleanups.push(() => db.close());
    ensureControlSchema(db);
    seedExternalReceipt(db, "om_e2e_recall_001");

    // Start a real loopback upstream HTTP + WebSocket server requiring a secret header
    const upstreamSecret = "top-secret-upstream-token-never-leaks";
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const token = req.headers.get("authorization");
        if (token !== `Bearer ${upstreamSecret}`) {
          return new Response("forbidden_upstream", { status: 403 });
        }
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const ok = srv.upgrade(req);
          if (ok) return undefined as unknown as Response;
          return new Response("ws_upgrade_failed", { status: 400 });
        }
        return Response.json({ upstreamOk: true, path: new URL(req.url).pathname });
      },
      websocket: {
        message(ws, msg) {
          ws.send(`echo:${String(msg)}`);
        },
      },
    });
    cleanups.push(() => upstream.stop(true));

    const recalledIds: string[] = [];
    const server = startWebServer({
      port: 0,
      db,
      controlPath,
      ledgerPath,
      spoolRoot: dir,
      operatorToken: OPERATOR_TOKEN,
      hmacSecret: HMAC_SECRET,
      actor: "owner",
      recallTransport: async (externalMessageId) => {
        recalledIds.push(externalMessageId);
        return { ok: true };
      },
      publishIntervalMs: 60_000,
    });
    cleanups.push(() => server.stop(true));

    const baseUrl = `http://127.0.0.1:${server.port}`;
    const authHeaders = {
      authorization: `Bearer ${OPERATOR_TOKEN}`,
      "content-type": "application/json",
    };

    // 1. Recall external message via Governance API
    const recallRes = await fetch(`${baseUrl}/api/v2/messages/recall`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ externalMessageId: "om_e2e_recall_001" }),
    });
    expect(recallRes.status).toBe(200);
    expect(recalledIds).toEqual(["om_e2e_recall_001"]);

    // Verify governance state reflects recalled receipt
    const govRes = await fetch(`${baseUrl}/api/v2/governance`, { headers: authHeaders });
    expect(govRes.status).toBe(200);
    const govJson = (await govRes.json()) as {
      receipts: Array<{ externalMessageId: string; effectState: string }>;
    };
    const rec = govJson.receipts.find((r) => r.externalMessageId === "om_e2e_recall_001");
    expect(rec?.effectState).toBe("recalled");

    // 2. Create loopback noVNC takeover session (INV-08: secret never leaked in response)
    const createTakeover = await fetch(`${baseUrl}/api/v2/takeover/sessions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        topicId: "topic-vnc-e2e",
        upstreamUrl: `http://127.0.0.1:${upstream.port}`,
        upstreamSecret,
        authHeaderName: "Authorization",
        authScheme: "Bearer",
      }),
    });
    expect(createTakeover.status).toBe(201);
    const createdText = await createTakeover.text();
    expect(createdText).not.toContain(upstreamSecret);
    const created = JSON.parse(createdText) as { sessionHandle: string; entryUrl: string };
    const handle = created.sessionHandle;

    // 3. HTTP proxy forwarding injects secret server-side
    const proxyHttp = await fetch(`${baseUrl}/takeover/${handle}/ping`, { headers: authHeaders });
    expect(proxyHttp.status).toBe(200);
    const proxyJson = (await proxyHttp.json()) as { upstreamOk: boolean; path: string };
    expect(proxyJson).toEqual({ upstreamOk: true, path: "/ping" });

    // 4. Live WebSocket tunnel authenticated via single-use ticket scoped to takeover handle
    const wsTicket = issueExchangeTicket(db, {
      targetPath: `/takeover/${handle}/ws`,
      hmacSecret: HMAC_SECRET,
    });
    const wsUrl = `ws://127.0.0.1:${server.port}/takeover/${handle}/ws?ticket=${encodeURIComponent(wsTicket.ticket)}`;
    const echoed = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error("Takeover WS echo timed out"));
      }, 5_000);
      ws.addEventListener("open", () => ws.send("hello-vnc"));
      ws.addEventListener("message", (ev) => {
        clearTimeout(timer);
        ws.close();
        resolve(String(ev.data));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Takeover WS error"));
      });
    });
    expect(echoed).toBe("echo:hello-vnc");

    // 5. Revoke takeover session -> subsequent access rejected
    const revokeRes = await fetch(`${baseUrl}/api/v2/takeover/sessions/${encodeURIComponent(handle)}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await fetch(`${baseUrl}/takeover/${handle}/ping`, { headers: authHeaders });
    expect(afterRevoke.status).toBe(410);
  });
});

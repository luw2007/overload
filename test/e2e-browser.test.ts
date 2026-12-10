import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWork, ensureControlSchema, getAttention, upsertAttention } from "../src/control/store";
import { recordExternalMessageReceipt } from "../src/decision-bot/external-receipts";
import { consumeGateAnswer, submitGateAnswer, upsertGateTarget } from "../src/decision-bot/gate-epoch";
import { registerTarget } from "../src/decision-bot/mailbox";
import { ensureDecisionBotSchema } from "../src/decision-bot/schema";
import { openAnswersDb } from "../src/orchestrator/approval";
import { PersonalMemoryStore } from "../src/personal-agent/memory";
import { PersonalTopicService } from "../src/personal-agent/topics";
import { ProactiveStore } from "../src/proactive/store";
import { ensureProactiveSchema } from "../src/proactive/store-schema";
import { issueExchangeTicket } from "../src/web/auth-tickets";
import { startWebServer } from "../src/web/server";
import { TakeoverProxyPool } from "../src/web/takeover-proxy";
import { createV2EventBus } from "../src/web/v2-api-routes";
import { EgoBrowserPage, findEgoBrowserExecutable } from "./lib/ego-browser";

const OPERATOR_TOKEN = "e2e-browser-operator-token-min32-chars";
const HMAC_SECRET = "e2e-browser-hmac-secret-v2";
// Isolated cookie name so E2E never interferes with the operator's live 127.0.0.1 session.
const E2E_COOKIE_NAME = "overload_e2e_operator_test";
const EGO_BROWSER_BIN = findEgoBrowserExecutable();

function seedReceipt(db: Database, externalMessageId: string): void {
  ensureDecisionBotSchema(db);
  const approvalId = `app-${externalMessageId}`;
  const now = Date.now();
  const target = upsertGateTarget(db, {
    consumerOwner: "proactive",
    approvalId,
    question: "[Outbox] Browser E2E message",
    options: ["approve", "deny"],
    effect: "outbox:lark_message",
    scope: { gate: "outbox", action_kind: "lark_message" },
    evidence: { command: "lark.send" },
    expiresAt: now + 60_000,
    toolCallId: `outbox:${approvalId}`,
  });
  submitGateAnswer(db, "proactive", approvalId, "approve", "owner", now + 100, target.targetVersion);
  const consumed = consumeGateAnswer(db, {
    consumerOwner: "proactive",
    approvalId,
    expectedGateEpoch: target.gateEpoch,
    now: now + 200,
  });
  if (!consumed.ok) throw new Error("Failed to consume gate answer for receipt seed");
  recordExternalMessageReceipt(db, {
    receiptId: consumed.receipt.receiptId,
    consumerOwner: "proactive",
    approvalId,
    externalMessageId,
    nowIso: new Date(now + 300).toISOString(),
  });
}

describe.if(Boolean(EGO_BROWSER_BIN))("E2E Browser (ego-browser): Live Overload 2.0 Workbench", () => {
  let tempDir = "";
  let db!: Database;
  let server!: ReturnType<typeof startWebServer>;
  let eventBus!: ReturnType<typeof createV2EventBus>;
  let takeoverPool!: TakeoverProxyPool;
  let page!: EgoBrowserPage;
  let baseUrl = "";
  let openTopicId = "";
  let lockedTopicId = "";
  const recalledMessages: string[] = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "overload-e2e-ego-"));
    writeFileSync(join(tempDir, "host"), "e2e-browser-host\n", "utf8");
    const controlPath = join(tempDir, "orchestrator-answers.db");
    const ledgerPath = join(tempDir, "ledger.db");
    db = openAnswersDb(controlPath);
    ensureControlSchema(db);
    ensureProactiveSchema(db);

    const now = Date.now();
    const work = createWork(db, { title: "Browser E2E Release", source: "pi" }, now);

    registerTarget(db, {
      consumerOwner: "extension",
      approvalId: "ap-browser-1",
      scope: { gate: "action", repo: tempDir },
      effect: "deploy_prod",
      question: "Approve prod deploy from browser?",
      options: ["approve", "deny"],
      evidence: { summary: "Browser E2E gate" },
      expiresAt: now + 300_000,
    });
    upsertAttention(db, {
      item_id: "att-browser-gate",
      work_id: work.work_id,
      state: "open",
      effect_state: "not_started",
      urgency: "now",
      conclusion: "Approve prod deploy from browser?",
      trigger: "gate",
      impact: "production",
      owner: "owner",
      decision_mode: "human_only",
      recommendation: null,
      expires_at: null,
      source_link: null,
      evidence: {},
      approval_id: "ap-browser-1",
      consumer_owner: "extension",
      contract_revision: work.revision,
      options: ["approve", "deny"],
    });
    upsertAttention(db, {
      item_id: "att-browser-defer",
      work_id: work.work_id,
      state: "open",
      effect_state: "not_started",
      urgency: "inbox",
      conclusion: "Defer nightly cleanup?",
      trigger: "cleanup",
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
    const nowIso = new Date(now).toISOString();
    db.query(
      "INSERT INTO proactive_tasks(id, title, description, category, level, priority, status, source_ids, dependencies, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("task-pole-b", "Pole B Blocked Session", "Waiting for human input", "general", 1, 50, "blocked", "[]", "[]", nowIso, nowIso);

    const store = new ProactiveStore(tempDir, { db });
    const topicSvc = new PersonalTopicService(store);
    const startedOpen = topicSvc.startTopic({
      title: "Browser Rollout Topic",
      task: "Track rollout milestones",
      invocationId: "inv-browser-open-1",
      feishuRootOmId: "om_browser_root_1",
      feishuOmtId: "omt_browser_thread_1",
    });
    if (startedOpen.status !== "started") throw new Error("failed to create open topic");
    openTopicId = startedOpen.topicId;

    const startedLocked = topicSvc.startTopic({
      title: "Archived Security Audit",
      task: "Initial audit",
      invocationId: "inv-browser-locked-1",
    });
    if (startedLocked.status !== "started") throw new Error("failed to create locked topic");
    lockedTopicId = startedLocked.topicId;
    topicSvc.archiveTopic(lockedTopicId);

    const memStore = new PersonalMemoryStore(db);
    memStore.create("profile", "owner", {
      title: "Owner Profile",
      text: "# Owner\n\n## 偏好与约束\n- 优先端到端验证\n",
      actor: "owner",
    });

    seedReceipt(db, "om_browser_recall_1");
    takeoverPool = new TakeoverProxyPool();
    takeoverPool.createSession({
      topicId: "topic-browser-vnc",
      upstreamUrl: "http://127.0.0.1:19999",
      upstreamSecret: "browser-hidden-vnc-secret",
    });

    eventBus = createV2EventBus();
    server = startWebServer({
      port: 0,
      db,
      controlPath,
      ledgerPath,
      spoolRoot: tempDir,
      operatorToken: OPERATOR_TOKEN,
      cookieName: E2E_COOKIE_NAME,
      hmacSecret: HMAC_SECRET,
      actor: "owner",
      eventSource: eventBus,
      takeoverPool,
      recallTransport: async (id) => {
        recalledMessages.push(id);
        return { ok: true };
      },
      publishIntervalMs: 60_000,
    });
    baseUrl = `http://127.0.0.1:${server.port}`;

    page = await EgoBrowserPage.open({
      name: "overload-e2e-workbench",
      executablePath: EGO_BROWSER_BIN!,
    });
    // Ensure clean test cookie state without touching any other site or real Overload cookie.
    await page.deleteCookie(E2E_COOKIE_NAME, "127.0.0.1", "/");
  }, 30_000);

  afterAll(async () => {
    try { await page?.deleteCookie(E2E_COOKIE_NAME, "127.0.0.1", "/"); } catch {}
    try { await page?.close(); } catch {}
    try { server?.stop(true); } catch {}
    try { db?.close(); } catch {}
    if (tempDir) {
      try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  });

  async function expectZeroDiagnostics() {
    const diag = await page.getDiagnostics();
    expect(diag.consoleErrors).toEqual([]);
    expect(diag.pageErrors).toEqual([]);
    expect(diag.failedRequests).toEqual([]);
  }

  test("1. INV-08 Auth Exchange sets HttpOnly cookie, boots 4-tab Workbench with zero console/page/network errors", async () => {
    // Unauthenticated GET / leaks zero auth cookies: /api/v2/focus returns 401 and document.cookie is empty
    await page.goto(`${baseUrl}/`);
    const unauthFocus = await page.pageFetch("/api/v2/focus");
    expect(unauthFocus.status).toBe(401);
    const unauthJsCookie = await page.evaluate<string>("document.cookie");
    expect(unauthJsCookie).not.toContain(E2E_COOKIE_NAME);

    // Clear 401 diagnostics from unauthenticated boot before signing in
    await page.clearDiagnostics();

    // Redeem single-use ticket via real browser navigation -> 302 redirect -> Workbench boot
    const ticket = issueExchangeTicket(db, {
      targetPath: "/",
      focusRef: "focus",
      hmacSecret: HMAC_SECRET,
    });
    await page.goto(`${baseUrl}${ticket.exchangePath}`);
    await page.waitForSelector('[data-view="focus"]');
    await page.waitForSelector('[data-item-id="att-browser-gate"]');

    // Verify authenticated session works via browser cookie jar while HttpOnly keeps it hidden from document.cookie
    const authFocus = await page.pageFetch("/api/v2/focus");
    expect(authFocus.status).toBe(200);
    const jsCookie = await page.evaluate<string>("document.cookie");
    expect(jsCookie).not.toContain(E2E_COOKIE_NAME);

    // Verify strictly 5 tabs rendered
    const tabs = await page.evaluate<string[]>(
      `Array.from(document.querySelectorAll('[data-tab]')).map(el => el.dataset.tab)`,
    );
    expect(tabs).toEqual(["focus", "topics", "memory", "governance", "plugins"]);

    await expectZeroDiagnostics();
  }, 20_000);

  test("2. Focus keyboard triage (Enter detail, button approve, 'r' defer) persists across page reload", async () => {
    await page.clearDiagnostics();

    // Open detail drawer via Enter key
    await page.pressKey("Enter");
    await page.waitForSelector("[data-focus-detail]");

    const focusedBefore = await page.evaluate<string>(
      `document.querySelector('[data-focused="true"]')?.dataset?.itemId ?? ""`,
    );
    expect(focusedBefore).toBe("att-browser-defer");

    // Click approve explicitly on att-browser-gate -> real POST /api/v2/focus/decide
    await page.click('[data-action="approve"][data-item-id="att-browser-gate"]', "approve focus gate item");
    await page.waitForFunction(`document.querySelector('[data-item-id="att-browser-gate"]') === null`);
    expect(getAttention(db, "att-browser-gate")?.state).toBe("resolved");

    // Defer focused item via keyboard 'r'
    await page.pressKey("r");
    await page.waitForFunction(
      `document.querySelector('[data-item-id="att-browser-defer"]')?.dataset?.status === "deferred"`,
    );

    // Reload browser and confirm both mutations persisted from SQLite
    await page.reload();
    await page.waitForSelector('[data-view="focus"]');
    await page.waitForSelector('[data-item-id="att-browser-defer"]');
    const gateAfterReload = await page.evaluate<boolean>(
      `document.querySelector('[data-item-id="att-browser-gate"]') !== null`,
    );
    expect(gateAfterReload).toBe(false);
    const deferStatus = await page.evaluate<string>(
      `document.querySelector('[data-item-id="att-browser-defer"]')?.dataset?.status ?? ""`,
    );
    expect(deferStatus).toBe("deferred");

    await expectZeroDiagnostics();
  }, 20_000);

  test("3. Command Palette (ControlOrMeta+K), Topics 3-pane, INV-05 lock, Selection Chip persistence & Continue Topic", async () => {
    await page.clearDiagnostics();

    // Open Command Palette via ControlOrMeta+k, then switch to Topics
    await page.pressKey("ControlOrMeta+k");
    await page.waitForSelector('[data-field="palette-query"]');
    await page.click('[data-action="palette-go-tab"][data-palette-tab="topics"]', "switch to topics tab");
    await page.waitForSelector('[data-pane="topics-list"]');
    await page.waitForSelector(`li[data-topic-id="${openTopicId}"]`);

    // Click locked topic -> verify INV-05 write-lock banner & disabled continue button
    await page.click(`li[data-topic-id="${lockedTopicId}"]`, "select archived locked topic");
    await page.waitForSelector('[data-write-lock-banner="true"]');
    const continueDisabled = await page.evaluate<boolean>(
      `Boolean(document.querySelector('[data-action="continue-topic"]')?.disabled)`,
    );
    expect(continueDisabled).toBe(true);

    // Switch back to writable topic -> capture selection chip -> verify chip tray & reload persistence
    await page.click(`li[data-topic-id="${openTopicId}"]`, "select writable topic");
    await page.waitForFunction(
      `document.querySelector('[data-pane="topics-timeline"]')?.dataset?.activeTopicId === ${JSON.stringify(openTopicId)}`,
    );
    await page.click('[data-action="capture-selection-chip"]', "capture selection mention chip");
    await page.waitForSelector("[data-chip-id]");

    const chipId = await page.evaluate<string>(
      `document.querySelector('[data-chip-id]')?.dataset?.chipId ?? ""`,
    );
    expect(chipId.length).toBeGreaterThan(0);

    // Trigger Continue Topic on writable topic
    await page.click(`[data-action="continue-topic"][data-topic-id="${openTopicId}"]`, "continue writable topic");
    await page.waitForFunction(`document.querySelectorAll('.v2-timeline-entry').length > 0`);

    // Reload and confirm selection chip persists from server
    await page.reload();
    await page.waitForSelector("[data-chip-id]");

    // Remove selection chip cleanly
    await page.click('[data-action="remove-chip"]', "remove selection chip");
    await page.waitForFunction(`document.querySelector('[data-chip-id]') === null`);

    await expectZeroDiagnostics();
  }, 20_000);

  test("4. Memory Tab CAS Patch form submit, Diff preview & Rollback persist across reload", async () => {
    await page.clearDiagnostics();

    await page.click('[data-tab="memory"]', "switch to memory tab");
    await page.waitForSelector('[data-view="memory"]');
    await page.waitForFunction(
      `Number(document.querySelector('[data-utf8-bytes]')?.dataset?.utf8Bytes ?? 0) > 0 && document.querySelector('[data-view="memory"]')?.dataset?.revision === "r1"`,
    );

    // Fill and submit CAS patch form
    await page.fill('[data-field="patch-heading"]', "偏好与约束");
    await page.fill('[data-field="patch-content"]', "ego-browser 真实表单写入验证");
    await page.click('[data-action="submit-memory-patch"]', "submit memory CAS patch");
    await page.waitForFunction(
      `document.querySelector('[data-view="memory"]')?.dataset?.revision === "r2"`,
    );

    // Open diff for r1
    await page.click('[data-action="diff-revision"][data-revision="1"]', "compare diff against r1");
    await page.waitForFunction(`document.body.textContent.includes("ego-browser 真实表单写入验证")`);

    // Rollback to r1 -> becomes r3
    await page.click('[data-action="rollback-revision"][data-target-revision="1"]', "rollback memory to r1");
    await page.waitForFunction(
      `document.querySelector('[data-view="memory"]')?.dataset?.revision === "r3"`,
    );

    // Reload and verify r3 persisted
    await page.reload();
    await page.click('[data-tab="memory"]', "re-open memory tab");
    await page.waitForFunction(
      `document.querySelector('[data-view="memory"]')?.dataset?.revision === "r3"`,
    );

    await expectZeroDiagnostics();
  }, 20_000);

  test("5. Governance Tab (P.195 Metrics, Breaker, Receipt Recall, Takeover Release) & Live SSE Update", async () => {
    await page.clearDiagnostics();

    await page.click('[data-tab="governance"]', "switch to governance tab");
    await page.waitForSelector('[data-section="attention-breaker"]');
    await page.waitForSelector('[data-external-message-id="om_browser_recall_1"]');
    await page.waitForSelector('[data-action="release-takeover"]');

    // Verify hidden upstream secret never appears in DOM
    const html = await page.evaluate<string>("document.body.innerHTML");
    expect(html).not.toContain("browser-hidden-vnc-secret");

    // Click Recall receipt
    await page.click('[data-action="recall-message"][data-external-message-id="om_browser_recall_1"]', "recall external message");
    await page.waitForFunction(
      `document.querySelector('[data-external-message-id="om_browser_recall_1"]')?.dataset?.effectState === "recalled"`,
    );
    expect(recalledMessages).toEqual(["om_browser_recall_1"]);

    // Click Release Takeover
    await page.click('[data-action="release-takeover"]', "release noVNC takeover session");
    await page.waitForFunction(`document.querySelector('[data-action="release-takeover"]') === null`);

    // Publish live SSE event from backend and verify browser stays connected
    eventBus.publish({ category: "focus", event: "focus_updated", payload: { itemId: "live-sse-ping" } });
    await page.waitForFunction(
      `document.querySelector('[data-sse-status="connected"]') !== null`,
    );

    await expectZeroDiagnostics();
  }, 20_000);
});

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureControlSchema, upsertAttention, createWork, getAttention } from "../control/store";
import { registerTarget, ensureMailboxSchema } from "../decision-bot/mailbox";
import { PersonalMemoryStore } from "../personal-agent/memory";
import { PersonalTopicService } from "../personal-agent/topics";
import { ProactiveStore } from "../proactive/store";
import { ensureProactiveSchema } from "../proactive/store-schema";
import { issueExchangeTicket } from "./auth-tickets";
import { WEB_OPERATOR_COOKIE, type OperatorAuthOptions } from "./auth-middleware";
import { DEFAULT_WEB_PORT, staleAttentionBody } from "./http-helpers";
import * as httpHelpers from "./http-helpers";
import { authorizeTakeoverUpgradeRequest, createOverloadV2WebHandler } from "./server";
import { TakeoverProxyPool } from "./takeover-proxy";
import { handleV2ApiRoute, type FocusCardPatchEvent, type V2ApiRouteContext } from "./v2-api-routes";
import { collectV2HealthMetrics } from "./v2-health-metrics";
import { MEMORY_RESOURCES, renderMemoryView } from "./static/v2/views/memory.js";
import { bootWorkbench } from "./static/v2/boot.js";

const ORIGIN = "http://127.0.0.1:4173";
const OPERATOR_TOKEN = "op-secret-token-r2-security-v2-min32";
const HMAC_SECRET = "hmac-secret-r2-security-v2";

function makeAuthOptions(overrides: Partial<OperatorAuthOptions> = {}): OperatorAuthOptions {
  return {
    operatorToken: OPERATOR_TOKEN,
    actor: "owner",
    cookieName: WEB_OPERATOR_COOKIE,
    strictOriginForCookie: true,
    ...overrides,
  };
}

describe("P0-5 & P2: http-helpers port convergence & dead route cleanup", () => {
  test("DEFAULT_WEB_PORT is 4173, staleAttentionBody uses /api/v2/focus, dashboardRoute removed", () => {
    expect(DEFAULT_WEB_PORT).toBe(4173);
    expect("dashboardRoute" in httpHelpers).toBe(false);
    const body = staleAttentionBody(
      {
        item_id: "att-1",
        work_id: "w-1",
        revision: 3,
        state: "open",
        effect_state: "not_started",
        effect_detail: null,
        urgency: "now",
        conclusion: "c",
        trigger: "t",
        impact: "i",
        recommendation: null,
        options: ["approve"],
        owner: "owner",
        expires_at: null,
        defer_until: null,
        acknowledged_at: null,
        source_link: null,
        approval_id: null,
        consumer_owner: null,
        contract_revision: 1,
        decision_mode: "human_only",
        evidence: {},
        created_at: 1,
        updated_at: 1,
      },
      2,
    );
    expect(body.decision_package_url).toBe("/api/v2/focus?item_id=att-1&work_id=w-1");
  });
});

describe("P0-7: /takeover/:handle CSWSH protection, ticket scope binding & credential stripping", () => {
  test("enforces verifySameOrigin on cookie WS upgrade (blocks cross-port/cross-site/missing origin) and strips ?ticket=", () => {
    const db = new Database(":memory:");
    const auth = makeAuthOptions();
    const cookieHeader = `${WEB_OPERATOR_COOKIE}=${OPERATOR_TOKEN}`;

    // Missing Origin with strictOriginForCookie=true -> 403
    const missingOrigin = authorizeTakeoverUpgradeRequest(
      new Request(`${ORIGIN}/takeover/deadbeef/websockify`, {
        headers: { upgrade: "websocket", cookie: cookieHeader },
      }),
      db,
      auth,
    );
    expect(missingOrigin.ok).toBe(false);
    if (!missingOrigin.ok) expect(missingOrigin.response.status).toBe(403);

    // Different port Origin (CSWSH) -> 403
    const crossPort = authorizeTakeoverUpgradeRequest(
      new Request(`${ORIGIN}/takeover/deadbeef/websockify`, {
        headers: { upgrade: "websocket", cookie: cookieHeader, origin: "http://127.0.0.1:9999" },
      }),
      db,
      auth,
    );
    expect(crossPort.ok).toBe(false);
    if (!crossPort.ok) expect(crossPort.response.status).toBe(403);

    // Cross-site Origin -> 403
    const crossSite = authorizeTakeoverUpgradeRequest(
      new Request(`${ORIGIN}/takeover/deadbeef/websockify`, {
        headers: { upgrade: "websocket", cookie: cookieHeader, origin: "https://evil.example" },
      }),
      db,
      auth,
    );
    expect(crossSite.ok).toBe(false);
    if (!crossSite.ok) expect(crossSite.response.status).toBe(403);

    // Same-origin Cookie auth -> allowed AND ?ticket= stripped from sanitizedSearch
    const validCookie = authorizeTakeoverUpgradeRequest(
      new Request(`${ORIGIN}/takeover/deadbeef/websockify?ticket=leaked-ticket&resize=scale`, {
        headers: { upgrade: "websocket", cookie: cookieHeader, origin: ORIGIN },
      }),
      db,
      auth,
    );
    expect(validCookie.ok).toBe(true);
    if (validCookie.ok) {
      expect(validCookie.method).toBe("session");
      expect(validCookie.sanitizedSearch).toBe("?resize=scale");
      expect(validCookie.sanitizedSearch).not.toContain("ticket");
    }
    db.close();
  });

  test("rejects /focus, /manager, and mismatched handle tickets; accepts exact /takeover/:handle ticket", () => {
    const db = new Database(":memory:");
    const auth = makeAuthOptions();
    const now = 1_764_662_500_000;

    for (const badTarget of ["/focus", "/manager", "/takeover/otherhandle/websockify"]) {
      const t = issueExchangeTicket(db, { targetPath: badTarget, nowMs: now, hmacSecret: HMAC_SECRET });
      const res = authorizeTakeoverUpgradeRequest(
        new Request(`${ORIGIN}/takeover/deadbeef/websockify?ticket=${encodeURIComponent(t.ticket)}`, {
          headers: { upgrade: "websocket" },
        }),
        db,
        auth,
        { hmacSecret: HMAC_SECRET, nowMs: now + 500 },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.response.status).toBe(403);
    }

    const goodTicket = issueExchangeTicket(db, {
      targetPath: "/takeover/deadbeef",
      nowMs: now,
      hmacSecret: HMAC_SECRET,
    });
    const okRes = authorizeTakeoverUpgradeRequest(
      new Request(`${ORIGIN}/takeover/deadbeef/websockify?ticket=${encodeURIComponent(goodTicket.ticket)}&resize=remote`, {
        headers: { upgrade: "websocket" },
      }),
      db,
      auth,
      { hmacSecret: HMAC_SECRET, nowMs: now + 1000 },
    );
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.method).toBe("ticket");
      expect(okRes.sanitizedSearch).toBe("?resize=remote");
    }
    db.close();
  });

  test("TakeoverProxyPool strips x-auth-ticket header before forwarding to upstream", () => {
    const pool = new TakeoverProxyPool();
    const sess = pool.createSession({
      topicId: "topic-sec",
      upstreamUrl: "http://127.0.0.1:6080/vnc",
      upstreamSecret: "vnc-secret",
    });
    const fwd = pool.buildUpstreamForwardRequest(sess.sessionHandle, "/websockify", {
      upgrade: "websocket",
      connection: "Upgrade",
      "x-auth-ticket": "secret-ticket-must-not-leak",
      cookie: "overload_operator=secret",
    });
    expect(fwd.ok).toBe(true);
    if (fwd.ok) {
      expect(fwd.headers.get("x-auth-ticket")).toBeNull();
      expect(fwd.headers.get("cookie")).toBeNull();
      expect(fwd.headers.get("authorization")).toBe("Bearer vnc-secret");
    }
  });
});

describe("P1-2 & P1-4: Real SQLite POST /api/v2/focus/decide + Feishu reverse PATCH + P.195 metrics", () => {
  test("approval gate decision resolves control_attention with CAS, patches channel_card_bindings, triggers hook, and lowers feishuInlineClosureRate", async () => {
    const root = mkdtempSync(join(tmpdir(), "ovl-focus-decide-"));
    try {
      const dbPath = join(root, "control.db");
      const db = new Database(dbPath);
      ensureControlSchema(db);
      ensureMailboxSchema(db);
      ensureProactiveSchema(db);
      db.exec(
        "CREATE TABLE IF NOT EXISTS channel_card_bindings(item_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, message_id TEXT, card_id TEXT, card_sequence INTEGER NOT NULL DEFAULT 0, last_revision INTEGER NOT NULL DEFAULT 0, last_state TEXT, material_fingerprint TEXT)",
      );

      // Seed 1 Feishu-decided receipt so baseline feishuInlineClosureRate is 1.0
      db.query(
        "INSERT INTO decision_receipts(receipt_id, consumer_owner, approval_id, target_version, answer, actor, consumed_at, outcome, external_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("rcpt-feishu-1", "orchestrator", "appr-feishu-1", "v1", "approve", "ou_feishu_owner", Date.now(), "sent", "om_feishu_1");

      const beforeMetrics = collectV2HealthMetrics(db);
      expect(beforeMetrics.feishuZeroWebJumpRate).toBe(1);
      expect(beforeMetrics.indicators.feishuInlineClosureRate.rate).toBe(1);

      // Seed active approval target + control_attention + channel_card_bindings
      const target = registerTarget(db, {
        consumerOwner: "orchestrator",
        approvalId: "appr-web-1",
        scope: { gate: "action", repo: "/tmp/repo" },
        effect: "deploy_release",
        question: "Deploy release?",
        options: ["approve", "deny"],
        evidence: { summary: "deploy check" },
        expiresAt: Date.now() + 300_000,
      });
      const work = createWork(db, { title: "release", source: "test" }, Date.now());
      upsertAttention(db, {
        item_id: "att-gate-1",
        work_id: work.work_id,
        state: "open",
        effect_state: "not_started",
        urgency: "now",
        conclusion: "Approve deployment?",
        trigger: "gate",
        impact: "prod",
        recommendation: "approve",
        options: ["approve", "deny"],
        owner: "owner",
        expires_at: null,
        source_link: null,
        approval_id: "appr-web-1",
        consumer_owner: "orchestrator",
        contract_revision: work.revision,
        decision_mode: "human_only",
        evidence: { target_version: target.targetVersion },
      });
      db.query(
        "INSERT INTO channel_card_bindings(item_id, conversation_id, message_id, card_id, card_sequence, last_revision, last_state) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run("att-gate-1", "conv-1", "om_card_1", "card_1", 1, 1, "Awaiting decision");

      // Seed a proactive_task for task:<id> branch
      const nowIso = new Date().toISOString();
      db.query(
        "INSERT INTO proactive_tasks(id, title, description, category, level, priority, status, source_ids, dependencies, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("t-100", "Waiting task", "Needs decision", "general", 1, 50, "blocked", "[]", "[]", nowIso, nowIso);

      // Seed a second attention item for defer branch
      upsertAttention(db, {
        item_id: "att-defer-1",
        work_id: work.work_id,
        state: "open",
        effect_state: "not_started",
        urgency: "inbox",
        conclusion: "Review later?",
        trigger: "review",
        impact: "low",
        recommendation: null,
        options: ["approve", "deny"],
        owner: "owner",
        expires_at: null,
        source_link: null,
        approval_id: null,
        consumer_owner: null,
        contract_revision: work.revision,
        decision_mode: "human_only",
        evidence: {},
      });

      const patchedEvents: FocusCardPatchEvent[] = [];
      const ctx: V2ApiRouteContext = {
        db,
        auth: makeAuthOptions(),
        onFocusCardPatch: (ev) => { patchedEvents.push(ev); },
      };
      const headers = {
        "content-type": "application/json",
        authorization: `Bearer ${OPERATOR_TOKEN}`,
        origin: ORIGIN,
      };

      // 1) Approve gate item via POST /api/v2/focus/decide
      const gateRes = await handleV2ApiRoute(
        new Request(`${ORIGIN}/api/v2/focus/decide`, {
          method: "POST",
          headers,
          body: JSON.stringify({ itemId: "att-gate-1", decision: "approved" }),
        }),
        ctx,
      );
      expect(gateRes?.status).toBe(200);
      const gateBody = (await gateRes!.json()) as Record<string, unknown>;
      expect(gateBody.ok).toBe(true);
      expect(gateBody.state).toBe("resolved");
      expect(gateBody.revision).toBe(2);
      expect(gateBody.cardPatched).toBe(true);

      // Verify control_attention advanced and doesn't bounce back on GET /api/v2/focus
      const updatedAtt = getAttention(db, "att-gate-1")!;
      expect(updatedAtt.state).toBe("resolved");
      expect(updatedAtt.revision).toBe(2);
      expect(updatedAtt.evidence.decision_source).toBe("web");

      // Verify channel_card_bindings + onFocusCardPatch hook
      const binding = db.query("SELECT last_revision, last_state, card_sequence FROM channel_card_bindings WHERE item_id=?").get("att-gate-1") as {
        last_revision: number;
        last_state: string;
        card_sequence: number;
      };
      expect(binding.last_revision).toBe(2);
      expect(binding.last_state).toBe("Approved");
      expect(binding.card_sequence).toBe(2);
      expect(patchedEvents.length).toBe(1);
      expect(patchedEvents[0]?.messageId).toBe("om_card_1");
      expect(patchedEvents[0]?.state).toBe("resolved");

      // 2) Defer branch + GET /api/v2/focus reports status="deferred" via defer_until > now
      const deferRes = await handleV2ApiRoute(
        new Request(`${ORIGIN}/api/v2/focus/decide`, {
          method: "POST",
          headers,
          body: JSON.stringify({ itemId: "att-defer-1", decision: "defer" }),
        }),
        ctx,
      );
      expect(deferRes?.status).toBe(200);
      const focusListRes = await handleV2ApiRoute(
        new Request(`${ORIGIN}/api/v2/focus`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }),
        ctx,
      );
      expect(focusListRes?.status).toBe(200);
      const focusList = (await focusListRes!.json()) as {
        items: Array<{ id: string; status: string; bucket?: string }>;
        doneItems?: Array<{ id: string; status: string; bucket?: string; followUpStage?: string }>;
      };
      expect(focusList.items.some((i) => i.id === "att-gate-1")).toBe(false);
      expect(focusList.doneItems?.some((i) => i.id === "att-gate-1" && i.bucket === "done" && i.followUpStage === "archived")).toBe(true);
      const deferredItem = focusList.items.find((i) => i.id === "att-defer-1");
      expect(deferredItem?.status).toBe("deferred");
      expect(deferredItem?.bucket).toBe("inbox");

      // 3) task:<id> branch updates proactive_tasks (not 404!)
      const taskRes = await handleV2ApiRoute(
        new Request(`${ORIGIN}/api/v2/focus/decide`, {
          method: "POST",
          headers,
          body: JSON.stringify({ itemId: "task:t-100", decision: "approve" }),
        }),
        ctx,
      );
      expect(taskRes?.status).toBe(200);
      const taskRow = db.query("SELECT status FROM proactive_tasks WHERE id=?").get("t-100") as { status: string };
      expect(taskRow.status).toBe("ready");

      // 4) upcoming:* branch persists to SQLite focus_upcoming_decisions
      const upRes = await handleV2ApiRoute(
        new Request(`${ORIGIN}/api/v2/focus/decide`, {
          method: "POST",
          headers,
          body: JSON.stringify({ itemId: "upcoming:q4-budget", decision: "deferred" }),
        }),
        ctx,
      );
      expect(upRes?.status).toBe(200);
      const upRow = db.query("SELECT decision, decision_source FROM focus_upcoming_decisions WHERE item_id=?").get("upcoming:q4-budget") as {
        decision: string;
        decision_source: string;
      };
      expect(upRow.decision).toBe("deferred");
      expect(upRow.decision_source).toBe("web");

      // 5) P1-4: Web decision genuinely lowers feishuInlineClosureRate & feishuZeroWebJumpRate below 100%
      const afterMetrics = collectV2HealthMetrics(db);
      expect(afterMetrics.indicators.feishuInlineClosureRate.sampleSize).toBe(2);
      expect(afterMetrics.indicators.feishuInlineClosureRate.numerator).toBe(1);
      expect(afterMetrics.indicators.feishuInlineClosureRate.rate).toBe(0.5);
      expect(afterMetrics.feishuZeroWebJumpRate).toBe(0.5);

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("P1-3 & P2: Topics SQL fix, Memory 6-resource UI + form payload, Focus modifier keys & concurrent rollback", () => {
  test("GET /api/v2/topics queries proactive_events.entity_id without SQL 500", async () => {
    const root = mkdtempSync(join(tmpdir(), "ovl-topics-sql-"));
    try {
      const db = new Database(join(root, "control.db"));
      ensureProactiveSchema(db);
      const store = new ProactiveStore(root, { db });
      const service = new PersonalTopicService(store);
      const started = service.startTopic({
        title: "Alpha Topic",
        task: "Check release health",
        invocationId: "inv-alpha-1",
      });
      expect(started.status).not.toBe("refused");
      const taskId = started.status === "refused" ? "t-none" : started.taskId;

      db.query(
        "INSERT INTO proactive_events(id, kind, message, entity_id, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("ev-1", "progress", "Step 1 completed", taskId, "{}", new Date().toISOString());

      const handler = createOverloadV2WebHandler({ db, operatorToken: OPERATOR_TOKEN, spoolRoot: root });
      const topicId = started.status === "refused" ? "topic-alpha" : started.topicId;
      const res = await handler(
        new Request(`${ORIGIN}/api/v2/topics?topicId=${encodeURIComponent(topicId)}`, {
          headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; timeline: Array<{ body: string }> };
      expect(body.ok).toBe(true);
      expect(body.timeline.some((e) => e.body === "Step 1 completed")).toBe(true);
      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("renderMemoryView renders all 6 legal memory resources switcher and backend-aligned patch inputs", () => {
    expect(MEMORY_RESOURCES).toEqual(["profile", "soul", "memory", "goals", "upcoming", "topics"]);
    const html = renderMemoryView({
      resource: "goals",
      docKey: "goals/default",
      revision: 2,
      content: "# Goals\n## Milestones\n- Ship V2",
      resources: {
        profile: [{ docKey: "profile/owner", resource: "profile", id: "owner", title: "Owner" }],
        soul: [{ docKey: "soul/default", resource: "soul", id: "default", title: "Soul" }],
        memory: [{ docKey: "memory/default", resource: "memory", id: "default", title: "Memory" }],
        goals: [{ docKey: "goals/default", resource: "goals", id: "default", title: "Goals" }],
        upcoming: [{ docKey: "upcoming/default", resource: "upcoming", id: "default", title: "Upcoming" }],
        topics: [{ docKey: "topics/alpha", resource: "topics", id: "alpha", title: "Alpha" }],
      },
    });
    for (const res of MEMORY_RESOURCES) {
      expect(html).toContain(`data-resource="${res}"`);
    }
    expect(html).toContain('name="heading"');
    expect(html).toContain('name="oldBullet"');
    expect(html).toContain('name="content"');
    expect(html).not.toMatch(/\bQ[1-5]\b/);
  });

  test("bootWorkbench submits Memory patch with backend fields, ignores Cmd/Ctrl/Alt focus shortcuts, and guards concurrent rollback", async () => {
    const db = new Database(":memory:");
    const memStore = new PersonalMemoryStore(db);
    memStore.ensureCoreDocuments();
    const ctx: V2ApiRouteContext = { db, auth: makeAuthOptions() };

    const listeners: Record<string, Array<(ev: any) => void>> = {};
    const root: any = {
      innerHTML: "",
      addEventListener(type: string, fn: (ev: any) => void) {
        (listeners[type] ||= []).push(fn);
      },
      querySelector: () => null,
    };
    const winListeners: Record<string, Array<(ev: any) => void>> = {};
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = {
      addEventListener(type: string, fn: (ev: any) => void) {
        (winListeners[type] ||= []).push(fn);
      },
    };

    const decideCalls: Array<{ itemId: string; decision: string }> = [];
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: (res: Response) => void;
    let decideIdx = 0;

    const fetchMock = (async (url: string, init?: RequestInit) => {
      if (url.includes("/api/v2/selection/chips")) return Response.json({ ok: true, chips: [] });
      if (url.includes("/api/v2/focus/decide")) {
        const body = JSON.parse(String(init?.body || "{}")) as { itemId: string; decision: string };
        decideCalls.push(body);
        decideIdx += 1;
        if (decideIdx === 1) {
          return await new Promise<Response>((_res, rej) => { rejectFirst = rej; });
        }
        return await new Promise<Response>((res) => { resolveSecond = res; });
      }
      if (url.includes("/api/v2/focus")) {
        return Response.json({
          ok: true,
          items: [
            { id: "item-A", category: "gate", title: "Item A", status: "pending" },
            {
              id: "item-B",
              category: "gate",
              title: "Item B",
              status: decideCalls.some((c) => c.itemId === "item-B" && c.decision === "deny") ? "denied" : "pending",
            },
          ],
        });
      }
      if (url.includes("/api/v2/memory/patch")) {
        const res = await handleV2ApiRoute(
          new Request(`${ORIGIN}/api/v2/memory/patch`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${OPERATOR_TOKEN}`,
              origin: ORIGIN,
            },
            body: init?.body,
          }),
          ctx,
        );
        return res!;
      }
      if (url.includes("/api/v2/memory/doc")) {
        const res = await handleV2ApiRoute(
          new Request(`${ORIGIN}${url.startsWith("http") ? new URL(url).pathname + new URL(url).search : url}`, {
            headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
          }),
          ctx,
        );
        return res!;
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    try {
      const app = bootWorkbench({ root, search: "?focus=focus", fetchImpl: fetchMock, eventSourceCtor: undefined });
      await new Promise((r) => setTimeout(r, 10));

      // P2-1: Cmd+A, Ctrl+D, Alt+R must be ignored!
      for (const ev of [
        { key: "a", metaKey: true, target: {} },
        { key: "d", ctrlKey: true, target: {} },
        { key: "r", altKey: true, target: {} },
      ]) {
        for (const fn of winListeners.keydown ?? []) fn(ev);
      }
      expect(decideCalls.length).toBe(0);

      // P2-2: Concurrent optimistic rollback must NOT clobber item-B's newer state when item-A fails
      // High-risk item-A uses two-step arm (1st click arms, 2nd click submits)
      const clickFns = listeners.click ?? [];
      for (const fn of clickFns) {
        fn({ target: { closest: () => ({ dataset: { action: "approve", itemId: "item-A" } }) } });
        fn({ target: { closest: () => ({ dataset: { action: "approve", itemId: "item-A" } }) } });
        fn({ target: { closest: () => ({ dataset: { action: "deny", itemId: "item-B" } }) } });
      }
      expect(decideCalls).toEqual([
        { itemId: "item-A", decision: "approve" },
        { itemId: "item-B", decision: "deny" },
      ]);
      // Item B succeeds first, then Item A fails
      resolveSecond(Response.json({ ok: true, itemId: "item-B", decision: "deny" }));
      await new Promise((r) => setTimeout(r, 10));
      rejectFirst(new Error("boom"));
      await new Promise((r) => setTimeout(r, 10));
      // Item A was rolled back to pending in Now, while Item B stayed denied and cleared to Done (not clobbered!)
      expect(root.innerHTML).toContain("Item A");
      expect(root.innerHTML).toContain('data-bucket-count="now">1</span>');
      expect(root.innerHTML).toContain('data-bucket-count="done">1</span>');
      for (const fn of clickFns) {
        fn({ target: { closest: () => ({ dataset: { action: "switch-focus-bucket", bucket: "done" } }) } });
      }
      expect(root.innerHTML).toContain('data-item-id="item-B"');
      expect(root.innerHTML).toContain('data-status="denied"');

      // P1-3: Memory form submission sends { op: "append_bullet", heading, bullet } and succeeds against real SQLite!
      const submitFns = listeners.submit ?? [];
      for (const fn of submitFns) {
        fn({
          preventDefault() {},
          target: {
            dataset: { form: "memory-patch", docKey: "profile/owner" },
            elements: {
              expectedRevision: { value: "1" },
              op: { value: "append_bullet" },
              heading: { value: "Preferences" },
              content: { value: "Prefer concise summaries" },
            },
          },
        });
      }
      await new Promise((r) => setTimeout(r, 20));
      const updatedDoc = memStore.get("profile", "owner");
      expect(updatedDoc?.revision).toBe("2");
      expect(updatedDoc?.text).toContain("Prefer concise summaries");

      app.destroy();
    } finally {
      (globalThis as any).window = prevWindow;
      db.close();
    }
  });
});

describe("Operator Auth Session (POST /auth/session) & Workbench 401 Unlock Flow", () => {
  test("POST /auth/session enforces method, same-origin, constant-time token check, sets HttpOnly cookie, and keeps GET / cookie-free", async () => {
    const db = new Database(":memory:");
    try {
      const handle = createOverloadV2WebHandler({ db, operatorToken: OPERATOR_TOKEN });

      const rootRes = await handle(new Request(`${ORIGIN}/`, { method: "GET" }));
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get("set-cookie")).toBeNull();

      expect((await handle(new Request(`${ORIGIN}/auth/session`, { method: "GET" }))).status).toBe(405);

      const noOrigin = await handle(
        new Request(`${ORIGIN}/auth/session`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: OPERATOR_TOKEN }),
        }),
      );
      expect(noOrigin.status).toBe(403);
      expect(noOrigin.headers.get("set-cookie")).toBeNull();

      const badOrigin = await handle(
        new Request(`${ORIGIN}/auth/session`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://evil.example" },
          body: JSON.stringify({ token: OPERATOR_TOKEN }),
        }),
      );
      expect(badOrigin.status).toBe(403);
      expect(badOrigin.headers.get("set-cookie")).toBeNull();

      const badToken = await handle(
        new Request(`${ORIGIN}/auth/session`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN },
          body: JSON.stringify({ token: "wrong-token" }),
        }),
      );
      expect(badToken.status).toBe(401);
      expect(badToken.headers.get("set-cookie")).toBeNull();

      const okRes = await handle(
        new Request(`${ORIGIN}/auth/session`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN },
          body: JSON.stringify({ token: OPERATOR_TOKEN }),
        }),
      );
      expect(okRes.status).toBe(200);
      const bodyText = await okRes.text();
      expect(JSON.parse(bodyText)).toEqual({ ok: true });
      expect(bodyText).not.toContain(OPERATOR_TOKEN);
      const cookie = okRes.headers.get("set-cookie") ?? "";
      expect(cookie).toContain(`${WEB_OPERATOR_COOKIE}=`);
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Max-Age=604800");

      const govRes = await handle(
        new Request(`${ORIGIN}/api/v2/governance`, {
          method: "GET",
          headers: { cookie: cookie.split(";")[0]! },
        }),
      );
      expect(govRes.status).toBe(200);
    } finally {
      db.close();
    }
  });

  test("bootWorkbench enters calm auth-gate on 401 governance load and unlocks straight into governance", async () => {
    const db = new Database(":memory:");
    const listeners: Record<string, Array<(ev: any) => void>> = {};
    const root = {
      innerHTML: "",
      addEventListener(type: string, fn: (ev: any) => void) {
        (listeners[type] ??= []).push(fn);
      },
      querySelector() {
        return null;
      },
    };
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = { addEventListener() {}, removeEventListener() {} };

    try {
      const handle = createOverloadV2WebHandler({ db, operatorToken: OPERATOR_TOKEN });
      let sessionCookie = "";
      const mockFetch = async (url: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        if (sessionCookie) headers.set("cookie", sessionCookie);
        if ((init.method ?? "GET").toUpperCase() !== "GET") headers.set("origin", ORIGIN);
        const res = await handle(new Request(new URL(url, ORIGIN).toString(), { ...init, headers }));
        const setCookie = res.headers.get("set-cookie");
        if (setCookie) sessionCookie = setCookie.split(";")[0]!;
        return res;
      };

      const app = bootWorkbench({
        root: root as any,
        search: "?focus=governance",
        fetchImpl: mockFetch as unknown as typeof fetch,
        eventSourceCtor: undefined,
      });
      await new Promise((r) => setTimeout(r, 20));

      expect(root.innerHTML).toContain('data-component="auth-gate"');
      expect(root.innerHTML).toContain('data-sse-status="locked"');
      expect(root.innerHTML).not.toContain('data-component="toast-bar"');

      // Wrong token stays locked with inline error
      for (const fn of listeners.submit ?? []) {
        await fn({
          preventDefault() {},
          target: { dataset: { form: "operator-auth" }, elements: { token: { value: "bad-token" } } },
        });
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(root.innerHTML).toContain('data-component="auth-gate"');
      expect(root.innerHTML).toContain('data-auth-error="true"');

      // Valid token unlocks and loads Governance directly
      for (const fn of listeners.submit ?? []) {
        await fn({
          preventDefault() {},
          target: { dataset: { form: "operator-auth" }, elements: { token: { value: OPERATOR_TOKEN } } },
        });
      }
      await new Promise((r) => setTimeout(r, 30));
      expect(root.innerHTML).not.toContain('data-component="auth-gate"');
      expect(root.innerHTML).toContain('data-view="governance"');
      expect(root.innerHTML).toContain('data-section="attention-breaker"');

      app.destroy();
    } finally {
      (globalThis as any).window = prevWindow;
      db.close();
    }
  });
});

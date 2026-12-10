import { describe, expect, test } from "bun:test";
import {
  createSelectionChipBus,
  createV2ApiClient,
  escapeHtml,
  SelectionChipBus,
  V2ApiError,
} from "../src/web/static/v2/api-client.js";
import {
  armOrConfirmFocusAction,
  createFocusState,
  FOCUS_CATEGORIES,
  handleFocusKey,
  needsTwoStepArm,
  reconcileArmedState,
  renderFocusView,
} from "../src/web/static/v2/views/focus.js";
import {
  captureTopicSelectionChip,
  renderTopicsView,
} from "../src/web/static/v2/views/topics.js";

describe("v2/api-client: escapeHtml XSS protection", () => {
  test("escapes all HTML special characters and attribute quotes", () => {
    const payload = `<script>alert("xss" & 'evil')</script><img src=x onerror="steal()">`;
    const escaped = escapeHtml(payload);
    expect(escaped).not.toContain("<script>");
    expect(escaped).not.toContain("<img");
    expect(escaped).toBe(
      "&lt;script&gt;alert(&quot;xss&quot; &amp; &#39;evil&#39;)&lt;/script&gt;&lt;img src=x onerror=&quot;steal()&quot;&gt;",
    );
  });

  test("handles null, undefined, and non-string primitives safely", () => {
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(42)).toBe("42");
    expect(escapeHtml(false)).toBe("false");
  });
});

describe("v2/api-client: createV2ApiClient & SSE", () => {
  test("routes memory, recall, selection, and takeover endpoints with proper HTTP methods and payloads", async () => {
    const calls: Array<{ url: string; method: string; body?: string; headers: Record<string, string> }> = [];
    const mockFetch = async (url: string, init: RequestInit = {}) => {
      calls.push({
        url,
        method: init.method || "GET",
        body: typeof init.body === "string" ? init.body : undefined,
        headers: (init.headers as Record<string, string>) || {},
      });
      return new Response(JSON.stringify({ ok: true, url }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = createV2ApiClient(mockFetch as unknown as typeof fetch, {
      baseUrl: "http://127.0.0.1:4100/",
      headers: { "X-Auth-Ticket": "tk-1" },
    });

    await client.patchMemory({ docKey: "topic:alpha", expectedRevision: "3", ops: [] });
    await client.listMemoryRevisions({ docKey: "topic:alpha", limit: 10 });
    await client.rollbackMemory({ docKey: "topic:alpha", targetRevision: "2" });
    await client.recallMessage({ messageId: "om_123", reason: "typo" });
    await client.listSelectionChips({ pane: "topics" });
    await client.saveSelectionChip({ id: "chip-1", text: "evidence" });
    await client.deleteSelectionChip("chip/1");
    await client.composeSelection({ chipIds: ["chip-1"], prompt: "summarize" });
    await client.getTakeoverState({ sessionId: "sess-1" });
    await client.startTakeover({ sessionId: "sess-1" });
    await client.sendTakeoverInput({ sessionId: "sess-1", text: "continue" });
    await client.releaseTakeover({ sessionId: "sess-1" });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST http://127.0.0.1:4100/api/v2/memory/patch",
      "GET http://127.0.0.1:4100/api/v2/memory/revisions?docKey=topic%3Aalpha&limit=10",
      "POST http://127.0.0.1:4100/api/v2/memory/rollback",
      "POST http://127.0.0.1:4100/api/v2/messages/recall",
      "GET http://127.0.0.1:4100/api/v2/selection/chips?pane=topics",
      "POST http://127.0.0.1:4100/api/v2/selection/chips",
      "DELETE http://127.0.0.1:4100/api/v2/selection/chips/chip%2F1",
      "POST http://127.0.0.1:4100/api/v2/selection/compose",
      "GET http://127.0.0.1:4100/api/v2/takeover/sessions?sessionId=sess-1",
      "POST http://127.0.0.1:4100/api/v2/takeover/sessions",
      "POST http://127.0.0.1:4100/api/v2/takeover/input",
      "DELETE http://127.0.0.1:4100/api/v2/takeover/sessions/sess-1",
    ]);
    expect(calls[0].headers["X-Auth-Ticket"]).toBe("tk-1");
    expect(calls[0].headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(calls[0].body!)).toEqual({ docKey: "topic:alpha", expectedRevision: "3", ops: [] });
  });

  test("throws structured V2ApiError on non-2xx responses", async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify({ code: "TOPIC_WRITE_LOCKED", error: "Topic is archived" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      });
    const client = createV2ApiClient(mockFetch as unknown as typeof fetch);

    await expect(client.patchMemory({ docKey: "topic:locked" })).rejects.toMatchObject({
      name: "V2ApiError",
      status: 409,
      code: "TOPIC_WRITE_LOCKED",
      message: "Topic is archived",
    });
    try {
      await client.patchMemory({ docKey: "topic:locked" });
    } catch (err) {
      expect(err).toBeInstanceOf(V2ApiError);
    }
  });

  test("subscribes to SSE events, parses JSON payloads, and cleans up on close()", () => {
    const listeners = new Map<string, Set<(ev: any) => void>>();
    let closed = false;
    let openedUrl = "";

    class FakeEventSource {
      constructor(url: string) {
        openedUrl = url;
      }
      addEventListener(type: string, fn: (ev: any) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      }
      removeEventListener(type: string, fn: (ev: any) => void) {
        listeners.get(type)?.delete(fn);
      }
      close() {
        closed = true;
      }
    }

    const received: Array<{ type: string; data: unknown }> = [];
    const client = createV2ApiClient(undefined, { eventSourceCtor: FakeEventSource });
    const sub = client.subscribeEvents({
      query: { ticket: "sse-1" },
      events: ["focus", "selection"],
      onEvent: (type, data) => received.push({ type, data }),
    });

    expect(openedUrl).toBe("/api/v2/events/stream?ticket=sse-1");
    for (const fn of listeners.get("focus") || []) {
      fn({ data: JSON.stringify({ pending: 3 }) });
    }
    for (const fn of listeners.get("selection") || []) {
      fn({ data: "raw-ping" });
    }

    expect(received).toEqual([
      { type: "focus", data: { pending: 3 } },
      { type: "selection", data: "raw-ping" },
    ]);

    sub.close();
    expect(closed).toBe(true);
    expect(listeners.get("focus")?.size).toBe(0);
  });
});

describe("v2/api-client: SelectionChipBus cross-pane synchronization", () => {
  test("broadcasts add, remove, sync, and clear across multiple pane subscribers", () => {
    const bus = createSelectionChipBus();
    expect(bus).toBeInstanceOf(SelectionChipBus);

    const paneEventsA: string[] = [];
    const paneEventsB: number[] = [];
    const unsubA = bus.subscribe((ev) => paneEventsA.push(`${ev.type}:${ev.chips.length}`));
    bus.subscribe((ev) => paneEventsB.push(ev.chips.length));

    const chip1 = bus.addChip({
      id: "c1",
      kind: "topic-evidence",
      label: "Release Gate",
      text: "Check rollback hash",
      sourcePane: "topics",
    });
    expect(chip1.mention).toBe('<mention kind="topic-evidence" id="c1">Release Gate</mention>');
    expect(bus.size).toBe(1);

    // Deduplicates by id (updates in place)
    bus.addChip({ id: "c1", kind: "topic-evidence", label: "Release Gate v2", text: "Updated" });
    expect(bus.size).toBe(1);
    expect(bus.toMentionTokens()).toEqual(['<mention kind="topic-evidence" id="c1">Release Gate v2</mention>']);

    unsubA();
    expect(bus.removeChip("c1")).toBe(true);
    expect(bus.removeChip("missing")).toBe(false);

    bus.syncFromServer([
      { id: "s1", label: "Memo 1", text: "A" },
      { id: "s2", label: "Memo 2", text: "B" },
    ]);
    expect(bus.size).toBe(2);

    bus.clear();
    expect(bus.size).toBe(0);

    expect(paneEventsA).toEqual(["add:1", "add:1"]);
    expect(paneEventsB).toEqual([1, 1, 0, 2, 0]);
  });
});

describe("v2/views/focus: keyboard workflow state machine & rendering", () => {
  const sampleItems = [
    {
      id: "up-1",
      kind: "upcoming",
      title: "18:00 站会提醒",
      summary: "同步发布窗口",
      dueAt: "2026-12-02T18:00:00+08:00",
      mode: "reminder",
    },
    {
      id: "gate-1",
      kind: "gate",
      title: "生产库迁移高危审批 <script>alert(1)</script>",
      summary: "DROP INDEX old_idx",
      riskLevel: "critical",
    },
    {
      id: "now-1",
      kind: "now",
      title: "Worker 挂起等待接管",
      summary: "等待人工确认凭证",
      pole: "B",
      sessionId: "sess-pole-b-9",
      waitingSince: "2026-12-02T16:40:00+08:00",
    },
  ];

  test("orders items by priority (gate -> now -> upcoming) and supports j/k/a/d/r/Enter/Escape", () => {
    let state = createFocusState(sampleItems);
    expect(state.items.map((i) => i.category)).toEqual([
      FOCUS_CATEGORIES.GATE,
      FOCUS_CATEGORIES.NOW,
      FOCUS_CATEGORIES.UPCOMING,
    ]);
    expect(state.activeIndex).toBe(0);

    // Move down with j, clamp at end, move up with k, clamp at 0
    state = handleFocusKey(state, "j");
    expect(state.activeIndex).toBe(1);
    state = handleFocusKey(state, "j");
    expect(state.activeIndex).toBe(2);
    state = handleFocusKey(state, "j");
    expect(state.activeIndex).toBe(2);
    state = handleFocusKey(state, "k");
    expect(state.activeIndex).toBe(1);
    state = handleFocusKey(state, "k");
    expect(state.activeIndex).toBe(0);
    state = handleFocusKey(state, "k");
    expect(state.activeIndex).toBe(0);

    // Open detail with Enter & close with Escape
    state = handleFocusKey(state, "Enter");
    expect(state.openedItemId).toBe("gate-1");
    state = handleFocusKey(state, "Escape");
    expect(state.openedItemId).toBeNull();

    // Batch decisions: approve gate-1 (auto-advances to now-1), deny now-1 (auto-advances to up-1), defer up-1
    const beforeApprove = state;
    state = handleFocusKey(state, "a");
    expect(beforeApprove.items[0].status).toBe("pending"); // immutable
    expect(state.items[0].status).toBe("approved");
    expect(state.activeIndex).toBe(1);

    state = handleFocusKey(state, "d");
    expect(state.items[1].status).toBe("denied");
    expect(state.activeIndex).toBe(2);

    state = handleFocusKey(state, "r");
    expect(state.items[2].status).toBe("deferred");
    expect(state.history.map((h) => `${h.itemId}:${h.decision}`)).toEqual([
      "gate-1:approved",
      "now-1:denied",
      "up-1:deferred",
    ]);
  });

  test("renders all 3 sections clearly, shows human-intervention label, detail drawer, and escapes XSS", () => {
    let state = createFocusState(sampleItems);
    state = handleFocusKey(state, "Enter");
    const html = renderFocusView(state);

    expect(html).toContain('data-section="gate"');
    expect(html).toContain('data-section="now"');
    expect(html).toContain('data-section="upcoming"');
    expect(html).toContain("待批高危门禁");
    expect(html).toContain("等待你介入");
    expect(html).toContain("刚性 UPCOMING 提醒");
    expect(html).toContain('data-item-id="gate-1"');
    expect(html).toContain('data-focused="true"');
    expect(html).toContain('data-focus-detail="gate-1"');
    expect(html).toContain("v2-focus-item__time");
    expect(html).toContain("2026-12-02 16:40");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("v2/views/topics: 3-pane rendering, INV-05 write-lock, Feishu anchors & chip capture", () => {
  const lockedTopic = {
    id: "topic-release-01",
    title: "Q4 发布收口 <img src=x onerror=alert(1)>",
    summary: "归档后禁止写入",
    feishuRootOmId: "om_99887766",
    feishuOmtId: "omt_11223344",
    allowAgentWrites: false,
    archived: true,
  };

  const openTopic = {
    id: "topic-active-02",
    title: "性能调优专项",
    summary: "进行中",
    allow_agent_writes: true,
  };

  const evidence = {
    schemaVersion: 1,
    signalId: "sig-404",
    chatId: "oc_chat_1",
    messageIds: ["om_99887766", "om_99887799"],
    title: "上线前风险摘录",
    summary: "数据库索引尚未完全预热",
    quotes: ['"latency p99 > 800ms" <script>bad()</script>'],
    sourceLinks: ["https://internal.example.com/runbook/42", "javascript:alert(1)"],
    capturedAt: "2026-12-02T16:30:00Z",
    truncated: true,
    envelopeDigest: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
  };

  test("renders 3 panes with Feishu om_/omt_ badges, INV-05 lock, timeline, and read-only EvidenceEnvelope", () => {
    const html = renderTopicsView({
      topics: [lockedTopic, openTopic],
      activeTopicId: lockedTopic.id,
      timeline: [
        { kind: "progress", actor: "worker-1", at: "16:10", body: "完成灰度放量 20%" },
        { kind: "return", actor: "feishu-bridge", at: "16:25", body: "收到飞书结论回流", feishuRef: "om_99887766" },
      ],
      evidence,
      selectedText: "latency p99 > 800ms",
      chips: [{ id: "chip-1" }],
    });

    // 3-pane structure
    expect(html).toContain('data-view="topics-3pane"');
    expect(html).toContain('data-pane="topics-list"');
    expect(html).toContain('data-pane="topics-timeline"');
    expect(html).toContain('data-pane="topics-evidence" data-readonly="true"');

    // Feishu anchors & INV-05 archive write-lock
    expect(html).toContain('data-feishu-anchor="om"');
    expect(html).toContain("om_99887766");
    expect(html).toContain('data-feishu-anchor="omt"');
    expect(html).toContain("omt_11223344");
    expect(html).toContain('data-write-lock="locked"');
    expect(html).toContain('data-allow-agent-writes="false"');
    expect(html).toContain("INV-05 归档写锁");
    expect(html).toContain('data-write-lock-banner="true"');
    expect(html).toContain('data-write-lock="open"');

    // Timeline + EvidenceEnvelope + one-click capture button
    expect(html).toContain("完成灰度放量 20%");
    expect(html).toContain("收到飞书结论回流");
    expect(html).toContain("EvidenceEnvelope 证据摘要");
    expect(html).toContain("abcdef0123456789");
    expect(html).toContain('data-action="capture-selection-chip"');
    expect(html).toContain('data-chip-count="1"');

    // XSS & unsafe URL neutralization
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>bad()");
    expect(html).not.toContain('href="javascript:alert(1)"');
    expect(html).toContain('href="https://internal.example.com/runbook/42"');
  });

  test("captureTopicSelectionChip builds <mention> chip and syncs into SelectionChipBus", () => {
    const bus = createSelectionChipBus();
    const events: string[] = [];
    bus.subscribe((ev) => events.push(ev.type));

    expect(captureTopicSelectionChip(lockedTopic, "   ")).toBeNull();

    const chip = captureTopicSelectionChip(lockedTopic, "  latency   p99 > 800ms  ", {
      envelope: evidence,
      bus,
    });
    expect(chip).not.toBeNull();
    expect(chip!.topicId).toBe("topic-release-01");
    expect(chip!.feishuRootOmId).toBe("om_99887766");
    expect(chip!.feishuOmtId).toBe("omt_11223344");
    expect(chip!.envelopeDigest).toBe(evidence.envelopeDigest);
    expect(chip!.mention).toContain('topic_id="topic-release-01"');
    expect(chip!.mention).toContain('om="om_99887766"');
    expect(chip!.mention).toContain('omt="omt_11223344"');
    expect(chip!.mention).toContain(">latency p99 &gt; 800ms</mention>");

    expect(bus.size).toBe(1);
    expect(events).toEqual(["add"]);
    expect(bus.toMentionTokens()).toEqual([chip!.mention]);
  });
});


import { bootWorkbench } from "../src/web/static/v2/boot.js";

describe("P0-1: Focus real submission via POST /api/v2/focus/decide + failure rollback", () => {
  test("api.decideFocusItem posts to /api/v2/focus/decide and api.getMetrics queries /api/v2/metrics", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const mockFetch = async (url: string, init: RequestInit = {}) => {
      calls.push({
        url,
        method: init.method || "GET",
        body: typeof init.body === "string" ? init.body : undefined,
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const client = createV2ApiClient(mockFetch as unknown as typeof fetch, { baseUrl: "http://127.0.0.1:4173" });
    await client.decideFocusItem({ itemId: "gate-1", decision: "approve" });
    await client.getMetrics();
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:4173/api/v2/focus/decide",
        method: "POST",
        body: JSON.stringify({ itemId: "gate-1", decision: "approve" }),
      },
      {
        url: "http://127.0.0.1:4173/api/v2/metrics",
        method: "GET",
        body: undefined,
      },
    ]);
  });

  test("bootWorkbench click & keyboard triage submit POST /api/v2/focus/decide, refresh on success, and rollback on failure", async () => {
    const clickListeners: Array<(ev: any) => void> = [];
    const keyListeners: Array<(ev: any) => void> = [];
    const fakeRoot = {
      innerHTML: "",
      addEventListener(type: string, fn: (ev: any) => void) {
        if (type === "click") clickListeners.push(fn);
      },
      querySelector() {
        return null;
      },
    };
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = {
      addEventListener(type: string, fn: (ev: any) => void) {
        if (type === "keydown") keyListeners.push(fn);
      },
    };

    try {
      let focusItems = [
        { id: "gate-101", category: "gate", title: "Deploy Prod", summary: "Confirm release", status: "pending" },
        { id: "gate-102", category: "gate", title: "Drop Temp Table", summary: "Cleanup", status: "pending" },
      ];
      let failNextDecide = false;
      const decideCalls: Array<{ itemId: string; decision: string }> = [];

      const mockFetch = async (url: string, init: RequestInit = {}) => {
        const method = init.method || "GET";
        if (method === "GET" && url.includes("/api/v2/selection/chips")) {
          return new Response(JSON.stringify({ ok: true, chips: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (method === "GET" && url.includes("/api/v2/focus")) {
          return new Response(JSON.stringify({ ok: true, items: focusItems }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (method === "POST" && url.includes("/api/v2/focus/decide")) {
          const body = JSON.parse(String(init.body || "{}")) as { itemId: string; decision: string };
          decideCalls.push(body);
          if (failNextDecide) {
            return new Response(JSON.stringify({ ok: false, error: "stale_gate_epoch" }), {
              status: 409,
              headers: { "content-type": "application/json" },
            });
          }
          focusItems = focusItems.map((it) =>
            it.id === body.itemId ? { ...it, status: body.decision === "approve" ? "approved" : "denied" } : it,
          );
          return new Response(JSON.stringify({ ok: true, itemId: body.itemId, decision: body.decision }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      const wb = bootWorkbench({
        root: fakeRoot as any,
        search: "?focus=focus",
        fetchImpl: mockFetch as unknown as typeof fetch,
        eventSourceCtor: undefined,
      });
      await wb.refreshPane("focus");
      expect(fakeRoot.innerHTML).toContain("gate-101");

      // 1) Click approve on high-risk gate-101 -> 1st click arms (0 POSTs), 2nd click submits POST /api/v2/focus/decide + refresh
      const fakeTarget = {
        dataset: { action: "approve", itemId: "gate-101" },
        closest(sel: string) {
          return sel.includes("[data-action]") ? fakeTarget : null;
        },
      };
      clickListeners[0]!({ target: fakeTarget });
      await new Promise((r) => setTimeout(r, 10));
      expect(decideCalls).toEqual([]);
      expect(fakeRoot.innerHTML).toContain('data-armed="true"');

      clickListeners[0]!({ target: fakeTarget });
      await new Promise((r) => setTimeout(r, 20));
      expect(decideCalls).toEqual([{ itemId: "gate-101", decision: "approve" }]);
      // Approved item automatically clears from Now into Done bucket (AGENTS.md Principle 8)
      expect(fakeRoot.innerHTML).toContain('data-bucket-count="done">1</span>');
      const doneBtn = {
        dataset: { action: "switch-focus-bucket", bucket: "done" },
        closest(sel: string) {
          return sel.includes("[data-action]") ? doneBtn : null;
        },
      };
      clickListeners[0]!({ target: doneBtn });
      expect(fakeRoot.innerHTML).toContain('data-item-id="gate-101" data-category="gate" data-status="approved"');
      const nowBtn = {
        dataset: { action: "switch-focus-bucket", bucket: "now" },
        closest(sel: string) {
          return sel.includes("[data-action]") ? nowBtn : null;
        },
      };
      clickListeners[0]!({ target: nowBtn });

      // 2) Keyboard 'd' on gate-102 (now focused at top of Now) fails -> rollback status to pending & display error alert
      failNextDecide = true;
      keyListeners[0]!({ key: "d", target: {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(decideCalls).toEqual([
        { itemId: "gate-101", decision: "approve" },
        { itemId: "gate-102", decision: "deny" },
      ]);
      expect(fakeRoot.innerHTML).toContain('data-focus-error="true"');
      expect(fakeRoot.innerHTML).toContain("stale_gate_epoch");
      expect(fakeRoot.innerHTML).toContain('data-item-id="gate-102" data-category="gate" data-status="pending"');
      wb.destroy();
    } finally {
      (globalThis as any).window = prevWindow;
    }
  });

  test("P0 guardrails: two-step arm, digest-refresh invalidation, unknown block, and Now/Inbox/Done buckets", () => {
    const state = createFocusState([
      {
        id: "g-high",
        kind: "gate",
        title: "外发群公告",
        whyOwner: "outward",
        riskLevel: "high",
        owner: "master",
        impact: "对全员可见且不可撤回",
        recommendation: "approve",
        targetDigest: "sha256:aaa",
      },
      {
        id: "g-unk",
        kind: "gate",
        title: "存疑外发",
        effectState: "unknown",
        targetDigest: "sha256:unk",
      },
      {
        id: "now-live",
        kind: "now",
        title: "auth-401 活阻塞",
        sessionId: "sess-live-1",
        overlapWarning: { workId: "work-9", title: "auth-401 修复" },
      },
      {
        id: "inb-1",
        kind: "gate",
        title: "延后审批",
        status: "deferred",
      },
      {
        id: "done-1",
        kind: "gate",
        title: "已归档外发",
        status: "approved",
        externalMessageId: "om_999",
      },
    ]);

    expect(needsTwoStepArm(state.items.find((i) => i.id === "g-high"))).toBe(true);
    expect(needsTwoStepArm(state.items.find((i) => i.id === "g-unk"))).toBe(false);

    // Unknown blocks approve
    const unkRes = armOrConfirmFocusAction(state, "g-unk", "approve");
    expect(unkRes.status).toBe("blocked_unknown");

    // 1st approve arms, digest change invalidates arm, matching 2nd approve confirms
    const armed = armOrConfirmFocusAction(state, "g-high", "approve");
    expect(armed.status).toBe("armed");
    const staleCheck = reconcileArmedState(armed.state.armedAction, [
      { ...state.items.find((i) => i.id === "g-high")!, targetDigest: "sha256:bbb" },
    ]);
    expect(staleCheck.invalidated).toBe(true);
    expect(staleCheck.armedAction).toBeNull();
    const confirmed = armOrConfirmFocusAction(armed.state, "g-high", "approve");
    expect(confirmed.status).toBe("confirmed");

    // Render Now (has direct terminal jump, unknown warning, overlap warning, 4-stage ladder)
    const nowHtml = renderFocusView(armed.state);
    expect(nowHtml).toContain('data-bucket="now"');
    expect(nowHtml).toContain('data-bucket="inbox"');
    expect(nowHtml).toContain('data-bucket="done"');
    expect(nowHtml).toContain('data-action="jump-session"');
    expect(nowHtml).toContain('data-effect-unknown="true"');
    expect(nowHtml).toContain('data-plan-overlap="work-9"');
    expect(nowHtml).toContain("v2-focus-ladder");
    expect(nowHtml).toContain("v2-btn--danger-arm");

    // Render Inbox & Done buckets
    const inboxHtml = renderFocusView(createFocusState(state.items, { activeBucket: "inbox" }));
    expect(inboxHtml).toContain('data-active-bucket="inbox"');
    expect(inboxHtml).toContain("延后审批");
    const doneHtml = renderFocusView(createFocusState(state.items, { activeBucket: "done" }));
    expect(doneHtml).toContain('data-active-bucket="done"');
    expect(doneHtml).toContain("已归档外发");
    expect(doneHtml).toContain("撤回外发");
  });
});

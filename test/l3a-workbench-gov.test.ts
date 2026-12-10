import { describe, expect, test } from "bun:test";
import {
  computeLineDiff,
  MEMORY_PATCH_OPS,
  MEMORY_REVISION_LIMIT,
  renderMemoryView,
  utf8ByteLength,
} from "../src/web/static/v2/views/memory.js";
import {
  QUIET_HOURS_WINDOW,
  renderGovernanceView,
  sanitizeTakeoverUrl,
} from "../src/web/static/v2/views/governance.js";
import {
  createWorkbenchShellState,
  renderSelectionChipTray,
  renderWorkbenchShell,
  resolveDeepLinkFocus,
  WORKBENCH_TABS,
} from "../src/web/static/v2/shell.js";

describe("v2/shell: 5-tab workbench shell & ?focus= deep-link routing", () => {
  test("defines strictly 5 tabs (focus, topics, memory, governance, plugins)", () => {
    expect(WORKBENCH_TABS).toEqual(["focus", "topics", "memory", "governance", "plugins"]);
    expect(WORKBENCH_TABS.length).toBe(5);
    expect(Object.isFrozen(WORKBENCH_TABS)).toBe(true);
  });

  test("resolves /auth/exchange ?focus=... deep links and aliases accurately", () => {
    expect(resolveDeepLinkFocus("?focus=memory")).toEqual({
      tab: "memory",
      targetId: null,
      rawFocus: "memory",
      matched: true,
    });
    expect(resolveDeepLinkFocus("?focus=topics:topic-release-01")).toEqual({
      tab: "topics",
      targetId: "topic-release-01",
      rawFocus: "topics:topic-release-01",
      matched: true,
    });
    expect(resolveDeepLinkFocus("/auth/exchange?ticket=abc&focus=recall:om_8899")).toEqual({
      tab: "governance",
      targetId: "om_8899",
      rawFocus: "recall:om_8899",
      matched: true,
    });
    expect(resolveDeepLinkFocus("#focus=takeover&target=sess-1")).toEqual({
      tab: "governance",
      targetId: "sess-1",
      rawFocus: "takeover",
      matched: true,
    });
    expect(resolveDeepLinkFocus("?focus=gate:approval-7")).toEqual({
      tab: "focus",
      targetId: "approval-7",
      rawFocus: "gate:approval-7",
      matched: true,
    });
    expect(resolveDeepLinkFocus("?focus=unknown-item-9")).toEqual({
      tab: "focus",
      targetId: "unknown-item-9",
      rawFocus: "unknown-item-9",
      matched: false,
    });
  });

  test("renders 4-tab shell, top chip tray, and escapes XSS in chip labels and targetId", () => {
    const state = createWorkbenchShellState("?focus=governance:sess<script>1</script>", {
      badges: { focus: 2, governance: 1 },
      chips: [
        {
          id: "chip-1",
          kind: "topic-evidence",
          label: `Release <img src=x onerror=alert(1)>`,
          text: "p99 latency spike",
        },
      ],
    });
    expect(state.activeTab).toBe("governance");

    const html = renderWorkbenchShell(state, `<div data-stub="gov-body">ok</div>`);
    expect(html).toContain('data-tab-count="5"');
    expect(html).toContain('data-active-tab="governance"');
    expect(html).toContain('data-tab="focus"');
    expect(html).toContain('data-tab="topics"');
    expect(html).toContain('data-tab="memory"');
    expect(html).toContain('data-tab="governance" aria-selected="true"');
    expect(html).toContain('data-tab="plugins"');
    expect(html).toContain('data-component="selection-chip-tray" data-chip-count="1"');
    expect(html).toContain('data-stub="gov-body"');
    expect(html).not.toContain("<script>1</script>");
    expect(html).not.toContain("<img src=x");

    const emptyTray = renderSelectionChipTray([]);
    expect(emptyTray).toContain('data-chip-count="0"');
  });
});

describe("v2/views/memory: computeLineDiff, CAS 409 conflict & 20-revision rollback", () => {
  test("computes accurate side-by-side line diff with equal, changed, added, and removed rows", () => {
    const oldText = ["line-1", "old-line-2", "line-3", "removed-line-4"].join("\n");
    const newText = ["line-1", "new-line-2", "added-line-2b", "line-3"].join("\n");

    const diff = computeLineDiff(oldText, newText);
    expect(diff.stats).toEqual({ added: 2, removed: 2, unchanged: 2 });
    expect(diff.rows).toEqual([
      { kind: "equal", leftLineNo: 1, leftText: "line-1", rightLineNo: 1, rightText: "line-1" },
      { kind: "changed", leftLineNo: 2, leftText: "old-line-2", rightLineNo: 2, rightText: "new-line-2" },
      { kind: "added", leftLineNo: null, leftText: "", rightLineNo: 3, rightText: "added-line-2b" },
      { kind: "equal", leftLineNo: 3, leftText: "line-3", rightLineNo: 4, rightText: "line-3" },
      { kind: "removed", leftLineNo: 4, leftText: "removed-line-4", rightLineNo: null, rightText: "" },
    ]);
  });

  test("renders rN badge, UTF-8 byte progress, patch ops, 409 CAS conflict, 20-rev cap, and escapes XSS", () => {
    const revisions = Array.from({ length: 25 }, (_, i) => ({
      revision: 25 - i,
      actor: i === 0 ? "user" : "agent",
      updatedAt: `2026-12-02T16:${String(59 - i).padStart(2, "0")}:00Z`,
      summary: i === 0 ? `更新偏好 <script>evil()</script>` : `修订 ${25 - i}`,
      content: `# Memory v${25 - i}\n- 中文测试`,
      bytes: utf8ByteLength(`# Memory v${25 - i}\n- 中文测试`),
    }));

    const html = renderMemoryView({
      docKey: "user",
      revision: 25,
      content: "# Memory v25\n- 中文测试\n- <b>escaped</b>",
      maxBytes: 1024,
      revisions,
      conflict: {
        expectedRevision: 24,
        actualRevision: 25,
        message: "Revision mismatch",
        serverContent: "alpha\nserver-line",
        localContent: "alpha\nlocal-draft",
      },
    });

    expect(MEMORY_PATCH_OPS).toEqual(["append_bullet", "replace_bullet", "upsert_section"]);
    expect(MEMORY_REVISION_LIMIT).toBe(20);

    // Revision badge & UTF-8 progress meter
    expect(html).toContain('data-current-revision="r25"');
    expect(html).toContain("UTF-8 占用:");
    expect(html).toContain("<progress");

    // Patch operator options
    expect(html).toContain('value="append_bullet"');
    expect(html).toContain('value="replace_bullet"');
    expect(html).toContain('value="upsert_section"');

    // 409 CAS conflict alert + side-by-side diff
    expect(html).toContain('data-cas-conflict="true" data-http-status="409"');
    expect(html).toContain("r24");
    expect(html).toContain("r25");
    expect(html).toContain("server-line");
    expect(html).toContain("local-draft");

    // Capped at 20 revisions + rollback buttons
    expect(html).toContain('data-revision-count="20"');
    expect(html).toContain('data-action="rollback-revision" data-target-revision="24"');
    expect(html).not.toContain('data-target-revision="5"');

    // XSS protection
    expect(html).not.toContain("<script>evil()</script>");
    expect(html).toContain("&lt;script&gt;evil()&lt;/script&gt;");
    expect(html).not.toContain("<b>escaped</b>");
  });
});

describe("v2/views/governance: recall table, breaker status & zero-credential noVNC takeover", () => {
  test("sanitizeTakeoverUrl allows only 127.0.0.1/localhost/relative handles and strips secrets", () => {
    expect(
      sanitizeTakeoverUrl("http://127.0.0.1:6080/vnc/handle-abc?token=SECRET123&view=1&password=pw"),
    ).toBe("http://127.0.0.1:6080/vnc/handle-abc?view=1");
    expect(sanitizeTakeoverUrl("http://admin:hunter2@127.0.0.1:6080/vnc/h1")).toBe(
      "http://127.0.0.1:6080/vnc/h1",
    );
    expect(sanitizeTakeoverUrl("/takeover/opaque-9?secret=nope&mode=rw")).toBe(
      "/takeover/opaque-9?mode=rw",
    );
    expect(sanitizeTakeoverUrl("https://evil.example.com/vnc/h1")).toBeNull();
    expect(sanitizeTakeoverUrl("javascript:alert(1)")).toBeNull();
  });

  test("renders unknown zero-replay warning, recall buttons, 5 breaker gates, and leaks ZERO credentials", () => {
    const html = renderGovernanceView({
      receipts: [
        {
          externalMessageId: "om_unknown_01",
          effectState: "unknown",
          channel: "feishu",
          summary: "发送超时 <img src=x onerror=alert(1)>",
          sentAt: "2026-12-02T16:50:00+08:00",
        },
        {
          externalMessageId: "om_recalled_02",
          effectState: "recalled",
          channel: "feishu",
          summary: "已撤回的旧播报",
        },
      ],
      breaker: {
        quietHoursActive: true,
        pendingGateCount: 4,
        pendingGateLimit: 3,
        dailyElasticSentCount: 5,
        dailyQuota: 6,
      },
      takeoverSessions: [
        {
          sessionId: "sess-novnc-1",
          title: "飞书登录态接管",
          status: "active",
          handleUrl: "http://127.0.0.1:6080/takeover/opaque-handle-77?token=SUPER_SECRET_TOKEN&password=VNC_PASS_999",
          // Deliberately inject sensitive fields that MUST NEVER appear in HTML output
          password: "RAW_PASSWORD_MUST_NOT_LEAK",
          vncPassword: "VNC_RAW_PASSWORD_123",
          token: "BEARER_TOKEN_LEAK_TEST",
          secret: "TOP_SECRET_VALUE",
          cookie: "sessionid=COOKIE_LEAK_TEST",
        },
      ],
    });

    // Outbound receipts + unknown red zero-replay warning + recall button
    expect(html).toContain('data-external-message-id="om_unknown_01"');
    expect(html).toContain('data-effect-state="unknown"');
    expect(html).toContain('data-effect-warning="unknown-no-replay"');
    expect(html).toContain("严禁自动或手动重放");
    expect(html).toContain('data-action="recall-message" data-external-message-id="om_unknown_01"');
    expect(html).toContain('data-external-message-id="om_recalled_02" disabled');

    // 5-stage attention breaker status
    expect(html).toContain(`data-quiet-hours="${QUIET_HOURS_WINDOW}"`);
    expect(html).toContain("22:30–08:30");
    expect(html).toContain('data-gate-id="gate1_rigid_upcoming_bypass"');
    expect(html).toContain('data-gate-id="gate2_quiet_hours" data-outcome="defer"');
    expect(html).toContain('data-gate-id="gate3_pending_gate_backpressure" data-outcome="defer"');
    expect(html).toContain('data-gate-id="gate4_daily_budget_interval" data-outcome="pass"');
    expect(html).toContain('data-gate-id="gate5_dedup_cooldown"');

    // Safe 127.0.0.1 noVNC opaque handle & ZERO credential leakage
    expect(html).toContain('href="http://127.0.0.1:6080/takeover/opaque-handle-77"');
    expect(html).not.toContain("SUPER_SECRET_TOKEN");
    expect(html).not.toContain("VNC_PASS_999");
    expect(html).not.toContain("RAW_PASSWORD_MUST_NOT_LEAK");
    expect(html).not.toContain("VNC_RAW_PASSWORD_123");
    expect(html).not.toContain("BEARER_TOKEN_LEAK_TEST");
    expect(html).not.toContain("TOP_SECRET_VALUE");
    expect(html).not.toContain("COOKIE_LEAK_TEST");

    // XSS protection
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});


describe("P2-4: Governance P.195 Health Telemetry Dashboard rendering", () => {
  test("renders P.195 north-star ratio, 4 core health targets, escapes XSS, and leaks zero Q1-Q5", () => {
    const html = renderGovernanceView({
      receipts: [],
      breaker: {},
      takeoverSessions: [],
      metrics: {
        spec: "P.195",
        northStar: { completedTopicsCount: 36, humanInterruptCount: 6, autonomyRatio: 6 },
        medianDecisionLatencySec: 4.2,
        feishuZeroWebJumpRate: 0.96,
        unknownEffectCount: 0,
        recalledCount: 1,
        indicators: {
          noiseFoldingRate: { rate: 0.97, target: 0.96, detail: "已折叠 97/100 <script>x</script>" },
          feishuInlineClosureRate: { rate: 0.88, target: 0.85, detail: "飞书原位 22/25" },
          postApprovalSuccessRate: { rate: 0.99, target: 0.98, detail: "续跑成功 99/100" },
          verifiableReceiptRate: { rate: 1.0, target: 1.0, detail: "回执核验 25/25" },
        },
      },
    });
    expect(html).toContain('data-section="health-metrics" data-spec="P.195"');
    expect(html).toContain("北极星 6x");
    expect(html).toContain("4.2s");
    expect(html).toContain('data-metric-key="noiseFoldingRate" data-met="true"');
    expect(html).toContain('data-metric-key="verifiableReceiptRate" data-met="true"');
    expect(html).not.toContain("<script>x</script>");
    expect(html).not.toMatch(/\bQ[1-5]\b/);
  });
});

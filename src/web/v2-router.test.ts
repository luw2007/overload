import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createOverloadV2WebHandler } from "./server";
import { buildWorkbenchPath, parseWorkbenchRoute, syncBrowserUrl } from "./static/v2/router.js";

describe("v2/router: canonical path parsing & serialization", () => {
  test("round-trips every Workbench tab, target, subview, and filter losslessly", () => {
    const cases: Array<{
      path: string;
      search?: string;
      expectRoute: Partial<ReturnType<typeof parseWorkbenchRoute>>;
      rebuilt: string;
    }> = [
      {
        path: "/focus",
        expectRoute: { tab: "focus", targetId: null },
        rebuilt: "/focus",
      },
      {
        path: "/focus/task%3Aabc-1",
        expectRoute: { tab: "focus", targetId: "task:abc-1", focusBucket: "now" },
        rebuilt: "/focus/task%3Aabc-1",
      },
      {
        path: "/inbox",
        expectRoute: { tab: "focus", targetId: null, focusBucket: "inbox" },
        rebuilt: "/inbox",
      },
      {
        path: "/done/att-9",
        expectRoute: { tab: "focus", targetId: "att-9", focusBucket: "done" },
        rebuilt: "/done/att-9",
      },
      {
        path: "/topics/work-42/tasks",
        search: "?kind=work",
        expectRoute: { tab: "topics", targetId: "work-42", workSubView: "tasks", workFilter: "work" },
        rebuilt: "/topics/work-42/tasks?kind=work",
      },
      {
        path: "/works/work-42/sessions",
        expectRoute: { tab: "topics", targetId: "work-42", workSubView: "sessions", workFilter: "all" },
        rebuilt: "/topics/work-42/sessions",
      },
      {
        path: "/memory/topics/arch-doc",
        expectRoute: { tab: "memory", targetId: "topics/arch-doc" },
        rebuilt: "/memory/topics/arch-doc",
      },
      {
        path: "/governance/fabric",
        expectRoute: { tab: "governance", governanceFilter: "fabric" },
        rebuilt: "/governance/fabric",
      },
      {
        path: "/plugins/x-radar/processes",
        expectRoute: { tab: "plugins", pluginId: "x-radar", pluginSubtab: "processes" },
        rebuilt: "/plugins/x-radar/processes",
      },
      {
        path: "/plugins/x-radar/pages/feed",
        expectRoute: { tab: "plugins", pluginId: "x-radar", pluginSubtab: "pages", pluginPageId: "feed" },
        rebuilt: "/plugins/x-radar/pages/feed",
      },
    ];

    for (const c of cases) {
      const parsed = parseWorkbenchRoute(c.path, c.search ?? "");
      expect(parsed).toMatchObject(c.expectRoute);
      const built = buildWorkbenchPath({
        activeTab: parsed.tab,
        activeTargetId: parsed.targetId,
        openedFocusId: parsed.tab === "focus" ? parsed.targetId : null,
        focusBucket: parsed.focusBucket,
        workSubView: parsed.workSubView,
        workFilter: parsed.workFilter,
        memoryDocKey: parsed.tab === "memory" ? parsed.targetId : null,
        governanceFilter: parsed.governanceFilter,
        pluginId: parsed.pluginId,
        pluginSubtab: parsed.pluginSubtab,
        pluginPageId: parsed.pluginPageId,
      });
      expect(built).toBe(c.rebuilt);
    }
  });

  test("preserves backwards compatibility with legacy /?focus=... deep links", () => {
    const parsed = parseWorkbenchRoute("/", "?focus=topics:my-topic-1");
    expect(parsed.tab).toBe("topics");
    expect(parsed.targetId).toBe("my-topic-1");
    expect(parsed.source).toBe("query");
  });

  test("syncBrowserUrl invokes pushState/replaceState only when URL actually changes", () => {
    const calls: Array<{ op: string; url: string }> = [];
    const mockHistory = {
      pushState: (_s: unknown, _t: string, url: string) => calls.push({ op: "push", url }),
      replaceState: (_s: unknown, _t: string, url: string) => calls.push({ op: "replace", url }),
    };

    syncBrowserUrl(
      { activeTab: "topics", activeTargetId: "w-1", workSubView: "conversations" },
      { push: true, historyImpl: mockHistory, locationImpl: { pathname: "/focus", search: "" } },
    );
    // No-op when URL already matches
    syncBrowserUrl(
      { activeTab: "topics", activeTargetId: "w-1", workSubView: "conversations" },
      { push: true, historyImpl: mockHistory, locationImpl: { pathname: "/topics/w-1/conversations", search: "" } },
    );
    syncBrowserUrl(
      { activeTab: "governance", governanceFilter: "fabric" },
      { push: false, historyImpl: mockHistory, locationImpl: { pathname: "/governance", search: "" } },
    );

    expect(calls).toEqual([
      { op: "push", url: "/topics/w-1/conversations" },
      { op: "replace", url: "/governance/fabric" },
    ]);
  });
});

describe("v2/server: SPA path fallback and plugin sidecar isolation", () => {
  test("serves index.html without Set-Cookie for all workbench paths while preserving /plugins/:id/sidecar/*", async () => {
    const db = new Database(":memory:");
    try {
      const handler = createOverloadV2WebHandler({ db, operatorToken: "test-token" });
      for (const path of [
        "/focus/att-1",
        "/now",
        "/inbox",
        "/done",
        "/topics/w-1/tasks",
        "/works/w-1",
        "/memory/profile/owner",
        "/governance/fabric",
        "/plugins",
        "/plugins/radar/pages/home",
      ]) {
        const res = await handler(new Request(`http://127.0.0.1:4173${path}`, { method: "GET" }));
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(res.headers.get("set-cookie")).toBeNull();
      }

      // Sidecar paths must NOT be hijacked by SPA HTML fallback; they must still hit plugin auth guard
      const sidecarRes = await handler(
        new Request("http://127.0.0.1:4173/plugins/radar/sidecar/index.html", { method: "GET" }),
      );
      expect(sidecarRes.status).toBe(401);
    } finally {
      db.close();
    }
  });
});

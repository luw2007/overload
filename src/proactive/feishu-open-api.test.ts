import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearFeishuTokenCache,
  createFeishuTask,
  fetchFeishuCalendarAgenda,
  fetchFeishuMailMessages,
  fetchFeishuRecentMessages,
  hasFeishuApiCredentials,
} from "./feishu-open-api";
import {
  formatFeishuCalendarTime,
  parseCalendarSignals,
  parseDocumentSignals,
  parseMailSignals,
  parseMessageSignals,
} from "./collect";
import { executeProactiveAction } from "./actions";
import { parseLarkUrl } from "./evidence-broker";
import { loadProactiveConfig, resolveControlDbPath, type Approval } from "./types";
import { payloadDigest, type ProactiveStore } from "./store";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFeishuJson(dir: string, payload: Record<string, unknown>): string {
  const filePath = join(dir, "feishu.json");
  writeFileSync(filePath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  return filePath;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  clearFeishuTokenCache();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("P0-4 & P1-7: Feishu Open API protocol, caching, OAuth refresh, and uncertain protection", () => {
  test("calendar resolves primary calendar_id via POST /calendar/v4/calendars/primary before fetching events, and parses start_time without [object Object]", async () => {
    const dir = makeTempDir("feishu-cal-");
    writeFeishuJson(dir, {
      appId: "cli_test_cal",
      appSecret: "sec_test_cal",
      ownerOpenId: "ou_owner",
      oauth: {
        userAccessToken: "u_valid_token",
        expiresAt: Date.now() + 3600_000,
      },
    });

    const calls: Array<{ url: string; method: string }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ url, method });

      if (url.endsWith("/calendar/v4/calendars/primary") && method === "POST") {
        return jsonResponse({
          code: 0,
          data: {
            calendars: [
              {
                calendar: { calendar_id: "feishu.cn_primary_123@group.calendar.feishu.cn" },
                user_id: "ou_owner",
              },
            ],
          },
        });
      }
      if (url.includes("/calendar/v4/calendars/feishu.cn_primary_123%40group.calendar.feishu.cn/events")) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                event_id: "ev_1",
                summary: "Weekly Sync",
                start_time: { timestamp: "1733198400", time_zone: "Asia/Shanghai" },
                end_time: { timestamp: "1733202000", time_zone: "Asia/Shanghai" },
                rsvp_status: "needs_action",
              },
              {
                event_id: "ev_2",
                summary: "Company Holiday",
                start_time: { date: "2026-12-04" },
                end_time: { date: "2026-12-05" },
              },
            ],
          },
        });
      }
      return jsonResponse({ code: 404, msg: `unexpected ${method} ${url}` }, 404);
    }) as typeof fetch;

    const res = await fetchFeishuCalendarAgenda({
      stateDir: dir,
      startSec: 1733190000,
      endSec: 1733290000,
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(true);
    expect(calls.length).toBe(2);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toContain("/calendar/v4/calendars/primary");
    expect(calls[1]!.url).not.toContain("/calendars/primary/events");
    expect(calls[1]!.url).toContain("/calendars/feishu.cn_primary_123%40group.calendar.feishu.cn/events");

    const parsed = parseCalendarSignals(res.data?.items ?? []);
    expect(parsed.summary.ok).toBe(true);
    expect(parsed.items.length).toBe(2);
    expect(parsed.items[0]!.summary).not.toContain("[object Object]");
    expect(parsed.items[0]!.summary).toContain("Asia/Shanghai");
    expect(parsed.items[0]!.occurredAt).toBe(new Date(1733198400 * 1000).toISOString());
    expect(parsed.items[0]!.urgent).toBe(true);
    expect(parsed.items[1]!.occurredAt).toBe("2026-12-04");
    expect(parsed.items[1]!.summary).toContain("2026-12-04 ~ 2026-12-05");
    expect(formatFeishuCalendarTime({ unknown: 1 })).toBe("");
  });

  test("messages resolves string IDs from POST /search/v2/message into structured objects with partial failure fallback", async () => {
    const dir = makeTempDir("feishu-msg-");
    writeFeishuJson(dir, {
      appId: "cli_test_msg",
      appSecret: "sec_test_msg",
      ownerOpenId: "ou_owner",
      oauth: {
        userAccessToken: "u_msg_token",
        expiresAt: Date.now() + 3600_000,
      },
    });

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url.includes("/search/v2/message") && method === "POST") {
        return jsonResponse({
          code: 0,
          data: { items: ["om_ok_1", "om_fail_2", "om_ok_3"] },
        });
      }
      if (url.endsWith("/im/v1/messages/om_ok_1")) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: "om_ok_1",
                chat_id: "oc_chat_1",
                create_time: "1733198400000",
                sender: { id: "ou_alice", sender_type: "user" },
                body: { content: JSON.stringify({ text: "P0 线上告警请立即查看" }) },
              },
            ],
          },
        });
      }
      if (url.endsWith("/im/v1/messages/om_fail_2")) {
        return jsonResponse({ code: 230001, msg: "no permission" }, 403);
      }
      if (url.endsWith("/im/v1/messages/om_ok_3")) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                message_id: "om_ok_3",
                chat_id: "oc_chat_2",
                body: { content: JSON.stringify({ text: "普通同步消息" }) },
              },
            ],
          },
        });
      }
      return jsonResponse({ code: 404, msg: "not found" }, 404);
    }) as typeof fetch;

    const res = await fetchFeishuRecentMessages({
      stateDir: dir,
      startSec: 1733190000,
      endSec: 1733200000,
      maxDetails: 2,
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(true);
    // Bounded by maxDetails=2
    expect(res.data?.messages?.length).toBe(2);
    expect(res.data?.messages?.[0]?.message_id).toBe("om_ok_1");
    expect(res.data?.messages?.[1]).toEqual({ message_id: "om_fail_2" });

    const signals = parseMessageSignals(res.data?.messages ?? []);
    expect(signals.items.length).toBe(2);
    expect(signals.items[0]!.urgent).toBe(true);
    expect(signals.items[0]!.summary).toContain("P0 线上告警");
    expect(signals.items[0]!.title).toContain("ou_alice");
    expect(signals.items[1]!.id).toBe("msg:om_fail_2");
    expect(signals.items[1]!.summary).toContain("om_fail_2");
  });

  test("mail resolves string IDs from GET /mail/v1/user_mailboxes/me/messages into structured objects with fallback", async () => {
    const dir = makeTempDir("feishu-mail-");
    writeFeishuJson(dir, {
      appId: "cli_test_mail",
      appSecret: "sec_test_mail",
      ownerOpenId: "ou_owner",
      oauth: {
        userAccessToken: "u_mail_token",
        expiresAt: Date.now() + 3600_000,
      },
    });

    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/mail/v1/user_mailboxes/me/messages?page_size=")) {
        return jsonResponse({
          code: 0,
          data: { items: ["mail_id_1", "mail_id_2"] },
        });
      }
      if (url.endsWith("/mail/v1/user_mailboxes/me/messages/mail_id_1")) {
        return jsonResponse({
          code: 0,
          data: {
            message: {
              message_id: "mail_id_1",
              subject: "Q4 Release Approval",
              head_from: { name: "Bob", mail_address: "bob@example.com" },
              internal_date: "1733198400",
              body_plain_text: "Please approve the Q4 release plan.",
            },
          },
        });
      }
      if (url.endsWith("/mail/v1/user_mailboxes/me/messages/mail_id_2")) {
        return jsonResponse({ code: 500, msg: "internal error" }, 500);
      }
      return jsonResponse({ code: 404, msg: "not found" }, 404);
    }) as typeof fetch;

    const res = await fetchFeishuMailMessages({
      stateDir: dir,
      pageSize: 10,
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(true);
    expect(res.data?.items?.length).toBe(2);
    expect(res.data?.items?.[0]?.subject).toBe("Q4 Release Approval");
    expect(res.data?.items?.[1]).toEqual({ message_id: "mail_id_2" });

    const signals = parseMailSignals(res.data?.items ?? []);
    expect(signals.items.length).toBe(2);
    expect(signals.items[0]!.title).toBe("Q4 Release Approval");
    expect(signals.items[0]!.summary).toContain("Bob <bob@example.com>");
    expect(signals.items[0]!.summary).not.toContain("[object Object]");
    expect(signals.items[0]!.occurredAt).toBe(new Date(1733198400 * 1000).toISOString());
    expect(signals.items[1]!.id).toBe("mail:mail_id_2");
  });

  test("drive parser handles flat GET /drive/v1/files objects and preserves legacy result_meta compatibility", () => {
    const parsed = parseDocumentSignals([
      {
        token: "doccnFlat123",
        name: "2026 Architecture Spec",
        type: "docx",
        url: "https://example.feishu.cn/docx/doccnFlat123",
        modified_time: "1733198400",
        owner_id: "ou_architect",
      },
      {
        title_highlighted: "Legacy Fixture Doc",
        entity_type: "wiki",
        result_meta: {
          token: "wikcnLegacy456",
          doc_types: "wiki",
          owner_name: "Alice",
          edit_user_name: "Bob",
          update_time_iso: "2026-12-02T10:00:00Z",
          url: "https://example.feishu.cn/wiki/wikcnLegacy456",
        },
      },
    ]);

    expect(parsed.summary.ok).toBe(true);
    expect(parsed.items.length).toBe(2);

    expect(parsed.items[0]!.id).toBe("doc:doccnFlat123");
    expect(parsed.items[0]!.title).toBe("文档更新: 2026 Architecture Spec");
    expect(parsed.items[0]!.url).toBe("https://example.feishu.cn/docx/doccnFlat123");
    expect(parsed.items[0]!.occurredAt).toBe(new Date(1733198400 * 1000).toISOString());
    expect(parsed.items[0]!.summary).toContain("类型:docx");

    expect(parsed.items[1]!.id).toBe("doc:wikcnLegacy456");
    expect(parsed.items[1]!.title).toBe("文档更新: Legacy Fixture Doc");
    expect(parsed.items[1]!.url).toBe("https://example.feishu.cn/wiki/wikcnLegacy456");
    expect(parsed.items[1]!.occurredAt).toBe("2026-12-02T10:00:00Z");
  });

  test("automatically refreshes expiring OAuth token via feishu-oauth and persists it to feishu.json", async () => {
    const dir = makeTempDir("feishu-oauth-refresh-");
    const nowMs = 1_800_000_000_000;
    const configPath = writeFeishuJson(dir, {
      appId: "cli_oauth_app",
      appSecret: "sec_oauth_app",
      ownerOpenId: "ou_owner",
      oauth: {
        userAccessToken: "u_old_expiring",
        refreshToken: "r_valid_refresh",
        expiresAt: nowMs + 60_000, // within 10m expiry buffer
      },
    });

    let refreshCalled = 0;
    let usedBearer = "";
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/open-apis/authen/v2/oauth/token")) {
        refreshCalled++;
        return jsonResponse({
          code: 0,
          data: {
            access_token: "u_brand_new_token",
            refresh_token: "r_brand_new_refresh",
            expires_in: 7200,
          },
        });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      usedBearer = headers.authorization ?? headers.Authorization ?? "";
      return jsonResponse({ code: 0, data: { items: [] } });
    }) as typeof fetch;

    const res = await fetchFeishuMailMessages({
      stateDir: dir,
      fetchImpl: mockFetch,
      nowMs,
    });

    expect(res.ok).toBe(true);
    expect(refreshCalled).toBe(1);
    expect(usedBearer).toBe("Bearer u_brand_new_token");

    const saved = JSON.parse(readFileSync(configPath, "utf8")) as { oauth?: { userAccessToken?: string } };
    expect(saved.oauth?.userAccessToken).toBe("u_brand_new_token");
  });

  test("caches tenant_access_token in memory with early-expiry buffer", async () => {
    const dir = makeTempDir("feishu-token-cache-");
    writeFeishuJson(dir, {
      appId: "cli_cache_app",
      appSecret: "sec_cache_app",
      ownerOpenId: "ou_owner",
    });

    let tokenFetches = 0;
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/auth/v3/tenant_access_token/internal")) {
        tokenFetches++;
        return jsonResponse({
          code: 0,
          tenant_access_token: `t_token_${tokenFetches}`,
          expire: 600, // 10 minutes
        });
      }
      if (url.includes("/task/v2/tasks")) {
        return jsonResponse({ code: 0, data: { task: { guid: "task-guid-1" } } });
      }
      return jsonResponse({ code: 404 }, 404);
    }) as typeof fetch;

    const baseNow = 1_800_000_000_000;
    const first = await createFeishuTask({
      stateDir: dir,
      summary: "Task 1",
      description: "Desc 1",
      identity: "bot",
      fetchImpl: mockFetch,
      nowMs: baseNow,
    });
    const second = await createFeishuTask({
      stateDir: dir,
      summary: "Task 2",
      description: "Desc 2",
      identity: "bot",
      fetchImpl: mockFetch,
      nowMs: baseNow + 60_000, // 1m later: still outside 5m early-expiry buffer
    });
    const third = await createFeishuTask({
      stateDir: dir,
      summary: "Task 3",
      description: "Desc 3",
      identity: "bot",
      fetchImpl: mockFetch,
      nowMs: baseNow + 6 * 60_000, // 6m later: inside 5m buffer -> must refresh
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(third.ok).toBe(true);
    expect(tokenFetches).toBe(2);
  });

  test("marks network timeout as uncertain in createFeishuTask and lark_task action execution", async () => {
    const dir = makeTempDir("feishu-uncertain-");
    writeFeishuJson(dir, {
      appId: "cli_uncertain_app",
      appSecret: "sec_uncertain_app",
      ownerOpenId: "ou_owner",
      oauth: {
        userAccessToken: "u_valid_tok",
        expiresAt: Date.now() + 3600_000,
      },
    });

    const timeoutFetch = (async () => {
      const err = new Error("The operation timed out.");
      err.name = "TimeoutError";
      throw err;
    }) as typeof fetch;

    const apiRes = await createFeishuTask({
      stateDir: dir,
      summary: "Create risky task",
      description: "Should become uncertain on timeout",
      identity: "user",
      fetchImpl: timeoutFetch,
    });
    expect(apiRes.ok).toBe(false);
    expect(apiRes.uncertain).toBe(true);

    // Verify actions.ts executeProactiveAction transitions lark_task to uncertain on timeout
    const originalFetch = globalThis.fetch;
    globalThis.fetch = timeoutFetch;
    try {
      const action = {
        kind: "lark_task" as const,
        payload: {
          summary: "Follow up deployment",
          description: "Check rollback readiness",
          identity: "user",
        },
      };
      const approval: Approval = {
        id: "appr_timeout_1",
        taskId: "task_timeout_1",
        status: "executing",
        action,
        digest: payloadDigest(action),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const memDb = new Database(":memory:");
      const fakeStore = {
        database: memDb,
        getApproval: (id: string) => (id === approval.id ? approval : undefined),
        addEvent: () => {},
      } as unknown as ProactiveStore;
      const cfg = loadProactiveConfig(dir);

      const execRes = await executeProactiveAction(approval, cfg, fakeStore);
      expect(execRes.status).toBe("uncertain");
      expect(String(execRes.result?.error ?? "")).toContain("uncertain");
      memDb.close();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("module imports and resolveControlDbPath convergence smoke check", () => {
    const dir = makeTempDir("feishu-smoke-");
    expect(hasFeishuApiCredentials(dir)).toEqual({ botReady: false, userOAuthReady: false });
    expect(parseLarkUrl("https://example.feishu.cn/docx/doccn12345678").kind).toBe("docx");

    const prevOrch = process.env.OVERLOAD_ORCHESTRATOR_PATH;
    const prevCtrl = process.env.OVERLOAD_CONTROL_PATH;
    const prevAns = process.env.OVERLOAD_ANSWERS_PATH;
    try {
      delete process.env.OVERLOAD_CONTROL_PATH;
      delete process.env.OVERLOAD_ANSWERS_PATH;
      const orchDb = join(dir, "orch-override.db");
      process.env.OVERLOAD_ORCHESTRATOR_PATH = orchDb;
      expect(resolveControlDbPath()).toBe(orchDb);

      process.env.OVERLOAD_CONTROL_PATH = "undefined";
      expect(resolveControlDbPath()).toBe(orchDb);
    } finally {
      if (prevOrch !== undefined) process.env.OVERLOAD_ORCHESTRATOR_PATH = prevOrch;
      else delete process.env.OVERLOAD_ORCHESTRATOR_PATH;
      if (prevCtrl !== undefined) process.env.OVERLOAD_CONTROL_PATH = prevCtrl;
      else delete process.env.OVERLOAD_CONTROL_PATH;
      if (prevAns !== undefined) process.env.OVERLOAD_ANSWERS_PATH = prevAns;
      else delete process.env.OVERLOAD_ANSWERS_PATH;
    }
  });
});

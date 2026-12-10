import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ensureAdapterSchema, recordOutboundMessage } from "../adapters/store";
import { ensureControlSchema, createWork } from "../control/store";
import type { Executor } from "../shared/jump";
import { renderToString } from "../web/static/v2/vendor/preact-lite.js";
import { TopicsViewVNode } from "../web/static/v2/views/topics.js";
import {
  buildAgentResumeCommand,
  buildFeishuWorkLink,
  resolveAndExecuteSessionJump,
} from "./session-launcher";
import { UnifiedWorkRepository } from "./work-repository";

describe("Feishu AppLink & local session jump/resume launcher", () => {
  test("builds exact Feishu message AppLink and falls back to group chat AppLink when messageId is absent", () => {
    const withMsg = buildFeishuWorkLink({
      chatId: "oc_11111111111111111111111111111111",
      messageId: "om_11111111111111111111111111111111",
    });
    expect(withMsg.linkKind).toBe("message");
    expect(withMsg.appLink).toBe(
      "https://applink.feishu.cn/client/chat/open?openChatId=oc_11111111111111111111111111111111&openMessageId=om_11111111111111111111111111111111",
    );

    const chatOnly = buildFeishuWorkLink({
      chatId: "oc_11111111111111111111111111111111",
      messageId: null,
    });
    expect(chatOnly.linkKind).toBe("chat");
    expect(chatOnly.appLink).toBe(
      "https://applink.feishu.cn/client/chat/open?openChatId=oc_11111111111111111111111111111111",
    );
  });

  test("recovers Feishu AppLink from channel_outbound_ledger and renders message vs chat links in Workbench UI", () => {
    const db = new Database(":memory:");
    try {
      ensureControlSchema(db);
      ensureAdapterSchema(db);
      const wMsg = createWork(db, { title: "CLI Ask 有消息ID", source: "cli", source_id: "ask-1" });
      recordOutboundMessage(db, {
        messageId: "om_22222222222222222222222222222222",
        chatId: "oc_11111111111111111111111111111111",
        workId: wMsg.work_id,
        cardKind: "decision",
      });

      const wChat = createWork(db, { title: "群聊来源缺消息ID", source: "channel", source_id: "chat-only" });
      db.run(
        `INSERT INTO conversations(id, binding_key, address, owner_id, work_id, created_at)
         VALUES('c-chat', 'bk-chat', ?, 'owner', ?, ?)`,
        [JSON.stringify({ instanceId: "overload-local", tenantId: "t1", chatId: "oc_group_only_123" }), wChat.work_id, Date.now()],
      );

      const repo = new UnifiedWorkRepository({ db });
      const works = repo.listWorks();
      const sMsg = works.find((w) => w.id === wMsg.work_id);
      const sChat = works.find((w) => w.id === wChat.work_id);

      expect(sMsg?.feishuLinkKind).toBe("message");
      expect(sMsg?.feishuAppLink).toContain("openChatId=oc_11111111111111111111111111111111");
      expect(sMsg?.feishuAppLink).toContain("openMessageId=om_22222222222222222222222222222222");

      expect(sChat?.feishuLinkKind).toBe("chat");
      expect(sChat?.feishuAppLink).toBe("https://applink.feishu.cn/client/chat/open?openChatId=oc_group_only_123");

      const htmlChat = renderToString(
        TopicsViewVNode({ works: [sChat!], activeTopicId: sChat!.id, workDetail: repo.getWorkDetail(sChat!.id) }),
      );
      expect(htmlChat).toContain('data-feishu-applink="chat"');
      expect(htmlChat).toContain("进入飞书群 ↗");

      const htmlMsg = renderToString(
        TopicsViewVNode({ works: [sMsg!], activeTopicId: sMsg!.id, workDetail: repo.getWorkDetail(sMsg!.id) }),
      );
      expect(htmlMsg).toContain('data-feishu-applink="message"');
      expect(htmlMsg).toContain("打开飞书消息 ↗");
    } finally {
      db.close();
    }
  });

  test("focuses live Tern pane by PID without spawning a duplicate resume", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const fakeExec: Executor = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "tern" && args[0] === "inspect") {
        return {
          ok: true,
          stdout: JSON.stringify({
            clients: [{ kind: "window", window: "10" }],
            sessions: [
              {
                name: "Default",
                tabs: [
                  {
                    blocks: [{ id: 609885356152, title: "● agy · overload", cwd: "/Users/example/ai/overload", live: true }],
                  },
                ],
              },
            ],
          }),
        };
      }
      if (cmd === "tern" && args[0] === "process" && args.includes("609885356152")) {
        return {
          ok: true,
          stdout: JSON.stringify({
            pane: 609885356152,
            group: 64741,
            foreground: { pid: 64741, name: "antigravity", argv: ["antigravity"], cwd: "/Users/example/ai/overload" },
          }),
        };
      }
      return { ok: true, stdout: "" };
    };

    const outcome = await resolveAndExecuteSessionJump(
      {
        stableId: "local:agy:conv-abc",
        runtime: "agy",
        cwd: "/Users/example/ai/overload",
        pid: 64741,
        state: "alive",
      },
      { mode: "auto" },
      fakeExec,
      { isTernAvailable: () => true, ternBin: "tern", isPidAlive: () => true },
    );

    expect(outcome).toMatchObject({ ok: true, opened: true, action: "focused", platform: "tern", binding: "609885356152" });
    expect(calls.some((c) => c.cmd === "tern" && c.args.join(" ") === "focus --window 10 609885356152")).toBe(true);
    expect(calls.some((c) => c.cmd === "open" && c.args.join(" ") === "-a Tern")).toBe(true);
    expect(calls.some((c) => c.cmd === "tern" && c.args[0] === "new")).toBe(false);
  });

  test("refuses silent resume for blocked live session when no window matches (AGENTS Principle 6)", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const fakeExec: Executor = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "tern" && args[0] === "inspect") return { ok: true, stdout: JSON.stringify({ sessions: [], clients: [] }) };
      return { ok: false, error: "not found" };
    };

    const outcome = await resolveAndExecuteSessionJump(
      {
        stableId: "local:pi:sess-blocked-1",
        runtime: "pi",
        cwd: "/Users/example/ai/overload",
        pid: 99999,
        state: "blocked",
      },
      { mode: "auto" },
      fakeExec,
      { isTernAvailable: () => true, ternBin: "tern", isPidAlive: () => true },
    );

    expect(outcome.ok).toBe(false);
    expect(outcome.error).toBe("live_blocked_window_not_found");
    expect(calls.some((c) => c.cmd === "tern" && c.args[0] === "new")).toBe(false);
  });

  test("launches verified resume command in Tern for exited pi/omp/claude/codex/agy sessions and supports Antigravity workspace open", async () => {
    expect(buildAgentResumeCommand("pi", { rawSessionId: "s1", sessionFile: "/tmp/s1.jsonl" })).toEqual(["pi", "--session", "/tmp/s1.jsonl"]);
    expect(buildAgentResumeCommand("omp", { rawSessionId: "s2" })).toEqual(["omp", "--resume", "s2"]);
    expect(buildAgentResumeCommand("claude", { rawSessionId: "s3" })).toEqual(["claude", "--resume", "s3"]);
    expect(buildAgentResumeCommand("codex", { rawSessionId: "s4" })).toEqual(["codex", "resume", "s4"]);
    expect(buildAgentResumeCommand("antigravity", { rawSessionId: "s5" })).toEqual(["agy", "--resume", "s5"]);

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const fakeExec: Executor = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "tern" && args[0] === "inspect") return { ok: true, stdout: JSON.stringify({ sessions: [], clients: [] }) };
      return { ok: true, stdout: "" };
    };

    const resumed = await resolveAndExecuteSessionJump(
      {
        stableId: "local:omp:01a26008-d8f7",
        runtime: "omp",
        cwd: "/Users/example/ai/overload",
        pid: 74019,
        state: "exited",
      },
      { mode: "auto" },
      fakeExec,
      { isTernAvailable: () => true, ternBin: "tern", isPidAlive: () => false },
    );
    expect(resumed).toMatchObject({
      ok: true,
      opened: true,
      action: "resumed",
      platform: "tern",
      runtime: "omp",
      command: "omp --resume 01a26008-d8f7",
    });
    expect(
      calls.some(
        (c) =>
          c.cmd === "tern" &&
          c.args.join(" ") === "new tab --cwd /Users/example/ai/overload --keep-open --json -- omp --resume 01a26008-d8f7",
      ),
    ).toBe(true);

    const agyOpen = await resolveAndExecuteSessionJump(
      {
        stableId: "local:omp:01a26008-d8f7",
        runtime: "omp",
        cwd: "/Users/example/ai/overload",
        state: "exited",
      },
      { mode: "focus", surface: "antigravity" },
      fakeExec,
      { isTernAvailable: () => true, ternBin: "tern", isPidAlive: () => false },
    );
    expect(agyOpen).toMatchObject({ ok: true, opened: true, action: "opened_workspace", platform: "antigravity" });
    expect(calls.some((c) => c.cmd === "open" && c.args.join(" ") === "-a Antigravity /Users/example/ai/overload")).toBe(true);
  });

  test("enumerates non-quick Tern window when default inspect targets empty quick window (launchd env)", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const fakeExec: Executor = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "tern" && args[0] === "inspect" && !args.includes("--window")) {
        return {
          ok: true,
          stdout: JSON.stringify({
            sessions: [],
            clients: [
              { kind: "window", window: "quick" },
              { kind: "window", window: "10" },
            ],
          }),
        };
      }
      if (cmd === "tern" && args[0] === "inspect" && args[2] === "10") {
        return {
          ok: true,
          stdout: JSON.stringify({
            sessions: [
              {
                name: "Default",
                tabs: [
                  {
                    blocks: [{ id: 609885356172, title: "π - overload", cwd: "/Users/example/ai/overload", live: true }],
                  },
                ],
              },
            ],
          }),
        };
      }
      if (cmd === "tern" && args[0] === "inspect" && args[2] === "quick") {
        return { ok: true, stdout: JSON.stringify({ sessions: [] }) };
      }
      if (cmd === "tern" && args[0] === "process" && args.includes("609885356172")) {
        return {
          ok: true,
          stdout: JSON.stringify({
            pane: 609885356172,
            group: 26343,
            foreground: {
              pid: 26343,
              name: "bash",
              argv: ["/bin/sh", "/usr/bin/command", "pi"],
              cwd: "/Users/example/ai/overload",
            },
          }),
        };
      }
      if (cmd === "tern" && args[0] === "new") {
        return { ok: true, stdout: JSON.stringify({ session: 1, tab: 2, block: 999001 }) };
      }
      return { ok: true, stdout: "" };
    };

    const focused = await resolveAndExecuteSessionJump(
      {
        stableId: "local:pi:live-pi",
        runtime: "pi",
        cwd: "/Users/example/ai/overload",
        state: "exited",
      },
      { mode: "focus", surface: "tern" },
      fakeExec,
      { isTernAvailable: () => true, ternBin: "tern", isPidAlive: () => false },
    );
    expect(focused).toMatchObject({ ok: true, action: "focused", platform: "tern", binding: "609885356172" });
    expect(calls.some((c) => c.cmd === "tern" && c.args.join(" ") === "process --window 10 609885356172 --json")).toBe(true);
    expect(calls.some((c) => c.cmd === "tern" && c.args.join(" ") === "focus --window 10 609885356172")).toBe(true);

    const resumed = await resolveAndExecuteSessionJump(
      {
        stableId: "local:codex:sess-codex-9",
        runtime: "codex",
        cwd: "/Users/example/ai/overload",
        state: "exited",
      },
      { mode: "resume", surface: "tern" },
      fakeExec,
      { isTernAvailable: () => true, ternBin: "tern", isPidAlive: () => false },
    );
    expect(resumed).toMatchObject({ ok: true, action: "resumed", platform: "tern", binding: "999001", command: "codex resume sess-codex-9" });
    expect(
      calls.some(
        (c) =>
          c.cmd === "tern" &&
          c.args.join(" ") === "new tab --window 10 --cwd /Users/example/ai/overload --keep-open --json -- codex resume sess-codex-9",
      ),
    ).toBe(true);
  });
});

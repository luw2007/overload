import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureAdapterSchema } from "../adapters/store";
import { ensureControlSchema } from "../control/store";
import { ensurePersonalAgentSchema } from "../personal-agent/schema";
import { ProactiveStore } from "../proactive/store";
import { handleV2ApiRoute } from "../web/v2-api-routes";
import { WEB_OPERATOR_COOKIE } from "../web/auth-middleware";
import { TopicsViewVNode } from "../web/static/v2/views/topics.js";
import { renderToString } from "../web/static/v2/vendor/preact-lite.js";
import { UnifiedWorkRepository } from "./work-repository";

function makeTempFixture() {
  const dir = mkdtempSync(join(tmpdir(), "overload-interactions-"));
  const db = new Database(":memory:");
  ensureControlSchema(db);
  new ProactiveStore(dir, { db });
  ensurePersonalAgentSchema(db);
  ensureAdapterSchema(db);

  const ledgerPath = join(dir, "ledger.db");
  const ledger = new Database(ledgerPath);
  ledger.exec(readFileSync(new URL("../ingest/schema.sql", import.meta.url), "utf8"));
  ledger.close();

  return {
    dir,
    db,
    ledgerPath,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("UnifiedWorkRepository direct multi-turn conversation & confirmed handoff", () => {
  test("enqueues multi-turn Web conversation, guards blocked sessions (Principle 6) and archive write-lock (INV-05)", () => {
    const f = makeTempFixture();
    try {
      const repo = new UnifiedWorkRepository({ db: f.db, stateDir: f.dir, ledgerPath: f.ledgerPath });
      const created = repo.createWork({ title: "直接对话测试事项" });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const t1 = repo.sendConversationTurn(created.workId, {
        text: "请先分析当前模块边界",
        actor: "operator",
        cwd: f.dir,
      });
      expect(t1.ok).toBe(true);
      if (!t1.ok) return;
      expect(t1.sequence).toBe(1);
      expect(t1.createdConversation).toBe(true);
      expect(t1.queuedBehindActive).toBe(false);

      const t2 = repo.sendConversationTurn(created.workId, {
        text: "再检查测试覆盖率",
        conversationId: t1.conversationId,
        actor: "operator",
      });
      expect(t2.ok).toBe(true);
      if (!t2.ok) return;
      expect(t2.sequence).toBe(2);
      expect(t2.createdConversation).toBe(false);
      expect(t2.queuedBehindActive).toBe(true);

      const detail = repo.getWorkDetail(created.workId);
      expect(detail?.conversations.length).toBe(1);
      expect(detail?.conversations[0]?.channel).toBe("web");
      expect(detail?.conversations[0]?.turns.map((t) => t.sequence)).toEqual([1, 2]);

      // Simulate blocked live turn -> must refuse silent restart/enqueue with 409 session_blocked
      f.db.run("UPDATE conversation_turns SET state = 'blocked' WHERE id = ?", [t1.turnId]);
      const blocked = repo.sendConversationTurn(created.workId, {
        text: "强行发消息",
        conversationId: t1.conversationId,
      });
      expect(blocked.ok).toBe(false);
      if (blocked.ok) return;
      expect(blocked.status).toBe(409);
      expect(blocked.error).toBe("session_blocked");

      // Archive triggers INV-05 write-lock -> 403 work_write_locked
      const arch = repo.archiveWork(created.workId);
      expect(arch.ok).toBe(true);
      const locked = repo.sendConversationTurn(created.workId, { text: "归档后再发" });
      expect(locked.ok).toBe(false);
      if (locked.ok) return;
      expect(locked.status).toBe(403);
      expect(locked.error).toBe("work_write_locked");
    } finally {
      f.cleanup();
    }
  });

  test("prepares, requires explicit confirmation to launch, handles unknown & abandon across HTTP v2 routes", async () => {
    const f = makeTempFixture();
    try {
      const auth = { operatorToken: "op-secret-interactions" };
      const headers = {
        cookie: `${WEB_OPERATOR_COOKIE}=${auth.operatorToken}`,
        origin: "http://127.0.0.1:4173",
        "content-type": "application/json",
      };

      const createRes = await handleV2ApiRoute(
        new Request("http://127.0.0.1:4173/api/v2/works", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "跨引擎交接确认测试" }),
        }),
        { db: f.db, auth, stateDir: f.dir, ledgerPath: f.ledgerPath },
      );
      expect(createRes?.status).toBe(201);
      const { workId } = (await createRes!.json()) as { workId: string };

      // 1. Send direct Web turn via HTTP
      const turnRes = await handleV2ApiRoute(
        new Request(`http://127.0.0.1:4173/api/v2/works/${encodeURIComponent(workId)}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "HTTP 第一轮多轮消息" }),
        }),
        { db: f.db, auth, stateDir: f.dir, ledgerPath: f.ledgerPath },
      );
      expect(turnRes?.status).toBe(201);
      const turnBody = (await turnRes!.json()) as { ok: boolean; sequence: number; state: string };
      expect(turnBody).toMatchObject({ ok: true, sequence: 1, state: "queued" });

      // 2. Prepare codex handoff via HTTP
      const prepRes = await handleV2ApiRoute(
        new Request(`http://127.0.0.1:4173/api/v2/works/${encodeURIComponent(workId)}/handoff`, {
          method: "POST",
          headers,
          body: JSON.stringify({ targetHarness: "codex", prompt: "由 Codex 接手重构", cwd: f.dir }),
        }),
        { db: f.db, auth, stateDir: f.dir, ledgerPath: f.ledgerPath },
      );
      expect(prepRes?.status).toBe(201);
      const prepared = (await prepRes!.json()) as { ok: boolean; handoffId: string; state: string; targetHarness: string };
      expect(prepared).toMatchObject({ ok: true, state: "ready_to_launch", targetHarness: "codex" });

      // 3. Unconfirmed launch must be rejected (400)
      const unconfirmedRes = await handleV2ApiRoute(
        new Request(
          `http://127.0.0.1:4173/api/v2/works/${encodeURIComponent(workId)}/handoffs/${encodeURIComponent(prepared.handoffId)}/launch`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ confirmed: false }),
          },
        ),
        { db: f.db, auth, stateDir: f.dir, ledgerPath: f.ledgerPath },
      );
      expect(unconfirmedRes?.status).toBe(400);

      // 4. Confirmed launch executes with fake executor and records PID/receipt
      const spawnedCommands: string[][] = [];
      const launchRes = await handleV2ApiRoute(
        new Request(
          `http://127.0.0.1:4173/api/v2/works/${encodeURIComponent(workId)}/handoffs/${encodeURIComponent(prepared.handoffId)}/launch`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ confirmed: true }),
          },
        ),
        {
          db: f.db,
          auth,
          stateDir: f.dir,
          ledgerPath: f.ledgerPath,
          handoffExecutor: async (req) => {
            spawnedCommands.push(req.argv);
            return { pid: 9527, receipt: "pid:9527" };
          },
        },
      );
      expect(launchRes?.status).toBe(200);
      const launched = (await launchRes!.json()) as { ok: boolean; state: string; pid?: number; receipt?: string; attemptNo: number };
      expect(launched).toMatchObject({ ok: true, state: "launching", pid: 9527, receipt: "pid:9527", attemptNo: 1 });
      expect(spawnedCommands[0]?.slice(0, 2)).toEqual(["codex", "exec"]);

      // 5. Abandon handoff via HTTP
      const abandonRes = await handleV2ApiRoute(
        new Request(
          `http://127.0.0.1:4173/api/v2/works/${encodeURIComponent(workId)}/handoffs/${encodeURIComponent(prepared.handoffId)}/abandon`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ reason: "测试结束清理" }),
          },
        ),
        { db: f.db, auth, stateDir: f.dir, ledgerPath: f.ledgerPath },
      );
      expect(abandonRes?.status).toBe(200);

      // 6. Verify detail exposes handoffs & UI renders chat composer + 2-step handoff confirmation box
      const repo = new UnifiedWorkRepository({ db: f.db, stateDir: f.dir, ledgerPath: f.ledgerPath });
      const detail = repo.getWorkDetail(workId);
      expect(detail?.handoffs?.[0]?.state).toBe("abandoned");
      expect(detail?.handoffs?.[0]?.latestAttempt?.observedPid).toBe(9527);

      const chatHtml = renderToString(
        TopicsViewVNode({
          works: [detail!.work],
          activeTopicId: workId,
          workDetail: detail,
          activeSubView: "conversations",
        }),
      );
      expect(chatHtml).toContain('data-form="work-turn-send"');
      expect(chatHtml).toContain("HTTP 第一轮多轮消息");

      const fakeReadyDetail = {
        ...detail!,
        handoffs: [
          {
            handoffId: "hf-ui-confirm",
            workId,
            targetAgent: "claude",
            targetHost: "local",
            state: "ready_to_launch",
            isolate: true,
            cwd: f.dir,
            goal: "验证二次确认面板",
            risk: null,
            gaps: [],
            attemptCount: 0,
          },
        ],
      };
      const sessHtml = renderToString(
        TopicsViewVNode({
          works: [detail!.work],
          activeTopicId: workId,
          workDetail: fakeReadyDetail,
          activeSubView: "sessions",
          handoffUi: { confirmingHandoffId: "hf-ui-confirm" },
        }),
      );
      expect(sessHtml).toContain('data-handoff-confirm="hf-ui-confirm"');
      expect(sessHtml).toContain('data-action="confirm-launch-handoff"');
      expect(sessHtml).toContain("确认并启动 claude");
    } finally {
      f.cleanup();
    }
  });

  test("rejects handoff preparation when live ledger session is blocked_on_ask (Principle 6)", () => {
    const f = makeTempFixture();
    try {
      const ledger = new Database(f.ledgerPath);
      const now = Date.now();
      ledger
        .query("INSERT INTO sessions(stable_id, host, runtime, session, origin, cwd, first_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("local:pi:live-blocked", "local", "pi", "live-blocked", "human", f.dir, now);
      ledger
        .query("INSERT INTO current(stable_id, writer_id, state, origin, last_event_at) VALUES (?, ?, ?, ?, ?)")
        .run("local:pi:live-blocked", "w-1", "awaiting", "human", now);
      ledger
        .query("INSERT INTO requests(request_uid, stable_id, writer_id, state) VALUES (?, ?, ?, ?)")
        .run("req-1", "local:pi:live-blocked", "w-1", "pending");
      ledger.close();

      const repo = new UnifiedWorkRepository({ db: f.db, stateDir: f.dir, ledgerPath: f.ledgerPath });
      const created = repo.createWork({ title: "阻塞现场保护事项" });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      // Link a task with cwd matching the blocked session so getWorkDetail binds it
      new ProactiveStore(f.dir, { db: f.db }).createTask({
        title: "blocked step",
        description: "waiting",
        category: "code",
        priority: 2,
        level: 2,
        parentId: created.workId,
        cwd: f.dir,
      });

      const prep = repo.handoffWork(created.workId, { targetHarness: "claude", cwd: f.dir });
      expect(prep.ok).toBe(false);
      if (prep.ok) return;
      expect(prep.status).toBe(409);
      expect(prep.error).toBe("blocked_on_ask");
      expect(prep.allowed).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  test("renders compact copyable Feishu anchor, progressive handoff options, and expandable very-long turn output", () => {
    const longOm = "om_11111111111111111111111111111111";
    const longOut = Array.from({ length: 24 }, (_, i) => `Line ${i + 1}: detailed execution output`).join("\n");
    const work = {
      id: "w-ui-craft",
      workId: "w-ui-craft",
      kind: "work",
      title: "node /Users/example/src/demo-bot/dist/index-daemon.js",
      summary: "验证长标题与长飞书锚点不溢出",
      state: "active",
      archived: false,
      allowAgentWrites: true,
      feishuRootOmId: longOm,
      hasContract: false,
      taskCount: 1,
      runningTaskCount: 0,
      conversationCount: 1,
      turnCount: 1,
      openAttentionCount: 1,
      updatedAt: new Date().toISOString(),
    };
    const detail = {
      work,
      contract: null,
      note: null,
      timeline: [],
      tasks: [],
      conversations: [
        {
          conversationId: "conv-craft-1234",
          workId: work.id,
          bindingKey: "bk",
          channel: "feishu",
          anchor: { rootMessageId: longOm },
          createdAt: new Date().toISOString(),
          turns: [
            {
              turnId: "turn-long-1",
              conversationId: "conv-craft-1234",
              sequence: 1,
              text: "检查输出折叠",
              output: longOut,
              state: "completed",
              recoveryAttempts: 0,
              createdAt: new Date().toISOString(),
            },
          ],
        },
      ],
      sessions: [],
      attentionItems: [],
      handoffs: [],
    };

    const convHtml = renderToString(
      TopicsViewVNode({ works: [work], activeTopicId: work.id, workDetail: detail, activeSubView: "conversations" }),
    );
    expect(convHtml).toContain(`data-full-id="${longOm}"`);
    expect(convHtml).toContain("飞书 · …111111");
    expect(convHtml).toContain('data-action="copy-anchor"');
    expect(convHtml).toContain('data-truncated="true"');
    expect(convHtml).toContain("展开完整输出（共 24 行）");
    expect(convHtml).not.toContain('data-field="topic-continue-prompt"');

    const sessDefaultHtml = renderToString(
      TopicsViewVNode({ works: [work], activeTopicId: work.id, workDetail: detail, activeSubView: "sessions" }),
    );
    expect(sessDefaultHtml).toContain('data-action="toggle-handoff-advanced"');
    expect(sessDefaultHtml).not.toContain('data-handoff-advanced="true"');

    const sessExpandedHtml = renderToString(
      TopicsViewVNode({
        works: [work],
        activeTopicId: work.id,
        workDetail: detail,
        activeSubView: "sessions",
        handoffUi: { isolateRequired: true },
      }),
    );
    expect(sessExpandedHtml).toContain('data-handoff-advanced="true"');
  });
});

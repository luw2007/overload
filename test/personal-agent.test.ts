import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterService } from "../src/adapters/service";
import type { AgentRuntime, ChannelAdapter, ChannelEvent, ChannelMessage } from "../src/adapters/types";
import { openMailbox } from "../src/decision-bot/mailbox";
import {
  dueOccurrence,
  findStaleGoal,
  OutcomeReturnPath,
  parseGoalsDocument,
  parseUpcomingDocument,
  PersonalMemoryStore,
  PersonalTopicService,
  ProactiveClaimStore,
  runPersonalAgentTick,
  serializeGoalsDocument,
  serializeUpcomingDocument,
} from "../src/personal-agent";
import { runProactivePulse } from "../src/proactive/pulse";
import { ProactiveStore } from "../src/proactive/store";
import { loadProactiveConfig } from "../src/proactive/types";
import { proactiveRoute } from "../src/web/proactive-routes";

function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "overload-personal-agent-"));
  const controlPath = join(dir, "control.db");
  const config = loadProactiveConfig(dir, { controlPath, actor: "operator" });
  const store = new ProactiveStore(dir, { controlPath });
  return {
    dir,
    controlPath,
    config,
    store,
    cleanup() {
      try { store.close(); } catch {}
    },
  };
}

describe("Personal-Agent core architecture (openmuse + open-muse synthesis)", () => {
  test("1. Revision-checked document memory enforces CAS conflicts, byte caps, and agentWrites lock", () => {
    const env = makeTempEnv();
    try {
      const memory = new PersonalMemoryStore(env.store.database);
      const core = memory.ensureCoreDocuments({ preferences: ["Prefer concise Chinese summaries"] });
      expect(core.profile.id).toBe("owner");
      expect(core.profile.revision).toBe("1");
      expect(core.profile.text).toContain("Prefer concise Chinese summaries");

      const r1 = memory.replace("profile", "owner", { text: "Updated profile", summary: "v2" }, "1");
      expect(r1.status).toBe("saved");
      if (r1.status === "saved") expect(r1.revision).toBe("2");

      const stale = memory.replace("profile", "owner", { text: "Stale overwrite" }, "1");
      expect(stale.status).toBe("conflict");
      if (stale.status === "conflict") {
        expect(stale.revision).toBe("2");
        expect(stale.text).toBe("Updated profile");
      }

      const huge = memory.replace("profile", "owner", { text: "a".repeat(9000) }, "2");
      expect(huge.status).toBe("rejected");
      if (huge.status === "rejected") expect(huge.reason).toBe("too_large");

      const locked = memory.patch("profile", "owner", { agentWrites: "disabled" }, "2");
      expect(locked.status).toBe("saved");
      const agentWrite = memory.replace("profile", "owner", { text: "Agent attempt" }, "3", { actor: "agent" });
      expect(agentWrite.status).toBe("rejected");
      if (agentWrite.status === "rejected") expect(agentWrite.reason).toBe("writes_disabled");
      const ownerWrite = memory.replace("profile", "owner", { text: "Owner override" }, "3", { actor: "owner" });
      expect(ownerWrite.status).toBe("saved");
    } finally {
      env.cleanup();
    }
  });

  test("2. Topic delegation is idempotent by invocationId, enforces topic isolation, and blocks archived topics", () => {
    const env = makeTempEnv();
    try {
      const topics = new PersonalTopicService(env.store);

      const first = topics.startTopic({
        title: "Architecture Research",
        task: "Compare personal agent patterns",
        invocationId: "inv-001",
      });
      expect(first.status).toBe("started");
      if (first.status !== "started") throw new Error("expected started");
      expect(first.newTopic).toBe(true);
      expect(first.duplicate).toBe(false);

      const retry = topics.startTopic({
        title: "Architecture Research",
        task: "Compare personal agent patterns",
        invocationId: "inv-001",
      });
      expect(retry.status).toBe("started");
      if (retry.status === "started") {
        expect(retry.duplicate).toBe(true);
        expect(retry.topicId).toBe(first.topicId);
        expect(retry.taskId).toBe(first.taskId);
      }
      expect(env.store.listTasks().length).toBe(1);

      const second = topics.startTopic({
        title: "Release Checklist",
        task: "Check release criteria",
        invocationId: "inv-002",
      });
      expect(second.status).toBe("started");
      if (second.status !== "started") throw new Error("expected started");

      const ownDetail = topics.getTopicDetail(first.topicId)!;
      const okSave = topics.saveWorkerNotes(
        first.taskId,
        first.topicId,
        { text: "Checked 3 designs.", summary: "Initial shortlist" },
        ownDetail.topic.revision,
      );
      expect(okSave.status).toBe("saved");

      const crossSave = topics.saveWorkerNotes(
        first.taskId,
        second.topicId,
        { text: "Cross-topic write attempt" },
        "1",
      );
      expect(crossSave.status).toBe("rejected");

      const latestDetail = topics.getTopicDetail(first.topicId)!;
      const arch = topics.setArchived(first.topicId, true, latestDetail.topic.revision);
      expect(arch.status).toBe("saved");

      const refused = topics.startTopic({
        topicId: first.topicId,
        task: "Continue after archive",
        invocationId: "inv-003",
      });
      expect(refused.status).toBe("refused");
      if (refused.status === "refused") expect(refused.reason).toBe("archived");
    } finally {
      env.cleanup();
    }
  });

  test("3. Outcome Return Path delivers settled topic outcomes exactly once", () => {
    const env = makeTempEnv();
    try {
      const topics = new PersonalTopicService(env.store);
      const returnPath = new OutcomeReturnPath(env.store);

      const started = topics.startTopic({
        title: "Weekly Digest",
        task: "Summarize weekly changes",
        invocationId: "inv-return-1",
      });
      if (started.status !== "started") throw new Error("expected started");

      const claimed = env.store.claimTask(started.taskId)!;
      const run = env.store.startRun(claimed.id, "pi");
      const artifactPath = join(env.dir, "report.md");
      env.store.updateTask(claimed.id, { status: "done", artifact: artifactPath });
      env.store.finishRun(run.id, { status: "done", artifact: artifactPath });

      const pass1 = returnPath.reconcile(Date.now());
      expect(pass1.length).toBe(1);
      expect(pass1[0]!.topicId).toBe(started.topicId);
      expect(pass1[0]!.status).toBe("done");

      const pass2 = returnPath.reconcile(Date.now() + 1000);
      expect(pass2.length).toBe(0);
      expect(returnPath.listCoordinatorEvents(10).length).toBe(1);
    } finally {
      env.cleanup();
    }
  });

  test("4. Goals schema rejects cycles and stale goal follow-up respects 7d stale, quiet hours, and claims", () => {
    const env = makeTempEnv();
    try {
      expect(() =>
        parseGoalsDocument(
          JSON.stringify({
            version: 1,
            goals: [
              { id: "g1", title: "A", description: "", status: "active", parent_id: "g2", steps: [], created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z" },
              { id: "g2", title: "B", description: "", status: "active", parent_id: "g1", steps: [], created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z" },
            ],
          }),
        ),
      ).toThrow();

      const memory = new PersonalMemoryStore(env.store.database);
      const core = memory.ensureCoreDocuments();
      const goals = [
        {
          id: "marathon",
          title: "Run Half Marathon",
          description: "Train 3x/week",
          category: "health" as const,
          status: "active" as const,
          steps: [{ id: "s1", title: "10k run", done: true }],
          created_at: "2026-11-01T00:00:00+08:00",
          updated_at: "2026-11-15T00:00:00+08:00",
        },
      ];
      memory.replace("goals", "default", { text: serializeGoalsDocument(goals) }, core.goals.revision);

      const now = new Date("2026-12-01T14:00:00+08:00");
      expect(findStaleGoal(goals, now.getTime())?.id).toBe("marathon");

      const quietTime = new Date("2026-12-01T23:30:00+08:00");
      const quietRes = runPersonalAgentTick(env.store, env.config, { now: quietTime, timeZone: "Asia/Singapore" });
      expect(quietRes.goalFollowUpTriggered).toBeNull();
      expect(quietRes.skippedReason).toBe("quiet_hours");

      const activeRes1 = runPersonalAgentTick(env.store, env.config, { now, timeZone: "Asia/Singapore" });
      expect(activeRes1.goalFollowUpTriggered).toBe("marathon");

      const activeRes2 = runPersonalAgentTick(env.store, env.config, {
        now: new Date(now.getTime() + 60_000),
        timeZone: "Asia/Singapore",
      });
      expect(activeRes2.goalFollowUpTriggered).toBeNull();
      expect(activeRes2.skippedReason).toBe("checkin_cooldown");
    } finally {
      env.cleanup();
    }
  });

  test("5. Upcoming schedules spawn autonomous topic tasks, mark once items done, and never replay >36h misses", () => {
    const env = makeTempEnv();
    try {
      const memory = new PersonalMemoryStore(env.store.database);
      const core = memory.ensureCoreDocuments();
      const items = [
        {
          id: "old-missed",
          title: "Missed 3 days ago",
          instruction: "Should not replay",
          schedule: { kind: "once" as const, at: "2026-11-28T09:00:00+08:00" },
          time_zone: "Asia/Singapore",
          status: "active" as const,
          mode: "reminder" as const,
          created_at: "2026-11-20T00:00:00+08:00",
          updated_at: "2026-11-20T00:00:00+08:00",
        },
        {
          id: "auto-research",
          title: "Prepare Q4 AI Infra Digest",
          instruction: "Collect latest AI infra benchmarks and write a brief",
          schedule: { kind: "once" as const, at: "2026-12-01T10:00:00+08:00" },
          time_zone: "Asia/Singapore",
          status: "active" as const,
          mode: "task" as const,
          created_at: "2026-11-30T00:00:00+08:00",
          updated_at: "2026-11-30T00:00:00+08:00",
        },
      ];
      memory.replace("upcoming", "default", { text: serializeUpcomingDocument(items) }, core.upcoming.revision);

      const now = new Date("2026-12-01T10:05:00+08:00");
      expect(dueOccurrence(items[0]!, 0, now.getTime())).toBeUndefined();
      expect(dueOccurrence(items[1]!, 0, now.getTime())).toBeDefined();

      const tick1 = runPersonalAgentTick(env.store, env.config, { now, timeZone: "Asia/Singapore" });
      expect(tick1.upcomingTriggered).toBe(1);
      expect(tick1.upcomingTasksSpawned).toBe(1);

      const updatedDoc = memory.get("upcoming", "default")!;
      const updatedItems = parseUpcomingDocument(updatedDoc.text);
      expect(updatedItems.find(i => i.id === "auto-research")?.status).toBe("done");

      const tick2 = runPersonalAgentTick(env.store, env.config, { now: new Date(now.getTime() + 10_000), timeZone: "Asia/Singapore" });
      expect(tick2.upcomingTriggered).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  test("6. End-to-end runProactivePulse executes due autonomous topic task, saves topic notes, and delivers outcome via Return Path", async () => {
    const env = makeTempEnv();
    try {
      const memory = new PersonalMemoryStore(env.store.database);
      const core = memory.ensureCoreDocuments();
      memory.replace("profile", "owner", { text: "Always respond in concise bullet points." }, core.profile.revision);
      memory.replace(
        "upcoming",
        "default",
        {
          text: serializeUpcomingDocument([
            {
              id: "daily-brief-task",
              title: "AI Agent Architecture Notes",
              instruction: "Summarize key takeaways from openmuse and open-muse.",
              schedule: { kind: "once", at: "2026-12-01T14:00:00+08:00" },
              time_zone: "Asia/Singapore",
              status: "active",
              mode: "task",
              created_at: "2026-12-01T08:00:00+08:00",
              updated_at: "2026-12-01T08:00:00+08:00",
            },
          ]),
        },
        core.upcoming.revision,
      );

      const summary = await runProactivePulse({
        stateDir: env.dir,
        controlPath: env.controlPath,
        actor: "operator",
        now: new Date("2026-12-01T14:05:00+08:00"),
        skipInvestScan: true,
        skipDailyBrief: true,
        collectFn: async () => ({ collectedAt: "2026-12-01T14:05:00+08:00", windowHours: 2, sources: [], items: [] }),
        invokeModel: async (prompt: string) => {
          if (prompt.includes("You are the planner")) {
            return JSON.stringify({ plan: [] });
          }
          if (prompt.includes("independent verifier")) {
            return JSON.stringify({ approved: true, reason: "Grounded and concise" });
          }
          expect(prompt).toContain("Always respond in concise bullet points.");
          expect(prompt).toContain("AI Agent Architecture Notes");
          return JSON.stringify({
            summary: "Synthesized architecture notes",
            artifactMarkdown: "# Architecture Synthesis\n\n- Coordinator + Topic Workers\n- CAS Memory + Claims",
            topicNoteUpdate: {
              text: "## Continuing Knowledge\n- Verified CAS memory and Return Path.",
              summary: "Verified personal-agent architecture",
            },
          });
        },
      });

      expect(summary.personalAgent?.upcomingTasksSpawned).toBe(1);
      expect(summary.personalAgent?.outcomesDelivered).toBe(1);

      const topics = new PersonalTopicService(env.store).listTopics();
      expect(topics.length).toBe(1);
      expect(topics[0]!.summary).toBe("Verified personal-agent architecture");

      const outcomes = new OutcomeReturnPath(env.store).listOutcomes(10);
      expect(outcomes.length).toBe(1);
      expect(outcomes[0]!.status).toBe("done");
    } finally {
      env.cleanup();
    }
  });

  test("7. Web API routes expose revision-checked memory, topics, goals, upcoming, and outcomes", async () => {
    const env = makeTempEnv();
    try {
      const opts = { stateDir: env.dir, controlPath: env.controlPath, actor: "operator" };
      const baseUrl = "http://overload.local";

      const getProfile = await proactiveRoute(
        new Request(`${baseUrl}/api/proactive/memory/profile/owner`),
        new URL(`${baseUrl}/api/proactive/memory/profile/owner`),
        opts,
      );
      expect(getProfile?.status).toBe(200);
      const profileJson = (await getProfile!.json()) as { revision: string };
      expect(profileJson.revision).toBe("1");

      const putProfile = await proactiveRoute(
        new Request(`${baseUrl}/api/proactive/memory/profile/owner`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "User prefers Bun + SQLite", expectedRevision: "1" }),
        }),
        new URL(`${baseUrl}/api/proactive/memory/profile/owner`),
        opts,
      );
      expect(putProfile?.status).toBe(200);

      const stalePut = await proactiveRoute(
        new Request(`${baseUrl}/api/proactive/memory/profile/owner`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "Conflict", expectedRevision: "1" }),
        }),
        new URL(`${baseUrl}/api/proactive/memory/profile/owner`),
        opts,
      );
      expect(stalePut?.status).toBe(409);

      const startRes = await proactiveRoute(
        new Request(`${baseUrl}/api/proactive/topics/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Trip Planning", task: "Research Kyoto hotels", invocationId: "web-inv-1" }),
        }),
        new URL(`${baseUrl}/api/proactive/topics/start`),
        opts,
      );
      expect(startRes?.status).toBe(201);

      const listRes = await proactiveRoute(
        new Request(`${baseUrl}/api/proactive/topics`),
        new URL(`${baseUrl}/api/proactive/topics`),
        opts,
      );
      expect(listRes?.status).toBe(200);
      const listJson = (await listRes!.json()) as { topics: Array<{ title: string }> };
      expect(listJson.topics.some(t => t.title === "Trip Planning")).toBe(true);

      const claims = new ProactiveClaimStore(env.store.database);
      expect(claims.tryClaim("checkin", "2026-12-01", "c1", "web", Date.now())).toBe(true);
      expect(claims.tryClaim("checkin", "2026-12-01", "c2", "pulse", Date.now())).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  test("8. Feishu main conversation slash commands (/pa, /memory, /topic, /goal, /upcoming, /outcomes, /pulse) share authoritative DB with Web /pulse API", async () => {
    const dir = mkdtempSync(join(tmpdir(), "overload-pa-feishu-"));
    const controlPath = join(dir, "control.db");
    const db = openMailbox(controlPath);
    const sent: ChannelMessage[] = [];
    const submittedTurns: string[] = [];
    const runtime: AgentRuntime = {
      kind: "test",
      capabilities: { restore: false, answer: true, steer: false },
      async start(r) {
        return {
          reference: { ...r, runtimeKind: "test" },
          events: { async *[Symbol.asyncIterator]() {} },
          async submit(t) {
            submittedTurns.push(t.turnId);
            return { state: "accepted", commandId: t.turnId };
          },
          async cancel(id) { return { state: "rejected", commandId: id }; },
          async answer(id) { return { state: "accepted", commandId: id }; },
          async close() {},
        };
      },
      async connect() { throw new Error("not_connected"); },
    };
    const channel: ChannelAdapter = {
      kind: "feishu",
      instanceId: "feishu-main",
      capabilities: { update: true, actions: true },
      async start() {},
      async stop() {},
      async send(m) {
        sent.push(m);
        return { state: "sent", messageId: `msg-${sent.length}` };
      },
    };
    const service = new AdapterService(db, {
      runtime,
      channels: [channel],
      cwd: dir,
      proactiveStateDir: dir,
      authorize: i =>
        i.userId === "owner"
          ? "operator"
          : i.userId === "guest"
            ? { ownerId: "operator", role: "requester" }
            : null,
    });
    const msg = (eventId: string, text: string, userId = "owner"): ChannelEvent => ({
      kind: "message",
      eventId,
      identity: { instanceId: "feishu-main", tenantId: "t1", userId },
      address: { instanceId: "feishu-main", tenantId: "t1", chatId: "oc_main" },
      messageId: eventId,
      text,
      receivedAt: Date.now(),
    });

    try {
      // Requester role must never execute personal-agent slash commands
      await expect(service.accept(msg("ev-guest", "/memory set profile hacked", "guest"))).rejects.toThrow(
        "command_owner_mismatch",
      );

      await service.accept(msg("ev-1", "/pa"));
      await service.accept(msg("ev-2", "/memory set profile 默认中文，结论先行"));
      await service.accept(msg("ev-3", "/memory append memory Overload 已升级 Personal-Agent 内核"));
      // Duplicate eventId must be idempotent
      await service.accept(msg("ev-3", "/memory append memory Overload 已升级 Personal-Agent 内核"));
      await service.accept(msg("ev-4", "/topic start AI Infra Benchmark :: 对比 vLLM 与 SGLang 最新吞吐"));
      await service.accept(msg("ev-5", "/goal add Q4 投研自动化 :: 打通信号与专题闭环"));
      await service.accept(msg("ev-6", "/upcoming add daily 08:30 task 晨报研判 :: 汇总隔夜美股算力异动"));
      await service.accept(msg("ev-7", "/pulse status"));
      await service.tick();

      // Slash commands never spawn LLM runtime turns
      expect(submittedTurns).toHaveLength(0);
      expect(db.query("SELECT count(*) AS n FROM conversation_turns").get()).toEqual({ n: 0 });

      const texts = sent.map(m => m.text);
      expect(texts[0]).toContain("Overload Personal-Agent 飞书指令");
      expect(texts[1]).toContain("r1 -> r2");
      expect(texts[2]).toContain("MEMORY");
      expect(texts[3]).toContain("已创建专题「AI Infra Benchmark」");
      expect(texts[4]).toContain("已创建目标「Q4 投研自动化」");
      expect(texts[5]).toContain("已添加定时自主任务「晨报研判」");
      expect(texts[6]).toContain("1 活跃");

      // Close shared AdapterService handle before testing Web API routes against the same control.db
      await service.stop();
      db.close();

      const opts = { stateDir: dir, controlPath, actor: "operator" };
      const baseUrl = "http://overload.local";
      const snapRes = await proactiveRoute(
        new Request(`${baseUrl}/api/proactive`),
        new URL(`${baseUrl}/api/proactive`),
        opts,
      );
      expect(snapRes?.status).toBe(200);
      const snap = (await snapRes!.json()) as any;
      expect(snap.personalAgent.coreMemory.profile.text).toBe("默认中文，结论先行");
      expect(snap.personalAgent.coreMemory.memory.text).toBe("- Overload 已升级 Personal-Agent 内核");
      expect(snap.personalAgent.topics).toHaveLength(1);
      expect(snap.personalAgent.goals.items).toHaveLength(1);
      expect(snap.personalAgent.upcoming.items).toHaveLength(1);

      const topicId = snap.personalAgent.topics[0].id as string;
      const detailRes = await proactiveRoute(
        new Request(`${baseUrl}/api/proactive/topics/${encodeURIComponent(topicId)}`),
        new URL(`${baseUrl}/api/proactive/topics/${encodeURIComponent(topicId)}`),
        opts,
      );
      expect(detailRes?.status).toBe(200);
      const detailJson = (await detailRes!.json()) as any;
      expect(detailJson.topic.title).toBe("AI Infra Benchmark");

      const patchRes = await proactiveRoute(
        new Request(`${baseUrl}/api/proactive/memory/profile/owner`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedRevision: "2", agentWrites: "disabled" }),
        }),
        new URL(`${baseUrl}/api/proactive/memory/profile/owner`),
        opts,
      );
      expect(patchRes?.status).toBe(200);
      const patched = (await patchRes!.json()) as any;
      expect(patched.document.agentWrites).toBe("disabled");
    } finally {
      try { await service.stop(); } catch {}
      try { db.close(); } catch {}
    }
  });

  test("9. Web /pulse SPA module (pulse.js & app.js) parses cleanly and renders all 7 tabs with real snapshot data", async () => {
    const env = makeTempEnv();
    try {
      const pulseCode = readFileSync(join(import.meta.dir, "../src/web/static/pulse.js"), "utf8");
      const appCode = readFileSync(join(import.meta.dir, "../src/web/static/app.js"), "utf8");

      // Ensure both browser scripts parse with zero syntax errors
      const transpiler = new Bun.Transpiler({ loader: "js" });
      expect(transpiler.transformSync(pulseCode).length).toBeGreaterThan(100);
      expect(transpiler.transformSync(appCode).length).toBeGreaterThan(100);
      expect(appCode).toContain('form[id^="pulse-"]');
      expect(appCode).toContain('"memory", "topics", "goals", "upcoming", "outcomes"');

      // Execute pulse.js in an isolated mock window/document scope and render every tab
      const win: Record<string, any> = {};
      const doc = { addEventListener() {} };
      new Function("window", "document", pulseCode)(win, doc);
      expect(win.OverloadPulse).toBeDefined();

      const opts = { stateDir: env.dir, controlPath: env.controlPath, actor: "operator" };
      const snapRes = await proactiveRoute(
        new Request("http://overload.local/api/proactive"),
        new URL("http://overload.local/api/proactive"),
        opts,
      );
      const proactiveData = await snapRes!.json();
      const cfgRes = await proactiveRoute(
        new Request("http://overload.local/api/proactive/config"),
        new URL("http://overload.local/api/proactive/config"),
        opts,
      );
      const proactiveConfig = await cfgRes!.json();

      const escapeHtml = (v: unknown) => String(v ?? "—").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
      const expectedMarkers: Record<string, string> = {
        overview: "主动任务队列",
        memory: "CAS 版本受控记忆库",
        topics: "专题委派与持续研究",
        goals: "长期目标与主动跟进",
        upcoming: "定时提醒与自主任务计划",
        outcomes: "Topic Worker 结果回流台账",
        settings: "Pulse 巡检周期与免打扰",
      };

      for (const [tab, marker] of Object.entries(expectedMarkers)) {
        const html = win.OverloadPulse.render({
          state: { proactive: proactiveData, proactiveConfig, pulseTab: tab, pulseBusy: null, pulseNotice: "" },
          e: escapeHtml,
          empty: (t: string) => `<div class="empty">${t}</div>`,
          head: (t: string, s: string) => `<h1>${t}</h1><p>${s}</p>`,
          json: (d: unknown) => `<pre>${JSON.stringify(d)}</pre>`,
          formatTime: (v: unknown) => String(v ?? "—"),
        });
        expect(html).toContain(marker);
      }
    } finally {
      env.cleanup();
    }
  });
});

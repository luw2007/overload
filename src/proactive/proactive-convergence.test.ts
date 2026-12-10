import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterService } from "../adapters/service";
import { ensureAdapterSchema } from "../adapters/store";
import type { AgentRuntime, ChannelAdapter, ChannelMessage, RuntimeEvent } from "../adapters/types";
import { getContextPackage } from "../control/context-assembler";
import { getAttention, listAttention } from "../control/store";
import { writeHumanAnswer } from "../decision-bot/mailbox";
import { openStore as openOrchestratorStore } from "../control/store";
import { decideAndExecuteApproval } from "./actions";
import { buildBriefPiArgs } from "./brief";
import { collectLocalInbox, filterExternalUrgentSignals, ingestSignalsToStore, type CollectedSignals } from "./collect";
import { PersonalMemoryStore, materializeSoulFile } from "../personal-agent/memory";
import { assertLarkDocumentUrl, isPrivateAddress, parseLarkUrl, runReadTool } from "./evidence-broker";
import { validateGithubAction } from "./github-action";
import { ModelSemanticError, ModelSession, rememberTaskRoute, resolveTaskRoute, routeAdmission } from "./model-routing";
import { proactiveAttentionId, projectOutboxApproval, reconcileProactiveOutbox } from "./outbox-bridge";
import { runProactivePulse } from "./pulse";
import { buildPiJsonPromptArgs, executeProactiveTask } from "./runtime";
import { bindLocalDelivery, checkpoint, extractActualModelUsage, policyBlockedMessage, validateArtifact, validateBlockedReply } from "./runtime-state";
import { ProactiveScheduler } from "./scheduler";
import { importLegacyProactiveDb, ProactiveStore } from "./store";
import { loadProactiveConfig, type ProactiveConfig } from "./types";

function withTempEnv(fn: (dir: string, config: ProactiveConfig, store: ProactiveStore) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "overload-proactive-conv-"));
    const config = loadProactiveConfig(dir, { actor: "operator" });
    config.github = { account: "luw2007", repository: "luw2007/overload" };
    config.sources.localInbox = join(dir, "inbox");
    const store = new ProactiveStore(dir, { controlPath: config.controlPath });
    try {
      await fn(dir, config, store);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe("proactive × overload unified architecture: single DB, outbox->decide+feishu, pi-broker, pulse", () => {
  test(
    "P1-1: consolidates proactive_* tables into authoritative Control DB, eliminates proactive.sqlite, and migrates legacy DB idempotently",
    withTempEnv((dir, config, store) => {
      // No standalone proactive.sqlite file is created
      expect(existsSync(join(dir, "proactive.sqlite"))).toBe(false);
      expect(existsSync(config.controlPath)).toBe(true);

      // Seed a legacy proactive.sqlite with unprefixed tables and import twice (idempotent)
      const legacyPath = join(dir, "legacy-proactive.sqlite");
      const legacy = new Database(legacyPath);
      legacy.exec(`
        CREATE TABLE observations (id TEXT PRIMARY KEY, source TEXT, external_id TEXT, title TEXT, body TEXT, url TEXT, occurred_at TEXT, metadata TEXT, fingerprint TEXT, created_at TEXT);
        CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, description TEXT, category TEXT, level INTEGER, priority INTEGER, status TEXT, source_ids TEXT, parent_id TEXT, dependencies TEXT, created_at TEXT, updated_at TEXT, attempts INTEGER, next_run_at TEXT, error TEXT, artifact TEXT, plan TEXT, dedupe_key TEXT);
      `);
      legacy
        .query("INSERT INTO observations VALUES ('obs-leg-1','github','gh-1','Legacy PR','Body',NULL,'2026-11-30T10:00:00Z','{}','fp-leg-1','2026-11-30T10:00:00Z')")
        .run();
      legacy
        .query("INSERT INTO tasks VALUES ('task-leg-1','Legacy Task','Desc','general',2,3,'done','[]',NULL,'[]','2026-11-30T10:00:00Z','2026-11-30T10:05:00Z',1,NULL,NULL,NULL,NULL,'leg-dedupe')")
        .run();
      legacy.close();

      const firstImport = importLegacyProactiveDb(store, legacyPath);
      expect(firstImport.imported).toBe(true);
      expect(firstImport.observations).toBe(1);
      expect(firstImport.tasks).toBe(1);
      const secondImport = importLegacyProactiveDb(store, legacyPath);
      expect(secondImport.observations).toBe(0);
      expect(secondImport.tasks).toBe(0);
      expect(store.getObservation("obs-leg-1")?.title).toBe("Legacy PR");
      expect(store.getTask("task-leg-1")?.title).toBe("Legacy Task");
    }),
  );

  test(
    "local inbox collector parses markdown frontmatter and JSON items and ingests with dedup",
    withTempEnv((_dir, config, store) => {
      mkdirSync(config.sources.localInbox, { recursive: true });
      writeFileSync(
        join(config.sources.localInbox, "note.md"),
        "---\ntitle: Release Checklist\ndate: 2026-11-30T10:00:00Z\n---\n\nVerify migration steps.",
      );
      writeFileSync(
        join(config.sources.localInbox, "items.json"),
        JSON.stringify([{ id: "j1", title: "Audit Queue", body: "Check pending approvals", urgent: true }]),
      );

      const inbox = collectLocalInbox(config.sources.localInbox);
      expect(inbox.summary.ok).toBe(true);
      expect(inbox.items.length).toBe(2);

      const signals: CollectedSignals = {
        collectedAt: "2026-11-30T12:00:00.000Z",
        windowHours: 24,
        sources: [inbox.summary, { source: "documents", ok: false, count: 0, error: "auth expired" }],
        items: inbox.items,
      };
      const first = ingestSignalsToStore(signals, store);
      expect(first.inserted).toBe(2);
      const second = ingestSignalsToStore(signals, store);
      expect(second.inserted).toBe(0);

      const health = store.sourceHealth();
      expect(health.find(h => h.source === "local-inbox")?.status).toBe("healthy");
      expect(health.find(h => h.source === "documents")?.status).toBe("error");
    }),
  );

  test(
    "evidence broker validates Lark URLs, blocks private IPs, and enforces repo/observation scope",
    withTempEnv(async (_dir, config, store) => {
      expect(parseLarkUrl("https://example.feishu.cn/docx/AbCdEfGh1234").kind).toBe("docx");
      expect(() => assertLarkDocumentUrl("https://example.feishu.cn/sheets/AbCdEfGh1234")).toThrow();
      expect(isPrivateAddress("127.0.0.1")).toBe(true);
      expect(isPrivateAddress("10.0.0.5")).toBe(true);
      expect(isPrivateAddress("169.254.169.254")).toBe(true);
      expect(isPrivateAddress("1.1.1.1")).toBe(false);

      const controller = new AbortController();
      const escaped = await runReadTool(
        { name: "inspect_repository", input: { path: "/tmp" } },
        { config, store, signal: controller.signal },
      );
      expect((escaped as { error?: string }).error).toContain("Repository outside configured scope");

      const task = store.createTask({ title: "Searchable Task", description: "Check broker search_tasks" });
      const found = (await runReadTool(
        { name: "search_tasks", input: { query: "Searchable" } },
        { task, config, store, signal: controller.signal },
      )) as { total: number };
      expect(found.total).toBe(1);
    }),
  );

  test(
    "model routing distinguishes routine vs complex, enforces budget admission, and allows single semantic recovery",
    withTempEnv(async (_dir, config, store) => {
      const routineTask = store.createTask({ title: "Summarize notes", description: "Short summary of 2 bullet points" });
      const complexTask = store.createTask({ title: "Root cause investigation", description: "Investigate race condition in state machine" });
      expect(resolveTaskRoute(routineTask, store).difficulty).toBe("routine");
      expect(resolveTaskRoute(complexTask, store).difficulty).toBe("complex");

      rememberTaskRoute(routineTask.id, store, { difficulty: "adjudication", reason: "Operator approved", adjudicationApproved: true });
      expect(resolveTaskRoute(routineTask, store).difficulty).toBe("adjudication");

      const claimed = store.claimTask(complexTask.id)!;
      const run = store.startRun(claimed.id, "pi");
      const session = new ModelSession({ routing: config.routing, maxRunSeconds: 60 }, store, claimed, run, new AbortController().signal);
      expect(session.recover(new ModelSemanticError("bad json"))).toBe(true);
      expect(session.recover(new ModelSemanticError("bad json again"))).toBe(false);
      expect(routeAdmission(claimed, config.routing, store).allowed).toBe(true);
    }),
  );

  test(
    "scheduler executes DAG parent -> children in dependency order and aggregates verified artifacts",
    withTempEnv(async (dir, config, store) => {
      const parent = store.createTask({ title: "Multi-step architecture audit", description: "Root cause and remediation plan" });
      const order: string[] = [];

      const scheduler = new ProactiveScheduler(store, config, async (task, run) => {
        order.push(task.title);
        if (task.id === parent.id) {
          return {
            status: "done",
            summary: "Planned 2 steps",
            plan: [
              { id: "s1", title: "Step 1 Collect", instructions: "Collect facts", kind: "research", dependencies: [] },
              { id: "s2", title: "Step 2 Synthesize", instructions: "Synthesize report", kind: "document", dependencies: ["s1"] },
            ],
          };
        }
        const artifact = join(dir, `${run.id}.md`);
        writeFileSync(artifact, `# ${task.title}\n\nVerified content for ${task.id}`);
        return { status: "done", artifact, summary: `Done ${task.title}` };
      });

      await scheduler.tick({ allowWhenStopped: true, waitForCompletion: true });
      await scheduler.tick({ allowWhenStopped: true, waitForCompletion: true });
      await scheduler.tick({ allowWhenStopped: true, waitForCompletion: true });
      await scheduler.tick({ allowWhenStopped: true, waitForCompletion: true });

      expect(order).toEqual(["Multi-step architecture audit", "Step 1 Collect", "Step 2 Synthesize"]);
      const finalParent = store.getTask(parent.id)!;
      expect(finalParent.status).toBe("done");
      expect(finalParent.artifact).toBeDefined();
      expect(readFileSync(finalParent.artifact!, "utf8")).toContain("Verified plan aggregate");
    }),
  );

  test(
    "P0-2: projects Outbox approvals into Decide Now + Context Assembler and synchronizes Web <-> Feishu cards bidirectionally",
    withTempEnv(async (dir, config, store) => {
      const db = store.database;
      ensureAdapterSchema(db);
      // Seed an owner Feishu conversation so outbox-bridge discovers the owner's channel address
      const feishuAddr = { instanceId: "feishu:cli_test", tenantId: "tenant_1", chatId: "oc_owner_chat" };
      db.run(
        "INSERT INTO conversations(id,binding_key,address,owner_id,work_id,coordinator_work_id,created_at) VALUES(?,?,?,?,?,?,?)",
        ["conv-main", JSON.stringify(["feishu:cli_test", "tenant_1", "oc_owner_chat", ""]), JSON.stringify(feishuAddr), "operator", null, null, Date.now()],
      );

      const sentCards: ChannelMessage[] = [];
      let msgSeq = 0;
      const mockChannel: ChannelAdapter = {
        kind: "feishu",
        instanceId: "feishu:cli_test",
        start: async () => {},
        stop: async () => {},
        send: async (msg) => {
          sentCards.push(structuredClone(msg));
          return { state: "sent", messageId: msg.replaceMessageId ?? `om_card_${++msgSeq}` };
        },
      };
      const inertRuntime: AgentRuntime = {
        kind: "pi",
        capabilities: { streaming: true, cancel: true, nativeDecisionAnswer: true, restore: false },
        start: async () => { throw new Error("unused"); },
        connect: async () => { throw new Error("unused"); },
      };
      const adapter = new AdapterService(db, {
        runtime: inertRuntime,
        channels: [mockChannel],
        cwd: dir,
        proactiveStateDir: dir,
        authorize: () => ({ ownerId: "operator", role: "owner" }),
      });

      // Case A: Web-originated Decide Now approval -> executes Outbox action & updates Feishu card to Applied in-place
      const taskA = store.createTask({ title: "Deliver Q4 Summary", description: "Write Q4 delivery" });
      store.updateTask(taskA.id, { status: "waiting_approval" });
      const approvalA = store.createApproval(taskA.id, {
        kind: "deliver_local",
        payload: { target: "reports/q4.md", body: "Hello Unified Decide" },
      });
      const itemA = projectOutboxApproval(store, approvalA, taskA, { actor: "operator" });
      expect(itemA.item_id).toBe(proactiveAttentionId(approvalA.id));
      expect(listAttention(db, "now").some(i => i.item_id === itemA.item_id)).toBe(true);

      // Context assembler builds a complete decision_view package with approve/deny options
      const pkgRes = getContextPackage({
        consumer_type: "decision_ui",
        consumer_id: itemA.item_id,
        work_id: itemA.work_id,
        package_type: "decision_view",
        actor: "operator",
        db,
      });
      expect(pkgRes.ok).toBe(true);

      // AdapterService projects & sends the open Feishu decision card
      await adapter.tick();
      expect(sentCards.length).toBe(1);
      expect(sentCards[0]!.decision?.itemId).toBe(itemA.item_id);
      expect(sentCards[0]!.decision?.state).toBe("Awaiting decision");
      expect(sentCards[0]!.decision?.options).toEqual(["approve", "deny"]);

      // Answer from Web (/decide -> writeHumanAnswer + reconcileProactiveOutbox)
      const targetVersionA = String(itemA.evidence.target_version);
      expect(writeHumanAnswer(db, "proactive", approvalA.id, "approve", "operator", Date.now(), targetVersionA).ok).toBe(true);
      const reconciledA = await reconcileProactiveOutbox(config, store);
      expect(reconciledA[0]?.approval.status).toBe("succeeded");
      expect(readFileSync(join(dir, "deliveries", "reports", "q4.md"), "utf8")).toBe("Hello Unified Decide");
      expect(getAttention(db, itemA.item_id)?.state).toBe("resolved");
      expect(getAttention(db, itemA.item_id)?.effect_state).toBe("succeeded");

      // Next AdapterService tick updates the exact Feishu card in-place (`replaceMessageId: om_card_1`, `state: Applied`)
      await adapter.tick();
      expect(sentCards.length).toBe(2);
      expect(sentCards[1]!.replaceMessageId).toBe("om_card_1");
      expect(sentCards[1]!.decision?.state).toBe("Applied");
      expect(sentCards[1]!.decision?.options).toEqual([]);

      // Case B: Feishu card click ("deny") -> AdapterService.accept retires gate, rejects Outbox approval, updates card to Denied
      const taskB = store.createTask({ title: "Risky External Push", description: "Test Feishu deny" });
      store.updateTask(taskB.id, { status: "waiting_approval" });
      const approvalB = store.createApproval(taskB.id, {
        kind: "deliver_local",
        payload: { target: "reports/blocked.md", body: "Never written" },
      });
      const itemB = projectOutboxApproval(store, approvalB, taskB, { actor: "operator" });
      await adapter.tick();
      const openCardB = sentCards.find(c => c.decision?.itemId === itemB.item_id && c.decision?.state === "Awaiting decision")!;
      expect(openCardB).toBeDefined();

      await adapter.accept({
        kind: "decision",
        eventId: "feishu-click-deny-1",
        identity: { channel: "feishu", instanceId: "feishu:cli_test", tenantId: "tenant_1", userId: "ou_op" },
        address: feishuAddr,
        messageId: "om_card_2",
        itemId: itemB.item_id,
        revision: openCardB.decision!.revision,
        materialFingerprint: openCardB.decision!.materialFingerprint,
        answer: "deny",
        receivedAt: Date.now(),
      });
      await adapter.tick();

      expect(store.getApproval(approvalB.id)?.status).toBe("rejected");
      expect(existsSync(join(dir, "deliveries", "reports", "blocked.md"))).toBe(false);
      expect(getAttention(db, itemB.item_id)?.state).toBe("superseded");
      const finalCardB = sentCards.filter(c => c.decision?.itemId === itemB.item_id).at(-1)!;
      expect(finalCardB.replaceMessageId).toBe("om_card_2");
      expect(finalCardB.decision?.state).toBe("Denied");

      // Case C: Cancelling a waiting_approval task retires its Decide card and updates Feishu card to Cancelled
      const taskCancel = store.createTask({ title: "Cancelled Outbox Task", description: "Test cancel retirement" });
      store.updateTask(taskCancel.id, { status: "waiting_approval" });
      const approvalCancel = store.createApproval(taskCancel.id, {
        kind: "deliver_local",
        payload: { target: "reports/cancelled.md", body: "Never written" },
      });
      const itemCancel = projectOutboxApproval(store, approvalCancel, taskCancel, { actor: "operator" });
      await adapter.tick();
      const schedCancel = new ProactiveScheduler(store, config, async () => ({ status: "done", summary: "noop" }));
      await schedCancel.cancel(taskCancel.id);
      await adapter.tick();
      expect(store.getApproval(approvalCancel.id)?.status).toBe("rejected");
      expect(getAttention(db, itemCancel.item_id)?.state).toBe("superseded");
      const finalCardCancel = sentCards.filter(c => c.decision?.itemId === itemCancel.item_id).at(-1)!;
      expect(finalCardCancel.decision?.state).toBe("Cancelled");

      // Exact digest mismatch is still strictly rejected on direct helper calls
      const approvalC = store.createApproval(taskA.id, { kind: "deliver_local", payload: { target: "x.txt", body: "x" } });
      await expect(decideAndExecuteApproval(approvalC.id, "approve", "wrong-digest", config, store)).rejects.toThrow();

      // GitHub PR validation checks remain enforced
      const validPr = {
        kind: "github_pull_request" as const,
        payload: {
          owner: "luw2007",
          repo: "overload",
          base: "main",
          baseSha: "a".repeat(40),
          head: "agent/proactive-fix",
          title: "Fix proactive collector",
          body: "Automated draft PR",
          files: [{ path: "docs/note.md", content: "ok" }],
        },
      };
      expect(() => validateGithubAction(validPr, config)).not.toThrow();
    }),
  );

  test(
    "P1-2: executes category:code via native pi-broker runtime + independent verifier and delegates category:orchestrator to Orchestrator DB",
    withTempEnv(async (dir, config, store) => {
      // 1. Policy refusal blocks task terminally without automatic retry
      expect(policyBlockedMessage("provider returned content_filter violation")).toContain("Blocked: model provider rejected");
      const policyTask = store.createTask({ title: "Policy test", description: "Trigger policy refusal" });
      const scheduler = new ProactiveScheduler(store, config, async () => {
        throw new Error(policyBlockedMessage("invalid_prompt rejected by usage policy")!);
      });
      await scheduler.tick({ allowWhenStopped: true, waitForCompletion: true });
      expect(store.getTask(policyTask.id)?.status).toBe("blocked");
      expect(store.getTask(policyTask.id)?.nextRunAt).toBeUndefined();

      // 2. Native pi-broker executes category:code in isolated workspace and verifies produced files
      const mockPiRuntime: AgentRuntime = {
        kind: "pi",
        capabilities: { streaming: true, cancel: true, nativeDecisionAnswer: true, restore: false },
        start: async (input) => {
          const events: RuntimeEvent[] = [];
          return {
            reference: { runtimeKind: "pi", sessionId: input.sessionId, ownerId: input.ownerId, cwd: input.cwd },
            events: (async function* () {
              while (events.length === 0) await Bun.sleep(5);
              for (const ev of events) yield ev;
            })(),
            submit: async (turn) => {
              writeFileSync(join(input.cwd, "helper.ts"), "export const sum = (a: number, b: number) => a + b;\n");
              events.push(
                { eventId: "ev-1", sessionId: input.sessionId, turnId: turn.turnId, kind: "tool_started", at: Date.now() },
                { eventId: "ev-2", sessionId: input.sessionId, turnId: turn.turnId, kind: "output", text: '{"summary":"created helper.ts","files":["helper.ts"],"verification":"unit checked"}', at: Date.now() },
                { eventId: "ev-3", sessionId: input.sessionId, turnId: turn.turnId, kind: "completed", at: Date.now() },
              );
              return { state: "accepted" };
            },
            cancel: async () => ({ state: "accepted" }),
            close: async () => {},
          };
        },
        connect: async () => { throw new Error("unused"); },
      };

      const codeTask = store.createTask({ title: "Implement sum helper", description: "Write helper.ts", category: "code" });
      const claimedCode = store.claimTask(codeTask.id)!;
      const codeRun = store.startRun(claimedCode.id, "pi-broker");
      const codeRes = await executeProactiveTask(
        claimedCode,
        codeRun,
        config,
        store,
        new AbortController().signal,
        async () => JSON.stringify({ accepted: true, reasons: ["Clean TypeScript module"] }),
        { runtime: mockPiRuntime },
      );
      expect(codeRes.status).toBe("done");
      expect(codeRes.artifact && existsSync(codeRes.artifact)).toBe(true);
      expect(readFileSync(codeRes.artifact!, "utf8")).toContain("helper.ts");
      expect(store.listTools(codeRun.id).some(t => t.name === "pi_broker_exec" && t.status === "succeeded")).toBe(true);

      // 3. Repository PR task (`category: 'orchestrator'`) delegates directly to Overload Orchestrator store
      const fakeRepo = join(dir, "sample-repo");
      mkdirSync(fakeRepo, { recursive: true });
      const orchPath = join(dir, "orchestrator.db");
      const orchTask = store.createTask({
        title: "Refactor collector retry",
        description: "Open draft PR for retry jitter",
        category: "orchestrator",
      });
      store.setSetting(`task-orchestrator:${orchTask.id}`, { repo: fakeRepo, baseRef: "main" });
      const claimedOrch = store.claimTask(orchTask.id)!;
      const orchRun = store.startRun(claimedOrch.id, "orchestrator");
      const orchRes = await executeProactiveTask(
        claimedOrch,
        orchRun,
        config,
        store,
        new AbortController().signal,
        undefined,
        { orchestratorPath: orchPath },
      );
      expect(orchRes.status).toBe("done");
      const orchDb = openOrchestratorStore(orchPath);
      try {
        const queued = orchDb.query("SELECT task_id, repo, base_ref, state FROM tasks").all() as Array<{ task_id: string; repo: string; base_ref: string; state: string }>;
        expect(queued.length).toBe(1);
        expect(queued[0]!.repo).toBe(fakeRepo);
        expect(queued[0]!.state).toBe("queued");
      } finally {
        orchDb.close();
      }

      // 4. Validator & session close invariants
      const bound = bindLocalDelivery([{ kind: "deliver_local", payload: { target: "out.md", body: "" } }], "# Final");
      expect(bound?.[0]?.payload.body).toBe("# Final");
      expect(validateArtifact({ title: "T", markdown: "# M", citations: [{ sourceId: "task:1" }] }, config).title).toBe("T");
      expect(validateBlockedReply({ blocked: { reason: "missing", missingEvidence: ["doc"], requestedAccess: ["read"] } }).reason).toBe("missing");
      const ndjson = JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          source: { provider: "personal", model: "group/work" },
          providerThinkingLevel: "xhigh",
          usage: { input: 100, output: 50, cost: 0.5 },
          content: [{ type: "text", text: "{\"ok\":true}" }],
        },
      });
      expect(extractActualModelUsage(ndjson).actual.model).toBe("group/work");
      expect(checkpoint(codeTask, store).fingerprint).toBeTruthy();
    }),
  );

  test(
    "P2-1: runProactivePulse unifies signal watch, deduplicates Overload internal q1/q5 alerts, triggers daily brief once/day, runs tasks, and writes pulse.heartbeat",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "overload-pulse-test-"));
      try {
        const pushedCards: Array<Record<string, unknown>> = [];
        const fakeSignals: CollectedSignals = {
          collectedAt: "2026-11-30T10:00:00.000Z",
          windowHours: 2,
          sources: [
            { source: "overload", ok: true, count: 1 },
            { source: "github", ok: true, count: 1 },
          ],
          items: [
            { id: "ov-req:q1-dup", source: "overload", title: "待你决策", summary: "Internal Q1", urgent: true },
            { id: "gh:pr-review-42", source: "github", title: "[luw2007/overload] Review PR", summary: "reason=review_requested", urgent: true },
          ],
        };

        // Overload internal urgent items are strictly excluded from external push alerts
        expect(filterExternalUrgentSignals(fakeSignals.items, {}).map(i => i.id)).toEqual(["gh:pr-review-42"]);

        const seedStore = new ProactiveStore(dir);
        const readTask = seedStore.createTask({ title: "Pulse scheduled read", description: "Auto-run inside pulse", category: "read" });
        seedStore.setSetting(`task-read:${readTask.id}`, { name: "search_tasks", input: { query: "Pulse" } });
        seedStore.close();

        const morning = new Date(2026, 10, 30, 10, 15, 0); // 10:15 local time (>= 09:30 brief time, outside quiet hours)
        const firstPulse = await runProactivePulse({
          stateDir: dir,
          now: morning,
          skipInvestScan: true,
          collectFn: async (_hours, opts) => {
            if (opts?.store) ingestSignalsToStore(fakeSignals, opts.store);
            return fakeSignals;
          },
          synthesizeFn: async () =>
            JSON.stringify({
              overview: "今日总览正常",
              items: [
                {
                  category: "研发告警",
                  title: "Review PR #42",
                  fact: "GitHub 请求代码评审",
                  suggestion: "尽快审阅变更",
                  actionLabel: "查看 PR",
                  actionPrompt: "核查 PR #42",
                  ignoreRule: "忽略普通 PR",
                },
              ],
              agenda: [],
            }),
          sendCard: async (card) => {
            pushedCards.push(card);
            return `om_pulse_${pushedCards.length}`;
          },
        });

        expect(firstPulse.recoveredRuns).toBe(0);
        expect(firstPulse.scheduler.dailyRuns).toBe(1);
        expect(firstPulse.scheduler.running).toBe(0);
        expect(firstPulse.watch.pushed).toBe(true);
        expect(firstPulse.watch.count).toBe(1); // Only gh:pr-review-42, NOT ov-req:q1-dup!
        expect(firstPulse.dailyBrief.triggered).toBe(true);
        expect(pushedCards.length).toBe(2); // 1 external urgent card + 1 daily brief card
        expect(existsSync(firstPulse.heartbeatPath)).toBe(true);

        // Second pulse on the same day must neither re-push seen urgent items nor re-send daily brief
        const secondPulse = await runProactivePulse({
          stateDir: dir,
          now: new Date(2026, 10, 30, 10, 30, 0),
          skipInvestScan: true,
          collectFn: async () => fakeSignals,
          sendCard: async (card) => {
            pushedCards.push(card);
            return `om_pulse_${pushedCards.length}`;
          },
        });
        expect(secondPulse.watch.pushed).toBe(false);
        expect(secondPulse.dailyBrief.triggered).toBe(false);
        expect(secondPulse.dailyBrief.reason).toBe("already_sent_today");
        expect(pushedCards.length).toBe(2);

        const verifyStore = new ProactiveStore(dir);
        expect(verifyStore.getTask(readTask.id)?.status).toBe("done");
        verifyStore.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test(
    "materializes soul/default for daily brief and proactive pi prompt invocations",
    withTempEnv((dir, _config, store) => {
      const mem = new PersonalMemoryStore(store.database);
      const core = mem.ensureCoreDocuments();
      expect(materializeSoulFile(store.database, dir)).toBeUndefined();

      const saved = mem.replace("soul", "default", { text: "## Soul\nPlain speech." }, core.soul.revision, { actor: "owner" });
      expect(saved.status).toBe("saved");

      const soulPath = materializeSoulFile(store.database, dir);
      expect(soulPath).toBe(join(dir, "SOUL.md"));
      expect(readFileSync(soulPath!, "utf8")).toBe("## Soul\nPlain speech.");

      const briefArgs = buildBriefPiArgs("brief prompt", "magpie/codex-gpt/gpt-6.2-sol", soulPath);
      expect(briefArgs).toContain("--append-system-prompt");
      expect(briefArgs[briefArgs.indexOf("--append-system-prompt") + 1]).toBe(soulPath);

      const jsonArgs = buildPiJsonPromptArgs("plan prompt", "magpie/codex-gpt/gpt-6.2-sol", soulPath);
      expect(jsonArgs).toContain("--append-system-prompt");
      expect(jsonArgs[jsonArgs.indexOf("--append-system-prompt") + 1]).toBe(soulPath);
    }),
  );
});

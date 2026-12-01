import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildOutboxApprovalCard, decideAndExecuteApproval } from "./actions";
import { collectLocalInbox, ingestSignalsToStore, type CollectedSignals } from "./collect";
import { assertLarkDocumentUrl, isPrivateAddress, parseLarkUrl, runReadTool } from "./evidence-broker";
import { validateGithubAction } from "./github-action";
import { ModelSemanticError, ModelSession, rememberTaskRoute, resolveTaskRoute, routeAdmission } from "./model-routing";
import { executeProactiveTask } from "./runtime";
import { ProactiveScheduler } from "./scheduler";
import { ProactiveStore } from "./store";
import { loadProactiveConfig, type ProactiveConfig } from "./types";

function withTempEnv(fn: (dir: string, config: ProactiveConfig, store: ProactiveStore) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "overload-proactive-conv-"));
    const config = loadProactiveConfig(dir);
    config.github = { account: "luw2007", repository: "luw2007/overload" };
    config.sources.localInbox = join(dir, "inbox");
    const store = new ProactiveStore(dir);
    try {
      await fn(dir, config, store);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe("proactive convergence: store, collectors, broker, routing, scheduler, outbox", () => {
  test(
    "local inbox collector parses markdown frontmatter and JSON items and ingests with dedup",
    withTempEnv((dir, config, store) => {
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
    "runtime executes category:read without model calls and executes mock model task with review gate",
    withTempEnv(async (_dir, config, store) => {
      const searchTask = store.createTask({ title: "Read tasks snapshot", description: "Fixed read", category: "read" });
      store.setSetting(`task-read:${searchTask.id}`, { name: "search_tasks", input: { query: "Read" } });
      const claimedRead = store.claimTask(searchTask.id)!;
      const readRun = store.startRun(claimedRead.id, "pi");
      const readRes = await executeProactiveTask(claimedRead, readRun, config, store, new AbortController().signal, async () => {
        throw new Error("Model must not be called for category:read");
      });
      expect(readRes.status).toBe("done");
      expect(readRes.artifact && existsSync(readRes.artifact)).toBe(true);

      const routine = store.createTask({ title: "Draft memo", description: "Simple memo" });
      const claimed = store.claimTask(routine.id)!;
      const run = store.startRun(claimed.id, "pi");
      let calls = 0;
      const res = await executeProactiveTask(claimed, run, config, store, new AbortController().signal, async () => {
        calls++;
        if (calls === 1) {
          return JSON.stringify({
            summary: "Memo drafted",
            artifactMarkdown: "# Memo\n\nAll checks green.",
            actions: [{ kind: "deliver_local", payload: { target: "memo.md", body: "# Memo\n\nAll checks green." } }],
          });
        }
        return JSON.stringify({ approved: true, reason: "Verified against task" });
      });
      expect(res.status).toBe("waiting_approval");
      expect(res.actions?.length).toBe(1);
    }),
  );

  test(
    "outbox enforces exact digest, deliver_local atomic write, GitHub PR policy, and Feishu card schema",
    withTempEnv(async (dir, config, store) => {
      const task = store.createTask({ title: "Deliver report", description: "Local report delivery" });
      const approval = store.createApproval(task.id, {
        kind: "deliver_local",
        payload: { target: "reports/q4.md", body: "Hello Overload" },
      });
      store.updateTask(task.id, { status: "waiting_approval" });

      const card = buildOutboxApprovalCard(approval, task);
      expect(card.schema).toBe("2.0");

      await expect(decideAndExecuteApproval(approval.id, "approve", "wrong-digest", config, store)).rejects.toThrow();

      const executed = await decideAndExecuteApproval(approval.id, "approve", approval.digest, config, store);
      expect(executed.approval.status).toBe("succeeded");
      expect(readFileSync(join(dir, "deliveries", "reports", "q4.md"), "utf8")).toBe("Hello Overload");
      expect(store.getTask(task.id)?.status).toBe("done");

      // GitHub PR validation checks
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
      expect(() =>
        validateGithubAction({ ...validPr, payload: { ...validPr.payload, head: "main" } }, config),
      ).toThrow(/agent\//);
      expect(() =>
        validateGithubAction({ ...validPr, payload: { ...validPr.payload, owner: "other" } }, config),
      ).toThrow(/configured repository/);
      expect(() =>
        validateGithubAction({ ...validPr, payload: { ...validPr.payload, files: [{ path: "../etc/passwd", content: "x" }] } }, config),
      ).toThrow(/forbidden segment/);
    }),
  );
});

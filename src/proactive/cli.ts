#!/usr/bin/env bun
import { buildOutboxApprovalCard, decideAndExecuteApproval } from "./actions";
import { runDailyBrief, runWatch, sendFeishuInteractiveCard } from "./brief";
import { discoverCapabilities } from "./capabilities";
import { collectHighSignal } from "./collect";
import { READ_TOOL_CATALOG, runReadTool } from "./evidence-broker";
import { rememberTaskRoute, routingStatus } from "./model-routing";
import { executeProactiveTask } from "./runtime";
import { ProactiveScheduler } from "./scheduler";
import { ProactiveStore } from "./store";
import { loadProactiveConfig } from "./types";

const args = process.argv.slice(2);
const cmd = args[0] ?? "brief";
const dryRun = args.includes("--dry-run");

function argValue(flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

const config = loadProactiveConfig();

if (cmd === "collect") {
  const store = new ProactiveStore(config.stateDir);
  try {
    const res = await collectHighSignal(24, { store, localInboxDir: config.sources.localInbox });
    console.log(JSON.stringify(res, null, 2));
  } finally {
    store.close();
  }
} else if (cmd === "brief") {
  const res = await runDailyBrief({ dryRun });
  if (dryRun) {
    console.log(JSON.stringify(res.brief, null, 2));
  } else {
    console.log(JSON.stringify({ ok: true, messageId: res.messageId, items: res.brief.items.length, sources: res.signals.sources }));
  }
} else if (cmd === "watch") {
  const res = await runWatch({ dryRun });
  console.log(JSON.stringify(res));
} else if (cmd === "status") {
  const store = new ProactiveStore(config.stateDir);
  try {
    const tasks = store.listTasks();
    const approvals = store.listApprovals();
    console.log(JSON.stringify({
      stateDir: config.stateDir,
      sources: store.sourceHealth(),
      tasks: {
        total: tasks.length,
        byStatus: tasks.reduce<Record<string, number>>((acc, t) => { acc[t.status] = (acc[t.status] ?? 0) + 1; return acc; }, {}),
      },
      approvals: {
        total: approvals.length,
        pending: approvals.filter(a => a.status === "pending").length,
      },
      modelRouting: routingStatus(config.routing, store),
      dailyRuns: store.dailyRunCount(),
    }, null, 2));
  } finally {
    store.close();
  }
} else if (cmd === "capabilities") {
  const caps = await discoverCapabilities(config);
  console.log(JSON.stringify({ count: caps.length, capabilities: caps }, null, 2));
} else if (cmd === "read") {
  const toolName = args[1];
  if (!toolName || toolName === "--list") {
    console.log(JSON.stringify(READ_TOOL_CATALOG, null, 2));
    process.exit(0);
  }
  const inputRaw = args[2] ?? "{}";
  const input = JSON.parse(inputRaw) as Record<string, unknown>;
  const store = new ProactiveStore(config.stateDir);
  try {
    const controller = new AbortController();
    const result = await runReadTool({ name: toolName, input }, { config, store, signal: controller.signal });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    store.close();
  }
} else if (cmd === "tasks") {
  const sub = args[1] ?? "list";
  const store = new ProactiveStore(config.stateDir);
  try {
    if (sub === "list") {
      console.log(JSON.stringify(store.listTasks(), null, 2));
    } else if (sub === "create") {
      const title = argValue("--title") ?? "";
      const description = argValue("--desc") ?? title;
      const category = argValue("--category") ?? "general";
      const priority = Number(argValue("--priority") ?? 3);
      const level = Number(argValue("--level") ?? 2);
      const difficulty = argValue("--difficulty") as "routine" | "complex" | undefined;
      const task = store.createTask({ title, description, category, priority, level });
      if (difficulty) {
        rememberTaskRoute(task.id, store, { difficulty, reason: "CLI operator hint" });
      }
      console.log(JSON.stringify(task, null, 2));
    } else if (sub === "show") {
      const id = args[2] ?? "";
      console.log(JSON.stringify({ task: store.getTask(id), runs: store.listRuns(id) }, null, 2));
    } else if (sub === "retry") {
      const id = args[2] ?? "";
      const scheduler = new ProactiveScheduler(store, config, (t, r, s) => executeProactiveTask(t, r, config, store, s));
      console.log(JSON.stringify(scheduler.retry(id), null, 2));
    } else if (sub === "cancel") {
      const id = args[2] ?? "";
      const scheduler = new ProactiveScheduler(store, config, (t, r, s) => executeProactiveTask(t, r, config, store, s));
      await scheduler.cancel(id);
      console.log(JSON.stringify({ ok: true, id, status: "cancelled" }));
    } else {
      console.error("Usage: tasks <list|create --title ... --desc ...|show <id>|retry <id>|cancel <id>>");
      process.exit(2);
    }
  } finally {
    store.close();
  }
} else if (cmd === "approvals") {
  const sub = args[1] ?? "list";
  const store = new ProactiveStore(config.stateDir);
  try {
    if (sub === "list") {
      console.log(JSON.stringify(store.listApprovals(), null, 2));
    } else if (sub === "push") {
      const pending = store.listPendingApprovals();
      const pushed: Array<{ id: string; messageId: string }> = [];
      for (const approval of pending) {
        const card = buildOutboxApprovalCard(approval, store.getTask(approval.taskId));
        const messageId = await sendFeishuInteractiveCard(card);
        pushed.push({ id: approval.id, messageId });
      }
      console.log(JSON.stringify({ ok: true, pushed }, null, 2));
    } else if (sub === "decide") {
      const id = args[2] ?? "";
      const decision = args[3] as "approve" | "reject";
      const digest = args[4] ?? "";
      const result = await decideAndExecuteApproval(id, decision, digest, config, store);
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error("Usage: approvals <list|push|decide <id> <approve|reject> <digest>>");
      process.exit(2);
    }
  } finally {
    store.close();
  }
} else if (cmd === "tick") {
  const store = new ProactiveStore(config.stateDir);
  try {
    store.recoverInterrupted();
    const scheduler = new ProactiveScheduler(
      store,
      config,
      (task, run, signal) => executeProactiveTask(task, run, config, store, signal),
      {
        onApprovalCreated: async (approval, task) => {
          if (!dryRun) {
            await sendFeishuInteractiveCard(buildOutboxApprovalCard(approval, task));
          }
        },
      },
    );
    await scheduler.tick({ allowWhenStopped: true, waitForCompletion: true });
    console.log(JSON.stringify(scheduler.status(), null, 2));
  } finally {
    store.close();
  }
} else {
  console.error(
    "Usage: bun src/proactive/cli.ts <collect|brief|watch|status|capabilities|read|tasks|approvals|tick> [--dry-run]",
  );
  process.exit(2);
}

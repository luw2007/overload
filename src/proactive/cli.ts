#!/usr/bin/env bun
import { decideAndExecuteApproval } from "./actions";
import { runDailyBrief, runWatch } from "./brief";
import { discoverCapabilities } from "./capabilities";
import { collectHighSignal } from "./collect";
import { READ_TOOL_CATALOG, runReadTool } from "./evidence-broker";
import { rememberTaskRoute, routingStatus } from "./model-routing";
import { reconcileProactiveOutbox } from "./outbox-bridge";
import { PULSE_LAST_TICK_KEY, runProactivePulse } from "./pulse";
import { executeProactiveTask } from "./runtime";
import { ProactiveScheduler } from "./scheduler";
import { ProactiveStore } from "./store";
import { loadProactiveConfig } from "./types";

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

export async function runProactiveCli(args = process.argv.slice(2)): Promise<void> {
  const cmd = (!args[0] || args[0].startsWith("--")) ? "pulse" : args[0];
  const dryRun = args.includes("--dry-run");
  const force = args.includes("--force");
  const stateDir = argValue(args, "--state-dir");
  const controlPath = argValue(args, "--control-path");
  const actor = argValue(args, "--actor");
  const config = loadProactiveConfig(stateDir, { controlPath, actor });

  if (cmd === "pulse") {
    const summary = await runProactivePulse({
      stateDir: config.stateDir,
      controlPath: config.controlPath,
      actor: config.actor,
      dryRun,
      force,
    });
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (cmd === "collect") {
    const store = new ProactiveStore(config.stateDir, { controlPath: config.controlPath });
    try {
      const res = await collectHighSignal(24, {
        store,
        includeOverloadContext: args.includes("--include-overload"),
        sources: config.sources,
        localInboxDir: config.sources.localInbox,
      });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      store.close();
    }
    return;
  }

  if (cmd === "brief") {
    const res = await runDailyBrief({
      dryRun,
      stateDir: config.stateDir,
      controlPath: config.controlPath,
    });
    if (dryRun) {
      console.log(JSON.stringify(res.brief, null, 2));
    } else {
      console.log(JSON.stringify({ ok: true, messageId: res.messageId, items: res.brief.items.length, sources: res.signals.sources }));
    }
    return;
  }

  if (cmd === "watch") {
    const res = await runWatch({
      dryRun,
      stateDir: config.stateDir,
      controlPath: config.controlPath,
    });
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === "status") {
    const store = new ProactiveStore(config.stateDir, { controlPath: config.controlPath });
    try {
      const tasks = store.listTasks();
      const approvals = store.listApprovals();
      const lastTickRaw = store.getSetting(PULSE_LAST_TICK_KEY);
      let lastPulse: unknown = null;
      if (lastTickRaw) {
        try { lastPulse = JSON.parse(lastTickRaw); } catch {}
      }
      console.log(JSON.stringify({
        stateDir: config.stateDir,
        controlPath: config.controlPath,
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
        lastPulse,
      }, null, 2));
    } finally {
      store.close();
    }
    return;
  }

  if (cmd === "capabilities") {
    const caps = await discoverCapabilities(config);
    console.log(JSON.stringify({ count: caps.length, capabilities: caps }, null, 2));
    return;
  }

  if (cmd === "read") {
    const toolName = args[1];
    if (!toolName || toolName === "--list") {
      console.log(JSON.stringify(READ_TOOL_CATALOG, null, 2));
      return;
    }
    const inputRaw = args[2] ?? "{}";
    const input = JSON.parse(inputRaw) as Record<string, unknown>;
    const store = new ProactiveStore(config.stateDir, { controlPath: config.controlPath });
    try {
      const controller = new AbortController();
      const result = await runReadTool({ name: toolName, input }, { config, store, signal: controller.signal });
      console.log(JSON.stringify(result, null, 2));
    } finally {
      store.close();
    }
    return;
  }

  if (cmd === "tasks") {
    const sub = args[1] ?? "list";
    const store = new ProactiveStore(config.stateDir, { controlPath: config.controlPath });
    try {
      if (sub === "list") {
        console.log(JSON.stringify(store.listTasks(), null, 2));
      } else if (sub === "create") {
        const title = argValue(args, "--title") ?? "";
        const description = argValue(args, "--desc") ?? title;
        const category = argValue(args, "--category") ?? "general";
        const priority = Number(argValue(args, "--priority") ?? 3);
        const level = Number(argValue(args, "--level") ?? 2);
        const difficulty = argValue(args, "--difficulty") as "routine" | "complex" | undefined;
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
    return;
  }

  if (cmd === "approvals") {
    const sub = args[1] ?? "list";
    const store = new ProactiveStore(config.stateDir, { controlPath: config.controlPath });
    try {
      if (sub === "list") {
        console.log(JSON.stringify(store.listApprovals(), null, 2));
      } else if (sub === "reconcile") {
        const res = await reconcileProactiveOutbox(config, store);
        console.log(JSON.stringify(res, null, 2));
      } else if (sub === "decide") {
        const id = args[2] ?? "";
        const decision = args[3] as "approve" | "reject";
        const digest = args[4] ?? "";
        const result = await decideAndExecuteApproval(id, decision, digest, config, store);
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error("Usage: approvals <list|reconcile|decide <id> <approve|reject> <digest>>");
        process.exit(2);
      }
    } finally {
      store.close();
    }
    return;
  }

  if (cmd === "tick") {
    const store = new ProactiveStore(config.stateDir, { controlPath: config.controlPath });
    try {
      store.recoverInterrupted();
      await reconcileProactiveOutbox(config, store);
      const scheduler = new ProactiveScheduler(
        store,
        config,
        (task, run, signal) => executeProactiveTask(task, run, config, store, signal),
      );
      await scheduler.tick({ allowWhenStopped: true, waitForCompletion: true });
      await reconcileProactiveOutbox(config, store);
      console.log(JSON.stringify(scheduler.status(), null, 2));
    } finally {
      store.close();
    }
    return;
  }

  console.error(
    "Usage: overload pulse [pulse|collect|brief|watch|status|capabilities|read|tasks|approvals|tick] [--dry-run]",
  );
  process.exit(2);
}

if (import.meta.main) {
  await runProactiveCli();
}

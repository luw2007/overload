import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { acceptCommand, enqueueDelivery } from "../adapters/store";
import type { ChannelEvent } from "../adapters/types";
import type { SignalItem, SourceSummary } from "../proactive/collect";
import type { ActionExecutionResult } from "../proactive/github-action";
import type { ProactiveStore } from "../proactive/store";
import { isRecord, type Approval, type ProactiveConfig } from "../proactive/types";
import { findPluginBySlashPrefix, getPlugin } from "./registry";
import type { PluginActionReceipt, PluginCommandSpec, PluginManifest } from "./types";

const SEARCH_PATHS = [
  join(homedir(), ".local", "bin"),
  join(homedir(), ".bun", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
];

function clip(s: unknown, max = 220): string {
  const text = String(s ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function expandHome(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

export function resolvePluginExecutable(bin: string, cwd: string): string {
  const expanded = expandHome(bin);
  if (expanded.startsWith("/") || expanded.includes("/")) {
    return expanded.startsWith("/") ? expanded : resolve(cwd, expanded);
  }
  for (const dir of SEARCH_PATHS) {
    const candidate = join(dir, expanded);
    if (existsSync(candidate)) return candidate;
  }
  return expanded;
}

export async function runPluginSubprocess(
  plugin: PluginManifest,
  spec: PluginCommandSpec,
  options?: {
    stdin?: string;
    extraArgs?: string[];
    extraEnv?: Record<string, string>;
    signal?: AbortSignal;
    maxStdoutBytes?: number;
  },
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const bin = resolvePluginExecutable(spec.command[0]!, plugin.cwd);
  const argv = [bin, ...spec.command.slice(1), ...(options?.extraArgs ?? [])];
  const timeoutMs = spec.timeoutMs ?? 20_000;
  const maxStdoutBytes = options?.maxStdoutBytes ?? 256 * 1024;

  const proc = Bun.spawn(argv, {
    cwd: plugin.cwd,
    stdin: options?.stdin !== undefined ? new Response(options.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PATH: [join(plugin.cwd, ".venv", "bin"), ...SEARCH_PATHS].join(":"),
      PYTHONUTF8: "1",
      OVERLOAD_PLUGIN_ID: plugin.id,
      OVERLOAD_PLUGIN_CWD: plugin.cwd,
      ...(spec.env ?? {}),
      ...(options?.extraEnv ?? {}),
    },
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill("SIGTERM"); } catch {}
  }, timeoutMs);
  const onAbort = () => {
    try { proc.kill("SIGTERM"); } catch {}
  };
  options?.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (stdout.length > maxStdoutBytes) {
      return {
        ok: false,
        code,
        stdout: stdout.slice(0, maxStdoutBytes),
        stderr: `stdout exceeds ${maxStdoutBytes} bytes bound`,
        timedOut,
      };
    }
    return {
      ok: !timedOut && code === 0,
      code,
      stdout,
      stderr: stderr.slice(0, 8192),
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onAbort);
  }
}

export async function runPluginPreCollect(
  plugin: PluginManifest,
  options?: { dryRun?: boolean; stateDir?: string; force?: boolean },
): Promise<void> {
  if (!plugin.collector?.preCollect) return;
  if (!options?.force && plugin.tasksEnabled === false) return;
  try {
    await runPluginSubprocess(plugin, plugin.collector.preCollect, {
      extraArgs: options?.dryRun ? ["--dry-run"] : undefined,
      extraEnv: options?.stateDir ? { OVERLOAD_STATE_DIR: options.stateDir } : undefined,
    });
  } catch {
    // preCollect failures are non-fatal so primary signal collection continues.
  }
}

export async function collectPluginSignals(
  plugin: PluginManifest,
  options?: { windowHours?: number; now?: Date; stateDir?: string; force?: boolean },
): Promise<{ summary: SourceSummary; items: SignalItem[] }> {
  const source = plugin.collector?.source ?? plugin.id;
  if (!plugin.collector) {
    return { summary: { source, ok: true, count: 0 }, items: [] };
  }
  if (!options?.force && plugin.tasksEnabled === false) {
    return { summary: { source, ok: true, count: 0, details: "tasks paused" }, items: [] };
  }
  const now = options?.now ?? new Date();
  const windowHours = options?.windowHours ?? 24;
  try {
    const res = await runPluginSubprocess(plugin, plugin.collector, {
      stdin: JSON.stringify({
        pluginId: plugin.id,
        windowHours,
        now: now.toISOString(),
        stateDir: options?.stateDir,
      }),
    });
    if (!res.ok) {
      return {
        summary: {
          source,
          ok: false,
          count: 0,
          error: clip(res.timedOut ? "collector timed out" : (res.stderr || `exit_${res.code}`), 160),
        },
        items: [],
      };
    }

    const parsed = JSON.parse(res.stdout.trim() || "[]") as unknown;
    const rawItems = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.items)
        ? parsed.items
        : [];
    const items: SignalItem[] = [];
    for (let idx = 0; idx < rawItems.length; idx++) {
      const row = rawItems[idx];
      if (!isRecord(row)) continue;
      const title = clip(row.title ?? "", 90);
      if (!title) continue;
      const rawId = typeof row.id === "string" && row.id.trim() ? row.id.trim() : `${idx}`;
      const id = rawId.startsWith(`${plugin.id}:`) ? rawId : `${plugin.id}:${rawId}`;
      const url = typeof row.url === "string" && /^https?:\/\//i.test(row.url) ? row.url : undefined;
      items.push({
        id,
        source,
        title,
        summary: clip(row.summary ?? "", 220),
        occurredAt: typeof row.occurredAt === "string" ? row.occurredAt : undefined,
        url,
        urgent: row.urgent === true,
      });
    }
    return {
      summary: {
        source,
        ok: true,
        count: items.length,
        ...(isRecord(parsed) && typeof parsed.details === "string" ? { details: clip(parsed.details, 160) } : {}),
      },
      items,
    };
  } catch (err) {
    return {
      summary: { source, ok: false, count: 0, error: clip(err instanceof Error ? err.message : String(err), 160) },
      items: [],
    };
  }
}

async function sendPluginMcpRpc(
  plugin: PluginManifest,
  mode: "readonly" | "write",
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!plugin.mcp) throw new Error(`Plugin '${plugin.id}' does not declare an mcp slot`);
  const cmd = mode === "readonly" ? plugin.mcp.readonlyCommand : plugin.mcp.writeCommand;
  if (!cmd) throw new Error(`Plugin '${plugin.id}' does not declare mcp.${mode}Command`);
  const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n";
  const res = await runPluginSubprocess(
    plugin,
    { command: cmd, timeoutMs: plugin.mcp.timeoutMs, env: plugin.mcp.env },
    { stdin: payload, signal },
  );
  if (res.timedOut) throw new Error(`Plugin '${plugin.id}' MCP ${method} timed out`);
  if (!res.ok) throw new Error(`Plugin '${plugin.id}' MCP exited ${res.code}: ${clip(res.stderr, 200)}`);
  const line = res.stdout.trim().split("\n").find(Boolean);
  if (!line) throw new Error(`Empty MCP response from plugin '${plugin.id}'`);
  const rpc = JSON.parse(line) as { error?: { message?: string }; result?: unknown };
  if (rpc.error) throw new Error(rpc.error.message ?? "Plugin MCP JSON-RPC error");
  return rpc.result;
}

export async function listPluginMcpTools(
  plugin: PluginManifest,
  mode: "readonly" | "write" = "readonly",
  signal?: AbortSignal,
): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
  const result = await sendPluginMcpRpc(plugin, mode, "tools/list", {}, signal);
  if (!isRecord(result) || !Array.isArray(result.tools)) return [];
  return result.tools.filter(isRecord).map(t => ({
    name: String(t.name ?? ""),
    ...(typeof t.description === "string" ? { description: t.description } : {}),
    ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}),
  }));
}

export async function callPluginMcp(
  plugin: PluginManifest,
  mode: "readonly" | "write",
  tool: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const result = await sendPluginMcpRpc(plugin, mode, "tools/call", { name: tool, arguments: args }, signal);
  if (!isRecord(result)) return result;
  const content = Array.isArray(result.content) ? result.content : [];
  const firstText = isRecord(content[0]) && typeof content[0].text === "string" ? content[0].text : "";
  let parsed: unknown = firstText;
  if (firstText) {
    try { parsed = JSON.parse(firstText); } catch {}
  }
  if (result.isError || (isRecord(parsed) && parsed.ok === false)) {
    const errObj = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : {};
    throw new Error(`${String(errObj.code ?? "plugin_mcp_error")}: ${String(errObj.message ?? (firstText || "MCP call failed"))}`);
  }
  return isRecord(parsed) && Object.hasOwn(parsed, "result") ? parsed.result : parsed;
}

export async function executePluginAction(
  approval: Approval,
  config: ProactiveConfig,
  store: ProactiveStore,
  data: Record<string, unknown>,
): Promise<ActionExecutionResult> {
  const pluginId = typeof data.pluginId === "string" ? data.pluginId.trim() : "";
  const actionName = typeof data.actionName === "string" ? data.actionName.trim() : "";
  const args = isRecord(data.args) ? data.args : undefined;
  if (!pluginId || !actionName || !args) {
    return { status: "failed", result: { error: "plugin_action payload requires pluginId, actionName, and args object" } };
  }

  const loaded = getPlugin(pluginId, config.stateDir);
  if (!loaded) {
    return { status: "failed", result: { error: `Plugin '${pluginId}' is not installed or is disabled` } };
  }
  const slot = loaded.manifest.actions;
  if (!slot) {
    return { status: "failed", result: { error: `Plugin '${pluginId}' does not declare an actions slot` } };
  }
  if (!slot.allow.includes(actionName)) {
    return { status: "failed", result: { error: `Action '${actionName}' is not in plugin '${pluginId}' allowlist` } };
  }

  try {
    if (slot.executor === "mcp_write") {
      const result = await callPluginMcp(loaded.manifest, "write", actionName, args);
      store.addEvent("plugin_action", `Executed plugin action ${pluginId}:${actionName}`, approval.id, {
        pluginId,
        actionName,
        executor: "mcp_write",
      });
      return { status: "succeeded", result };
    }

    const receipt: PluginActionReceipt = {
      approvalId: approval.id,
      approvalDigest: approval.digest,
      taskId: approval.taskId,
      actor: config.actor,
      pluginId,
      actionName,
      expectedSourceId: typeof data.expectedSourceId === "string" ? data.expectedSourceId : undefined,
      expectedContentHash: typeof data.expectedContentHash === "string" ? data.expectedContentHash : undefined,
      args,
    };
    const res = await runPluginSubprocess(
      loaded.manifest,
      { command: slot.command!, timeoutMs: slot.timeoutMs, env: slot.env },
      { stdin: JSON.stringify(receipt) },
    );
    if (res.timedOut) {
      return { status: "uncertain", result: { error: `Plugin action ${pluginId}:${actionName} timed out` } };
    }
    let parsed: unknown = null;
    try { parsed = JSON.parse(res.stdout.trim() || "null"); } catch {}
    if (!res.ok) {
      const msg = isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : (res.stderr || `exit_${res.code}`);
      return { status: "failed", result: { error: clip(msg, 300) } };
    }
    if (isRecord(parsed) && parsed.uncertain === true) {
      return { status: "uncertain", result: { error: typeof parsed.error === "string" ? parsed.error : "Action outcome uncertain" } };
    }
    if (isRecord(parsed) && parsed.ok === false) {
      return { status: "failed", result: { error: typeof parsed.error === "string" ? parsed.error : "Plugin action rejected" } };
    }
    const result = isRecord(parsed) && Object.hasOwn(parsed, "result") ? parsed.result : (parsed ?? { ok: true });
    store.addEvent("plugin_action", `Executed plugin action ${pluginId}:${actionName}`, approval.id, {
      pluginId,
      actionName,
      executor: "command",
    });
    return { status: "succeeded", result };
  } catch (err) {
    return { status: "failed", result: { error: clip(err instanceof Error ? err.message : String(err), 300) } };
  }
}

export async function executePluginSlashCommand(
  plugin: PluginManifest,
  ctx: { prefix: string; argsText: string; args: string[]; owner: string; eventId: string; stateDir?: string },
): Promise<string> {
  if (!plugin.slashCommand) {
    return `插件 ${plugin.id} 未注册斜杠指令。`;
  }
  const res = await runPluginSubprocess(
    plugin,
    {
      command: plugin.slashCommand.command,
      timeoutMs: plugin.slashCommand.timeoutMs ?? 10_000,
      env: plugin.slashCommand.env,
    },
    { stdin: JSON.stringify(ctx), maxStdoutBytes: 32 * 1024 },
  );
  if (res.timedOut) {
    return `插件指令 /${ctx.prefix} 执行超时。`;
  }
  if (!res.ok) {
    return `插件指令 /${ctx.prefix} 执行失败：${clip(res.stderr || res.stdout || `exit_${res.code}`, 240)}`;
  }
  const out = res.stdout.trim();
  return out ? out.slice(0, 4000) : `插件指令 /${ctx.prefix} 已执行（无输出）。`;
}

export async function executePluginChannelCommand(
  db: Database,
  event: Extract<ChannelEvent, { kind: "message" }>,
  owner: string,
  command: string,
  workId: string | null,
  deps?: { proactiveStateDir?: string; pluginsDir?: string },
): Promise<boolean> {
  const trimmed = command.trim();
  if (!trimmed.startsWith("/")) return false;
  const spaceIdx = trimmed.indexOf(" ");
  const prefix = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).toLowerCase();
  if (!prefix) return false;

  const loaded = findPluginBySlashPrefix(prefix, deps?.proactiveStateDir, { pluginsDir: deps?.pluginsDir });
  if (!loaded) return false;

  const accepted = acceptCommand(db, event, owner, workId);
  if (accepted.duplicate) return true;

  const argsText = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
  const args = argsText ? argsText.split(/\s+/) : [];
  const replyText = await executePluginSlashCommand(loaded.manifest, {
    prefix,
    argsText,
    args,
    owner,
    eventId: event.eventId,
    stateDir: deps?.proactiveStateDir,
  });

  enqueueDelivery(
    db,
    accepted.conversation.id,
    `plugin-command:${event.eventId}`,
    event.address,
    replyText,
  );
  return true;
}

export function readPluginConfigFile(plugin: PluginManifest): { exists: boolean; path?: string; data?: Record<string, unknown> } {
  if (!plugin.configFile) return { exists: false };
  const path = plugin.configFile.path;
  if (!existsSync(path)) return { exists: false, path };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return {
      exists: true,
      path,
      data: isRecord(raw) ? raw : undefined,
    };
  } catch {
    return { exists: false, path };
  }
}

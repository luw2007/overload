import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { acceptCommand, enqueueDelivery } from "../adapters/store";
import type { ChannelEvent } from "../adapters/types";
import type { SignalItem, SourceSummary } from "../proactive/collect";
import type { ActionExecutionResult } from "../proactive/github-action";
import type { ProactiveStore } from "../proactive/store";
import { isRecord, type Approval, type ProactiveConfig } from "../proactive/types";
import { sanitizeOutboundJsonValue } from "../proactive/privacy-strip";
import {
  assertReadOnlyMcpToolName,
  isWeakSignalId,
  normalizePluginCollectorItem,
  validateReadOnlyCollectorCommand,
} from "./collector-guard";
import { findPluginBySlashPrefix, getPlugin } from "./registry";
import type {
  PluginActionReceipt,
  PluginCommandSpec,
  PluginManifest,
  PluginPageSpec,
  PluginTaskSpec,
} from "./types";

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
  if (!validateReadOnlyCollectorCommand(plugin.collector.preCollect.command, "collector.preCollect.command").ok) return;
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
  const guard = validateReadOnlyCollectorCommand(plugin.collector.command, "collector.command");
  if (!guard.ok) {
    return { summary: { source, ok: false, count: 0, error: clip(guard.reason, 160) }, items: [] };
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
    const readOnly = plugin.readOnlyByDefault !== false;
    for (let idx = 0; idx < rawItems.length; idx++) {
      const row = rawItems[idx];
      if (!isRecord(row)) continue;
      const item = normalizePluginCollectorItem(plugin.id, source, row, readOnly);
      if (item) items.push(item);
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
  if (mode === "readonly") {
    assertReadOnlyMcpToolName(tool);
  }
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
  const rawArgs = isRecord(data.args) ? data.args : undefined;
  if (!pluginId || !actionName || !rawArgs) {
    return { status: "failed", result: { error: "plugin_action payload requires pluginId, actionName, and args object" } };
  }
  const expectedSourceId = typeof data.expectedSourceId === "string" ? data.expectedSourceId : undefined;
  if (expectedSourceId && isWeakSignalId(expectedSourceId)) {
    return { status: "failed", result: { error: "Blocked: weak-ID collector item cannot be used as an external reply target" } };
  }
  const args = sanitizeOutboundJsonValue(rawArgs);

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

export function readPluginConfigFile(plugin: PluginManifest): {
  exists: boolean;
  path?: string;
  editableKeys?: string[];
  data?: Record<string, unknown>;
} {
  if (!plugin.configFile) return { exists: false };
  const path = expandHome(plugin.configFile.path);
  const editableKeys = Array.isArray(plugin.configFile.editableKeys)
    ? [...plugin.configFile.editableKeys]
    : undefined;
  if (!existsSync(path)) return { exists: false, path, editableKeys };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return {
      exists: true,
      path,
      editableKeys,
      data: isRecord(raw) ? raw : undefined,
    };
  } catch {
    return { exists: false, path, editableKeys };
  }
}

export function writePluginConfigFile(
  plugin: PluginManifest,
  patch: Record<string, unknown>,
):
  | { ok: true; path: string; updatedKeys: string[]; data: Record<string, unknown> }
  | { ok: false; status: number; error: string } {
  if (!plugin.configFile) {
    return { ok: false, status: 404, error: `Plugin '${plugin.id}' does not declare a configFile slot` };
  }
  const patchKeys = Object.keys(patch);
  if (patchKeys.length === 0) {
    return { ok: false, status: 400, error: "patch must include at least one key" };
  }
  const allow = plugin.configFile.editableKeys;
  if (Array.isArray(allow) && allow.length > 0) {
    const allowedSet = new Set(allow);
    const forbidden = patchKeys.filter((k) => !allowedSet.has(k));
    if (forbidden.length > 0) {
      return {
        ok: false,
        status: 400,
        error: `Non-editable config keys rejected: ${forbidden.join(", ")}`,
      };
    }
  }

  const targetPath = expandHome(plugin.configFile.path);
  let baseData: Record<string, unknown> = {};
  if (existsSync(targetPath)) {
    try {
      const parsed = JSON.parse(readFileSync(targetPath, "utf8")) as unknown;
      if (isRecord(parsed)) baseData = { ...parsed };
    } catch {
      return { ok: false, status: 500, error: `Existing config file is not valid JSON: ${targetPath}` };
    }
  }

  const nextData: Record<string, unknown> = { ...baseData };
  for (const key of patchKeys) {
    const val = patch[key];
    if (typeof val === "number" && !Number.isFinite(val)) {
      return { ok: false, status: 400, error: `Config key '${key}' must be a finite number` };
    }
    nextData[key] = val;
  }

  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(nextData, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, targetPath);
  chmodSync(targetPath, 0o600);

  return {
    ok: true,
    path: targetPath,
    updatedKeys: patchKeys,
    data: nextData,
  };
}

export interface PluginTaskRunRecord {
  lastRunAt: string;
  lastStatus: "ok" | "failed" | "timeout";
  lastExitCode: number | null;
  lastDurationMs: number;
  lastOutputPreview: string;
}

function resolveTasksStatePath(stateDir?: string): string {
  const root = stateDir?.trim() ? resolve(expandHome(stateDir)) : join(homedir(), ".overload");
  return join(root, "plugin-tasks-state.json");
}

export function readPluginTasksState(stateDir?: string): Record<string, PluginTaskRunRecord> {
  const path = resolveTasksStatePath(stateDir);
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return isRecord(raw) ? (raw as Record<string, PluginTaskRunRecord>) : {};
  } catch {
    return {};
  }
}

function savePluginTaskRunRecord(
  pluginId: string,
  taskId: string,
  record: PluginTaskRunRecord,
  stateDir?: string,
): void {
  const path = resolveTasksStatePath(stateDir);
  const current = readPluginTasksState(stateDir);
  current[`${pluginId}:${taskId}`] = record;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(current, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, path);
  chmodSync(path, 0o600);
}

export function listPluginTasksWithState(
  plugin: PluginManifest,
  stateDir?: string,
): Array<PluginTaskSpec & { state: PluginTaskRunRecord | null }> {
  const tasks = Array.isArray(plugin.tasks) ? plugin.tasks : [];
  const allState = readPluginTasksState(stateDir);
  return tasks.map((task) => ({
    ...task,
    enabled: task.enabled !== false,
    state: allState[`${plugin.id}:${task.id}`] ?? null,
  }));
}

export async function runPluginDeclaredTask(
  plugin: PluginManifest,
  task: PluginTaskSpec,
  options?: { stateDir?: string; signal?: AbortSignal },
): Promise<{ ok: boolean; record: PluginTaskRunRecord; output: string }> {
  const started = Date.now();
  const res = await runPluginSubprocess(
    plugin,
    { command: task.command, timeoutMs: task.timeoutMs ?? 60_000, env: task.env },
    {
      stdin: JSON.stringify({ pluginId: plugin.id, taskId: task.id, triggeredBy: "operator" }),
      signal: options?.signal,
    },
  );
  const durationMs = Date.now() - started;
  const combined = (res.stdout || res.stderr || "").trim();
  const record: PluginTaskRunRecord = {
    lastRunAt: new Date().toISOString(),
    lastStatus: res.timedOut ? "timeout" : res.ok ? "ok" : "failed",
    lastExitCode: res.code,
    lastDurationMs: durationMs,
    lastOutputPreview: clip(combined || (res.ok ? "completed" : `exit ${res.code}`), 320),
  };
  savePluginTaskRunRecord(plugin.id, task.id, record, options?.stateDir);
  return { ok: res.ok && !res.timedOut, record, output: combined };
}

export async function fetchPluginNativePage(
  plugin: PluginManifest,
  page: PluginPageSpec,
  query: Record<string, string> = {},
  options?: { signal?: AbortSignal },
): Promise<Record<string, unknown>> {
  if (page.kind !== "native" || !page.command) {
    throw new Error(`Page '${page.id}' in plugin '${plugin.id}' is not a native command page`);
  }
  const res = await runPluginSubprocess(
    plugin,
    { command: page.command, timeoutMs: page.timeoutMs ?? 20_000, env: page.env },
    {
      stdin: JSON.stringify({ pluginId: plugin.id, pageId: page.id, query }),
      signal: options?.signal,
    },
  );
  if (res.timedOut) throw new Error(`Plugin '${plugin.id}' page '${page.id}' timed out`);
  if (!res.ok) throw new Error(`Plugin '${plugin.id}' page '${page.id}' failed (${res.code}): ${clip(res.stderr || res.stdout, 200)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout.trim());
  } catch {
    throw new Error(`Plugin '${plugin.id}' page '${page.id}' returned non-JSON output`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Plugin '${plugin.id}' page '${page.id}' must return a JSON object`);
  }
  return parsed;
}

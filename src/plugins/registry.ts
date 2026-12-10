import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { isRecord } from "../proactive/types";
import { validateReadOnlyCollectorCommand } from "./collector-guard";
import {
  RESERVED_PLUGIN_IDS,
  RESERVED_SLASH_PREFIXES,
  type LoadedPlugin,
  type PluginActionSlot,
  type PluginCollectorSlot,
  type PluginCommandSpec,
  type PluginConfigFileSlot,
  type PluginHealth,
  type PluginLoadError,
  type PluginManifest,
  type PluginMcpSlot,
  type PluginPageSpec,
  type PluginProcessSpec,
  type PluginSidecarSlot,
  type PluginSlashCommandSlot,
  type PluginTaskSpec,
} from "./types";

const PLUGIN_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const SUB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const SLASH_PREFIX_RE = /^[a-z][a-z0-9_-]{1,24}$/;
const ACTION_NAME_RE = /^[a-zA-Z0-9._:-]{1,80}$/;

const SEARCH_PATHS = [
  join(homedir(), ".local", "bin"),
  join(homedir(), ".bun", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
];

function expandHome(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function asStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) return null;
    out.push(item.trim());
  }
  return out;
}

function asStringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseCommandSpec(raw: unknown, label: string): { ok: true; value: PluginCommandSpec } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: `${label} must be an object` };
  const command = asStringArray(raw.command);
  if (!command) return { ok: false, error: `${label}.command must be a non-empty string array` };
  return {
    ok: true,
    value: {
      command,
      timeoutMs: clampInt(raw.timeoutMs, 1_000, 180_000, 20_000),
      env: asStringMap(raw.env),
    },
  };
}

export function resolvePluginsDir(stateDir?: string, explicitDir?: string): string {
  if (explicitDir?.trim()) return resolve(expandHome(explicitDir));
  const envDir = process.env.OVERLOAD_PLUGINS_DIR?.trim();
  if (envDir) return resolve(expandHome(envDir));
  const root = stateDir?.trim() ? resolve(expandHome(stateDir)) : join(homedir(), ".overload");
  return join(root, "plugins");
}

export function validatePluginManifest(
  raw: unknown,
  fallbackId?: string,
): { ok: true; manifest: PluginManifest } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: "Manifest must be a JSON object" };
  const idRaw = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : (fallbackId ?? "").trim();
  if (!PLUGIN_ID_RE.test(idRaw)) {
    return { ok: false, error: `Invalid plugin id '${idRaw}' (must match ${PLUGIN_ID_RE.source})` };
  }
  if (RESERVED_PLUGIN_IDS.has(idRaw)) {
    return { ok: false, error: `Plugin id '${idRaw}' is reserved` };
  }
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "";
  if (!name) return { ok: false, error: "Plugin name is required" };
  const version = typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : "";
  if (!version) return { ok: false, error: "Plugin version is required" };
  const rawCwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : "";
  if (!rawCwd) return { ok: false, error: "Plugin cwd is required" };
  const cwd = resolve(expandHome(rawCwd));

  const manifest: PluginManifest = {
    id: idRaw,
    name,
    version,
    description: typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : undefined,
    cwd,
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    tasksEnabled: raw.tasksEnabled === undefined ? true : Boolean(raw.tasksEnabled),
    category: typeof raw.category === "string" && raw.category.trim() ? raw.category.trim() : undefined,
    keywords: Array.isArray(raw.keywords)
      ? raw.keywords.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map(v => v.trim())
      : undefined,
    readOnlyByDefault: typeof raw.readOnlyByDefault === "boolean" ? raw.readOnlyByDefault : undefined,
  };

  if (raw.collector !== undefined) {
    const base = parseCommandSpec(raw.collector, "collector");
    if (!base.ok) return base;
    const collectorGuard = validateReadOnlyCollectorCommand(base.value.command, "collector.command");
    if (!collectorGuard.ok) return { ok: false, error: collectorGuard.reason };
    const rec = raw.collector as Record<string, unknown>;
    const collector: PluginCollectorSlot = {
      ...base.value,
      source: typeof rec.source === "string" && rec.source.trim() ? rec.source.trim() : undefined,
    };
    if (rec.preCollect !== undefined) {
      const pre = parseCommandSpec(rec.preCollect, "collector.preCollect");
      if (!pre.ok) return pre;
      const preGuard = validateReadOnlyCollectorCommand(pre.value.command, "collector.preCollect.command");
      if (!preGuard.ok) return { ok: false, error: preGuard.reason };
      collector.preCollect = pre.value;
    }
    manifest.collector = collector;
  }

  if (raw.mcp !== undefined) {
    if (!isRecord(raw.mcp)) return { ok: false, error: "mcp must be an object" };
    const readonlyCommand = asStringArray(raw.mcp.readonlyCommand);
    if (!readonlyCommand) return { ok: false, error: "mcp.readonlyCommand must be a non-empty string array" };
    const mcpRoGuard = validateReadOnlyCollectorCommand(readonlyCommand, "mcp.readonlyCommand");
    if (!mcpRoGuard.ok) return { ok: false, error: mcpRoGuard.reason };
    let writeCommand: string[] | undefined;
    if (raw.mcp.writeCommand !== undefined) {
      const parsed = asStringArray(raw.mcp.writeCommand);
      if (!parsed) return { ok: false, error: "mcp.writeCommand must be a non-empty string array" };
      writeCommand = parsed;
    }
    const mcp: PluginMcpSlot = {
      readonlyCommand,
      writeCommand,
      timeoutMs: clampInt(raw.mcp.timeoutMs, 1_000, 60_000, 20_000),
      env: asStringMap(raw.mcp.env),
    };
    manifest.mcp = mcp;
  }

  if (raw.actions !== undefined) {
    if (!isRecord(raw.actions)) return { ok: false, error: "actions must be an object" };
    const allow = asStringArray(raw.actions.allow);
    if (!allow || allow.some(name => !ACTION_NAME_RE.test(name))) {
      return { ok: false, error: "actions.allow must be a non-empty array of valid action names" };
    }
    const executor = raw.actions.executor;
    if (executor !== "mcp_write" && executor !== "command") {
      return { ok: false, error: "actions.executor must be 'mcp_write' or 'command'" };
    }
    if (executor === "mcp_write" && !manifest.mcp?.writeCommand) {
      return { ok: false, error: "actions.executor 'mcp_write' requires mcp.writeCommand" };
    }
    let command: string[] | undefined;
    if (executor === "command") {
      const parsed = asStringArray(raw.actions.command);
      if (!parsed) return { ok: false, error: "actions.executor 'command' requires actions.command" };
      command = parsed;
    }
    const actions: PluginActionSlot = {
      allow,
      descriptions: asStringMap(raw.actions.descriptions),
      executor,
      command,
      timeoutMs: clampInt(raw.actions.timeoutMs, 1_000, 60_000, 20_000),
      env: asStringMap(raw.actions.env),
    };
    manifest.actions = actions;
  }

  if (raw.slashCommand !== undefined) {
    const base = parseCommandSpec(raw.slashCommand, "slashCommand");
    if (!base.ok) return base;
    const rec = raw.slashCommand as Record<string, unknown>;
    const rawPrefix = typeof rec.prefix === "string" ? rec.prefix.trim().replace(/^\/+/, "").toLowerCase() : "";
    if (!SLASH_PREFIX_RE.test(rawPrefix)) {
      return { ok: false, error: `Invalid slashCommand.prefix '${rawPrefix}'` };
    }
    if (RESERVED_SLASH_PREFIXES.has(rawPrefix)) {
      return { ok: false, error: `slashCommand.prefix '${rawPrefix}' is reserved` };
    }
    const slashCommand: PluginSlashCommandSlot = {
      ...base.value,
      prefix: rawPrefix,
      help: typeof rec.help === "string" && rec.help.trim() ? rec.help.trim() : undefined,
    };
    manifest.slashCommand = slashCommand;
  }

  if (raw.sidecar !== undefined) {
    const base = parseCommandSpec(raw.sidecar, "sidecar");
    if (!base.ok) return base;
    const rec = raw.sidecar as Record<string, unknown>;
    let port: number | undefined;
    if (rec.port !== undefined) {
      if (typeof rec.port !== "number" || !Number.isInteger(rec.port) || rec.port < 1024 || rec.port > 65535) {
        return { ok: false, error: "sidecar.port must be an integer in 1024..65535" };
      }
      port = rec.port;
    }
    const healthPath = typeof rec.healthPath === "string" && rec.healthPath.trim() ? rec.healthPath.trim() : "/";
    if (!healthPath.startsWith("/")) {
      return { ok: false, error: "sidecar.healthPath must start with '/'" };
    }
    const sidecar: PluginSidecarSlot = {
      command: base.value.command,
      env: base.value.env,
      port,
      healthPath,
      startupTimeoutMs: clampInt(rec.startupTimeoutMs, 2_000, 60_000, 15_000),
      idleSleepMinutes: clampInt(rec.idleSleepMinutes, 1, 240, 15),
    };
    manifest.sidecar = sidecar;
  }

  if (raw.configFile !== undefined) {
    if (!isRecord(raw.configFile) || typeof raw.configFile.path !== "string" || !raw.configFile.path.trim()) {
      return { ok: false, error: "configFile.path must be a non-empty string" };
    }
    const configFile: PluginConfigFileSlot = {
      path: resolve(expandHome(raw.configFile.path)),
      editableKeys: Array.isArray(raw.configFile.editableKeys)
        ? raw.configFile.editableKeys.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map(v => v.trim())
        : undefined,
    };
    manifest.configFile = configFile;
  }

  if (raw.pages !== undefined) {
    if (!Array.isArray(raw.pages)) return { ok: false, error: "pages must be an array" };
    const pages: PluginPageSpec[] = [];
    const seenPageIds = new Set<string>();
    for (let i = 0; i < raw.pages.length; i += 1) {
      const item = raw.pages[i];
      if (!isRecord(item)) return { ok: false, error: `pages[${i}] must be an object` };
      const pid = typeof item.id === "string" ? item.id.trim() : "";
      if (!SUB_ID_RE.test(pid) || seenPageIds.has(pid)) {
        return { ok: false, error: `Invalid or duplicate pages[${i}].id '${pid}'` };
      }
      seenPageIds.add(pid);
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : pid;
      const kind = item.kind === "embed" ? "embed" : item.kind === "native" ? "native" : null;
      if (!kind) return { ok: false, error: `pages[${i}].kind must be 'native' or 'embed'` };
      let command: string[] | undefined;
      let pagePath: string | undefined;
      if (kind === "native") {
        const parsedCmd = asStringArray(item.command);
        if (!parsedCmd) return { ok: false, error: `pages[${i}].command is required for kind 'native'` };
        command = parsedCmd;
      } else {
        pagePath = typeof item.path === "string" && item.path.trim() ? item.path.trim() : "";
        if (!pagePath.startsWith("/")) return { ok: false, error: `pages[${i}].path must start with '/' for kind 'embed'` };
      }
      pages.push({
        id: pid,
        title,
        kind,
        command,
        path: pagePath,
        timeoutMs: clampInt(item.timeoutMs, 1_000, 60_000, 20_000),
        env: asStringMap(item.env),
        description: typeof item.description === "string" && item.description.trim() ? item.description.trim() : undefined,
      });
    }
    manifest.pages = pages;
  }

  if (raw.processes !== undefined) {
    if (!Array.isArray(raw.processes)) return { ok: false, error: "processes must be an array" };
    const processes: PluginProcessSpec[] = [];
    const seenProcIds = new Set<string>();
    for (let i = 0; i < raw.processes.length; i += 1) {
      const item = raw.processes[i];
      if (!isRecord(item)) return { ok: false, error: `processes[${i}] must be an object` };
      const pid = typeof item.id === "string" ? item.id.trim() : "";
      if (!SUB_ID_RE.test(pid) || seenProcIds.has(pid)) {
        return { ok: false, error: `Invalid or duplicate processes[${i}].id '${pid}'` };
      }
      seenProcIds.add(pid);
      const parsedCmd = asStringArray(item.command);
      if (!parsedCmd) return { ok: false, error: `processes[${i}].command must be a non-empty string array` };
      let port: number | undefined;
      if (item.port !== undefined) {
        if (typeof item.port !== "number" || !Number.isInteger(item.port) || item.port < 1024 || item.port > 65535) {
          return { ok: false, error: `processes[${i}].port must be an integer in 1024..65535` };
        }
        port = item.port;
      }
      const healthPath = typeof item.healthPath === "string" && item.healthPath.trim() ? item.healthPath.trim() : undefined;
      if (healthPath && !healthPath.startsWith("/")) {
        return { ok: false, error: `processes[${i}].healthPath must start with '/'` };
      }
      processes.push({
        id: pid,
        name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : pid,
        command: parsedCmd,
        port,
        healthPath,
        startupTimeoutMs: clampInt(item.startupTimeoutMs, 1_000, 60_000, 15_000),
        idleSleepMinutes: clampInt(item.idleSleepMinutes, 1, 1440, 15),
        env: asStringMap(item.env),
        description: typeof item.description === "string" && item.description.trim() ? item.description.trim() : undefined,
      });
    }
    manifest.processes = processes;
  }

  if (raw.tasks !== undefined) {
    if (!Array.isArray(raw.tasks)) return { ok: false, error: "tasks must be an array" };
    const tasks: PluginTaskSpec[] = [];
    const seenTaskIds = new Set<string>();
    for (let i = 0; i < raw.tasks.length; i += 1) {
      const item = raw.tasks[i];
      if (!isRecord(item)) return { ok: false, error: `tasks[${i}] must be an object` };
      const tid = typeof item.id === "string" ? item.id.trim() : "";
      if (!SUB_ID_RE.test(tid) || seenTaskIds.has(tid)) {
        return { ok: false, error: `Invalid or duplicate tasks[${i}].id '${tid}'` };
      }
      seenTaskIds.add(tid);
      const parsedCmd = asStringArray(item.command);
      if (!parsedCmd) return { ok: false, error: `tasks[${i}].command must be a non-empty string array` };
      tasks.push({
        id: tid,
        name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : tid,
        schedule: typeof item.schedule === "string" && item.schedule.trim() ? item.schedule.trim() : "按需 / Pulse 驱动",
        command: parsedCmd,
        enabled: item.enabled === undefined ? true : Boolean(item.enabled),
        timeoutMs: clampInt(item.timeoutMs, 1_000, 180_000, 60_000),
        env: asStringMap(item.env),
        description: typeof item.description === "string" && item.description.trim() ? item.description.trim() : undefined,
      });
    }
    manifest.tasks = tasks;
  }

  return { ok: true, manifest };
}

export function loadPlugins(
  stateDir?: string,
  options?: { pluginsDir?: string; includeDisabled?: boolean },
): { plugins: LoadedPlugin[]; errors: PluginLoadError[]; pluginsDir: string } {
  const pluginsDir = resolvePluginsDir(stateDir, options?.pluginsDir);
  if (!existsSync(pluginsDir)) {
    return { plugins: [], errors: [], pluginsDir };
  }

  const candidateFiles: Array<{ path: string; fallbackId: string }> = [];
  const entries = readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile() && extname(entry.name).toLowerCase() === ".json") {
      candidateFiles.push({
        path: join(pluginsDir, entry.name),
        fallbackId: basename(entry.name, ".json"),
      });
    } else if (entry.isDirectory()) {
      const nested = join(pluginsDir, entry.name, "plugin.json");
      if (existsSync(nested)) {
        candidateFiles.push({ path: nested, fallbackId: entry.name });
      }
    }
  }

  const plugins: LoadedPlugin[] = [];
  const errors: PluginLoadError[] = [];
  const seenIds = new Set<string>();

  for (const candidate of candidateFiles) {
    try {
      const parsed = JSON.parse(readFileSync(candidate.path, "utf8")) as unknown;
      const validated = validatePluginManifest(parsed, candidate.fallbackId);
      if (!validated.ok) {
        errors.push({ file: candidate.path, error: validated.error });
        continue;
      }
      if (seenIds.has(validated.manifest.id)) {
        errors.push({ file: candidate.path, error: `Duplicate plugin id '${validated.manifest.id}'` });
        continue;
      }
      seenIds.add(validated.manifest.id);
      if (!options?.includeDisabled && !validated.manifest.enabled) {
        continue;
      }
      plugins.push({ manifest: validated.manifest, manifestPath: candidate.path });
    } catch (err) {
      errors.push({
        file: candidate.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { plugins, errors, pluginsDir };
}

export function getPlugin(
  id: string,
  stateDir?: string,
  options?: { pluginsDir?: string; includeDisabled?: boolean },
): LoadedPlugin | undefined {
  const { plugins } = loadPlugins(stateDir, options);
  return plugins.find(p => p.manifest.id === id);
}

export function findPluginBySlashPrefix(
  prefix: string,
  stateDir?: string,
  options?: { pluginsDir?: string },
): LoadedPlugin | undefined {
  const normalized = prefix.trim().replace(/^\/+/, "").toLowerCase();
  if (!normalized) return undefined;
  const { plugins } = loadPlugins(stateDir, options);
  return plugins.find(p => p.manifest.slashCommand?.prefix === normalized);
}

export function findPluginBySource(
  source: string,
  stateDir?: string,
  options?: { pluginsDir?: string },
): LoadedPlugin | undefined {
  const { plugins } = loadPlugins(stateDir, options);
  return plugins.find(p => (p.manifest.collector?.source ?? p.manifest.id) === source);
}

export function installPluginManifest(
  raw: unknown,
  stateDir?: string,
  options?: { pluginsDir?: string },
): { ok: true; loaded: LoadedPlugin } | { ok: false; error: string } {
  const validated = validatePluginManifest(raw);
  if (!validated.ok) return validated;
  const pluginsDir = resolvePluginsDir(stateDir, options?.pluginsDir);
  mkdirSync(pluginsDir, { recursive: true, mode: 0o700 });
  const manifestPath = join(pluginsDir, `${validated.manifest.id}.json`);
  writeFileSync(manifestPath, JSON.stringify(validated.manifest, null, 2) + "\n", { mode: 0o600 });
  return { ok: true, loaded: { manifest: validated.manifest, manifestPath } };
}

export function setPluginEnabled(
  id: string,
  enabled: boolean,
  stateDir?: string,
  options?: { pluginsDir?: string },
): { ok: true; loaded: LoadedPlugin } | { ok: false; error: string } {
  const existing = getPlugin(id, stateDir, { pluginsDir: options?.pluginsDir, includeDisabled: true });
  if (!existing) return { ok: false, error: `Plugin '${id}' not found` };
  const raw = JSON.parse(readFileSync(existing.manifestPath, "utf8")) as Record<string, unknown>;
  raw.enabled = enabled;
  const validated = validatePluginManifest(raw, existing.manifest.id);
  if (!validated.ok) return validated;
  writeFileSync(existing.manifestPath, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
  return { ok: true, loaded: { manifest: validated.manifest, manifestPath: existing.manifestPath } };
}

export function setPluginTasksEnabled(
  id: string,
  tasksEnabled: boolean,
  stateDir?: string,
  options?: { pluginsDir?: string },
): { ok: true; loaded: LoadedPlugin } | { ok: false; error: string } {
  const existing = getPlugin(id, stateDir, { pluginsDir: options?.pluginsDir, includeDisabled: true });
  if (!existing) return { ok: false, error: `Plugin '${id}' not found` };
  const raw = JSON.parse(readFileSync(existing.manifestPath, "utf8")) as Record<string, unknown>;
  raw.tasksEnabled = tasksEnabled;
  const validated = validatePluginManifest(raw, existing.manifest.id);
  if (!validated.ok) return validated;
  writeFileSync(existing.manifestPath, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
  return { ok: true, loaded: { manifest: validated.manifest, manifestPath: existing.manifestPath } };
}

export function setPluginTaskEnabled(
  id: string,
  taskId: string,
  enabled: boolean,
  stateDir?: string,
  options?: { pluginsDir?: string },
): { ok: true; loaded: LoadedPlugin } | { ok: false; error: string } {
  const existing = getPlugin(id, stateDir, { pluginsDir: options?.pluginsDir, includeDisabled: true });
  if (!existing) return { ok: false, error: `Plugin '${id}' not found` };
  const raw = JSON.parse(readFileSync(existing.manifestPath, "utf8")) as Record<string, unknown>;
  if (!Array.isArray(raw.tasks)) return { ok: false, error: `Plugin '${id}' declares no tasks` };
  let matched = false;
  raw.tasks = raw.tasks.map((item) => {
    if (isRecord(item) && String(item.id || "").trim() === taskId) {
      matched = true;
      return { ...item, enabled };
    }
    return item;
  });
  if (!matched) return { ok: false, error: `Task '${taskId}' not found in plugin '${id}'` };
  const validated = validatePluginManifest(raw, existing.manifest.id);
  if (!validated.ok) return validated;
  writeFileSync(existing.manifestPath, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
  return { ok: true, loaded: { manifest: validated.manifest, manifestPath: existing.manifestPath } };
}

export function removePlugin(
  id: string,
  stateDir?: string,
  options?: { pluginsDir?: string },
): { ok: true; removedPath: string } | { ok: false; error: string } {
  const existing = getPlugin(id, stateDir, { pluginsDir: options?.pluginsDir, includeDisabled: true });
  if (!existing) return { ok: false, error: `Plugin '${id}' not found` };
  unlinkSync(existing.manifestPath);
  return { ok: true, removedPath: existing.manifestPath };
}

function canResolveExecutable(bin: string, cwd: string): boolean {
  const expanded = expandHome(bin);
  if (expanded.startsWith("/") || expanded.includes("/")) {
    const abs = expanded.startsWith("/") ? expanded : resolve(cwd, expanded);
    return existsSync(abs);
  }
  for (const dir of SEARCH_PATHS) {
    if (existsSync(join(dir, expanded))) return true;
  }
  return false;
}

export function inspectPluginHealth(loaded: LoadedPlugin): PluginHealth {
  const m = loaded.manifest;
  const issues: string[] = [];
  const cwdExists = existsSync(m.cwd);
  if (!cwdExists) issues.push(`cwd missing: ${m.cwd}`);

  const slots: string[] = [];
  const execChecks: Array<[string, string | undefined]> = [];

  if (m.collector) {
    slots.push("collector");
    execChecks.push(["collector", m.collector.command[0]]);
    if (m.collector.preCollect) execChecks.push(["collector.preCollect", m.collector.preCollect.command[0]]);
  }
  if (m.mcp) {
    slots.push("mcp");
    execChecks.push(["mcp.readonlyCommand", m.mcp.readonlyCommand[0]]);
    if (m.mcp.writeCommand) execChecks.push(["mcp.writeCommand", m.mcp.writeCommand[0]]);
  }
  if (m.actions) {
    slots.push("actions");
    if (m.actions.command) execChecks.push(["actions.command", m.actions.command[0]]);
  }
  if (m.slashCommand) {
    slots.push("slashCommand");
    execChecks.push(["slashCommand", m.slashCommand.command[0]]);
  }
  if (m.sidecar) {
    slots.push("sidecar");
    execChecks.push(["sidecar", m.sidecar.command[0]]);
  }
  if (m.configFile) {
    slots.push("configFile");
  }
  if (m.pages && m.pages.length > 0) {
    slots.push("pages");
    for (const p of m.pages) {
      if (p.kind === "native" && p.command?.[0]) execChecks.push([`pages.${p.id}`, p.command[0]]);
    }
  }
  if (m.processes && m.processes.length > 0) {
    slots.push("processes");
    for (const proc of m.processes) {
      execChecks.push([`processes.${proc.id}`, proc.command[0]]);
    }
  }
  if (m.tasks && m.tasks.length > 0) {
    slots.push("tasks");
    for (const t of m.tasks) {
      execChecks.push([`tasks.${t.id}`, t.command[0]]);
    }
  }

  for (const [label, bin] of execChecks) {
    if (bin && cwdExists && !canResolveExecutable(bin, m.cwd)) {
      issues.push(`${label} executable not found: ${bin}`);
    }
  }

  return {
    id: m.id,
    name: m.name,
    version: m.version,
    enabled: m.enabled,
    ok: issues.length === 0,
    cwdExists,
    slots,
    issues,
  };
}

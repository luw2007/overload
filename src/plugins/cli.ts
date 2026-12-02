import { existsSync, readFileSync } from "node:fs";
import {
  getPlugin,
  inspectPluginHealth,
  installPluginManifest,
  loadPlugins,
  removePlugin,
  setPluginEnabled,
  validatePluginManifest,
} from "./registry";
import { callPluginMcp, collectPluginSignals, listPluginMcpTools } from "./runtime";

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function usage(): never {
  console.error(
    "usage: overload plugins <list|show <id>|validate <file>|install <file>|enable <id>|disable <id>|remove <id>|collect <id> [--window-hours N]|tools <id> [--write]|read <id> <tool> [argsJson]|doctor> [--state-dir DIR] [--plugins-dir DIR]",
  );
  process.exit(2);
}

export async function runPluginsCli(args = process.argv.slice(2)): Promise<void> {
  const cmd = args[0];
  if (!cmd || cmd === "--help" || cmd === "-h") usage();

  const stateDir = argValue(args, "--state-dir");
  const pluginsDir = argValue(args, "--plugins-dir");
  const opts = { pluginsDir };

  if (cmd === "list") {
    const loaded = loadPlugins(stateDir, { ...opts, includeDisabled: true });
    console.log(JSON.stringify({
      pluginsDir: loaded.pluginsDir,
      plugins: loaded.plugins.map(p => ({
        manifest: p.manifest,
        manifestPath: p.manifestPath,
        health: inspectPluginHealth(p),
      })),
      errors: loaded.errors,
    }, null, 2));
    return;
  }

  if (cmd === "show") {
    const id = args[1];
    if (!id) usage();
    const loaded = getPlugin(id, stateDir, { ...opts, includeDisabled: true });
    if (!loaded) {
      console.error(`Plugin not found: ${id}`);
      process.exit(1);
    }
    console.log(JSON.stringify({
      manifest: loaded.manifest,
      manifestPath: loaded.manifestPath,
      health: inspectPluginHealth(loaded),
    }, null, 2));
    return;
  }

  if (cmd === "validate") {
    const file = args[1];
    if (!file || !existsSync(file)) {
      console.error(`Manifest file not found: ${file ?? "(missing)"}`);
      process.exit(2);
    }
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const res = validatePluginManifest(raw);
    if (!res.ok) {
      console.error(JSON.stringify({ ok: false, error: res.error }, null, 2));
      process.exit(2);
    }
    console.log(JSON.stringify({ ok: true, manifest: res.manifest }, null, 2));
    return;
  }

  if (cmd === "install") {
    const file = args[1];
    if (!file || !existsSync(file)) {
      console.error(`Manifest file not found: ${file ?? "(missing)"}`);
      process.exit(2);
    }
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const res = installPluginManifest(raw, stateDir, opts);
    if (!res.ok) {
      console.error(JSON.stringify({ ok: false, error: res.error }, null, 2));
      process.exit(2);
    }
    console.log(JSON.stringify({
      ok: true,
      id: res.loaded.manifest.id,
      manifestPath: res.loaded.manifestPath,
      health: inspectPluginHealth(res.loaded),
    }, null, 2));
    return;
  }

  if (cmd === "enable" || cmd === "disable") {
    const id = args[1];
    if (!id) usage();
    const res = setPluginEnabled(id, cmd === "enable", stateDir, opts);
    if (!res.ok) {
      console.error(res.error);
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, id, enabled: res.loaded.manifest.enabled }));
    return;
  }

  if (cmd === "remove") {
    const id = args[1];
    if (!id) usage();
    const res = removePlugin(id, stateDir, opts);
    if (!res.ok) {
      console.error(res.error);
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, id, removedPath: res.removedPath }));
    return;
  }

  if (cmd === "collect") {
    const id = args[1];
    if (!id) usage();
    const loaded = getPlugin(id, stateDir, opts);
    if (!loaded) {
      console.error(`Enabled plugin not found: ${id}`);
      process.exit(1);
    }
    const whRaw = Number(argValue(args, "--window-hours") ?? 24);
    const windowHours = Number.isFinite(whRaw) ? Math.max(1, Math.min(168, Math.round(whRaw))) : 24;
    const res = await collectPluginSignals(loaded.manifest, { windowHours, stateDir });
    console.log(JSON.stringify(res, null, 2));
    if (!res.summary.ok) process.exitCode = 1;
    return;
  }

  if (cmd === "tools") {
    const id = args[1];
    if (!id) usage();
    const loaded = getPlugin(id, stateDir, opts);
    if (!loaded) {
      console.error(`Enabled plugin not found: ${id}`);
      process.exit(1);
    }
    const mode = args.includes("--write") ? "write" : "readonly";
    const tools = await listPluginMcpTools(loaded.manifest, mode);
    console.log(JSON.stringify({ pluginId: id, mode, tools }, null, 2));
    return;
  }

  if (cmd === "read") {
    const id = args[1];
    const tool = args[2];
    if (!id || !tool) usage();
    const loaded = getPlugin(id, stateDir, opts);
    if (!loaded) {
      console.error(`Enabled plugin not found: ${id}`);
      process.exit(1);
    }
    const parsedArgs = args[3] ? (JSON.parse(args[3]) as Record<string, unknown>) : {};
    const result = await callPluginMcp(loaded.manifest, "readonly", tool, parsedArgs);
    console.log(JSON.stringify({ pluginId: id, tool, result }, null, 2));
    return;
  }

  if (cmd === "doctor") {
    const loaded = loadPlugins(stateDir, { ...opts, includeDisabled: true });
    const health = loaded.plugins.map(inspectPluginHealth);
    const unhealthyEnabled = health.filter(h => h.enabled && !h.ok);
    const ok = loaded.errors.length === 0 && unhealthyEnabled.length === 0;
    console.log(JSON.stringify({
      ok,
      pluginsDir: loaded.pluginsDir,
      health,
      errors: loaded.errors,
    }, null, 2));
    if (!ok) process.exitCode = 1;
    return;
  }

  usage();
}

import { isRecord } from "../proactive/types";
import {
  getPlugin,
  inspectPluginHealth,
  loadPlugins,
  setPluginEnabled,
  setPluginTaskEnabled,
  setPluginTasksEnabled,
} from "./registry";
import {
  collectPluginSignals,
  executePluginSlashCommand,
  fetchPluginNativePage,
  listPluginTasksWithState,
  readPluginConfigFile,
  runPluginDeclaredTask,
  runPluginPreCollect,
  writePluginConfigFile,
} from "./runtime";
import type { PluginSidecarManager } from "./sidecar";

function jsonNoStore(data: unknown, init?: ResponseInit): Response {
  return Response.json(data, {
    ...init,
    headers: {
      "cache-control": "no-store",
      ...(init?.headers ?? {}),
    },
  });
}

export interface PluginRouteOptions {
  stateDir?: string;
  pluginsDir?: string;
  sidecars: PluginSidecarManager;
}

export async function pluginRoute(
  request: Request,
  url: URL,
  options: PluginRouteOptions,
): Promise<Response | null> {
  const path = url.pathname;
  if (
    path !== "/api/plugins"
    && !path.startsWith("/api/plugins/")
    && !path.startsWith("/plugins/")
  ) {
    return null;
  }

  // Sidecar reverse proxy: /plugins/:id/sidecar(/*)
  const sidecarProxyMatch = path.match(/^\/plugins\/([^/]+)\/sidecar(\/.*)?$/);
  if (sidecarProxyMatch) {
    if (!sidecarProxyMatch[2]) {
      return Response.redirect(`${path}/${url.search}`, 308);
    }
    const id = decodeURIComponent(sidecarProxyMatch[1]!);
    const subPath = sidecarProxyMatch[2];
    const loaded = getPlugin(id, options.stateDir, { pluginsDir: options.pluginsDir, includeDisabled: true });
    if (!loaded) return jsonNoStore({ error: "plugin not found" }, { status: 404 });
    if (!loaded.manifest.enabled) return jsonNoStore({ error: "plugin is disabled" }, { status: 409 });
    if (!loaded.manifest.sidecar) return jsonNoStore({ error: "plugin has no sidecar slot" }, { status: 404 });
    try {
      return await options.sidecars.proxyRequest(loaded.manifest, subPath, request);
    } catch (err) {
      return jsonNoStore(
        { error: err instanceof Error ? err.message : String(err) },
        { status: 502 },
      );
    }
  }

  if (request.method === "GET" && path === "/api/plugins") {
    const { plugins, errors, pluginsDir } = loadPlugins(options.stateDir, {
      pluginsDir: options.pluginsDir,
      includeDisabled: true,
    });
    return jsonNoStore({
      pluginsDir,
      plugins: plugins.map(loaded => ({
        manifest: loaded.manifest,
        manifestPath: loaded.manifestPath,
        health: inspectPluginHealth(loaded),
        sidecar: loaded.manifest.sidecar ? options.sidecars.status(loaded.manifest.id) : null,
        processes: options.sidecars.listProcesses(loaded.manifest),
        tasks: listPluginTasksWithState(loaded.manifest, options.stateDir),
        pages: loaded.manifest.pages ?? [],
        configFile: loaded.manifest.configFile ? readPluginConfigFile(loaded.manifest) : null,
      })),
      errors,
    });
  }

  const singleMatch = path.match(/^\/api\/plugins\/([^/]+)$/);
  if (request.method === "GET" && singleMatch) {
    const id = decodeURIComponent(singleMatch[1]!);
    const loaded = getPlugin(id, options.stateDir, { pluginsDir: options.pluginsDir, includeDisabled: true });
    if (!loaded) return jsonNoStore({ error: "plugin not found" }, { status: 404 });
    return jsonNoStore({
      manifest: loaded.manifest,
      manifestPath: loaded.manifestPath,
      health: inspectPluginHealth(loaded),
      sidecar: loaded.manifest.sidecar ? options.sidecars.status(loaded.manifest.id) : null,
      processes: options.sidecars.listProcesses(loaded.manifest),
      tasks: listPluginTasksWithState(loaded.manifest, options.stateDir),
      pages: loaded.manifest.pages ?? [],
      configFile: readPluginConfigFile(loaded.manifest),
    });
  }

  const toggleMatch = path.match(/^\/api\/plugins\/([^/]+)\/toggle$/);
  if (request.method === "POST" && toggleMatch) {
    const id = decodeURIComponent(toggleMatch[1]!);
    let body: Record<string, unknown> = {};
    try {
      const parsed = (await request.json()) as unknown;
      if (isRecord(parsed)) body = parsed;
    } catch {
      return jsonNoStore({ error: "JSON object required" }, { status: 400 });
    }
    if (typeof body.enabled !== "boolean") {
      return jsonNoStore({ error: "boolean 'enabled' is required" }, { status: 400 });
    }
    const updated = setPluginEnabled(id, body.enabled, options.stateDir, { pluginsDir: options.pluginsDir });
    if (!updated.ok) return jsonNoStore({ error: updated.error }, { status: 404 });
    if (!body.enabled) {
      options.sidecars.stopPluginAll(id);
    }
    return jsonNoStore({
      ok: true,
      manifest: updated.loaded.manifest,
      health: inspectPluginHealth(updated.loaded),
      sidecar: updated.loaded.manifest.sidecar ? options.sidecars.status(id) : null,
    });
  }

  const tasksToggleMatch = path.match(/^\/api\/plugins\/([^/]+)\/tasks\/toggle$/);
  if (request.method === "POST" && tasksToggleMatch) {
    const id = decodeURIComponent(tasksToggleMatch[1]!);
    let body: Record<string, unknown> = {};
    try {
      const parsed = (await request.json()) as unknown;
      if (isRecord(parsed)) body = parsed;
    } catch {
      return jsonNoStore({ error: "JSON object required" }, { status: 400 });
    }
    if (typeof body.tasksEnabled !== "boolean") {
      return jsonNoStore({ error: "boolean 'tasksEnabled' is required" }, { status: 400 });
    }
    const updated = setPluginTasksEnabled(id, body.tasksEnabled, options.stateDir, { pluginsDir: options.pluginsDir });
    if (!updated.ok) return jsonNoStore({ error: updated.error }, { status: 404 });
    return jsonNoStore({
      ok: true,
      manifest: updated.loaded.manifest,
      health: inspectPluginHealth(updated.loaded),
      sidecar: updated.loaded.manifest.sidecar ? options.sidecars.status(id) : null,
    });
  }

  const runMatch = path.match(/^\/api\/plugins\/([^/]+)\/run$/);
  if (request.method === "POST" && runMatch) {
    const id = decodeURIComponent(runMatch[1]!);
    const loaded = getPlugin(id, options.stateDir, { pluginsDir: options.pluginsDir, includeDisabled: true });
    if (!loaded) return jsonNoStore({ error: "plugin not found" }, { status: 404 });
    if (!loaded.manifest.enabled) return jsonNoStore({ error: "plugin is disabled" }, { status: 409 });
    if (!loaded.manifest.collector) return jsonNoStore({ error: "plugin has no collector slot" }, { status: 400 });
    let preCollectRan = false;
    if (loaded.manifest.collector.preCollect) {
      await runPluginPreCollect(loaded.manifest, { dryRun: false, stateDir: options.stateDir, force: true });
      preCollectRan = true;
    }
    const res = await collectPluginSignals(loaded.manifest, {
      windowHours: 24,
      stateDir: options.stateDir,
      force: true,
    });
    return jsonNoStore({ ok: res.summary.ok, preCollectRan, summary: res.summary, items: res.items });
  }

  const startSidecarMatch = path.match(/^\/api\/plugins\/([^/]+)\/sidecar\/start$/);
  if (request.method === "POST" && startSidecarMatch) {
    const id = decodeURIComponent(startSidecarMatch[1]!);
    const loaded = getPlugin(id, options.stateDir, { pluginsDir: options.pluginsDir, includeDisabled: true });
    if (!loaded) return jsonNoStore({ error: "plugin not found" }, { status: 404 });
    if (!loaded.manifest.enabled) return jsonNoStore({ error: "plugin is disabled" }, { status: 409 });
    if (!loaded.manifest.sidecar) return jsonNoStore({ error: "plugin has no sidecar slot" }, { status: 404 });
    try {
      await options.sidecars.ensureStarted(loaded.manifest);
      return jsonNoStore({
        ok: true,
        pluginId: id,
        sidecar: options.sidecars.status(id),
        url: `/plugins/${encodeURIComponent(id)}/sidecar/`,
      });
    } catch (err) {
      return jsonNoStore({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
    }
  }

  const collectMatch = path.match(/^\/api\/plugins\/([^/]+)\/collect$/);
  if (request.method === "POST" && collectMatch) {
    const id = decodeURIComponent(collectMatch[1]!);
    const loaded = getPlugin(id, options.stateDir, { pluginsDir: options.pluginsDir, includeDisabled: true });
    if (!loaded) return jsonNoStore({ error: "plugin not found" }, { status: 404 });
    if (!loaded.manifest.enabled) return jsonNoStore({ error: "plugin is disabled" }, { status: 409 });
    if (!loaded.manifest.collector) return jsonNoStore({ error: "plugin has no collector slot" }, { status: 400 });
    let windowHours = 24;
    try {
      const parsed = (await request.json()) as unknown;
      if (isRecord(parsed) && typeof parsed.windowHours === "number" && Number.isFinite(parsed.windowHours)) {
        windowHours = Math.max(1, Math.min(168, Math.round(parsed.windowHours)));
      }
    } catch {}
    const res = await collectPluginSignals(loaded.manifest, { windowHours, stateDir: options.stateDir });
    return jsonNoStore({ ok: res.summary.ok, summary: res.summary, items: res.items });
  }

  const configMatch = path.match(/^\/api\/plugins\/([^/]+)\/config$/);
  if ((request.method === "POST" || request.method === "PATCH") && configMatch) {
    const id = decodeURIComponent(configMatch[1]!);
    const loaded = getPlugin(id, options.stateDir, { pluginsDir: options.pluginsDir, includeDisabled: true });
    if (!loaded) return jsonNoStore({ error: "plugin not found" }, { status: 404 });
    let body: Record<string, unknown> = {};
    try {
      const parsed = (await request.json()) as unknown;
      if (isRecord(parsed)) body = parsed;
    } catch {
      return jsonNoStore({ error: "JSON object required" }, { status: 400 });
    }
    const patch = isRecord(body.patch) ? body.patch : body;
    const saved = writePluginConfigFile(loaded.manifest, patch);
    if (!saved.ok) {
      return jsonNoStore({ error: saved.error }, { status: saved.status });
    }
    return jsonNoStore({
      ok: true,
      pluginId: id,
      updatedKeys: saved.updatedKeys,
      configFile: readPluginConfigFile(loaded.manifest),
    });
  }

  const slashMatch = path.match(/^\/api\/plugins\/([^/]+)\/slash$/);
  if (request.method === "POST" && slashMatch) {
    const id = decodeURIComponent(slashMatch[1]!);
    const loaded = getPlugin(id, options.stateDir, { pluginsDir: options.pluginsDir, includeDisabled: true });
    if (!loaded) return jsonNoStore({ error: "plugin not found" }, { status: 404 });
    if (!loaded.manifest.enabled) return jsonNoStore({ error: "plugin is disabled" }, { status: 409 });
    if (!loaded.manifest.slashCommand) return jsonNoStore({ error: "plugin has no slashCommand slot" }, { status: 404 });
    let body: Record<string, unknown> = {};
    try {
      const parsed = (await request.json()) as unknown;
      if (isRecord(parsed)) body = parsed;
    } catch {
      return jsonNoStore({ error: "JSON object required" }, { status: 400 });
    }
    const rawArgs = Array.isArray(body.args)
      ? body.args.map((v) => String(v ?? "").trim()).filter(Boolean)
      : String(body.argsText ?? "").trim().split(/\s+/).filter(Boolean);
    const argsText = rawArgs.join(" ");
    const output = await executePluginSlashCommand(loaded.manifest, {
      prefix: loaded.manifest.slashCommand.prefix,
      argsText,
      args: rawArgs,
      owner: "operator",
      eventId: `web-slash-${Date.now()}`,
      stateDir: options.stateDir,
    });
    return jsonNoStore({
      ok: true,
      pluginId: id,
      prefix: loaded.manifest.slashCommand.prefix,
      argsText,
      output,
    });
  }

  const pageMatch = path.match(/^\/api\/plugins\/([^/]+)\/pages\/([^/]+)$/);
  if (request.method === "GET" && pageMatch) {
    const id = decodeURIComponent(pageMatch[1]!);
    const pageId = decodeURIComponent(pageMatch[2]!);
    const loaded = getPlugin(id, options.stateDir, { pluginsDir: options.pluginsDir, includeDisabled: true });
    if (!loaded) return jsonNoStore({ error: "plugin not found" }, { status: 404 });
    if (!loaded.manifest.enabled) return jsonNoStore({ error: "plugin is disabled" }, { status: 409 });
    const pageSpec = (loaded.manifest.pages ?? []).find((p) => p.id === pageId);
    if (!pageSpec) return jsonNoStore({ error: `page '${pageId}' not found` }, { status: 404 });
    if (pageSpec.kind === "embed") {
      return jsonNoStore({ ok: true, pageId, kind: "embed", path: pageSpec.path, title: pageSpec.title });
    }
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => { query[k] = v; });
    try {
      const page = await fetchPluginNativePage(loaded.manifest, pageSpec, query);
      return jsonNoStore({ ok: true, pageId, kind: "native", page });
    } catch (err) {
      return jsonNoStore({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
    }
  }

  const procsListMatch = path.match(/^\/api\/plugins\/([^/]+)\/processes$/);
  if (request.method === "GET" && procsListMatch) {
    const id = decodeURIComponent(procsListMatch[1]!);
    const loaded = getPlugin(id, options.stateDir, { pluginsDir: options.pluginsDir, includeDisabled: true });
    if (!loaded) return jsonNoStore({ error: "plugin not found" }, { status: 404 });
    return jsonNoStore({ ok: true, pluginId: id, processes: options.sidecars.listProcesses(loaded.manifest) });
  }

  const procLogsMatch = path.match(/^\/api\/plugins\/([^/]+)\/processes\/([^/]+)\/logs$/);
  if (request.method === "GET" && procLogsMatch) {
    const id = decodeURIComponent(procLogsMatch[1]!);
    const procId = decodeURIComponent(procLogsMatch[2]!);
    const limit = Number(url.searchParams.get("limit") || "80");
    return jsonNoStore({
      ok: true,
      pluginId: id,
      processId: procId,
      lines: options.sidecars.getLogs(id, procId, Number.isFinite(limit) ? limit : 80),
    });
  }

  const procCtrlMatch = path.match(/^\/api\/plugins\/([^/]+)\/processes\/([^/]+)\/(start|stop|restart)$/);
  if (request.method === "POST" && procCtrlMatch) {
    const id = decodeURIComponent(procCtrlMatch[1]!);
    const procId = decodeURIComponent(procCtrlMatch[2]!);
    const op = procCtrlMatch[3]!;
    const loaded = getPlugin(id, options.stateDir, { pluginsDir: options.pluginsDir, includeDisabled: true });
    if (!loaded) return jsonNoStore({ error: "plugin not found" }, { status: 404 });
    if (op !== "stop" && !loaded.manifest.enabled) {
      return jsonNoStore({ error: "plugin is disabled" }, { status: 409 });
    }
    try {
      if (op === "start") await options.sidecars.startProcess(loaded.manifest, procId);
      else if (op === "restart") await options.sidecars.restartProcess(loaded.manifest, procId);
      else options.sidecars.stopProcess(id, procId);
      return jsonNoStore({
        ok: true,
        pluginId: id,
        processId: procId,
        processes: options.sidecars.listProcesses(loaded.manifest),
        sidecar: loaded.manifest.sidecar ? options.sidecars.status(id) : null,
      });
    } catch (err) {
      return jsonNoStore({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
    }
  }

  const taskToggleMatch = path.match(/^\/api\/plugins\/([^/]+)\/tasks\/([^/]+)\/toggle$/);
  if (request.method === "POST" && taskToggleMatch) {
    const id = decodeURIComponent(taskToggleMatch[1]!);
    const taskId = decodeURIComponent(taskToggleMatch[2]!);
    let body: Record<string, unknown> = {};
    try {
      const parsed = (await request.json()) as unknown;
      if (isRecord(parsed)) body = parsed;
    } catch {
      return jsonNoStore({ error: "JSON object required" }, { status: 400 });
    }
    if (typeof body.enabled !== "boolean") {
      return jsonNoStore({ error: "boolean 'enabled' is required" }, { status: 400 });
    }
    const updated = setPluginTaskEnabled(id, taskId, body.enabled, options.stateDir, { pluginsDir: options.pluginsDir });
    if (!updated.ok) return jsonNoStore({ error: updated.error }, { status: 404 });
    return jsonNoStore({
      ok: true,
      pluginId: id,
      taskId,
      tasks: listPluginTasksWithState(updated.loaded.manifest, options.stateDir),
    });
  }

  const taskRunMatch = path.match(/^\/api\/plugins\/([^/]+)\/tasks\/([^/]+)\/run$/);
  if (request.method === "POST" && taskRunMatch) {
    const id = decodeURIComponent(taskRunMatch[1]!);
    const taskId = decodeURIComponent(taskRunMatch[2]!);
    const loaded = getPlugin(id, options.stateDir, { pluginsDir: options.pluginsDir, includeDisabled: true });
    if (!loaded) return jsonNoStore({ error: "plugin not found" }, { status: 404 });
    if (!loaded.manifest.enabled) return jsonNoStore({ error: "plugin is disabled" }, { status: 409 });
    const taskSpec = (loaded.manifest.tasks ?? []).find((t) => t.id === taskId);
    if (!taskSpec) return jsonNoStore({ error: `task '${taskId}' not found` }, { status: 404 });
    const runRes = await runPluginDeclaredTask(loaded.manifest, taskSpec, { stateDir: options.stateDir });
    return jsonNoStore({
      ok: runRes.ok,
      pluginId: id,
      taskId,
      record: runRes.record,
      output: runRes.output,
      tasks: listPluginTasksWithState(loaded.manifest, options.stateDir),
    });
  }

  const stopSidecarMatch = path.match(/^\/api\/plugins\/([^/]+)\/sidecar\/stop$/);
  if (request.method === "POST" && stopSidecarMatch) {
    const id = decodeURIComponent(stopSidecarMatch[1]!);
    const stopped = options.sidecars.stop(id);
    return jsonNoStore({ ok: true, pluginId: id, stopped, sidecar: options.sidecars.status(id) });
  }

  return null;
}

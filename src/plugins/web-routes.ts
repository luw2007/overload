import { isRecord } from "../proactive/types";
import { getPlugin, inspectPluginHealth, loadPlugins, setPluginEnabled, setPluginTasksEnabled } from "./registry";
import { collectPluginSignals, readPluginConfigFile, runPluginPreCollect } from "./runtime";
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
      options.sidecars.stop(id);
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

  const stopSidecarMatch = path.match(/^\/api\/plugins\/([^/]+)\/sidecar\/stop$/);
  if (request.method === "POST" && stopSidecarMatch) {
    const id = decodeURIComponent(stopSidecarMatch[1]!);
    const stopped = options.sidecars.stop(id);
    return jsonNoStore({ ok: true, pluginId: id, stopped, sidecar: options.sidecars.status(id) });
  }

  return null;
}

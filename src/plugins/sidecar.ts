import { resolvePluginExecutable } from "./runtime";
import type { PluginManifest } from "./types";

export interface SidecarStatus {
  pluginId: string;
  running: boolean;
  port?: number;
  pid?: number;
  startedAt?: string;
  lastAccessAt?: string;
  idleSleepMinutes: number;
}

interface RunningSidecar {
  pluginId: string;
  proc: ReturnType<typeof Bun.spawn>;
  port: number;
  startedAt: string;
  lastAccessAt: number;
  idleSleepMinutes: number;
  idleTimer: ReturnType<typeof setTimeout>;
}

function allocateLoopbackPort(): number {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  const port = probe.port;
  probe.stop(true);
  if (!port) throw new Error("Failed to allocate ephemeral loopback port");
  return port;
}

export class PluginSidecarManager {
  private readonly running = new Map<string, RunningSidecar>();
  private readonly starting = new Map<string, Promise<RunningSidecar>>();

  private resetIdleTimer(entry: RunningSidecar): void {
    clearTimeout(entry.idleTimer);
    const ms = entry.idleSleepMinutes * 60_000;
    entry.idleTimer = setTimeout(() => {
      this.stop(entry.pluginId);
    }, ms);
    entry.idleTimer.unref?.();
  }

  async ensureStarted(plugin: PluginManifest): Promise<RunningSidecar> {
    if (!plugin.enabled) throw new Error(`Plugin '${plugin.id}' is disabled`);
    if (!plugin.sidecar) throw new Error(`Plugin '${plugin.id}' does not declare a sidecar slot`);

    const existing = this.running.get(plugin.id);
    if (existing && existing.proc.exitCode === null) {
      existing.lastAccessAt = Date.now();
      this.resetIdleTimer(existing);
      return existing;
    }
    if (existing) {
      clearTimeout(existing.idleTimer);
      this.running.delete(plugin.id);
    }

    const pending = this.starting.get(plugin.id);
    if (pending) return pending;

    const launchPromise = this.spawnAndWait(plugin);
    this.starting.set(plugin.id, launchPromise);
    try {
      return await launchPromise;
    } finally {
      this.starting.delete(plugin.id);
    }
  }

  private async spawnAndWait(plugin: PluginManifest): Promise<RunningSidecar> {
    const slot = plugin.sidecar!;
    const port = slot.port ?? allocateLoopbackPort();
    const healthPath = slot.healthPath ?? "/";
    const startupTimeoutMs = slot.startupTimeoutMs ?? 15_000;
    const idleSleepMinutes = slot.idleSleepMinutes ?? 15;

    const bin = resolvePluginExecutable(slot.command[0]!, plugin.cwd);
    const proc = Bun.spawn([bin, ...slot.command.slice(1)], {
      cwd: plugin.cwd,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      env: {
        ...process.env,
        PYTHONUTF8: "1",
        OVERLOAD_PLUGIN_ID: plugin.id,
        OVERLOAD_PLUGIN_CWD: plugin.cwd,
        OVERLOAD_SIDECAR_HOST: "127.0.0.1",
        OVERLOAD_SIDECAR_PORT: String(port),
        ...(slot.env ?? {}),
      },
    });

    const deadline = Date.now() + startupTimeoutMs;
    const healthUrl = `http://127.0.0.1:${port}${healthPath}`;
    let ready = false;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        throw new Error(`Sidecar '${plugin.id}' exited prematurely with code ${proc.exitCode}`);
      }
      try {
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(800) });
        if (res.status < 500) {
          ready = true;
          break;
        }
      } catch {
        // Not listening yet
      }
      await Bun.sleep(150);
    }

    if (!ready) {
      try { proc.kill("SIGTERM"); } catch {}
      throw new Error(`Sidecar '${plugin.id}' failed readiness probe (${healthUrl}) within ${startupTimeoutMs}ms`);
    }

    const entry: RunningSidecar = {
      pluginId: plugin.id,
      proc,
      port,
      startedAt: new Date().toISOString(),
      lastAccessAt: Date.now(),
      idleSleepMinutes,
      idleTimer: setTimeout(() => {}, 0),
    };
    clearTimeout(entry.idleTimer);
    this.resetIdleTimer(entry);
    this.running.set(plugin.id, entry);

    void proc.exited.then(() => {
      const current = this.running.get(plugin.id);
      if (current === entry) {
        clearTimeout(entry.idleTimer);
        this.running.delete(plugin.id);
      }
    });

    return entry;
  }

  async proxyRequest(plugin: PluginManifest, subPath: string, request: Request): Promise<Response> {
    const entry = await this.ensureStarted(plugin);
    entry.lastAccessAt = Date.now();
    this.resetIdleTimer(entry);

    const reqUrl = new URL(request.url);
    const normalizedSub = subPath.startsWith("/") ? subPath : `/${subPath}`;
    const targetUrl = `http://127.0.0.1:${entry.port}${normalizedSub}${reqUrl.search}`;

    const headers = new Headers();
    for (const [key, val] of request.headers.entries()) {
      const lower = key.toLowerCase();
      if (lower === "host" || lower === "connection" || lower === "content-length") continue;
      headers.set(key, val);
    }

    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const body = hasBody ? await request.arrayBuffer() : undefined;

    const upstream = await fetch(targetUrl, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });

    const outHeaders = new Headers(upstream.headers);
    outHeaders.set("cache-control", "no-store");
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  }

  status(pluginId?: string): SidecarStatus | SidecarStatus[] {
    if (pluginId) {
      const entry = this.running.get(pluginId);
      if (!entry || entry.proc.exitCode !== null) {
        return { pluginId, running: false, idleSleepMinutes: 15 };
      }
      return {
        pluginId,
        running: true,
        port: entry.port,
        pid: entry.proc.pid,
        startedAt: entry.startedAt,
        lastAccessAt: new Date(entry.lastAccessAt).toISOString(),
        idleSleepMinutes: entry.idleSleepMinutes,
      };
    }
    const list: SidecarStatus[] = [];
    for (const [id, entry] of this.running.entries()) {
      if (entry.proc.exitCode !== null) continue;
      list.push({
        pluginId: id,
        running: true,
        port: entry.port,
        pid: entry.proc.pid,
        startedAt: entry.startedAt,
        lastAccessAt: new Date(entry.lastAccessAt).toISOString(),
        idleSleepMinutes: entry.idleSleepMinutes,
      });
    }
    return list;
  }

  stop(pluginId: string): boolean {
    const entry = this.running.get(pluginId);
    if (!entry) return false;
    clearTimeout(entry.idleTimer);
    this.running.delete(pluginId);
    try { entry.proc.kill("SIGTERM"); } catch {}
    return true;
  }

  stopAll(): void {
    for (const id of [...this.running.keys()]) {
      this.stop(id);
    }
  }
}

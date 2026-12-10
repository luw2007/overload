import { resolvePluginExecutable } from "./runtime";
import type { PluginManifest, PluginProcessSpec } from "./types";

const MAX_LOG_LINES = 200;

export interface SidecarStatus {
  pluginId: string;
  processId?: string;
  name?: string;
  description?: string;
  running: boolean;
  port?: number;
  pid?: number;
  healthPath?: string;
  startedAt?: string;
  lastAccessAt?: string;
  lastExitCode?: number | null;
  logCount?: number;
  idleSleepMinutes: number;
}

interface RunningProcess {
  key: string;
  pluginId: string;
  processId: string;
  name: string;
  description?: string;
  healthPath?: string;
  proc: ReturnType<typeof Bun.spawn>;
  port?: number;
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

function processKey(pluginId: string, processId: string): string {
  return `${pluginId}:${processId}`;
}

export function resolvePluginProcessSpecs(plugin: PluginManifest): PluginProcessSpec[] {
  const specs: PluginProcessSpec[] = [];
  const seen = new Set<string>();
  if (Array.isArray(plugin.processes)) {
    for (const p of plugin.processes) {
      specs.push(p);
      seen.add(p.id);
    }
  }
  if (plugin.sidecar && !seen.has("sidecar")) {
    specs.unshift({
      id: "sidecar",
      name: `${plugin.name} 工作台 (sidecar)`,
      command: plugin.sidecar.command,
      port: plugin.sidecar.port,
      healthPath: plugin.sidecar.healthPath ?? "/",
      startupTimeoutMs: plugin.sidecar.startupTimeoutMs ?? 15_000,
      idleSleepMinutes: plugin.sidecar.idleSleepMinutes ?? 15,
      env: plugin.sidecar.env,
      description: "插件内置 HTTP 工作台服务（支持按需唤醒与空闲自动休眠）",
    });
  }
  return specs;
}

export class PluginSidecarManager {
  private readonly running = new Map<string, RunningProcess>();
  private readonly starting = new Map<string, Promise<RunningProcess>>();
  private readonly logBuffers = new Map<string, string[]>();
  private readonly lastExitCodes = new Map<string, number | null>();

  private appendLog(key: string, stream: "stdout" | "stderr", chunk: string): void {
    let buf = this.logBuffers.get(key);
    if (!buf) {
      buf = [];
      this.logBuffers.set(key, buf);
    }
    const ts = new Date().toISOString().slice(11, 19);
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.trim()) continue;
      buf.push(`[${ts} ${stream}] ${line.slice(0, 400)}`);
      if (buf.length > MAX_LOG_LINES) buf.shift();
    }
  }

  private pumpStream(key: string, streamName: "stdout" | "stderr", stream: unknown): void {
    if (!stream || typeof (stream as ReadableStream<Uint8Array>).getReader !== "function") return;
    const reader = (stream as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) this.appendLog(key, streamName, decoder.decode(value, { stream: true }));
        }
      } catch {
        // Ignore stream close errors on process exit
      } finally {
        try { reader.releaseLock(); } catch {}
      }
    })();
  }

  private resetIdleTimer(entry: RunningProcess): void {
    clearTimeout(entry.idleTimer);
    const ms = entry.idleSleepMinutes * 60_000;
    entry.idleTimer = setTimeout(() => {
      this.stopProcess(entry.pluginId, entry.processId);
    }, ms);
    entry.idleTimer.unref?.();
  }

  async ensureStarted(plugin: PluginManifest): Promise<RunningProcess> {
    if (!plugin.sidecar) throw new Error(`Plugin '${plugin.id}' does not declare a sidecar slot`);
    return this.startProcess(plugin, "sidecar");
  }

  async startProcess(plugin: PluginManifest, processId: string): Promise<RunningProcess> {
    if (!plugin.enabled) throw new Error(`Plugin '${plugin.id}' is disabled`);
    const spec = resolvePluginProcessSpecs(plugin).find((p) => p.id === processId);
    if (!spec) throw new Error(`Process '${processId}' not declared in plugin '${plugin.id}'`);

    const key = processKey(plugin.id, processId);
    const existing = this.running.get(key);
    if (existing && existing.proc.exitCode === null) {
      existing.lastAccessAt = Date.now();
      this.resetIdleTimer(existing);
      return existing;
    }
    if (existing) {
      clearTimeout(existing.idleTimer);
      this.running.delete(key);
    }

    const pending = this.starting.get(key);
    if (pending) return pending;

    const launchPromise = this.spawnAndWait(plugin, spec);
    this.starting.set(key, launchPromise);
    try {
      return await launchPromise;
    } finally {
      this.starting.delete(key);
    }
  }

  async restartProcess(plugin: PluginManifest, processId: string): Promise<RunningProcess> {
    this.stopProcess(plugin.id, processId);
    await Bun.sleep(150);
    return this.startProcess(plugin, processId);
  }

  private async spawnAndWait(plugin: PluginManifest, spec: PluginProcessSpec): Promise<RunningProcess> {
    const key = processKey(plugin.id, spec.id);
    const needsPort = spec.id === "sidecar" || Boolean(spec.healthPath) || spec.port !== undefined;
    const port = needsPort ? (spec.port ?? allocateLoopbackPort()) : undefined;
    const healthPath = spec.healthPath ?? (spec.id === "sidecar" ? "/" : undefined);
    const startupTimeoutMs = spec.startupTimeoutMs ?? 15_000;
    const idleSleepMinutes = spec.idleSleepMinutes ?? 15;

    const bin = resolvePluginExecutable(spec.command[0]!, plugin.cwd);
    const proc = Bun.spawn([bin, ...spec.command.slice(1)], {
      cwd: plugin.cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        PYTHONUTF8: "1",
        PYTHONUNBUFFERED: "1",
        OVERLOAD_PLUGIN_ID: plugin.id,
        OVERLOAD_PLUGIN_PROCESS_ID: spec.id,
        OVERLOAD_PLUGIN_CWD: plugin.cwd,
        ...(port !== undefined ? { OVERLOAD_SIDECAR_HOST: "127.0.0.1", OVERLOAD_SIDECAR_PORT: String(port) } : {}),
        ...(spec.env ?? {}),
      },
    });

    this.appendLog(key, "stdout", `spawn pid=${proc.pid}${port ? ` port=${port}` : ""} cmd=${spec.command.join(" ")}`);
    this.pumpStream(key, "stdout", proc.stdout);
    this.pumpStream(key, "stderr", proc.stderr);

    if (port !== undefined && healthPath) {
      const deadline = Date.now() + startupTimeoutMs;
      const healthUrl = `http://127.0.0.1:${port}${healthPath}`;
      let ready = false;
      while (Date.now() < deadline) {
        if (proc.exitCode !== null) {
          this.lastExitCodes.set(key, proc.exitCode);
          throw new Error(`Process '${plugin.id}:${spec.id}' exited prematurely with code ${proc.exitCode}`);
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
        throw new Error(`Process '${plugin.id}:${spec.id}' failed readiness probe (${healthUrl}) within ${startupTimeoutMs}ms`);
      }
    } else {
      await Bun.sleep(200);
      if (proc.exitCode !== null) {
        this.lastExitCodes.set(key, proc.exitCode);
        throw new Error(`Process '${plugin.id}:${spec.id}' exited prematurely with code ${proc.exitCode}`);
      }
    }

    const entry: RunningProcess = {
      key,
      pluginId: plugin.id,
      processId: spec.id,
      name: spec.name,
      description: spec.description,
      healthPath,
      proc,
      port,
      startedAt: new Date().toISOString(),
      lastAccessAt: Date.now(),
      idleSleepMinutes,
      idleTimer: setTimeout(() => {}, 0),
    };
    clearTimeout(entry.idleTimer);
    this.resetIdleTimer(entry);
    this.running.set(key, entry);
    this.lastExitCodes.set(key, null);

    void proc.exited.then((code) => {
      this.lastExitCodes.set(key, code);
      this.appendLog(key, "stderr", `process exited code=${code}`);
      const current = this.running.get(key);
      if (current === entry) {
        clearTimeout(entry.idleTimer);
        this.running.delete(key);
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

  processStatus(pluginId: string, spec: PluginProcessSpec): SidecarStatus {
    const key = processKey(pluginId, spec.id);
    const entry = this.running.get(key);
    const logCount = this.logBuffers.get(key)?.length ?? 0;
    const lastExitCode = this.lastExitCodes.get(key) ?? null;
    if (!entry || entry.proc.exitCode !== null) {
      return {
        pluginId,
        processId: spec.id,
        name: spec.name,
        description: spec.description,
        healthPath: spec.healthPath,
        running: false,
        lastExitCode,
        logCount,
        idleSleepMinutes: spec.idleSleepMinutes ?? 15,
      };
    }
    return {
      pluginId,
      processId: spec.id,
      name: spec.name,
      description: spec.description,
      healthPath: entry.healthPath,
      running: true,
      port: entry.port,
      pid: entry.proc.pid,
      startedAt: entry.startedAt,
      lastAccessAt: new Date(entry.lastAccessAt).toISOString(),
      lastExitCode: null,
      logCount,
      idleSleepMinutes: entry.idleSleepMinutes,
    };
  }

  listProcesses(plugin: PluginManifest): SidecarStatus[] {
    return resolvePluginProcessSpecs(plugin).map((spec) => this.processStatus(plugin.id, spec));
  }

  getLogs(pluginId: string, processId = "sidecar", limit = 80): string[] {
    const buf = this.logBuffers.get(processKey(pluginId, processId)) ?? [];
    const n = Math.max(1, Math.min(MAX_LOG_LINES, limit));
    return buf.slice(-n);
  }

  status(pluginId?: string): SidecarStatus | SidecarStatus[] {
    if (pluginId) {
      const key = processKey(pluginId, "sidecar");
      const entry = this.running.get(key);
      if (!entry || entry.proc.exitCode !== null) {
        return {
          pluginId,
          processId: "sidecar",
          running: false,
          lastExitCode: this.lastExitCodes.get(key) ?? null,
          logCount: this.logBuffers.get(key)?.length ?? 0,
          idleSleepMinutes: 15,
        };
      }
      return {
        pluginId,
        processId: "sidecar",
        running: true,
        port: entry.port,
        pid: entry.proc.pid,
        startedAt: entry.startedAt,
        lastAccessAt: new Date(entry.lastAccessAt).toISOString(),
        lastExitCode: null,
        logCount: this.logBuffers.get(key)?.length ?? 0,
        idleSleepMinutes: entry.idleSleepMinutes,
      };
    }
    const list: SidecarStatus[] = [];
    for (const entry of this.running.values()) {
      if (entry.proc.exitCode !== null) continue;
      list.push({
        pluginId: entry.pluginId,
        processId: entry.processId,
        name: entry.name,
        running: true,
        port: entry.port,
        pid: entry.proc.pid,
        startedAt: entry.startedAt,
        lastAccessAt: new Date(entry.lastAccessAt).toISOString(),
        logCount: this.logBuffers.get(entry.key)?.length ?? 0,
        idleSleepMinutes: entry.idleSleepMinutes,
      });
    }
    return list;
  }

  stopProcess(pluginId: string, processId: string): boolean {
    const key = processKey(pluginId, processId);
    const entry = this.running.get(key);
    if (!entry) return false;
    clearTimeout(entry.idleTimer);
    this.running.delete(key);
    this.appendLog(key, "stdout", `stopping pid=${entry.proc.pid}`);
    try { entry.proc.kill("SIGTERM"); } catch {}
    return true;
  }

  stop(pluginId: string): boolean {
    return this.stopProcess(pluginId, "sidecar");
  }

  stopPluginAll(pluginId: string): number {
    let stopped = 0;
    for (const entry of [...this.running.values()]) {
      if (entry.pluginId === pluginId && this.stopProcess(entry.pluginId, entry.processId)) {
        stopped += 1;
      }
    }
    return stopped;
  }

  stopAll(): void {
    for (const entry of [...this.running.values()]) {
      this.stopProcess(entry.pluginId, entry.processId);
    }
  }
}

import { Database } from "bun:sqlite";
import { chmod, lstat, mkdir, readFile, readdir, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir, networkInterfaces, uptime } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { DRAIN_GRACE_MS, parseHostId, STALL_PROFILE_MS, TURN_HANG_MS, type HostId } from "../shared/types";
import type { NativeSession, ProcessState, ReconConfig, ReconProbes, Socket, SourceSnapshot } from "./recon";

export const DEFAULT_RECON_INTERVAL_MS = 60_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
export const SAFE_COMPONENT = /^[A-Za-z0-9._-]+$/;


export async function secureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`unsafe spool directory: ${path}`);
  await chmod(path, 0o700);
}

/** Every address this host currently owns, loopback included. */
export function localAddresses(): Set<string> {
  const addresses = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) addresses.add(stripZone(entry.address));
  }
  return addresses;
}

/** lsof -F n prints one `n<local>-><peer>` line per matching socket. */
export async function establishedSockets(pid: number, timeoutMs: number): Promise<Socket[]> {
  const proc = Bun.spawn(["lsof", "-nP", "-p", String(pid), "-a", "-i", "-sTCP:ESTABLISHED", "-F", "n"],
    { stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    return stdout.split("\n").filter((line) => line.startsWith("n") && line.includes("->"))
      .map((line) => {
        const [local, peer] = line.slice(1).split("->");
        return { local: local!, peer: peer ?? "" };
      });
  } catch { return []; } finally { clearTimeout(timer); }
}

/** `192.168.1.5:55373` → `192.168.1.5`; `[fe80::1%en0]:443` → `fe80::1`. */
export function socketHost(endpoint: string): string {
  if (endpoint.startsWith("[")) return stripZone(endpoint.slice(1, endpoint.indexOf("]")));
  return stripZone(endpoint.slice(0, endpoint.lastIndexOf(":")));
}

export function stripZone(address: string): string {
  const zone = address.indexOf("%");
  return zone === -1 ? address : address.slice(0, zone);
}

export const defaultProbes: ReconProbes = { localAddresses, establishedSockets };

/** `ps -p` exits 1 when it matched nothing, which is an *answer* — every probed
 * pid is gone — not a failed probe. Treating it as inconclusive left the ordinary
 * steady state (all agents on a host have exited) permanently unresolved and
 * raised a source_outage that never cleared, so exit 1 is resolved-empty here.
 * Probe contract: exit 0 or 1 = resolved, stdout lists the survivors; anything
 * else, including SSH's 255 and a timeout, is inconclusive and never dead. */
export const PROBE_RESOLVED_CODES = new Set([0, 1]);

export async function remoteProcesses(host: string, pids: number[], template: string, timeoutMs: number): Promise<Set<number>> {
  if (!SAFE_COMPONENT.test(host) || !pids.length || pids.some((pid) => !Number.isSafeInteger(pid) || pid < 1)) {
    throw new Error("unsafe remote probe target");
  }
  const list = [...new Set(pids)].join(",");
  const command = template.replaceAll("{host}", host).replaceAll("{pids}", list).replaceAll("{pid}", list);
  const proc = Bun.spawn(["sh", "-c", command], { stdout: "pipe", stderr: "ignore" });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, timeoutMs);
  try {
    const stdout = await new Response(proc.stdout).text();
    const rc = await proc.exited;
    if (timedOut || !PROBE_RESOLVED_CODES.has(rc)) throw new Error(`remote probe inconclusive (${timedOut ? "timeout" : rc})`);
    return new Set(stdout.match(/\d+/g)?.map(Number).filter((pid) => pids.includes(pid)) ?? []);
  } finally { clearTimeout(timer); }
}

export async function inspectProcess(
  pid: number | null,
  runtime: string | null,
  startedAt?: number | null,
  now?: number,
): Promise<ProcessState> {
  if (!pid || pid < 1) return { alive: false, verified: "kill0" };
  try { process.kill(pid, 0); } catch { return { alive: false, verified: "kill0" }; }
  // Host reboot fence: only compare against real wall-clock boot time when both timestamps are real epoch ms.
  const currentWall = Date.now();
  if (
    startedAt != null &&
    startedAt >= 1_600_000_000_000 &&
    (now === undefined || Math.abs(now - currentWall) < 60_000)
  ) {
    const hostBootAt = currentWall - uptime() * 1000;
    if (startedAt < hostBootAt - 15_000) {
      return { alive: false, verified: "host_reboot" };
    }
  }
  const proc = Bun.spawn(["ps", "-p", String(pid), "-o", "comm="], { stdout: "pipe", stderr: "ignore" });
  const comm = (await new Response(proc.stdout).text()).trim();
  const rc = await proc.exited;
  if (rc !== 0 || !comm) return { alive: true };
  if (!commMatchesRuntime(comm, runtime)) return { alive: false, verified: "comm_mismatch", comm };
  return { alive: true, comm };
}

export function commMatchesRuntime(comm: string, runtime: string | null): boolean {
  const name = basename(comm).toLowerCase();
  const allowed: Record<string, string[]> = {
    pi: ["pi", "bun", "node"], omp: ["omp", "bun", "node"], prime: ["prime", "prime-agent"],
    overload: ["overload", "bun", "node"],
  };
  return (allowed[runtime ?? ""] ?? [runtime ?? ""]).some((part) => part && name.includes(part));
}

/** Signals the whole process group via kill(2). Never shell out to /bin/kill
 *  for this: procps-ng kill misreads a negative PGID as a signal spec, sweeps
 *  the wrong group and still exits 0, so the sweep silently does nothing on
 *  Linux. Same contract as pull.ts killProcessTree. */
export async function killGroup(proc: { pid: number }, signal: "TERM" | "KILL"): Promise<void> {
  try {
    process.kill(-proc.pid, `SIG${signal}`);
    return;
  } catch { /* fall through to direct-child fallback */ }
  try { (proc as unknown as { kill: (s: string) => void }).kill(`SIG${signal}`); } catch { /* gone */ }
}

export type GroupKiller = (proc: { pid: number }, signal: "TERM" | "KILL") => Promise<void>;
let groupKiller: GroupKiller = killGroup;
export function __setKillGroupForTesting(fn: GroupKiller): void {
  groupKiller = fn;
}

export async function commandSnapshot(command: string, timeoutMs: number,
  parse: (value: unknown) => SourceSnapshot): Promise<SourceSnapshot> {
  const proc = Bun.spawn(["sh", "-c", command], { stdout: "pipe", stderr: "pipe", detached: true });
  let timedOut = false;
  // Inner KILL escalation timer: armed only after the outer timer fires, cleared
  // in finally which runs only after the pipes reach EOF (Promise.all), so a
  // grandchild holding a pipe keeps escalation armed until the group is dead.
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    void (async () => {
      await groupKiller(proc, "TERM");
      killTimer = setTimeout(() => { void groupKiller(proc, "KILL"); }, 800);
    })();
  }, timeoutMs);
  try {
    const [stdout, stderr, rc] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    if (timedOut) throw new Error(`command timed out after ${timeoutMs}ms`);
    if (rc !== 0) throw new Error(`command failed (${rc}): ${stderr.trim()}`);
    return parse(JSON.parse(stdout));
  } finally {
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
  }
}

/** Peels an optional {result: {...}} envelope; a JSON error response (result
 *  absent, e.g. herdr server_not_running) falls through and fails the array()
 *  check below — correctly treated as a source outage. */
export function resultEnvelope(root: Record<string, unknown>): Record<string, unknown> {
  return root.result && typeof root.result === "object" && !Array.isArray(root.result)
    ? root.result as Record<string, unknown> : root;
}

export function parseHerdr(value: unknown): SourceSnapshot {
  const root = record(value);
  const agents = array(resultEnvelope(root).agents);
  return { sessions: agents.map((item) => {
    const row = record(item);
    return {
      native_id: requiredString(row.terminal_id), cwd: optionalString(row.cwd),
      visible: optionalString(row.agent_status) !== "done" && optionalString(row.agent_status) !== "unknown",
    };
  }) };
}

export function parseOrca(value: unknown): SourceSnapshot {
  const rows = Array.isArray(value) ? value
    : array(resultEnvelope(record(value)).worktrees);
  return { sessions: rows.map((item) => {
    const row = record(item);
    const status = optionalString(row.status);
    const parentWorktreeId = optionalString(row.parentWorktreeId);
    return {
      native_id: requiredString(row.worktreeInstanceId), cwd: optionalString(row.path),
      visible: status === "active" || status === "working",
      ...(parentWorktreeId ? { parent: `orca:${parentWorktreeId}` } : {}),
    };
  }) };
}

export async function cmuxSnapshot(pattern: string): Promise<SourceSnapshot> {
  const paths = await resolveCmuxFiles(pattern);
  const sessions: NativeSession[] = [];
  for (const path of paths) {
    const value = JSON.parse(await readFile(path, "utf8"));
    collectCmux(record(value), sessions);
  }
  return { sessions };
}

export async function resolveCmuxFiles(pattern: string): Promise<string[]> {
  if (!pattern.includes("*")) {
    const info = await stat(pattern);
    if (info.isDirectory()) {
      return (await readdir(pattern)).filter((name) => name.endsWith("-hook-sessions.json")).map((name) => join(pattern, name));
    }
    return [pattern];
  }
  const directory = dirname(pattern);
  const glob = new Bun.Glob(basename(pattern));
  return Array.fromAsync(glob.scan({ cwd: directory, absolute: true, onlyFiles: true }));
}

export function collectCmux(root: Record<string, unknown>, output: NativeSession[]): void {
  const container = record(root.sessions ?? root);
  for (const [key, value] of Object.entries(container)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const row = record(value);
    const native = optionalString(row.workspaceId) ?? optionalString(row.workspace_id) ??
      optionalString(row.workstreamId) ?? optionalString(row.id) ?? key;
    output.push({ native_id: native, cwd: optionalString(row.cwd), visible: optionalString(row.agentLifecycle) !== "unknown" });
  }
}

export function safeAll<T>(db: Database, sql: string, ...params: unknown[]): T[] {
  try { return db.query(sql).all(...params) as T[]; } catch { return []; }
}
export function safeGet(db: Database, sql: string, ...params: unknown[]): Record<string, unknown> | null {
  try { return db.query(sql).get(...params) as Record<string, unknown> | null; } catch { return null; }
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected object");
  return value as Record<string, unknown>;
}
export function array(value: unknown): unknown[] { if (!Array.isArray(value)) throw new Error("expected array"); return value; }
export function requiredString(value: unknown): string { if (typeof value !== "string" || !value) throw new Error("expected string"); return value; }
export function optionalString(value: unknown): string | undefined { return typeof value === "string" && value ? value : undefined; }
export function normalizeCwd(path: string): string { return resolve(path); }
export function sessionPart(stableId: string): string { return stableId.split(":").slice(2).join(":") || "admin"; }
export function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

export async function loadConfig(args: string[]): Promise<{ config: ReconConfig; once: boolean }> {
  const values = new Map<string, string>();
  let once = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--once") { once = true; continue; }
    if (!arg.startsWith("--") || !args[index + 1]) throw new Error(`invalid argument: ${arg}`);
    values.set(arg.slice(2), args[++index]!);
  }
  const home = join(homedir(), ".overload");
  let file: Record<string, unknown> = {};
  try { file = record(JSON.parse(await readFile(join(home, "config.json"), "utf8"))); } catch { /* defaults */ }
  const hostPath = join(home, "host");
  let host = "local";
  try { host = (await readFile(hostPath, "utf8")).trim(); } catch { /* local */ }
  host = parseHostId(host);
  const numberValue = (flag: string, key: string, fallback: number) => {
    const raw = values.get(flag);
    return raw === undefined ? positive(file[key], fallback) : positive(Number(raw), fallback);
  };
  return { once, config: {
    recon_interval_ms: numberValue("recon-interval-ms", "recon_interval_ms", DEFAULT_RECON_INTERVAL_MS),
    drain_grace_ms: numberValue("drain-grace-ms", "drain_grace_ms", DRAIN_GRACE_MS),
    stall_profile_ms: numberValue("stall-profile-ms", "stall_profile_ms", STALL_PROFILE_MS.narrow),
    turn_hang_ms: numberValue("turn-hang-ms", "turn_hang_ms", TURN_HANG_MS),
    command_timeout_ms: numberValue("command-timeout-ms", "command_timeout_ms", DEFAULT_COMMAND_TIMEOUT_MS),
    host,
    ledger: values.get("ledger") ?? join(home, "ledger.db"),
    spool: values.get("spool") ?? join(home, "spool"),
    // herdr prints JSON by default and rejects a --json flag (loop-1 E4).
    herdr_cmd: values.get("herdr-cmd") ?? "herdr agent list",
    orca_cmd: values.get("orca-cmd") ?? "orca worktree ps --json",
    remote_probe_cmd: values.get("remote-probe-cmd") ??
      "ssh -o BatchMode=yes -o ConnectTimeout=5 {host} 'ps -p {pids} -o pid='",
    cmux_sessions_file: values.get("cmux-sessions-file") ?? join(homedir(), ".cmuxterm", "*-hook-sessions.json"),
  } };
}


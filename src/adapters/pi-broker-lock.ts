import { existsSync, mkdirSync, readFileSync, unlinkSync, closeSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

type JsonObject = Record<string, unknown>;
function isObject(value: unknown): value is JsonObject { return typeof value === "object" && value !== null && !Array.isArray(value); }
function safeUnlink(path: string): void { try { unlinkSync(path); } catch { /* stale socket is optional */ } }

export type ProcessIdentity = { pid: number; startIdentity: string; bootIdentity: string };
export type ProcessLiveness = "alive" | "dead" | "unknown";

function commandOutput(argv: string[]): string | undefined {
  try {
    const result = Bun.spawnSync(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    if (result.exitCode !== 0) return undefined;
    return new TextDecoder().decode(result.stdout).trim() || undefined;
  } catch {
    return undefined;
  }
}

function procStartIdentity(pid: number): string | undefined {
  if (process.platform === "darwin") return commandOutput(["/bin/ps", "-p", String(pid), "-o", "lstart="]);
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    if (end < 0) return undefined;
    const fields = stat.slice(end + 2).trim().split(/\s+/);
    return fields[19];
  } catch { return undefined; }
}

function procBootIdentity(): string | undefined {
  if (process.platform === "darwin") return commandOutput(["/usr/sbin/sysctl", "-n", "kern.boottime"]);
  try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined; } catch { return undefined; }
}

export function captureProcessIdentity(pid: number): ProcessIdentity | null {
  const startIdentity = procStartIdentity(pid);
  const bootIdentity = procBootIdentity();
  if (!startIdentity || !bootIdentity) return null;
  return { pid, startIdentity, bootIdentity };
}

export function processLiveness(pid: number | undefined, startIdentity: string | undefined, bootIdentity: string | undefined): ProcessLiveness {
  if (pid === undefined || !Number.isInteger(pid) || !startIdentity || !bootIdentity) return "unknown";
  const current = captureProcessIdentity(pid);
  if (current) {
    return current.startIdentity === startIdentity && current.bootIdentity === bootIdentity ? "alive" : "dead";
  }
  try {
    process.kill(pid!, 0);
    return "unknown";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
  }
}

type LockRecord = { pid: number; startIdentity: string; bootIdentity: string; acquiredAt: number; token: string };
export type OwnershipLease = { release(): void };
export const ownershipLockPath = (metadataPath: string): string => `${metadataPath}.lock`;
export const brokerLockPath = (metadataPath: string): string => `${metadataPath}.broker.lock`;

function readLock(path: string): LockRecord | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isObject(value) || typeof value.pid !== "number" || typeof value.startIdentity !== "string" || typeof value.bootIdentity !== "string" || typeof value.acquiredAt !== "number" || typeof value.token !== "string") return null;
    return value as unknown as LockRecord;
  } catch { return null; }
}

export async function acquireOwnershipLock(path: string, timeoutMs = 1_000): Promise<OwnershipLease> {
  const identity = captureProcessIdentity(process.pid);
  if (!identity) throw new Error("runtime_owner_identity_unavailable");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + Math.max(1, timeoutMs);
  while (Date.now() <= deadline) {
    const token = randomUUID();
    let fd: number | undefined;
    try {
      fd = openSync(path, "wx", 0o600);
      const record: LockRecord = { ...identity, acquiredAt: Date.now(), token };
      writeSync(fd, Buffer.from(JSON.stringify(record)));
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          try { closeSync(fd!); } catch { /* already closed */ }
          const current = readLock(path);
          if (current?.token === token) safeUnlink(path);
        },
      };
    } catch (error) {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* best effort */ } }
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      const current = readLock(path);
      if (!current) throw new Error("runtime_ownership_lock_unknown");
      const state = processLiveness(current.pid, current.startIdentity, current.bootIdentity);
      if (state === "alive") {
        await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(1, deadline - Date.now()))));
        continue;
      }
      if (state === "unknown") throw new Error("runtime_ownership_lock_unknown");
      try { unlinkSync(path); } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
      }
    }
  }
  throw new Error("runtime_ownership_contended");
}

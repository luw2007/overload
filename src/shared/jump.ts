import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type JumpResult = { opened: boolean; error?: string };

export function resolveTernBin(): string | null {
  try {
    const found = Bun.which("tern");
    if (found) return found;
  } catch {}
  const candidates = [
    "/Applications/Tern.app/Contents/MacOS/tern",
    join(homedir(), "Applications", "Tern.app", "Contents", "MacOS", "tern"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

export type Executor = (
  command: string,
  args: string[],
  timeoutMs?: number,
) => Promise<{ ok: boolean; error?: string; stdout?: string }>;

const JUMP_TIMEOUT_MS = 5000;

export const defaultExecutor: Executor = async (command, args, timeoutMs = JUMP_TIMEOUT_MS) => {
  try {
    const process = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
    const stdoutPromise = new Response(process.stdout).text();
    const stderrPromise = new Response(process.stderr).text();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const outcome = await Promise.race([process.exited, timeout]);
    if (timer) clearTimeout(timer);
    if (outcome === "timeout") {
      process.kill(9);
      return { ok: false, error: "command timed out" };
    }
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    if (outcome !== 0) return { ok: false, error: shortCommandError(stderr) };
    return { ok: true, stdout };
  } catch {
    return { ok: false, error: "command unavailable" };
  }
};

function shortCommandError(stderr: string): string {
  const firstLine = stderr.trim().split("\n", 1)[0];
  return firstLine ? firstLine.slice(0, 160) : "command failed";
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function rowsFrom(value: unknown, key: string): unknown[] {
  if (Array.isArray(value)) return value;
  const envelope = object(value);
  if (!envelope) return [];
  if (Array.isArray(envelope[key])) return envelope[key];
  return envelope.result ? rowsFrom(envelope.result, key) : [];
}

function stringField(value: unknown, fields: string[]): string | null {
  const row = object(value);
  if (!row) return null;
  for (const field of fields) {
    if (typeof row[field] === "string" && row[field]) return row[field] as string;
  }
  return null;
}

function failed(result: { ok: boolean; error?: string }): JumpResult {
  return { opened: false, error: result.error ?? "command failed" };
}


function terminalFocusScript(application: "Ghostty" | "cmux", sessionId: string | null, tty: string | null): string | null {
  const condition = sessionId ? `(id of aTerminal as text) is "${sessionId.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
    : tty ? `(tty of aTerminal as text) is "${tty.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : null;
  if (!condition) return null;
  return `tell application "${application}"
  repeat with aWindow in windows
    repeat with aTab in tabs of aWindow
      repeat with aTerminal in terminals of aTab
        if ${condition} then
          focus aTerminal
          return "focused"
        end if
      end repeat
    end repeat
  end repeat
end tell`;
}

function itermFocusScript(tty: string): string {
  const escaped = tty.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `tell application "iTerm2"
  repeat with aWindow in windows
    repeat with aTab in tabs of aWindow
      repeat with aSession in sessions of aTab
        if (tty of aSession as text) is "${escaped}" then
          select aTab
          select aSession
          activate
          return "focused"
        end if
      end repeat
    end repeat
  end repeat
end tell`;
}

/** Pure dispatcher for platform-specific terminal focus. Never throws. */
export async function performJump(
  input: { source?: "host" | "attachment"; platform: string | null; binding: string | null; tty?: string | null; host: string | null },
  exec: Executor = defaultExecutor,
): Promise<JumpResult> {
  try {
    if (!input.binding) return { opened: false };
    const platform = (input.platform || "").toLowerCase();

    if (platform === "tern") {
      const ternBin = resolveTernBin() ?? "tern";
      let focused = await exec(ternBin, ["focus", input.binding], JUMP_TIMEOUT_MS);
      if (!focused.ok) {
        const inspect = await exec(ternBin, ["inspect", "--json"], 3000);
        if (inspect.ok && inspect.stdout) {
          try {
            const parsed = JSON.parse(inspect.stdout) as { clients?: Array<{ kind?: string; window?: string }> };
            const windows = (parsed.clients ?? [])
              .filter((c) => c.kind === "window" && typeof c.window === "string")
              .map((c) => c.window as string)
              .sort((a, b) => (a === "quick" ? 1 : b === "quick" ? -1 : 0));
            for (const wk of new Set(windows)) {
              const attempt = await exec(ternBin, ["focus", "--window", wk, input.binding], JUMP_TIMEOUT_MS);
              if (attempt.ok) {
                focused = attempt;
                break;
              }
            }
          } catch {}
        }
      }
      if (!focused.ok) return failed(focused);
      await exec("open", ["-a", "Tern"], JUMP_TIMEOUT_MS);
      await exec("osascript", ["-e", 'tell application "Tern" to activate'], JUMP_TIMEOUT_MS);
      return { opened: true };
    }

    if (platform === "antigravity") {
      const args = input.binding.startsWith("/") ? ["-a", "Antigravity", input.binding] : ["-a", "Antigravity"];
      const opened = await exec("open", args, JUMP_TIMEOUT_MS);
      if (!opened.ok) return failed(opened);
      await exec("osascript", ["-e", 'tell application "Antigravity" to activate'], JUMP_TIMEOUT_MS);
      return { opened: true };
    }

    if (platform === "iterm" || platform === "iterm2") {
      const tty = input.tty || (input.binding.startsWith("/dev/") ? input.binding : null);
      if (!tty) return { opened: false, error: "iterm2 tty unavailable" };
      const result = await exec("osascript", ["-e", itermFocusScript(tty)], JUMP_TIMEOUT_MS);
      if (!result.ok) return failed(result);
      return result.stdout?.includes("focused")
        ? { opened: true }
        : { opened: false, error: "target iTerm2 session not found (may have closed)" };
    }

    if (input.source === "host" && (platform === "ghostty" || platform === "cmux")) {
      const application = platform === "ghostty" ? "Ghostty" : "cmux";
      const script = terminalFocusScript(application, input.binding === input.tty ? null : input.binding, input.tty ?? null);
      if (!script) return { opened: false };
      const result = await exec("osascript", ["-e", script], JUMP_TIMEOUT_MS);
      if (!result.ok) return failed(result);
      // osascript exits 0 whether or not a terminal matched — a clean run
      // with no "focused" marker means the binding is stale (tab closed).
      return result.stdout?.includes("focused")
        ? { opened: true }
        : { opened: false, error: "target terminal not found (may have closed)" };
    }

    if (platform === "herdr") {
      const result = await exec("herdr", ["agent", "focus", input.binding], JUMP_TIMEOUT_MS);
      return result.ok ? { opened: true } : failed(result);
    }

    if (platform === "cmux") {
      const result = await exec("open", [`cmux://workspace/${input.binding}`], JUMP_TIMEOUT_MS);
      return result.ok ? { opened: true } : failed(result);
    }

    if (platform === "orca") {
      const worktrees = await exec("orca", ["worktree", "ps", "--json"], JUMP_TIMEOUT_MS);
      if (!worktrees.ok) return failed(worktrees);
      let path: string | null = null;
      try {
        const row = rowsFrom(JSON.parse(worktrees.stdout ?? ""), "worktrees")
          .find((candidate) => stringField(candidate, ["worktreeInstanceId"]) === input.binding);
        path = stringField(row, ["path"]);
      } catch {
        path = null;
      }
      if (!path) return { opened: false, error: "orca worktree not found" };

      const terminals = await exec("orca", ["terminal", "list", "--worktree", `path:${path}`, "--json"], JUMP_TIMEOUT_MS);
      if (!terminals.ok) return failed(terminals);
      let handle: string | null = null;
      try {
        const first = rowsFrom(JSON.parse(terminals.stdout ?? ""), "terminals")[0];
        handle = stringField(first, ["handle", "id", "terminalId"]);
      } catch {
        handle = null;
      }
      if (!handle) return { opened: false, error: "orca terminal not found" };

      const switched = await exec("orca", ["terminal", "switch", "--terminal", handle], JUMP_TIMEOUT_MS);
      return switched.ok ? { opened: true } : failed(switched);
    }

    return { opened: false };
  } catch {
    return { opened: false, error: "jump failed" };
  }
}

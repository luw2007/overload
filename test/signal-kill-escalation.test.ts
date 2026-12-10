import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __setKillGroupForTesting,
  commandSnapshot,
  killGroup,
} from "../src/recon/recon-helpers";

// Record escalation attempts before delegating to the child's real process-group killer.
type Signal = "TERM" | "KILL";
let reconCalls: Signal[] = [];

function mkRoot(): string {
  return mkdtempSync(join(tmpdir(), "overload-signal-"));
}

function writeScript(dir: string, name: string, body: string, mode = 0o700): string {
  const path = join(dir, name);
  writeFileSync(path, body, { mode });
  return path;
}


/** Shell script that ignores TERM. */
function shellTermIgnoreScript(dir: string): string {
  return writeScript(
    dir,
    "term-ignore.sh",
    `#!/bin/sh
trap '' TERM
sleep 30
`,
  );
}


async function noResidue(marker: string): Promise<boolean> {
  const out = Bun.spawn(["pgrep", "-f", marker], { stdout: "pipe", stderr: "ignore" });
  const text = (await new Response(out.stdout).text()).trim();
  await out.exited;
  return text.length === 0;
}

beforeEach(() => {
  reconCalls = [];
  __setKillGroupForTesting(async (proc, signal) => {
    reconCalls.push(signal);
    await killGroup(proc, signal);
  });
});

afterEach(async () => {
  __setKillGroupForTesting(killGroup);
});


describe("recon commandSnapshot signal-kill escalation", () => {
  test("ignored TERM escalates to KILL", async () => {
    const root = mkRoot();
    try {
      const script = shellTermIgnoreScript(root);
      const start = Date.now();
      await expect(
        commandSnapshot(`sh ${script}`, 200, () => ({ sessions: [] })),
      ).rejects.toThrow(/timed out/);
      const elapsed = Date.now() - start;
      expect(reconCalls).toEqual(["TERM", "KILL"]);
      expect(elapsed).toBeLessThan(3000);
      expect(await noResidue(script)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("normal snapshot command sends no signal", async () => {
    const snap = await commandSnapshot(`echo '{"sessions":[]}'`, 2000, (v) => v as { sessions: unknown[] });
    expect(snap.sessions).toEqual([]);
    expect(reconCalls).toEqual([]);
  });
});

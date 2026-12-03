import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Executor } from "../shared/jump";
import { runDoctor, type DoctorDeps, type StatInfo } from "./doctor";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const NOW = 1_800_000_000_000;
const OVERLOAD_ROOT = "/tmp/overload-doctor-root";

function seededLedger(events: Array<{ at: number; kind: string }> = [{ at: NOW - 60_000, kind: "session_started" }]): { path: string; db: Database } {
  const root = mkdtempSync(join(tmpdir(), "overload-doctor-")); roots.push(root);
  const path = join(root, "ledger.db");
  const db = new Database(path);
  db.run("CREATE TABLE journal(ingest_seq INTEGER PRIMARY KEY, at INTEGER, kind TEXT, detail TEXT)");
  db.run("CREATE VIEW journal_all AS SELECT * FROM journal");
  for (const event of events) db.run("INSERT INTO journal(at, kind, detail) VALUES (?, ?, '{}')", [event.at, event.kind]);
  return { path, db };
}

function launchctlOf(states: Record<string, { state?: string; lastExit?: number }>): Executor {
  return async (command, args) => {
    if (command !== "launchctl" || args[0] !== "print") return { ok: false, error: "unexpected command" };
    const label = args[1]!.split("/").pop()!.replace("app.overload.", "");
    const entry = states[label];
    if (!entry) return { ok: false, error: "Could not find service" };
    const exitLine = entry.lastExit == null ? "" : `\tlast exit code = ${entry.lastExit}\n`;
    return { ok: true, stdout: `x = {\n\tstate = ${entry.state ?? "running"}\n${exitLine}}` };
  };
}

const HEALTHY_LAUNCHD = launchctlOf({
  ingest: { state: "running" }, web: { state: "running" },
  maintenance: { state: "not running", lastExit: 0 }, pull: { state: "not running", lastExit: 0 },
});

/** Every dimension defaults to healthy; each test overrides only what it probes. */
function baseDeps(overrides: { exec?: Executor; ledgerPath?: string; extraFiles?: Record<string, StatInfo>; now?: () => number } = {}): DoctorDeps {
  const ledgerPath = overrides.ledgerPath ?? seededLedger().path;
  const files: Record<string, StatInfo> = {
    "/tmp/pi-ext.ts": { mtimeMs: NOW, mode: 0o100600 },
    "/tmp/omp-ext.ts": { mtimeMs: NOW, mode: 0o100600 },
    [OVERLOAD_ROOT]: { mtimeMs: NOW, mode: 0o40700 },
    [join(OVERLOAD_ROOT, "ingest.heartbeat")]: { mtimeMs: NOW - 5_000, mode: 0o100600 },
    [join(OVERLOAD_ROOT, "pull.heartbeat")]: { mtimeMs: NOW - 5_000, mode: 0o100600 },
    [ledgerPath]: { mtimeMs: NOW, mode: 0o100600 },
    ...overrides.extraFiles,
  };
  return {
    ledgerPath,
    overloadRoot: OVERLOAD_ROOT,
    extensionTargets: [{ label: "pi", path: "/tmp/pi-ext.ts" }, { label: "omp", path: "/tmp/omp-ext.ts" }],
    uid: "502",
    exec: overrides.exec ?? HEALTHY_LAUNCHD,
    stat: async (path) => files[path] ?? null,
    now: overrides.now ?? (() => NOW),
  };
}

describe("runDoctor", () => {
  test("reports OK across the board on a healthy install and exits 0", async () => {
    const { checks, exitCode } = await runDoctor(baseDeps());
    expect(exitCode).toBe(0);
    expect(checks.every((check) => check.status !== "FAIL")).toBe(true);
    expect(checks.find((check) => check.label === "ledger")?.status).toBe("OK");
    expect(checks.find((check) => check.label === "telemetry:liveness")?.status).toBe("OK");
  });

  test("fails when the ledger cannot be opened, but still runs independent checks", async () => {
    const deps = baseDeps({ ledgerPath: "/nonexistent/does-not-exist.db" });
    const { checks, exitCode } = await runDoctor(deps);
    expect(exitCode).toBe(1);
    expect(checks.find((check) => check.label === "ledger")?.status).toBe("FAIL");
    expect(checks.find((check) => check.label === "telemetry:liveness")).toEqual({ status: "FAIL", label: "telemetry:liveness", detail: "ledger unavailable" });
    // Extension/launchd checks are independent of the ledger and still run.
    expect(checks.find((check) => check.label === "extension:pi")?.status).toBe("OK");
    expect(checks.find((check) => check.label === "launchd:ingest")?.status).toBe("OK");
  });

  test("warns (not fails) when an extension file is missing", async () => {
    const deps = baseDeps({ extraFiles: { "/tmp/pi-ext.ts": null } });
    const { checks, exitCode } = await runDoctor(deps);
    const pi = checks.find((check) => check.label === "extension:pi")!;
    expect(pi.status).toBe("WARN");
    expect(pi.detail).toContain("install-extension.sh");
    expect(exitCode).toBe(0);
  });

  test("fails when a required keepalive job is not running", async () => {
    const deps = baseDeps({ exec: launchctlOf({ ingest: { state: "not running" }, web: { state: "running" }, maintenance: { lastExit: 0 }, pull: { lastExit: 0 } }) });
    const { checks, exitCode } = await runDoctor(deps);
    expect(checks.find((check) => check.label === "launchd:ingest")).toEqual({ status: "FAIL", label: "launchd:ingest", detail: "state=not running" });
    expect(exitCode).toBe(1);
  });

  test("treats interval-job idle state as healthy but flags a nonzero last exit", async () => {
    const deps = baseDeps({ exec: launchctlOf({ ingest: { state: "running" }, web: { state: "running" }, maintenance: { state: "not running", lastExit: 1 }, pull: { state: "not running", lastExit: 0 } }) });
    const { checks, exitCode } = await runDoctor(deps);
    expect(checks.find((check) => check.label === "launchd:maintenance")).toEqual({ status: "FAIL", label: "launchd:maintenance", detail: "last exit code 1" });
    expect(checks.find((check) => check.label === "launchd:pull")?.status).toBe("OK");
    expect(exitCode).toBe(1);
  });

  test("downgrades a stale pull job to WARN, since remote sync is optional infrastructure", async () => {
    const deps = baseDeps({ exec: launchctlOf({ ingest: { state: "running" }, web: { state: "running" }, maintenance: { lastExit: 0 }, pull: { state: "not running", lastExit: 1 } }) });
    const { checks, exitCode } = await runDoctor(deps);
    expect(checks.find((check) => check.label === "launchd:pull")).toEqual({ status: "WARN", label: "launchd:pull", detail: "last exit code 1" });
    expect(exitCode).toBe(0);
  });
  test("does not require the retired notifier LaunchAgent", async () => {
    const { checks, exitCode } = await runDoctor(baseDeps());
    expect(checks.some((check) => check.label === "launchd:notifier")).toBe(false);
    expect(exitCode).toBe(0);
  });

  test("fails a stale ingest heartbeat but only warns on a stale pull heartbeat", async () => {
    const deps = baseDeps({ extraFiles: {
      [join(OVERLOAD_ROOT, "ingest.heartbeat")]: { mtimeMs: NOW - 90_000, mode: 0o100600 },
      [join(OVERLOAD_ROOT, "pull.heartbeat")]: { mtimeMs: NOW - 200_000, mode: 0o100600 },
    } });
    const { checks, exitCode } = await runDoctor(deps);
    expect(checks.find((check) => check.label === "heartbeat:ingest")?.status).toBe("FAIL");
    expect(checks.find((check) => check.label === "heartbeat:pull")?.status).toBe("WARN");
    expect(exitCode).toBe(1);
  });

  test("fails telemetry liveness when a stale session gap has corroborating telemetry_gap evidence", async () => {
    const staleAt = NOW - 40 * 60_000;
    const { path: ledgerPath } = seededLedger([{ at: staleAt, kind: "session_started" }, { at: NOW - 60_000, kind: "telemetry_gap" }]);
    const { checks, exitCode } = await runDoctor(baseDeps({ ledgerPath }));
    const liveness = checks.find((check) => check.label === "telemetry:liveness")!;
    expect(liveness.status).toBe("FAIL");
    expect(liveness.detail).toContain("install-extension.sh");
    expect(exitCode).toBe(1);
  });

  test("only warns telemetry liveness for a stale gap with no corroborating evidence", async () => {
    const staleAt = NOW - 40 * 60_000;
    const { path: ledgerPath } = seededLedger([{ at: staleAt, kind: "session_started" }]);
    const { checks, exitCode } = await runDoctor(baseDeps({ ledgerPath }));
    const liveness = checks.find((check) => check.label === "telemetry:liveness")!;
    expect(liveness.status).toBe("WARN");
    expect(liveness.detail).toContain("may just be idle");
    expect(exitCode).toBe(0);
  });

  test("warns on unexpected ledger directory/file permissions", async () => {
    const { path: ledgerPath } = seededLedger();
    const deps = baseDeps({ ledgerPath, extraFiles: { [OVERLOAD_ROOT]: { mtimeMs: NOW, mode: 0o40755 }, [ledgerPath]: { mtimeMs: NOW, mode: 0o100644 } } });
    const { checks, exitCode } = await runDoctor(deps);
    expect(checks.find((check) => check.label === "permissions:dir")?.status).toBe("WARN");
    expect(checks.find((check) => check.label === "permissions:db")?.status).toBe("WARN");
    expect(exitCode).toBe(0);
  });

  test("checks unified pulse launchd/heartbeat, warns on retired watch/brief jobs, and reports degraded proactive sources", async () => {
    const root = mkdtempSync(join(tmpdir(), "overload-doctor-pulse-"));
    roots.push(root);
    const controlPath = join(root, "control.db");
    const cdb = new Database(controlPath);
    cdb.exec("CREATE TABLE proactive_source_health (source TEXT PRIMARY KEY, status TEXT NOT NULL, error TEXT)");
    cdb.run("INSERT INTO proactive_source_health VALUES ('github','healthy',NULL), ('mail','error','auth expired')");
    cdb.close();

    const deps: DoctorDeps = {
      ...baseDeps({
        exec: launchctlOf({
          ingest: { state: "running" },
          web: { state: "running" },
          maintenance: { state: "not running", lastExit: 0 },
          pull: { state: "not running", lastExit: 0 },
          pulse: { state: "not running", lastExit: 0 },
          watch: { state: "not running", lastExit: 0 },
        }),
        extraFiles: {
          [join(OVERLOAD_ROOT, "pulse.heartbeat")]: { mtimeMs: NOW - 60_000, mode: 0o100600 },
          [controlPath]: { mtimeMs: NOW, mode: 0o100600 },
        },
      }),
      controlPath,
    };
    const { checks, exitCode } = await runDoctor(deps);
    expect(exitCode).toBe(0);
    expect(checks.find((c) => c.label === "launchd:pulse")).toEqual({ status: "OK", label: "launchd:pulse", detail: "last run succeeded" });
    expect(checks.find((c) => c.label === "heartbeat:pulse")?.status).toBe("OK");
    expect(checks.find((c) => c.label === "launchd:legacy-proactive")?.status).toBe("WARN");
    expect(checks.find((c) => c.label === "proactive:sources")).toEqual({
      status: "WARN",
      label: "proactive:sources",
      detail: "1/2 degraded (mail)",
    });
  });
});

describe("P1-3: app.overload.feishu daemon checks & custom stateDir resolution", () => {
  test("reports launchd:feishu OK when running and FAIL when feishu-app.json exists but daemon is not loaded", async () => {
    const running = await runDoctor(baseDeps({
      exec: launchctlOf({
        ingest: { state: "running" },
        web: { state: "running" },
        feishu: { state: "running" },
        maintenance: { state: "not running", lastExit: 0 },
        pull: { state: "not running", lastExit: 0 },
      }),
      extraFiles: {
        [join(OVERLOAD_ROOT, "feishu-app.json")]: { mtimeMs: NOW, mode: 0o100600 },
      },
    }));
    expect(running.exitCode).toBe(0);
    expect(running.checks.find((c) => c.label === "launchd:feishu")).toEqual({
      status: "OK",
      label: "launchd:feishu",
      detail: "running",
    });
    expect(running.checks.find((c) => c.label === "feishu:config")?.status).toBe("OK");

    const missingDaemon = await runDoctor(baseDeps({
      extraFiles: {
        [join(OVERLOAD_ROOT, "feishu-app.json")]: { mtimeMs: NOW, mode: 0o100600 },
      },
    }));
    expect(missingDaemon.exitCode).toBe(1);
    expect(missingDaemon.checks.find((c) => c.label === "launchd:feishu")?.status).toBe("FAIL");
  });

  test("resolveControlDbPath respects custom stateDir and OVERLOAD_STATE_DIR", async () => {
    const { resolveControlDbPath, resolveOverloadStateDir } = await import("../shared/sqlite");
    const customDir = mkdtempSync(join(tmpdir(), "overload-custom-state-"));
    roots.push(customDir);
    const prevState = process.env.OVERLOAD_STATE_DIR;
    const prevCtrl = process.env.OVERLOAD_CONTROL_PATH;
    const prevAns = process.env.OVERLOAD_ANSWERS_PATH;
    const prevOrch = process.env.OVERLOAD_ORCHESTRATOR_PATH;
    try {
      delete process.env.OVERLOAD_CONTROL_PATH;
      delete process.env.OVERLOAD_ANSWERS_PATH;
      delete process.env.OVERLOAD_ORCHESTRATOR_PATH;
      process.env.OVERLOAD_STATE_DIR = customDir;
      expect(resolveOverloadStateDir()).toBe(customDir);
      expect(resolveControlDbPath()).toBe(join(customDir, "orchestrator-answers.db"));
      delete process.env.OVERLOAD_STATE_DIR;
      expect(resolveControlDbPath(undefined, { stateDir: customDir })).toBe(join(customDir, "orchestrator-answers.db"));
    } finally {
      if (prevState !== undefined) process.env.OVERLOAD_STATE_DIR = prevState; else delete process.env.OVERLOAD_STATE_DIR;
      if (prevCtrl !== undefined) process.env.OVERLOAD_CONTROL_PATH = prevCtrl;
      if (prevAns !== undefined) process.env.OVERLOAD_ANSWERS_PATH = prevAns;
      if (prevOrch !== undefined) process.env.OVERLOAD_ORCHESTRATOR_PATH = prevOrch;
    }
  });

  test("P1-7: prioritizes unified feishu.json over legacy feishu-app.json while preserving fallback", async () => {
    const unifiedOnly = await runDoctor(baseDeps({
      exec: launchctlOf({
        ingest: { state: "running" },
        web: { state: "running" },
        feishu: { state: "running" },
        maintenance: { state: "not running", lastExit: 0 },
        pull: { state: "not running", lastExit: 0 },
      }),
      extraFiles: {
        [join(OVERLOAD_ROOT, "feishu.json")]: { mtimeMs: NOW, mode: 0o100600 },
        [join(OVERLOAD_ROOT, "feishu-app.json")]: { mtimeMs: NOW, mode: 0o100644 },
      },
    }));
    expect(unifiedOnly.exitCode).toBe(0);
    const cfgCheck = unifiedOnly.checks.find((c) => c.label === "feishu:config");
    expect(cfgCheck?.status).toBe("OK");
    expect(cfgCheck?.detail).toContain("feishu.json");
    expect(cfgCheck?.detail).not.toContain("feishu-app.json");

    const unifiedMissingDaemon = await runDoctor(baseDeps({
      extraFiles: {
        [join(OVERLOAD_ROOT, "feishu.json")]: { mtimeMs: NOW, mode: 0o100600 },
      },
    }));
    expect(unifiedMissingDaemon.exitCode).toBe(1);
    const daemonCheck = unifiedMissingDaemon.checks.find((c) => c.label === "launchd:feishu");
    expect(daemonCheck?.status).toBe("FAIL");
    expect(daemonCheck?.detail).toContain("feishu.json");
  });
});

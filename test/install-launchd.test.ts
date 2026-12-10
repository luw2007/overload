import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

async function run(root: string, args: string[], path?: string) {
  const bin = join(root, "bin");
  const proc = Bun.spawn(["/bin/sh", "scripts/install-launchd.sh", ...args], {
    cwd: process.cwd(),
    // OVERLOAD_ACTOR is cleared so the installer's own --actor requirement is what these runs exercise,
    // never whatever identity the machine running the suite happens to export.
    env: { ...process.env, OVERLOAD_ACTOR: "", HOME: join(root, "home"), PATH: path ?? `${bin}:/usr/bin:/bin`, LAUNCHCTL_LOG: join(root, "launchctl.log") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "overload-launchd-"));
  roots.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  script(join(bin, "bun"), "exit 0");
  script(join(bin, "launchctl"), "printf '%s\\n' \"$*\" >>\"$LAUNCHCTL_LOG\"");
  const project = join(root, "portable-checkout");
  mkdirSync(join(project, "src", "ingest"), { recursive: true });
  mkdirSync(join(project, "src", "orchestrator"), { recursive: true });
  mkdirSync(join(project, "scripts"), { recursive: true });
  writeFileSync(join(project, "src", "ingest", "ingest.ts"), "");
  writeFileSync(join(project, "src", "orchestrator", "orchestrator.ts"), "");
  writeFileSync(join(project, "scripts", "maintenance.sh"), "");
  const agents = join(root, "home", "Library", "LaunchAgents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "works.example.overload.notifier.plist"), "legacy notifier");
  return { root, project, agents };
}

function bootstrappedNames(root: string): string[] {
  const log = readFileSync(join(root, "launchctl.log"), "utf8").trim();
  if (!log) return [];
  return log.split("\n")
    .filter((line) => line.startsWith("bootstrap "))
    .map((line) => line.match(/app\.overload\.([^.]+)\.plist$/)?.[1] ?? "");
}

describe("portable launchd installer", () => {
  test("installs three core jobs (feishu hosts web), schedules ingest every 60s, and retires pull/web without touching historical data", async () => {
    const { root, project, agents } = fixture();
    const retiredPull = join(agents, "app.overload.pull.plist");
    writeFileSync(retiredPull, "retired pull");
    const retiredWeb = join(agents, "app.overload.web.plist");
    writeFileSync(retiredWeb, "retired standalone web");
    const unrelatedAgent = join(agents, "app.unrelated.agent.plist");
    writeFileSync(unrelatedAgent, "unrelated agent");
    const state = join(root, "home", ".overload");
    const remoteSpool = join(state, "spool", "devbox", "pi-1-history");
    const adminSpool = join(state, "spool", "local", "overload-pull-1-history");
    mkdirSync(remoteSpool, { recursive: true });
    mkdirSync(adminSpool, { recursive: true });
    const history = new Map([
      [join(remoteSpool, "seg-pi-1-history-1.ndjson"), "historical remote event\n"],
      [join(adminSpool, "seg-overload-pull-1-history-1.ndjson"), "historical source incident\n"],
      [join(state, "ledger.db"), "historical ledger bytes"],
      [join(state, "pull-state.json"), '{"failures":4,"outage_reported":true}'],
      [join(state, "pull.heartbeat"), "historical heartbeat"],
    ]);
    for (const [path, content] of history) writeFileSync(path, content);
    const installed = await run(root, ["--install", "--actor", "test-operator", "--project-dir", project]);
    expect(installed).toMatchObject({ exitCode: 0, stderr: "" });

    const names = ["ingest", "maintenance", "feishu"];
    expect(bootstrappedNames(root)).toEqual(names);
    for (const name of names) {
      const path = join(agents, `app.overload.${name}.plist`);
      expect(existsSync(path)).toBe(true);
      const value = readFileSync(path, "utf8");
      expect(value).toContain(project);
      expect(value).not.toContain("$HOME/ai/overload");
      // Whoever runs this: the plist must name the checkout, never the operator.
      expect(value).not.toContain(userInfo().username);
    }
    const ingestPlist = readFileSync(join(agents, "app.overload.ingest.plist"), "utf8");
    expect(ingestPlist).toContain("<string>--once</string>");
    expect(ingestPlist).toContain("<key>StartInterval</key><integer>60</integer>");
    expect(ingestPlist).not.toContain("<key>KeepAlive</key>");
    expect(existsSync(join(agents, "app.overload.web.plist"))).toBe(false);
    expect(existsSync(join(agents, "app.overload.orchestrator.plist"))).toBe(false);
    expect(existsSync(join(agents, "works.example.overload.notifier.plist"))).toBe(false);

    expect(existsSync(retiredPull)).toBe(false);
    expect(readFileSync(join(root, "launchctl.log"), "utf8"))
      .toContain(`bootout gui/${process.getuid!()} ${retiredPull}`);
    expect(readFileSync(join(root, "launchctl.log"), "utf8"))
      .toContain(`bootout gui/${process.getuid!()} ${retiredWeb}`);
    expect(readFileSync(unrelatedAgent, "utf8")).toBe("unrelated agent");
    for (const [path, content] of history) expect(readFileSync(path, "utf8")).toBe(content);
    // launchd inherits nothing from the installing shell, so feishu (which hosts the web server)
    // carries OVERLOAD_ACTOR. Without it every decision on /decide is unanswerable.
    expect(readFileSync(join(agents, "app.overload.feishu.plist"), "utf8"))
      .toContain("<key>OVERLOAD_ACTOR</key><string>test-operator</string>");
    // No other job has a caller identity to assert, so none of them carries one.
    for (const name of ["ingest", "maintenance"]) {
      expect(readFileSync(join(agents, `app.overload.${name}.plist`), "utf8")).not.toContain("<key>OVERLOAD_ACTOR</key>");
    }

    const removed = await run(root, ["--uninstall", "--project-dir", project]);
    expect(removed).toMatchObject({ exitCode: 0, stderr: "" });
    for (const name of names) expect(existsSync(join(agents, `app.overload.${name}.plist`))).toBe(false);
    expect(readFileSync(unrelatedAgent, "utf8")).toBe("unrelated agent");
    for (const [path, content] of history) expect(readFileSync(path, "utf8")).toBe(content);
  });

  test("installs standalone web only when --without-feishu is passed", async () => {
    const { root, project, agents } = fixture();
    const installed = await run(root, ["--install", "--without-feishu", "--actor", "standalone-op", "--project-dir", project]);
    expect(installed).toMatchObject({ exitCode: 0, stderr: "" });
    expect(bootstrappedNames(root)).toEqual(["ingest", "maintenance", "web"]);
    expect(existsSync(join(agents, "app.overload.feishu.plist"))).toBe(false);
    expect(readFileSync(join(agents, "app.overload.web.plist"), "utf8"))
      .toContain("<key>OVERLOAD_ACTOR</key><string>standalone-op</string>");
  });

  test("installs orchestrator only with --with-orchestrator and uninstall removes all four", async () => {
    const { root, project, agents } = fixture();
    const installed = await run(root, ["--install", "--with-orchestrator", "--actor", "test-operator", "--project-dir", project]);
    expect(installed).toMatchObject({ exitCode: 0, stderr: "" });
    const names = ["ingest", "maintenance", "feishu", "orchestrator"];
    expect(bootstrappedNames(root)).toEqual(names);
    for (const name of names) expect(existsSync(join(agents, `app.overload.${name}.plist`))).toBe(true);

    const orchestrator = readFileSync(join(agents, "app.overload.orchestrator.plist"), "utf8");
    expect(orchestrator).toContain(`${project}/src/orchestrator/orchestrator.ts`);
    expect(orchestrator).toContain("<key>KeepAlive</key><true/>");

    const removed = await run(root, ["--uninstall", "--project-dir", project]);
    expect(removed).toMatchObject({ exitCode: 0, stderr: "" });
    for (const name of names) expect(existsSync(join(agents, `app.overload.${name}.plist`))).toBe(false);
  });

  test("refuses to install without an operator identity, and says so", async () => {
    const { root, project, agents } = fixture();
    const refused = await run(root, ["--install", "--project-dir", project]);
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("--actor NAME or set OVERLOAD_ACTOR");
    expect(refused.stderr).toContain("decision_owner");
    expect(existsSync(join(agents, "app.overload.feishu.plist"))).toBe(false);
    expect(existsSync(join(root, "launchctl.log"))).toBe(false);

    // OVERLOAD_ACTOR in the installing shell is the other accepted source.
    const bin = join(root, "bin");
    const viaEnv = Bun.spawn(["/bin/sh", "scripts/install-launchd.sh", "--install", "--project-dir", project], {
      cwd: process.cwd(),
      env: { ...process.env, OVERLOAD_ACTOR: "env-operator", HOME: join(root, "home"), PATH: `${bin}:/usr/bin:/bin`, LAUNCHCTL_LOG: join(root, "launchctl.log") },
      stdout: "pipe", stderr: "pipe",
    });
    expect(await viaEnv.exited).toBe(0);
    expect(readFileSync(join(agents, "app.overload.feishu.plist"), "utf8"))
      .toContain("<key>OVERLOAD_ACTOR</key><string>env-operator</string>");
  });

  test("--dry-run previews without launchctl or bun on PATH", async () => {
    const { root, project } = fixture();
    // Isolate PATH: /bin and /usr/bin themselves contain launchctl on macOS.
    rmSync(join(root, "bin", "launchctl"));
    rmSync(join(root, "bin", "bun"));
    for (const name of ["dirname", "id", "basename"]) {
      const source = Bun.which(name);
      if (!source) throw new Error(`missing fixture utility: ${name}`);
      symlinkSync(source, join(root, "bin", name));
    }
    const out = await run(root, ["--install", "--dry-run", "--project-dir", project], join(root, "bin"));
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toContain("install app.overload.ingest");
    expect(out.stderr).toContain("launchctl not found");
    expect(out.stderr).toContain("bun not found");
    // A missing actor is reported the same way as a missing host tool: a note, never a failed preview.
    expect(out.stderr).toContain("note: no operator identity");
    expect(existsSync(join(root, "launchctl.log"))).toBe(false);
  });

  test("stops before bootstrap when plutil rejects plist", async () => {
    const { root, project } = fixture();
    script(join(root, "bin", "plutil"), 'case "$2" in\n  *orchestrator.plist) exit 1;;\nesac\nexit 0');
    const failed = await run(root, ["--install", "--with-orchestrator", "--actor", "test-operator", "--project-dir", project]);
    expect(failed.exitCode).toBe(1);
    expect(bootstrappedNames(root)).toEqual(["ingest", "maintenance", "feishu"]);
  });
  test("installs pulse with --with-pulse, injects OVERLOAD_ACTOR, and retires legacy watch/brief plists", async () => {
    const { root, project, agents } = fixture();
    writeFileSync(join(agents, "app.overload.watch.plist"), "retired watch");
    writeFileSync(join(agents, "app.overload.brief.plist"), "retired brief");

    const installed = await run(root, ["--install", "--with-pulse", "--actor", "pulse-operator", "--project-dir", project]);
    expect(installed).toMatchObject({ exitCode: 0, stderr: "" });
    expect(bootstrappedNames(root)).toEqual(["ingest", "maintenance", "feishu", "pulse"]);

    expect(existsSync(join(agents, "app.overload.watch.plist"))).toBe(false);
    expect(existsSync(join(agents, "app.overload.brief.plist"))).toBe(false);

    const pulsePlist = readFileSync(join(agents, "app.overload.pulse.plist"), "utf8");
    expect(pulsePlist).toContain(`${project}/src/proactive/cli.ts`);
    expect(pulsePlist).toContain("<string>pulse</string>");
    expect(pulsePlist).toContain("<key>StartInterval</key><integer>900</integer>");
    expect(pulsePlist).toContain("<key>OVERLOAD_ACTOR</key><string>pulse-operator</string>");

    const removed = await run(root, ["--uninstall", "--project-dir", project]);
    expect(removed).toMatchObject({ exitCode: 0, stderr: "" });
    expect(existsSync(join(agents, "app.overload.pulse.plist"))).toBe(false);
  });
});

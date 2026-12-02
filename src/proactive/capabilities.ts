import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { inspectPluginHealth, loadPlugins } from "../plugins/registry";
import { isRecord, type ProactiveConfig } from "./types";

export type CapabilityKind = "cli" | "runtime" | "skill" | "mcp" | "environment" | "source" | "plugin";

export interface Capability {
  name: string;
  kind: CapabilityKind;
  description: string;
  available: boolean;
  version?: string;
  reason?: string;
  [key: string]: unknown;
}

const SEARCH_PATHS = [
  join(homedir(), ".local", "bin"),
  join(homedir(), ".bun", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
];

function resolveExecutable(name: string): string | undefined {
  for (const dir of SEARCH_PATHS) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function probeVersion(bin: string, args: string[], env?: Record<string, string>): Promise<{ ok: boolean; version?: string; reason?: string }> {
  const proc = Bun.spawn([bin, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, PATH: SEARCH_PATHS.join(":"), ...(env ?? {}) },
  });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { proc.kill("SIGTERM"); } catch {} }, 5000);
  try {
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (timedOut) return { ok: false, reason: "timeout" };
    if (code !== 0) return { ok: false, reason: `exit_${code}` };
    const line = stdout.split("\n").map(s => s.trim()).find(Boolean) ?? "";
    const match = /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/.exec(line);
    return { ok: true, version: match ? match[0] : line.slice(0, 60) };
  } finally {
    clearTimeout(timer);
  }
}

const CLI_SPECS: Array<{ name: string; kind: CapabilityKind; description: string; args: string[]; env?: Record<string, string> }> = [
  { name: "bun", kind: "runtime", description: "Bun runtime executing Overload.", args: ["--version"] },
  { name: "pi", kind: "runtime", description: "Pi agent runtime for interactive and non-interactive tasks.", args: ["--version"] },
  { name: "omp", kind: "runtime", description: "Oh-My-Pi runtime for isolated code execution.", args: ["--version"] },
  { name: "lark-cli", kind: "cli", description: "Feishu/Lark CLI for calendar, tasks, mail, messages, and docs.", args: ["--version"] },
  { name: "gh", kind: "cli", description: "GitHub CLI for notifications, workflow runs, and scoped PR actions.", args: ["--version"] },
  { name: "git", kind: "cli", description: "Git CLI for local repository inspection.", args: ["--version"] },
  { name: "ego-browser", kind: "cli", description: "Logged-in Chromium automation for operator-visible verification.", args: ["--version"] },
  { name: "mcporter", kind: "cli", description: "MCP CLI client (inventory only).", args: ["--version"] },
  { name: "docker", kind: "environment", description: "Container client (inventory only).", args: ["--version"] },
  { name: "loopx", kind: "cli", description: "LoopX goal registry (read-only context).", args: ["--version"], env: { LOOPX_USAGE_PING: "0" } },
];

function frontMatter(text: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return {};
  const out: { name?: string; description?: string } = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^(name|description)\s*:\s*(.*)$/i.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (kv[1].toLowerCase() === "name") out.name = v.slice(0, 120);
    else out.description = v.slice(0, 320);
  }
  return out;
}

function discoverLocalSkills(): Capability[] {
  const home = homedir();
  const roots = [
    join(home, ".agents", "skills"),
    join(home, ".gemini", "config", "skills"),
    join(home, ".omp", "agent", "skills"),
    join(home, ".pi", "agent", "skills"),
    join(home, ".claude", "skills"),
  ];
  const seen = new Set<string>();
  const caps: Capability[] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const d of entries) {
      if (!d.isDirectory() || d.name.startsWith(".") || seen.has(d.name)) continue;
      const skillMd = join(root, d.name, "SKILL.md");
      if (!existsSync(skillMd)) continue;
      try {
        if (statSync(skillMd).size > 65_536) continue;
        const text = readFileSync(skillMd, "utf8");
        const fm = frontMatter(text);
        seen.add(d.name);
        caps.push({
          name: fm.name || d.name,
          kind: "skill",
          description: fm.description || `Installed skill (${d.name})`,
          available: true,
          source: root.replace(home, "~"),
        });
      } catch {
        // skip unreadable skill
      }
      if (caps.length >= 150) return caps;
    }
  }
  return caps;
}

function tomlMcpNames(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(/^\[mcp_servers\.([A-Za-z0-9_.-]+)\]/gm)) {
    if (match[1]) names.push(match[1]);
  }
  return names;
}

function discoverMcpNames(): Capability[] {
  const home = homedir();
  const jsonFiles = [
    join(home, ".gemini", "antigravity", "mcp_config.json"),
    join(home, ".claude.json"),
    join(home, ".cursor", "mcp.json"),
  ];
  const tomlFiles = [
    join(home, ".codex", "config.toml"),
  ];
  const seen = new Set<string>();
  const caps: Capability[] = [];
  for (const file of jsonFiles) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) continue;
      for (const name of Object.keys(parsed.mcpServers)) {
        if (seen.has(name)) continue;
        seen.add(name);
        caps.push({
          name,
          kind: "mcp",
          description: `Configured MCP server (${file.replace(home, "~")}); names only, no credentials read.`,
          available: true,
        });
      }
    } catch {
      // skip invalid config
    }
  }
  for (const file of tomlFiles) {
    if (!existsSync(file)) continue;
    try {
      for (const name of tomlMcpNames(readFileSync(file, "utf8"))) {
        if (seen.has(name)) continue;
        seen.add(name);
        caps.push({
          name,
          kind: "mcp",
          description: `Configured TOML MCP server (${file.replace(home, "~")}); names only, no credentials read.`,
          available: true,
        });
      }
    } catch {
      // skip invalid toml
    }
  }
  return caps;
}

function discoverEnvironmentCapabilities(config?: ProactiveConfig): Capability[] {
  const home = homedir();
  const sandboxExec = existsSync("/usr/bin/sandbox-exec");
  const ompProfile = config
    ? existsSync(join(config.stateDir, "runtime", "omp", "models.yml")) && existsSync(join(config.stateDir, "runtime", "omp", "config.yml"))
    : false;
  const larkBot = config ? existsSync(join(config.stateDir, "runtime", "lark-bot", "config.json")) : false;
  const userProfile = existsSync(join(home, ".overload", "USER_PROFILE.md"));
  return [
    { name: "env:sandbox-exec", kind: "environment", description: "macOS Seatbelt sandbox-exec for isolated OMP code execution", available: sandboxExec },
    { name: "env:omp-isolated-profile", kind: "environment", description: "Isolated OMP runtime profile under proactive stateDir", available: ompProfile },
    { name: "env:lark-bot-isolated", kind: "environment", description: "Isolated Lark bot configuration for Outbox lark_message", available: larkBot },
    { name: "env:user-profile", kind: "environment", description: "Operator personal profile (~/.overload/USER_PROFILE.md)", available: userProfile },
  ];
}

async function probeLarkSkills(): Promise<Capability[]> {
  const bin = resolveExecutable("lark-cli");
  if (!bin) return [];
  const proc = Bun.spawn([bin, "skills", "list", "--json"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, PATH: SEARCH_PATHS.join(":") },
  });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { proc.kill("SIGTERM"); } catch {} }, 4000);
  try {
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (timedOut || code !== 0) return [];
    const parsed = JSON.parse(stdout) as unknown;
    const list = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.skills) ? parsed.skills : [];
    return list
      .filter(isRecord)
      .slice(0, 40)
      .map(s => ({
        name: `lark:${String(s.name ?? "skill")}`,
        kind: "skill" as const,
        description: String(s.description ?? "Lark CLI built-in skill").slice(0, 240),
        available: true,
      }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function probeLoopxStatus(): Promise<Capability | null> {
  const bin = resolveExecutable("loopx");
  if (!bin) return null;
  const probe = await probeVersion(bin, ["status"], { LOOPX_USAGE_PING: "0" });
  return {
    name: "env:loopx-status",
    kind: "environment",
    description: "LoopX goal registry status probe (read-only)",
    available: probe.ok,
    ...(probe.reason ? { reason: probe.reason } : {}),
  };
}

export async function discoverCapabilities(config?: ProactiveConfig): Promise<Capability[]> {
  const cliCaps = await Promise.all(
    CLI_SPECS.map(async spec => {
      const bin = resolveExecutable(spec.name);
      if (!bin) {
        return { name: spec.name, kind: spec.kind, description: spec.description, available: false, reason: "not_installed" } as Capability;
      }
      const probe = await probeVersion(bin, spec.args, spec.env);
      return {
        name: spec.name,
        kind: spec.kind,
        description: spec.description,
        available: probe.ok,
        ...(probe.version ? { version: probe.version } : {}),
        ...(probe.reason ? { reason: probe.reason } : {}),
      } as Capability;
    }),
  );

  const sourceCaps: Capability[] = config
    ? [
        { name: "source:calendar", kind: "source", description: "Lark calendar events", available: config.sources.calendar },
        { name: "source:messages", kind: "source", description: "Lark direct/mention messages", available: config.sources.messages },
        { name: "source:mail", kind: "source", description: "Lark unread mail", available: config.sources.mail },
        { name: "source:tasks", kind: "source", description: "Lark open tasks", available: config.sources.tasks },
        { name: "source:documents", kind: "source", description: "Lark Drive recent documents", available: config.sources.documents },
        { name: "source:github", kind: "source", description: "GitHub high-signal notifications", available: config.sources.github },
        { name: "source:git", kind: "source", description: `Local git repositories (${config.sources.repositories.length})`, available: config.sources.repositories.length > 0 },
        { name: "source:local-inbox", kind: "source", description: `Local inbox (${config.sources.localInbox})`, available: existsSync(config.sources.localInbox) },
      ]
    : [];

  const pluginCaps: Capability[] = loadPlugins(config?.stateDir, { includeDisabled: true }).plugins.map(loaded => {
    const health = inspectPluginHealth(loaded);
    return {
      name: `plugin:${loaded.manifest.id}`,
      kind: "plugin",
      description: `${loaded.manifest.name} v${loaded.manifest.version} (${health.slots.join(", ") || "no-slots"})`,
      available: loaded.manifest.enabled && health.ok,
      version: loaded.manifest.version,
      ...(loaded.manifest.enabled ? (health.ok ? {} : { reason: health.issues.join("; ") }) : { reason: "disabled" }),
    };
  });

  const [larkSkills, loopxCap] = await Promise.all([probeLarkSkills(), probeLoopxStatus()]);
  return [
    ...cliCaps,
    ...sourceCaps,
    ...pluginCaps,
    ...discoverEnvironmentCapabilities(config),
    ...(loopxCap ? [loopxCap] : []),
    ...discoverLocalSkills(),
    ...larkSkills,
    ...discoverMcpNames(),
  ];
}

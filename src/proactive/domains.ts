import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";

export interface DomainConfig {
  id: string;
  name: string;
  cwd: string;
  sources?: string[];
  keywords?: string[];
  urgentMentions?: string[];
  ghOwnerPrefix?: string;
  readOnlyByDefault?: boolean;
  investBaseDir?: string;
  investDbPath?: string;
  investSignalsConfig?: string;
  pythonBin?: string;
}

function expandHome(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

function unquote(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseSimpleYamlOrJson(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  }
  const bunYaml = (Bun as unknown as { YAML?: { parse?: (input: string) => unknown } }).YAML;
  if (typeof bunYaml?.parse === "function") {
    const parsed = bunYaml.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  }
  const out: Record<string, unknown> = {};
  let currentListKey: string | null = null;
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const listMatch = line.match(/^\s*-\s+(.+)$/);
    if (listMatch && currentListKey) {
      const arr = (out[currentListKey] as unknown[]) ?? [];
      arr.push(unquote(listMatch[1]!));
      out[currentListKey] = arr;
      continue;
    }
    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1]!;
    const val = kvMatch[2]!.trim();
    if (!val) {
      currentListKey = key;
      out[key] = [];
      continue;
    }
    currentListKey = null;
    if (val.startsWith("[") && val.endsWith("]")) {
      const inner = val.slice(1, -1).trim();
      out[key] = inner ? inner.split(",").map((part) => unquote(part)) : [];
    } else if (val === "true") {
      out[key] = true;
    } else if (val === "false") {
      out[key] = false;
    } else if (/^-?\d+$/.test(val)) {
      out[key] = Number(val);
    } else {
      out[key] = unquote(val);
    }
  }
  return out;
}

function asStringArray(value: unknown): string[] | undefined {
  if (typeof value === "string") {
    const parts = value
      .split(",")
      .map((entry) => unquote(entry).trim())
      .filter((entry) => entry.length > 0);
    return parts.length ? parts : undefined;
  }
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim());
  return items.length ? items : undefined;
}

function normalizeDomain(raw: Record<string, unknown>, fallbackId: string): DomainConfig | null {
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : fallbackId;
  const rawCwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : "";
  if (!id || !rawCwd) return null;
  const cwd = resolve(expandHome(rawCwd));
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
  return {
    id,
    name,
    cwd,
    sources: asStringArray(raw.sources),
    keywords: asStringArray(raw.keywords),
    urgentMentions: asStringArray(raw.urgentMentions ?? raw.urgent_mentions),
    ghOwnerPrefix:
      typeof (raw.ghOwnerPrefix ?? raw.gh_owner_prefix) === "string"
        ? String(raw.ghOwnerPrefix ?? raw.gh_owner_prefix).trim() || undefined
        : undefined,
    readOnlyByDefault:
      typeof (raw.readOnlyByDefault ?? raw.read_only_by_default) === "boolean"
        ? Boolean(raw.readOnlyByDefault ?? raw.read_only_by_default)
        : undefined,
    investBaseDir:
      typeof (raw.investBaseDir ?? raw.invest_base_dir) === "string"
        ? resolve(expandHome(String(raw.investBaseDir ?? raw.invest_base_dir)))
        : undefined,
    investDbPath:
      typeof (raw.investDbPath ?? raw.invest_db_path) === "string"
        ? resolve(expandHome(String(raw.investDbPath ?? raw.invest_db_path)))
        : undefined,
    investSignalsConfig:
      typeof (raw.investSignalsConfig ?? raw.invest_signals_config) === "string"
        ? resolve(expandHome(String(raw.investSignalsConfig ?? raw.invest_signals_config)))
        : undefined,
    pythonBin:
      typeof (raw.pythonBin ?? raw.python_bin) === "string"
        ? expandHome(String(raw.pythonBin ?? raw.python_bin))
        : undefined,
  };
}

export function loadDomains(
  stateDir = join(homedir(), ".overload"),
  fallbackRepositories: string[] = [],
): DomainConfig[] {
  const domainsDir = join(stateDir, "domains");
  const loaded: DomainConfig[] = [];
  const seen = new Set<string>();

  if (existsSync(domainsDir)) {
    const entries = readdirSync(domainsDir)
      .filter((name) => [".yaml", ".yml", ".json"].includes(extname(name).toLowerCase()))
      .sort();
    for (const file of entries) {
      try {
        const text = readFileSync(join(domainsDir, file), "utf8");
        const parsed = parseSimpleYamlOrJson(text);
        const fallbackId = basename(file, extname(file));
        const normalized = normalizeDomain(parsed, fallbackId);
        if (normalized && !seen.has(normalized.id)) {
          seen.add(normalized.id);
          loaded.push(normalized);
        }
      } catch {
        // Malformed user domain file is skipped rather than crashing pulse/daemon.
      }
    }
  }

  for (const repo of fallbackRepositories) {
    if (!repo || !repo.trim()) continue;
    const cwd = resolve(expandHome(repo));
    const id = basename(cwd) || "repo";
    if (seen.has(id) || loaded.some((d) => d.cwd === cwd)) continue;
    seen.add(id);
    loaded.push({
      id,
      name: id,
      cwd,
      sources: ["git", "github"],
      keywords: [id],
    });
  }

  return loaded;
}

export function findInvestDomain(domains: DomainConfig[]): DomainConfig | undefined {
  return domains.find(
    (d) =>
      d.id === "invest" ||
      d.sources?.includes("invest") ||
      Boolean(d.investBaseDir || d.investSignalsConfig),
  );
}

export function resolveDomainById(id: string | undefined, domains: DomainConfig[]): DomainConfig | undefined {
  if (!id) return undefined;
  return domains.find((d) => d.id === id);
}

export function matchDomainForSignal(
  signal: { source: string; title: string; summary: string; domainId?: string },
  domains: DomainConfig[],
): DomainConfig | undefined {
  if (signal.domainId) {
    const direct = resolveDomainById(signal.domainId, domains);
    if (direct) return direct;
  }
  const haystack = `${signal.title}\n${signal.summary}`.toLowerCase();
  for (const domain of domains) {
    if (domain.keywords?.some((kw) => kw && haystack.includes(kw.toLowerCase()))) {
      return domain;
    }
  }
  return domains.find((d) => d.sources?.includes(signal.source));
}

export function collectUrgentMentionPatterns(domains: DomainConfig[]): string[] {
  const out = new Set<string>();
  const envMentions = process.env.OVERLOAD_OWNER_MENTIONS;
  if (envMentions) {
    for (const token of envMentions.split(",").map((s) => s.trim()).filter(Boolean)) {
      out.add(token);
    }
  }
  for (const domain of domains) {
    for (const token of domain.urgentMentions ?? []) {
      if (token.trim()) out.add(token.trim());
    }
  }
  return [...out];
}

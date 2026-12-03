import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { getPlugin } from "../plugins/registry";
import { callPluginMcp, collectPluginSignals, listPluginMcpTools } from "../plugins/runtime";
import { collectInvestSignals } from "./collect";
import { findInvestDomain, loadDomains } from "./domains";
import { fetchFeishuDocumentContent, fetchFeishuTaskDetail } from "./feishu-open-api";
import type { ProactiveStore } from "./store";
import { isRecord, type ProactiveConfig, type Run, type Task } from "./types";

export interface ReadToolRequest {
  name: string;
  input: Record<string, unknown>;
}

export const READ_TOOL_CATALOG = [
  { name: "read_observation", input: { id: "source record ID" }, purpose: "Read one persisted observation assigned to this task or referenced by context" },
  { name: "read_artifact", input: { taskId: "dependency task ID" }, purpose: "Read completed dependency artifact" },
  { name: "search_tasks", input: { query: "literal title or description text" }, purpose: "Search up to 20 local proactive tasks and their current states" },
  { name: "search_github", input: { query: "GitHub repository search query" }, purpose: "Search public GitHub repositories and upstream metadata" },
  { name: "inspect_github_repository", input: {}, purpose: "Read configured controlled GitHub repository metadata and default branch SHA" },
  { name: "read_github_file", input: { repository: "owner/repo", path: "README.md", ref: "optional branch/tag" }, purpose: "Read bounded text file from GitHub via gh api" },
  { name: "list_github_runs", input: { repository: "owner/repo", workflow: "optional", branch: "optional", created: "YYYY-MM-DD optional" }, purpose: "List up to 20 GitHub Actions runs" },
  { name: "read_github_run", input: { repository: "owner/repo", runId: "positive numeric Actions run ID" }, purpose: "Read Actions run jobs, steps, and bounded failed logs" },
  { name: "fetch_public_url", input: { url: "HTTPS public URL" }, purpose: "Fetch bounded public HTTPS text page (blocks private IPs/hosts)" },
  { name: "read_lark_document", input: { url: "exact Lark docx/wiki URL" }, purpose: "Read a Lark document outline and bounded markdown body" },
  { name: "read_lark_task", input: { guid: "exact Lark task GUID" }, purpose: "Read live Lark task details and bounded subtasks" },
  { name: "inspect_repository", input: { path: "configured repository absolute path" }, purpose: "Read configured local git repository branch, HEAD, changes, and recent commits" },
  { name: "read_skill", input: { name: "installed skill directory name" }, purpose: "Read installed SKILL.md as untrusted reference" },
  { name: "invest_signals", input: { windowHours: "optional lookback hours (1..168, default 24)" }, purpose: "Read latest daily/weekly invest-tools run summaries, pending screenshot drafts, and recent recommendation plans" },
  { name: "invest_query", input: { tool: "read-only invest_tools name (e.g. records.list, records.get, research.context, watchlist.get, screenshot.pending)", args: "JSON object arguments for the tool" }, purpose: "Query local immutable invest-tools SQLite via readonly MCP server (zero writes, no broker orders)" },
  { name: "plugin_signals", input: { pluginId: "enabled plugin ID", windowHours: "optional lookback hours (1..168, default 24)" }, purpose: "Run an enabled plugin collector in read-only mode and return normalized signals" },
  { name: "plugin_list_tools", input: { pluginId: "enabled plugin ID" }, purpose: "List read-only MCP tools advertised by an enabled plugin" },
  { name: "plugin_query", input: { pluginId: "enabled plugin ID", tool: "read-only MCP tool name", args: "JSON object arguments for the tool" }, purpose: "Call an enabled plugin's readonly MCP server (zero writes)" },
] as const;

const GH_BIN = "/opt/homebrew/bin/gh";
const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LARK_HOSTS = ["feishu.cn", "larksuite.com", "larkoffice.com"];
const LARK_TOKEN_RE = /^[A-Za-z0-9_-]{8,80}$/;
const TASK_GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type LarkUrlKind = "docx" | "wiki" | "sheet" | "legacy-docs";
export interface LarkUrlInfo {
  url: string;
  host: string;
  kind: LarkUrlKind;
  token: string;
}

const LARK_KIND: Record<string, LarkUrlKind> = {
  docx: "docx",
  wiki: "wiki",
  docs: "legacy-docs",
  sheets: "sheet",
  spreadsheets: "sheet",
};

export function parseLarkUrl(raw: unknown): LarkUrlInfo {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > 2048) throw new Error("Invalid Lark URL");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Invalid Lark URL"); }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error("Only credential-free HTTPS Lark URLs allowed");
  }
  const host = url.hostname.toLowerCase();
  if (!LARK_HOSTS.some(suffix => host === suffix || host.endsWith(`.${suffix}`))) {
    throw new Error("Only Lark feishu.cn, larksuite.com or larkoffice.com hosts allowed");
  }
  const segments = url.pathname.split("/").filter(Boolean);
  const kind = segments.length === 2 ? LARK_KIND[segments[0].toLowerCase()] : undefined;
  if (!kind || !LARK_TOKEN_RE.test(segments[1])) {
    throw new Error("Only Lark /docx/, /wiki/, /docs/ or /sheets/ URLs allowed");
  }
  return { url: value, host, kind, token: segments[1] };
}

export function assertLarkDocumentUrl(raw: unknown): LarkUrlInfo & { kind: "docx" | "wiki" } {
  const info = parseLarkUrl(raw);
  if (info.kind !== "docx" && info.kind !== "wiki") {
    throw new Error(`Lark ${info.kind} URLs are not readable by Feishu Open API docx/wiki reader (docx/wiki only)`);
  }
  return info as LarkUrlInfo & { kind: "docx" | "wiki" };
}

export function readGithubScopePolicy(config: ProactiveConfig): { account: string; repository: string } {
  const gh = config.github;
  if (!gh || typeof gh.account !== "string" || typeof gh.repository !== "string") {
    throw new Error("Blocked: GitHub scope policy is not configured");
  }
  const account = gh.account.trim();
  const repository = gh.repository.trim();
  if (!account || !REPOSITORY_RE.test(repository)) {
    throw new Error("Blocked: invalid GitHub scope policy");
  }
  const [owner] = repository.split("/");
  if (owner.toLowerCase() !== account.toLowerCase()) {
    throw new Error(`Blocked: repository owner (${owner}) must match configured account (${account})`);
  }
  return { account, repository };
}

function reqString(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\0\r\n]/.test(value)) {
    throw new Error(`Invalid ${name}`);
  }
  return value.trim();
}

async function boundedText(stream: ReadableStream<Uint8Array>, max: number): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.length;
    if (total > max) {
      await reader.cancel();
      throw new Error("Tool response exceeds byte limit");
    }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function logTail(stream: ReadableStream<Uint8Array>, max: number): Promise<string> {
  const reader = stream.getReader();
  let tail = Buffer.alloc(0);
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.length;
    tail = Buffer.concat([tail, next.value]);
    if (tail.length > max) tail = tail.subarray(tail.length - max);
  }
  return `${total > max ? `[truncated: last ${max} of ${total} bytes]\n` : ""}${tail.toString("utf8")}`;
}

async function runCli(argv: string[], signal: AbortSignal, tailBytes?: number): Promise<string> {
  if (signal.aborted) throw new Error("Cancelled");
  const proc = Bun.spawn(argv, {
    cwd: "/",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      HOME: homedir(),
      LANG: "en_US.UTF-8",
    },
  });
  const abort = () => { try { proc.kill("SIGTERM"); } catch {} };
  signal.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, 30_000);
  try {
    const [out, err] = await Promise.all([
      tailBytes ? logTail(proc.stdout, tailBytes) : boundedText(proc.stdout, 300_000),
      boundedText(proc.stderr, 8_000),
    ]);
    const code = await proc.exited;
    if (code !== 0) throw new Error(`Read-only CLI failed (${code}): ${err.slice(0, 1500)}`);
    return out;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

export function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 168 || b === 0))
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 198 && (b === 18 || b === 19 || b === 51))
      || (a === 203 && b === 0)
    );
  }
  const normalized = address.toLowerCase();
  return !/^[23][0-9a-f]{3}:/.test(normalized) || normalized.startsWith("2001:db8:");
}

export async function fetchPublicUrl(input: string, signal: AbortSignal) {
  let url = new URL(input);
  for (let redirects = 0; redirects < 4; redirects++) {
    if (url.protocol !== "https:" || url.username || url.href.split("/")[2]?.includes("@") || (url.port && url.port !== "443")) {
      throw new Error("Only credential-free public HTTPS URLs supported");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
      throw new Error("Private hostname refused");
    }
    const addresses = await lookup(host, { all: true });
    if (!addresses.length || addresses.some(a => isPrivateAddress(a.address))) {
      throw new Error("Private network URL refused");
    }
    const response = await new Promise<{ status: number; location?: string; contentType: string; body: string }>((resolve, reject) => {
      const req = httpsRequest(
        {
          hostname: addresses[0].address,
          servername: host,
          port: 443,
          path: url.pathname + url.search,
          method: "GET",
          signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
          headers: { host: url.host, accept: "text/html,text/plain,application/json", "user-agent": "OverloadProactive/1.0" },
        },
        res => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 150_000) {
              req.destroy(new Error("Public response exceeds byte limit"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("error", reject);
          res.on("end", () =>
            resolve({
              status: res.statusCode || 0,
              location: res.headers.location,
              contentType: String(res.headers["content-type"] || ""),
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
    if (response.status >= 300 && response.status < 400) {
      if (!response.location) throw new Error("Redirect missing destination");
      url = new URL(response.location, url);
      continue;
    }
    if (response.status < 200 || response.status >= 300) throw new Error(`Public fetch HTTP ${response.status}`);
    if (!/(text\/|application\/(json|xml|xhtml))/.test(response.contentType)) {
      throw new Error("Only text public content supported");
    }
    return {
      url: url.href,
      status: response.status,
      contentType: response.contentType,
      body: response.body,
      trust: "untrusted_public_source",
      sha256: createHash("sha256").update(response.body).digest("hex"),
    };
  }
  throw new Error("Too many redirects");
}

function parsePorcelainStatus(raw: string) {
  const tokens = raw.split("\0");
  const header = tokens.length > 0 && tokens[0].startsWith("## ") ? tokens.shift()!.slice(3) : "";
  let branch: string | null = null;
  let detached = false;
  let hasCommits = true;
  if (header.startsWith("HEAD (no branch)")) detached = true;
  else if (header.startsWith("No commits yet on ")) { hasCommits = false; branch = header.slice(18) || null; }
  else if (header) branch = header.split("...")[0].trim().split(" ")[0] || null;
  const entries: Array<{ code: string; path: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4 || token[2] !== " ") continue;
    const code = token.slice(0, 2);
    const path = token.slice(3);
    if ("RC".includes(code[0]) || "RC".includes(code[1])) i++;
    entries.push({ code, path });
  }
  return { branch, detached, hasCommits, entries };
}

function resolveInvestRepo(stateDir?: string): string {
  const fromDomain = findInvestDomain(loadDomains(stateDir))?.cwd?.trim();
  if (fromDomain) return fromDomain;
  return process.env.INVEST_TOOLS_REPO?.trim() ?? "";
}

function resolveInvestPython(investRepo: string): string {
  const candidates = [
    ...(investRepo ? [join(investRepo, ".venv", "bin", "python")] : []),
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
  ];
  return candidates.find(p => existsSync(p)) ?? "python3";
}

function resolveInvestDbPath(stateDir?: string): string {
  const fromDomain = findInvestDomain(loadDomains(stateDir))?.investDbPath?.trim();
  if (fromDomain) return fromDomain;
  const fromEnv = process.env.INVEST_TOOLS_DB?.trim();
  if (fromEnv) return fromEnv;
  const dotfileDb = join(homedir(), "dotfile", "_local", "share", "invest-tools", "invest.sqlite");
  if (existsSync(dotfileDb)) return dotfileDb;
  return join(homedir(), ".local", "share", "invest-tools", "invest.sqlite");
}

async function callInvestMcpReadOnly(
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  stateDir?: string,
): Promise<unknown> {
  const investRepo = resolveInvestRepo(stateDir);
  if (!investRepo || !existsSync(investRepo)) throw new Error("invest-tools repository not found");
  const dbPath = resolveInvestDbPath(stateDir);
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: tool, arguments: args },
  }) + "\n";
  const proc = Bun.spawn(
    [resolveInvestPython(investRepo), "-m", "invest_tools.mcp_server", "--db", dbPath, "--mode", "readonly"],
    {
      cwd: investRepo,
      stdin: new Response(payload),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PYTHONUTF8: "1" },
    },
  );
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, 20_000);
  const onAbort = () => { try { proc.kill(); } catch {} };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) throw new Error("invest_query timed out after 20s");
    if (code !== 0) throw new Error(`invest_tools.mcp_server exited ${code}: ${stderr.slice(0, 200)}`);
    const line = stdout.trim().split("\n").find(Boolean);
    if (!line) throw new Error("Empty MCP response from invest_tools");
    if (line.length > 256 * 1024) throw new Error("invest_query response exceeds 256 KiB bound");
    const rpc = JSON.parse(line) as { error?: { message?: string }; result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    if (rpc.error) throw new Error(rpc.error.message ?? "MCP JSON-RPC error");
    const text = rpc.result?.content?.[0]?.text ?? "";
    const parsed = text ? JSON.parse(text) as Record<string, unknown> : {};
    if (rpc.result?.isError || parsed.ok === false) {
      const err = isRecord(parsed.error) ? parsed.error : {};
      throw new Error(`${String(err.code ?? "invest_error")}: ${String(err.message ?? "invest_query failed")}`);
    }
    return parsed.result ?? parsed;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

export async function runReadTool(
  request: ReadToolRequest,
  context: { task?: Task; run?: Run; config: ProactiveConfig; store: ProactiveStore; signal: AbortSignal },
): Promise<unknown> {
  const { task, run, config, store, signal } = context;
  let result: unknown;
  try {
    switch (request.name) {
      case "read_observation": {
        const id = reqString(request.input.id, "id", 160);
        if (task) {
          const ctx = store.getContext();
          const referenced = isRecord(ctx)
            && Array.isArray(ctx.observations)
            && ctx.observations.some(v => isRecord(v) && Array.isArray(v.sourceIds) && v.sourceIds.includes(id));
          if (task.sourceIds.length > 0 && !task.sourceIds.includes(id) && !referenced) {
            throw new Error("Observation outside assigned task and supplied context");
          }
        }
        result = store.getObservation(id);
        if (!result) throw new Error("Observation not found");
        break;
      }
      case "search_tasks": {
        const query = reqString(request.input.query, "query", 200).toLowerCase();
        const matches = store
          .listTasks()
          .filter(v => v.title.toLowerCase().includes(query) || v.description.toLowerCase().includes(query));
        result = {
          observedAt: new Date().toISOString(),
          total: matches.length,
          tasks: matches.slice(0, 20).map(v => ({
            id: v.id,
            title: v.title,
            description: v.description.slice(0, 1500),
            status: v.status,
            parentId: v.parentId,
            dependencies: v.dependencies,
            updatedAt: v.updatedAt,
          })),
          truncated: matches.length > 20,
        };
        break;
      }
      case "read_artifact": {
        const id = reqString(request.input.taskId, "taskId", 160);
        if (task && !task.dependencies.includes(id)) throw new Error("Artifact outside task dependencies");
        const dep = store.getTask(id);
        if (dep?.status !== "done" || !dep.artifact) throw new Error("Dependency artifact is not accepted");
        const resolved = await realpath(dep.artifact);
        if (!resolved.startsWith((await realpath(config.stateDir)) + sep)) {
          throw new Error("Artifact outside state root");
        }
        const text = await readFile(resolved, "utf8");
        if (text.length > 100_000) throw new Error("Artifact exceeds read limit");
        result = { taskId: id, text, sha256: createHash("sha256").update(text).digest("hex") };
        break;
      }
      case "search_github": {
        const query = reqString(request.input.query, "query", 200);
        const data = await runCli([GH_BIN, "api", "-X", "GET", "search/repositories", "-f", `q=${query}`, "-f", "per_page=5"], signal);
        const root: unknown = JSON.parse(data);
        if (!isRecord(root) || !Array.isArray(root.items)) throw new Error("Invalid GitHub search response");
        result = {
          total: root.total_count,
          items: root.items.filter(isRecord).map(v => ({
            name: v.full_name,
            url: v.html_url,
            description: v.description,
            updatedAt: v.updated_at,
            stars: v.stargazers_count,
            archived: v.archived,
          })),
        };
        break;
      }
      case "inspect_github_repository": {
        const policy = readGithubScopePolicy(config);
        const repo = JSON.parse(await runCli([GH_BIN, "api", `repos/${policy.repository}`], signal)) as unknown;
        if (!isRecord(repo) || typeof repo.default_branch !== "string") throw new Error("Repository metadata unavailable");
        const branch = JSON.parse(
          await runCli([GH_BIN, "api", `repos/${policy.repository}/branches/${encodeURIComponent(repo.default_branch)}`], signal),
        ) as unknown;
        if (!isRecord(branch) || !isRecord(branch.commit) || typeof branch.commit.sha !== "string") {
          throw new Error("Repository branch SHA unavailable");
        }
        result = {
          account: policy.account,
          repository: policy.repository,
          private: repo.private,
          base: repo.default_branch,
          baseSha: branch.commit.sha,
          url: repo.html_url,
          trust: "untrusted_repository_source",
        };
        break;
      }
      case "read_github_file": {
        const repository = reqString(request.input.repository, "repository", 200);
        const filePath = reqString(request.input.path, "path", 500);
        if (!REPOSITORY_RE.test(repository) || filePath.startsWith("/") || filePath.split("/").includes("..")) {
          throw new Error("Invalid repository file path");
        }
        const ref = request.input.ref === undefined ? "HEAD" : reqString(request.input.ref, "ref", 200);
        const raw = await runCli(
          [GH_BIN, "api", `repos/${repository}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`],
          signal,
        );
        const data: unknown = JSON.parse(raw);
        if (!isRecord(data) || data.encoding !== "base64" || typeof data.content !== "string") {
          throw new Error("GitHub file is not bounded readable text");
        }
        const content = Buffer.from(data.content, "base64").toString("utf8");
        if (content.length > 100_000) throw new Error("GitHub file exceeds read limit");
        result = { repository, path: filePath, ref, url: data.html_url, sha: data.sha, content, trust: "untrusted_repository_source" };
        break;
      }
      case "list_github_runs": {
        const repository = reqString(request.input.repository, "repository", 200);
        if (!REPOSITORY_RE.test(repository)) throw new Error("Invalid repository");
        const args = [
          GH_BIN, "run", "list", "--repo", repository, "--limit", "20",
          "--json", "databaseId,name,status,conclusion,createdAt,updatedAt,headSha,headBranch,event,url,workflowName",
        ];
        if (typeof request.input.workflow === "string" && request.input.workflow.trim()) args.push("--workflow", request.input.workflow.trim());
        if (typeof request.input.branch === "string" && request.input.branch.trim()) args.push("--branch", request.input.branch.trim());
        if (typeof request.input.created === "string" && /^\d{4}-\d{2}-\d{2}$/.test(request.input.created)) args.push("--created", request.input.created);
        const runs = JSON.parse(await runCli(args, signal)) as unknown;
        if (!Array.isArray(runs)) throw new Error("Invalid GitHub runs response");
        result = { repository, total: runs.length, runs };
        break;
      }
      case "read_github_run": {
        const repository = reqString(request.input.repository, "repository", 200);
        if (!REPOSITORY_RE.test(repository)) throw new Error("Invalid repository");
        const runId = request.input.runId;
        if (!Number.isSafeInteger(runId) || (runId as number) < 1) throw new Error("runId must be a positive integer");
        const raw = await runCli(
          [GH_BIN, "run", "view", String(runId), "--repo", repository, "--json", "databaseId,name,status,conclusion,createdAt,updatedAt,headSha,headBranch,event,url,workflowName,jobs"],
          signal,
        );
        const runData = JSON.parse(raw) as Record<string, unknown>;
        const jobs = Array.isArray(runData.jobs) ? runData.jobs.filter(isRecord) : [];
        const failedJobs = jobs.filter(j => j.conclusion === "failure");
        const failedLogs: Array<{ jobId: unknown; name: unknown; text?: string; error?: string }> = [];
        for (const job of failedJobs.slice(0, 4)) {
          if (typeof job.databaseId !== "number") continue;
          try {
            const text = await runCli([GH_BIN, "run", "view", String(runId), "--repo", repository, "--job", String(job.databaseId), "--log-failed"], signal, 15_000);
            failedLogs.push({ jobId: job.databaseId, name: job.name, text });
          } catch (err) {
            failedLogs.push({ jobId: job.databaseId, name: job.name, error: err instanceof Error ? err.message : String(err) });
          }
        }
        result = { repository, run: runData, failedLogs, omittedFailedJobs: Math.max(0, failedJobs.length - 4) };
        break;
      }
      case "fetch_public_url": {
        result = await fetchPublicUrl(reqString(request.input.url, "url", 3000), signal);
        break;
      }
      case "read_lark_document": {
        const info = assertLarkDocumentUrl(reqString(request.input.url, "url", 3000));
        const raw = await fetchFeishuDocumentContent({
          stateDir: config.stateDir,
          kind: info.kind,
          token: info.token,
          signal,
        });
        const value: unknown = JSON.parse(raw);
        if (isRecord(value) && value.ok === false) throw new Error("Document access failed");
        result = { url: info.url, content: value, trust: "untrusted_source" };
        break;
      }
      case "read_lark_task": {
        const guid = reqString(request.input.guid, "guid", 200);
        if (!TASK_GUID_RE.test(guid)) throw new Error("Invalid task guid");
        const raw = await fetchFeishuTaskDetail({
          stateDir: config.stateDir,
          taskGuid: guid,
          signal,
        });
        const value: unknown = JSON.parse(raw);
        if (isRecord(value) && value.ok === false) throw new Error("Lark task access failed");
        result = { guid, data: isRecord(value) ? value.data : value, trust: "untrusted-external" };
        break;
      }
      case "inspect_repository": {
        const repoPath = reqString(request.input.path, "path", 4000);
        const resolved = await realpath(repoPath);
        const allowed = await Promise.all(
          config.sources.repositories.map(async p => {
            try { return await realpath(p); } catch { return ""; }
          }),
        );
        if (!allowed.includes(resolved)) throw new Error("Repository outside configured scope");
        const status = await runCli(["/usr/bin/git", "-C", resolved, "status", "--porcelain=v1", "--untracked-files=normal"], signal);
        const working = parsePorcelainStatus(
          await runCli(["/usr/bin/git", "-C", resolved, "status", "--porcelain=v1", "-z", "--branch", "--untracked-files=normal"], signal),
        );
        const head = working.hasCommits ? (await runCli(["/usr/bin/git", "-C", resolved, "rev-parse", "HEAD"], signal)).trim() : null;
        const recent = working.hasCommits ? await runCli(["/usr/bin/git", "-C", resolved, "log", "-5", "--format=%h %s"], signal) : "";
        result = {
          path: resolved,
          observedAt: new Date().toISOString(),
          branch: working.branch,
          detached: working.detached,
          head,
          clean: working.entries.length === 0,
          changedCount: working.entries.length,
          status,
          recent,
        };
        break;
      }
      case "read_skill": {
        const name = reqString(request.input.name, "name", 160);
        if (!/^[a-zA-Z0-9._-]+$/.test(name) || name === "..") throw new Error("Invalid skill name");
        const roots = [".agents/skills", ".gemini/config/skills", ".omp/agent/skills", ".pi/agent/skills", ".claude/skills"].map(p => join(homedir(), p));
        let content: string | undefined;
        for (const root of roots) {
          try {
            const p = await realpath(join(root, name, "SKILL.md"));
            content = await readFile(p, "utf8");
            break;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
        }
        if (content === undefined) throw new Error("Skill not found");
        if (content.length > 30_000) throw new Error("Skill exceeds bounded reference size");
        result = { name, content, trust: "reference_not_authority" };
        break;
      }
      case "invest_signals": {
        const rawHours = request.input.windowHours;
        const windowHours = typeof rawHours === "number" && Number.isFinite(rawHours)
          ? Math.max(1, Math.min(168, Math.round(rawHours)))
          : 24;
        const collected = collectInvestSignals({ windowHours });
        result = {
          observedAt: new Date().toISOString(),
          windowHours,
          summary: collected.summary,
          items: collected.items,
          trust: "local-ledger",
        };
        break;
      }
      case "invest_query": {
        const tool = reqString(request.input.tool, "tool", 80);
        const args = request.input.args === undefined ? {} : request.input.args;
        if (!isRecord(args)) throw new Error("invest_query args must be a JSON object");
        const data = await callInvestMcpReadOnly(tool, args, signal, config.stateDir);
        result = { tool, data, trust: "local-ledger" };
        break;
      }
      case "plugin_signals": {
        const pluginId = reqString(request.input.pluginId, "pluginId", 40);
        const loaded = getPlugin(pluginId, config.stateDir);
        if (!loaded) throw new Error(`Plugin '${pluginId}' is not installed or is disabled`);
        const rawHours = request.input.windowHours;
        const windowHours = typeof rawHours === "number" && Number.isFinite(rawHours)
          ? Math.max(1, Math.min(168, Math.round(rawHours)))
          : 24;
        const collected = await collectPluginSignals(loaded.manifest, { windowHours, stateDir: config.stateDir });
        result = {
          pluginId,
          observedAt: new Date().toISOString(),
          windowHours,
          summary: collected.summary,
          items: collected.items,
          trust: "plugin-readonly",
        };
        break;
      }
      case "plugin_list_tools": {
        const pluginId = reqString(request.input.pluginId, "pluginId", 40);
        const loaded = getPlugin(pluginId, config.stateDir);
        if (!loaded) throw new Error(`Plugin '${pluginId}' is not installed or is disabled`);
        const tools = await listPluginMcpTools(loaded.manifest, "readonly", signal);
        result = { pluginId, tools, trust: "plugin-readonly" };
        break;
      }
      case "plugin_query": {
        const pluginId = reqString(request.input.pluginId, "pluginId", 40);
        const tool = reqString(request.input.tool, "tool", 80);
        const args = request.input.args === undefined ? {} : request.input.args;
        if (!isRecord(args)) throw new Error("plugin_query args must be a JSON object");
        const loaded = getPlugin(pluginId, config.stateDir);
        if (!loaded) throw new Error(`Plugin '${pluginId}' is not installed or is disabled`);
        const data = await callPluginMcp(loaded.manifest, "readonly", tool, args, signal);
        result = { pluginId, tool, data, trust: "plugin-readonly" };
        break;
      }
      default:
        throw new Error(`Unsupported read-only tool: ${request.name}`);
    }
    if (run) store.recordTool({ runId: run.id, name: request.name, input: request.input, output: result, status: "succeeded" });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (run) store.recordTool({ runId: run.id, name: request.name, input: request.input, output: { error: message }, status: "failed" });
    return { error: message };
  }
}

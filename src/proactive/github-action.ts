import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { ProactiveStore } from "./store";
import { stripPrivateLinesForOutbound } from "./privacy-strip";
import { isRecord, type Action, type Approval, type ProactiveConfig } from "./types";

const GH = "/opt/homebrew/bin/gh";
const OUTPUT_LIMIT = 2_000_000;
const ERROR_LIMIT = 32_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_FILES = 20;
const MAX_CONTENT_CHARS = 200_000;

export type ActionExecutionResult = { status: "succeeded" | "failed" | "uncertain"; result: unknown };
type GithubPolicy = { account: string; repository: string };
type PullRequestPayload = {
  owner: string;
  repo: string;
  base: string;
  baseSha: string;
  head: string;
  title: string;
  body: string;
  files: Array<{ path: string; content: string }>;
};
type CommandResult = { stdout: string; stderr: string; code: number | null };

function blocked(message: string): never {
  throw new Error(`Blocked: ${message}`);
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => key in value);
}
function nonEmptyString(value: unknown, name: string, maximum = 200_000): string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) {
    blocked(`${name} must be a non-empty string no longer than ${maximum} characters`);
  }
  return value;
}
function validUtf8(value: string): boolean {
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
}
function endpointPart(value: string): string {
  return encodeURIComponent(value);
}
function isNotFound(result: CommandResult): boolean {
  return /\b(HTTP )?404\b|not found/i.test(result.stderr);
}

export function readGithubPolicy(config: ProactiveConfig): GithubPolicy {
  const github = config.github as unknown;
  if (!isRecord(github) || !exactKeys(github, ["account", "repository"])) {
    blocked("config.github must contain exactly account and repository");
  }
  const account = nonEmptyString(github.account, "config.github.account", 100);
  const repository = nonEmptyString(github.repository, "config.github.repository", 200);
  const slash = repository.indexOf("/");
  if (slash <= 0 || slash !== repository.lastIndexOf("/") || slash === repository.length - 1) {
    blocked("config.github.repository must be exactly owner/repository");
  }
  const [owner, repo] = repository.split("/");
  if (
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner)
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(repo)
    || repo === "."
    || repo === ".."
  ) {
    blocked("config.github.repository must use valid GitHub account/repository names");
  }
  if (owner.toLowerCase() !== account.toLowerCase()) {
    blocked("config.github.repository owner must equal config.github.account");
  }
  return { account, repository: `${account}/${repo}` };
}

function assertRepository(owner: unknown, repo: unknown, policy: GithubPolicy): void {
  const configured = policy.repository.split("/");
  if (
    typeof owner !== "string"
    || typeof repo !== "string"
    || owner.toLowerCase() !== configured[0].toLowerCase()
    || repo.toLowerCase() !== configured[1].toLowerCase()
  ) {
    blocked(`GitHub target must be configured repository ${policy.repository}`);
  }
}

function assertPath(path: string): void {
  if (!path || path.length > 4096 || path.startsWith("/") || path.includes("\\") || path.includes("\0") || /[\x00-\x1f\x7f]/.test(path)) {
    blocked("GitHub file path must be a safe relative POSIX path");
  }
  const segments = path.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === ".." || segment.toLowerCase() === ".git")) {
    blocked("GitHub file path contains a forbidden segment");
  }
}

function assertGitRef(name: string, value: string): void {
  if (
    value.startsWith("/")
    || value.endsWith("/")
    || value.endsWith(".")
    || value.includes("..")
    || value.includes("@{")
    || /[\s~^:?*\\[\]\x00-\x1f\x7f]/.test(value)
    || value.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock"))
  ) {
    blocked(`${name} is not an allowed branch name`);
  }
}

function assertPullRequestPayload(payload: Record<string, unknown>, policy: GithubPolicy): asserts payload is PullRequestPayload {
  const keys = ["owner", "repo", "base", "baseSha", "head", "title", "body", "files"] as const;
  if (!exactKeys(payload, keys)) {
    blocked("github_pull_request payload must contain exactly owner, repo, base, baseSha, head, title, body, and files");
  }
  assertRepository(payload.owner, payload.repo, policy);
  const base = nonEmptyString(payload.base, "github_pull_request.base", 255);
  assertGitRef("github_pull_request.base", base);
  if (typeof payload.baseSha !== "string" || !/^[0-9a-f]{40}$/i.test(payload.baseSha)) {
    blocked("github_pull_request.baseSha must be exactly a 40-hex commit SHA");
  }
  const head = nonEmptyString(payload.head, "github_pull_request.head", 255);
  if (!head.startsWith("agent/") || head === "agent/" || head === "main" || head === "master") {
    blocked("github_pull_request.head must be a safe agent/ branch name");
  }
  assertGitRef("github_pull_request.head", head);
  const title = nonEmptyString(payload.title, "github_pull_request.title", 256);
  const body = nonEmptyString(payload.body, "github_pull_request.body", MAX_CONTENT_CHARS);
  if (!validUtf8(title) || !validUtf8(body)) {
    blocked("github_pull_request title and body must be valid UTF-8 text");
  }
  if (!Array.isArray(payload.files) || payload.files.length < 1 || payload.files.length > MAX_FILES) {
    blocked(`github_pull_request.files must contain 1..${MAX_FILES} files`);
  }
  let total = 0;
  const paths = new Set<string>();
  for (const file of payload.files) {
    if (!isRecord(file) || !exactKeys(file, ["path", "content"]) || typeof file.path !== "string" || typeof file.content !== "string") {
      blocked("github_pull_request.files entries must contain exactly path and content");
    }
    assertPath(file.path);
    if (!validUtf8(file.content)) blocked(`GitHub file ${file.path} is not valid UTF-8 text`);
    if (paths.has(file.path)) blocked(`github_pull_request contains duplicate path ${file.path}`);
    paths.add(file.path);
    total += file.content.length;
  }
  if (total > MAX_CONTENT_CHARS) blocked(`github_pull_request file content exceeds ${MAX_CONTENT_CHARS} characters`);
}

export function validateGithubAction(action: Action, config: ProactiveConfig): void {
  const policy = readGithubPolicy(config);
  if (!isRecord(action.payload)) blocked("GitHub action payload must be an object");
  if (action.kind === "github_comment") {
    if (!exactKeys(action.payload, ["owner", "repo", "issueNumber", "body"])) {
      blocked("github_comment payload must contain exactly owner, repo, issueNumber, and body");
    }
    assertRepository(action.payload.owner, action.payload.repo, policy);
    if (!Number.isSafeInteger(action.payload.issueNumber) || (action.payload.issueNumber as number) < 1) {
      blocked("github_comment.issueNumber must be a positive integer");
    }
    const body = nonEmptyString(action.payload.body, "github_comment.body");
    if (!validUtf8(body)) blocked("github_comment.body must be valid UTF-8 text");
    return;
  }
  if (action.kind === "github_pull_request") {
    assertPullRequestPayload(action.payload, policy);
    return;
  }
  blocked("Action is not a GitHub action");
}

async function runGh(args: string[], input = ""): Promise<CommandResult> {
  if (!existsSync(GH)) throw new Error(`GitHub CLI unavailable at ${GH}`);
  const deferred = Promise.withResolvers<CommandResult>();
  const child = spawn(GH, args, {
    cwd: "/",
    env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin", HOME: process.env.HOME || "/", LANG: "en_US.UTF-8" },
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let complete = false;
  const finish = (result: CommandResult) => {
    if (!complete) {
      complete = true;
      clearTimeout(timer);
      deferred.resolve(result);
    }
  };
  const timer = setTimeout(() => {
    if (complete) return;
    complete = true;
    try { process.kill(-child.pid!, "SIGTERM"); } catch { child.kill("SIGTERM"); }
    deferred.reject(new Error("GitHub CLI timed out; no automatic retry."));
  }, REQUEST_TIMEOUT_MS);
  child.stdout.on("data", (chunk: Buffer) => {
    if (stdout.length < OUTPUT_LIMIT) stdout += chunk.toString("utf8").slice(0, OUTPUT_LIMIT - stdout.length);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < ERROR_LIMIT) stderr += chunk.toString("utf8").slice(0, ERROR_LIMIT - stderr.length);
  });
  child.on("error", err => {
    if (!complete) { complete = true; clearTimeout(timer); deferred.reject(err); }
  });
  child.on("close", code => finish({ stdout, stderr, code }));
  child.stdin.end(input);
  return await deferred.promise;
}

async function githubApi(method: "GET" | "POST", endpoint: string, body?: unknown): Promise<unknown> {
  const result = await runGh(
    ["api", "--method", method, endpoint, ...(body === undefined ? [] : ["--input", "-"])],
    body === undefined ? "" : JSON.stringify(body),
  );
  if (result.code !== 0) {
    throw new Error(`GitHub API ${method} ${endpoint} failed: ${result.stderr.slice(0, 2000) || `exit code ${result.code}`}`);
  }
  try { return JSON.parse(result.stdout) as unknown; } catch {
    throw new Error(`GitHub API ${method} ${endpoint} returned invalid JSON`);
  }
}

function asObj(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} response was not an object`);
  return value;
}

function strField(value: Record<string, unknown>, field: string, label: string): string {
  if (typeof value[field] !== "string" || !value[field]) throw new Error(`${label} response omitted ${field}`);
  return value[field];
}

function fileModes(tree: Record<string, unknown>, files: PullRequestPayload["files"]): Array<{ path: string; mode: string; type: "blob" }> {
  if (tree.truncated === true || !Array.isArray(tree.tree)) {
    blocked("Base tree response is truncated; cannot safely validate file targets");
  }
  const entries = new Map<string, Record<string, unknown>>();
  for (const entry of tree.tree) {
    if (isRecord(entry) && typeof entry.path === "string") entries.set(entry.path, entry);
  }
  return files.map(file => {
    const segments = file.path.split("/");
    for (let count = 1; count < segments.length; count++) {
      const ancestor = entries.get(segments.slice(0, count).join("/"));
      if (ancestor && ancestor.type !== "tree") blocked(`GitHub file target ${file.path} has a non-directory ancestor`);
    }
    const existing = entries.get(file.path);
    if (!existing) return { path: file.path, mode: "100644", type: "blob" };
    if (existing.type !== "blob" || (existing.mode !== "100644" && existing.mode !== "100755")) {
      blocked(`GitHub file target ${file.path} is not a regular file`);
    }
    return { path: file.path, mode: existing.mode as string, type: "blob" };
  });
}

export async function executeGithubPullRequest(
  approval: Approval,
  config: ProactiveConfig,
  store: ProactiveStore,
): Promise<ActionExecutionResult> {
  const receipts: Record<string, unknown> = {};
  let dispatched = false;
  try {
    validateGithubAction(approval.action, config);
    if (approval.action.kind !== "github_pull_request") {
      return { status: "failed", result: { error: "Approval is not a github_pull_request action" } };
    }
    const policy = readGithubPolicy(config);
    const payload = approval.action.payload as PullRequestPayload;
    const outboundTitle = stripPrivateLinesForOutbound(payload.title);
    const outboundBody = stripPrivateLinesForOutbound(payload.body);
    if (!outboundTitle.trim()) {
      return { status: "failed", result: { error: "GitHub PR blocked: title empty after stripping [private]/[inference] lines" } };
    }
    const [owner, repo] = policy.repository.split("/");
    const root = `repos/${endpointPart(owner)}/${endpointPart(repo)}`;

    const user = asObj(await githubApi("GET", "user"), "Authenticated user");
    if (typeof user.login !== "string" || user.login.toLowerCase() !== policy.account.toLowerCase()) {
      return { status: "failed", result: { error: `Authenticated GitHub account must be ${policy.account}` } };
    }
    const headEndpoint = `${root}/git/ref/heads/${payload.head.split("/").map(endpointPart).join("/")}`;
    const headCheck = await runGh(["api", "--method", "GET", headEndpoint]);
    if (headCheck.code === 0) {
      return { status: "failed", result: { error: `GitHub branch ${payload.head} already exists; it will not be overwritten` } };
    }
    if (!isNotFound(headCheck)) {
      return { status: "failed", result: { error: `Unable to establish that branch ${payload.head} is absent: ${headCheck.stderr.slice(0, 1000)}` } };
    }

    const baseRef = asObj(await githubApi("GET", `${root}/git/ref/heads/${endpointPart(payload.base)}`), "Base ref");
    const baseObject = asObj(baseRef.object, "Base ref object");
    if (strField(baseObject, "sha", "Base ref").toLowerCase() !== payload.baseSha.toLowerCase()) {
      return { status: "failed", result: { error: "Base branch HEAD does not match approved baseSha" } };
    }
    const baseCommit = asObj(await githubApi("GET", `${root}/git/commits/${payload.baseSha}`), "Base commit");
    const baseTree = asObj(baseCommit.tree, "Base commit tree");
    const baseTreeSha = strField(baseTree, "sha", "Base commit tree");
    const recursiveTree = asObj(await githubApi("GET", `${root}/git/trees/${baseTreeSha}?recursive=1`), "Base tree");
    const modes = fileModes(recursiveTree, payload.files);

    const blobs: Array<{ path: string; sha: string }> = [];
    receipts.blobs = blobs;
    for (const file of payload.files) {
      dispatched = true;
      const blob = asObj(await githubApi("POST", `${root}/git/blobs`, { content: file.content, encoding: "utf-8" }), `Blob ${file.path}`);
      blobs.push({ path: file.path, sha: strField(blob, "sha", `Blob ${file.path}`) });
    }
    dispatched = true;
    const newTree = asObj(
      await githubApi("POST", `${root}/git/trees`, {
        base_tree: baseTreeSha,
        tree: modes.map(mode => ({ ...mode, sha: blobs.find(b => b.path === mode.path)!.sha })),
      }),
      "New tree",
    );
    const treeSha = strField(newTree, "sha", "New tree");
    receipts.treeSha = treeSha;

    const commit = asObj(
      await githubApi("POST", `${root}/git/commits`, { message: outboundTitle, tree: treeSha, parents: [payload.baseSha] }),
      "New commit",
    );
    const commitSha = strField(commit, "sha", "New commit");
    receipts.commitSha = commitSha;

    const ref = asObj(await githubApi("POST", `${root}/git/refs`, { ref: `refs/heads/${payload.head}`, sha: commitSha }), "New ref");
    receipts.ref = strField(ref, "ref", "New ref");
    receipts.headSha = commitSha;

    const pull = asObj(
      await githubApi("POST", `${root}/pulls`, { title: outboundTitle, head: payload.head, base: payload.base, body: outboundBody, draft: true }),
      "Pull request",
    );
    const number = pull.number;
    const url = pull.html_url;
    if (!Number.isSafeInteger(number) || typeof url !== "string") throw new Error("Pull request response omitted number or html_url");
    receipts.pullRequest = { number, url };

    const checked = asObj(await githubApi("GET", `${root}/pulls/${number}`), "Pull request readback");
    const checkedHead = asObj(checked.head, "Pull request head");
    const checkedBase = asObj(checked.base, "Pull request base");
    if (
      checked.draft !== true
      || checked.title !== outboundTitle
      || checked.body !== outboundBody
      || checkedHead.ref !== payload.head
      || checkedHead.sha !== commitSha
      || checkedBase.ref !== payload.base
      || typeof checkedBase.sha !== "string"
      || checkedBase.sha.toLowerCase() !== payload.baseSha.toLowerCase()
    ) {
      throw new Error("Pull request readback did not match exact approved draft");
    }

    const result = { repository: policy.repository, url, number, headSha: commitSha, branch: payload.head, baseSha: payload.baseSha, authenticatedAccount: user.login };
    store.addEvent("github_pull_request", "GitHub draft pull request verified by API readback.", approval.id, result);
    return { status: "succeeded", result };
  } catch (error) {
    const message = error instanceof Error ? error.message : "GitHub pull request execution failed";
    if (!dispatched) return { status: "failed", result: { error: message } };
    const result = { error: message, ...receipts };
    store.addEvent("github_pull_request_uncertain", "GitHub PR dispatch or verification became uncertain; do not retry.", approval.id, result);
    return { status: "uncertain", result };
  }
}

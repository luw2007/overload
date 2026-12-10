import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { link, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { recordOutboundMessage } from "../adapters/store";
import { createFeishuTask, sendFeishuBotMessage } from "./feishu-open-api";
import { computeScopeFingerprint, getTarget } from "../decision-bot/mailbox";
import { executePluginAction } from "../plugins/runtime";
import { isWeakSignalId } from "../plugins/collector-guard";
import { executeGithubPullRequest, readGithubPolicy, validateGithubAction, type ActionExecutionResult } from "./github-action";
import { submitAndReconcileOutboxDecision } from "./outbox-bridge";
import { stripPrivateLinesForOutbound } from "./privacy-strip";
import { payloadDigest, type ProactiveStore } from "./store";
import { isRecord, type Approval, type ProactiveConfig } from "./types";

type CommandResult = { stdout: string; stderr: string; code: number | null };

const GH = "/opt/homebrew/bin/gh";

function failed(error: string): ActionExecutionResult {
  return { status: "failed", result: { error } };
}
function uncertain(error: string): ActionExecutionResult {
  return { status: "uncertain", result: { error } };
}
function exactKeys(record: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(record).length === keys.length && keys.every(key => key in record);
}

async function runCommand(cmd: string, args: string[], input: string, env: Record<string, string> = {}): Promise<CommandResult> {
  const deferred = Promise.withResolvers<CommandResult>();
  const child = spawn(cmd, args, {
    cwd: "/",
    env: {
      PATH: [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      HOME: process.env.HOME || homedir() || "/",
      ...env,
    },
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let complete = false;
  const timer = setTimeout(() => {
    if (complete) return;
    complete = true;
    try { process.kill(-child.pid!, "SIGTERM"); } catch { child.kill("SIGTERM"); }
    deferred.reject(new Error("External effect timed out; outcome uncertain, no automatic retry."));
  }, 30_000);
  child.stdout.on("data", (chunk: Buffer) => {
    if (stdout.length < 128_000) stdout += chunk.toString("utf8").slice(0, 128_000 - stdout.length);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 32_000) stderr += chunk.toString("utf8").slice(0, 32_000 - stderr.length);
  });
  child.on("error", err => {
    if (!complete) { complete = true; clearTimeout(timer); deferred.reject(err); }
  });
  child.on("close", code => {
    if (!complete) { complete = true; clearTimeout(timer); deferred.resolve({ stdout, stderr, code }); }
  });
  child.stdin.end(input);
  return await deferred.promise;
}

async function deliverLocal(
  approval: Approval,
  config: ProactiveConfig,
  store: ProactiveStore,
  data: Record<string, unknown>,
): Promise<ActionExecutionResult> {
  if (!exactKeys(data, ["target", "body"]) || typeof data.target !== "string" || typeof data.body !== "string" || !data.target || data.body.length > 2_000_000) {
    return failed("deliver_local requires exactly target and bounded body");
  }
  const root = resolve(config.stateDir, "deliveries");
  const destination = resolve(root, data.target);
  if (relative(root, destination).startsWith("..") || isAbsolute(relative(root, destination)) || destination === root) {
    return failed("Local delivery target escapes deliveries directory");
  }
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const segments = relative(root, dirname(destination)).split("/").filter(Boolean);
    let parent = root;
    for (const segment of segments) {
      parent = join(parent, segment);
      if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
        return failed("Local delivery parent may not be a symlink");
      }
      await mkdir(parent, { mode: 0o700 }).catch(err => {
        if (!isRecord(err) || err.code !== "EEXIST") throw err;
      });
    }
    const canonicalRoot = await realpath(root);
    const canonicalParent = await realpath(dirname(destination));
    if (canonicalParent !== canonicalRoot && !canonicalParent.startsWith(`${canonicalRoot}/`)) {
      return failed("Local delivery parent escapes deliveries directory");
    }
    if (existsSync(destination)) return failed("Local delivery will not overwrite an existing destination");
    const temporary = join(canonicalParent, `.${randomUUID()}.tmp`);
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(data.body, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(temporary, destination);
    await unlink(temporary);
    if (lstatSync(destination).isSymbolicLink()) return uncertain("Delivery target became a symlink; do not retry.");
    const delivered = await readFile(destination, "utf8");
    if (delivered !== data.body) return uncertain("Delivery content readback mismatch; do not retry.");
    const sha256 = createHash("sha256").update(delivered, "utf8").digest("hex");
    store.addEvent("local_delivery", "Local delivery verified by exact readback.", approval.id, { target: data.target, sha256 });
    return { status: "succeeded", result: { target: data.target, path: destination, sha256, bytes: Buffer.byteLength(delivered, "utf8") } };
  } catch (error) {
    return failed(error instanceof Error ? `Local delivery failed: ${error.message}` : "Local delivery failed");
  }
}

async function githubComment(
  approval: Approval,
  config: ProactiveConfig,
  store: ProactiveStore,
  data: Record<string, unknown>,
): Promise<ActionExecutionResult> {
  if (!existsSync(GH)) return failed(`GitHub CLI unavailable at ${GH}`);
  const outboundBody = stripPrivateLinesForOutbound(String(data.body ?? ""));
  if (!outboundBody.trim()) {
    return failed("GitHub comment blocked: empty after stripping [private]/[inference] lines");
  }
  const endpoint = `repos/${encodeURIComponent(String(data.owner))}/${encodeURIComponent(String(data.repo))}/issues/${data.issueNumber}/comments`;
  try {
    const policy = readGithubPolicy(config);
    const identity = await runCommand(GH, ["api", "user", "--jq", ".login"], "");
    if (identity.code !== 0 || identity.stdout.trim().toLowerCase() !== policy.account.toLowerCase()) {
      return failed(`Authenticated GitHub account must be ${policy.account}`);
    }
    const sent = await runCommand(GH, ["api", "--method", "POST", endpoint, "--input", "-"], JSON.stringify({ body: outboundBody }));
    if (sent.code !== 0) return uncertain(`GitHub comment dispatch outcome is unknown: ${sent.stderr.slice(0, 1500)}`);
    const receipt = JSON.parse(sent.stdout) as unknown;
    if (!isRecord(receipt) || typeof receipt.id !== "number" || typeof receipt.url !== "string") {
      return uncertain("GitHub accepted request but returned an unrecognizable receipt.");
    }
    const readback = await runCommand(
      GH,
      ["api", "--method", "GET", `repos/${encodeURIComponent(String(data.owner))}/${encodeURIComponent(String(data.repo))}/issues/comments/${receipt.id}`],
      "",
    );
    const comment = readback.code === 0 ? (JSON.parse(readback.stdout) as unknown) : null;
    if (!isRecord(comment) || comment.id !== receipt.id || comment.body !== outboundBody) {
      return uncertain("GitHub comment readback did not match exact approved body; do not retry.");
    }
    store.addEvent("github_comment", "GitHub comment verified by API readback.", approval.id, { id: receipt.id, url: receipt.url });
    return { status: "succeeded", result: { id: receipt.id, url: receipt.url } };
  } catch (error) {
    return uncertain(error instanceof Error ? `GitHub dispatch outcome is unknown: ${error.message}` : "GitHub dispatch outcome is unknown");
  }
}

async function larkMessage(
  approval: Approval,
  config: ProactiveConfig,
  store: ProactiveStore,
  data: Record<string, unknown>,
): Promise<ActionExecutionResult> {
  if (
    !exactKeys(data, ["receiveId", "receiveIdType", "content", "identity"])
    || typeof data.receiveId !== "string"
    || typeof data.receiveIdType !== "string"
    || typeof data.content !== "string"
    || !data.content.trim()
    || !["chat_id", "open_id"].includes(data.receiveIdType)
    || data.identity !== "bot"
  ) {
    return failed("lark_message requires exactly receiveId, receiveIdType (chat_id|open_id), content, and identity=bot");
  }
  const outboundContent = stripPrivateLinesForOutbound(data.content);
  if (!outboundContent.trim()) {
    return failed("Feishu message blocked: empty after stripping [private]/[inference] lines");
  }
  const key = approval.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 50);
  try {
    const sent = await sendFeishuBotMessage({
      stateDir: config.stateDir,
      receiveId: data.receiveId,
      receiveIdType: data.receiveIdType as "chat_id" | "open_id",
      content: outboundContent,
      uuid: key,
    });
    if (!sent.ok) {
      if (sent.uncertain) {
        return uncertain(`Feishu message dispatch outcome is uncertain: ${sent.error ?? "network timeout"}`);
      }
      return failed(sent.error ?? "Feishu bot message dispatch failed");
    }
    if (!sent.data?.message_id) {
      return uncertain("Feishu accepted message request but returned no message_id; outcome uncertain.");
    }
    const messageId = sent.data.message_id;
    recordOutboundMessage(store.database, {
      messageId,
      chatId: data.receiveId,
      workId: approval.taskId,
      cardKind: "action_message",
      identityMode: "bot",
    });
    store.addEvent("lark_message", "Feishu message dispatched via native SDK with receipt.", approval.id, { messageId });
    return { status: "succeeded", result: { messageId } };
  } catch (error) {
    return uncertain(error instanceof Error ? `Feishu message dispatch outcome is unknown: ${error.message}` : "Feishu message dispatch outcome is unknown");
  }
}

async function larkTask(
  approval: Approval,
  config: ProactiveConfig,
  store: ProactiveStore,
  data: Record<string, unknown>,
): Promise<ActionExecutionResult> {
  if (
    !exactKeys(data, ["summary", "description", "identity"])
    || typeof data.summary !== "string"
    || typeof data.description !== "string"
    || !data.summary.trim()
    || !["user", "bot"].includes(String(data.identity))
  ) {
    return failed("lark_task requires exactly summary, description, and identity (user|bot)");
  }
  const outboundSummary = stripPrivateLinesForOutbound(data.summary);
  const outboundDescription = stripPrivateLinesForOutbound(data.description);
  if (!outboundSummary.trim()) {
    return failed("Feishu task blocked: summary empty after stripping [private]/[inference] lines");
  }
  try {
    const sent = await createFeishuTask({
      stateDir: config.stateDir,
      summary: outboundSummary,
      description: outboundDescription,
      identity: data.identity as "bot" | "user",
    });
    if (!sent.ok) {
      if (sent.uncertain) {
        return uncertain(`Feishu task dispatch outcome is uncertain: ${sent.error ?? "network timeout"}`);
      }
      return failed(sent.error ?? "Feishu task creation failed");
    }
    const guid = sent.data?.task?.guid ?? sent.data?.guid;
    if (typeof guid !== "string" || !guid) {
      return uncertain("Feishu accepted task request but returned an unrecognizable receipt.");
    }
    store.addEvent("lark_task", "Feishu task created via native Open API with receipt.", approval.id, { guid });
    return { status: "succeeded", result: { guid } };
  } catch (error) {
    return uncertain(error instanceof Error ? `Feishu task dispatch outcome is unknown: ${error.message}` : "Feishu task dispatch outcome is unknown");
  }
}

export async function executeProactiveAction(
  approval: Approval,
  config: ProactiveConfig,
  store: ProactiveStore,
): Promise<ActionExecutionResult> {
  if (approval.status !== "executing") return failed("Approval must be atomically claimed before execution");
  const persisted = store.getApproval(approval.id);
  if (
    !persisted
    || persisted.status !== "executing"
    || persisted.digest !== approval.digest
    || payloadDigest(persisted.action) !== persisted.digest
    || JSON.stringify(persisted.action) !== JSON.stringify(approval.action)
  ) {
    return failed("Claimed immutable approval envelope does not match store");
  }
  const target = getTarget(store.database, "proactive", approval.id);
  if (target?.scopeFingerprint) {
    const scopeDir =
      typeof target.scope.worktree === "string" && target.scope.worktree
        ? target.scope.worktree
        : typeof target.scope.repo === "string" && target.scope.repo.startsWith("/")
          ? target.scope.repo
          : undefined;
    if (scopeDir) {
      const targetPaths = Array.isArray(target.scope.target_paths)
        ? target.scope.target_paths.filter((p): p is string => typeof p === "string")
        : undefined;
      const liveFp = computeScopeFingerprint(scopeDir, targetPaths);
      if (!liveFp || liveFp !== target.scopeFingerprint) {
        return failed("Blocked: scope_fingerprint mismatch — repository HEAD or dirty state drifted since approval");
      }
    }
  }
  const data = isRecord(approval.action.payload) ? approval.action.payload : undefined;
  if (!data) return failed("Action payload must be an object");
  const refSourceId = typeof data.expectedSourceId === "string"
    ? data.expectedSourceId
    : typeof data.sourceId === "string"
      ? data.sourceId
      : undefined;
  if (refSourceId && isWeakSignalId(refSourceId)) {
    return failed("Blocked: weak-ID collector item cannot be used as an external reply target");
  }
  if (approval.action.kind === "github_comment" || approval.action.kind === "github_pull_request") {
    try {
      validateGithubAction(approval.action, config);
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }
  }
  if (approval.action.kind === "deliver_local") return await deliverLocal(approval, config, store, data);
  if (approval.action.kind === "github_comment") return await githubComment(approval, config, store, data);
  if (approval.action.kind === "github_pull_request") return await executeGithubPullRequest(approval, config, store);
  if (approval.action.kind === "lark_message") return await larkMessage(approval, config, store, data);
  if (approval.action.kind === "lark_task") return await larkTask(approval, config, store, data);
  if (approval.action.kind === "plugin_action") return await executePluginAction(approval, config, store, data);
  return failed("Unsupported action kind");
}

/**
 * Human-driven decision + execution entrypoint (delegates to the unified Outbox -> Decide Now -> Mailbox pipeline).
 */
export async function decideAndExecuteApproval(
  approvalId: string,
  decision: "approve" | "reject" | "deny",
  digest: string,
  config: ProactiveConfig,
  store: ProactiveStore,
  options?: { actor?: string },
): Promise<{ approval: Approval; execution?: ActionExecutionResult }> {
  return await submitAndReconcileOutboxDecision(approvalId, decision, digest, config, store, {
    actor: options?.actor,
    executeAction: executeProactiveAction,
  });
}

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { link, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { executeGithubPullRequest, readGithubPolicy, validateGithubAction, type ActionExecutionResult } from "./github-action";
import type { ProactiveStore } from "./store";
import { isRecord, type Approval, type ProactiveConfig, type Task } from "./types";

type CommandResult = { stdout: string; stderr: string; code: number | null };

const GH = "/opt/homebrew/bin/gh";
const LARK = "/Users/example/.local/bin/lark-cli";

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
    env: { PATH: "/Users/example/.local/bin:/opt/homebrew/bin:/usr/bin:/bin", HOME: process.env.HOME || "/", ...env },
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
  const endpoint = `repos/${encodeURIComponent(String(data.owner))}/${encodeURIComponent(String(data.repo))}/issues/${data.issueNumber}/comments`;
  try {
    const policy = readGithubPolicy(config);
    const identity = await runCommand(GH, ["api", "user", "--jq", ".login"], "");
    if (identity.code !== 0 || identity.stdout.trim().toLowerCase() !== policy.account.toLowerCase()) {
      return failed(`Authenticated GitHub account must be ${policy.account}`);
    }
    const sent = await runCommand(GH, ["api", "--method", "POST", endpoint, "--input", "-"], JSON.stringify({ body: data.body }));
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
    if (!isRecord(comment) || comment.id !== receipt.id || comment.body !== data.body) {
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
  if (!existsSync(LARK)) return failed(`Lark CLI unavailable at ${LARK}`);
  const botConfigDir = join(config.stateDir, "runtime", "lark-bot");
  if (!existsSync(join(botConfigDir, "config.json"))) {
    return failed("Isolated Lark bot configuration missing; no fallback to personal CLI credentials.");
  }
  const env = { LARKSUITE_CLI_CONFIG_DIR: botConfigDir };
  const key = approval.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 50);
  const recipient = data.receiveIdType === "chat_id" ? ["--chat-id", data.receiveId] : ["--user-id", data.receiveId];
  try {
    const sent = await runCommand(LARK, ["im", "+messages-send", ...recipient, "--text", data.content, "--idempotency-key", key, "--as", "bot", "--json"], "", env);
    if (sent.code !== 0) return uncertain(`Lark message dispatch outcome is unknown: ${sent.stderr.slice(0, 1500)}`);
    const receipt = JSON.parse(sent.stdout) as unknown;
    const messageData = isRecord(receipt) ? (isRecord(receipt.data) ? receipt.data : receipt) : undefined;
    if (!messageData || typeof messageData.message_id !== "string") {
      return uncertain("Lark accepted request but returned an unrecognizable receipt.");
    }
    store.addEvent("lark_message", "Lark message dispatched with receipt.", approval.id, { messageId: messageData.message_id });
    return { status: "succeeded", result: { messageId: messageData.message_id } };
  } catch (error) {
    return uncertain(error instanceof Error ? `Lark message dispatch outcome is unknown: ${error.message}` : "Lark message dispatch outcome is unknown");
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
  if (!existsSync(LARK)) return failed(`Lark CLI unavailable at ${LARK}`);
  const botConfigDir = join(config.stateDir, "runtime", "lark-bot");
  if (data.identity === "bot" && !existsSync(join(botConfigDir, "config.json"))) {
    return failed("Isolated Lark bot configuration missing; no fallback to personal CLI credentials.");
  }
  const env: Record<string, string> = data.identity === "bot" ? { LARKSUITE_CLI_CONFIG_DIR: botConfigDir } : {};
  const key = approval.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 50);
  try {
    const sent = await runCommand(LARK, ["task", "+create", "--summary", data.summary, "--description", data.description, "--idempotency-key", key, "--as", String(data.identity), "--json"], "", env);
    if (sent.code !== 0) return uncertain(`Lark task dispatch outcome is unknown: ${sent.stderr.slice(0, 1500)}`);
    const receipt = JSON.parse(sent.stdout) as unknown;
    const taskData = isRecord(receipt) && isRecord(receipt.data) ? (isRecord(receipt.data.task) ? receipt.data.task : receipt.data) : undefined;
    if (!taskData || typeof taskData.guid !== "string") {
      return uncertain("Lark accepted task request but returned an unrecognizable receipt.");
    }
    store.addEvent("lark_task", "Lark task created with receipt.", approval.id, { guid: taskData.guid });
    return { status: "succeeded", result: { guid: taskData.guid } };
  } catch (error) {
    return uncertain(error instanceof Error ? `Lark task dispatch outcome is unknown: ${error.message}` : "Lark task dispatch outcome is unknown");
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
    || JSON.stringify(persisted.action) !== JSON.stringify(approval.action)
  ) {
    return failed("Claimed immutable approval envelope does not match store");
  }
  const data = isRecord(approval.action.payload) ? approval.action.payload : undefined;
  if (!data) return failed("Action payload must be an object");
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
  return failed("Unsupported action kind");
}

/** Human-driven decision + execution entrypoint (used by both Feishu card callbacks and CLI). */
export async function decideAndExecuteApproval(
  approvalId: string,
  decision: "approve" | "reject",
  digest: string,
  config: ProactiveConfig,
  store: ProactiveStore,
): Promise<{ approval: Approval; execution?: ActionExecutionResult }> {
  const existing = store.getApproval(approvalId);
  if (!existing) throw new Error("Approval not found");
  if (decision === "approve" && (existing.action.kind === "github_comment" || existing.action.kind === "github_pull_request")) {
    validateGithubAction(existing.action, config);
  }
  const decided = store.decideApproval(approvalId, decision, digest);
  if (decision === "reject") {
    return { approval: decided };
  }
  const claimed = store.claimApproval(approvalId);
  if (!claimed) {
    return { approval: store.getApproval(approvalId) ?? decided };
  }
  const execution = await executeProactiveAction(claimed, config, store);
  const finished = store.finishApproval(approvalId, execution.status, execution.result);
  if (execution.status === "succeeded") {
    const task = store.getTask(finished.taskId);
    if (task && task.status === "waiting_approval") {
      const stillPending = store.listApprovals().some(a => a.taskId === task.id && ["pending", "approved", "executing"].includes(a.status));
      if (!stillPending) store.updateTask(task.id, { status: "done", error: undefined });
    }
  }
  return { approval: finished, execution };
}

/** Builds a Feishu Schema 2.0 interactive approval card for an exact-payload Outbox entry. */
export function buildOutboxApprovalCard(approval: Approval, task?: Task): Record<string, unknown> {
  const payloadPreview = JSON.stringify(approval.action.payload, null, 2).slice(0, 1200);
  return {
    schema: "2.0",
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: `Overload Outbox 审批 · ${approval.action.kind}` },
      template: "red",
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: [
            task ? `**关联任务**：${task.title}` : `**任务 ID**：\`${approval.taskId}\``,
            `**动作类型**：\`${approval.action.kind}\``,
            `**精确摘要 (SHA-256)**：\`${approval.digest.slice(0, 16)}…\``,
            "**完整载荷预览**：",
            "```json",
            payloadPreview,
            "```",
          ].join("\n"),
        },
        {
          tag: "column_set",
          flex_mode: "none",
          background_style: "default",
          columns: [
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: "✅ 批准并执行" },
                  type: "primary",
                  size: "small",
                  value: {
                    kind: "proactive_approval",
                    approvalId: approval.id,
                    decision: "approve",
                    digest: approval.digest,
                  },
                },
              ],
            },
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: "❌ 拒绝" },
                  type: "danger",
                  size: "small",
                  value: {
                    kind: "proactive_approval",
                    approvalId: approval.id,
                    decision: "reject",
                    digest: approval.digest,
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

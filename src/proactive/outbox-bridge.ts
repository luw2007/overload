import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { ensureAdapterSchema } from "../adapters/store";
import type { ChannelAddress } from "../adapters/types";
import { createWork, getAttention, getWork, redirectWork, reviseContract, upsertAttention, type AttentionItem, type Work } from "../control/store";
import {
  cancelTarget,
  consumeDecision,
  expireActiveTargets,
  getTarget,
  observeAndProjectReceiptEffect,
  receipt,
  reconcileExtensionGateClosures,
  getExternalMessageReceipt,
  markExternalMessageRecalled,
  recordExternalMessageReceipt,
  registerTarget,
  writeHumanAnswer,
  type ExternalMessageReceipt,
  type MarkExternalMessageRecalledInput,
  type MarkExternalMessageRecalledResult,
  type RecordExternalMessageReceiptInput,
} from "../decision-bot/mailbox";

export {
  getExternalMessageReceipt,
  markExternalMessageRecalled,
  recordExternalMessageReceipt,
  type ExternalMessageReceipt,
  type MarkExternalMessageRecalledInput,
  type MarkExternalMessageRecalledResult,
  type RecordExternalMessageReceiptInput,
};
import { executeProactiveAction } from "./actions";
import { validateGithubAction } from "./github-action";
import type { ActionExecutionResult } from "./github-action";
import { payloadDigest, type ProactiveStore } from "./store";
import { isRecord, type Action, type Approval, type ProactiveConfig, type Task } from "./types";

export const PROACTIVE_ATTENTION_PREFIX = "proactive:";
const DEFAULT_APPROVAL_TTL_MS = 7 * 86_400_000;

export function proactiveAttentionId(approvalId: string): string {
  return `${PROACTIVE_ATTENTION_PREFIX}${approvalId}`;
}

function summarizeActionImpact(action: Action): string {
  const p = action.payload;
  switch (action.kind) {
    case "deliver_local":
      return `写入本地受控交付文件 deliveries/${String(p.target ?? "")}（${String(p.body ?? "").length} 字符）`;
    case "lark_message":
      return `以 bot 身份发送飞书消息至 ${String(p.receiveIdType ?? "")}:${String(p.receiveId ?? "")}`;
    case "lark_task":
      return `以 ${String(p.identity ?? "bot")} 身份创建飞书任务「${String(p.summary ?? "").slice(0, 60)}」`;
    case "github_comment":
      return `在 GitHub ${String(p.owner ?? "")}/${String(p.repo ?? "")}#${String(p.issueNumber ?? "")} 发表评论`;
    case "github_pull_request": {
      const files = Array.isArray(p.files) ? p.files.length : 0;
      return `在 GitHub ${String(p.owner ?? "")}/${String(p.repo ?? "")} 创建草稿 PR (${String(p.head ?? "")} -> ${String(p.base ?? "")}, ${files} 个文件)`;
    }
    case "plugin_action": {
      const src = typeof p.expectedSourceId === "string" && p.expectedSourceId ? ` (${p.expectedSourceId})` : "";
      return `执行插件受控写动作 ${String(p.pluginId ?? "?")}:${String(p.actionName ?? "?")}${src}`;
    }
  }
}

function resolveDefaultOwner(db: Database, explicitActor?: string): string {
  if (explicitActor?.trim()) return explicitActor.trim();
  if (process.env.OVERLOAD_ACTOR?.trim()) return process.env.OVERLOAD_ACTOR.trim();
  ensureAdapterSchema(db);
  const conv = db
    .query("SELECT owner_id FROM conversations ORDER BY created_at DESC LIMIT 1")
    .get() as { owner_id: string } | null;
  if (conv?.owner_id?.trim()) return conv.owner_id.trim();
  const authFile = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
  if (authFile && existsSync(authFile)) {
    try {
      const rows = JSON.parse(readFileSync(authFile, "utf8")) as Array<{ ownerId?: string; role?: string }>;
      const ownerRow = rows.find(r => (r.role === undefined || r.role === "owner") && typeof r.ownerId === "string" && r.ownerId.trim());
      if (ownerRow?.ownerId) return ownerRow.ownerId.trim();
    } catch {}
  }
  return "operator";
}

function ensureTaskOutboxWork(
  db: Database,
  stateDir: string,
  taskId: string,
  task: Task | undefined,
  owner: string,
  now: number,
): Work {
  const existing = getWork(db, taskId);
  const scopeCwd = task?.cwd ?? stateDir;
  const contract = {
    objective: task?.title ? `执行主动事项：${task.title}` : `执行主动任务 ${taskId.slice(0, 8)} 受控外部动作`,
    acceptance: [
      {
        id: "effect",
        kind: "artifact" as const,
        description: "核实受控 Outbox 外部动作的精确执行回执",
      },
    ],
    non_goals: ["未经人工授权自动触发外部写操作", "对摘要不匹配或超时未知的动作自动重放"],
    scope: {
      cwd: scopeCwd,
      human_only_effects: [
        "outbox:deliver_local",
        "outbox:lark_message",
        "outbox:lark_task",
        "outbox:github_comment",
        "outbox:github_pull_request",
        "outbox:plugin_action",
      ],
    },
    budget: {},
    stop_conditions: [
      {
        id: "owner_deny",
        kind: "judgment" as const,
        description: "责任人拒绝执行该外部动作",
      },
    ],
    decision_owner: owner,
  };

  if (existing) {
    if (existing.state === "active" && existing.contract && existing.contract.decision_owner === owner) {
      return existing;
    }
    let current = existing;
    const nextContract = current.contract ? { ...current.contract, decision_owner: owner } : contract;
    if (!current.contract || current.contract.decision_owner !== owner) {
      current = reviseContract(db, current.work_id, current.revision, nextContract, "ensure_proactive_owner", now);
    }
    if (current.state !== "active") {
      current = redirectWork(db, current.work_id, current.revision, {
        action: "activate",
        reason: "ensure_proactive_active",
        affected_work_ids: [current.work_id],
      }, now);
    }
    return current;
  }

  return createWork(
    db,
    {
      work_id: taskId,
      title: task?.title ?? `Proactive Task ${taskId.slice(0, 8)}`,
      source: "proactive",
      source_id: `proactive:task:${taskId}`,
      authority: task?.authority ?? "owner_instruction",
      origin: task?.origin ?? {
        source_kind: "proactive",
        source_ids: task?.sourceIds ?? [],
        verbatim_text: task ? `${task.title}\n${task.description}` : taskId,
        cwd: scopeCwd,
      },
      priority: task?.priority ?? 3,
      contract,
    },
    now,
  );
}

function discoverOwnerChannelAddresses(db: Database, owner: string): ChannelAddress[] {
  ensureAdapterSchema(db);
  const seen = new Set<string>();
  const addresses: ChannelAddress[] = [];
  const add = (addr: ChannelAddress) => {
    if (!addr.instanceId || !addr.tenantId || !addr.chatId) return;
    const key = `${addr.instanceId}\0${addr.tenantId}\0${addr.chatId}`;
    if (seen.has(key)) return;
    seen.add(key);
    addresses.push({ instanceId: addr.instanceId, tenantId: addr.tenantId, chatId: addr.chatId });
  };

  const rows = db
    .query("SELECT address FROM conversations WHERE owner_id=? ORDER BY created_at DESC")
    .all(owner) as Array<{ address: string }>;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.address) as Partial<ChannelAddress>;
      if (typeof parsed.instanceId === "string" && typeof parsed.tenantId === "string" && typeof parsed.chatId === "string") {
        add({ instanceId: parsed.instanceId, tenantId: parsed.tenantId, chatId: parsed.chatId });
      }
    } catch {}
  }

  const authFile = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
  if (authFile && existsSync(authFile)) {
    try {
      const entries = JSON.parse(readFileSync(authFile, "utf8")) as Array<{
        instanceId?: string;
        tenantId?: string;
        chatId?: string;
        ownerId?: string;
        role?: string;
      }>;
      for (const entry of entries) {
        if (
          entry.ownerId === owner
          && (entry.role === undefined || entry.role === "owner")
          && typeof entry.instanceId === "string"
          && typeof entry.tenantId === "string"
          && typeof entry.chatId === "string"
        ) {
          add({ instanceId: entry.instanceId, tenantId: entry.tenantId, chatId: entry.chatId });
        }
      }
    } catch {}
  }

  return addresses;
}

function bindOutboxChannelCards(db: Database, itemId: string, workId: string, owner: string, now: number): void {
  const addresses = discoverOwnerChannelAddresses(db, owner);
  for (const address of addresses) {
    const binding = JSON.stringify([address.instanceId, address.tenantId, address.chatId, `proactive-outbox:${workId}`]);
    let conv = db
      .query("SELECT id FROM conversations WHERE binding_key=?")
      .get(binding) as { id: string } | null;
    if (!conv) {
      const id = randomUUID();
      db.run(
        "INSERT INTO conversations(id,binding_key,address,owner_id,work_id,coordinator_work_id,created_at) VALUES(?,?,?,?,?,?,?)",
        [id, binding, JSON.stringify(address), owner, workId, null, now],
      );
      conv = { id };
    }
    db.run(
      "INSERT OR IGNORE INTO channel_card_bindings(item_id,conversation_id) VALUES(?,?)",
      [itemId, conv.id],
    );
  }
}

/**
 * Projects a Proactive Outbox `Approval` into Overload's authoritative Decide Now queue (`control_attention` +
 * `approval_targets` under `consumer_owner = 'proactive'`) and binds it to the owner's Feishu channel conversation(s)
 * inside a single immediate transaction.
 */
export function projectOutboxApproval(
  store: ProactiveStore,
  approval: Approval,
  task?: Task,
  options?: { actor?: string; expiresInMs?: number; now?: number },
): AttentionItem {
  const db = store.database;
  const now = options?.now ?? Date.now();
  return store.atomic(() => {
    const owner = resolveDefaultOwner(db, options?.actor);
    const work = ensureTaskOutboxWork(db, store.stateDir, approval.taskId, task, owner, now);
    const itemId = proactiveAttentionId(approval.id);
    const existing = getAttention(db, itemId);
    const expiresAt = existing?.expires_at ?? now + (options?.expiresInMs ?? DEFAULT_APPROVAL_TTL_MS);
    const toolCallId = `outbox:${approval.id}`;
    const effect = `outbox:${approval.action.kind}`;
    const actionLabel = approval.action.kind === "plugin_action"
      ? `plugin_action:${String(approval.action.payload.pluginId ?? "?")}/${String(approval.action.payload.actionName ?? "?")}`
      : approval.action.kind;
    const conclusion = `[Outbox · ${actionLabel}] ${task ? task.title : approval.id.slice(0, 8)}`;

    const target = registerTarget(db, {
      consumerOwner: "proactive",
      approvalId: approval.id,
      question: conclusion,
      options: ["approve", "deny"],
      effect,
      scope: {
        gate: "outbox",
        action_kind: approval.action.kind,
        digest: approval.digest,
        task_id: approval.taskId,
        cwd: store.stateDir,
      },
      evidence: {
        approval_id: approval.id,
        task_id: approval.taskId,
        task_title: task?.title ?? null,
        action_kind: approval.action.kind,
        digest: approval.digest,
        payload: approval.action.payload,
        toolCallId,
      },
      expiresAt,
      workId: work.work_id,
      contractRevision: work.revision,
      decisionMode: "human_only",
      toolCallId,
      attemptId: approval.id,
    });

    if (existing && existing.state !== "open") {
      bindOutboxChannelCards(db, itemId, work.work_id, owner, now);
      return existing;
    }

    const item = upsertAttention(
      db,
      {
        item_id: itemId,
        ...(existing ? { expected_revision: existing.revision } : {}),
        work_id: work.work_id,
        state: "open",
        effect_state: "not_started",
        urgency: "now",
        conclusion,
        trigger: `主动任务请求外部写操作 (${approval.action.kind}) · SHA-256 ${approval.digest.slice(0, 16)}…`,
        impact: summarizeActionImpact(approval.action),
        recommendation: "核实载荷摘要与目标范围后选择 approve 执行，或选择 deny 拒绝并终止重试",
        options: ["approve", "deny"],
        owner,
        expires_at: expiresAt,
        source_link: "/pulse",
        approval_id: approval.id,
        consumer_owner: "proactive",
        contract_revision: work.revision,
        decision_mode: "human_only",
        evidence: {
          target_version: target.targetVersion,
          gate_epoch: target.gateEpoch,
          approval_id: approval.id,
          task_id: approval.taskId,
          task_title: task?.title ?? null,
          action_kind: approval.action.kind,
          digest: approval.digest,
          payload: approval.action.payload,
          toolCallId,
        },
      },
      now,
    );

    bindOutboxChannelCards(db, itemId, work.work_id, owner, now);
    return item;
  });
}

export interface ReconcileOutboxItemResult {
  approval: Approval;
  execution?: ActionExecutionResult;
  decision: "approve" | "deny";
}

let activeOutboxPass: Promise<ReconcileOutboxItemResult[]> | null = null;

/**
 * Atomically cancels all open Outbox approval targets and retires their Decide / Feishu cards when a task is cancelled.
 */
export function cancelTaskOutboxApprovals(store: ProactiveStore, taskId: string, now = Date.now()): number {
  const db = store.database;
  return store.atomic(() => {
    let retired = 0;
    const pending = store.listApprovals().filter(a => a.taskId === taskId && a.status === "pending");
    for (const approval of pending) {
      const target = getTarget(db, "proactive", approval.id);
      if (target && target.state === "active") {
        cancelTarget(db, "proactive", approval.id, target.targetVersion);
      }
      store.decideApproval(approval.id, "reject", approval.digest);
      retired++;
    }
    if (retired > 0) {
      reconcileExtensionGateClosures(db, now);
    }
    return retired;
  });
}

/**
 * Consumes human answers recorded via Web (`/decide`) or Feishu interactive cards for `consumer_owner = 'proactive'`,
 * atomically claims & executes approved exact-digest Outbox actions, and projects outcomes back onto `control_attention`
 * (driving automatic in-place Feishu card updates via `AdapterService.projectCards()`).
 */
export async function reconcileProactiveOutbox(
  config: ProactiveConfig,
  store: ProactiveStore,
  options?: {
    executeAction?: (approval: Approval, config: ProactiveConfig, store: ProactiveStore) => Promise<ActionExecutionResult>;
    now?: number;
  },
): Promise<ReconcileOutboxItemResult[]> {
  if (activeOutboxPass) {
    return await activeOutboxPass;
  }
  const runPass = async (): Promise<ReconcileOutboxItemResult[]> => {
    const db = store.database;
    const passNow = options?.now ?? Date.now();
    expireActiveTargets(db, passNow);
    reconcileExtensionGateClosures(db, passNow);
    const execAction = options?.executeAction ?? executeProactiveAction;
    const results: ReconcileOutboxItemResult[] = [];

    const candidates = store.listApprovals().filter(a => a.status === "pending" || a.status === "approved" || a.status === "uncertain");
    for (const candidate of candidates) {
      const now = options?.now ?? Date.now();
      const task = store.getTask(candidate.taskId);
      let target = getTarget(db, "proactive", candidate.id);
      if (!target && candidate.status === "pending") {
        projectOutboxApproval(store, candidate, task, { actor: config.actor, now });
        target = getTarget(db, "proactive", candidate.id);
      }
      if (!target) continue;

      let consumed = receipt(db, "proactive", candidate.id);
      if (!consumed && candidate.status === "pending") {
        if (target.state === "closed") {
          const closedApproval = store.atomic(() => {
            const updated = store.decideApproval(candidate.id, "reject", candidate.digest);
            const freshTask = store.getTask(updated.taskId);
            if (freshTask && freshTask.status === "waiting_approval") {
              store.updateTask(freshTask.id, { status: "blocked", error: "Outbox 门禁已过期或取消；未执行任何外部动作。" });
            }
            if (freshTask?.parentId) store.refreshParent(freshTask.parentId);
            return updated;
          });
          results.push({ approval: closedApproval, decision: "deny" });
          continue;
        }
        consumed = consumeDecision(db, {
          consumerOwner: "proactive",
          approvalId: candidate.id,
          targetVersion: target.targetVersion,
          policyHash: "human",
          now,
          liveValid: () => store.getApproval(candidate.id)?.status === "pending",
          contractValid: t => {
            const w = t.workId ? getWork(db, t.workId) : null;
            return Boolean(w && w.state === "active" && w.revision === t.contractRevision);
          },
          policyValid: () => false,
        });
      }
      if (!consumed) continue;

      const toolCallId = target.toolCallId ?? `outbox:${candidate.id}`;
      if (consumed.answer === "deny") {
        const rejected = store.atomic(() => {
          const current = store.getApproval(candidate.id);
          const updated =
            current?.status === "pending"
              ? store.decideApproval(candidate.id, "reject", candidate.digest)
              : current!;
          const freshTask = store.getTask(updated.taskId);
          if (freshTask?.parentId) store.refreshParent(freshTask.parentId);
          observeAndProjectReceiptEffect(db, {
            receiptId: consumed!.receiptId,
            toolCallId,
            attemptId: candidate.id,
            state: "succeeded",
            evidence: {
              gate_outcome: "denied",
              tool_executed: false,
              reason: "denied_by_owner",
              actor: consumed!.actor,
              approval_id: candidate.id,
              digest: candidate.digest,
            },
            observedAt: now,
          });
          return updated;
        });
        results.push({ approval: rejected, decision: "deny" });
        continue;
      }

      if (consumed.answer !== "approve") continue;

      if (candidate.status === "uncertain") {
        const existingItem = getAttention(db, proactiveAttentionId(candidate.id));
        const needsProjection = Boolean(existingItem && existingItem.effect_state !== "unknown");
        const needsTaskBlock = Boolean(task && task.status === "waiting_approval");
        if (!needsProjection && !needsTaskBlock) continue;

        const errText =
          isRecord(candidate.result) && typeof candidate.result.error === "string"
            ? candidate.result.error
            : "Outbox action outcome is unknown after process interruption; do not retry.";
        store.atomic(() => {
          const freshTask = store.getTask(candidate.taskId);
          if (freshTask && freshTask.status === "waiting_approval") {
            store.updateTask(freshTask.id, { status: "blocked", error: errText });
            if (freshTask.parentId) store.refreshParent(freshTask.parentId);
          }
          if (needsProjection) {
            observeAndProjectReceiptEffect(db, {
              receiptId: consumed!.receiptId,
              toolCallId,
              attemptId: candidate.id,
              state: "unknown",
              evidence: {
                approval_id: candidate.id,
                action_kind: candidate.action.kind,
                digest: candidate.digest,
                result: candidate.result ?? null,
                reason: errText,
              },
              observedAt: now,
            });
          }
        });
        results.push({ approval: candidate, decision: "approve" });
        continue;
      }

      // Recompute canonical SHA-256 digest and cross-check against both DB row and approval target scope.
      const recomputedDigest = payloadDigest(candidate.action);
      const targetDigest = typeof target.scope.digest === "string" ? target.scope.digest : "";
      if (recomputedDigest !== candidate.digest || (targetDigest && targetDigest !== recomputedDigest)) {
        const errMsg = `Outbox payload digest mismatch: expected ${targetDigest || candidate.digest}, got ${recomputedDigest}`;
        const failedApproval = store.atomic(() => {
          db.query("UPDATE proactive_approvals SET status='failed',result=?,updated_at=? WHERE id=? AND status IN ('pending','approved')")
            .run(JSON.stringify({ error: errMsg }), new Date(now).toISOString(), candidate.id);
          const fin = store.getApproval(candidate.id) ?? candidate;
          const t = store.getTask(fin.taskId);
          if (t && t.status !== "cancelled") {
            store.updateTask(t.id, { status: "blocked", error: errMsg });
            if (t.parentId) store.refreshParent(t.parentId);
          }
          observeAndProjectReceiptEffect(db, {
            receiptId: consumed!.receiptId,
            toolCallId,
            attemptId: candidate.id,
            state: "failed",
            evidence: {
              approval_id: candidate.id,
              action_kind: candidate.action.kind,
              digest: candidate.digest,
              recomputed_digest: recomputedDigest,
              target_digest: targetDigest || null,
              reason: errMsg,
            },
            observedAt: now,
          });
          return fin;
        });
        results.push({ approval: failedApproval, execution: { status: "failed", result: { error: errMsg } }, decision: "approve" });
        continue;
      }

      // Pre-execution GitHub policy revalidation (before any external write occurs).
      if (candidate.action.kind === "github_comment" || candidate.action.kind === "github_pull_request") {
        try {
          validateGithubAction(candidate.action, config);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const failedApproval = store.atomic(() => {
            if (store.getApproval(candidate.id)?.status === "pending") {
              store.decideApproval(candidate.id, "approve", candidate.digest);
            }
            const claimed = store.claimApproval(candidate.id);
            const fin = claimed
              ? store.finishApproval(candidate.id, "failed", { error: errMsg })
              : store.getApproval(candidate.id)!;
            const t = store.getTask(fin.taskId);
            if (t && t.status !== "cancelled") {
              store.updateTask(t.id, { status: "blocked", error: errMsg });
              if (t.parentId) store.refreshParent(t.parentId);
            }
            observeAndProjectReceiptEffect(db, {
              receiptId: consumed!.receiptId,
              toolCallId,
              attemptId: candidate.id,
              state: "failed",
              evidence: {
                approval_id: candidate.id,
                action_kind: candidate.action.kind,
                digest: candidate.digest,
                reason: errMsg,
              },
              observedAt: now,
            });
            return fin;
          });
          results.push({ approval: failedApproval, execution: { status: "failed", result: { error: errMsg } }, decision: "approve" });
          continue;
        }
      }

      const claimed = store.atomic(() => {
        const latest = store.getApproval(candidate.id);
        if (!latest) return undefined;
        if (latest.status === "pending") {
          store.decideApproval(candidate.id, "approve", candidate.digest);
        }
        const c = store.claimApproval(candidate.id);
        if (!c) return undefined;
        const item = getAttention(db, proactiveAttentionId(candidate.id));
        if (item && item.state === "open" && item.effect_state === "not_started") {
          const { revision, created_at: _c, updated_at: _u, defer_until: _d, acknowledged_at: _a, ...values } = item;
          upsertAttention(
            db,
            {
              ...values,
              expected_revision: revision,
              state: "applying",
              effect_state: "applying",
            },
            now,
          );
        }
        return c;
      });

      if (!claimed) continue;

      const execution = await execAction(claimed, config, store);
      const observedAt = Math.max(now + 1, Date.now());
      const finished = store.atomic(() => {
        const fin = store.finishApproval(candidate.id, execution.status, execution.result);
        const currentTask = store.getTask(fin.taskId);
        if (currentTask && currentTask.status !== "cancelled") {
          if (execution.status === "succeeded" && currentTask.status === "waiting_approval") {
            const stillOpen = store
              .listApprovals()
              .some(a => a.taskId === currentTask.id && ["pending", "approved", "executing"].includes(a.status));
            if (!stillOpen) {
              store.updateTask(currentTask.id, { status: "done", error: undefined });
            }
          } else if (execution.status === "failed" || execution.status === "uncertain") {
            const errText =
              isRecord(execution.result) && typeof execution.result.error === "string"
                ? execution.result.error
                : `Outbox action ${execution.status}`;
            store.updateTask(currentTask.id, { status: "blocked", error: errText });
          }
          if (currentTask.parentId) store.refreshParent(currentTask.parentId);
        }
        const mappedState = execution.status === "uncertain" ? "unknown" : execution.status;
        const reason =
          isRecord(execution.result) && typeof execution.result.error === "string"
            ? execution.result.error
            : undefined;
        observeAndProjectReceiptEffect(db, {
          receiptId: consumed!.receiptId,
          toolCallId,
          attemptId: candidate.id,
          state: mappedState,
          evidence: {
            approval_id: candidate.id,
            action_kind: candidate.action.kind,
            digest: candidate.digest,
            result: execution.result ?? null,
            ...(reason ? { reason } : {}),
          },
          observedAt,
        });
        if (execution.status === "succeeded" && isRecord(execution.result)) {
          const extId =
            typeof execution.result.externalMessageId === "string" && execution.result.externalMessageId.trim()
              ? execution.result.externalMessageId.trim()
              : typeof execution.result.messageId === "string" && execution.result.messageId.trim()
                ? execution.result.messageId.trim()
                : "";
          if (extId) {
            recordExternalMessageReceipt(db, {
              receiptId: consumed!.receiptId,
              consumerOwner: "proactive",
              approvalId: candidate.id,
              externalMessageId: extId,
              nowIso: new Date(observedAt).toISOString(),
            });
          }
        }
        return fin;
      });
      results.push({ approval: finished, execution, decision: "approve" });
    }
    return results;
  };

  activeOutboxPass = runPass();
  try {
    return await activeOutboxPass;
  } finally {
    activeOutboxPass = null;
  }
}

/**
 * Unified human decision + execution entrypoint for CLI and REST `/api/proactive/approvals/:id`.
 * Routes through the exact same `approval_targets` + `control_attention` + `reconcileProactiveOutbox` pipeline
 * as Web `/decide` and Feishu cards so state never diverges across surfaces.
 */
export async function submitAndReconcileOutboxDecision(
  approvalId: string,
  decision: "approve" | "reject" | "deny",
  digest: string,
  config: ProactiveConfig,
  store: ProactiveStore,
  options?: {
    actor?: string;
    expectedGateEpoch?: number;
    executeAction?: (approval: Approval, config: ProactiveConfig, store: ProactiveStore) => Promise<ActionExecutionResult>;
  },
): Promise<{ approval: Approval; execution?: ActionExecutionResult }> {
  const existing = store.getApproval(approvalId);
  if (!existing) throw new Error("Approval not found");
  if (existing.status !== "pending") {
    throw new Error("approval missing, already decided, or digest mismatch");
  }
  if (existing.digest !== digest) {
    throw new Error("approval missing, already decided, or digest mismatch");
  }
  if (decision === "approve" && (existing.action.kind === "github_comment" || existing.action.kind === "github_pull_request")) {
    validateGithubAction(existing.action, config);
  }
  const actor = options?.actor?.trim() || config.actor || "operator";
  const task = store.getTask(existing.taskId);
  projectOutboxApproval(store, existing, task, { actor });
  const target = getTarget(store.database, "proactive", approvalId);
  if (!target) throw new Error("Outbox approval target missing");

  const normalizedAnswer = decision === "approve" ? "approve" : "deny";
  const written = writeHumanAnswer(
    store.database,
    "proactive",
    approvalId,
    normalizedAnswer,
    actor,
    Date.now(),
    target.targetVersion,
    options?.expectedGateEpoch !== undefined ? { expectedGateEpoch: options.expectedGateEpoch } : undefined,
  );
  if (!written.ok) {
    throw new Error(`Outbox decision rejected: ${written.reason}`);
  }
  const reconciled = await reconcileProactiveOutbox(config, store, { executeAction: options?.executeAction });
  const matched = reconciled.find(r => r.approval.id === approvalId);
  return {
    approval: matched?.approval ?? store.getApproval(approvalId)!,
    execution: matched?.execution,
  };
}

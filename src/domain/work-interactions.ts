import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { ensureAdapterSchema } from "../adapters/store";
import { ControlError, createWork as createControlWork, getWork as getControlWork } from "../control/store";
import { abandonHandoff, createHandoff, type Precondition } from "../manage/handoff";
import { launchHandoff, type LaunchExecutor } from "../manage/launch";
import { loadManageConfig } from "../manage/manage";
import { ensureMgmtSchema } from "../manage/schema";
import { localSourceFs, sshSourceFs, type SourceFs } from "../manage/source";
import { addInputs, bindExecution } from "../manage/store";
import { ProactiveStore } from "../proactive/store";
import { tableExists } from "../shared/sqlite-helpers";
import type { UnifiedWorkDetail, WorkHandoffSnapshot } from "./types";

export interface WorkInteractionContext {
  readonly db: Database;
  readonly stateDir: string;
  readonly ledgerPath?: string;
  readonly nowIso: () => string;
  readonly getWorkDetail: (id: string) => UnifiedWorkDetail | null;
}

export interface SendWorkTurnInput {
  readonly text: string;
  readonly conversationId?: string;
  readonly createNewConversation?: boolean;
  readonly actor?: string;
  readonly cwd?: string;
  readonly provider?: string;
  readonly model?: string;
}

export type SendWorkTurnResult =
  | {
      readonly ok: true;
      readonly workId: string;
      readonly conversationId: string;
      readonly turnId: string;
      readonly sequence: number;
      readonly state: "queued";
      readonly queuedBehindActive: boolean;
      readonly createdConversation: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly status: number;
      readonly blockedSessionId?: string;
      readonly blockedConversationId?: string;
    };

export interface PrepareHandoffInput {
  readonly targetHarness: string;
  readonly targetHost?: string;
  readonly prompt?: string;
  readonly cwd?: string;
  readonly isolate?: boolean;
  readonly overrideReason?: string;
  readonly actor?: string;
}

export type PrepareHandoffResult =
  | {
      readonly ok: true;
      readonly workId: string;
      readonly handoffId: string;
      readonly taskId: string;
      readonly targetHarness: string;
      readonly targetHost: string;
      readonly state: "ready_to_launch";
      readonly cwd: string;
      readonly isolate: boolean;
      readonly risk: string | null;
      readonly gaps: readonly Record<string, unknown>[];
      readonly precondition: Precondition;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly status: number;
      readonly allowed?: readonly string[];
      readonly evidence?: Record<string, unknown>;
      readonly requiresIsolate?: boolean;
    };

export type LaunchHandoffResult =
  | {
      readonly ok: true;
      readonly workId: string;
      readonly handoffId: string;
      readonly state: string;
      readonly attemptNo: number;
      readonly pid?: number;
      readonly receipt?: string;
      readonly outcome?: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly status: number;
    };

function isoTime(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return new Date(value).toISOString();
  if (typeof value === "string" && value.trim()) return value.trim();
  return new Date(0).toISOString();
}

function parseJsonObj(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function openReadonlyLedger(ledgerPath?: string): Database | null {
  if (!ledgerPath || !existsSync(ledgerPath)) return null;
  try {
    return new Database(ledgerPath, { readonly: true });
  } catch {
    return null;
  }
}

function recordTimelineEvent(
  db: Database,
  workId: string,
  kind: string,
  message: string,
  data: Record<string, unknown>,
  nowIso: string,
): void {
  if (!tableExists(db, "proactive_events")) return;
  try {
    db.query("INSERT INTO proactive_events(id, kind, message, entity_id, data, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      `evt-${kind}-${Date.now()}-${randomUUID().slice(0, 6)}`,
      kind,
      message,
      workId,
      JSON.stringify(data),
      nowIso,
    );
  } catch {}
}

export function listWorkHandoffs(db: Database, workId: string): WorkHandoffSnapshot[] {
  if (!tableExists(db, "mgmt_handoffs")) return [];
  const rows = db
    .query<Record<string, unknown>, [string]>(
      `SELECT handoff_id, work_id, target_agent, state, packet, isolate, override_reason, override_actor, new_stable_id
       FROM mgmt_handoffs
       WHERE work_id = ?
       ORDER BY rowid DESC
       LIMIT 20`,
    )
    .all(workId);
  if (rows.length === 0) return [];

  const attemptsByHandoff = new Map<string, { count: number; latest?: WorkHandoffSnapshot["latestAttempt"] }>();
  if (tableExists(db, "mgmt_handoff_launch_attempts")) {
    const ids = rows.map((r) => String(r.handoff_id));
    const attemptRows = db
      .query<Record<string, unknown>, string[]>(
        `SELECT handoff_id, attempt_no, state, target_cwd, receipt, observed_pid, reconcile_result, requested_at, resolved_at
         FROM mgmt_handoff_launch_attempts
         WHERE handoff_id IN (${ids.map(() => "?").join(",")})
         ORDER BY attempt_no DESC`,
      )
      .all(...ids);
    for (const ar of attemptRows) {
      const hid = String(ar.handoff_id);
      const entry = attemptsByHandoff.get(hid) ?? { count: 0 };
      entry.count += 1;
      if (!entry.latest) {
        entry.latest = {
          attemptNo: Number(ar.attempt_no ?? 1),
          state: String(ar.state || "requested"),
          targetCwd: String(ar.target_cwd || ""),
          ...(ar.receipt ? { receipt: String(ar.receipt) } : {}),
          ...(typeof ar.observed_pid === "number" ? { observedPid: ar.observed_pid } : {}),
          ...(ar.reconcile_result ? { reconcileResult: String(ar.reconcile_result) } : {}),
          requestedAt: isoTime(ar.requested_at),
          ...(ar.resolved_at ? { resolvedAt: isoTime(ar.resolved_at) } : {}),
        };
      }
      attemptsByHandoff.set(hid, entry);
    }
  }

  return rows.map((r) => {
    const hid = String(r.handoff_id);
    const packet = parseJsonObj(r.packet);
    const workspace = (packet.workspace && typeof packet.workspace === "object" ? packet.workspace : {}) as Record<string, unknown>;
    const gaps = Array.isArray(packet.gaps) ? (packet.gaps as Record<string, unknown>[]) : [];
    const attempts = attemptsByHandoff.get(hid);
    return {
      handoffId: hid,
      workId: String(r.work_id),
      targetAgent: String(r.target_agent),
      targetHost: String(packet.target_host || workspace.host || "local"),
      state: String(r.state || "ready_to_launch"),
      isolate: Number(r.isolate ?? 0) === 1,
      ...(typeof workspace.cwd === "string" && workspace.cwd ? { cwd: workspace.cwd } : {}),
      ...(typeof packet.goal === "string" && packet.goal ? { goal: packet.goal } : {}),
      risk: typeof packet.risk === "string" ? packet.risk : null,
      gaps,
      ...(r.override_reason ? { overrideReason: String(r.override_reason) } : {}),
      ...(r.override_actor ? { overrideActor: String(r.override_actor) } : {}),
      ...(r.new_stable_id ? { newStableId: String(r.new_stable_id) } : {}),
      attemptCount: attempts?.count ?? 0,
      ...(attempts?.latest ? { latestAttempt: attempts.latest } : {}),
    };
  });
}

export function sendWorkConversationTurn(
  ctx: WorkInteractionContext,
  workId: string,
  input: SendWorkTurnInput,
): SendWorkTurnResult {
  const detail = ctx.getWorkDetail(workId);
  if (!detail) return { ok: false, error: "work_not_found", status: 404 };
  if (detail.work.archived || !detail.work.allowAgentWrites) {
    return { ok: false, error: "work_write_locked", status: 403 };
  }
  const text = String(input.text || "").trim();
  if (!text) return { ok: false, error: "empty_message", status: 400 };
  if (text.length > 20_000) return { ok: false, error: "message_too_long", status: 400 };

  ensureAdapterSchema(ctx.db);

  const requestedConvId = input.conversationId?.trim() || "";
  let targetConv = requestedConvId
    ? detail.conversations.find((c) => c.conversationId === requestedConvId) ?? null
    : null;
  if (requestedConvId && !targetConv) {
    return { ok: false, error: "conversation_not_found", status: 404 };
  }

  if (!targetConv && !input.createNewConversation) {
    targetConv = detail.conversations.find((c) => c.channel === "web") ?? detail.conversations[0] ?? null;
  }

  // AGENTS.md Principle 6: never silently restart or enqueue behind a live blocked session/turn.
  if (targetConv) {
    const blockedTurn = targetConv.turns.find((t) => t.state === "blocked");
    if (blockedTurn) {
      const blockedSess = detail.sessions.find((s) => s.state === "blocked");
      return {
        ok: false,
        error: "session_blocked",
        status: 409,
        blockedConversationId: targetConv.conversationId,
        ...(blockedSess ? { blockedSessionId: blockedSess.stableId } : {}),
      };
    }
  } else {
    const blockedSess = detail.sessions.find((s) => s.state === "blocked");
    if (blockedSess) {
      return {
        ok: false,
        error: "session_blocked",
        status: 409,
        blockedSessionId: blockedSess.stableId,
      };
    }
  }

  const nowMs = Date.now();
  const actor = input.actor?.trim() || detail.contract?.decision_owner || "owner";
  const effectiveCwd =
    input.cwd?.trim() ||
    targetConv?.cwd ||
    detail.sessions[0]?.cwd ||
    detail.tasks[0]?.cwd ||
    detail.contract?.scope?.cwd ||
    process.cwd();

  const txResult = ctx.db
    .transaction(() => {
      let conversationId = targetConv?.conversationId ?? "";
      let createdConversation = false;
      if (!conversationId) {
        const threadSuffix = input.createNewConversation ? randomUUID().slice(0, 8) : null;
        const address = {
          instanceId: "web",
          tenantId: "local",
          chatId: workId,
          ...(threadSuffix ? { threadId: `web-${threadSuffix}` } : {}),
        };
        const bindingKey = JSON.stringify([address.instanceId, address.tenantId, address.chatId, threadSuffix]);
        const existingByKey = ctx.db
          .query<{ id: string }, [string]>("SELECT id FROM conversations WHERE binding_key = ?")
          .get(bindingKey);
        if (existingByKey) {
          conversationId = existingByKey.id;
        } else {
          conversationId = randomUUID();
          createdConversation = true;
          ctx.db.run(
            `INSERT INTO conversations(id, binding_key, address, owner_id, session_reference, work_id, coordinator_work_id, provider, model, cwd, created_at)
             VALUES(?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?)`,
            [
              conversationId,
              bindingKey,
              JSON.stringify(address),
              actor,
              workId,
              input.provider?.trim() || null,
              input.model?.trim() || null,
              effectiveCwd,
              nowMs,
            ],
          );
        }
      }

      const activeRow = ctx.db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM conversation_turns WHERE conversation_id = ? AND state IN ('queued','submitting','running','cancelling')",
        )
        .get(conversationId);
      const seqRow = ctx.db
        .query<{ n: number }, [string]>(
          "SELECT COALESCE(MAX(sequence), 0) + 1 AS n FROM conversation_turns WHERE conversation_id = ?",
        )
        .get(conversationId);
      const sequence = seqRow?.n ?? 1;
      const turnId = randomUUID();
      ctx.db.run(
        `INSERT INTO conversation_turns(id, conversation_id, sequence, text, state, output, reason, created_at, recovery_attempts, priority, source_message_id, reaction_state)
         VALUES(?, ?, ?, ?, 'queued', NULL, NULL, ?, 0, 0, NULL, 'done')`,
        [turnId, conversationId, sequence, text, nowMs],
      );
      return {
        conversationId,
        turnId,
        sequence,
        queuedBehindActive: (activeRow?.n ?? 0) > 0,
        createdConversation,
      };
    })
    .immediate();

  recordTimelineEvent(
    ctx.db,
    workId,
    "progress",
    `[Web 对话 Turn #${txResult.sequence}] ${text.slice(0, 200)}`,
    { workId, conversationId: txResult.conversationId, turnId: txResult.turnId, sequence: txResult.sequence },
    ctx.nowIso(),
  );

  return {
    ok: true,
    workId,
    conversationId: txResult.conversationId,
    turnId: txResult.turnId,
    sequence: txResult.sequence,
    state: "queued",
    queuedBehindActive: txResult.queuedBehindActive,
    createdConversation: txResult.createdConversation,
  };
}

export function prepareWorkHandoff(
  ctx: WorkInteractionContext,
  workId: string,
  input: PrepareHandoffInput,
): PrepareHandoffResult {
  const targetHarness = String(input.targetHarness || "").trim().toLowerCase();
  if (!["pi", "claude", "omp", "codex"].includes(targetHarness)) {
    return { ok: false, error: "unsupported_target_harness", status: 400 };
  }
  const detail = ctx.getWorkDetail(workId);
  if (!detail) return { ok: false, error: "work_not_found", status: 404 };
  if (detail.work.archived || !detail.work.allowAgentWrites) {
    return { ok: false, error: "work_write_locked", status: 403 };
  }

  ensureMgmtSchema(ctx.db);
  const nowMs = Date.now();
  const cfg = loadManageConfig(ctx.stateDir);
  const localHost = cfg.hosts.find((h) => h.kind === "local")?.host ?? "local";
  const targetHost = input.targetHost?.trim() || localHost;
  const note = input.prompt?.trim() || `跨 Harness 交接至 ${targetHarness} 继续推进 ${detail.work.title}`;
  const cwd =
    input.cwd?.trim() ||
    detail.sessions[0]?.cwd ||
    detail.tasks[0]?.cwd ||
    detail.conversations[0]?.cwd ||
    detail.contract?.scope?.cwd ||
    process.cwd();
  const decisionOwner = detail.contract?.decision_owner || input.actor?.trim() || "owner";

  // Ensure control_works + mgmt_work_profile + anchor mgmt_executions exist for this work.
  if (!getControlWork(ctx.db, workId)) {
    createControlWork(
      ctx.db,
      {
        work_id: workId,
        title: detail.work.title,
        source: detail.work.kind === "topic" ? "workstream" : "web",
        source_id: `workstream:${workId}`,
        candidate: false,
      },
      nowMs,
    );
  }
  ctx.db
    .query(
      `INSERT OR IGNORE INTO mgmt_work_profile(work_id, origin_mode, closeout_owner, track_state, decision_owner, discovered_title, updated_at)
       VALUES(?, 'contract_governed', 'mgmt', 'tracking', ?, ?, ?)`,
    )
    .run(workId, decisionOwner, detail.work.title, nowMs);

  let execution = ctx.db
    .query<{ execution_id: string }, [string]>(
      "SELECT execution_id FROM mgmt_executions WHERE work_id = ? ORDER BY started_at DESC LIMIT 1",
    )
    .get(workId);
  if (!execution) {
    const sess = detail.sessions[0];
    const stableId = sess?.stableId || `${targetHost}:workbench:${workId}`;
    const execState = sess && (sess.state === "alive" || sess.state === "blocked") ? "running" : "ended_ok";
    const eid = bindExecution(ctx.db, {
      workId,
      stableId,
      writerId: sess?.incarnations?.[0]?.writerId || `workbench-${workId}`,
      agent: sess?.harnessId || "pi",
      cwd,
      coverage: "ledger_full",
      state: execState,
      startedAt: nowMs,
      observedAt: nowMs,
      evidence: { source: "workbench_handoff", workId, cwd },
    });
    execution = { execution_id: eid };
  }

  addInputs(ctx.db, workId, execution.execution_id, [{ at: nowMs, text: note, lineNo: 1 }], "workbench:handoff", nowMs);

  const ledger = openReadonlyLedger(ctx.ledgerPath);
  try {
    const created = createHandoff(ctx.db, ledger, workId, {
      target_agent: targetHarness as "pi" | "omp" | "claude" | "codex",
      target_host: targetHost,
      isolate: input.isolate === true,
      override_reason: input.overrideReason?.trim() || undefined,
      override_actor: input.overrideReason?.trim() ? decisionOwner : undefined,
      now: nowMs,
      freshnessMs: cfg.freshness_ms,
    });

    const store = new ProactiveStore(ctx.stateDir, { db: ctx.db });
    const task = store.createTask({
      title: `[Handoff → ${targetHarness}] ${detail.work.title}`,
      description: note,
      category: "code",
      priority: 2,
      level: 2,
      parentId: workId,
      ...(cwd ? { cwd } : {}),
      origin: {
        source_kind: `handoff:${targetHarness}`,
        source_ids: [workId, created.handoff_id],
        verbatim_text: note,
        ...(cwd ? { cwd } : {}),
      },
      dedupeKey: `handoff:${created.handoff_id}`,
    });

    recordTimelineEvent(
      ctx.db,
      workId,
      "decision",
      `已准备跨 Harness 交接包 → ${targetHarness}（待确认启动）：${note}`,
      { workId, handoffId: created.handoff_id, taskId: task.id, targetHarness, targetHost, cwd, isolate: input.isolate === true },
      ctx.nowIso(),
    );

    return {
      ok: true,
      workId,
      handoffId: created.handoff_id,
      taskId: task.id,
      targetHarness,
      targetHost,
      state: "ready_to_launch",
      cwd,
      isolate: input.isolate === true,
      risk: typeof (created.packet as Record<string, unknown>).risk === "string" ? String((created.packet as Record<string, unknown>).risk) : null,
      gaps: created.gaps as Record<string, unknown>[],
      precondition: created.precondition,
    };
  } catch (err) {
    if (err instanceof ControlError) {
      const cause = ((err as unknown as { cause?: string }).cause || err.message) as string;
      const allowed = (err as unknown as { allowed?: string[] }).allowed;
      const evidence = (err as unknown as { evidence?: Record<string, unknown> }).evidence;
      const status = err.code === "conflict" || err.code === "blocked" ? 409 : err.code === "not_found" ? 404 : 400;
      const requiresIsolate =
        Array.isArray(allowed) && allowed.includes("isolate_with_confirmation") && input.isolate !== true;
      return {
        ok: false,
        error: cause,
        status,
        ...(allowed ? { allowed } : {}),
        ...(evidence ? { evidence } : {}),
        ...(requiresIsolate ? { requiresIsolate: true } : {}),
      };
    }
    return { ok: false, error: err instanceof Error ? err.message : "handoff_prepare_failed", status: 500 };
  } finally {
    ledger?.close();
  }
}

export async function launchWorkHandoff(
  ctx: WorkInteractionContext,
  workId: string,
  handoffId: string,
  opts: { readonly confirmed: boolean; readonly executor?: LaunchExecutor; readonly source?: SourceFs; readonly timeoutMs?: number },
): Promise<LaunchHandoffResult> {
  if (opts.confirmed !== true) {
    return { ok: false, error: "launch_confirmation_required", status: 400 };
  }
  if (!tableExists(ctx.db, "mgmt_handoffs")) {
    return { ok: false, error: "handoff_not_found", status: 404 };
  }
  const row = ctx.db
    .query<{ handoff_id: string; work_id: string; target_agent: string; packet: string; state: string }, [string]>(
      "SELECT handoff_id, work_id, target_agent, packet, state FROM mgmt_handoffs WHERE handoff_id = ?",
    )
    .get(handoffId);
  if (!row || row.work_id !== workId) {
    return { ok: false, error: "handoff_not_found", status: 404 };
  }

  const packet = parseJsonObj(row.packet);
  const targetHost = String(packet.target_host || "local");
  let source = opts.source;
  if (!source && !opts.executor) {
    const cfg = loadManageConfig(ctx.stateDir);
    const configured = cfg.hosts.find((h) => h.host === targetHost);
    if (configured) {
      source = configured.kind === "ssh" ? sshSourceFs(configured) : localSourceFs(configured);
    } else {
      source = localSourceFs(targetHost);
    }
  }

  try {
    const launched = (await launchHandoff(ctx.db, handoffId, {
      confirmed: true,
      ...(source ? { source } : {}),
      ...(opts.executor ? { executor: opts.executor } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    })) as { attempt_no: number; state: string; pid?: number; receipt?: string; outcome?: string };

    const msg =
      launched.state === "launching"
        ? `已确认启动交接 → ${row.target_agent}（${launched.receipt || `attempt #${launched.attempt_no}`}）`
        : launched.state === "launch_unknown"
          ? `交接启动结果未知（${row.target_agent}），已按规则暂停重试，请核实进程或放弃`
          : `交接启动未生效（${launched.outcome || "failed_no_effect"}），保持待确认状态`;
    recordTimelineEvent(
      ctx.db,
      workId,
      "decision",
      msg,
      { workId, handoffId, targetAgent: row.target_agent, ...launched },
      ctx.nowIso(),
    );

    return {
      ok: true,
      workId,
      handoffId,
      state: launched.state,
      attemptNo: launched.attempt_no,
      ...(typeof launched.pid === "number" ? { pid: launched.pid } : {}),
      ...(launched.receipt ? { receipt: launched.receipt } : {}),
      ...(launched.outcome ? { outcome: launched.outcome } : {}),
    };
  } catch (err) {
    if (err instanceof ControlError) {
      const status = err.code === "conflict" ? 409 : err.code === "not_found" ? 404 : 400;
      return { ok: false, error: err.message, status };
    }
    return { ok: false, error: err instanceof Error ? err.message : "handoff_launch_failed", status: 500 };
  }
}

export function abandonWorkHandoff(
  ctx: WorkInteractionContext,
  workId: string,
  handoffId: string,
  reason = "Abandoned from unified workbench",
): { ok: true; workId: string; handoffId: string; state: "abandoned" } | { ok: false; error: string; status: number } {
  if (!tableExists(ctx.db, "mgmt_handoffs")) {
    return { ok: false, error: "handoff_not_found", status: 404 };
  }
  const row = ctx.db
    .query<{ handoff_id: string; work_id: string; target_agent: string }, [string]>(
      "SELECT handoff_id, work_id, target_agent FROM mgmt_handoffs WHERE handoff_id = ?",
    )
    .get(handoffId);
  if (!row || row.work_id !== workId) {
    return { ok: false, error: "handoff_not_found", status: 404 };
  }
  const cleanReason = reason.trim() || "Abandoned from unified workbench";
  try {
    abandonHandoff(ctx.db, handoffId, cleanReason);
    recordTimelineEvent(
      ctx.db,
      workId,
      "decision",
      `已放弃交接 → ${row.target_agent}：${cleanReason}`,
      { workId, handoffId, reason: cleanReason },
      ctx.nowIso(),
    );
    return { ok: true, workId, handoffId, state: "abandoned" };
  } catch (err) {
    if (err instanceof ControlError) {
      const status = err.code === "not_found" ? 404 : 400;
      return { ok: false, error: err.message, status };
    }
    return { ok: false, error: err instanceof Error ? err.message : "handoff_abandon_failed", status: 500 };
  }
}

import type { Database, SQLQueryBindings } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { createWork as createControlWork, getWork as getControlWork, listWorks as listControlWorks, redirectWork } from "../control/work-store";
import type { Contract, Work as ControlWork } from "../control/types";
import { PersonalMemoryStore } from "../personal-agent/memory";
import { ensurePersonalAgentSchema } from "../personal-agent/schema";
import { archiveTopicWithWriteLock, PersonalTopicService, type TopicSummary } from "../personal-agent/topics";
import { ProactiveStore } from "../proactive/store";
import { tableExists } from "../shared/sqlite-helpers";
import {
  collectExecutionFabricSnapshot,
  createLocalAgentHarnessPort,
  createLocalWorkspacePort,
  createSqliteModelRoutingPort,
} from "./execution-ports";
import type {
  AgentHarnessPort,
  ConversationTurnSnapshot,
  ExecutionFabricSnapshot,
  LocalWorkspacePort,
  ModelRoutingPort,
  RuntimeSessionSnapshot,
  UnifiedWorkDetail,
  UnifiedWorkKind,
  UnifiedWorkSummary,
  WorkAttentionSummary,
  WorkConversationSnapshot,
  WorkNoteSnapshot,
  WorkTaskRunSnapshot,
  WorkTaskSnapshot,
  WorkTimelineEntry,
} from "./types";

export interface WorkRepositoryOptions {
  readonly db: Database;
  readonly stateDir?: string;
  readonly ledgerPath?: string;
  readonly harnessPort?: AgentHarnessPort;
  readonly modelRoutingPort?: ModelRoutingPort;
  readonly workspacePort?: LocalWorkspacePort;
  readonly nowIso?: () => string;
}

export interface CreateUnifiedWorkInput {
  readonly title: string;
  readonly prompt?: string;
  readonly kind?: "topic" | "work";
  readonly source?: string;
  readonly candidate?: boolean;
  readonly invocationId?: string;
}

export interface ContinueUnifiedWorkResult {
  readonly ok: boolean;
  readonly workId: string;
  readonly taskId?: string;
  readonly duplicate?: boolean;
  readonly error?: string;
  readonly status?: number;
}

function parseJsonSafe<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function isoTime(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 1_000_000_000_000) return new Date(n).toISOString();
    return value.trim();
  }
  return new Date(0).toISOString();
}

function slugifyId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  const suffix = createHash("sha256").update(`${title}:${randomUUID()}`).digest("hex").slice(0, 6);
  return `${slug || "work"}-${suffix}`;
}

function parseChannelAddress(raw: unknown): { channel: "feishu" | "web" | "unknown"; rootMessageId?: string; threadId?: string } {
  const addr = parseJsonSafe<{
    instanceId?: string;
    chatId?: string;
    rootMessageId?: string;
    threadId?: string;
  }>(raw);
  if (!addr) return { channel: "unknown" };
  const rootMessageId = typeof addr.rootMessageId === "string" && addr.rootMessageId.trim() ? addr.rootMessageId.trim() : undefined;
  const threadId = typeof addr.threadId === "string" && addr.threadId.trim() ? addr.threadId.trim() : undefined;
  const isFeishu =
    Boolean(rootMessageId?.startsWith("om_") || threadId?.startsWith("omt_")) ||
    String(addr.instanceId || "").toLowerCase().includes("feishu") ||
    String(addr.chatId || "").startsWith("oc_");
  const isWeb = String(addr.instanceId || "").toLowerCase().includes("web");
  return {
    channel: isFeishu ? "feishu" : isWeb ? "web" : "unknown",
    ...(rootMessageId ? { rootMessageId } : {}),
    ...(threadId ? { threadId } : {}),
  };
}

function extractSessionId(rawSessionRef: unknown): string | undefined {
  const parsed = parseJsonSafe<{ sessionId?: string }>(rawSessionRef);
  return typeof parsed?.sessionId === "string" && parsed.sessionId.trim() ? parsed.sessionId.trim() : undefined;
}

/**
 * Single authoritative DDD Repository unifying:
 *   - `personal_topics` + `personal_memory_docs` (WorkNote & INV-05 lock)
 *   - `control_works` (WorkContract & lifecycle state)
 *   - `proactive_tasks` + `proactive_runs` + `orchestrator.tasks` (WorkTask & RunAttempt)
 *   - `conversations` + `conversation_turns` (Interaction Context)
 *   - `ExecutionFabric` ports (`AgentHarness`, `ModelRouting`, `LocalWorkspace` & `Sessions`)
 */
export class UnifiedWorkRepository {
  readonly db: Database;
  readonly stateDir: string;
  readonly harnessPort: AgentHarnessPort;
  readonly modelRoutingPort: ModelRoutingPort;
  readonly workspacePort: LocalWorkspacePort;
  private readonly nowIso: () => string;

  constructor(options: WorkRepositoryOptions) {
    this.db = options.db;
    this.stateDir = options.stateDir ?? join(homedir(), ".overload");
    this.harnessPort = options.harnessPort ?? createLocalAgentHarnessPort({ runtimeRoot: join(this.stateDir, "runtime") });
    this.modelRoutingPort = options.modelRoutingPort ?? createSqliteModelRoutingPort(this.db);
    this.workspacePort = options.workspacePort ?? createLocalWorkspacePort(this.db, options.ledgerPath);
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  getExecutionFabric(): ExecutionFabricSnapshot {
    return collectExecutionFabricSnapshot(
      {
        harnessPort: this.harnessPort,
        modelRoutingPort: this.modelRoutingPort,
        workspacePort: this.workspacePort,
      },
      this.nowIso,
    );
  }

  private safeTopics(): TopicSummary[] {
    if (!tableExists(this.db, "personal_memory_docs")) return [];
    try {
      const store = new ProactiveStore(this.stateDir, { db: this.db });
      return new PersonalTopicService(store).listTopics();
    } catch {
      return [];
    }
  }

  private safeControlWorks(): ControlWork[] {
    if (!tableExists(this.db, "control_works")) return [];
    try {
      return listControlWorks(this.db);
    } catch {
      return [];
    }
  }

  private loadAllConversations(): WorkConversationSnapshot[] {
    if (!tableExists(this.db, "conversations")) return [];
    const convRows = this.db
      .query<Record<string, unknown>, []>(
        "SELECT id, binding_key, address, owner_id, session_reference, work_id, coordinator_work_id, provider, model, cwd, created_at FROM conversations ORDER BY created_at DESC LIMIT 120",
      )
      .all();
    const turnsByConv = new Map<string, ConversationTurnSnapshot[]>();
    if (convRows.length > 0 && tableExists(this.db, "conversation_turns")) {
      const ids = convRows.map((r) => String(r.id));
      const turnRows = this.db
        .query<Record<string, unknown>, string[]>(
          `SELECT id, conversation_id, sequence, text, state, output, reason, created_at, recovery_attempts, source_message_id
           FROM conversation_turns
           WHERE conversation_id IN (${ids.map(() => "?").join(",")})
           ORDER BY sequence ASC`,
        )
        .all(...ids);
      for (const tr of turnRows) {
        const cid = String(tr.conversation_id);
        const list = turnsByConv.get(cid) ?? [];
        list.push({
          turnId: String(tr.id),
          conversationId: cid,
          sequence: Number(tr.sequence ?? 0),
          text: String(tr.text ?? ""),
          ...(tr.output ? { output: String(tr.output) } : {}),
          state: String(tr.state || "queued"),
          ...(tr.reason ? { reason: String(tr.reason) } : {}),
          recoveryAttempts: Number(tr.recovery_attempts ?? 0),
          ...(tr.source_message_id ? { sourceMessageId: String(tr.source_message_id) } : {}),
          createdAt: isoTime(tr.created_at),
        });
        turnsByConv.set(cid, list);
      }
    }

    return convRows.map((row) => {
      const addr = parseChannelAddress(row.address);
      const sessionId = extractSessionId(row.session_reference);
      const cid = String(row.id);
      return {
        conversationId: cid,
        ...(row.work_id || row.coordinator_work_id
          ? { workId: String(row.work_id || row.coordinator_work_id) }
          : {}),
        bindingKey: String(row.binding_key || cid),
        channel: addr.channel,
        anchor: {
          ...(addr.rootMessageId ? { rootMessageId: addr.rootMessageId } : {}),
          ...(addr.threadId ? { threadId: addr.threadId } : {}),
        },
        ...(row.owner_id ? { ownerId: String(row.owner_id) } : {}),
        ...(row.provider ? { provider: String(row.provider) } : {}),
        ...(row.model ? { model: String(row.model) } : {}),
        ...(row.cwd ? { cwd: String(row.cwd) } : {}),
        ...(sessionId ? { sessionId } : {}),
        createdAt: isoTime(row.created_at),
        turns: turnsByConv.get(cid) ?? [],
      };
    });
  }

  private loadOpenAttentionByWork(): Map<string, WorkAttentionSummary[]> {
    const map = new Map<string, WorkAttentionSummary[]>();
    if (!tableExists(this.db, "control_attention")) return map;
    const rows = this.db
      .query<Record<string, unknown>, []>(
        "SELECT item_id, work_id, urgency, state, conclusion, trigger, impact, recommendation, updated_at, revision FROM control_attention WHERE state = 'open' ORDER BY updated_at DESC LIMIT 100",
      )
      .all();
    for (const r of rows) {
      const wid = String(r.work_id || "");
      if (!wid) continue;
      const list = map.get(wid) ?? [];
      list.push({
        itemId: String(r.item_id),
        urgency: String(r.urgency) === "now" ? "now" : "inbox",
        state: String(r.state),
        conclusion: String(r.conclusion || r.item_id),
        trigger: String(r.trigger || ""),
        ...(r.impact ? { impact: String(r.impact) } : {}),
        ...(r.recommendation ? { recommendation: String(r.recommendation) } : {}),
        ...(r.updated_at ? { updatedAt: isoTime(r.updated_at) } : {}),
        revision: Number(r.revision ?? 1),
      });
      map.set(wid, list);
    }
    return map;
  }

  private loadTasksForIds(workId: string, relatedTaskIds: readonly string[]): WorkTaskSnapshot[] {
    const tasks: WorkTaskSnapshot[] = [];
    const seenTaskIds = new Set<string>();
    const allProactiveIds = Array.from(new Set([workId, ...relatedTaskIds].filter(Boolean)));

    const runsByTask = new Map<string, WorkTaskRunSnapshot[]>();
    if (allProactiveIds.length > 0 && tableExists(this.db, "proactive_runs")) {
      const runRows = this.db
        .query<Record<string, unknown>, string[]>(
          `SELECT id, task_id, runtime, status, started_at, ended_at, attempt, error, usage, workspace, artifact
           FROM proactive_runs
           WHERE task_id IN (${allProactiveIds.map(() => "?").join(",")})
           ORDER BY COALESCE(attempt, 0) DESC, started_at DESC`,
        )
        .all(...allProactiveIds);
      for (const rr of runRows) {
        const tid = String(rr.task_id);
        const list = runsByTask.get(tid) ?? [];
        const rt = String(rr.runtime || "proactive");
        list.push({
          runId: String(rr.id),
          taskId: tid,
          attempt: Number(rr.attempt ?? 1),
          runtime: rt,
          harnessId: rt.includes("pi") ? "pi" : rt.includes("claude") ? "claude" : rt,
          status: String(rr.status || "unknown"),
          startedAt: isoTime(rr.started_at),
          ...(rr.ended_at ? { endedAt: isoTime(rr.ended_at) } : {}),
          ...(rr.error ? { error: String(rr.error) } : {}),
          ...(rr.workspace ? { workspace: String(rr.workspace) } : {}),
          ...(rr.artifact ? { artifact: String(rr.artifact) } : {}),
          usage: parseJsonSafe<Record<string, unknown>>(rr.usage),
        });
        runsByTask.set(tid, list);
      }
    }

    if (allProactiveIds.length > 0 && tableExists(this.db, "proactive_tasks")) {
      const pRows = this.db
        .query<Record<string, unknown>, string[]>(
          `SELECT id, title, description, status, parent_id, attempts, error, artifact, cwd, updated_at
           FROM proactive_tasks
           WHERE id IN (${allProactiveIds.map(() => "?").join(",")}) OR parent_id = ?
           ORDER BY updated_at DESC`,
        )
        .all(...allProactiveIds, workId);
      for (const pr of pRows) {
        const tid = String(pr.id);
        if (seenTaskIds.has(tid)) continue;
        seenTaskIds.add(tid);
        tasks.push({
          taskId: tid,
          workId,
          ...(pr.parent_id ? { parentTaskId: String(pr.parent_id) } : {}),
          title: String(pr.title || tid),
          ...(pr.description ? { description: String(pr.description) } : {}),
          mode: "proactive_step",
          status: String(pr.status || "ready"),
          attempts: Number(pr.attempts ?? 0),
          ...(pr.cwd ? { cwd: String(pr.cwd) } : {}),
          ...(pr.error ? { error: String(pr.error) } : {}),
          ...(pr.artifact ? { artifact: String(pr.artifact) } : {}),
          updatedAt: isoTime(pr.updated_at),
          runs: runsByTask.get(tid) ?? [],
        });
      }
    }

    if (tableExists(this.db, "tasks")) {
      const oRows = this.db
        .query<Record<string, unknown>, [string]>(
          "SELECT task_id, title, repo, branch, worktree, state, stable_id, pr_url, blocked_reason, terminal_reason, work_id, updated_at FROM tasks WHERE work_id = ? ORDER BY updated_at DESC",
        )
        .all(workId);
      for (const orow of oRows) {
        const tid = String(orow.task_id);
        if (seenTaskIds.has(tid)) continue;
        seenTaskIds.add(tid);
        tasks.push({
          taskId: tid,
          workId,
          title: String(orow.title || tid),
          mode: "managed_worktree",
          status: String(orow.state || "queued"),
          attempts: 1,
          ...(orow.repo ? { repo: String(orow.repo) } : {}),
          ...(orow.branch ? { branch: String(orow.branch) } : {}),
          ...(orow.worktree ? { worktree: String(orow.worktree), cwd: String(orow.worktree) } : {}),
          ...(orow.stable_id ? { stableId: String(orow.stable_id) } : {}),
          ...(orow.pr_url ? { prUrl: String(orow.pr_url) } : {}),
          ...(orow.blocked_reason || orow.terminal_reason
            ? { error: String(orow.blocked_reason || orow.terminal_reason) }
            : {}),
          updatedAt: isoTime(orow.updated_at),
          runs: [],
        });
      }
    }

    return tasks;
  }

  listWorks(filter?: { readonly kind?: "all" | UnifiedWorkKind | "live" }): UnifiedWorkSummary[] {
    const topics = this.safeTopics();
    const controlWorks = this.safeControlWorks();
    const allConversations = this.loadAllConversations();
    const openAttentionByWork = this.loadOpenAttentionByWork();
    const allSessions = this.workspacePort.listSessions({ limit: 60 });
    const sessionByStable = new Map(allSessions.map((s) => [s.stableId, s]));
    const sessionByCwd = new Map(allSessions.filter((s) => s.cwd).map((s) => [s.cwd!, s]));

    const controlById = new Map(controlWorks.map((w) => [w.work_id, w]));
    const ownedTaskIds = new Set<string>();
    const consumedControlIds = new Set<string>();
    const consumedConvIds = new Set<string>();
    const summaries: UnifiedWorkSummary[] = [];

    const matchConversations = (workId: string, taskIds: readonly string[], omId?: string) => {
      const idSet = new Set([workId, ...taskIds].filter(Boolean));
      const matched = allConversations.filter(
        (c) =>
          (c.workId && idSet.has(c.workId)) ||
          (omId && c.anchor.rootMessageId && c.anchor.rootMessageId === omId),
      );
      for (const c of matched) consumedConvIds.add(c.conversationId);
      return matched;
    };

    const resolveActiveSession = (
      tasks: readonly WorkTaskSnapshot[],
      convs: readonly WorkConversationSnapshot[],
    ): UnifiedWorkSummary["activeSession"] => {
      for (const c of convs) {
        if (c.sessionId && sessionByStable.has(c.sessionId)) {
          const s = sessionByStable.get(c.sessionId)!;
          return {
            stableId: s.stableId,
            harnessId: s.harnessId,
            ...(s.modelId ? { modelId: s.modelId } : {}),
            ...(s.cwd ? { cwd: s.cwd } : {}),
            state: s.state,
            ...(s.terminalApp ? { terminalApp: s.terminalApp } : {}),
          };
        }
      }
      for (const t of tasks) {
        const s = (t.stableId ? sessionByStable.get(t.stableId) : undefined) ?? (t.cwd ? sessionByCwd.get(t.cwd) : undefined);
        if (s) {
          return {
            stableId: s.stableId,
            harnessId: s.harnessId,
            ...(s.modelId ? { modelId: s.modelId } : {}),
            ...(s.cwd ? { cwd: s.cwd } : {}),
            state: s.state,
            ...(s.terminalApp ? { terminalApp: s.terminalApp } : {}),
          };
        }
      }
      return undefined;
    };

    // 1. Fused Topics (Topic + linked ControlWork + Tasks + Conversations)
    for (const topic of topics) {
      const taskIds = [topic.currentTaskId, ...topic.previousTaskIds].filter((id): id is string => Boolean(id));
      for (const tid of taskIds) ownedTaskIds.add(tid);

      const cw = controlById.get(topic.id) ?? (topic.currentTaskId ? controlById.get(topic.currentTaskId) : undefined);
      if (cw) consumedControlIds.add(cw.work_id);
      for (const tid of taskIds) {
        if (controlById.has(tid)) consumedControlIds.add(tid);
      }

      const tasks = this.loadTasksForIds(topic.id, taskIds);
      const convs = matchConversations(topic.id, taskIds, topic.feishuRootOmId);
      const turnCount = convs.reduce((acc, c) => acc + c.turns.length, 0);
      const openAttn =
        (openAttentionByWork.get(topic.id)?.length ?? 0) +
        (cw && cw.work_id !== topic.id ? openAttentionByWork.get(cw.work_id)?.length ?? 0 : 0);
      const activeSession = resolveActiveSession(tasks, convs);

      summaries.push({
        id: topic.id,
        workId: topic.id,
        topicId: topic.id,
        kind: "topic",
        title: topic.title || topic.id,
        summary: topic.summary || "",
        state: topic.archived || !topic.allowAgentWrites ? "archived" : cw?.state ?? "active",
        archived: topic.archived || !topic.allowAgentWrites,
        allowAgentWrites: topic.allowAgentWrites,
        ...(topic.feishuRootOmId ? { feishuRootOmId: topic.feishuRootOmId } : {}),
        ...(topic.feishuOmtId ? { feishuOmtId: topic.feishuOmtId } : {}),
        ...(cw ? { contractRevision: cw.revision } : {}),
        hasContract: Boolean(cw?.contract),
        taskCount: tasks.length,
        runningTaskCount: tasks.filter((t) => t.status === "running" || t.status === "starting").length,
        conversationCount: convs.length,
        turnCount,
        openAttentionCount: openAttn,
        ...(activeSession ? { activeSession } : {}),
        updatedAt: topic.updatedAt,
      });
    }

    // 2. Remaining Control Works (excluding proactive shadow rows already fused into a Topic)
    for (const cw of controlWorks) {
      if (consumedControlIds.has(cw.work_id)) continue;
      if (cw.source === "proactive" && ownedTaskIds.has(cw.work_id)) continue;

      const tasks = this.loadTasksForIds(cw.work_id, []);
      const convs = matchConversations(cw.work_id, []);
      const turnCount = convs.reduce((acc, c) => acc + c.turns.length, 0);
      const openAttn = openAttentionByWork.get(cw.work_id)?.length ?? 0;
      const activeSession = resolveActiveSession(tasks, convs);
      const firstAnchor = convs.find((c) => c.anchor.rootMessageId || c.anchor.threadId)?.anchor;
      const locked = cw.state === "completed" || cw.state === "stopped";

      summaries.push({
        id: cw.work_id,
        workId: cw.work_id,
        kind: "work",
        title: cw.title || cw.work_id,
        summary: cw.contract?.objective || (cw.contract as { goal?: string } | null)?.goal || `来源：${cw.source} · 状态：${cw.state}`,
        state: cw.state,
        archived: locked,
        allowAgentWrites: !locked,
        ...(firstAnchor?.rootMessageId ? { feishuRootOmId: firstAnchor.rootMessageId } : {}),
        ...(firstAnchor?.threadId ? { feishuOmtId: firstAnchor.threadId } : {}),
        contractRevision: cw.revision,
        hasContract: Boolean(cw.contract),
        taskCount: tasks.length,
        runningTaskCount: tasks.filter((t) => t.status === "running" || t.status === "starting").length,
        conversationCount: convs.length,
        turnCount,
        openAttentionCount: openAttn,
        ...(activeSession ? { activeSession } : {}),
        updatedAt: isoTime(cw.updated_at),
      });
    }

    // 3. Standalone Conversations not yet promoted to a Work/Topic
    for (const conv of allConversations) {
      if (consumedConvIds.has(conv.conversationId)) continue;
      const sess = conv.sessionId ? sessionByStable.get(conv.sessionId) : undefined;
      const latestTurn = conv.turns[conv.turns.length - 1];
      summaries.push({
        id: `conv:${conv.conversationId}`,
        workId: `conv:${conv.conversationId}`,
        kind: "conversation",
        title: latestTurn?.text ? latestTurn.text.slice(0, 60) : `会话 ${conv.conversationId.slice(0, 8)}`,
        summary: latestTurn?.output ? latestTurn.output.slice(0, 120) : `${conv.turns.length} 轮对话 · 未升级为正式事项`,
        state: "candidate",
        archived: false,
        allowAgentWrites: true,
        ...(conv.anchor.rootMessageId ? { feishuRootOmId: conv.anchor.rootMessageId } : {}),
        ...(conv.anchor.threadId ? { feishuOmtId: conv.anchor.threadId } : {}),
        hasContract: false,
        taskCount: 0,
        runningTaskCount: conv.turns.filter((t) => t.state === "running" || t.state === "submitting").length,
        conversationCount: 1,
        turnCount: conv.turns.length,
        openAttentionCount: 0,
        ...(sess
          ? {
              activeSession: {
                stableId: sess.stableId,
                harnessId: sess.harnessId,
                ...(sess.modelId ? { modelId: sess.modelId } : {}),
                ...(sess.cwd ? { cwd: sess.cwd } : {}),
                state: sess.state,
                ...(sess.terminalApp ? { terminalApp: sess.terminalApp } : {}),
              },
            }
          : {}),
        updatedAt: latestTurn?.createdAt || conv.createdAt,
      });
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const kindFilter = filter?.kind ?? "all";
    if (kindFilter === "live") {
      return summaries.filter(
        (w) =>
          w.runningTaskCount > 0 ||
          w.activeSession?.state === "alive" ||
          w.activeSession?.state === "blocked" ||
          w.kind === "conversation",
      );
    }
    if (kindFilter !== "all") {
      return summaries.filter((w) => w.kind === kindFilter);
    }
    return summaries;
  }

  getWorkDetail(id: string): UnifiedWorkDetail | null {
    const works = this.listWorks();
    const summary = works.find((w) => w.id === id || w.workId === id || w.topicId === id);
    if (!summary) return null;

    const isConvOnly = summary.kind === "conversation" && summary.id.startsWith("conv:");
    const rawConvId = isConvOnly ? summary.id.slice("conv:".length) : null;

    let note: WorkNoteSnapshot | null = null;
    let relatedTaskIds: string[] = [];
    if (summary.topicId && tableExists(this.db, "personal_memory_docs")) {
      try {
        const store = new ProactiveStore(this.stateDir, { db: this.db });
        const detail = new PersonalTopicService(store).getTopicDetail(summary.topicId);
        if (detail) {
          note = {
            docKey: `topics/${detail.document.id}`,
            revision: String(detail.document.revision),
            summary: detail.document.summary,
            text: detail.document.text,
            updatedAt: detail.document.updatedAt,
          };
          relatedTaskIds = [detail.topic.currentTaskId, ...detail.topic.previousTaskIds].filter(
            (x): x is string => Boolean(x),
          );
        }
      } catch {}
    }

    let contract: Contract | null = null;
    if (!isConvOnly && tableExists(this.db, "control_works")) {
      try {
        const cw =
          getControlWork(this.db, summary.workId) ??
          (relatedTaskIds[0] ? getControlWork(this.db, relatedTaskIds[0]) : null);
        contract = cw?.contract ?? null;
      } catch {}
    }

    const tasks = isConvOnly ? [] : this.loadTasksForIds(summary.workId, relatedTaskIds);
    const allConversations = this.loadAllConversations();
    const idSet = new Set([summary.workId, ...relatedTaskIds].filter(Boolean));
    const conversations = isConvOnly
      ? allConversations.filter((c) => c.conversationId === rawConvId)
      : allConversations.filter(
          (c) =>
            (c.workId && idSet.has(c.workId)) ||
            (summary.feishuRootOmId && c.anchor.rootMessageId === summary.feishuRootOmId),
        );

    const stableIds = Array.from(
      new Set([
        ...conversations.map((c) => c.sessionId).filter((x): x is string => Boolean(x)),
        ...tasks.map((t) => t.stableId).filter((x): x is string => Boolean(x)),
      ]),
    );
    const cwds = Array.from(
      new Set([
        ...conversations.map((c) => c.cwd).filter((x): x is string => Boolean(x)),
        ...tasks.map((t) => t.cwd).filter((x): x is string => Boolean(x)),
      ]),
    );
    const sessions: readonly RuntimeSessionSnapshot[] =
      stableIds.length > 0 || cwds.length > 0
        ? this.workspacePort.listSessions({ stableIds, cwds, limit: 20 })
        : [];

    const timeline: WorkTimelineEntry[] = [];
    const entityIds = Array.from(new Set([summary.workId, ...relatedTaskIds, ...tasks.map((t) => t.taskId)].filter(Boolean)));
    if (entityIds.length > 0 && tableExists(this.db, "proactive_events")) {
      const evRows = this.db
        .query<Record<string, unknown>, SQLQueryBindings[]>(
          `SELECT kind, message, entity_id, created_at FROM proactive_events
           WHERE entity_id IN (${entityIds.map(() => "?").join(",")})
           ORDER BY created_at DESC, id DESC LIMIT 40`,
        )
        .all(...entityIds);
      for (const ev of evRows) {
        timeline.push({
          kind: String(ev.kind || "progress"),
          body: String(ev.message || ""),
          ...(ev.created_at ? { at: String(ev.created_at) } : {}),
          ...(ev.entity_id ? { entityId: String(ev.entity_id) } : {}),
        });
      }
    }
    if (entityIds.length > 0 && tableExists(this.db, "control_attention")) {
      const attnRows = this.db
        .query<Record<string, unknown>, SQLQueryBindings[]>(
          `SELECT item_id, state, effect_state, urgency, conclusion, trigger, impact, evidence, updated_at, created_at
           FROM control_attention
           WHERE work_id IN (${entityIds.map(() => "?").join(",")})
           ORDER BY updated_at DESC LIMIT 30`,
        )
        .all(...entityIds);
      for (const ar of attnRows) {
        let selectedOption = "";
        let decisionActor = "";
        if (typeof ar.evidence === "string" && ar.evidence.trim()) {
          try {
            const ev = JSON.parse(ar.evidence) as Record<string, unknown>;
            if (typeof ev.selected_option === "string") selectedOption = ev.selected_option;
            if (typeof ev.decision_actor === "string") decisionActor = ev.decision_actor;
          } catch {}
        }
        const st = String(ar.state || "open");
        const statusTag =
          st === "open"
            ? "[待决]"
            : st === "resolved"
              ? selectedOption
                ? `[已决策: ${selectedOption}]`
                : "[已处理]"
              : `[${st}]`;
        const parts = [
          `${statusTag} ${String(ar.conclusion || ar.item_id)}`,
          ar.trigger ? `触发：${String(ar.trigger)}` : "",
          ar.impact ? `影响：${String(ar.impact)}` : "",
        ].filter(Boolean);
        timeline.push({
          kind: "decision",
          body: parts.join(" · "),
          at: isoTime(ar.updated_at ?? ar.created_at),
          ...(decisionActor ? { actor: decisionActor } : { actor: String(ar.urgency || "inbox").toUpperCase() }),
          entityId: String(ar.item_id),
        });
      }
    }
    for (const conv of conversations) {
      for (const turn of conv.turns) {
        timeline.push({
          kind: turn.output ? "return" : "progress",
          body: turn.output ? `${turn.text} → ${turn.output}` : turn.text,
          at: turn.createdAt,
          actor: `Turn #${turn.sequence}`,
          entityId: conv.conversationId,
        });
      }
    }
    timeline.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));

    const openAttentionMap = this.loadOpenAttentionByWork();
    const attentionItems: WorkAttentionSummary[] = [
      ...(openAttentionMap.get(summary.workId) ?? []),
      ...relatedTaskIds.flatMap((tid) => (tid !== summary.workId ? openAttentionMap.get(tid) ?? [] : [])),
    ];

    return {
      work: summary,
      contract,
      note,
      timeline: timeline.slice(0, 50),
      tasks,
      conversations,
      sessions,
      attentionItems,
    };
  }

  /**
   * Unified fused write: creates ONE canonical Work (fusing control_works + personal_topics + WorkNote)
   * atomically so there is zero split-brain between Topic and Work from birth.
   */
  createWork(input: CreateUnifiedWorkInput): { ok: true; workId: string; taskId?: string } | { ok: false; error: string } {
    const title = String(input.title || "").trim();
    if (!title || title.length > 80 || /[\r\n]/.test(title)) {
      return { ok: false, error: "invalid_title" };
    }
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    const invocationId = input.invocationId?.trim() || `work-create-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const nowIso = this.nowIso();
    const nowMs = Date.now();

    if (input.kind === "work") {
      const created = createControlWork(
        this.db,
        {
          title,
          source: input.source || "web",
          candidate: input.candidate ?? false,
        },
        nowMs,
      );
      return { ok: true, workId: created.work_id };
    }

    ensurePersonalAgentSchema(this.db);
    const store = new ProactiveStore(this.stateDir, { db: this.db });
    if (prompt) {
      const topicService = new PersonalTopicService(store);
      const started = topicService.startTopic({ title, task: prompt, invocationId });
      if (started.status === "refused") {
        return { ok: false, error: started.reason };
      }
      // Ensure fused control_works row shares the exact same canonical work_id.
      if (tableExists(this.db, "control_works") && !getControlWork(this.db, started.topicId)) {
        try {
          createControlWork(
            this.db,
            {
              work_id: started.topicId,
              title,
              source: input.source || "workstream",
              source_id: `workstream:${started.topicId}`,
              candidate: false,
            },
            nowMs,
          );
        } catch {}
      }
      return { ok: true, workId: started.topicId, taskId: started.taskId };
    }

    // Create note-backed Work without immediately spawning a background task.
    const workId = slugifyId(title);
    const memory = new PersonalMemoryStore(this.db);
    memory.create("topics", workId, { title }, nowIso);
    this.db
      .query(
        "INSERT OR IGNORE INTO personal_topics(topic_id,title,current_task_id,previous_task_ids,last_invocation_id,feishu_root_om_id,feishu_omt_id,allow_agent_writes,created_at,updated_at) VALUES(?,?,NULL,'[]',NULL,NULL,NULL,1,?,?)",
      )
      .run(workId, title, nowIso, nowIso);
    if (tableExists(this.db, "control_works") && !getControlWork(this.db, workId)) {
      try {
        createControlWork(
          this.db,
          {
            work_id: workId,
            title,
            source: input.source || "workstream",
            source_id: `workstream:${workId}`,
            candidate: input.candidate ?? false,
          },
          nowMs,
        );
      } catch {}
    }
    return { ok: true, workId };
  }

  continueWork(
    workId: string,
    input: { readonly prompt?: string; readonly invocationId?: string },
  ): ContinueUnifiedWorkResult {
    const detail = this.getWorkDetail(workId);
    if (!detail) return { ok: false, workId, error: "work_not_found", status: 404 };
    if (!detail.work.allowAgentWrites || detail.work.archived) {
      return { ok: false, workId, error: "work_write_locked", status: 403 };
    }

    const prompt = input.prompt?.trim() || `Continue ${detail.work.title}`;
    const invocationId = input.invocationId?.trim() || `web-continue-${workId}-${Date.now()}`;
    const store = new ProactiveStore(this.stateDir, { db: this.db });

    if (detail.work.topicId) {
      const service = new PersonalTopicService(store);
      const result = service.startTopic({ topicId: detail.work.topicId, task: prompt, invocationId });
      if (result.status === "refused") {
        return {
          ok: false,
          workId,
          error: result.reason,
          status: result.reason === "archived" ? 403 : 400,
        };
      }
      return { ok: true, workId, taskId: result.taskId, duplicate: result.duplicate };
    }

    // Control-work backed continuation: enqueue a linked proactive_task step under parentId = workId.
    const task = store.createTask({
      title: `[Work: ${detail.work.title}] ${prompt.slice(0, 80)}`,
      description: prompt,
      category: "general",
      priority: 2,
      level: 2,
      parentId: workId,
      dedupeKey: `work-continue:${invocationId}`,
    });
    if (tableExists(this.db, "proactive_events")) {
      try {
        this.db
          .query(
            "INSERT INTO proactive_events(id, kind, message, entity_id, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(
            `evt-work-${Date.now()}-${randomUUID().slice(0, 6)}`,
            "progress",
            prompt,
            workId,
            JSON.stringify({ workId, taskId: task.id }),
            this.nowIso(),
          );
      } catch {}
    }
    return { ok: true, workId, taskId: task.id };
  }

  /**
   * Enforces INV-05 (write-lock committed FIRST in SQLite) and converges control_works state.
   */
  archiveWork(workId: string): { ok: true; workId: string; allowAgentWrites: false } | { ok: false; error: string; status: number } {
    const detail = this.getWorkDetail(workId);
    if (!detail) return { ok: false, error: "work_not_found", status: 404 };

    if (detail.work.topicId) {
      archiveTopicWithWriteLock(this.db, {
        topicId: detail.work.topicId,
        archived: true,
        nowIso: this.nowIso(),
      });
    }
    if (tableExists(this.db, "control_works")) {
      const cw = getControlWork(this.db, workId);
      if (cw && cw.state !== "completed") {
        this.db
          .query("UPDATE control_works SET state='completed', updated_at=? WHERE work_id=?")
          .run(Date.now(), workId);
      }
    }
    return { ok: true, workId, allowAgentWrites: false };
  }

  stopWork(workId: string, reason = "Stopped from unified workbench"): { ok: true; workId: string; state: string } | { ok: false; error: string; status: number } {
    const detail = this.getWorkDetail(workId);
    if (!detail) return { ok: false, error: "work_not_found", status: 404 };

    if (tableExists(this.db, "control_works")) {
      const cw = getControlWork(this.db, workId);
      if (cw && cw.state !== "stopped") {
        redirectWork(this.db, workId, cw.revision, {
          action: "stop",
          reason: reason.trim() || "Stopped from unified workbench",
          affected_work_ids: [workId],
        });
      }
    }
    if (detail.work.topicId) {
      archiveTopicWithWriteLock(this.db, {
        topicId: detail.work.topicId,
        archived: true,
        nowIso: this.nowIso(),
      });
    }
    return { ok: true, workId, state: "stopped" };
  }
}

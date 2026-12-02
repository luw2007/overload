import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  defaultLocalTimeZone,
  OutcomeReturnPath,
  parseGoalsDocument,
  parseUpcomingDocument,
  PersonalMemoryStore,
  PersonalTopicService,
  runPersonalAgentTick,
  serializeGoalsDocument,
  serializeUpcomingDocument,
  validTimeZone,
  type Goal,
  type MemoryResource,
  type UpcomingItem,
  type UpcomingSchedule,
} from "../personal-agent";
import { ProactiveStore } from "../proactive/store";
import { loadProactiveConfig, saveProactiveConfig } from "../proactive/types";

export type PersonalToolResult = {
  ok: boolean;
  summary: string;
  undoToken?: string;
  undoTitle?: string;
};

type UndoSnapshot =
  | { kind: "memory_doc"; resource: MemoryResource; id: string; text: string; createdAt: number }
  | { kind: "topic_archive"; topicId: string; archived: boolean; createdAt: number }
  | { kind: "pulse_paused"; paused: boolean; createdAt: number };

const CORE_DOC_MAP: Record<string, { resource: MemoryResource; id: string; label: string }> = {
  profile: { resource: "profile", id: "owner", label: "Owner Profile (持久偏好)" },
  soul: { resource: "soul", id: "default", label: "SOUL (助手人格与风格)" },
  memory: { resource: "memory", id: "default", label: "MEMORY (长期事实记忆)" },
};

function slugId(prefix: string, title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return `${prefix}-${base || "item"}-${randomUUID().slice(0, 6)}`;
}

function saveUndoSnapshot(store: ProactiveStore, snapshot: UndoSnapshot): string {
  const token = randomUUID().slice(0, 16);
  store.setSetting(`undo:${token}`, snapshot);
  return token;
}

export function executeUndoToken(
  db: Database,
  token: string,
  proactiveStateDir?: string,
): { ok: boolean; summary: string } {
  const pConfig = loadProactiveConfig(proactiveStateDir);
  const store = new ProactiveStore(pConfig.stateDir, { db });
  const key = `undo:${token}`;
  const raw = store.getSetting(key) as UndoSnapshot | undefined;
  if (!raw || typeof raw !== "object") {
    return { ok: false, summary: "该操作已撤销或快照已过期。" };
  }
  store.setSetting(key, null);
  if (raw.kind === "memory_doc") {
    const memory = new PersonalMemoryStore(store.database);
    const current = memory.get(raw.resource, raw.id);
    if (!current) return { ok: false, summary: "目标文档不存在，无法撤销。" };
    const saved = memory.replace(raw.resource, raw.id, { text: raw.text }, current.revision, { actor: "owner" });
    return saved.status === "saved"
      ? { ok: true, summary: `已撤销变更，恢复 ${raw.resource}/${raw.id} 至上一版本（r${saved.revision}）。` }
      : { ok: false, summary: `撤销失败（${saved.status}）。` };
  }
  if (raw.kind === "topic_archive") {
    const topics = new PersonalTopicService(store);
    const detail = topics.getTopicDetail(raw.topicId);
    if (!detail) return { ok: false, summary: `未找到专题 ${raw.topicId}，无法撤销。` };
    const saved = topics.setArchived(raw.topicId, raw.archived, detail.topic.revision);
    return saved.status === "saved"
      ? { ok: true, summary: `已撤销归档变更，专题 ${raw.topicId} 恢复为${raw.archived ? "已归档" : "活跃"}。` }
      : { ok: false, summary: `撤销失败（${saved.status}）。` };
  }
  if (raw.kind === "pulse_paused") {
    saveProactiveConfig({ ...pConfig, paused: raw.paused });
    store.setSetting("paused", raw.paused);
    return { ok: true, summary: `已撤销 Pulse 开关变更，恢复为${raw.paused ? "已暂停" : "运行中"}。` };
  }
  return { ok: false, summary: "未知撤销快照类型。" };
}

function strParam(params: Record<string, unknown>, key: string): string | undefined {
  const v = params[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function runMemoryTool(params: Record<string, unknown>, store: ProactiveStore): PersonalToolResult {
  const memory = new PersonalMemoryStore(store.database);
  const core = memory.ensureCoreDocuments(store.getContext());
  const action = strParam(params, "action") ?? "list";
  const target = strParam(params, "target") ?? "memory";
  if (action === "list") {
    return {
      ok: true,
      summary: [
        "【个人记忆文档】",
        `- profile/owner (r${core.profile.revision}, ${core.profile.bytes}B)：${core.profile.text ? core.profile.text.slice(0, 120).replace(/\n/g, " ⏎ ") : "(空)"}`,
        `- soul/default (r${core.soul.revision}, ${core.soul.bytes}B)：${core.soul.text ? core.soul.text.slice(0, 120).replace(/\n/g, " ⏎ ") : "(空)"}`,
        `- memory/default (r${core.memory.revision}, ${core.memory.bytes}B)：${core.memory.text ? core.memory.text.slice(0, 120).replace(/\n/g, " ⏎ ") : "(空)"}`,
      ].join("\n"),
    };
  }
  const spec = CORE_DOC_MAP[target];
  if (!spec) return { ok: false, summary: `未知记忆文档：${target}` };
  const current = memory.get(spec.resource, spec.id)!;
  if (action === "read") {
    return { ok: true, summary: `【${spec.label} · r${current.revision}】\n${current.text || "(空)"}` };
  }
  if (action !== "set" && action !== "append") {
    return { ok: false, summary: `不支持的 memory action：${action}` };
  }
  const content = strParam(params, "content");
  if (!content) return { ok: false, summary: "缺少 content 参数。" };
  const nextText =
    action === "append"
      ? (current.text.trim() ? `${current.text.trim()}\n- ${content}` : `- ${content}`)
      : content;
  const saved = memory.replace(spec.resource, spec.id, { text: nextText }, current.revision, { actor: "owner" });
  if (saved.status !== "saved") {
    return { ok: false, summary: `保存失败：${saved.status}` };
  }
  const undoToken = saveUndoSnapshot(store, {
    kind: "memory_doc",
    resource: spec.resource,
    id: spec.id,
    text: current.text,
    createdAt: Date.now(),
  });
  return {
    ok: true,
    summary: `已更新 ${spec.label}（r${current.revision} -> r${saved.revision}）。`,
    undoToken,
    undoTitle: "已更新个人记忆",
  };
}

function runTopicTool(params: Record<string, unknown>, store: ProactiveStore, invocationSeed: string): PersonalToolResult {
  const topics = new PersonalTopicService(store);
  const action = strParam(params, "action") ?? "list";
  if (action === "list") {
    const list = topics.listTopics();
    if (!list.length) return { ok: true, summary: "当前暂无专题。" };
    return {
      ok: true,
      summary: [
        `【专题列表 (${list.length})】`,
        ...list.slice(0, 20).map(
          (t) => `- ${t.id} [${t.archived ? "已归档" : t.currentTaskStatus ?? "idle"} · r${t.revision}] ${t.title}`,
        ),
      ].join("\n"),
    };
  }
  const topicId = strParam(params, "topic_id");
  if (action === "show" && topicId) {
    const detail = topics.getTopicDetail(topicId);
    if (!detail) return { ok: false, summary: `未找到专题：${topicId}` };
    return {
      ok: true,
      summary: `【专题 ${detail.topic.title} (${detail.topic.id}) · r${detail.topic.revision}】\n${detail.document.text || "(暂无笔记)"}`,
    };
  }
  if (action === "start") {
    const title = strParam(params, "title");
    const instruction = strParam(params, "instruction") ?? title;
    if (!title || !instruction) return { ok: false, summary: "创建专题需要 title 与 instruction。" };
    const res = topics.startTopic({ title: title.slice(0, 80), task: instruction, invocationId: invocationSeed });
    if (res.status === "refused") return { ok: false, summary: `专题启动被拒绝：${res.reason}` };
    return { ok: true, summary: `已创建专题「${res.title}」(${res.topicId}) 并派发任务 (${res.taskId.slice(0, 8)})。` };
  }
  if (action === "continue" && topicId) {
    const instruction = strParam(params, "instruction");
    if (!instruction) return { ok: false, summary: "继续专题需要 instruction。" };
    const res = topics.startTopic({ topicId, task: instruction, invocationId: invocationSeed });
    if (res.status === "refused") return { ok: false, summary: `无法继续专题 ${topicId}：${res.reason}` };
    return { ok: true, summary: `已在专题「${res.title}」(${res.topicId}) 排队新任务 (${res.taskId.slice(0, 8)})。` };
  }
  if ((action === "archive" || action === "unarchive") && topicId) {
    const detail = topics.getTopicDetail(topicId);
    if (!detail) return { ok: false, summary: `未找到专题：${topicId}` };
    const prevArchived = detail.topic.archived;
    const saved = topics.setArchived(topicId, action === "archive", detail.topic.revision);
    if (saved.status !== "saved") return { ok: false, summary: `操作失败：${saved.status}` };
    const undoToken = saveUndoSnapshot(store, {
      kind: "topic_archive",
      topicId,
      archived: prevArchived,
      createdAt: Date.now(),
    });
    return {
      ok: true,
      summary: `专题 ${topicId} 已${action === "archive" ? "归档" : "恢复归档"}（r${saved.revision}）。`,
      undoToken,
      undoTitle: "已更新专题状态",
    };
  }
  return { ok: false, summary: `不支持的 topic action 或缺少参数：${action}` };
}

function runGoalTool(params: Record<string, unknown>, store: ProactiveStore): PersonalToolResult {
  const memory = new PersonalMemoryStore(store.database);
  const core = memory.ensureCoreDocuments(store.getContext());
  const goals = parseGoalsDocument(core.goals.text);
  const action = strParam(params, "action") ?? "list";
  if (action === "list") {
    if (!goals.length) return { ok: true, summary: "当前暂无个人目标。" };
    return {
      ok: true,
      summary: [
        `【个人目标 (${goals.length} · r${core.goals.revision})】`,
        ...goals.map((g) => `- ${g.id} [${g.status}] ${g.title} (${g.steps.filter((s) => s.done).length}/${g.steps.length} 步)`),
      ].join("\n"),
    };
  }
  const nowIso = new Date().toISOString();
  let updated: Goal[] | null = null;
  let summary = "";
  if (action === "add") {
    const title = strParam(params, "title");
    if (!title) return { ok: false, summary: "新建目标需要 title。" };
    const id = slugId("goal", title);
    const nextGoal: Goal = {
      id,
      title: title.slice(0, 160),
      description: (strParam(params, "description") ?? "").slice(0, 8000),
      category: "productivity",
      status: "active",
      steps: [],
      created_at: nowIso,
      updated_at: nowIso,
    };
    updated = [...goals, nextGoal];
    summary = `已创建目标「${nextGoal.title}」(ID: ${id})。`;
  } else {
    const goalId = strParam(params, "goal_id");
    const target = goalId ? goals.find((g) => g.id === goalId) : undefined;
    if (!target) return { ok: false, summary: `未找到目标：${goalId ?? "(空)"}` };
    if (action === "step") {
      const title = strParam(params, "title");
      if (!title) return { ok: false, summary: "添加步骤需要 title。" };
      const stepId = `s${target.steps.length + 1}-${randomUUID().slice(0, 4)}`;
      updated = goals.map((g) =>
        g.id === goalId ? { ...g, steps: [...g.steps, { id: stepId, title: title.slice(0, 160), done: false }], updated_at: nowIso } : g,
      );
      summary = `已为目标「${target.title}」添加步骤 ${stepId}：${title}。`;
    } else if (action === "done") {
      const stepId = strParam(params, "step_id");
      if (stepId && !target.steps.some((s) => s.id === stepId)) {
        return { ok: false, summary: `目标 ${goalId} 中未找到步骤：${stepId}` };
      }
      updated = goals.map((g) => {
        if (g.id !== goalId) return g;
        return stepId
          ? { ...g, steps: g.steps.map((s) => (s.id === stepId ? { ...s, done: true } : s)), updated_at: nowIso }
          : { ...g, status: "completed" as const, updated_at: nowIso };
      });
      summary = stepId ? `已完成步骤 ${stepId}（目标「${target.title}」）。` : `目标「${target.title}」已标记为 completed。`;
    } else if (action === "pause" || action === "resume") {
      const nextStatus = action === "pause" ? ("paused" as const) : ("active" as const);
      updated = goals.map((g) => (g.id === goalId ? { ...g, status: nextStatus, updated_at: nowIso } : g));
      summary = `目标「${target.title}」已设为 ${nextStatus}。`;
    }
  }
  if (!updated) return { ok: false, summary: `不支持的 goal action：${action}` };
  const saved = memory.replace("goals", "default", { text: serializeGoalsDocument(updated) }, core.goals.revision, { actor: "owner" });
  if (saved.status !== "saved") return { ok: false, summary: `保存失败：${saved.status}` };
  const undoToken = saveUndoSnapshot(store, {
    kind: "memory_doc",
    resource: "goals",
    id: "default",
    text: core.goals.text,
    createdAt: Date.now(),
  });
  return { ok: true, summary: `${summary}（r${saved.revision}）`, undoToken, undoTitle: "已更新个人目标" };
}

function runUpcomingTool(params: Record<string, unknown>, store: ProactiveStore): PersonalToolResult {
  const memory = new PersonalMemoryStore(store.database);
  const core = memory.ensureCoreDocuments(store.getContext());
  const items = parseUpcomingDocument(core.upcoming.text);
  const action = strParam(params, "action") ?? "list";
  if (action === "list") {
    if (!items.length) return { ok: true, summary: "当前暂无定时提醒或自主任务。" };
    return {
      ok: true,
      summary: [
        `【定时与自主任务 (${items.length})】`,
        ...items.map((i) => `- ${i.id} [${i.status} · ${i.mode}] ${i.title}`),
      ].join("\n"),
    };
  }
  const nowIso = new Date().toISOString();
  const tz = validTimeZone(process.env.OVERLOAD_TIME_ZONE) ? process.env.OVERLOAD_TIME_ZONE! : defaultLocalTimeZone();
  if (action === "add") {
    const scheduleKind = strParam(params, "schedule_kind") ?? "daily";
    const when = strParam(params, "when");
    const title = strParam(params, "title");
    if (!when || !title) return { ok: false, summary: "添加定时项需要 when 与 title。" };
    const mode = strParam(params, "item_kind") === "reminder" ? "reminder" : "task";
    const schedule: UpcomingSchedule =
      scheduleKind === "once" ? { kind: "once", at: when } : { kind: "daily", time: when };
    const id = slugId("up", title);
    const nextItem: UpcomingItem = {
      id,
      title: title.slice(0, 160),
      instruction: (strParam(params, "instruction") ?? title).slice(0, 2000),
      schedule,
      time_zone: tz,
      status: "active",
      mode,
      created_at: nowIso,
      updated_at: nowIso,
    };
    const serialized = serializeUpcomingDocument([...items, nextItem]);
    const saved = memory.replace("upcoming", "default", { text: serialized }, core.upcoming.revision, { actor: "owner" });
    if (saved.status !== "saved") return { ok: false, summary: `保存失败：${saved.status}` };
    const undoToken = saveUndoSnapshot(store, {
      kind: "memory_doc",
      resource: "upcoming",
      id: "default",
      text: core.upcoming.text,
      createdAt: Date.now(),
    });
    return {
      ok: true,
      summary: `已添加${mode === "task" ? "定时任务" : "定时提醒"}「${nextItem.title}」(${id})。`,
      undoToken,
      undoTitle: "已添加定时提醒",
    };
  }
  if (action === "remove") {
    const id = strParam(params, "id");
    if (!id || !items.some((i) => i.id === id)) return { ok: false, summary: `未找到定时项：${id ?? "(空)"}` };
    const updated = items.filter((i) => i.id !== id);
    const saved = memory.replace("upcoming", "default", { text: serializeUpcomingDocument(updated) }, core.upcoming.revision, {
      actor: "owner",
    });
    if (saved.status !== "saved") return { ok: false, summary: `保存失败：${saved.status}` };
    const undoToken = saveUndoSnapshot(store, {
      kind: "memory_doc",
      resource: "upcoming",
      id: "default",
      text: core.upcoming.text,
      createdAt: Date.now(),
    });
    return { ok: true, summary: `已删除定时项 ${id}。`, undoToken, undoTitle: "已删除定时项" };
  }
  return { ok: false, summary: `不支持的 upcoming action：${action}` };
}

function runOutcomeTool(params: Record<string, unknown>, store: ProactiveStore): PersonalToolResult {
  const rp = new OutcomeReturnPath(store);
  rp.reconcile();
  const action = strParam(params, "action") ?? "list";
  if (action === "ack") {
    const count = rp.acknowledgeAllCoordinatorEvents();
    return { ok: true, summary: count > 0 ? `已将 ${count} 条未读回流事件标为已读。` : "当前没有未读回流事件。" };
  }
  const events = rp.listCoordinatorEvents(15);
  if (!events.length) return { ok: true, summary: "当前暂无回流结果或主动动态。" };
  return {
    ok: true,
    summary: events
      .slice(0, 10)
      .map((ev) => `- ${ev.acknowledged ? "[已读]" : "[未读]"} ${ev.title} (${ev.createdAt.slice(0, 16)})`)
      .join("\n"),
  };
}

function runPulseTool(params: Record<string, unknown>, store: ProactiveStore, pConfig: ReturnType<typeof loadProactiveConfig>): PersonalToolResult {
  const action = strParam(params, "action") ?? "status";
  if (action === "pause" || action === "resume") {
    const prevPaused = pConfig.paused || store.getSetting("paused") === true;
    const paused = action === "pause";
    saveProactiveConfig({ ...pConfig, paused });
    store.setSetting("paused", paused);
    const undoToken = saveUndoSnapshot(store, { kind: "pulse_paused", paused: prevPaused, createdAt: Date.now() });
    return {
      ok: true,
      summary: paused ? "已暂停 Pulse 主动调度。" : "已恢复 Pulse 主动调度。",
      undoToken,
      undoTitle: "已切换 Pulse 状态",
    };
  }
  if (action === "run") {
    const tickSummary = runPersonalAgentTick(store, pConfig);
    return {
      ok: true,
      summary: `已触发 Personal-Agent 巡检：到点提醒/任务 ${tickSummary.upcomingTriggered} 项，历史回流 ${tickSummary.outcomesDelivered} 条。`,
    };
  }
  const paused = pConfig.paused || store.getSetting("paused") === true;
  const topics = new PersonalTopicService(store).listTopics();
  return {
    ok: true,
    summary: `Pulse 状态：${paused ? "已暂停" : "运行中"}；活跃专题 ${topics.filter((t) => !t.archived).length} 个；今日运行 ${store.dailyRunCount()}/${pConfig.maxRunsPerDay} 次。`,
  };
}

export function executePersonalTool(
  db: Database,
  toolName: string,
  params: Record<string, unknown>,
  ctx: { owner: string; proactiveStateDir?: string; invocationSeed: string },
): PersonalToolResult {
  const pConfig = loadProactiveConfig(ctx.proactiveStateDir, { actor: ctx.owner });
  const store = new ProactiveStore(pConfig.stateDir, { db });
  try {
    if (toolName === "personal_memory") return runMemoryTool(params, store);
    if (toolName === "personal_topic") return runTopicTool(params, store, ctx.invocationSeed);
    if (toolName === "personal_goal") return runGoalTool(params, store);
    if (toolName === "personal_upcoming") return runUpcomingTool(params, store);
    if (toolName === "personal_outcome") return runOutcomeTool(params, store);
    if (toolName === "personal_pulse") return runPulseTool(params, store, pConfig);
    return { ok: false, summary: `未知个人工具：${toolName}` };
  } catch (err) {
    return { ok: false, summary: err instanceof Error ? err.message : String(err) };
  }
}

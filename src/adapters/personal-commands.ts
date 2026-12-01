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
import { runProactivePulse } from "../proactive/pulse";
import { ProactiveStore } from "../proactive/store";
import { loadProactiveConfig, saveProactiveConfig } from "../proactive/types";
import { acceptCommand, enqueueDelivery } from "./store";
import type { ChannelEvent } from "./types";

const CORE_DOC_MAP: Record<string, { resource: MemoryResource; id: string; label: string }> = {
  profile: { resource: "profile", id: "owner", label: "Owner Profile (持久偏好)" },
  soul: { resource: "soul", id: "default", label: "SOUL (助手人格与风格)" },
  memory: { resource: "memory", id: "default", label: "MEMORY (长期事实记忆)" },
};

const PERSONAL_PREFIXES = [
  "/pa",
  "/memory",
  "/topic",
  "/topics",
  "/goal",
  "/goals",
  "/upcoming",
  "/outcome",
  "/outcomes",
  "/pulse",
];

export function isPersonalAgentCommand(command: string): boolean {
  const trimmed = command.trim();
  return PERSONAL_PREFIXES.some(prefix => trimmed === prefix || trimmed.startsWith(`${prefix} `));
}

function slugId(prefix: string, title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `${base || prefix}-${randomUUID().slice(0, 6)}`;
}

function splitTitleAndBody(raw: string): { title: string; body: string } {
  const sepMatch = raw.match(/^(.*?)\s*(?:::|\||\n)\s*([\s\S]+)$/);
  if (sepMatch) {
    return { title: sepMatch[1]!.trim(), body: sepMatch[2]!.trim() };
  }
  return { title: raw.trim(), body: "" };
}

export function renderPersonalAgentHelp(): string {
  return [
    "【Overload Personal-Agent 飞书指令】",
    "• 记忆库 (CAS)：",
    "  /memory [list|profile|soul|memory] — 查看个人记忆文档",
    "  /memory set <profile|soul|memory> <内容> — 完整替换记忆文档",
    "  /memory append <profile|soul|memory> <追加行> — 追加一条记忆",
    "• 专题委派 (Topics)：",
    "  /topics — 列出所有专题与 Worker 状态",
    "  /topic start <标题> :: <任务指令> — 新建专题并委派 Worker",
    "  /topic continue <topicId> <后续任务> — 在同一专题继续追问/推进",
    "  /topic show <topicId> | /topic archive <topicId> | /topic unarchive <topicId>",
    "• 目标跟进 (Goals)：",
    "  /goals — 查看目标与步骤完成进度",
    "  /goal add <标题> [:: <说明>] — 新建活跃目标",
    "  /goal step <goalId> <步骤> — 为目标添加步骤",
    "  /goal done <goalId> [stepId] | /goal pause <goalId> | /goal resume <goalId>",
    "• 定时与自主任务 (Upcoming)：",
    "  /upcoming — 查看定时提醒与到点自主任务",
    "  /upcoming add <daily|once> <HH:MM或ISO时间> <task|reminder> <标题> [:: <指令>]",
    "  /upcoming add weekly <0-6逗号分隔> <HH:MM> <task|reminder> <标题> [:: <指令>]",
    "  /upcoming pause|resume|done|del <id>",
    "• 结果回流与主动巡检 (Outcomes & Pulse)：",
    "  /outcomes | /outcomes ack — 查看回流结果或全部标为已读",
    "  /pulse [status|run|pause|resume] — 查看状态、立即触发巡检或启停调度",
  ].join("\n");
}

function handleMemoryCommand(rest: string, store: ProactiveStore): string {
  const memory = new PersonalMemoryStore(store.database);
  const core = memory.ensureCoreDocuments(store.getContext());
  const trimmed = rest.trim();

  if (!trimmed || trimmed === "list") {
    return [
      "【个人记忆文档 (CAS 版本保护)】",
      `- profile/owner (r${core.profile.revision}, ${core.profile.bytes}B)：${core.profile.text ? core.profile.text.slice(0, 120).replace(/\n/g, " ⏎ ") : "(空)"}`,
      `- soul/default (r${core.soul.revision}, ${core.soul.bytes}B)：${core.soul.text ? core.soul.text.slice(0, 120).replace(/\n/g, " ⏎ ") : "(空)"}`,
      `- memory/default (r${core.memory.revision}, ${core.memory.bytes}B)：${core.memory.text ? core.memory.text.slice(0, 120).replace(/\n/g, " ⏎ ") : "(空)"}`,
    ].join("\n");
  }

  if (trimmed in CORE_DOC_MAP) {
    const spec = CORE_DOC_MAP[trimmed]!;
    const doc = memory.get(spec.resource, spec.id)!;
    return `【${spec.label} · r${doc.revision}】\n${doc.text || "(空)"}`;
  }

  const m = trimmed.match(/^(set|append)\s+(profile|soul|memory)\s+([\s\S]+)$/);
  if (!m) {
    return "用法：/memory [list|profile|soul|memory] 或 /memory <set|append> <profile|soul|memory> <内容>";
  }
  const [, mode, targetKey, contentRaw] = m;
  const spec = CORE_DOC_MAP[targetKey!]!;
  const current = memory.get(spec.resource, spec.id)!;
  const nextText =
    mode === "append"
      ? (current.text.trim() ? `${current.text.trim()}\n- ${contentRaw!.trim()}` : `- ${contentRaw!.trim()}`)
      : contentRaw!.trim();

  const saved = memory.replace(spec.resource, spec.id, { text: nextText }, current.revision, { actor: "owner" });
  if (saved.status === "saved") {
    return `已更新 ${spec.label}（版本 r${current.revision} -> r${saved.revision}，${saved.bytes}B）。`;
  }
  if (saved.status === "conflict") {
    return `保存冲突：当前文档已更新至 r${saved.revision}，请先使用 /memory ${targetKey} 查看最新内容。`;
  }
  return `保存被拒绝：${saved.reason}`;
}

function handleTopicCommand(
  rest: string,
  isPlural: boolean,
  store: ProactiveStore,
  invocationSeed: string,
): string {
  const topics = new PersonalTopicService(store);
  const trimmed = rest.trim();

  if (!trimmed || trimmed === "list" || (isPlural && !trimmed.startsWith("start ") && !trimmed.startsWith("show "))) {
    const list = topics.listTopics();
    if (!list.length) return "当前暂无专题。可用 `/topic start <标题> :: <任务说明>` 创建并委派 Worker。";
    return [
      `【专题列表 (${list.length})】`,
      ...list.slice(0, 20).map(
        t =>
          `- ${t.id} [${t.archived ? "已归档" : t.currentTaskStatus ?? "idle"} · r${t.revision}] ${t.title}${t.summary ? ` — ${t.summary}` : ""}`,
      ),
    ].join("\n");
  }

  if (trimmed.startsWith("show ")) {
    const id = trimmed.slice(5).trim();
    const detail = topics.getTopicDetail(id);
    if (!detail) return `未找到专题：${id}`;
    return [
      `【专题 ${detail.topic.title} (${detail.topic.id}) · r${detail.topic.revision}${detail.topic.archived ? " · 已归档" : ""}】`,
      `当前任务状态：${detail.topic.currentTaskStatus ?? "无"}${detail.topic.currentTaskId ? ` (${detail.topic.currentTaskId.slice(0, 8)})` : ""}`,
      detail.topic.summary ? `摘要：${detail.topic.summary}` : "",
      "--- 专题笔记 ---",
      detail.document.text || "(暂无沉淀笔记)",
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (trimmed.startsWith("start ")) {
    const raw = trimmed.slice(6).trim();
    const { title, body } = splitTitleAndBody(raw);
    const task = body || title;
    if (!title || !task) {
      return "用法：/topic start <标题> :: <具体任务说明>";
    }
    const res = topics.startTopic({
      title: title.slice(0, 80),
      task,
      invocationId: invocationSeed,
    });
    if (res.status === "refused") return `专题启动被拒绝：${res.reason}`;
    return `已创建专题「${res.title}」(${res.topicId}) 并派发任务 (${res.taskId.slice(0, 8)})；完成后结果将通过 Return Path 回流。`;
  }

  const contMatch = trimmed.match(/^continue\s+(\S+)\s+([\s\S]+)$/);
  if (contMatch) {
    const [, topicId, taskText] = contMatch;
    const res = topics.startTopic({
      topicId: topicId!.trim(),
      task: taskText!.trim(),
      invocationId: invocationSeed,
    });
    if (res.status === "refused") {
      return res.reason === "archived"
        ? `专题 ${topicId} 已归档，无法继续派发（可先 /topic unarchive ${topicId}）。`
        : `未找到或无法继续专题 ${topicId} (${res.reason})。`;
    }
    return `已在专题「${res.title}」(${res.topicId}) 排队新任务 (${res.taskId.slice(0, 8)})。`;
  }

  const archMatch = trimmed.match(/^(archive|unarchive)\s+(\S+)$/);
  if (archMatch) {
    const [, op, topicId] = archMatch;
    const detail = topics.getTopicDetail(topicId!);
    if (!detail) return `未找到专题：${topicId}`;
    const saved = topics.setArchived(topicId!, op === "archive", detail.topic.revision);
    if (saved.status === "saved") {
      return `专题 ${topicId} 已${op === "archive" ? "归档（禁止 Worker 写入与新任务）" : "恢复归档"}（r${saved.revision}）。`;
    }
    return `操作失败：${saved.status}`;
  }

  return "用法：/topics | /topic start <标题> :: <任务> | /topic continue <id> <任务> | /topic show <id> | /topic archive|unarchive <id>";
}

function handleGoalCommand(rest: string, store: ProactiveStore): string {
  const memory = new PersonalMemoryStore(store.database);
  const core = memory.ensureCoreDocuments(store.getContext());
  let goals: Goal[];
  try {
    goals = parseGoalsDocument(core.goals.text);
  } catch (err) {
    return `GOALS 文档格式异常，已停止写入保护原数据：${err instanceof Error ? err.message : String(err)}`;
  }

  const trimmed = rest.trim();
  if (!trimmed || trimmed === "list") {
    if (!goals.length) return "当前暂无个人目标。可用 `/goal add <目标标题> :: <说明>` 创建。";
    return [
      `【个人目标 (${goals.length} · r${core.goals.revision})】`,
      ...goals.map(g => {
        const doneCount = g.steps.filter(s => s.done).length;
        const stepsLine = g.steps.length
          ? "\n" + g.steps.map(s => `    [${s.done ? "x" : " "}] ${s.id}: ${s.title}`).join("\n")
          : "";
        return `- ${g.id} [${g.status}] ${g.title} (${doneCount}/${g.steps.length} 步)${stepsLine}`;
      }),
    ].join("\n");
  }

  const nowIso = new Date().toISOString();

  if (trimmed.startsWith("add ")) {
    const { title, body } = splitTitleAndBody(trimmed.slice(4));
    if (!title) return "用法：/goal add <标题> [:: <目标说明>]";
    const id = slugId("goal", title);
    const nextGoal: Goal = {
      id,
      title: title.slice(0, 160),
      description: body.slice(0, 8000),
      category: "productivity",
      status: "active",
      steps: [],
      created_at: nowIso,
      updated_at: nowIso,
    };
    const saved = memory.replace(
      "goals",
      "default",
      { text: serializeGoalsDocument([...goals, nextGoal]) },
      core.goals.revision,
      { actor: "owner" },
    );
    return saved.status === "saved"
      ? `已创建目标「${nextGoal.title}」(ID: ${id}，r${saved.revision})。可用 /goal step ${id} <步骤> 拆解计划。`
      : `目标保存失败：${saved.status}`;
  }

  const stepMatch = trimmed.match(/^step\s+(\S+)\s+([\s\S]+)$/);
  if (stepMatch) {
    const [, goalId, stepTitle] = stepMatch;
    const target = goals.find(g => g.id === goalId);
    if (!target) return `未找到目标：${goalId}`;
    const stepId = `s${target.steps.length + 1}-${randomUUID().slice(0, 4)}`;
    const updated = goals.map(g =>
      g.id === goalId
        ? { ...g, steps: [...g.steps, { id: stepId, title: stepTitle!.trim().slice(0, 160), done: false }], updated_at: nowIso }
        : g,
    );
    const saved = memory.replace("goals", "default", { text: serializeGoalsDocument(updated) }, core.goals.revision, { actor: "owner" });
    return saved.status === "saved"
      ? `已为目标「${target.title}」添加步骤 ${stepId}：${stepTitle!.trim()}（r${saved.revision}）。`
      : `保存失败：${saved.status}`;
  }

  const doneMatch = trimmed.match(/^done\s+(\S+)(?:\s+(\S+))?$/);
  if (doneMatch) {
    const [, goalId, stepId] = doneMatch;
    const target = goals.find(g => g.id === goalId);
    if (!target) return `未找到目标：${goalId}`;
    if (stepId && !target.steps.some(s => s.id === stepId)) {
      return `目标 ${goalId} 中未找到步骤：${stepId}`;
    }
    const updated = goals.map(g => {
      if (g.id !== goalId) return g;
      if (stepId) {
        return {
          ...g,
          steps: g.steps.map(s => (s.id === stepId ? { ...s, done: true } : s)),
          updated_at: nowIso,
        };
      }
      return { ...g, status: "completed" as const, updated_at: nowIso };
    });
    const saved = memory.replace("goals", "default", { text: serializeGoalsDocument(updated) }, core.goals.revision, { actor: "owner" });
    return saved.status === "saved"
      ? stepId
        ? `已完成步骤 ${stepId}（目标「${target.title}」，r${saved.revision}）。`
        : `目标「${target.title}」已标记为 completed（r${saved.revision}）。`
      : `保存失败：${saved.status}`;
  }

  const stateMatch = trimmed.match(/^(pause|resume)\s+(\S+)$/);
  if (stateMatch) {
    const [, op, goalId] = stateMatch;
    const target = goals.find(g => g.id === goalId);
    if (!target) return `未找到目标：${goalId}`;
    const nextStatus = op === "pause" ? ("paused" as const) : ("active" as const);
    const updated = goals.map(g => (g.id === goalId ? { ...g, status: nextStatus, updated_at: nowIso } : g));
    const saved = memory.replace("goals", "default", { text: serializeGoalsDocument(updated) }, core.goals.revision, { actor: "owner" });
    return saved.status === "saved"
      ? `目标「${target.title}」已设为 ${nextStatus}（r${saved.revision}）。`
      : `保存失败：${saved.status}`;
  }

  return "用法：/goals | /goal add <标题> [:: <说明>] | /goal step <goalId> <步骤> | /goal done <goalId> [stepId] | /goal pause|resume <goalId>";
}

function formatScheduleBrief(schedule: UpcomingSchedule): string {
  switch (schedule.kind) {
    case "once":
      return `单次 ${schedule.at}`;
    case "daily":
      return `每天 ${schedule.time}`;
    case "weekly":
      return `每周[${schedule.days.join(",")}] ${schedule.time}`;
    case "monthly":
      return `每月${schedule.day}日 ${schedule.time}`;
    case "yearly":
      return `每年${schedule.month}/${schedule.day} ${schedule.time}`;
  }
}

function handleUpcomingCommand(rest: string, store: ProactiveStore): string {
  const memory = new PersonalMemoryStore(store.database);
  const core = memory.ensureCoreDocuments(store.getContext());
  let items: UpcomingItem[];
  try {
    items = parseUpcomingDocument(core.upcoming.text);
  } catch (err) {
    return `UPCOMING 文档格式异常，已停止写入保护原数据：${err instanceof Error ? err.message : String(err)}`;
  }

  const trimmed = rest.trim();
  if (!trimmed || trimmed === "list") {
    if (!items.length) {
      return "当前暂无定时提醒或自主任务。可用 `/upcoming add daily 09:00 task 晨间情报 :: 汇总隔夜动态` 添加。";
    }
    return [
      `【定时与自主任务 (${items.length} · r${core.upcoming.revision})】`,
      ...items.map(
        i =>
          `- ${i.id} [${i.status} · ${i.mode === "task" ? "自主任务" : "提醒"}] ${formatScheduleBrief(i.schedule)} (${i.time_zone}) — ${i.title}`,
      ),
    ].join("\n");
  }

  const nowIso = new Date().toISOString();
  const tz = validTimeZone(process.env.OVERLOAD_TIME_ZONE)
    ? process.env.OVERLOAD_TIME_ZONE!
    : defaultLocalTimeZone();

  const weeklyMatch = trimmed.match(/^add\s+weekly\s+([0-6](?:,[0-6])*)\s+(\d{2}:\d{2})\s+(task|reminder)\s+([\s\S]+)$/);
  const simpleAddMatch = !weeklyMatch
    ? trimmed.match(/^add\s+(daily|once)\s+(\S+)\s+(task|reminder)\s+([\s\S]+)$/)
    : null;

  if (weeklyMatch || simpleAddMatch) {
    let schedule: UpcomingSchedule;
    let mode: "task" | "reminder";
    let rawRest: string;
    if (weeklyMatch) {
      const days = [...new Set(weeklyMatch[1]!.split(",").map(Number))];
      schedule = { kind: "weekly", days, time: weeklyMatch[2]! };
      mode = weeklyMatch[3] as "task" | "reminder";
      rawRest = weeklyMatch[4]!;
    } else {
      const kind = simpleAddMatch![1] as "daily" | "once";
      const when = simpleAddMatch![2]!;
      mode = simpleAddMatch![3] as "task" | "reminder";
      rawRest = simpleAddMatch![4]!;
      schedule = kind === "daily" ? { kind: "daily", time: when } : { kind: "once", at: when };
    }
    const { title, body } = splitTitleAndBody(rawRest);
    const id = slugId("up", title);
    const newItem: UpcomingItem = {
      id,
      title: title.slice(0, 160),
      instruction: (body || title).slice(0, 2000),
      schedule,
      time_zone: tz,
      status: "active",
      mode,
      created_at: nowIso,
      updated_at: nowIso,
    };
    let serialized: string;
    try {
      serialized = serializeUpcomingDocument([...items, newItem]);
    } catch (err) {
      return `时间或参数格式无效：${err instanceof Error ? err.message : String(err)}`;
    }
    const saved = memory.replace("upcoming", "default", { text: serialized }, core.upcoming.revision, { actor: "owner" });
    return saved.status === "saved"
      ? `已添加${mode === "task" ? "定时自主任务" : "定时提醒"}「${newItem.title}」(ID: ${id}，${formatScheduleBrief(schedule)} ${tz}，r${saved.revision})。`
      : `保存失败：${saved.status}`;
  }

  const mutMatch = trimmed.match(/^(pause|resume|done|del)\s+(\S+)$/);
  if (mutMatch) {
    const [, op, itemId] = mutMatch;
    const target = items.find(i => i.id === itemId);
    if (!target) return `未找到定时项：${itemId}`;
    const updated =
      op === "del"
        ? items.filter(i => i.id !== itemId)
        : items.map(i =>
            i.id === itemId
              ? {
                  ...i,
                  status: op === "pause" ? ("paused" as const) : op === "resume" ? ("active" as const) : ("done" as const),
                  updated_at: nowIso,
                }
              : i,
          );
    const saved = memory.replace(
      "upcoming",
      "default",
      { text: serializeUpcomingDocument(updated) },
      core.upcoming.revision,
      { actor: "owner" },
    );
    return saved.status === "saved"
      ? `定时项「${target.title}」(${itemId}) 已${op === "del" ? "删除" : `设为 ${op}`}（r${saved.revision}）。`
      : `保存失败：${saved.status}`;
  }

  return "用法：/upcoming | /upcoming add <daily|once> <HH:MM或ISO> <task|reminder> <标题> [:: <指令>] | /upcoming pause|resume|done|del <id>";
}

function handleOutcomeCommand(rest: string, store: ProactiveStore): string {
  const rp = new OutcomeReturnPath(store);
  rp.reconcile();
  const trimmed = rest.trim();
  if (trimmed === "ack") {
    const n = rp.acknowledgeAllCoordinatorEvents();
    return n > 0 ? `已将 ${n} 条未读主动回流事件标为已读。` : "当前没有未读的主动回流事件。";
  }
  const events = rp.listCoordinatorEvents(15);
  const outcomes = rp.listOutcomes(10);
  if (!events.length && !outcomes.length) {
    return "当前暂无回流结果或主动动态。";
  }
  const unacked = events.filter(ev => !ev.acknowledged);
  return [
    `【主动动态与结果回流（未读 ${unacked.length} / 最近 ${events.length} 条）】`,
    ...events.slice(0, 10).map(
      ev => `- ${ev.acknowledged ? "[已读]" : "[未读]"} ${ev.title} (${ev.createdAt.slice(0, 16)})\n  ${ev.body.split("\n")[0] ?? ""}`,
    ),
    unacked.length ? "提示：发送 `/outcomes ack` 可将未读动态全部归档。" : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface PersonalCommandDeps {
  proactiveStateDir?: string;
  onAsyncPulseCompleted?: (text: string) => void;
}

/**
 * Handles `/pa`, `/memory`, `/topic(s)`, `/goal(s)`, `/upcoming`, `/outcome(s)`, and `/pulse`
 * directly inside Feishu main conversations against Overload's single authoritative SQLite DB,
 * preserving inbound deduplication and never spawning unnecessary LLM turns.
 */
export async function executePersonalAgentChannelCommand(
  db: Database,
  event: Extract<ChannelEvent, { kind: "message" }>,
  owner: string,
  command: string,
  workId: string | null,
  deps?: PersonalCommandDeps,
): Promise<boolean> {
  if (!isPersonalAgentCommand(command)) return false;

  const accepted = acceptCommand(db, event, owner, workId);
  if (accepted.duplicate) return true;

  const conversation = accepted.conversation;
  const reply = (text: string, suffix = "") =>
    enqueueDelivery(
      db,
      conversation.id,
      `pa-command:${event.eventId}${suffix}`,
      event.address,
      text,
    );

  const pConfig = loadProactiveConfig(deps?.proactiveStateDir, { actor: owner });
  const store = new ProactiveStore(pConfig.stateDir, { db });

  const trimmed = command.trim();
  const spaceIdx = trimmed.indexOf(" ");
  const head = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1);
  const invocationSeed = `feishu:${event.identity.instanceId}:${event.eventId}`;

  try {
    if (head === "/pa") {
      if (!rest.trim() || rest.trim() === "help") {
        reply(renderPersonalAgentHelp());
        return true;
      }
      // Allow `/pa memory ...`, `/pa topics ...`, etc.
      const subSpace = rest.trim().indexOf(" ");
      const subHead = subSpace === -1 ? `/${rest.trim()}` : `/${rest.trim().slice(0, subSpace)}`;
      const subRest = subSpace === -1 ? "" : rest.trim().slice(subSpace + 1);
      if (subHead === "/memory") { reply(handleMemoryCommand(subRest, store)); return true; }
      if (subHead === "/topic" || subHead === "/topics") {
        reply(handleTopicCommand(subRest, subHead === "/topics", store, invocationSeed));
        return true;
      }
      if (subHead === "/goal" || subHead === "/goals") { reply(handleGoalCommand(subRest, store)); return true; }
      if (subHead === "/upcoming") { reply(handleUpcomingCommand(subRest, store)); return true; }
      if (subHead === "/outcome" || subHead === "/outcomes") { reply(handleOutcomeCommand(subRest, store)); return true; }
      reply(renderPersonalAgentHelp());
      return true;
    }

    if (head === "/memory") {
      reply(handleMemoryCommand(rest, store));
      return true;
    }

    if (head === "/topic" || head === "/topics") {
      reply(handleTopicCommand(rest, head === "/topics", store, invocationSeed));
      return true;
    }

    if (head === "/goal" || head === "/goals") {
      reply(handleGoalCommand(rest, store));
      return true;
    }

    if (head === "/upcoming") {
      reply(handleUpcomingCommand(rest, store));
      return true;
    }

    if (head === "/outcome" || head === "/outcomes") {
      reply(handleOutcomeCommand(rest, store));
      return true;
    }

    if (head === "/pulse") {
      const sub = rest.trim() || "status";
      if (sub === "pause" || sub === "resume") {
        const paused = sub === "pause";
        saveProactiveConfig({ ...pConfig, paused });
        store.setSetting("paused", paused);
        reply(paused ? "已暂停 Pulse 主动调度。" : "已恢复 Pulse 主动调度。");
        return true;
      }
      if (sub === "run") {
        const tickSummary = runPersonalAgentTick(store, pConfig);
        reply(
          `已触发 Personal-Agent 巡检：到点提醒/任务 ${tickSummary.upcomingTriggered} 项（拉起 Worker ${tickSummary.upcomingTasksSpawned} 个），目标跟进 ${tickSummary.goalFollowUpTriggered ?? "无"}，历史回流 ${tickSummary.outcomesDelivered} 条。`,
        );
        // If an explicit controlPath exists on disk, also run full scheduler/watch pass asynchronously
        if (pConfig.controlPath && pConfig.controlPath !== ":memory:") {
          void runProactivePulse({
            stateDir: pConfig.stateDir,
            controlPath: pConfig.controlPath,
            actor: owner,
            skipInvestScan: true,
            skipDailyBrief: true,
          })
            .then(summary => {
              if ((summary.personalAgent?.outcomesDelivered ?? 0) > 0) {
                reply(`后台 Pulse 执行完成：新增 ${summary.personalAgent!.outcomesDelivered} 条任务结果回流（发送 /outcomes 查看）。`, ":done");
                deps?.onAsyncPulseCompleted?.("done");
              }
            })
            .catch(() => {});
        }
        return true;
      }
      const memory = new PersonalMemoryStore(store.database);
      const core = memory.ensureCoreDocuments(store.getContext());
      let activeGoals = 0;
      let activeUpcoming = 0;
      try { activeGoals = parseGoalsDocument(core.goals.text).filter(g => g.status === "active").length; } catch {}
      try { activeUpcoming = parseUpcomingDocument(core.upcoming.text).filter(i => i.status === "active").length; } catch {}
      const topics = new PersonalTopicService(store).listTopics();
      const unacked = new OutcomeReturnPath(store).listCoordinatorEvents(50).filter(e => !e.acknowledged).length;
      const paused = pConfig.paused || store.getSetting("paused") === true;
      reply(
        [
          `【Pulse & Personal-Agent 状态：${paused ? "已暂停" : "运行中"}】`,
          `- 专题 (Topics)：${topics.filter(t => !t.archived).length} 活跃 / ${topics.length} 总计`,
          `- 活跃目标 (Goals)：${activeGoals} 项`,
          `- 定时提醒与自主任务 (Upcoming)：${activeUpcoming} 项生效`,
          `- 未读结果回流 (Outcomes)：${unacked} 条`,
          `- 今日任务运行：${store.dailyRunCount()}/${pConfig.maxRunsPerDay} 次 · 待审 Outbox：${store.listPendingApprovals().length} 项`,
        ].join("\n"),
      );
      return true;
    }

    return false;
  } catch (err) {
    reply(`指令执行失败：${err instanceof Error ? err.message : String(err)}`);
    return true;
  }
}

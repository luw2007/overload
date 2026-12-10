import type { Database, SQLQueryBindings } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { findPlanOverlaps } from "../domain/plan-overlap";
import { UnifiedWorkRepository } from "../domain/work-repository";
import type { LaunchExecutor } from "../manage/launch";
import { PersonalTopicService } from "../personal-agent/topics";
import { ProactiveStore } from "../proactive/store";
import { tableExists } from "../shared/sqlite-helpers";
import {
  requireOperatorMutationAuth,
  verifyOperatorSession,
  type OperatorAuthOptions,
} from "./auth-middleware";

export interface WorkRouteDeps {
  readonly db: Database;
  readonly auth: OperatorAuthOptions;
  readonly stateDir?: string;
  readonly ledgerPath?: string;
  readonly nowIso?: () => string;
  readonly handoffExecutor?: LaunchExecutor;
  readonly publishEvent?: (event: string, payload: Record<string, unknown>) => void;
}

function jsonRes(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function readJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await req.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function createWorkRepo(deps: WorkRouteDeps): UnifiedWorkRepository {
  return new UnifiedWorkRepository({
    db: deps.db,
    stateDir: deps.stateDir,
    ledgerPath: deps.ledgerPath,
    nowIso: deps.nowIso,
  });
}

export function handleWorksList(req: Request, url: URL, deps: WorkRouteDeps): Response {
  const session = verifyOperatorSession(req, deps.auth);
  if (!session.ok) return jsonRes({ ok: false, error: "unauthorized", reason: session.reason }, 401);

  const repo = createWorkRepo(deps);
  const rawKind = (url.searchParams.get("kind") || "all").trim();
  const kind = (["all", "topic", "work", "conversation", "live"].includes(rawKind) ? rawKind : "all") as
    | "all"
    | "topic"
    | "work"
    | "conversation"
    | "live";
  const works = repo.listWorks({ kind });
  const requestedId = (url.searchParams.get("workId") || url.searchParams.get("topicId") || "").trim() || null;
  const active = (requestedId ? works.find((w) => w.id === requestedId || w.workId === requestedId) : null) ?? works[0] ?? null;
  const activeWorkId = active?.id ?? null;
  const detail = activeWorkId ? repo.getWorkDetail(activeWorkId) : null;
  const executionFabric = repo.getExecutionFabric();
  return jsonRes({ ok: true, works, activeWorkId, detail, executionFabric }, 200);
}

export function handleWorkOverlapCheck(req: Request, url: URL, deps: WorkRouteDeps): Response {
  const session = verifyOperatorSession(req, deps.auth);
  if (!session.ok) return jsonRes({ ok: false, error: "unauthorized", reason: session.reason }, 401);
  const title = (url.searchParams.get("title") || "").trim();
  const repo = url.searchParams.get("repo")?.trim() || undefined;
  const excludeId = url.searchParams.get("excludeId")?.trim();
  const overlaps = findPlanOverlaps(deps.db, {
    title,
    repo,
    excludeIds: excludeId ? [excludeId] : undefined,
  });
  return jsonRes({ ok: true, overlaps }, 200);
}

export async function handleWorkCreate(req: Request, deps: WorkRouteDeps): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const repo = createWorkRepo(deps);
  const result = repo.createWork({
    title: typeof body.title === "string" ? body.title : "",
    prompt: typeof body.prompt === "string" ? body.prompt : undefined,
    kind: body.kind === "work" ? "work" : "topic",
    source: typeof body.source === "string" ? body.source : "web",
    candidate: body.candidate === true,
    invocationId: typeof body.invocationId === "string" ? body.invocationId : undefined,
  });
  if (!result.ok) {
    return jsonRes({ ok: false, error: result.error }, 400);
  }
  deps.publishEvent?.("work_created", { workId: result.workId, ...(result.taskId ? { taskId: result.taskId } : {}) });
  return jsonRes(
    {
      ok: true,
      workId: result.workId,
      ...(result.taskId ? { taskId: result.taskId } : {}),
      ...(result.overlapWarnings?.length ? { overlapWarnings: result.overlapWarnings } : {}),
    },
    201,
  );
}

export async function handleWorkContinue(req: Request, workId: string, deps: WorkRouteDeps): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = (await readJsonObject(req)) ?? {};
  const repo = createWorkRepo(deps);
  const result = repo.continueWork(workId, {
    prompt: typeof body.prompt === "string" ? body.prompt : undefined,
    invocationId: typeof body.invocationId === "string" ? body.invocationId : undefined,
  });
  if (!result.ok) {
    return jsonRes({ ok: false, error: result.error || "continue_failed", workId }, result.status ?? 400);
  }
  deps.publishEvent?.("work_continued", { workId, ...(result.taskId ? { taskId: result.taskId } : {}) });
  return jsonRes(result, 200);
}

export async function handleWorkArchive(req: Request, workId: string, deps: WorkRouteDeps): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const repo = createWorkRepo(deps);
  const result = repo.archiveWork(workId);
  if (!result.ok) return jsonRes({ ok: false, error: result.error, workId }, result.status);
  deps.publishEvent?.("work_archived", { workId });
  return jsonRes(result, 200);
}

export async function handleWorkStop(req: Request, workId: string, deps: WorkRouteDeps): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = (await readJsonObject(req)) ?? {};
  const repo = createWorkRepo(deps);
  const result = repo.stopWork(workId, typeof body.reason === "string" ? body.reason : undefined);
  if (!result.ok) return jsonRes({ ok: false, error: result.error, workId }, result.status);
  deps.publishEvent?.("work_stopped", { workId });
  return jsonRes(result, 200);
}

export async function handleWorkContract(req: Request, workId: string, deps: WorkRouteDeps): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const repo = createWorkRepo(deps);
  const allowedEffects = Array.isArray(body.allowedEffects)
    ? body.allowedEffects.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
    : typeof body.allowedEffects === "string"
      ? body.allowedEffects.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;
  const nonGoals = Array.isArray(body.nonGoals)
    ? body.nonGoals.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
    : undefined;

  const result = repo.reviseWorkContract(workId, {
    expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
    objective: typeof body.objective === "string" ? body.objective : "",
    decisionOwner: typeof body.decisionOwner === "string" ? body.decisionOwner : auth.session.actor,
    ...(allowedEffects ? { allowedEffects } : {}),
    ...(nonGoals ? { nonGoals } : {}),
    stopCondition: typeof body.stopCondition === "string" ? body.stopCondition : undefined,
    cwd: typeof body.cwd === "string" ? body.cwd : undefined,
    reason: typeof body.reason === "string" ? body.reason : undefined,
  });
  if (!result.ok) return jsonRes({ ok: false, error: result.error, workId }, result.status);
  deps.publishEvent?.("work_contract_revised", { workId, revision: result.revision });
  return jsonRes(result, 200);
}

export async function handleWorkTurnSend(req: Request, workId: string, deps: WorkRouteDeps): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const repo = createWorkRepo(deps);
  const result = repo.sendConversationTurn(workId, {
    text: typeof body.text === "string" ? body.text : "",
    conversationId: typeof body.conversationId === "string" ? body.conversationId : undefined,
    createNewConversation: body.createNewConversation === true,
    actor: auth.session.actor,
    cwd: typeof body.cwd === "string" ? body.cwd : undefined,
    provider: typeof body.provider === "string" ? body.provider : undefined,
    model: typeof body.model === "string" ? body.model : undefined,
  });
  if (!result.ok) {
    return jsonRes(
      {
        ok: false,
        error: result.error,
        workId,
        ...(result.blockedSessionId ? { blockedSessionId: result.blockedSessionId } : {}),
        ...(result.blockedConversationId ? { blockedConversationId: result.blockedConversationId } : {}),
      },
      result.status,
    );
  }
  deps.publishEvent?.("work_turn_enqueued", {
    workId,
    conversationId: result.conversationId,
    turnId: result.turnId,
    sequence: result.sequence,
  });
  return jsonRes(result, 201);
}

export async function handleWorkHandoff(req: Request, workId: string, deps: WorkRouteDeps): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const repo = createWorkRepo(deps);
  const result = repo.handoffWork(workId, {
    targetHarness: typeof body.targetHarness === "string" ? body.targetHarness : "",
    targetHost: typeof body.targetHost === "string" ? body.targetHost : undefined,
    prompt: typeof body.prompt === "string" ? body.prompt : undefined,
    cwd: typeof body.cwd === "string" ? body.cwd : undefined,
    isolate: body.isolate === true,
    overrideReason: typeof body.overrideReason === "string" ? body.overrideReason : undefined,
    actor: auth.session.actor,
  });
  if (!result.ok) {
    return jsonRes(
      {
        ok: false,
        error: result.error,
        workId,
        ...(result.allowed ? { allowed: result.allowed } : {}),
        ...(result.evidence ? { evidence: result.evidence } : {}),
        ...(result.requiresIsolate ? { requiresIsolate: true } : {}),
      },
      result.status,
    );
  }
  deps.publishEvent?.("work_handoff_prepared", {
    workId,
    handoffId: result.handoffId,
    taskId: result.taskId,
    targetHarness: result.targetHarness,
  });
  return jsonRes(result, 201);
}

export async function handleWorkHandoffLaunch(
  req: Request,
  workId: string,
  handoffId: string,
  deps: WorkRouteDeps,
): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const repo = createWorkRepo(deps);
  const result = await repo.launchHandoff(workId, handoffId, {
    confirmed: body.confirmed === true,
    ...(deps.handoffExecutor ? { executor: deps.handoffExecutor } : {}),
  });
  if (!result.ok) return jsonRes({ ok: false, error: result.error, workId, handoffId }, result.status);
  deps.publishEvent?.("work_handoff_launched", {
    workId,
    handoffId,
    state: result.state,
    attemptNo: result.attemptNo,
    ...(result.pid ? { pid: result.pid } : {}),
  });
  return jsonRes(result, 200);
}

export async function handleWorkHandoffAbandon(
  req: Request,
  workId: string,
  handoffId: string,
  deps: WorkRouteDeps,
): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = (await readJsonObject(req)) ?? {};

  const repo = createWorkRepo(deps);
  const result = repo.abandonHandoff(
    workId,
    handoffId,
    typeof body.reason === "string" ? body.reason : undefined,
  );
  if (!result.ok) return jsonRes({ ok: false, error: result.error, workId, handoffId }, result.status);
  deps.publishEvent?.("work_handoff_abandoned", { workId, handoffId });
  return jsonRes(result, 200);
}

export async function handleSessionJump(req: Request, stableId: string, deps: WorkRouteDeps): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = (await readJsonObject(req)) ?? {};
  const repo = createWorkRepo(deps);
  if (typeof repo.workspacePort.jumpToSession !== "function") {
    return jsonRes({ ok: false, opened: false, stableId, error: "jump_unsupported" }, 501);
  }
  const rawMode = typeof body.mode === "string" ? body.mode.trim() : "";
  const rawSurface = typeof body.surface === "string" ? body.surface.trim() : "";
  const outcome = await repo.workspacePort.jumpToSession(stableId, {
    ...(rawMode === "auto" || rawMode === "focus" || rawMode === "resume" ? { mode: rawMode } : {}),
    ...(rawSurface === "auto" || rawSurface === "tern" || rawSurface === "antigravity" || rawSurface === "cmux" || rawSurface === "iterm2"
      ? { surface: rawSurface }
      : {}),
    ...(typeof body.cwd === "string" && body.cwd.trim() ? { cwd: body.cwd.trim() } : {}),
    ...(typeof body.runtime === "string" && body.runtime.trim() ? { runtime: body.runtime.trim() } : {}),
  });
  const status = outcome.ok
    ? 200
    : outcome.error === "live_blocked_window_not_found" || outcome.error === "live_window_not_found" || outcome.error === "cannot_resume_blocked_session"
      ? 409
      : outcome.error === "no_terminal_binding_found" || outcome.error === "no_live_window_found"
        ? 404
        : 502;
  return jsonRes(outcome, status);
}

export function handleTopicsList(req: Request, url: URL, deps: WorkRouteDeps): Response {
  const session = verifyOperatorSession(req, deps.auth);
  if (!session.ok) return jsonRes({ ok: false, error: "unauthorized", reason: session.reason }, 401);

  const repo = createWorkRepo(deps);
  const works = repo.listWorks();
  const executionFabric = repo.getExecutionFabric();

  if (!tableExists(deps.db, "personal_memory_docs")) {
    const requestedWorkId = url.searchParams.get("topicId")?.trim() || url.searchParams.get("workId")?.trim() || null;
    const activeWork = (requestedWorkId ? works.find((w) => w.id === requestedWorkId) : null) ?? works[0] ?? null;
    const workDetail = activeWork ? repo.getWorkDetail(activeWork.id) : null;
    return jsonRes(
      {
        ok: true,
        topics: [],
        activeTopicId: activeWork?.id ?? null,
        timeline: workDetail?.timeline ?? [],
        evidence: null,
        works,
        activeWorkId: activeWork?.id ?? null,
        workDetail,
        executionFabric,
      },
      200,
    );
  }
  const store = new ProactiveStore(deps.stateDir ?? join(homedir(), ".overload"), { db: deps.db });
  const service = new PersonalTopicService(store);
  const topics = service.listTopics();
  const requestedId = url.searchParams.get("topicId")?.trim() || url.searchParams.get("workId")?.trim() || null;
  const activeTopic = (requestedId ? topics.find((t) => t.id === requestedId) : null) ?? topics[0] ?? null;
  const activeTopicId = activeTopic?.id ?? works[0]?.id ?? null;

  const timeline: Array<Record<string, unknown>> = [];
  if (activeTopic && tableExists(deps.db, "proactive_events")) {
    const detail = service.getTopicDetail(activeTopic.id);
    const entityIds = Array.from(
      new Set(
        [activeTopic.id, detail?.topic.currentTaskId, ...(detail?.topic.previousTaskIds ?? [])].filter(
          (id): id is string => Boolean(id),
        ),
      ),
    );
    if (entityIds.length > 0) {
      const placeholders = entityIds.map(() => "?").join(",");
      const events = deps.db.query<Record<string, unknown>, SQLQueryBindings[]>(
        `SELECT kind, message, entity_id, created_at FROM proactive_events WHERE entity_id IN (${placeholders}) ORDER BY created_at DESC, id DESC LIMIT 30`,
      ).all(...entityIds);
      for (const ev of events) {
        timeline.push({
          kind: String(ev.kind || "progress"),
          body: String(ev.message || ""),
          at: ev.created_at ? String(ev.created_at) : undefined,
        });
      }
    }
  }
  const activeWorkId = (requestedId && works.some((w) => w.id === requestedId) ? requestedId : activeTopic?.id ?? works[0]?.id) ?? null;
  const effectiveActiveTopicId = activeTopic?.id ?? activeWorkId;
  const workDetail = activeWorkId ? repo.getWorkDetail(activeWorkId) : null;
  return jsonRes(
    {
      ok: true,
      topics,
      activeTopicId: effectiveActiveTopicId,
      timeline: timeline.length > 0 ? timeline : (workDetail?.timeline ?? []),
      evidence: null,
      works,
      activeWorkId,
      workDetail,
      executionFabric,
    },
    200,
  );
}

export async function handleTopicContinue(req: Request, topicId: string, deps: WorkRouteDeps): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, deps.auth);
  if (!auth.ok) return auth.response;
  const body = (await readJsonObject(req)) ?? {};

  const store = new ProactiveStore(deps.stateDir ?? join(homedir(), ".overload"), { db: deps.db });
  const service = new PersonalTopicService(store);
  const detail = service.getTopicDetail(topicId);
  if (!detail) return jsonRes({ ok: false, error: "topic_not_found", topicId }, 404);
  if (!detail.topic.allowAgentWrites) {
    return jsonRes({ ok: false, error: "topic_write_locked", topicId }, 403);
  }

  const prompt = typeof body.prompt === "string" && body.prompt.trim()
    ? body.prompt.trim()
    : `Continue topic ${detail.topic.title}`;
  const invocationId = typeof body.invocationId === "string" && body.invocationId.trim()
    ? body.invocationId.trim()
    : `web-continue-${topicId}-${Date.now()}`;

  const result = service.startTopic({ topicId, task: prompt, invocationId });
  if (result.status === "refused") {
    return jsonRes({ ok: false, error: result.reason, topicId }, result.reason === "archived" ? 403 : 400);
  }
  deps.publishEvent?.("topic_continued", { topicId, taskId: result.taskId });
  return jsonRes({ ok: true, ...result }, 200);
}

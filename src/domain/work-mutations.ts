import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  createWork as createControlWork,
  getWork as getControlWork,
  promoteWork,
  redirectWork,
  reviseContract,
} from "../control/work-store";
import type { Contract } from "../control/types";
import { markWorkNoteVerified, PersonalMemoryStore } from "../personal-agent/memory";
import { ensurePersonalAgentSchema } from "../personal-agent/schema";
import { archiveTopicWithWriteLock, PersonalTopicService } from "../personal-agent/topics";
import { ProactiveStore } from "../proactive/store";
import { tableExists } from "../shared/sqlite-helpers";
import { findPlanOverlaps, type PlanOverlapMatch } from "./plan-overlap";
import type { UnifiedWorkDetail } from "./types";

export interface WorkMutationContext {
  readonly db: Database;
  readonly stateDir: string;
  readonly nowIso: () => string;
  readonly getWorkDetail: (id: string) => UnifiedWorkDetail | null;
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

function slugifyId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  const suffix = createHash("sha256").update(`${title}:${randomUUID()}`).digest("hex").slice(0, 6);
  return `${slug || "work"}-${suffix}`;
}

export function createUnifiedWork(
  ctx: WorkMutationContext,
  input: CreateUnifiedWorkInput,
): { ok: true; workId: string; taskId?: string; overlapWarnings?: readonly PlanOverlapMatch[] } | { ok: false; error: string } {
  const title = String(input.title || "").trim();
  if (!title || title.length > 80 || /[\r\n]/.test(title)) {
    return { ok: false, error: "invalid_title" };
  }
  const overlapWarnings = findPlanOverlaps(ctx.db, { title, limit: 3 });
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  const invocationId = input.invocationId?.trim() || `work-create-${Date.now()}-${randomUUID().slice(0, 6)}`;
  const nowIso = ctx.nowIso();
  const nowMs = Date.now();

  if (input.kind === "work") {
    const created = createControlWork(
      ctx.db,
      { title, source: input.source || "web", candidate: input.candidate ?? false },
      nowMs,
    );
    return { ok: true, workId: created.work_id, ...(overlapWarnings.length > 0 ? { overlapWarnings } : {}) };
  }

  ensurePersonalAgentSchema(ctx.db);
  const store = new ProactiveStore(ctx.stateDir, { db: ctx.db });
  if (prompt) {
    const started = new PersonalTopicService(store).startTopic({ title, task: prompt, invocationId });
    if (started.status === "refused") return { ok: false, error: started.reason };
    if (tableExists(ctx.db, "control_works") && !getControlWork(ctx.db, started.topicId)) {
      try {
        createControlWork(
          ctx.db,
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
    return {
      ok: true,
      workId: started.topicId,
      taskId: started.taskId,
      ...(overlapWarnings.length > 0 ? { overlapWarnings } : {}),
    };
  }

  const workId = slugifyId(title);
  new PersonalMemoryStore(ctx.db).create("topics", workId, { title }, nowIso);
  ctx.db
    .query(
      "INSERT OR IGNORE INTO personal_topics(topic_id,title,current_task_id,previous_task_ids,last_invocation_id,feishu_root_om_id,feishu_omt_id,allow_agent_writes,created_at,updated_at) VALUES(?,?,NULL,'[]',NULL,NULL,NULL,1,?,?)",
    )
    .run(workId, title, nowIso, nowIso);
  if (tableExists(ctx.db, "control_works") && !getControlWork(ctx.db, workId)) {
    try {
      createControlWork(
        ctx.db,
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
  return { ok: true, workId, ...(overlapWarnings.length > 0 ? { overlapWarnings } : {}) };
}

export function continueUnifiedWork(
  ctx: WorkMutationContext,
  workId: string,
  input: { readonly prompt?: string; readonly invocationId?: string },
): ContinueUnifiedWorkResult {
  const detail = ctx.getWorkDetail(workId);
  if (!detail) return { ok: false, workId, error: "work_not_found", status: 404 };
  if (!detail.work.allowAgentWrites || detail.work.archived) {
    return { ok: false, workId, error: "work_write_locked", status: 403 };
  }

  const prompt = input.prompt?.trim() || `Continue ${detail.work.title}`;
  const invocationId = input.invocationId?.trim() || `web-continue-${workId}-${Date.now()}`;
  const store = new ProactiveStore(ctx.stateDir, { db: ctx.db });

  if (detail.work.topicId) {
    const result = new PersonalTopicService(store).startTopic({ topicId: detail.work.topicId, task: prompt, invocationId });
    if (result.status === "refused") {
      return { ok: false, workId, error: result.reason, status: result.reason === "archived" ? 403 : 400 };
    }
    return { ok: true, workId, taskId: result.taskId, duplicate: result.duplicate };
  }

  const task = store.createTask({
    title: `[Work: ${detail.work.title}] ${prompt.slice(0, 80)}`,
    description: prompt,
    category: "general",
    priority: 2,
    level: 2,
    parentId: workId,
    dedupeKey: `work-continue:${invocationId}`,
  });
  if (tableExists(ctx.db, "proactive_events")) {
    try {
      ctx.db
        .query("INSERT INTO proactive_events(id, kind, message, entity_id, data, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(
          `evt-work-${Date.now()}-${randomUUID().slice(0, 6)}`,
          "progress",
          prompt,
          workId,
          JSON.stringify({ workId, taskId: task.id }),
          ctx.nowIso(),
        );
    } catch {}
  }
  return { ok: true, workId, taskId: task.id };
}

export function archiveUnifiedWork(
  ctx: WorkMutationContext,
  workId: string,
  verifiedBy = "owner",
): { ok: true; workId: string; allowAgentWrites: false; verifiedAt?: string } | { ok: false; error: string; status: number } {
  const detail = ctx.getWorkDetail(workId);
  if (!detail) return { ok: false, error: "work_not_found", status: 404 };

  const nowIso = ctx.nowIso();
  let verifiedAt: string | undefined;
  if (detail.work.topicId) {
    archiveTopicWithWriteLock(ctx.db, { topicId: detail.work.topicId, archived: true, nowIso });
    if (markWorkNoteVerified(ctx.db, detail.work.topicId, verifiedBy, nowIso)) {
      verifiedAt = nowIso;
    }
  }
  if (tableExists(ctx.db, "control_works")) {
    const cw = getControlWork(ctx.db, workId);
    if (cw && cw.state !== "completed") {
      ctx.db.query("UPDATE control_works SET state='completed', updated_at=? WHERE work_id=?").run(Date.now(), workId);
    }
  }
  return { ok: true, workId, allowAgentWrites: false, ...(verifiedAt ? { verifiedAt } : {}) };
}

export function stopUnifiedWork(
  ctx: WorkMutationContext,
  workId: string,
  reason = "Stopped from unified workbench",
): { ok: true; workId: string; state: string } | { ok: false; error: string; status: number } {
  const detail = ctx.getWorkDetail(workId);
  if (!detail) return { ok: false, error: "work_not_found", status: 404 };

  if (tableExists(ctx.db, "control_works")) {
    const cw = getControlWork(ctx.db, workId);
    if (cw && cw.state !== "stopped") {
      redirectWork(ctx.db, workId, cw.revision, {
        action: "stop",
        reason: reason.trim() || "Stopped from unified workbench",
        affected_work_ids: [workId],
      });
    }
  }
  if (detail.work.topicId) {
    archiveTopicWithWriteLock(ctx.db, { topicId: detail.work.topicId, archived: true, nowIso: ctx.nowIso() });
  }
  return { ok: true, workId, state: "stopped" };
}

export function reviseUnifiedWorkContract(
  ctx: WorkMutationContext,
  workId: string,
  input: {
    readonly expectedRevision?: number;
    readonly objective: string;
    readonly decisionOwner: string;
    readonly allowedEffects?: readonly string[];
    readonly nonGoals?: readonly string[];
    readonly stopCondition?: string;
    readonly cwd?: string;
    readonly reason?: string;
  },
): { ok: true; workId: string; revision: number; state: string; contract: Contract } | { ok: false; error: string; status: number } {
  const detail = ctx.getWorkDetail(workId);
  if (!detail) return { ok: false, error: "work_not_found", status: 404 };
  if (detail.work.archived || !detail.work.allowAgentWrites) {
    return { ok: false, error: "work_write_locked", status: 403 };
  }
  const objective = String(input.objective || "").trim();
  const decisionOwner = String(input.decisionOwner || "").trim();
  if (!objective || !decisionOwner) {
    return { ok: false, error: "objective_and_owner_required", status: 400 };
  }
  const reason = String(input.reason || "Updated contract from unified workbench").trim();
  const existingContract = detail.contract;
  const stopConditions = input.stopCondition?.trim()
    ? [{ id: "stop-1", kind: "judgment" as const, description: input.stopCondition.trim() }]
    : existingContract?.stop_conditions?.length
      ? existingContract.stop_conditions
      : [{ id: "owner-stop", kind: "judgment" as const, description: "责任人要求暂停或终止" }];

  const contract: Contract = {
    objective,
    acceptance: existingContract?.acceptance?.length
      ? existingContract.acceptance
      : [{ id: "acc-1", kind: "human", description: "责任人确认达成目标" }],
    non_goals: input.nonGoals ? [...input.nonGoals] : existingContract?.non_goals ?? [],
    scope: {
      ...(existingContract?.scope ?? {}),
      ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
      ...(input.allowedEffects ? { allowed_effects: [...input.allowedEffects] } : {}),
    },
    budget: existingContract?.budget ?? {},
    stop_conditions: stopConditions,
    decision_owner: decisionOwner,
  };

  try {
    const existingCw = tableExists(ctx.db, "control_works") ? getControlWork(ctx.db, workId) : null;
    if (!existingCw) {
      const created = createControlWork(ctx.db, {
        work_id: workId,
        title: detail.work.title,
        source: detail.work.kind === "topic" ? "workstream" : "web",
        source_id: `workstream:${workId}`,
        contract,
      });
      return { ok: true, workId, revision: created.revision, state: created.state, contract };
    }
    const expRev = typeof input.expectedRevision === "number" && input.expectedRevision >= 1
      ? input.expectedRevision
      : existingCw.revision;
    const updated = existingCw.state === "candidate"
      ? promoteWork(ctx.db, workId, expRev, contract, reason)
      : reviseContract(ctx.db, workId, expRev, contract, reason);
    return { ok: true, workId, revision: updated.revision, state: updated.state, contract };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "contract_revision_failed";
    const status = msg.includes("stale") || msg.includes("conflict") ? 409 : 400;
    return { ok: false, error: msg, status };
  }
}

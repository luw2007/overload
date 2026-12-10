import type { Database, SQLQueryBindings } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  deliverOutcomeReturnPath,
  type ChannelDeliveryDispatchDeps,
  type OutcomeReturnDeliveryInput,
  type OutcomeReturnDeliveryResult,
} from "../adapters/outcome-return";
import type { ProactiveStore } from "../proactive/store";
import type { Task } from "../proactive/types";
import { ProactiveClaimStore } from "./claims";
import { ensurePersonalAgentSchema } from "./schema";
import { PersonalTopicService } from "./topics";

export interface DeliveredOutcome {
  readonly outcomeKey: string;
  readonly topicId?: string;
  readonly taskId: string;
  readonly runId?: string;
  readonly status: string;
  readonly summary: string;
  readonly artifact?: string;
  readonly deliveredAt: string;
}

export interface CoordinatorEvent {
  readonly id: string;
  readonly kind: string;
  readonly topicId?: string;
  readonly taskId?: string;
  readonly title: string;
  readonly body: string;
  readonly metadata: Record<string, unknown>;
  readonly acknowledged: boolean;
  readonly createdAt: string;
}

interface OutcomeRow {
  outcome_key: string;
  topic_id: string | null;
  task_id: string;
  run_id: string | null;
  status: string;
  summary: string;
  artifact: string | null;
  delivered_at: string;
}

interface CoordEventRow {
  id: string;
  kind: string;
  topic_id: string | null;
  task_id: string | null;
  title: string;
  body: string;
  metadata: string;
  acknowledged: number;
  created_at: string;
}

/**
 * Idempotent Outcome Return Path inspired by `diggerhq/openmuse/src/lib/return-path`:
 * Watches settled proactive/topic worker tasks, claims `outcome/<taskId>/<runId>` once,
 * and delivers a concise structured report to the Coordinator event stream so completed,
 * failed, or blocked work automatically flows back to the owner without duplicate noise.
 */
export class OutcomeReturnPath {
  private readonly db: Database;
  private readonly claims: ProactiveClaimStore;
  private readonly topics: PersonalTopicService;

  constructor(private readonly store: ProactiveStore) {
    this.db = store.database;
    ensurePersonalAgentSchema(this.db);
    this.claims = new ProactiveClaimStore(this.db);
    this.topics = new PersonalTopicService(store);
  }

  reconcile(now = Date.now()): DeliveredOutcome[] {
    const delivered: DeliveredOutcome[] = [];
    const pendingRows = this.db
      .query<
        {
          id: string;
          title: string;
          status: Task["status"];
          error: string | null;
          artifact: string | null;
          latest_run_id: string | null;
        },
        SQLQueryBindings[]
      >(
        `WITH terminal AS (
           SELECT
             t.id,
             t.title,
             t.status,
             t.error,
             t.artifact,
             t.priority,
             t.created_at,
             (SELECT r.id FROM proactive_runs r WHERE r.task_id = t.id ORDER BY r.started_at DESC LIMIT 1) AS latest_run_id
           FROM proactive_tasks t
           WHERE t.status IN ('done', 'failed', 'blocked', 'cancelled')
         )
         SELECT
           terminal.id,
           terminal.title,
           terminal.status,
           terminal.error,
           terminal.artifact,
           terminal.latest_run_id
         FROM terminal
         LEFT JOIN personal_outcomes o
           ON o.outcome_key = 'outcome/' || terminal.id || '/' || COALESCE(terminal.latest_run_id, 'state:' || terminal.status)
         WHERE o.outcome_key IS NULL
         ORDER BY terminal.priority ASC, terminal.created_at ASC`,
      )
      .all();

    for (const row of pendingRows) {
      const latestRunId = row.latest_run_id ?? undefined;
      const runKey = latestRunId ?? `state:${row.status}`;
      const outcomeKey = `outcome/${row.id}/${runKey}`;
      const topicBinding = this.topics.topicForTask(row.id);

      const outcome = this.store.atomic(() => {
        const claimId = randomUUID();
        if (!this.claims.tryClaim("topic_outcome", outcomeKey, claimId, "return_path", now)) {
          return null;
        }
        const nowIso = new Date(now).toISOString();
        const summary =
          row.status === "done"
            ? (row.artifact ? `已完成并生成产物：${row.artifact}` : "已完成")
            : row.error || `任务终态：${row.status}`;

        this.db
          .query(
            "INSERT OR IGNORE INTO personal_outcomes(outcome_key,topic_id,task_id,run_id,status,summary,artifact,delivered_at) VALUES(?,?,?,?,?,?,?,?)",
          )
          .run(
            outcomeKey,
            topicBinding?.topicId ?? null,
            row.id,
            latestRunId ?? null,
            row.status,
            summary,
            row.artifact ?? null,
            nowIso,
          );

        const title = topicBinding
          ? `[Topic 回流 · ${row.status}] ${topicBinding.title}`
          : `[任务回流 · ${row.status}] ${row.title}`;
        const body = [
          topicBinding ? `Topic: ${topicBinding.title} (${topicBinding.topicId})` : `Task: ${row.title}`,
          `状态: ${row.status}`,
          `结论: ${summary}`,
          row.artifact ? `产物: ${row.artifact}` : "",
        ]
          .filter(Boolean)
          .join("\n");

        this.recordCoordinatorEvent({
          kind: "topic_outcome",
          topicId: topicBinding?.topicId,
          taskId: row.id,
          title,
          body,
          metadata: {
            outcomeKey,
            runId: latestRunId ?? null,
            status: row.status,
            artifact: row.artifact ?? null,
          },
          nowIso,
        });

        this.store.addEvent("outcome_delivered", title, row.id, {
          outcomeKey,
          topicId: topicBinding?.topicId ?? null,
          status: row.status,
        });

        return {
          outcomeKey,
          topicId: topicBinding?.topicId,
          taskId: row.id,
          runId: latestRunId,
          status: row.status,
          summary,
          artifact: row.artifact ?? undefined,
          deliveredAt: nowIso,
        } satisfies DeliveredOutcome;
      });

      if (outcome) delivered.push(outcome);
    }

    return delivered;
  }

  recordCoordinatorEvent(input: {
    kind: string;
    topicId?: string;
    taskId?: string;
    title: string;
    body: string;
    metadata?: Record<string, unknown>;
    nowIso?: string;
  }): CoordinatorEvent {
    const id = randomUUID();
    const createdAt = input.nowIso ?? new Date().toISOString();
    const metadata = input.metadata ?? {};
    this.db
      .query(
        "INSERT INTO personal_coordinator_events(id,kind,topic_id,task_id,title,body,metadata,acknowledged,created_at) VALUES(?,?,?,?,?,?,?,0,?)",
      )
      .run(
        id,
        input.kind,
        input.topicId ?? null,
        input.taskId ?? null,
        input.title,
        input.body,
        JSON.stringify(metadata),
        createdAt,
      );
    return {
      id,
      kind: input.kind,
      topicId: input.topicId,
      taskId: input.taskId,
      title: input.title,
      body: input.body,
      metadata,
      acknowledged: false,
      createdAt,
    };
  }

  listOutcomes(limit = 50): DeliveredOutcome[] {
    return this.db
      .query<OutcomeRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_outcomes ORDER BY delivered_at DESC LIMIT ?",
      )
      .all(Math.max(1, Math.min(limit, 500)))
      .map(r => ({
        outcomeKey: r.outcome_key,
        topicId: r.topic_id ?? undefined,
        taskId: r.task_id,
        runId: r.run_id ?? undefined,
        status: r.status,
        summary: r.summary,
        artifact: r.artifact ?? undefined,
        deliveredAt: r.delivered_at,
      }));
  }

  listCoordinatorEvents(limit = 50): CoordinatorEvent[] {
    return this.db
      .query<CoordEventRow, SQLQueryBindings[]>(
        "SELECT * FROM personal_coordinator_events ORDER BY created_at DESC LIMIT ?",
      )
      .all(Math.max(1, Math.min(limit, 500)))
      .map(r => {
        let meta: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(r.metadata);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed;
        } catch {}
        return {
          id: r.id,
          kind: r.kind,
          topicId: r.topic_id ?? undefined,
          taskId: r.task_id ?? undefined,
          title: r.title,
          body: r.body,
          metadata: meta,
          acknowledged: r.acknowledged === 1,
          createdAt: r.created_at,
        };
      });
  }

  acknowledgeCoordinatorEvent(id: string): boolean {
    const res = this.db
      .query("UPDATE personal_coordinator_events SET acknowledged=1 WHERE id=?")
      .run(id);
    return res.changes > 0;
  }

  acknowledgeAllCoordinatorEvents(): number {
    return this.db
      .query("UPDATE personal_coordinator_events SET acknowledged=1 WHERE acknowledged=0")
      .run().changes;
  }

  async deliverChannelOutcomes(
    outcomes: readonly DeliveredOutcome[],
    deps: ChannelDeliveryDispatchDeps,
    resolveRoute: (
      outcome: DeliveredOutcome,
    ) => Omit<
      OutcomeReturnDeliveryInput,
      "topicId" | "runId" | "outcomeId" | "title" | "status" | "conclusionLines"
    > | null,
  ): Promise<OutcomeReturnDeliveryResult[]> {
    const results: OutcomeReturnDeliveryResult[] = [];
    for (const outcome of outcomes) {
      if (!outcome.topicId) continue;
      const route = resolveRoute(outcome);
      if (!route) continue;
      const topic = this.topics.getTopicDetail(outcome.topicId)?.topic;
      const runId = outcome.runId ?? outcome.taskId;
      const status =
        outcome.status === "failed" || outcome.status === "cancelled"
          ? "failed"
          : outcome.status === "blocked"
            ? "partial"
            : "succeeded";
      results.push(
        await deliverOutcomeReturnPath(
          {
            ...route,
            topicId: outcome.topicId,
            runId,
            outcomeId: outcome.outcomeKey,
            title: topic?.title ?? outcome.topicId,
            status,
            conclusionLines: [outcome.summary],
          },
          deps,
        ),
      );
    }
    return results;
  }
}

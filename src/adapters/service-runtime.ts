import { Database } from "bun:sqlite";
import { createWork, getAttention, getWork, upsertAttention } from "../control/store";
import { FREEFORM_OPTION, observeAndProjectReceiptEffect, registerTarget } from "../decision-bot/mailbox";
import { dropSessionSecret, endGrantsForSession } from "../decision-bot/permission-grants";
import { classifyStaleSessionRecovery } from "../personal-agent/session-recovery";
import { recordProgressActivity, recordProgressOutput } from "./progress";
import { enqueueDelivery, type Conversation, type StoredTurn } from "./store";
import type { ChannelAddress, RuntimeEvent, SessionHandle, SessionReference } from "./types";

function hasHealthyStreamingCard(db: Database, turnId: string): boolean {
  return Boolean(
    db
      .query("SELECT 1 FROM channel_progress WHERE turn_id=? AND create_state='sent' AND degraded=0")
      .get(turnId),
  );
}

export function recordRuntimeEventOp(
  db: Database,
  silentTurn: ((turnId: string) => boolean) | undefined,
  clock: () => number,
  conversationId: string,
  event: RuntimeEvent,
  streamingProgressChannel?: (instanceId: string) => boolean,
): void {
  db
    .transaction(() => {
      const c = db
        .query("SELECT * FROM conversations WHERE id=?")
        .get(conversationId) as Conversation | null;
      if (!c) return;
      const reference = JSON.parse(c.session_reference ?? "null") as SessionReference | null;
      if (reference?.sessionId !== event.sessionId)
        throw new Error("runtime_session_mismatch");
      if (
        !db.run(
          "INSERT OR IGNORE INTO channel_runtime_events VALUES(?,?,?)",
          [event.eventId, event.sessionId, JSON.stringify(event)],
        ).changes
      )
        return;
      if (!event.turnId) return;
      const turn = db
        .query("SELECT * FROM conversation_turns WHERE id=? AND conversation_id=?")
        .get(event.turnId, c.id) as StoredTurn | null;
      if (!turn) throw new Error("runtime_turn_mismatch");
      const activityAt = clock();
      if (event.kind === "tool_started" || event.kind === "tool_finished") {
        db.run("UPDATE conversation_turns SET last_activity_at=? WHERE id=?", [activityAt, turn.id]);
        recordProgressActivity(db, event, activityAt);
        return;
      }
      if (turn.state === "cancelling" && event.kind === "blocked") return;
      const isFormMethod =
        event.requestMethod === "input" ||
        event.requestMethod === "editor" ||
        Boolean(event.formFields?.length);
      if (event.kind === "blocked" && event.requestId && (event.options?.length || isFormMethod)) {
        const options = event.options?.length ? event.options : [FREEFORM_OPTION];
        let work = c.work_id ? getWork(db, c.work_id) : null;
        if (!work) {
          work = createWork(db, {
            title: turn.text.slice(0, 120),
            source: "channel",
            source_id: c.id,
            contract: {
              objective: turn.text,
              acceptance: [
                {
                  id: "owner",
                  kind: "human",
                  description: "Operator reviews returned execution evidence",
                },
              ],
              non_goals: [],
              scope: { cwd: reference.cwd },
              budget: {},
              stop_conditions: [
                {
                  id: "approval",
                  kind: "judgment",
                  description: "Runtime requests human approval",
                },
              ],
              decision_owner: c.owner_id,
            },
          });
          db.run("UPDATE conversations SET work_id=? WHERE id=?", [work.work_id, c.id]);
        }
        const itemId = "runtime:" + event.sessionId + ":" + event.requestId;
        const expiresAt = event.expiresAt ?? Date.now() + 86400000;
        const target = registerTarget(db, {
          consumerOwner: "extension",
          approvalId: itemId,
          question: event.text ?? "Runtime requires a decision",
          options,
          effect: "runtime-native-answer",
          scope: { cwd: reference.cwd, gate: "native" },
          evidence: {
            request_id: event.requestId,
            session_id: event.sessionId,
            turn_id: turn.id,
            ...(event.requestMethod ? { request_method: event.requestMethod } : {}),
            ...(event.formFields?.length ? { form_fields: event.formFields } : {}),
          },
          expiresAt,
          workId: work.work_id,
          contractRevision: work.revision,
          decisionMode: "human_only",
          toolCallId: event.requestId,
          attemptId: turn.id,
        });
        upsertAttention(db, {
          item_id: itemId,
          work_id: work.work_id,
          state: "open",
          effect_state: "not_started",
          urgency: "now",
          conclusion: event.text ?? "Runtime requires a decision",
          trigger: "Runtime native request",
          impact: "Execution is held in the original session.",
          recommendation: null,
          options,
          owner: c.owner_id,
          expires_at: expiresAt,
          source_link: null,
          approval_id: itemId,
          consumer_owner: "extension",
          contract_revision: work.revision,
          decision_mode: "human_only",
          evidence: {
            session_id: event.sessionId,
            turn_id: turn.id,
            request_id: event.requestId,
            target_version: target.targetVersion,
            ...(event.requestMethod ? { request_method: event.requestMethod } : {}),
            ...(event.formFields?.length ? { form_fields: event.formFields } : {}),
          },
        });
        db.run(
          "INSERT OR IGNORE INTO runtime_decisions(item_id,conversation_id,turn_id,request_id) VALUES(?,?,?,?)",
          [itemId, c.id, turn.id, event.requestId],
        );
        db.run(
          "INSERT OR IGNORE INTO channel_card_bindings(item_id,conversation_id) VALUES(?,?)",
          [itemId, c.id],
        );
        db.run("UPDATE conversation_turns SET state='blocked',last_activity_at=? WHERE id=?", [activityAt, turn.id]);
        return;
      }
      if (event.kind === "output") {
        db.run(
          "UPDATE conversation_turns SET output=COALESCE(output,'')||?,last_activity_at=? WHERE id=?",
          [event.text ?? "", activityAt, turn.id],
        );
        const address = JSON.parse(c.address) as ChannelAddress;
        if (streamingProgressChannel?.(address.instanceId)) {
          recordProgressOutput(db, turn.id, clock());
        }
        return;
      }
      if (["completed", "failed", "unknown", "blocked"].includes(event.kind)) {
        const gateBlocked = turn.state === "blocked" && event.kind === "completed";
        const state =
          turn.state === "cancelling" || event.kind === "blocked"
            ? "unknown"
            : event.kind;
        const eventText = typeof event.text === "string" && event.text.trim().length > 0 ? event.text : undefined;
        const existingOutput = typeof turn.output === "string" && turn.output.length > 0 ? turn.output : undefined;
        const preserveStreamed =
          existingOutput !== undefined &&
          (gateBlocked ||
            (eventText !== undefined &&
              state === "completed" &&
              eventText.length < existingOutput.length &&
              existingOutput.includes(eventText)));
        const finalText =
          turn.state === "cancelling"
            ? "运行时已返回终态；取消前及后台副作用未确认，现场保持隔离。"
            : preserveStreamed
              ? existingOutput!
              : (eventText ??
                  existingOutput ??
                  (state === "completed"
                    ? "本轮已结束。"
                    : state === "unknown"
                      ? "结果未知，保留现场，不自动重跑。"
                      : (event.reason ?? "执行失败")));
        db.run(
          "UPDATE conversation_turns SET state=?,output=?,reason=?,reaction_state=CASE WHEN received_reaction_id IS NULL THEN reaction_state ELSE 'done_pending' END WHERE id=? AND state NOT IN ('completed','failed')",
          [
            state,
            finalText,
            turn.state === "cancelling"
              ? "cancelled_effects_unconfirmed"
              : (event.reason ?? null),
            turn.id,
          ],
        );
        const address = JSON.parse(c.address) as ChannelAddress;
        const coveredByStream =
          Boolean(streamingProgressChannel?.(address.instanceId)) &&
          hasHealthyStreamingCard(db, turn.id);
        if (
          !gateBlocked &&
          !coveredByStream &&
          (state !== "completed" || !silentTurn?.(turn.id))
        )
          enqueueDelivery(
            db,
            c.id,
            "result:" + turn.id + ":" + state,
            address,
            finalText,
            {
              replyTo: turn.source_message_id ?? undefined,
              importance: "important",
              terminal: true,
            },
          );
      }
      if (
        event.kind === "completed" ||
        event.kind === "failed" ||
        event.kind === "unknown"
      ) {
        db.run(
          "UPDATE approval_channel_bindings SET state='closed' WHERE turn_id=? AND state='active'",
          [turn.id],
        );
        if (turn.state === "cancelling") {
          const pending = db
            .query("SELECT item_id FROM runtime_decisions WHERE turn_id=?")
            .all(turn.id) as { item_id: string }[];
          for (const row of pending) {
            const item = getAttention(db, row.item_id);
            if (!item) continue;
            const {
              revision,
              created_at,
              updated_at,
              defer_until,
              acknowledged_at,
              ...values
            } = item;
            upsertAttention(db, {
              ...values,
              expected_revision: revision,
              state: "open",
              effect_state: "unknown",
              conclusion: "取消运行；副作用尚未确认",
              evidence: {
                ...item.evidence,
                runtime_event: event.eventId,
                cancellation_requested: true,
              },
            });
          }
        }
        if (turn.state === "cancelling") return;
        const decisions = db
          .query("SELECT * FROM runtime_decisions WHERE turn_id=? AND receipt_id IS NOT NULL")
          .all(turn.id) as {
          item_id: string;
          receipt_id: string;
          request_id: string;
        }[];
        for (const decision of decisions) {
          const item = getAttention(db, decision.item_id);
          if (
            !item ||
            item.effect_state === "succeeded" ||
            item.effect_state === "failed"
          )
            continue;
          const observation = {
            receiptId: decision.receipt_id,
            toolCallId: decision.request_id,
            attemptId: turn.id,
            state: event.kind === "completed" ? "succeeded" : event.kind === "failed" ? "failed" : "unknown",
            evidence: {
              runtime_event: event.eventId,
              text: event.text ?? turn.output,
            },
            observedAt: Date.now(),
          } as const;
          if (!observeAndProjectReceiptEffect(db, observation))
            throw new Error(`runtime effect observation rejected: ${decision.request_id}`);
        }
      }
    })
    .immediate();
}

export function finalizeLostRuntimeOp(
  db: Database,
  handles: Map<string, SessionHandle>,
  token: string,
  conversationId: string,
  expectedSessionId: string | null,
  reason: string,
  fromStart = false,
  streamingProgressChannel?: (instanceId: string) => boolean,
): void {
  const now = Date.now();
  db
    .transaction(() => {
      const c = db
        .query("SELECT * FROM conversations WHERE id=?")
        .get(conversationId) as Conversation | null;
      if (!c) return;
      const currentReference: unknown = c.session_reference ? JSON.parse(c.session_reference) : null;
      const currentId =
        currentReference &&
        typeof currentReference === "object" &&
        "sessionId" in currentReference &&
        typeof currentReference.sessionId === "string"
          ? currentReference.sessionId
          : null;
      if (currentId !== expectedSessionId) return;
      if (expectedSessionId) {
        endGrantsForSession(db, expectedSessionId, "runtime_lost");
        dropSessionSecret(db, expectedSessionId);
      }
      handles.delete(conversationId);
      if (expectedSessionId) {
        const lease = db
          .query("SELECT owner_token,expires_at FROM runtime_ownership WHERE session_id=?")
          .get(expectedSessionId) as { owner_token: string; expires_at: number } | null;
        if (fromStart) {
          if (lease && lease.expires_at > now) return;
        } else {
          if (!lease || lease.owner_token !== token) return;
          if (lease.expires_at <= now) return;
        }
      }
      const toolStepCount = expectedSessionId
        ? ((db
            .query(
              "SELECT COUNT(*) AS n FROM channel_runtime_events WHERE session_id=? AND json_extract(payload,'$.kind') IN ('tool_started','tool_finished')",
            )
            .get(expectedSessionId) as { n: number } | null)?.n ?? 0)
        : 0;
      const turns = db
        .query(
          "SELECT * FROM conversation_turns WHERE conversation_id=? AND state IN ('submitting','running','cancelling')",
        )
        .all(conversationId) as StoredTurn[];
      for (const turn of turns) {
        const recovery = classifyStaleSessionRecovery(
          {
            sessionId: expectedSessionId ?? conversationId,
            taskId: turn.id,
            status: "running",
            toolStepCount,
            lastActivityAtMs: turn.created_at,
          },
          Math.max(0, now - turn.created_at),
        );
        const finalReason = turn.state === "cancelling" ? "cancelled_effects_unconfirmed" : reason;
        const finalText =
          turn.state === "cancelling"
            ? "运行时已返回终态；取消前及后台副作用未确认，现场保持隔离。"
            : "结果未知，保留现场，不自动重跑。";
        db.run(
          "UPDATE conversation_turns SET state='unknown',output=?,reason=?,reaction_state=CASE WHEN received_reaction_id IS NULL THEN reaction_state ELSE 'done_pending' END WHERE id=? AND state IN ('submitting','running','cancelling')",
          [finalText, finalReason, turn.id],
        );
        const address = JSON.parse(c.address) as ChannelAddress;
        const coveredByStream =
          Boolean(streamingProgressChannel?.(address.instanceId)) &&
          hasHealthyStreamingCard(db, turn.id);
        if (!coveredByStream) {
          enqueueDelivery(
            db,
            c.id,
            "result:" + turn.id + ":unknown",
            address,
            finalText,
            {
              replyTo: turn.source_message_id ?? undefined,
              importance: "important",
              terminal: true,
            },
          );
        }
        db.run(
          "UPDATE approval_channel_bindings SET state='closed' WHERE turn_id=? AND state='active'",
          [turn.id],
        );
        const decisions = db
          .query("SELECT item_id,receipt_id,request_id FROM runtime_decisions WHERE turn_id=? AND receipt_id IS NOT NULL")
          .all(turn.id) as { item_id: string; receipt_id: string; request_id: string }[];
        for (const decision of decisions) {
          const item = getAttention(db, decision.item_id);
          if (!item || item.effect_state === "succeeded" || item.effect_state === "failed") continue;
          if (
            !observeAndProjectReceiptEffect(db, {
              receiptId: decision.receipt_id,
              toolCallId: decision.request_id + ":runtime-stream",
              attemptId: turn.id,
              state: "unknown",
              evidence: { reason: finalReason, session_id: expectedSessionId, turn_id: turn.id },
              observedAt: now,
            })
          )
            throw new Error(`runtime loss observation rejected: ${decision.request_id}`);
          const updated = getAttention(db, item.item_id)!;
          const { revision, created_at, updated_at, defer_until, acknowledged_at, ...values } = updated;
          upsertAttention(
            db,
            {
              ...values,
              expected_revision: revision,
              recommendation: `先返回原会话核实结果；不要重复提交或执行原决定。（${recovery.pole}: ${recovery.reason}）`,
            },
            now,
          );
        }
      }
    })
    .immediate();
}

import type { Database } from "bun:sqlite";
import { canonical, getTarget, type ApprovalTarget } from "../decision-bot/mailbox";
import { enqueueControlEvent, getWork, upsertAttention } from "../control/store";
import type { AttentionItem } from "../control/types";

type TargetIntent = Omit<ApprovalTarget, "targetVersion" | "evidenceHash" | "state">;
/** Compare source content, including runtime ownership; JSON key order is immaterial. */
export function targetMatchesIntent(target: ApprovalTarget | null, intent: TargetIntent): boolean {
  const content = (value: TargetIntent) => ({
    stableId: value.stableId, requestUid: value.requestUid, question: value.question, options: value.options,
    effect: value.effect, scope: value.scope, evidence: value.evidence, expiresAt: value.expiresAt,
    workId: value.workId, contractRevision: value.contractRevision, decisionMode: value.decisionMode,
    toolCallId: value.toolCallId, attemptId: value.attemptId,
  });
  return !!target && canonical(content(target)) === canonical(content(intent));
}

/** Upgrade an undecided legacy projection only when card, durable intent and live target agree.
 * Never register/reopen a target here: a missing version is not authority to replace its credential. */
export function repairAttentionTargetBinding(db: Database, item: AttentionItem | null, intent: TargetIntent,
  questionField: "trigger" | "conclusion", now: number): string | null {
  if (!item || item.evidence.target_version !== undefined || item.state !== "open" || item.effect_state !== "not_started") return null;
  const target = getTarget(db, intent.consumerOwner, intent.approvalId);
  if (!target || target.state !== "active" || target.expiresAt <= now || !targetMatchesIntent(target, intent)) return null;
  const work = getWork(db, item.work_id);
  if (!work || work.state !== "active" || work.revision !== intent.contractRevision || item.owner !== (work.contract?.decision_owner ?? "operator")) return null;
  if (item.approval_id !== intent.approvalId || item.consumer_owner !== intent.consumerOwner || item.work_id !== intent.workId
    || item.contract_revision !== intent.contractRevision || item.expires_at !== intent.expiresAt || item[questionField] !== intent.question
    || item.decision_mode !== intent.decisionMode || canonical(item.options) !== canonical(intent.options) || canonical(item.evidence) !== canonical(intent.evidence)) return null;
  const updated = upsertAttention(db, { ...item, expected_revision: item.revision,
    evidence: { ...intent.evidence, target_version: target.targetVersion } }, now);
  return enqueueControlEvent(db, { entity_id: updated.item_id, entity_version: updated.revision, kind: "attention.opened",
    work_id: updated.work_id, item_id: updated.item_id, payload: { attention: updated } }, now);
}

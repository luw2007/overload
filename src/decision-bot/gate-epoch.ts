import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { runImmediate } from "../shared/sqlite-helpers";
import {
  canonicalJsonValue,
  ensureDecisionBotSchema,
  mapReceiptRow,
  sha256Digest,
  type ConsumerOwner,
  type GateAnswerOptions,
  type GateMaterialInput,
  type GateReceiptRecord,
  type GateTargetRecord,
  type WriteGateAnswerResult,
} from "./schema";

const DISPLAY_ONLY_KEYS = new Set([
  "title",
  "task_title",
  "taskTitle",
  "summary",
  "description",
  "label",
  "subtitle",
  "note",
  "hint",
  "cardHint",
  "card_hint",
  "ui",
  "display",
  "card_id",
  "cardId",
  "message_id",
  "messageId",
  "card_message_id",
  "rendered_at",
  "renderedAt",
  "updated_at",
  "updatedAt",
  "created_at",
  "createdAt",
  "expires_at",
  "expiresAt",
  "question",
  "trigger",
  "impact",
  "recommendation",
  "status_label",
  "statusLabel",
]);

const MATERIAL_EVIDENCE_KEYS = [
  "command",
  "cmd",
  "argv",
  "args",
  "arguments",
  "input",
  "digest",
  "args_digest",
  "argsDigest",
  "param_digest",
  "paramDigest",
  "payload_digest",
  "payloadDigest",
  "payload",
  "path",
  "paths",
  "file",
  "files",
  "target",
  "target_path",
  "targetPath",
  "target_paths",
  "targetPaths",
  "cwd",
  "repo",
  "worktree",
  "root",
  "tool",
  "tool_name",
  "toolName",
  "action_kind",
  "actionKind",
  "receiveId",
  "receive_id",
  "receiveIdType",
  "owner",
  "issueNumber",
  "head",
  "base",
  "checkpoint_reference",
  "rule",
  "ruleClass",
  "rule_class",
] as const;

function stripDisplayMetadata(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripDisplayMetadata);
  const rec = value as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const key of Object.keys(rec)) {
    if (DISPLAY_ONLY_KEYS.has(key)) continue;
    cleaned[key] = stripDisplayMetadata(rec[key]);
  }
  return cleaned;
}

/**
 * Computes a deterministic SHA-256 digest over ONLY the security-critical gate parameters
 * (effect, allowed options, controlled command/arguments/digest, and target paths/scope).
 * Refreshing non-material display fields (`question`, `expiresAt`, titles/labels/UI hints)
 * leaves this digest unchanged so `gate_epoch` is preserved.
 */
export function computeGateMaterialDigest(input: GateMaterialInput): string {
  const materialEvidence: Record<string, unknown> = {};
  for (const key of MATERIAL_EVIDENCE_KEYS) {
    if (key in input.evidence && input.evidence[key] !== undefined) {
      materialEvidence[key] = stripDisplayMetadata(input.evidence[key]);
    }
  }
  return sha256Digest({
    effect: input.effect,
    options: [...input.options],
    toolCallId: input.toolCallId ?? null,
    scopeFingerprint: input.scopeFingerprint ?? null,
    scope: stripDisplayMetadata(input.scope),
    materialEvidence,
  });
}

export function resolveNextGateEpoch(
  previous: (GateMaterialInput & { gateEpoch?: number }) | null | undefined,
  next: GateMaterialInput & { gateEpoch?: number },
): number {
  if (next.gateEpoch !== undefined) {
    return Math.max(1, Math.floor(next.gateEpoch));
  }
  if (!previous) return 1;
  const prevEpoch = Math.max(1, previous.gateEpoch ?? 1);
  const prevDigest = computeGateMaterialDigest(previous);
  const nextDigest = computeGateMaterialDigest(next);
  return prevDigest === nextDigest ? prevEpoch : prevEpoch + 1;
}

export function mapGateTargetRow(r: Record<string, any>): GateTargetRecord {
  return {
    consumerOwner: r.consumer_owner,
    approvalId: r.approval_id,
    stableId: r.stable_id ?? undefined,
    requestUid: r.request_uid ?? undefined,
    targetVersion: r.target_version,
    gateEpoch: typeof r.gate_epoch === "number" && r.gate_epoch >= 1 ? r.gate_epoch : 1,
    question: r.question,
    options: JSON.parse(r.options),
    effect: r.effect,
    scope: JSON.parse(r.scope),
    ...(r.scope_fingerprint ? { scopeFingerprint: r.scope_fingerprint } : {}),
    evidence: JSON.parse(r.evidence),
    evidenceHash: r.evidence_hash,
    expiresAt: r.expires_at,
    state: r.state,
    workId: r.work_id ?? undefined,
    contractRevision: r.contract_revision ?? undefined,
    decisionMode: r.decision_mode ?? undefined,
    toolCallId: r.tool_call_id ?? undefined,
    attemptId: r.attempt_id ?? undefined,
  };
}

export function getGateTarget(
  db: Database,
  owner: ConsumerOwner,
  id: string,
): GateTargetRecord | null {
  ensureDecisionBotSchema(db);
  const row = db
    .query("SELECT * FROM approval_targets WHERE consumer_owner=? AND approval_id=?")
    .get(owner, id) as Record<string, any> | null;
  return row ? mapGateTargetRow(row) : null;
}

export function upsertGateTarget(
  db: Database,
  input: Omit<GateTargetRecord, "targetVersion" | "evidenceHash" | "state" | "gateEpoch"> & {
    targetVersion?: string;
    evidenceHash?: string;
    gateEpoch?: number;
  },
): GateTargetRecord {
  ensureDecisionBotSchema(db);
  const targetVersion =
    input.targetVersion
    ?? sha256Digest({
      owner: input.consumerOwner,
      id: input.approvalId,
      question: input.question,
      options: input.options,
      effect: input.effect,
      scope: input.scope,
      evidence: input.evidence,
      expiresAt: input.expiresAt,
    });
  const evidenceHash = input.evidenceHash ?? sha256Digest(input.evidence);

  return runImmediate(db, () => {
    const previous = getGateTarget(db, input.consumerOwner, input.approvalId);
    if (
      previous?.state === "consumed"
      || (previous?.state === "closed" && previous.targetVersion === targetVersion)
    ) {
      return previous;
    }

    const gateEpoch = resolveNextGateEpoch(previous, input);

    if (previous && previous.targetVersion !== targetVersion) {
      if (gateEpoch === previous.gateEpoch) {
        // Non-material display refresh: preserve answers bound to the same gate_epoch,
        // while pinning legacy non-epoch answers to previous.targetVersion.
        db.query(
          `UPDATE answer_metadata
           SET target_version=?
           WHERE approval_id=?
             AND (consumer_owner IS NULL OR consumer_owner=?)
             AND gate_epoch=?`,
        ).run(targetVersion, input.approvalId, input.consumerOwner, gateEpoch);
      }
      db.query(
        `INSERT INTO answer_metadata(approval_id,consumer_owner,provenance,target_version)
         SELECT approval_id,?,'human',? FROM answers WHERE approval_id=?
         ON CONFLICT(approval_id) DO UPDATE SET target_version=COALESCE(answer_metadata.target_version,excluded.target_version)
         WHERE answer_metadata.consumer_owner IS NULL OR answer_metadata.consumer_owner=excluded.consumer_owner`,
      ).run(input.consumerOwner, previous.targetVersion, input.approvalId);
    }

    db.run(
      `INSERT INTO approval_targets(
         consumer_owner,approval_id,stable_id,request_uid,target_version,gate_epoch,
         question,options,effect,scope,scope_fingerprint,evidence,evidence_hash,
         expires_at,state,work_id,contract_revision,decision_mode,tool_call_id,attempt_id
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?)
       ON CONFLICT(consumer_owner,approval_id) DO UPDATE SET
         stable_id=excluded.stable_id,
         request_uid=excluded.request_uid,
         target_version=excluded.target_version,
         gate_epoch=excluded.gate_epoch,
         question=excluded.question,
         options=excluded.options,
         effect=excluded.effect,
         scope=excluded.scope,
         scope_fingerprint=excluded.scope_fingerprint,
         evidence=excluded.evidence,
         evidence_hash=excluded.evidence_hash,
         expires_at=excluded.expires_at,
         work_id=excluded.work_id,
         contract_revision=excluded.contract_revision,
         decision_mode=excluded.decision_mode,
         tool_call_id=excluded.tool_call_id,
         attempt_id=excluded.attempt_id,
         state=CASE WHEN approval_targets.state='consumed' THEN approval_targets.state ELSE 'active' END`,
      [
        input.consumerOwner,
        input.approvalId,
        input.stableId ?? null,
        input.requestUid ?? null,
        targetVersion,
        gateEpoch,
        input.question,
        JSON.stringify(input.options),
        input.effect,
        canonicalJsonValue(input.scope),
        input.scopeFingerprint ?? null,
        canonicalJsonValue(input.evidence),
        evidenceHash,
        input.expiresAt,
        input.workId ?? null,
        input.contractRevision ?? null,
        input.decisionMode ?? "scoped_auto",
        input.toolCallId ?? null,
        input.attemptId ?? null,
      ],
    );

    return {
      ...input,
      targetVersion,
      gateEpoch,
      evidenceHash,
      state: "active",
    };
  });
}

export const FREEFORM_OPTION = "__freeform__";

export function isAllowedAnswer(target: GateTargetRecord, answer: string): boolean {
  return (
    target.options.includes(answer) ||
    (target.decisionMode === "human_only" &&
      target.options.includes(FREEFORM_OPTION) &&
      answer.trim().length > 0)
  );
}

/**
 * Records a human gate decision while supporting non-destructive `expectedGateEpoch` validation:
 * - When `expectedGateEpoch` is supplied, answers succeed across non-material display refreshes
 *   as long as `target.gateEpoch === expectedGateEpoch`, and reject with `gate_epoch_mismatch`
 *   if a material command/digest/path change bumped `gate_epoch`.
 * - When only `expectedTargetVersion` is supplied, preserves exact v1 `targetVersion` matching.
 */
export function submitGateAnswer(
  db: Database,
  owner: ConsumerOwner,
  id: string,
  answer: string,
  actor = "ui",
  now = Date.now(),
  versionOrOptions?: string | GateAnswerOptions,
  maybeOptions?: GateAnswerOptions,
): WriteGateAnswerResult {
  ensureDecisionBotSchema(db);
  const expectedTargetVersion =
    typeof versionOrOptions === "string"
      ? versionOrOptions
      : versionOrOptions?.expectedTargetVersion ?? maybeOptions?.expectedTargetVersion;
  const expectedGateEpoch =
    typeof versionOrOptions === "object" && versionOrOptions !== null
      ? versionOrOptions.expectedGateEpoch
      : maybeOptions?.expectedGateEpoch;

  return runImmediate(db, (): WriteGateAnswerResult => {
    const target = getGateTarget(db, owner, id);
    if (!target || target.state !== "active") {
      return {
        ok: false,
        reason: target?.state === "consumed" ? "already_consumed" : "unknown_target",
      };
    }

    if (expectedGateEpoch !== undefined) {
      if (target.gateEpoch !== expectedGateEpoch) {
        return {
          ok: false,
          reason: "gate_epoch_mismatch",
          currentGateEpoch: target.gateEpoch,
          currentTargetVersion: target.targetVersion,
        };
      }
    } else if (expectedTargetVersion !== undefined && target.targetVersion !== expectedTargetVersion) {
      return {
        ok: false,
        reason: "target_version_mismatch",
        currentGateEpoch: target.gateEpoch,
        currentTargetVersion: target.targetVersion,
      };
    }

    if (now >= target.expiresAt) {
      db.run(
        "UPDATE approval_targets SET state=CASE WHEN state='consumed' THEN state ELSE 'closed' END,outcome='expired' WHERE consumer_owner=? AND approval_id=?",
        [owner, id],
      );
      return { ok: false, reason: "expired" };
    }

    if (!isAllowedAnswer(target, answer)) {
      return { ok: false, reason: "invalid_option" };
    }

    const prior = db
      .query("SELECT consumer_owner FROM answer_metadata WHERE approval_id=?")
      .get(id) as { consumer_owner: string | null } | null;
    if (prior && prior.consumer_owner && prior.consumer_owner !== owner) {
      return { ok: false, reason: "owner_conflict" };
    }

    db.run(
      "INSERT INTO answers(approval_id,answer,actor,at) VALUES(?,?,?,?) ON CONFLICT(approval_id) DO UPDATE SET answer=excluded.answer,actor=excluded.actor,at=excluded.at",
      [id, answer, actor, now],
    );

    const boundEpoch = expectedGateEpoch !== undefined ? target.gateEpoch : null;
    db.run(
      `INSERT INTO answer_metadata(approval_id,consumer_owner,provenance,target_version,gate_epoch)
       VALUES(?,?,'human',?,?)
       ON CONFLICT(approval_id) DO UPDATE SET
         consumer_owner=excluded.consumer_owner,
         provenance='human',
         target_version=excluded.target_version,
         gate_epoch=excluded.gate_epoch`,
      [id, owner, target.targetVersion, boundEpoch],
    );

    db.run(
      "UPDATE bot_proposals SET invalidated_at=? WHERE consumer_owner=? AND approval_id=? AND invalidated_at IS NULL",
      [now, owner, id],
    );

    return {
      ok: true,
      gateEpoch: target.gateEpoch,
      targetVersion: target.targetVersion,
    };
  });
}

/**
 * Queries a human answer matching the target's `gate_epoch` (or legacy `target_version`).
 * Shared by both `consumeGateAnswer` and `mailbox.ts#consumeDecisionResult`.
 */
export function findConsumableHumanAnswer(
  db: Database,
  consumerOwner: ConsumerOwner,
  approvalId: string,
  gateEpoch: number,
  targetVersion: string,
): { answer: string; actor: string } | null {
  return db
    .query(
      `SELECT a.answer,a.actor
       FROM answers a
       LEFT JOIN answer_metadata m ON m.approval_id=a.approval_id
       WHERE a.approval_id=?
         AND (m.consumer_owner=? OR m.consumer_owner IS NULL)
         AND (
           (m.gate_epoch IS NOT NULL AND m.gate_epoch=?)
           OR m.target_version IS NULL
           OR m.target_version=?
         )
       LIMIT 1`,
    )
    .get(approvalId, consumerOwner, gateEpoch, targetVersion) as { answer: string; actor: string } | null;
}

/**
 * Records a `decision_receipts` row, transitions `approval_targets` to `consumed`,
 * invalidates pending bot proposals, and clears consumed human answers.
 * Caller must invoke inside an active `IMMEDIATE` transaction.
 */
export function finalizeGateConsumption(
  db: Database,
  params: {
    consumerOwner: ConsumerOwner;
    approvalId: string;
    targetVersion: string;
    answer: string;
    actor: string;
    attemptId?: string | null;
    now: number;
    clearHumanAnswer: boolean;
  },
): GateReceiptRecord {
  const receiptId = randomUUID();
  const attemptId = params.attemptId ?? null;
  db.run(
    "INSERT INTO decision_receipts(receipt_id,consumer_owner,approval_id,target_version,answer,actor,attempt_id,consumed_at) VALUES(?,?,?,?,?,?,?,?)",
    [
      receiptId,
      params.consumerOwner,
      params.approvalId,
      params.targetVersion,
      params.answer,
      params.actor,
      attemptId,
      params.now,
    ],
  );
  db.run(
    "UPDATE approval_targets SET state='consumed',consumed_at=? WHERE consumer_owner=? AND approval_id=? AND state='active'",
    [params.now, params.consumerOwner, params.approvalId],
  );
  db.run(
    "UPDATE bot_proposals SET invalidated_at=? WHERE consumer_owner=? AND approval_id=? AND invalidated_at IS NULL",
    [params.now, params.consumerOwner, params.approvalId],
  );
  if (params.clearHumanAnswer) {
    db.run("DELETE FROM answers WHERE approval_id=?", [params.approvalId]);
    db.run("DELETE FROM answer_metadata WHERE approval_id=?", [params.approvalId]);
  }
  const row = db
    .query("SELECT * FROM decision_receipts WHERE receipt_id=?")
    .get(receiptId) as Record<string, any>;
  return mapReceiptRow(row);
}

/**
 * Pure SQLite consume helper for standalone Gate Epoch testing & consumers that do not load
 * Control/Work tables directly.
 */
export function consumeGateAnswer(
  db: Database,
  input: {
    consumerOwner: ConsumerOwner;
    approvalId: string;
    targetVersion?: string;
    expectedGateEpoch?: number;
    now?: number;
  },
): { ok: true; receipt: GateReceiptRecord } | { ok: false; reason: string } {
  ensureDecisionBotSchema(db);
  const now = input.now ?? Date.now();
  return runImmediate(db, () => {
    const target = getGateTarget(db, input.consumerOwner, input.approvalId);
    if (!target) return { ok: false, reason: "unknown_target" };
    if (target.state === "consumed") return { ok: false, reason: "already_consumed" };
    if (target.state !== "active") return { ok: false, reason: "target_closed" };

    if (input.expectedGateEpoch !== undefined) {
      if (target.gateEpoch !== input.expectedGateEpoch) {
        return { ok: false, reason: "gate_epoch_mismatch" };
      }
    } else if (input.targetVersion !== undefined && target.targetVersion !== input.targetVersion) {
      return { ok: false, reason: "target_version_mismatch" };
    }

    if (now >= target.expiresAt) return { ok: false, reason: "expired" };

    const human = findConsumableHumanAnswer(
      db,
      input.consumerOwner,
      input.approvalId,
      target.gateEpoch,
      target.targetVersion,
    );
    if (!human || !target.options.includes(human.answer)) {
      return { ok: false, reason: "not_ready" };
    }

    const receipt = finalizeGateConsumption(db, {
      consumerOwner: input.consumerOwner,
      approvalId: input.approvalId,
      targetVersion: target.targetVersion,
      answer: human.answer,
      actor: human.actor,
      attemptId: null,
      now,
      clearHumanAnswer: true,
    });
    return { ok: true, receipt };
  });
}

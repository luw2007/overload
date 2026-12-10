import type { Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isHardOwnerOnlyEffect } from "../control/decision-class";
import { ensureControlSchema, getAttention } from "../control/store";
import type { AttentionItem } from "../control/types";
import {
  getPersistentDbLease,
  isSchemaEnsured,
  markSchemaEnsured,
  migrateLegacyOrchestratorDbIfPresent,
  openSqliteDb,
  resolveControlDbPath,
} from "../shared/sqlite";
import { runImmediate, tableExists } from "../shared/sqlite-helpers";
import {
  getExternalMessageReceipt,
  markExternalMessageRecalled,
  recordExternalMessageReceipt,
} from "./external-receipts";
import {
  FREEFORM_OPTION,
  computeGateMaterialDigest,
  finalizeGateConsumption,
  findConsumableHumanAnswer,
  getGateTarget,
  isAllowedAnswer,
  resolveNextGateEpoch,
  submitGateAnswer,
  upsertGateTarget,
} from "./gate-epoch";
import { closeTarget, reconcileExtensionGateClosures } from "./mailbox-effects";
import { ensureGrantSchema } from "./permission-grants";
import {
  canonicalJsonValue,
  ensureDecisionBotSchema,
  mapReceiptRow,
  sha256Digest,
  type ConsumerOwner,
  type ExternalMessageReceipt,
  type GateAnswerOptions,
  type GateMaterialInput,
  type GateTargetRecord,
  type MarkExternalMessageRecalledInput,
  type MarkExternalMessageRecalledResult,
  type RecordExternalMessageReceiptInput,
  type WriteGateAnswerResult,
} from "./schema";

export {
  FREEFORM_OPTION,
  computeGateMaterialDigest,
  ensureDecisionBotSchema,
  getExternalMessageReceipt,
  isAllowedAnswer,
  markExternalMessageRecalled,
  recordExternalMessageReceipt,
  resolveNextGateEpoch,
  type ConsumerOwner,
  type ExternalMessageReceipt,
  type GateAnswerOptions,
  type GateMaterialInput,
  type MarkExternalMessageRecalledInput,
  type MarkExternalMessageRecalledResult,
  type RecordExternalMessageReceiptInput,
  type WriteGateAnswerResult,
};

export const defaultMailboxPath = join(homedir(), ".overload", "orchestrator-answers.db");
export type ApprovalTarget = GateTargetRecord;
export type Receipt = {
  receiptId: string;
  consumerOwner: ConsumerOwner;
  approvalId: string;
  targetVersion: string;
  answer: string;
  actor: string;
  attemptId: string | null;
  consumedAt: number;
  appliedAt: number | null;
  outcome: string | null;
  externalMessageId?: string | null;
  recalledAt?: string | null;
  recallActor?: string | null;
};
export type EffectObservation = {
  receiptId: string;
  toolCallId: string;
  attemptId?: string;
  state: "succeeded" | "failed" | "unknown";
  evidence: Record<string, unknown>;
  observedAt: number;
};

export function canonical(value: unknown): string {
  return canonicalJsonValue(value);
}
export function digest(value: unknown): string {
  return sha256Digest(value);
}

export function computeScopeFingerprint(repoOrCwd?: string, targetPaths?: string[]): string | undefined {
  if (!repoOrCwd || typeof repoOrCwd !== "string" || !existsSync(repoOrCwd)) return undefined;
  try {
    const top = Bun.spawnSync(["git", "-C", repoOrCwd, "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "ignore" });
    if (top.exitCode !== 0) return undefined;
    const root = new TextDecoder().decode(top.stdout).trim();
    const headRes = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "ignore" });
    const head = headRes.exitCode === 0 ? new TextDecoder().decode(headRes.stdout).trim() : "UNBORN";
    const scopedPaths = Array.isArray(targetPaths) ? targetPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0) : [];
    const pathTail = scopedPaths.length > 0 ? ["--", ...scopedPaths] : [];
    const statusRes = Bun.spawnSync(["git", "-C", root, "status", "--porcelain=v1", "-uall", ...pathTail], { stdout: "pipe", stderr: "ignore" });
    const porcelain = statusRes.exitCode === 0 ? new TextDecoder().decode(statusRes.stdout).trim() : "";
    const diffArgs = head !== "UNBORN"
      ? ["git", "-C", root, "diff", "--binary", "HEAD", ...pathTail]
      : ["git", "-C", root, "diff", "--binary", "--cached", ...pathTail];
    const diffRes = Bun.spawnSync(diffArgs, { stdout: "pipe", stderr: "ignore" });
    const diffHash = diffRes.exitCode === 0 ? createHash("sha256").update(diffRes.stdout).digest("hex") : "";
    return `git:${digest({ root, head, porcelain, diffHash, paths: scopedPaths })}`;
  } catch {
    return undefined;
  }
}

function resolveScopeDirFromScope(scope: Record<string, unknown>): { dir?: string; paths?: string[] } {
  const dir =
    typeof scope.worktree === "string" && scope.worktree
      ? scope.worktree
      : typeof scope.repo === "string" && scope.repo && scope.repo.startsWith("/")
        ? scope.repo
        : undefined;
  const paths = Array.isArray(scope.target_paths)
    ? scope.target_paths.filter((p): p is string => typeof p === "string")
    : undefined;
  return { dir, paths };
}

export function ensureMailboxSchema(db: Database): void {
  if (isSchemaEnsured(db, "mailbox") && tableExists(db, "approval_targets")) {
    ensureDecisionBotSchema(db);
    ensureControlSchema(db);
    ensureGrantSchema(db);
    return;
  }
  ensureDecisionBotSchema(db);
  ensureControlSchema(db);
  ensureGrantSchema(db);
  markSchemaEnsured(db, "mailbox");
}

export function openMailbox(path?: string | null): Database {
  const resolved = resolveControlDbPath(path, { caller: "openMailbox" });
  const leased = getPersistentDbLease(resolved);
  if (leased) {
    ensureMailboxSchema(leased);
    return leased;
  }
  const db = openSqliteDb(resolved, { caller: "openMailbox", skipChmod: true });
  try {
    ensureMailboxSchema(db);
    migrateLegacyOrchestratorDbIfPresent(db, resolved);
    if (resolved !== ":memory:") chmodSync(resolved, 0o600);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function registerTarget(
  db: Database,
  input: Omit<ApprovalTarget, "targetVersion" | "evidenceHash" | "state" | "gateEpoch"> & {
    targetVersion?: string;
    evidenceHash?: string;
    gateEpoch?: number;
  },
): ApprovalTarget {
  const { dir: scopeDir, paths: scopePaths } = resolveScopeDirFromScope(input.scope);
  const scopeFingerprint =
    input.scopeFingerprint ?? (scopeDir ? computeScopeFingerprint(scopeDir, scopePaths) : undefined);
  return upsertGateTarget(db, {
    ...input,
    ...(scopeFingerprint ? { scopeFingerprint } : {}),
  });
}

export function getTarget(db: Database, owner: ConsumerOwner, id: string): ApprovalTarget | null {
  return getGateTarget(db, owner, id);
}

export function cancelTarget(db: Database, owner: ConsumerOwner, id: string, version: string): boolean {
  return runImmediate(db, () => {
    const target = getTarget(db, owner, id);
    if (!target || target.targetVersion !== version) return false;
    if (target.state === "consumed") return false;
    db.query("UPDATE approval_targets SET state='closed',outcome='cancelled' WHERE consumer_owner=? AND approval_id=? AND target_version=? AND state='active'").run(owner, id, version);
    if (owner === "extension" && target.scope.gate === "action") reconcileExtensionGateClosures(db);
    return true;
  });
}

export function writeHumanAnswer(
  db: Database,
  owner: ConsumerOwner,
  id: string,
  answer: string,
  actor = "ui",
  now = Date.now(),
  expectedTargetVersion?: string | GateAnswerOptions,
  options?: GateAnswerOptions,
): WriteGateAnswerResult {
  const result = submitGateAnswer(db, owner, id, answer, actor, now, expectedTargetVersion, options);
  if (!result.ok && result.reason === "expired") {
    closeTarget(db, owner, id, "expired");
  }
  return result;
}

export type ConsumeInput = {
  consumerOwner: ConsumerOwner;
  approvalId: string;
  targetVersion: string;
  expectedGateEpoch?: number;
  policyHash: string;
  now?: number;
  liveValid: () => boolean;
  contractValid?: (target: ApprovalTarget) => boolean;
  verifyScopeFingerprint?: boolean;
  policyValid: (target: ApprovalTarget, proposal: { answer: string; policyHash: string } | null) => boolean;
};

/** Why a consume attempt produced no receipt. `not_ready` is the only retryable reason: the answer is
 *  simply not consumable yet. Every other reason is terminal for this submission — the credential can
 *  never consume this target again, so an entry that sees one must refresh state instead of retrying. */
export type ConsumeRejection =
  | "unknown_target"
  | "already_consumed"
  | "target_closed"
  | "target_version_mismatch"
  | "gate_epoch_mismatch"
  | "expired"
  | "not_live"
  | "contract_invalid"
  | "scope_drifted"
  | "not_ready";
export type ConsumeOutcome = { ok: true; receipt: Receipt } | { ok: false; reason: ConsumeRejection };

export function consumeDecisionResult(db: Database, input: ConsumeInput): ConsumeOutcome {
  const now = input.now ?? Date.now();
  const reject = (reason: ConsumeRejection): ConsumeOutcome => ({ ok: false, reason });
  return runImmediate(db, () => {
    const target = getTarget(db, input.consumerOwner, input.approvalId);
    if (!target) return reject("unknown_target");
    if (target.state === "consumed") return reject("already_consumed");
    if (target.state !== "active") return reject("target_closed");
    if (input.expectedGateEpoch !== undefined) {
      if (target.gateEpoch !== input.expectedGateEpoch) return reject("gate_epoch_mismatch");
    } else if (target.targetVersion !== input.targetVersion) {
      return reject("target_version_mismatch");
    }
    if (now >= target.expiresAt) return reject("expired");
    if (!input.liveValid()) return reject("not_live");
    if (input.contractValid?.(target) === false) return reject("contract_invalid");
    if (target.scopeFingerprint && input.verifyScopeFingerprint !== false) {
      const { dir: scopeDir, paths: scopePaths } = resolveScopeDirFromScope(target.scope);
      if (scopeDir) {
        const currentFp = computeScopeFingerprint(scopeDir, scopePaths);
        if (!currentFp || currentFp !== target.scopeFingerprint) {
          db.run(
            "UPDATE approval_targets SET state='closed',outcome='scope_drifted' WHERE consumer_owner=? AND approval_id=? AND state='active'",
            [input.consumerOwner, input.approvalId],
          );
          return reject("scope_drifted");
        }
      }
    }
    if (target.workId && target.contractRevision !== undefined) {
      const work = db.query("SELECT revision,contract FROM control_works WHERE work_id=?").get(target.workId) as any;
      if (!work || work.revision !== target.contractRevision) return reject("contract_invalid");
      const contract = JSON.parse(work.contract ?? "null");
      if (contract?.scope?.human_only_effects?.includes(target.effect)) target.decisionMode = "human_only";
    }
    if (isHardOwnerOnlyEffect(target.effect)) {
      target.decisionMode = "human_only";
    }
    const effectiveVersion = target.targetVersion;
    const human = findConsumableHumanAnswer(
      db,
      input.consumerOwner,
      input.approvalId,
      target.gateEpoch,
      effectiveVersion,
    );
    const p = db
      .query(
        "SELECT p.answer,p.policy_hash,p.attempt_id FROM bot_proposals p JOIN bot_attempts a ON a.attempt_id=p.attempt_id LEFT JOIN bot_control c ON c.id=1 WHERE p.consumer_owner=? AND p.approval_id=? AND p.target_version=? AND p.action='answer' AND p.invalidated_at IS NULL AND a.state='proposed' AND COALESCE(c.disabled,0)=0 AND NOT EXISTS (SELECT 1 FROM policy_rule_state s WHERE s.disabled=1 AND (s.operation_id=COALESCE(p.operation_id,p.rule_id) OR (s.source IN ('config','candidate') AND s.rule_id=p.rule_id))) ORDER BY p.created_at LIMIT 1",
      )
      .get(input.consumerOwner, input.approvalId, effectiveVersion) as any;
    const proposal = p ? { answer: p.answer, policyHash: p.policy_hash } : null;
    const answer = human?.answer ?? proposal?.answer;
    const actor = human?.actor ?? (p ? "decision-bot" : null);
    if (!answer || !actor || !isAllowedAnswer(target, answer) || (!human && (target.decisionMode === "human_only" || !input.policyValid(target, proposal)))) {
      return reject("not_ready");
    }
    const consumedReceipt = finalizeGateConsumption(db, {
      consumerOwner: input.consumerOwner,
      approvalId: input.approvalId,
      targetVersion: effectiveVersion,
      answer,
      actor,
      attemptId: p?.attempt_id ?? null,
      now,
      clearHumanAnswer: Boolean(human),
    });
    return { ok: true, receipt: consumedReceipt };
  });
}

/** Frozen contract §4.3 seam; signature unchanged. Callers that must tell a lost race from
 *  "not answered yet" use consumeDecisionResult instead. */
export function consumeDecision(db: Database, input: ConsumeInput): Receipt | null {
  const outcome = consumeDecisionResult(db, input);
  return outcome.ok ? outcome.receipt : null;
}

/** Terminal consume rejections: the submission can never be applied, so an entry that sees one
 *  refreshes state rather than retrying the answer (plan §4.5). `not_ready` is excluded — it is the
 *  only "come back later" case. */
export type ConsumeConflictCode = Exclude<ConsumeRejection, "not_ready" | "unknown_target" | "not_live">;
export const consumeConflictCodes: readonly ConsumeConflictCode[] = [
  "already_consumed",
  "target_closed",
  "target_version_mismatch",
  "gate_epoch_mismatch",
  "expired",
  "contract_invalid",
  "scope_drifted",
];
export function isConsumeConflict(reason: ConsumeRejection): reason is ConsumeConflictCode {
  return (consumeConflictCodes as readonly string[]).includes(reason);
}
const consumeConflictMessage: Record<ConsumeConflictCode, string> = {
  already_consumed: "decision already consumed by another entry",
  target_closed: "decision target is closed",
  target_version_mismatch: "stale decision target version",
  gate_epoch_mismatch: "decision gate epoch moved due to material command, digest, or path change",
  expired: "decision target expired",
  contract_invalid: "work contract moved under this decision",
  scope_drifted: "target repository or workspace scope changed since approval was requested",
};
/** The mailbox/adapter conflict contract of plan §4.5. Deliberately *not* the Attention-CAS
 *  `stale_attention` body — a target-version conflict keeps its own code — but it carries the same
 *  kind of current state so the losing entry can show where the decision actually stands. */
export type ConsumeConflictBody = {
  error: "conflict";
  message: string;
  code: ConsumeConflictCode;
  retry: false;
  approval_id: string;
  consumer_owner: ConsumerOwner;
  expected_target_version: string;
  current_target_version: string | null;
  current_gate_epoch?: number | null;
  current_target_state: ApprovalTarget["state"] | null;
  current_state: AttentionItem["state"] | null;
  current_effect_state: AttentionItem["effect_state"] | null;
  current_revision: number | null;
  receipt_id: string | null;
  decision_package_url: string | null;
};
/** Builds the §4.5 conflict body from whatever current state exists: the mailbox target always, the
 *  consuming receipt and the Attention row when the approval is linked to one. */
export function consumeConflictBody(
  db: Database,
  owner: ConsumerOwner,
  approvalId: string,
  expectedTargetVersion: string,
  code: ConsumeConflictCode,
): ConsumeConflictBody {
  const target = getTarget(db, owner, approvalId);
  const consumed = receipt(db, owner, approvalId);
  let item: AttentionItem | null = null;
  try {
    item = getAttention(db, approvalId);
  } catch {
    item = null;
  }
  return {
    error: "conflict",
    message: consumeConflictMessage[code],
    code,
    retry: false,
    approval_id: approvalId,
    consumer_owner: owner,
    expected_target_version: expectedTargetVersion,
    current_target_version: target?.targetVersion ?? null,
    current_gate_epoch: target?.gateEpoch ?? null,
    current_target_state: target?.state ?? null,
    current_state: item?.state ?? null,
    current_effect_state: item?.effect_state ?? null,
    current_revision: item?.revision ?? null,
    receipt_id: consumed?.receiptId ?? null,
    decision_package_url: item
      ? `/api/context/decision-package?item_id=${encodeURIComponent(item.item_id)}&work_id=${encodeURIComponent(item.work_id)}`
      : null,
  };
}

export function receipt(db: Database, owner: ConsumerOwner, id: string): Receipt | null {
  const r = db
    .query("SELECT * FROM decision_receipts WHERE consumer_owner=? AND approval_id=? ORDER BY consumed_at DESC LIMIT 1")
    .get(owner, id) as Record<string, any> | null;
  return r ? mapReceiptRow(r) : null;
}

export {
  botDisabled,
  checkpointReference,
  closeTarget,
  expireActiveTargets,
  grantApproval,
  markReceipt,
  observeAndProjectReceiptEffect,
  observeReceiptEffect,
  reconcileEffectEvents,
  reconcileExtensionGateClosures,
  reconcileOutstandingReceipts,
  registerResumeGrant,
  RESUME_GRANT_ANSWER,
  RESUME_GRANT_EFFECT,
  RESUME_GRANT_TOOL,
  resumeGrantScope,
  setBotDisabled,
  type CheckpointPin,
  type ResumeGrantScope,
} from "./mailbox-effects";

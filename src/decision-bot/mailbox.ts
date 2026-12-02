import type { Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { ensureControlSchema, getAttention, getWork } from "../control/store";
import type { AttentionItem } from "../control/types";
import { closeTarget, reconcileExtensionGateClosures } from "./mailbox-effects";
import { ensureGrantSchema } from "./permission-grants";
import {
  getPersistentDbLease,
  isSchemaEnsured,
  markSchemaEnsured,
  migrateLegacyOrchestratorDbIfPresent,
  openSqliteDb,
  resolveControlDbPath,
} from "../shared/sqlite";

export const defaultMailboxPath = join(homedir(), ".overload", "orchestrator-answers.db");
export type ConsumerOwner = "extension" | "orchestrator" | "proactive";
export type ApprovalTarget = { consumerOwner:ConsumerOwner; approvalId:string; stableId?:string; requestUid?:string; targetVersion:string; question:string; options:string[]; effect:string; scope:Record<string,unknown>; scopeFingerprint?:string; evidence:Record<string,unknown>; evidenceHash:string; expiresAt:number; state:"active"|"consumed"|"closed"; workId?:string; contractRevision?:number; decisionMode?:"human_only"|"scoped_auto"; toolCallId?:string; attemptId?:string; };
export type Receipt = { receiptId:string; consumerOwner:ConsumerOwner; approvalId:string; targetVersion:string; answer:string; actor:string; attemptId:string|null; consumedAt:number; appliedAt:number|null; outcome:string|null };
export type EffectObservation={receiptId:string;toolCallId:string;attemptId?:string;state:"succeeded"|"failed"|"unknown";evidence:Record<string,unknown>;observedAt:number};

export function canonical(value:unknown):string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value as object).sort().map(k=>`${JSON.stringify(k)}:${canonical((value as any)[k])}`).join(",")}}`;
}
export function digest(value:unknown):string { return createHash("sha256").update(canonical(value)).digest("hex"); }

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
function columns(db:Database, table:string):Set<string>{return new Set((db.query(`PRAGMA table_info(${table})`).all() as Array<{name:string}>).map(x=>x.name));}
export function ensureMailboxSchema(db: Database): void {
  if (
    isSchemaEnsured(db, "mailbox") &&
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='approval_targets'").get()
  ) {
    ensureControlSchema(db);
    ensureGrantSchema(db);
    return;
  }
  db.exec(`CREATE TABLE IF NOT EXISTS answers(approval_id TEXT PRIMARY KEY, answer TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS approval_targets(consumer_owner TEXT NOT NULL, approval_id TEXT NOT NULL, stable_id TEXT, request_uid TEXT, target_version TEXT NOT NULL, question TEXT NOT NULL, options TEXT NOT NULL, effect TEXT NOT NULL, scope TEXT NOT NULL, evidence TEXT NOT NULL, evidence_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'active', consumed_at INTEGER, outcome TEXT, PRIMARY KEY(consumer_owner,approval_id));
CREATE TABLE IF NOT EXISTS answer_metadata(approval_id TEXT PRIMARY KEY, consumer_owner TEXT, provenance TEXT, target_version TEXT);
CREATE TABLE IF NOT EXISTS bot_identity(id INTEGER PRIMARY KEY CHECK(id=1), bot_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bot_control(id INTEGER PRIMARY KEY CHECK(id=1), disabled INTEGER NOT NULL DEFAULT 0, changed_at INTEGER NOT NULL, reason TEXT);
CREATE TABLE IF NOT EXISTS bot_attempts(attempt_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, consumer_owner TEXT NOT NULL, approval_id TEXT NOT NULL, target_version TEXT NOT NULL, owner_token TEXT NOT NULL, lease_expires_at INTEGER NOT NULL, policy_hash TEXT NOT NULL, evidence_hash TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, started_at INTEGER NOT NULL, finished_at INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS bot_attempt_once ON bot_attempts(consumer_owner,approval_id,target_version);
CREATE TABLE IF NOT EXISTS bot_proposals(attempt_id TEXT PRIMARY KEY, consumer_owner TEXT NOT NULL, approval_id TEXT NOT NULL, target_version TEXT NOT NULL, action TEXT NOT NULL, answer TEXT, reason TEXT NOT NULL, evidence_refs TEXT NOT NULL, policy_hash TEXT NOT NULL, created_at INTEGER NOT NULL, invalidated_at INTEGER);
CREATE TABLE IF NOT EXISTS decision_receipts(receipt_id TEXT PRIMARY KEY, consumer_owner TEXT NOT NULL, approval_id TEXT NOT NULL, target_version TEXT NOT NULL, answer TEXT NOT NULL, actor TEXT NOT NULL, attempt_id TEXT, consumed_at INTEGER NOT NULL, applied_at INTEGER, outcome TEXT, UNIQUE(consumer_owner,approval_id,target_version));
CREATE TABLE IF NOT EXISTS receipt_effect_observations(receipt_id TEXT NOT NULL,tool_call_id TEXT NOT NULL,attempt_id TEXT,state TEXT NOT NULL,evidence TEXT NOT NULL,observed_at INTEGER NOT NULL,PRIMARY KEY(receipt_id,tool_call_id),FOREIGN KEY(receipt_id) REFERENCES decision_receipts(receipt_id));
CREATE TABLE IF NOT EXISTS policy_candidates(candidate_id TEXT PRIMARY KEY,rule_json TEXT NOT NULL,scope_hash TEXT NOT NULL,sample_count INTEGER NOT NULL DEFAULT 0,approved_by TEXT,approved_at INTEGER,observation_until INTEGER,enabled_at INTEGER,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS policy_candidate_samples(candidate_id TEXT NOT NULL,receipt_id TEXT NOT NULL,evaluated_at INTEGER,matched INTEGER,PRIMARY KEY(candidate_id,receipt_id),FOREIGN KEY(candidate_id) REFERENCES policy_candidates(candidate_id),FOREIGN KEY(receipt_id) REFERENCES decision_receipts(receipt_id));
CREATE TABLE IF NOT EXISTS policy_rule_state(operation_id TEXT PRIMARY KEY,source TEXT NOT NULL,rule_id TEXT NOT NULL,disabled INTEGER NOT NULL DEFAULT 0,disabled_by TEXT,disabled_reason TEXT,disabled_at INTEGER,changed_by TEXT,changed_at INTEGER);
CREATE TABLE IF NOT EXISTS policy_rule_events(event_id INTEGER PRIMARY KEY AUTOINCREMENT,operation_id TEXT NOT NULL,source TEXT NOT NULL,rule_id TEXT NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT,at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS effect_reconcile_cursor(id INTEGER PRIMARY KEY CHECK(id=1),ingest_seq INTEGER NOT NULL);`);
  const targetCols = columns(db, "approval_targets");
  for (const [name, definition] of [
    ["work_id", "TEXT"],
    ["contract_revision", "INTEGER"],
    ["decision_mode", "TEXT"],
    ["tool_call_id", "TEXT"],
    ["attempt_id", "TEXT"],
    ["scope_fingerprint", "TEXT"],
  ] as const) {
    if (!targetCols.has(name)) db.exec(`ALTER TABLE approval_targets ADD COLUMN ${name} ${definition}`);
  }
  const proposalCols = columns(db, "bot_proposals");
  for (const [name, definition] of [["operation_id", "TEXT"], ["rule_id", "TEXT"]] as const) {
    if (!proposalCols.has(name)) db.exec(`ALTER TABLE bot_proposals ADD COLUMN ${name} ${definition}`);
  }
  if (!columns(db, "answer_metadata").has("target_version")) db.exec("ALTER TABLE answer_metadata ADD COLUMN target_version TEXT");
  const c = columns(db, "answers");
  if (c.has("consumer_owner")) {
    db.exec("INSERT OR IGNORE INTO answer_metadata(approval_id,consumer_owner,provenance) SELECT approval_id,consumer_owner,provenance FROM answers");
  }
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
export function registerTarget(db:Database,input:Omit<ApprovalTarget,"targetVersion"|"evidenceHash"|"state"> & {targetVersion?:string,evidenceHash?:string}):ApprovalTarget {
  const targetVersion=input.targetVersion ?? digest({owner:input.consumerOwner,id:input.approvalId,question:input.question,options:input.options,effect:input.effect,scope:input.scope,evidence:input.evidence,expiresAt:input.expiresAt});
  const evidenceHash=input.evidenceHash ?? digest(input.evidence);
  const { dir: scopeDir, paths: scopePaths } = resolveScopeDirFromScope(input.scope);
  const scopeFingerprint = input.scopeFingerprint ?? (scopeDir ? computeScopeFingerprint(scopeDir, scopePaths) : undefined);
  return db.transaction(() => {
  const previous = getTarget(db, input.consumerOwner, input.approvalId);
  if (previous?.state === "consumed" || (previous?.state === "closed" && previous.targetVersion === targetVersion)) return previous;
  if (previous && previous.targetVersion !== targetVersion) {
    db.query(`INSERT INTO answer_metadata(approval_id,consumer_owner,provenance,target_version)
      SELECT approval_id,?,'human',? FROM answers WHERE approval_id=?
      ON CONFLICT(approval_id) DO UPDATE SET target_version=COALESCE(answer_metadata.target_version,excluded.target_version)
      WHERE answer_metadata.consumer_owner IS NULL OR answer_metadata.consumer_owner=excluded.consumer_owner`)
      .run(input.consumerOwner, previous.targetVersion, input.approvalId);
  }
  db.run(`INSERT INTO approval_targets(consumer_owner,approval_id,stable_id,request_uid,target_version,question,options,effect,scope,scope_fingerprint,evidence,evidence_hash,expires_at,state,work_id,contract_revision,decision_mode,tool_call_id,attempt_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?, 'active',?,?,?,?,?) ON CONFLICT(consumer_owner,approval_id) DO UPDATE SET stable_id=excluded.stable_id,request_uid=excluded.request_uid,target_version=excluded.target_version,question=excluded.question,options=excluded.options,effect=excluded.effect,scope=excluded.scope,scope_fingerprint=excluded.scope_fingerprint,evidence=excluded.evidence,evidence_hash=excluded.evidence_hash,expires_at=excluded.expires_at,work_id=excluded.work_id,contract_revision=excluded.contract_revision,decision_mode=excluded.decision_mode,tool_call_id=excluded.tool_call_id,attempt_id=excluded.attempt_id,state=CASE WHEN approval_targets.state='consumed' THEN approval_targets.state ELSE 'active' END`,[input.consumerOwner,input.approvalId,input.stableId??null,input.requestUid??null,targetVersion,input.question,JSON.stringify(input.options),input.effect,canonical(input.scope),scopeFingerprint??null,canonical(input.evidence),evidenceHash,input.expiresAt,input.workId??null,input.contractRevision??null,input.decisionMode??"scoped_auto",input.toolCallId??null,input.attemptId??null]);
  return {...input, ...(scopeFingerprint ? { scopeFingerprint } : {}), targetVersion,evidenceHash,state:"active"};
  }).immediate();
}
export function getTarget(db:Database,owner:ConsumerOwner,id:string):ApprovalTarget|null { const r=db.query("SELECT * FROM approval_targets WHERE consumer_owner=? AND approval_id=?").get(owner,id) as any; if(!r)return null; return {consumerOwner:r.consumer_owner,approvalId:r.approval_id,stableId:r.stable_id??undefined,requestUid:r.request_uid??undefined,targetVersion:r.target_version,question:r.question,options:JSON.parse(r.options),effect:r.effect,scope:JSON.parse(r.scope),...(r.scope_fingerprint ? { scopeFingerprint: r.scope_fingerprint } : {}),evidence:JSON.parse(r.evidence),evidenceHash:r.evidence_hash,expiresAt:r.expires_at,state:r.state,workId:r.work_id??undefined,contractRevision:r.contract_revision??undefined,decisionMode:r.decision_mode??undefined,toolCallId:r.tool_call_id??undefined,attemptId:r.attempt_id??undefined}; }
export function cancelTarget(db: Database, owner: ConsumerOwner, id: string, version: string): boolean {
  return db.transaction(() => {
    const target = getTarget(db, owner, id);
    if (!target || target.targetVersion !== version) return false;
    if (target.state === "consumed") return false;
    db.query("UPDATE approval_targets SET state='closed',outcome='cancelled' WHERE consumer_owner=? AND approval_id=? AND target_version=? AND state='active'").run(owner, id, version);
    if (owner === "extension" && target.scope.gate === "action") reconcileExtensionGateClosures(db);
    return true;
  }).immediate();
}
export const FREEFORM_OPTION = "__freeform__";
export function isAllowedAnswer(target: ApprovalTarget, answer: string): boolean {
  return (
    target.options.includes(answer) ||
    (target.decisionMode === "human_only" && target.options.includes(FREEFORM_OPTION) && answer.trim().length > 0)
  );
}
export function writeHumanAnswer(db:Database, owner:ConsumerOwner,id:string,answer:string,actor="ui",now=Date.now(),expectedTargetVersion?:string):{ok:true}|{ok:false;reason:string}{
  return db.transaction(()=>{const target=getTarget(db,owner,id);if(!target||target.state!=="active")return {ok:false,reason:target?.state==="consumed"?"already_consumed":"unknown_target"} as const;if(expectedTargetVersion!==undefined&&target.targetVersion!==expectedTargetVersion)return {ok:false,reason:"target_version_mismatch"} as const;if(now>=target.expiresAt){closeTarget(db,owner,id,"expired");return {ok:false,reason:"expired"} as const;}if(!isAllowedAnswer(target,answer))return {ok:false,reason:"invalid_option"} as const;const prior=db.query("SELECT consumer_owner FROM answer_metadata WHERE approval_id=?").get(id) as any;if(prior&&prior.consumer_owner&&prior.consumer_owner!==owner)return {ok:false,reason:"owner_conflict"} as const;db.run("INSERT INTO answers(approval_id,answer,actor,at) VALUES(?,?,?,?) ON CONFLICT(approval_id) DO UPDATE SET answer=excluded.answer,actor=excluded.actor,at=excluded.at",[id,answer,actor,now]);db.run("INSERT INTO answer_metadata(approval_id,consumer_owner,provenance,target_version) VALUES(?,?,'human',?) ON CONFLICT(approval_id) DO UPDATE SET consumer_owner=excluded.consumer_owner,provenance='human',target_version=excluded.target_version",[id,owner,target.targetVersion]);db.run("UPDATE bot_proposals SET invalidated_at=? WHERE consumer_owner=? AND approval_id=? AND invalidated_at IS NULL",[now,owner,id]);return {ok:true} as const;}).immediate();
}
export type ConsumeInput={consumerOwner:ConsumerOwner;approvalId:string;targetVersion:string;policyHash:string;now?:number;liveValid:()=>boolean;contractValid?:(target:ApprovalTarget)=>boolean;verifyScopeFingerprint?:boolean;policyValid:(target:ApprovalTarget,proposal:{answer:string;policyHash:string}|null)=>boolean};
/** Why a consume attempt produced no receipt. `not_ready` is the only retryable reason: the answer is
 *  simply not consumable yet. Every other reason is terminal for this submission — the credential can
 *  never consume this target again, so an entry that sees one must refresh state instead of retrying. */
export type ConsumeRejection="unknown_target"|"already_consumed"|"target_closed"|"target_version_mismatch"|"expired"|"not_live"|"contract_invalid"|"scope_drifted"|"not_ready";
export type ConsumeOutcome={ok:true;receipt:Receipt}|{ok:false;reason:ConsumeRejection};
export function consumeDecisionResult(db:Database,input:ConsumeInput):ConsumeOutcome { const now=input.now??Date.now(); const reject=(reason:ConsumeRejection):ConsumeOutcome=>({ok:false,reason}); return db.transaction(()=>{
  const target=getTarget(db,input.consumerOwner,input.approvalId);
  if(!target)return reject("unknown_target");
  if(target.state==="consumed")return reject("already_consumed");
  if(target.state!=="active")return reject("target_closed");
  if(target.targetVersion!==input.targetVersion)return reject("target_version_mismatch");
  if(now>=target.expiresAt)return reject("expired");
  if(!input.liveValid())return reject("not_live");
  if(input.contractValid?.(target)===false)return reject("contract_invalid");
  if(target.scopeFingerprint&&input.verifyScopeFingerprint!==false){
    const { dir: scopeDir, paths: scopePaths } = resolveScopeDirFromScope(target.scope);
    if(scopeDir){
      const currentFp=computeScopeFingerprint(scopeDir,scopePaths);
      if(!currentFp||currentFp!==target.scopeFingerprint){
        db.run("UPDATE approval_targets SET state='closed',outcome='scope_drifted' WHERE consumer_owner=? AND approval_id=? AND state='active'",[input.consumerOwner,input.approvalId]);
        return reject("scope_drifted");
      }
    }
  }
  if(target.workId&&target.contractRevision!==undefined){const work=db.query("SELECT revision,contract FROM control_works WHERE work_id=?").get(target.workId) as any;if(!work||work.revision!==target.contractRevision)return reject("contract_invalid");const contract=JSON.parse(work.contract??"null");if(contract?.scope?.human_only_effects?.includes(target.effect))target.decisionMode="human_only";}
  const human=db.query("SELECT a.answer,a.actor FROM answers a LEFT JOIN answer_metadata m ON m.approval_id=a.approval_id WHERE a.approval_id=? AND (m.consumer_owner=? OR m.consumer_owner IS NULL) AND (m.target_version IS NULL OR m.target_version=?) LIMIT 1").get(input.approvalId,input.consumerOwner,input.targetVersion) as any;
  const p=db.query("SELECT p.answer,p.policy_hash,p.attempt_id FROM bot_proposals p JOIN bot_attempts a ON a.attempt_id=p.attempt_id LEFT JOIN bot_control c ON c.id=1 WHERE p.consumer_owner=? AND p.approval_id=? AND p.target_version=? AND p.action='answer' AND p.invalidated_at IS NULL AND a.state='proposed' AND COALESCE(c.disabled,0)=0 AND NOT EXISTS (SELECT 1 FROM policy_rule_state s WHERE s.disabled=1 AND (s.operation_id=COALESCE(p.operation_id,p.rule_id) OR (s.source IN ('config','candidate') AND s.rule_id=p.rule_id))) ORDER BY p.created_at LIMIT 1").get(input.consumerOwner,input.approvalId,input.targetVersion) as any;
  const proposal=p?{answer:p.answer,policyHash:p.policy_hash}:null; const answer=human?.answer ?? proposal?.answer; const actor=human?.actor ?? (p?"decision-bot":null); if(!answer||!isAllowedAnswer(target,answer)||(!human&&(target.decisionMode==="human_only"||!input.policyValid(target,proposal))))return reject("not_ready");
  const receiptId=randomUUID(); db.run("INSERT INTO decision_receipts(receipt_id,consumer_owner,approval_id,target_version,answer,actor,attempt_id,consumed_at) VALUES(?,?,?,?,?,?,?,?)",[receiptId,input.consumerOwner,input.approvalId,input.targetVersion,answer,actor,p?.attempt_id??null,now]); db.run("UPDATE approval_targets SET state='consumed',consumed_at=? WHERE consumer_owner=? AND approval_id=? AND state='active'",[now,input.consumerOwner,input.approvalId]); db.run("UPDATE bot_proposals SET invalidated_at=? WHERE consumer_owner=? AND approval_id=? AND invalidated_at IS NULL",[now,input.consumerOwner,input.approvalId]); if(human){db.run("DELETE FROM answers WHERE approval_id=?",input.approvalId);db.run("DELETE FROM answer_metadata WHERE approval_id=?",input.approvalId);} return {ok:true,receipt:{receiptId,consumerOwner:input.consumerOwner,approvalId:input.approvalId,targetVersion:input.targetVersion,answer,actor,attemptId:p?.attempt_id??null,consumedAt:now,appliedAt:null,outcome:null}};
  }).immediate(); }
/** Frozen contract §4.3 seam; signature unchanged. Callers that must tell a lost race from
 *  "not answered yet" use consumeDecisionResult instead. */
export function consumeDecision(db:Database,input:ConsumeInput):Receipt|null { const outcome=consumeDecisionResult(db,input); return outcome.ok?outcome.receipt:null; }

/** Terminal consume rejections: the submission can never be applied, so an entry that sees one
 *  refreshes state rather than retrying the answer (plan §4.5). `not_ready` is excluded — it is the
 *  only "come back later" case. */
export type ConsumeConflictCode=Exclude<ConsumeRejection,"not_ready"|"unknown_target"|"not_live">;
export const consumeConflictCodes:readonly ConsumeConflictCode[]=["already_consumed","target_closed","target_version_mismatch","expired","contract_invalid","scope_drifted"];
export function isConsumeConflict(reason:ConsumeRejection):reason is ConsumeConflictCode { return (consumeConflictCodes as readonly string[]).includes(reason); }
const consumeConflictMessage:Record<ConsumeConflictCode,string>={
  already_consumed:"decision already consumed by another entry",
  target_closed:"decision target is closed",
  target_version_mismatch:"stale decision target version",
  expired:"decision target expired",
  contract_invalid:"work contract moved under this decision",
  scope_drifted:"target repository or workspace scope changed since approval was requested",
};
/** The mailbox/adapter conflict contract of plan §4.5. Deliberately *not* the Attention-CAS
 *  `stale_attention` body — a target-version conflict keeps its own code — but it carries the same
 *  kind of current state so the losing entry can show where the decision actually stands. */
export type ConsumeConflictBody={
  error:"conflict"; message:string; code:ConsumeConflictCode; retry:false;
  approval_id:string; consumer_owner:ConsumerOwner;
  expected_target_version:string; current_target_version:string|null;
  current_target_state:ApprovalTarget["state"]|null;
  current_state:AttentionItem["state"]|null;
  current_effect_state:AttentionItem["effect_state"]|null;
  current_revision:number|null; receipt_id:string|null;
  decision_package_url:string|null;
};
/** Builds the §4.5 conflict body from whatever current state exists: the mailbox target always, the
 *  consuming receipt and the Attention row when the approval is linked to one. */
export function consumeConflictBody(db:Database,owner:ConsumerOwner,approvalId:string,expectedTargetVersion:string,code:ConsumeConflictCode):ConsumeConflictBody {
  const target=getTarget(db,owner,approvalId);
  const consumed=receipt(db,owner,approvalId);
  let item:AttentionItem|null=null;
  // The mailbox and control share one database, but an approval need not have an Attention row.
  try { item=getAttention(db,approvalId); } catch { item=null; }
  return {
    error:"conflict", message:consumeConflictMessage[code], code, retry:false,
    approval_id:approvalId, consumer_owner:owner,
    expected_target_version:expectedTargetVersion,
    current_target_version:target?.targetVersion??null,
    current_target_state:target?.state??null,
    current_state:item?.state??null,
    current_effect_state:item?.effect_state??null,
    current_revision:item?.revision??null,
    receipt_id:consumed?.receiptId??null,
    decision_package_url:item?`/api/context/decision-package?item_id=${encodeURIComponent(item.item_id)}&work_id=${encodeURIComponent(item.work_id)}`:null,
  };
}
export function receipt(db:Database,owner:ConsumerOwner,id:string):Receipt|null { const r=db.query("SELECT * FROM decision_receipts WHERE consumer_owner=? AND approval_id=?").get(owner,id) as any; return r?{receiptId:r.receipt_id,consumerOwner:r.consumer_owner,approvalId:r.approval_id,targetVersion:r.target_version,answer:r.answer,actor:r.actor,attemptId:r.attempt_id,consumedAt:r.consumed_at,appliedAt:r.applied_at,outcome:r.outcome}:null; }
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

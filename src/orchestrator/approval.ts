import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { SpoolWriter } from "./spool";
import { getTask, transition } from "./store";
import type { Task } from "./store";
import { closeTarget, consumeDecision, defaultMailboxPath, expireActiveTargets, getTarget, markReceipt, observeReceiptEffect, openMailbox, receipt, registerTarget } from "../decision-bot/mailbox";
import type { EffectObservation } from "../decision-bot/mailbox";
import { loadPolicy, policyAuthorizes } from "../decision-bot/policy";
import { getWork, getAttention, projectAttentionEffect, supersedeAttentionById, upsertAttention, enqueueControlEvent } from "../control/store";
import { repairAttentionTargetBinding, targetMatchesIntent } from "./approval-binding";

export const defaultAnswersPath=defaultMailboxPath; export const openAnswersDb=openMailbox;
export type ApprovalGate="ready"|"ci_anomaly"|"confirm_stopped"|"keep_held";
const effectFor=(gate:ApprovalGate)=>gate==="ready"?"push_and_create_pr":gate==="confirm_stopped"?"confirm_stopped":gate==="keep_held"?"keep_held":"ci_resolution";
const parse=(text:string)=>JSON.parse(text) as Record<string,unknown>;

/** Rebuild mailbox/control projections from the durable source intent. This is
 * content-idempotent: existing target/card identity must agree or it fails. */
export function repairApprovalIntents(db:Database,answers:Database,now=Date.now()):number{
 let repaired=0; const rows=db.query("SELECT i.* FROM approval_intents i JOIN approvals a ON a.approval_id=i.approval_id WHERE i.repaired_at IS NULL AND a.consumed_at IS NULL AND a.expires_at>?").all(now) as any[];
 // Steady state visits pending intents only. Look up legacy cards by source id,
 // rather than replaying every historical intent on every orchestrator tick.
 const legacy=answers.query("SELECT approval_id FROM control_attention WHERE consumer_owner='orchestrator' AND item_id LIKE 'orchestrator:%' AND state='open' AND effect_state='not_started' AND json_type(evidence,'$.target_version') IS NULL").all() as {approval_id:string}[];
 const source=db.query("SELECT i.* FROM approval_intents i JOIN approvals a ON a.approval_id=i.approval_id WHERE i.approval_id=? AND i.repaired_at IS NOT NULL AND a.consumed_at IS NULL AND a.expires_at>?");
 for(const item of legacy){const row=source.get(item.approval_id,now);if(row)rows.push(row);}
 for(const row of rows){const id=`orchestrator:${row.approval_id}`,existing=getAttention(answers,id);
   if(row.repaired_at!==null&&(!existing||existing.evidence.target_version!==undefined||existing.state!=="open"||existing.effect_state!=="not_started"))continue;
   const task=getTask(db,row.task_id);if(!task){if(row.repaired_at!==null)continue;throw new Error(`intent task missing: ${row.task_id}`);}const options=JSON.parse(row.options) as string[],evidence=parse(row.evidence);const work=task.work_id?getWork(answers,task.work_id):null;
   if(task.work_id&&(!work||work.revision!==task.contract_revision||work.state!=="active")){if(row.repaired_at!==null)continue;throw new Error("contract_revision_invalid");}
   const expected={consumerOwner:"orchestrator" as const,approvalId:row.approval_id,stableId:task.stable_id??task.task_id,question:row.question,options,effect:effectFor(row.gate),scope:{gate:row.gate,task_id:task.task_id,repo:task.repo,base:task.base_ref,branch:task.branch,work_id:task.work_id,contract_revision:task.contract_revision},evidence,expiresAt:row.expires_at,workId:task.work_id??undefined,contractRevision:task.contract_revision??undefined,decisionMode:"human_only" as const,toolCallId:`orchestrator:${row.approval_id}:task`,attemptId:task.attempt_id??undefined};
   if(row.repaired_at!==null){const eventId=answers.transaction(()=>repairAttentionTargetBinding(answers,getAttention(answers,id),expected,"trigger",now)).immediate();if(eventId){db.run("UPDATE approval_intents SET control_event_id=? WHERE approval_id=?",[eventId,row.approval_id]);repaired++;}continue;}
   // Pre-repair targets from older executions lack canonical scope/evidence; only
   // reject a conflicting modern target, then replace the legacy projection.
   const eventId=answers.transaction(()=>{const current=getTarget(answers,"orchestrator",row.approval_id),card=getAttention(answers,id);
     if(current&&current.state!=="active"||card&&(card.state!=="open"||card.effect_state!=="not_started"))return undefined;
     if(current?.decisionMode==="human_only"&&!targetMatchesIntent(current,expected))throw new Error(`approval intent mismatch: ${row.approval_id}`);
     const target=registerTarget(answers,expected);
     if(!work)return null;
     const item=upsertAttention(answers,{item_id:id,work_id:work.work_id,state:"open",effect_state:"not_started",urgency:"inbox",conclusion:row.gate==="ready"?"Verified changes need approval":"A controlled execution decision is required",trigger:row.question,impact:"The controlled task remains held until its effect is verified.",recommendation:options[0]??null,options,owner:work.contract?.decision_owner??"operator",expires_at:row.expires_at,source_link:task.worktree,approval_id:row.approval_id,consumer_owner:"orchestrator",contract_revision:work.revision,decision_mode:"human_only",evidence:{...evidence,target_version:target.targetVersion},expected_revision:card?.revision},now);
     return enqueueControlEvent(answers,{entity_id:item.item_id,entity_version:item.revision,kind:"attention.opened",work_id:work.work_id,item_id:item.item_id,payload:{attention:item}},now);
   }).immediate();if(eventId===undefined)continue;db.run("UPDATE approval_intents SET repaired_at=?,control_event_id=? WHERE approval_id=?",[now,eventId,row.approval_id]);repaired++;
 }
 return repaired;
}
export function requestApproval(db:Database,_spool:SpoolWriter,taskId:string,gate:ApprovalGate,question:string,options:string[],expiresInMs=24*3600*1000,answers=openMailbox()):string{
 const task=getTask(db,taskId);if(!task)throw new Error(`Task not found: ${taskId}`);const existing=db.query("SELECT approval_id FROM approvals WHERE task_id=? AND gate=? AND consumed_at IS NULL AND expires_at>?").get(taskId,gate,Date.now()) as {approval_id:string}|null;if(existing){repairApprovalIntents(db,answers);return existing.approval_id;}
 const now=Date.now(),approvalId=randomUUID(),expires=now+expiresInMs,path=join(homedir(),".overload","artifacts",taskId);const file=(n:string)=>{const p=join(path,n);return existsSync(p)?readFileSync(p,"utf8"):""};const evidence={diff:file("diff.patch"),commits:file("commits.txt"),status:file("status.txt"),checks:file("checks.txt"),runner:file("runner.log")};
 db.transaction(()=>{db.run("INSERT INTO approvals(approval_id,task_id,gate,question,options,requested_at,expires_at) VALUES(?,?,?,?,?,?,?)",[approvalId,taskId,gate,question,JSON.stringify(options),now,expires]);db.run("INSERT INTO approval_intents(approval_id,task_id,gate,question,options,expires_at,evidence,created_at) VALUES(?,?,?,?,?,?,?,?)",[approvalId,taskId,gate,question,JSON.stringify(options),expires,JSON.stringify(evidence),now]);})();repairApprovalIntents(db,answers,now);return approvalId;
}
export function updateAttention(answers:Database,approvalId:string,state:"open"|"applying"|"resolved",effect:"not_started"|"applying"|"succeeded"|"failed"|"unknown",now:number,detail:string|null=null){const old=getAttention(answers,`orchestrator:${approvalId}`);if(!old||(old.state===state&&old.effect_state===effect&&old.effect_detail===detail))return;upsertAttention(answers,{...old,expected_revision:old.revision,state,effect_state:effect,effect_detail:detail},now);}
function terminalOutcome(answers:Database,receiptId:string):string|null{const row=answers.query("SELECT outcome FROM decision_receipts WHERE receipt_id=?").get(receiptId) as {outcome:string|null}|null;return row?.outcome??null;}
function effectObservation(task: Task, approvalId: string, receiptId: string, forcedUnknown: boolean, observedAt: number): EffectObservation | null {
 const state = task.state === "done" ? "succeeded" : ["blocked", "failed", "abandoned"].includes(task.state) ? "failed" : task.state === "awaiting_human" || forcedUnknown ? "unknown" : null;
 if (!state) return null;
 const remaining = state === "failed" ? "Review the failed task before choosing the next action." : state === "unknown" ? "Confirm the task effect before retrying." : undefined;
 // The human is owed the reason, not just the verdict: carry the task's own blocked/terminal cause.
 const reason = state === "failed" ? task.blocked_reason ?? task.terminal_reason ?? task.state : task.state === "awaiting_human" ? "answer recorded but the task is held again" : undefined;
 return { receiptId, toolCallId:`orchestrator:${approvalId}:task:${task.state}`, attemptId:task.attempt_id??undefined, state, evidence:{task_id:task.task_id,task_state:task.state,...(remaining?{remaining_responsibility:remaining}:{}),...(reason?{reason}:{})}, observedAt };
}
function projectApprovalEffect(db: Database, answers: Database, task: Task, approvalId: string, receiptId: string, forcedUnknown: boolean, now: number): boolean {
 const observation=effectObservation(task,approvalId,receiptId,forcedUnknown,now);if(!observation)return false;
 const item=getAttention(answers,`orchestrator:${approvalId}`);if(!item||item.state==="superseded")return false;
 const source=db.query("SELECT control_event_id FROM approval_intents WHERE approval_id=?").get(approvalId) as {control_event_id:string|null}|null;
 if(!source?.control_event_id)throw new Error(`approval effect source event missing: ${approvalId}`);
 if(!observeReceiptEffect(answers,observation))throw new Error(`approval effect observation rejected: ${approvalId}`);
 projectAttentionEffect(answers,{work_id:item.work_id,item_id:item.item_id,item_revision:item.revision,approval_id:approvalId,receipt_id:receiptId,outbox_event_id:source.control_event_id},observation,now);
 return true;
}
/** Reconcile receipt/card only from observed task state; never manufacture success. */
export function reconcileApprovalEffects(db:Database,answers:Database,now=Date.now()):void{
 for(const approval of db.query("SELECT * FROM approvals WHERE consumed_at IS NOT NULL").all() as Array<{approval_id:string;task_id:string}>){
  const task=getTask(db,approval.task_id);if(!task)continue;const currentReceipt=receipt(answers,"orchestrator",approval.approval_id);if(!currentReceipt)continue;
  const forcedUnknown=terminalOutcome(answers,currentReceipt.receiptId)==="unknown";
  if(projectApprovalEffect(db,answers,task,approval.approval_id,currentReceipt.receiptId,forcedUnknown,now))continue;
  updateAttention(answers,approval.approval_id,"applying","applying",now);
 }
}
export function replayAppliedReceipts(db:Database,answers:Database,now=Date.now()):void{for(const prior of db.query("SELECT receipt_id FROM applied_receipts").all() as Array<{receipt_id:string}>){const outcome=terminalOutcome(answers,prior.receipt_id);if(!outcome)markReceipt(answers,prior.receipt_id,"unknown",now);}}
export function consumeAnswers(db:Database,answers:Database,spool:SpoolWriter,now=Date.now()):void{
 repairApprovalIntents(db,answers,now);const policy=loadPolicy(undefined,answers);
 replayAppliedReceipts(db,answers,now);reconcileApprovalEffects(db,answers,now);
 for(const approval of db.query("SELECT * FROM approvals WHERE consumed_at IS NULL AND expires_at>?").all(now) as any[]){const target=getTarget(answers,"orchestrator",approval.approval_id);if(!target)continue;let r=receipt(answers,"orchestrator",approval.approval_id);if(!r)r=consumeDecision(answers,{consumerOwner:"orchestrator",approvalId:approval.approval_id,targetVersion:target.targetVersion,policyHash:policy.hash,now,liveValid:()=>getTask(db,approval.task_id)?.state==="awaiting_human",policyValid:(t,p)=>!!p&&t.decisionMode!=="human_only"&&policyAuthorizes(policy,t,p.answer,p.policyHash)});if(!r)continue;const task=getTask(db,approval.task_id);if(!task)continue;
   // The task can leave awaiting_human before a recorded answer is applied (human
   // abandon, gate expiry, crash recovery). Applying it would be an illegal
   // transition that aborts the whole pass, stranding every other decision.
   if(task.state!=="awaiting_human"){db.run("UPDATE approvals SET consumed_at=?,actor=? WHERE approval_id=?",[now,r.actor,approval.approval_id]);closeTarget(answers,"orchestrator",approval.approval_id,"stale");updateAttention(answers,approval.approval_id,"resolved","failed",now,`task left the gate as ${task.blocked_reason??task.terminal_reason??task.state} before your answer was applied`);markReceipt(answers,r.receiptId,"failed",now);continue;}
   db.transaction(()=>{if(!db.query("SELECT 1 FROM applied_receipts WHERE receipt_id=?").get(r!.receiptId)){transition(db,approval.task_id,`answer=${r!.answer}`,{actor:r!.actor,approval_id:approval.approval_id,receipt_id:r!.receiptId},now);db.run("INSERT INTO applied_receipts(receipt_id,task_id,answer,applied_at,result) VALUES(?,?,?,?,?)",[r!.receiptId,approval.task_id,r!.answer,now,"transitioned"]);db.run("UPDATE approvals SET consumed_at=?,actor=? WHERE approval_id=?",[now,r!.actor,approval.approval_id]);}})();
   updateAttention(answers,approval.approval_id,"applying","applying",now);if(!terminalOutcome(answers,r.receiptId))markReceipt(answers,r.receiptId,"unknown",now);spool.emit(task.stable_id??task.task_id,"decision_resolved",{request_id:approval.approval_id,state:"applying",receipt_id:r.receiptId});
 }
}
export function expireApprovals(db:Database,_spool:SpoolWriter,now=Date.now(),answers=openMailbox()):void{
 for(const a of db.query("SELECT * FROM approvals WHERE consumed_at IS NULL AND expires_at<=?").all(now) as {approval_id:string;task_id:string;expires_at:number}[]){
   const task=getTask(db,a.task_id);
   const oldAttempt=!!task?.attempt_id&&!!db.query(`SELECT 1 FROM task_events WHERE task_id=?
     AND event IN ('human_reopen','runner_dead','runner_exit') AND json_valid(detail)
     AND json_extract(detail,'$.next_attempt_id')=? AND at>=? LIMIT 1`).get(a.task_id,task.attempt_id,a.expires_at);
   if(task?.state==="awaiting_human"&&!oldAttempt)transition(db,a.task_id,"gate_expire",{reason:"gate_expired"},now);
   closeTarget(answers,"orchestrator",a.approval_id,"expired");
   const attn=getAttention(answers,`orchestrator:${a.approval_id}`);
   if(attn&&(attn.state==="open"||attn.state==="applying"))supersedeAttentionById(answers,attn.item_id,attn.revision,{reason:"gate_expired",actor:"orchestrator-expire"},now);
 }
 expireActiveTargets(answers,now);
}

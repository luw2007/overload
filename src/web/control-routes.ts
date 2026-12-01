import { isAbsolute } from "node:path";
import { openAnswersDb, defaultAnswersPath } from "../orchestrator/approval";
import { checkPermission, reconcileGrants, reportUseEffect } from "../decision-bot/permission-grants";
import { cancelTarget, closeTarget, consumeConflictBody, consumeDecisionResult, expireActiveTargets, reconcileExtensionGateClosures,
  getTarget, isConsumeConflict, observeAndProjectReceiptEffect, registerTarget, writeHumanAnswer, setBotDisabled } from "../decision-bot/mailbox";
import type { ConsumerOwner } from "../decision-bot/mailbox";
import { approvePolicyCandidate, enablePolicyCandidate, getPolicyCandidate, loadPolicy, matchingRule, policyAuthorizes, rulesReport, disablePolicyRule, enablePolicyRule, proposeRuleFromAttention } from "../decision-bot/policy";
import { DecisionBotService } from "../decision-bot/service";
import { reconcileProactiveOutbox } from "../proactive/outbox-bridge";
import { ProactiveStore } from "../proactive/store";
import { loadProactiveConfig } from "../proactive/types";
import { recordAcceptance } from "../manage/manifest";
import { actOnAttention, ControlError, createWork, getAttention, getAttentionMaterial, getWork, listAttention, listWorks, openControl, openStore, recordAttentionFeedback, recordStopCondition, redirectWork, resolveAttention, reviseContract, promoteWork, previewContractRevision } from "../control/store";
import type { AttentionDecisionInput, Contract } from "../control/types";
import { publishControlEvents } from "../control/outbox";
import { Coordinator } from "../orchestrator/coordinator";
import { ingestExternalObservation, listExternalObservations } from "../control/external-observations";
import { claimSemanticAssessments, listSemanticAssessments, scheduleSemanticAssessment, settleSemanticAssessment } from "../control/semantic-assessments";
import { validateExternalObservationInput } from "../shared/external-observation-contract";
import { bodyObject, controlError, expectedRevision, json, routeParameter, staleAttentionBody, withReadonlyDb } from "./http-helpers";
import { trustedTargetBinding } from "./wait-routes";

export type ControlRoutesContext = {
  controlPath: string;
  ledgerPath: string;
  orchestratorPath: string;
  policyPath?: string;
  actor?: string;
  options: { conditionWaits?: boolean };
};

export async function handleControlAndDecisionRoutes(
  request: Request,
  url: URL,
  ctx: ControlRoutesContext,
): Promise<Response | null> {
  const { controlPath, ledgerPath, orchestratorPath, policyPath, actor, options } = ctx;
        if (url.pathname === "/api/external-observations") {
          if (request.method === "GET") {
            const state = url.searchParams.get("state") ?? undefined;
            if (state !== undefined && !["unmatched", "attention_open", "historical", "recovered"].includes(state)) return json({ error: "invalid", message: "invalid state" }, { status: 400 });
            const workId = url.searchParams.get("work_id") ?? undefined;
            const limitText = url.searchParams.get("limit");
            const limit = limitText === null ? undefined : Number(limitText);
            const db = openAnswersDb(controlPath);
            try { return json({ observations: listExternalObservations(db, { ...(workId ? { work_id: workId } : {}), ...(state ? { state: state as "unmatched" | "attention_open" | "historical" | "recovered" } : {}), ...(limit === undefined ? {} : { limit }) }) }); }
            catch (error) { return controlError(error); }
            finally { db.close(); }
          }
          if (request.method === "POST") {
            if (!request.headers.get("sec-fetch-site") && !request.headers.get("sec-fetch-mode")) return json({ error: "forbidden" }, { status: 403 });
            let body: unknown;
            try { body = await request.json(); validateExternalObservationInput(body); }
            catch (error) { return json({ error: "invalid", message: error instanceof Error ? error.message : "invalid external observation" }, { status: 400 }); }
            const db = openAnswersDb(controlPath);
            try { return json(ingestExternalObservation(db, body, Date.now())); }
            catch (error) { return controlError(error); }
            finally { db.close(); }
          }
          return json({ error: "not_found" }, { status: 404 });
        }
        const semanticRoute = url.pathname.match(/^\/api\/attention\/([^/]+)\/semantic-assessments(?:\/(claim|settle))?$/);
        if (semanticRoute) {
          const itemId = routeParameter(semanticRoute[1]);
          const action = semanticRoute[2] ?? null;
          if (request.method === "GET" && action === null) {
            const db = openAnswersDb(controlPath);
            try { return json({ assessments: listSemanticAssessments(db, itemId) }); }
            finally { db.close(); }
          }
          if (request.method !== "POST") return json({ error: "not_found" }, { status: 404 });
          if (!request.headers.get("sec-fetch-site") && !request.headers.get("sec-fetch-mode")) return json({ error: "forbidden" }, { status: 403 });
          const body = await bodyObject(request);
          const db = openAnswersDb(controlPath);
          try {
            if (action === null) {
              if (typeof body.model !== "string") return json({ error: "invalid", message: "model is required" }, { status: 400 });
              return json({ assessment: scheduleSemanticAssessment(db, itemId, body.model, Date.now()) });
            }
            if (action === "claim") {
              if (typeof body.model !== "string") return json({ error: "invalid", message: "model is required" }, { status: 400 });
              return json({ claims: claimSemanticAssessments(db, { model: body.model, ...(typeof body.limit === "number" ? { limit: body.limit } : {}), ...(typeof body.lease_ms === "number" ? { lease_ms: body.lease_ms } : {}) }, Date.now()) });
            }
            if (typeof body.assessment_id !== "string" || typeof body.lease_token !== "string") return json({ error: "invalid", message: "assessment_id and lease_token are required" }, { status: 400 });
            return json({ assessment: settleSemanticAssessment(db, {
              assessment_id: body.assessment_id, lease_token: body.lease_token,
              ...(body.result && typeof body.result === "object" ? { result: body.result as { verdict: "ordinary" | "needs_attention" | "uncertain"; rationale: string; confidence: number } } : {}),
              ...(typeof body.unavailable === "string" ? { unavailable: body.unavailable } : {}),
            }, Date.now()) });
          } catch (error) { return controlError(error); }
          finally { db.close(); }
        }
        if (request.method === "GET" && url.pathname === "/api/rules") {
          const db=openAnswersDb(controlPath);try{return json(rulesReport(db,loadPolicy(options.policyPath,db),Date.now()));}finally{db.close();}
        }
        if (request.method === "POST" && /^\/api\/rules\/[^/]+\/(approve|enable|disable)$/.test(url.pathname)) {
          const parts=url.pathname.split("/"),id=routeParameter(parts[3]);const db=openAnswersDb(controlPath);
          try {
            const input=await bodyObject(request);
            if(parts[4]==="approve"){const approved=approvePolicyCandidate(db,id,"operator",Date.now()+86400000);return approved?json(getPolicyCandidate(db,id)):json({error:"candidate cannot be approved"},{status:409});}
            const policy=loadPolicy(options.policyPath,db);
            const result=parts[4]==="disable"?disablePolicyRule(db,policy,id,"operator",typeof input.reason==="string"?input.reason:undefined):enablePolicyRule(db,policy,id,"operator");
            return result.ok?json(result):json({error:result.reason},{status:409});
          }finally{db.close();}
        }
        const proposalRoute=url.pathname.match(/^\/api\/attention\/([^/]+)\/propose-rule$/);
        if(request.method==="POST"&&proposalRoute){const db=openAnswersDb(controlPath);try{const input=await bodyObject(request);if(typeof input.answer!=="string")return json({error:"answer is required"},{status:400});const result=proposeRuleFromAttention(db,routeParameter(proposalRoute[1]),input.answer,"operator");return result.ok?json(result.candidate,{status:201}):json({error:result.reason},{status:409});}finally{db.close();}}
        if (request.method === "POST" && /^\/api\/decision-bot\/(disable|enable)$/.test(url.pathname)) {
          const db=openAnswersDb(controlPath);const disabled=url.pathname.endsWith("/disable");try{const body=await bodyObject(request);setBotDisabled(db,disabled,String(body.reason??(disabled?"disabled by operator":"enabled by operator")));return json({disabled});}finally{db.close();}
        }
        if (request.method === "GET" && url.pathname === "/api/works") {
          const control = openControl(controlPath); try { return json(listWorks(control)); } finally { control.close(); }
        }
        if (request.method === "GET" && url.pathname === "/api/candidates") {
          const control = openControl(controlPath); try { return json((control.query("SELECT candidate_id FROM policy_candidates ORDER BY created_at DESC").all() as Array<{candidate_id:string}>).map((row) => getPolicyCandidate(control, row.candidate_id))); } finally { control.close(); }
        }
        const candidateRoute = url.pathname.match(/^\/api\/candidates\/([^/]+)\/(approve|enable)$/);
        if (request.method === "POST" && candidateRoute) {
          const input = await bodyObject(request); const control = openControl(controlPath);
          try { const id = routeParameter(candidateRoute[1]!); if (candidateRoute[2] === "approve") { const observationUntil = Number(input.observation_until); if (!approvePolicyCandidate(control, id, String(input.actor ?? ""), observationUntil)) throw new ControlError("conflict", "candidate cannot be approved"); return json(getPolicyCandidate(control, id)); } const rule = enablePolicyCandidate(control, id); if (!rule) throw new ControlError("blocked", "candidate observation incomplete or already enabled"); return json({ candidate: getPolicyCandidate(control, id), rule }); }
          catch (error) { return controlError(error); } finally { control.close(); }
        }
        if (request.method === "POST" && url.pathname === "/api/works") {
          const input = await bodyObject(request); const control = openControl(controlPath);
          try { return json(createWork(control, input as Parameters<typeof createWork>[1]), { status: 201 }); } catch (error) { return controlError(error); } finally { control.close(); }
        }
        const promoteRoute = url.pathname.match(/^\/api\/works\/([^/]+)\/promote$/);
        if (request.method === "POST" && promoteRoute) {
          const db=openControl(controlPath);try{const body=await bodyObject(request);return json(promoteWork(db,routeParameter(promoteRoute[1]),Number(body.expected_revision),body.contract as Contract,String(body.reason??"")));}catch(error){return controlError(error);}finally{db.close();}
        }
        const previewRoute=url.pathname.match(/^\/api\/works\/([^/]+)\/contract-preview$/);
        if(request.method==="POST"&&previewRoute){const db=openControl(controlPath);try{const input=await bodyObject(request);return json(previewContractRevision(db,routeParameter(previewRoute[1]),expectedRevision(input.expected_revision),input.contract as Contract));}catch(error){return controlError(error);}finally{db.close();}}
        const workRoute = url.pathname.match(/^\/api\/works\/([^/]+)(?:\/(contract|redirect|stop))?$/);
        if (workRoute) {
          const workId = routeParameter(workRoute[1]!); const operation = workRoute[2]; const control = openControl(controlPath);
          try {
            if (request.method === "GET" && !operation) { const work = getWork(control, workId); return work ? json(work) : json({ error: "not_found" }, { status: 404 }); }
            const input = await bodyObject(request); const revision = expectedRevision(input.expected_revision);
            if (request.method === "POST" && operation === "contract") return json(reviseContract(control, workId, revision, input.contract as Contract, String(input.reason ?? "")));
            if (request.method === "POST" && operation === "redirect") return json(redirectWork(control, workId, revision, { reason: String(input.reason ?? ""), affected_work_ids: input.affected_work_ids as string[], action: input.action as "activate" | "pause" | "stop", evidence: input.evidence as
                    | Record<string, unknown> | undefined }));
            if (request.method === "POST" && operation === "stop") return json(recordStopCondition(control, workId, String(input.condition_id ?? ""), (input.evidence ?? {}) as Record<string, unknown>, Date.now(), revision));
          } catch (error) { return controlError(error); } finally { control.close(); }
        }
        const attentionRoute = url.pathname.match(/^\/api\/attention\/([^/]+)\/(ack|defer|resolve|feedback)$/);
        if (request.method === "POST" && attentionRoute) {
          const itemId = routeParameter(attentionRoute[1]!);
          const action = attentionRoute[2]!;
          // Resolve consumes a human decision. Reject servers without a trusted
          // actor before parsing the decision body or loading its material identity.
          if (action === "resolve" && (!actor || !actor.trim())) {
            return json({ error: "not_implemented", message: "decision action requires server-side actor identity" }, { status: 501 });
          }
          const control = openControl(controlPath);
          let revision: number | null = null;
          try {
            const input = await bodyObject(request);
            const suppliedRevision = input.attention_revision ?? input.expected_revision;
            if (typeof suppliedRevision !== "number") return json({ error: "invalid", message: "attention_revision required" }, { status: 400 });
            revision = expectedRevision(suppliedRevision);
            if (action === "resolve" && input.selected_option === "narrow" && (!Number.isSafeInteger(input.expected_contract_revision) || !Array.isArray(input.affected_cards))) {
              throw new ControlError("invalid", "Review the contract and affected cards before applying narrow.");
            }
            if (action === "feedback") {
              recordAttentionFeedback(control, itemId, revision, input.useful === true, typeof input.reason === "string" ? input.reason : undefined);
              return json(getAttention(control, itemId));
            }
            const current = getAttention(control, itemId);
            if (action === "resolve" && current) {
              if (current.owner !== actor!.trim()) throw new ControlError("blocked", "permission_denied: actor is not the decision owner");
            }
            const suppliedFingerprint = typeof input.material_fingerprint === "string" ? input.material_fingerprint : "";
            const material = action === "resolve" && current ? getAttentionMaterial(control, itemId) : null;
            if (action === "resolve" && current && (!material || current.revision !== revision || material.fingerprint !== suppliedFingerprint)) {
              return json(staleAttentionBody(current, revision), { status: 409 });
            }
            if (action === "resolve" && current) {
              if (current.state !== "open" || current.effect_state !== "not_started") throw new ControlError("blocked", "attention decision is not open");
              if (current.expires_at !== null && current.expires_at <= Date.now()) throw new ControlError("blocked", "attention decision has expired");
            }
            if (itemId.startsWith("mgmt:accept:") && action === "resolve") {
              if (current && current.revision !== revision) return json(staleAttentionBody(current, revision), { status: 409 });
              if (input.selected_option === "defer") return json(current);
              if (input.selected_option !== "accept" && input.selected_option !== "reject") {
                throw new ControlError("invalid", "invalid acceptance decision");
              }
              const manifestId = itemId.slice(itemId.lastIndexOf(":") + 1);
              return json(recordAcceptance(
                control,
                manifestId,
                input.selected_option === "accept" ? "accepted" : "rejected",
                actor!.trim(),
                typeof input.reason === "string" ? { reason: input.reason } : {},
                { attention_revision: revision, material_fingerprint: suppliedFingerprint },
                Date.now(),
              ));
            }
            if (action === "resolve") {
              if (!actor || !actor.trim()) return json({ error: "not_implemented", message: "decision action requires server-side actor identity" }, { status: 501 });
              if (current?.evidence.kind === "coordinator_delivery") {
                const tasks = openStore(orchestratorPath);
                try {
                  const coordinator = new Coordinator(tasks, control);
                  if (input.selected_option === "accept")
                    return json(coordinator.acceptDelivery(current.work_id, itemId, revision!, actor!.trim()).attention);
                  if (input.selected_option === "reject")
                    return json(coordinator.rejectDelivery(current.work_id, itemId, revision!, actor!.trim()));
                  throw new ControlError("invalid", "invalid coordinator decision");
                } finally {
                  tasks.close();
                }
              }
              const decision: AttentionDecisionInput = {
                attention_revision: revision,
                material_fingerprint: suppliedFingerprint,
                selected_option: typeof input.selected_option === "string" ? input.selected_option : "",
                reason: typeof input.reason === "string" ? input.reason : undefined,
                replacement_contract: input.replacement_contract as Contract | undefined,
                expected_contract_revision: input.expected_contract_revision as number | undefined,
                affected_cards: input.affected_cards as Array<{ item_id: string; revision: number }> | undefined,
              };
              return json(resolveAttention(control, itemId, decision, actor!));
            }
            return json(actOnAttention(control, itemId, revision, action as "ack" | "defer", {
              defer_until: typeof input.defer_until === "number" ? input.defer_until : undefined,
              reason: typeof input.reason === "string" ? input.reason : undefined,
            }, actor));
          } catch (error) {
            if (error instanceof ControlError && error.code === "conflict") {
              if (error.details) return json(error.details, { status: 409 });
              const current = revision === null ? null : getAttention(control, itemId);
              if (current && revision !== null) return json(staleAttentionBody(current, revision), { status: 409 });
            }
            return controlError(error);
          } finally { control.close(); }
        }
        if (request.method === "POST" && url.pathname === "/api/decision/target") {
          if (!request.headers.get("sec-fetch-site") && !request.headers.get("sec-fetch-mode")) return json({error:"forbidden"},{status:403});let body:any;try{body=await request.json();}catch{return json({error:"invalid JSON"},{status:400});}if(body?.consumerOwner!=="extension"||typeof body.approvalId!=="string"||!Array.isArray(body.options))return json({error:"invalid target"},{status:400});const mailbox=openAnswersDb(controlPath);try{const effect=String(body.effect??"gated_tool"),binding=trustedTargetBinding(mailbox,body.approvalId,effect),
              evidence =
                body.evidence &&
                typeof body.evidence === "object" &&
                !Array.isArray(body.evidence)
                  ? body.evidence
                  : {};
            const sessionId =
                typeof evidence.session_id === "string"
                  ? evidence.session_id
                  : "",
              toolCallId =
                typeof body.toolCallId === "string" ? body.toolCallId : "",
              // Only a channel runtime stamps session_id; a bare toolCallId (e.g. a terminal ask) claims no channel turn.
              channelClaim = !!sessionId;
            const turn =
              sessionId && toolCallId
                ? (mailbox
                    .query(
                      "SELECT t.id FROM conversations c JOIN conversation_turns t ON t.conversation_id=c.id WHERE json_extract(c.session_reference,'$.sessionId')=? AND t.state IN ('submitting','running') ORDER BY t.sequence DESC LIMIT 1",
                    )
                    .get(sessionId) as { id: string } | null)
                : null;
            if (channelClaim && !turn)
              return json({ error: "active_turn_required" }, { status: 409 });
            mailbox.exec(
              "CREATE TABLE IF NOT EXISTS approval_channel_bindings(consumer_owner TEXT NOT NULL,approval_id TEXT NOT NULL,target_version TEXT NOT NULL,session_id TEXT NOT NULL,turn_id TEXT NOT NULL,tool_call_id TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'active',created_at INTEGER NOT NULL,PRIMARY KEY(consumer_owner,approval_id,target_version))",
            );const normalized={consumerOwner:"extension" as const,approvalId:body.approvalId,stableId:typeof body.stableId==="string"?body.stableId:undefined,requestUid:typeof body.requestUid==="string"?body.requestUid:undefined,question:String(body.question??""),options:body.options,effect,scope:body.scope??{},evidence: { ...evidence, ...(turn ?{ turn_id: turn.id } : {}) },expiresAt:Number(body.expiresAt),workId:binding.workId,contractRevision:binding.contractRevision,decisionMode:"human_only" as "human_only"|"scoped_auto",
              toolCallId:
                typeof body.toolCallId === "string"
                  ? body.toolCallId
                  : undefined,
              attemptId:
                typeof body.attemptId === "string" ? body.attemptId : undefined,
            };const policy=loadPolicy(options.policyPath,mailbox);/* Structured asks stay human decisions: no policy rule may let the bot answer them. */if(!binding.humanOnly&&effect!=="ask_answer"&&normalized.scope?.gate!=="ask"&&matchingRule(policy,normalized as any))normalized.decisionMode="scoped_auto";
            const target = mailbox
              .transaction(() => {
                const registered = registerTarget(mailbox,normalized);
                if (turn)
                  mailbox.run(
                    "INSERT OR IGNORE INTO approval_channel_bindings VALUES('extension',?,?,?,?,?,'active',?)",
                    [
                      registered.approvalId,
                      registered.targetVersion,
                      sessionId,
                      turn.id,
                      toolCallId,
                      Date.now(),
                    ],
                  );
                return registered;
              })
              .immediate();
            return json(target);}finally{mailbox.close();}
        }
        if (request.method === "POST" && url.pathname.startsWith("/api/orchestrator/answer/")) {
          try{await request.clone().json();}catch{return json({error:'invalid JSON'},{status:400});}
          if (!request.headers.get("sec-fetch-site") && !request.headers.get("sec-fetch-mode")) return json({ error: "forbidden" }, { status: 403 });
          const body = await bodyObject(request);
          const approvalId = routeParameter(url.pathname.slice("/api/orchestrator/answer/".length));
          if (!approvalId || typeof body.answer !== "string") return json({ error: "missing answer" }, { status: 400 });
          const mailbox = openAnswersDb(controlPath);
          try {
            const owner: ConsumerOwner = body.consumer_owner === "extension"
              ? "extension"
              : body.consumer_owner === "proactive"
                ? "proactive"
                : "orchestrator";
            const txOutcome = mailbox.transaction(() => {
              const linked = mailbox.query("SELECT item_id FROM control_attention WHERE approval_id=? AND consumer_owner=?").all(approvalId, owner) as Array<{ item_id: string }>;
              let answerActor = "ui", targetVersion: string | undefined;
              if (linked.length) {
                if (!actor?.trim()) return { response: json({ error: "not_implemented", message: "decision action requires server-side actor identity" }, { status: 501 }) };
                if (linked.length !== 1) throw new ControlError("blocked", "approval target has ambiguous attention bindings");
                const item = getAttention(mailbox, linked[0]!.item_id)!;
                answerActor = actor.trim();
                const work = getWork(mailbox, item.work_id);
                if (item.owner !== answerActor || (work?.contract?.decision_owner && work.contract.decision_owner !== answerActor)) throw new ControlError("blocked", "permission_denied: actor is not the decision owner");
                const revision = expectedRevision(body.attention_revision ?? body.expected_revision);
                const material = getAttentionMaterial(mailbox, item.item_id);
                if ((body.item_id !== undefined && body.item_id !== item.item_id) || item.revision !== revision || !material || material.fingerprint !== body.material_fingerprint) return { response: json(staleAttentionBody(item, revision), { status: 409 }) };
                if (item.state !== "open" || item.effect_state !== "not_started") throw new ControlError("blocked", "attention decision is not open");
                if (item.expires_at !== null && item.expires_at <= Date.now()) throw new ControlError("blocked", "attention decision has expired");
                if (!work || work.state !== "active" || work.revision !== item.contract_revision) throw new ControlError("blocked", "attention work or contract is no longer active");
                if (!item.options.includes(body.answer as string)) throw new ControlError("invalid", "answer is not an available attention option");
                const target = getTarget(mailbox, owner, approvalId);
                targetVersion = typeof item.evidence.target_version === "string" ? item.evidence.target_version : undefined;
                if (!targetVersion) throw new ControlError("blocked", "approval target binding must be refreshed in the original session before answering");
                if (!target || (target.workId !== undefined && target.workId !== item.work_id)
                  || (target.contractRevision !== undefined && target.contractRevision !== work.revision)
                  || target.targetVersion !== targetVersion) return { response: json(staleAttentionBody(item, revision), { status: 409 }) };
              } else if (approvalId.startsWith("runtime:")) {
                return { response: json({ error: "stale_decision" }, { status: 409 }) };
              }
              const result = writeHumanAnswer(mailbox, owner, approvalId, body.answer as string, answerActor, Date.now(), targetVersion);
              if (!result.ok) {
                return { response: json({ error: result.reason }, { status: result.reason === "already_consumed" || result.reason === "target_version_mismatch" ? 409 : 400 }) };
              }
              return { ok: true as const };
            }).immediate();
            if ("response" in txOutcome) return txOutcome.response;
            if (owner === "proactive") {
              const pConfig = loadProactiveConfig(undefined, { controlPath, actor });
              const pStore = new ProactiveStore(pConfig.stateDir, { db: mailbox, controlPath });
              await reconcileProactiveOutbox(pConfig, pStore);
              const updatedItem = getAttention(mailbox, `proactive:${approvalId}`);
              return json({ ok: true, ...(updatedItem ? { state: updatedItem.state, effect_state: updatedItem.effect_state, effect_detail: updatedItem.effect_detail } : {}) });
            }
            return json({ ok: true });
          } catch (error) { return controlError(error); }
          finally { mailbox.close(); }
        }
        if (request.method === "POST" && url.pathname.startsWith("/api/decision/cancel/")) {
          if (!request.headers.get("sec-fetch-site") && !request.headers.get("sec-fetch-mode")) return json({ error: "forbidden" }, { status: 403 });
          let body: unknown;
          try { body = await request.json(); } catch { return json({ error: "invalid JSON" }, { status: 400 }); }
          if (!body || typeof body !== "object" || !("consumer_owner" in body) || body.consumer_owner !== "extension" || !("target_version" in body) || typeof body.target_version !== "string") return json({ error: "invalid cancellation" }, { status: 400 });
          const mailbox = openAnswersDb(controlPath);
          try {
            const closed = cancelTarget(mailbox, "extension", routeParameter(url.pathname.slice("/api/decision/cancel/".length)), body.target_version);
            return json({ closed }, { status: closed ? 200 : 409 });
          } finally { mailbox.close(); }
        }
        if(request.method==="POST"&&url.pathname.startsWith("/api/decision/consume/")){if(!request.headers.get("sec-fetch-site")&&!request.headers.get("sec-fetch-mode"))return json({error:"forbidden"},{status:403});let body:any;try{body=await request.json();}catch{return json({error:"invalid JSON"},{status:400});}const id=routeParameter(url.pathname.slice("/api/decision/consume/".length));if(!id||body?.consumer_owner!=="extension"||typeof body.target_version!=="string")return json({error:"invalid consume"},{status:400});const mailbox=openAnswersDb(controlPath);try{const policy=loadPolicy(options.policyPath,mailbox);const r=consumeDecisionResult(mailbox,{consumerOwner:"extension",approvalId:id,targetVersion:body.target_version,policyHash:policy.hash,liveValid:()=>true,policyValid:(t,p)=>!!p&&policyAuthorizes(policy,t,p.answer,p.policyHash)});if(r.ok)return json(r.receipt);
          // A lost race is a conflict carrying current state (§4.5), not "the answer is not written yet".
          if(isConsumeConflict(r.reason))return json(consumeConflictBody(mailbox,"extension",id,body.target_version,r.reason),{status:409});
          return json({error:"not ready",reason:r.reason},{status:404});}finally{mailbox.close();}}
        if (request.method === "POST" && (url.pathname === "/api/permission/check" || url.pathname === "/api/permission/effect")) {
          if (!request.headers.get("sec-fetch-site") && !request.headers.get("sec-fetch-mode")) return json({ error: "forbidden" }, { status: 403 });
          let body: Record<string, unknown>;
          try { body = await bodyObject(request); } catch { return json({ error: "invalid JSON" }, { status: 400 }); }
          const text = (key: string) => (typeof body[key] === "string" && body[key] ? (body[key] as string) : undefined);
          const mailbox = openAnswersDb(controlPath);
          try {
            if (url.pathname === "/api/permission/effect") {
              const state = body.state;
              const useId = text("use_id"), token = text("token");
              if (!useId || !token || (state !== "succeeded" && state !== "failed" && state !== "unknown")) return json({ error: "invalid effect" }, { status: 400 });
              const evidence = body.evidence && typeof body.evidence === "object" && !Array.isArray(body.evidence) ? (body.evidence as Record<string, unknown>) : {};
              return json({ observed: reportUseEffect(mailbox, { useId, token, state, evidence }) });
            }
            const secret = text("secret"), sessionId = text("session_id"), toolCallId = text("tool_call_id"), tool = text("tool"), cwd = text("cwd"), rule = text("rule");
            const ruleClass = body.rule_class;
            if (!secret || !sessionId || !toolCallId || !tool || !cwd || !rule || !isAbsolute(cwd) || (ruleClass !== "require" && ruleClass !== "boundary" && ruleClass !== "block")) return json({ error: "invalid check" }, { status: 400 });
            reconcileGrants(mailbox);
            return json(checkPermission(mailbox, { secret, sessionId, toolCallId, tool, cwd, rule, ruleClass, path: text("path"), command: text("command") }));
          } finally { mailbox.close(); }
        }
        if(request.method=== "POST" &&
          url.pathname === "/api/decision/effect"
        ) {
          let body: Record<string, unknown>;
          try {
            body = await bodyObject(request);
          } catch {
            return json({ error: "invalid JSON" }, { status: 400 });
          }
          if (
            typeof body.receipt_id !== "string" ||
            typeof body.toolCallId !== "string" ||
            (body.effect_state !== "succeeded" && body.effect_state !== "failed" && body.effect_state !== "unknown") ||
            (body.evidence !== undefined && (!body.evidence || typeof body.evidence !== "object" || Array.isArray(body.evidence)))
          )
            return json({ error: "invalid effect" }, { status: 400 });
          const mailbox = openAnswersDb(controlPath);
          try {
            const observation = {
              receiptId: body.receipt_id,
              toolCallId: body.toolCallId,
              attemptId:
                typeof body.attempt_id === "string"
                  ? body.attempt_id
                  : undefined,
              state: body.effect_state,
              evidence: (body.evidence ?? {}) as Record<string, unknown>,
              observedAt: Date.now(),
            };
            return json({ observed: observeAndProjectReceiptEffect(mailbox, observation) });
          } catch (error) {
            if (error instanceof Error && error.message === "conflicting_effect_observation") return json({ error: "conflicting_effect_observation" }, { status: 409 });
            throw error;
          } finally {
            mailbox.close();
          }
        }
        if (
          request.method === "GET"&&url.pathname==="/api/decision-bot/status"){const mailbox=openAnswersDb(controlPath);try{return json(new DecisionBotService(mailbox).status());}finally{mailbox.close();}}
  return null;
}

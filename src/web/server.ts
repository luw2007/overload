#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultAnswersPath, openAnswersDb } from "../orchestrator/approval";
import { reconcileEffectEvents, reconcileExtensionGateClosures } from "../decision-bot/mailbox";
import { ackRequest, queryArchive, queryHealth, queryHung, queryJumpTarget, queryQ1, querySession, querySessions, queryZombie, requestSession, type JumpTarget } from "../shared/queries";
import { performJump, type JumpResult } from "../shared/jump";
import { inspectResume, resumeSession, type CheckpointProbe, type ProcessProbe, type ResumeExecutor } from "../shared/resume";
import { listingSnapshotProbe } from "../shared/checkpoint";
import { mgmtRoute } from "./mgmt-routes";
import { contextRoute } from "./context-routes";
import { conversationRoute } from "./conversation-routes";
import { proactiveRoute } from "./proactive-routes";
import { PluginSidecarManager, pluginRoute } from "../plugins";
import { managerRoute, type ManagerRouteDeps } from "../manager/routes";
import { recordAcceptance } from "../manage/manifest";
import { getAttention, listAttention, listAttentionPage, listAttentionFollowUps, openControl, openStore } from "../control/store";
import type { WaitSourceAdapters } from "../control/types";
import { conditionWaitsEnabled } from "../waits/gate";
import { createChildProcessRegistry, WAIT_SERVICE_ACTOR } from "../waits/runner";
import { createCheckResultAdapter } from "../waits/sources/check-result";
import { createGithubPrAdapter } from "../waits/sources/github-pr";
import { createWorkCompleteAdapter } from "../waits/sources/work-complete";
import { notificationCapability } from "../notify/nudge";
import { initializeLedger } from "../ingest/ingest";
import { publishControlEvents } from "../control/outbox";
import { openSqliteDb, registerPersistentDb, resolveControlDbPath, unregisterPersistentDb } from "../shared/sqlite";
import { ingestContextSpool } from "../control/context-ingest";
import { ensureAdapterSchema, type Conversation } from "../adapters/store";
import { SpoolWriter } from "../orchestrator/spool";
import { ledgerReport } from "./ledger";
import {
  bindOrRelease,
  bodyObject,
  checkOperatorMutationAuth,
  checkOrigin,
  controlError,
  dashboardRoute,
  DEFAULT_WEB_PORT,
  ensureCloseouts,
  ensureWebOperatorToken,
  json,
  loadWebConfig,
  routeParameter,
  WEB_OPERATOR_COOKIE,
  withReadonlyDb,
  withReadonlyLeases,
  type WebConfig,
} from "./http-helpers";
import { handoffRoute, waitReadModel, waitRoute, type ConditionWaitReadModel } from "./wait-routes";
import { handleControlAndDecisionRoutes } from "./control-routes";

export { loadWebConfig, waitReadModel, type ConditionWaitReadModel, type WebConfig };

const SESSION_LIST_LIMIT = 100;
const staticRoot = fileURLToPath(new URL("./static/", import.meta.url));

// Loopback is the v1 trust boundary for host/origin (CSRF), but NOT for caller
// identity. Context routes (plan §4.2) require a server-injected actor; the
// loopback bind only proves "same machine", not "trusted model". The actor below
// is a transition-state minimal trusted injection: production must bind actor to
// an authenticated session/token instead of an env var. Do NOT read actor from
// request headers / body / query.
export function startWebServer(options: { ledgerPath?: string; controlPath?: string; policyPath?: string; orchestratorPath?: string; operatorTokenPath?: string; spoolRoot?: string; pluginsDir?: string; publishIntervalMs?: number; contextIngest?: { max_files?: number; max_lines?: number; max_bytes?: number }; port?: number; jump?: (target: JumpTarget) => Promise<JumpResult>; resume?: ResumeExecutor; processAlive?: ProcessProbe; checkpointProbe?: CheckpointProbe; actor?: string; waitAdapters?: WaitSourceAdapters; conditionWaits?: boolean; manager?: Omit<ManagerRouteDeps, "controlPath" | "ledgerPath"> } = {}) {
  // 在创建任何 DB/SpoolWriter 之前显式解析全部路径：不允许把 undefined 传到 open*
  // （Bun 会据 undefined 在 CWD 创建名为 "undefined" 的文件）。
  const ledgerPath = options.ledgerPath ?? process.env.OVERLOAD_LEDGER_PATH ?? join(homedir(), ".overload", "ledger.db");
  const controlPath = options.controlPath ?? resolveControlDbPath(undefined, { caller: "startWebServer" });
  const orchestratorPath = options.orchestratorPath ?? process.env.OVERLOAD_ORCHESTRATOR_PATH ?? controlPath;
  const operatorTokenPath = options.operatorTokenPath ?? process.env.OVERLOAD_WEB_TOKEN_PATH ?? join(dirname(controlPath), "web.token");
  const operatorToken = ensureWebOperatorToken(operatorTokenPath);
  const persistentControl = openAnswersDb(controlPath);
  registerPersistentDb(controlPath, persistentControl);
  const persistentOrchestrator = orchestratorPath !== controlPath ? openStore(orchestratorPath) : null;
  if (persistentOrchestrator) registerPersistentDb(orchestratorPath, persistentOrchestrator);
  const closePersistentDbs = () => {
    unregisterPersistentDb(controlPath, persistentControl);
    try { persistentControl.close(); } catch {}
    if (persistentOrchestrator) {
      unregisterPersistentDb(orchestratorPath, persistentOrchestrator);
      try { persistentOrchestrator.close(); } catch {}
    }
  };
  // 问题 9：publish 的 SpoolWriter、context ingest、orchestrator collector 写入必须共用同一根目录，
  // 否则 publish 走默认 ~/.overload 而 ingest 不启动，collector 事件被静默丢弃。
  // 此处是 startWebServer 内唯一的 spoolRoot 解析点；host 标记缺失时 web server 仍可独立运行。
  const spoolRoot = options.spoolRoot ?? process.env.OVERLOAD_SPOOL_ROOT ?? join(homedir(), ".overload");
  // Trusted actor injected server-side; falls back to env. When absent/empty,
  // context routes and decision POSTs return 501 (no caller-supplied actor is ever accepted).
  const actor = options.actor ?? process.env.OVERLOAD_ACTOR ?? undefined;
  const port = options.port ?? DEFAULT_WEB_PORT;
  const ledger = openSqliteDb(ledgerPath, { caller: "web.initLedger" });
  try {
    initializeLedger(ledger);
  } finally {
    ledger.close();
  }
  // §14.1: wait creation is default-off; resolved once at startup (OVERLOAD_CONDITION_WAITS="1" enables).
  const conditionWaits = options.conditionWaits ?? conditionWaitsEnabled();
  // Server-owned source adapters for wait baselines (§4.2); a request can never choose or replace them.
  const waitAdapters: WaitSourceAdapters = options.waitAdapters ?? {
    github_pr_merged: createGithubPrAdapter(createChildProcessRegistry().executor),
    check_new_result: createCheckResultAdapter({ orchestratorPath }),
    work_completed: createWorkCompleteAdapter({ controlPath }),
  };
  ensureCloseouts(ledgerPath);
  let publishing = false;
  const publish = () => {
    if (publishing) return;
    publishing = true;
    const control = openAnswersDb(controlPath); const orchestrator = openStore(orchestratorPath); const spool = new SpoolWriter(orchestrator, spoolRoot);
    try { reconcileEffectEvents(control, ledgerPath); reconcileExtensionGateClosures(control); publishControlEvents(control, ledgerPath, (detail) => spool.emit(`control:${String(detail.event_id)}`, "control_event", detail)); }
    finally { spool.close(); orchestrator.close(); control.close(); publishing = false; }
  };
  publish();
  let ingestTimer: ReturnType<typeof setInterval> | null = null;
  // context ingest：读 collector 写入 spoolRoot/<host>/orchestrator/*.ndjson，投影到 control context-pool。
  // 与 publish 共用同一 spoolRoot（问题 9）。SpoolWriter 构造需 <spoolRoot>/host 标记；标记缺失
  // （web server 独立运行、无 orchestrator）时只告警不启动 ingest，不 crash。
  let spoolReady = false;
  try {
    const probeOrch = openStore(orchestratorPath);
    try {
      new SpoolWriter(probeOrch, spoolRoot).close();
      spoolReady = true;
    } finally {
      probeOrch.close();
    }
  } catch (error) {
    console.error(`overload web: context ingest disabled (no usable spool at ${spoolRoot}): ${(error as Error).message}`);
  }
  if (spoolReady) {
    const ingest = () => {
      let control: Database | null = null;
      try {
        control = openAnswersDb(controlPath);
        const orchestrator = openStore(orchestratorPath);
        try {
          const spool = new SpoolWriter(orchestrator, spoolRoot);
          try {
            const stats = ingestContextSpool(control, spool.dir, options.contextIngest);
            if (stats.busy || stats.read > 0 || stats.deferred > 0 || stats.blocked_files > 0) {
              console.error(`overload web: context ingest busy=${stats.busy} backlog_files=${stats.backlog_files} backlog_bytes=${stats.backlog_bytes} read=${stats.read} bytes_read=${stats.bytes_read} processed_files=${stats.processed_files} deferred=${stats.deferred} blocked_files=${stats.blocked_files} created=${stats.created} idempotent=${stats.idempotent} quarantined=${stats.quarantined} failed=${stats.failed}`);
            }
          } finally { spool.close(); }
        } finally { orchestrator.close(); }
      } catch (error) {
        console.error(`overload web: context ingest failed: ${(error as Error).message}`);
      } finally { control?.close(); }
    };
    ingest();
    ingestTimer = setInterval(ingest, options.publishIntervalMs ?? 1_000);
    ingestTimer.unref?.();
  }
  const timer = setInterval(publish, options.publishIntervalMs ?? 1_000);
  timer.unref?.();
  const pluginSidecars = new PluginSidecarManager();
  const server = bindOrRelease(() => Bun.serve({
    // Loopback is the v1 trust boundary. Add authentication before supporting
    // shared machines or any non-loopback bind address.
    hostname: "127.0.0.1",
    port,
    async fetch(request, server) {
      let url: URL;
      try {
        url = new URL(request.url);
        if (request.method === "GET" && (url.pathname === "/" || dashboardRoute(url.pathname))) {
          return new Response(Bun.file(join(staticRoot, "index.html")), {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "set-cookie": `${WEB_OPERATOR_COOKIE}=${operatorToken}; HttpOnly; SameSite=Strict; Path=/`,
            },
          });
        }
        if (request.method === "GET" && url.pathname.startsWith("/static/")) {
          const name = decodeURIComponent(url.pathname.slice(8));
          if (name.includes("..") || name.includes("/") || name.includes("\\")) return new Response("invalid path", {status:400});
          const file = Bun.file(join(staticRoot, name));
          if (!await file.exists()) return new Response("not found", {status:404});
          return new Response(file, {headers:{"content-type":name.endsWith(".js")?"text/javascript; charset=utf-8":name.endsWith(".css")?"text/css; charset=utf-8":"application/octet-stream"}});
        }
        const originError = checkOrigin(request, port === 0 ? server.port : port);
        if (originError) return originError;
        const operatorError = checkOperatorMutationAuth(request, url, operatorToken);
        if (operatorError) return operatorError;
        const management = await mgmtRoute(request, url, { controlPath, ledgerPath, overloadHome: join(homedir(), ".overload"), actor });
        if (management) return management;
        const context = await contextRoute(request, url, { controlPath, orchestratorPath, actor });
        if (context) return context;
        const manager = await managerRoute(request, url, { ...options.manager, controlPath, ledgerPath, configPath: options.manager?.configPath ?? options.policyPath });
        if (manager) return manager;
        const handoff = await handoffRoute(request, url, controlPath);
        if (handoff) return handoff;
        const proactive = await proactiveRoute(request, url, { controlPath, actor });
        if (proactive) return proactive;
        const pluginRes = await pluginRoute(request, url, { stateDir: spoolRoot, pluginsDir: options.pluginsDir, sidecars: pluginSidecars });
        if (pluginRes) return pluginRes;
        if (request.method === "GET" && url.pathname === "/api/summary") return json(withReadonlyDb(ledgerPath, (db) => {
          const health = queryHealth(db);
          const control = openControl(controlPath);
          try {
            const q2Count = (db.query("SELECT count(*) n FROM current WHERE queue='q2'").get() as { n: number }).n;
            return { q1: queryQ1(db).length, q2: q2Count, hung: queryHung(db).length, open_incidents: health.open_incidents.length, coverage_gaps: health.coverage_gaps, telemetry_gaps: health.telemetry_gaps };
          }
          finally { control.close(); }
        }));
        if (request.method === "GET" && /^\/api\/attention\/(now|inbox|done)$/.test(url.pathname)) {
          const control = openControl(controlPath);
          try {
            if (url.pathname.endsWith("/done")) {
              const now = Date.now();
              const page = listAttentionPage(control, "done", {
                limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 50,
                cursor: url.searchParams.get("cursor") ?? undefined,
              }, now);
              const automatic = control.query(`SELECT COUNT(*) n FROM control_attention
                WHERE state='resolved' AND decision_mode='scoped_auto' AND updated_at>=?`).get(now - 86400000) as { n: number };
              return json({ ...page, automatic_today: automatic.n });
            }
            return json(listAttention(control, url.pathname.slice("/api/attention/".length) as "now" | "inbox"));
          } catch (error) { return controlError(error); } finally { control.close(); }
        }
        if (request.method === "GET" && url.pathname === "/api/control/attention" && url.searchParams.get("zone") === "follow_up") {
          const control = openControl(controlPath); try { return json({ items: listAttentionFollowUps(control, Date.now()) }); } finally { control.close(); }
        }
        if (url.pathname === "/api/waits" || url.pathname.startsWith("/api/waits/")) {
          return await waitRoute(request, url, { controlPath, ledgerPath, actor, adapters: waitAdapters, processAlive: options.processAlive, checkpointProbe: options.checkpointProbe, conditionWaits });
        }
        if (request.method === "GET" && url.pathname === "/api/capabilities") return json({ notifications: notificationCapability(), web: { available: true, bind: "127.0.0.1", port: server.port } });
        const conversationsResponse = await conversationRoute(request, url, { controlPath });
        if (conversationsResponse) return conversationsResponse;
        const conversationMessage=url.pathname.match(/^\/api\/conversations\/([^/]+)\/messages$/);
        if(request.method==='POST'&&conversationMessage){const db=openControl(controlPath);try{ensureAdapterSchema(db);const input=await bodyObject(request);if(typeof input.text!=='string'||!input.text.trim()||input.text.length>100000)return json({error:'invalid message'},{status:400});const id=routeParameter(conversationMessage[1]);const c=db.query('SELECT * FROM conversations WHERE id=?').get(id) as Conversation|null;if(!c)return json({error:'not_found'},{status:404});const turnId=randomUUID();db.transaction(()=>{const row=db.query('SELECT COALESCE(MAX(sequence),0)+1 n FROM conversation_turns WHERE conversation_id=?').get(id) as {n:number};db.run('INSERT INTO conversation_turns(id,conversation_id,sequence,text,state,created_at) VALUES(?,?,?,?,?,?)',[turnId,id,row.n,input.text as string,'queued',Date.now()]);}).immediate();return json({turn_id:turnId},{status:201});}finally{db.close();}}
        if (request.method === "GET" && url.pathname === "/api/ledger") {
          const until = url.searchParams.has("until") ? Number(url.searchParams.get("until")) : Date.now();
          const since = url.searchParams.has("since") ? Number(url.searchParams.get("since")) : until - 7*86400000;
          if (!Number.isFinite(since)||!Number.isFinite(until)||since<0||since>until) return json({error:"invalid time window"},{status:400});
          const db=openAnswersDb(controlPath);try{return json(ledgerReport(db,{since,until}));}finally{db.close();}
        }
        const handledControl = await handleControlAndDecisionRoutes(request, url, {
          controlPath,
          ledgerPath,
          orchestratorPath,
          policyPath: options.policyPath,
          actor,
          options,
        });
        if (handledControl) return handledControl;
        // List endpoints probe every row's checkpoint, so each request shares one listing of the session roots.
        if (request.method === "GET" && url.pathname === "/api/sessions") return json(withReadonlyLeases(controlPath, (leases) => withReadonlyDb(ledgerPath, (db) => { const probe = listingSnapshotProbe(); return querySessions(db, SESSION_LIST_LIMIT).map((session) => ({ ...session, resume_capability: inspectResume(db, session.stable_id, options.processAlive, probe, leases) })); })));
        if (request.method === "GET" && url.pathname === "/api/q1") {
          const rows = withReadonlyDb(ledgerPath, queryQ1);
          return json(withReadonlyDb(controlPath, control => rows.map(({ platform: _platform, ...row }) => {
            const gate = typeof row.detail?.gate === "string";
            const approvalId = row.detail?.approval_id ?? (gate ? row.detail?.request_id : undefined);
            const owner = row.detail?.consumer_owner ?? (gate ? row.detail?.gate === "action" ? "extension" : "orchestrator" : undefined);
            const linked = approvalId && owner ? control.query("SELECT item_id FROM control_attention WHERE approval_id=? AND consumer_owner=? ORDER BY updated_at DESC LIMIT 1").get(String(approvalId), String(owner)) as { item_id: string } | null : null;
            return linked ? { ...row, decision_item_id: linked.item_id } : row;
          })));
        }
        if (request.method === "GET" && url.pathname === "/api/archive") return json(withReadonlyDb(ledgerPath, queryArchive));
        if (request.method === "GET" && url.pathname === "/api/zombie") return json(withReadonlyLeases(controlPath, (leases) => withReadonlyDb(ledgerPath, (db) => {
          const view = queryZombie(db), probe = listingSnapshotProbe();
          return { ...view, groups: view.groups.map((group) => ({ ...group, rows: group.rows.map((row) => ({ ...row, resume_capability: inspectResume(db, row.stable_id, options.processAlive, probe, leases) })) })) };
        })));
        if (request.method === "GET" && url.pathname === "/api/hung") return json(withReadonlyLeases(controlPath, (leases) => withReadonlyDb(ledgerPath, (db) => { const probe = listingSnapshotProbe(); return queryHung(db).map((row) => ({ ...row, resume_capability: inspectResume(db, row.stable_id, options.processAlive, probe, leases) })); })));
        if (request.method === "GET" && url.pathname === "/api/health") return json(withReadonlyDb(ledgerPath, queryHealth));
        if (request.method === "GET" && url.pathname.startsWith("/api/sessions/")) {
          const stableId = routeParameter(url.pathname.slice("/api/sessions/".length));
          const result = withReadonlyDb(ledgerPath, (db) => querySession(db, stableId));
          return result ? json(result) : json({ error: "session not found" }, { status: 404 });
        }
        if (request.method === "POST" && url.pathname.startsWith("/api/jump/")) {
          const requestUid = routeParameter(url.pathname.slice("/api/jump/".length));
          const target = withReadonlyDb(ledgerPath, (db) => {
            const stableId = requestSession(db, requestUid);
            return stableId ? queryJumpTarget(db, stableId) : null;
          });
          return target ? json(await (options.jump ?? performJump)(target)) : json({ error: "request not found" }, { status: 404 });
        }
        if (request.method === "POST" && url.pathname.startsWith("/api/jump-session/")) {
          const stableId = routeParameter(url.pathname.slice("/api/jump-session/".length));
          const target = withReadonlyDb(ledgerPath, (db) => queryJumpTarget(db, stableId));
          return target ? json(await (options.jump ?? performJump)(target)) : json({ error: "session not found" }, { status: 404 });
        }
        if (request.method === "POST" && url.pathname.startsWith("/api/resume-session/")) {
          const stableId = routeParameter(url.pathname.slice("/api/resume-session/".length));
          const db = new Database(ledgerPath, { readonly: true });
          let control: Database | null = null;
          try {
            control = openControl(controlPath);
            const result = await resumeSession(db, stableId, { db: control, now: Date.now }, options.resume, options.processAlive);
            return result ? json(result, { status: result.resumed ? 200 : 409 }) : json({ error: "session not found" }, { status: 404 });
          } finally { control?.close(); db.close(); }
        }
        if (request.method === "POST" && url.pathname.startsWith("/api/closeout/")) {
          const stableId = routeParameter(url.pathname.slice("/api/closeout/".length));
          const db = new Database(ledgerPath);
          db.exec("PRAGMA busy_timeout=5000");
          try {
            const current = db.query("SELECT queue FROM current WHERE stable_id=?").get(stableId) as { queue: string | null } | null;
            if (!current) return json({ error: "session not found" }, { status: 404 });
            if (current.queue !== "q2") return json({ error: "session is not eligible for closeout" }, { status: 409 });
            db.run("INSERT OR IGNORE INTO closeouts(stable_id, closed_at) VALUES (?, ?)", [stableId, Date.now()]);
            return json({ closed: true });
          } finally { db.close(); }
        }
        if (request.method === "POST" && url.pathname.startsWith("/api/ack/")) {
          const requestUid = routeParameter(url.pathname.slice("/api/ack/".length));
          const db = new Database(ledgerPath);
          db.exec("PRAGMA busy_timeout=5000");
          try { return json({ acked: ackRequest(db, requestUid).changes === 1 }); } finally { db.close(); }
        }
        /* Legacy GET/DELETE answer consumption was removed: registered targets use POST consume receipts. */
        if (false && request.method === "GET" && url.pathname.startsWith("/api/orchestrator/answer/")) {
          const approvalId = routeParameter(url.pathname.slice("/api/orchestrator/answer/".length));
          const answersPath = controlPath ?? defaultAnswersPath;
          const db = openAnswersDb(answersPath);
          try {
            const row = db.query("SELECT answer, actor, at FROM answers WHERE approval_id=?").get(approvalId) as { answer: string; actor: string; at: number } | null;
            return row ? json(row) : json({ error: "not found" }, { status: 404 });
          } finally { db.close(); }
        }
        if (false && request.method === "DELETE" && url.pathname.startsWith("/api/orchestrator/answer/")) {
          const approvalId = routeParameter(url.pathname.slice("/api/orchestrator/answer/".length));
          const answersPath = controlPath ?? defaultAnswersPath;
          const db = openAnswersDb(answersPath);
          try { db.run("DELETE FROM answers WHERE approval_id=?", [approvalId]); } finally { db.close(); }
          return json({ ok: true });
        }
        return json({ error: "not found" }, { status: 404 });
      } catch (error) {
        console.error(`overload web: ${request.method} ${url.pathname}: ${(error as Error).message}`);
        return json({ error: "internal server error" }, { status: 500 });
      }
    },
  }), () => { pluginSidecars.stopAll(); clearInterval(timer); if (ingestTimer) clearInterval(ingestTimer); closePersistentDbs(); });
  const originalStop = server.stop.bind(server);
  server.stop = ((closeActiveConnections?: boolean) => { pluginSidecars.stopAll(); clearInterval(timer); if (ingestTimer) clearInterval(ingestTimer); closePersistentDbs(); return originalStop(closeActiveConnections); }) as typeof server.stop;
  return server;
}

function dashboardRoute(path: string): boolean {
  return /^\/(conversations|manager|decide|ledger|works|tasks|candidates|rules|agents|pulse|proactive|now|inbox|done|sessions|health|q1|archive|hung|zombie)(?:\/.*)?$/.test(path);
}

if (import.meta.main) {
  const config = await loadWebConfig();
  const server = startWebServer({ port: config.web_port });
  console.log(`overload web listening on http://${server.hostname}:${server.port}`);
}

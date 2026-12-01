import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { decideAndExecuteApproval } from "../proactive/actions";
import { discoverCapabilities } from "../proactive/capabilities";
import { collectHighSignal } from "../proactive/collect";
import { rememberTaskRoute, resolveTaskRoute, routingStatus } from "../proactive/model-routing";
import { PULSE_LAST_TICK_KEY, runProactivePulse } from "../proactive/pulse";
import { executeProactiveTask } from "../proactive/runtime";
import { ProactiveScheduler } from "../proactive/scheduler";
import { ProactiveStore } from "../proactive/store";
import { isRecord, loadProactiveConfig, saveProactiveConfig, type ProactiveConfig } from "../proactive/types";

function jsonNoStore(data: unknown, init?: ResponseInit): Response {
  return Response.json(data, {
    ...init,
    headers: {
      "cache-control": "no-store",
      ...(init?.headers ?? {}),
    },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const parsed = (await request.json()) as unknown;
  if (!isRecord(parsed)) throw new Error("JSON object required");
  return parsed;
}

const INVEST_SIGNALS_PATH = join(homedir(), ".local", "share", "invest-tools", "signals.json");
const PULSE_PLIST = join(homedir(), "Library", "LaunchAgents", "app.overload.pulse.plist");
const WATCH_LEGACY_PLIST = join(homedir(), "Library", "LaunchAgents", "app.overload.watch.plist");
const BRIEF_LEGACY_PLIST = join(homedir(), "Library", "LaunchAgents", "app.overload.brief.plist");

function readInvestSignalsMeta(signalsPath: string) {
  if (!existsSync(signalsPath)) return { exists: false, path: signalsPath };
  try {
    const raw = JSON.parse(readFileSync(signalsPath, "utf8")) as Record<string, unknown>;
    const rules = Array.isArray(raw.rules) ? raw.rules : [];
    const enabledRulesCount = rules.filter(r => isRecord(r) && r.enabled !== false).length;
    return {
      exists: true,
      path: signalsPath,
      default_cooldown_hours: typeof raw.default_cooldown_hours === "number" ? raw.default_cooldown_hours : 24,
      max_quote_age_minutes: typeof raw.max_quote_age_minutes === "number" ? raw.max_quote_age_minutes : 30,
      assessment_remind_days: typeof raw.assessment_remind_days === "number" ? raw.assessment_remind_days : 3,
      check_expiring_assessments: Boolean(raw.check_expiring_assessments),
      rulesCount: rules.length,
      enabledRulesCount,
    };
  } catch {
    return { exists: false, path: signalsPath };
  }
}

function updateInvestSignalsGlobals(signalsPath: string, patch: Record<string, unknown>): boolean {
  if (!existsSync(signalsPath)) return false;
  const raw = JSON.parse(readFileSync(signalsPath, "utf8")) as Record<string, unknown>;
  if (!isRecord(raw)) return false;
  if (typeof patch.default_cooldown_hours === "number" && Number.isFinite(patch.default_cooldown_hours)) {
    raw.default_cooldown_hours = Math.max(1, Math.min(168, Math.round(patch.default_cooldown_hours)));
  }
  if (typeof patch.max_quote_age_minutes === "number" && Number.isFinite(patch.max_quote_age_minutes)) {
    raw.max_quote_age_minutes = Math.max(5, Math.min(1440, Math.round(patch.max_quote_age_minutes)));
  }
  if (typeof patch.assessment_remind_days === "number" && Number.isFinite(patch.assessment_remind_days)) {
    raw.assessment_remind_days = Math.max(0, Math.min(30, Math.round(patch.assessment_remind_days)));
  }
  if (typeof patch.check_expiring_assessments === "boolean") {
    raw.check_expiring_assessments = patch.check_expiring_assessments;
  }
  mkdirSync(join(signalsPath, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(signalsPath, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
  return true;
}

function syncPulseLaunchdInterval(config: ProactiveConfig): string[] {
  const synced: string[] = [];
  if (!existsSync(PULSE_PLIST)) return synced;
  const src = readFileSync(PULSE_PLIST, "utf8");
  const next = src.replace(
    /(<key>StartInterval<\/key>\s*<integer>)\d+(<\/integer>)/,
    `$1${config.pollSeconds}$2`,
  );
  if (next !== src) {
    writeFileSync(PULSE_PLIST, next, { mode: 0o644 });
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (uid !== null) {
      Bun.spawnSync(["/bin/launchctl", "bootout", `gui/${uid}/app.overload.pulse`], { stdout: "ignore", stderr: "ignore" });
      Bun.spawnSync(["/bin/launchctl", "bootstrap", `gui/${uid}`, PULSE_PLIST], { stdout: "ignore", stderr: "ignore" });
    }
    synced.push("pulse");
  }
  return synced;
}

export interface ProactiveRouteOptions {
  stateDir?: string;
  controlPath?: string;
  actor?: string;
  investSignalsPath?: string;
}

export async function proactiveRoute(
  request: Request,
  url: URL,
  options?: ProactiveRouteOptions,
): Promise<Response | null> {
  if (url.pathname !== "/api/proactive" && !url.pathname.startsWith("/api/proactive/")) {
    return null;
  }

  const config = loadProactiveConfig(options?.stateDir, {
    controlPath: options?.controlPath,
    actor: options?.actor,
  });
  const store = new ProactiveStore(config.stateDir, { controlPath: config.controlPath });

  try {
    if (request.method === "GET" && url.pathname === "/api/proactive") {
      const tasks = store.listTasks().map(t => ({
        ...t,
        modelRoute: resolveTaskRoute(t, store),
      }));
      const runs = store.listRuns().slice(0, 50).map(r => ({
        ...r,
        routing: store.getSetting(`run-routing:${r.id}`) ?? null,
      }));
      const approvals = store.listApprovals().map(a => ({
        ...a,
        decisionItemId: `proactive:${a.id}`,
      }));
      const lastTickRaw = store.getSetting(PULSE_LAST_TICK_KEY);
      let lastPulse: unknown = null;
      if (typeof lastTickRaw === "string" && lastTickRaw) {
        try { lastPulse = JSON.parse(lastTickRaw); } catch {}
      } else if (isRecord(lastTickRaw)) {
        lastPulse = lastTickRaw;
      }
      return jsonNoStore({
        stateDir: config.stateDir,
        controlPath: config.controlPath,
        paused: config.paused || store.getSetting("paused") === true,
        lastPulse,
        sources: store.sourceHealth(),
        tasks,
        runs,
        approvals,
        observations: store.listObservations(50),
        events: store.listEvents(50),
        context: store.getContext(),
        modelRouting: routingStatus(config.routing, store),
        dailyRuns: store.dailyRunCount(),
      });
    }

    if (request.method === "POST" && url.pathname === "/api/proactive/pulse") {
      let body: Record<string, unknown> = {};
      try { body = await readJsonBody(request); } catch {}
      // Close our short-lived store handle before runProactivePulse opens its own.
      store.close();
      const summary = await runProactivePulse({
        stateDir: config.stateDir,
        controlPath: config.controlPath,
        actor: config.actor,
        dryRun: body.dryRun === true,
        force: body.force === true,
      });
      return jsonNoStore({ ok: true, summary });
    }

    if (request.method === "GET" && url.pathname === "/api/proactive/context") {
      return jsonNoStore({ context: store.getContext() });
    }

    if (request.method === "POST" && url.pathname === "/api/proactive/context") {
      const body = await readJsonBody(request);
      if (!isRecord(body.value)) {
        return jsonNoStore({ error: "value object is required" }, { status: 400 });
      }
      store.saveContext(body.value, "user");
      return jsonNoStore({ ok: true, context: store.getContext() });
    }

    const artifactMatch = url.pathname.match(/^\/api\/proactive\/artifacts\/([^/]+)$/);
    if (request.method === "GET" && artifactMatch) {
      const runId = decodeURIComponent(artifactMatch[1]!);
      const run = store.listRuns().find(r => r.id === runId);
      if (!run?.artifact || !existsSync(run.artifact)) {
        return jsonNoStore({ error: "artifact not found" }, { status: 404 });
      }
      const canonicalRoot = realpathSync(config.stateDir);
      const canonicalArtifact = realpathSync(run.artifact);
      if (!canonicalArtifact.startsWith(canonicalRoot + sep)) {
        return jsonNoStore({ error: "artifact outside stateDir" }, { status: 403 });
      }
      const content = readFileSync(canonicalArtifact, "utf8");
      return new Response(content, {
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    if (request.method === "GET" && url.pathname === "/api/proactive/capabilities") {
      const capabilities = await discoverCapabilities(config);
      return jsonNoStore({ count: capabilities.length, capabilities });
    }

    if (request.method === "POST" && url.pathname === "/api/proactive/collect") {
      let body: Record<string, unknown> = {};
      try { body = await readJsonBody(request); } catch {}
      const signals = await collectHighSignal(24, {
        store,
        includeOverloadContext: body.includeOverload === true,
        sources: config.sources,
        localInboxDir: config.sources.localInbox,
      });
      return jsonNoStore({ ok: true, collectedAt: signals.collectedAt, sources: signals.sources, count: signals.items.length });
    }

    if (request.method === "POST" && url.pathname === "/api/proactive/settings") {
      const body = await readJsonBody(request);
      if (typeof body.paused === "boolean") {
        const next: ProactiveConfig = { ...config, paused: body.paused };
        saveProactiveConfig(next);
        store.setSetting("paused", body.paused);
        return jsonNoStore({ ok: true, paused: body.paused });
      }
      return jsonNoStore({ ok: true, paused: config.paused || store.getSetting("paused") === true });
    }

    if (request.method === "GET" && url.pathname === "/api/proactive/config") {
      const signalsPath = options?.investSignalsPath ?? INVEST_SIGNALS_PATH;
      return jsonNoStore({
        config,
        investSignals: readInvestSignalsMeta(signalsPath),
        launchd: {
          pulseInstalled: existsSync(PULSE_PLIST),
          legacyInstalled: existsSync(WATCH_LEGACY_PLIST) || existsSync(BRIEF_LEGACY_PLIST),
        },
      });
    }

    if (request.method === "POST" && url.pathname === "/api/proactive/config") {
      const body = await readJsonBody(request);
      const next: ProactiveConfig = structuredClone(config);
      if (typeof body.pollSeconds === "number" && Number.isFinite(body.pollSeconds)) {
        next.pollSeconds = Math.max(60, Math.min(86400, Math.floor(body.pollSeconds)));
      }
      if (typeof body.briefHour === "number" && Number.isFinite(body.briefHour)) {
        next.briefHour = Math.max(0, Math.min(23, Math.floor(body.briefHour)));
      }
      if (typeof body.briefMinute === "number" && Number.isFinite(body.briefMinute)) {
        next.briefMinute = Math.max(0, Math.min(59, Math.floor(body.briefMinute)));
      }
      const validHhmm = (v: unknown): v is string => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim());
      if (validHhmm(body.quietStart)) next.quietStart = body.quietStart.trim();
      if (validHhmm(body.quietEnd)) next.quietEnd = body.quietEnd.trim();
      if (typeof body.briefModel === "string") next.briefModel = body.briefModel.trim().slice(0, 120);
      if (typeof body.concurrency === "number" && Number.isFinite(body.concurrency)) {
        next.concurrency = Math.max(1, Math.min(4, Math.floor(body.concurrency)));
      }
      if (typeof body.maxRunsPerDay === "number" && Number.isFinite(body.maxRunsPerDay)) {
        next.maxRunsPerDay = Math.max(1, Math.min(500, Math.floor(body.maxRunsPerDay)));
      }
      if (isRecord(body.sources)) {
        const s = body.sources;
        for (const key of ["calendar", "mail", "messages", "documents", "tasks", "github"] as const) {
          if (typeof s[key] === "boolean") next.sources[key] = s[key];
        }
        if (typeof s.localInbox === "string" && s.localInbox.trim()) {
          next.sources.localInbox = s.localInbox.trim();
        }
        if (Array.isArray(s.repositories)) {
          next.sources.repositories = s.repositories.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
        }
      }
      if (isRecord(body.routing)) {
        const r = body.routing;
        for (const roleKey of ["routine", "complex", "review"] as const) {
          const entry = r[roleKey];
          if (isRecord(entry)) {
            if (typeof entry.model === "string" && entry.model.trim()) {
              next.routing[roleKey].model = entry.model.trim().slice(0, 120);
            }
            if (entry.effort === "medium" || entry.effort === "xhigh") {
              next.routing[roleKey].effort = entry.effort;
            }
          }
        }
        if (typeof r.maxHighCallsPerDay === "number" && Number.isFinite(r.maxHighCallsPerDay)) {
          next.routing.maxHighCallsPerDay = Math.max(1, Math.min(200, Math.floor(r.maxHighCallsPerDay)));
        }
        if (typeof r.highReserve === "number" && Number.isFinite(r.highReserve)) {
          next.routing.highReserve = Math.max(0, Math.min(next.routing.maxHighCallsPerDay, Math.floor(r.highReserve)));
        }
      }
      saveProactiveConfig(next);
      const signalsPath = options?.investSignalsPath ?? INVEST_SIGNALS_PATH;
      let investUpdated = false;
      if (isRecord(body.investSignals)) {
        investUpdated = updateInvestSignalsGlobals(signalsPath, body.investSignals);
      }
      const launchdSynced = body.applyLaunchd === true && !options?.stateDir ? syncPulseLaunchdInterval(next) : [];
      const reloaded = loadProactiveConfig(options?.stateDir, {
        controlPath: options?.controlPath,
        actor: options?.actor,
      });
      return jsonNoStore({
        ok: true,
        config: reloaded,
        investUpdated,
        launchdSynced,
        investSignals: readInvestSignalsMeta(signalsPath),
      });
    }

    if (request.method === "POST" && url.pathname === "/api/proactive/tasks") {
      const body = await readJsonBody(request);
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const description = typeof body.description === "string" ? body.description.trim() : "";
      if (!title || !description) {
        return jsonNoStore({ error: "title and description are required" }, { status: 400 });
      }
      const task = store.createTask({
        title,
        description,
        category: typeof body.category === "string" && body.category.trim() ? body.category.trim() : "general",
        priority: typeof body.priority === "number" ? body.priority : 3,
        level: typeof body.level === "number" ? body.level : 2,
      });
      if (body.difficulty === "routine" || body.difficulty === "complex") {
        rememberTaskRoute(task.id, store, { difficulty: body.difficulty, reason: "Dashboard operator hint" });
      }
      return jsonNoStore(task, { status: 201 });
    }

    const taskDetailMatch = url.pathname.match(/^\/api\/proactive\/tasks\/([^/]+)$/);
    if (request.method === "GET" && taskDetailMatch) {
      const id = decodeURIComponent(taskDetailMatch[1]!);
      const task = store.getTask(id);
      if (!task) return jsonNoStore({ error: "task not found" }, { status: 404 });
      const runs = store.listRuns(id);
      const tools = runs.flatMap(r => store.listTools(r.id));
      const events = store.listEvents(50).filter(ev => ev.entityId === id);
      return jsonNoStore({
        task: { ...task, modelRoute: resolveTaskRoute(task, store) },
        runs,
        tools,
        events,
      });
    }

    const taskAction = url.pathname.match(/^\/api\/proactive\/tasks\/([^/]+)\/(retry|cancel)$/);
    if (request.method === "POST" && taskAction) {
      const id = decodeURIComponent(taskAction[1]!);
      const scheduler = new ProactiveScheduler(store, config, (t, r, s) => executeProactiveTask(t, r, config, store, s));
      if (taskAction[2] === "retry") {
        return jsonNoStore(scheduler.retry(id));
      }
      await scheduler.cancel(id);
      return jsonNoStore({ ok: true, id, status: "cancelled" });
    }

    const approvalMatch = url.pathname.match(/^\/api\/proactive\/approvals\/([^/]+)$/);
    if (request.method === "POST" && approvalMatch) {
      const id = decodeURIComponent(approvalMatch[1]!);
      const body = await readJsonBody(request);
      const decision = body.decision;
      const digest = typeof body.digest === "string" ? body.digest : "";
      if ((decision !== "approve" && decision !== "reject") || !digest) {
        return jsonNoStore({ error: "decision (approve|reject) and digest are required" }, { status: 400 });
      }
      const result = await decideAndExecuteApproval(id, decision, digest, config, store);
      return jsonNoStore(result);
    }

    return jsonNoStore({ error: "not found" }, { status: 404 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return jsonNoStore({ error: message }, { status: 400 });
  } finally {
    try { store.close(); } catch {}
  }
}

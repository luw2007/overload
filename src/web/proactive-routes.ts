import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import {
  OutcomeReturnPath,
  parseGoalsDocument,
  parseUpcomingDocument,
  PersonalMemoryStore,
  PersonalTopicService,
  runPersonalAgentTick,
  serializeGoalsDocument,
  serializeUpcomingDocument,
  type MemoryResource,
} from "../personal-agent";
import { decideAndExecuteApproval } from "../proactive/actions";
import { discoverCapabilities } from "../proactive/capabilities";
import { collectHighSignal } from "../proactive/collect";
import { MessageFilterStore } from "../proactive/message-filters";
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
      const memoryStore = new PersonalMemoryStore(store.database);
      const core = memoryStore.ensureCoreDocuments(store.getContext());
      let goalsList: unknown[] = [];
      let goalsError: string | null = null;
      try { goalsList = parseGoalsDocument(core.goals.text); } catch (err) { goalsError = err instanceof Error ? err.message : String(err); }
      let upcomingList: unknown[] = [];
      let upcomingError: string | null = null;
      try { upcomingList = parseUpcomingDocument(core.upcoming.text); } catch (err) { upcomingError = err instanceof Error ? err.message : String(err); }
      const topicsService = new PersonalTopicService(store);
      const returnPath = new OutcomeReturnPath(store);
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
        messageFilters: new MessageFilterStore(store.database).list(),
        events: store.listEvents(50),
        context: store.getContext(),
        personalAgent: {
          coreMemory: {
            profile: core.profile,
            soul: core.soul,
            memory: core.memory,
          },
          goals: {
            revision: core.goals.revision,
            items: goalsList,
            error: goalsError,
          },
          upcoming: {
            revision: core.upcoming.revision,
            items: upcomingList,
            error: upcomingError,
          },
          topics: topicsService.listTopics(),
          outcomes: returnPath.listOutcomes(40),
          coordinatorEvents: returnPath.listCoordinatorEvents(40),
        },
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

    if (url.pathname === "/api/proactive/message-filters") {
      const filters = new MessageFilterStore(store.database);
      if (request.method === "GET") return jsonNoStore({ items: filters.list() });
      if (request.method === "POST") {
        const body = await readJsonBody(request);
        if (typeof body.observationId !== "string" || (body.kind !== "chat" && body.kind !== "similar")) {
          return jsonNoStore({ error: "observationId and kind (chat|similar) are required" }, { status: 400 });
        }
        const observation = store.getObservation(body.observationId);
        if (!observation) return jsonNoStore({ error: "observation not found" }, { status: 404 });
        return jsonNoStore({ item: filters.addFromObservation(observation, body.kind) }, { status: 201 });
      }
    }
    const messageFilterMatch = url.pathname.match(/^\/api\/proactive\/message-filters\/([^/]+)$/);
    if (request.method === "DELETE" && messageFilterMatch) {
      const removed = new MessageFilterStore(store.database).remove(decodeURIComponent(messageFilterMatch[1]!));
      return jsonNoStore(removed ? { ok: true } : { error: "message filter not found" }, { status: removed ? 200 : 404 });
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

    const VALID_MEMORY_RESOURCES = new Set<MemoryResource>(["profile", "soul", "memory", "goals", "upcoming", "topics"]);
    const memoryMatch = url.pathname.match(/^\/api\/proactive\/memory\/([^/]+)\/([^/]+)$/);
    if (memoryMatch) {
      const resource = decodeURIComponent(memoryMatch[1]!) as MemoryResource;
      const docId = decodeURIComponent(memoryMatch[2]!);
      if (!VALID_MEMORY_RESOURCES.has(resource)) {
        return jsonNoStore({ error: "invalid memory resource" }, { status: 400 });
      }
      const memory = new PersonalMemoryStore(store.database);
      memory.ensureCoreDocuments(store.getContext());
      if (request.method === "GET") {
        const doc = memory.get(resource, docId);
        return doc ? jsonNoStore(doc) : jsonNoStore({ error: "memory document not found" }, { status: 404 });
      }
      if (request.method === "PUT") {
        const body = await readJsonBody(request);
        const text = typeof body.text === "string" ? body.text : null;
        const expectedRevision = typeof body.expectedRevision === "string" ? body.expectedRevision : "";
        if (text === null || !expectedRevision) {
          return jsonNoStore({ error: "text and expectedRevision are required" }, { status: 400 });
        }
        const saved = memory.replace(
          resource,
          docId,
          { text, ...(typeof body.summary === "string" ? { summary: body.summary } : {}) },
          expectedRevision,
          { actor: "owner" },
        );
        if (saved.status === "conflict") return jsonNoStore(saved, { status: 409 });
        if (saved.status === "rejected") {
          return jsonNoStore(saved, { status: saved.reason === "not_found" ? 404 : saved.reason === "too_large" ? 413 : 400 });
        }
        return jsonNoStore(saved);
      }
      if (request.method === "PATCH") {
        const body = await readJsonBody(request);
        const expectedRevision = typeof body.expectedRevision === "string" ? body.expectedRevision : "";
        const agentWrites = body.agentWrites === "enabled" || body.agentWrites === "disabled" ? body.agentWrites : undefined;
        const title = typeof body.title === "string" ? body.title : undefined;
        if (!expectedRevision || (!agentWrites && title === undefined)) {
          return jsonNoStore({ error: "expectedRevision and patch fields (agentWrites|title) are required" }, { status: 400 });
        }
        const patched = memory.patch(resource, docId, { agentWrites, title }, expectedRevision);
        if (patched.status === "conflict") return jsonNoStore(patched, { status: 409 });
        if (patched.status === "rejected") {
          return jsonNoStore(patched, { status: patched.reason === "not_found" ? 404 : 400 });
        }
        return jsonNoStore(patched);
      }
    }

    if (request.method === "GET" && url.pathname === "/api/proactive/topics") {
      const topics = new PersonalTopicService(store);
      return jsonNoStore({ topics: topics.listTopics() });
    }

    if (request.method === "POST" && url.pathname === "/api/proactive/topics/start") {
      const body = await readJsonBody(request);
      const topics = new PersonalTopicService(store);
      const result = topics.startTopic({
        topicId: typeof body.topicId === "string" ? body.topicId : undefined,
        title: typeof body.title === "string" ? body.title : undefined,
        task: typeof body.task === "string" ? body.task : "",
        invocationId: typeof body.invocationId === "string" && body.invocationId.trim()
          ? body.invocationId.trim()
          : crypto.randomUUID(),
        category: typeof body.category === "string" ? body.category : undefined,
        priority: typeof body.priority === "number" ? body.priority : undefined,
      });
      if (result.status === "refused") {
        return jsonNoStore(result, { status: result.reason === "archived" ? 409 : result.reason === "not_found" ? 404 : 400 });
      }
      return jsonNoStore(result, { status: result.duplicate ? 200 : 201 });
    }

    const topicDetailMatch = url.pathname.match(/^\/api\/proactive\/topics\/([^/]+)$/);
    if (request.method === "GET" && topicDetailMatch) {
      const topicId = decodeURIComponent(topicDetailMatch[1]!);
      const topics = new PersonalTopicService(store);
      const detail = topics.getTopicDetail(topicId);
      return detail ? jsonNoStore(detail) : jsonNoStore({ error: "topic not found" }, { status: 404 });
    }

    const topicArchiveMatch = url.pathname.match(/^\/api\/proactive\/topics\/([^/]+)\/archive$/);
    if (request.method === "POST" && topicArchiveMatch) {
      const topicId = decodeURIComponent(topicArchiveMatch[1]!);
      const body = await readJsonBody(request);
      const archived = body.archived !== false;
      const expectedRevision = typeof body.expectedRevision === "string" ? body.expectedRevision : "";
      if (!expectedRevision) return jsonNoStore({ error: "expectedRevision is required" }, { status: 400 });
      const topics = new PersonalTopicService(store);
      const result = topics.setArchived(topicId, archived, expectedRevision);
      if (result.status === "conflict") return jsonNoStore(result, { status: 409 });
      if (result.status === "rejected") return jsonNoStore(result, { status: 404 });
      return jsonNoStore(result);
    }

    if (request.method === "POST" && url.pathname === "/api/proactive/outcomes/ack") {
      let body: Record<string, unknown> = {};
      try { body = await readJsonBody(request); } catch {}
      const returnPath = new OutcomeReturnPath(store);
      if (body.all === true) {
        const count = returnPath.acknowledgeAllCoordinatorEvents();
        return jsonNoStore({ ok: true, count });
      }
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) return jsonNoStore({ error: "id or all:true is required" }, { status: 400 });
      const ok = returnPath.acknowledgeCoordinatorEvent(id);
      return jsonNoStore({ ok }, { status: ok ? 200 : 404 });
    }

    if (url.pathname === "/api/proactive/goals") {
      const memory = new PersonalMemoryStore(store.database);
      const core = memory.ensureCoreDocuments(store.getContext());
      if (request.method === "GET") {
        const goals = parseGoalsDocument(core.goals.text);
        return jsonNoStore({ revision: core.goals.revision, goals });
      }
      if (request.method === "PUT") {
        const body = await readJsonBody(request);
        const expectedRevision = typeof body.expectedRevision === "string" ? body.expectedRevision : "";
        if (!expectedRevision || !Array.isArray(body.goals)) {
          return jsonNoStore({ error: "expectedRevision and goals array are required" }, { status: 400 });
        }
        const validated = parseGoalsDocument(JSON.stringify({ version: 1, goals: body.goals }));
        const saved = memory.replace("goals", "default", { text: serializeGoalsDocument(validated) }, expectedRevision, { actor: "owner" });
        if (saved.status === "conflict") return jsonNoStore(saved, { status: 409 });
        return jsonNoStore({ ...saved, goals: validated });
      }
    }

    if (url.pathname === "/api/proactive/upcoming") {
      const memory = new PersonalMemoryStore(store.database);
      const core = memory.ensureCoreDocuments(store.getContext());
      if (request.method === "GET") {
        const items = parseUpcomingDocument(core.upcoming.text);
        return jsonNoStore({ revision: core.upcoming.revision, items });
      }
      if (request.method === "PUT") {
        const body = await readJsonBody(request);
        const expectedRevision = typeof body.expectedRevision === "string" ? body.expectedRevision : "";
        if (!expectedRevision || !Array.isArray(body.items)) {
          return jsonNoStore({ error: "expectedRevision and items array are required" }, { status: 400 });
        }
        const validated = parseUpcomingDocument(JSON.stringify({ version: 1, items: body.items }));
        const saved = memory.replace("upcoming", "default", { text: serializeUpcomingDocument(validated) }, expectedRevision, { actor: "owner" });
        if (saved.status === "conflict") return jsonNoStore(saved, { status: 409 });
        return jsonNoStore({ ...saved, items: validated });
      }
    }

    if (request.method === "GET" && url.pathname === "/api/proactive/outcomes") {
      const returnPath = new OutcomeReturnPath(store);
      return jsonNoStore({
        outcomes: returnPath.listOutcomes(50),
        coordinatorEvents: returnPath.listCoordinatorEvents(50),
      });
    }

    if (request.method === "POST" && url.pathname === "/api/proactive/personal-tick") {
      let body: Record<string, unknown> = {};
      try { body = await readJsonBody(request); } catch {}
      const summary = runPersonalAgentTick(store, config, {
        enableCheckins: body.enableCheckins === true,
        enableGoalFollowUps: body.enableGoalFollowUps !== false,
        dryRun: body.dryRun === true,
      });
      return jsonNoStore({ ok: true, summary });
    }

    return jsonNoStore({ error: "not found" }, { status: 404 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return jsonNoStore({ error: message }, { status: 400 });
  } finally {
    try { store.close(); } catch {}
  }
}

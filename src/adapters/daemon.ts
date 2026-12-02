#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import type { Database } from "bun:sqlite";
import { acquireAppLock } from "./app-lock";
import { loadRuntimeConfigs } from "./runtime-config";
import { openMailbox } from "../decision-bot/mailbox";
import { AdapterService } from "./service";
import { FeishuChannel, type FeishuChannelConfig } from "./feishu";
import { PiRuntime } from "./pi";
import type { AgentRuntime, ChannelAdapter, ChannelIdentity } from "./types";
import { CoordinatorBridge } from "./coordinator";
import { openStore } from "../control/store";
import { Orchestrator } from "../orchestrator/orchestrator";
import { SpoolWriter } from "../orchestrator/spool";
import { CoordinatorWorkers } from "./worker-runtime";
import { join } from "node:path";
import { homedir } from "node:os";
import { loadWebConfig, startWebServer } from "../web/server";
import { executeUndoToken } from "./personal-tools";
import { lookupOutboundMessage, recordOutboundMessage } from "./store";

type AuthorizationEntry = ChannelIdentity & {
 ownerId: string;
 chatId: string;
 appId: string;
 role?: "owner" | "requester";
 workId?: string;
 runtimeConfigPath?: string;
};
type FeishuCredentials = { app_id: string; app_secret: string };
type ChannelFactory = (config: FeishuChannelConfig) => ChannelAdapter;
type RuntimeFactory = () => AgentRuntime;

const defaultChannelFactories: Record<string, ChannelFactory> = {
 feishu: (config) => new FeishuChannel(config),
};
const defaultRuntimeFactories: Record<string, RuntimeFactory> = {
 pi: () => new PiRuntime(),
};

function required(name: string): string {
 const value = process.env[name];
 if (!value) throw new Error(name + " is required");
 return value;
}
function credentials(): FeishuCredentials {
 const file = process.env.FEISHU_APP_FILE;
 if (!file)
  return {
   app_id: required("FEISHU_APP_ID"),
   app_secret: required("FEISHU_APP_SECRET"),
  };
 const value: unknown = JSON.parse(readFileSync(file, "utf8"));
 if (
  !value ||
  typeof value !== "object" ||
  Array.isArray(value) ||
  typeof (value as Record<string, unknown>).app_id !== "string" ||
  typeof (value as Record<string, unknown>).app_secret !== "string" ||
  !(value as Record<string, unknown>).app_id ||
  !(value as Record<string, unknown>).app_secret
 )
  throw new Error("FEISHU_APP_FILE must contain app_id and app_secret");
 return value as FeishuCredentials;
}
function authorizationEntries(): AuthorizationEntry[] {
 const value: unknown = JSON.parse(
  readFileSync(required("OVERLOAD_CHANNEL_AUTH_FILE"), "utf8"),
 );
 if (
  !Array.isArray(value) ||
  !value.length ||
  value.some(
   (row) =>
    !row ||
    typeof row !== "object" ||
    typeof (row as Record<string, unknown>).instanceId !== "string" ||
    typeof (row as Record<string, unknown>).tenantId !== "string" ||
    typeof (row as Record<string, unknown>).userId !== "string" ||
    typeof (row as Record<string, unknown>).ownerId !== "string",
  )
 )
  throw new Error(
   "Authorization file must contain explicit instanceId/tenantId/userId/ownerId entries",
  );
 if (
  value.some(
   (row) =>
    typeof row.appId !== "string" ||
    !row.appId ||
    typeof row.chatId !== "string" ||
    !row.chatId ||
    (row.role !== undefined &&
     row.role !== "owner" &&
     row.role !== "requester") ||
    (row.workId !== undefined &&
     (typeof row.workId !== "string" || !row.workId)) ||
    (row.runtimeConfigPath !== undefined &&
     (typeof row.runtimeConfigPath !== "string" || !row.runtimeConfigPath)),
  )
 )
  throw new Error(
   "Authorization requires explicit appId/chatId, valid optional role, and optional non-empty workId/runtimeConfigPath",
  );
 const entries = value as AuthorizationEntry[];
 if (
  new Set(
   entries.map((row) =>
    JSON.stringify([row.appId, row.instanceId, row.tenantId, row.userId, row.chatId]),
   ),
  ).size !== entries.length
 )
  throw new Error("Authorization contains duplicate conversation routes");
 return entries;
}
/** The control plane is one HTTP server per machine on a well-known port: the extension the
 *  runtime loads resolves that port from configuration (`web_port` > `OVERLOAD_WEB_PORT` > 4870)
 *  and cannot discover an ephemeral one, and every instance is the same stateless view over one
 *  control database. So the daemon hosts it only when nobody else does. On a host that also runs
 *  the `web` agent that agent owns the port, and the channel must stay up rather than die on
 *  EADDRINUSE and flap under launchd KeepAlive; on an adapter-only host the port is free and the
 *  daemon still serves it, which is what its own pi workers post their decisions to. */
function isPortListening(port: number): Promise<boolean> {
 return new Promise((resolve) => {
  const socket = createConnection({ host: "127.0.0.1", port });
  const done = (listening: boolean) => { socket.destroy(); resolve(listening); };
  socket.setTimeout(300, () => done(false));
  socket.once("connect", () => done(true));
  socket.once("error", () => done(false));
 });
}
async function hostControlPlane(configPath?: string) {
 const port = (await loadWebConfig(configPath)).web_port;
 if (await isPortListening(port)) {
  console.error(
   `adapter: control plane already served on 127.0.0.1:${port}; not hosting a second one`,
  );
  return null;
 }
 try {
  return startWebServer({ controlPath: process.env.OVERLOAD_ANSWERS_PATH, port });
 } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
  console.error(
   `adapter: control plane already served on 127.0.0.1:${port}; not hosting a second one`,
  );
  return null;
 }
}
function selectFactory<T>(
 registry: Record<string, T>,
 name: string,
 kind: string,
): T {
 const factory = registry[name];
 if (!factory) throw new Error(`Unsupported ${kind}: ${name}`);
 return factory;
}

export async function startAdapterDaemon(options?: {
 channelFactories?: Record<string, ChannelFactory>;
 runtimeFactories?: Record<string, RuntimeFactory>;
 /** Test seam, like the factories above: `homedir()` is resolved once per process, so a test
  *  cannot move `~/.overload/config.json` by setting HOME. */
 webConfigPath?: string;
}) {
 const entries = authorizationEntries();
 const app = credentials();
 const runtimeConfigs = loadRuntimeConfigs(entries,
  process.env.OVERLOAD_REQUIRED_RUNTIME_CONFIG_CHATS,
  process.env.OVERLOAD_RUNTIME_APPROVAL_ROOT);
 const requiredChats = new Set((process.env.OVERLOAD_REQUIRED_RUNTIME_CONFIG_CHATS ?? "").split(",").map((chat) => chat.trim()).filter(Boolean));
 const approvalRoot = process.env.OVERLOAD_RUNTIME_APPROVAL_ROOT;
 const lock = await acquireAppLock(app.app_id);
 try {
  const daemon = await startLockedDaemon(entries, app, runtimeConfigs, requiredChats, approvalRoot, options);
  return {
   service: daemon.service,
   async stop() {
    await daemon.stop();
    await lock.release();
   },
  };
 } catch (error) {
  if (!(error instanceof Error && "retainAppLock" in error && error.retainAppLock === true)) await lock.release();
  throw error;
 }
}

async function startLockedDaemon(
 entries: AuthorizationEntry[],
 app: FeishuCredentials,
 runtimeConfigs: Map<string, string>,
 requiredChats: ReadonlySet<string>,
 approvalRoot: string | undefined,
 options: Parameters<typeof startAdapterDaemon>[0],
) {
 const channelRegistry = options?.channelFactories ?? defaultChannelFactories;
 const runtimeRegistry = options?.runtimeFactories ?? defaultRuntimeFactories;
 const channel = selectFactory(
  channelRegistry,
  process.env.OVERLOAD_CHANNEL ?? "feishu",
  "channel",
 )({
  appId: app.app_id,
  appSecret: app.app_secret,
  instanceId: required("FEISHU_INSTANCE_ID"),
  controlPath: process.env.OVERLOAD_ANSWERS_PATH,
  lookupOutbound: (id) => (db ? lookupOutboundMessage(db, id) : null),
  recordOutbound: (entry) => { if (db) recordOutboundMessage(db, entry); },
  executeUndo: (token) => (db ? executeUndoToken(db, token) : { ok: false, summary: "数据库未就绪" }),
  botOpenId: process.env.FEISHU_BOT_OPEN_ID,
  ambientWake: process.env.OVERLOAD_AMBIENT_WAKE === "1",
  followOpenIds: process.env.OVERLOAD_VIP_OPEN_IDS?.split(",").filter(Boolean),
 });
 const runtime = selectFactory(
  runtimeRegistry,
  process.env.OVERLOAD_RUNTIME ?? "pi",
  "runtime",
 )();
 const cwd = required("OVERLOAD_RUNTIME_CWD");
 let db: Database | undefined;
 let web: { stop(closeActiveConnections?: boolean): unknown } | null | undefined;
 let coordinatorDb: Database | null = null;
 let ownsCoordinatorDb = false;
 let bridge: CoordinatorBridge | null = null;
 let workers: CoordinatorWorkers | null = null;
 let service: AdapterService | undefined;
 let timer: NodeJS.Timeout | undefined;
 try {
 db = openMailbox(process.env.OVERLOAD_ANSWERS_PATH);
 web = await hostControlPlane(options?.webConfigPath);
 if (entries.some((entry) => entry.workId)) {
  if (process.env.OVERLOAD_ORCHESTRATOR_PATH) {
   coordinatorDb = openStore(process.env.OVERLOAD_ORCHESTRATOR_PATH);
   ownsCoordinatorDb = true;
  } else {
   coordinatorDb = db;
  }
 }
 bridge = coordinatorDb ? new CoordinatorBridge(db, coordinatorDb) : null;
 bridge?.start(Number(process.env.OVERLOAD_COORDINATOR_PORT ?? 4891));
 const artifactsRoot = join(homedir(), ".overload", "artifacts");
 workers = coordinatorDb
  ? new CoordinatorWorkers(
     coordinatorDb,
     runtime,
     artifactsRoot,
     process.env.OVERLOAD_PI_PROVIDER,
     process.env.OVERLOAD_PI_MODEL,
    )
  : null;
 const orchestrator = coordinatorDb
  ? new Orchestrator(
     coordinatorDb,
     new SpoolWriter(coordinatorDb),
     2,
     undefined,
     undefined,
     undefined,
     undefined,
     artifactsRoot,
     workers ?? undefined,
    )
  : null;
 service = new AdapterService(db, {
  runtime,
  channels: [channel],
  cwd,
  runtimeConfig: (conversation) => {
   const chatId = (JSON.parse(conversation.address) as { chatId: string }).chatId,
    path = runtimeConfigs.get(chatId);
   if (requiredChats.has(chatId) && !path) throw new Error("runtime_approval_gate_missing");
   return path ? { configPath: path, requiredApprovalGate: requiredChats.has(chatId), approvalRoot: requiredChats.has(chatId) ? approvalRoot : undefined } : undefined;
  },
  coordinator: bridge
   ? (conversation, reference) =>
      conversation.coordinator_work_id
       ? bridge.bind(conversation, reference, conversation.coordinator_work_id)
       : undefined
   : undefined,
  silentTurn: bridge ? (turnId) => bridge.isWakeup(turnId) : undefined,
  coordinatorDecision: bridge
   ? (item, answer, actor) => bridge.decide(item, answer, actor)
   : undefined,
  provider: process.env.OVERLOAD_PI_PROVIDER,
  model: process.env.OVERLOAD_PI_MODEL,
  allowedModels:
   process.env.OVERLOAD_PI_ALLOWED_MODELS?.split(",").filter(Boolean),
  webBaseUrl: process.env.OVERLOAD_WEB_PORT ? `http://127.0.0.1:${process.env.OVERLOAD_WEB_PORT}` : undefined,
  ownerDmAddress: (ownerId, instanceId, tenantId, excludeChatId) => {
   const dm = entries.find(
    (entry) =>
     entry.appId === app.app_id &&
     entry.ownerId === ownerId &&
     entry.instanceId === instanceId &&
     entry.tenantId === tenantId &&
     entry.role !== "requester" &&
     entry.chatId !== excludeChatId,
   );
   return dm ? { instanceId, tenantId, chatId: dm.chatId } : null;
  },
  authorize: (identity, address) => {
   const entry = entries.find(
    (entry) =>
     entry.appId === app.app_id &&
     entry.chatId === address.chatId &&
     entry.instanceId === identity.instanceId &&
     entry.tenantId === identity.tenantId &&
     entry.userId === identity.userId,
   );
   return entry
    ? { ownerId: entry.ownerId, role: entry.role, workId: entry.workId ?? null }
    : null;
  },
 });
 let ticking = false;
 const tick = async () => {
  if (ticking) return;
  ticking = true;
  try {
   await orchestrator?.tick();
   bridge?.tick();
   await service!.tick();
  } catch (error) {
   console.error(
    "adapter tick failed:",
    error instanceof Error ? error.message : "unknown",
   );
  } finally {
   ticking = false;
  }
 };
 await service.start();
 timer = setInterval(() => void tick(), 1000);
 await tick();
 let stopped = false;
 let stopping: Promise<void> | undefined;
 return {
  service,
  stop() {
   if (stopped) return Promise.resolve();
   if (stopping) return stopping;
   stopping = (async () => {
    clearInterval(timer);
    await service!.stop();
    web?.stop(true);
    await workers?.close();
    bridge?.stop();
    if (ownsCoordinatorDb) coordinatorDb?.close();
    db!.close();
    stopped = true;
   })();
   stopping.catch(() => { stopping = undefined; });
   return stopping;
  },
 };
 } catch (error) {
  clearInterval(timer);
  const failures: unknown[] = [];
  try { await service?.stop(); } catch (failure) { failures.push(failure); }
  try { web?.stop(true); } catch (failure) { failures.push(failure); }
  try { bridge?.stop(); } catch (failure) { failures.push(failure); }
  try { await workers?.close(); } catch (failure) { failures.push(failure); }
  if (ownsCoordinatorDb) { try { coordinatorDb?.close(); } catch (failure) { failures.push(failure); } }
  try { db?.close(); } catch (failure) { failures.push(failure); }
  if (failures.length) {
   throw Object.assign(new AggregateError([error, ...failures], "Adapter startup and cleanup failed"), { retainAppLock: true });
  }
  throw error;
 }
}
if (import.meta.main) {
 const daemon = await startAdapterDaemon();
 console.log("Feishu long-connection daemon started");
 for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
   void daemon.stop().then(() => process.exit(0));
  });
}

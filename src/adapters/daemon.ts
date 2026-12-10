#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { FactWorker } from "../control/fact-worker";
import { getAttention, openStore } from "../control/store";
import { openMailbox } from "../decision-bot/mailbox";
import { Orchestrator } from "../orchestrator/orchestrator";
import { SpoolWriter } from "../orchestrator/spool";
import { ProactiveStore } from "../proactive/store";
import {
  defaultOverloadStateDir,
  migrateLegacyProactiveControlDbIfNeeded,
  resolveControlDbPath,
} from "../proactive/types";
import { loadWebConfig, startWebServer } from "../web/server";
import { ACP_AGENT_PRESETS, AcpRuntime, parseAcpCommand } from "./acp";
import { acquireAppLock } from "./app-lock";
import { buildSecurityGateCardV2 } from "./cards-v2";
import { CoordinatorBridge } from "./coordinator";
import { FeishuChannel, type FeishuChannelConfig } from "./feishu";
import {
  loadFeishuConfig,
  toFeishuAuthorizationEntries,
  type FeishuAuthorizedRoute,
  type FeishuConfig,
} from "./feishu-config";
import {
  createFeishuMessageRecallTransport,
  type RecallMessageTransport,
} from "./message-recaller";
import { executeUndoToken } from "./personal-tools";
import { PiRuntime } from "./pi";
import { loadRuntimeConfigs } from "./runtime-config";
import { runProactiveTriageConvergence } from "./feishu-v2-ops";
import { AdapterService } from "./service";
import { resolveDefaultWebBaseUrl, resolveWebTicketHmacSecret } from "./service-lifecycle-bridge";
import { lookupOutboundMessage, recordOutboundMessage } from "./store";
import type { AgentRuntime, ChannelAdapter, ChannelAddress, ChannelIdentity } from "./types";
import { CoordinatorWorkers } from "./worker-runtime";

export type AuthorizationEntry = ChannelIdentity & {
  ownerId: string;
  chatId: string;
  appId: string;
  role?: "owner" | "requester";
  workId?: string;
  runtimeConfigPath?: string;
};

export interface DaemonFocusCardPatchEvent {
  readonly itemId: string;
  readonly revision: number;
  readonly decision: "approve" | "deny" | "defer";
  readonly state: "resolved" | "deferred";
  readonly actor: string;
  readonly conversationId?: string;
  readonly messageId?: string | null;
  readonly cardId?: string | null;
  readonly cardSequence?: number;
}

export type DaemonOnFocusCardPatch = (event: DaemonFocusCardPatchEvent) => void | Promise<void>;

export type FeishuCredentials = { app_id: string; app_secret: string };
export type ChannelFactory = (config: FeishuChannelConfig) => ChannelAdapter;
export type RuntimeFactory = () => AgentRuntime;

export interface DaemonCliArgs {
  stateDir?: string;
  controlPath?: string;
  feishuConfigPath?: string;
  cwd?: string;
}

export interface DaemonStoragePaths {
  stateDir: string;
  proactiveStateDir: string;
  controlPath: string;
  artifactsRoot: string;
}

export interface StartAdapterDaemonOptions {
  channelFactories?: Record<string, ChannelFactory>;
  runtimeFactories?: Record<string, RuntimeFactory>;
  /** Test seam, like the factories above: `homedir()` is resolved once per process, so a test
   *  cannot move `~/.overload/config.json` by setting HOME. */
  webConfigPath?: string;
  stateDir?: string;
  controlPath?: string;
  feishuConfigPath?: string;
  cwd?: string;
}

const defaultChannelFactories: Record<string, ChannelFactory> = {
  feishu: (config) => new FeishuChannel(config),
};

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(name + " is required");
  return value;
}

/**
 * Parses CLI flags passed to `src/adapters/daemon.ts` (e.g. from LaunchAgent `--state-dir`).
 */
export function parseDaemonCliArgs(argv: string[] = process.argv.slice(2)): DaemonCliArgs {
  const parsed: DaemonCliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--state-dir" && i + 1 < argv.length) {
      parsed.stateDir = argv[++i]!.trim();
    } else if (arg.startsWith("--state-dir=")) {
      parsed.stateDir = arg.slice("--state-dir=".length).trim();
    } else if (arg === "--control-path" && i + 1 < argv.length) {
      parsed.controlPath = argv[++i]!.trim();
    } else if (arg.startsWith("--control-path=")) {
      parsed.controlPath = arg.slice("--control-path=".length).trim();
    } else if (arg === "--feishu-config" && i + 1 < argv.length) {
      parsed.feishuConfigPath = argv[++i]!.trim();
    } else if (arg.startsWith("--feishu-config=")) {
      parsed.feishuConfigPath = arg.slice("--feishu-config=".length).trim();
    } else if (arg === "--cwd" && i + 1 < argv.length) {
      parsed.cwd = argv[++i]!.trim();
    } else if (arg.startsWith("--cwd=")) {
      parsed.cwd = arg.slice("--cwd=".length).trim();
    }
  }
  return parsed;
}

/**
 * Resolves unified storage paths for the adapter daemon so `proactiveStateDir`
 * aligns with `stateDir` and `controlPath` points to `orchestrator-answers.db` (INV-03).
 */
export function resolveDaemonStoragePaths(options?: {
  stateDir?: string;
  controlPath?: string;
}): DaemonStoragePaths {
  const stateDir = options?.stateDir?.trim() || defaultOverloadStateDir();
  const proactiveStateDir = process.env.OVERLOAD_PROACTIVE_DIR?.trim() || stateDir;
  const controlPath =
    options?.controlPath?.trim() ||
    process.env.OVERLOAD_CONTROL_PATH?.trim() ||
    process.env.OVERLOAD_ANSWERS_PATH?.trim() ||
    resolveControlDbPath(stateDir);
  const artifactsRoot = join(stateDir, "artifacts");
  return {
    stateDir,
    proactiveStateDir,
    controlPath,
    artifactsRoot,
  };
}

function readCredentialsFromAppFile(file: string): FeishuCredentials {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof (value as Record<string, unknown>).app_id !== "string" ||
    typeof (value as Record<string, unknown>).app_secret !== "string" ||
    !(value as Record<string, unknown>).app_id ||
    !(value as Record<string, unknown>).app_secret
  ) {
    throw new Error("FEISHU_APP_FILE must contain app_id and app_secret");
  }
  return value as FeishuCredentials;
}

function readAuthorizationEntriesFromFile(file: string): AuthorizationEntry[] {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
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
  ) {
    throw new Error(
      "Authorization file must contain explicit instanceId/tenantId/userId/ownerId entries",
    );
  }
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
  ) {
    throw new Error(
      "Authorization requires explicit appId/chatId, valid optional role, and optional non-empty workId/runtimeConfigPath",
    );
  }
  const entries = value as AuthorizationEntry[];
  if (
    new Set(
      entries.map((row) =>
        JSON.stringify([row.appId, row.instanceId, row.tenantId, row.userId, row.chatId]),
      ),
    ).size !== entries.length
  ) {
    throw new Error("Authorization contains duplicate conversation routes");
  }
  return entries;
}

/**
 * Resolves Feishu credentials, channel instanceId, and authorization routes from unified
 * `feishu-config.ts` (`~/.overload/feishu.json` + legacy fallbacks) while preserving 100%
 * compatibility and validation contracts for explicit `FEISHU_*` / `OVERLOAD_CHANNEL_AUTH_FILE` env vars.
 */
export function resolveDaemonFeishuAuth(options?: {
  stateDir?: string;
  feishuConfigPath?: string;
}): {
  app: FeishuCredentials;
  instanceId: string;
  entries: AuthorizationEntry[];
  feishuConfig: FeishuConfig | null;
  strictAuthFileMode: boolean;
} {
  const explicitAppFile = process.env.FEISHU_APP_FILE?.trim();
  const explicitAuthFile = process.env.OVERLOAD_CHANNEL_AUTH_FILE?.trim();
  const feishuConfig = loadFeishuConfig({
    configPath: options?.feishuConfigPath,
    stateDir: options?.stateDir,
  });

  let app: FeishuCredentials;
  if (explicitAppFile) {
    app = readCredentialsFromAppFile(explicitAppFile);
  } else if (process.env.FEISHU_APP_ID || process.env.FEISHU_APP_SECRET) {
    app = {
      app_id: process.env.FEISHU_APP_ID || feishuConfig?.appId || required("FEISHU_APP_ID"),
      app_secret:
        process.env.FEISHU_APP_SECRET || feishuConfig?.appSecret || required("FEISHU_APP_SECRET"),
    };
  } else if (feishuConfig?.appId && feishuConfig?.appSecret) {
    app = {
      app_id: feishuConfig.appId,
      app_secret: feishuConfig.appSecret,
    };
  } else {
    app = {
      app_id: required("FEISHU_APP_ID"),
      app_secret: required("FEISHU_APP_SECRET"),
    };
  }

  let entries: AuthorizationEntry[];
  let strictAuthFileMode = false;
  if (explicitAuthFile) {
    entries = readAuthorizationEntriesFromFile(explicitAuthFile);
    strictAuthFileMode = true;
  } else if (feishuConfig) {
    entries = toFeishuAuthorizationEntries(feishuConfig) as FeishuAuthorizedRoute[];
  } else {
    entries = readAuthorizationEntriesFromFile(required("OVERLOAD_CHANNEL_AUTH_FILE"));
    strictAuthFileMode = true;
  }

  const instanceId =
    process.env.FEISHU_INSTANCE_ID?.trim() ||
    feishuConfig?.instanceId ||
    (feishuConfig && !strictAuthFileMode ? "default" : required("FEISHU_INSTANCE_ID"));

  return {
    app,
    instanceId,
    entries,
    feishuConfig,
    strictAuthFileMode,
  };
}

export function authorizeDaemonConversation(
  params: {
    appId: string;
    entries: AuthorizationEntry[];
    feishuConfig: FeishuConfig | null;
    strictAuthFileMode: boolean;
  },
  identity: ChannelIdentity,
  address: ChannelAddress,
): { ownerId: string; role?: "owner" | "requester"; workId: string | null } | null {
  const matchedEntry = params.entries.find(
    (entry) =>
      entry.appId === params.appId &&
      entry.chatId === address.chatId &&
      (entry.instanceId === identity.instanceId || !entry.instanceId) &&
      (entry.tenantId === identity.tenantId || !entry.tenantId) &&
      entry.userId === identity.userId,
  );
  if (matchedEntry) {
    return {
      ownerId: matchedEntry.ownerId,
      role: matchedEntry.role,
      workId: matchedEntry.workId ?? null,
    };
  }

  if (!params.strictAuthFileMode && params.feishuConfig?.ownerOpenId) {
    if (
      params.feishuConfig.tenantKey &&
      identity.tenantId &&
      params.feishuConfig.tenantKey !== identity.tenantId
    ) {
      return null;
    }
    const ownerActor = params.feishuConfig.ownerId || params.feishuConfig.ownerOpenId;
    if (identity.userId === params.feishuConfig.ownerOpenId) {
      return { ownerId: ownerActor, role: "owner", workId: null };
    }
    if (params.feishuConfig.allowedOpenIds?.includes(identity.userId)) {
      return { ownerId: ownerActor, role: "requester", workId: null };
    }
  }

  return null;
}

function createFeishuTenantTokenProvider(appId: string, appSecret: string): () => Promise<string> {
  let cachedToken = "";
  let expiresAtMs = 0;
  return async () => {
    const now = Date.now();
    if (cachedToken && now < expiresAtMs) return cachedToken;
    const response = await fetch(
      "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
      {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) {
      throw new Error(`Feishu tenant_access_token HTTP ${response.status}`);
    }
    const data = (await response.json()) as {
      code?: number;
      msg?: string;
      tenant_access_token?: string;
      expire?: number;
    };
    if (data.code !== 0 || !data.tenant_access_token) {
      throw new Error(data.msg || `Feishu tenant_access_token error ${data.code ?? "unknown"}`);
    }
    cachedToken = data.tenant_access_token;
    const ttlMs = Math.max(60_000, ((data.expire ?? 7200) - 60) * 1000);
    expiresAtMs = now + ttlMs;
    return cachedToken;
  };
}

/** The control plane is one HTTP server per machine on a well-known port: the extension the
 *  runtime loads resolves that port from configuration (`web_port` > `OVERLOAD_WEB_PORT` > 4173)
 *  and cannot discover an ephemeral one, and every instance is the same stateless view over one
 *  control database. So the daemon hosts it only when nobody else does. On a host that also runs
 *  the `web` agent that agent owns the port, and the channel must stay up rather than die on
 *  EADDRINUSE and flap under launchd KeepAlive; on an adapter-only host the port is free and the
 *  daemon still serves it, which is what its own pi workers post their decisions to. */
function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (listening: boolean) => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(300, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export function createDaemonFocusCardPatchHandler(deps: {
  getDb: () => Database | undefined;
  getChannel: () => ChannelAdapter | undefined;
}): DaemonOnFocusCardPatch {
  return async (event) => {
    const db = deps.getDb();
    const channel = deps.getChannel();
    if (!db || !channel || !event.messageId) return;

    const convRow = (event.conversationId
      ? db.query("SELECT address FROM conversations WHERE id=? LIMIT 1").get(event.conversationId)
      : db
          .query(
            "SELECT c.address FROM channel_card_bindings b JOIN conversations c ON c.id=b.conversation_id WHERE b.item_id=? LIMIT 1",
          )
          .get(event.itemId)) as { address: string } | null;
    if (!convRow?.address) return;

    const address = JSON.parse(convRow.address) as ChannelAddress;
    const item = getAttention(db, event.itemId);
    const isDenied = event.decision === "deny";
    const isDeferred = event.decision === "defer" || event.state === "deferred";
    const title = isDeferred
      ? "安全门禁已延后处理"
      : isDenied
        ? "安全门禁已在 Web 端拒绝"
        : "安全门禁已在 Web 端批准";
    const humanConclusion = isDeferred
      ? `操作员（${event.actor}）已在 Web 控制台延后处理此事项。`
      : isDenied
        ? `操作员（${event.actor}）已在 Web 控制台拒绝此操作请求。`
        : `操作员（${event.actor}）已在 Web 控制台批准此操作请求。`;
    const updatedCard = buildSecurityGateCardV2({
      cardId: event.cardId ?? event.messageId,
      itemId: event.itemId,
      approvalId: item?.approval_id ?? event.itemId,
      targetVersion: event.revision,
      title,
      humanConclusion,
      canonicalTarget: item?.conclusion ?? event.itemId,
      expiresAt: Date.now(),
      evidenceDetails: [`来源: Web 控制台`, `操作人: ${event.actor}`, `决定: ${event.decision}`],
      state: isDenied ? "denied" : isDeferred ? "pending" : "resolved",
      receiptStage: "recorded",
    });

    const receipt = await channel.send({
      deliveryId: `focus-patch:${event.itemId}:${event.revision}:${event.decision}`,
      address,
      replaceMessageId: event.messageId,
      ...(event.cardId ? { replaceCardId: event.cardId } : {}),
      ...(typeof event.cardSequence === "number"
        ? { replaceCardSequence: Math.max(0, event.cardSequence - 1) }
        : {}),
      card: updatedCard as unknown as Record<string, unknown>,
      text: `${title}：${humanConclusion}`,
      importance: "important",
      terminal: !isDeferred,
    });
    if (receipt.state !== "sent") {
      console.warn(
        `[daemon] onFocusCardPatch channel update failed (itemId=${event.itemId}, messageId=${event.messageId}): ${receipt.reason ?? receipt.state}`,
      );
    } else if (typeof receipt.cardSequence === "number" && receipt.cardSequence > (event.cardSequence ?? 0)) {
      try {
        db.run("UPDATE channel_card_bindings SET card_sequence=? WHERE item_id=?", [
          receipt.cardSequence,
          event.itemId,
        ]);
      } catch {}
    }
  };
}

const DEFAULT_FALLBACK_TICK_MS = 15_000;
const WAKE_DEBOUNCE_MS = 50;

async function hostControlPlane(
  port: number,
  controlPath: string,
  recallTransport?: RecallMessageTransport,
  onFocusCardPatch?: DaemonOnFocusCardPatch,
  onMutation?: () => void,
  localNoAuth?: boolean,
) {
  if (await isPortListening(port)) {
    console.error(
      `adapter: control plane already served on 127.0.0.1:${port}; not hosting a second one`,
    );
    return null;
  }
  try {
    return startWebServer({
      controlPath,
      port,
      publishIntervalMs: 10_000,
      ...(localNoAuth ? { localNoAuth: true } : {}),
      ...(recallTransport ? { recallTransport } : {}),
      ...(onFocusCardPatch ? { onFocusCardPatch } : {}),
      ...(onMutation ? { onMutation } : {}),
    } as Parameters<typeof startWebServer>[0]);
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

export async function startAdapterDaemon(options?: StartAdapterDaemonOptions) {
  const paths = resolveDaemonStoragePaths({
    stateDir: options?.stateDir,
    controlPath: options?.controlPath,
  });

  migrateLegacyProactiveControlDbIfNeeded(paths.stateDir);
  if (paths.proactiveStateDir !== paths.stateDir) {
    migrateLegacyProactiveControlDbIfNeeded(paths.proactiveStateDir);
  }

  const authSetup = resolveDaemonFeishuAuth({
    stateDir: paths.stateDir,
    feishuConfigPath: options?.feishuConfigPath,
  });

  const runtimeConfigs = loadRuntimeConfigs(
    authSetup.entries,
    process.env.OVERLOAD_REQUIRED_RUNTIME_CONFIG_CHATS,
    process.env.OVERLOAD_RUNTIME_APPROVAL_ROOT,
  );
  const requiredChats = new Set(
    (process.env.OVERLOAD_REQUIRED_RUNTIME_CONFIG_CHATS ?? "")
      .split(",")
      .map((chat) => chat.trim())
      .filter(Boolean),
  );
  const approvalRoot = process.env.OVERLOAD_RUNTIME_APPROVAL_ROOT;
  const lock = await acquireAppLock(authSetup.app.app_id);
  try {
    const daemon = await startLockedDaemon(
      authSetup,
      paths,
      runtimeConfigs,
      requiredChats,
      approvalRoot,
      options,
    );
    return {
      service: daemon.service,
      async stop() {
        await daemon.stop();
        await lock.release();
      },
    };
  } catch (error) {
    if (!(error instanceof Error && "retainAppLock" in error && error.retainAppLock === true)) {
      await lock.release();
    }
    throw error;
  }
}

async function startLockedDaemon(
  authSetup: ReturnType<typeof resolveDaemonFeishuAuth>,
  paths: DaemonStoragePaths,
  runtimeConfigs: Map<string, string>,
  requiredChats: ReadonlySet<string>,
  approvalRoot: string | undefined,
  options: StartAdapterDaemonOptions | undefined,
) {
  const channelRegistry = options?.channelFactories ?? defaultChannelFactories;
  const runtimeRegistry = options?.runtimeFactories ?? {
    pi: () => new PiRuntime({ controlPath: paths.controlPath }),
    acp: () => {
      const configured = process.env.OVERLOAD_ACP_COMMAND?.trim();
      const command = configured ? parseAcpCommand(configured) : [...ACP_AGENT_PRESETS.omp!];
      return new AcpRuntime({ kind: "acp", command });
    },
    omp: () => new AcpRuntime({ kind: "omp", command: ACP_AGENT_PRESETS.omp! }),
    gemini: () => new AcpRuntime({ kind: "gemini", command: ACP_AGENT_PRESETS.gemini! }),
    opencode: () => new AcpRuntime({ kind: "opencode", command: ACP_AGENT_PRESETS.opencode! }),
  };

  let db: Database | undefined;
  let web: { stop(closeActiveConnections?: boolean): unknown } | null | undefined;
  let coordinatorDb: Database | null = null;
  let ownsCoordinatorDb = false;
  let bridge: CoordinatorBridge | null = null;
  let workers: CoordinatorWorkers | null = null;
  let factWorker: FactWorker | null = null;
  let service: AdapterService | undefined;
  let timer: NodeJS.Timeout | undefined;
  let wakeTimer: NodeJS.Timeout | undefined;
  let wakeFn: (() => void) | undefined;

  const channelFactory = selectFactory(
    channelRegistry,
    process.env.OVERLOAD_CHANNEL ?? "feishu",
    "channel",
  );
  const runtimeFactory = selectFactory(
    runtimeRegistry,
    process.env.OVERLOAD_RUNTIME ?? "pi",
    "runtime",
  );

  const cwd =
    options?.cwd?.trim() ||
    process.env.OVERLOAD_RUNTIME_CWD?.trim() ||
    (!authSetup.strictAuthFileMode || options?.stateDir || process.env.OVERLOAD_ROOT
      ? process.env.OVERLOAD_ROOT?.trim() || paths.stateDir
      : required("OVERLOAD_RUNTIME_CWD"));

  try {
    db = openMailbox(paths.controlPath);
    // Ensure a stable HMAC ticket secret is shared between adapter ticket issuance and control-plane redemption.
    if (!process.env.OVERLOAD_WEB_TICKET_SECRET?.trim()) {
      process.env.OVERLOAD_WEB_TICKET_SECRET = resolveWebTicketHmacSecret(db);
    }
    const recallTransport =
      authSetup.app.app_id && authSetup.app.app_secret
        ? createFeishuMessageRecallTransport({
            getTenantAccessToken: createFeishuTenantTokenProvider(
              authSetup.app.app_id,
              authSetup.app.app_secret,
            ),
          })
        : undefined;
    const webConfig = await loadWebConfig(options?.webConfigPath);
    const webPort = webConfig.web_port;
    const webBaseUrl = resolveDefaultWebBaseUrl(
      process.env.OVERLOAD_WEB_BASE_URL?.trim() ||
        (process.env.OVERLOAD_WEB_PORT?.trim()
          ? `http://127.0.0.1:${process.env.OVERLOAD_WEB_PORT.trim()}`
          : `http://127.0.0.1:${webPort}`),
    );
    let activeChannel: ChannelAdapter | undefined;
    const onFocusCardPatch = createDaemonFocusCardPatchHandler({
      getDb: () => db,
      getChannel: () => activeChannel,
    });
    web = await hostControlPlane(
      webPort,
      paths.controlPath,
      recallTransport,
      onFocusCardPatch,
      () => wakeFn?.(),
      webConfig.web_local_no_auth,
    );

    const oauthConfigOptions = {
      ...(options?.feishuConfigPath ? { configPath: options.feishuConfigPath } : {}),
      stateDir: paths.stateDir,
    };

    const channel = channelFactory({
      appId: authSetup.app.app_id,
      appSecret: authSetup.app.app_secret,
      instanceId: authSetup.instanceId,
      db,
      webBaseUrl,
      recallTransport,
      oauthConfigOptions,
      proactiveStateDir: paths.proactiveStateDir,
      controlPath: paths.controlPath,
      lookupOutbound: (id) => (db ? lookupOutboundMessage(db, id) : null),
      recordOutbound: (entry) => {
        if (db) recordOutboundMessage(db, entry);
      },
      executeUndo: (token) =>
        db ? executeUndoToken(db, token) : { ok: false, summary: "数据库未就绪" },
      executeTriageNow: async ({ chatId, actorId }) => {
        const store = new ProactiveStore(paths.proactiveStateDir, { db });
        store.recoverInterrupted();
        const res = runProactiveTriageConvergence(store, { chatId, actorId });
        wakeFn?.();
        return {
          summary: res.summary,
          scannedObservations: res.scannedObservations,
          vipCount: res.vipCount,
          pendingApprovals: res.pendingApprovals,
        };
      },
      botOpenId: process.env.FEISHU_BOT_OPEN_ID,
      ambientWake: process.env.OVERLOAD_AMBIENT_WAKE === "1",
      followOpenIds: process.env.OVERLOAD_VIP_OPEN_IDS?.split(",").filter(Boolean),
    });
    activeChannel = channel;

    const runtime = runtimeFactory();

    if (authSetup.entries.some((entry) => entry.workId)) {
      if (process.env.OVERLOAD_ORCHESTRATOR_PATH) {
        coordinatorDb = openStore(process.env.OVERLOAD_ORCHESTRATOR_PATH);
        ownsCoordinatorDb = true;
      } else {
        coordinatorDb = db;
      }
    }

    bridge = coordinatorDb ? new CoordinatorBridge(db, coordinatorDb, paths.proactiveStateDir) : null;
    bridge?.start(Number(process.env.OVERLOAD_COORDINATOR_PORT ?? 4891));

    workers = coordinatorDb
      ? new CoordinatorWorkers(
          coordinatorDb,
          runtime,
          paths.artifactsRoot,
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
          paths.artifactsRoot,
          workers ?? undefined,
        )
      : null;

    service = new AdapterService(db, {
      runtime,
      channels: [channel],
      cwd,
      proactiveStateDir: paths.proactiveStateDir,
      runtimeConfig: (conversation) => {
        const chatId = (JSON.parse(conversation.address) as { chatId: string }).chatId;
        const path = runtimeConfigs.get(chatId);
        if (requiredChats.has(chatId) && !path) throw new Error("runtime_approval_gate_missing");
        return path
          ? {
              configPath: path,
              requiredApprovalGate: requiredChats.has(chatId),
              approvalRoot: requiredChats.has(chatId) ? approvalRoot : undefined,
            }
          : undefined;
      },
      coordinator: bridge
        ? (conversation, reference) =>
            conversation.coordinator_work_id
              ? bridge!.bind(conversation, reference, conversation.coordinator_work_id)
              : undefined
        : undefined,
      silentTurn: bridge ? (turnId) => bridge!.isWakeup(turnId) : undefined,
      coordinatorDecision: bridge
        ? (item, answer, actor) => bridge!.decide(item, answer, actor)
        : undefined,
      provider: process.env.OVERLOAD_PI_PROVIDER,
      model: process.env.OVERLOAD_PI_MODEL,
      allowedModels: process.env.OVERLOAD_PI_ALLOWED_MODELS?.split(",").filter(Boolean),
      webBaseUrl,
      ownerDmAddress: (ownerId, instanceId, tenantId, excludeChatId) => {
        const dm = authSetup.entries.find(
          (entry) =>
            entry.appId === authSetup.app.app_id &&
            entry.ownerId === ownerId &&
            entry.instanceId === instanceId &&
            entry.tenantId === tenantId &&
            entry.role !== "requester" &&
            entry.chatId !== excludeChatId,
        );
        return dm ? { instanceId, tenantId, chatId: dm.chatId } : null;
      },
      authorize: (identity, address) =>
        authorizeDaemonConversation(
          {
            appId: authSetup.app.app_id,
            entries: authSetup.entries,
            feishuConfig: authSetup.feishuConfig,
            strictAuthFileMode: authSetup.strictAuthFileMode,
          },
          identity,
          address,
        ),
      onWake: () => wakeFn?.(),
    });

    let ticking = false;
    let wakePending = false;
    const tick = async () => {
      if (ticking) {
        wakePending = true;
        return;
      }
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
        if (wakePending) {
          wakePending = false;
          requestWake();
        }
      }
    };
    const requestWake = () => {
      if (ticking) {
        wakePending = true;
        return;
      }
      if (wakeTimer) return;
      wakeTimer = setTimeout(() => {
        wakeTimer = undefined;
        void tick();
      }, WAKE_DEBOUNCE_MS);
      wakeTimer.unref?.();
    };
    wakeFn = requestWake;
    await service.start();
    factWorker = new FactWorker(db);
    factWorker.start();
    timer = setInterval(() => void tick(), DEFAULT_FALLBACK_TICK_MS);
    await tick();
    let stopped = false;
    let stopping: Promise<void> | undefined;
    return {
      service,
      stop() {
        if (stopped) return Promise.resolve();
        if (stopping) return stopping;
        stopping = (async () => {
          wakeFn = undefined;
          wakePending = false;
          if (wakeTimer) {
            clearTimeout(wakeTimer);
            wakeTimer = undefined;
          }
          clearInterval(timer);
          factWorker?.stop();
          await service!.stop();
          web?.stop(true);
          await workers?.close();
          bridge?.stop();
          if (ownsCoordinatorDb) coordinatorDb?.close();
          db!.close();
          stopped = true;
        })();
        stopping.catch(() => {
          stopping = undefined;
        });
        return stopping;
      },
    };
  } catch (error) {
    wakeFn = undefined;
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
    }
    clearInterval(timer);
    factWorker?.stop();
    const failures: unknown[] = [];
    try {
      await service?.stop();
    } catch (failure) {
      failures.push(failure);
    }
    try {
      web?.stop(true);
    } catch (failure) {
      failures.push(failure);
    }
    try {
      bridge?.stop();
    } catch (failure) {
      failures.push(failure);
    }
    try {
      await workers?.close();
    } catch (failure) {
      failures.push(failure);
    }
    if (ownsCoordinatorDb) {
      try {
        coordinatorDb?.close();
      } catch (failure) {
        failures.push(failure);
      }
    }
    try {
      db?.close();
    } catch (failure) {
      failures.push(failure);
    }
    if (failures.length) {
      throw Object.assign(
        new AggregateError([error, ...failures], "Adapter startup and cleanup failed"),
        { retainAppLock: true },
      );
    }
    throw error;
  }
}

if (import.meta.main) {
  void (async () => {
    const cliArgs = parseDaemonCliArgs(process.argv.slice(2));
    const daemon = await startAdapterDaemon(cliArgs);
    console.log("Feishu long-connection daemon started");
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => {
        void daemon.stop().then(() => process.exit(0));
      });
    }
  })().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

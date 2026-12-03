import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const DEFAULT_OAUTH_EXPIRY_BUFFER_MS = 10 * 60_000;

export interface FeishuOAuthTokens {
  userAccessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scopes?: string[];
}

export interface FeishuAuthorizedRoute {
  appId: string;
  instanceId: string;
  tenantId: string;
  userId: string;
  ownerId: string;
  chatId: string;
  role?: "owner" | "requester";
  workId?: string;
  runtimeConfigPath?: string;
}

export interface FeishuConfig {
  /** Bot Plane: Feishu application ID (e.g., cli_xxx). */
  appId: string;
  /** Bot Plane: Feishu application secret. */
  appSecret: string;
  /** Bot Plane: Primary owner's Feishu open_id (ou_xxx). */
  ownerOpenId: string;
  /** Bot Plane: Optional tenant_key restriction. */
  tenantKey?: string;
  /** Bot Plane: Optional open_ids whose messages/signals are followed. */
  followOpenIds?: string[];
  /** Bot Plane: Whether ambient non-mention group wake is enabled (defaults to false). */
  ambientWake?: boolean;
  /** Backward-compatible operator identity (decision_owner / actor). */
  ownerId?: string;
  /** Backward-compatible primary owner DM / brief delivery chat_id (oc_xxx). */
  ownerChatId?: string;
  /** Backward-compatible adapter channel instance identifier. */
  instanceId?: string;
  /** Backward-compatible allowed open_ids (owner + authorized requesters). */
  allowedOpenIds?: string[];
  /** Backward-compatible explicit channel authorization routes. */
  routes?: FeishuAuthorizedRoute[];
  /** User OAuth History Plane credentials. */
  oauth?: FeishuOAuthTokens;
}

export interface FeishuConfigOptions {
  /** Explicit path to unified feishu.json (highest precedence). */
  configPath?: string;
  /** Overload state root directory (defaults to OVERLOAD_STATE_DIR || ~/.overload). */
  stateDir?: string;
  /** Explicit path override for legacy feishu-app.json. */
  legacyAppFile?: string;
  /** Explicit path override for legacy OVERLOAD_CHANNEL_AUTH_FILE. */
  channelAuthFile?: string;
  /** Explicit path override for legacy feishu-auth.json. */
  legacyAuthFile?: string;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function uniqueStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const str = nonEmptyString(item);
    if (str && !seen.has(str)) {
      seen.add(str);
      out.push(str);
    }
  }
  return out;
}

function defaultStateDir(): string {
  return process.env.OVERLOAD_STATE_DIR?.trim() || join(homedir(), ".overload");
}

function normalizeOptions(options?: FeishuConfigOptions | string): FeishuConfigOptions {
  if (!options) return {};
  if (typeof options === "string") {
    const trimmed = options.trim();
    if (!trimmed) return {};
    if (trimmed.endsWith(".json")) {
      return { configPath: trimmed };
    }
    if (existsSync(trimmed)) {
      try {
        if (statSync(trimmed).isFile()) return { configPath: trimmed };
      } catch {}
    }
    return { stateDir: trimmed };
  }
  return options;
}

/**
 * Resolves the authoritative path for unified `feishu.json`.
 * Precedence: `options.configPath` > `OVERLOAD_FEISHU_CONFIG_FILE` > `<stateDir>/feishu.json` > `~/.overload/feishu.json`.
 */
export function resolveFeishuConfigPath(options?: FeishuConfigOptions | string): string {
  const opts = normalizeOptions(options);
  if (opts.configPath?.trim()) {
    return opts.configPath.trim();
  }
  const envFile = process.env.OVERLOAD_FEISHU_CONFIG_FILE?.trim();
  if (envFile) {
    return envFile;
  }
  const baseDir = opts.stateDir?.trim() || defaultStateDir();
  return join(baseDir, "feishu.json");
}

function normalizeEpochMs(ts: number): number {
  if (!Number.isFinite(ts) || ts <= 0) return ts;
  return ts < 1_000_000_000_000 ? ts * 1000 : ts;
}

/**
 * Checks whether the User OAuth History Plane token is missing, already expired,
 * or expiring within `bufferMs` (defaults to 10 minutes).
 */
export function isOAuthTokenExpiringSoon(
  oauth: FeishuOAuthTokens | null | undefined,
  bufferMs: number = DEFAULT_OAUTH_EXPIRY_BUFFER_MS,
  nowMs: number = Date.now(),
): boolean {
  if (!oauth || !nonEmptyString(oauth.userAccessToken)) {
    return true;
  }
  if (oauth.expiresAt === undefined || oauth.expiresAt === null) {
    return false;
  }
  if (typeof oauth.expiresAt !== "number" || !Number.isFinite(oauth.expiresAt) || oauth.expiresAt <= 0) {
    return true;
  }
  const expiresAtMs = normalizeEpochMs(oauth.expiresAt);
  const effectiveBuffer = Number.isFinite(bufferMs) ? Math.max(0, bufferMs) : DEFAULT_OAUTH_EXPIRY_BUFFER_MS;
  return expiresAtMs <= nowMs + effectiveBuffer;
}

function parseOAuthSection(raw: unknown): FeishuOAuthTokens | undefined {
  if (!isObjectRecord(raw)) return undefined;
  const userAccessToken =
    nonEmptyString(raw.userAccessToken) ??
    nonEmptyString(raw.user_access_token) ??
    nonEmptyString(raw.accessToken) ??
    nonEmptyString(raw.access_token);
  if (!userAccessToken) return undefined;

  const refreshToken =
    nonEmptyString(raw.refreshToken) ??
    nonEmptyString(raw.refresh_token);

  const rawExpires = raw.expiresAt ?? raw.expires_at;
  const expiresAt =
    typeof rawExpires === "number" && Number.isFinite(rawExpires)
      ? normalizeEpochMs(rawExpires)
      : undefined;

  const scopes =
    uniqueStringArray(raw.scopes) ??
    (typeof raw.scope === "string" && raw.scope.trim()
      ? Array.from(new Set(raw.scope.trim().split(/[\s,]+/).filter(Boolean)))
      : undefined);

  return {
    userAccessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(scopes ? { scopes } : {}),
  };
}

interface ParsedLegacyAuth {
  routes: FeishuAuthorizedRoute[];
  ownerOpenId?: string;
  ownerId?: string;
  ownerChatId?: string;
  tenantKey?: string;
  instanceId?: string;
  appId?: string;
  allowedOpenIds: string[];
}

function parseAuthEntriesPayload(raw: unknown, fallbackAppId?: string): ParsedLegacyAuth {
  const routes: FeishuAuthorizedRoute[] = [];
  const allowedSet = new Set<string>();
  let ownerOpenId: string | undefined;
  let ownerId: string | undefined;
  let ownerChatId: string | undefined;
  let tenantKey: string | undefined;
  let instanceId: string | undefined;
  let appId: string | undefined;

  const rows: unknown[] = Array.isArray(raw)
    ? raw
    : isObjectRecord(raw) && Array.isArray(raw.routes)
      ? raw.routes
      : isObjectRecord(raw) && Array.isArray(raw.entries)
        ? raw.entries
        : isObjectRecord(raw)
          ? [raw]
          : [];

  // Prefer rows matching fallbackAppId with role === "owner" when selecting primary owner defaults.
  const recordRows = rows.filter(isObjectRecord);
  const sortedForOwner = [...recordRows].sort((a, b) => {
    const aAppMatch = fallbackAppId && (a.appId === fallbackAppId || a.app_id === fallbackAppId) ? 1 : 0;
    const bAppMatch = fallbackAppId && (b.appId === fallbackAppId || b.app_id === fallbackAppId) ? 1 : 0;
    if (aAppMatch !== bAppMatch) return bAppMatch - aAppMatch;
    const aOwner = a.role === "owner" ? 2 : a.role === undefined ? 1 : 0;
    const bOwner = b.role === "owner" ? 2 : b.role === undefined ? 1 : 0;
    return bOwner - aOwner;
  });

  for (const row of sortedForOwner) {
    const rowAppId = nonEmptyString(row.appId) ?? nonEmptyString(row.app_id);
    const rowInstanceId = nonEmptyString(row.instanceId) ?? nonEmptyString(row.instance_id);
    const rowTenant =
      nonEmptyString(row.tenantKey) ??
      nonEmptyString(row.tenant_key) ??
      nonEmptyString(row.tenantId) ??
      nonEmptyString(row.tenant_id);
    const rowUserOpenId =
      nonEmptyString(row.ownerOpenId) ??
      nonEmptyString(row.owner_open_id) ??
      nonEmptyString(row.openId) ??
      nonEmptyString(row.open_id) ??
      nonEmptyString(row.userId) ??
      nonEmptyString(row.user_id);
    const rowOwnerId = nonEmptyString(row.ownerId) ?? nonEmptyString(row.owner_id);
    const rowChatId =
      nonEmptyString(row.ownerChatId) ??
      nonEmptyString(row.owner_chat_id) ??
      nonEmptyString(row.chatId) ??
      nonEmptyString(row.chat_id);
    const rowRole =
      row.role === "owner" || row.role === "requester" ? row.role : undefined;

    if (!appId && rowAppId) appId = rowAppId;
    if (!instanceId && rowInstanceId) instanceId = rowInstanceId;
    if (!tenantKey && rowTenant) tenantKey = rowTenant;

    if (rowRole !== "requester") {
      if (!ownerOpenId && rowUserOpenId) ownerOpenId = rowUserOpenId;
      if (!ownerId && rowOwnerId) ownerId = rowOwnerId;
      if (!ownerChatId && rowChatId) ownerChatId = rowChatId;
    }

    if (rowUserOpenId) allowedSet.add(rowUserOpenId);
    const extraAllowed = uniqueStringArray(row.allowedOpenIds ?? row.allowed_open_ids);
    if (extraAllowed) {
      for (const id of extraAllowed) allowedSet.add(id);
    }
  }

  for (const row of recordRows) {
    const rAppId = nonEmptyString(row.appId) ?? nonEmptyString(row.app_id) ?? fallbackAppId ?? appId;
    const rChatId = nonEmptyString(row.chatId) ?? nonEmptyString(row.chat_id);
    const rUserId =
      nonEmptyString(row.userId) ??
      nonEmptyString(row.user_id) ??
      nonEmptyString(row.openId) ??
      nonEmptyString(row.open_id) ??
      ownerOpenId;
    const rOwnerId =
      nonEmptyString(row.ownerId) ??
      nonEmptyString(row.owner_id) ??
      ownerId ??
      rUserId;
    const rInstanceId =
      nonEmptyString(row.instanceId) ??
      nonEmptyString(row.instance_id) ??
      instanceId ??
      process.env.FEISHU_INSTANCE_ID?.trim() ??
      "default";
    const rTenantId =
      nonEmptyString(row.tenantId) ??
      nonEmptyString(row.tenant_id) ??
      nonEmptyString(row.tenantKey) ??
      nonEmptyString(row.tenant_key) ??
      tenantKey ??
      "";
    const rRole =
      row.role === "owner" || row.role === "requester" ? row.role : undefined;
    const rWorkId = nonEmptyString(row.workId);
    const rRuntimeConfigPath = nonEmptyString(row.runtimeConfigPath);

    if (rAppId && rChatId && rUserId && rOwnerId) {
      routes.push({
        appId: rAppId,
        instanceId: rInstanceId,
        tenantId: rTenantId,
        userId: rUserId,
        ownerId: rOwnerId,
        chatId: rChatId,
        ...(rRole ? { role: rRole } : {}),
        ...(rWorkId ? { workId: rWorkId } : {}),
        ...(rRuntimeConfigPath ? { runtimeConfigPath: rRuntimeConfigPath } : {}),
      });
    }
  }

  if (!ownerOpenId && allowedSet.size > 0) {
    ownerOpenId = Array.from(allowedSet)[0];
  }
  if (!ownerOpenId && ownerId) {
    ownerOpenId = ownerId;
  }

  return {
    routes: dedupeRoutes(routes),
    ownerOpenId,
    ownerId,
    ownerChatId,
    tenantKey,
    instanceId,
    appId,
    allowedOpenIds: Array.from(allowedSet),
  };
}

function dedupeRoutes(routes: FeishuAuthorizedRoute[]): FeishuAuthorizedRoute[] {
  const out: FeishuAuthorizedRoute[] = [];
  const seen = new Set<string>();
  for (const r of routes) {
    const key = JSON.stringify([r.appId, r.instanceId, r.tenantId, r.userId, r.chatId]);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(r);
    }
  }
  return out;
}

function tryReadJsonFile(filePath: string | undefined): unknown {
  if (!filePath || !existsSync(filePath)) return undefined;
  const content = readFileSync(filePath, "utf8");
  return JSON.parse(content);
}

function readLegacySources(
  baseDir: string,
  opts: FeishuConfigOptions,
): { found: boolean; config: Partial<FeishuConfig>; routes: FeishuAuthorizedRoute[] } {
  let found = false;
  let appId: string | undefined;
  let appSecret: string | undefined;
  let oauth: FeishuOAuthTokens | undefined;

  const appFile =
    opts.legacyAppFile?.trim() ||
    process.env.FEISHU_APP_FILE?.trim() ||
    join(baseDir, "feishu-app.json");

  if (existsSync(appFile)) {
    const rawApp = tryReadJsonFile(appFile);
    if (isObjectRecord(rawApp)) {
      found = true;
      appId = nonEmptyString(rawApp.appId) ?? nonEmptyString(rawApp.app_id);
      appSecret = nonEmptyString(rawApp.appSecret) ?? nonEmptyString(rawApp.app_secret);
      oauth = parseOAuthSection(rawApp.oauth ?? rawApp);
    }
  }

  const envAppId = nonEmptyString(process.env.FEISHU_APP_ID);
  const envAppSecret = nonEmptyString(process.env.FEISHU_APP_SECRET);
  if (envAppId || envAppSecret) {
    found = true;
    appId = appId ?? envAppId;
    appSecret = appSecret ?? envAppSecret;
  }

  const channelAuthPath =
    opts.channelAuthFile?.trim() || process.env.OVERLOAD_CHANNEL_AUTH_FILE?.trim();
  const legacyAuthPath =
    opts.legacyAuthFile?.trim() || join(baseDir, "feishu-auth.json");

  const parsedAuths: ParsedLegacyAuth[] = [];
  for (const authPath of [channelAuthPath, legacyAuthPath]) {
    if (authPath && existsSync(authPath)) {
      const rawAuth = tryReadJsonFile(authPath);
      if (rawAuth !== undefined) {
        found = true;
        parsedAuths.push(parseAuthEntriesPayload(rawAuth, appId));
        if (isObjectRecord(rawAuth) && !oauth) {
          oauth = parseOAuthSection(rawAuth.oauth ?? rawAuth);
        }
      }
    }
  }

  const mergedRoutes = dedupeRoutes(parsedAuths.flatMap(p => p.routes));
  const allowedSet = new Set<string>();
  for (const p of parsedAuths) {
    for (const id of p.allowedOpenIds) allowedSet.add(id);
  }

  const ownerOpenId = parsedAuths.map(p => p.ownerOpenId).find(Boolean);
  const ownerId = parsedAuths.map(p => p.ownerId).find(Boolean);
  const ownerChatId = parsedAuths.map(p => p.ownerChatId).find(Boolean);
  const tenantKey = parsedAuths.map(p => p.tenantKey).find(Boolean);
  const instanceId =
    nonEmptyString(process.env.FEISHU_INSTANCE_ID) ??
    parsedAuths.map(p => p.instanceId).find(Boolean);
  appId = appId ?? parsedAuths.map(p => p.appId).find(Boolean);

  if (ownerOpenId) allowedSet.add(ownerOpenId);

  return {
    found,
    routes: mergedRoutes,
    config: {
      appId: appId ?? "",
      appSecret: appSecret ?? "",
      ownerOpenId: ownerOpenId ?? "",
      ...(tenantKey ? { tenantKey } : {}),
      ...(ownerId ? { ownerId } : {}),
      ...(ownerChatId ? { ownerChatId } : {}),
      ...(instanceId ? { instanceId } : {}),
      ...(allowedSet.size > 0 ? { allowedOpenIds: Array.from(allowedSet) } : {}),
      ...(mergedRoutes.length > 0 ? { routes: mergedRoutes } : {}),
      ...(oauth ? { oauth } : {}),
    },
  };
}

function normalizeFeishuConfigObject(
  raw: Record<string, unknown>,
  legacySupplement?: { config: Partial<FeishuConfig>; routes: FeishuAuthorizedRoute[] },
): FeishuConfig {
  const appId =
    nonEmptyString(raw.appId) ??
    nonEmptyString(raw.app_id) ??
    legacySupplement?.config.appId ??
    "";
  const appSecret =
    nonEmptyString(raw.appSecret) ??
    nonEmptyString(raw.app_secret) ??
    legacySupplement?.config.appSecret ??
    "";

  const parsedInlineAuth = parseAuthEntriesPayload(raw, appId);

  const allowedFromRaw = uniqueStringArray(raw.allowedOpenIds ?? raw.allowed_open_ids) ?? [];
  const ownerOpenId =
    nonEmptyString(raw.ownerOpenId) ??
    nonEmptyString(raw.owner_open_id) ??
    nonEmptyString(raw.ownerUserId) ??
    nonEmptyString(raw.owner_user_id) ??
    nonEmptyString(raw.openId) ??
    nonEmptyString(raw.open_id) ??
    nonEmptyString(raw.userId) ??
    nonEmptyString(raw.user_id) ??
    allowedFromRaw[0] ??
    parsedInlineAuth.ownerOpenId ??
    legacySupplement?.config.ownerOpenId ??
    "";

  const tenantKey =
    nonEmptyString(raw.tenantKey) ??
    nonEmptyString(raw.tenant_key) ??
    nonEmptyString(raw.tenantId) ??
    nonEmptyString(raw.tenant_id) ??
    parsedInlineAuth.tenantKey ??
    legacySupplement?.config.tenantKey;

  const followOpenIds = uniqueStringArray(raw.followOpenIds ?? raw.follow_open_ids);

  const ambientWake =
    typeof raw.ambientWake === "boolean"
      ? raw.ambientWake
      : typeof raw.ambient_wake === "boolean"
        ? raw.ambient_wake
        : false;

  const ownerId =
    nonEmptyString(raw.ownerId) ??
    nonEmptyString(raw.owner_id) ??
    parsedInlineAuth.ownerId ??
    legacySupplement?.config.ownerId ??
    (ownerOpenId || undefined);

  const ownerChatId =
    nonEmptyString(raw.ownerChatId) ??
    nonEmptyString(raw.owner_chat_id) ??
    nonEmptyString(raw.chatId) ??
    nonEmptyString(raw.chat_id) ??
    parsedInlineAuth.ownerChatId ??
    legacySupplement?.config.ownerChatId;

  const instanceId =
    nonEmptyString(raw.instanceId) ??
    nonEmptyString(raw.instance_id) ??
    nonEmptyString(process.env.FEISHU_INSTANCE_ID) ??
    parsedInlineAuth.instanceId ??
    legacySupplement?.config.instanceId;

  const allowedSet = new Set<string>();
  if (ownerOpenId) allowedSet.add(ownerOpenId);
  for (const id of allowedFromRaw) allowedSet.add(id);
  for (const id of parsedInlineAuth.allowedOpenIds) allowedSet.add(id);
  if (legacySupplement?.config.allowedOpenIds) {
    for (const id of legacySupplement.config.allowedOpenIds) allowedSet.add(id);
  }

  const combinedRoutes = dedupeRoutes([
    ...parsedInlineAuth.routes,
    ...(legacySupplement?.routes ?? []),
  ]);

  const oauth =
    parseOAuthSection(raw.oauth) ??
    parseOAuthSection(raw) ??
    legacySupplement?.config.oauth;

  return {
    appId,
    appSecret,
    ownerOpenId,
    ...(tenantKey ? { tenantKey } : {}),
    ...(followOpenIds ? { followOpenIds } : {}),
    ambientWake,
    ...(ownerId ? { ownerId } : {}),
    ...(ownerChatId ? { ownerChatId } : {}),
    ...(instanceId ? { instanceId } : {}),
    ...(allowedSet.size > 0 ? { allowedOpenIds: Array.from(allowedSet) } : {}),
    ...(combinedRoutes.length > 0 ? { routes: combinedRoutes } : {}),
    ...(oauth ? { oauth } : {}),
  };
}

/**
 * Loads the unified Feishu dual-plane configuration from `feishu.json`.
 * If `feishu.json` does not exist yet, seamlessly falls back to merging legacy
 * `OVERLOAD_CHANNEL_AUTH_FILE`, `feishu-app.json`, and `feishu-auth.json`.
 * Returns `null` only when neither `feishu.json` nor any legacy credential/auth source exists.
 */
export function loadFeishuConfig(options?: FeishuConfigOptions | string): FeishuConfig | null {
  const opts = normalizeOptions(options);
  const configPath = resolveFeishuConfigPath(opts);
  const baseDir = opts.stateDir?.trim() || dirname(configPath);
  const legacy = readLegacySources(baseDir, opts);

  if (existsSync(configPath)) {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
    if (!isObjectRecord(parsed)) {
      throw new Error(`Invalid Feishu config in ${configPath}: expected a JSON object`);
    }
    return normalizeFeishuConfigObject(parsed, legacy.found ? legacy : undefined);
  }

  if (!legacy.found) {
    return null;
  }

  return normalizeFeishuConfigObject({}, legacy);
}

/**
 * Loads FeishuConfig and throws if credentials (`appId`, `appSecret`) are missing.
 */
export function requireFeishuConfig(options?: FeishuConfigOptions | string): FeishuConfig {
  const config = loadFeishuConfig(options);
  if (!config || !config.appId || !config.appSecret) {
    const target = resolveFeishuConfigPath(options);
    throw new Error(
      `Missing Feishu credentials (appId/appSecret). Configure ${target} or set FEISHU_APP_ID/FEISHU_APP_SECRET.`,
    );
  }
  return config;
}

/**
 * Atomically persists `FeishuConfig` to `feishu.json` with strict `0o600` permissions
 * using a same-directory temporary file + `chmodSync(0o600)` + `renameSync`.
 */
export function saveFeishuConfig(
  config: FeishuConfig,
  options?: FeishuConfigOptions | string,
): string {
  const targetPath = resolveFeishuConfigPath(options);
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const normalized = normalizeFeishuConfigObject(config as unknown as Record<string, unknown>);
  const payload = JSON.stringify(normalized, null, 2) + "\n";
  const tmpPath = join(dir, `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);

  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, targetPath);
    chmodSync(targetPath, 0o600);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
    throw err;
  }

  return targetPath;
}

/**
 * Atomically updates (or clears when `null`) the `oauth` User OAuth History Plane tokens
 * in `feishu.json`, preserving all Bot Plane fields (migrating from legacy files if needed).
 */
export function updateFeishuOAuthTokens(
  oauth: Partial<FeishuOAuthTokens> | null,
  options?: FeishuConfigOptions | string,
): FeishuConfig {
  const existing = loadFeishuConfig(options) ?? {
    appId: "",
    appSecret: "",
    ownerOpenId: "",
    ambientWake: false,
  };

  let nextOAuth: FeishuOAuthTokens | undefined;
  if (oauth !== null && oauth !== undefined) {
    const mergedUserAccessToken =
      nonEmptyString(oauth.userAccessToken) ?? existing.oauth?.userAccessToken;
    if (!mergedUserAccessToken) {
      throw new Error("updateFeishuOAuthTokens requires a non-empty userAccessToken");
    }
    const mergedRefreshToken =
      oauth.refreshToken !== undefined
        ? nonEmptyString(oauth.refreshToken)
        : existing.oauth?.refreshToken;
    const mergedExpiresAt =
      oauth.expiresAt !== undefined
        ? normalizeEpochMs(oauth.expiresAt)
        : existing.oauth?.expiresAt;
    const mergedScopes =
      oauth.scopes !== undefined
        ? uniqueStringArray(oauth.scopes)
        : existing.oauth?.scopes;

    nextOAuth = {
      userAccessToken: mergedUserAccessToken,
      ...(mergedRefreshToken ? { refreshToken: mergedRefreshToken } : {}),
      ...(mergedExpiresAt !== undefined ? { expiresAt: mergedExpiresAt } : {}),
      ...(mergedScopes ? { scopes: mergedScopes } : {}),
    };
  }

  const updated: FeishuConfig = {
    ...existing,
    ambientWake: existing.ambientWake ?? false,
  };
  if (nextOAuth) {
    updated.oauth = nextOAuth;
  } else {
    delete updated.oauth;
  }

  saveFeishuConfig(updated, options);
  return updated;
}

/**
 * Converts a unified `FeishuConfig` into channel `FeishuAuthorizedRoute[]` entries.
 */
export function toFeishuAuthorizationEntries(config: FeishuConfig): FeishuAuthorizedRoute[] {
  if (config.routes && config.routes.length > 0) {
    return dedupeRoutes(config.routes);
  }
  if (config.appId && config.ownerOpenId && config.ownerChatId) {
    return [
      {
        appId: config.appId,
        instanceId: config.instanceId || process.env.FEISHU_INSTANCE_ID?.trim() || "default",
        tenantId: config.tenantKey || "",
        userId: config.ownerOpenId,
        ownerId: config.ownerId || config.ownerOpenId,
        chatId: config.ownerChatId,
        role: "owner",
      },
    ];
  }
  return [];
}

/**
 * Checks whether an operator/sender matches the authorized owner in `FeishuConfig`.
 */
export function isFeishuOwnerAuthorized(
  config: FeishuConfig,
  check: {
    appId?: string;
    instanceId?: string;
    tenantId?: string;
    userId: string;
    chatId?: string;
  },
): boolean {
  if (check.appId && config.appId && check.appId !== config.appId) {
    return false;
  }
  if (config.routes && config.routes.length > 0 && check.chatId) {
    const matchedRoute = config.routes.some(
      r =>
        (!r.appId || r.appId === config.appId) &&
        (!check.instanceId || !r.instanceId || r.instanceId === check.instanceId) &&
        (!check.tenantId || !r.tenantId || r.tenantId === check.tenantId) &&
        r.userId === check.userId &&
        r.chatId === check.chatId &&
        (r.role === undefined || r.role === "owner"),
    );
    if (matchedRoute) return true;
  }
  if (config.tenantKey && check.tenantId && config.tenantKey !== check.tenantId) {
    return false;
  }
  return Boolean(config.ownerOpenId && check.userId === config.ownerOpenId);
}

export {
  DEFAULT_OAUTH_REFRESH_INTERVAL_MS,
  fetchFeishuHistoryMessagesWithUserOAuth,
  refreshFeishuUserAccessToken,
  startFeishuOAuthAutoRefresh,
  type FeishuHistoryMessage,
  type FeishuOAuthAutoRefreshOptions,
  type FeishuOAuthAutoRefresher,
  type FeishuOAuthRefreshFn,
  type FeishuOAuthRefreshResponse,
  type FeishuOAuthRefreshResult,
  type FetchFeishuHistoryOptions,
  type RefreshFeishuOAuthOptions,
} from "./feishu-oauth";

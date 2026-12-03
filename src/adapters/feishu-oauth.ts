import {
  DEFAULT_OAUTH_EXPIRY_BUFFER_MS,
  isOAuthTokenExpiringSoon,
  loadFeishuConfig,
  updateFeishuOAuthTokens,
  type FeishuConfigOptions,
  type FeishuOAuthTokens,
} from "./feishu-config";

export const DEFAULT_OAUTH_REFRESH_INTERVAL_MS = 10 * 60_000;
const DEFAULT_FEISHU_API_BASE = "https://open.feishu.cn";
const DEFAULT_OAUTH_FETCH_TIMEOUT_MS = 15_000;

export interface FeishuOAuthRefreshResponse {
  readonly userAccessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt?: number;
  readonly scopes?: string[];
}

export type FeishuOAuthRefreshFn = (params: {
  appId: string;
  appSecret: string;
  refreshToken: string;
  nowMs: number;
}) => Promise<FeishuOAuthRefreshResponse>;

export type FeishuOAuthRefreshResult =
  | { readonly status: "fresh"; readonly oauth: FeishuOAuthTokens }
  | { readonly status: "refreshed"; readonly oauth: FeishuOAuthTokens }
  | { readonly status: "skipped"; readonly reason: string }
  | { readonly status: "failed"; readonly error: string };

export interface RefreshFeishuOAuthOptions {
  readonly configOptions?: FeishuConfigOptions | string;
  readonly bufferMs?: number;
  readonly nowMs?: number;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly refreshFn?: FeishuOAuthRefreshFn;
  readonly force?: boolean;
}

export interface FeishuOAuthAutoRefreshOptions {
  readonly configOptions?: FeishuConfigOptions | string;
  readonly intervalMs?: number;
  readonly bufferMs?: number;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly refreshFn?: FeishuOAuthRefreshFn;
  readonly now?: () => number;
  readonly runImmediately?: boolean;
  readonly onRefreshed?: (result: FeishuOAuthRefreshResult) => void;
  readonly onError?: (error: unknown) => void;
}

export interface FeishuOAuthAutoRefresher {
  stop(): void;
  triggerNow(): Promise<FeishuOAuthRefreshResult>;
  readonly intervalMs: number;
}

export interface FeishuHistoryMessage {
  readonly messageId: string;
  readonly chatId: string;
  readonly threadId?: string;
  readonly rootId?: string;
  readonly senderId?: string;
  readonly senderType?: string;
  readonly msgType?: string;
  readonly createTimeMs?: number;
  readonly text: string;
}

export interface FetchFeishuHistoryOptions {
  readonly chatId: string;
  readonly pageSize?: number;
  readonly startTimeSec?: number;
  readonly endTimeSec?: number;
  readonly sortType?: "ByCreateTimeAsc" | "ByCreateTimeDesc";
  readonly configOptions?: FeishuConfigOptions | string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly refreshFn?: FeishuOAuthRefreshFn;
  readonly nowMs?: number;
}

async function defaultRefreshFeishuOAuthToken(params: {
  appId: string;
  appSecret: string;
  refreshToken: string;
  nowMs: number;
  apiBaseUrl: string;
  fetchImpl: typeof fetch;
}): Promise<FeishuOAuthRefreshResponse> {
  const base = params.apiBaseUrl.replace(/\/+$/, "");
  const resp = await params.fetchImpl(`${base}/open-apis/authen/v2/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: params.appId,
      client_secret: params.appSecret,
      refresh_token: params.refreshToken,
    }),
    signal: AbortSignal.timeout(DEFAULT_OAUTH_FETCH_TIMEOUT_MS),
  });
  const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
  const code = typeof body?.code === "number" ? body.code : 0;
  if (!resp.ok || code !== 0) {
    const msg = typeof body?.msg === "string" ? body.msg : typeof body?.error_description === "string" ? body.error_description : `HTTP ${resp.status}`;
    throw new Error(`feishu_oauth_refresh_failed:${code}:${msg}`);
  }
  const data = (body?.data && typeof body.data === "object" ? body.data : body) as Record<string, unknown>;
  const accessToken =
    typeof data.access_token === "string" && data.access_token.trim()
      ? data.access_token.trim()
      : typeof data.user_access_token === "string" && data.user_access_token.trim()
        ? data.user_access_token.trim()
        : "";
  if (!accessToken) {
    throw new Error("feishu_oauth_refresh_missing_access_token");
  }
  const nextRefresh =
    typeof data.refresh_token === "string" && data.refresh_token.trim()
      ? data.refresh_token.trim()
      : params.refreshToken;
  const expiresInSec =
    typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? data.expires_in
      : 7200;
  const scopeStr = typeof data.scope === "string" ? data.scope.trim() : "";
  const scopes = scopeStr ? Array.from(new Set(scopeStr.split(/[\s,]+/).filter(Boolean))) : undefined;
  return {
    userAccessToken: accessToken,
    refreshToken: nextRefresh,
    expiresAt: params.nowMs + expiresInSec * 1000,
    ...(scopes ? { scopes } : {}),
  };
}

/**
 * Checks whether the persisted User OAuth token is expiring soon (within `bufferMs`, default 10m)
 * and silently refreshes & persists it back to `feishu.json` via `updateFeishuOAuthTokens`.
 */
export async function refreshFeishuUserAccessToken(
  options: RefreshFeishuOAuthOptions = {},
): Promise<FeishuOAuthRefreshResult> {
  const cfg = loadFeishuConfig(options.configOptions);
  if (!cfg) {
    return { status: "skipped", reason: "config_not_found" };
  }
  if (!cfg.oauth) {
    return { status: "skipped", reason: "oauth_not_configured" };
  }
  const nowMs = options.nowMs ?? Date.now();
  const bufferMs = options.bufferMs ?? DEFAULT_OAUTH_EXPIRY_BUFFER_MS;
  if (!options.force && !isOAuthTokenExpiringSoon(cfg.oauth, bufferMs, nowMs)) {
    return { status: "fresh", oauth: cfg.oauth };
  }
  if (!cfg.oauth.refreshToken) {
    return { status: "skipped", reason: "refresh_token_missing" };
  }
  if (!cfg.appId || !cfg.appSecret) {
    return { status: "skipped", reason: "app_credentials_missing" };
  }
  try {
    const refreshed = options.refreshFn
      ? await options.refreshFn({
          appId: cfg.appId,
          appSecret: cfg.appSecret,
          refreshToken: cfg.oauth.refreshToken,
          nowMs,
        })
      : await defaultRefreshFeishuOAuthToken({
          appId: cfg.appId,
          appSecret: cfg.appSecret,
          refreshToken: cfg.oauth.refreshToken,
          nowMs,
          apiBaseUrl: options.apiBaseUrl ?? DEFAULT_FEISHU_API_BASE,
          fetchImpl: options.fetchImpl ?? fetch,
        });
    const updated = updateFeishuOAuthTokens(
      {
        userAccessToken: refreshed.userAccessToken,
        ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
        ...(refreshed.expiresAt !== undefined ? { expiresAt: refreshed.expiresAt } : {}),
        ...(refreshed.scopes ? { scopes: refreshed.scopes } : {}),
      },
      options.configOptions,
    );
    return { status: "refreshed", oauth: updated.oauth! };
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Starts a silent background User OAuth auto-refresh timer (default every 10 minutes / 600,000ms).
 * Always call `stop()` during channel shutdown to clear the interval and prevent timer leaks.
 */
export function startFeishuOAuthAutoRefresh(
  options: FeishuOAuthAutoRefreshOptions = {},
): FeishuOAuthAutoRefresher {
  const intervalMs =
    typeof options.intervalMs === "number" && Number.isFinite(options.intervalMs) && options.intervalMs > 0
      ? Math.floor(options.intervalMs)
      : DEFAULT_OAUTH_REFRESH_INTERVAL_MS;
  let stopped = false;
  let inFlight: Promise<FeishuOAuthRefreshResult> | null = null;

  const triggerNow = async (): Promise<FeishuOAuthRefreshResult> => {
    if (stopped) return { status: "skipped", reason: "stopped" };
    if (inFlight) return inFlight;
    const task = (async () => {
      try {
        const res = await refreshFeishuUserAccessToken({
          configOptions: options.configOptions,
          bufferMs: options.bufferMs,
          nowMs: options.now?.() ?? Date.now(),
          apiBaseUrl: options.apiBaseUrl,
          fetchImpl: options.fetchImpl,
          refreshFn: options.refreshFn,
        });
        options.onRefreshed?.(res);
        return res;
      } catch (error) {
        options.onError?.(error);
        return {
          status: "failed" as const,
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        inFlight = null;
      }
    })();
    inFlight = task;
    return task;
  };

  const timer = setInterval(() => {
    void triggerNow();
  }, intervalMs);
  if (typeof (timer as { unref?: () => void }).unref === "function") {
    (timer as { unref: () => void }).unref();
  }

  if (options.runImmediately) {
    void triggerNow();
  }

  return {
    intervalMs,
    triggerNow,
    stop(): void {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}

function extractMessageText(rawContent: unknown): string {
  if (typeof rawContent !== "string") return "";
  const trimmed = rawContent.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.text === "string") return parsed.text;
    if (typeof parsed.title === "string") return parsed.title;
  } catch {
    // Plain text fallback
  }
  return trimmed;
}

/**
 * User OAuth History Plane: fetches recent chat messages using the owner's `user_access_token`,
 * automatically refreshing the token first if it is expiring within the safety window.
 */
export async function fetchFeishuHistoryMessagesWithUserOAuth(
  options: FetchFeishuHistoryOptions,
): Promise<{ ok: true; messages: FeishuHistoryMessage[] } | { ok: false; reason: string }> {
  const refreshRes = await refreshFeishuUserAccessToken({
    configOptions: options.configOptions,
    nowMs: options.nowMs,
    apiBaseUrl: options.apiBaseUrl,
    fetchImpl: options.fetchImpl,
    refreshFn: options.refreshFn,
  });
  let token: string | undefined;
  if (refreshRes.status === "fresh" || refreshRes.status === "refreshed") {
    token = refreshRes.oauth.userAccessToken;
  } else {
    const cfg = loadFeishuConfig(options.configOptions);
    if (cfg?.oauth?.userAccessToken && !isOAuthTokenExpiringSoon(cfg.oauth, 0, options.nowMs ?? Date.now())) {
      token = cfg.oauth.userAccessToken;
    }
  }
  if (!token) {
    return {
      ok: false,
      reason: refreshRes.status === "failed" ? refreshRes.error : refreshRes.status === "skipped" ? refreshRes.reason : "oauth_token_unavailable",
    };
  }

  const base = (options.apiBaseUrl ?? DEFAULT_FEISHU_API_BASE).replace(/\/+$/, "");
  const query = new URLSearchParams({
    container_id_type: "chat",
    container_id: options.chatId,
    page_size: String(Math.min(50, Math.max(1, options.pageSize ?? 20))),
    sort_type: options.sortType ?? "ByCreateTimeDesc",
  });
  if (options.startTimeSec !== undefined) query.set("start_time", String(Math.floor(options.startTimeSec)));
  if (options.endTimeSec !== undefined) query.set("end_time", String(Math.floor(options.endTimeSec)));

  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const resp = await fetchImpl(`${base}/open-apis/im/v1/messages?${query.toString()}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(DEFAULT_OAUTH_FETCH_TIMEOUT_MS),
    });
    const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    const code = typeof body?.code === "number" ? body.code : 0;
    if (!resp.ok || code !== 0) {
      const msg = typeof body?.msg === "string" ? body.msg : `HTTP ${resp.status}`;
      return { ok: false, reason: `feishu_history_fetch_failed:${code}:${msg}` };
    }
    const data = (body?.data && typeof body.data === "object" ? body.data : {}) as Record<string, unknown>;
    const items = Array.isArray(data.items) ? data.items : [];
    const messages: FeishuHistoryMessage[] = [];
    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const messageId = typeof item.message_id === "string" ? item.message_id : "";
      if (!messageId) continue;
      const sender = item.sender && typeof item.sender === "object" ? (item.sender as Record<string, unknown>) : {};
      const bodyObj = item.body && typeof item.body === "object" ? (item.body as Record<string, unknown>) : {};
      const rawCreate = Number(item.create_time);
      messages.push({
        messageId,
        chatId: typeof item.chat_id === "string" ? item.chat_id : options.chatId,
        ...(typeof item.thread_id === "string" && item.thread_id ? { threadId: item.thread_id } : {}),
        ...(typeof item.root_id === "string" && item.root_id ? { rootId: item.root_id } : {}),
        ...(typeof sender.id === "string" && sender.id ? { senderId: sender.id } : {}),
        ...(typeof sender.sender_type === "string" ? { senderType: sender.sender_type } : {}),
        ...(typeof item.msg_type === "string" ? { msgType: item.msg_type } : {}),
        ...(Number.isFinite(rawCreate) && rawCreate > 0 ? { createTimeMs: rawCreate < 1_000_000_000_000 ? rawCreate * 1000 : rawCreate } : {}),
        text: extractMessageText(bodyObj.content),
      });
    }
    return { ok: true, messages };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

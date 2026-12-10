import { basename, dirname } from "node:path";
import { Client } from "@larksuiteoapi/node-sdk";
import {
  isOAuthTokenExpiringSoon,
  loadFeishuConfig,
  refreshFeishuUserAccessToken,
  type FeishuConfig,
} from "../adapters/feishu-config";
import { sanitizeOutboundCardPayload, stripPrivateLinesForOutbound } from "./privacy-strip";

const FEISHU_OPEN_API_BASE = "https://open.feishu.cn/open-apis";
const TENANT_TOKEN_EXPIRY_BUFFER_MS = 5 * 60_000;
const DEFAULT_DETAIL_FETCH_LIMIT = 15;
const DETAIL_FETCH_CONCURRENCY = 5;

export interface FeishuApiResult<T = Record<string, unknown>> {
  readonly ok: boolean;
  readonly data?: T;
  readonly error?: string;
  readonly uncertain?: boolean;
}

export class FeishuUncertainOutcomeError extends Error {
  readonly uncertain = true;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FeishuUncertainOutcomeError";
  }
}

export function isFeishuUncertainError(err: unknown): boolean {
  if (err instanceof FeishuUncertainOutcomeError) return true;
  if (!err || typeof err !== "object") return false;
  const record = err as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    cause?: unknown;
    status?: unknown;
    response?: { status?: unknown };
  };
  const status = typeof record.response?.status === "number"
    ? record.response.status
    : typeof record.status === "number"
      ? record.status
      : undefined;
  if (typeof status === "number" && status >= 500) return true;
  const name = typeof record.name === "string" ? record.name : "";
  if (name === "TimeoutError" || name === "AbortError") return true;
  const code = typeof record.code === "string" ? record.code : "";
  if (["ETIMEDOUT", "ECONNRESET", "EPIPE", "EAI_AGAIN", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(code)) {
    return true;
  }
  const msg = typeof record.message === "string" ? record.message : "";
  if (/timed?\s*out|timeout|aborted|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|network|fetch failed/i.test(msg)) {
    return true;
  }
  if (record.cause && record.cause !== err) {
    return isFeishuUncertainError(record.cause);
  }
  return false;
}

const tenantTokenCache = new Map<string, { token: string; expiresAtMs: number }>();

export function clearFeishuTokenCache(): void {
  tenantTokenCache.clear();
}

function buildTimeoutSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  const controller = new AbortController();
  const onAbort = (src: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(src.reason);
  };
  if (signal.aborted) {
    controller.abort(signal.reason);
  } else {
    signal.addEventListener("abort", () => onAbort(signal), { once: true });
    timeoutSignal.addEventListener("abort", () => onAbort(timeoutSignal), { once: true });
  }
  return controller.signal;
}

function createTimeoutFetch(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const mergedSignal = buildTimeoutSignal(
      timeoutMs,
      init?.signal && signal
        ? (typeof AbortSignal.any === "function" ? AbortSignal.any([signal, init.signal]) : signal)
        : (init?.signal ?? signal),
    );
    return fetchImpl(input, { ...init, signal: mergedSignal });
  }) as typeof fetch;
}

export function resolveFeishuCredentials(stateDir?: string): FeishuConfig | null {
  try {
    const direct = loadFeishuConfig(stateDir ? { stateDir } : undefined);
    if (direct) return direct;
    // ProactiveConfig.stateDir defaults to ~/.overload/proactive while unified feishu.json lives at ~/.overload/feishu.json.
    if (stateDir && basename(stateDir) === "proactive") {
      return loadFeishuConfig({ stateDir: dirname(stateDir) });
    }
    return null;
  } catch {
    return null;
  }
}

export function hasFeishuApiCredentials(stateDir?: string): {
  readonly botReady: boolean;
  readonly userOAuthReady: boolean;
} {
  const cfg = resolveFeishuCredentials(stateDir);
  if (!cfg) return { botReady: false, userOAuthReady: false };
  const botReady = Boolean(cfg.appId && cfg.appSecret);
  const userOAuthReady = Boolean(cfg.oauth?.userAccessToken);
  return { botReady, userOAuthReady };
}

async function fetchTenantAccessToken(
  cfg: FeishuConfig,
  options: {
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    nowMs?: number;
    timeoutMs?: number;
  } = {},
): Promise<string> {
  const nowMs = options.nowMs ?? Date.now();
  const cacheKey = `${cfg.appId}\0${cfg.appSecret}`;
  const cached = tenantTokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs > nowMs + TENANT_TOKEN_EXPIRY_BUFFER_MS) {
    return cached.token;
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = buildTimeoutSignal(options.timeoutMs ?? 15_000, options.signal);
  const res = await fetchImpl(`${FEISHU_OPEN_API_BASE}/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
    signal,
  });
  const json = (await res.json()) as {
    code?: number;
    msg?: string;
    tenant_access_token?: string;
    expire?: number;
  };
  if (!res.ok || json.code !== 0 || !json.tenant_access_token) {
    throw new Error(`Feishu tenant_access_token error: ${json.msg ?? res.statusText}`);
  }
  const expireSec =
    typeof json.expire === "number" && Number.isFinite(json.expire) && json.expire > 0
      ? json.expire
      : 7200;
  tenantTokenCache.set(cacheKey, {
    token: json.tenant_access_token,
    expiresAtMs: nowMs + expireSec * 1000,
  });
  return json.tenant_access_token;
}

async function resolveBearerToken(
  stateDir: string | undefined,
  mode: "user" | "bot" | "user_or_bot",
  options: {
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    nowMs?: number;
  } = {},
): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  const cfg = resolveFeishuCredentials(stateDir);
  if (!cfg) {
    return { ok: false, error: "Feishu Open API credentials not configured (feishu.json / feishu-app.json missing)" };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? Date.now();

  if (mode === "user" || mode === "user_or_bot") {
    if (cfg.oauth?.userAccessToken) {
      const refreshRes = await refreshFeishuUserAccessToken({
        configOptions: stateDir ? { stateDir } : undefined,
        nowMs,
        fetchImpl: createTimeoutFetch(fetchImpl, 15_000, options.signal),
      });
      if (refreshRes.status === "fresh" || refreshRes.status === "refreshed") {
        return { ok: true, token: refreshRes.oauth.userAccessToken };
      }
      // If refresh was skipped/failed (e.g. no refreshToken) but the token is not yet expired, still use it.
      if (!isOAuthTokenExpiringSoon(cfg.oauth, 0, nowMs)) {
        return { ok: true, token: cfg.oauth.userAccessToken };
      }
      if (mode === "user") {
        const detail = refreshRes.status === "failed" ? refreshRes.error : refreshRes.reason;
        return { ok: false, error: `Feishu User OAuth token expired and refresh failed (${detail})` };
      }
    } else if (mode === "user") {
      return { ok: false, error: "Feishu User OAuth token not configured for native Open API access" };
    }
  }
  if (!cfg.appId || !cfg.appSecret) {
    return { ok: false, error: "Feishu bot appId/appSecret not configured" };
  }
  try {
    const token = await fetchTenantAccessToken(cfg, {
      signal: options.signal,
      fetchImpl,
      nowMs,
    });
    return { ok: true, token };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function openApiJson<T = Record<string, unknown>>(
  path: string,
  options: {
    method?: "GET" | "POST";
    token: string;
    body?: Record<string, unknown>;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    mutating?: boolean;
  },
): Promise<FeishuApiResult<T>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = buildTimeoutSignal(options.timeoutMs ?? 20_000, options.signal);
  try {
    const res = await fetchImpl(`${FEISHU_OPEN_API_BASE}${path}`, {
      method: options.method ?? "GET",
      headers: {
        authorization: `Bearer ${options.token}`,
        ...(options.body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal,
    });
    const text = await res.text();
    let parsed: { code?: number; msg?: string; data?: T };
    try {
      parsed = JSON.parse(text) as { code?: number; msg?: string; data?: T };
    } catch {
      return {
        ok: false,
        error: `Feishu Open API non-JSON response (${res.status}): ${text.slice(0, 160)}`,
        ...(options.mutating ? { uncertain: true } : {}),
      };
    }
    if (!res.ok || (typeof parsed.code === "number" && parsed.code !== 0)) {
      if (res.status === 401 || parsed.code === 99991663 || parsed.code === 99991664) {
        for (const [k, entry] of tenantTokenCache.entries()) {
          if (entry.token === options.token) tenantTokenCache.delete(k);
        }
      }
      const serverUncertain = Boolean(options.mutating && res.status >= 500);
      return {
        ok: false,
        error: `Feishu Open API error (${parsed.code ?? res.status}): ${parsed.msg ?? res.statusText}`,
        ...(serverUncertain ? { uncertain: true } : {}),
      };
    }
    return { ok: true, data: (parsed.data ?? (parsed as unknown as T)) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const uncertain = isFeishuUncertainError(err);
    return {
      ok: false,
      error: msg,
      ...(uncertain ? { uncertain: true } : {}),
    };
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function sendFeishuBotMessage(params: {
  stateDir?: string;
  receiveId: string;
  receiveIdType: "chat_id" | "open_id";
  content: string;
  uuid?: string;
  timeoutMs?: number;
}): Promise<FeishuApiResult<{ message_id: string }>> {
  const cfg = resolveFeishuCredentials(params.stateDir);
  if (!cfg?.appId || !cfg.appSecret) {
    return { ok: false, error: "Feishu bot credentials missing; configure feishu.json or feishu-app.json." };
  }
  const outboundContent = stripPrivateLinesForOutbound(params.content);
  if (!outboundContent.trim()) {
    return { ok: false, error: "Feishu message blocked: empty after stripping [private]/[inference] lines." };
  }
  const timeoutMs = params.timeoutMs ?? 20_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const client = new Client({ appId: cfg.appId, appSecret: cfg.appSecret });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new FeishuUncertainOutcomeError(`Feishu bot message dispatch timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    const res = await Promise.race([
      client.im.v1.message.create({
        params: { receive_id_type: params.receiveIdType },
        data: {
          receive_id: params.receiveId,
          msg_type: "text",
          content: JSON.stringify({ text: outboundContent }),
          ...(params.uuid ? { uuid: params.uuid } : {}),
        },
      }),
      timeoutPromise,
    ]);
    const sdkRes = res as { code?: number; msg?: string; data?: { message_id?: string }; message_id?: string };
    if (typeof sdkRes?.code === "number" && sdkRes.code !== 0) {
      return {
        ok: false,
        error: `Feishu SDK error (${sdkRes.code}): ${sdkRes.msg ?? "unknown error"}`,
      };
    }
    const messageId = sdkRes?.data?.message_id ?? sdkRes?.message_id;
    if (!messageId) {
      return { ok: false, error: "Feishu SDK accepted request but returned no message_id.", uncertain: true };
    }
    return { ok: true, data: { message_id: messageId } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: msg,
      ...(isFeishuUncertainError(err) ? { uncertain: true } : {}),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function sendFeishuBotCard(params: {
  stateDir?: string;
  receiveId: string;
  receiveIdType: "chat_id" | "open_id";
  card: Record<string, unknown>;
  uuid?: string;
  timeoutMs?: number;
}): Promise<FeishuApiResult<{ message_id: string }>> {
  const cfg = resolveFeishuCredentials(params.stateDir);
  if (!cfg?.appId || !cfg.appSecret) {
    return { ok: false, error: "Feishu bot credentials missing; configure feishu.json or feishu-app.json." };
  }
  const sanitizedCard = sanitizeOutboundCardPayload(params.card);
  if (!sanitizedCard.ok) {
    return { ok: false, error: sanitizedCard.error };
  }
  const timeoutMs = params.timeoutMs ?? 20_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const client = new Client({ appId: cfg.appId, appSecret: cfg.appSecret });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new FeishuUncertainOutcomeError(`Feishu bot card dispatch timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    const res = await Promise.race([
      client.im.v1.message.create({
        params: { receive_id_type: params.receiveIdType },
        data: {
          receive_id: params.receiveId,
          msg_type: "interactive",
          content: JSON.stringify(sanitizedCard.card),
          ...(params.uuid ? { uuid: params.uuid } : {}),
        },
      }),
      timeoutPromise,
    ]);
    const sdkRes = res as { code?: number; msg?: string; data?: { message_id?: string }; message_id?: string };
    if (typeof sdkRes?.code === "number" && sdkRes.code !== 0) {
      return {
        ok: false,
        error: `Feishu SDK error (${sdkRes.code}): ${sdkRes.msg ?? "unknown error"}`,
      };
    }
    const messageId = sdkRes?.data?.message_id ?? sdkRes?.message_id;
    if (!messageId) {
      return { ok: false, error: "Feishu SDK accepted card request but returned no message_id.", uncertain: true };
    }
    return { ok: true, data: { message_id: messageId } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: msg,
      ...(isFeishuUncertainError(err) ? { uncertain: true } : {}),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function createFeishuTask(params: {
  stateDir?: string;
  summary: string;
  description: string;
  identity: "bot" | "user";
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<FeishuApiResult<{ task?: { guid?: string }; guid?: string }>> {
  const outboundSummary = stripPrivateLinesForOutbound(params.summary);
  const outboundDescription = stripPrivateLinesForOutbound(params.description);
  if (!outboundSummary.trim()) {
    return { ok: false, error: "Feishu task blocked: summary empty after stripping [private]/[inference] lines." };
  }
  const auth = await resolveBearerToken(params.stateDir, params.identity, {
    signal: params.signal,
    fetchImpl: params.fetchImpl,
    nowMs: params.nowMs,
  });
  if (!auth.ok) return { ok: false, error: auth.error };
  return openApiJson<{ task?: { guid?: string }; guid?: string }>("/task/v2/tasks", {
    method: "POST",
    token: auth.token,
    body: { summary: outboundSummary, description: outboundDescription },
    timeoutMs: params.timeoutMs ?? 20_000,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
    mutating: true,
  });
}

export async function fetchFeishuDocumentContent(params: {
  stateDir?: string;
  kind: "docx" | "wiki";
  token: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const auth = await resolveBearerToken(params.stateDir, "user_or_bot", {
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });
  if (!auth.ok) throw new Error(auth.error);

  let docToken = params.token;
  if (params.kind === "wiki") {
    const nodeRes = await openApiJson<{ node?: { obj_token?: string; obj_type?: string } }>(
      `/wiki/v2/spaces/get_node?token=${encodeURIComponent(params.token)}`,
      { token: auth.token, signal: params.signal, fetchImpl: params.fetchImpl },
    );
    if (!nodeRes.ok || !nodeRes.data?.node?.obj_token) {
      throw new Error(nodeRes.error ?? "Failed to resolve Feishu wiki node");
    }
    docToken = nodeRes.data.node.obj_token;
  }

  const rawRes = await openApiJson<{ content?: string }>(
    `/docx/v1/documents/${encodeURIComponent(docToken)}/raw_content`,
    { token: auth.token, signal: params.signal, fetchImpl: params.fetchImpl },
  );
  if (!rawRes.ok) throw new Error(rawRes.error ?? "Failed to fetch Feishu docx content");
  return JSON.stringify({ data: { content: rawRes.data?.content ?? "", document_id: docToken } });
}

export async function fetchFeishuTaskDetail(params: {
  stateDir?: string;
  taskGuid: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const auth = await resolveBearerToken(params.stateDir, "user_or_bot", {
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });
  if (!auth.ok) throw new Error(auth.error);
  const res = await openApiJson<Record<string, unknown>>(
    `/task/v2/tasks/${encodeURIComponent(params.taskGuid)}`,
    { token: auth.token, signal: params.signal, fetchImpl: params.fetchImpl },
  );
  if (!res.ok) throw new Error(res.error ?? "Failed to fetch Feishu task");
  return JSON.stringify({ data: res.data ?? {} });
}

export async function fetchFeishuCalendarAgenda(params: {
  stateDir?: string;
  startSec: number;
  endSec: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<FeishuApiResult<{ items?: Array<Record<string, unknown>> }>> {
  const auth = await resolveBearerToken(params.stateDir, "user", {
    signal: params.signal,
    fetchImpl: params.fetchImpl,
    nowMs: params.nowMs,
  });
  if (!auth.ok) return { ok: false, error: auth.error };

  const primaryRes = await openApiJson<{
    calendars?: Array<{ calendar?: { calendar_id?: string }; calendar_id?: string }>;
    calendar?: { calendar_id?: string };
    calendar_id?: string;
  }>("/calendar/v4/calendars/primary", {
    method: "POST",
    token: auth.token,
    body: {},
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });
  if (!primaryRes.ok) {
    return {
      ok: false,
      error: primaryRes.error ?? "Failed to resolve primary Feishu calendar",
      ...(primaryRes.uncertain ? { uncertain: true } : {}),
    };
  }
  const calendarId =
    primaryRes.data?.calendars?.[0]?.calendar?.calendar_id ??
    primaryRes.data?.calendars?.[0]?.calendar_id ??
    primaryRes.data?.calendar?.calendar_id ??
    primaryRes.data?.calendar_id;
  if (typeof calendarId !== "string" || !calendarId.trim()) {
    return { ok: false, error: "Feishu primary calendar response missing calendar_id" };
  }

  return openApiJson(
    `/calendar/v4/calendars/${encodeURIComponent(calendarId.trim())}/events?start_time=${params.startSec}&end_time=${params.endSec}&page_size=50`,
    {
      token: auth.token,
      signal: params.signal,
      fetchImpl: params.fetchImpl,
    },
  );
}

export async function fetchFeishuRecentMessages(params: {
  stateDir?: string;
  startSec: number;
  endSec: number;
  maxDetails?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<FeishuApiResult<{ messages?: Array<Record<string, unknown>> }>> {
  const auth = await resolveBearerToken(params.stateDir, "user", {
    signal: params.signal,
    fetchImpl: params.fetchImpl,
    nowMs: params.nowMs,
  });
  if (!auth.ok) return { ok: false, error: auth.error };

  const searchRes = await openApiJson<{
    items?: unknown[];
    messages?: unknown[];
  }>("/search/v2/message?page_size=30", {
    method: "POST",
    token: auth.token,
    body: {
      query: "",
      start_time: String(params.startSec),
      end_time: String(params.endSec),
    },
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });
  if (!searchRes.ok) {
    return {
      ok: false,
      error: searchRes.error,
      ...(searchRes.uncertain ? { uncertain: true } : {}),
    };
  }

  const rawEntries = Array.isArray(searchRes.data?.items)
    ? searchRes.data.items
    : Array.isArray(searchRes.data?.messages)
      ? searchRes.data.messages
      : [];

  const maxDetails = Math.max(1, Math.min(30, params.maxDetails ?? DEFAULT_DETAIL_FETCH_LIMIT));
  const boundedEntries = rawEntries.slice(0, maxDetails);

  const messages = await mapWithConcurrency(
    boundedEntries,
    DETAIL_FETCH_CONCURRENCY,
    async (entry): Promise<Record<string, unknown>> => {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        return entry as Record<string, unknown>;
      }
      const messageId = typeof entry === "string" ? entry.trim() : "";
      if (!messageId) return {};
      const detailRes = await openApiJson<{ items?: Array<Record<string, unknown>> } & Record<string, unknown>>(
        `/im/v1/messages/${encodeURIComponent(messageId)}`,
        {
          token: auth.token,
          timeoutMs: 12_000,
          signal: params.signal,
          fetchImpl: params.fetchImpl,
        },
      );
      if (detailRes.ok && detailRes.data) {
        const firstItem = Array.isArray(detailRes.data.items) ? detailRes.data.items[0] : undefined;
        if (firstItem && typeof firstItem === "object") {
          return { message_id: messageId, ...firstItem };
        }
        if (typeof detailRes.data === "object" && !Array.isArray(detailRes.data)) {
          return { message_id: messageId, ...detailRes.data };
        }
      }
      return { message_id: messageId };
    },
  );

  return {
    ok: true,
    data: {
      messages: messages.filter(m => Object.keys(m).length > 0),
    },
  };
}

function formatMailFrom(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (raw && typeof raw === "object") {
    const rec = raw as { name?: unknown; mail_address?: unknown };
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const addr = typeof rec.mail_address === "string" ? rec.mail_address.trim() : "";
    if (name && addr) return `${name} <${addr}>`;
    return name || addr || undefined;
  }
  return undefined;
}

function formatEpochToIso(raw: unknown): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return new Date(raw < 1_000_000_000_000 ? raw * 1000 : raw).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return new Date(num < 1_000_000_000_000 ? num * 1000 : num).toISOString();
      }
    }
    return trimmed;
  }
  return undefined;
}

export async function fetchFeishuMailMessages(params: {
  stateDir?: string;
  pageSize?: number;
  maxDetails?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<FeishuApiResult<{ items?: Array<Record<string, unknown>> }>> {
  const auth = await resolveBearerToken(params.stateDir, "user", {
    signal: params.signal,
    fetchImpl: params.fetchImpl,
    nowMs: params.nowMs,
  });
  if (!auth.ok) return { ok: false, error: auth.error };

  const listRes = await openApiJson<{
    items?: unknown[];
    messages?: unknown[];
  }>(`/mail/v1/user_mailboxes/me/messages?page_size=${params.pageSize ?? 20}`, {
    token: auth.token,
    timeoutMs: 30_000,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });
  if (!listRes.ok) {
    return {
      ok: false,
      error: listRes.error,
      ...(listRes.uncertain ? { uncertain: true } : {}),
    };
  }

  const rawEntries = Array.isArray(listRes.data?.items)
    ? listRes.data.items
    : Array.isArray(listRes.data?.messages)
      ? listRes.data.messages
      : [];

  const maxDetails = Math.max(1, Math.min(20, params.maxDetails ?? DEFAULT_DETAIL_FETCH_LIMIT));
  const boundedEntries = rawEntries.slice(0, maxDetails);

  const items = await mapWithConcurrency(
    boundedEntries,
    DETAIL_FETCH_CONCURRENCY,
    async (entry): Promise<Record<string, unknown>> => {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        return entry as Record<string, unknown>;
      }
      const messageId = typeof entry === "string" ? entry.trim() : "";
      if (!messageId) return {};
      const detailRes = await openApiJson<{ message?: Record<string, unknown> } & Record<string, unknown>>(
        `/mail/v1/user_mailboxes/me/messages/${encodeURIComponent(messageId)}`,
        {
          token: auth.token,
          timeoutMs: 12_000,
          signal: params.signal,
          fetchImpl: params.fetchImpl,
        },
      );
      if (detailRes.ok && detailRes.data) {
        const msgObj =
          detailRes.data.message && typeof detailRes.data.message === "object"
            ? detailRes.data.message
            : detailRes.data;
        const from = formatMailFrom(msgObj.from ?? msgObj.head_from ?? msgObj.sender);
        const date = formatEpochToIso(msgObj.date ?? msgObj.internal_date);
        const rawBodyPlain =
          typeof msgObj.body_plain_text === "string" && msgObj.body_plain_text.trim()
            ? msgObj.body_plain_text.trim()
            : "";
        const decodedBodyPlain = rawBodyPlain
          ? (/^[A-Za-z0-9_-]{12,}={0,2}$/.test(rawBodyPlain)
            ? (() => {
                try {
                  const decoded = Buffer.from(rawBodyPlain, "base64url").toString("utf8").trim();
                  return decoded && !decoded.includes("\uFFFD") ? decoded : rawBodyPlain;
                } catch {
                  return rawBodyPlain;
                }
              })()
            : rawBodyPlain)
          : "";
        const snippet =
          typeof msgObj.snippet === "string" && msgObj.snippet.trim()
            ? msgObj.snippet.trim()
            : typeof msgObj.summary === "string" && msgObj.summary.trim()
              ? msgObj.summary.trim()
              : decodedBodyPlain
                ? decodedBodyPlain.slice(0, 200)
                : undefined;
        return {
          ...msgObj,
          message_id: typeof msgObj.message_id === "string" && msgObj.message_id ? msgObj.message_id : messageId,
          ...(from ? { from } : {}),
          ...(date ? { date } : {}),
          ...(snippet ? { snippet } : {}),
        };
      }
      return { message_id: messageId };
    },
  );

  return {
    ok: true,
    data: {
      items: items.filter(m => Object.keys(m).length > 0),
    },
  };
}

export async function fetchFeishuOpenTasks(params: {
  stateDir?: string;
  pageSize?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<FeishuApiResult<{ items?: Array<Record<string, unknown>> }>> {
  const auth = await resolveBearerToken(params.stateDir, "user", {
    signal: params.signal,
    fetchImpl: params.fetchImpl,
    nowMs: params.nowMs,
  });
  if (!auth.ok) return { ok: false, error: auth.error };
  return openApiJson(`/task/v2/tasks?completed=false&page_size=${params.pageSize ?? 20}`, {
    token: auth.token,
    timeoutMs: 25_000,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });
}

export async function fetchFeishuDriveFiles(params: {
  stateDir?: string;
  pageSize?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<FeishuApiResult<{ files?: Array<Record<string, unknown>> }>> {
  const auth = await resolveBearerToken(params.stateDir, "user", {
    signal: params.signal,
    fetchImpl: params.fetchImpl,
    nowMs: params.nowMs,
  });
  if (!auth.ok) return { ok: false, error: auth.error };
  return openApiJson(`/drive/v1/files?page_size=${params.pageSize ?? 20}`, {
    token: auth.token,
    timeoutMs: 25_000,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });
}

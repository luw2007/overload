import { Client } from "@larksuiteoapi/node-sdk";
import { loadFeishuConfig, type FeishuConfig } from "../adapters/feishu-config";

const FEISHU_OPEN_API_BASE = "https://open.feishu.cn/open-apis";

export interface FeishuApiResult<T = Record<string, unknown>> {
  readonly ok: boolean;
  readonly data?: T;
  readonly error?: string;
}

export function resolveFeishuCredentials(stateDir?: string): FeishuConfig | null {
  try {
    return loadFeishuConfig(stateDir ? { stateDir } : undefined);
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

async function fetchTenantAccessToken(cfg: FeishuConfig, signal?: AbortSignal): Promise<string> {
  const res = await fetch(`${FEISHU_OPEN_API_BASE}/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
    signal: signal ?? AbortSignal.timeout(15_000),
  });
  const json = (await res.json()) as { code?: number; msg?: string; tenant_access_token?: string };
  if (!res.ok || json.code !== 0 || !json.tenant_access_token) {
    throw new Error(`Feishu tenant_access_token error: ${json.msg ?? res.statusText}`);
  }
  return json.tenant_access_token;
}

async function resolveBearerToken(
  stateDir: string | undefined,
  mode: "user" | "bot" | "user_or_bot",
  signal?: AbortSignal,
): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  const cfg = resolveFeishuCredentials(stateDir);
  if (!cfg) {
    return { ok: false, error: "Feishu Open API credentials not configured (feishu.json / feishu-app.json missing)" };
  }
  if (mode === "user" || mode === "user_or_bot") {
    if (cfg.oauth?.userAccessToken) {
      return { ok: true, token: cfg.oauth.userAccessToken };
    }
    if (mode === "user") {
      return { ok: false, error: "Feishu User OAuth token not configured for native Open API access" };
    }
  }
  if (!cfg.appId || !cfg.appSecret) {
    return { ok: false, error: "Feishu bot appId/appSecret not configured" };
  }
  try {
    const token = await fetchTenantAccessToken(cfg, signal);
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
  },
): Promise<FeishuApiResult<T>> {
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 20_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  try {
    const res = await fetch(`${FEISHU_OPEN_API_BASE}${path}`, {
      method: options.method ?? "GET",
      headers: {
        authorization: `Bearer ${options.token}`,
        ...(options.body ? { "content-type": "application/json; charset=utf-8" } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      signal,
    });
    const text = await res.text();
    let parsed: { code?: number; msg?: string; data?: T };
    try {
      parsed = JSON.parse(text) as { code?: number; msg?: string; data?: T };
    } catch {
      return { ok: false, error: `Feishu Open API non-JSON response (${res.status}): ${text.slice(0, 160)}` };
    }
    if (!res.ok || (typeof parsed.code === "number" && parsed.code !== 0)) {
      return { ok: false, error: `Feishu Open API error (${parsed.code ?? res.status}): ${parsed.msg ?? res.statusText}` };
    }
    return { ok: true, data: (parsed.data ?? (parsed as unknown as T)) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function sendFeishuBotMessage(params: {
  stateDir?: string;
  receiveId: string;
  receiveIdType: "chat_id" | "open_id";
  content: string;
  uuid?: string;
}): Promise<FeishuApiResult<{ message_id: string }>> {
  const cfg = resolveFeishuCredentials(params.stateDir);
  if (!cfg?.appId || !cfg.appSecret) {
    return { ok: false, error: "Feishu bot credentials missing; configure feishu.json or feishu-app.json." };
  }
  try {
    const client = new Client({ appId: cfg.appId, appSecret: cfg.appSecret });
    const res = await client.im.v1.message.create({
      params: { receive_id_type: params.receiveIdType },
      data: {
        receive_id: params.receiveId,
        msg_type: "text",
        content: JSON.stringify({ text: params.content }),
        ...(params.uuid ? { uuid: params.uuid } : {}),
      },
    });
    const messageId = (res as { data?: { message_id?: string }; message_id?: string })?.data?.message_id
      ?? (res as { message_id?: string })?.message_id;
    if (!messageId) {
      return { ok: false, error: "Feishu SDK accepted request but returned no message_id." };
    }
    return { ok: true, data: { message_id: messageId } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function createFeishuTask(params: {
  stateDir?: string;
  summary: string;
  description: string;
  identity: "bot" | "user";
}): Promise<FeishuApiResult<{ task?: { guid?: string }; guid?: string }>> {
  const auth = await resolveBearerToken(params.stateDir, params.identity);
  if (!auth.ok) return { ok: false, error: auth.error };
  return openApiJson<{ task?: { guid?: string }; guid?: string }>("/task/v2/tasks", {
    method: "POST",
    token: auth.token,
    body: { summary: params.summary, description: params.description },
  });
}

export async function fetchFeishuDocumentContent(params: {
  stateDir?: string;
  kind: "docx" | "wiki";
  token: string;
  signal?: AbortSignal;
}): Promise<string> {
  const auth = await resolveBearerToken(params.stateDir, "user_or_bot", params.signal);
  if (!auth.ok) throw new Error(auth.error);

  let docToken = params.token;
  if (params.kind === "wiki") {
    const nodeRes = await openApiJson<{ node?: { obj_token?: string; obj_type?: string } }>(
      `/wiki/v2/spaces/get_node?token=${encodeURIComponent(params.token)}`,
      { token: auth.token, signal: params.signal },
    );
    if (!nodeRes.ok || !nodeRes.data?.node?.obj_token) {
      throw new Error(nodeRes.error ?? "Failed to resolve Feishu wiki node");
    }
    docToken = nodeRes.data.node.obj_token;
  }

  const rawRes = await openApiJson<{ content?: string }>(
    `/docx/v1/documents/${encodeURIComponent(docToken)}/raw_content`,
    { token: auth.token, signal: params.signal },
  );
  if (!rawRes.ok) throw new Error(rawRes.error ?? "Failed to fetch Feishu docx content");
  return JSON.stringify({ data: { content: rawRes.data?.content ?? "", document_id: docToken } });
}

export async function fetchFeishuTaskDetail(params: {
  stateDir?: string;
  taskGuid: string;
  signal?: AbortSignal;
}): Promise<string> {
  const auth = await resolveBearerToken(params.stateDir, "user_or_bot", params.signal);
  if (!auth.ok) throw new Error(auth.error);
  const res = await openApiJson<Record<string, unknown>>(
    `/task/v2/tasks/${encodeURIComponent(params.taskGuid)}`,
    { token: auth.token, signal: params.signal },
  );
  if (!res.ok) throw new Error(res.error ?? "Failed to fetch Feishu task");
  return JSON.stringify({ data: res.data ?? {} });
}

export async function fetchFeishuCalendarAgenda(params: {
  stateDir?: string;
  startSec: number;
  endSec: number;
}): Promise<FeishuApiResult<{ items?: Array<Record<string, unknown>> }>> {
  const auth = await resolveBearerToken(params.stateDir, "user");
  if (!auth.ok) return { ok: false, error: auth.error };
  return openApiJson(`/calendar/v4/calendars/primary/events?start_time=${params.startSec}&end_time=${params.endSec}&page_size=50`, {
    token: auth.token,
  });
}

export async function fetchFeishuRecentMessages(params: {
  stateDir?: string;
  startSec: number;
  endSec: number;
}): Promise<FeishuApiResult<{ messages?: Array<Record<string, unknown>> }>> {
  const auth = await resolveBearerToken(params.stateDir, "user");
  if (!auth.ok) return { ok: false, error: auth.error };
  return openApiJson(`/search/v2/message?page_size=30`, {
    method: "POST",
    token: auth.token,
    body: {
      query: "",
      start_time: String(params.startSec),
      end_time: String(params.endSec),
    },
  });
}

export async function fetchFeishuMailMessages(params: {
  stateDir?: string;
  pageSize?: number;
}): Promise<FeishuApiResult<{ items?: Array<Record<string, unknown>> }>> {
  const auth = await resolveBearerToken(params.stateDir, "user");
  if (!auth.ok) return { ok: false, error: auth.error };
  return openApiJson(`/mail/v1/user_mailboxes/me/messages?page_size=${params.pageSize ?? 20}`, {
    token: auth.token,
    timeoutMs: 30_000,
  });
}

export async function fetchFeishuOpenTasks(params: {
  stateDir?: string;
  pageSize?: number;
}): Promise<FeishuApiResult<{ items?: Array<Record<string, unknown>> }>> {
  const auth = await resolveBearerToken(params.stateDir, "user");
  if (!auth.ok) return { ok: false, error: auth.error };
  return openApiJson(`/task/v2/tasks?completed=false&page_size=${params.pageSize ?? 20}`, {
    token: auth.token,
    timeoutMs: 25_000,
  });
}

export async function fetchFeishuDriveFiles(params: {
  stateDir?: string;
  pageSize?: number;
}): Promise<FeishuApiResult<{ files?: Array<Record<string, unknown>> }>> {
  const auth = await resolveBearerToken(params.stateDir, "user");
  if (!auth.ok) return { ok: false, error: auth.error };
  return openApiJson(`/drive/v1/files?page_size=${params.pageSize ?? 20}`, {
    token: auth.token,
    timeoutMs: 25_000,
  });
}

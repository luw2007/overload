import {
  Client,
  EventDispatcher,
  LoggerLevel,
  WSClient,
  normalize,
  normalizeCardAction,
  type BotIdentity,
  type CardActionEvent,
  type NormalizedMessage,
  type RawCardActionEvent,
  type RawMessageEvent,
} from "@larksuiteoapi/node-sdk";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { FeishuConfigOptions } from "./feishu-config";
import type { FeishuOAuthRefreshFn } from "./feishu-oauth";
import type { FeishuBoundThreadHit } from "./feishu-router";
import type { RecallMessageTransport } from "./message-recaller";
import { assertOkResponse, type FeishuCardCallbackResponse, type FeishuRawCardKitApi } from "./feishu-cardkit";
import type { OutboundLedgerEntry, OutboundLedgerRow } from "./store";
import type { ChannelAddress, ChannelMessage, DeliveryReceipt } from "./types";

export type FeishuSdkOptions = {
  httpInstance?: unknown;
  loggerLevel?: LoggerLevel;
  logger?: unknown;
  cache?: unknown;
  domain?: unknown;
};

export type FeishuChannelConfig = {
  appId: string;
  appSecret: string;
  instanceId: string;
  createTransport?: FeishuTransportFactory;
  sdkOptions?: FeishuSdkOptions;
  proactiveStateDir?: string;
  controlPath?: string;
  profilePath?: string;
  maxMessageAgeMs?: number;
  lookupOutbound?: (messageId: string) => OutboundLedgerRow | null;
  lookupBoundThread?: (threadId: string) => FeishuBoundThreadHit | null;
  recordOutbound?: (entry: OutboundLedgerEntry) => void;
  executeUndo?: (token: string) => { ok: boolean; summary: string };
  botOpenId?: string;
  ambientWake?: boolean;
  followOpenIds?: string[];
  workspaceDir?: string;
  inboundMediaDir?: string;
  vipDebounceMs?: number;
  vipCooldownMs?: number;
  db?: Database;
  webBaseUrl?: string;
  recallTransport?: RecallMessageTransport;
  executeTriageNow?: (ctx: { chatId: string; actorId: string }) => Promise<{
    summary: string;
    scannedObservations?: number;
    vipCount?: number;
    pendingApprovals?: number;
  }>;
  enableOAuthAutoRefresh?: boolean;
  oauthRefreshIntervalMs?: number;
  oauthConfigOptions?: FeishuConfigOptions | string;
  oauthRefreshFn?: FeishuOAuthRefreshFn;
  oauthFetchImpl?: typeof fetch;
};

export type FeishuSdkMessage = Pick<
  NormalizedMessage,
  | "messageId"
  | "chatId"
  | "chatType"
  | "senderId"
  | "content"
  | "threadId"
  | "rootId"
  | "createTime"
  | "mentionedBot"
  | "raw"
>;

export type FeishuSdkAction = Pick<
  CardActionEvent,
  "messageId" | "chatId" | "operator" | "action" | "raw"
>;

export type FeishuRawMessageApi = {
  get(payload: { path: { message_id: string } }): Promise<unknown>;
  create(payload: {
    params: { receive_id_type: "chat_id" | "open_id" };
    data: { receive_id: string; msg_type: string; content: string; uuid?: string };
  }): Promise<unknown>;
  reply(payload: {
    path: { message_id: string };
    data: { msg_type: string; content: string; reply_in_thread: boolean; uuid?: string };
  }): Promise<unknown>;
  patch(payload: {
    path: { message_id: string };
    data: { content: string };
  }): Promise<unknown>;
  update?(payload: {
    path: { message_id: string };
    data: { msg_type: string; content: string };
  }): Promise<unknown>;
  list?(payload: {
    params: { container_id_type: "chat"; container_id: string; page_size?: number; sort_type?: string };
  }): Promise<unknown>;
};

export type FeishuRawReactionApi = {
  create(payload: {
    path: { message_id: string };
    data: { reaction_type: { emoji_type: string } };
  }): Promise<unknown>;
  delete(payload: {
    path: { message_id: string; reaction_id: string };
  }): Promise<unknown>;
};

export type FeishuRawClient = {
  im: {
    v1: {
      message: FeishuRawMessageApi;
      messageReaction: FeishuRawReactionApi;
      messageResource?: {
        get(payload: {
          path: { message_id: string; file_key: string };
          params: { type: "image" | "file" };
        }): Promise<unknown>;
      };
      chat?: { get(payload: { path: { chat_id: string } }): Promise<unknown> };
    };
  };
  cardkit: {
    v1: FeishuRawCardKitApi;
  };
  request(payload: { url: string; method: string; responseType?: string }): Promise<unknown>;
};

export type FeishuTransportHandlers = {
  onMessage: (message: FeishuSdkMessage) => void | Promise<void>;
  onCardAction: (action: FeishuSdkAction) => Promise<FeishuCardCallbackResponse | void>;
};

export type FeishuTransport = {
  client: FeishuRawClient;
  start(handlers: FeishuTransportHandlers): Promise<void>;
  stop(): Promise<void>;
};

export type FeishuTransportFactory = (config: FeishuChannelConfig) => FeishuTransport;

const DEDUPE_TTL_MS = 5 * 60_000;
const DEDUPE_MAX_ENTRIES = 2048;
const WS_HANDSHAKE_TIMEOUT_MS = 15_000;

export async function probeFeishuCardKitPermission(
  client: FeishuRawClient,
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const res = await client.cardkit.v1.card.settings({
      path: { card_id: "ov_scope_probe" },
      data: {
        settings: JSON.stringify({ config: { streaming_mode: false } }),
        sequence: 1,
      },
    });
    assertOkResponse(res);
    return { ok: true };
  } catch (error) {
    if (isCardKitPermissionError(error)) {
      return { ok: false, reason: classifyFeishuError(error).code };
    }
    return { ok: true };
  }
}

export function registerFeishuDispatcherHandlers(
  dispatcher: EventDispatcher,
  botIdentity: BotIdentity,
  handlers: FeishuTransportHandlers,
  opts?: { maxMessageAgeMs?: number; now?: () => number },
): void {
  const seenEvents = new Map<string, number>();
  const rememberEvent = (eventId: string): boolean => {
    const now = Date.now();
    for (const [k, exp] of seenEvents) {
      if (exp <= now || seenEvents.size >= DEDUPE_MAX_ENTRIES) seenEvents.delete(k);
      else break;
    }
    if (seenEvents.has(eventId)) return false;
    seenEvents.set(eventId, now + DEDUPE_TTL_MS);
    return true;
  };
  const chatQueues = new Map<string, Promise<void>>();
  const enqueueByChat = (chatId: string, work: () => Promise<void>): Promise<void> => {
    const prev = chatQueues.get(chatId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(work);
    chatQueues.set(chatId, next);
    return next.finally(() => {
      if (chatQueues.get(chatId) === next) chatQueues.delete(chatId);
    });
  };

  dispatcher.register({
    "im.message.receive_v1": async (raw: unknown) => {
      const eventId = rawField(raw, "event_id");
      if (eventId && !rememberEvent(eventId)) return;
      const msg = await normalize(raw as RawMessageEvent, {
        botIdentity,
        includeRaw: true,
      });
      if (
        opts?.maxMessageAgeMs !== undefined &&
        Number.isFinite(msg.createTime) &&
        msg.createTime > 0 &&
        (opts.now?.() ?? Date.now()) - receivedAt(msg.createTime) > opts.maxMessageAgeMs
      ) {
        return;
      }
      await enqueueByChat(msg.chatId, () => Promise.resolve(handlers.onMessage(msg)));
    },
    "card.action.trigger": async (raw: unknown) => {
      const eventId = rawField(raw, "event_id");
      const evt = normalizeCardAction(raw as RawCardActionEvent, { includeRaw: true });
      if (!evt) return;
      if (eventId) {
        if (!rememberEvent(`action:${eventId}`)) return;
      } else {
        const rawAct = field(field(raw, "event") ?? raw, "action");
        const fv = field(rawAct, "form_value");
        const digest = createHash("sha256")
          .update(`${evt.messageId}|${evt.operator.openId}|${JSON.stringify(evt.action.value)}|${JSON.stringify(fv ?? null)}`)
          .digest("hex");
        if (!rememberEvent(`action_hash:${digest}`)) return;
      }
      return await handlers.onCardAction(evt);
    },
  });
}

export function createNativeFeishuTransport(config: FeishuChannelConfig): FeishuTransport {
  const sdk = config.sdkOptions ?? {};
  const client = new Client({
    appId: config.appId,
    appSecret: config.appSecret,
    ...(sdk.httpInstance ? { httpInstance: sdk.httpInstance } : {}),
    ...(sdk.loggerLevel !== undefined ? { loggerLevel: sdk.loggerLevel } : {}),
    ...(sdk.logger ? { logger: sdk.logger } : {}),
    ...(sdk.cache ? { cache: sdk.cache } : {}),
    ...(sdk.domain !== undefined ? { domain: sdk.domain } : {}),
  } as ConstructorParameters<typeof Client>[0]);
  const rawClient = client as unknown as FeishuRawClient;
  let wsClient: WSClient | undefined;

  return {
    client: rawClient,
    async start(handlers: FeishuTransportHandlers): Promise<void> {
      const info = await rawClient.request({ url: "/open-apis/bot/v3/info", method: "GET" });
      assertOkResponse(info);
      const bot = field(info, "bot");
      const openId = requiredString(field(bot, "open_id"), "bot_open_id");
      const botIdentity: BotIdentity = {
        openId,
        name: typeof field(bot, "app_name") === "string" ? String(field(bot, "app_name")) : "bot",
      };

      try {
        const probe = await probeFeishuCardKitPermission(rawClient);
        if (!probe.ok) {
          console.warn(
            `[feishu] cardkit:card:write permission missing (${probe.reason ?? "permission_denied"}); plain replies will downgrade to im.v1`,
          );
        }
      } catch {}

      const dispatcher = new EventDispatcher({
        ...(sdk.loggerLevel !== undefined ? { loggerLevel: sdk.loggerLevel } : {}),
        ...(sdk.logger ? { logger: sdk.logger } : {}),
      } as ConstructorParameters<typeof EventDispatcher>[0]);

      registerFeishuDispatcherHandlers(dispatcher, botIdentity, handlers, {
        maxMessageAgeMs: config.maxMessageAgeMs,
      });

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          wsClient?.close({ force: true });
          wsClient = undefined;
          reject(
            Object.assign(
              new Error(`WebSocket handshake did not complete within ${WS_HANDSHAKE_TIMEOUT_MS}ms`),
              { code: "not_connected" },
            ),
          );
        }, WS_HANDSHAKE_TIMEOUT_MS);

        wsClient = new WSClient({
          appId: config.appId,
          appSecret: config.appSecret,
          autoReconnect: true,
          ...(sdk.httpInstance ? { httpInstance: sdk.httpInstance } : {}),
          ...(sdk.loggerLevel !== undefined ? { loggerLevel: sdk.loggerLevel } : {}),
          ...(sdk.logger ? { logger: sdk.logger } : {}),
          ...(sdk.domain !== undefined ? { domain: sdk.domain } : {}),
          onReady: () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          },
          onReconnecting: () => {
            console.warn("[feishu] WebSocket reconnecting...");
          },
          onReconnected: () => {
            console.info("[feishu] WebSocket reconnected");
          },
          onError: (err: unknown) => {
            if (settled) {
              console.warn("[feishu] WebSocket error:", err);
              return;
            }
            settled = true;
            clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        } as ConstructorParameters<typeof WSClient>[0]);

        wsClient.start({ eventDispatcher: dispatcher }).catch((err: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        });
      });
    },
    async stop(): Promise<void> {
      wsClient?.close({ force: true });
      wsClient = undefined;
    },
  };
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid_feishu_object");
  return value as Record<string, unknown>;
}
export function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value)
    throw new Error("invalid_feishu_" + name);
  return value;
}
export function rawField(raw: unknown, name: string): string | undefined {
  const value = record(raw);
  const f = value[name];
  if (typeof f === "string") return f;
  const h = value.header;
  const nested =
    h && typeof h === "object" && !Array.isArray(h)
      ? (h as Record<string, unknown>)[name]
      : undefined;
  return typeof nested === "string" ? nested : undefined;
}
export function rawIdentity(
  raw: unknown,
  fallbackEventId: string,
): { eventId: string; tenantId: string } {
  return {
    eventId: requiredString(
      rawField(raw, "event_id") ?? fallbackEventId,
      "event_id",
    ),
    tenantId: requiredString(rawField(raw, "tenant_key"), "tenant_key"),
  };
}
export function receivedAt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return Date.now();
  return value < 1_000_000_000_000 ? value * 1000 : value;
}
export const GATE_LABELS: Record<string, string> = {
  approve: "Approve once",
  deny: "Deny",
  always: "Always（本会话内此规则与资源）",
  full_access: "Full access…（需二次确认）",
  confirm_full_access: "确认开启 Full access",
  cancel_full_access: "取消",
  revoke: "撤销授权",
};
export function decisionLines(
  decision: NonNullable<ChannelMessage["decision"]>,
  labels: string[],
  omitDetail = false,
): string[] {
  const lines = [decision.state, ...(!omitDetail && decision.detail ? [decision.detail] : [])];
  const deadline =
    decision.expiresAt === undefined
      ? undefined
      : new Date(decision.expiresAt + 8 * 3_600_000)
          .toISOString()
          .slice(0, 19)
          .replace("T", " ") + " (UTC+8)";
  if (labels.length) {
    lines.push(`请点击下方按钮：${labels.map((label) => `「${label}」`).join(" 或 ")}。`);
    if (deadline)
      lines.push(
        decision.itemId.startsWith("grant:")
          ? `授权有效期至 ${deadline}。`
          : `有效期至 ${deadline}；到期前未处理则不会执行，卡片将变为 Expired。`,
      );
  } else if (decision.state === "Expired") {
    lines.push(`审批已过期${deadline ? `（有效期至 ${deadline}）` : ""}，被拦截的操作没有执行。`);
  } else if (decision.state === "Denied") {
    lines.push("已拒绝，被拦截的操作没有执行。");
  } else if (decision.state === "Cancelled") {
    lines.push("审批已取消，被拦截的操作没有执行。");
  }
  lines.push("Owner: " + decision.owner);
  return lines;
}
export function actionValue(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return record(JSON.parse(value));
    } catch {
      throw new Error("invalid_feishu_action_value");
    }
  }
  return record(value);
}
export type FeishuErrorKind =
  | "rate_limited"
  | "not_connected"
  | "target_revoked"
  | "message_not_found"
  | "permission_denied"
  | "sequence_mismatch"
  | "card_busy"
  | "format_error"
  | "unknown";
const FEISHU_CODES: Record<number, FeishuErrorKind> = {
  99991400: "rate_limited",
  230020: "rate_limited",
  200810: "card_busy",
  230011: "target_revoked",
  230019: "target_revoked",
  230110: "message_not_found",
  300301: "message_not_found",
  300304: "message_not_found",
  300305: "message_not_found",
  200860: "format_error",
  230001: "format_error",
  230025: "format_error",
  230099: "format_error",
  300302: "format_error",
  300315: "format_error",
  300316: "format_error",
  300317: "sequence_mismatch",
  99991672: "permission_denied",
  230002: "permission_denied",
  230006: "permission_denied",
  230013: "permission_denied",
  230017: "permission_denied",
  230027: "permission_denied",
  230031: "permission_denied",
  230035: "permission_denied",
  232009: "permission_denied",
};
const SDK_CODES = new Set<string>([
  "rate_limited",
  "not_connected",
  "target_revoked",
  "message_not_found",
  "permission_denied",
  "sequence_mismatch",
  "card_busy",
  "format_error",
]);
const NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH"]);
export function field(value: unknown, name: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;
}
function header(headers: unknown, name: string): number | undefined {
  const get = field(headers, "get");
  const value =
    typeof get === "function" ? get.call(headers, name) : field(headers, name);
  const seconds = Number(value);
  return value !== undefined && value !== null && Number.isFinite(seconds) && seconds >= 0
    ? seconds * 1000
    : undefined;
}
export function extractFeishuNumericCode(error: unknown): number | undefined {
  const sources = [error, field(error, "cause")].filter(Boolean);
  for (const source of sources) {
    const response = field(source, "response");
    const numeric = [
      field(field(response, "data"), "code"),
      field(field(source, "data"), "code"),
      field(source, "code"),
    ].find((value) => typeof value === "number" && value !== 0);
    if (typeof numeric === "number") return numeric;
  }
  return undefined;
}
export function isStreamingClosedError(error: unknown): boolean {
  const code = extractFeishuNumericCode(error);
  return code === 300309 || code === 200850;
}
export function isStreamingTimeoutError(error: unknown): boolean {
  return extractFeishuNumericCode(error) === 200850;
}
export function isSequenceMismatchError(error: unknown): boolean {
  return extractFeishuNumericCode(error) === 300317;
}
export function isEntityExpiredError(error: unknown): boolean {
  const code = extractFeishuNumericCode(error);
  return code === 300301 || code === 300304 || code === 300305;
}
export function isCardKitPermissionError(error: unknown): boolean {
  return classifyFeishuError(error).kind === "permission_denied";
}
export function classifyFeishuError(error: unknown): {
  kind: FeishuErrorKind;
  code: string;
  retryAfterMs?: number;
} {
  const sources = [error, field(error, "cause")].filter(Boolean);
  let kind: FeishuErrorKind | undefined;
  let code = "";
  let retryAfterMs: number | undefined;
  for (const source of sources) {
    const response = field(source, "response");
    const numeric = [
      field(field(response, "data"), "code"),
      field(field(source, "data"), "code"),
      field(source, "code"),
    ].find((value) => typeof value === "number" && value !== 0) as number | undefined;
    const status = field(response, "status") ?? field(source, "status");
    const headers = field(response, "headers") ?? field(source, "headers");
    retryAfterMs ??= header(headers, "retry-after") ?? header(headers, "x-ogw-ratelimit-reset");
    if (!kind && numeric !== undefined && FEISHU_CODES[numeric]) {
      kind = FEISHU_CODES[numeric];
      code = String(numeric);
    } else if (!kind && status === 429) kind = "rate_limited";
    else if (!kind && (status === 401 || status === 403)) kind = "permission_denied";
    else if (!kind && status === 404) kind = "message_not_found";
    if (!code && numeric !== undefined) code = String(numeric);
  }
  const named = field(error, "code");
  if (!kind && typeof named === "string") {
    if (SDK_CODES.has(named)) kind = named as FeishuErrorKind;
    else if (NETWORK_CODES.has(named)) kind = "not_connected";
  }
  if (!code && typeof named === "string") code = named;
  return {
    kind: kind ?? "unknown",
    code: code || "feishu_send_failed",
    ...(kind === "rate_limited" && retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}
export function receipt(error: unknown): DeliveryReceipt {
  const { kind, code, retryAfterMs } = classifyFeishuError(error);
  const reason = kind === "unknown" ? code : kind;
  if (kind === "card_busy") {
    return { state: "retryable", reason, retryAfterMs: retryAfterMs ?? 500 };
  }
  if (kind === "rate_limited" || kind === "not_connected" || kind === "sequence_mismatch")
    return { state: "retryable", reason, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (kind === "unknown") return { state: "unknown", reason };
  return { state: "failed", reason };
}
export function missingAnchor(error: unknown): boolean {
  const { kind } = classifyFeishuError(error);
  return kind === "target_revoked" || kind === "message_not_found";
}
export function derivedUuid(uuid: string | undefined, suffix: string): string | undefined {
  return uuid && uuid.slice(0, 50 - suffix.length) + suffix;
}
export function replyAnchor(address: ChannelAddress): string | undefined {
  return address.rootMessageId ?? (address.threadId?.startsWith("om_") ? address.threadId : undefined);
}
export function assertValidFeishuReplyTo(replyTo: string | undefined): void {
  if (replyTo && replyTo.startsWith("omt_")) {
    throw new Error("invalid_feishu_reply_anchor_omt");
  }
}

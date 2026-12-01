import { createLarkChannel, type CardActionEvent, type NormalizedMessage } from "@larksuiteoapi/node-sdk";
import type { ChannelAddress, ChannelMessage, DeliveryReceipt } from "./types";

export type FeishuChannelConfig = {
  appId: string;
  appSecret: string;
  instanceId: string;
  createChannel?: FeishuChannelFactory;
  proactiveStateDir?: string;
  controlPath?: string;
  profilePath?: string;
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
export type FeishuSdkChannel = {
  on(
    name: "message",
    handler: (message: FeishuSdkMessage) => void | Promise<void>,
  ): () => void;
  on(
    name: "cardAction",
    handler: (action: FeishuSdkAction) => void | Promise<void>,
  ): () => void;
  on(name: "error", handler: (error: unknown) => void): () => void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(
    to: string,
    input: { markdown: string } | { card: Record<string, unknown> },
    options?: { replyTo?: string; replyInThread?: boolean; uuid?: string },
  ): Promise<{ messageId: string }>;
  updateCard(messageId: string, card: Record<string, unknown>): Promise<void>;
  editMessage(messageId: string, text: string): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
  rawClient: { im: { v1: { message: FeishuRawMessageApi } } };
};
export type FeishuRawMessageApi = {
  get(payload: { path: { message_id: string } }): Promise<unknown>;
  create(payload: {
    params: { receive_id_type: "chat_id" };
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
};
export type FeishuChannelFactory = (
  options: Parameters<typeof createLarkChannel>[0],
) => FeishuSdkChannel;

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
  const field = value[name];
  if (typeof field === "string") return field;
  const header = value.header;
  const nested =
    header && typeof header === "object" && !Array.isArray(header)
      ? (header as Record<string, unknown>)[name]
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
export function decisionLines(decision: NonNullable<ChannelMessage["decision"]>, labels: string[]): string[] {
  const lines = [decision.state, ...(decision.detail ? [decision.detail] : [])];
  const deadline =
    decision.expiresAt === undefined
      ? undefined
      : new Date(decision.expiresAt + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ") + " (UTC+8)";
  if (labels.length) {
    lines.push(`请点击下方按钮：${labels.map((label) => `「${label}」`).join(" 或 ")}。`);
    if (deadline) lines.push(decision.itemId.startsWith("grant:") ? `授权有效期至 ${deadline}。` : `有效期至 ${deadline}；到期前未处理则不会执行，卡片将变为 Expired。`);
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
  | "format_error"
  | "unknown";
const FEISHU_CODES: Record<number, FeishuErrorKind> = {
  99991400: "rate_limited",
  230020: "rate_limited",
  230011: "target_revoked",
  230019: "target_revoked",
  230110: "message_not_found",
  230001: "format_error",
  230025: "format_error",
  230099: "format_error",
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
    const numeric = [field(field(response, "data"), "code"), field(field(source, "data"), "code"), field(source, "code")].find(
      (value) => typeof value === "number" && value !== 0,
    ) as number | undefined;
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
  if (kind === "rate_limited" || kind === "not_connected")
    return { state: "retryable", reason, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (kind === "unknown") return { state: "unknown", reason };
  return { state: "failed", reason };
}
export function missingAnchor(error: unknown): boolean {
  const { kind } = classifyFeishuError(error);
  return kind === "target_revoked" || kind === "message_not_found";
}
const CHUNK_LIMIT = 3500;
export function chunks(text: string): string[] {
  const out: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    const next = current ? current + "\n" + line : line;
    if (next.length <= CHUNK_LIMIT) {
      current = next;
      continue;
    }
    if (current) out.push(current);
    current = line;
    while (current.length > CHUNK_LIMIT) {
      out.push(current.slice(0, CHUNK_LIMIT));
      current = current.slice(CHUNK_LIMIT);
    }
  }
  out.push(current);
  return out;
}
export function post(text: string): string {
  return JSON.stringify({ zh_cn: { title: "", content: [[{ tag: "md", text }]] } });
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

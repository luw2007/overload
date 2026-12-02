import type { Database } from "bun:sqlite";
import { getExternalMessageReceipt, markExternalMessageRecalled } from "../decision-bot/external-receipts";
import type { ConsumerOwner, ExternalMessageReceipt } from "../decision-bot/schema";

export type ExternalEffectState = "pending" | "sent" | "observed" | "retryable" | "failed" | "unknown";

export interface UnknownEffectPolicy {
  readonly effectState: ExternalEffectState | string;
  readonly allowAutoRetry: boolean;
  readonly autoRetryCount: number;
  readonly requiresHumanVerification: boolean;
  readonly recallRecommended: boolean;
  readonly guidance: string;
}

export interface AutoRetryAttemptCheck {
  readonly effectState: ExternalEffectState | string;
  readonly autoRetryCount?: number;
  readonly allowAutoRetry?: boolean;
  readonly operation?: string;
  readonly externalMessageId?: string;
}

export class UnknownEffectAutoRetryError extends Error {
  readonly code = "INV07_UNKNOWN_EFFECT_NO_AUTO_RETRY" as const;
  readonly effectState = "unknown" as const;
  readonly autoRetryCount = 0 as const;

  constructor(message: string) {
    super(message);
    this.name = "UnknownEffectAutoRetryError";
  }
}

export interface RecallTransportResult {
  readonly ok: boolean;
  readonly statusCode?: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly retryable?: boolean;
  readonly timedOut?: boolean;
}

/** Port for recalling an outbound message (e.g. Feishu `DELETE /im/v1/messages/:message_id`). */
export type RecallMessageTransport = (externalMessageId: string) => Promise<RecallTransportResult | void>;

export interface RecallExternalMessageInput {
  readonly receiptId?: string;
  readonly externalMessageId?: string;
  readonly consumerOwner?: ConsumerOwner;
  readonly approvalId?: string;
  readonly actor: string;
  readonly ownerId?: string;
  readonly authorizedActors?: ReadonlyArray<string>;
  readonly recalledAt?: string;
}

export type RecallExternalMessageFailureReason =
  | "invalid_input"
  | "not_found"
  | "unauthorized"
  | "already_recalled"
  | "transport_timeout"
  | "transport_failed"
  | "ledger_update_failed";

export type RecallExternalMessageResult =
  | {
      readonly ok: true;
      readonly receipt: ExternalMessageReceipt;
      readonly externalMessageId: string;
      readonly recalledAt: string;
      readonly recallActor: string;
    }
  | {
      readonly ok: false;
      readonly reason: RecallExternalMessageFailureReason;
      readonly receipt?: ExternalMessageReceipt;
      readonly statusCode?: number;
      readonly errorCode?: string;
      readonly error?: string;
      readonly retryable?: boolean;
    };

export interface FeishuRecallTransportOptions {
  readonly getTenantAccessToken: () => Promise<string>;
  readonly apiBaseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

/**
 * INV-07 Fail-Closed Policy Resolver:
 * When `effectState === "unknown"`, enforces `autoRetryCount = 0` and `allowAutoRetry = false`
 * with human verification & one-click recall guidance.
 */
export function resolveUnknownEffectPolicy(effectState: ExternalEffectState | string): UnknownEffectPolicy {
  const normalized = String(effectState ?? "").trim().toLowerCase();

  if (normalized === "unknown") {
    return {
      effectState: "unknown",
      allowAutoRetry: false,
      autoRetryCount: 0,
      requiresHumanVerification: true,
      recallRecommended: true,
      guidance:
        "外部副作用回执处于不确定态 (unknown)，已触发 INV-07 熔断（autoRetryCount=0，禁止自动重放）。请先核实目标会话是否已收到消息；若已误发请使用一键撤回，切勿盲目重发。",
    };
  }
  if (normalized === "retryable") {
    return {
      effectState: "retryable",
      allowAutoRetry: true,
      autoRetryCount: 1,
      requiresHumanVerification: false,
      recallRecommended: false,
      guidance: "上游返回明确可重试状态且未产生外部副作用，允许受控退避重试。",
    };
  }
  if (normalized === "sent" || normalized === "observed") {
    return {
      effectState: normalized,
      allowAutoRetry: false,
      autoRetryCount: 0,
      requiresHumanVerification: false,
      recallRecommended: false,
      guidance: "外部副作用已确认生效，无需重放；如需撤回请执行一键撤回流程。",
    };
  }
  return {
    effectState: normalized || "unknown",
    allowAutoRetry: false,
    autoRetryCount: 0,
    requiresHumanVerification: normalized !== "pending",
    recallRecommended: false,
    guidance:
      normalized === "failed"
        ? "外部调用明确失败且未生效，请排查原因后由人工决定是否重新发起。"
        : "当前状态不支持自动重试，请人工确认后处理。",
  };
}

/** INV-07 Guard: throws `UnknownEffectAutoRetryError` if auto-retry is attempted on `unknown`. */
export function assertNoAutoRetryOnUnknown(attempt: AutoRetryAttemptCheck): UnknownEffectPolicy {
  const policy = resolveUnknownEffectPolicy(attempt.effectState);
  if (policy.effectState === "unknown" && ((attempt.autoRetryCount ?? 0) > 0 || attempt.allowAutoRetry === true)) {
    const ctx = attempt.externalMessageId
      ? ` (externalMessageId=${attempt.externalMessageId})`
      : attempt.operation
        ? ` (operation=${attempt.operation})`
        : "";
    throw new UnknownEffectAutoRetryError(`INV-07 violation: automatic retry is forbidden on "unknown"${ctx}`);
  }
  return policy;
}

function isAuthorizedRecallActor(
  actor: string,
  ownerId?: string,
  authorizedActors?: ReadonlyArray<string>,
): boolean {
  const cleanActor = actor.trim();
  if (!cleanActor) return false;
  const allowed = new Set<string>();
  if (ownerId?.trim()) allowed.add(ownerId.trim());
  for (const candidate of authorizedActors ?? []) {
    if (candidate.trim()) allowed.add(candidate.trim());
  }
  return allowed.size === 0 ? cleanActor === "owner" : allowed.has(cleanActor);
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const name = err.name.toLowerCase();
  const msg = err.message.toLowerCase();
  return name === "aborterror" || name === "timeouterror" || msg.includes("timeout") || msg.includes("timed out") || msg.includes("aborted");
}

// Per-message in-flight serialization guard eliminating TOCTOU double-recall races.
const inFlightRecalls = new Set<string>();

/**
 * One-click external message recall with SQLite audit ledger closure:
 * verifies receipt & actor authorization, invokes `recallTransport`, and only commits
 * `markExternalMessageRecalled` after upstream recall succeeds.
 */
export async function recallExternalMessage(
  db: Database,
  input: RecallExternalMessageInput,
  recallTransport: RecallMessageTransport,
): Promise<RecallExternalMessageResult> {
  const receiptId = input.receiptId?.trim() || undefined;
  const externalMessageId = input.externalMessageId?.trim() || undefined;
  const approvalId = input.approvalId?.trim() || undefined;
  const actor = input.actor?.trim() || "";

  if (!receiptId && !externalMessageId && !approvalId) {
    return { ok: false, reason: "invalid_input", error: "receiptId, externalMessageId, or approvalId is required" };
  }

  const receipt = getExternalMessageReceipt(db, {
    receiptId,
    externalMessageId,
    consumerOwner: input.consumerOwner,
    approvalId,
  });
  if (!receipt) {
    return { ok: false, reason: "not_found", error: "external message receipt not found" };
  }
  if (!isAuthorizedRecallActor(actor, input.ownerId, input.authorizedActors)) {
    return {
      ok: false,
      reason: "unauthorized",
      receipt,
      error: `actor "${actor || "anonymous"}" is not authorized to recall message ${receipt.externalMessageId}`,
    };
  }
  if (receipt.recalledAt || inFlightRecalls.has(receipt.externalMessageId)) {
    return { ok: false, reason: "already_recalled", receipt };
  }

  inFlightRecalls.add(receipt.externalMessageId);
  try {
    let transportResult: RecallTransportResult | void;
    try {
      transportResult = await recallTransport(receipt.externalMessageId);
    } catch (err) {
      return {
        ok: false,
        reason: isTimeoutError(err) ? "transport_timeout" : "transport_failed",
        receipt,
        error: err instanceof Error ? err.message : String(err),
        retryable: true,
      };
    }

    if (transportResult && transportResult.ok === false) {
      const timedOut = Boolean(transportResult.timedOut);
      return {
        ok: false,
        reason: timedOut ? "transport_timeout" : "transport_failed",
        receipt,
        statusCode: transportResult.statusCode,
        errorCode: transportResult.errorCode,
        error: transportResult.errorMessage ?? "upstream recall API returned failure",
        retryable: transportResult.retryable ?? timedOut,
      };
    }

    const marked = markExternalMessageRecalled(db, {
      receiptId: receipt.receiptId ?? undefined,
      externalMessageId: receipt.externalMessageId,
      consumerOwner: receipt.consumerOwner ?? input.consumerOwner,
      approvalId: receipt.approvalId ?? approvalId,
      recallActor: actor,
      recalledAt: input.recalledAt,
    });

    if (!marked.ok) {
      return marked.reason === "already_recalled"
        ? { ok: false, reason: "already_recalled", receipt: marked.receipt }
        : { ok: false, reason: "ledger_update_failed", receipt, error: `markExternalMessageRecalled failed: ${marked.reason}` };
    }

    return {
      ok: true,
      receipt: marked.receipt,
      externalMessageId: marked.receipt.externalMessageId,
      recalledAt: marked.receipt.recalledAt ?? input.recalledAt ?? new Date().toISOString(),
      recallActor: marked.receipt.recallActor ?? actor,
    };
  } finally {
    inFlightRecalls.delete(receipt.externalMessageId);
  }
}

/** Pure HTTP transport factory targeting Feishu `DELETE /open-apis/im/v1/messages/:message_id`. */
export function createFeishuMessageRecallTransport(options: FeishuRecallTransportOptions): RecallMessageTransport {
  const baseUrl = (options.apiBaseUrl ?? "https://open.feishu.cn").replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 8_000;
  const fetchFn = options.fetchImpl ?? fetch;

  return async (externalMessageId: string): Promise<RecallTransportResult> => {
    const token = await options.getTenantAccessToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `${baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(externalMessageId)}`;
      const resp = await fetchFn(url, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      const body = (await resp.json().catch(() => null)) as { code?: number; msg?: string } | null;
      if (!resp.ok || (body && typeof body.code === "number" && body.code !== 0)) {
        return {
          ok: false,
          statusCode: resp.status,
          errorCode: body?.code !== undefined ? String(body.code) : undefined,
          errorMessage: body?.msg ?? `HTTP ${resp.status}`,
          retryable: resp.status >= 500 || resp.status === 429,
        };
      }
      return { ok: true, statusCode: resp.status };
    } catch (err) {
      const timedOut = isTimeoutError(err);
      return {
        ok: false,
        timedOut,
        retryable: true,
        errorMessage: timedOut
          ? `Feishu recall request timed out after ${timeoutMs}ms`
          : err instanceof Error
            ? err.message
            : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

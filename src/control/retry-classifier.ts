/**
 * Pure-function retry policy classifier & no-op circuit breaker.
 * Distilled from Persona's `modelretry/retry.go` + `supervise_breaker.go`:
 *   1. Permanent errors ALWAYS take precedence over transient heuristics (`!Permanent`).
 *   2. Separate finite budgets: generic transient <= 4, rate-limit (429) <= 2, account exhaustion = 0.
 *   3. 2-round consecutive no-op circuit breaker stops unattended spinning and escalates to `Now`.
 */

export type RetryErrorCategory =
  | "permanent"
  | "account_exhausted"
  | "rate_limit"
  | "transient"
  | "unknown";

export interface RetryBudgetPolicy {
  readonly maxTransientRetries: number;
  readonly maxRateLimitRetries: number;
  readonly maxAccountExhaustedRetries: number;
  readonly maxConsecutiveNoOpRounds: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_RETRY_BUDGET_POLICY: RetryBudgetPolicy = Object.freeze({
  maxTransientRetries: 4,
  maxRateLimitRetries: 2,
  maxAccountExhaustedRetries: 0,
  maxConsecutiveNoOpRounds: 2,
  baseDelayMs: 15_000,
  maxDelayMs: 30 * 60_000,
});

export interface RetryEvaluationInput {
  readonly errText: string;
  readonly attempts: number;
  readonly consecutiveNoOpRounds?: number;
  readonly policy?: Partial<RetryBudgetPolicy>;
}

export interface RetryEvaluationDecision {
  readonly shouldRetry: boolean;
  readonly escalateToNow: boolean;
  readonly category: RetryErrorCategory;
  readonly reason: string;
  readonly delayMs: number;
  readonly remainingBudget: number;
}

const ACCOUNT_EXHAUSTED_RE =
  /\b(insufficient_quota|quota_exceeded|billing|payment_required|account_exhausted|credit_balance|out of credits|subscription.*limit)\b/i;

const PERMANENT_RE =
  /\b(400|401|403|404|422|invalid_api_key|authentication_error|unauthorized|forbidden|permission_denied|context_length_exceeded|maximum context length|prompt is too long|invalid_request_error|model_not_found|unsupported_model|content_policy|compaction_sealed|user_aborted|cancelled_by_user|tool_loop_exceeded)\b/i;

const RATE_LIMIT_RE =
  /\b(429|rate_limit|rate limit|too many requests|throttl(?:ed|ing)|requests per minute|tokens per minute)\b/i;

const TRANSIENT_RE =
  /\b(408|500|502|503|504|529|overloaded|capacity|temporarily unavailable|bad gateway|service unavailable|gateway timeout|etimedout|econnreset|econnrefused|epipe|eai_again|socket hang up|network error|fetch failed|timed?\s*out)\b/i;

/** Permanent errors always win over transient heuristics. */
export function isPermanentError(errText: string): boolean {
  const text = String(errText || "").trim();
  if (!text) return false;
  return PERMANENT_RE.test(text);
}

export function classifyRetryError(errText: string): RetryErrorCategory {
  const text = String(errText || "").trim();
  if (!text) return "unknown";
  if (ACCOUNT_EXHAUSTED_RE.test(text)) return "account_exhausted";
  if (isPermanentError(text)) return "permanent";
  if (RATE_LIMIT_RE.test(text)) return "rate_limit";
  if (TRANSIENT_RE.test(text)) return "transient";
  return "unknown";
}

function computeBackoffMs(attemptIndex: number, baseDelayMs: number, maxDelayMs: number, rateLimited: boolean): number {
  const factor = rateLimited ? 4 : 1;
  const exponent = Math.max(0, Math.min(attemptIndex, 10));
  const raw = baseDelayMs * factor * 2 ** exponent;
  return Math.min(maxDelayMs, Math.max(baseDelayMs, raw));
}

export function evaluateRetryBudget(input: RetryEvaluationInput): RetryEvaluationDecision {
  const policy: RetryBudgetPolicy = {
    ...DEFAULT_RETRY_BUDGET_POLICY,
    ...(input.policy ?? {}),
  };
  const attempts = Math.max(0, Math.floor(input.attempts));
  const noOpRounds = Math.max(0, Math.floor(input.consecutiveNoOpRounds ?? 0));
  const category = classifyRetryError(input.errText);

  if (noOpRounds >= policy.maxConsecutiveNoOpRounds) {
    return {
      shouldRetry: false,
      escalateToNow: true,
      category,
      reason: "no_op_circuit_breaker",
      delayMs: 0,
      remainingBudget: 0,
    };
  }

  if (category === "permanent") {
    return {
      shouldRetry: false,
      escalateToNow: true,
      category,
      reason: "permanent_error_no_retry",
      delayMs: 0,
      remainingBudget: 0,
    };
  }

  if (category === "account_exhausted") {
    const budget = policy.maxAccountExhaustedRetries;
    if (attempts >= budget) {
      return {
        shouldRetry: false,
        escalateToNow: true,
        category,
        reason: "account_exhausted_budget_zero",
        delayMs: 0,
        remainingBudget: 0,
      };
    }
    return {
      shouldRetry: true,
      escalateToNow: false,
      category,
      reason: "account_exhausted_opt_in_retry",
      delayMs: computeBackoffMs(attempts, policy.baseDelayMs, policy.maxDelayMs, true),
      remainingBudget: budget - attempts - 1,
    };
  }

  if (category === "rate_limit") {
    if (attempts >= policy.maxRateLimitRetries) {
      return {
        shouldRetry: false,
        escalateToNow: true,
        category,
        reason: "rate_limit_budget_exhausted",
        delayMs: 0,
        remainingBudget: 0,
      };
    }
    return {
      shouldRetry: true,
      escalateToNow: false,
      category,
      reason: "rate_limit_backoff",
      delayMs: computeBackoffMs(attempts, policy.baseDelayMs, policy.maxDelayMs, true),
      remainingBudget: policy.maxRateLimitRetries - attempts - 1,
    };
  }

  if (category === "transient") {
    if (attempts >= policy.maxTransientRetries) {
      return {
        shouldRetry: false,
        escalateToNow: true,
        category,
        reason: "transient_budget_exhausted",
        delayMs: 0,
        remainingBudget: 0,
      };
    }
    return {
      shouldRetry: true,
      escalateToNow: false,
      category,
      reason: "transient_backoff",
      delayMs: computeBackoffMs(attempts, policy.baseDelayMs, policy.maxDelayMs, false),
      remainingBudget: policy.maxTransientRetries - attempts - 1,
    };
  }

  return {
    shouldRetry: false,
    escalateToNow: true,
    category: "unknown",
    reason: "unclassified_error_escalate",
    delayMs: 0,
    remainingBudget: 0,
  };
}

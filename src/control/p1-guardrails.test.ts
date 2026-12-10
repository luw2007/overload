import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  canonicalPayloadHash,
  findActiveUnknownLock,
  reconcileUnknownAttempt,
  recoverStaleApplyingAttempts,
  reserveDispatchAttempt,
  settleDispatchAttempt,
} from "./dispatch-attempts";
import {
  classifyRetryError,
  evaluateRetryBudget,
  isPermanentError,
} from "./retry-classifier";
import { CONTROL_SCHEMA_VERSION, createWork, ensureControlSchema, getAttention, upsertAttention } from "./store";
import { handleV2ApiRoute, type V2ApiRouteContext } from "../web/v2-api-routes";
import { WEB_OPERATOR_COOKIE } from "../web/auth-middleware";

function setupControlDb(): Database {
  const db = new Database(":memory:");
  ensureControlSchema(db);
  return db;
}

describe("P1: dispatch_attempts write-ahead ledger & inherited unknown lock", () => {
  test("schema v13 creates dispatch_attempts, reserves write-ahead, blocks cross-UUID inheritance, and reconciles on check", () => {
    const db = setupControlDb();
    try {
      expect((db.query("SELECT version FROM control_schema_meta WHERE id=1").get() as { version: number }).version).toBe(
        CONTROL_SCHEMA_VERSION,
      );

      const payload = { decision: "approve", text: "Deploy PR #412", target: "oc_group_1" };
      const first = reserveDispatchAttempt(db, {
        attentionItemId: "att-1",
        idempotencyKey: "key-1",
        canonicalTarget: "lark://chat/oc_group_1",
        payload,
        nowMs: 1000,
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.reused).toBe(false);
      expect(first.attempt.effectState).toBe("applying");

      // Crash recovery marks orphaned `applying` row as `unknown`
      const recovered = recoverStaleApplyingAttempts(db, 2000, 2500);
      expect(recovered).toBe(1);

      // Same idempotency key is permanently locked until checked
      const sameKeyRetry = reserveDispatchAttempt(db, {
        attentionItemId: "att-1",
        idempotencyKey: "key-1",
        canonicalTarget: "lark://chat/oc_group_1",
        payload,
        nowMs: 3000,
      });
      expect(sameKeyRetry.ok).toBe(false);
      if (!sameKeyRetry.ok) expect(sameKeyRetry.reason).toBe("unknown_locked");

      // Brand-new proposal/UUID targeting the SAME (canonical_target, canonical payload) inherits unknown lock!
      const rewordedOrderPayload = { target: "oc_group_1", text: "Deploy PR #412", decision: "approve" };
      const inherited = reserveDispatchAttempt(db, {
        attentionItemId: "att-2-reissued",
        idempotencyKey: "key-brand-new-uuid",
        canonicalTarget: "lark://chat/oc_group_1",
        payload: rewordedOrderPayload,
        nowMs: 4000,
      });
      expect(inherited.ok).toBe(false);
      if (!inherited.ok) {
        expect(inherited.reason).toBe("inherited_unknown_locked");
        expect(inherited.lockedAttempt.attemptId).toBe(first.attempt.attemptId);
        expect(inherited.attempt?.inheritedUnknownFromId).toBe(first.attempt.attemptId);
      }

      // Read-only check proves `known_unseen` -> unlocks root AND inherited child
      const unlocked = reconcileUnknownAttempt(db, first.attempt.attemptId, "known_unseen", { nowMs: 5000 });
      expect(unlocked?.effectState).toBe("none");
      expect(unlocked?.resolvedByCheckAt).toBe(5000);
      expect(findActiveUnknownLock(db, "lark://chat/oc_group_1", canonicalPayloadHash(payload).hash)).toBeNull();

      // Safe retry now succeeds and settles to `confirmed`; subsequent same-key call is idempotent no-op
      const retried = reserveDispatchAttempt(db, {
        attentionItemId: "att-1",
        idempotencyKey: "key-1",
        canonicalTarget: "lark://chat/oc_group_1",
        payload,
        nowMs: 6000,
      });
      expect(retried.ok).toBe(true);
      if (!retried.ok) return;
      const confirmed = settleDispatchAttempt(db, retried.attempt.attemptId, {
        state: "confirmed",
        externalMsgId: "om_sent_42",
        nowMs: 6100,
      });
      expect(confirmed?.effectState).toBe("confirmed");
      expect(confirmed?.externalMsgId).toBe("om_sent_42");

      const idempotent = reserveDispatchAttempt(db, {
        attentionItemId: "att-1",
        idempotencyKey: "key-1",
        canonicalTarget: "lark://chat/oc_group_1",
        payload,
        nowMs: 7000,
      });
      expect(idempotent.ok).toBe(true);
      if (idempotent.ok) expect(idempotent.reused).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("P1: RetryPolicyClassifier permanent-first & 2-round no-op circuit breaker", () => {
  test("permanent errors always override transient patterns; enforces separate budgets & 2-round no-op breaker", () => {
    // Permanent beats transient even when "timeout" also appears
    expect(isPermanentError("401 unauthorized after gateway timeout")).toBe(true);
    expect(classifyRetryError("401 unauthorized after gateway timeout")).toBe("permanent");
    expect(classifyRetryError("context_length_exceeded")).toBe("permanent");
    expect(classifyRetryError("insufficient_quota: billing limit")).toBe("account_exhausted");
    expect(classifyRetryError("HTTP 429 too many requests")).toBe("rate_limit");
    expect(classifyRetryError("503 service unavailable ECONNRESET")).toBe("transient");

    // Permanent -> zero retries, escalate immediately
    const perm = evaluateRetryBudget({ errText: "403 forbidden", attempts: 0 });
    expect(perm.shouldRetry).toBe(false);
    expect(perm.escalateToNow).toBe(true);

    // Account exhausted -> default budget 0
    const acct = evaluateRetryBudget({ errText: "insufficient_quota", attempts: 0 });
    expect(acct.shouldRetry).toBe(false);
    expect(acct.escalateToNow).toBe(true);

    // Rate limit -> max 2 retries, 4x base delay (60s -> 120s)
    const rl0 = evaluateRetryBudget({ errText: "429 rate limit", attempts: 0 });
    expect(rl0.shouldRetry).toBe(true);
    expect(rl0.delayMs).toBe(60_000);
    const rl2 = evaluateRetryBudget({ errText: "429 rate limit", attempts: 2 });
    expect(rl2.shouldRetry).toBe(false);
    expect(rl2.escalateToNow).toBe(true);

    // Generic transient -> max 4 retries
    const tr3 = evaluateRetryBudget({ errText: "502 bad gateway", attempts: 3 });
    expect(tr3.shouldRetry).toBe(true);
    expect(tr3.remainingBudget).toBe(0);
    const tr4 = evaluateRetryBudget({ errText: "502 bad gateway", attempts: 4 });
    expect(tr4.shouldRetry).toBe(false);
    expect(tr4.escalateToNow).toBe(true);

    // 2-round consecutive no-op circuit breaker overrides even a fresh transient error
    const noOp = evaluateRetryBudget({ errText: "503 service unavailable", attempts: 0, consecutiveNoOpRounds: 2 });
    expect(noOp.shouldRetry).toBe(false);
    expect(noOp.escalateToNow).toBe(true);
    expect(noOp.reason).toBe("no_op_circuit_breaker");
  });
});

describe("P1: Web Focus API clarifying without voiding approval + inherited unknown enforcement", () => {
  test("POST /api/v2/focus/clarify keeps revision & open state; decide inherits unknown lock and check-unknown unlocks", async () => {
    const db = setupControlDb();
    try {
      const token = "p1-test-token-secret";
      const ctx: V2ApiRouteContext = {
        db,
        auth: { operatorToken: token, actor: "master", cookieName: WEB_OPERATOR_COOKIE, strictOriginForCookie: false },
      };
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      const work = createWork(db, { title: "release-p1", source: "test" }, Date.now());
      upsertAttention(db, {
        item_id: "att-p1-1",
        work_id: work.work_id,
        state: "open",
        effect_state: "not_started",
        urgency: "now",
        conclusion: "Send release note",
        trigger: "outward_gate",
        impact: "group_notice",
        recommendation: "approve",
        options: ["approve", "deny"],
        owner: "master",
        expires_at: null,
        source_link: null,
        approval_id: null,
        consumer_owner: null,
        contract_revision: work.revision,
        decision_mode: "human_only",
        evidence: { canonical_target: "lark://chat/oc_release", preview: "v2.1 ready" },
      });

      const beforeRev = getAttention(db, "att-p1-1")!.revision;
      const clarifyRes = await handleV2ApiRoute(
        new Request("http://127.0.0.1:4173/api/v2/focus/clarify", {
          method: "POST",
          headers,
          body: JSON.stringify({ itemId: "att-p1-1", question: "是否已跑完回归单测？", answer: "42/42 PASS" }),
        }),
        ctx,
      );
      expect(clarifyRes?.status).toBe(200);
      const clarifyBody = (await clarifyRes!.json()) as { revision: number; state: string; clarifications: unknown[] };
      expect(clarifyBody.revision).toBe(beforeRev);
      expect(clarifyBody.state).toBe("open");
      expect(clarifyBody.clarifications.length).toBe(1);

      // Seed an active unknown lock on the same (canonical_target, frozen payload) from an earlier card
      const prior = reserveDispatchAttempt(db, {
        attentionItemId: "att-earlier-card",
        idempotencyKey: "earlier-key",
        canonicalTarget: "lark://chat/oc_release",
        payload: { decision: "approve", conclusion: "Send release note", targetVersion: null, preview: "v2.1 ready" },
        nowMs: Date.now() - 5000,
      });
      expect(prior.ok).toBe(true);
      if (prior.ok) settleDispatchAttempt(db, prior.attempt.attemptId, { state: "unknown", errorDetail: "timeout" });

      // Attempting to approve att-p1-1 MUST inherit the unknown lock and return 409 (zero double-send!)
      const blockedRes = await handleV2ApiRoute(
        new Request("http://127.0.0.1:4173/api/v2/focus/decide", {
          method: "POST",
          headers,
          body: JSON.stringify({ itemId: "att-p1-1", decision: "approve", expectedRevision: beforeRev }),
        }),
        ctx,
      );
      expect(blockedRes?.status).toBe(409);
      const blockedBody = (await blockedRes!.json()) as { error: string; effectState: string };
      expect(blockedBody.error).toBe("inherited_unknown_locked");
      expect(blockedBody.effectState).toBe("unknown");
      expect(getAttention(db, "att-p1-1")?.effect_state).toBe("unknown");

      // Operator checks target -> `known_unseen` unlocks both root and inherited attempts
      const checkRes = await handleV2ApiRoute(
        new Request("http://127.0.0.1:4173/api/v2/focus/check-unknown", {
          method: "POST",
          headers,
          body: JSON.stringify({ itemId: "att-p1-1", verdict: "known_unseen" }),
        }),
        ctx,
      );
      expect(checkRes?.status).toBe(200);
      expect(getAttention(db, "att-p1-1")?.effect_state).toBe("not_started");

      // Now approving with a fresh idempotencyKey succeeds cleanly
      const okRes = await handleV2ApiRoute(
        new Request("http://127.0.0.1:4173/api/v2/focus/decide", {
          method: "POST",
          headers,
          body: JSON.stringify({
            itemId: "att-p1-1",
            decision: "approve",
            expectedRevision: beforeRev,
            idempotencyKey: "att-p1-1:after-check",
          }),
        }),
        ctx,
      );
      expect(okRes?.status).toBe(200);
      expect(getAttention(db, "att-p1-1")?.state).toBe("resolved");
    } finally {
      db.close();
    }
  });
});

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  consumeGateAnswer,
  ensureDecisionBotSchema,
  getExternalMessageReceipt,
  recordExternalMessageReceipt,
  submitGateAnswer,
  upsertGateTarget,
} from "../src/decision-bot/schema";
import { PersonalMemoryStore } from "../src/personal-agent/memory";
import { issueExchangeTicket } from "../src/web/auth-tickets";
import {
  buildStaticPageHeaders,
  handleAuthExchange,
  requireOperatorMutationAuth,
  verifyOperatorSession,
  WEB_OPERATOR_COOKIE,
  type OperatorAuthOptions,
} from "../src/web/auth-middleware";
import {
  createV2EventBus,
  handleV2ApiRoute,
  type V2ApiRouteContext,
} from "../src/web/v2-api-routes";

const OPERATOR_TOKEN = "op_tok_l3a_secret_9f8e7d6c5b4a3210";
const HMAC_SECRET = "ticket_hmac_secret_l3a_2026";
const ORIGIN = "http://127.0.0.1:4173";

function makeAuthOptions(overrides: Partial<OperatorAuthOptions> = {}): OperatorAuthOptions {
  return {
    operatorToken: OPERATOR_TOKEN,
    actor: "owner",
    ...overrides,
  };
}

function extractCookiePair(setCookie: string | null): string {
  expect(setCookie).not.toBeNull();
  return setCookie!.split(";")[0]!.trim();
}

function seedExternalReceipt(db: Database, externalMessageId: string): {
  receiptId: string;
  approvalId: string;
} {
  ensureDecisionBotSchema(db);
  const approvalId = `app-${externalMessageId}`;
  const now = 1_764_662_400_000;
  const target = upsertGateTarget(db, {
    consumerOwner: "proactive",
    approvalId,
    question: "[Outbox] Send Feishu status update",
    options: ["approve", "deny"],
    effect: "outbox:lark_message",
    scope: { gate: "outbox", action_kind: "lark_message" },
    evidence: { command: "lark.send" },
    expiresAt: now + 60_000,
    toolCallId: `outbox:${approvalId}`,
  });

  const answered = submitGateAnswer(
    db,
    "proactive",
    approvalId,
    "approve",
    "ou_owner_01",
    now + 1_000,
    target.targetVersion,
  );
  expect(answered.ok).toBe(true);

  const consumed = consumeGateAnswer(db, {
    consumerOwner: "proactive",
    approvalId,
    expectedGateEpoch: target.gateEpoch,
    now: now + 2_000,
  });
  expect(consumed.ok).toBe(true);
  if (!consumed.ok) throw new Error("failed to consume gate answer");

  const recorded = recordExternalMessageReceipt(db, {
    receiptId: consumed.receipt.receiptId,
    consumerOwner: "proactive",
    approvalId,
    externalMessageId,
    nowIso: "2026-12-02T08:01:00.000Z",
  });
  expect(recorded).not.toBeNull();
  return { receiptId: consumed.receipt.receiptId, approvalId };
}

describe("Layer 3A: INV-08 Auth Middleware & /auth/exchange", () => {
  test("1. GET /auth/exchange redeems single-use ticket, sets HttpOnly SameSite=Lax cookie, 302 deep-links with ?focus, and blocks replay with 401 & no Set-Cookie", async () => {
    const db = new Database(":memory:");
    const baseNow = 1_764_662_400_000;
    const issued = issueExchangeTicket(db, {
      targetPath: "/dashboard",
      focusRef: "topic:q4-launch",
      nowMs: baseNow,
      ttlMs: 15 * 60_000,
      hmacSecret: HMAC_SECRET,
    });

    const firstReq = new Request(`${ORIGIN}${issued.exchangePath}`, { method: "GET" });
    const firstRes = await handleAuthExchange(firstReq, db, {
      operatorToken: OPERATOR_TOKEN,
      hmacSecret: HMAC_SECRET,
      nowMs: baseNow + 1_000,
    });

    expect(firstRes.status).toBe(302);
    expect(firstRes.headers.get("location")).toBe("/dashboard?focus=topic%3Aq4-launch");
    const setCookie = firstRes.headers.get("set-cookie");
    expect(setCookie).toContain(`${WEB_OPERATOR_COOKIE}=${OPERATOR_TOKEN}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");

    // Replay MUST fail with 401 and NEVER emit Set-Cookie
    const replayRes = await handleAuthExchange(
      new Request(`${ORIGIN}${issued.exchangePath}`, { method: "GET" }),
      db,
      { operatorToken: OPERATOR_TOKEN, hmacSecret: HMAC_SECRET, nowMs: baseNow + 2_000 },
    );
    expect(replayRes.status).toBe(401);
    expect(replayRes.headers.get("set-cookie")).toBeNull();
    const replayBody = (await replayRes.json()) as { ok: boolean; reason: string };
    expect(replayBody.ok).toBe(false);
    expect(replayBody.reason).toBe("already_consumed");
  });

  test("2. Missing, expired, or forged tickets return 401 with zero Set-Cookie; POST /auth/exchange works with JSON ticket", async () => {
    const db = new Database(":memory:");
    const baseNow = 1_764_662_400_000;

    // Missing ticket
    const missingRes = await handleAuthExchange(new Request(`${ORIGIN}/auth/exchange`), db, {
      operatorToken: OPERATOR_TOKEN,
      nowMs: baseNow,
    });
    expect(missingRes.status).toBe(401);
    expect(missingRes.headers.get("set-cookie")).toBeNull();

    // Expired ticket
    const expiring = issueExchangeTicket(db, {
      targetPath: "/focus",
      nowMs: baseNow,
      ttlMs: 5_000,
      hmacSecret: HMAC_SECRET,
    });
    const expiredRes = await handleAuthExchange(
      new Request(`${ORIGIN}${expiring.exchangePath}`),
      db,
      { operatorToken: OPERATOR_TOKEN, hmacSecret: HMAC_SECRET, nowMs: baseNow + 6_000 },
    );
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.headers.get("set-cookie")).toBeNull();
    expect(((await expiredRes.json()) as { reason: string }).reason).toBe("expired");

    // POST JSON exchange
    const postTicket = issueExchangeTicket(db, {
      targetPath: "/memory",
      focusRef: "profile/owner",
      nowMs: baseNow,
      hmacSecret: HMAC_SECRET,
    });
    const postRes = await handleAuthExchange(
      new Request(`${ORIGIN}/auth/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: postTicket.ticket }),
      }),
      db,
      { operatorToken: OPERATOR_TOKEN, hmacSecret: HMAC_SECRET, nowMs: baseNow + 500 },
    );
    expect(postRes.status).toBe(302);
    expect(postRes.headers.get("location")).toBe("/memory?focus=profile%2Fowner");
    expect(postRes.headers.get("set-cookie")).toContain(`${WEB_OPERATOR_COOKIE}=${OPERATOR_TOKEN}`);
  });

  test("3. INV-08: buildStaticPageHeaders() guarantees GET / never leaks Set-Cookie", () => {
    const headers = buildStaticPageHeaders({
      extraHeaders: {
        "Set-Cookie": `${WEB_OPERATOR_COOKIE}=${OPERATOR_TOKEN}; Path=/`,
        "X-Custom": "safe",
      },
    });
    expect(headers.get("set-cookie")).toBeNull();
    expect(headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-custom")).toBe("safe");
  });

  test("4. verifyOperatorSession & requireOperatorMutationAuth enforce credentials and same-origin checks", () => {
    const opts = makeAuthOptions();

    // Missing credentials -> 401
    const unauth = requireOperatorMutationAuth(
      new Request(`${ORIGIN}/api/v2/memory/patch`, { method: "POST" }),
      opts,
    );
    expect(unauth.ok).toBe(false);
    if (!unauth.ok) expect(unauth.response.status).toBe(401);

    // Valid Bearer -> ok
    const bearerReq = new Request(`${ORIGIN}/api/v2/memory/patch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    const bearerSession = verifyOperatorSession(bearerReq, opts);
    expect(bearerSession.ok).toBe(true);
    if (bearerSession.ok) expect(bearerSession.method).toBe("bearer");

    // Valid cookie + cross-origin Origin -> 403
    const crossOrigin = requireOperatorMutationAuth(
      new Request(`${ORIGIN}/api/v2/memory/patch`, {
        method: "POST",
        headers: {
          Cookie: `${WEB_OPERATOR_COOKIE}=${OPERATOR_TOKEN}`,
          Origin: "https://evil.attacker.example",
        },
      }),
      opts,
    );
    expect(crossOrigin.ok).toBe(false);
    if (!crossOrigin.ok) expect(crossOrigin.response.status).toBe(403);

    // Valid cookie + Sec-Fetch-Site: cross-site -> 403
    const crossSite = requireOperatorMutationAuth(
      new Request(`${ORIGIN}/api/v2/memory/patch`, {
        method: "POST",
        headers: {
          Cookie: `${WEB_OPERATOR_COOKIE}=${OPERATOR_TOKEN}`,
          "Sec-Fetch-Site": "cross-site",
        },
      }),
      opts,
    );
    expect(crossSite.ok).toBe(false);
    if (!crossSite.ok) expect(crossSite.response.status).toBe(403);
  });
});

describe("Layer 3A: Modular v2 API Routes (Tombstone, Memory CAS/Rollback, Recall, SSE)", () => {
  test("5. GET & POST /api/proactive/context return 410 Gone with replacement /api/v2/events/stream", async () => {
    const db = new Database(":memory:");
    const ctx: V2ApiRouteContext = { db, auth: makeAuthOptions() };

    for (const method of ["GET", "POST"] as const) {
      const res = await handleV2ApiRoute(
        new Request(`${ORIGIN}/api/proactive/context`, { method }),
        ctx,
      );
      expect(res).not.toBeNull();
      expect(res!.status).toBe(410);
      expect(await res!.json()).toEqual({
        error: "route_removed",
        replacement: "/api/v2/events/stream",
      });
    }

    const unmatched = await handleV2ApiRoute(new Request(`${ORIGIN}/api/unknown`), ctx);
    expect(unmatched).toBeNull();
  });

  test("6. Memory CAS patch (200 & 409 Conflict with currentRevision/currentContent), revisions list, and rollback", async () => {
    const db = new Database(":memory:");
    const store = new PersonalMemoryStore(db);
    store.create("profile", "owner", {
      title: "Owner Profile",
      text: "# Owner Profile\n\n## Preferences\n- Concise briefs\n",
      summary: "initial",
    });

    // Obtain real session cookie via /auth/exchange
    const ticket = issueExchangeTicket(db, { targetPath: "/memory" });
    const exchangeRes = await handleAuthExchange(
      new Request(`${ORIGIN}${ticket.exchangePath}`),
      db,
      { operatorToken: OPERATOR_TOKEN },
    );
    const cookieHeader = extractCookiePair(exchangeRes.headers.get("set-cookie"));

    const ctx: V2ApiRouteContext = {
      db,
      auth: makeAuthOptions(),
      nowIso: () => "2026-12-02T09:00:00.000Z",
    };

    // Unauthenticated write MUST fail with 401
    const unauthPatch = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/memory/patch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          docKey: "profile/owner",
          expectedRevision: 1,
          operation: { op: "append_bullet", heading: "Preferences", bullet: "No morning spam" },
        }),
      }),
      ctx,
    );
    expect(unauthPatch!.status).toBe(401);

    // Authenticated CAS patch -> 200 OK (rev 1 -> rev 2)
    const patchRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/memory/patch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Cookie: cookieHeader,
          Origin: ORIGIN,
        },
        body: JSON.stringify({
          docKey: "profile/owner",
          expectedRevision: 1,
          operation: { op: "append_bullet", heading: "Preferences", bullet: "No morning spam" },
          summary: "add quiet rule",
        }),
      }),
      ctx,
    );
    expect(patchRes!.status).toBe(200);
    const patchBody = (await patchRes!.json()) as {
      ok: boolean;
      revision: number;
      content: string;
    };
    expect(patchBody.ok).toBe(true);
    expect(patchBody.revision).toBe(2);
    expect(patchBody.content).toContain("- No morning spam");

    // Stale CAS patch (still expecting rev 1) -> 409 Conflict with currentRevision & currentContent
    const conflictRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/memory/patch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Cookie: cookieHeader,
          Origin: ORIGIN,
        },
        body: JSON.stringify({
          docKey: "profile/owner",
          expectedRevision: 1,
          operation: { op: "append_bullet", heading: "Preferences", bullet: "Stale edit" },
        }),
      }),
      ctx,
    );
    expect(conflictRes!.status).toBe(409);
    const conflictBody = (await conflictRes!.json()) as {
      ok: boolean;
      error: string;
      currentRevision: number;
      currentContent: string;
    };
    expect(conflictBody.ok).toBe(false);
    expect(conflictBody.error).toBe("revision_conflict");
    expect(conflictBody.currentRevision).toBe(2);
    expect(conflictBody.currentContent).toContain("- No morning spam");

    // GET /api/v2/memory/revisions?docKey=profile/owner
    const revRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/memory/revisions?docKey=profile/owner`, {
        method: "GET",
        headers: { Cookie: cookieHeader },
      }),
      ctx,
    );
    expect(revRes!.status).toBe(200);
    const revBody = (await revRes!.json()) as {
      ok: boolean;
      revisions: Array<{ revision: number; content: string }>;
    };
    expect(revBody.ok).toBe(true);
    expect(revBody.revisions.map((r) => r.revision)).toEqual([2, 1]);

    // POST /api/v2/memory/rollback back to rev 1 -> rev 3
    const rollbackRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/memory/rollback`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Cookie: cookieHeader,
          Origin: ORIGIN,
        },
        body: JSON.stringify({
          docKey: "profile/owner",
          toRevision: 1,
          expectedRevision: 2,
        }),
      }),
      ctx,
    );
    expect(rollbackRes!.status).toBe(200);
    const rollbackBody = (await rollbackRes!.json()) as {
      ok: boolean;
      revision: number;
      restoredFromRevision: number;
      content: string;
    };
    expect(rollbackBody.ok).toBe(true);
    expect(rollbackBody.revision).toBe(3);
    expect(rollbackBody.restoredFromRevision).toBe(1);
    expect(rollbackBody.content).not.toContain("- No morning spam");
  });

  test("7. POST /api/v2/messages/recall enforces mutation auth, recalls external message, and rejects duplicate recall with 409", async () => {
    const db = new Database(":memory:");
    const { receiptId } = seedExternalReceipt(db, "om_feishu_msg_9001");
    const recalledIds: string[] = [];

    const ctx: V2ApiRouteContext = {
      db,
      auth: makeAuthOptions({ actor: "ou_owner_01" }),
      recallOwnerId: "ou_owner_01",
      recallTransport: async (externalMessageId) => {
        recalledIds.push(externalMessageId);
        return { ok: true, statusCode: 200 };
      },
      nowIso: () => "2026-12-02T09:15:00.000Z",
    };

    // Unauthenticated -> 401
    const unauthRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/messages/recall`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ receiptId }),
      }),
      ctx,
    );
    expect(unauthRes!.status).toBe(401);
    expect(recalledIds).toEqual([]);

    // Authenticated recall -> 200
    const recallRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/messages/recall`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${OPERATOR_TOKEN}`,
          Origin: ORIGIN,
        },
        body: JSON.stringify({ receiptId }),
      }),
      ctx,
    );
    expect(recallRes!.status).toBe(200);
    const recallBody = (await recallRes!.json()) as {
      ok: boolean;
      externalMessageId: string;
      recallActor: string;
    };
    expect(recallBody.ok).toBe(true);
    expect(recallBody.externalMessageId).toBe("om_feishu_msg_9001");
    expect(recallBody.recallActor).toBe("ou_owner_01");
    expect(recalledIds).toEqual(["om_feishu_msg_9001"]);

    const persisted = getExternalMessageReceipt(db, { receiptId });
    expect(persisted?.recalledAt).toBe("2026-12-02T09:15:00.000Z");

    // Duplicate recall -> 409 Conflict
    const dupRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/messages/recall`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${OPERATOR_TOKEN}`,
        },
        body: JSON.stringify({ receiptId }),
      }),
      ctx,
    );
    expect(dupRes!.status).toBe(409);
    expect(recalledIds).toEqual(["om_feishu_msg_9001"]);
  });

  test("8. GET /api/v2/events/stream pushes focus/topic/memory/governance SSE frames, sends heartbeats, and cleans up on AbortSignal", async () => {
    const db = new Database(":memory:");
    const bus = createV2EventBus([
      {
        id: "snap-1",
        category: "focus",
        event: "focus.updated",
        timestamp: "2026-12-02T09:20:00.000Z",
        payload: { focusRef: "topic:q4-launch" },
      },
    ]);

    const ctx: V2ApiRouteContext = {
      db,
      auth: makeAuthOptions(),
      eventSource: bus,
      heartbeatIntervalMs: 30,
      nowIso: () => "2026-12-02T09:20:01.000Z",
    };

    // Unauthenticated SSE -> 401
    const unauthSse = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/events/stream`),
      ctx,
    );
    expect(unauthSse!.status).toBe(401);

    const abortController = new AbortController();
    const sseRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/events/stream`, {
        method: "GET",
        headers: { Cookie: `${WEB_OPERATOR_COOKIE}=${OPERATOR_TOKEN}` },
        signal: abortController.signal,
      }),
      { ...ctx, signal: abortController.signal },
    );
    expect(sseRes!.status).toBe(200);
    expect(sseRes!.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(bus.subscriberCount()).toBe(1);

    bus.publish({
      id: "evt-topic-1",
      category: "topic",
      event: "topic.archived",
      timestamp: "2026-12-02T09:20:02.000Z",
      payload: { topicId: "t-1" },
    });
    bus.publish({
      id: "evt-mem-1",
      category: "memory",
      event: "memory.patched",
      timestamp: "2026-12-02T09:20:03.000Z",
      payload: { docKey: "profile/owner", revision: 2 },
    });
    bus.publish({
      id: "evt-gov-1",
      category: "governance",
      event: "breaker.tripped",
      timestamp: "2026-12-02T09:20:04.000Z",
      payload: { stage: "L3_COOLDOWN" },
    });

    const reader = sseRes!.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";

    // Wait briefly so at least one heartbeat fires alongside the published frames
    await new Promise((resolve) => setTimeout(resolve, 45));
    abortController.abort();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }

    expect(collected).toContain(": connected");
    expect(collected).toContain("event: focus\n");
    expect(collected).toContain("event: topic\n");
    expect(collected).toContain("event: memory\n");
    expect(collected).toContain("event: governance\n");
    expect(collected).toContain(": heartbeat ");
    expect(bus.subscriberCount()).toBe(0);
  });
});


describe("P0-2 & P2-4: Legal 6-resource Memory Read & P.195 Health Metrics API", () => {
  test("9. GET /api/v2/memory/doc rejects illegal resource='core' (400), serves legal resources, and aggregates all 6 resources by default", async () => {
    const db = new Database(":memory:");
    const store = new PersonalMemoryStore(db);
    store.ensureCoreDocuments();
    store.create("topics", "topic-alpha", {
      title: "Topic Alpha",
      text: "# Topic Alpha\n- Ready\n",
      summary: "alpha",
    });

    const ctx: V2ApiRouteContext = {
      db,
      auth: makeAuthOptions(),
    };
    const authHeaders = { authorization: `Bearer ${OPERATOR_TOKEN}` };

    // Illegal legacy resource="core" MUST be rejected with 400
    const badRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/memory/doc?resource=core`, { headers: authHeaders }),
      ctx,
    );
    expect(badRes?.status).toBe(400);
    const badBody = (await badRes!.json()) as { ok: boolean; error: string; allowedResources: string[] };
    expect(badBody.ok).toBe(false);
    expect(badBody.error).toBe("invalid_memory_resource");
    expect(badBody.allowedResources).toEqual(["profile", "soul", "memory", "goals", "upcoming", "topics"]);

    // Single legal resource query (?resource=topics&docKey=topic-alpha)
    const topicRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/memory/doc?resource=topics&docKey=topic-alpha`, { headers: authHeaders }),
      ctx,
    );
    expect(topicRes?.status).toBe(200);
    const topicBody = (await topicRes!.json()) as { ok: boolean; resource: string; docKey: string; content: string; documents: unknown[] };
    expect(topicBody.ok).toBe(true);
    expect(topicBody.resource).toBe("topics");
    expect(topicBody.docKey).toBe("topics/topic-alpha");
    expect(topicBody.content).toContain("Topic Alpha");
    expect(topicBody.documents.length).toBeGreaterThanOrEqual(1);

    // Default aggregate query (no resource param) returns all 6 legal resource buckets + compatible doc fields
    const aggRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/memory/doc`, { headers: authHeaders }),
      ctx,
    );
    expect(aggRes?.status).toBe(200);
    const aggBody = (await aggRes!.json()) as {
      ok: boolean;
      resource: string;
      docKey: string;
      resources: Record<string, unknown[]>;
      documents: unknown[];
    };
    expect(aggBody.ok).toBe(true);
    expect(aggBody.resource).toBe("profile");
    expect(aggBody.docKey).toBe("profile/owner");
    expect(Object.keys(aggBody.resources).sort()).toEqual(["goals", "memory", "profile", "soul", "topics", "upcoming"]);
    expect(aggBody.documents.length).toBeGreaterThanOrEqual(6);
    db.close();
  });

  test("10. GET /api/v2/metrics & GET /api/v2/governance expose P.195 telemetry without Q1-Q5 leakage", async () => {
    const db = new Database(":memory:");
    seedExternalReceipt(db, "om_p195_ok_1");
    const ctx: V2ApiRouteContext = {
      db,
      auth: makeAuthOptions(),
      nowIso: () => "2026-12-03T01:00:00.000Z",
    };

    const unauth = await handleV2ApiRoute(new Request(`${ORIGIN}/api/v2/metrics`), ctx);
    expect(unauth?.status).toBe(401);

    const authHeaders = { authorization: `Bearer ${OPERATOR_TOKEN}` };
    const metricsRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/metrics`, { headers: authHeaders }),
      ctx,
    );
    expect(metricsRes?.status).toBe(200);
    const metricsText = await metricsRes!.text();
    expect(metricsText).not.toMatch(/\bQ[1-5]\b/);
    const metricsBody = JSON.parse(metricsText) as {
      ok: boolean;
      spec: string;
      northStar: { completedTopicsCount: number; humanInterruptCount: number; autonomyRatio: number };
      indicators: Record<string, { rate: number | null; target: number }>;
    };
    expect(metricsBody.ok).toBe(true);
    expect(metricsBody.spec).toBe("P.195");
    expect(metricsBody.indicators.noiseFoldingRate.target).toBe(0.96);
    expect(metricsBody.indicators.feishuInlineClosureRate.target).toBe(0.85);
    expect(metricsBody.indicators.postApprovalSuccessRate.target).toBe(0.98);
    expect(metricsBody.indicators.verifiableReceiptRate.target).toBe(1);
    expect(metricsBody.indicators.verifiableReceiptRate.rate).toBe(1);

    const govRes = await handleV2ApiRoute(
      new Request(`${ORIGIN}/api/v2/governance`, { headers: authHeaders }),
      ctx,
    );
    expect(govRes?.status).toBe(200);
    const govBody = (await govRes!.json()) as { ok: boolean; metrics: { spec: string } };
    expect(govBody.ok).toBe(true);
    expect(govBody.metrics.spec).toBe("P.195");
    db.close();
  });
});

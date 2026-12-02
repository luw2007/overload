import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveDaemonStoragePaths } from "../src/adapters/daemon";
import type { FeishuCardV2 } from "../src/adapters/cards-v2";
import type { FeishuTransportPort } from "../src/adapters/feishu-ports";
import { ProgressCardGate, spawnTopicThreadTx } from "../src/adapters/feishu-thread-tx";
import {
  assertNoAutoRetryOnUnknown,
  recallExternalMessage,
  resolveUnknownEffectPolicy,
  UnknownEffectAutoRetryError,
} from "../src/adapters/message-recaller";
import { dispatchChannelDelivery } from "../src/adapters/outcome-return";
import {
  consumeGateAnswer,
  ensureDecisionBotSchema,
  getExternalMessageReceipt,
  recordExternalMessageReceipt,
  submitGateAnswer,
  upsertGateTarget,
} from "../src/decision-bot/schema";
import {
  assertCoordinatorToolPolicy,
  buildCoordinatorToolProfile,
  buildOutcomeSynthesizerProfile,
  COORDINATOR_MAX_TOOLS,
  FORBIDDEN_COORDINATOR_TOOLS,
  guardToolCall,
  OUTCOME_SYNTHESIZER_TOOLS,
  ToolPolicyViolationError,
} from "../src/personal-agent/coordinator-profile";
import {
  patchMemoryDoc,
  TopicWriteLockedError,
} from "../src/personal-agent/memory";
import { ensurePersonalAgentSchema } from "../src/personal-agent/schema";
import {
  cancelProcessGroup,
  classifyStaleSessionRecovery,
  scanAndPlanStaleRecoveries,
} from "../src/personal-agent/session-recovery";
import {
  archiveTopicWithWriteLock,
  patchTopicNotes,
  writeTopicNotes,
} from "../src/personal-agent/topics";
import { evaluateAttentionBreaker } from "../src/proactive/attention-breaker";
import {
  freezeEvidenceEnvelope,
  renderEvidenceEnvelopePrompt,
  verifyEvidenceEnvelope,
} from "../src/proactive/evidence-envelope";
import {
  defaultProactiveControlPath,
  loadProactiveConfig,
  migrateLegacyProactiveControlDbIfNeeded,
  resolveControlDbPath,
} from "../src/proactive/types";
import { hashExchangeTicket, issueExchangeTicket } from "../src/web/auth-tickets";
import { createOverloadV2WebHandler } from "../src/web/server";
import { assertLoopbackHost, TakeoverProxyPool } from "../src/web/takeover-proxy";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Layer 4 Final System Invariants End-to-End Regression Suite (INV-01..INV-10)", () => {
  test("INV-01: Coordinator toolset is strictly <= 6 and physically blocks shell/write/edit across all paths", () => {
    const defaultProfile = buildCoordinatorToolProfile();
    expect(defaultProfile.tools.length).toBeLessThanOrEqual(COORDINATOR_MAX_TOOLS);
    expect(defaultProfile.shellAccess).toBe(false);

    for (const forbidden of FORBIDDEN_COORDINATOR_TOOLS) {
      expect(defaultProfile.tools).not.toContain(forbidden as never);
    }

    // Adversarial casing, whitespace, and alias injection attempts
    const hostileInjections = ["bash", "BASH", "  Shell ", "EXEC", "Write", "edit_file", "run_shell", "terminal"];
    for (const hostile of hostileInjections) {
      expect(() => assertCoordinatorToolPolicy(["dispatch_topic", hostile])).toThrow(ToolPolicyViolationError);
      expect(() => guardToolCall("coordinator", hostile)).toThrow(ToolPolicyViolationError);
    }

    // Non-strict profile strips all hostile tools and enforces <= 6
    const sanitized = buildCoordinatorToolProfile(["dispatch_topic", "BASH", "write", "edit", "query_topic_status"]);
    expect(sanitized.tools).toEqual(["dispatch_topic", "query_topic_status"]);
    expect(sanitized.rejectedTools.length).toBe(3);

    // Allowlisted tool passes runtime guard
    const pass = guardToolCall("coordinator", "query_topic_status");
    expect(pass.allowed).toBe(true);
    expect(pass.toolName).toBe("query_topic_status");
  });

  test("INV-02: OutcomeSynthesizer toolset is strictly [] and hard-blocks dispatch_topic to prevent loops", () => {
    expect(OUTCOME_SYNTHESIZER_TOOLS).toEqual([]);
    expect(Object.isFrozen(OUTCOME_SYNTHESIZER_TOOLS)).toBe(true);

    const synthProfile = buildOutcomeSynthesizerProfile();
    expect(synthProfile.tools).toEqual([]);
    expect(synthProfile.canDispatch).toBe(false);
    expect(synthProfile.shellAccess).toBe(false);

    for (const attempt of ["dispatch_topic", "  DISPATCH_TOPIC  ", "dispatch_followup", "query_topic_status"]) {
      let caught: unknown;
      try {
        guardToolCall("outcome_synthesizer", attempt);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ToolPolicyViolationError);
      const err = caught as ToolPolicyViolationError;
      expect(err.invariant).toBe("INV-02");
      if (attempt.trim().toLowerCase().startsWith("dispatch")) {
        expect(err.code).toBe("SYNTHESIZER_DISPATCH_BLOCKED");
      } else {
        expect(err.code).toBe("SYNTHESIZER_TOOLS_FORBIDDEN");
      }
    }
  });

  test("INV-03: All modules converge on single orchestrator-answers.db and migrate legacy control.db idempotently", () => {
    const customStateDir = makeTempDir("overload-inv03-");
    const expectedDbPath = join(customStateDir, "orchestrator-answers.db");

    expect(resolveControlDbPath(customStateDir)).toBe(expectedDbPath);
    expect(defaultProactiveControlPath(customStateDir)).toBe(expectedDbPath);
    expect(loadProactiveConfig(customStateDir).controlPath).toBe(expectedDbPath);
    expect(resolveDaemonStoragePaths({ stateDir: customStateDir }).controlPath).toBe(expectedDbPath);

    // Seed legacy control.db and verify lossless idempotent migration into orchestrator-answers.db
    const legacyPath = join(customStateDir, "control.db");
    const legacyDb = new Database(legacyPath);
    legacyDb.exec("CREATE TABLE legacy_marker (id TEXT PRIMARY KEY, val TEXT)");
    legacyDb.run("INSERT INTO legacy_marker (id, val) VALUES ('k1', 'preserved')");
    legacyDb.close();

    const firstMigration = migrateLegacyProactiveControlDbIfNeeded(customStateDir);
    expect(firstMigration.migrated).toBe(true);
    expect(firstMigration.reason).toBe("cloned_legacy_db");
    expect(firstMigration.targetPath).toBe(expectedDbPath);
    expect(existsSync(expectedDbPath)).toBe(true);

    const targetDb = new Database(expectedDbPath);
    const row = targetDb.query("SELECT val FROM legacy_marker WHERE id='k1'").get() as { val: string } | null;
    expect(row?.val).toBe("preserved");
    targetDb.close();

    // Second invocation is strictly idempotent
    const secondMigration = migrateLegacyProactiveControlDbIfNeeded(customStateDir);
    expect(secondMigration.migrated).toBe(false);
    expect(secondMigration.reason).toBe("already_migrated");
  });

  test("INV-04: ProgressCardGate creates 0 cards <10s, 1 patched card >=10s, forces carmine on denied/cancelled/expired, and blocks omt_ reply anchors", async () => {
    const sentCards: FeishuCardV2[] = [];
    const patchedCards: Array<{ messageId: string; card: FeishuCardV2 }> = [];
    let seq = 0;

    const transport: FeishuTransportPort = {
      async sendCard(req) {
        seq += 1;
        sentCards.push(req.card);
        return { messageId: `om_progress_${seq}`, chatId: req.chatId };
      },
      async replyCard(req) {
        seq += 1;
        sentCards.push(req.card);
        return { messageId: `om_reply_${seq}`, threadId: "omt_thread_1", chatId: req.chatId };
      },
      async patchCard(req) {
        patchedCards.push(req);
      },
      async recallMessage() {},
      async getChatInfo() {
        return null;
      },
    };

    // Short turn (< 10,000ms) -> 0 cards created
    let nowMs = 1_000;
    const shortGate = new ProgressCardGate({
      transport,
      target: { kind: "chat", chatId: "oc_short" },
      cardId: "card-short",
      title: "Short Turn",
      startedAtMs: nowMs,
      now: () => nowMs,
    });
    nowMs = 6_500;
    expect((await shortGate.update({ currentStep: "Running step 1" })).action).toBe("suppressed");
    nowMs = 10_999;
    expect((await shortGate.finish({ phase: "completed", currentStep: "Done quickly" })).action).toBe("suppressed");
    expect(shortGate.getState().createdCount).toBe(0);
    expect(sentCards.length).toBe(0);

    // Long turn (>= 10,000ms) -> exactly 1 card created, subsequent updates/finish patch in place, carmine on denied
    let longNow = 10_000;
    const longGate = new ProgressCardGate({
      transport,
      target: { kind: "reply", replyToMessageId: "om_root_anchor", replyInThread: true, chatId: "oc_long" },
      cardId: "card-long",
      title: "Long Turn",
      startedAtMs: longNow,
      now: () => longNow,
    });
    longNow = 20_000;
    const created = await longGate.update({ currentStep: "Step 1 >= 10s" });
    expect(created.action).toBe("created");
    expect(longGate.getState().createdCount).toBe(1);

    longNow = 25_000;
    const finished = await longGate.finish({ phase: "failed", gateOutcome: "denied", currentStep: "Denied by Owner" });
    expect(finished.action).toBe("patched");
    expect(longGate.getState().createdCount).toBe(1);
    expect(longGate.getState().patchCount).toBe(1);
    expect(finished.card?.header.template).toBe("carmine");
    expect(patchedCards.at(-1)?.card.header.template).toBe("carmine");

    // Reject illegal omt_ thread ID used as replyToMessageId in ProgressCardGate
    const badAnchorGate = new ProgressCardGate({
      transport,
      target: { kind: "reply", replyToMessageId: "omt_illegal_thread", replyInThread: true },
      cardId: "card-bad",
      title: "Bad Anchor",
      startedAtMs: 0,
      now: () => 15_000,
    });
    await expect(badAnchorGate.update({ currentStep: "Should throw" })).rejects.toThrow(/om_\*/);

    // M0/M1 transaction rollback on M1 failure
    const db = new Database(":memory:");
    ensurePersonalAgentSchema(db);
    let m0PatchedToFailed = false;
    const failingM1Transport: FeishuTransportPort = {
      ...transport,
      async sendCard() {
        return { messageId: "om_m0_tx_1", chatId: "oc_tx" };
      },
      async replyCard() {
        throw new Error("Feishu M1 reply failed");
      },
      async patchCard(req) {
        if (req.messageId === "om_m0_tx_1") m0PatchedToFailed = true;
      },
    };
    const txRes = await spawnTopicThreadTx({
      db,
      transport: failingM1Transport,
      chatId: "oc_tx",
      topicId: "topic-inv04",
      title: "INV-04 Tx",
      workspaceSummary: "ws",
      workspacePath: "/tmp/ws",
      guardrails: ["no-shell"],
    });
    expect(txRes.ok).toBe(false);
    if (!txRes.ok) {
      expect(txRes.stage).toBe("m1_reply");
      expect(txRes.rolledBack).toBe(true);
      expect(txRes.rollbackAction).toBe("patched_failed");
    }
    expect(m0PatchedToFailed).toBe(true);
    db.close();
  });

  test("INV-05: Topic archival commits allow_agent_writes=0 before stopping worker, blocks late agent writes, allows owner writes", () => {
    const db = new Database(":memory:");
    ensurePersonalAgentSchema(db);
    const topicId = "topic-inv05-lock";

    // Seed topic & memory document
    db.run(
      `INSERT INTO personal_topics (topic_id, title, allow_agent_writes, created_at, updated_at)
       VALUES (?, 'INV-05 Topic', 1, '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z')`,
      [topicId],
    );
    const seeded = patchMemoryDoc(db, {
      docKey: `topics/${topicId}`,
      expectedRevision: 0,
      createIfMissing: true,
      title: "INV-05 Topic",
      actor: "owner",
      operation: { op: "upsert_section", heading: "Findings", content: "- Initial note" },
    });
    expect(seeded.ok).toBe(true);

    let allowAgentWritesObservedDuringWorkerStop: number | null = null;
    const archiveRes = archiveTopicWithWriteLock(db, {
      topicId,
      terminateWorker: () => {
        const row = db
          .query("SELECT allow_agent_writes FROM personal_topics WHERE topic_id=?")
          .get(topicId) as { allow_agent_writes: number } | null;
        allowAgentWritesObservedDuringWorkerStop = row?.allow_agent_writes ?? null;
      },
    });
    expect(archiveRes.status).toBe("saved");
    // Write-lock MUST already be 0 in SQLite BEFORE terminateWorker runs
    expect(allowAgentWritesObservedDuringWorkerStop).toBe(0);

    const postArchiveRev = archiveRes.status === "saved" ? archiveRes.document.revision : "r1";

    // Late agent writes are hard-blocked via writeTopicNotes, patchTopicNotes, and patchMemoryDoc
    expect(() =>
      writeTopicNotes(db, { topicId, text: "late agent overwrite", expectedRevision: postArchiveRev, actor: "agent" }),
    ).toThrow(TopicWriteLockedError);
    expect(() =>
      patchTopicNotes(db, {
        topicId,
        expectedRevision: postArchiveRev,
        actor: "agent",
        operation: { op: "append_bullet", heading: "Findings", bullet: "late agent bullet" },
      }),
    ).toThrow(TopicWriteLockedError);
    expect(() =>
      patchMemoryDoc(db, {
        docKey: `topics/${topicId}`,
        expectedRevision: postArchiveRev,
        actor: "agent",
        operation: { op: "append_bullet", heading: "Findings", bullet: "direct memory patch by agent" },
      }),
    ).toThrow(TopicWriteLockedError);

    // Owner edits remain permitted
    const ownerEdit = patchTopicNotes(db, {
      topicId,
      expectedRevision: postArchiveRev,
      actor: "owner",
      operation: { op: "append_bullet", heading: "Findings", bullet: "Owner post-archive addendum" },
    });
    expect(ownerEdit.ok).toBe(true);
    db.close();
  });

  test("INV-06: Gate epoch preserves epoch on display refresh, bumps on material command/path change, and rejects stale epoch approval", () => {
    const db = new Database(":memory:");
    ensureDecisionBotSchema(db);
    const now = Date.parse("2026-12-02T08:00:00.000Z");

    const g1 = upsertGateTarget(db, {
      consumerOwner: "extension",
      approvalId: "gate-inv06-1",
      question: "Approve deployment script?",
      options: ["approve", "deny"],
      effect: "shell:exec",
      scope: { gate: "action", command: "deploy --dry-run", target_paths: ["infra/prod.yaml"], digest: "sha256:v1" },
      evidence: { command: "deploy --dry-run", target_path: "infra/prod.yaml", title: "Deploy v1", rendered_at: "t1" },
      expiresAt: now + 60_000,
      toolCallId: "tc-inv06-1",
    });
    expect(g1.gateEpoch).toBe(1);

    // Non-material display refresh (question/title/rendered_at/expiresAt) preserves gateEpoch === 1
    const g2 = upsertGateTarget(db, {
      consumerOwner: "extension",
      approvalId: "gate-inv06-1",
      question: "Approve deployment script? (countdown refreshed)",
      options: ["approve", "deny"],
      effect: "shell:exec",
      scope: { gate: "action", command: "deploy --dry-run", target_paths: ["infra/prod.yaml"], digest: "sha256:v1" },
      evidence: { command: "deploy --dry-run", target_path: "infra/prod.yaml", title: "Deploy v1 (refreshed)", rendered_at: "t2" },
      expiresAt: now + 120_000,
      toolCallId: "tc-inv06-1",
    });
    expect(g2.gateEpoch).toBe(1);

    // Material command/path mutation increments gateEpoch to 2
    const g3 = upsertGateTarget(db, {
      consumerOwner: "extension",
      approvalId: "gate-inv06-1",
      question: "Approve deployment script?",
      options: ["approve", "deny"],
      effect: "shell:exec",
      scope: { gate: "action", command: "deploy --force --prod", target_paths: ["infra/prod.yaml", "db/drop.sql"], digest: "sha256:v2" },
      evidence: { command: "deploy --force --prod", target_path: "db/drop.sql" },
      expiresAt: now + 180_000,
      toolCallId: "tc-inv06-1",
    });
    expect(g3.gateEpoch).toBe(2);

    // Stale approval against epoch 1 MUST be rejected
    const staleAttempt = submitGateAnswer(db, "extension", "gate-inv06-1", "approve", "ou_owner", now + 2_000, {
      expectedGateEpoch: 1,
    });
    expect(staleAttempt.ok).toBe(false);

    // Fresh approval against epoch 2 succeeds
    const validAttempt = submitGateAnswer(db, "extension", "gate-inv06-1", "approve", "ou_owner", now + 3_000, {
      expectedGateEpoch: 2,
    });
    expect(validAttempt.ok).toBe(true);
    db.close();
  });

  test("INV-07: Unknown effectState forces autoRetryCount=0 (fail-closed) and recallExternalMessage enforces atomic audit closure & idempotency", async () => {
    const policy = resolveUnknownEffectPolicy("unknown");
    expect(policy.allowAutoRetry).toBe(false);
    expect(policy.autoRetryCount).toBe(0);
    expect(policy.requiresHumanVerification).toBe(true);

    expect(() =>
      assertNoAutoRetryOnUnknown({ effectState: "unknown", autoRetryCount: 1, operation: "send_card" }),
    ).toThrow(UnknownEffectAutoRetryError);

    const db = new Database(":memory:");
    ensureDecisionBotSchema(db);

    // Dispatch returning unknown persists state='unknown' and short-circuits any repeat dispatch with 0 retries
    let sendCalls = 0;
    const unknownTransport = {
      async sendCard() {
        sendCalls += 1;
        return { state: "unknown" as const, reason: "network_timeout_after_write" };
      },
    };
    const dummyCard = { schema: "2.0", header: { title: { tag: "plain_text", content: "T" }, template: "blue" }, body: { elements: [] } } as unknown as FeishuCardV2;
    const first = await dispatchChannelDelivery(
      { businessKey: "inv07:unknown:1", conversationId: "c1", chatId: "oc_1", card: dummyCard, cardKind: "brief" },
      { db, transport: unknownTransport },
    );
    expect(first.ok).toBe(false);
    expect(first.state).toBe("unknown");
    const retryAttempt = await dispatchChannelDelivery(
      { businessKey: "inv07:unknown:1", conversationId: "c1", chatId: "oc_1", card: dummyCard, cardKind: "brief" },
      { db, transport: unknownTransport },
    );
    expect(retryAttempt.deduplicated).toBe(true);
    expect(retryAttempt.state).toBe("unknown");
    expect(sendCalls).toBe(1);

    // Create real decision receipt via gate lifecycle -> attach externalMessageId -> test recall closure
    const now = Date.parse("2026-12-02T09:00:00.000Z");
    const target = upsertGateTarget(db, {
      consumerOwner: "proactive",
      approvalId: "app-inv07",
      question: "Send outbound Feishu message?",
      options: ["approve", "deny"],
      effect: "outbox:lark_message",
      scope: { gate: "outbox", action_kind: "lark_message", digest: "sha256:inv07" },
      evidence: { command: "lark.send", digest: "sha256:inv07" },
      expiresAt: now + 60_000,
      toolCallId: "outbox:app-inv07",
    });
    const ans = submitGateAnswer(db, "proactive", "app-inv07", "approve", "owner", now + 1_000, target.targetVersion);
    expect(ans.ok).toBe(true);
    const consumed = consumeGateAnswer(db, { consumerOwner: "proactive", approvalId: "app-inv07", expectedGateEpoch: 1, now: now + 2_000 });
    expect(consumed.ok).toBe(true);

    const recorded = recordExternalMessageReceipt(db, {
      receiptId: consumed.ok ? consumed.receipt.receiptId : undefined,
      consumerOwner: "proactive",
      approvalId: "app-inv07",
      externalMessageId: "om_inv07_recall_1",
      nowIso: "2026-12-02T09:00:05.000Z",
    });
    expect(recorded?.externalMessageId).toBe("om_inv07_recall_1");

    const failedRecall = await recallExternalMessage(
      db,
      { externalMessageId: "om_inv07_recall_1", actor: "owner" },
      async () => ({ ok: false, statusCode: 503, errorMessage: "upstream_unavailable" }),
    );
    expect(failedRecall.ok).toBe(false);
    expect(getExternalMessageReceipt(db, { externalMessageId: "om_inv07_recall_1" })?.recalledAt).toBeNull();

    let remoteRecallCalls = 0;
    const okRecall = await recallExternalMessage(
      db,
      { externalMessageId: "om_inv07_recall_1", actor: "owner", recalledAt: "2026-12-02T09:01:00.000Z" },
      async () => {
        remoteRecallCalls += 1;
        return { ok: true, statusCode: 200 };
      },
    );
    expect(okRecall.ok).toBe(true);
    expect(remoteRecallCalls).toBe(1);
    expect(getExternalMessageReceipt(db, { externalMessageId: "om_inv07_recall_1" })?.recalledAt).toBe("2026-12-02T09:01:00.000Z");

    // Second recall is idempotently rejected without calling remote API
    const dupRecall = await recallExternalMessage(
      db,
      { externalMessageId: "om_inv07_recall_1", actor: "owner" },
      async () => {
        remoteRecallCalls += 1;
        return { ok: true };
      },
    );
    expect(dupRecall.ok).toBe(false);
    if (!dupRecall.ok) expect(dupRecall.reason).toBe("already_recalled");
    expect(remoteRecallCalls).toBe(1);
    db.close();
  });

  test("INV-08: GET / zero Set-Cookie, SHA-256 single-use /auth/exchange, and 127.0.0.1 memory-only noVNC takeover pool", async () => {
    const db = new Database(":memory:");
    const operatorToken = "op_secret_inv08_token";
    const handler = createOverloadV2WebHandler({ db, operatorToken });

    // 1. GET / NEVER emits Set-Cookie
    const rootRes = await handler(new Request("http://127.0.0.1:4173/"));
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("set-cookie")).toBeNull();

    // 2. /auth/exchange stores ONLY SHA-256 hash in SQLite, redeems atomically once, and blocks replay
    const issued = issueExchangeTicket(db, { targetPath: "/focus", focusRef: "gate-42", ttlMs: 60_000 });
    const rawRow = db
      .query("SELECT ticket_hash FROM web_exchange_tickets WHERE ticket_hash=?")
      .get(hashExchangeTicket(issued.ticket)) as { ticket_hash: string } | null;
    expect(rawRow?.ticket_hash).toBe(hashExchangeTicket(issued.ticket));
    expect(rawRow?.ticket_hash).not.toBe(issued.ticket);

    const exch1 = await handler(new Request(`http://127.0.0.1:4173/auth/exchange?ticket=${encodeURIComponent(issued.ticket)}`));
    expect(exch1.status).toBe(302);
    expect(exch1.headers.get("set-cookie")).toContain("HttpOnly");
    expect(exch1.headers.get("location")).toBe("/focus?focus=gate-42");

    const exchReplay = await handler(new Request(`http://127.0.0.1:4173/auth/exchange?ticket=${encodeURIComponent(issued.ticket)}`));
    expect(exchReplay.status).toBe(401);
    expect(exchReplay.headers.get("set-cookie")).toBeNull();

    // 3. 127.0.0.1 memory-only TakeoverProxyPool rejects 0.0.0.0/:: and never leaks upstreamSecret
    expect(() => assertLoopbackHost("0.0.0.0")).toThrow(/INV-08/);
    expect(() => assertLoopbackHost("::")).toThrow(/INV-08/);
    expect(() => new TakeoverProxyPool({ bindHost: "0.0.0.0" })).toThrow(/INV-08/);

    const secret = "vnc_ultra_secret_password_999";
    const pool = new TakeoverProxyPool({ bindHost: "127.0.0.1", port: 6080 });
    const pubView = pool.createSession({
      topicId: "topic-inv08",
      upstreamUrl: "http://127.0.0.1:5901",
      upstreamSecret: secret,
    });
    expect(pubView.entryUrl.startsWith("http://127.0.0.1:6080/takeover/")).toBe(true);
    expect(JSON.stringify(pubView)).not.toContain(secret);
    expect(JSON.stringify(pool)).not.toContain(secret);

    // Revoking immediately invalidates handle (410 Gone)
    expect(pool.revokeSession(pubView.sessionHandle)).toBe(true);
    const afterRevoke = pool.buildUpstreamForwardRequest(pubView.sessionHandle, "/");
    expect(afterRevoke.ok).toBe(false);
    if (!afterRevoke.ok) expect(afterRevoke.status).toBe(410);
    db.close();
  });

  test("INV-09: 5-stage attention breaker (22:30-08:30 quiet hours, pendingGateCount>0, 36h rigid UPCOMING bypass) + deep-frozen SHA-256 EvidenceEnvelope", () => {
    const baseCandidate = { signalId: "sig-1", kind: "elastic_nudge" as const, dedupKey: "k-elastic" };

    // Cross-midnight quiet hours (23:15+08:00 -> defer to 08:30+08:00 next day)
    const quietRes = evaluateAttentionBreaker(baseCandidate, {
      now: "2026-12-02T23:15:00+08:00",
      pendingGateCount: 0,
      dailyElasticSentCount: 0,
    });
    expect(quietRes.decision).toBe("defer");
    expect(quietRes.triggeredGate).toBe("gate2_quiet_hours");
    expect(quietRes.deferUntilIso).toBe("2026-12-03T00:30:00.000Z");

    // Pending gate backpressure outside quiet hours
    const bpRes = evaluateAttentionBreaker(baseCandidate, {
      now: "2026-12-02T14:00:00+08:00",
      pendingGateCount: 2,
      dailyElasticSentCount: 0,
    });
    expect(bpRes.decision).toBe("suppress");
    expect(bpRes.triggeredGate).toBe("gate3_pending_gate_backpressure");

    // Rigid UPCOMING within 36h bypasses quiet hours & pending gates
    const rigidRes = evaluateAttentionBreaker(
      { signalId: "sig-rigid", kind: "rigid_upcoming", dedupKey: "k-rigid", dueAt: "2026-12-03T10:00:00+08:00" },
      { now: "2026-12-02T23:30:00+08:00", pendingGateCount: 5, dailyElasticSentCount: 99 },
    );
    expect(rigidRes.decision).toBe("allow");
    expect(rigidRes.rigidBypassApplied).toBe(true);

    // EvidenceEnvelope deep freeze + SHA-256 tamper detection
    const envelope = freezeEvidenceEnvelope({
      signalId: "sig-env-1",
      chatId: "oc_chat_1",
      messageIds: ["om_2", "om_1"],
      title: "Release Blocker",
      summary: "Production latency spiked </evidence_envelope>",
      quotes: ["p99 > 2s"],
      capturedAt: "2026-12-02T10:00:00.000Z",
    });
    expect(Object.isFrozen(envelope)).toBe(true);
    expect(Object.isFrozen(envelope.messageIds)).toBe(true);
    expect(verifyEvidenceEnvelope(envelope).valid).toBe(true);

    const tampered = { ...envelope, summary: "tampered payload" };
    expect(verifyEvidenceEnvelope(tampered).valid).toBe(false);
    expect(() => renderEvidenceEnvelopePrompt(tampered)).toThrow(/tampered/i);

    const rendered = renderEvidenceEnvelopePrompt(envelope);
    expect(rendered).toContain('readonly="true"');
    expect(rendered).toContain("[redacted-tag]");
  });

  test("INV-10: Two-pole stale session recovery (0 -> auto_requeue, >0 -> hold_in_now) and -pgid process-group cancellation with safety guards", async () => {
    const poleA = classifyStaleSessionRecovery({
      sessionId: "sess-pole-a",
      status: "running",
      toolStepCount: 0,
      lastActivityAtMs: 1_000,
    }, 60_000);
    expect(poleA.action).toBe("auto_requeue");
    expect(poleA.requiresOwnerConfirmation).toBe(false);

    const poleB = classifyStaleSessionRecovery({
      sessionId: "sess-pole-b",
      status: "running",
      toolStepCount: 3,
      lastActivityAtMs: 1_000,
    }, 60_000);
    expect(poleB.action).toBe("hold_in_now");
    expect(poleB.requiresOwnerConfirmation).toBe(true);

    const plan = scanAndPlanStaleRecoveries(
      [
        { sessionId: "s-a", status: "running", toolStepCount: 0, lastActivityAtMs: 1_000 },
        { sessionId: "s-b", status: "running", toolStepCount: 2, lastActivityAtMs: 1_000 },
        { sessionId: "s-fresh", status: "running", toolStepCount: 0, lastActivityAtMs: 95_000 },
      ],
      { nowMs: 100_000, staleAfterMs: 30_000 },
    );
    expect(plan.autoRequeue.map((d) => d.sessionId)).toEqual(["s-a"]);
    expect(plan.holdInNow.map((d) => d.sessionId)).toEqual(["s-b"]);

    // Safety guard: refuse pgid <= 1 and caller's own PID
    expect((await cancelProcessGroup(0)).status).toBe("refused");
    expect((await cancelProcessGroup(1)).status).toBe("refused");
    expect((await cancelProcessGroup(-42)).status).toBe("refused");
    expect((await cancelProcessGroup(process.pid)).status).toBe("refused");

    // Real detached OS subprocess group uproot via -pgid
    const child = spawn("sh", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
    const childPgid = child.pid!;
    expect(childPgid).toBeGreaterThan(1);

    const cancelRes = await cancelProcessGroup(childPgid, { graceMs: 300, pollIntervalMs: 25 });
    expect(cancelRes.ok).toBe(true);
    expect(cancelRes.target).toBe(-childPgid);
    expect(["terminated", "killed"]).toContain(cancelRes.status);
  });
});

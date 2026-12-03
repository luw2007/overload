import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWork, openStore, upsertAttention } from "../control/store";
import { recordExternalMessageReceipt } from "../decision-bot/external-receipts";
import { openMailbox } from "../decision-bot/mailbox";
import coordinatorExtension from "../extension/coordinator";
import { COORDINATOR_TOOL_ALLOWLIST } from "../personal-agent/coordinator-profile";
import { PersonalTopicService } from "../personal-agent/topics";
import { ProactiveStore } from "../proactive/store";
import { SignalTriageRuleStore } from "../proactive/triage-rules";
import { redeemExchangeTicket } from "../web/auth-tickets";
import { CoordinatorBridge } from "./coordinator";
import { createDaemonFocusCardPatchHandler } from "./daemon";
import {
  buildManagerSummaryCardV2,
  handleFeishuV2MechanicalCommand,
  handleRevokeExternalMessageCallback,
  handleSecurityGateDecisionCallback,
  normalizeSecurityGateAnswer,
  recordFeishuAmbientOrVipSignal,
  runProactiveTriageConvergence,
} from "./feishu-v2-ops";
import { AdapterService } from "./service";
import {
  DEFAULT_WEB_BASE_URL,
  executeStaleRecoveriesOp,
  reconcileOutcomeReturnPathsOp,
  resolveDefaultWebBaseUrl,
  resolveWebTicketHmacSecret,
} from "./service-lifecycle-bridge";
import { acceptMessage, ensureAdapterSchema, recordOutboundMessage, type Conversation } from "./store";
import type { AgentRuntime, ChannelAdapter, ChannelEvent, ChannelMessage, SessionHandle } from "./types";

test("P0-1: Pole A stale recovery caps auto_requeue retries and transitions to failed on exhaustion", async () => {
  const root = mkdtempSync(join(tmpdir(), "r2-p01-cap-"));
  const db = openMailbox(join(root, "control.db"));
  ensureAdapterSchema(db);
  try {
    const base = 1_700_000_000_000;
    const addr = { instanceId: "feishu-1", tenantId: "t1", chatId: "oc_cap" };
    db.run(
      "INSERT INTO conversations(id,binding_key,address,owner_id,session_reference,created_at) VALUES(?,?,?,?,?,?)",
      ["conv_cap", "bind_cap", JSON.stringify(addr), "owner", JSON.stringify({ runtimeKind: "pi", sessionId: "sess_cap", ownerId: "owner", cwd: root }), base],
    );
    db.run(
      "INSERT INTO conversation_turns(id,conversation_id,sequence,text,state,created_at,started_at,last_activity_at,recovery_attempts) VALUES(?,?,?,?,?,?,?,?,?)",
      ["turn_cap", "conv_cap", 1, "zero tool task", "running", base, base, base, 0],
    );

    for (let attempt = 1; attempt <= 2; attempt++) {
      const res = await executeStaleRecoveriesOp({
        db,
        nowMs: base + attempt * 120_000,
        staleAfterMs: 60_000,
        maxAutoRequeueAttempts: 2,
      });
      expect(res.requeuedTurnIds).toEqual(["turn_cap"]);
      expect(res.exhaustedTurnIds).toEqual([]);
      const row = db.query("SELECT state, recovery_attempts FROM conversation_turns WHERE id='turn_cap'").get() as { state: string; recovery_attempts: number };
      expect(row).toEqual({ state: "queued", recovery_attempts: attempt });
      // Simulate re-entering running state without tool steps
      db.run("UPDATE conversation_turns SET state='running', started_at=?, last_activity_at=? WHERE id='turn_cap'", [
        base + attempt * 120_000,
        base + attempt * 120_000,
      ]);
    }

    const finalRes = await executeStaleRecoveriesOp({
      db,
      nowMs: base + 400_000,
      staleAfterMs: 60_000,
      maxAutoRequeueAttempts: 2,
    });
    expect(finalRes.requeuedTurnIds).toEqual([]);
    expect(finalRes.exhaustedTurnIds).toEqual(["turn_cap"]);
    const finalRow = db.query("SELECT state, reason FROM conversation_turns WHERE id='turn_cap'").get() as { state: string; reason: string };
    expect(finalRow).toEqual({ state: "failed", reason: "stale_recovery_max_retries_exceeded" });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("P0-1: live leased running turn is not killed at 60s or 120s idle during tick()", async () => {
  const root = mkdtempSync(join(tmpdir(), "r2-p01-live-"));
  const db = openMailbox(join(root, "control.db"));
  let clock = 1_700_000_000_000;
  const runtime: AgentRuntime = {
    kind: "test",
    capabilities: { restore: false, answer: false, steer: false },
    async start(r) {
      return {
        reference: { ...r, runtimeKind: "test", pgid: 999999 },
        events: { async *[Symbol.asyncIterator]() { await new Promise(() => {}); } },
        async submit(t) { return { state: "accepted", commandId: t.turnId }; },
        async cancel(id) { return { state: "accepted", commandId: id }; },
        async close() {},
      } satisfies SessionHandle;
    },
    async connect(r) { return this.start(r); },
  };
  const channel: ChannelAdapter = {
    kind: "test",
    instanceId: "ch",
    capabilities: { update: true, actions: true },
    async start() {},
    async stop() {},
    async send() { return { state: "sent", messageId: "om_1" }; },
  };
  const service = new AdapterService(db, {
    runtime,
    channels: [channel],
    cwd: root,
    authorize: () => "owner",
    now: () => clock,
  });
  try {
    await service.accept({
      kind: "message",
      eventId: "ev1",
      identity: { instanceId: "ch", tenantId: "t", userId: "owner" },
      address: { instanceId: "ch", tenantId: "t", chatId: "oc_1" },
      messageId: "om_in",
      text: "long healthy task",
      receivedAt: clock,
    });
    await service.tick();
    const conv = db.query("SELECT session_reference FROM conversations").get() as { session_reference: string };
    expect(JSON.parse(conv.session_reference).pgid).toBe(999999);

    clock += 135_000;
    await service.tick();
    const turn = db.query("SELECT state FROM conversation_turns").get() as { state: string };
    expect(turn.state).toBe("running");
  } finally {
    await service.stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("P0-8 & P2: /manager targets '/', defaults to 4173, never leaks tickets in group chat, and deduplicates", async () => {
  const root = mkdtempSync(join(tmpdir(), "r2-p08-"));
  const db = openMailbox(join(root, "control.db"));
  ensureAdapterSchema(db);
  try {
    expect(DEFAULT_WEB_BASE_URL).toBe("http://127.0.0.1:4173");
    expect(resolveDefaultWebBaseUrl()).toContain("4173");

    const built = buildManagerSummaryCardV2({
      config: { appId: "a", appSecret: "s", instanceId: "inst", db, proactiveStateDir: root },
      chatId: "oc_p2p",
    });
    expect(built.deepLinkUrl).toContain("http://127.0.0.1:4173/auth/exchange?ticket=");
    expect(built.deepLinkUrl).not.toContain("/v2/");
    const ticket = decodeURIComponent(built.deepLinkUrl.split("ticket=")[1]!);
    expect(ticket).toContain(".");
    const redeemed = redeemExchangeTicket(db, ticket, Date.now(), { hmacSecret: resolveWebTicketHmacSecret(db) });
    expect(redeemed.ok).toBe(true);
    if (redeemed.ok) expect(redeemed.targetPath).toBe("/");

    const groupSends: Array<{ card: Record<string, unknown>; fallback: string }> = [];
    const privateSends: Array<{ openId: string; card: Record<string, unknown> }> = [];
    const msg = {
      messageId: "om_grp_1",
      chatId: "oc_group_1",
      chatType: "group",
      senderId: "ou_owner",
      content: "/manager",
      createTime: String(Date.now()),
      mentionedBot: true,
      raw: {},
    } as any;

    await handleFeishuV2MechanicalCommand({
      instanceId: "inst",
      config: { appId: "a", appSecret: "s", instanceId: "inst", db, proactiveStateDir: root },
      command: "manager",
      message: msg,
      chatId: "oc_group_1",
      tenantId: "t1",
      eventId: "evt_mgr_1",
      sendCard: async (_addr, _reply, card, fallback) => { groupSends.push({ card, fallback }); },
      sendPrivateCard: async (openId, card) => { privateSends.push({ openId, card }); return true; },
    });

    expect(privateSends).toHaveLength(1);
    expect(JSON.stringify(privateSends[0]!.card)).toContain("/auth/exchange?ticket=");
    expect(groupSends).toHaveLength(1);
    expect(JSON.stringify(groupSends[0]!.card)).not.toContain("ticket=");
    expect(groupSends[0]!.fallback).not.toContain("ticket=");

    // Duplicate eventId is deduplicated via channel_inbound
    await handleFeishuV2MechanicalCommand({
      instanceId: "inst",
      config: { appId: "a", appSecret: "s", instanceId: "inst", db, proactiveStateDir: root },
      command: "manager",
      message: msg,
      chatId: "oc_group_1",
      tenantId: "t1",
      eventId: "evt_mgr_1",
      sendCard: async (_addr, _reply, card, fallback) => { groupSends.push({ card, fallback }); },
      sendPrivateCard: async (openId, card) => { privateSends.push({ openId, card }); return true; },
    });
    expect(groupSends).toHaveLength(1);
    expect(privateSends).toHaveLength(1);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("P0-9: extension/coordinator registers only 6 allowlisted tools and CoordinatorBridge guards /personal_*", async () => {
  const prevEndpoint = process.env.OVERLOAD_COORDINATOR_ENDPOINT;
  const prevToken = process.env.OVERLOAD_COORDINATOR_TOKEN;
  const prevWork = process.env.OVERLOAD_COORDINATOR_WORK_ID;
  process.env.OVERLOAD_COORDINATOR_ENDPOINT = "http://127.0.0.1:1";
  process.env.OVERLOAD_COORDINATOR_TOKEN = "tok";
  process.env.OVERLOAD_COORDINATOR_WORK_ID = "w1";
  const registered: string[] = [];
  let activeTools: string[] = [];
  let onSessionStart: (() => void) | undefined;
  try {
    coordinatorExtension({
      registerTool: (tool) => registered.push(tool.name),
      setActiveTools: (names) => { activeTools = names; },
      getAllTools: () => [
        { name: "bash" },
        { name: "read" },
        { name: "grep" },
        { name: "coordinator_dispatch" },
        ...COORDINATOR_TOOL_ALLOWLIST.map((name) => ({ name })),
      ],
      on: (event, handler) => {
        if (event === "session_start") onSessionStart = () => handler({});
      },
    });
    expect(registered).toEqual([...COORDINATOR_TOOL_ALLOWLIST]);
    onSessionStart?.();
    expect(activeTools).toEqual([...COORDINATOR_TOOL_ALLOWLIST]);
    expect(activeTools).not.toContain("bash");
    expect(activeTools).not.toContain("read");
    expect(activeTools).not.toContain("coordinator_dispatch");
  } finally {
    if (prevEndpoint === undefined) delete process.env.OVERLOAD_COORDINATOR_ENDPOINT; else process.env.OVERLOAD_COORDINATOR_ENDPOINT = prevEndpoint;
    if (prevToken === undefined) delete process.env.OVERLOAD_COORDINATOR_TOKEN; else process.env.OVERLOAD_COORDINATOR_TOKEN = prevToken;
    if (prevWork === undefined) delete process.env.OVERLOAD_COORDINATOR_WORK_ID; else process.env.OVERLOAD_COORDINATOR_WORK_ID = prevWork;
  }

  const root = mkdtempSync(join(tmpdir(), "r2-p09-bridge-"));
  const db = openMailbox(join(root, "control.db"));
  const orch = openStore(join(root, "orch.db"));
  ensureAdapterSchema(db);
  const bridge = new CoordinatorBridge(db, orch, root);
  try {
    const work = createWork(db, {
      title: "Guard test",
      source: "test",
      contract: {
        objective: "verify",
        acceptance: [{ id: "a", kind: "check", description: "ok" }],
        non_goals: [],
        scope: { cwd: root },
        budget: {},
        stop_conditions: [],
        decision_owner: "owner",
      },
    });
    const accepted = acceptMessage(
      db,
      {
        kind: "message",
        eventId: "e1",
        identity: { instanceId: "i", tenantId: "t", userId: "owner" },
        address: { instanceId: "i", tenantId: "t", chatId: "c" },
        messageId: "m1",
        text: "go",
        receivedAt: Date.now(),
      },
      "owner",
    );
    const conv = db.query("SELECT * FROM conversations WHERE id=?").get(accepted.conversationId) as Conversation;
    bridge.start(0);
    const binding = bridge.bind(conv, { runtimeKind: "pi", sessionId: "s1", ownerId: conv.id, cwd: root }, work.work_id);
    const bypassAttempt = await bridge.handle(
      new Request(`${binding.endpoint}/personal_memory`, {
        method: "POST",
        headers: { authorization: `Bearer ${binding.token}` },
        body: JSON.stringify({ work_id: work.work_id, action: "list" }),
      }),
    );
    expect(bypassAttempt.status).toBe(403);
    const okStatus = await bridge.handle(
      new Request(`${binding.endpoint}/query_topic_status`, {
        method: "POST",
        headers: { authorization: `Bearer ${binding.token}` },
        body: JSON.stringify({ work_id: work.work_id }),
      }),
    );
    expect(okStatus.status).toBe(200);
  } finally {
    bridge.stop();
    db.close();
    orch.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1-5 & P2: security gate normalizes answers, uses CardKit update, catches errors; ambient signal uses valid coverage", async () => {
  expect(normalizeSecurityGateAnswer("approve", "once")).toBe("approve");
  expect(normalizeSecurityGateAnswer("approve", "always")).toBe("always");
  expect(normalizeSecurityGateAnswer("approve", "full_access")).toBe("full_access");
  expect(normalizeSecurityGateAnswer("reject")).toBe("deny");

  const root = mkdtempSync(join(tmpdir(), "r2-p15-"));
  const db = openMailbox(join(root, "control.db"));
  const authFile = join(root, "auth.json");
  const prevAuth = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
  process.env.OVERLOAD_CHANNEL_AUTH_FILE = authFile;
  writeFileSync(
    authFile,
    JSON.stringify([{ appId: "app1", instanceId: "inst1", tenantId: "t1", userId: "ou_owner", chatId: "oc_1", ownerId: "ou_owner", role: "owner" }]),
  );

  try {
    // P2: coverage must be "partial"
    const ambient = recordFeishuAmbientOrVipSignal({
      config: { appId: "app1", appSecret: "sec", instanceId: "inst1", db, proactiveStateDir: root },
      message: { messageId: "om_amb_1", chatId: "oc_1", chatType: "group", senderId: "ou_other", content: "hi", createTime: String(Date.now()), mentionedBot: false, raw: {} } as any,
      chatId: "oc_1",
      chatMode: "group",
      kind: "ambient_observe",
      text: "hello ambient",
    });
    expect(ambient.persisted).toBe(true);
    const health = db.query("SELECT coverage FROM proactive_source_health WHERE source='feishu'").get() as { coverage: string };
    expect(health.coverage).toBe("partial");

    // P1-1: real triage convergence
    const store = new ProactiveStore(root, { db });
    new SignalTriageRuleStore(db).addRule({ source: "feishu", matchKind: "keyword", pattern: "hello ambient", effect: "mute", createdBy: "ou_owner" });
    const converged = runProactiveTriageConvergence(store, { chatId: "oc_1", actorId: "ou_owner" });
    expect(converged.mutedCount).toBe(1);

    // P1-5: CardKit update used for CardKit cardId & accept() error caught
    let cardkitUpdated = 0;
    let patched = 0;
    const fakeClient: any = {
      cardkit: { v1: { card: { update: async () => { cardkitUpdated++; return { code: 0 }; } } } },
      im: { v1: { message: { patch: async () => { patched++; return { code: 0 }; } } } },
    };
    const errRes = await handleSecurityGateDecisionCallback({
      instanceId: "inst1",
      config: { appId: "app1", appSecret: "sec", instanceId: "inst1", db, proactiveStateDir: root },
      client: fakeClient,
      accept: async () => { throw new Error("stale_decision"); },
      action: { messageId: "om_card_1", chatId: "oc_1", operator: { openId: "ou_owner" }, action: { tag: "button", value: {} }, raw: {} } as any,
      value: { kind: "security_gate_decision", itemId: "item_1", revision: 1, answer: "approve", grantScope: "once", cardId: "card_entity_1" },
      identity: { eventId: "ev_sg_1", tenantId: "t1" },
    });
    expect(errRes.toast?.type).toBe("warning");
    expect(cardkitUpdated).toBe(0);

    let acceptedAnswer = "";
    const okRes = await handleSecurityGateDecisionCallback({
      instanceId: "inst1",
      config: { appId: "app1", appSecret: "sec", instanceId: "inst1", db, proactiveStateDir: root },
      client: fakeClient,
      accept: async (evt) => { if (evt.kind === "decision") acceptedAnswer = evt.answer; },
      action: { messageId: "om_card_1", chatId: "oc_1", operator: { openId: "ou_owner" }, action: { tag: "button", value: {} }, raw: {} } as any,
      value: { kind: "security_gate_decision", itemId: "item_1", revision: 1, answer: "approve", grantScope: "once", cardId: "card_entity_1" },
      identity: { eventId: "ev_sg_2", tenantId: "t1" },
    });
    expect(acceptedAnswer).toBe("approve");
    expect(okRes.toast?.type).toBe("success");
    expect(cardkitUpdated).toBe(1);
    expect(patched).toBe(0);

    // P1-5: cross-owner recall is rejected (no ownerId: operatorId bypass)
    const work = createWork(db, {
      title: "Other owner work",
      source: "test",
      contract: { objective: "x", acceptance: [{ id: "check-1", kind: "check", description: "ok" }], non_goals: [], scope: { cwd: root }, budget: {}, stop_conditions: [], decision_owner: "ou_someone_else" },
    });
    upsertAttention(db, {
      item_id: "appr_other",
      work_id: work.work_id,
      state: "open",
      effect_state: "not_started",
      urgency: "now",
      conclusion: "test",
      trigger: "test",
      impact: "test",
      recommendation: null,
      options: ["approve"],
      owner: "ou_someone_else",
      expires_at: null,
      source_link: null,
      approval_id: "appr_other",
      consumer_owner: "proactive",
      contract_revision: work.revision,
      decision_mode: "human_only",
      evidence: {},
    });
    recordExternalMessageReceipt(db, {
      consumerOwner: "proactive",
      approvalId: "appr_other",
      externalMessageId: "om_ext_other",
    });
    recordOutboundMessage(db, {
      messageId: "om_ext_other",
      chatId: "oc_1",
      cardKind: "action_message",
    });
    let recalled = false;
    const recallRes = await handleRevokeExternalMessageCallback({
      instanceId: "inst1",
      config: {
        appId: "app1",
        appSecret: "sec",
        instanceId: "inst1",
        db,
        proactiveStateDir: root,
        recallTransport: async () => { recalled = true; return { ok: true }; },
      },
      client: fakeClient,
      action: { messageId: "om_card_2", chatId: "oc_1", operator: { openId: "ou_owner" }, action: { tag: "button", value: {} }, raw: {} } as any,
      value: { kind: "revoke_external_message", externalMessageId: "om_ext_other", approvalId: "appr_other" },
      identity: { eventId: "ev_rec_1", tenantId: "t1" },
    });
    expect(recalled).toBe(false);
    expect(recallRes.toast?.type).toBe("warning");
  } finally {
    if (prevAuth === undefined) delete process.env.OVERLOAD_CHANNEL_AUTH_FILE; else process.env.OVERLOAD_CHANNEL_AUTH_FILE = prevAuth;
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1-6: reconcileOutcomeReturnPathsOp replies in-thread, delivers to Owner P2P without prior conversation, and signs tickets with HMAC", async () => {
  const root = mkdtempSync(join(tmpdir(), "r2-p16-"));
  const db = openMailbox(join(root, "control.db"));
  const sent: ChannelMessage[] = [];
  const channel: ChannelAdapter = {
    kind: "feishu",
    instanceId: "feishu-main",
    capabilities: { update: true, actions: true },
    async start() {},
    async stop() {},
    async send(message) {
      sent.push(message);
      return { state: "sent", messageId: `om_out_${sent.length}` };
    },
  };
  try {
    ensureAdapterSchema(db);
    const store = new ProactiveStore(root, { db });
    const topics = new PersonalTopicService(store);
    const started = topics.startTopic({
      title: "Topic A",
      task: "Run check",
      invocationId: "inv_p16",
      feishuRootOmId: "om_topic_a",
      feishuOmtId: "omt_topic_a",
    });
    expect(started.status).toBe("started");
    const taskId = started.status === "started" ? started.taskId : "";

    // Insert Topic A AND a newer Topic B in the same group chat (to prove no cross-topic hijack)
    db.run(
      "INSERT INTO conversations(id,binding_key,address,owner_id,created_at) VALUES(?,?,?,?,?)",
      ["conv_a", "bind_a", JSON.stringify({ instanceId: "feishu-main", tenantId: "t1", chatId: "oc_group", rootMessageId: "om_topic_a", threadId: "omt_topic_a" }), "owner", 1_700_000_000_000],
    );
    db.run(
      "INSERT INTO conversations(id,binding_key,address,owner_id,created_at) VALUES(?,?,?,?,?)",
      ["conv_b", "bind_b", JSON.stringify({ instanceId: "feishu-main", tenantId: "t1", chatId: "oc_group", rootMessageId: "om_topic_b", threadId: "omt_topic_b" }), "owner", 1_700_000_001_000],
    );
    store.updateTask(taskId, {
      status: "done",
      artifact: { summary: "Done", details: "Done", recommendations: [], createdAt: "2026-12-03T01:00:00.000Z" },
    });

    await reconcileOutcomeReturnPathsOp({
      db,
      proactiveStateDir: root,
      channels: [channel],
      ownerDmAddress: () => ({ instanceId: "feishu-main", tenantId: "t1", chatId: "oc_owner_p2p_never_seen" }),
      nowMs: 1_700_000_005_000,
    });

    expect(sent).toHaveLength(2);
    // Leg 1: in-thread reply to Topic A (NOT Topic B!)
    expect(sent[0]!.address.chatId).toBe("oc_group");
    expect(sent[0]!.address.rootMessageId).toBe("om_topic_a");
    expect(sent[0]!.replyTo).toBe("om_topic_a");
    // Leg 2: Owner P2P even though oc_owner_p2p_never_seen has no conversations row, and no rootMessageId
    expect(sent[1]!.address.chatId).toBe("oc_owner_p2p_never_seen");
    expect(sent[1]!.address.rootMessageId).toBeUndefined();
    // Default port 4173 & HMAC signed ticket (nonce.mac)
    const serialized = JSON.stringify(sent[1]!.card);
    expect(serialized).toContain("http://127.0.0.1:4173/auth/exchange?ticket=");
    const match = /\/auth\/exchange\?ticket=([^"&\s]+)/.exec(serialized);
    expect(match).not.toBeNull();
    expect(decodeURIComponent(match![1]!)).toContain(".");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1-1: daemon onFocusCardPatch handler patches bound Feishu card in place", async () => {
  const root = mkdtempSync(join(tmpdir(), "r2-focus-patch-"));
  const db = openMailbox(join(root, "control.db"));
  ensureAdapterSchema(db);
  const sent: ChannelMessage[] = [];
  const fakeChannel: ChannelAdapter = {
    kind: "feishu",
    instanceId: "feishu-main",
    capabilities: { update: true, actions: true },
    async start() {},
    async stop() {},
    async send(msg) {
      sent.push(msg);
      return { state: "sent", messageId: msg.replaceMessageId ?? "om_patched" };
    },
  };
  try {
    db.run(
      "INSERT INTO conversations(id,binding_key,address,owner_id,created_at) VALUES(?,?,?,?,?)",
      [
        "conv_fp",
        "bind_fp",
        JSON.stringify({ instanceId: "feishu-main", tenantId: "t1", chatId: "oc_fp" }),
        "owner",
        1_700_000_000_000,
      ],
    );
    const handler = createDaemonFocusCardPatchHandler({
      getDb: () => db,
      getChannel: () => fakeChannel,
    });
    await handler({
      itemId: "item_fp_1",
      revision: 2,
      decision: "approve",
      state: "resolved",
      actor: "web-operator",
      conversationId: "conv_fp",
      messageId: "om_orig_card",
      cardId: "card_entity_fp",
      cardSequence: 3,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.replaceMessageId).toBe("om_orig_card");
    expect(sent[0]!.replaceCardId).toBe("card_entity_fp");
    expect(sent[0]!.replaceCardSequence).toBe(2);
    expect((sent[0]!.card as { schema?: string } | undefined)?.schema).toBe("2.0");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

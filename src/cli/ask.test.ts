import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveMissingFormActionValue,
  resolveStoredCardContent,
  tryAnswerCliAskByQuote,
} from "../adapters/feishu-cli-ask";
import { extractFormValue } from "../adapters/feishu-forms";
import { buildOutboundDecisionCardV2 } from "../adapters/feishu-v2-ops";
import { ensureAdapterSchema } from "../adapters/store";
import type { ChannelAdapter, ChannelAddress, ChannelMessage, DeliveryReceipt } from "../adapters/types";
import { getAttention } from "../control/store";
import { openMailbox, writeHumanAnswer } from "../decision-bot/mailbox";
import {
  DEFAULT_SESSION_TTL_MS,
  parseAskCliArgs,
  parseAskDurationMs,
  runAskCore,
  type CliAskResolvedTarget,
} from "./ask";

const tempDirs: string[] = [];

function createTempDb(): { db: Database; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "overload-ask-test-"));
  tempDirs.push(dir);
  const db = openMailbox(join(dir, "control.db"));
  ensureAdapterSchema(db);
  return { db, dir };
}

function createFakeChannel(instanceId = "inst-1") {
  const sent: ChannelMessage[] = [];
  let seq = 0;
  const channel: ChannelAdapter = {
    kind: "feishu",
    instanceId,
    capabilities: { update: true, actions: true, streamingProgress: false },
    async start() {},
    async stop() {},
    async send(message: ChannelMessage): Promise<DeliveryReceipt> {
      const { allocateSequence: _fn, ...cloneable } = message;
      sent.push(structuredClone(cloneable));
      if (message.replaceMessageId) {
        return {
          state: "sent",
          messageId: message.replaceMessageId,
          cardId: message.replaceCardId ?? `card_${message.replaceMessageId}`,
          cardSequence: (message.replaceCardSequence ?? 0) + 1,
        };
      }
      seq += 1;
      return {
        state: "sent",
        messageId: `om_ask_${seq}`,
        cardId: `card_${seq}`,
        cardSequence: 0,
      };
    },
  };
  return { channel, sent };
}

const DEFAULT_TARGET: CliAskResolvedTarget = {
  appId: "cli_test_app",
  appSecret: "sec_test",
  owner: "ou_owner_1",
  address: {
    instanceId: "inst-1",
    tenantId: "tenant-1",
    chatId: "oc_dm_owner",
  },
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("overload ask CLI arg & duration parsing", () => {
  test("parses durations and flags cleanly", () => {
    expect(parseAskDurationMs("30s")).toBe(30_000);
    expect(parseAskDurationMs("10m")).toBe(600_000);
    expect(parseAskDurationMs("2h")).toBe(7_200_000);
    expect(() => parseAskDurationMs("abc")).toThrow();
    expect(() => parseAskDurationMs("100ms")).toThrow();

    const parsed = parseAskCliArgs([
      "-p",
      "发不发版？",
      "--session",
      "rel-1",
      "--options",
      "发,暂缓",
      "--option",
      "先压测",
      "--timeout",
      "5m",
      "--json",
      "--replace",
      "--raw",
    ]);
    expect(parsed.prompt).toBe("发不发版？");
    expect(parsed.session).toBe("rel-1");
    expect(parsed.options).toEqual(["发", "暂缓", "先压测"]);
    expect(parsed.timeoutMs).toBe(300_000);
    expect(parsed.json).toBe(true);
    expect(parsed.replace).toBe(true);
    expect(parsed.raw).toBe(true);
  });
});

describe("overload ask core & session re-entry", () => {
  test("freeform ask sends form card, waits for human answer, resolves attention and patches card", async () => {
    const { db } = createTempDb();
    const { channel, sent } = createFakeChannel();
    let now = 1_700_000_000_000;

    try {
      const result = await runAskCore(
        {
          prompt: "线上 Redis 内存到 90%，扩容还是清 key？",
          context: "cluster=prod-a, used=91%",
          session: "redis-incident",
          from: "ops-script",
          raw: true,
          timeoutMs: 60_000,
          pollIntervalMs: 10,
        },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
          sleep: async () => {
            now += 100;
            // Simulate Feishu form submit arriving via daemon after card is sent.
            const item = getAttention(db, "cli-ask:redis-incident:t1")!;
            const tv = String(item.evidence.target_version);
            const wrote = writeHumanAnswer(
              db,
              "extension",
              "cli-ask:redis-incident:t1",
              "先清理过期 key，同时准备扩容工单",
              DEFAULT_TARGET.owner,
              now,
              tv,
            );
            expect(wrote.ok).toBe(true);
          },
        },
      );

      expect(result.status).toBe("answered");
      if (result.status !== "answered") throw new Error("expected answered");
      expect(result.exitCode).toBe(0);
      expect(result.session).toBe("redis-incident");
      expect(result.turn).toBe(1);
      expect(result.answer).toBe("先清理过期 key，同时准备扩容工单");
      expect(result.messageId).toBe("om_ask_1");
      expect(result.rootMessageId).toBe("om_ask_1");
      expect(result.reattached).toBe(false);

      // 1 initial send + 1 terminal card patch.
      expect(sent).toHaveLength(2);
      expect(sent[0]!.decision?.requestMethod).toBe("input");
      expect(sent[0]!.decision?.detail).toContain("cluster=prod-a");
      expect(sent[0]!.decision?.detail).toContain("ops-script");
      const v2Card = buildOutboundDecisionCardV2(sent[0]!);
      expect(v2Card).not.toBeNull();
      expect(JSON.stringify(v2Card)).toContain("ask_form_submit");
      const formEl = ((v2Card as { body: { elements: Array<{ tag: string; elements?: Array<Record<string, unknown>> }> } }).body.elements).find((el) => el.tag === "form");
      const submitBtn = formEl?.elements?.find((el) => el.tag === "button");
      expect(Array.isArray(submitBtn?.behaviors)).toBe(true);
      expect((submitBtn?.behaviors as Array<{ type: string; value?: { kind?: string } }>)[0]?.type).toBe("callback");
      expect((submitBtn?.behaviors as Array<{ type: string; value?: { kind?: string } }>)[0]?.value?.kind).toBe("ask_form_submit");

      // Terminal patch replaces om_ask_1, preserves full original prompt/context, and appends answer below divider.
      expect(sent[1]!.replaceMessageId).toBe("om_ask_1");
      expect(sent[1]!.terminal).toBe(true);
      expect(sent[1]!.decision?.state).toBe("先清理过期 key，同时准备扩容工单");
      const terminalFormCard = buildOutboundDecisionCardV2(sent[1]!);
      expect(terminalFormCard).not.toBeNull();
      const terminalFormJson = JSON.stringify(terminalFormCard);
      expect(terminalFormJson).toContain("线上 Redis 内存到 90%");
      expect(terminalFormJson).toContain("cluster=prod-a");
      expect(terminalFormJson).toContain("ops-script");
      expect(terminalFormJson).toContain("先清理过期 key，同时准备扩容工单");
      // Original input box and submit button stay in place, pre-filled and disabled!
      expect(terminalFormJson).toContain('"tag":"input"');
      expect(terminalFormJson).toContain('"disabled":true');
      expect(terminalFormJson).toContain('"default_value":"先清理过期 key，同时准备扩容工单"');
      expect(terminalFormJson).toContain('"tag":"hr"');

      // Single-turn result also exposes 24h sessionExpiresAt.
      expect(result.sessionExpiresAt).toBeGreaterThanOrEqual(now + DEFAULT_SESSION_TTL_MS);

      const finalItem = getAttention(db, "cli-ask:redis-incident:t1")!;
      expect(finalItem.state).toBe("resolved");
      expect(finalItem.effect_state).toBe("succeeded");
    } finally {
      db.close();
    }
  });

  test("options ask renders inline choice card without leaking __freeform__ and supports multi-turn session threading", async () => {
    const { db } = createTempDb();
    const { channel, sent } = createFakeChannel();
    let now = 1_700_000_000_000;

    try {
      // Turn 1
      const turn1 = await runAskCore(
        {
          prompt: "第一步：发布到哪个环境？",
          session: "deploy-v2",
          options: ["staging", "prod"],
          timeoutMs: 60_000,
          pollIntervalMs: 10,
        },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
          sleep: async () => {
            now += 100;
            const item = getAttention(db, "cli-ask:deploy-v2:t1")!;
            writeHumanAnswer(
              db,
              "extension",
              item.item_id,
              "staging",
              DEFAULT_TARGET.owner,
              now,
              String(item.evidence.target_version),
            );
          },
        },
      );
      expect(turn1.status).toBe("answered");
      if (turn1.status !== "answered") throw new Error("expected turn1 answered");
      expect(turn1.answer).toBe("staging");
      expect(sent[0]!.decision?.requestMethod).toBe("select");
      expect(sent[0]!.decision?.options).toEqual(["staging", "prod"]);
      expect(sent[0]!.address.rootMessageId).toBeUndefined();

      // Terminal choice card keeps original buttons in disabled state with selected button highlighted!
      const turn1Terminal = sent.find((m) => m.decision?.itemId === "cli-ask:deploy-v2:t1" && Boolean(m.replaceMessageId))!;
      expect(turn1Terminal.decision?.originalOptions).toEqual(["staging", "prod"]);
      const terminalChoiceCard = buildOutboundDecisionCardV2(turn1Terminal);
      expect(terminalChoiceCard).not.toBeNull();
      const terminalChoiceJson = JSON.stringify(terminalChoiceCard);
      expect(terminalChoiceJson).toContain("第一步：发布到哪个环境？");
      expect(terminalChoiceJson).toContain('"tag":"button"');
      expect(terminalChoiceJson).toContain('"disabled":true');
      expect(terminalChoiceJson).toContain("✓ staging");
      expect(terminalChoiceJson).toContain('"content":"prod"');
      expect(terminalChoiceJson).toContain('"tag":"hr"');

      // Optimistic callback helper also restores full original title, prompt, and options from DB.
      const stored = resolveStoredCardContent(db, "cli-ask:deploy-v2:t1", {
        title: "fallback",
        prompt: "fallback",
        options: ["staging"],
      });
      expect(stored.title).toBe("第一步：发布到哪个环境？");
      expect(stored.prompt).toContain("deploy-v2 #1");
      expect(stored.options).toEqual(["staging", "prod"]);

      // Turn 2 in the SAME session threads under Turn 1's rootMessageId!
      now += 1_000;
      const turn2 = await runAskCore(
        {
          prompt: "第二步：确认回滚窗口（分钟）",
          session: "deploy-v2",
          raw: true,
          timeoutMs: 60_000,
          pollIntervalMs: 10,
        },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
          sleep: async () => {
            now += 100;
            const item = getAttention(db, "cli-ask:deploy-v2:t2")!;
            writeHumanAnswer(
              db,
              "extension",
              item.item_id,
              "30 分钟",
              DEFAULT_TARGET.owner,
              now,
              String(item.evidence.target_version),
            );
          },
        },
      );

      expect(turn2.status).toBe("answered");
      if (turn2.status !== "answered") throw new Error("expected turn2 answered");
      expect(turn2.turn).toBe(2);
      expect(turn2.answer).toBe("30 分钟");
      expect(turn2.messageId).toBe("om_ask_2");
      expect(turn2.rootMessageId).toBe("om_ask_1");

      // Turn 2's outbound message carries rootMessageId = om_ask_1 to reply in-thread.
      const turn2Send = sent.find((m) => m.decision?.itemId === "cli-ask:deploy-v2:t2" && !m.replaceMessageId)!;
      expect(turn2Send.address.rootMessageId).toBe("om_ask_1");
    } finally {
      db.close();
    }
  });

  test("session re-entry re-attaches without duplicate cards, retrieves pre-answered replies, and enforces --replace on conflict", async () => {
    const { db } = createTempDb();
    const { channel, sent } = createFakeChannel();
    let now = 1_700_000_000_000;

    try {
      // 1) Dispatch with --no-wait
      const dispatched = await runAskCore(
        {
          prompt: "确认开启灰度？",
          session: "canary-1",
          options: ["开启", "暂缓"],
          noWait: true,
          timeoutMs: 60_000,
        },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
        },
      );
      expect(dispatched.status).toBe("waiting");
      expect(sent).toHaveLength(1);

      // 2) Different prompt while open -> fails fast without --replace
      await expect(
        runAskCore(
          {
            prompt: "换一个完全不同的问题",
            session: "canary-1",
            timeoutMs: 60_000,
          },
          {
            db,
            channel,
            resolveTarget: () => DEFAULT_TARGET,
            isDaemonRunning: () => true,
            now: () => now,
          },
        ),
      ).rejects.toThrow(/already has an open ask/);

      // 3) Human answers while CLI is detached
      now += 500;
      const openItem = getAttention(db, "cli-ask:canary-1:t1")!;
      writeHumanAnswer(
        db,
        "extension",
        openItem.item_id,
        "开启",
        DEFAULT_TARGET.owner,
        now,
        String(openItem.evidence.target_version),
      );

      // 4) Re-enter with same session (no -p) -> picks up answer immediately without sending a new card!
      const reentered = await runAskCore(
        {
          session: "canary-1",
          timeoutMs: 60_000,
        },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
        },
      );
      expect(reentered.status).toBe("answered");
      if (reentered.status !== "answered") throw new Error("expected answered");
      expect(reentered.reattached).toBe(true);
      expect(reentered.answer).toBe("开启");
      // Only 1 initial create + 1 terminal patch (no duplicate create!)
      expect(sent.filter((m) => !m.replaceMessageId)).toHaveLength(1);

      // 5) Re-enter again after already consumed -> idempotently returns latest answer
      const reenteredAgain = await runAskCore(
        {
          session: "canary-1",
          timeoutMs: 60_000,
        },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
        },
      );
      expect(reenteredAgain.status).toBe("answered");
      if (reenteredAgain.status !== "answered") throw new Error("expected answered");
      expect(reenteredAgain.answer).toBe("开启");
      expect(reenteredAgain.reattached).toBe(true);

      // 6) Start Turn 2 with --no-wait, then --replace it with Turn 3
      now += 1_000;
      await runAskCore(
        { prompt: "旧问题", session: "canary-1", noWait: true, raw: true, timeoutMs: 60_000 },
        { db, channel, resolveTarget: () => DEFAULT_TARGET, isDaemonRunning: () => true, now: () => now },
      );
      now += 1_000;
      const replaced = await runAskCore(
        { prompt: "新问题", session: "canary-1", replace: true, noWait: true, raw: true, timeoutMs: 60_000 },
        { db, channel, resolveTarget: () => DEFAULT_TARGET, isDaemonRunning: () => true, now: () => now },
      );
      expect(replaced.status).toBe("waiting");
      expect(replaced.turn).toBe(3);
      expect(getAttention(db, "cli-ask:canary-1:t2")?.state).toBe("superseded");
    } finally {
      db.close();
    }
  });

  test("timeout and abort cancel cleanly close target, supersede attention, and patch card", async () => {
    const { db } = createTempDb();
    const { channel, sent } = createFakeChannel();
    let now = 1_700_000_000_000;

    try {
      const timedOut = await runAskCore(
        {
          prompt: "超时测试",
          session: "timeout-1",
          raw: true,
          timeoutMs: 5_000,
          pollIntervalMs: 10,
        },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
          sleep: async () => {
            now += 6_000;
          },
        },
      );
      expect(timedOut.status).toBe("timeout");
      expect(timedOut.exitCode).toBe(124);
      expect(getAttention(db, "cli-ask:timeout-1:t1")?.state).toBe("superseded");
      expect(sent[1]?.decision?.state).toBe("已超时");

      // Abort (Ctrl-C)
      const controller = new AbortController();
      const cancelled = await runAskCore(
        {
          prompt: "取消测试",
          session: "cancel-1",
          raw: true,
          timeoutMs: 60_000,
          pollIntervalMs: 10,
        },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
          signal: controller.signal,
          sleep: async () => {
            controller.abort();
          },
        },
      );
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.exitCode).toBe(130);
      expect(getAttention(db, "cli-ask:cancel-1:t1")?.state).toBe("superseded");
      expect(sent[sent.length - 1]?.decision?.state).toBe("已取消");
    } finally {
      db.close();
    }
  });

  test("re-entering a nonexistent session without -p fails without creating a phantom work", async () => {
    const { db } = createTempDb();
    const { channel } = createFakeChannel();
    try {
      await expect(
        runAskCore(
          { session: "does-not-exist" },
          {
            db,
            channel,
            resolveTarget: () => DEFAULT_TARGET,
            isDaemonRunning: () => true,
          },
        ),
      ).rejects.toThrow(/has no open or answered ask/i);
      const count = (
        db.query("SELECT COUNT(*) n FROM control_works WHERE source='cli_ask'").get() as { n: number }
      ).n;
      expect(count).toBe(0);
    } finally {
      db.close();
    }
  });

  test("fails fast when Feishu daemon is not running unless --no-daemon-check", async () => {
    const { db } = createTempDb();
    const { channel, sent } = createFakeChannel();
    try {
      await expect(
        runAskCore(
          { prompt: "测试", session: "offline-1" },
          {
            db,
            channel,
            resolveTarget: () => DEFAULT_TARGET,
            isDaemonRunning: () => false,
          },
        ),
      ).rejects.toThrow(/Feishu daemon.*not running/i);
      expect(sent).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("quote-reply interception resolves open cli-ask card directly and ignores unauthorized or stale replies safely", async () => {
    const { db, dir } = createTempDb();
    const { channel } = createFakeChannel();
    let now = 1_700_000_000_000;
    const isolatedFeishuConfig = {
      appId: DEFAULT_TARGET.appId,
      appSecret: DEFAULT_TARGET.appSecret,
      instanceId: DEFAULT_TARGET.address.instanceId,
      db,
      oauthConfigOptions: { stateDir: dir },
    };

    try {
      const dispatched = await runAskCore(
        {
          prompt: "请给一段详细方案说明",
          session: "quote-1",
          options: ["方案A", "方案B"],
          noWait: true,
          timeoutMs: 60_000,
        },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
        },
      );
      expect(dispatched.status).toBe("waiting");
      const msgId = dispatched.messageId!;

      // Non-owner quote reply is ignored (not intercepted as valid answer).
      const unauth = tryAnswerCliAskByQuote({
        db,
        config: isolatedFeishuConfig,
        instanceId: DEFAULT_TARGET.address.instanceId,
        tenantId: DEFAULT_TARGET.address.tenantId,
        chatId: DEFAULT_TARGET.address.chatId,
        senderOpenId: "ou_stranger",
        parentMessageId: msgId,
        text: "我是路人",
        receivedAtMs: now + 100,
      });
      expect(unauth.kind).toBe("none");

      // Owner quote-reply with custom freeform text succeeds even on an --options ask!
      const answered = tryAnswerCliAskByQuote({
        db,
        config: isolatedFeishuConfig,
        instanceId: DEFAULT_TARGET.address.instanceId,
        tenantId: DEFAULT_TARGET.address.tenantId,
        chatId: DEFAULT_TARGET.address.chatId,
        senderOpenId: DEFAULT_TARGET.owner,
        parentMessageId: msgId,
        text: "用方案A，但把超时调到 30 秒",
        receivedAtMs: now + 200,
      });
      expect(answered).toEqual({ kind: "answered", itemId: "cli-ask:quote-1:t1" });

      // CLI re-enters and consumes the quote-replied answer!
      const consumed = await runAskCore(
        { session: "quote-1", timeoutMs: 60_000 },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now + 300,
        },
      );
      expect(consumed.status).toBe("answered");
      if (consumed.status !== "answered") throw new Error("expected answered");
      expect(consumed.answer).toBe("用方案A，但把超时调到 30 秒");

      // Another direct quote-reply to the now-resolved card returns stale (so it won't wake pi).
      const stale = tryAnswerCliAskByQuote({
        db,
        config: isolatedFeishuConfig,
        instanceId: DEFAULT_TARGET.address.instanceId,
        tenantId: DEFAULT_TARGET.address.tenantId,
        chatId: DEFAULT_TARGET.address.chatId,
        senderOpenId: DEFAULT_TARGET.owner,
        parentMessageId: msgId,
        text: "再补一句",
        receivedAtMs: now + 500,
      });
      expect(stale.kind).toBe("stale");
    } finally {
      db.close();
    }
  });

  test("recovers form submit and inline input Enter callbacks when Feishu omits action.value", async () => {
    const { db } = createTempDb();
    const { channel } = createFakeChannel();
    const now = 1_700_000_000_000;
    try {
      const dispatched = await runAskCore(
        {
          prompt: "确认回滚窗口（分钟）",
          session: "form-fallback-1",
          noWait: true,
          raw: true,
          timeoutMs: 60_000,
        },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
        },
      );
      expect(dispatched.status).toBe("waiting");
      const msgId = dispatched.messageId!;

      // Case 1: Feishu form_value present, action.value undefined (legacy form card without behaviors)
      const recoveredForm = resolveMissingFormActionValue(db, {
        messageId: msgId,
        chatId: DEFAULT_TARGET.address.chatId,
        operator: { openId: DEFAULT_TARGET.owner },
        action: { tag: "button", value: undefined as never },
        raw: { event: { action: { tag: "button", form_value: { answer: "30" } } } },
      });
      expect(recoveredForm?.kind).toBe("ask_form_submit");
      expect(recoveredForm?.itemId).toBe("cli-ask:form-fallback-1:t1");
      expect(typeof recoveredForm?.materialFingerprint).toBe("string");

      // Case 2: Pressing Enter inside <input> sends input_value without form_value
      const inputRaw = { event: { action: { tag: "input", input_value: "45" } } };
      expect(extractFormValue(inputRaw)).toEqual({ answer: "45" });
      const recoveredInput = resolveMissingFormActionValue(db, {
        messageId: msgId,
        chatId: DEFAULT_TARGET.address.chatId,
        operator: { openId: DEFAULT_TARGET.owner },
        action: { tag: "input", value: undefined as never },
        raw: inputRaw,
      });
      expect(recoveredInput?.kind).toBe("ask_form_submit");
      expect(recoveredInput?.itemId).toBe("cli-ask:form-fallback-1:t1");
    } finally {
      db.close();
    }
  });

  test("single-turn ask without --session returns a reusable session valid for 24h and expires after 24h", async () => {
    const { db } = createTempDb();
    const { channel, sent } = createFakeChannel();
    let now = 1_700_000_000_000;

    try {
      // Turn 1 without --session
      const turn1 = await runAskCore(
        { prompt: "单轮自由提问", raw: true, timeoutMs: 60_000, pollIntervalMs: 10 },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
          sleep: async () => {
            now += 100;
            const row = db
              .query("SELECT item_id FROM control_attention WHERE item_id LIKE 'cli-ask:%' ORDER BY created_at DESC LIMIT 1")
              .get() as { item_id: string };
            const item = getAttention(db, row.item_id)!;
            writeHumanAnswer(
              db,
              "extension",
              item.item_id,
              "收到",
              DEFAULT_TARGET.owner,
              now,
              String(item.evidence.target_version),
            );
          },
        },
      );
      expect(turn1.status).toBe("answered");
      if (turn1.status !== "answered") throw new Error("expected answered");
      expect(turn1.session).toMatch(/^ask-/);
      expect(turn1.sessionExpiresAt).toBe(now + 1 + DEFAULT_SESSION_TTL_MS);

      // Continue using returned session 23h later -> succeeds in same thread!
      now += 23 * 60 * 60_000;
      const turn2 = await runAskCore(
        { prompt: "23小时后追问", session: turn1.session, noWait: true, raw: true, timeoutMs: 60_000 },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
        },
      );
      expect(turn2.status).toBe("waiting");
      expect(turn2.turn).toBe(2);
      expect(turn2.rootMessageId).toBe(turn1.messageId);
      const t2Msg = sent.find((m) => m.decision?.itemId === turn2.askId && !m.replaceMessageId)!;
      expect(t2Msg.address.rootMessageId).toBe(turn1.messageId);

      // Advance >24h past session TTL (and past turn2's 60s timeout) -> re-entry rejects as expired!
      now += DEFAULT_SESSION_TTL_MS + 10_000;
      await expect(
        runAskCore(
          { prompt: "超时后的追问", session: turn1.session, timeoutMs: 60_000 },
          {
            db,
            channel,
            resolveTarget: () => DEFAULT_TARGET,
            isDaemonRunning: () => true,
            now: () => now,
          },
        ),
      ).rejects.toThrow(/expired.*24h TTL/i);
    } finally {
      db.close();
    }
  });

  test("5+ options render a CardKit 2.0 select_static dropdown form instead of cramming buttons into one row", async () => {
    const { db } = createTempDb();
    const { channel, sent } = createFakeChannel();
    const now = 1_700_000_000_000;

    try {
      const dispatched = await runAskCore(
        {
          prompt: "现在几点了？",
          session: "many-opts-1",
          options: ["1", "2", "3", "4", "5", "6", "7", "8"],
          noWait: true,
          timeoutMs: 60_000,
        },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now,
        },
      );
      expect(dispatched.status).toBe("waiting");
      expect(sent).toHaveLength(1);
      expect(sent[0]!.decision?.formFields).toHaveLength(1);
      expect(sent[0]!.decision?.formFields?.[0]?.kind).toBe("select");
      expect(sent[0]!.decision?.formFields?.[0]?.options).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);

      const v2Card = buildOutboundDecisionCardV2(sent[0]!);
      expect(v2Card).not.toBeNull();
      const cardJson = JSON.stringify(v2Card);
      expect(cardJson).toContain('"tag":"select_static"');
      expect(cardJson).toContain('"kind":"ask_form_submit"');
      expect(cardJson).toContain('"behaviors":[{"type":"callback"');

      // Answer with "5" and verify terminal dropdown card keeps ALL 1-8 options with initial_option="5" & disabled=true!
      const openItem = getAttention(db, "cli-ask:many-opts-1:t1")!;
      writeHumanAnswer(
        db,
        "extension",
        openItem.item_id,
        "5",
        DEFAULT_TARGET.owner,
        now + 100,
        String(openItem.evidence.target_version),
      );
      const answered = await runAskCore(
        { session: "many-opts-1", timeoutMs: 60_000 },
        {
          db,
          channel,
          resolveTarget: () => DEFAULT_TARGET,
          isDaemonRunning: () => true,
          now: () => now + 200,
        },
      );
      expect(answered.status).toBe("answered");
      const terminalDropdown = sent.find((m) => m.decision?.itemId === "cli-ask:many-opts-1:t1" && Boolean(m.replaceMessageId))!;
      const terminalDropdownCard = buildOutboundDecisionCardV2(terminalDropdown);
      expect(terminalDropdownCard).not.toBeNull();
      const tdJson = JSON.stringify(terminalDropdownCard);
      expect(tdJson).toContain('"tag":"select_static"');
      expect(tdJson).toContain('"disabled":true');
      expect(tdJson).toContain('"initial_option":"5"');
      expect(tdJson).toContain('"value":"8"');
      expect(tdJson).toContain('"content":"已提交"');
    } finally {
      db.close();
    }
  });
});

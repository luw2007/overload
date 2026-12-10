import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildOutboundDecisionCardV2 } from "../adapters/feishu-v2-ops";
import { ensureAdapterSchema } from "../adapters/store";
import type { ChannelAdapter, ChannelMessage, DeliveryReceipt } from "../adapters/types";
import { getAttention } from "../control/store";
import { openMailbox, writeHumanAnswer } from "../decision-bot/mailbox";
import { handleV2ApiRoute } from "../web/v2-api-routes";
import { handleAskConfigSubmit, renderGovernanceView } from "../web/static/v2/views/governance.js";
import { runAskCore, type CliAskResolvedTarget } from "./ask";
import {
  DEFAULT_ASK_MODEL_TIMEOUT_MS,
  composeAskCardWithModel,
  loadAskModelConfig,
  parseComposedAskOutput,
  saveAskModelConfig,
} from "./ask-composer";

const tempDirs: string[] = [];
const OPERATOR_TOKEN = "test-ask-governance-token-123456";
const ORIGIN = "http://127.0.0.1:4173";

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "overload-ask-composer-"));
  tempDirs.push(dir);
  return dir;
}

function createFakeChannel() {
  const sent: ChannelMessage[] = [];
  let seq = 0;
  const channel: ChannelAdapter = {
    kind: "feishu",
    instanceId: "inst-1",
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
      return { state: "sent", messageId: `om_cmp_${seq}`, cardId: `card_${seq}`, cardSequence: 0 };
    },
  };
  return { channel, sent };
}

const TARGET: CliAskResolvedTarget = {
  appId: "cli_test_app",
  appSecret: "sec_test",
  owner: "ou_owner_1",
  address: { instanceId: "inst-1", tenantId: "t-1", chatId: "oc_dm_1" },
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ask lightweight model config & JSON composer", () => {
  test("loads defaults, respects env precedence, and atomically saves while preserving sibling keys", () => {
    const dir = createTempDir();
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ web_local_no_auth: true, routing: { routine: { model: "deepseek/deepseek-flash" } } }));

    const fallback = loadAskModelConfig({ configPath, env: {} });
    expect(fallback.enabled).toBe(true);
    expect(fallback.model).toBe("deepseek/deepseek-flash");
    expect(fallback.timeoutMs).toBe(DEFAULT_ASK_MODEL_TIMEOUT_MS);

    const saved = saveAskModelConfig({ enabled: true, model: "google/gemini-2.5-flash", timeoutMs: 8000 }, { configPath });
    expect(saved).toMatchObject({ enabled: true, model: "google/gemini-2.5-flash", timeoutMs: 8000 });

    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(raw.web_local_no_auth).toBe(true);
    expect(raw.ask).toEqual({ enabled: true, model: "google/gemini-2.5-flash", timeout_ms: 8000 });

    const envOverride = loadAskModelConfig({ configPath, env: { OVERLOAD_ASK_MODEL: "codex_gpt/gpt-5.4-mini" } });
    expect(envOverride.model).toBe("codex_gpt/gpt-5.4-mini");

    expect(() => saveAskModelConfig({ timeoutMs: 500 }, { configPath })).toThrow(/timeout_ms/);
    expect(() => saveAskModelConfig({ model: "bad\nmodel" }, { configPath })).toThrow(/Invalid ask model/);
  });

  test("parses fenced JSON specs for choice, multi-field form, and input, and rejects garbage", () => {
    const choice = parseComposedAskOutput(
      '```json\n{"title":"确认时间","question":"现在几点了？","mode":"choice","options":["1","2","3","4","5","6","7","8"]}\n```',
    );
    expect(choice).toEqual({
      title: "确认时间",
      prompt: "现在几点了？",
      mode: "choice",
      options: ["1", "2", "3", "4", "5", "6", "7", "8"],
    });

    const form = parseComposedAskOutput(
      JSON.stringify({
        title: "发布确认",
        question: "确认是否发布 v2.3 以及回滚窗口？",
        mode: "form",
        fields: [
          { name: "deploy", label: "是否发布", kind: "select", options: ["发布", "暂缓"], required: true },
          { name: "rollback_min", label: "回滚窗口（分钟）", kind: "input", required: false },
        ],
      }),
    );
    expect(form?.mode).toBe("form");
    expect(form?.formFields).toHaveLength(2);
    expect(form?.formFields?.[0]).toMatchObject({ name: "deploy", kind: "select", options: ["发布", "暂缓"] });

    expect(parseComposedAskOutput("not json")).toBeNull();
  });

  test("runAskCore compiles natural language into dropdown/form cards and falls back safely on model error", async () => {
    const dir = createTempDir();
    const configPath = join(dir, "config.json");
    saveAskModelConfig({ enabled: true, model: "google/gemini-2.5-flash", timeoutMs: 8000 }, { configPath });
    const db = openMailbox(join(dir, "control.db"));
    ensureAdapterSchema(db);
    const { channel, sent } = createFakeChannel();
    let now = 1_700_000_000_000;

    try {
      // 1) Natural language "1-8" compiled into 8-option dropdown form
      let calledModel = "";
      const dispatched = await runAskCore(
        {
          prompt: "问下老板现在几点了，给 1 到 8 让他选",
          session: "nl-clock",
          noWait: true,
          configPath,
          timeoutMs: 60_000,
        },
        {
          db,
          channel,
          resolveTarget: () => TARGET,
          isDaemonRunning: () => true,
          now: () => now,
          composeModel: async (opts) => {
            calledModel = opts.model;
            return {
              ok: true,
              text: JSON.stringify({
                title: "现在几点了？",
                question: "请选择当前时间（1-8）",
                mode: "choice",
                options: ["1", "2", "3", "4", "5", "6", "7", "8"],
              }),
              durationMs: 120,
            };
          },
        },
      );
      expect(dispatched.status).toBe("waiting");
      expect(calledModel).toBe("google/gemini-2.5-flash");
      const v2 = buildOutboundDecisionCardV2(sent[0]!);
      expect(JSON.stringify(v2)).toContain('"tag":"select_static"');
      expect(JSON.stringify(v2)).toContain('"value":"8"');

      // 2) Model failure gracefully falls back to plain input form card
      now += 1000;
      const fallback = await runAskCore(
        {
          prompt: "补充一下你的想法",
          session: "nl-fallback",
          noWait: true,
          configPath,
          timeoutMs: 60_000,
        },
        {
          db,
          channel,
          resolveTarget: () => TARGET,
          isDaemonRunning: () => true,
          now: () => now,
          composeModel: async () => ({ ok: false, reason: "timeout", detail: "timed out", durationMs: 8000 }),
        },
      );
      expect(fallback.status).toBe("waiting");
      expect(sent[1]!.decision?.requestMethod).toBe("input");
      expect(sent[1]!.decision?.formFields).toBeUndefined();

      // 3) Explicit --options skips invoking the model composer altogether
      let modelCalls = 0;
      await runAskCore(
        {
          prompt: "二选一",
          session: "nl-explicit",
          options: ["A", "B"],
          noWait: true,
          configPath,
          timeoutMs: 60_000,
        },
        {
          db,
          channel,
          resolveTarget: () => TARGET,
          isDaemonRunning: () => true,
          now: () => now + 2000,
          composeModel: async () => {
            modelCalls += 1;
            return { ok: false, reason: "error", detail: "should not run", durationMs: 1 };
          },
        },
      );
      expect(modelCalls).toBe(0);

      // 4) Disabled config returns null without calling runner
      const disabled = await composeAskCardWithModel({
        prompt: "测试",
        config: { enabled: false, model: "google/gemini-2.5-flash", timeoutMs: 8000, configPath },
        runModel: async () => {
          throw new Error("must not call runner when disabled");
        },
      });
      expect(disabled).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("cli-ask Focus risk classification & Governance ask-config API/UI", () => {
  test("cli-ask items in /api/v2/focus (open & done) are not marked high-risk gate", async () => {
    const dir = createTempDir();
    const db = openMailbox(join(dir, "control.db"));
    ensureAdapterSchema(db);
    const { channel } = createFakeChannel();
    const now = 1_700_000_000_000;

    try {
      await runAskCore(
        { prompt: "你是谁", session: "ask-011aefac", raw: true, noWait: true, timeoutMs: 60_000 },
        { db, channel, resolveTarget: () => TARGET, isDaemonRunning: () => true, now: () => now },
      );
      const item = getAttention(db, "cli-ask:ask-011aefac:t1")!;
      writeHumanAnswer(db, "extension", item.item_id, "老板", TARGET.owner, now + 100, String(item.evidence.target_version));
      await runAskCore(
        { session: "ask-011aefac", timeoutMs: 60_000 },
        { db, channel, resolveTarget: () => TARGET, isDaemonRunning: () => true, now: () => now + 200 },
      );

      // Also create an open cli-ask item
      await runAskCore(
        { prompt: "待确认事项", session: "ask-open-1", raw: true, noWait: true, timeoutMs: 60_000 },
        { db, channel, resolveTarget: () => TARGET, isDaemonRunning: () => true, now: () => now + 300 },
      );

      const res = await handleV2ApiRoute(
        new Request(`${ORIGIN}/api/v2/focus`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }),
        { db, auth: { operatorToken: OPERATOR_TOKEN }, stateDir: dir },
      );
      expect(res?.status).toBe(200);
      const body = (await res!.json()) as {
        items: Array<Record<string, unknown>>;
        doneItems: Array<Record<string, unknown>>;
      };

      const doneAsk = body.doneItems.find((i) => i.id === "cli-ask:ask-011aefac:t1");
      expect(doneAsk).toBeDefined();
      expect(doneAsk?.category).toBe("now");
      expect(doneAsk?.riskLevel).toBe("low");
      expect(doneAsk?.whyOwner).toBe("direction");
      expect(doneAsk?.sessionId).toBe("ask-011aefac");

      const openAsk = body.items.find((i) => i.id === "cli-ask:ask-open-1:t1");
      expect(openAsk).toBeDefined();
      expect(openAsk?.category).toBe("now");
      expect(openAsk?.riskLevel).toBe("low");
      expect(openAsk?.sessionId).toBe("ask-open-1");
    } finally {
      db.close();
    }
  });

  test("GET /api/v2/governance & POST /api/v2/governance/ask-config persist model config and render in Governance UI", async () => {
    const dir = createTempDir();
    const configPath = join(dir, "config.json");
    const db = openMailbox(join(dir, "control.db"));
    const ctx = { db, auth: { operatorToken: OPERATOR_TOKEN }, stateDir: dir, configPath };

    try {
      // Unauthenticated POST rejected
      const unauth = await handleV2ApiRoute(
        new Request(`${ORIGIN}/api/v2/governance/ask-config`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "google/gemini-2.5-flash" }),
        }),
        ctx,
      );
      expect(unauth?.status).toBe(401);

      // Authenticated POST saves ask config
      const postRes = await handleV2ApiRoute(
        new Request(`${ORIGIN}/api/v2/governance/ask-config`, {
          method: "POST",
          headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ enabled: true, model: "google/gemini-2.5-flash", timeoutMs: 9000 }),
        }),
        ctx,
      );
      expect(postRes?.status).toBe(200);
      const postBody = (await postRes!.json()) as { ok: boolean; askConfig: { enabled: boolean; model: string; timeoutMs: number } };
      expect(postBody.ok).toBe(true);
      expect(postBody.askConfig).toMatchObject({ enabled: true, model: "google/gemini-2.5-flash", timeoutMs: 9000 });

      // GET /api/v2/governance returns saved askConfig
      const getRes = await handleV2ApiRoute(
        new Request(`${ORIGIN}/api/v2/governance`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } }),
        ctx,
      );
      expect(getRes?.status).toBe(200);
      const getBody = (await getRes!.json()) as { askConfig: { enabled: boolean; model: string; timeoutMs: number } };
      expect(getBody.askConfig).toMatchObject({ enabled: true, model: "google/gemini-2.5-flash", timeoutMs: 9000 });

      // Governance view renders the ask-config form and handleAskConfigSubmit calls API
      const html = renderGovernanceView({ filter: "all", executionFabric: { harnesses: [], workspaces: [], liveSessions: [] }, askConfig: getBody.askConfig });
      expect(html).toContain('data-form="ask-config"');
      expect(html).toContain("google/gemini-2.5-flash");

      let submittedPayload: unknown = null;
      let refreshed = false;
      const handled = handleAskConfigSubmit(
        {
          dataset: { form: "ask-config" },
          elements: {
            enabled: { checked: false },
            model: { value: "deepseek/deepseek-flash" },
            timeoutMs: { value: "10000" },
          },
        },
        {
          api: {
            saveAskConfig: async (payload: unknown) => {
              submittedPayload = payload;
              return { ok: true };
            },
          },
          showToast: () => {},
          refreshPane: async () => {
            refreshed = true;
          },
          errorText: (e: unknown) => String(e),
        },
      );
      expect(handled).toBe(true);
      await new Promise((r) => setTimeout(r, 10));
      expect(submittedPayload).toEqual({ enabled: false, model: "deepseek/deepseek-flash", timeoutMs: 10000 });
      expect(refreshed).toBe(true);
    } finally {
      db.close();
    }
  });
});

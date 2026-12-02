import * as Lark from "@larksuiteoapi/node-sdk";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  cardCallbackButton,
  cardReferenceContent,
  createCardEntity,
  summarizeText,
  type FeishuRawCardKitApi,
} from "../adapters/feishu-cardkit";
import { isCardKitPermissionError } from "../adapters/feishu-helpers";
import { recordOutboundMessage } from "../adapters/store";
import {
  collectHighSignal,
  filterCollectedMessages,
  filterExternalUrgentSignals,
  type CollectedSignals,
  type CollectHighSignalOptions,
  type SignalItem,
} from "./collect";
import { canBlockChat, messageContext } from "./message-filters";
import { ProactiveCardStore } from "./card-state";
import { findPluginBySource, loadPlugins } from "../plugins/registry";
import { runPluginPreCollect } from "../plugins/runtime";
import { findInvestDomain, loadDomains, matchDomainForSignal, type DomainConfig } from "./domains";
import { ProactiveStore } from "./store";
import { defaultProactiveStateDir, loadProactiveConfig } from "./types";

const OVERLOAD_DIR = join(homedir(), ".overload");
const PROFILE_PATH = join(OVERLOAD_DIR, "USER_PROFILE.md");
const APP_FILE = join(OVERLOAD_DIR, "feishu-app.json");
const AUTH_FILE = join(OVERLOAD_DIR, "feishu-auth.json");
const LEGACY_STATE_FILE = join(OVERLOAD_DIR, "proactive-state.json");
const PI_BIN = existsSync("/opt/homebrew/bin/pi") ? "/opt/homebrew/bin/pi" : "pi";
const DEFAULT_INVEST_CONFIG_PATH = join(homedir(), ".local", "share", "invest-tools", "signals.json");

const NOTIFY_STATE_SETTING_KEY = "pulse:notify_state";

export async function runInvestSignalScan(dryRun: boolean, stateDir = OVERLOAD_DIR): Promise<void> {
  const investDomain = findInvestDomain(loadDomains(stateDir));
  const investRepo = investDomain?.cwd;
  const configPath = investDomain?.investSignalsConfig ?? DEFAULT_INVEST_CONFIG_PATH;
  if (!investRepo || !existsSync(investRepo) || !existsSync(configPath)) return;
  const pythonBin =
    investDomain?.pythonBin
    ?? [join(investRepo, ".venv", "bin", "python"), "/opt/homebrew/bin/python3", "/usr/local/bin/python3"].find(p => existsSync(p))
    ?? "python3";
  const argv = [pythonBin, "-m", "invest_tools.signals", "scan"];
  if (dryRun) argv.push("--dry-run");
  const proc = Bun.spawn(argv, { cwd: investRepo, stdout: "ignore", stderr: "ignore", env: { ...process.env, PYTHONUTF8: "1" } });
  const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 20_000);
  try {
    await proc.exited;
  } finally {
    clearTimeout(timer);
  }
}

export interface PulseNotifyState {
  lastBriefAt?: string;
  lastBriefDay?: string;
  notifiedIds: Record<string, string>;
}

export interface BriefCardItem {
  category: string;
  title: string;
  fact: string;
  suggestion: string;
  actionLabel: string;
  actionPrompt: string;
  ignoreRule: string;
  sourceId?: string;
  source?: string;
  domainId?: string;
  cwd?: string;
  messageObservation?: { id: string; canBlockChat: boolean };
}

export interface StructuredBrief {
  overview: string;
  items: BriefCardItem[];
  agenda?: string[];
}

export function localCalendarDay(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function loadPulseNotifyState(store: ProactiveStore, allowLegacyFallback = false): PulseNotifyState {
  const raw = store.getSetting(NOTIFY_STATE_SETTING_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as PulseNotifyState;
      if (parsed && typeof parsed === "object" && parsed.notifiedIds) {
        return parsed;
      }
    } catch {}
  }
  if (allowLegacyFallback && existsSync(LEGACY_STATE_FILE)) {
    try {
      const legacy = JSON.parse(readFileSync(LEGACY_STATE_FILE, "utf8")) as PulseNotifyState;
      if (legacy && typeof legacy === "object" && legacy.notifiedIds) {
        const migrated: PulseNotifyState = {
          lastBriefAt: legacy.lastBriefAt,
          lastBriefDay: legacy.lastBriefDay ?? (legacy.lastBriefAt ? localCalendarDay(new Date(legacy.lastBriefAt)) : undefined),
          notifiedIds: { ...legacy.notifiedIds },
        };
        savePulseNotifyState(store, migrated);
        return migrated;
      }
    } catch {}
  }
  return { notifiedIds: {} };
}

export function savePulseNotifyState(store: ProactiveStore, state: PulseNotifyState, nowMs = Date.now()): void {
  const cutoff = nowMs - 7 * 86400_000;
  const cleaned: Record<string, string> = {};
  for (const [k, ts] of Object.entries(state.notifiedIds ?? {})) {
    const parsed = Date.parse(ts);
    if (!Number.isFinite(parsed) || parsed >= cutoff) cleaned[k] = ts;
  }
  store.setSetting(
    NOTIFY_STATE_SETTING_KEY,
    JSON.stringify({
      lastBriefAt: state.lastBriefAt,
      lastBriefDay: state.lastBriefDay,
      notifiedIds: cleaned,
    }),
  );
}

export function parseMinutes(hhmm: string, fallback: number): number {
  const m = hhmm.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : fallback;
}

export function isQuietHours(now = new Date(), quietStart = "22:30", quietEnd = "08:30"): boolean {
  const mins = now.getHours() * 60 + now.getMinutes();
  const start = parseMinutes(quietStart, 22 * 60 + 30);
  const end = parseMinutes(quietEnd, 8 * 60 + 30);
  if (start === end) return false;
  return start > end ? (mins >= start || mins < end) : (mins >= start && mins < end);
}

function readFeishuTarget(): { appId: string; appSecret: string; chatId: string } {
  const app = JSON.parse(readFileSync(APP_FILE, "utf8")) as { app_id: string; app_secret: string };
  const auth = JSON.parse(readFileSync(AUTH_FILE, "utf8")) as Array<{ chatId: string; appId: string; role?: string }>;
  const owner = auth.find(a => a.appId === app.app_id && a.role === "owner") ?? auth[0];
  if (!app.app_id || !app.app_secret || !owner?.chatId) throw new Error("Missing Feishu app or owner chatId in ~/.overload/");
  return { appId: app.app_id, appSecret: app.app_secret, chatId: owner.chatId };
}

export async function sendFeishuInteractiveCard(
  card: Record<string, unknown>,
  ledger?: { store: ProactiveStore; cardKind: "brief" | "watch" },
): Promise<string> {
  const { appId, appSecret, chatId } = readFeishuTarget();
  const client = new Lark.Client({ appId, appSecret });
  let cardId: string | undefined;
  let content: string;
  try {
    cardId = await createCardEntity(client.cardkit.v1 as unknown as FeishuRawCardKitApi, card);
    content = cardReferenceContent(cardId);
  } catch (error) {
    if (!isCardKitPermissionError(error)) throw error;
    console.warn("[feishu] cardkit:card:write permission missing; sending proactive brief via im.v1 fallback");
    content = JSON.stringify(card);
  }
  const msgRes = await client.im.v1.message.create({
    params: { receive_id_type: "chat_id" },
    data: {
      receive_id: chatId,
      msg_type: "interactive",
      content,
      uuid: randomUUID(),
    },
  });
  if (typeof msgRes?.code === "number" && msgRes.code !== 0) {
    throw new Error(`Feishu send failed: ${msgRes.msg ?? msgRes.code}`);
  }
  const messageId = msgRes?.data?.message_id;
  if (!messageId) {
    throw new Error("Feishu send failed: missing message_id");
  }
  if (ledger) {
    recordOutboundMessage(ledger.store.database, {
      messageId,
      chatId,
      rootMessageId: messageId,
      cardKind: ledger.cardKind,
      identityMode: "bot",
    });
    new ProactiveCardStore(ledger.store.database).register(messageId, card, cardId);
  }
  return messageId;
}

function messageFilterColumn(item: BriefCardItem, kind: "chat" | "similar", cardItemId: string): Record<string, unknown> {
  return {
    tag: "column",
    width: "auto",
    elements: [
      cardCallbackButton({
        label: kind === "chat" ? "🔕 屏蔽此群" : "🔕 屏蔽相似内容",
        type: "default",
        size: "small",
        confirm: {
          title: kind === "chat" ? "屏蔽此群所有后续消息？" : "屏蔽各群中的相似内容？",
          text:
            kind === "chat"
              ? "包括高优消息；历史保留，可在 Pulse 设置解除。"
              : "按原消息模板匹配，允许时间、编号变化；新增紧急风险标记不屏蔽。可在 Pulse 设置解除。",
        },
        value: {
          kind: "proactive_action",
          actionType: "filter_messages",
          filterKind: kind,
          observationId: item.messageObservation!.id,
          cardItemId,
        },
      }),
    ],
  };
}

function attachMessageEvidence(brief: StructuredBrief, signals: CollectedSignals, store: ProactiveStore): StructuredBrief {
  const domains = loadDomains(store.stateDir);
  return {
    ...brief,
    items: brief.items.map(item => {
      const signal = signals.items.find(s => s.id === item.sourceId);
      const matchedDomain =
        signal
          ? matchDomainForSignal(signal, domains)
          : matchDomainForSignal({ source: item.source ?? "all", title: item.title, summary: item.fact }, domains);
      const observation = signal?.source === "messages" ? store.getObservationByExternalId("messages", signal.id) : undefined;
      const message = observation && messageContext(observation);
      return {
        ...item,
        source: item.source ?? signal?.source,
        domainId: item.domainId ?? signal?.domainId ?? matchedDomain?.id,
        cwd: item.cwd ?? matchedDomain?.cwd,
        messageObservation: observation && message ? { id: observation.id, canBlockChat: canBlockChat(message) } : undefined,
      };
    }),
  };
}

const BRIEF_MAX_CARD_BYTES = 29_000;

function renderBriefCardJson(
  title: string,
  brief: StructuredBrief,
  items: BriefCardItem[],
  sourceLine: string,
  template: "blue" | "orange",
  truncatedNote?: string,
): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [];
  if (brief.overview) {
    elements.push({ tag: "markdown", content: brief.overview });
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const cardItemId = randomUUID();
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: `**${i + 1}. [${item.category}] ${item.title}**\n${item.fact}\n💡 **建议**：${item.suggestion}`,
    });
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "8px",
      columns: [
        {
          tag: "column",
          width: "auto",
          elements: [
            cardCallbackButton({
              label: `🚀 ${item.actionLabel.slice(0, 14)}`,
              type: "primary",
              size: "small",
              value: {
                kind: "proactive_action",
                actionType: "dispatch",
                cardItemId,
                label: item.title.slice(0, 60),
                prompt: item.actionPrompt.slice(0, 500),
                ...(item.sourceId ? { sourceId: item.sourceId } : {}),
                ...(item.source ? { source: item.source } : {}),
                ...(item.domainId ? { domainId: item.domainId } : {}),
                ...(item.cwd ? { cwd: item.cwd } : {}),
              },
            }),
          ],
        },
        ...(item.messageObservation
          ? [messageFilterColumn(item, "similar", cardItemId), ...(item.messageObservation.canBlockChat ? [messageFilterColumn(item, "chat", cardItemId)] : [])]
          : [
              {
                tag: "column",
                width: "auto",
                elements: [
                  cardCallbackButton({
                    label: "🔕 忽略此类",
                    type: "default",
                    size: "small",
                    value: {
                      kind: "proactive_action",
                      actionType: "ignore",
                      cardItemId,
                      label: item.title.slice(0, 60),
                      ignoreRule: item.ignoreRule.slice(0, 120),
                      ...(item.source ? { source: item.source } : {}),
                    },
                  }),
                ],
              },
            ]),
      ],
    });
  }
  if (truncatedNote) {
    elements.push({ tag: "hr" });
    elements.push({ tag: "markdown", content: `<font color='grey'>${truncatedNote}</font>` });
  }
  if (brief.agenda && brief.agenda.length > 0) {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: `**📅 今日日程**\n${brief.agenda.map(a => `- ${a}`).join("\n")}`,
    });
  }
  elements.push({ tag: "hr" });
  elements.push({
    tag: "markdown",
    content: `<font color='grey'>感知源：${sourceLine}\n点击上方按钮将为该事项开启独立专属话题推进，互不串线。</font>`,
  });
  return {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: { content: summarizeText(brief.overview, title) },
    },
    header: {
      title: { tag: "plain_text", content: title },
      template,
    },
    body: { elements },
  };
}

export function buildInteractiveBriefCard(
  title: string,
  brief: StructuredBrief,
  sourceLine: string,
  template: "blue" | "orange" = "blue",
): Record<string, unknown> {
  let card = renderBriefCardJson(title, brief, brief.items, sourceLine, template);
  if (Buffer.byteLength(JSON.stringify(card), "utf8") <= BRIEF_MAX_CARD_BYTES) return card;

  for (let count = brief.items.length - 1; count >= 1; count--) {
    const omitted = brief.items.length - count;
    card = renderBriefCardJson(
      title,
      brief,
      brief.items.slice(0, count),
      sourceLine,
      template,
      `另有 ${omitted} 条事项因飞书 30KB 卡片上限已折叠，请前往 Web Pulse 查看完整列表。`,
    );
    if (Buffer.byteLength(JSON.stringify(card), "utf8") <= BRIEF_MAX_CARD_BYTES) return card;
  }

  const trimmed = brief.items.slice(0, 1).map((item) => ({
    ...item,
    fact: item.fact.slice(0, 120),
    suggestion: item.suggestion.slice(0, 120),
  }));
  return renderBriefCardJson(
    title,
    { ...brief, agenda: [] },
    trimmed,
    sourceLine,
    template,
    brief.items.length > 1
      ? `另有 ${brief.items.length - 1} 条事项因飞书 30KB 卡片上限已折叠，请前往 Web Pulse 查看完整列表。`
      : undefined,
  );
}

async function synthesizeWithPi(prompt: string, model?: string): Promise<string> {
  const args = [PI_BIN, "-p", "--no-extensions", "--no-tools", "--no-session"];
  if (model && model.trim()) args.push("--model", model.trim());
  if (existsSync(PROFILE_PATH)) args.push("--append-system-prompt", PROFILE_PATH);
  args.push(prompt);
  const proc = Bun.spawn(args, {
    cwd: OVERLOAD_DIR,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PATH: [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", join(homedir(), ".bun", "bin"), process.env.PATH || "/usr/local/bin:/usr/bin:/bin"].join(":"),
    },
  });
  const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 90_000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0 || !stdout.trim()) {
      throw new Error(`pi synthesis failed (code=${code}): ${stderr.slice(0, 300)}`);
    }
    return stdout.trim();
  } finally {
    clearTimeout(timer);
  }
}

function parseStructuredBrief(raw: string): StructuredBrief {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("No JSON object in model output");
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as StructuredBrief;
  if (!parsed || !Array.isArray(parsed.items)) throw new Error("Missing items array");
  return {
    overview: String(parsed.overview ?? ""),
    items: parsed.items.slice(0, 5).map(it => ({
      category: String(it.category ?? "待办").slice(0, 16),
      title: String(it.title ?? "未命名事项").slice(0, 60),
      fact: String(it.fact ?? "").slice(0, 160),
      suggestion: String(it.suggestion ?? "").slice(0, 120),
      actionLabel: String(it.actionLabel ?? "立即推进").slice(0, 12),
      actionPrompt: String(it.actionPrompt ?? `请推进处理：${it.title}`).slice(0, 480),
      ignoreRule: String(it.ignoreRule ?? `忽略类似「${it.title}」的提醒`).slice(0, 100),
      sourceId: typeof it.sourceId === "string" ? it.sourceId : undefined,
    })),
    agenda: Array.isArray(parsed.agenda) ? parsed.agenda.map(String).slice(0, 6) : [],
  };
}

function buildFallbackBrief(signals: CollectedSignals, domains: DomainConfig[] = []): StructuredBrief {
  const top = signals.items.slice(0, 4);
  const investDomain = findInvestDomain(domains);
  return {
    overview: `共采集 ${signals.items.length} 条高信噪比信号（含 Overload 实时状态、领域工作区与外部渠道）。`,
    items: top.map(it => {
      const isInvest = it.source === "invest";
      const matched = matchDomainForSignal(it, domains) ?? (isInvest ? investDomain : undefined);
      const workspaceHint = matched?.cwd ? `在工作区 ${matched.cwd} ` : "";
      return {
        category: it.source === "overload" ? "Overload" : isInvest ? "投研动态" : it.source,
        title: it.title.slice(0, 60),
        fact: it.summary.slice(0, 150),
        suggestion: isInvest
          ? `可点击下方按钮${workspaceHint}按只读契约展开报告、核对草稿或深入分析。`
          : `可点击下方按钮由本地 Agent ${workspaceHint}深入核查并给出具体处理方案。`,
        actionLabel: isInvest ? "投研核查" : "展开排查",
        actionPrompt: isInvest
          ? `请${workspaceHint}按 AGENTS.md 契约只读核查以下投研事项（不自动下单、不静默确认账户）：\n标题：${it.title}\n摘要：${it.summary}`
          : `请帮我${workspaceHint}深入核查并推进以下事项：\n标题：${it.title}\n来源：${it.source}\n摘要：${it.summary}`,
        ignoreRule: `忽略来自 ${it.source} 的类似通知：${it.title.slice(0, 40)}`,
        sourceId: it.id,
        source: it.source,
        domainId: matched?.id,
        cwd: matched?.cwd,
      };
    }),
    agenda: [],
  };
}

export interface RunDailyBriefOptions {
  dryRun?: boolean;
  windowHours?: number;
  stateDir?: string;
  controlPath?: string;
  store?: ProactiveStore;
  now?: Date;
  collectFn?: (windowHours: number, options?: CollectHighSignalOptions) => Promise<CollectedSignals>;
  synthesizeFn?: (prompt: string, model?: string) => Promise<string>;
  sendCard?: (card: Record<string, unknown>) => Promise<string>;
}

export async function runDailyBrief(
  options?: RunDailyBriefOptions,
): Promise<{ messageId?: string; brief: StructuredBrief; signals: CollectedSignals }> {
  const now = options?.now ?? new Date();
  const cfg = loadProactiveConfig(options?.stateDir, { controlPath: options?.controlPath });
  const ownsStore = !options?.store;
  const store = options?.store ?? new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath });
  const collect = options?.collectFn ?? collectHighSignal;
  const synthesize = options?.synthesizeFn ?? synthesizeWithPi;
  const send = options?.sendCard ?? sendFeishuInteractiveCard;

  try {
    const signals = filterCollectedMessages(await collect(options?.windowHours ?? 24, {
      store,
      includeOverloadContext: true,
      sources: cfg.sources,
      localInboxDir: cfg.sources.localInbox,
      now,
    }), store);
    const sourceLine = signals.sources
      .map(s => `${s.source}:${s.ok ? s.count : "ERR"}${s.filteredOut ? `(已滤${s.filteredOut})` : ""}`)
      .join(" · ");

    const domains = loadDomains(cfg.stateDir, cfg.sources.repositories);
    const domainNames = domains.map(d => d.name).join("/") || "核心仓库";
    const prompt = [
      "你是当前操作员的个人注意力与执行中枢 Overload。请结合系统提示词里的个人画像，以及下面融合了 **Overload 自身实时状态（未决请求、本机/devbox Agent 活跃/停滞会话、采集异常）** 与 **外部渠道（飞书消息/邮件/任务/日程/Git）** 的高信噪比数据，输出一个严格 JSON 对象（不要输出任何解释文字或 markdown 代码块）：",
      "",
      "JSON Schema：",
      '{',
      '  "overview": "一句极简总览（40字以内，概括 Overload 当前会话/待决态势与外部重点）",',
      '  "items": [',
      '    {',
      '      "category": "Overload会话|待决策|研发告警|飞书任务|仓库变更|邮件消息|投研动态（选其一，<=6字）",',
      '      "title": "简短标题（<=26字）",',
      '      "fact": "基于数据的客观事实（<=80字，不编造）",',
      '      "suggestion": "一句话建议动作（<=50字）",',
      '      "actionLabel": "按钮短文案（4~6字，如：检查会话、排查根因、起草回复、查看待办）",',
      '      "actionPrompt": "点击按钮后发给本地 Overload Pi Agent 执行的清晰指令（<=200字，带上具体 session_id/仓库/任务背景，要求先核查再给方案或执行）",',
      '      "ignoreRule": "点击忽略后写入结构化分诊规则表 signal_triage_rules 的关键词规则（<=50字）",',
      '      "sourceId": "对应信号的完整 id，必须原样使用；不要编造（用于定位原消息与屏蔽规则）"',
      '    }',
      '  ],',
      '  "agenda": ["如有今日日程则列出，否则空数组"]',
      '}',
      "",
      "筛选原则：",
      `1. 优先覆盖 **Overload 内部高价值信号**（未决待决策请求、本机/devbox 正在运行或停滞的编码会话、未关闭异常通道），其次覆盖与已声明领域（${domainNames}/告警/明确指派任务）强相关的外部信号，以及 **投研内核（invest）** 的异常运行、经结构化摘要确认的决策点/新增重要关注点、待核对截图或就绪草案（投研类至多占 1~2 条；普通“报告完成”、blocked/scenario_only 和 Agent 可自行补证项不得进入简报，严禁编造价格或给出自动下单建议）。`,
      "2. 精选 **3~5 条**最具行动价值的事项，彻底丢弃闲聊与无关群消息。",
      "",
      `采集概览：${sourceLine}`,
      "信号数据（JSON）：",
      JSON.stringify(signals.items.slice(0, 55), null, 2),
    ].join("\n");

    let brief: StructuredBrief;
    if (signals.items.length === 0) {
      // D8(A): Zero-LLM short-circuit when all sources have 0 actionable items.
      brief = {
        overview: "当前无新增待处理高信噪比信号。",
        items: [],
        agenda: [],
      };
    } else {
      try {
        const raw = await synthesize(prompt, cfg.briefModel);
        brief = parseStructuredBrief(raw);
        if (!brief.items.length) brief = buildFallbackBrief(signals, domains);
      } catch {
        brief = buildFallbackBrief(signals, domains);
      }
    }

    brief = attachMessageEvidence(brief, signals, store);
    const dateLabel = now.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit", weekday: "short" });
    const title = `Overload 主动工作台 · ${dateLabel}`;
    const card = buildInteractiveBriefCard(title, brief, sourceLine, "blue");

    if (options?.dryRun) {
      return { brief, signals };
    }
    const messageId = options?.sendCard
      ? await send(card)
      : await sendFeishuInteractiveCard(card, { store, cardKind: "brief" });
    if (options?.sendCard && messageId) {
      recordOutboundMessage(store.database, {
        messageId,
        chatId: "custom-sender",
        rootMessageId: messageId,
        cardKind: "brief",
        identityMode: "bot",
      });
      new ProactiveCardStore(store.database).register(messageId, card);
    }
    const allowLegacy = cfg.stateDir === defaultProactiveStateDir();
    const state = loadPulseNotifyState(store, allowLegacy);
    state.lastBriefAt = now.toISOString();
    state.lastBriefDay = localCalendarDay(now);
    for (const item of signals.items) {
      if (item.source !== "overload") state.notifiedIds[item.id] = state.lastBriefAt;
    }
    savePulseNotifyState(store, state, now.getTime());
    return { messageId, brief, signals };
  } finally {
    if (ownsStore) store.close();
  }
}

export interface RunWatchOptions {
  dryRun?: boolean;
  stateDir?: string;
  controlPath?: string;
  store?: ProactiveStore;
  now?: Date;
  skipInvestScan?: boolean;
  collectFn?: (windowHours: number, options?: CollectHighSignalOptions) => Promise<CollectedSignals>;
  sendCard?: (card: Record<string, unknown>) => Promise<string>;
}

export async function runWatch(
  options?: RunWatchOptions,
): Promise<{ pushed: boolean; count: number; messageId?: string; reason?: string; signals?: CollectedSignals }> {
  const now = options?.now ?? new Date();
  const cfg = loadProactiveConfig(options?.stateDir, { controlPath: options?.controlPath });
  if (!options?.dryRun && isQuietHours(now, cfg.quietStart, cfg.quietEnd)) {
    return { pushed: false, count: 0, reason: "quiet_hours" };
  }
  const loadedPlugins = loadPlugins(cfg.stateDir).plugins;
  const hasInvestPlugin = loadedPlugins.some(
    p => p.manifest.id === "invest" || p.manifest.collector?.source === "invest",
  );
  for (const plugin of loadedPlugins) {
    if (plugin.manifest.collector?.preCollect) {
      await runPluginPreCollect(plugin.manifest, { dryRun: Boolean(options?.dryRun), stateDir: cfg.stateDir });
    }
  }
  if (!options?.skipInvestScan && !hasInvestPlugin) {
    try {
      await runInvestSignalScan(Boolean(options?.dryRun), cfg.stateDir);
    } catch {}
  }
  const ownsStore = !options?.store;
  const store = options?.store ?? new ProactiveStore(cfg.stateDir, { controlPath: cfg.controlPath });
  const collect = options?.collectFn ?? collectHighSignal;
  const send = options?.sendCard ?? sendFeishuInteractiveCard;

  try {
    const signals = filterCollectedMessages(await collect(2, {
      store,
      includeOverloadContext: false,
      sources: cfg.sources,
      localInboxDir: cfg.sources.localInbox,
      now,
    }), store);
    const allowLegacy = cfg.stateDir === defaultProactiveStateDir();
    const state = loadPulseNotifyState(store, allowLegacy);
    const freshUrgent: SignalItem[] = filterExternalUrgentSignals(signals.items, state.notifiedIds);
    if (!freshUrgent.length) {
      return { pushed: false, count: 0, reason: "no_new_urgent_signals", signals };
    }
    const domains = loadDomains(cfg.stateDir, cfg.sources.repositories);
    const investDomain = findInvestDomain(domains);
    const brief = attachMessageEvidence({
      overview: `检测到 ${freshUrgent.length} 条新的外部高优先信号，可一键交给 Agent 接手处理：`,
      items: freshUrgent.slice(0, 4).map(it => {
        const isInvest = it.source === "invest";
        const matchedPlugin = findPluginBySource(it.source, cfg.stateDir);
        const matched = matchDomainForSignal(it, domains) ?? (isInvest ? investDomain : undefined);
        const effectiveCwd = matched?.cwd ?? matchedPlugin?.manifest.cwd;
        const workspaceHint = effectiveCwd ? `在工作区 ${effectiveCwd} ` : "";
        return {
          category: isInvest ? "投研动态" : (matchedPlugin?.manifest.category ?? it.source),
          title: it.title.slice(0, 50),
          fact: it.summary.slice(0, 140),
          suggestion: isInvest
            ? `建议由 Agent ${workspaceHint}按只读契约核对决策证据、选项与时效。`
            : `建议立即由 Agent ${workspaceHint}核查上下文并给出可执行方案。`,
          actionLabel: isInvest ? "查看投研" : "立即接手",
          actionPrompt: isInvest
            ? `请${workspaceHint}按 AGENTS.md 契约只读核对这条投研决策信号的证据、选项、影响与有效期（严禁自动下单或未经确认入库）：\n标题：${it.title}\n详情：${it.summary}`
            : `请${workspaceHint}立即接手处理这条高优先信号：\n标题：${it.title}\n来源：${it.source}\n详情：${it.summary}`,
          ignoreRule: `忽略来自 ${it.source} 的类似提醒：${it.title.slice(0, 40)}`,
          sourceId: it.id,
          source: it.source,
          domainId: matched?.id ?? matchedPlugin?.manifest.id,
          cwd: effectiveCwd,
        };
      }),
    }, signals, store);
    const sourceLine = signals.sources.map(s => `${s.source}:${s.ok ? s.count : "ERR"}`).join(" · ");
    const card = buildInteractiveBriefCard("Overload 外部强信号提醒", brief, sourceLine, "orange");

    if (options?.dryRun) {
      return { pushed: false, count: freshUrgent.length, reason: "dry_run", signals };
    }
    const messageId = options?.sendCard
      ? await send(card)
      : await sendFeishuInteractiveCard(card, { store, cardKind: "watch" });
    if (options?.sendCard && messageId) {
      recordOutboundMessage(store.database, {
        messageId,
        chatId: "custom-sender",
        rootMessageId: messageId,
        cardKind: "watch",
        identityMode: "bot",
      });
      new ProactiveCardStore(store.database).register(messageId, card);
    }
    const nowIso = now.toISOString();
    for (const it of freshUrgent) state.notifiedIds[it.id] = nowIso;
    savePulseNotifyState(store, state, now.getTime());
    return { pushed: true, count: freshUrgent.length, messageId, signals };
  } finally {
    if (ownsStore) store.close();
  }
}

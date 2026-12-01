import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { collectHighSignal, type CollectedSignals, type SignalItem } from "./collect";
import { ProactiveStore } from "./store";
import { loadProactiveConfig } from "./types";

const OVERLOAD_DIR = join(homedir(), ".overload");
const PROFILE_PATH = join(OVERLOAD_DIR, "USER_PROFILE.md");
const APP_FILE = join(OVERLOAD_DIR, "feishu-app.json");
const AUTH_FILE = join(OVERLOAD_DIR, "feishu-auth.json");
const STATE_FILE = join(OVERLOAD_DIR, "proactive-state.json");
const PI_BIN = existsSync("/opt/homebrew/bin/pi") ? "/opt/homebrew/bin/pi" : "pi";

interface ProactiveState {
  lastBriefAt?: string;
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
}

interface StructuredBrief {
  overview: string;
  items: BriefCardItem[];
  agenda?: string[];
}

function loadState(): ProactiveState {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf8")) as ProactiveState;
    if (raw && typeof raw === "object" && raw.notifiedIds) return raw;
  } catch {}
  return { notifiedIds: {} };
}

function saveState(state: ProactiveState): void {
  mkdirSync(OVERLOAD_DIR, { recursive: true, mode: 0o700 });
  const cutoff = Date.now() - 7 * 86400_000;
  for (const [k, ts] of Object.entries(state.notifiedIds)) {
    if (Date.parse(ts) < cutoff) delete state.notifiedIds[k];
  }
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
}

function isQuietHours(now = new Date()): boolean {
  const mins = now.getHours() * 60 + now.getMinutes();
  return mins >= 22 * 60 + 30 || mins < 8 * 60 + 30;
}

function readFeishuTarget(): { appId: string; appSecret: string; chatId: string } {
  const app = JSON.parse(readFileSync(APP_FILE, "utf8")) as { app_id: string; app_secret: string };
  const auth = JSON.parse(readFileSync(AUTH_FILE, "utf8")) as Array<{ chatId: string; appId: string; role?: string }>;
  const owner = auth.find(a => a.appId === app.app_id && a.role === "owner") ?? auth[0];
  if (!app.app_id || !app.app_secret || !owner?.chatId) throw new Error("Missing Feishu app or owner chatId in ~/.overload/");
  return { appId: app.app_id, appSecret: app.app_secret, chatId: owner.chatId };
}

export async function sendFeishuInteractiveCard(card: Record<string, unknown>): Promise<string> {
  const { appId, appSecret, chatId } = readFeishuTarget();
  const tokenRes = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const tokenData = await tokenRes.json() as { code: number; tenant_access_token?: string; msg?: string };
  if (tokenData.code !== 0 || !tokenData.tenant_access_token) {
    throw new Error(`Feishu token failed: ${tokenData.msg ?? tokenData.code}`);
  }
  const msgRes = await fetch("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${tokenData.tenant_access_token}`,
    },
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: "interactive",
      content: JSON.stringify(card),
      uuid: randomUUID(),
    }),
  });
  const msgData = await msgRes.json() as { code: number; msg?: string; data?: { message_id?: string } };
  if (msgData.code !== 0 || !msgData.data?.message_id) {
    throw new Error(`Feishu send failed: ${msgData.msg ?? msgData.code}`);
  }
  return msgData.data.message_id;
}

function buildInteractiveBriefCard(title: string, brief: StructuredBrief, sourceLine: string, template: "blue" | "orange" = "blue"): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [];
  if (brief.overview) {
    elements.push({ tag: "markdown", content: brief.overview });
  }
  for (let i = 0; i < brief.items.length; i++) {
    const item = brief.items[i]!;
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
            {
              tag: "button",
              type: "primary",
              size: "small",
              text: { tag: "plain_text", content: `🚀 ${item.actionLabel.slice(0, 14)}` },
              value: {
                kind: "proactive_action",
                actionType: "dispatch",
                label: item.title.slice(0, 60),
                prompt: item.actionPrompt.slice(0, 500),
              },
            },
          ],
        },
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              type: "default",
              size: "small",
              text: { tag: "plain_text", content: "🔕 忽略此类" },
              value: {
                kind: "proactive_action",
                actionType: "ignore",
                label: item.title.slice(0, 60),
                ignoreRule: item.ignoreRule.slice(0, 120),
              },
            },
          ],
        },
      ],
    });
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
    content: `<font color='grey'>感知源：${sourceLine}\n点击上方按钮即可直接派发 Agent 在本话题执行，或直接回复补充指令。</font>`,
  });
  return {
    schema: "2.0",
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: title },
      template,
    },
    body: { elements },
  };
}

async function synthesizeWithPi(prompt: string): Promise<string> {
  const args = [PI_BIN, "-p", "--no-extensions", "--no-tools", "--no-session"];
  if (existsSync(PROFILE_PATH)) args.push("--append-system-prompt", PROFILE_PATH);
  args.push(prompt);
  const proc = Bun.spawn(args, {
    cwd: OVERLOAD_DIR,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PATH: "/Users/example/.local/bin:/opt/homebrew/bin:/Users/example/.bun/bin:/usr/local/bin:/usr/bin:/bin",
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
    })),
    agenda: Array.isArray(parsed.agenda) ? parsed.agenda.map(String).slice(0, 6) : [],
  };
}

function buildFallbackBrief(signals: CollectedSignals): StructuredBrief {
  const top = signals.items.slice(0, 4);
  return {
    overview: `共采集 ${signals.items.length} 条高信噪比信号（含 Overload 实时状态、投研内核与外部渠道）。`,
    items: top.map(it => {
      const isInvest = it.source === "invest";
      return {
        category: it.source === "overload" ? "Overload" : isInvest ? "投研动态" : it.source,
        title: it.title.slice(0, 60),
        fact: it.summary.slice(0, 150),
        suggestion: isInvest
          ? "可点击下方按钮在 /Users/example/plugins/invest 按只读契约展开报告、核对草稿或深入分析。"
          : "可点击下方按钮由本地 Agent 深入核查并给出具体处理方案。",
        actionLabel: isInvest ? "投研核查" : "展开排查",
        actionPrompt: isInvest
          ? `请在 /Users/example/plugins/invest 目录按 AGENTS.md 契约只读核查以下投研事项（不自动下单、不静默确认账户）：\n标题：${it.title}\n摘要：${it.summary}`
          : `请帮我深入核查并推进以下事项：\n标题：${it.title}\n来源：${it.source}\n摘要：${it.summary}`,
        ignoreRule: `忽略来自 ${it.source} 的类似通知：${it.title.slice(0, 40)}`,
      };
    }),
    agenda: [],
  };
}

export async function runDailyBrief(options?: { dryRun?: boolean; windowHours?: number }): Promise<{ messageId?: string; brief: StructuredBrief; signals: CollectedSignals }> {
  const cfg = loadProactiveConfig();
  const store = new ProactiveStore(cfg.stateDir);
  let signals: CollectedSignals;
  try {
    signals = await collectHighSignal(options?.windowHours ?? 24, { store, localInboxDir: cfg.sources.localInbox });
  } finally {
    store.close();
  }
  const sourceLine = signals.sources
    .map(s => `${s.source}:${s.ok ? s.count : "ERR"}${s.filteredOut ? `(已滤${s.filteredOut})` : ""}`)
    .join(" · ");

  const prompt = [
    "你是负责人的个人超级智能 Overload。请结合系统提示词里的个人画像，以及下面融合了 **Overload 自身实时状态（未决请求、本机/devbox Agent 活跃/停滞会话、采集异常）** 与 **外部渠道（飞书消息/邮件/任务/日程/Git）** 的高信噪比数据，输出一个严格 JSON 对象（不要输出任何解释文字或 markdown 代码块）：",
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
    '      "ignoreRule": "点击忽略后写入 USER_PROFILE.md 的一句话规则（<=50字）"',
    '    }',
    '  ],',
    '  "agenda": ["如有今日日程则列出，否则空数组"]',
    '}',
    "",
    "筛选原则：",
    "1. 优先覆盖 **Overload 内部高价值信号**（未决待决策请求、本机/devbox 正在运行或停滞的编码会话、未关闭异常通道），其次覆盖与核心项目（Koda/project-repo/Overload/告警/明确指派任务）强相关的外部信号，以及 **投研内核（invest）** 的异常运行、盘后复盘结论、待核对截图或就绪草案（投研类至多占 1~2 条，严禁编造价格或给出自动下单建议）。",
    "2. 精选 **3~5 条**最具行动价值的事项，彻底丢弃闲聊与无关群消息。",
    "",
    `采集概览：${sourceLine}`,
    "信号数据（JSON）：",
    JSON.stringify(signals.items.slice(0, 55), null, 2),
  ].join("\n");

  let brief: StructuredBrief;
  try {
    const raw = await synthesizeWithPi(prompt);
    brief = parseStructuredBrief(raw);
    if (!brief.items.length) brief = buildFallbackBrief(signals);
  } catch {
    brief = buildFallbackBrief(signals);
  }

  const dateLabel = new Date().toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit", weekday: "short" });
  const title = `Overload 主动工作台 · ${dateLabel}`;
  const card = buildInteractiveBriefCard(title, brief, sourceLine, "blue");

  if (options?.dryRun) {
    return { brief, signals };
  }
  const messageId = await sendFeishuInteractiveCard(card);
  const state = loadState();
  state.lastBriefAt = new Date().toISOString();
  for (const item of signals.items) state.notifiedIds[item.id] = state.lastBriefAt;
  saveState(state);
  return { messageId, brief, signals };
}

export async function runWatch(options?: { dryRun?: boolean }): Promise<{ pushed: boolean; count: number; messageId?: string; reason?: string }> {
  if (!options?.dryRun && isQuietHours()) {
    return { pushed: false, count: 0, reason: "quiet_hours" };
  }
  const cfg = loadProactiveConfig();
  const store = new ProactiveStore(cfg.stateDir);
  let signals: CollectedSignals;
  try {
    signals = await collectHighSignal(2, { store, localInboxDir: cfg.sources.localInbox });
  } finally {
    store.close();
  }
  const state = loadState();
  const freshUrgent: SignalItem[] = signals.items.filter(it => it.urgent && !state.notifiedIds[it.id]);
  if (!freshUrgent.length) {
    return { pushed: false, count: 0, reason: "no_new_urgent_signals" };
  }
  const brief: StructuredBrief = {
    overview: `检测到 ${freshUrgent.length} 条新的高优先信号，可一键交给 Agent 接手处理：`,
    items: freshUrgent.slice(0, 4).map(it => {
      const isInvest = it.source === "invest";
      return {
        category: it.source === "overload" ? "Overload" : isInvest ? "投研动态" : it.source,
        title: it.title.slice(0, 50),
        fact: it.summary.slice(0, 140),
        suggestion: isInvest
          ? "建议立即由 Agent 在 /Users/example/plugins/invest 按只读契约核查报告与阻塞项。"
          : "建议立即由 Agent 核查上下文并给出可执行方案。",
        actionLabel: isInvest ? "查看投研" : "立即接手",
        actionPrompt: isInvest
          ? `请在 /Users/example/plugins/invest 按 AGENTS.md 契约核查这条投研强信号（严禁自动下单或未经确认入库）：\n标题：${it.title}\n详情：${it.summary}`
          : `请立即接手处理这条高优先信号：\n标题：${it.title}\n来源：${it.source}\n详情：${it.summary}`,
        ignoreRule: `忽略来自 ${it.source} 的类似提醒：${it.title.slice(0, 40)}`,
      };
    }),
  };
  const sourceLine = signals.sources.map(s => `${s.source}:${s.ok ? s.count : "ERR"}`).join(" · ");
  const card = buildInteractiveBriefCard("Overload 强信号提醒", brief, sourceLine, "orange");

  if (options?.dryRun) {
    console.log(JSON.stringify(brief, null, 2));
    return { pushed: false, count: freshUrgent.length, reason: "dry_run" };
  }
  const messageId = await sendFeishuInteractiveCard(card);
  const nowIso = new Date().toISOString();
  for (const it of freshUrgent) state.notifiedIds[it.id] = nowIso;
  saveState(state);
  return { pushed: true, count: freshUrgent.length, messageId };
}

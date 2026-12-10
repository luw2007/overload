import type { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { canonicalAppId } from "../adapters/app-lock";
import { FeishuChannel } from "../adapters/feishu";
import {
  loadFeishuConfig,
  toFeishuAuthorizationEntries,
  type FeishuConfig,
} from "../adapters/feishu-config";
import { isFeishuMessageAnchorId } from "../adapters/feishu-router";
import { flushDeliveriesOp, projectCardsOp } from "../adapters/service-decisions";
import { ensureAdapterSchema } from "../adapters/store";
import type { ChannelAdapter, ChannelAddress } from "../adapters/types";
import {
  createWork,
  getAttention,
  getWork,
  supersedeAttentionById,
  upsertAttention,
} from "../control/store";
import type { AttentionItem, Work } from "../control/types";
import {
  FREEFORM_OPTION,
  cancelTarget,
  consumeDecisionResult,
  getTarget,
  observeAndProjectReceiptEffect,
  openMailbox,
  receipt as getReceipt,
  registerTarget,
} from "../decision-bot/mailbox";
import { closeTarget } from "../decision-bot/mailbox-effects";
import { defaultOverloadStateDir } from "../proactive/types";

export const CLI_ASK_PREFIX = "cli-ask:";
export const DEFAULT_ASK_TIMEOUT_MS = 10 * 60_000;
const MIN_ASK_TIMEOUT_MS = 1_000;
const MAX_ASK_TIMEOUT_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 400;
const SESSION_ID_RE = /^[A-Za-z0-9._:@/-]{1,80}$/;

export interface CliAskOptions {
  readonly prompt?: string;
  readonly context?: string;
  readonly title?: string;
  readonly session?: string;
  readonly options?: readonly string[];
  readonly from?: string;
  readonly timeoutMs?: number;
  readonly noWait?: boolean;
  readonly replace?: boolean;
  readonly json?: boolean;
  readonly noDaemonCheck?: boolean;
  readonly actor?: string;
  readonly cwd?: string;
  readonly stateDir?: string;
  readonly controlPath?: string;
  readonly pollIntervalMs?: number;
}

export interface CliAskResolvedTarget {
  readonly appId: string;
  readonly appSecret: string;
  readonly owner: string;
  readonly address: ChannelAddress;
}

export interface CliAskDeps {
  readonly db?: Database;
  readonly channel?: ChannelAdapter;
  readonly resolveTarget?: () => CliAskResolvedTarget;
  readonly isDaemonRunning?: (appId: string) => boolean;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly onStatus?: (line: string) => void;
}

export type CliAskResult =
  | {
      readonly status: "answered";
      readonly exitCode: 0;
      readonly session: string;
      readonly askId: string;
      readonly turn: number;
      readonly answer: string;
      readonly actor: string;
      readonly messageId: string | null;
      readonly rootMessageId: string | null;
      readonly reattached: boolean;
    }
  | {
      readonly status: "waiting";
      readonly exitCode: 0;
      readonly session: string;
      readonly askId: string;
      readonly turn: number;
      readonly messageId: string | null;
      readonly rootMessageId: string | null;
      readonly expiresAt: number;
      readonly reattached: boolean;
    }
  | {
      readonly status: "timeout" | "cancelled" | "closed";
      readonly exitCode: 124 | 130 | 1;
      readonly session: string;
      readonly askId: string;
      readonly turn: number;
      readonly messageId: string | null;
      readonly rootMessageId: string | null;
      readonly reason: string;
    };

export function parseAskDurationMs(raw: string): number {
  const match = raw.trim().match(/^(\d+)\s*(ms|s|m|h|d)?$/i);
  if (!match) {
    throw new Error(`Invalid timeout "${raw}". Use formats like 30s, 10m, 1h, or milliseconds.`);
  }
  const value = Number(match[1]);
  const unit = (match[2] ?? "ms").toLowerCase();
  const multiplier =
    unit === "ms"
      ? 1
      : unit === "s"
        ? 1_000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : 86_400_000;
  const ms = value * multiplier;
  if (!Number.isSafeInteger(ms) || ms < MIN_ASK_TIMEOUT_MS || ms > MAX_ASK_TIMEOUT_MS) {
    throw new Error(`Timeout must be between 1s and 7d (got "${raw}").`);
  }
  return ms;
}

export function normalizeSessionId(raw?: string): string {
  if (!raw?.trim()) {
    return `ask-${randomUUID().slice(0, 8)}`;
  }
  const trimmed = raw.trim();
  if (!SESSION_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid session id "${trimmed}": allowed characters are A-Z, a-z, 0-9, . _ : @ / - (max 80 chars).`,
    );
  }
  return trimmed;
}

function buildAskItemId(sessionId: string, turn: number): string {
  const slug =
    sessionId.length <= 44
      ? sessionId
      : `${sessionId.slice(0, 32)}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 10)}`;
  return `${CLI_ASK_PREFIX}${slug}:t${turn}`;
}

function computePromptHash(prompt: string, context: string | undefined, options: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify({ prompt, context: context ?? "", options }))
    .digest("hex")
    .slice(0, 16);
}

function deriveShortTitle(prompt: string, explicitTitle?: string): string {
  if (explicitTitle?.trim()) return explicitTitle.trim().replace(/\s+/g, " ").slice(0, 100);
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? prompt.trim();
  return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine;
}

function buildCardDetail(params: {
  prompt: string;
  title: string;
  context?: string;
  from: string;
  sessionId: string;
  turn: number;
}): string {
  const sections: string[] = [];
  const trimmedPrompt = params.prompt.trim();
  if (trimmedPrompt !== params.title) {
    sections.push(trimmedPrompt);
  }
  if (params.context?.trim()) {
    const ctx = params.context.trim();
    sections.push(`上下文：\n${ctx.length > 3000 ? `${ctx.slice(0, 3000)}…` : ctx}`);
  }
  sections.push(
    `来源：${params.from} · 会话：${params.sessionId} #${params.turn} · 可直接在卡片提交或引用回复本消息`,
  );
  return sections.join("\n\n");
}

function feishuAppLockPath(appId: string): string | null {
  try {
    const id = canonicalAppId(appId);
    const uid = process.getuid?.();
    if (uid === undefined || !Number.isSafeInteger(uid) || uid < 0) return null;
    let runtimeDir: string;
    if (process.platform === "darwin") {
      const raw = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" })
        .trim()
        .replace(/\/+$/, "");
      if (!raw) return null;
      runtimeDir = realpathSync(raw);
    } else if (process.platform === "linux") {
      runtimeDir = `/run/user/${uid}`;
    } else {
      return null;
    }
    const lockName =
      process.platform === "darwin"
        ? `${id}-${createHash("sha256").update(id).digest("hex").slice(0, 12)}.lock`
        : `${id}.lock`;
    return join(runtimeDir, "overload-channel-locks", lockName);
  } catch {
    return null;
  }
}

export function isFeishuDaemonRunning(appId: string): boolean {
  const lockPath = feishuAppLockPath(appId);
  if (!lockPath || !existsSync(lockPath)) return false;
  try {
    const out =
      process.platform === "darwin"
        ? execFileSync(
            "/usr/bin/perl",
            [
              "-e",
              'use Fcntl ":flock"; open(my $fh, "<", $ARGV[0]) or exit 0; print "held" unless flock($fh, LOCK_EX | LOCK_NB);',
              lockPath,
            ],
            { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
          )
        : execFileSync(
            "sh",
            ["-c", 'command -v flock >/dev/null 2>&1 || exit 0; flock -n -E 73 "$1" true; [ $? -eq 73 ] && printf held', "sh", lockPath],
            { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
          );
    return out.trim() === "held";
  } catch {
    return false;
  }
}

export function resolveCliAskTarget(
  db: Database,
  options: { stateDir?: string; actor?: string } = {},
): CliAskResolvedTarget {
  const stateDir = options.stateDir?.trim() || defaultOverloadStateDir();
  const cfg: FeishuConfig | null = loadFeishuConfig({ stateDir });
  if (!cfg || !cfg.appId || !cfg.appSecret) {
    throw new Error(
      `Feishu credentials not configured in ${join(stateDir, "feishu.json")} (or FEISHU_APP_ID/FEISHU_APP_SECRET).`,
    );
  }

  ensureAdapterSchema(db);
  const explicitActor = options.actor?.trim();
  const authRoutes = toFeishuAuthorizationEntries(cfg).filter((r) => r.role !== "requester");

  const convRows = db
    .query("SELECT address, owner_id FROM conversations ORDER BY created_at DESC LIMIT 30")
    .all() as Array<{ address: string; owner_id: string }>;

  let matchedAddr: ChannelAddress | undefined;
  let matchedOwner: string | undefined;

  for (const row of convRows) {
    try {
      const parsed = JSON.parse(row.address) as Partial<ChannelAddress>;
      if (typeof parsed.instanceId === "string" && typeof parsed.chatId === "string" && parsed.chatId) {
        const tenantId = typeof parsed.tenantId === "string" ? parsed.tenantId : (cfg.tenantKey ?? "");
        if (cfg.ownerChatId && parsed.chatId === cfg.ownerChatId) {
          matchedAddr = { instanceId: parsed.instanceId, tenantId, chatId: parsed.chatId };
          matchedOwner = row.owner_id;
          break;
        }
        if (!matchedAddr && (!explicitActor || row.owner_id === explicitActor)) {
          matchedAddr = { instanceId: parsed.instanceId, tenantId, chatId: parsed.chatId };
          matchedOwner = row.owner_id;
        }
      }
    } catch {}
  }

  let matchedRouteOwner: string | undefined;
  if (matchedAddr) {
    const route = authRoutes.find((r) => r.chatId === matchedAddr!.chatId);
    if (route) {
      matchedRouteOwner = route.ownerId;
      if (!matchedAddr.tenantId && route.tenantId) {
        matchedAddr = { ...matchedAddr, tenantId: route.tenantId };
      }
    }
  } else if (authRoutes.length > 0) {
    const r = authRoutes[0]!;
    matchedAddr = {
      instanceId: r.instanceId,
      tenantId: r.tenantId || cfg.tenantKey || "",
      chatId: r.chatId,
    };
    matchedRouteOwner = r.ownerId;
  }

  if (!matchedAddr && cfg.ownerChatId) {
    matchedAddr = {
      instanceId: cfg.instanceId || process.env.FEISHU_INSTANCE_ID?.trim() || "default",
      tenantId: cfg.tenantKey || "",
      chatId: cfg.ownerChatId,
    };
  }

  if (!matchedAddr) {
    throw new Error(
      "Could not resolve owner Feishu chat_id. Send one message to the Overload Feishu bot or set ownerChatId in feishu.json.",
    );
  }

  // Match authorizeDaemonConversation's ownerId resolution so Feishu card callbacks always pass owner verification.
  const owner =
    explicitActor ||
    matchedRouteOwner ||
    matchedOwner ||
    cfg.ownerId ||
    cfg.ownerOpenId ||
    process.env.OVERLOAD_ACTOR?.trim();
  if (!owner) {
    throw new Error("Could not resolve Overload owner identity. Set OVERLOAD_ACTOR or ownerOpenId in feishu.json.");
  }

  return {
    appId: cfg.appId,
    appSecret: cfg.appSecret,
    owner,
    address: matchedAddr,
  };
}

function findSessionWork(db: Database, sessionId: string): Work | null {
  const sourceId = `cli-ask:session:${sessionId}`;
  const existingRow = db
    .query("SELECT work_id FROM control_works WHERE source='cli_ask' AND source_id=? LIMIT 1")
    .get(sourceId) as { work_id: string } | null;
  return existingRow ? getWork(db, existingRow.work_id) : null;
}

function ensureSessionWork(
  db: Database,
  sessionId: string,
  owner: string,
  title: string,
  cwd: string,
  now: number,
): Work {
  const existing = findSessionWork(db, sessionId);
  if (existing) return existing;
  const sourceId = `cli-ask:session:${sessionId}`;
  return createWork(
    db,
    {
      title: `CLI Ask · ${sessionId}: ${title}`.slice(0, 120),
      source: "cli_ask",
      source_id: sourceId,
      contract: {
        objective: `Through Overload Feishu channel, resolve operator ask session ${sessionId}.`,
        acceptance: [
          {
            id: "answer",
            kind: "artifact",
            description: "Operator reply recorded and returned to CLI caller.",
          },
        ],
        non_goals: ["Auto-answering human questions without explicit operator response"],
        scope: { cwd },
        budget: {},
        stop_conditions: [
          {
            id: "cancelled_or_expired",
            kind: "judgment",
            description: "Caller cancelled or timed out before operator replied.",
          },
        ],
        decision_owner: owner,
      },
    },
    now,
  );
}

function ensureAskConversation(
  db: Database,
  address: ChannelAddress,
  sessionId: string,
  owner: string,
  workId: string,
  rootMessageId: string | null,
  now: number,
): string {
  const targetAddress: ChannelAddress = rootMessageId
    ? {
        instanceId: address.instanceId,
        tenantId: address.tenantId,
        chatId: address.chatId,
        rootMessageId,
      }
    : {
        instanceId: address.instanceId,
        tenantId: address.tenantId,
        chatId: address.chatId,
      };
  const bindingKey = rootMessageId
    ? JSON.stringify([address.instanceId, address.tenantId, address.chatId, `cli-ask:${sessionId}`, `thread:${rootMessageId}`])
    : JSON.stringify([address.instanceId, address.tenantId, address.chatId, `cli-ask:${sessionId}`]);

  const existing = db
    .query("SELECT id FROM conversations WHERE binding_key=?")
    .get(bindingKey) as { id: string } | null;
  if (existing) {
    db.run("UPDATE conversations SET work_id=? WHERE id=? AND work_id IS NULL", [workId, existing.id]);
    return existing.id;
  }
  const id = randomUUID();
  db.run(
    "INSERT INTO conversations(id,binding_key,address,owner_id,work_id,coordinator_work_id,created_at) VALUES(?,?,?,?,?,?,?)",
    [id, bindingKey, JSON.stringify(targetAddress), owner, workId, null, now],
  );
  return id;
}

function listSessionAsks(db: Database, workId: string): AttentionItem[] {
  const rows = db
    .query(
      "SELECT item_id FROM control_attention WHERE work_id=? AND item_id LIKE 'cli-ask:%' ORDER BY created_at ASC, item_id ASC",
    )
    .all(workId) as Array<{ item_id: string }>;
  const items: AttentionItem[] = [];
  for (const row of rows) {
    const item = getAttention(db, row.item_id);
    if (item) items.push(item);
  }
  return items;
}

function getBindingMessageId(db: Database, itemId: string): string | null {
  const row = db
    .query("SELECT message_id FROM channel_card_bindings WHERE item_id=? LIMIT 1")
    .get(itemId) as { message_id: string | null } | null;
  return row?.message_id && isFeishuMessageAnchorId(row.message_id) ? row.message_id : null;
}

function findSessionRootAnchor(db: Database, items: readonly AttentionItem[]): string | null {
  for (const item of items) {
    const msgId = getBindingMessageId(db, item.item_id);
    if (msgId) return msgId;
  }
  return null;
}

function itemTurnNumber(item: AttentionItem): number {
  const t = item.evidence.turn;
  return typeof t === "number" && Number.isSafeInteger(t) && t > 0 ? t : 1;
}

async function flushAskCard(db: Database, channel: ChannelAdapter, itemId: string): Promise<void> {
  projectCardsOp(db, itemId);
  await flushDeliveriesOp(db, [channel], () => false, { itemId });
}

async function closeOpenAskItem(
  db: Database,
  channel: ChannelAdapter,
  item: AttentionItem,
  reason: "expired" | "cancelled",
  now: number,
): Promise<void> {
  const target = item.approval_id && item.consumer_owner ? getTarget(db, item.consumer_owner, item.approval_id) : null;
  if (target && target.state === "active") {
    if (reason === "cancelled") {
      cancelTarget(db, target.consumerOwner, target.approvalId, target.targetVersion);
    } else {
      closeTarget(db, target.consumerOwner, target.approvalId, "expired");
    }
  }
  const fresh = getAttention(db, item.item_id);
  if (fresh && fresh.state === "open") {
    try {
      supersedeAttentionById(
        db,
        fresh.item_id,
        fresh.revision,
        {
          reason: reason === "expired" ? "cli_ask_expired" : "cli_ask_cancelled",
          actor: "overload-cli-ask",
          evidence: {
            cli_ask_outcome: reason,
            closed_at: now,
          },
        },
        now,
      );
    } catch {}
  }
  try {
    await flushAskCard(db, channel, item.item_id);
  } catch {}
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeOptionsList(raw?: readonly string[]): string[] {
  if (!raw?.length) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export async function runAskCore(options: CliAskOptions, deps: CliAskDeps = {}): Promise<CliAskResult> {
  const nowFn = deps.now ?? Date.now;
  const sleepFn = deps.sleep ?? defaultSleep;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
  const sessionId = normalizeSessionId(options.session);
  const prompt = options.prompt?.trim() || undefined;
  const context = options.context?.trim() || undefined;
  const choiceOptions = normalizeOptionsList(options.options);
  const cwd = options.cwd?.trim() || process.cwd();
  const from = options.from?.trim() || basename(cwd) || "cli";

  const ownsDb = !deps.db;
  const db = deps.db ?? openMailbox(options.controlPath);

  try {
    ensureAdapterSchema(db);
    const targetInfo = deps.resolveTarget
      ? deps.resolveTarget()
      : resolveCliAskTarget(db, { stateDir: options.stateDir, actor: options.actor });

    const daemonCheck = deps.isDaemonRunning ?? isFeishuDaemonRunning;
    if (!options.noDaemonCheck && !options.noWait && !daemonCheck(targetInfo.appId)) {
      throw new Error(
        `Feishu daemon (app.overload.feishu) is not running for app ${targetInfo.appId}; replies cannot be received. Start the daemon or pass --no-daemon-check.`,
      );
    }

    const channel: ChannelAdapter =
      deps.channel ??
      new FeishuChannel({
        appId: targetInfo.appId,
        appSecret: targetInfo.appSecret,
        instanceId: targetInfo.address.instanceId,
        db,
      });

    const now = nowFn();
    const promptHash = prompt ? computePromptHash(prompt, context, choiceOptions) : undefined;
    const workTitle = prompt ? deriveShortTitle(prompt, options.title) : `Session ${sessionId}`;
    const existingWork = findSessionWork(db, sessionId);
    if (!existingWork && !prompt) {
      throw new Error(
        `Session "${sessionId}" has no open or answered ask. Provide -p "<prompt>" to ask a new question.`,
      );
    }
    const work = existingWork ?? ensureSessionWork(db, sessionId, targetInfo.owner, workTitle, cwd, now);

    // Expire any stale open asks in this session first.
    const existingItems = listSessionAsks(db, work.work_id);
    for (const item of existingItems) {
      if (item.state === "open" && item.expires_at !== null && item.expires_at <= now) {
        await closeOpenAskItem(db, channel, item, "expired", now);
      }
    }

    const refreshedItems = listSessionAsks(db, work.work_id);
    const maxTurn = refreshedItems.reduce((acc, item) => Math.max(acc, itemTurnNumber(item)), 0);
    let rootMessageId = findSessionRootAnchor(db, refreshedItems);
    const openItem = [...refreshedItems].reverse().find((item) => item.state === "open");

    let activeItem: AttentionItem;
    let reattached = false;

    if (openItem) {
      const openPromptHash = typeof openItem.evidence.prompt_hash === "string" ? openItem.evidence.prompt_hash : undefined;
      const samePrompt = !prompt || (promptHash !== undefined && openPromptHash === promptHash);
      if (samePrompt) {
        activeItem = openItem;
        reattached = true;
      } else if (options.replace) {
        await closeOpenAskItem(db, channel, openItem, "cancelled", now);
        activeItem = createNewAskTurn();
      } else {
        throw new Error(
          `Session "${sessionId}" already has an open ask (${openItem.item_id}). Run "overload ask --session ${sessionId}" to resume waiting, or pass --replace to cancel it and ask a new question.`,
        );
      }
    } else if (!prompt) {
      // Re-entering a session with no open ask and no new prompt: return latest answered turn if present.
      const latest = refreshedItems[refreshedItems.length - 1];
      if (latest?.approval_id && latest.consumer_owner) {
        const existingReceipt = getReceipt(db, latest.consumer_owner, latest.approval_id);
        if (existingReceipt) {
          const msgId = getBindingMessageId(db, latest.item_id);
          return {
            status: "answered",
            exitCode: 0,
            session: sessionId,
            askId: latest.item_id,
            turn: itemTurnNumber(latest),
            answer: existingReceipt.answer,
            actor: existingReceipt.actor,
            messageId: msgId,
            rootMessageId: rootMessageId ?? msgId,
            reattached: true,
          };
        }
      }
      throw new Error(
        `Session "${sessionId}" has no open or answered ask. Provide -p "<prompt>" to ask a new question.`,
      );
    } else {
      activeItem = createNewAskTurn();
    }

    function createNewAskTurn(): AttentionItem {
      const turn = maxTurn + 1;
      const itemId = buildAskItemId(sessionId, turn);
      const shortTitle = deriveShortTitle(prompt!, options.title);
      const detail = buildCardDetail({
        prompt: prompt!,
        title: shortTitle,
        context,
        from,
        sessionId,
        turn,
      });
      const expiresAt = now + timeoutMs;
      const hasChoices = choiceOptions.length > 0;
      const requestMethod: "input" | "select" | "confirm" = !hasChoices
        ? "input"
        : choiceOptions.length >= 2 && choiceOptions.length <= 4
          ? "select"
          : "confirm";
      // Allow both exact choice button values and freeform Feishu quote-replies.
      const targetOptions = hasChoices ? [...choiceOptions, FREEFORM_OPTION] : [FREEFORM_OPTION];
      const cardOptions = hasChoices ? [...choiceOptions] : [FREEFORM_OPTION];

      const convId = ensureAskConversation(
        db,
        targetInfo.address,
        sessionId,
        targetInfo.owner,
        work.work_id,
        rootMessageId,
        now,
      );

      const target = registerTarget(db, {
        consumerOwner: "extension",
        approvalId: itemId,
        question: prompt!,
        options: targetOptions,
        effect: "cli_ask_answer",
        scope: {
          gate: "cli_ask",
          session_id: sessionId,
          turn,
          prompt_hash: promptHash,
          from,
        },
        evidence: {
          session_id: sessionId,
          turn,
          prompt: prompt!,
          prompt_hash: promptHash,
          from,
          ...(context ? { context } : {}),
          request_method: requestMethod,
          toolCallId: itemId,
        },
        expiresAt,
        workId: work.work_id,
        contractRevision: work.revision,
        decisionMode: "human_only",
        toolCallId: itemId,
        attemptId: itemId,
      });

      const created = upsertAttention(
        db,
        {
          item_id: itemId,
          work_id: work.work_id,
          state: "open",
          effect_state: "not_started",
          urgency: "now",
          conclusion: shortTitle,
          trigger: `CLI ask (${from}) · session ${sessionId} #${turn}`,
          impact: detail,
          recommendation: choiceOptions[0] ?? null,
          options: cardOptions,
          owner: targetInfo.owner,
          expires_at: expiresAt,
          source_link: null,
          approval_id: itemId,
          consumer_owner: "extension",
          contract_revision: work.revision,
          decision_mode: "human_only",
          evidence: {
            session_id: sessionId,
            turn,
            prompt: prompt!,
            prompt_hash: promptHash,
            from,
            ...(context ? { context } : {}),
            request_method: requestMethod,
            target_version: target.targetVersion,
            gate_epoch: target.gateEpoch,
            toolCallId: itemId,
          },
        },
        now,
      );

      db.run("INSERT OR IGNORE INTO channel_card_bindings(item_id,conversation_id) VALUES(?,?)", [
        itemId,
        convId,
      ]);

      return created;
    }

    // Flush the card immediately (stateless HTTP via channel_deliveries) so Feishu shows it right away.
    await flushAskCard(db, channel, activeItem.item_id);

    const turn = itemTurnNumber(activeItem);
    const messageId = getBindingMessageId(db, activeItem.item_id);
    rootMessageId = rootMessageId ?? messageId;

    if (options.noWait) {
      return {
        status: "waiting",
        exitCode: 0,
        session: sessionId,
        askId: activeItem.item_id,
        turn,
        messageId,
        rootMessageId,
        expiresAt: activeItem.expires_at ?? now + timeoutMs,
        reattached,
      };
    }

    const expiresAt = activeItem.expires_at ?? now + timeoutMs;
    const targetVersion =
      typeof activeItem.evidence.target_version === "string" ? activeItem.evidence.target_version : "";
    const consumerOwner = activeItem.consumer_owner ?? "extension";
    const approvalId = activeItem.approval_id ?? activeItem.item_id;

    deps.onStatus?.(
      `[overload ask] session=${sessionId} turn=${turn} ${reattached ? "reattached" : "sent"}${messageId ? ` msg=${messageId}` : ""} waiting on Feishu...`,
    );

    // Poll local SQLite mailbox until answered, expired, cancelled, or signal aborted.
    for (;;) {
      const currentNow = nowFn();

      if (deps.signal?.aborted) {
        await closeOpenAskItem(db, channel, activeItem, "cancelled", currentNow);
        return {
          status: "cancelled",
          exitCode: 130,
          session: sessionId,
          askId: activeItem.item_id,
          turn,
          messageId: getBindingMessageId(db, activeItem.item_id) ?? messageId,
          rootMessageId,
          reason: "cancelled_by_caller",
        };
      }

      const outcome = consumeDecisionResult(db, {
        consumerOwner,
        approvalId,
        targetVersion,
        policyHash: "human",
        now: currentNow,
        liveValid: () => true,
        verifyScopeFingerprint: false,
        policyValid: () => false,
      });

      if (outcome.ok) {
        const rec = outcome.receipt;
        const observedAt = Math.max(currentNow, rec.consumedAt + 1);
        try {
          observeAndProjectReceiptEffect(db, {
            receiptId: rec.receiptId,
            toolCallId: activeItem.item_id,
            attemptId: activeItem.item_id,
            state: "succeeded",
            evidence: {
              cli_ask_answer: rec.answer,
              actor: rec.actor,
              session_id: sessionId,
              turn,
            },
            observedAt,
          });
        } catch {}
        try {
          await flushAskCard(db, channel, activeItem.item_id);
        } catch {}
        const finalMsgId = getBindingMessageId(db, activeItem.item_id) ?? messageId;
        return {
          status: "answered",
          exitCode: 0,
          session: sessionId,
          askId: activeItem.item_id,
          turn,
          answer: rec.answer,
          actor: rec.actor,
          messageId: finalMsgId,
          rootMessageId: rootMessageId ?? finalMsgId,
          reattached,
        };
      }

      if (outcome.reason === "already_consumed") {
        const existingReceipt = getReceipt(db, consumerOwner, approvalId);
        if (existingReceipt) {
          const finalMsgId = getBindingMessageId(db, activeItem.item_id) ?? messageId;
          return {
            status: "answered",
            exitCode: 0,
            session: sessionId,
            askId: activeItem.item_id,
            turn,
            answer: existingReceipt.answer,
            actor: existingReceipt.actor,
            messageId: finalMsgId,
            rootMessageId: rootMessageId ?? finalMsgId,
            reattached,
          };
        }
      }

      if (outcome.reason === "expired" || currentNow >= expiresAt) {
        await closeOpenAskItem(db, channel, activeItem, "expired", currentNow);
        return {
          status: "timeout",
          exitCode: 124,
          session: sessionId,
          askId: activeItem.item_id,
          turn,
          messageId: getBindingMessageId(db, activeItem.item_id) ?? messageId,
          rootMessageId,
          reason: "ask_expired",
        };
      }

      if (outcome.reason !== "not_ready") {
        return {
          status: "closed",
          exitCode: 1,
          session: sessionId,
          askId: activeItem.item_id,
          turn,
          messageId: getBindingMessageId(db, activeItem.item_id) ?? messageId,
          rootMessageId,
          reason: outcome.reason,
        };
      }

      const waitMs = Math.min(pollIntervalMs, Math.max(25, expiresAt - currentNow));
      await sleepFn(waitMs, deps.signal);
    }
  } finally {
    if (ownsDb) db.close();
  }
}

export function askUsage(): string {
  return [
    "usage: overload ask [-p <prompt>] [--session <id>] [--options <a,b,c>] [--context <text>]",
    "                    [--title <text>] [--from <label>] [--timeout <dur>] [--no-wait]",
    "                    [--replace] [--json] [--no-daemon-check]",
    "",
    "Examples:",
    '  overload ask -p "要不要直接发布 v2.3？" --options "发,缓一缓"',
    '  overload ask -p "第一步：选环境" --session deploy-1 --options "staging,prod"',
    '  overload ask -p "第二步：确认回滚窗口" --session deploy-1',
    "  overload ask --session deploy-1          # re-enter and wait for open/answered ask",
  ].join("\n");
}

export function parseAskCliArgs(argv: readonly string[]): CliAskOptions & { help?: boolean } {
  let prompt: string | undefined;
  let context: string | undefined;
  let title: string | undefined;
  let session: string | undefined;
  const options: string[] = [];
  let from: string | undefined;
  let timeoutMs: number | undefined;
  let noWait = false;
  let replace = false;
  let json = false;
  let noDaemonCheck = false;
  let actor: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      return { help: true };
    }
    const nextVal = (flag: string): string => {
      const val = argv[++i];
      if (val === undefined) throw new Error(`Missing value for ${flag}`);
      return val;
    };
    if (arg === "-p" || arg === "--prompt") {
      prompt = nextVal(arg);
    } else if (arg === "-s" || arg === "--session") {
      session = nextVal(arg);
    } else if (arg === "--options") {
      for (const part of nextVal(arg).split(",")) {
        if (part.trim()) options.push(part.trim());
      }
    } else if (arg === "--option") {
      const val = nextVal(arg).trim();
      if (val) options.push(val);
    } else if (arg === "--context") {
      context = nextVal(arg);
    } else if (arg === "--title") {
      title = nextVal(arg);
    } else if (arg === "--from") {
      from = nextVal(arg);
    } else if (arg === "--timeout") {
      timeoutMs = parseAskDurationMs(nextVal(arg));
    } else if (arg === "--actor") {
      actor = nextVal(arg);
    } else if (arg === "--no-wait") {
      noWait = true;
    } else if (arg === "--replace") {
      replace = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--no-daemon-check") {
      noDaemonCheck = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (!prompt && positional.length > 0) {
    prompt = positional.join(" ").trim();
  }

  return {
    ...(prompt ? { prompt } : {}),
    ...(context ? { context } : {}),
    ...(title ? { title } : {}),
    ...(session ? { session } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(from ? { from } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(actor ? { actor } : {}),
    noWait,
    replace,
    json,
    noDaemonCheck,
  };
}

async function readPipedStdin(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text || undefined;
}

export async function runAskCli(argv: readonly string[]): Promise<number> {
  let parsed: CliAskOptions & { help?: boolean };
  try {
    parsed = parseAskCliArgs(argv);
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    console.error(askUsage());
    return 2;
  }

  if (parsed.help) {
    console.log(askUsage());
    return 0;
  }

  const stdinText = await readPipedStdin();
  const prompt = parsed.prompt ?? stdinText;
  const context = parsed.prompt && stdinText
    ? (parsed.context ? `${parsed.context}\n\n${stdinText}` : stdinText)
    : parsed.context;

  if (!prompt && !parsed.session) {
    console.error("error: provide -p <prompt> (or stdin) or --session <id> to re-enter an existing session.");
    console.error(askUsage());
    return 2;
  }

  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const result = await runAskCore(
      {
        ...parsed,
        prompt,
        context,
      },
      {
        signal: controller.signal,
        onStatus: (line) => console.error(line),
      },
    );

    if (parsed.json) {
      console.log(JSON.stringify(result));
    } else if (result.status === "answered") {
      console.log(result.answer);
    } else if (result.status === "waiting") {
      console.log(result.session);
      console.error(
        `[overload ask] dispatched session=${result.session} ask_id=${result.askId} turn=${result.turn}${result.messageId ? ` msg=${result.messageId}` : ""}`,
      );
    } else {
      console.error(`[overload ask] ${result.status}: ${result.reason} (session=${result.session})`);
    }
    return result.exitCode;
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

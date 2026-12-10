import type { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { canonicalAppId } from "../adapters/app-lock";
import {
  loadFeishuConfig,
  toFeishuAuthorizationEntries,
  type FeishuConfig,
} from "../adapters/feishu-config";
import { isFeishuMessageAnchorId } from "../adapters/feishu-router";
import { ensureAdapterSchema } from "../adapters/store";
import type { ChannelAddress } from "../adapters/types";
import { createWork, getAttention, getWork } from "../control/store";
import type { AttentionItem, Work } from "../control/types";
import { defaultOverloadStateDir } from "../proactive/types";

export const CLI_ASK_PREFIX = "cli-ask:";
export const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60_000;

export interface CliAskResolvedTarget {
  readonly appId: string;
  readonly appSecret: string;
  readonly owner: string;
  readonly address: ChannelAddress;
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
            [
              "-c",
              'command -v flock >/dev/null 2>&1 || exit 0; flock -n -E 73 "$1" true; [ $? -eq 73 ] && printf held',
              "sh",
              lockPath,
            ],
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

export function findSessionWork(db: Database, sessionId: string): Work | null {
  const sourceId = `cli-ask:session:${sessionId}`;
  const existingRow = db
    .query("SELECT work_id FROM control_works WHERE source='cli_ask' AND source_id=? LIMIT 1")
    .get(sourceId) as { work_id: string } | null;
  return existingRow ? getWork(db, existingRow.work_id) : null;
}

export function ensureSessionWork(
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

export function ensureAskConversation(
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

export function listSessionAsks(db: Database, workId: string): AttentionItem[] {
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

export function getBindingMessageId(db: Database, itemId: string): string | null {
  const row = db
    .query("SELECT message_id FROM channel_card_bindings WHERE item_id=? LIMIT 1")
    .get(itemId) as { message_id: string | null } | null;
  return row?.message_id && isFeishuMessageAnchorId(row.message_id) ? row.message_id : null;
}

export function findSessionRootAnchor(db: Database, items: readonly AttentionItem[]): string | null {
  for (const item of items) {
    const msgId = getBindingMessageId(db, item.item_id);
    if (msgId) return msgId;
  }
  return null;
}

export function itemTurnNumber(item: AttentionItem): number {
  const t = item.evidence.turn;
  return typeof t === "number" && Number.isSafeInteger(t) && t > 0 ? t : 1;
}

export function resolveSessionExpiresAt(work: Work, items: readonly AttentionItem[]): number {
  let latest = 0;
  for (const item of items) {
    const direct = item.evidence.session_expires_at;
    if (typeof direct === "number" && Number.isFinite(direct)) {
      latest = Math.max(latest, direct);
    }
    const effects = Array.isArray(item.evidence.occurred_effects) ? item.evidence.occurred_effects : [];
    for (const eff of effects) {
      const exp = (eff as { evidence?: { session_expires_at?: unknown } } | undefined)?.evidence?.session_expires_at;
      if (typeof exp === "number" && Number.isFinite(exp)) {
        latest = Math.max(latest, exp);
      }
    }
  }
  if (latest > 0) return latest;
  const lastActivity = items.reduce((acc, item) => Math.max(acc, item.updated_at), work.updated_at);
  return lastActivity + DEFAULT_SESSION_TTL_MS;
}

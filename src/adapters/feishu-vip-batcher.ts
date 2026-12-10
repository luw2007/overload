/**
 * VIP Follow Signal Debounce & Cooldown Batcher + Native Feishu `applink` Builder.
 * Decision 4 (LOCKED): `5m-debounce-2h-cooldown` — batches VIP group discussion messages
 * with a 5-minute quiet debounce window and a 2-hour cooldown envelope, delivering a single
 * digest card with native Feishu `applink` deep links (strictly silent in public groups).
 */

import { enforceCardByteBudget } from "./card-budget";
import {
  FEISHU_CARD_HARD_LIMIT_BYTES,
  btnRow,
  escapeCardMarkdown,
  md,
  plain,
  urlBtn,
  type FeishuCardV2,
} from "./card-types";

export const VIP_DEBOUNCE_WINDOW_MS = 5 * 60 * 1000;
export const VIP_COOLDOWN_WINDOW_MS = 2 * 60 * 60 * 1000;

/** Builds a native Feishu `applink` deep link to open a chat (and optionally jump to a message). */
export function buildFeishuAppLink(params: { chatId: string; messageId?: string }): string {
  const query = new URLSearchParams({ openChatId: params.chatId.trim() });
  if (params.messageId?.trim()) {
    query.set("openMessageId", params.messageId.trim());
  }
  return `https://applink.feishu.cn/client/chat/open?${query.toString()}`;
}

export interface VipFollowSignalItem {
  readonly chatId: string;
  readonly senderOpenId: string;
  readonly messageId: string;
  readonly text: string;
  readonly occurredAtMs: number;
  readonly threadId?: string;
  readonly rootId?: string;
}

export interface VipDigestEnvelope {
  readonly chatId: string;
  readonly items: readonly VipFollowSignalItem[];
  readonly appLink: string;
  readonly card: FeishuCardV2;
  readonly fallbackText: string;
}

export function buildVipDigestCardV2(
  chatId: string,
  items: readonly VipFollowSignalItem[],
): { card: FeishuCardV2; appLink: string; fallbackText: string } {
  const latest = items[items.length - 1];
  const appLink = buildFeishuAppLink({ chatId, messageId: latest?.messageId });
  const previewLines = items.slice(-8).map((item, idx) => {
    const snippet = item.text.replace(/\s+/g, " ").trim().slice(0, 120) || "(附件/空消息)";
    return `${idx + 1}. **${escapeCardMarkdown(item.senderOpenId)}**：${escapeCardMarkdown(snippet)}`;
  });
  const omitted = Math.max(0, items.length - 8);
  if (omitted > 0) {
    previewLines.push(`> 其余 ${omitted} 条已折叠合并`);
  }

  const card = enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain(`👀 VIP 关注讨论摘要（${items.length} 条）`),
        subtitle: plain(`群聊 ${chatId} · 5m 去抖聚合 / 2h 冷却`),
        template: "orange",
      },
      body: {
        direction: "vertical",
        elements: [
          md(previewLines.join("\n")),
          btnRow([urlBtn("💬 在飞书中打开原讨论", appLink, "primary")]),
        ],
      },
    },
    appLink,
    FEISHU_CARD_HARD_LIMIT_BYTES,
  );
  const fallbackText = `VIP 关注讨论摘要（${items.length} 条，群 ${chatId}）：${latest?.text.slice(0, 80) ?? ""} — ${appLink}`;
  return { card, appLink, fallbackText };
}

interface ChatBucket {
  items: VipFollowSignalItem[];
  lastFlushedAt: number;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  dueAt: number;
}

export interface FeishuVipBatcherOptions {
  readonly debounceMs?: number;
  readonly cooldownMs?: number;
  readonly now?: () => number;
  readonly onFlush: (envelope: VipDigestEnvelope) => Promise<void> | void;
}

/**
 * Per-chat 5m debounce + 2h cooldown VIP signal batcher.
 * Guarantees rapid multi-message VIP discussions compress into one digest notification.
 */
export class FeishuVipDebounceBatcher {
  private readonly debounceMs: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly onFlush: (envelope: VipDigestEnvelope) => Promise<void> | void;
  private readonly buckets = new Map<string, ChatBucket>();
  private stopped = false;

  constructor(options: FeishuVipBatcherOptions) {
    this.debounceMs = options.debounceMs ?? VIP_DEBOUNCE_WINDOW_MS;
    this.cooldownMs = options.cooldownMs ?? VIP_COOLDOWN_WINDOW_MS;
    this.now = options.now ?? (() => Date.now());
    this.onFlush = options.onFlush;
  }

  enqueue(signal: VipFollowSignalItem): void {
    if (this.stopped) return;
    const nowMs = this.now();
    let bucket = this.buckets.get(signal.chatId);
    if (!bucket) {
      bucket = { items: [], lastFlushedAt: 0, debounceTimer: null, dueAt: Infinity };
      this.buckets.set(signal.chatId, bucket);
    }
    bucket.items.push(signal);
    if (bucket.debounceTimer) {
      clearTimeout(bucket.debounceTimer);
      bucket.debounceTimer = null;
    }
    const debounceTarget = nowMs + this.debounceMs;
    const cooldownTarget = bucket.lastFlushedAt > 0 ? bucket.lastFlushedAt + this.cooldownMs : 0;
    const nextFlushAt = Math.max(debounceTarget, cooldownTarget);
    bucket.dueAt = nextFlushAt;
    const delayMs = Math.max(0, nextFlushAt - nowMs);
    const timer = setTimeout(() => {
      void this.flushChat(signal.chatId);
    }, delayMs);
    timer.unref?.();
    bucket.debounceTimer = timer;
  }

  async flushDue(nowMs = this.now()): Promise<number> {
    let flushedCount = 0;
    for (const [chatId, bucket] of this.buckets.entries()) {
      if (bucket.items.length === 0) continue;
      if (nowMs >= bucket.dueAt) {
        const ok = await this.flushChat(chatId, nowMs);
        if (ok) flushedCount += 1;
      }
    }
    return flushedCount;
  }

  async flushChat(chatId: string, nowMs = this.now()): Promise<boolean> {
    const bucket = this.buckets.get(chatId);
    if (!bucket || bucket.items.length === 0) return false;
    if (bucket.debounceTimer) {
      clearTimeout(bucket.debounceTimer);
      bucket.debounceTimer = null;
    }
    if (bucket.lastFlushedAt > 0 && nowMs - bucket.lastFlushedAt < this.cooldownMs) {
      const remaining = bucket.lastFlushedAt + this.cooldownMs - nowMs;
      bucket.dueAt = nowMs + remaining;
      if (!this.stopped) {
        const timer = setTimeout(() => {
          void this.flushChat(chatId);
        }, remaining);
        timer.unref?.();
        bucket.debounceTimer = timer;
      }
      return false;
    }
    const drained = bucket.items.splice(0, bucket.items.length);
    bucket.lastFlushedAt = nowMs;
    bucket.dueAt = Infinity;
    const built = buildVipDigestCardV2(chatId, drained);
    await this.onFlush({
      chatId,
      items: drained,
      appLink: built.appLink,
      card: built.card,
      fallbackText: built.fallbackText,
    });
    return true;
  }

  pendingCount(chatId?: string): number {
    if (chatId) return this.buckets.get(chatId)?.items.length ?? 0;
    let total = 0;
    for (const bucket of this.buckets.values()) total += bucket.items.length;
    return total;
  }

  stop(): void {
    this.stopped = true;
    for (const bucket of this.buckets.values()) {
      if (bucket.debounceTimer) {
        clearTimeout(bucket.debounceTimer);
        bucket.debounceTimer = null;
      }
    }
  }
}

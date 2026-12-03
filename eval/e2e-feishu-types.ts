/**
 * Overload 2.0 飞书十场景端到端验收共享类型、断言辅助与内存桩通道。
 */

import type { Database } from "bun:sqlite";
import type { FeishuCardV2 } from "../src/adapters/cards-v2";
import type { FeishuPatchResult, FeishuSendResult, FeishuTransportPort } from "../src/adapters/feishu-ports";

export interface ChecklistScenarioResult {
  readonly id: string;
  readonly name: string;
  readonly mode: "dry-run" | "live";
  readonly passed: boolean;
  readonly durationMs: number;
  readonly summary: string;
  readonly passCriteria: string;
  readonly evidence?: Record<string, unknown>;
  readonly error?: string;
}

export interface ChecklistRunReport {
  readonly mode: "dry-run" | "live";
  readonly timestamp: string;
  readonly passedCount: number;
  readonly totalCount: number;
  readonly allPassed: boolean;
  readonly results: readonly ChecklistScenarioResult[];
}

export interface StubTransportCall {
  readonly op: "sendCard" | "replyCard" | "patchCard" | "recallMessage";
  readonly messageId?: string;
  readonly threadId?: string;
  readonly card?: FeishuCardV2;
  readonly replyToMessageId?: string;
}

export interface DryRunContext {
  readonly db: Database;
  readonly transport: MemoryFeishuTransport;
  readonly selfOpenId: string;
  readonly ownerOpenId: string;
  readonly p2pChatId: string;
  readonly bizGroupChatId: string;
  readonly seedTopic: (topicId: string, title: string) => { topicId: string; title: string };
  spawnedGroupTopicId: string;
  spawnedGroupRootOmId: string;
  spawnedGroupOmtId: string;
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export class MemoryFeishuTransport implements FeishuTransportPort {
  private seq = 0;
  readonly calls: StubTransportCall[] = [];
  readonly cardsByMessageId = new Map<string, FeishuCardV2>();
  readonly recalledMessageIds: string[] = [];

  async sendCard(input: { chatId: string; card: FeishuCardV2 }): Promise<FeishuSendResult> {
    this.seq += 1;
    const messageId = `om_stub_${this.seq}`;
    this.cardsByMessageId.set(messageId, input.card);
    this.calls.push({ op: "sendCard", messageId, card: input.card });
    return { messageId };
  }

  async replyCard(input: { replyToMessageId: string; card: FeishuCardV2 }): Promise<FeishuSendResult> {
    this.seq += 1;
    const messageId = `om_stub_reply_${this.seq}`;
    const threadId = `omt_stub_thread_${this.seq}`;
    this.cardsByMessageId.set(messageId, input.card);
    this.calls.push({
      op: "replyCard",
      messageId,
      threadId,
      replyToMessageId: input.replyToMessageId,
      card: input.card,
    });
    return { messageId, threadId };
  }

  async patchCard(input: { messageId: string; card: FeishuCardV2 }): Promise<FeishuPatchResult> {
    this.cardsByMessageId.set(input.messageId, input.card);
    this.calls.push({ op: "patchCard", messageId: input.messageId, card: input.card });
    return { messageId: input.messageId };
  }

  async recallMessage(messageId: string): Promise<void> {
    this.recalledMessageIds.push(messageId);
    this.calls.push({ op: "recallMessage", messageId });
  }
}

export async function runScenario(
  id: string,
  name: string,
  passCriteria: string,
  mode: "dry-run" | "live",
  fn: () => Promise<{ summary: string; evidence?: Record<string, unknown> }>,
): Promise<ChecklistScenarioResult> {
  const started = Date.now();
  try {
    const out = await fn();
    return {
      id,
      name,
      mode,
      passed: true,
      durationMs: Date.now() - started,
      summary: out.summary,
      passCriteria,
      evidence: out.evidence,
    };
  } catch (err) {
    return {
      id,
      name,
      mode,
      passed: false,
      durationMs: Date.now() - started,
      summary: "FAILED",
      passCriteria,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

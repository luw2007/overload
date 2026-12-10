import type { Database } from "bun:sqlite";
import { buildSpawnRootCard, assertOkResponse } from "./feishu-cardkit";
import { field, requiredString, type FeishuChannelConfig, type FeishuRawClient } from "./feishu-helpers";
import {
  createFeishuTransportPortFromClient,
  type FeishuRawClientLike,
} from "./feishu-transport-adapter";
import { spawnTopicThreadTx } from "./feishu-thread-tx";
import { buildFeishuAppLink } from "./feishu-vip-batcher";
import type { OutboundLedgerEntry } from "./store";
import type { ChannelAddress } from "./types";

function rawMessageId(response: unknown): string {
  assertOkResponse(response);
  return requiredString(field(field(response, "data"), "message_id"), "message_id");
}

export async function executeSpawnTopicThread(
  client: FeishuRawClient,
  config: FeishuChannelConfig,
  address: Pick<ChannelAddress, "instanceId" | "tenantId" | "chatId">,
  opts: {
    label: string;
    sourceBriefId?: string;
    cwd?: string;
    promptText: string;
    uuid: string;
    workId?: string;
    db?: Database;
    topicId?: string;
    guardrails?: ReadonlyArray<string>;
    recordLedger?: (entry: OutboundLedgerEntry) => void;
    onInitThread?: (rootMessageId: string) => Promise<void>;
  },
): Promise<{ rootMessageId: string; threadId?: string }> {
  const resolvedDb = opts.db ?? config.db;
  if (resolvedDb && opts.topicId) {
    const txResult = await spawnTopicThreadTx({
      db: resolvedDb,
      transport: createFeishuTransportPortFromClient(client as unknown as FeishuRawClientLike),
      chatId: address.chatId,
      topicId: opts.topicId,
      workId: opts.workId,
      title: opts.label,
      workspaceSummary: opts.cwd ?? "default",
      workspacePath: opts.cwd ?? "",
      guardrails: opts.guardrails ?? [],
      buildThreadUrl: (_threadId, m0MessageId) =>
        buildFeishuAppLink({ chatId: address.chatId, messageId: m0MessageId }),
    });
    if (!txResult.ok) {
      throw new Error(`spawn_topic_thread_tx_failed:${txResult.stage}:${txResult.error}`);
    }
    const ledgerEntry: OutboundLedgerEntry = {
      messageId: txResult.m0MessageId,
      chatId: address.chatId,
      rootMessageId: txResult.m0MessageId,
      workId: opts.workId ?? null,
      cardKind: "spawn_root",
      identityMode: "bot",
    };
    if (opts.recordLedger) opts.recordLedger(ledgerEntry);
    else config.recordOutbound?.(ledgerEntry);
    return { rootMessageId: txResult.m0MessageId, threadId: txResult.threadId };
  }
  const spawnCard = buildSpawnRootCard({
    label: opts.label,
    sourceMessageId: opts.sourceBriefId ?? opts.uuid,
    targetCwd: opts.cwd,
    promptText: opts.promptText,
  });
  const spawnRes = await client.im.v1.message.create({
    params: { receive_id_type: "chat_id" },
    data: {
      receive_id: address.chatId,
      msg_type: "interactive",
      content: JSON.stringify(spawnCard),
      uuid: opts.uuid,
    },
  });
  const rootMessageId = rawMessageId(spawnRes);
  const ledgerEntry: OutboundLedgerEntry = {
    messageId: rootMessageId,
    chatId: address.chatId,
    rootMessageId,
    workId: opts.workId ?? null,
    cardKind: "spawn_root",
    identityMode: "bot",
  };
  if (opts.recordLedger) opts.recordLedger(ledgerEntry);
  else config.recordOutbound?.(ledgerEntry);
  if (opts.onInitThread) {
    try {
      await opts.onInitThread(rootMessageId);
    } catch (err) {
      await client.im.v1.message.patch({
        path: { message_id: rootMessageId },
        data: {
          content: JSON.stringify({
            schema: "2.0",
            config: { wide_screen_mode: true, update_multi: true },
            header: { title: { tag: "plain_text", content: `话题初始化失败 · ${opts.label.slice(0, 32)}` }, template: "red" },
            body: { elements: [{ tag: "markdown", content: "话题初始化失败，请重试。" }] },
          }),
        },
      }).catch(() => {});
      throw err;
    }
  }
  return { rootMessageId };
}

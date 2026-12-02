/**
 * Layer 2A Port Definitions: Pure Feishu Channel Transport Ports
 * Decouples Wave 2A/2B modules from the concrete Feishu SDK via Dependency Inversion.
 */

import type { FeishuCardV2 } from "./cards-v2";
import { isFeishuMessageAnchorId, type FeishuChatMetaInput } from "./feishu-router";

export type FeishuReceiveIdType =
  | "chat_id"
  | "open_id"
  | "user_id"
  | "union_id"
  | "email";

/**
 * Reply target anchor for Feishu message replies.
 * `replyToMessageId` MUST be a valid message anchor (`om_*`), NEVER a thread ID (`omt_*`).
 */
export interface FeishuReplyAnchor {
  readonly replyToMessageId: string;
  readonly replyInThread?: boolean | undefined;
  readonly chatId?: string | undefined;
}

/**
 * Standardized result returned by Feishu card send/reply operations.
 */
export interface FeishuSendResult {
  readonly messageId: string;
  readonly threadId?: string | undefined;
  readonly rootId?: string | undefined;
  readonly chatId?: string | undefined;
}

export interface FeishuSendCardRequest {
  readonly chatId: string;
  readonly card: FeishuCardV2;
  readonly receiveIdType?: FeishuReceiveIdType | undefined;
  readonly uuid?: string | undefined;
}

export interface FeishuReplyCardRequest extends FeishuReplyAnchor {
  readonly card: FeishuCardV2;
  readonly uuid?: string | undefined;
}

export interface FeishuPatchCardRequest {
  readonly messageId: string;
  readonly card: FeishuCardV2;
}

export interface FeishuChatInfo extends FeishuChatMetaInput {
  readonly chatId: string;
  readonly name?: string | undefined;
  readonly ownerId?: string | undefined;
}

/**
 * Pure transport port abstracting Feishu OpenAPI messaging & chat inspection.
 * Concrete SDK wiring lives exclusively in Wave 2B adapter glue.
 */
export interface FeishuTransportPort {
  sendCard(request: FeishuSendCardRequest): Promise<FeishuSendResult>;
  replyCard(request: FeishuReplyCardRequest): Promise<FeishuSendResult>;
  patchCard(request: FeishuPatchCardRequest): Promise<void>;
  recallMessage(messageId: string): Promise<void>;
  getChatInfo(chatId: string): Promise<FeishuChatInfo | null>;
}

/** Enforces that a reply target ID is a valid `om_*` message anchor (rejects `omt_*`). */
export function assertFeishuReplyAnchorId(id: string, label = "replyToMessageId"): string {
  const trimmed = typeof id === "string" ? id.trim() : "";
  if (!isFeishuMessageAnchorId(trimmed)) {
    throw new Error(
      `Invalid ${label}: expected "om_*" message anchor (never "omt_*"), got "${trimmed || "<empty>"}"`,
    );
  }
  return trimmed;
}

/** Replies with a CardKit v2 card only after validating the `om_*` reply anchor. */
export async function replyCardWithAnchorGuard(
  transport: FeishuTransportPort,
  request: FeishuReplyCardRequest,
): Promise<FeishuSendResult> {
  return transport.replyCard({
    ...request,
    replyToMessageId: assertFeishuReplyAnchorId(request.replyToMessageId),
  });
}

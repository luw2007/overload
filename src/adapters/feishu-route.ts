export type ChatContainerMode = "p2p" | "group" | "topic";

export type FeishuRouteInput = {
  chatMode: ChatContainerMode;
  senderType?: string;
  senderId?: string;
  botOpenId?: string;
  mentionedBot: boolean;
  inKnownThread: boolean;
  ambientWake?: boolean;
  followOpenIds?: ReadonlySet<string>;
  text: string;
};

export type FeishuRouteDecision =
  | { action: "ignore"; reason: "bot_or_echo" | "empty" | "group_not_mentioned" }
  | { action: "route"; wakeReason: "dm" | "mention" | "known_thread" | "vip_follow" | "ambient" };

/** Zero-token mechanical gate deciding whether an inbound Feishu message should wake any agent. */
export function decideFeishuRoute(input: FeishuRouteInput): FeishuRouteDecision {
  if (input.senderType === "app" || input.senderType === "bot") {
    return { action: "ignore", reason: "bot_or_echo" };
  }
  if (input.botOpenId && input.senderId && input.senderId === input.botOpenId) {
    return { action: "ignore", reason: "bot_or_echo" };
  }
  if (!input.text.trim()) {
    return { action: "ignore", reason: "empty" };
  }
  if (input.chatMode === "p2p") {
    return { action: "route", wakeReason: "dm" };
  }
  if (input.mentionedBot) {
    return { action: "route", wakeReason: "mention" };
  }
  if (input.inKnownThread) {
    return { action: "route", wakeReason: "known_thread" };
  }
  if (input.senderId && input.followOpenIds?.has(input.senderId)) {
    return { action: "route", wakeReason: "vip_follow" };
  }
  if (input.ambientWake === true) {
    return { action: "route", wakeReason: "ambient" };
  }
  return { action: "ignore", reason: "group_not_mentioned" };
}

const READ_ONLY_QUESTION_PREFIX = /^(为什么|为何|怎么查看|如何查看|解释|什么是|请问|帮我看看|查看一下|查一下|读一下|why\b|what\b|how to check\b|explain\b)/i;
const WRITE_INTENT_PATTERN =
  /(修改|改动|重构|删除|删掉|部署|发布|合并|提交|推送|重启|执行迁移|改配置|授权|新建|写入|改代码|修复并提交|\b(edit|modify|delete|remove|deploy|push|merge|commit|restart|migrate|write|apply|patch|create|update)\b)/i;

/** Classifies a group requester's message into read-only query vs mutating write request. */
export function classifyRequesterIntent(text: string): "read_only" | "write_request" {
  const trimmed = text.trim();
  if (!trimmed) return "read_only";
  if (READ_ONLY_QUESTION_PREFIX.test(trimmed) && !/(请|帮我)(修改|删除|部署|合并|推送|重启|写入)/.test(trimmed)) {
    return "read_only";
  }
  return WRITE_INTENT_PATTERN.test(trimmed) ? "write_request" : "read_only";
}

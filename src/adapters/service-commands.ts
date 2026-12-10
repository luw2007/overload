import type { Database } from "bun:sqlite";
import { cancelTarget, getTarget } from "../decision-bot/mailbox";
import {
  dropSessionSecret,
  endGrantsForSession,
} from "../decision-bot/permission-grants";
import { requestFullAccess, revokeSessionGrants } from "./grant-cards";
import { cancelSessionProcessGroupOp } from "./service-lifecycle-bridge";
import {
  acceptCommand,
  bindingKey,
  enqueueDelivery,
  type Conversation,
  type StoredTurn,
} from "./store";
import type { ChannelEvent, SessionHandle, SessionReference } from "./types";

type MessageEvent = Extract<ChannelEvent, { kind: "message" }>;

export function grantCommandOp(
  db: Database,
  token: string,
  event: MessageEvent,
  owner: string,
  command: string,
): void {
  db.transaction(() => {
    if (
      db
        .query("SELECT 1 FROM channel_inbound WHERE instance_id=? AND event_id=?")
        .get(event.identity.instanceId, event.eventId)
    ) {
      return;
    }
    const c = db
      .query("SELECT * FROM conversations WHERE binding_key=? AND owner_id=?")
      .get(bindingKey(event.address), owner) as Conversation | null;
    if (!c) throw new Error("conversation_not_found");
    const now = Date.now();
    const reply = (text: string) =>
      enqueueDelivery(db, c.id, `command:${event.eventId}`, event.address, text);
    const sessionId = c.session_reference
      ? (JSON.parse(c.session_reference) as SessionReference).sessionId
      : null;
    if (command === "/revoke") {
      const count = sessionId ? revokeSessionGrants(db, sessionId, owner, now) : 0;
      reply(count ? `已撤销 ${count} 项会话授权。` : "当前会话没有生效的授权。");
    } else {
      try {
        requestFullAccess(db, {
          owner,
          conversation: c,
          instanceId: event.identity.instanceId,
          token,
          now,
        });
        reply("已发出 Full access 确认卡，请在卡片上确认。");
      } catch (error) {
        reply(
          error instanceof Error && error.message === "grant_already_pending"
            ? "已有待确认的 Full access 请求。"
            : "当前没有由本实例持有的运行时，无法开启 Full access。",
        );
      }
    }
    db.run("INSERT INTO channel_inbound VALUES(?,?,?,?)", [
      event.identity.instanceId,
      event.eventId,
      JSON.stringify(event),
      event.receivedAt,
    ]);
  }).immediate();
}

export async function commandConversationOp(params: {
  db: Database;
  handles: Map<string, SessionHandle>;
  provider?: string;
  model?: string;
  allowedModels?: string[];
  event: MessageEvent;
  owner: string;
  command: string;
  workId: string | null;
}): Promise<void> {
  const { db, handles, event, owner, command, workId } = params;
  const accepted = acceptCommand(db, event, owner, workId);
  if (accepted.duplicate) return;
  const c = accepted.conversation;
  const address = event.address;
  const deliver = (text: string) =>
    enqueueDelivery(db, c.id, `command:${event.eventId}`, address, text);
  const model = c.model
    ? `${c.provider}/${c.model}`
    : params.model
      ? `${params.provider ?? "default"}/${params.model}`
      : "default";
  const status = `当前生效模型：${model}`;
  const allowedModels = params.allowedModels ?? [];
  if (command === "/help") {
    deliver(
      [
        "/help：查看帮助",
        "/new：保留历史；下一条普通消息启动全新运行时",
        "/model、/model status：查看当前生效模型",
        "/model <provider>：列出该 provider 可用模型",
        "/model <provider>/<model>：设置下次全新运行时模型",
        "/cancel：取消当前运行",
        "/next <指令>：将后续指令加入优先插队队列（/next clear 清空）；个人记忆/目标/专题/提醒直接用自然语言对话",
        `可用模型：${allowedModels.join("、") || "未配置"}`,
      ].join("\n"),
    );
    return;
  }
  if (command === "/model" || command === "/model status") {
    deliver(status);
    return;
  }
  if (command.startsWith("/model ")) {
    const value = command.slice(7).trim();
    if (!value.includes("/")) {
      const models = allowedModels.filter((entry) => entry.startsWith(`${value}/`));
      deliver(
        models.length
          ? `${value} 可用模型：${models.join("、")}`
          : `${value} 没有配置模型。`,
      );
      return;
    }
    if (!/^[^/\s]+\/[^/\s]+$/.test(value) || !allowedModels.includes(value)) {
      deliver("模型不允许；请使用 OVERLOAD_PI_ALLOWED_MODELS 中的 provider/model。");
      return;
    }
    if (c.session_reference) {
      deliver("已有运行时；请先 /new。");
      return;
    }
    const slash = value.indexOf("/");
    db.run("UPDATE conversations SET provider=?,model=? WHERE id=?", [
      value.slice(0, slash),
      value.slice(slash + 1),
      c.id,
    ]);
    deliver(`下次运行模型：${value}`);
    return;
  }
  const active = db
    .query(
      "SELECT 1 FROM conversation_turns WHERE conversation_id=? AND state IN ('submitting','running','blocked','cancelling','unknown')",
    )
    .get(c.id);
  if (active) {
    deliver("当前运行未结束，不能新建会话。");
    return;
  }
  if (c.session_reference) {
    const handle = handles.get(c.id);
    if (!handle) {
      deliver("运行时不归当前实例；不能新建会话。");
      return;
    }
    let reference: SessionReference;
    try {
      reference = JSON.parse(c.session_reference) as SessionReference;
    } catch {
      deliver("运行时引用无效；不能新建会话。");
      return;
    }
    try {
      await handle.close();
    } catch {
      deliver("关闭运行时失败；不能新建会话。");
      return;
    }
    handles.delete(c.id);
    db.transaction(() => {
      endGrantsForSession(db, reference.sessionId, "session_replaced");
      dropSessionSecret(db, reference.sessionId);
      db.run("DELETE FROM runtime_ownership WHERE session_id=?", [reference.sessionId]);
      db.run("UPDATE conversations SET session_reference=NULL WHERE id=?", [c.id]);
    })();
  }
  deliver("已新建会话；下一条消息将启动新的运行时。");
}

export async function cancelConversationOp(params: {
  db: Database;
  handles: Map<string, SessionHandle>;
  token: string;
  event: MessageEvent;
  owner: string;
}): Promise<void> {
  const { db, handles, token, event, owner } = params;
  const binding = bindingKey(event.address);
  const c = db
    .query("SELECT * FROM conversations WHERE binding_key=? AND owner_id=?")
    .get(binding, owner) as Conversation | null;
  if (!c) throw new Error("conversation_not_found");
  const handle = handles.get(c.id);
  const turn = db
    .transaction(() => {
      if (
        !db.run("INSERT OR IGNORE INTO channel_inbound VALUES(?,?,?,?)", [
          event.identity.instanceId,
          event.eventId,
          JSON.stringify(event),
          event.receivedAt,
        ]).changes
      ) {
        return null;
      }
      const active = db
        .query(
          "SELECT * FROM conversation_turns WHERE conversation_id=? AND state IN ('submitting','running','blocked','cancelling') ORDER BY sequence LIMIT 1",
        )
        .get(c.id) as StoredTurn | null;
      if (!active) {
        enqueueDelivery(
          db,
          c.id,
          "cancel:" + event.eventId,
          event.address,
          "当前没有可取消的运行。",
        );
        return null;
      }
      db.run(
        "UPDATE conversation_turns SET state='cancelling',reason='operator_cancel_requested' WHERE id=?",
        [active.id],
      );
      const decisions = db
        .query("SELECT item_id FROM runtime_decisions WHERE turn_id=?")
        .all(active.id) as { item_id: string }[];
      for (const decision of decisions) {
        const target = getTarget(db, "extension", decision.item_id);
        if (target) {
          cancelTarget(db, "extension", target.approvalId, target.targetVersion);
        }
        db.run(
          "UPDATE runtime_decisions SET dispatch_state='cancelled' WHERE item_id=? AND dispatch_state='pending'",
          [decision.item_id],
        );
      }
      return active;
    })
    .immediate();
  if (!turn) return;
  const lease = handle
    ? (db
        .query(
          "SELECT owner_token FROM runtime_ownership WHERE session_id=? AND expires_at>?",
        )
        .get(handle.reference.sessionId, Date.now()) as { owner_token: string } | null)
    : null;
  let reason = "现场不可连接；取消未确认。";
  if (handle && lease?.owner_token === token) {
    try {
      const result = await handle.cancel(turn.id);
      reason =
        result.state === "accepted"
          ? "取消已被运行时接受；等待终态。已发生或脱离进程组的副作用不保证停止。"
          : "取消未确认：" + (result.reason ?? result.state);
    } catch {
      reason = "取消结果未知；不会自动重跑。";
    }
  } else {
    const pgMessage = await cancelSessionProcessGroupOp(c.session_reference);
    if (pgMessage) reason = pgMessage;
  }
  enqueueDelivery(db, c.id, "cancel:" + event.eventId, event.address, reason);
}

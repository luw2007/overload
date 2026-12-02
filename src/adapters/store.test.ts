import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { acceptCommand, acceptMessage, bindingKey, ensureAdapterSchema } from "./store";
import type { ChannelAddress, ChannelEvent } from "./types";

const CHAT = "oc_3333333333333333333333333";
const ROOT = "om_33333333333333333333333333333333";
const REPLY = "om_44444444444444444444444444444444";
const TOPIC = "omt_1a3b99f9d2cfb2d2";
const base = { instanceId: "feishu-main", tenantId: "tenant", chatId: CHAT };

function db() {
 const db = new Database(":memory:");
 ensureAdapterSchema(db);
 return db;
}
function message(id: string, address: ChannelAddress): Extract<ChannelEvent, { kind: "message" }> {
 return {
  kind: "message",
  eventId: "ev-" + id,
  identity: { instanceId: "feishu-main", tenantId: "tenant", userId: "ou_owner" },
  address,
  messageId: id,
  text: "text " + id,
  receivedAt: 1_700_000_000_000,
 };
}

test("§11.1 a topic's first message and its follow-up map to one conversation", () => {
 const d = db();
 const first = acceptMessage(d, message(ROOT, { ...base, rootMessageId: ROOT }), "operator");
 const followUp = acceptMessage(d, message(REPLY, { ...base, rootMessageId: ROOT, threadId: TOPIC }), "operator");
 expect(followUp.conversationId).toBe(first.conversationId!);
 expect(d.query("SELECT binding_key FROM conversations").all()).toEqual([
  { binding_key: JSON.stringify(["feishu-main", "tenant", CHAT, ROOT]) },
 ]);
 expect(d.query("SELECT sequence,source_message_id FROM conversation_turns ORDER BY sequence").all()).toEqual([
  { sequence: 1, source_message_id: ROOT },
  { sequence: 2, source_message_id: REPLY },
 ]);
 // A slash command inside the topic resolves to the same conversation.
 const command = acceptCommand(d, { ...message("om_cmd", { ...base, rootMessageId: ROOT, threadId: TOPIC }), eventId: "ev-cmd" }, "operator");
 expect(command.conversation.id).toBe(first.conversationId!);
});

test("different roots in one chat stay separate conversations", () => {
 const d = db();
 const one = acceptMessage(d, message(ROOT, { ...base, rootMessageId: ROOT }), "operator");
 const two = acceptMessage(d, message(REPLY, { ...base, rootMessageId: REPLY }), "operator");
 expect(one.conversationId).not.toBe(two.conversationId);
});

test("addresses without a root keep the existing binding key, so stored conversations still match", () => {
 expect(bindingKey(base)).toBe(JSON.stringify(["feishu-main", "tenant", CHAT, null]));
 expect(bindingKey({ ...base, threadId: "thread-one" })).toBe(
  JSON.stringify(["feishu-main", "tenant", CHAT, "thread-one"]),
 );
 // A pre-split Feishu group conversation stored its root message in threadId; the new address keys the same.
 expect(bindingKey({ ...base, rootMessageId: ROOT, threadId: TOPIC })).toBe(bindingKey({ ...base, threadId: ROOT }));
});

test("existing card bindings migrate without inventing a delivered material basis", () => {
 const d = new Database(":memory:");
 try {
  d.exec("CREATE TABLE channel_card_bindings(item_id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,message_id TEXT,last_revision INTEGER NOT NULL DEFAULT 0,last_state TEXT)");
  d.run("INSERT INTO channel_card_bindings VALUES(?,?,?,?,?)", ["old", "conversation", "card", 3, "Awaiting decision"]);
  ensureAdapterSchema(d); ensureAdapterSchema(d);
  expect(d.query("SELECT * FROM channel_card_bindings").get()).toEqual({
   item_id: "old", conversation_id: "conversation", message_id: "card", last_revision: 3,
   last_state: "Awaiting decision", material_fingerprint: null, card_id: null, card_sequence: 0,
  });
 } finally { d.close(); }
});

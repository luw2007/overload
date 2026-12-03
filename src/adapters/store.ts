import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { isSchemaEnsured, markSchemaEnsured } from "../shared/sqlite";
import type {
 ChannelEvent,
 ChannelAddress,
 ChannelMessage,
 SessionReference,
} from "./types";

export type OutboundCardKind =
 | "brief"
 | "watch"
 | "decision"
 | "progress"
 | "turn_reply"
 | "spawn_root"
 | "action_message";

export interface OutboundLedgerEntry {
 messageId: string;
 chatId: string;
 rootMessageId?: string | null;
 threadId?: string | null;
 conversationId?: string | null;
 workId?: string | null;
 itemId?: string | null;
 cardKind: OutboundCardKind;
 identityMode?: "bot" | "user";
 createdAt?: number;
}

export function ensureAdapterSchema(db: Database): void {
 if (
  isSchemaEnsured(db, "adapter_cardkit_v4") &&
  db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_outbound_ledger'").get()
 ) {
  return;
 }
 db.exec(`
CREATE TABLE IF NOT EXISTS channel_inbound(instance_id TEXT NOT NULL,event_id TEXT NOT NULL,payload TEXT NOT NULL,received_at INTEGER NOT NULL,PRIMARY KEY(instance_id,event_id));
CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY,binding_key TEXT UNIQUE NOT NULL,address TEXT NOT NULL,owner_id TEXT NOT NULL,session_reference TEXT,work_id TEXT,coordinator_work_id TEXT,provider TEXT,model TEXT,cwd TEXT,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS conversation_turns(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,sequence INTEGER NOT NULL,text TEXT NOT NULL,state TEXT NOT NULL,output TEXT,reason TEXT,created_at INTEGER NOT NULL,started_at INTEGER,last_activity_at INTEGER,recovery_attempts INTEGER NOT NULL DEFAULT 0,priority INTEGER NOT NULL DEFAULT 0,source_message_id TEXT,received_reaction_id TEXT,reaction_state TEXT NOT NULL DEFAULT 'pending',UNIQUE(conversation_id,sequence));
CREATE TABLE IF NOT EXISTS channel_deliveries(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,business_key TEXT UNIQUE NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',message_id TEXT,attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,reason TEXT);
CREATE TABLE IF NOT EXISTS approval_channel_bindings(consumer_owner TEXT NOT NULL,approval_id TEXT NOT NULL,target_version TEXT NOT NULL,session_id TEXT NOT NULL,turn_id TEXT NOT NULL,tool_call_id TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'active',created_at INTEGER NOT NULL,PRIMARY KEY(consumer_owner,approval_id,target_version));
CREATE TABLE IF NOT EXISTS runtime_ownership(session_id TEXT PRIMARY KEY,owner_token TEXT NOT NULL,expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS channel_runtime_events(event_id TEXT NOT NULL,session_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session_id,event_id));
CREATE TABLE IF NOT EXISTS runtime_decisions(item_id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,turn_id TEXT NOT NULL,request_id TEXT NOT NULL,receipt_id TEXT,dispatch_state TEXT NOT NULL DEFAULT 'pending');
CREATE TABLE IF NOT EXISTS channel_card_bindings(item_id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,message_id TEXT,card_id TEXT,card_sequence INTEGER NOT NULL DEFAULT 0,last_revision INTEGER NOT NULL DEFAULT 0,last_state TEXT,material_fingerprint TEXT);
CREATE TABLE IF NOT EXISTS channel_outbound_ledger(
 message_id TEXT PRIMARY KEY,
 chat_id TEXT NOT NULL,
 root_message_id TEXT,
 thread_id TEXT,
 conversation_id TEXT,
 work_id TEXT,
 item_id TEXT,
 card_kind TEXT NOT NULL CHECK(card_kind IN ('brief','watch','decision','progress','turn_reply','spawn_root','action_message')),
 identity_mode TEXT NOT NULL DEFAULT 'bot' CHECK(identity_mode IN ('bot','user')),
 created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbound_ledger_work ON channel_outbound_ledger(work_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_outbound_ledger_conv ON channel_outbound_ledger(conversation_id, created_at DESC);
CREATE TABLE IF NOT EXISTS channel_progress(
 turn_id TEXT PRIMARY KEY,
 conversation_id TEXT NOT NULL,
 channel_instance_id TEXT NOT NULL,
 message_id TEXT,
 card_id TEXT,
 card_sequence INTEGER NOT NULL DEFAULT 0,
 streamed_output_len INTEGER NOT NULL DEFAULT 0,
 sent_title TEXT,
 create_state TEXT NOT NULL DEFAULT 'none' CHECK (create_state IN ('none','sending','sent','unknown','failed')),
 create_uuid TEXT NOT NULL,
 view_state TEXT NOT NULL DEFAULT 'queued',
 desired_version INTEGER NOT NULL DEFAULT 0 CHECK (desired_version >= 0),
 sent_version INTEGER NOT NULL DEFAULT 0 CHECK (sent_version >= 0),
 desired_hash TEXT,
 desired_view_json TEXT,
 last_activity_at INTEGER,
 last_activity_label TEXT,
 completed_tool_count INTEGER NOT NULL DEFAULT 0,
 last_patch_at INTEGER,
 patch_count INTEGER NOT NULL DEFAULT 0 CHECK (patch_count >= 0),
 next_at INTEGER NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 degraded INTEGER NOT NULL DEFAULT 0 CHECK (degraded IN (0,1)),
 reason TEXT,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 FOREIGN KEY (turn_id) REFERENCES conversation_turns(id),
 FOREIGN KEY (conversation_id) REFERENCES conversations(id),
 CHECK (desired_view_json IS NULL OR json_valid(desired_view_json)),
 CHECK (sent_version <= desired_version)
);
CREATE INDEX IF NOT EXISTS channel_progress_due ON channel_progress(next_at, turn_id) WHERE degraded=0 AND desired_version > sent_version;
CREATE INDEX IF NOT EXISTS conversations_created_at_id ON conversations(created_at DESC, id ASC);
`);
 const columns = new Set(
  (
   db.query("PRAGMA table_info(conversation_turns)").all() as { name: string }[]
  ).map((row) => row.name),
 );
 if (!columns.has("source_message_id"))
  db.exec("ALTER TABLE conversation_turns ADD COLUMN source_message_id TEXT");
 if (!columns.has("received_reaction_id"))
  db.exec(
   "ALTER TABLE conversation_turns ADD COLUMN received_reaction_id TEXT",
  );
 if (!columns.has("reaction_state"))
  db.exec(
   "ALTER TABLE conversation_turns ADD COLUMN reaction_state TEXT NOT NULL DEFAULT 'pending'",
  );
 if (!columns.has("started_at"))
  db.exec("ALTER TABLE conversation_turns ADD COLUMN started_at INTEGER");
 if (!columns.has("last_activity_at"))
  db.exec("ALTER TABLE conversation_turns ADD COLUMN last_activity_at INTEGER");
 if (!columns.has("recovery_attempts"))
  db.exec("ALTER TABLE conversation_turns ADD COLUMN recovery_attempts INTEGER NOT NULL DEFAULT 0");
 if (!columns.has("priority"))
  db.exec("ALTER TABLE conversation_turns ADD COLUMN priority INTEGER NOT NULL DEFAULT 0");
 const conversationColumns = new Set(
  (
   db.query("PRAGMA table_info(conversations)").all() as { name: string }[]
  ).map((column) => column.name),
 );
 if (!conversationColumns.has("provider"))
  db.exec("ALTER TABLE conversations ADD COLUMN provider TEXT");
 if (!conversationColumns.has("model"))
  db.exec("ALTER TABLE conversations ADD COLUMN model TEXT");
 if (!conversationColumns.has("coordinator_work_id"))
  db.exec("ALTER TABLE conversations ADD COLUMN coordinator_work_id TEXT");
 if (!conversationColumns.has("cwd"))
  db.exec("ALTER TABLE conversations ADD COLUMN cwd TEXT");
 const cardColumns = new Set(
  (db.query("PRAGMA table_info(channel_card_bindings)").all() as { name: string }[]).map((column) => column.name),
 );
 if (!cardColumns.has("material_fingerprint"))
  db.exec("ALTER TABLE channel_card_bindings ADD COLUMN material_fingerprint TEXT");
 if (!cardColumns.has("card_id"))
  db.exec("ALTER TABLE channel_card_bindings ADD COLUMN card_id TEXT");
 if (!cardColumns.has("card_sequence"))
  db.exec("ALTER TABLE channel_card_bindings ADD COLUMN card_sequence INTEGER NOT NULL DEFAULT 0");
 const progressColumns = new Set(
  (db.query("PRAGMA table_info(channel_progress)").all() as { name: string }[]).map((column) => column.name),
 );
 if (!progressColumns.has("card_id"))
  db.exec("ALTER TABLE channel_progress ADD COLUMN card_id TEXT");
 if (!progressColumns.has("card_sequence"))
  db.exec("ALTER TABLE channel_progress ADD COLUMN card_sequence INTEGER NOT NULL DEFAULT 0");
 if (!progressColumns.has("streamed_output_len"))
  db.exec("ALTER TABLE channel_progress ADD COLUMN streamed_output_len INTEGER NOT NULL DEFAULT 0");
 if (!progressColumns.has("sent_title"))
  db.exec("ALTER TABLE channel_progress ADD COLUMN sent_title TEXT");
 markSchemaEnsured(db, "adapter");
 markSchemaEnsured(db, "adapter_cardkit_v2");
 markSchemaEnsured(db, "adapter_cardkit_v3");
 markSchemaEnsured(db, "adapter_cardkit_v4");
}

export function recordOutboundMessage(db: Database, entry: OutboundLedgerEntry): void {
 ensureAdapterSchema(db);
 db.run(
  `INSERT INTO channel_outbound_ledger(
    message_id,chat_id,root_message_id,thread_id,conversation_id,work_id,item_id,card_kind,identity_mode,created_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(message_id) DO UPDATE SET
    root_message_id=COALESCE(excluded.root_message_id,channel_outbound_ledger.root_message_id),
    thread_id=COALESCE(excluded.thread_id,channel_outbound_ledger.thread_id),
    conversation_id=COALESCE(excluded.conversation_id,channel_outbound_ledger.conversation_id),
    work_id=COALESCE(excluded.work_id,channel_outbound_ledger.work_id),
    item_id=COALESCE(excluded.item_id,channel_outbound_ledger.item_id)`,
  [
   entry.messageId,
   entry.chatId,
   entry.rootMessageId ?? null,
   entry.threadId ?? null,
   entry.conversationId ?? null,
   entry.workId ?? null,
   entry.itemId ?? null,
   entry.cardKind,
   entry.identityMode ?? "bot",
   entry.createdAt ?? Date.now(),
  ],
 );
}

export type OutboundLedgerRow = {
 message_id: string;
 chat_id: string;
 root_message_id: string | null;
 thread_id: string | null;
 conversation_id: string | null;
 work_id: string | null;
 item_id: string | null;
 card_kind: OutboundCardKind;
};

export function lookupOutboundMessage(
 db: Database,
 messageId: string,
): OutboundLedgerRow | null {
 ensureAdapterSchema(db);
 return db
  .query("SELECT message_id,chat_id,root_message_id,thread_id,conversation_id,work_id,item_id,card_kind FROM channel_outbound_ledger WHERE message_id=?")
  .get(messageId) as OutboundLedgerRow | null;
}
// The root message is the conversation key, so a topic's first message and its follow-ups share one
// conversation. Addresses without a root (other channels, rows written before the split) keep keying on
// threadId, which is what every existing binding_key already holds.
export function bindingKey(address: ChannelAddress): string {
 return JSON.stringify([
  address.instanceId,
  address.tenantId,
  address.chatId,
  address.rootMessageId ?? address.threadId ?? null,
 ]);
}
export type Conversation = {
 id: string;
 binding_key: string;
 address: string;
 owner_id: string;
 session_reference: string | null;
 work_id: string | null;
 coordinator_work_id: string | null;
 provider: string | null;
 model: string | null;
 cwd?: string | null;
 created_at: number;
};
export type StoredTurn = {
 id: string;
 conversation_id: string;
 sequence: number;
 text: string;
 state: string;
 output: string | null;
 reason: string | null;
 created_at: number;
 started_at?: number | null;
 last_activity_at?: number | null;
 recovery_attempts?: number;
 priority?: number;
 source_message_id: string | null;
 received_reaction_id: string | null;
 reaction_state: "pending" | "active" | "done_pending" | "done";
};
export function acceptCommand(
 db: Database,
 event: Extract<ChannelEvent, { kind: "message" }>,
 ownerId: string,
 workId: string | null = null,
): { duplicate: boolean; conversation: Conversation } {
 return db.transaction(() => {
  const inserted = db.run(
   "INSERT OR IGNORE INTO channel_inbound VALUES(?,?,?,?)",
   [
    event.identity.instanceId,
    event.eventId,
    JSON.stringify(event),
    event.receivedAt,
   ],
  );
  const binding = bindingKey(event.address);
  let conversation = db
   .query("SELECT * FROM conversations WHERE binding_key=?")
   .get(binding) as Conversation | null;
  if (conversation && conversation.owner_id !== ownerId)
   throw new Error("conversation_owner_mismatch");
  if (conversation && conversation.coordinator_work_id !== workId)
   throw new Error("conversation_work_mismatch");
  if (!conversation) {
   const id = randomUUID();
   db.run(
    "INSERT INTO conversations(id,binding_key,address,owner_id,work_id,coordinator_work_id,cwd,created_at) VALUES(?,?,?,?,?,?,?,?)",
    [id, binding, JSON.stringify(event.address), ownerId, workId ?? event.spawnedWorkId ?? null, workId, event.cwd ?? null, event.receivedAt],
   );
   conversation = db
    .query("SELECT * FROM conversations WHERE id=?")
    .get(id) as Conversation;
  } else if (event.cwd && !conversation.cwd) {
   db.run("UPDATE conversations SET cwd=? WHERE id=?", [event.cwd, conversation.id]);
   conversation = db
    .query("SELECT * FROM conversations WHERE id=?")
    .get(conversation.id) as Conversation;
  }
  return { duplicate: !inserted.changes, conversation };
 })();
}
export function acceptMessage(
 db: Database,
 event: Extract<ChannelEvent, { kind: "message" }>,
 ownerId: string,
 workId: string | null = null,
 priority = 0,
): {
 duplicate: boolean;
 conversationId: string | null;
 turnId: string | null;
} {
 return db
  .transaction(() => {
   if (
    !event.eventId ||
    !event.text.trim() ||
    event.text.length > 100000 ||
    !event.address.chatId ||
    !ownerId
   )
    throw new Error("invalid_channel_message");
   const inserted = db.run(
    "INSERT OR IGNORE INTO channel_inbound VALUES(?,?,?,?)",
    [
     event.identity.instanceId,
     event.eventId,
     JSON.stringify(event),
     event.receivedAt,
    ],
   );
   if (!inserted.changes)
    return { duplicate: true, conversationId: null, turnId: null };
   const binding = bindingKey(event.address);
   let conversation = db
    .query("SELECT * FROM conversations WHERE binding_key=?")
    .get(binding) as Conversation | null;
   if (conversation && conversation.owner_id !== ownerId)
    throw new Error("conversation_owner_mismatch");
   if (conversation && conversation.coordinator_work_id !== workId)
    throw new Error("conversation_work_mismatch");
   if (!conversation) {
    const id = randomUUID();
    db.run(
     "INSERT INTO conversations(id,binding_key,address,owner_id,work_id,coordinator_work_id,cwd,created_at) VALUES(?,?,?,?,?,?,?,?)",
     [
      id,
      binding,
      JSON.stringify(event.address),
      ownerId,
      workId ?? event.spawnedWorkId ?? null,
      workId,
      event.cwd ?? null,
      event.receivedAt,
     ],
    );
    conversation = db
     .query("SELECT * FROM conversations WHERE id=?")
     .get(id) as Conversation;
   } else if (event.cwd && !conversation.cwd) {
    db.run("UPDATE conversations SET cwd=? WHERE id=?", [event.cwd, conversation.id]);
    conversation = db
     .query("SELECT * FROM conversations WHERE id=?")
     .get(conversation.id) as Conversation;
   }
   const row = db
    .query(
     "SELECT COALESCE(MAX(sequence),0)+1 n FROM conversation_turns WHERE conversation_id=?",
    )
    .get(conversation.id) as { n: number };
   const sequence = row.n;
   const turnId = randomUUID();
   db.run(
    "INSERT INTO conversation_turns(id,conversation_id,sequence,text,state,created_at,priority,source_message_id) VALUES(?,?,?,?,?,?,?,?)",
    [
     turnId,
     conversation.id,
     sequence,
     event.text,
     "queued",
     event.receivedAt,
     priority,
     event.messageId,
    ],
   );
   return { duplicate: false, conversationId: conversation.id, turnId };
  })
  .immediate();
}
export function clearQueuedTurns(db: Database, conversationId: string): number {
 return db.run(
  "DELETE FROM conversation_turns WHERE conversation_id=? AND state='queued'",
  [conversationId],
 ).changes;
}
export function bindSession(
 db: Database,
 conversationId: string,
 reference: SessionReference,
): void {
 const updated = db.run(
  "UPDATE conversations SET session_reference=? WHERE id=? AND session_reference IS NULL",
  [JSON.stringify(reference), conversationId],
 );
 if (!updated.changes) throw new Error("session_already_bound");
}
export function enqueueDelivery(
 db: Database,
 conversationId: string,
 businessKey: string,
 address: ChannelAddress,
 text: string,
 options: Pick<ChannelMessage, "replyTo" | "importance" | "terminal"> = {},
): void {
 const id = randomUUID();
 db.run(
  "INSERT OR IGNORE INTO channel_deliveries(id,conversation_id,business_key,payload) VALUES(?,?,?,?)",
  [
   id,
   conversationId,
   businessKey,
   JSON.stringify({ deliveryId: id, address, text, ...options }),
  ],
 );
}

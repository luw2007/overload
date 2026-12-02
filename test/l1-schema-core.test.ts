import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { ensurePersonalAgentSchema } from "../src/personal-agent/schema";
import {
  DEFAULT_MEMORY_DOC_MAX_BYTES,
  listMemoryRevisions,
  MEMORY_REVISION_HISTORY_LIMIT,
  patchMemoryDoc,
  PersonalMemoryStore,
  PROFILE_OWNER_MAX_BYTES,
  rollbackMemoryDoc,
  TopicWriteLockedError,
  utf8Bytes,
} from "../src/personal-agent/memory";
import {
  archiveTopicWithWriteLock,
  attachTopicFeishuThread,
  findTopicByFeishuAnchor,
  patchTopicNotes,
  PersonalTopicService,
  writeTopicNotes,
} from "../src/personal-agent/topics";
import {
  consumeGateAnswer,
  ensureDecisionBotSchema,
  getExternalMessageReceipt,
  getGateTarget,
  markExternalMessageRecalled,
  recordExternalMessageReceipt,
  submitGateAnswer,
  upsertGateTarget,
} from "../src/decision-bot/schema";
import {
  DEFAULT_EXCHANGE_TICKET_TTL_MS,
  ensureWebExchangeTicketsSchema,
  hashExchangeTicket,
  issueExchangeTicket,
  pruneExpiredExchangeTickets,
  redeemExchangeTicket,
} from "../src/web/auth-tickets";
import {
  consumeDecisionResult,
  ensureMailboxSchema,
  getTarget,
  receipt,
  registerTarget,
  writeHumanAnswer,
} from "../src/decision-bot/mailbox";
import type { ProactiveStore } from "../src/proactive/store";
import type { Task } from "../src/proactive/types";

/**
 * Lightweight in-SQLite ProactiveStore test harness backed by the real `bun:sqlite` Database
 * so `PersonalTopicService` can be exercised end-to-end inside atomic SQLite transactions.
 */
function createTopicStoreHarness(db: Database): ProactiveStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS proactive_tasks(
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      level INTEGER NOT NULL,
      priority INTEGER NOT NULL,
      status TEXT NOT NULL,
      dedupe_key TEXT UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS proactive_settings(
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS proactive_events(
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      entity_id TEXT,
      data TEXT,
      created_at TEXT NOT NULL
    );
  `);

  const harness = {
    database: db,
    atomic<T>(work: () => T): T {
      if (db.inTransaction) return work();
      return db.transaction(work).immediate();
    },
    createTask(input: Partial<Task> & { title: string; description: string }): Task {
      if (input.dedupeKey) {
        const existing = db
          .query("SELECT * FROM proactive_tasks WHERE dedupe_key=?")
          .get(input.dedupeKey) as Record<string, any> | null;
        if (existing) {
          return {
            id: existing.id,
            title: existing.title,
            description: existing.description,
            category: existing.category,
            level: existing.level,
            priority: existing.priority,
            status: existing.status,
            sourceIds: [],
            dependencies: [],
            createdAt: existing.created_at,
            updatedAt: existing.updated_at,
            attempts: 0,
            dedupeKey: existing.dedupe_key ?? undefined,
          };
        }
      }
      const id = input.id ?? randomUUID();
      const nowIso = new Date().toISOString();
      db.query(
        "INSERT INTO proactive_tasks(id,title,description,category,level,priority,status,dedupe_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
      ).run(
        id,
        input.title,
        input.description,
        input.category ?? "general",
        input.level ?? 2,
        input.priority ?? 2,
        input.status ?? "ready",
        input.dedupeKey ?? null,
        nowIso,
        nowIso,
      );
      return {
        id,
        title: input.title,
        description: input.description,
        category: input.category ?? "general",
        level: input.level ?? 2,
        priority: input.priority ?? 2,
        status: input.status ?? "ready",
        sourceIds: [],
        dependencies: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        attempts: 0,
        dedupeKey: input.dedupeKey,
      };
    },
    getTask(id: string): Task | undefined {
      const row = db
        .query("SELECT * FROM proactive_tasks WHERE id=?")
        .get(id) as Record<string, any> | null;
      if (!row) return undefined;
      return {
        id: row.id,
        title: row.title,
        description: row.description,
        category: row.category,
        level: row.level,
        priority: row.priority,
        status: row.status,
        sourceIds: [],
        dependencies: [],
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        attempts: 0,
      };
    },
    setSetting(key: string, value: unknown): void {
      const nowIso = new Date().toISOString();
      db.query(
        "INSERT INTO proactive_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      ).run(key, JSON.stringify(value), nowIso);
    },
    getSetting(key: string): unknown {
      const row = db
        .query("SELECT value FROM proactive_settings WHERE key=?")
        .get(key) as { value: string } | null;
      return row ? JSON.parse(row.value) : undefined;
    },
    addEvent(kind: string, message: string, entityId?: string, data?: unknown): string {
      const id = randomUUID();
      db.query("INSERT INTO proactive_events VALUES(?,?,?,?,?,?)").run(
        id,
        kind,
        message,
        entityId ?? null,
        data === undefined ? null : JSON.stringify(data),
        new Date().toISOString(),
      );
      return id;
    },
  };

  return harness as unknown as ProactiveStore;
}

describe("Layer 1 Schema Core (@l1-schema-core)", () => {
  test("1. Smooth idempotent migration of legacy SQLite tables and indexes", () => {
    const db = new Database(":memory:");

    // Seed pre-v2 legacy tables lacking new columns
    db.exec(`
      CREATE TABLE personal_memory_docs(
        resource TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 1,
        agent_writes TEXT NOT NULL DEFAULT 'enabled',
        deleted INTEGER NOT NULL DEFAULT 0,
        max_bytes INTEGER NOT NULL DEFAULT 16384,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(resource, doc_id)
      );
      CREATE TABLE personal_topics(
        topic_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        current_task_id TEXT,
        previous_task_ids TEXT NOT NULL DEFAULT '[]',
        last_invocation_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE approval_targets(
        consumer_owner TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        stable_id TEXT,
        request_uid TEXT,
        target_version TEXT NOT NULL,
        question TEXT NOT NULL,
        options TEXT NOT NULL,
        effect TEXT NOT NULL,
        scope TEXT NOT NULL,
        evidence TEXT NOT NULL,
        evidence_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        consumed_at INTEGER,
        outcome TEXT,
        PRIMARY KEY(consumer_owner, approval_id)
      );
      CREATE TABLE decision_receipts(
        receipt_id TEXT PRIMARY KEY,
        consumer_owner TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        target_version TEXT NOT NULL,
        answer TEXT NOT NULL,
        actor TEXT NOT NULL,
        attempt_id TEXT,
        consumed_at INTEGER NOT NULL,
        applied_at INTEGER,
        outcome TEXT,
        UNIQUE(consumer_owner, approval_id, target_version)
      );
      CREATE TABLE proactive_approvals(
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        action TEXT NOT NULL,
        digest TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        result TEXT
      );
    `);

    // Insert legacy rows (including one already-archived topic & one active topic)
    db.run(
      "INSERT INTO personal_memory_docs VALUES('topics','legacy-archived','Archived Topic','old notes','',2,'disabled',0,16384,'2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')",
    );
    db.run(
      "INSERT INTO personal_topics VALUES('legacy-archived','Archived Topic',NULL,'[]',NULL,'2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')",
    );
    db.run(
      "INSERT INTO personal_memory_docs VALUES('topics','legacy-open','Open Topic','active notes','',1,'enabled',0,16384,'2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')",
    );
    db.run(
      "INSERT INTO personal_topics VALUES('legacy-open','Open Topic',NULL,'[]',NULL,'2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')",
    );

    // Run migrations twice to verify strict idempotency
    ensurePersonalAgentSchema(db);
    ensurePersonalAgentSchema(db);
    ensureDecisionBotSchema(db);
    ensureDecisionBotSchema(db);
    ensureWebExchangeTicketsSchema(db);
    ensureWebExchangeTicketsSchema(db);

    const topicCols = new Set(
      (db.query("PRAGMA table_info(personal_topics)").all() as Array<{ name: string }>).map(c => c.name),
    );
    expect(topicCols.has("feishu_root_om_id")).toBe(true);
    expect(topicCols.has("feishu_omt_id")).toBe(true);
    expect(topicCols.has("allow_agent_writes")).toBe(true);

    // Legacy archived topic automatically receives allow_agent_writes = 0; open topic gets 1
    const archivedRow = db
      .query("SELECT allow_agent_writes FROM personal_topics WHERE topic_id='legacy-archived'")
      .get() as { allow_agent_writes: number };
    const openRow = db
      .query("SELECT allow_agent_writes FROM personal_topics WHERE topic_id='legacy-open'")
      .get() as { allow_agent_writes: number };
    expect(archivedRow.allow_agent_writes).toBe(0);
    expect(openRow.allow_agent_writes).toBe(1);

    const targetCols = new Set(
      (db.query("PRAGMA table_info(approval_targets)").all() as Array<{ name: string }>).map(c => c.name),
    );
    expect(targetCols.has("gate_epoch")).toBe(true);

    const receiptCols = new Set(
      (db.query("PRAGMA table_info(decision_receipts)").all() as Array<{ name: string }>).map(c => c.name),
    );
    expect(receiptCols.has("external_message_id")).toBe(true);
    expect(receiptCols.has("recalled_at")).toBe(true);
    expect(receiptCols.has("recall_actor")).toBe(true);

    const proactiveCols = new Set(
      (db.query("PRAGMA table_info(proactive_approvals)").all() as Array<{ name: string }>).map(c => c.name),
    );
    expect(proactiveCols.has("external_message_id")).toBe(true);
    expect(proactiveCols.has("recalled_at")).toBe(true);
    expect(proactiveCols.has("recall_actor")).toBe(true);

    const indexes = new Set(
      (db.query("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>).map(i => i.name),
    );
    expect(indexes.has("personal_topics_feishu_root_om_idx")).toBe(true);
    expect(indexes.has("personal_topics_feishu_omt_idx")).toBe(true);
    expect(indexes.has("personal_memory_revisions_lookup_idx")).toBe(true);
    expect(indexes.has("decision_receipts_ext_msg_idx")).toBe(true);
    expect(indexes.has("proactive_approvals_ext_msg_idx")).toBe(true);
    expect(indexes.has("web_exchange_tickets_expires_idx")).toBe(true);

    db.close();
  });

  test("2. Topic Feishu anchor binding & INV-05 archive write-lock ordering (blocks late agent writes, permits owner writes)", () => {
    const db = new Database(":memory:");
    const store = createTopicStoreHarness(db);
    const topics = new PersonalTopicService(store);

    const started = topics.startTopic({
      title: "Overload V2 Architecture",
      task: "Draft SQLite CAS contracts",
      invocationId: "inv-arch-001",
    });
    expect(started.status).toBe("started");
    if (started.status !== "started") throw new Error("expected started");

    const { topicId, taskId } = started;

    // Attach Feishu native thread anchors and verify reverse lookup by both om_id and omt_id
    const bound = attachTopicFeishuThread(db, {
      topicId,
      feishuRootOmId: "om_root_feishu_101",
      feishuOmtId: "omt_thread_feishu_202",
    });
    expect(bound).not.toBeNull();
    expect(bound?.feishuRootOmId).toBe("om_root_feishu_101");
    expect(bound?.feishuOmtId).toBe("omt_thread_feishu_202");
    expect(bound?.allowAgentWrites).toBe(true);

    expect(findTopicByFeishuAnchor(db, "om_root_feishu_101")?.id).toBe(topicId);
    expect(findTopicByFeishuAnchor(db, "omt_thread_feishu_202")?.id).toBe(topicId);
    expect(
      findTopicByFeishuAnchor(db, {
        feishuRootOmId: "om_root_feishu_101",
        feishuOmtId: "omt_thread_feishu_202",
      })?.id,
    ).toBe(topicId);
    expect(findTopicByFeishuAnchor(db, "om_nonexistent")).toBeNull();

    // Active worker can save initial notes before archival
    const workerInitial = topics.saveWorkerNotes(
      taskId,
      topicId,
      { text: "## Findings\n- Initial worker finding", summary: "v2 worker notes" },
      "1",
    );
    expect(workerInitial.status).toBe("saved");
    if (workerInitial.status !== "saved") throw new Error("expected saved");
    const preArchiveRev = workerInitial.revision; // "2"

    // INV-05 verification: inside onAfterWriteLock (during worker teardown), allow_agent_writes=0
    // MUST ALREADY be committed in SQLite, and an in-flight late worker write MUST throw TopicWriteLockedError!
    const orderingEvents: string[] = [];
    const archivedRes = topics.archiveTopic(topicId, {
      expectedRevision: preArchiveRev,
      onAfterWriteLock: ctx => {
        const rawLock = db
          .query("SELECT allow_agent_writes FROM personal_topics WHERE topic_id=?")
          .get(ctx.topicId) as { allow_agent_writes: number };
        orderingEvents.push(`lock_seen:${rawLock.allow_agent_writes}`);

        // Simulate late in-flight worker tool callback firing right during teardown
        expect(() =>
          topics.saveWorkerNotes(
            taskId,
            topicId,
            { text: "## Findings\n- Contaminated by late worker!" },
            "3",
          ),
        ).toThrow(TopicWriteLockedError);
        orderingEvents.push("late_worker_blocked");
      },
    });

    expect(archivedRes.status).toBe("saved");
    expect(orderingEvents).toEqual(["lock_seen:0", "late_worker_blocked"]);

    const postArchiveDoc = topics.getTopicDetail(topicId)!;
    expect(postArchiveDoc.topic.archived).toBe(true);
    expect(postArchiveDoc.topic.allowAgentWrites).toBe(false);
    expect(postArchiveDoc.document.text).toBe("## Findings\n- Initial worker finding");

    // All agent write entrypoints (writeTopicNotes, patchTopicNotes, memory.replace, patchMemoryDoc) must hard-throw
    expect(() =>
      writeTopicNotes(db, {
        topicId,
        text: "agent overwrite",
        expectedRevision: postArchiveDoc.document.revision,
        actor: "agent",
      }),
    ).toThrow(TopicWriteLockedError);

    expect(() =>
      patchTopicNotes(db, {
        topicId,
        expectedRevision: postArchiveDoc.document.revision,
        actor: "agent",
        operation: { op: "append_bullet", heading: "Findings", bullet: "Late agent bullet" },
      }),
    ).toThrow(TopicWriteLockedError);

    expect(() =>
      patchMemoryDoc(db, {
        docKey: `topics/${topicId}`,
        expectedRevision: postArchiveDoc.document.revision,
        actor: "agent",
        operation: { op: "append_bullet", heading: "Findings", bullet: "Late agent patch" },
      }),
    ).toThrow(TopicWriteLockedError);

    // Owner manual edits (both full replace and partial CAS patch) MUST still succeed on archived topics!
    const ownerPatched = patchTopicNotes(db, {
      topicId,
      expectedRevision: postArchiveDoc.document.revision,
      actor: "owner",
      operation: {
        op: "append_bullet",
        heading: "Findings",
        bullet: "Owner post-archive annotation",
      },
    });
    expect(ownerPatched.ok).toBe(true);
    if (!ownerPatched.ok) throw new Error("expected owner patch ok");
    expect(ownerPatched.content).toContain("- Owner post-archive annotation");

    const ownerReplaced = writeTopicNotes(db, {
      topicId,
      text: `${ownerPatched.content}\n\n## Conclusion\nClosed cleanly by owner.`,
      expectedRevision: String(ownerPatched.revision),
      actor: "owner",
    });
    expect(ownerReplaced.status).toBe("saved");

    // Even if terminateWorker throws during archival of another topic, allow_agent_writes=0 stays committed
    const started2 = topics.startTopic({
      title: "Resilient Archive Topic",
      task: "Check callback failure isolation",
      invocationId: "inv-arch-002",
    });
    if (started2.status !== "started") throw new Error("expected started2");
    expect(() =>
      archiveTopicWithWriteLock(db, {
        topicId: started2.topicId,
        terminateWorker: () => {
          throw new Error("worker process already exited");
        },
      }),
    ).toThrow("worker process already exited");

    const lockedDespiteCallbackError = db
      .query("SELECT allow_agent_writes FROM personal_topics WHERE topic_id=?")
      .get(started2.topicId) as { allow_agent_writes: number };
    expect(lockedDespiteCallbackError.allow_agent_writes).toBe(0);

    db.close();
  });

  test("3. patchMemoryDoc operators, CAS conflict details, UTF-8 byte caps, 20-version pruning & rollbackMemoryDoc", () => {
    const db = new Database(":memory:");
    const memory = new PersonalMemoryStore(db);
    const core = memory.ensureCoreDocuments();

    expect(core.profile.revision).toBe("1");
    expect(core.memory.revision).toBe("1");

    // 3a. append_bullet creates missing ## Heading section and appends subsequent bullets cleanly
    const p1 = patchMemoryDoc(db, {
      docKey: "profile/owner",
      expectedRevision: 1,
      actor: "owner",
      summary: "add preferences",
      operations: [
        { op: "append_bullet", heading: "Communication", bullet: "Prefer concise Chinese" },
        { op: "append_bullet", heading: "## Communication", bullet: "- Show exact SQLite diffs" },
        { op: "append_bullet", heading: "Schedule", bullet: "Focus block 09:30-12:00" },
      ],
    });
    expect(p1.ok).toBe(true);
    if (!p1.ok) throw new Error("p1 failed");
    expect(p1.revision).toBe(2);
    expect(p1.content).toBe(
      [
        "## Communication",
        "- Prefer concise Chinese",
        "- Show exact SQLite diffs",
        "",
        "## Schedule",
        "- Focus block 09:30-12:00",
      ].join("\n"),
    );

    // 3b. replace_bullet replaces exact bullet and leaves other sections intact
    const p2 = patchMemoryDoc(db, {
      docKey: "profile/owner",
      expectedRevision: 2,
      operation: {
        op: "replace_bullet",
        heading: "Communication",
        oldBullet: "Prefer concise Chinese",
        newBullet: "Prefer structured Chinese with runnable commands",
      },
    });
    expect(p2.ok).toBe(true);
    if (!p2.ok) throw new Error("p2 failed");
    expect(p2.revision).toBe(3);
    expect(p2.content).toContain("- Prefer structured Chinese with runnable commands");
    expect(p2.content).not.toContain("- Prefer concise Chinese");

    // Missing bullet returns structured rejection without mutating revision
    const missingBullet = patchMemoryDoc(db, {
      docKey: "profile/owner",
      expectedRevision: 3,
      operation: {
        op: "replace_bullet",
        oldBullet: "Non-existent bullet",
        newBullet: "Should not apply",
      },
    });
    expect(missingBullet.ok).toBe(false);
    if (missingBullet.ok || missingBullet.status !== "rejected") throw new Error("expected rejected");
    expect(missingBullet.reason).toBe("target_not_found");
    expect(memory.get("profile", "owner")?.revision).toBe("3");

    // 3c. upsert_section replaces existing section and appends new section
    const p3 = patchMemoryDoc(db, {
      docKey: "profile/owner",
      expectedRevision: 3,
      operations: [
        {
          op: "upsert_section",
          heading: "Schedule",
          content: "- Deep work 09:00-12:00\n- Quiet hours after 22:30",
        },
        {
          op: "upsert_section",
          heading: "Tech Stack",
          content: "- Bun + SQLite WAL/IMMEDIATE\n- Feishu CardKit v2",
        },
      ],
    });
    expect(p3.ok).toBe(true);
    if (!p3.ok) throw new Error("p3 failed");
    expect(p3.revision).toBe(4);
    expect(p3.content).toContain("## Schedule\n- Deep work 09:00-12:00\n- Quiet hours after 22:30");
    expect(p3.content).toContain("## Tech Stack\n- Bun + SQLite WAL/IMMEDIATE\n- Feishu CardKit v2");
    expect(p3.content).not.toContain("Focus block 09:30-12:00");

    // 3d. CAS optimistic lock conflict returns latest currentRevision & currentContent without overwriting
    const conflict = patchMemoryDoc(db, {
      docKey: "profile/owner",
      expectedRevision: 2, // stale!
      operation: { op: "append_bullet", heading: "Communication", bullet: "Stale write" },
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok || conflict.status !== "conflict") throw new Error("expected conflict");
    expect(conflict.currentRevision).toBe(4);
    expect(conflict.currentContent).toBe(p3.content);
    expect(memory.get("profile", "owner")?.text).toBe(p3.content);

    // 3e. Byte cap guard: profile/owner defaults to 4096 UTF-8 bytes; other docs default to 32768 bytes
    const multiByteLine = "中".repeat(1500); // 4500 UTF-8 bytes (> 4096)
    expect(utf8Bytes(multiByteLine)).toBe(4500);

    const profileTooLarge = patchMemoryDoc(db, {
      docKey: "profile/owner",
      expectedRevision: 4,
      operation: { op: "append_bullet", heading: "Overflow", bullet: multiByteLine },
    });
    expect(profileTooLarge.ok).toBe(false);
    if (profileTooLarge.ok || profileTooLarge.status !== "rejected") throw new Error("expected too_large");
    expect(profileTooLarge.reason).toBe("too_large");
    expect(profileTooLarge.maxBytes).toBe(PROFILE_OWNER_MAX_BYTES);

    // Configurable override allows larger payload when explicitly requested
    const customCapAllowed = patchMemoryDoc(db, {
      docKey: "memory/default",
      expectedRevision: 1,
      operation: { op: "append_bullet", heading: "Notes", bullet: multiByteLine },
    });
    expect(customCapAllowed.ok).toBe(true);

    const memoryTooLarge = patchMemoryDoc(db, {
      docKey: "memory/default",
      expectedRevision: 2,
      operation: { op: "upsert_section", heading: "Huge", content: "x".repeat(DEFAULT_MEMORY_DOC_MAX_BYTES + 100) },
    });
    expect(memoryTooLarge.ok).toBe(false);
    if (memoryTooLarge.ok || memoryTooLarge.status !== "rejected") throw new Error("expected memory too_large");
    expect(memoryTooLarge.reason).toBe("too_large");
    expect(memoryTooLarge.maxBytes).toBe(DEFAULT_MEMORY_DOC_MAX_BYTES);

    // 3f. Automatic pruning to latest 20 revisions & rollbackMemoryDoc
    let rev = 2;
    for (let i = 1; i <= 24; i++) {
      const res = patchMemoryDoc(db, {
        docKey: "memory/default",
        expectedRevision: rev,
        actor: i % 2 === 0 ? "agent" : "owner",
        summary: `step-${i}`,
        operation: { op: "upsert_section", heading: "Counter", content: `- Step ${i}` },
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(`step ${i} failed`);
      rev = res.revision;
    }

    const history = listMemoryRevisions(db, "memory/default");
    expect(history.length).toBe(MEMORY_REVISION_HISTORY_LIMIT); // strictly 20
    expect(history[0]!.revision).toBe(rev); // newest first (26)
    expect(history[history.length - 1]!.revision).toBe(rev - MEMORY_REVISION_HISTORY_LIMIT + 1); // 7

    // Rollback with stale expectedRevision returns conflict
    const rbConflict = rollbackMemoryDoc(db, {
      docKey: "memory/default",
      toRevision: 10,
      expectedRevision: rev - 1,
    });
    expect(rbConflict.ok).toBe(false);
    if (rbConflict.ok || rbConflict.status !== "conflict") throw new Error("expected rollback conflict");
    expect(rbConflict.currentRevision).toBe(rev);

    // Rollback to r10 restores exact snapshot content and advances revision to 27
    const targetSnap = history.find(h => h.revision === 10)!;
    const rbOk = rollbackMemoryDoc(db, {
      docKey: "memory/default",
      toRevision: 10,
      expectedRevision: rev,
      actor: "owner",
    });
    expect(rbOk.ok).toBe(true);
    if (!rbOk.ok) throw new Error("expected rollback ok");
    expect(rbOk.revision).toBe(rev + 1);
    expect(rbOk.restoredFromRevision).toBe(10);
    expect(rbOk.content).toBe(targetSnap.content);
    expect(memory.get("memory", "default")?.text).toBe(targetSnap.content);
    expect(listMemoryRevisions(db, "memory/default").length).toBe(MEMORY_REVISION_HISTORY_LIMIT);

    db.close();
  });

});

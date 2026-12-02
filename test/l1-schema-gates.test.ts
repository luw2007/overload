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
  test("4. Gate epoch non-destructive display refresh vs material bump & external message recall receipts", () => {
    const db = new Database(":memory:");
    ensureDecisionBotSchema(db);

    const now = 1_700_000_000_000;

    // Seed co-located proactive_approvals table to verify dual-table receipt synchronization
    db.exec(`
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
    ensureDecisionBotSchema(db);
    db.run(
      "INSERT INTO proactive_approvals(id,task_id,action,digest,status,created_at,updated_at,result) VALUES('app-outbox-1','task-1','{\"kind\":\"lark_message\"}','sha256:init','executing','2026-12-02T00:00:00Z','2026-12-02T00:00:00Z',NULL)",
    );

    // Initial gate registration -> gateEpoch = 1
    const g1 = upsertGateTarget(db, {
      consumerOwner: "proactive",
      approvalId: "app-outbox-1",
      question: "[Outbox] Send Feishu summary",
      options: ["approve", "deny"],
      effect: "outbox:lark_message",
      scope: {
        gate: "outbox",
        action_kind: "lark_message",
        digest: "sha256:payload-v1",
        cwd: "/repo/project",
        target_paths: ["deliveries/report.md"],
      },
      evidence: {
        command: "lark.send",
        digest: "sha256:payload-v1",
        target_path: "deliveries/report.md",
        title: "Initial Card Title",
        rendered_at: "2026-12-02T01:00:00Z",
      },
      expiresAt: now + 60_000,
      toolCallId: "outbox:app-outbox-1",
    });
    expect(g1.gateEpoch).toBe(1);

    // Non-material display refresh (question, expiresAt, evidence.title, evidence.rendered_at changed)
    // -> targetVersion changes, BUT gateEpoch MUST remain 1!
    const g2 = upsertGateTarget(db, {
      consumerOwner: "proactive",
      approvalId: "app-outbox-1",
      question: "[Outbox] Send Feishu summary (countdown refreshed)",
      options: ["approve", "deny"],
      effect: "outbox:lark_message",
      scope: {
        gate: "outbox",
        action_kind: "lark_message",
        digest: "sha256:payload-v1",
        cwd: "/repo/project",
        target_paths: ["deliveries/report.md"],
      },
      evidence: {
        command: "lark.send",
        digest: "sha256:payload-v1",
        target_path: "deliveries/report.md",
        title: "Updated Card Title",
        rendered_at: "2026-12-02T01:05:00Z",
        cardHint: "compact",
      },
      expiresAt: now + 120_000,
      toolCallId: "outbox:app-outbox-1",
    });
    expect(g2.targetVersion).not.toBe(g1.targetVersion);
    expect(g2.gateEpoch).toBe(1);

    // Submitting approval from card rendered at g1 (carrying stale targetVersion g1.targetVersion + expectedGateEpoch: 1)
    // MUST succeed non-destructively!
    const answerAtEpoch1 = submitGateAnswer(
      db,
      "proactive",
      "app-outbox-1",
      "approve",
      "ou_owner",
      now + 1_000,
      g1.targetVersion,
      { expectedGateEpoch: 1 },
    );
    expect(answerAtEpoch1.ok).toBe(true);

    // Another non-material refresh AFTER answer submission still preserves gateEpoch=1 and keeps answer consumable!
    const g3 = upsertGateTarget(db, {
      consumerOwner: "proactive",
      approvalId: "app-outbox-1",
      question: "[Outbox] Send Feishu summary (2nd UI refresh)",
      options: ["approve", "deny"],
      effect: "outbox:lark_message",
      scope: {
        gate: "outbox",
        action_kind: "lark_message",
        digest: "sha256:payload-v1",
        cwd: "/repo/project",
        target_paths: ["deliveries/report.md"],
      },
      evidence: {
        command: "lark.send",
        digest: "sha256:payload-v1",
        target_path: "deliveries/report.md",
        title: "Third Card Title",
      },
      expiresAt: now + 180_000,
      toolCallId: "outbox:app-outbox-1",
    });
    expect(g3.gateEpoch).toBe(1);

    // Now test material changes on a second gate: command change -> digest change -> target_paths change
    const m1 = upsertGateTarget(db, {
      consumerOwner: "extension",
      approvalId: "gate-cmd-1",
      question: "Run build script?",
      options: ["approve", "deny"],
      effect: "bash",
      scope: { gate: "action", command: "bun run build", cwd: "/repo", target_paths: ["dist/"] },
      evidence: { command: "bun run build", args_digest: "d1", target_path: "dist/" },
      expiresAt: now + 60_000,
    });
    expect(m1.gateEpoch).toBe(1);

    // Material change #1: controlled command changed -> gateEpoch = 2
    const m2 = upsertGateTarget(db, {
      consumerOwner: "extension",
      approvalId: "gate-cmd-1",
      question: "Run build script?",
      options: ["approve", "deny"],
      effect: "bash",
      scope: { gate: "action", command: "rm -rf dist && bun run build", cwd: "/repo", target_paths: ["dist/"] },
      evidence: { command: "rm -rf dist && bun run build", args_digest: "d1", target_path: "dist/" },
      expiresAt: now + 60_000,
    });
    expect(m2.gateEpoch).toBe(2);

    // Material change #2: parameter digest changed -> gateEpoch = 3
    const m3 = upsertGateTarget(db, {
      consumerOwner: "extension",
      approvalId: "gate-cmd-1",
      question: "Run build script?",
      options: ["approve", "deny"],
      effect: "bash",
      scope: { gate: "action", command: "rm -rf dist && bun run build", cwd: "/repo", target_paths: ["dist/"] },
      evidence: { command: "rm -rf dist && bun run build", args_digest: "d2-modified", target_path: "dist/" },
      expiresAt: now + 60_000,
    });
    expect(m3.gateEpoch).toBe(3);

    // Material change #3: target path changed -> gateEpoch = 4
    const m4 = upsertGateTarget(db, {
      consumerOwner: "extension",
      approvalId: "gate-cmd-1",
      question: "Run build script?",
      options: ["approve", "deny"],
      effect: "bash",
      scope: { gate: "action", command: "rm -rf dist && bun run build", cwd: "/repo", target_paths: ["prod-out/"] },
      evidence: { command: "rm -rf dist && bun run build", args_digest: "d2-modified", target_path: "prod-out/" },
      expiresAt: now + 60_000,
    });
    expect(m4.gateEpoch).toBe(4);
    expect(getGateTarget(db, "extension", "gate-cmd-1")?.gateEpoch).toBe(4);

    // Submitting stale expectedGateEpoch=1 MUST reject with gate_epoch_mismatch
    const staleSubmit = submitGateAnswer(
      db,
      "extension",
      "gate-cmd-1",
      "approve",
      "ou_owner",
      now + 2_000,
      { expectedGateEpoch: 1 },
    );
    expect(staleSubmit.ok).toBe(false);
    if (staleSubmit.ok) throw new Error("expected stale epoch rejection");
    expect(staleSubmit.reason).toBe("gate_epoch_mismatch");
    expect(staleSubmit.currentGateEpoch).toBe(4);

    // Consume the first gate (app-outbox-1) and verify external message receipt + recall flow
    const consumed = consumeGateAnswer(db, {
      consumerOwner: "proactive",
      approvalId: "app-outbox-1",
      expectedGateEpoch: 1,
      now: now + 3_000,
    });
    expect(consumed.ok).toBe(true);
    if (!consumed.ok) throw new Error("expected consume ok");

    const recorded = recordExternalMessageReceipt(db, {
      receiptId: consumed.receipt.receiptId,
      consumerOwner: "proactive",
      approvalId: "app-outbox-1",
      externalMessageId: "om_feishu_outbox_7788",
      nowIso: "2026-12-02T07:20:00.000Z",
    });
    expect(recorded).not.toBeNull();
    expect(recorded?.externalMessageId).toBe("om_feishu_outbox_7788");
    expect(recorded?.recalledAt).toBeNull();

    const recalled = markExternalMessageRecalled(db, {
      externalMessageId: "om_feishu_outbox_7788",
      actor: "ou_owner_feishu",
      recalledAt: "2026-12-02T07:21:00.000Z",
    });
    expect(recalled.ok).toBe(true);
    if (!recalled.ok) throw new Error("expected recall ok");
    expect(recalled.receipt.recalledAt).toBe("2026-12-02T07:21:00.000Z");
    expect(recalled.receipt.recallActor).toBe("ou_owner_feishu");

    // Both decision_receipts and proactive_approvals reflect the recall state
    const fetched = getExternalMessageReceipt(db, { externalMessageId: "om_feishu_outbox_7788" });
    expect(fetched?.recalledAt).toBe("2026-12-02T07:21:00.000Z");
    expect(fetched?.recallActor).toBe("ou_owner_feishu");

    const proactiveRow = db
      .query("SELECT external_message_id,recalled_at,recall_actor FROM proactive_approvals WHERE id='app-outbox-1'")
      .get() as { external_message_id: string; recalled_at: string; recall_actor: string };
    expect(proactiveRow).toEqual({
      external_message_id: "om_feishu_outbox_7788",
      recalled_at: "2026-12-02T07:21:00.000Z",
      recall_actor: "ou_owner_feishu",
    });

    // Duplicate recall attempt is atomically rejected without clobbering original actor/timestamp
    const dupRecall = markExternalMessageRecalled(db, {
      externalMessageId: "om_feishu_outbox_7788",
      actor: "intruder",
      recalledAt: "2026-12-02T08:00:00.000Z",
    });
    expect(dupRecall.ok).toBe(false);
    if (dupRecall.ok) throw new Error("expected already_recalled");
    expect(dupRecall.reason).toBe("already_recalled");
    expect(dupRecall.receipt?.recallActor).toBe("ou_owner_feishu");

    db.close();
  });

  test("5. Web one-time exchange tickets: SHA-256 hash-only storage, atomic single-use redemption, anti-replay & expiry", () => {
    const db = new Database(":memory:");
    const baseNow = 1_700_000_000_000;

    const issued = issueExchangeTicket(db, {
      targetPath: "/memory/profile/owner?diff=1",
      focusRef: "rev:4",
      nowMs: baseNow,
    });

    expect(issued.ticket.length).toBeGreaterThanOrEqual(40);
    expect(/^[A-Za-z0-9_-]+$/.test(issued.ticket)).toBe(true);
    expect(issued.expiresAt).toBe(baseNow + DEFAULT_EXCHANGE_TICKET_TTL_MS);
    expect(issued.exchangePath).toBe(`/auth/exchange?ticket=${encodeURIComponent(issued.ticket)}`);

    // Audit raw SQLite table: plaintext ticket MUST NEVER appear anywhere on disk
    const rawRows = db.query("SELECT * FROM web_exchange_tickets").all() as Array<Record<string, unknown>>;
    expect(rawRows.length).toBe(1);
    const expectedSha = createHash("sha256").update(issued.ticket, "utf8").digest("hex");
    expect(rawRows[0]!.ticket_hash).toBe(expectedSha);
    expect(hashExchangeTicket(issued.ticket)).toBe(expectedSha);
    expect(JSON.stringify(rawRows)).not.toContain(issued.ticket);
    expect(rawRows[0]!.consumed_at).toBeNull();

    // First redemption succeeds atomically
    const firstRedeem = redeemExchangeTicket(db, issued.ticket, baseNow + 5_000);
    expect(firstRedeem.ok).toBe(true);
    if (!firstRedeem.ok) throw new Error("expected first redeem ok");
    expect(firstRedeem.targetPath).toBe("/memory/profile/owner?diff=1");
    expect(firstRedeem.focusRef).toBe("rev:4");
    expect(firstRedeem.consumedAt).toBe(baseNow + 5_000);

    // Replay attack immediately rejected
    const replayRedeem = redeemExchangeTicket(db, issued.ticket, baseNow + 5_001);
    expect(replayRedeem).toEqual({ ok: false, reason: "already_consumed" });

    // Expired ticket rejected without marking consumed_at
    const shortLived = issueExchangeTicket(db, {
      targetPath: "/decide",
      ttlMs: 10_000,
      nowMs: baseNow,
    });
    const expiredRedeem = redeemExchangeTicket(db, shortLived.ticket, baseNow + 10_000);
    expect(expiredRedeem).toEqual({ ok: false, reason: "expired" });

    // Optional HMAC secret mode rejects tampered MAC before DB mutation
    const hmacIssued = issueExchangeTicket(db, {
      targetPath: "/topics/t1",
      focusRef: "section:Findings",
      hmacSecret: "unit-test-hmac-secret",
      nowMs: baseNow,
    });
    const tampered = `${hmacIssued.ticket.slice(0, -2)}aa`;
    expect(
      redeemExchangeTicket(db, tampered, baseNow + 1_000, {
        hmacSecret: "unit-test-hmac-secret",
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });

    const validHmacRedeem = redeemExchangeTicket(db, hmacIssued.ticket, baseNow + 1_000, {
      hmacSecret: "unit-test-hmac-secret",
    });
    expect(validHmacRedeem.ok).toBe(true);

    // Open-redirect targetPath rejected at issue time
    expect(() =>
      issueExchangeTicket(db, { targetPath: "https://evil.example/steal" }),
    ).toThrow();
    expect(() =>
      issueExchangeTicket(db, { targetPath: "//evil.example/steal" }),
    ).toThrow();

    // Housekeeping prunes consumed & expired rows
    const pruned = pruneExpiredExchangeTickets(db, baseNow + 20_000);
    expect(pruned).toBe(3);

    db.close();
  });

  test("6. End-to-end mailbox.ts integration: registerTarget, writeHumanAnswer, consumeDecisionResult & receipt recall", () => {
    const db = new Database(":memory:");
    ensureMailboxSchema(db);

    const now = 1_700_000_500_000;
    const t1 = registerTarget(db, {
      consumerOwner: "extension",
      approvalId: "ext-gate-1",
      question: "Execute deployment script?",
      options: ["approve", "deny"],
      effect: "gated_tool",
      scope: { gate: "action", command: "./deploy.sh --staging", target_paths: ["k8s/staging.yaml"] },
      evidence: { command: "./deploy.sh --staging", digest: "sha256:stg1", title: "Deploy v1" },
      expiresAt: now + 60_000,
      decisionMode: "human_only",
    });
    expect(t1.gateEpoch).toBe(1);

    // Non-material display refresh preserves gateEpoch = 1 even though targetVersion changes
    const t2 = registerTarget(db, {
      consumerOwner: "extension",
      approvalId: "ext-gate-1",
      question: "Execute deployment script? (updated timer)",
      options: ["approve", "deny"],
      effect: "gated_tool",
      scope: { gate: "action", command: "./deploy.sh --staging", target_paths: ["k8s/staging.yaml"] },
      evidence: { command: "./deploy.sh --staging", digest: "sha256:stg1", title: "Deploy v1 (refreshed)" },
      expiresAt: now + 120_000,
      decisionMode: "human_only",
    });
    expect(t2.gateEpoch).toBe(1);
    expect(t2.targetVersion).not.toBe(t1.targetVersion);

    // Non-destructive answer submission using expectedGateEpoch=1 with stale display targetVersion
    const ans = writeHumanAnswer(db, "extension", "ext-gate-1", "approve", "ou_owner", now + 500, t1.targetVersion, {
      expectedGateEpoch: 1,
    });
    expect(ans.ok).toBe(true);

    // Consume decision using expectedGateEpoch=1
    const consumed = consumeDecisionResult(db, {
      consumerOwner: "extension",
      approvalId: "ext-gate-1",
      targetVersion: t1.targetVersion,
      expectedGateEpoch: 1,
      policyHash: "human",
      now: now + 1_000,
      liveValid: () => true,
      verifyScopeFingerprint: false,
      policyValid: () => false,
    });
    expect(consumed.ok).toBe(true);
    if (!consumed.ok) throw new Error("expected mailbox consume ok");
    expect(getTarget(db, "extension", "ext-gate-1")?.state).toBe("consumed");

    // Record external message receipt & mark recalled through mailbox.ts receipt()
    const recorded = recordExternalMessageReceipt(db, {
      receiptId: consumed.receipt.receiptId,
      externalMessageId: "om_mailbox_msg_8801",
    });
    expect(recorded?.externalMessageId).toBe("om_mailbox_msg_8801");

    const recalled = markExternalMessageRecalled(db, {
      externalMessageId: "om_mailbox_msg_8801",
      actor: "ou_owner",
      recalledAt: "2026-12-02T07:40:00.000Z",
    });
    expect(recalled.ok).toBe(true);

    const storedReceipt = receipt(db, "extension", "ext-gate-1");
    expect(storedReceipt?.externalMessageId).toBe("om_mailbox_msg_8801");
    expect(storedReceipt?.recalledAt).toBe("2026-12-02T07:40:00.000Z");
    expect(storedReceipt?.recallActor).toBe("ou_owner");

    db.close();
  });
});

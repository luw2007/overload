import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { PersonalMemoryStore, parseMemoryDocKey, patchMemoryDoc } from "../personal-agent/memory";
import { ensurePersonalAgentSchema } from "../personal-agent/schema";
import { tableExists } from "./store-helpers";

const CURSOR_EVENT_ID = "fact_worker:cursor";
const DEFAULT_TARGET_DOC_KEY = "memory/cross-session-facts";
const DEFAULT_BATCH_SIZE = 25;
const MAX_BATCH_SIZE = 100;
const DEFAULT_INTERVAL_MS = 30_000;

export interface FactWorkerCursor {
  readonly factUpdatedAt: number;
  readonly factObjectId: string;
  readonly outcomeDeliveredAt: string;
  readonly outcomeKey: string;
}

export interface FactWorkerOptions {
  readonly targetDocKey?: string;
  readonly batchSize?: number;
  readonly intervalMs?: number;
  readonly now?: () => number;
}

export interface FactWorkerTickResult {
  readonly processedFacts: number;
  readonly processedOutcomes: number;
  readonly distilledBullets: number;
  readonly skippedReason?: string;
  readonly cursor: FactWorkerCursor;
}

export interface FactWorkerStatus {
  readonly running: boolean;
  readonly cursor: FactWorkerCursor;
  readonly processedTotal: number;
  readonly lastTickAt: number | null;
  readonly lastError: string | null;
}

const EMPTY_CURSOR: FactWorkerCursor = Object.freeze({
  factUpdatedAt: 0,
  factObjectId: "",
  outcomeDeliveredAt: "",
  outcomeKey: "",
});

function parseCursor(raw: string | null | undefined): FactWorkerCursor {
  if (!raw) return EMPTY_CURSOR;
  try {
    const parsed = JSON.parse(raw) as Partial<FactWorkerCursor>;
    return Object.freeze({
      factUpdatedAt: typeof parsed.factUpdatedAt === "number" && Number.isFinite(parsed.factUpdatedAt) ? parsed.factUpdatedAt : 0,
      factObjectId: typeof parsed.factObjectId === "string" ? parsed.factObjectId : "",
      outcomeDeliveredAt: typeof parsed.outcomeDeliveredAt === "string" ? parsed.outcomeDeliveredAt : "",
      outcomeKey: typeof parsed.outcomeKey === "string" ? parsed.outcomeKey : "",
    });
  } catch {
    return EMPTY_CURSOR;
  }
}

function sanitizeExcerpt(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
}

function bulletFingerprint(kind: string, refId: string, text: string): string {
  return createHash("sha256").update(`${kind}\0${refId}\0${text}`).digest("hex").slice(0, 10);
}

/**
 * Cursor-driven bounded async background worker that incrementally distills
 * cross-session facts and terminal outcomes into `personal_memory_docs` without
 * blocking interactive request paths. Zero new DB tables.
 */
export class FactWorker {
  private readonly targetDocKey: string;
  private readonly batchSize: number;
  private readonly intervalMs: number;
  private readonly nowFn: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private processedTotal = 0;
  private lastTickAt: number | null = null;
  private lastError: string | null = null;
  private cachedCursor: FactWorkerCursor;

  constructor(private readonly db: Database, options: FactWorkerOptions = {}) {
    this.targetDocKey = options.targetDocKey ?? DEFAULT_TARGET_DOC_KEY;
    this.batchSize = Math.max(1, Math.min(options.batchSize ?? DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE));
    this.intervalMs = Math.max(1_000, options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.nowFn = options.now ?? (() => Date.now());
    this.cachedCursor = this.loadCursor();
  }

  loadCursor(): FactWorkerCursor {
    if (tableExists(this.db, "context_collector_cursor")) {
      const row = this.db
        .query("SELECT content_hash FROM context_collector_cursor WHERE source_event_id=?")
        .get(CURSOR_EVENT_ID) as { content_hash: string } | null;
      if (row?.content_hash) return parseCursor(row.content_hash);
    }
    if (tableExists(this.db, "personal_memory_docs")) {
      const [resource, docId] = this.targetDocKey.split("/", 2);
      if (resource && docId) {
        const row = this.db
          .query("SELECT summary FROM personal_memory_docs WHERE resource=? AND doc_id=? AND deleted=0")
          .get(resource, docId) as { summary: string } | null;
        const match = row?.summary?.match(/cursor:(\{.*\})$/);
        if (match?.[1]) return parseCursor(match[1]);
      }
    }
    return EMPTY_CURSOR;
  }

  private saveCursor(cursor: FactWorkerCursor, nowTs: number): void {
    this.cachedCursor = cursor;
    const serialized = JSON.stringify(cursor);
    if (tableExists(this.db, "context_collector_cursor")) {
      this.db
        .query(
          `INSERT INTO context_collector_cursor(source_event_id, observation_revision, content_hash, last_collected_at)
           VALUES (?, 1, ?, ?)
           ON CONFLICT(source_event_id) DO UPDATE SET
             observation_revision = observation_revision + 1,
             content_hash = excluded.content_hash,
             last_collected_at = excluded.last_collected_at`,
        )
        .run(CURSOR_EVENT_ID, serialized, nowTs);
    }
  }

  async tickOnce(): Promise<FactWorkerTickResult> {
    if (this.ticking) {
      return {
        processedFacts: 0,
        processedOutcomes: 0,
        distilledBullets: 0,
        skippedReason: "tick_in_progress",
        cursor: this.cachedCursor,
      };
    }
    this.ticking = true;
    const nowTs = this.nowFn();
    try {
      const cursor = this.loadCursor();
      const bullets: string[] = [];
      let processedFacts = 0;
      let processedOutcomes = 0;
      let nextFactUpdatedAt = cursor.factUpdatedAt;
      let nextFactObjectId = cursor.factObjectId;
      let nextOutcomeDeliveredAt = cursor.outcomeDeliveredAt;
      let nextOutcomeKey = cursor.outcomeKey;

      // 1. Bounded batch of verified non-secret context facts
      if (tableExists(this.db, "control_context_objects") && tableExists(this.db, "control_context_object_versions")) {
        const factRows = this.db
          .query(
            `SELECT o.object_id, o.fact_subtype, o.updated_at, v.reference, v.summary_short, v.sensitivity
             FROM control_context_objects o
             JOIN control_context_object_versions v ON v.object_id = o.object_id AND v.revision = o.revision
             WHERE o.ctype = 'fact'
               AND o.purged_at IS NULL
               AND v.sensitivity = 'clean'
               AND v.shareable = 1
               AND (o.updated_at > ? OR (o.updated_at = ? AND o.object_id > ?))
             ORDER BY o.updated_at ASC, o.object_id ASC
             LIMIT ?`,
          )
          .all(cursor.factUpdatedAt, cursor.factUpdatedAt, cursor.factObjectId, this.batchSize) as Array<{
          object_id: string;
          fact_subtype: string | null;
          updated_at: number;
          reference: string;
          summary_short: string | null;
          sensitivity: string;
        }>;

        for (const row of factRows) {
          processedFacts++;
          nextFactUpdatedAt = row.updated_at;
          nextFactObjectId = row.object_id;
          const excerpt = sanitizeExcerpt(row.summary_short || row.reference);
          if (!excerpt) continue;
          const fp = bulletFingerprint("fact", row.object_id, excerpt);
          bullets.push(`[fact:${row.fact_subtype ?? "observation"}|${fp}] ${excerpt} (ref:${row.object_id})`);
        }
      }

      // 2. Bounded batch of completed cross-session outcomes
      if (tableExists(this.db, "personal_outcomes")) {
        const remainingBudget = Math.max(1, this.batchSize - processedFacts);
        const outcomeRows = this.db
          .query(
            `SELECT outcome_key, topic_id, task_id, status, summary, delivered_at
             FROM personal_outcomes
             WHERE status IN ('completed', 'succeeded', 'done')
               AND (delivered_at > ? OR (delivered_at = ? AND outcome_key > ?))
             ORDER BY delivered_at ASC, outcome_key ASC
             LIMIT ?`,
          )
          .all(cursor.outcomeDeliveredAt, cursor.outcomeDeliveredAt, cursor.outcomeKey, remainingBudget) as Array<{
          outcome_key: string;
          topic_id: string | null;
          task_id: string;
          status: string;
          summary: string;
          delivered_at: string;
        }>;

        for (const row of outcomeRows) {
          processedOutcomes++;
          nextOutcomeDeliveredAt = row.delivered_at;
          nextOutcomeKey = row.outcome_key;
          const excerpt = sanitizeExcerpt(row.summary);
          if (!excerpt) continue;
          const fp = bulletFingerprint("outcome", row.outcome_key, excerpt);
          const scope = row.topic_id ? `topic:${row.topic_id}` : `task:${row.task_id}`;
          bullets.push(`[outcome:${row.status}|${fp}] ${excerpt} (${scope})`);
        }
      }

      const nextCursor: FactWorkerCursor = Object.freeze({
        factUpdatedAt: nextFactUpdatedAt,
        factObjectId: nextFactObjectId,
        outcomeDeliveredAt: nextOutcomeDeliveredAt,
        outcomeKey: nextOutcomeKey,
      });

      let distilledBullets = 0;
      let writeError: string | null = null;
      if (bullets.length > 0) {
        ensurePersonalAgentSchema(this.db);
        const parsedKey = parseMemoryDocKey(this.targetDocKey);
        if (!parsedKey) {
          writeError = `invalid targetDocKey: ${this.targetDocKey}`;
        } else {
          const store = new PersonalMemoryStore(this.db);
          const nowIso = new Date(nowTs).toISOString();
          const summaryCursor = `cursor:${JSON.stringify(nextCursor)}`.slice(0, 230);
          let doc = store.get(parsedKey.resource, parsedKey.id);
          if (!doc) {
            const created = store.create(
              parsedKey.resource,
              parsedKey.id,
              {
                title: "Cross-Session Distilled Facts",
                text: "## Distilled Facts\n",
                summary: summaryCursor,
                actor: "agent",
              },
              nowIso,
            );
            if (created.status === "created" || created.status === "exists") {
              doc = created.document;
            } else {
              writeError = `create memory doc failed: ${created.status}`;
            }
          }
          if (!writeError) {
            if (!doc || doc.agentWrites !== "enabled") {
              writeError = "agent writes disabled on target memory doc";
            } else {
              const newBullets = bullets.filter((b) => !doc!.text.includes(b));
              if (newBullets.length > 0) {
                const patched = patchMemoryDoc(this.db, {
                  docKey: parsedKey.docKey,
                  expectedRevision: doc.revision,
                  operations: newBullets.map((bullet) => ({
                    op: "append_bullet" as const,
                    heading: "## Distilled Facts",
                    bullet,
                  })),
                  actor: "agent",
                  summary: summaryCursor,
                  nowIso,
                });
                if (patched.ok) {
                  distilledBullets = newBullets.length;
                } else {
                  const detail = "reason" in patched ? patched.reason : patched.status;
                  writeError = `patchMemoryDoc failed: ${detail}`;
                }
              }
            }
          }
        }
      }

      if (writeError !== null) {
        this.lastTickAt = nowTs;
        this.lastError = writeError;
        return {
          processedFacts: 0,
          processedOutcomes: 0,
          distilledBullets: 0,
          skippedReason: writeError,
          cursor,
        };
      }

      if (processedFacts > 0 || processedOutcomes > 0) {
        this.saveCursor(nextCursor, nowTs);
        this.processedTotal += processedFacts + processedOutcomes;
      }
      this.lastTickAt = nowTs;
      this.lastError = null;
      return {
        processedFacts,
        processedOutcomes,
        distilledBullets,
        cursor: nextCursor,
      };
    } catch (error) {
      this.lastTickAt = nowTs;
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.ticking = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tickOnce().catch(() => {
        /* lastError captured in getStatus() */
      });
    }, this.intervalMs);
    (this.timer as unknown as { unref?: () => void })?.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  getStatus(): FactWorkerStatus {
    return {
      running: this.timer !== null,
      cursor: this.cachedCursor,
      processedTotal: this.processedTotal,
      lastTickAt: this.lastTickAt,
      lastError: this.lastError,
    };
  }
}

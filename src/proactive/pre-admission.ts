/**
 * Pre-admission triage buffer & transparent `held` backpressure (P2-1).
 *
 * Mirrors Persona's `inbox_admit.go` contract without creating a second DB or hidden rows:
 * - Deterministic rules (`MessageFilterStore` + `SignalTriageRuleStore`) evaluate first.
 * - When an optional async pre-admission classifier is configured and times out / errors
 *   without a fallback tier, items are held transparently (`heldCount`, `heldReason`), NEVER
 *   written as hidden rows into `proactive_observations`, and source cursors stay unadvanced
 *   so the next round re-evaluates them cleanly.
 */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { immediateTx, isSchemaEnsured, markSchemaEnsured } from "../shared/sqlite";
import type { CollectedSignals, SignalCursor, SignalItem, SourceSummary } from "./collect";
import { loadDomains, matchDomainForSignal } from "./domains";
import { MessageFilterStore, matchesMessageFilter } from "./message-filters";
import type { ProactiveStore } from "./store";
import { SignalTriageRuleStore } from "./triage-rules";

export const SIGNAL_CURSORS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS signal_cursors(
    source TEXT PRIMARY KEY,
    watermark TEXT NOT NULL,
    last_fingerprint TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

export function ensureSignalCursorSchema(db: Database): void {
  if (
    isSchemaEnsured(db, "signal_cursors") &&
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='signal_cursors'").get()
  ) {
    return;
  }
  db.exec(SIGNAL_CURSORS_SCHEMA);
  markSchemaEnsured(db, "signal_cursors");
}

export function getSignalCursor(db: Database, source: string): SignalCursor | undefined {
  ensureSignalCursorSchema(db);
  const row = db
    .query("SELECT source, watermark, last_fingerprint, updated_at FROM signal_cursors WHERE source = ?")
    .get(source) as { source: string; watermark: string; last_fingerprint: string; updated_at: number } | null;
  return row
    ? {
        source: row.source,
        watermark: row.watermark,
        lastFingerprint: row.last_fingerprint,
        updatedAt: row.updated_at,
      }
    : undefined;
}

function sourceItemsFingerprint(items: SignalItem[]): string {
  const normalized = items
    .map(i => `${i.id}|${i.title}|${i.summary}|${i.urgent ? 1 : 0}`)
    .sort()
    .join("\n");
  return createHash("sha256").update(normalized).digest("hex");
}

export function ingestSignalsToStore(
  signals: CollectedSignals,
  store: ProactiveStore,
): { inserted: number; sourcesRecorded: number; changedSources: number; zeroDelta: boolean } {
  ensureSignalCursorSchema(store.database);
  let inserted = 0;
  let sourcesRecorded = 0;
  let changedSources = 0;
  const nowMs = Date.parse(signals.collectedAt) || Date.now();
  for (const s of signals.sources) {
    sourcesRecorded++;
    if (!s.ok) {
      const prevCursor = getSignalCursor(store.database, s.source);
      const prevHealth = store.sourceHealth().find(h => h.source === s.source);
      store.recordSourceError(s.source, s.error || "collection failed");
      s.sourceStale = true;
      const fallbackSuccessAt = prevHealth?.lastSuccessAt ?? prevCursor?.watermark;
      if (fallbackSuccessAt && !s.lastSuccessAt) s.lastSuccessAt = fallbackSuccessAt;
      continue;
    }
    const hasHeld = (s.heldCount ?? 0) > 0;
    const heldSuffix = hasHeld ? ` (${s.heldCount} held: ${s.heldReason ?? "triage_held"})` : "";
    const sourceItems = signals.items.filter(it => it.source === s.source);
    const nextFingerprint = sourceItemsFingerprint(sourceItems);
    const prevCursor = getSignalCursor(store.database, s.source);
    const fingerprintUnchanged = Boolean(prevCursor && prevCursor.lastFingerprint === nextFingerprint);
    if (!fingerprintUnchanged && sourceItems.length > 0) {
      changedSources++;
    }
    if (fingerprintUnchanged) {
      store.ingest({
        source: s.source,
        observations: [],
        coverage: hasHeld ? "partial" : "complete",
        details: `${s.count} item(s) (unchanged cursor)${s.filteredOut ? ` (${s.filteredOut} filtered)` : ""}${heldSuffix}`,
      });
    } else {
      const obs = sourceItems.map((it, idx) => {
        const externalId = it.id.trim() || `${s.source}:${idx}`;
        const title = it.title.trim() || "(无标题)";
        const existingObs = !it.occurredAt ? store.getObservationByExternalId(s.source, externalId) : undefined;
        const stableOccurredAt =
          it.occurredAt ??
          (existingObs && existingObs.title === title && existingObs.body === it.summary ? existingObs.occurredAt : signals.collectedAt);
        return {
          id: externalId,
          source: s.source,
          externalId,
          title,
          body: it.summary,
          url: it.url,
          occurredAt: stableOccurredAt,
          metadata: {
            trust: s.source === "overload" || s.source === "invest" ? "local-ledger" : "untrusted-external",
            urgent: Boolean(it.urgent),
            ...(it.weakId ? { weakId: true, replyable: false } : {}),
            ...(it.triageTier ? { triageTier: it.triageTier } : {}),
            ...(it.message ? { chatId: it.message.chatId, chatName: it.message.chatName, chatType: it.message.chatType, messageText: it.message.text } : {}),
          },
        };
      });
      const res = store.ingest({
        source: s.source,
        observations: obs,
        coverage: hasHeld ? "partial" : "complete",
        details: `${s.count} item(s)${s.filteredOut ? ` (${s.filteredOut} filtered)` : ""}${heldSuffix}`,
      });
      inserted += res.inserted;
    }
    if (!hasHeld) {
      immediateTx(store.database, () => {
        store.database
          .query(
            "INSERT INTO signal_cursors(source, watermark, last_fingerprint, updated_at) VALUES(?, ?, ?, ?) ON CONFLICT(source) DO UPDATE SET watermark=excluded.watermark, last_fingerprint=excluded.last_fingerprint, updated_at=excluded.updated_at",
          )
          .run(s.source, signals.collectedAt, nextFingerprint, nowMs);
      });
    }
  }
  return { inserted, sourcesRecorded, changedSources, zeroDelta: inserted === 0 && changedSources === 0 };
}

export function filterCollectedMessages(signals: CollectedSignals, store?: ProactiveStore): CollectedSignals {
  if (!store) return signals;
  const filters = new MessageFilterStore(store.database).list();
  let msgFilteredOut = 0;
  const afterMessageFilters = signals.items.filter(item => {
    if (item.source !== "messages" || !matchesMessageFilter(item.message ?? { text: item.summary }, filters)) return true;
    msgFilteredOut++;
    return false;
  });
  const triage = new SignalTriageRuleStore(store.database).applyToSignals(afterMessageFilters);
  const domains = loadDomains(store.stateDir);
  const enriched = triage.items.map(it => {
    if (it.domainId) return it;
    const matched = matchDomainForSignal(it, domains);
    return matched ? { ...it, domainId: matched.id } : it;
  });
  const mutedBySource = new Map<string, number>();
  const keptIds = new Set(enriched.map(i => i.id));
  for (const item of afterMessageFilters) {
    if (!keptIds.has(item.id)) {
      mutedBySource.set(item.source, (mutedBySource.get(item.source) ?? 0) + 1);
    }
  }
  const healthMap = new Map(store.sourceHealth().map(h => [h.source, h]));
  return {
    ...signals,
    items: enriched,
    sources: signals.sources.map(source => {
      const extraMuted = (source.source === "messages" ? msgFilteredOut : 0) + (mutedBySource.get(source.source) ?? 0);
      const stalePatch = !source.ok
        ? {
            sourceStale: true,
            ...(healthMap.get(source.source)?.lastSuccessAt && !source.lastSuccessAt
              ? { lastSuccessAt: healthMap.get(source.source)!.lastSuccessAt! }
              : {}),
          }
        : {};
      if (!extraMuted && source.ok) return source;
      return {
        ...source,
        ...stalePatch,
        ...(extraMuted
          ? {
              count: enriched.filter(item => item.source === source.source).length,
              filteredOut: (source.filteredOut ?? 0) + extraMuted,
            }
          : {}),
      };
    }),
  };
}

export type PreAdmissionClassifierVerdict =
  | { readonly decision: "admit"; readonly urgent?: boolean; readonly reason?: string }
  | { readonly decision: "mute"; readonly reason?: string }
  | { readonly decision: "hold"; readonly reason: string }
  | { readonly decision: "timeout" | "error"; readonly reason?: string };

export interface PreAdmissionOptions {
  readonly classify?: (item: SignalItem, signal: AbortSignal) => Promise<PreAdmissionClassifierVerdict>;
  readonly timeoutMs?: number;
  readonly maxConcurrency?: number;
  readonly fallbackOnFailure?: "hold" | "downgrade_inbox";
  readonly requireTriageSources?: ReadonlySet<string>;
}

export interface HeldSourceStats {
  readonly count: number;
  readonly reason: string;
}

export interface PreAdmissionResult {
  readonly signals: CollectedSignals;
  readonly admitted: SignalItem[];
  readonly heldItems: SignalItem[];
  readonly heldCount: number;
  readonly heldReason?: string;
  readonly heldBySource: Record<string, HeldSourceStats>;
}

const DEFAULT_TRIAGE_TIMEOUT_MS = 5_000;
const LOCAL_TRUSTED_SOURCES = new Set(["overload", "invest"]);
export const PRE_ADMISSION_HELD_SETTING_KEY = "pre_admission:held_summary";

async function classifyWithTimeout(
  item: SignalItem,
  classify: NonNullable<PreAdmissionOptions["classify"]>,
  timeoutMs: number,
): Promise<PreAdmissionClassifierVerdict> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const verdict = await Promise.race([
      classify(item, controller.signal),
      new Promise<PreAdmissionClassifierVerdict>((resolve) => {
        timer = setTimeout(() => {
          controller.abort("pre_admission_triage_timeout");
          resolve({ decision: "timeout", reason: `triage_timeout_${timeoutMs}ms` });
        }, timeoutMs);
      }),
    ]);
    return verdict;
  } catch (err) {
    return {
      decision: "error",
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function admitOrHoldItem(
  item: SignalItem,
  options?: PreAdmissionOptions,
): Promise<{ status: "admit" | "mute" | "hold"; item: SignalItem; reason?: string }> {
  const classify = options?.classify;
  if (!classify) {
    return { status: "admit", item };
  }
  const requiresTriage = options.requireTriageSources
    ? options.requireTriageSources.has(item.source)
    : !LOCAL_TRUSTED_SOURCES.has(item.source);
  if (!requiresTriage) {
    return { status: "admit", item };
  }

  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_TRIAGE_TIMEOUT_MS);
  const verdict = await classifyWithTimeout(item, classify, timeoutMs);

  if (verdict.decision === "admit") {
    return {
      status: "admit",
      item: {
        ...item,
        urgent: verdict.urgent !== undefined ? verdict.urgent : item.urgent,
        triageTier: "model",
      },
      reason: verdict.reason,
    };
  }
  if (verdict.decision === "mute") {
    return { status: "mute", item, reason: verdict.reason ?? "triage_muted" };
  }
  if (verdict.decision === "hold") {
    return { status: "hold", item, reason: verdict.reason || "triage_held" };
  }

  const fallback = options.fallbackOnFailure ?? "hold";
  if (fallback === "downgrade_inbox") {
    return {
      status: "admit",
      item: { ...item, urgent: false, triageTier: "fallback" },
      reason: verdict.reason ?? "fallback_downgrade_inbox",
    };
  }
  return {
    status: "hold",
    item,
    reason: verdict.reason || (verdict.decision === "timeout" ? "triage_timeout" : "triage_error"),
  };
}

/**
 * Evaluates pre-admission triage over already rule-filtered `CollectedSignals`.
 * Held items are excluded from `signals.items` (never admitted as hidden rows) and
 * surfaced transparently via `heldCount`, `heldReason`, and per-source `heldCount`.
 */
export async function applyPreAdmissionTriage(
  signals: CollectedSignals,
  options?: PreAdmissionOptions,
  store?: ProactiveStore,
): Promise<PreAdmissionResult> {
  if (!options?.classify || signals.items.length === 0) {
    if (store) {
      store.setSetting(PRE_ADMISSION_HELD_SETTING_KEY, {
        heldCount: 0,
        heldBySource: {},
        updatedAt: signals.collectedAt,
      });
    }
    return {
      signals,
      admitted: signals.items,
      heldItems: [],
      heldCount: 0,
      heldBySource: {},
    };
  }

  const maxConcurrency = Math.max(1, Math.min(options.maxConcurrency ?? 4, 16));
  const outcomes = new Array<{ status: "admit" | "mute" | "hold"; item: SignalItem; reason?: string }>(
    signals.items.length,
  );
  let cursor = 0;
  const workers = Array.from({ length: Math.min(maxConcurrency, signals.items.length) }, async () => {
    while (cursor < signals.items.length) {
      const idx = cursor++;
      outcomes[idx] = await admitOrHoldItem(signals.items[idx]!, options);
    }
  });
  await Promise.all(workers);

  const admitted: SignalItem[] = [];
  const heldItems: SignalItem[] = [];
  const mutedBySource = new Map<string, number>();
  const heldBySource: Record<string, HeldSourceStats> = {};
  let primaryHeldReason: string | undefined;

  for (const res of outcomes) {
    if (res.status === "admit") {
      admitted.push(res.item);
    } else if (res.status === "mute") {
      mutedBySource.set(res.item.source, (mutedBySource.get(res.item.source) ?? 0) + 1);
    } else {
      heldItems.push(res.item);
      const reason = res.reason || "triage_held";
      if (!primaryHeldReason) primaryHeldReason = reason;
      const prev = heldBySource[res.item.source];
      heldBySource[res.item.source] = {
        count: (prev?.count ?? 0) + 1,
        reason: prev?.reason ?? reason,
      };
    }
  }

  const nextSources: SourceSummary[] = signals.sources.map((src) => {
    const heldStat = heldBySource[src.source];
    const muted = mutedBySource.get(src.source) ?? 0;
    const admittedCount = admitted.filter(it => it.source === src.source).length;
    if (!heldStat && !muted) return src;
    return {
      ...src,
      count: src.ok ? admittedCount : src.count,
      ...(muted ? { filteredOut: (src.filteredOut ?? 0) + muted } : {}),
      ...(heldStat ? { heldCount: heldStat.count, heldReason: heldStat.reason } : {}),
    };
  });

  const heldCount = heldItems.length;
  const nextSignals: CollectedSignals = {
    ...signals,
    sources: nextSources,
    items: admitted,
    ...(heldCount > 0
      ? {
          heldCount,
          heldReason: primaryHeldReason,
          heldBySource,
        }
      : {}),
  };

  if (store) {
    store.setSetting(PRE_ADMISSION_HELD_SETTING_KEY, {
      heldCount,
      ...(primaryHeldReason ? { heldReason: primaryHeldReason } : {}),
      heldBySource,
      updatedAt: signals.collectedAt,
    });
  }

  return {
    signals: nextSignals,
    admitted,
    heldItems,
    heldCount,
    heldReason: primaryHeldReason,
    heldBySource,
  };
}

/**
 * Stateful convenience wrapper matching `PreAdmissionBuffer` domain service semantics.
 */
export class PreAdmissionBuffer {
  private _heldCount = 0;
  private _heldReason: string | undefined;

  get heldCount(): number {
    return this._heldCount;
  }

  get heldReason(): string | undefined {
    return this._heldReason;
  }

  async admitOrHold(
    item: SignalItem,
    options?: PreAdmissionOptions,
  ): Promise<{ admitted: boolean; item?: SignalItem; muted?: boolean; heldReason?: string }> {
    const res = await admitOrHoldItem(item, options);
    if (res.status === "hold") {
      this._heldCount += 1;
      if (!this._heldReason) this._heldReason = res.reason;
      return { admitted: false, heldReason: res.reason };
    }
    if (res.status === "mute") {
      return { admitted: false, muted: true, heldReason: res.reason };
    }
    return { admitted: true, item: res.item };
  }

  async flushSignals(
    signals: CollectedSignals,
    options?: PreAdmissionOptions,
    store?: ProactiveStore,
  ): Promise<PreAdmissionResult> {
    const res = await applyPreAdmissionTriage(signals, options, store);
    this._heldCount = res.heldCount;
    this._heldReason = res.heldReason;
    return res;
  }

  reset(): void {
    this._heldCount = 0;
    this._heldReason = undefined;
  }
}

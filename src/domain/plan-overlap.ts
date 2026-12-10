/**
 * Shared pre-dispatch `plan_overlap` duplicate detector (P3-2).
 *
 * Mirrors Persona's `AssistantPlanCard.tsx` overlap check across Overload's single
 * SQLite DB (`control_works`, `personal_topics`, `proactive_tasks`) with zero new tables.
 */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { tableExists } from "../shared/sqlite-helpers";

export interface PlanOverlapMatch {
  readonly workId: string;
  readonly title: string;
  readonly kind: "work" | "topic" | "task";
  readonly status: string;
  readonly matchReason: "exact_title" | "token_overlap";
}

export interface FindPlanOverlapsInput {
  readonly title: string;
  readonly repo?: string | null;
  readonly cwd?: string | null;
  readonly excludeIds?: readonly string[];
  readonly limit?: number;
}

export function normalizePlanOverlapKey(text: string): string {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .slice(0, 64);
}

export function computeOverlapHash(title: string, repoOrCwd?: string | null): string {
  const key = `${normalizePlanOverlapKey(title)}|${String(repoOrCwd || "").trim().toLowerCase()}`;
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function tokenizeOverlap(normalized: string): Set<string> {
  const tokens = new Set<string>();
  for (const part of normalized.split(/\s+/)) {
    if (!part) continue;
    if (/[\u4e00-\u9fff]/.test(part)) {
      if (part.length === 1) {
        tokens.add(part);
      } else {
        for (let i = 0; i < part.length - 1; i += 1) {
          tokens.add(part.slice(i, i + 2));
        }
      }
    } else if (part.length >= 2) {
      tokens.add(part);
    }
  }
  return tokens;
}

function tokenDice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter += 1;
  }
  return (2 * inter) / (a.size + b.size);
}

function matchTitles(
  queryKey: string,
  queryTokens: Set<string>,
  candidateTitle: string,
): "exact_title" | "token_overlap" | null {
  const candKey = normalizePlanOverlapKey(candidateTitle);
  if (candKey.length < 4) return null;
  if (candKey === queryKey) return "exact_title";
  if (queryTokens.size < 2) return null;
  const candTokens = tokenizeOverlap(candKey);
  if (candTokens.size < 2) return null;
  return tokenDice(queryTokens, candTokens) >= 0.65 ? "token_overlap" : null;
}

/**
 * Finds active/open Works, Topics, or Proactive Tasks that materially overlap with
 * a candidate title before dispatching duplicate work.
 */
export function findPlanOverlaps(db: Database, input: FindPlanOverlapsInput): PlanOverlapMatch[] {
  const queryKey = normalizePlanOverlapKey(input.title);
  if (queryKey.length < 4) return [];
  const queryTokens = tokenizeOverlap(queryKey);
  const excluded = new Set((input.excludeIds ?? []).map((id) => id.trim()).filter(Boolean));
  const limit = Math.max(1, Math.min(input.limit ?? 5, 20));

  const seen = new Set<string>();
  const matches: PlanOverlapMatch[] = [];

  const pushIfMatch = (workId: string, title: string, kind: PlanOverlapMatch["kind"], status: string): void => {
    if (!workId || excluded.has(workId) || seen.has(workId)) return;
    const reason = matchTitles(queryKey, queryTokens, title);
    if (!reason) return;
    seen.add(workId);
    matches.push({ workId, title, kind, status, matchReason: reason });
  };

  if (tableExists(db, "control_works")) {
    try {
      const rows = db
        .query<{ work_id: string; title: string; state: string }, []>(
          "SELECT work_id, title, state FROM control_works WHERE state IN ('candidate', 'active') ORDER BY updated_at DESC LIMIT 100",
        )
        .all();
      for (const r of rows) {
        pushIfMatch(String(r.work_id), String(r.title || ""), "work", String(r.state || "active"));
        if (matches.length >= limit) return matches;
      }
    } catch {}
  }

  if (tableExists(db, "personal_topics")) {
    try {
      const rows = db
        .query<{ topic_id: string; title: string; allow_agent_writes: number }, []>(
          "SELECT topic_id, title, allow_agent_writes FROM personal_topics WHERE allow_agent_writes = 1 ORDER BY updated_at DESC LIMIT 80",
        )
        .all();
      for (const r of rows) {
        pushIfMatch(String(r.topic_id), String(r.title || ""), "topic", "active");
        if (matches.length >= limit) return matches;
      }
    } catch {}
  }

  if (tableExists(db, "proactive_tasks")) {
    try {
      const rows = db
        .query<{ id: string; title: string; status: string }, []>(
          "SELECT id, title, status FROM proactive_tasks WHERE status IN ('ready', 'running', 'waiting_human', 'waiting_approval', 'retry_wait', 'blocked') ORDER BY updated_at DESC LIMIT 80",
        )
        .all();
      for (const r of rows) {
        pushIfMatch(String(r.id), String(r.title || ""), "task", String(r.status || "ready"));
        if (matches.length >= limit) return matches;
      }
    } catch {}
  }

  return matches;
}

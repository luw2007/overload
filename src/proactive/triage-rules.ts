import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { immediateTx, isSchemaEnsured, markSchemaEnsured } from "../shared/sqlite";

export type TriageMatchKind = "sender" | "chat" | "repo" | "keyword" | "title_prefix";
export type TriageRuleEffect = "mute" | "downgrade_inbox" | "boost_now" | "route_domain";

export interface SignalTriageRule {
  ruleId: string;
  source: string;
  matchKind: TriageMatchKind;
  pattern: string;
  effect: TriageRuleEffect;
  targetDomain: string | null;
  createdBy: string;
  sourceMessageId: string | null;
  hitCount: number;
  lastHitAt: number | null;
  disabled: boolean;
  createdAt: number;
}

interface TriageRuleRow {
  rule_id: string;
  source: string;
  match_kind: TriageMatchKind;
  pattern: string;
  effect: TriageRuleEffect;
  target_domain: string | null;
  created_by: string;
  source_message_id: string | null;
  hit_count: number;
  last_hit_at: number | null;
  disabled: number;
  created_at: number;
}

export const SIGNAL_TRIAGE_RULES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS signal_triage_rules(
    rule_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    match_kind TEXT NOT NULL CHECK(match_kind IN ('sender','chat','repo','keyword','title_prefix')),
    pattern TEXT NOT NULL,
    effect TEXT NOT NULL CHECK(effect IN ('mute','downgrade_inbox','boost_now','route_domain')),
    target_domain TEXT,
    created_by TEXT NOT NULL,
    source_message_id TEXT,
    hit_count INTEGER NOT NULL DEFAULT 0,
    last_hit_at INTEGER,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE(source, match_kind, pattern, effect)
  );
  CREATE INDEX IF NOT EXISTS idx_signal_triage_rules_active
    ON signal_triage_rules(disabled, source, created_at DESC);
`;

const VALID_MATCH_KINDS = new Set<TriageMatchKind>(["sender", "chat", "repo", "keyword", "title_prefix"]);
const VALID_EFFECTS = new Set<TriageRuleEffect>(["mute", "downgrade_inbox", "boost_now", "route_domain"]);

function mapRow(row: TriageRuleRow): SignalTriageRule {
  return {
    ruleId: row.rule_id,
    source: row.source,
    matchKind: row.match_kind,
    pattern: row.pattern,
    effect: row.effect,
    targetDomain: row.target_domain,
    createdBy: row.created_by,
    sourceMessageId: row.source_message_id,
    hitCount: row.hit_count,
    lastHitAt: row.last_hit_at,
    disabled: row.disabled !== 0,
    createdAt: row.created_at,
  };
}

export function ensureSignalTriageSchema(db: Database): void {
  if (
    isSchemaEnsured(db, "signal_triage_rules") &&
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='signal_triage_rules'").get()
  ) {
    return;
  }
  db.exec(SIGNAL_TRIAGE_RULES_SCHEMA);
  markSchemaEnsured(db, "signal_triage_rules");
}

function normalizeIgnorePattern(rawPattern: string): { source?: string; matchKind: TriageMatchKind; pattern: string } {
  const trimmed = rawPattern.trim();
  const fromSource = trimmed.match(/^忽略来自\s+([A-Za-z0-9_-]+)\s+的类似(?:通知|提醒)[：:]\s*(.+)$/);
  if (fromSource) {
    return {
      source: fromSource[1]!.trim(),
      matchKind: "title_prefix",
      pattern: fromSource[2]!.trim(),
    };
  }
  const quoted = trimmed.match(/^忽略类似「(.+?)」的(?:提醒|通知)$/);
  if (quoted) {
    return {
      matchKind: "keyword",
      pattern: quoted[1]!.trim(),
    };
  }
  return {
    matchKind: "keyword",
    pattern: trimmed,
  };
}

export class SignalTriageRuleStore {
  constructor(private readonly db: Database) {
    ensureSignalTriageSchema(this.db);
  }

  list(options?: { includeDisabled?: boolean }): SignalTriageRule[] {
    const sql = options?.includeDisabled
      ? "SELECT * FROM signal_triage_rules ORDER BY created_at DESC, rule_id ASC"
      : "SELECT * FROM signal_triage_rules WHERE disabled = 0 ORDER BY created_at DESC, rule_id ASC";
    return (this.db.query(sql).all() as TriageRuleRow[]).map(mapRow);
  }

  get(ruleId: string): SignalTriageRule | undefined {
    const row = this.db
      .query("SELECT * FROM signal_triage_rules WHERE rule_id = ?")
      .get(ruleId) as TriageRuleRow | null;
    return row ? mapRow(row) : undefined;
  }

  addRule(input: {
    source?: string;
    matchKind?: TriageMatchKind;
    pattern: string;
    effect?: TriageRuleEffect;
    targetDomain?: string | null;
    createdBy: string;
    sourceMessageId?: string | null;
    now?: number;
  }): SignalTriageRule {
    const parsed = input.matchKind
      ? { source: input.source, matchKind: input.matchKind, pattern: input.pattern.trim() }
      : normalizeIgnorePattern(input.pattern);
    const source = (input.source ?? parsed.source ?? "all").trim() || "all";
    const matchKind = parsed.matchKind;
    const pattern = parsed.pattern.slice(0, 200);
    const effect = input.effect ?? "mute";
    if (!pattern) throw new Error("triage rule pattern is required");
    if (!VALID_MATCH_KINDS.has(matchKind)) throw new Error(`invalid match_kind: ${matchKind}`);
    if (!VALID_EFFECTS.has(effect)) throw new Error(`invalid effect: ${effect}`);
    if (effect === "route_domain" && !input.targetDomain?.trim()) {
      throw new Error("route_domain requires targetDomain");
    }
    const now = input.now ?? Date.now();
    const createdBy = input.createdBy.trim() || "operator";

    return immediateTx(this.db, () => {
      const existing = this.db
        .query(
          "SELECT * FROM signal_triage_rules WHERE source = ? AND match_kind = ? AND pattern = ? AND effect = ?",
        )
        .get(source, matchKind, pattern, effect) as TriageRuleRow | null;
      if (existing) {
        this.db
          .query(
            "UPDATE signal_triage_rules SET disabled = 0, target_domain = COALESCE(?, target_domain), source_message_id = COALESCE(?, source_message_id) WHERE rule_id = ?",
          )
          .run(input.targetDomain ?? null, input.sourceMessageId ?? null, existing.rule_id);
        return this.get(existing.rule_id)!;
      }
      const ruleId = randomUUID();
      this.db
        .query(
          `INSERT INTO signal_triage_rules(
            rule_id, source, match_kind, pattern, effect, target_domain,
            created_by, source_message_id, hit_count, last_hit_at, disabled, created_at
          ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, ?)`,
        )
        .run(
          ruleId,
          source,
          matchKind,
          pattern,
          effect,
          input.targetDomain?.trim() || null,
          createdBy,
          input.sourceMessageId ?? null,
          now,
        );
      return this.get(ruleId)!;
    });
  }

  revokeRule(ruleId: string): SignalTriageRule | undefined {
    return immediateTx(this.db, () => {
      this.db.query("UPDATE signal_triage_rules SET disabled = 1 WHERE rule_id = ?").run(ruleId);
      return this.get(ruleId);
    });
  }

  matchesSignal(
    rule: SignalTriageRule,
    item: {
      source: string;
      title: string;
      summary: string;
      message?: { chatId?: string; chatName?: string; text?: string };
    },
  ): boolean {
    if (rule.disabled) return false;
    if (rule.source !== "all" && rule.source !== "*" && rule.source !== item.source) return false;
    const needle = rule.pattern.toLowerCase();
    if (!needle) return false;
    switch (rule.matchKind) {
      case "chat": {
        const chatId = item.message?.chatId?.toLowerCase() ?? "";
        const chatName = item.message?.chatName?.toLowerCase() ?? "";
        return chatId === needle || chatName.includes(needle) || item.title.toLowerCase().includes(needle);
      }
      case "sender":
      case "repo":
        return item.title.toLowerCase().includes(needle) || item.summary.toLowerCase().includes(needle);
      case "title_prefix":
        return (
          item.title.toLowerCase().startsWith(needle) ||
          item.title.toLowerCase().includes(needle)
        );
      case "keyword":
      default: {
        const haystack = `${item.title}\n${item.summary}\n${item.message?.text ?? ""}`.toLowerCase();
        return haystack.includes(needle);
      }
    }
  }

  applyToSignals<
    T extends {
      id: string;
      source: string;
      title: string;
      summary: string;
      urgent?: boolean;
      domainId?: string;
      message?: { chatId?: string; chatName?: string; text?: string };
    },
  >(items: T[], now = Date.now()): { items: T[]; mutedCount: number; matchedRuleIds: string[] } {
    const activeRules = this.list({ includeDisabled: false });
    if (!activeRules.length || !items.length) {
      return { items, mutedCount: 0, matchedRuleIds: [] };
    }
    const hits = new Map<string, number>();
    const kept: T[] = [];
    let mutedCount = 0;

    for (const rawItem of items) {
      let current = { ...rawItem };
      let muted = false;
      for (const rule of activeRules) {
        if (!this.matchesSignal(rule, current)) continue;
        hits.set(rule.ruleId, (hits.get(rule.ruleId) ?? 0) + 1);
        if (rule.effect === "mute") {
          muted = true;
          break;
        }
        if (rule.effect === "downgrade_inbox") {
          current.urgent = false;
        } else if (rule.effect === "boost_now") {
          current.urgent = true;
        } else if (rule.effect === "route_domain" && rule.targetDomain) {
          current.domainId = rule.targetDomain;
        }
      }
      if (muted) {
        mutedCount++;
      } else {
        kept.push(current);
      }
    }

    if (hits.size > 0) {
      immediateTx(this.db, () => {
        const stmt = this.db.prepare(
          "UPDATE signal_triage_rules SET hit_count = hit_count + ?, last_hit_at = ? WHERE rule_id = ?",
        );
        for (const [ruleId, count] of hits) {
          stmt.run(count, now, ruleId);
        }
      });
    }

    return { items: kept, mutedCount, matchedRuleIds: [...hits.keys()] };
  }
}

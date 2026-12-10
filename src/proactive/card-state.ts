import { Database } from "bun:sqlite";
import { cardCallbackButton, extractButtonCallbackValue } from "../adapters/feishu-cardkit";

export const PROACTIVE_CARD_SCHEMA = `
  CREATE TABLE IF NOT EXISTS proactive_brief_cards(
    message_id TEXT PRIMARY KEY,
    document TEXT NOT NULL,
    selections TEXT NOT NULL DEFAULT '{}',
    card_id TEXT,
    card_sequence INTEGER NOT NULL DEFAULT 0
  );
`;

type Card = Record<string, unknown>;
type ActionValue = Record<string, unknown>;
interface Selection {
  action: ActionValue;
  label: string;
  state: "selected" | "succeeded" | "failed";
  detail?: string;
  ruleId?: string;
  revoked?: boolean;
}
interface CardRow { document: string; selections: string }
interface CardState { document: Card; selections: Record<string, Selection> }
const record = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));

function elements(card: Card): Record<string, unknown>[] {
  const body = record(card.body) ? card.body : card;
  if (!Array.isArray(body.elements)) throw new Error("Original card document is unavailable");
  return body.elements.filter(record);
}
function buttons(row: Record<string, unknown>): Record<string, unknown>[] {
  if (row.tag !== "column_set" || !Array.isArray(row.columns)) return [];
  return row.columns.filter(record).flatMap(column => Array.isArray(column.elements) ? column.elements.filter(record).filter(element => element.tag === "button") : []);
}
function rowKey(row: Record<string, unknown>, index: number): string {
  const value = buttons(row).map(extractButtonCallbackValue).find(value => record(value) && typeof value.cardItemId === "string");
  return record(value) ? String(value.cardItemId) : `legacy-row:${index}`;
}
function sameAction(a: ActionValue, b: ActionValue): boolean {
  // Authority-bearing fields must match retained server evidence, not an edited callback.
  return ["kind", "actionType", "cardItemId", "filterKind", "observationId", "prompt", "ignoreRule"].every(key => a[key] === b[key]);
}
function escapeMarkdown(text: string): string {
  return text.replace(/[<>`*_\\]/g, "");
}

export function isActionableProactiveCard(document: unknown): boolean {
  if (!record(document) || document.type === "card") return false;
  const body = record(document.body) ? document.body : document;
  if (!Array.isArray(body.elements)) return false;
  return elements(document).some((row) =>
    buttons(row).some((button) => extractButtonCallbackValue(button) !== undefined),
  );
}

/** Durable per-item selection. A disabled UI is backed by an atomic first-choice-wins fence. */
export class ProactiveCardStore {
  constructor(private readonly db: Database) {
    const exists = this.db
      .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proactive_brief_cards'")
      .get();
    if (exists) {
      const cols = new Set(
        (this.db.query("PRAGMA table_info(proactive_brief_cards)").all() as { name: string }[]).map((c) => c.name),
      );
      if (!cols.has("card_id")) this.db.exec("ALTER TABLE proactive_brief_cards ADD COLUMN card_id TEXT");
      if (!cols.has("card_sequence")) this.db.exec("ALTER TABLE proactive_brief_cards ADD COLUMN card_sequence INTEGER NOT NULL DEFAULT 0");
    }
  }
  private atomic<T>(work: () => T): T {
    return this.db.inTransaction ? work() : this.db.transaction(work).immediate();
  }
  register(messageId: string, document: Card, cardId?: string): void {
    elements(document);
    this.atomic(() => {
      this.db
        .query("INSERT OR IGNORE INTO proactive_brief_cards(message_id,document,card_id) VALUES(?,?,?)")
        .run(messageId, JSON.stringify(document), cardId ?? null);
      if (cardId) {
        this.db
          .query("UPDATE proactive_brief_cards SET card_id=? WHERE message_id=? AND card_id IS NULL")
          .run(cardId, messageId);
      }
    });
  }
  getCardMeta(messageId: string): { cardId: string | null; cardSequence: number } | undefined {
    const row = this.db
      .query<{ card_id: string | null; card_sequence: number }, [string]>(
        "SELECT card_id, card_sequence FROM proactive_brief_cards WHERE message_id=?",
      )
      .get(messageId);
    return row ? { cardId: row.card_id, cardSequence: row.card_sequence } : undefined;
  }
  advanceCardSequence(messageId: string, step = 1): number {
    return this.atomic(() => {
      const row = this.db
        .query<{ card_sequence: number }, [number, string]>(
          "UPDATE proactive_brief_cards SET card_sequence = card_sequence + ? WHERE message_id=? RETURNING card_sequence",
        )
        .get(step, messageId);
      if (!row) throw new Error("Original card document is unavailable");
      return row.card_sequence;
    });
  }
  private load(messageId: string): CardState | undefined {
    const row = this.db.query<CardRow, [string]>("SELECT document,selections FROM proactive_brief_cards WHERE message_id=?").get(messageId);
    return row ? { document: JSON.parse(row.document), selections: JSON.parse(row.selections) } : undefined;
  }
  has(messageId: string): boolean {
    const state = this.load(messageId);
    return Boolean(state && isActionableProactiveCard(state.document));
  }
  select(messageId: string, requested: ActionValue): { fresh: boolean; key: string; action: ActionValue; phase: Selection["state"] } {
    return this.atomic(() => {
      const state = this.load(messageId);
      if (!state) throw new Error("Original card document is unavailable");
      if (
        requested.actionType === "revoke_triage_rule" &&
        typeof requested.cardItemId === "string" &&
        typeof requested.ruleId === "string"
      ) {
        const existing = state.selections[requested.cardItemId];
        if (!existing || existing.ruleId !== requested.ruleId) {
          throw new Error("Card rule revocation target does not match retained selection");
        }
        if (existing.revoked) {
          return { fresh: false, key: requested.cardItemId, action: requested, phase: existing.state };
        }
        return { fresh: true, key: requested.cardItemId, action: requested, phase: "selected" };
      }
      const matches = elements(state.document).flatMap((row, index) => buttons(row).filter(button => {
        const val = extractButtonCallbackValue(button);
        return val !== undefined && sameAction(val, requested);
      }).map(button => ({ key: rowKey(row, index), button })));
      if (matches.length !== 1) throw new Error("Card option does not match its original message");
      const { key, button } = matches[0]!;
      const previous = state.selections[key];
      if (previous) return { fresh: false, key, action: previous.action, phase: previous.state };
      const action = extractButtonCallbackValue(button)!;
      const label = record(button.text) ? String(button.text.content ?? "该操作") : "该操作";
      state.selections[key] = { action, label, state: "selected" };
      this.db.query("UPDATE proactive_brief_cards SET selections=? WHERE message_id=?").run(JSON.stringify(state.selections), messageId);
      return { fresh: true, key, action, phase: "selected" };
    });
  }
  finish(messageId: string, key: string, outcome: "succeeded" | "failed", detail: string, meta?: { ruleId?: string }): void {
    this.atomic(() => {
      const state = this.load(messageId);
      const selection = state?.selections[key];
      if (!state || !selection) throw new Error("Card selection is unavailable");
      selection.state = outcome;
      selection.detail = detail;
      if (meta?.ruleId) selection.ruleId = meta.ruleId;
      this.db.query("UPDATE proactive_brief_cards SET selections=? WHERE message_id=?").run(JSON.stringify(state.selections), messageId);
    });
  }
  revoke(messageId: string, key: string, detail: string): void {
    this.atomic(() => {
      const state = this.load(messageId);
      const selection = state?.selections[key];
      if (!state || !selection) throw new Error("Card selection is unavailable");
      selection.revoked = true;
      selection.detail = detail;
      this.db.query("UPDATE proactive_brief_cards SET selections=? WHERE message_id=?").run(JSON.stringify(state.selections), messageId);
    });
  }
  render(messageId: string): Card {
    const state = this.load(messageId);
    if (!state) throw new Error("Original card document is unavailable");
    const card = structuredClone(state.document);
    const body = record(card.body) ? card.body : card;
    const next: Record<string, unknown>[] = [];
    for (const [index, row] of elements(card).entries()) {
      next.push(row);
      const selection = state.selections[rowKey(row, index)];
      if (!selection || row.tag !== "column_set") continue;
      for (const button of buttons(row)) {
        const val = extractButtonCallbackValue(button);
        const selected = val !== undefined && sameAction(val, selection.action);
        button.type = selected ? "primary" : "default";
        button.disabled = true;
        if (selected) {
          button.text = { tag: "plain_text", content: `✓ 已选中 · ${selection.label}` };
          // Disabled buttons can be greyed out by Feishu. A static colored badge in
          // the chosen column keeps the selection visibly highlighted on all clients.
          const column = Array.isArray(row.columns) ? row.columns.filter(record).find(column => Array.isArray(column.elements) && column.elements.includes(button)) : undefined;
          if (column && Array.isArray(column.elements)) column.elements.unshift({ tag: "markdown", content: "<font color='blue'>**✓ 已选中**</font>" });
        }
        delete button.behaviors;
        delete button.value;
        delete button.confirm;
      }
      const detail = selection.detail ?? "选择已记录，正在处理；不会重复执行。";
      next.push({ tag: "markdown", content: `<font color='${selection.state === "failed" ? "orange" : "green"}'>${escapeMarkdown(detail)}</font>` });
      if (selection.state === "succeeded" && selection.ruleId && !selection.revoked) {
        const key = rowKey(row, index);
        next.push({
          tag: "column_set",
          flex_mode: "none",
          horizontal_spacing: "8px",
          columns: [
            {
              tag: "column",
              width: "auto",
              elements: [
                cardCallbackButton({
                  label: "撤销此规则",
                  type: "default",
                  size: "small",
                  value: {
                    kind: "proactive_action",
                    actionType: "revoke_triage_rule",
                    cardItemId: key,
                    ruleId: selection.ruleId,
                  },
                }),
              ],
            },
          ],
        });
      }
    }
    body.elements = next;
    return card;
  }
}

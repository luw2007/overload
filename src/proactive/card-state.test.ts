import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { extractButtonCallbackValue } from "../adapters/feishu-cardkit";
import { buildInteractiveBriefCard } from "./brief";
import { PROACTIVE_CARD_SCHEMA, ProactiveCardStore } from "./card-state";

const databases: Database[] = [];
afterEach(() => databases.splice(0).forEach(db => db.close()));
function fixture() {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec(PROACTIVE_CARD_SCHEMA);
  const cards = new ProactiveCardStore(db);
  const card = buildInteractiveBriefCard("Original title", {
    overview: "Original overview", agenda: ["Agenda evidence"],
    items: ["First", "Second"].map(title => ({ category: "messages", title, fact: "Original evidence", suggestion: "Review evidence", actionLabel: "推进", actionPrompt: `Review ${title}`, ignoreRule: `Ignore ${title}`, messageObservation: { id: title, canBlockChat: true } })),
  }, "messages:2");
  const rows = (card.body as any).elements.filter((element: any) => element.tag === "column_set");
  const options: any[][] = rows.map((row: any) => row.columns.flatMap((column: any) => column.elements));
  cards.register("original-card", card);
  return { db, cards, card, options };
}
function renderedOptions(card: any): any[][] {
  return card.body.elements.filter((el: any) => el.tag === "column_set").map((row: any) => row.columns.flatMap((column: any) => column.elements).filter((element: any) => element.tag === "button"));
}

test("selection highlights one button, disables its alternatives, and preserves every unrelated part of the original card", () => {
  const { cards, card, options } = fixture();
  const original = JSON.stringify(card);
  const choice = cards.select("original-card", extractButtonCallbackValue(options[0]![2])!);
  cards.finish("original-card", choice.key, "succeeded", "屏蔽已生效");
  const rendered = cards.render("original-card");
  const rows = renderedOptions(rendered);
  expect(rows[0]!.map(button => button.type)).toEqual(["default", "default", "primary"]);
  expect(rows[0]!.every(button => button.disabled && !button.behaviors && !button.value && !button.confirm)).toBeTrue();
  expect(rows[0]![2].text.content).toContain("✓ 已选中");
  const selectedColumn = (rendered.body as any).elements.find((element: any) => element.tag === "column_set").columns[2];
  expect(selectedColumn.elements[0]).toEqual({ tag: "markdown", content: "<font color='blue'>**✓ 已选中**</font>" });
  expect(rows[1]).toEqual(options[1]);
  expect(rendered.header).toEqual(card.header);
  expect(JSON.stringify(rendered)).toContain("Original overview");
  expect(JSON.stringify(rendered)).toContain("Original evidence");
  expect(JSON.stringify(rendered)).toContain("Agenda evidence");
  expect(JSON.stringify(rendered)).toContain("屏蔽已生效");
  expect(JSON.stringify(card)).toBe(original);
});

test("first choice wins across store handles, nested transactions, stale clicks, and repeated registration", () => {
  const { db, cards, card, options } = fixture();
  const first = db.transaction(() => cards.select("original-card", extractButtonCallbackValue(options[0]![1])!))();
  const peer = new ProactiveCardStore(db);
  cards.finish("original-card", first.key, "succeeded", "Applied once");
  cards.register("original-card", { ...card, header: { title: "must not overwrite" } });
  const losing = peer.select("original-card", extractButtonCallbackValue(options[0]![2])!);
  expect(losing.fresh).toBeFalse();
  expect(losing.action).toEqual(first.action);
  expect(losing.phase).toBe("succeeded");
  expect(peer.select("original-card", extractButtonCallbackValue(options[0]![1])!).fresh).toBeFalse();
  expect(peer.select("original-card", extractButtonCallbackValue(options[1]![0])!).fresh).toBeTrue();
  expect(peer.render("original-card").header).toEqual(card.header);
});

test("tampered action fields cannot choose or lock an item, and render is deterministic across retries", () => {
  const { cards, card, options } = fixture();
  const action = extractButtonCallbackValue(options[0]![2])!;
  expect(() => cards.select("original-card", { ...action, observationId: "forged" })).toThrow("does not match");
  expect(() => cards.select("original-card", { ...action, cardItemId: "forged" })).toThrow("does not match");
  expect(cards.render("original-card")).toEqual(card);
  const choice = cards.select("original-card", action);
  cards.finish("original-card", choice.key, "failed", "Not completed; verify original context");
  const retry = cards.select("original-card", extractButtonCallbackValue(options[0]![0])!);
  expect(retry.fresh).toBeFalse();
  expect(retry.phase).toBe("failed");
  expect(cards.render("original-card")).toEqual(cards.render("original-card"));
  expect(JSON.stringify(cards.render("original-card"))).toContain("Not completed");
});

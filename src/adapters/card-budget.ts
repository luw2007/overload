/**
 * Layer 1 Pure Primitive: Feishu CardKit JSON 2.0 Byte-Budget Compaction
 * & Fence-Safe UTF-8 Truncation Engine.
 * Zero business card coupling.
 */

import {
  FEISHU_CARD_DEFAULT_BUDGET_BYTES,
  FEISHU_CARD_HARD_LIMIT_BYTES,
  FEISHU_TRUNCATION_NOTICE_TEXT,
  type FeishuCardV2,
  type FeishuCardV2Element,
  type FeishuMarkdownElement,
  type FeishuSelectOption,
} from "./card-types";

export interface InteractiveCompactTier {
  mdCap: number;
  maxOptions: number;
  optionLabelBytes: number;
  optionValueBytes: number;
  labelBytes: number;
  inputDefaultBytes: number;
  buttonTextBytes: number;
  btnValueStrBytes: number;
  maxExtraKeys: number;
  maxFormElements: number;
  maxColumns: number;
  maxUrlBytes: number;
}

const COMPACT_TIERS: ReadonlyArray<InteractiveCompactTier> = [
  {
    mdCap: 2_400,
    maxOptions: 25,
    optionLabelBytes: 140,
    optionValueBytes: 140,
    labelBytes: 96,
    inputDefaultBytes: 320,
    buttonTextBytes: 64,
    btnValueStrBytes: 240,
    maxExtraKeys: 10,
    maxFormElements: 40,
    maxColumns: 8,
    maxUrlBytes: 512,
  },
  {
    mdCap: 800,
    maxOptions: 14,
    optionLabelBytes: 72,
    optionValueBytes: 96,
    labelBytes: 64,
    inputDefaultBytes: 120,
    buttonTextBytes: 48,
    btnValueStrBytes: 96,
    maxExtraKeys: 4,
    maxFormElements: 20,
    maxColumns: 5,
    maxUrlBytes: 320,
  },
  {
    mdCap: 240,
    maxOptions: 6,
    optionLabelBytes: 40,
    optionValueBytes: 64,
    labelBytes: 40,
    inputDefaultBytes: 48,
    buttonTextBytes: 32,
    btnValueStrBytes: 40,
    maxExtraKeys: 1,
    maxFormElements: 10,
    maxColumns: 4,
    maxUrlBytes: 200,
  },
  {
    mdCap: 64,
    maxOptions: 3,
    optionLabelBytes: 24,
    optionValueBytes: 48,
    labelBytes: 24,
    inputDefaultBytes: 16,
    buttonTextBytes: 24,
    btnValueStrBytes: 16,
    maxExtraKeys: 0,
    maxFormElements: 5,
    maxColumns: 2,
    maxUrlBytes: 128,
  },
];

const CORE_ACTION_KEYS = new Set([
  "kind",
  "action",
  "proactiveAction",
  "command",
  "cardId",
  "itemId",
  "askId",
  "approvalId",
  "signalId",
  "filterId",
  "mutationId",
  "outcomeId",
  "workId",
  "topicId",
  "chatId",
  "senderOpenId",
  "targetVersion",
  "expectedRevision",
  "fromRevision",
  "toRevision",
  "answer",
  "optionId",
  "grantScope",
  "filterScope",
  "externalMessageId",
  "mutationKey",
  "digest",
]);

export function utf8JsonBytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v), "utf8");
}

function cloneCard(card: FeishuCardV2): FeishuCardV2 {
  return JSON.parse(JSON.stringify(card)) as FeishuCardV2;
}

function ensureNotice(card: FeishuCardV2, notice: FeishuMarkdownElement): void {
  if (!card.body.elements.some(e => e.tag === "markdown" && e.content.includes(FEISHU_TRUNCATION_NOTICE_TEXT))) {
    card.body.elements.push(notice);
  }
}

function collapsePanelsRecursive(elements: FeishuCardV2Element[]): void {
  for (const el of elements) {
    if (el.tag === "collapsible_panel") {
      el.expanded = false;
      el.header.title.content = truncatePlainUtf8(el.header.title.content, 80) || "详情";
      const preview = el.elements
        .map(e => (e.tag === "markdown" ? e.content : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      el.elements = [{ tag: "markdown", content: truncateUtf8(preview, 180) || "（详情已折叠精简）" }];
    } else if (el.tag === "column_set") {
      for (const c of el.columns) collapsePanelsRecursive(c.elements);
    } else if (el.tag === "form") {
      collapsePanelsRecursive(el.elements);
    }
  }
}

function collectMutableMd(
  elements: FeishuCardV2Element[],
  exclude: FeishuMarkdownElement,
): FeishuMarkdownElement[] {
  const out: FeishuMarkdownElement[] = [];
  for (const el of elements) {
    if (el.tag === "markdown" && el !== exclude && !el.content.includes(FEISHU_TRUNCATION_NOTICE_TEXT)) {
      out.push(el);
    } else if (el.tag === "column_set") {
      for (const c of el.columns) out.push(...collectMutableMd(c.elements, exclude));
    } else if (el.tag === "collapsible_panel" || el.tag === "form") {
      out.push(...collectMutableMd(el.elements, exclude));
    }
  }
  return out;
}

function compactSelectOptions(
  options: FeishuSelectOption[],
  mustKeepValues: ReadonlyArray<string>,
  maxOptions: number,
  labelBytes: number,
  valueBytes: number,
): FeishuSelectOption[] {
  const keepSet = new Set(mustKeepValues);
  const pinned = options.filter(o => keepSet.has(o.value));
  const rest = options.filter(o => !keepSet.has(o.value));
  const combined = [...pinned, ...rest].slice(0, Math.max(1, maxOptions));
  const usedValues = new Set<string>();

  return combined.map((opt, idx) => {
    let val =
      Buffer.byteLength(opt.value, "utf8") <= valueBytes
        ? opt.value
        : sliceCodePointsToBytes(opt.value, Math.max(8, valueBytes - 6));
    if (usedValues.has(val)) {
      val = `${sliceCodePointsToBytes(val, Math.max(4, valueBytes - 8))}_${idx}`;
    }
    usedValues.add(val);
    return {
      text: {
        tag: "plain_text",
        content: truncatePlainUtf8(opt.text.content, labelBytes) || `选项 ${idx + 1}`,
      },
      value: val,
    };
  });
}

function compactActionValue(
  obj: Record<string, unknown>,
  strCapBytes: number,
  maxExtraKeys: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let extraCount = 0;
  const coreStrCap = Math.max(strCapBytes, 96);

  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    if (CORE_ACTION_KEYS.has(key)) {
      if (typeof val === "string") {
        out[key] = truncatePlainUtf8(val, coreStrCap);
      } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
        out[key] = val;
      } else {
        out[key] = truncatePlainUtf8(JSON.stringify(val), coreStrCap);
      }
      continue;
    }

    if (extraCount >= maxExtraKeys) continue;
    const safeKey = key.length <= 64 ? key : sliceCodePointsToBytes(key, 64);
    if (typeof val === "string") {
      out[safeKey] = truncatePlainUtf8(val, strCapBytes);
    } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
      out[safeKey] = val;
    } else {
      const serialized = JSON.stringify(val);
      if (serialized !== undefined) {
        out[safeKey] =
          Buffer.byteLength(serialized, "utf8") <= strCapBytes
            ? val
            : truncatePlainUtf8(serialized, strCapBytes);
      }
    }
    extraCount += 1;
  }
  return out;
}

function retainInteractiveAndHeadMd(
  elements: FeishuCardV2Element[],
  notice: FeishuMarkdownElement,
): FeishuCardV2Element[] {
  const kept: FeishuCardV2Element[] = [];
  let mdCount = 0;
  for (const el of elements) {
    if (el === notice) continue;
    if (
      el.tag === "form" ||
      el.tag === "button" ||
      (el.tag === "column_set" &&
        el.columns.some(c => c.elements.some(x => x.tag === "button" || x.tag === "form")))
    ) {
      kept.push(el);
    } else if (el.tag === "markdown" && mdCount < 2) {
      kept.push(el);
      mdCount += 1;
    }
  }
  return kept;
}

export function compactInteractiveElements(
  elements: FeishuCardV2Element[],
  tier: InteractiveCompactTier,
): void {
  for (const el of elements) {
    if (el.tag === "form") {
      if (Buffer.byteLength(el.name, "utf8") > 64) el.name = sliceCodePointsToBytes(el.name, 64);
      if (el.elements.length > tier.maxFormElements) {
        const submitBtn = el.elements.find(
          child => child.tag === "button" && child.action_type === "form_submit",
        );
        const kept = el.elements.filter(child => child !== submitBtn).slice(0, tier.maxFormElements - 1);
        if (submitBtn) kept.push(submitBtn);
        el.elements = kept;
      }
      compactInteractiveElements(el.elements, tier);
    } else if (el.tag === "column_set") {
      if (el.columns.length > tier.maxColumns) {
        el.columns = el.columns.slice(0, tier.maxColumns);
      }
      for (const c of el.columns) {
        compactInteractiveElements(c.elements, tier);
      }
    } else if (el.tag === "collapsible_panel") {
      compactInteractiveElements(el.elements, tier);
    } else if (el.tag === "select_static") {
      if (Buffer.byteLength(el.name, "utf8") > 64) el.name = sliceCodePointsToBytes(el.name, 64);
      if (el.placeholder) {
        el.placeholder.content = truncatePlainUtf8(el.placeholder.content, tier.labelBytes);
      }
      el.options = compactSelectOptions(
        el.options,
        el.initial_option ? [el.initial_option] : [],
        tier.maxOptions,
        tier.optionLabelBytes,
        tier.optionValueBytes,
      );
      if (el.initial_option && !el.options.some(o => o.value === el.initial_option)) {
        delete el.initial_option;
      }
    } else if (el.tag === "multi_select_static") {
      if (Buffer.byteLength(el.name, "utf8") > 64) el.name = sliceCodePointsToBytes(el.name, 64);
      if (el.placeholder) {
        el.placeholder.content = truncatePlainUtf8(el.placeholder.content, tier.labelBytes);
      }
      const selected = (el.selected_values ?? []).slice(0, tier.maxOptions);
      el.options = compactSelectOptions(
        el.options,
        selected,
        tier.maxOptions,
        tier.optionLabelBytes,
        tier.optionValueBytes,
      );
      if (el.selected_values) {
        const validSet = new Set(el.options.map(o => o.value));
        const filtered = selected.filter(v => validSet.has(v));
        if (filtered.length > 0) el.selected_values = filtered;
        else delete el.selected_values;
      }
    } else if (el.tag === "input") {
      if (Buffer.byteLength(el.name, "utf8") > 64) el.name = sliceCodePointsToBytes(el.name, 64);
      if (el.label) el.label.content = truncatePlainUtf8(el.label.content, tier.labelBytes);
      if (el.placeholder) {
        el.placeholder.content = truncatePlainUtf8(el.placeholder.content, tier.labelBytes);
      }
      if (el.default_value !== undefined) {
        el.default_value = truncatePlainUtf8(el.default_value, tier.inputDefaultBytes);
      }
    } else if (el.tag === "button") {
      if (el.name && Buffer.byteLength(el.name, "utf8") > 64) {
        el.name = sliceCodePointsToBytes(el.name, 64);
      }
      el.text.content = truncatePlainUtf8(el.text.content, tier.buttonTextBytes) || "操作";
      if (el.url && Buffer.byteLength(el.url, "utf8") > tier.maxUrlBytes) {
        el.url = sliceCodePointsToBytes(el.url, tier.maxUrlBytes);
      }
      if (el.multi_url) {
        el.multi_url.url = sliceCodePointsToBytes(el.multi_url.url, tier.maxUrlBytes);
        if (el.multi_url.pc_url) el.multi_url.pc_url = sliceCodePointsToBytes(el.multi_url.pc_url, tier.maxUrlBytes);
        if (el.multi_url.ios_url) el.multi_url.ios_url = sliceCodePointsToBytes(el.multi_url.ios_url, tier.maxUrlBytes);
        if (el.multi_url.android_url) el.multi_url.android_url = sliceCodePointsToBytes(el.multi_url.android_url, tier.maxUrlBytes);
      }
      if (el.value) {
        el.value = compactActionValue(el.value, tier.btnValueStrBytes, tier.maxExtraKeys);
      }
      if (el.behaviors) {
        for (const b of el.behaviors) {
          if (b.type === "callback") {
            b.value = compactActionValue(b.value, tier.btnValueStrBytes, tier.maxExtraKeys);
          } else if (b.type === "open_url") {
            b.default_url = sliceCodePointsToBytes(b.default_url, tier.maxUrlBytes);
            if (b.pc_url) b.pc_url = sliceCodePointsToBytes(b.pc_url, tier.maxUrlBytes);
            if (b.ios_url) b.ios_url = sliceCodePointsToBytes(b.ios_url, tier.maxUrlBytes);
            if (b.android_url) b.android_url = sliceCodePointsToBytes(b.android_url, tier.maxUrlBytes);
          }
        }
      }
    }
  }
}

function sliceCodePointsToBytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  const cps = Array.from(input);
  let lo = 0;
  let hi = cps.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(cps.slice(0, mid).join(""), "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return cps.slice(0, lo).join("");
}

export function truncatePlainUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  const ell = "…";
  const ellBytes = Buffer.byteLength(ell, "utf8");
  if (maxBytes <= ellBytes) return sliceCodePointsToBytes(input, maxBytes);
  return `${sliceCodePointsToBytes(input, maxBytes - ellBytes)}${ell}`;
}

/**
 * Truncates Markdown text to `<= maxBytes` UTF-8 bytes on whole Unicode codepoints,
 * guaranteeing that triple-backtick code fences (```) remain strictly balanced (even count)
 * even when an unclosed code block contains inline backticks (e.g. ``const tpl = `hi`;``).
 */
export function truncateUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const ell = "…";
  const ellBytes = Buffer.byteLength(ell, "utf8");

  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    const existingFences = Array.from(input.matchAll(/```/g));
    if (existingFences.length % 2 === 0) return input;
    const closedInput = `${input}\n\`\`\``;
    if (Buffer.byteLength(closedInput, "utf8") <= maxBytes) return closedInput;
  }

  if (maxBytes <= ellBytes) {
    const tiny = sliceCodePointsToBytes(input, maxBytes);
    return (tiny.match(/```/g) ?? []).length % 2 === 1 ? "" : tiny;
  }

  const sliced = sliceCodePointsToBytes(input, maxBytes - ellBytes);
  const fenceMatches = Array.from(sliced.matchAll(/```/g));
  if (fenceMatches.length % 2 === 0) {
    return `${sliced}${ell}`;
  }

  // Odd fence count: locate the start of the unclosed ` ``` ` fence
  const lastFenceIdx = fenceMatches[fenceMatches.length - 1]!.index!;
  const prefixBeforeUnclosed = sliced.slice(0, lastFenceIdx);
  const prefixBytes = Buffer.byteLength(prefixBeforeUnclosed, "utf8");
  const closeSuffix = `\n\`\`\`${ell}`;
  const closeSuffixBytes = Buffer.byteLength(closeSuffix, "utf8");
  const rewindBudget = maxBytes - closeSuffixBytes;

  // If budget allows keeping the opening ` ``` ` (3 bytes) plus `\n```…`, rewind cleanly and close
  if (rewindBudget >= prefixBytes + 3) {
    const rewound = sliceCodePointsToBytes(sliced, rewindBudget);
    if ((rewound.match(/```/g) ?? []).length % 2 === 1) {
      return `${rewound}${closeSuffix}`;
    }
  }

  // Otherwise drop the unclosed code block starting at `lastFenceIdx` (retaining 2k even fences before it)
  const cleanBefore = sliceCodePointsToBytes(
    prefixBeforeUnclosed.replace(/[ \t\r\n]+$/, ""),
    maxBytes - ellBytes,
  );
  return `${cleanBefore}${ell}`;
}

/**
 * Enforces Feishu CardKit's <= 28,000 UTF-8 byte ceiling (`Buffer.byteLength(JSON.stringify(card), "utf8")`).
 * Recursively compacts collapsible panels, markdown (including inside `form`), form options/inputs,
 * and oversized button callback payloads, with an absolute minimal-card hard-cap fallback.
 */
export function enforceCardByteBudget(
  cardObj: FeishuCardV2,
  fallbackWebUrl?: string,
  maxBytes = FEISHU_CARD_DEFAULT_BUDGET_BYTES,
): FeishuCardV2 {
  const requestedBudget = Number.isFinite(maxBytes)
    ? Math.max(360, Math.floor(maxBytes))
    : FEISHU_CARD_DEFAULT_BUDGET_BYTES;
  // Cap strictly below 28,000 (<= 27,999) so both `< 28_000` and `<= effectiveCap` always hold
  const effectiveCap = Math.min(requestedBudget, FEISHU_CARD_HARD_LIMIT_BYTES - 1);
  const softBudget =
    requestedBudget >= FEISHU_CARD_HARD_LIMIT_BYTES
      ? FEISHU_CARD_HARD_LIMIT_BYTES - 256
      : effectiveCap;

  if (utf8JsonBytes(cardObj) <= softBudget) return cloneCard(cardObj);

  const card = cloneCard(cardObj);
  const trimmedUrl = fallbackWebUrl?.trim() ?? "";
  const canEmbedUrl =
    trimmedUrl.length > 0 &&
    Buffer.byteLength(trimmedUrl, "utf8") <= Math.min(512, Math.max(64, Math.floor(effectiveCap / 4)));
  const notice: FeishuMarkdownElement = {
    tag: "markdown",
    content: canEmbedUrl
      ? `[${FEISHU_TRUNCATION_NOTICE_TEXT}](${trimmedUrl})`
      : FEISHU_TRUNCATION_NOTICE_TEXT,
    text_size: "notation",
  };

  // Stage 1: Collapse all `collapsible_panel` elements first
  collapsePanelsRecursive(card.body.elements);
  ensureNotice(card, notice);
  if (utf8JsonBytes(card) <= effectiveCap) return card;

  // Stage 2: Progressive multi-tier compression across markdown, `form` controls/options, and button payloads
  for (const tier of COMPACT_TIERS) {
    for (const mdEl of collectMutableMd(card.body.elements, notice)) {
      mdEl.content = truncateUtf8(mdEl.content, tier.mdCap);
    }
    compactInteractiveElements(card.body.elements, tier);
    ensureNotice(card, notice);
    if (utf8JsonBytes(card) <= effectiveCap) return card;
  }

  // Stage 3: Shed non-interactive blocks and tighten header + remaining markdown
  card.header.title.content = truncatePlainUtf8(card.header.title.content, 96) || "通知";
  if (card.header.subtitle) {
    card.header.subtitle.content = truncatePlainUtf8(card.header.subtitle.content, 64);
  }
  card.body.elements = retainInteractiveAndHeadMd(card.body.elements, notice);
  for (const mdEl of collectMutableMd(card.body.elements, notice)) {
    mdEl.content = truncateUtf8(mdEl.content, 32);
  }
  ensureNotice(card, notice);
  if (utf8JsonBytes(card) <= effectiveCap) return card;

  // Stage 4: Absolute hard-cap fallback — shed remaining heavy elements until strictly <= effectiveCap
  while (card.body.elements.length > 1 && utf8JsonBytes(card) > effectiveCap) {
    const idx = card.body.elements.findIndex(el => el !== notice);
    if (idx === -1) break;
    card.body.elements.splice(idx, 1);
    ensureNotice(card, notice);
  }
  if (utf8JsonBytes(card) <= effectiveCap) return card;

  // Final minimal valid Schema 2.0 card guarantee (~250–320 UTF-8 bytes)
  notice.content = FEISHU_TRUNCATION_NOTICE_TEXT;
  delete card.header.subtitle;
  card.header.title.content = truncatePlainUtf8(card.header.title.content || "通知", 48) || "通知";
  if (Buffer.byteLength(String(card.header.template), "utf8") > 16) {
    card.header.template = "blue";
  }
  card.config = { update_multi: true };
  card.body = { elements: [notice] };
  return card;
}

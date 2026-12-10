/**
 * Unified outbound line-level privacy stripping (P2-4).
 *
 * Strips any line containing `[private]`, `[inference]`, `[用户原话]`, `[推断]`,
 * `[推断·仅供参考]`, or Persona private-profile headings before external message,
 * card, task, comment, PR draft, or plugin write dispatch.
 */

const PRIVATE_LINE_RE =
  /\[(?:private|inference|用户原话|推断(?:·仅供参考)?)\]|用户说过的评价（原话）|推断（仅供参考，未经确认）/i;

const PRIVATE_BLANK_RUN_RE = /\n{3,}/g;

export function hasPrivateLineMarker(text: string): boolean {
  if (!text) return false;
  return PRIVATE_LINE_RE.test(text);
}

export function isPrivateOutboundLine(line: string): boolean {
  return PRIVATE_LINE_RE.test(line);
}

/**
 * Removes lines marked `[private]` / `[inference]` (or equivalent Chinese privacy markers)
 * while leaving clean strings untouched byte-for-byte.
 */
export function stripPrivateLinesForOutbound(text: string): string {
  if (!text || !PRIVATE_LINE_RE.test(text)) return text;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    if (!PRIVATE_LINE_RE.test(line)) {
      kept.push(line);
    }
  }
  return kept.join("\n").replace(PRIVATE_BLANK_RUN_RE, "\n\n").trim();
}

export function stripPrivateLinesOrThrow(text: string, label = "outbound content"): string {
  const cleaned = stripPrivateLinesForOutbound(text);
  if (!cleaned.trim()) {
    throw new Error(`${label} blocked: empty after stripping [private]/[inference] lines`);
  }
  return cleaned;
}

/**
 * Recursively strips `[private]`/`[inference]` lines from all string values inside an
 * outbound JSON payload (arrays & plain objects). Clean values are preserved unchanged.
 */
export function sanitizeOutboundJsonValue<T>(value: T): T {
  if (typeof value === "string") {
    return stripPrivateLinesForOutbound(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map(item => sanitizeOutboundJsonValue(item)) as T;
  }
  if (value && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) {
      out[k] = sanitizeOutboundJsonValue(v);
    }
    return out as T;
  }
  return value;
}

function cardElementHasVisibleText(el: unknown): boolean {
  if (!el || typeof el !== "object") return false;
  const rec = el as Record<string, unknown>;
  if (typeof rec.content === "string") return rec.content.trim().length > 0;
  if (rec.text && typeof rec.text === "object" && typeof (rec.text as Record<string, unknown>).content === "string") {
    return ((rec.text as Record<string, unknown>).content as string).trim().length > 0;
  }
  if (Array.isArray(rec.columns)) {
    return rec.columns.some(col => {
      if (!col || typeof col !== "object") return false;
      const els = (col as Record<string, unknown>).elements;
      return Array.isArray(els) && els.some(cardElementHasVisibleText);
    });
  }
  return false;
}

function isPureTextCardElement(el: unknown): boolean {
  if (!el || typeof el !== "object") return false;
  const tag = String((el as Record<string, unknown>).tag ?? "");
  return tag === "markdown" || tag === "div" || tag === "plain_text";
}

/**
 * Sanitizes an interactive Feishu CardKit 2.0 / legacy card payload before outbound send.
 * Drops text elements whose entire content was stripped as private, cleans adjacent `hr` dividers,
 * and rejects cards left with zero visible text content when original text existed.
 */
export function sanitizeOutboundCardPayload<T extends Record<string, unknown>>(
  card: T,
): { ok: true; card: T } | { ok: false; error: string } {
  const hadOriginalText =
    card.body && typeof card.body === "object" && Array.isArray((card.body as Record<string, unknown>).elements)
      ? ((card.body as Record<string, unknown>).elements as unknown[]).some(cardElementHasVisibleText)
      : false;

  const sanitized = sanitizeOutboundJsonValue(card);
  const out: Record<string, unknown> = { ...sanitized };

  if (out.header && typeof out.header === "object") {
    const header = { ...(out.header as Record<string, unknown>) };
    if (header.title && typeof header.title === "object") {
      const titleObj = { ...(header.title as Record<string, unknown>) };
      if (typeof titleObj.content === "string" && !titleObj.content.trim()) {
        titleObj.content = "Overload 通知摘要";
      }
      header.title = titleObj;
    }
    if (header.subtitle && typeof header.subtitle === "object") {
      const subObj = header.subtitle as Record<string, unknown>;
      if (typeof subObj.content === "string" && !subObj.content.trim()) {
        delete header.subtitle;
      }
    }
    out.header = header;
  }

  if (out.body && typeof out.body === "object") {
    const body = { ...(out.body as Record<string, unknown>) };
    if (Array.isArray(body.elements)) {
      const filtered: unknown[] = [];
      for (const el of body.elements) {
        if (isPureTextCardElement(el) && !cardElementHasVisibleText(el)) {
          continue;
        }
        filtered.push(el);
      }
      // Remove leading/trailing/consecutive `hr` elements left behind after stripping text blocks.
      const cleanElements: unknown[] = [];
      for (const el of filtered) {
        const isHr = Boolean(el && typeof el === "object" && (el as Record<string, unknown>).tag === "hr");
        const prevIsHr = Boolean(
          cleanElements.length > 0
            && cleanElements[cleanElements.length - 1]
            && typeof cleanElements[cleanElements.length - 1] === "object"
            && (cleanElements[cleanElements.length - 1] as Record<string, unknown>).tag === "hr",
        );
        if (isHr && (cleanElements.length === 0 || prevIsHr)) continue;
        cleanElements.push(el);
      }
      while (
        cleanElements.length > 0
        && cleanElements[cleanElements.length - 1]
        && typeof cleanElements[cleanElements.length - 1] === "object"
        && (cleanElements[cleanElements.length - 1] as Record<string, unknown>).tag === "hr"
      ) {
        cleanElements.pop();
      }
      body.elements = cleanElements;
      if (hadOriginalText && !cleanElements.some(cardElementHasVisibleText)) {
        return {
          ok: false,
          error: "Outbound card blocked: empty after stripping [private]/[inference] lines",
        };
      }
    }
    out.body = body;
  }

  return { ok: true, card: out as T };
}

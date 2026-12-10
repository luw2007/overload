/**
 * Layer 1 Pure Primitive: Feishu CardKit JSON 2.0 Types, Constants,
 * Basic Element Constructors & Markdown/Key Safety Utilities.
 * 100% pure functions, zero side effects, zero business card coupling.
 */

import { createHash } from "node:crypto";

export const FEISHU_CARD_HARD_LIMIT_BYTES = 28_000;
export const FEISHU_CARD_DEFAULT_BUDGET_BYTES = 26_000;
export const FEISHU_TRUNCATION_NOTICE_TEXT =
  "「内容较长已精简，点击前往 Web 查看完整产物 ↗」";

export type FeishuCardTemplate =
  | "blue"
  | "wathet"
  | "turquoise"
  | "green"
  | "yellow"
  | "orange"
  | "red"
  | "carmine"
  | "violet"
  | "purple"
  | "indigo"
  | "grey"
  | "default";

export interface FeishuPlainText {
  tag: "plain_text";
  content: string;
}

export interface FeishuMarkdownElement {
  tag: "markdown";
  content: string;
  text_size?: "normal" | "notation" | "heading" | undefined;
}

export interface FeishuHrElement {
  tag: "hr";
}

export type FeishuButtonBehavior =
  | { type: "callback"; value: Record<string, unknown> }
  | {
      type: "open_url";
      default_url: string;
      pc_url?: string | undefined;
      ios_url?: string | undefined;
      android_url?: string | undefined;
    };

export interface FeishuButtonElement {
  tag: "button";
  name?: string | undefined;
  text: FeishuPlainText;
  type?: "default" | "primary" | "danger" | "primary_filled" | "danger_filled" | "laser" | undefined;
  size?: "tiny" | "small" | "medium" | "large" | undefined;
  disabled?: boolean | undefined;
  action_type?: "link" | "request" | "multi" | "form_submit" | "form_reset" | undefined;
  form_action_type?: "submit" | "reset" | undefined;
  value?: Record<string, unknown> | undefined;
  url?: string | undefined;
  multi_url?:
    | {
        url: string;
        pc_url?: string | undefined;
        ios_url?: string | undefined;
        android_url?: string | undefined;
      }
    | undefined;
  behaviors?: FeishuButtonBehavior[] | undefined;
}

export interface FeishuSelectOption {
  text: FeishuPlainText;
  value: string;
}

export interface FeishuSelectStaticElement {
  tag: "select_static";
  name: string;
  placeholder?: FeishuPlainText | undefined;
  required?: boolean | undefined;
  disabled?: boolean | undefined;
  initial_option?: string | undefined;
  options: FeishuSelectOption[];
}

export interface FeishuMultiSelectStaticElement {
  tag: "multi_select_static";
  name: string;
  placeholder?: FeishuPlainText | undefined;
  required?: boolean | undefined;
  disabled?: boolean | undefined;
  selected_values?: string[] | undefined;
  options: FeishuSelectOption[];
}

export interface FeishuInputElement {
  tag: "input";
  name: string;
  label?: FeishuPlainText | undefined;
  placeholder?: FeishuPlainText | undefined;
  default_value?: string | undefined;
  required?: boolean | undefined;
  disabled?: boolean | undefined;
  max_length?: number | undefined;
}

export interface FeishuColumnElement {
  tag: "column";
  width?: "auto" | "weighted" | undefined;
  weight?: number | undefined;
  vertical_align?: "top" | "center" | "bottom" | undefined;
  elements: FeishuCardV2Element[];
}

export interface FeishuColumnSetElement {
  tag: "column_set";
  flex_mode?: "none" | "stretch" | "flow" | "bisect" | "trisect" | undefined;
  horizontal_spacing?: "small" | "medium" | "large" | "8px" | "12px" | undefined;
  columns: FeishuColumnElement[];
}

export interface FeishuCollapsiblePanelElement {
  tag: "collapsible_panel";
  expanded: boolean;
  header: { title: FeishuPlainText; vertical_align?: "center" | undefined };
  elements: FeishuCardV2Element[];
}

export interface FeishuFormElement {
  tag: "form";
  name: string;
  elements: FeishuCardV2Element[];
}

export type FeishuCardV2Element =
  | FeishuMarkdownElement
  | FeishuHrElement
  | FeishuButtonElement
  | FeishuSelectStaticElement
  | FeishuMultiSelectStaticElement
  | FeishuInputElement
  | FeishuColumnSetElement
  | FeishuCollapsiblePanelElement
  | FeishuFormElement;

export interface FeishuCardV2 {
  schema: "2.0";
  config: { update_multi: true; width_mode?: "default" | "compact" | "fill" | undefined };
  header: {
    title: FeishuPlainText;
    subtitle?: FeishuPlainText | undefined;
    template: FeishuCardTemplate;
  };
  body: { direction?: "vertical" | undefined; elements: FeishuCardV2Element[] };
}

export const UNSAFE_CTRL_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export function escapeCardMarkdown(text: string): string {
  if (!text) return "";
  const normalized = text.replace(/\r\n?/g, "\n").replace(UNSAFE_CTRL_RE, "");
  const tokenRegex = /```[\s\S]*?(?:```|$)|`[^`\n]+`/g;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRegex.exec(normalized)) !== null) {
    if (m.index > last) out += normalized.slice(last, m.index).replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const tok = m[0];
    out += tok.startsWith("```") && !tok.endsWith("```") ? `${tok}\n\`\`\`` : tok;
    last = tokenRegex.lastIndex;
  }
  if (last < normalized.length) {
    out += normalized.slice(last).replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  return out;
}

export function buildAskMutationKey(cardId: string, mutSeq: number): string {
  const cleanId = (cardId || "card").trim().replace(/\s+/g, "_");
  const seq = Number.isFinite(mutSeq) ? Math.max(0, Math.floor(mutSeq)) : 0;
  const suffix = `:m${seq}`;
  if (cleanId.length + suffix.length <= 50) return `${cleanId}${suffix}`;
  const hash = createHash("sha256").update(cleanId).digest("hex").slice(0, 12);
  const prefixLen = Math.max(4, 50 - suffix.length - hash.length - 1);
  return `${cleanId.slice(0, prefixLen)}_${hash}${suffix}`;
}

export function plain(content: string): FeishuPlainText {
  return { tag: "plain_text", content: content.replace(/\r\n?/g, " ").replace(UNSAFE_CTRL_RE, "").trim() };
}

export function md(
  content: string,
  textSize?: FeishuMarkdownElement["text_size"],
): FeishuMarkdownElement {
  return textSize ? { tag: "markdown", content, text_size: textSize } : { tag: "markdown", content };
}

export function div(
  content: string,
  textSize?: FeishuMarkdownElement["text_size"],
): FeishuMarkdownElement {
  return md(content, textSize);
}

export function hr(): FeishuHrElement {
  return { tag: "hr" };
}

export function cbBtn(
  label: string,
  type: "default" | "primary" | "danger",
  value: Record<string, unknown>,
): FeishuButtonElement {
  return { tag: "button", text: plain(label), type, value, behaviors: [{ type: "callback", value }] };
}

export function urlBtn(
  label: string,
  url: string,
  type: "default" | "primary" = "default",
): FeishuButtonElement {
  return {
    tag: "button",
    text: plain(label),
    type,
    url,
    multi_url: { url, pc_url: url, ios_url: url, android_url: url },
    behaviors: [{ type: "open_url", default_url: url, pc_url: url, ios_url: url, android_url: url }],
  };
}

export function col(
  elements: FeishuCardV2Element[],
  opts?: Omit<FeishuColumnElement, "tag" | "elements">,
): FeishuColumnElement {
  return {
    tag: "column",
    width: opts?.width ?? "auto",
    ...(opts?.weight !== undefined ? { weight: opts.weight } : {}),
    vertical_align: opts?.vertical_align ?? "center",
    elements,
  };
}

export function colSet(
  columns: FeishuColumnElement[],
  opts?: Omit<FeishuColumnSetElement, "tag" | "columns">,
): FeishuColumnSetElement {
  return {
    tag: "column_set",
    flex_mode: opts?.flex_mode ?? "flow",
    horizontal_spacing: opts?.horizontal_spacing ?? "8px",
    columns,
  };
}

export function btnRow(buttons: FeishuButtonElement[]): FeishuColumnSetElement {
  return colSet(buttons.map(b => col([b])));
}

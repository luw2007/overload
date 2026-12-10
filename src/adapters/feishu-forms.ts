import type { FeishuCardJson2 } from "./feishu-cardkit";
import { field } from "./feishu-helpers";
import type { ChannelMessage, DecisionFormField } from "./types";

export const CARD_ICON_CHEVRON = "down-bold_outlined" as const;
export const FORM_SUBMIT_ANSWER = "__form__" as const;
export const DECISION_FORM_ELEMENT_ID = "decision_form" as const;
export const DECISION_SUBMIT_BUTTON_ID = "btn_submit_form" as const;

export function isFormDecision(decision: NonNullable<ChannelMessage["decision"]>): boolean {
  return (
    decision.requestMethod === "input" ||
    decision.requestMethod === "editor" ||
    Boolean(decision.formFields?.length)
  );
}

export function extractFormValue(raw: unknown): Record<string, unknown> | undefined {
  const rawEvent = field(raw, "event") ?? raw;
  const rawAction = field(rawEvent, "action") ?? field(raw, "action");
  const fv = field(rawAction, "form_value");
  if (fv && typeof fv === "object" && !Array.isArray(fv)) {
    return fv as Record<string, unknown>;
  }
  const iv = field(rawAction, "input_value");
  if (typeof iv === "string" && iv.trim()) {
    return { answer: iv.trim() };
  }
  return undefined;
}

export const DEFAULT_FORM_SUBMIT_BUTTON_NAMES: readonly string[] = [
  "submit_ask_form_btn",
  "ask_form_submit_btn",
  "submit_form",
  "btn_submit_form",
  "submit",
];

/** Strips Feishu-echoed form submit button keys from `form_value` before decoding. */
export function stripSubmitButtonEcho(
  rawFormValue: Record<string, unknown>,
  submitButtonNames: readonly string[] = DEFAULT_FORM_SUBMIT_BUTTON_NAMES,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawFormValue)) {
    if (!submitButtonNames.includes(key)) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

export function formatFormSummary(
  rawFormValue: Record<string, unknown>,
  submitButtonNames: readonly string[] = DEFAULT_FORM_SUBMIT_BUTTON_NAMES,
): string {
  const cleaned = stripSubmitButtonEcho(rawFormValue, submitButtonNames);
  const entries = Object.entries(cleaned)
    .map(([key, value]) => {
      if (typeof value === "string") {
        const trimmed = value.trim();
        return trimmed ? `${key}: ${trimmed}` : null;
      }
      if (Array.isArray(value)) {
        const joined = value.map((item) => String(item).trim()).filter(Boolean).join(", ");
        return joined ? `${key}: ${joined}` : null;
      }
      if (value !== undefined && value !== null) {
        return `${key}: ${String(value)}`;
      }
      return null;
    })
    .filter((item): item is string => Boolean(item));
  if (entries.length === 0) return "已提交";
  if (entries.length === 1 && Object.keys(cleaned)[0] === "answer") {
    return entries[0]!.replace(/^answer:\s*/, "");
  }
  return entries.join("；");
}

export function decodeFormAnswer(
  formValue: Record<string, unknown>,
  submitButtonNames: readonly string[] = DEFAULT_FORM_SUBMIT_BUTTON_NAMES,
): string | null {
  const cleaned = stripSubmitButtonEcho(formValue, submitButtonNames);
  const hasValue = Object.values(cleaned).some((v) =>
    typeof v === "string" ? v.trim().length > 0 : Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null,
  );
  if (!hasValue) return null;
  const keys = Object.keys(cleaned);
  if (keys.length === 1 && keys[0] === "answer") {
    const raw = cleaned.answer;
    if (typeof raw === "string") return raw.trim();
    if (Array.isArray(raw) && typeof raw[0] === "string") return raw[0].trim();
  }
  return JSON.stringify(cleaned);
}

export function buildCollapsibleDetailElement(detail: string, title = "展开详情 / 证据"): Record<string, unknown> {
  return {
    tag: "collapsible_panel",
    expanded: false,
    header: {
      title: { tag: "markdown", content: title },
      vertical_align: "center",
      icon: { tag: "standard_icon", token: CARD_ICON_CHEVRON, color: "grey" },
    },
    border: { color: "grey", corner_radius: "8px" },
    padding: "10px 12px 10px 12px",
    elements: [{ tag: "markdown", content: detail || " " }],
  };
}

function formFieldElements(
  decision: NonNullable<ChannelMessage["decision"]>,
  fields: DecisionFormField[] | undefined,
): Record<string, unknown>[] {
  if (!fields?.length) {
    return [
      {
        tag: "input",
        name: "answer",
        element_id: "field_answer",
        width: "fill",
        max_length: 1000,
        label: { tag: "plain_text", content: decision.requestMethod === "editor" ? "输入内容" : "回复内容" },
        placeholder: { tag: "plain_text", content: "请输入内容后点击提交…" },
      },
    ];
  }
  return fields.map((f) => {
    const element_id = `field_${f.name}`.slice(0, 20);
    if (f.kind === "select") {
      return {
        tag: "select_static",
        name: f.name,
        element_id,
        width: "fill",
        disabled: false,
        placeholder: { tag: "plain_text", content: f.placeholder ?? `请选择 ${f.label}` },
        options: (f.options ?? []).map((opt) => ({ text: { tag: "plain_text", content: opt }, value: opt })),
        ...(f.defaultValue !== undefined ? { initial_option: f.defaultValue } : {}),
      };
    }
    if (f.kind === "multi_select") {
      return {
        tag: "multi_select_static",
        name: f.name,
        element_id,
        width: "fill",
        disabled: false,
        selected_values: [],
        placeholder: { tag: "plain_text", content: f.placeholder ?? `请选择 ${f.label}` },
        options: (f.options ?? []).map((opt) => ({ text: { tag: "plain_text", content: opt }, value: opt })),
      };
    }
    return {
      tag: "input",
      name: f.name,
      element_id,
      width: "fill",
      max_length: 1000,
      label: { tag: "plain_text", content: f.label },
      placeholder: { tag: "plain_text", content: f.placeholder ?? `请输入 ${f.label}…` },
      ...(f.defaultValue !== undefined ? { default_value: f.defaultValue } : {}),
    };
  });
}

export function buildDecisionFormElement(message: ChannelMessage): Record<string, unknown> {
  const decision = message.decision!;
  return {
    tag: "form",
    element_id: DECISION_FORM_ELEMENT_ID,
    name: DECISION_FORM_ELEMENT_ID,
    elements: [
      ...formFieldElements(decision, decision.formFields),
      {
        tag: "button",
        element_id: DECISION_SUBMIT_BUTTON_ID,
        name: "submit_form",
        text: { tag: "plain_text", content: "提交" },
        type: "primary",
        size: "small",
        width: "default",
        form_action_type: "submit",
        value: {
          itemId: decision.itemId,
          revision: decision.revision,
          ...(decision.materialFingerprint !== undefined ? { materialFingerprint: decision.materialFingerprint } : {}),
          answer: FORM_SUBMIT_ANSWER,
          ...(message.address.threadId ? { threadId: message.address.threadId } : {}),
          ...(message.address.rootMessageId ? { rootMessageId: message.address.rootMessageId } : {}),
        },
      },
    ],
  };
}

/** NFKC-normalizes and case-insensitively deduplicates 2–4 light choice capsule options. */
export function dedupeCapsuleOptions(options: string[]): string[] | null {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of options) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.normalize("NFKC").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  if (out.length < 2 || out.length > 4) return null;
  return out;
}

export function buildLightChoiceCard(opts: {
  title: string;
  question: string;
  options: string[];
  defaultProposal?: string;
  scope: Record<string, unknown>;
}): FeishuCardJson2 | null {
  const deduped = dedupeCapsuleOptions(opts.options);
  if (!deduped) return null;
  return {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: { content: opts.title.slice(0, 50) || "请选择" },
    },
    header: {
      title: { tag: "plain_text", content: opts.title },
      template: "blue",
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: opts.defaultProposal
            ? `${opts.question}\n<font color='grey'>默认建议：${opts.defaultProposal}</font>`
            : opts.question,
        },
        {
          tag: "column_set",
          flex_mode: "none",
          horizontal_spacing: "8px",
          columns: deduped.map((option, idx) => ({
            tag: "column",
            width: "auto",
            elements: [
              {
                tag: "button",
                type: idx === 0 ? "primary" : "default",
                size: "small",
                text: { tag: "plain_text", content: option.slice(0, 32) },
                behaviors: [
                  {
                    type: "callback",
                    value: { kind: "light_choice", answer: option, ...opts.scope },
                  },
                ],
              },
            ],
          })),
        },
      ],
    },
  };
}

export function buildUndoReceiptCard(opts: {
  title: string;
  summary: string;
  undoLabel?: string;
  undoPayload: Record<string, unknown>;
}): FeishuCardJson2 {
  return {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: { content: opts.title.slice(0, 50) || "操作回执" },
    },
    header: {
      title: { tag: "plain_text", content: opts.title },
      template: "green",
    },
    body: {
      elements: [
        { tag: "markdown", content: opts.summary || "已完成" },
        {
          tag: "column_set",
          flex_mode: "none",
          horizontal_spacing: "8px",
          columns: [
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  type: "default",
                  size: "small",
                  text: { tag: "plain_text", content: opts.undoLabel ?? "撤销" },
                  behaviors: [{ type: "callback", value: { kind: "undo_action", ...opts.undoPayload } }],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

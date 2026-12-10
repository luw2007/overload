import { enforceCardByteBudget } from "./card-budget";
import {
  UNSAFE_CTRL_RE,
  btnRow,
  buildAskMutationKey,
  cbBtn,
  escapeCardMarkdown,
  hr,
  md,
  plain,
  type FeishuCardV2,
  type FeishuCardV2Element,
} from "./card-types";

function oneLine(text: string): string {
  return text.replace(/\r\n?/g, " ").replace(/\s+/g, " ").replace(UNSAFE_CTRL_RE, "").trim();
}

export interface AskOptionItem {
  label: string;
  value: string;
}

export type FormAskFieldSpec =
  | {
      kind: "single_select";
      name: string;
      label: string;
      placeholder?: string | undefined;
      required?: boolean | undefined;
      initialOption?: string | undefined;
      options: ReadonlyArray<AskOptionItem>;
    }
  | {
      kind: "multi_select";
      name: string;
      label: string;
      placeholder?: string | undefined;
      required?: boolean | undefined;
      selectedValues?: ReadonlyArray<string> | undefined;
      options: ReadonlyArray<AskOptionItem>;
    }
  | {
      kind: "input";
      name: string;
      label: string;
      placeholder?: string | undefined;
      required?: boolean | undefined;
      defaultValue?: string | undefined;
      maxLength?: number | undefined;
    };

export interface FormAskCardV2Input {
  cardId: string;
  itemId: string;
  askId?: string | undefined;
  workId?: string | undefined;
  topicId?: string | undefined;
  targetVersion?: string | number | undefined;
  title: string;
  prompt: string;
  fields: ReadonlyArray<FormAskFieldSpec>;
  includeSupplementaryInput?: boolean | undefined;
  submitLabel?: string | undefined;
  submittedSummary?: string | undefined;
  submittedValues?: Record<string, unknown> | undefined;
  mutSeq?: number | undefined;
  extraActionValue?: Record<string, unknown> | undefined;
  fallbackWebUrl?: string | undefined;
  maxBytes?: number | undefined;
}

export function buildFormAskCardV2(input: FormAskCardV2Input): FeishuCardV2 {
  const mutKey = buildAskMutationKey(input.cardId, input.mutSeq ?? 0);
  const elements: FeishuCardV2Element[] = [md(escapeCardMarkdown(input.prompt))];
  const isTerminal = Boolean(input.submittedSummary);
  const isInactiveStatus = input.submittedSummary === "已超时" || input.submittedSummary === "已取消";
  const resolveSubmittedFieldValue = (fieldName: string): unknown => {
    if (input.submittedValues && Object.hasOwn(input.submittedValues, fieldName)) {
      return input.submittedValues[fieldName];
    }
    if (
      !isInactiveStatus &&
      input.submittedSummary &&
      input.fields.length === 1 &&
      (fieldName === "answer" || input.fields[0]?.name === fieldName)
    ) {
      return input.submittedSummary;
    }
    return undefined;
  };

  if (input.fields.length > 0) {
    const formEls: FeishuCardV2Element[] = [];
    let hasInput = false;

    for (const f of input.fields) {
      formEls.push(md(`**${escapeCardMarkdown(f.label)}**${f.required ? " *" : ""}`));
      const submittedVal = isTerminal ? resolveSubmittedFieldValue(f.name) : undefined;
      if (f.kind === "single_select") {
        const matchedSubmitted =
          typeof submittedVal === "string" && f.options.some(o => o.value === submittedVal)
            ? submittedVal
            : undefined;
        const selectedOpt = matchedSubmitted ?? f.initialOption;
        formEls.push({
          tag: "select_static",
          name: f.name,
          placeholder: plain(f.placeholder ?? "请选择一项"),
          ...(f.required !== undefined ? { required: f.required } : {}),
          ...(isTerminal ? { disabled: true } : {}),
          ...(selectedOpt ? { initial_option: selectedOpt } : {}),
          options: f.options.map(o => ({ text: plain(o.label), value: o.value })),
        });
      } else if (f.kind === "multi_select") {
        const rawVals = Array.isArray(submittedVal)
          ? submittedVal.map(v => String(v))
          : typeof submittedVal === "string"
            ? submittedVal.split(",").map(s => s.trim()).filter(Boolean)
            : undefined;
        const validSubmitted = rawVals?.filter(v => f.options.some(o => o.value === v));
        const selectedVals = validSubmitted && validSubmitted.length > 0 ? validSubmitted : f.selectedValues;
        formEls.push({
          tag: "multi_select_static",
          name: f.name,
          placeholder: plain(f.placeholder ?? "可选择多项"),
          ...(f.required !== undefined ? { required: f.required } : {}),
          ...(isTerminal ? { disabled: true } : {}),
          ...(selectedVals && selectedVals.length > 0 ? { selected_values: [...selectedVals] } : {}),
          options: f.options.map(o => ({ text: plain(o.label), value: o.value })),
        });
      } else {
        hasInput = true;
        const filledText =
          typeof submittedVal === "string" && submittedVal.trim()
            ? submittedVal.trim().slice(0, 1000)
            : f.defaultValue;
        formEls.push({
          tag: "input",
          name: f.name,
          label: plain(f.label),
          placeholder: plain(f.placeholder ?? "请输入补充说明（选填）"),
          ...(f.required !== undefined ? { required: f.required } : {}),
          ...(isTerminal ? { disabled: true } : {}),
          ...(filledText !== undefined ? { default_value: filledText } : {}),
          ...(f.maxLength !== undefined ? { max_length: f.maxLength } : {}),
        });
      }
    }

    if (input.includeSupplementaryInput && !hasInput) {
      const suppVal = isTerminal ? resolveSubmittedFieldValue("supplementary_note") : undefined;
      formEls.push({
        tag: "input",
        name: "supplementary_note",
        label: plain("补充说明"),
        placeholder: plain("补充上下文或约束条件（选填）"),
        ...(isTerminal ? { disabled: true } : {}),
        ...(typeof suppVal === "string" && suppVal.trim() ? { default_value: suppVal.trim().slice(0, 1000) } : {}),
      });
    }

    if (isTerminal) {
      formEls.push({
        tag: "button",
        name: "submit_ask_form_btn",
        text: plain(isInactiveStatus ? input.submittedSummary! : "已提交"),
        type: "default",
        disabled: true,
        action_type: "form_submit",
        form_action_type: "submit",
      });
    } else {
      const payload: Record<string, unknown> = {
        kind: "ask_form_submit",
        action: "submit_ask_form",
        cardId: input.cardId,
        itemId: input.itemId,
        askId: input.askId ?? input.itemId,
        ...(input.workId ? { workId: input.workId } : {}),
        ...(input.topicId ? { topicId: input.topicId } : {}),
        ...(input.targetVersion !== undefined ? { targetVersion: input.targetVersion } : {}),
        mutationKey: mutKey,
        ...input.extraActionValue,
      };

      formEls.push({
        tag: "button",
        name: "submit_ask_form_btn",
        text: plain(input.submitLabel ?? "提交确认"),
        type: "primary",
        action_type: "form_submit",
        form_action_type: "submit",
        value: payload,
        behaviors: [{ type: "callback", value: payload }],
      });
    }

    const cleanFormId = input.cardId.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 32) || "default";
    elements.push({ tag: "form", name: `ask_form_${cleanFormId}`, elements: formEls });
  }

  if (input.submittedSummary) {
    elements.push(hr());
    elements.push(
      md(
        isInactiveStatus
          ? `${input.submittedSummary === "已超时" ? "⏱️" : "🚫"} **状态**：${escapeCardMarkdown(input.submittedSummary)}`
          : `✅ **已提交回答**：${escapeCardMarkdown(input.submittedSummary)}`,
      ),
    );
  }

  return enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain(`💬 需要你的决策 · ${oneLine(input.title)}`),
        template: input.submittedSummary ? (isInactiveStatus ? "grey" : "green") : "blue",
      },
      body: { direction: "vertical", elements },
    },
    input.fallbackWebUrl,
    input.maxBytes,
  );
}

export interface DecisionAskCardV2Input extends Omit<FormAskCardV2Input, "prompt" | "fields"> {
  prompt?: string | undefined;
  question?: string | undefined;
  approvalId?: string | undefined;
  fields?: ReadonlyArray<FormAskFieldSpec> | undefined;
  options?: ReadonlyArray<AskOptionItem | string> | undefined;
}

export function buildDecisionAskCardV2(input: DecisionAskCardV2Input): FeishuCardV2 {
  const prompt = input.prompt ?? input.question ?? input.title;
  const askId = input.askId ?? input.approvalId ?? input.itemId;
  const fields: ReadonlyArray<FormAskFieldSpec> =
    input.fields && input.fields.length > 0
      ? input.fields
      : input.options && input.options.length > 0
        ? [
            {
              kind: "single_select",
              name: "decision_choice",
              label: "请选择决策项",
              required: true,
              options: input.options.map(opt =>
                typeof opt === "string" ? { label: opt, value: opt } : opt,
              ),
            },
          ]
        : [];
  return buildFormAskCardV2({
    ...input,
    askId,
    prompt,
    fields,
  });
}

export interface InlineChoiceCardV2Input {
  cardId: string;
  itemId: string;
  askId?: string | undefined;
  workId?: string | undefined;
  topicId?: string | undefined;
  targetVersion?: string | number | undefined;
  title: string;
  prompt: string;
  options: ReadonlyArray<AskOptionItem>;
  selectedValue?: string | undefined;
  mutSeq?: number | undefined;
  extraActionValue?: Record<string, unknown> | undefined;
  fallbackWebUrl?: string | undefined;
  maxBytes?: number | undefined;
}

export function buildInlineChoiceCardV2(input: InlineChoiceCardV2Input): FeishuCardV2 {
  const mutKey = buildAskMutationKey(input.cardId, input.mutSeq ?? 0);
  const opts = input.options.slice(0, 4);
  const elements: FeishuCardV2Element[] = [md(escapeCardMarkdown(input.prompt))];

  const isInactiveChoice = input.selectedValue === "已超时" || input.selectedValue === "已取消";
  if (input.selectedValue !== undefined) {
    const hit = opts.find(o => o.value === input.selectedValue);
    if (opts.length > 0) {
      elements.push(
        btnRow(
          opts.map(o => {
            const isSelected = !isInactiveChoice && o.value === input.selectedValue;
            return {
              tag: "button" as const,
              text: plain(isSelected ? `✓ ${o.label}` : o.label),
              type: isSelected ? ("primary" as const) : ("default" as const),
              disabled: true,
            };
          }),
        ),
      );
    }
    elements.push(hr());
    elements.push(
      md(
        isInactiveChoice
          ? `${input.selectedValue === "已超时" ? "⏱️" : "🚫"} **状态**：${escapeCardMarkdown(input.selectedValue)}`
          : `✅ **已选择**：${escapeCardMarkdown(hit ? hit.label : input.selectedValue)}`,
      ),
    );
  } else if (opts.length > 0) {
    elements.push(
      btnRow(
        opts.map((o, idx) =>
          cbBtn(o.label, idx === 0 ? "primary" : "default", {
            kind: "ask_inline_choice",
            action: "decide",
            answer: o.value,
            optionId: o.value,
            cardId: input.cardId,
            itemId: input.itemId,
            askId: input.askId ?? input.itemId,
            ...(input.workId ? { workId: input.workId } : {}),
            ...(input.topicId ? { topicId: input.topicId } : {}),
            ...(input.targetVersion !== undefined ? { targetVersion: input.targetVersion } : {}),
            mutationKey: mutKey,
            ...input.extraActionValue,
          }),
        ),
      ),
    );
  }

  return enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain(`⚡ 快速选择 · ${oneLine(input.title)}`),
        template: input.selectedValue !== undefined ? (isInactiveChoice ? "grey" : "green") : "wathet",
      },
      body: { direction: "vertical", elements },
    },
    input.fallbackWebUrl,
    input.maxBytes,
  );
}

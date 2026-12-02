import { createHash } from "node:crypto";
import { enforceCardByteBudget } from "./card-budget";
import type { FeishuCardV2 } from "./cards-v2";
import { buildCollapsibleDetailElement, buildDecisionFormElement, isFormDecision } from "./feishu-forms";
import {
  decisionLines,
  derivedUuid,
  field,
  GATE_LABELS,
  isStreamingClosedError,
  isStreamingTimeoutError,
  record,
  requiredString,
} from "./feishu-helpers";
import type { ChannelMessage, DeliveryReceipt, ProgressMessage } from "./types";

export const CARDKIT_MAX_CONTENT_BYTES = 24_000;
export const OVERFLOW_NOTICE = "\n\n<font color='grey'>（回复较长，剩余内容已续发在下方）</font>";
export const STREAMING_CAP_NOTICE = "\n\n<font color='grey'>（内容较长，完成后将自动续发完整内容…）</font>";
export const PROGRESS_STATUS_ELEMENT_ID = "progress_status";
export const REPLY_CONTENT_ELEMENT_ID = "reply_content";
export const DECISION_BODY_ELEMENT_ID = "decision_body";

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  let bytes = 0;
  let out = "";
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

export function boundStreamingOutput(
  text: string | undefined,
  maxBytes = CARDKIT_MAX_CONTENT_BYTES,
): string | undefined {
  if (text === undefined) return undefined;
  if (utf8ByteLength(text) <= maxBytes) return text;
  const budget = Math.max(0, maxBytes - utf8ByteLength(STREAMING_CAP_NOTICE));
  return `${sliceUtf8(text, budget)}${STREAMING_CAP_NOTICE}`;
}

export type CardColorTemplate =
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
  | "grey";

export type FeishuCardJson2 = {
  schema: "2.0";
  config: Record<string, unknown>;
  header?: Record<string, unknown>;
  body: {
    elements: Record<string, unknown>[];
  };
};

export type FeishuToastType = "info" | "success" | "warning" | "error";

export type FeishuCardCallbackResponse = {
  toast?: {
    type: FeishuToastType;
    content: string;
    i18n?: Record<string, string>;
  };
  card?: {
    type: "raw";
    data: Record<string, unknown>;
  };
};

export type FeishuRawCardKitApi = {
  card: {
    create(payload: { data: { type: string; data: string } }): Promise<unknown>;
    update(payload: {
      path: { card_id: string };
      data: { card: { type: "card_json"; data: string }; sequence: number; uuid?: string };
    }): Promise<unknown>;
    settings(payload: {
      path: { card_id: string };
      data: { settings: string; sequence: number; uuid?: string };
    }): Promise<unknown>;
  };
  cardElement: {
    content(payload: {
      path: { card_id: string; element_id: string };
      data: { content: string; sequence: number; uuid?: string };
    }): Promise<unknown>;
  };
};

export function cardCallbackButton(opts: {
  label: string;
  value: Record<string, unknown>;
  type?: "primary" | "default" | "danger";
  size?: "small" | "medium" | "large";
  confirm?: { title: string; text: string };
}): Record<string, unknown> {
  return {
    tag: "button",
    type: opts.type ?? "default",
    ...(opts.size ? { size: opts.size } : {}),
    text: { tag: "plain_text", content: opts.label },
    ...(opts.confirm
      ? {
          confirm: {
            title: { tag: "plain_text", content: opts.confirm.title },
            text: { tag: "plain_text", content: opts.confirm.text },
          },
        }
      : {}),
    behaviors: [{ type: "callback", value: opts.value }],
  };
}

export function extractButtonCallbackValue(
  button: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (Array.isArray(button.behaviors)) {
    for (const behavior of button.behaviors) {
      if (
        behavior &&
        typeof behavior === "object" &&
        !Array.isArray(behavior) &&
        (behavior as Record<string, unknown>).type === "callback"
      ) {
        const val = (behavior as Record<string, unknown>).value;
        if (val && typeof val === "object" && !Array.isArray(val)) {
          return val as Record<string, unknown>;
        }
      }
    }
  }
  const legacy = button.value;
  if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
    return legacy as Record<string, unknown>;
  }
  return undefined;
}

export function decisionHeaderTemplate(state: string): CardColorTemplate {
  if (state === "Awaiting decision" || state === "Awaiting confirmation" || state === "open") {
    return "orange";
  }
  if (state === "Applying") return "blue";
  if (state === "Applied" || state === "Active（已授权）") return "green";
  if (state === "Denied" || state === "Failed" || state === "已撤销" || state === "已取消") {
    return "red";
  }
  if (
    state === "Expired" ||
    state === "Cancelled" ||
    state.startsWith("授权已结束") ||
    state === "授权已过期"
  ) {
    return "grey";
  }
  return "yellow";
}

export function progressHeaderTemplate(
  state: string | undefined,
  terminal: boolean,
): CardColorTemplate {
  if (state === "waiting_decision" || state === "stale") return "orange";
  if (state === "failed") return "red";
  if (state === "cancelled" || state === "unknown") return "grey";
  if (state === "completed" || terminal) return "green";
  return "blue";
}

function decisionStateTag(state: string): { label: string; color: string } {
  if (state === "Awaiting decision" || state === "open") return { label: "待决策", color: "orange" };
  if (state === "Awaiting confirmation") return { label: "待确认", color: "orange" };
  if (state === "Applying") return { label: "执行中", color: "blue" };
  if (state === "Applied") return { label: "已执行", color: "green" };
  if (state === "Active（已授权）") return { label: "已授权", color: "green" };
  if (state === "Denied" || state === "Failed" || state === "已撤销" || state === "已取消") {
    return { label: state, color: "red" };
  }
  if (
    state === "Expired" ||
    state === "Cancelled" ||
    state.startsWith("授权已结束") ||
    state === "授权已过期"
  ) {
    return { label: state, color: "neutral" };
  }
  return { label: state, color: "yellow" };
}

export function buildDecisionCard(message: ChannelMessage): FeishuCardJson2 {
  const decision = message.decision;
  if (!decision) throw new Error("decision_required");
  const gate = decision.options.includes("approve") && decision.options.includes("deny");
  const formMode = isFormDecision(decision) && !message.terminal && decision.options.length > 0;
  const labels: string[] = [];
  const columns = formMode
    ? []
    : decision.options.map((answer) => {
        const label =
          gate || !["approve", "deny"].includes(answer)
            ? (GATE_LABELS[answer] ?? answer)
            : answer;
        labels.push(label);
        const type =
          answer === "approve" || answer === "confirm_full_access"
            ? "primary"
            : answer === "deny" || answer === "revoke"
              ? "danger"
              : "default";
        return {
          tag: "column",
          width: "auto",
          elements: [
            cardCallbackButton({
              label,
              type,
              value: {
                itemId: decision.itemId,
                revision: decision.revision,
                materialFingerprint: decision.materialFingerprint,
                answer,
                threadId: message.address.threadId,
                rootMessageId: message.address.rootMessageId,
              },
            }),
          ],
        };
      });
  if (formMode) labels.push("提交");

  const longDetail = Boolean(
    decision.detail && (decision.detail.length > 240 || decision.detail.split("\n").length > 4),
  );
  const tag = decisionStateTag(decision.state);
  const card: FeishuCardJson2 = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: { content: summarizeText(decision.title, "需要决策") },
    },
    header: {
      title: { tag: "plain_text", content: decision.title },
      template: decisionHeaderTemplate(decision.state),
      text_tag_list: [
        {
          tag: "text_tag",
          text: { tag: "plain_text", content: tag.label },
          color: tag.color,
        },
      ],
    },
    body: {
      elements: [
        {
          tag: "markdown",
          element_id: DECISION_BODY_ELEMENT_ID,
          content: decisionLines(decision, labels, longDetail).join("\n"),
        },
        ...(longDetail && decision.detail ? [buildCollapsibleDetailElement(decision.detail)] : []),
        ...(formMode
          ? [{ tag: "hr" }, buildDecisionFormElement(message)]
          : columns.length
            ? [
                { tag: "hr" },
                {
                  tag: "column_set",
                  flex_mode: "none",
                  horizontal_spacing: "8px",
                  columns,
                },
              ]
            : []),
      ],
    },
  };
  return enforceCardByteBudget(card as unknown as FeishuCardV2, decision.reviewUrl) as unknown as FeishuCardJson2;
}

export function summarizeText(primary: string | undefined, fallback: string): string {
  const firstLine = primary
    ?.trim()
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0)
    ?.trim();
  const base = firstLine || fallback;
  return base.length > 50 ? base.slice(0, 49) + "…" : base;
}

export function buildTurnStreamCard(params: {
  title: string;
  statusText: string;
  outputText?: string;
  state?: string;
  streaming: boolean;
  reviewUrl?: string;
}): FeishuCardJson2 {
  const hasOutput = Boolean(params.outputText && params.outputText.length > 0);
  const summaryContent = summarizeText(params.outputText, params.title);
  const elements: Record<string, unknown>[] = [];
  if (params.streaming) {
    elements.push({
      tag: "markdown",
      element_id: PROGRESS_STATUS_ELEMENT_ID,
      content: params.statusText,
    });
    if (hasOutput) {
      elements.push({ tag: "hr" });
      elements.push({
        tag: "markdown",
        element_id: REPLY_CONTENT_ELEMENT_ID,
        content: params.outputText,
      });
    } else {
      elements.push({
        tag: "markdown",
        element_id: REPLY_CONTENT_ELEMENT_ID,
        content: " ",
      });
    }
  } else if (hasOutput) {
    elements.push({
      tag: "markdown",
      element_id: REPLY_CONTENT_ELEMENT_ID,
      content: params.outputText,
    });
    elements.push({
      tag: "collapsible_panel",
      expanded: false,
      header: {
        title: { tag: "plain_text", content: "查看执行过程" },
        vertical_align: "center",
        icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
        icon_position: "right",
        icon_expanded_angle: -180,
      },
      border: { color: "grey", corner_radius: "5px" },
      elements: [
        {
          tag: "markdown",
          element_id: PROGRESS_STATUS_ELEMENT_ID,
          content: params.statusText,
        },
      ],
    });
  } else {
    elements.push({
      tag: "markdown",
      element_id: PROGRESS_STATUS_ELEMENT_ID,
      content: params.statusText,
    });
  }
  if (params.state === "stale" && params.reviewUrl) {
    elements.push({ tag: "markdown", content: `[查看 Web 现场](${params.reviewUrl})` });
  }
  const card: FeishuCardJson2 = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      streaming_mode: params.streaming,
      summary: { content: summaryContent },
      ...(params.streaming
        ? {
            streaming_config: {
              print_frequency_ms: { default: 70 },
              print_step: { default: 1 },
              print_strategy: "fast",
            },
          }
        : {}),
    },
    header: {
      title: { tag: "plain_text", content: params.title },
      template: progressHeaderTemplate(params.state, !params.streaming),
    },
    body: { elements },
  };
  return enforceCardByteBudget(card as unknown as FeishuCardV2, params.reviewUrl) as unknown as FeishuCardJson2;
}

export function buildReplyCard(
  text: string,
  opts?: { title?: string; template?: CardColorTemplate },
): FeishuCardJson2 {
  const card: FeishuCardJson2 = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: { content: summarizeText(text, opts?.title ?? "Overload 回复") },
    },
    ...(opts?.title
      ? {
          header: {
            title: { tag: "plain_text", content: opts.title },
            template: opts.template ?? "blue",
          },
        }
      : {}),
    body: {
      elements: [
        {
          tag: "markdown",
          element_id: REPLY_CONTENT_ELEMENT_ID,
          content: text.length > 0 ? text : " ",
        },
      ],
    },
  };
  if (card.header || utf8ByteLength(JSON.stringify(card)) > 27_744) {
    const withHeader = card.header
      ? card
      : { ...card, header: { title: { tag: "plain_text", content: opts?.title ?? "Overload 回复" }, template: opts?.template ?? "blue" } };
    return enforceCardByteBudget(withHeader as unknown as FeishuCardV2) as unknown as FeishuCardJson2;
  }
  return card;
}

export function buildSpawnRootCard(params: {
  label: string;
  sourceMessageId: string;
  targetCwd?: string;
  promptText: string;
}): FeishuCardJson2 {
  const card: FeishuCardJson2 = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: { content: summarizeText(params.label, "事项专属话题") },
    },
    header: {
      title: { tag: "plain_text", content: `事项专属话题 · ${params.label.slice(0, 40)}` },
      template: "wathet",
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: [
            `**来源简报**：\`${params.sourceMessageId.slice(0, 18)}…\``,
            ...(params.targetCwd ? [`**绑定工作区**：\`${params.targetCwd}\``] : []),
            `**执行指令**：\n${params.promptText}`,
            "<font color='grey'>本话题为该事项独立隔离会话；后续进度、审批与追问均在此话题内闭环。</font>",
          ].join("\n"),
        },
      ],
    },
  };
  return enforceCardByteBudget(card as unknown as FeishuCardV2) as unknown as FeishuCardJson2;
}

export function splitCardChunks(
  text: string,
  maxBytes = CARDKIT_MAX_CONTENT_BYTES,
): string[] {
  const out: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const line of text.split("\n")) {
    const lineBytes = utf8ByteLength(line);
    const sepBytes = current ? 1 : 0;
    if (currentBytes + sepBytes + lineBytes <= maxBytes) {
      current = current ? `${current}\n${line}` : line;
      currentBytes += sepBytes + lineBytes;
      continue;
    }
    if (current) out.push(current);
    let rest = line;
    while (utf8ByteLength(rest) > maxBytes) {
      const piece = sliceUtf8(rest, maxBytes);
      out.push(piece);
      rest = rest.slice(piece.length);
    }
    current = rest;
    currentBytes = utf8ByteLength(current);
  }
  out.push(current);
  return out;
}

export function toastResponse(
  type: FeishuToastType,
  content: string,
  card?: Record<string, unknown>,
): FeishuCardCallbackResponse {
  return {
    toast: { type, content },
    ...(card ? { card: { type: "raw", data: card } } : {}),
  };
}

export function cardReferenceContent(cardId: string): string {
  return JSON.stringify({ type: "card", data: { card_id: cardId } });
}

export function boundCardUuid(raw: string): string {
  if (raw.length <= 50) return raw;
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return `${raw.slice(0, 33)}-${hash}`;
}

export function assertOkResponse(response: unknown): void {
  const code = field(response, "code");
  if (typeof code === "number" && code !== 0) throw response;
}

export async function createCardEntity(
  api: FeishuRawCardKitApi,
  card: Record<string, unknown>,
): Promise<string> {
  const response = await api.card.create({
    data: { type: "card_json", data: JSON.stringify(card) },
  });
  assertOkResponse(response);
  return requiredString(field(field(response, "data"), "card_id"), "card_id");
}

export async function updateCardEntity(
  api: FeishuRawCardKitApi,
  cardId: string,
  card: Record<string, unknown>,
  sequence: number,
  uuid?: string,
): Promise<void> {
  const response = await api.card.update({
    path: { card_id: cardId },
    data: {
      card: { type: "card_json", data: JSON.stringify(card) },
      sequence,
      uuid: boundCardUuid(uuid ?? `u_${cardId}_${sequence}`),
    },
  });
  assertOkResponse(response);
}

export async function streamCardElementContent(
  api: FeishuRawCardKitApi,
  cardId: string,
  elementId: string,
  content: string,
  sequence: number,
  uuid?: string,
): Promise<void> {
  const response = await api.cardElement.content({
    path: { card_id: cardId, element_id: elementId },
    data: {
      content,
      sequence,
      uuid: boundCardUuid(uuid ?? `c_${cardId}_${sequence}`),
    },
  });
  assertOkResponse(response);
}

export async function closeCardStreaming(
  api: FeishuRawCardKitApi,
  cardId: string,
  sequence: number,
  summary?: string,
  uuid?: string,
): Promise<void> {
  const config: Record<string, unknown> = { streaming_mode: false };
  if (summary !== undefined) {
    config.summary = { content: summary };
  }
  const response = await api.card.settings({
    path: { card_id: cardId },
    data: {
      settings: JSON.stringify({ config }),
      sequence,
      uuid: boundCardUuid(uuid ?? `s_${cardId}_${sequence}`),
    },
  });
  assertOkResponse(response);
}

export async function reopenCardStreaming(
  api: FeishuRawCardKitApi,
  cardId: string,
  sequence: number,
  uuid?: string,
): Promise<void> {
  const response = await api.card.settings({
    path: { card_id: cardId },
    data: {
      settings: JSON.stringify({ config: { streaming_mode: true } }),
      sequence,
      uuid: boundCardUuid(uuid ?? `r_${cardId}_${sequence}`),
    },
  });
  assertOkResponse(response);
}

export async function executeCardKitProgressUpdate(
  cardkit: FeishuRawCardKitApi,
  messageId: string,
  message: ProgressMessage,
  withSequenceRetry: <T>(nextSeq: () => number, fn: (seq: number) => Promise<T>) => Promise<{ result: T; seq: number }>,
): Promise<DeliveryReceipt> {
  let localSeq = message.cardSequence ?? 0;
  const nextSeq = message.allocateSequence ?? (() => ++localSeq);
  let lastSeq = localSeq;

  if (message.terminal) {
    const rawOut = message.outputText ?? "";
    const parts =
      utf8ByteLength(rawOut) > CARDKIT_MAX_CONTENT_BYTES
        ? splitCardChunks(rawOut, CARDKIT_MAX_CONTENT_BYTES - utf8ByteLength(OVERFLOW_NOTICE))
        : [rawOut];
    const primaryText = parts.length > 1 ? `${parts[0]}${OVERFLOW_NOTICE}` : (parts[0] ?? "");
    try {
      const closeRes = await withSequenceRetry(nextSeq, (s) =>
        closeCardStreaming(
          cardkit,
          message.cardId!,
          s,
          summarizeText(primaryText, message.title),
          derivedUuid(message.deliveryUuid, `-s${s}`),
        ),
      );
      lastSeq = closeRes.seq;
    } catch (error) {
      if (!isStreamingClosedError(error)) throw error;
    }
    const updateRes = await withSequenceRetry(nextSeq, (s) =>
      updateCardEntity(
        cardkit,
        message.cardId!,
        buildTurnStreamCard({
          title: message.title,
          statusText: message.text,
          outputText: primaryText,
          state: message.state,
          streaming: false,
          reviewUrl: message.reviewUrl,
        }),
        s,
        derivedUuid(message.deliveryUuid, `-u${s}`),
      ),
    );
    lastSeq = updateRes.seq;
    return { state: "sent", messageId, cardId: message.cardId, cardSequence: lastSeq };
  }

  const boundedOutput = boundStreamingOutput(message.outputText);
  const fallbackFullUpdate = async () => {
    const res = await withSequenceRetry(nextSeq, (s) =>
      updateCardEntity(
        cardkit,
        message.cardId!,
        buildTurnStreamCard({
          title: message.title,
          statusText: message.text,
          outputText: boundedOutput,
          state: message.state,
          streaming: false,
          reviewUrl: message.reviewUrl,
        }),
        s,
        derivedUuid(message.deliveryUuid, `-f${s}`),
      ),
    );
    lastSeq = res.seq;
  };

  const runStreamingStep = async () => {
    if (message.streamOnly && !message.titleChanged && boundedOutput !== undefined) {
      const res = await withSequenceRetry(nextSeq, (s) =>
        streamCardElementContent(
          cardkit,
          message.cardId!,
          REPLY_CONTENT_ELEMENT_ID,
          boundedOutput,
          s,
          derivedUuid(message.deliveryUuid, `-r${s}`),
        ),
      );
      lastSeq = res.seq;
    } else if (!message.titleChanged) {
      const pRes = await withSequenceRetry(nextSeq, (s) =>
        streamCardElementContent(
          cardkit,
          message.cardId!,
          PROGRESS_STATUS_ELEMENT_ID,
          message.text,
          s,
          derivedUuid(message.deliveryUuid, `-p${s}`),
        ),
      );
      lastSeq = pRes.seq;
      if (boundedOutput !== undefined) {
        const rRes = await withSequenceRetry(nextSeq, (s) =>
          streamCardElementContent(
            cardkit,
            message.cardId!,
            REPLY_CONTENT_ELEMENT_ID,
            boundedOutput,
            s,
            derivedUuid(message.deliveryUuid, `-r${s}`),
          ),
        );
        lastSeq = rRes.seq;
      }
    } else {
      const tRes = await withSequenceRetry(nextSeq, (s) =>
        updateCardEntity(
          cardkit,
          message.cardId!,
          buildTurnStreamCard({
            title: message.title,
            statusText: message.text,
            outputText: boundedOutput,
            state: message.state,
            streaming: true,
          }),
          s,
          derivedUuid(message.deliveryUuid, `-t${s}`),
        ),
      );
      lastSeq = tRes.seq;
    }
  };

  try {
    await runStreamingStep();
  } catch (error) {
    if (isStreamingTimeoutError(error)) {
      try {
        const reopenRes = await withSequenceRetry(nextSeq, (s) =>
          reopenCardStreaming(cardkit, message.cardId!, s, derivedUuid(message.deliveryUuid, `-o${s}`)),
        );
        lastSeq = reopenRes.seq;
        await runStreamingStep();
      } catch (retryErr) {
        if (!isStreamingClosedError(retryErr)) throw retryErr;
        await fallbackFullUpdate();
      }
    } else if (isStreamingClosedError(error)) {
      await fallbackFullUpdate();
    } else {
      throw error;
    }
  }
  return { state: "sent", messageId, cardId: message.cardId, cardSequence: lastSeq };
}

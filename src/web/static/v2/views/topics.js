/**
 * Topics 专题三栏现场 — Preact-lite VDOM renderer & floating selection <mention> chip capturer.
 * Left pane:   Topic list, Feishu anchor badges (om_ / omt_), INV-05 allow_agent_writes lock.
 * Center pane: Progress & outcome-return timeline.
 * Right pane:  Read-only EvidenceEnvelope summary + capture bar.
 * Floating:    Selection popover (`floating-popover-on-select`, max 8 chips, 16-char label truncation).
 */

import { formatTimestamp } from "../format.js";
import { escapeHtml, h, renderToString } from "../vendor/preact-lite.js";

const MAX_SNIPPET_CHARS = 240;
export const MAX_SELECTION_CHIPS = 8;
export const CHIP_LABEL_MAX_CHARS = 16;

const TIMELINE_KIND_LABELS = Object.freeze({
  progress: "进展",
  return: "回流",
  decision: "决策",
  note: "记录",
});

function isAgentWriteLocked(topic) {
  if (!topic || typeof topic !== "object") return false;
  if (topic.allowAgentWrites === false || topic.allow_agent_writes === false || topic.allow_agent_writes === 0) {
    return true;
  }
  return Boolean(topic.archived);
}

function getFeishuAnchors(topic) {
  const omId = topic?.feishuRootOmId || topic?.feishu_root_om_id || "";
  const omtId = topic?.feishuOmtId || topic?.feishu_omt_id || "";
  return {
    omId: String(omId).trim(),
    omtId: String(omtId).trim(),
  };
}

function safeHref(rawUrl) {
  const url = String(rawUrl || "").trim();
  if (/^https?:\/\//i.test(url)) return url;
  return null;
}

function shortHash(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function truncateSnippet(text, maxChars = MAX_SNIPPET_CHARS) {
  const cleaned = String(text ?? "").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * Captures user-selected text from a Topic's timeline or EvidenceEnvelope as a <mention> chip.
 * Enforces 16-char label truncation and optionally pushes it into SelectionChipBus (capped at 8).
 */
export function captureTopicSelectionChip(topic, selectedText, options = {}) {
  const snippet = truncateSnippet(selectedText, options.maxChars ?? MAX_SNIPPET_CHARS);
  if (!snippet) return null;

  const topicId = String(topic?.id || topic?.topicId || "unknown-topic").trim();
  const rawTitle = String(topic?.title || topicId).trim();
  const label = truncateSnippet(rawTitle, options.labelMaxChars ?? CHIP_LABEL_MAX_CHARS);
  const { omId, omtId } = getFeishuAnchors(topic);
  const envelopeDigest = options.envelope?.envelopeDigest
    ? String(options.envelope.envelopeDigest)
    : undefined;
  const chipId = options.id || `topic:${topicId}:${shortHash(snippet)}`;

  const attrs = [`kind="topic-evidence"`, `topic_id="${escapeHtml(topicId)}"`];
  if (omId) attrs.push(`om="${escapeHtml(omId)}"`);
  if (omtId) attrs.push(`omt="${escapeHtml(omtId)}"`);
  if (envelopeDigest) attrs.push(`digest="${escapeHtml(envelopeDigest.slice(0, 12))}"`);

  const chip = Object.freeze({
    id: chipId,
    kind: String(options.kind || "topic-evidence"),
    label,
    text: snippet,
    mention: `<mention ${attrs.join(" ")}>${escapeHtml(snippet)}</mention>`,
    sourcePane: "topics",
    topicId,
    feishuRootOmId: omId || undefined,
    feishuOmtId: omtId || undefined,
    envelopeDigest,
    createdAt: options.createdAt || new Date().toISOString(),
  });

  if (options.bus && typeof options.bus.addChip === "function") {
    if (options.bus.size >= MAX_SELECTION_CHIPS) return null;
    return options.bus.addChip(chip);
  }
  return chip;
}

function renderFeishuBadgesVNode(topic) {
  const { omId, omtId } = getFeishuAnchors(topic);
  const badges = [];
  if (omId) {
    badges.push(
      h(
        "span",
        { key: "om", class: "v2-anchor-badge v2-anchor-badge--om", "data-feishu-anchor": "om", title: "Feishu root message" },
        omId,
      ),
    );
  }
  if (omtId) {
    badges.push(
      h(
        "span",
        { key: "omt", class: "v2-anchor-badge v2-anchor-badge--omt", "data-feishu-anchor": "omt", title: "Feishu thread" },
        omtId,
      ),
    );
  }
  if (badges.length === 0) {
    badges.push(h("span", { key: "none", class: "v2-anchor-badge v2-anchor-badge--none" }, "未绑定飞书锚点"));
  }
  return badges;
}

function renderWriteLockBadgeVNode(topic) {
  const locked = isAgentWriteLocked(topic);
  if (locked) {
    return h(
      "span",
      {
        key: "lock",
        class: "v2-lock-badge v2-lock-badge--locked",
        "data-write-lock": "locked",
        "data-allow-agent-writes": "false",
      },
      "INV-05 归档写锁 · 只读",
    );
  }
  return h(
    "span",
    {
      key: "lock",
      class: "v2-lock-badge v2-lock-badge--open",
      "data-write-lock": "open",
      "data-allow-agent-writes": "true",
    },
    "可写",
  );
}

function renderLeftPaneVNode(topics, activeTopicId) {
  if (topics.length === 0) {
    return h(
      "aside",
      { class: "v2-topics-pane v2-topics-pane--left", "data-pane": "topics-list" },
      h("p", { class: "v2-empty" }, "暂无专题"),
    );
  }
  const rows = topics.map((topic) => {
    const isActive = topic.id === activeTopicId;
    const locked = isAgentWriteLocked(topic);
    return h(
      "li",
      {
        key: topic.id,
        class: `v2-topic-row${isActive ? " is-active" : ""}${locked ? " is-locked" : ""}`,
        "data-topic-id": topic.id,
        "aria-current": isActive ? "true" : "false",
      },
      h("div", { class: "v2-topic-row__title" }, topic.title || topic.id),
      h("div", { class: "v2-topic-row__badges" }, ...renderFeishuBadgesVNode(topic), renderWriteLockBadgeVNode(topic)),
      topic.summary ? h("p", { class: "v2-topic-row__summary" }, topic.summary) : null,
    );
  });

  return h(
    "aside",
    { class: "v2-topics-pane v2-topics-pane--left", "data-pane": "topics-list" },
    h("header", { class: "v2-pane-head" }, h("h2", null, "专题列表"), h("span", { class: "v2-count-pill" }, String(topics.length))),
    h("ul", { class: "v2-topic-list" }, rows),
  );
}

function renderCenterPaneVNode(activeTopic, timeline = []) {
  if (!activeTopic) {
    return h(
      "main",
      { class: "v2-topics-pane v2-topics-pane--center", "data-pane": "topics-timeline" },
      h("p", { class: "v2-empty" }, "请选择左侧专题查看进展与回流时间线"),
    );
  }
  const locked = isAgentWriteLocked(activeTopic);
  return h(
    "main",
    {
      class: "v2-topics-pane v2-topics-pane--center",
      "data-pane": "topics-timeline",
      "data-active-topic-id": activeTopic.id,
    },
    h(
      "header",
      { class: "v2-pane-head" },
      h("h2", null, activeTopic.title || activeTopic.id),
      h("div", { class: "v2-topic-head-badges" }, ...renderFeishuBadgesVNode(activeTopic), renderWriteLockBadgeVNode(activeTopic)),
      h("button", { type: "button", class: "v2-btn--ghost", "data-action": "open-topic-memory", "data-topic-id": activeTopic.id }, "记忆文档 →"),
    ),
    h("div", { class: "v2-follow-up", key: activeTopic.id },
      h("input", { "data-field": "topic-continue-prompt", placeholder: "补充推进要求…", "aria-label": "补充推进要求", disabled: locked }),
      h(
        "button",
        {
          type: "button",
          class: "v2-btn-continue v2-btn--primary",
          "data-action": "continue-topic",
          "data-topic-id": activeTopic.id,
          disabled: locked,
        },
        "继续推进",
      ),
    ),
    locked
      ? h(
          "div",
          { class: "v2-lock-banner", "data-write-lock-banner": "true" },
          "该专题已触发 INV-05 归档写锁（allow_agent_writes = false），已禁止 Agent 继续写入。",
        )
      : null,
    timeline.length > 0
      ? h(
          "ol",
          { class: "v2-timeline" },
          timeline.map((entry, idx) => {
            const kind = String(entry?.kind || "progress");
            const kindLabel = TIMELINE_KIND_LABELS[kind] || kind;
            return h(
              "li",
              { key: `${kind}-${entry?.at || idx}`, class: "v2-timeline-entry", "data-entry-kind": kind },
              h(
                "div",
                { class: "v2-timeline-entry__meta" },
                h("span", { class: "v2-badge" }, kindLabel),
                entry?.actor ? h("span", { class: "v2-timeline-entry__actor" }, entry.actor) : null,
                entry?.at ? h("time", { class: "v2-timeline-entry__time", title: entry.at }, formatTimestamp(entry.at)) : null,
                entry?.feishuRef ? h("span", { class: "v2-anchor-badge" }, entry.feishuRef) : null,
              ),
              h("p", { class: "v2-timeline-entry__body" }, entry?.body || entry?.text || ""),
            );
          }),
        )
      : h("p", { class: "v2-empty" }, "暂无进展或回流记录"),
  );
}

function renderEvidenceLinksVNode(links = []) {
  if (!Array.isArray(links) || links.length === 0) return null;
  return h(
    "div",
    { class: "v2-evidence-section" },
    h("h4", null, "来源链接"),
    h(
      "ul",
      { class: "v2-evidence-links" },
      links.map((raw, idx) => {
        const href = safeHref(raw);
        if (href) {
          return h("li", { key: idx }, h("a", { href, target: "_blank", rel: "noopener noreferrer" }, href));
        }
        return h("li", { key: idx }, h("span", { class: "v2-unsafe-link" }, String(raw)));
      }),
    ),
  );
}

function renderRightPaneVNode(activeTopic, evidence, selectedText = "", chips = []) {
  const topicId = activeTopic?.id || "";
  const atCap = chips.length >= MAX_SELECTION_CHIPS;
  const captureBar = h(
    "div",
    { class: "v2-mention-capture" },
    h(
      "button",
      {
        type: "button",
        class: "v2-btn-capture",
        "data-action": "capture-selection-chip",
        "data-topic-id": topicId,
        disabled: !activeTopic || atCap,
      },
      atCap ? `芯片已满 (${MAX_SELECTION_CHIPS}/${MAX_SELECTION_CHIPS})` : "一键捕获选区 <mention>",
    ),
    h("span", { class: "v2-chip-count", "data-chip-count": String(chips.length) }, `已捕获 ${chips.length}/${MAX_SELECTION_CHIPS}`),
    selectedText
      ? h("div", { class: "v2-selection-preview", "data-selection-preview": "true" }, `当前选区: ${truncateSnippet(selectedText, 80)}`)
      : null,
  );

  if (!evidence) {
    return h(
      "aside",
      { class: "v2-topics-pane v2-topics-pane--right", "data-pane": "topics-evidence", "data-readonly": "true" },
      h("header", { class: "v2-pane-head" }, h("h2", null, "EvidenceEnvelope 证据摘要"), h("span", { class: "v2-badge" }, "只读")),
      h("p", { class: "v2-empty" }, "当前专题暂无绑定证据信封"),
      captureBar,
    );
  }

  const quotes = Array.isArray(evidence.quotes) ? evidence.quotes : [];
  const messageIds = Array.isArray(evidence.messageIds) ? evidence.messageIds : [];
  const digest = evidence.envelopeDigest ? String(evidence.envelopeDigest).slice(0, 16) : "";

  return h(
    "aside",
    { class: "v2-topics-pane v2-topics-pane--right", "data-pane": "topics-evidence", "data-readonly": "true" },
    h(
      "header",
      { class: "v2-pane-head" },
      h("h2", null, "EvidenceEnvelope 证据摘要"),
      h("span", { class: "v2-badge", "data-readonly-badge": "true" }, "只读"),
      evidence.truncated ? h("span", { class: "v2-badge v2-badge--warning" }, "已截断") : null,
    ),
    h(
      "article",
      { class: "v2-evidence-card", "data-signal-id": evidence.signalId || "" },
      h("h3", null, evidence.title || "未命名证据"),
      h("p", { class: "v2-evidence-summary" }, evidence.summary || ""),
      h(
        "dl",
        { class: "v2-evidence-meta" },
        evidence.signalId ? [h("dt", { key: "dt-s" }, "Signal"), h("dd", { key: "dd-s" }, evidence.signalId)] : null,
        evidence.chatId ? [h("dt", { key: "dt-c" }, "Chat"), h("dd", { key: "dd-c" }, evidence.chatId)] : null,
        evidence.capturedAt ? [h("dt", { key: "dt-t" }, "Captured"), h("dd", { key: "dd-t", title: evidence.capturedAt }, formatTimestamp(evidence.capturedAt))] : null,
        digest ? [h("dt", { key: "dt-d" }, "SHA-256"), h("dd", { key: "dd-d", class: "v2-mono" }, digest)] : null,
        messageIds.length > 0 ? [h("dt", { key: "dt-m" }, "Messages"), h("dd", { key: "dd-m" }, messageIds.join(", "))] : null,
      ),
      quotes.length > 0
        ? h(
            "div",
            { class: "v2-evidence-section" },
            h("h4", null, "关键引文"),
            h("ul", { class: "v2-evidence-quotes" }, quotes.map((q, i) => h("li", { key: i }, h("blockquote", null, q)))),
          )
        : null,
      renderEvidenceLinksVNode(evidence.sourceLinks),
    ),
    captureBar,
  );
}

function renderFloatingSelectionPopoverVNode(popover, activeTopic, chipsCount) {
  if (!popover || !popover.visible || !popover.text) return null;
  const atCap = chipsCount >= MAX_SELECTION_CHIPS;
  const x = Number.isFinite(popover.x) ? Math.max(80, Math.round(popover.x)) : 240;
  const y = Number.isFinite(popover.y) ? Math.max(60, Math.round(popover.y)) : 120;
  return h(
    "div",
    {
      class: "v2-selection-popover",
      "data-component": "selection-popover",
      role: "toolbar",
      "aria-label": "选区捕获芯片",
      style: { left: `${x}px`, top: `${y}px` },
    },
    h("span", { class: "v2-selection-popover__preview" }, truncateSnippet(popover.text, CHIP_LABEL_MAX_CHARS)),
    h(
      "button",
      {
        type: "button",
        class: "v2-selection-popover__btn",
        "data-action": "capture-selection-chip",
        "data-topic-id": popover.topicId || activeTopic?.id || "",
        disabled: atCap,
      },
      atCap ? `已达上限 (${MAX_SELECTION_CHIPS})` : "+ 捕获芯片",
    ),
  );
}

/** Builds the 3-pane Topics workbench VNode tree. */
export function TopicsViewVNode(state = {}) {
  const topics = Array.isArray(state.topics) ? state.topics : [];
  const activeTopic =
    state.activeTopic ||
    topics.find((t) => t.id === state.activeTopicId) ||
    topics[0] ||
    null;
  const activeTopicId = activeTopic?.id || null;
  const timeline = Array.isArray(state.timeline) ? state.timeline : [];
  const evidence = state.evidence || null;
  const selectedText = state.selectedText || "";
  const chips = Array.isArray(state.chips) ? state.chips : [];

  return h(
    "div",
    { class: "v2-topics-view", "data-view": "topics-3pane" },
    renderLeftPaneVNode(topics, activeTopicId),
    renderCenterPaneVNode(activeTopic, timeline),
    renderRightPaneVNode(activeTopic, evidence, selectedText, chips),
    renderFloatingSelectionPopoverVNode(state.selectionPopover, activeTopic, chips.length),
  );
}

/** Renders the 3-pane Topics workbench view into a strictly escaped HTML string. */
export function renderTopicsView(state = {}) {
  return renderToString(TopicsViewVNode(state));
}

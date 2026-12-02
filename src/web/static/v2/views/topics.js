/**
 * Topics 专题三栏现场 — Pure data -> HTML renderer & selection <mention> chip capturer.
 * Left pane:   Topic list, Feishu anchor badges (om_ / omt_), INV-05 allow_agent_writes lock.
 * Center pane: Progress & outcome-return timeline.
 * Right pane:  Read-only EvidenceEnvelope summary + one-click <mention> capture button.
 */

import { escapeHtml } from "../api-client.js";

const MAX_SNIPPET_CHARS = 240;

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
 * Optionally pushes it straight into a SelectionChipBus for cross-pane synchronization.
 */
export function captureTopicSelectionChip(topic, selectedText, options = {}) {
  const snippet = truncateSnippet(selectedText, options.maxChars ?? MAX_SNIPPET_CHARS);
  if (!snippet) return null;

  const topicId = String(topic?.id || topic?.topicId || "unknown-topic").trim();
  const title = String(topic?.title || topicId).trim();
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
    label: title,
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
    return options.bus.addChip(chip);
  }
  return chip;
}

function renderFeishuBadges(topic) {
  const { omId, omtId } = getFeishuAnchors(topic);
  const badges = [];
  if (omId) {
    badges.push(
      `<span class="v2-anchor-badge v2-anchor-badge--om" data-feishu-anchor="om" title="Feishu root message">${escapeHtml(omId)}</span>`,
    );
  }
  if (omtId) {
    badges.push(
      `<span class="v2-anchor-badge v2-anchor-badge--omt" data-feishu-anchor="omt" title="Feishu thread">${escapeHtml(omtId)}</span>`,
    );
  }
  if (badges.length === 0) {
    badges.push(`<span class="v2-anchor-badge v2-anchor-badge--none">未绑定飞书锚点</span>`);
  }
  return badges.join("");
}

function renderWriteLockBadge(topic) {
  const locked = isAgentWriteLocked(topic);
  if (locked) {
    return `<span class="v2-lock-badge v2-lock-badge--locked" data-write-lock="locked" data-allow-agent-writes="false">INV-05 归档写锁 · 只读</span>`;
  }
  return `<span class="v2-lock-badge v2-lock-badge--open" data-write-lock="open" data-allow-agent-writes="true">可写</span>`;
}

function renderLeftPane(topics, activeTopicId) {
  if (topics.length === 0) {
    return `<aside class="v2-topics-pane v2-topics-pane--left" data-pane="topics-list"><p class="v2-empty">暂无专题</p></aside>`;
  }
  const rows = topics
    .map((topic) => {
      const isActive = topic.id === activeTopicId;
      const locked = isAgentWriteLocked(topic);
      return [
        `<li class="v2-topic-row${isActive ? " is-active" : ""}${locked ? " is-locked" : ""}" data-topic-id="${escapeHtml(topic.id)}" aria-current="${isActive ? "true" : "false"}">`,
        `<div class="v2-topic-row__title">${escapeHtml(topic.title || topic.id)}</div>`,
        `<div class="v2-topic-row__badges">${renderFeishuBadges(topic)}${renderWriteLockBadge(topic)}</div>`,
        topic.summary ? `<p class="v2-topic-row__summary">${escapeHtml(topic.summary)}</p>` : "",
        `</li>`,
      ].join("");
    })
    .join("");
  return [
    `<aside class="v2-topics-pane v2-topics-pane--left" data-pane="topics-list">`,
    `<header class="v2-pane-head"><h2>专题列表</h2><span class="v2-count-pill">${topics.length}</span></header>`,
    `<ul class="v2-topic-list">${rows}</ul>`,
    `</aside>`,
  ].join("");
}

function renderCenterPane(activeTopic, timeline = []) {
  if (!activeTopic) {
    return `<main class="v2-topics-pane v2-topics-pane--center" data-pane="topics-timeline"><p class="v2-empty">请选择左侧专题查看进展与回流时间线</p></main>`;
  }
  const locked = isAgentWriteLocked(activeTopic);
  const lockBanner = locked
    ? `<div class="v2-lock-banner" data-write-lock-banner="true">该专题已触发 INV-05 归档写锁（allow_agent_writes = false），已禁止 Agent 继续写入。</div>`
    : "";
  const entriesHtml =
    timeline.length > 0
      ? `<ol class="v2-timeline">${timeline
          .map((entry) => {
            const kind = String(entry?.kind || "progress");
            const kindLabel = TIMELINE_KIND_LABELS[kind] || kind;
            return [
              `<li class="v2-timeline-entry" data-entry-kind="${escapeHtml(kind)}">`,
              `<div class="v2-timeline-entry__meta">`,
              `<span class="v2-badge">${escapeHtml(kindLabel)}</span>`,
              entry?.actor ? `<span class="v2-timeline-entry__actor">${escapeHtml(entry.actor)}</span>` : "",
              entry?.at ? `<time class="v2-timeline-entry__time">${escapeHtml(entry.at)}</time>` : "",
              entry?.feishuRef ? `<span class="v2-anchor-badge">${escapeHtml(entry.feishuRef)}</span>` : "",
              `</div>`,
              `<p class="v2-timeline-entry__body">${escapeHtml(entry?.body || entry?.text || "")}</p>`,
              `</li>`,
            ].join("");
          })
          .join("")}</ol>`
      : `<p class="v2-empty">暂无进展或回流记录</p>`;

  return [
    `<main class="v2-topics-pane v2-topics-pane--center" data-pane="topics-timeline" data-active-topic-id="${escapeHtml(activeTopic.id)}">`,
    `<header class="v2-pane-head">`,
    `<h2>${escapeHtml(activeTopic.title || activeTopic.id)}</h2>`,
    `<div class="v2-topic-head-badges">${renderFeishuBadges(activeTopic)}${renderWriteLockBadge(activeTopic)}</div>`,
    `<button type="button" class="v2-btn-continue" data-action="continue-topic" data-topic-id="${escapeHtml(activeTopic.id)}"${locked ? " disabled" : ""}>继续推进</button>`,
    `</header>`,
    lockBanner,
    entriesHtml,
    `</main>`,
  ].join("");
}

function renderEvidenceLinks(links = []) {
  if (!Array.isArray(links) || links.length === 0) return "";
  const items = links
    .map((raw) => {
      const href = safeHref(raw);
      if (href) {
        return `<li><a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(href)}</a></li>`;
      }
      return `<li><span class="v2-unsafe-link">${escapeHtml(raw)}</span></li>`;
    })
    .join("");
  return `<div class="v2-evidence-section"><h4>来源链接</h4><ul class="v2-evidence-links">${items}</ul></div>`;
}

function renderRightPane(activeTopic, evidence, selectedText = "", chips = []) {
  const topicId = activeTopic?.id || "";
  const captureDisabled = !activeTopic ? " disabled" : "";
  const captureBar = [
    `<div class="v2-mention-capture">`,
    `<button type="button" class="v2-btn-capture" data-action="capture-selection-chip" data-topic-id="${escapeHtml(topicId)}"${captureDisabled}>一键捕获选区 &lt;mention&gt;</button>`,
    `<span class="v2-chip-count" data-chip-count="${chips.length}">已捕获 ${chips.length}</span>`,
    selectedText
      ? `<div class="v2-selection-preview" data-selection-preview="true">当前选区: ${escapeHtml(truncateSnippet(selectedText, 80))}</div>`
      : "",
    `</div>`,
  ].join("");

  if (!evidence) {
    return [
      `<aside class="v2-topics-pane v2-topics-pane--right" data-pane="topics-evidence" data-readonly="true">`,
      `<header class="v2-pane-head"><h2>EvidenceEnvelope 证据摘要</h2><span class="v2-badge">只读</span></header>`,
      `<p class="v2-empty">当前专题暂无绑定证据信封</p>`,
      captureBar,
      `</aside>`,
    ].join("");
  }

  const quotes = Array.isArray(evidence.quotes) ? evidence.quotes : [];
  const messageIds = Array.isArray(evidence.messageIds) ? evidence.messageIds : [];
  const digest = evidence.envelopeDigest ? String(evidence.envelopeDigest).slice(0, 16) : "";

  return [
    `<aside class="v2-topics-pane v2-topics-pane--right" data-pane="topics-evidence" data-readonly="true">`,
    `<header class="v2-pane-head">`,
    `<h2>EvidenceEnvelope 证据摘要</h2>`,
    `<span class="v2-badge" data-readonly-badge="true">只读</span>`,
    evidence.truncated ? `<span class="v2-badge v2-badge--warning">已截断</span>` : "",
    `</header>`,
    `<article class="v2-evidence-card" data-signal-id="${escapeHtml(evidence.signalId || "")}">`,
    `<h3>${escapeHtml(evidence.title || "未命名证据")}</h3>`,
    `<p class="v2-evidence-summary">${escapeHtml(evidence.summary || "")}</p>`,
    `<dl class="v2-evidence-meta">`,
    evidence.signalId ? `<dt>Signal</dt><dd>${escapeHtml(evidence.signalId)}</dd>` : "",
    evidence.chatId ? `<dt>Chat</dt><dd>${escapeHtml(evidence.chatId)}</dd>` : "",
    evidence.capturedAt ? `<dt>Captured</dt><dd>${escapeHtml(evidence.capturedAt)}</dd>` : "",
    digest ? `<dt>SHA-256</dt><dd class="v2-mono">${escapeHtml(digest)}</dd>` : "",
    messageIds.length > 0 ? `<dt>Messages</dt><dd>${escapeHtml(messageIds.join(", "))}</dd>` : "",
    `</dl>`,
    quotes.length > 0
      ? `<div class="v2-evidence-section"><h4>关键引文</h4><ul class="v2-evidence-quotes">${quotes
          .map((q) => `<li><blockquote>${escapeHtml(q)}</blockquote></li>`)
          .join("")}</ul></div>`
      : "",
    renderEvidenceLinks(evidence.sourceLinks),
    `</article>`,
    captureBar,
    `</aside>`,
  ].join("");
}

/** Renders the 3-pane Topics workbench view into a strictly escaped HTML string. */
export function renderTopicsView(state = {}) {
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

  return [
    `<div class="v2-topics-view" data-view="topics-3pane">`,
    renderLeftPane(topics, activeTopicId),
    renderCenterPane(activeTopic, timeline),
    renderRightPane(activeTopic, evidence, selectedText, chips),
    `</div>`,
  ].join("");
}

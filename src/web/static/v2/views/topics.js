/**
 * 统一工作现场三栏视图（融合 Topics + Works + Tasks + Conversations + Local Sessions）
 * Preserves all existing Topics DOM contracts (`data-pane`, `data-topic-id`, `data-write-lock`,
 * `data-allow-agent-writes`, `data-feishu-anchor`, floating selection `<mention>` chip capture).
 */

import { formatTimestamp } from "../format.js";
import { escapeHtml, h, renderToString } from "../vendor/preact-lite.js";
import {
  renderConversationsSubViewVNode,
  renderSessionsSubViewVNode,
  renderTasksSubViewVNode,
  renderWorkSummaryCardVNode,
} from "./workstream-panels.js";

const MAX_SNIPPET_CHARS = 240;
export const MAX_SELECTION_CHIPS = 8;
export const CHIP_LABEL_MAX_CHARS = 16;

const TIMELINE_KIND_LABELS = Object.freeze({
  progress: "进展",
  return: "回流",
  decision: "决策",
  note: "记录",
});

const WORK_KIND_LABELS = Object.freeze({
  topic: "专题",
  work: "Work",
  conversation: "活会话",
});

const SUBVIEW_TABS = Object.freeze([
  { id: "timeline", label: "进展时间线" },
  { id: "tasks", label: "任务 Tasks" },
  { id: "conversations", label: "会话 Turns" },
  { id: "sessions", label: "本地现场" },
]);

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
  const chatId = topic?.feishuChatId || topic?.feishu_chat_id || "";
  const appLink = safeHref(topic?.feishuAppLink);
  const linkKind = topic?.feishuLinkKind === "chat" ? "chat" : topic?.feishuLinkKind === "message" ? "message" : null;
  return {
    omId: String(omId).trim(),
    omtId: String(omtId).trim(),
    chatId: String(chatId).trim(),
    appLink,
    linkKind,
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
 * Captures user-selected text from a Topic/Work timeline or EvidenceEnvelope as a <mention> chip.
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

function formatAnchorLabel(id, kind = "om") {
  const raw = String(id || "").trim();
  if (!raw) return "";
  if (raw.length <= 14) return raw;
  const prefix = kind === "omt" ? "线程" : "飞书";
  return `${prefix} · …${raw.slice(-6)}`;
}

function renderFeishuBadgesVNode(topic, { copiedId = null, compact = false } = {}) {
  const { omId, omtId, chatId, appLink, linkKind } = getFeishuAnchors(topic);
  const badges = [];
  if (appLink) {
    const label = linkKind === "chat" ? (compact ? "飞书群 ↗" : "进入飞书群 ↗") : compact ? "飞书消息 ↗" : "打开飞书消息 ↗";
    const title = linkKind === "chat"
      ? `在飞书中打开对应群聊${chatId ? `（${chatId}）` : ""}`
      : `在飞书中直达具体消息${omId ? `（${omId}）` : ""}`;
    badges.push(
      h(
        "a",
        {
          key: "feishu-applink",
          href: appLink,
          target: "_blank",
          rel: "noopener noreferrer",
          class: "v2-feishu-link",
          "data-feishu-applink": linkKind || "message",
          "data-external-link": "true",
          title,
        },
        label,
      ),
    );
  }
  if (omId && (!compact || !appLink)) {
    const isCopied = copiedId === omId;
    badges.push(
      h(
        "button",
        {
          key: "om",
          type: "button",
          class: `v2-anchor-btn v2-anchor-btn--om${isCopied ? " v2-anchor-btn--copied" : ""}`,
          "data-feishu-anchor": "om",
          "data-action": "copy-anchor",
          "data-full-id": omId,
          title: `点击复制完整飞书消息 ID：${omId}`,
        },
        isCopied ? "已复制" : formatAnchorLabel(omId, "om"),
      ),
    );
  }
  if (omtId && !compact) {
    const isCopied = copiedId === omtId;
    badges.push(
      h(
        "button",
        {
          key: "omt",
          type: "button",
          class: `v2-anchor-btn${isCopied ? " v2-anchor-btn--copied" : ""}`,
          "data-feishu-anchor": "omt",
          "data-action": "copy-anchor",
          "data-full-id": omtId,
          title: `点击复制完整飞书线程 ID：${omtId}`,
        },
        isCopied ? "已复制" : formatAnchorLabel(omtId, "omt"),
      ),
    );
  }
  return badges;
}

function renderWriteLockBadgeVNode(topic, { quietWhenOpen = false } = {}) {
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
      "已归档 · 只读",
    );
  }
  if (quietWhenOpen) {
    return h(
      "span",
      {
        key: "lock",
        class: "v2-lock-dot-label",
        "data-write-lock": "open",
        "data-allow-agent-writes": "true",
      },
      "活跃",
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

function renderRuntimePillVNode(session) {
  if (!session) return null;
  const parts = [session.harnessId || "runtime", session.modelId, session.state].filter(Boolean);
  const cls =
    session.state === "blocked"
      ? "v2-badge v2-badge--warning"
      : session.state === "alive"
        ? "v2-badge v2-badge--ok"
        : "v2-badge v2-badge--muted";
  return h("span", { class: cls, "data-runtime-pill": "true" }, parts.join(" · "));
}

function renderLeftPaneVNode(items, activeId, options = {}) {
  const workFilter = options.workFilter || "all";
  const createFormOpen = Boolean(options.createFormOpen);

  const filterBar = h(
    "div",
    { class: "v2-work-filters", role: "group", "aria-label": "事项筛选" },
    Object.entries({ all: "全部", topic: "专题", work: "Work", live: "活会话" }).map(([id, label]) =>
      h(
        "button",
        {
          key: id,
          type: "button",
          class: `v2-filter-pill${workFilter === id ? " is-active" : ""}`,
          "data-action": "filter-work-kind",
          "data-work-filter": id,
          "aria-pressed": String(workFilter === id),
        },
        label,
      ),
    ),
  );

  const createForm = createFormOpen
    ? h(
        "form",
        { class: "v2-work-create-form", "data-form": "create-work" },
        h("input", {
          name: "title",
          type: "text",
          placeholder: "事项标题（如：排查鉴权 401）",
          "aria-label": "事项标题",
          required: true,
        }),
        h("textarea", {
          name: "prompt",
          rows: "2",
          placeholder: "可选：首轮推进指令（留空则仅建事项与笔记）",
          "aria-label": "首轮推进指令",
        }),
        h(
          "div",
          { class: "v2-work-create-form__actions" },
          h("button", { type: "submit", class: "v2-btn--primary" }, "创建事项"),
          h("button", { type: "button", class: "v2-btn--ghost", "data-action": "toggle-create-work" }, "取消"),
        ),
      )
    : null;

  const header = h(
    "header",
    { class: "v2-pane-head" },
    h("h2", null, "工作现场"),
    h("span", { class: "v2-count-pill" }, String(items.length)),
    h(
      "button",
      {
        type: "button",
        class: "v2-btn--ghost v2-btn--compact",
        "data-action": "toggle-create-work",
        "aria-expanded": String(createFormOpen),
      },
      createFormOpen ? "收起" : "+ 新建",
    ),
  );

  if (items.length === 0) {
    return h(
      "aside",
      { class: "v2-topics-pane v2-topics-pane--left", "data-pane": "topics-list" },
      header,
      filterBar,
      createForm,
      h("p", { class: "v2-empty" }, "暂无专题或工作项"),
    );
  }

  const rows = items.map((item) => {
    const isActive = item.id === activeId;
    const locked = isAgentWriteLocked(item);
    const kind = item.kind || "topic";
    const isLive = item.activeSession?.state === "alive" || item.runningTaskCount > 0;
    const isBlocked = item.activeSession?.state === "blocked";
    const attnCount = typeof item.openAttentionCount === "number" ? item.openAttentionCount : 0;
    const dotCls = locked
      ? "v2-status-dot v2-status-dot--locked"
      : isBlocked
        ? "v2-status-dot v2-status-dot--blocked"
        : isLive
          ? "v2-status-dot v2-status-dot--alive v2-status-dot--live"
          : attnCount > 0
            ? "v2-status-dot v2-status-dot--attention"
            : "v2-status-dot";
    const metaCounts = [];
    if (typeof item.taskCount === "number" && item.taskCount > 0) metaCounts.push(`${item.taskCount} 任务`);
    if (typeof item.turnCount === "number" && item.turnCount > 0) metaCounts.push(`${item.turnCount} 轮`);
    const feishuBadges = renderFeishuBadgesVNode(item, { copiedId: options.copiedId, compact: true });
    return h(
      "li",
      {
        key: item.id,
        class: `v2-topic-row${isActive ? " is-active" : ""}${locked ? " is-locked" : ""}`,
        "data-topic-id": item.id,
        "data-work-kind": kind,
        "aria-current": isActive ? "true" : "false",
      },
      h(
        "div",
        { class: "v2-topic-row__title-bar" },
        h(
          "div",
          { class: "v2-topic-row__title-wrap" },
          h("span", { class: dotCls, "aria-hidden": "true" }),
          h("span", { class: "v2-topic-row__title", title: item.title || item.id }, item.title || item.id),
        ),
        h("span", { class: "v2-kind-tag" }, WORK_KIND_LABELS[kind] || kind),
      ),
      item.summary ? h("p", { class: "v2-topic-row__summary" }, truncateSnippet(item.summary, 110)) : null,
      h(
        "div",
        { class: "v2-topic-row__foot" },
        locked ? renderWriteLockBadgeVNode(item) : renderWriteLockBadgeVNode(item, { quietWhenOpen: true }),
        attnCount > 0 ? h("span", { class: "v2-topic-row__attn" }, `${attnCount} 待决`) : null,
        metaCounts.length > 0 ? h("span", null, metaCounts.join(" · ")) : null,
        ...feishuBadges,
        isBlocked ? renderRuntimePillVNode(item.activeSession) : null,
      ),
    );
  });

  return h(
    "aside",
    { class: "v2-topics-pane v2-topics-pane--left", "data-pane": "topics-list" },
    header,
    filterBar,
    createForm,
    h("ul", { class: "v2-topic-list" }, rows),
  );
}

function renderCenterPaneVNode(activeTopic, timeline = [], workDetail = null, activeSubView = "timeline", handoffUi = {}) {
  if (!activeTopic) {
    return h(
      "main",
      { class: "v2-topics-pane v2-topics-pane--center", "data-pane": "topics-timeline" },
      h("p", { class: "v2-empty" }, "请选择左侧事项或专题查看进展、任务、会话与本地现场"),
    );
  }
  const locked = isAgentWriteLocked(activeTopic);
  const tasks = Array.isArray(workDetail?.tasks) ? workDetail.tasks : [];
  const conversations = Array.isArray(workDetail?.conversations) ? workDetail.conversations : [];
  const sessions = Array.isArray(workDetail?.sessions) ? workDetail.sessions : [];
  const handoffs = Array.isArray(workDetail?.handoffs) ? workDetail.handoffs : [];
  const turnCount = conversations.reduce((sum, c) => sum + (Array.isArray(c.turns) ? c.turns.length : 0), 0);

  const subViewCounts = {
    timeline: timeline.length,
    tasks: tasks.length,
    conversations: turnCount,
    sessions: sessions.length + handoffs.filter((x) => x.state === "ready_to_launch" || x.state === "launching" || x.state === "launch_unknown").length,
  };

  let bodyNode;
  if (activeSubView === "tasks") {
    bodyNode = renderTasksSubViewVNode(tasks);
  } else if (activeSubView === "conversations") {
    bodyNode = renderConversationsSubViewVNode(conversations, sessions, activeTopic, handoffUi);
  } else if (activeSubView === "sessions") {
    bodyNode = renderSessionsSubViewVNode(sessions, activeTopic, handoffs, handoffUi);
  } else {
    bodyNode =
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
                  entry?.feishuRef
                    ? h(
                        "button",
                        {
                          type: "button",
                          class: "v2-anchor-btn",
                          "data-action": "copy-anchor",
                          "data-full-id": entry.feishuRef,
                          title: `点击复制：${entry.feishuRef}`,
                        },
                        formatAnchorLabel(entry.feishuRef, entry.feishuRef.startsWith("omt_") ? "omt" : "om"),
                      )
                    : null,
                ),
                h("p", { class: "v2-timeline-entry__body" }, entry?.body || entry?.text || ""),
              );
            }),
          )
        : h("p", { class: "v2-empty" }, "暂无进展或回流记录");
  }

  const showFollowUpBar = activeSubView === "timeline" || activeSubView === "tasks";

  return h(
    "main",
    {
      class: "v2-topics-pane v2-topics-pane--center",
      "data-pane": "topics-timeline",
      "data-active-topic-id": activeTopic.id,
      "data-active-subview": activeSubView,
    },
    handoffUi?.topicsLoading ? h("div", { class: "v2-pane-loading-bar", "aria-label": "加载中" }) : null,
    h(
      "header",
      { class: "v2-center-head" },
      h(
        "div",
        { class: "v2-center-head__top" },
        h("h2", { class: "v2-center-head__title" }, activeTopic.title || activeTopic.id),
        h(
          "div",
          { class: "v2-topic-head-actions" },
          activeTopic.kind === "topic" || activeTopic.topicId || !activeTopic.kind
            ? h("button", { type: "button", class: "v2-btn--ghost v2-btn--compact", "data-action": "open-topic-memory", "data-topic-id": activeTopic.topicId || activeTopic.id }, "记忆文档 →")
            : null,
          !locked
            ? h("button", { type: "button", class: "v2-btn--ghost v2-btn--compact", "data-action": "archive-work", "data-work-id": activeTopic.id }, "归档为只读")
            : null,
        ),
      ),
      h(
        "div",
        { class: "v2-center-head__meta" },
        renderWriteLockBadgeVNode(activeTopic),
        ...renderFeishuBadgesVNode(activeTopic, { copiedId: handoffUi?.copiedId }),
        renderRuntimePillVNode(activeTopic.activeSession),
      ),
    ),
    h(
      "nav",
      { class: "v2-subview-tabs", "aria-label": "工作现场视角" },
      SUBVIEW_TABS.map((tab) =>
        h(
          "button",
          {
            key: tab.id,
            type: "button",
            class: `v2-subview-tab${activeSubView === tab.id ? " is-active" : ""}`,
            "data-action": "select-work-subview",
            "data-subview": tab.id,
            "aria-pressed": String(activeSubView === tab.id),
          },
          tab.label,
          subViewCounts[tab.id] > 0
            ? h("span", { class: "v2-subview-tab__count" }, String(subViewCounts[tab.id]))
            : null,
        ),
      ),
    ),
    showFollowUpBar
      ? h(
          "div",
          { class: "v2-follow-up", key: activeTopic.id },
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
        )
      : null,
    locked
      ? h(
          "div",
          { class: "v2-lock-banner", "data-write-lock-banner": "true" },
          "该专题已归档为只读，已禁止 Agent 继续修改。",
        )
      : null,
    bodyNode,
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

function renderRightPaneVNode(activeTopic, evidence, selectedText = "", chips = [], workDetail = null, contractEditorOpen = false) {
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
      atCap ? `引用已满 (${MAX_SELECTION_CHIPS}/${MAX_SELECTION_CHIPS})` : "加入引用片段",
    ),
    h("span", { class: "v2-chip-count", "data-chip-count": String(chips.length) }, `已捕获 ${chips.length}/${MAX_SELECTION_CHIPS}`),
    selectedText
      ? h("div", { class: "v2-selection-preview", "data-selection-preview": "true" }, `当前选区: ${truncateSnippet(selectedText, 80)}`)
      : null,
  );

  const metaCard = renderWorkSummaryCardVNode(activeTopic, workDetail, contractEditorOpen);

  if (!evidence) {
    return h(
      "aside",
      { class: "v2-topics-pane v2-topics-pane--right", "data-pane": "topics-evidence", "data-readonly": "true" },
      metaCard,
      h("p", { class: "v2-evidence-quiet" }, "暂无关联证据包，框选正文即可捕获引用芯片。"),
      captureBar,
    );
  }

  const quotes = Array.isArray(evidence.quotes) ? evidence.quotes : [];
  const messageIds = Array.isArray(evidence.messageIds) ? evidence.messageIds : [];
  const digest = evidence.envelopeDigest ? String(evidence.envelopeDigest).slice(0, 16) : "";

  return h(
    "aside",
    { class: "v2-topics-pane v2-topics-pane--right", "data-pane": "topics-evidence", "data-readonly": "true" },
    metaCard,
    h(
      "header",
      { class: "v2-pane-head" },
      h("h2", null, "来源证据"),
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
      "aria-label": "加入引用片段",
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
      atCap ? `已达上限 (${MAX_SELECTION_CHIPS})` : "+ 加入引用",
    ),
  );
}

/** Builds the unified 3-pane Workstream / Topics workbench VNode tree. */
export function TopicsViewVNode(state = {}) {
  const items = Array.isArray(state.works) && state.works.length > 0
    ? state.works
    : Array.isArray(state.topics)
      ? state.topics
      : [];
  const activeTopic =
    state.activeTopic ||
    items.find((t) => t.id === state.activeTopicId) ||
    items[0] ||
    null;
  const activeTopicId = activeTopic?.id || null;
  const timeline = Array.isArray(state.timeline) ? state.timeline : [];
  const evidence = state.evidence || null;
  const selectedText = state.selectedText || "";
  const chips = Array.isArray(state.chips) ? state.chips : [];
  const workDetail = state.workDetail || null;
  const activeSubView = state.activeSubView || "timeline";

  return h(
    "div",
    { class: "v2-topics-view", "data-view": "topics-3pane" },
    renderLeftPaneVNode(items, activeTopicId, {
      workFilter: state.workFilter || "all",
      createFormOpen: state.createFormOpen,
      copiedId: state.handoffUi?.copiedId || null,
    }),
    renderCenterPaneVNode(activeTopic, timeline, workDetail, activeSubView, state.handoffUi || {}),
    renderRightPaneVNode(activeTopic, evidence, selectedText, chips, workDetail, Boolean(state.contractEditorOpen)),
    renderFloatingSelectionPopoverVNode(state.selectionPopover, activeTopic, chips.length),
  );
}

/** Renders the 3-pane Topics/Workstream workbench view into a strictly escaped HTML string. */
export function renderTopicsView(state = {}) {
  return renderToString(TopicsViewVNode(state));
}

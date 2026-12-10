/**
 * 统一工作现场三栏视图（融合 Topics + Works + Tasks + Conversations + Local Sessions）
 * Preserves all existing Topics DOM contracts (`data-pane`, `data-topic-id`, `data-write-lock`,
 * `data-allow-agent-writes`, `data-feishu-anchor`, floating selection `<mention>` chip capture).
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
    const metaCounts = [];
    if (typeof item.taskCount === "number" && item.taskCount > 0) metaCounts.push(`${item.taskCount} 任务`);
    if (typeof item.turnCount === "number" && item.turnCount > 0) metaCounts.push(`${item.turnCount} 轮会话`);
    if (typeof item.openAttentionCount === "number" && item.openAttentionCount > 0) metaCounts.push(`${item.openAttentionCount} 待决`);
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
        h("span", { class: "v2-topic-row__title" }, item.title || item.id),
        h("span", { class: "v2-badge v2-badge--muted" }, WORK_KIND_LABELS[kind] || kind),
      ),
      h(
        "div",
        { class: "v2-topic-row__badges" },
        ...renderFeishuBadgesVNode(item),
        renderWriteLockBadgeVNode(item),
        renderRuntimePillVNode(item.activeSession),
      ),
      metaCounts.length > 0 ? h("div", { class: "v2-topic-row__meta" }, metaCounts.join(" · ")) : null,
      item.summary ? h("p", { class: "v2-topic-row__summary" }, item.summary) : null,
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

function renderTasksSubViewVNode(tasks = []) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return h("p", { class: "v2-empty" }, "该事项暂无拆解执行任务");
  }
  return h(
    "ul",
    { class: "v2-subview-list", "data-subview-panel": "tasks" },
    tasks.map((task) =>
      h(
        "li",
        { key: task.taskId, class: "v2-subview-card", "data-task-id": task.taskId, "data-task-mode": task.mode },
        h(
          "div",
          { class: "v2-subview-card__head" },
          h("strong", null, task.title || task.taskId),
          h("span", { class: "v2-badge" }, task.status),
          h("span", { class: "v2-badge v2-badge--muted" }, task.mode === "managed_worktree" ? "Worktree 托管" : "Proactive 步骤"),
          h("span", { class: "v2-mono v2-subview-card__meta" }, `尝试 ${task.attempts}`),
        ),
        task.branch || task.cwd
          ? h(
              "div",
              { class: "v2-subview-card__path v2-mono" },
              [task.branch ? `branch:${task.branch}` : null, task.cwd].filter(Boolean).join(" · "),
            )
          : null,
        task.error ? h("p", { class: "v2-alert v2-alert--danger" }, task.error) : null,
        Array.isArray(task.runs) && task.runs.length > 0
          ? h(
              "ol",
              { class: "v2-run-list" },
              task.runs.map((run) =>
                h(
                  "li",
                  { key: run.runId, class: "v2-run-row" },
                  h("span", { class: "v2-mono" }, `Run #${run.attempt}`),
                  h("span", { class: "v2-badge v2-badge--muted" }, run.harnessId || run.runtime),
                  h("span", { class: "v2-badge" }, run.status),
                  run.startedAt ? h("time", { title: run.startedAt }, formatTimestamp(run.startedAt)) : null,
                  run.error ? h("span", { class: "v2-run-row__err" }, run.error) : null,
                ),
              ),
            )
          : null,
      ),
    ),
  );
}

function renderConversationsSubViewVNode(conversations = [], sessions = []) {
  const blockedSession = (sessions || []).find((s) => s.state === "blocked");
  const blockedBanner = blockedSession
    ? h(
        "div",
        { class: "v2-alert v2-alert--warning", "data-live-blocked-banner": "true" },
        `活会话 ${blockedSession.stableId} 正在阻塞等待（${blockedSession.terminalApp || blockedSession.host}）。按 AGENTS 原则 6，请直接前往原终端现场处理，勿静默重启。`,
      )
    : null;

  if (!Array.isArray(conversations) || conversations.length === 0) {
    return h(
      "div",
      { "data-subview-panel": "conversations" },
      blockedBanner,
      h("p", { class: "v2-empty" }, "该事项暂未绑定外部或网页对话线程"),
    );
  }

  return h(
    "div",
    { class: "v2-subview-stack", "data-subview-panel": "conversations" },
    blockedBanner,
    conversations.map((conv) =>
      h(
        "article",
        { key: conv.conversationId, class: "v2-subview-card", "data-conversation-id": conv.conversationId },
        h(
          "header",
          { class: "v2-subview-card__head" },
          h("strong", null, `${conv.channel === "feishu" ? "飞书线程" : "对话线程"} · ${conv.conversationId.slice(0, 12)}`),
          conv.anchor?.rootMessageId ? h("span", { class: "v2-anchor-badge v2-anchor-badge--om" }, conv.anchor.rootMessageId) : null,
          conv.model ? h("span", { class: "v2-badge v2-badge--muted" }, `${conv.provider ? `${conv.provider}/` : ""}${conv.model}`) : null,
        ),
        Array.isArray(conv.turns) && conv.turns.length > 0
          ? h(
              "ol",
              { class: "v2-turn-list" },
              conv.turns.map((turn) =>
                h(
                  "li",
                  { key: turn.turnId, class: "v2-turn-row", "data-turn-state": turn.state },
                  h(
                    "div",
                    { class: "v2-timeline-entry__meta" },
                    h("span", { class: "v2-badge" }, `Turn #${turn.sequence}`),
                    h("span", { class: "v2-badge v2-badge--muted" }, turn.state),
                    turn.createdAt ? h("time", { title: turn.createdAt }, formatTimestamp(turn.createdAt)) : null,
                  ),
                  h("p", { class: "v2-turn-row__input" }, turn.text),
                  turn.output ? h("p", { class: "v2-turn-row__output" }, turn.output) : null,
                  turn.reason ? h("p", { class: "v2-turn-row__reason" }, turn.reason) : null,
                ),
              ),
            )
          : h("p", { class: "v2-empty" }, "暂无轮次记录"),
      ),
    ),
  );
}

function renderSessionsSubViewVNode(sessions = []) {
  if (!Array.isArray(sessions) || sessions.length === 0) {
    return h("p", { class: "v2-empty" }, "暂无绑定的本地算力会话（Session）");
  }
  return h(
    "ul",
    { class: "v2-subview-list", "data-subview-panel": "sessions" },
    sessions.map((sess) =>
      h(
        "li",
        { key: sess.stableId, class: "v2-subview-card", "data-session-stable-id": sess.stableId },
        h(
          "div",
          { class: "v2-subview-card__head" },
          h("code", { class: "v2-mono" }, sess.stableId),
          h("span", { class: `v2-badge v2-badge--${sess.state === "alive" ? "ok" : sess.state === "blocked" ? "warning" : "muted"}` }, sess.state),
          h("span", { class: "v2-badge" }, `Harness: ${sess.harnessId}`),
          sess.modelId ? h("span", { class: "v2-badge v2-badge--muted" }, `Model: ${sess.modelId}`) : null,
        ),
        h(
          "dl",
          { class: "v2-evidence-meta" },
          h("dt", null, "Host"),
          h("dd", null, sess.host || "local"),
          sess.cwd ? [h("dt", { key: "dt-cwd" }, "Workspace"), h("dd", { key: "dd-cwd", class: "v2-mono" }, sess.cwd)] : null,
          sess.branch ? [h("dt", { key: "dt-br" }, "Branch"), h("dd", { key: "dd-br", class: "v2-mono" }, sess.branch)] : null,
          sess.terminalApp || sess.terminalTty
            ? [h("dt", { key: "dt-term" }, "Terminal"), h("dd", { key: "dd-term", class: "v2-mono" }, [sess.terminalApp, sess.terminalTty].filter(Boolean).join(" · "))]
            : null,
          sess.pid ? [h("dt", { key: "dt-pid" }, "PID"), h("dd", { key: "dd-pid", class: "v2-mono" }, String(sess.pid))] : null,
        ),
      ),
    ),
  );
}

function renderCenterPaneVNode(activeTopic, timeline = [], workDetail = null, activeSubView = "timeline") {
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
  const turnCount = conversations.reduce((sum, c) => sum + (Array.isArray(c.turns) ? c.turns.length : 0), 0);

  const subViewCounts = {
    timeline: timeline.length,
    tasks: tasks.length,
    conversations: turnCount,
    sessions: sessions.length,
  };

  let bodyNode;
  if (activeSubView === "tasks") {
    bodyNode = renderTasksSubViewVNode(tasks);
  } else if (activeSubView === "conversations") {
    bodyNode = renderConversationsSubViewVNode(conversations, sessions);
  } else if (activeSubView === "sessions") {
    bodyNode = renderSessionsSubViewVNode(sessions);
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
                  entry?.feishuRef ? h("span", { class: "v2-anchor-badge" }, entry.feishuRef) : null,
                ),
                h("p", { class: "v2-timeline-entry__body" }, entry?.body || entry?.text || ""),
              );
            }),
          )
        : h("p", { class: "v2-empty" }, "暂无进展或回流记录");
  }

  return h(
    "main",
    {
      class: "v2-topics-pane v2-topics-pane--center",
      "data-pane": "topics-timeline",
      "data-active-topic-id": activeTopic.id,
      "data-active-subview": activeSubView,
    },
    h(
      "header",
      { class: "v2-pane-head" },
      h("h2", null, activeTopic.title || activeTopic.id),
      h(
        "div",
        { class: "v2-topic-head-badges" },
        ...renderFeishuBadgesVNode(activeTopic),
        renderWriteLockBadgeVNode(activeTopic),
        renderRuntimePillVNode(activeTopic.activeSession),
      ),
      h(
        "div",
        { class: "v2-topic-head-actions" },
        activeTopic.kind === "topic" || activeTopic.topicId || !activeTopic.kind
          ? h("button", { type: "button", class: "v2-btn--ghost", "data-action": "open-topic-memory", "data-topic-id": activeTopic.topicId || activeTopic.id }, "记忆文档 →")
          : null,
        !locked
          ? h("button", { type: "button", class: "v2-btn--ghost", "data-action": "archive-work", "data-work-id": activeTopic.id }, "归档锁写")
          : null,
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
          `${tab.label}${subViewCounts[tab.id] > 0 ? ` (${subViewCounts[tab.id]})` : ""}`,
        ),
      ),
    ),
    h(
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
    ),
    locked
      ? h(
          "div",
          { class: "v2-lock-banner", "data-write-lock-banner": "true" },
          "该专题已触发 INV-05 归档写锁（allow_agent_writes = false），已禁止 Agent 继续写入。",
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

function renderWorkSummaryCardVNode(activeTopic, workDetail) {
  if (!activeTopic) return null;
  const contract = workDetail?.contract || null;
  const objective = contract?.objective || contract?.goal || "";
  const acceptance = Array.isArray(contract?.acceptance) ? contract.acceptance : [];
  const nonGoals = Array.isArray(contract?.non_goals) ? contract.non_goals : [];
  const firstSession = workDetail?.sessions?.[0] || activeTopic.activeSession || null;
  const attentionItems = Array.isArray(workDetail?.attentionItems) ? workDetail.attentionItems : [];
  if (!contract && !firstSession && attentionItems.length === 0 && !activeTopic.contractRevision) {
    return null;
  }
  return h(
    "section",
    { class: "v2-work-meta-card", "data-section": "work-contract-fabric" },
    h(
      "div",
      { class: "v2-work-meta-card__head" },
      h("h3", null, "契约与执行底座"),
      activeTopic.contractRevision ? h("span", { class: "v2-badge" }, `r${activeTopic.contractRevision}`) : null,
      activeTopic.state ? h("span", { class: "v2-badge v2-badge--muted" }, activeTopic.state) : null,
    ),
    objective ? h("p", { class: "v2-work-meta-card__goal" }, objective) : null,
    acceptance.length > 0
      ? h(
          "dl",
          { class: "v2-evidence-meta" },
          h("dt", null, "验收标准"),
          h("dd", null, acceptance.map((a) => a?.description || a?.id).filter(Boolean).join("；")),
          nonGoals.length > 0 ? [h("dt", { key: "ng-dt" }, "非目标"), h("dd", { key: "ng-dd" }, nonGoals.join("；"))] : null,
          contract?.decision_owner ? [h("dt", { key: "do-dt" }, "责任人"), h("dd", { key: "do-dd" }, contract.decision_owner)] : null,
        )
      : null,
    firstSession
      ? h(
          "dl",
          { class: "v2-evidence-meta" },
          h("dt", null, "Harness"),
          h("dd", null, firstSession.harnessId || "—"),
          firstSession.modelId ? [h("dt", { key: "m-dt" }, "Model"), h("dd", { key: "m-dd" }, firstSession.modelId)] : null,
          firstSession.cwd ? [h("dt", { key: "w-dt" }, "Local"), h("dd", { key: "w-dd", class: "v2-mono" }, firstSession.cwd)] : null,
        )
      : null,
    attentionItems.length > 0
      ? h(
          "div",
          { class: "v2-work-meta-card__attn" },
          h("span", { class: "v2-badge v2-badge--warning" }, `${attentionItems.length} 项待决卡在 Focus`),
          h(
            "ul",
            { class: "v2-subview-list" },
            attentionItems.map((item) =>
              h(
                "li",
                { key: item.itemId, class: "v2-subview-card", "data-attention-item-id": item.itemId },
                h("strong", null, item.conclusion || item.itemId),
                item.trigger ? h("p", { class: "v2-topic-row__summary" }, item.trigger) : null,
                item.impact ? h("p", { class: "v2-topic-row__summary" }, item.impact) : null,
                h(
                  "button",
                  {
                    type: "button",
                    class: "v2-btn--subtle",
                    "data-action": "jump-focus",
                    "data-item-id": item.itemId,
                  },
                  "前往 Focus 处理 →",
                ),
              ),
            ),
          ),
        )
      : null,
  );
}

function renderRightPaneVNode(activeTopic, evidence, selectedText = "", chips = [], workDetail = null) {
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

  const metaCard = renderWorkSummaryCardVNode(activeTopic, workDetail);

  if (!evidence) {
    return h(
      "aside",
      { class: "v2-topics-pane v2-topics-pane--right", "data-pane": "topics-evidence", "data-readonly": "true" },
      metaCard,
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
    metaCard,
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
    }),
    renderCenterPaneVNode(activeTopic, timeline, workDetail, activeSubView),
    renderRightPaneVNode(activeTopic, evidence, selectedText, chips, workDetail),
    renderFloatingSelectionPopoverVNode(state.selectionPopover, activeTopic, chips.length),
  );
}

/** Renders the 3-pane Topics/Workstream workbench view into a strictly escaped HTML string. */
export function renderTopicsView(state = {}) {
  return renderToString(TopicsViewVNode(state));
}

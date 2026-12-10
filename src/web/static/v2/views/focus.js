/**
 * Focus 关注栏（键盘流批处理）— Pure state machine + preact-lite VDOM renderer.
 * Distinguishes:
 *   1. gate     — 待批高危门禁 (High-risk approval gates)
 *   2. now      — Now 挂起会话 (Waiting for human intervention)
 *   3. upcoming — 刚性 UPCOMING 提醒 (Strict scheduled reminders/tasks)
 */

import { formatTimestamp } from "../format.js";
import { h, renderToString } from "../vendor/preact-lite.js";

export const FOCUS_CATEGORIES = Object.freeze({
  GATE: "gate",
  NOW: "now",
  UPCOMING: "upcoming",
});

const CATEGORY_ORDER = Object.freeze({
  gate: 0,
  now: 1,
  upcoming: 2,
});

const SECTION_META = Object.freeze({
  gate: Object.freeze({
    title: "待批高危门禁",
    badge: "高危审批",
    emptyText: "当前无待批高危门禁",
  }),
  now: Object.freeze({
    title: "Now 挂起会话",
    badge: "等待你介入",
    emptyText: "当前无挂起会话",
  }),
  upcoming: Object.freeze({
    title: "刚性 UPCOMING 提醒",
    badge: "刚性日程",
    emptyText: "当前无刚性提醒",
  }),
});

const STATUS_LABELS = Object.freeze({
  pending: "● 待处理",
  approved: "✓ 已批准",
  denied: "✕ 已拒绝",
  deferred: "◷ 已推迟",
});

const STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

function isStaleOrHighRisk(item) {
  if (item.category === "gate" && (item.riskLevel === "high" || item.riskLevel === "critical")) {
    return true;
  }
  const timeRef = item.createdAt || item.waitingSince;
  if (timeRef) {
    const ts = Date.parse(timeRef);
    if (Number.isFinite(ts) && Date.now() - ts >= STALE_THRESHOLD_MS) {
      return true;
    }
  }
  return false;
}

function inferCategory(raw) {
  const value = String(raw?.category || raw?.kind || raw?.type || "").toLowerCase();
  if (value === "gate" || value === "approval" || value === "permission_gate" || value === "high_risk") {
    return FOCUS_CATEGORIES.GATE;
  }
  if (value === "now" || value === "hung" || value === "session_now" || value === "pole_b") {
    return FOCUS_CATEGORIES.NOW;
  }
  if (value === "upcoming" || value === "reminder" || value === "schedule") {
    return FOCUS_CATEGORIES.UPCOMING;
  }
  if (raw?.pole === "B" || raw?.sessionId) return FOCUS_CATEGORIES.NOW;
  if (raw?.dueAt || raw?.schedule) return FOCUS_CATEGORIES.UPCOMING;
  return FOCUS_CATEGORIES.GATE;
}

function normalizeFocusItem(raw, index) {
  const category = inferCategory(raw);
  const status = ["pending", "approved", "denied", "deferred"].includes(raw?.status)
    ? raw.status
    : "pending";
  return Object.freeze({
    id: String(raw?.id || `focus-${index + 1}`),
    category,
    title: String(raw?.title || "未命名事项"),
    summary: String(raw?.summary || raw?.instruction || raw?.reason || ""),
    status,
    riskLevel: raw?.riskLevel ? String(raw.riskLevel) : category === "gate" ? "high" : undefined,
    pole: category === "now" ? String(raw?.pole || "B") : undefined,
    sessionId: raw?.sessionId ? String(raw.sessionId) : undefined,
    topicId: raw?.topicId ? String(raw.topicId) : undefined,
    dueAt: raw?.dueAt ? String(raw.dueAt) : undefined,
    mode: raw?.mode ? String(raw.mode) : category === "upcoming" ? "reminder" : undefined,
    createdAt: raw?.createdAt ? String(raw.createdAt) : undefined,
    waitingSince: raw?.waitingSince ? String(raw.waitingSince) : undefined,
    detail: raw?.detail ? String(raw.detail) : undefined,
  });
}

/** Creates an immutable Focus view state ordered by priority (gate -> now -> upcoming). */
export function createFocusState(items = [], options = {}) {
  const normalized = items.map((item, idx) => normalizeFocusItem(item, idx));
  const ordered = options.preserveOrder
    ? normalized
    : [...normalized].sort((a, b) => CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category]);
  const initialIndex = ordered.length > 0 ? Math.min(Math.max(0, options.activeIndex ?? 0), ordered.length - 1) : -1;

  const pendingIds = Array.isArray(options.pendingIds) ? options.pendingIds.map((id) => String(id)) : [];
  return Object.freeze({
    items: Object.freeze(ordered),
    activeIndex: initialIndex,
    openedItemId: options.openedItemId ?? null,
    lastAction: null,
    history: Object.freeze([]),
    pendingIds: Object.freeze(pendingIds),
    errorMessage: options.errorMessage ? String(options.errorMessage) : null,
  });
}

function findNextPendingIndex(items, fromIndex) {
  for (let i = fromIndex + 1; i < items.length; i += 1) {
    if (items[i].status === "pending") return i;
  }
  for (let i = 0; i < fromIndex; i += 1) {
    if (items[i].status === "pending") return i;
  }
  return fromIndex;
}

function applyDecision(state, key, type, nextStatus) {
  if (state.items.length === 0 || state.activeIndex < 0) return state;
  const target = state.items[state.activeIndex];
  if (!target) return state;

  const updatedItems = state.items.map((item, idx) =>
    idx === state.activeIndex ? Object.freeze({ ...item, status: nextStatus }) : item,
  );
  const nextIndex = findNextPendingIndex(updatedItems, state.activeIndex);
  const record = Object.freeze({ itemId: target.id, decision: nextStatus, key });

  return Object.freeze({
    ...state,
    items: Object.freeze(updatedItems),
    activeIndex: nextIndex,
    lastAction: Object.freeze({ key, type, itemId: target.id }),
    history: Object.freeze([...state.history, record]),
  });
}

/**
 * Pure keyboard workflow reducer for Focus batch triage.
 * Supports: j/ArrowDown, k/ArrowUp, a (approve), d (deny), r (defer), Enter (open), Escape (close).
 */
export function handleFocusKey(state, rawKey) {
  if (!state || !Array.isArray(state.items)) return state;
  const key = String(rawKey || "");
  if (state.items.length === 0) return state;

  if (key === "j" || key === "ArrowDown") {
    const nextIndex = Math.min(state.items.length - 1, Math.max(0, state.activeIndex) + 1);
    return Object.freeze({
      ...state,
      activeIndex: nextIndex,
      lastAction: Object.freeze({ key, type: "move_down", itemId: state.items[nextIndex].id }),
    });
  }
  if (key === "k" || key === "ArrowUp") {
    const nextIndex = Math.max(0, state.activeIndex - 1);
    return Object.freeze({
      ...state,
      activeIndex: nextIndex,
      lastAction: Object.freeze({ key, type: "move_up", itemId: state.items[nextIndex].id }),
    });
  }
  if (key === "a") return applyDecision(state, "a", "approve", "approved");
  if (key === "d") return applyDecision(state, "d", "deny", "denied");
  if (key === "r") return applyDecision(state, "r", "defer", "deferred");
  if (key === "Enter") {
    const active = state.items[state.activeIndex];
    if (!active) return state;
    return Object.freeze({
      ...state,
      openedItemId: active.id,
      lastAction: Object.freeze({ key: "Enter", type: "open", itemId: active.id }),
    });
  }
  if (key === "Escape") {
    return Object.freeze({
      ...state,
      openedItemId: null,
      lastAction: Object.freeze({ key: "Escape", type: "close", itemId: state.openedItemId }),
    });
  }
  return state;
}

function renderItemMetaBadgesVNode(item) {
  const badges = [];
  if (item.category === "gate") {
    badges.push(h("span", { key: "risk", class: "v2-badge v2-badge--danger" }, `▲ 风险: ${item.riskLevel || "high"}`));
  } else if (item.category === "now") {
    badges.push(h("span", { key: "now", class: "v2-badge v2-badge--warning" }, "等待你介入"));
    if (item.sessionId) {
      badges.push(h("span", { key: "sid", class: "v2-badge v2-badge--mono" }, item.sessionId));
    }
  } else if (item.category === "upcoming") {
    badges.push(h("span", { key: "mode", class: "v2-badge v2-badge--info" }, item.mode || "reminder"));
    if (item.dueAt) {
      badges.push(h("span", { key: "due", class: "v2-badge v2-badge--mono", title: item.dueAt }, formatTimestamp(item.dueAt)));
    }
  }
  const displayTime = item.createdAt || item.waitingSince;
  if (displayTime && (item.category !== "upcoming" || !item.dueAt)) {
    const createdFmt = item.createdAt ? formatTimestamp(item.createdAt) : "";
    const waitingFmt = item.waitingSince ? formatTimestamp(item.waitingSince) : "";
    const timeTitle =
      item.createdAt && item.waitingSince && createdFmt !== waitingFmt
        ? `创建: ${createdFmt} · 更新: ${waitingFmt}`
        : displayTime;
    badges.push(
      h(
        "time",
        {
          key: "time",
          class: "v2-badge v2-badge--mono v2-focus-item__time",
          dateTime: displayTime,
          title: timeTitle,
        },
        formatTimestamp(displayTime),
      ),
    );
  }
  badges.push(
    h("span", { key: "status", class: `v2-status v2-status--${item.status}` }, STATUS_LABELS[item.status] || item.status),
  );
  return badges;
}

function renderFocusItemVNode(item, isFocused, isSubmitting = false) {
  const focusClass = `${isFocused ? "v2-focus-item is-focused" : "v2-focus-item"}${isSubmitting ? " is-submitting" : ""}`;
  const autoExpandEvidence = item.status === "pending" && isStaleOrHighRisk(item) && (item.detail || item.summary);
  return h(
    "li",
    {
      key: item.id,
      class: focusClass,
      "data-action": "select-focus",
      tabindex: "-1",
      "data-item-id": item.id,
      "data-category": item.category,
      "data-status": item.status,
      "data-focused": isFocused ? "true" : "false",
      "aria-selected": isFocused ? "true" : "false",
      "data-submitting": isSubmitting ? "true" : null,
    },
    h(
      "div",
      { class: "v2-focus-item__head" },
      h("strong", { class: "v2-focus-item__title" }, item.title),
      h(
        "div",
        { class: "v2-focus-item__badges" },
        ...renderItemMetaBadgesVNode(item),
        isSubmitting ? h("span", { key: "submitting", class: "v2-badge v2-badge--info" }, "提交中…") : null,
      ),
    ),
    item.summary ? h("p", { class: "v2-focus-item__summary" }, item.summary) : null,
    autoExpandEvidence
      ? h(
          "div",
          { class: "v2-focus-item__evidence", "data-auto-expanded": "true" },
          h("strong", null, "关键依据："),
          item.detail || item.summary,
        )
      : null,
    h(
      "div",
      { class: "v2-focus-item__actions" },
      h("button", { type: "button", class: "v2-btn--primary", "data-action": "approve", "data-item-id": item.id, disabled: isSubmitting }, "[a] 批准"),
      h("button", { type: "button", class: "v2-btn--danger", "data-action": "deny", "data-item-id": item.id, disabled: isSubmitting }, "[d] 拒绝"),
      h("button", { type: "button", class: "v2-btn--subtle", "data-action": "defer", "data-item-id": item.id, disabled: isSubmitting }, "[r] 推迟"),
      h("button", { type: "button", class: "v2-btn--ghost", "data-action": "open", "data-item-id": item.id }, "[Enter] 详情"),
    ),
  );
}

function renderInspectorLinksVNode(item) {
  if (!item.topicId && item.category !== "now") return null;
  return h(
    "div",
    { class: "v2-focus-detail__actions" },
    item.topicId
      ? h("button", { type: "button", class: "v2-btn--subtle", "data-action": "jump-topic", "data-topic-id": item.topicId }, "查看关联专题 →")
      : null,
    item.category === "now"
      ? h("button", { type: "button", class: "v2-btn--subtle", "data-action": "jump-governance" }, "前往接管台 →")
      : null,
  );
}

function renderDetailDrawerVNode(state) {
  if (!state.openedItemId) return null;
  const item = state.items.find((entry) => entry.id === state.openedItemId);
  if (!item) return null;
  const meta = SECTION_META[item.category] || SECTION_META.gate;
  return h(
    "aside",
    { class: "v2-focus-detail", "data-focus-detail": item.id },
    h(
      "header",
      { class: "v2-focus-detail__head" },
      h("h3", null, item.title),
      h("span", { class: "v2-badge" }, meta.badge),
    ),
    h("p", { class: "v2-focus-detail__body" }, item.detail || item.summary || "无附加详情"),
    item.createdAt ? h("div", { class: "v2-focus-detail__meta" }, "创建时间: ", h("time", { dateTime: item.createdAt, title: item.createdAt }, formatTimestamp(item.createdAt))) : null,
    item.waitingSince && item.waitingSince !== item.createdAt ? h("div", { class: "v2-focus-detail__meta" }, "挂起时间: ", h("time", { dateTime: item.waitingSince, title: item.waitingSince }, formatTimestamp(item.waitingSince))) : null,
    item.dueAt ? h("div", { class: "v2-focus-detail__meta" }, "计划触发: ", h("time", { dateTime: item.dueAt, title: item.dueAt }, formatTimestamp(item.dueAt))) : null,
    renderInspectorLinksVNode(item),
  );
}

function renderInspectorPreviewVNode(activeItem) {
  if (!activeItem) {
    return h(
      "aside",
      { class: "v2-focus-detail v2-focus-inspector--empty" },
      h("h3", null, "决策预览"),
      h("p", { class: "v2-empty" }, "当前无待决事项。"),
    );
  }
  const meta = SECTION_META[activeItem.category] || SECTION_META.gate;
  return h(
    "aside",
    { class: "v2-focus-detail v2-focus-inspector" },
    h(
      "header",
      { class: "v2-focus-detail__head" },
      h("h3", null, activeItem.title),
      h("span", { class: "v2-badge" }, meta.badge),
    ),
    h("p", { class: "v2-focus-detail__body" }, activeItem.summary || activeItem.detail || "按 Enter 展开完整决策依据"),
    activeItem.createdAt ? h("div", { class: "v2-focus-detail__meta" }, "创建时间: ", h("time", { dateTime: activeItem.createdAt, title: activeItem.createdAt }, formatTimestamp(activeItem.createdAt))) : null,
    activeItem.waitingSince && activeItem.waitingSince !== activeItem.createdAt ? h("div", { class: "v2-focus-detail__meta" }, "挂起时间: ", h("time", { dateTime: activeItem.waitingSince, title: activeItem.waitingSince }, formatTimestamp(activeItem.waitingSince))) : null,
    activeItem.dueAt ? h("div", { class: "v2-focus-detail__meta" }, "计划触发: ", h("time", { dateTime: activeItem.dueAt, title: activeItem.dueAt }, formatTimestamp(activeItem.dueAt))) : null,
    h(
      "div",
      { class: "v2-focus-detail__actions" },
      h("button", { type: "button", class: "v2-btn--subtle", "data-action": "open", "data-item-id": activeItem.id }, "[Enter] 展开完整详情"),
      activeItem.topicId
        ? h("button", { type: "button", class: "v2-btn--ghost", "data-action": "jump-topic", "data-topic-id": activeItem.topicId }, "查看关联专题 →")
        : null,
      activeItem.category === "now"
        ? h("button", { type: "button", class: "v2-btn--ghost", "data-action": "jump-governance" }, "前往接管台 →")
        : null,
    ),
  );
}

/** Builds the Focus keyboard triage VNode tree. */
export function FocusViewVNode(state) {
  const safeState = state && Array.isArray(state.items) ? state : createFocusState([]);
  const activeItem = safeState.items[safeState.activeIndex] || null;
  const pendingCount = safeState.items.filter((i) => i.status === "pending").length;
  const submittingSet = new Set(Array.isArray(safeState.pendingIds) ? safeState.pendingIds : []);

  const grouped = { gate: [], now: [], upcoming: [] };
  for (const item of safeState.items) {
    (grouped[item.category] || grouped.gate).push(item);
  }

  const sections = ["gate", "now", "upcoming"].map((category) => {
    const meta = SECTION_META[category];
    const bucket = grouped[category];
    return h(
      "section",
      { key: category, class: "v2-focus-section", "data-section": category },
      h(
        "header",
        { class: "v2-focus-section__head" },
        h("h2", null, meta.title),
        h("span", { class: "v2-focus-section__badge" }, meta.badge),
        h("span", { class: "v2-focus-section__count", "data-count": String(bucket.length) }, String(bucket.length)),
      ),
      bucket.length > 0
        ? h(
            "ul",
            { class: "v2-focus-list" },
            bucket.map((item) => renderFocusItemVNode(item, activeItem?.id === item.id, submittingSet.has(item.id))),
          )
        : h("p", { class: "v2-focus-empty" }, meta.emptyText),
    );
  });

  return h(
    "div",
    { class: "v2-focus-view", "data-view": "focus", "data-pending-count": String(pendingCount) },
    h(
      "header",
      { class: "v2-focus-toolbar" },
      h(
        "div",
        { class: "v2-focus-toolbar__title" },
        "Focus 关注栏 ",
        h("span", { class: "v2-count-pill" }, `待处理 ${pendingCount}/${safeState.items.length}`),
      ),
      h(
        "div",
        { class: "v2-focus-shortcuts", "aria-label": "Keyboard shortcuts" },
        h("kbd", null, "j"),
        "/",
        h("kbd", null, "k"),
        " 移动 · ",
        h("kbd", null, "a"),
        " 批准 · ",
        h("kbd", null, "d"),
        " 拒绝 · ",
        h("kbd", null, "r"),
        " 推迟 · ",
        h("kbd", null, "Enter"),
        " 详情",
      ),
    ),
    safeState.errorMessage
      ? h("div", { class: "v2-alert v2-alert--danger", role: "alert", "data-focus-error": "true" }, safeState.errorMessage)
      : null,
    h("div", { class: "v2-focus-layout" },
      h("div", { class: "v2-focus-sections" }, sections),
      h("div", { class: "v2-inspector" }, renderDetailDrawerVNode(safeState) || renderInspectorPreviewVNode(activeItem)),
    ),
  );
}

/** Renders the complete Focus keyboard triage view into a strictly escaped HTML string. */
export function renderFocusView(state) {
  return renderToString(FocusViewVNode(state));
}

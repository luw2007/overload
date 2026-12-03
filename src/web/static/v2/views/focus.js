/**
 * Focus 关注栏（键盘流批处理）— Pure state machine + HTML renderer.
 * Distinguishes:
 *   1. gate     — 待批高危门禁 (High-risk approval gates)
 *   2. now      — Now 挂起会话 (INV-10 Pole B hung/waiting sessions)
 *   3. upcoming — 刚性 UPCOMING 提醒 (Strict scheduled reminders/tasks)
 */

import { escapeHtml } from "../api-client.js";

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
    badge: "HIGH-RISK GATE",
    emptyText: "当前无待批高危门禁",
  }),
  now: Object.freeze({
    title: "Now 挂起会话",
    badge: "INV-10 · Pole B",
    emptyText: "当前无挂起会话",
  }),
  upcoming: Object.freeze({
    title: "刚性 UPCOMING 提醒",
    badge: "UPCOMING",
    emptyText: "当前无刚性提醒",
  }),
});

const STATUS_LABELS = Object.freeze({
  pending: "待处理",
  approved: "已批准",
  denied: "已拒绝",
  deferred: "已推迟",
});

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

function renderItemMetaBadges(item) {
  const badges = [];
  if (item.category === "gate") {
    badges.push(`<span class="v2-badge v2-badge--danger">风险: ${escapeHtml(item.riskLevel || "high")}</span>`);
  } else if (item.category === "now") {
    badges.push(`<span class="v2-badge v2-badge--warning">INV-10 · Pole ${escapeHtml(item.pole || "B")}</span>`);
    if (item.sessionId) {
      badges.push(`<span class="v2-badge v2-badge--mono">${escapeHtml(item.sessionId)}</span>`);
    }
  } else if (item.category === "upcoming") {
    badges.push(`<span class="v2-badge v2-badge--info">${escapeHtml(item.mode || "reminder")}</span>`);
    if (item.dueAt) {
      badges.push(`<span class="v2-badge v2-badge--mono">${escapeHtml(item.dueAt)}</span>`);
    }
  }
  badges.push(
    `<span class="v2-status v2-status--${escapeHtml(item.status)}">${escapeHtml(STATUS_LABELS[item.status] || item.status)}</span>`,
  );
  return badges.join("");
}

function renderFocusItem(item, isFocused, isSubmitting = false) {
  const focusAttrs = isFocused ? ' data-focused="true" aria-selected="true"' : ' data-focused="false" aria-selected="false"';
  const submitAttr = isSubmitting ? ' data-submitting="true"' : "";
  const disabledAttr = isSubmitting ? " disabled" : "";
  const focusClass = `${isFocused ? "v2-focus-item is-focused" : "v2-focus-item"}${isSubmitting ? " is-submitting" : ""}`;
  return [
    `<li class="${focusClass}" data-item-id="${escapeHtml(item.id)}" data-category="${escapeHtml(item.category)}" data-status="${escapeHtml(item.status)}"${focusAttrs}${submitAttr}>`,
    `<div class="v2-focus-item__head">`,
    `<strong class="v2-focus-item__title">${escapeHtml(item.title)}</strong>`,
    `<div class="v2-focus-item__badges">${renderItemMetaBadges(item)}${isSubmitting ? '<span class="v2-badge v2-badge--info">提交中…</span>' : ""}</div>`,
    `</div>`,
    item.summary ? `<p class="v2-focus-item__summary">${escapeHtml(item.summary)}</p>` : "",
    `<div class="v2-focus-item__actions">`,
    `<button type="button" data-action="approve" data-item-id="${escapeHtml(item.id)}"${disabledAttr}>[a] 批准</button>`,
    `<button type="button" data-action="deny" data-item-id="${escapeHtml(item.id)}"${disabledAttr}>[d] 拒绝</button>`,
    `<button type="button" data-action="defer" data-item-id="${escapeHtml(item.id)}"${disabledAttr}>[r] 推迟</button>`,
    `<button type="button" data-action="open" data-item-id="${escapeHtml(item.id)}">[Enter] 详情</button>`,
    `</div>`,
    `</li>`,
  ].join("");
}

function renderDetailDrawer(state) {
  if (!state.openedItemId) return "";
  const item = state.items.find((entry) => entry.id === state.openedItemId);
  if (!item) return "";
  const meta = SECTION_META[item.category] || SECTION_META.gate;
  return [
    `<aside class="v2-focus-detail" data-focus-detail="${escapeHtml(item.id)}">`,
    `<header class="v2-focus-detail__head">`,
    `<h3>${escapeHtml(item.title)}</h3>`,
    `<span class="v2-badge">${escapeHtml(meta.badge)}</span>`,
    `</header>`,
    `<p class="v2-focus-detail__body">${escapeHtml(item.detail || item.summary || "无附加详情")}</p>`,
    item.waitingSince ? `<div class="v2-focus-detail__meta">挂起时间: ${escapeHtml(item.waitingSince)}</div>` : "",
    item.dueAt ? `<div class="v2-focus-detail__meta">计划触发: ${escapeHtml(item.dueAt)}</div>` : "",
    `</aside>`,
  ].join("");
}

/** Renders the complete Focus keyboard triage view into a strictly escaped HTML string. */
export function renderFocusView(state) {
  const safeState = state && Array.isArray(state.items) ? state : createFocusState([]);
  const activeItem = safeState.items[safeState.activeIndex] || null;
  const pendingCount = safeState.items.filter((i) => i.status === "pending").length;
  const submittingSet = new Set(Array.isArray(safeState.pendingIds) ? safeState.pendingIds : []);
  const errorHtml = safeState.errorMessage
    ? `<div class="v2-alert v2-alert--danger" role="alert" data-focus-error="true">${escapeHtml(safeState.errorMessage)}</div>`
    : "";

  const grouped = { gate: [], now: [], upcoming: [] };
  for (const item of safeState.items) {
    (grouped[item.category] || grouped.gate).push(item);
  }

  const sectionsHtml = ["gate", "now", "upcoming"]
    .map((category) => {
      const meta = SECTION_META[category];
      const bucket = grouped[category];
      const bodyHtml =
        bucket.length > 0
          ? `<ul class="v2-focus-list">${bucket
              .map((item) => renderFocusItem(item, activeItem?.id === item.id, submittingSet.has(item.id)))
              .join("")}</ul>`
          : `<p class="v2-focus-empty">${escapeHtml(meta.emptyText)}</p>`;
      return [
        `<section class="v2-focus-section" data-section="${escapeHtml(category)}">`,
        `<header class="v2-focus-section__head">`,
        `<h2>${escapeHtml(meta.title)}</h2>`,
        `<span class="v2-focus-section__badge">${escapeHtml(meta.badge)}</span>`,
        `<span class="v2-focus-section__count" data-count="${bucket.length}">${bucket.length}</span>`,
        `</header>`,
        bodyHtml,
        `</section>`,
      ].join("");
    })
    .join("");

  return [
    `<div class="v2-focus-view" data-view="focus" data-pending-count="${pendingCount}">`,
    `<header class="v2-focus-toolbar">`,
    `<div class="v2-focus-toolbar__title">Focus 关注栏 <span class="v2-count-pill">待处理 ${pendingCount}/${safeState.items.length}</span></div>`,
    `<div class="v2-focus-shortcuts" aria-label="Keyboard shortcuts">`,
    `<kbd>j</kbd>/<kbd>k</kbd> 移动 · <kbd>a</kbd> 批准 · <kbd>d</kbd> 拒绝 · <kbd>r</kbd> 推迟 · <kbd>Enter</kbd> 详情`,
    `</div>`,
    `</header>`,
    errorHtml,
    `<div class="v2-focus-sections">${sectionsHtml}</div>`,
    renderDetailDrawer(safeState),
    `</div>`,
  ].join("");
}

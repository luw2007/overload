/**
 * Focus 注意力决策台 (Now / Inbox / Done) — Pure state machine + preact-lite VDOM renderer.
 * Aligns Web decision cards with Feishu CardKit 2.0 & AGENTS.md minimum payload:
 *   - Attention buckets: Now (urgent gates/live blocked/upcoming) | Inbox (deferred/non-urgent) | Done (closed)
 *   - Two-step arm on high-risk / irreversible / outward approvals, auto-invalidated when digest/revision refreshes
 *   - Hard unknown-effect block (no blind replay when effectState === "unknown")
 *   - Category-differentiated primary actions (live blocked -> direct terminal jump, never silent restart)
 */

import { formatTimestamp } from "../format.js";
import { h, renderToString } from "../vendor/preact-lite.js";

export const FOCUS_CATEGORIES = Object.freeze({
  GATE: "gate",
  NOW: "now",
  UPCOMING: "upcoming",
});

export const FOCUS_BUCKETS = Object.freeze(["now", "inbox", "done"]);

const CATEGORY_ORDER = Object.freeze({
  gate: 0,
  now: 1,
  upcoming: 2,
});

const BUCKET_META = Object.freeze({
  now: Object.freeze({ id: "now", label: "Now", desc: "必须立即处理" }),
  inbox: Object.freeze({ id: "inbox", label: "Inbox", desc: "稍后批量处理" }),
  done: Object.freeze({ id: "done", label: "Done", desc: "已决策与归档" }),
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

const WHY_OWNER_LABELS = Object.freeze({
  irreversible: "⚠ 不可逆操作",
  outward: "⚠ 外部可见外发",
  money: "⚠ 资金/配额影响",
  in_person: "需本人现场处理",
  human_only: "仅限本人拍板",
  direction: "方向确认",
});

const LADDER_STEPS = Object.freeze([
  { id: "recorded", label: "1. 已记录" },
  { id: "applying", label: "2. 已消费" },
  { id: "observed", label: "3. 观测生效" },
  { id: "archived", label: "4. 已归档" },
]);

const STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

function isStaleOrHighRisk(item) {
  if (item.category === "gate" && (item.riskLevel === "high" || item.riskLevel === "critical")) {
    return true;
  }
  if (item.whyOwner === "irreversible" || item.whyOwner === "outward") return true;
  const timeRef = item.createdAt || item.waitingSince;
  if (timeRef) {
    const ts = Date.parse(timeRef);
    if (Number.isFinite(ts) && Date.now() - ts >= STALE_THRESHOLD_MS) {
      return true;
    }
  }
  return false;
}

function isEvidenceStale(item) {
  const timeRef = item.createdAt || item.waitingSince;
  if (!timeRef) return false;
  const ts = Date.parse(timeRef);
  return Number.isFinite(ts) && Date.now() - ts >= STALE_THRESHOLD_MS;
}

function formatExpiryCountdown(expiresAt) {
  if (!expiresAt) return null;
  const ts = Date.parse(expiresAt);
  if (!Number.isFinite(ts)) return null;
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return { label: "已过期（不会自动执行）", expired: true };
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return { label: `剩余 ${mins}m`, expired: false };
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return { label: rem > 0 ? `剩余 ${hrs}h${rem}m` : `剩余 ${hrs}h`, expired: false };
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

function inferBucket(raw, status) {
  const explicit = String(raw?.bucket || "").toLowerCase();
  if (FOCUS_BUCKETS.includes(explicit)) return explicit;
  if (status === "approved" || status === "denied") return "done";
  if (status === "deferred") return "inbox";
  return "now";
}

function normalizeFocusItem(raw, index) {
  const category = inferCategory(raw);
  const status = ["pending", "approved", "denied", "deferred"].includes(raw?.status)
    ? raw.status
    : "pending";
  const bucket = inferBucket(raw, status);
  const riskLevel = raw?.riskLevel ? String(raw.riskLevel) : category === "gate" ? "high" : undefined;
  const revision = Number.isFinite(Number(raw?.revision)) ? Number(raw.revision) : undefined;
  const targetDigest = raw?.targetDigest
    ? String(raw.targetDigest)
    : revision !== undefined
      ? `r${revision}`
      : `${category}:${String(raw?.title || "")}:${String(raw?.summary || "")}`;
  const effectState = raw?.effectState ? String(raw.effectState) : "not_started";
  const followUpStage = raw?.followUpStage
    ? String(raw.followUpStage)
    : effectState === "unknown"
      ? "unknown"
      : status === "approved" || status === "denied"
        ? "archived"
        : "open";
  const overlapWarning = raw?.overlapWarning && typeof raw.overlapWarning === "object"
    ? Object.freeze({
        workId: String(raw.overlapWarning.workId || ""),
        title: String(raw.overlapWarning.title || ""),
      })
    : undefined;

  return Object.freeze({
    id: String(raw?.id || `focus-${index + 1}`),
    category,
    bucket,
    title: String(raw?.title || "未命名事项"),
    summary: String(raw?.summary || raw?.instruction || raw?.reason || ""),
    status,
    riskLevel,
    pole: category === "now" ? String(raw?.pole || "B") : undefined,
    sessionId: raw?.sessionId ? String(raw.sessionId) : undefined,
    topicId: raw?.topicId ? String(raw.topicId) : undefined,
    dueAt: raw?.dueAt ? String(raw.dueAt) : undefined,
    mode: raw?.mode ? String(raw.mode) : category === "upcoming" ? "reminder" : undefined,
    createdAt: raw?.createdAt ? String(raw.createdAt) : undefined,
    waitingSince: raw?.waitingSince ? String(raw.waitingSince) : undefined,
    detail: raw?.detail ? String(raw.detail) : undefined,
    owner: raw?.owner ? String(raw.owner) : undefined,
    impact: raw?.impact ? String(raw.impact) : undefined,
    recommendation: raw?.recommendation ? String(raw.recommendation) : undefined,
    expiresAt: raw?.expiresAt ? String(raw.expiresAt) : undefined,
    whyOwner: raw?.whyOwner ? String(raw.whyOwner) : undefined,
    decisionMode: raw?.decisionMode ? String(raw.decisionMode) : undefined,
    effectState,
    followUpStage,
    targetDigest,
    revision,
    sourceLink: raw?.sourceLink ? String(raw.sourceLink) : undefined,
    externalMessageId: raw?.externalMessageId ? String(raw.externalMessageId) : undefined,
    overlapWarning,
  });
}

/** Whether approving this item requires a two-step arm confirmation (Persona DecisionRow rule). */
export function needsTwoStepArm(item) {
  if (!item || item.effectState === "unknown") return false;
  if (item.whyOwner === "irreversible" || item.whyOwner === "outward" || item.whyOwner === "money") {
    return true;
  }
  return item.category === "gate" && (item.riskLevel === "high" || item.riskLevel === "critical");
}

/**
 * Pure two-step arm state machine for Focus decisions:
 *   - Rejects approve when effectState === "unknown" (no blind replay)
 *   - First approve on high-risk/irreversible arms with targetDigest fingerprint
 *   - Second approve with matching fingerprint confirms and clears arm
 */
export function armOrConfirmFocusAction(state, itemId, action) {
  const id = String(itemId || "").trim();
  const item = state?.items?.find((entry) => entry.id === id);
  if (!item) return { status: "missing", state };

  if (action === "approve" && item.effectState === "unknown") {
    return { status: "blocked_unknown", item, state: Object.freeze({ ...state, armedAction: null }) };
  }

  if (action === "approve" && needsTwoStepArm(item)) {
    const armed = state.armedAction;
    if (armed && armed.itemId === id && armed.action === action && armed.fingerprint === item.targetDigest) {
      return {
        status: "confirmed",
        item,
        state: Object.freeze({ ...state, armedAction: null }),
      };
    }
    return {
      status: "armed",
      item,
      state: Object.freeze({
        ...state,
        armedAction: Object.freeze({ itemId: id, action, fingerprint: item.targetDigest }),
      }),
    };
  }

  return {
    status: "confirmed",
    item,
    state: Object.freeze({ ...state, armedAction: null }),
  };
}

/**
 * Invalidates an armed confirmation whenever server refresh changes the item's digest/revision
 * or resolves the item (Persona ApprovalReview.tsx invariant).
 */
export function reconcileArmedState(prevArmed, nextItems) {
  if (!prevArmed || !prevArmed.itemId) {
    return { armedAction: null, invalidated: false };
  }
  const match = Array.isArray(nextItems) ? nextItems.find((i) => i.id === prevArmed.itemId) : null;
  if (!match || (match.status !== "pending" && match.status !== "deferred") || match.targetDigest !== prevArmed.fingerprint) {
    return { armedAction: null, invalidated: true };
  }
  return { armedAction: prevArmed, invalidated: false };
}

/** Creates an immutable Focus view state ordered by priority (gate -> now -> upcoming). */
export function createFocusState(items = [], options = {}) {
  const normalized = items.map((item, idx) => normalizeFocusItem(item, idx));
  const ordered = options.preserveOrder
    ? normalized
    : [...normalized].sort((a, b) => CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category]);
  const initialIndex = ordered.length > 0 ? Math.min(Math.max(0, options.activeIndex ?? 0), ordered.length - 1) : -1;
  const rawBucket = String(options.activeBucket || "now").toLowerCase();
  const activeBucket = FOCUS_BUCKETS.includes(rawBucket) ? rawBucket : "now";
  const pendingIds = Array.isArray(options.pendingIds) ? options.pendingIds.map((id) => String(id)) : [];
  const armedAction = options.armedAction ? Object.freeze({ ...options.armedAction }) : null;

  return Object.freeze({
    items: Object.freeze(ordered),
    activeIndex: initialIndex,
    activeBucket,
    openedItemId: options.openedItemId ?? null,
    armedAction,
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

  const nextBucket = nextStatus === "deferred" ? "inbox" : "done";
  const updatedItems = state.items.map((item, idx) =>
    idx === state.activeIndex ? Object.freeze({ ...item, status: nextStatus, bucket: nextBucket }) : item,
  );
  const nextIndex = findNextPendingIndex(updatedItems, state.activeIndex);
  const record = Object.freeze({ itemId: target.id, decision: nextStatus, key });

  return Object.freeze({
    ...state,
    items: Object.freeze(updatedItems),
    activeIndex: nextIndex,
    armedAction: null,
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
      armedAction: null,
      lastAction: Object.freeze({ key, type: "move_down", itemId: state.items[nextIndex].id }),
    });
  }
  if (key === "k" || key === "ArrowUp") {
    const nextIndex = Math.max(0, state.activeIndex - 1);
    return Object.freeze({
      ...state,
      activeIndex: nextIndex,
      armedAction: null,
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
    if (state.armedAction) {
      return Object.freeze({
        ...state,
        armedAction: null,
        lastAction: Object.freeze({ key: "Escape", type: "cancel_arm", itemId: state.armedAction.itemId }),
      });
    }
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
  if (item.whyOwner && WHY_OWNER_LABELS[item.whyOwner] && (item.whyOwner === "irreversible" || item.whyOwner === "outward" || item.whyOwner === "money")) {
    badges.push(h("span", { key: "why-owner", class: "v2-badge v2-badge--danger" }, WHY_OWNER_LABELS[item.whyOwner]));
  }
  const expiry = formatExpiryCountdown(item.expiresAt);
  if (expiry && item.bucket !== "done") {
    badges.push(
      h("span", { key: "expiry", class: `v2-badge ${expiry.expired ? "v2-badge--danger" : "v2-badge--warning"}` }, `⏰ ${expiry.label}`),
    );
  }
  if (item.effectState === "unknown") {
    badges.push(h("span", { key: "unknown", class: "v2-badge v2-badge--danger" }, "⚠ unknown 禁重放"));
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

function renderReceiptLadderVNode(item) {
  if (item.effectState === "unknown") {
    return h(
      "div",
      { class: "v2-focus-unknown-banner", role: "alert", "data-effect-unknown": "true" },
      h("strong", null, "⚠ 投递结果存疑 (unknown)："),
      "严禁自动重放，请先核查目标会话或前往治理台确认是否已生效。",
    );
  }
  const stage = item.followUpStage || "open";
  const stageRank = { open: 0, recorded: 1, applying: 2, observed: 3, archived: 4, failed: 2 }[stage] ?? 0;
  return h(
    "div",
    { class: "v2-focus-ladder", "data-followup-stage": stage },
    LADDER_STEPS.map((step, i) => {
      const done = i < stageRank;
      const current = i === stageRank && stageRank > 0 && stageRank < 4;
      const cls = `v2-focus-ladder__step${done ? " is-done" : ""}${current ? " is-current" : ""}`;
      return h("span", { key: step.id, class: cls }, step.label);
    }),
  );
}

function renderCardActionsVNode(item, isSubmitting, isArmed) {
  const isUnknown = item.effectState === "unknown";
  if (item.bucket === "done") {
    return h(
      "div",
      { class: "v2-focus-item__actions" },
      h("button", { type: "button", class: "v2-btn--ghost", "data-action": "open", "data-item-id": item.id }, "[Enter] 详情"),
      item.topicId
        ? h("button", { type: "button", class: "v2-btn--subtle", "data-action": "jump-topic", "data-topic-id": item.topicId, "data-origin-item": item.id }, "查看原现场 →")
        : null,
      item.externalMessageId
        ? h("button", { type: "button", class: "v2-btn--danger", "data-action": "jump-governance", "data-origin-item": item.id }, "撤回外发 →")
        : null,
    );
  }

  if (item.category === "now") {
    const nowApproveLabel = isUnknown
      ? "⚠ 存疑禁重放"
      : isArmed
        ? "★ 再次点击确认处理 (arm)"
        : "[a] 标为已处理";
    return h(
      "div",
      { class: "v2-focus-item__actions" },
      item.sessionId
        ? h(
            "button",
            {
              type: "button",
              class: "v2-btn--primary",
              "data-action": "jump-session",
              "data-session-id": item.sessionId,
              "data-item-id": item.id,
              title: "原则 6：直接跳转原阻塞终端现场，绝不静默重启",
            },
            "直达原终端现场 ↗",
          )
        : null,
      h(
        "button",
        {
          type: "button",
          class: isArmed ? "v2-btn--danger-arm" : item.sessionId ? "v2-btn--subtle" : "v2-btn--primary",
          "data-action": "approve",
          "data-item-id": item.id,
          "data-armed": isArmed ? "true" : null,
          disabled: isSubmitting || isUnknown,
        },
        nowApproveLabel,
      ),
      isArmed
        ? h("button", { type: "button", class: "v2-btn--ghost", "data-action": "cancel-arm", "data-item-id": item.id }, "取消 [Esc]")
        : null,
      h("button", { type: "button", class: "v2-btn--danger", "data-action": "deny", "data-item-id": item.id, disabled: isSubmitting }, "[d] 拒绝"),
      h("button", { type: "button", class: "v2-btn--subtle", "data-action": "defer", "data-item-id": item.id, disabled: isSubmitting }, "[r] 推迟至 Inbox"),
      h("button", { type: "button", class: "v2-btn--ghost", "data-action": "open", "data-item-id": item.id }, "[Enter] 详情"),
    );
  }

  if (item.category === "upcoming") {
    return h(
      "div",
      { class: "v2-focus-item__actions" },
      h("button", { type: "button", class: "v2-btn--primary", "data-action": "approve", "data-item-id": item.id, disabled: isSubmitting }, "[a] 确认已知"),
      h("button", { type: "button", class: "v2-btn--subtle", "data-action": "defer", "data-item-id": item.id, disabled: isSubmitting }, "[r] 延后 1h"),
      h("button", { type: "button", class: "v2-btn--danger", "data-action": "deny", "data-item-id": item.id, disabled: isSubmitting }, "[d] 忽略"),
      h("button", { type: "button", class: "v2-btn--ghost", "data-action": "open", "data-item-id": item.id }, "[Enter] 详情"),
    );
  }

  const approveLabel = isUnknown
    ? "⚠ 存疑禁重放"
    : isArmed
      ? "★ 再次点击确认批准 (arm)"
      : needsTwoStepArm(item)
        ? "[a] 批准（二次确认）"
        : "[a] 批准";

  return h(
    "div",
    { class: "v2-focus-item__actions" },
    h(
      "button",
      {
        type: "button",
        class: isArmed ? "v2-btn--danger-arm" : "v2-btn--primary",
        "data-action": "approve",
        "data-item-id": item.id,
        "data-armed": isArmed ? "true" : null,
        disabled: isSubmitting || isUnknown,
      },
      approveLabel,
    ),
    isArmed
      ? h("button", { type: "button", class: "v2-btn--ghost", "data-action": "cancel-arm", "data-item-id": item.id }, "取消 [Esc]")
      : null,
    h("button", { type: "button", class: "v2-btn--danger", "data-action": "deny", "data-item-id": item.id, disabled: isSubmitting }, "[d] 拒绝"),
    h("button", { type: "button", class: "v2-btn--subtle", "data-action": "defer", "data-item-id": item.id, disabled: isSubmitting }, "[r] 推迟"),
    h("button", { type: "button", class: "v2-btn--ghost", "data-action": "open", "data-item-id": item.id }, "[Enter] 详情"),
  );
}

function renderFocusItemVNode(item, isFocused, isSubmitting = false, isArmed = false) {
  const focusClass = `${isFocused ? "v2-focus-item is-focused" : "v2-focus-item"}${isSubmitting ? " is-submitting" : ""}${isArmed ? " is-armed" : ""}`;
  const autoExpandEvidence = item.status === "pending" && isStaleOrHighRisk(item) && (item.detail || item.summary || item.impact);
  const stale = isEvidenceStale(item);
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
      "data-bucket": item.bucket,
      "data-focused": isFocused ? "true" : "false",
      "aria-selected": isFocused ? "true" : "false",
      "data-submitting": isSubmitting ? "true" : null,
      "data-armed": isArmed ? "true" : null,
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
    item.overlapWarning
      ? h(
          "div",
          { class: "v2-focus-overlap-banner", "data-plan-overlap": item.overlapWarning.workId },
          h("span", null, `⚠ 重叠任务预警：已有活跃事项「${item.overlapWarning.title}」`),
          item.overlapWarning.workId
            ? h(
                "button",
                {
                  type: "button",
                  class: "v2-btn--ghost",
                  "data-action": "jump-topic",
                  "data-topic-id": item.overlapWarning.workId,
                  "data-origin-item": item.id,
                },
                "查看原事项 →",
              )
            : null,
        )
      : null,
    item.effectState === "unknown"
      ? h(
          "div",
          { class: "v2-focus-unknown-banner", role: "alert", "data-effect-unknown": "true" },
          "⚠ 投递结果存疑 (unknown) — 严禁自动重放，请先核查目标现场。",
        )
      : null,
    autoExpandEvidence
      ? h(
          "div",
          { class: "v2-focus-item__evidence", "data-auto-expanded": "true" },
          h("strong", null, stale ? "关键依据（>24h 证据预警）：" : "关键依据："),
          item.detail || item.impact || item.summary,
        )
      : null,
    renderCardActionsVNode(item, isSubmitting, isArmed),
  );
}

function renderInspectorPayloadVNode(item) {
  const expiry = formatExpiryCountdown(item.expiresAt);
  return h(
    "div",
    { class: "v2-focus-kv", "data-minimum-payload": "true" },
    item.owner ? h("div", { class: "v2-focus-detail__meta" }, "唯一责任人: ", h("strong", null, `@${item.owner}`)) : null,
    item.whyOwner && WHY_OWNER_LABELS[item.whyOwner]
      ? h("div", { class: "v2-focus-detail__meta" }, "归属级别: ", h("strong", null, WHY_OWNER_LABELS[item.whyOwner]))
      : null,
    expiry ? h("div", { class: "v2-focus-detail__meta" }, "时效窗口: ", h("strong", null, expiry.label)) : null,
    item.impact ? h("div", { class: "v2-focus-detail__meta" }, "不处理/执行影响: ", item.impact) : null,
    item.recommendation ? h("div", { class: "v2-focus-detail__meta" }, "建议动作: ", h("strong", null, item.recommendation)) : null,
    item.targetDigest
      ? h(
          "div",
          { class: "v2-focus-detail__meta v2-mono", title: item.targetDigest },
          "靶标指纹: ",
          item.targetDigest.length > 24 ? `${item.targetDigest.slice(0, 16)}…` : item.targetDigest,
        )
      : null,
    item.createdAt ? h("div", { class: "v2-focus-detail__meta" }, "创建时间: ", h("time", { dateTime: item.createdAt, title: item.createdAt }, formatTimestamp(item.createdAt))) : null,
    item.waitingSince && item.waitingSince !== item.createdAt
      ? h("div", { class: "v2-focus-detail__meta" }, "挂起时间: ", h("time", { dateTime: item.waitingSince, title: item.waitingSince }, formatTimestamp(item.waitingSince)))
      : null,
    item.dueAt ? h("div", { class: "v2-focus-detail__meta" }, "计划触发: ", h("time", { dateTime: item.dueAt, title: item.dueAt }, formatTimestamp(item.dueAt))) : null,
  );
}

function renderInspectorLinksVNode(item) {
  return h(
    "div",
    { class: "v2-focus-detail__actions" },
    item.category === "now" && item.sessionId
      ? h(
          "button",
          {
            type: "button",
            class: "v2-btn--primary",
            "data-action": "jump-session",
            "data-session-id": item.sessionId,
            "data-item-id": item.id,
          },
          "直达原终端现场 ↗",
        )
      : null,
    item.topicId
      ? h("button", { type: "button", class: "v2-btn--subtle", "data-action": "jump-topic", "data-topic-id": item.topicId, "data-origin-item": item.id }, "查看关联专题 →")
      : null,
    item.category === "now" || item.effectState === "unknown" || item.externalMessageId
      ? h("button", { type: "button", class: "v2-btn--ghost", "data-action": "jump-governance", "data-origin-item": item.id }, "前往接管/撤回台 →")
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
    renderInspectorPayloadVNode(item),
    renderReceiptLadderVNode(item),
    renderInspectorLinksVNode(item),
  );
}

function renderInspectorPreviewVNode(activeItem) {
  if (!activeItem) {
    return h(
      "aside",
      { class: "v2-focus-detail v2-focus-inspector--empty" },
      h("h3", null, "决策预览"),
      h("p", { class: "v2-empty" }, "当前队列已清空，无需占用注意力。"),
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
    renderInspectorPayloadVNode(activeItem),
    renderReceiptLadderVNode(activeItem),
    h(
      "div",
      { class: "v2-focus-detail__actions" },
      h("button", { type: "button", class: "v2-btn--subtle", "data-action": "open", "data-item-id": activeItem.id }, "[Enter] 展开完整详情"),
      activeItem.category === "now" && activeItem.sessionId
        ? h("button", { type: "button", class: "v2-btn--primary", "data-action": "jump-session", "data-session-id": activeItem.sessionId, "data-item-id": activeItem.id }, "直达原终端现场 ↗")
        : null,
      activeItem.topicId
        ? h("button", { type: "button", class: "v2-btn--ghost", "data-action": "jump-topic", "data-topic-id": activeItem.topicId, "data-origin-item": activeItem.id }, "查看关联专题 →")
        : null,
      activeItem.category === "now" || activeItem.effectState === "unknown"
        ? h("button", { type: "button", class: "v2-btn--ghost", "data-action": "jump-governance", "data-origin-item": activeItem.id }, "前往接管台 →")
        : null,
    ),
  );
}

/** Builds the Focus keyboard triage VNode tree with Now / Inbox / Done attention buckets. */
export function FocusViewVNode(state) {
  const safeState = state && Array.isArray(state.items) ? state : createFocusState([]);
  const activeBucket = FOCUS_BUCKETS.includes(safeState.activeBucket) ? safeState.activeBucket : "now";
  const bucketCounts = { now: 0, inbox: 0, done: 0 };
  for (const item of safeState.items) {
    bucketCounts[item.bucket] = (bucketCounts[item.bucket] || 0) + 1;
  }

  const visibleItems = safeState.items.filter((item) => item.bucket === activeBucket);
  const rawActive = safeState.items[safeState.activeIndex] || null;
  const activeItem = rawActive && rawActive.bucket === activeBucket ? rawActive : visibleItems[0] || null;
  const pendingCount = safeState.items.filter((i) => i.status === "pending").length;
  const submittingSet = new Set(Array.isArray(safeState.pendingIds) ? safeState.pendingIds : []);
  const armed = safeState.armedAction;

  const bucketSwitcher = h(
    "div",
    { class: "v2-bucket-bar", role: "group", "aria-label": "注意力状态切换" },
    FOCUS_BUCKETS.map((bId) => {
      const meta = BUCKET_META[bId];
      const isCurrent = activeBucket === bId;
      return h(
        "button",
        {
          key: bId,
          type: "button",
          class: `v2-bucket-pill${isCurrent ? " is-active" : ""}`,
          "data-action": "switch-focus-bucket",
          "data-bucket": bId,
          "aria-pressed": isCurrent ? "true" : "false",
          title: meta.desc,
        },
        h("span", null, meta.label),
        h("span", { class: "v2-bucket-pill__count", "data-bucket-count": bId }, String(bucketCounts[bId] || 0)),
      );
    }),
  );

  let listContent;
  if (activeBucket === "now") {
    const grouped = { gate: [], now: [], upcoming: [] };
    for (const item of visibleItems) {
      (grouped[item.category] || grouped.gate).push(item);
    }
    listContent = ["gate", "now", "upcoming"].map((category) => {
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
              bucket.map((item) =>
                renderFocusItemVNode(
                  item,
                  activeItem?.id === item.id,
                  submittingSet.has(item.id),
                  armed?.itemId === item.id && armed?.action === "approve",
                ),
              ),
            )
          : h("p", { class: "v2-focus-empty" }, meta.emptyText),
      );
    });
  } else {
    const title = activeBucket === "inbox" ? "Inbox 批量待处理（延后 / 非紧急）" : "Done 已决策与自动归档";
    const emptyText =
      activeBucket === "inbox"
        ? "Inbox 已清空，当前无待批量处理事项。"
        : "暂无近期已归档的决策记录。";
    listContent = [
      h(
        "section",
        { key: activeBucket, class: "v2-focus-section", "data-section": activeBucket },
        h(
          "header",
          { class: "v2-focus-section__head" },
          h("h2", null, title),
          h("span", { class: "v2-focus-section__count", "data-count": String(visibleItems.length) }, String(visibleItems.length)),
        ),
        visibleItems.length > 0
          ? h(
              "ul",
              { class: "v2-focus-list" },
              visibleItems.map((item) =>
                renderFocusItemVNode(
                  item,
                  activeItem?.id === item.id,
                  submittingSet.has(item.id),
                  armed?.itemId === item.id && armed?.action === "approve",
                ),
              ),
            )
          : h("p", { class: "v2-focus-empty" }, emptyText),
      ),
    ];
  }

  return h(
    "div",
    {
      class: "v2-focus-view",
      "data-view": "focus",
      "data-active-bucket": activeBucket,
      "data-pending-count": String(pendingCount),
    },
    h(
      "header",
      { class: "v2-focus-toolbar" },
      h(
        "div",
        { class: "v2-focus-toolbar__title" },
        bucketSwitcher,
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
        " 批准(高危二次) · ",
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
      h("div", { class: "v2-focus-sections" }, listContent),
      h("div", { class: "v2-inspector" }, renderDetailDrawerVNode(safeState) || renderInspectorPreviewVNode(activeItem)),
    ),
  );
}

/** Renders the complete Focus keyboard triage view into a strictly escaped HTML string. */
export function renderFocusView(state) {
  return renderToString(FocusViewVNode(state));
}

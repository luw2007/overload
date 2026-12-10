/**
 * Focus Inspector, Detail Drawer, 4-stage Receipt Ladder, and In-Place Clarify VNodes.
 */
import { formatTimestamp } from "../format.js";
import { h } from "../vendor/preact-lite.js";

export const WHY_OWNER_LABELS = Object.freeze({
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

export function formatExpiryCountdown(expiresAt) {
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

export function renderReceiptLadderVNode(item) {
  if (item.effectState === "unknown") {
    return h(
      "div",
      { class: "v2-focus-unknown-banner", role: "alert", "data-effect-unknown": "true" },
      h("div", null, h("strong", null, "⚠ 投递结果存疑 (unknown)："), "严禁自动重放，请先核查目标现场后选择核验结果："),
      h(
        "div",
        { class: "v2-focus-item__actions" },
        h("button", { type: "button", class: "v2-btn--subtle", "data-action": "check-unknown", "data-verdict": "seen", "data-item-id": item.id, "data-attempt-id": item.unknownAttemptId || "" }, "✓ 核实已生效（归档）"),
        h("button", { type: "button", class: "v2-btn--primary", "data-action": "check-unknown", "data-verdict": "known_unseen", "data-item-id": item.id, "data-attempt-id": item.unknownAttemptId || "" }, "↺ 核实未送达（解锁重试）"),
      ),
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

function renderClarifySectionVNode(item) {
  if (!item || item.bucket === "done" || item.id.startsWith("task:") || item.id.startsWith("upcoming:")) return null;
  const list = Array.isArray(item.clarifications) ? item.clarifications : [];
  return h(
    "div",
    { class: "v2-focus-clarify", "data-component": "focus-clarify" },
    h("div", { class: "v2-focus-clarify__head" }, "💬 原位追问（不废原审批卡 · 24h 保活）"),
    list.length > 0
      ? h(
          "ul",
          { class: "v2-focus-clarify__list" },
          list.map((c) =>
            h(
              "li",
              { key: c.id || c.question },
              h("div", null, h("strong", null, "问："), String(c.question || "")),
              c.answer
                ? h("div", { class: "v2-focus-clarify__ans" }, h("strong", null, "答："), String(c.answer))
                : h("div", { class: "v2-focus-detail__meta" }, "等待答复中（原审批仍可随时拍板）"),
            ),
          ),
        )
      : null,
    h(
      "form",
      { class: "v2-focus-clarify__form", "data-form": "focus-clarify", "data-item-id": item.id },
      h("input", {
        type: "text",
        name: "question",
        placeholder: "有疑问？直接原位追问（不丢失草稿、不作废审批）…",
        required: true,
        autocomplete: "off",
      }),
      h("button", { type: "submit", class: "v2-btn--subtle" }, "追问"),
    ),
  );
}

function renderInspectorLinksVNode(item) {
  return h(
    "div",
    { class: "v2-focus-detail__actions" },
    item.category === "now" && item.sessionId
      ? h("button", { type: "button", class: "v2-btn--primary", "data-action": "jump-session", "data-session-id": item.sessionId, "data-item-id": item.id }, "直达原终端现场 ↗")
      : null,
    item.topicId
      ? h("button", { type: "button", class: "v2-btn--subtle", "data-action": "jump-topic", "data-topic-id": item.topicId, "data-origin-item": item.id }, "查看关联专题 →")
      : null,
    item.category === "now" || item.effectState === "unknown" || item.externalMessageId
      ? h("button", { type: "button", class: "v2-btn--ghost", "data-action": "jump-governance", "data-origin-item": item.id }, "前往接管/撤回台 →")
      : null,
  );
}

export function renderDetailDrawerVNode(state, sectionMeta) {
  if (!state.openedItemId) return null;
  const item = state.items.find((entry) => entry.id === state.openedItemId);
  if (!item) return null;
  const meta = sectionMeta[item.category] || sectionMeta.gate;
  return h(
    "aside",
    { class: "v2-focus-detail", "data-focus-detail": item.id },
    h("header", { class: "v2-focus-detail__head" }, h("h3", null, item.title), h("span", { class: "v2-badge" }, meta.badge)),
    h("p", { class: "v2-focus-detail__body" }, item.detail || item.summary || "无附加详情"),
    renderInspectorPayloadVNode(item),
    renderReceiptLadderVNode(item),
    renderClarifySectionVNode(item),
    renderInspectorLinksVNode(item),
  );
}

export function renderInspectorPreviewVNode(activeItem, sectionMeta) {
  if (!activeItem) {
    return h(
      "aside",
      { class: "v2-focus-detail v2-focus-inspector--empty" },
      h("h3", null, "决策预览"),
      h("p", { class: "v2-empty" }, "当前队列已清空，无需占用注意力。"),
    );
  }
  const meta = sectionMeta[activeItem.category] || sectionMeta.gate;
  return h(
    "aside",
    { class: "v2-focus-detail v2-focus-inspector" },
    h("header", { class: "v2-focus-detail__head" }, h("h3", null, activeItem.title), h("span", { class: "v2-badge" }, meta.badge)),
    h("p", { class: "v2-focus-detail__body" }, activeItem.summary || activeItem.detail || "按 Enter 展开完整决策依据"),
    renderInspectorPayloadVNode(activeItem),
    renderReceiptLadderVNode(activeItem),
    renderClarifySectionVNode(activeItem),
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

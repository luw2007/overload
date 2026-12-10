/**
 * Memory 栏（局部 CAS Patch + 原文预览 + 预冲突提醒 + 双栏版本 Diff + 一键回滚）
 * Preact-lite VDOM renderer + string renderer, zero external deps.
 */

import { formatTimestamp } from "../format.js";
import { escapeHtml, h, renderToString } from "../vendor/preact-lite.js";

export { escapeHtml };

export const MEMORY_PATCH_OPS = Object.freeze([
  "append_bullet",
  "replace_bullet",
  "upsert_section",
]);

export const MEMORY_PATCH_OP_LABELS = Object.freeze({
  append_bullet: "追加条目",
  replace_bullet: "替换已有条目",
  upsert_section: "新增或覆盖章节",
});

export const MEMORY_RESOURCES = Object.freeze([
  "profile",
  "soul",
  "memory",
  "goals",
  "upcoming",
  "topics",
]);

const MEMORY_RESOURCE_LABELS = Object.freeze({
  profile: "Profile 档案",
  soul: "Soul 原则",
  memory: "Memory 记忆",
  goals: "Goals 目标",
  upcoming: "Upcoming 近期",
  topics: "Topics 话题",
});

function defaultDocKeyForResource(resource) {
  return resource === "profile" ? "profile/owner" : `${resource}/default`;
}

function inferResourceFromDocKey(docKey, explicitResource) {
  if (explicitResource && MEMORY_RESOURCES.includes(explicitResource)) return explicitResource;
  const raw = String(docKey || "").trim();
  const slashIdx = raw.indexOf("/");
  if (slashIdx > 0) {
    const prefix = raw.slice(0, slashIdx);
    if (MEMORY_RESOURCES.includes(prefix)) return prefix;
  }
  if (raw === "user" || raw === "profile") return "profile";
  if (MEMORY_RESOURCES.includes(raw)) return raw;
  return "profile";
}

export const MEMORY_REVISION_LIMIT = 20;
const DEFAULT_MAX_BYTES = 16384;
const TEXT_ENCODER = new TextEncoder();

export function utf8ByteLength(text) {
  return TEXT_ENCODER.encode(String(text ?? "")).length;
}

function splitLines(text) {
  const normalized = String(text ?? "").replace(/\r\n/g, "\n");
  return normalized === "" ? [] : normalized.split("\n");
}

/**
 * Computes an aligned side-by-side line diff using LCS.
 * Returns `{ rows, stats: { added, removed, unchanged } }`.
 */
export function computeLineDiff(oldText, newText) {
  const left = splitLines(oldText);
  const right = splitLines(newText);
  const m = left.length;
  const n = right.length;

  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = left[i] === right[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const rawOps = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (left[i] === right[j]) {
      rawOps.push({ type: "equal", leftLineNo: i + 1, leftText: left[i], rightLineNo: j + 1, rightText: right[j] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rawOps.push({ type: "removed", leftLineNo: i + 1, leftText: left[i] });
      i += 1;
    } else {
      rawOps.push({ type: "added", rightLineNo: j + 1, rightText: right[j] });
      j += 1;
    }
  }
  while (i < m) {
    rawOps.push({ type: "removed", leftLineNo: i + 1, leftText: left[i] });
    i += 1;
  }
  while (j < n) {
    rawOps.push({ type: "added", rightLineNo: j + 1, rightText: right[j] });
    j += 1;
  }

  const rows = [];
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  let idx = 0;

  while (idx < rawOps.length) {
    if (rawOps[idx].type === "equal") {
      const op = rawOps[idx];
      rows.push({
        kind: "equal",
        leftLineNo: op.leftLineNo,
        leftText: op.leftText,
        rightLineNo: op.rightLineNo,
        rightText: op.rightText,
      });
      unchanged += 1;
      idx += 1;
      continue;
    }
    const delChunk = [];
    const addChunk = [];
    while (idx < rawOps.length && rawOps[idx].type !== "equal") {
      if (rawOps[idx].type === "removed") delChunk.push(rawOps[idx]);
      else addChunk.push(rawOps[idx]);
      idx += 1;
    }
    const pairLen = Math.max(delChunk.length, addChunk.length);
    for (let k = 0; k < pairLen; k += 1) {
      const d = delChunk[k];
      const a = addChunk[k];
      if (d && a) {
        rows.push({
          kind: "changed",
          leftLineNo: d.leftLineNo,
          leftText: d.leftText,
          rightLineNo: a.rightLineNo,
          rightText: a.rightText,
        });
        removed += 1;
        added += 1;
      } else if (d) {
        rows.push({ kind: "removed", leftLineNo: d.leftLineNo, leftText: d.leftText, rightLineNo: null, rightText: "" });
        removed += 1;
      } else if (a) {
        rows.push({ kind: "added", leftLineNo: null, leftText: "", rightLineNo: a.rightLineNo, rightText: a.rightText });
        added += 1;
      }
    }
  }

  return Object.freeze({
    rows: Object.freeze(rows),
    stats: Object.freeze({ added, removed, unchanged }),
  });
}

function formatRev(rev) {
  const raw = String(rev ?? "1").replace(/^r/i, "");
  return `r${raw}`;
}

function renderDiffTableVNode(diff, leftLabel, rightLabel) {
  if (!diff.rows.length) {
    return h("p", { class: "v2-empty" }, "两个版本内容均为空");
  }
  return h(
    "div",
    {
      class: "v2-diff-wrap",
      "data-diff-view": "side-by-side",
      "data-added": String(diff.stats.added),
      "data-removed": String(diff.stats.removed),
    },
    h("div", { class: "v2-diff-stats" }, `+${diff.stats.added} / -${diff.stats.removed} · 未变 ${diff.stats.unchanged} 行`),
    h(
      "table",
      { class: "v2-diff-table" },
      h(
        "thead",
        null,
        h("tr", null, h("th", { colspan: "2" }, leftLabel), h("th", { colspan: "2" }, rightLabel)),
      ),
      h(
        "tbody",
        null,
        diff.rows.map((row, idx) =>
          h(
            "tr",
            { key: idx, class: `v2-diff-row v2-diff-row--${row.kind}`, "data-diff-kind": row.kind },
            h("td", { class: "v2-diff-ln" }, row.leftLineNo ?? ""),
            h("td", { class: "v2-diff-code v2-diff-code--left" }, row.leftText),
            h("td", { class: "v2-diff-ln" }, row.rightLineNo ?? ""),
            h("td", { class: "v2-diff-code v2-diff-code--right" }, row.rightText),
          ),
        ),
      ),
    ),
  );
}

function renderPreConflictBannerVNode(preConflict) {
  if (!preConflict) return null;
  const revText = preConflict.serverRevision ? formatRev(preConflict.serverRevision) : "最新版";
  const actor = preConflict.actor ? String(preConflict.actor) : "助手";
  const timeHint = preConflict.updatedAt ? `（${formatTimestamp(preConflict.updatedAt)}）` : "";
  return h(
    "div",
    { key: "pre-conflict", class: "v2-pre-conflict-banner", role: "status", "data-pre-conflict": "true" },
    h("span", { title: preConflict.updatedAt }, `⚠ 当前文档已被 ${actor} 更新至 ${revText}${timeHint}，继续提交可能产生版本冲突。`),
    h("button", { type: "button", "data-action": "reload-memory-latest" }, "加载最新版"),
  );
}

function renderConflictBannerVNode(conflict) {
  if (!conflict) return null;
  const conflictDiff =
    conflict.localContent !== undefined && conflict.serverContent !== undefined
      ? renderDiffTableVNode(
          computeLineDiff(conflict.serverContent, conflict.localContent),
          `服务端最新 (${formatRev(conflict.actualRevision)})`,
          `本地草稿 (基于 ${formatRev(conflict.expectedRevision)})`,
        )
      : null;

  return h(
    "section",
    { key: "conflict", class: "v2-cas-conflict", "data-cas-conflict": "true", "data-http-status": "409" },
    h("h3", null, "⚠ 409 版本修订冲突"),
    h(
      "p",
      null,
      "期望修订号 ",
      h("code", null, formatRev(conflict.expectedRevision)),
      "，服务端当前已推进至 ",
      h("code", null, formatRev(conflict.actualRevision)),
      "。请核对下方差异后重新提交修改。",
    ),
    conflict.message ? h("p", { class: "v2-cas-conflict__msg" }, conflict.message) : null,
    conflictDiff,
  );
}

function renderResourceSwitcherVNode(activeResource, activeDocKey, resourcesMap, documents) {
  const resourceButtons = MEMORY_RESOURCES.map((res) => {
    const isActive = res === activeResource;
    const bucket = Array.isArray(resourcesMap?.[res]) ? resourcesMap[res] : null;
    const targetDocKey = bucket?.[0]?.docKey || defaultDocKeyForResource(res);
    return h(
      "button",
      {
        key: res,
        type: "button",
        class: `v2-resource-btn${isActive ? " is-active" : ""}`,
        "data-action": "select-memory-resource",
        "data-resource": res,
        "data-doc-key": targetDocKey,
        "aria-pressed": isActive ? "true" : "false",
      },
      MEMORY_RESOURCE_LABELS[res] || res,
      bucket ? [" ", h("span", { class: "v2-badge" }, String(bucket.length))] : null,
    );
  });

  const activeBucket = Array.isArray(resourcesMap?.[activeResource])
    ? resourcesMap[activeResource]
    : Array.isArray(documents)
      ? documents.filter((d) => d && d.resource === activeResource)
      : [];

  return h(
    "nav",
    {
      key: "resources",
      class: "v2-memory-resources",
      "data-memory-resources": "true",
      "data-active-resource": activeResource,
      "aria-label": "Memory 6 类资源切换",
    },
    h("div", { class: "v2-memory-resource-tabs" }, resourceButtons),
    activeBucket.length > 1
      ? h(
          "div",
          { class: "v2-memory-doc-list", "data-memory-doc-list": "true" },
          activeBucket.map((doc) => {
            const key = String(doc.docKey || `${doc.resource}/${doc.id}`);
            const active = key === activeDocKey;
            return h(
              "button",
              {
                key,
                type: "button",
                class: `v2-doc-btn${active ? " is-active" : ""}`,
                "data-action": "select-memory-doc",
                "data-doc-key": key,
                "aria-pressed": active ? "true" : "false",
              },
              doc.title || key,
            );
          }),
        )
      : null,
  );
}

function renderRawPreviewVNode(content, usedBytes) {
  const lines = splitLines(content);
  return h(
    "section",
    { key: "raw-preview", class: "v2-memory-section", "data-section": "raw-preview" },
    h(
      "details",
      { open: true, class: "v2-memory-raw-preview" },
      h("summary", null, `展开查看当前完整原文（${lines.length} 行 · ${usedBytes} B）`),
      content
        ? h("pre", { class: "v2-memory-raw-content" }, content)
        : h("p", { class: "v2-empty" }, "当前文档内容为空"),
    ),
  );
}

function renderPatchFormVNode(docKey, revision, selectedOp = "append_bullet") {
  return h(
    "form",
    { key: docKey, class: "v2-memory-patch-form", "data-form": "memory-patch", "data-doc-key": docKey },
    h("input", { type: "hidden", name: "expectedRevision", value: String(revision) }),
    h(
      "label",
      null,
      "修改方式",
      h(
        "select",
        { name: "op", "data-field": "patch-op" },
        MEMORY_PATCH_OPS.map((op) =>
          h("option", { key: op, value: op, selected: op === selectedOp }, MEMORY_PATCH_OP_LABELS[op] || op),
        ),
      ),
    ),
    h(
      "label",
      null,
      "目标章节标题",
      h("input", { type: "text", name: "heading", "data-field": "patch-heading", placeholder: "例如：偏好与约束" }),
    ),
    h(
      "label",
      { hidden: selectedOp !== "replace_bullet" },
      "待替换的原条目（仅「替换已有条目」时必填）",
      h("input", { type: "text", name: "oldBullet", "data-field": "patch-old-bullet", placeholder: "填写需要被替换的原条目文本" }),
    ),
    h(
      "label",
      null,
      "写入内容",
      h("textarea", { name: "content", "data-field": "patch-content", rows: "3", placeholder: "输入要追加、替换或写入的记忆内容…" }),
    ),
    h("button", { type: "submit", class: "v2-btn--primary", "data-action": "submit-memory-patch" }, `提交局部修改 (${formatRev(revision)})`),
  );
}

function renderRevisionsListVNode(revisions = [], currentRevision) {
  const capped = revisions.slice(0, MEMORY_REVISION_LIMIT);
  if (capped.length === 0) {
    return h("p", { class: "v2-empty" }, "暂无历史版本快照");
  }
  return h(
    "ol",
    { class: "v2-rev-list", "data-revision-list": "true", "data-revision-count": String(capped.length) },
    capped.map((rev) => {
      const revLabel = formatRev(rev.revision);
      const isCurrent = String(rev.revision) === String(currentRevision);
      return h(
        "li",
        { key: String(rev.revision), class: `v2-rev-item${isCurrent ? " is-current" : ""}`, "data-revision": String(rev.revision) },
        h(
          "div",
          { class: "v2-rev-item__meta" },
          h("strong", { class: "v2-rev-tag" }, revLabel),
          h("span", { class: "v2-rev-actor" }, rev.actor || "system"),
          rev.updatedAt ? h("time", { title: rev.updatedAt }, formatTimestamp(rev.updatedAt)) : null,
          h("span", { class: "v2-rev-bytes" }, `${rev.bytes ?? utf8ByteLength(rev.content)} B`),
        ),
        rev.summary ? h("p", { class: "v2-rev-item__summary" }, rev.summary) : null,
        h(
          "div",
          { class: "v2-rev-item__actions" },
          h("button", { type: "button", "data-action": "diff-revision", "data-revision": String(rev.revision) }, "对比 Diff"),
          h(
            "button",
            {
              type: "button",
              "data-action": "rollback-revision",
              "data-target-revision": String(rev.revision),
              disabled: isCurrent,
            },
            "一键回滚至此版本",
          ),
        ),
      );
    }),
  );
}

/** Builds the Memory CAS patch, raw preview, pre-conflict, UTF-8 meter, diff, and rollback VNode tree. */
export function MemoryViewVNode(state = {}) {
  const docKey = String(state.docKey || "profile/owner");
  const activeResource = inferResourceFromDocKey(docKey, state.resource);
  const revision = state.revision ?? 1;
  const content = String(state.content ?? "");
  const maxBytes = Number(state.maxBytes) > 0 ? Number(state.maxBytes) : DEFAULT_MAX_BYTES;
  const usedBytes = state.bytes ?? utf8ByteLength(content);
  const pct = Math.min(100, Math.round((usedBytes / maxBytes) * 100));
  const meterTone = pct >= 95 ? "danger" : pct >= 80 ? "warning" : "normal";

  const revisions = Array.isArray(state.revisions) ? state.revisions : [];
  const compareBaseText = state.compareBaseText ?? (revisions[1]?.content ?? "");
  const compareTargetText = state.compareTargetText ?? content;
  const compareBaseLabel = state.compareBaseLabel || (revisions[1] ? formatRev(revisions[1].revision) : "基线");
  const compareTargetLabel = state.compareTargetLabel || `当前 (${formatRev(revision)})`;
  const diff = computeLineDiff(compareBaseText, compareTargetText);

  return h(
    "div",
    {
      class: "v2-memory-view",
      "data-view": "memory",
      "data-resource": activeResource,
      "data-doc-key": docKey,
      "data-revision": formatRev(revision),
    },
    h(
      "header",
      { key: "head", class: "v2-memory-head" },
      h("h2", null, "Memory 记忆文档 · ", h("code", null, docKey)),
      docKey.startsWith("topics/") ? h("button", { type: "button", class: "v2-btn--ghost", "data-action": "jump-topic", "data-topic-id": docKey.slice(7) }, "查看专题 →") : null,
      h("span", { class: "v2-rev-badge", "data-current-revision": formatRev(revision) }, formatRev(revision)),
      state.verifiedAt
        ? h(
            "span",
            {
              class: "v2-rev-badge v2-verified-badge",
              "data-verified-at": String(state.verifiedAt),
              title: `已人工验收 · ${state.verifiedBy || "owner"} · ${formatTimestamp(state.verifiedAt)}`,
            },
            `✓ 已人工验收${state.verifiedBy ? ` (${state.verifiedBy})` : ""}`,
          )
        : null,
      h(
        "div",
        {
          class: `v2-utf8-meter v2-utf8-meter--${meterTone}`,
          "data-utf8-bytes": String(usedBytes),
          "data-utf8-max": String(maxBytes),
          "data-utf8-pct": String(pct),
        },
        h("span", null, `UTF-8 占用: ${usedBytes} / ${maxBytes} B (${pct}%)`),
        h("progress", { max: String(maxBytes), value: String(Math.min(usedBytes, maxBytes)) }),
      ),
    ),
    renderResourceSwitcherVNode(activeResource, docKey, state.resources, state.documents),
    renderPreConflictBannerVNode(state.preConflict),
    renderConflictBannerVNode(state.conflict),
    h("div", { class: "v2-memory-layout" },
      h("div", { class: "v2-memory-column" },
        renderRawPreviewVNode(content, usedBytes),
        h("section", { class: "v2-memory-section", "data-section": "diff" },
          h("h3", null, "双栏版本 Diff"), renderDiffTableVNode(diff, compareBaseLabel, compareTargetLabel)),
      ),
      h("div", { class: "v2-memory-column" },
        h("section", { class: "v2-memory-section", "data-section": "patch" },
          h("h3", null, "局部修订"), renderPatchFormVNode(docKey, revision, state.selectedOp)),
        h("section", { class: "v2-memory-section", "data-section": "revisions" },
          h("h3", null, `历史版本（最近 ${MEMORY_REVISION_LIMIT} 个）`), renderRevisionsListVNode(revisions, revision)),
      ),
    ),
  );
}

/** Renders the Memory CAS patch, UTF-8 meter, side-by-side diff, 409 conflict, and 20-revision rollback view. */
export function renderMemoryView(state = {}) {
  return renderToString(MemoryViewVNode(state));
}

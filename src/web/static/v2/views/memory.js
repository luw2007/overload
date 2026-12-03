/**
 * Memory 栏（局部 CAS Patch + 双栏版本 Diff + 一键回滚）
 * Pure zero-build ES Module with built-in escapeHtml (no cross-branch imports).
 */

const HTML_ESCAPE_MAP = Object.freeze({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
});

export function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

export const MEMORY_PATCH_OPS = Object.freeze([
  "append_bullet",
  "replace_bullet",
  "upsert_section",
]);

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

function renderDiffTable(diff, leftLabel, rightLabel) {
  if (!diff.rows.length) {
    return `<p class="v2-empty">两个版本内容均为空</p>`;
  }
  const body = diff.rows
    .map(
      (row) =>
        `<tr class="v2-diff-row v2-diff-row--${escapeHtml(row.kind)}" data-diff-kind="${escapeHtml(row.kind)}">` +
        `<td class="v2-diff-ln">${row.leftLineNo ?? ""}</td>` +
        `<td class="v2-diff-code v2-diff-code--left">${escapeHtml(row.leftText)}</td>` +
        `<td class="v2-diff-ln">${row.rightLineNo ?? ""}</td>` +
        `<td class="v2-diff-code v2-diff-code--right">${escapeHtml(row.rightText)}</td>` +
        `</tr>`,
    )
    .join("");

  return [
    `<div class="v2-diff-wrap" data-diff-view="side-by-side" data-added="${diff.stats.added}" data-removed="${diff.stats.removed}">`,
    `<div class="v2-diff-stats">+${diff.stats.added} / -${diff.stats.removed} · 未变 ${diff.stats.unchanged} 行</div>`,
    `<table class="v2-diff-table"><thead><tr>`,
    `<th colspan="2">${escapeHtml(leftLabel)}</th>`,
    `<th colspan="2">${escapeHtml(rightLabel)}</th>`,
    `</tr></thead><tbody>${body}</tbody></table>`,
    `</div>`,
  ].join("");
}

function renderConflictBanner(conflict) {
  if (!conflict) return "";
  const conflictDiff =
    conflict.localContent !== undefined && conflict.serverContent !== undefined
      ? renderDiffTable(
          computeLineDiff(conflict.serverContent, conflict.localContent),
          `服务端最新 (${formatRev(conflict.actualRevision)})`,
          `本地草稿 (基于 ${formatRev(conflict.expectedRevision)})`,
        )
      : "";
  return [
    `<section class="v2-cas-conflict" data-cas-conflict="true" data-http-status="409">`,
    `<h3>409 CAS 修订号冲突</h3>`,
    `<p>期望修订号 <code>${escapeHtml(formatRev(conflict.expectedRevision))}</code>，服务端当前已推进至 <code>${escapeHtml(formatRev(conflict.actualRevision))}</code>。请核对下方差异后重新提交 Patch。</p>`,
    conflict.message ? `<p class="v2-cas-conflict__msg">${escapeHtml(conflict.message)}</p>` : "",
    conflictDiff,
    `</section>`,
  ].join("");
}

function renderResourceSwitcher(activeResource, activeDocKey, resourcesMap, documents) {
  const resourceButtons = MEMORY_RESOURCES.map((res) => {
    const isActive = res === activeResource;
    const bucket = Array.isArray(resourcesMap?.[res]) ? resourcesMap[res] : null;
    const targetDocKey = bucket?.[0]?.docKey || defaultDocKeyForResource(res);
    const countBadge = bucket ? ` <span class="v2-badge">${bucket.length}</span>` : "";
    return (
      `<button type="button" class="v2-resource-btn${isActive ? " is-active" : ""}" ` +
      `data-action="select-memory-resource" data-resource="${escapeHtml(res)}" ` +
      `data-doc-key="${escapeHtml(targetDocKey)}" aria-pressed="${isActive ? "true" : "false"}">` +
      `${escapeHtml(MEMORY_RESOURCE_LABELS[res] || res)}${countBadge}</button>`
    );
  }).join("");

  const activeBucket = Array.isArray(resourcesMap?.[activeResource])
    ? resourcesMap[activeResource]
    : Array.isArray(documents)
      ? documents.filter((d) => d && d.resource === activeResource)
      : [];

  const docButtons = activeBucket.length > 1
    ? `<div class="v2-memory-doc-list" data-memory-doc-list="true">${activeBucket
        .map((doc) => {
          const key = String(doc.docKey || `${doc.resource}/${doc.id}`);
          const active = key === activeDocKey;
          return (
            `<button type="button" class="v2-doc-btn${active ? " is-active" : ""}" ` +
            `data-action="select-memory-doc" data-doc-key="${escapeHtml(key)}" ` +
            `aria-pressed="${active ? "true" : "false"}">${escapeHtml(doc.title || key)}</button>`
          );
        })
        .join("")}</div>`
    : "";

  return [
    `<nav class="v2-memory-resources" data-memory-resources="true" data-active-resource="${escapeHtml(activeResource)}" aria-label="Memory 6 类资源切换">`,
    `<div class="v2-memory-resource-tabs">${resourceButtons}</div>`,
    docButtons,
    `</nav>`,
  ].join("");
}

function renderPatchForm(docKey, revision, selectedOp = "append_bullet") {
  const opOptions = MEMORY_PATCH_OPS.map((op) => {
    const selected = op === selectedOp ? " selected" : "";
    return `<option value="${escapeHtml(op)}"${selected}>${escapeHtml(op)}</option>`;
  }).join("");
  return [
    `<form class="v2-memory-patch-form" data-form="memory-patch" data-doc-key="${escapeHtml(docKey)}">`,
    `<input type="hidden" name="expectedRevision" value="${escapeHtml(String(revision))}" />`,
    `<label>局部 Patch 算子 <select name="op" data-field="patch-op">${opOptions}</select></label>`,
    `<label>目标章节标题 (heading) <input type="text" name="heading" data-field="patch-heading" placeholder="例如：偏好与约束" /></label>`,
    `<label>原条目内容 (oldBullet，仅 replace_bullet 必填) <input type="text" name="oldBullet" data-field="patch-old-bullet" placeholder="替换旧条目时填写原条目文本" /></label>`,
    `<label>变更内容 (bullet / newBullet / content) <textarea name="content" data-field="patch-content" rows="3" placeholder="输入局部写入内容..."></textarea></label>`,
    `<button type="submit" data-action="submit-memory-patch">提交 CAS Patch (${escapeHtml(formatRev(revision))})</button>`,
    `</form>`,
  ].join("");
}

function renderRevisionsList(revisions = [], currentRevision) {
  const capped = revisions.slice(0, MEMORY_REVISION_LIMIT);
  if (capped.length === 0) {
    return `<p class="v2-empty">暂无历史版本快照</p>`;
  }
  const items = capped
    .map((rev) => {
      const revLabel = formatRev(rev.revision);
      const isCurrent = String(rev.revision) === String(currentRevision);
      return [
        `<li class="v2-rev-item${isCurrent ? " is-current" : ""}" data-revision="${escapeHtml(String(rev.revision))}">`,
        `<div class="v2-rev-item__meta">`,
        `<strong class="v2-rev-tag">${escapeHtml(revLabel)}</strong>`,
        `<span class="v2-rev-actor">${escapeHtml(rev.actor || "system")}</span>`,
        rev.updatedAt ? `<time>${escapeHtml(rev.updatedAt)}</time>` : "",
        `<span class="v2-rev-bytes">${escapeHtml(String(rev.bytes ?? utf8ByteLength(rev.content)))} B</span>`,
        `</div>`,
        rev.summary ? `<p class="v2-rev-item__summary">${escapeHtml(rev.summary)}</p>` : "",
        `<div class="v2-rev-item__actions">`,
        `<button type="button" data-action="diff-revision" data-revision="${escapeHtml(String(rev.revision))}">对比 Diff</button>`,
        `<button type="button" data-action="rollback-revision" data-target-revision="${escapeHtml(String(rev.revision))}"${isCurrent ? " disabled" : ""}>一键回滚至此版本</button>`,
        `</div>`,
        `</li>`,
      ].join("");
    })
    .join("");
  return `<ol class="v2-rev-list" data-revision-list="true" data-revision-count="${capped.length}">${items}</ol>`;
}

/** Renders the Memory CAS patch, UTF-8 meter, side-by-side diff, 409 conflict, and 20-revision rollback view. */
export function renderMemoryView(state = {}) {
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

  return [
    `<div class="v2-memory-view" data-view="memory" data-resource="${escapeHtml(activeResource)}" data-doc-key="${escapeHtml(docKey)}" data-revision="${escapeHtml(formatRev(revision))}">`,
    `<header class="v2-memory-head">`,
    `<h2>Memory 记忆文档 · <code>${escapeHtml(docKey)}</code></h2>`,
    `<span class="v2-rev-badge" data-current-revision="${escapeHtml(formatRev(revision))}">${escapeHtml(formatRev(revision))}</span>`,
    `<div class="v2-utf8-meter v2-utf8-meter--${meterTone}" data-utf8-bytes="${usedBytes}" data-utf8-max="${maxBytes}" data-utf8-pct="${pct}">`,
    `<span>UTF-8 占用: ${usedBytes} / ${maxBytes} B (${pct}%)</span>`,
    `<progress max="${maxBytes}" value="${Math.min(usedBytes, maxBytes)}"></progress>`,
    `</div>`,
    `</header>`,
    renderResourceSwitcher(activeResource, docKey, state.resources, state.documents),
    renderConflictBanner(state.conflict),
    `<section class="v2-memory-section" data-section="patch"><h3>局部 CAS Patch</h3>${renderPatchForm(docKey, revision, state.selectedOp)}</section>`,
    `<section class="v2-memory-section" data-section="diff"><h3>双栏版本 Diff</h3>${renderDiffTable(diff, compareBaseLabel, compareTargetLabel)}</section>`,
    `<section class="v2-memory-section" data-section="revisions"><h3>历史版本（最近 ${MEMORY_REVISION_LIMIT} 个）</h3>${renderRevisionsList(revisions, revision)}</section>`,
    `</div>`,
  ].join("");
}

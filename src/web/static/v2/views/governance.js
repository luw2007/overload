/**
 * Governance 栏（回执撤回台 + 五道注意力熔断器 + 安全 noVNC 接管入口）
 * Pure zero-build ES Module with built-in escapeHtml and strict zero-credential leakage.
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

export const QUIET_HOURS_WINDOW = "22:30–08:30";

const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "password",
  "passwd",
  "pwd",
  "secret",
  "auth",
  "apikey",
  "api_key",
  "key",
  "cookie",
  "credential",
  "credentials",
]);

const DEFAULT_BREAKER_GATES = Object.freeze([
  { id: "gate1_rigid_upcoming_bypass", label: "Gate 1 · 刚性 UPCOMING 直通" },
  { id: "gate2_quiet_hours", label: `Gate 2 · 静默时段 (${QUIET_HOURS_WINDOW})` },
  { id: "gate3_pending_gate_backpressure", label: "Gate 3 · 待批门禁背压" },
  { id: "gate4_daily_budget_interval", label: "Gate 4 · 当日配额与最小间隔" },
  { id: "gate5_dedup_cooldown", label: "Gate 5 · 去重冷却窗口" },
]);

/**
 * Validates and sanitizes a local 127.0.0.1 noVNC handle URL.
 * Rejects non-local hosts and strips userinfo & credential query parameters.
 */
export function sanitizeTakeoverUrl(rawUrl) {
  const input = String(rawUrl ?? "").trim();
  if (!input || input.startsWith("//") || /[\r\n\\]/.test(input)) return null;
  if (input.startsWith("/")) {
    const parsed = new URL(input, "http://127.0.0.1");
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) parsed.searchParams.delete(key);
    }
    const qs = parsed.searchParams.toString();
    return qs ? `${parsed.pathname}?${qs}` : parsed.pathname;
  }
  try {
    const parsed = new URL(input);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return null;
    parsed.username = "";
    parsed.password = "";
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function renderReceiptsSection(receipts = []) {
  if (!Array.isArray(receipts) || receipts.length === 0) {
    return [
      `<section class="v2-gov-section" data-section="receipts">`,
      `<header class="v2-gov-section__head"><h3>外发消息回执撤回台</h3><span class="v2-count-pill">0</span></header>`,
      `<p class="v2-empty">暂无外发消息回执记录</p>`,
      `</section>`,
    ].join("");
  }

  const rows = receipts
    .map((receipt) => {
      const extId = String(receipt?.externalMessageId || receipt?.external_message_id || "");
      const effectState = String(receipt?.effectState || receipt?.effect_state || "sent").toLowerCase();
      const isUnknown = effectState === "unknown";
      const isRecalled = effectState === "recalled";
      const warningHtml = isUnknown
        ? `<div class="v2-alert v2-alert--danger" data-effect-warning="unknown-no-replay">红灯警告：effectState = unknown（外发投递结果未知，严禁自动或手动重放）</div>`
        : "";
      return [
        `<li class="v2-receipt-row${isUnknown ? " is-unknown" : ""}" data-external-message-id="${escapeHtml(extId)}" data-effect-state="${escapeHtml(effectState)}">`,
        `<div class="v2-receipt-row__head">`,
        `<code class="v2-receipt-id">${escapeHtml(extId || "unknown-id")}</code>`,
        `<span class="v2-badge v2-badge--${isUnknown ? "danger" : isRecalled ? "muted" : "ok"}">${escapeHtml(effectState)}</span>`,
        receipt?.channel ? `<span class="v2-badge">${escapeHtml(receipt.channel)}</span>` : "",
        receipt?.sentAt ? `<time>${escapeHtml(receipt.sentAt)}</time>` : "",
        `</div>`,
        receipt?.summary ? `<p class="v2-receipt-row__summary">${escapeHtml(receipt.summary)}</p>` : "",
        warningHtml,
        `<div class="v2-receipt-row__actions">`,
        `<button type="button" data-action="recall-message" data-external-message-id="${escapeHtml(extId)}"${isRecalled || !extId ? " disabled" : ""}>${isRecalled ? "已撤回" : "一键撤回"}</button>`,
        `</div>`,
        `</li>`,
      ].join("");
    })
    .join("");

  return [
    `<section class="v2-gov-section" data-section="receipts">`,
    `<header class="v2-gov-section__head"><h3>外发消息回执撤回台</h3><span class="v2-count-pill">${receipts.length}</span></header>`,
    `<ul class="v2-receipt-list">${rows}</ul>`,
    `</section>`,
  ].join("");
}

function renderBreakerSection(breaker = {}) {
  const quietActive = Boolean(breaker.quietHoursActive);
  const quietWindow = String(breaker.quietWindow || QUIET_HOURS_WINDOW);
  const pendingGates = Number(breaker.pendingGateCount ?? 0);
  const backpressureLimit = Number(breaker.pendingGateLimit ?? 3);
  const dailySent = Number(breaker.dailyElasticSentCount ?? 0);
  const dailyQuota = Number(breaker.dailyQuota ?? 6);
  const tracesById = new Map();
  if (Array.isArray(breaker.gates)) {
    for (const g of breaker.gates) {
      if (g?.gate) tracesById.set(String(g.gate), g);
    }
  }

  const gateRows = DEFAULT_BREAKER_GATES.map((def) => {
    const trace = tracesById.get(def.id);
    let outcome = trace?.outcome || "pass";
    let detail = trace?.detail || "";
    if (!trace) {
      if (def.id === "gate2_quiet_hours") {
        outcome = quietActive ? "defer" : "pass";
        detail = quietActive ? `静默时段生效中 (${quietWindow})` : `非静默时段 (${quietWindow})`;
      } else if (def.id === "gate3_pending_gate_backpressure") {
        outcome = pendingGates >= backpressureLimit ? "defer" : "pass";
        detail = `待批门禁 ${pendingGates} / 阈值 ${backpressureLimit}`;
      } else if (def.id === "gate4_daily_budget_interval") {
        outcome = dailySent >= dailyQuota ? "suppress" : "pass";
        detail = `当日弹性打断 ${dailySent} / 配额 ${dailyQuota}`;
      } else if (def.id === "gate1_rigid_upcoming_bypass") {
        detail = "刚性提醒不受静默与配额阻断";
      } else {
        detail = "去重窗口正常";
      }
    }
    return [
      `<li class="v2-breaker-gate" data-gate-id="${escapeHtml(def.id)}" data-outcome="${escapeHtml(outcome)}">`,
      `<span class="v2-breaker-gate__name">${escapeHtml(def.label)}</span>`,
      `<span class="v2-badge v2-badge--${escapeHtml(outcome)}">${escapeHtml(outcome)}</span>`,
      `<span class="v2-breaker-gate__detail">${escapeHtml(detail)}</span>`,
      `</li>`,
    ].join("");
  }).join("");

  return [
    `<section class="v2-gov-section" data-section="attention-breaker" data-quiet-hours="${escapeHtml(quietWindow)}" data-pending-gates="${pendingGates}" data-daily-quota="${dailySent}/${dailyQuota}">`,
    `<header class="v2-gov-section__head">`,
    `<h3>五道注意力熔断器状态</h3>`,
    `<span class="v2-badge">静默 ${escapeHtml(quietWindow)}</span>`,
    `<span class="v2-badge">背压 ${pendingGates}/${backpressureLimit}</span>`,
    `<span class="v2-badge">配额 ${dailySent}/${dailyQuota}</span>`,
    `</header>`,
    `<ol class="v2-breaker-list">${gateRows}</ol>`,
    `</section>`,
  ].join("");
}

function renderTakeoverSection(sessions = []) {
  if (!Array.isArray(sessions) || sessions.length === 0) {
    return [
      `<section class="v2-gov-section" data-section="takeover">`,
      `<header class="v2-gov-section__head"><h3>127.0.0.1 noVNC 安全接管入口</h3><span class="v2-count-pill">0</span></header>`,
      `<p class="v2-empty">当前无活跃接管会话</p>`,
      `</section>`,
    ].join("");
  }

  // Strictly whitelist non-sensitive fields; never read/render password/token/secret/cookie.
  const items = sessions
    .map((session) => {
      const sessionId = String(session?.sessionHandle || session?.sessionId || session?.id || "session");
      const title = String(session?.title || sessionId);
      const status = String(session?.status || "ready");
      const safeUrl = sanitizeTakeoverUrl(session?.entryUrl || session?.handleUrl || session?.url);
      const handleHtml = safeUrl
        ? `<a class="v2-takeover-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" data-takeover-handle="opaque">${escapeHtml(safeUrl)}</a>`
        : `<span class="v2-alert v2-alert--warning" data-takeover-handle="blocked">非本机 127.0.0.1 句柄已拦截</span>`;
      return [
        `<li class="v2-takeover-row" data-session-id="${escapeHtml(sessionId)}" data-status="${escapeHtml(status)}">`,
        `<div class="v2-takeover-row__head">`,
        `<strong>${escapeHtml(title)}</strong>`,
        `<code class="v2-mono">${escapeHtml(sessionId)}</code>`,
        `<span class="v2-badge">${escapeHtml(status)}</span>`,
        `</div>`,
        `<div class="v2-takeover-row__handle">${handleHtml}</div>`,
        `<div class="v2-takeover-row__actions">`,
        `<button type="button" data-action="release-takeover" data-session-id="${escapeHtml(sessionId)}">释放接管</button>`,
        `</div>`,
        `</li>`,
      ].join("");
    })
    .join("");

  return [
    `<section class="v2-gov-section" data-section="takeover">`,
    `<header class="v2-gov-section__head"><h3>127.0.0.1 noVNC 安全接管入口</h3><span class="v2-count-pill">${sessions.length}</span></header>`,
    `<ul class="v2-takeover-list">${items}</ul>`,
    `</section>`,
  ].join("");
}

function formatPct(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${Math.round(value * 1000) / 10}%`;
}

function formatSeconds(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${Math.round(value * 10) / 10}s`;
}

const DEFAULT_HEALTH_TARGETS = Object.freeze([
  { key: "noiseFoldingRate", label: "同任务过程噪音折叠率", targetText: "≥ 96%", targetValue: 0.96 },
  { key: "feishuInlineClosureRate", label: "飞书原位决策闭环率", targetText: "~85%", targetValue: 0.85 },
  { key: "postApprovalSuccessRate", label: "批准后一次续跑成功率", targetText: "≥ 98%", targetValue: 0.98 },
  { key: "verifiableReceiptRate", label: "外部副作用可验证回执率", targetText: "100%", targetValue: 1.0 },
]);

function renderHealthMetricsSection(metrics) {
  const m = metrics && typeof metrics === "object" ? metrics : {};
  const northStar = m.northStar && typeof m.northStar === "object" ? m.northStar : {};
  const completedCount = Number(northStar.completedTopicsCount ?? 0);
  const interruptCount = Number(northStar.humanInterruptCount ?? 0);
  const autonomyRatio =
    typeof northStar.autonomyRatio === "number" && Number.isFinite(northStar.autonomyRatio)
      ? `${Math.round(northStar.autonomyRatio * 10) / 10}x`
      : "—";
  const medianLatency = formatSeconds(m.medianDecisionLatencySec);
  const zeroWebJump = formatPct(m.feishuZeroWebJumpRate);
  const unknownCount = Number(m.unknownEffectCount ?? 0);
  const recalledCount = Number(m.recalledCount ?? 0);

  const indicators = m.indicators && typeof m.indicators === "object" ? m.indicators : {};
  const rows = DEFAULT_HEALTH_TARGETS.map((def) => {
    const entry = indicators[def.key] && typeof indicators[def.key] === "object" ? indicators[def.key] : {};
    const rate = typeof entry.rate === "number" && Number.isFinite(entry.rate) ? entry.rate : null;
    const widthPct = rate !== null ? Math.max(0, Math.min(100, Math.round(rate * 100))) : 0;
    const met = rate !== null && rate >= def.targetValue;
    const badgeClass = rate === null ? "muted" : met ? "ok" : "warning";
    const statusText = rate === null ? "待采样" : met ? "达标" : "待收敛";
    const detail = entry.detail ? String(entry.detail) : `目标 ${def.targetText}`;
    return [
      `<li class="v2-metric-row" data-metric-key="${escapeHtml(def.key)}" data-met="${rate === null ? "pending" : met ? "true" : "false"}">`,
      `<div class="v2-metric-row__head">`,
      `<span class="v2-metric-row__label">${escapeHtml(def.label)}</span>`,
      `<span class="v2-mono">${escapeHtml(formatPct(rate))} / 目标 ${escapeHtml(def.targetText)}</span>`,
      `<span class="v2-badge v2-badge--${badgeClass}">${escapeHtml(statusText)}</span>`,
      `</div>`,
      `<div class="v2-progress-track" role="progressbar" aria-valuenow="${widthPct}" aria-valuemin="0" aria-valuemax="100">`,
      `<div class="v2-progress-fill" style="width:${widthPct}%"></div>`,
      `</div>`,
      `<div class="v2-metric-row__detail">${escapeHtml(detail)}</div>`,
      `</li>`,
    ].join("");
  }).join("");

  return [
    `<section class="v2-gov-section" data-section="health-metrics" data-spec="P.195">`,
    `<header class="v2-gov-section__head">`,
    `<h3>人机协同健康度仪表盘</h3>`,
    `<span class="v2-badge">北极星 ${escapeHtml(autonomyRatio)}</span>`,
    `<span class="v2-badge">自治产出 ${completedCount} · 人工打断 ${interruptCount}</span>`,
    `<span class="v2-badge">拍板中位时长 ${escapeHtml(medianLatency)} (目标 &lt; 8s)</span>`,
    `<span class="v2-badge">免跳网页 ${escapeHtml(zeroWebJump)}</span>`,
    `<span class="v2-badge">未知回执 ${unknownCount} · 撤回 ${recalledCount}</span>`,
    `</header>`,
    `<ul class="v2-metrics-list">${rows}</ul>`,
    `</section>`,
  ].join("");
}

/** Renders the Governance view: outbound recall table, 5-stage attention breaker, and local noVNC takeover handles. */
export function renderGovernanceView(state = {}) {
  return [
    `<div class="v2-governance-view" data-view="governance">`,
    `<header class="v2-gov-header"><h2>Governance 治理与安全接管台</h2></header>`,
    renderHealthMetricsSection(state.metrics),
    renderReceiptsSection(state.receipts),
    renderBreakerSection(state.breaker),
    renderTakeoverSection(state.takeoverSessions),
    `</div>`,
  ].join("");
}

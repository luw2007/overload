/**
 * Governance 栏（回执撤回台 + 五道注意力熔断器 + 安全 noVNC 内嵌接管入口）
 * Preact-lite VDOM renderer + string renderer with strict zero-credential leakage.
 */

import { formatTimestamp } from "../format.js";
import { escapeHtml, h, renderToString } from "../vendor/preact-lite.js";

export { escapeHtml };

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

const OUTCOME_SYMBOLS = Object.freeze({
  pass: "✓",
  defer: "◷",
  suppress: "✕",
});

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

function renderReceiptsSectionVNode(receipts = []) {
  if (!Array.isArray(receipts) || receipts.length === 0) {
    return h(
      "section",
      { class: "v2-gov-section", "data-section": "receipts" },
      h("header", { class: "v2-gov-section__head" }, h("h3", null, "外发消息回执撤回台"), h("span", { class: "v2-count-pill" }, "0")),
      h("p", { class: "v2-empty" }, "暂无外发消息回执记录"),
    );
  }

  const rows = receipts.map((receipt, idx) => {
    const extId = String(receipt?.externalMessageId || receipt?.external_message_id || "");
    const effectState = String(receipt?.effectState || receipt?.effect_state || "sent").toLowerCase();
    const isUnknown = effectState === "unknown";
    const isRecalled = effectState === "recalled";
    const stateSymbol = isUnknown ? "⚠" : isRecalled ? "↩" : "✓";
    return h(
      "li",
      {
        key: extId || `receipt-${idx}`,
        class: `v2-receipt-row${isUnknown ? " is-unknown" : ""}`,
        "data-external-message-id": extId,
        "data-effect-state": effectState,
      },
      h(
        "div",
        { class: "v2-receipt-row__head" },
        h("code", { class: "v2-receipt-id" }, extId || "unknown-id"),
        h("span", { class: `v2-badge v2-badge--${isUnknown ? "danger" : isRecalled ? "muted" : "ok"}` }, `${stateSymbol} ${effectState}`),
        receipt?.channel ? h("span", { class: "v2-badge" }, receipt.channel) : null,
        receipt?.sentAt ? h("time", { title: receipt.sentAt }, formatTimestamp(receipt.sentAt)) : null,
      ),
      receipt?.summary ? h("p", { class: "v2-receipt-row__summary" }, receipt.summary) : null,
      isUnknown
        ? h(
            "div",
            { class: "v2-alert v2-alert--danger", "data-effect-warning": "unknown-no-replay" },
            "红灯警告：effectState = unknown（外发投递结果未知，严禁自动或手动重放）",
          )
        : null,
      h(
        "div",
        { class: "v2-receipt-row__actions" },
        h(
          "button",
          {
            type: "button",
            class: "v2-btn--danger", "data-action": "recall-message",
            "data-external-message-id": extId,
            disabled: isRecalled || !extId,
          },
          isRecalled ? "已撤回" : "一键撤回",
        ),
      ),
    );
  });

  return h(
    "section",
    { class: "v2-gov-section", "data-section": "receipts" },
    h("header", { class: "v2-gov-section__head" }, h("h3", null, "外发消息回执撤回台"), h("span", { class: "v2-count-pill" }, String(receipts.length))),
    h("ul", { class: "v2-receipt-list" }, rows),
  );
}

function renderBreakerSectionVNode(breaker = {}) {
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
    const sym = OUTCOME_SYMBOLS[outcome] || "●";
    return h(
      "li",
      { key: def.id, class: "v2-breaker-gate", "data-gate-id": def.id, "data-outcome": outcome },
      h("span", { class: "v2-breaker-gate__name" }, def.label),
      h("span", { class: `v2-badge v2-badge--${outcome}` }, `${sym} ${outcome}`),
      h("span", { class: "v2-breaker-gate__detail" }, detail),
    );
  });

  return h(
    "section",
    {
      class: "v2-gov-section",
      "data-section": "attention-breaker",
      "data-quiet-hours": quietWindow,
      "data-pending-gates": String(pendingGates),
      "data-daily-quota": `${dailySent}/${dailyQuota}`,
    },
    h(
      "header",
      { class: "v2-gov-section__head" },
      h("h3", null, "五道注意力熔断器状态"),
      h("span", { class: "v2-badge" }, `静默 ${quietWindow}`),
      h("span", { class: "v2-badge" }, `背压 ${pendingGates}/${backpressureLimit}`),
      h("span", { class: "v2-badge" }, `配额 ${dailySent}/${dailyQuota}`),
    ),
    h("ol", { class: "v2-breaker-list" }, gateRows),
  );
}

function renderTakeoverSectionVNode(sessions = [], expandedTakeoverId = null) {
  if (!Array.isArray(sessions) || sessions.length === 0) {
    return h(
      "section",
      { class: "v2-gov-section", "data-section": "takeover" },
      h("header", { class: "v2-gov-section__head" }, h("h3", null, "127.0.0.1 noVNC 安全接管入口"), h("span", { class: "v2-count-pill" }, "0")),
      h("p", { class: "v2-empty" }, "当前无活跃接管会话"),
    );
  }

  // Strictly whitelist non-sensitive fields; never read/render password/token/secret/cookie.
  const items = sessions.map((session) => {
    const sessionId = String(session?.sessionHandle || session?.sessionId || session?.id || "session");
    const title = String(session?.title || sessionId);
    const status = String(session?.status || "ready");
    const safeUrl = sanitizeTakeoverUrl(session?.entryUrl || session?.handleUrl || session?.url);
    const safeCurrentUrl = session?.currentUrl ? sanitizeTakeoverUrl(session.currentUrl) : null;
    const isExpanded = Boolean(safeUrl && (expandedTakeoverId === sessionId || session?.embedOpen === true));

    return h(
      "li",
      { key: sessionId, class: "v2-takeover-row", "data-session-id": sessionId, "data-status": status },
      h(
        "div",
        { class: "v2-takeover-row__head" },
        title !== sessionId ? h("strong", null, title) : null,
        h("code", { class: "v2-mono" }, sessionId),
        h("span", { class: "v2-badge" }, status),
      ),
      h(
        "div",
        { class: "v2-takeover-row__handle" },
        safeUrl
          ? h(
              "a",
              {
                class: "v2-takeover-link",
                href: safeUrl,
                target: "_blank",
                rel: "noopener noreferrer",
                "data-takeover-handle": "opaque",
              },
              safeUrl,
            )
          : h("span", { class: "v2-alert v2-alert--warning", "data-takeover-handle": "blocked" }, "非本机 127.0.0.1 句柄已拦截"),
      ),
      h(
        "div",
        { class: "v2-takeover-row__actions" },
        safeUrl
          ? h(
              "button",
              { type: "button", "data-action": "toggle-takeover-embed", "data-session-id": sessionId },
              isExpanded ? "收起内嵌 noVNC" : "内嵌打开 noVNC",
            )
          : null,
        h("button", { type: "button", "data-action": "retry-takeover", "data-session-id": sessionId }, "刷新状态"),
        h("button", { type: "button", class: "v2-btn--danger", "data-action": "release-takeover", "data-session-id": sessionId }, "释放接管"),
      ),
      isExpanded
        ? h(
            "div",
            { class: "v2-takeover-embed", "data-takeover-embed": sessionId },
            h(
              "div",
              { class: "v2-takeover-embed__bar" },
              h("span", { class: "v2-mono" }, `当前入口: ${safeCurrentUrl || safeUrl}`),
              h("button", { type: "button", "data-action": "toggle-takeover-embed", "data-session-id": sessionId }, "收起"),
            ),
            h("iframe", {
              class: "v2-takeover-iframe",
              src: safeUrl,
              title: `noVNC 接管画面 - ${title}`,
              referrerpolicy: "no-referrer",
            }),
          )
        : null,
    );
  });

  return h(
    "section",
    { class: "v2-gov-section", "data-section": "takeover" },
    h("header", { class: "v2-gov-section__head" }, h("h3", null, "127.0.0.1 noVNC 安全接管入口"), h("span", { class: "v2-count-pill" }, String(sessions.length))),
    h("ul", { class: "v2-takeover-list" }, items),
  );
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

function renderHealthMetricsSectionVNode(metrics) {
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
    const statusText = rate === null ? "待采样" : met ? "✓ 达标" : "⚠ 待收敛";
    const detail = entry.detail ? String(entry.detail) : `目标 ${def.targetText}`;
    return h(
      "li",
      { key: def.key, class: "v2-metric-row", "data-metric-key": def.key, "data-met": rate === null ? "pending" : met ? "true" : "false" },
      h(
        "div",
        { class: "v2-metric-row__head" },
        h("span", { class: "v2-metric-row__label" }, def.label),
        h("span", { class: "v2-mono" }, `${formatPct(rate)} / 目标 ${def.targetText}`),
        h("span", { class: `v2-badge v2-badge--${badgeClass}` }, statusText),
      ),
      h(
        "div",
        { class: "v2-progress-track", role: "progressbar", "aria-valuenow": String(widthPct), "aria-valuemin": "0", "aria-valuemax": "100" },
        h("div", { class: "v2-progress-fill", style: `width:${widthPct}%` }),
      ),
      h("div", { class: "v2-metric-row__detail" }, detail),
    );
  });

  return h(
    "section",
    { class: "v2-gov-section", "data-section": "health-metrics", "data-spec": "P.195" },
    h(
      "header",
      { class: "v2-gov-section__head" },
      h("h3", null, "人机协同健康度仪表盘"),
    ),
    h("div", { class: "v2-kpis" },
      h("div", { class: "v2-kpi" }, h("span", { class: "v2-kpi__label" }, "北极星自治比"), h("strong", { class: "v2-kpi__value" }, `北极星 ${autonomyRatio}`)),
      h("div", { class: "v2-kpi" }, h("span", { class: "v2-kpi__label" }, "自治 / 打断"), h("strong", { class: "v2-kpi__value" }, `自治产出 ${completedCount} · 人工打断 ${interruptCount}`)),
      h("div", { class: "v2-kpi" }, h("span", { class: "v2-kpi__label" }, "拍板中位 (目标 < 8s)"), h("strong", { class: "v2-kpi__value" }, medianLatency)),
      h("div", { class: "v2-kpi" }, h("span", { class: "v2-kpi__label" }, "免跳网页"), h("strong", { class: "v2-kpi__value" }, zeroWebJump)),
      h("div", { class: "v2-kpi" }, h("span", { class: "v2-kpi__label" }, "未知 / 撤回"), h("strong", { class: "v2-kpi__value" }, `${unknownCount} / ${recalledCount}`)),
    ),
    h("ul", { class: "v2-metrics-list" }, rows),
  );
}

function renderPluginsSectionVNode(plugins = [], pluginBusyIds = [], pluginLastResults = {}) {
  const list = Array.isArray(plugins) ? plugins : [];
  const busySet = new Set(Array.isArray(pluginBusyIds) ? pluginBusyIds : []);
  const enabledCount = list.filter((p) => p?.manifest?.enabled !== false).length;

  const header = h(
    "header",
    { class: "v2-gov-section__head" },
    h("h3", null, "插件与定时任务控制台"),
    h("span", { class: "v2-count-pill" }, `${enabledCount}/${list.length} 启用`),
    h(
      "button",
      { type: "button", class: "v2-btn-inline", "data-action": "refresh-plugins" },
      "刷新状态",
    ),
  );

  if (list.length === 0) {
    return h(
      "section",
      { class: "v2-gov-section", "data-section": "plugins" },
      header,
      h("p", { class: "v2-empty" }, "暂无已安装插件（可将清单放入 ~/.overload/plugins/）"),
    );
  }

  const rows = list.map((entry, idx) => {
    const manifest = entry?.manifest && typeof entry.manifest === "object" ? entry.manifest : {};
    const health = entry?.health && typeof entry.health === "object" ? entry.health : {};
    const sidecar = entry?.sidecar && typeof entry.sidecar === "object" ? entry.sidecar : null;
    const id = String(manifest.id || `plugin-${idx}`);
    const name = String(manifest.name || id);
    const version = manifest.version ? `v${manifest.version}` : "";
    const enabled = manifest.enabled !== false;
    const tasksEnabled = enabled && manifest.tasksEnabled !== false;
    const hasCollector = Boolean(manifest.collector);
    const hasSidecar = Boolean(manifest.sidecar);
    const sidecarRunning = Boolean(sidecar?.running);
    const sidecarUrl = `/plugins/${encodeURIComponent(id)}/sidecar/`;
    const isBusy = busySet.has(id);
    const issues = Array.isArray(health.issues) ? health.issues : [];
    const slots = Array.isArray(health.slots) ? health.slots : [];
    const lastResult = pluginLastResults && typeof pluginLastResults === "object" ? pluginLastResults[id] : null;

    return h(
      "li",
      {
        key: id,
        class: `v2-plugin-row${enabled ? "" : " is-disabled"}`,
        "data-plugin-id": id,
        "data-plugin-enabled": String(enabled),
        "data-plugin-tasks-enabled": String(tasksEnabled),
      },
      h(
        "div",
        { class: "v2-plugin-row__head" },
        h("strong", null, name),
        h("code", { class: "v2-mono" }, id),
        version ? h("span", { class: "v2-badge v2-badge--muted" }, version) : null,
        manifest.category ? h("span", { class: "v2-badge" }, String(manifest.category)) : null,
        h("span", { class: `v2-badge v2-badge--${enabled ? "ok" : "muted"}` }, enabled ? "✓ 插件已启用" : "已停用"),
        hasCollector
          ? h(
              "span",
              { class: `v2-badge v2-badge--${tasksEnabled ? "ok" : "warning"}` },
              tasksEnabled ? "● 定时任务开启" : "❚❚ 定时任务关闭",
            )
          : null,
        hasSidecar
          ? h(
              "span",
              { class: `v2-badge v2-badge--${sidecarRunning ? "ok" : "muted"}` },
              sidecarRunning ? `工作台运行中 :${sidecar.port || ""}` : "工作台休眠",
            )
          : null,
        health.ok === false
          ? h("span", { class: "v2-badge v2-badge--danger" }, `⚠ 异常 (${issues.length})`)
          : null,
      ),
      manifest.description ? h("p", { class: "v2-plugin-row__desc" }, String(manifest.description)) : null,
      slots.length > 0
        ? h(
            "div",
            { class: "v2-plugin-row__meta" },
            h("span", { class: "v2-mono" }, `槽位：${slots.join(" · ")}`),
            manifest.slashCommand?.prefix ? h("span", { class: "v2-mono" }, `指令：/${manifest.slashCommand.prefix}`) : null,
          )
        : null,
      issues.length > 0
        ? h("div", { class: "v2-alert v2-alert--warning" }, `健康检查问题：${issues.join("；")}`)
        : null,
      lastResult
        ? h("p", { class: "v2-plugin-row__result" }, String(lastResult))
        : null,
      h(
        "div",
        { class: "v2-plugin-row__actions" },
        h(
          "button",
          {
            type: "button",
            "data-action": "plugin-toggle",
            "data-plugin-id": id,
            "data-next-enabled": enabled ? "false" : "true",
            disabled: isBusy,
          },
          enabled ? "停用插件（关闭全部能力）" : "启用插件",
        ),
        hasCollector
          ? h(
              "button",
              {
                type: "button",
                "data-action": "plugin-tasks-toggle",
                "data-plugin-id": id,
                "data-next-tasks-enabled": tasksEnabled ? "false" : "true",
                disabled: isBusy || !enabled,
              },
              tasksEnabled ? "一键关闭定时任务" : "一键开启定时任务",
            )
          : null,
        hasCollector
          ? h(
              "button",
              {
                type: "button",
                "data-action": "plugin-run",
                "data-plugin-id": id,
                disabled: isBusy || !enabled,
              },
              isBusy ? "执行中…" : "立即执行一次任务",
            )
          : null,
        hasSidecar && enabled
          ? h(
              "a",
              {
                class: "v2-btn-link",
                href: sidecarUrl,
                target: "_blank",
                rel: "noopener noreferrer",
              },
              "打开插件工作台",
            )
          : null,
        hasSidecar
          ? h(
              "button",
              {
                type: "button",
                "data-action": sidecarRunning ? "plugin-sidecar-stop" : "plugin-sidecar-start",
                "data-plugin-id": id,
                disabled: isBusy || (!sidecarRunning && !enabled),
              },
              sidecarRunning ? "关闭工作台进程" : "启动工作台进程",
            )
          : null,
      ),
    );
  });

  return h(
    "section",
    { class: "v2-gov-section", "data-section": "plugins" },
    header,
    h("ul", { class: "v2-plugin-list" }, rows),
  );
}

/** Builds the Governance VNode tree: plugins control, health metrics, outbound recall, 5-stage breaker, and inline noVNC takeover. */
export function GovernanceViewVNode(state = {}) {
  const filter = state.filter || "all";
  const show = (group) => filter === "all" || filter === group;
  return h(
    "div",
    { class: "v2-governance-view", "data-view": "governance" },
    h(
      "header",
      { class: "v2-gov-header" },
      h("h2", null, "Governance 治理与安全接管台"),
      h("nav", { class: "v2-gov-filters", "aria-label": "治理分组" },
        Object.entries({ all: "全部", plugins: "插件", health: "健康与熔断", sessions: "回执与接管" }).map(([id, label]) =>
          h("button", { key: id, type: "button", "data-action": "filter-governance", "data-filter": id, "aria-pressed": String(filter === id) }, label))),
    ),
    show("health") ? h("div", { class: "v2-health-layout" }, renderHealthMetricsSectionVNode(state.metrics), renderBreakerSectionVNode(state.breaker)) : null,
    show("plugins") ? renderPluginsSectionVNode(state.plugins, state.pluginBusyIds, state.pluginLastResults) : null,
    show("sessions") ? renderReceiptsSectionVNode(state.receipts) : null,
    show("sessions") ? renderTakeoverSectionVNode(state.takeoverSessions, state.expandedTakeoverId ?? null) : null,
  );
}

/** Renders the Governance view: outbound recall table, 5-stage attention breaker, and local noVNC takeover handles. */
export function renderGovernanceView(state = {}) {
  return renderToString(GovernanceViewVNode(state));
}

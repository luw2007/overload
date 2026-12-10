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
  { id: "gate1_rigid_upcoming_bypass", label: "规则 1 · 定时提醒直通" },
  { id: "gate2_quiet_hours", label: `规则 2 · 静默时段 (${QUIET_HOURS_WINDOW})` },
  { id: "gate3_pending_gate_backpressure", label: "规则 3 · 待批审批积压" },
  { id: "gate4_daily_budget_interval", label: "规则 4 · 当日配额与最小间隔" },
  { id: "gate5_dedup_cooldown", label: "规则 5 · 去重冷却窗口" },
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

function renderAskModelConfigVNode(askConfig) {
  if (!askConfig || typeof askConfig !== "object") return null;
  const enabled = askConfig.enabled !== false;
  const model = typeof askConfig.model === "string" ? askConfig.model : "";
  const timeoutMs = Number.isInteger(askConfig.timeoutMs) ? askConfig.timeoutMs : 12000;
  return h(
    "form",
    { class: "v2-fabric-row", "data-form": "ask-config", style: "margin-top:10px;padding-top:10px;border-top:1px solid var(--border-subtle,rgba(128,128,128,.2));display:flex;flex-direction:column;gap:8px" },
    h(
      "div",
      { class: "v2-fabric-row__head" },
      h("strong", null, "CLI Ask 轻量模型（pi）"),
      h("span", { class: `v2-badge v2-badge--${enabled ? "ok" : "muted"}` }, enabled ? "已启用" : "已停用"),
    ),
    h(
      "label",
      { style: "display:flex;align-items:center;gap:6px;font-size:12px" },
      h("input", { type: "checkbox", name: "enabled", checked: enabled }),
      "自然语言自动组装飞书卡片（按钮 / 下拉 / 表单）",
    ),
    h(
      "div",
      { style: "display:flex;gap:6px;flex-wrap:wrap;align-items:center" },
      h("input", {
        type: "text",
        name: "model",
        value: model,
        placeholder: "如 magpie/group/deepseek-v4.1-flash（留空用 pi 默认模型）",
        style: "flex:1;min-width:180px;padding:4px 8px;font-size:12px",
      }),
      h("input", {
        type: "number",
        name: "timeoutMs",
        min: "2000",
        max: "60000",
        step: "1000",
        value: String(timeoutMs),
        title: "模型超时（毫秒）",
        style: "width:84px;padding:4px 6px;font-size:12px",
      }),
      h("button", { type: "submit" }, "保存"),
    ),
    h("div", { class: "v2-fabric-row__sub" }, "持久化到 ~/.overload/config.json（ask.model），环境变量 OVERLOAD_ASK_MODEL 优先级更高"),
  );
}

function renderExecutionFabricSectionVNode(fabric, askConfig = null) {
  if ((!fabric || typeof fabric !== "object") && !askConfig) return null;
  const f = fabric && typeof fabric === "object" ? fabric : {};
  const harnesses = Array.isArray(f.harnesses) ? f.harnesses : [];
  const routing = f.modelRouting && typeof f.modelRouting === "object" ? f.modelRouting : null;
  const workspaces = Array.isArray(f.workspaces) ? f.workspaces : [];
  const liveSessions = Array.isArray(f.liveSessions) ? f.liveSessions : [];

  return h(
    "section",
    { class: "v2-gov-section", "data-section": "execution-fabric" },
    h(
      "header",
      { class: "v2-gov-section__head" },
      h("h3", null, "运行环境（Agent 工具 · 模型与配额 · 本地目录）"),
      h("span", { class: "v2-badge" }, `${harnesses.filter((x) => x.installed).length}/${harnesses.length} Harness 已装`),
      h("span", { class: "v2-badge v2-badge--muted" }, `${workspaces.length} 本地工作区`),
      h("span", { class: "v2-badge v2-badge--muted" }, `${liveSessions.length} 会话`),
    ),
    h(
      "div",
      { class: "v2-fabric-grid" },
      h(
        "div",
        { class: "v2-fabric-card" },
        h("h4", null, "Code Agent / Harness"),
        h(
          "ul",
          { class: "v2-fabric-list" },
          harnesses.map((item) =>
            h(
              "li",
              { key: item.harnessId, class: "v2-fabric-row", "data-harness-id": item.harnessId },
              h(
                "div",
                { class: "v2-fabric-row__head" },
                h("strong", null, item.harnessId),
                h("span", { class: `v2-badge v2-badge--${item.installed ? "ok" : "muted"}` }, item.installed ? "已就绪" : "未安装"),
                item.activeBrokers > 0 ? h("span", { class: "v2-badge" }, `${item.activeBrokers} broker`) : null,
              ),
              h("div", { class: "v2-fabric-row__sub" }, item.defaultToolsPolicy || item.adapterKind),
            ),
          ),
        ),
      ),
      h(
        "div",
        { class: "v2-fabric-card" },
        h("h4", null, "Model 路由与配额账本"),
        routing
          ? [
              h(
                "div",
                { key: "meta", class: "v2-fabric-kpis" },
                h("span", { class: "v2-badge" }, `今日预约 ${routing.dailyReservations ?? 0}`),
                h("span", { class: "v2-badge v2-badge--muted" }, `高配额 ${routing.dailyHighReservations ?? 0}`),
                h(
                  "span",
                  { class: `v2-badge v2-badge--${routing.highLock?.active ? "warning" : "ok"}` },
                  routing.highLock?.active ? `高配额并发锁占用中 (${routing.highLock.runId || "active"})` : "高配额并发锁空闲",
                ),
              ),
              h(
                "ul",
                { key: "tiers", class: "v2-fabric-list" },
                (routing.profiles || []).map((p) =>
                  h(
                    "li",
                    { key: p.tier, class: "v2-fabric-row" },
                    h("strong", null, p.tier),
                    h("span", { class: "v2-mono" }, `${p.provider}/${p.modelId}`),
                    p.requiresHighLock ? h("span", { class: "v2-badge v2-badge--muted" }, "high-lock") : null,
                  ),
                ),
              ),
            ]
          : h("p", { class: "v2-empty" }, "暂无路由账本数据"),
        renderAskModelConfigVNode(askConfig),
      ),
      h(
        "div",
        { class: "v2-fabric-card" },
        h("h4", null, "本地 Worktree 目录"),
        workspaces.length > 0
          ? h(
              "ul",
              { class: "v2-fabric-list" },
              workspaces.slice(0, 8).map((ws) =>
                h(
                  "li",
                  { key: ws.workspaceId, class: "v2-fabric-row", "data-workspace-id": ws.workspaceId },
                  h(
                    "div",
                    { class: "v2-fabric-row__head" },
                    h("span", { class: `v2-badge v2-badge--${ws.liveness === "alive" ? "ok" : ws.liveness === "blocked" ? "warning" : "muted"}` }, ws.liveness),
                    ws.harnessId ? h("span", { class: "v2-badge v2-badge--muted" }, ws.harnessId) : null,
                    ws.terminalApp ? h("span", { class: "v2-mono" }, ws.terminalApp) : null,
                    ws.pid ? h("span", { class: "v2-mono" }, `pid:${ws.pid}`) : null,
                  ),
                  h("div", { class: "v2-fabric-row__sub v2-mono" }, ws.worktreePath),
                ),
              ),
            )
          : h("p", { class: "v2-empty" }, "当前无活跃本地 Worktree"),
      ),
    ),
  );
}

/** Builds the Governance VNode tree: health metrics, outbound recall, 5-stage breaker, execution fabric, and inline noVNC takeover. */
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
        Object.entries({
          all: "全部",
          health: "健康与熔断",
          fabric: "执行底座",
          sessions: "回执与接管",
        }).map(([id, label]) =>
          h("button", { key: id, type: "button", "data-action": "filter-governance", "data-filter": id, "aria-pressed": String(filter === id) }, label)),
        h("button", { type: "button", class: "v2-btn-inline", "data-tab": "plugins" }, "打开 Plugins 平台 →")),
    ),
    show("health") ? h("div", { class: "v2-health-layout" }, renderHealthMetricsSectionVNode(state.metrics), renderBreakerSectionVNode(state.breaker)) : null,
    show("fabric") ? renderExecutionFabricSectionVNode(state.executionFabric, state.askConfig ?? null) : null,
    show("sessions") ? renderReceiptsSectionVNode(state.receipts) : null,
    show("sessions") ? renderTakeoverSectionVNode(state.takeoverSessions, state.expandedTakeoverId ?? null) : null,
  );
}

/** Handles submit on the CLI Ask lightweight model config form in Governance view. */
export function handleAskConfigSubmit(form, { api, showToast, refreshPane, errorText }) {
  if (form?.dataset?.form !== "ask-config") return false;
  const enabled = Boolean(form.elements?.enabled?.checked);
  const model = String(form.elements?.model?.value ?? "").trim();
  const timeoutMs = Number(form.elements?.timeoutMs?.value || 12000);
  api
    .saveAskConfig({ enabled, model, ...(Number.isInteger(timeoutMs) ? { timeoutMs } : {}) })
    .then(() => {
      showToast("已保存 CLI Ask 模型配置", { tone: "ok" });
      return refreshPane("governance");
    })
    .catch((err) => showToast(`保存配置失败：${errorText(err, "请求异常")}`));
  return true;
}

/** Renders the Governance view: outbound recall table, 5-stage attention breaker, and local noVNC takeover handles. */
export function renderGovernanceView(state = {}) {
  return renderToString(GovernanceViewVNode(state));
}

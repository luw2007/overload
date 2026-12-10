/**
 * 四栏精悍壳路由 (Focus / Topics / Memory / Governance)
 * Preact-lite VDOM components + string renderers, `/auth/exchange` ?focus=... deep-link resolver,
 * unified top Toast bar, cross-pane selection chip tray (16-char label cap, max 8),
 * and upgraded ⌘K / Ctrl+K fuzzy Command Palette with keyboard navigation.
 */
import { escapeHtml, h, rawHtml, renderToString } from "./vendor/preact-lite.js";

export { escapeHtml };

/** 5 workbench tabs: Focus, Topics, Memory, Governance, and unified Plugins platform. */
export const WORKBENCH_TABS = Object.freeze(["focus", "topics", "memory", "governance", "plugins"]);
export const MAX_SELECTION_CHIPS = 8;
export const CHIP_LABEL_MAX_CHARS = 16;

export const WORKBENCH_TAB_META = Object.freeze({
  focus: Object.freeze({ id: "focus", label: "Focus", subtitle: "Now · Inbox · Done 注意力队列", tier: "primary" }),
  topics: Object.freeze({ id: "topics", label: "Topics", subtitle: "工作现场 · 专题·任务·会话", tier: "secondary" }),
  memory: Object.freeze({ id: "memory", label: "Memory", subtitle: "版本对比与回滚", tier: "secondary" }),
  governance: Object.freeze({ id: "governance", label: "Governance", subtitle: "撤回·熔断·接管", tier: "secondary" }),
  plugins: Object.freeze({ id: "plugins", label: "Plugins", subtitle: "页面·进程·任务·配置", tier: "secondary" }),
});

const SSE_STATUS_SYMBOLS = Object.freeze({
  connected: "●",
  connecting: "◌",
  locked: "⊘",
  reconnecting: "⚠",
});

const FOCUS_ALIASES = Object.freeze({
  focus: "focus",
  gate: "focus",
  gates: "focus",
  approval: "focus",
  now: "focus",
  inbox: "focus",
  done: "focus",
  upcoming: "focus",
  topics: "topics",
  topic: "topics",
  work: "topics",
  works: "topics",
  tasks: "topics",
  conversations: "topics",
  sessions: "topics",
  evidence: "topics",
  memory: "memory",
  revisions: "memory",
  diff: "memory",
  rollback: "memory",
  governance: "governance",
  gov: "governance",
  recall: "governance",
  receipts: "governance",
  breaker: "governance",
  takeover: "governance",
  novnc: "governance",
  plugins: "plugins",
  plugin: "plugins",
});

function truncateLabel(text, maxChars = CHIP_LABEL_MAX_CHARS) {
  const cleaned = String(text ?? "").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

function extractQueryParams(searchOrHash) {
  const raw = String(searchOrHash ?? "").trim();
  if (!raw) return new URLSearchParams();
  const qIndex = raw.indexOf("?");
  if (qIndex >= 0) {
    const queryPart = raw.slice(qIndex + 1).split("#")[0];
    return new URLSearchParams(queryPart);
  }
  const stripped = raw.replace(/^#/, "");
  if (stripped.includes("=")) return new URLSearchParams(stripped);
  return new URLSearchParams(`focus=${encodeURIComponent(stripped)}`);
}

/**
 * Resolves `/auth/exchange` redirect `?focus=...` (or hash) into one of the 4 workbench tabs.
 * Supports formats like `?focus=memory`, `?focus=topics:topic-42`, `?focus=governance&target=om_1`.
 */
export function resolveDeepLinkFocus(searchOrHash) {
  const params = extractQueryParams(searchOrHash);
  const rawFocus = String(params.get("focus") || "").trim();
  const explicitTarget = String(params.get("target") || params.get("id") || "").trim();

  if (!rawFocus) {
    return Object.freeze({ tab: "focus", targetId: explicitTarget || null, rawFocus: "", matched: false });
  }

  const colonIdx = rawFocus.indexOf(":");
  const slashIdx = rawFocus.indexOf("/");
  const sepIdx =
    colonIdx >= 0 && slashIdx >= 0 ? Math.min(colonIdx, slashIdx) : Math.max(colonIdx, slashIdx);

  const head = (sepIdx >= 0 ? rawFocus.slice(0, sepIdx) : rawFocus).trim().toLowerCase();
  const tail = (sepIdx >= 0 ? rawFocus.slice(sepIdx + 1) : "").trim();

  const resolvedTab = FOCUS_ALIASES[head];
  if (resolvedTab) {
    return Object.freeze({
      tab: resolvedTab,
      targetId: tail || explicitTarget || null,
      rawFocus,
      matched: true,
    });
  }

  // Fallback: unknown focus token stays on Focus tab and preserves token as targetId.
  return Object.freeze({
    tab: "focus",
    targetId: explicitTarget || rawFocus,
    rawFocus,
    matched: false,
  });
}

function normalizeTab(candidate) {
  const key = String(candidate || "").trim().toLowerCase();
  return WORKBENCH_TABS.includes(key) ? key : "focus";
}

/** Fuzzy match score: exact substring ranks higher than ordered subsequence; -1 means no match. */
function fuzzyScore(text, query) {
  if (!query) return 1;
  const hay = String(text || "").toLowerCase();
  const needle = String(query).toLowerCase();
  const directIdx = hay.indexOf(needle);
  if (directIdx >= 0) return 100 - Math.min(directIdx, 50);
  let qi = 0;
  let gapPenalty = 0;
  let lastMatch = -1;
  for (let i = 0; i < hay.length && qi < needle.length; i += 1) {
    if (hay[i] === needle[qi]) {
      if (lastMatch >= 0) gapPenalty += i - lastMatch - 1;
      lastMatch = i;
      qi += 1;
    }
  }
  if (qi < needle.length) return -1;
  return Math.max(1, 50 - gapPenalty);
}

/** Builds the filtered, ranked command list for ⌘K Command Palette. */
export function getPaletteCommands(state) {
  const query = String(state?.paletteQuery || "").trim().toLowerCase();
  const sources = state?.paletteSources || {};
  const baseCommands = [
    ...WORKBENCH_TABS.map((tabId) => ({
      id: `tab:${tabId}`,
      group: "导航",
      action: "palette-go-tab",
      tab: tabId,
      label: `切换到 ${WORKBENCH_TAB_META[tabId].label} (${WORKBENCH_TAB_META[tabId].subtitle})`,
      searchText: `${tabId} ${WORKBENCH_TAB_META[tabId].label} ${WORKBENCH_TAB_META[tabId].subtitle}`,
    })),
    ...(Array.isArray(sources.topics) ? sources.topics : []).map((t) => ({
      id: `topic:${t.id}`,
      group: t.archived || t.allowAgentWrites === false ? "专题 · 只读" : "专题",
      action: "palette-go-topic",
      tab: "topics",
      targetId: String(t.id),
      label: `${t.archived || t.allowAgentWrites === false ? "○" : "●"} ${String(t.title || t.id)}`,
      searchText: `topic ${t.id} ${t.title || ""} ${t.summary || ""}`,
    })),
    ...(Array.isArray(sources.focusItems) ? sources.focusItems : [])
      .filter((item) => item && item.status === "pending")
      .map((item) => ({
        id: `focus:${item.id}`,
        group: "待决事项",
        action: "palette-go-focus",
        tab: "focus",
        targetId: String(item.id),
        label: `● ${String(item.title || item.id)}`,
        searchText: `focus ${item.id} ${item.title || ""} ${item.summary || ""}`,
      })),
    ...(Array.isArray(sources.memoryDocs) ? sources.memoryDocs : []).map((doc) => {
      const key = String(doc.docKey || `${doc.resource}/${doc.id}`);
      return {
        id: `memory:${key}`,
        group: "记忆文档",
        action: "palette-go-memory",
        tab: "memory",
        targetId: key,
        label: `${String(doc.title || key)} (${key})`,
        searchText: `memory ${key} ${doc.title || ""} ${doc.resource || ""}`,
      };
    }),
    {
      id: "plugins:center",
      group: "插件",
      action: "palette-go-plugins",
      tab: "plugins",
      label: "打开 Plugins 统一插件平台（页面·进程·任务·配置）",
      searchText: "plugins plugin config settings pages processes tasks 插件 展示 配置 股票 量化",
    },
    ...(Array.isArray(sources.plugins) ? sources.plugins : []).map((entry) => {
      const m = entry?.manifest || {};
      const pid = String(m.id || "");
      return {
        id: `plugin:${pid}`,
        group: m.enabled === false ? "插件 · 已停用" : "插件 · 工作台",
        action: "palette-go-plugins",
        tab: "plugins",
        targetId: pid,
        label: `${m.enabled === false ? "○" : "●"} ${String(m.name || pid)} (${pid})`,
        searchText: `plugin ${pid} ${m.name || ""} ${m.category || ""} ${(m.keywords || []).join(" ")}`,
      };
    }),
    {
      id: "capture",
      group: "快捷操作",
      action: "capture-selection-chip",
      label: "捕获当前选区为 <mention> 芯片",
      searchText: "capture selection chip mention 捕获选区",
    },
    {
      id: "compose",
      group: "快捷操作",
      action: "compose-chips",
      label: "组合发送已选 <mention> 芯片",
      searchText: "compose chips send 组合发送",
    },
    {
      id: "clear",
      group: "快捷操作",
      action: "clear-chips",
      label: "清空选区芯片托盘",
      searchText: "clear chips 清空芯片",
    },
  ];

  if (!query) return baseCommands;
  return baseCommands
    .map((cmd) => ({ cmd, score: fuzzyScore(`${cmd.label} ${cmd.searchText}`, query) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.cmd);
}

/** Creates an immutable 4-tab workbench shell state. */
export function createWorkbenchShellState(initialTabOrLink = "focus", options = {}) {
  const raw = String(initialTabOrLink ?? "focus").trim();
  const isLink = raw.includes("?") || raw.includes("#") || raw.includes("=") || raw.includes(":");
  const deepLink = isLink ? resolveDeepLinkFocus(raw) : null;
  const activeTab = deepLink ? deepLink.tab : normalizeTab(raw);
  const activeTargetId = options.activeTargetId ?? deepLink?.targetId ?? null;

  return Object.freeze({
    tabs: WORKBENCH_TABS,
    activeTab,
    activeTargetId,
    chips: Object.freeze(Array.isArray(options.chips) ? [...options.chips] : []),
    badges: Object.freeze({ ...(options.badges || {}) }),
    sseStatus: String(options.sseStatus || "connected"),
    authRequired: Boolean(options.authRequired),
    authError: options.authError ? String(options.authError) : null,
    paletteOpen: Boolean(options.paletteOpen),
    paletteQuery: String(options.paletteQuery || ""),
    paletteSelectedIndex: Number.isInteger(options.paletteSelectedIndex) ? Math.max(0, options.paletteSelectedIndex) : 0,
    paletteSources: options.paletteSources ? Object.freeze({ ...options.paletteSources }) : Object.freeze({}),
    toast: options.toast ? Object.freeze({ ...options.toast }) : null,
    returnOrigin: options.returnOrigin ? Object.freeze({ ...options.returnOrigin }) : null,
  });
}

/** VNode for the unified top Toast bar. */
export function ToastBarVNode(toast) {
  if (!toast || !toast.message) return null;
  const tone = toast.tone === "ok" || toast.tone === "warn" ? toast.tone : "error";
  const symbol = tone === "ok" ? "✓" : tone === "warn" ? "⚠" : "✕";
  return h(
    "div",
    { class: "v2-toast-bar", "data-component": "toast-bar" },
    h(
      "div",
      { class: `v2-toast v2-toast--${tone}`, role: "alert", "data-toast-tone": tone },
      h("span", { class: "v2-toast__message" }, `${symbol} ${String(toast.message)}`),
      h(
        "div",
        { class: "v2-toast__actions" },
        toast.canRetry
          ? h("button", { type: "button", "data-action": "retry-toast" }, "重试")
          : null,
        h("button", { type: "button", "data-action": "dismiss-toast", "aria-label": "关闭提示" }, "关闭"),
      ),
    ),
  );
}

/** VNode for the top cross-pane <mention> selection chip tray. */
export function SelectionChipTrayVNode(chips = []) {
  const safeChips = Array.isArray(chips) ? chips : [];
  if (safeChips.length === 0) {
    return h(
      "div",
      {
        class: "v2-chip-tray v2-chip-tray--empty",
        "data-component": "selection-chip-tray",
        "data-chip-count": "0",
      },
    );
  }

  const pills = safeChips.map((chip) => {
    const id = String(chip?.id || "chip");
    const label = truncateLabel(String(chip?.label || id), CHIP_LABEL_MAX_CHARS);
    const text = String(chip?.text || "");
    const kind = String(chip?.kind || "snippet");
    return h(
      "span",
      {
        key: id,
        class: "v2-chip-pill",
        "data-chip-id": id,
        "data-chip-kind": kind,
        title: text || String(chip?.label || id),
      },
      h("span", { class: "v2-chip-pill__label" }, label),
      text ? h("span", { class: "v2-chip-pill__text" }, truncateLabel(text, 32)) : null,
      h(
        "button",
        {
          type: "button",
          class: "v2-chip-pill__remove",
          "data-action": "remove-chip",
          "data-chip-id": id,
          "aria-label": "移除芯片",
        },
        "×",
      ),
    );
  });

  return h(
    "div",
    {
      class: "v2-chip-tray",
      "data-component": "selection-chip-tray",
      "data-chip-count": String(safeChips.length),
    },
    h("div", { class: "v2-chip-tray__list" }, pills),
    h(
      "div",
      { class: "v2-chip-tray__actions" },
      h("button", { type: "button", "data-action": "compose-chips" }, `组合发送 (${safeChips.length}/${MAX_SELECTION_CHIPS})`),
      h("button", { type: "button", "data-action": "clear-chips" }, "清空"),
    ),
  );
}

/** Renders the top cross-pane <mention> selection chip tray to an escaped HTML string. */
export function renderSelectionChipTray(chips = []) {
  return renderToString(SelectionChipTrayVNode(chips));
}

/** VNode for the ⌘K / Ctrl+K Command Palette overlay. */
export function CommandPaletteVNode(state) {
  if (!state?.paletteOpen) return null;
  const commands = getPaletteCommands(state);
  const selectedIdx = commands.length > 0
    ? Math.min(Math.max(0, state.paletteSelectedIndex || 0), commands.length - 1)
    : -1;

  const listItems = commands.length > 0
    ? commands.map((cmd, idx) => {
        const isSelected = idx === selectedIdx;
        return h(
          "li",
          {
            key: cmd.id,
            class: `v2-palette-item${isSelected ? " is-selected" : ""}`,
            "aria-selected": isSelected ? "true" : "false",
          },
          h(
            "button",
            {
              type: "button",
              "data-action": cmd.action,
              "data-palette-tab": cmd.tab || null,
              "data-palette-target": cmd.targetId || null,
              "data-palette-index": String(idx),
            },
            h("span", null, cmd.label),
            cmd.group ? h("span", { class: "v2-palette-item__group" }, cmd.group) : null,
          ),
        );
      })
    : [h("li", { key: "empty", class: "v2-palette-empty" }, "无匹配命令")];

  return h(
    "div",
    {
      class: "v2-command-palette",
      "data-component": "command-palette",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": "Command Palette",
    },
    h(
      "div",
      { class: "v2-command-palette__panel" },
      h(
        "div",
        { class: "v2-command-palette__head" },
        h("input", {
          type: "search",
          class: "v2-command-palette__input",
          "data-field": "palette-query",
          value: state.paletteQuery || "",
          placeholder: "搜索专题、待决事项、记忆文档或命令（↑/↓ 选择，Enter 执行，Esc 关闭）…",
          autofocus: true,
        }),
        h("button", { type: "button", "data-action": "close-palette", "aria-label": "关闭" }, "Esc"),
      ),
      h("ul", { class: "v2-command-palette__list", role: "listbox" }, listItems),
    ),
  );
}

/** Renders the ⌘K / Ctrl+K Command Palette overlay to an escaped HTML string. */
export function renderCommandPalette(state) {
  return renderToString(CommandPaletteVNode(state));
}

export function AuthGateVNode(state) {
  return h("section", { class: "v2-auth-gate", "data-component": "auth-gate" },
    h("h2", null, "需要操作员身份验证"),
    h("p", null, "运行 ", h("code", null, "cat ~/.overload/web.token"), " 获取凭证，或使用飞书 /manager 链接进入。"),
    h("form", { class: "v2-auth-gate__form", "data-form": "operator-auth", method: "post", novalidate: true },
      h("input", { type: "password", name: "token", "data-field": "operator-token", autocomplete: "off",
        required: true, "aria-label": "操作员凭证", placeholder: "输入 ~/.overload/web.token 凭证" }),
      h("button", { type: "submit", class: "v2-btn--primary", "data-action": "submit-auth" }, "解锁工作台")),
    state?.authError && h("p", { role: "alert", class: "v2-auth-gate__error", "data-auth-error": "true" }, state.authError));
}

/** VNode for Persona-style drill-down return bar so jumping from Focus to Topics/Governance preserves context. */
export function DrilldownReturnBarVNode(returnOrigin, activeTab) {
  if (!returnOrigin || !returnOrigin.tab || returnOrigin.tab === activeTab) return null;
  const label = String(returnOrigin.label || "返回来源视图");
  const hint = returnOrigin.title ? `：${truncateLabel(returnOrigin.title, 28)}` : "";
  return h(
    "div",
    { class: "v2-drilldown-bar", "data-component": "drilldown-return" },
    h(
      "button",
      {
        type: "button",
        class: "v2-btn--subtle v2-drilldown-bar__btn",
        "data-action": "return-origin",
      },
      `← ${label}${hint}`,
    ),
    h(
      "button",
      {
        type: "button",
        class: "v2-btn--ghost v2-drilldown-bar__dismiss",
        "data-action": "dismiss-return-origin",
        "aria-label": "关闭返回条",
      },
      "×",
    ),
  );
}

/** VNode for the Workbench Shell wrapping the active pane VNode or HTML string. */
export function WorkbenchShellVNode(state, activeContent = "") {
  const safeState =
    state && WORKBENCH_TABS.includes(state.activeTab) ? state : createWorkbenchShellState("focus");

  const renderTabButton = (tabId) => {
    const meta = WORKBENCH_TAB_META[tabId];
    const isActive = safeState.activeTab === tabId;
    const badgeCount = safeState.badges?.[tabId];
    const tierClass = meta.tier === "primary" ? " v2-shell-tab--primary" : " v2-shell-tab--secondary";
    return h(
      "button",
      {
        key: tabId,
        type: "button",
        role: "tab",
        class: `v2-shell-tab${tierClass}${isActive ? " is-active" : ""}`,
        "data-nav-tier": meta.tier || "secondary",
        "data-tab": tabId,
        "aria-selected": isActive ? "true" : "false",
      },
      h("span", { class: "v2-shell-tab__label" }, meta.label),
      typeof badgeCount === "number" && badgeCount > 0
        ? h("span", { class: "v2-tab-badge", "data-tab-badge": tabId }, String(badgeCount))
        : null,
    );
  };

  const primaryTabs = WORKBENCH_TABS.filter((id) => WORKBENCH_TAB_META[id]?.tier === "primary").map(renderTabButton);
  const secondaryTabs = WORKBENCH_TABS.filter((id) => WORKBENCH_TAB_META[id]?.tier !== "primary").map(renderTabButton);

  const sseSymbol = SSE_STATUS_SYMBOLS[safeState.sseStatus] || "●";
  const mainChild =
    typeof activeContent === "string"
      ? rawHtml(activeContent)
      : activeContent;

  return h(
    "div",
    {
      class: "v2-workbench-shell",
      "data-view": "workbench-shell",
      "data-tab-count": String(WORKBENCH_TABS.length),
      "data-active-tab": safeState.activeTab,
      "data-active-target-id": safeState.activeTargetId || null,
    },
    h(
      "header",
      { class: "v2-shell-header" },
      h("div", { class: "v2-shell-brand" }, "Overload"),
      h(
        "nav",
        { class: "v2-shell-nav", role: "tablist", "aria-label": "Workbench Views" },
        h("div", { class: "v2-shell-nav__primary", "data-nav-group": "attention" }, primaryTabs),
        h("span", { class: "v2-shell-nav__divider", "aria-hidden": "true" }),
        h("div", { class: "v2-shell-nav__secondary", "data-nav-group": "tools" }, secondaryTabs),
      ),
      h("button", { type: "button", class: "v2-btn--ghost v2-theme-toggle", "data-action": "toggle-theme", title: "切换明暗主题", "aria-label": "切换明暗主题" }, "◐"),
      h(
        "button",
        {
          type: "button",
          class: "v2-palette-trigger",
          disabled: safeState.authRequired,
          "data-action": "toggle-palette",
          title: "Command Palette (⌘K / Ctrl+K)",
        },
        h("kbd", null, "⌘K"),
      ),
      h(
        "div",
        { class: "v2-shell-status", "data-sse-status": safeState.sseStatus },
        `${sseSymbol} SSE: ${safeState.sseStatus}`,
      ),
    ),
    ToastBarVNode(safeState.toast),
    !safeState.authRequired && DrilldownReturnBarVNode(safeState.returnOrigin, safeState.activeTab),
    !safeState.authRequired && SelectionChipTrayVNode(safeState.chips),
    h(
      "main",
      { class: "v2-shell-main", "data-pane-host": safeState.activeTab },
      safeState.authRequired ? AuthGateVNode(safeState) : mainChild,
    ),
    CommandPaletteVNode(safeState),
  );
}

/** Renders the 4-tab Workbench Shell wrapping the active pane HTML content. */
export function renderWorkbenchShell(state, activeContentHtml = "") {
  return renderToString(WorkbenchShellVNode(state, activeContentHtml));
}

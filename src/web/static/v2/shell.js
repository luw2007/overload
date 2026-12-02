/**
 * 四栏精悍壳路由 (Focus / Topics / Memory / Governance)
 * Replaces the legacy 9-tab layout with strictly 4 focused workbench tabs,
 * `/auth/exchange` ?focus=... deep-link resolver, and top selection chip tray.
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

/** Strictly 4 workbench tabs replacing the legacy 9-tab layout. */
export const WORKBENCH_TABS = Object.freeze(["focus", "topics", "memory", "governance"]);

export const WORKBENCH_TAB_META = Object.freeze({
  focus: Object.freeze({ id: "focus", label: "Focus", subtitle: "键盘批处理" }),
  topics: Object.freeze({ id: "topics", label: "Topics", subtitle: "三栏专题现场" }),
  memory: Object.freeze({ id: "memory", label: "Memory", subtitle: "CAS Diff 与回滚" }),
  governance: Object.freeze({ id: "governance", label: "Governance", subtitle: "撤回·熔断·接管" }),
});

const FOCUS_ALIASES = Object.freeze({
  focus: "focus",
  gate: "focus",
  gates: "focus",
  approval: "focus",
  now: "focus",
  upcoming: "focus",
  topics: "topics",
  topic: "topics",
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
});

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
    paletteOpen: Boolean(options.paletteOpen),
    paletteQuery: String(options.paletteQuery || ""),
  });
}

/** Renders the top cross-pane <mention> selection chip tray. */
export function renderSelectionChipTray(chips = []) {
  const safeChips = Array.isArray(chips) ? chips : [];
  if (safeChips.length === 0) {
    return [
      `<div class="v2-chip-tray v2-chip-tray--empty" data-component="selection-chip-tray" data-chip-count="0">`,
      `<span class="v2-chip-tray__hint">选区芯片托盘：在任意栏位选中内容即可捕获 &lt;mention&gt; 芯片</span>`,
      `</div>`,
    ].join("");
  }

  const pills = safeChips
    .map((chip) => {
      const id = String(chip?.id || "chip");
      const label = String(chip?.label || id);
      const text = String(chip?.text || "");
      const kind = String(chip?.kind || "snippet");
      return [
        `<span class="v2-chip-pill" data-chip-id="${escapeHtml(id)}" data-chip-kind="${escapeHtml(kind)}" title="${escapeHtml(text)}">`,
        `<span class="v2-chip-pill__label">${escapeHtml(label)}</span>`,
        text ? `<span class="v2-chip-pill__text">${escapeHtml(text.slice(0, 48))}</span>` : "",
        `<button type="button" class="v2-chip-pill__remove" data-action="remove-chip" data-chip-id="${escapeHtml(id)}" aria-label="移除芯片">×</button>`,
        `</span>`,
      ].join("");
    })
    .join("");

  return [
    `<div class="v2-chip-tray" data-component="selection-chip-tray" data-chip-count="${safeChips.length}">`,
    `<div class="v2-chip-tray__list">${pills}</div>`,
    `<div class="v2-chip-tray__actions">`,
    `<button type="button" data-action="compose-chips">组合发送 (${safeChips.length})</button>`,
    `<button type="button" data-action="clear-chips">清空</button>`,
    `</div>`,
    `</div>`,
  ].join("");
}

/** Renders the ⌘K / Ctrl+K Command Palette overlay when open. */
export function renderCommandPalette(state) {
  if (!state?.paletteOpen) return "";
  const query = String(state.paletteQuery || "").trim().toLowerCase();
  const commands = [
    ...WORKBENCH_TABS.map((tabId) => ({
      id: `tab:${tabId}`,
      action: "palette-go-tab",
      tab: tabId,
      label: `切换到 ${WORKBENCH_TAB_META[tabId].label} (${WORKBENCH_TAB_META[tabId].subtitle})`,
    })),
    { id: "capture", action: "capture-selection-chip", label: "捕获当前选区为 <mention> 芯片" },
    { id: "compose", action: "compose-chips", label: "组合发送已选 <mention> 芯片" },
    { id: "clear", action: "clear-chips", label: "清空选区芯片托盘" },
  ].filter((cmd) => !query || cmd.label.toLowerCase().includes(query) || cmd.id.includes(query));

  const itemsHtml = commands.length > 0
    ? commands.map((cmd) => [
      `<li class="v2-palette-item">`,
      `<button type="button" data-action="${escapeHtml(cmd.action)}"${cmd.tab ? ` data-palette-tab="${escapeHtml(cmd.tab)}"` : ""}>`,
      escapeHtml(cmd.label),
      `</button>`,
      `</li>`,
    ].join("")).join("")
    : `<li class="v2-palette-empty">无匹配命令</li>`;

  return [
    `<div class="v2-command-palette" data-component="command-palette" role="dialog" aria-modal="true" aria-label="Command Palette">`,
    `<div class="v2-command-palette__panel">`,
    `<div class="v2-command-palette__head">`,
    `<input type="search" class="v2-command-palette__input" data-field="palette-query" value="${escapeHtml(state.paletteQuery || "")}" placeholder="输入命令或切换栏位 (Esc 关闭)…" autofocus />`,
    `<button type="button" data-action="close-palette" aria-label="关闭">Esc</button>`,
    `</div>`,
    `<ul class="v2-command-palette__list">${itemsHtml}</ul>`,
    `</div>`,
    `</div>`,
  ].join("");
}

/** Renders the 4-tab Workbench Shell wrapping the active pane HTML content. */
export function renderWorkbenchShell(state, activeContentHtml = "") {
  const safeState =
    state && WORKBENCH_TABS.includes(state.activeTab) ? state : createWorkbenchShellState("focus");

  const navButtons = WORKBENCH_TABS.map((tabId) => {
    const meta = WORKBENCH_TAB_META[tabId];
    const isActive = safeState.activeTab === tabId;
    const badgeCount = safeState.badges?.[tabId];
    const badgeHtml =
      typeof badgeCount === "number" && badgeCount > 0
        ? `<span class="v2-tab-badge" data-tab-badge="${escapeHtml(tabId)}">${badgeCount}</span>`
        : "";
    return [
      `<button type="button" role="tab" class="v2-shell-tab${isActive ? " is-active" : ""}" data-tab="${escapeHtml(tabId)}" aria-selected="${isActive ? "true" : "false"}">`,
      `<span class="v2-shell-tab__label">${escapeHtml(meta.label)}</span>`,
      badgeHtml,
      `</button>`,
    ].join("");
  }).join("");

  const deepLinkAttr = safeState.activeTargetId
    ? ` data-active-target-id="${escapeHtml(safeState.activeTargetId)}"`
    : "";

  return [
    `<div class="v2-workbench-shell" data-view="workbench-shell" data-tab-count="${WORKBENCH_TABS.length}" data-active-tab="${escapeHtml(safeState.activeTab)}"${deepLinkAttr}>`,
    `<header class="v2-shell-header">`,
    `<div class="v2-shell-brand">Overload v2</div>`,
    `<nav class="v2-shell-nav" role="tablist" aria-label="Workbench Views">${navButtons}</nav>`,
    `<button type="button" class="v2-palette-trigger" data-action="toggle-palette" title="Command Palette (⌘K / Ctrl+K)"><kbd>⌘K</kbd></button>`,
    `<div class="v2-shell-status" data-sse-status="${escapeHtml(safeState.sseStatus)}">SSE: ${escapeHtml(safeState.sseStatus)}</div>`,
    `</header>`,
    renderSelectionChipTray(safeState.chips),
    `<main class="v2-shell-main" data-pane-host="${escapeHtml(safeState.activeTab)}">${activeContentHtml}</main>`,
    renderCommandPalette(safeState),
    `</div>`,
  ].join("");
}

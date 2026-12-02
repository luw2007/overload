/**
 * Overload 2.0 Workbench thin browser boot glue.
 * Wires shell.js + api-client.js + 4 views (Focus / Topics / Memory / Governance),
 * resolves `?focus=` deep-links, and binds keyboard & selection chip interactions.
 */
import { createSelectionChipBus, createV2ApiClient } from "./api-client.js";
import { createWorkbenchShellState, renderWorkbenchShell, resolveDeepLinkFocus } from "./shell.js";
import { createFocusState, handleFocusKey, renderFocusView } from "./views/focus.js";
import { renderGovernanceView } from "./views/governance.js";
import { renderMemoryView } from "./views/memory.js";
import { renderTopicsView } from "./views/topics.js";

export function bootWorkbench({
  root = typeof document !== "undefined" ? document.getElementById("workbench-root") : null,
  search = typeof location !== "undefined" ? location.search : "",
  fetchImpl = globalThis.fetch,
  eventSourceCtor = globalThis.EventSource,
} = {}) {
  const api = createV2ApiClient(fetchImpl, { eventSourceCtor });
  const chipBus = createSelectionChipBus();
  const deepLink = resolveDeepLinkFocus(search);

  let shellState = createWorkbenchShellState(search || "focus", {
    activeTargetId: deepLink.targetId,
    chips: chipBus.getChips(),
    sseStatus: "connecting",
  });
  let focusState = createFocusState([]);
  const paneData = { topics: [], memory: {}, governance: { receipts: [], breaker: {}, takeoverSessions: [] } };

  function renderActivePane() {
    switch (shellState.activeTab) {
      case "topics":
        return renderTopicsView({ topics: paneData.topics, activeTopicId: shellState.activeTargetId });
      case "memory":
        return renderMemoryView({ ...paneData.memory, activeDocKey: shellState.activeTargetId });
      case "governance":
        return renderGovernanceView(paneData.governance);
      case "focus":
      default:
        return renderFocusView(focusState);
    }
  }

  function render() {
    if (!root) return "";
    const html = renderWorkbenchShell(shellState, renderActivePane());
    root.innerHTML = html;
    return html;
  }

  function setTab(tab, targetId = null) {
    shellState = createWorkbenchShellState(tab, {
      activeTargetId: targetId,
      chips: chipBus.getChips(),
      badges: shellState.badges,
      sseStatus: shellState.sseStatus,
    });
    render();
  }

  chipBus.subscribe(({ chips }) => {
    shellState = createWorkbenchShellState(shellState.activeTab, {
      activeTargetId: shellState.activeTargetId,
      chips,
      badges: shellState.badges,
      sseStatus: shellState.sseStatus,
    });
    render();
  });

  if (root && typeof root.addEventListener === "function") {
    root.addEventListener("click", (ev) => {
      const target = ev.target?.closest?.("[data-tab], [data-action]");
      if (!target) return;
      if (target.dataset.tab) return setTab(target.dataset.tab);
      const action = target.dataset.action;
      if (action === "remove-chip" && target.dataset.chipId) chipBus.removeChip(target.dataset.chipId);
      else if (action === "clear-chips") chipBus.clear();
      else if (action === "recall-message" && target.dataset.externalMessageId) {
        api.recallMessage({ externalMessageId: target.dataset.externalMessageId }).catch(() => {});
      } else if (action === "release-takeover" && target.dataset.sessionId) {
        api.revokeTakeoverSession(target.dataset.sessionId).catch(() => {});
      }
    });
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("keydown", (ev) => {
      if (shellState.activeTab !== "focus") return;
      const tag = ev.target?.tagName?.toLowerCase?.();
      if (tag === "input" || tag === "textarea" || ev.target?.isContentEditable) return;
      const next = handleFocusKey(focusState, ev.key);
      if (next !== focusState) {
        focusState = next;
        render();
      }
    });
  }

  let sseSub = null;
  if (typeof eventSourceCtor === "function") {
    sseSub = api.subscribeEvents({
      onEvent: (category) => {
        shellState = createWorkbenchShellState(shellState.activeTab, {
          activeTargetId: shellState.activeTargetId,
          chips: chipBus.getChips(),
          badges: { ...shellState.badges, [category]: (shellState.badges[category] || 0) + 1 },
          sseStatus: "connected",
        });
        render();
      },
      onError: () => {
        shellState = createWorkbenchShellState(shellState.activeTab, {
          activeTargetId: shellState.activeTargetId,
          chips: chipBus.getChips(),
          badges: shellState.badges,
          sseStatus: "reconnecting",
        });
        render();
      },
    });
  }

  render();
  return { api, chipBus, setTab, render, destroy: () => sseSub?.close?.() };
}

if (typeof document !== "undefined" && document.getElementById("workbench-root")) {
  bootWorkbench();
}

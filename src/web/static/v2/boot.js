/**
 * Overload 2.0 Workbench browser boot glue.
 * Wires shell.js + api-client.js + 4 views (Focus / Topics / Memory / Governance),
 * live API fetches + SSE refresh, selection chip persistence, topic continue,
 * memory CAS patch/rollback, and ⌘K / Ctrl+K Command Palette.
 */
import { createSelectionChipBus, createV2ApiClient } from "./api-client.js";
import { createWorkbenchShellState, renderWorkbenchShell, resolveDeepLinkFocus } from "./shell.js";
import { createFocusState, handleFocusKey, renderFocusView } from "./views/focus.js";
import { renderGovernanceView } from "./views/governance.js";
import { renderMemoryView } from "./views/memory.js";
import { captureTopicSelectionChip, renderTopicsView } from "./views/topics.js";

function mapServerChip(c) {
  return {
    id: c.chipId,
    kind: c.panel || "snippet",
    label: c.label || c.panel || c.chipId,
    text: c.text || "",
    mention: c.mentionTag,
    sourcePane: c.panel || "unknown",
    topicId: c.sourceRef,
    createdAt: c.createdAt,
  };
}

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
  let focusMutationSeq = 0;
  let focusStateVersion = 0;
  const inFlightFocusIds = new Set();
  const paneData = {
    topics: [],
    timeline: [],
    evidence: null,
    memory: {
      resource: "profile",
      docKey: "profile/owner",
      revision: 1,
      content: "",
      maxBytes: 4096,
      bytes: 0,
      revisions: [],
      resources: null,
      documents: [],
    },
    governance: { receipts: [], breaker: {}, takeoverSessions: [], metrics: null },
  };

  function updateShell(patch = {}) {
    shellState = createWorkbenchShellState(patch.activeTab ?? shellState.activeTab, {
      activeTargetId: patch.activeTargetId !== undefined ? patch.activeTargetId : shellState.activeTargetId,
      chips: chipBus.getChips(),
      badges: patch.badges ?? shellState.badges,
      sseStatus: patch.sseStatus ?? shellState.sseStatus,
      paletteOpen: patch.paletteOpen !== undefined ? patch.paletteOpen : shellState.paletteOpen,
      paletteQuery: patch.paletteQuery !== undefined ? patch.paletteQuery : shellState.paletteQuery,
    });
  }

  function renderActivePane() {
    switch (shellState.activeTab) {
      case "topics":
        return renderTopicsView({
          topics: paneData.topics,
          activeTopicId: shellState.activeTargetId,
          timeline: paneData.timeline,
          evidence: paneData.evidence,
          chips: chipBus.getChips(),
        });
      case "memory":
        return renderMemoryView({ ...paneData.memory, docKey: shellState.activeTargetId || paneData.memory.docKey || "profile/owner" });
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
    if (shellState.paletteOpen) {
      root.querySelector?.('[data-field="palette-query"]')?.focus?.();
    }
    return html;
  }

  async function refreshSelectionChips() {
    if (typeof fetchImpl !== "function") return;
    try {
      const res = await api.listSelectionChips();
      if (Array.isArray(res?.chips)) {
        chipBus.syncFromServer(res.chips.map(mapServerChip));
      }
    } catch {}
  }

  async function refreshPane(tab = shellState.activeTab) {
    if (typeof fetchImpl !== "function") return;
    try {
      if (tab === "focus") {
        const refreshSeq = ++focusMutationSeq;
        const res = await api.getFocus();
        if (refreshSeq === focusMutationSeq && Array.isArray(res?.items)) {
          focusState = createFocusState(res.items, { pendingIds: Array.from(inFlightFocusIds) });
          focusStateVersion += 1;
          render();
        }
      } else if (tab === "topics") {
        const res = await api.getTopics(shellState.activeTargetId ? { topicId: shellState.activeTargetId } : undefined);
        if (Array.isArray(res?.topics)) {
          paneData.topics = res.topics;
          paneData.timeline = Array.isArray(res.timeline) ? res.timeline : [];
          paneData.evidence = res.evidence ?? null;
          if (!shellState.activeTargetId && res.activeTopicId) {
            updateShell({ activeTargetId: res.activeTopicId });
          }
          render();
        }
      } else if (tab === "memory") {
        const docKey = shellState.activeTargetId || paneData.memory.docKey || "profile/owner";
        const query = paneData.memory.resource ? { resource: paneData.memory.resource, docKey } : { docKey };
        const res = await api.getMemoryDoc(query);
        if (res && typeof res === "object") {
          paneData.memory = {
            ...paneData.memory,
            ...res,
            resources: res.resources ?? paneData.memory.resources,
            conflict: null,
          };
          if (typeof res.docKey === "string" && res.docKey) {
            updateShell({ activeTargetId: res.docKey });
          }
          render();
        }
      } else if (tab === "governance") {
        const res = await api.getGovernance();
        if (res && typeof res === "object") {
          paneData.governance = {
            receipts: Array.isArray(res.receipts) ? res.receipts : [],
            breaker: res.breaker ?? {},
            takeoverSessions: Array.isArray(res.takeoverSessions) ? res.takeoverSessions : [],
            metrics: res.metrics ?? null,
          };
          render();
        }
      }
    } catch {}
  }

  function setTab(tab, targetId = null) {
    updateShell({ activeTab: tab, activeTargetId: targetId, paletteOpen: false, paletteQuery: "" });
    render();
    void refreshPane(tab);
  }

  async function submitFocusDecision(itemId, action) {
    const id = String(itemId || "").trim();
    if (!id || inFlightFocusIds.has(id)) return;
    const keyMap = { approve: "a", deny: "d", defer: "r" };
    const key = keyMap[action];
    if (!key) return;

    const prevFocusState = focusState;
    const idx = focusState.items.findIndex((i) => i.id === id);
    if (idx < 0) return;
    const prevItem = focusState.items[idx];

    const reqSeq = ++focusMutationSeq;
    inFlightFocusIds.add(id);
    const positioned = createFocusState(focusState.items, {
      activeIndex: idx,
      preserveOrder: true,
      openedItemId: focusState.openedItemId,
      pendingIds: Array.from(inFlightFocusIds),
      errorMessage: null,
    });
    const optimistic = handleFocusKey(positioned, key);
    focusStateVersion += 1;
    const versionAfterOptimistic = focusStateVersion;
    focusState = Object.freeze({
      ...optimistic,
      pendingIds: Object.freeze(Array.from(inFlightFocusIds)),
      errorMessage: null,
    });
    render();

    try {
      await api.decideFocusItem({ itemId: id, decision: action });
      inFlightFocusIds.delete(id);
      focusState = Object.freeze({
        ...focusState,
        pendingIds: Object.freeze(Array.from(inFlightFocusIds)),
        errorMessage: null,
      });
      if (reqSeq === focusMutationSeq) {
        await refreshPane("focus");
      } else {
        render();
      }
    } catch (err) {
      inFlightFocusIds.delete(id);
      const errMsg = err instanceof Error && err.message ? err.message : "拍板提交失败，已回滚";
      if (focusStateVersion === versionAfterOptimistic) {
        focusState = Object.freeze({
          ...prevFocusState,
          pendingIds: Object.freeze(Array.from(inFlightFocusIds)),
          errorMessage: `拍板提交失败 (${action}): ${errMsg}`,
        });
      } else {
        // Concurrent mutation or server refresh advanced focusState: surgically restore only this item
        const nextItems = focusState.items.map((item) => (item.id === id ? prevItem : item));
        focusState = Object.freeze({
          ...focusState,
          items: Object.freeze(nextItems),
          pendingIds: Object.freeze(Array.from(inFlightFocusIds)),
          errorMessage: `拍板提交失败 (${action}): ${errMsg}`,
        });
      }
      focusStateVersion += 1;
      render();
    }
  }

  chipBus.subscribe(() => {
    updateShell();
    render();
  });

  async function handleCaptureSelection(topicId) {
    const selected = typeof window !== "undefined" ? String(window.getSelection?.()?.toString?.() ?? "").trim() : "";
    const activeTopic = paneData.topics.find((t) => t.id === (topicId || shellState.activeTargetId)) || paneData.topics[0];
    const fallbackText = selected || activeTopic?.summary || activeTopic?.title || `Selected from ${shellState.activeTab}`;
    if (!fallbackText) return;
    if (activeTopic && shellState.activeTab === "topics") {
      captureTopicSelectionChip(activeTopic, fallbackText, { bus: chipBus });
    }
    try {
      const saved = await api.saveSelectionChip({
        panel: shellState.activeTab,
        text: fallbackText,
        sourceRef: activeTopic?.id || shellState.activeTargetId || undefined,
        label: activeTopic?.title || shellState.activeTab,
      });
      if (saved?.chip) {
        chipBus.addChip(mapServerChip(saved.chip));
      }
    } catch {}
  }

  async function handleComposeChips() {
    const chips = chipBus.getChips();
    if (chips.length === 0) return;
    try {
      const composed = await api.composeSelection({ chipIds: chips.map((c) => c.id) });
      if (composed?.composedText && shellState.activeTab === "topics") {
        const topicId = shellState.activeTargetId || paneData.topics[0]?.id;
        if (topicId) {
          await api.continueTopic(topicId, { prompt: composed.composedText });
          void refreshPane("topics");
        }
      }
    } catch {}
  }

  if (root && typeof root.addEventListener === "function") {
    root.addEventListener("input", (ev) => {
      if (ev.target?.dataset?.field === "palette-query") {
        updateShell({ paletteQuery: ev.target.value || "" });
        render();
        const input = root.querySelector?.('[data-field="palette-query"]');
        if (input) {
          input.focus?.();
          const len = input.value?.length ?? 0;
          input.setSelectionRange?.(len, len);
        }
      }
    });

    root.addEventListener("submit", (ev) => {
      const form = ev.target;
      if (form?.dataset?.form === "memory-patch") {
        ev.preventDefault();
        const docKey = form.dataset.docKey || paneData.memory.docKey || "profile/owner";
        const expectedRevision = form.elements?.expectedRevision?.value ?? paneData.memory.revision;
        const op = form.elements?.op?.value || "append_bullet";
        const heading = String(form.elements?.heading?.value ?? form.elements?.section?.value ?? "").trim();
        const rawContent = String(
          form.elements?.content?.value
          ?? form.elements?.bullet?.value
          ?? form.elements?.newBullet?.value
          ?? form.elements?.text?.value
          ?? "",
        );
        const oldBullet = String(form.elements?.oldBullet?.value ?? "").trim();
        let operation;
        if (op === "replace_bullet") {
          operation = {
            op: "replace_bullet",
            oldBullet,
            newBullet: String(form.elements?.newBullet?.value ?? rawContent).trim(),
            ...(heading ? { heading } : {}),
          };
        } else if (op === "upsert_section") {
          operation = {
            op: "upsert_section",
            heading,
            content: rawContent,
          };
        } else {
          operation = {
            op: "append_bullet",
            heading,
            bullet: String(form.elements?.bullet?.value ?? rawContent).trim(),
          };
        }
        api.patchMemory({
          docKey,
          expectedRevision: Number.isFinite(Number(expectedRevision)) ? Number(expectedRevision) : expectedRevision,
          operation,
        }).then(() => refreshPane("memory")).catch((err) => {
          if (err?.status === 409 && err?.payload) {
            paneData.memory = { ...paneData.memory, conflict: err.payload };
            render();
          }
        });
      }
    });

    root.addEventListener("click", (ev) => {
      const topicRow = ev.target?.closest?.("[data-topic-id]:not([data-action])");
      if (topicRow && topicRow.dataset.topicId && shellState.activeTab === "topics") {
        updateShell({ activeTargetId: topicRow.dataset.topicId });
        render();
        void refreshPane("topics");
        return;
      }

      const target = ev.target?.closest?.("[data-tab], [data-action]");
      if (!target) return;
      if (target.dataset.tab) return setTab(target.dataset.tab);

      const action = target.dataset.action;
      if (action === "toggle-palette") {
        updateShell({ paletteOpen: !shellState.paletteOpen, paletteQuery: "" });
        render();
      } else if (action === "close-palette") {
        updateShell({ paletteOpen: false, paletteQuery: "" });
        render();
      } else if (action === "palette-go-tab" && target.dataset.paletteTab) {
        setTab(target.dataset.paletteTab);
      } else if (action === "capture-selection-chip") {
        updateShell({ paletteOpen: false });
        void handleCaptureSelection(target.dataset.topicId);
      } else if (action === "compose-chips") {
        updateShell({ paletteOpen: false });
        void handleComposeChips();
      } else if (action === "remove-chip" && target.dataset.chipId) {
        const chipId = target.dataset.chipId;
        chipBus.removeChip(chipId);
        api.deleteSelectionChip(chipId).catch(() => {});
      } else if (action === "clear-chips") {
        const ids = chipBus.getChips().map((c) => c.id);
        chipBus.clear();
        updateShell({ paletteOpen: false });
        for (const id of ids) api.deleteSelectionChip(id).catch(() => {});
      } else if (action === "continue-topic" && target.dataset.topicId) {
        const chips = chipBus.getChips();
        const prompt = chips.length > 0 ? chips.map((c) => c.mention).join("\n") : undefined;
        api.continueTopic(target.dataset.topicId, { prompt }).then(() => refreshPane("topics")).catch(() => {});
      } else if (action === "open") {
        const idx = focusState.items.findIndex((i) => i.id === target.dataset.itemId);
        if (idx >= 0) {
          focusState = createFocusState(focusState.items, {
            activeIndex: idx,
            preserveOrder: true,
            openedItemId: focusState.openedItemId,
            pendingIds: Array.from(inFlightFocusIds),
            errorMessage: focusState.errorMessage,
          });
        }
        focusState = handleFocusKey(focusState, "Enter");
        render();
      } else if (action === "approve" || action === "deny" || action === "defer") {
        void submitFocusDecision(target.dataset.itemId, action);
      } else if (action === "diff-revision" && target.dataset.revision) {
        const rev = (paneData.memory.revisions || []).find((r) => String(r.revision) === String(target.dataset.revision));
        if (rev) {
          paneData.memory = {
            ...paneData.memory,
            compareBaseText: rev.content ?? "",
            compareBaseLabel: `r${String(rev.revision).replace(/^r/i, "")}`,
          };
          render();
        }
      } else if (action === "select-memory-resource" && target.dataset.resource) {
        const resName = target.dataset.resource;
        const nextDocKey = target.dataset.docKey || (resName === "profile" ? "profile/owner" : `${resName}/default`);
        paneData.memory = { ...paneData.memory, resource: resName, docKey: nextDocKey, conflict: null };
        updateShell({ activeTargetId: nextDocKey });
        render();
        void refreshPane("memory");
      } else if (action === "select-memory-doc" && target.dataset.docKey) {
        const nextDocKey = target.dataset.docKey;
        paneData.memory = { ...paneData.memory, docKey: nextDocKey, conflict: null };
        updateShell({ activeTargetId: nextDocKey });
        render();
        void refreshPane("memory");
      } else if (action === "rollback-revision" && target.dataset.targetRevision) {
        api.rollbackMemory({
          docKey: paneData.memory.docKey || "profile/owner",
          toRevision: target.dataset.targetRevision,
          expectedRevision: paneData.memory.revision,
        }).then(() => refreshPane("memory")).catch(() => {});
      } else if (action === "recall-message" && target.dataset.externalMessageId) {
        api.recallMessage({ externalMessageId: target.dataset.externalMessageId }).then(() => refreshPane("governance")).catch(() => {});
      } else if (action === "release-takeover" && target.dataset.sessionId) {
        api.revokeTakeoverSession(target.dataset.sessionId).then(() => refreshPane("governance")).catch(() => {});
      }
    });
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("keydown", (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && String(ev.key).toLowerCase() === "k") {
        ev.preventDefault?.();
        updateShell({ paletteOpen: !shellState.paletteOpen, paletteQuery: "" });
        render();
        return;
      }
      if (shellState.paletteOpen && ev.key === "Escape") {
        updateShell({ paletteOpen: false, paletteQuery: "" });
        render();
        return;
      }
      if (shellState.activeTab !== "focus") return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const tag = ev.target?.tagName?.toLowerCase?.();
      if (tag === "input" || tag === "textarea" || tag === "select" || ev.target?.isContentEditable) return;
      const decisionKeyMap = { a: "approve", d: "deny", r: "defer" };
      const mappedDecision = decisionKeyMap[ev.key];
      if (mappedDecision) {
        const activeItem = focusState.items[focusState.activeIndex];
        if (activeItem) void submitFocusDecision(activeItem.id, mappedDecision);
        return;
      }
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
        updateShell({
          badges: { ...shellState.badges, [category]: (shellState.badges[category] || 0) + 1 },
          sseStatus: "connected",
        });
        render();
        if (category === shellState.activeTab || (category === "topic" && shellState.activeTab === "topics")) {
          void refreshPane(shellState.activeTab);
        }
      },
      onError: () => {
        updateShell({ sseStatus: "reconnecting" });
        render();
      },
    });
  }

  render();
  void refreshSelectionChips();
  void refreshPane(shellState.activeTab);
  return { api, chipBus, setTab, render, refreshPane, destroy: () => sseSub?.close?.() };
}

if (typeof document !== "undefined" && document.getElementById("workbench-root")) {
  bootWorkbench();
}

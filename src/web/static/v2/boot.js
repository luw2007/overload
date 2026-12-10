/**
 * Overload 2.0 Workbench browser boot glue (preact-lite VDOM edition).
 * Wires shell.js + api-client.js + 4 views (Focus / Topics / Memory / Governance),
 * incremental VDOM diffing (preserves form inputs, scroll & text selection on SSE updates),
 * unified top Toast error reporting, floating selection popover, ⌘K fuzzy search + keyboard nav,
 * tab badge reset, and 6s boot watchdog.
 */
import { createSelectionChipBus, createV2ApiClient } from "./api-client.js";
import {
  createWorkbenchShellState,
  getPaletteCommands,
  MAX_SELECTION_CHIPS,
  resolveDeepLinkFocus,
  WorkbenchShellVNode,
} from "./shell.js";
import { isRealDomElement, render as vdomRender, renderToString } from "./vendor/preact-lite.js";
import { createFocusState, FocusViewVNode, handleFocusKey } from "./views/focus.js";
import { GovernanceViewVNode } from "./views/governance.js";
import { MemoryViewVNode } from "./views/memory.js";
import { captureTopicSelectionChip, TopicsViewVNode } from "./views/topics.js";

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

function errorText(err, fallback) {
  if (err && typeof err.message === "string" && err.message.trim()) return err.message.trim();
  return fallback;
}

function mapCategoryToTab(category) {
  if (category === "topic") return "topics";
  return category;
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
  const liveDom = isRealDomElement(root);

  let shellState = createWorkbenchShellState(search || "focus", {
    activeTargetId: deepLink.targetId,
    chips: chipBus.getChips(),
    sseStatus: "connecting",
  });
  let focusState = createFocusState([]);
  let focusMutationSeq = 0;
  let focusStateVersion = 0;
  const inFlightFocusIds = new Set();
  let lastRetryFn = null;
  let cachedSelection = { text: "", topicId: null };
  let bootWatchdog = null;
  const themeRoot = globalThis.document?.documentElement;
  try {
    const saved = localStorage.getItem("workbench-theme");
    if (themeRoot && ["light", "dark"].includes(saved)) themeRoot.dataset.theme = saved;
  } catch { /* Storage is optional. */ }

  const paneData = {
    topics: [],
    timeline: [],
    evidence: null,
    selectionPopover: null,
    memory: { resource: "profile", docKey: "profile/owner", revision: 1, documents: [] },
    governance: { pluginBusyIds: [], pluginLastResults: {} },
  };

  function updateShell(patch = {}) {
    shellState = createWorkbenchShellState(patch.activeTab ?? shellState.activeTab, {
      ...shellState, ...patch, chips: chipBus.getChips(),
      paletteSources: { topics: paneData.topics, focusItems: focusState.items, memoryDocs: paneData.memory.documents },
    });
  }

  function showToast(message, { tone = "error", retry = null } = {}) {
    lastRetryFn = typeof retry === "function" ? retry : null;
    updateShell({
      toast: { tone, message: String(message || "操作失败"), canRetry: Boolean(lastRetryFn) },
    });
    render();
  }

  function dismissToast() {
    lastRetryFn = null;
    if (!shellState.toast) return;
    updateShell({ toast: null });
    render();
  }

  function isEditingMemoryForm() {
    if (!liveDom || shellState.activeTab !== "memory") return false;
    const form = root.querySelector?.('[data-form="memory-patch"]');
    if (!form) return false;
    if (typeof document !== "undefined" && document.activeElement && form.contains(document.activeElement)) {
      return true;
    }
    const fields = form.querySelectorAll?.('input[type="text"], textarea') || [];
    for (const field of fields) {
      if (String(field.value || "").trim().length > 0) return true;
    }
    return false;
  }

  function hasActiveTopicsSelection() {
    if (!liveDom || shellState.activeTab !== "topics") return false;
    const sel = typeof window !== "undefined" ? String(window.getSelection?.()?.toString?.() ?? "").trim() : "";
    return sel.length > 0 || Boolean(paneData.selectionPopover?.visible);
  }

  function renderActivePaneVNode() {
    switch (shellState.activeTab) {
      case "topics":
        return TopicsViewVNode({
          topics: paneData.topics,
          activeTopicId: shellState.activeTargetId,
          timeline: paneData.timeline,
          evidence: paneData.evidence,
          chips: chipBus.getChips(),
          selectedText: cachedSelection.text,
          selectionPopover: paneData.selectionPopover,
        });
      case "memory":
        return MemoryViewVNode({
          ...paneData.memory,
          docKey: shellState.activeTargetId || paneData.memory.docKey || "profile/owner",
        });
      case "governance":
        return GovernanceViewVNode(paneData.governance);
      case "focus":
      default:
        return FocusViewVNode(focusState);
    }
  }

  function render() {
    if (!root) return "";
    const vnode = WorkbenchShellVNode(shellState, renderActivePaneVNode());
    if (liveDom) {
      vdomRender(vnode, root);
      if (shellState.paletteOpen) {
        const input = root.querySelector?.('[data-field="palette-query"]');
        if (input && typeof document !== "undefined" && document.activeElement !== input) {
          input.focus?.();
        }
      }
      return "";
    }
    const html = renderToString(vnode);
    root.innerHTML = html;
    return html;
  }

  async function refreshSelectionChips() {
    if (typeof fetchImpl !== "function") return;
    try {
      const res = await api.listSelectionChips();
      if (Array.isArray(res?.chips)) {
        chipBus.syncFromServer(res.chips.map(mapServerChip));
      }
    } catch (err) {
      showToast(`同步选区芯片失败：${errorText(err, "网络异常")}`, {
        retry: () => void refreshSelectionChips(),
      });
    }
  }

  async function checkMemoryPreConflict() {
    if (typeof fetchImpl !== "function") return;
    try {
      const docKey = shellState.activeTargetId || paneData.memory.docKey || "profile/owner";
      const query = paneData.memory.resource ? { resource: paneData.memory.resource, docKey } : { docKey };
      const res = await api.getMemoryDoc(query);
      if (res && typeof res === "object" && String(res.revision) !== String(paneData.memory.revision)) {
        const latestRev = Array.isArray(res.revisions) ? res.revisions[0] : null;
        paneData.memory = {
          ...paneData.memory,
          preConflict: {
            serverRevision: res.revision,
            actor: latestRev?.actor || "助手",
            updatedAt: latestRev?.updatedAt || "",
          },
        };
        render();
      }
    } catch (err) {
      showToast(`检测记忆文档版本失败：${errorText(err, "网络异常")}`, {
        retry: () => void checkMemoryPreConflict(),
      });
    }
  }

  async function refreshPlugins() {
    const res = await api.listPlugins();
    if (Array.isArray(res?.plugins)) paneData.governance.plugins = res.plugins;
  }

  async function refreshPane(tab = shellState.activeTab) {
    if (typeof fetchImpl !== "function") return;
    const requestedId = shellState.activeTargetId;
    const stillSelected = () => shellState.activeTab === tab && shellState.activeTargetId === requestedId;
    try {
      if (tab === "focus") {
        const refreshSeq = ++focusMutationSeq;
        const res = await api.getFocus();
        if (refreshSeq === focusMutationSeq && Array.isArray(res?.items)) {
          const targetId = shellState.activeTab === "focus" ? shellState.activeTargetId : null;
          const next = createFocusState(res.items, { pendingIds: [...inFlightFocusIds] });
          const desiredId = targetId || focusState.items[focusState.activeIndex]?.id;
          const idx = next.items.findIndex((item) => item.id === desiredId);
          const opened = next.items.find((item) => item.id === focusState.openedItemId)?.id;
          focusState = Object.freeze({ ...next, activeIndex: idx < 0 ? next.activeIndex : idx,
            openedItemId: opened || (idx >= 0 ? targetId : null) });
          focusStateVersion += 1;
          updateShell({ badges: { ...shellState.badges, focus: next.items.filter((i) => i.status === "pending").length } });
          render();
        }
      } else if (tab === "topics") {
        const res = await api.getTopics(requestedId ? { topicId: requestedId } : undefined);
        if (stillSelected() && Array.isArray(res?.topics)) {
          paneData.topics = res.topics;
          paneData.timeline = Array.isArray(res.timeline) ? res.timeline : [];
          paneData.evidence = res.evidence ?? null;
          updateShell({ activeTargetId: shellState.activeTargetId || res.activeTopicId });
          render();
        }
      } else if (tab === "memory") {
        const docKey = requestedId || paneData.memory.docKey;
        const res = await api.getMemoryDoc({ resource: inferMemoryResource(docKey), docKey });
        if (stillSelected() && res && typeof res === "object") {
          paneData.memory = {
            ...paneData.memory,
            ...res,
            resources: res.resources ?? paneData.memory.resources,
            documents: Array.isArray(res.documents) ? res.documents : paneData.memory.documents,
            preConflict: null,
            conflict: null,
          };
          updateShell({ activeTargetId: res.docKey || shellState.activeTargetId });
          render();
        }
      } else if (tab === "governance") {
        const [res, pluginsRes] = await Promise.all([
          api.getGovernance(),
          api.listPlugins().catch(() => null),
        ]);
        if (res && typeof res === "object") {
          paneData.governance = {
            ...paneData.governance,
            plugins: Array.isArray(pluginsRes?.plugins) ? pluginsRes.plugins : paneData.governance.plugins,
            receipts: Array.isArray(res.receipts) ? res.receipts : [],
            breaker: res.breaker ?? {},
            takeoverSessions: Array.isArray(res.takeoverSessions) ? res.takeoverSessions : [],
            metrics: res.metrics ?? null,
          };
          updateShell();
          render();
        }
      }
    } catch (err) {
      showToast(`加载 ${tab} 视图失败：${errorText(err, "请求异常")}`, { retry: () => void refreshPane(tab) });
    } finally {
      if (tab === shellState.activeTab) clearTimeout(bootWatchdog);
    }
  }

  function setTab(tab, targetId = null) {
    const nextBadges = { ...shellState.badges };
    if (tab !== "focus") nextBadges[tab] = 0;
    if (tab === "topics" && (shellState.activeTab !== tab || targetId !== shellState.activeTargetId)) {
      paneData.timeline = [];
      paneData.evidence = null;
      cachedSelection = { text: "", topicId: null };
    }
    if (tab === "topics") nextBadges.topic = 0;
    paneData.selectionPopover = null;
    updateShell({
      activeTab: tab,
      activeTargetId: targetId,
      badges: nextBadges,
      paletteOpen: false,
      paletteQuery: "",
      paletteSelectedIndex: 0,
    });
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
    const positioned = { ...focusState, activeIndex: idx };
    const optimistic = handleFocusKey(positioned, key);
    focusStateVersion += 1;
    const versionAfterOptimistic = focusStateVersion;
    focusState = Object.freeze({
      ...optimistic,
      // Acting on another row should not redirect the operator's next shortcut.
      activeIndex: idx !== prevFocusState.activeIndex && prevFocusState.items[prevFocusState.activeIndex]?.status === "pending"
        ? prevFocusState.activeIndex : optimistic.activeIndex,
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
      const errMsg = errorText(err, "拍板提交失败，已回滚");
      const restored = focusStateVersion === versionAfterOptimistic ? prevFocusState : {
        ...focusState, items: Object.freeze(focusState.items.map((item) => item.id === id ? prevItem : item)),
      };
      focusState = Object.freeze({ ...restored, pendingIds: Object.freeze([...inFlightFocusIds]),
        errorMessage: `拍板提交失败 (${action}): ${errMsg}` });
      focusStateVersion += 1;
      showToast(`拍板提交失败 (${action})：${errMsg}`, {
        retry: () => void submitFocusDecision(id, action),
      });
    }
  }

  chipBus.subscribe(() => {
    updateShell();
    render();
  });

  async function handleCaptureSelection(topicId) {
    if (chipBus.size >= MAX_SELECTION_CHIPS) {
      showToast(`选区芯片已达上限（最多 ${MAX_SELECTION_CHIPS} 枚），请先移除或清空后再捕获`, { tone: "warn" });
      return;
    }
    const liveSel = typeof window !== "undefined" ? String(window.getSelection?.()?.toString?.() ?? "").trim() : "";
    const activeTopic = paneData.topics.find((t) => t.id === (topicId || cachedSelection.topicId || shellState.activeTargetId)) || paneData.topics[0];
    const fallbackText = liveSel || cachedSelection.text || activeTopic?.summary || activeTopic?.title || `Selected from ${shellState.activeTab}`;
    if (!fallbackText) return;

    paneData.selectionPopover = null;
    cachedSelection = { text: "", topicId: null };
    let localChip = null;
    if (activeTopic && shellState.activeTab === "topics") {
      localChip = captureTopicSelectionChip(activeTopic, fallbackText, { bus: chipBus });
    }
    try {
      const saved = await api.saveSelectionChip({
        panel: shellState.activeTab,
        text: fallbackText,
        sourceRef: activeTopic?.id || shellState.activeTargetId || undefined,
        label: activeTopic?.title || shellState.activeTab,
      });
      if (saved?.chip) {
        const serverChip = mapServerChip(saved.chip);
        if (localChip && localChip.id !== serverChip.id) {
          chipBus.removeChip(localChip.id);
        }
        chipBus.addChip(serverChip);
      }
    } catch (err) {
      showToast(`保存选区芯片失败：${errorText(err, "请求异常")}`, {
        retry: () => void handleCaptureSelection(topicId),
      });
    }
  }

  async function handleComposeChips() {
    const chips = chipBus.getChips();
    if (chips.length === 0) return;
    const topicId = (shellState.activeTab === "topics" && shellState.activeTargetId)
      || chips.find((c) => c.sourcePane === "topics" && c.topicId)?.topicId || paneData.topics[0]?.id;
    if (!topicId) return showToast("请先选择一个专题，再组合发送芯片", { tone: "warn" });
    if (shellState.activeTab !== "topics") setTab("topics", topicId);
    try {
      const composed = await api.composeSelection({ chipIds: chips.map((c) => c.id) });
      if (!composed?.composedText) return;
      await api.continueTopic(topicId, { prompt: composed.composedText });
      showToast("已将组合芯片发送至专题继续推进", { tone: "ok" });
      if (shellState.activeTab === "topics") void refreshPane("topics");
    } catch (err) {
      showToast(`组合发送芯片失败：${errorText(err, "请求异常")}`, {
        retry: () => void handleComposeChips(),
      });
    }
  }

  function inferMemoryResource(docKey) {
    const matched = (paneData.memory.documents || []).find(
      (d) => d && (d.docKey === docKey || `${d.resource}/${d.id}` === docKey),
    );
    if (matched?.resource) return matched.resource;
    const raw = String(docKey || "").trim();
    const slash = raw.indexOf("/");
    if (slash > 0) return raw.slice(0, slash);
    if (raw === "user" || raw === "profile") return "profile";
    return raw || paneData.memory.resource || "profile";
  }

  function openMemory(docKey) {
    paneData.memory = {
      ...paneData.memory,
      resource: inferMemoryResource(docKey),
      docKey,
      compareBaseText: undefined,
      compareBaseLabel: undefined,
      conflict: null,
      preConflict: null,
    };
    setTab("memory", docKey);
  }

  function executePaletteCommand(cmd) {
    if (!cmd) return;
    if (cmd.action === "palette-go-tab" && cmd.tab) {
      setTab(cmd.tab);
    } else if (cmd.action === "palette-go-topic" && cmd.targetId) {
      setTab("topics", cmd.targetId);
    } else if (cmd.action === "palette-go-focus" && cmd.targetId) {
      setTab("focus", cmd.targetId);
      const idx = focusState.items.findIndex((i) => i.id === cmd.targetId);
      if (idx >= 0) {
        focusState = Object.freeze({ ...focusState, activeIndex: idx, openedItemId: cmd.targetId });
        render();
      }
    } else if (cmd.action === "palette-go-memory" && cmd.targetId) {
      openMemory(cmd.targetId);
    } else {
      updateShell({ paletteOpen: false, paletteQuery: "", paletteSelectedIndex: 0 });
      render();
      if (cmd.action === "capture-selection-chip") void handleCaptureSelection(cmd.targetId);
      if (cmd.action === "compose-chips") void handleComposeChips();
      if (cmd.action === "clear-chips") {
        const chips = chipBus.getChips();
        chipBus.clear();
        for (const { id } of chips) api.deleteSelectionChip(id).catch((err) => showToast(`清空芯片失败：${errorText(err, "请求异常")}`));
      }
    }
  }

  function updateFloatingSelectionPopover() {
    if (!liveDom || shellState.activeTab !== "topics") return;
    const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
    const text = String(sel?.toString?.() ?? "").trim();
    if (!text || !sel || sel.rangeCount === 0) {
      if (paneData.selectionPopover?.visible) {
        paneData.selectionPopover = null;
        render();
      }
      return;
    }
    const topicsHost = root.querySelector?.('[data-view="topics-3pane"]');
    const anchorNode = sel.anchorNode;
    if (topicsHost && anchorNode && !topicsHost.contains(anchorNode)) return;
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect?.();
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    const vw = typeof window !== "undefined" ? window.innerWidth || 1200 : 1200;
    const x = Math.min(Math.max(110, rect.left + rect.width / 2), vw - 110);
    const y = Math.max(70, rect.top);
    cachedSelection = { text, topicId: shellState.activeTargetId || paneData.topics[0]?.id || null };
    paneData.selectionPopover = { visible: true, x, y, ...cachedSelection };
    render();
  }

  const onDocumentMouseUp = (ev) => {
    if (ev?.target?.closest?.('[data-component="selection-popover"]')) return;
    updateFloatingSelectionPopover();
  };

  if (liveDom && typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("mouseup", onDocumentMouseUp);
  }

  if (root && typeof root.addEventListener === "function") {
    root.addEventListener("input", (ev) => {
      if (ev.target?.dataset?.field === "palette-query") {
        updateShell({ paletteQuery: ev.target.value || "", paletteSelectedIndex: 0 });
        render();
      }
    });

    root.addEventListener("change", ({ target }) => {
      if (target?.dataset?.field === "patch-op") {
        paneData.memory = { ...paneData.memory, selectedOp: target.value };
        render();
      }
    });
    root.addEventListener("submit", (ev) => {
      const form = ev.target;
      if (form?.dataset?.form === "memory-patch") {
        ev.preventDefault();
        const docKey = form.dataset.docKey || paneData.memory.docKey || "profile/owner";
        const expectedRevision = form.elements?.expectedRevision?.value ?? paneData.memory.revision;
        const value = (name) => form.elements?.[name]?.value;
        const op = value("op");
        const heading = String(value("heading") ?? value("section") ?? "").trim();
        const content = String(value("content") ?? value("bullet") ?? value("newBullet") ?? value("text") ?? "");
        let operation = { op: "append_bullet", heading, bullet: String(value("bullet") ?? content).trim() };
        if (op === "upsert_section") operation = { op, heading, content };
        if (op === "replace_bullet") operation = { op, oldBullet: String(value("oldBullet") ?? "").trim(),
          newBullet: String(value("newBullet") ?? content).trim(), ...(heading ? { heading } : {}) };
        api.patchMemory({
          docKey,
          expectedRevision: Number.isFinite(Number(expectedRevision)) ? Number(expectedRevision) : expectedRevision,
          operation,
        }).then(() => {
          dismissToast();
          return refreshPane("memory");
        }).catch((err) => {
          if (err?.status === 409 && err?.payload) {
            paneData.memory = { ...paneData.memory, conflict: err.payload, preConflict: null };
            showToast("记忆文档存在版本冲突（409），请核对差异后重新提交", { tone: "warn" });
          } else {
            showToast(`提交记忆修订失败：${errorText(err, "请求异常")}`);
          }
        });
      }
    });

    root.addEventListener("click", async (ev) => {
      const topicRow = ev.target?.closest?.("[data-topic-id]:not([data-action])");
      if (topicRow && topicRow.dataset.topicId && shellState.activeTab === "topics") {
        return setTab("topics", topicRow.dataset.topicId);
      }

      const target = ev.target?.closest?.("[data-tab], [data-action]");
      if (!target) return;
      if (target.dataset.tab) return setTab(target.dataset.tab);

      const action = target.dataset.action;
      if (action === "toggle-theme" && themeRoot) {
        const dark = themeRoot.dataset.theme === "dark" || (!themeRoot.dataset.theme && window.matchMedia("(prefers-color-scheme: dark)").matches);
        themeRoot.dataset.theme = dark ? "light" : "dark";
        try { localStorage.setItem("workbench-theme", themeRoot.dataset.theme); } catch { /* Optional. */ }
      } else if (action === "filter-governance") {
        paneData.governance.filter = target.dataset.filter;
        render();
      } else if (action === "jump-topic") setTab("topics", target.dataset.topicId);
      else if (action === "jump-governance") setTab("governance");
      else if (action === "open-topic-memory") openMemory(`topics/${target.dataset.topicId}`);
      else if (action === "dismiss-toast") {
        dismissToast();
      } else if (action === "retry-toast") {
        const retry = lastRetryFn;
        dismissToast();
        if (retry) retry();
      } else if (action === "toggle-palette" || action === "close-palette") {
        updateShell({ paletteOpen: action === "toggle-palette" && !shellState.paletteOpen, paletteQuery: "", paletteSelectedIndex: 0 });
        render();
      } else if (action?.startsWith("palette-go-") || ["capture-selection-chip", "compose-chips", "clear-chips"].includes(action)) {
        executePaletteCommand({ action, tab: target.dataset.paletteTab, targetId: target.dataset.paletteTarget || target.dataset.topicId });
      } else if (action === "remove-chip" && target.dataset.chipId) {
        const chipId = target.dataset.chipId;
        chipBus.removeChip(chipId);
        api.deleteSelectionChip(chipId).catch((err) => {
          showToast(`移除芯片同步失败：${errorText(err, "请求异常")}`);
        });
      } else if (action === "continue-topic" && target.dataset.topicId) {
        const topicId = target.dataset.topicId;
        const chips = chipBus.getChips();
        const input = root.querySelector?.('[data-field="topic-continue-prompt"]');
        const text = input?.value || "";
        const prompt = [text.trim(), ...chips.map((c) => c.mention)].filter(Boolean).join("\n") || undefined;
        api.continueTopic(topicId, { prompt })
          .then(() => { if (input?.value === text) input.value = ""; return refreshPane("topics"); })
          .catch((err) => {
            showToast(`继续推进专题失败：${errorText(err, "请求异常")}`, {
              retry: () => void api.continueTopic(topicId, { prompt }).then(() => refreshPane("topics")),
            });
          });
      } else if (action === "open" || action === "select-focus") {
        const idx = focusState.items.findIndex((i) => i.id === target.dataset.itemId);
        if (idx < 0) return;
        const keepOpened = action === "select-focus" && Boolean(focusState.openedItemId);
        focusState = Object.freeze({
          ...focusState,
          activeIndex: idx,
          openedItemId: keepOpened ? target.dataset.itemId : focusState.openedItemId,
        });
        if (action === "open") focusState = handleFocusKey(focusState, "Enter");
        else target.focus?.({ preventScroll: true });
        updateShell({ activeTargetId: action === "open" || keepOpened ? target.dataset.itemId : null });
        render();
      } else if (action === "approve" || action === "deny" || action === "defer") {
        void submitFocusDecision(target.dataset.itemId, action);
      } else if (action === "reload-memory-latest") {
        paneData.memory = { ...paneData.memory, preConflict: null, conflict: null };
        void refreshPane("memory");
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
        openMemory(nextDocKey);
      } else if (action === "select-memory-doc" && target.dataset.docKey) {
        openMemory(target.dataset.docKey);
      } else if (action === "rollback-revision" && target.dataset.targetRevision) {
        const targetRev = target.dataset.targetRevision;
        const payload = {
          docKey: paneData.memory.docKey || "profile/owner",
          toRevision: targetRev,
          expectedRevision: paneData.memory.revision,
        };
        api.rollbackMemory(payload)
          .then(() => {
            showToast(`已回滚至 r${String(targetRev).replace(/^r/i, "")}`, { tone: "ok" });
            return refreshPane("memory");
          })
          .catch((err) => {
            showToast(`回滚历史版本失败：${errorText(err, "请求异常")}`, {
              retry: () => void api.rollbackMemory(payload).then(() => refreshPane("memory")),
            });
          });
      } else if (action === "refresh-plugins") {
        try {
          await refreshPlugins();
          showToast("已刷新插件状态", { tone: "ok" });
        } catch (err) { showToast(`刷新插件失败：${errorText(err, "请求异常")}`); }
      } else if (action?.startsWith("plugin-") && target.dataset.pluginId) {
        const { pluginId: id, nextEnabled, nextTasksEnabled } = target.dataset;
        if (paneData.governance.pluginBusyIds.includes(id)) return;
        paneData.governance.pluginBusyIds.push(id);
        render();
        try {
          let toastMsg = `插件 ${id} 操作已完成`;
          switch (action) {
            case "plugin-toggle": {
              const on = nextEnabled === "true";
              await api.togglePlugin(id, on);
              toastMsg = on ? `已启用插件 ${id}` : `已停用插件 ${id}（并停止其工作台）`;
              break;
            }
            case "plugin-tasks-toggle": {
              const on = nextTasksEnabled === "true";
              await api.togglePluginTasks(id, on);
              toastMsg = on ? `已开启插件 ${id} 的后台定时任务` : `已关闭插件 ${id} 的后台定时任务`;
              break;
            }
            case "plugin-sidecar-start": {
              const scRes = await api.startPluginSidecar(id);
              toastMsg = `已启动 ${id} 工作台（端口 ${scRes?.sidecar?.port ?? "就绪"}）`;
              break;
            }
            case "plugin-sidecar-stop":
              await api.stopPluginSidecar(id);
              toastMsg = `已关闭 ${id} 工作台进程`;
              break;
            case "plugin-run": {
              const { summary } = await api.runPluginTasks(id);
              const detail = summary?.details ? `${summary.details}（信号 ${summary.count ?? 0} 条）` : `信号 ${summary?.count ?? 0} 条`;
              paneData.governance.pluginLastResults[id] = `最近手动执行：${detail}`;
              toastMsg = `插件 ${id} 任务已执行：${detail}`;
              break;
            }
            default: return;
          }
          await refreshPlugins();
          showToast(toastMsg, { tone: "ok" });
        } catch (err) { showToast(`插件操作失败：${errorText(err, "请求异常")}`); }
        finally {
          paneData.governance.pluginBusyIds = paneData.governance.pluginBusyIds.filter((v) => v !== id);
          render();
        }
      } else if (action === "recall-message" && target.dataset.externalMessageId) {
        const extId = target.dataset.externalMessageId;
        api.recallMessage({ externalMessageId: extId })
          .then(() => {
            showToast(`已撤回外发消息 ${extId}`, { tone: "ok" });
            return refreshPane("governance");
          })
          .catch((err) => {
            showToast(`撤回消息失败：${errorText(err, "请求异常")}`, {
              retry: () => void api.recallMessage({ externalMessageId: extId }).then(() => refreshPane("governance")),
            });
          });
      } else if (action === "toggle-takeover-embed" && target.dataset.sessionId) {
        const sid = target.dataset.sessionId;
        paneData.governance = {
          ...paneData.governance,
          expandedTakeoverId: paneData.governance.expandedTakeoverId === sid ? null : sid,
        };
        render();
      } else if (action === "retry-takeover") {
        void refreshPane("governance");
      } else if (action === "release-takeover" && target.dataset.sessionId) {
        const sid = target.dataset.sessionId;
        api.revokeTakeoverSession(sid)
          .then(() => {
            if (paneData.governance.expandedTakeoverId === sid) {
              paneData.governance = { ...paneData.governance, expandedTakeoverId: null };
            }
            showToast("已释放 noVNC 接管会话", { tone: "ok" });
            return refreshPane("governance");
          })
          .catch((err) => {
            showToast(`释放接管会话失败：${errorText(err, "请求异常")}`, {
              retry: () => void api.revokeTakeoverSession(sid).then(() => refreshPane("governance")),
            });
          });
      }
    });
  }

  const onWindowKeyDown = (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && String(ev.key).toLowerCase() === "k") {
      ev.preventDefault?.();
      updateShell({ paletteOpen: !shellState.paletteOpen, paletteQuery: "", paletteSelectedIndex: 0 });
      render();
      return;
    }
    if (shellState.paletteOpen) {
      if (ev.key === "Escape") {
        ev.preventDefault?.();
        updateShell({ paletteOpen: false, paletteQuery: "", paletteSelectedIndex: 0 });
        render();
        return;
      }
      const cmds = getPaletteCommands(shellState);
      if (["ArrowDown", "ArrowUp"].includes(ev.key) && cmds.length) {
        ev.preventDefault?.();
        const step = ev.key === "ArrowDown" ? 1 : -1;
        const nextIdx = (shellState.paletteSelectedIndex + step + cmds.length) % cmds.length;
        updateShell({ paletteSelectedIndex: nextIdx });
        render();
        return;
      }
      if (ev.key === "Enter" && cmds.length > 0) {
        ev.preventDefault?.();
        const selected = cmds[Math.min(shellState.paletteSelectedIndex, cmds.length - 1)];
        executePaletteCommand(selected);
        return;
      }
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
    if (ev.key === "Enter" && (tag === "button" || tag === "a")) return;
    const next = handleFocusKey(focusState, ev.key);
    if (next !== focusState) {
      ev.preventDefault?.();
      focusState = next;
      if (shellState.activeTargetId) updateShell({ activeTargetId: ev.key === "Enter" ? next.openedItemId : null });
      render();
    }
  };

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("keydown", onWindowKeyDown);
  }

  let sseSub = null;
  if (typeof eventSourceCtor === "function") {
    sseSub = api.subscribeEvents({
      onOpen: () => { updateShell({ sseStatus: "connected" }); render(); },
      onEvent: (category) => {
        const badgeTab = mapCategoryToTab(category);
        const isCurrentTab = badgeTab === shellState.activeTab;
        const nextBadges = isCurrentTab || badgeTab === "focus"
          ? shellState.badges
          : { ...shellState.badges, [badgeTab]: (shellState.badges[badgeTab] || 0) + 1 };
        updateShell({ badges: nextBadges, sseStatus: "connected" });
        render();

        if (!isCurrentTab) {
          if (badgeTab === "focus") void refreshPane("focus");
          return;
        }
        if (badgeTab === "memory" && isEditingMemoryForm()) {
          void checkMemoryPreConflict();
          return;
        }
        if (badgeTab === "topics" && hasActiveTopicsSelection()) {
          return;
        }
        void refreshPane(shellState.activeTab);
      },
      onError: () => {
        updateShell({ sseStatus: "reconnecting" });
        render();
      },
    });
  }

  if (liveDom && typeof setTimeout === "function") {
    bootWatchdog = setTimeout(() => {
      showToast("首屏数据加载超时（>6s），请检查本地服务或点击重试", {
        tone: "warn",
        retry: () => void refreshPane(shellState.activeTab),
      });
    }, 6000);
  }

  render();
  void refreshSelectionChips();
  if (shellState.activeTab !== "focus") void refreshPane("focus");
  void refreshPane(shellState.activeTab);
  return {
    api,
    chipBus,
    setTab,
    render,
    refreshPane,
    destroy: () => {
      if (bootWatchdog) clearTimeout(bootWatchdog);
      if (liveDom && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("mouseup", onDocumentMouseUp);
      }
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("keydown", onWindowKeyDown);
      }
      sseSub?.close?.();
    },
  };
}

if (typeof document !== "undefined" && document.getElementById("workbench-root")) {
  bootWorkbench();
}

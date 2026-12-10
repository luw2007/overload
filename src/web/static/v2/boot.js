/** Workbench browser entry point. */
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
import { PluginsViewVNode } from "./views/plugins.js";
import { createPluginsController } from "./plugins-controller.js";
import { createWorkstreamController, filterWorkstreamItems } from "./workstream-controller.js";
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

export function bootWorkbench({
  root = globalThis.document?.getElementById("workbench-root"),
  search = globalThis.location?.search ?? "",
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
  let sseSub = null;
  const themeRoot = globalThis.document?.documentElement;
  try {
    const saved = localStorage.getItem("workbench-theme");
    if (themeRoot && ["light", "dark"].includes(saved)) themeRoot.dataset.theme = saved;
  } catch { /* Storage is optional. */ }

  const paneData = {
    topics: [],
    works: [],
    workDetail: null,
    workFilter: "all",
    activeSubView: "timeline",
    createFormOpen: false,
    timeline: [],
    evidence: null,
    selectionPopover: null,
    memory: { resource: "profile", docKey: "profile/owner", revision: 1, documents: [] },
    governance: {},
    plugins: {
      plugins: [],
      pluginsDir: "",
      pluginErrors: [],
      selectedPluginId: shellState.activeTab === "plugins" ? deepLink.targetId : null,
      activeSubtab: "pages",
      activePageIds: {},
      pageMarkets: {},
      pagePayloads: {},
      pageErrors: {},
      pageLoadingKey: null,
      procLogs: {},
      pluginBusyIds: [],
      pluginLastResults: {},
      pluginSlashOutputs: {},
    },
  };

  function updateShell(patch = {}) {
    shellState = createWorkbenchShellState(patch.activeTab ?? shellState.activeTab, {
      ...shellState, ...patch, chips: chipBus.getChips(),
      paletteSources: {
        topics: paneData.works.length > 0 ? paneData.works : paneData.topics,
        focusItems: focusState.items,
        memoryDocs: paneData.memory.documents,
        plugins: paneData.plugins.plugins,
      },
    });
  }

  function showToast(message, { tone = "error", retry = null } = {}) {
    if (shellState.authRequired) return;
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

  function isEditingPluginConfigForm() {
    if (!liveDom || shellState.activeTab !== "plugins") return false;
    const form = root.querySelector?.('[data-form="plugin-config"]');
    if (!form) return false;
    return Boolean(typeof document !== "undefined" && document.activeElement && form.contains(document.activeElement));
  }

  function hasActiveTopicsSelection() {
    if (!liveDom || shellState.activeTab !== "topics") return false;
    return Boolean(globalThis.window?.getSelection?.()?.toString().trim() || paneData.selectionPopover?.visible);
  }

  function renderActivePaneVNode() {
    switch (shellState.activeTab) {
      case "topics":
        return TopicsViewVNode({
          topics: paneData.topics,
          works: filterWorkstreamItems(paneData),
          workDetail: paneData.workDetail,
          workFilter: paneData.workFilter,
          activeSubView: paneData.activeSubView,
          createFormOpen: paneData.createFormOpen,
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
      case "plugins":
        return PluginsViewVNode(paneData.plugins);
      case "focus":
      default:
        return FocusViewVNode(focusState);
    }
  }

  function render() {
    if (!root) return "";
    const vnode = WorkbenchShellVNode(shellState, shellState.authRequired ? null : renderActivePaneVNode());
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

  function enterAuthGate() {
    clearTimeout(bootWatchdog);
    sseSub?.close?.();
    sseSub = null;
    if (shellState.authRequired) return;
    updateShell({ authRequired: true, authError: null, sseStatus: "locked", toast: null, paletteOpen: false });
    render();
  }

  function refreshError(err, label, retry) {
    if (err?.status === 401) return enterAuthGate();
    showToast(`${label}：${errorText(err, "请求异常")}`, { retry });
  }

  async function refreshSelectionChips() {
    if (typeof fetchImpl !== "function") return;
    try {
      const res = await api.listSelectionChips();
      if (Array.isArray(res?.chips)) {
        chipBus.syncFromServer(res.chips.map(mapServerChip));
      }
    } catch (err) {
      refreshError(err, "同步选区芯片失败", refreshSelectionChips);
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
      refreshError(err, "检测记忆文档版本失败", checkMemoryPreConflict);
    }
  }

  const pluginsCtrl = createPluginsController({
    api,
    pluginsState: paneData.plugins,
    getShellState: () => shellState,
    updateShell,
    render,
    showToast,
    enterAuthGate,
    errorText,
  });
  const workstreamCtrl = createWorkstreamController({
    api,
    paneData,
    chipBus,
    root,
    setTab: (tab, id) => setTab(tab, id),
    refreshTopics: () => refreshPane("topics"),
    render,
    showToast,
    errorText,
  });
  const refreshPlugins = (opts) => pluginsCtrl.refresh(opts);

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
        if (stillSelected() && res && typeof res === "object") {
          paneData.topics = Array.isArray(res.topics) ? res.topics : [];
          paneData.works = Array.isArray(res.works) ? res.works : [];
          paneData.workDetail = res.workDetail ?? null;
          paneData.timeline = Array.isArray(res.timeline) ? res.timeline : [];
          paneData.evidence = res.evidence ?? null;
          updateShell({ activeTargetId: shellState.activeTargetId || res.activeWorkId || res.activeTopicId });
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
        const res = await api.getGovernance();
        if (res && typeof res === "object") {
          paneData.governance = {
            ...paneData.governance,
            receipts: Array.isArray(res.receipts) ? res.receipts : [],
            breaker: res.breaker ?? {},
            takeoverSessions: Array.isArray(res.takeoverSessions) ? res.takeoverSessions : [],
            metrics: res.metrics ?? null,
            executionFabric: res.executionFabric ?? null,
          };
          updateShell();
          render();
        }
      } else if (tab === "plugins") {
        await refreshPlugins({ reloadPage: false });
      }
    } catch (err) {
      refreshError(err, `加载 ${tab} 视图失败`, () => refreshPane(tab));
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
    if (!shellState.authRequired) void refreshPane(tab);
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
    const liveSel = globalThis.window?.getSelection?.()?.toString().trim();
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
    } else if (cmd.action === "palette-go-plugins") {
      if (cmd.targetId) paneData.plugins.selectedPluginId = cmd.targetId;
      setTab("plugins", cmd.targetId || null);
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
    const sel = globalThis.window?.getSelection?.();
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
    const vw = globalThis.window?.innerWidth || 1200;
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

  if (liveDom) globalThis.document?.addEventListener?.("mouseup", onDocumentMouseUp);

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
    root.addEventListener("submit", async (ev) => {
      const form = ev.target;
      if (shellState.authRequired && form?.dataset?.form === "operator-auth") {
        ev.preventDefault();
        const input = form.elements?.token;
        const token = String(input?.value ?? "").trim();
        if (!token) {
          updateShell({ authError: "请输入操作员凭证" });
          return render();
        }
        try {
          await api.createSession({ token });
        } catch (err) {
          const msg = err?.status === 401
            ? "凭证无效，请核对 ~/.overload/web.token 后重试"
            : `解锁失败：${errorText(err, "请检查本地服务状态")}`;
          updateShell({ authError: msg });
          return render();
        }
        if (input) input.value = "";
        updateShell({ authRequired: false, authError: null, toast: null });
        startSession();
        return render();
      }
      if (await workstreamCtrl.handleSubmit(form, ev)) return;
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
      if (await pluginsCtrl.handleSubmit(form, ev)) return;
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
      } else if (workstreamCtrl.handleClick(action, target)) {
        return;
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
      } else if (await pluginsCtrl.handleClick(action, target)) {
        return;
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
    if (shellState.authRequired) return;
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

  globalThis.window?.addEventListener?.("keydown", onWindowKeyDown);

  function connectSse() {
    sseSub?.close?.();
    if (shellState.sseStatus !== "connected") updateShell({ sseStatus: "connecting" });
    if (typeof eventSourceCtor !== "function") return;
    sseSub = api.subscribeEvents({
      onOpen: () => { if (shellState.authRequired) return; updateShell({ sseStatus: "connected" }); render(); },
      onEvent: (category) => {
        if (shellState.authRequired) return;
        const badgeTab = category === "topic" ? "topics" : category;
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
        if (badgeTab === "plugins" && isEditingPluginConfigForm()) {
          return;
        }
        void refreshPane(shellState.activeTab);
      },
      onError: () => {
        if (shellState.authRequired) return;
        updateShell({ sseStatus: "reconnecting" });
        render();
      },
    });
  }

  if (liveDom && typeof setTimeout === "function") {
    bootWatchdog = setTimeout(() => {
      if (shellState.authRequired) return;
      showToast("首屏数据加载超时（>6s），请检查本地服务或点击重试", {
        tone: "warn",
        retry: () => void refreshPane(shellState.activeTab),
      });
    }, 6000);
  }

  function startSession() {
    connectSse();
    void refreshSelectionChips();
    if (shellState.activeTab !== "focus") void refreshPane("focus");
    void refreshPane(shellState.activeTab);
  }
  startSession();
  render();
  return {
    api,
    chipBus,
    setTab,
    render,
    refreshPane,
    destroy: () => {
      if (bootWatchdog) clearTimeout(bootWatchdog);
      if (liveDom) globalThis.document?.removeEventListener?.("mouseup", onDocumentMouseUp);
      globalThis.window?.removeEventListener?.("keydown", onWindowKeyDown);
      sseSub?.close?.();
    },
  };
}

if (typeof document !== "undefined" && document.getElementById("workbench-root")) {
  bootWorkbench();
}

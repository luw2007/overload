/** Selection chip & floating popover controller for Overload 2.0 Workbench. */

import { MAX_SELECTION_CHIPS } from "./shell.js";
import { captureTopicSelectionChip } from "./views/topics.js";

export function mapServerChip(c) {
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

export function createSelectionController({
  api,
  chipBus,
  paneData,
  root,
  liveDom,
  fetchImpl,
  getShellState,
  setTab,
  refreshTopics,
  render,
  showToast,
  refreshError,
  errorText,
}) {
  let cachedSelection = { text: "", topicId: null };

  function resetSelection() {
    cachedSelection = { text: "", topicId: null };
  }

  function getSelectedText() {
    return cachedSelection.text;
  }

  async function refreshSelectionChips() {
    if (typeof fetchImpl !== "function") return;
    try {
      const res = await api.listSelectionChips();
      if (Array.isArray(res?.chips)) {
        chipBus.syncFromServer(res.chips.map(mapServerChip));
      }
    } catch (err) {
      refreshError(err, "同步引用片段失败", refreshSelectionChips);
    }
  }

  async function handleCaptureSelection(topicId) {
    if (chipBus.size >= MAX_SELECTION_CHIPS) {
      showToast(`引用片段已达上限（最多 ${MAX_SELECTION_CHIPS} 条），请先移除或清空后再添加`, { tone: "warn" });
      return;
    }
    const shell = getShellState();
    const list = paneData.works.length > 0 ? paneData.works : paneData.topics;
    const liveSel = globalThis.window?.getSelection?.()?.toString().trim();
    const activeTopic = list.find((t) => t.id === (topicId || cachedSelection.topicId || shell.activeTargetId)) || list[0];
    const fallbackText = liveSel || cachedSelection.text || activeTopic?.summary || activeTopic?.title || `Selected from ${shell.activeTab}`;
    if (!fallbackText) return;

    paneData.selectionPopover = null;
    cachedSelection = { text: "", topicId: null };
    let localChip = null;
    if (activeTopic && shell.activeTab === "topics") {
      localChip = captureTopicSelectionChip(activeTopic, fallbackText, { bus: chipBus });
    }
    try {
      const saved = await api.saveSelectionChip({
        panel: shell.activeTab,
        text: fallbackText,
        sourceRef: activeTopic?.id || shell.activeTargetId || undefined,
        label: activeTopic?.title || shell.activeTab,
      });
      if (saved?.chip) {
        const serverChip = mapServerChip(saved.chip);
        if (localChip && localChip.id !== serverChip.id) chipBus.removeChip(localChip.id);
        chipBus.addChip(serverChip);
      }
    } catch (err) {
      showToast(`保存引用片段失败：${errorText(err, "请求异常")}`, {
        retry: () => void handleCaptureSelection(topicId),
      });
    }
  }

  async function handleComposeChips() {
    const chips = chipBus.getChips();
    if (chips.length === 0) return;
    const shell = getShellState();
    const list = paneData.works.length > 0 ? paneData.works : paneData.topics;
    const topicId =
      (shell.activeTab === "topics" && shell.activeTargetId) ||
      chips.find((c) => c.sourcePane === "topics" && c.topicId)?.topicId ||
      list[0]?.id;
    if (!topicId) return showToast("请先选择一个专题，再组合发送引用片段", { tone: "warn" });
    if (shell.activeTab !== "topics") setTab("topics", topicId);
    try {
      const composed = await api.composeSelection({ chipIds: chips.map((c) => c.id) });
      if (!composed?.composedText) return;
      await api.continueTopic(topicId, { prompt: composed.composedText });
      showToast("已将组合引用片段发送至专题继续推进", { tone: "ok" });
      if (getShellState().activeTab === "topics") void refreshTopics();
    } catch (err) {
      showToast(`组合发送引用片段失败：${errorText(err, "请求异常")}`, {
        retry: () => void handleComposeChips(),
      });
    }
  }

  function updateFloatingSelectionPopover() {
    const shell = getShellState();
    if (!liveDom || shell.activeTab !== "topics") return;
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
    const list = paneData.works.length > 0 ? paneData.works : paneData.topics;
    cachedSelection = { text, topicId: shell.activeTargetId || list[0]?.id || null };
    paneData.selectionPopover = { visible: true, x, y, ...cachedSelection };
    render();
  }

  return {
    resetSelection,
    getSelectedText,
    refreshSelectionChips,
    handleCaptureSelection,
    handleComposeChips,
    updateFloatingSelectionPopover,
  };
}

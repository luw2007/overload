/**
 * Focus attention controller: manages Now/Inbox/Done bucket switching, two-step arm confirmation,
 * optimistic rollback with concurrency guard, live session jump, and drill-down return origin.
 */
import {
  armOrConfirmFocusAction,
  createFocusState,
  handleFocusKey,
  reconcileArmedState,
} from "./views/focus.js";

export function createFocusController({
  api,
  initialBucket = "now",
  getShellState,
  updateShell,
  setTab,
  render,
  syncUrl,
  showToast,
  dismissToast,
  errorText,
}) {
  let state = createFocusState([], { activeBucket: initialBucket || "now" });
  let mutationSeq = 0;
  let stateVersion = 0;
  const inFlightIds = new Set();

  function getState() {
    return state;
  }

  function setState(next) {
    state = next;
  }

  async function refresh() {
    const refreshSeq = ++mutationSeq;
    const res = await api.getFocus();
    if (refreshSeq !== mutationSeq || !Array.isArray(res?.items)) return;

    const shellState = getShellState();
    const targetId = shellState.activeTab === "focus" ? shellState.activeTargetId : null;
    const mergedItems = [
      ...res.items,
      ...(Array.isArray(res.doneItems) ? res.doneItems : []),
    ];
    const next = createFocusState(mergedItems, {
      pendingIds: [...inFlightIds],
      activeBucket: state.activeBucket,
    });
    const { armedAction, invalidated } = reconcileArmedState(state.armedAction, next.items);
    const desiredId = targetId || state.items[state.activeIndex]?.id;
    const idx = next.items.findIndex((item) => item.id === desiredId);
    const opened = next.items.find((item) => item.id === state.openedItemId)?.id;
    state = Object.freeze({
      ...next,
      armedAction,
      backpressure: res.backpressure || null,
      activeIndex: idx < 0 ? next.activeIndex : idx,
      openedItemId: opened || (idx >= 0 ? targetId : null),
    });
    stateVersion += 1;
    updateShell({
      badges: {
        ...shellState.badges,
        focus: next.items.filter((i) => i.status === "pending").length,
      },
    });
    if (invalidated) {
      showToast("决策依据已刷新，之前的二次确认已作废，请重新核对", { tone: "warn" });
    } else {
      render();
    }
  }

  function drillDown(targetTab, targetId, originItemId = null) {
    const shellState = getShellState();
    const originItem = originItemId
      ? state.items.find((i) => i.id === originItemId)
      : state.items[state.activeIndex];
    const returnOrigin = shellState.activeTab === "focus"
      ? {
          tab: "focus",
          focusBucket: state.activeBucket,
          targetId: originItem?.id || state.openedItemId || null,
          label: "返回 Focus 决策卡",
          title: originItem?.title || "",
        }
      : shellState.returnOrigin;
    updateShell({ returnOrigin });
    setTab(targetTab, targetId, { push: true, preserveReturnOrigin: true });
  }

  async function submitDecision(itemId, action) {
    const id = String(itemId || "").trim();
    if (!id || inFlightIds.has(id)) return;
    const keyMap = { approve: "a", deny: "d", defer: "r" };
    const key = keyMap[action];
    if (!key) return;

    const prevFocusState = state;
    const idx = state.items.findIndex((i) => i.id === id);
    if (idx < 0) return;
    const prevItem = state.items[idx];

    const reqSeq = ++mutationSeq;
    inFlightIds.add(id);
    const positioned = { ...state, activeIndex: idx };
    const optimistic = handleFocusKey(positioned, key);
    stateVersion += 1;
    const versionAfterOptimistic = stateVersion;
    state = Object.freeze({
      ...optimistic,
      activeIndex: idx !== prevFocusState.activeIndex && prevFocusState.items[prevFocusState.activeIndex]?.status === "pending"
        ? prevFocusState.activeIndex : optimistic.activeIndex,
      pendingIds: Object.freeze(Array.from(inFlightIds)),
      errorMessage: null,
    });
    render();

    try {
      await api.decideFocusItem({
        itemId: id,
        decision: action,
        ...(typeof prevItem.revision === "number" ? { expectedRevision: prevItem.revision } : {}),
      });
      inFlightIds.delete(id);
      if (getShellState().toast?.tone === "warn") dismissToast();
      state = Object.freeze({
        ...state,
        pendingIds: Object.freeze(Array.from(inFlightIds)),
        errorMessage: null,
      });
      if (reqSeq === mutationSeq) {
        await refresh();
      } else {
        render();
      }
    } catch (err) {
      inFlightIds.delete(id);
      const errMsg = errorText(err, "拍板提交失败，已回滚");
      const restored = stateVersion === versionAfterOptimistic ? prevFocusState : {
        ...state,
        items: Object.freeze(state.items.map((item) => (item.id === id ? prevItem : item))),
      };
      state = Object.freeze({
        ...restored,
        pendingIds: Object.freeze([...inFlightIds]),
        errorMessage: `拍板提交失败 (${action}): ${errMsg}`,
      });
      stateVersion += 1;
      showToast(`拍板提交失败 (${action})：${errMsg}`, {
        retry: () => void submitDecision(id, action),
      });
    }
  }

  async function triggerDecision(itemId, action) {
    const check = armOrConfirmFocusAction(state, itemId, action);
    if (check.status === "missing") return;
    if (check.status === "blocked_unknown") {
      state = check.state;
      showToast("该事项投递结果存疑 (unknown)，严禁自动重放，请先核查目标现场", { tone: "warn" });
      return;
    }
    if (check.status === "armed") {
      state = check.state;
      showToast("高危/不可逆操作：再次按 [a] 或点击按钮确认提交（按 Esc 取消）", { tone: "warn" });
      return;
    }
    state = check.state;
    await submitDecision(itemId, action);
  }

  async function jumpLiveBlockedSession(sessionId, originItemId = null) {
    const sid = String(sessionId || "").trim();
    if (!sid) return;
    try {
      const res = await api.jumpToSession(sid);
      if (res?.ok) {
        showToast(`已直达原阻塞终端现场 (${sid})`, { tone: "ok" });
        return;
      }
      showToast(`未能直达终端 (${sid})，可前往接管台查看`, { tone: "warn" });
    } catch (err) {
      if (err?.status === 404) {
        showToast(`未找到活终端绑定 (${sid})，已为你切换至接管台`, { tone: "warn" });
        drillDown("governance", null, originItemId);
        return;
      }
      showToast(`跳转终端失败：${errorText(err, "请求异常")}`);
    }
  }

  function switchBucket(bucket) {
    const firstIdx = state.items.findIndex((i) => i.bucket === bucket);
    state = Object.freeze({
      ...state,
      activeBucket: bucket,
      activeIndex: firstIdx >= 0 ? firstIdx : state.activeIndex,
      openedItemId: null,
      armedAction: null,
    });
    updateShell({ activeTargetId: null });
    render();
    syncUrl({ push: true });
  }

  function handleClick(action, target) {
    if (action === "jump-topic") {
      drillDown("topics", target.dataset.topicId, target.dataset.originItem);
      return true;
    }
    if (action === "jump-governance") {
      drillDown("governance", null, target.dataset.originItem);
      return true;
    }
    if (action === "jump-session" && target.dataset.sessionId) {
      void jumpLiveBlockedSession(target.dataset.sessionId, target.dataset.itemId);
      return true;
    }
    if (action === "switch-focus-bucket" && target.dataset.bucket) {
      switchBucket(target.dataset.bucket);
      return true;
    }
    if (action === "cancel-arm") {
      state = Object.freeze({ ...state, armedAction: null });
      dismissToast();
      render();
      return true;
    }
    if (action === "open" || action === "select-focus") {
      const idx = state.items.findIndex((i) => i.id === target.dataset.itemId);
      if (idx < 0) return true;
      const keepOpened = action === "select-focus" && Boolean(state.openedItemId);
      state = Object.freeze({
        ...state,
        activeIndex: idx,
        openedItemId: keepOpened ? target.dataset.itemId : state.openedItemId,
      });
      if (action === "open") state = handleFocusKey(state, "Enter");
      else target.focus?.({ preventScroll: true });
      updateShell({ activeTargetId: action === "open" || keepOpened ? target.dataset.itemId : null });
      render();
      syncUrl({ push: true });
      return true;
    }
    if (action === "approve" || action === "deny" || action === "defer") {
      void triggerDecision(target.dataset.itemId, action);
      return true;
    }
    if (action === "check-unknown" && target.dataset.itemId && target.dataset.verdict) {
      void api
        .checkUnknownFocusItem({
          itemId: target.dataset.itemId,
          verdict: target.dataset.verdict,
          ...(target.dataset.attemptId ? { attemptId: target.dataset.attemptId } : {}),
        })
        .then(() => {
          showToast(
            target.dataset.verdict === "seen" ? "已核实生效并归档至 Done" : "已核实未送达并解锁重试",
            { tone: "ok" },
          );
          return refresh();
        })
        .catch((err) => showToast(`核查存疑状态失败：${errorText(err, "请求异常")}`));
      return true;
    }
    return false;
  }

  async function handleSubmit(form, ev) {
    if (form?.dataset?.form !== "focus-clarify") return false;
    ev.preventDefault();
    const itemId = String(form.dataset.itemId || "").trim();
    const input = form.elements?.question;
    const question = String(input?.value || "").trim();
    if (!itemId || !question) return true;
    try {
      await api.clarifyFocusItem({ itemId, question });
      if (input) input.value = "";
      showToast("已记录原位追问（原审批卡保持有效）", { tone: "ok" });
      await refresh();
    } catch (err) {
      showToast(`提交原位追问失败：${errorText(err, "请求异常")}`);
    }
    return true;
  }

  function handleKeyDown(ev) {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const tag = ev.target?.tagName?.toLowerCase?.();
    if (tag === "input" || tag === "textarea" || tag === "select" || ev.target?.isContentEditable) return;
    const decisionKeyMap = { a: "approve", d: "deny", r: "defer" };
    const mappedDecision = decisionKeyMap[ev.key];
    if (mappedDecision) {
      const visible = state.items.filter((i) => i.bucket === state.activeBucket);
      const rawActive = state.items[state.activeIndex];
      const activeItem = rawActive && rawActive.bucket === state.activeBucket ? rawActive : visible[0];
      if (activeItem && activeItem.bucket !== "done") void triggerDecision(activeItem.id, mappedDecision);
      return;
    }
    if (ev.key === "Enter" && (tag === "button" || tag === "a")) return;
    const next = handleFocusKey(state, ev.key);
    if (next !== state) {
      ev.preventDefault?.();
      state = next;
      if (getShellState().activeTargetId || ev.key === "Enter") {
        updateShell({ activeTargetId: ev.key === "Enter" ? next.openedItemId : null });
      }
      render();
      if (ev.key === "Enter") syncUrl({ push: true });
    }
  }

  function openItem(itemId) {
    const idx = state.items.findIndex((i) => i.id === itemId);
    if (idx >= 0) {
      state = Object.freeze({ ...state, activeIndex: idx, openedItemId: itemId });
      render();
    }
  }

  function applyRoute(route) {
    state = Object.freeze({
      ...state,
      activeBucket: route.focusBucket || "now",
      openedItemId: route.targetId,
      armedAction: null,
    });
  }

  return {
    getState,
    setState,
    refresh,
    drillDown,
    triggerDecision,
    submitDecision,
    jumpLiveBlockedSession,
    switchBucket,
    handleClick,
    handleSubmit,
    handleKeyDown,
    openItem,
    applyRoute,
  };
}

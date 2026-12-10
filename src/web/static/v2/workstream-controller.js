/** Controller for unified Workstream (Works + Topics + Tasks + Conversations + Local Sessions). */

export function filterWorkstreamItems(paneData) {
  const raw = paneData.works.length > 0 ? paneData.works : paneData.topics;
  if (paneData.workFilter === "live") {
    return raw.filter(
      (w) =>
        w.runningTaskCount > 0 ||
        w.activeSession?.state === "alive" ||
        w.activeSession?.state === "blocked" ||
        w.kind === "conversation",
    );
  }
  if (paneData.workFilter && paneData.workFilter !== "all") {
    return raw.filter((w) => (w.kind || "topic") === paneData.workFilter);
  }
  return raw;
}

export function createWorkstreamController({ api, paneData, chipBus, root, setTab, refreshTopics, render, syncUrl, showToast, errorText }) {
  async function handleSubmit(form, ev) {
    if (form?.dataset?.form === "work-contract" && form.dataset.workId) {
      ev.preventDefault();
      const workId = form.dataset.workId;
      const objective = String(form.elements?.objective?.value ?? "").trim();
      const decisionOwner = String(form.elements?.decisionOwner?.value ?? "").trim();
      const allowedEffects = String(form.elements?.allowedEffects?.value ?? "").trim();
      const stopCondition = String(form.elements?.stopCondition?.value ?? "").trim();
      const reason = String(form.elements?.reason?.value ?? "").trim();
      const expRev = Number(form.dataset.expectedRevision);
      if (!objective || !decisionOwner) {
        showToast("契约目标与唯一责任人不能为空", { tone: "warn" });
        return true;
      }
      try {
        const res = await api.reviseWorkContract(workId, {
          ...(Number.isSafeInteger(expRev) && expRev >= 1 ? { expectedRevision: expRev } : {}),
          objective,
          decisionOwner,
          ...(allowedEffects ? { allowedEffects } : {}),
          ...(stopCondition ? { stopCondition } : {}),
          ...(reason ? { reason } : {}),
        });
        paneData.contractEditorOpen = false;
        showToast(`契约已更新至 r${res?.revision ?? 1}`, { tone: "ok" });
        await refreshTopics();
      } catch (err) {
        showToast(`保存契约失败：${errorText(err, "请求异常")}`);
      }
      return true;
    }
    if (form?.dataset?.form === "work-handoff" && form.dataset.workId) {
      ev.preventDefault();
      const workId = form.dataset.workId;
      const targetHarness = String(form.elements?.targetHarness?.value ?? "pi").trim();
      const prompt = String(form.elements?.prompt?.value ?? "").trim();
      try {
        await api.handoffWork(workId, { targetHarness, ...(prompt ? { prompt } : {}) });
        if (form.elements?.prompt) form.elements.prompt.value = "";
        showToast(`已发起跨 Harness 交接 → ${targetHarness}`, { tone: "ok" });
        await refreshTopics();
      } catch (err) {
        showToast(`发起交接失败：${errorText(err, "请求异常")}`);
      }
      return true;
    }
    if (form?.dataset?.form !== "create-work") return false;
    ev.preventDefault();
    const title = String(form.elements?.title?.value ?? "").trim();
    const prompt = String(form.elements?.prompt?.value ?? "").trim();
    if (!title) {
      showToast("请输入事项标题", { tone: "warn" });
      return true;
    }
    try {
      const created = await api.createWork({ title, ...(prompt ? { prompt } : {}) });
      paneData.createFormOpen = false;
      paneData.workFilter = "all";
      showToast(`已创建事项：${title}`, { tone: "ok" });
      setTab("topics", created?.workId || null);
    } catch (err) {
      showToast(`创建事项失败：${errorText(err, "请求异常")}`);
    }
    return true;
  }

  function handleClick(action, target) {
    if (action === "filter-work-kind") {
      paneData.workFilter = target.dataset.workFilter || "all";
      render();
      syncUrl?.({ push: true });
      return true;
    }
    if (action === "select-work-subview") {
      paneData.activeSubView = target.dataset.subview || "timeline";
      render();
      syncUrl?.({ push: true });
      return true;
    }
    if (action === "toggle-create-work") {
      paneData.createFormOpen = !paneData.createFormOpen;
      render();
      return true;
    }
    if (action === "toggle-contract-editor") {
      paneData.contractEditorOpen = !paneData.contractEditorOpen;
      render();
      return true;
    }
    if (action === "jump-session" && target.dataset.sessionId) {
      const sid = target.dataset.sessionId;
      api
        .jumpToSession(sid)
        .then((res) => {
          showToast(
            res?.opened
              ? `已唤起本地终端现场（${res.platform || "terminal"}）`
              : `终端跳转未命中：${res?.error || "未找到活跃窗口"}`,
            { tone: res?.opened ? "ok" : "warn" },
          );
        })
        .catch((err) => showToast(`唤起本地终端失败：${errorText(err, "请确认本地终端绑定存在")}`, { tone: "warn" }));
      return true;
    }
    if (action === "takeover-session" && target.dataset.sessionId) {
      const sid = target.dataset.sessionId;
      const title = target.dataset.title || sid;
      api
        .createTakeoverSession({ sessionId: sid, title })
        .then(() => {
          paneData.governance.filter = "sessions";
          showToast(`已创建 noVNC 接管会话：${sid}`, { tone: "ok" });
          setTab("governance", null);
        })
        .catch((err) => showToast(`创建接管会话失败：${errorText(err, "请求异常")}`));
      return true;
    }
    if (action === "archive-work" && target.dataset.workId) {
      api
        .archiveWork(target.dataset.workId)
        .then(() => {
          showToast("已归档并触发 INV-05 写锁", { tone: "ok" });
          return refreshTopics();
        })
        .catch((err) => showToast(`归档失败：${errorText(err, "请求异常")}`));
      return true;
    }
    if (action === "continue-topic" && target.dataset.topicId) {
      const topicId = target.dataset.topicId;
      const chips = chipBus.getChips();
      const input = root.querySelector?.('[data-field="topic-continue-prompt"]');
      const text = input?.value || "";
      const prompt = [text.trim(), ...chips.map((c) => c.mention)].filter(Boolean).join("\n") || undefined;
      const matched = paneData.works.find((w) => w.id === topicId);
      const run = () =>
        matched && matched.kind !== "topic"
          ? api.continueWork(topicId, { prompt })
          : api.continueTopic(topicId, { prompt });
      run()
        .then(() => {
          if (input?.value === text) input.value = "";
          return refreshTopics();
        })
        .catch((err) => {
          showToast(`继续推进失败：${errorText(err, "请求异常")}`, {
            retry: () => void run().then(() => refreshTopics()),
          });
        });
      return true;
    }
    return false;
  }

  return { handleSubmit, handleClick };
}

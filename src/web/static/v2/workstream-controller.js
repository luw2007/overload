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

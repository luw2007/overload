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

export function createWorkstreamController({
  api,
  paneData,
  chipBus,
  root,
  getActiveTab,
  setTab,
  refreshTopics,
  render,
  syncUrl,
  showToast,
  errorText,
}) {
  let livePollTimer = null;
  let copyResetTimer = null;

  function patchUi(patch) {
    paneData.handoffUi = { ...(paneData.handoffUi || {}), ...patch };
  }

  function clearLivePoll() {
    if (livePollTimer) {
      clearTimeout(livePollTimer);
      livePollTimer = null;
    }
  }

  const onComposerKeyDown = (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter" && ev.target?.dataset?.field === "work-turn-input") {
      const form = ev.target.closest?.('form[data-form="work-turn-send"]');
      if (form) {
        ev.preventDefault();
        if (typeof form.requestSubmit === "function") form.requestSubmit();
        else void handleSubmit(form, ev);
      }
    }
  };
  root?.addEventListener?.("keydown", onComposerKeyDown);

  function destroy() {
    clearLivePoll();
    if (copyResetTimer) {
      clearTimeout(copyResetTimer);
      copyResetTimer = null;
    }
    root?.removeEventListener?.("keydown", onComposerKeyDown);
  }

  function hasLiveConversationTurn() {
    const convs = paneData.workDetail?.conversations;
    if (!Array.isArray(convs)) return false;
    return convs.some((c) =>
      Array.isArray(c.turns) &&
      c.turns.some((t) => t.state === "queued" || t.state === "submitting" || t.state === "running"),
    );
  }

  function syncLivePoll() {
    clearLivePoll();
    const activeTab = typeof getActiveTab === "function" ? getActiveTab() : "topics";
    if (activeTab !== "topics" || paneData.activeSubView !== "conversations" || !hasLiveConversationTurn()) {
      return;
    }
    livePollTimer = setTimeout(() => {
      livePollTimer = null;
      const focused = globalThis.document?.activeElement;
      if (focused?.dataset?.field === "work-turn-input") {
        syncLivePoll();
        return;
      }
      void refreshTopics();
    }, 2500);
  }

  async function handleSubmit(form, ev) {
    if (form?.dataset?.form === "work-turn-send" && form.dataset.workId) {
      ev.preventDefault();
      const workId = form.dataset.workId;
      const rawText = String(form.elements?.text?.value ?? "").trim();
      if (!rawText) {
        showToast("请输入要发送的对话内容", { tone: "warn" });
        return true;
      }
      const chips = chipBus.getChips();
      const text = [rawText, ...chips.map((c) => c.mention)].filter(Boolean).join("\n");
      const convSelect = String(form.elements?.conversationId?.value ?? "").trim();
      const createNewConversation = !convSelect || convSelect === "__new__";

      // Optimistic UI: append local sending turn immediately & clear composer, rollback on failure.
      const prevDetail = paneData.workDetail;
      const optTurnId = `opt-turn-${Date.now()}`;
      if (paneData.workDetail) {
        const prevConvs = Array.isArray(paneData.workDetail.conversations) ? paneData.workDetail.conversations : [];
        let nextConvs;
        if (!createNewConversation && prevConvs.some((c) => c.conversationId === convSelect)) {
          nextConvs = prevConvs.map((c) => {
            if (c.conversationId !== convSelect) return c;
            const maxSeq = (c.turns || []).reduce((m, t) => Math.max(m, Number(t.sequence || 0)), 0);
            return {
              ...c,
              turns: [
                ...(c.turns || []),
                { turnId: optTurnId, conversationId: c.conversationId, sequence: maxSeq + 1, text, state: "sending", createdAt: new Date().toISOString(), optimistic: true },
              ],
            };
          });
        } else {
          const tempConvId = `opt-conv-${Date.now()}`;
          nextConvs = [
            {
              conversationId: tempConvId,
              workId,
              channel: "web",
              anchor: {},
              createdAt: new Date().toISOString(),
              turns: [{ turnId: optTurnId, conversationId: tempConvId, sequence: 1, text, state: "sending", createdAt: new Date().toISOString(), optimistic: true }],
            },
            ...prevConvs,
          ];
        }
        paneData.workDetail = { ...paneData.workDetail, conversations: nextConvs };
      }
      if (form.elements?.text) form.elements.text.value = "";
      render();

      try {
        const res = await api.sendWorkTurn(workId, {
          text,
          ...(createNewConversation ? { createNewConversation: true } : { conversationId: convSelect }),
        });
        showToast(
          res?.queuedBehindActive
            ? `已排队 Turn #${res.sequence}，等待当前轮次完成后自动执行`
            : `已发送 Turn #${res?.sequence ?? 1}，正在唤醒本地 Broker 执行`,
          { tone: "ok" },
        );
        await refreshTopics();
      } catch (err) {
        paneData.workDetail = prevDetail;
        render();
        const ta = root?.querySelector?.('[data-field="work-turn-input"]');
        if (ta && !ta.value) ta.value = rawText;
        if (err?.status === 409 && err?.payload?.error === "session_blocked") {
          showToast("当前会话处于阻塞等待状态，请点击「唤起本地终端现场」或前往 Focus 处理", { tone: "warn" });
        } else {
          showToast(`发送对话失败，已保留原输入：${errorText(err, "请求异常")}`);
        }
      }
      return true;
    }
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
      const prevDetail = paneData.workDetail;
      paneData.contractEditorOpen = false;
      if (paneData.workDetail) {
        paneData.workDetail = {
          ...paneData.workDetail,
          contract: {
            ...(paneData.workDetail.contract || {}),
            objective,
            decision_owner: decisionOwner,
          },
        };
      }
      render();
      try {
        const res = await api.reviseWorkContract(workId, {
          ...(Number.isSafeInteger(expRev) && expRev >= 1 ? { expectedRevision: expRev } : {}),
          objective,
          decisionOwner,
          ...(allowedEffects ? { allowedEffects } : {}),
          ...(stopCondition ? { stopCondition } : {}),
          ...(reason ? { reason } : {}),
        });
        showToast(`契约已更新至 r${res?.revision ?? 1}`, { tone: "ok" });
        await refreshTopics();
      } catch (err) {
        paneData.workDetail = prevDetail;
        paneData.contractEditorOpen = true;
        render();
        showToast(`保存契约失败，已回滚：${errorText(err, "请求异常")}`);
      }
      return true;
    }
    if (form?.dataset?.form === "work-handoff" && form.dataset.workId) {
      ev.preventDefault();
      const workId = form.dataset.workId;
      const targetHarness = String(form.elements?.targetHarness?.value ?? "pi").trim();
      const prompt = String(form.elements?.prompt?.value ?? "").trim();
      const isolate = Boolean(form.elements?.isolate?.checked);
      const overrideReason = String(form.elements?.overrideReason?.value ?? "").trim();
      patchUi({ busyOp: "prepare" });
      render();
      try {
        const res = await api.handoffWork(workId, {
          targetHarness,
          ...(prompt ? { prompt } : {}),
          isolate,
          ...(overrideReason ? { overrideReason } : {}),
        });
        if (form.elements?.prompt) form.elements.prompt.value = "";
        if (form.elements?.overrideReason) form.elements.overrideReason.value = "";
        patchUi({
          busyOp: null,
          confirmingHandoffId: res?.handoffId || null,
          advancedOpen: false,
          isolateRequired: false,
          isolateHint: null,
        });
        showToast(`已准备交接包 → ${targetHarness}，请核对下方信息后确认启动`, { tone: "ok" });
        await refreshTopics();
      } catch (err) {
        patchUi({ busyOp: null });
        const code = err?.payload?.error || err?.message;
        if (err?.status === 409 && (err?.payload?.requiresIsolate || code === "confirmation_required")) {
          patchUi({
            advancedOpen: true,
            isolateRequired: true,
            isolateHint: `预检返回 ${code}：需要勾选「隔离 git worktree」并填写确认理由后再准备交接包。`,
          });
          showToast("原现场无法直接同目录接管，请勾选隔离 worktree 并填写确认理由", { tone: "warn" });
          render();
        } else if (err?.status === 409 && (code === "blocked_on_ask" || code === "source_running")) {
          render();
          showToast(
            code === "blocked_on_ask"
              ? "原会话正在阻塞等待确认（blocked_on_ask），请直接唤起本地终端处理，禁止强行交接"
              : "原会话仍在运行中（source_running），请先等待结束或唤起本地终端查看",
            { tone: "warn" },
          );
        } else if (err?.status === 409 && code === "inflight_handoff") {
          showToast("该事项已有进行中的交接记录，请先在下方确认启动或放弃它", { tone: "warn" });
          await refreshTopics();
        } else {
          render();
          showToast(`准备交接包失败：${errorText(err, "请求异常")}`);
        }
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
      syncLivePoll();
      return true;
    }
    if (action === "copy-anchor" && target.dataset.fullId) {
      const fullId = target.dataset.fullId;
      try {
        Promise.resolve(globalThis.navigator?.clipboard?.writeText?.(fullId)).catch(() => {});
      } catch {}
      patchUi({ copiedId: fullId });
      render();
      if (copyResetTimer) clearTimeout(copyResetTimer);
      copyResetTimer = setTimeout(() => {
        copyResetTimer = null;
        if (paneData.handoffUi?.copiedId === fullId) {
          patchUi({ copiedId: null });
          render();
        }
      }, 1600);
      showToast(`已复制锚点：${fullId}`, { tone: "ok" });
      return true;
    }
    if (action === "toggle-handoff-advanced") {
      patchUi({ advancedOpen: !paneData.handoffUi?.advancedOpen });
      render();
      return true;
    }
    if (action === "toggle-turn-expand" && target.dataset.turnId) {
      const tid = target.dataset.turnId;
      const cur = paneData.handoffUi?.expandedTurnIds || {};
      patchUi({ expandedTurnIds: { ...cur, [tid]: !cur[tid] } });
      render();
      return true;
    }
    if (action === "arm-launch-handoff" && target.dataset.handoffId) {
      patchUi({ confirmingHandoffId: target.dataset.handoffId });
      render();
      return true;
    }
    if (action === "cancel-launch-confirm") {
      patchUi({ confirmingHandoffId: null });
      render();
      return true;
    }
    if (action === "confirm-launch-handoff" && target.dataset.workId && target.dataset.handoffId) {
      const workId = target.dataset.workId;
      const handoffId = target.dataset.handoffId;
      patchUi({ busyOp: `launch:${handoffId}` });
      render();
      api
        .launchWorkHandoff(workId, handoffId, { confirmed: true })
        .then((res) => {
          patchUi({ busyOp: null, confirmingHandoffId: null });
          const tone = res?.state === "launching" ? "ok" : "warn";
          const msg =
            res?.state === "launching"
              ? `交接已启动（${res.receipt || `attempt #${res.attemptNo}`}）`
              : res?.state === "launch_unknown"
                ? "交接启动结果未知，已暂停自动重试，请核实进程或放弃"
                : `交接启动未生效：${res?.outcome || "failed_no_effect"}`;
          showToast(msg, { tone });
          return refreshTopics();
        })
        .catch((err) => {
          patchUi({ busyOp: null });
          render();
          showToast(`启动交接失败：${errorText(err, "请求异常")}`);
        });
      return true;
    }
    if (action === "abandon-handoff" && target.dataset.workId && target.dataset.handoffId) {
      const workId = target.dataset.workId;
      const handoffId = target.dataset.handoffId;
      const prevDetail = paneData.workDetail;
      if (paneData.workDetail?.handoffs) {
        paneData.workDetail = {
          ...paneData.workDetail,
          handoffs: paneData.workDetail.handoffs.map((h) =>
            h.handoffId === handoffId ? { ...h, state: "abandoned", optimistic: true } : h,
          ),
        };
      }
      patchUi({ confirmingHandoffId: null });
      render();
      api
        .abandonWorkHandoff(workId, handoffId, { reason: "工作台操作员手动放弃" })
        .then(() => {
          showToast("已放弃该交接记录", { tone: "ok" });
          return refreshTopics();
        })
        .catch((err) => {
          paneData.workDetail = prevDetail;
          render();
          showToast(`放弃交接失败，已回滚：${errorText(err, "请求异常")}`);
        });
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
      const payload = {
        ...(target.dataset.mode ? { mode: target.dataset.mode } : {}),
        ...(target.dataset.surface ? { surface: target.dataset.surface } : {}),
        ...(target.dataset.cwd ? { cwd: target.dataset.cwd } : {}),
        ...(target.dataset.runtime ? { runtime: target.dataset.runtime } : {}),
      };
      api
        .jumpToSession(sid, payload)
        .then((res) => {
          showToast(
            res?.detail ||
              (res?.opened
                ? `已打开本地现场（${res.platform || "local"} · ${res.action || "focused"}）`
                : `唤起未命中：${res?.error || "未找到活跃窗口"}`),
            { tone: res?.opened ? "ok" : "warn" },
          );
        })
        .catch((err) => {
          const detail = err?.payload?.detail || err?.payload?.error || errorText(err, "请确认本地终端或 Antigravity 已安装");
          showToast(`唤起现场提示：${detail}`, { tone: "warn" });
        });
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
      const wid = target.dataset.workId;
      const prevWorks = paneData.works;
      const prevDetail = paneData.workDetail;
      paneData.works = (paneData.works || []).map((w) =>
        w.id === wid ? { ...w, archived: true, allowAgentWrites: false } : w,
      );
      if (paneData.workDetail?.work?.id === wid) {
        paneData.workDetail = {
          ...paneData.workDetail,
          work: { ...paneData.workDetail.work, archived: true, allowAgentWrites: false },
        };
      }
      render();
      api
        .archiveWork(wid)
        .then(() => {
          showToast("已归档为只读（禁止 Agent 修改）", { tone: "ok" });
          return refreshTopics();
        })
        .catch((err) => {
          paneData.works = prevWorks;
          paneData.workDetail = prevDetail;
          render();
          showToast(`归档失败，已回滚：${errorText(err, "请求异常")}`);
        });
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

  return { handleSubmit, handleClick, syncLivePoll, destroy };
}

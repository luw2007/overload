/**
 * Sub-view panels and interactive Contract / Execution Fabric cards for Unified Workstream.
 */

import { formatTimestamp } from "../format.js";
import { h } from "../vendor/preact-lite.js";

function isLocked(topic) {
  if (!topic || typeof topic !== "object") return false;
  if (topic.allowAgentWrites === false || topic.allow_agent_writes === false || topic.allow_agent_writes === 0) {
    return true;
  }
  return Boolean(topic.archived);
}

export function renderTasksSubViewVNode(tasks = []) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return h("p", { class: "v2-empty" }, "该事项暂无拆解执行任务");
  }
  return h(
    "ul",
    { class: "v2-subview-list", "data-subview-panel": "tasks" },
    tasks.map((task) =>
      h(
        "li",
        { key: task.taskId, class: "v2-subview-card", "data-task-id": task.taskId, "data-task-mode": task.mode },
        h(
          "div",
          { class: "v2-subview-card__head" },
          h("strong", null, task.title || task.taskId),
          h("span", { class: "v2-badge" }, task.status),
          h("span", { class: "v2-badge v2-badge--muted" }, task.mode === "managed_worktree" ? "Worktree 托管" : "Proactive 步骤"),
          h("span", { class: "v2-mono v2-subview-card__meta" }, `尝试 ${task.attempts}`),
        ),
        task.branch || task.cwd
          ? h(
              "div",
              { class: "v2-subview-card__path v2-mono" },
              [task.branch ? `branch:${task.branch}` : null, task.cwd].filter(Boolean).join(" · "),
            )
          : null,
        task.error ? h("p", { class: "v2-alert v2-alert--danger" }, task.error) : null,
        Array.isArray(task.runs) && task.runs.length > 0
          ? h(
              "ol",
              { class: "v2-run-list" },
              task.runs.map((run) =>
                h(
                  "li",
                  { key: run.runId, class: "v2-run-row" },
                  h("span", { class: "v2-mono" }, `Run #${run.attempt}`),
                  h("span", { class: "v2-badge v2-badge--muted" }, run.harnessId || run.runtime),
                  h("span", { class: "v2-badge" }, run.status),
                  run.startedAt ? h("time", { title: run.startedAt }, formatTimestamp(run.startedAt)) : null,
                  run.error ? h("span", { class: "v2-run-row__err" }, run.error) : null,
                ),
              ),
            )
          : null,
      ),
    ),
  );
}

export function renderConversationsSubViewVNode(conversations = [], sessions = []) {
  const blockedSession = (sessions || []).find((s) => s.state === "blocked");
  const blockedBanner = blockedSession
    ? h(
        "div",
        { class: "v2-alert v2-alert--warning", "data-live-blocked-banner": "true" },
        `活会话 ${blockedSession.stableId} 正在阻塞等待（${blockedSession.terminalApp || blockedSession.host}）。按 AGENTS 原则 6，请直接前往原终端现场处理，勿静默重启。`,
      )
    : null;

  if (!Array.isArray(conversations) || conversations.length === 0) {
    return h(
      "div",
      { "data-subview-panel": "conversations" },
      blockedBanner,
      h("p", { class: "v2-empty" }, "该事项暂未绑定外部或网页对话线程"),
    );
  }

  return h(
    "div",
    { class: "v2-subview-stack", "data-subview-panel": "conversations" },
    blockedBanner,
    conversations.map((conv) =>
      h(
        "article",
        { key: conv.conversationId, class: "v2-subview-card", "data-conversation-id": conv.conversationId },
        h(
          "header",
          { class: "v2-subview-card__head" },
          h("strong", null, `${conv.channel === "feishu" ? "飞书线程" : "对话线程"} · ${conv.conversationId.slice(0, 12)}`),
          conv.anchor?.rootMessageId ? h("span", { class: "v2-anchor-badge v2-anchor-badge--om" }, conv.anchor.rootMessageId) : null,
          conv.model ? h("span", { class: "v2-badge v2-badge--muted" }, `${conv.provider ? `${conv.provider}/` : ""}${conv.model}`) : null,
        ),
        Array.isArray(conv.turns) && conv.turns.length > 0
          ? h(
              "ol",
              { class: "v2-turn-list" },
              conv.turns.map((turn) =>
                h(
                  "li",
                  { key: turn.turnId, class: "v2-turn-row", "data-turn-state": turn.state },
                  h(
                    "div",
                    { class: "v2-timeline-entry__meta" },
                    h("span", { class: "v2-badge" }, `Turn #${turn.sequence}`),
                    h("span", { class: "v2-badge v2-badge--muted" }, turn.state),
                    turn.createdAt ? h("time", { title: turn.createdAt }, formatTimestamp(turn.createdAt)) : null,
                  ),
                  h("p", { class: "v2-turn-row__input" }, turn.text),
                  turn.output ? h("p", { class: "v2-turn-row__output" }, turn.output) : null,
                  turn.reason ? h("p", { class: "v2-turn-row__reason" }, turn.reason) : null,
                ),
              ),
            )
          : h("p", { class: "v2-empty" }, "暂无轮次记录"),
      ),
    ),
  );
}

export function renderSessionsSubViewVNode(sessions = [], activeTopic = null) {
  const locked = isLocked(activeTopic);
  const handoffBar =
    activeTopic && !locked
      ? h(
          "form",
          { class: "v2-handoff-form", "data-form": "work-handoff", "data-work-id": activeTopic.id },
          h("span", { class: "v2-handoff-form__label" }, "跨 Harness 交接"),
          h(
            "select",
            { name: "targetHarness", "aria-label": "目标 Code Agent Harness" },
            h("option", { value: "pi" }, "Pi (Managed Broker)"),
            h("option", { value: "claude" }, "Claude Code"),
            h("option", { value: "omp" }, "OMP Agent"),
            h("option", { value: "codex" }, "Codex CLI"),
          ),
          h("input", {
            name: "prompt",
            type: "text",
            placeholder: "交接说明（可选：保留当前工作区与上下文）",
            "aria-label": "交接说明",
          }),
          h("button", { type: "submit", class: "v2-btn--primary v2-btn--compact" }, "发起交接"),
        )
      : null;

  if (!Array.isArray(sessions) || sessions.length === 0) {
    return h(
      "div",
      { class: "v2-subview-stack", "data-subview-panel": "sessions" },
      handoffBar,
      h("p", { class: "v2-empty" }, "暂无绑定的本地算力会话（Session）"),
    );
  }
  return h(
    "div",
    { class: "v2-subview-stack", "data-subview-panel": "sessions" },
    handoffBar,
    h(
      "ul",
      { class: "v2-subview-list" },
      sessions.map((sess) =>
        h(
          "li",
          { key: sess.stableId, class: "v2-subview-card", "data-session-stable-id": sess.stableId },
          h(
            "div",
            { class: "v2-subview-card__head" },
            h("code", { class: "v2-mono" }, sess.stableId),
            h("span", { class: `v2-badge v2-badge--${sess.state === "alive" ? "ok" : sess.state === "blocked" ? "warning" : "muted"}` }, sess.state),
            h("span", { class: "v2-badge" }, `Harness: ${sess.harnessId}`),
            sess.modelId ? h("span", { class: "v2-badge v2-badge--muted" }, `Model: ${sess.modelId}`) : null,
          ),
          h(
            "dl",
            { class: "v2-evidence-meta" },
            h("dt", null, "Host"),
            h("dd", null, sess.host || "local"),
            sess.cwd ? [h("dt", { key: "dt-cwd" }, "Workspace"), h("dd", { key: "dd-cwd", class: "v2-mono" }, sess.cwd)] : null,
            sess.branch ? [h("dt", { key: "dt-br" }, "Branch"), h("dd", { key: "dd-br", class: "v2-mono" }, sess.branch)] : null,
            sess.terminalApp || sess.terminalTty
              ? [h("dt", { key: "dt-term" }, "Terminal"), h("dd", { key: "dd-term", class: "v2-mono" }, [sess.terminalApp, sess.terminalTty].filter(Boolean).join(" · "))]
              : null,
            sess.pid ? [h("dt", { key: "dt-pid" }, "PID"), h("dd", { key: "dd-pid", class: "v2-mono" }, String(sess.pid))] : null,
          ),
          h(
            "div",
            { class: "v2-session-actions" },
            h(
              "button",
              {
                type: "button",
                class: "v2-btn--primary v2-btn--compact",
                "data-action": "jump-session",
                "data-session-id": sess.stableId,
              },
              "唤起本地终端",
            ),
            h(
              "button",
              {
                type: "button",
                class: "v2-btn--ghost v2-btn--compact",
                "data-action": "takeover-session",
                "data-session-id": sess.stableId,
                "data-title": activeTopic?.title || sess.stableId,
              },
              "发起 noVNC 接管 →",
            ),
          ),
        ),
      ),
    ),
  );
}

export function renderWorkSummaryCardVNode(activeTopic, workDetail, contractEditorOpen = false) {
  if (!activeTopic) return null;
  const locked = isLocked(activeTopic);
  const contract = workDetail?.contract || null;
  const objective = contract?.objective || contract?.goal || "";
  const acceptance = Array.isArray(contract?.acceptance) ? contract.acceptance : [];
  const nonGoals = Array.isArray(contract?.non_goals) ? contract.non_goals : [];
  const allowedEffectsText = Array.isArray(contract?.scope?.allowed_effects) ? contract.scope.allowed_effects.join(", ") : "";
  const stopCondText = contract?.stop_conditions?.[0]?.description || "";
  const firstSession = workDetail?.sessions?.[0] || activeTopic.activeSession || null;
  const attentionItems = Array.isArray(workDetail?.attentionItems) ? workDetail.attentionItems : [];

  return h(
    "section",
    { class: "v2-work-meta-card", "data-section": "work-contract-fabric" },
    h(
      "div",
      { class: "v2-work-meta-card__head" },
      h("h3", null, "契约与执行底座"),
      activeTopic.contractRevision ? h("span", { class: "v2-badge" }, `r${activeTopic.contractRevision}`) : null,
      activeTopic.state ? h("span", { class: "v2-badge v2-badge--muted" }, activeTopic.state) : null,
      !locked
        ? h(
            "button",
            {
              type: "button",
              class: "v2-btn--ghost v2-btn--compact",
              "data-action": "toggle-contract-editor",
              "aria-expanded": String(Boolean(contractEditorOpen)),
            },
            contractEditorOpen ? "收起" : contract ? "修订契约" : "+ 设定契约",
          )
        : null,
    ),
    objective ? h("p", { class: "v2-work-meta-card__goal" }, objective) : null,
    contract?.decision_owner
      ? h("div", { class: "v2-work-meta-card__owner" }, `责任人：${contract.decision_owner}${allowedEffectsText ? ` · 授权：${allowedEffectsText}` : ""}`)
      : null,
    acceptance.length > 0
      ? h(
          "dl",
          { class: "v2-evidence-meta" },
          h("dt", null, "验收标准"),
          h("dd", null, acceptance.map((a) => a?.description || a?.id).filter(Boolean).join("；")),
          nonGoals.length > 0 ? [h("dt", { key: "ng-dt" }, "非目标"), h("dd", { key: "ng-dd" }, nonGoals.join("；"))] : null,
        )
      : null,
    contractEditorOpen && !locked
      ? h(
          "form",
          {
            class: "v2-contract-form",
            "data-form": "work-contract",
            "data-work-id": activeTopic.id,
            "data-expected-revision": activeTopic.contractRevision ? String(activeTopic.contractRevision) : "",
          },
          h("input", {
            name: "objective",
            type: "text",
            value: objective || activeTopic.title || "",
            placeholder: "契约目标 (objective)",
            "aria-label": "契约目标",
            required: true,
          }),
          h("input", {
            name: "decisionOwner",
            type: "text",
            value: contract?.decision_owner || "owner",
            placeholder: "唯一责任人 (decision_owner)",
            "aria-label": "唯一责任人",
            required: true,
          }),
          h("input", {
            name: "allowedEffects",
            type: "text",
            value: allowedEffectsText,
            placeholder: "允许副作用（逗号分隔，如 git_push, lark_message）",
            "aria-label": "允许副作用",
          }),
          h("input", {
            name: "stopCondition",
            type: "text",
            value: stopCondText,
            placeholder: "停止条件（触发即暂停交人）",
            "aria-label": "停止条件",
          }),
          h("input", {
            name: "reason",
            type: "text",
            placeholder: "修订原因（留空则记录默认说明）",
            "aria-label": "修订原因",
          }),
          h(
            "div",
            { class: "v2-work-create-form__actions" },
            h("button", { type: "submit", class: "v2-btn--primary v2-btn--compact" }, "保存契约"),
            h("button", { type: "button", class: "v2-btn--ghost v2-btn--compact", "data-action": "toggle-contract-editor" }, "取消"),
          ),
        )
      : null,
    firstSession
      ? h(
          "dl",
          { class: "v2-evidence-meta" },
          h("dt", null, "Harness"),
          h("dd", null, firstSession.harnessId || "—"),
          firstSession.modelId ? [h("dt", { key: "m-dt" }, "Model"), h("dd", { key: "m-dd" }, firstSession.modelId)] : null,
          firstSession.cwd ? [h("dt", { key: "w-dt" }, "Local"), h("dd", { key: "w-dd", class: "v2-mono" }, firstSession.cwd)] : null,
        )
      : null,
    attentionItems.length > 0
      ? h(
          "div",
          { class: "v2-work-meta-card__attn" },
          h("span", { class: "v2-badge v2-badge--warning" }, `${attentionItems.length} 项待决卡在 Focus`),
          h(
            "ul",
            { class: "v2-subview-list" },
            attentionItems.map((item) =>
              h(
                "li",
                { key: item.itemId, class: "v2-subview-card", "data-attention-item-id": item.itemId },
                h("strong", null, item.conclusion || item.itemId),
                item.trigger ? h("p", { class: "v2-topic-row__summary" }, item.trigger) : null,
                h(
                  "button",
                  {
                    type: "button",
                    class: "v2-btn--subtle",
                    "data-action": "jump-focus",
                    "data-item-id": item.itemId,
                  },
                  "前往 Focus 处理 →",
                ),
              ),
            ),
          ),
        )
      : null,
  );
}

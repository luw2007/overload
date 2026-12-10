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

const TURN_STATE_LABELS = Object.freeze({
  sending: "发送中…",
  queued: "排队中",
  submitting: "提交中",
  running: "运行中",
  blocked: "阻塞等待",
  cancelling: "取消中",
  completed: "已完成",
  failed: "失败",
  unknown: "结果未知",
});

function formatShortAnchor(id, kind = "om") {
  const raw = String(id || "").trim();
  if (!raw) return "";
  if (raw.length <= 14) return raw;
  return `${kind === "omt" ? "线程" : "飞书"} · …${raw.slice(-6)}`;
}

function isLongOutput(text) {
  if (!text) return false;
  return text.length > 1000 || text.split("\n").length > 18;
}

function previewLongOutput(text) {
  const lines = String(text || "").split("\n");
  if (lines.length > 16) return `${lines.slice(0, 16).join("\n")}\n…`;
  return `${String(text).slice(0, 960)}…`;
}

const HANDOFF_STATE_LABELS = Object.freeze({
  ready_to_launch: "待确认启动",
  launching: "启动中",
  launch_unknown: "结果未知（禁重试）",
  bound: "已绑定新会话",
  ended: "已结束",
  abandoned: "已放弃",
  stale: "已失效",
  launch_failed: "启动失败",
});

export function renderConversationsSubViewVNode(conversations = [], sessions = [], activeTopic = null, ui = {}) {
  const locked = isLocked(activeTopic);
  const copiedId = ui?.copiedId || null;
  const expandedTurnIds = ui?.expandedTurnIds || {};
  const blockedSession = (sessions || []).find((s) => s.state === "blocked");
  const hasBlockedTurn = (conversations || []).some((c) => (c.turns || []).some((t) => t.state === "blocked"));
  const hasActiveTurn = (conversations || []).some((c) =>
    (c.turns || []).some((t) => t.state === "sending" || t.state === "queued" || t.state === "submitting" || t.state === "running"),
  );
  const blockedBanner =
    blockedSession || hasBlockedTurn
      ? h(
          "div",
          { class: "v2-alert v2-alert--warning v2-blocked-banner", "data-live-blocked-banner": "true" },
          h(
            "span",
            null,
            blockedSession
              ? `活会话 ${blockedSession.stableId} 正在阻塞等待（${blockedSession.terminalApp || blockedSession.host}）。按 AGENTS 原则 6，请直接前往原终端现场处理，勿静默重启。`
              : "当前对话线程有轮次正在阻塞等待审批或提问，请前往 Focus 或原终端处理，勿静默重启。",
          ),
          blockedSession
            ? h(
                "button",
                {
                  type: "button",
                  class: "v2-btn--primary v2-btn--compact",
                  "data-action": "jump-session",
                  "data-session-id": blockedSession.stableId,
                },
                "唤起本地终端现场",
              )
            : null,
        )
      : null;

  const defaultConv = (conversations || []).find((c) => c.channel === "web") || conversations[0] || null;
  const composer =
    activeTopic && !locked
      ? h(
          "form",
          {
            class: "v2-chat-composer",
            "data-form": "work-turn-send",
            "data-work-id": activeTopic.id,
          },
          h(
            "div",
            { class: "v2-chat-composer__bar" },
            h("span", { class: "v2-handoff-form__label" }, "直接对话"),
            h(
              "select",
              { name: "conversationId", "aria-label": "目标对话线程" },
              ...(conversations || []).map((c) =>
                h(
                  "option",
                  {
                    key: c.conversationId,
                    value: c.conversationId,
                    selected: defaultConv?.conversationId === c.conversationId,
                  },
                  `${c.channel === "feishu" ? "飞书线程" : c.channel === "web" ? "Web 对话" : "对话"} · ${c.conversationId.slice(0, 8)} (${(c.turns || []).length} 轮)`,
                ),
              ),
              h("option", { value: "__new__", selected: !defaultConv }, "+ 新建 Web 对话线程"),
            ),
            hasActiveTurn
              ? h("span", { class: "v2-badge v2-badge--ok", "data-live-turn-poll": "true" }, "执行中 · 自动同步输出")
              : null,
          ),
          h("textarea", {
            name: "text",
            rows: 2,
            "data-field": "work-turn-input",
            placeholder: "直接发送消息给当前会话（保存后由本地 Broker 实时接管执行；阻塞态活会话请点上方唤起原终端）",
            "aria-label": "对话消息输入",
            required: true,
          }),
          h(
            "div",
            { class: "v2-chat-composer__foot" },
            h("span", { class: "v2-chat-composer__hint" }, "写入后立即唤醒本地 Broker 执行并原地回流"),
            h(
              "button",
              { type: "submit", class: "v2-btn--primary v2-btn--compact" },
              "发送并执行",
              h("span", { class: "v2-kbd" }, "⌘↵"),
            ),
          ),
        )
      : null;

  if (!Array.isArray(conversations) || conversations.length === 0) {
    return h(
      "div",
      { class: "v2-subview-stack", "data-subview-panel": "conversations" },
      blockedBanner,
      composer,
      h("p", { class: "v2-empty" }, "该事项暂未绑定外部或网页对话线程，可在上方直接发起首轮 Web 对话"),
    );
  }

  return h(
    "div",
    { class: "v2-subview-stack", "data-subview-panel": "conversations" },
    blockedBanner,
    composer,
    conversations.map((conv) =>
      h(
        "article",
        { key: conv.conversationId, class: "v2-subview-card", "data-conversation-id": conv.conversationId },
        h(
          "header",
          { class: "v2-subview-card__head" },
          h(
            "strong",
            null,
            `${conv.channel === "feishu" ? "飞书线程" : conv.channel === "web" ? "Web 对话" : "对话线程"} · ${conv.conversationId.slice(0, 8)}`,
          ),
          conv.anchor?.appLink && /^https?:\/\//i.test(conv.anchor.appLink)
            ? h(
                "a",
                {
                  href: conv.anchor.appLink,
                  target: "_blank",
                  rel: "noopener noreferrer",
                  class: "v2-feishu-link",
                  "data-feishu-applink": conv.anchor.linkKind || "message",
                  "data-external-link": "true",
                  title: conv.anchor.linkKind === "chat" ? `进入飞书群（${conv.anchor.chatId || ""}）` : `打开飞书消息（${conv.anchor.rootMessageId || ""}）`,
                },
                conv.anchor.linkKind === "chat" ? "进入飞书群 ↗" : "打开飞书消息 ↗",
              )
            : null,
          conv.anchor?.rootMessageId
            ? h(
                "button",
                {
                  type: "button",
                  class: `v2-anchor-btn v2-anchor-btn--om${copiedId === conv.anchor.rootMessageId ? " v2-anchor-btn--copied" : ""}`,
                  "data-action": "copy-anchor",
                  "data-full-id": conv.anchor.rootMessageId,
                  title: `点击复制飞书锚点：${conv.anchor.rootMessageId}`,
                },
                copiedId === conv.anchor.rootMessageId ? "已复制" : formatShortAnchor(conv.anchor.rootMessageId, "om"),
              )
            : null,
          conv.sessionId ? h("span", { class: "v2-badge v2-badge--muted v2-mono" }, `session:${conv.sessionId.slice(0, 8)}`) : null,
          conv.model ? h("span", { class: "v2-badge v2-badge--muted" }, `${conv.provider ? `${conv.provider}/` : ""}${conv.model}`) : null,
        ),
        Array.isArray(conv.turns) && conv.turns.length > 0
          ? h(
              "ol",
              { class: "v2-turn-list" },
              conv.turns.map((turn) => {
                const longOut = isLongOutput(turn.output);
                const expanded = Boolean(expandedTurnIds[turn.turnId]);
                const isLiveTurn = turn.state === "sending" || turn.state === "running" || turn.state === "queued";
                return h(
                  "li",
                  {
                    key: turn.turnId,
                    class: "v2-turn-row",
                    "data-turn-state": turn.state,
                    "data-optimistic": turn.optimistic ? "true" : null,
                  },
                  h(
                    "div",
                    { class: "v2-timeline-entry__meta" },
                    isLiveTurn ? h("span", { class: "v2-status-dot v2-status-dot--alive v2-status-dot--live", "aria-hidden": "true" }) : null,
                    h("span", { class: "v2-badge" }, `Turn #${turn.sequence}`),
                    h(
                      "span",
                      {
                        class: `v2-badge v2-badge--${turn.state === "running" || turn.state === "completed" ? "ok" : turn.state === "sending" ? "info" : turn.state === "blocked" || turn.state === "unknown" ? "warning" : turn.state === "failed" ? "danger" : "muted"}`,
                      },
                      TURN_STATE_LABELS[turn.state] || turn.state,
                    ),
                    turn.createdAt ? h("time", { title: turn.createdAt }, formatTimestamp(turn.createdAt)) : null,
                  ),
                  h("p", { class: "v2-turn-row__input" }, turn.text),
                  turn.output
                    ? h(
                        "div",
                        { class: "v2-turn-row__output-wrap" },
                        h(
                          "p",
                          { class: "v2-turn-row__output", "data-truncated": longOut && !expanded ? "true" : null },
                          longOut && !expanded ? previewLongOutput(turn.output) : turn.output,
                        ),
                        longOut
                          ? h(
                              "button",
                              {
                                type: "button",
                                class: "v2-turn-row__expand",
                                "data-action": "toggle-turn-expand",
                                "data-turn-id": turn.turnId,
                              },
                              expanded ? "收起输出" : `展开完整输出（共 ${turn.output.split("\n").length} 行）`,
                            )
                          : null,
                      )
                    : null,
                  turn.reason ? h("p", { class: "v2-turn-row__reason" }, turn.reason) : null,
                );
              }),
            )
          : h("p", { class: "v2-empty" }, "暂无轮次记录"),
      ),
    ),
  );
}

export function renderSessionsSubViewVNode(sessions = [], activeTopic = null, handoffs = [], handoffUi = {}) {
  const locked = isLocked(activeTopic);
  const isolateRequired = Boolean(handoffUi?.isolateRequired);
  const showAdvanced = Boolean(handoffUi?.advancedOpen) || isolateRequired;
  const confirmingId = handoffUi?.confirmingHandoffId || null;
  const busyOp = handoffUi?.busyOp || null;

  const handoffBar =
    activeTopic && !locked
      ? h(
          "form",
          { class: "v2-handoff-form", "data-form": "work-handoff", "data-work-id": activeTopic.id },
          h(
            "div",
            { class: "v2-handoff-form__row" },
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
              placeholder: "交接指令（写入 handoff packet 目标与约束）",
              "aria-label": "交接说明",
            }),
            h(
              "button",
              {
                type: "button",
                class: "v2-btn--ghost v2-btn--compact",
                "data-action": "toggle-handoff-advanced",
                "aria-expanded": String(showAdvanced),
              },
              showAdvanced ? "收起隔离选项" : "隔离选项",
            ),
            h(
              "button",
              { type: "submit", class: "v2-btn--primary v2-btn--compact", disabled: busyOp === "prepare" },
              busyOp === "prepare" ? "准备中…" : "准备交接包",
            ),
          ),
          showAdvanced
            ? h(
                "div",
                { class: "v2-handoff-form__opts", "data-handoff-advanced": "true" },
                h(
                  "label",
                  { class: "v2-handoff-check" },
                  h("input", { type: "checkbox", name: "isolate", checked: isolateRequired }),
                  h("span", null, "隔离 git worktree（独立工作副本，不改动原目录）"),
                ),
                h("input", {
                  name: "overrideReason",
                  type: "text",
                  placeholder: isolateRequired ? "必填：说明隔离确认理由后重新准备" : "风险/隔离确认理由（原现场活跃度未知时必填）",
                  "aria-label": "隔离确认理由",
                  required: isolateRequired,
                }),
              )
            : null,
          handoffUi?.isolateHint
            ? h("p", { class: "v2-alert v2-alert--warning", "data-handoff-isolate-hint": "true" }, handoffUi.isolateHint)
            : null,
        )
      : null;

  const handoffCards =
    Array.isArray(handoffs) && handoffs.length > 0
      ? h(
          "section",
          { class: "v2-handoff-list-wrap", "data-section": "work-handoffs" },
          h("h4", { class: "v2-subview-section-title" }, `交接记录 (${handoffs.length})`),
          h(
            "ul",
            { class: "v2-subview-list" },
            handoffs.map((hf) => {
              const isReady = hf.state === "ready_to_launch";
              const isUnknown = hf.state === "launch_unknown";
              const isConfirming = confirmingId === hf.handoffId;
              const badgeTone =
                hf.state === "launching" || hf.state === "bound" || hf.state === "ended"
                  ? "ok"
                  : isUnknown || isReady
                    ? "warning"
                    : "muted";
              return h(
                "li",
                {
                  key: hf.handoffId,
                  class: "v2-subview-card v2-handoff-card",
                  "data-handoff-id": hf.handoffId,
                  "data-handoff-state": hf.state,
                  "data-optimistic": hf.optimistic ? "true" : null,
                },
                h(
                  "div",
                  { class: "v2-subview-card__head" },
                  h("strong", null, `→ ${hf.targetAgent}`),
                  h("span", { class: `v2-badge v2-badge--${badgeTone}` }, HANDOFF_STATE_LABELS[hf.state] || hf.state),
                  hf.isolate ? h("span", { class: "v2-badge v2-badge--muted" }, "隔离 Worktree") : null,
                  h("span", { class: "v2-mono v2-subview-card__meta" }, `${hf.targetHost} · ${hf.handoffId.slice(0, 8)}`),
                  hf.attemptCount > 0 ? h("span", { class: "v2-mono v2-subview-card__meta" }, `尝试 ${hf.attemptCount}`) : null,
                ),
                hf.goal ? h("p", { class: "v2-handoff-card__goal" }, hf.goal) : null,
                hf.cwd ? h("div", { class: "v2-subview-card__path v2-mono" }, hf.cwd) : null,
                hf.risk ? h("p", { class: "v2-alert v2-alert--warning" }, `风险提示：${hf.risk}`) : null,
                hf.latestAttempt?.receipt || hf.latestAttempt?.observedPid
                  ? h(
                      "div",
                      { class: "v2-subview-card__path v2-mono" },
                      [
                        hf.latestAttempt.observedPid ? `PID ${hf.latestAttempt.observedPid}` : null,
                        hf.latestAttempt.receipt,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                    )
                  : null,
                hf.latestAttempt?.reconcileResult && hf.state !== "launching" && hf.state !== "bound"
                  ? h("p", { class: "v2-alert v2-alert--danger" }, hf.latestAttempt.reconcileResult)
                  : null,
                isUnknown
                  ? h(
                      "p",
                      { class: "v2-alert v2-alert--warning" },
                      "启动结果未知：按规则禁止自动重试，请核实目标进程是否已启动，或手动放弃此交接。",
                    )
                  : null,
                isReady && !locked
                  ? isConfirming
                    ? h(
                        "div",
                        { class: "v2-handoff-confirm-box", "data-handoff-confirm": hf.handoffId },
                        h(
                          "p",
                          { class: "v2-handoff-confirm-box__text" },
                          `确认后果：将在 ${hf.cwd || "目标工作区"} 写入交接包并启动 ${hf.targetAgent} 进程${hf.isolate ? "（独立 git worktree）" : ""}。`,
                        ),
                        h(
                          "div",
                          { class: "v2-session-actions" },
                          h(
                            "button",
                            {
                              type: "button",
                              class: "v2-btn--primary v2-btn--compact",
                              "data-action": "confirm-launch-handoff",
                              "data-work-id": activeTopic.id,
                              "data-handoff-id": hf.handoffId,
                              disabled: busyOp === `launch:${hf.handoffId}`,
                            },
                            busyOp === `launch:${hf.handoffId}` ? `正在启动 ${hf.targetAgent}…` : `确认并启动 ${hf.targetAgent}`,
                          ),
                          h(
                            "button",
                            {
                              type: "button",
                              class: "v2-btn--ghost v2-btn--compact",
                              "data-action": "cancel-launch-confirm",
                            },
                            "取消",
                          ),
                        ),
                      )
                    : h(
                        "div",
                        { class: "v2-session-actions" },
                        h(
                          "button",
                          {
                            type: "button",
                            class: "v2-btn--primary v2-btn--compact",
                            "data-action": "arm-launch-handoff",
                            "data-handoff-id": hf.handoffId,
                          },
                          "启动交接…",
                        ),
                        h(
                          "button",
                          {
                            type: "button",
                            class: "v2-btn--ghost v2-btn--compact",
                            "data-action": "abandon-handoff",
                            "data-work-id": activeTopic.id,
                            "data-handoff-id": hf.handoffId,
                          },
                          "放弃交接",
                        ),
                      )
                  : isUnknown && !locked
                    ? h(
                        "div",
                        { class: "v2-session-actions" },
                        h(
                          "button",
                          {
                            type: "button",
                            class: "v2-btn--ghost v2-btn--compact",
                            "data-action": "abandon-handoff",
                            "data-work-id": activeTopic.id,
                            "data-handoff-id": hf.handoffId,
                          },
                          "放弃交接",
                        ),
                      )
                    : null,
              );
            }),
          ),
        )
      : null;

  if (!Array.isArray(sessions) || sessions.length === 0) {
    return h(
      "div",
      { class: "v2-subview-stack", "data-subview-panel": "sessions" },
      handoffBar,
      handoffCards,
      h("p", { class: "v2-empty" }, "暂无关联的本地会话"),
    );
  }
  return h(
    "div",
    { class: "v2-subview-stack", "data-subview-panel": "sessions" },
    handoffBar,
    handoffCards,
    h(
      "ul",
      { class: "v2-subview-list" },
      sessions.map((sess) => {
        const isLive = sess.state === "alive" || sess.state === "blocked" || sess.processAlive === true;
        const strategy = sess.jumpStrategy || (isLive ? "focus" : sess.resumeCommand ? "resume" : "open_workspace");
        const primaryLabel =
          strategy === "focus"
            ? `聚焦原现场（${sess.terminalApp || (sess.harnessId === "agy" ? "Tern / Antigravity" : "Tern")}）`
            : strategy === "resume"
              ? `在 Tern 中恢复 ${sess.harnessId} 会话`
              : "在 Tern 打开目录";
        return h(
          "li",
          { key: sess.stableId, class: "v2-subview-card", "data-session-stable-id": sess.stableId, "data-jump-strategy": strategy },
          h(
            "div",
            { class: "v2-subview-card__head" },
            h("code", { class: "v2-mono" }, sess.rawSessionId ? sess.rawSessionId.slice(0, 14) : sess.stableId),
            h(
              "span",
              { class: `v2-badge v2-badge--${sess.state === "alive" ? "ok" : sess.state === "blocked" ? "warning" : "muted"}` },
              sess.state === "blocked" ? "阻塞等待" : isLive ? "进程存活" : "已退出",
            ),
            h("span", { class: "v2-badge" }, `Agent: ${sess.harnessId}`),
            sess.terminalApp ? h("span", { class: "v2-badge v2-badge--muted" }, `终端: ${sess.terminalApp}`) : null,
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
              ? [h("dt", { key: "dt-term" }, "Surface"), h("dd", { key: "dd-term", class: "v2-mono" }, [sess.terminalApp, sess.terminalTty].filter(Boolean).join(" · "))]
              : null,
            sess.pid ? [h("dt", { key: "dt-pid" }, "PID"), h("dd", { key: "dd-pid", class: "v2-mono" }, `${sess.pid}${sess.processAlive ? " (live)" : " (exited)"}`)] : null,
            !isLive && sess.resumeCommand
              ? [h("dt", { key: "dt-cmd" }, "Resume"), h("dd", { key: "dd-cmd", class: "v2-mono" }, sess.resumeCommand)]
              : null,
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
                "data-mode": "auto",
                "data-surface": strategy === "resume" ? "tern" : "auto",
                ...(sess.cwd ? { "data-cwd": sess.cwd } : {}),
                ...(sess.harnessId ? { "data-runtime": sess.harnessId } : {}),
                title: sess.resumeCommand && !isLive ? `将新开 Tern 标签页执行：${sess.resumeCommand}` : "优先聚焦活跃终端/IDE 窗口，不静默重启活会话",
              },
              primaryLabel,
            ),
            sess.cwd
              ? h(
                  "button",
                  {
                    type: "button",
                    class: "v2-btn--ghost v2-btn--compact",
                    "data-action": "jump-session",
                    "data-session-id": sess.stableId,
                    "data-mode": "focus",
                    "data-surface": "antigravity",
                    "data-cwd": sess.cwd,
                    ...(sess.harnessId ? { "data-runtime": sess.harnessId } : {}),
                  },
                  "Antigravity 打开 ↗",
                )
              : null,
            h(
              "button",
              {
                type: "button",
                class: "v2-btn--ghost v2-btn--compact",
                "data-action": "takeover-session",
                "data-session-id": sess.stableId,
                "data-title": activeTopic?.title || sess.stableId,
              },
              "noVNC 接管 →",
            ),
          ),
        );
      }),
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
      h("h3", null, "目标与运行环境"),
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
          "div",
          null,
          h(
            "dl",
            { class: "v2-evidence-meta" },
            h("dt", null, "Agent"),
            h("dd", null, `${firstSession.harnessId || "—"}${firstSession.processAlive ? " · 存活" : firstSession.state === "blocked" ? " · 阻塞" : " · 已退出"}`),
            firstSession.modelId ? [h("dt", { key: "m-dt" }, "Model"), h("dd", { key: "m-dd" }, firstSession.modelId)] : null,
            firstSession.cwd ? [h("dt", { key: "w-dt" }, "Local"), h("dd", { key: "w-dd", class: "v2-mono" }, firstSession.cwd)] : null,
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
                "data-session-id": firstSession.stableId,
                "data-mode": "auto",
                ...(firstSession.cwd ? { "data-cwd": firstSession.cwd } : {}),
                ...(firstSession.harnessId ? { "data-runtime": firstSession.harnessId } : {}),
              },
              firstSession.jumpStrategy === "resume" ? `一键恢复 ${firstSession.harnessId}` : "一键直达现场",
            ),
            firstSession.cwd
              ? h(
                  "button",
                  {
                    type: "button",
                    class: "v2-btn--ghost v2-btn--compact",
                    "data-action": "jump-session",
                    "data-session-id": firstSession.stableId,
                    "data-mode": "focus",
                    "data-surface": "antigravity",
                    "data-cwd": firstSession.cwd,
                    ...(firstSession.harnessId ? { "data-runtime": firstSession.harnessId } : {}),
                  },
                  "Antigravity ↗",
                )
              : null,
          ),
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

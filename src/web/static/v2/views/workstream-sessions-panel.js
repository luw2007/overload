/**
 * Local Sessions & Confirmed Cross-Harness Handoff Deck for Unified Workstream.
 */

import { h } from "../vendor/preact-lite.js";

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

function isLocked(topic) {
  if (!topic || typeof topic !== "object") return false;
  if (topic.allowAgentWrites === false || topic.allow_agent_writes === false || topic.allow_agent_writes === 0) {
    return true;
  }
  return Boolean(topic.archived);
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

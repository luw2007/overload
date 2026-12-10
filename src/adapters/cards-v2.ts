/**
 * Layer 1 Pure Primitive: Feishu CardKit JSON 2.0 Standard Business Card Builders
 * 100% pure functions, zero side effects, strict Schema 2.0, <=28KB hard byte-cap enforcement.
 */

export * from "./card-types";
export * from "./card-budget";

import {
  UNSAFE_CTRL_RE,
  btnRow,
  buildAskMutationKey,
  cbBtn,
  escapeCardMarkdown,
  hr,
  md,
  plain,
  urlBtn,
  type FeishuButtonElement,
  type FeishuCardTemplate,
  type FeishuCardV2,
  type FeishuCardV2Element,
} from "./card-types";
import { enforceCardByteBudget, truncatePlainUtf8 } from "./card-budget";

// --- Standard Card ①: Topic Handoff Pair (M0 + M1) ---

export type SpawnRootStatus = "spawning" | "active" | "completed" | "archiving" | "failed";

export interface SpawnRootCardM0Input {
  cardId: string;
  topicId: string;
  title: string;
  status: SpawnRootStatus;
  workspaceSummary: string;
  progressLine: string;
  threadUrl?: string | undefined;
  fallbackWebUrl?: string | undefined;
  mutSeq?: number | undefined;
  maxBytes?: number | undefined;
}

const M0_TEMPLATE: Record<SpawnRootStatus, FeishuCardTemplate> = {
  spawning: "wathet",
  active: "wathet",
  completed: "green",
  archiving: "grey",
  failed: "red",
};

const M0_BADGE: Record<SpawnRootStatus, string> = {
  spawning: "🌱 正在创建专属话题",
  active: "🔄 话题推进中",
  completed: "✅ 话题已收口完成",
  archiving: "📦 话题归档中",
  failed: "❌ 话题执行异常",
};

export function buildSpawnRootCardM0(input: SpawnRootCardM0Input): FeishuCardV2 {
  const lines = [
    `**目标**：${escapeCardMarkdown(oneLine(input.title))}`,
    `**工作区**：${escapeCardMarkdown(oneLine(input.workspaceSummary))}`,
    `**进展**：${escapeCardMarkdown(oneLine(input.progressLine))}`,
  ].join("\n");

  const elements: FeishuCardV2Element[] = [md(lines)];
  const btns: FeishuButtonElement[] = [];
  if (input.threadUrl) btns.push(urlBtn("💬 进入话题", input.threadUrl, "primary"));
  if (input.fallbackWebUrl) btns.push(urlBtn("🌐 Web 视图 ↗", input.fallbackWebUrl, "default"));
  if (btns.length > 0) elements.push(btnRow(btns));

  return enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain(`${M0_BADGE[input.status] ?? M0_BADGE.active} · ${oneLine(input.title)}`),
        subtitle: plain(`Topic ${input.topicId}`),
        template: M0_TEMPLATE[input.status] ?? "wathet",
      },
      body: { direction: "vertical", elements },
    },
    input.fallbackWebUrl,
    input.maxBytes,
  );
}

export interface ThreadContractCardM1Input {
  cardId: string;
  topicId: string;
  workId?: string | undefined;
  rootMessageId?: string | undefined;
  threadId?: string | undefined;
  title: string;
  workspacePath: string;
  branchName?: string | undefined;
  guardrails: ReadonlyArray<string>;
  humanOnlyEffects?: ReadonlyArray<string> | undefined;
  allowedCommandsHint?: string | undefined;
  fallbackWebUrl?: string | undefined;
  mutSeq?: number | undefined;
  maxBytes?: number | undefined;
}

export function buildThreadContractCardM1(input: ThreadContractCardM1Input): FeishuCardV2 {
  const mutKey = buildAskMutationKey(input.cardId, input.mutSeq ?? 0);
  const wsLines = [
    `**隔离工作区**：\`${noTick(input.workspacePath)}\`${input.branchName ? `（分支 \`${noTick(input.branchName)}\`）` : ""}`,
    input.workId ? `**关联受控契约**：\`${noTick(input.workId)}\`` : undefined,
    `**逃生舱口令**：${escapeCardMarkdown(input.allowedCommandsHint ?? "支持 `/status` 查状态、`/next <追加指令>` 软排队、`/cancel` 紧急中止")}`,
  ]
    .filter(Boolean)
    .join("\n");

  const rules =
    input.guardrails.length > 0
      ? input.guardrails.map(g => `- ${escapeCardMarkdown(g)}`).join("\n")
      : "- 默认最小权限运行，跨边界外部写操作均需 Owner 审批";

  const elements: FeishuCardV2Element[] = [
    md(wsLines),
    hr(),
    md(`**🛡️ 安全护栏说明**\n${rules}`),
  ];

  if (input.humanOnlyEffects && input.humanOnlyEffects.length > 0) {
    elements.push({
      tag: "collapsible_panel",
      expanded: false,
      header: { title: plain(`🔒 强制人工审批动作清单 (${input.humanOnlyEffects.length})`), vertical_align: "center" },
      elements: [md(input.humanOnlyEffects.map(e => `- \`${noTick(e)}\``).join("\n"))],
    });
  }

  const base = {
    kind: "topic_control",
    cardId: input.cardId,
    topicId: input.topicId,
    ...(input.workId ? { workId: input.workId } : {}),
    ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
    ...(input.threadId ? { threadId: input.threadId } : {}),
    mutationKey: mutKey,
  };
  elements.push(
    btnRow([
      cbBtn("🔄 刷新状态", "default", { ...base, action: "status", command: "status" }),
      cbBtn("⏹️ 中止任务", "danger", { ...base, action: "cancel", command: "cancel" }),
    ]),
  );

  return enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain(`📋 话题工作区契约 · ${oneLine(input.title)}`),
        subtitle: plain(`Topic ${input.topicId}${input.workId ? ` · Work ${input.workId}` : ""}`),
        template: "blue",
      },
      body: { direction: "vertical", elements },
    },
    input.fallbackWebUrl,
    input.maxBytes,
  );
}

// --- Standard Card ②: Progress Card & Mutation Light Receipt Card ---

export type ProgressGateOutcome = "approved" | "denied" | "cancelled" | "expired" | null;
export type ProgressPhase = "running" | "waiting_gate" | "completed" | "failed" | "cancelled";

export interface ProgressCardV2Input {
  cardId: string;
  title: string;
  phase: ProgressPhase;
  currentStep: string;
  elapsedMs: number;
  readFiles?: ReadonlyArray<string> | undefined;
  gateOutcome?: ProgressGateOutcome | undefined;
  topicId?: string | undefined;
  workId?: string | undefined;
  fallbackWebUrl?: string | undefined;
  mutSeq?: number | undefined;
  maxBytes?: number | undefined;
}

export function buildProgressCardV2(input: ProgressCardV2Input): FeishuCardV2 {
  const gateRejected =
    input.gateOutcome === "denied" ||
    input.gateOutcome === "cancelled" ||
    input.gateOutcome === "expired";
  const runningLike =
    !gateRejected && (input.phase === "running" || input.phase === "waiting_gate");
  const stalled = runningLike && input.elapsedMs >= 120_000;
  const sec = Math.max(0, Math.floor(input.elapsedMs / 1000));

  let template: FeishuCardTemplate = "blue";
  let title = `⏳ 执行中 · ${oneLine(input.title)}`;
  let subtitle = `已运行 ${sec}s`;

  if (gateRejected) {
    template = "carmine";
    title = "⏹️ 已结束 · 审批未通过（操作未执行）";
    const reason =
      input.gateOutcome === "denied"
        ? "人工拒绝"
        : input.gateOutcome === "expired"
          ? "门禁超时作废"
          : "门禁已取消";
    subtitle = `${oneLine(input.title)} · ${reason}`;
  } else if (stalled) {
    template = "orange";
    title = `⚠️ 疑似卡住预警 · ${oneLine(input.title)}`;
    subtitle = `已持续运行 ${sec}s（超过 120s 阈值）`;
  } else if (input.phase === "completed") {
    template = "green";
    title = `✅ 已完成 · ${oneLine(input.title)}`;
    subtitle = `耗时 ${sec}s`;
  } else if (input.phase === "failed") {
    template = "red";
    title = `❌ 执行失败 · ${oneLine(input.title)}`;
    subtitle = `耗时 ${sec}s`;
  } else if (input.phase === "cancelled") {
    template = "grey";
    title = `⏹️ 已取消 · ${oneLine(input.title)}`;
    subtitle = `耗时 ${sec}s`;
  }

  const lines = gateRejected
    ? [
        `**终态结论**：门禁状态为 \`${input.gateOutcome}\`，受控副作用**未执行**，流程已安全终止。`,
        `**终止前步骤**：${escapeCardMarkdown(input.currentStep)}`,
      ]
    : [
        `**当前步骤**：${escapeCardMarkdown(input.currentStep)}`,
        ...(stalled
          ? [`⚠️ **耗时预警**：已持续运行 **${sec}s**，可发送 \`/status\` 检查或 \`/cancel\` 中止。`]
          : []),
      ];

  const elements: FeishuCardV2Element[] = [md(lines.join("\n"))];
  if (input.readFiles && input.readFiles.length > 0) {
    elements.push({
      tag: "collapsible_panel",
      expanded: false,
      header: { title: plain(`📂 已读文件清单 (${input.readFiles.length})`), vertical_align: "center" },
      elements: [md(input.readFiles.map(f => `- \`${noTick(f)}\``).join("\n"))],
    });
  }

  return enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: { title: plain(title), subtitle: plain(subtitle), template },
      body: { direction: "vertical", elements },
    },
    input.fallbackWebUrl,
    input.maxBytes,
  );
}

export interface MutationReceiptCardV2Input {
  cardId: string;
  mutationId: string;
  resourceLabel: string;
  fromRevision: number;
  toRevision: number;
  summary: string;
  reverted?: boolean | undefined;
  workId?: string | undefined;
  topicId?: string | undefined;
  mutSeq?: number | undefined;
  extraActionValue?: Record<string, unknown> | undefined;
  fallbackWebUrl?: string | undefined;
  maxBytes?: number | undefined;
}

export function buildMutationReceiptCardV2(input: MutationReceiptCardV2Input): FeishuCardV2 {
  const rev = `r${input.fromRevision} → r${input.toRevision}`;
  const mutKey = buildAskMutationKey(input.cardId, input.mutSeq ?? 0);
  const elements: FeishuCardV2Element[] = [
    md(
      [
        `**变更对象**：${escapeCardMarkdown(input.resourceLabel)}（版本 **${rev}**）`,
        `**变更摘要**：${escapeCardMarkdown(input.summary)}`,
        input.reverted ? `↩️ **状态**：已撤销此变更并回滚至 \`r${input.fromRevision}\`` : undefined,
      ]
        .filter(Boolean)
        .join("\n"),
    ),
  ];

  if (!input.reverted) {
    elements.push(
      btnRow([
        cbBtn("↩️ 撤销此变更", "danger", {
          kind: "mutation_receipt_action",
          action: "undo_mutation",
          cardId: input.cardId,
          mutationId: input.mutationId,
          resourceLabel: truncatePlainUtf8(input.resourceLabel, 200),
          fromRevision: input.fromRevision,
          toRevision: input.toRevision,
          expectedRevision: input.toRevision,
          ...(input.workId ? { workId: input.workId } : {}),
          ...(input.topicId ? { topicId: input.topicId } : {}),
          mutationKey: mutKey,
          ...input.extraActionValue,
        }),
      ]),
    );
  }

  return enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain(input.reverted ? `↩️ 变更已撤销 · ${rev}` : `📝 变更轻回执 · ${rev}`),
        subtitle: plain(oneLine(input.resourceLabel)),
        template: input.reverted ? "grey" : "turquoise",
      },
      body: { direction: "vertical", elements },
    },
    input.fallbackWebUrl,
    input.maxBytes,
  );
}

// --- Standard Card ③: Security Gate + Composite Form & Inline Choice Cards ---

export type SecurityReceiptStage =
  | "pending"
  | "recorded"
  | "consumed"
  | "observed"
  | "archived"
  | "unknown";

export interface SecurityGateCardV2Input {
  cardId: string;
  itemId: string;
  approvalId: string;
  workId?: string | undefined;
  targetVersion: string | number;
  digest?: string | undefined;
  title: string;
  humanConclusion: string;
  canonicalTarget: string;
  expiresAt: number | string;
  evidenceCapturedAtMs?: number | undefined;
  evidenceAgeMs?: number | undefined;
  nowMs?: number | undefined;
  evidenceDetails: ReadonlyArray<string> | string;
  state?: "open" | "applying" | "resolved" | "denied" | "expired" | "cancelled" | undefined;
  receiptStage?: SecurityReceiptStage | undefined;
  allowSessionDirectoryGrant?: boolean | undefined;
  highRiskExternalWrite?: boolean | undefined;
  externalMessageId?: string | undefined;
  messageRecalled?: boolean | undefined;
  mutSeq?: number | undefined;
  extraActionValue?: Record<string, unknown> | undefined;
  fallbackWebUrl?: string | undefined;
  maxBytes?: number | undefined;
}

export function buildSecurityGateCardV2(input: SecurityGateCardV2Input): FeishuCardV2 {
  const gateState = input.state ?? "open";
  const stage: SecurityReceiptStage = input.receiptStage ?? "pending";
  const mutKey = buildAskMutationKey(input.cardId, input.mutSeq ?? 0);
  const expLabel = formatTs(input.expiresAt);
  const nowMs = input.nowMs ?? Date.now();
  const ageMs =
    typeof input.evidenceAgeMs === "number"
      ? input.evidenceAgeMs
      : typeof input.evidenceCapturedAtMs === "number"
        ? Math.max(0, nowMs - input.evidenceCapturedAtMs)
        : 0;
  const stale = ageMs > 24 * 60 * 60 * 1000;
  const freshness = stale
    ? `⚠️ **证据新鲜度警告（>24h）**：取证距今已 **${Math.floor(ageMs / 3_600_000)} 小时**，现场可能已变化，请核实后再审批！`
    : "🟢 **证据新鲜度**：取证于 24 小时有效窗口内";

  const summary = [
    `**请求结论**：${escapeCardMarkdown(input.humanConclusion)}`,
    `**真实目标路径 (\`canonical_target\`)**：\`${noTick(input.canonicalTarget)}\``,
    `**有效期限**：⏰ ${escapeCardMarkdown(expLabel)}（到期未批自动作废）`,
    freshness,
  ].join("\n");

  const evText = Array.isArray(input.evidenceDetails)
    ? input.evidenceDetails.map(l => `- ${escapeCardMarkdown(l)}`).join("\n")
    : escapeCardMarkdown(String(input.evidenceDetails));

  const isHighRiskExternalWrite =
    input.highRiskExternalWrite === true ||
    Boolean(input.externalMessageId) ||
    /(external_write|external_message|send_message|post_|delete_|deploy|push|publish|外发|外部写|高危外部)/i.test(
      `${input.title} ${input.humanConclusion} ${input.canonicalTarget}`,
    );
  const autoExpandEvidence = stale || isHighRiskExternalWrite;

  const elements: FeishuCardV2Element[] = [
    md(summary),
    {
      tag: "collapsible_panel",
      expanded: autoExpandEvidence,
      header: { title: plain("🔍 展开查看门禁证据与摘要指纹"), vertical_align: "center" },
      elements: [
        md(
          [
            input.digest ? `- **载荷 SHA-256**：\`${noTick(input.digest)}\`` : undefined,
            `- **靶标版本**：\`${noTick(String(input.targetVersion))}\``,
            evText,
          ]
            .filter(Boolean)
            .join("\n") || "（无附加证据详情）",
        ),
      ],
    },
  ];

  if (gateState === "open") {
    const base: Record<string, unknown> = {
      kind: "security_gate_decision",
      cardId: input.cardId,
      itemId: input.itemId,
      approvalId: input.approvalId,
      ...(input.workId ? { workId: input.workId } : {}),
      targetVersion: input.targetVersion,
      ...(input.digest ? { digest: input.digest } : {}),
      canonicalTarget: truncatePlainUtf8(input.canonicalTarget, 400),
      mutationKey: mutKey,
      ...input.extraActionValue,
    };
    const btns: FeishuButtonElement[] = [
      cbBtn("批准一次", "primary", {
        ...base,
        action: "decide",
        answer: "approve",
        optionId: "approve_once",
        grantScope: "once",
      }),
    ];
    if (input.allowSessionDirectoryGrant !== false) {
      btns.push(
        cbBtn("本会话放行此目录", "default", {
          ...base,
          action: "decide",
          answer: "approve",
          optionId: "approve_session_dir",
          grantScope: "session_directory",
        }),
      );
    }
    btns.push(
      cbBtn("拒绝", "danger", {
        ...base,
        action: "decide",
        answer: "deny",
        optionId: "deny",
        grantScope: "none",
      }),
    );
    elements.push(btnRow(btns));
  }

  elements.push(hr());
  const ladder = [formatReceiptLadder(stage)];
  if (stage === "unknown") {
    ladder.push(
      "🟠 **执行结果未知（防重放提示）**：外部动作回执为 `unknown`，请先核实现场是否已生效，**切勿重复点击或盲目重放原决定**！",
    );
  }
  if (input.externalMessageId && input.messageRecalled) {
    ladder.push(`↩️ **消息撤回状态**：外发消息 \`${noTick(input.externalMessageId)}\` 已撤回。`);
  }
  elements.push(md(ladder.join("\n"), "notation"));

  if (input.externalMessageId && !input.messageRecalled) {
    elements.push(
      btnRow([
        cbBtn("↩️ 撤回此条消息", "danger", {
          kind: "revoke_external_message",
          action: "revoke_message",
          cardId: input.cardId,
          itemId: input.itemId,
          approvalId: input.approvalId,
          ...(input.workId ? { workId: input.workId } : {}),
          externalMessageId: input.externalMessageId,
          mutationKey: mutKey,
          ...input.extraActionValue,
        }),
      ]),
    );
  }

  let template: FeishuCardTemplate = "orange";
  if (gateState === "denied" || gateState === "expired" || gateState === "cancelled") {
    template = stage === "unknown" ? "orange" : "carmine";
  } else if (gateState === "resolved" && stage !== "unknown") {
    template = "green";
  }

  return enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain(`🛡️ 高危操作审批门禁 · ${oneLine(input.title)}`),
        subtitle: plain(`到期时间：${expLabel}（逾期自动作废）`),
        template,
      },
      body: { direction: "vertical", elements },
    },
    input.fallbackWebUrl,
    input.maxBytes,
  );
}

export interface AskOptionItem {
  label: string;
  value: string;
}

export type FormAskFieldSpec =
  | {
      kind: "single_select";
      name: string;
      label: string;
      placeholder?: string | undefined;
      required?: boolean | undefined;
      initialOption?: string | undefined;
      options: ReadonlyArray<AskOptionItem>;
    }
  | {
      kind: "multi_select";
      name: string;
      label: string;
      placeholder?: string | undefined;
      required?: boolean | undefined;
      selectedValues?: ReadonlyArray<string> | undefined;
      options: ReadonlyArray<AskOptionItem>;
    }
  | {
      kind: "input";
      name: string;
      label: string;
      placeholder?: string | undefined;
      required?: boolean | undefined;
      defaultValue?: string | undefined;
      maxLength?: number | undefined;
    };

export interface FormAskCardV2Input {
  cardId: string;
  itemId: string;
  askId?: string | undefined;
  workId?: string | undefined;
  topicId?: string | undefined;
  targetVersion?: string | number | undefined;
  title: string;
  prompt: string;
  fields: ReadonlyArray<FormAskFieldSpec>;
  includeSupplementaryInput?: boolean | undefined;
  submitLabel?: string | undefined;
  submittedSummary?: string | undefined;
  mutSeq?: number | undefined;
  extraActionValue?: Record<string, unknown> | undefined;
  fallbackWebUrl?: string | undefined;
  maxBytes?: number | undefined;
}

export function buildFormAskCardV2(input: FormAskCardV2Input): FeishuCardV2 {
  const mutKey = buildAskMutationKey(input.cardId, input.mutSeq ?? 0);
  const elements: FeishuCardV2Element[] = [md(escapeCardMarkdown(input.prompt))];

  const isInactiveStatus = input.submittedSummary === "已超时" || input.submittedSummary === "已取消";
  if (input.submittedSummary) {
    elements.push(hr());
    elements.push(
      md(
        isInactiveStatus
          ? `${input.submittedSummary === "已超时" ? "⏱️" : "🚫"} **状态**：${escapeCardMarkdown(input.submittedSummary)}`
          : `✅ **已提交回答**：${escapeCardMarkdown(input.submittedSummary)}`,
      ),
    );
  } else {
    const formEls: FeishuCardV2Element[] = [];
    let hasInput = false;

    for (const f of input.fields) {
      formEls.push(md(`**${escapeCardMarkdown(f.label)}**${f.required ? " *" : ""}`));
      if (f.kind === "single_select") {
        formEls.push({
          tag: "select_static",
          name: f.name,
          placeholder: plain(f.placeholder ?? "请选择一项"),
          ...(f.required !== undefined ? { required: f.required } : {}),
          ...(f.initialOption ? { initial_option: f.initialOption } : {}),
          options: f.options.map(o => ({ text: plain(o.label), value: o.value })),
        });
      } else if (f.kind === "multi_select") {
        formEls.push({
          tag: "multi_select_static",
          name: f.name,
          placeholder: plain(f.placeholder ?? "可选择多项"),
          ...(f.required !== undefined ? { required: f.required } : {}),
          ...(f.selectedValues && f.selectedValues.length > 0
            ? { selected_values: [...f.selectedValues] }
            : {}),
          options: f.options.map(o => ({ text: plain(o.label), value: o.value })),
        });
      } else {
        hasInput = true;
        formEls.push({
          tag: "input",
          name: f.name,
          label: plain(f.label),
          placeholder: plain(f.placeholder ?? "请输入补充说明（选填）"),
          ...(f.required !== undefined ? { required: f.required } : {}),
          ...(f.defaultValue !== undefined ? { default_value: f.defaultValue } : {}),
          ...(f.maxLength !== undefined ? { max_length: f.maxLength } : {}),
        });
      }
    }

    if (input.includeSupplementaryInput && !hasInput) {
      formEls.push({
        tag: "input",
        name: "supplementary_note",
        label: plain("补充说明"),
        placeholder: plain("补充上下文或约束条件（选填）"),
      });
    }

    const payload: Record<string, unknown> = {
      kind: "ask_form_submit",
      action: "submit_ask_form",
      cardId: input.cardId,
      itemId: input.itemId,
      askId: input.askId ?? input.itemId,
      ...(input.workId ? { workId: input.workId } : {}),
      ...(input.topicId ? { topicId: input.topicId } : {}),
      ...(input.targetVersion !== undefined ? { targetVersion: input.targetVersion } : {}),
      mutationKey: mutKey,
      ...input.extraActionValue,
    };

    formEls.push({
      tag: "button",
      name: "submit_ask_form_btn",
      text: plain(input.submitLabel ?? "提交确认"),
      type: "primary",
      action_type: "form_submit",
      form_action_type: "submit",
      value: payload,
      behaviors: [{ type: "callback", value: payload }],
    });

    const cleanFormId = input.cardId.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 32) || "default";
    elements.push({ tag: "form", name: `ask_form_${cleanFormId}`, elements: formEls });
  }

  return enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain(`💬 需要你的决策 · ${oneLine(input.title)}`),
        template: input.submittedSummary ? (isInactiveStatus ? "grey" : "green") : "blue",
      },
      body: { direction: "vertical", elements },
    },
    input.fallbackWebUrl,
    input.maxBytes,
  );
}

export interface DecisionAskCardV2Input extends Omit<FormAskCardV2Input, "prompt" | "fields"> {
  prompt?: string | undefined;
  question?: string | undefined;
  approvalId?: string | undefined;
  fields?: ReadonlyArray<FormAskFieldSpec> | undefined;
  options?: ReadonlyArray<AskOptionItem | string> | undefined;
}

export function buildDecisionAskCardV2(input: DecisionAskCardV2Input): FeishuCardV2 {
  const prompt = input.prompt ?? input.question ?? input.title;
  const askId = input.askId ?? input.approvalId ?? input.itemId;
  const fields: ReadonlyArray<FormAskFieldSpec> =
    input.fields && input.fields.length > 0
      ? input.fields
      : input.options && input.options.length > 0
        ? [
            {
              kind: "single_select",
              name: "decision_choice",
              label: "请选择决策项",
              required: true,
              options: input.options.map(opt =>
                typeof opt === "string" ? { label: opt, value: opt } : opt,
              ),
            },
          ]
        : [];
  return buildFormAskCardV2({
    ...input,
    askId,
    prompt,
    fields,
  });
}

export interface InlineChoiceCardV2Input {
  cardId: string;
  itemId: string;
  askId?: string | undefined;
  workId?: string | undefined;
  topicId?: string | undefined;
  targetVersion?: string | number | undefined;
  title: string;
  prompt: string;
  options: ReadonlyArray<AskOptionItem>;
  selectedValue?: string | undefined;
  mutSeq?: number | undefined;
  extraActionValue?: Record<string, unknown> | undefined;
  fallbackWebUrl?: string | undefined;
  maxBytes?: number | undefined;
}

export function buildInlineChoiceCardV2(input: InlineChoiceCardV2Input): FeishuCardV2 {
  const mutKey = buildAskMutationKey(input.cardId, input.mutSeq ?? 0);
  const opts = input.options.slice(0, 4);
  const elements: FeishuCardV2Element[] = [md(escapeCardMarkdown(input.prompt))];

  const isInactiveChoice = input.selectedValue === "已超时" || input.selectedValue === "已取消";
  if (input.selectedValue !== undefined) {
    const hit = opts.find(o => o.value === input.selectedValue);
    if (opts.length > 0) {
      const summaryOpts = opts
        .map(o => (o.value === input.selectedValue ? `**✓ ${escapeCardMarkdown(o.label)}**` : escapeCardMarkdown(o.label)))
        .join(" · ");
      elements.push(md(`原选项：${summaryOpts}`));
    }
    elements.push(hr());
    elements.push(
      md(
        isInactiveChoice
          ? `${input.selectedValue === "已超时" ? "⏱️" : "🚫"} **状态**：${escapeCardMarkdown(input.selectedValue)}`
          : `✅ **已选择**：${escapeCardMarkdown(hit ? hit.label : input.selectedValue)}`,
      ),
    );
  } else if (opts.length > 0) {
    elements.push(
      btnRow(
        opts.map((o, idx) =>
          cbBtn(o.label, idx === 0 ? "primary" : "default", {
            kind: "ask_inline_choice",
            action: "decide",
            answer: o.value,
            optionId: o.value,
            cardId: input.cardId,
            itemId: input.itemId,
            askId: input.askId ?? input.itemId,
            ...(input.workId ? { workId: input.workId } : {}),
            ...(input.topicId ? { topicId: input.topicId } : {}),
            ...(input.targetVersion !== undefined ? { targetVersion: input.targetVersion } : {}),
            mutationKey: mutKey,
            ...input.extraActionValue,
          }),
        ),
      ),
    );
  }

  return enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain(`⚡ 快速选择 · ${oneLine(input.title)}`),
        template: input.selectedValue !== undefined ? (isInactiveChoice ? "grey" : "green") : "wathet",
      },
      body: { direction: "vertical", elements },
    },
    input.fallbackWebUrl,
    input.maxBytes,
  );
}

// --- Standard Card ④: Daily Proactive Morning Brief / Intraday Signal Card ---

export type MorningBriefVariant = "morning_brief" | "intraday_signal";

export interface MorningBriefItemV2 {
  id: string;
  signalId?: string | undefined;
  title: string;
  summary: string;
  chatId?: string | undefined;
  chatName?: string | undefined;
  senderOpenId?: string | undefined;
  senderName?: string | undefined;
  suggestedPrompt?: string | undefined;
  topicKey?: string | undefined;
  mutedFilterId?: string | undefined;
  isMuted?: boolean | undefined;
  dispatchedTopicId?: string | undefined;
  mutSeq?: number | undefined;
}

export interface MorningBriefCardV2Input {
  cardId: string;
  variant?: MorningBriefVariant | undefined;
  title?: string | undefined;
  dateLabel?: string | undefined;
  items: ReadonlyArray<MorningBriefItemV2>;
  mutSeq?: number | undefined;
  extraActionValue?: Record<string, unknown> | undefined;
  fallbackWebUrl?: string | undefined;
  maxBytes?: number | undefined;
}

export function buildMorningBriefCardV2(input: MorningBriefCardV2Input): FeishuCardV2 {
  const variant = input.variant ?? "morning_brief";
  const template: FeishuCardTemplate = variant === "intraday_signal" ? "orange" : "blue";
  const defaultTitle = variant === "intraday_signal" ? "⚡ 盘中强信号快报" : "🌅 每日主动晨报";

  const visible = input.items.slice(0, 5);
  const omitted = Math.max(0, input.items.length - visible.length);
  const elements: FeishuCardV2Element[] = [];

  if (visible.length === 0) {
    elements.push(md("今日暂无高优待处理信号，祝工作顺心。"));
  }

  visible.forEach((item, idx) => {
    if (idx > 0) elements.push(hr());
    const rowMutKey = buildAskMutationKey(`${input.cardId}:${item.id}`, item.mutSeq ?? input.mutSeq ?? 0);
    const src = item.chatName
      ? `来自「${escapeCardMarkdown(item.chatName)}」`
      : item.senderName
        ? `来自 ${escapeCardMarkdown(item.senderName)}`
        : "";

    if (item.isMuted || item.mutedFilterId) {
      elements.push(md(`🔇 **已屏蔽**：${escapeCardMarkdown(item.title)}${src ? `（${src}）` : ""}`));
      elements.push(
        btnRow([
          cbBtn("↩️ 撤销此屏蔽规则", "default", {
            kind: "proactive_card_action",
            action: "undo_filter",
            proactiveAction: "undo_filter",
            cardId: input.cardId,
            itemId: item.id,
            signalId: item.signalId ?? item.id,
            filterId: item.mutedFilterId ?? `filter:${item.id}`,
            ...(item.chatId ? { chatId: item.chatId } : {}),
            ...(item.senderOpenId ? { senderOpenId: item.senderOpenId } : {}),
            mutationKey: rowMutKey,
            ...input.extraActionValue,
          }),
        ]),
      );
      return;
    }

    if (item.dispatchedTopicId) {
      elements.push(
        md(`**${idx + 1}. ${escapeCardMarkdown(item.title)}**${src ? ` · ${src}` : ""}\n🚀 已独立派单至话题 \`${noTick(item.dispatchedTopicId)}\``),
      );
      return;
    }

    elements.push(
      md(`**${idx + 1}. ${escapeCardMarkdown(item.title)}**${src ? ` · ${src}` : ""}\n${escapeCardMarkdown(item.summary)}`),
    );

    // Cap dynamic callback text fields so `value` + `behaviors[0].value` never bloat the card;
    // full signal content is retrievable downstream via `signalId` / `itemId`.
    const safeChatName = item.chatName ? truncatePlainUtf8(item.chatName, 200) : undefined;
    const safeTitle = truncatePlainUtf8(item.title, 200);
    const safePrompt = truncatePlainUtf8(item.suggestedPrompt ?? item.summary, 600);
    const safePattern = truncatePlainUtf8(item.topicKey ?? item.title, 200);

    const base: Record<string, unknown> = {
      kind: "proactive_card_action",
      cardId: input.cardId,
      itemId: item.id,
      signalId: item.signalId ?? item.id,
      ...(item.chatId ? { chatId: item.chatId } : {}),
      ...(safeChatName ? { chatName: safeChatName } : {}),
      ...(item.senderOpenId ? { senderOpenId: item.senderOpenId } : {}),
      mutationKey: rowMutKey,
      ...input.extraActionValue,
    };

    elements.push(
      btnRow([
        cbBtn("🚀 独立派单", "primary", {
          ...base,
          action: "dispatch",
          proactiveAction: "dispatch",
          title: safeTitle,
          prompt: safePrompt,
        }),
        cbBtn("🔇 屏蔽此群", "default", {
          ...base,
          action: "filter_messages",
          proactiveAction: "filter_messages",
          filterScope: "chat",
        }),
        cbBtn("🙈 忽略相似", "default", {
          ...base,
          action: "ignore",
          proactiveAction: "ignore",
          filterScope: "similar",
          pattern: safePattern,
        }),
      ]),
    );
  });

  if (omitted > 0) {
    elements.push(hr());
    elements.push(
      md(
        input.fallbackWebUrl
          ? `其余 **${omitted}** 条次优信号已收起，[前往 Web 面板查看全部 ↗](${input.fallbackWebUrl})`
          : `其余 **${omitted}** 条次优信号已收起（单卡至多展示 5 条）。`,
        "notation",
      ),
    );
  }

  return enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain(input.title ? oneLine(input.title) : defaultTitle),
        ...(input.dateLabel ? { subtitle: plain(oneLine(input.dateLabel)) } : {}),
        template,
      },
      body: { direction: "vertical", elements },
    },
    input.fallbackWebUrl,
    input.maxBytes,
  );
}

// --- Standard Card ⑤: Terminal Outcome Return Summary Card ---

export interface OutcomeReturnCardV2Input {
  cardId: string;
  outcomeId: string;
  topicId: string;
  workId?: string | undefined;
  title: string;
  status?: "succeeded" | "partial" | "failed" | undefined;
  conclusionLines: ReadonlyArray<string>;
  openQuestions?: ReadonlyArray<string> | undefined;
  threadUrl: string;
  webDeepLinkUrl: string;
  includeAckButton?: boolean | undefined;
  mutSeq?: number | undefined;
  extraActionValue?: Record<string, unknown> | undefined;
  maxBytes?: number | undefined;
}

export function buildOutcomeReturnCardV2(input: OutcomeReturnCardV2Input): FeishuCardV2 {
  const status = input.status ?? "succeeded";
  const template: FeishuCardTemplate =
    status === "failed" ? "red" : status === "partial" ? "orange" : "green";
  const top3 = input.conclusionLines
    .map(l => oneLine(l))
    .filter(Boolean)
    .slice(0, 3);

  const elements: FeishuCardV2Element[] = [
    md(
      top3.map((l, i) => `${i + 1}. ${escapeCardMarkdown(l)}`).join("\n") ||
        "1. 任务已完成收口。",
    ),
  ];

  if (input.openQuestions && input.openQuestions.length > 0) {
    elements.push(
      md(`⚠️ **遗留疑点提示**\n${input.openQuestions.map(q => `- ${escapeCardMarkdown(oneLine(q))}`).join("\n")}`),
    );
  }

  const btns: FeishuButtonElement[] = [
    urlBtn("💬 跳转话题", input.threadUrl, "primary"),
    urlBtn("🌐 Web 免登详情 ↗", input.webDeepLinkUrl, "default"),
  ];

  if (input.includeAckButton) {
    btns.push(
      cbBtn("✓ 标为已读", "default", {
        kind: "outcome_action",
        action: "ack_outcome",
        cardId: input.cardId,
        outcomeId: input.outcomeId,
        topicId: input.topicId,
        ...(input.workId ? { workId: input.workId } : {}),
        mutationKey: buildAskMutationKey(input.cardId, input.mutSeq ?? 0),
        ...input.extraActionValue,
      }),
    );
  }
  elements.push(btnRow(btns));

  return enforceCardByteBudget(
    {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: plain(`🎯 结果回流摘要 · ${oneLine(input.title)}`),
        subtitle: plain(`Topic ${input.topicId}`),
        template,
      },
      body: { direction: "vertical", elements },
    },
    input.webDeepLinkUrl,
    input.maxBytes,
  );
}

// --- Internal Formatting Helpers ---

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function noTick(text: string): string {
  return text.replace(/`/g, "'").replace(UNSAFE_CTRL_RE, "").trim();
}

function formatTs(ts: number | string): string {
  if (typeof ts === "string") return ts.trim();
  return Number.isFinite(ts)
    ? new Date(ts).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC")
    : "未指定";
}

function formatReceiptLadder(stage: SecurityReceiptStage): string {
  const rank: Record<SecurityReceiptStage, number> = {
    pending: 0,
    recorded: 1,
    consumed: 2,
    observed: 3,
    archived: 4,
    unknown: 2,
  };
  const r = rank[stage] ?? 0;
  const mark = (step: number, label: string) =>
    stage === "unknown" && step === 3 ? `⚠️ ${label}(未知)` : r >= step ? `✅ ${label}` : `○ ${label}`;
  return [
    "**回执轨迹**：1.已记录 → 2.已消费 → 3.已观测生效 → 4.已归档",
    `当前进度：${mark(1, "1.已记录")} → ${mark(2, "2.已消费")} → ${mark(3, "3.已观测生效")} → ${mark(4, "4.已归档")}`,
  ].join("\n");
}

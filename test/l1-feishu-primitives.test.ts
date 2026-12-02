import { describe, expect, test } from "bun:test";
import {
  ChatModeCache,
  classifyFeishuChatMode,
  decideFeishuRoute,
  isFeishuMessageAnchorId,
  isFeishuThreadId,
  parseMechanicalCommand,
  resolveFeishuQuote,
  type FeishuInboundEvent,
  type FeishuOutboundLedgerHit,
  type FeishuRouteContext,
} from "../src/adapters/feishu-router";
import {
  FEISHU_CARD_HARD_LIMIT_BYTES,
  FEISHU_TRUNCATION_NOTICE_TEXT,
  buildAskMutationKey,
  buildFormAskCardV2,
  buildInlineChoiceCardV2,
  buildMorningBriefCardV2,
  buildMutationReceiptCardV2,
  buildOutcomeReturnCardV2,
  buildProgressCardV2,
  buildSecurityGateCardV2,
  buildSpawnRootCardM0,
  buildThreadContractCardM1,
  enforceCardByteBudget,
  escapeCardMarkdown,
  truncateUtf8,
  type FeishuButtonElement,
  type FeishuCardV2,
  type FeishuCardV2Element,
  type FeishuCollapsiblePanelElement,
  type FeishuFormElement,
} from "../src/adapters/cards-v2";

function assertValidCardV2Schema(card: FeishuCardV2): void {
  expect(card.schema).toBe("2.0");
  expect(card.config.update_multi).toBe(true);
  expect(card.header.title.tag).toBe("plain_text");
  expect(card.header.title.content.length).toBeGreaterThan(0);
  expect(typeof card.header.template).toBe("string");
  expect(Array.isArray(card.body.elements)).toBe(true);
  expect(card.body.elements.length).toBeGreaterThan(0);
  expect(Buffer.byteLength(JSON.stringify(card), "utf8")).toBeLessThanOrEqual(
    FEISHU_CARD_HARD_LIMIT_BYTES,
  );
  expect(Buffer.byteLength(JSON.stringify(card), "utf8")).toBeLessThan(
    FEISHU_CARD_HARD_LIMIT_BYTES,
  );
}

function collectButtons(elements: ReadonlyArray<FeishuCardV2Element>): FeishuButtonElement[] {
  const out: FeishuButtonElement[] = [];
  for (const el of elements) {
    if (el.tag === "button") out.push(el);
    else if (el.tag === "column_set") for (const c of el.columns) out.push(...collectButtons(c.elements));
    else if (el.tag === "form" || el.tag === "collapsible_panel") out.push(...collectButtons(el.elements));
  }
  return out;
}

function collectMarkdown(elements: ReadonlyArray<FeishuCardV2Element>): string {
  const chunks: string[] = [];
  for (const el of elements) {
    if (el.tag === "markdown") chunks.push(el.content);
    else if (el.tag === "column_set") for (const c of el.columns) chunks.push(collectMarkdown(c.elements));
    else if (el.tag === "form" || el.tag === "collapsible_panel") chunks.push(collectMarkdown(el.elements));
  }
  return chunks.join("\n");
}

const BASE_CTX: FeishuRouteContext = {
  selfOpenId: "ou_bot_overload",
  ownerOpenIds: ["ou_owner_operator"],
  requesterOpenIds: ["ou_collab_alice"],
  followOpenIds: ["ou_vip_cto"],
};

describe("Layer 1 Feishu Inbound Router (feishu-router.ts)", () => {
  test("classifyFeishuChatMode accurately distinguishes p2p, normal_group, and topic_group", () => {
    expect(classifyFeishuChatMode({ chat_type: "p2p" })).toBe("p2p");
    expect(classifyFeishuChatMode({ chatType: "private" })).toBe("p2p");
    expect(classifyFeishuChatMode({ chat_type: "group", group_message_type: "thread" })).toBe("topic_group");
    expect(classifyFeishuChatMode({ chat_type: "group", chat_mode: "topic" })).toBe("topic_group");

    const nineOfTen = Array.from({ length: 10 }, (_, i) => ({
      message_id: `om_${i}`,
      thread_id: i < 9 ? `omt_${i}` : null,
    }));
    expect(classifyFeishuChatMode({ chat_type: "group", recentSamples: nineOfTen })).toBe("topic_group");

    const eightOfTen = Array.from({ length: 10 }, (_, i) => ({
      message_id: `om_${i}`,
      thread_id: i < 8 ? `omt_${i}` : null,
    }));
    expect(classifyFeishuChatMode({ chat_type: "group", recentSamples: eightOfTen })).toBe("normal_group");

    const fourOfFour = Array.from({ length: 4 }, (_, i) => ({ thread_id: `omt_${i}` }));
    expect(classifyFeishuChatMode({ chat_type: "group", recentSamples: fourOfFour })).toBe("normal_group");
  });

  test("ChatModeCache caches classified chat modes with 24h TTL and expires cleanly", () => {
    const cache = new ChatModeCache();
    const t0 = 1_700_000_000_000;
    expect(cache.getOrClassify("oc_g1", { chat_mode: "topic" }, t0)).toBe("topic_group");
    expect(cache.getOrClassify("oc_g1", {}, t0 + 23 * 3600 * 1000)).toBe("topic_group");
    expect(cache.get("oc_g1", t0 + 24 * 3600 * 1000)).toBeUndefined();
    expect(cache.getOrClassify("oc_g1", { chat_type: "group" }, t0 + 24 * 3600 * 1000)).toBe("normal_group");
  });

  test("Step 1: intercepts bot echo, self OpenID loop, system events, empty text, and pure stickers/emojis", () => {
    expect(
      decideFeishuRoute(
        { messageId: "om_1", chatId: "oc_1", chatType: "group", senderType: "bot", senderOpenId: "ou_other", text: "hi" },
        BASE_CTX,
      ),
    ).toEqual({ kind: "ignore", reason: "self_or_bot_echo", chatMode: "normal_group" });

    expect(
      decideFeishuRoute(
        { messageId: "om_2", chatId: "oc_1", chatType: "p2p", senderType: "user", senderOpenId: "ou_bot_overload", text: "/status" },
        BASE_CTX,
      ),
    ).toEqual({ kind: "ignore", reason: "self_or_bot_echo", chatMode: "p2p" });

    const noisy: FeishuInboundEvent[] = [
      { messageId: "om_3", chatId: "oc_1", senderOpenId: "ou_owner_operator", messageType: "sticker", text: "[赞]" },
      { messageId: "om_4", chatId: "oc_1", senderOpenId: "ou_owner_operator", isSystemEvent: true, text: "加入群聊" },
      { messageId: "om_5", chatId: "oc_1", senderOpenId: "ou_owner_operator", text: "   " },
      { messageId: "om_6", chatId: "oc_1", senderOpenId: "ou_owner_operator", text: "[微笑][玫瑰]" },
      { messageId: "om_7", chatId: "oc_1", senderOpenId: "ou_owner_operator", text: "👍👍🎉" },
    ];
    for (const ev of noisy) {
      const res = decideFeishuRoute(ev, BASE_CTX);
      expect(res.kind).toBe("ignore");
      if (res.kind === "ignore") expect(res.reason).toBe("non_actionable_message");
    }
  });

  test("Step 2: parses mechanical commands (/cancel, /revoke, /status, /new, /next) and enforces owner-only permission", () => {
    for (const cmd of ["cancel", "revoke", "status", "new"] as const) {
      const res = decideFeishuRoute(
        { messageId: `om_${cmd}`, chatId: "oc_dm", chatType: "p2p", senderOpenId: "ou_owner_operator", text: `/${cmd}` },
        BASE_CTX,
      );
      expect(res.kind).toBe("mechanical_command");
      if (res.kind === "mechanical_command") {
        expect(res.command).toBe(cmd);
        expect(res.body).toBeUndefined();
      }
    }

    const nextRes = decideFeishuRoute(
      {
        messageId: "om_next",
        chatId: "oc_grp",
        chatType: "group",
        senderOpenId: "ou_owner_operator",
        text: "@_user_1 /next 跑完单测后把覆盖率贴到话题里",
        mentions: [{ key: "@_user_1", openId: "ou_bot_overload" }],
      },
      BASE_CTX,
    );
    expect(nextRes.kind).toBe("mechanical_command");
    if (nextRes.kind === "mechanical_command") {
      expect(nextRes.command).toBe("next");
      expect(nextRes.body).toBe("跑完单测后把覆盖率贴到话题里");
    }

    expect(
      decideFeishuRoute(
        { messageId: "om_unauth", chatId: "oc_grp", chatType: "group", senderOpenId: "ou_collab_alice", text: "/cancel" },
        BASE_CTX,
      ),
    ).toEqual({
      kind: "reject_unauthorized",
      reason: "command_owner_mismatch",
      actorRole: "requester",
      chatMode: "normal_group",
      command: "cancel",
    });

    expect(parseMechanicalCommand("/nextjs migration")).toBeNull();
    expect(parseMechanicalCommand("/next   ")).toBeNull();
  });

  test("Step 3: strictly separates om_ anchors from omt_ thread IDs and resolves 3-tier quotes", () => {
    expect(isFeishuMessageAnchorId("om_abc123")).toBe(true);
    expect(isFeishuMessageAnchorId("omt_abc123")).toBe(false);
    expect(isFeishuThreadId("omt_abc123")).toBe(true);
    expect(isFeishuThreadId("om_abc123")).toBe(false);

    const ledger = new Map<string, FeishuOutboundLedgerHit>([
      ["om_bot_card_99", { messageId: "om_bot_card_99", topicId: "topic_alpha", workId: "work_alpha", threadId: "omt_alpha" }],
    ]);
    const ctx: FeishuRouteContext = {
      ...BASE_CTX,
      boundThreads: { omt_bound_1: { threadId: "omt_bound_1", topicId: "topic_1", workId: "work_1" } },
      ledgerLookup: id => ledger.get(id),
    };

    const swapped = resolveFeishuQuote(
      { messageId: "om_in_1", chatId: "oc_grp", rootMessageId: "omt_bad", threadId: "om_bad" },
      ctx,
    );
    expect(swapped.rootMessageId).toBeUndefined();
    expect(swapped.threadId).toBeUndefined();
    expect(swapped.tier).toBeNull();

    const tier1 = resolveFeishuQuote(
      { messageId: "om_in_2", chatId: "oc_grp", threadId: "omt_bound_1", rootMessageId: "om_root_1" },
      ctx,
    );
    expect(tier1.tier).toBe(1);
    expect(tier1.matchKind).toBe("bound_thread");
    expect(tier1.targetTopicId).toBe("topic_1");

    const tier2 = resolveFeishuQuote(
      { messageId: "om_in_3", chatId: "oc_grp", threadId: "omt_other", parentMessageId: "om_bot_card_99" },
      ctx,
    );
    expect(tier2.tier).toBe(2);
    expect(tier2.matchKind).toBe("ledger_anchor");
    expect(tier2.targetTopicId).toBe("topic_alpha");
    expect(tier2.crossThreadQuoteId).toBe("om_bot_card_99");

    const extBotIgnored = decideFeishuRoute(
      {
        messageId: "om_in_4",
        chatId: "oc_grp",
        chatMode: "topic",
        threadId: "omt_bound_1",
        parentMessageId: "om_sentry_msg",
        quotedSenderType: "bot",
        quotedSenderOpenId: "ou_sentry_bot",
        senderOpenId: "ou_owner_operator",
        text: "这条告警我来看",
      },
      ctx,
    );
    expect(extBotIgnored.kind).toBe("ignore");
    if (extBotIgnored.kind === "ignore") expect(extBotIgnored.reason).toBe("external_bot_quote");

    const extBotMentioned = decideFeishuRoute(
      {
        messageId: "om_in_5",
        chatId: "oc_grp",
        chatMode: "topic",
        threadId: "omt_bound_1",
        parentMessageId: "om_sentry_msg",
        quotedSenderType: "bot",
        quotedSenderOpenId: "ou_sentry_bot",
        senderOpenId: "ou_owner_operator",
        mentionsSelf: true,
        text: "@_user_1 帮我分析这条告警",
      },
      ctx,
    );
    expect(extBotMentioned.kind).toBe("route");
  });

  test("Steps 4, 5, 6: routes P2P/Owner vs Requester escalation, VIP silent signal, and ambient observe", () => {
    const p2p = decideFeishuRoute(
      { messageId: "om_p1", chatId: "oc_dm", chatType: "p2p", senderOpenId: "ou_owner_operator", text: "整理今日纪要" },
      BASE_CTX,
    );
    expect(p2p.kind).toBe("route");
    if (p2p.kind === "route") {
      expect(p2p.target).toBe("coordinator");
      expect(p2p.actorRole).toBe("owner");
      expect(p2p.requiresOwnerEscalation).toBe(false);
    }

    const req = decideFeishuRoute(
      { messageId: "om_g1", chatId: "oc_team", chatType: "group", senderOpenId: "ou_collab_alice", mentionsSelf: true, text: "@_user_1 查下网关状态" },
      BASE_CTX,
    );
    expect(req.kind).toBe("route");
    if (req.kind === "route") {
      expect(req.actorRole).toBe("requester");
      expect(req.requiresOwnerEscalation).toBe(true);
      expect(req.escalationPolicy).toBe("escalate_to_owner");
    }

    const vip = decideFeishuRoute(
      { messageId: "om_vip", chatId: "oc_team", chatType: "group", senderOpenId: "ou_vip_cto", text: "周五前锁死发布窗口" },
      BASE_CTX,
    );
    expect(vip.kind).toBe("vip_follow_signal");
    if (vip.kind === "vip_follow_signal") expect(vip.silentPublicReply).toBe(true);

    const ambient = decideFeishuRoute(
      { messageId: "om_amb", chatId: "oc_team", chatType: "group", senderOpenId: "ou_collab_alice", text: "中午吃什么？" },
      BASE_CTX,
    );
    expect(ambient.kind).toBe("ambient_observe");
    if (ambient.kind === "ambient_observe") expect(ambient.ambientWake).toBe(false);
  });
});

describe("Layer 1 Feishu CardKit JSON 2.0 Builders & Safety Utilities (cards-v2.ts)", () => {
  test("escapeCardMarkdown & buildAskMutationKey enforce layout safety and monotonic deduplication keys", () => {
    const raw = "核对 **重点**\u0000\u0007 与 <at id=all>所有人</at>，保留 `<at id=all>`：\n```ts\nconst ok = a < b;\n```";
    const escaped = escapeCardMarkdown(raw);
    expect(escaped).toContain("**重点**");
    expect(escaped).not.toContain("\u0000");
    expect(escaped).toContain("&lt;at id=all&gt;所有人&lt;/at&gt;");
    expect(escaped).toContain("`<at id=all>`");
    expect(escaped).toContain("const ok = a < b;");
    expect((escapeCardMarkdown("```sh\necho 1").match(/```/g) ?? []).length).toBe(2);

    expect(buildAskMutationKey("card_1", 0)).not.toBe(buildAskMutationKey("card_1", 1));
    const longId = "proactive_outbox_card_with_extremely_long_identifier_998877665544332211";
    expect(buildAskMutationKey(longId, 9).length).toBeLessThanOrEqual(50);
    expect(buildAskMutationKey(longId, 9)).not.toBe(buildAskMutationKey(longId, 10));
  });

  test("Standard Card ①: M0 status color transitions & M1 blue workspace contract card", () => {
    const map = { spawning: "wathet", active: "wathet", completed: "green", archiving: "grey", failed: "red" } as const;
    for (const [status, tpl] of Object.entries(map) as Array<[keyof typeof map, string]>) {
      const m0 = buildSpawnRootCardM0({
        cardId: "m0",
        topicId: "t_1",
        title: "重构连接池",
        status,
        workspaceSummary: ".worktrees/wt-l1",
        progressLine: "已完成 3/5",
        threadUrl: "https://applink.feishu.cn/client/chat/open?chatId=oc_1",
      });
      assertValidCardV2Schema(m0);
      expect(m0.header.template).toBe(tpl);
    }

    const m1 = buildThreadContractCardM1({
      cardId: "m1",
      topicId: "t_1",
      workId: "w_1",
      title: "重构连接池",
      workspacePath: "/Users/example/ai/overload/.worktrees/wt-l1",
      branchName: "v2/l1",
      guardrails: ["严禁越界修改"],
      humanOnlyEffects: ["outbox:feishu_send"],
    });
    assertValidCardV2Schema(m1);
    expect(m1.header.template).toBe("blue");
  });

  test("Standard Card ②: Progress stall warning (>=120s), collapsed readFiles, gate-rejected carmine override, and Mutation rN->rN+1 undo", () => {
    const stalled = buildProgressCardV2({
      cardId: "p1",
      title: "静态扫描",
      phase: "running",
      currentStep: "扫描 server.ts",
      elapsedMs: 125_000,
      readFiles: ["src/web/server.ts"],
    });
    assertValidCardV2Schema(stalled);
    expect(stalled.header.template).toBe("orange");
    const panel = stalled.body.elements.find((e): e is FeishuCollapsiblePanelElement => e.tag === "collapsible_panel");
    expect(panel?.expanded).toBe(false);

    for (const outcome of ["denied", "cancelled", "expired"] as const) {
      const gated = buildProgressCardV2({
        cardId: `pg_${outcome}`,
        title: "外发公告",
        phase: "completed",
        currentStep: "等待审批",
        elapsedMs: 10_000,
        gateOutcome: outcome,
      });
      assertValidCardV2Schema(gated);
      expect(gated.header.template).toBe("carmine");
      expect(gated.header.title.content).toBe("⏹️ 已结束 · 审批未通过（操作未执行）");
    }

    const mut = buildMutationReceiptCardV2({
      cardId: "mut_1",
      mutationId: "m_1",
      resourceLabel: "memory/default",
      fromRevision: 3,
      toRevision: 4,
      summary: "写入新偏好",
    });
    assertValidCardV2Schema(mut);
    expect(mut.header.title.content).toContain("r3 → r4");
    expect(collectButtons(mut.body.elements).some(b => b.text.content === "↩️ 撤销此变更")).toBe(true);
  });

  test("Standard Card ③: Security Gate (>24h stale, 4-stage ladder, unknown warning, message recall) & Form Ask (multi-select + input + form_submit)", () => {
    const nowMs = Date.parse("2026-12-02T12:00:00Z");
    const gate = buildSecurityGateCardV2({
      cardId: "g1",
      itemId: "proactive:a1",
      approvalId: "a1",
      targetVersion: 2,
      digest: "sha256:1234",
      title: "群发版本公告",
      humanConclusion: "向研发大群发送上线公告",
      canonicalTarget: "/Users/example/ai/overload/outbox/msg.json",
      expiresAt: "2026-12-02 20:00 UTC",
      nowMs,
      evidenceCapturedAtMs: nowMs - 26 * 3600 * 1000,
      evidenceDetails: ["群：oc_dev"],
      state: "open",
      receiptStage: "recorded",
    });
    assertValidCardV2Schema(gate);
    expect(gate.header.template).toBe("orange");
    expect(gate.header.subtitle?.content).toContain("逾期自动作废");
    const gateMd = collectMarkdown(gate.body.elements);
    expect(gateMd).toContain("证据新鲜度警告（>24h）");
    expect(gateMd).toContain("1.已记录 → 2.已消费 → 3.已观测生效 → 4.已归档");
    expect(collectButtons(gate.body.elements).map(b => b.text.content)).toEqual([
      "批准一次",
      "本会话放行此目录",
      "拒绝",
    ]);

    const deliveredUnknown = buildSecurityGateCardV2({
      cardId: "g2",
      itemId: "proactive:a2",
      approvalId: "a2",
      targetVersion: 1,
      title: "外发消息",
      humanConclusion: "外发飞书通知",
      canonicalTarget: "feishu://chat/oc_dev",
      expiresAt: "2026-12-02 20:00 UTC",
      evidenceDetails: "摘要",
      state: "resolved",
      receiptStage: "unknown",
      externalMessageId: "om_sent_888",
    });
    assertValidCardV2Schema(deliveredUnknown);
    expect(collectMarkdown(deliveredUnknown.body.elements)).toContain("切勿重复点击或盲目重放原决定");
    const recall = collectButtons(deliveredUnknown.body.elements).find(b => b.text.content === "↩️ 撤回此条消息");
    expect(recall?.type).toBe("danger");
    expect(recall?.value?.externalMessageId).toBe("om_sent_888");

    const formCard = buildFormAskCardV2({
      cardId: "f1",
      itemId: "ask_1",
      title: "选择范围",
      prompt: "请组合选择迁移模块并填写备注：",
      fields: [
        { kind: "single_select", name: "mode", label: "模式", options: [{ label: "灰度", value: "canary" }] },
        {
          kind: "multi_select",
          name: "mods",
          label: "模块",
          options: [
            { label: "路由", value: "router" },
            { label: "卡片", value: "cards" },
          ],
        },
        { kind: "input", name: "note", label: "补充说明" },
      ],
    });
    assertValidCardV2Schema(formCard);
    const form = formCard.body.elements.find((e): e is FeishuFormElement => e.tag === "form");
    expect(form).toBeDefined();
    expect(form!.elements.map(e => e.tag)).toContain("select_static");
    expect(form!.elements.map(e => e.tag)).toContain("multi_select_static");
    expect(form!.elements.map(e => e.tag)).toContain("input");
    const submit = form!.elements.find((e): e is FeishuButtonElement => e.tag === "button");
    expect(submit?.action_type).toBe("form_submit");

    const inline = buildInlineChoiceCardV2({
      cardId: "ic_1",
      itemId: "ask_2",
      title: "合并策略",
      prompt: "请选择：",
      options: [
        { label: "Squash", value: "squash" },
        { label: "Rebase", value: "rebase" },
      ],
    });
    assertValidCardV2Schema(inline);
    expect(collectButtons(inline.body.elements)).toHaveLength(2);
  });

  test("Standard Card ④, ⑤ & >28KB enforceCardByteBudget auto-truncation safeguard", () => {
    const items = Array.from({ length: 7 }, (_, i) => ({
      id: `s_${i + 1}`,
      title: `重点信号 #${i + 1}`,
      summary: `摘要 ${i + 1}`,
      chatId: `oc_${i + 1}`,
      chatName: `群 ${i + 1}`,
      ...(i === 1 ? { isMuted: true, mutedFilterId: "flt_2" } : {}),
    }));
    const brief = buildMorningBriefCardV2({ cardId: "b1", items, fallbackWebUrl: "http://127.0.0.1:4870/pulse" });
    assertValidCardV2Schema(brief);
    expect(brief.header.template).toBe("blue");
    expect(collectMarkdown(brief.body.elements)).not.toContain("重点信号 #6");
    expect(collectButtons(brief.body.elements).some(b => b.text.content === "↩️ 撤销此屏蔽规则")).toBe(true);

    const intraday = buildMorningBriefCardV2({ cardId: "b2", variant: "intraday_signal", items: items.slice(0, 2) });
    expect(intraday.header.template).toBe("orange");

    const outcome = buildOutcomeReturnCardV2({
      cardId: "o1",
      outcomeId: "out_1",
      topicId: "t_1",
      title: "L1 交付",
      conclusionLines: ["结论一", "结论二", "结论三", "第四行自动忽略"],
      openQuestions: ["待确认 VIP 初始订阅列表"],
      threadUrl: "https://applink.feishu.cn/client/chat/open?chatId=oc_1",
      webDeepLinkUrl: "http://127.0.0.1:4870/pulse?tab=outcomes&token=xyz",
    });
    assertValidCardV2Schema(outcome);
    expect(collectMarkdown(outcome.body.elements)).toContain("遗留疑点提示");
    expect(collectButtons(outcome.body.elements)).toHaveLength(2);

    const oversized: FeishuCardV2 = {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: { title: { tag: "plain_text", content: "超长预算测试" }, template: "blue" },
      body: {
        direction: "vertical",
        elements: [
          { tag: "markdown", content: "超长正文日志行 ".repeat(2500) },
          {
            tag: "collapsible_panel",
            expanded: false,
            header: { title: { tag: "plain_text", content: "详情" } },
            elements: [{ tag: "markdown", content: "折叠长文本 ".repeat(2000) }],
          },
          {
            tag: "column_set",
            columns: [
              {
                tag: "column",
                width: "auto",
                elements: [{ tag: "button", text: { tag: "plain_text", content: "保留按钮" }, type: "primary", value: { ok: 1 } }],
              },
            ],
          },
        ],
      },
    };
    const origBytes = Buffer.byteLength(JSON.stringify(oversized), "utf8");
    expect(origBytes).toBeGreaterThan(50_000);

    const trimmed = enforceCardByteBudget(oversized, "http://127.0.0.1:4870/pulse", 26_000);
    expect(Buffer.byteLength(JSON.stringify(oversized), "utf8")).toBe(origBytes);
    const trimmedStr = JSON.stringify(trimmed);
    expect(Buffer.byteLength(trimmedStr, "utf8")).toBeLessThanOrEqual(26_000);
    expect(Buffer.byteLength(trimmedStr, "utf8")).toBeLessThan(FEISHU_CARD_HARD_LIMIT_BYTES);
    expect(trimmedStr).toContain(FEISHU_TRUNCATION_NOTICE_TEXT);
    expect(collectButtons(trimmed.body.elements).some(b => b.text.content === "保留按钮")).toBe(true);
  });

  test("Adversarial <=28KB cap: (a) 5x3KB MorningBrief, (b) >50KB multi-field FormAsk, (c) massive button value/extraActionValue & minimal fallback", () => {
    // (a) 5 items * ~3.2KB summary + long title/topicKey/chatName in MorningBriefCardV2
    const fiveHeavySignals = Array.from({ length: 5 }, (_, i) => ({
      id: `heavy_sig_${i + 1}`,
      signalId: `sig_uuid_${i + 1}`,
      title: `【高优故障信号 #${i + 1}】` + "长标题上下文描述".repeat(35),
      summary: `详细调用链异常摘要第 ${i + 1} 组：` + "核心服务延迟飙升与队列积压取证日志片段 ".repeat(60),
      chatId: `oc_heavy_${i + 1}`,
      chatName: `架构稳定性值班大群_${"长群名".repeat(30)}_${i + 1}`,
      topicKey: `incident_pattern_${"k".repeat(400)}_${i + 1}`,
    }));
    const heavyBrief = buildMorningBriefCardV2({
      cardId: "brief_heavy_5x3k",
      items: fiveHeavySignals,
      fallbackWebUrl: "http://127.0.0.1:4870/pulse",
    });
    assertValidCardV2Schema(heavyBrief);
    const heavyBriefBytes = Buffer.byteLength(JSON.stringify(heavyBrief), "utf8");
    expect(heavyBriefBytes).toBeLessThanOrEqual(26_000);
    expect(heavyBriefBytes).toBeLessThanOrEqual(FEISHU_CARD_HARD_LIMIT_BYTES);
    expect(collectButtons(heavyBrief.body.elements).some(b => b.value?.action === "dispatch")).toBe(true);

    // (b) >50KB multi-field FormAskCardV2 with many long-label options, markdown labels, and defaults
    const heavyFields = Array.from({ length: 8 }, (_, fIdx) =>
      fIdx % 3 === 2
        ? ({
            kind: "input" as const,
            name: `note_${fIdx}`,
            label: `第 ${fIdx + 1} 项详细补充说明 ` + "字段长描述".repeat(40),
            placeholder: "请输入说明 ".repeat(25),
            defaultValue: "默认预填超长上下文内容 ".repeat(120),
          })
        : ({
            kind: fIdx % 2 === 0 ? ("multi_select" as const) : ("single_select" as const),
            name: `select_field_${fIdx}`,
            label: `第 ${fIdx + 1} 组模块与环境策略选择 ` + "说明文字".repeat(40),
            required: true,
            ...(fIdx % 2 === 0
              ? { selectedValues: ["opt_0", "opt_1"] }
              : { initialOption: "opt_0" }),
            options: Array.from({ length: 35 }, (__, oIdx) => ({
              label: `选项 ${fIdx}-${oIdx}：` + "子系统灰度批次与回滚水位说明 ".repeat(6),
              value: `opt_${oIdx}_${"v".repeat(40)}`,
            })),
          }),
    );
    const heavyForm = buildFormAskCardV2({
      cardId: "form_heavy_50k",
      itemId: "ask_heavy_1",
      title: "大规模发布表单确认",
      prompt: "请核对以下全部子系统的灰度配置项：\n" + "表单前置长说明段落 ".repeat(200),
      fields: heavyFields,
      fallbackWebUrl: "http://127.0.0.1:4870/decide",
    });
    assertValidCardV2Schema(heavyForm);
    const heavyFormJson = JSON.stringify(heavyForm);
    const heavyFormBytes = Buffer.byteLength(heavyFormJson, "utf8");
    expect(heavyFormBytes).toBeLessThanOrEqual(26_000);
    expect(heavyFormBytes).toBeLessThanOrEqual(FEISHU_CARD_HARD_LIMIT_BYTES);
    expect(heavyFormJson).toContain(FEISHU_TRUNCATION_NOTICE_TEXT);

    // (c) Extreme card with >80KB button `value` / `extraActionValue` + huge fallback URL + tight cap
    const monsterPayload: Record<string, unknown> = {
      action: "decide",
      cardId: "monster_card",
      itemId: "attn_monster",
      answer: "approve",
      giantString: "X".repeat(45_000),
      giantNested: { arr: Array.from({ length: 200 }, (_, i) => `nested_payload_${i}_${"Z".repeat(200)}`) },
    };
    for (let k = 0; k < 40; k++) {
      monsterPayload[`extra_key_${k}`] = "payload_blob_".repeat(120);
    }
    const extremeButtonCard = buildSecurityGateCardV2({
      cardId: "gate_monster",
      itemId: "attn_monster",
      approvalId: "app_monster",
      targetVersion: 1,
      title: "超长标题".repeat(100),
      humanConclusion: "超长结论".repeat(200),
      canonicalTarget: `/Users/example/${"deep_dir/".repeat(120)}target.json`,
      expiresAt: "2026-12-02 20:00 UTC",
      evidenceDetails: Array.from({ length: 100 }, (_, i) => `证据行 #${i}: ${"E".repeat(200)}`),
      extraActionValue: monsterPayload,
      fallbackWebUrl: `http://127.0.0.1:4870/decide?blob=${"Q".repeat(10_000)}`,
    });
    assertValidCardV2Schema(extremeButtonCard);
    expect(Buffer.byteLength(JSON.stringify(extremeButtonCard), "utf8")).toBeLessThanOrEqual(
      FEISHU_CARD_HARD_LIMIT_BYTES,
    );

    // Also test Stage 4 absolute minimal card fallback when 150 buttons cannot fit into a 1,024-byte budget
    const manyButtonsCard: FeishuCardV2 = {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: { title: { tag: "plain_text", content: "极端多按钮压测".repeat(30) }, template: "orange" },
      body: {
        direction: "vertical",
        elements: Array.from({ length: 60 }, (_, i) => ({
          tag: "button" as const,
          text: { tag: "plain_text" as const, content: `按钮_${i}` },
          type: "default" as const,
          value: { action: "noop", idx: i, blob: "B".repeat(500) },
        })),
      },
    };
    const minimalCapped = enforceCardByteBudget(manyButtonsCard, "http://127.0.0.1:4870", 1_024);
    assertValidCardV2Schema(minimalCapped);
    expect(Buffer.byteLength(JSON.stringify(minimalCapped), "utf8")).toBeLessThanOrEqual(1_024);
    expect(JSON.stringify(minimalCapped)).toContain(FEISHU_TRUNCATION_NOTICE_TEXT);
  });

  test("Defect 2 regression: truncateUtf8 strictly balances ``` fences across every byte boundary even with inline `hi` backticks", () => {
    const sampleWithTemplateLiterals = [
      "变更代码预览：",
      "```ts",
      "const tpl = `hi`;",
      "const greeting = `hello ${tpl} world`;",
      "const x = 1234567890;",
      "```",
      "收尾段落后再跟一段：",
      "```sh",
      "echo `uname -a` && ls -la",
      "```",
    ].join("\n");

    const fullBytes = Buffer.byteLength(sampleWithTemplateLiterals, "utf8");
    for (let maxBytes = 1; maxBytes <= fullBytes + 12; maxBytes++) {
      const truncated = truncateUtf8(sampleWithTemplateLiterals, maxBytes);
      const actualBytes = Buffer.byteLength(truncated, "utf8");
      const fenceCount = (truncated.match(/```/g) ?? []).length;

      expect(actualBytes).toBeLessThanOrEqual(maxBytes);
      expect(fenceCount % 2).toBe(0);
    }
  });
});

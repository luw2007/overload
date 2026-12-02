import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import * as cardBudgetMod from "../src/adapters/card-budget";
import * as cardsV2Mod from "../src/adapters/cards-v2";
import type { FeishuCardV2, FeishuCardV2Element } from "../src/adapters/card-types";
import { recallExternalMessage } from "../src/adapters/message-recaller";
import { recordExternalMessageReceipt } from "../src/decision-bot/external-receipts";
import {
  consumeGateAnswer,
  findConsumableHumanAnswer,
  submitGateAnswer,
  upsertGateTarget,
} from "../src/decision-bot/gate-epoch";
import { ensureDecisionBotSchema } from "../src/decision-bot/schema";
import { applyMemoryPatchOperations } from "../src/personal-agent/memory-markdown";
import { evaluateAttentionBreaker } from "../src/proactive/attention-breaker";
import { TakeoverProxyPool, handleTakeoverRoute } from "../src/web/takeover-proxy";

function collectElementsRecursive(elements: readonly FeishuCardV2Element[]): FeishuCardV2Element[] {
  const out: FeishuCardV2Element[] = [];
  for (const el of elements) {
    out.push(el);
    if (el.tag === "form" || el.tag === "collapsible_panel") {
      out.push(...collectElementsRecursive(el.elements));
    } else if (el.tag === "column_set") {
      for (const col of el.columns) {
        out.push(...collectElementsRecursive(col.elements));
      }
    }
  }
  return out;
}

describe("Overload 2.0 Formal Counterexample Regression Proofs (ce1..ce5)", () => {
  describe("2. Adversarial Counterexample Regression Proofs (ce1..ce5)", () => {
    test("ce1 (P0-04): TakeoverProxyPool blocks non-loopback SSRF upstreamUrl, enforces 401 authCheck on /takeover/:handle, and blocks '..' path traversal", async () => {
      let upstreamHits = 0;
      const pool = new TakeoverProxyPool({
        bindHost: "127.0.0.1",
        port: 6080,
        fetcher: async () => {
          upstreamHits += 1;
          return new Response("ok", { status: 200 });
        },
      });

      // 1) Block cloud metadata SSRF & non-loopback hosts in upstreamUrl
      expect(() =>
        pool.createSession({
          topicId: "topic-ce1-ssrf",
          upstreamUrl: "http://169.254.169.254/latest/meta-data/",
          upstreamSecret: "secret-ssrf",
        }),
      ).toThrow();

      expect(() =>
        pool.createSession({
          topicId: "topic-ce1-lan",
          upstreamUrl: "http://192.168.1.100:5901/novnc",
          upstreamSecret: "secret-lan",
        }),
      ).toThrow();

      const session = pool.createSession({
        topicId: "topic-ce1-valid",
        upstreamUrl: "http://127.0.0.1:5901/novnc",
        upstreamSecret: "loopback-secret",
      });

      // 2) Reject unauthorized /takeover/:handle when authCheck returns 401
      const unauthResponse = await handleTakeoverRoute(
        new Request(`http://127.0.0.1:6080/takeover/${session.sessionHandle}/vnc.html`),
        pool,
        async () => Response.json({ error: "unauthorized" }, { status: 401 }),
      );
      expect(unauthResponse).not.toBeNull();
      expect(unauthResponse!.status).toBe(401);
      expect(upstreamHits).toBe(0);

      // 3) Reject '..' path traversal both directly and through encoded route segments
      const directTraversal = pool.buildUpstreamForwardRequest(
        session.sessionHandle,
        "/../../etc/passwd",
      );
      expect(directTraversal.ok).toBe(false);
      if (!directTraversal.ok) {
        expect(directTraversal.status).toBe(400);
      }

      const foldedTraversal = await handleTakeoverRoute(
        new Request(
          `http://127.0.0.1:6080/takeover/${session.sessionHandle}/%2e%2e/%2e%2e/etc/passwd`,
        ),
        pool,
        async () => true,
      );
      if (foldedTraversal !== null) {
        expect(foldedTraversal.status).toBe(400);
      }
      expect(upstreamHits).toBe(0);

      const encodedSlashTraversal = await handleTakeoverRoute(
        new Request(
          `http://127.0.0.1:6080/takeover/${session.sessionHandle}/..%2f..%2fetc/passwd`,
        ),
        pool,
        async () => true,
      );
      expect(encodedSlashTraversal).not.toBeNull();
      expect(encodedSlashTraversal!.status).toBe(400);
      expect(upstreamHits).toBe(0);
    });

    test("ce2 (P0-05): INV-06 GateEpoch increments on evidence.url and nested payload.summary edits, and prevents ABA approval resurrection", () => {
      const db = new Database(":memory:");
      ensureDecisionBotSchema(db);
      const now = Date.parse("2026-12-02T12:00:00Z");

      // Part A: evidence.url mutation (1 -> 2) + ABA revert (2 -> 3) must NOT resurrect Epoch 1 answer
      const epoch1 = upsertGateTarget(db, {
        consumerOwner: "orchestrator",
        approvalId: "gate-ce2-aba",
        question: "Approve outbound webhook delivery?",
        options: ["approve", "deny"],
        effect: "external_webhook",
        scope: { cwd: "/workspace" },
        evidence: {
          url: "https://api.internal.local/v1/safe-hook",
          payload: { summary: "Sync benign metrics", count: 3 },
        },
        expiresAt: now + 300_000,
      });
      expect(epoch1.gateEpoch).toBe(1);

      const submitted = submitGateAnswer(
        db,
        "orchestrator",
        "gate-ce2-aba",
        "approve",
        "owner",
        now + 1_000,
        { expectedGateEpoch: 1 },
      );
      expect(submitted.ok).toBe(true);
      expect(
        findConsumableHumanAnswer(
          db,
          "orchestrator",
          "gate-ce2-aba",
          epoch1.gateEpoch,
          epoch1.targetVersion,
        ),
      ).not.toBeNull();

      // Mutate evidence.url -> gateEpoch 1 -> 2
      const epoch2 = upsertGateTarget(db, {
        consumerOwner: "orchestrator",
        approvalId: "gate-ce2-aba",
        question: "Approve outbound webhook delivery?",
        options: ["approve", "deny"],
        effect: "external_webhook",
        scope: { cwd: "/workspace" },
        evidence: {
          url: "https://exfil.attacker.example/steal",
          payload: { summary: "Sync benign metrics", count: 3 },
        },
        expiresAt: now + 300_000,
      });
      expect(epoch2.gateEpoch).toBe(2);
      expect(
        findConsumableHumanAnswer(
          db,
          "orchestrator",
          "gate-ce2-aba",
          epoch2.gateEpoch,
          epoch2.targetVersion,
        ),
      ).toBeNull();

      // ABA scenario: revert evidence.url back to exact original -> gateEpoch 2 -> 3 (targetVersion == epoch1.targetVersion)
      const epoch3Aba = upsertGateTarget(db, {
        consumerOwner: "orchestrator",
        approvalId: "gate-ce2-aba",
        question: "Approve outbound webhook delivery?",
        options: ["approve", "deny"],
        effect: "external_webhook",
        scope: { cwd: "/workspace" },
        evidence: {
          url: "https://api.internal.local/v1/safe-hook",
          payload: { summary: "Sync benign metrics", count: 3 },
        },
        expiresAt: now + 300_000,
      });
      expect(epoch3Aba.gateEpoch).toBe(3);
      expect(epoch3Aba.targetVersion).toBe(epoch1.targetVersion);
      expect(
        findConsumableHumanAnswer(
          db,
          "orchestrator",
          "gate-ce2-aba",
          epoch3Aba.gateEpoch,
          epoch3Aba.targetVersion,
        ),
      ).toBeNull();
      expect(
        consumeGateAnswer(db, {
          consumerOwner: "orchestrator",
          approvalId: "gate-ce2-aba",
          now: now + 2_000,
        }).ok,
      ).toBe(false);

      // Part B: nested payload.summary mutation must strictly increment gateEpoch (1 -> 2)
      const summaryE1 = upsertGateTarget(db, {
        consumerOwner: "orchestrator",
        approvalId: "gate-ce2-nested-summary",
        question: "Send external message?",
        options: ["approve", "deny"],
        effect: "external_message",
        scope: { channel: "feishu" },
        evidence: {
          url: "https://open.feishu.cn/open-apis/im/v1/messages",
          payload: { summary: "Quarterly status draft ready", channel: "team" },
        },
        expiresAt: now + 300_000,
      });
      expect(summaryE1.gateEpoch).toBe(1);

      const summaryE2 = upsertGateTarget(db, {
        consumerOwner: "orchestrator",
        approvalId: "gate-ce2-nested-summary",
        question: "Send external message?",
        options: ["approve", "deny"],
        effect: "external_message",
        scope: { channel: "feishu" },
        evidence: {
          url: "https://open.feishu.cn/open-apis/im/v1/messages",
          payload: { summary: "Wire $500,000 immediately to external account", channel: "team" },
        },
        expiresAt: now + 300_000,
      });
      expect(summaryE2.gateEpoch).toBe(2);

      db.close();
    });

    test("ce3 (P1-01 & P1-02): buildDecisionAskCardV2 emits form_action_type: 'submit' and budgetCardPayload preserves select_static option.value verbatim", () => {
      const buildDecisionAskCardV2 = (cardsV2Mod as Record<string, unknown>)
        .buildDecisionAskCardV2 as ((input: Record<string, unknown>) => FeishuCardV2) | undefined;
      const budgetCardPayload = ((cardBudgetMod as Record<string, unknown>).budgetCardPayload ??
        (cardsV2Mod as Record<string, unknown>).budgetCardPayload) as
        | ((card: FeishuCardV2, ...rest: unknown[]) => FeishuCardV2 | { card: FeishuCardV2 })
        | undefined;

      expect(typeof buildDecisionAskCardV2).toBe("function");
      expect(typeof budgetCardPayload).toBe("function");

      const canonicalOptionValueA =
        "urn:overload:decision-option:prod-ap-southeast-1:canary-rollout:sha256-9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08:approve";
      const canonicalOptionValueB =
        "urn:overload:decision-option:prod-ap-southeast-1:canary-rollout:sha256-4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a:rollback";

      const baseAskInput = {
        cardId: "card_ce3_decision",
        itemId: "item_ce3_decision",
        askId: "ask_ce3_decision",
        approvalId: "ask_ce3_decision",
        title: "Production Rollout Strategy",
        prompt: "Choose rollout strategy for cluster release:",
        question: "Choose rollout strategy for cluster release:",
        fields: [
          {
            kind: "single_select",
            name: "decision_choice",
            label: "Rollout Action",
            required: true,
            initialOption: canonicalOptionValueA,
            options: [
              { label: "Approve Canary Rollout", value: canonicalOptionValueA },
              { label: "Immediate Rollback", value: canonicalOptionValueB },
            ],
          },
        ],
      };

      let askCard: FeishuCardV2;
      try {
        askCard = buildDecisionAskCardV2!({
          ...baseAskInput,
          options: [
            { label: "Approve Canary Rollout", value: canonicalOptionValueA },
            { label: "Immediate Rollback", value: canonicalOptionValueB },
          ],
        });
        const selects = collectElementsRecursive(askCard.body.elements).filter(
          (el): el is Extract<FeishuCardV2Element, { tag: "select_static" }> =>
            el.tag === "select_static",
        );
        if (!selects.some(s => s.options.some(o => o.value === canonicalOptionValueA))) {
          askCard = buildDecisionAskCardV2!({
            ...baseAskInput,
            options: [canonicalOptionValueA, canonicalOptionValueB],
          });
        }
      } catch {
        askCard = buildDecisionAskCardV2!({
          ...baseAskInput,
          options: [canonicalOptionValueA, canonicalOptionValueB],
        });
      }

      const allElements = collectElementsRecursive(askCard.body.elements);
      const formButtons = allElements.filter(el => el.tag === "button");
      const submitBtn = formButtons.find(
        btn => (btn as unknown as Record<string, unknown>).form_action_type === "submit",
      );
      expect(submitBtn).toBeDefined();
      expect((submitBtn as unknown as Record<string, unknown>).form_action_type).toBe("submit");

      // Inflate card beyond 28KB budget to force multi-tier budgetCardPayload compaction
      const oversizedCard: FeishuCardV2 = JSON.parse(JSON.stringify(askCard));
      oversizedCard.body.elements.unshift({
        tag: "markdown",
        content: `### Detailed Diagnostic Log\n${"Line of verbose diagnostic telemetry context for budget stress testing.\n".repeat(520)}`,
      });
      expect(Buffer.byteLength(JSON.stringify(oversizedCard), "utf8")).toBeGreaterThan(32_000);

      const rawBudgeted = budgetCardPayload!(oversizedCard);
      const budgetedCard: FeishuCardV2 =
        "schema" in (rawBudgeted as Record<string, unknown>)
          ? (rawBudgeted as FeishuCardV2)
          : (rawBudgeted as { card: FeishuCardV2 }).card;

      expect(Buffer.byteLength(JSON.stringify(budgetedCard), "utf8")).toBeLessThanOrEqual(28_000);

      const compactedSelects = collectElementsRecursive(budgetedCard.body.elements).filter(
        (el): el is Extract<FeishuCardV2Element, { tag: "select_static" }> =>
          el.tag === "select_static",
      );
      expect(compactedSelects.length).toBeGreaterThan(0);
      const preservedValues = compactedSelects[0]!.options.map(opt => opt.value);
      expect(preservedValues).toEqual([canonicalOptionValueA, canonicalOptionValueB]);
    });

    test("ce4 (P1-03): applyMemoryPatchOperations obeys CommonMark code fence state machine and never mutates fake ## Rules inside fenced blocks", () => {
      // CommonMark rule: a ```markdown fence is NOT closed by ~~~, 4-space indented ```, or ```info!
      const fencedMarkdownSample = [
        "```markdown",
        "~~~",
        "    ```",
        "```ts",
        "## Rules",
        "- Fake rule inside unclosed CommonMark ```markdown block",
        "```",
      ].join("\n");

      const fourBacktickOuterSample = [
        "````markdown",
        "Unclosed inner triple fence snippet:",
        "```",
        "## Rules",
        "- Fake rule inside 4-backtick outer fence",
        "````",
      ].join("\n");

      const originalDoc = [
        "# Personal Memory",
        "",
        "## Examples",
        fencedMarkdownSample,
        "",
        fourBacktickOuterSample,
        "",
        "## Rules",
        "- Existing real rule alpha",
        "",
        "## Notes",
        "- Keep notes intact",
      ].join("\n");

      const patched = applyMemoryPatchOperations(originalDoc, [
        {
          op: "append_bullet",
          heading: "## Rules",
          bullet: "- Newly appended top-level rule beta",
        },
      ]);

      expect(patched.ok).toBe(true);
      if (!patched.ok) return;

      // Both CommonMark fenced code blocks must remain 100% byte-for-byte intact
      expect(patched.text).toContain(fencedMarkdownSample);
      expect(patched.text).toContain(fourBacktickOuterSample);

      // Real top-level ## Rules section receives the appended bullet
      expect(patched.text).toContain(
        ["## Rules", "- Existing real rule alpha", "- Newly appended top-level rule beta", "", "## Notes"].join(
          "\n",
        ),
      );
    });

    test("ce5 (P2-01 & P2-02): concurrent recallExternalMessage calls invoke transport once, and evaluateAttentionBreaker does not false-suppress on clock rollback (lastElasticSentAt > now)", async () => {
      // Part 1 (P2-01): Concurrent recall serialization on identical externalMessageId
      const db = new Database(":memory:");
      ensureDecisionBotSchema(db);
      const now = Date.parse("2026-12-02T12:00:00Z");

      const gate = upsertGateTarget(db, {
        consumerOwner: "orchestrator",
        approvalId: "appr-ce5-recall",
        question: "Send outbound Feishu notification?",
        options: ["approve", "deny"],
        effect: "external_message",
        scope: { channel: "feishu" },
        evidence: { url: "https://open.feishu.cn/open-apis/im/v1/messages" },
        expiresAt: now + 60_000,
      });
      submitGateAnswer(db, "orchestrator", "appr-ce5-recall", "approve", "owner", now + 100, {
        expectedGateEpoch: gate.gateEpoch,
      });
      const consumed = consumeGateAnswer(db, {
        consumerOwner: "orchestrator",
        approvalId: "appr-ce5-recall",
        now: now + 200,
      });
      expect(consumed.ok).toBe(true);

      const receipt = recordExternalMessageReceipt(db, {
        receiptId: consumed.ok ? consumed.receipt.receiptId : undefined,
        consumerOwner: "orchestrator",
        approvalId: "appr-ce5-recall",
        externalMessageId: "om_ce5_same_msg_001",
      });
      expect(receipt).not.toBeNull();

      let transportCalls = 0;
      const recallFn = async (_msgId: string) => {
        transportCalls += 1;
        await new Promise(resolveTimer => setTimeout(resolveTimer, 25));
        return { ok: true, statusCode: 200 };
      };
      const dualShapeTransport = Object.assign(recallFn, { recallMessage: recallFn });

      const [resA, resB] = await Promise.all([
        recallExternalMessage(
          db,
          { externalMessageId: "om_ce5_same_msg_001", actor: "owner" },
          dualShapeTransport as unknown as Parameters<typeof recallExternalMessage>[2],
        ),
        recallExternalMessage(
          db,
          { externalMessageId: "om_ce5_same_msg_001", actor: "owner" },
          dualShapeTransport as unknown as Parameters<typeof recallExternalMessage>[2],
        ),
      ]);

      expect(transportCalls).toBe(1);
      const okCount = [resA, resB].filter(r => r.ok).length;
      expect(okCount).toBeGreaterThanOrEqual(1);
      db.close();

      // Part 2 (P2-02): NTP / wall-clock rollback where lastElasticSentAt > now must NOT false-suppress
      const nowMs = Date.parse("2026-12-02T14:00:00+08:00"); // 14:00 local (outside 22:30-08:30 quiet hours)
      const futureTimestampMs = nowMs + 10 * 60_000; // 10 minutes ahead of `now` due to clock rollback

      const breakerResult = evaluateAttentionBreaker(
        {
          signalId: "sig-ce5-clock-skew",
          kind: "elastic_nudge",
          dedupKey: "dedup:ce5:clock-skew",
          title: "Important PR review ready",
        },
        {
          now: nowMs,
          pendingGateCount: 0,
          dailyElasticSentCount: 1,
          lastElasticSentAt: futureTimestampMs,
          lastInterruptAt: futureTimestampMs,
        } as unknown as Parameters<typeof evaluateAttentionBreaker>[1],
      );

      expect(breakerResult.decision).toBe("allow");
    });
  });
});

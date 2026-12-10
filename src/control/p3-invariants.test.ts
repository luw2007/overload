import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyDecisionClass,
  isHardOwnerOnlyDecisionClass,
  isHardOwnerOnlyEffect,
  requiresTwoStepArmForClass,
} from "./decision-class";
import { verifyPostDecisionLiveness } from "./post-decision-liveness";
import { createWork, ensureControlSchema, getAttention, upsertAttention } from "./store";
import { consumeDecision, ensureMailboxSchema, registerTarget, writeHumanAnswer } from "../decision-bot/mailbox";
import { computeOverlapHash, findPlanOverlaps } from "../domain/plan-overlap";
import { UnifiedWorkRepository } from "../domain/work-repository";
import { WEB_OPERATOR_COOKIE } from "../web/auth-middleware";
import { handleV2ApiRoute, type V2ApiRouteContext } from "../web/v2-api-routes";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "overload-p3-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("P3-1: post-decision liveness verification (Allow-Watch 1.5s pattern)", () => {
  test("reopens resolved AttentionItem to Now with recommended_action=jump_terminal when live target stays blocked", async () => {
    const db = new Database(":memory:");
    try {
      ensureControlSchema(db);
      ensureMailboxSchema(db);

      const work = createWork(db, { title: "Live blocked session", source: "web" }, 1000);
      const target = registerTarget(db, {
        consumerOwner: "extension",
        approvalId: "ap-stuck-1",
        question: "Allow rm?",
        options: ["approve", "deny"],
        effect: "gated_tool",
        scope: {},
        evidence: {},
        expiresAt: 100_000,
      });
      upsertAttention(
        db,
        {
          item_id: "att-stuck-1",
          work_id: work.work_id,
          state: "resolved",
          effect_state: "succeeded",
          urgency: "now",
          conclusion: "Approve live hook",
          trigger: "permission_gate",
          impact: "unblocks session",
          recommendation: "approve",
          options: ["approve", "deny"],
          owner: "owner",
          expires_at: null,
          source_link: null,
          approval_id: target.approvalId,
          consumer_owner: target.consumerOwner,
          contract_revision: work.revision,
          decision_mode: "human_only",
          evidence: {},
        },
        2000,
      );

      // Approval target is still active (hook ignored allow) -> must reopen for terminal jump!
      const outcome = await verifyPostDecisionLiveness(db, {
        attentionItemId: "att-stuck-1",
        approvalId: target.approvalId,
        consumerOwner: target.consumerOwner,
        delayMs: 0,
        nowMs: () => 5000,
      });

      expect(outcome.status).toBe("still_blocked");
      expect(outcome.reopenedForJump).toBe(true);
      const after = getAttention(db, "att-stuck-1");
      expect(after?.state).toBe("open");
      expect(after?.urgency).toBe("now");
      expect(after?.effect_detail).toBe("still_blocked_after_decision");
      expect(after?.evidence.liveness_checked_at).toBe(5000);
      expect(after?.evidence.recommended_action).toBe("jump_terminal");

      // When target actually progressed -> stays resolved and records liveness_checked_at
      upsertAttention(
        db,
        {
          item_id: "att-ok-1",
          work_id: work.work_id,
          state: "resolved",
          effect_state: "succeeded",
          urgency: "now",
          conclusion: "Approve progressing hook",
          trigger: "permission_gate",
          impact: "unblocks session",
          recommendation: "approve",
          options: ["approve", "deny"],
          owner: "owner",
          expires_at: null,
          source_link: null,
          approval_id: null,
          consumer_owner: null,
          contract_revision: work.revision,
          decision_mode: "human_only",
          evidence: {},
        },
        6000,
      );
      const okOutcome = await verifyPostDecisionLiveness(db, {
        attentionItemId: "att-ok-1",
        delayMs: 0,
        nowMs: () => 7500,
        probe: () => ({ status: "progressed", detail: "session_running" }),
      });
      expect(okOutcome.status).toBe("progressed");
      expect(okOutcome.reopenedForJump).toBe(false);
      const okAfter = getAttention(db, "att-ok-1");
      expect(okAfter?.state).toBe("resolved");
      expect(okAfter?.evidence.liveness_checked_at).toBe(7500);
      expect(okAfter?.evidence.post_decision_liveness).toBe("progressed");
    } finally {
      db.close();
    }
  });
});

describe("P3-2: shared pre-dispatch plan_overlap detector & /api/v2/works/overlap", () => {
  test("detects exact and token-overlapping Works/Topics and surfaces overlapWarnings on Work creation", async () => {
    await withTempDir(async (dir) => {
      const db = new Database(":memory:");
      try {
        ensureControlSchema(db);
        const repo = new UnifiedWorkRepository({ db, stateDir: dir });
        const first = repo.createWork({ title: "重构 Feishu 决策卡路由与防重放" });
        expect(first.ok).toBe(true);

        const matches = findPlanOverlaps(db, { title: "Feishu 决策卡路由防重放重构" });
        expect(matches.length).toBeGreaterThanOrEqual(1);
        expect(computeOverlapHash("Deploy PR #42", "/repo")).toHaveLength(16);

        const token = "p3-overlap-token";
        const ctx: V2ApiRouteContext = {
          db,
          stateDir: dir,
          auth: { operatorToken: token, actor: "owner", cookieName: WEB_OPERATOR_COOKIE, strictOriginForCookie: false },
        };
        const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

        const preflight = await handleV2ApiRoute(
          new Request(
            `http://127.0.0.1:4173/api/v2/works/overlap?title=${encodeURIComponent("重构 Feishu 决策卡路由与防重放")}`,
            { headers },
          ),
          ctx,
        );
        expect(preflight?.status).toBe(200);
        const preBody = (await preflight!.json()) as { ok: boolean; overlaps: Array<{ title: string }> };
        expect(preBody.overlaps.length).toBeGreaterThanOrEqual(1);

        const created = await handleV2ApiRoute(
          new Request("http://127.0.0.1:4173/api/v2/works", {
            method: "POST",
            headers,
            body: JSON.stringify({ title: "重构 Feishu 决策卡路由与防重放", kind: "work" }),
          }),
          ctx,
        );
        expect(created?.status).toBe(201);
        const createdBody = (await created!.json()) as { ok: boolean; overlapWarnings?: Array<{ workId: string }> };
        expect(createdBody.overlapWarnings?.length).toBeGreaterThanOrEqual(1);
      } finally {
        db.close();
      }
    });
  });
});

describe("P3-3: canonical 6-class DecisionClass hard owner-only boundary", () => {
  test("classifies all 6 hard owner-only classes and prevents decision-bot auto-consumption of hard effects", () => {
    expect(classifyDecisionClass({ effect: "payment_transfer" }).decisionClass).toBe("money");
    expect(classifyDecisionClass({ effect: "export_api_key" }).decisionClass).toBe("credentials");
    expect(classifyDecisionClass({ effect: "send_feishu_message" }).decisionClass).toBe("outward");
    expect(classifyDecisionClass({ effect: "prod_deploy" }).decisionClass).toBe("irreversible");
    expect(classifyDecisionClass({ trigger: "need captcha qr_login" }).decisionClass).toBe("in_person");
    expect(classifyDecisionClass({ decisionMode: "human_only" }).decisionClass).toBe("human_only");

    expect(isHardOwnerOnlyDecisionClass("money")).toBe(true);
    expect(isHardOwnerOnlyDecisionClass("credentials")).toBe(true);
    expect(isHardOwnerOnlyDecisionClass("direction")).toBe(false);
    expect(requiresTwoStepArmForClass("outward")).toBe(true);
    expect(requiresTwoStepArmForClass("in_person")).toBe(false);
    expect(isHardOwnerOnlyEffect("payment_transfer")).toBe(true);
    expect(isHardOwnerOnlyEffect("read")).toBe(false);

    // Mailbox hard enforcement: even if target was registered as scoped_auto + bot proposed an answer,
    // a hard owner-only effect (`payment_transfer`) MUST reject bot consumption and require a human answer!
    const db = new Database(":memory:");
    try {
      ensureControlSchema(db);
      ensureMailboxSchema(db);
      const target = registerTarget(db, {
        consumerOwner: "extension",
        approvalId: "ap-money-1",
        question: "Transfer $500?",
        options: ["approve", "deny"],
        effect: "payment_transfer",
        decisionMode: "scoped_auto",
        scope: {},
        evidence: {},
        expiresAt: 100_000,
      });

      // Seed a bot proposal attempting to auto-approve
      db.run(
        "INSERT INTO bot_attempts(attempt_id,bot_id,consumer_owner,approval_id,target_version,owner_token,lease_expires_at,policy_hash,evidence_hash,state,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        ["a1", "bot-1", "extension", "ap-money-1", target.targetVersion, "tok", 50_000, "h1", target.evidenceHash, "proposed", 1000, null],
      );
      db.run(
        "INSERT INTO bot_proposals(attempt_id,consumer_owner,approval_id,target_version,action,answer,reason,evidence_refs,policy_hash,created_at,rule_id,operation_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        ["a1", "extension", "ap-money-1", target.targetVersion, "answer", "approve", "auto", "[]", "h1", 1000, "r1", "op1"],
      );

      const botAttempt = consumeDecision(db, {
        consumerOwner: "extension",
        approvalId: "ap-money-1",
        targetVersion: target.targetVersion,
        now: 2000,
        liveValid: () => true,
        policyValid: () => true,
      });
      expect(botAttempt).toBeNull();

      // Human answer succeeds cleanly!
      const human = writeHumanAnswer(db, "extension", "ap-money-1", "approve", "web:owner", 2500, target.targetVersion);
      expect(human.ok).toBe(true);
      const consumed = consumeDecision(db, {
        consumerOwner: "extension",
        approvalId: "ap-money-1",
        targetVersion: target.targetVersion,
        now: 3000,
        liveValid: () => true,
        policyValid: () => true,
      });
      expect(consumed).not.toBeNull();
    } finally {
      db.close();
    }
  });
});

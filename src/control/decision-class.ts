/**
 * Canonical 6-class owner-only DecisionClass hard boundary (P3-3).
 *
 * Mirrors Persona's `proto/decision_class.go`: prevents extensions, bots, or subagents
 * from auto-approving owner-only effects (money, outward communication, irreversible
 * destruction/deploy, credentials/secrets, explicit human_only, or in_person actions).
 */

export type HardOwnerOnlyDecisionClass =
  | "money"
  | "outward"
  | "irreversible"
  | "credentials"
  | "human_only"
  | "in_person";

export type DecisionClass = HardOwnerOnlyDecisionClass | "direction" | "scoped_auto";

export const HARD_OWNER_ONLY_CLASSES: readonly HardOwnerOnlyDecisionClass[] = Object.freeze([
  "money",
  "outward",
  "irreversible",
  "credentials",
  "human_only",
  "in_person",
]);

const HARD_OWNER_SET = new Set<string>(HARD_OWNER_ONLY_CLASSES);
const TWO_STEP_ARM_SET = new Set<string>(["money", "outward", "irreversible", "credentials"]);

const MONEY_RE =
  /(?:^|[^a-z])(?:payment|pay|charge|billing|invoice|refund|purchase|transfer|trade|order|buy|sell|withdraw|budget_spend)(?:$|[^a-z])|资金|付款|支付|转账|退款|扣费|下单|交易/i;
const CREDENTIALS_RE =
  /(?:^|[^a-z])(?:credential|secret|api[_-]?key|oauth|token|password|ssh[_-]?key|private[_-]?key|grant[_-]?access|revoke[_-]?key)(?:$|[^a-z])|凭据|密钥|密码|令牌|授权访问/i;
const OUTWARD_RE =
  /(?:^|[^a-z])(?:send|reply|post|publish|comment|email|mail|feishu|lark|slack|webhook|github_comment|github_pr|pr_create|notify_external|broadcast)(?:$|[^a-z])|外发|发消息|回复群|群通知|发邮件|发布评论/i;
const IRREVERSIBLE_RE =
  /(?:^|[^a-z])(?:delete|drop|truncate|destroy|purge|wipe|rm\s+-rf|force[_-]?push|git[_-]?push|deploy|prod[_-]?deploy|release|migration|merge_main|reset_hard)(?:$|[^a-z])|不可逆|永久删除|清空|删库|强推|上线发布/i;
const IN_PERSON_RE =
  /(?:^|[^a-z])(?:in_person|captcha|2fa|mfa|biometric|touch_id|qr_login|manual_login|physical)(?:$|[^a-z])|验证码|扫码登录|人工操作|现场处理/i;

export interface DecisionClassInput {
  readonly explicit?: string | null;
  readonly effect?: string | null;
  readonly trigger?: string | null;
  readonly impact?: string | null;
  readonly conclusion?: string | null;
  readonly decisionMode?: string | null;
  readonly approvalId?: string | null;
}

export interface DecisionClassVerdict {
  readonly decisionClass: DecisionClass;
  readonly ownerOnly: boolean;
  readonly requiresTwoStepArm: boolean;
  readonly reason: string;
}

export function isHardOwnerOnlyDecisionClass(value: string | undefined | null): value is HardOwnerOnlyDecisionClass {
  return typeof value === "string" && HARD_OWNER_SET.has(value.trim().toLowerCase());
}

export function requiresTwoStepArmForClass(value: string | undefined | null): boolean {
  return typeof value === "string" && TWO_STEP_ARM_SET.has(value.trim().toLowerCase());
}

/**
 * Classifies an action/effect/attention item into Overload's canonical DecisionClass.
 * Highest-risk hard classes win (`money` > `credentials` > `outward` > `irreversible` > `in_person` > `human_only`).
 */
export function classifyDecisionClass(input: DecisionClassInput): DecisionClassVerdict {
  const explicit = typeof input.explicit === "string" ? input.explicit.trim().toLowerCase() : "";
  if (isHardOwnerOnlyDecisionClass(explicit)) {
    return {
      decisionClass: explicit,
      ownerOnly: true,
      requiresTwoStepArm: TWO_STEP_ARM_SET.has(explicit),
      reason: `explicit_${explicit}`,
    };
  }

  const combined = [input.effect, input.trigger, input.impact, input.conclusion]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ");

  if (MONEY_RE.test(combined)) {
    return { decisionClass: "money", ownerOnly: true, requiresTwoStepArm: true, reason: "matched_money_effect" };
  }
  if (CREDENTIALS_RE.test(combined)) {
    return { decisionClass: "credentials", ownerOnly: true, requiresTwoStepArm: true, reason: "matched_credentials_effect" };
  }
  if (OUTWARD_RE.test(combined)) {
    return { decisionClass: "outward", ownerOnly: true, requiresTwoStepArm: true, reason: "matched_outward_effect" };
  }
  if (IRREVERSIBLE_RE.test(combined)) {
    return { decisionClass: "irreversible", ownerOnly: true, requiresTwoStepArm: true, reason: "matched_irreversible_effect" };
  }
  if (IN_PERSON_RE.test(combined)) {
    return { decisionClass: "in_person", ownerOnly: true, requiresTwoStepArm: false, reason: "matched_in_person_effect" };
  }

  if (input.decisionMode === "human_only" || (typeof input.approvalId === "string" && input.approvalId.trim().length > 0)) {
    return { decisionClass: "human_only", ownerOnly: true, requiresTwoStepArm: Boolean(input.approvalId), reason: "human_only_gate" };
  }
  if (explicit === "direction") {
    return { decisionClass: "direction", ownerOnly: false, requiresTwoStepArm: false, reason: "explicit_direction" };
  }
  return { decisionClass: "direction", ownerOnly: false, requiresTwoStepArm: false, reason: "default_direction" };
}

/**
 * Hard gate helper for decision-bot / mailbox auto-approval:
 * returns true when `effect` matches one of the high-risk owner-only classes
 * (`money`, `credentials`, `outward`, `irreversible`, `in_person`) so automated
 * policies or extensions can NEVER auto-allow it.
 */
export function isHardOwnerOnlyEffect(effect: string | undefined | null): boolean {
  if (typeof effect !== "string" || !effect.trim()) return false;
  const verdict = classifyDecisionClass({ effect });
  return verdict.decisionClass !== "direction" && verdict.decisionClass !== "scoped_auto" && verdict.decisionClass !== "human_only";
}

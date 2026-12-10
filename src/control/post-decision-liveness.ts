/**
 * Post-decision live session verification (Allow-Watch 1.5s pattern, P3-1).
 *
 * Mirrors Persona's `node/allowwatch.go` invariant without screen-scraping:
 * after a decision is injected into a live blocked session/approval gate,
 * verifies after a short delay (default 1.5s) whether the target actually
 * progressed. If it is STILL blocked, immediately reopens the AttentionItem in
 * `Now` with `recommended_action = "jump_terminal"` so the operator jumps straight
 * to the live terminal instead of assuming recovery succeeded (AGENTS.md Principle 6).
 */

import type { Database } from "bun:sqlite";
import { tableExists } from "../shared/sqlite-helpers";
import { getAttention } from "./store";

export const DEFAULT_POST_DECISION_DELAY_MS = 1_500;

export type PostDecisionLivenessStatus = "progressed" | "still_blocked" | "exited" | "unavailable";

export interface PostDecisionProbeInput {
  readonly attentionItemId: string;
  readonly approvalId?: string | null;
  readonly consumerOwner?: string | null;
  readonly sessionId?: string | null;
}

export interface PostDecisionProbeResult {
  readonly status: PostDecisionLivenessStatus;
  readonly detail?: string;
}

export interface VerifyPostDecisionLivenessInput extends PostDecisionProbeInput {
  readonly delayMs?: number;
  readonly nowMs?: () => number;
  readonly probe?: (input: PostDecisionProbeInput) => PostDecisionProbeResult | Promise<PostDecisionProbeResult>;
}

export interface VerifyPostDecisionLivenessOutcome {
  readonly attentionItemId: string;
  readonly status: PostDecisionLivenessStatus;
  readonly checkedAt: number;
  readonly reopenedForJump: boolean;
  readonly detail?: string;
}

function defaultProbeFromDb(db: Database, input: PostDecisionProbeInput): PostDecisionProbeResult {
  if (input.approvalId && tableExists(db, "approval_targets")) {
    const row = input.consumerOwner
      ? (db
          .query(
            "SELECT state, outcome FROM approval_targets WHERE consumer_owner=? AND approval_id=? ORDER BY rowid DESC LIMIT 1",
          )
          .get(input.consumerOwner, input.approvalId) as { state: string; outcome: string | null } | null)
      : (db
          .query("SELECT state, outcome FROM approval_targets WHERE approval_id=? ORDER BY rowid DESC LIMIT 1")
          .get(input.approvalId) as { state: string; outcome: string | null } | null);
    if (row) {
      if (row.state === "active") {
        return { status: "still_blocked", detail: "approval_target_still_active" };
      }
      if (row.state === "closed") {
        return { status: "progressed", detail: `approval_target_closed:${row.outcome ?? "consumed"}` };
      }
    }
  }

  if (input.sessionId && tableExists(db, "sessions")) {
    try {
      const sess = db
        .query("SELECT status FROM sessions WHERE stable_id=? OR session_id=? LIMIT 1")
        .get(input.sessionId, input.sessionId) as { status?: string } | null;
      if (sess?.status) {
        const s = sess.status.toLowerCase();
        if (s === "blocked" || s === "waiting" || s === "waiting_human" || s === "waiting_approval") {
          return { status: "still_blocked", detail: `session_status:${s}` };
        }
        if (s === "exited" || s === "closed" || s === "dead") {
          return { status: "exited", detail: `session_status:${s}` };
        }
        return { status: "progressed", detail: `session_status:${s}` };
      }
    } catch {}
  }

  return { status: "unavailable", detail: "no_live_probe_target" };
}

/**
 * Verifies post-decision live progress after a bounded delay and records
 * `evidence.liveness_checked_at` + `evidence.post_decision_liveness` on the AttentionItem.
 * When `still_blocked`, reopens the card into `Now` with `recommended_action = "jump_terminal"`.
 */
export async function verifyPostDecisionLiveness(
  db: Database,
  input: VerifyPostDecisionLivenessInput,
): Promise<VerifyPostDecisionLivenessOutcome> {
  const delayMs = Math.max(0, input.delayMs ?? DEFAULT_POST_DECISION_DELAY_MS);
  if (delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  const now = input.nowMs ? input.nowMs() : Date.now();
  const probeRes = input.probe
    ? await input.probe({
        attentionItemId: input.attentionItemId,
        approvalId: input.approvalId,
        consumerOwner: input.consumerOwner,
        sessionId: input.sessionId,
      })
    : defaultProbeFromDb(db, input);

  if (!tableExists(db, "control_attention")) {
    return {
      attentionItemId: input.attentionItemId,
      status: probeRes.status,
      checkedAt: now,
      reopenedForJump: false,
      detail: probeRes.detail,
    };
  }

  let reopenedForJump = false;
  const tx = db.transaction(() => {
    const item = getAttention(db, input.attentionItemId);
    if (!item) return;

    const nextEvidence: Record<string, unknown> = {
      ...(item.evidence ?? {}),
      liveness_checked_at: now,
      post_decision_liveness: probeRes.status,
      ...(probeRes.detail ? { post_decision_liveness_detail: probeRes.detail } : {}),
    };

    if (probeRes.status === "still_blocked") {
      nextEvidence.recommended_action = "jump_terminal";
      nextEvidence.still_blocked_after_decision = true;
      reopenedForJump = true;
      const nextRev = item.revision + 1;
      db.query(
        `UPDATE control_attention
         SET state = 'open',
             urgency = 'now',
             effect_state = 'not_started',
             effect_detail = 'still_blocked_after_decision',
             revision = ?,
             evidence = ?,
             updated_at = ?
         WHERE item_id = ?`,
      ).run(nextRev, JSON.stringify(nextEvidence), now, input.attentionItemId);

      if (tableExists(db, "control_attention_events")) {
        try {
          db.query(
            "INSERT INTO control_attention_events(item_id, revision, kind, detail, created_at) VALUES (?, ?, 'liveness_still_blocked', ?, ?)",
          ).run(
            input.attentionItemId,
            nextRev,
            JSON.stringify({ detail: probeRes.detail ?? "still_blocked", recommended_action: "jump_terminal" }),
            now,
          );
        } catch {}
      }
      return;
    }

    db.query("UPDATE control_attention SET evidence = ?, updated_at = ? WHERE item_id = ?").run(
      JSON.stringify(nextEvidence),
      now,
      input.attentionItemId,
    );
  });
  tx.immediate();

  return {
    attentionItemId: input.attentionItemId,
    status: probeRes.status,
    checkedAt: now,
    reopenedForJump,
    detail: probeRes.detail,
  };
}

/**
 * Schedules a non-blocking, unref'd post-decision liveness verification check
 * so interactive HTTP/Feishu handlers return immediately (<100ms) while still
 * catching stuck approval hooks ~1.5s later.
 */
export function schedulePostDecisionLivenessCheck(
  db: Database,
  input: VerifyPostDecisionLivenessInput,
  onOutcome?: (outcome: VerifyPostDecisionLivenessOutcome) => void,
): ReturnType<typeof setTimeout> {
  const delayMs = Math.max(0, input.delayMs ?? DEFAULT_POST_DECISION_DELAY_MS);
  const timer = setTimeout(() => {
    void verifyPostDecisionLiveness(db, { ...input, delayMs: 0 })
      .then((outcome) => onOutcome?.(outcome))
      .catch(() => {});
  }, delayMs);
  timer.unref?.();
  return timer;
}

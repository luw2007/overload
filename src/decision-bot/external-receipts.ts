import type { Database } from "bun:sqlite";
import { runImmediate, tableExists } from "../shared/sqlite-helpers";
import {
  ensureDecisionBotSchema,
  type ConsumerOwner,
  type ExternalMessageReceipt,
  type MarkExternalMessageRecalledInput,
  type MarkExternalMessageRecalledResult,
  type RecordExternalMessageReceiptInput,
} from "./schema";

interface ReceiptLookupQuery {
  receiptId?: string;
  externalMessageId?: string;
  consumerOwner?: ConsumerOwner;
  approvalId?: string;
}

function findDecisionReceiptRow(
  db: Database,
  query: ReceiptLookupQuery,
): Record<string, any> | null {
  if (query.receiptId) {
    return db
      .query("SELECT * FROM decision_receipts WHERE receipt_id=?")
      .get(query.receiptId) as Record<string, any> | null;
  }
  if (query.externalMessageId) {
    return db
      .query("SELECT * FROM decision_receipts WHERE external_message_id=? ORDER BY consumed_at DESC LIMIT 1")
      .get(query.externalMessageId) as Record<string, any> | null;
  }
  if (query.approvalId && query.consumerOwner) {
    return db
      .query(
        "SELECT * FROM decision_receipts WHERE consumer_owner=? AND approval_id=? ORDER BY consumed_at DESC LIMIT 1",
      )
      .get(query.consumerOwner, query.approvalId) as Record<string, any> | null;
  }
  if (query.approvalId) {
    return db
      .query("SELECT * FROM decision_receipts WHERE approval_id=? ORDER BY consumed_at DESC LIMIT 1")
      .get(query.approvalId) as Record<string, any> | null;
  }
  return null;
}

function findProactiveApprovalRow(
  db: Database,
  approvalId?: string,
  externalMessageId?: string,
): Record<string, any> | null {
  if (!tableExists(db, "proactive_approvals")) return null;
  if (approvalId) {
    return db
      .query("SELECT id,external_message_id,recalled_at,recall_actor FROM proactive_approvals WHERE id=?")
      .get(approvalId) as Record<string, any> | null;
  }
  if (externalMessageId) {
    return db
      .query(
        "SELECT id,external_message_id,recalled_at,recall_actor FROM proactive_approvals WHERE external_message_id=? ORDER BY created_at DESC LIMIT 1",
      )
      .get(externalMessageId) as Record<string, any> | null;
  }
  return null;
}

function buildExternalMessageReceipt(params: {
  matchedReceipt: Record<string, any> | null;
  matchedProactive: Record<string, any> | null;
  approvalId: string | null;
  externalMessageId: string;
  recalledAt: string | null;
  recallActor: string | null;
}): ExternalMessageReceipt {
  return {
    receiptId: params.matchedReceipt ? String(params.matchedReceipt.receipt_id) : null,
    consumerOwner: params.matchedReceipt
      ? (params.matchedReceipt.consumer_owner as ConsumerOwner)
      : params.matchedProactive
        ? "proactive"
        : null,
    approvalId: params.approvalId,
    externalMessageId: params.externalMessageId,
    recalledAt: params.recalledAt,
    recallActor: params.recallActor,
  };
}

/**
 * Records an outbound external message identifier (e.g., Feishu `om_*`) onto `decision_receipts`
 * (and `proactive_approvals` if co-located) inside an atomic IMMEDIATE transaction.
 */
export function recordExternalMessageReceipt(
  db: Database,
  input: RecordExternalMessageReceiptInput,
): ExternalMessageReceipt | null {
  ensureDecisionBotSchema(db);
  const extMsgId = input.externalMessageId?.trim();
  if (!extMsgId) {
    throw new Error("externalMessageId is required");
  }
  const nowIso = input.nowIso ?? new Date().toISOString();

  return runImmediate(db, () => {
    let matchedReceipt = findDecisionReceiptRow(db, {
      receiptId: input.receiptId?.trim() || undefined,
      consumerOwner: input.consumerOwner,
      approvalId: input.approvalId?.trim() || undefined,
    });

    if (matchedReceipt) {
      db.query("UPDATE decision_receipts SET external_message_id=? WHERE receipt_id=?").run(
        extMsgId,
        matchedReceipt.receipt_id,
      );
      matchedReceipt = db
        .query("SELECT * FROM decision_receipts WHERE receipt_id=?")
        .get(matchedReceipt.receipt_id) as Record<string, any>;
    }

    const approvalId =
      input.approvalId?.trim() || (matchedReceipt ? String(matchedReceipt.approval_id) : "");
    let matchedProactive = approvalId ? findProactiveApprovalRow(db, approvalId) : null;

    if (matchedProactive) {
      db.query("UPDATE proactive_approvals SET external_message_id=?,updated_at=? WHERE id=?").run(
        extMsgId,
        nowIso,
        approvalId,
      );
      matchedProactive = findProactiveApprovalRow(db, approvalId);
    }

    if (!matchedReceipt && !matchedProactive) {
      return null;
    }

    return buildExternalMessageReceipt({
      matchedReceipt,
      matchedProactive,
      approvalId: approvalId || null,
      externalMessageId: extMsgId,
      recalledAt: (matchedReceipt?.recalled_at ?? matchedProactive?.recalled_at ?? null) as string | null,
      recallActor: (matchedReceipt?.recall_actor ?? matchedProactive?.recall_actor ?? null) as string | null,
    });
  });
}

/**
 * Atomically marks a recorded outbound external message as recalled (`recalled_at`, `recall_actor`)
 * across `decision_receipts` and/or `proactive_approvals`, preventing duplicate recall mutations.
 */
export function markExternalMessageRecalled(
  db: Database,
  input: MarkExternalMessageRecalledInput,
): MarkExternalMessageRecalledResult {
  ensureDecisionBotSchema(db);
  const extMsgId = input.externalMessageId?.trim() || "";
  const receiptId = input.receiptId?.trim() || "";
  const approvalId = input.approvalId?.trim() || "";

  if (!extMsgId && !receiptId && !approvalId) {
    return { ok: false, reason: "invalid_input" };
  }

  const recalledAt = input.recalledAt ?? new Date().toISOString();
  const recallActor = (input.recallActor ?? input.actor ?? "owner").trim() || "owner";

  return runImmediate(db, (): MarkExternalMessageRecalledResult => {
    const matchedReceipt = findDecisionReceiptRow(db, {
      receiptId: receiptId || undefined,
      externalMessageId: extMsgId || undefined,
      consumerOwner: input.consumerOwner,
      approvalId: approvalId || undefined,
    });

    const resolvedApprovalId =
      approvalId || (matchedReceipt ? String(matchedReceipt.approval_id) : "");
    const matchedProactive = findProactiveApprovalRow(
      db,
      resolvedApprovalId || undefined,
      extMsgId || undefined,
    );

    if (!matchedReceipt && !matchedProactive) {
      return { ok: false, reason: "not_found" };
    }

    const storedExtMsgId =
      (matchedReceipt?.external_message_id as string | null)
      ?? (matchedProactive?.external_message_id as string | null)
      ?? null;
    if (!storedExtMsgId) {
      return { ok: false, reason: "missing_external_message_id" };
    }

    const existingRecalledAt =
      (matchedReceipt?.recalled_at as string | null)
      ?? (matchedProactive?.recalled_at as string | null)
      ?? null;
    const existingRecallActor =
      (matchedReceipt?.recall_actor as string | null)
      ?? (matchedProactive?.recall_actor as string | null)
      ?? null;
    const finalApprovalId = resolvedApprovalId || (matchedProactive ? String(matchedProactive.id) : null);

    if (existingRecalledAt) {
      return {
        ok: false,
        reason: "already_recalled",
        receipt: buildExternalMessageReceipt({
          matchedReceipt,
          matchedProactive,
          approvalId: finalApprovalId,
          externalMessageId: storedExtMsgId,
          recalledAt: existingRecalledAt,
          recallActor: existingRecallActor,
        }),
      };
    }

    if (matchedReceipt) {
      db.query(
        "UPDATE decision_receipts SET recalled_at=?,recall_actor=? WHERE receipt_id=? AND recalled_at IS NULL",
      ).run(recalledAt, recallActor, matchedReceipt.receipt_id);
    }

    if (matchedProactive) {
      db.query(
        "UPDATE proactive_approvals SET recalled_at=?,recall_actor=?,updated_at=? WHERE id=? AND recalled_at IS NULL",
      ).run(recalledAt, recallActor, recalledAt, matchedProactive.id);
    }

    return {
      ok: true,
      receipt: buildExternalMessageReceipt({
        matchedReceipt,
        matchedProactive,
        approvalId: finalApprovalId,
        externalMessageId: storedExtMsgId,
        recalledAt,
        recallActor,
      }),
    };
  });
}

export function getExternalMessageReceipt(
  db: Database,
  query: ReceiptLookupQuery,
): ExternalMessageReceipt | null {
  ensureDecisionBotSchema(db);
  const matchedReceipt = findDecisionReceiptRow(db, query);
  const appId = query.approvalId ?? (matchedReceipt ? String(matchedReceipt.approval_id) : undefined);
  const matchedProactive = findProactiveApprovalRow(db, appId, query.externalMessageId);

  const extMsgId =
    (matchedReceipt?.external_message_id as string | null)
    ?? (matchedProactive?.external_message_id as string | null)
    ?? null;
  if (!extMsgId) return null;

  return buildExternalMessageReceipt({
    matchedReceipt,
    matchedProactive,
    approvalId:
      (matchedReceipt ? String(matchedReceipt.approval_id) : null)
      ?? (matchedProactive ? String(matchedProactive.id) : null),
    externalMessageId: extMsgId,
    recalledAt: (matchedReceipt?.recalled_at ?? matchedProactive?.recalled_at ?? null) as string | null,
    recallActor: (matchedReceipt?.recall_actor ?? matchedProactive?.recall_actor ?? null) as string | null,
  });
}

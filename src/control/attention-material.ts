import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { canonicalJson, controlPayloadHash, enqueueControlEvent } from "./outbox";
import { ControlError, ensureControlSchema } from "./schema";
import {
  attentionFrom,
  emitAttention,
  parseObject,
  persistAttention,
  staleAttentionError,
  tableExists,
} from "./store-helpers";
import { getWork } from "./work-store";
import { explicitRemainingResponsibility } from "./attention-effects";
import type {
  AttentionFollowUp,
  AttentionItem,
  AttentionMaterialProjection,
  AttentionPage,
  AttentionPageOptions,
  AttentionZone,
  DecisionOption,
  MaterialFingerprintInputs,
} from "./types";

export function upsertAttention(db:Database,input:Omit<AttentionItem,"revision"|"created_at"|"updated_at"|"defer_until"|"acknowledged_at"|"effect_detail">&{effect_detail?:string|null;expected_revision?:number},now=Date.now()):AttentionItem {
  ensureControlSchema(db); const {expected_revision,...rest}=input;const values={...rest,effect_detail:rest.effect_detail??null};
  if(typeof values.item_id!=="string"||!values.item_id.trim()||typeof values.conclusion!=="string"||!values.conclusion.trim()||typeof values.trigger!=="string"||!values.trigger.trim()||typeof values.impact!=="string"||!values.impact.trim()||typeof values.owner!=="string"||!values.owner.trim()||!["open","applying","resolved","superseded"].includes(values.state)||!["not_started","applying","succeeded","failed","unknown"].includes(values.effect_state)||(values.effect_detail!==null&&(typeof values.effect_detail!=="string"||!values.effect_detail.trim()))||!["now","inbox"].includes(values.urgency)||!["human_only","scoped_auto"].includes(values.decision_mode)||!Array.isArray(values.options)||values.options.some(option=>typeof option!=="string"||!option.trim())||!values.evidence||typeof values.evidence!=="object"||Array.isArray(values.evidence)||values.recommendation!==null&&typeof values.recommendation!=="string"||values.expires_at!==null&&!Number.isSafeInteger(values.expires_at)||values.source_link!==null&&typeof values.source_link!=="string"||values.approval_id!==null&&typeof values.approval_id!=="string"||values.consumer_owner!==null&&!['extension','orchestrator','proactive'].includes(values.consumer_owner)||!Number.isSafeInteger(values.contract_revision)||values.contract_revision<1)throw new ControlError("invalid","invalid attention item");
  const tx=db.transaction(()=>{const work=getWork(db,values.work_id);if(!work)throw new ControlError("not_found","work not found");if(values.contract_revision!==work.revision)throw new ControlError("conflict","stale contract revision");const row=db.query("SELECT * FROM control_attention WHERE item_id=?").get(values.item_id) as Record<string,unknown>|null;let item:AttentionItem;
    if(row){const old=attentionFrom(row);if(expected_revision===undefined||old.revision!==expected_revision)throw new ControlError("conflict","stale attention revision");item={...values,revision:old.revision+1,defer_until:old.defer_until,acknowledged_at:old.acknowledged_at,created_at:old.created_at,updated_at:now};
      const previousFingerprint=getAttentionMaterial(db,old.item_id)?.fingerprint??computeMaterialFingerprint(deriveAttentionMaterialInputs(db,old,now)).fingerprint;
      const materialChanged=previousFingerprint!==computeMaterialFingerprint(deriveAttentionMaterialInputs(db,item,now)).fingerprint;
      // A deferral applies to the decision the owner saw, not a new risk or a newly urgent responsibility.
      if(item.state==="open"&&(old.state!=="open"||old.owner!==item.owner||(old.urgency!=="now"&&item.urgency==="now")||materialChanged)){
        item.defer_until=null;item.acknowledged_at=null;
      }
      const changed=db.query(`UPDATE control_attention SET work_id=?,revision=?,state=?,effect_state=?,effect_detail=?,urgency=?,conclusion=?,trigger=?,impact=?,recommendation=?,options=?,owner=?,expires_at=?,source_link=?,approval_id=?,consumer_owner=?,contract_revision=?,decision_mode=?,evidence=?,defer_until=?,acknowledged_at=?,updated_at=? WHERE item_id=? AND revision=?`).run(item.work_id,item.revision,item.state,item.effect_state,item.effect_detail,item.urgency,item.conclusion,item.trigger,item.impact,item.recommendation,JSON.stringify(item.options),item.owner,item.expires_at,item.source_link,item.approval_id,item.consumer_owner,item.contract_revision,item.decision_mode,JSON.stringify(item.evidence),item.defer_until,item.acknowledged_at,now,item.item_id,old.revision);if(!changed.changes)throw new ControlError("conflict","stale attention revision");
    }else{if(expected_revision!==undefined)throw new ControlError("conflict","attention item does not exist");item={...values,revision:1,defer_until:null,acknowledged_at:null,created_at:now,updated_at:now};db.query(`INSERT INTO control_attention(item_id,work_id,revision,state,effect_state,effect_detail,urgency,conclusion,trigger,impact,recommendation,options,owner,expires_at,defer_until,acknowledged_at,source_link,approval_id,consumer_owner,contract_revision,decision_mode,evidence,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(item.item_id,item.work_id,item.revision,item.state,item.effect_state,item.effect_detail,item.urgency,item.conclusion,item.trigger,item.impact,item.recommendation,JSON.stringify(item.options),item.owner,item.expires_at,item.defer_until,item.acknowledged_at,item.source_link,item.approval_id,item.consumer_owner,item.contract_revision,item.decision_mode,JSON.stringify(item.evidence),now,now);}
    db.query("INSERT INTO control_attention_events(item_id,revision,kind,detail,created_at) VALUES (?,?,?,?,?)").run(item.item_id,item.revision,"upsert",JSON.stringify(item.evidence),now);
    projectAttentionMaterialLocked(db,item,deriveAttentionMaterialInputs(db,item,now),now);
    emitAttention(db,item,row?"attention.updated":"attention.created");return item;});return tx.immediate() as AttentionItem;
}
export function getAttention(db:Database,itemId:string):AttentionItem|null {ensureControlSchema(db);const row=db.query("SELECT * FROM control_attention WHERE item_id=?").get(itemId) as Record<string,unknown>|null;return row?attentionFrom(row):null;}
export const DEFAULT_EXPIRED_CARD_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Auto-transitions open, no-side-effect attention cards whose `expires_at` has elapsed
 * past `graceMs` from `open` (Now) to `superseded` (Done), preventing stale cards from
 * cluttering Now while never silently retiring cards with in-flight/unverified side effects.
 */
export function retireExpiredNoSideEffectCards(
  db: Database,
  now = Date.now(),
  graceMs = DEFAULT_EXPIRED_CARD_GRACE_MS,
): number {
  ensureControlSchema(db);
  const cutoff = now - Math.max(0, graceMs);
  const hasCandidate = db
    .query(
      "SELECT 1 FROM control_attention WHERE state='open' AND effect_state='not_started' AND expires_at IS NOT NULL AND expires_at<=? LIMIT 1",
    )
    .get(cutoff);
  if (!hasCandidate) return 0;

  const hasReceipts = tableExists(db, "decision_receipts");
  const unappliedReceiptStmt = hasReceipts
    ? db.query(
        "SELECT 1 FROM decision_receipts WHERE consumer_owner=? AND approval_id=? AND applied_at IS NULL LIMIT 1",
      )
    : null;

  const runRetirement = (): number => {
    const rows = db
      .query(
        "SELECT * FROM control_attention WHERE state='open' AND effect_state='not_started' AND expires_at IS NOT NULL AND expires_at<=? ORDER BY expires_at ASC, item_id ASC",
      )
      .all(cutoff) as Record<string, unknown>[];
    let retired = 0;
    for (const row of rows) {
      const prior = attentionFrom(row);
      if (unappliedReceiptStmt && prior.consumer_owner && prior.approval_id) {
        if (unappliedReceiptStmt.get(prior.consumer_owner, prior.approval_id)) continue;
      }
      const detail = {
        reason: "expired_grace_elapsed",
        expired_at: prior.expires_at,
        grace_ms: Math.max(0, graceMs),
      };
      const superseded: AttentionItem = {
        ...prior,
        revision: prior.revision + 1,
        state: "superseded",
        updated_at: now,
        evidence: {
          ...prior.evidence,
          auto_superseded_reason: "expired_grace_elapsed",
          auto_superseded_at: now,
        },
      };
      persistAttention(db, prior, superseded, "superseded", detail, now);
      retired += 1;
    }
    return retired;
  };

  if (db.inTransaction) return runRetirement();
  return db.transaction(runRetirement).immediate() as number;
}

function resolveExpiredCardGraceMs(db: Database, explicitGraceMs?: number): number {
  if (explicitGraceMs !== undefined) return explicitGraceMs;
  if (!tableExists(db, "proactive_settings")) return DEFAULT_EXPIRED_CARD_GRACE_MS;
  const row = db
    .query("SELECT value FROM proactive_settings WHERE key='proactive:policy'")
    .get() as { value: unknown } | null;
  if (!row || typeof row.value !== "string") return DEFAULT_EXPIRED_CARD_GRACE_MS;
  try {
    const parsed = JSON.parse(row.value) as Record<string, unknown> | null;
    const nested =
      parsed && typeof parsed.proactive === "object" && parsed.proactive !== null
        ? (parsed.proactive as Record<string, unknown>)
        : null;
    const raw =
      nested && "expiredCardGraceHours" in nested
        ? nested.expiredCardGraceHours
        : parsed?.expiredCardGraceHours;
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
      return Math.min(168, raw) * 3600_000;
    }
  } catch {
    // Ignore malformed policy setting
  }
  return DEFAULT_EXPIRED_CARD_GRACE_MS;
}

export function listAttention(db: Database, zone?: AttentionZone, now = Date.now(), options: { updated_since?: number; limit?: number; expired_grace_ms?: number } = {}): AttentionItem[] {
  ensureControlSchema(db);
  if (options.updated_since !== undefined && (!Number.isSafeInteger(options.updated_since) || options.updated_since < 0)) {
    throw new ControlError("invalid", "updated_since must be a nonnegative integer");
  }
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) {
    throw new ControlError("invalid", "limit must be a positive integer");
  }
  if (zone === "now" || zone === "done" || zone === undefined) {
    retireExpiredNoSideEffectCards(db, now, resolveExpiredCardGraceMs(db, options.expired_grace_ms));
  }
  let sql = zone === "done" ? "SELECT * FROM control_attention INDEXED BY control_attention_done_updated WHERE state IN ('resolved','superseded')" : "SELECT * FROM control_attention WHERE 1=1";
  const params: unknown[] = [];
  if (zone === "now") {
    sql += " AND state='open' AND ((expires_at IS NOT NULL AND expires_at<=?) OR (urgency='now' AND (defer_until IS NULL OR defer_until<=?)))";
    params.push(now, now);
  } else if (zone === "inbox") {
    sql += " AND state='open' AND (defer_until IS NULL OR defer_until<=?) AND urgency='inbox' AND (expires_at IS NULL OR expires_at>?)";
    params.push(now, now);
  } else if (zone !== undefined && zone !== "done") return [];
  if (options.updated_since !== undefined) { sql += " AND updated_at>=?"; params.push(options.updated_since); }
  sql += " ORDER BY updated_at DESC,item_id ASC";
  if (options.limit !== undefined) { sql += " LIMIT ?"; params.push(options.limit); }
  return (db.query(sql).all(...params) as Record<string, unknown>[]).map(attentionFrom);
}
export function listAttentionPage(
  db: Database,
  zone: AttentionZone,
  options: AttentionPageOptions & { expired_grace_ms?: number } = {},
  now = Date.now()
): AttentionPage {
  ensureControlSchema(db);
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new ControlError("invalid", "limit must be an integer between 1 and 100");
  }
  if (options.updated_since !== undefined && (!Number.isSafeInteger(options.updated_since) || options.updated_since < 0)) {
    throw new ControlError("invalid", "updated_since must be a nonnegative integer");
  }
  if (zone === "now" || zone === "done") {
    retireExpiredNoSideEffectCards(db, now, resolveExpiredCardGraceMs(db, options.expired_grace_ms));
  }
  let cursorTuple: { u: number; i: string } | null = null;
  if (options.cursor !== undefined) {
    try {
      if (typeof options.cursor !== "string" || !/^[A-Za-z0-9_-]{1,4096}$/.test(options.cursor)) throw new Error("invalid cursor encoding");
      const raw = Buffer.from(options.cursor, "base64url").toString("utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        !("u" in parsed) || typeof parsed.u !== "number" || !Number.isSafeInteger(parsed.u) || parsed.u < 0 ||
        !("i" in parsed) || typeof parsed.i !== "string" || !parsed.i.trim()
      ) {
        throw new Error();
      }
      cursorTuple = { u: parsed.u, i: parsed.i };
    } catch {
      throw new ControlError("invalid", "invalid cursor");
    }
  }
  let totalSql: string;
  let totalParams: unknown[];
  let queryBaseSql: string;
  let baseParams: unknown[];
  if (zone === "done") {
    totalSql = "SELECT COUNT(*) AS total FROM control_attention INDEXED BY control_attention_done_updated WHERE state IN ('resolved','superseded')";
    totalParams = [];
    queryBaseSql = "SELECT * FROM control_attention INDEXED BY control_attention_done_updated WHERE state IN ('resolved','superseded')";
    baseParams = [];
  } else if (zone === "now") {
    totalSql = "SELECT COUNT(*) AS total FROM control_attention WHERE state='open' AND ((expires_at IS NOT NULL AND expires_at<=?) OR (urgency='now' AND (defer_until IS NULL OR defer_until<=?)))";
    totalParams = [now, now];
    queryBaseSql = "SELECT * FROM control_attention WHERE state='open' AND ((expires_at IS NOT NULL AND expires_at<=?) OR (urgency='now' AND (defer_until IS NULL OR defer_until<=?)))";
    baseParams = [now, now];
  } else if (zone === "inbox") {
    totalSql = "SELECT COUNT(*) AS total FROM control_attention WHERE state='open' AND (defer_until IS NULL OR defer_until<=?) AND urgency='inbox' AND (expires_at IS NULL OR expires_at>?)";
    totalParams = [now, now];
    queryBaseSql = "SELECT * FROM control_attention WHERE state='open' AND (defer_until IS NULL OR defer_until<=?) AND urgency='inbox' AND (expires_at IS NULL OR expires_at>?)";
    baseParams = [now, now];
  } else {
    throw new ControlError("invalid", `unknown attention zone: ${String(zone)}`);
  }
  if (options.updated_since !== undefined) {
    totalSql += " AND updated_at>=?"; totalParams.push(options.updated_since);
    queryBaseSql += " AND updated_at>=?"; baseParams.push(options.updated_since);
  }
  const totalRow = db.query(totalSql).get(...totalParams) as { total: number } | null;
  const total = Number(totalRow?.total ?? 0);
  let pagedSql: string;
  let pagedParams: unknown[];
  if (cursorTuple) {
    pagedSql = `${queryBaseSql} AND (updated_at<? OR (updated_at=? AND item_id>?)) ORDER BY updated_at DESC,item_id ASC LIMIT ?`;
    pagedParams = [...baseParams, cursorTuple.u, cursorTuple.u, cursorTuple.i, limit + 1];
  } else {
    pagedSql = `${queryBaseSql} ORDER BY updated_at DESC,item_id ASC LIMIT ?`;
    pagedParams = [...baseParams, limit + 1];
  }
  const rows = db.query(pagedSql).all(...pagedParams) as Record<string, unknown>[];
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = pageRows.map(attentionFrom);
  const next_cursor = hasMore && pageRows.length > 0
    ? Buffer.from(JSON.stringify({ u: pageRows[pageRows.length - 1].updated_at, i: pageRows[pageRows.length - 1].item_id })).toString("base64url")
    : null;
  return { items, next_cursor, total };
}

const GENERIC_DECISION_OPTIONS: Record<string, Omit<DecisionOption, "id">> = {
  stop: {
    label: "Stop work",
    effect: "stops the work and releases its controlled resources",
    consequence: "Work moves to stopped and its remaining scope is not executed.",
    requires_reason: false,
    requires_contract: false,
  },
  continue: {
    label: "Continue work",
    effect: "records acceptance of the remaining risk and continues the work",
    consequence: "Work continues under the current contract and budget.",
    requires_reason: false,
    requires_contract: false,
  },
  narrow: {
    label: "Narrow scope",
    effect: "replaces the work contract with a reviewed narrower contract",
    consequence: "Other open cards for the previous contract are superseded.",
    requires_reason: true,
    requires_contract: true,
  },
};

export function attentionTargetEffect(db: Database, item: AttentionItem): string | null {
  if (!item.approval_id || !item.consumer_owner || !tableExists(db, "approval_targets")) return null;
  const columns = db.query("PRAGMA table_info(approval_targets)").all() as Array<{ name: string }>;
  if (!columns.some(({ name }) => name === "effect") || !columns.some(({ name }) => name === "state")) return null;
  const row = db.query("SELECT effect FROM approval_targets WHERE consumer_owner=? AND approval_id=? AND state='active'")
    .get(item.consumer_owner, item.approval_id) as { effect: string } | null;
  return row?.effect ?? null;
}

export function deriveAttentionDecisionOptions(db: Database, item: AttentionItem): DecisionOption[] | null {
  const targetEffect = attentionTargetEffect(db, item);
  const approvalLinked = !!item.approval_id?.trim();
  if (approvalLinked && !targetEffect) return null;
  const options: DecisionOption[] = [];
  for (const id of item.options) {
    const generic = GENERIC_DECISION_OPTIONS[id];
    if (!approvalLinked && generic) {
      options.push({ id, ...generic });
      continue;
    }
    if (!targetEffect) return null;
    options.push({
      id,
      label: id,
      effect: `records answer; execution pending: ${targetEffect}`,
      consequence: `Records “${id}” for the registered ${targetEffect} target; success is not yet verified.`,
      requires_reason: false,
      requires_contract: false,
    });
  }
  return options;
}

export function decisiveEvidenceFromItem(db: Database, item: AttentionItem): MaterialFingerprintInputs["decisive_evidence"] {
  const objectId = typeof item.evidence.object_id === "string" ? item.evidence.object_id : null;
  const revision = typeof item.evidence.revision === "number" && Number.isSafeInteger(item.evidence.revision) && item.evidence.revision >= 1
    ? item.evidence.revision
    : null;
  if (!objectId || revision === null || !tableExists(db, "control_context_object_versions")) return [];
  const row = db.query("SELECT summary_short FROM control_context_object_versions WHERE object_id=? AND revision=?")
    .get(objectId, revision) as { summary_short: string | null } | null;
  return row?.summary_short ? [{ object_id: objectId, revision, conclusion: row.summary_short }] : [];
}

export function deriveAttentionMaterialInputs(db: Database, item: AttentionItem, now = Date.now()): MaterialFingerprintInputs {
  const displayOptions = deriveAttentionDecisionOptions(db, item);
  const optionEffects = displayOptions
    ? displayOptions.map(({ id, effect }) => ({ option: id, effect }))
    : item.options.map((option) => ({ option, effect: "records answer; execution semantics unavailable" }));
  return {
    risk: item.impact,
    decision: item.conclusion,
    option_effects: optionEffects,
    decisive_evidence: decisiveEvidenceFromItem(db, item),
    validity: { expires_at: item.expires_at, expired: item.expires_at !== null && item.expires_at <= now },
    consequence: item.impact,
  };
}

export function normalizeMaterialString(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim().replace(/\s+/gu, " ").normalize("NFC");
}

export function canonicalizeMaterialFingerprintInputs(input: MaterialFingerprintInputs): MaterialFingerprintInputs {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || typeof input.risk !== "string" || typeof input.decision !== "string"
    || typeof input.consequence !== "string" || !Array.isArray(input.option_effects)
    || !Array.isArray(input.decisive_evidence) || !input.validity || typeof input.validity !== "object"
    || (input.validity.expires_at !== null && (!Number.isSafeInteger(input.validity.expires_at) || input.validity.expires_at < 0))
    || typeof input.validity.expired !== "boolean") throw new ControlError("invalid", "invalid material fingerprint inputs");
  const optionEffects = input.option_effects.map((entry) => {
    if (!entry || typeof entry.option !== "string" || typeof entry.effect !== "string") throw new ControlError("invalid", "invalid material option effect");
    return { option: normalizeMaterialString(entry.option), effect: normalizeMaterialString(entry.effect) };
  });
  const decisiveEvidence = input.decisive_evidence.map((entry) => {
    if (!entry || typeof entry.object_id !== "string" || !Number.isSafeInteger(entry.revision) || entry.revision < 1 || typeof entry.conclusion !== "string") {
      throw new ControlError("invalid", "invalid decisive material evidence");
    }
    return { object_id: normalizeMaterialString(entry.object_id), revision: entry.revision, conclusion: normalizeMaterialString(entry.conclusion) };
  }).sort((a, b) => a.object_id.localeCompare(b.object_id) || a.revision - b.revision || a.conclusion.localeCompare(b.conclusion));
  return {
    risk: normalizeMaterialString(input.risk),
    decision: normalizeMaterialString(input.decision),
    option_effects: optionEffects,
    decisive_evidence: decisiveEvidence,
    validity: { expires_at: input.validity.expires_at, expired: input.validity.expired },
    consequence: normalizeMaterialString(input.consequence),
  };
}

export function computeMaterialFingerprint(input: MaterialFingerprintInputs): { inputs: MaterialFingerprintInputs; fingerprint: string } {
  const inputs = canonicalizeMaterialFingerprintInputs(input);
  return { inputs, fingerprint: createHash("sha256").update(canonicalJson(inputs)).digest("hex") };
}

export function materialFrom(row: Record<string, unknown>): AttentionMaterialProjection {
  const itemId = row.item_id as string;
  return {
    item_id: itemId,
    subject: `attention:${itemId}`,
    material_key: row.material_key as string,
    fingerprint: row.fingerprint as string,
    generation: row.generation as number,
    inputs: parseObject<MaterialFingerprintInputs>(row.inputs as string),
    computed_at: row.computed_at as number,
  };
}

export function getAttentionMaterial(db: Database, itemId: string): AttentionMaterialProjection | null {
  ensureControlSchema(db);
  const row = db.query("SELECT * FROM control_attention_material WHERE item_id=?").get(itemId) as Record<string, unknown> | null;
  return row ? materialFrom(row) : null;
}

export function projectAttentionMaterialLocked(
  db: Database,
  item: AttentionItem,
  input: MaterialFingerprintInputs,
  now: number,
): AttentionMaterialProjection {
  const computed = computeMaterialFingerprint(input);
  const existingRow = db.query("SELECT * FROM control_attention_material WHERE item_id=?").get(item.item_id) as Record<string, unknown> | null;
  const existing = existingRow ? materialFrom(existingRow) : null;
  const subject = `attention:${item.item_id}`;
  const materialKey = `${subject}:${computed.fingerprint}`;
  let changed = false;
  if (!existing) {
    db.query("INSERT INTO control_attention_material(item_id,material_key,fingerprint,generation,inputs,computed_at) VALUES(?,?,?,?,?,?)")
      .run(item.item_id, materialKey, computed.fingerprint, 1, canonicalJson(computed.inputs), now);
    changed = true;
  } else if (existing.fingerprint === computed.fingerprint) {
    db.query("UPDATE control_attention_material SET computed_at=? WHERE item_id=?").run(now, item.item_id);
  } else {
    db.query("UPDATE control_attention_material SET material_key=?,fingerprint=?,generation=generation+1,inputs=?,computed_at=? WHERE item_id=?")
      .run(materialKey, computed.fingerprint, canonicalJson(computed.inputs), now, item.item_id);
    changed = true;
  }
  const projection = materialFrom(db.query("SELECT * FROM control_attention_material WHERE item_id=?").get(item.item_id) as Record<string, unknown>);
  if (changed) {
    enqueueControlEvent(db, {
      entity_id: projection.material_key,
      entity_version: projection.generation,
      kind: "attention.material_projected",
      work_id: item.work_id,
      item_id: item.item_id,
      payload: { attention: item, material: projection },
    }, now);
  }
  return projection;
}

export function projectAttentionMaterial(db: Database, itemId: string, input: MaterialFingerprintInputs, now = Date.now()): AttentionMaterialProjection {
  ensureControlSchema(db);
  const tx = db.transaction(() => {
    const row = db.query("SELECT * FROM control_attention WHERE item_id=?").get(itemId) as Record<string, unknown> | null;
    if (!row) throw new ControlError("not_found", "attention item not found");
    return projectAttentionMaterialLocked(db, attentionFrom(row), input, now);
  });
  return tx.immediate() as AttentionMaterialProjection;
}


export function listAttentionFollowUps(db: Database, _now = Date.now()): AttentionFollowUp[] {
  ensureControlSchema(db);
  const hasReceipts = tableExists(db, "decision_receipts") && tableExists(db, "approval_targets");
  const hasObservations = tableExists(db, "receipt_effect_observations");

  const candidates = `SELECT item_id FROM control_attention WHERE state='applying'
    UNION SELECT item_id FROM control_attention WHERE effect_state IN ('applying','failed','unknown')
    UNION SELECT item_id FROM control_attention INDEXED BY control_attention_unverified_effect WHERE effect_state='succeeded'
      AND (json_type(evidence,'$.effect_verified_at') IS NULL OR json_type(evidence,'$.effect_verified_at') NOT IN ('integer','real'))
    ${hasReceipts ? `UNION SELECT a.item_id FROM decision_receipts r CROSS JOIN control_attention a
      ON a.consumer_owner=r.consumer_owner AND a.approval_id=r.approval_id WHERE r.applied_at IS NULL` : ''}`;
  const candidateSql = `SELECT a.* FROM (${candidates}) c CROSS JOIN control_attention a ON a.item_id=c.item_id
    ORDER BY a.updated_at DESC,a.item_id ASC`;

  const candidateRows = db.query(candidateSql).all() as Record<string, unknown>[];

  const receiptStmt = hasReceipts
    ? db.query(`SELECT r.receipt_id,r.consumed_at,r.applied_at,r.outcome FROM decision_receipts r
        WHERE r.consumer_owner=? AND r.approval_id=? ORDER BY r.consumed_at DESC LIMIT 1`)
    : null;
  const obsStmt = hasObservations
    ? db.query("SELECT tool_call_id,state,evidence,observed_at FROM receipt_effect_observations WHERE receipt_id=? ORDER BY observed_at,tool_call_id")
    : null;

  const followUps: AttentionFollowUp[] = [];
  for (const row of candidateRows) {
    const item = attentionFrom(row);
    const receipt = receiptStmt && item.approval_id && item.consumer_owner
      ? (receiptStmt.get(item.consumer_owner, item.approval_id) as { receipt_id: string; consumed_at: number; applied_at: number | null; outcome: string | null } | null)
      : null;
    const observations = obsStmt && receipt
      ? (obsStmt.all(receipt.receipt_id) as Array<{ tool_call_id: string; state: string; evidence: string; observed_at: number }>)
      : [];
    const occurredEffects = observations.map((observation) => ({
      kind: observation.tool_call_id,
      evidence: { ...parseObject<Record<string, unknown>>(observation.evidence), state: observation.state, observed_at: observation.observed_at },
    }));
    if (!occurredEffects.length && Array.isArray(item.evidence.occurred_effects)) {
      for (const effect of item.evidence.occurred_effects as Array<Record<string, unknown>>) {
        if (typeof effect.kind === "string" && effect.evidence && typeof effect.evidence === "object" && !Array.isArray(effect.evidence)) {
          occurredEffects.push({ kind: effect.kind, evidence: effect.evidence as Record<string, unknown> });
        }
      }
    }
    const remaining = item.effect_state === "succeeded" && typeof item.evidence.effect_verified_at === "number"
      ? ""
      : explicitRemainingResponsibility(db, item, {});
    const recorded = !!receipt && receipt.applied_at === null;
    const visible = recorded || item.effect_state !== "succeeded" && item.state === "applying" || item.effect_state === "applying"
      || item.effect_state === "failed" || item.effect_state === "unknown"
      || (item.effect_state === "succeeded" && !!remaining);
    if (!visible) continue;
    const outcome = receipt?.outcome === "succeeded" || receipt?.outcome === "failed" || receipt?.outcome === "unknown"
      ? receipt.outcome : item.effect_state === "succeeded" || item.effect_state === "failed" || item.effect_state === "unknown" ? item.effect_state : null;
    const stage = recorded ? "answer_recorded"
      : item.effect_state === "failed" ? "failed"
      : item.effect_state === "unknown" ? "unknown"
      : item.effect_state === "succeeded" && remaining ? "verification_required"
      : "applying";
    followUps.push({
      item, stage, receipt_id: receipt?.receipt_id ?? null, consumed_at: receipt?.consumed_at ?? null,
      applied_at: receipt?.applied_at ?? null, outcome, occurred_effects: occurredEffects,
      remaining_responsibility: remaining || (stage === "failed" ? "Review failure and choose the next action." : stage === "unknown" ? "Confirm the result; do not replay blindly." : "Verify the recorded effect."),
      next_action: stage === "answer_recorded" ? "Wait for the registered consumer to apply the answer."
        : stage === "failed" ? "Review the failure without creating replacement Work."
        : stage === "unknown" ? "Confirm the result; do not replay blindly."
        : stage === "verification_required" ? "Complete the outstanding acceptance responsibility."
        : "Wait for effect verification.",
    });
  }
  return followUps;
}
 


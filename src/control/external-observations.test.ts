import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { createWork, ensureControlSchema, getAttention, getAttentionMaterial, listAttention, upsertAttention } from "./store";
import {
  getExternalObservation,
  ingestExternalObservation,
  listExternalObservations,
} from "./external-observations";
import type { Contract } from "./types";
import type { ExternalObservationInput } from "../shared/external-observation-contract";

function contract(): Contract {
  return {
    objective: "keep the attention loop accurate",
    acceptance: [{ id: "a", kind: "check", description: "tests", evidence: "test" }],
    non_goals: [], scope: { repo: "/repo" }, budget: {}, stop_conditions: [], decision_owner: "alice",
  };
}

function fixture(): { db: Database; workId: string } {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  ensureControlSchema(db);
  const work = createWork(db, { title: "w", source: "test", contract: contract() }, 1);
  return { db, workId: work.work_id };
}

function observation(overrides: Partial<ExternalObservationInput> = {}): ExternalObservationInput {
  const summary = overrides.summary ?? "observer found a material state change";
  return {
    source_id: "loopx-shadow",
    source_event_id: "run-1:event-1",
    observation_revision: 1,
    work_id: "WILL_BE_REPLACED",
    kind: "live",
    subject: "material state changed",
    summary,
    content_hash: createHash("sha256").update(summary).digest("hex"),
    observed_at: "2026-09-28T00:00:00.000Z",
    urgency: "inbox",
    deep_link: "overload://session/s-1",
    ...overrides,
  };
}

describe("external observations", () => {
  test("live matched observation becomes one evidence-backed existing Attention card", () => {
    const { db, workId } = fixture();
    const result = ingestExternalObservation(db, observation({ work_id: workId }), 10);
    expect(result.status).toBe("created");
    if (result.status !== "created") throw new Error("expected created");
    expect(result.observation.state).toBe("attention_open");
    const card = getAttention(db, result.observation.attention_item_id!);
    expect(card).toMatchObject({ work_id: workId, owner: "alice", state: "open", effect_state: "not_started" });
    expect(card!.evidence).toMatchObject({ external_observation_id: result.observation.observation_id, summary: "observer found a material state change" });
    const fact = db.query("SELECT summary_short,content_hash FROM control_context_object_versions WHERE reference=?")
      .get(`external-observation:${result.observation.observation_id}`) as { summary_short: string; content_hash: string } | null;
    expect(fact).toMatchObject({ summary_short: "observer found a material state change" });
    db.close();
  });

  test("historical observation remains durable evidence without a new interruption", () => {
    const { db, workId } = fixture();
    const result = ingestExternalObservation(db, observation({ work_id: workId, kind: "historical" }), 10);
    expect(result.status).toBe("created");
    if (result.status !== "created") throw new Error("expected created");
    expect(result.observation.state).toBe("historical");
    expect(result.observation.attention_item_id).toBeNull();
    expect(db.query("SELECT COUNT(*) n FROM control_attention").get()).toMatchObject({ n: 0 });
    db.close();
  });

  test("unmatched input is durable but has no inferred Work or human card", () => {
    const { db } = fixture();
    const result = ingestExternalObservation(db, observation({ work_id: null }), 10);
    expect(result.status).toBe("created");
    if (result.status !== "created") throw new Error("expected created");
    expect(result.observation.state).toBe("unmatched");
    expect(listExternalObservations(db, { state: "unmatched" })).toHaveLength(1);
    expect(db.query("SELECT COUNT(*) n FROM control_attention").get()).toMatchObject({ n: 0 });
    db.close();
  });

  test("exact replay is idempotent; identity collision is quarantined", () => {
    const { db, workId } = fixture();
    const input = observation({ work_id: workId });
    const first = ingestExternalObservation(db, input, 10);
    expect(first.status).toBe("created");
    const replay = ingestExternalObservation(db, input, 11);
    expect(replay.status).toBe("idempotent");
    const collision = observation({ work_id: workId, summary: "different content" });
    const quarantined = ingestExternalObservation(db, collision, 12);
    expect(quarantined).toMatchObject({ status: "quarantined" });
    expect(db.query("SELECT COUNT(*) n FROM control_external_observation_quarantine").get()).toMatchObject({ n: 1 });
    db.close();
  });

  test("revisions of one source event update one decision card and keep their evidence history", () => {
    const { db, workId } = fixture();
    const first = ingestExternalObservation(db, observation({ work_id: workId }), 10);
    if (first.status !== "created") throw new Error("expected created");
    const itemId = first.observation.attention_item_id!;
    const material = getAttentionMaterial(db, itemId)!;
    const second = ingestExternalObservation(db, observation({ work_id: workId, observation_revision: 2, summary: "runner exited; verify the resulting artifact", urgency: "now" }), 20);
    if (second.status !== "created") throw new Error("expected created");
    expect(second.observation.attention_item_id).toBe(itemId);
    expect(listExternalObservations(db, { work_id: workId })).toHaveLength(2);
    expect(listAttention(db, undefined, 21)).toHaveLength(1);
    const card = getAttention(db, itemId)!;
    expect(card).toMatchObject({ revision: 2, urgency: "now", state: "open" });
    expect(card.evidence).toMatchObject({ observation_revision: 2, external_observation_id: second.observation.observation_id });
    expect(getAttentionMaterial(db, itemId)!.generation).toBe(material.generation + 1);
    expect(getAttentionMaterial(db, itemId)!.inputs.decisive_evidence).toEqual([
      { object_id: card.evidence.object_id, revision: 1, conclusion: "runner exited; verify the resulting artifact" },
    ]);
    expect(getExternalObservation(db, first.observation.observation_id)?.summary).toBe("observer found a material state change");
    db.close();
  });

  test("a late older revision stays historical and cannot replace the current decision basis", () => {
    const { db, workId } = fixture();
    const current = ingestExternalObservation(db, observation({ work_id: workId, observation_revision: 2, summary: "current risk", urgency: "now" }), 10);
    if (current.status !== "created") throw new Error("expected created");
    const card = getAttention(db, current.observation.attention_item_id!)!;
    const older = ingestExternalObservation(db, observation({ work_id: workId, summary: "older warning" }), 20);
    expect(older).toMatchObject({ status: "created", observation: { state: "historical", attention_item_id: null } });
    expect(getAttention(db, card.item_id)).toEqual(card);
    expect(listAttention(db, undefined, 21)).toHaveLength(1);
    expect(listExternalObservations(db, { work_id: workId })).toHaveLength(2);
    db.close();
  });

  test("a higher historical revision also fences a delayed live observation", () => {
    const { db, workId } = fixture();
    ingestExternalObservation(db, observation({ work_id: workId, observation_revision: 3, kind: "historical", summary: "newer historical state" }), 10);
    const delayed = ingestExternalObservation(db, observation({ work_id: workId, observation_revision: 2, summary: "delayed live warning" }), 20);
    expect(delayed).toMatchObject({ status: "created", observation: { state: "historical", attention_item_id: null } });
    expect(listAttention(db, undefined, 21)).toHaveLength(0);
    expect(listExternalObservations(db, { work_id: workId })).toHaveLength(2);
    db.close();
  });

  test("a new revision retires legacy duplicate decisions while preserving unverified effects", () => {
    const { db, workId } = fixture();
    for (const revision of [1, 2, 3]) ingestExternalObservation(db, observation({ work_id: workId, observation_revision: revision, summary: `state ${revision}` }), revision);
    const prior = listAttention(db, undefined, 4)[0]!;
    // Before aggregation, each observation revision had its own Attention identity.
    for (const [revision, itemId, effectState] of [[1, "legacy-r1", "not_started"], [2, "legacy-r2", "unknown"]] as const) {
      upsertAttention(db, { ...prior, item_id: itemId, effect_state: effectState }, 4);
      db.query("UPDATE control_external_observations SET attention_item_id=? WHERE observation_revision=?").run(itemId, revision);
    }
    const newest = ingestExternalObservation(db, observation({ work_id: workId, observation_revision: 4, summary: "current state" }), 5);
    expect(newest).toMatchObject({ status: "created", observation: { attention_item_id: prior.item_id } });
    expect(getAttention(db, "legacy-r1")).toMatchObject({ state: "superseded", effect_state: "not_started" });
    expect(getAttention(db, "legacy-r1")!.evidence.replacement_item_id).toBe(prior.item_id);
    expect(getAttention(db, "legacy-r2")).toMatchObject({ state: "open", effect_state: "unknown" });
    expect(listExternalObservations(db, { work_id: workId })).toHaveLength(4);
    db.close();
  });

  test("recovery records provenance and opens the existing Attention path", () => {
    const { db, workId } = fixture();
    const original = observation({ work_id: workId });
    const first = ingestExternalObservation(db, original, 10);
    expect(first.status).toBe("created");
    const recovery = observation({
      work_id: workId, kind: "recovery", source_event_id: "run-1:recovered", summary: "observer recovered after source outage",
      recovery_of: { source_id: original.source_id, source_event_id: original.source_event_id, observation_revision: 1 },
    });
    const result = ingestExternalObservation(db, recovery, 20);
    expect(result.status).toBe("created");
    if (result.status !== "created" || first.status !== "created") throw new Error("expected created");
    expect(result.observation.recovered_by).toBe(first.observation.observation_id);
    expect(getExternalObservation(db, result.observation.observation_id)?.state).toBe("attention_open");
    db.close();
  });

  test("recovery without its original observation is rejected rather than opening an unproven card", () => {
    const { db, workId } = fixture();
    const recovery = observation({
      work_id: workId, kind: "recovery", source_event_id: "run-1:orphan-recovery", summary: "unproven recovery",
      recovery_of: { source_id: "loopx-shadow", source_event_id: "missing", observation_revision: 1 },
    });
    expect(() => ingestExternalObservation(db, recovery, 20)).toThrow("recovery observation source not found");
    expect(db.query("SELECT COUNT(*) n FROM control_external_observations").get()).toMatchObject({ n: 0 });
    expect(db.query("SELECT COUNT(*) n FROM control_attention").get()).toMatchObject({ n: 0 });
    db.close();
  });

  test("invalid source hash is rejected before any persistence", () => {
    const { db, workId } = fixture();
    expect(() => ingestExternalObservation(db, observation({ work_id: workId, content_hash: "a".repeat(64) }), 10)).toThrow("content_hash does not match summary");
    expect(db.query("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='control_external_observations'").get()).toMatchObject({ n: 1 });
    expect(db.query("SELECT COUNT(*) n FROM control_external_observations").get()).toMatchObject({ n: 0 });
    db.close();
  });
});

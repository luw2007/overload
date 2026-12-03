import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openControl, createWork, upsertAttention } from "../control/store";
import { createObject, getProblem, linkProblemObject, rootProblemId, updateObject } from "../control/context-pool";
import { ensureContextReducerSchema } from "../control/context-reducer";
import { assembleDecisionView } from "../control/context-assembler";
import { clearFetchCache, fetchOnDemand } from "../control/on-demand-fetcher";
import { renderDecisionCard } from "../cli/overload";
import type { Contract } from "../control/types";
import { createOverloadV2WebHandler } from "./server";
import { DEFAULT_WEB_PORT, staleAttentionBody } from "./http-helpers";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => clearFetchCache());

function sha256(s: string): string { return createHash("sha256").update(s).digest("hex"); }

interface Seeded {
  controlPath: string;
  workId: string;
  factObjectId: string;
  contractObjectId: string;
  secretObjectId: string;
  journalObjectId: string;
  unknownObjectId: string;
  contractJson: string;
}

function seedControl(root: string): Seeded {
  const controlPath = join(root, "control.db");
  const db = openControl(controlPath);
  ensureContextReducerSchema(db);
  const contract: Contract = {
    objective: "refactor parseConfig to a pure function",
    acceptance: [{ id: "a1", kind: "human", description: "done" }],
    non_goals: ["do not change public API"],
    scope: { repo: "/tmp/repo" },
    budget: { retry_limit: 3 },
    stop_conditions: [],
    decision_owner: "alice",
  };
  const work = createWork(db, { title: "w", source: "test", contract }, 1);
  const problem = getProblem(db, rootProblemId(work.work_id))!;
  upsertAttention(db, {
    item_id: "item-1", work_id: work.work_id, state: "open", effect_state: "not_started",
    urgency: "now", conclusion: "accept the public API change?", trigger: "exported signature changed",
    impact: "existing callers will break", recommendation: "stop", options: ["stop", "continue"],
    owner: "alice", expires_at: null, source_link: "session://jump/1", approval_id: null,
    consumer_owner: null, contract_revision: 1, decision_mode: "human_only", evidence: {},
  }, 3);
  const fact = createObject(db, {
    work_id: work.work_id, ctype: "fact", fact_subtype: "test_result",
    object_canonical_key: "fact-1", reference: "orchestrator:submit_result:run-1",
    source_type: "orchestrator", sensitivity: "clean", content_hash: "h-fact",
    summary_short: "tests exit 1", summary_long: "3 failures in parseConfig.test.ts",
  });
  linkProblemObject(db, { problem_id: problem.problem_id, object_id: fact.object_id, revision: 1, role: "fact" }, 4);
  const contractJson = JSON.stringify(contract);
  const contractObj = createObject(db, {
    work_id: work.work_id, ctype: "objective", object_canonical_key: "contract-1",
    reference: `contract:${work.work_id}@1`, source_type: "contract", sensitivity: "clean",
    content_hash: sha256(contractJson),
  });
  const secret = createObject(db, {
    work_id: work.work_id, ctype: "fact", fact_subtype: "observation_evidence",
    object_canonical_key: "secret-1", reference: "orchestrator:submit_result:secret",
    source_type: "orchestrator", sensitivity: "confirmed_secret", content_hash: "h-secret",
  });
  const journal = createObject(db, {
    work_id: work.work_id, ctype: "fact", fact_subtype: "observation_evidence",
    object_canonical_key: "journal-1", reference: "journal:1",
    source_type: "ledger_event", sensitivity: "clean", content_hash: "h-journal",
  });
  const unknown = createObject(db, {
    work_id: work.work_id, ctype: "fact", fact_subtype: "observation_evidence",
    object_canonical_key: "unknown-1", reference: "orchestrator:submit_result:unknown",
    source_type: "orchestrator", sensitivity: "unknown", content_hash: "h-unknown",
    summary_short: "this summary must not leak", summary_long: "long of unknown must not leak",
  });
  linkProblemObject(db, { problem_id: problem.problem_id, object_id: unknown.object_id, revision: 1, role: "fact" }, 5);
  db.close();
  return {
    controlPath, workId: work.work_id,
    factObjectId: fact.object_id, contractObjectId: contractObj.object_id,
    secretObjectId: secret.object_id, journalObjectId: journal.object_id,
    unknownObjectId: unknown.object_id, contractJson,
  };
}

function makeSeed(): Seeded {
  const root = mkdtempSync(join(tmpdir(), "overload-context-ui-"));
  roots.push(root);
  writeFileSync(join(root, "host"), "local\n");
  return seedControl(root);
}

describe("V2 web routes & removed legacy context-routes contract", () => {
  test("a. legacy /api/context/* is removed (404), GET /api/v2/focus serves seeded item with auth, DEFAULT_WEB_PORT=4173", async () => {
    expect(DEFAULT_WEB_PORT).toBe(4173);
    const seed = makeSeed();
    const db = openControl(seed.controlPath);
    const operatorToken = "op-token-context-ui-test-32bytes-min";
    const handler = createOverloadV2WebHandler({ db, operatorToken, actor: "alice" });

    try {
      const legacyRes = await handler(
        new Request(`http://127.0.0.1:4173/api/context/decision-package?item_id=item-1&work_id=${encodeURIComponent(seed.workId)}`, {
          headers: { authorization: `Bearer ${operatorToken}` },
        }),
      );
      expect(legacyRes.status).toBe(404);

      const unauthFocus = await handler(new Request("http://127.0.0.1:4173/api/v2/focus"));
      expect(unauthFocus.status).toBe(401);

      const focusRes = await handler(
        new Request("http://127.0.0.1:4173/api/v2/focus", {
          headers: { authorization: `Bearer ${operatorToken}` },
        }),
      );
      expect(focusRes.status).toBe(200);
      const focusBody = await focusRes.json() as { ok: boolean; items: Array<{ id: string; title: string; status: string }> };
      expect(focusBody.ok).toBe(true);
      const item = focusBody.items.find((i) => i.id === "item-1");
      expect(item).toBeTruthy();
      expect(item!.title).toBe("accept the public API change?");
      expect(item!.status).toBe("pending");

      const stale = staleAttentionBody(
        {
          item_id: "item-1",
          work_id: seed.workId,
          revision: 2,
          state: "open",
          effect_state: "not_started",
          effect_detail: null,
          urgency: "now",
          conclusion: "c",
          trigger: "t",
          impact: "i",
          recommendation: null,
          options: ["stop"],
          owner: "alice",
          expires_at: null,
          defer_until: null,
          acknowledged_at: null,
          source_link: null,
          approval_id: null,
          consumer_owner: null,
          contract_revision: 1,
          decision_mode: "human_only",
          evidence: {},
          created_at: 1,
          updated_at: 1,
        },
        1,
      );
      expect(stale.decision_package_url).not.toContain("/api/context/decision-package");
      expect(stale.decision_package_url).toContain("/api/v2/focus?");
    } finally {
      db.close();
    }
  });
});

describe("T11 decision card evidence & access control (control layer regression)", () => {
  test("1. assembleDecisionView: actor=alice (owner) → short summary only, excludes unknown sensitivity", () => {
    const seed = makeSeed();
    const db = openControl(seed.controlPath);
    try {
      const res = assembleDecisionView(db, {
        db,
        consumer_type: "decision_card",
        consumer_id: "item-1",
        package_type: "decision_view",
        work_id: seed.workId,
        purpose: "decision_view",
        actor: "alice",
      });
      expect(res.ok).toBe(true);
      if (res.ok && res.package.package_type === "decision_view") {
        const pkg = res.package;
        expect(pkg.package_type).toBe("decision_view");
        expect(pkg.conclusion).toBe("accept the public API change?");
        expect(pkg.trigger_evidence.length).toBe(1);
        const ev = pkg.trigger_evidence[0]!;
        expect(ev.object_id).toBe(seed.factObjectId);
        expect(ev.summary).toBe("tests exit 1");
        expect(ev.reference).toBe("orchestrator:submit_result:run-1");
        expect(JSON.stringify(pkg)).not.toContain("3 failures in parseConfig.test.ts");
        expect(JSON.stringify(pkg)).not.toContain("this summary must not leak");
      }
    } finally {
      db.close();
    }
  });

  test("2. assembleDecisionView: actor=bob (non-owner) → blocked(forbidden), leaks no summary", () => {
    const seed = makeSeed();
    const db = openControl(seed.controlPath);
    try {
      const res = assembleDecisionView(db, {
        db,
        consumer_type: "decision_card",
        consumer_id: "item-1",
        package_type: "decision_view",
        work_id: seed.workId,
        purpose: "decision_view",
        actor: "bob",
      });
      expect("blocked" in res).toBe(true);
      if ("blocked" in res) {
        expect(res.code).toBe("forbidden");
      }
      const raw = JSON.stringify(res);
      expect(raw).not.toContain("accept the public API change?");
      expect(raw).not.toContain("tests exit 1");
    } finally {
      db.close();
    }
  });

  test("3. assembleDecisionView: nonexistent item → blocked(needs_context)", () => {
    const seed = makeSeed();
    const db = openControl(seed.controlPath);
    try {
      const res = assembleDecisionView(db, {
        db,
        consumer_type: "decision_card",
        consumer_id: "nope",
        package_type: "decision_view",
        work_id: seed.workId,
        purpose: "decision_view",
        actor: "alice",
      });
      expect("blocked" in res).toBe(true);
      if ("blocked" in res) {
        expect(res.code).toBe("needs_context");
      }
    } finally {
      db.close();
    }
  });

  test("4. fetchOnDemand: confirmed_secret without grant → forbidden; journal → unavailable; contract full → payload + hash", () => {
    const seed = makeSeed();
    const db = openControl(seed.controlPath);
    try {
      const secretRes = fetchOnDemand({
        reference: "orchestrator:submit_result:secret",
        visibility: "short",
        actor: "alice",
        work_id: seed.workId,
        purpose: "decision_view",
        version_pin: { object_id: seed.secretObjectId, revision: 1 },
        db,
      });
      expect("blocked" in secretRes).toBe(true);
      if ("blocked" in secretRes) expect(secretRes.code).toBe("forbidden");

      const journalRes = fetchOnDemand({
        reference: "journal:1",
        visibility: "full",
        actor: "alice",
        work_id: seed.workId,
        purpose: "decision_view",
        db,
      });
      expect("blocked" in journalRes).toBe(true);
      if ("blocked" in journalRes) expect(journalRes.code).toBe("unavailable");

      const contractRes = fetchOnDemand({
        reference: `contract:${seed.workId}@1`,
        visibility: "full",
        actor: "alice",
        work_id: seed.workId,
        purpose: "decision_view",
        db,
      });
      expect("blocked" in contractRes).toBe(false);
      if (!("blocked" in contractRes)) {
        expect(contractRes.payload).toBe(seed.contractJson);
        expect(contractRes.visibility).toBe("full");
        expect(contractRes.content_hash).toBe(sha256(seed.contractJson));
      }

      const longRes = fetchOnDemand({
        reference: "orchestrator:submit_result:run-1",
        visibility: "long",
        actor: "alice",
        work_id: seed.workId,
        purpose: "decision_view",
        db,
      });
      expect("blocked" in longRes).toBe(false);
      if (!("blocked" in longRes)) {
        expect(longRes.payload).toBe("3 failures in parseConfig.test.ts");
        expect(longRes.visibility).toBe("long");
      }
    } finally {
      db.close();
    }
  });

  test("5. stale marker: updated object version sets trigger_evidence stale=true", () => {
    const seed = makeSeed();
    const db = openControl(seed.controlPath);
    try {
      const before = assembleDecisionView(db, {
        db,
        consumer_type: "decision_card",
        consumer_id: "item-1",
        package_type: "decision_view",
        work_id: seed.workId,
        purpose: "decision_view",
        actor: "alice",
      });
      expect(before.ok).toBe(true);
      if (before.ok && before.package.package_type === "decision_view") {
        expect(before.package.trigger_evidence[0]?.stale).toBeUndefined();
      }

      updateObject(db, { object_id: seed.factObjectId, expectedRevision: 1, patch: { content_hash: "hash-v2", summary_short: "updated short" } }, 5);

      const after = assembleDecisionView(db, {
        db,
        consumer_type: "decision_card",
        consumer_id: "item-1",
        package_type: "decision_view",
        work_id: seed.workId,
        purpose: "decision_view",
        actor: "alice",
      });
      expect(after.ok).toBe(true);
      if (after.ok && after.package.package_type === "decision_view") {
        expect(after.package.trigger_evidence[0]?.stale).toBe(true);
        expect(after.package.stale_objects?.[0]?.current_revision).toBe(2);
        expect(after.package.stale_objects?.[0]?.linked_revision).toBe(1);
      }
    } finally {
      db.close();
    }
  });

  test("6. CLI: default short hides long; --verbose prints long summary", () => {
    const seed = makeSeed();
    const db = openControl(seed.controlPath);
    try {
      const short = renderDecisionCard(db, "item-1");
      expect(short).toContain("tests exit 1");
      expect(short).toContain("orchestrator:submit_result:run-1");
      expect(short).not.toContain("3 failures in parseConfig.test.ts");
      const verbose = renderDecisionCard(db, "item-1", { verbose: true });
      expect(verbose).toContain("3 failures in parseConfig.test.ts");
    } finally {
      db.close();
    }
  });

  test("7. CLI blocked(forbidden): mallory non-owner shows warning without leaking conclusion", () => {
    const seed = makeSeed();
    const db = openControl(seed.controlPath);
    try {
      const out = renderDecisionCard(db, "item-1", { actor: "mallory" });
      expect(out).toContain("上下文不足");
      expect(out).toContain("原因：");
      expect(out).not.toContain("accept the public API change?");
    } finally {
      db.close();
    }
  });
});

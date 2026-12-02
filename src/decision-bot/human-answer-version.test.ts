import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancelTarget, consumeDecision, getTarget, grantApproval, openMailbox, registerTarget, writeHumanAnswer } from "./mailbox";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "overload-answer-version-"));
  const db = openMailbox(join(root, "answers.db"));
  const target = (version: string) => registerTarget(db, {
    consumerOwner: "extension", approvalId: "approval", targetVersion: version,
    question: `Approve ${version}?`, options: ["approve", "deny"], effect: "push",
    scope: {}, evidence: {}, expiresAt: 10_000,
  });
  const consume = (version: string) => consumeDecision(db, {
    consumerOwner: "extension", approvalId: "approval", targetVersion: version,
    policyHash: "disabled", now: 100, liveValid: () => true, policyValid: () => false,
  });
  return { db, target, consume, close: () => { db.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("an answer from a stale card cannot authorize a newer target", () => {
  const f = fixture();
  try {
    f.target("v1");
    f.target("v2");
    expect(writeHumanAnswer(f.db, "extension", "approval", "approve", "owner", 50, "v1"))
      .toEqual({ ok: false, reason: "target_version_mismatch", currentGateEpoch: 1, currentTargetVersion: "v2" });
    expect(f.db.query("SELECT * FROM answers").all()).toEqual([]);
    expect(f.consume("v2")).toBeNull();
  } finally { f.close(); }
});

test("a pending answer stays bound to its original question after target replacement", () => {
  const f = fixture();
  try {
    f.target("v1");
    expect(writeHumanAnswer(f.db, "extension", "approval", "approve", "owner", 50, "v1")).toEqual({ ok: true, gateEpoch: 1, targetVersion: "v1" });
    f.target("v2");
    expect(grantApproval(f.db, "extension", "approval")).toBeNull();
    expect(f.consume("v2")).toBeNull();
    expect(writeHumanAnswer(f.db, "extension", "approval", "deny", "owner", 60, "v2")).toEqual({ ok: true, gateEpoch: 1, targetVersion: "v2" });
    expect(f.consume("v2")).toMatchObject({ targetVersion: "v2", answer: "deny", actor: "owner" });
  } finally { f.close(); }
});

test("re-registering the same target preserves its pending answer", () => {
  const f = fixture();
  try {
    f.target("v1");
    writeHumanAnswer(f.db, "extension", "approval", "approve", "owner", 50);
    f.target("v1");
    expect(f.consume("v1")).toMatchObject({ targetVersion: "v1", answer: "approve" });
  } finally { f.close(); }
});

test("legacy unversioned answers are pinned before replacing their target", () => {
  for (const hasMetadata of [false, true]) {
    const f = fixture();
    try {
      f.target("v1");
      f.db.query("INSERT INTO answers VALUES ('approval','approve','legacy',50)").run();
      if (hasMetadata) f.db.query("INSERT INTO answer_metadata(approval_id,consumer_owner,provenance) VALUES ('approval','extension','human')").run();
      f.target("v2");
      expect(f.consume("v2")).toBeNull();
      expect(grantApproval(f.db, "extension", "approval")).toBeNull();
      expect(f.db.query("SELECT target_version FROM answer_metadata WHERE approval_id='approval'").get()).toEqual({ target_version: "v1" });
    } finally { f.close(); }
  }
});

test("registration retries preserve cancellation and consumed receipts", () => {
  const f = fixture();
  try {
    f.target("v1");
    writeHumanAnswer(f.db, "extension", "approval", "approve", "owner", 50, "v1");
    expect(cancelTarget(f.db, "extension", "approval", "v1")).toBe(true);
    expect(f.target("v1").state).toBe("closed");
    expect(f.consume("v1")).toBeNull();
    expect(f.target("v2").state).toBe("active");
    expect(f.consume("v2")).toBeNull();
    writeHumanAnswer(f.db, "extension", "approval", "deny", "owner", 60, "v2");
    expect(f.consume("v2")).toMatchObject({ targetVersion: "v2", answer: "deny" });
    expect(f.target("v3")).toMatchObject({ targetVersion: "v2", state: "consumed" });
    expect(getTarget(f.db, "extension", "approval")).toMatchObject({ targetVersion: "v2", state: "consumed" });
  } finally { f.close(); }
});

test("opening an older mailbox preserves answers while adding version metadata", () => {
  const root = mkdtempSync(join(tmpdir(), "overload-answer-migration-")), path = join(root, "answers.db");
  const old = new Database(path);
  old.exec(`CREATE TABLE answers(approval_id TEXT PRIMARY KEY,answer TEXT NOT NULL,actor TEXT NOT NULL,at INTEGER NOT NULL);
    CREATE TABLE answer_metadata(approval_id TEXT PRIMARY KEY,consumer_owner TEXT,provenance TEXT);
    INSERT INTO answers VALUES('legacy','approve','owner',1);
    INSERT INTO answer_metadata VALUES('legacy','extension','human');`);
  old.close();
  const db = openMailbox(path);
  try {
    expect(db.query("SELECT a.answer,m.target_version FROM answers a JOIN answer_metadata m USING(approval_id)").get())
      .toEqual({ answer: "approve", target_version: null });
    const input = { consumerOwner: "extension" as const, approvalId: "legacy", question: "Approve?", options: ["approve"], effect: "push", scope: {}, evidence: {}, expiresAt: 10_000 };
    registerTarget(db, { ...input, targetVersion: "v1" });
    registerTarget(db, { ...input, targetVersion: "v2" });
    expect(grantApproval(db, "extension", "legacy")).toBeNull();
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

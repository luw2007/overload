import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureControlSchema, createWork } from "../control/store";
import { ensureContextReducerSchema } from "../control/context-reducer";
import type { Contract } from "../control/types";
import { determineRecoveryOutcome, type RecoveryOutcome } from "./recovery-context";

const orchSchema = readFileSync(join(import.meta.dir, "schema.sql"), "utf8");

function controlFixture(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  ensureControlSchema(db);
  ensureContextReducerSchema(db);
  return db;
}

function orchFixture(): Database {
  const db = new Database(":memory:");
  db.exec(orchSchema);
  return db;
}

function makeContract(owner = "alice"): Contract {
  return {
    objective: "refactor parseConfig",
    acceptance: [{ id: "a1", kind: "human", description: "done" }],
    non_goals: ["no public API change"],
    scope: { repo: "/tmp/repo" },
    budget: { retry_limit: 3 },
    stop_conditions: [{ id: "s1", kind: "hard", description: "tests fail" }],
    decision_owner: owner,
  };
}

function insertTask(
  db: Database,
  overrides: Record<string, unknown> = {},
): string {
  const taskId = (overrides.task_id as string) ?? "task-1";
  const now = Date.now();
  db.run(
    `INSERT INTO tasks(task_id,title,repo,base_ref,state,worktree,branch,attempt_id,runner_pid,runner_boot_id,retry_budget,stable_id,pr_url,blocked_reason,terminal_reason,work_id,contract_revision,ci_observation_failures,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      taskId,
      overrides.title ?? "test task",
      overrides.repo ?? "/tmp/repo",
      overrides.base_ref ?? "a".repeat(40),
      overrides.state ?? "failed",
      overrides.worktree ?? "/tmp/worktrees/task-1",
      overrides.branch ?? "overload/task-1",
      overrides.attempt_id ?? "attempt-1",
      overrides.runner_pid ?? null,
      overrides.runner_boot_id ?? null,
      overrides.retry_budget ?? 2,
      overrides.stable_id ?? null,
      overrides.pr_url ?? null,
      overrides.blocked_reason ?? null,
      overrides.terminal_reason ?? null,
      overrides.work_id ?? null,
      overrides.contract_revision ?? null,
      overrides.ci_observation_failures ?? 0,
      now,
      now,
    ],
  );
  return taskId;
}

function insertEvent(
  db: Database,
  taskId: string,
  event: string,
  detail: Record<string, unknown> | null = null,
  at = Date.now(),
  fromState: string | null = null,
  toState: string = "failed",
): void {
  db.run(
    "INSERT INTO task_events(task_id,at,from_state,to_state,event,detail) VALUES(?,?,?,?,?,?)",
    [taskId, at, fromState, toState, event, detail ? JSON.stringify(detail) : null],
  );
}

function insertApproval(db: Database, taskId: string, consumed = false): void {
  const now = Date.now();
  db.run(
    "INSERT INTO approvals(approval_id,task_id,gate,question,options,requested_at,expires_at,consumed_at,actor) VALUES(?,?,?,?,?,?,?,?,?)",
    ["approval-1", taskId, "ready", "Approve?", JSON.stringify(["approve", "reject"]), now, now + 86400000, consumed ? now : null, null],
  );
}

function insertRecovery(db: Database, taskId: string, attemptId: string, unknownTicks = 0): void {
  db.run(
    "INSERT INTO task_recovery(task_id,attempt_id,spawn_state,spawn_at,unknown_ticks) VALUES(?,?,?,?,?)",
    [taskId, attemptId, "spawned", Date.now(), unknownTicks],
  );
}

function expectBlocked(result: RecoveryOutcome, code: string) {
  expect(result.type).toBe("blocked");
  if (result.type === "blocked") expect(result.code).toBe(code);
}

describe("T7 recovery-context", () => {
  test("1. three conditions met (terminated + checkpoint + pi runtime) → recovery_package", () => {
    const cdb = controlFixture();
    const odb = orchFixture();
    const work = createWork(cdb, { title: "w", source: "test", contract: makeContract("alice") }, 1);
    const taskId = insertTask(odb, {
      state: "failed",
      work_id: work.work_id,
      contract_revision: 1,
      stable_id: "stable-abc",
    });
    insertEvent(odb, taskId, "spawn_ok", { worktree: "/tmp/wt", branch: "br" }, 1000, "starting", "running");
    insertEvent(odb, taskId, "session_bound", { stable_id: "stable-abc", runner_pid: 1234, runner_boot_id: "boot-1" }, 2000, "running", "running");
    insertEvent(odb, taskId, "runner_exit", { evidence_complete: true }, 3000, "running", "awaiting_human");
    insertEvent(odb, taskId, "checkpoint", { checkpoint_reference: "git:/tmp/repo@abcdef123456" }, 2500, "running", "running");

    const result = determineRecoveryOutcome({
      controlDb: cdb,
      orchestratorDb: odb,
      work_id: work.work_id,
      task_id: taskId,
      attempt_id: "attempt-1",
      actor: "alice",
    });

    expect(result.type).toBe("recovery_package");
    if (result.type === "recovery_package") {
      expect(result.package.checkpoint_reference).toBe("git:/tmp/repo@abcdef123456");
      expect(result.package.session_reference).toBe("stable-abc");
    }
    cdb.close(); odb.close();
  });

  test("2. live + blocked_on_ask → jump, no recovery package", () => {
    const cdb = controlFixture();
    const odb = orchFixture();
    const work = createWork(cdb, { title: "w", source: "test", contract: makeContract("alice") }, 1);
    const taskId = insertTask(odb, {
      state: "running",
      runner_pid: 9999,
      stable_id: "stable-live",
      work_id: work.work_id,
      contract_revision: 1,
    });
    insertEvent(odb, taskId, "spawn_ok", {}, 1000, "starting", "running");
    insertEvent(odb, taskId, "session_bound", { stable_id: "stable-live", runner_pid: 9999 }, 2000, "running", "running");
    insertApproval(odb, taskId, false); // unconsumed approval

    const result = determineRecoveryOutcome({
      controlDb: cdb,
      orchestratorDb: odb,
      work_id: work.work_id,
      task_id: taskId,
      attempt_id: "attempt-1",
      actor: "alice",
    });

    expect(result.type).toBe("jump");
    if (result.type === "jump") {
      expect(result.jump_target).toContain("stable-live");
    }
    cdb.close(); odb.close();
  });

  test("3. liveness unknown → reconcile, no spawn", () => {
    const cdb = controlFixture();
    const odb = orchFixture();
    const work = createWork(cdb, { title: "unknown runner", source: "test", contract: makeContract("alice") }, 1);
    const taskId = insertTask(odb, { state: "blocked", work_id: work.work_id, contract_revision: work.revision });
    // No runner_dead, no runner_exit, no pid, no stable_id → unknown

    const result = determineRecoveryOutcome({
      controlDb: cdb,
      orchestratorDb: odb,
      work_id: work.work_id,
      task_id: taskId,
      attempt_id: "attempt-1",
      actor: "alice",
    });

    expect(result.type).toBe("reconcile");
    if (result.type === "reconcile") {
      expect(result.reason).toContain("liveness unknown");
    }
    cdb.close(); odb.close();
  });

  test("4. terminated but no checkpoint → blocked(no_checkpoint)", () => {
    const cdb = controlFixture();
    const odb = orchFixture();
    const work = createWork(cdb, { title: "w", source: "test", contract: makeContract("alice") }, 1);
    const taskId = insertTask(odb, {
      state: "done",
      work_id: work.work_id,
      contract_revision: 1,
      stable_id: "stable-xyz",
    });
    insertEvent(odb, taskId, "session_bound", { stable_id: "stable-xyz" }, 2000, "running", "running");
    insertEvent(odb, taskId, "runner_exit", { evidence_complete: true }, 3000, "running", "awaiting_human");
    // No checkpoint event

    const result = determineRecoveryOutcome({
      controlDb: cdb,
      orchestratorDb: odb,
      work_id: work.work_id,
      task_id: taskId,
      attempt_id: "attempt-1",
      actor: "alice",
    });

    expectBlocked(result, "no_checkpoint");
    cdb.close(); odb.close();
  });

  test("5. terminated + checkpoint but runtime unsupported → blocked(runner_unsupported)", () => {
    const cdb = controlFixture();
    const odb = orchFixture();
    const work = createWork(cdb, { title: "w", source: "test", contract: makeContract("alice") }, 1);
    const taskId = insertTask(odb, {
      state: "failed",
      work_id: work.work_id,
      contract_revision: 1,
    });
    // Has checkpoint but NO session_bound event → not pi
    insertEvent(odb, taskId, "checkpoint", { checkpoint_reference: "git:/repo@abcdef1" }, 2500, "running", "running");
    insertEvent(odb, taskId, "runner_dead", {}, 3000, "running", "starting");

    const result = determineRecoveryOutcome({
      controlDb: cdb,
      orchestratorDb: odb,
      work_id: work.work_id,
      task_id: taskId,
      attempt_id: "attempt-1",
      actor: "alice",
    });

    expectBlocked(result, "runner_unsupported");
    cdb.close(); odb.close();
  });

  test("6. entry reverify fails (contract version changed) → blocked(stale_or_revoked)", () => {
    const cdb = controlFixture();
    const odb = orchFixture();
    const work = createWork(cdb, { title: "w", source: "test", contract: makeContract("alice") }, 1);
    // Task has contract_revision=1 but we'll bump work revision to 2
    const taskId = insertTask(odb, {
      state: "failed",
      work_id: work.work_id,
      contract_revision: 1,
      stable_id: "stable-rev",
    });
    insertEvent(odb, taskId, "session_bound", { stable_id: "stable-rev" }, 2000, "running", "running");
    insertEvent(odb, taskId, "checkpoint", { checkpoint_reference: "git:/repo@abcdef12345" }, 2500, "running", "running");
    insertEvent(odb, taskId, "runner_exit", { evidence_complete: true }, 3000, "running", "awaiting_human");

    // Bump work revision to 2 (simulate contract revision)
    cdb.run("UPDATE control_works SET revision=2 WHERE work_id=?", [work.work_id]);

    const result = determineRecoveryOutcome({
      controlDb: cdb,
      orchestratorDb: odb,
      work_id: work.work_id,
      task_id: taskId,
      attempt_id: "attempt-1",
      actor: "alice",
    });

    expectBlocked(result, "stale_or_revoked");
    cdb.close(); odb.close();
  });

  test("7. recovery_budget correctly aggregated", () => {
    const cdb = controlFixture();
    const odb = orchFixture();
    const work = createWork(cdb, { title: "w", source: "test", contract: makeContract("alice") }, 1);
    const taskId = insertTask(odb, {
      state: "failed",
      work_id: work.work_id,
      contract_revision: 1,
      stable_id: "stable-budget",
      retry_budget: 1,
    });
    insertEvent(odb, taskId, "session_bound", { stable_id: "stable-budget" }, 2000, "running", "running");
    insertEvent(odb, taskId, "checkpoint", { checkpoint_reference: "git:/repo@abcdef12345" }, 2500, "running", "running");
    insertEvent(odb, taskId, "runner_dead", {}, 3000, "running", "starting");
    insertRecovery(odb, taskId, "attempt-1", 5);

    const result = determineRecoveryOutcome({
      controlDb: cdb,
      orchestratorDb: odb,
      work_id: work.work_id,
      task_id: taskId,
      attempt_id: "attempt-1",
      actor: "alice",
    });

    expect(result.type).toBe("recovery_package");
    if (result.type === "recovery_package") {
      expect(result.package.recovery_budget.retry_budget_remaining).toBe(1);
      expect(result.package.recovery_budget.unknown_ticks).toBe(5);
      expect(result.package.recovery_budget.attempts).toBe(1); // one runner_dead
    }
    cdb.close(); odb.close();
  });

  test("8. recommended_action: budget exhausted → escalate_to_human", () => {
    const cdb = controlFixture();
    const odb = orchFixture();
    const work = createWork(cdb, { title: "w", source: "test", contract: makeContract("alice") }, 1);
    const taskId = insertTask(odb, {
      state: "failed",
      work_id: work.work_id,
      contract_revision: 1,
      stable_id: "stable-escalate",
      retry_budget: 0, // exhausted
    });
    insertEvent(odb, taskId, "session_bound", { stable_id: "stable-escalate" }, 2000, "running", "running");
    insertEvent(odb, taskId, "checkpoint", { checkpoint_reference: "git:/repo@abcdef12345" }, 2500, "running", "running");
    insertEvent(odb, taskId, "runner_exit", { evidence_complete: true }, 3000, "running", "awaiting_human");

    const result = determineRecoveryOutcome({
      controlDb: cdb,
      orchestratorDb: odb,
      work_id: work.work_id,
      task_id: taskId,
      attempt_id: "attempt-1",
      actor: "alice",
    });

    expect(result.type).toBe("recovery_package");
    if (result.type === "recovery_package") {
      expect(result.package.recommended_action).toBe("escalate_to_human");
    }
    cdb.close(); odb.close();
  });

  test("9. confirmed_effects / incomplete_steps / unknown_items correctly classified", () => {
    const cdb = controlFixture();
    const odb = orchFixture();
    const work = createWork(cdb, { title: "w", source: "test", contract: makeContract("alice") }, 1);
    const taskId = insertTask(odb, {
      state: "awaiting_human",
      work_id: work.work_id,
      contract_revision: 1,
      stable_id: "stable-class",
      pr_url: "https://github.com/org/repo/pull/42",
    });
    insertEvent(odb, taskId, "session_bound", { stable_id: "stable-class" }, 2000, "running", "running");
    insertEvent(odb, taskId, "checkpoint", { checkpoint_reference: "git:/repo@abcdef12345" }, 2500, "running", "running");
    insertEvent(odb, taskId, "push_pr_ok", { pr_url: "https://github.com/org/repo/pull/42" }, 2800, "submitted", "submitted");
    insertEvent(odb, taskId, "runner_exit", { evidence_complete: true }, 3000, "running", "awaiting_human");

    const result = determineRecoveryOutcome({
      controlDb: cdb,
      orchestratorDb: odb,
      work_id: work.work_id,
      task_id: taskId,
      attempt_id: "attempt-1",
      actor: "alice",
    });

    expect(result.type).toBe("recovery_package");
    if (result.type === "recovery_package") {
      // confirmed_effects should include push_pr_ok and runner_exit(evidence_complete)
      expect(result.package.confirmed_effects.length).toBeGreaterThanOrEqual(1);
      // incomplete_steps should include human approval pending
      expect(result.package.incomplete_steps.length).toBeGreaterThanOrEqual(1);
      // unknown_items should be empty (no failures)
      expect(result.package.unknown_items.length).toBe(0);
    }
    cdb.close(); odb.close();
  });

  test("10. terminated failure outcome does not auto-archive (returns recovery_package or blocked, not archive)", () => {
    const cdb = controlFixture();
    const odb = orchFixture();
    const work = createWork(cdb, { title: "w", source: "test", contract: makeContract("alice") }, 1);
    const taskId = insertTask(odb, {
      state: "failed", // failure outcome, not success
      work_id: work.work_id,
      contract_revision: 1,
      stable_id: "stable-fail",
      retry_budget: 2,
    });
    insertEvent(odb, taskId, "session_bound", { stable_id: "stable-fail" }, 2000, "running", "running");
    insertEvent(odb, taskId, "checkpoint", { checkpoint_reference: "git:/repo@abcdef12345" }, 2500, "running", "running");
    insertEvent(odb, taskId, "runner_dead", {}, 3000, "running", "starting");

    const result = determineRecoveryOutcome({
      controlDb: cdb,
      orchestratorDb: odb,
      work_id: work.work_id,
      task_id: taskId,
      attempt_id: "attempt-1",
      actor: "alice",
    });

    // Should return recovery_package (not archive) — failure/unknown outcomes require human or recovery
    expect(result.type).toBe("recovery_package");
    if (result.type === "recovery_package") {
      // The package is produced but NOT auto-archived; outcome remains for human/recovery
      expect(result.package.checkpoint_reference).toBeTruthy();
    }
    cdb.close(); odb.close();
  });
});




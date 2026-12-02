import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  assertCoordinatorToolPolicy,
  buildCoordinatorToolProfile,
  buildOutcomeSynthesizerProfile,
  buildStructuredChoicePrompt,
  COORDINATOR_MAX_TOOLS,
  COORDINATOR_TOOL_ALLOWLIST,
  FORBIDDEN_COORDINATOR_TOOLS,
  guardToolCall,
  OUTCOME_SYNTHESIZER_TOOLS,
  ToolPolicyViolationError,
  tryHandleCoordinatorSlashCommand,
} from "../src/personal-agent/coordinator-profile";
import {
  cancelProcessGroup,
  classifyStaleSessionRecovery,
  resolveCurrentProcessGroupId,
  scanAndPlanStaleRecoveries,
  type KillFn,
  type RecoverableSessionRecord,
} from "../src/personal-agent/session-recovery";

function esrchError(): NodeJS.ErrnoException {
  const err = new Error("No such process") as NodeJS.ErrnoException;
  err.code = "ESRCH";
  return err;
}

function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
  // In Linux containers without a reaping PID 1, a killed grandchild may linger as zombie ('Z').
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      const state = rparen !== -1 ? stat.slice(rparen + 2).trim().split(/\s+/)[0] : "";
      if (state === "Z" || state === "X") return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function waitForPidDead(pid: number, timeoutMs = 1000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidRunning(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return !isPidRunning(pid);
}

describe("INV-01: Coordinator shell-free hard tool isolation", () => {
  test("default allowlist is <= 6 tools and contains zero forbidden shell/write tools", () => {
    expect(COORDINATOR_TOOL_ALLOWLIST.length).toBeLessThanOrEqual(COORDINATOR_MAX_TOOLS);
    expect(COORDINATOR_TOOL_ALLOWLIST.length).toBeLessThanOrEqual(6);

    const profile = buildCoordinatorToolProfile();
    expect(profile.role).toBe("coordinator");
    expect(profile.invariant).toBe("INV-01");
    expect(profile.shellAccess).toBe(false);
    expect(profile.tools.length).toBeLessThanOrEqual(6);
    expect(profile.rejectedTools).toEqual([]);

    for (const forbidden of FORBIDDEN_COORDINATOR_TOOLS) {
      expect(profile.tools as readonly string[]).not.toContain(forbidden);
    }
  });

  test("strips forbidden bash/write/edit and unknown tools in non-strict mode", () => {
    const profile = buildCoordinatorToolProfile([
      "dispatch_topic",
      "bash",
      "WRITE",
      " edit_file ",
      "shell",
      "exec",
      "write_file",
      "edit",
      "query_topic_status",
      "rm_rf_everything",
      "dispatch_topic", // duplicate
    ]);

    expect(profile.tools).toEqual(["dispatch_topic", "query_topic_status"]);
    expect(profile.tools.length).toBeLessThanOrEqual(6);
    expect(profile.rejectedTools.map(r => r.tool)).toEqual([
      "bash",
      "write",
      "edit_file",
      "shell",
      "exec",
      "write_file",
      "edit",
      "rm_rf_everything",
    ]);
    expect(profile.rejectedTools.filter(r => r.reason === "forbidden_tool").length).toBe(7);
    expect(profile.rejectedTools.find(r => r.tool === "rm_rf_everything")?.reason).toBe(
      "not_in_allowlist",
    );
  });

  test("assertCoordinatorToolPolicy & strict mode hard-throw on forbidden or non-allowlisted tools", () => {
    for (const forbidden of FORBIDDEN_COORDINATOR_TOOLS) {
      expect(() => assertCoordinatorToolPolicy(["dispatch_topic", forbidden])).toThrow(
        ToolPolicyViolationError,
      );
      try {
        buildCoordinatorToolProfile([forbidden], { strict: true });
      } catch (err) {
        expect(err).toBeInstanceOf(ToolPolicyViolationError);
        const policyErr = err as ToolPolicyViolationError;
        expect(policyErr.invariant).toBe("INV-01");
        expect(policyErr.code).toBe("FORBIDDEN_TOOL");
        expect(policyErr.toolName).toBe(forbidden);
      }
    }

    expect(() => assertCoordinatorToolPolicy(["unknown_tool"])).toThrow(ToolPolicyViolationError);
  });

  test("guardToolCall permits allowlisted coordinator tools and blocks bash/write/edit", () => {
    for (const allowed of COORDINATOR_TOOL_ALLOWLIST) {
      const res = guardToolCall("coordinator", allowed);
      expect(res).toEqual({ allowed: true, role: "coordinator", toolName: allowed });
    }

    for (const forbidden of ["bash", "Bash", "write", "edit", "exec", "shell"]) {
      expect(() => guardToolCall("coordinator", forbidden)).toThrow(ToolPolicyViolationError);
    }
  });
});

describe("INV-02: OutcomeSynthesizer zero-dispatch loop lock", () => {
  test("OUTCOME_SYNTHESIZER_TOOLS and profile tools are strictly empty []", () => {
    expect(OUTCOME_SYNTHESIZER_TOOLS).toEqual([]);
    expect(OUTCOME_SYNTHESIZER_TOOLS.length).toBe(0);
    expect(Object.isFrozen(OUTCOME_SYNTHESIZER_TOOLS)).toBe(true);

    const profile = buildOutcomeSynthesizerProfile();
    expect(profile.role).toBe("outcome_synthesizer");
    expect(profile.invariant).toBe("INV-02");
    expect(profile.tools).toEqual([]);
    expect(profile.tools.length).toBe(0);
    expect(profile.canDispatch).toBe(false);
    expect(profile.shellAccess).toBe(false);
  });

  test("guardToolCall rejects dispatch_topic and any other tool for outcome_synthesizer", () => {
    try {
      guardToolCall("outcome_synthesizer", "dispatch_topic");
      throw new Error("Expected guardToolCall to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ToolPolicyViolationError);
      const policyErr = err as ToolPolicyViolationError;
      expect(policyErr.invariant).toBe("INV-02");
      expect(policyErr.code).toBe("SYNTHESIZER_DISPATCH_BLOCKED");
      expect(policyErr.role).toBe("outcome_synthesizer");
      expect(policyErr.toolName).toBe("dispatch_topic");
    }

    try {
      guardToolCall("outcome_synthesizer", "query_topic_status");
      throw new Error("Expected guardToolCall to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ToolPolicyViolationError);
      const policyErr = err as ToolPolicyViolationError;
      expect(policyErr.invariant).toBe("INV-02");
      expect(policyErr.code).toBe("SYNTHESIZER_TOOLS_FORBIDDEN");
    }
  });
});

describe("Mechanical slash commands & muse-choice structured contract", () => {
  test("tryHandleCoordinatorSlashCommand intercepts /status, /cancel, /new, /next, /revoke at zero LLM tokens", () => {
    expect(tryHandleCoordinatorSlashCommand("/status")).toEqual({
      matched: true,
      command: "/status",
      action: "inspect_status",
      args: "",
      targetId: null,
      bypassesLlm: true,
    });

    expect(tryHandleCoordinatorSlashCommand("  /CANCEL run-42 force ")).toEqual({
      matched: true,
      command: "/cancel",
      action: "cancel_active_run",
      args: "run-42 force",
      targetId: "run-42",
      bypassesLlm: true,
    });

    expect(tryHandleCoordinatorSlashCommand("/new")?.action).toBe("start_fresh_session");
    expect(tryHandleCoordinatorSlashCommand("/next")?.action).toBe("advance_next_item");
    expect(tryHandleCoordinatorSlashCommand("/revoke grant-9")).toEqual({
      matched: true,
      command: "/revoke",
      action: "revoke_authorization",
      args: "grant-9",
      targetId: "grant-9",
      bypassesLlm: true,
    });

    expect(tryHandleCoordinatorSlashCommand("/statusx")).toBeNull();
    expect(tryHandleCoordinatorSlashCommand("/topics")).toBeNull();
    expect(tryHandleCoordinatorSlashCommand("hello world")).toBeNull();
  });

  test("buildStructuredChoicePrompt constructs validated single and multi muse-choice payloads", () => {
    const single = buildStructuredChoicePrompt({
      choiceId: "recover-sess-1",
      question: "检测到僵死任务已执行 3 个工具步，如何处理？",
      options: [
        { id: "resume", label: "继续执行", description: "从最近检查点续跑", recommended: true },
        { id: "cancel", label: "取消并清理" },
      ],
    });

    expect(single.schema).toBe("muse-choice/v1");
    expect(single.mode).toBe("single");
    expect(single.minSelect).toBe(1);
    expect(single.maxSelect).toBe(1);
    expect(single.promptText).toContain("[muse-choice:recover-sess-1]");
    expect(single.promptText).toContain("(推荐)");

    const multi = buildStructuredChoicePrompt({
      choiceId: "topics-pick",
      question: "选择要优先推进的专题",
      mode: "multi",
      minSelect: 1,
      maxSelect: 2,
      options: [
        { id: "a", label: "专题 A" },
        { id: "b", label: "专题 B" },
        { id: "c", label: "专题 C" },
      ],
    });
    expect(multi.mode).toBe("multi");
    expect(multi.minSelect).toBe(1);
    expect(multi.maxSelect).toBe(2);

    expect(() =>
      buildStructuredChoicePrompt({
        choiceId: "bad",
        question: "Too few",
        options: [{ id: "only", label: "Only one" }],
      }),
    ).toThrow();
  });
});

describe("INV-10: Two-pole stale session recovery", () => {
  test("classifies Pole A (0 tool steps) as auto_requeue and Pole B (>0 tool steps) as hold_in_now", () => {
    const poleA = classifyStaleSessionRecovery(
      {
        sessionId: "sess-a",
        status: "running",
        toolStepCount: 0,
        lastActivityAtMs: 1_000,
      },
      120_000,
    );
    expect(poleA.invariant).toBe("INV-10");
    expect(poleA.pole).toBe("pole_a_zero_tools");
    expect(poleA.action).toBe("auto_requeue");
    expect(poleA.requiresOwnerConfirmation).toBe(false);

    const poleB = classifyStaleSessionRecovery(
      {
        sessionId: "sess-b",
        status: "running",
        toolStepCount: 3,
        lastActivityAtMs: 1_000,
        pgid: 4242,
      },
      120_000,
    );
    expect(poleB.invariant).toBe("INV-10");
    expect(poleB.pole).toBe("pole_b_has_side_effects");
    expect(poleB.action).toBe("hold_in_now");
    expect(poleB.requiresOwnerConfirmation).toBe(true);
    expect(poleB.pgid).toBe(4242);

    const invalid = classifyStaleSessionRecovery({
      sessionId: "sess-invalid",
      status: "running",
      toolStepCount: -1,
      lastActivityAtMs: 1_000,
    });
    expect(invalid.action).toBe("hold_in_now");
    expect(invalid.requiresOwnerConfirmation).toBe(true);
  });

  test("scanAndPlanStaleRecoveries filters non-stale and inactive sessions accurately", () => {
    const nowMs = 1_000_000;
    const staleAfterMs = 60_000;
    const sessions: RecoverableSessionRecord[] = [
      { sessionId: "stale-zero", status: "running", toolStepCount: 0, lastActivityAtMs: nowMs - 90_000 },
      { sessionId: "stale-queued-zero", status: "queued", toolStepCount: 0, lastActivityAtMs: nowMs - 60_000 },
      { sessionId: "stale-side-effect", status: "running", toolStepCount: 2, lastActivityAtMs: nowMs - 120_000 },
      { sessionId: "fresh-running", status: "running", toolStepCount: 0, lastActivityAtMs: nowMs - 10_000 },
      { sessionId: "completed-old", status: "completed", toolStepCount: 0, lastActivityAtMs: nowMs - 500_000 },
      { sessionId: "cancelled-old", status: "cancelled", toolStepCount: 4, lastActivityAtMs: nowMs - 500_000 },
    ];

    const plan = scanAndPlanStaleRecoveries(sessions, { nowMs, staleAfterMs });
    expect(plan.scannedCount).toBe(6);
    expect(plan.staleCount).toBe(3);
    expect(plan.autoRequeue.map(d => d.sessionId)).toEqual(["stale-zero", "stale-queued-zero"]);
    expect(plan.holdInNow.map(d => d.sessionId)).toEqual(["stale-side-effect"]);
  });
});

describe("INV-10: -pgid process group root-and-branch cancellation", () => {
  test("refuses pgid <= 1, non-integers, and caller's own pid/pgid without invoking killFn", async () => {
    const calls: Array<{ pid: number; sig: unknown }> = [];
    const killFn: KillFn = (pid, sig) => {
      calls.push({ pid, sig });
      return true;
    };

    const selfPgid = resolveCurrentProcessGroupId();
    const dangerousInputs = [0, 1, -1, -999, Number.NaN, 12.5, process.pid];
    if (selfPgid !== null) dangerousInputs.push(selfPgid);

    for (const badPgid of dangerousInputs) {
      const res = await cancelProcessGroup(badPgid, { killFn, graceMs: 10 });
      expect(res.ok).toBe(false);
      expect(res.status).toBe("refused");
      expect(res.target).toBeNull();
      expect(res.signalsSent).toEqual([]);
    }

    const selfGroupRes = await cancelProcessGroup(55555, {
      killFn,
      selfPid: 55550,
      selfPgid: 55555,
      graceMs: 10,
    });
    expect(selfGroupRes.ok).toBe(false);
    expect(selfGroupRes.status).toBe("refused");

    expect(calls).toEqual([]);
  });

  test("handles ESRCH on SIGTERM cleanly as already_exited", async () => {
    const calls: Array<{ pid: number; sig: unknown }> = [];
    const killFn: KillFn = (pid, sig) => {
      calls.push({ pid, sig });
      throw esrchError();
    };

    const res = await cancelProcessGroup(88888, {
      killFn,
      selfPid: 10001,
      selfPgid: 10001,
      graceMs: 50,
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("already_exited");
    expect(res.target).toBe(-88888);
    expect(res.escalatedToSigkill).toBe(false);
    expect(calls).toEqual([{ pid: -88888, sig: "SIGTERM" }]);
  });

  test("mock killFn: exits gracefully on SIGTERM without escalating to SIGKILL", async () => {
    const calls: Array<{ pid: number; sig: unknown }> = [];
    let alive = true;
    const killFn: KillFn = (pid, sig) => {
      calls.push({ pid, sig });
      if (sig === "SIGTERM") {
        alive = false;
        return true;
      }
      if (sig === 0 && !alive) throw esrchError();
      return true;
    };

    const res = await cancelProcessGroup(77777, {
      killFn,
      sleepFn: async () => {},
      selfPid: 10001,
      selfPgid: 10001,
      graceMs: 100,
      pollIntervalMs: 20,
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("terminated");
    expect(res.target).toBe(-77777);
    expect(res.signalsSent).toEqual(["SIGTERM"]);
    expect(res.escalatedToSigkill).toBe(false);
    expect(calls).toEqual([
      { pid: -77777, sig: "SIGTERM" },
      { pid: -77777, sig: 0 },
    ]);
  });

  test("mock killFn: escalates SIGTERM -> SIGKILL when process group ignores SIGTERM", async () => {
    const calls: Array<{ pid: number; sig: unknown }> = [];
    const killFn: KillFn = (pid, sig) => {
      calls.push({ pid, sig });
      return true;
    };

    const res = await cancelProcessGroup(66666, {
      killFn,
      sleepFn: async () => {},
      selfPid: 10001,
      selfPgid: 10001,
      graceMs: 60,
      pollIntervalMs: 20,
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("killed");
    expect(res.target).toBe(-66666);
    expect(res.signalsSent).toEqual(["SIGTERM", "SIGKILL"]);
    expect(res.escalatedToSigkill).toBe(true);
    expect(calls[0]).toEqual({ pid: -66666, sig: "SIGTERM" });
    expect(calls[calls.length - 1]).toEqual({ pid: -66666, sig: "SIGKILL" });
  });

  test("real OS subprocess group: terminates detached process cleanly on SIGTERM", async () => {
    const child = spawn("sh", ["-c", "exec sleep 30"], {
      detached: true,
      stdio: "ignore",
    });
    const pgid = child.pid!;
    expect(pgid).toBeGreaterThan(1);
    expect(isPidRunning(pgid)).toBe(true);

    const res = await cancelProcessGroup(pgid, { graceMs: 800, pollIntervalMs: 25 });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("terminated");
    expect(res.target).toBe(-pgid);
    expect(res.signalsSent).toEqual(["SIGTERM"]);
    expect(res.escalatedToSigkill).toBe(false);
    expect(await waitForPidDead(pgid)).toBe(true);
  });

  test("real OS subprocess group: escalates SIGTERM -> SIGKILL to uproot SIGTERM-ignoring leader + grandchild", async () => {
    const child = spawn("sh", ["-c", "trap '' TERM; sleep 30 & echo $!; wait"], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const pgid = child.pid!;
    expect(pgid).toBeGreaterThan(1);

    const grandchildPid = await new Promise<number>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("Timed out reading grandchild PID")), 3000);
      child.stdout!.on("data", chunk => {
        buf += String(chunk);
        const line = buf.trim().split("\n")[0];
        if (line && /^\d+$/.test(line)) {
          clearTimeout(timer);
          resolve(Number(line));
        }
      });
    });

    expect(isPidRunning(pgid)).toBe(true);
    expect(isPidRunning(grandchildPid)).toBe(true);

    const res = await cancelProcessGroup(pgid, { graceMs: 150, pollIntervalMs: 25 });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("killed");
    expect(res.target).toBe(-pgid);
    expect(res.signalsSent).toEqual(["SIGTERM", "SIGKILL"]);
    expect(res.escalatedToSigkill).toBe(true);

    expect(await waitForPidDead(pgid)).toBe(true);
    expect(await waitForPidDead(grandchildPid)).toBe(true);
  });
});

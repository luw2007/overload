import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Executor as JumpExecutor } from "../shared/jump";
import { tableExists } from "../shared/sqlite-helpers";
import {
  buildAgentResumeCommand,
  extractRawSessionId,
  isProcessAlive,
  normalizeRuntime,
  resolveAndExecuteSessionJump,
} from "./session-launcher";
import type {
  AgentHarnessDescriptor,
  AgentHarnessPort,
  ExecutionFabricSnapshot,
  LocalWorkspaceDescriptor,
  LocalWorkspacePort,
  ModelRoutingPort,
  ModelRoutingSnapshot,
  ModelTierProfile,
  RuntimeSessionSnapshot,
  SessionIncarnationSnapshot,
  SessionJumpOptions,
  SessionJumpOutcome,
  SessionLivenessState,
} from "./types";

function parseJsonSafe<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function isoFromEpoch(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 1_000_000_000_000) return new Date(num).toISOString();
    return value.trim();
  }
  return undefined;
}

function binaryAvailable(cmd: string): boolean {
  try {
    return Boolean(Bun.which(cmd));
  } catch {
    return false;
  }
}

function countActivePiBrokers(runtimeRoot: string): number {
  if (!existsSync(runtimeRoot)) return 0;
  try {
    return readdirSync(runtimeRoot).filter((name) => name.endsWith(".sock")).length;
  } catch {
    return 0;
  }
}

/**
 * Outbound Adapter 1: Code Agent / Harness registry backed by real local binaries,
 * pi-broker runtime sockets, and runtime approval gate environment.
 */
export function createLocalAgentHarnessPort(options: {
  readonly runtimeRoot?: string;
  readonly approvalRoot?: string;
} = {}): AgentHarnessPort {
  const runtimeRoot = options.runtimeRoot ?? join(homedir(), ".overload", "runtime");
  const approvalRoot = options.approvalRoot ?? process.env.OVERLOAD_RUNTIME_APPROVAL_ROOT;

  return {
    listHarnesses(): readonly AgentHarnessDescriptor[] {
      const piBrokers = countActivePiBrokers(runtimeRoot);
      const gateConfigured = Boolean(approvalRoot && approvalRoot.trim());
      return [
        {
          harnessId: "pi",
          displayName: "Pi Agent (Managed Broker)",
          adapterKind: "broker",
          installed: binaryAvailable("pi"),
          activeBrokers: piBrokers,
          capabilities: {
            restore: true,
            steer: true,
            answer: true,
            broker: true,
            readOnlyToolsFlag: true,
          },
          approvalGateConfigured: gateConfigured,
          defaultToolsPolicy: gateConfigured
            ? "approval_gate + allowed_write_roots"
            : "standard (--tools read,grep,find,ls for scout)",
        },
        {
          harnessId: "claude",
          displayName: "Claude Code CLI",
          adapterKind: "cli_handoff",
          installed: binaryAvailable("claude"),
          activeBrokers: 0,
          capabilities: {
            restore: true,
            steer: false,
            answer: true,
            broker: false,
            readOnlyToolsFlag: false,
          },
          approvalGateConfigured: gateConfigured,
          defaultToolsPolicy: "handoff packet + hook telemetry",
        },
        {
          harnessId: "omp",
          displayName: "OMP Coding Agent",
          adapterKind: "cli_handoff",
          installed: binaryAvailable("omp"),
          activeBrokers: 0,
          capabilities: {
            restore: false,
            steer: false,
            answer: false,
            broker: false,
            readOnlyToolsFlag: false,
          },
          approvalGateConfigured: false,
          defaultToolsPolicy: "handoff packet (--cwd isolated)",
        },
        {
          harnessId: "codex",
          displayName: "Codex CLI",
          adapterKind: "cmux",
          installed: binaryAvailable("codex"),
          activeBrokers: 0,
          capabilities: {
            restore: true,
            steer: false,
            answer: false,
            broker: false,
            readOnlyToolsFlag: false,
          },
          approvalGateConfigured: false,
          defaultToolsPolicy: "sandboxed workspace",
        },
      ];
    },
  };
}

/**
 * Outbound Adapter 2: Model Routing & Quota Ledger reader grounded in
 * `proactive_settings` (`model-routing:daily-ledger`, `model-routing:high-lock`)
 * and `proactive_runs` usage history.
 */
export function createSqliteModelRoutingPort(db: Database): ModelRoutingPort {
  return {
    getRoutingSnapshot(): ModelRoutingSnapshot {
      const today = new Date().toISOString().slice(0, 10);
      let dailyReservations = 0;
      let dailyHighReservations = 0;
      let highLock: ModelRoutingSnapshot["highLock"] = { active: false };
      let recentUsageRuns = 0;

      const profiles: ModelTierProfile[] = [
        {
          tier: "routine",
          provider: process.env.OVERLOAD_ROUTINE_PROVIDER || "default",
          modelId: process.env.OVERLOAD_ROUTINE_MODEL || "routine-fast",
          requiresHighLock: false,
        },
        {
          tier: "complex",
          provider: process.env.OVERLOAD_COMPLEX_PROVIDER || "default",
          modelId: process.env.OVERLOAD_COMPLEX_MODEL || "complex-reasoning",
          requiresHighLock: true,
        },
        {
          tier: "adjudication",
          provider: process.env.OVERLOAD_ADJUDICATION_PROVIDER || "default",
          modelId: process.env.OVERLOAD_ADJUDICATION_MODEL || "adjudication-high",
          requiresHighLock: true,
        },
      ];

      if (tableExists(db, "proactive_settings")) {
        const ledgerRow = db
          .query<{ value: string }, [string]>("SELECT value FROM proactive_settings WHERE key=?")
          .get("model-routing:daily-ledger");
        const ledger = parseJsonSafe<{
          day?: string;
          reservations?: Array<{ high?: boolean; sent?: boolean }>;
        }>(ledgerRow?.value);
        if (ledger && ledger.day === today && Array.isArray(ledger.reservations)) {
          dailyReservations = ledger.reservations.length;
          dailyHighReservations = ledger.reservations.filter((r) => r?.high === true).length;
        }

        const lockRow = db
          .query<{ value: string }, [string]>("SELECT value FROM proactive_settings WHERE key=?")
          .get("model-routing:high-lock");
        const lock = parseJsonSafe<{ runId?: string; acquiredAt?: string }>(lockRow?.value);
        if (lock && typeof lock.runId === "string" && lock.runId) {
          highLock = {
            active: true,
            runId: lock.runId,
            ...(lock.acquiredAt ? { acquiredAt: lock.acquiredAt } : {}),
          };
        }
      }

      if (tableExists(db, "proactive_runs")) {
        const row = db
          .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM proactive_runs WHERE usage IS NOT NULL AND usage <> ''")
          .get();
        recentUsageRuns = Number(row?.n ?? 0);
      }

      return {
        day: today,
        profiles,
        dailyReservations,
        dailyHighReservations,
        highLock,
        recentUsageRuns,
      };
    },
  };
}

function mapCurrentStateToLiveness(state: unknown, queue: unknown): SessionLivenessState {
  const s = String(state || "").toLowerCase();
  const q = String(queue || "").toUpperCase();
  if (q === "Q1" || s.includes("block") || s.includes("await") || s.includes("ask")) return "blocked";
  if (s === "running" || s === "working" || s === "active" || s === "alive" || s === "idle") return "alive";
  if (s === "ended" || s === "exited" || s === "dead" || s === "stopped") return "exited";
  return "unknown";
}

function readLedgerSessions(
  ledgerPath: string | undefined,
  filter?: { stableIds?: readonly string[]; cwds?: readonly string[]; limit?: number },
): RuntimeSessionSnapshot[] {
  if (!ledgerPath || !existsSync(ledgerPath)) return [];
  let ledgerDb: Database | null = null;
  try {
    ledgerDb = new Database(ledgerPath, { readonly: true });
    if (!tableExists(ledgerDb, "sessions")) return [];

    const hasCurrent = tableExists(ledgerDb, "current");
    const hasHosts = tableExists(ledgerDb, "session_hosts");
    const hasIncarnations = tableExists(ledgerDb, "session_incarnations");

    const limit = Math.max(1, Math.min(filter?.limit ?? 40, 100));
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.stableIds && filter.stableIds.length > 0) {
      where.push(`s.stable_id IN (${filter.stableIds.map(() => "?").join(",")})`);
      params.push(...filter.stableIds);
    }
    if (filter?.cwds && filter.cwds.length > 0) {
      where.push(`s.cwd IN (${filter.cwds.map(() => "?").join(",")})`);
      params.push(...filter.cwds);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" OR ")}` : "";
    const sql = `
      SELECT
        s.stable_id, s.session, s.host, s.runtime, s.cwd, s.branch, s.first_seen_at
        ${hasCurrent ? ", c.state AS cur_state, c.queue AS cur_queue, c.last_heartbeat_at" : ""}
        ${hasHosts ? ", h.app AS host_app, h.tty AS host_tty" : ""}
      FROM sessions s
      ${hasCurrent ? "LEFT JOIN current c ON c.stable_id = s.stable_id" : ""}
      ${hasHosts ? "LEFT JOIN session_hosts h ON h.stable_id = s.stable_id" : ""}
      ${whereSql}
      ORDER BY COALESCE(${hasCurrent ? "c.last_heartbeat_at," : ""} s.first_seen_at, 0) DESC
      LIMIT ?
    `;
    const rows = ledgerDb.query<Record<string, unknown>, (string | number)[]>(sql).all(...params, limit);

    const incByStable = new Map<string, SessionIncarnationSnapshot[]>();
    if (hasIncarnations && rows.length > 0) {
      const ids = rows.map((r) => String(r.stable_id));
      const incRows = ledgerDb
        .query<Record<string, unknown>, string[]>(
          `SELECT stable_id, writer_id, liveness_domain, pid, started_at, last_seen_at
           FROM session_incarnations
           WHERE stable_id IN (${ids.map(() => "?").join(",")})
           ORDER BY COALESCE(last_seen_at, started_at, 0) DESC`,
        )
        .all(...ids);
      for (const ir of incRows) {
        const sid = String(ir.stable_id);
        const list = incByStable.get(sid) ?? [];
        list.push({
          writerId: String(ir.writer_id || ""),
          ...(ir.liveness_domain === "process" || ir.liveness_domain === "lifecycle"
            ? { livenessDomain: ir.liveness_domain }
            : {}),
          ...(typeof ir.pid === "number" ? { pid: ir.pid } : {}),
          ...(isoFromEpoch(ir.started_at) ? { startedAt: isoFromEpoch(ir.started_at) } : {}),
          ...(isoFromEpoch(ir.last_seen_at) ? { lastSeenAt: isoFromEpoch(ir.last_seen_at) } : {}),
        });
        incByStable.set(sid, list);
      }
    }

    return rows.map((r) => {
      const stableId = String(r.stable_id);
      const rawSessionId = r.session ? String(r.session) : extractRawSessionId(stableId);
      const harnessId = normalizeRuntime(String(r.runtime || "unknown"));
      const incarnations = incByStable.get(stableId) ?? [];
      const pid = incarnations[0]?.pid;
      const processAlive = isProcessAlive(pid);
      const mappedState = mapCurrentStateToLiveness(r.cur_state, r.cur_queue);
      const state: SessionLivenessState =
        mappedState === "blocked"
          ? "blocked"
          : processAlive
            ? "alive"
            : mappedState === "alive" && typeof pid === "number"
              ? "exited"
              : mappedState;
      const resumeCmd = buildAgentResumeCommand(harnessId, { rawSessionId, cwd: r.cwd ? String(r.cwd) : undefined });
      const jumpStrategy: "focus" | "resume" | "open_workspace" =
        state === "blocked" || state === "alive" || processAlive
          ? "focus"
          : resumeCmd
            ? "resume"
            : "open_workspace";
      return {
        stableId,
        rawSessionId,
        harnessId,
        host: String(r.host || "local"),
        ...(r.cwd ? { cwd: String(r.cwd) } : {}),
        ...(r.branch ? { branch: String(r.branch) } : {}),
        ...(r.host_app ? { terminalApp: String(r.host_app) } : {}),
        ...(r.host_tty ? { terminalTty: String(r.host_tty) } : {}),
        ...(pid ? { pid } : {}),
        state,
        processAlive,
        jumpStrategy,
        ...(resumeCmd ? { resumeCommand: resumeCmd.join(" ") } : {}),
        ...(r.cur_queue ? { queue: String(r.cur_queue) } : {}),
        ...(isoFromEpoch(r.last_heartbeat_at ?? r.first_seen_at)
          ? { lastHeartbeatAt: isoFromEpoch(r.last_heartbeat_at ?? r.first_seen_at) }
          : {}),
        incarnations,
      };
    });
  } catch {
    return [];
  } finally {
    try {
      ledgerDb?.close();
    } catch {}
  }
}

/**
 * Outbound Adapter 3: Local Execution & Workspace port reading real worktrees
 * (`orchestrator.tasks`, `proactive_tasks`, `conversations`) + live host sessions (`ledger.db`).
 */
export function createLocalWorkspacePort(
  db: Database,
  ledgerPath?: string,
  jumpExecutor?: JumpExecutor,
): LocalWorkspacePort {
  function listSessions(filter?: {
    stableIds?: readonly string[];
    cwds?: readonly string[];
    limit?: number;
  }): readonly RuntimeSessionSnapshot[] {
    const byId = new Map<string, RuntimeSessionSnapshot>();

    for (const s of readLedgerSessions(ledgerPath, filter)) {
      byId.set(s.stableId, s);
    }

    // Merge conversation session_reference snapshots from Control DB when not in ledger.
    if (tableExists(db, "conversations")) {
      const convRows = db
        .query<Record<string, unknown>, []>(
          "SELECT id, session_reference, provider, model, cwd, created_at FROM conversations WHERE session_reference IS NOT NULL ORDER BY created_at DESC LIMIT 50",
        )
        .all();
      for (const row of convRows) {
        const ref = parseJsonSafe<{
          runtimeKind?: string;
          sessionId?: string;
          cwd?: string;
          sessionFile?: string;
          pid?: number;
          pgid?: number;
        }>(row.session_reference);
        if (!ref?.sessionId) continue;
        const stableId = String(ref.sessionId);
        if (filter?.stableIds && filter.stableIds.length > 0 && !filter.stableIds.includes(stableId)) {
          if (!filter.cwds || !ref.cwd || !filter.cwds.includes(ref.cwd)) continue;
        }
        const modelStr = row.provider && row.model ? `${row.provider}/${row.model}` : row.model ? String(row.model) : undefined;
        const existing = byId.get(stableId);
        if (existing) {
          byId.set(stableId, {
            ...existing,
            ...(modelStr ? { modelId: modelStr } : {}),
            ...(ref.sessionFile ? { sessionFile: ref.sessionFile } : {}),
            ...(typeof ref.pid === "number" ? { pid: existing.pid ?? ref.pid } : {}),
            ...(typeof ref.pgid === "number" ? { pgid: ref.pgid } : {}),
          });
        } else {
          let alive = false;
          if (typeof ref.pid === "number" && ref.pid > 0) {
            try {
              process.kill(ref.pid, 0);
              alive = true;
            } catch {
              alive = false;
            }
          }
          const runtime = normalizeRuntime(ref.runtimeKind || "pi");
          const effectiveCwd = ref.cwd || row.cwd ? String(ref.cwd || row.cwd) : undefined;
          const resumeCmd = buildAgentResumeCommand(runtime, {
            rawSessionId: stableId,
            sessionFile: ref.sessionFile,
            cwd: effectiveCwd,
          });
          const state: SessionLivenessState = typeof ref.pid === "number" ? (alive ? "alive" : "exited") : "unknown";
          byId.set(stableId, {
            stableId,
            rawSessionId: stableId,
            harnessId: runtime,
            ...(modelStr ? { modelId: modelStr } : {}),
            host: "local",
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            ...(ref.sessionFile ? { sessionFile: ref.sessionFile } : {}),
            ...(typeof ref.pid === "number" ? { pid: ref.pid } : {}),
            ...(typeof ref.pgid === "number" ? { pgid: ref.pgid } : {}),
            state,
            processAlive: alive,
            jumpStrategy: alive ? "focus" : resumeCmd ? "resume" : "open_workspace",
            ...(resumeCmd ? { resumeCommand: resumeCmd.join(" ") } : {}),
            ...(isoFromEpoch(row.created_at) ? { lastHeartbeatAt: isoFromEpoch(row.created_at) } : {}),
            incarnations: [],
          });
        }
      }
    }

    return Array.from(byId.values()).slice(0, filter?.limit ?? 40);
  }

  function listWorkspaces(): readonly LocalWorkspaceDescriptor[] {
    const map = new Map<string, LocalWorkspaceDescriptor>();
    const sessions = listSessions({ limit: 50 });
    const sessionByStable = new Map(sessions.map((s) => [s.stableId, s]));
    const sessionByCwd = new Map(sessions.filter((s) => s.cwd).map((s) => [s.cwd!, s]));

    if (tableExists(db, "tasks")) {
      const rows = db
        .query<Record<string, unknown>, []>(
          "SELECT task_id, work_id, repo, base_ref, worktree, branch, state, stable_id, runner_pid FROM tasks ORDER BY updated_at DESC LIMIT 40",
        )
        .all();
      for (const r of rows) {
        const path = String(r.worktree || r.repo || "").trim();
        if (!path) continue;
        const sess = r.stable_id ? sessionByStable.get(String(r.stable_id)) : sessionByCwd.get(path);
        const taskState = String(r.state || "");
        const liveness: SessionLivenessState =
          sess?.state ??
          (taskState === "running" || taskState === "starting"
            ? "alive"
            : taskState === "awaiting_human" || taskState === "blocked"
              ? "blocked"
              : "exited");
        map.set(path, {
          workspaceId: `wt:${String(r.task_id)}`,
          hostId: sess?.host || "local",
          ...(r.repo ? { repoRoot: String(r.repo) } : {}),
          worktreePath: path,
          ...(r.branch ? { branch: String(r.branch) } : {}),
          activeTaskId: String(r.task_id),
          ...(r.work_id ? { workId: String(r.work_id) } : {}),
          ...(sess?.harnessId ? { harnessId: sess.harnessId } : {}),
          liveness,
          ...(sess?.terminalApp ? { terminalApp: sess.terminalApp } : {}),
          ...(sess?.terminalTty ? { terminalTty: sess.terminalTty } : {}),
          ...(typeof r.runner_pid === "number" ? { pid: r.runner_pid } : sess?.pid ? { pid: sess.pid } : {}),
        });
      }
    }

    if (tableExists(db, "proactive_tasks")) {
      const rows = db
        .query<Record<string, unknown>, []>(
          "SELECT id, cwd, workspace_key, status FROM proactive_tasks WHERE cwd IS NOT NULL AND cwd <> '' ORDER BY updated_at DESC LIMIT 30",
        )
        .all();
      for (const r of rows) {
        const cwd = String(r.cwd || "").trim();
        if (!cwd || map.has(cwd)) continue;
        const sess = sessionByCwd.get(cwd);
        map.set(cwd, {
          workspaceId: String(r.workspace_key || `cwd:${String(r.id)}`),
          hostId: sess?.host || "local",
          worktreePath: cwd,
          activeTaskId: String(r.id),
          workId: String(r.id),
          ...(sess?.harnessId ? { harnessId: sess.harnessId } : {}),
          liveness: sess?.state ?? (r.status === "running" ? "alive" : "exited"),
          ...(sess?.terminalApp ? { terminalApp: sess.terminalApp } : {}),
          ...(sess?.terminalTty ? { terminalTty: sess.terminalTty } : {}),
          ...(sess?.pid ? { pid: sess.pid } : {}),
        });
      }
    }

    for (const s of sessions) {
      if (!s.cwd || map.has(s.cwd)) continue;
      map.set(s.cwd, {
        workspaceId: `sess:${s.stableId}`,
        hostId: s.host,
        worktreePath: s.cwd,
        ...(s.branch ? { branch: s.branch } : {}),
        harnessId: s.harnessId,
        liveness: s.state,
        ...(s.terminalApp ? { terminalApp: s.terminalApp } : {}),
        ...(s.terminalTty ? { terminalTty: s.terminalTty } : {}),
        ...(s.pid ? { pid: s.pid } : {}),
      });
    }

    return Array.from(map.values()).slice(0, 30);
  }

  async function jumpToSession(stableId: string, options: SessionJumpOptions = {}): Promise<SessionJumpOutcome> {
    const id = String(stableId || "").trim();
    if (!id) return { ok: false, opened: false, stableId: "", error: "invalid_stable_id" };

    let hostRow: { app: string; session_id: string | null; tty: string | null } | null = null;
    let attachRow: { platform: string; binding: string } | null = null;
    let sessionHost: string | null = null;
    let runtime: string | undefined;
    let rawSessionId: string | undefined;
    let cwd: string | undefined;
    let sessionFile: string | undefined;
    let pid: number | undefined;
    let pgid: number | undefined;
    let state: SessionLivenessState = "unknown";

    if (ledgerPath && existsSync(ledgerPath)) {
      let ledgerDb: Database | null = null;
      try {
        ledgerDb = new Database(ledgerPath, { readonly: true });
        if (tableExists(ledgerDb, "sessions")) {
          const s = ledgerDb
            .query<{ host: string | null; runtime: string | null; session: string | null; cwd: string | null }, [string]>(
              "SELECT host, runtime, session, cwd FROM sessions WHERE stable_id=?",
            )
            .get(id);
          if (s) {
            sessionHost = s.host;
            runtime = s.runtime ?? undefined;
            rawSessionId = s.session ?? undefined;
            cwd = s.cwd ?? undefined;
          }
        }
        if (tableExists(ledgerDb, "current")) {
          const cur = ledgerDb
            .query<{ state: string | null; queue: string | null }, [string]>(
              "SELECT state, queue FROM current WHERE stable_id=?",
            )
            .get(id);
          if (cur) state = mapCurrentStateToLiveness(cur.state, cur.queue);
        }
        if (tableExists(ledgerDb, "session_incarnations")) {
          const inc = ledgerDb
            .query<{ pid: number | null }, [string]>(
              "SELECT pid FROM session_incarnations WHERE stable_id=? ORDER BY COALESCE(last_seen_at, started_at, 0) DESC LIMIT 1",
            )
            .get(id);
          if (typeof inc?.pid === "number") pid = inc.pid;
        }
        if (tableExists(ledgerDb, "session_hosts")) {
          hostRow = ledgerDb
            .query<{ app: string; session_id: string | null; tty: string | null }, [string]>(
              "SELECT app, session_id, tty FROM session_hosts WHERE stable_id=?",
            )
            .get(id);
        }
        if (!hostRow && tableExists(ledgerDb, "attachments")) {
          attachRow = ledgerDb
            .query<{ platform: string; binding: string }, [string]>(
              "SELECT platform, binding FROM attachments WHERE stable_id=? AND valid=1 ORDER BY observed_at DESC LIMIT 1",
            )
            .get(id);
        }
      } catch (err) {
        return { ok: false, opened: false, stableId: id, error: err instanceof Error ? err.message : "ledger_read_failed" };
      } finally {
        try { ledgerDb?.close(); } catch {}
      }
    }

    // Merge conversation session_reference fallback from Control DB
    if (tableExists(db, "conversations")) {
      const convRows = db
        .query<{ session_reference: string | null; cwd: string | null }, []>(
          "SELECT session_reference, cwd FROM conversations WHERE session_reference IS NOT NULL ORDER BY created_at DESC LIMIT 80",
        )
        .all();
      for (const row of convRows) {
        const ref = parseJsonSafe<{
          runtimeKind?: string;
          sessionId?: string;
          cwd?: string;
          sessionFile?: string;
          pid?: number;
          pgid?: number;
        }>(row.session_reference);
        if (ref?.sessionId === id || ref?.sessionId === rawSessionId) {
          runtime = runtime || ref.runtimeKind || "pi";
          rawSessionId = rawSessionId || ref.sessionId;
          cwd = cwd || ref.cwd || row.cwd || undefined;
          sessionFile = sessionFile || ref.sessionFile;
          if (typeof ref.pid === "number" && !pid) pid = ref.pid;
          if (typeof ref.pgid === "number" && !pgid) pgid = ref.pgid;
          break;
        }
      }
    }

    return resolveAndExecuteSessionJump(
      {
        stableId: id,
        rawSessionId: rawSessionId || extractRawSessionId(id),
        runtime,
        cwd,
        sessionFile,
        pid,
        pgid,
        state,
        host: sessionHost,
        hostBinding: hostRow
          ? { platform: hostRow.app.toLowerCase(), binding: hostRow.session_id || hostRow.tty || "", tty: hostRow.tty }
          : null,
        attachBinding: attachRow
          ? { platform: attachRow.platform.toLowerCase(), binding: attachRow.binding }
          : null,
      },
      options,
      jumpExecutor,
    );
  }

  return { listWorkspaces, listSessions, jumpToSession };
}

export function collectExecutionFabricSnapshot(
  ports: {
    readonly harnessPort: AgentHarnessPort;
    readonly modelRoutingPort: ModelRoutingPort;
    readonly workspacePort: LocalWorkspacePort;
  },
  nowIso = () => new Date().toISOString(),
): ExecutionFabricSnapshot {
  return {
    harnesses: ports.harnessPort.listHarnesses(),
    modelRouting: ports.modelRoutingPort.getRoutingSnapshot(),
    workspaces: ports.workspacePort.listWorkspaces(),
    liveSessions: ports.workspacePort.listSessions({ limit: 25 }),
    collectedAt: nowIso(),
  };
}

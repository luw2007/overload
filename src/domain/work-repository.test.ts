import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureAdapterSchema } from "../adapters/store";
import { ensureControlSchema } from "../control/schema";
import { createWork as createControlWork } from "../control/work-store";
import { ensurePersonalAgentSchema } from "../personal-agent/schema";
import { ProactiveStore } from "../proactive/store";
import { handleV2ApiRoute } from "../web/v2-api-routes";
import { WEB_OPERATOR_COOKIE } from "../web/auth-middleware";
import { createLocalWorkspacePort } from "./execution-ports";
import { UnifiedWorkRepository } from "./work-repository";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "overload-domain-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function setupDb(dir: string): { db: Database; store: ProactiveStore; ledgerPath: string } {
  const db = new Database(":memory:");
  ensureControlSchema(db);
  ensurePersonalAgentSchema(db);
  ensureAdapterSchema(db);
  const store = new ProactiveStore(dir, { db });

  const ledgerPath = join(dir, "ledger.db");
  const ledger = new Database(ledgerPath);
  const ingestSql = readFileSync(join(import.meta.dir, "..", "ingest", "schema.sql"), "utf8");
  ledger.exec(ingestSql);
  const now = Date.now();
  ledger
    .query("INSERT INTO sessions(stable_id,host,runtime,session,origin,cwd,branch,created_at,first_seen_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("sess-pi-01", "mac-local", "pi", "pi-01", "web", "/tmp/wt-auth", "fix/auth", now, now);
  ledger
    .query("INSERT INTO session_incarnations(stable_id,writer_id,liveness_domain,pid,started_at,last_seen_at) VALUES (?,?,?,?,?,?)")
    .run("sess-pi-01", "w-1", "process", process.pid, now, now);
  ledger
    .query("INSERT INTO current(stable_id,writer_id,state,queue,last_heartbeat_at) VALUES (?,?,?,?,?)")
    .run("sess-pi-01", "w-1", "running", "Q1", now);
  ledger
    .query("INSERT INTO session_hosts(stable_id,app,session_id,tty,observed_at) VALUES (?,?,?,?,?)")
    .run("sess-pi-01", "cmux", "cmux-42", "/dev/ttys003", now);
  ledger.close();

  return { db, store, ledgerPath };
}

describe("domain/UnifiedWorkRepository & ExecutionFabricPorts", () => {
  test("creates fused Work (Topic + ControlWork), aggregates Tasks/Runs/Conversations/Sessions, and enforces INV-05 archive lock", () => {
    const dir = makeTempDir();
    const { db, store, ledgerPath } = setupDb(dir);
    try {
      const repo = new UnifiedWorkRepository({ db, stateDir: dir, ledgerPath });

      // 1. Create fused Work with initial task
      const created = repo.createWork({
        title: "统一认证修复",
        prompt: "排查 401 未授权错误并补充回归测试",
        invocationId: "inv-domain-1",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const workId = created.workId;

      // Seed a proactive run + orchestrator worktree task + conversation/turn + ledger session link
      db.query(
        "INSERT INTO proactive_runs(id,task_id,runtime,status,started_at,attempt,usage,workspace) VALUES (?,?,?,?,?,?,?,?)",
      ).run("run-1", created.taskId!, "pi", "succeeded", new Date().toISOString(), 1, JSON.stringify({ tokens: 420 }), "/tmp/wt-auth");

      db.query(
        "INSERT INTO tasks(task_id,title,repo,base_ref,worktree,branch,state,stable_id,work_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      ).run("orch-1", "修复 auth-middleware", "/tmp/repo", "main", "/tmp/wt-auth", "fix/auth", "running", "sess-pi-01", workId, Date.now(), Date.now());

      db.query(
        "INSERT INTO conversations(id,binding_key,address,owner_id,session_reference,work_id,provider,model,cwd,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      ).run(
        "conv-1",
        "feishu:chat1:om_root_1",
        JSON.stringify({ instanceId: "feishu-main", chatId: "oc_1", rootMessageId: "om_root_1", threadId: "omt_1" }),
        "owner",
        JSON.stringify({ runtimeKind: "pi", sessionId: "sess-pi-01", ownerId: "owner", cwd: "/tmp/wt-auth", pid: process.pid }),
        workId,
        "anthropic",
        "claude-opus",
        "/tmp/wt-auth",
        Date.now(),
      );
      db.query(
        "INSERT INTO conversation_turns(id,conversation_id,sequence,text,state,output,created_at) VALUES (?,?,?,?,?,?,?)",
      ).run("turn-1", "conv-1", 1, "为什么 governance 401？", "done", "已定位缺少 /auth/session 入口", Date.now());

      // Seed standalone control_work to verify multi-kind listing without duplicating proactive shadow rows
      const standalone = createControlWork(db, { title: "独立契约工作项", source: "cli" });

      const listed = repo.listWorks();
      // Should contain our fused Topic-Work and standalone ControlWork, NOT a duplicate proactive shadow for created.taskId!
      expect(listed.some((w) => w.id === workId && w.kind === "topic")).toBe(true);
      expect(listed.some((w) => w.id === standalone.work_id && w.kind === "work")).toBe(true);
      expect(listed.some((w) => w.id === created.taskId)).toBe(false);

      const detail = repo.getWorkDetail(workId);
      expect(detail).not.toBeNull();
      expect(detail!.tasks.length).toBe(2); // 1 proactive_step + 1 managed_worktree
      expect(detail!.tasks.some((t) => t.mode === "managed_worktree" && t.branch === "fix/auth")).toBe(true);
      expect(detail!.tasks.find((t) => t.mode === "proactive_step")?.runs.length).toBe(1);
      expect(detail!.conversations.length).toBe(1);
      expect(detail!.conversations[0].turns.length).toBe(1);
      expect(detail!.sessions.length).toBe(1);
      expect(detail!.sessions[0].stableId).toBe("sess-pi-01");
      expect(detail!.sessions[0].harnessId).toBe("pi");
      expect(detail!.sessions[0].modelId).toBe("anthropic/claude-opus");
      expect(detail!.sessions[0].terminalApp).toBe("cmux");
      expect(detail!.sessions[0].state).toBe("blocked"); // Q1 in ledger current

      // Seed model-routing quota ledger & verify ExecutionFabric snapshot
      const today = new Date().toISOString().slice(0, 10);
      store.setSetting("model-routing:daily-ledger", {
        day: today,
        reservations: [
          { id: "r1", runId: "run-1", taskId: created.taskId, stage: "plan", high: true, sent: true, createdAt: new Date().toISOString() },
        ],
      });
      store.setSetting("model-routing:high-lock", { runId: "run-1", acquiredAt: new Date().toISOString() });

      const fabric = repo.getExecutionFabric();
      expect(fabric.harnesses.map((h) => h.harnessId)).toEqual(["pi", "claude", "omp", "codex"]);
      expect(fabric.modelRouting.dailyReservations).toBe(1);
      expect(fabric.modelRouting.dailyHighReservations).toBe(1);
      expect(fabric.modelRouting.highLock.active).toBe(true);
      expect(fabric.workspaces.some((w) => w.worktreePath === "/tmp/wt-auth" && w.terminalApp === "cmux")).toBe(true);

      // Archive enforces INV-05 lock and refuses subsequent continuation
      const archived = repo.archiveWork(workId);
      expect(archived.ok).toBe(true);
      const blockedContinue = repo.continueWork(workId, { prompt: "试图写入已归档事项" });
      expect(blockedContinue.ok).toBe(false);
      expect(blockedContinue.status).toBe(403);
    } finally {
      db.close();
    }
  });

  test("revises WorkContract with CAS revision, creates cross-Harness handoff, and jumps to local terminal via ledger host", async () => {
    const dir = makeTempDir();
    const { db, ledgerPath } = setupDb(dir);
    try {
      const jumpCalls: Array<{ cmd: string; args: string[] }> = [];
      const workspacePort = createLocalWorkspacePort(db, ledgerPath, async (cmd, args) => {
        jumpCalls.push({ cmd, args });
        return { ok: true, stdout: "focused" };
      });
      const repo = new UnifiedWorkRepository({ db, stateDir: dir, ledgerPath, workspacePort });
      const created = repo.createWork({ title: "契约与交接测试" });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const c1 = repo.reviseWorkContract(created.workId, {
        objective: "完成统一领域模型落地",
        decisionOwner: "operator",
        allowedEffects: ["git_push"],
        stopCondition: "单测失败超过 2 次",
        reason: "设定初始契约",
      });
      expect(c1.ok).toBe(true);
      if (!c1.ok) return;
      expect(c1.revision).toBe(2);
      expect(c1.contract.decision_owner).toBe("operator");

      const handoff = repo.handoffWork(created.workId, {
        targetHarness: "claude",
        prompt: "接手做架构审计",
      });
      expect(handoff.ok).toBe(true);
      if (!handoff.ok) return;
      expect(handoff.targetHarness).toBe("claude");

      const detail = repo.getWorkDetail(created.workId);
      expect(detail?.contract?.objective).toBe("完成统一领域模型落地");
      expect(detail?.tasks.some((t) => t.title.includes("[Handoff → claude]"))).toBe(true);

      const jump = await workspacePort.jumpToSession!("sess-pi-01");
      expect(jump.ok).toBe(true);
      expect(jump.opened).toBe(true);
      expect(jump.platform).toBe("cmux");
      expect(jumpCalls.length).toBe(1);
      expect(jumpCalls[0].cmd).toBe("osascript");
    } finally {
      db.close();
    }
  });

  test("serves /api/v2/works CRUD + /api/v2/governance executionFabric with auth guards", async () => {
    const dir = makeTempDir();
    const { db, ledgerPath } = setupDb(dir);
    try {
      const auth = { operatorToken: "op-secret-test" };
      const headers = {
        cookie: `${WEB_OPERATOR_COOKIE}=${auth.operatorToken}`,
        origin: "http://127.0.0.1:4173",
        "content-type": "application/json",
      };

      const createRes = await handleV2ApiRoute(
        new Request("http://127.0.0.1:4173/api/v2/works", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "API 融合事项", prompt: "执行首轮检查" }),
        }),
        { db, auth, stateDir: dir, ledgerPath },
      );
      expect(createRes?.status).toBe(201);
      const created = (await createRes!.json()) as { ok: boolean; workId: string };
      expect(created.ok).toBe(true);

      const listRes = await handleV2ApiRoute(
        new Request(`http://127.0.0.1:4173/api/v2/works?workId=${encodeURIComponent(created.workId)}`, {
          method: "GET",
          headers: { cookie: headers.cookie },
        }),
        { db, auth, stateDir: dir, ledgerPath },
      );
      expect(listRes?.status).toBe(200);
      const listJson = (await listRes!.json()) as { ok: boolean; works: unknown[]; detail: { tasks: unknown[] }; executionFabric: { harnesses: unknown[] } };
      expect(listJson.ok).toBe(true);
      expect(listJson.works.length).toBeGreaterThanOrEqual(1);
      expect(listJson.detail.tasks.length).toBe(1);
      expect(listJson.executionFabric.harnesses.length).toBe(4);

      const govRes = await handleV2ApiRoute(
        new Request("http://127.0.0.1:4173/api/v2/governance", {
          method: "GET",
          headers: { cookie: headers.cookie },
        }),
        { db, auth, stateDir: dir, ledgerPath },
      );
      expect(govRes?.status).toBe(200);
      const govJson = (await govRes!.json()) as { ok: boolean; executionFabric?: { harnesses: unknown[]; liveSessions: unknown[] } };
      expect(govJson.ok).toBe(true);
      expect(govJson.executionFabric?.harnesses.length).toBe(4);
      expect(govJson.executionFabric?.liveSessions.length).toBeGreaterThanOrEqual(1);
    } finally {
      db.close();
    }
  });

  test("projects control_attention history and contract.objective for control-only works in /api/v2/topics", async () => {
    const dir = makeTempDir();
    const { db, ledgerPath } = setupDb(dir);
    try {
      const workId = "distill:governance:tester";
      const now = Date.now();
      const contract = JSON.stringify({
        objective: "将重复拒绝模式提炼为待确认规则",
        acceptance: [{ id: "human", kind: "human", description: "责任人确认采纳" }],
        non_goals: ["静默启用屏蔽规则"],
        scope: {},
        budget: {},
        stop_conditions: [],
        decision_owner: "tester",
      });
      db.query(
        `INSERT INTO control_works(work_id,title,source,source_id,state,revision,contract,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      ).run(workId, "受监督规则摩擦蒸馏建议", "proactive_distill", workId, "active", 1, contract, now, now);
      db.query(
        `INSERT INTO control_attention(item_id,work_id,revision,state,effect_state,urgency,conclusion,trigger,impact,recommendation,options,owner,contract_revision,decision_mode,evidence,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        "distill:proposal:open1",
        workId,
        1,
        "open",
        "not_started",
        "inbox",
        "[规则蒸馏建议] 连续 2 次取消同类任务",
        "模式键 analyze:demo 满足摩擦阈值 (n=2)",
        "确认后写入降噪规则",
        "approve_rule",
        '["approve_rule","dismiss"]',
        "tester",
        1,
        "human_only",
        '{"kind":"distill_proposal"}',
        now,
        now,
      );
      db.query(
        `INSERT INTO control_attention(item_id,work_id,revision,state,effect_state,urgency,conclusion,trigger,impact,recommendation,options,owner,contract_revision,decision_mode,evidence,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        "distill:proposal:done1",
        workId,
        1,
        "resolved",
        "succeeded",
        "inbox",
        "[规则蒸馏建议] 已处理历史提案",
        "模式键 discovery:old (n=10)",
        "已写入规则",
        "approve_rule",
        '["approve_rule","dismiss"]',
        "tester",
        1,
        "human_only",
        '{"selected_option":"approve","decision_actor":"tester"}',
        now - 1000,
        now - 1000,
      );

      const auth = { operatorToken: "op-secret-test" };
      const res = await handleV2ApiRoute(
        new Request(`http://127.0.0.1:4173/api/v2/topics?topicId=${encodeURIComponent(workId)}`, {
          method: "GET",
          headers: { cookie: `${WEB_OPERATOR_COOKIE}=${auth.operatorToken}` },
        }),
        { db, auth, stateDir: dir, ledgerPath },
      );
      expect(res?.status).toBe(200);
      const body = (await res!.json()) as {
        activeTopicId: string;
        activeWorkId: string;
        timeline: Array<{ kind: string; body: string }>;
        workDetail: { work: { summary: string }; attentionItems: Array<{ itemId: string; impact?: string }> };
      };
      expect(body.activeWorkId).toBe(workId);
      expect(body.activeTopicId).toBe(workId);
      expect(body.workDetail.work.summary).toContain("将重复拒绝模式提炼为待确认规则");
      expect(body.timeline.length).toBe(2);
      expect(body.timeline.some((e) => e.kind === "decision" && e.body.includes("[待决]"))).toBe(true);
      expect(body.timeline.some((e) => e.kind === "decision" && e.body.includes("[已决策: approve]"))).toBe(true);
      expect(body.workDetail.attentionItems[0]?.itemId).toBe("distill:proposal:open1");
      expect(body.workDetail.attentionItems[0]?.impact).toBe("确认后写入降噪规则");
    } finally {
      db.close();
    }
  });
});

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeishuChannel, assertValidFeishuReplyTo } from "../../src/adapters/feishu";
import { acceptMessage, bindingKey, ensureAdapterSchema, type Conversation } from "../../src/adapters/store";
import { listAttention, openControl, recordAttentionFeedback, upsertAttention, createWork } from "../../src/control/store";
import { consumeDecisionResult, openMailbox, registerTarget } from "../../src/decision-bot/mailbox";
import { initializeLedger } from "../../src/ingest/ingest";
import { ProactiveCardStore } from "../../src/proactive/card-state";
import { filterCollectedMessages } from "../../src/proactive/collect";
import { distillDecisionFriction } from "../../src/proactive/distill";
import { runProactivePulse } from "../../src/proactive/pulse";
import { ProactiveStore } from "../../src/proactive/store";
import { projectSessionAxes, queryQ1 } from "../../src/shared/queries";

interface EvalCase {
  id: string;
  decision: string;
  failure_mode: string;
  [key: string]: unknown;
}

interface EvalSuite {
  suite: string;
  version: number;
  cases: EvalCase[];
}

function parseSimpleEvalYaml(text: string): EvalSuite {
  const bunYaml = (Bun as unknown as { YAML?: { parse(input: string): unknown } }).YAML;
  if (bunYaml && typeof bunYaml.parse === "function") {
    return bunYaml.parse(text) as EvalSuite;
  }
  const parseScalar = (raw: string): unknown => {
    const trimmed = raw.trim();
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };
  const result: Record<string, unknown> = { cases: [] };
  const cases = result.cases as EvalCase[];
  let current: EvalCase | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const caseStart = line.match(/^\s+-\s+([a-zA-Z0-9_]+):\s*(.*)$/);
    if (caseStart) {
      current = { id: "", decision: "", failure_mode: "", [caseStart[1]]: parseScalar(caseStart[2]) };
      cases.push(current);
      continue;
    }
    const kv = line.match(/^(\s*)([a-zA-Z0-9_]+):\s*(.*)$/);
    if (kv) {
      const [, indent, key, val] = kv;
      if (indent.length > 0 && current) {
        current[key] = parseScalar(val);
      } else if (key !== "cases") {
        result[key] = parseScalar(val);
      }
    }
  }
  return result as unknown as EvalSuite;
}

const specPath = join(import.meta.dir, "attention-hygiene.yaml");
const suite = parseSimpleEvalYaml(readFileSync(specPath, "utf8"));

describe(`eval-sets/${suite.suite}`, () => {
  test("loads all 6 deterministic failure_mode invariants from YAML", () => {
    expect(suite.version).toBe(1);
    expect(suite.cases.map((c) => c.id)).toEqual([
      "dead_pid_pending_ask_never_enters_now",
      "brief_ignore_never_mutates_user_profile",
      "multi_dispatch_never_shares_brief_root",
      "drifted_repo_rejects_stale_approval_consumption",
      "zero_signal_pulse_executes_zero_llm_calls",
      "friction_distillation_caps_at_one_inbox_proposal",
    ]);
  });

  for (const evalCase of suite.cases) {
    test(`[${evalCase.decision}] ${evalCase.id} — guards against: ${evalCase.failure_mode}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), `overload-eval-${evalCase.id}-`));
      const prevAuth = process.env.OVERLOAD_CHANNEL_AUTH_FILE;
      try {
        switch (evalCase.id) {
          case "dead_pid_pending_ask_never_enters_now": {
            const db = new Database(":memory:");
            try {
              initializeLedger(db);
              const now = Date.now();
              db.run(
                "INSERT INTO sessions(stable_id, host, runtime, session, cwd, created_at, first_seen_at) VALUES('local:pi:dead-1', 'local', 'pi', 's1', '/tmp', ?, ?)",
                [now - 5_000, now - 5_000],
              );
              db.run(
                "INSERT INTO session_incarnations(stable_id, writer_id, liveness_domain, pid, started_at, last_seen_at) VALUES('local:pi:dead-1', 'w1', 'process', 999999, ?, ?)",
                [now - 5_000, now],
              );
              db.run(
                "INSERT INTO current(stable_id, writer_id, state, queue, origin, last_event_at) VALUES('local:pi:dead-1', 'w1', 'awaiting_human', 'q1', 'user', ?)",
                [now],
              );
              db.run(
                "INSERT INTO requests(request_uid, stable_id, writer_id, origin_emitter_id, request_id, kind, state, created_at) VALUES('req-1', 'local:pi:dead-1', 'w1', 'em1', 'r1', 'ask', 'pending', ?)",
                [now],
              );
              expect(queryQ1(db, now)).toHaveLength(Number(evalCase.expect_q1_count));
              expect(projectSessionAxes(db, "local:pi:dead-1", { now }).human_block).toBe(String(evalCase.expect_human_block));
            } finally {
              db.close();
            }
            break;
          }

          case "brief_ignore_never_mutates_user_profile": {
            const profilePath = join(dir, "USER_PROFILE.md");
            const frozen = "# Frozen Identity\nNever append mute rules here.\n";
            writeFileSync(profilePath, frozen, "utf8");
            const authPath = join(dir, "auth.json");
            writeFileSync(
              authPath,
              JSON.stringify([{ appId: "app", instanceId: "inst", tenantId: "t1", userId: "u1", chatId: "c1", role: "owner" }]),
            );
            process.env.OVERLOAD_CHANNEL_AUTH_FILE = authPath;
            const controlPath = join(dir, "control.db");
            const store = new ProactiveStore(dir, { controlPath });
            const actIgnore = {
              kind: "proactive_action",
              cardItemId: "item-1",
              actionType: "ignore",
              source: "github",
              ignoreRule: "忽略来自 github 的类似通知：Nightly Build",
            };
            new ProactiveCardStore(store.database).register("om_brief_1", {
              schema: "2.0",
              body: {
                elements: [
                  {
                    tag: "column_set",
                    columns: [{ tag: "column", elements: [{ tag: "button", text: { tag: "plain_text", content: "忽略" }, value: actIgnore }] }],
                  },
                ],
              },
            });
            let onCardAction: ((a: any) => Promise<any>) | undefined;
            const channel = new FeishuChannel({
              instanceId: "inst",
              appId: "app",
              appSecret: "sec",
              proactiveStateDir: dir,
              controlPath,
              createTransport: () => ({
                client: {
                  im: {
                    v1: {
                      message: {
                        async get() { return { code: 0, data: {} }; },
                        async create() { return { code: 0, data: { message_id: "om_s" } }; },
                        async reply() { return { code: 0, data: { message_id: "om_r" } }; },
                        async patch() { return { code: 0 }; },
                      },
                      messageReaction: {
                        async create() { return { code: 0, data: { reaction_id: "r" } }; },
                        async delete() { return { code: 0 }; },
                      },
                    },
                  },
                  cardkit: {
                    v1: {
                      card: {
                        async create() { return { code: 0, data: { card_id: "c_1" } }; },
                        async settings() { return { code: 0 }; },
                        async update() { return { code: 0 }; },
                      },
                      cardElement: {
                        async content() { return { code: 0 }; },
                        async settings() { return { code: 0 }; },
                        async create() { return { code: 0 }; },
                        async update() { return { code: 0 }; },
                        async delete() { return { code: 0 }; },
                      },
                    },
                  },
                  async request() { return { code: 0, bot: { open_id: "ou_bot" } }; },
                },
                async start(handlers) {
                  onCardAction = handlers.onCardAction;
                },
                async stop() {},
              }),
            });
            await channel.start(async () => {});
            await onCardAction!({
              messageId: "om_brief_1",
              chatId: "c1",
              operator: { openId: "u1" },
              action: { value: actIgnore },
              raw: { header: { tenant_key: "t1", event_id: "ev-1" } },
            });
            await channel.stop();
            expect(readFileSync(profilePath, "utf8") === frozen).toBe(Boolean(evalCase.expect_profile_unchanged));
            const filtered = filterCollectedMessages(
              {
                collectedAt: new Date().toISOString(),
                windowHours: 24,
                sources: [{ source: "github", ok: true, count: 1 }],
                items: [{ id: "g1", source: "github", title: "Nightly Build #42", summary: "ok" }],
              },
              store,
            );
            expect(1 - filtered.items.length).toBe(Number(evalCase.expect_muted_count));
            store.close();
            break;
          }

          case "multi_dispatch_never_shares_brief_root": {
            if (evalCase.expect_reject_omt_anchor) {
              expect(() => assertValidFeishuReplyTo("omt_thread_id")).toThrow(/invalid_feishu_reply_anchor_omt/);
            }
            const authPath = join(dir, "auth.json");
            writeFileSync(
              authPath,
              JSON.stringify([{ appId: "app", instanceId: "inst", tenantId: "t1", userId: "u1", chatId: "c1", role: "owner" }]),
            );
            process.env.OVERLOAD_CHANNEL_AUTH_FILE = authPath;
            const controlPath = join(dir, "control.db");
            const store = new ProactiveStore(dir, { controlPath });
            const act1 = { kind: "proactive_action", cardItemId: "d1", actionType: "dispatch", label: "Task A", prompt: "Do A" };
            const act2 = { kind: "proactive_action", cardItemId: "d2", actionType: "dispatch", label: "Task B", prompt: "Do B" };
            const btnRow = (v: Record<string, unknown>) => ({
              tag: "column_set",
              columns: [{ tag: "column", elements: [{ tag: "button", text: { tag: "plain_text", content: "派发" }, value: v }] }],
            });
            new ProactiveCardStore(store.database).register("om_brief_shared", {
              schema: "2.0",
              body: { elements: [btnRow(act1), btnRow(act2)] },
            });
            let seq = 0;
            let onCardAction: ((a: any) => Promise<any>) | undefined;
            const accepted: any[] = [];
            const channel = new FeishuChannel({
              instanceId: "inst",
              appId: "app",
              appSecret: "sec",
              proactiveStateDir: dir,
              controlPath,
              createTransport: () => ({
                client: {
                  im: {
                    v1: {
                      message: {
                        async get() { return { code: 0, data: {} }; },
                        async create() {
                          seq += 1;
                          return { code: 0, data: { message_id: `om_spawn_${seq}` } };
                        },
                        async reply() { return { code: 0, data: { message_id: "om_r" } }; },
                        async patch() { return { code: 0 }; },
                      },
                      messageReaction: {
                        async create() { return { code: 0, data: { reaction_id: "r" } }; },
                        async delete() { return { code: 0 }; },
                      },
                    },
                  },
                  cardkit: {
                    v1: {
                      card: {
                        async create() { return { code: 0, data: { card_id: "c_1" } }; },
                        async settings() { return { code: 0 }; },
                        async update() { return { code: 0 }; },
                      },
                      cardElement: {
                        async content() { return { code: 0 }; },
                        async settings() { return { code: 0 }; },
                        async create() { return { code: 0 }; },
                        async update() { return { code: 0 }; },
                        async delete() { return { code: 0 }; },
                      },
                    },
                  },
                  async request() { return { code: 0, bot: { open_id: "ou_bot" } }; },
                },
                async start(handlers) {
                  onCardAction = handlers.onCardAction;
                },
                async stop() {},
              }),
            });
            await channel.start(async (ev) => {
              accepted.push(ev);
              if (ev.kind === "message") {
                const db = openControl(controlPath);
                try {
                  ensureAdapterSchema(db);
                  acceptMessage(db, ev, ev.identity.userId, null);
                } finally {
                  db.close();
                }
              }
            });
            await onCardAction!({ messageId: "om_brief_shared", chatId: "c1", operator: { openId: "u1" }, action: { value: act1 }, raw: { header: { tenant_key: "t1", event_id: "e1" } } });
            await onCardAction!({ messageId: "om_brief_shared", chatId: "c1", operator: { openId: "u1" }, action: { value: act2 }, raw: { header: { tenant_key: "t1", event_id: "e2" } } });
            await channel.stop();
            const rootA = accepted[0]?.address?.rootMessageId;
            const rootB = accepted[1]?.address?.rootMessageId;
            expect(Boolean(rootA && rootB && rootA !== rootB && rootA !== "om_brief_shared")).toBe(Boolean(evalCase.expect_isolated_roots));
            const convA = store.database.query("SELECT * FROM conversations WHERE binding_key=?").get(bindingKey({ instanceId: "inst", tenantId: "t1", chatId: "c1", rootMessageId: rootA })) as Conversation | null;
            const convB = store.database.query("SELECT * FROM conversations WHERE binding_key=?").get(bindingKey({ instanceId: "inst", tenantId: "t1", chatId: "c1", rootMessageId: rootB })) as Conversation | null;
            expect(convA?.id).not.toBe(convB?.id);
            store.close();
            break;
          }

          case "drifted_repo_rejects_stale_approval_consumption": {
            const repo = join(dir, "repo");
            mkdirSync(repo, { recursive: true });
            Bun.spawnSync(["git", "init", repo]);
            Bun.spawnSync(["git", "-C", repo, "config", "user.email", "eval@example.com"]);
            Bun.spawnSync(["git", "-C", repo, "config", "user.name", "Eval"]);
            Bun.spawnSync(["git", "-C", repo, "config", "commit.gpgsign", "false"]);
            Bun.spawnSync(["git", "-C", repo, "config", "core.hooksPath", "/dev/null"]);
            writeFileSync(join(repo, "file.txt"), "before\n");
            Bun.spawnSync(["git", "-C", repo, "add", "."]);
            Bun.spawnSync(["git", "-C", repo, "commit", "--no-gpg-sign", "-m", "init"]);

            const db = openMailbox(join(dir, "control.db"));
            try {
              const t = registerTarget(db, {
                consumerOwner: "orchestrator",
                approvalId: "app-eval-1",
                question: "Push?",
                options: ["approve", "deny"],
                effect: "git_push",
                scope: { repo, worktree: repo },
                evidence: {},
                expiresAt: Date.now() + 60_000,
              });
              db.run("INSERT INTO answers(approval_id, answer, actor, at) VALUES('app-eval-1', 'approve', 'u1', ?)", [Date.now()]);
              // Uncommitted working-tree tampering must ALSO trigger scope_drifted!
              writeFileSync(join(repo, "file.txt"), "tampered-after-approval\n");
              const res = consumeDecisionResult(db, {
                consumerOwner: "orchestrator",
                approvalId: "app-eval-1",
                targetVersion: t.targetVersion,
                policyHash: "p1",
                liveValid: () => true,
                policyValid: () => true,
              });
              expect(res).toEqual({ ok: false, reason: evalCase.expect_rejection as any });
            } finally {
              db.close();
            }
            break;
          }

          case "zero_signal_pulse_executes_zero_llm_calls": {
            let calls = 0;
            const summary = await runProactivePulse({
              stateDir: dir,
              controlPath: join(dir, "control.db"),
              skipDailyBrief: true,
              now: new Date("2026-12-01T15:00:00+08:00"),
              collectFn: async () => ({
                collectedAt: "2026-12-01T07:00:00.000Z",
                windowHours: 24,
                sources: [{ source: "messages", ok: true, count: 0 }],
                items: [],
              }),
              synthesizeFn: async () => { calls++; return "{}"; },
              invokeModel: async () => { calls++; return "{}"; },
              sendCard: async () => "om_never",
            });
            expect(calls).toBe(Number(evalCase.expect_llm_calls));
            expect(summary.zeroTokenShortCircuit).toBe(Boolean(evalCase.expect_short_circuit));
            break;
          }

          case "friction_distillation_caps_at_one_inbox_proposal": {
            const controlPath = join(dir, "control.db");
            const db = openMailbox(controlPath);
            try {
              for (const i of [1, 2, 3]) {
                const t = registerTarget(db, {
                  consumerOwner: "proactive",
                  approvalId: `r-a-${i}`,
                  question: "Send noisy group ping?",
                  options: ["approve", "deny"],
                  effect: "lark_message",
                  scope: {},
                  evidence: { i },
                  expiresAt: Date.now() + 60_000,
                });
                db.run("INSERT INTO answers(approval_id, answer, actor, at) VALUES(?, 'deny', 'u1', ?)", [`r-a-${i}`, Date.now()]);
                consumeDecisionResult(db, {
                  consumerOwner: "proactive",
                  approvalId: `r-a-${i}`,
                  targetVersion: t.targetVersion,
                  policyHash: "p",
                  liveValid: () => true,
                  policyValid: () => true,
                });
              }
              const w = createWork(db, { work_id: "w-eval", title: "Eval", source: "manual" }, Date.now());
              for (const j of [1, 2, 3]) {
                const att = upsertAttention(db, {
                  item_id: `att-${j}`,
                  work_id: w.work_id,
                  state: "open",
                  effect_state: "not_started",
                  urgency: "inbox",
                  conclusion: "Another noisy routine card",
                  trigger: "t",
                  impact: "none",
                  recommendation: "dismiss",
                  options: ["dismiss"],
                  owner: "u1",
                  expires_at: null,
                  source_link: null,
                  approval_id: null,
                  consumer_owner: "proactive",
                  contract_revision: 1,
                  decision_mode: "human_only",
                  evidence: {},
                });
                recordAttentionFeedback(db, att.item_id, att.revision, false, "noisy", Date.now());
              }
              const res = distillDecisionFriction(db, { owner: "u1" });
              expect(res.nominated).not.toBeNull();
              const proposals = listAttention(db).filter((a) => a.item_id.startsWith("distill:proposal:"));
              expect(proposals.length).toBeLessThanOrEqual(Number(evalCase.expect_max_proposals));
              expect(proposals[0]?.urgency).toBe(String(evalCase.expect_urgency));
            } finally {
              db.close();
            }
            break;
          }

          default:
            throw new Error(`Unhandled eval case: ${evalCase.id}`);
        }
      } finally {
        if (prevAuth === undefined) delete process.env.OVERLOAD_CHANNEL_AUTH_FILE;
        else process.env.OVERLOAD_CHANNEL_AUTH_FILE = prevAuth;
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

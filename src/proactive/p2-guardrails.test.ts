import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordAttentionResolution } from "../control/attention-effects";
import { createWork, ensureControlSchema, upsertAttention } from "../control/store";
import { archiveUnifiedWork } from "../domain/work-mutations";
import { UnifiedWorkRepository } from "../domain/work-repository";
import {
  markMemoryDocVerified,
  patchMemoryDoc,
  PersonalMemoryStore,
} from "../personal-agent/memory";
import { ensurePersonalAgentSchema } from "../personal-agent/schema";
import {
  assertReadOnlyMcpToolName,
  isWeakSignalId,
  normalizePluginCollectorItem,
  validateReadOnlyCollectorCommand,
} from "../plugins/collector-guard";
import { validatePluginManifest } from "../plugins/registry";
import type { CollectedSignals } from "./collect";
import {
  applyPreAdmissionTriage,
  getSignalCursor,
  ingestSignalsToStore,
  PRE_ADMISSION_HELD_SETTING_KEY,
} from "./pre-admission";
import {
  hasPrivateLineMarker,
  sanitizeOutboundCardPayload,
  stripPrivateLinesForOutbound,
  stripPrivateLinesOrThrow,
} from "./privacy-strip";
import { WEB_OPERATOR_COOKIE } from "../web/auth-middleware";
import { handleV2ApiRoute, type V2ApiRouteContext } from "../web/v2-api-routes";
import { ProactiveScheduler } from "./scheduler";
import { loadProactiveConfig } from "./types";
import { ProactiveStore } from "./store";

function withTempStateDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "overload-p2-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("P2-1: pre-admission held backpressure & source_stale preservation", () => {
  test("timeout without fallback holds transparently without hidden rows or cursor advance", async () => {
    await withTempStateDir(async (dir) => {
      const store = new ProactiveStore(dir);
      try {
        const signals: CollectedSignals = {
          collectedAt: "2026-12-10T12:00:00.000Z",
          windowHours: 24,
          sources: [{ source: "messages", ok: true, count: 1 }],
          items: [
            {
              id: "msg-1",
              source: "messages",
              title: "Pending triage item",
              summary: "Needs classifier",
              urgent: true,
            },
          ],
        };

        const triaged = await applyPreAdmissionTriage(
          signals,
          {
            timeoutMs: 60,
            fallbackOnFailure: "hold",
            classify: async (_item, sig) =>
              new Promise((resolve) => {
                const t = setTimeout(() => resolve({ decision: "admit" }), 500);
                sig.addEventListener("abort", () => clearTimeout(t));
              }),
          },
          store,
        );

        expect(triaged.heldCount).toBe(1);
        expect(triaged.admitted).toHaveLength(0);
        expect(triaged.heldReason).toContain("triage_timeout");
        expect(triaged.signals.items).toHaveLength(0);
        expect(triaged.signals.sources[0]?.heldCount).toBe(1);

        const heldSetting = store.getSetting<{ heldCount: number; heldReason?: string }>(
          PRE_ADMISSION_HELD_SETTING_KEY,
        );
        expect(heldSetting?.heldCount).toBe(1);

        const ingested = ingestSignalsToStore(triaged.signals, store);
        expect(ingested.inserted).toBe(0);
        expect(getSignalCursor(store.database, "messages")).toBeUndefined();
      } finally {
        store.close();
      }
    });
  });

  test("fallback downgrade_inbox admits as non-urgent; unreachable source marks sourceStale preserving lastSuccessAt", async () => {
    await withTempStateDir(async (dir) => {
      const store = new ProactiveStore(dir);
      try {
        const first: CollectedSignals = {
          collectedAt: "2026-12-10T11:00:00.000Z",
          windowHours: 24,
          sources: [{ source: "github", ok: true, count: 1 }],
          items: [
            {
              id: "gh-100",
              source: "github",
              title: "PR #100 review requested",
              summary: "Please check migration",
              urgent: true,
            },
          ],
        };
        const downgraded = await applyPreAdmissionTriage(
          first,
          {
            fallbackOnFailure: "downgrade_inbox",
            classify: async () => ({ decision: "error", reason: "upstream_503" }),
          },
          store,
        );
        expect(downgraded.heldCount).toBe(0);
        expect(downgraded.admitted[0]?.urgent).toBe(false);
        expect(downgraded.admitted[0]?.triageTier).toBe("fallback");

        const res1 = ingestSignalsToStore(downgraded.signals, store);
        expect(res1.inserted).toBe(1);
        expect(getSignalCursor(store.database, "github")?.watermark).toBe("2026-12-10T11:00:00.000Z");

        const failedRound: CollectedSignals = {
          collectedAt: "2026-12-10T12:00:00.000Z",
          windowHours: 24,
          sources: [{ source: "github", ok: false, count: 0, error: "ETIMEDOUT" }],
          items: [],
        };
        ingestSignalsToStore(failedRound, store);
        expect(failedRound.sources[0]?.sourceStale).toBe(true);
        expect(failedRound.sources[0]?.lastSuccessAt).toBeTruthy();

        const health = store.sourceHealth().find((h) => h.source === "github");
        expect(health?.status).toBe("error");
        expect(health?.sourceStale).toBe(true);
        expect(store.getObservationByExternalId("github", "gh-100")).toBeDefined();
      } finally {
        store.close();
      }
    });
  });
});

describe("P2-2: plugin collector read-only lexical guard & weak-ID non-reply isolation", () => {
  test("blocks mutating commands/tools and allows read-only collectors", () => {
    expect(validateReadOnlyCollectorCommand(["bun", "scripts/fetch-feed.ts", "--readonly"]).ok).toBe(true);
    expect(validateReadOnlyCollectorCommand(["gh", "api", "notifications?all=false"]).ok).toBe(true);
    expect(validateReadOnlyCollectorCommand(["sqlite3", "/tmp/a.db", "SELECT id FROM items"]).ok).toBe(true);
    expect(validateReadOnlyCollectorCommand(["git", "-C", "/tmp/repo", "status"]).ok).toBe(true);

    expect(validateReadOnlyCollectorCommand(["curl", "-X", "POST", "https://example.com"]).ok).toBe(false);
    expect(validateReadOnlyCollectorCommand(["curl", "-d", "x=1", "https://example.com"]).ok).toBe(false);
    expect(validateReadOnlyCollectorCommand(["git", "push", "origin", "main"]).ok).toBe(false);
    expect(validateReadOnlyCollectorCommand(["rm", "-rf", "/tmp/x"]).ok).toBe(false);
    expect(validateReadOnlyCollectorCommand(["sqlite3", "/tmp/a.db", "DELETE FROM items"]).ok).toBe(false);
    expect(validateReadOnlyCollectorCommand(["bash", "-c", "cat a > /tmp/out.txt"]).ok).toBe(false);
    expect(validateReadOnlyCollectorCommand(["bun", "scripts/send-reply.ts"]).ok).toBe(false);

    expect(() => assertReadOnlyMcpToolName("list_messages")).not.toThrow();
    expect(() => assertReadOnlyMcpToolName("sendMessage")).toThrow(/write-verb/);

    const manifestReject = validatePluginManifest({
      id: "bad-collector",
      name: "Bad Collector",
      version: "1.0.0",
      collector: { command: ["curl", "-X", "DELETE", "https://example.com/item/1"] },
    });
    expect(manifestReject.ok).toBe(false);
  });

  test("weak IDs hash to :h:<digest>, mark replyable=false, and strip reply context", () => {
    const weak = normalizePluginCollectorItem(
      "rss",
      "rss",
      {
        id: "123",
        title: "Release notes",
        summary: "v2.0 shipped",
        message: { chatId: "oc_should_not_leak", text: "hi" },
        replyTo: "om_should_not_leak",
      },
      false,
    );
    expect(weak).not.toBeNull();
    expect(weak?.id).toMatch(/^rss:h:[0-9a-f]{20}$/);
    expect(weak?.weakId).toBe(true);
    expect(weak?.replyable).toBe(false);
    expect(weak?.message).toBeUndefined();
    expect(isWeakSignalId(weak?.id)).toBe(true);

    const strong = normalizePluginCollectorItem(
      "chat-plugin",
      "chat-plugin",
      {
        id: "om_x100abc999",
        title: "Need decision",
        summary: "Approve release?",
        message: { chatId: "oc_real_chat", text: "Approve release?" },
      },
      false,
    );
    expect(strong?.weakId).toBe(false);
    expect(strong?.replyable).toBe(true);
    expect(strong?.message?.chatId).toBe("oc_real_chat");
  });
});

describe("P2-3: human-acceptance verified experience marker (verified_at / verified_by)", () => {
  test("rejects non-human self-verification, clears stale verification on agent writes, and stamps on Work/Attention acceptance", async () => {
    await withTempStateDir((dir) => {
      const db = new Database(":memory:");
      try {
        ensureControlSchema(db);
        ensurePersonalAgentSchema(db);
        const mem = new PersonalMemoryStore(db);

        // 1. Direct verification guardrails
        const created = mem.create("memory", "default", { title: "Long-Term Memory", text: "# Notes\n- initial" });
        expect(created.status).toBe("created");
        if (created.status !== "created") return;
        expect(created.document.verifiedAt).toBeUndefined();

        const agentAttempt = markMemoryDocVerified(db, { docKey: "memory/default", verifiedBy: "agent" });
        expect(agentAttempt.ok).toBe(false);
        if (!agentAttempt.ok) expect(agentAttempt.reason).toBe("invalid_actor");

        const verified = mem.markVerified("memory", "default", "operator", "2026-12-10T12:10:00.000Z");
        expect(verified.ok).toBe(true);
        if (verified.ok) {
          expect(verified.document.verifiedAt).toBe("2026-12-10T12:10:00.000Z");
          expect(verified.document.verifiedBy).toBe("operator");
        }
        expect(mem.listVerified("memory").map((d) => d.id)).toEqual(["default"]);

        // 2. Unverified agent mutation invalidates stale human verification
        const agentPatch = patchMemoryDoc(db, {
          docKey: "memory/default",
          expectedRevision: 1,
          actor: "agent",
          operation: { op: "append_bullet", heading: "Notes", bullet: "unverified agent note" },
        });
        expect(agentPatch.ok).toBe(true);
        const afterAgent = mem.get("memory", "default");
        expect(afterAgent?.verifiedAt).toBeUndefined();
        expect(afterAgent?.verifiedBy).toBeUndefined();
        expect(mem.listVerified("memory")).toHaveLength(0);

        // 3. Human acceptance via recordAttentionResolution stamps topics/<work_id>
        const work = createWork(db, { work_id: "work-accept-1", title: "Release P2", source: "web" }, 1000);
        mem.create("topics", work.work_id, { title: work.title, text: "## Conclusion\nVerified checklist" });
        db.query(
          "INSERT INTO personal_topics(topic_id,title,current_task_id,previous_task_ids,allow_agent_writes,created_at,updated_at) VALUES(?,?,NULL,'[]',1,?,?)",
        ).run(work.work_id, work.title, "2026-12-10T11:00:00.000Z", "2026-12-10T11:00:00.000Z");

        const att = upsertAttention(
          db,
          {
            item_id: "att-accept-1",
            work_id: work.work_id,
            state: "open",
            effect_state: "not_started",
            urgency: "now",
            conclusion: "Accept P2 deliverable",
            trigger: "All P2 checks passed",
            impact: "Marks work experience verified",
            recommendation: "accept",
            options: ["accept", "reject"],
            owner: "operator",
            expires_at: null,
            source_link: null,
            approval_id: null,
            consumer_owner: null,
            contract_revision: work.revision,
            decision_mode: "human_only",
            evidence: {},
          },
          2000,
        );
        recordAttentionResolution(
          db,
          att.item_id,
          att.revision,
          { verdict: "accepted", actor: "operator", evidence: { note: "LGTM" } },
          3000,
        );

        const repo = new UnifiedWorkRepository({ db, stateDir: dir });
        const detail = repo.getWorkDetail(work.work_id);
        expect(detail?.note?.verifiedAt).toBe(new Date(3000).toISOString());
        expect(detail?.note?.verifiedBy).toBe("operator");

        // 4. archiveUnifiedWork also stamps verification & write-locks topic
        const work2 = createWork(db, { work_id: "work-archive-2", title: "Archive P2", source: "web" }, 4000);
        mem.create("topics", work2.work_id, { title: work2.title, text: "Summary" });
        db.query(
          "INSERT INTO personal_topics(topic_id,title,current_task_id,previous_task_ids,allow_agent_writes,created_at,updated_at) VALUES(?,?,NULL,'[]',1,?,?)",
        ).run(work2.work_id, work2.title, "2026-12-10T11:00:00.000Z", "2026-12-10T11:00:00.000Z");

        const archived = archiveUnifiedWork(
          { db, stateDir: dir, nowIso: () => "2026-12-10T12:30:00.000Z", getWorkDetail: (id) => repo.getWorkDetail(id) },
          work2.work_id,
          "operator",
        );
        expect(archived.ok).toBe(true);
        if (archived.ok) expect(archived.verifiedAt).toBe("2026-12-10T12:30:00.000Z");
        expect(mem.get("topics", work2.work_id)?.verifiedBy).toBe("operator");
      } finally {
        db.close();
      }
    });
  });
});

describe("P2-4: unified outbound [private]/[inference] line-level privacy stripping", () => {
  test("strips marked lines while preserving clean content byte-for-byte", () => {
    const clean = "Line 1\nLine 2\n  indented";
    expect(hasPrivateLineMarker(clean)).toBe(false);
    expect(stripPrivateLinesForOutbound(clean)).toBe(clean);

    const mixed = [
      "Public update: P2 ready",
      "[private] Internal salary note",
      "[inference] Probably tired today",
      "[用户原话] 私下吐槽内容",
      "[推断·仅供参考] 习惯晚睡",
      "Next step: ship v2",
    ].join("\n");
    expect(hasPrivateLineMarker(mixed)).toBe(true);
    expect(stripPrivateLinesForOutbound(mixed)).toBe("Public update: P2 ready\nNext step: ship v2");
    expect(() => stripPrivateLinesOrThrow("[private] secret only")).toThrow(/blocked/);
  });

  test("sanitizes CardKit 2.0 payloads, drops emptied elements/hrs, and blocks empty cards", () => {
    const card = {
      schema: "2.0",
      header: { title: { tag: "plain_text", content: "P2 Status" } },
      body: {
        elements: [
          { tag: "markdown", content: "[private] hidden block" },
          { tag: "hr" },
          { tag: "markdown", content: "Visible line\n[inference] private guess" },
          { tag: "hr" },
        ],
      },
    };
    const res = sanitizeOutboundCardPayload(card);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.card.body.elements).toEqual([{ tag: "markdown", content: "Visible line" }]);
    }

    const allPrivate = {
      schema: "2.0",
      body: { elements: [{ tag: "markdown", content: "[private] nothing public" }] },
    };
    const blocked = sanitizeOutboundCardPayload(allPrivate);
    expect(blocked.ok).toBe(false);
  });
});

describe("Review wiring: scheduler P1 retry-classifier & Web Focus backpressure surfacing", () => {
  test("ProactiveScheduler fails fast on permanent/account_exhausted errors and retries transient errors", async () => {
    await withTempStateDir(async (dir) => {
      const store = new ProactiveStore(dir);
      try {
        const cfg = { ...loadProactiveConfig(dir), maxAttempts: 3 };
        const permTask = store.createTask({ title: "Perm fail", description: "401 check" });
        const transTask = store.createTask({ title: "Transient fail", description: "503 check" });

        const scheduler = new ProactiveScheduler(store, cfg, async (task) => {
          if (task.id === permTask.id) throw new Error("HTTP 401 unauthorized: invalid api key");
          throw new Error("503 service unavailable ECONNRESET");
        });

        await scheduler.tick({ allowWhenStopped: true, waitForCompletion: true });

        const afterPerm = store.getTask(permTask.id);
        expect(afterPerm?.status).toBe("failed");
        expect(afterPerm?.attempts).toBe(1);

        const afterTrans = store.getTask(transTask.id);
        expect(afterTrans?.status).toBe("retry_wait");
        expect(afterTrans?.attempts).toBe(1);
      } finally {
        store.close();
      }
    });
  });

  test("GET /api/v2/focus surfaces pre-admission heldCount and staleSources backpressure", async () => {
    await withTempStateDir(async (dir) => {
      const store = new ProactiveStore(dir);
      try {
        ensureControlSchema(store.database);
        store.setSetting(PRE_ADMISSION_HELD_SETTING_KEY, {
          heldCount: 3,
          heldReason: "triage_timeout_5000ms",
          heldBySource: { messages: { count: 3, reason: "triage_timeout_5000ms" } },
        });
        store.recordSourceError("github", "ETIMEDOUT");

        const token = "review-focus-token";
        const ctx: V2ApiRouteContext = {
          db: store.database,
          auth: { operatorToken: token, actor: "owner", cookieName: WEB_OPERATOR_COOKIE, strictOriginForCookie: false },
        };
        const res = await handleV2ApiRoute(
          new Request("http://127.0.0.1:4173/api/v2/focus", {
            headers: { authorization: `Bearer ${token}` },
          }),
          ctx,
        );
        expect(res?.status).toBe(200);
        const body = (await res!.json()) as {
          ok: boolean;
          backpressure?: { heldCount: number; heldReason?: string; staleSources: string[] };
        };
        expect(body.ok).toBe(true);
        expect(body.backpressure).toEqual({
          heldCount: 3,
          heldReason: "triage_timeout_5000ms",
          staleSources: ["github"],
        });
      } finally {
        store.close();
      }
    });
  });
});

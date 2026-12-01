import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAttention, openControl } from "../control/store";
import { ProactiveStore } from "../proactive/store";
import { proactiveRoute } from "./proactive-routes";

const ORIGIN = "https://overload.local";

describe("proactive unified SPA & JSON API routes", () => {
  test("P0-1: retires standalone /proactive HTML islands in favor of native /pulse SPA shell and shares authoritative Control DB", async () => {
    const dir = mkdtempSync(join(tmpdir(), "overload-proactive-web-"));
    const controlPath = join(dir, "control.db");
    try {
      const legacyHtml = await proactiveRoute(
        new Request(`${ORIGIN}/proactive`),
        new URL(`${ORIGIN}/proactive`),
        { stateDir: dir, controlPath, actor: "operator" },
      );
      expect(legacyHtml).toBeNull();

      const indexHtml = readFileSync("src/web/static/index.html", "utf8");
      const appJs = readFileSync("src/web/static/app.js", "utf8");
      const pulseJs = readFileSync("src/web/static/pulse.js", "utf8");
      expect(indexHtml).toContain('href="/pulse" data-nav="pulse"');
      expect(indexHtml).toContain("/static/pulse.js");
      expect(appJs).toContain("proactive:'pulse'");
      expect(pulseJs).toContain("window.OverloadPulse");

      const createReq = new Request(`${ORIGIN}/api/proactive/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Web Task", description: "Created from /pulse SPA", category: "code", difficulty: "routine" }),
      });
      const createRes = await proactiveRoute(createReq, new URL(createReq.url), { stateDir: dir, controlPath, actor: "operator" });
      expect(createRes?.status).toBe(201);
      const task = (await createRes!.json()) as { id: string; title: string; category: string };
      expect(task.title).toBe("Web Task");
      expect(task.category).toBe("code");

      const detailRes = await proactiveRoute(
        new Request(`${ORIGIN}/api/proactive/tasks/${task.id}`),
        new URL(`${ORIGIN}/api/proactive/tasks/${task.id}`),
        { stateDir: dir, controlPath, actor: "operator" },
      );
      expect(detailRes?.status).toBe(200);

      const store = new ProactiveStore(dir, { controlPath });
      const approval = store.createApproval(task.id, {
        kind: "deliver_local",
        payload: { target: "web-check.txt", body: "approved via unified pipeline" },
      });
      store.close();

      const decideReq = new Request(`${ORIGIN}/api/proactive/approvals/${approval.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", digest: approval.digest }),
      });
      const decideRes = await proactiveRoute(decideReq, new URL(decideReq.url), { stateDir: dir, controlPath, actor: "operator" });
      expect(decideRes?.status).toBe(200);
      const decided = (await decideRes!.json()) as { approval: { status: string } };
      expect(decided.approval.status).toBe("succeeded");
      expect(readFileSync(join(dir, "deliveries", "web-check.txt"), "utf8")).toBe("approved via unified pipeline");

      const ctrl = openControl(controlPath);
      expect(getAttention(ctrl, `proactive:${approval.id}`)).toMatchObject({
        state: "resolved",
        effect_state: "succeeded",
      });
      ctrl.close();

      const stateRes = await proactiveRoute(
        new Request(`${ORIGIN}/api/proactive`),
        new URL(`${ORIGIN}/api/proactive`),
        { stateDir: dir, controlPath, actor: "operator" },
      );
      expect(stateRes?.status).toBe(200);
      expect(stateRes?.headers.get("cache-control")).toBe("no-store");
      const state = (await stateRes!.json()) as {
        controlPath: string;
        tasks: unknown[];
        approvals: Array<{ decisionItemId: string }>;
        runs: unknown[];
      };
      expect(state.controlPath).toBe(controlPath);
      expect(state.tasks.length).toBe(1);
      expect(state.approvals[0]?.decisionItemId).toBe(`proactive:${approval.id}`);
      expect(Array.isArray(state.runs)).toBe(true);

      const ctxPost = new Request(`${ORIGIN}/api/proactive/context`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: { preferences: [{ key: "tone", confirmed: true }] } }),
      });
      const ctxPostRes = await proactiveRoute(ctxPost, new URL(ctxPost.url), { stateDir: dir, controlPath });
      expect(ctxPostRes?.status).toBe(200);
      const ctxGetRes = await proactiveRoute(
        new Request(`${ORIGIN}/api/proactive/context`),
        new URL(`${ORIGIN}/api/proactive/context`),
        { stateDir: dir, controlPath },
      );
      const ctxBody = (await ctxGetRes!.json()) as { context: { preferences: Array<{ key: string }>; observations: unknown[] } };
      expect(ctxBody.context).toEqual({ preferences: [], observations: [] });

      const store2 = new ProactiveStore(dir, { controlPath });
      const t2 = store2.createTask({ title: "Art", description: "Artifact test" });
      const claimed = store2.claimTask(t2.id)!;
      const run = store2.startRun(claimed.id, "pi-broker");
      const artDir = join(dir, "artifacts", t2.id);
      mkdirSync(artDir, { recursive: true });
      const artPath = join(artDir, `${run.id}.md`);
      writeFileSync(artPath, "# Verified Artifact");
      store2.finishRun(run.id, { status: "done", artifact: artPath });
      store2.close();

      const artRes = await proactiveRoute(
        new Request(`${ORIGIN}/api/proactive/artifacts/${run.id}`),
        new URL(`${ORIGIN}/api/proactive/artifacts/${run.id}`),
        { stateDir: dir, controlPath },
      );
      expect(artRes?.status).toBe(200);
      expect(await artRes!.text()).toBe("# Verified Artifact");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persists pulse frequency, source toggles, model routing, and invest signal globals via /api/proactive/config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "overload-proactive-cfg-"));
    const signalsPath = join(dir, "signals.json");
    writeFileSync(signalsPath, JSON.stringify({
      schema_version: 1,
      default_cooldown_hours: 24,
      max_quote_age_minutes: 30,
      check_expiring_assessments: false,
      assessment_remind_days: 3,
      rules: [{ id: "keep-me", enabled: false, kind: "price_rule" }],
    }));
    try {
      const getRes = await proactiveRoute(
        new Request(`${ORIGIN}/api/proactive/config`),
        new URL(`${ORIGIN}/api/proactive/config`),
        { stateDir: dir, investSignalsPath: signalsPath },
      );
      expect(getRes?.status).toBe(200);

      const postReq = new Request(`${ORIGIN}/api/proactive/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pollSeconds: 300,
          briefHour: 8,
          briefMinute: 45,
          quietStart: "23:00",
          quietEnd: "07:30",
          concurrency: 3,
          maxRunsPerDay: 60,
          briefModel: "group/brief",
          sources: {
            calendar: true,
            mail: false,
            messages: true,
            documents: false,
            tasks: true,
            github: true,
          },
          routing: {
            maxHighCallsPerDay: 40,
            highReserve: 8,
            routine: { model: "group/routine", effort: "medium" },
            complex: { model: "group/complex", effort: "xhigh" },
            review: { model: "group/work", effort: "xhigh" },
          },
          investSignals: {
            default_cooldown_hours: 12,
            max_quote_age_minutes: 20,
            assessment_remind_days: 5,
            check_expiring_assessments: true,
          },
        }),
      });
      const postRes = await proactiveRoute(postReq, new URL(postReq.url), { stateDir: dir, investSignalsPath: signalsPath });
      expect(postRes?.status).toBe(200);
      const saved = (await postRes!.json()) as {
        ok: boolean;
        investUpdated: boolean;
        config: {
          pollSeconds: number;
          briefHour: number;
          briefMinute: number;
          sources: { mail: boolean; documents: boolean; github: boolean };
          routing: { routine: { model: string }; complex: { model: string; effort: string }; maxHighCallsPerDay: number };
        };
      };
      expect(saved.ok).toBe(true);
      expect(saved.investUpdated).toBe(true);
      expect(saved.config.pollSeconds).toBe(300);
      expect(saved.config.briefHour).toBe(8);
      expect(saved.config.briefMinute).toBe(45);
      expect(saved.config.sources.mail).toBe(false);
      expect(saved.config.sources.documents).toBe(false);
      expect(saved.config.sources.github).toBe(true);
      expect(saved.config.routing.routine.model).toBe("group/routine");
      expect(saved.config.routing.complex.model).toBe("group/complex");

      const persistedSignals = JSON.parse(readFileSync(signalsPath, "utf8")) as {
        default_cooldown_hours: number;
        max_quote_age_minutes: number;
        check_expiring_assessments: boolean;
        rules: Array<{ id: string }>;
      };
      expect(persistedSignals.default_cooldown_hours).toBe(12);
      expect(persistedSignals.max_quote_age_minutes).toBe(20);
      expect(persistedSignals.check_expiring_assessments).toBe(true);
      expect(persistedSignals.rules).toEqual([{ id: "keep-me", enabled: false, kind: "price_rule" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

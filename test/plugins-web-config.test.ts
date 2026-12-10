import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSidecarManager, pluginRoute } from "../src/plugins";
import { validatePluginManifest } from "../src/plugins/registry";
import { readPluginConfigFile, writePluginConfigFile } from "../src/plugins/runtime";
import type { PluginManifest } from "../src/plugins/types";
import { getPaletteCommands, resolveDeepLinkFocus } from "../src/web/static/v2/shell.js";
import {
  extractSlashPresets,
  parsePluginConfigForm,
  renderPluginsPanel,
} from "../src/web/static/v2/views/plugins.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeSamplePlugin(pluginsDir: string, workDir: string, configPath: string, enabled = true): PluginManifest {
  const manifest: PluginManifest = {
    id: "demoquant",
    name: "Demo Stock Quant",
    version: "2.0.0",
    description: "Demo quant plugin",
    cwd: workDir,
    enabled,
    tasksEnabled: true,
    category: "投研量化",
    keywords: ["quant", "股票"],
    readOnlyByDefault: true,
    slashCommand: {
      prefix: "demoq",
      command: ["bun", "-e", "const input = JSON.parse(await Bun.stdin.text()); console.log('ECHO:' + (input.args || []).join(' '));"],
      help: "演示指令：/demoq status|strategies|rrg|ask <问题>",
    },
    configFile: {
      path: configPath,
      editableKeys: ["active_strategy", "cost_bps", "markets", "include_expanded"],
    },
    pages: [
      {
        id: "overview",
        title: "收益总览",
        kind: "native",
        command: [
          "bun",
          "-e",
          "const input = JSON.parse(await Bun.stdin.text()); console.log(JSON.stringify({ title: 'Demo Overview ' + (input.query?.market || 'USD'), markets: ['CNY', 'USD'], activeMarket: input.query?.market || 'USD', kpis: [{ label: '年化', value: '+40.91%', tone: 'ok' }], alerts: [], sections: [{ title: '策略榜', kind: 'table', columns: ['策略', '年化'], rows: [['hmm_regime_defensive', '+40.91%']] }] }));",
        ],
      },
      {
        id: "legacy",
        title: "旧版页面",
        kind: "embed",
        path: "/plugins/demoquant/sidecar/#overview",
      },
    ],
    processes: [
      {
        id: "worker",
        name: "Demo HTTP Sidecar",
        command: [
          "bun",
          "-e",
          "const port = Number(process.env.OVERLOAD_SIDECAR_PORT); console.log('BOOTED:' + port); Bun.serve({ hostname: '127.0.0.1', port, fetch(req) { return new Response('ok'); } });",
        ],
        healthPath: "/health",
        idleSleepMinutes: 5,
      },
    ],
    tasks: [
      {
        id: "intraday",
        name: "盘中风控巡检",
        schedule: "工作日每 30 分钟",
        enabled: true,
        command: ["bun", "-e", "console.log('INTRADAY_OK');"],
      },
    ],
  };
  writeFileSync(join(pluginsDir, "demoquant.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        schema_version: 2,
        active_strategy: "gtaa_ma210",
        cost_bps: 10,
        markets: ["CNY", "USD"],
        include_expanded: true,
      },
      null,
      2,
    ),
  );
  return manifest;
}

describe("plugins web config & slash endpoints", () => {
  test("GET /api/plugins includes configFile and POST /api/plugins/:id/config enforces editableKeys", async () => {
    const root = makeTempDir("overload-plug-cfg-");
    const pluginsDir = join(root, "plugins");
    const configPath = join(root, "quant-config.json");
    Bun.spawnSync(["mkdir", "-p", pluginsDir]);
    writeSamplePlugin(pluginsDir, root, configPath);

    const sidecars = new PluginSidecarManager();
    const opts = { stateDir: root, pluginsDir, sidecars };

    const listRes = await pluginRoute(new Request("http://127.0.0.1/api/plugins"), new URL("http://127.0.0.1/api/plugins"), opts);
    expect(listRes?.status).toBe(200);
    const listBody = (await listRes!.json()) as { plugins: Array<{ manifest: PluginManifest; configFile: { exists: boolean; data: Record<string, unknown> } }> };
    expect(listBody.plugins.length).toBe(1);
    expect(listBody.plugins[0]!.configFile.exists).toBe(true);
    expect(listBody.plugins[0]!.configFile.data.active_strategy).toBe("gtaa_ma210");

    // Reject non-editable key
    const badRes = await pluginRoute(
      new Request("http://127.0.0.1/api/plugins/demoquant/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ patch: { schema_version: 99 } }),
      }),
      new URL("http://127.0.0.1/api/plugins/demoquant/config"),
      opts,
    );
    expect(badRes?.status).toBe(400);

    // Save valid editable keys while preserving read-only schema_version
    const okRes = await pluginRoute(
      new Request("http://127.0.0.1/api/plugins/demoquant/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          patch: {
            active_strategy: "hmm_regime_defensive",
            cost_bps: 12.5,
            markets: ["CNY", "HKD", "USD", "GLOBAL"],
            include_expanded: false,
          },
        }),
      }),
      new URL("http://127.0.0.1/api/plugins/demoquant/config"),
      opts,
    );
    expect(okRes?.status).toBe(200);
    const saved = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(saved.schema_version).toBe(2);
    expect(saved.active_strategy).toBe("hmm_regime_defensive");
    expect(saved.cost_bps).toBe(12.5);
    expect(saved.markets).toEqual(["CNY", "HKD", "USD", "GLOBAL"]);
    expect(saved.include_expanded).toBe(false);
  });

  test("POST /api/plugins/:id/slash executes slash command and blocks disabled plugins", async () => {
    const root = makeTempDir("overload-plug-slash-");
    const pluginsDir = join(root, "plugins");
    const configPath = join(root, "quant-config.json");
    Bun.spawnSync(["mkdir", "-p", pluginsDir]);
    writeSamplePlugin(pluginsDir, root, configPath, true);

    const sidecars = new PluginSidecarManager();
    const opts = { stateDir: root, pluginsDir, sidecars };

    const res = await pluginRoute(
      new Request("http://127.0.0.1/api/plugins/demoquant/slash", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ argsText: "rrg USD" }),
      }),
      new URL("http://127.0.0.1/api/plugins/demoquant/slash"),
      opts,
    );
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as { ok: boolean; output: string };
    expect(body.ok).toBe(true);
    expect(body.output).toContain("ECHO:rrg USD");

    // Disabled plugin must return 409
    writeSamplePlugin(pluginsDir, root, configPath, false);
    const blocked = await pluginRoute(
      new Request("http://127.0.0.1/api/plugins/demoquant/slash", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ argsText: "status" }),
      }),
      new URL("http://127.0.0.1/api/plugins/demoquant/slash"),
      opts,
    );
    expect(blocked?.status).toBe(409);
  });

  test("writePluginConfigFile creates missing file and readPluginConfigFile reads it back", () => {
    const root = makeTempDir("overload-plug-newcfg-");
    const cfgPath = join(root, "nested", "cfg.json");
    const manifest: PluginManifest = {
      id: "demo",
      name: "Demo",
      version: "1.0.0",
      cwd: root,
      enabled: true,
      configFile: { path: cfgPath, editableKeys: ["active_strategy"] },
    };
    const res = writePluginConfigFile(manifest, { active_strategy: "rrg_leading_rotator" });
    expect(res.ok).toBe(true);
    const readBack = readPluginConfigFile(manifest);
    expect(readBack.exists).toBe(true);
    expect(readBack.data?.active_strategy).toBe("rrg_leading_rotator");
  });

  test("unified pages (native + embed), processes (start/logs/restart/stop), and tasks (toggle + run)", async () => {
    const root = makeTempDir("overload-plug-unified-");
    const pluginsDir = join(root, "plugins");
    const configPath = join(root, "quant-config.json");
    Bun.spawnSync(["mkdir", "-p", pluginsDir]);
    writeSamplePlugin(pluginsDir, root, configPath, true);

    const sidecars = new PluginSidecarManager();
    const opts = { stateDir: root, pluginsDir, sidecars };

    try {
      // 1. Native page execution
      const pageRes = await pluginRoute(
        new Request("http://127.0.0.1/api/plugins/demoquant/pages/overview?market=CNY"),
        new URL("http://127.0.0.1/api/plugins/demoquant/pages/overview?market=CNY"),
        opts,
      );
      expect(pageRes?.status).toBe(200);
      const pageBody = (await pageRes!.json()) as {
        ok: boolean;
        kind: string;
        page: { title: string; activeMarket: string; sections: Array<{ rows: string[][] }> };
      };
      expect(pageBody.ok).toBe(true);
      expect(pageBody.kind).toBe("native");
      expect(pageBody.page.title).toBe("Demo Overview CNY");
      expect(pageBody.page.activeMarket).toBe("CNY");
      expect(pageBody.page.sections[0]!.rows[0]![0]).toBe("hmm_regime_defensive");

      // Embed page metadata
      const embedRes = await pluginRoute(
        new Request("http://127.0.0.1/api/plugins/demoquant/pages/legacy"),
        new URL("http://127.0.0.1/api/plugins/demoquant/pages/legacy"),
        opts,
      );
      expect(embedRes?.status).toBe(200);
      const embedBody = (await embedRes!.json()) as { ok: boolean; kind: string; path: string };
      expect(embedBody.ok).toBe(true);
      expect(embedBody.kind).toBe("embed");
      expect(embedBody.path).toBe("/plugins/demoquant/sidecar/#overview");

      // 2. Process start -> logs -> restart -> stop
      const startRes = await pluginRoute(
        new Request("http://127.0.0.1/api/plugins/demoquant/processes/worker/start", { method: "POST" }),
        new URL("http://127.0.0.1/api/plugins/demoquant/processes/worker/start"),
        opts,
      );
      expect(startRes?.status).toBe(200);
      const startBody = (await startRes!.json()) as { ok: boolean; processes: Array<{ processId: string; running: boolean; pid: number; port: number }> };
      expect(startBody.ok).toBe(true);
      const workerStarted = startBody.processes.find((p) => p.processId === "worker")!;
      expect(workerStarted.running).toBe(true);
      expect(workerStarted.port).toBeGreaterThan(0);

      // Brief wait for stdout ring buffer flush
      await Bun.sleep(60);
      const logsRes = await pluginRoute(
        new Request("http://127.0.0.1/api/plugins/demoquant/processes/worker/logs?limit=20"),
        new URL("http://127.0.0.1/api/plugins/demoquant/processes/worker/logs?limit=20"),
        opts,
      );
      expect(logsRes?.status).toBe(200);
      const logsBody = (await logsRes!.json()) as { ok: boolean; lines: string[] };
      expect(logsBody.ok).toBe(true);
      expect(logsBody.lines.some((line) => line.includes("BOOTED:"))).toBe(true);

      const restartRes = await pluginRoute(
        new Request("http://127.0.0.1/api/plugins/demoquant/processes/worker/restart", { method: "POST" }),
        new URL("http://127.0.0.1/api/plugins/demoquant/processes/worker/restart"),
        opts,
      );
      expect(restartRes?.status).toBe(200);
      const restartBody = (await restartRes!.json()) as { ok: boolean; processes: Array<{ processId: string; running: boolean; pid: number }> };
      expect(restartBody.processes.find((p) => p.processId === "worker")!.running).toBe(true);

      const stopRes = await pluginRoute(
        new Request("http://127.0.0.1/api/plugins/demoquant/processes/worker/stop", { method: "POST" }),
        new URL("http://127.0.0.1/api/plugins/demoquant/processes/worker/stop"),
        opts,
      );
      expect(stopRes?.status).toBe(200);
      const stopBody = (await stopRes!.json()) as { ok: boolean; processes: Array<{ processId: string; running: boolean }> };
      expect(stopBody.processes.find((p) => p.processId === "worker")!.running).toBe(false);

      // 3. Task run + persisted history + per-task toggle
      const runRes = await pluginRoute(
        new Request("http://127.0.0.1/api/plugins/demoquant/tasks/intraday/run", { method: "POST" }),
        new URL("http://127.0.0.1/api/plugins/demoquant/tasks/intraday/run"),
        opts,
      );
      expect(runRes?.status).toBe(200);
      const runBody = (await runRes!.json()) as {
        ok: boolean;
        output: string;
        tasks: Array<{ id: string; state?: { lastStatus: string; lastOutputPreview?: string } }>;
      };
      expect(runBody.ok).toBe(true);
      expect(runBody.output).toContain("INTRADAY_OK");
      expect(runBody.tasks[0]!.state?.lastStatus).toBe("ok");
      expect(runBody.tasks[0]!.state?.lastOutputPreview).toContain("INTRADAY_OK");

      const toggleRes = await pluginRoute(
        new Request("http://127.0.0.1/api/plugins/demoquant/tasks/intraday/toggle", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        }),
        new URL("http://127.0.0.1/api/plugins/demoquant/tasks/intraday/toggle"),
        opts,
      );
      expect(toggleRes?.status).toBe(200);
      const detailRes = await pluginRoute(
        new Request("http://127.0.0.1/api/plugins/demoquant"),
        new URL("http://127.0.0.1/api/plugins/demoquant"),
        opts,
      );
      const detailBody = (await detailRes!.json()) as {
        tasks: Array<{ id: string; enabled: boolean; state?: { lastStatus: string } }>;
      };
      expect(detailBody.tasks[0]!.enabled).toBe(false);
      expect(detailBody.tasks[0]!.state?.lastStatus).toBe("ok");
    } finally {
      sidecars.stopAll();
    }
  });
});

describe("plugins unified platform UI helpers", () => {
  test("renders all 5 subtabs (pages native+embed, processes, tasks, config, console)", () => {
    const basePlugin = {
      manifestPath: "/tmp/plugins/invest.json",
      manifest: {
        id: "invest",
        name: "Offer Stock Quant & Research",
        version: "2.0.0",
        description: "Multi-market stock quant",
        cwd: "/Users/example/plugins/invest",
        enabled: true,
        tasksEnabled: true,
        category: "投研量化",
        keywords: ["quant", "股票"],
        readOnlyByDefault: true,
        collector: { source: "invest", command: ["/tmp/quant", "collect"] },
        slashCommand: { prefix: "quant", command: ["/tmp/quant", "slash"], help: "/quant status|strategies|rrg|ask <问题>" },
        configFile: { path: "~/.local/share/invest-tools/quant-config.json", editableKeys: ["active_strategy", "cost_bps", "markets", "include_expanded_universes"] },
        pages: [
          { id: "overview", title: "收益与策略榜", kind: "native" },
          { id: "legacy-desk", title: "旧版工作台", kind: "embed", path: "/plugins/invest/sidecar/#overview" },
        ],
      },
      health: { ok: true, slots: ["collector", "slashCommand", "configFile", "pages", "processes", "tasks"], issues: [] },
      pages: [
        { id: "overview", title: "收益与策略榜", kind: "native" },
        { id: "legacy-desk", title: "旧版工作台", kind: "embed", path: "/plugins/invest/sidecar/#overview" },
      ],
      processes: [
        { processId: "sidecar", name: "Quant Sidecar", running: true, pid: 4242, port: 51234, idleSleepMinutes: 15, logCount: 2 },
      ],
      tasks: [
        {
          id: "intraday",
          name: "盘中风控巡检",
          schedule: "工作日每 30 分钟",
          enabled: true,
          command: ["/tmp/quant", "intraday"],
          state: { lastStatus: "ok", lastDurationMs: 120, lastOutputPreview: "无异常" },
        },
      ],
      configFile: {
        exists: true,
        path: "/Users/example/.local/share/invest-tools/quant-config.json",
        data: {
          schema_version: 2,
          active_strategy: "hmm_regime_defensive",
          cost_bps: 10,
          markets: ["CNY", "USD"],
          include_expanded_universes: true,
        },
      },
    };

    const pagesHtml = renderPluginsPanel({
      pluginsDir: "/tmp/plugins",
      selectedPluginId: "invest",
      activeSubtab: "pages",
      activePageIds: { invest: "overview" },
      plugins: [basePlugin],
      pagePayloads: {
        "invest:overview": {
          title: "多市场股票量化总览 · USD",
          markets: ["CNY", "USD"],
          activeMarket: "USD",
          kpis: [{ label: "主策略年化", value: "+40.91%", tone: "ok" }],
          alerts: [{ tone: "warning", text: "模拟账本隔离" }],
          sections: [
            {
              title: "主策略净值曲线",
              kind: "svg_line",
              valueFormat: "currency",
              labels: ["2025-12", "2026-06", "2026-12"],
              series: [{ name: "hmm_regime_defensive", values: [100000, 118500, 140910] }],
            },
            {
              title: "OpenBB RRG 四象限轨迹",
              kind: "svg_rrg",
              points: [
                { symbol: "US.NVDA", rs_ratio: 105.2, rs_mom: 103.4, quadrant: "Leading", tail: [[101, 100.5], [105.2, 103.4]] },
                { symbol: "US.TLT", rs_ratio: 96.4, rs_mom: 97.1, quadrant: "Lagging" },
              ],
            },
            { title: "策略榜", kind: "table", columns: ["策略", "年化"], rows: [["hmm_regime_defensive", "+40.91%"]] },
          ],
        },
      },
    });
    expect(pagesHtml).toContain('data-native-page="overview"');
    expect(pagesHtml).toContain("+40.91%");
    expect(pagesHtml).toContain("hmm_regime_defensive");
    expect(pagesHtml).toContain("v2-svg-chart");
    expect(pagesHtml).toContain("Leading 领涨");
    expect(pagesHtml).toContain("US.NVDA");

    const embedHtml = renderPluginsPanel({
      pluginsDir: "/tmp/plugins",
      selectedPluginId: "invest",
      activeSubtab: "pages",
      activePageIds: { invest: "legacy-desk" },
      plugins: [basePlugin],
    });
    expect(embedHtml).toContain("v2-plugin-embed-frame");
    expect(embedHtml).toContain("/plugins/invest/sidecar/#overview");

    const procsHtml = renderPluginsPanel({
      pluginsDir: "/tmp/plugins",
      selectedPluginId: "invest",
      activeSubtab: "processes",
      plugins: [basePlugin],
      procLogs: { "invest:sidecar": ["[stdout] server ready"] },
    });
    expect(procsHtml).toContain("PID 4242");
    expect(procsHtml).toContain("[stdout] server ready");

    const tasksHtml = renderPluginsPanel({
      pluginsDir: "/tmp/plugins",
      selectedPluginId: "invest",
      activeSubtab: "tasks",
      plugins: [basePlugin],
    });
    expect(tasksHtml).toContain("盘中风控巡检");
    expect(tasksHtml).toContain("✓ 成功");
    expect(tasksHtml).toContain("无异常");

    const configHtml = renderPluginsPanel({
      pluginsDir: "/tmp/plugins",
      selectedPluginId: "invest",
      activeSubtab: "config",
      plugins: [basePlugin],
    });
    expect(configHtml).toContain('data-form="plugin-config"');
    expect(configHtml).toContain("hmm_regime_defensive");
    expect(configHtml).toContain("schema_version=2");

    const consoleHtml = renderPluginsPanel({
      pluginsDir: "/tmp/plugins",
      selectedPluginId: "invest",
      activeSubtab: "console",
      plugins: [basePlugin],
      pluginSlashOutputs: { invest: "USD +40.91%" },
    });
    expect(consoleHtml).toContain("/quant status");
    expect(consoleHtml).toContain("/quant rrg");
    expect(consoleHtml).toContain("USD +40.91%");
  });

  test("extractSlashPresets filters parameterized commands and parsePluginConfigForm validates types", () => {
    expect(extractSlashPresets({ prefix: "quant", help: "/quant status|strategies|rrg|backtest [YYYY-MM-DD]|ask <问题>" })).toEqual([
      "status",
      "strategies",
      "rrg",
    ]);

    const mockForm = {
      elements: {
        active_strategy: { value: "lw_volcap_trend", dataset: { valueKind: "string" } },
        cost_bps: { value: "12.5", dataset: { valueKind: "number" } },
        markets: { value: "CNY, USD, GLOBAL", dataset: { valueKind: "array" } },
        include_expanded: { checked: false, dataset: { valueKind: "boolean" } },
      },
    };
    const parsed = parsePluginConfigForm(mockForm, ["active_strategy", "cost_bps", "markets", "include_expanded"], {});
    expect(parsed.ok).toBe(true);
    expect(parsed.patch).toEqual({
      active_strategy: "lw_volcap_trend",
      cost_bps: 12.5,
      markets: ["CNY", "USD", "GLOBAL"],
      include_expanded: false,
    });

    const badForm = { elements: { cost_bps: { value: "not-a-num", dataset: { valueKind: "number" } } } };
    expect(parsePluginConfigForm(badForm, ["cost_bps"], {}).ok).toBe(false);
  });

  test("deep-link ?focus=plugins:invest and ⌘K palette include plugin studio entries", () => {
    const resolved = resolveDeepLinkFocus("?focus=plugins:invest");
    expect(resolved.tab).toBe("plugins");
    expect(resolved.targetId).toBe("invest");
    expect(resolved.matched).toBe(true);

    const cmds = getPaletteCommands({
      paletteQuery: "invest",
      paletteSources: {
        plugins: [{ manifest: { id: "invest", name: "Offer Stock Quant", enabled: true } }],
      },
    });
    expect(cmds.some((c: { id: string }) => c.id === "plugin:invest")).toBe(true);
  });

  test("validatePluginManifest allows up to 480_000ms for preCollect and declared tasks", () => {
    const res = validatePluginManifest({
      id: "quant-long",
      name: "Quant Long",
      version: "1.0.0",
      cwd: "/tmp",
      collector: {
        source: "quant-long",
        command: ["/bin/echo", "ok"],
        preCollect: { command: ["/bin/echo", "pre"], timeoutMs: 360_000 },
      },
      tasks: [
        { id: "postclose", command: ["/bin/echo", "run"], timeoutMs: 360_000 },
        { id: "clamped", command: ["/bin/echo", "run"], timeoutMs: 900_000 },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.manifest.collector?.preCollect?.timeoutMs).toBe(360_000);
    expect(res.manifest.tasks?.[0]?.timeoutMs).toBe(360_000);
    expect(res.manifest.tasks?.[1]?.timeoutMs).toBe(480_000);
  });
});

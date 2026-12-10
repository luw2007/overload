/**
 * Plugins 一体化平台视图（业务页面 · 进程托管 · 定时任务 · 配置中心 · 能力与指令）
 * Preact-lite VDOM renderer + string renderer + pure config form parser.
 */

import { formatTimestamp } from "../format.js";
import { escapeHtml, h, renderToString } from "../vendor/preact-lite.js";
import { renderSvgLineChartVNode, renderSvgRrgChartVNode } from "./plugins-charts.js";

export { escapeHtml };

const SAFE_PRESET_RE = /^[a-z0-9_-]{2,24}$/i;

export const PLUGIN_SUBTABS = Object.freeze([
  { id: "pages", label: "业务页面" },
  { id: "processes", label: "进程托管" },
  { id: "tasks", label: "定时任务" },
  { id: "config", label: "配置中心" },
  { id: "console", label: "能力与指令" },
]);

/** Infers editable value kind from existing config value. */
export function inferConfigValueKind(value) {
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (Array.isArray(value)) return "array";
  if (value && typeof value === "object") return "json";
  return "string";
}

/** Extracts zero-arg read-only slash subcommands from manifest.slashCommand.help. */
export function extractSlashPresets(slashCommand) {
  if (!slashCommand?.prefix) return [];
  const help = String(slashCommand.help || "");
  const prefix = String(slashCommand.prefix).trim();
  const re = new RegExp(`/${prefix}\\s+([^\\n—–]+)`, "i");
  const match = help.match(re);
  if (!match?.[1]) return ["status"];
  const rawTokens = match[1].split("|").map((part) => part.trim());
  const presets = [];
  for (const tok of rawTokens) {
    if (!tok || /[<[\s]/.test(tok)) continue;
    if (SAFE_PRESET_RE.test(tok) && !presets.includes(tok)) {
      presets.push(tok);
    }
    if (presets.length >= 8) break;
  }
  return presets.length > 0 ? presets : ["status"];
}

/** Parses submitted plugin config form into a typed patch respecting editableKeys. */
export function parsePluginConfigForm(form, editableKeys = [], currentData = {}) {
  const keys = Array.isArray(editableKeys) && editableKeys.length > 0
    ? editableKeys
    : Object.keys(currentData || {});
  const patch = {};
  const errors = [];

  for (const key of keys) {
    const control = form?.elements?.namedItem?.(key) ?? form?.elements?.[key];
    if (!control) continue;
    const kind = String(control.dataset?.valueKind || inferConfigValueKind(currentData?.[key]));

    if (kind === "boolean") {
      patch[key] = Boolean(control.checked);
      continue;
    }

    const raw = String(control.value ?? "").trim();
    if (kind === "number") {
      if (raw === "") {
        errors.push(`${key} 不能为空`);
        continue;
      }
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        errors.push(`${key} 必须为有效数字`);
        continue;
      }
      patch[key] = num;
      continue;
    }

    if (kind === "array") {
      patch[key] = raw
        ? raw.split(/[,\n，]+/).map((item) => item.trim()).filter(Boolean)
        : [];
      continue;
    }

    if (kind === "json") {
      if (!raw) {
        patch[key] = {};
        continue;
      }
      try {
        patch[key] = JSON.parse(raw);
      } catch {
        errors.push(`${key} 必须为合法 JSON`);
      }
      continue;
    }

    patch[key] = raw;
  }

  return { ok: errors.length === 0, patch, errors };
}

function renderNativePageBodyVNode(pluginId, pageSpec, payload, loading, error) {
  if (loading && !payload) {
    return h("p", { class: "v2-empty" }, `正在加载「${pageSpec.title}」原生数据…`);
  }
  if (error) {
    return h("div", { class: "v2-alert v2-alert--danger" }, `页面加载失败：${error}`);
  }
  if (!payload || typeof payload !== "object") {
    return h("p", { class: "v2-empty" }, `点击上方「刷新页面」加载「${pageSpec.title}」。`);
  }

  const markets = Array.isArray(payload.markets) ? payload.markets : [];
  const activeMarket = String(payload.activeMarket || "");
  const kpis = Array.isArray(payload.kpis) ? payload.kpis : [];
  const alerts = Array.isArray(payload.alerts) ? payload.alerts : [];
  const sections = Array.isArray(payload.sections) ? payload.sections : [];

  return h(
    "div",
    { class: "v2-native-page", "data-native-page": pageSpec.id },
    h(
      "div",
      { class: "v2-native-page__head" },
      h(
        "div",
        null,
        h("h4", { class: "v2-native-page__title" }, String(payload.title || pageSpec.title)),
        payload.subtitle ? h("p", { class: "v2-plugin-row__desc" }, String(payload.subtitle)) : null,
      ),
      markets.length > 0
        ? h(
            "div",
            { class: "v2-gov-filters", "aria-label": "市场切换" },
            markets.map((mkt) =>
              h(
                "button",
                {
                  key: mkt,
                  type: "button",
                  "data-action": "plugin-page-market",
                  "data-plugin-id": pluginId,
                  "data-page-id": pageSpec.id,
                  "data-market": mkt,
                  "aria-pressed": String(activeMarket === mkt),
                },
                mkt,
              ),
            ),
          )
        : null,
    ),
    kpis.length > 0
      ? h(
          "div",
          { class: "v2-kpis" },
          kpis.map((k, idx) =>
            h(
              "div",
              { key: `${k.label}-${idx}`, class: `v2-kpi${k.tone ? ` v2-kpi--${k.tone}` : ""}` },
              h("span", { class: "v2-kpi__label" }, String(k.label || "")),
              h("strong", { class: "v2-kpi__value" }, String(k.value ?? "—")),
            ),
          ),
        )
      : null,
    alerts.length > 0
      ? h(
          "div",
          { class: "v2-native-alerts" },
          alerts.map((al, idx) =>
            h(
              "div",
              {
                key: `al-${idx}`,
                class: `v2-alert v2-alert--${al.tone === "danger" ? "danger" : al.tone === "warning" ? "warning" : "info"}`,
              },
              String(al.text || ""),
            ),
          ),
        )
      : null,
    sections.map((sec, sIdx) => {
      if (!sec || typeof sec !== "object") return null;
      if (sec.kind === "svg_line") return renderSvgLineChartVNode(sec, `sec-${sIdx}`);
      if (sec.kind === "svg_rrg") return renderSvgRrgChartVNode(sec, `sec-${sIdx}`);
      if (sec.kind === "table") {
        const cols = Array.isArray(sec.columns) ? sec.columns : [];
        const rows = Array.isArray(sec.rows) ? sec.rows : [];
        return h(
          "div",
          { key: `sec-${sIdx}`, class: "v2-native-section" },
          sec.title ? h("h5", { class: "v2-plugin-subhead" }, String(sec.title)) : null,
          rows.length === 0
            ? h("p", { class: "v2-empty" }, "暂无数据")
            : h(
                "div",
                { class: "v2-table-wrap" },
                h(
                  "table",
                  { class: "v2-table" },
                  h(
                    "thead",
                    null,
                    h("tr", null, cols.map((c, ci) => h("th", { key: `th-${ci}` }, String(c)))),
                  ),
                  h(
                    "tbody",
                    null,
                    rows.map((row, ri) =>
                      h(
                        "tr",
                        { key: `tr-${ri}` },
                        (Array.isArray(row) ? row : []).map((cell, ci) =>
                          h("td", { key: `td-${ci}`, class: ci === 0 ? "v2-mono" : "" }, String(cell ?? "—")),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
        );
      }
      if (sec.kind === "kv") {
        const items = Array.isArray(sec.items)
          ? sec.items
          : (sec.entries && typeof sec.entries === "object"
            ? Object.entries(sec.entries).map(([label, value]) => ({ label, value }))
            : []);
        return h(
          "div",
          { key: `sec-${sIdx}`, class: "v2-native-section" },
          sec.title ? h("h5", { class: "v2-plugin-subhead" }, String(sec.title)) : null,
          items.length === 0
            ? h("p", { class: "v2-empty" }, "暂无数据")
            : h(
                "div",
                { class: "v2-kpis" },
                items.map((item, ii) =>
                  h(
                    "div",
                    { key: `kv-${ii}`, class: `v2-kpi${item?.tone ? ` v2-kpi--${item.tone}` : ""}` },
                    h("span", { class: "v2-kpi__label" }, String(item?.label || "")),
                    h("strong", { class: "v2-kpi__value" }, String(item?.value ?? "—")),
                  ),
                ),
              ),
        );
      }
      if ((sec.kind === "markdown" || sec.kind === "text") && sec.text) {
        return h(
          "div",
          { key: `sec-${sIdx}`, class: "v2-native-section" },
          sec.title ? h("h5", { class: "v2-plugin-subhead" }, String(sec.title)) : null,
          h("pre", { class: "v2-plugin-slash-output" }, String(sec.text)),
        );
      }
      return null;
    }),
  );
}

function renderPagesSubtabVNode(entry, state, isBusy) {
  const manifest = entry.manifest || {};
  const id = String(manifest.id || "");
  const enabled = manifest.enabled !== false;
  const pages = Array.isArray(entry.pages) && entry.pages.length > 0
    ? entry.pages
    : (manifest.sidecar
      ? [{ id: "sidecar", title: "插件工作台", kind: "embed", path: `/plugins/${encodeURIComponent(id)}/sidecar/` }]
      : []);

  if (pages.length === 0) {
    return h(
      "div",
      { class: "v2-plugin-subpanel", "data-subpanel": "pages" },
      h("p", { class: "v2-empty" }, "该插件未声明 pages 或 sidecar 业务页面；可切换至「能力与指令」查看。"),
    );
  }

  const activePageId = state.activePageIds?.[id] || pages[0].id;
  const activePage = pages.find((p) => p.id === activePageId) || pages[0];
  const cacheKey = `${id}:${activePage.id}`;
  const payload = state.pagePayloads?.[cacheKey] || null;
  const loading = Boolean(state.pageLoadingKey === cacheKey);
  const error = state.pageErrors?.[cacheKey] || null;
  const sidecarProc = (entry.processes || []).find((p) => p.processId === "sidecar") || entry.sidecar;

  return h(
    "div",
    { class: "v2-plugin-subpanel", "data-subpanel": "pages" },
    h(
      "div",
      { class: "v2-plugin-page-bar" },
      h(
        "div",
        { class: "v2-gov-filters", role: "tablist", "aria-label": "插件业务页面" },
        pages.map((p) =>
          h(
            "button",
            {
              key: p.id,
              type: "button",
              "data-action": "plugin-select-page",
              "data-plugin-id": id,
              "data-page-id": p.id,
              "aria-pressed": String(activePage.id === p.id),
            },
            p.kind === "embed" ? `${p.title} ↗` : p.title,
          ),
        ),
      ),
      activePage.kind === "native"
        ? h(
            "button",
            {
              type: "button",
              class: "v2-btn-inline",
              "data-action": "plugin-page-refresh",
              "data-plugin-id": id,
              "data-page-id": activePage.id,
              disabled: loading || !enabled,
            },
            loading ? "加载中…" : "刷新页面",
          )
        : h(
            "a",
            {
              class: "v2-btn-link v2-btn-inline",
              href: activePage.path,
              target: "_blank",
              rel: "noopener noreferrer",
            },
            "新标签独立打开 ↗",
          ),
    ),
    !enabled
      ? h("div", { class: "v2-alert v2-alert--warning" }, "插件当前已停用，启用后即可加载实时业务页面。")
      : activePage.kind === "embed"
        ? h(
            "div",
            { class: "v2-plugin-embed-wrap", "data-embed-page": activePage.id },
            h(
              "div",
              { class: "v2-plugin-embed-bar" },
              h("span", { class: "v2-mono" }, `内嵌路径：${activePage.path}`),
              h(
                "span",
                { class: `v2-badge v2-badge--${sidecarProc?.running ? "ok" : "muted"}` },
                sidecarProc?.running ? `进程运行中 PID ${sidecarProc.pid || "?"} :${sidecarProc.port || ""}` : "按需访问时自动唤醒",
              ),
              h(
                "button",
                {
                  type: "button",
                  class: "v2-btn-inline",
                  "data-action": "plugin-proc-ctrl",
                  "data-plugin-id": id,
                  "data-process-id": "sidecar",
                  "data-proc-op": "restart",
                  disabled: isBusy,
                },
                "重启工作台进程",
              ),
            ),
            h("iframe", {
              class: "v2-plugin-embed-frame",
              src: activePage.path,
              title: `${manifest.name || id} - ${activePage.title}`,
            }),
          )
        : renderNativePageBodyVNode(id, activePage, payload, loading, error),
  );
}

function renderProcessesSubtabVNode(entry, state, isBusy) {
  const manifest = entry.manifest || {};
  const id = String(manifest.id || "");
  const enabled = manifest.enabled !== false;
  const processes = Array.isArray(entry.processes) ? entry.processes : [];
  const procLogs = state.procLogs && typeof state.procLogs === "object" ? state.procLogs : {};

  if (processes.length === 0) {
    return h(
      "div",
      { class: "v2-plugin-subpanel", "data-subpanel": "processes" },
      h("p", { class: "v2-empty" }, "该插件未声明托管进程（processes / sidecar）。"),
    );
  }

  return h(
    "div",
    { class: "v2-plugin-subpanel", "data-subpanel": "processes" },
    h(
      "ul",
      { class: "v2-plugin-list" },
      processes.map((proc) => {
        const pid = String(proc.processId || "sidecar");
        const running = Boolean(proc.running);
        const logKey = `${id}:${pid}`;
        const logs = procLogs[logKey];

        return h(
          "li",
          { key: pid, class: "v2-plugin-row", "data-process-id": pid, "data-process-running": String(running) },
          h(
            "div",
            { class: "v2-plugin-row__head" },
            h("strong", null, String(proc.name || pid)),
            h("code", { class: "v2-mono" }, pid),
            h("span", { class: `v2-badge v2-badge--${running ? "ok" : "muted"}` }, running ? "● 运行中" : "○ 已休眠 / 停止"),
            running && proc.pid ? h("span", { class: "v2-badge" }, `PID ${proc.pid}`) : null,
            running && proc.port ? h("span", { class: "v2-badge" }, `127.0.0.1:${proc.port}`) : null,
            !running && proc.lastExitCode !== null && proc.lastExitCode !== undefined
              ? h("span", { class: `v2-badge v2-badge--${proc.lastExitCode === 0 ? "muted" : "warning"}` }, `上次退出码 ${proc.lastExitCode}`)
              : null,
            h("span", { class: "v2-badge v2-badge--muted" }, `空闲休眠 ${proc.idleSleepMinutes ?? 15}m`),
          ),
          proc.description ? h("p", { class: "v2-plugin-row__desc" }, String(proc.description)) : null,
          h(
            "div",
            { class: "v2-plugin-row__meta" },
            proc.startedAt ? h("span", { class: "v2-mono" }, `启动于：${formatTimestamp(proc.startedAt)}`) : null,
            proc.lastAccessAt ? h("span", { class: "v2-mono" }, `最后活跃：${formatTimestamp(proc.lastAccessAt)}`) : null,
            proc.healthPath ? h("span", { class: "v2-mono" }, `探针：${proc.healthPath}`) : null,
            h("span", { class: "v2-mono" }, `日志缓冲：${proc.logCount ?? 0} 行`),
          ),
          h(
            "div",
            { class: "v2-plugin-row__actions" },
            !running
              ? h(
                  "button",
                  {
                    type: "button",
                    class: "v2-btn--primary",
                    "data-action": "plugin-proc-ctrl",
                    "data-plugin-id": id,
                    "data-process-id": pid,
                    "data-proc-op": "start",
                    disabled: isBusy || !enabled,
                  },
                  "启动进程",
                )
              : null,
            running
              ? h(
                  "button",
                  {
                    type: "button",
                    "data-action": "plugin-proc-ctrl",
                    "data-plugin-id": id,
                    "data-process-id": pid,
                    "data-proc-op": "restart",
                    disabled: isBusy || !enabled,
                  },
                  "重启进程",
                )
              : null,
            running
              ? h(
                  "button",
                  {
                    type: "button",
                    class: "v2-btn--danger",
                    "data-action": "plugin-proc-ctrl",
                    "data-plugin-id": id,
                    "data-process-id": pid,
                    "data-proc-op": "stop",
                    disabled: isBusy,
                  },
                  "停止进程",
                )
              : null,
            h(
              "button",
              {
                type: "button",
                "data-action": "plugin-proc-logs",
                "data-plugin-id": id,
                "data-process-id": pid,
                disabled: isBusy,
              },
              logs ? "刷新实时日志" : "查看进程日志",
            ),
          ),
          Array.isArray(logs)
            ? h(
                "pre",
                { class: "v2-plugin-slash-output", "data-process-logs": pid },
                logs.length > 0 ? logs.join("\n") : "(暂无日志输出)",
              )
            : null,
        );
      }),
    ),
  );
}

function renderTasksSubtabVNode(entry, state, isBusy) {
  const manifest = entry.manifest || {};
  const id = String(manifest.id || "");
  const enabled = manifest.enabled !== false;
  const globalTasksEnabled = enabled && manifest.tasksEnabled !== false;
  const tasks = Array.isArray(entry.tasks) ? entry.tasks : [];
  const lastResult = state.pluginLastResults?.[id] || null;

  return h(
    "div",
    { class: "v2-plugin-subpanel", "data-subpanel": "tasks" },
    h(
      "div",
      { class: "v2-plugin-subhead-row" },
      h("h4", { class: "v2-plugin-subhead" }, `定时任务调度台 (${tasks.length} 项显式任务)`),
      h(
        "div",
        { class: "v2-plugin-row__actions" },
        manifest.collector
          ? h(
              "button",
              {
                type: "button",
                "data-action": "plugin-tasks-toggle",
                "data-plugin-id": id,
                "data-next-tasks-enabled": globalTasksEnabled ? "false" : "true",
                disabled: isBusy || !enabled,
              },
              globalTasksEnabled ? "总开关：暂停 Pulse 定时驱动" : "总开关：恢复 Pulse 定时驱动",
            )
          : null,
        manifest.collector
          ? h(
              "button",
              {
                type: "button",
                class: "v2-btn--primary",
                "data-action": "plugin-run",
                "data-plugin-id": id,
                disabled: isBusy || !enabled,
              },
              isBusy ? "执行中…" : "立即执行一次 Pulse 采集",
            )
          : null,
      ),
    ),
    lastResult
      ? h(
          "div",
          { class: "v2-alert v2-alert--info" },
          typeof lastResult === "string" ? lastResult : lastResult.summaryText,
        )
      : null,
    tasks.length === 0
      ? h("p", { class: "v2-empty" }, "该插件未在清单中声明显式 tasks 列表（仅使用 collector.preCollect）。")
      : h(
          "ul",
          { class: "v2-plugin-list" },
          tasks.map((task) => {
            const tid = String(task.id);
            const taskOn = task.enabled !== false;
            const st = task.state || null;
            const statusTone = !st ? "muted" : st.lastStatus === "ok" ? "ok" : "danger";
            const statusText = !st
              ? "尚未手动触发"
              : `${st.lastStatus === "ok" ? "✓ 成功" : `✕ ${st.lastStatus}`} (${Math.round((st.lastDurationMs || 0) / 100) / 10}s)`;

            return h(
              "li",
              { key: tid, class: `v2-plugin-row${taskOn ? "" : " is-disabled"}`, "data-task-id": tid },
              h(
                "div",
                { class: "v2-plugin-row__head" },
                h("strong", null, String(task.name || tid)),
                h("code", { class: "v2-mono" }, tid),
                h("span", { class: "v2-badge" }, String(task.schedule || "按需")),
                h("span", { class: `v2-badge v2-badge--${taskOn ? "ok" : "muted"}` }, taskOn ? "已开启" : "已停用"),
                h("span", { class: `v2-badge v2-badge--${statusTone}` }, statusText),
                st?.lastRunAt ? h("span", { class: "v2-mono v2-plugin-dir" }, formatTimestamp(st.lastRunAt)) : null,
              ),
              task.description ? h("p", { class: "v2-plugin-row__desc" }, String(task.description)) : null,
              h("div", { class: "v2-plugin-row__meta" }, h("span", { class: "v2-mono" }, `命令：${(task.command || []).join(" ")}`)),
              st?.lastOutputPreview
                ? h("pre", { class: "v2-plugin-task-preview" }, String(st.lastOutputPreview))
                : null,
              h(
                "div",
                { class: "v2-plugin-row__actions" },
                h(
                  "button",
                  {
                    type: "button",
                    "data-action": "plugin-task-toggle",
                    "data-plugin-id": id,
                    "data-task-id": tid,
                    "data-next-enabled": taskOn ? "false" : "true",
                    disabled: isBusy,
                  },
                  taskOn ? "停用该任务" : "启用该任务",
                ),
                h(
                  "button",
                  {
                    type: "button",
                    class: "v2-btn--primary",
                    "data-action": "plugin-task-run",
                    "data-plugin-id": id,
                    "data-task-id": tid,
                    disabled: isBusy || !enabled,
                  },
                  isBusy ? "运行中…" : "立即运行此任务",
                ),
              ),
            );
          }),
        ),
  );
}

function renderConfigSubtabVNode(entry, isBusy) {
  const manifest = entry.manifest || {};
  const id = String(manifest.id || "");
  const configFile = entry.configFile || null;

  if (!manifest.configFile) {
    return h(
      "div",
      { class: "v2-plugin-subpanel", "data-subpanel": "config" },
      h("p", { class: "v2-empty" }, "该插件未声明 configFile 槽位。"),
    );
  }

  const data = configFile?.data && typeof configFile.data === "object" ? configFile.data : {};
  const declaredKeys = Array.isArray(manifest.configFile.editableKeys) && manifest.configFile.editableKeys.length > 0
    ? manifest.configFile.editableKeys
    : Object.keys(data);
  const editableSet = new Set(declaredKeys);
  const readonlyEntries = Object.entries(data).filter(([k]) => !editableSet.has(k));

  const fields = declaredKeys.map((key) => {
    const val = Object.hasOwn(data, key) ? data[key] : "";
    const kind = inferConfigValueKind(val);
    let control;

    if (kind === "boolean") {
      control = h(
        "label",
        { class: "v2-plugin-checkbox" },
        h("input", {
          type: "checkbox",
          name: key,
          checked: Boolean(val),
          "data-value-kind": "boolean",
          disabled: isBusy,
        }),
        h("span", null, val ? "已开启 (true)" : "已关闭 (false)"),
      );
    } else if (kind === "number") {
      control = h("input", {
        type: "number",
        step: "any",
        name: key,
        value: String(val),
        "data-value-kind": "number",
        disabled: isBusy,
      });
    } else if (kind === "array") {
      control = h("input", {
        type: "text",
        name: key,
        value: val.join(", "),
        placeholder: "逗号分隔，如 CNY, HKD, USD, GLOBAL",
        "data-value-kind": "array",
        disabled: isBusy,
      });
    } else if (kind === "json") {
      control = h(
        "textarea",
        { name: key, rows: "3", "data-value-kind": "json", disabled: isBusy },
        JSON.stringify(val, null, 2),
      );
    } else {
      control = h("input", {
        type: "text",
        name: key,
        value: val === undefined || val === null ? "" : String(val),
        "data-value-kind": "string",
        disabled: isBusy,
      });
    }

    return h(
      "div",
      { key, class: "v2-plugin-field", "data-config-key": key },
      h(
        "div",
        { class: "v2-plugin-field__label" },
        h("code", { class: "v2-mono" }, key),
        h("span", { class: "v2-badge v2-badge--muted" }, kind),
      ),
      control,
    );
  });

  return h(
    "div",
    { class: "v2-plugin-subpanel", "data-subpanel": "config", "data-section": "plugin-config" },
    h(
      "div",
      { class: "v2-plugin-subhead-row" },
      h("h4", { class: "v2-plugin-subhead" }, "可编辑配置项（受 editableKeys 白名单保护）"),
      h("code", { class: "v2-mono v2-plugin-config-path" }, configFile?.path || manifest.configFile.path),
    ),
    !configFile?.exists
      ? h("div", { class: "v2-alert v2-alert--warning" }, "配置文件尚未创建，保存后将按 0600 权限原子生成。")
      : null,
    h(
      "form",
      { class: "v2-plugin-config-form", "data-form": "plugin-config", "data-plugin-id": id, method: "post" },
      h("div", { class: "v2-plugin-field-grid" }, fields),
      h(
        "div",
        { class: "v2-plugin-config-actions" },
        h("button", { type: "submit", class: "v2-btn--primary", "data-action": "save-plugin-config", disabled: isBusy }, isBusy ? "保存中…" : "保存配置"),
        h("button", { type: "button", "data-action": "plugin-reload-config", "data-plugin-id": id, disabled: isBusy }, "重新读取磁盘配置"),
      ),
    ),
    readonlyEntries.length > 0
      ? h(
          "div",
          { class: "v2-plugin-readonly-keys" },
          h("span", { class: "v2-plugin-readonly-keys__title" }, "只读保留字段（不被表单覆盖）："),
          readonlyEntries.map(([k, v]) => h("code", { key: k, class: "v2-mono v2-plugin-ro-pill" }, `${k}=${JSON.stringify(v)}`)),
        )
      : null,
  );
}

function renderConsoleSubtabVNode(entry, state, isBusy) {
  const manifest = entry.manifest || {};
  const id = String(manifest.id || "");
  const enabled = manifest.enabled !== false;
  const slots = Array.isArray(entry.health?.slots) ? entry.health.slots : [];
  const slashOutput = state.pluginSlashOutputs?.[id] || null;
  const presets = extractSlashPresets(manifest.slashCommand);

  const slotCards = [];
  if (manifest.pages?.length) slotCards.push({ key: "pages", title: `Pages 原生/内嵌页 (${manifest.pages.length})`, lines: manifest.pages.map((p) => `${p.id} [${p.kind}] — ${p.title}`) });
  if (entry.processes?.length) slotCards.push({ key: "processes", title: `Processes 托管进程 (${entry.processes.length})`, lines: entry.processes.map((p) => `${p.processId}: ${p.running ? `PID ${p.pid}` : "stopped"}`) });
  if (entry.tasks?.length) slotCards.push({ key: "tasks", title: `Tasks 定时任务 (${entry.tasks.length})`, lines: entry.tasks.map((t) => `${t.id} (${t.schedule})`) });
  if (manifest.collector) slotCards.push({ key: "collector", title: "Collector 信号采集", lines: [`source=${manifest.collector.source || id}`, (manifest.collector.command || []).join(" ")] });
  if (manifest.mcp) slotCards.push({ key: "mcp", title: "MCP 协议工具", lines: [`readonly: ${(manifest.mcp.readonlyCommand || []).join(" ")}`] });
  if (manifest.actions) slotCards.push({ key: "actions", title: `Actions 审批动作 (${manifest.actions.allow?.length || 0})`, lines: (manifest.actions.allow || []).slice(0, 8) });
  if (manifest.slashCommand) slotCards.push({ key: "slashCommand", title: `Slash /${manifest.slashCommand.prefix}`, lines: [manifest.slashCommand.help || ""] });
  if (manifest.configFile) slotCards.push({ key: "configFile", title: "ConfigFile", lines: [entry.configFile?.path || manifest.configFile.path] });

  return h(
    "div",
    { class: "v2-plugin-subpanel", "data-subpanel": "console" },
    manifest.slashCommand
      ? h(
          "div",
          { class: "v2-plugin-slash-box", "data-section": "plugin-slash" },
          h("h4", { class: "v2-plugin-subhead" }, `快捷指令台 (/${manifest.slashCommand.prefix})`),
          manifest.slashCommand.help ? h("p", { class: "v2-plugin-row__desc" }, String(manifest.slashCommand.help)) : null,
          h(
            "div",
            { class: "v2-plugin-slash-presets" },
            presets.map((cmd) =>
              h(
                "button",
                {
                  key: cmd,
                  type: "button",
                  class: "v2-btn-inline",
                  "data-action": "plugin-slash-preset",
                  "data-plugin-id": id,
                  "data-slash-args": cmd,
                  disabled: isBusy || !enabled,
                },
                `/${manifest.slashCommand.prefix} ${cmd}`,
              ),
            ),
          ),
          h(
            "form",
            { class: "v2-follow-up", "data-form": "plugin-slash", "data-plugin-id": id, method: "post" },
            h("input", {
              type: "text",
              name: "argsText",
              placeholder: `输入 /${manifest.slashCommand.prefix} 参数，如 rrg USD 或 walkforward USD`,
              disabled: isBusy || !enabled,
            }),
            h("button", { type: "submit", class: "v2-btn--primary", disabled: isBusy || !enabled }, isBusy ? "执行中…" : "执行指令"),
          ),
          slashOutput ? h("pre", { class: "v2-plugin-slash-output", "data-plugin-slash-output": id }, String(slashOutput)) : null,
        )
      : null,
    h(
      "div",
      { class: "v2-plugin-slots", "data-section": "plugin-slots" },
      h("h4", { class: "v2-plugin-subhead" }, `Overload 清单能力槽位 (${slots.length})`),
      h(
        "div",
        { class: "v2-plugin-slot-grid" },
        slotCards.map((card) =>
          h(
            "div",
            { key: card.key, class: "v2-plugin-slot-card", "data-slot": card.key },
            h("div", { class: "v2-plugin-slot-card__head" }, h("strong", null, card.title)),
            h("ul", { class: "v2-plugin-slot-card__lines" }, card.lines.map((line, i) => h("li", { key: `${card.key}-${i}`, class: "v2-mono" }, line))),
          ),
        ),
      ),
    ),
  );
}

/** Builds the top-level Plugins Platform View VNode (Pages · Processes · Tasks · Config · Console). */
export function PluginsViewVNode(state = {}) {
  const list = Array.isArray(state.plugins) ? state.plugins : [];
  const errors = Array.isArray(state.pluginErrors) ? state.pluginErrors : [];
  const busySet = new Set(Array.isArray(state.pluginBusyIds) ? state.pluginBusyIds : []);
  const pluginsDir = state.pluginsDir ? String(state.pluginsDir) : "~/.overload/plugins";

  const enabledCount = list.filter((p) => p?.manifest?.enabled !== false).length;
  const totalTasks = list.reduce((sum, p) => sum + (Array.isArray(p?.tasks) ? p.tasks.length : 0), 0);
  const runningProcs = list.reduce(
    (sum, p) => sum + (Array.isArray(p?.processes) ? p.processes.filter((x) => x.running).length : (p?.sidecar?.running ? 1 : 0)),
    0,
  );

  const selectedEntry =
    list.find((p) => String(p?.manifest?.id || "") === String(state.selectedPluginId || ""))
    || list[0]
    || null;

  const activeSubtab = PLUGIN_SUBTABS.some((t) => t.id === state.activeSubtab) ? state.activeSubtab : "pages";

  const header = h(
    "header",
    { class: "v2-gov-header" },
    h(
      "div",
      { class: "v2-plugin-row__head" },
      h("h2", null, "Plugins 统一插件平台"),
      h("span", { class: "v2-count-pill" }, `${enabledCount}/${list.length} 启用`),
      h("code", { class: "v2-mono v2-plugin-dir" }, pluginsDir),
    ),
    h(
      "div",
      { class: "v2-plugin-row__actions" },
      h("span", { class: "v2-badge" }, `进程运行中 ${runningProcs}`),
      h("span", { class: "v2-badge" }, `定时任务 ${totalTasks}`),
      h("button", { type: "button", class: "v2-btn-inline", "data-action": "refresh-plugins" }, "刷新全部"),
    ),
  );

  const errorBanner = errors.length > 0
    ? h(
        "div",
        { class: "v2-alert v2-alert--danger", "data-plugin-load-errors": String(errors.length) },
        `插件清单加载异常 (${errors.length})：` + errors.map((e) => `${e.file}: ${e.error}`).join("；"),
      )
    : null;

  if (list.length === 0) {
    return h(
      "div",
      { class: "v2-plugins-view", "data-view": "plugins", "data-section": "plugins" },
      header,
      errorBanner,
      h("section", { class: "v2-gov-section" }, h("p", { class: "v2-empty" }, `暂无已安装插件（可将符合 Overload 规范的 *.json 清单放入 ${pluginsDir}）`)),
    );
  }

  const sidebarItems = list.map((entry, idx) => {
    const manifest = entry?.manifest || {};
    const health = entry?.health || {};
    const id = String(manifest.id || `plugin-${idx}`);
    const enabled = manifest.enabled !== false;
    const isSelected = selectedEntry && String(selectedEntry.manifest?.id) === id;
    const procCount = Array.isArray(entry.processes) ? entry.processes.filter((p) => p.running).length : 0;
    const pageCount = Array.isArray(entry.pages) ? entry.pages.length : 0;
    const taskCount = Array.isArray(entry.tasks) ? entry.tasks.length : 0;

    return h(
      "li",
      { key: id, class: `v2-plugin-card${isSelected ? " is-selected" : ""}${enabled ? "" : " is-disabled"}`, "data-plugin-id": id },
      h(
        "button",
        {
          type: "button",
          class: "v2-plugin-card__trigger",
          "data-action": "select-plugin",
          "data-plugin-id": id,
          "aria-current": isSelected ? "true" : "false",
        },
        h(
          "div",
          { class: "v2-plugin-row__head" },
          h("strong", null, String(manifest.name || id)),
          h("code", { class: "v2-mono" }, id),
          manifest.version ? h("span", { class: "v2-badge v2-badge--muted" }, `v${manifest.version}`) : null,
        ),
        h(
          "div",
          { class: "v2-plugin-card__badges" },
          manifest.category ? h("span", { class: "v2-badge" }, String(manifest.category)) : null,
          h("span", { class: `v2-badge v2-badge--${enabled ? "ok" : "muted"}` }, enabled ? "✓ 启用" : "停用"),
          pageCount > 0 ? h("span", { class: "v2-badge v2-badge--muted" }, `${pageCount} 页`) : null,
          taskCount > 0 ? h("span", { class: "v2-badge v2-badge--muted" }, `${taskCount} 任务`) : null,
          procCount > 0 ? h("span", { class: "v2-badge v2-badge--ok" }, `${procCount} 进程运行`) : null,
          health.ok === false ? h("span", { class: "v2-badge v2-badge--danger" }, "⚠ 异常") : null,
        ),
      ),
    );
  });

  const detailManifest = selectedEntry?.manifest || {};
  const detailId = String(detailManifest.id || "");
  const detailEnabled = detailManifest.enabled !== false;
  const detailBusy = busySet.has(detailId);
  const detailIssues = Array.isArray(selectedEntry?.health?.issues) ? selectedEntry.health.issues : [];

  let subtabBody = null;
  if (selectedEntry) {
    if (activeSubtab === "processes") subtabBody = renderProcessesSubtabVNode(selectedEntry, state, detailBusy);
    else if (activeSubtab === "tasks") subtabBody = renderTasksSubtabVNode(selectedEntry, state, detailBusy);
    else if (activeSubtab === "config") subtabBody = renderConfigSubtabVNode(selectedEntry, detailBusy);
    else if (activeSubtab === "console") subtabBody = renderConsoleSubtabVNode(selectedEntry, state, detailBusy);
    else subtabBody = renderPagesSubtabVNode(selectedEntry, state, detailBusy);
  }

  return h(
    "div",
    { class: "v2-plugins-view", "data-view": "plugins", "data-section": "plugins" },
    header,
    errorBanner,
    h(
      "div",
      { class: "v2-plugins-layout" },
      h("ul", { class: "v2-plugins-sidebar", "aria-label": "已安装插件列表" }, sidebarItems),
      selectedEntry
        ? h(
            "div",
            { class: "v2-plugin-detail", "data-plugin-detail": detailId, "data-active-subtab": activeSubtab },
            h(
              "div",
              { class: "v2-plugin-detail__head" },
              h(
                "div",
                { class: "v2-plugin-subhead-row" },
                h(
                  "div",
                  { class: "v2-plugin-row__head" },
                  h("strong", { class: "v2-plugin-detail__title" }, String(detailManifest.name || detailId)),
                  h("code", { class: "v2-mono" }, detailId),
                  detailManifest.version ? h("span", { class: "v2-badge v2-badge--muted" }, `v${detailManifest.version}`) : null,
                  detailManifest.readOnlyByDefault !== false ? h("span", { class: "v2-badge v2-badge--ok" }, "默认只读安全") : null,
                ),
                h(
                  "button",
                  {
                    type: "button",
                    "data-action": "plugin-toggle",
                    "data-plugin-id": detailId,
                    "data-next-enabled": detailEnabled ? "false" : "true",
                    disabled: detailBusy,
                  },
                  detailEnabled ? "停用插件" : "启用插件",
                ),
              ),
              detailManifest.description ? h("p", { class: "v2-plugin-row__desc" }, String(detailManifest.description)) : null,
              h(
                "div",
                { class: "v2-plugin-row__meta" },
                detailManifest.cwd ? h("span", { class: "v2-mono" }, `目录：${detailManifest.cwd}`) : null,
                selectedEntry.manifestPath ? h("span", { class: "v2-mono" }, `清单：${selectedEntry.manifestPath}`) : null,
              ),
              detailIssues.length > 0
                ? h("div", { class: "v2-alert v2-alert--warning" }, `健康检查问题：${detailIssues.join("；")}`)
                : null,
            ),
            h(
              "nav",
              { class: "v2-plugin-subtabs", role: "tablist", "aria-label": "插件功能视图" },
              PLUGIN_SUBTABS.map((tab) =>
                h(
                  "button",
                  {
                    key: tab.id,
                    type: "button",
                    role: "tab",
                    class: `v2-plugin-subtab${activeSubtab === tab.id ? " is-active" : ""}`,
                    "data-action": "plugin-subtab",
                    "data-subtab": tab.id,
                    "aria-selected": String(activeSubtab === tab.id),
                  },
                  tab.label,
                ),
              ),
            ),
            subtabBody,
          )
        : null,
    ),
  );
}

/** Backward-compatible aliases. */
export const PluginsPanelVNode = PluginsViewVNode;
export function renderPluginsPanel(state = {}) {
  return renderToString(PluginsViewVNode(state));
}

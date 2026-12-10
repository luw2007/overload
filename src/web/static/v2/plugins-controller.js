/**
 * Unified Plugins platform controller for Overload 2.0 Workbench.
 * Owns plugin list refresh, native page loading, process control/logs,
 * explicit task scheduling/run, config form persistence, and slash execution.
 */

import { parsePluginConfigForm } from "./views/plugins.js";

export function createPluginsController({
  api,
  pluginsState,
  getShellState,
  updateShell,
  render,
  syncUrl,
  showToast,
  enterAuthGate,
  errorText,
}) {
  async function loadPage(pluginId, pageId, { force = false, market } = {}) {
    const id = String(pluginId || "").trim();
    if (!id) return;
    const entry = (pluginsState.plugins || []).find((p) => String(p?.manifest?.id) === id);
    if (!entry || entry.manifest?.enabled === false) return;
    const pages = Array.isArray(entry.pages) ? entry.pages : [];
    const targetPage = pages.find((p) => p.id === pageId) || pages[0];
    if (!targetPage) return;
    pluginsState.activePageIds[id] = targetPage.id;
    if (targetPage.kind !== "native") {
      render();
      return;
    }
    const cacheKey = `${id}:${targetPage.id}`;
    const selectedMarket = market ?? pluginsState.pageMarkets[id] ?? "";
    if (!force && pluginsState.pagePayloads[cacheKey] && !market) {
      render();
      return;
    }
    pluginsState.pageLoadingKey = cacheKey;
    pluginsState.pageErrors[cacheKey] = null;
    render();
    try {
      const query = selectedMarket ? { market: selectedMarket } : undefined;
      const res = await api.getPluginPage(id, targetPage.id, query);
      if (res?.page) {
        pluginsState.pagePayloads[cacheKey] = res.page;
        if (res.page.activeMarket) pluginsState.pageMarkets[id] = res.page.activeMarket;
      }
    } catch (err) {
      if (err?.status === 401) return enterAuthGate();
      pluginsState.pageErrors[cacheKey] = errorText(err, "加载原生页面失败");
    } finally {
      if (pluginsState.pageLoadingKey === cacheKey) pluginsState.pageLoadingKey = null;
      render();
    }
  }

  async function refresh({ reloadPage = false } = {}) {
    try {
      const res = await api.listPlugins();
      if (Array.isArray(res?.plugins)) pluginsState.plugins = res.plugins;
      if (typeof res?.pluginsDir === "string") pluginsState.pluginsDir = res.pluginsDir;
      pluginsState.pluginErrors = Array.isArray(res?.errors) ? res.errors : [];
      const shell = getShellState();
      if (shell.activeTab === "plugins" && shell.activeTargetId) {
        pluginsState.selectedPluginId = shell.activeTargetId;
      }
      if (!pluginsState.selectedPluginId && Array.isArray(res?.plugins) && res.plugins[0]?.manifest?.id) {
        pluginsState.selectedPluginId = res.plugins[0].manifest.id;
      }
      updateShell();
      render();
      syncUrl?.({ push: false });
      if (pluginsState.activeSubtab === "pages" && pluginsState.selectedPluginId) {
        const sid = pluginsState.selectedPluginId;
        void loadPage(sid, pluginsState.activePageIds[sid], { force: reloadPage });
      }
    } catch (err) {
      if (err?.status === 401) return enterAuthGate();
      throw err;
    }
  }

  async function handleSubmit(form, ev) {
    if (form?.dataset?.form === "plugin-config" && form.dataset.pluginId) {
      ev.preventDefault();
      const id = form.dataset.pluginId;
      if (pluginsState.pluginBusyIds.includes(id)) return true;
      const entry = (pluginsState.plugins || []).find((p) => String(p?.manifest?.id) === id);
      const editableKeys = entry?.manifest?.configFile?.editableKeys || [];
      const currentData = entry?.configFile?.data || {};
      const parsed = parsePluginConfigForm(form, editableKeys, currentData);
      if (!parsed.ok) {
        showToast(`配置校验失败：${parsed.errors.join("；")}`, { tone: "warn" });
        return true;
      }
      pluginsState.pluginBusyIds.push(id);
      render();
      try {
        const res = await api.updatePluginConfig(id, parsed.patch);
        await refresh({ reloadPage: true });
        const count = Array.isArray(res?.updatedKeys) ? res.updatedKeys.length : Object.keys(parsed.patch).length;
        showToast(`已保存插件 ${id} 的 ${count} 项配置`, { tone: "ok" });
      } catch (err) {
        showToast(`保存插件配置失败：${errorText(err, "请求异常")}`);
      } finally {
        pluginsState.pluginBusyIds = pluginsState.pluginBusyIds.filter((v) => v !== id);
        render();
      }
      return true;
    }
    if (form?.dataset?.form === "plugin-slash" && form.dataset.pluginId) {
      ev.preventDefault();
      const id = form.dataset.pluginId;
      const argsText = String(form.elements?.argsText?.value ?? "").trim();
      if (pluginsState.pluginBusyIds.includes(id)) return true;
      pluginsState.pluginBusyIds.push(id);
      render();
      try {
        const res = await api.runPluginSlash(id, argsText);
        pluginsState.pluginSlashOutputs[id] = res?.output || "(无输出)";
        showToast(`已执行 /${res?.prefix || id}${argsText ? ` ${argsText}` : ""}`, { tone: "ok" });
      } catch (err) {
        showToast(`执行插件指令失败：${errorText(err, "请求异常")}`);
      } finally {
        pluginsState.pluginBusyIds = pluginsState.pluginBusyIds.filter((v) => v !== id);
        render();
      }
      return true;
    }
    return false;
  }

  async function handleClick(action, target) {
    if (action === "select-plugin" && target.dataset.pluginId) {
      pluginsState.selectedPluginId = target.dataset.pluginId;
      updateShell({ activeTargetId: target.dataset.pluginId });
      render();
      syncUrl?.({ push: true });
      if (pluginsState.activeSubtab === "pages") {
        void loadPage(target.dataset.pluginId, pluginsState.activePageIds[target.dataset.pluginId]);
      }
      return true;
    }
    if (action === "plugin-subtab" && target.dataset.subtab) {
      pluginsState.activeSubtab = target.dataset.subtab;
      render();
      syncUrl?.({ push: true });
      if (target.dataset.subtab === "pages" && pluginsState.selectedPluginId) {
        const sid = pluginsState.selectedPluginId;
        void loadPage(sid, pluginsState.activePageIds[sid]);
      }
      return true;
    }
    if (action === "plugin-select-page" && target.dataset.pluginId && target.dataset.pageId) {
      pluginsState.activePageIds[target.dataset.pluginId] = target.dataset.pageId;
      syncUrl?.({ push: true });
      void loadPage(target.dataset.pluginId, target.dataset.pageId);
      return true;
    }
    if (action === "plugin-page-market" && target.dataset.pluginId && target.dataset.pageId && target.dataset.market) {
      pluginsState.pageMarkets[target.dataset.pluginId] = target.dataset.market;
      void loadPage(target.dataset.pluginId, target.dataset.pageId, { force: true, market: target.dataset.market });
      return true;
    }
    if (action === "plugin-page-refresh" && target.dataset.pluginId && target.dataset.pageId) {
      void loadPage(target.dataset.pluginId, target.dataset.pageId, { force: true });
      return true;
    }
    if (action === "refresh-plugins") {
      try {
        await refresh({ reloadPage: true });
        showToast("已刷新全部插件状态与页面", { tone: "ok" });
      } catch (err) {
        showToast(`刷新插件失败：${errorText(err, "请求异常")}`);
      }
      return true;
    }
    if (!action?.startsWith("plugin-") || !target.dataset.pluginId) return false;

    const { pluginId: id, nextEnabled, nextTasksEnabled, slashArgs, processId, procOp, taskId } = target.dataset;
    if (pluginsState.pluginBusyIds.includes(id)) return true;
    pluginsState.pluginBusyIds.push(id);
    render();
    try {
      let toastMsg = `插件 ${id} 操作已完成`;
      let needRefresh = true;
      switch (action) {
        case "plugin-toggle": {
          const on = nextEnabled === "true";
          await api.togglePlugin(id, on);
          toastMsg = on ? `已启用插件 ${id}` : `已停用插件 ${id}（并停止其全部进程）`;
          break;
        }
        case "plugin-tasks-toggle": {
          const on = nextTasksEnabled === "true";
          await api.togglePluginTasks(id, on);
          toastMsg = on ? `已开启插件 ${id} 的 Pulse 定时驱动` : `已暂停插件 ${id} 的 Pulse 定时驱动`;
          break;
        }
        case "plugin-proc-ctrl": {
          const pid = processId || "sidecar";
          const op = procOp || "start";
          const res = await api.controlPluginProcess(id, pid, op);
          const label = op === "start" ? "启动" : op === "restart" ? "重启" : "停止";
          toastMsg = `已${label}进程 ${id}:${pid}`;
          if (Array.isArray(res?.processes)) {
            pluginsState.plugins = pluginsState.plugins.map((p) =>
              String(p?.manifest?.id) === id ? { ...p, processes: res.processes, sidecar: res.sidecar ?? p.sidecar } : p,
            );
            needRefresh = false;
          }
          break;
        }
        case "plugin-proc-logs": {
          const pid = processId || "sidecar";
          const res = await api.getPluginProcessLogs(id, pid, 100);
          pluginsState.procLogs[`${id}:${pid}`] = Array.isArray(res?.lines) ? res.lines : [];
          toastMsg = `已拉取进程 ${id}:${pid} 最近日志 (${(res?.lines || []).length} 行)`;
          needRefresh = false;
          break;
        }
        case "plugin-task-toggle": {
          const on = nextEnabled === "true";
          const res = await api.togglePluginTask(id, taskId, on);
          if (Array.isArray(res?.tasks)) {
            pluginsState.plugins = pluginsState.plugins.map((p) =>
              String(p?.manifest?.id) === id ? { ...p, tasks: res.tasks } : p,
            );
            needRefresh = false;
          }
          toastMsg = on ? `已启用定时任务 ${taskId}` : `已停用定时任务 ${taskId}`;
          break;
        }
        case "plugin-task-run": {
          const res = await api.runPluginTask(id, taskId);
          if (Array.isArray(res?.tasks)) {
            pluginsState.plugins = pluginsState.plugins.map((p) =>
              String(p?.manifest?.id) === id ? { ...p, tasks: res.tasks } : p,
            );
            needRefresh = false;
          }
          toastMsg = res?.ok
            ? `定时任务 ${taskId} 执行成功 (${Math.round((res?.record?.lastDurationMs || 0) / 100) / 10}s)`
            : `定时任务 ${taskId} 执行异常：${res?.record?.lastStatus || "failed"}`;
          break;
        }
        case "plugin-run": {
          const runRes = await api.runPluginTasks(id);
          const { summary, items } = runRes || {};
          const detail = summary?.details ? `${summary.details}（信号 ${summary.count ?? 0} 条）` : `信号 ${summary?.count ?? 0} 条`;
          pluginsState.pluginLastResults[id] = {
            summaryText: `最近 Pulse 采集：${detail}`,
            items: Array.isArray(items) ? items : [],
          };
          toastMsg = `插件 ${id} 采集已执行：${detail}`;
          break;
        }
        case "plugin-reload-config": {
          const detail = await api.getPlugin(id);
          if (detail?.manifest?.id) {
            pluginsState.plugins = (pluginsState.plugins || []).map((p) =>
              String(p?.manifest?.id) === id ? { ...p, ...detail } : p,
            );
          }
          toastMsg = `已从磁盘重新读取插件 ${id} 配置`;
          needRefresh = false;
          break;
        }
        case "plugin-slash-preset": {
          const cmdRes = await api.runPluginSlash(id, slashArgs || "");
          pluginsState.pluginSlashOutputs[id] = cmdRes?.output || "(无输出)";
          toastMsg = `已执行 /${cmdRes?.prefix || id}${slashArgs ? ` ${slashArgs}` : ""}`;
          needRefresh = false;
          break;
        }
        default:
          return false;
      }
      if (needRefresh) await refresh();
      showToast(toastMsg, { tone: "ok" });
    } catch (err) {
      showToast(`插件操作失败：${errorText(err, "请求异常")}`);
    } finally {
      pluginsState.pluginBusyIds = pluginsState.pluginBusyIds.filter((v) => v !== id);
      render();
    }
    return true;
  }

  return { loadPage, refresh, handleSubmit, handleClick };
}

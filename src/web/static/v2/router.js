/**
 * Unified bidirectional URL router for Overload 2.0 Workbench.
 *
 * Canonical paths (copy-pasteable & lossless across reload / sharing):
 *   - /focus                                 -> Focus tab
 *   - /focus/:itemId                         -> Focus tab with opened item detail
 *   - /topics                                -> Unified Workstream (alias: /works)
 *   - /topics/:workId                        -> Workstream item (default subview: timeline)
 *   - /topics/:workId/:subview               -> Workstream item + subview (tasks|conversations|sessions)
 *     (?kind=topic|work|live)                -> Optional list filter
 *   - /memory                                -> Memory tab
 *   - /memory/:resource/:docId               -> Specific memory document (e.g. /memory/profile/owner)
 *   - /governance                            -> Governance tab
 *   - /governance/:filter                    -> Governance group (health|fabric|sessions)
 *   - /plugins                               -> Plugins platform
 *   - /plugins/:pluginId                     -> Specific plugin (default subtab: pages)
 *   - /plugins/:pluginId/:subtab             -> Plugin subtab (pages|processes|tasks|config|slash)
 *   - /plugins/:pluginId/pages/:pageId       -> Specific plugin page
 *
 * Also backwards-compatible with legacy `/?focus=...` deep links from `/auth/exchange`.
 */

import { resolveDeepLinkFocus } from "./shell.js";

const VALID_WORK_SUBVIEWS = new Set(["timeline", "tasks", "conversations", "sessions"]);
const VALID_WORK_FILTERS = new Set(["all", "topic", "work", "live"]);
const VALID_GOV_FILTERS = new Set(["all", "health", "fabric", "sessions"]);
const VALID_PLUGIN_SUBTABS = new Set(["pages", "processes", "tasks", "config", "slash"]);
const VALID_FOCUS_BUCKETS = new Set(["now", "inbox", "done"]);

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function encodeSeg(value) {
  return encodeURIComponent(String(value ?? "").trim());
}

/**
 * Parses `pathname` + `search` into a normalized Workbench route state.
 * @param {string} [pathname]
 * @param {string} [search]
 */
export function parseWorkbenchRoute(pathname = "/", search = "") {
  const rawPath = String(pathname || "/").split(/[?#]/)[0] || "/";
  const segments = rawPath
    .split("/")
    .filter(Boolean)
    .map(safeDecode);
  const params = new URLSearchParams(String(search || "").replace(/^\?/, ""));

  // 1. Explicit path segments take precedence over root `/`.
  if (segments.length > 0) {
    const head = segments[0].toLowerCase();

    if (head === "focus" || head === "dashboard" || head === "now" || head === "inbox" || head === "done") {
      const itemId = segments[1] || null;
      const queryBucket = (params.get("bucket") || "").toLowerCase();
      const focusBucket = head === "inbox" || head === "done"
        ? head
        : VALID_FOCUS_BUCKETS.has(queryBucket)
          ? queryBucket
          : "now";
      return Object.freeze({
        tab: "focus",
        targetId: itemId,
        focusBucket,
        workSubView: "timeline",
        workFilter: "all",
        governanceFilter: "all",
        pluginId: null,
        pluginSubtab: "pages",
        pluginPageId: null,
        source: "path",
      });
    }

    if (head === "topics" || head === "works") {
      const workId = segments[1] || null;
      const rawSub = (segments[2] || "").toLowerCase();
      const workSubView = VALID_WORK_SUBVIEWS.has(rawSub) ? rawSub : "timeline";
      const rawKind = (params.get("kind") || "").toLowerCase();
      const workFilter = VALID_WORK_FILTERS.has(rawKind) ? rawKind : "all";
      return Object.freeze({
        tab: "topics",
        targetId: workId,
        workSubView,
        workFilter,
        governanceFilter: "all",
        pluginId: null,
        pluginSubtab: "pages",
        pluginPageId: null,
        source: "path",
      });
    }

    if (head === "memory") {
      const docKey = segments.length >= 2 ? segments.slice(1).join("/") : null;
      return Object.freeze({
        tab: "memory",
        targetId: docKey,
        workSubView: "timeline",
        workFilter: "all",
        governanceFilter: "all",
        pluginId: null,
        pluginSubtab: "pages",
        pluginPageId: null,
        source: "path",
      });
    }

    if (head === "governance") {
      const rawFilter = (segments[1] || "").toLowerCase();
      const governanceFilter = VALID_GOV_FILTERS.has(rawFilter) ? rawFilter : "all";
      return Object.freeze({
        tab: "governance",
        targetId: null,
        workSubView: "timeline",
        workFilter: "all",
        governanceFilter,
        pluginId: null,
        pluginSubtab: "pages",
        pluginPageId: null,
        source: "path",
      });
    }

    if (head === "plugins") {
      const pluginId = segments[1] || null;
      const rawSub = (segments[2] || "").toLowerCase();
      const pluginSubtab = VALID_PLUGIN_SUBTABS.has(rawSub) ? rawSub : "pages";
      const pluginPageId = pluginSubtab === "pages" && segments[3] ? segments[3] : null;
      return Object.freeze({
        tab: "plugins",
        targetId: pluginId,
        workSubView: "timeline",
        workFilter: "all",
        governanceFilter: "all",
        pluginId,
        pluginSubtab,
        pluginPageId,
        source: "path",
      });
    }
  }

  // 2. Fallback: legacy `/?focus=...` deep link (e.g. from `/auth/exchange` or Feishu cards).
  const deepLink = resolveDeepLinkFocus(search);
  const rawHead = String(deepLink.rawFocus || "").split(/[:/]/)[0].trim().toLowerCase();
  const focusBucket = rawHead === "inbox" || rawHead === "done" ? rawHead : "now";
  return Object.freeze({
    tab: deepLink.tab,
    targetId: deepLink.targetId,
    focusBucket,
    workSubView: "timeline",
    workFilter: "all",
    governanceFilter: "all",
    pluginId: deepLink.tab === "plugins" ? deepLink.targetId : null,
    pluginSubtab: "pages",
    pluginPageId: null,
    source: deepLink.matched ? "query" : "default",
  });
}

/**
 * Serializes the current Workbench state into a canonical, copy-pasteable URL path (+ optional query).
 * @param {{
 *   activeTab?: string,
 *   activeTargetId?: string | null,
 *   openedFocusId?: string | null,
 *   workSubView?: string,
 *   workFilter?: string,
 *   memoryDocKey?: string | null,
 *   governanceFilter?: string,
 *   pluginId?: string | null,
 *   pluginSubtab?: string,
 *   pluginPageId?: string | null,
 * }} state
 */
export function buildWorkbenchPath(state = {}) {
  const tab = String(state.activeTab || "focus").toLowerCase();

  if (tab === "focus") {
    const itemId = state.openedFocusId || state.activeTargetId || null;
    const bucket = VALID_FOCUS_BUCKETS.has(String(state.focusBucket || "").toLowerCase())
      ? String(state.focusBucket).toLowerCase()
      : "now";
    const base = bucket === "inbox" ? "/inbox" : bucket === "done" ? "/done" : "/focus";
    return itemId ? `${base}/${encodeSeg(itemId)}` : base;
  }

  if (tab === "topics") {
    const workId = state.activeTargetId || null;
    const sub = VALID_WORK_SUBVIEWS.has(state.workSubView) ? state.workSubView : "timeline";
    const filter = VALID_WORK_FILTERS.has(state.workFilter) ? state.workFilter : "all";
    let path = "/topics";
    if (workId) {
      path += `/${encodeSeg(workId)}`;
      if (sub !== "timeline") path += `/${sub}`;
    }
    return filter !== "all" ? `${path}?kind=${encodeURIComponent(filter)}` : path;
  }

  if (tab === "memory") {
    const docKey = String(state.activeTargetId || state.memoryDocKey || "").trim();
    if (!docKey) return "/memory";
    const parts = docKey.split("/").filter(Boolean).map(encodeSeg);
    return parts.length > 0 ? `/memory/${parts.join("/")}` : "/memory";
  }

  if (tab === "governance") {
    const filter = VALID_GOV_FILTERS.has(state.governanceFilter) ? state.governanceFilter : "all";
    return filter !== "all" ? `/governance/${filter}` : "/governance";
  }

  if (tab === "plugins") {
    const pluginId = state.pluginId || state.activeTargetId || null;
    if (!pluginId) return "/plugins";
    const sub = VALID_PLUGIN_SUBTABS.has(state.pluginSubtab) ? state.pluginSubtab : "pages";
    const base = `/plugins/${encodeSeg(pluginId)}`;
    if (sub === "pages") {
      return state.pluginPageId ? `${base}/pages/${encodeSeg(state.pluginPageId)}` : base;
    }
    return `${base}/${sub}`;
  }

  return "/focus";
}

/**
 * Synchronizes browser address bar with the canonical Workbench route via History API.
 * Safe no-op in headless tests or when the URL already matches.
 */
export function syncBrowserUrl(state, { push = false, historyImpl = globalThis.history, locationImpl = globalThis.location } = {}) {
  if (!historyImpl || typeof historyImpl.replaceState !== "function") return null;
  const nextUrl = buildWorkbenchPath(state);
  const current = `${locationImpl?.pathname || "/"}${locationImpl?.search || ""}`;
  if (current === nextUrl) return nextUrl;
  try {
    if (push && typeof historyImpl.pushState === "function") {
      historyImpl.pushState(null, "", nextUrl);
    } else {
      historyImpl.replaceState(null, "", nextUrl);
    }
  } catch {
    // Opaque origins in tests may reject pushState/replaceState.
  }
  return nextUrl;
}


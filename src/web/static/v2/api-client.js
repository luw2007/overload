/**
 * Overload v2 Workbench API client, strict HTML escaper, and cross-pane SelectionChipBus.
 * Pure zero-build ES Module — usable both in browser and headless `bun test`.
 */

const HTML_ESCAPE_MAP = Object.freeze({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
});

const HTML_ESCAPE_RE = /[&<>"']/g;

/** Strictly escapes text for safe interpolation into HTML content or attributes. */
export function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(HTML_ESCAPE_RE, (ch) => HTML_ESCAPE_MAP[ch]);
}

/** Structured error thrown when a v2 API endpoint returns a non-2xx HTTP status. */
export class V2ApiError extends Error {
  constructor(message, { status = 0, code = "API_ERROR", payload = null, path = "" } = {}) {
    super(message);
    this.name = "V2ApiError";
    this.status = status;
    this.code = code;
    this.payload = payload;
    this.path = path;
  }
}

function buildUrl(baseUrl, path, query) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  if (!query || typeof query !== "object") return `${base}${normalizedPath}`;
  const params = new URLSearchParams();
  for (const [key, val] of Object.entries(query)) {
    if (val === undefined || val === null || val === "") continue;
    params.set(key, String(val));
  }
  const qs = params.toString();
  return qs ? `${base}${normalizedPath}?${qs}` : `${base}${normalizedPath}`;
}

async function parseResponseBody(response) {
  if (response.status === 204) return null;
  const contentType = response.headers?.get?.("content-type") || "";
  if (contentType.includes("application/json")) {
    return response.json();
  }
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

/**
 * Creates a typed-by-convention v2 HTTP + SSE client.
 * @param {typeof fetch} [fetchImpl] Optional fetch implementation for testing.
 * @param {{ baseUrl?: string, headers?: Record<string, string>, eventSourceCtor?: any }} [options]
 */
export function createV2ApiClient(fetchImpl = globalThis.fetch, options = {}) {
  const baseUrl = options.baseUrl ?? "";
  const defaultHeaders = { ...(options.headers || {}) };
  const EventSourceCtor = options.eventSourceCtor ?? globalThis.EventSource;

  async function request(method, path, { body, query, headers } = {}) {
    if (typeof fetchImpl !== "function") {
      throw new V2ApiError("Fetch implementation is unavailable", { code: "NO_FETCH", path });
    }
    const url = buildUrl(baseUrl, path, query);
    const reqHeaders = { Accept: "application/json", ...defaultHeaders, ...(headers || {}) };
    const init = { method, headers: reqHeaders };
    if (body !== undefined) {
      reqHeaders["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await fetchImpl(url, init);
    const payload = await parseResponseBody(response);
    if (!response.ok) {
      const msg =
        (payload && typeof payload === "object" && (payload.error || payload.message)) ||
        `HTTP ${response.status} on ${method} ${path}`;
      const code = (payload && typeof payload === "object" && payload.code) || "HTTP_ERROR";
      throw new V2ApiError(String(msg), { status: response.status, code, payload, path });
    }
    return payload;
  }

  function subscribeEvents({
    path = "/api/v2/events/stream",
    query,
    events = ["message", "focus", "topic", "memory", "governance", "selection", "takeover"],
    onEvent,
    onOpen,
    onError,
  } = {}) {
    if (typeof EventSourceCtor !== "function") {
      throw new V2ApiError("EventSource is unavailable in this environment", {
        code: "NO_EVENT_SOURCE",
        path,
      });
    }
    const url = buildUrl(baseUrl, path, query);
    const source = new EventSourceCtor(url);
    const listeners = [];
    for (const eventType of events) {
      const handler = (rawEvent) => {
        let data = rawEvent?.data ?? null;
        if (typeof data === "string") {
          try {
            data = JSON.parse(data);
          } catch {
            // Keep raw string payload when event data is not JSON.
          }
        }
        onEvent?.(eventType, data, rawEvent);
      };
      source.addEventListener(eventType, handler);
      listeners.push([eventType, handler]);
    }
    if (typeof onOpen === "function") {
      source.addEventListener("open", onOpen);
      listeners.push(["open", onOpen]);
    }
    if (typeof onError === "function") {
      source.addEventListener("error", onError);
      listeners.push(["error", onError]);
    }
    return {
      url,
      source,
      close() {
        for (const [type, fn] of listeners) {
          source.removeEventListener?.(type, fn);
        }
        source.close?.();
      },
    };
  }

  return Object.freeze({
    createSession: (payload) => request("POST", "/auth/session", { body: payload }),
    // Workbench pane state
    getFocus: () => request("GET", "/api/v2/focus"),
    decideFocusItem: (payload) => request("POST", "/api/v2/focus/decide", { body: payload }),
    clarifyFocusItem: (payload) => request("POST", "/api/v2/focus/clarify", { body: payload }),
    checkUnknownFocusItem: (payload) => request("POST", "/api/v2/focus/check-unknown", { body: payload }),
    getTopics: (query) => request("GET", "/api/v2/topics", { query }),
    continueTopic: (topicId, payload) =>
      request("POST", `/api/v2/topics/${encodeURIComponent(String(topicId))}/continue`, { body: payload }),
    getWorks: (query) => request("GET", "/api/v2/works", { query }),
    createWork: (payload) => request("POST", "/api/v2/works", { body: payload }),
    continueWork: (workId, payload) =>
      request("POST", `/api/v2/works/${encodeURIComponent(String(workId))}/continue`, { body: payload }),
    archiveWork: (workId) =>
      request("POST", `/api/v2/works/${encodeURIComponent(String(workId))}/archive`, { body: {} }),
    stopWork: (workId, payload) =>
      request("POST", `/api/v2/works/${encodeURIComponent(String(workId))}/stop`, { body: payload || {} }),
    reviseWorkContract: (workId, payload) =>
      request("POST", `/api/v2/works/${encodeURIComponent(String(workId))}/contract`, { body: payload }),
    sendWorkTurn: (workId, payload) =>
      request("POST", `/api/v2/works/${encodeURIComponent(String(workId))}/turns`, { body: payload }),
    handoffWork: (workId, payload) =>
      request("POST", `/api/v2/works/${encodeURIComponent(String(workId))}/handoff`, { body: payload }),
    launchWorkHandoff: (workId, handoffId, payload) =>
      request("POST", `/api/v2/works/${encodeURIComponent(String(workId))}/handoffs/${encodeURIComponent(String(handoffId))}/launch`, { body: payload }),
    abandonWorkHandoff: (workId, handoffId, payload) =>
      request("POST", `/api/v2/works/${encodeURIComponent(String(workId))}/handoffs/${encodeURIComponent(String(handoffId))}/abandon`, { body: payload || {} }),
    jumpToSession: (stableId, payload = {}) =>
      request("POST", `/api/v2/sessions/${encodeURIComponent(String(stableId))}/jump`, { body: payload || {} }),
    getMemoryDoc: (query) => request("GET", "/api/v2/memory/doc", { query }),
    getGovernance: () => request("GET", "/api/v2/governance"),
    saveAskConfig: (payload) => request("POST", "/api/v2/governance/ask-config", { body: payload }),
    getMetrics: () => request("GET", "/api/v2/metrics"),

    // Memory revisions & patching
    patchMemory: (payload) => request("POST", "/api/v2/memory/patch", { body: payload }),
    listMemoryRevisions: (query) => request("GET", "/api/v2/memory/revisions", { query }),
    rollbackMemory: (payload) => request("POST", "/api/v2/memory/rollback", { body: payload }),

    // Message recall
    recallMessage: (payload) => request("POST", "/api/v2/messages/recall", { body: payload }),

    // Selection chips & prompt composition
    listSelectionChips: (query) => request("GET", "/api/v2/selection/chips", { query }),
    saveSelectionChip: (payload) => request("POST", "/api/v2/selection/chips", { body: payload }),
    deleteSelectionChip: (chipId) =>
      request("DELETE", `/api/v2/selection/chips/${encodeURIComponent(String(chipId))}`),
    composeSelection: (payload) => request("POST", "/api/v2/selection/compose", { body: payload }),

    // Interactive takeover control (aligned with /api/v2/takeover/sessions)
    listTakeoverSessions: (query) => request("GET", "/api/v2/takeover/sessions", { query }),
    createTakeoverSession: (payload) => request("POST", "/api/v2/takeover/sessions", { body: payload }),
    revokeTakeoverSession: (sessionHandle) =>
      request("DELETE", `/api/v2/takeover/sessions/${encodeURIComponent(String(sessionHandle))}`),
    getTakeoverState: (query) => request("GET", "/api/v2/takeover/sessions", { query }),
    startTakeover: (payload) => request("POST", "/api/v2/takeover/sessions", { body: payload }),
    releaseTakeover: (handleOrPayload) => {
      const handle =
        typeof handleOrPayload === "string"
          ? handleOrPayload
          : handleOrPayload?.sessionHandle || handleOrPayload?.sessionId || handleOrPayload?.id || "";
      return request("DELETE", `/api/v2/takeover/sessions/${encodeURIComponent(String(handle))}`);
    },
    sendTakeoverInput: (payload) => request("POST", "/api/v2/takeover/input", { body: payload }),

    // Plugins: unified pages, processes, tasks, config & slash console
    listPlugins: () => request("GET", "/api/plugins"),
    getPlugin: (pluginId) => request("GET", `/api/plugins/${encodeURIComponent(String(pluginId))}`),
    getPluginPage: (pluginId, pageId, query) =>
      request("GET", `/api/plugins/${encodeURIComponent(String(pluginId))}/pages/${encodeURIComponent(String(pageId))}`, { query }),
    controlPluginProcess: (pluginId, processId, op) =>
      request("POST", `/api/plugins/${encodeURIComponent(String(pluginId))}/processes/${encodeURIComponent(String(processId))}/${encodeURIComponent(String(op))}`, { body: {} }),
    getPluginProcessLogs: (pluginId, processId, limit = 80) =>
      request("GET", `/api/plugins/${encodeURIComponent(String(pluginId))}/processes/${encodeURIComponent(String(processId))}/logs`, { query: { limit } }),
    togglePluginTask: (pluginId, taskId, enabled) =>
      request("POST", `/api/plugins/${encodeURIComponent(String(pluginId))}/tasks/${encodeURIComponent(String(taskId))}/toggle`, { body: { enabled: Boolean(enabled) } }),
    runPluginTask: (pluginId, taskId) =>
      request("POST", `/api/plugins/${encodeURIComponent(String(pluginId))}/tasks/${encodeURIComponent(String(taskId))}/run`, { body: {} }),
    updatePluginConfig: (pluginId, patch) =>
      request("POST", `/api/plugins/${encodeURIComponent(String(pluginId))}/config`, { body: { patch } }),
    runPluginSlash: (pluginId, argsText) =>
      request("POST", `/api/plugins/${encodeURIComponent(String(pluginId))}/slash`, { body: { argsText: String(argsText ?? "") } }),
    togglePlugin: (pluginId, enabled) =>
      request("POST", `/api/plugins/${encodeURIComponent(String(pluginId))}/toggle`, { body: { enabled: Boolean(enabled) } }),
    togglePluginTasks: (pluginId, tasksEnabled) =>
      request("POST", `/api/plugins/${encodeURIComponent(String(pluginId))}/tasks/toggle`, {
        body: { tasksEnabled: Boolean(tasksEnabled) },
      }),
    runPluginTasks: (pluginId) =>
      request("POST", `/api/plugins/${encodeURIComponent(String(pluginId))}/run`, { body: {} }),
    startPluginSidecar: (pluginId) =>
      request("POST", `/api/plugins/${encodeURIComponent(String(pluginId))}/sidecar/start`, { body: {} }),
    stopPluginSidecar: (pluginId) =>
      request("POST", `/api/plugins/${encodeURIComponent(String(pluginId))}/sidecar/stop`, { body: {} }),

    // Server-Sent Events
    subscribeEvents,
  });
}

function normalizeChip(raw, fallbackIndex = 0) {
  const id = String(raw?.id || `chip-${fallbackIndex + 1}`).trim();
  const kind = String(raw?.kind || "snippet").trim();
  const label = String(raw?.label || id).trim();
  const text = String(raw?.text ?? "").trim();
  const mention =
    raw?.mention && String(raw.mention).trim()
      ? String(raw.mention).trim()
      : `<mention kind="${kind}" id="${id}">${label}</mention>`;
  return Object.freeze({
    id,
    kind,
    label,
    text,
    mention,
    sourcePane: String(raw?.sourcePane || "unknown"),
    topicId: raw?.topicId ? String(raw.topicId) : undefined,
    feishuRootOmId: raw?.feishuRootOmId ? String(raw.feishuRootOmId) : undefined,
    feishuOmtId: raw?.feishuOmtId ? String(raw.feishuOmtId) : undefined,
    envelopeDigest: raw?.envelopeDigest ? String(raw.envelopeDigest) : undefined,
    createdAt: raw?.createdAt || new Date().toISOString(),
  });
}

/** Lightweight pub/sub bus synchronizing <mention> selection chips across all 4 workbench panes. */
export class SelectionChipBus {
  constructor(initialChips = []) {
    this._chips = new Map();
    this._listeners = new Set();
    initialChips.forEach((chip, idx) => {
      const normalized = normalizeChip(chip, idx);
      this._chips.set(normalized.id, normalized);
    });
  }

  getChips() {
    return Object.freeze(Array.from(this._chips.values()));
  }

  get size() {
    return this._chips.size;
  }

  addChip(rawChip) {
    const chip = normalizeChip(rawChip, this._chips.size);
    this._chips.set(chip.id, chip);
    this._emit({ type: "add", chip, chips: this.getChips() });
    return chip;
  }

  removeChip(chipId) {
    const key = String(chipId ?? "");
    if (!this._chips.has(key)) return false;
    this._chips.delete(key);
    this._emit({ type: "remove", chipId: key, chips: this.getChips() });
    return true;
  }

  clear() {
    if (this._chips.size === 0) return;
    this._chips.clear();
    this._emit({ type: "clear", chips: this.getChips() });
  }

  syncFromServer(serverChips = []) {
    this._chips.clear();
    serverChips.forEach((chip, idx) => {
      const normalized = normalizeChip(chip, idx);
      this._chips.set(normalized.id, normalized);
    });
    this._emit({ type: "sync", chips: this.getChips() });
    return this.getChips();
  }

  toMentionTokens() {
    return Array.from(this._chips.values()).map((chip) => chip.mention);
  }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  _emit(event) {
    for (const listener of this._listeners) {
      listener(event);
    }
  }
}

export function createSelectionChipBus(initialChips = []) {
  return new SelectionChipBus(initialChips);
}

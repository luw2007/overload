import { createHash, randomUUID } from "node:crypto";
import { AcpClient, type JsonObject, type JsonRpcId } from "./acp-client";
import { safeToolName } from "./pi-broker";
import type {
  AgentRuntime,
  CommandReceipt,
  RuntimeEvent,
  RuntimePolicy,
  SessionHandle,
  SessionReference,
  StartRequest,
  TurnRequest,
} from "./types";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

export const ACP_AGENT_PRESETS: Record<string, readonly string[]> = {
  omp: ["omp", "acp"],
  gemini: ["gemini", "--acp"],
  opencode: ["opencode", "acp"],
};

export interface AcpRuntimeOptions {
  readonly kind?: string;
  readonly command: readonly string[];
  readonly env?: Record<string, string | undefined>;
  readonly requestTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

type AcpPermissionOption = {
  optionId: string;
  name: string;
  kind?: string;
};

type PendingPermission = {
  rpcId: JsonRpcId;
  options: AcpPermissionOption[];
};

type EventWaiter = {
  resolve: (result: IteratorResult<RuntimeEvent>) => void;
  reject: (error: Error) => void;
};

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Splits an ACP command string like `omp acp` or `"my agent" --acp` into argv tokens. */
export function parseAcpCommand(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (const ch of raw.trim()) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) args.push(current);
  return args;
}

function resolveIdleTimeoutMs(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) {
    return Math.floor(explicit);
  }
  const envRaw = process.env.OVERLOAD_ACP_IDLE_TIMEOUT_MS?.trim();
  if (envRaw !== undefined && envRaw !== "") {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return DEFAULT_IDLE_TIMEOUT_MS;
}

function mapAcpToolName(name: unknown, kind: unknown): string {
  const direct = safeToolName(name);
  if (direct !== "tool") return direct;
  const kindStr = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  switch (kindStr) {
    case "execute":
      return "bash";
    case "search":
      return "grep";
    case "read":
      return "read";
    case "edit":
      return "edit";
    case "delete":
    case "move":
      return "write";
    default:
      return "tool";
  }
}

function parsePermissionOptions(raw: unknown): AcpPermissionOption[] {
  if (!Array.isArray(raw)) return [];
  const options: AcpPermissionOption[] = [];
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    const optionId = stringValue(entry.optionId);
    const name = stringValue(entry.name) ?? optionId;
    if (!optionId || !name) continue;
    options.push({ optionId, name, kind: stringValue(entry.kind) });
  }
  return options;
}

function matchPermissionOption(options: readonly AcpPermissionOption[], rawAnswer: string): AcpPermissionOption | null {
  const trimmed = rawAnswer.trim();
  const lower = trimmed.toLowerCase();
  const exactId = options.find((opt) => opt.optionId === trimmed);
  if (exactId) return exactId;
  const exactName = options.find((opt) => opt.name === trimmed);
  if (exactName) return exactName;
  const ciMatch = options.find(
    (opt) => opt.optionId.toLowerCase() === lower || opt.name.toLowerCase() === lower,
  );
  if (ciMatch) return ciMatch;
  if (lower === "yes" || lower === "allow" || lower === "approve" || lower === "allow_once") {
    return (
      options.find((opt) => opt.kind === "allow_once") ??
      options.find((opt) => opt.kind?.startsWith("allow")) ??
      null
    );
  }
  if (lower === "always" || lower === "allow_always") {
    return (
      options.find((opt) => opt.kind === "allow_always") ??
      options.find((opt) => opt.kind?.startsWith("allow")) ??
      null
    );
  }
  if (lower === "no" || lower === "deny" || lower === "reject" || lower === "reject_once") {
    return (
      options.find((opt) => opt.kind === "reject_once") ??
      options.find((opt) => opt.kind?.startsWith("reject")) ??
      null
    );
  }
  return null;
}

function formatPermissionLabels(options: readonly AcpPermissionOption[]): string[] {
  const names = options.map((opt) => opt.name);
  const uniqueNames = new Set(names).size === names.length;
  return uniqueNames ? names : options.map((opt) => opt.optionId);
}

class AcpEventQueue implements AsyncIterable<RuntimeEvent> {
  private readonly buffer: RuntimeEvent[] = [];
  private readonly waiters: EventWaiter[] = [];
  private ended = false;
  private failure: Error | undefined;

  push(event: RuntimeEvent): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value: event, done: false });
    else this.buffer.push(event);
  }

  finish(): void {
    if (this.ended) return;
    this.ended = true;
    while (this.waiters.length) {
      this.waiters.shift()!.resolve({ value: undefined, done: true });
    }
  }

  fail(error: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = error;
    while (this.waiters.length) {
      this.waiters.shift()!.reject(error);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {
    return {
      next: () => {
        if (this.buffer.length) {
          return Promise.resolve({ value: this.buffer.shift()!, done: false });
        }
        if (this.failure) {
          const err = this.failure;
          this.failure = undefined;
          return Promise.reject(err);
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<RuntimeEvent>>((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      },
    };
  }
}

export class AcpSessionHandle implements SessionHandle {
  readonly reference: SessionReference;
  readonly events: AsyncIterable<RuntimeEvent>;
  private readonly queue = new AcpEventQueue();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly toolNames = new Map<string, string>();
  private readonly emittedTools = new Set<string>();
  private activeTurn: { turnId: string; cancelRequested: boolean } | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    private readonly client: AcpClient,
    reference: SessionReference,
    private readonly acpSessionId: string,
    private readonly idleTimeoutMs: number,
    private readonly onClosed: () => void,
  ) {
    this.reference = reference;
    this.events = this.queue;
    this.refreshIdleTimer();
  }

  handleNotification(method: string, params: JsonObject | undefined): void {
    if (method !== "session/update" || !params) return;
    const updateSession = stringValue(params.sessionId);
    if (updateSession && updateSession !== this.acpSessionId) return;
    const update = isObject(params.update) ? params.update : undefined;
    if (!update) return;
    const kind = stringValue(update.sessionUpdate);
    const turnId = this.activeTurn?.turnId;
    if (!turnId) return;

    if (kind === "agent_message_chunk") {
      const content = isObject(update.content) ? update.content : undefined;
      if (content && stringValue(content.type) === "text") {
        const text = stringValue(content.text);
        if (text) {
          this.queue.push({
            eventId: randomUUID(),
            sessionId: this.reference.sessionId,
            turnId,
            kind: "output",
            text,
          });
        }
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId = stringValue(update.toolCallId);
      if (!toolCallId) return;
      const mapped = mapAcpToolName(update.name, update.kind);
      const toolName = mapped !== "tool" ? mapped : (this.toolNames.get(toolCallId) ?? "tool");
      this.toolNames.set(toolCallId, toolName);
      const status = stringValue(update.status);

      if (kind === "tool_call" || status === "pending" || status === "in_progress") {
        this.emitToolEvent(turnId, toolCallId, "tool_started", toolName);
      }
      if (status === "completed" || status === "failed") {
        this.emitToolEvent(turnId, toolCallId, "tool_finished", toolName);
      }
    }
  }

  handleRequest(id: JsonRpcId, method: string, params: JsonObject | undefined): void {
    if (method !== "session/request_permission" || !params) {
      void this.client.respondError(id, -32601, `Method not found: ${method}`);
      return;
    }
    const options = parsePermissionOptions(params.options);
    if (!options.length) {
      void this.client.respond(id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const toolCall = isObject(params.toolCall) ? params.toolCall : undefined;
    const title =
      stringValue(toolCall?.title) ??
      stringValue(toolCall?.name) ??
      stringValue(toolCall?.kind) ??
      "Agent requests permission";
    const requestId = randomUUID();
    this.pendingPermissions.set(requestId, { rpcId: id, options });
    this.queue.push({
      eventId: randomUUID(),
      sessionId: this.reference.sessionId,
      ...(this.activeTurn ? { turnId: this.activeTurn.turnId } : {}),
      kind: "blocked",
      requestId,
      requestMethod: "select",
      text: title.slice(0, 500),
      options: formatPermissionLabels(options),
    });
  }

  handleProcessExit(_exitCode: number | null, error?: Error): void {
    this.clearIdleTimer();
    this.pendingPermissions.clear();
    this.activeTurn = undefined;
    this.onClosed();
    if (this.closed || !error) {
      this.closed = true;
      this.queue.finish();
    } else {
      this.closed = true;
      this.queue.fail(error);
    }
  }

  async submit(request: TurnRequest): Promise<CommandReceipt> {
    const commandId = `acp-${randomUUID()}`;
    if (this.closed || this.client.isClosed) {
      return { state: "unknown", commandId, reason: "acp_closed" };
    }
    if (this.activeTurn) {
      return { state: "rejected", commandId, reason: "turn_in_flight" };
    }
    this.clearIdleTimer();
    this.toolNames.clear();
    this.emittedTools.clear();
    const turn = { turnId: request.turnId, cancelRequested: false };
    this.activeTurn = turn;

    void this.client
      .request<JsonObject>(
        "session/prompt",
        {
          sessionId: this.acpSessionId,
          prompt: [{ type: "text", text: request.text }],
        },
        0,
      )
      .then((result) => {
        if (this.activeTurn !== turn) return;
        this.activeTurn = undefined;
        this.cancelPendingPermissions();
        const stopReason = isObject(result) ? stringValue(result.stopReason) : undefined;
        if (turn.cancelRequested || stopReason === "cancelled") {
          this.queue.push({
            eventId: randomUUID(),
            sessionId: this.reference.sessionId,
            turnId: turn.turnId,
            kind: "unknown",
            reason: "cancelled",
          });
        } else if (stopReason === "refusal") {
          this.queue.push({
            eventId: randomUUID(),
            sessionId: this.reference.sessionId,
            turnId: turn.turnId,
            kind: "failed",
            reason: "refusal",
          });
        } else {
          this.queue.push({
            eventId: randomUUID(),
            sessionId: this.reference.sessionId,
            turnId: turn.turnId,
            kind: "completed",
          });
        }
        this.refreshIdleTimer();
      })
      .catch((error) => {
        if (this.activeTurn !== turn) return;
        this.activeTurn = undefined;
        this.cancelPendingPermissions();
        if (!this.closed) {
          this.queue.push({
            eventId: randomUUID(),
            sessionId: this.reference.sessionId,
            turnId: turn.turnId,
            kind: "failed",
            reason: error instanceof Error ? error.message : String(error),
          });
          this.refreshIdleTimer();
        }
      });

    return { state: "accepted", commandId };
  }

  async cancel(turnId: string): Promise<CommandReceipt> {
    const commandId = `acp-${randomUUID()}`;
    if (this.closed || this.client.isClosed) {
      return { state: "unknown", commandId, reason: "acp_closed" };
    }
    if (!this.activeTurn || this.activeTurn.turnId !== turnId) {
      return { state: "rejected", commandId, reason: "turn_not_active" };
    }
    this.activeTurn.cancelRequested = true;
    this.cancelPendingPermissions();
    try {
      await this.client.notify("session/cancel", { sessionId: this.acpSessionId });
      return { state: "accepted", commandId };
    } catch (error) {
      return { state: "unknown", commandId, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async answer(requestId: string, value: string): Promise<CommandReceipt> {
    const commandId = `acp-${randomUUID()}`;
    if (this.closed || this.client.isClosed) {
      return { state: "unknown", commandId, reason: "acp_closed" };
    }
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      return { state: "rejected", commandId, reason: "permission_request_not_found" };
    }
    this.pendingPermissions.delete(requestId);
    const matched = matchPermissionOption(pending.options, value);
    const outcome: JsonObject = matched
      ? { outcome: "selected", optionId: matched.optionId }
      : { outcome: "cancelled" };
    try {
      await this.client.respond(pending.rpcId, { outcome });
      return { state: "accepted", commandId };
    } catch (error) {
      return { state: "unknown", commandId, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.cancelPendingPermissions();
    this.activeTurn = undefined;
    this.onClosed();
    await this.client.close();
    this.queue.finish();
  }

  private emitToolEvent(
    turnId: string,
    toolCallId: string,
    kind: "tool_started" | "tool_finished",
    toolName: string,
  ): void {
    const dedupeKey = `${toolCallId}:${kind}`;
    if (this.emittedTools.has(dedupeKey)) return;
    this.emittedTools.add(dedupeKey);
    const digest = createHash("sha256").update(toolCallId).digest("hex").slice(0, 24);
    this.queue.push({
      eventId: `tool:${this.reference.sessionId}:${turnId}:${digest}:${kind}`,
      sessionId: this.reference.sessionId,
      turnId,
      kind,
      toolName,
    });
  }

  private cancelPendingPermissions(): void {
    for (const pending of this.pendingPermissions.values()) {
      void this.client.respond(pending.rpcId, { outcome: { outcome: "cancelled" } }).catch(() => {});
    }
    this.pendingPermissions.clear();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private refreshIdleTimer(): void {
    this.clearIdleTimer();
    if (this.closed || this.activeTurn || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.closed && !this.activeTurn) {
        void this.close().catch(() => {});
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }
}

export class AcpRuntime implements AgentRuntime {
  readonly kind: string;
  readonly capabilities = { restore: true, answer: true, steer: false } as const;
  private readonly command: readonly string[];
  private readonly env?: Record<string, string | undefined>;
  private readonly requestTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly sessions = new Map<string, AcpSessionHandle>();

  constructor(options: AcpRuntimeOptions) {
    if (!options.command.length) throw new Error("acp_command_empty");
    this.kind = options.kind ?? "acp";
    this.command = [...options.command];
    this.env = options.env;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.idleTimeoutMs = resolveIdleTimeoutMs(options.idleTimeoutMs);
  }

  validatePolicy(_reference: SessionReference, policy: RuntimePolicy): void {
    if (policy.requiredApprovalGate === true) {
      throw new Error("acp_required_approval_gate_unsupported");
    }
  }

  async start(request: StartRequest): Promise<SessionHandle> {
    if (request.requiredApprovalGate === true) {
      throw new Error("acp_required_approval_gate_unsupported");
    }
    const existing = this.sessions.get(request.sessionId);
    if (existing) {
      if (existing.reference.ownerId !== request.ownerId || existing.reference.cwd !== request.cwd) {
        throw new Error("runtime_ownership_mismatch");
      }
      return existing;
    }

    let handle: AcpSessionHandle | undefined;
    const client = new AcpClient({
      command: this.command,
      cwd: request.cwd,
      env: this.env,
      onNotification: (method, params) => handle?.handleNotification(method, params),
      onRequest: (id, method, params) => {
        if (handle) handle.handleRequest(id, method, params);
        else void client.respondError(id, -32601, `Method not found: ${method}`);
      },
      onExit: (code, error) => handle?.handleProcessExit(code, error),
    });

    try {
      await client.request<JsonObject>(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "overload", version: "0.1.0" },
        },
        this.requestTimeoutMs,
      );
      const created = await client.request<JsonObject>(
        "session/new",
        { cwd: request.cwd, mcpServers: [] },
        this.requestTimeoutMs,
      );
      const acpSessionId = isObject(created) ? stringValue(created.sessionId) : undefined;
      if (!acpSessionId) throw new Error("acp_session_id_missing");

      await this.applyRequestedModel(client, acpSessionId, created, request.provider, request.model);

      const reference: SessionReference = {
        runtimeKind: this.kind,
        sessionId: request.sessionId,
        ownerId: request.ownerId,
        cwd: request.cwd,
        sessionFile: acpSessionId,
        pid: client.pid,
      };
      handle = new AcpSessionHandle(client, reference, acpSessionId, this.idleTimeoutMs, () => {
        if (this.sessions.get(request.sessionId) === handle) {
          this.sessions.delete(request.sessionId);
        }
      });
      this.sessions.set(request.sessionId, handle);
      return handle;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  async connect(reference: SessionReference): Promise<SessionHandle> {
    if (reference.runtimeKind !== this.kind) throw new Error("runtime_kind_mismatch");
    const existing = this.sessions.get(reference.sessionId);
    if (!existing) throw new Error("runtime_not_live");
    if (existing.reference.ownerId !== reference.ownerId || existing.reference.cwd !== reference.cwd) {
      throw new Error("runtime_ownership_mismatch");
    }
    return existing;
  }

  async restore(reference: SessionReference, policy: RuntimePolicy): Promise<SessionHandle> {
    if (reference.runtimeKind !== this.kind) throw new Error("runtime_kind_mismatch");
    this.validatePolicy(reference, policy);
    const existing = this.sessions.get(reference.sessionId);
    if (existing) {
      if (existing.reference.ownerId !== reference.ownerId || existing.reference.cwd !== reference.cwd) {
        throw new Error("runtime_ownership_mismatch");
      }
      return existing;
    }
    const acpSessionId = reference.sessionFile?.trim();
    if (!acpSessionId) throw new Error("runtime_session_file_missing");

    let handle: AcpSessionHandle | undefined;
    const client = new AcpClient({
      command: this.command,
      cwd: reference.cwd,
      env: this.env,
      onNotification: (method, params) => handle?.handleNotification(method, params),
      onRequest: (id, method, params) => {
        if (handle) handle.handleRequest(id, method, params);
        else void client.respondError(id, -32601, `Method not found: ${method}`);
      },
      onExit: (code, error) => handle?.handleProcessExit(code, error),
    });

    try {
      const initResult = await client.request<JsonObject>(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "overload", version: "0.1.0" },
        },
        this.requestTimeoutMs,
      );
      const capabilities = isObject(initResult?.agentCapabilities) ? initResult.agentCapabilities : undefined;
      if (capabilities && capabilities.loadSession === false) {
        throw new Error("acp_load_session_unsupported");
      }
      await client.request<JsonObject>(
        "session/load",
        { sessionId: acpSessionId, cwd: reference.cwd, mcpServers: [] },
        this.requestTimeoutMs,
      );

      const restoredRef: SessionReference = {
        runtimeKind: this.kind,
        sessionId: reference.sessionId,
        ownerId: reference.ownerId,
        cwd: reference.cwd,
        sessionFile: acpSessionId,
        pid: client.pid,
      };
      handle = new AcpSessionHandle(client, restoredRef, acpSessionId, this.idleTimeoutMs, () => {
        if (this.sessions.get(reference.sessionId) === handle) {
          this.sessions.delete(reference.sessionId);
        }
      });
      this.sessions.set(reference.sessionId, handle);
      return handle;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  async shutdown(reference: SessionReference): Promise<CommandReceipt> {
    if (reference.runtimeKind !== this.kind) throw new Error("runtime_kind_mismatch");
    const commandId = `acp-${randomUUID()}`;
    const existing = this.sessions.get(reference.sessionId);
    if (!existing) return { state: "accepted", commandId };
    if (existing.reference.ownerId !== reference.ownerId || existing.reference.cwd !== reference.cwd) {
      throw new Error("runtime_ownership_mismatch");
    }
    await existing.close();
    return { state: "accepted", commandId };
  }

  private async applyRequestedModel(
    client: AcpClient,
    acpSessionId: string,
    created: JsonObject,
    provider?: string,
    model?: string,
  ): Promise<void> {
    if (!model) return;
    const configOptions = Array.isArray(created.configOptions) ? created.configOptions : [];
    const modelOption = configOptions.find(
      (opt) => isObject(opt) && (stringValue(opt.id) === "model" || stringValue(opt.category) === "model"),
    ) as JsonObject | undefined;
    if (!modelOption) return;
    const configId = stringValue(modelOption.id) ?? "model";
    const candidates = provider ? [`${provider}/${model}`, model] : [model];
    const offered = Array.isArray(modelOption.options) ? modelOption.options : [];
    const matchedValue = candidates.find((candidate) =>
      offered.some((item) => isObject(item) && stringValue(item.value) === candidate),
    );
    if (!matchedValue) return;
    try {
      await client.request(
        "session/set_config_option",
        { sessionId: acpSessionId, configId, value: matchedValue },
        this.requestTimeoutMs,
      );
    } catch {
      /* best-effort model hint; agent default remains active */
    }
  }
}

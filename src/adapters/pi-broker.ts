import { createServer, type Server, type Socket } from "node:net";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, appendFileSync, renameSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  JsonlFramer,
  brokerMetadataPath,
  brokerSocketPath,
  connectPiBroker,
  PiBrokerClient,
  readBrokerMetadata,
  stopPiBroker,
} from "./pi-broker-client";
import {
  acquireOwnershipLock,
  brokerLockPath,
  captureProcessIdentity,
  processLiveness,
  type OwnershipLease,
  type ProcessIdentity,
  type ProcessLiveness,
} from "./pi-broker-lock";
import {
  COORDINATOR_TOOL_ALLOWLIST,
  FORBIDDEN_COORDINATOR_TOOLS,
  buildCoordinatorToolProfile,
} from "../personal-agent/coordinator-profile";
import { resolveCurrentProcessGroupId } from "../personal-agent/session-recovery";
import type { RuntimeEvent, SessionReference } from "./types";

export {
  JsonlFramer,
  PiBrokerClient,
  acquireOwnershipLock,
  brokerLockPath,
  brokerMetadataPath,
  brokerSocketPath,
  captureProcessIdentity,
  connectPiBroker,
  processLiveness,
  readBrokerMetadata,
  stopPiBroker,
  type OwnershipLease,
  type ProcessIdentity,
  type ProcessLiveness,
};


type JsonObject = Record<string, unknown>;

// Generic tool names only (fast-channel §5.2): anything else is "tool", so no raw string from a
// tool call ever reaches a RuntimeEvent. The regex is a second guard on the allowlist itself.
const SAFE_TOOL_NAMES = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "test"]);
export function safeToolName(raw: unknown): string {
  if (typeof raw !== "string") return "tool";
  const name = raw.trim().toLowerCase();
  return /^[a-z][a-z0-9_-]{0,15}$/.test(name) && SAFE_TOOL_NAMES.has(name) ? name : "tool";
}

// Maps a Pi tool_execution_start/end record to a fact carrying only ids and the generic name.
// The event id is derived from (session, turn, hashed toolCallId, phase) so a re-delivered record
// yields the same eventId; the raw toolCallId is hashed because Pi/providers control its content.
export function toolActivityEvent(record: JsonObject, sessionId: string, turnId: string): RuntimeEvent | undefined {
  const type = stringValue(record.type);
  if (type !== "tool_execution_start" && type !== "tool_execution_end") return undefined;
  const callId = stringValue(record.toolCallId);
  if (!callId) return undefined;
  const kind = type === "tool_execution_start" ? "tool_started" : "tool_finished";
  const digest = createHash("sha256").update(callId).digest("hex").slice(0, 24);
  return { eventId: `tool:${sessionId}:${turnId}:${digest}:${kind}`, sessionId, turnId, kind, toolName: safeToolName(record.toolName) };
}
type PiStdin = { write(data: string): number | Promise<number>; flush?: () => void | Promise<void> };
type PiProcess = { stdin: unknown; stdout: unknown; stderr: unknown; exited: Promise<number>; kill?: (signal?: string) => void };
type AsyncBytes = AsyncIterable<Uint8Array>;

function isObject(value: unknown): value is JsonObject { return typeof value === "object" && value !== null && !Array.isArray(value); }
function stringValue(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function boolValue(value: unknown): boolean | undefined { return typeof value === "boolean" ? value : undefined; }
function numberValue(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
function sendSocket(socket: Socket, value: JsonObject): void { if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`); }
function safeUnlink(path: string): void { try { unlinkSync(path); } catch { /* stale socket is optional */ } }
function atomicWrite(path: string, content: string): void { const temp = `${path}.${process.pid}.${randomUUID()}.tmp`; writeFileSync(temp, content, { mode: 0o600 }); renameSync(temp, path); }

export type PiBrokerConfig = {
  runtimeRoot: string;
  metadataPath: string;
  socketPath: string;
  sessionId: string;
  ownerId: string;
  ownerToken: string;
  cwd: string;
  provider?: string;
  model?: string;
  sessionFile?: string;
  command: string;
  stderrLimit: number;
  coordinator?:{endpoint:string;token:string;workId:string};
  readOnly?:boolean;
  configPath?:string;
  requiredApprovalGate?:boolean;
  approvalRoot?:string;
  permissionSecret?:string;
  soulPath?:string;
  profilePath?:string;
  /** Controlled test-only override for coordinator tool list; production defaults to the 6-tool INV-01 allowlist. */
  testAllowedTools?: readonly string[];
  /** Idle shutdown timeout in ms (0 disables). Defaults to 15 minutes or OVERLOAD_PI_BROKER_IDLE_TIMEOUT_MS. */
  idleTimeoutMs?: number;
};

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const SHUTDOWN_KILL_GRACE_MS = 5_000;

export type BrokerMetadata = PiBrokerConfig & { pid: number; brokerIdentity?:ProcessIdentity;childIdentity?:ProcessIdentity;state: "starting" | "running" | "stopped"; stderrTail?: string; exitCode?: number; updatedAt: number };
type ClientState = { socket: Socket; framer: JsonlFramer; hello: boolean };
type PendingCommand = { socket: Socket; commandId: string; turnId?: string; type: string };
type JournalRow = { seq: number; event: RuntimeEvent };

const makeReference = (config: PiBrokerConfig, sessionFile?: string, pgid?: number | null, pid?: number | null): SessionReference => ({
  runtimeKind: "pi", sessionId: config.sessionId, ownerId: config.ownerId, cwd: config.cwd,
  ...(sessionFile ? { sessionFile } : {}),
  ...(typeof pgid === "number" && Number.isInteger(pgid) && pgid > 1 ? { pgid } : {}),
  ...(typeof pid === "number" && Number.isInteger(pid) && pid > 1 ? { pid } : {}),
});

export function buildPiBrokerInvocation(config: PiBrokerConfig): string[] {
  const argv = [config.command, "--mode", "rpc", "--session-dir", join(config.runtimeRoot, "sessions"), "--no-extensions", "--extension", join(import.meta.dir, "../extension/overload.ts")];
  if (config.provider) argv.push("--provider", config.provider);
  if (config.model) argv.push("--model", config.model);
  if (config.sessionFile) argv.push("--session", config.sessionFile);
  if (config.coordinator) {
    const allowed = config.testAllowedTools?.length
      ? config.testAllowedTools.filter((t) => !(FORBIDDEN_COORDINATOR_TOOLS as readonly string[]).includes(t.trim().toLowerCase()))
      : buildCoordinatorToolProfile(COORDINATOR_TOOL_ALLOWLIST).tools;
    argv.push("--tools", allowed.join(","));
  } else if (config.readOnly) {
    argv.push("--tools", "read,grep,find,ls");
  }
  if (config.coordinator) argv.push("-e", join(import.meta.dir, "../extension/coordinator.ts"));
  if (config.soulPath && existsSync(config.soulPath)) argv.push("--append-system-prompt", config.soulPath);
  if (config.profilePath && existsSync(config.profilePath)) argv.push("--append-system-prompt", config.profilePath);
  return argv;
}

class PiBroker {
  private server: Server | undefined;
  private child: PiProcess | undefined;
  private childIdentity:ProcessIdentity|undefined;
  private ownershipLease:OwnershipLease|undefined;
  private readonly clients = new Set<ClientState>();
  private readonly pending = new Map<string, PendingCommand>();
  private readonly pendingHello = new Set<ClientState>();
  private readonly childFramer = new JsonlFramer();
  private readonly journalPath: string;
  private readonly eventSeq = { value: 0 };
  private readonly issued=new Set<string>();
  private readonly toolEventIds=new Set<string>(); // broker-level dedupe of re-delivered tool records; cleared at turn end
  private readonly activeToolCalls=new Set<string>(); // INV-07: in-flight tool steps; steers wait for safe boundary
  private readonly pendingSteers: Array<{ turnId: string; message: string }> = [];
  private activeTurn: { turnId: string; commandId: string; cancelRequested: boolean; failureReason?: string } | undefined;
  private shutdownRequested = false;
  private sessionFile: string | undefined;
  private stderrTail = "";
  private stopping = false;
  private stateReadyResolve!: (ok: boolean) => void;
  private readonly stateReady: Promise<boolean>;
  private stateReadyDone = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private killTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly config: PiBrokerConfig) {
    this.journalPath = join(config.runtimeRoot, "events", `${config.sessionId}.ndjson`);
    this.sessionFile = config.sessionFile;
    this.stateReady = new Promise(resolve => { this.stateReadyResolve = resolve; });
  }

  private resolveIdleTimeoutMs(): number {
    if (typeof this.config.idleTimeoutMs === "number" && Number.isFinite(this.config.idleTimeoutMs) && this.config.idleTimeoutMs >= 0) {
      return Math.floor(this.config.idleTimeoutMs);
    }
    const envRaw = process.env.OVERLOAD_PI_BROKER_IDLE_TIMEOUT_MS?.trim();
    if (envRaw !== undefined && envRaw !== "") {
      const parsed = Number(envRaw);
      if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
    }
    return DEFAULT_IDLE_TIMEOUT_MS;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private refreshIdleTimer(): void {
    this.clearIdleTimer();
    if (this.stopping || this.shutdownRequested || this.activeTurn || this.pending.size > 0) return;
    const ttlMs = this.resolveIdleTimeoutMs();
    if (ttlMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.stopping && !this.shutdownRequested && !this.activeTurn && this.pending.size === 0) {
        this.requestShutdown();
      }
    }, ttlMs);
  }

  async run(): Promise<void> {
    mkdirSync(dirname(this.config.metadataPath), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.config.socketPath), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.journalPath), { recursive: true, mode: 0o700 });
    this.ownershipLease=await acquireOwnershipLock(brokerLockPath(this.config.metadataPath),1000);
    safeUnlink(this.config.socketPath);
    this.loadJournalSequence();
    const commandsPath=this.journalPath+'.commands';if(existsSync(commandsPath))for(const key of readFileSync(commandsPath,'utf8').split('\n'))if(key)this.issued.add(key);
    this.writeMetadata("starting");
    this.server = createServer(socket => this.acceptSocket(socket));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.config.socketPath, () => {
        chmodSync(this.config.socketPath, 0o600);
        resolve();
      });
    });
    this.spawnChild();
    const childExit = await this.child!.exited;
    await this.onChildExit(childExit);
  }

  private loadJournalSequence(): void {
    if (!existsSync(this.journalPath)) return;
    const text = readFileSync(this.journalPath, "utf8");
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isObject(parsed)) this.eventSeq.value = Math.max(this.eventSeq.value, numberValue(parsed.seq) ?? 0);
      } catch { /* a torn final line is ignored; complete records remain durable */ }
    }
  }

  private writeMetadata(state: BrokerMetadata["state"], exitCode?: number): void {
    // The permission credential is handed to the child once and never persisted in readable metadata.
    const { permissionSecret: _secret, ...persisted } = this.config;
    const value: BrokerMetadata = {
      ...persisted, pid: process.pid, state, updatedAt: Date.now(),
      brokerIdentity:captureProcessIdentity(process.pid)??undefined,childIdentity:this.childIdentity,
      ...(this.sessionFile ? { sessionFile: this.sessionFile } : {}),
      ...(this.stderrTail ? { stderrTail: this.stderrTail } : {}), ...(exitCode === undefined ? {} : { exitCode }),
    };
    atomicWrite(this.config.metadataPath, JSON.stringify(value));
  }

  private spawnChild(): void {
    const argv = buildPiBrokerInvocation(this.config);
    const coordinator=this.config.coordinator;
    const env: Record<string, string | undefined> = { ...process.env, OVERLOAD_RUNTIME_SESSION_ID: this.config.sessionId };
    delete env.OVERLOAD_REQUIRED_APPROVAL_GATE;
    delete env.OVERLOAD_RUNTIME_APPROVAL_ROOT;
    if (this.config.requiredApprovalGate === true && this.config.approvalRoot) env.OVERLOAD_RUNTIME_APPROVAL_ROOT = this.config.approvalRoot;
    if (this.config.requiredApprovalGate === true) env.OVERLOAD_REQUIRED_APPROVAL_GATE = "1";
    if (this.config.configPath) env.OVERLOAD_CONFIG_PATH = this.config.configPath;
    delete env.OVERLOAD_PERMISSION_SECRET_FILE;
    if (this.config.permissionSecret) {
      // 0600 one-shot file the extension reads and unlinks at load; never argv or a long-lived env value.
      const secretFile = join(this.config.runtimeRoot, "config", `${this.config.sessionId}-${randomUUID()}.secret`);
      mkdirSync(dirname(secretFile), { recursive: true, mode: 0o700 });
      writeFileSync(secretFile, this.config.permissionSecret, { mode: 0o600 });
      env.OVERLOAD_PERMISSION_SECRET_FILE = secretFile;
    }
    if (coordinator) Object.assign(env, { OVERLOAD_COORDINATOR_ENDPOINT: coordinator.endpoint, OVERLOAD_COORDINATOR_TOKEN: coordinator.token, OVERLOAD_COORDINATOR_WORK_ID: coordinator.workId });
    const proc = Bun.spawn(argv, { cwd: this.config.cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe", env }) as unknown as PiProcess & { pid: number };
    this.childIdentity=captureProcessIdentity(proc.pid)??undefined;
    this.child = proc;
    this.writeMetadata("running");
    void this.readStdout(proc.stdout as AsyncBytes);
    void this.readStderr(proc.stderr as AsyncBytes);
    void this.sendPi({ id: "__overload_state__", type: "get_state" });
    setTimeout(() => this.resolveState(false), 5000).unref?.();
    this.refreshIdleTimer();
  }

  private async readStdout(stream: AsyncBytes): Promise<void> {
    try {
      for await (const chunk of stream) {
        let records: JsonObject[];
        try { records = this.childFramer.push(chunk); } catch (error) { this.failProtocol(String(error)); return; }
        for (const record of records) this.handlePiRecord(record);
      }
      for (const record of this.childFramer.finish()) this.handlePiRecord(record);
    } catch (error) { this.failProtocol(String(error)); }
  }

  private async readStderr(stream: AsyncBytes): Promise<void> {
    try {
      for await (const chunk of stream) {
        const text = new TextDecoder().decode(chunk);
        this.stderrTail = `${this.stderrTail}${text}`.slice(-this.config.stderrLimit);
      }
    } catch { /* exit status remains authoritative */ }
  }

  private failProtocol(reason: string): void {
    this.resolveState(false);
    if (this.activeTurn) this.publish({ eventId: randomUUID(), sessionId: this.config.sessionId, turnId: this.activeTurn.turnId, kind: "unknown", reason });
  }

  private resolveState(ok: boolean): void {
    if (this.stateReadyDone) return;
    this.stateReadyDone = true;
    this.stateReadyResolve(ok);
  }

  private async sendPi(command: JsonObject): Promise<void> {
    const stdin = this.child?.stdin as PiStdin | undefined;
    if (!stdin) throw new Error("pi_stdin_unavailable");
    await stdin.write(`${JSON.stringify(command)}\n`);
    await stdin.flush?.();
  }

  private handlePiRecord(record: JsonObject): void {
    if (stringValue(record.type) === "response") { this.handleResponse(record); return; }
    this.handleEvent(record);
  }

  private handleResponse(record: JsonObject): void {
    const id = stringValue(record.id);
    if (id === "__overload_state__") {
      const data = isObject(record.data) ? record.data : undefined;
      const sessionFile = data ? stringValue(data.sessionFile) : undefined;
      if (boolValue(record.success) && sessionFile) {
        this.sessionFile = sessionFile;
        this.resolveState(true);
        this.writeMetadata("running");
        this.flushHello(true);
      } else {
        this.resolveState(false);
        this.flushHello(false);
      }
      return;
    }
    if (!id) return;
    const command = this.pending.get(id);
    if (!command) return;
    this.pending.delete(id);
    const success = boolValue(record.success) === true;
    const type = command.type;
    if (type === "prompt" && command.turnId) {
      if (success && !this.activeTurn) this.activeTurn = { turnId: command.turnId, commandId: id, cancelRequested: false };
      if (!success && this.activeTurn?.commandId === id) this.activeTurn = undefined;
    }
    sendSocket(command.socket, { type: "command_response", commandId: id, state: success ? "accepted" : "rejected", ...(success ? {} : { reason: stringValue(record.error) ?? "pi_rejected" }) });
    this.refreshIdleTimer();
  }

  private handleEvent(record: JsonObject): void {
    const type = stringValue(record.type);
    if (type === "extension_ui_request") {
      const method = stringValue(record.method);
      const id = stringValue(record.id);
      if (!id || (method !== "select" && method !== "confirm" && method !== "input" && method !== "editor")) return;
      const options = method === "select" ? (Array.isArray(record.options) ? record.options.filter((v): v is string => typeof v === "string") : []) : method === "confirm" ? ["yes", "no"] : undefined;
      const timeout = numberValue(record.timeout);
      const event: RuntimeEvent = { eventId: randomUUID(), sessionId: this.config.sessionId, ...(this.activeTurn ? { turnId: this.activeTurn.turnId } : {}), kind: "blocked", requestId: id, requestMethod: method, text: stringValue(record.title) ?? stringValue(record.message), ...(options?.length ? { options } : {}), ...(timeout !== undefined ? { expiresAt: Date.now() + timeout } : {}) };
      this.publish(event);
      return;
    }
    if (type === "message_end" && isObject(record.message) && record.message.role === "assistant") {
      const stopReason = stringValue(record.message.stopReason);
      if (this.activeTurn && (stopReason === "error" || stopReason === "aborted")) {
        this.activeTurn.failureReason = stringValue(record.message.errorMessage) ?? stopReason;
        if (stopReason === "aborted") this.activeTurn.cancelRequested = true;
      }
      return;
    }
    if (type === "agent_settled") {
      if (!this.activeTurn) return;
      const active = this.activeTurn;
      const kind = active.cancelRequested ? "unknown" : active.failureReason ? "failed" : "completed";
      this.publish({ eventId: randomUUID(), sessionId: this.config.sessionId, turnId: active.turnId, kind, ...(active.failureReason ? { reason: active.failureReason } : {}) });
      this.activeTurn = undefined;
      this.toolEventIds.clear();
      this.activeToolCalls.clear();
      this.pendingSteers.length = 0;
      this.refreshIdleTimer();
      return;
    }
    if (type === "extension_error") {
      if (this.activeTurn) this.activeTurn.failureReason = stringValue(record.error) ?? "extension_error";
      return;
    }
    if (type === "tool_execution_start" || type === "tool_execution_end") {
      if (!this.activeTurn) return;
      const callId = stringValue(record.toolCallId);
      if (callId) {
        if (type === "tool_execution_start") this.activeToolCalls.add(callId);
        else this.activeToolCalls.delete(callId);
      }
      const event = toolActivityEvent(record, this.config.sessionId, this.activeTurn.turnId);
      if (event && !this.toolEventIds.has(event.eventId)) {
        this.toolEventIds.add(event.eventId);
        this.publish(event);
      }
      if (type === "tool_execution_end" && this.activeToolCalls.size === 0 && this.pendingSteers.length > 0) {
        this.flushPendingSteers();
      }
      return;
    }
    if (type === "message_update") {
      const update = isObject(record.assistantMessageEvent) ? record.assistantMessageEvent : undefined;
      const delta = update?.type === "text_delta" ? stringValue(update.delta) : undefined;
      if (delta && this.activeTurn) this.publish({ eventId: randomUUID(), sessionId: this.config.sessionId, turnId: this.activeTurn.turnId, kind: "output", text: delta });
    }
  }

  private flushPendingSteers(): void {
    if (!this.activeTurn || this.activeToolCalls.size > 0 || this.pendingSteers.length === 0) return;
    const turnId = this.activeTurn.turnId;
    const queued = this.pendingSteers.splice(0, this.pendingSteers.length);
    for (const item of queued) {
      if (item.turnId !== turnId) continue;
      void this.sendPi({ type: "steer", message: item.message, id: `steer-${randomUUID()}` }).catch(() => {
        /* best-effort boundary flush; turn settlement remains authoritative */
      });
    }
  }

  private requestShutdown(): void {
    if (this.shutdownRequested) return;
    this.shutdownRequested = true;
    this.clearIdleTimer();
    this.child?.kill?.("SIGTERM");
    this.killTimer = setTimeout(() => {
      this.killTimer = undefined;
      try { this.child?.kill?.("SIGKILL"); } catch {}
    }, SHUTDOWN_KILL_GRACE_MS);
    this.killTimer.unref?.();
  }

  private publish(event: RuntimeEvent): void {
    const row: JournalRow = { seq: ++this.eventSeq.value, event };
    appendFileSync(this.journalPath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    for (const client of this.clients) sendSocket(client.socket, { type: "event", seq: row.seq, event });
  }

  private acceptSocket(socket: Socket): void {
    const client: ClientState = { socket, framer: new JsonlFramer(), hello: false };
    socket.on("data", chunk => {
      try {
        for (const record of client.framer.push(chunk)) this.handleClientRecord(client, record);
      } catch (error) { sendSocket(socket, { type: "error", reason: String(error) }); socket.destroy(); }
    });
    socket.on("close", () => { this.clients.delete(client); this.pendingHello.delete(client); if (!this.idleTimer) this.refreshIdleTimer(); });
    socket.on("error", () => { this.clients.delete(client); this.pendingHello.delete(client); if (!this.idleTimer) this.refreshIdleTimer(); });
  }

  private handleClientRecord(client: ClientState, record: JsonObject): void {
    const op = stringValue(record.op);
    if (!client.hello) {
      if (op !== "hello" || stringValue(record.token) !== this.config.ownerToken) { sendSocket(client.socket, { type: "error", reason: "runtime_ownership_rejected" }); client.socket.destroy(); return; }
      client.hello = true;
      for (const old of this.clients) if (old !== client) { old.socket.destroy(); this.clients.delete(old); }
      this.clients.add(client);
      const after = numberValue(record.after) ?? 0;
      this.replay(client.socket, after);
      if (this.stateReadyDone) this.sendHello(client, this.stateReadyDone && !!this.sessionFile);
      else this.pendingHello.add(client);
      this.refreshIdleTimer();
      return;
    }
    if (op !== "command" || stringValue(record.token) !== this.config.ownerToken) { sendSocket(client.socket, { type: "error", reason: "runtime_ownership_rejected" }); return; }
    const commandId = stringValue(record.commandId);
    const payload = isObject(record.payload) ? record.payload : undefined;
    const turnId = stringValue(record.turnId);
    if (!commandId || !payload) { sendSocket(client.socket, { type: "command_response", commandId: commandId ?? "", state: "rejected", reason: "malformed_command" }); return; }
    const type = stringValue(payload.type);
    if (!type) { sendSocket(client.socket, { type: "command_response", commandId, state: "rejected", reason: "missing_command_type" }); return; }
    if (!this.clients.has(client) || client.socket.destroyed) return;
    if ((type === "prompt" && !turnId) || ((type === "abort" || type === "clear_queue" || type === "steer") && (!turnId || !this.activeTurn || this.activeTurn.turnId !== turnId))) {
      sendSocket(client.socket, { type: "command_response", commandId, state: "rejected", reason: type === "prompt" ? "missing_turn_id" : "turn_not_active" });
      return;
    }
    if (type === "prompt" && (this.activeTurn || [...this.pending.values()].some(p => p.type === "prompt"))) {
      sendSocket(client.socket, { type: "command_response", commandId, state: "rejected", reason: "turn_in_flight" });
      return;
    }
    const key = type === "prompt" ? `turn:${turnId}` : type === "extension_ui_response" ? `answer:${stringValue(payload.id)}` : `command:${commandId}`;
    if (this.issued.has(key)) { sendSocket(client.socket, { type: "command_response", commandId, state: "unknown", reason: "command_already_issued" }); return; }
    appendFileSync(this.journalPath + ".commands", key + "\n", { mode: 0o600 });
    this.issued.add(key);
    if (type === "shutdown") {
      sendSocket(client.socket, { type: "command_response", commandId, state: "accepted" });
      this.requestShutdown();
      return;
    }
    if (type === "steer") {
      const message = stringValue(payload.message)?.trim();
      if (!message) {
        sendSocket(client.socket, { type: "command_response", commandId, state: "rejected", reason: "empty_steer_instruction" });
        return;
      }
      // INV-07: Never interrupt an in-flight tool execution; defer steer until the current tool step settles.
      if (this.activeToolCalls.size > 0) {
        this.pendingSteers.push({ turnId: turnId!, message });
        sendSocket(client.socket, { type: "command_response", commandId, state: "accepted", reason: "queued_for_tool_boundary" });
        return;
      }
      this.pending.set(commandId, { socket: client.socket, commandId, turnId, type });
      void this.sendPi({ ...payload, message, id: commandId }).catch(error => {
        this.pending.delete(commandId);
        sendSocket(client.socket, { type: "command_response", commandId, state: "unknown", reason: String(error) });
      });
      return;
    }
    if (type === "abort" && this.activeTurn && this.activeTurn.turnId === turnId) this.activeTurn.cancelRequested = true;
    if (type === "extension_ui_response") {
      void this.sendPi(payload).then(() => sendSocket(client.socket, { type: "command_response", commandId, state: "accepted" })).catch(error => sendSocket(client.socket, { type: "command_response", commandId, state: "unknown", reason: String(error) }));
      return;
    }
    this.pending.set(commandId, { socket: client.socket, commandId, turnId, type });
    if (type === "prompt" && turnId) this.activeTurn = { turnId, commandId, cancelRequested: false };
    this.clearIdleTimer();
    void this.sendPi({ ...payload, id: commandId }).catch(error => {
      this.pending.delete(commandId);
      if (type === "prompt" && this.activeTurn?.commandId === commandId) this.activeTurn = undefined;
      this.refreshIdleTimer();
      sendSocket(client.socket, { type: "command_response", commandId, state: "unknown", reason: String(error) });
    });
  }

  private replay(socket: Socket, after: number): void {
    if (!existsSync(this.journalPath)) return;
    const text = readFileSync(this.journalPath, "utf8");
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isObject(parsed)) continue;
        const seq = numberValue(parsed.seq) ?? 0;
        if (seq > after) sendSocket(socket, { type: "event", seq, event: parsed.event });
      } catch { /* ignore only torn/unreadable journal rows */ }
    }
  }

  private sendHello(client: ClientState, ok: boolean): void {
    if (!ok || !this.sessionFile) { sendSocket(client.socket, { type: "hello", ok: false, reason: "session_file_unavailable" }); return; }
    const pgid = resolveCurrentProcessGroupId() ?? process.pid;
    const pid = this.childIdentity?.pid ?? process.pid;
    sendSocket(client.socket, { type: "hello", ok: true, reference: makeReference(this.config, this.sessionFile, pgid, pid), seq: this.eventSeq.value, ...(this.activeTurn ? { activeTurnId: this.activeTurn.turnId } : {}) });
  }

  private flushHello(ok: boolean): void {
    for (const client of this.pendingHello) { this.pendingHello.delete(client); this.sendHello(client, ok); }
  }

  private async onChildExit(exitCode: number): Promise<void> {
    if (this.stopping) return;
    this.clearIdleTimer();
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = undefined;
    }
    this.resolveState(false);
    for (const command of this.pending.values()) sendSocket(command.socket, { type: "command_response", commandId: command.commandId, state: "unknown", reason: "pi_child_exit" });
    this.pending.clear();
    if (this.activeTurn) {
      this.publish({ eventId: randomUUID(), sessionId: this.config.sessionId, turnId: this.activeTurn.turnId, kind: "unknown", reason: "pi_child_exit" });
      this.activeTurn = undefined;
    }
    this.writeMetadata("stopped", exitCode);
    this.stopping = true;
    for (const client of this.clients) client.socket.destroy();
    await new Promise<void>(resolve => this.server?.close(() => resolve()) ?? resolve());
    safeUnlink(this.config.socketPath);
    this.ownershipLease?.release();
  }
}

export async function runPiBroker(config: PiBrokerConfig): Promise<void> {
  await new PiBroker(config).run();
}

// The token-bearing config is handed off via a private (mode-0600) file, never
// inline argv/log: argv is world-readable through /proc/<pid>/cmdline and ps,
// and both ownerToken and any bound coordinator token would otherwise leak.
if (Bun.argv[2] === "--pi-broker-file") {
  const configPath = Bun.argv[3];
  if (!configPath) process.exit(2);
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(configPath, "utf8")); } catch { process.exit(2); }
  if (!isObject(parsed)) process.exit(2);
  safeUnlink(configPath); // one-shot handoff; the broker holds the config in memory from here.
  void runPiBroker(parsed as unknown as PiBrokerConfig).catch(() => process.exit(1));
}

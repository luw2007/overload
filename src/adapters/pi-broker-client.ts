import { createConnection, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { BrokerMetadata } from "./pi-broker";
import type { CommandReceipt, RuntimeEvent, SessionReference } from "./types";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function boolValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}
function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function sendSocket(socket: Socket, value: JsonObject): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
}

export class JsonlFramer {
  private pending = "";
  push(chunk: string | Uint8Array): JsonObject[] {
    this.pending += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk, { stream: true });
    const lines = this.pending.split("\n");
    this.pending = lines.pop() ?? "";
    const values: JsonObject[] = [];
    for (const line of lines) {
      const text = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (!text) continue;
      const value: unknown = JSON.parse(text);
      if (!isObject(value)) throw new Error("rpc_non_object_record");
      values.push(value);
    }
    return values;
  }
  finish(): JsonObject[] {
    if (!this.pending) return [];
    const text = this.pending.endsWith("\r") ? this.pending.slice(0, -1) : this.pending;
    this.pending = "";
    const value: unknown = JSON.parse(text);
    if (!isObject(value)) throw new Error("rpc_non_object_record");
    return [value];
  }
}

export function connectPiBroker(socketPath: string, token: string, after: number, timeoutMs = 5000): Promise<PiBrokerClient> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const framer = new JsonlFramer();
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("runtime_connect_timeout")); }, timeoutMs);
    const client = new PiBrokerClient(socket, framer, token, after, timeoutMs);
    socket.once("error", error => { clearTimeout(timer); reject(error); client.fail(error); });
    socket.on("data", chunk => {
      try { for (const record of framer.push(chunk)) client.receive(record, () => clearTimeout(timer), resolve, reject); }
      catch (error) { clearTimeout(timer); socket.destroy(); reject(error); }
    });
    socket.once("close", () => client.fail(new Error("runtime_broker_closed")));
  });
}

export class PiBrokerClient {
  private readonly pending = new Map<string, { resolve: (receipt: CommandReceipt) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly queue: RuntimeEvent[] = [];
  private readonly waiters: Array<(result: IteratorResult<RuntimeEvent>) => void> = [];
  private ended = false;
  private lastSeq: number;
  private referenceValue: SessionReference | undefined;
  constructor(private readonly socket: Socket, private readonly framer: JsonlFramer, private readonly token: string, private readonly after: number, private readonly timeoutMs: number) {
    this.lastSeq = after;
    sendSocket(socket, { op: "hello", token, after });
  }
  get reference(): SessionReference | undefined { return this.referenceValue; }
  receive(record: JsonObject, done: () => void, resolve: (client: PiBrokerClient) => void, reject: (error: Error) => void): void {
    const type = stringValue(record.type);
    if (type === "hello") {
      done();
      if (boolValue(record.ok) !== true || !isObject(record.reference)) { reject(new Error(stringValue(record.reason) ?? "runtime_hello_rejected")); this.socket.destroy(); return; }
      const r = record.reference;
      const runtimeKind = stringValue(r.runtimeKind), sessionId = stringValue(r.sessionId), ownerId = stringValue(r.ownerId), cwd = stringValue(r.cwd);
      if (!runtimeKind || !sessionId || !ownerId || !cwd) { reject(new Error("runtime_reference_invalid")); this.socket.destroy(); return; }
      this.referenceValue = { runtimeKind, sessionId, ownerId, cwd, ...(stringValue(r.sessionFile) ? { sessionFile: stringValue(r.sessionFile) } : {}), ...(numberValue(r.pgid) ? { pgid: numberValue(r.pgid) } : {}), ...(numberValue(r.pid) ? { pid: numberValue(r.pid) } : {}) };
      resolve(this); return;
    }
    if (type === "event") {
      const seq = numberValue(record.seq) ?? this.lastSeq;
      this.lastSeq = Math.max(this.lastSeq, seq);
      if (isObject(record.event)) this.pushEvent(record.event as unknown as RuntimeEvent);
      return;
    }
    if (type === "command_response") {
      const commandId = stringValue(record.commandId); if (!commandId) return;
      const item = this.pending.get(commandId); if (!item) return;
      this.pending.delete(commandId); clearTimeout(item.timer);
      const state = stringValue(record.state);
      item.resolve(state === "accepted" || state === "rejected" || state === "unknown" ? { state, commandId, ...(stringValue(record.reason) ? { reason: stringValue(record.reason) } : {}) } : { state: "unknown", commandId, reason: "runtime_invalid_receipt" });
    }
  }
  command(payload: JsonObject, turnId?: string): Promise<CommandReceipt> {
    const commandId = `cmd-${randomUUID()}`;
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.pending.delete(commandId); resolve({ state: "unknown", commandId, reason: "runtime_command_timeout" }); }, this.timeoutMs);
      this.pending.set(commandId, { resolve, timer });
      try { sendSocket(this.socket, { op: "command", token: this.token, commandId, ...(turnId ? { turnId } : {}), payload }); }
      catch (error) { clearTimeout(timer); this.pending.delete(commandId); resolve({ state: "unknown", commandId, reason: String(error) }); }
    });
  }
  pushEvent(event: RuntimeEvent): void { if (this.waiters.length) this.waiters.shift()!({ value: event, done: false }); else this.queue.push(event); }
  fail(_error: Error): void { if (this.ended) return; this.ended = true; for (const item of this.pending.values()) { clearTimeout(item.timer); item.resolve({ state: "unknown", commandId: "", reason: "runtime_broker_closed" }); } this.pending.clear(); while (this.waiters.length) this.waiters.shift()!({ value: undefined, done: true }); }
  async *events(): AsyncIterable<RuntimeEvent> { while (!this.ended || this.queue.length) { if (this.queue.length) { yield this.queue.shift()!; continue; } const next = await new Promise<IteratorResult<RuntimeEvent>>(resolve => this.waiters.push(resolve)); if (next.done) return; yield next.value; } }
  close(): void { this.socket.destroy(); this.fail(new Error("runtime_client_closed")); }
}

export async function stopPiBroker(socketPath: string, ownerToken: string, timeoutMs = 5_000): Promise<CommandReceipt> {
  const client = await connectPiBroker(socketPath, ownerToken, 0, timeoutMs);
  try { return await client.command({ type: "shutdown" }); } finally { client.close(); }
}

export function brokerMetadataPath(runtimeRoot: string, sessionId: string): string { return join(runtimeRoot, "metadata", `${sessionId}.json`); }
export function brokerSocketPath(runtimeRoot: string, sessionId: string): string { return join(runtimeRoot, "sockets", `${sessionId}.sock`); }
export function readBrokerMetadata(path: string): BrokerMetadata | null {
  try { const value: unknown = JSON.parse(readFileSync(path, "utf8")); return isObject(value) && typeof value.sessionId === "string" && typeof value.ownerId === "string" && typeof value.ownerToken === "string" && typeof value.socketPath === "string" ? value as unknown as BrokerMetadata : null; } catch { return null; }
}

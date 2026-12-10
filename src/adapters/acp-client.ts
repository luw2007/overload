import { JsonlFramer } from "./pi-broker-client";

export type JsonRpcId = string | number;
export type JsonObject = Record<string, unknown>;

export interface AcpClientOptions {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env?: Record<string, string | undefined>;
  readonly stderrLimit?: number;
  readonly onNotification?: (method: string, params: JsonObject | undefined) => void;
  readonly onRequest?: (id: JsonRpcId, method: string, params: JsonObject | undefined) => void;
  readonly onExit?: (exitCode: number | null, error?: Error) => void;
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type ChildStdin = {
  write(data: string): number | Promise<number>;
  flush?: () => void | Promise<void>;
  end?: () => void | Promise<void>;
};

const DEFAULT_STDERR_LIMIT = 16 * 1024;
const CLOSE_GRACE_MS = 3_000;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/**
 * Minimal zero-dependency stdio JSON-RPC 2.0 client for ACP (Agent Client Protocol) servers.
 * Supports client->agent requests/notifications and agent->client bidirectional requests/notifications.
 */
export class AcpClient {
  readonly pid: number;
  private readonly proc: ReturnType<typeof Bun.spawn>;
  private readonly framer = new JsonlFramer();
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly stderrLimit: number;
  private readonly onNotification?: AcpClientOptions["onNotification"];
  private readonly onRequest?: AcpClientOptions["onRequest"];
  private readonly onExit?: AcpClientOptions["onExit"];
  private nextId = 1;
  private stderrTail = "";
  private closed = false;
  private exitNotified = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: AcpClientOptions) {
    if (!options.command.length) throw new Error("acp_command_empty");
    this.stderrLimit = options.stderrLimit ?? DEFAULT_STDERR_LIMIT;
    this.onNotification = options.onNotification;
    this.onRequest = options.onRequest;
    this.onExit = options.onExit;

    const env = options.env ? { ...process.env, ...options.env } : process.env;
    this.proc = Bun.spawn([...options.command], {
      cwd: options.cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    this.pid = this.proc.pid;

    void this.readStdout(this.proc.stdout as AsyncIterable<Uint8Array>);
    void this.readStderr(this.proc.stderr as AsyncIterable<Uint8Array>);
    void this.proc.exited.then((code) => {
      this.handleProcessExit(code);
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  request<T = JsonObject>(method: string, params?: JsonObject, timeoutMs = 30_000): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`acp_client_closed:${method}`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: PendingRequest = {
        resolve: (value) => resolve(value as T),
        reject,
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`acp_request_timeout:${method}`));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      void this.sendRaw({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      }).catch((error) => {
        const current = this.pending.get(id);
        if (!current) return;
        this.pending.delete(id);
        if (current.timer) clearTimeout(current.timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  notify(method: string, params?: JsonObject): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.sendRaw({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  respond(id: JsonRpcId, result: JsonObject): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.sendRaw({ jsonrpc: "2.0", id, result });
  }

  respondError(id: JsonRpcId, code: number, message: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.sendRaw({ jsonrpc: "2.0", id, error: { code, message } });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(new Error("acp_client_closed"));
    try {
      const stdin = this.proc.stdin as ChildStdin | undefined;
      await stdin?.end?.();
    } catch {}
    try {
      this.proc.kill("SIGTERM");
    } catch {}
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.proc.exited,
        new Promise<void>((resolve) => {
          killTimer = setTimeout(() => {
            try {
              this.proc.kill("SIGKILL");
            } catch {}
            resolve();
          }, CLOSE_GRACE_MS);
          killTimer.unref?.();
        }),
      ]);
    } finally {
      if (killTimer) clearTimeout(killTimer);
    }
    this.notifyExit(this.proc.exitCode ?? null);
  }

  private sendRaw(record: JsonObject): Promise<void> {
    const line = `${JSON.stringify(record)}\n`;
    this.writeChain = this.writeChain
      .catch(() => {})
      .then(async () => {
        const stdin = this.proc.stdin as ChildStdin | undefined;
        if (!stdin) throw new Error("acp_stdin_unavailable");
        await stdin.write(line);
        await stdin.flush?.();
      });
    return this.writeChain;
  }

  private async readStdout(stream: AsyncIterable<Uint8Array>): Promise<void> {
    try {
      for await (const chunk of stream) {
        let records: JsonObject[];
        try {
          records = this.framer.push(chunk);
        } catch (error) {
          this.handleProtocolError(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        for (const record of records) this.dispatchRecord(record);
      }
      for (const record of this.framer.finish()) this.dispatchRecord(record);
    } catch (error) {
      if (!this.closed) {
        this.handleProtocolError(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private async readStderr(stream: AsyncIterable<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream) {
        this.stderrTail = `${this.stderrTail}${decoder.decode(chunk, { stream: true })}`.slice(-this.stderrLimit);
      }
    } catch {
      /* process exit status remains authoritative */
    }
  }

  private dispatchRecord(record: JsonObject): void {
    const hasMethod = typeof record.method === "string";
    const hasId = isRpcId(record.id);

    if (hasMethod && hasId) {
      const params = isObject(record.params) ? record.params : undefined;
      if (this.onRequest) {
        this.onRequest(record.id as JsonRpcId, record.method as string, params);
      } else {
        void this.respondError(record.id as JsonRpcId, -32601, `Method not found: ${record.method}`);
      }
      return;
    }

    if (hasMethod) {
      const params = isObject(record.params) ? record.params : undefined;
      this.onNotification?.(record.method as string, params);
      return;
    }

    if (hasId) {
      const id = record.id as JsonRpcId;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      if (isObject(record.error)) {
        const message = typeof record.error.message === "string" ? record.error.message : "acp_rpc_error";
        const code = typeof record.error.code === "number" ? record.error.code : -32000;
        pending.reject(new Error(`acp_rpc_error(${code}): ${message}`));
      } else {
        pending.resolve(record.result);
      }
    }
  }

  private handleProtocolError(error: Error): void {
    this.closed = true;
    this.rejectAllPending(error);
    try {
      this.proc.kill("SIGTERM");
    } catch {}
    this.notifyExit(this.proc.exitCode ?? null, error);
  }

  private handleProcessExit(exitCode: number): void {
    const expected = this.closed;
    this.closed = true;
    const reason = expected
      ? new Error("acp_client_closed")
      : new Error(this.stderrTail ? `acp_child_exit(${exitCode}): ${this.stderrTail.trim().slice(-200)}` : `acp_child_exit(${exitCode})`);
    this.rejectAllPending(reason);
    this.notifyExit(exitCode, expected ? undefined : reason);
  }

  private rejectAllPending(error: Error): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private notifyExit(exitCode: number | null, error?: Error): void {
    if (this.exitNotified) return;
    this.exitNotified = true;
    this.onExit?.(exitCode, error);
  }
}

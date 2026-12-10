import { randomBytes } from "node:crypto";
import type { Subprocess } from "bun";

export interface BrowserFailedRequest {
  readonly url: string;
  readonly status?: number;
  readonly errorText?: string;
}

export interface BrowserCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite?: string;
}

interface RpcCommand {
  readonly id: number;
  readonly op: string;
  readonly args?: Record<string, unknown>;
}

interface RpcReply {
  readonly id: number;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

export interface DiagnosticsSnapshot {
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: BrowserFailedRequest[];
}

/** Discovers the installed `ego-browser` CLI executable. */
export function findEgoBrowserExecutable(): string | null {
  return Bun.which("ego-browser") ?? null;
}

/**
 * In-page diagnostic collector injected via `Page.addScriptToEvaluateOnNewDocument`.
 * Records uncaught errors, console.error calls, and failed fetch responses (>= 400 or rejected)
 * on the test page without touching any browser-wide profile settings.
 */
const DIAGNOSTICS_INIT_SCRIPT = `(() => {
  if (window.__overloadE2eDiagInstalled) return;
  window.__overloadE2eDiagInstalled = true;
  const diag = { consoleErrors: [], pageErrors: [], failedRequests: [] };
  window.__overloadE2eDiag = diag;

  window.addEventListener("error", (ev) => {
    diag.pageErrors.push(String(ev.error?.stack || ev.message || "window.error"));
  });
  window.addEventListener("unhandledrejection", (ev) => {
    const r = ev.reason;
    diag.pageErrors.push(String(r?.stack || r?.message || r || "unhandledrejection"));
  });

  const origConsoleError = console.error.bind(console);
  console.error = (...args) => {
    try {
      diag.consoleErrors.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
    } catch {}
    return origConsoleError(...args);
  };

  if (typeof window.fetch === "function") {
    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const reqUrl = typeof input === "string" ? input : (input instanceof URL ? input.href : String(input?.url || ""));
      try {
        const res = await origFetch(input, init);
        if (res.status >= 400) {
          diag.failedRequests.push({ url: res.url || reqUrl, status: res.status });
        }
        return res;
      } catch (err) {
        if (err?.name !== "AbortError") {
          diag.failedRequests.push({ url: reqUrl, errorText: String(err?.message || err) });
        }
        throw err;
      }
    };
  }
})();`;

function buildBridgeScript(rpcBaseUrl: string, rpcToken: string, spaceName: string): string {
  return `
const RPC_BASE = ${JSON.stringify(rpcBaseUrl)};
const RPC_TOKEN = ${JSON.stringify(rpcToken)};
const SPACE_NAME = ${JSON.stringify(spaceName)};
const DIAG_INIT = ${JSON.stringify(DIAGNOSTICS_INIT_SCRIPT)};

const headers = {
  "authorization": "Bearer " + RPC_TOKEN,
  "content-type": "application/json",
};

let task = null;
let page = null;

async function postReply(payload) {
  await fetch(RPC_BASE + "/reply", {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
}

async function handleCommand(cmd) {
  const a = cmd.args || {};
  switch (cmd.op) {
    case "init": {
      task = await taskSpace(SPACE_NAME);
      page = task.page("p1");
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: DIAG_INIT });
      return { spaceId: task.spaceId, page: page.label };
    }
    case "goto": {
      await page.goto(a.url, a.timeoutMs ? { timeout: a.timeoutMs } : undefined);
      await page.waitForLoadState("load");
      return { url: await page.url() };
    }
    case "reload": {
      await page.reload(a.timeoutMs ? { timeout: a.timeoutMs } : undefined);
      await page.waitForLoadState("load");
      return { url: await page.url() };
    }
    case "evaluate": {
      return await page.evaluate((code) => (0, eval)(code), a.expression);
    }
    case "waitForSelector": {
      await page.waitForSelector(a.selector, { timeout: a.timeoutMs ?? 10000 });
      return true;
    }
    case "waitForFunction": {
      await page.waitForFunction(
        (code) => Boolean((0, eval)(code)),
        a.predicateExpr,
        { timeout: a.timeoutMs ?? 10000 },
      );
      return true;
    }
    case "click": {
      await page.waitForSelector(a.selector, { timeout: a.timeoutMs ?? 10000 });
      await page.click(a.selector, a.label ? { label: a.label } : undefined);
      return true;
    }
    case "fill": {
      await page.waitForSelector(a.selector, { timeout: a.timeoutMs ?? 10000 });
      await page.fill(a.selector, a.value);
      return true;
    }
    case "pressKey": {
      await page.keyboard.press(a.chord);
      return true;
    }
    case "pageFetch": {
      return await page.fetch(a.url, a.options || undefined);
    }
    case "deleteCookie": {
      await page.cdp("Network.deleteCookies", {
        name: a.name,
        domain: a.domain,
        path: a.path ?? "/",
      });
      return true;
    }
    case "getDiagnostics": {
      return await page.evaluate(() => {
        const d = window.__overloadE2eDiag;
        if (!d) return { consoleErrors: [], pageErrors: [], failedRequests: [] };
        return {
          consoleErrors: d.consoleErrors.slice(),
          pageErrors: d.pageErrors.slice(),
          failedRequests: d.failedRequests.slice(),
        };
      });
    }
    case "clearDiagnostics": {
      await page.evaluate(() => {
        const d = window.__overloadE2eDiag;
        if (d) {
          d.consoleErrors.length = 0;
          d.pageErrors.length = 0;
          d.failedRequests.length = 0;
        }
      });
      return true;
    }
    case "finish": {
      if (task) {
        await task.finish({ keep: [] });
        task = null;
        page = null;
      }
      return true;
    }
    default:
      throw new Error("Unknown ego-browser bridge op: " + cmd.op);
  }
}

try {
  while (true) {
    const res = await fetch(RPC_BASE + "/next", { method: "POST", headers });
    if (!res.ok) break;
    const cmd = await res.json();
    if (!cmd || cmd.op === "shutdown") {
      try {
        if (task) await task.finish({ keep: [] });
      } catch {}
      await postReply({ id: cmd?.id ?? 0, ok: true, result: true }).catch(() => {});
      break;
    }
    try {
      const result = await handleCommand(cmd);
      await postReply({ id: cmd.id, ok: true, result });
      if (cmd.op === "finish") break;
    } catch (err) {
      await postReply({
        id: cmd.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
} catch (fatal) {
  console.error("[ego-browser bridge fatal]", fatal instanceof Error ? fatal.message : String(fatal));
  process.exitCode = 1;
}
`;
}

/**
 * Persistent single-TaskSpace bridge to the live `ego-browser` (Ego Lite) runtime.
 * Reuses one `ego-browser nodejs` process and one `p1` page across an E2E suite,
 * and cleanly calls `task.finish({ keep: [] })` on close.
 */
export class EgoBrowserPage {
  private readonly rpcServer: ReturnType<typeof Bun.serve>;
  private readonly proc: Subprocess;
  private readonly dispatch: (op: string, args?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
  private closed = false;

  readonly spaceId: number;

  private constructor(params: {
    rpcServer: ReturnType<typeof Bun.serve>;
    proc: Subprocess;
    spaceId: number;
    dispatch: (op: string, args?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
  }) {
    this.rpcServer = params.rpcServer;
    this.proc = params.proc;
    this.spaceId = params.spaceId;
    this.dispatch = params.dispatch;
  }

  static async open(options: { name?: string; executablePath?: string; timeoutMs?: number } = {}): Promise<EgoBrowserPage> {
    const executable = options.executablePath ?? findEgoBrowserExecutable();
    if (!executable) {
      throw new Error("ego-browser CLI not found on PATH.");
    }
    const token = randomBytes(24).toString("hex");
    const spaceName = options.name ?? `overload-e2e-${randomBytes(4).toString("hex")}`;

    let nextId = 1;
    const commandQueue: RpcCommand[] = [];
    let waitingPollResolve: ((cmd: RpcCommand) => void) | null = null;
    const pendingReplies = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
    >();

    const rpcServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 255,
      async fetch(req) {
        if (req.headers.get("authorization") !== `Bearer ${token}`) {
          return new Response("unauthorized", { status: 401 });
        }
        const { pathname } = new URL(req.url);
        if (pathname === "/next" && req.method === "POST") {
          const next = commandQueue.shift();
          if (next) return Response.json(next);
          const cmd = await new Promise<RpcCommand>((resolve) => {
            waitingPollResolve = resolve;
          });
          return Response.json(cmd);
        }
        if (pathname === "/reply" && req.method === "POST") {
          const reply = (await req.json()) as RpcReply;
          const waiter = pendingReplies.get(reply.id);
          if (waiter) {
            pendingReplies.delete(reply.id);
            clearTimeout(waiter.timer);
            if (reply.ok) waiter.resolve(reply.result);
            else waiter.reject(new Error(reply.error || "ego-browser command failed"));
          }
          return Response.json({ ok: true });
        }
        return new Response("not_found", { status: 404 });
      },
    });

    const rpcBaseUrl = `http://127.0.0.1:${rpcServer.port}`;
    const script = buildBridgeScript(rpcBaseUrl, token, spaceName);
    const proc = Bun.spawn([executable, "nodejs", "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    });

    const stderrChunks: string[] = [];
    if (proc.stderr && typeof proc.stderr !== "number") {
      const reader = proc.stderr.getReader();
      const dec = new TextDecoder();
      void (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) stderrChunks.push(dec.decode(value, { stream: true }));
          }
        } catch {}
      })();
    }

    const dispatch = (op: string, args?: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> => {
      const id = nextId++;
      const cmd: RpcCommand = { id, op, args };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingReplies.delete(id);
          reject(new Error(`ego-browser op '${op}' timed out after ${timeoutMs}ms. stderr: ${stderrChunks.join("").slice(0, 600)}`));
        }, timeoutMs);
        pendingReplies.set(id, { resolve, reject, timer });
        if (waitingPollResolve) {
          const fn = waitingPollResolve;
          waitingPollResolve = null;
          fn(cmd);
        } else {
          commandQueue.push(cmd);
        }
      });
    };

    void proc.exited.then((code) => {
      for (const [id, waiter] of pendingReplies) {
        clearTimeout(waiter.timer);
        waiter.reject(
          new Error(`ego-browser bridge exited (code=${code}). stderr: ${stderrChunks.join("").slice(0, 800)}`),
        );
        pendingReplies.delete(id);
      }
    });

    try {
      const initResult = (await dispatch("init", undefined, options.timeoutMs ?? 20_000)) as { spaceId: number };
      return new EgoBrowserPage({
        rpcServer,
        proc,
        spaceId: initResult.spaceId,
        dispatch,
      });
    } catch (err) {
      try { proc.kill(); } catch {}
      try { rpcServer.stop(true); } catch {}
      throw err;
    }
  }

  private call<T = unknown>(op: string, args?: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error("EgoBrowserPage is closed"));
    return this.dispatch(op, args, timeoutMs) as Promise<T>;
  }

  async goto(url: string, timeoutMs = 15_000): Promise<void> {
    await this.call("goto", { url, timeoutMs }, timeoutMs + 2_000);
  }

  async reload(timeoutMs = 15_000): Promise<void> {
    await this.call("reload", { timeoutMs }, timeoutMs + 2_000);
  }

  async evaluate<T = unknown>(expression: string, timeoutMs = 15_000): Promise<T> {
    return this.call<T>("evaluate", { expression }, timeoutMs);
  }

  async waitForSelector(selector: string, timeoutMs = 10_000): Promise<void> {
    await this.call("waitForSelector", { selector, timeoutMs }, timeoutMs + 2_000);
  }

  async waitForFunction(predicateExpr: string, timeoutMs = 10_000): Promise<void> {
    await this.call("waitForFunction", { predicateExpr, timeoutMs }, timeoutMs + 2_000);
  }

  async click(selector: string, label?: string, timeoutMs = 10_000): Promise<void> {
    await this.call("click", { selector, label, timeoutMs }, timeoutMs + 2_000);
  }

  async fill(selector: string, value: string, timeoutMs = 10_000): Promise<void> {
    await this.call("fill", { selector, value, timeoutMs }, timeoutMs + 2_000);
  }

  async pressKey(chord: string): Promise<void> {
    await this.call("pressKey", { chord });
  }

  async pageFetch(
    url: string,
    options?: { method?: string; headers?: Record<string, string>; body?: string; timeout?: number },
  ): Promise<{ ok: boolean; status: number; statusText: string; url: string; body: string }> {
    return this.call("pageFetch", { url, options });
  }

  /** Deletes ONLY one named cookie on one domain (never profile-wide). */
  async deleteCookie(name: string, domain: string, path = "/"): Promise<void> {
    await this.call("deleteCookie", { name, domain, path });
  }

  async getDiagnostics(): Promise<DiagnosticsSnapshot> {
    return this.call<DiagnosticsSnapshot>("getDiagnostics");
  }

  async clearDiagnostics(): Promise<void> {
    await this.call("clearDiagnostics");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.call("finish", undefined, 10_000);
    } catch {}
    this.closed = true;
    try {
      await Promise.race([this.proc.exited, Bun.sleep(2_000)]);
    } catch {}
    try { this.proc.kill(); } catch {}
    try { this.rpcServer.stop(true); } catch {}
  }
}

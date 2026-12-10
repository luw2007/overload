import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMailbox } from "../decision-bot/mailbox";
import { AcpRuntime, parseAcpCommand } from "./acp";
import { AdapterService } from "./service";
import type { ChannelAdapter, ChannelEvent, ChannelMessage, RuntimeEvent } from "./types";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const FAKE_ACP_SERVER = `#!/usr/bin/env bun
const decoder = new TextDecoder();
let buf = "";
let nextAgentReqId = 1000;
let sessionSeq = 0;
let activeSessionId = null;
let loadedSessions = new Set();
let selectedModel = null;
const pendingPermissionResolvers = new Map();
const activeCancelFlags = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let nl = buf.indexOf("\\n");
  while (nl >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);

    // Response to an agent->client permission request
    if (msg.id !== undefined && msg.method === undefined) {
      const resolver = pendingPermissionResolvers.get(msg.id);
      if (resolver) {
        pendingPermissionResolvers.delete(msg.id);
        resolver(msg.result);
      }
      continue;
    }

    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "fake-acp", version: "1.0.0" },
          agentCapabilities: { loadSession: true },
        },
      });
      continue;
    }

    if (msg.method === "session/new") {
      activeSessionId = "acp-sess-" + (++sessionSeq);
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: activeSessionId,
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "default/m1",
              options: [{ value: "openai/gpt-5", name: "GPT-5" }],
            },
          ],
        },
      });
      continue;
    }

    if (msg.method === "session/set_config_option") {
      if (msg.params?.configId === "model") selectedModel = msg.params.value;
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      continue;
    }

    if (msg.method === "session/load") {
      activeSessionId = msg.params.sessionId;
      loadedSessions.add(activeSessionId);
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      continue;
    }

    if (msg.method === "session/cancel") {
      const flag = activeCancelFlags.get(msg.params?.sessionId);
      if (flag) flag.cancelled = true;
      continue;
    }

    if (msg.method === "session/prompt") {
      const sid = msg.params.sessionId;
      const text = msg.params.prompt?.[0]?.text ?? "";
      const cancelFlag = { cancelled: false };
      activeCancelFlags.set(sid, cancelFlag);

      if (text.includes("SLOW_CANCEL")) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } },
          },
        });
        setTimeout(() => {
          activeCancelFlags.delete(sid);
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: cancelFlag.cancelled ? "cancelled" : "end_turn" },
          });
        }, 120);
        continue;
      }

      if (text.includes("NEED_PERMISSION")) {
        const reqId = nextAgentReqId++;
        const permPromise = new Promise((resolve) => pendingPermissionResolvers.set(reqId, resolve));
        send({
          jsonrpc: "2.0",
          id: reqId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc-perm-1", title: "Run rm -rf build/", kind: "execute" },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
        void permPromise.then((permResult) => {
          activeCancelFlags.delete(sid);
          const chosen = permResult?.outcome?.outcome === "selected" ? permResult.outcome.optionId : "cancelled";
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm=" + chosen } },
            },
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        });
        continue;
      }

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Inspect repo", kind: "search", status: "in_progress" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" },
        },
      });
      const prefix = loadedSessions.has(sid) ? "restored:" : (selectedModel ? selectedModel + ":" : "");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: prefix + text } },
        },
      });
      activeCancelFlags.delete(sid);
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
}
`;

function setupFakeAcp(): { root: string; serverPath: string } {
  const root = mkdtempSync(join(tmpdir(), "overload-acp-test-"));
  roots.push(root);
  const serverPath = join(root, "fake-acp.mjs");
  writeFileSync(serverPath, FAKE_ACP_SERVER);
  chmodSync(serverPath, 0o755);
  return { root, serverPath };
}

async function collectUntil(
  iter: AsyncIterator<RuntimeEvent>,
  predicate: (event: RuntimeEvent) => boolean,
  timeoutMs = 5000,
): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const next = await Promise.race([
      iter.next(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("event_wait_timeout")), Math.max(10, deadline - Date.now()))),
    ]);
    if (next.done) break;
    events.push(next.value);
    if (predicate(next.value)) break;
  }
  return events;
}

describe("parseAcpCommand", () => {
  test("splits simple and quoted ACP commands", () => {
    expect(parseAcpCommand("omp acp")).toEqual(["omp", "acp"]);
    expect(parseAcpCommand('"/opt/my agent/bin" --acp --flag "a b"')).toEqual([
      "/opt/my agent/bin",
      "--acp",
      "--flag",
      "a b",
    ]);
  });
});

describe("AcpRuntime", () => {
  test("starts session, sets model, streams tool/output/completed events, and handles cancel", async () => {
    const { root, serverPath } = setupFakeAcp();
    const runtime = new AcpRuntime({ kind: "acp", command: [serverPath], idleTimeoutMs: 0 });
    const handle = await runtime.start({
      sessionId: "sess-1",
      ownerId: "owner-1",
      cwd: root,
      provider: "openai",
      model: "gpt-5",
    });
    try {
      expect(handle.reference).toMatchObject({
        runtimeKind: "acp",
        sessionId: "sess-1",
        ownerId: "owner-1",
        cwd: root,
        sessionFile: "acp-sess-1",
      });
      const iter = handle.events[Symbol.asyncIterator]();
      const receipt = await handle.submit({ turnId: "t1", text: "hello" });
      expect(receipt.state).toBe("accepted");
      const events = await collectUntil(iter, (e) => e.kind === "completed");
      expect(events.map((e) => e.kind)).toEqual(["tool_started", "tool_finished", "output", "completed"]);
      expect(events[0]).toMatchObject({ kind: "tool_started", toolName: "grep" });
      expect(events[1]).toMatchObject({ kind: "tool_finished", toolName: "grep" });
      expect(events[2]).toMatchObject({ kind: "output", text: "openai/gpt-5:hello" });

      // Cancellation path
      const slowReceipt = await handle.submit({ turnId: "t2", text: "SLOW_CANCEL" });
      expect(slowReceipt.state).toBe("accepted");
      const cancelReceipt = await handle.cancel("t2");
      expect(cancelReceipt.state).toBe("accepted");
      const cancelEvents = await collectUntil(iter, (e) => e.kind === "unknown");
      expect(cancelEvents.at(-1)).toMatchObject({ kind: "unknown", turnId: "t2", reason: "cancelled" });
    } finally {
      await handle.close();
    }
  });

  test("handles bidirectional session/request_permission -> blocked -> answer() roundtrip", async () => {
    const { root, serverPath } = setupFakeAcp();
    const runtime = new AcpRuntime({ kind: "acp", command: [serverPath], idleTimeoutMs: 0 });
    const handle = await runtime.start({ sessionId: "sess-perm", ownerId: "owner-1", cwd: root });
    try {
      const iter = handle.events[Symbol.asyncIterator]();
      await handle.submit({ turnId: "t-perm", text: "NEED_PERMISSION" });
      const blockedEvents = await collectUntil(iter, (e) => e.kind === "blocked");
      const blocked = blockedEvents.at(-1)!;
      expect(blocked).toMatchObject({
        kind: "blocked",
        turnId: "t-perm",
        requestMethod: "select",
        text: "Run rm -rf build/",
        options: ["Allow once", "Reject"],
      });
      const answerReceipt = await handle.answer!(blocked.requestId!, "Allow once");
      expect(answerReceipt.state).toBe("accepted");
      const afterEvents = await collectUntil(iter, (e) => e.kind === "completed");
      expect(afterEvents.find((e) => e.kind === "output")).toMatchObject({ text: "perm=allow_once" });
      expect(afterEvents.at(-1)).toMatchObject({ kind: "completed", turnId: "t-perm" });
    } finally {
      await handle.close();
    }
  });

  test("shuts down cleanly on idleTimeoutMs and restores via session/load on next turn", async () => {
    const { root, serverPath } = setupFakeAcp();
    const runtime = new AcpRuntime({ kind: "acp", command: [serverPath], idleTimeoutMs: 120 });
    const handle = await runtime.start({ sessionId: "sess-idle", ownerId: "owner-1", cwd: root });
    const ref = handle.reference;
    const iter = handle.events[Symbol.asyncIterator]();
    // Wait for idle timeout to close the handle and end the event stream cleanly.
    const end = await Promise.race([
      iter.next(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("idle_close_timeout")), 3000)),
    ]);
    expect(end.done).toBe(true);
    await expect(runtime.connect(ref)).rejects.toThrow("runtime_not_live");

    // Restore via session/load using persisted sessionFile (acpSessionId)
    const restored = await runtime.restore(ref, {});
    try {
      const restoredIter = restored.events[Symbol.asyncIterator]();
      await restored.submit({ turnId: "t-restored", text: "ping" });
      const events = await collectUntil(restoredIter, (e) => e.kind === "completed");
      expect(events.find((e) => e.kind === "output")).toMatchObject({ text: "restored:ping" });
    } finally {
      await restored.close();
    }
  });

  test("rejects requiredApprovalGate policy fail-fast", async () => {
    const { root, serverPath } = setupFakeAcp();
    const runtime = new AcpRuntime({ kind: "acp", command: [serverPath], idleTimeoutMs: 0 });
    await expect(
      runtime.start({ sessionId: "sess-sec", ownerId: "owner-1", cwd: root, requiredApprovalGate: true }),
    ).rejects.toThrow("acp_required_approval_gate_unsupported");
  });

  test("integrates end-to-end with AdapterService for permission card decision and idle restore", async () => {
    const { root, serverPath } = setupFakeAcp();
    const db = openMailbox(join(root, "control.db"));
    const runtime = new AcpRuntime({ kind: "acp", command: [serverPath], idleTimeoutMs: 150 });
    const sent: ChannelMessage[] = [];
    const channel: ChannelAdapter = {
      kind: "test",
      instanceId: "feishu-acp",
      capabilities: { update: true, actions: true },
      async start() {},
      async stop() {},
      async send(message) {
        sent.push(message);
        return { state: "sent", messageId: message.replaceMessageId ?? `msg-${sent.length}` };
      },
    };
    const service = new AdapterService(db, {
      runtime,
      channels: [channel],
      cwd: root,
      authorize: () => "owner-1",
    });
    const baseEvent = (id: string, text: string): Extract<ChannelEvent, { kind: "message" }> => ({
      kind: "message",
      eventId: id,
      identity: { instanceId: "feishu-acp", tenantId: "t1", userId: "owner-1" },
      address: { instanceId: "feishu-acp", tenantId: "t1", chatId: "chat-acp" },
      messageId: `src-${id}`,
      text,
      receivedAt: Date.now(),
    });
    try {
      await service.start();
      await service.accept(baseEvent("m1", "NEED_PERMISSION"));
      await service.tick();

      // Wait until the ACP permission card is projected & sent
      const cardDeadline = Date.now() + 4000;
      while (!sent.some((m) => m.decision) && Date.now() < cardDeadline) {
        await new Promise((r) => setTimeout(r, 25));
        await service.tick();
      }
      const card = sent.find((m) => m.decision)!;
      expect(card.decision?.options).toEqual(["Allow once", "Reject"]);

      const cardBinding = db
        .query("SELECT message_id FROM channel_card_bindings WHERE item_id=?")
        .get(card.decision!.itemId) as { message_id: string };
      await service.accept({
        ...baseEvent("dec-1", ""),
        kind: "decision",
        messageId: cardBinding.message_id,
        itemId: card.decision!.itemId,
        revision: card.decision!.revision,
        materialFingerprint: card.decision!.materialFingerprint,
        answer: "Allow once",
      });

      const doneDeadline = Date.now() + 4000;
      while (!sent.some((m) => m.text.includes("perm=allow_once")) && Date.now() < doneDeadline) {
        await new Promise((r) => setTimeout(r, 25));
        await service.tick();
      }
      expect(sent.some((m) => m.text.includes("perm=allow_once"))).toBe(true);

      // Wait for idle timeout (150ms) and verify tick() produces no error spam
      await new Promise((r) => setTimeout(r, 300));
      const countAfterIdle = sent.length;
      await service.tick();
      expect(sent.slice(countAfterIdle)).toEqual([]);

      // Send second message -> transparently restores via session/load
      await service.accept(baseEvent("m2", "follow-up"));
      const followDeadline = Date.now() + 4000;
      while (!sent.some((m) => m.text.includes("restored:follow-up")) && Date.now() < followDeadline) {
        await new Promise((r) => setTimeout(r, 25));
        await service.tick();
      }
      expect(sent.some((m) => m.text.includes("restored:follow-up"))).toBe(true);
    } finally {
      await service.stop();
      db.close();
    }
  }, 15_000);
});

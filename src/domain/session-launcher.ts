import type { Database } from "bun:sqlite";
import { buildFeishuAppLink } from "../adapters/feishu-vip-batcher";
import { defaultExecutor, performJump, type Executor } from "../shared/jump";
import { tableExists } from "../shared/sqlite-helpers";
import type { SessionJumpOutcome, SessionLivenessState } from "./types";

export interface FeishuResolvedLink {
  readonly chatId?: string;
  readonly messageId?: string;
  readonly threadId?: string;
  readonly appLink?: string;
  readonly linkKind?: "message" | "chat";
}

export interface OutboundFeishuAnchor {
  readonly chatId: string;
  readonly rootMessageId?: string;
  readonly messageId: string;
  readonly threadId?: string;
}

export interface SessionJumpTarget {
  readonly stableId: string;
  readonly rawSessionId?: string;
  readonly runtime?: string;
  readonly cwd?: string;
  readonly sessionFile?: string;
  readonly pid?: number;
  readonly pgid?: number;
  readonly state: SessionLivenessState;
  readonly host?: string | null;
  readonly hostBinding?: { readonly platform: string; readonly binding: string; readonly tty?: string | null } | null;
  readonly attachBinding?: { readonly platform: string; readonly binding: string } | null;
}

export interface SessionJumpRequestOptions {
  readonly mode?: "auto" | "focus" | "resume";
  readonly surface?: "auto" | "tern" | "antigravity" | "cmux" | "iterm2";
  readonly cwd?: string;
  readonly runtime?: string;
}

interface TernBlockCandidate {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
  readonly sessionName: string;
  readonly windowKey?: string;
  readonly live: boolean;
}

interface TernProcessInfo {
  readonly child?: { readonly pid?: number; readonly name?: string; readonly argv?: readonly string[]; readonly cwd?: string };
  readonly group?: number;
  readonly foreground?: { readonly pid?: number; readonly name?: string; readonly argv?: readonly string[]; readonly cwd?: string };
}

export function buildFeishuWorkLink(params: {
  readonly chatId?: string | null;
  readonly messageId?: string | null;
  readonly threadId?: string | null;
}): FeishuResolvedLink {
  const chatId = typeof params.chatId === "string" && params.chatId.trim() ? params.chatId.trim() : undefined;
  const messageId = typeof params.messageId === "string" && params.messageId.trim() ? params.messageId.trim() : undefined;
  const threadId = typeof params.threadId === "string" && params.threadId.trim() ? params.threadId.trim() : undefined;

  if (chatId && messageId) {
    return {
      chatId,
      messageId,
      ...(threadId ? { threadId } : {}),
      appLink: buildFeishuAppLink({ chatId, messageId }),
      linkKind: "message",
    };
  }
  if (chatId) {
    return {
      chatId,
      ...(threadId ? { threadId } : {}),
      appLink: buildFeishuAppLink({ chatId }),
      linkKind: "chat",
    };
  }
  if (messageId) {
    const query = new URLSearchParams({ openMessageId: messageId });
    return {
      messageId,
      ...(threadId ? { threadId } : {}),
      appLink: `https://applink.feishu.cn/client/chat/open?${query.toString()}`,
      linkKind: "message",
    };
  }
  return threadId ? { threadId } : {};
}

export function loadOutboundFeishuAnchors(db: Database): {
  readonly byWorkId: Map<string, OutboundFeishuAnchor>;
  readonly byConversationId: Map<string, OutboundFeishuAnchor>;
  readonly byMessageId: Map<string, OutboundFeishuAnchor>;
} {
  const byWorkId = new Map<string, OutboundFeishuAnchor>();
  const byConversationId = new Map<string, OutboundFeishuAnchor>();
  const byMessageId = new Map<string, OutboundFeishuAnchor>();
  if (!tableExists(db, "channel_outbound_ledger")) return { byWorkId, byConversationId, byMessageId };

  try {
    const rows = db
      .query<Record<string, unknown>, []>(
        `SELECT work_id, conversation_id, chat_id, root_message_id, thread_id, message_id
         FROM channel_outbound_ledger
         WHERE chat_id IS NOT NULL AND chat_id <> ''
         ORDER BY created_at DESC
         LIMIT 400`,
      )
      .all();
    for (const r of rows) {
      const chatId = String(r.chat_id || "").trim();
      const messageId = String(r.message_id || "").trim();
      if (!chatId || !messageId) continue;
      const rootMessageId = typeof r.root_message_id === "string" && r.root_message_id.trim() ? r.root_message_id.trim() : undefined;
      const threadId = typeof r.thread_id === "string" && r.thread_id.trim() ? r.thread_id.trim() : undefined;
      const anchor: OutboundFeishuAnchor = {
        chatId,
        messageId,
        ...(rootMessageId ? { rootMessageId } : {}),
        ...(threadId ? { threadId } : {}),
      };
      const wid = typeof r.work_id === "string" ? r.work_id.trim() : "";
      const cid = typeof r.conversation_id === "string" ? r.conversation_id.trim() : "";
      if (wid && !byWorkId.has(wid)) byWorkId.set(wid, anchor);
      if (cid && !byConversationId.has(cid)) byConversationId.set(cid, anchor);
      if (!byMessageId.has(messageId)) byMessageId.set(messageId, anchor);
      if (rootMessageId && !byMessageId.has(rootMessageId)) byMessageId.set(rootMessageId, anchor);
    }
  } catch {}
  return { byWorkId, byConversationId, byMessageId };
}

export function resolveSummaryFeishuFields(
  outbound: ReturnType<typeof loadOutboundFeishuAnchors>,
  input: {
    readonly workId: string;
    readonly convs?: readonly { readonly conversationId: string; readonly anchor: { readonly chatId?: string; readonly rootMessageId?: string; readonly threadId?: string } }[];
    readonly omId?: string;
    readonly omtId?: string;
  },
): {
  readonly feishuChatId?: string;
  readonly feishuRootOmId?: string;
  readonly feishuOmtId?: string;
  readonly feishuAppLink?: string;
  readonly feishuLinkKind?: "message" | "chat";
} {
  const convAnchor = input.convs?.find((c) => c.anchor.rootMessageId || c.anchor.chatId || c.anchor.threadId)?.anchor;
  const outByWork = outbound.byWorkId.get(input.workId);
  const outByConv = input.convs?.map((c) => outbound.byConversationId.get(c.conversationId)).find(Boolean);
  const outByMsg = (input.omId ? outbound.byMessageId.get(input.omId) : undefined)
    ?? (convAnchor?.rootMessageId ? outbound.byMessageId.get(convAnchor.rootMessageId) : undefined);
  const out = outByWork ?? outByConv ?? outByMsg;

  const chatId = convAnchor?.chatId || out?.chatId;
  const messageId = input.omId || convAnchor?.rootMessageId || out?.rootMessageId || out?.messageId;
  const threadId = input.omtId || convAnchor?.threadId || out?.threadId;
  const link = buildFeishuWorkLink({ chatId, messageId, threadId });

  return {
    ...(link.chatId ? { feishuChatId: link.chatId } : {}),
    ...(link.messageId ? { feishuRootOmId: link.messageId } : {}),
    ...(link.threadId ? { feishuOmtId: link.threadId } : {}),
    ...(link.appLink ? { feishuAppLink: link.appLink } : {}),
    ...(link.linkKind ? { feishuLinkKind: link.linkKind } : {}),
  };
}

export function extractRawSessionId(stableId: string): string {
  const raw = String(stableId || "").trim();
  const parts = raw.split(":");
  if (parts.length >= 3 && parts[2]) return parts.slice(2).join(":");
  return raw;
}

export function normalizeRuntime(raw?: string | null): string {
  const r = String(raw || "").trim().toLowerCase();
  if (r === "antigravity" || r === "agy" || r === "antigravity-cli") return "agy";
  if (r.includes("claude")) return "claude";
  if (r.includes("codex")) return "codex";
  if (r === "omp" || r.startsWith("omp-")) return "omp";
  if (r === "pi" || r.startsWith("pi-") || r.includes("pi_broker")) return "pi";
  return r || "unknown";
}

export function isProcessAlive(pid?: number | null): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function buildAgentResumeCommand(
  runtimeRaw: string | undefined,
  opts: { readonly rawSessionId?: string; readonly sessionFile?: string; readonly cwd?: string },
): string[] | null {
  const runtime = normalizeRuntime(runtimeRaw);
  const id = opts.rawSessionId?.trim() || "";
  const file = opts.sessionFile?.trim() || "";

  if (runtime === "pi") {
    return file || id ? ["pi", "--session", file || id] : ["pi", "--continue"];
  }
  if (runtime === "omp") {
    return file || id ? ["omp", "--resume", file || id] : ["omp", "--continue"];
  }
  if (runtime === "claude") {
    return id ? ["claude", "--resume", id] : ["claude", "--continue"];
  }
  if (runtime === "codex") {
    return id ? ["codex", "resume", id] : ["codex", "resume", "--last"];
  }
  if (runtime === "agy") {
    return id ? ["agy", "--resume", id] : ["agy", "--continue"];
  }
  return null;
}

function runtimeMatchesProcessName(runtime: string, procName?: string, argv?: readonly string[]): boolean {
  const name = String(procName || "").toLowerCase();
  const cmd = Array.isArray(argv) ? argv.join(" ").toLowerCase() : "";
  if (runtime === "agy") return name.includes("antigravity") || name === "agy" || cmd.includes("antigravity");
  if (runtime === "pi") return name === "pi" || cmd.includes("/pi ") || cmd.includes(" pi ");
  if (runtime === "omp") return name === "omp" || cmd.includes("/omp ") || cmd.includes(" omp ");
  if (runtime === "claude") return name.includes("claude") || cmd.includes("claude");
  if (runtime === "codex") return name.includes("codex") || cmd.includes("codex");
  return false;
}

function normalizePath(p?: string | null): string {
  return String(p || "").trim().replace(/\/+$/, "");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export async function findLiveTernBlock(
  target: {
    readonly pid?: number;
    readonly pgid?: number;
    readonly rawSessionId?: string;
    readonly runtime?: string;
    readonly cwd?: string;
    readonly allowCwdFallback?: boolean;
  },
  exec: Executor = defaultExecutor,
): Promise<{
  readonly blockId: string;
  readonly windowKey?: string;
  readonly title: string;
  readonly matchedBy: "pid" | "session_id" | "cwd_runtime" | "cwd";
  readonly foregroundName?: string;
} | null> {
  const inspect = await exec("tern", ["inspect", "--json"], 3500);
  if (!inspect.ok || !inspect.stdout) return null;

  let parsed: {
    sessions?: Array<{
      name?: string;
      tabs?: Array<{
        blocks?: Array<{ id?: number | string; title?: string; cwd?: string; live?: boolean }>;
      }>;
    }>;
    clients?: Array<{ kind?: string; window?: string }>;
  };
  try {
    parsed = JSON.parse(inspect.stdout);
  } catch {
    return null;
  }

  const windowKey = parsed.clients?.find((c) => c.kind === "window" && c.window && c.window !== "quick")?.window
    ?? parsed.clients?.find((c) => c.kind === "window" && c.window)?.window;

  const blocks: TernBlockCandidate[] = [];
  for (const sess of parsed.sessions ?? []) {
    for (const tab of sess.tabs ?? []) {
      for (const blk of tab.blocks ?? []) {
        if (blk.live === false || blk.id === undefined || blk.id === null) continue;
        blocks.push({
          id: String(blk.id),
          title: String(blk.title || ""),
          cwd: normalizePath(blk.cwd),
          sessionName: String(sess.name || ""),
          ...(windowKey ? { windowKey } : {}),
          live: true,
        });
      }
    }
  }
  if (blocks.length === 0) return null;

  const targetCwd = normalizePath(target.cwd);
  const targetRuntime = normalizeRuntime(target.runtime);
  const rawId = target.rawSessionId?.trim() || "";

  // Direct title hit on session ID
  if (rawId && rawId.length >= 6) {
    const titleHit = blocks.find((b) => b.title.includes(rawId));
    if (titleHit) {
      return { blockId: titleHit.id, windowKey: titleHit.windowKey, title: titleHit.title, matchedBy: "session_id" };
    }
  }

  // Prioritize blocks matching cwd first to keep subprocess probes minimal and fast.
  const prioritized = [
    ...blocks.filter((b) => targetCwd && b.cwd === targetCwd),
    ...blocks.filter((b) => !targetCwd || b.cwd !== targetCwd),
  ].slice(0, target.pid ? 12 : 6);

  let cwdRuntimeHit: { block: TernBlockCandidate; fgName?: string } | null = null;
  for (const blk of prioritized) {
    const procRes = await exec("tern", ["process", blk.id, "--json"], 2000);
    if (!procRes.ok || !procRes.stdout) continue;
    let info: TernProcessInfo;
    try {
      info = JSON.parse(procRes.stdout) as TernProcessInfo;
    } catch {
      continue;
    }
    const pids = new Set(
      [info.foreground?.pid, info.group, info.child?.pid].filter((v): v is number => typeof v === "number" && v > 1),
    );
    if ((target.pid && pids.has(target.pid)) || (target.pgid && pids.has(target.pgid))) {
      return {
        blockId: blk.id,
        windowKey: blk.windowKey,
        title: blk.title,
        matchedBy: "pid",
        foregroundName: info.foreground?.name,
      };
    }
    if (rawId && rawId.length >= 6 && info.foreground?.argv?.some((a) => a.includes(rawId))) {
      return {
        blockId: blk.id,
        windowKey: blk.windowKey,
        title: blk.title,
        matchedBy: "session_id",
        foregroundName: info.foreground?.name,
      };
    }
    const fgCwd = normalizePath(info.foreground?.cwd || blk.cwd);
    if (
      !cwdRuntimeHit &&
      targetCwd &&
      fgCwd === targetCwd &&
      targetRuntime !== "unknown" &&
      runtimeMatchesProcessName(targetRuntime, info.foreground?.name, info.foreground?.argv)
    ) {
      cwdRuntimeHit = { block: blk, fgName: info.foreground?.name };
    }
  }

  if (cwdRuntimeHit) {
    return {
      blockId: cwdRuntimeHit.block.id,
      windowKey: cwdRuntimeHit.block.windowKey,
      title: cwdRuntimeHit.block.title,
      matchedBy: "cwd_runtime",
      foregroundName: cwdRuntimeHit.fgName,
    };
  }

  if (target.allowCwdFallback && targetCwd) {
    const cwdHit = blocks.find((b) => b.cwd === targetCwd);
    if (cwdHit) {
      return { blockId: cwdHit.id, windowKey: cwdHit.windowKey, title: cwdHit.title, matchedBy: "cwd" };
    }
  }
  return null;
}

async function focusTernBlock(
  match: { readonly blockId: string; readonly windowKey?: string },
  exec: Executor,
): Promise<{ ok: boolean; error?: string }> {
  const args = match.windowKey ? ["focus", "--window", match.windowKey, match.blockId] : ["focus", match.blockId];
  const focused = await exec("tern", args, 4000);
  if (!focused.ok) return focused;
  await exec("open", ["-a", "Tern"], 3000);
  return { ok: true };
}

async function launchResumeInSurface(
  surface: "tern" | "antigravity" | "iterm2",
  cmd: string[],
  cwd: string | undefined,
  exec: Executor,
): Promise<{ opened: boolean; error?: string }> {
  if (surface === "antigravity") {
    const args = cwd ? ["-a", "Antigravity", cwd] : ["-a", "Antigravity"];
    const res = await exec("open", args, 5000);
    return res.ok ? { opened: true } : { opened: false, error: res.error || "failed_to_open_antigravity" };
  }
  if (surface === "tern") {
    const args = ["new", "tab", ...(cwd ? ["--cwd", cwd] : []), "--keep-open", "--", ...cmd];
    const spawned = await exec("tern", args, 5000);
    if (!spawned.ok) return { opened: false, error: spawned.error || "tern_new_tab_failed" };
    await exec("open", ["-a", "Tern"], 3000);
    return { opened: true };
  }
  const line = `${cwd ? `cd ${shellQuote(cwd)} && ` : ""}${cmd.map(shellQuote).join(" ")}`;
  const script = `tell application "iTerm2"
  activate
  if (count of windows) is 0 then
    create window with default profile command "${line.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"
  else
    tell current window to create tab with default profile command "${line.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"
  end if
end tell`;
  const res = await exec("osascript", ["-e", script], 5000);
  return res.ok ? { opened: true } : { opened: false, error: res.error || "iterm2_resume_failed" };
}

export async function resolveAndExecuteSessionJump(
  target: SessionJumpTarget,
  options: SessionJumpRequestOptions = {},
  exec: Executor = defaultExecutor,
  deps: { readonly isTernAvailable?: () => boolean; readonly isPidAlive?: (pid?: number | null) => boolean } = {},
): Promise<SessionJumpOutcome> {
  const mode = options.mode ?? "auto";
  const preferredSurface = options.surface ?? "auto";
  const runtime = normalizeRuntime(options.runtime || target.runtime);
  const cwd = options.cwd?.trim() || target.cwd;
  const rawSessionId = target.rawSessionId || extractRawSessionId(target.stableId);
  const pidAlive = (deps.isPidAlive ?? isProcessAlive)(target.pid);
  const isBlocked = target.state === "blocked";
  const isLive = isBlocked || pidAlive || target.state === "alive";
  const ternAvailable = deps.isTernAvailable ? deps.isTernAvailable() : Boolean(Bun.which("tern"));

  // Explicit "Open project in Antigravity IDE" shortcut
  if (preferredSurface === "antigravity" && mode === "focus") {
    if (runtime === "agy" && ternAvailable) {
      const ternHit = await findLiveTernBlock({ pid: target.pid, pgid: target.pgid, rawSessionId, runtime, cwd }, exec);
      if (ternHit) {
        const res = await focusTernBlock(ternHit, exec);
        if (res.ok) {
          return {
            ok: true,
            opened: true,
            stableId: target.stableId,
            action: "focused",
            platform: "tern",
            runtime,
            binding: ternHit.blockId,
            detail: `已聚焦 Tern 中的 Antigravity 窗格（${ternHit.title || ternHit.blockId}）`,
          };
        }
      }
    }
    const opened = await exec("open", cwd ? ["-a", "Antigravity", cwd] : ["-a", "Antigravity"], 5000);
    return {
      ok: opened.ok,
      opened: opened.ok,
      stableId: target.stableId,
      action: opened.ok ? "opened_workspace" : "focus_failed",
      platform: "antigravity",
      runtime,
      ...(cwd ? { binding: cwd } : {}),
      detail: opened.ok ? `已在 Antigravity 打开目录 ${cwd || ""}`.trim() : undefined,
      ...(opened.ok ? {} : { error: opened.error || "antigravity_open_failed" }),
    };
  }

  // Phase 1: Focus existing live window / pane (strictly preferred for live or blocked sessions — AGENTS.md Principle 6)
  if (mode !== "resume") {
    if (target.hostBinding && (preferredSurface === "auto" || preferredSurface === target.hostBinding.platform)) {
      const res = await performJump(
        {
          source: "host",
          platform: target.hostBinding.platform,
          binding: target.hostBinding.binding,
          tty: target.hostBinding.tty ?? null,
          host: target.host ?? null,
        },
        exec,
      );
      if (res.opened) {
        return {
          ok: true,
          opened: true,
          stableId: target.stableId,
          action: "focused",
          platform: target.hostBinding.platform,
          runtime,
          binding: target.hostBinding.binding,
          ...(target.hostBinding.tty ? { tty: target.hostBinding.tty } : {}),
          detail: `已聚焦 ${target.hostBinding.platform} 原终端现场`,
        };
      }
    }

    if (target.attachBinding && (preferredSurface === "auto" || preferredSurface === target.attachBinding.platform)) {
      const res = await performJump(
        {
          source: "attachment",
          platform: target.attachBinding.platform,
          binding: target.attachBinding.binding,
          tty: null,
          host: target.host ?? null,
        },
        exec,
      );
      if (res.opened) {
        return {
          ok: true,
          opened: true,
          stableId: target.stableId,
          action: "focused",
          platform: target.attachBinding.platform,
          runtime,
          binding: target.attachBinding.binding,
          detail: `已聚焦 ${target.attachBinding.platform} 绑定窗口`,
        };
      }
    }

    if ((preferredSurface === "auto" || preferredSurface === "tern") && ternAvailable) {
      const ternHit = await findLiveTernBlock(
        {
          pid: target.pid,
          pgid: target.pgid,
          rawSessionId,
          runtime,
          cwd,
          allowCwdFallback: preferredSurface === "tern",
        },
        exec,
      );
      if (ternHit) {
        const res = await focusTernBlock(ternHit, exec);
        if (res.ok) {
          return {
            ok: true,
            opened: true,
            stableId: target.stableId,
            action: "focused",
            platform: "tern",
            runtime,
            binding: ternHit.blockId,
            detail: `已聚焦 Tern 窗格 #${ternHit.blockId}（按 ${ternHit.matchedBy} 匹配${ternHit.foregroundName ? ` · ${ternHit.foregroundName}` : ""}）`,
          };
        }
      }
    }

    if (runtime === "agy" && (preferredSurface === "auto" || preferredSurface === "antigravity") && cwd) {
      const opened = await exec("open", ["-a", "Antigravity", cwd], 5000);
      if (opened.ok) {
        return {
          ok: true,
          opened: true,
          stableId: target.stableId,
          action: "focused",
          platform: "antigravity",
          runtime,
          binding: cwd,
          detail: `已唤起 Antigravity 窗口（${cwd}）`,
        };
      }
    }

    // AGENTS.md Principle 6 hard guard: never silently spawn a duplicate resume for a live/blocked session!
    if (isLive || mode === "focus") {
      return {
        ok: false,
        opened: false,
        stableId: target.stableId,
        action: "focus_failed",
        runtime,
        liveness: isBlocked ? "blocked" : isLive ? "alive" : target.state,
        error: isBlocked
          ? "live_blocked_window_not_found"
          : isLive
            ? "live_window_not_found"
            : "no_live_window_found",
        detail: isBlocked
          ? "活会话正处于阻塞等待，未在 Tern/cmux/iTerm2 找到对应窗格；按原则 6 禁止静默重启，请手动切回原窗口。"
          : isLive
            ? "进程仍在运行，未找到可聚焦窗格；为防重复执行未自动新开 Resume。"
            : "未找到活跃窗格，可选择新开终端 Resume 恢复原会话。",
      };
    }
  }

  // Phase 2: Session exited -> spawn clean Resume in local surface (Tern > Antigravity > iTerm2)
  if (isBlocked) {
    return {
      ok: false,
      opened: false,
      stableId: target.stableId,
      action: "focus_failed",
      runtime,
      liveness: "blocked",
      error: "cannot_resume_blocked_session",
      detail: "阻塞态活会话禁止新开 Resume，请聚焦原现场处理。",
    };
  }

  const resumeCmd = buildAgentResumeCommand(runtime, { rawSessionId, sessionFile: target.sessionFile, cwd });
  if (!resumeCmd) {
    if (cwd) {
      const surface = preferredSurface === "antigravity" ? "antigravity" : ternAvailable ? "tern" : "antigravity";
      const opened =
        surface === "tern"
          ? await exec("tern", ["new", "tab", "--cwd", cwd], 5000)
          : await exec("open", ["-a", "Antigravity", cwd], 5000);
      if (opened.ok && surface === "tern") await exec("open", ["-a", "Tern"], 3000);
      return {
        ok: opened.ok,
        opened: opened.ok,
        stableId: target.stableId,
        action: opened.ok ? "opened_workspace" : "resume_failed",
        platform: surface,
        runtime,
        ...(cwd ? { binding: cwd } : {}),
        detail: opened.ok ? `已在 ${surface} 打开工作目录 ${cwd}` : undefined,
        ...(opened.ok ? {} : { error: opened.error || "workspace_open_failed" }),
      };
    }
    return { ok: false, opened: false, stableId: target.stableId, action: "resume_failed", runtime, error: "resume_unsupported_for_runtime" };
  }

  const chosenSurface: "tern" | "antigravity" | "iterm2" =
    preferredSurface === "antigravity"
      ? "antigravity"
      : preferredSurface === "iterm2"
        ? "iterm2"
        : preferredSurface === "tern"
          ? "tern"
          : ternAvailable
            ? "tern"
            : runtime === "agy"
              ? "antigravity"
              : "iterm2";

  const launched = await launchResumeInSurface(chosenSurface, resumeCmd, cwd, exec);
  const cmdText = resumeCmd.join(" ");
  return {
    ok: launched.opened,
    opened: launched.opened,
    stableId: target.stableId,
    action: launched.opened ? "resumed" : "resume_failed",
    platform: chosenSurface,
    runtime,
    ...(cwd ? { binding: cwd } : {}),
    command: cmdText,
    detail: launched.opened
      ? chosenSurface === "antigravity"
        ? `已在 Antigravity 打开项目现场（${cwd || rawSessionId}）`
        : `已在 ${chosenSurface} 新标签页恢复 ${runtime} 会话：${cmdText}`
      : undefined,
    ...(launched.opened ? {} : { error: launched.error || "resume_launch_failed" }),
  };
}

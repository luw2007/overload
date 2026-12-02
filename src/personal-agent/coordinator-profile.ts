/**
 * Coordinator & OutcomeSynthesizer tool-isolation profiles and mechanical controls.
 * - INV-01: Coordinator is strictly shell-free and limited to <= 6 allowlisted orchestration tools.
 * - INV-02: OutcomeSynthesizer has an empty toolset (`[]`) to physically block return->dispatch loops.
 */

export const FORBIDDEN_COORDINATOR_TOOLS = [
  "bash", "shell", "exec", "write", "edit", "write_file", "edit_file",
] as const;
export type ForbiddenCoordinatorTool = (typeof FORBIDDEN_COORDINATOR_TOOLS)[number];

export const COORDINATOR_MAX_TOOLS = 6 as const;
export const COORDINATOR_TOOL_ALLOWLIST = [
  "dispatch_topic", "query_topic_status", "propose_memory_patch",
  "ask_owner_choice", "request_security_gate", "query_schedule_claims",
] as const;
export type CoordinatorAllowedTool = (typeof COORDINATOR_TOOL_ALLOWLIST)[number];

export const OUTCOME_SYNTHESIZER_TOOLS = Object.freeze([] as const);
export type CoordinatorRole = "coordinator" | "outcome_synthesizer";
export type ToolPolicyViolationCode =
  | "FORBIDDEN_TOOL"
  | "TOOL_NOT_ALLOWLISTED"
  | "ALLOWLIST_LIMIT_EXCEEDED"
  | "SYNTHESIZER_DISPATCH_BLOCKED"
  | "SYNTHESIZER_TOOLS_FORBIDDEN";

export class ToolPolicyViolationError extends Error {
  readonly code: ToolPolicyViolationCode;
  readonly role: CoordinatorRole;
  readonly toolName: string;
  readonly invariant: "INV-01" | "INV-02";

  constructor(params: {
    code: ToolPolicyViolationCode;
    role: CoordinatorRole;
    toolName: string;
    invariant: "INV-01" | "INV-02";
    message: string;
  }) {
    super(params.message);
    this.name = "ToolPolicyViolationError";
    this.code = params.code;
    this.role = params.role;
    this.toolName = params.toolName;
    this.invariant = params.invariant;
  }
}

export interface RejectedToolEntry {
  readonly tool: string;
  readonly reason: "forbidden_tool" | "not_in_allowlist" | "exceeds_max_tools";
}

export interface CoordinatorToolProfile {
  readonly role: "coordinator";
  readonly invariant: "INV-01";
  readonly tools: readonly CoordinatorAllowedTool[];
  readonly rejectedTools: readonly RejectedToolEntry[];
  readonly shellAccess: false;
  readonly maxTools: typeof COORDINATOR_MAX_TOOLS;
}

export interface OutcomeSynthesizerProfile {
  readonly role: "outcome_synthesizer";
  readonly invariant: "INV-02";
  readonly tools: readonly never[];
  readonly canDispatch: false;
  readonly shellAccess: false;
}

export interface GuardedToolCallPass {
  readonly allowed: true;
  readonly role: "coordinator";
  readonly toolName: CoordinatorAllowedTool;
}

const FORBIDDEN_SET = new Set<string>(FORBIDDEN_COORDINATOR_TOOLS);
const ALLOWLIST_SET = new Set<string>(COORDINATOR_TOOL_ALLOWLIST);
const normalizeToolName = (raw: string): string => raw.trim().toLowerCase();

/** Validates that a Coordinator tool list obeys INV-01 (no shell/write, allowlisted, <= 6). */
export function assertCoordinatorToolPolicy(
  tools: readonly string[],
): readonly CoordinatorAllowedTool[] {
  const seen = new Set<CoordinatorAllowedTool>();
  const validated: CoordinatorAllowedTool[] = [];

  for (const rawTool of tools) {
    const tool = normalizeToolName(rawTool);
    if (FORBIDDEN_SET.has(tool)) {
      throw new ToolPolicyViolationError({
        code: "FORBIDDEN_TOOL", role: "coordinator", toolName: tool, invariant: "INV-01",
        message: `[INV-01] Coordinator is forbidden from using shell/write tool "${tool}".`,
      });
    }
    if (!ALLOWLIST_SET.has(tool)) {
      throw new ToolPolicyViolationError({
        code: "TOOL_NOT_ALLOWLISTED", role: "coordinator", toolName: tool, invariant: "INV-01",
        message: `[INV-01] Tool "${tool}" is not in the Coordinator allowlist.`,
      });
    }
    const allowedTool = tool as CoordinatorAllowedTool;
    if (!seen.has(allowedTool)) {
      seen.add(allowedTool);
      validated.push(allowedTool);
    }
  }

  if (validated.length > COORDINATOR_MAX_TOOLS) {
    throw new ToolPolicyViolationError({
      code: "ALLOWLIST_LIMIT_EXCEEDED", role: "coordinator",
      toolName: validated[COORDINATOR_MAX_TOOLS] ?? "", invariant: "INV-01",
      message: `[INV-01] Coordinator tool count (${validated.length}) exceeds hard limit of ${COORDINATOR_MAX_TOOLS}.`,
    });
  }
  return Object.freeze(validated);
}

/** Builds a hard-isolated Coordinator tool profile (INV-01). Strips disallowed tools unless `strict: true`. */
export function buildCoordinatorToolProfile(
  requestedTools?: readonly string[],
  options?: { strict?: boolean },
): CoordinatorToolProfile {
  if (requestedTools === undefined || options?.strict) {
    return Object.freeze({
      role: "coordinator" as const, invariant: "INV-01" as const,
      tools: assertCoordinatorToolPolicy(requestedTools ?? COORDINATOR_TOOL_ALLOWLIST),
      rejectedTools: Object.freeze([]), shellAccess: false as const, maxTools: COORDINATOR_MAX_TOOLS,
    });
  }

  const kept: string[] = [];
  const seen = new Set<string>();
  const rejected: RejectedToolEntry[] = [];

  for (const rawTool of requestedTools) {
    const tool = normalizeToolName(rawTool);
    if (!tool) continue;
    if (FORBIDDEN_SET.has(tool)) rejected.push({ tool, reason: "forbidden_tool" });
    else if (!ALLOWLIST_SET.has(tool)) rejected.push({ tool, reason: "not_in_allowlist" });
    else if (!seen.has(tool)) {
      if (kept.length >= COORDINATOR_MAX_TOOLS) rejected.push({ tool, reason: "exceeds_max_tools" });
      else { seen.add(tool); kept.push(tool); }
    }
  }

  return Object.freeze({
    role: "coordinator" as const, invariant: "INV-01" as const,
    tools: assertCoordinatorToolPolicy(kept), rejectedTools: Object.freeze(rejected),
    shellAccess: false as const, maxTools: COORDINATOR_MAX_TOOLS,
  });
}

/** Builds the OutcomeSynthesizer profile (INV-02): tools permanently `[]`, dispatch disabled. */
export function buildOutcomeSynthesizerProfile(): OutcomeSynthesizerProfile {
  return Object.freeze({
    role: "outcome_synthesizer" as const, invariant: "INV-02" as const,
    tools: OUTCOME_SYNTHESIZER_TOOLS, canDispatch: false as const, shellAccess: false as const,
  });
}

/** Runtime tool-call guard enforcing INV-01 (Coordinator) and INV-02 (OutcomeSynthesizer). */
export function guardToolCall(role: CoordinatorRole, toolName: string): GuardedToolCallPass {
  const normalized = normalizeToolName(toolName);
  if (role === "outcome_synthesizer") {
    const isDispatch = normalized === "dispatch_topic" || normalized.startsWith("dispatch");
    throw new ToolPolicyViolationError({
      code: isDispatch ? "SYNTHESIZER_DISPATCH_BLOCKED" : "SYNTHESIZER_TOOLS_FORBIDDEN",
      role, toolName: normalized, invariant: "INV-02",
      message: isDispatch
        ? `[INV-02] OutcomeSynthesizer cannot call "${normalized}": return-path re-dispatch is physically blocked.`
        : `[INV-02] OutcomeSynthesizer has an empty toolset and cannot invoke "${normalized}".`,
    });
  }
  const [validated] = assertCoordinatorToolPolicy([normalized]);
  return { allowed: true, role: "coordinator", toolName: validated! };
}

// --- Mechanical Slash Commands (Zero LLM Tokens) & Structured Choice (muse-choice) ---

export const COORDINATOR_SLASH_COMMANDS = ["/status", "/cancel", "/new", "/next", "/revoke"] as const;
export type CoordinatorSlashCommand = (typeof COORDINATOR_SLASH_COMMANDS)[number];
export type CoordinatorSlashAction =
  | "inspect_status" | "cancel_active_run" | "start_fresh_session"
  | "advance_next_item" | "revoke_authorization";

export interface CoordinatorSlashCommandMatch {
  readonly matched: true;
  readonly command: CoordinatorSlashCommand;
  readonly action: CoordinatorSlashAction;
  readonly args: string;
  readonly targetId: string | null;
  readonly bypassesLlm: true;
}

const SLASH_ACTION_MAP: Record<CoordinatorSlashCommand, CoordinatorSlashAction> = {
  "/status": "inspect_status",
  "/cancel": "cancel_active_run",
  "/new": "start_fresh_session",
  "/next": "advance_next_item",
  "/revoke": "revoke_authorization",
};

/** Pure zero-token interceptor for `/status`, `/cancel`, `/new`, `/next`, `/revoke`. */
export function tryHandleCoordinatorSlashCommand(text: string): CoordinatorSlashCommandMatch | null {
  const match = text.trim().match(/^(\/[a-z]+)(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  const head = match[1]!.toLowerCase() as CoordinatorSlashCommand;
  if (!(head in SLASH_ACTION_MAP)) return null;
  const args = (match[2] ?? "").trim();
  return {
    matched: true, command: head, action: SLASH_ACTION_MAP[head],
    args, targetId: args ? (args.split(/\s+/)[0] ?? null) : null, bypassesLlm: true,
  };
}

export interface StructuredChoiceOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly recommended?: boolean;
}

export interface StructuredChoiceInput {
  readonly choiceId: string;
  readonly question: string;
  readonly mode?: "single" | "multi";
  readonly options: readonly StructuredChoiceOption[];
  readonly minSelect?: number;
  readonly maxSelect?: number;
  readonly allowCustomText?: boolean;
}

export interface MuseChoicePayload {
  readonly schema: "muse-choice/v1";
  readonly choiceId: string;
  readonly question: string;
  readonly mode: "single" | "multi";
  readonly minSelect: number;
  readonly maxSelect: number;
  readonly allowCustomText: boolean;
  readonly options: readonly StructuredChoiceOption[];
  readonly promptText: string;
}

/** Builds a validated `muse-choice/v1` structured single/multi-select prompt contract. */
export function buildStructuredChoicePrompt(input: StructuredChoiceInput): MuseChoicePayload {
  const choiceId = input.choiceId.trim();
  const question = input.question.trim();
  if (!choiceId || !question) throw new Error("Structured choice requires non-empty choiceId and question.");
  if (input.options.length < 2) throw new Error("Structured choice requires at least 2 options.");

  const seenIds = new Set<string>();
  const options: StructuredChoiceOption[] = input.options.map(opt => {
    const id = opt.id.trim();
    const label = opt.label.trim();
    if (!id || !label) throw new Error("Every choice option requires non-empty id and label.");
    if (seenIds.has(id)) throw new Error(`Duplicate choice option id "${id}".`);
    seenIds.add(id);
    return {
      id, label,
      ...(opt.description?.trim() ? { description: opt.description.trim() } : {}),
      ...(opt.recommended ? { recommended: true } : {}),
    };
  });

  const mode = input.mode ?? "single";
  const minSelect = mode === "single" ? 1 : Math.max(0, input.minSelect ?? 1);
  const maxSelect =
    mode === "single" ? 1 : Math.min(options.length, Math.max(minSelect, input.maxSelect ?? options.length));

  const lines = [
    `[muse-choice:${choiceId}] ${question}`,
    ...options.map((opt, idx) =>
      `${idx + 1}. [${opt.id}] ${opt.label}${opt.recommended ? " (推荐)" : ""}${opt.description ? ` — ${opt.description}` : ""}`,
    ),
    mode === "single" ? "请选择 1 项回复编号或选项 ID。" : `请选择 ${minSelect}-${maxSelect} 项回复编号或选项 ID。`,
  ];

  return Object.freeze({
    schema: "muse-choice/v1" as const, choiceId, question, mode, minSelect, maxSelect,
    allowCustomText: input.allowCustomText ?? false, options: Object.freeze(options),
    promptText: lines.join("\n"),
  });
}

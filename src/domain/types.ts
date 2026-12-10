import type { Contract, WorkState } from "../control/types";
import type { Difficulty } from "../proactive/types";

/**
 * First-principles DDD Domain Model for Overload.
 *
 * Unifies:
 *   1. Work Context (fusing personal_topics + control_works + proactive_tasks + orchestrator.tasks)
 *   2. Interaction Context (conversations + conversation_turns + Feishu anchors)
 *   3. Runtime Session Context (ingest.sessions + session_incarnations + session_reference)
 *   4. Execution Fabric (Code Agent / Harness + Model Routing / Quota + Local Host / Workspace)
 *   5. Attention Context (control_attention projection counts & links)
 */

export type UnifiedWorkKind = "topic" | "work" | "conversation";
export type TaskExecutionMode = "proactive_step" | "managed_worktree";
export type SessionLivenessState = "alive" | "blocked" | "exited" | "unknown";

export interface FeishuChannelAnchor {
  readonly chatId?: string;
  readonly rootMessageId?: string;
  readonly threadId?: string;
  readonly appLink?: string;
  readonly linkKind?: "message" | "chat";
}

export interface WorkNoteSnapshot {
  readonly docKey: string;
  readonly revision: string;
  readonly summary: string;
  readonly text: string;
  readonly updatedAt: string;
  readonly verifiedAt?: string;
  readonly verifiedBy?: string;
}

export interface WorkTaskRunSnapshot {
  readonly runId: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly runtime: string;
  readonly harnessId?: string;
  readonly modelId?: string;
  readonly status: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly error?: string;
  readonly workspace?: string;
  readonly artifact?: string;
  readonly usage?: Record<string, unknown> | null;
}

export interface WorkTaskSnapshot {
  readonly taskId: string;
  readonly workId: string;
  readonly parentTaskId?: string;
  readonly title: string;
  readonly description?: string;
  readonly mode: TaskExecutionMode;
  readonly status: string;
  readonly difficulty?: Difficulty;
  readonly attempts: number;
  readonly repo?: string;
  readonly branch?: string;
  readonly worktree?: string;
  readonly cwd?: string;
  readonly stableId?: string;
  readonly prUrl?: string;
  readonly error?: string;
  readonly artifact?: string;
  readonly updatedAt: string;
  readonly runs: readonly WorkTaskRunSnapshot[];
}

export interface ConversationTurnSnapshot {
  readonly turnId: string;
  readonly conversationId: string;
  readonly sequence: number;
  readonly text: string;
  readonly output?: string;
  readonly state: string;
  readonly reason?: string;
  readonly recoveryAttempts: number;
  readonly sourceMessageId?: string;
  readonly createdAt: string;
}

export interface WorkConversationSnapshot {
  readonly conversationId: string;
  readonly workId?: string;
  readonly bindingKey: string;
  readonly channel: "feishu" | "web" | "unknown";
  readonly anchor: FeishuChannelAnchor;
  readonly ownerId?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly createdAt: string;
  readonly turns: readonly ConversationTurnSnapshot[];
}

export interface SessionIncarnationSnapshot {
  readonly writerId: string;
  readonly livenessDomain?: "process" | "lifecycle";
  readonly pid?: number;
  readonly startedAt?: string;
  readonly lastSeenAt?: string;
}

export interface RuntimeSessionSnapshot {
  readonly stableId: string;
  readonly rawSessionId?: string;
  readonly harnessId: string;
  readonly modelId?: string;
  readonly host: string;
  readonly cwd?: string;
  readonly branch?: string;
  readonly terminalApp?: string;
  readonly terminalTty?: string;
  readonly pid?: number;
  readonly pgid?: number;
  readonly sessionFile?: string;
  readonly state: SessionLivenessState;
  readonly processAlive?: boolean;
  readonly jumpStrategy?: "focus" | "resume" | "open_workspace";
  readonly resumeCommand?: string;
  readonly queue?: string;
  readonly lastHeartbeatAt?: string;
  readonly incarnations: readonly SessionIncarnationSnapshot[];
}

export interface WorkTimelineEntry {
  readonly kind: string;
  readonly body: string;
  readonly at?: string;
  readonly actor?: string;
  readonly entityId?: string;
}

export interface WorkAttentionSummary {
  readonly itemId: string;
  readonly urgency: "now" | "inbox";
  readonly state: string;
  readonly conclusion: string;
  readonly trigger: string;
  readonly impact?: string;
  readonly recommendation?: string | null;
  readonly updatedAt?: string;
  readonly revision: number;
}

export interface UnifiedWorkSummary {
  readonly id: string;
  readonly workId: string;
  readonly topicId?: string;
  readonly kind: UnifiedWorkKind;
  readonly title: string;
  readonly summary: string;
  readonly state: WorkState | "archived";
  readonly archived: boolean;
  readonly allowAgentWrites: boolean;
  readonly feishuChatId?: string;
  readonly feishuRootOmId?: string;
  readonly feishuOmtId?: string;
  readonly feishuAppLink?: string;
  readonly feishuLinkKind?: "message" | "chat";
  readonly contractRevision?: number;
  readonly hasContract: boolean;
  readonly taskCount: number;
  readonly runningTaskCount: number;
  readonly conversationCount: number;
  readonly turnCount: number;
  readonly openAttentionCount: number;
  readonly activeSession?: {
    readonly stableId: string;
    readonly harnessId: string;
    readonly modelId?: string;
    readonly cwd?: string;
    readonly state: SessionLivenessState;
    readonly terminalApp?: string;
  };
  readonly updatedAt: string;
}

export interface WorkHandoffSnapshot {
  readonly handoffId: string;
  readonly workId: string;
  readonly targetAgent: string;
  readonly targetHost: string;
  readonly state: string;
  readonly isolate: boolean;
  readonly cwd?: string;
  readonly goal?: string;
  readonly risk?: string | null;
  readonly gaps: readonly Record<string, unknown>[];
  readonly overrideReason?: string;
  readonly overrideActor?: string;
  readonly newStableId?: string;
  readonly attemptCount: number;
  readonly latestAttempt?: {
    readonly attemptNo: number;
    readonly state: string;
    readonly targetCwd: string;
    readonly receipt?: string;
    readonly observedPid?: number;
    readonly reconcileResult?: string;
    readonly requestedAt: string;
    readonly resolvedAt?: string;
  };
}

export interface UnifiedWorkDetail {
  readonly work: UnifiedWorkSummary;
  readonly contract: Contract | null;
  readonly note: WorkNoteSnapshot | null;
  readonly timeline: readonly WorkTimelineEntry[];
  readonly tasks: readonly WorkTaskSnapshot[];
  readonly conversations: readonly WorkConversationSnapshot[];
  readonly sessions: readonly RuntimeSessionSnapshot[];
  readonly attentionItems: readonly WorkAttentionSummary[];
  readonly handoffs?: readonly WorkHandoffSnapshot[];
}

// ── Execution Fabric (3 Orthogonal Pillars: Harness / Model / Local Workspace) ──

export interface AgentHarnessCapabilities {
  readonly restore: boolean;
  readonly steer: boolean;
  readonly answer: boolean;
  readonly broker: boolean;
  readonly readOnlyToolsFlag: boolean;
}

export interface AgentHarnessDescriptor {
  readonly harnessId: string;
  readonly displayName: string;
  readonly adapterKind: "broker" | "cli_handoff" | "cmux";
  readonly installed: boolean;
  readonly activeBrokers: number;
  readonly capabilities: AgentHarnessCapabilities;
  readonly approvalGateConfigured: boolean;
  readonly defaultToolsPolicy: string;
}

export interface ModelTierProfile {
  readonly tier: Difficulty;
  readonly modelId: string;
  readonly provider: string;
  readonly requiresHighLock: boolean;
}

export interface ModelRoutingSnapshot {
  readonly day: string;
  readonly profiles: readonly ModelTierProfile[];
  readonly dailyReservations: number;
  readonly dailyHighReservations: number;
  readonly highLock: {
    readonly active: boolean;
    readonly runId?: string;
    readonly acquiredAt?: string;
  };
  readonly recentUsageRuns: number;
}

export interface LocalWorkspaceDescriptor {
  readonly workspaceId: string;
  readonly hostId: string;
  readonly repoRoot?: string;
  readonly worktreePath: string;
  readonly branch?: string;
  readonly activeTaskId?: string;
  readonly workId?: string;
  readonly harnessId?: string;
  readonly liveness: SessionLivenessState;
  readonly terminalApp?: string;
  readonly terminalTty?: string;
  readonly pid?: number;
}

export interface ExecutionFabricSnapshot {
  readonly harnesses: readonly AgentHarnessDescriptor[];
  readonly modelRouting: ModelRoutingSnapshot;
  readonly workspaces: readonly LocalWorkspaceDescriptor[];
  readonly liveSessions: readonly RuntimeSessionSnapshot[];
  readonly collectedAt: string;
}

// ── Outbound Execution Ports (Hexagonal Boundaries) ──

export interface AgentHarnessPort {
  listHarnesses(): readonly AgentHarnessDescriptor[];
}

export interface ModelRoutingPort {
  getRoutingSnapshot(): ModelRoutingSnapshot;
}

export interface SessionJumpOutcome {
  readonly ok: boolean;
  readonly opened: boolean;
  readonly stableId: string;
  readonly action?: "focused" | "resumed" | "opened_workspace" | "focus_failed" | "resume_failed";
  readonly platform?: string;
  readonly runtime?: string;
  readonly binding?: string;
  readonly tty?: string;
  readonly liveness?: SessionLivenessState;
  readonly command?: string;
  readonly detail?: string;
  readonly error?: string;
}

export interface SessionJumpOptions {
  readonly mode?: "auto" | "focus" | "resume";
  readonly surface?: "auto" | "tern" | "antigravity" | "cmux" | "iterm2";
  readonly cwd?: string;
  readonly runtime?: string;
}

export interface LocalWorkspacePort {
  listWorkspaces(): readonly LocalWorkspaceDescriptor[];
  listSessions(filter?: { stableIds?: readonly string[]; cwds?: readonly string[]; limit?: number }): readonly RuntimeSessionSnapshot[];
  jumpToSession?(stableId: string, options?: SessionJumpOptions): Promise<SessionJumpOutcome>;
}

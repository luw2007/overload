export const RESERVED_PLUGIN_IDS = new Set([
  "overload",
  "calendar",
  "messages",
  "mail",
  "tasks",
  "documents",
  "github",
  "git",
  "local-inbox",
  "proactive",
  "plugins",
  "api",
  "static",
]);

export const RESERVED_SLASH_PREFIXES = new Set([
  "help",
  "new",
  "model",
  "cancel",
  "revoke",
  "fullaccess",
  "pa",
  "memory",
  "topic",
  "topics",
  "goal",
  "goals",
  "upcoming",
  "outcome",
  "outcomes",
  "pulse",
]);

export interface PluginCommandSpec {
  command: string[];
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface PluginCollectorSlot extends PluginCommandSpec {
  preCollect?: PluginCommandSpec;
  source?: string;
}

export interface PluginMcpSlot {
  readonlyCommand: string[];
  writeCommand?: string[];
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface PluginActionSlot {
  allow: string[];
  descriptions?: Record<string, string>;
  executor: "mcp_write" | "command";
  command?: string[];
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface PluginSlashCommandSlot {
  prefix: string;
  command: string[];
  help?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface PluginSidecarSlot {
  command: string[];
  port?: number;
  healthPath?: string;
  startupTimeoutMs?: number;
  idleSleepMinutes?: number;
  env?: Record<string, string>;
}

export interface PluginConfigFileSlot {
  path: string;
  editableKeys?: string[];
}

export interface PluginPageSpec {
  id: string;
  title: string;
  kind: "native" | "embed";
  command?: string[];
  path?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  description?: string;
}

export interface PluginProcessSpec {
  id: string;
  name: string;
  command: string[];
  port?: number;
  healthPath?: string;
  startupTimeoutMs?: number;
  idleSleepMinutes?: number;
  env?: Record<string, string>;
  description?: string;
}

export interface PluginTaskSpec {
  id: string;
  name: string;
  schedule: string;
  command: string[];
  enabled?: boolean;
  timeoutMs?: number;
  env?: Record<string, string>;
  description?: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  cwd: string;
  enabled: boolean;
  tasksEnabled?: boolean;
  category?: string;
  keywords?: string[];
  readOnlyByDefault?: boolean;
  collector?: PluginCollectorSlot;
  mcp?: PluginMcpSlot;
  actions?: PluginActionSlot;
  slashCommand?: PluginSlashCommandSlot;
  sidecar?: PluginSidecarSlot;
  configFile?: PluginConfigFileSlot;
  pages?: PluginPageSpec[];
  processes?: PluginProcessSpec[];
  tasks?: PluginTaskSpec[];
}

export interface LoadedPlugin {
  manifest: PluginManifest;
  manifestPath: string;
}

export interface PluginLoadError {
  file: string;
  error: string;
}

export interface PluginHealth {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  ok: boolean;
  cwdExists: boolean;
  slots: string[];
  issues: string[];
}

export interface PluginActionReceipt {
  approvalId: string;
  approvalDigest: string;
  taskId: string;
  actor: string;
  pluginId: string;
  actionName: string;
  expectedSourceId?: string;
  expectedContentHash?: string;
  args: Record<string, unknown>;
}

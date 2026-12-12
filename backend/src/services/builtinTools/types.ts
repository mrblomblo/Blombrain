import type { SubagentFileChange, SubagentRunStats, SubagentStatus } from "../../types.js";

export interface SpawnSubagentArgs {
  title: string;
  instructions: string;
  allowWrites: boolean;
  model?: string;
  parentCallId?: string;
}

export interface SpawnSubagentResult {
  runId: string;
  title: string;
  allowWrites: boolean;
  model: string;
  status: SubagentStatus;
  report: string;
  filesChanged: SubagentFileChange[];
  stats: SubagentRunStats;
  error?: string | null;
}

export interface ToolVisibilityOptions {
  allowNetwork?: boolean;
  allowMemory?: boolean;
  allowCrossChatRecall?: boolean;
  disabledTools?: string[];
}

export interface ToolModelCapabilities {
  image: boolean;
  audio: boolean;
  video: boolean;
}

export interface ToolMediaAttachment {
  kind: "image" | "audio" | "video";
  mimeType: string;
  relPath: string;
  diskPath: string;
  sizeBytes: number;
  audioFormat?: string;
}

export interface BuiltInToolContext {
  conversationId?: string;
  folderId?: string | null;
  folderName?: string | null;
  callId?: string;
  activeSkillIds?: string[];
  activeSkills?: any[];
  abortSignal?: AbortSignal;
  uploadsDir?: string;
  memoryEnabled?: boolean;
  crossChatRecallEnabled?: boolean;
  crossChatIncludeArchived?: boolean;
  workspacePath?: string | null;
  workspaceWriteEnabled?: boolean;
  workspaceApprovalMode?: "auto" | "ask" | "never";
  networkToolsEnabled?: boolean;
  autoApproveCommands?: boolean;
  modelCapabilities?: ToolModelCapabilities;
  isSubagent?: boolean;
  subagentId?: string;
  subagentTitle?: string;
  subagentsEnabled?: boolean;
  subagentAllowedModels?: string[];
  spawnSubagent?: (args: SpawnSubagentArgs) => Promise<SpawnSubagentResult>;
  isTurnWriteApproved?: () => boolean;
  markTurnWriteApproved?: () => void;
  emitEvent?: (type: string, payload: Record<string, any>) => void;
}

export interface BuiltInToolResult {
  content: string;
  isError?: boolean;
  checkpointId?: string;
  diffPreview?: string;
  diffStats?: { added: number; removed: number };
  mediaAttachments?: ToolMediaAttachment[];
  commandPreview?: string;
  originalCommand?: string;
  commandEdited?: boolean;
  sandboxKind?: string;
  sandboxReadOnly?: boolean;
  allowNetwork?: boolean;
  cwd?: string;
  subagentId?: string;
  durationMs?: number;
}

export interface BuiltInToolDefinition {
  name: string;
  description: string;
  getDescription?: (ctx?: BuiltInToolContext) => string;
  category?: string;
  parameters: Record<string, any> | ((ctx?: BuiltInToolContext) => Record<string, any>);
  /** Optional predicate: whether this tool is available for the given turn context (defaults to true) */
  isAvailable?: (ctx?: BuiltInToolContext) => boolean;
  requiresNetwork?: boolean;
  cacheable?: boolean;
  execute: (
    args: Record<string, any>,
    ctx: BuiltInToolContext
  ) => Promise<BuiltInToolResult>;
}

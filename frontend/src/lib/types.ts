export type BackendProcessState = "stopped" | "running" | "stopping" | "exited" | "failed";

export interface BackendProcessInfo {
  state: BackendProcessState;
  pid: number | null;
  startedAt: number | null;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
}

export interface BackendInfo {
  id: string;
  name: string;
  prefix: string;
  baseUrl: string;
  hasApiKey: boolean;
  status: "online" | "offline" | "unknown" | "disabled";
  apiType?: string;
  isEnabled: boolean;
  launchCommand: string | null;
  stopCommand: string | null;
  launchCwd: string | null;
  process: BackendProcessInfo | null;
}

export interface BackendProtocolInfo {
  id: string;
  name: string;
  badgeLabel: string;
}

/** Body for POST /api/backends */
export interface BackendCreateBody {
  id: string;
  name: string;
  baseUrl: string;
  prefix: string;
  apiKey?: string;
  apiType?: string;
  launchCommand?: string | null;
  stopCommand?: string | null;
  launchCwd?: string | null;
  isEnabled?: boolean;
}

/** Body for PUT /api/backends/:id */
export interface BackendUpdateBody {
  name: string;
  baseUrl: string;
  prefix: string;
  apiKey?: string;
  apiType?: string;
  launchCommand?: string | null;
  stopCommand?: string | null;
  launchCwd?: string | null;
  isEnabled?: boolean;
}

export interface ModelInfo {
  /** Prefixed id, e.g. "local:llama-3.1-8b-instruct" or "preset_123" */
  id: string;
  rawId: string;
  backendId: string;
  backendName: string;
  backendApiType?: string;
  isPreset?: boolean;
  baseModelId?: string;
  name?: string;
  systemPrompt?: string;
  canImage?: boolean;
  canAudio?: boolean;
  canVideo?: boolean;
  temperature?: number;
  icon?: string;
  seed?: number;
  reasoningEffort?: string;
  maxTokens?: number;
  topK?: number;
  topP?: number;
  minP?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  repeatPenalty?: number;
  ctxLength?: number;
  ctxOverflowBehavior?: CtxOverflowBehavior | null;
  effectiveCtxOverflowBehavior?: CtxOverflowBehavior;
  reasoningInjectionMode?: ReasoningInjectionMode | null;
  effectiveReasoningInjectionMode?: ReasoningInjectionMode;
  isHidden?: boolean;
  isOffline?: boolean;
  sortOrder?: number;
  isDefault?: boolean;
  isOrphaned?: boolean;
}

export interface ModelSettingWriteBody {
  id?: string;
  isPreset?: boolean;
  name?: string;
  baseModelId?: string;
  systemPrompt?: string | null;
  canImage?: boolean;
  canAudio?: boolean;
  canVideo?: boolean;
  temperature?: number | null;
  icon?: string | null;
  seed?: number | null;
  reasoningEffort?: string | null;
  maxTokens?: number | null;
  topK?: number | null;
  topP?: number | null;
  minP?: number | null;
  presencePenalty?: number | null;
  frequencyPenalty?: number | null;
  repeatPenalty?: number | null;
  ctxLength?: number | null;
  ctxOverflowBehavior?: CtxOverflowBehavior | null;
  reasoningInjectionMode?: ReasoningInjectionMode | null;
  isHidden?: boolean;
  sortOrder?: number;
  isDefault?: boolean;
}

export type CtxOverflowBehavior = "truncate_middle" | "rolling" | "stop";
export type ReasoningInjectionMode = "all" | "latest" | "none";
export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ResponseStats {
  promptTokens?: number;
  contextTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  passes?: number;
  durationMs?: number;
  thinkingTimeMs?: number;
  tokensPerSecond?: number;
  generationMs?: number;
  subagentCount?: number;
  subagentTokens?: number;
  subagentPasses?: number;
}

export interface AttachmentOut {
  id: string;
  conversationId: string;
  messageId: string | null;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: number;
}

export interface ToolCallItem {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolExecutionEvent {
  callId: string;
  toolName: string;
  args: Record<string, any>;
  result?: string;
  error?: string;
  status: "executing" | "completed" | "error" | "polling" | "cancelled" | "awaiting_approval";
  progress?: number;
  total?: number;
  message?: string;
  jobId?: string;
  elapsedMs?: number;
  attempts?: number;
  cacheable?: boolean;
  checkpointId?: string;
  reverted?: boolean;
  diffPreview?: string;
  diffStats?: { added: number; removed: number };
  commandPreview?: string;
  originalCommand?: string;
  commandEdited?: boolean;
  sandboxKind?: string;
  sandboxReadOnly?: boolean;
  allowNetwork?: boolean;
  allowNetworkDefault?: boolean;
  networkHint?: boolean;
  editableCommand?: boolean;
  liveOutput?: string;
  cwd?: string;
  durationMs?: number;
  suggestedPattern?: string;
  suggestedMatchMode?: CommandMatchMode;
  folderId?: string | null;
  folderName?: string | null;
  subagentId?: string;
  subagentTitle?: string;
}

export type CommandApprovalScope = "global" | "folder" | "conversation";
export type CommandMatchMode = "prefix" | "exact";

export interface CommandApprovalRule {
  id: string;
  scope: CommandApprovalScope;
  scopeId: string | null;
  pattern: string;
  matchMode: CommandMatchMode;
  allowNetwork: boolean;
  isEnabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ChatMessage {
  id: string;
  parentId?: string | null;
  role: ChatRole;
  content: string;
  /** Set while a streaming assistant response is still arriving. */
  streaming?: boolean;
  error?: string | null;
  attachments?: AttachmentOut[];
  createdAt?: number;
  thinkingContent?: string;
  thinkingDone?: boolean;
  thinkingTimeMs?: number;
  toolCalls?: ToolCallItem[];
  toolCallId?: string | null;
  toolExecutions?: ToolExecutionEvent[];
  status?: string | null;
  routerOutput?: string;
  stats?: ResponseStats;
  model?: string;
}

export interface ConversationSamplingOverrides {
  temperature?: number | null;
  maxTokens?: number | null;
  reasoningEffort?: string | null;
}

export interface ScratchpadEntryInfo {
  conversationId: string;
  key: string;
  content: string;
  updatedAt: number;
}

export type ChecklistItemStatus = "pending" | "in_progress" | "completed" | "skipped";

export interface ChecklistItemInfo {
  id: string;
  text: string;
  status: ChecklistItemStatus;
  note?: string;
}

export interface ConversationChecklistInfo {
  conversationId: string;
  title: string;
  items: ChecklistItemInfo[];
  updatedAt: number;
}

export type SubagentStatus =
  | "queued"
  | "running"
  | "completed"
  | "stopped_by_user"
  | "timeout"
  | "round_limit"
  | "error"
  | "cancelled";

export interface SubagentFileChange {
  path: string;
  action: "write" | "edit" | "delete" | "rename" | "artifact";
  diffStats?: { added: number; removed: number };
  checkpointId?: string;
}

export interface SubagentRunStats {
  contextTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  toolCallCount: number;
  passes: number;
  durationMs: number;
  generationMs?: number;
  tokensPerSecond?: number;
}

export interface SubagentRunSummary {
  id: string;
  conversationId: string;
  parentMessageId: string | null;
  parentCallId: string | null;
  title: string;
  instructions: string;
  allowWrites: boolean;
  model: string;
  modelDisplayName?: string;
  status: SubagentStatus;
  report: string | null;
  filesChanged: SubagentFileChange[];
  stats: SubagentRunStats | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface SubagentRunDetail extends SubagentRunSummary {
  transcript: string;
}

export interface MemoryInfo {
  id: string;
  content: string;
  category: string;
  tags: string[];
  sourceConversationId: string | null;
  hasEmbedding: boolean;
  isEnabled: boolean;
  createdAt: number;
  updatedAt: number;
  score?: number;
}

export interface MemoryWriteBody {
  content: string;
  category?: string;
  tags?: string[];
  sourceConversationId?: string | null;
  isEnabled?: boolean;
}

export interface ChatHistorySearchHit {
  conversationId: string;
  conversationTitle: string;
  isArchived: boolean;
  isPinned: boolean;
  messageId: string;
  role: string;
  snippet: string;
  createdAt: number;
  score: number;
}

export type ArtifactMediaKind = "image" | "video" | "audio" | "pdf";

export interface ArtifactInfo {
  id: string;
  conversationId: string;
  filename: string;
  language: string;
  title: string;
  sizeBytes: number;
  createdAt: number;
  updatedAt: number;
  mediaKind?: ArtifactMediaKind | null;
  mimeType?: string | null;
}

export type SpeechProviderType = "browser" | "openai_compatible" | "local_cli";
export type SpeechDeviceType = "cpu" | "gpu";

export type WorkspaceSource = "conversation" | "folder" | null;
export type WorkspaceApprovalMode = "auto" | "ask" | "never";

export interface FolderInfo {
  id: string;
  name: string;
  description: string;
  isExpanded: boolean;
  workspacePath?: string | null;
  workspaceWriteEnabled?: boolean;
  workspaceApprovalMode?: WorkspaceApprovalMode;
  createdAt: number;
  updatedAt: number;
}

/** A conversation list item (no messages). */
export interface ConversationSummary {
  id: string;
  title: string;
  model: string | null;
  createdAt: number;
  updatedAt: number;
  toolsEnabled?: boolean;
  isPinned?: boolean;
  isArchived?: boolean;
  folder?: string | null;
  folderId?: string | null;
  memoryEnabled?: boolean | null;
  systemPromptOverride?: string | null;
  samplingOverrides?: ConversationSamplingOverrides | null;
  workspacePath?: string | null;
  workspaceWriteEnabled?: boolean;
  workspaceApprovalMode?: WorkspaceApprovalMode;
  effectiveWorkspacePath?: string | null;
  effectiveWorkspaceWriteEnabled?: boolean;
  effectiveWorkspaceApprovalMode?: WorkspaceApprovalMode;
  workspaceSource?: WorkspaceSource;
}

/** A full conversation with its messages. */
export interface ConversationDetail extends ConversationSummary {
  messages: MessageOut[];
  excludedMcps?: string[];
  excludedSkills?: string[];
  scratchpad?: ScratchpadEntryInfo[];
  checklist?: ConversationChecklistInfo | null;
  subagents?: SubagentRunSummary[];
  isGenerating?: boolean;
  activeAssistantMessageId?: string | null;
}

/** Message shape returned from the API. */
export interface MessageOut {
  id: string;
  conversationId: string;
  parentId: string | null;
  role: ChatRole;
  content: string;
  error: string | null;
  stats?: ResponseStats;
  model?: string;
  toolCalls?: ToolCallItem[];
  toolCallId?: string | null;
  createdAt: number;
  attachments?: AttachmentOut[];
  streaming?: boolean;
}

// ---------------------------------------------------------------------------
// MCP & Skill Types
// ---------------------------------------------------------------------------

export interface McpServerInfo {
  id: string;
  name: string;
  type: "stdio" | "http";
  commandOrUrl: string;
  args: string[];
  env: Record<string, string>;
  headers: Record<string, string>;
  isEnabled: boolean;
  summary?: string | null;
  keywords?: string | null;
  status?: "connected" | "connecting" | "error" | "stopped" | "disabled";
  error?: string;
}

export interface BuiltInToolInfo {
  name: string;
  description: string;
  category: string;
  requiresNetwork: boolean;
}

export interface McpServerWriteBody {
  id?: string;
  name: string;
  type: "stdio" | "http";
  commandOrUrl: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  isEnabled?: boolean;
  summary?: string | null;
  keywords?: string | null;
}

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  instructions: string;
  dirPath: string | null;
  sourceUrl: string | null;
  contentHash: string;
  isEnabled: boolean;
  createdAt: number;
  summary?: string | null;
  keywords?: string | null;
}

export interface SkillWriteBody {
  id?: string;
  name: string;
  description: string;
  instructions: string;
  dirPath?: string;
  sourceUrl?: string;
  isEnabled?: boolean;
  summary?: string | null;
  keywords?: string | null;
}

export interface McpToolInfo {
  serverId: string;
  serverName: string;
  name: string;
  description?: string;
}

export interface SlashToolSelection {
  kind: "builtin_tool" | "skill" | "mcp_server" | "mcp_tool" | "prompt_template";
  id: string;
  name: string;
}

export interface SessionFileItem {
  id: string;
  name: string;
  source: "pending" | "attachment" | "artifact" | "workspace";
  subtitle: string;
  mimeType?: string;
  workspacePath?: string;
}

export interface WorkspaceFilesResponse {
  files: string[];
  effectiveWorkspacePath: string | null;
  workspaceWriteEnabled: boolean;
  workspaceApprovalMode?: WorkspaceApprovalMode;
  workspaceSource: WorkspaceSource;
}

export interface WorkspaceFilePreviewResponse {
  path: string;
  content: string;
  sizeBytes: number;
  language: string;
  truncated?: boolean;
}

export interface WorkspaceCheckpointInfo {
  id: string;
  conversationId: string;
  toolCallId: string | null;
  toolName: string;
  workspaceRoot: string;
  relPath: string;
  destRelPath: string | null;
  action: "create" | "overwrite" | "edit" | "delete" | "rename";
  isReverted: boolean;
  createdAt: number;
  diffPreview?: string;
}

export interface WorkspaceGitFileStatus {
  path: string;
  code: string;
  staged: boolean;
  unstaged: boolean;
}

export interface WorkspaceGitStatusResponse {
  isGitRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  files: WorkspaceGitFileStatus[];
}

export interface WorkspaceGitDiffResponse {
  isGitRepo: boolean;
  diff: string;
  truncated: boolean;
}

export interface PromptTemplateInfo {
  id: string;
  name: string;
  description: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export type SandboxProviderMode = "auto" | "bwrap" | "seatbelt" | "docker";

export interface SandboxProviderAvailability {
  available: boolean;
  detail: string;
}

export interface SandboxStatus {
  platform: string;
  configuredProvider: SandboxProviderMode;
  dockerImage: string;
  allowUnsandboxedFallback: boolean;
  activeKind: "bwrap" | "seatbelt" | "docker" | "unsandboxed" | null;
  available: boolean;
  detail: string;
  providers: {
    bwrap: SandboxProviderAvailability;
    seatbelt: SandboxProviderAvailability;
    docker: SandboxProviderAvailability;
  };
}

export type TerminalMode = "host" | "sandbox";

export interface TerminalSessionInfo {
  id: string;
  workspaceKey: string;
  mode: TerminalMode;
  sandboxKind?: string;
  title: string;
  cwd: string;
  createdAt: number;
  alive: boolean;
  exitCode: number | null;
  cols: number;
  rows: number;
  usingPty: boolean;
}

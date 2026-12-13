// ---------------------------------------------------------------------------
// Backend types
// ---------------------------------------------------------------------------

/** A backend row as stored in SQLite (api_key may be undefined). */
export interface BackendRow {
  id: string;
  name: string;
  base_url: string;
  prefix: string;
  api_key: string | null;
  api_type: "openai" | "ollama" | "lmstudio";
  is_enabled?: number;
  launch_command?: string | null;
  stop_command?: string | null;
  launch_cwd?: string | null;
}

/** A backend after loading from DB with snake_case mapped to camelCase. */
export interface ResolvedBackend {
  id: string;
  name: string;
  baseUrl: string;
  prefix: string;
  apiKey?: string;
  apiType?: "openai" | "ollama" | "lmstudio";
  /** Disabled backends are never contacted and their managed process (if any) is stopped. */
  isEnabled: boolean;
  /** Shell command started with the app and stopped when the backend is disabled. */
  launchCommand: string | null;
  /** Optional shell command executed when stopping, restarting, disabling, or closing Blombrain. */
  stopCommand: string | null;
  launchCwd: string | null;
}

export type BackendProcessState = "stopped" | "running" | "stopping" | "exited" | "failed";

/** Runtime state of a backend's managed launch command. */
export interface BackendProcessInfo {
  state: BackendProcessState;
  pid: number | null;
  startedAt: number | null;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
}

/** Public shape sent to the frontend -- never includes the API key. */
export interface BackendInfo {
  id: string;
  name: string;
  prefix: string;
  baseUrl: string;
  hasApiKey: boolean;
  status: "online" | "offline" | "unknown" | "disabled";
  apiType: "openai" | "ollama" | "lmstudio";
  isEnabled: boolean;
  launchCommand: string | null;
  stopCommand: string | null;
  launchCwd: string | null;
  /** Null when the backend has neither a launch nor a stop command configured. */
  process: BackendProcessInfo | null;
}

/** Body accepted by POST /api/backends and PUT /api/backends/:id */
export interface BackendWriteBody {
  id?: string;   // required on POST, ignored on PUT (taken from URL)
  name: string;
  baseUrl: string;
  prefix: string;
  apiKey?: string;
  apiType?: "openai" | "ollama" | "lmstudio";
  /** undefined keeps the current value; null or "" clears it. */
  launchCommand?: string | null;
  /** undefined keeps the current value; null or "" clears it. */
  stopCommand?: string | null;
  launchCwd?: string | null;
  isEnabled?: boolean;
}

export interface ModelInfo {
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

export interface CachedModelRow {
  id: string;
  backend_id: string;
  raw_id: string;
  is_online: number;
  last_synced: number;
}

// ---------------------------------------------------------------------------
// Conversation / message types
// ---------------------------------------------------------------------------

export interface ConversationSummaryOverrides {
  temperature?: number | null;
  maxTokens?: number | null;
  reasoningEffort?: string | null;
}

export type WorkspaceSource = "conversation" | "folder" | null;
export type WorkspaceApprovalMode = "auto" | "ask" | "never";

export interface FolderRow {
  id: string;
  name: string;
  description: string;
  is_expanded: number;
  workspace_path?: string | null;
  workspace_write_enabled?: number;
  workspace_approval_mode?: string;
  created_at: number;
  updated_at: number;
}

export interface FolderOut {
  id: string;
  name: string;
  description: string;
  isExpanded: boolean;
  workspacePath: string | null;
  workspaceWriteEnabled: boolean;
  workspaceApprovalMode?: WorkspaceApprovalMode;
  createdAt: number;
  updatedAt: number;
}

export interface ConversationRow {
  id: string;
  title: string;
  model: string | null;
  created_at: number;
  updated_at: number;
  tools_enabled?: number;
  is_pinned?: number;
  is_archived?: number;
  folder?: string | null;
  folder_id?: string | null;
  memory_enabled?: number | null;
  system_prompt_override?: string | null;
  sampling_overrides?: string | null;
  workspace_path?: string | null;
  workspace_write_enabled?: number;
  workspace_approval_mode?: string;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  parent_id: string | null;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  error: string | null;
  stats: string | null;
  model: string | null;
  tool_calls: string | null;
  tool_call_id: string | null;
  created_at: number;
}

/** Summary sent in list responses (no messages). */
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
  samplingOverrides?: ConversationSummaryOverrides | null;
  workspacePath?: string | null;
  workspaceWriteEnabled?: boolean;
  workspaceApprovalMode?: WorkspaceApprovalMode;
  effectiveWorkspacePath?: string | null;
  effectiveWorkspaceWriteEnabled?: boolean;
  effectiveWorkspaceApprovalMode?: WorkspaceApprovalMode;
  workspaceSource?: WorkspaceSource;
}

/** Full conversation with messages, sent on GET /api/conversations/:id */
export interface ConversationDetail extends ConversationSummary {
  messages: MessageOut[];
  excludedMcps?: string[];
  excludedSkills?: string[];
  scratchpad?: ScratchpadEntryOut[];
  subagents?: SubagentRunSummary[];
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

export interface SubagentRunRow {
  id: string;
  conversation_id: string;
  parent_message_id: string | null;
  parent_call_id: string | null;
  title: string;
  instructions: string;
  allow_writes: number;
  model: string;
  status: string;
  report: string | null;
  transcript: string;
  files_changed: string;
  stats: string | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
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

export interface ScratchpadEntryRow {
  conversation_id: string;
  key: string;
  content: string;
  updated_at: number;
}

export interface ScratchpadEntryOut {
  conversationId: string;
  key: string;
  content: string;
  updatedAt: number;
}

export interface MemoryRow {
  id: string;
  content: string;
  category: string;
  tags: string; // JSON string[]
  source_conversation_id: string | null;
  embedding: Buffer | null;
  is_enabled: number;
  created_at: number;
  updated_at: number;
}

export interface MemoryOut {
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
  suggestedPattern?: string;
  suggestedMatchMode?: "prefix" | "exact";
  folderId?: string | null;
  folderName?: string | null;
  cwd?: string;
  durationMs?: number;
}

export interface WorkspaceCheckpointRow {
  id: string;
  conversation_id: string;
  tool_call_id: string | null;
  tool_name: string;
  workspace_root: string;
  rel_path: string;
  dest_rel_path: string | null;
  action: "create" | "overwrite" | "edit" | "delete" | "rename";
  previous_content: string | null;
  new_content: string | null;
  is_reverted: number;
  created_at: number;
}

export interface WorkspaceCheckpointOut {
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
  code: string; // e.g. "M", "A", "D", "R", "?"
  staged: boolean;
  unstaged: boolean;
}

export interface WorkspaceGitStatusOut {
  isGitRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  files: WorkspaceGitFileStatus[];
}

export interface PromptTemplateRow {
  id: string;
  name: string;
  description: string;
  content: string;
  created_at: number;
  updated_at: number;
}

export interface PromptTemplateOut {
  id: string;
  name: string;
  description: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

/** Message shape sent to the frontend. */
export interface MessageOut {
  id: string;
  conversationId: string;
  parentId: string | null;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  error: string | null;
  stats?: any;
  model?: string;
  toolCalls?: ToolCallItem[];
  toolCallId?: string | null;
  createdAt: number;
  attachments?: AttachmentOut[];
  streaming?: boolean;
}

/** Body accepted by PATCH /api/conversations/:id */
export interface ConversationPatchBody {
  title?: string;
  model?: string;
  excludedMcps?: string[];
  excludedSkills?: string[];
  toolsEnabled?: boolean;
  isPinned?: boolean;
  isArchived?: boolean;
  folder?: string | null;
  folderId?: string | null;
  memoryEnabled?: boolean | null;
  systemPromptOverride?: string | null;
  samplingOverrides?: ConversationSummaryOverrides | null;
  workspacePath?: string | null;
  workspaceWriteEnabled?: boolean;
  workspaceApprovalMode?: WorkspaceApprovalMode;
}

// ---------------------------------------------------------------------------
// MCP & Skill types
// ---------------------------------------------------------------------------

export interface McpServerRow {
  id: string;
  name: string;
  type: "stdio" | "http";
  command_or_url: string;
  args: string; // JSON array
  env: string;  // JSON object
  headers: string; // JSON object
  is_enabled: number;
  summary?: string | null;
  keywords?: string | null;
}

export interface McpServerOut {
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

export interface McpToolOut {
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

export interface SkillRow {
  id: string;
  name: string;
  description: string;
  instructions: string;
  dir_path: string | null;
  source_url: string | null;
  content_hash: string;
  is_enabled: number;
  created_at: number;
  summary?: string | null;
  keywords?: string | null;
}

export interface SkillOut {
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

// ---------------------------------------------------------------------------
// Model Settings & Presets
// ---------------------------------------------------------------------------

export interface ModelSettingRow {
  id: string;
  is_preset: number;
  name: string | null;
  base_model_id: string | null;
  system_prompt: string | null;
  can_image: number;
  can_audio: number;
  can_video: number;
  temperature: number | null;
  icon: string | null;
  seed: number | null;
  reasoning_effort: string | null;
  max_tokens: number | null;
  top_k: number | null;
  top_p: number | null;
  min_p: number | null;
  presence_penalty: number | null;
  frequency_penalty: number | null;
  repeat_penalty: number | null;
  ctx_length: number | null;
  ctx_overflow_behavior: string | null;
  reasoning_injection_mode: string | null;
  is_hidden: number;
  sort_order: number;
  is_default: number;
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

export interface AttachmentRow {
  id: string;
  conversation_id: string | null;
  message_id: string | null;
  original_name: string;
  mime_type: string;
  disk_path: string;
  size_bytes: number;
  created_at: number;
  purpose?: string;
}

export interface AttachmentOut {
  id: string;
  conversationId: string | null;
  messageId: string | null;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: number;
  purpose?: string;
}

export interface ArtifactRow {
  id: string;
  conversation_id: string;
  filename: string;
  language: string;
  title: string;
  disk_path: string;
  size_bytes: number;
  created_at: number;
  updated_at: number;
}

export type ArtifactMediaKind = "image" | "video" | "audio" | "pdf";

export interface ArtifactOut {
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

// ---------------------------------------------------------------------------
// Global Settings / User Profile
// ---------------------------------------------------------------------------

export type AutoNameMode = "first_words" | "active_model" | "designated_model";
export type ToolRoutingMode = "off" | "active_model" | "designated_model";
export type CtxOverflowBehavior = "truncate_middle" | "rolling" | "stop";
export type ReasoningInjectionMode = "all" | "latest" | "none";
export type SpeechProviderType = "browser" | "openai_compatible" | "local_cli";
export type SpeechDeviceType = "cpu" | "gpu";
export type SandboxProviderMode = "auto" | "bwrap" | "seatbelt" | "docker";

export interface GlobalSettingsRow {
  id: string;
  user_name: string;
  user_avatar: string | null;
  theme: string;
  auto_name_mode: string;
  auto_name_model: string | null;
  tool_routing_mode: string;
  tool_routing_model: string | null;
  ctx_overflow_behavior: string;
  reasoning_injection_mode: string;
  network_tools_enabled?: number;
  artifact_network_enabled?: number;
  disabled_builtin_tools?: string;
  memory_enabled?: number;
  cross_chat_recall_enabled?: number;
  cross_chat_include_archived?: number;
  embedding_model?: string | null;
  stt_provider?: string;
  stt_endpoint?: string | null;
  stt_model?: string | null;
  stt_device?: string;
  tts_provider?: string;
  tts_endpoint?: string | null;
  tts_model?: string | null;
  tts_voice?: string | null;
  tts_device?: string;
  speech_idle_timeout_sec?: number;
  web_enabled?: number;
  web_host?: string;
  web_port?: number;
  sandbox_provider?: string;
  sandbox_docker_image?: string;
  sandbox_allow_unsandboxed?: number;
  subagents_enabled?: number;
  subagent_max_concurrent?: number;
  subagent_max_tool_rounds?: number;
  subagent_timeout_sec?: number;
  subagent_allowed_models?: string;
  subagent_default_model?: string | null;
  subagent_allow_mcp?: number;
  loop_detection_enabled?: number;
  loop_detection_sensitivity?: string;
  password_hash?: string | null;
}

export type LoopDetectionSensitivity = "relaxed" | "balanced" | "strict";

export const MAIN_MODEL_MAX_TOOL_ROUNDS = 1000;

export interface GlobalSettingsOut {
  id: string;
  userName: string;
  userAvatar: string | null;
  theme: string;
  autoNameMode: AutoNameMode;
  autoNameModel: string | null;
  toolRoutingMode: ToolRoutingMode;
  toolRoutingModel: string | null;
  ctxOverflowBehavior: CtxOverflowBehavior;
  reasoningInjectionMode: ReasoningInjectionMode;
  networkToolsEnabled: boolean;
  artifactNetworkEnabled: boolean;
  disabledBuiltInTools: string[];
  memoryEnabled: boolean;
  crossChatRecallEnabled: boolean;
  crossChatIncludeArchived: boolean;
  embeddingModel: string | null;
  sttProvider: SpeechProviderType;
  sttEndpoint: string | null;
  sttModel: string | null;
  sttDevice: SpeechDeviceType;
  ttsProvider: SpeechProviderType;
  ttsEndpoint: string | null;
  ttsModel: string | null;
  ttsVoice: string | null;
  ttsDevice: SpeechDeviceType;
  speechIdleTimeoutSec: number;
  webEnabled: boolean;
  webHost: string;
  webPort: number;
  sandboxProvider: SandboxProviderMode;
  sandboxDockerImage: string;
  sandboxAllowUnsandboxed: boolean;
  subagentsEnabled: boolean;
  subagentMaxConcurrent: number;
  subagentMaxToolRounds: number;
  mainModelMaxToolRounds: number;
  subagentTimeoutSec: number;
  subagentAllowedModels: string[];
  subagentDefaultModel: string | null;
  subagentAllowMcp: boolean;
  loopDetectionEnabled: boolean;
  loopDetectionSensitivity: LoopDetectionSensitivity;
}

export interface GlobalSettingsWriteBody {
  userName?: string;
  userAvatar?: string | null;
  theme?: string;
  autoNameMode?: AutoNameMode;
  autoNameModel?: string | null;
  toolRoutingMode?: ToolRoutingMode;
  toolRoutingModel?: string | null;
  ctxOverflowBehavior?: CtxOverflowBehavior;
  reasoningInjectionMode?: ReasoningInjectionMode;
  networkToolsEnabled?: boolean;
  artifactNetworkEnabled?: boolean;
  disabledBuiltInTools?: string[];
  memoryEnabled?: boolean;
  crossChatRecallEnabled?: boolean;
  crossChatIncludeArchived?: boolean;
  embeddingModel?: string | null;
  sttProvider?: SpeechProviderType;
  sttEndpoint?: string | null;
  sttModel?: string | null;
  sttDevice?: SpeechDeviceType;
  ttsProvider?: SpeechProviderType;
  ttsEndpoint?: string | null;
  ttsModel?: string | null;
  ttsVoice?: string | null;
  ttsDevice?: SpeechDeviceType;
  speechIdleTimeoutSec?: number;
  webEnabled?: boolean;
  webHost?: string;
  webPort?: number;
  sandboxProvider?: SandboxProviderMode;
  sandboxDockerImage?: string;
  sandboxAllowUnsandboxed?: boolean;
  subagentsEnabled?: boolean;
  subagentMaxConcurrent?: number;
  subagentMaxToolRounds?: number;
  subagentTimeoutSec?: number;
  subagentAllowedModels?: string[];
  subagentDefaultModel?: string | null;
  subagentAllowMcp?: boolean;
  loopDetectionEnabled?: boolean;
  loopDetectionSensitivity?: LoopDetectionSensitivity;
  password?: string;
  currentPassword?: string;
}

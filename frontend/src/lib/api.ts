import { authStore } from "./stores/auth.svelte";
import type {
  BackendInfo,
  BackendCreateBody,
  BackendUpdateBody,
  BackendProtocolInfo,
  ChatMessage,
  ConversationSummary,
  ConversationDetail,
  FolderInfo,
  MessageOut,
  ModelInfo,
  AttachmentOut,
  McpServerInfo,
  McpServerWriteBody,
  McpToolInfo,
  BuiltInToolInfo,
  SlashToolSelection,
  SkillInfo,
  SkillWriteBody,
  ModelSettingWriteBody,
  ResponseStats,
  ToolExecutionEvent,
  CtxOverflowBehavior,
  ReasoningInjectionMode,
  ConversationSamplingOverrides,
  ScratchpadEntryInfo,
  ConversationChecklistInfo,
  SubagentStatus,
  SubagentFileChange,
  SubagentRunStats,
  SubagentRunSummary,
  SubagentRunDetail,
  MemoryInfo,
  MemoryWriteBody,
  ChatHistorySearchHit,
  ArtifactInfo,
  SpeechProviderType,
  SpeechDeviceType,
  WorkspaceApprovalMode,
  WorkspaceCheckpointInfo,
  SandboxProviderMode,
  SandboxStatus,
  TerminalMode,
  TerminalSessionInfo,
  WorkspaceFilesResponse,
  WorkspaceFilePreviewResponse,
  WorkspaceGitStatusResponse,
  WorkspaceGitDiffResponse,
  PromptTemplateInfo,
} from "./types";
export type {
  CtxOverflowBehavior,
  ReasoningInjectionMode,
  SpeechProviderType,
  SpeechDeviceType,
};

export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const res = await globalThis.fetch(input, { ...init, credentials: "include" });
  if (res.status === 401) {
    authStore.authenticated = false;
  }
  return res;
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(header);
  if (starMatch?.[1]) {
    try {
      return decodeURIComponent(starMatch[1].trim().replace(/^"|"$/g, ""));
    } catch {
      return starMatch[1].trim().replace(/^"|"$/g, "");
    }
  }
  const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i.exec(header);
  const raw = plainMatch?.[1] ?? plainMatch?.[2];
  return raw ? raw.trim() : null;
}

export async function saveBytesDownload(
  bytes: Uint8Array | ArrayBuffer,
  filename: string,
  mimeType = "application/octet-stream",
): Promise<boolean> {
  const invoke =
    typeof window !== "undefined" ? (window as any).__TAURI_INTERNALS__?.invoke : null;

  const raw =
    bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const buffer = copy.buffer;

  if (invoke) {
    return Boolean(
      await invoke("save_download_bytes", buffer, {
        headers: { "x-filename": encodeURIComponent(filename) },
      }),
    );
  }

  const blob = new Blob([buffer], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return true;
}

export async function triggerDownload(url: string, fallbackFilename = "download"): Promise<boolean> {
  const invoke =
    typeof window !== "undefined" ? (window as any).__TAURI_INTERNALS__?.invoke : null;

  if (!invoke) {
    const a = document.createElement("a");
    a.href = url;
    a.download = fallbackFilename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    return true;
  }

  const res = await apiFetch(url);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Download failed (${res.status} ${res.statusText})${body ? `: ${body}` : ""}`);
  }

  const headerName = parseContentDispositionFilename(res.headers.get("content-disposition"));
  const filename = headerName || fallbackFilename;
  const buf = await res.arrayBuffer();

  return Boolean(
    await invoke("save_download_bytes", buf, {
      headers: { "x-filename": encodeURIComponent(filename) },
    }),
  );
}

async function jsonOrThrow<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}${body ? `: ${body}` : ""}`);
  }
  return res.json() as Promise<T>;
}

// ---------------------------------------------------------------------------
// Backends
// ---------------------------------------------------------------------------
export async function fetchBackends(): Promise<BackendInfo[]> {
  const res = await apiFetch("/api/backends");
  return jsonOrThrow<BackendInfo[]>(res);
}
export async function fetchBackendProtocols(): Promise<BackendProtocolInfo[]> {
  const res = await apiFetch("/api/backends/protocols");
  return jsonOrThrow<BackendProtocolInfo[]>(res);
}
export async function createBackend(data: BackendCreateBody): Promise<BackendInfo> {
  const res = await apiFetch("/api/backends", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  return jsonOrThrow<BackendInfo>(res);
}
export async function updateBackend(id: string, data: BackendUpdateBody): Promise<BackendInfo> {
  const res = await apiFetch(`/api/backends/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  return jsonOrThrow<BackendInfo>(res);
}
export async function deleteBackend(id: string): Promise<void> {
  const res = await apiFetch(`/api/backends/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok && res.status !== 204) {
    const body = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}${body ? `: ${body}` : ""}`);
  }
}
export async function setBackendEnabled(id: string, enabled: boolean): Promise<BackendInfo> {
  const res = await apiFetch(`/api/backends/${encodeURIComponent(id)}/enabled`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  return jsonOrThrow<BackendInfo>(res);
}
export async function controlBackendProcess(
  id: string,
  action: "start" | "stop" | "restart",
): Promise<BackendInfo> {
  const res = await apiFetch(`/api/backends/${encodeURIComponent(id)}/process/${action}`, {
    method: "POST",
  });
  return jsonOrThrow<BackendInfo>(res);
}
export async function fetchBackendLogs(id: string): Promise<{ lines: string[] }> {
  const res = await apiFetch(`/api/backends/${encodeURIComponent(id)}/logs`);
  return jsonOrThrow<{ lines: string[] }>(res);
}

// ---------------------------------------------------------------------------
// MCP Servers
// ---------------------------------------------------------------------------
export async function fetchMcpServers(): Promise<McpServerInfo[]> {
  const res = await apiFetch("/api/mcp");
  return jsonOrThrow<McpServerInfo[]>(res);
}
export async function createMcpServer(data: McpServerWriteBody): Promise<McpServerInfo> {
  const res = await apiFetch("/api/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  return jsonOrThrow<McpServerInfo>(res);
}
export async function updateMcpServer(id: string, data: McpServerWriteBody): Promise<McpServerInfo> {
  const res = await apiFetch(`/api/mcp/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  return jsonOrThrow<McpServerInfo>(res);
}
export async function deleteMcpServer(id: string): Promise<void> {
  const res = await apiFetch(`/api/mcp/${encodeURIComponent(id)}`, { method: "DELETE" });
  await jsonOrThrow<{ success: boolean }>(res);
}
export async function reconnectMcpServer(id: string): Promise<McpServerInfo> {
  const res = await apiFetch(`/api/mcp/${encodeURIComponent(id)}/reconnect`, {
    method: "POST",
  });
  return jsonOrThrow<McpServerInfo>(res);
}
export async function summarizeMcpServer(
  id: string,
  modelId?: string,
): Promise<{ summary: string; keywords: string; server: McpServerInfo }> {
  const res = await apiFetch(`/api/mcp/${encodeURIComponent(id)}/summarize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelId }),
  });
  return jsonOrThrow<{ summary: string; keywords: string; server: McpServerInfo }>(res);
}
export async function fetchBuiltInTools(): Promise<BuiltInToolInfo[]> {
  const res = await apiFetch("/api/builtin-tools");
  return jsonOrThrow<BuiltInToolInfo[]>(res);
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------
export async function fetchSkills(): Promise<SkillInfo[]> {
  const res = await apiFetch("/api/skills");
  return jsonOrThrow<SkillInfo[]>(res);
}
export async function createSkill(data: SkillWriteBody): Promise<SkillInfo> {
  const res = await apiFetch("/api/skills", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  return jsonOrThrow<SkillInfo>(res);
}
export async function updateSkill(id: string, data: SkillWriteBody): Promise<SkillInfo> {
  const res = await apiFetch(`/api/skills/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  return jsonOrThrow<SkillInfo>(res);
}
export async function deleteSkill(id: string): Promise<void> {
  const res = await apiFetch(`/api/skills/${encodeURIComponent(id)}`, { method: "DELETE" });
  await jsonOrThrow<{ success: boolean }>(res);
}
export async function importSkill(dirPath: string): Promise<SkillInfo> {
  const res = await apiFetch("/api/skills/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dirPath }),
  });
  return jsonOrThrow<SkillInfo>(res);
}
export async function uploadSkillFiles(items: { file: File; relativePath: string }[]): Promise<SkillInfo> {
  const formData = new FormData();
  for (const item of items) {
    const rel = item.relativePath || item.file.name;
    formData.append("paths", rel);
    formData.append("files", item.file, rel);
  }
  const res = await apiFetch("/api/skills/upload", { method: "POST", body: formData });
  return jsonOrThrow<SkillInfo>(res);
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------
export async function fetchModels(): Promise<ModelInfo[]> {
  const res = await apiFetch("/api/models");
  return jsonOrThrow<ModelInfo[]>(res);
}
export async function forceSyncModels(): Promise<void> {
  const res = await apiFetch("/api/models/sync", { method: "POST" });
  await jsonOrThrow<{ success: boolean }>(res);
}

// ---------------------------------------------------------------------------
// Model Settings & Presets
// ---------------------------------------------------------------------------
export async function createPreset(data: ModelSettingWriteBody): Promise<ModelInfo> {
  const res = await apiFetch("/api/models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  return jsonOrThrow<ModelInfo>(res);
}
export async function updateModelSettings(modelId: string, data: Partial<ModelSettingWriteBody>): Promise<void> {
  const res = await apiFetch(`/api/models/${encodeURIComponent(modelId)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  await jsonOrThrow<{ ok: boolean }>(res);
}
export async function deleteModelSettings(modelId: string): Promise<void> {
  const res = await apiFetch(`/api/models/${encodeURIComponent(modelId)}`, { method: "DELETE" });
  await jsonOrThrow<{ ok: boolean }>(res);
}
export async function updateModelOrder(orders: Array<{ id: string; sortOrder: number; isPreset?: boolean }>): Promise<void> {
  const res = await apiFetch("/api/models/order", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orders }),
  });
  await jsonOrThrow<{ ok: boolean }>(res);
}

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------
export async function uploadFile(
  file: File,
  conversationId?: string | null,
  purpose?: "attachment" | "avatar" | "icon",
): Promise<AttachmentOut> {
  const formData = new FormData();
  formData.append("file", file);
  const params = new URLSearchParams();
  if (conversationId) params.set("conversationId", conversationId);
  if (purpose) params.set("purpose", purpose);
  const qs = params.toString();
  const url = qs ? `/api/uploads?${qs}` : "/api/uploads";
  const res = await apiFetch(url, { method: "POST", body: formData });
  return jsonOrThrow<AttachmentOut>(res);
}
export async function deleteUpload(id: string): Promise<void> {
  const res = await apiFetch(`/api/uploads/${encodeURIComponent(id)}`, { method: "DELETE" });
  await jsonOrThrow<{ success: boolean }>(res);
}
export function serveUploadUrl(id: string, download = false): string {
  return `/api/uploads/${encodeURIComponent(id)}${download ? "?download=1" : ""}`;
}
export async function fetchUploadViewUrl(id: string): Promise<string> {
  const res = await apiFetch(`/api/uploads/${encodeURIComponent(id)}/view-token`, {
    method: "POST",
  });
  const data = await jsonOrThrow<{ token: string; url: string }>(res);
  return new URL(data.url, window.location.origin).href;
}
export async function fetchUploadText(id: string): Promise<{
  text: string;
  isBinary: boolean;
  format: "code" | "text" | "pdf" | "docx" | "binary";
}> {
  const res = await apiFetch(`/api/uploads/${encodeURIComponent(id)}/text`);
  return jsonOrThrow(res);
}

export function hasNativeWorkspacePicker(): boolean {
  return typeof window !== "undefined" && typeof (window as any).__TAURI_INTERNALS__?.invoke === "function";
}

export async function pickNativeWorkspaceDirectory(): Promise<string | null> {
  const invoke =
    typeof window !== "undefined" ? (window as any).__TAURI_INTERNALS__?.invoke : null;
  if (!invoke) return null;
  const chosen = await invoke("pick_workspace_directory");
  return typeof chosen === "string" && chosen.trim() ? chosen.trim() : null;
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------
export async function fetchFolders(): Promise<FolderInfo[]> {
  const res = await apiFetch("/api/folders");
  return jsonOrThrow<FolderInfo[]>(res);
}
export async function createFolder(body: {
  name: string;
  description?: string;
  workspacePath?: string | null;
  workspaceWriteEnabled?: boolean;
  workspaceApprovalMode?: WorkspaceApprovalMode;
}): Promise<FolderInfo> {
  const res = await apiFetch("/api/folders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return jsonOrThrow<FolderInfo>(res);
}
export async function updateFolder(
  id: string,
  patch: {
    name?: string;
    description?: string;
    isExpanded?: boolean;
    workspacePath?: string | null;
    workspaceWriteEnabled?: boolean;
    workspaceApprovalMode?: WorkspaceApprovalMode;
  },
): Promise<FolderInfo> {
  const res = await apiFetch(`/api/folders/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  return jsonOrThrow<FolderInfo>(res);
}
export async function deleteFolder(id: string): Promise<void> {
  const res = await apiFetch(`/api/folders/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok && res.status !== 204) {
    const body = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}${body ? `: ${body}` : ""}`);
  }
}

export async function fetchConversations(): Promise<ConversationSummary[]> {
  const res = await apiFetch("/api/conversations");
  return jsonOrThrow<ConversationSummary[]>(res);
}
export async function fetchConversation(id: string): Promise<ConversationDetail> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(id)}`);
  return jsonOrThrow<ConversationDetail>(res);
}
export async function createConversation(opts?: {
  title?: string;
  model?: string;
  toolsEnabled?: boolean;
  folderId?: string | null;
  workspacePath?: string | null;
  workspaceWriteEnabled?: boolean;
  workspaceApprovalMode?: WorkspaceApprovalMode;
}): Promise<ConversationSummary> {
  const res = await apiFetch("/api/conversations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(opts ?? {}),
  });
  return jsonOrThrow<ConversationSummary>(res);
}
export async function updateConversation(
  id: string,
  patch: {
    title?: string;
    model?: string;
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
  },
): Promise<ConversationSummary> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  return jsonOrThrow<ConversationSummary>(res);
}
export async function fetchConversationWorkspaceFiles(
  conversationId: string,
): Promise<WorkspaceFilesResponse> {
  const res = await apiFetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/workspace/files`,
  );
  return jsonOrThrow<WorkspaceFilesResponse>(res);
}
export async function fetchConversationWorkspaceFile(
  conversationId: string,
  filePath: string,
): Promise<WorkspaceFilePreviewResponse> {
  const params = new URLSearchParams({ path: filePath });
  const res = await apiFetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/workspace/file?${params.toString()}`,
  );
  return jsonOrThrow<WorkspaceFilePreviewResponse>(res);
}
export async function fetchWorkspaceFilesByPath(
  workspacePath: string,
): Promise<WorkspaceFilesResponse> {
  const params = new URLSearchParams({ path: workspacePath });
  const res = await apiFetch(`/api/workspace/files?${params.toString()}`);
  return jsonOrThrow<WorkspaceFilesResponse>(res);
}
export function artifactRawUrl(artifactId: string, rev?: number): string {
  const qs = rev !== undefined ? `?v=${rev}` : "";
  return `/api/artifacts/${encodeURIComponent(artifactId)}/raw${qs}`;
}
export function workspaceRawUrl(opts: {
  conversationId?: string | null;
  workspacePath?: string | null;
  relPath: string;
  rev?: number;
}): string {
  const cleanRel = opts.relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (opts.conversationId) {
    const encodedSegments = cleanRel
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const qs = opts.rev !== undefined ? `?v=${opts.rev}` : "";
    return `/api/conversations/${encodeURIComponent(opts.conversationId)}/workspace/raw/${encodedSegments}${qs}`;
  }
  const params = new URLSearchParams({
    root: opts.workspacePath || "",
    path: cleanRel,
  });
  if (opts.rev !== undefined) params.set("v", String(opts.rev));
  return `/api/workspace/raw?${params.toString()}`;
}
export async function fetchWorkspaceFileByPath(
  rootPath: string,
  filePath: string,
): Promise<WorkspaceFilePreviewResponse> {
  const params = new URLSearchParams({ root: rootPath, path: filePath });
  const res = await apiFetch(`/api/workspace/file?${params.toString()}`);
  return jsonOrThrow<WorkspaceFilePreviewResponse>(res);
}
export async function fetchWorkspaceCheckpoints(
  conversationId: string,
  options?: { relPath?: string; includeDiff?: boolean },
): Promise<WorkspaceCheckpointInfo[]> {
  const params = new URLSearchParams();
  if (options?.relPath) params.set("relPath", options.relPath);
  if (options?.includeDiff) params.set("includeDiff", "1");
  const qs = params.toString() ? `?${params.toString()}` : "";
  const res = await apiFetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/workspace/checkpoints${qs}`,
  );
  return jsonOrThrow<WorkspaceCheckpointInfo[]>(res);
}
export async function revertWorkspaceCheckpoint(
  conversationId: string,
  checkpointId: string,
): Promise<WorkspaceCheckpointInfo> {
  const res = await apiFetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/workspace/checkpoints/${encodeURIComponent(checkpointId)}/revert`,
    { method: "POST" },
  );
  return jsonOrThrow<WorkspaceCheckpointInfo>(res);
}
export async function fetchConversationGitStatus(
  conversationId: string,
): Promise<WorkspaceGitStatusResponse> {
  const res = await apiFetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/workspace/git-status`,
  );
  return jsonOrThrow<WorkspaceGitStatusResponse>(res);
}
export async function fetchConversationGitDiff(
  conversationId: string,
  relPath?: string,
): Promise<WorkspaceGitDiffResponse> {
  const qs = relPath ? `?path=${encodeURIComponent(relPath)}` : "";
  const res = await apiFetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/workspace/git-diff${qs}`,
  );
  return jsonOrThrow<WorkspaceGitDiffResponse>(res);
}
export async function fetchWorkspaceGitStatusByPath(
  workspacePath: string,
): Promise<WorkspaceGitStatusResponse> {
  const params = new URLSearchParams({ path: workspacePath });
  const res = await apiFetch(`/api/workspace/git-status?${params.toString()}`);
  return jsonOrThrow<WorkspaceGitStatusResponse>(res);
}
export async function fetchWorkspaceGitDiffByPath(
  rootPath: string,
  relPath?: string,
): Promise<WorkspaceGitDiffResponse> {
  const params = new URLSearchParams({ root: rootPath });
  if (relPath) params.set("path", relPath);
  const res = await apiFetch(`/api/workspace/git-diff?${params.toString()}`);
  return jsonOrThrow<WorkspaceGitDiffResponse>(res);
}
export async function saveConversationWorkspaceFile(
  conversationId: string,
  filePath: string,
  content: string,
): Promise<{ path: string; sizeBytes: number; checkpointId?: string; artifactId?: string }> {
  const res = await apiFetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/workspace/file`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: filePath, content }),
    },
  );
  return jsonOrThrow(res);
}
export async function submitToolApproval(
  callId: string,
  approved: boolean,
  conversationId?: string | null,
  approveAllInTurn = false,
  options?: {
    approvalScope?: "once" | "conversation" | "folder" | "global";
    allowNetwork?: boolean;
    editedCommand?: string;
    rejectFeedback?: string;
  },
): Promise<{ ok: boolean; resolved?: boolean }> {
  const res = await apiFetch("/api/chat/tool-approval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      callId,
      approved,
      conversationId,
      approveAllInTurn,
      ...(options?.approvalScope ? { approvalScope: options.approvalScope } : {}),
      ...(options?.allowNetwork !== undefined ? { allowNetwork: options.allowNetwork } : {}),
      ...(options?.editedCommand !== undefined ? { editedCommand: options.editedCommand } : {}),
      ...(options?.rejectFeedback !== undefined ? { rejectFeedback: options.rejectFeedback } : {}),
    }),
  });
  return jsonOrThrow<{ ok: boolean; resolved?: boolean }>(res);
}

// ---------------------------------------------------------------------------
// Command Approval Rules (global / per-folder / per-conversation)
// ---------------------------------------------------------------------------
export async function fetchCommandRules(
  scope: import("./types").CommandApprovalScope,
  scopeId?: string | null,
): Promise<import("./types").CommandApprovalRule[]> {
  const params = new URLSearchParams({ scope });
  if (scopeId) params.set("scopeId", scopeId);
  const res = await apiFetch(`/api/command-rules?${params.toString()}`);
  const data = await jsonOrThrow<{ rules: import("./types").CommandApprovalRule[] }>(res);
  return data.rules ?? [];
}

export async function createCommandRuleApi(input: {
  scope: import("./types").CommandApprovalScope;
  scopeId?: string | null;
  pattern: string;
  matchMode?: import("./types").CommandMatchMode;
  allowNetwork?: boolean;
  isEnabled?: boolean;
}): Promise<import("./types").CommandApprovalRule> {
  const res = await apiFetch("/api/command-rules", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return jsonOrThrow<import("./types").CommandApprovalRule>(res);
}

export async function updateCommandRuleApi(
  id: string,
  patch: {
    pattern?: string;
    matchMode?: import("./types").CommandMatchMode;
    allowNetwork?: boolean;
    isEnabled?: boolean;
  },
): Promise<import("./types").CommandApprovalRule> {
  const res = await apiFetch(`/api/command-rules/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  return jsonOrThrow<import("./types").CommandApprovalRule>(res);
}

export async function deleteCommandRuleApi(id: string): Promise<void> {
  const res = await apiFetch(`/api/command-rules/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (!res.ok && res.status !== 204) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error?.message || `Failed to delete rule (${res.status})`);
  }
}
export async function fetchPendingToolApprovals(
  conversationId?: string | null,
): Promise<{ approvals: ToolExecutionEvent[]; toolStates?: ToolExecutionEvent[] }> {
  const qs = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : "";
  const res = await apiFetch(`/api/chat/pending-approvals${qs}`);
  return jsonOrThrow<{ approvals: ToolExecutionEvent[]; toolStates?: ToolExecutionEvent[] }>(res);
}

// ---------------------------------------------------------------------------
// Prompt Templates (/commands)
// ---------------------------------------------------------------------------
export async function fetchPromptTemplates(): Promise<PromptTemplateInfo[]> {
  const res = await apiFetch("/api/prompt-templates");
  return jsonOrThrow<PromptTemplateInfo[]>(res);
}
export async function createPromptTemplate(body: {
  name: string;
  description?: string;
  content: string;
}): Promise<PromptTemplateInfo> {
  const res = await apiFetch("/api/prompt-templates", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return jsonOrThrow<PromptTemplateInfo>(res);
}
export async function updatePromptTemplate(
  id: string,
  body: { name?: string; description?: string; content?: string },
): Promise<PromptTemplateInfo> {
  const res = await apiFetch(`/api/prompt-templates/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return jsonOrThrow<PromptTemplateInfo>(res);
}
export async function deletePromptTemplate(id: string): Promise<void> {
  const res = await apiFetch(`/api/prompt-templates/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (!res.ok && res.status !== 204) {
    const body = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}${body ? `: ${body}` : ""}`);
  }
}
export async function searchConversations(
  query: string,
  includeArchived = false,
): Promise<ChatHistorySearchHit[]> {
  const params = new URLSearchParams({ q: query });
  if (includeArchived) params.set("includeArchived", "1");
  const res = await apiFetch(`/api/conversations/search?${params.toString()}`);
  return jsonOrThrow<ChatHistorySearchHit[]>(res);
}
export function exportConversationUrl(id: string, format: "md" | "json" = "md"): string {
  return `/api/conversations/${encodeURIComponent(id)}/export?format=${format}`;
}
export async function patchConversationTools(
  id: string,
  patch: {
    excludedMcps?: string[];
    excludedSkills?: string[];
    toolsEnabled?: boolean;
    memoryEnabled?: boolean | null;
    systemPromptOverride?: string | null;
    samplingOverrides?: ConversationSamplingOverrides | null;
  },
): Promise<void> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  await jsonOrThrow<unknown>(res);
}
export async function deleteConversation(id: string): Promise<void> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok && res.status !== 204) {
    const body = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}${body ? `: ${body}` : ""}`);
  }
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(`blombrain_branches_${id}`);
      localStorage.removeItem(`blombrain_draft_${id}`);
    } catch { }
  }
}
export async function batchUpdateConversations(
  ids: string[],
  action: "archive" | "unarchive" | "delete" | "set_folder",
  folderId?: string | null,
): Promise<{ updated: number }> {
  const res = await apiFetch("/api/conversations/batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids, action, folderId }),
  });
  const result = await jsonOrThrow<{ updated: number }>(res);
  if (action === "delete" && typeof localStorage !== "undefined") {
    for (const id of ids) {
      try {
        localStorage.removeItem(`blombrain_branches_${id}`);
        localStorage.removeItem(`blombrain_draft_${id}`);
      } catch { }
    }
  }
  return result;
}
export async function patchMessage(convId: string, msgId: string, content: string, attachmentIds?: string[]): Promise<MessageOut> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(msgId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, attachmentIds }),
  });
  return jsonOrThrow<MessageOut>(res);
}
export async function deleteMessage(convId: string, msgId: string): Promise<void> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(msgId)}`, {
    method: "DELETE",
  });
  if (!res.ok && res.status !== 204) {
    const body = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}${body ? `: ${body}` : ""}`);
  }
}
export async function branchMessage(convId: string, msgId: string, content: string, attachmentIds?: string[]): Promise<MessageOut> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(msgId)}/branch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, attachmentIds }),
  });
  return jsonOrThrow<MessageOut>(res);
}

// ---------------------------------------------------------------------------
// Chat streaming
// ---------------------------------------------------------------------------
export interface StreamChatOptions {
  model: string;
  messages: Array<Pick<ChatMessage, "role" | "content"> & { id?: string; attachments?: string[] }>;
  temperature?: number;
  conversationId?: string | null;
  userMessageId?: string;
  userParentId?: string | null;
  assistantMessageId?: string;
  isContinue?: boolean;
  isReconnect?: boolean;
  attachmentIds?: string[];
  toolsEnabled?: boolean;
  excludedMcps?: string[];
  excludedSkills?: string[];
  forcedTools?: string[];
  injectedTools?: SlashToolSelection[];
  memoryEnabled?: boolean | null;
  systemPromptOverride?: string | null;
  samplingOverrides?: ConversationSamplingOverrides | null;
  signal?: AbortSignal;
  onToken: (delta: string) => void;
  onMeta: (meta: {
    conversationId: string;
    title: string;
    isNew: boolean;
    userMessageId: string;
    assistantMessageId: string;
    isReconnect?: boolean;
    stats?: ResponseStats;
  }) => void;
  onStatus?: (status: string) => void;
  onRouterToken?: (text: string) => void;
  onToolExecution?: (evt: ToolExecutionEvent) => void;
  onToolProgress?: (evt: Partial<ToolExecutionEvent> & { callId: string }) => void;
  onContentReplace?: (content: string, clearCallIds?: string[]) => void;
  onContextTrimmed?: (evt: { droppedMessageCount: number; behavior: string }) => void;
  onContextCompacted?: (evt: { estimatedTokensBefore: number; estimatedTokensAfter: number }) => void;
  onContextOverflow?: (evt: { behavior: string; reason: string }) => void;
  onToolsPruned?: (evt: { prunedCount: number; remainingCount: number; droppedToolNames: string[] }) => void;
  onArtifactCreated?: (evt: { artifactId: string; conversationId: string; filename: string; title: string; language: string; openPanel?: boolean }) => void;
  onArtifactUpdated?: (evt: { artifactId: string; conversationId: string; filename: string; title: string; language: string; openPanel?: boolean }) => void;
  onScratchpadUpdated?: (evt: { conversationId: string; entries: ScratchpadEntryInfo[] }) => void;
  onChecklistUpdated?: (evt: { conversationId: string; checklist: ConversationChecklistInfo | null }) => void;
  onSubagentStarted?: (evt: SubagentStartedEvent) => void;
  onSubagentEvent?: (evt: SubagentStreamEvent) => void;
  onSubagentFinished?: (evt: SubagentFinishedEvent) => void;
  onDone: () => void;
  onError: (message: string) => void;
}

export async function streamChatCompletion(opts: StreamChatOptions): Promise<void> {
  const {
    model,
    messages,
    temperature,
    conversationId,
    userMessageId,
    userParentId,
    assistantMessageId,
    isContinue,
    attachmentIds,
    signal,
    onToken,
    onMeta,
    onDone,
    onError,
  } = opts;

  let res: Response;
  try {
    res = await apiFetch("/api/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        temperature,
        conversationId,
        userMessageId,
        userParentId,
        assistantMessageId,
        isContinue,
        isReconnect: opts.isReconnect,
        attachments: attachmentIds,
        toolsEnabled: opts.toolsEnabled,
        excludedMcps: opts.excludedMcps,
        excludedSkills: opts.excludedSkills,
        forcedTools: opts.forcedTools,
        injectedTools: opts.injectedTools,
        memoryEnabled: opts.memoryEnabled,
        systemPromptOverride: opts.systemPromptOverride,
        samplingOverrides: opts.samplingOverrides,
        stream: true,
      }),
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      onError("Operation aborted");
      onDone();
      return;
    }
    onError(err instanceof Error ? err.message : "Network request failed");
    onDone();
    return;
  }

  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => "");
    onError(`${res.status} ${res.statusText}${body ? `: ${body}` : ""}`);
    onDone();
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let reasoningMode: "oob" | "inband" | null = null;

  try {
    for (; ;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepIndex: number;
      while ((sepIndex = buffer.indexOf("\n\n")) !== -1) {
        const rawEvent = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex + 2);
        for (const line of rawEvent.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === "[DONE]") continue;

          try {
            const parsed = JSON.parse(payload);

            if (parsed?.type === "meta") {
              onMeta(parsed);
              continue;
            }
            if (parsed?.type === "status") {
              opts.onStatus?.(parsed.status);
              continue;
            }
            if (parsed?.type === "error") {
              const errPayload = parsed.error;
              const errMsg = typeof errPayload === 'string'
                ? errPayload
                : errPayload?.message;
              if (errMsg) onError(errMsg);
              continue;
            }
            if (parsed?.type === "router_token") {
              opts.onRouterToken?.(parsed.text);
              continue;
            }
            if (parsed?.type === "tool_execution") {
              if (reasoningMode === "oob") {
                reasoningMode = null;
                onToken("\n</think>\n");
              }
              opts.onToolExecution?.(parsed);
              continue;
            }
            if (parsed?.type === "tool_progress") {
              opts.onToolProgress?.(parsed);
              continue;
            }
            if (parsed?.type === "content_replace") {
              reasoningMode = null;
              opts.onContentReplace?.(parsed.content, Array.isArray(parsed.clearCallIds) ? parsed.clearCallIds : undefined);
              continue;
            }
            if (parsed?.type === "context_trimmed") {
              opts.onContextTrimmed?.(parsed);
              continue;
            }
            if (parsed?.type === "context_compacted") {
              opts.onContextCompacted?.(parsed);
              continue;
            }
            if (parsed?.type === "context_overflow") {
              opts.onContextOverflow?.(parsed);
              continue;
            }
            if (parsed?.type === "tools_pruned") {
              opts.onToolsPruned?.(parsed);
              continue;
            }
            if (parsed?.type === "artifact_created") {
              opts.onArtifactCreated?.(parsed);
              continue;
            }
            if (parsed?.type === "artifact_Updated" || parsed?.type === "artifact_updated") {
              opts.onArtifactUpdated?.(parsed);
              continue;
            }
            if (parsed?.type === "scratchpad_updated") {
              opts.onScratchpadUpdated?.(parsed);
              continue;
            }
            if (parsed?.type === "checklist_updated") {
              opts.onChecklistUpdated?.(parsed);
              continue;
            }
            if (parsed?.type === "subagent_started") {
              opts.onSubagentStarted?.(parsed);
              continue;
            }
            if (parsed?.type === "subagent_event") {
              opts.onSubagentEvent?.(parsed);
              continue;
            }
            if (parsed?.type === "subagent_finished") {
              opts.onSubagentFinished?.(parsed);
              continue;
            }

            const delta: string | undefined = parsed?.choices?.[0]?.delta?.content;
            const reasoning: string | undefined =
              parsed?.choices?.[0]?.delta?.reasoning_content ||
              parsed?.choices?.[0]?.delta?.reasoning ||
              parsed?.choices?.[0]?.delta?.thinking_content ||
              parsed?.choices?.[0]?.delta?.thinking;

            if (reasoning) {
              if (!reasoningMode) {
                reasoningMode = "oob";
                onToken("<think>\n");
              }
              onToken(reasoning);
            }
            if (delta) {
              if (reasoningMode === "oob") {
                reasoningMode = null;
                onToken("\n</think>\n");
              }
              if (delta.includes("<think>")) {
                reasoningMode = "inband";
              }
              if (reasoningMode === "inband" && delta.includes("</think>")) {
                reasoningMode = null;
              }
              onToken(delta);
            }

            const rawError = parsed?.error;
            let errMsg: string | undefined = undefined;
            if (typeof rawError === 'string') {
              errMsg = rawError;
            } else if (rawError && typeof rawError.message === 'string') {
              errMsg = rawError.message;
            }
            if (errMsg) onError(errMsg);
          } catch {
            // Ignore malformed/partial chunks.
          }
        }
      }
    }

    if (reasoningMode === "oob") {
      onToken("\n</think>");
    }
    onDone();
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      onDone();
      return;
    }
    onError(err instanceof Error ? err.message : "Stream reading failed");
    onDone();
  }
}

export async function stopChatCompletion(conversationId: string): Promise<void> {
  await apiFetch("/api/chat/stop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId }),
  });
}

export async function interruptChatCompletion(
  conversationId: string,
): Promise<{ success: boolean; mainInterrupted: boolean; subagentsInterrupted: number }> {
  const res = await apiFetch("/api/chat/interrupt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId }),
  });
  return jsonOrThrow<{ success: boolean; mainInterrupted: boolean; subagentsInterrupted: number }>(res);
}

export async function autoNameConversation(
  conversationId: string,
  userContent: string,
  targetModelId: string,
  signal?: AbortSignal,
): Promise<{ title: string }> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(conversationId)}/auto-name`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userContent, targetModelId }),
    signal,
  });
  return jsonOrThrow<{ title: string }>(res);
}

export type AutoNameMode = "first_words" | "active_model" | "designated_model";
export type ToolRoutingMode = "off" | "active_model" | "designated_model";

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
  mainModelMaxToolRounds?: number;
  subagentTimeoutSec: number;
  subagentAllowedModels: string[];
  subagentDefaultModel: string | null;
  subagentAllowMcp: boolean;
  loopDetectionEnabled?: boolean;
  loopDetectionSensitivity?: "relaxed" | "balanced" | "strict";
}

export interface WebServerStatus {
  enabled: boolean;
  host: string;
  port: number;
  listening: boolean;
  activeHost: string | null;
  activePort: number | null;
  frontendAvailable: boolean;
  urls: string[];
  interfaces: Array<{ name: string; address: string; family: "IPv4" | "IPv6" }>;
  error: string | null;
  headless?: boolean;
  temporary?: boolean;
}

export async function fetchWebServerStatus(): Promise<WebServerStatus> {
  const res = await apiFetch("/api/settings/web-status");
  return jsonOrThrow<WebServerStatus>(res);
}

export async function fetchSandboxStatus(refresh = false): Promise<SandboxStatus> {
  const res = await apiFetch(`/api/settings/sandbox-status${refresh ? "?refresh=1" : ""}`);
  return jsonOrThrow<SandboxStatus>(res);
}

export async function fetchGlobalSettings(): Promise<GlobalSettingsOut> {
  const res = await apiFetch("/api/settings");
  return jsonOrThrow<GlobalSettingsOut>(res);
}
export async function updateGlobalSettings(
  patch: Partial<{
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
    subagentTimeoutSec: number;
    subagentAllowedModels: string[];
    subagentDefaultModel: string | null;
    subagentAllowMcp: boolean;
    loopDetectionEnabled: boolean;
    loopDetectionSensitivity: "relaxed" | "balanced" | "strict";
    password?: string;
  }>,
): Promise<GlobalSettingsOut> {
  const res = await apiFetch("/api/settings", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  return jsonOrThrow<GlobalSettingsOut>(res);
}

export async function listTerminalSessions(
  workspaceKey?: string,
): Promise<{ sessions: TerminalSessionInfo[] }> {
  const q = workspaceKey ? `?workspaceKey=${encodeURIComponent(workspaceKey)}` : "";
  const res = await apiFetch(`/api/terminal/sessions${q}`);
  return jsonOrThrow<{ sessions: TerminalSessionInfo[] }>(res);
}

export async function createTerminalSession(params: {
  workspacePath?: string | null;
  mode?: TerminalMode;
  readOnly?: boolean;
  allowNetwork?: boolean;
  cols?: number;
  rows?: number;
}): Promise<TerminalSessionInfo> {
  const res = await apiFetch("/api/terminal/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  return jsonOrThrow<TerminalSessionInfo>(res);
}

export async function clearTerminalSession(id: string): Promise<{ ok: boolean }> {
  const res = await apiFetch(`/api/terminal/sessions/${encodeURIComponent(id)}/clear`, {
    method: "POST",
  });
  return jsonOrThrow<{ ok: boolean }>(res);
}

export async function deleteTerminalSession(id: string): Promise<{ ok: boolean }> {
  const res = await apiFetch(`/api/terminal/sessions/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return jsonOrThrow<{ ok: boolean }>(res);
}

export function getTerminalWsUrl(sessionId: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/api/terminal/${encodeURIComponent(sessionId)}/ws`;
}

export async function fetchInstanceInfo(): Promise<{ theme: string }> {
  const res = await globalThis.fetch("/api/instance-info");
  return jsonOrThrow<{ theme: string }>(res);
}

export async function fetchArtifacts(conversationId: string): Promise<ArtifactInfo[]> {
  const res = await apiFetch(`/api/artifacts?conversationId=${encodeURIComponent(conversationId)}`);
  return jsonOrThrow<ArtifactInfo[]>(res);
}

export async function createArtifactPreviewToken(params: {
  conversationId?: string | null;
  workspacePath?: string | null;
}): Promise<{ token: string; basePath: string }> {
  const res = await apiFetch("/api/artifacts/preview-token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...(params.conversationId ? { conversationId: params.conversationId } : {}),
      ...(params.workspacePath ? { workspacePath: params.workspacePath } : {}),
    }),
  });
  return jsonOrThrow<{ token: string; basePath: string }>(res);
}

export async function deleteArtifact(artifactId: string): Promise<void> {
  const res = await apiFetch(`/api/artifacts/${encodeURIComponent(artifactId)}`, {
    method: "DELETE",
  });
  await jsonOrThrow<{ success: boolean }>(res);
}

export async function fetchArtifactContent(artifactId: string): Promise<string> {
  const res = await apiFetch(
    `/api/artifacts/${encodeURIComponent(artifactId)}/content`,
    { cache: 'no-store' }
  );

  if (!res.ok) {
    throw new Error(`Failed to fetch artifact content: ${res.statusText}`);
  }
  return res.text();
}

export async function updateArtifactContent(
  artifactId: string,
  content: string,
): Promise<ArtifactInfo> {
  const res = await apiFetch(`/api/artifacts/${encodeURIComponent(artifactId)}/content`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
  return jsonOrThrow<ArtifactInfo>(res);
}

// ---------------------------------------------------------------------------
// Memories & Scratchpad
// ---------------------------------------------------------------------------
export async function fetchMemories(query?: string): Promise<MemoryInfo[]> {
  const qs = query?.trim() ? `?q=${encodeURIComponent(query.trim())}` : "";
  const res = await apiFetch(`/api/memories${qs}`);
  return jsonOrThrow<MemoryInfo[]>(res);
}
export async function createMemoryApi(data: MemoryWriteBody): Promise<MemoryInfo> {
  const res = await apiFetch("/api/memories", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  return jsonOrThrow<MemoryInfo>(res);
}
export async function updateMemoryApi(id: string, data: Partial<MemoryWriteBody>): Promise<MemoryInfo> {
  const res = await apiFetch(`/api/memories/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  return jsonOrThrow<MemoryInfo>(res);
}
export async function deleteMemoryApi(id: string): Promise<void> {
  const res = await apiFetch(`/api/memories/${encodeURIComponent(id)}`, { method: "DELETE" });
  await jsonOrThrow<{ success: boolean }>(res);
}
export async function clearAllMemoriesApi(): Promise<void> {
  const res = await apiFetch("/api/memories", { method: "DELETE" });
  await jsonOrThrow<{ success: boolean }>(res);
}
export async function fetchScratchpad(conversationId: string): Promise<ScratchpadEntryInfo[]> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(conversationId)}/scratchpad`);
  return jsonOrThrow<ScratchpadEntryInfo[]>(res);
}
export async function upsertScratchpadEntry(
  conversationId: string,
  key: string,
  content: string,
): Promise<ScratchpadEntryInfo[]> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(conversationId)}/scratchpad`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, content }),
  });
  return jsonOrThrow<ScratchpadEntryInfo[]>(res);
}
export async function deleteScratchpadEntryApi(
  conversationId: string,
  key: string,
): Promise<ScratchpadEntryInfo[]> {
  const res = await apiFetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/scratchpad/${encodeURIComponent(key)}`,
    { method: "DELETE" },
  );
  return jsonOrThrow<ScratchpadEntryInfo[]>(res);
}
export async function deleteConversationChecklistApi(
  conversationId: string,
): Promise<{ success: boolean }> {
  const res = await apiFetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/checklist`,
    { method: "DELETE" },
  );
  return jsonOrThrow<{ success: boolean }>(res);
}

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------
export function exportBackupUrl(includeSecrets = false, includeFiles = true): string {
  const params = new URLSearchParams();
  if (includeSecrets) params.set("includeSecrets", "1");
  if (!includeFiles) params.set("includeFiles", "0");
  return `/api/backup/export?${params.toString()}`;
}
export async function importBackupBundle(
  bundle: any,
  mode: "merge" | "replace" = "merge",
): Promise<{ success: boolean; counts: Record<string, number> }> {
  const res = await apiFetch("/api/backup/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bundle, mode }),
  });
  return jsonOrThrow(res);
}

// ---------------------------------------------------------------------------
// Speech (STT / TTS / VRAM Resource Manager)
// ---------------------------------------------------------------------------
export interface SpeechStatusOut {
  sttLoaded: boolean;
  ttsLoaded: boolean;
  sttLastUsed: number | null;
  ttsLastUsed: number | null;
  activeSttProcesses: number;
  activeTtsProcesses: number;
}
export async function fetchSpeechStatus(): Promise<SpeechStatusOut> {
  const res = await apiFetch("/api/speech/status");
  return jsonOrThrow<SpeechStatusOut>(res);
}
export async function ejectSpeechModelsApi(
  target: "stt" | "tts" | "all" = "all",
): Promise<{ success: boolean; status: SpeechStatusOut }> {
  const res = await apiFetch("/api/speech/eject", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target }),
  });
  return jsonOrThrow(res);
}
export async function transcribeAudioBlob(
  blob: Blob,
  filename = "recording.wav",
  activeModelId?: string | null,
): Promise<{ text: string }> {
  const formData = new FormData();
  formData.append("file", blob, filename);
  const qs = activeModelId ? `?model=${encodeURIComponent(activeModelId)}` : "";
  const res = await apiFetch(`/api/speech/transcribe${qs}`, {
    method: "POST",
    body: formData,
  });
  return jsonOrThrow<{ text: string }>(res);
}
export async function synthesizeSpeechAudio(text: string): Promise<Blob> {
  const res = await apiFetch("/api/speech/synthesize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}${body ? `: ${body}` : ""}`);
  }
  return res.blob();
}

export async function fetchMcpTools(): Promise<McpToolInfo[]> {
  const res = await apiFetch("/api/mcp/tools");
  return jsonOrThrow<McpToolInfo[]>(res);
}

export interface SubagentStartedEvent {
  type?: "subagent_started";
  runId: string;
  conversationId: string;
  parentCallId: string | null;
  title: string;
  instructions: string;
  allowWrites: boolean;
  model: string;
  modelDisplayName?: string;
  status: SubagentStatus;
  startedAt: number;
}

export interface SubagentStreamEvent {
  type?: "subagent_event";
  runId: string;
  conversationId: string;
  event:
    | { kind: "delta"; text: string }
    | { kind: "transcript_replace"; transcript: string; clearCallIds?: string[] }
    | { kind: "tool_execution"; execution: ToolExecutionEvent }
    | { kind: "tool_progress"; progress: Partial<ToolExecutionEvent> & { callId: string } }
    | { kind: "status"; status: SubagentStatus; startedAt?: number };
}

export interface SubagentFinishedEvent {
  type?: "subagent_finished";
  runId: string;
  conversationId: string;
  status: SubagentStatus;
  report: string | null;
  filesChanged: SubagentFileChange[];
  stats: SubagentRunStats | null;
  error: string | null;
  finishedAt: number;
}

export interface SubagentSnapshotEvent {
  type: "subagent_snapshot";
  run: SubagentRunSummary;
  transcript: string;
  activeToolExecutions: ToolExecutionEvent[];
}

export async function fetchConversationSubagents(
  conversationId: string,
): Promise<SubagentRunSummary[]> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(conversationId)}/subagents`);
  const data = await jsonOrThrow<{ subagents: SubagentRunSummary[] }>(res);
  return data.subagents ?? [];
}

export async function fetchSubagentDetail(runId: string): Promise<SubagentRunDetail> {
  const res = await apiFetch(`/api/subagents/${encodeURIComponent(runId)}`);
  return jsonOrThrow<SubagentRunDetail>(res);
}

export async function stopSubagent(runId: string): Promise<{ ok: boolean; stopped: boolean }> {
  const res = await apiFetch(`/api/subagents/${encodeURIComponent(runId)}/stop`, {
    method: "POST",
  });
  return jsonOrThrow<{ ok: boolean; stopped: boolean }>(res);
}

export async function interruptSubagent(runId: string): Promise<{ ok: boolean; interrupted: boolean }> {
  const res = await apiFetch(`/api/subagents/${encodeURIComponent(runId)}/interrupt`, {
    method: "POST",
  });
  return jsonOrThrow<{ ok: boolean; interrupted: boolean }>(res);
}

export async function streamSubagentRun(
  runId: string,
  opts: {
    signal?: AbortSignal;
    onSnapshot?: (evt: SubagentSnapshotEvent) => void;
    onEvent?: (evt: SubagentStreamEvent) => void;
    onFinished?: (evt: SubagentFinishedEvent) => void;
    onDone?: () => void;
  },
): Promise<void> {
  let res: Response;
  try {
    res = await apiFetch(`/api/subagents/${encodeURIComponent(runId)}/stream`, {
      signal: opts.signal,
    });
  } catch {
    opts.onDone?.();
    return;
  }

  if (!res.ok || !res.body) {
    opts.onDone?.();
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepIndex: number;
      while ((sepIndex = buffer.indexOf("\n\n")) !== -1) {
        const rawEvent = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex + 2);
        for (const line of rawEvent.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === "[DONE]") continue;
          try {
            const parsed = JSON.parse(payload);
            if (parsed?.type === "subagent_snapshot") {
              opts.onSnapshot?.(parsed as SubagentSnapshotEvent);
            } else if (parsed?.type === "subagent_event") {
              opts.onEvent?.(parsed as SubagentStreamEvent);
            } else if (parsed?.type === "subagent_finished") {
              opts.onFinished?.(parsed as SubagentFinishedEvent);
            }
          } catch { }
        }
      }
    }
  } catch {
  } finally {
    opts.onDone?.();
  }
}

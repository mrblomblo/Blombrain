import {
  fetchConversationGitStatus,
  fetchConversationWorkspaceFile,
  fetchConversationWorkspaceFiles,
  fetchFolders,
  fetchWorkspaceFileByPath,
  fetchWorkspaceFilesByPath,
  fetchWorkspaceGitStatusByPath,
  revertWorkspaceCheckpoint,
  updateConversation,
} from "../api";
import type {
  ChatMessage,
  ConversationSummary,
  WorkspaceApprovalMode,
  WorkspaceGitStatusResponse,
  WorkspaceSource,
} from "../types";
import { artifactStore } from "./artifact.svelte";
import { subagentStore } from "./subagents.svelte";

export interface ChatWorkspaceHost {
  activeConversationId: string | null;
  activeFolderId: string | null;
  conversationWorkspacePath: string | null;
  conversationWorkspaceWriteEnabled: boolean;
  conversationWorkspaceApprovalMode: WorkspaceApprovalMode;
  effectiveWorkspacePath: string | null;
  effectiveWorkspaceWriteEnabled: boolean;
  effectiveWorkspaceApprovalMode: WorkspaceApprovalMode;
  workspaceSource: WorkspaceSource;
  workspaceFiles: string[];
  workspaceGitStatus: WorkspaceGitStatusResponse | null;
  messages: ChatMessage[];
  invalidateConversations(): void;
}

function applyUpdatedWorkspaceSummary(
  host: ChatWorkspaceHost,
  updated: ConversationSummary,
): void {
  host.conversationWorkspacePath = updated.workspacePath ?? null;
  host.conversationWorkspaceWriteEnabled = Boolean(updated.workspaceWriteEnabled);
  host.conversationWorkspaceApprovalMode = updated.workspaceApprovalMode ?? "auto";
  host.effectiveWorkspacePath = updated.effectiveWorkspacePath ?? null;
  host.effectiveWorkspaceWriteEnabled = Boolean(updated.effectiveWorkspaceWriteEnabled);
  host.effectiveWorkspaceApprovalMode = updated.effectiveWorkspaceApprovalMode ?? "auto";
  host.workspaceSource = updated.workspaceSource ?? null;
}

export async function syncUnsavedFolderWorkspaceState(
  host: ChatWorkspaceHost,
  folderId: string | null,
): Promise<void> {
  if (!folderId) return;
  try {
    const folders = await fetchFolders();
    if (host.activeConversationId !== null || host.activeFolderId !== folderId) return;
    if (host.conversationWorkspacePath) return;
    const folder = folders.find((f) => f.id === folderId);
    if (folder?.workspacePath) {
      host.effectiveWorkspacePath = folder.workspacePath;
      host.effectiveWorkspaceWriteEnabled = Boolean(folder.workspaceWriteEnabled);
      host.effectiveWorkspaceApprovalMode = folder.workspaceApprovalMode ?? "auto";
      host.workspaceSource = "folder";
      try {
        const res = await fetchWorkspaceFilesByPath(folder.workspacePath);
        if (
          host.activeConversationId === null &&
          host.effectiveWorkspacePath === folder.workspacePath
        ) {
          host.workspaceFiles = res.files ?? [];
        }
      } catch {
        host.workspaceFiles = [];
      }
    } else {
      host.effectiveWorkspacePath = null;
      host.effectiveWorkspaceWriteEnabled = false;
      host.effectiveWorkspaceApprovalMode = "auto";
      host.workspaceSource = null;
      host.workspaceFiles = [];
    }
  } catch {}
}

export async function refreshWorkspaceFilesState(
  host: ChatWorkspaceHost,
  convId: string | null = host.activeConversationId,
): Promise<void> {
  if (!convId) {
    if (host.conversationWorkspacePath) {
      try {
        const res = await fetchWorkspaceFilesByPath(host.conversationWorkspacePath);
        if (host.activeConversationId === null) {
          host.workspaceFiles = res.files ?? [];
          if (res.effectiveWorkspacePath) {
            host.conversationWorkspacePath = res.effectiveWorkspacePath;
            host.effectiveWorkspacePath = res.effectiveWorkspacePath;
          }
          fetchWorkspaceGitStatusByPath(
            host.effectiveWorkspacePath ?? host.conversationWorkspacePath,
          )
            .then((gs) => {
              if (host.activeConversationId === null) host.workspaceGitStatus = gs;
            })
            .catch(() => {
              host.workspaceGitStatus = null;
            });
        }
      } catch (err) {
        console.warn("[chatStore] failed to refresh unsaved workspace files:", err);
        host.workspaceFiles = [];
        host.workspaceGitStatus = null;
      }
    } else if (host.activeFolderId) {
      await syncUnsavedFolderWorkspaceState(host, host.activeFolderId);
    } else {
      host.workspaceFiles = [];
      host.workspaceGitStatus = null;
    }
    return;
  }

  try {
    const res = await fetchConversationWorkspaceFiles(convId);
    if (host.activeConversationId !== convId) return;
    host.workspaceFiles = res.files ?? [];
    host.effectiveWorkspacePath = res.effectiveWorkspacePath ?? null;
    host.effectiveWorkspaceWriteEnabled = Boolean(res.workspaceWriteEnabled);
    if (res.workspaceApprovalMode) {
      host.effectiveWorkspaceApprovalMode = res.workspaceApprovalMode;
    }
    host.workspaceSource = res.workspaceSource ?? null;
    if (host.effectiveWorkspacePath) {
      fetchConversationGitStatus(convId)
        .then((gs) => {
          if (host.activeConversationId === convId) host.workspaceGitStatus = gs;
        })
        .catch(() => {
          if (host.activeConversationId === convId) host.workspaceGitStatus = null;
        });
    } else {
      host.workspaceGitStatus = null;
    }
  } catch (err) {
    console.warn("[chatStore] failed to refresh workspace files:", err);
  }
}

export async function refreshExternalWorkspaceChangesState(
  host: ChatWorkspaceHost,
): Promise<void> {
  if (!host.effectiveWorkspacePath) return;
  await refreshWorkspaceFilesState(host, host.activeConversationId);
  if (artifactStore.isOpen && artifactStore.activeId) {
    if (artifactStore.activeId.startsWith("workspace:")) {
      const relPath = artifactStore.activeId.slice("workspace:".length);
      try {
        const preview = host.activeConversationId
          ? await fetchConversationWorkspaceFile(host.activeConversationId, relPath)
          : await fetchWorkspaceFileByPath(host.effectiveWorkspacePath, relPath);
        if (artifactStore.activeId === `workspace:${relPath}`) {
          artifactStore.code = preview.content;
        }
      } catch {}
    } else {
      await artifactStore.refreshArtifactContent(artifactStore.activeId);
    }
  }
}

export async function applyConversationWorkspaceUpdate(
  host: ChatWorkspaceHost,
  workspacePath: string | null,
  workspaceWriteEnabled: boolean = false,
  workspaceApprovalMode: WorkspaceApprovalMode = host.effectiveWorkspaceApprovalMode,
): Promise<void> {
  const cleanPath = workspacePath?.trim() || null;
  if (host.activeConversationId) {
    const updated = await updateConversation(host.activeConversationId, {
      workspacePath: cleanPath,
      workspaceWriteEnabled: cleanPath ? workspaceWriteEnabled : false,
      workspaceApprovalMode: cleanPath ? workspaceApprovalMode : "auto",
    });
    applyUpdatedWorkspaceSummary(host, updated);
    await refreshWorkspaceFilesState(host, host.activeConversationId);
    host.invalidateConversations();
  } else {
    if (cleanPath) {
      // Validate directory & fetch file index immediately even on an unsaved new chat
      const res = await fetchWorkspaceFilesByPath(cleanPath);
      const resolvedPath = res.effectiveWorkspacePath || cleanPath;
      host.conversationWorkspacePath = resolvedPath;
      host.conversationWorkspaceWriteEnabled = Boolean(workspaceWriteEnabled);
      host.conversationWorkspaceApprovalMode = workspaceApprovalMode;
      host.effectiveWorkspacePath = resolvedPath;
      host.effectiveWorkspaceWriteEnabled = Boolean(workspaceWriteEnabled);
      host.effectiveWorkspaceApprovalMode = workspaceApprovalMode;
      host.workspaceSource = "conversation";
      host.workspaceFiles = res.files ?? [];
    } else {
      host.conversationWorkspacePath = null;
      host.conversationWorkspaceWriteEnabled = false;
      host.conversationWorkspaceApprovalMode = "auto";
      host.workspaceFiles = [];
      if (host.activeFolderId) {
        await syncUnsavedFolderWorkspaceState(host, host.activeFolderId);
      } else {
        host.effectiveWorkspacePath = null;
        host.effectiveWorkspaceWriteEnabled = false;
        host.effectiveWorkspaceApprovalMode = "auto";
        host.workspaceSource = null;
      }
    }
  }
}

export async function applyConversationWorkspaceWriteUpdate(
  host: ChatWorkspaceHost,
  writeEnabled: boolean,
  approvalMode: WorkspaceApprovalMode = host.effectiveWorkspaceApprovalMode,
): Promise<void> {
  if (host.activeConversationId) {
    const patch =
      !host.conversationWorkspacePath &&
      host.workspaceSource === "folder" &&
      host.effectiveWorkspacePath
        ? {
            workspacePath: host.effectiveWorkspacePath,
            workspaceWriteEnabled: writeEnabled,
            workspaceApprovalMode: approvalMode,
          }
        : {
            workspaceWriteEnabled: writeEnabled,
            workspaceApprovalMode: approvalMode,
          };
    const updated = await updateConversation(host.activeConversationId, patch);
    applyUpdatedWorkspaceSummary(host, updated);
    host.invalidateConversations();
  } else if (host.effectiveWorkspacePath) {
    if (!host.conversationWorkspacePath) {
      host.conversationWorkspacePath = host.effectiveWorkspacePath;
      host.workspaceSource = "conversation";
    }
    host.conversationWorkspaceWriteEnabled = writeEnabled;
    host.conversationWorkspaceApprovalMode = approvalMode;
    host.effectiveWorkspaceWriteEnabled = writeEnabled;
    host.effectiveWorkspaceApprovalMode = approvalMode;
  }
}

export async function applyConversationApprovalModeUpdate(
  host: ChatWorkspaceHost,
  approvalMode: WorkspaceApprovalMode,
): Promise<void> {
  if (host.activeConversationId) {
    const patch =
      !host.conversationWorkspacePath &&
      host.workspaceSource === "folder" &&
      host.effectiveWorkspacePath
        ? {
            workspacePath: host.effectiveWorkspacePath,
            workspaceWriteEnabled: host.effectiveWorkspaceWriteEnabled,
            workspaceApprovalMode: approvalMode,
          }
        : {
            workspaceApprovalMode: approvalMode,
          };
    const updated = await updateConversation(host.activeConversationId, patch);
    applyUpdatedWorkspaceSummary(host, updated);
    host.invalidateConversations();
  } else {
    if (
      !host.conversationWorkspacePath &&
      host.workspaceSource === "folder" &&
      host.effectiveWorkspacePath
    ) {
      host.conversationWorkspacePath = host.effectiveWorkspacePath;
      host.conversationWorkspaceWriteEnabled = host.effectiveWorkspaceWriteEnabled;
      host.workspaceSource = "conversation";
    }
    host.conversationWorkspaceApprovalMode = approvalMode;
    host.effectiveWorkspaceApprovalMode = approvalMode;
  }
}

export async function revertWorkspaceCheckpointState(
  host: ChatWorkspaceHost,
  checkpointId: string,
  callId?: string | null,
): Promise<void> {
  if (!host.activeConversationId) return;
  await revertWorkspaceCheckpoint(host.activeConversationId, checkpointId);
  subagentStore.markCheckpointReverted(checkpointId, callId);
  for (const msg of host.messages) {
    if (msg.toolExecutions) {
      for (const te of msg.toolExecutions) {
        if (te.checkpointId === checkpointId || (callId && te.callId === callId)) {
          te.reverted = true;
        }
      }
    }
    if (msg.content && msg.content.includes("<tool_execution>")) {
      msg.content = msg.content.replace(
        /<tool_execution>([\s\S]*?)<\/tool_execution>/g,
        (full, jsonStr) => {
          try {
            const parsed = JSON.parse(jsonStr);
            if (parsed.checkpointId === checkpointId || (callId && parsed.callId === callId)) {
              parsed.reverted = true;
              return `<tool_execution>${JSON.stringify(parsed)}</tool_execution>`;
            }
          } catch {}
          return full;
        },
      );
    }
  }
  await refreshWorkspaceFilesState(host, host.activeConversationId);
  await artifactStore.loadConversationArtifacts(host.activeConversationId);
  if (
    artifactStore.isOpen &&
    artifactStore.activeId &&
    !artifactStore.activeId.startsWith("workspace:")
  ) {
    await artifactStore.refreshArtifactContent(artifactStore.activeId);
  }
}

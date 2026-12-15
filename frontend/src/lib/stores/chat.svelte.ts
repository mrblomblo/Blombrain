import {
  streamChatCompletion,
  fetchConversation,
  createConversation,
  uploadFile,
  deleteUpload,
  patchMessage,
  deleteMessage as apiDeleteMessage,
  deleteConversation,
  branchMessage as apiBranchMessage,
  stopChatCompletion,
  interruptChatCompletion,
  patchConversationTools,
  deleteConversationChecklistApi,
} from "../api";
import { encodeToWav } from "../audio";
import type {
  ChatMessage,
  ConversationSummary,
  AttachmentOut,
  ConversationSamplingOverrides,
  ScratchpadEntryInfo,
  ConversationChecklistInfo,
  SlashToolSelection,
  WorkspaceApprovalMode,
  WorkspaceGitStatusResponse,
  WorkspaceSource,
} from "../types";
import { artifactStore } from "./artifact.svelte";
import { sidePanelStore } from "./sidePanel.svelte";
import { subagentStore } from "./subagents.svelte";
import { settingsStore } from "./settings.svelte";
import { getRandomUUID } from "../utils/uuid";
import { reconstructEditedMessageContent } from "../utils/segmentParser";
import {
  parseThinking,
  hasUnclosedThinkTag,
  parseClosedToolExecutionsMap,
  finalizeStoppedMessageContent,
  buildHistoryForModel,
  createReconnectTokenState,
  applyReconnectMeta,
  applyReconnectDelta,
  createStreamToken,
  isStreamTokenActive,
  findReconnectTargetMessage,
  remapBranchSelectionsForUserMeta,
  remapBranchSelectionsForAssistantMeta,
  type StreamToken,
  type ReconnectTokenState,
} from "../utils/chatStreamHelpers";
import {
  isDraftEmpty,
  resolveDraftKey,
  loadDraftsFromStorage,
  saveDraftToStorage,
  removeDraftFromStorage,
  buildAutoTitleExcerpt,
  computeActivePath,
  computeDeleteMessageGraph,
  type ChatDraft,
} from "../utils/chatDraftHelpers";
import {
  createApprovalPollLoop,
  createSharedStreamCallbacks,
  runAutoNamingTask,
  type ChatStreamHost,
  type StreamBufferAdapter,
} from "./chatStreamCoordinator";
import {
  syncUnsavedFolderWorkspaceState,
  refreshWorkspaceFilesState,
  refreshExternalWorkspaceChangesState,
  applyConversationWorkspaceUpdate,
  applyConversationWorkspaceWriteUpdate,
  applyConversationApprovalModeUpdate,
  revertWorkspaceCheckpointState,
  type ChatWorkspaceHost,
} from "./chatWorkspaceHelpers";
import { clearArtifactRegistry } from "../markdown";

export type { ChatDraft };

export interface QueuedMessage {
  id: string;
  text: string;
  attachments: AttachmentOut[];
  injectedTools?: SlashToolSelection[];
  createdAt: number;
  isEditing?: boolean;
}

const EMPTY_ATTACHMENTS: AttachmentOut[] = [];
const EMPTY_SLASH_TOOLS: SlashToolSelection[] = [];
const EMPTY_QUEUED: QueuedMessage[] = [];

function makeId(): string {
  return getRandomUUID();
}

/** Registered by App.svelte once the QueryClientProvider is mounted. */
let _invalidateConversations: (() => void) | null = null;
export function registerConversationsInvalidator(fn: () => void) {
  _invalidateConversations = fn;
}

class ChatStore {
  messages = $state<ChatMessage[]>([]);
  isStreaming = $state(false);
  selectedModel = $state<string | null>(null);

  /** The conversation currently shown in the main pane. null = new, unsaved chat. */
  activeConversationId = $state<string | null>(null);
  /** Folder currently opened in the main pane (when activeConversationId is null). */
  activeFolderId = $state<string | null>(null);
  /** Title of the active conversation (kept in sync after each save). */
  activeConversationTitle = $state<string>("New conversation");

  private drafts = $state<Record<string, ChatDraft>>({});
  private queuedByChat = $state<Record<string, QueuedMessage[]>>({});
  editingQueuedSlot = $state<{
    convKey: string;
    id: string;
    index: number;
    previousDraft?: ChatDraft;
  } | null>(null);
  private uploadingCounts = $state<Record<string, number>>({});
  selectedAttachment = $state<AttachmentOut | null>(null);
  inChatSearchOpen = $state(false);
  inChatSearchFocusNonce = $state(0);
  private wasAborted = false;

  openInChatSearch() {
    this.inChatSearchOpen = true;
    this.inChatSearchFocusNonce += 1;
  }

  closeInChatSearch() {
    this.inChatSearchOpen = false;
  }

  constructor() {
    this.drafts = loadDraftsFromStorage();
  }

  private updateDraft(key: string, next: ChatDraft) {
    if (isDraftEmpty(next)) {
      if (this.drafts[key] !== undefined) {
        const copy = { ...this.drafts };
        delete copy[key];
        this.drafts = copy;
      }
      removeDraftFromStorage(key);
    } else {
      this.drafts = {
        ...this.drafts,
        [key]: next,
      };
      saveDraftToStorage(key, next);
    }
  }

  get currentDraftKey(): string {
    return resolveDraftKey(this.activeConversationId);
  }

  get draftText(): string {
    return this.drafts[this.currentDraftKey]?.text ?? "";
  }

  set draftText(value: string) {
    const key = this.currentDraftKey;
    const existing = this.drafts[key];
    if ((existing?.text ?? "") === value) return;
    this.updateDraft(key, {
      text: value,
      attachments: existing?.attachments ?? [],
      slashTools: existing?.slashTools ?? [],
    });
  }

  get pendingAttachments(): AttachmentOut[] {
    return this.drafts[this.currentDraftKey]?.attachments ?? EMPTY_ATTACHMENTS;
  }

  get draftSlashTools(): SlashToolSelection[] {
    return this.drafts[this.currentDraftKey]?.slashTools ?? EMPTY_SLASH_TOOLS;
  }

  set draftSlashTools(value: SlashToolSelection[]) {
    const key = this.currentDraftKey;
    const existing = this.drafts[key];
    this.updateDraft(key, {
      text: existing?.text ?? "",
      attachments: existing?.attachments ?? [],
      slashTools: value,
    });
  }

  get isUploadingDraft(): boolean {
    return (this.uploadingCounts[this.currentDraftKey] ?? 0) > 0;
  }

  appendDraftText(targetKey: string, textToAppend: string) {
    const trimmed = textToAppend.trim();
    if (!trimmed) return;
    const existing = this.drafts[targetKey];
    const current = existing?.text ?? "";
    const nextText = (current ? current.trimEnd() + " " : "") + trimmed;
    this.updateDraft(targetKey, {
      text: nextText,
      attachments: existing?.attachments ?? [],
      slashTools: existing?.slashTools ?? [],
    });
  }

  clearDraft(convId?: string | null) {
    const key = resolveDraftKey(this.activeConversationId, convId);
    if (this.drafts[key] !== undefined) {
      const copy = { ...this.drafts };
      delete copy[key];
      this.drafts = copy;
    }
    removeDraftFromStorage(key);
  }

  get queuedMessages(): QueuedMessage[] {
    return this.queuedByChat[this.currentDraftKey] ?? EMPTY_QUEUED;
  }

  get activeEditingQueuedItem(): { id: string; index: number } | null {
    const slot = this.editingQueuedSlot;
    if (!slot || slot.convKey !== this.currentDraftKey) return null;
    const list = this.queuedByChat[slot.convKey] ?? [];
    const currentIdx = list.findIndex((m) => m.id === slot.id);
    if (currentIdx === -1) return null;
    return { id: slot.id, index: currentIdx };
  }

  enqueueMessage(content: string, injectedTools?: SlashToolSelection[]) {
    const trimmed = content.trim();
    const key = this.currentDraftKey;
    const currentAttachments = this.pendingAttachments;
    if (!trimmed && currentAttachments.length === 0) return;

    const editingSlot =
      this.editingQueuedSlot?.convKey === key ? this.editingQueuedSlot : null;

    if (editingSlot) {
      const list = this.queuedByChat[key] ?? [];
      const idx = list.findIndex((m) => m.id === editingSlot.id);
      if (idx !== -1) {
        const updatedList = [...list];
        updatedList[idx] = {
          ...updatedList[idx],
          text: trimmed,
          attachments: [...currentAttachments],
          injectedTools:
            injectedTools && injectedTools.length > 0
              ? [...injectedTools]
              : undefined,
          isEditing: false,
        };
        this.queuedByChat = {
          ...this.queuedByChat,
          [key]: updatedList,
        };
        this.editingQueuedSlot = null;
        if (editingSlot.previousDraft) {
          this.updateDraft(key, editingSlot.previousDraft);
        } else {
          this.clearDraft(key);
        }
        if (!this.isStreaming && idx === 0 && !this.wasAborted) {
          this.flushNextQueued(key);
        }
        return;
      }
      this.editingQueuedSlot = null;
    }

    const item: QueuedMessage = {
      id: makeId(),
      text: trimmed,
      attachments: [...currentAttachments],
      injectedTools: injectedTools && injectedTools.length > 0 ? [...injectedTools] : undefined,
      createdAt: Date.now(),
    };
    this.clearDraft(key);
    this.queuedByChat = {
      ...this.queuedByChat,
      [key]: [...(this.queuedByChat[key] ?? []), item],
    };
  }

  async removeQueuedMessage(id: string) {
    const key = this.currentDraftKey;
    const existing = this.queuedByChat[key] ?? [];
    const target = existing.find((m) => m.id === id);
    const next = existing.filter((m) => m.id !== id);
    const copy = { ...this.queuedByChat };
    if (next.length === 0) delete copy[key];
    else copy[key] = next;
    this.queuedByChat = copy;

    if (this.editingQueuedSlot?.convKey === key && this.editingQueuedSlot.id === id) {
      const prevDraft = this.editingQueuedSlot.previousDraft;
      this.editingQueuedSlot = null;
      if (prevDraft) {
        this.updateDraft(key, prevDraft);
      } else {
        this.clearDraft(key);
      }
    }

    if (target?.attachments) {
      for (const att of target.attachments) {
        try {
          await deleteUpload(att.id);
        } catch { }
      }
    }
  }

  editQueuedMessage(id: string) {
    const key = this.currentDraftKey;
    const existing = this.queuedByChat[key] ?? [];
    const targetIdx = existing.findIndex((m) => m.id === id);
    if (targetIdx === -1) return;
    const target = existing[targetIdx];

    // If already editing another item in the same chat, revert its isEditing flag first
    let previousDraft =
      this.editingQueuedSlot?.convKey === key
        ? this.editingQueuedSlot.previousDraft
        : undefined;
    if (!this.editingQueuedSlot || this.editingQueuedSlot.convKey !== key) {
      const cur = this.drafts[key];
      if (cur && !isDraftEmpty(cur)) {
        previousDraft = {
          text: cur.text,
          attachments: [...cur.attachments],
          slashTools: [...cur.slashTools],
        };
      }
    }

    const updatedList = existing.map((m) => ({
      ...m,
      isEditing: m.id === id,
    }));
    this.queuedByChat = {
      ...this.queuedByChat,
      [key]: updatedList,
    };
    this.editingQueuedSlot = {
      convKey: key,
      id,
      index: targetIdx,
      previousDraft,
    };

    this.updateDraft(key, {
      text: target.text,
      attachments: [...target.attachments],
      slashTools: target.injectedTools ? [...target.injectedTools] : [],
    });
  }

  cancelEditQueuedMessage() {
    const slot = this.editingQueuedSlot;
    if (!slot) return;
    const key = slot.convKey;
    const existing = this.queuedByChat[key];
    if (existing) {
      this.queuedByChat = {
        ...this.queuedByChat,
        [key]: existing.map((m) =>
          m.id === slot.id ? { ...m, isEditing: false } : m,
        ),
      };
    }
    this.editingQueuedSlot = null;
    if (slot.previousDraft) {
      this.updateDraft(key, slot.previousDraft);
    } else {
      this.clearDraft(key);
    }
  }

  clearQueuedMessages(convId?: string | null) {
    const key = resolveDraftKey(this.activeConversationId, convId);
    if (this.queuedByChat[key] !== undefined) {
      const copy = { ...this.queuedByChat };
      delete copy[key];
      this.queuedByChat = copy;
    }
    if (this.editingQueuedSlot?.convKey === key) {
      this.editingQueuedSlot = null;
    }
  }

  private flushNextQueued(convKey: string) {
    if (this.isStreaming || this.wasAborted) return;
    if (this.currentDraftKey !== convKey) return;
    const list = this.queuedByChat[convKey];
    if (!list || list.length === 0) return;
    if (list[0].isEditing) return;

    const [nextItem, ...rest] = list;
    const copy = { ...this.queuedByChat };
    if (rest.length === 0) delete copy[convKey];
    else copy[convKey] = rest;
    this.queuedByChat = copy;

    void this.dispatchMessage(nextItem.text, nextItem.attachments, nextItem.injectedTools);
  }

  /** MCP server IDs currently excluded for this conversation. */
  conversationExcludedMcps = $state<string[]>([]);
  /** Skill IDs currently excluded for this conversation. */
  conversationExcludedSkills = $state<string[]>([]);
  /** Tool/Skill names explicitly pinned/forced by the user for routing. */
  conversationForcedTools = $state<string[]>([]);
  /** Whether tool/skill injection is enabled for this conversation. */
  conversationToolsEnabled = $state<boolean>(true);
  /** Per-conversation memory override (null = inherit global setting). */
  conversationMemoryEnabled = $state<boolean | null>(null);
  /** Per-conversation system prompt override/addition. */
  conversationSystemPromptOverride = $state<string | null>(null);
  /** Per-conversation sampling overrides. */
  conversationSamplingOverrides = $state<ConversationSamplingOverrides | null>(null);
  /** Ephemeral conversation scratchpad entries. */
  scratchpadEntries = $state<ScratchpadEntryInfo[]>([]);
  /** Active structured task checklist for this conversation. */
  checklist = $state<ConversationChecklistInfo | null>(null);
  /** Folder ID of the active conversation (if filed). */
  conversationFolderId = $state<string | null>(null);
  /** Conversation's own attached workspace directory path (null if none or inheriting from folder). */
  conversationWorkspacePath = $state<string | null>(null);
  /** Whether write tools are enabled on the conversation's own workspace. */
  conversationWorkspaceWriteEnabled = $state<boolean>(false);
  /** Approval mode ("auto" | "ask") for write tools on the conversation's own workspace. */
  conversationWorkspaceApprovalMode = $state<WorkspaceApprovalMode>("auto");
  /** Effective workspace path for this conversation (own override or inherited from folder). */
  effectiveWorkspacePath = $state<string | null>(null);
  /** Effective write access flag for this conversation's workspace. */
  effectiveWorkspaceWriteEnabled = $state<boolean>(false);
  /** Effective write approval mode ("auto" | "ask") for this conversation's workspace. */
  effectiveWorkspaceApprovalMode = $state<WorkspaceApprovalMode>("auto");
  /** Source of the effective workspace ("conversation" | "folder" | null). */
  workspaceSource = $state<WorkspaceSource>(null);
  /** Filtered relative file paths inside the effective workspace for @ autocomplete. */
  workspaceFiles = $state<string[]>([]);
  /** Git status for the effective workspace (null if none or not a git repository). */
  workspaceGitStatus = $state<WorkspaceGitStatusResponse | null>(null);

  /** Maps parentId ("ROOT" for root messages) to the selected child message ID */
  branchSelections = $state<Record<string, string>>({});

  private abortController: AbortController | null = null;
  private streamingConvId: string | null = null;
  private streamingAssistantId: string | null = null;
  private activeStreamToken: StreamToken | null = null;
  private conversationLoadSeq = 0;
  private autoNameController: AbortController | null = null;
  private submittedApprovalCallIds = new Set<string>();

  private loadBranchSelections(convId: string) {
    try {
      const stored = localStorage.getItem(`blombrain_branches_${convId}`);
      if (stored) {
        this.branchSelections = JSON.parse(stored);
        return;
      }
    } catch (e) { }
    this.branchSelections = {};
  }

  private saveBranchSelections() {
    if (!this.activeConversationId) return;
    try {
      localStorage.setItem(
        `blombrain_branches_${this.activeConversationId}`,
        JSON.stringify(this.branchSelections),
      );
    } catch (e) { }
  }

  setBranchSelection(parentId: string | null, childId: string) {
    const pKey = parentId ?? "ROOT";
    this.branchSelections = {
      ...this.branchSelections,
      [pKey]: childId,
    };
    this.saveBranchSelections();
  }

  /**
   * Returns the list of messages forming the active conversation path
   * by walking from root to leaf according to branchSelections.
   */
  get activePath(): ChatMessage[] {
    return computeActivePath(this.messages, this.branchSelections);
  }

  setModel(modelId: string) {
    this.selectedModel = modelId;
  }

  async addAttachment(
    file: File,
    targetKey: string = this.currentDraftKey,
    targetConvId: string | null = this.activeConversationId,
  ) {
    this.uploadingCounts = {
      ...this.uploadingCounts,
      [targetKey]: (this.uploadingCounts[targetKey] ?? 0) + 1,
    };
    try {
      let fileToUpload = file;
      if (file.type.startsWith("audio/")) {
        fileToUpload = await encodeToWav(file);
      }
      const attachment = await uploadFile(fileToUpload, targetConvId);
      const existing = this.drafts[targetKey];
      this.updateDraft(targetKey, {
        text: existing?.text ?? "",
        attachments: [...(existing?.attachments ?? []), attachment],
        slashTools: existing?.slashTools ?? [],
      });
    } finally {
      const nextCount = Math.max(0, (this.uploadingCounts[targetKey] ?? 1) - 1);
      const nextCounts = { ...this.uploadingCounts };
      if (nextCount === 0) {
        delete nextCounts[targetKey];
      } else {
        nextCounts[targetKey] = nextCount;
      }
      this.uploadingCounts = nextCounts;
    }
  }

  async removeAttachment(id: string, targetKey: string = this.currentDraftKey) {
    const existing = this.drafts[targetKey];
    if (existing) {
      this.updateDraft(targetKey, {
        text: existing.text,
        attachments: existing.attachments.filter((a) => a.id !== id),
        slashTools: existing.slashTools,
      });
    }
    try {
      await deleteUpload(id);
    } catch (e) {
      console.warn("Failed to delete upload from backend", e);
    }
  }

  /** Load a persisted conversation into the main pane. */
  async loadConversation(summary: ConversationSummary) {
    if (this.isStreaming) return;
    const loadSeq = ++this.conversationLoadSeq;
    try {
      const detail = await fetchConversation(summary.id);
      if (loadSeq !== this.conversationLoadSeq || this.isStreaming) return;
      this.messages = detail.messages.map((m) => {
        if (m.role === "assistant" && m.content) {
          const parsed = parseThinking(m.content);
          return {
            id: m.id,
            parentId: m.parentId ?? null,
            role: m.role,
            content: m.content,
            thinkingContent: parsed.thinkingContent,
            thinkingDone: parsed.thinkingDone,
            thinkingTimeMs: m.stats?.thinkingTimeMs,
            stats: m.stats,
            model: m.model,
            error: m.error,
            createdAt: m.createdAt,
            attachments: m.attachments,
            streaming: m.streaming,
          };
        }
        return {
          id: m.id,
          parentId: m.parentId ?? null,
          role: m.role,
          content: m.content,
          error: m.error,
          model: m.model,
          createdAt: m.createdAt,
          attachments: m.attachments,
          streaming: m.streaming,
        };
      });

      this.activeConversationId = detail.id;
      this.activeFolderId = null;
      this.activeConversationTitle = detail.title;
      this.selectedAttachment = null;
      this.inChatSearchOpen = false;
      this.conversationExcludedMcps = detail.excludedMcps ?? [];
      this.conversationExcludedSkills = detail.excludedSkills ?? [];
      this.conversationForcedTools = [];
      this.conversationToolsEnabled = detail.toolsEnabled !== undefined ? detail.toolsEnabled : true;
      this.conversationMemoryEnabled = detail.memoryEnabled ?? null;
      this.conversationSystemPromptOverride = detail.systemPromptOverride ?? null;
      this.conversationSamplingOverrides = detail.samplingOverrides ?? null;
      this.scratchpadEntries = detail.scratchpad ?? [];
      this.checklist = detail.checklist ?? null;
      this.conversationFolderId = detail.folderId ?? null;
      this.conversationWorkspacePath = detail.workspacePath ?? null;
      this.conversationWorkspaceWriteEnabled = Boolean(detail.workspaceWriteEnabled);
      this.conversationWorkspaceApprovalMode = detail.workspaceApprovalMode ?? "auto";
      this.effectiveWorkspacePath = detail.effectiveWorkspacePath ?? null;
      this.effectiveWorkspaceWriteEnabled = Boolean(detail.effectiveWorkspaceWriteEnabled);
      this.effectiveWorkspaceApprovalMode = detail.effectiveWorkspaceApprovalMode ?? "auto";
      this.workspaceSource = detail.workspaceSource ?? null;
      this.workspaceFiles = [];
      this.workspaceGitStatus = null;
      void this.refreshWorkspaceFiles(detail.id);
      if (detail.model) this.selectedModel = detail.model;
      this.loadBranchSelections(detail.id);
      sidePanelStore.resetForConversationSwitch();
      artifactStore.loadConversationArtifacts(detail.id);
      subagentStore.setConversationRuns(detail.id, detail.subagents ?? []);

      // Check if this conversation is actively generating on the backend
      const reconnectTarget = findReconnectTargetMessage(this.messages, detail);
      if (detail.isGenerating || reconnectTarget) {
        subagentStore.attachRunningStreams();
      }
      if (reconnectTarget) {
        await this.reconnectAssistantResponse(reconnectTarget);
      }
    } catch (err) {
      if (loadSeq === this.conversationLoadSeq) {
        console.error("[chatStore] failed to load conversation:", err);
      }
    }
  }

  /** Start a fresh, empty chat (optionally scoped inside a folder). */
  newConversation(folderId: string | null = null) {
    if (this.isStreaming) return;
    this.conversationLoadSeq += 1;
    this.messages = [];
    this.activeConversationId = null;
    this.activeFolderId = folderId;
    this.activeConversationTitle = "New conversation";
    this.selectedAttachment = null;
    this.inChatSearchOpen = false;
    this.branchSelections = {};
    this.selectedModel = null;
    this.conversationExcludedMcps = [];
    this.conversationExcludedSkills = [];
    this.conversationForcedTools = [];
    this.conversationToolsEnabled = true;
    this.conversationMemoryEnabled = null;
    this.conversationSystemPromptOverride = null;
    this.conversationSamplingOverrides = null;
    this.scratchpadEntries = [];
    this.checklist = null;
    this.conversationFolderId = folderId;
    this.conversationWorkspacePath = null;
    this.conversationWorkspaceWriteEnabled = false;
    this.conversationWorkspaceApprovalMode = "auto";
    this.effectiveWorkspacePath = null;
    this.effectiveWorkspaceWriteEnabled = false;
    this.effectiveWorkspaceApprovalMode = "auto";
    this.workspaceSource = null;
    this.workspaceFiles = [];
    this.workspaceGitStatus = null;
    this.activeStreamToken = null;
    this.streamingConvId = null;
    this.streamingAssistantId = null;
    sidePanelStore.resetForConversationSwitch();
    artifactStore.loadConversationArtifacts(null);
    subagentStore.setConversationRuns(null, []);
    if (folderId) {
      void this.syncUnsavedFolderWorkspace(folderId);
    }
  }

  private workspaceHost(): ChatWorkspaceHost {
    const store = this;
    return {
      get activeConversationId() {
        return store.activeConversationId;
      },
      get activeFolderId() {
        return store.activeFolderId;
      },
      get conversationWorkspacePath() {
        return store.conversationWorkspacePath;
      },
      set conversationWorkspacePath(v) {
        store.conversationWorkspacePath = v;
      },
      get conversationWorkspaceWriteEnabled() {
        return store.conversationWorkspaceWriteEnabled;
      },
      set conversationWorkspaceWriteEnabled(v) {
        store.conversationWorkspaceWriteEnabled = v;
      },
      get conversationWorkspaceApprovalMode() {
        return store.conversationWorkspaceApprovalMode;
      },
      set conversationWorkspaceApprovalMode(v) {
        store.conversationWorkspaceApprovalMode = v;
      },
      get effectiveWorkspacePath() {
        return store.effectiveWorkspacePath;
      },
      set effectiveWorkspacePath(v) {
        store.effectiveWorkspacePath = v;
      },
      get effectiveWorkspaceWriteEnabled() {
        return store.effectiveWorkspaceWriteEnabled;
      },
      set effectiveWorkspaceWriteEnabled(v) {
        store.effectiveWorkspaceWriteEnabled = v;
      },
      get effectiveWorkspaceApprovalMode() {
        return store.effectiveWorkspaceApprovalMode;
      },
      set effectiveWorkspaceApprovalMode(v) {
        store.effectiveWorkspaceApprovalMode = v;
      },
      get workspaceSource() {
        return store.workspaceSource;
      },
      set workspaceSource(v) {
        store.workspaceSource = v;
      },
      get workspaceFiles() {
        return store.workspaceFiles;
      },
      set workspaceFiles(v) {
        store.workspaceFiles = v;
      },
      get workspaceGitStatus() {
        return store.workspaceGitStatus;
      },
      set workspaceGitStatus(v) {
        store.workspaceGitStatus = v;
      },
      get messages() {
        return store.messages;
      },
      invalidateConversations: () => {
        _invalidateConversations?.();
      },
    };
  }

  async syncUnsavedFolderWorkspace(folderId: string | null) {
    await syncUnsavedFolderWorkspaceState(this.workspaceHost(), folderId);
  }

  async refreshWorkspaceFiles(convId: string | null = this.activeConversationId) {
    await refreshWorkspaceFilesState(this.workspaceHost(), convId);
  }

  /** Called on window focus / visibility return to pick up external workspace edits cleanly. */
  async refreshExternalWorkspaceChanges() {
    await refreshExternalWorkspaceChangesState(this.workspaceHost());
  }

  async setConversationWorkspace(
    workspacePath: string | null,
    workspaceWriteEnabled: boolean = false,
    workspaceApprovalMode: WorkspaceApprovalMode = this.effectiveWorkspaceApprovalMode,
  ) {
    await applyConversationWorkspaceUpdate(
      this.workspaceHost(),
      workspacePath,
      workspaceWriteEnabled,
      workspaceApprovalMode,
    );
  }

  async setConversationWorkspaceWriteEnabled(
    writeEnabled: boolean,
    approvalMode: WorkspaceApprovalMode = this.effectiveWorkspaceApprovalMode,
  ) {
    await applyConversationWorkspaceWriteUpdate(
      this.workspaceHost(),
      writeEnabled,
      approvalMode,
    );
  }

  async setConversationApprovalMode(approvalMode: WorkspaceApprovalMode) {
    await applyConversationApprovalModeUpdate(this.workspaceHost(), approvalMode);
  }

  markToolApprovalSubmitted(
    callId: string,
    approved: boolean,
    options?: { allowNetwork?: boolean; editedCommand?: string },
  ) {
    this.submittedApprovalCallIds.add(callId);
    subagentStore.markToolApprovalSubmitted(callId, approved, options);
    for (const msg of this.messages) {
      if (!msg.toolExecutions) continue;
      const idx = msg.toolExecutions.findIndex((t) => t.callId === callId);
      if (idx === -1) continue;
      const prev = msg.toolExecutions[idx];
      if (prev.status !== "awaiting_approval") continue;
      const next = [...msg.toolExecutions];
      next[idx] = {
        ...prev,
        status: "executing",
        message: approved
          ? prev.commandPreview !== undefined
            ? `Running (${prev.sandboxKind || "sandbox"})...`
            : "Approved, applying..."
          : "Rejected, finishing...",
        ...(options?.allowNetwork !== undefined ? { allowNetwork: options.allowNetwork } : {}),
        ...(approved && options?.editedCommand
          ? {
              commandPreview: options.editedCommand,
              ...(prev.commandPreview && options.editedCommand !== prev.commandPreview
                ? { originalCommand: prev.commandPreview, commandEdited: true }
                : {}),
            }
          : {}),
      };
      msg.toolExecutions = next;
    }
  }

  async revertCheckpoint(checkpointId: string, callId?: string | null) {
    await revertWorkspaceCheckpointState(this.workspaceHost(), checkpointId, callId);
  }

  openFolder(folderId: string) {
    this.newConversation(folderId);
  }

  async setConversationMemoryEnabled(enabled: boolean | null) {
    this.conversationMemoryEnabled = enabled;
    if (this.activeConversationId) {
      try {
        await patchConversationTools(this.activeConversationId, { memoryEnabled: enabled });
      } catch (err) {
        console.warn("[chatStore] failed to persist memoryEnabled:", err);
      }
    }
  }

  async updateSessionOverrides(patch: {
    systemPromptOverride?: string | null;
    samplingOverrides?: ConversationSamplingOverrides | null;
  }) {
    if (patch.systemPromptOverride !== undefined) {
      this.conversationSystemPromptOverride = patch.systemPromptOverride;
    }
    if (patch.samplingOverrides !== undefined) {
      this.conversationSamplingOverrides = patch.samplingOverrides;
    }
    if (this.activeConversationId) {
      try {
        await patchConversationTools(this.activeConversationId, patch);
      } catch (err) {
        console.warn("[chatStore] failed to persist session overrides:", err);
      }
    }
  }

  /**
   * Toggle tool & skill injection on/off for this conversation.
   * Preserves specific MCP and skill exclusions when toggled.
   */
  async toggleToolsEnabled() {
    this.conversationToolsEnabled = !this.conversationToolsEnabled;
    if (this.activeConversationId) {
      try {
        await patchConversationTools(this.activeConversationId, { toolsEnabled: this.conversationToolsEnabled });
      } catch (err) {
        console.warn("[chatStore] failed to persist toolsEnabled:", err);
      }
    }
  }

  /**
   * Toggle a specific MCP server ID in/out of the per-conversation exclusion list.
   * Persists immediately if a conversation exists.
   */
  async toggleExcludedMcp(mcpId: string) {
    const next = this.conversationExcludedMcps.includes(mcpId)
      ? this.conversationExcludedMcps.filter((id) => id !== mcpId)
      : [...this.conversationExcludedMcps, mcpId];
    this.conversationExcludedMcps = next;
    if (this.activeConversationId) {
      try {
        await patchConversationTools(this.activeConversationId, { excludedMcps: next });
      } catch (err) {
        console.warn("[chatStore] failed to persist excludedMcps:", err);
      }
    }
  }

  /**
   * Toggle a specific skill ID in/out of the per-conversation exclusion list.
   * Persists immediately if a conversation exists.
   */
  async toggleExcludedSkill(skillId: string) {
    const next = this.conversationExcludedSkills.includes(skillId)
      ? this.conversationExcludedSkills.filter((id) => id !== skillId)
      : [...this.conversationExcludedSkills, skillId];
    this.conversationExcludedSkills = next;
    if (this.activeConversationId) {
      try {
        await patchConversationTools(this.activeConversationId, { excludedSkills: next });
      } catch (err) {
        console.warn("[chatStore] failed to persist excludedSkills:", err);
      }
    }
  }

  /**
   * Toggle a specific tool or skill name in/out of the forced/pinned tools list for routing.
   */
  toggleForcedTool(toolOrSkillName: string) {
    this.conversationForcedTools = this.conversationForcedTools.includes(toolOrSkillName)
      ? this.conversationForcedTools.filter((n) => n !== toolOrSkillName)
      : [...this.conversationForcedTools, toolOrSkillName];
  }

  /** Edit a message content in place (Save option) */
  async editMessage(msgId: string, newContent: string, attachmentIds?: string[]) {
    if (this.isStreaming || !this.activeConversationId) return;
    const convId = this.activeConversationId;
    const msg = this.messages.find((m) => m.id === msgId);
    if (!msg) return;

    const prevContent = msg.content;
    const prevThinkingContent = msg.thinkingContent;
    const prevThinkingDone = msg.thinkingDone;
    const prevAttachments = msg.attachments;

    const contentToSave =
      msg.role === "assistant"
        ? reconstructEditedMessageContent(msg.content, newContent, msg.thinkingContent)
        : newContent;

    msg.content = contentToSave;
    if (msg.role === "assistant") {
      const parsed = parseThinking(contentToSave);
      msg.thinkingContent = parsed.thinkingContent;
      msg.thinkingDone = parsed.thinkingDone;
    }

    try {
      const updated = await patchMessage(convId, msgId, contentToSave, attachmentIds);
      if (this.activeConversationId !== convId) return;
      msg.attachments = updated.attachments;
    } catch (err) {
      msg.content = prevContent;
      msg.thinkingContent = prevThinkingContent;
      msg.thinkingDone = prevThinkingDone;
      msg.attachments = prevAttachments;
      console.error("[chatStore] failed to edit message:", err);
    }
  }

  /** Delete a message and reconnect the remaining conversation. */
  async deleteMessage(msgId: string) {
    if (this.isStreaming || !this.activeConversationId) return;
    const convId = this.activeConversationId;
    const target = this.messages.find((m) => m.id === msgId);
    if (!target) return;

    // Snapshot active continuation survivor before deleting/reparenting
    const priorActivePath = this.activePath;

    try {
      await apiDeleteMessage(convId, msgId);
    } catch (err) {
      console.error("[chatStore] backend delete message call failed, preserving local state:", err);
      return;
    }

    if (this.activeConversationId !== convId || this.isStreaming) return;

    try {
      const nextGraph = computeDeleteMessageGraph({
        messages: this.messages,
        branchSelections: this.branchSelections,
        targetMsgId: msgId,
        priorActivePath,
      });
      if (!nextGraph) return;

      this.messages = nextGraph.messages;
      this.branchSelections = nextGraph.branchSelections;
      this.saveBranchSelections();

      if (this.messages.length === 0) {
        try {
          await deleteConversation(convId);
        } catch (e) {
          // Ignore if already deleted by backend
        }
        this.clearDraft(convId);
        this.clearQueuedMessages(convId);
        this.newConversation();
      }

      _invalidateConversations?.();
    } catch (err) {
      console.error("[chatStore] failed to process local message deletion:", err);
    }
  }

  /** Send an edited user message by creating a branch */
  async sendEditedBranch(userMsgId: string, newContent: string, attachmentIds?: string[]) {
    if (this.isStreaming || !this.activeConversationId) return;
    const targetUserMsg = this.messages.find((m) => m.id === userMsgId);
    if (!targetUserMsg) return;

    try {
      const newBranchUserMsg = await apiBranchMessage(this.activeConversationId, userMsgId, newContent, attachmentIds);
      const newMsgObj: ChatMessage = {
        id: newBranchUserMsg.id,
        parentId: newBranchUserMsg.parentId,
        role: "user",
        content: newBranchUserMsg.content,
        createdAt: newBranchUserMsg.createdAt,
        attachments: newBranchUserMsg.attachments,
      };
      this.messages.push(newMsgObj);
      this.setBranchSelection(newBranchUserMsg.parentId ?? null, newBranchUserMsg.id);

      const branchAttachmentIds = newBranchUserMsg.attachments?.map((a) => a.id) ?? attachmentIds;
      await this.triggerAssistantResponse(newMsgObj, branchAttachmentIds);
    } catch (err) {
      console.error("[chatStore] failed to branch message:", err);
    }
  }

  /** Regenerate an assistant response (optionally using a specific model override) */
  async regenerate(assistantMsgId: string, modelOverride?: string) {
    if (this.isStreaming || !this.activeConversationId) return;
    const asstMsg = this.messages.find((m) => m.id === assistantMsgId);
    if (!asstMsg || asstMsg.role !== "assistant") return;

    const userParentMsg = this.messages.find((m) => m.id === asstMsg.parentId);
    if (!userParentMsg) return;

    if (modelOverride) {
      this.setModel(modelOverride);
    }
    const attachmentIds = userParentMsg.attachments?.map((a) => a.id);
    await this.triggerAssistantResponse(userParentMsg, attachmentIds);
  }

  async continueResponse(assistantMsgId?: string) {
    if (this.isStreaming) return;
    if (!this.activeConversationId) return;

    const currentActivePath = this.activePath;
    const targetMsg = assistantMsgId
      ? currentActivePath.find((m) => m.id === assistantMsgId) ??
        this.messages.find((m) => m.id === assistantMsgId)
      : currentActivePath[currentActivePath.length - 1];
    if (!targetMsg || targetMsg.role !== "assistant") return;

    if (targetMsg.streaming) return;

    await this.triggerAssistantResponse(targetMsg, undefined, { isContinue: true });
  }

  async send(content: string, injectedTools?: SlashToolSelection[]) {
    const trimmed = content.trim();
    const draftKey = this.currentDraftKey;
    const currentAttachments = this.pendingAttachments;
    if (!trimmed && currentAttachments.length === 0) return;
    if (this.isStreaming) return;

    if (!this.selectedModel) {
      this.messages.push({
        id: makeId(),
        role: "assistant",
        content: "",
        error: "No model selected. Pick a backend + model above first.",
      });
      return;
    }

    const userAttachments = [...currentAttachments];
    this.clearDraft(draftKey);
    await this.dispatchMessage(trimmed, userAttachments, injectedTools);
  }

  private async dispatchMessage(
    trimmed: string,
    userAttachments: AttachmentOut[],
    injectedTools?: SlashToolSelection[],
  ) {
    if (!this.selectedModel) return;
    this.conversationLoadSeq += 1;
    const attachmentIds = userAttachments.map((a) => a.id);

    // Find current active leaf to set as parentId for the new user message
    const currentActivePath = this.activePath;
    const lastActiveMsg = currentActivePath.length > 0 ? currentActivePath[currentActivePath.length - 1] : undefined;
    const parentId = lastActiveMsg ? lastActiveMsg.id : null;

    const userMessageId = makeId();
    const userMessage: ChatMessage = {
      id: userMessageId,
      parentId,
      role: "user",
      content: trimmed,
      createdAt: Date.now(),
      attachments: userAttachments.length > 0 ? userAttachments : undefined,
    };

    this.messages.push(userMessage);
    this.setBranchSelection(parentId, userMessageId);

    // Create conversation on backend first if needed
    let newConvId: string | null = null;
    let isNewConv = false;

    if (!this.activeConversationId) {
      isNewConv = true;
      try {
        const excerpt = buildAutoTitleExcerpt(trimmed);
        const targetFolderId = this.activeFolderId;
        const conv = await createConversation({
          title: excerpt,
          model: this.selectedModel ?? undefined,
          toolsEnabled: this.conversationToolsEnabled,
          folderId: targetFolderId ?? undefined,
          workspacePath: this.conversationWorkspacePath ?? undefined,
          workspaceWriteEnabled: this.conversationWorkspaceWriteEnabled,
          workspaceApprovalMode: this.conversationWorkspaceApprovalMode,
        });
        this.activeConversationId = conv.id;
        this.activeFolderId = null;
        this.conversationFolderId = conv.folderId ?? null;
        this.conversationWorkspacePath = conv.workspacePath ?? null;
        this.conversationWorkspaceWriteEnabled = Boolean(conv.workspaceWriteEnabled);
        this.conversationWorkspaceApprovalMode = conv.workspaceApprovalMode ?? "auto";
        this.effectiveWorkspacePath = conv.effectiveWorkspacePath ?? null;
        this.effectiveWorkspaceWriteEnabled = Boolean(conv.effectiveWorkspaceWriteEnabled);
        this.effectiveWorkspaceApprovalMode = conv.effectiveWorkspaceApprovalMode ?? "auto";
        this.workspaceSource = conv.workspaceSource ?? null;
        void this.refreshWorkspaceFiles(conv.id);
        newConvId = conv.id;
        this.activeConversationTitle = conv.title;
        _invalidateConversations?.();

        // Persist any pending per-conversation exclusions or session overrides for the new conversation
        const hasPendingExclusions =
          this.conversationExcludedMcps.length > 0 || this.conversationExcludedSkills.length > 0;
        const hasPendingOverrides = Boolean(
          this.conversationSystemPromptOverride ||
            this.conversationSamplingOverrides?.temperature != null ||
            this.conversationSamplingOverrides?.maxTokens != null ||
            this.conversationSamplingOverrides?.reasoningEffort,
        );
        if (hasPendingExclusions || hasPendingOverrides) {
          try {
            await patchConversationTools(conv.id, {
              ...(hasPendingExclusions
                ? {
                    excludedMcps: this.conversationExcludedMcps,
                    excludedSkills: this.conversationExcludedSkills,
                  }
                : {}),
              ...(this.conversationSystemPromptOverride
                ? { systemPromptOverride: this.conversationSystemPromptOverride }
                : {}),
              ...(this.conversationSamplingOverrides
                ? { samplingOverrides: this.conversationSamplingOverrides }
                : {}),
            });
          } catch { }
        }
      } catch (err) {
        console.error("[chatStore] Failed to pre-create conversation:", err);
      }
    }

    // Start assistant response FIRST so the main chat completion starts streaming immediately
    const assistantPromise = this.triggerAssistantResponse(userMessage, attachmentIds, {
      injectedTools,
    });

    if (isNewConv && newConvId && this.selectedModel) {
      this.triggerAutoNaming(newConvId, trimmed, this.selectedModel);
    }

    await assistantPromise;
  }

  private triggerAutoNaming(conversationId: string, userContent: string, activeModelId: string) {
    this.autoNameController = runAutoNamingTask({
      conversationId,
      userContent,
      activeModelId,
      autoNameMode: settingsStore.autoNameMode,
      autoNameModel: settingsStore.autoNameModel,
      previousController: this.autoNameController,
      isStreaming: () => this.isStreaming,
      onTitleApplied: (convId, title) => {
        if (this.activeConversationId === convId) {
          this.activeConversationTitle = title;
        }
        _invalidateConversations?.();
      },
    });
  }

  private applyStreamMeta(
    meta: {
      conversationId: string;
      title: string;
      isNew: boolean;
      userMessageId: string;
      assistantMessageId: string;
      isReconnect?: boolean;
      stats?: import("../types").ResponseStats;
    },
    ids: { currentUserId: string; currentAsstId: string },
  ) {
    if (meta.conversationId) {
      subagentStore.bindConversationId(meta.conversationId);
    }

    // Update user message ID in reactive state array if it changed
    const uMsg = this.messages.find((m) => m.id === ids.currentUserId);
    if (uMsg && uMsg.id !== meta.userMessageId) {
      const oldUserId = ids.currentUserId;
      uMsg.id = meta.userMessageId;
      ids.currentUserId = meta.userMessageId;

      this.branchSelections = remapBranchSelectionsForUserMeta(
        this.branchSelections,
        oldUserId,
        meta.userMessageId,
        uMsg.parentId,
      );

      // Update parentId references on children (e.g. assistant)
      for (const m of this.messages) {
        if ((m.parentId ?? null) === oldUserId) {
          m.parentId = meta.userMessageId;
        }
      }
    }

    // Update assistant message ID in reactive state array if it changed
    const aMsg = this.messages.find((m) => m.id === ids.currentAsstId);
    if (aMsg) {
      const oldAsstId = ids.currentAsstId;
      if (aMsg.id !== meta.assistantMessageId) {
        aMsg.id = meta.assistantMessageId;
        ids.currentAsstId = meta.assistantMessageId;
        this.streamingAssistantId = meta.assistantMessageId;
        this.branchSelections = remapBranchSelectionsForAssistantMeta(
          this.branchSelections,
          oldAsstId,
          meta.assistantMessageId,
          aMsg.parentId,
        );
      }
      if (meta.stats) aMsg.stats = meta.stats;
    }

    this.activeConversationId = meta.conversationId;
    if (
      !meta.isReconnect ||
      (meta.title && meta.title !== "Chat") ||
      this.activeConversationTitle === "New conversation"
    ) {
      this.activeConversationTitle = meta.title;
    }
    this.streamingConvId = meta.conversationId;
    this.saveBranchSelections();
    _invalidateConversations?.();
  }

  private streamHost(): ChatStreamHost {
    return {
      getMessages: () => this.messages,
      getActiveConversationId: () => this.activeConversationId,
      getStreamingConversationId: () => this.streamingConvId,
      getEffectiveWorkspacePath: () => this.effectiveWorkspacePath,
      getCurrentDraftKey: () => this.currentDraftKey,
      isStreaming: () => this.isStreaming,
      wasAborted: () => this.wasAborted,
      hasSubmittedApproval: (callId) => this.submittedApprovalCallIds.has(callId),
      clearSubmittedApproval: (callId) => {
        this.submittedApprovalCallIds.delete(callId);
      },
      refreshWorkspaceFiles: () => this.refreshWorkspaceFiles(),
      setScratchpadEntries: (entries) => {
        this.scratchpadEntries = entries;
      },
      setChecklist: (checklist) => {
        this.checklist = checklist;
      },
      finishStream: (finishedKey) => {
        this.activeStreamToken = null;
        this.isStreaming = false;
        this.streamingConvId = null;
        this.streamingAssistantId = null;
        this.abortController = null;
        this.flushNextQueued(finishedKey);
      },
      failStream: () => {
        this.activeStreamToken = null;
        this.isStreaming = false;
        this.streamingConvId = null;
        this.streamingAssistantId = null;
        this.abortController = null;
      },
    };
  }

  private async triggerAssistantResponse(
    userMsg: {
      id: string;
      content: string;
      role: string;
      parentId?: string | null;
      createdAt?: number;
      attachments?: AttachmentOut[];
    },
    attachmentIds?: string[],
    options?: { isContinue?: boolean; injectedTools?: SlashToolSelection[] }
  ) {
    if (!this.selectedModel) return;

    let currentUserId: string;
    let currentAsstId: string;
    let assistantMessage: ChatMessage | undefined;
    let initialContent = "";

    if (options?.isContinue) {
      // Resume existing assistant message
      currentAsstId = userMsg.id;
      assistantMessage = userMsg as ChatMessage;
      currentUserId = assistantMessage.parentId ?? "";
      assistantMessage.model = this.selectedModel;
      initialContent = assistantMessage.content || "";
      assistantMessage.streaming = true;
      assistantMessage.error = undefined;
      assistantMessage.status = "generating";
    } else {
      // Create new assistant message
      currentUserId = userMsg.id;
      currentAsstId = makeId();
      assistantMessage = {
        id: currentAsstId,
        parentId: currentUserId,
        role: "assistant",
        content: "",
        status: options?.injectedTools && options.injectedTools.length > 0 ? "generating" : "routing",
        createdAt: Date.now(),
        streaming: true,
        thinkingContent: undefined,
        thinkingDone: false,
        thinkingTimeMs: undefined,
        stats: undefined,
        model: this.selectedModel,
      };
      this.messages.push(assistantMessage);
      this.setBranchSelection(currentUserId, currentAsstId);
    }

    if (!assistantMessage) return;

    const ids = { currentUserId, currentAsstId };
    const historyForModel = buildHistoryForModel(
      this.activePath,
      ids.currentAsstId,
      Boolean(options?.isContinue),
    );

    const streamToken = createStreamToken();
    this.activeStreamToken = streamToken;
    const isCurrentStream = () => isStreamTokenActive(this.activeStreamToken, streamToken);

    this.isStreaming = true;
    this.wasAborted = false;
    this.submittedApprovalCallIds.clear();
    this.streamingConvId = this.activeConversationId;
    this.streamingAssistantId = ids.currentAsstId;
    artifactStore.resetUserClosed();
    clearArtifactRegistry();
    this.abortController = new AbortController();
    let rawBuffer = "";

    if (options?.isContinue) {
      rawBuffer = assistantMessage.content || "";
      const parsed = parseThinking(rawBuffer);
      assistantMessage.thinkingContent = parsed.thinkingContent;
      assistantMessage.thinkingDone = parsed.thinkingDone;
    }

    const settledCallIds = new Set<string>();
    const buffer: StreamBufferAdapter = {
      getRawBuffer: () => rawBuffer,
      setRawBuffer: (nextRaw) => {
        rawBuffer = nextRaw;
      },
    };
    const host = this.streamHost();
    const sharedCallbacks = createSharedStreamCallbacks({
      getAsstId: () => ids.currentAsstId,
      isCurrentStream,
      settledCallIds,
      buffer,
      host,
    });
    const stopApprovalPoll = createApprovalPollLoop({
      getAsstId: () => ids.currentAsstId,
      isCurrentStream,
      settledCallIds,
      buffer,
      host,
    });

    let flushHandle: number | ReturnType<typeof setTimeout> | null = null;
    let flushIsRaf = false;
    const cancelScheduledFlush = () => {
      if (flushHandle === null) return;
      if (flushIsRaf && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(flushHandle as number);
      } else {
        clearTimeout(flushHandle as ReturnType<typeof setTimeout>);
      }
      flushHandle = null;
    };
    const flushTokenBuffer = () => {
      cancelScheduledFlush();
      if (!isCurrentStream()) return;
      const msg = this.messages.find((m) => m.id === ids.currentAsstId);
      if (!msg) return;
      msg.content = rawBuffer;
      const parsed = parseThinking(rawBuffer);
      msg.thinkingContent = parsed.thinkingContent;
      msg.thinkingDone = parsed.thinkingDone;
    };
    const scheduleTokenFlush = () => {
      if (flushHandle !== null) return;
      const len = rawBuffer.length;
      if (len < 8000 && typeof requestAnimationFrame === "function") {
        flushIsRaf = true;
        flushHandle = requestAnimationFrame(flushTokenBuffer);
      } else {
        flushIsRaf = false;
        const delay = len > 25000 ? 150 : 80;
        flushHandle = setTimeout(flushTokenBuffer, delay);
      }
    };

    try {
      await streamChatCompletion({
        model: this.selectedModel,
        messages: historyForModel,
        conversationId: this.activeConversationId,
        userMessageId: options?.isContinue ? undefined : ids.currentUserId,
        userParentId: options?.isContinue ? undefined : userMsg.parentId ?? null,
        assistantMessageId: ids.currentAsstId,
        isContinue: options?.isContinue,
        attachmentIds,
        toolsEnabled: this.conversationToolsEnabled,
        excludedMcps: this.conversationExcludedMcps,
        excludedSkills: this.conversationExcludedSkills,
        forcedTools: this.conversationForcedTools,
        injectedTools: options?.injectedTools,
        memoryEnabled: this.conversationMemoryEnabled,
        systemPromptOverride: this.conversationSystemPromptOverride,
        samplingOverrides: this.conversationSamplingOverrides,
        signal: this.abortController.signal,
        ...sharedCallbacks,
        onToolExecution: (evt) => {
          flushTokenBuffer();
          sharedCallbacks.onToolExecution?.(evt);
        },
        onDone: () => {
          flushTokenBuffer();
          sharedCallbacks.onDone?.();
        },
        onError: (errMsg) => {
          flushTokenBuffer();
          sharedCallbacks.onError?.(errMsg);
        },
        onContextOverflow: (evt) => {
          flushTokenBuffer();
          sharedCallbacks.onContextOverflow?.(evt);
        },
        onToken: (delta) => {
          if (!isCurrentStream()) return;
          rawBuffer += delta;
          scheduleTokenFlush();
        },
        onRouterToken: (text) => {
          if (!isCurrentStream()) return;
          const msg = this.messages.find((m) => m.id === ids.currentAsstId);
          if (!msg) return;
          msg.routerOutput = (msg.routerOutput || "") + text;
          const routerBlock = `<router_execution>${msg.routerOutput}</router_execution>\n`;
          rawBuffer = routerBlock + (options?.isContinue ? initialContent : "");
          scheduleTokenFlush();
        },
        onMeta: (meta) => {
          if (!isCurrentStream()) return;
          if (meta.isReconnect) {
            rawBuffer = "";
          }
          this.applyStreamMeta(meta, ids);
        },
      });
    } finally {
      cancelScheduledFlush();
      stopApprovalPoll();
    }
  }

  private async reconnectAssistantResponse(asstMsg: ChatMessage) {
    if (!this.activeConversationId) return;

    const streamToken = createStreamToken();
    this.activeStreamToken = streamToken;
    const isCurrentStream = () => isStreamTokenActive(this.activeStreamToken, streamToken);

    const ids = {
      currentUserId: asstMsg.parentId ?? "",
      currentAsstId: asstMsg.id,
    };

    this.isStreaming = true;
    this.wasAborted = false;
    this.submittedApprovalCallIds.clear();
    asstMsg.streaming = true;
    this.streamingConvId = this.activeConversationId;
    this.streamingAssistantId = ids.currentAsstId;
    this.abortController = new AbortController();

    let reconnectState: ReconnectTokenState = createReconnectTokenState(
      asstMsg.content || "",
      asstMsg.thinkingTimeMs,
    );

    const settledReconnectCallIds = new Set<string>(
      parseClosedToolExecutionsMap(reconnectState.rawBuffer).keys(),
    );
    const buffer: StreamBufferAdapter = {
      getRawBuffer: () => reconnectState.rawBuffer,
      setRawBuffer: (nextRaw, options) => {
        let nextInsideThink = reconnectState.insideThink;
        if (options?.fromContentReplace) {
          nextInsideThink = hasUnclosedThinkTag(nextRaw);
        } else if (options?.fromToolExecution) {
          nextInsideThink = hasUnclosedThinkTag(nextRaw) ? reconnectState.insideThink : false;
        }
        reconnectState = {
          ...reconnectState,
          rawBuffer: nextRaw,
          insideThink: nextInsideThink,
        };
      },
    };
    const host = this.streamHost();
    const sharedCallbacks = createSharedStreamCallbacks({
      getAsstId: () => ids.currentAsstId,
      isCurrentStream,
      settledCallIds: settledReconnectCallIds,
      syncSettledFromContent: true,
      buffer,
      host,
    });
    const stopApprovalPoll = createApprovalPollLoop({
      getAsstId: () => ids.currentAsstId,
      isCurrentStream,
      settledCallIds: settledReconnectCallIds,
      buffer,
      host,
    });

    try {
      await streamChatCompletion({
        model: this.selectedModel || asstMsg.model || "__reconnect__",
        messages: [],
        conversationId: this.activeConversationId,
        assistantMessageId: ids.currentAsstId,
        isReconnect: true,
        toolsEnabled: this.conversationToolsEnabled,
        excludedMcps: this.conversationExcludedMcps,
        excludedSkills: this.conversationExcludedSkills,
        forcedTools: this.conversationForcedTools,
        memoryEnabled: this.conversationMemoryEnabled,
        systemPromptOverride: this.conversationSystemPromptOverride,
        samplingOverrides: this.conversationSamplingOverrides,
        signal: this.abortController.signal,
        ...sharedCallbacks,
        onToken: (delta) => {
          if (!isCurrentStream()) return;
          const msg = this.messages.find((m) => m.id === ids.currentAsstId);
          if (!msg) return;

          reconnectState = applyReconnectDelta(reconnectState, delta);
          if (reconnectState.thinkingTimeMs !== undefined) {
            msg.thinkingTimeMs = reconnectState.thinkingTimeMs;
          }
          if (delta.includes("</tool_execution>")) {
            for (const callId of parseClosedToolExecutionsMap(reconnectState.rawBuffer).keys()) {
              settledReconnectCallIds.add(callId);
            }
          }

          const parsed = parseThinking(reconnectState.rawBuffer);
          msg.content = reconnectState.rawBuffer;
          msg.thinkingContent = parsed.thinkingContent;
          msg.thinkingDone = parsed.thinkingDone;
        },
        onRouterToken: (text) => {
          if (!isCurrentStream()) return;
          const msg = this.messages.find((m) => m.id === ids.currentAsstId);
          if (!msg) return;
          msg.routerOutput = (msg.routerOutput || "") + text;
          const routerBlock = `<router_execution>${msg.routerOutput}</router_execution>\n`;
          const bodyWithoutRouter = reconnectState.rawBuffer.replace(
            /^<router_execution>[\s\S]*?<\/router_execution>\n?/,
            "",
          );
          reconnectState = {
            ...reconnectState,
            rawBuffer: routerBlock + bodyWithoutRouter,
          };
          msg.content = reconnectState.rawBuffer;
        },
        onMeta: (meta) => {
          if (!isCurrentStream()) return;
          reconnectState = applyReconnectMeta(reconnectState, meta);
          const msg = this.messages.find((m) => m.id === ids.currentAsstId);
          if (msg && reconnectState.thinkingTimeMs !== undefined) {
            msg.thinkingTimeMs = reconnectState.thinkingTimeMs;
          }
          this.applyStreamMeta(meta, ids);
        },
      });
    } finally {
      stopApprovalPoll();
    }
  }

  async interruptLoop() {
    const convId = this.streamingConvId ?? this.activeConversationId;
    if (!convId || !this.isStreaming) return;
    try {
      await interruptChatCompletion(convId);
    } catch (err) {
      console.error("[chatStore] Failed to interrupt loop:", err);
    }
  }

  stop() {
    this.wasAborted = true;
    this.activeStreamToken = null;
    this.abortController?.abort();
    this.abortController = null;

    const convId = this.streamingConvId ?? this.activeConversationId;
    if (convId) {
      stopChatCompletion(convId).catch(() => { });
    }

    if (this.autoNameController) {
      this.autoNameController.abort();
      this.autoNameController = null;
    }

    // Mark the streaming assistant message as done so UI unblocks immediately
    const asstId = this.streamingAssistantId;
    if (asstId) {
      const msg = this.messages.find((m) => m.id === asstId);
      if (msg) {
        msg.streaming = false;
        const finalized = finalizeStoppedMessageContent(msg.content, msg.toolExecutions);
        msg.content = finalized.content;
        msg.toolExecutions = finalized.toolExecutions;
        msg.thinkingContent = finalized.thinkingContent;
        msg.thinkingDone = finalized.thinkingDone;
      }
    }

    this.isStreaming = false;
    this.streamingConvId = null;
    this.streamingAssistantId = null;
    subagentStore.markAllRunningCancelled();
  }

  async clearChecklist() {
    const convId = this.activeConversationId;
    this.checklist = null;
    if (!convId) return;
    try {
      await deleteConversationChecklistApi(convId);
    } catch (err) {
      console.warn("[chatStore] failed to clear checklist:", err);
    }
  }
}

export const chatStore = new ChatStore();

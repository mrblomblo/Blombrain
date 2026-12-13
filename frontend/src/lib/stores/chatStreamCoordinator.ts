import {
  autoNameConversation,
  fetchPendingToolApprovals,
  type AutoNameMode,
  type StreamChatOptions,
} from "../api";
import { registerArtifact } from "../markdown";
import type {
  ChatMessage,
  ConversationChecklistInfo,
  ScratchpadEntryInfo,
  ToolExecutionEvent,
} from "../types";
import {
  hasUnclosedThinkTag,
  parseClosedToolExecutionsMap,
  parseThinking,
} from "../utils/chatStreamHelpers";
import { artifactStore } from "./artifact.svelte";
import { subagentStore } from "./subagents.svelte";

const WORKSPACE_MUTATING_TOOLS = new Set([
  "workspace_write",
  "workspace_edit",
  "workspace_delete",
  "workspace_rename",
  "workspace_run",
]);

export function isChildSubagentToolEvent(
  evt: { subagentId?: string; toolName?: string } | null | undefined,
): boolean {
  // Parent spawn_subagent completions include subagentId to link the card to the spawned run;
  // only non-spawn_subagent tool events carrying subagentId belong to a child subagent's own loop.
  return Boolean(evt?.subagentId && evt.toolName !== "spawn_subagent");
}

export function reconcileToolExecutionsFromContent(msg: ChatMessage): void {
  if (!msg.toolExecutions || msg.toolExecutions.length === 0) return;
  const closedMap = parseClosedToolExecutionsMap(msg.content || "");
  if (closedMap.size === 0) return;
  let changed = false;
  const next = msg.toolExecutions.map((t) => {
    const closed = closedMap.get(t.callId);
    if (
      closed &&
      (t.status === "executing" || t.status === "polling" || t.status === "awaiting_approval")
    ) {
      changed = true;
      return closed;
    }
    return t;
  });
  if (changed) {
    msg.toolExecutions = next;
  }
}

export function settleActiveToolExecutions(
  msg: ChatMessage,
  fallbackStatus: "completed" | "cancelled" | "error" = "cancelled",
): void {
  if (!msg.toolExecutions || msg.toolExecutions.length === 0) return;
  const closedMap = parseClosedToolExecutionsMap(msg.content || "");
  let changed = false;
  const next = msg.toolExecutions.map((t) => {
    if (t.status === "executing" || t.status === "polling" || t.status === "awaiting_approval") {
      changed = true;
      const closed = closedMap.get(t.callId);
      if (closed) return closed;
      return {
        ...t,
        status: fallbackStatus,
      };
    }
    return t;
  });
  if (changed) {
    msg.toolExecutions = next;
  }
}

export interface StreamBufferAdapter {
  getRawBuffer(): string;
  setRawBuffer(
    nextRaw: string,
    options?: { fromToolExecution?: boolean; fromContentReplace?: boolean },
  ): void;
}

export interface ChatStreamHost {
  getMessages(): ChatMessage[];
  getActiveConversationId(): string | null;
  getStreamingConversationId(): string | null;
  getEffectiveWorkspacePath(): string | null;
  getCurrentDraftKey(): string;
  isStreaming(): boolean;
  wasAborted(): boolean;
  hasSubmittedApproval(callId: string): boolean;
  clearSubmittedApproval(callId: string): void;
  refreshWorkspaceFiles(): Promise<void>;
  setScratchpadEntries(entries: ScratchpadEntryInfo[]): void;
  setChecklist(checklist: ConversationChecklistInfo | null): void;
  finishStream(finishedKey: string): void;
  failStream(): void;
}

export function applyToolExecutionUpdate(params: {
  evt: ToolExecutionEvent;
  getAsstId: () => string;
  isCurrentStream: () => boolean;
  settledCallIds: Set<string>;
  buffer: StreamBufferAdapter;
  host: ChatStreamHost;
}): void {
  const { evt, getAsstId, isCurrentStream, settledCallIds, buffer, host } = params;
  if (!isCurrentStream()) return;
  if (isChildSubagentToolEvent(evt)) {
    subagentStore.handleSubagentToolExecution(evt);
    return;
  }
  const msg = host.getMessages().find((m) => m.id === getAsstId());
  if (!msg) return;

  const isTerminal =
    evt.status === "completed" || evt.status === "error" || evt.status === "cancelled";

  if (!isTerminal && settledCallIds.has(evt.callId)) return;
  if (evt.status === "awaiting_approval" && host.hasSubmittedApproval(evt.callId)) {
    return;
  }

  const existing = msg.toolExecutions ? [...msg.toolExecutions] : [];
  const idx = existing.findIndex((t) => t.callId === evt.callId);
  if (idx >= 0) {
    existing[idx] = evt;
  } else {
    existing.push(evt);
  }
  msg.toolExecutions = existing;

  let nextRaw = buffer.getRawBuffer();
  if (hasUnclosedThinkTag(nextRaw)) {
    nextRaw += "\n</think>\n";
  }

  if (isTerminal && !settledCallIds.has(evt.callId)) {
    settledCallIds.add(evt.callId);
    host.clearSubmittedApproval(evt.callId);
    nextRaw += `\n<tool_execution>${JSON.stringify(evt)}</tool_execution>\n`;
    if (
      (evt.status === "completed" || evt.status === "error") &&
      WORKSPACE_MUTATING_TOOLS.has(evt.toolName)
    ) {
      void host.refreshWorkspaceFiles();
    }
  }

  buffer.setRawBuffer(nextRaw, { fromToolExecution: true });
  const parsed = parseThinking(nextRaw);
  msg.thinkingContent = parsed.thinkingContent;
  msg.thinkingDone = parsed.thinkingDone;
  msg.content = nextRaw;
}

export function applyToolProgressUpdate(params: {
  evt: Partial<ToolExecutionEvent> & { callId: string };
  getAsstId: () => string;
  isCurrentStream: () => boolean;
  settledCallIds: Set<string>;
  host: ChatStreamHost;
}): void {
  const { evt, getAsstId, isCurrentStream, settledCallIds, host } = params;
  if (!isCurrentStream()) return;
  if (isChildSubagentToolEvent(evt)) return;
  if (settledCallIds.has(evt.callId)) return;
  const msg = host.getMessages().find((m) => m.id === getAsstId());
  if (!msg) return;

  const existing = msg.toolExecutions ? [...msg.toolExecutions] : [];
  const idx = existing.findIndex((t) => t.callId === evt.callId);

  if (idx >= 0) {
    existing[idx] = {
      ...existing[idx],
      status: evt.liveOutput !== undefined ? "executing" : "polling",
      progress: evt.progress,
      total: evt.total,
      message: evt.message ?? existing[idx].message,
      liveOutput: evt.liveOutput ?? existing[idx].liveOutput,
      jobId: evt.jobId,
      elapsedMs: evt.elapsedMs,
      attempts: evt.attempts,
    };
  } else {
    existing.push({
      callId: evt.callId,
      toolName: evt.toolName ?? "",
      args: evt.args ?? {},
      status: evt.liveOutput !== undefined ? "executing" : "polling",
      progress: evt.progress,
      total: evt.total,
      message: evt.message,
      liveOutput: evt.liveOutput,
      jobId: evt.jobId,
      elapsedMs: evt.elapsedMs,
      attempts: evt.attempts,
    });
  }
  msg.toolExecutions = existing;
}

export function applyContentReplaceUpdate(params: {
  content: string;
  clearCallIds?: string[];
  getAsstId: () => string;
  isCurrentStream: () => boolean;
  settledCallIds: Set<string>;
  syncSettledFromContent?: boolean;
  buffer: StreamBufferAdapter;
  host: ChatStreamHost;
}): void {
  const {
    content,
    clearCallIds,
    getAsstId,
    isCurrentStream,
    settledCallIds,
    syncSettledFromContent = false,
    buffer,
    host,
  } = params;
  if (!isCurrentStream()) return;
  const msg = host.getMessages().find((m) => m.id === getAsstId());
  if (!msg) return;

  buffer.setRawBuffer(content, { fromContentReplace: true });
  if (syncSettledFromContent) {
    settledCallIds.clear();
    for (const callId of parseClosedToolExecutionsMap(content).keys()) {
      settledCallIds.add(callId);
    }
  }

  const parsed = parseThinking(content);
  msg.thinkingContent = parsed.thinkingContent;
  msg.thinkingDone = parsed.thinkingDone;
  msg.content = content;
  if (clearCallIds && clearCallIds.length > 0 && msg.toolExecutions) {
    const dropSet = new Set(clearCallIds);
    msg.toolExecutions = msg.toolExecutions.filter((t) => !dropSet.has(t.callId));
  }
  reconcileToolExecutionsFromContent(msg);
}

export function appendContextNoticeToMessage(params: {
  msg: ChatMessage;
  buffer: StreamBufferAdapter;
  kind: "trimmed" | "compacted" | "tools_pruned";
  message: string;
}): void {
  const notice = `<context_notice>${JSON.stringify({
    kind: params.kind,
    message: params.message,
  })}</context_notice>\n\n`;
  const currentRaw = params.buffer.getRawBuffer();
  if (!currentRaw.includes(notice)) {
    const nextRaw = notice + currentRaw;
    params.buffer.setRawBuffer(nextRaw);
    params.msg.content = nextRaw;
  }
}

export function handleArtifactStreamEvent(evt: {
  artifactId: string;
  conversationId: string;
  filename: string;
  title: string;
  language: string;
  openPanel?: boolean;
}): void {
  registerArtifact(evt.filename, {
    id: evt.artifactId,
    title: evt.title,
    lang: evt.language,
  });
  if (evt.openPanel) {
    artifactStore.loadArtifact(
      evt.artifactId,
      evt.conversationId,
      evt.filename,
      evt.title,
      evt.language,
    );
  } else {
    artifactStore.refreshArtifactContent(evt.artifactId);
  }
  artifactStore.loadConversationArtifacts(evt.conversationId);
}

export function createApprovalPollLoop(params: {
  getAsstId: () => string;
  isCurrentStream: () => boolean;
  settledCallIds: Set<string>;
  buffer: StreamBufferAdapter;
  host: ChatStreamHost;
}): () => void {
  const { getAsstId, isCurrentStream, settledCallIds, buffer, host } = params;
  // Fallback approval & tool-state sync: if WebKitGTK/libsoup buffers an SSE frame
  // while tools are waiting for approval or running, pull pending approvals and live tool states directly.
  let pollInFlight = false;
  const timer = setInterval(async () => {
    if (pollInFlight || !host.isStreaming() || !isCurrentStream()) return;
    const convId = host.getStreamingConversationId() ?? host.getActiveConversationId();
    if (!convId || !host.getEffectiveWorkspacePath()) return;
    const msg = host.getMessages().find((m) => m.id === getAsstId());
    if (!msg) return;
    pollInFlight = true;
    try {
      const res = await fetchPendingToolApprovals(convId);
      if (!isCurrentStream()) return;
      const pendingIds = new Set<string>();
      if (Array.isArray(res?.approvals)) {
        for (const pending of res.approvals) {
          pendingIds.add(pending.callId);
          if (isChildSubagentToolEvent(pending)) {
            subagentStore.handleSubagentToolExecution(pending);
            continue;
          }
          if (host.hasSubmittedApproval(pending.callId)) continue;
          const current = msg.toolExecutions?.find((t) => t.callId === pending.callId);
          if (!current || current.status === "executing") {
            applyToolExecutionUpdate({
              evt: pending,
              getAsstId,
              isCurrentStream,
              settledCallIds,
              buffer,
              host,
            });
          }
        }
      }
      if (Array.isArray(res?.toolStates)) {
        for (const stateEvt of res.toolStates) {
          if (!stateEvt?.callId) continue;
          if (stateEvt.status === "awaiting_approval" && host.hasSubmittedApproval(stateEvt.callId)) {
            continue;
          }
          const current = msg.toolExecutions?.find((t) => t.callId === stateEvt.callId);
          const stateIsTerminal =
            stateEvt.status === "completed" ||
            stateEvt.status === "error" ||
            stateEvt.status === "cancelled";
          if (stateIsTerminal && !settledCallIds.has(stateEvt.callId)) {
            applyToolExecutionUpdate({
              evt: stateEvt,
              getAsstId,
              isCurrentStream,
              settledCallIds,
              buffer,
              host,
            });
          } else if (
            current &&
            current.status === "awaiting_approval" &&
            !pendingIds.has(stateEvt.callId) &&
            stateEvt.status !== "awaiting_approval"
          ) {
            applyToolExecutionUpdate({
              evt: stateEvt,
              getAsstId,
              isCurrentStream,
              settledCallIds,
              buffer,
              host,
            });
          } else if (
            current &&
            current.status === "executing" &&
            stateEvt.status === "executing" &&
            ((stateEvt.liveOutput && stateEvt.liveOutput !== current.liveOutput) ||
              (stateEvt.message && stateEvt.message !== current.message))
          ) {
            applyToolExecutionUpdate({
              evt: stateEvt,
              getAsstId,
              isCurrentStream,
              settledCallIds,
              buffer,
              host,
            });
          }
        }
      }
    } catch {
    } finally {
      pollInFlight = false;
    }
  }, 750);

  return () => clearInterval(timer);
}

export function createSharedStreamCallbacks(params: {
  getAsstId: () => string;
  isCurrentStream: () => boolean;
  settledCallIds: Set<string>;
  syncSettledFromContent?: boolean;
  buffer: StreamBufferAdapter;
  host: ChatStreamHost;
}): Omit<StreamChatOptions, "model" | "messages" | "onToken" | "onMeta" | "onRouterToken"> {
  const {
    getAsstId,
    isCurrentStream,
    settledCallIds,
    syncSettledFromContent = false,
    buffer,
    host,
  } = params;

  const isActiveConvEvent = (conversationId: string) => {
    const activeId = host.getActiveConversationId();
    return conversationId === activeId || !activeId;
  };

  return {
    onStatus: (status) => {
      if (!isCurrentStream()) return;
      const msg = host.getMessages().find((m) => m.id === getAsstId());
      if (msg) {
        msg.status = status;
      }
    },
    onToolExecution: (evt) => {
      applyToolExecutionUpdate({
        evt,
        getAsstId,
        isCurrentStream,
        settledCallIds,
        buffer,
        host,
      });
    },
    onToolProgress: (evt) => {
      applyToolProgressUpdate({
        evt,
        getAsstId,
        isCurrentStream,
        settledCallIds,
        host,
      });
    },
    onContentReplace: (content, clearCallIds) => {
      applyContentReplaceUpdate({
        content,
        clearCallIds,
        getAsstId,
        isCurrentStream,
        settledCallIds,
        syncSettledFromContent,
        buffer,
        host,
      });
    },
    onContextTrimmed: (evt) => {
      if (!isCurrentStream()) return;
      const msg = host.getMessages().find((m) => m.id === getAsstId());
      if (!msg) return;
      const trimMsg =
        evt.droppedMessageCount > 0
          ? `Trimmed ${evt.droppedMessageCount} older message(s) (${evt.behavior}) to fit context window.`
          : "Compacted oversized context content to fit context window.";
      appendContextNoticeToMessage({
        msg,
        buffer,
        kind: "trimmed",
        message: trimMsg,
      });
    },
    onContextCompacted: (evt) => {
      if (!isCurrentStream()) return;
      const msg = host.getMessages().find((m) => m.id === getAsstId());
      if (!msg) return;
      const fmtK = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
      appendContextNoticeToMessage({
        msg,
        buffer,
        kind: "compacted",
        message: `Compacted earlier context (~${fmtK(evt.estimatedTokensBefore)} -> ~${fmtK(evt.estimatedTokensAfter)} tokens) to stay within context window.`,
      });
    },
    onContextOverflow: (evt) => {
      if (!isCurrentStream()) return;
      const msg = host.getMessages().find((m) => m.id === getAsstId());
      if (msg) {
        msg.error = `Context Overflow: ${evt.reason}`;
      }
    },
    onToolsPruned: (evt) => {
      if (!isCurrentStream()) return;
      const msg = host.getMessages().find((m) => m.id === getAsstId());
      if (!msg) return;
      appendContextNoticeToMessage({
        msg,
        buffer,
        kind: "tools_pruned",
        message: `Pruned ${evt.prunedCount} tool(s) to fit context window: ${evt.droppedToolNames.join(", ")}.`,
      });
    },
    onArtifactCreated: (evt) => {
      if (!isCurrentStream()) return;
      handleArtifactStreamEvent(evt);
    },
    onArtifactUpdated: (evt) => {
      if (!isCurrentStream()) return;
      handleArtifactStreamEvent(evt);
    },
    onScratchpadUpdated: (evt) => {
      if (!isCurrentStream()) return;
      if (isActiveConvEvent(evt.conversationId)) {
        host.setScratchpadEntries(evt.entries);
      }
    },
    onChecklistUpdated: (evt) => {
      if (!isCurrentStream()) return;
      if (isActiveConvEvent(evt.conversationId)) {
        host.setChecklist(evt.checklist);
      }
    },
    onSubagentStarted: (evt) => {
      if (!isCurrentStream()) return;
      if (isActiveConvEvent(evt.conversationId)) {
        subagentStore.handleStarted(evt);
      }
    },
    onSubagentEvent: (evt) => {
      if (!isCurrentStream()) return;
      if (isActiveConvEvent(evt.conversationId)) {
        subagentStore.handleEvent(evt, "parent");
      }
    },
    onSubagentFinished: (evt) => {
      if (!isCurrentStream()) return;
      if (isActiveConvEvent(evt.conversationId)) {
        subagentStore.handleFinished(evt);
        if (evt.filesChanged && evt.filesChanged.length > 0) {
          void host.refreshWorkspaceFiles();
        }
      }
    },
    onDone: () => {
      if (!isCurrentStream()) return;
      const msg = host.getMessages().find((m) => m.id === getAsstId());
      if (msg) {
        msg.streaming = false;
        if (msg.thinkingContent && !msg.thinkingDone) {
          msg.thinkingDone = true;
        }
        settleActiveToolExecutions(msg, host.wasAborted() ? "cancelled" : "completed");
      }
      const finishedKey = host.getStreamingConversationId() ?? host.getCurrentDraftKey();
      host.finishStream(finishedKey);
    },
    onError: (message) => {
      if (!isCurrentStream()) return;
      const msg = host.getMessages().find((m) => m.id === getAsstId());
      if (msg) {
        msg.streaming = false;
        msg.error = message;
        settleActiveToolExecutions(msg, "error");
      }
      host.failStream();
    },
  };
}

export function runAutoNamingTask(params: {
  conversationId: string;
  userContent: string;
  activeModelId: string;
  autoNameMode: AutoNameMode;
  autoNameModel: string | null;
  previousController: AbortController | null;
  isStreaming: () => boolean;
  onTitleApplied: (conversationId: string, title: string) => void;
}): AbortController | null {
  const {
    conversationId,
    userContent,
    activeModelId,
    autoNameMode,
    autoNameModel,
    previousController,
    isStreaming,
    onTitleApplied,
  } = params;

  if (autoNameMode === "first_words") return previousController;

  let targetModelId = activeModelId;
  if (autoNameMode === "designated_model" && autoNameModel) {
    targetModelId = autoNameModel;
  }

  if (previousController) {
    previousController.abort();
  }
  const controller = new AbortController();
  const sameBackend = targetModelId.split(":")[0] === activeModelId.split(":")[0];

  const waitForStreamFinish = async () => {
    if (!isStreaming()) return;
    await new Promise<void>((resolve) => {
      const checkDone = setInterval(() => {
        if (!isStreaming() || controller.signal.aborted) {
          clearInterval(checkDone);
          resolve();
        }
      }, 250);
    });
  };

  const performAutoName = async () => {
    // When targeting the same backend as the active chat stream, wait for the main
    // response to finish first so local single-model servers don't queue or thrash KV cache.
    if (sameBackend) {
      await waitForStreamFinish();
      if (controller.signal.aborted) return;
      try {
        const res = await autoNameConversation(
          conversationId,
          userContent,
          targetModelId,
          controller.signal,
        );
        if (res.title) onTitleApplied(conversationId, res.title);
      } catch (err) {
        if (!controller.signal.aborted) {
          console.error("[chatStore] Auto-naming failed:", err);
        }
      }
      return;
    }

    // Separate designated backend: try parallel attempt after a 50ms head-start
    await new Promise((r) => setTimeout(r, 50));
    if (controller.signal.aborted) return;

    try {
      const res = await autoNameConversation(
        conversationId,
        userContent,
        targetModelId,
        controller.signal,
      );
      if (res.title) onTitleApplied(conversationId, res.title);
      return;
    } catch (err) {
      if (controller.signal.aborted) return;
      console.info(
        "[chatStore] Parallel auto-naming failed/rejected, will retry after response completes:",
        err,
      );
    }

    await waitForStreamFinish();
    if (controller.signal.aborted) return;

    try {
      const res = await autoNameConversation(
        conversationId,
        userContent,
        targetModelId,
        controller.signal,
      );
      if (res.title) onTitleApplied(conversationId, res.title);
    } catch (fallbackErr) {
      if (!controller.signal.aborted) {
        console.error("[chatStore] Sequential auto-naming failed:", fallbackErr);
      }
    }
  };

  void performAutoName();
  return controller;
}

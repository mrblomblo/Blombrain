import {
  fetchSubagentDetail,
  interruptSubagent,
  stopSubagent,
  streamSubagentRun,
  type SubagentFinishedEvent,
  type SubagentStartedEvent,
  type SubagentStreamEvent,
} from "../api";
import type {
  SubagentRunSummary,
  SubagentStatus,
  ToolExecutionEvent,
} from "../types";
import { extractLiveThinkingPreview } from "../utils/segmentParser";
import { sidePanelStore } from "./sidePanel.svelte";

export interface SubagentRunView extends SubagentRunSummary {
  transcript: string;
  transcriptLoaded: boolean;
  loadingTranscript: boolean;
  activeToolExecutions: ToolExecutionEvent[];
  lastActivity: string;
}

function summarizeToolActivity(exec: ToolExecutionEvent): string {
  const args = exec.args ?? {};
  const target =
    typeof args.path === "string"
      ? args.path
      : typeof args.filename === "string"
        ? args.filename
        : typeof args.command === "string"
          ? args.command.slice(0, 80)
          : typeof args.query === "string"
            ? args.query.slice(0, 60)
            : "";
  if (exec.status === "awaiting_approval") {
    return `Waiting for approval: ${exec.toolName}${target ? ` (${target})` : ""}`;
  }
  return target ? `${exec.toolName}: ${target}` : `Running ${exec.toolName}...`;
}

function summaryToView(summary: SubagentRunSummary): SubagentRunView {
  return {
    ...summary,
    transcript: "",
    transcriptLoaded: false,
    loadingTranscript: false,
    activeToolExecutions: [],
    lastActivity:
      summary.status === "queued"
        ? "Queued..."
        : summary.status === "running"
          ? "Starting..."
          : "",
  };
}

function isActiveStatus(status: SubagentStatus): boolean {
  return status === "running" || status === "queued";
}

class SubagentStore {
  conversationId = $state<string | null>(null);
  runs = $state<SubagentRunView[]>([]);
  selectedRunId = $state<string | null>(null);
  pendingApprovals = $state<ToolExecutionEvent[]>([]);

  hasRuns = $derived(this.runs.length > 0);
  activeCount = $derived(this.runs.filter((r) => isActiveStatus(r.status)).length);
  selectedRun = $derived(this.runs.find((r) => r.id === this.selectedRunId) ?? null);

  private loadVersion = 0;
  private streamControllers = new Map<string, AbortController>();
  private submittedApprovalCallIds = new Set<string>();

  detachAllStreams() {
    for (const ac of this.streamControllers.values()) {
      try {
        ac.abort();
      } catch { }
    }
    this.streamControllers.clear();
  }

  /**
   * Atomically replace conversation subagent state when switching or clearing chats.
   * Invalidates in-flight transcript fetches, detaches open streams, clears approvals,
   * and ensures the Agents view never leaks into a conversation with no subagents.
   */
  setConversationRuns(convId: string | null, summaries: SubagentRunSummary[]) {
    this.loadVersion += 1;
    this.detachAllStreams();
    this.submittedApprovalCallIds.clear();
    this.conversationId = convId;
    this.selectedRunId = null;
    this.pendingApprovals = [];
    this.runs = summaries.map(summaryToView);

    if (this.runs.length === 0 && sidePanelStore.activeView === "subagents") {
      sidePanelStore.resetForConversationSwitch();
    }
  }

  /** Adopt a newly assigned conversationId when a brand-new chat gets its first meta event. */
  bindConversationId(convId: string) {
    if (!this.conversationId) {
      this.conversationId = convId;
    }
  }

  findRun(idOrParentCallId: string | undefined | null): SubagentRunView | null {
    if (!idOrParentCallId) return null;
    return (
      this.runs.find(
        (r) => r.id === idOrParentCallId || r.parentCallId === idOrParentCallId,
      ) ?? null
    );
  }

  openPanel(runId?: string | null) {
    if (!this.hasRuns && !runId) return;
    if (runId) {
      void this.selectRun(runId);
    }
    sidePanelStore.openSubagentsView();
  }

  async selectRun(runId: string | null) {
    this.selectedRunId = runId;
    if (!runId) return;

    const run = this.runs.find((r) => r.id === runId);
    if (!run || run.transcriptLoaded || run.loadingTranscript) return;

    const capturedVersion = this.loadVersion;
    const capturedConvId = this.conversationId;
    run.loadingTranscript = true;
    try {
      const detail = await fetchSubagentDetail(runId);
      if (this.loadVersion !== capturedVersion || this.conversationId !== capturedConvId) {
        return;
      }
      const target = this.runs.find((r) => r.id === runId);
      if (!target) return;
      target.transcript = detail.transcript || target.transcript;
      target.report = detail.report ?? target.report;
      target.filesChanged = detail.filesChanged ?? target.filesChanged;
      target.stats = detail.stats ?? target.stats;
      target.status = detail.status;
      target.error = detail.error ?? target.error;
      target.finishedAt = detail.finishedAt ?? target.finishedAt;
      target.transcriptLoaded = true;
    } catch (err) {
      console.error("[subagentStore] Failed to load subagent detail:", err);
    } finally {
      if (this.loadVersion === capturedVersion && this.conversationId === capturedConvId) {
        const target = this.runs.find((r) => r.id === runId);
        if (target) target.loadingTranscript = false;
      }
    }
  }

  handleStarted(evt: SubagentStartedEvent) {
    if (evt.conversationId) {
      if (!this.conversationId) {
        this.conversationId = evt.conversationId;
      } else if (this.conversationId !== evt.conversationId) {
        return;
      }
    }

    const existing = this.runs.find((r) => r.id === evt.runId);
    if (existing) {
      existing.status = evt.status;
      existing.title = evt.title;
      existing.instructions = evt.instructions;
      existing.allowWrites = evt.allowWrites;
      existing.model = evt.model;
      existing.modelDisplayName = evt.modelDisplayName ?? existing.modelDisplayName;
      existing.parentCallId = evt.parentCallId ?? existing.parentCallId;
      return;
    }

    this.runs = [
      ...this.runs,
      {
        id: evt.runId,
        conversationId: evt.conversationId,
        parentMessageId: null,
        parentCallId: evt.parentCallId ?? null,
        title: evt.title,
        instructions: evt.instructions,
        allowWrites: evt.allowWrites,
        model: evt.model,
        modelDisplayName: evt.modelDisplayName,
        status: evt.status,
        report: null,
        filesChanged: [],
        stats: { toolCallCount: 0, passes: 0, durationMs: 0 },
        error: null,
        startedAt: evt.startedAt,
        finishedAt: null,
        transcript: "",
        transcriptLoaded: true,
        loadingTranscript: false,
        activeToolExecutions: [],
        lastActivity: evt.status === "queued" ? "Queued..." : "Starting...",
      },
    ];
  }

  handleEvent(evt: SubagentStreamEvent, source: "parent" | "direct" = "parent") {
    if (evt.conversationId && this.conversationId && evt.conversationId !== this.conversationId) {
      return;
    }
    // Avoid double-applying events when a direct reconnect stream is already active for this run
    if (source === "parent" && this.streamControllers.has(evt.runId)) {
      return;
    }
    const run = this.runs.find((r) => r.id === evt.runId);
    if (!run) return;

    const inner = evt.event;
    if (inner.kind === "status") {
      run.status = inner.status;
      if (inner.status === "running") {
        run.startedAt = typeof inner.startedAt === "number" ? inner.startedAt : Date.now();
        if (run.lastActivity === "Queued...") {
          run.lastActivity = "Thinking...";
        }
      }
      return;
    }

    if (inner.kind === "delta") {
      run.transcriptLoaded = true;
      run.transcript += inner.text;
      const preview = extractLiveThinkingPreview(run.transcript, 140);
      if (preview) {
        run.lastActivity = preview;
      }
      return;
    }

    if (inner.kind === "transcript_replace") {
      run.transcriptLoaded = true;
      run.transcript = inner.transcript;
      if (Array.isArray(inner.clearCallIds) && inner.clearCallIds.length > 0) {
        const dropSet = new Set(inner.clearCallIds);
        run.activeToolExecutions = run.activeToolExecutions.filter((t) => !dropSet.has(t.callId));
      }
      const preview = extractLiveThinkingPreview(run.transcript, 140);
      run.lastActivity = preview || "Restarting pass...";
      return;
    }

    if (inner.kind === "tool_execution") {
      this.applyToolExecution(run, inner.execution);
      return;
    }

    if (inner.kind === "tool_progress") {
      const prog = inner.progress;
      const idx = run.activeToolExecutions.findIndex((t) => t.callId === prog.callId);
      if (idx >= 0) {
        const next = [...run.activeToolExecutions];
        next[idx] = {
          ...next[idx],
          message: prog.message ?? next[idx].message,
          liveOutput: prog.liveOutput ?? next[idx].liveOutput,
        };
        run.activeToolExecutions = next;
      }
    }
  }

  /**
   * Handle a top-level tool_execution event tagged with subagentId (for example from
   * fallback pending-approval polling when an SSE frame was delayed).
   */
  handleSubagentToolExecution(exec: ToolExecutionEvent) {
    if (!exec.subagentId || exec.toolName === "spawn_subagent") return;
    if (exec.status === "awaiting_approval") {
      if (this.submittedApprovalCallIds.has(exec.callId)) return;
      this.upsertPendingApproval(exec);
    } else {
      this.removePendingApproval(exec.callId);
    }

    const run = this.runs.find((r) => r.id === exec.subagentId);
    if (!run) return;
    this.applyToolExecution(run, exec, false);
  }

  private applyToolExecution(
    run: SubagentRunView,
    exec: ToolExecutionEvent,
    appendTranscriptOnTerminal = true,
  ) {
    const isTerminal =
      exec.status === "completed" ||
      exec.status === "error" ||
      exec.status === "cancelled";

    if (exec.status === "awaiting_approval") {
      if (!this.submittedApprovalCallIds.has(exec.callId)) {
        this.upsertPendingApproval(exec);
      } else {
        return;
      }
    } else {
      this.removePendingApproval(exec.callId);
    }

    if (isTerminal) {
      this.submittedApprovalCallIds.delete(exec.callId);
      run.activeToolExecutions = run.activeToolExecutions.filter(
        (t) => t.callId !== exec.callId,
      );
      if (appendTranscriptOnTerminal) {
        const marker = `"callId":"${exec.callId}"`;
        if (!run.transcript.includes(marker)) {
          run.transcriptLoaded = true;
          run.transcript += `\n<tool_execution>${JSON.stringify(exec)}</tool_execution>\n`;
          if (!run.stats) {
            run.stats = { toolCallCount: 1, passes: 0, durationMs: 0 };
          } else {
            run.stats = {
              ...run.stats,
              toolCallCount: run.stats.toolCallCount + 1,
            };
          }
        }
      }
      run.lastActivity = `${exec.toolName} ${exec.status}`;
    } else {
      const next = [...run.activeToolExecutions];
      const idx = next.findIndex((t) => t.callId === exec.callId);
      if (idx >= 0) {
        next[idx] = exec;
      } else {
        next.push(exec);
      }
      run.activeToolExecutions = next;
      run.lastActivity = summarizeToolActivity(exec);
    }
  }

  handleFinished(evt: SubagentFinishedEvent) {
    if (evt.conversationId && this.conversationId && evt.conversationId !== this.conversationId) {
      return;
    }
    const run = this.runs.find((r) => r.id === evt.runId);
    if (!run) return;

    run.status = evt.status;
    run.report = evt.report;
    run.filesChanged = evt.filesChanged ?? [];
    run.stats = evt.stats ?? run.stats;
    run.error = evt.error ?? null;
    run.finishedAt = evt.finishedAt;
    run.activeToolExecutions = [];
    run.lastActivity = "";

    // Remove any pending approvals left for this subagent
    this.pendingApprovals = this.pendingApprovals.filter(
      (a) => a.subagentId !== evt.runId,
    );

    const ac = this.streamControllers.get(evt.runId);
    if (ac) {
      this.streamControllers.delete(evt.runId);
      try {
        ac.abort();
      } catch { }
    }
  }

  private upsertPendingApproval(exec: ToolExecutionEvent) {
    const idx = this.pendingApprovals.findIndex((a) => a.callId === exec.callId);
    if (idx >= 0) {
      const next = [...this.pendingApprovals];
      next[idx] = exec;
      this.pendingApprovals = next;
    } else {
      this.pendingApprovals = [...this.pendingApprovals, exec];
    }
  }

  private removePendingApproval(callId: string) {
    if (this.pendingApprovals.some((a) => a.callId === callId)) {
      this.pendingApprovals = this.pendingApprovals.filter((a) => a.callId !== callId);
    }
  }

  markToolApprovalSubmitted(
    callId: string,
    approved: boolean,
    options?: { allowNetwork?: boolean; editedCommand?: string },
  ) {
    this.submittedApprovalCallIds.add(callId);
    this.removePendingApproval(callId);
    for (const run of this.runs) {
      const idx = run.activeToolExecutions.findIndex((t) => t.callId === callId);
      if (idx === -1) continue;
      const prev = run.activeToolExecutions[idx];
      if (prev.status !== "awaiting_approval") continue;
      const next = [...run.activeToolExecutions];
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
      run.activeToolExecutions = next;
      run.lastActivity = summarizeToolActivity(next[idx]);
    }
  }

  markCheckpointReverted(checkpointId: string, callId?: string | null) {
    for (const run of this.runs) {
      if (run.transcript && run.transcript.includes("<tool_execution>")) {
        run.transcript = run.transcript.replace(
          /<tool_execution>([\s\S]*?)<\/tool_execution>/g,
          (full, jsonStr) => {
            try {
              const parsed = JSON.parse(jsonStr);
              if (
                parsed.checkpointId === checkpointId ||
                (callId && parsed.callId === callId)
              ) {
                parsed.reverted = true;
                return `<tool_execution>${JSON.stringify(parsed)}</tool_execution>`;
              }
            } catch { }
            return full;
          },
        );
      }
    }
  }

  /**
   * Reattach to live SSE streams for any running/queued subagents after a page reload
   * or switching back into an actively generating conversation.
   */
  attachRunningStreams() {
    const capturedVersion = this.loadVersion;
    const capturedConvId = this.conversationId;

    for (const run of this.runs) {
      if (!isActiveStatus(run.status)) continue;
      if (this.streamControllers.has(run.id)) continue;

      const ac = new AbortController();
      this.streamControllers.set(run.id, ac);

      void streamSubagentRun(run.id, {
        signal: ac.signal,
        onSnapshot: (snap) => {
          if (this.loadVersion !== capturedVersion || this.conversationId !== capturedConvId) {
            return;
          }
          const target = this.runs.find((r) => r.id === run.id);
          if (!target) return;
          target.status = snap.run.status;
          target.report = snap.run.report;
          target.filesChanged = snap.run.filesChanged ?? [];
          target.stats = snap.run.stats ?? target.stats;
          target.error = snap.run.error ?? null;
          target.finishedAt = snap.run.finishedAt ?? null;
          target.transcript = snap.transcript || "";
          target.transcriptLoaded = true;
          target.activeToolExecutions = snap.activeToolExecutions ?? [];
          for (const exec of target.activeToolExecutions) {
            if (exec.status === "awaiting_approval" && !this.submittedApprovalCallIds.has(exec.callId)) {
              this.upsertPendingApproval(exec);
            }
          }
        },
        onEvent: (evt) => {
          if (this.loadVersion !== capturedVersion || this.conversationId !== capturedConvId) {
            return;
          }
          this.handleEvent(evt, "direct");
        },
        onFinished: (evt) => {
          if (this.loadVersion !== capturedVersion || this.conversationId !== capturedConvId) {
            return;
          }
          this.handleFinished(evt);
        },
        onDone: () => {
          if (this.streamControllers.get(run.id) === ac) {
            this.streamControllers.delete(run.id);
          }
        },
        onError: (message) => {
          if (this.streamControllers.get(run.id) === ac) {
            this.streamControllers.delete(run.id);
          }
          if (this.loadVersion !== capturedVersion || this.conversationId !== capturedConvId) {
            return;
          }
          const target = this.runs.find((r) => r.id === run.id);
          if (!target) return;
          target.error = message;
          if (isActiveStatus(target.status)) {
            target.status = "error";
            target.finishedAt = target.finishedAt ?? Date.now();
            target.activeToolExecutions = [];
            target.lastActivity = "";
            this.pendingApprovals = this.pendingApprovals.filter((a) => a.subagentId !== run.id);
          }
        },
      });
    }
  }

  async interruptRun(runId: string) {
    try {
      await interruptSubagent(runId);
    } catch (err) {
      console.error("[subagentStore] Failed to interrupt subagent:", err);
    }
  }

  async stopRun(runId: string) {
    try {
      await stopSubagent(runId);
    } catch (err) {
      console.error("[subagentStore] Failed to stop subagent:", err);
    }
  }

  markAllRunningCancelled() {
    this.detachAllStreams();
    this.pendingApprovals = [];
    const now = Date.now();
    for (const run of this.runs) {
      if (isActiveStatus(run.status)) {
        run.status = "cancelled";
        run.finishedAt = now;
        run.activeToolExecutions = [];
        run.lastActivity = "";
      }
    }
  }
}

export const subagentStore = new SubagentStore();

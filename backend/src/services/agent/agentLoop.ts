import fs from "node:fs";
import type { ApiAdapter } from "../../adapters/types.js";
import type {
  LoopDetectionSensitivity,
  SubagentFileChange,
  SubagentRunStats,
  SubagentStatus,
} from "../../types.js";
import { builtInToolRegistry } from "../builtinTools/index.js";
import type { BuiltInToolContext, BuiltInToolResult, ToolMediaAttachment } from "../builtinTools/types.js";
import { mcpManager, type McpToolDefinition } from "../mcp.js";
import {
  applyContextOverflowPolicy,
  compactStaleToolOutputs,
  estimateMessagesTokens,
  estimateToolDefinitionsTokens,
} from "../contextWindow.js";
import { subscribeApprovalTiming } from "../toolApproval.js";
import {
  closeUnclosedTags,
  extractTextToolCalls,
  runGenerationPass,
} from "./generationPass.js";
import {
  applyLoopRecoveryToBuildParams,
  appendTransientNote,
  buildWrapUpNote,
  hasCompactedToolOutputs,
  MAX_LOOP_RECOVERIES_PER_TURN,
  MAX_LOOP_RETRIES_PER_PASS,
  SKIPPED_TOOL_CALL_MESSAGE,
  StreamLoopDetector,
  ToolLedger,
  ToolLoopTracker,
  type RunInterruptHandle,
  type StreamLoopDetection,
  type WrapUpCause,
} from "./loopDetector.js";

export type SubagentLoopEvent =
  | { kind: "delta"; text: string }
  | { kind: "transcript_replace"; transcript: string; clearCallIds?: string[] }
  | { kind: "tool_execution"; execution: Record<string, any> }
  | { kind: "tool_progress"; progress: Record<string, any> }
  | { kind: "status"; status: SubagentStatus; startedAt?: number }
  | { kind: "passthrough"; eventType: string; payload: Record<string, any> };

export interface RunAgentLoopOptions {
  runId: string;
  title: string;
  conversationId: string;
  adapter: ApiAdapter;
  buildParams: {
    backend: any;
    modelId: string;
    extraParams?: Record<string, any>;
    temperature?: number;
    onConfigFix?: (fixes: Record<string, any>) => void;
  };
  initialMessages: any[];
  toolDefinitions: any[];
  allowedBuiltInToolNames: Set<string>;
  builtInCtx: BuiltInToolContext;
  mcpTools: McpToolDefinition[];
  contextLimit: number | null;
  getContextLimit?: () => number | null;
  completionReserve?: number;
  overflowBehavior?: string;
  maxToolRounds: number;
  /** Wall-clock timeout in ms; <= 0 disables the timeout completely. */
  timeoutMs: number;
  loopDetection?: {
    enabled: boolean;
    sensitivity: LoopDetectionSensitivity;
  };
  /** Manual loop-recovery handle; requesting it aborts and discards the current pass, then retries with tools enabled and a recovery nudge. */
  interrupt?: RunInterruptHandle;
  abortController: AbortController;
  getAbortReason?: () => "stopped_by_user" | "timeout" | "cancelled" | null;
  onTimeout?: () => void;
  onEvent?: (ev: SubagentLoopEvent) => void;
  executeBuiltInTool?: (
    name: string,
    args: Record<string, any>,
    ctx: BuiltInToolContext
  ) => Promise<BuiltInToolResult>;
  executeMcpTool?: (
    name: string,
    args: Record<string, any>,
    opts: { signal?: AbortSignal; onProgress?: (evt: Record<string, any>) => void }
  ) => Promise<BuiltInToolResult>;
}

export interface RunAgentLoopResult {
  finalContent: string;
  transcriptContent: string;
  filesChanged: SubagentFileChange[];
  stats: SubagentRunStats;
  status: SubagentStatus;
  error: string | null;
}

const TOOL_TIMEOUT_MS = 120_000;
const MAX_LENGTH_CONTINUATIONS = 4;
const DELTA_FLUSH_MS = 100;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

function stripThinkingBlocks(text: string): string {
  if (!text) return "";
  return text
    .replace(/<context_notice>[\s\S]*?<\/context_notice>/gi, "")
    .replace(/<(?:think|thought|reason|reasoning)>[\s\S]*?<\/(?:think|thought|reason|reasoning)>/gi, "")
    .replace(/<(?:think|thought|reason|reasoning)>[\s\S]*$/gi, "")
    .trim();
}

function recordFileChange(
  map: Map<string, SubagentFileChange>,
  toolName: string,
  args: Record<string, any>,
  result: BuiltInToolResult
) {
  if (result.isError) return;
  let action: SubagentFileChange["action"] | null = null;
  let filePath = "";

  if (toolName === "workspace_write") {
    action = "write";
    filePath = typeof args.path === "string" ? args.path.trim() : "";
  } else if (toolName === "workspace_edit") {
    action = "edit";
    filePath = typeof args.path === "string" ? args.path.trim() : "";
  } else if (toolName === "workspace_delete") {
    action = "delete";
    filePath = typeof args.path === "string" ? args.path.trim() : "";
  } else if (toolName === "workspace_rename") {
    action = "rename";
    filePath = typeof args.to_path === "string" ? args.to_path.trim() : "";
  } else if (toolName === "create_artifact" || toolName === "write_file" || toolName === "edit_file") {
    action = "artifact";
    filePath = typeof args.filename === "string" ? args.filename.trim() : "";
  }

  if (!action || !filePath) return;

  const existing = map.get(filePath);
  if (existing) {
    existing.action = action;
    if (result.diffStats) {
      existing.diffStats = {
        added: (existing.diffStats?.added ?? 0) + (result.diffStats.added ?? 0),
        removed: (existing.diffStats?.removed ?? 0) + (result.diffStats.removed ?? 0),
      };
    }
    if (result.checkpointId) {
      existing.checkpointId = result.checkpointId;
    }
  } else {
    map.set(filePath, {
      path: filePath,
      action,
      ...(result.diffStats ? { diffStats: { ...result.diffStats } } : {}),
      ...(result.checkpointId ? { checkpointId: result.checkpointId } : {}),
    });
  }
}

export async function runAgentLoop(opts: RunAgentLoopOptions): Promise<RunAgentLoopResult> {
  const {
    runId,
    title,
    conversationId,
    adapter,
    buildParams,
    initialMessages,
    allowedBuiltInToolNames,
    builtInCtx,
    mcpTools,
    contextLimit,
    completionReserve = 2048,
    overflowBehavior = "truncate_middle",
    maxToolRounds,
    timeoutMs,
    loopDetection,
    interrupt,
    abortController,
    getAbortReason,
    onTimeout,
    onEvent,
    executeBuiltInTool = (name, args, ctx) => builtInToolRegistry.executeTool(name, args, ctx),
    executeMcpTool = (name, args, callOpts) => mcpManager.callTool(name, args, callOpts),
  } = opts;

  let toolDefinitions = [...opts.toolDefinitions];
  let effectiveContextLimit = contextLimit;
  let currentMessages = [...initialMessages];
  let transcriptContent = "";
  let lastNonEmptyReport = "";
  let lastPassReport = "";
  let streamError: string | null = null;
  let toolRound = 0;
  let totalToolCalls = 0;
  let passCount = 0;
  let lengthContinuations = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let lastPassPromptTokens: number | undefined;
  let totalGenerationMs = 0;
  let timedOut = false;

  const startTime = Date.now();
  const filesChangedMap = new Map<string, SubagentFileChange>();
  const executedToolCallsInTurn = new Map<string, string>();
  let lastRoundToolCallKeys = new Set<string>();
  const callPrefix = `sub_${runId}_`;

  // Isolated per-subagent "approve all writes" state
  let subagentTurnWriteApproved = false;

  // Pauseable wall-clock timeout that excludes user approval wait time (disabled when timeoutMs <= 0)
  const timeoutEnabled = typeof timeoutMs === "number" && timeoutMs > 0;
  let remainingTimeoutMs = timeoutEnabled ? Math.max(1000, timeoutMs) : 0;
  let timerStartedAt: number | null = null;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const activeApprovalStarts = new Map<string, number>();
  const callApprovalWaitMs = new Map<string, number>();
  let totalApprovalWaitMs = 0;
  let approvalPauseStartedAt: number | null = null;

  const stopTimeoutTimer = () => {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    if (timerStartedAt !== null) {
      remainingTimeoutMs = Math.max(0, remainingTimeoutMs - (Date.now() - timerStartedAt));
      timerStartedAt = null;
    }
  };

  const startTimeoutTimer = () => {
    if (!timeoutEnabled || timeoutHandle || abortController.signal.aborted || activeApprovalStarts.size > 0) return;
    if (remainingTimeoutMs <= 0) {
      timedOut = true;
      onTimeout?.();
      if (!abortController.signal.aborted) abortController.abort();
      return;
    }
    timerStartedAt = Date.now();
    timeoutHandle = setTimeout(() => {
      timeoutHandle = null;
      timerStartedAt = null;
      remainingTimeoutMs = 0;
      timedOut = true;
      onTimeout?.();
      if (!abortController.signal.aborted) abortController.abort();
    }, remainingTimeoutMs);
  };

  const unsubscribeApprovalTiming = subscribeApprovalTiming(conversationId, {
    onStart: (cid, at) => {
      if (!cid.startsWith(callPrefix)) return;
      activeApprovalStarts.set(cid, at);
      if (approvalPauseStartedAt === null) {
        approvalPauseStartedAt = at;
      }
      stopTimeoutTimer();
    },
    onEnd: (cid, at, waitMs) => {
      if (!cid.startsWith(callPrefix)) return;
      activeApprovalStarts.delete(cid);
      callApprovalWaitMs.set(cid, (callApprovalWaitMs.get(cid) ?? 0) + waitMs);
      if (activeApprovalStarts.size === 0 && approvalPauseStartedAt !== null) {
        totalApprovalWaitMs += Math.max(0, at - approvalPauseStartedAt);
        approvalPauseStartedAt = null;
        startTimeoutTimer();
      }
    },
  });

  startTimeoutTimer();

  // Throttled delta emitter producing exact tagged transcript text
  let pendingDelta = "";
  let deltaFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let liveOobThinkOpen = false;

  const flushPendingDelta = () => {
    if (deltaFlushTimer) {
      clearTimeout(deltaFlushTimer);
      deltaFlushTimer = null;
    }
    if (pendingDelta) {
      const chunk = pendingDelta;
      pendingDelta = "";
      onEvent?.({ kind: "delta", text: chunk });
    }
  };

  const pushLiveDelta = (text: string) => {
    if (!text) return;
    pendingDelta += text;
    if (!deltaFlushTimer) {
      deltaFlushTimer = setTimeout(flushPendingDelta, DELTA_FLUSH_MS);
    }
  };

  const subagentEmitEvent = (type: string, payload: Record<string, any>) => {
    flushPendingDelta();
    if (type === "tool_execution") {
      onEvent?.({
        kind: "tool_execution",
        execution: {
          ...payload,
          type: "tool_execution",
          subagentId: runId,
          subagentTitle: title,
        },
      });
    } else if (type === "tool_progress") {
      onEvent?.({
        kind: "tool_progress",
        progress: {
          ...payload,
          type: "tool_progress",
          subagentId: runId,
          subagentTitle: title,
        },
      });
    } else {
      onEvent?.({ kind: "passthrough", eventType: type, payload });
    }
  };

  const effectiveCtxBase: BuiltInToolContext = {
    ...builtInCtx,
    conversationId,
    isSubagent: true,
    subagentId: runId,
    subagentTitle: title,
    abortSignal: abortController.signal,
    isTurnWriteApproved: () => subagentTurnWriteApproved,
    markTurnWriteApproved: () => {
      subagentTurnWriteApproved = true;
    },
    emitEvent: subagentEmitEvent,
  };

  let hitRoundLimit = false;
  const loopEnabled = loopDetection?.enabled ?? true;
  const loopSensitivity = loopDetection?.sensitivity ?? "balanced";
  const toolLoopTracker = new ToolLoopTracker(loopSensitivity);
  const toolLedger = new ToolLedger();
  let passLoopRetries = 0;
  let totalLoopRecoveries = 0;
  let pendingLoopRecovery: { detection: StreamLoopDetection; attempt: number } | null = null;
  let disableSamplingNudgeForPass = false;
  /** When set, the next pass runs with tools disabled and must produce the final report. */
  let wrapUp: { cause: WrapUpCause; detail?: string } | null = null;
  /** Soft "you have used a lot of rounds" reminders at every multiple of this many rounds. */
  const BUDGET_NUDGE_EVERY_ROUNDS = 40;
  let nextBudgetNudgeRound = BUDGET_NUDGE_EVERY_ROUNDS;

  const appendSubagentNotice = (kind: "loop_recovered" | "loop_stopped", message: string) => {
    const noticeTag = `<context_notice>${JSON.stringify({ kind, message })}</context_notice>\n\n`;
    transcriptContent += noticeTag;
    return noticeTag;
  };

  try {
    while (!abortController.signal.aborted) {
      if (opts.getContextLimit) {
        const latestLimit = opts.getContextLimit();
        if (typeof latestLimit === "number" && latestLimit > 0) {
          effectiveContextLimit = latestLimit;
        }
      }

      // Compact stale tool outputs when nearing context budget
      if (effectiveContextLimit && effectiveContextLimit > 0 && overflowBehavior !== "stop") {
        const safetyReserve = Math.max(256, Math.ceil(effectiveContextLimit * 0.1));
        const promptBudget = Math.max(256, effectiveContextLimit - completionReserve - safetyReserve);
        const estTokens =
          estimateMessagesTokens(currentMessages) + estimateToolDefinitionsTokens(toolDefinitions);
        if (estTokens >= Math.floor(promptBudget * 0.75)) {
          // Keep more recent rounds verbatim than the main chat: subagents have no LLM summary
          // checkpoint, so aggressive stubbing makes them forget what they just read and re-search.
          const stale = compactStaleToolOutputs(currentMessages, { keepRecentToolRounds: 6 });
          if (stale.compactedCount > 0) {
            currentMessages = stale.messages;
          }
        }
      }

      const trimResult = applyContextOverflowPolicy({
        messages: currentMessages,
        toolDefinitions,
        contextLimit: effectiveContextLimit,
        completionReserve,
        behavior: overflowBehavior as any,
        allowHardTruncate: overflowBehavior !== "stop",
      });

      if (trimResult.action === "impossible_fit" || trimResult.action === "stop") {
        streamError = trimResult.reason || "Subagent context length limit exceeded.";
        break;
      }

      currentMessages = trimResult.messages;
      if (trimResult.prunedToolCount > 0) {
        toolDefinitions = trimResult.toolDefinitions;
      }

      // Transient (never persisted) guidance appended to the last tool/user message of this pass only.
      const transientNotes: string[] = [];
      if (toolLedger.size > 0 && hasCompactedToolOutputs(currentMessages)) {
        transientNotes.push(toolLedger.render());
      }
      if (!wrapUp && toolRound >= nextBudgetNudgeRound) {
        nextBudgetNudgeRound = (Math.floor(toolRound / BUDGET_NUDGE_EVERY_ROUNDS) + 1) * BUDGET_NUDGE_EVERY_ROUNDS;
        transientNotes.push(
          `[Budget reminder: you have used ${toolRound} tool rounds on this task. Unless you are making clear, concrete progress, stop exploring now and write your final report from what you already know.]`
        );
      }
      if (wrapUp) {
        transientNotes.push(buildWrapUpNote(wrapUp.cause, wrapUp.detail));
      }
      const passMessages =
        transientNotes.length > 0 ? appendTransientNote(currentMessages, transientNotes.join("\n\n")) : currentMessages;

      const passToolDefinitions = wrapUp ? [] : toolDefinitions;
      const basePassParams = {
        ...buildParams,
        messages: passMessages,
        extraParams: {
          ...(buildParams.extraParams ?? {}),
          ...(passToolDefinitions.length > 0 ? { tools: passToolDefinitions } : {}),
        },
        onConfigFix: (fixes: Record<string, any>) => {
          if (typeof fixes.ctx_length === "number" && fixes.ctx_length > 0) {
            effectiveContextLimit = fixes.ctx_length;
          }
          buildParams.onConfigFix?.(fixes);
        },
      };
      const passParams = pendingLoopRecovery
        ? applyLoopRecoveryToBuildParams({
            buildParams: basePassParams,
            adapterId: adapter.id,
            detection: pendingLoopRecovery.detection,
            attempt: pendingLoopRecovery.attempt,
            maxAttempts: MAX_LOOP_RETRIES_PER_PASS,
            disableSamplingNudge: disableSamplingNudgeForPass,
          })
        : basePassParams;

      const nextRoundNum = toolRound + 1;
      liveOobThinkOpen = false;
      const streamLoopDetector = loopEnabled ? new StreamLoopDetector(loopSensitivity) : undefined;

      const passStart = Date.now();
      const pass = await runGenerationPass({
        adapter,
        buildParams: passParams,
        abortController,
        loopDetector: streamLoopDetector,
        interruptSignal: interrupt?.signal,
        allocateCallId: (_rawId, idx) => `${callPrefix}r${nextRoundNum}_${idx}`,
        onChunk: (sseChunk) => {
          try {
            const parsed = JSON.parse(sseChunk);
            const delta = parsed?.choices?.[0]?.delta;
            if (!delta) return;
            if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
              if (!liveOobThinkOpen) {
                liveOobThinkOpen = true;
                pushLiveDelta("<think>\n");
              }
              pushLiveDelta(delta.reasoning_content);
            }
            if (typeof delta.content === "string" && delta.content) {
              if (liveOobThinkOpen) {
                liveOobThinkOpen = false;
                pushLiveDelta("\n</think>\n");
              }
              pushLiveDelta(delta.content);
            }
          } catch { }
        },
      });

      // Manual "break the loop": act just like automatic loop detection — discard ONLY the
      // interrupted pass, clear UI, and retry the pass with tools still enabled and a recovery nudge.
      if (pass.interrupted && !abortController.signal.aborted) {
        if (deltaFlushTimer) {
          clearTimeout(deltaFlushTimer);
          deltaFlushTimer = null;
        }
        pendingDelta = "";
        liveOobThinkOpen = false;
        passCount++;
        if (pass.usageStats) {
          if (typeof pass.usageStats.promptTokens === "number") {
            totalPromptTokens += pass.usageStats.promptTokens;
            lastPassPromptTokens = pass.usageStats.promptTokens;
          }
          if (typeof pass.usageStats.completionTokens === "number") {
            totalCompletionTokens += pass.usageStats.completionTokens;
          }
        }
        totalGenerationMs += pass.generationMs ?? Math.max(0, Date.now() - passStart);
        interrupt?.consume();
        passLoopRetries++;
        totalLoopRecoveries++;
        const manualDetection: StreamLoopDetection = {
          channel: "content",
          reason: "exact_repeat",
          summary: "manual loop break requested",
          sample: "",
          repeatCount: 1,
          unitLength: 0,
        };
        console.warn(`[subagent:${runId}] Manual loop break requested; clearing pass and restarting (${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`);
        appendSubagentNotice(
          "loop_recovered",
          `Loop break requested: cleared pass and restarted (attempt ${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`
        );
        onEvent?.({ kind: "transcript_replace", transcript: transcriptContent });
        pendingLoopRecovery = { detection: manualDetection, attempt: passLoopRetries };
        continue;
      }

      // Handle mid-pass streaming repetition loop: discard ONLY this looped pass, clear UI, and retry.
      if (pass.loopDetected && !abortController.signal.aborted) {
        if (deltaFlushTimer) {
          clearTimeout(deltaFlushTimer);
          deltaFlushTimer = null;
        }
        pendingDelta = "";
        liveOobThinkOpen = false;
        passCount++;
        if (pass.usageStats) {
          if (typeof pass.usageStats.promptTokens === "number") {
            totalPromptTokens += pass.usageStats.promptTokens;
            lastPassPromptTokens = pass.usageStats.promptTokens;
          }
          if (typeof pass.usageStats.completionTokens === "number") {
            totalCompletionTokens += pass.usageStats.completionTokens;
          }
        }
        totalGenerationMs += pass.generationMs ?? Math.max(0, Date.now() - passStart);
        passLoopRetries++;
        totalLoopRecoveries++;

        if (
          passLoopRetries <= MAX_LOOP_RETRIES_PER_PASS &&
          totalLoopRecoveries <= MAX_LOOP_RECOVERIES_PER_TURN
        ) {
          console.warn(
            `[subagent:${runId}] Stream loop detected (${pass.loopDetected.summary}); clearing pass and restarting (${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`
          );
          appendSubagentNotice(
            "loop_recovered",
            `Loop detected (${pass.loopDetected.summary}): cleared and restarted (attempt ${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`
          );
          onEvent?.({ kind: "transcript_replace", transcript: transcriptContent });
          pendingLoopRecovery = { detection: pass.loopDetected, attempt: passLoopRetries };
          continue;
        } else {
          console.warn(
            `[subagent:${runId}] Stream loop persisted after retries (${pass.loopDetected.summary}); stopping gracefully.`
          );
          appendSubagentNotice(
            "loop_stopped",
            `Stopped after repeated loops (${pass.loopDetected.summary}).`
          );
          onEvent?.({ kind: "transcript_replace", transcript: transcriptContent });
          break;
        }
      }

      // If a loop-retry pass was rejected with HTTP 400 (e.g. provider rejected penalty params),
      // immediately retry once without sampling nudges.
      if (
        pendingLoopRecovery &&
        !disableSamplingNudgeForPass &&
        pass.streamError &&
        pass.httpStatus === 400 &&
        !pass.content &&
        pass.toolCalls.length === 0 &&
        !abortController.signal.aborted
      ) {
        if (deltaFlushTimer) {
          clearTimeout(deltaFlushTimer);
          deltaFlushTimer = null;
        }
        pendingDelta = "";
        liveOobThinkOpen = false;
        disableSamplingNudgeForPass = true;
        continue;
      }

      passLoopRetries = 0;
      pendingLoopRecovery = null;
      disableSamplingNudgeForPass = false;

      if (liveOobThinkOpen) {
        liveOobThinkOpen = false;
        pushLiveDelta("\n</think>\n");
      }
      flushPendingDelta();

      passCount++;
      if (!pass.streamError || (pass.content || pass.reasoning || pass.toolCalls.length)) {
        totalGenerationMs += pass.generationMs ?? Math.max(0, Date.now() - passStart);
      }
      if (pass.streamError) {
        streamError = pass.streamError;
      }
      if (pass.usageStats) {
        if (typeof pass.usageStats.promptTokens === "number") {
          totalPromptTokens += pass.usageStats.promptTokens;
          lastPassPromptTokens = pass.usageStats.promptTokens;
        }
        if (typeof pass.usageStats.completionTokens === "number") {
          totalCompletionTokens += pass.usageStats.completionTokens;
        }
      }

      if (pass.content) {
        transcriptContent += pass.content;
      }

      // Fallback text tool call parsing
      if (pass.toolCalls.length === 0 && (pass.content || pass.reasoning)) {
        const allowedNames = new Set<string>(
          toolDefinitions.map((t) => t?.function?.name).filter(Boolean)
        );
        const fallbackCalls: any[] = [];
        const hadThinkInPassContent = /<(?:think|thought|reason|reasoning)>/i.test(pass.content);
        if (pass.content) {
          const fallback = extractTextToolCalls(pass.content, allowedNames);
          if (fallback.toolCalls.length > 0) {
            fallbackCalls.push(...fallback.toolCalls);
            const beforeLen = transcriptContent.length - pass.content.length;
            transcriptContent = transcriptContent.slice(0, beforeLen) + fallback.cleanContent;
            pass.content = fallback.cleanContent;
          }
        }
        if (pass.reasoning && !hadThinkInPassContent) {
          const fallback = extractTextToolCalls(pass.reasoning, allowedNames);
          if (fallback.toolCalls.length > 0) {
            fallbackCalls.push(...fallback.toolCalls);
            pass.reasoning = fallback.cleanContent;
          }
        } else if (pass.reasoning && fallbackCalls.length > 0) {
          pass.reasoning = extractTextToolCalls(pass.reasoning, allowedNames).cleanContent;
        }
        if (fallbackCalls.length > 0) {
          pass.toolCalls = fallbackCalls;
        }
      }

      const strippedPass = stripThinkingBlocks(pass.content);
      lastPassReport = strippedPass;
      if (strippedPass) {
        lastNonEmptyReport = strippedPass;
      }

      // Wrap-up pass: tools are disabled, so ignore any tool call the model still tries to emit.
      if (wrapUp) {
        pass.toolCalls = [];
      }

      if (pass.toolCalls.length === 0) {
        if (
          !pass.streamError &&
          pass.doneReason === "length" &&
          pass.content.trim().length > 0 &&
          lengthContinuations < MAX_LENGTH_CONTINUATIONS &&
          !abortController.signal.aborted
        ) {
          lengthContinuations++;
          currentMessages.push({ role: "assistant", content: pass.content });
          currentMessages.push({
            role: "user",
            content:
              "Continue seamlessly from the exact point where your previous output was cut off. Do not repeat text you already wrote.",
          });
          continue;
        }
        break;
      }

      if (toolRound >= maxToolRounds) {
        hitRoundLimit = true;
        if (!wrapUp && !abortController.signal.aborted) {
          // Out of budget: force a tools-disabled pass so the run still returns a useful report.
          wrapUp = { cause: "round_budget" };
          continue;
        }
        break;
      }

      toolRound++;
      const currentRoundToolCallKeys = new Set<string>();
      const resolvedRoundToolCalls = pass.toolCalls.map((tc, idx) => ({
        ...tc,
        callId: `${callPrefix}r${toolRound}_${idx}`,
      }));

      currentMessages.push({
        role: "assistant",
        content: pass.content || "",
        tool_calls: resolvedRoundToolCalls.map((tc) => ({
          id: tc.callId,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      });

      const roundMediaAttachments: ToolMediaAttachment[] = [];
      let haltedByToolLoop = false;
      let haltDetail = "";
      const answeredCallIds = new Set<string>();

      for (const tc of resolvedRoundToolCalls) {
        if (abortController.signal.aborted) break;
        // Manual "break loop": stop executing the rest of this round; the next pass handles the interrupt.
        if (interrupt?.requested) break;

        const toolExecStartedAt = Date.now();
        const callId = tc.callId;
        const builtInTool = allowedBuiltInToolNames.has(tc.name)
          ? builtInToolRegistry.getTool(tc.name)
          : undefined;
        const isBuiltIn = Boolean(builtInTool);
        const isMcp = mcpTools.some((t) => t.name === tc.name);
        const isCacheable = !isBuiltIn || builtInTool?.cacheable !== false;
        const toolCallKey = `${tc.name}::${JSON.stringify(tc.arguments)}`;

        const isDuplicateCall =
          !tc.parseError &&
          isCacheable &&
          executedToolCallsInTurn.has(toolCallKey) &&
          (isBuiltIn || lastRoundToolCallKeys.has(toolCallKey));

        let result: BuiltInToolResult;
        let blockedByToolLoop = false;

        if (abortController.signal.aborted) {
          result = { content: "Cancelled.", isError: true };
        } else if (tc.parseError) {
          result = { content: tc.parseError, isError: true };
        } else if (isDuplicateCall) {
          const prevResult = executedToolCallsInTurn.get(toolCallKey) || "";
          result = {
            content: `[Notice: Tool '${tc.name}' with identical arguments was already executed. Result was: ${prevResult}. Use the existing result.]`,
            isError: false,
          };
        } else if (loopEnabled) {
          const loopCheck = toolLoopTracker.checkBeforeExecute(tc.name, tc.arguments);
          if (loopCheck.detected) {
            blockedByToolLoop = true;
            result = {
              content: loopCheck.feedbackMessage || "[Loop Detected] Tool call blocked to break repetition cycle.",
              isError: true,
            };
            if (loopCheck.action === "halt") {
              haltedByToolLoop = true;
              haltDetail = loopCheck.summary ?? "";
              const notice = appendSubagentNotice(
                "loop_stopped",
                `Tool use stopped after persistent tool loop (${loopCheck.summary}); asking for a final report.`
              );
              pushLiveDelta(notice);
              flushPendingDelta();
            } else {
              const notice = appendSubagentNotice(
                "loop_recovered",
                `Tool loop detected (${loopCheck.summary}): blocked call and prompted a different approach.`
              );
              pushLiveDelta(notice);
              flushPendingDelta();
            }
          } else {
            result = undefined as any;
          }
        } else {
          result = undefined as any;
        }

        if (result !== undefined) {
          // Already resolved (aborted, parseError, duplicate, or loop-blocked)
        } else if (isBuiltIn) {
          totalToolCalls++;
          const approvalMode = effectiveCtxBase.workspaceApprovalMode ?? "auto";
          const isWorkspaceApprovalTool =
            (tc.name === "workspace_run" && approvalMode !== "never") ||
            (approvalMode === "ask" &&
              !subagentTurnWriteApproved &&
              (tc.name === "workspace_write" ||
                tc.name === "workspace_edit" ||
                tc.name === "workspace_delete" ||
                tc.name === "workspace_rename"));

          if (!isWorkspaceApprovalTool) {
            onEvent?.({
              kind: "tool_execution",
              execution: {
                type: "tool_execution",
                callId,
                toolName: tc.name,
                args: tc.arguments,
                cacheable: isCacheable,
                status: "executing",
                subagentId: runId,
                subagentTitle: title,
              },
            });
          }

          const mayAwaitApproval =
            (tc.name === "workspace_run" && approvalMode !== "never") ||
            (builtInTool?.category === "workspace" && approvalMode === "ask");
          const effectiveTimeoutMs = mayAwaitApproval ? 10 * 60_000 : TOOL_TIMEOUT_MS;

          try {
            result = await withTimeout(
              executeBuiltInTool(tc.name, tc.arguments, {
                ...effectiveCtxBase,
                callId,
                abortSignal: abortController.signal,
              }),
              effectiveTimeoutMs,
              tc.name
            );
          } catch (err) {
            result = {
              content: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        } else if (isMcp) {
          totalToolCalls++;
          onEvent?.({
            kind: "tool_execution",
            execution: {
              type: "tool_execution",
              callId,
              toolName: tc.name,
              args: tc.arguments,
              cacheable: isCacheable,
              status: "executing",
              subagentId: runId,
              subagentTitle: title,
            },
          });
          try {
            result = await withTimeout(
              executeMcpTool(tc.name, tc.arguments, {
                signal: abortController.signal,
                onProgress: (evt) => {
                  onEvent?.({
                    kind: "tool_progress",
                    progress: {
                      type: "tool_progress",
                      callId,
                      toolName: tc.name,
                      args: tc.arguments,
                      subagentId: runId,
                      subagentTitle: title,
                      ...evt,
                    },
                  });
                },
              }),
              TOOL_TIMEOUT_MS,
              tc.name
            );
          } catch (err) {
            result = {
              content: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        } else {
          result = {
            content: `Error: Tool '${tc.name}' is not available to this subagent.`,
            isError: true,
          };
        }

        const isCancelled = abortController.signal.aborted;
        const toolStatus = isCancelled ? "cancelled" : result.isError ? "error" : "completed";
        const waitForCall = callApprovalWaitMs.get(callId) ?? 0;

        const toolExecPayload: Record<string, any> = {
          callId,
          toolName: tc.name,
          args: tc.arguments,
          cacheable: isCacheable,
          ...(isCancelled ? {} : { result: result.content }),
          ...(result.checkpointId ? { checkpointId: result.checkpointId } : {}),
          ...(result.diffPreview ? { diffPreview: result.diffPreview } : {}),
          ...(result.diffStats ? { diffStats: result.diffStats } : {}),
          ...(result.commandPreview ? { commandPreview: result.commandPreview } : {}),
          ...(result.originalCommand ? { originalCommand: result.originalCommand } : {}),
          ...(result.commandEdited ? { commandEdited: true } : {}),
          ...(result.sandboxKind ? { sandboxKind: result.sandboxKind } : {}),
          ...(result.sandboxReadOnly !== undefined ? { sandboxReadOnly: result.sandboxReadOnly } : {}),
          ...(result.allowNetwork !== undefined ? { allowNetwork: result.allowNetwork } : {}),
          ...(result.cwd ? { cwd: result.cwd } : {}),
          durationMs: Math.max(0, Date.now() - toolExecStartedAt - waitForCall),
          status: toolStatus,
          subagentId: runId,
          subagentTitle: title,
        };

        if (!result.isError && !isCancelled && !isDuplicateCall) {
          executedToolCallsInTurn.set(toolCallKey, result.content);
          recordFileChange(filesChangedMap, tc.name, tc.arguments, result);
        }

        if (loopEnabled && !isCancelled && !isDuplicateCall && !blockedByToolLoop) {
          toolLoopTracker.recordResult(tc.name, tc.arguments, Boolean(result.isError), result.content);
        }
        if (!isCancelled && !isDuplicateCall && !blockedByToolLoop) {
          toolLedger.add(toolRound, tc.name, tc.arguments, Boolean(result.isError), result.content);
        }

        currentRoundToolCallKeys.add(toolCallKey);

        if (!isDuplicateCall) {
          transcriptContent += `\n<tool_execution>${JSON.stringify(toolExecPayload)}</tool_execution>\n`;
          onEvent?.({
            kind: "tool_execution",
            execution: { type: "tool_execution", ...toolExecPayload },
          });
        }

        if (isCancelled) break;

        let finalContent = result.content;
        if (result.isError) {
          finalContent = `[Error executing tool: ${result.content}]\n\nAnalyze the error and adjust arguments or pick another available tool if possible.`;
        } else if (finalContent.length > 30000) {
          const head = finalContent.slice(0, 15000);
          const tail = finalContent.slice(-15000);
          finalContent = `${head}\n\n[Note: Output truncated for LLM context.]\n\n${tail}`;
        }

        if (!result.isError && Array.isArray(result.mediaAttachments) && result.mediaAttachments.length > 0) {
          roundMediaAttachments.push(...result.mediaAttachments);
        }

        currentMessages.push({
          role: "tool",
          content: finalContent,
          tool_call_id: callId,
          name: tc.name,
        });
        answeredCallIds.add(callId);

        if (haltedByToolLoop) break;
      }

      // Every assistant tool_call needs a tool reply or strict chat templates reject the next pass.
      for (const tc of resolvedRoundToolCalls) {
        if (answeredCallIds.has(tc.callId) || abortController.signal.aborted) continue;
        currentMessages.push({
          role: "tool",
          content: SKIPPED_TOOL_CALL_MESSAGE,
          tool_call_id: tc.callId,
          name: tc.name,
        });
        answeredCallIds.add(tc.callId);
      }

      if (interrupt?.requested && !abortController.signal.aborted) {
        interrupt.consume();
        passLoopRetries++;
        totalLoopRecoveries++;
        appendSubagentNotice(
          "loop_recovered",
          `Loop break requested: cleared round and restarted (attempt ${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`
        );
        onEvent?.({ kind: "transcript_replace", transcript: transcriptContent });
        pendingLoopRecovery = {
          detection: {
            channel: "content",
            reason: "exact_repeat",
            summary: "manual loop break requested",
            sample: "",
            repeatCount: 1,
            unitLength: 0,
          },
          attempt: passLoopRetries,
        };
        continue;
      }

      if (haltedByToolLoop && !abortController.signal.aborted) {
        // Instead of dying with no report, force one tools-disabled pass that summarizes progress.
        wrapUp = { cause: "tool_loop", detail: haltDetail };
        continue;
      }

      if (roundMediaAttachments.length > 0 && !abortController.signal.aborted) {
        const mediaParts: any[] = [
          {
            type: "text",
            text: `Attached workspace media requested via workspace_read: ${roundMediaAttachments.map((m) => m.relPath).join(", ")}`,
          },
        ];
        const attachedPaths: string[] = [];
        for (const att of roundMediaAttachments) {
          try {
            if (!fs.existsSync(att.diskPath)) continue;
            const base64 = fs.readFileSync(att.diskPath).toString("base64");
            if (att.kind === "image" || att.kind === "video") {
              mediaParts.push({
                type: "image_url",
                image_url: { url: `data:${att.mimeType};base64,${base64}` },
              });
              attachedPaths.push(att.relPath);
            } else if (att.kind === "audio") {
              mediaParts.push({
                type: "input_audio",
                input_audio: { data: base64, format: att.audioFormat || "wav" },
              });
              attachedPaths.push(att.relPath);
            }
          } catch { }
        }
        if (attachedPaths.length > 0) {
          currentMessages.push({
            role: "user",
            content: mediaParts,
            _ephemeralToolMedia: true,
            _ephemeralToolMediaPaths: attachedPaths,
          });
        }
      }

      lastRoundToolCallKeys = currentRoundToolCallKeys;
    }
  } catch (err) {
    if ((err as any)?.name !== "AbortError") {
      streamError = err instanceof Error ? err.message : String(err);
    }
  } finally {
    stopTimeoutTimer();
    flushPendingDelta();
    unsubscribeApprovalTiming();
  }

  transcriptContent = closeUnclosedTags(transcriptContent);

  let status: SubagentStatus = "completed";
  const reason = getAbortReason?.() ?? null;
  if (timedOut || reason === "timeout") {
    status = "timeout";
  } else if (reason === "stopped_by_user") {
    status = "stopped_by_user";
  } else if (abortController.signal.aborted || reason === "cancelled") {
    status = "cancelled";
  } else if (hitRoundLimit) {
    status = "round_limit";
  } else if (streamError && !lastNonEmptyReport) {
    status = "error";
  } else if (streamError) {
    status = "error";
  }

  const now = Date.now();
  const activeWaitMs =
    totalApprovalWaitMs +
    (approvalPauseStartedAt !== null ? Math.max(0, now - approvalPauseStartedAt) : 0);
  const durationMs = Math.max(0, now - startTime - activeWaitMs);

  const finalContent = lastPassReport || lastNonEmptyReport;
  const tokensPerSecond =
    totalGenerationMs > 0 && totalCompletionTokens > 0
      ? Number((totalCompletionTokens / (totalGenerationMs / 1000)).toFixed(2))
      : undefined;

  return {
    finalContent,
    transcriptContent,
    filesChanged: Array.from(filesChangedMap.values()),
    stats: {
      contextTokens: lastPassPromptTokens,
      promptTokens: totalPromptTokens || undefined,
      completionTokens: totalCompletionTokens || undefined,
      totalTokens:
        totalPromptTokens || totalCompletionTokens
          ? totalPromptTokens + totalCompletionTokens
          : undefined,
      toolCallCount: totalToolCalls,
      passes: passCount,
      durationMs,
      generationMs: totalGenerationMs > 0 ? Math.round(totalGenerationMs) : undefined,
      tokensPerSecond,
    },
    status,
    error: streamError,
  };
}

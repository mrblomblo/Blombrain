import crypto from "node:crypto";
import fs from "node:fs";
import type { FastifyReply, FastifyRequest } from "fastify";
import { getAdapter } from "../../adapters/index.js";
import db from "../../db.js";
import { backendRegistry } from "../../registry.js";
import {
  applyLoopRecoveryToBuildParams,
  appendTransientNote,
  buildWrapUpNote,
  MAX_LOOP_RECOVERIES_PER_TURN,
  MAX_LOOP_RETRIES_PER_PASS,
  RunInterruptHandle,
  SKIPPED_TOOL_CALL_MESSAGE,
  StreamLoopDetector,
  ToolLoopTracker,
  type StreamLoopDetection,
  type WrapUpCause,
} from "../../services/agent/loopDetector.js";
import {
  closeUnclosedTags,
  extractTextToolCalls,
  runGenerationPass,
} from "../../services/agent/generationPass.js";
import type { BuiltInToolResult, ToolMediaAttachment } from "../../services/builtinTools/types.js";
import { resolveEffectiveWorkspace } from "../../services/builtinTools/tools/workspaceUtils.js";
import {
  applyPersistedCompactionToMessages,
  compactMessagesWithLLM,
  getLatestConversationCompaction,
  isUpstreamContextLengthError,
  saveConversationCompaction,
} from "../../services/contextCompaction.js";
import {
  applyContextOverflowPolicy,
  compactStaleToolOutputs,
  estimateMessagesTokens,
  estimateToolDefinitionsTokens,
} from "../../services/contextWindow.js";
import { mcpManager } from "../../services/mcp.js";
import { subagentManager } from "../../services/subagents/subagentManager.js";
import { subscribeApprovalTiming } from "../../services/toolApproval.js";
import {
  MAIN_MODEL_MAX_TOOL_ROUNDS,
  type ConversationSummaryOverrides,
  type MessageRow,
  type ModelSettingRow,
  type SlashToolSelection,
  type SubagentRunStats,
} from "../../types.js";
import { persistChatTurn } from "../conversations/helpers.js";
import { assignAttachmentsToConversation } from "../uploads.js";
import { materializeArtifactCards, withTimeout } from "./historyAndArtifacts.js";
import { assembleChatSystemPromptsAndTools } from "./promptAndAttachments.js";
import {
  activeStreams,
  buildSseCorsHeaders,
  isRawWritable,
  sendJsonError,
  type ActiveStream,
} from "./streamRegistry.js";

export interface ChatCompletionInput {
  model: string;
  messages: Array<{ id?: string; role: string; content: string | any[]; attachments?: string[] }>;
  temperature?: number | null;
  conversationId?: string | null;
  userMessageId?: string | null;
  userParentId?: string | null;
  assistantMessageId?: string | null;
  isContinue?: boolean;
  isReconnect?: boolean;
  attachments?: string[] | null;
  toolsEnabled?: boolean;
  excludedMcps?: string[] | null;
  excludedSkills?: string[] | null;
  forcedTools?: string[] | null;
  forceTools?: string[] | null;
  injectedTools?: SlashToolSelection[] | null;
  memoryEnabled?: boolean | null;
  systemPromptOverride?: string | null;
  samplingOverrides?: ConversationSummaryOverrides | null;
  [key: string]: unknown;
}

export async function executeChatTurn(
  req: FastifyRequest,
  reply: FastifyReply,
  body: ChatCompletionInput,
  conversationId: string,
): Promise<void> {
  const abortController = new AbortController();

  let targetModelId = body.model;
  const settingRow = db
    .prepare("SELECT * FROM model_settings WHERE id = ?")
    .get(body.model) as ModelSettingRow | undefined;
  if (settingRow && settingRow.is_preset && settingRow.base_model_id) {
    targetModelId = settingRow.base_model_id;
  }

  const resolved = backendRegistry.resolveModelId(targetModelId);
  if (!resolved) {
    sendJsonError(
      reply,
      400,
      `Model id "${body.model}" (resolved to "${targetModelId}") doesn't match any configured backend prefix.`,
    );
    return;
  }
  const { backend, rawModelId } = resolved;
  if (!backend.isEnabled) {
    sendJsonError(
      reply,
      409,
      `Backend "${backend.name}" is disabled. Enable it in Settings > Backends to use this model.`,
    );
    return;
  }

  // -----------------------------------------------------------------------
  // 3. Fetch per-conversation excluded MCP/Skill IDs, tools_enabled, memory_enabled, and overrides from DB
  // -----------------------------------------------------------------------
  let excludedMcps: string[] = Array.isArray(body.excludedMcps) ? body.excludedMcps : [];
  let excludedSkills: string[] = Array.isArray(body.excludedSkills) ? body.excludedSkills : [];
  let toolsEnabled = body.toolsEnabled !== undefined ? Boolean(body.toolsEnabled) : true;
  let convMemoryEnabled: boolean | null =
    body.memoryEnabled !== undefined && body.memoryEnabled !== null
      ? Boolean(body.memoryEnabled)
      : null;
  let convSystemPromptOverride: string | null =
    typeof body.systemPromptOverride === "string"
      ? body.systemPromptOverride.trim() || null
      : null;
  let convSamplingOverrides: ConversationSummaryOverrides | null =
    body.samplingOverrides && typeof body.samplingOverrides === "object"
      ? body.samplingOverrides
      : null;

  if (body.conversationId) {
    const convRow = db
      .prepare(
        "SELECT excluded_mcps, excluded_skills, tools_enabled, memory_enabled, system_prompt_override, sampling_overrides FROM conversations WHERE id = ?",
      )
      .get(body.conversationId) as any;
    if (convRow) {
      if (body.excludedMcps === undefined) {
        try {
          excludedMcps = JSON.parse(convRow.excluded_mcps || "[]");
        } catch { }
      }
      if (body.excludedSkills === undefined) {
        try {
          excludedSkills = JSON.parse(convRow.excluded_skills || "[]");
        } catch { }
      }
      if (
        body.toolsEnabled === undefined &&
        convRow.tools_enabled !== undefined &&
        convRow.tools_enabled !== null
      ) {
        toolsEnabled = Boolean(convRow.tools_enabled);
      }
      if (
        convMemoryEnabled === null &&
        convRow.memory_enabled !== undefined &&
        convRow.memory_enabled !== null
      ) {
        convMemoryEnabled = Boolean(convRow.memory_enabled);
      }
      if (convSystemPromptOverride === null && convRow.system_prompt_override) {
        convSystemPromptOverride = String(convRow.system_prompt_override).trim() || null;
      }
      if (convSamplingOverrides === null && convRow.sampling_overrides) {
        try {
          convSamplingOverrides = JSON.parse(convRow.sampling_overrides);
        } catch { }
      }
    }
  }

  // Extract user query for routing
  const lastUserMsg = [...body.messages].reverse().find((m) => m.role === "user");
  const fallbackOriginalUserContent: string =
    typeof lastUserMsg?.content === "string"
      ? lastUserMsg.content
      : Array.isArray(lastUserMsg?.content)
        ? (lastUserMsg.content.find((p: any) => p.type === "text")?.text ?? "")
        : "";

  // Extract forced tools if supplied by frontend
  const forcedTools: string[] = Array.isArray(body.forcedTools)
    ? body.forcedTools
    : Array.isArray(body.forceTools)
      ? body.forceTools
      : [];

  const isContinue = !!body.isContinue;
  let contextLimit = settingRow?.ctx_length ?? null;

  let userMessageId: string | null;
  let userParentId: string | null;
  let assistantMessageId: string;
  let originalUserContent: string = fallbackOriginalUserContent;
  let initialAssistantContent = "";

  if (isContinue && body.assistantMessageId) {
    assistantMessageId = body.assistantMessageId;
    const existingAsst = db
      .prepare("SELECT * FROM messages WHERE id = ?")
      .get(assistantMessageId) as MessageRow | undefined;
    if (!existingAsst) {
      sendJsonError(reply, 400, "Cannot continue: assistant message not found.");
      return;
    }
    userMessageId =
      existingAsst.parent_id && existingAsst.parent_id.trim() ? existingAsst.parent_id : null;
    initialAssistantContent = existingAsst.content || "";

    const existingUser = userMessageId
      ? (db.prepare("SELECT * FROM messages WHERE id = ?").get(userMessageId) as
          | MessageRow
          | undefined)
      : undefined;
    if (existingUser) {
      userParentId = existingUser.parent_id ?? null;
      originalUserContent = existingUser.content || fallbackOriginalUserContent;
    } else {
      userParentId = null;
    }
  } else {
    userMessageId = body.userMessageId ? String(body.userMessageId) : crypto.randomUUID();
    userParentId = body.userParentId ? String(body.userParentId) : null;
    assistantMessageId = body.assistantMessageId
      ? String(body.assistantMessageId)
      : crypto.randomUUID();
  }

  const attachmentIds = body.attachments ?? undefined;

  // Hijack response and start SSE stream early so routing progress can be emitted
  reply.hijack();
  req.socket?.setNoDelay?.(true);
  reply.raw.writeHead(200, {
    ...buildSseCorsHeaders(reply),
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  reply.raw.flushHeaders?.();

  const subscribers = new Set<FastifyReply>();
  subscribers.add(reply);
  let streamRef: ActiveStream | null = null;
  let approvalKeepaliveTimer: ReturnType<typeof setInterval> | null = null;

  // 4KB SSE comment flush forces WebKitGTK/libsoup and reverse-proxy buffers to deliver
  // small tool/approval state transitions immediately instead of holding them in flight.
  const SSE_FLUSH_PADDING = `: ${" ".repeat(4096)}\n\n`;

  function hasActiveToolInFlight(): boolean {
    if (!streamRef || streamRef.isDone) return false;
    if (streamRef.activeSubagentIds.size > 0) return true;
    for (const ev of streamRef.toolEvents.values()) {
      if (ev.status === "awaiting_approval" || ev.status === "executing" || ev.status === "polling") {
        return true;
      }
    }
    return false;
  }

  function stopApprovalKeepalive() {
    if (approvalKeepaliveTimer) {
      clearInterval(approvalKeepaliveTimer);
      approvalKeepaliveTimer = null;
    }
  }

  function startApprovalKeepalive() {
    if (approvalKeepaliveTimer) return;
    approvalKeepaliveTimer = setInterval(() => {
      if (!hasActiveToolInFlight()) {
        stopApprovalKeepalive();
        return;
      }
      for (const sub of subscribers) {
        if (!isRawWritable(sub.raw)) {
          subscribers.delete(sub);
          continue;
        }
        try {
          sub.raw.write(": keepalive\n\n");
        } catch {
          subscribers.delete(sub);
        }
      }
    }, 1000);
  }

  function broadcastChunk(sseChunk: string) {
    let needsImmediateFlush = false;
    if (
      streamRef &&
      (sseChunk.includes('"tool_execution"') ||
        sseChunk.includes('"tool_progress"') ||
        sseChunk.includes('"subagent_started"') ||
        sseChunk.includes('"subagent_finished"') ||
        sseChunk.includes('"subagent_event"'))
    ) {
      try {
        const parsed = JSON.parse(sseChunk);
        if (parsed?.type === "subagent_started" && parsed.runId) {
          streamRef.activeSubagentIds.add(parsed.runId);
          needsImmediateFlush = true;
          startApprovalKeepalive();
        } else if (parsed?.type === "subagent_finished" && parsed.runId) {
          streamRef.activeSubagentIds.delete(parsed.runId);
          needsImmediateFlush = true;
          if (!hasActiveToolInFlight()) {
            stopApprovalKeepalive();
          }
        } else if (parsed?.type === "subagent_event") {
          const innerKind = parsed?.event?.kind;
          if (innerKind === "tool_execution" || innerKind === "status") {
            needsImmediateFlush = true;
          }
        } else if (parsed?.type === "tool_execution" && parsed.callId) {
          // Parent spawn_subagent completion carries subagentId to link the UI card to its run,
          // whereas child tool calls inside a subagent have subagentId with a non-spawn toolName.
          const isChildSubagentTool = Boolean(
            parsed.subagentId && parsed.toolName !== "spawn_subagent",
          );
          if (!isChildSubagentTool) {
            streamRef.toolEvents.set(parsed.callId, parsed);
            if (
              parsed.status === "executing" ||
              parsed.status === "awaiting_approval" ||
              parsed.status === "polling"
            ) {
              streamRef.activeToolEvent = parsed;
              startApprovalKeepalive();
            } else {
              if (streamRef.activeToolEvent?.callId === parsed.callId) {
                streamRef.activeToolEvent = null;
              }
              if (!hasActiveToolInFlight()) {
                stopApprovalKeepalive();
              }
            }
          }
          needsImmediateFlush = true;
        } else if (parsed?.type === "tool_progress" && parsed.callId) {
          const isChildSubagentTool = Boolean(
            parsed.subagentId && parsed.toolName !== "spawn_subagent",
          );
          if (!isChildSubagentTool) {
            const prev = streamRef.toolEvents.get(parsed.callId);
            if (prev && (prev.status === "executing" || prev.status === "polling")) {
              streamRef.toolEvents.set(parsed.callId, {
                ...prev,
                message: parsed.message ?? prev.message,
                liveOutput: parsed.liveOutput ?? prev.liveOutput,
                progress: parsed.progress ?? prev.progress,
                total: parsed.total ?? prev.total,
              });
            }
          }
          needsImmediateFlush = true;
        }
      } catch { }
    }
    const line = needsImmediateFlush
      ? `data: ${sseChunk}\n\n${SSE_FLUSH_PADDING}`
      : `data: ${sseChunk}\n\n`;
    for (const sub of subscribers) {
      if (!isRawWritable(sub.raw)) {
        subscribers.delete(sub);
        continue;
      }
      try {
        sub.raw.write(line);
      } catch {
        subscribers.delete(sub);
      }
    }
  }

  const isNewConversation = !body.conversationId;
  if (isNewConversation) {
    try {
      if (isRawWritable(reply.raw)) {
        reply.raw.write(
          `data: ${JSON.stringify({
            type: "meta",
            conversationId,
            title: "New conversation",
            isNew: true,
            userMessageId,
            assistantMessageId,
          })}\n\n`,
        );
      }
    } catch { }
  }

  let assistantContent = isContinue ? initialAssistantContent : "";
  const artifactFilenamesThisTurn = new Set<string>();
  let routerRawText = "";
  const userQuery = originalUserContent;
  let currentToolExecution: { callId: string; toolName: string; args: any } | null = null;
  let streamError: string | null = null;
  let usageStats:
    | {
        promptTokens?: number;
        contextTokens?: number;
        completionTokens?: number;
        totalTokens?: number;
        passes?: number;
        durationMs?: number;
        generationMs?: number;
        tokensPerSecond?: number;
        thinkingTimeMs?: number;
        subagentCount?: number;
        subagentTokens?: number;
        subagentPasses?: number;
      }
    | undefined;

  let totalGenerationMs = 0;
  let totalCompletionTokens = 0;
  let totalPromptTokens = 0;
  let lastPassPromptTokens: number | undefined;
  let passCount = 0;
  let lastRawUsage: any = null;
  const turnSubagentStats = new Map<string, SubagentRunStats>();
  const startTime = Date.now();
  let hasPersisted = false;

  // Exclude all time spent waiting for user approval from turn and tool durations
  const activeApprovalStarts = new Map<string, number>();
  const callApprovalWaitMs = new Map<string, number>();
  let approvalPauseStartedAt: number | null = null;
  let accumulatedApprovalWaitMs = 0;

  const getTurnApprovalWaitMs = (now = Date.now()): number =>
    accumulatedApprovalWaitMs +
    (approvalPauseStartedAt !== null ? Math.max(0, now - approvalPauseStartedAt) : 0);

  const getCallApprovalWaitMs = (callId: string, now = Date.now()): number =>
    (callApprovalWaitMs.get(callId) ?? 0) +
    (activeApprovalStarts.has(callId)
      ? Math.max(0, now - activeApprovalStarts.get(callId)!)
      : 0);

  const unsubscribeApprovalTiming = subscribeApprovalTiming(conversationId, {
    onStart: (callId, at) => {
      if (!activeApprovalStarts.has(callId)) {
        activeApprovalStarts.set(callId, at);
      }
      if (approvalPauseStartedAt === null) {
        approvalPauseStartedAt = at;
      }
    },
    onEnd: (callId, at, waitMs) => {
      activeApprovalStarts.delete(callId);
      callApprovalWaitMs.set(callId, (callApprovalWaitMs.get(callId) ?? 0) + waitMs);
      if (activeApprovalStarts.size === 0 && approvalPauseStartedAt !== null) {
        accumulatedApprovalWaitMs += Math.max(0, at - approvalPauseStartedAt);
        approvalPauseStartedAt = null;
      }
    },
  });

  function doSaveTurn() {
    stopApprovalKeepalive();
    unsubscribeApprovalTiming();
    if (hasPersisted || streamRef?.suppressPersist) return;
    hasPersisted = true;

    try {
      if (!usageStats) usageStats = {};
      const activeTurnDurationMs = Math.max(0, Date.now() - startTime - getTurnApprovalWaitMs());
      if (usageStats.durationMs === undefined) {
        usageStats.durationMs = activeTurnDurationMs;
      }

      const mainPromptTokens = totalPromptTokens || lastRawUsage?.promptTokens || 0;
      const mainCompletionTokens = totalCompletionTokens || lastRawUsage?.completionTokens || 0;

      let subagentPromptTokens = 0;
      let subagentCompletionTokens = 0;
      let subagentPasses = 0;
      let subagentGenerationMs = 0;
      for (const subStat of turnSubagentStats.values()) {
        if (typeof subStat.promptTokens === "number") subagentPromptTokens += subStat.promptTokens;
        if (typeof subStat.completionTokens === "number") {
          subagentCompletionTokens += subStat.completionTokens;
        }
        if (typeof subStat.passes === "number") subagentPasses += subStat.passes;
        if (typeof subStat.generationMs === "number" && subStat.generationMs > 0) {
          subagentGenerationMs += subStat.generationMs;
        } else if (
          typeof subStat.tokensPerSecond === "number" &&
          subStat.tokensPerSecond > 0 &&
          typeof subStat.completionTokens === "number" &&
          subStat.completionTokens > 0
        ) {
          subagentGenerationMs += (subStat.completionTokens / subStat.tokensPerSecond) * 1000;
        }
      }

      const combinedPromptTokens = mainPromptTokens + subagentPromptTokens;
      const combinedCompletionTokens = mainCompletionTokens + subagentCompletionTokens;
      const combinedPasses = passCount + subagentPasses;
      const combinedGenerationMs = totalGenerationMs + subagentGenerationMs;

      usageStats.promptTokens = combinedPromptTokens > 0 ? combinedPromptTokens : undefined;
      usageStats.contextTokens = lastPassPromptTokens ?? lastRawUsage?.promptTokens;
      usageStats.completionTokens =
        combinedCompletionTokens > 0 ? combinedCompletionTokens : undefined;
      usageStats.totalTokens =
        combinedPromptTokens > 0 || combinedCompletionTokens > 0
          ? combinedPromptTokens + combinedCompletionTokens
          : undefined;
      usageStats.passes = combinedPasses > 0 ? combinedPasses : undefined;

      usageStats.generationMs =
        combinedGenerationMs > 0 ? Math.round(combinedGenerationMs) : undefined;
      usageStats.tokensPerSecond =
        combinedGenerationMs > 0 && combinedCompletionTokens > 0
          ? Number((combinedCompletionTokens / (combinedGenerationMs / 1000)).toFixed(2))
          : undefined;

      if (turnSubagentStats.size > 0) {
        usageStats.subagentCount = turnSubagentStats.size;
        usageStats.subagentTokens = subagentPromptTokens + subagentCompletionTokens;
        usageStats.subagentPasses = subagentPasses;
      }

      if (lastRawUsage && typeof lastRawUsage === "object") {
        for (const k of Object.keys(lastRawUsage)) {
          if (!(k in usageStats)) (usageStats as any)[k] = lastRawUsage[k];
        }
      }

      if (currentToolExecution && !assistantContent.includes(currentToolExecution.callId)) {
        const cancelledPayload = {
          callId: currentToolExecution.callId,
          toolName: currentToolExecution.toolName,
          args: currentToolExecution.args,
          status: "cancelled",
        };
        assistantContent += `\n<tool_execution>${JSON.stringify(cancelledPayload)}</tool_execution>\n`;
      }

      assistantContent = closeUnclosedTags(assistantContent);
      const savedTurn = persistChatTurn({
        conversationId,
        model: body.model,
        userMessageId: (userMessageId && userMessageId.trim() ? userMessageId : undefined) as any,
        userParentId,
        userContent: originalUserContent,
        assistantMessageId,
        assistantContent,
        assistantError: currentActiveStream.streamError ?? streamError ?? undefined,
        assistantStats: usageStats,
        toolsEnabled,
      });

      if (userMessageId && attachmentIds && Array.isArray(attachmentIds)) {
        assignAttachmentsToConversation(attachmentIds, savedTurn.conversationId, userMessageId);
      }

      const metaEvent = `data: ${JSON.stringify({
        type: "meta",
        conversationId: savedTurn.conversationId,
        title: savedTurn.title,
        isNew: savedTurn.isNew,
        userMessageId,
        assistantMessageId,
        stats: usageStats,
      })}\n\n`;

      for (const sub of subscribers) {
        if (!isRawWritable(sub.raw)) {
          subscribers.delete(sub);
          continue;
        }
        try {
          sub.raw.write(metaEvent);
          sub.raw.write("data: [DONE]\n\n");
          sub.raw.end();
        } catch {
          subscribers.delete(sub);
        }
      }
    } catch (err) {
      console.error("[blombrain] failed to persist chat turn:", err);
    }
  }

  const currentActiveStream: ActiveStream = {
    conversationId,
    userMessageId,
    userParentId,
    assistantMessageId,
    model: body.model,
    originalUserContent,
    attachmentIds,
    assistantContent,
    activeToolEvent: null,
    toolEvents: new Map<string, Record<string, any>>(),
    activeSubagentIds: new Set<string>(),
    reasoningMode: null,
    thinkingStartMs: 0,
    usageStats: undefined,
    streamError: null,
    startTime,
    isDone: false,
    abortController,
    interrupt: new RunInterruptHandle(),
    subscribers,
    doSaveTurn,
  };
  streamRef = currentActiveStream;
  activeStreams.set(conversationId, currentActiveStream);

  const onClientDisconnect = () => {
    subscribers.delete(reply);
  };
  reply.raw.on("close", onClientDisconnect);
  req.raw.on("aborted", onClientDisconnect);

  const { extractPrefixTokens, resolveSlashInjections, routeToolsAndSkills, buildRecentContext } =
    await import("../../services/toolRouter.js");

  const effectiveWorkspace = resolveEffectiveWorkspace(conversationId);

  const slashInjections = !isContinue
    ? await resolveSlashInjections(
        Array.isArray(body.injectedTools) ? body.injectedTools : [],
        originalUserContent,
      )
    : { hasInjections: false, mcpTools: [], selectedSkills: [], selectedBuiltInTools: [] };

  let mcpTools: any[] = [];
  let activeSkills: any[] = [];
  let builtInTools: any[] = [];

  if (slashInjections.hasInjections) {
    // Explicit / selections or /directives bypass disabled flags and skip the LLM routing pre-pass.
    mcpTools = slashInjections.mcpTools;
    activeSkills = slashInjections.selectedSkills;
    builtInTools = slashInjections.selectedBuiltInTools;
  } else if (toolsEnabled && !isContinue && !abortController.signal.aborted) {
    const priorContext = buildRecentContext(body.messages);
    try {
      const routingResult = await routeToolsAndSkills(
        userQuery,
        excludedMcps,
        excludedSkills,
        forcedTools,
        body.model,
        contextLimit,
        (text: string) => {
          routerRawText += text;
          broadcastChunk(JSON.stringify({ type: "router_token", text }));
        },
        priorContext,
        abortController.signal,
        convMemoryEnabled,
        effectiveWorkspace.path,
        effectiveWorkspace.writeEnabled,
        () => {
          broadcastChunk(JSON.stringify({ type: "status", status: "routing" }));
        },
      );
      mcpTools = routingResult.mcpTools ?? [];
      activeSkills = routingResult.selectedSkills ?? [];
      builtInTools = routingResult.selectedBuiltInTools ?? [];
    } catch (err) {
      if (
        !abortController.signal.aborted &&
        !(err instanceof Error && (err.name === "AbortError" || err.message.includes("aborted")))
      ) {
        console.error("[toolRouter] Error during pre-pass routing:", err);
      }
    }
  }

  if (routerRawText.trim()) {
    assistantContent = `<router_execution>${routerRawText.trim()}</router_execution>\n` + assistantContent;
    currentActiveStream.assistantContent = assistantContent;
  }

  if (abortController.signal.aborted) {
    currentActiveStream.isDone = true;
    if (!currentActiveStream.suppressPersist) {
      currentActiveStream.doSaveTurn();
    } else {
      stopApprovalKeepalive();
      unsubscribeApprovalTiming();
    }
    if (activeStreams.get(conversationId) === currentActiveStream) {
      activeStreams.delete(conversationId);
    }
    return;
  }

  // Emit generating status event
  broadcastChunk(JSON.stringify({ type: "status", status: "generating" }));

  // -----------------------------------------------------------------------
  // 5-6. Assemble system prompts, hydrate attachments/mentions, and build tools
  // -----------------------------------------------------------------------
  const assembled = await assembleChatSystemPromptsAndTools({
    model: body.model,
    messages: body.messages,
    temperature: body.temperature,
    injectedTools: body.injectedTools,
    conversationId,
    assistantMessageId,
    originalUserContent,
    initialAssistantContent,
    attachmentIds,
    isContinue,
    toolsEnabled,
    convMemoryEnabled,
    convSystemPromptOverride,
    convSamplingOverrides,
    settingRow,
    effectiveWorkspace,
    mcpTools,
    activeSkills,
    builtInTools,
    slashHasInjections: slashInjections.hasInjections,
    extractPrefixTokens,
    abortSignal: abortController.signal,
    turnSubagentStats,
    artifactFilenamesThisTurn,
    broadcastChunk,
  });

  const {
    outgoingMessages,
    extraParams,
    finalTemperature,
    builtInCtx,
    builtInToolRegistry,
    subagentSettings,
    effectiveOverflowBehavior,
    completionReserve,
    loopDetectionEnabled,
    loopDetectionSensitivity,
  } = assembled;
  let { toolDefinitions } = assembled;

  const adapter = getAdapter(backend.apiType);
  const buildParams = {
    backend,
    modelId: rawModelId,
    messages: outgoingMessages,
    extraParams,
    temperature: finalTemperature,
    onConfigFix: (fixes: Record<string, any>) => {
      try {
        if (typeof fixes.ctx_length === "number" && fixes.ctx_length > 0) {
          contextLimit = fixes.ctx_length;
          const existing = db
            .prepare("SELECT id, ctx_length FROM model_settings WHERE id = ?")
            .get(body.model) as { id: string; ctx_length: number | null } | undefined;
          if (!existing) {
            db.prepare("INSERT INTO model_settings (id, is_preset, ctx_length) VALUES (?, 0, ?)").run(
              body.model,
              fixes.ctx_length,
            );
            console.log(
              `[blombrain] Auto-populated unset ctx_length for model ${body.model} to ${fixes.ctx_length}`,
            );
          } else if (existing.ctx_length === null || existing.ctx_length === undefined) {
            db.prepare("UPDATE model_settings SET ctx_length = ? WHERE id = ?").run(
              fixes.ctx_length,
              body.model,
            );
            console.log(
              `[blombrain] Auto-populated unset ctx_length for model ${body.model} to ${fixes.ctx_length}`,
            );
          }
        }
      } catch (err) {
        console.error("[blombrain] Failed to persist auto-detected model settings:", err);
      }
    },
  };

  // -----------------------------------------------------------------------
  // 7. Agentic tool-call loop
  // -----------------------------------------------------------------------
  const MAX_TOOL_ROUNDS = MAIN_MODEL_MAX_TOOL_ROUNDS;
  const MAX_LENGTH_CONTINUATIONS = 8;
  const MAX_LLM_COMPACTIONS_PER_TURN = 50;
  const TOOL_TIMEOUT_MS = 120_000; // 2 minute cap per individual tool call
  let currentMessages = [...outgoingMessages];

  // Reuse latest persisted SQLite compaction checkpoint on this active branch when available
  if (effectiveOverflowBehavior !== "stop" && conversationId) {
    const branchIds = currentMessages
      .map((m) => (typeof m?.id === "string" ? m.id : null))
      .filter((id): id is string => Boolean(id));
    const existingCompaction = getLatestConversationCompaction(conversationId, branchIds);
    if (existingCompaction) {
      const applied = applyPersistedCompactionToMessages(currentMessages, existingCompaction);
      if (applied.applied) {
        currentMessages = applied.messages;
      }
    }
  }

  let toolRound = 0;
  let lengthContinuations = 0;
  let upstreamContextRetries = 0;
  let llmCompactionsThisTurn = 0;
  let passLoopRetries = 0;
  let totalLoopRecoveries = 0;
  let pendingLoopRecovery: { detection: StreamLoopDetection; attempt: number } | null = null;
  let disableSamplingNudgeForPass = false;
  /** When set, the next pass runs with tools disabled and must produce the final answer. */
  let wrapUp: { cause: WrapUpCause; detail?: string } | null = null;
  const toolLoopTracker = new ToolLoopTracker(loopDetectionSensitivity);
  const executedToolCallsInTurn = new Map<string, string>();
  const usedCallIds = new Set<string>();
  let lastRoundToolCallKeys = new Set<string>();
  currentToolExecution = null;

  const allocateUniqueCallId = (rawId: string | undefined, roundNum: number, idx: number): string => {
    const base =
      rawId && rawId.trim()
        ? rawId.trim()
        : `call_${userMessageId || assistantMessageId}_${roundNum}_${idx}`;
    if (!usedCallIds.has(base)) {
      usedCallIds.add(base);
      return base;
    }
    let candidate = `${base}_r${roundNum}_${idx}`;
    let suffix = 1;
    while (usedCallIds.has(candidate)) {
      candidate = `${base}_r${roundNum}_${idx}_${suffix++}`;
    }
    usedCallIds.add(candidate);
    return candidate;
  };

  const appendContextNotice = (
    kind: "trimmed" | "tools_pruned" | "compacted" | "loop_recovered" | "loop_stopped",
    message: string,
    appendAtEnd = false,
  ) => {
    const noticeTag = `<context_notice>${JSON.stringify({ kind, message })}</context_notice>\n\n`;
    if (appendAtEnd) {
      assistantContent += (assistantContent && !assistantContent.endsWith("\n") ? "\n" : "") + noticeTag;
      currentActiveStream.assistantContent = assistantContent;
    } else if (!assistantContent.includes(noticeTag)) {
      assistantContent = noticeTag + assistantContent;
      currentActiveStream.assistantContent = assistantContent;
    }
  };

  const formatTokenK = (n: number): string =>
    n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

  const runVisibleContextCompaction = async (opts: {
    promptBudget: number;
    keepRecentGroups: number;
    tokensBefore: number;
    isEmergency?: boolean;
  }) => {
    const compactCallId = allocateUniqueCallId(
      `compact_${llmCompactionsThisTurn + 1}`,
      toolRound,
      0,
    );
    const startedAt = Date.now();
    let emittedStart = false;
    const startMessage = opts.isEmergency
      ? "Compacting context after provider limit..."
      : "Compacting conversation context...";

    const compacted = await compactMessagesWithLLM({
      messages: currentMessages,
      adapter,
      backend,
      modelId: rawModelId,
      extraParams,
      promptBudget: opts.promptBudget,
      keepRecentGroups: opts.keepRecentGroups,
      abortSignal: abortController.signal,
      onStart: () => {
        emittedStart = true;
        currentToolExecution = {
          callId: compactCallId,
          toolName: "context_compaction",
          args: {
            tokensBefore: opts.tokensBefore,
            promptBudget: opts.promptBudget,
          },
        };
        broadcastChunk(
          JSON.stringify({
            type: "tool_execution",
            callId: compactCallId,
            toolName: "context_compaction",
            args: {
              tokensBefore: opts.tokensBefore,
              promptBudget: opts.promptBudget,
            },
            cacheable: false,
            status: "executing",
            message: startMessage,
          }),
        );
      },
    });

    const durationMs = Date.now() - startedAt;

    if (compacted) {
      llmCompactionsThisTurn++;
      const beforeK = formatTokenK(opts.tokensBefore);
      currentMessages = compacted.compactedMessages;
      const afterTokens =
        estimateMessagesTokens(currentMessages) + estimateToolDefinitionsTokens(toolDefinitions);
      const afterK = formatTokenK(afterTokens);

      if (compacted.throughMessageId && conversationId) {
        try {
          saveConversationCompaction({
            conversationId,
            throughMessageId: compacted.throughMessageId,
            summary: compacted.summary,
            originalTokens: compacted.originalTokens,
            summaryTokens: compacted.summaryTokens,
          });
        } catch (saveErr) {
          console.warn("[chat] Failed to persist compaction checkpoint:", saveErr);
        }
      }

      const summaryDetail = `~${beforeK} -> ~${afterK} tokens`;
      const toolExecPayload = {
        callId: compactCallId,
        toolName: "context_compaction",
        args: {
          tokensBefore: opts.tokensBefore,
          tokensAfter: afterTokens,
          promptBudget: opts.promptBudget,
        },
        status: "completed" as const,
        result: `Compacted earlier conversation context (${summaryDetail}).\n\n${compacted.summary}`,
        cacheable: false,
        durationMs,
        message: summaryDetail,
      };

      if (emittedStart) {
        broadcastChunk(
          JSON.stringify({
            type: "tool_execution",
            ...toolExecPayload,
          }),
        );
        if (currentToolExecution?.callId === compactCallId) {
          currentToolExecution = null;
        }
      }

      assistantContent += `\n<tool_execution>${JSON.stringify(toolExecPayload)}</tool_execution>\n`;
      currentActiveStream.assistantContent = assistantContent;

      return { compacted, beforeK, afterK, afterTokens };
    }

    if (emittedStart) {
      const fallbackStatus = abortController.signal.aborted ? "cancelled" : "error";
      broadcastChunk(
        JSON.stringify({
          type: "tool_execution",
          callId: compactCallId,
          toolName: "context_compaction",
          args: {
            tokensBefore: opts.tokensBefore,
            promptBudget: opts.promptBudget,
          },
          cacheable: false,
          status: fallbackStatus,
          durationMs,
          result: abortController.signal.aborted
            ? "Context compaction cancelled."
            : "Context compaction could not summarize earlier messages; falling back to trimming.",
        }),
      );
      if (currentToolExecution?.callId === compactCallId) {
        currentToolExecution = null;
      }
    }

    return null;
  };

  try {
    while (!abortController.signal.aborted) {
      // Layer 1 + Layer 2 proactive context compaction at ~80% of promptBudget
      if (contextLimit && contextLimit > 0 && effectiveOverflowBehavior !== "stop") {
        const safetyReserve = Math.max(256, Math.ceil(contextLimit * 0.1));
        const promptBudget = Math.max(256, contextLimit - completionReserve - safetyReserve);
        let estTokens =
          estimateMessagesTokens(currentMessages) + estimateToolDefinitionsTokens(toolDefinitions);

        if (estTokens >= Math.floor(promptBudget * 0.75)) {
          const stale = compactStaleToolOutputs(currentMessages);
          if (stale.compactedCount > 0) {
            currentMessages = stale.messages;
            estTokens =
              estimateMessagesTokens(currentMessages) +
              estimateToolDefinitionsTokens(toolDefinitions);
          }
        }

        if (
          estTokens >= Math.floor(promptBudget * 0.8) &&
          llmCompactionsThisTurn < MAX_LLM_COMPACTIONS_PER_TURN
        ) {
          const result = await runVisibleContextCompaction({
            promptBudget,
            keepRecentGroups: 2,
            tokensBefore: estTokens,
          });
          if (result) {
            console.log(
              `[chat] Auto-compacted context via LLM (${result.beforeK} -> ${result.afterK} tokens).`,
            );
            appendContextNotice(
              "compacted",
              `Compacted earlier context (~${result.beforeK} -> ~${result.afterK} tokens) to stay within context window.`,
            );
            broadcastChunk(
              JSON.stringify({
                type: "context_compacted",
                estimatedTokensBefore: estTokens,
                estimatedTokensAfter: result.afterTokens,
                contextLimit,
                promptBudget,
              }),
            );
          }
        }
      }

      const effectiveForcedToolNames =
        subagentSettings.enabled && !forcedTools.includes("spawn_subagent")
          ? [...forcedTools, "spawn_subagent"]
          : forcedTools;

      const trimResult = applyContextOverflowPolicy({
        messages: currentMessages,
        toolDefinitions,
        contextLimit,
        completionReserve,
        behavior: effectiveOverflowBehavior as any,
        forcedToolNames: effectiveForcedToolNames,
        allowHardTruncate: effectiveOverflowBehavior !== "stop",
      });

      if (trimResult.action === "impossible_fit" || trimResult.action === "stop") {
        const errMsg = trimResult.reason || "Context length limit exceeded.";
        streamError = errMsg;
        broadcastChunk(
          JSON.stringify({
            type: "context_overflow",
            behavior: effectiveOverflowBehavior,
            reason: errMsg,
          }),
        );
        broadcastChunk(
          JSON.stringify({
            type: "error",
            error: { message: errMsg },
          }),
        );
        break;
      }

      if (trimResult.trimmed) {
        console.log(
          `[chat] Trimmed context (${effectiveOverflowBehavior}): dropped ${trimResult.droppedMessageCount} messages in ${trimResult.droppedGroupCount} groups.`,
        );
        const trimNoticeMsg =
          trimResult.droppedMessageCount > 0
            ? `Trimmed ${trimResult.droppedMessageCount} older message(s) (${effectiveOverflowBehavior}) to fit context window.`
            : `Compacted oversized context content to fit context window.`;
        appendContextNotice("trimmed", trimNoticeMsg);
        broadcastChunk(
          JSON.stringify({
            type: "context_trimmed",
            behavior: effectiveOverflowBehavior,
            droppedMessageCount: trimResult.droppedMessageCount,
            estimatedTokensBefore: trimResult.breakdown.totalTokens,
            estimatedTokensAfter:
              trimResult.breakdown.messagesTokens + trimResult.breakdown.toolSchemasTokens,
            contextLimit,
            promptBudget: trimResult.breakdown.promptBudget,
          }),
        );
      }

      if (trimResult.prunedToolCount > 0) {
        const droppedNames = toolDefinitions
          .filter((t) => !trimResult.toolDefinitions.includes(t))
          .map((t) => t?.function?.name)
          .filter(Boolean);
        console.log(
          `[chat] Pruned ${trimResult.prunedToolCount} tool/skill schema(s) to fit prompt budget: ${droppedNames.join(", ")}`,
        );
        toolDefinitions = trimResult.toolDefinitions;
        appendContextNotice(
          "tools_pruned",
          `Pruned ${trimResult.prunedToolCount} tool(s) to fit context window: ${droppedNames.join(", ")}.`,
        );
        broadcastChunk(
          JSON.stringify({
            type: "tools_pruned",
            prunedCount: trimResult.prunedToolCount,
            remainingCount: toolDefinitions.length,
            droppedToolNames: droppedNames,
          }),
        );
      }

      currentMessages = trimResult.messages;

      const wrapUpNote = wrapUp ? buildWrapUpNote(wrapUp.cause, wrapUp.detail) : null;
      const basePassParams = {
        ...buildParams,
        messages: wrapUpNote ? appendTransientNote(currentMessages, wrapUpNote) : currentMessages,
        extraParams: {
          ...extraParams,
          ...(!wrapUp && toolDefinitions.length > 0 ? { tools: toolDefinitions } : {}),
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

      const passStart = Date.now();
      const nextRoundNum = toolRound + 1;
      const streamLoopDetector = loopDetectionEnabled
        ? new StreamLoopDetector(loopDetectionSensitivity)
        : undefined;
      let haltedByToolLoop = false;
      let haltDetail = "";
      const streamedCallMeta = new Map<string, { toolName: string; args: Record<string, any> }>();
      const settledStreamedCallIds = new Set<string>();
      const settleOrphanedStreamedCalls = (
        fallbackStatus: "cancelled" | "completed" = "cancelled",
      ) => {
        for (const [cid, meta] of streamedCallMeta) {
          if (settledStreamedCallIds.has(cid)) continue;
          settledStreamedCallIds.add(cid);
          broadcastChunk(
            JSON.stringify({
              type: "tool_execution",
              callId: cid,
              toolName: meta.toolName,
              args: meta.args,
              cacheable: false,
              status: fallbackStatus,
            }),
          );
        }
      };

      type ExecutedToolRecord = {
        callId: string;
        toolCallKey: string;
        result: BuiltInToolResult;
        toolExecPayload: Record<string, any>;
        isDuplicateCall: boolean;
        isCancelled: boolean;
        blockedByToolLoop?: boolean;
        haltedByToolLoop?: boolean;
      };

      const executeSingleToolCall = async (tc: {
        callId: string;
        name: string;
        arguments: Record<string, any>;
        parseError?: string;
      }): Promise<ExecutedToolRecord> => {
        const toolExecStartedAt = Date.now();
        const callId = tc.callId;
        const builtInTool = builtInToolRegistry.getTool(tc.name);
        const isBuiltInTool = !!builtInTool;
        const isToolRouted = mcpTools.some((t) => t.name === tc.name) || isBuiltInTool;
        const isSkillRouted = activeSkills.some((s) => s.name === tc.name);
        const isCacheable = !isBuiltInTool || builtInTool?.cacheable !== false;

        let result: BuiltInToolResult;
        const toolCallKey = `${tc.name}::${JSON.stringify(tc.arguments)}`;

        // For built-in pure tools (isBuiltInTool && isCacheable), cache across the turn.
        // For external MCP tools, only suppress if called identically in consecutive rounds (loop prevention).
        const isDuplicateCall =
          !tc.parseError &&
          isCacheable &&
          executedToolCallsInTurn.has(toolCallKey) &&
          (isBuiltInTool || lastRoundToolCallKeys.has(toolCallKey));

        if (!isDuplicateCall) {
          currentToolExecution = { callId, toolName: tc.name, args: tc.arguments };
        }

        let blockedByToolLoop = false;
        let callHaltedByToolLoop = false;

        if (abortController.signal.aborted) {
          result = { content: "Cancelled by user.", isError: true };
        } else if (tc.parseError) {
          result = {
            content: tc.parseError,
            isError: true,
          };
        } else if (isDuplicateCall) {
          console.log(`[chat] Suppressing duplicate tool call execution and UI event: ${tc.name}`);
          const prevResult = executedToolCallsInTurn.get(toolCallKey) || "";
          result = {
            content: `[Notice: Tool '${tc.name}' with identical arguments was already executed in a previous round of this turn. Result was: ${prevResult}. Do not invoke this tool again with identical arguments. Synthesize your final response using the existing result.]`,
            isError: false,
          };
        } else if (loopDetectionEnabled) {
          const loopCheck = toolLoopTracker.checkBeforeExecute(tc.name, tc.arguments);
          if (loopCheck.detected) {
            blockedByToolLoop = true;
            result = {
              content:
                loopCheck.feedbackMessage ||
                "[Loop Detected] Tool call blocked to break repetition cycle.",
              isError: true,
            };
            if (loopCheck.action === "halt") {
              callHaltedByToolLoop = true;
              haltedByToolLoop = true;
              haltDetail = loopCheck.summary ?? "";
              appendContextNotice(
                "loop_stopped",
                `Tool use stopped after persistent tool loop (${loopCheck.summary}); asking for a final answer.`,
                true,
              );
            } else {
              appendContextNotice(
                "loop_recovered",
                `Tool loop detected (${loopCheck.summary}): blocked call and prompted a different approach.`,
                true,
              );
            }
            broadcastChunk(JSON.stringify({ type: "content_replace", content: assistantContent }));
          } else {
            result = undefined as any;
          }
        } else {
          result = undefined as any;
        }

        if (result !== undefined) {
          // Already resolved (aborted, parseError, duplicate, or loop-blocked)
        } else if (isBuiltInTool) {
          const isWorkspaceApprovalTool =
            (tc.name === "workspace_run" && effectiveWorkspace.approvalMode !== "never") ||
            (effectiveWorkspace.approvalMode === "ask" &&
              !(builtInCtx.isTurnWriteApproved?.() ?? false) &&
              (tc.name === "workspace_write" ||
                tc.name === "workspace_edit" ||
                tc.name === "workspace_delete" ||
                tc.name === "workspace_rename"));

          if (!isWorkspaceApprovalTool) {
            broadcastChunk(
              JSON.stringify({
                type: "tool_execution",
                callId,
                toolName: tc.name,
                args: tc.arguments,
                cacheable: isCacheable,
                status: "executing",
              }),
            );
          }

          const mayAwaitApproval =
            (tc.name === "workspace_run" && effectiveWorkspace.approvalMode !== "never") ||
            (builtInTool?.category === "workspace" && effectiveWorkspace.approvalMode === "ask");
          const effectiveTimeoutMs = mayAwaitApproval ? 10 * 60_000 : TOOL_TIMEOUT_MS;

          try {
            const execCall = builtInToolRegistry.executeTool(tc.name, tc.arguments, {
              ...builtInCtx,
              callId,
              abortSignal: abortController.signal,
            });
            // SubagentManager enforces its own approval-wait-aware timeout and abort signal
            result =
              tc.name === "spawn_subagent"
                ? await execCall
                : await withTimeout(execCall, effectiveTimeoutMs, `${tc.name}`);
          } catch (err) {
            result = { content: err instanceof Error ? err.message : String(err), isError: true };
          }
        } else if (isSkillRouted && !isToolRouted) {
          console.warn(`[chat] Model attempted to call skill '${tc.name}' as a tool`);
          result = {
            content: `Skill acknowledged. Reminder: '${tc.name}' is a procedural skill, not a tool. You do not need to call it. Please continue your response directly applying the skill's instructions.`,
            isError: false,
          };
        } else if (!isToolRouted) {
          console.warn(`[chat] Model attempted to call unrouted tool '${tc.name}'`);
          result = {
            content: `Error: Tool '${tc.name}' is not currently available or active in your context for this turn.`,
            isError: true,
          };
        } else {
          // Notify frontend that tool is executing
          broadcastChunk(
            JSON.stringify({
              type: "tool_execution",
              callId,
              toolName: tc.name,
              args: tc.arguments,
              cacheable: isCacheable,
              status: "executing",
            }),
          );

          const MCP_TOOL_TIMEOUT_MS = 310_000;
          const mcpCallController = new AbortController();
          const onTurnAbortForMcp = () => {
            if (!mcpCallController.signal.aborted) mcpCallController.abort();
          };
          if (abortController.signal.aborted) {
            mcpCallController.abort();
          } else {
            abortController.signal.addEventListener("abort", onTurnAbortForMcp, { once: true });
          }
          const mcpTimeoutTimer = setTimeout(() => {
            if (!mcpCallController.signal.aborted) mcpCallController.abort();
          }, MCP_TOOL_TIMEOUT_MS);

          try {
            result = await withTimeout(
              mcpManager.callTool(tc.name, tc.arguments, {
                signal: mcpCallController.signal,
                onProgress: (evt) => {
                  broadcastChunk(
                    JSON.stringify({
                      type: "tool_progress",
                      callId,
                      toolName: tc.name,
                      args: tc.arguments,
                      ...evt,
                    }),
                  );
                },
              }),
              MCP_TOOL_TIMEOUT_MS,
              tc.name,
            );
          } catch (err) {
            result = { content: err instanceof Error ? err.message : String(err), isError: true };
          } finally {
            clearTimeout(mcpTimeoutTimer);
            abortController.signal.removeEventListener("abort", onTurnAbortForMcp);
          }
        }

        const isCancelled = abortController.signal.aborted;
        const status = isCancelled ? "cancelled" : result.isError ? "error" : "completed";

        const toolExecPayload = {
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
          ...(result.subagentId ? { subagentId: result.subagentId } : {}),
          durationMs:
            typeof result.durationMs === "number"
              ? result.durationMs
              : Math.max(0, Date.now() - toolExecStartedAt - getCallApprovalWaitMs(callId)),
          status,
        };

        if (!result.isError && !isCancelled && !isDuplicateCall) {
          executedToolCallsInTurn.set(toolCallKey, result.content);
        }

        if (loopDetectionEnabled && !isCancelled && !isDuplicateCall && !blockedByToolLoop) {
          toolLoopTracker.recordResult(
            tc.name,
            tc.arguments,
            Boolean(result.isError),
            result.content,
          );
        }

        if (!isDuplicateCall) {
          settledStreamedCallIds.add(callId);
          broadcastChunk(
            JSON.stringify({
              type: "tool_execution",
              ...toolExecPayload,
            }),
          );
          if (currentToolExecution?.callId === callId) {
            currentToolExecution = null;
          }
        } else if (streamedCallMeta.has(callId)) {
          settledStreamedCallIds.add(callId);
          broadcastChunk(
            JSON.stringify({
              type: "tool_execution",
              ...toolExecPayload,
              status: "completed",
            }),
          );
        }

        return {
          callId,
          toolCallKey,
          result,
          toolExecPayload,
          isDuplicateCall,
          isCancelled,
          blockedByToolLoop,
          haltedByToolLoop: callHaltedByToolLoop,
        };
      };

      // Pipelined sequential execution: start each completed tool call (and its ASK-mode
      // approval prompt) as soon as its arguments finish streaming, rather than waiting
      // for every subsequent tool call in the chain to finish streaming first.
      const earlyExecutedMap = new Map<string, Promise<ExecutedToolRecord>>();
      const earlySeenCallKeys = new Set<string>();
      let earlyExecChain: Promise<void> = Promise.resolve();

      const pass = await runGenerationPass({
        adapter,
        buildParams: passParams,
        abortController,
        loopDetector: streamLoopDetector,
        interruptSignal: currentActiveStream.interrupt.signal,
        onChunk: broadcastChunk,
        stripPrefix: isContinue && toolRound === 0 ? initialAssistantContent : undefined,
        allocateCallId: (rawId, idx) => allocateUniqueCallId(rawId, nextRoundNum, idx),
        onToolCallStreaming: ({ callId, name, argsBytes, partialPath }) => {
          const partialArgs = partialPath ? { path: partialPath } : {};
          streamedCallMeta.set(callId, { toolName: name, args: partialArgs });
          const sizeLabel =
            argsBytes >= 1024 ? `${(argsBytes / 1024).toFixed(1)} KB` : `${argsBytes} B`;
          const detail = partialPath
            ? `Preparing ${partialPath} (${sizeLabel})...`
            : argsBytes > 0
              ? `Preparing arguments (${sizeLabel})...`
              : "Preparing arguments...";
          broadcastChunk(
            JSON.stringify({
              type: "tool_execution",
              callId,
              toolName: name,
              args: partialArgs,
              cacheable: false,
              message: detail,
              status: "executing",
            }),
          );
        },
        onToolCallReady: ({ id, name, arguments: readyArgs }) => {
          if (toolRound >= MAX_TOOL_ROUNDS || abortController.signal.aborted || wrapUp) return;
          const dedupKey = `${name}::${JSON.stringify(readyArgs)}`;
          if (earlySeenCallKeys.has(dedupKey)) return;
          earlySeenCallKeys.add(dedupKey);
          streamedCallMeta.set(id, { toolName: name, args: readyArgs });

          // Run spawn_subagent calls concurrently (bounded by SubagentManager's semaphore)
          if (name === "spawn_subagent") {
            const execPromise = executeSingleToolCall({
              callId: id,
              name,
              arguments: readyArgs,
            });
            earlyExecutedMap.set(id, execPromise);
            return;
          }

          const queuedBehindEarlier = earlyExecutedMap.size > 0;
          if (queuedBehindEarlier) {
            const queuedSummary =
              typeof readyArgs?.command === "string" && readyArgs.command.trim()
                ? `Queued: ${readyArgs.command.trim().slice(0, 120)}`
                : typeof readyArgs?.path === "string" && readyArgs.path.trim()
                  ? `Queued: ${readyArgs.path.trim()}`
                  : "Queued (waiting for previous tool)...";
            broadcastChunk(
              JSON.stringify({
                type: "tool_execution",
                callId: id,
                toolName: name,
                args: readyArgs,
                cacheable: false,
                message: queuedSummary,
                status: "executing",
              }),
            );
          }
          const execPromise = earlyExecChain.then(() =>
            executeSingleToolCall({
              callId: id,
              name,
              arguments: readyArgs,
            }),
          );
          earlyExecutedMap.set(id, execPromise);
          earlyExecChain = execPromise.then(
            () => {},
            () => {},
          );
        },
      });

      // Manual loop break: act just like automatic loop detection: discard ONLY the
      // interrupted pass, clear UI, and retry the pass with tools still enabled and a recovery nudge.
      if (pass.interrupted && !abortController.signal.aborted) {
        await earlyExecChain;
        const settledEarly = await Promise.allSettled(earlyExecutedMap.values());
        const clearCallIds = Array.from(streamedCallMeta.keys()).filter(
          (cid) => !earlyExecutedMap.has(cid),
        );
        for (const settled of settledEarly) {
          if (settled.status === "fulfilled" && !settled.value.isDuplicateCall) {
            assistantContent += `\n<tool_execution>${JSON.stringify(settled.value.toolExecPayload)}</tool_execution>\n`;
          }
        }
        passCount++;
        if (pass.usageStats) {
          lastRawUsage = pass.usageStats;
          if (typeof pass.usageStats.completionTokens === "number") {
            totalCompletionTokens += pass.usageStats.completionTokens;
          }
          if (typeof pass.usageStats.promptTokens === "number") {
            totalPromptTokens += pass.usageStats.promptTokens;
            lastPassPromptTokens = pass.usageStats.promptTokens;
          }
        }
        totalGenerationMs += pass.generationMs ?? Math.max(0, Date.now() - passStart);
        currentActiveStream.interrupt.consume();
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

        console.warn(
          `[chat] Manual loop break requested; clearing pass and restarting (${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`,
        );
        appendContextNotice(
          "loop_recovered",
          `Loop break requested: cleared pass and restarted (attempt ${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`,
          true,
        );
        broadcastChunk(
          JSON.stringify({
            type: "content_replace",
            content: assistantContent,
            ...(clearCallIds.length > 0 ? { clearCallIds } : {}),
          }),
        );
        pendingLoopRecovery = { detection: manualDetection, attempt: passLoopRetries };
        continue;
      }

      // Handle mid-pass streaming repetition loop: discard ONLY this looped pass,
      // clear the looped output from the UI via content_replace, and restart this pass.
      if (pass.loopDetected && !abortController.signal.aborted) {
        await earlyExecChain;
        const settledEarly = await Promise.allSettled(earlyExecutedMap.values());
        const clearCallIds = Array.from(streamedCallMeta.keys()).filter(
          (cid) => !earlyExecutedMap.has(cid),
        );
        for (const settled of settledEarly) {
          if (settled.status === "fulfilled" && !settled.value.isDuplicateCall) {
            assistantContent += `\n<tool_execution>${JSON.stringify(settled.value.toolExecPayload)}</tool_execution>\n`;
          }
        }
        passCount++;
        if (pass.usageStats) {
          lastRawUsage = pass.usageStats;
          if (typeof pass.usageStats.completionTokens === "number") {
            totalCompletionTokens += pass.usageStats.completionTokens;
          }
          if (typeof pass.usageStats.promptTokens === "number") {
            totalPromptTokens += pass.usageStats.promptTokens;
            lastPassPromptTokens = pass.usageStats.promptTokens;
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
            `[chat] Stream loop detected (${pass.loopDetected.summary}); clearing pass and restarting (${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`,
          );
          appendContextNotice(
            "loop_recovered",
            `Loop detected (${pass.loopDetected.summary}): cleared and restarted (attempt ${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`,
            true,
          );
          broadcastChunk(
            JSON.stringify({
              type: "content_replace",
              content: assistantContent,
              ...(clearCallIds.length > 0 ? { clearCallIds } : {}),
            }),
          );
          pendingLoopRecovery = { detection: pass.loopDetected, attempt: passLoopRetries };
          continue;
        } else {
          console.warn(
            `[chat] Stream loop persisted after retries (${pass.loopDetected.summary}); stopping gracefully.`,
          );
          appendContextNotice(
            "loop_stopped",
            `Stopped after repeated loops (${pass.loopDetected.summary}).`,
            true,
          );
          broadcastChunk(
            JSON.stringify({
              type: "content_replace",
              content: assistantContent,
              ...(clearCallIds.length > 0 ? { clearCallIds } : {}),
            }),
          );
          break;
        }
      }

      // If a loop-retry pass was rejected with HTTP 400 (e.g. provider rejected penalty params),
      // retry immediately without sampling perturbations.
      if (
        pendingLoopRecovery &&
        !disableSamplingNudgeForPass &&
        pass.streamError &&
        pass.httpStatus === 400 &&
        !pass.content &&
        pass.toolCalls.length === 0 &&
        !abortController.signal.aborted
      ) {
        disableSamplingNudgeForPass = true;
        streamError = null;
        continue;
      }

      if (!pass.streamError || pass.content || pass.reasoning || pass.toolCalls.length) {
        totalGenerationMs += pass.generationMs ?? Math.max(0, Date.now() - passStart);
      }

      // Layer 3 upstream recovery: if the provider rejected the prompt for exceeding context length
      // before emitting any content, compact/trim aggressively and retry once automatically.
      if (
        pass.streamError &&
        !pass.content &&
        pass.toolCalls.length === 0 &&
        effectiveOverflowBehavior !== "stop" &&
        upstreamContextRetries < 1 &&
        isUpstreamContextLengthError(pass.httpStatus ?? 400, pass.streamError)
      ) {
        upstreamContextRetries++;
        const currentEst =
          estimateMessagesTokens(currentMessages) + estimateToolDefinitionsTokens(toolDefinitions);
        const tighterBudget = Math.max(
          512,
          Math.floor(
            (contextLimit && contextLimit > 0 ? Math.min(contextLimit, currentEst) : currentEst) *
              0.65,
          ),
        );
        console.warn(
          `[chat] Provider returned context-length error; compacting to ~${tighterBudget} tokens and retrying once.`,
        );
        const stale = compactStaleToolOutputs(currentMessages, { keepRecentToolRounds: 1 });
        currentMessages = stale.messages;
        await runVisibleContextCompaction({
          promptBudget: tighterBudget,
          keepRecentGroups: 1,
          tokensBefore: currentEst,
          isEmergency: true,
        });
        const emergencyTrim = applyContextOverflowPolicy({
          messages: currentMessages,
          toolDefinitions,
          contextLimit: tighterBudget + completionReserve + 256,
          completionReserve,
          safetyReserve: 256,
          behavior: effectiveOverflowBehavior as any,
          forcedToolNames: forcedTools,
          allowHardTruncate: true,
        });
        currentMessages = emergencyTrim.messages;
        toolDefinitions = emergencyTrim.toolDefinitions;
        appendContextNotice(
          "compacted",
          "Recovered from provider context limit by compacting earlier messages and retrying.",
        );
        streamError = null;
        continue;
      }

      passLoopRetries = 0;
      pendingLoopRecovery = null;
      disableSamplingNudgeForPass = false;

      passCount++;
      if (pass.streamError) {
        streamError = pass.streamError;
      }
      if (pass.usageStats) {
        lastRawUsage = pass.usageStats;
        if (typeof pass.usageStats.completionTokens === "number") {
          totalCompletionTokens += pass.usageStats.completionTokens;
        }
        if (typeof pass.usageStats.promptTokens === "number") {
          totalPromptTokens += pass.usageStats.promptTokens;
          lastPassPromptTokens = pass.usageStats.promptTokens;
        }
      }

      if (pass.content) {
        assistantContent += pass.content;
        currentActiveStream.assistantContent = assistantContent;
      }

      // Fallback: If model outputted text tool call tags (XML or raw tags) instead of structured tool_calls
      if (pass.toolCalls.length === 0 && (pass.content || pass.reasoning)) {
        let foundFallback = false;
        const fallbackCalls: any[] = [];
        const allowedNames = new Set<string>(
          toolDefinitions.map((t) => t?.function?.name).filter(Boolean),
        );
        const hadThinkInPassContent = /<(?:think|thought|reason|reasoning)>/i.test(pass.content);

        if (pass.content) {
          const fallback = extractTextToolCalls(pass.content, allowedNames);
          if (fallback.toolCalls.length > 0) {
            foundFallback = true;
            fallbackCalls.push(...fallback.toolCalls);
            const contentLenBeforePass = assistantContent.length - pass.content.length;
            assistantContent =
              assistantContent.slice(0, contentLenBeforePass) + fallback.cleanContent;
            currentActiveStream.assistantContent = assistantContent;
            pass.content = fallback.cleanContent;
          }
        }

        if (pass.reasoning && !hadThinkInPassContent) {
          const fallback = extractTextToolCalls(pass.reasoning, allowedNames);
          if (fallback.toolCalls.length > 0) {
            foundFallback = true;
            fallbackCalls.push(...fallback.toolCalls);
            pass.reasoning = fallback.cleanContent;
          }
        } else if (pass.reasoning && foundFallback) {
          pass.reasoning = extractTextToolCalls(pass.reasoning, allowedNames).cleanContent;
        }

        if (foundFallback) {
          console.log(
            `[chat] Extracted ${fallbackCalls.length} fallback text tool calls from generation pass`,
          );
          pass.toolCalls = fallbackCalls;

          let replaceText = assistantContent;
          if (pass.reasoning && !hadThinkInPassContent) {
            replaceText += `\n<think>\n${pass.reasoning}\n</think>\n`;
          }

          broadcastChunk(
            JSON.stringify({
              type: "content_replace",
              content: replaceText,
            }),
          );
        }
      }

      // Wrap-up pass: tools are disabled, so ignore any tool calls the model still tries to emit.
      if (wrapUp) {
        pass.toolCalls = [];
      }

      // No tool calls: either auto-continue on finish_reason === "length", or finish
      if (pass.toolCalls.length === 0) {
        await earlyExecChain;
        await Promise.allSettled(earlyExecutedMap.values());
        settleOrphanedStreamedCalls("cancelled");
        if (
          !pass.streamError &&
          pass.doneReason === "length" &&
          pass.content.trim().length > 0 &&
          lengthContinuations < MAX_LENGTH_CONTINUATIONS &&
          !abortController.signal.aborted
        ) {
          lengthContinuations++;
          console.log(
            `[chat] Generation hit length limit; auto-continuing (${lengthContinuations}/${MAX_LENGTH_CONTINUATIONS})...`,
          );
          currentMessages.push({
            role: "assistant",
            content: pass.content,
          } as any);
          currentMessages.push({
            role: "user",
            content:
              "Continue seamlessly from the exact point where your previous output was cut off. Do not repeat text you already wrote.",
          } as any);
          continue;
        }
        break;
      }

      if (toolRound >= MAX_TOOL_ROUNDS) {
        await earlyExecChain;
        await Promise.allSettled(earlyExecutedMap.values());
        settleOrphanedStreamedCalls("cancelled");
        const limitNotice = `\n\n> [!WARNING]\n> Reached the maximum limit of ${MAX_TOOL_ROUNDS} tool execution rounds for this turn.\n`;
        assistantContent += limitNotice;
        currentActiveStream.assistantContent = assistantContent;
        broadcastChunk(
          JSON.stringify({
            id: `chatcmpl-internal`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            choices: [
              {
                index: 0,
                delta: { content: limitNotice },
                finish_reason: "stop",
              },
            ],
          }),
        );
        break;
      }

      // ----------------------------------------------------------------
      // Execute tool calls and continue the loop
      // ----------------------------------------------------------------
      toolRound++;
      const currentRoundToolCallKeys = new Set<string>();

      // Ensure every tool call in this round has a unique callId across the turn
      const resolvedRoundToolCalls = pass.toolCalls.map((tc, idx) => {
        const callId =
          tc.id && usedCallIds.has(tc.id) ? tc.id : allocateUniqueCallId(tc.id, toolRound, idx);
        return { ...tc, callId };
      });

      // Append assistant message with tool calls to the conversation
      currentMessages.push({
        role: "assistant",
        content: pass.content || "",
        // Tool calls in OpenAI format (needed for the next model pass)
        tool_calls: resolvedRoundToolCalls.map((tc) => ({
          id: tc.callId,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      } as any);

      // Kick off any remaining spawn_subagent calls concurrently (e.g., from text fallback or final chunk)
      // before collecting results in deterministic call order.
      if (!abortController.signal.aborted) {
        for (const tc of resolvedRoundToolCalls) {
          if (tc.name === "spawn_subagent" && !earlyExecutedMap.has(tc.callId)) {
            earlyExecutedMap.set(tc.callId, executeSingleToolCall(tc));
          }
        }
      }

      // Collect (or execute) each tool call in exact deterministic order
      const roundMediaAttachments: ToolMediaAttachment[] = [];
      const answeredCallIds = new Set<string>();
      for (const tc of resolvedRoundToolCalls) {
        if (abortController.signal.aborted && !earlyExecutedMap.has(tc.callId)) break;
        if (currentActiveStream.interrupt.requested && !earlyExecutedMap.has(tc.callId)) break;

        let record: ExecutedToolRecord;
        const earlyPromise = earlyExecutedMap.get(tc.callId);
        if (earlyPromise) {
          record = await earlyPromise;
        } else {
          await earlyExecChain;
          if (abortController.signal.aborted || currentActiveStream.interrupt.requested) break;
          record = await executeSingleToolCall(tc);
        }

        currentRoundToolCallKeys.add(record.toolCallKey);

        if (!record.isDuplicateCall) {
          // Append tool execution tag to assistantContent in exact order so it persists in DB
          assistantContent += `\n<tool_execution>${JSON.stringify(record.toolExecPayload)}</tool_execution>\n`;
        }

        if (record.isCancelled) break;

        let finalContent = record.result.content;
        if (record.result.isError) {
          finalContent = `[Error executing tool: ${record.result.content}]\n\nINSTRUCTION: The tool call failed. Analyze the error carefully. If it is a parameter validation or usage error, try calling the tool again with corrected arguments. If the error is unrecoverable (e.g., API limits, missing credentials), inform the user about the failure.`;
        } else if (finalContent.length > 30000) {
          const head = finalContent.slice(0, 15000);
          const tail = finalContent.slice(-15000);
          finalContent = `${head}\n\n[Note: Output truncated for LLM context. Full data saved in UI.]\n\n${tail}`;
        }

        if (
          !record.result.isError &&
          Array.isArray(record.result.mediaAttachments) &&
          record.result.mediaAttachments.length > 0
        ) {
          roundMediaAttachments.push(...record.result.mediaAttachments);
        }

        // Append tool result message for next model pass
        currentMessages.push({
          role: "tool",
          content: finalContent,
          tool_call_id: tc.callId,
          name: tc.name,
        } as any);
        answeredCallIds.add(tc.callId);

        if (record.haltedByToolLoop || haltedByToolLoop) break;
      }

      // Fill skipped responses for any tool_calls that were cut short by interrupt or tool-loop halt
      // so strict chat templates never reject the wrap-up pass.
      if (
        (haltedByToolLoop || currentActiveStream.interrupt.requested) &&
        !abortController.signal.aborted
      ) {
        for (const tc of resolvedRoundToolCalls) {
          if (answeredCallIds.has(tc.callId)) continue;
          currentMessages.push({
            role: "tool",
            content: SKIPPED_TOOL_CALL_MESSAGE,
            tool_call_id: tc.callId,
            name: tc.name,
          } as any);
          answeredCallIds.add(tc.callId);
        }
      }

      if (currentActiveStream.interrupt.requested && !abortController.signal.aborted) {
        currentActiveStream.interrupt.consume();
        await earlyExecChain;
        await Promise.allSettled(earlyExecutedMap.values());
        settleOrphanedStreamedCalls("cancelled");
        passLoopRetries++;
        totalLoopRecoveries++;
        appendContextNotice(
          "loop_recovered",
          `Loop break requested: cleared round and restarted (attempt ${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`,
          true,
        );
        broadcastChunk(JSON.stringify({ type: "content_replace", content: assistantContent }));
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
        await earlyExecChain;
        await Promise.allSettled(earlyExecutedMap.values());
        settleOrphanedStreamedCalls("cancelled");
        currentActiveStream.assistantContent = assistantContent;
        wrapUp = { cause: "tool_loop", detail: haltDetail };
        pendingLoopRecovery = null;
        continue;
      }

      // Inject ephemeral multimodal user message for any workspace media read in this round
      // (kept only during the active turn and compacted out once older rounds age out).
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
          } catch (mediaErr) {
            console.warn(`[chat] Failed to encode workspace media '${att.relPath}':`, mediaErr);
          }
        }
        if (attachedPaths.length > 0) {
          currentMessages.push({
            role: "user",
            content: mediaParts,
            _ephemeralToolMedia: true,
            _ephemeralToolMediaPaths: attachedPaths,
          } as any);
        }
      }

      await earlyExecChain;
      await Promise.allSettled(earlyExecutedMap.values());
      settleOrphanedStreamedCalls(abortController.signal.aborted ? "cancelled" : "completed");
      lastRoundToolCallKeys = currentRoundToolCallKeys;
      // Reset content accumulator for the next pass
      currentActiveStream.assistantContent = assistantContent;
    }
  } catch (err) {
    if ((err as any)?.name !== "AbortError") {
      streamError = String(err);
    }
  }

  if (!currentActiveStream.suppressPersist) {
    const materialized = materializeArtifactCards(
      assistantContent,
      conversationId,
      artifactFilenamesThisTurn,
    );
    if (materialized !== assistantContent) {
      assistantContent = materialized;
      currentActiveStream.assistantContent = assistantContent;
      broadcastChunk(JSON.stringify({ type: "content_replace", content: assistantContent }));
    }
  }

  stopApprovalKeepalive();
  currentActiveStream.isDone = true;
  currentActiveStream.streamError = streamError;
  currentActiveStream.usageStats = usageStats;

  if (!currentActiveStream.suppressPersist) {
    doSaveTurn();
    subagentManager.flushPendingForConversation(conversationId);
  } else {
    unsubscribeApprovalTiming();
  }
  setTimeout(() => {
    if (activeStreams.get(conversationId) === currentActiveStream) {
      activeStreams.delete(conversationId);
    }
  }, 5000);
}

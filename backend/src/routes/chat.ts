import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { backendRegistry } from "../registry.js";
import { persistChatTurn } from "./conversations.js";
import { assignAttachmentsToConversation } from "./uploads.js";
import db, { DATA_DIR } from "../db.js";
import {
  MAIN_MODEL_MAX_TOOL_ROUNDS,
  type ArtifactRow,
  type AttachmentRow,
  type MessageRow,
  type ModelSettingRow,
  type SlashToolSelection,
} from "../types.js";
import { getAdapter } from "../adapters/index.js";
import { mcpManager } from "../services/mcp.js";
import { extractDocumentTextAsync } from "../services/documentExtractor.js";
import {
  isLikelyBinaryBuffer,
  listWorkspaceEntries,
  resolveEffectiveWorkspace,
  resolveWorkspacePath,
} from "../services/builtinTools/tools/workspaceUtils.js";
import {
  getPendingApprovals,
  resolveToolApproval,
  subscribeApprovalTiming,
} from "../services/toolApproval.js";
import { getAllPromptTemplates } from "./promptTemplates.js";
import {
  applyPersistedCompactionToMessages,
  compactMessagesWithLLM,
  getLatestConversationCompaction,
  isUpstreamContextLengthError,
  saveConversationCompaction,
} from "../services/contextCompaction.js";
import {
  compactStaleToolOutputs,
  estimateMessagesTokens,
  estimateToolDefinitionsTokens,
} from "../services/contextWindow.js";
import {
  formatChecklistMarkdown,
  getConversationChecklist,
} from "../services/checklist.js";
import {
  closeUnclosedTags,
  extractTextToolCalls,
  runGenerationPass,
} from "../services/agent/generationPass.js";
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
} from "../services/agent/loopDetector.js";
import {
  buildParentSubagentGuidance,
  buildToolUseGuidance,
  buildWorkspacePromptBlock,
} from "../services/agent/promptBuilders.js";
import { subagentManager } from "../services/subagents/subagentManager.js";

interface ChatCompletionBody {
  model: string;
  messages: Array<{ id?: string; role: string; content: string | any[]; attachments?: string[] }>;
  temperature?: number;
  conversationId?: string;
  userMessageId?: string;
  userParentId?: string;
  assistantMessageId?: string;
  isContinue?: boolean;
  isReconnect?: boolean;
  attachments?: string[];
  injectedTools?: SlashToolSelection[];
  [key: string]: unknown;
}

function sendJsonError(reply: FastifyReply, status: number, message: string) {
  reply.code(status).send({ error: { message } });
}

function reconstructToolCalls(messages: any[]): any[] {
  const reconstructed: any[] = [];
  const MAX_HISTORICAL_TOOL_CHARS = 1500;
  for (const msg of messages) {
    if (msg.role === "assistant" && typeof msg.content === "string") {
      let newContent = msg.content
        .replace(/<context_notice>[\s\S]*?<\/context_notice>/g, "")
        .replace(/<router_execution>([\s\S]*?)<\/router_execution>/g, "");
      const toolExecRegex = /<tool_execution>([\s\S]*?)<\/tool_execution>/g;
      const toolExecs: any[] = [];
      newContent = newContent.replace(toolExecRegex, (match: string, jsonStr: string) => {
        try {
          const parsed = JSON.parse(jsonStr);
          if (parsed && parsed.toolName !== "context_compaction") {
            toolExecs.push(parsed);
          }
        } catch {
          console.warn("[blombrain] Failed to parse tool_execution JSON in history");
        }
        return "";
      });
      const cleanContent = newContent.trim();

      if (toolExecs.length > 0) {
        reconstructed.push({
          ...msg,
          content: cleanContent,
          tool_calls: toolExecs.map(e => ({
            id: e.callId || `call_${Date.now()}`,
            type: "function",
            function: { name: e.toolName, arguments: typeof e.args === "string" ? e.args : JSON.stringify(e.args || {}) }
          }))
        });
        for (const e of toolExecs) {
          let finalContent = typeof e.result === "string" ? e.result : "";
          if (e.status === "cancelled") {
            finalContent = "[Tool execution was cancelled by the user.]";
          } else if (e.status === "error") {
            finalContent = `[Error executing tool: ${e.result}]\n\nINSTRUCTION: The tool call failed. Analyze the error carefully. If it is a parameter validation or usage error, try calling the tool again with corrected arguments. If the error is unrecoverable (e.g., API limits, missing credentials), inform the user about the failure.`;
          } else if (finalContent.length > MAX_HISTORICAL_TOOL_CHARS) {
            const head = finalContent.slice(0, 750).trimEnd();
            const tail = finalContent.slice(-450).trimStart();
            finalContent = `${head}\n... [Historical ${e.toolName || "tool"} output compacted: ${finalContent.length} chars] ...\n${tail}`;
          }
          reconstructed.push({
            role: "tool",
            tool_call_id: e.callId || `call_${Date.now()}`,
            name: e.toolName,
            content: finalContent
          });
        }
        continue;
      } else {
        reconstructed.push({ ...msg, content: cleanContent });
        continue;
      }
    }
    reconstructed.push(msg);
  }
  return reconstructed;
}

export interface ActiveStream {
  conversationId: string;
  userMessageId: string;
  userParentId: string | null;
  assistantMessageId: string;
  model: string;
  originalUserContent: string;
  attachmentIds?: string[];
  assistantContent: string;
  activeToolEvent?: Record<string, any> | null;
  toolEvents: Map<string, Record<string, any>>;
  activeSubagentIds: Set<string>;
  reasoningMode: "oob" | "inband" | null;
  thinkingStartMs: number;
  usageStats: any;
  streamError: string | null;
  startTime: number;
  isDone: boolean;
  abortController: AbortController;
  /** Manual "break the loop" handle: stops tool use and forces a final answer without killing the turn. */
  interrupt: RunInterruptHandle;
  subscribers: Set<FastifyReply>;
  doSaveTurn: () => void;
}

export const activeStreams = new Map<string, ActiveStream>();

/** Convert MCP tool definitions to OpenAI-compatible tool schema format. */
function mcpToolsToOpenAIFormat(mcpTools: import("../services/mcp.js").McpToolDefinition[]) {
  return mcpTools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description ?? "",
      parameters: t.inputSchema ?? { type: "object", properties: {} },
    },
  }));
}

/** Helper to run a promise with a timeout, used for MCP tool calls. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

function buildArtifactCardTag(conversationId: string, filename: string): string | null {
  const row = db.prepare(
    "SELECT * FROM artifacts WHERE conversation_id = ? AND filename = ?"
  ).get(conversationId, filename) as any;
  if (!row) return null;

  const safeTitle = String(row.title ?? filename).replace(/"/g, "'");
  return `<artifact-card id="${row.id}" filename="${row.filename}" title="${safeTitle}" lang="${row.language}"></artifact-card>`;
}

function materializeArtifactCards(
  content: string,
  conversationId: string,
  createdFilenames: Set<string>
): string {
  // Mask internal structured blocks so we never mutate JSON inside <tool_execution>
  // (e.g. create_artifact's own result text mentioning `[artifact: ...]`) or <think> blocks.
  const maskedBlocks: string[] = [];
  let result = content.replace(
    /<tool_execution>[\s\S]*?<\/tool_execution>|<router_execution>[\s\S]*?<\/router_execution>|<context_notice>[\s\S]*?<\/context_notice>|<(think|thought|reason|reasoning)>[\s\S]*?<\/\1>/gi,
    (match) => {
      const idx = maskedBlocks.length;
      maskedBlocks.push(match);
      return `\u0000MASKED_BLOCK_${idx}\u0000`;
    }
  );
  const placed = new Set<string>();

  // Replace every [artifact: x] / [present: x] placeholder in visible prose whose artifact exists.
  result = result.replace(/\[(?:artifact|present):\s*([^\]\n]+)\]/gi, (match, rawName) => {
    const filename = String(rawName).trim();
    const card = buildArtifactCardTag(conversationId, filename);
    if (card) {
      placed.add(filename);
      return `\n${card}\n`;
    }
    return match; // artifact not found -> leave placeholder as-is
  });

  // Append cards for artifacts created/presented this turn that never got a placeholder.
  for (const filename of createdFilenames) {
    if (placed.has(filename)) continue;
    if (result.includes(`filename="${filename}"`)) continue; // already embedded in visible prose
    const card = buildArtifactCardTag(conversationId, filename);
    if (card) {
      result += `\n${card}\n`;
      placed.add(filename);
    }
  }

  for (let i = 0; i < maskedBlocks.length; i++) {
    result = result.replace(`\u0000MASKED_BLOCK_${i}\u0000`, () => maskedBlocks[i]);
  }

  return result;
}

export async function chatRoutes(app: FastifyInstance) {
  app.post("/api/chat/stop", async (req: FastifyRequest, reply: FastifyReply) => {
    const { conversationId } = req.body as { conversationId: string };
    if (!conversationId) return sendJsonError(reply, 400, "conversationId is required");

    const stream = activeStreams.get(conversationId);
    if (stream && !stream.isDone) {
      stream.streamError = "Operation aborted";
      stream.abortController.abort();
      stream.doSaveTurn();
      activeStreams.delete(conversationId);
    }
    subagentManager.stopAllForConversation(conversationId);
    return reply.send({ success: true });
  });

  /**
   * Manual "break the loop": keeps the turn alive but stops tool use (including running subagents) and
   * forces a final answer from what has been gathered so far.
   */
  app.post("/api/chat/interrupt", async (req: FastifyRequest, reply: FastifyReply) => {
    const { conversationId } = req.body as { conversationId: string };
    if (!conversationId) return sendJsonError(reply, 400, "conversationId is required");

    const stream = activeStreams.get(conversationId);
    let mainInterrupted = false;
    if (stream && !stream.isDone) {
      stream.interrupt.request();
      mainInterrupted = true;
    }
    const subagentsInterrupted = subagentManager.interruptAllForConversation(conversationId);
    return reply.send({ success: true, mainInterrupted, subagentsInterrupted });
  });

  app.get("/api/chat/pending-approvals", async (req: FastifyRequest, reply: FastifyReply) => {
    const query = (req.query ?? {}) as { conversationId?: string };
    const convId = typeof query.conversationId === "string" && query.conversationId.trim()
      ? query.conversationId.trim()
      : undefined;
    const stream = convId ? activeStreams.get(convId) : undefined;
    const toolStates = stream ? Array.from(stream.toolEvents.values()) : [];
    return reply.send({ approvals: getPendingApprovals(convId), toolStates });
  });

  app.post("/api/chat/tool-approval", async (req: FastifyRequest, reply: FastifyReply) => {
    const {
      callId,
      approved,
      approveAllInTurn,
      approvalScope,
      allowNetwork,
      editedCommand,
      rejectFeedback,
    } = (req.body ?? {}) as {
      conversationId?: string;
      callId?: string;
      approved?: boolean;
      approveAllInTurn?: boolean;
      approvalScope?: "once" | "conversation" | "folder" | "global";
      allowNetwork?: boolean;
      editedCommand?: string;
      rejectFeedback?: string;
    };
    if (!callId || typeof callId !== "string") {
      return sendJsonError(reply, 400, "callId is required");
    }
    const decision = approveAllInTurn ? "approved_all_turn" : approved ? "approved" : "rejected";
    const normalizedScope =
      approvalScope === "conversation" || approvalScope === "folder" || approvalScope === "global"
        ? approvalScope
        : "once";
    const resolved = resolveToolApproval(callId, decision, {
      approvalScope: normalizedScope,
      allowNetwork: typeof allowNetwork === "boolean" ? allowNetwork : undefined,
      editedCommand: typeof editedCommand === "string" ? editedCommand : undefined,
      rejectFeedback: typeof rejectFeedback === "string" ? rejectFeedback : undefined,
    });
    return reply.send({ ok: true, resolved });
  });

  app.post("/api/chat/completions", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as ChatCompletionBody;
    if (!body?.model || !Array.isArray(body.messages)) {
      return sendJsonError(reply, 400, "Request body must include `model` and `messages`.");
    }

    const conversationId = body.conversationId ?? crypto.randomUUID();

    // 1. If an active stream is ALREADY running for this conversation, attach to it
    const existingStream = activeStreams.get(conversationId);
    if (existingStream && !existingStream.isDone) {
      reply.hijack();
      req.socket?.setNoDelay?.(true);
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      reply.raw.flushHeaders?.();

      reply.raw.write(`data: ${JSON.stringify({
        type: "meta",
        conversationId,
        title: "Chat",
        isNew: false,
        isReconnect: true,
        userMessageId: existingStream.userMessageId,
        assistantMessageId: existingStream.assistantMessageId,
        stats: existingStream.usageStats,
      })}\n\n`);

      if (existingStream.assistantContent) {
        reply.raw.write(`data: ${JSON.stringify({
          id: `chatcmpl-${existingStream.userMessageId}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: existingStream.model,
          choices: [{ index: 0, delta: { content: existingStream.assistantContent }, finish_reason: null }],
        })}\n\n`);
      }

      if (existingStream.toolEvents.size > 0) {
        for (const ev of existingStream.toolEvents.values()) {
          if (ev.status === "awaiting_approval" || ev.status === "executing" || ev.status === "polling") {
            reply.raw.write(`data: ${JSON.stringify(ev)}\n\n`);
          }
        }
      } else if (existingStream.activeToolEvent) {
        reply.raw.write(`data: ${JSON.stringify(existingStream.activeToolEvent)}\n\n`);
      }

      existingStream.subscribers.add(reply);
      const onDisconnect = () => { existingStream.subscribers.delete(reply); };
      reply.raw.on("close", onDisconnect);
      req.raw.on("aborted", onDisconnect);
      return;
    }

    // If this was strictly a reconnect attempt and the stream already finished, return persisted message without starting a duplicate generation
    if (body.isReconnect) {
      reply.hijack();
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      if (body.assistantMessageId) {
        const savedAsst = db.prepare("SELECT * FROM messages WHERE id = ?").get(body.assistantMessageId) as MessageRow | undefined;
        const convRow = db.prepare("SELECT title FROM conversations WHERE id = ?").get(conversationId) as { title?: string } | undefined;
        if (savedAsst) {
          reply.raw.write(`data: ${JSON.stringify({
            type: "meta",
            conversationId,
            title: convRow?.title || "Chat",
            isNew: false,
            isReconnect: true,
            userMessageId: savedAsst.parent_id ?? "",
            assistantMessageId: savedAsst.id,
            stats: savedAsst.stats ? JSON.parse(savedAsst.stats) : undefined,
          })}\n\n`);
          reply.raw.write(`data: ${JSON.stringify({
            type: "content_replace",
            content: savedAsst.content || "",
          })}\n\n`);
        }
      }
      reply.raw.write("data: [DONE]\n\n");
      reply.raw.end();
      return;
    }

    // 2. Start new generation stream
    const abortController = new AbortController();

    let targetModelId = body.model;
    const settingRow = db.prepare("SELECT * FROM model_settings WHERE id = ?").get(body.model) as ModelSettingRow | undefined;
    if (settingRow && settingRow.is_preset && settingRow.base_model_id) {
      targetModelId = settingRow.base_model_id;
    }

    const resolved = backendRegistry.resolveModelId(targetModelId);
    if (!resolved) {
      return sendJsonError(reply, 400, `Model id "${body.model}" (resolved to "${targetModelId}") doesn't match any configured backend prefix.`);
    }
    const { backend, rawModelId } = resolved;
    if (!backend.isEnabled) {
      return sendJsonError(reply, 409, `Backend "${backend.name}" is disabled. Enable it in Settings > Backends to use this model.`);
    }

    // -----------------------------------------------------------------------
    // 3. Fetch per-conversation excluded MCP/Skill IDs, tools_enabled, memory_enabled, and overrides from DB
    // -----------------------------------------------------------------------
    let excludedMcps: string[] = Array.isArray((body as any).excludedMcps) ? (body as any).excludedMcps : [];
    let excludedSkills: string[] = Array.isArray((body as any).excludedSkills) ? (body as any).excludedSkills : [];
    let toolsEnabled = (body as any).toolsEnabled !== undefined ? Boolean((body as any).toolsEnabled) : true;
    let convMemoryEnabled: boolean | null =
      (body as any).memoryEnabled !== undefined && (body as any).memoryEnabled !== null
        ? Boolean((body as any).memoryEnabled)
        : null;
    let convSystemPromptOverride: string | null =
      typeof (body as any).systemPromptOverride === "string"
        ? (body as any).systemPromptOverride.trim() || null
        : null;
    let convSamplingOverrides: { temperature?: number | null; maxTokens?: number | null; reasoningEffort?: string | null } | null =
      (body as any).samplingOverrides && typeof (body as any).samplingOverrides === "object"
        ? (body as any).samplingOverrides
        : null;

    if (body.conversationId) {
      const convRow = db.prepare("SELECT excluded_mcps, excluded_skills, tools_enabled, memory_enabled, system_prompt_override, sampling_overrides FROM conversations WHERE id = ?").get(body.conversationId) as any;
      if (convRow) {
        if ((body as any).excludedMcps === undefined) {
          try { excludedMcps = JSON.parse(convRow.excluded_mcps || "[]"); } catch { }
        }
        if ((body as any).excludedSkills === undefined) {
          try { excludedSkills = JSON.parse(convRow.excluded_skills || "[]"); } catch { }
        }
        if ((body as any).toolsEnabled === undefined && convRow.tools_enabled !== undefined && convRow.tools_enabled !== null) {
          toolsEnabled = Boolean(convRow.tools_enabled);
        }
        if (convMemoryEnabled === null && convRow.memory_enabled !== undefined && convRow.memory_enabled !== null) {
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
      ? (body.forcedTools as string[])
      : Array.isArray(body.forceTools)
        ? (body.forceTools as string[])
        : [];

    const isContinue = !!body.isContinue;
    let contextLimit = settingRow?.ctx_length ?? null;

    let userMessageId: string;
    let userParentId: string | null;
    let assistantMessageId: string;
    let originalUserContent: string = fallbackOriginalUserContent;
    let initialAssistantContent: string = "";

    if (isContinue && body.assistantMessageId) {
      assistantMessageId = body.assistantMessageId;
      const existingAsst = db.prepare("SELECT * FROM messages WHERE id = ?").get(assistantMessageId) as MessageRow | undefined;
      if (!existingAsst) {
        return sendJsonError(reply, 400, "Cannot continue: assistant message not found.");
      }
      userMessageId = existingAsst.parent_id!;
      initialAssistantContent = existingAsst.content || "";

      const existingUser = db.prepare("SELECT * FROM messages WHERE id = ?").get(userMessageId) as MessageRow | undefined;
      if (existingUser) {
        userParentId = existingUser.parent_id ?? null;
        originalUserContent = existingUser.content || fallbackOriginalUserContent;
      } else {
        userParentId = null;
      }
    } else {
      userMessageId = body.userMessageId ? String(body.userMessageId) : crypto.randomUUID();
      userParentId = body.userParentId ? String(body.userParentId) : null;
      assistantMessageId = body.assistantMessageId ? String(body.assistantMessageId) : crypto.randomUUID();
    }

    const attachmentIds = body.attachments;

    // Hijack response and start SSE stream early so routing progress can be emitted
    reply.hijack();
    req.socket?.setNoDelay?.(true);
    reply.raw.writeHead(200, {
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
          if (!sub.raw.writableEnded) sub.raw.write(": keepalive\n\n");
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
            const isChildSubagentTool = Boolean(parsed.subagentId && parsed.toolName !== "spawn_subagent");
            if (!isChildSubagentTool) {
              streamRef.toolEvents.set(parsed.callId, parsed);
              if (parsed.status === "executing" || parsed.status === "awaiting_approval" || parsed.status === "polling") {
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
            const isChildSubagentTool = Boolean(parsed.subagentId && parsed.toolName !== "spawn_subagent");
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
        if (!sub.raw.writableEnded) sub.raw.write(line);
      }
    }

    const isNewConversation = !body.conversationId;
    if (isNewConversation) {
      reply.raw.write(`data: ${JSON.stringify({
        type: "meta",
        conversationId,
        title: "New conversation",
        isNew: true,
        userMessageId,
        assistantMessageId,
      })}\n\n`);
    }

    let assistantContent = isContinue ? initialAssistantContent : "";
    const artifactFilenamesThisTurn = new Set<string>();
    let routerRawText = "";
    const userQuery = originalUserContent;
    let currentToolExecution: { callId: string; toolName: string; args: any } | null = null;
    let streamError: string | null = null;
    let usageStats: {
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
    } | undefined;

    let totalGenerationMs = 0;
    let totalCompletionTokens = 0;
    let totalPromptTokens = 0;
    let lastPassPromptTokens: number | undefined;
    let passCount = 0;
    let lastRawUsage: any = null;
    const turnSubagentStats = new Map<string, import("../types.js").SubagentRunStats>();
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
      if (hasPersisted) return;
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
          if (typeof subStat.completionTokens === "number") subagentCompletionTokens += subStat.completionTokens;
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
        usageStats.completionTokens = combinedCompletionTokens > 0 ? combinedCompletionTokens : undefined;
        usageStats.totalTokens =
          combinedPromptTokens > 0 || combinedCompletionTokens > 0
            ? combinedPromptTokens + combinedCompletionTokens
            : undefined;
        usageStats.passes = combinedPasses > 0 ? combinedPasses : undefined;

        usageStats.generationMs = combinedGenerationMs > 0 ? Math.round(combinedGenerationMs) : undefined;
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
          userMessageId,
          userParentId,
          userContent: originalUserContent,
          assistantMessageId,
          assistantContent,
          assistantError: currentActiveStream.streamError ?? streamError ?? undefined,
          assistantStats: usageStats,
          toolsEnabled,
        });

        if (attachmentIds && Array.isArray(attachmentIds)) {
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
          if (!sub.raw.writableEnded) {
            sub.raw.write(metaEvent);
            sub.raw.write("data: [DONE]\n\n");
            sub.raw.end();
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

    const onClientDisconnect = () => { subscribers.delete(reply); };
    reply.raw.on("close", onClientDisconnect);
    req.raw.on("aborted", onClientDisconnect);

    const { extractPrefixTokens, resolveSlashInjections, routeToolsAndSkills, buildRecentContext } = await import(
      "../services/toolRouter.js"
    );

    const effectiveWorkspace = resolveEffectiveWorkspace(conversationId);

    const slashInjections = !isContinue
      ? await resolveSlashInjections(
          Array.isArray(body.injectedTools) ? body.injectedTools : [],
          originalUserContent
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
          }
        );
        mcpTools = routingResult.mcpTools ?? [];
        activeSkills = routingResult.selectedSkills ?? [];
        builtInTools = routingResult.selectedBuiltInTools ?? [];
      } catch (err) {
        if (!abortController.signal.aborted && !(err instanceof Error && (err.name === "AbortError" || err.message.includes("aborted")))) {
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
      currentActiveStream.doSaveTurn();
      activeStreams.delete(conversationId);
      return;
    }

    // Emit generating status event
    broadcastChunk(JSON.stringify({ type: "status", status: "generating" }));

    // -----------------------------------------------------------------------
    // 5. Build outgoing messages
    // -----------------------------------------------------------------------
    let outgoingMessages = reconstructToolCalls([...body.messages]);

    if (isContinue && outgoingMessages.length > 0 && outgoingMessages[outgoingMessages.length - 1].role === "assistant") {
      outgoingMessages[outgoingMessages.length - 1].content = initialAssistantContent;
    }

    const globalSettingsRow = db.prepare(
      "SELECT ctx_overflow_behavior, reasoning_injection_mode, network_tools_enabled, disabled_builtin_tools, memory_enabled, cross_chat_recall_enabled, cross_chat_include_archived, subagents_enabled, subagent_max_concurrent, subagent_max_tool_rounds, subagent_timeout_sec, subagent_allowed_models, subagent_default_model, subagent_allow_mcp, loop_detection_enabled, loop_detection_sensitivity FROM global_settings WHERE id = 'default'"
    ).get() as any;
    const defaultReasoningMode = globalSettingsRow?.reasoning_injection_mode || "all";
    const effectiveReasoningMode = settingRow?.reasoning_injection_mode || defaultReasoningMode;
    const globalMemoryEnabled = globalSettingsRow?.memory_enabled !== undefined ? Boolean(globalSettingsRow.memory_enabled) : true;
    const effectiveMemoryEnabled = convMemoryEnabled !== null ? convMemoryEnabled : globalMemoryEnabled;
    const crossChatRecallEnabled = globalSettingsRow?.cross_chat_recall_enabled !== undefined ? Boolean(globalSettingsRow.cross_chat_recall_enabled) : true;
    const crossChatIncludeArchived = Boolean(globalSettingsRow?.cross_chat_include_archived);
    const disabledBuiltInSet = new Set<string>();
    if (globalSettingsRow?.disabled_builtin_tools) {
      try {
        const parsed = JSON.parse(globalSettingsRow.disabled_builtin_tools);
        if (Array.isArray(parsed)) {
          for (const item of parsed) disabledBuiltInSet.add(String(item));
        }
      } catch { }
    }
    let subagentAllowedModels: string[] = [];
    if (globalSettingsRow?.subagent_allowed_models) {
      try {
        const parsed = JSON.parse(globalSettingsRow.subagent_allowed_models);
        if (Array.isArray(parsed)) {
          subagentAllowedModels = parsed.map((m: any) => String(m).trim()).filter(Boolean);
        }
      } catch { }
    }
    const loopDetectionEnabled =
      globalSettingsRow?.loop_detection_enabled !== undefined
        ? Boolean(globalSettingsRow.loop_detection_enabled)
        : true;
    const loopDetectionSensitivity: "relaxed" | "balanced" | "strict" =
      globalSettingsRow?.loop_detection_sensitivity === "strict" ||
      globalSettingsRow?.loop_detection_sensitivity === "relaxed"
        ? globalSettingsRow.loop_detection_sensitivity
        : "balanced";

    const subagentSettings = {
      enabled: Boolean(globalSettingsRow?.subagents_enabled) && !disabledBuiltInSet.has("spawn_subagent"),
      maxConcurrent: Math.max(1, Math.min(5, Number(globalSettingsRow?.subagent_max_concurrent ?? 2) || 2)),
      maxToolRounds: Math.max(5, Math.min(MAIN_MODEL_MAX_TOOL_ROUNDS, Number(globalSettingsRow?.subagent_max_tool_rounds ?? 60) || 60)),
      timeoutSec: Math.max(0, Math.min(86400, Number(globalSettingsRow?.subagent_timeout_sec ?? 0) || 0)),
      allowedModels: subagentAllowedModels,
      defaultModel:
        typeof globalSettingsRow?.subagent_default_model === "string" && globalSettingsRow.subagent_default_model.trim()
          ? globalSettingsRow.subagent_default_model.trim()
          : null,
      allowMcp: globalSettingsRow?.subagent_allow_mcp !== undefined ? Boolean(globalSettingsRow.subagent_allow_mcp) : true,
      loopDetectionEnabled,
      loopDetectionSensitivity,
    };

    const { filterReasoningContent } = await import("../services/contextWindow.js");
    outgoingMessages = filterReasoningContent(outgoingMessages, effectiveReasoningMode as any);

    const effectiveSystemPrompt = [settingRow?.system_prompt, convSystemPromptOverride]
      .filter((p) => typeof p === "string" && p.trim().length > 0)
      .join("\n\n");

    if (effectiveSystemPrompt) {
      if (outgoingMessages.length > 0 && outgoingMessages[0].role === "system") {
        outgoingMessages[0] = { ...outgoingMessages[0], content: effectiveSystemPrompt };
      } else {
        outgoingMessages.unshift({ role: "system", content: effectiveSystemPrompt });
      }
    }

    function appendSystemBlock(block: string) {
      if (!block.trim()) return;
      if (outgoingMessages.length > 0 && outgoingMessages[0].role === "system") {
        outgoingMessages[0] = {
          ...outgoingMessages[0],
          content: outgoingMessages[0].content + "\n\n" + block,
        };
      } else {
        outgoingMessages.unshift({ role: "system", content: block });
      }
    }

    if (toolsEnabled || slashInjections.hasInjections) {
      const hasAttachedWorkspace = Boolean(effectiveWorkspace.path);
      const hasWritableWorkspace = Boolean(effectiveWorkspace.path && effectiveWorkspace.writeEnabled);
      appendSystemBlock(
        buildToolUseGuidance({ hasAttachedWorkspace, hasWritableWorkspace })
      );
    }

    // Inject conversation scratchpad and top relevant persistent user memories into the system prompt
    if (toolsEnabled || builtInTools.some((t) => t.category === "memory")) {
      const { getScratchpadEntries, searchMemories } = await import("../services/memory.js");
      const memoryGuideLines: string[] = [];
      if (effectiveMemoryEnabled) {
        memoryGuideLines.push(
          `- Persistent memory (\`memory_set\`, \`memory_search\`, \`memory_update\`, \`memory_delete\`): proactively save durable user preferences, facts, or standing project context when the user shares or asks to remember them, and search memory when prior user context may apply.`
        );
      }
      if (crossChatRecallEnabled) {
        memoryGuideLines.push(
          `- Past conversations (\`chat_history_search\`): search earlier chats whenever the user refers to prior discussions or decisions.`
        );
      }
      memoryGuideLines.push(
        `- Conversation scratchpad (\`scratchpad_set\`, \`scratchpad_get\`, \`scratchpad_update\`, \`scratchpad_delete\`): use for temporary working notes or intermediate variables in this chat.`
      );
      memoryGuideLines.push(
        `- Implementation plan (\`write_implementation_plan\`, \`read_implementation_plan\`): for complex or multi-file tasks, write a clear Markdown implementation plan (saved as 'implementation_plan.md' in Artifacts without cluttering the project workspace).`
      );
      memoryGuideLines.push(
        `- Live task checklist (\`checklist_set\`, \`checklist_update\`, \`checklist_get\`): for multi-step tasks, create a structured checklist with \`checklist_set\` and update item statuses (\`in_progress\`, \`completed\`, \`skipped\`) repeatedly during the turn via \`checklist_update\` so both you and the user can track progress in real time.`
      );
      const memoryBlocks: string[] = [`MEMORY, PLANNING & CHECKLIST:\n${memoryGuideLines.join("\n")}`];

      const currentChecklist = getConversationChecklist(conversationId);
      if (currentChecklist && currentChecklist.items.length > 0) {
        memoryBlocks.push(
          `CURRENT TASK CHECKLIST (update progress via checklist_update):\n${formatChecklistMarkdown(currentChecklist)}`
        );
      }

      const existingPlan = db
        .prepare<[string], { title: string; updated_at: number }>(
          "SELECT title, updated_at FROM artifacts WHERE conversation_id = ? AND filename = 'implementation_plan.md'"
        )
        .get(conversationId);
      if (existingPlan) {
        memoryBlocks.push(
          `IMPLEMENTATION PLAN: An implementation plan ('${existingPlan.title}') exists for this chat. Call read_implementation_plan to review it or write_implementation_plan to update it.`
        );
      }

      const scratchEntries = getScratchpadEntries(conversationId);
      if (scratchEntries.length > 0) {
        const formattedScratch = scratchEntries
          .map((e) => `[${e.key}]: ${e.content}`)
          .join("\n");
        memoryBlocks.push(
          `CONVERSATION SCRATCHPAD (current notes for this chat; manage via scratchpad_set / scratchpad_update / scratchpad_delete):\n${formattedScratch}`
        );
      }

      if (effectiveMemoryEnabled && userQuery.trim()) {
        try {
          const relevantMemories = await searchMemories(userQuery, 5, true, abortController.signal);
          if (relevantMemories.length > 0) {
            const formattedMems = relevantMemories
              .map((m) => `- (${m.category}, id=${m.id}): ${m.content}`)
              .join("\n");
            memoryBlocks.push(
              `RELEVANT PERSISTENT USER MEMORIES (manage via memory_set / memory_update / memory_delete / memory_search):\n${formattedMems}`
            );
          }
        } catch { }
      }

      appendSystemBlock(memoryBlocks.join("\n\n"));
    }

    // Inject skill instructions into the context if any skills are active.
    // Key design decisions:
    //   1. Append to the FIRST system message rather than inserting a second one.
    //      Many open-weight models (Llama/Gemma variants) degrade with multiple system messages.
    //   2. Inject skill instructions verbatim. The anchor reminder is sufficient
    //      to prevent the model from confusing skill template content with prior
    //      conversation history.
    //   3. Add a short reminder of the user's original request just before their
    //      message so the model cannot lose track of the actual task across tool rounds.
    if (activeSkills.length > 0) {
      const { getSkillFiles, getSkillScripts } = await import("../services/skills.js");

      const skillsBlock = activeSkills.map((s) =>
        `### Skill: ${s.name}\n${s.description}\n\nInstructions:\n${s.instructions}`
      ).join("\n\n---\n\n");

      let skillFilesInstructions = "";
      const activeSkillsWithFiles = activeSkills.filter(s => getSkillFiles(s.dirPath).length > 0);
      if (activeSkillsWithFiles.length > 0) {
        const filesBlock = activeSkillsWithFiles.map(s => {
          const files = getSkillFiles(s.dirPath).map(f => `- ${f}`).join("\n");
          return `Skill Name: "${s.name}" companion files:\n${files}`;
        }).join("\n\n");

        skillFilesInstructions =
          `\n\nAVAILABLE SKILL FILES:\n` +
          `If a skill references companion files (such as \`references/*.md\`, templates, examples, or scripts), call the \`read_skill_file\` tool natively with:\n` +
          `- skill_name: "${activeSkillsWithFiles[0].name}"\n` +
          `- path: Relative path listed below (e.g., "${getSkillFiles(activeSkillsWithFiles[0].dirPath)[0]}")\n\n` +
          `${filesBlock}`;
      }

      let scriptInstructions = "";
      const activeSkillsWithScripts = activeSkills.filter(s => getSkillScripts(s.dirPath).length > 0);
      if (activeSkillsWithScripts.length > 0) {
        const scriptsBlock = activeSkillsWithScripts.map(s => {
          const scripts = getSkillScripts(s.dirPath).map(script => `- ${script}`).join("\n");
          return `Skill Name: "${s.name}" (ID: "${s.id}") has scripts:\n${scripts}`;
        }).join("\n\n");

        scriptInstructions =
          `\n\nAVAILABLE SKILL SCRIPTS:\n` +
          `If a skill instruction directs you to run a script (such as \`scripts/init-artifact.sh <project-name>\` or \`scripts/bundle-artifact.sh\`), you MUST call the \`execute_skill_script\` tool function with:\n` +
          `- skill_name: The name of the skill (e.g., "${activeSkillsWithScripts[0].name}")\n` +
          `- script_name: The script filename (e.g., "${getSkillScripts(activeSkillsWithScripts[0].dirPath)[0]}")\n` +
          `- cwd: (Optional) Subdirectory to run the script in, relative to the workspace root. Useful for running scripts inside generated projects.\n` +
          `- args: Array of string arguments (e.g., ["my-project"])\n\n` +
          `DO NOT output text commands or XML tags like "<execute_skill_script />". Call the tool function natively.\n\n${scriptsBlock}`;
      }

      const skillContent =
        `ACTIVE SKILLS -- apply these instructions directly in your response.\n` +
        `CRITICAL INSTRUCTION: Skills themselves are procedural references, NOT tools or function calls. ` +
        `DO NOT attempt to call them. Follow their instructions and incorporate the behavior directly into your output.` +
        skillFilesInstructions +
        scriptInstructions + `\n\n` +
        skillsBlock;

      appendSystemBlock(skillContent);

      // Anchor the model to the actual user request by inserting a reminder system message
      // immediately before the first user message. This prevents the model from treating
      // skill template content as conversation history and losing the original task.
      const truncatedRequest = originalUserContent.length > 500
        ? originalUserContent.substring(0, 500) + "... [truncated]"
        : originalUserContent;
      const firstUserIdx = outgoingMessages.findIndex((m) => m.role === "user");
      if (firstUserIdx !== -1) {
        outgoingMessages.splice(firstUserIdx, 0, {
          role: "system",
          _isSkillAnchorReminder: true,
          content: `Reminder: the user's actual request for this turn is: "${truncatedRequest}". Apply the skill instructions above to address this request directly.`,
        });
      }
    }

    const { builtInToolRegistry } = await import("../services/builtinTools/index.js");

    const hasWritableWorkspace = Boolean(effectiveWorkspace.path && effectiveWorkspace.writeEnabled);

    if (!hasWritableWorkspace && (toolsEnabled || builtInTools.some((t) => t.category === "artifact"))) {
      const artifactGuidance =
        `ARTIFACT & CHAT FILE TOOLS${effectiveWorkspace.path ? " (chat-only sandbox, separate from the read-only local project workspace)" : ""}:\n` +
        `- When generating HTML web pages, SVG graphics, scripts, or standalone markdown documents as chat artifacts, call \`create_artifact\` (once per artifact) instead of printing raw standalone HTML or SVG inside markdown code blocks unless explicitly requested.\n` +
        `- CRITICAL: In your visible text response, you MUST include \`[artifact: filename]\` where the newly created artifact card should appear (example: "Here is the chart:\\n[artifact: chart.svg]").\n` +
        `- To open and display an artifact in the side panel for the user, call \`present_artifact\` (creating or editing a file does not automatically open the panel).\n` +
        `- To inspect chat artifacts or user-uploaded attachments, use \`list_files\`, \`read_file\`, and \`find_in_file\`. To update an existing chat artifact, use \`edit_file\` (matching raw content only; NEVER include \`N | \` line-number prefixes from \`read_file\`) or \`write_file\`.`;

      appendSystemBlock(artifactGuidance);
    }

    if (effectiveWorkspace.path && (toolsEnabled || builtInTools.some((t) => t.category === "workspace"))) {
      appendSystemBlock(
        buildWorkspacePromptBlock({
          workspacePath: effectiveWorkspace.path,
          writeEnabled: effectiveWorkspace.writeEnabled,
          approvalMode: effectiveWorkspace.approvalMode,
          source: effectiveWorkspace.source,
        })
      );
    }

    if (toolsEnabled && subagentSettings.enabled) {
      appendSystemBlock(
        buildParentSubagentGuidance({
          allowedModels: subagentSettings.allowedModels,
          maxConcurrent: subagentSettings.maxConcurrent,
          hasWritableWorkspace,
        })
      );
    }

    // Resolve reusable slash prompt templates (/review, /tests, /explain, etc.) referenced in the user turn
    if (!isContinue && originalUserContent) {
      const slashTokens = extractPrefixTokens(originalUserContent, "/").map((t) => t.toLowerCase());
      const explicitTemplateIds = new Set(
        (Array.isArray(body.injectedTools) ? body.injectedTools : [])
          .filter((sel) => sel && sel.kind === "prompt_template")
          .map((sel) => sel.id)
      );
      if (slashTokens.length > 0 || explicitTemplateIds.size > 0) {
        const allTemplates = getAllPromptTemplates();
        const matchedTemplates = allTemplates.filter(
          (tpl) =>
            slashTokens.includes(tpl.name.toLowerCase()) || explicitTemplateIds.has(tpl.id)
        );
        if (matchedTemplates.length > 0) {
          const tplBlocks = matchedTemplates
            .map((tpl) => `### /${tpl.name}${tpl.description ? ` (${tpl.description})` : ""}\n${tpl.content}`)
            .join("\n\n");
          appendSystemBlock(
            `ACTIVE PROMPT TEMPLATES -- apply these slash template instructions to the user's request:\n${tplBlocks}`
          );
        }
      }
    }

    const { model: _incomingModel, conversationId: _incomingConvId, userMessageId: _umId, userParentId: _upId, assistantMessageId: _amId, attachments: _attachments, messages: _msgs, ...rest } = body;

    let finalTemperature = settingRow?.temperature ?? body.temperature;

    // Helper to embed attachments (images, audio, video, extracted PDF/DOCX/code/text) into a user message
    const selectAttachmentById = db.prepare<[string], AttachmentRow>("SELECT * FROM attachments WHERE id = ?");
    const selectAttachmentsByMessageId = db.prepare<[string], AttachmentRow>("SELECT * FROM attachments WHERE message_id = ? ORDER BY created_at ASC");

    function deriveAudioFormat(mimeType: string, originalName: string): string {
      const lowerMime = mimeType.toLowerCase();
      const ext = path.extname(originalName).toLowerCase().replace(".", "");
      if (lowerMime.includes("mp3") || lowerMime.includes("mpeg") || ext === "mp3") return "mp3";
      if (lowerMime.includes("ogg") || ext === "ogg") return "ogg";
      if (lowerMime.includes("flac") || ext === "flac") return "flac";
      if (lowerMime.includes("webm") || ext === "webm") return "webm";
      if (lowerMime.includes("mp4") || lowerMime.includes("m4a") || ext === "m4a") return "m4a";
      return "wav";
    }

    async function applyAttachmentsToUserMessage(targetMsg: any, rows: AttachmentRow[]) {
      if (!targetMsg || rows.length === 0) return;

      const parts: any[] = [];
      if (typeof targetMsg.content === "string") {
        parts.push({ type: "text", text: targetMsg.content });
      } else if (Array.isArray(targetMsg.content)) {
        parts.push(...targetMsg.content);
      }

      for (const row of rows) {
        if (!row || !fs.existsSync(row.disk_path)) continue;

        if (row.mime_type.startsWith("image/") || row.mime_type.startsWith("video/")) {
          const base64 = fs.readFileSync(row.disk_path).toString("base64");
          parts.push({ type: "image_url", image_url: { url: `data:${row.mime_type};base64,${base64}` } });
        } else if (row.mime_type.startsWith("audio/")) {
          const base64 = fs.readFileSync(row.disk_path).toString("base64");
          const audioFormat = deriveAudioFormat(row.mime_type, row.original_name);
          parts.push({ type: "input_audio", input_audio: { data: base64, format: audioFormat } });
        } else {
          try {
            const extracted = await extractDocumentTextAsync(row.disk_path, row.original_name, row.mime_type);
            if (extracted.isBinary) {
              parts.push({
                type: "text",
                text: `\n\n--- Attached File: ${row.original_name} (${row.mime_type}, binary file) ---`,
              });
            } else {
              const ext =
                extracted.format === "pdf" || extracted.format === "docx"
                  ? "text"
                  : path.extname(row.original_name).replace(".", "") || "text";
              parts.push({
                type: "text",
                text: `\n\n--- Attached Document: ${row.original_name} ---\n\`\`\`${ext}\n${extracted.text}\n\`\`\``,
              });
            }
          } catch {
            parts.push({
              type: "text",
              text: `\n\n--- Attached File: ${row.original_name} (binary attachment) ---`,
            });
          }
        }
      }

      if (parts.length === 1 && parts[0].type === "text") {
        targetMsg.content = parts[0].text;
      } else if (parts.length > 0) {
        targetMsg.content = parts;
      }
    }

    // Process attachments for all user messages in outgoingMessages (including historical turns)
    const lastOutgoingUserMsg = [...outgoingMessages].reverse().find((m) => m.role === "user");
    for (const msg of outgoingMessages) {
      if (msg.role !== "user") continue;

      const isCurrentUserTurn = msg === lastOutgoingUserMsg;
      const collectedById = new Map<string, AttachmentRow>();

      // 1. If message has a persisted message ID, fetch its attachments from DB
      if (typeof msg.id === "string" && msg.id) {
        for (const r of selectAttachmentsByMessageId.all(msg.id)) {
          collectedById.set(r.id, r);
        }
      }

      // 2. If message carries explicit attachment IDs array
      if (Array.isArray(msg.attachments)) {
        for (const attId of msg.attachments) {
          if (typeof attId === "string" && !collectedById.has(attId)) {
            const r = selectAttachmentById.get(attId);
            if (r) collectedById.set(r.id, r);
          }
        }
      }

      // 3. For the latest user turn, also include top-level body.attachments
      if (isCurrentUserTurn && Array.isArray(attachmentIds)) {
        for (const attId of attachmentIds) {
          if (typeof attId === "string" && !collectedById.has(attId)) {
            const r = selectAttachmentById.get(attId);
            if (r) collectedById.set(r.id, r);
          }
        }
      }

      // 4. Resolve @filename / @"file name" mentions in the latest user turn against session attachments, artifacts, and attached workspace files
      const mentionedArtifacts: ArtifactRow[] = [];
      const mentionedWorkspaceFiles: Array<{ relPath: string; content: string; lang: string }> = [];
      if (isCurrentUserTurn && originalUserContent) {
        const atTokens = extractPrefixTokens(originalUserContent, "@");
        if (atTokens.length > 0) {
          const collectedNames = new Set(
            Array.from(collectedById.values()).map((r) => r.original_name.trim().toLowerCase())
          );

          const sessionAtts = db
            .prepare<[string], AttachmentRow>(
              `SELECT a.* FROM attachments a
               JOIN messages m ON a.message_id = m.id
               WHERE m.conversation_id = ?
               ORDER BY a.created_at DESC`
            )
            .all(conversationId);

          const sessionArts = db
            .prepare<[string], ArtifactRow>(
              "SELECT * FROM artifacts WHERE conversation_id = ? ORDER BY updated_at DESC"
            )
            .all(conversationId);

          let cachedWorkspaceFiles: string[] | null = null;

          for (const token of atTokens) {
            const lowerTok = token.toLowerCase();
            if (!collectedNames.has(lowerTok)) {
              const attMatch = sessionAtts.find(
                (a) => a.original_name.trim().toLowerCase() === lowerTok
              );
              if (attMatch) {
                collectedById.set(attMatch.id, attMatch);
                collectedNames.add(lowerTok);
                continue;
              }
            }
            const artMatch = sessionArts.find(
              (a) => a.filename.trim().toLowerCase() === lowerTok
            );
            if (artMatch) {
              if (!mentionedArtifacts.some((m) => m.id === artMatch.id)) {
                mentionedArtifacts.push(artMatch);
              }
              continue;
            }

            if (effectiveWorkspace.path) {
              let candidateRel = token.replace(/^workspace:/i, "").trim();
              const isExplicitDir = candidateRel.endsWith("/");
              const cleanRel = candidateRel.replace(/\/+$/, "");
              let resolvedTarget = null;
              let resolvedDirTarget = null;
              try {
                const candidate = resolveWorkspacePath(effectiveWorkspace.path, cleanRel || ".", {
                  allowRoot: isExplicitDir && !cleanRel,
                });
                if (fs.existsSync(candidate.realPath)) {
                  const st = fs.statSync(candidate.realPath);
                  if (st.isDirectory()) {
                    resolvedDirTarget = candidate;
                  } else if (st.isFile()) {
                    resolvedTarget = candidate;
                  }
                }
              } catch { }

              if (resolvedDirTarget) {
                try {
                  const dirRel = resolvedDirTarget.relPath || ".";
                  const listed = listWorkspaceEntries(effectiveWorkspace.path, {
                    subPath: dirRel,
                    maxDepth: 4,
                    maxEntries: 200,
                    includeDirs: false,
                  });
                  const dirFiles = listed.entries.filter((e) => e.type === "file").map((e) => e.path);
                  const MAX_DIR_FILES = 12;
                  const MAX_DIR_TOTAL_BYTES = 60 * 1024;
                  const MAX_FILE_BYTES = 16 * 1024;
                  let usedBytes = 0;
                  let includedCount = 0;

                  const outlineText =
                    dirFiles.length > 0
                      ? `Directory '${dirRel}/' contains ${dirFiles.length} file(s):\n${dirFiles.map((f) => `- ${f}`).join("\n")}`
                      : `Directory '${dirRel}/' has no visible files.`;
                  if (!mentionedWorkspaceFiles.some((w) => w.relPath === `${dirRel}/ (outline)`)) {
                    mentionedWorkspaceFiles.push({
                      relPath: `${dirRel}/ (outline)`,
                      content: outlineText,
                      lang: "text",
                    });
                  }

                  for (const relFile of dirFiles) {
                    if (includedCount >= MAX_DIR_FILES || usedBytes >= MAX_DIR_TOTAL_BYTES) break;
                    if (mentionedWorkspaceFiles.some((w) => w.relPath === relFile)) continue;
                    try {
                      const fTarget = resolveWorkspacePath(effectiveWorkspace.path, relFile);
                      const fStat = fs.statSync(fTarget.realPath);
                      if (!fStat.isFile()) continue;
                      const readLen = Math.min(fStat.size, MAX_FILE_BYTES, MAX_DIR_TOTAL_BYTES - usedBytes);
                      if (readLen <= 0) break;
                      const fd = fs.openSync(fTarget.realPath, "r");
                      let buf: Buffer;
                      try {
                        buf = Buffer.alloc(readLen);
                        fs.readSync(fd, buf, 0, readLen, 0);
                      } finally {
                        fs.closeSync(fd);
                      }
                      if (isLikelyBinaryBuffer(buf)) continue;
                      usedBytes += readLen;
                      includedCount++;
                      const ext = path.extname(fTarget.relPath).replace(".", "") || "text";
                      const suffix =
                        fStat.size > readLen
                          ? `\n... [truncated; use workspace_read for remaining lines]`
                          : "";
                      mentionedWorkspaceFiles.push({
                        relPath: fTarget.relPath,
                        content: buf.toString("utf-8") + suffix,
                        lang: ext,
                      });
                    } catch { }
                  }
                } catch { }
                continue;
              }

              if (!resolvedTarget && !candidateRel.includes("/")) {
                try {
                  if (!cachedWorkspaceFiles) {
                    const listed = listWorkspaceEntries(effectiveWorkspace.path, {
                      maxDepth: 6,
                      maxEntries: 2000,
                      includeDirs: false,
                    });
                    cachedWorkspaceFiles = listed.entries
                      .filter((e) => e.type === "file")
                      .map((e) => e.path);
                  }
                  const byBasename = cachedWorkspaceFiles.find(
                    (p) => path.posix.basename(p).toLowerCase() === candidateRel.toLowerCase()
                  );
                  if (byBasename) {
                    const candidate = resolveWorkspacePath(effectiveWorkspace.path, byBasename);
                    if (fs.existsSync(candidate.realPath) && fs.statSync(candidate.realPath).isFile()) {
                      resolvedTarget = candidate;
                    }
                  }
                } catch { }
              }

              if (
                resolvedTarget &&
                !mentionedWorkspaceFiles.some((w) => w.relPath === resolvedTarget.relPath)
              ) {
                try {
                  const stat = fs.statSync(resolvedTarget.realPath);
                  const MAX_MENTION_BYTES = 128 * 1024;
                  const readLen = Math.min(stat.size, MAX_MENTION_BYTES);
                  const fd = fs.openSync(resolvedTarget.realPath, "r");
                  let buf: Buffer;
                  try {
                    buf = Buffer.alloc(readLen);
                    fs.readSync(fd, buf, 0, readLen, 0);
                  } finally {
                    fs.closeSync(fd);
                  }
                  if (!isLikelyBinaryBuffer(buf)) {
                    const ext = path.extname(resolvedTarget.relPath).replace(".", "") || "text";
                    const suffix =
                      stat.size > MAX_MENTION_BYTES
                        ? `\n... [truncated at 128 KB; use workspace_read for remaining lines]`
                        : "";
                    mentionedWorkspaceFiles.push({
                      relPath: resolvedTarget.relPath,
                      content: buf.toString("utf-8") + suffix,
                      lang: ext,
                    });
                  }
                } catch { }
              }
            }
          }
        }
      }

      // Keep msg.id for persisted compaction tracking (sanitizeMessagesForProvider strips it before sending)
      delete msg.attachments;

      if (collectedById.size > 0) {
        await applyAttachmentsToUserMessage(msg, Array.from(collectedById.values()));
      }

      if (mentionedArtifacts.length > 0) {
        const artifactBlocks: string[] = [];
        for (const art of mentionedArtifacts) {
          try {
            if (fs.existsSync(art.disk_path)) {
              const rawText = fs.readFileSync(art.disk_path, "utf-8");
              const lang = art.language || path.extname(art.filename).replace(".", "") || "text";
              artifactBlocks.push(
                `\n\n--- Referenced Session Artifact: ${art.filename} ---\n\`\`\`${lang}\n${rawText}\n\`\`\``
              );
            }
          } catch { }
        }
        if (artifactBlocks.length > 0) {
          const combined = artifactBlocks.join("");
          if (typeof msg.content === "string") {
            msg.content += combined;
          } else if (Array.isArray(msg.content)) {
            msg.content.push({ type: "text", text: combined });
          }
        }
      }

      if (mentionedWorkspaceFiles.length > 0) {
        const wsBlocks = mentionedWorkspaceFiles.map(
          (w) =>
            `\n\n--- Referenced Workspace File: ${w.relPath} ---\n\`\`\`${w.lang}\n${w.content}\n\`\`\``
        );
        const combined = wsBlocks.join("");
        if (typeof msg.content === "string") {
          msg.content += combined;
        } else if (Array.isArray(msg.content)) {
          msg.content.push({ type: "text", text: combined });
        }
      }
    }

    // -----------------------------------------------------------------------
    // 6. Build extraParams including MCP tools in OpenAI tool format
    // -----------------------------------------------------------------------
    const extraParams: Record<string, any> = {};
    if (settingRow) {
      if (settingRow.seed !== null && settingRow.seed !== undefined) extraParams.seed = settingRow.seed;
      if (settingRow.max_tokens !== null && settingRow.max_tokens !== undefined) extraParams.max_tokens = settingRow.max_tokens;
      if (settingRow.top_k !== null && settingRow.top_k !== undefined) extraParams.top_k = settingRow.top_k;
      if (settingRow.top_p !== null && settingRow.top_p !== undefined) extraParams.top_p = settingRow.top_p;
      if (settingRow.min_p !== null && settingRow.min_p !== undefined) extraParams.min_p = settingRow.min_p;
      if (settingRow.presence_penalty !== null && settingRow.presence_penalty !== undefined) extraParams.presence_penalty = settingRow.presence_penalty;
      if (settingRow.frequency_penalty !== null && settingRow.frequency_penalty !== undefined) extraParams.frequency_penalty = settingRow.frequency_penalty;
      if (settingRow.repeat_penalty !== null && settingRow.repeat_penalty !== undefined) extraParams.repeat_penalty = settingRow.repeat_penalty;
      if (settingRow.reasoning_effort) extraParams.reasoning_effort = settingRow.reasoning_effort;
      if (settingRow.ctx_length !== null && settingRow.ctx_length !== undefined) {
        extraParams.num_ctx = settingRow.ctx_length;
      }
    }

    if (convSamplingOverrides) {
      if (convSamplingOverrides.maxTokens !== null && convSamplingOverrides.maxTokens !== undefined) {
        extraParams.max_tokens = convSamplingOverrides.maxTokens;
      }
      if (convSamplingOverrides.reasoningEffort) {
        extraParams.reasoning_effort = convSamplingOverrides.reasoningEffort;
      }
      if (convSamplingOverrides.temperature !== null && convSamplingOverrides.temperature !== undefined) {
        finalTemperature = convSamplingOverrides.temperature;
      }
    }

    // Inject tools into the request if any are available
    let toolDefinitions: any[] = [];
    if (mcpTools.length > 0) {
      toolDefinitions.push(...mcpToolsToOpenAIFormat(mcpTools));
    }

    const { builtInToolRegistry: _registry } = await import("../services/builtinTools/index.js");
    let turnWriteApproved = false;

    const convFolderRow = db
      .prepare<[string], { id: string; name: string }>(
        `SELECT f.id, f.name
         FROM conversations c
         JOIN folders f ON f.id = c.folder_id
         WHERE c.id = ?`,
      )
      .get(conversationId);

    const modelCapabilities = {
      image: Boolean(settingRow?.can_image),
      audio: Boolean(settingRow?.can_audio),
      video: Boolean(settingRow?.can_video),
    };

    const builtInCtx = {
      conversationId,
      folderId: convFolderRow?.id ?? null,
      folderName: convFolderRow?.name ?? null,
      activeSkillIds: activeSkills.map((s) => s.id),
      activeSkills,
      abortSignal: abortController.signal,
      uploadsDir: path.join(DATA_DIR, "uploads"),
      memoryEnabled: effectiveMemoryEnabled,
      crossChatRecallEnabled,
      crossChatIncludeArchived,
      workspacePath: effectiveWorkspace.path,
      workspaceWriteEnabled: effectiveWorkspace.writeEnabled,
      workspaceApprovalMode: effectiveWorkspace.approvalMode,
      autoApproveCommands: effectiveWorkspace.approvalMode === "never",
      networkToolsEnabled: Boolean(globalSettingsRow?.network_tools_enabled),
      modelCapabilities,
      subagentsEnabled: subagentSettings.enabled,
      subagentAllowedModels: subagentSettings.allowedModels,
      spawnSubagent: (spawnArgs: import("../services/builtinTools/types.js").SpawnSubagentArgs) =>
        subagentManager.spawn(spawnArgs, {
          conversationId,
          parentMessageId: assistantMessageId,
          parentModel: body.model,
          folderId: convFolderRow?.id ?? null,
          folderName: convFolderRow?.name ?? null,
          uploadsDir: path.join(DATA_DIR, "uploads"),
          memoryEnabled: effectiveMemoryEnabled,
          crossChatRecallEnabled,
          crossChatIncludeArchived,
          networkToolsEnabled: Boolean(globalSettingsRow?.network_tools_enabled),
          disabledBuiltInTools: Array.from(disabledBuiltInSet),
          workspacePath: effectiveWorkspace.path,
          workspaceWriteEnabled: effectiveWorkspace.writeEnabled,
          workspaceApprovalMode: effectiveWorkspace.approvalMode,
          workspaceSource: effectiveWorkspace.source,
          mcpTools,
          activeSkills,
          overflowBehavior: settingRow?.ctx_overflow_behavior || globalSettingsRow?.ctx_overflow_behavior || "truncate_middle",
          samplingOverrides: convSamplingOverrides,
          parentAbortSignal: abortController.signal,
          settings: subagentSettings,
          onParentEvent: (type: string, payload: Record<string, any>) => {
            if (type === "subagent_finished" && payload?.runId && payload?.stats) {
              turnSubagentStats.set(String(payload.runId), payload.stats);
            }
            broadcastChunk(JSON.stringify({ type, ...payload }));
          },
        }).then((subRes) => {
          if (subRes?.runId && subRes?.stats) {
            turnSubagentStats.set(subRes.runId, subRes.stats);
          }
          return subRes;
        }),
      isTurnWriteApproved: () => turnWriteApproved,
      markTurnWriteApproved: () => {
        turnWriteApproved = true;
      },
      emitEvent: (type: string, payload: Record<string, any>) => {
        if (
          (type === "artifact_created" || type === "artifact_updated") &&
          payload.includeCard === true &&
          typeof payload.filename === "string"
        ) {
          artifactFilenamesThisTurn.add(payload.filename);
        }
        broadcastChunk(JSON.stringify({ type, ...payload }));
      },
    };

    const availableBuiltInTools =
      toolsEnabled || slashInjections.hasInjections
        ? builtInTools.filter((t) => (t.isAvailable ? t.isAvailable(builtInCtx) : true))
        : [];

    if (activeSkills.length > 0) {
      for (const skillToolName of ["read_skill_file", "execute_skill_script"]) {
        const skillTool = builtInToolRegistry.getTool(skillToolName);
        if (
          skillTool &&
          !disabledBuiltInSet.has(skillTool.name) &&
          (!skillTool.isAvailable || skillTool.isAvailable(builtInCtx)) &&
          !availableBuiltInTools.some((t) => t.name.trim() === skillTool.name.trim())
        ) {
          availableBuiltInTools.push(skillTool);
        }
      }
    }

    if (toolsEnabled) {
      // Force-include any available non-disabled artifact tools the router might have dropped
      const artifactTools = builtInToolRegistry
        .getAllTools()
        .filter(
          (t) =>
            t.category === "artifact" &&
            !disabledBuiltInSet.has(t.name) &&
            (!t.isAvailable || t.isAvailable(builtInCtx))
        );
      for (const tool of artifactTools) {
        if (!availableBuiltInTools.some((t) => t.name.trim() === tool.name.trim())) {
          availableBuiltInTools.push(tool);
        }
      }

      // When a workspace is attached, ensure available non-disabled workspace tools are always exposed
      if (effectiveWorkspace.path) {
        const workspaceTools = builtInToolRegistry
          .getAllTools()
          .filter(
            (t) =>
              t.category === "workspace" &&
              !disabledBuiltInSet.has(t.name) &&
              (!t.isAvailable || t.isAvailable(builtInCtx))
          );
        for (const tool of workspaceTools) {
          if (!availableBuiltInTools.some((t) => t.name.trim() === tool.name.trim())) {
            availableBuiltInTools.push(tool);
          }
        }
      }

      // When subagents are enabled, ensure spawn_subagent is always exposed even if tool router omitted it
      if (subagentSettings.enabled) {
        const spawnTool = builtInToolRegistry.getTool("spawn_subagent");
        if (
          spawnTool &&
          (!spawnTool.isAvailable || spawnTool.isAvailable(builtInCtx)) &&
          !availableBuiltInTools.some((t) => t.name.trim() === spawnTool.name.trim())
        ) {
          availableBuiltInTools.push(spawnTool);
        }
      }
    }

    for (const bTool of availableBuiltInTools) {
      const params =
        typeof bTool.parameters === "function"
          ? bTool.parameters(builtInCtx)
          : bTool.parameters;
      const desc = bTool.getDescription ? bTool.getDescription(builtInCtx) : bTool.description;
      toolDefinitions.push({
        type: "function",
        function: {
          name: bTool.name.trim(),
          description: desc.trim(),
          parameters: params,
        },
      });
    }

    if (toolDefinitions.length > 0) {
      const seen = new Set<string>();
      toolDefinitions = toolDefinitions.filter((t) => {
        const name = t?.function?.name;
        if (!name || seen.has(name)) return false;
        seen.add(name);
        return true;
      });
      extraParams.tools = toolDefinitions;
    }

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
            const existing = db.prepare("SELECT id, ctx_length FROM model_settings WHERE id = ?").get(body.model) as { id: string; ctx_length: number | null } | undefined;
            if (!existing) {
              db.prepare("INSERT INTO model_settings (id, is_preset, ctx_length) VALUES (?, 0, ?)").run(body.model, fixes.ctx_length);
              console.log(`[blombrain] Auto-populated unset ctx_length for model ${body.model} to ${fixes.ctx_length}`);
            } else if (existing.ctx_length === null || existing.ctx_length === undefined) {
              db.prepare("UPDATE model_settings SET ctx_length = ? WHERE id = ?").run(fixes.ctx_length, body.model);
              console.log(`[blombrain] Auto-populated unset ctx_length for model ${body.model} to ${fixes.ctx_length}`);
            }
          }
        } catch (err) {
          console.error("[blombrain] Failed to persist auto-detected model settings:", err);
        }
      },
    };

    // Fetch context overflow behavior settings
    const defaultBehavior = globalSettingsRow?.ctx_overflow_behavior || "truncate_middle";
    const effectiveOverflowBehavior = settingRow?.ctx_overflow_behavior || defaultBehavior;
    const completionReserve = settingRow?.max_tokens ?? 2048;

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
      const base = rawId && rawId.trim() ? rawId.trim() : `call_${userMessageId}_${roundNum}_${idx}`;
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

    const { applyContextOverflowPolicy } = await import("../services/contextWindow.js");

    const appendContextNotice = (
      kind: "trimmed" | "tools_pruned" | "compacted" | "loop_recovered" | "loop_stopped",
      message: string,
      appendAtEnd = false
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
        0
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
            })
          );
        },
      });

      const durationMs = Date.now() - startedAt;

      if (compacted) {
        llmCompactionsThisTurn++;
        const beforeK = formatTokenK(opts.tokensBefore);
        currentMessages = compacted.compactedMessages;
        const afterTokens =
          estimateMessagesTokens(currentMessages) +
          estimateToolDefinitionsTokens(toolDefinitions);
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
            })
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
          })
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
          const safetyReserve = Math.max(256, Math.ceil(contextLimit * 0.10));
          const promptBudget = Math.max(256, contextLimit - completionReserve - safetyReserve);
          let estTokens =
            estimateMessagesTokens(currentMessages) + estimateToolDefinitionsTokens(toolDefinitions);

          if (estTokens >= Math.floor(promptBudget * 0.75)) {
            const stale = compactStaleToolOutputs(currentMessages);
            if (stale.compactedCount > 0) {
              currentMessages = stale.messages;
              estTokens =
                estimateMessagesTokens(currentMessages) + estimateToolDefinitionsTokens(toolDefinitions);
            }
          }

          if (estTokens >= Math.floor(promptBudget * 0.80) && llmCompactionsThisTurn < MAX_LLM_COMPACTIONS_PER_TURN) {
            const result = await runVisibleContextCompaction({
              promptBudget,
              keepRecentGroups: 2,
              tokensBefore: estTokens,
            });
            if (result) {
              console.log(`[chat] Auto-compacted context via LLM (${result.beforeK} -> ${result.afterK} tokens).`);
              appendContextNotice(
                "compacted",
                `Compacted earlier context (~${result.beforeK} -> ~${result.afterK} tokens) to stay within context window.`
              );
              broadcastChunk(JSON.stringify({
                type: "context_compacted",
                estimatedTokensBefore: estTokens,
                estimatedTokensAfter: result.afterTokens,
                contextLimit,
                promptBudget,
              }));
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
          broadcastChunk(JSON.stringify({
            type: "context_overflow",
            behavior: effectiveOverflowBehavior,
            reason: errMsg,
          }));
          broadcastChunk(JSON.stringify({
            type: "error",
            error: { message: errMsg }
          }));
          break;
        }

        if (trimResult.trimmed) {
          console.log(`[chat] Trimmed context (${effectiveOverflowBehavior}): dropped ${trimResult.droppedMessageCount} messages in ${trimResult.droppedGroupCount} groups.`);
          const trimNoticeMsg =
            trimResult.droppedMessageCount > 0
              ? `Trimmed ${trimResult.droppedMessageCount} older message(s) (${effectiveOverflowBehavior}) to fit context window.`
              : `Compacted oversized context content to fit context window.`;
          appendContextNotice("trimmed", trimNoticeMsg);
          broadcastChunk(JSON.stringify({
            type: "context_trimmed",
            behavior: effectiveOverflowBehavior,
            droppedMessageCount: trimResult.droppedMessageCount,
            estimatedTokensBefore: trimResult.breakdown.totalTokens,
            estimatedTokensAfter: trimResult.breakdown.messagesTokens + trimResult.breakdown.toolSchemasTokens,
            contextLimit,
            promptBudget: trimResult.breakdown.promptBudget,
          }));
        }

        if (trimResult.prunedToolCount > 0) {
          const droppedNames = toolDefinitions
            .filter((t) => !trimResult.toolDefinitions.includes(t))
            .map((t) => t?.function?.name)
            .filter(Boolean);
          console.log(`[chat] Pruned ${trimResult.prunedToolCount} tool/skill schema(s) to fit prompt budget: ${droppedNames.join(", ")}`);
          toolDefinitions = trimResult.toolDefinitions;
          appendContextNotice(
            "tools_pruned",
            `Pruned ${trimResult.prunedToolCount} tool(s) to fit context window: ${droppedNames.join(", ")}.`
          );
          broadcastChunk(JSON.stringify({
            type: "tools_pruned",
            prunedCount: trimResult.prunedToolCount,
            remainingCount: toolDefinitions.length,
            droppedToolNames: droppedNames,
          }));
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
        const streamLoopDetector = loopDetectionEnabled ? new StreamLoopDetector(loopDetectionSensitivity) : undefined;
        let haltedByToolLoop = false;
        let haltDetail = "";
        const streamedCallMeta = new Map<string, { toolName: string; args: Record<string, any> }>();
        const settledStreamedCallIds = new Set<string>();
        const settleOrphanedStreamedCalls = (fallbackStatus: "cancelled" | "completed" = "cancelled") => {
          for (const [cid, meta] of streamedCallMeta) {
            if (settledStreamedCallIds.has(cid)) continue;
            settledStreamedCallIds.add(cid);
            broadcastChunk(JSON.stringify({
              type: "tool_execution",
              callId: cid,
              toolName: meta.toolName,
              args: meta.args,
              cacheable: false,
              status: fallbackStatus,
            }));
          }
        };

        type ExecutedToolRecord = {
          callId: string;
          toolCallKey: string;
          result: import("../services/builtinTools/types.js").BuiltInToolResult;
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

          let result: import("../services/builtinTools/types.js").BuiltInToolResult;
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
                content: loopCheck.feedbackMessage || "[Loop Detected] Tool call blocked to break repetition cycle.",
                isError: true,
              };
              if (loopCheck.action === "halt") {
                callHaltedByToolLoop = true;
                haltedByToolLoop = true;
                haltDetail = loopCheck.summary ?? "";
                appendContextNotice(
                  "loop_stopped",
                  `Tool use stopped after persistent tool loop (${loopCheck.summary}); asking for a final answer.`,
                  true
                );
              } else {
                appendContextNotice(
                  "loop_recovered",
                  `Tool loop detected (${loopCheck.summary}): blocked call and prompted a different approach.`,
                  true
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
                !turnWriteApproved &&
                (tc.name === "workspace_write" ||
                  tc.name === "workspace_edit" ||
                  tc.name === "workspace_delete" ||
                  tc.name === "workspace_rename"));

            if (!isWorkspaceApprovalTool) {
              broadcastChunk(JSON.stringify({
                type: "tool_execution",
                callId,
                toolName: tc.name,
                args: tc.arguments,
                cacheable: isCacheable,
                status: "executing",
              }));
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
            broadcastChunk(JSON.stringify({
              type: "tool_execution",
              callId,
              toolName: tc.name,
              args: tc.arguments,
              cacheable: isCacheable,
              status: "executing",
            }));

            try {
              result = await mcpManager.callTool(tc.name, tc.arguments, {
                signal: abortController.signal,
                onProgress: (evt) => {
                  broadcastChunk(JSON.stringify({
                    type: "tool_progress",
                    callId,
                    toolName: tc.name,
                    args: tc.arguments,
                    ...evt,
                  }));
                },
              });
            } catch (err) {
              result = { content: err instanceof Error ? err.message : String(err), isError: true };
            }
          }

          const isCancelled = abortController.signal.aborted;
          const status = isCancelled ? "cancelled" : (result.isError ? "error" : "completed");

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
            toolLoopTracker.recordResult(tc.name, tc.arguments, Boolean(result.isError), result.content);
          }

          if (!isDuplicateCall) {
            settledStreamedCallIds.add(callId);
            broadcastChunk(JSON.stringify({
              type: "tool_execution",
              ...toolExecPayload,
            }));
            if (currentToolExecution?.callId === callId) {
              currentToolExecution = null;
            }
          } else if (streamedCallMeta.has(callId)) {
            settledStreamedCallIds.add(callId);
            broadcastChunk(JSON.stringify({
              type: "tool_execution",
              ...toolExecPayload,
              status: "completed",
            }));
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
            broadcastChunk(JSON.stringify({
              type: "tool_execution",
              callId,
              toolName: name,
              args: partialArgs,
              cacheable: false,
              message: detail,
              status: "executing",
            }));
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
              broadcastChunk(JSON.stringify({
                type: "tool_execution",
                callId: id,
                toolName: name,
                args: readyArgs,
                cacheable: false,
                message: queuedSummary,
                status: "executing",
              }));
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

        // Manual "break the loop": act just like automatic loop detection — discard ONLY the
        // interrupted pass, clear UI, and retry the pass with tools still enabled and a recovery nudge.
        if (pass.interrupted && !abortController.signal.aborted) {
          await earlyExecChain;
          const settledEarly = await Promise.allSettled(earlyExecutedMap.values());
          const clearCallIds = Array.from(streamedCallMeta.keys()).filter(
            (cid) => !earlyExecutedMap.has(cid)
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

          console.warn(`[chat] Manual loop break requested; clearing pass and restarting (${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`);
          appendContextNotice(
            "loop_recovered",
            `Loop break requested: cleared pass and restarted (attempt ${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`,
            true
          );
          broadcastChunk(JSON.stringify({
            type: "content_replace",
            content: assistantContent,
            ...(clearCallIds.length > 0 ? { clearCallIds } : {}),
          }));
          pendingLoopRecovery = { detection: manualDetection, attempt: passLoopRetries };
          continue;
        }

        // Handle mid-pass streaming repetition loop: discard ONLY this looped pass,
        // clear the looped output from the UI via content_replace, and restart this pass.
        if (pass.loopDetected && !abortController.signal.aborted) {
          await earlyExecChain;
          const settledEarly = await Promise.allSettled(earlyExecutedMap.values());
          const clearCallIds = Array.from(streamedCallMeta.keys()).filter(
            (cid) => !earlyExecutedMap.has(cid)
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
              `[chat] Stream loop detected (${pass.loopDetected.summary}); clearing pass and restarting (${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`
            );
            appendContextNotice(
              "loop_recovered",
              `Loop detected (${pass.loopDetected.summary}): cleared and restarted (attempt ${passLoopRetries}/${MAX_LOOP_RETRIES_PER_PASS}).`,
              true
            );
            broadcastChunk(JSON.stringify({
              type: "content_replace",
              content: assistantContent,
              ...(clearCallIds.length > 0 ? { clearCallIds } : {}),
            }));
            pendingLoopRecovery = { detection: pass.loopDetected, attempt: passLoopRetries };
            continue;
          } else {
            console.warn(
              `[chat] Stream loop persisted after retries (${pass.loopDetected.summary}); stopping gracefully.`
            );
            appendContextNotice(
              "loop_stopped",
              `Stopped after repeated loops (${pass.loopDetected.summary}).`,
              true
            );
            broadcastChunk(JSON.stringify({
              type: "content_replace",
              content: assistantContent,
              ...(clearCallIds.length > 0 ? { clearCallIds } : {}),
            }));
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

        if (!pass.streamError || (pass.content || pass.reasoning || pass.toolCalls.length)) {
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
              (contextLimit && contextLimit > 0 ? Math.min(contextLimit, currentEst) : currentEst) * 0.65
            )
          );
          console.warn(`[chat] Provider returned context-length error; compacting to ~${tighterBudget} tokens and retrying once.`);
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
            "Recovered from provider context limit by compacting earlier messages and retrying."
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
            toolDefinitions.map((t) => t?.function?.name).filter(Boolean)
          );

          if (pass.content) {
            const fallback = extractTextToolCalls(pass.content, allowedNames);
            if (fallback.toolCalls.length > 0) {
              foundFallback = true;
              fallbackCalls.push(...fallback.toolCalls);
              const contentLenBeforePass = assistantContent.length - pass.content.length;
              assistantContent = assistantContent.slice(0, contentLenBeforePass) + fallback.cleanContent;
              currentActiveStream.assistantContent = assistantContent;
              pass.content = fallback.cleanContent;
            }
          }

          if (pass.reasoning) {
            const fallback = extractTextToolCalls(pass.reasoning, allowedNames);
            if (fallback.toolCalls.length > 0) {
              foundFallback = true;
              fallbackCalls.push(...fallback.toolCalls);
              pass.reasoning = fallback.cleanContent;
            }
          }

          if (foundFallback) {
            console.log(`[chat] Extracted ${fallbackCalls.length} fallback text tool calls from generation pass`);
            pass.toolCalls = fallbackCalls;

            let replaceText = assistantContent;
            if (pass.reasoning) {
              replaceText += `\n<think>\n${pass.reasoning}\n</think>\n`;
            }

            broadcastChunk(JSON.stringify({
              type: "content_replace",
              content: replaceText,
            }));
          }
        }

        // Wrap-up pass: tools are disabled, so ignore any tool calls the model still tries to emit.
        if (wrapUp) {
          pass.toolCalls = [];
        }

        // No tool calls -- either auto-continue on finish_reason === "length", or finish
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
            console.log(`[chat] Generation hit length limit; auto-continuing (${lengthContinuations}/${MAX_LENGTH_CONTINUATIONS})...`);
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
          broadcastChunk(JSON.stringify({
            id: `chatcmpl-internal`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            choices: [{
              index: 0,
              delta: { content: limitNotice },
              finish_reason: "stop",
            }],
          }));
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
            tc.id && usedCallIds.has(tc.id)
              ? tc.id
              : allocateUniqueCallId(tc.id, toolRound, idx);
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
        const roundMediaAttachments: import("../services/builtinTools/types.js").ToolMediaAttachment[] = [];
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

          if (!record.result.isError && Array.isArray(record.result.mediaAttachments) && record.result.mediaAttachments.length > 0) {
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
        if ((haltedByToolLoop || currentActiveStream.interrupt.requested) && !abortController.signal.aborted) {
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
            true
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

    const materialized = materializeArtifactCards(assistantContent, conversationId, artifactFilenamesThisTurn);
    if (materialized !== assistantContent) {
      assistantContent = materialized;
      currentActiveStream.assistantContent = assistantContent;
      broadcastChunk(JSON.stringify({ type: "content_replace", content: assistantContent }));
    }

    stopApprovalKeepalive();
    currentActiveStream.isDone = true;
    currentActiveStream.streamError = streamError;
    currentActiveStream.usageStats = usageStats;

    doSaveTurn();
    subagentManager.flushPendingForConversation(conversationId);
    setTimeout(() => { activeStreams.delete(conversationId); }, 5000);
  });
}

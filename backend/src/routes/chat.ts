import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { subagentManager } from "../services/subagents/subagentManager.js";
import { getPendingApprovals, resolveToolApproval } from "../services/toolApproval.js";
import {
  nonEmptyString,
  parseWithSchema,
  safeIdSchema,
  samplingOverridesSchema,
  z,
} from "../utils/validation.js";
import {
  handleActiveStreamReconnect,
  handleCompletedStreamReconnect,
} from "./chat/sseReconnect.js";
import {
  abortActiveStreamForConversation,
  abortAllActiveStreams,
  activeStreams,
  type ActiveStream,
} from "./chat/streamRegistry.js";
import { executeChatTurn } from "./chat/turnRunner.js";

export {
  abortActiveStreamForConversation,
  abortAllActiveStreams,
  activeStreams,
  type ActiveStream,
};

const chatStopOrInterruptBodySchema = z.object({
  conversationId: nonEmptyString("conversationId"),
});

const pendingApprovalsQuerySchema = z.object({
  conversationId: z.string().optional(),
});

const toolApprovalBodySchema = z.object({
  conversationId: z.string().nullable().optional(),
  callId: nonEmptyString("callId"),
  approved: z.boolean().optional(),
  approveAllInTurn: z.boolean().optional(),
  approvalScope: z.enum(["once", "conversation", "folder", "global"]).optional(),
  allowNetwork: z.boolean().optional(),
  editedCommand: z.string().optional(),
  rejectFeedback: z.string().optional(),
});

const chatMessageItemSchema = z.looseObject({
  id: z.string().optional(),
  role: nonEmptyString("message role"),
  content: z.union([z.string(), z.array(z.unknown())]),
  attachments: z.array(z.string()).optional(),
});

const injectedToolSelectionSchema = z.object({
  kind: z.enum(["builtin_tool", "skill", "mcp_server", "mcp_tool", "prompt_template"]),
  id: z.string(),
  name: z.string(),
});

const chatCompletionBodySchema = z.looseObject({
  model: nonEmptyString("model"),
  messages: z.array(chatMessageItemSchema),
  temperature: z.number().finite().nullable().optional(),
  conversationId: safeIdSchema("conversationId").nullable().optional(),
  userMessageId: z.string().nullable().optional(),
  userParentId: z.string().nullable().optional(),
  assistantMessageId: z.string().nullable().optional(),
  isContinue: z.boolean().optional(),
  isReconnect: z.boolean().optional(),
  attachments: z.array(z.string()).nullable().optional(),
  toolsEnabled: z.boolean().optional(),
  excludedMcps: z.array(z.string()).nullable().optional(),
  excludedSkills: z.array(z.string()).nullable().optional(),
  forcedTools: z.array(z.string()).nullable().optional(),
  forceTools: z.array(z.string()).nullable().optional(),
  injectedTools: z.array(injectedToolSelectionSchema).nullable().optional(),
  memoryEnabled: z.boolean().nullable().optional(),
  systemPromptOverride: z.string().nullable().optional(),
  samplingOverrides: samplingOverridesSchema.nullable().optional(),
  stream: z.boolean().optional(),
});

export async function chatRoutes(app: FastifyInstance) {
  app.post("/api/chat/stop", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = parseWithSchema(chatStopOrInterruptBodySchema, req.body, reply);
    if (!body) return;
    const { conversationId } = body;

    const stream = activeStreams.get(conversationId);
    if (stream && !stream.isDone) {
      stream.streamError = "Operation aborted";
      stream.abortController.abort();
      stream.doSaveTurn();
      if (activeStreams.get(conversationId) === stream) {
        activeStreams.delete(conversationId);
      }
    }
    subagentManager.stopAllForConversation(conversationId);
    return reply.send({ success: true });
  });

  /**
   * Manual loop-break: interrupts the current pass (and interrupts running subagents),
   * discards only that pass, and retries with tools enabled and a recovery nudge.
   */
  app.post("/api/chat/interrupt", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = parseWithSchema(chatStopOrInterruptBodySchema, req.body, reply);
    if (!body) return;
    const { conversationId } = body;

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
    const query = parseWithSchema(pendingApprovalsQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const convId =
      typeof query.conversationId === "string" && query.conversationId.trim()
        ? query.conversationId.trim()
        : undefined;
    const stream = convId ? activeStreams.get(convId) : undefined;
    const toolStates = stream ? Array.from(stream.toolEvents.values()) : [];
    return reply.send({ approvals: getPendingApprovals(convId), toolStates });
  });

  app.post("/api/chat/tool-approval", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = parseWithSchema(toolApprovalBodySchema, req.body, reply);
    if (!body) return;
    const {
      callId,
      approved,
      approveAllInTurn,
      approvalScope,
      allowNetwork,
      editedCommand,
      rejectFeedback,
    } = body;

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
    const body = parseWithSchema(chatCompletionBodySchema, req.body, reply);
    if (!body) return;

    const conversationId = body.conversationId ?? crypto.randomUUID();

    // 1. If an active stream is ALREADY running for this conversation, attach to it
    const existingStream = activeStreams.get(conversationId);
    if (existingStream && !existingStream.isDone) {
      handleActiveStreamReconnect(req, reply, conversationId, existingStream);
      return;
    }

    // If this was strictly a reconnect attempt and the stream already finished,
    // return persisted message without starting a duplicate generation.
    if (body.isReconnect) {
      handleCompletedStreamReconnect(reply, conversationId, body.assistantMessageId);
      return;
    }

    // 2. Start new generation stream
    await executeChatTurn(req, reply, body, conversationId);
  });
}

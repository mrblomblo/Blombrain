import type { FastifyReply } from "fastify";
import { RunInterruptHandle } from "../../services/agent/loopDetector.js";
import { subagentManager } from "../../services/subagents/subagentManager.js";
import { clearPendingApprovalsForConversation } from "../../services/toolApproval.js";

export function sendJsonError(reply: FastifyReply, status: number, message: string) {
  reply.code(status).send({ error: { message } });
}

const LOCAL_ORIGIN_REGEX =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$|^tauri:\/\/localhost$|^https?:\/\/tauri\.localhost$/i;

export function buildSseCorsHeaders(reply: FastifyReply): Record<string, string> {
  const headers: Record<string, string> = {};
  if (typeof reply.getHeaders === "function") {
    for (const [key, val] of Object.entries(reply.getHeaders())) {
      const lower = key.toLowerCase();
      if (lower.startsWith("access-control-") || lower === "vary") {
        if (typeof val === "string") headers[key] = val;
        else if (Array.isArray(val)) headers[key] = val.join(", ");
      }
    }
  }
  if (!headers["access-control-allow-origin"] && !headers["Access-Control-Allow-Origin"]) {
    const origin =
      typeof reply.request?.headers?.origin === "string"
        ? reply.request.headers.origin
        : undefined;
    if (origin) {
      const envCors = process.env.CORS_ORIGIN?.trim();
      let allowed = false;
      if (envCors) {
        allowed = envCors === "*" || envCors.split(",").map((o) => o.trim()).includes(origin);
      } else if (LOCAL_ORIGIN_REGEX.test(origin)) {
        allowed = true;
      } else {
        const reqHost = reply.request?.headers?.host?.trim().toLowerCase();
        if (reqHost) {
          try {
            if (new URL(origin).host.toLowerCase() === reqHost) allowed = true;
          } catch { }
        }
      }
      if (allowed) {
        headers["Access-Control-Allow-Origin"] = origin;
        headers["Access-Control-Allow-Credentials"] = "true";
        headers["Vary"] = "Origin";
      }
    }
  }
  return headers;
}

export function isRawWritable(raw: FastifyReply["raw"]): boolean {
  return !raw.destroyed && !raw.writableEnded && !(raw as any).writableDestroyed;
}

export interface ActiveStream {
  conversationId: string;
  userMessageId: string | null;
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
  suppressPersist?: boolean;
  abortController: AbortController;
  /** Manual loop-break handle: interrupts the current pass, discards only that pass, and retries with tools enabled and a recovery nudge. */
  interrupt: RunInterruptHandle;
  subscribers: Set<FastifyReply>;
  doSaveTurn: () => void;
}

export const activeStreams = new Map<string, ActiveStream>();

export function abortActiveStreamForConversation(conversationId: string): boolean {
  if (!conversationId) return false;
  const stream = activeStreams.get(conversationId);
  let hadActive = false;
  if (stream) {
    hadActive = !stream.isDone;
    stream.suppressPersist = true;
    stream.isDone = true;
    if (activeStreams.get(conversationId) === stream) {
      activeStreams.delete(conversationId);
    }
    try {
      stream.abortController.abort();
    } catch { }
    for (const sub of stream.subscribers) {
      try {
        if (isRawWritable(sub.raw)) {
          sub.raw.write("data: [DONE]\n\n");
          sub.raw.end();
        }
      } catch { }
    }
    stream.subscribers.clear();
  }
  clearPendingApprovalsForConversation(conversationId);
  subagentManager.stopAllForConversation(conversationId);
  return hadActive;
}

export function abortAllActiveStreams(): void {
  for (const [conversationId, stream] of Array.from(activeStreams.entries())) {
    if (!stream.isDone) {
      stream.streamError = stream.streamError ?? "Server shutting down";
      try {
        stream.abortController.abort();
      } catch { }
      try {
        stream.doSaveTurn();
      } catch { }
    }
    stream.suppressPersist = true;
    stream.isDone = true;
    if (activeStreams.get(conversationId) === stream) {
      activeStreams.delete(conversationId);
    }
    for (const sub of stream.subscribers) {
      try {
        if (isRawWritable(sub.raw)) {
          sub.raw.write("data: [DONE]\n\n");
          sub.raw.end();
        }
      } catch { }
    }
    stream.subscribers.clear();
    clearPendingApprovalsForConversation(conversationId);
  }
  subagentManager.stopAll();
}

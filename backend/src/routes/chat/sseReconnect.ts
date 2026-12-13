import type { FastifyReply, FastifyRequest } from "fastify";
import db from "../../db.js";
import type { MessageRow } from "../../types.js";
import { buildSseCorsHeaders, isRawWritable, type ActiveStream } from "./streamRegistry.js";

export function handleActiveStreamReconnect(
  req: FastifyRequest,
  reply: FastifyReply,
  conversationId: string,
  existingStream: ActiveStream,
): void {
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

  const writeReconnectChunk = (chunk: string) => {
    if (isRawWritable(reply.raw)) {
      reply.raw.write(chunk);
    }
  };

  try {
    writeReconnectChunk(
      `data: ${JSON.stringify({
        type: "meta",
        conversationId,
        title: "Chat",
        isNew: false,
        isReconnect: true,
        userMessageId: existingStream.userMessageId,
        assistantMessageId: existingStream.assistantMessageId,
        stats: existingStream.usageStats,
      })}\n\n`,
    );

    if (existingStream.assistantContent) {
      writeReconnectChunk(
        `data: ${JSON.stringify({
          id: `chatcmpl-${existingStream.userMessageId ?? existingStream.assistantMessageId}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: existingStream.model,
          choices: [{ index: 0, delta: { content: existingStream.assistantContent }, finish_reason: null }],
        })}\n\n`,
      );
    }

    if (existingStream.toolEvents.size > 0) {
      for (const ev of existingStream.toolEvents.values()) {
        if (ev.status === "awaiting_approval" || ev.status === "executing" || ev.status === "polling") {
          writeReconnectChunk(`data: ${JSON.stringify(ev)}\n\n`);
        }
      }
    } else if (existingStream.activeToolEvent) {
      writeReconnectChunk(`data: ${JSON.stringify(existingStream.activeToolEvent)}\n\n`);
    }

    if (isRawWritable(reply.raw)) {
      existingStream.subscribers.add(reply);
    }
  } catch { }
  const onDisconnect = () => {
    existingStream.subscribers.delete(reply);
  };
  reply.raw.on("close", onDisconnect);
  req.raw.on("aborted", onDisconnect);
}

export function handleCompletedStreamReconnect(
  reply: FastifyReply,
  conversationId: string,
  assistantMessageId: string | null | undefined,
): void {
  reply.hijack();
  reply.raw.writeHead(200, {
    ...buildSseCorsHeaders(reply),
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  try {
    if (assistantMessageId && isRawWritable(reply.raw)) {
      const savedAsst = db
        .prepare("SELECT * FROM messages WHERE id = ?")
        .get(assistantMessageId) as MessageRow | undefined;
      const convRow = db
        .prepare("SELECT title FROM conversations WHERE id = ?")
        .get(conversationId) as { title?: string } | undefined;
      if (savedAsst) {
        reply.raw.write(
          `data: ${JSON.stringify({
            type: "meta",
            conversationId,
            title: convRow?.title || "Chat",
            isNew: false,
            isReconnect: true,
            userMessageId: savedAsst.parent_id ?? "",
            assistantMessageId: savedAsst.id,
            stats: savedAsst.stats ? JSON.parse(savedAsst.stats) : undefined,
          })}\n\n`,
        );
        reply.raw.write(
          `data: ${JSON.stringify({
            type: "content_replace",
            content: savedAsst.content || "",
          })}\n\n`,
        );
      }
    }
    if (isRawWritable(reply.raw)) {
      reply.raw.write("data: [DONE]\n\n");
      reply.raw.end();
    }
  } catch { }
}

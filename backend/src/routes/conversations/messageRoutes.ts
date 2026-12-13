import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import db from "../../db.js";
import { deleteCommandRulesByScope } from "../../services/commandAllowlist.js";
import { removeConversationSandboxTmpDir } from "../../services/sandbox/index.js";
import type { AttachmentRow, MessageRow } from "../../types.js";
import {
  idParamSchema,
  nonEmptyIdSchema,
  parseWithSchema,
  safeIdSchema,
  z,
} from "../../utils/validation.js";
import { abortActiveStreamForConversation } from "../chat/streamRegistry.js";
import { assignAttachmentsToConversation, removeConversationUploads } from "../uploads.js";
import {
  deleteConversation,
  getConversation,
  getConversationMessagesWithAttachments,
  insertMessage,
  rowToMessage,
  updateConversationMeta,
} from "./helpers.js";

const convIdParamSchema = idParamSchema("conversation ID");

const convMsgParamsSchema = z.object({
  convId: nonEmptyIdSchema("conversation ID"),
  msgId: nonEmptyIdSchema("message ID"),
});

const safeConvMsgParamsSchema = z.object({
  convId: safeIdSchema("conversation ID"),
  msgId: nonEmptyIdSchema("message ID"),
});

const patchMessageBodySchema = z.object({
  content: z.string().optional(),
  error: z.string().nullable().optional(),
  attachmentIds: z.array(z.string()).optional(),
});

const branchMessageBodySchema = z.object({
  content: z
    .string()
    .nullable()
    .optional()
    .transform((v) => v ?? ""),
  attachmentIds: z.array(z.string()).optional(),
});

const createMessageBodySchema = z.object({
  id: z.string().optional(),
  parentId: z.string().nullable().optional(),
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string(),
  error: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
});

export function registerConversationMessageRoutes(app: FastifyInstance) {
  /** PATCH /api/conversations/:convId/messages/:msgId: update message content & attachments. */
  app.patch("/api/conversations/:convId/messages/:msgId", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convMsgParamsSchema, req.params, reply);
    if (!params) return;
    const body = parseWithSchema(
      patchMessageBodySchema,
      req.body === undefined ? {} : req.body,
      reply,
    );
    if (!body) return;

    const { convId, msgId } = params;
    const { content, error, attachmentIds } = body;

    const row = db
      .prepare<[string, string], MessageRow>("SELECT * FROM messages WHERE id = ? AND conversation_id = ?")
      .get(msgId, convId);

    if (!row) {
      return reply.code(404).send({ error: { message: `Message "${msgId}" not found.` } });
    }

    const newContent = content !== undefined ? content : row.content;
    const newError = error !== undefined ? error : row.error;

    db.prepare("UPDATE messages SET content = ?, error = ? WHERE id = ?").run(newContent, newError, msgId);

    if (Array.isArray(attachmentIds)) {
      if (attachmentIds.length === 0) {
        db.prepare("UPDATE attachments SET message_id = NULL WHERE message_id = ?").run(msgId);
      } else {
        const placeholders = attachmentIds.map(() => "?").join(",");
        db.prepare(
          `UPDATE attachments SET message_id = NULL WHERE message_id = ? AND id NOT IN (${placeholders})`,
        ).run(msgId, ...attachmentIds);
        assignAttachmentsToConversation(attachmentIds, convId, msgId);
      }
    }

    updateConversationMeta.run({ id: convId, title: null, model: null, updatedAt: Date.now() });

    const updatedRow = db.prepare<[string], MessageRow>("SELECT * FROM messages WHERE id = ?").get(msgId)!;
    return rowToMessage(updatedRow);
  });

  /** DELETE /api/conversations/:convId/messages/:msgId: delete a message + following assistant pair if user. */
  app.delete("/api/conversations/:convId/messages/:msgId", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(safeConvMsgParamsSchema, req.params, reply);
    if (!params) return;
    const { convId, msgId } = params;

    const row = db
      .prepare<[string, string], MessageRow>("SELECT * FROM messages WHERE id = ? AND conversation_id = ?")
      .get(msgId, convId);

    if (!row) {
      return reply.code(404).send({ error: { message: `Message "${msgId}" not found.` } });
    }

    if (row.role === "user") {
      // Find all assistant messages that claim row.id as parent (handles retry branches)
      const childAssts = db
        .prepare<[string, string], MessageRow>(
          "SELECT * FROM messages WHERE conversation_id = ? AND role = 'assistant' AND parent_id = ?",
        )
        .all(convId, msgId);

      if (childAssts.length > 0) {
        for (const childAsst of childAssts) {
          // Reparent grandchildren of each branch to the user message's parent so they become sibling branches
          db.prepare("UPDATE messages SET parent_id = ? WHERE parent_id = ? AND conversation_id = ?").run(
            row.parent_id,
            childAsst.id,
            convId,
          );
          db.prepare("DELETE FROM messages WHERE id = ?").run(childAsst.id);
        }
      } else {
        // Reparent direct children of the user message (if any)
        db.prepare("UPDATE messages SET parent_id = ? WHERE parent_id = ? AND conversation_id = ?").run(
          row.parent_id,
          msgId,
          convId,
        );
      }
      db.prepare("DELETE FROM messages WHERE id = ?").run(msgId);
    } else {
      // Assistant message: Delete this message and ALL its descendants
      db.prepare(`
        WITH RECURSIVE descendants AS (
          SELECT id FROM messages WHERE id = ?
          UNION ALL
          SELECT m.id FROM messages m
          INNER JOIN descendants d ON m.parent_id = d.id
        )
        DELETE FROM messages WHERE id IN (SELECT id FROM descendants)
      `).run(msgId);
    }

    const remainingCount =
      db
        .prepare<[string], { count: number }>(
          "SELECT COUNT(*) as count FROM messages WHERE conversation_id = ?",
        )
        .get(convId)?.count ?? 0;

    if (remainingCount === 0) {
      abortActiveStreamForConversation(convId);
      removeConversationUploads(convId);
      removeConversationSandboxTmpDir(convId);
      deleteCommandRulesByScope("conversation", convId);
      deleteConversation.run(convId);
    } else {
      updateConversationMeta.run({ id: convId, title: null, model: null, updatedAt: Date.now() });
    }

    return reply.code(204).send();
  });

  /** POST /api/conversations/:convId/messages/:msgId/branch: create a sibling branch user message. */
  app.post("/api/conversations/:convId/messages/:msgId/branch", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convMsgParamsSchema, req.params, reply);
    if (!params) return;
    const body = parseWithSchema(
      branchMessageBodySchema,
      req.body === undefined ? {} : req.body,
      reply,
    );
    if (!body) return;

    const { convId, msgId } = params;
    const { content, attachmentIds } = body;

    const target = db
      .prepare<[string, string], MessageRow>("SELECT * FROM messages WHERE id = ? AND conversation_id = ?")
      .get(msgId, convId);

    if (!target) {
      return reply.code(404).send({ error: { message: `Target message "${msgId}" not found.` } });
    }

    const newMsgId = crypto.randomUUID();
    const now = Date.now();

    // If branching from a USER message, the new user message is a sibling (same parent_id as target).
    // If branching from an ASSISTANT message, the new user message is a child of the assistant message (parent_id = target.id).
    const parentId = target.role === "user" ? target.parent_id : target.id;

    insertMessage.run({
      id: newMsgId,
      conversationId: convId,
      parentId,
      role: "user",
      content,
      error: null,
      stats: null,
      model: null,
      createdAt: now,
    });

    if (Array.isArray(attachmentIds)) {
      const insertAttachStmt = db.prepare(`
        INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'attachment')
      `);

      for (const attId of attachmentIds) {
        const existing = db.prepare("SELECT * FROM attachments WHERE id = ?").get(attId) as
          | AttachmentRow
          | undefined;
        if (existing) {
          if (!existing.message_id) {
            // Unattached new upload -> move out of staging and link to newMsgId
            assignAttachmentsToConversation([attId], convId, newMsgId);
          } else if (existing.message_id !== newMsgId) {
            // Existing attachment from parent/sibling -> copy row for new branch message
            const copyId = crypto.randomUUID();
            insertAttachStmt.run(
              copyId,
              convId,
              newMsgId,
              existing.original_name,
              existing.mime_type,
              existing.disk_path,
              existing.size_bytes,
              now,
            );
          }
        }
      }
    }

    updateConversationMeta.run({ id: convId, title: null, model: null, updatedAt: now });

    const insertedRow = db.prepare<[string], MessageRow>("SELECT * FROM messages WHERE id = ?").get(newMsgId)!;
    return reply.code(201).send(rowToMessage(insertedRow));
  });

  /** GET /api/conversations/:id/messages: messages only. */
  app.get("/api/conversations/:id/messages", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;
    if (!getConversation.get(id)) {
      return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
    }
    return getConversationMessagesWithAttachments(id);
  });

  /**
   * POST /api/conversations/:id/messages: append a single message.
   */
  app.post("/api/conversations/:id/messages", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;
    const row = getConversation.get(id);
    if (!row) {
      return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
    }

    const body = parseWithSchema(createMessageBodySchema, req.body, reply);
    if (!body) return;

    const now = Date.now();
    const msgId =
      typeof body.id === "string" && body.id.trim()
        ? body.id.trim()
        : crypto.randomUUID();
    insertMessage.run({
      id: msgId,
      conversationId: id,
      parentId: body.parentId ?? null,
      role: body.role,
      content: body.content,
      error: body.error ?? null,
      stats: null,
      model: body.model ?? null,
      createdAt: now,
    });
    updateConversationMeta.run({ id, title: null, model: null, updatedAt: now });

    const msgRow = db
      .prepare<[string], MessageRow>("SELECT * FROM messages WHERE id = ?")
      .get(msgId)!;
    return reply.code(201).send(rowToMessage(msgRow));
  });
}

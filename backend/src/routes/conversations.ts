import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fs from "node:fs";
import path from "node:path";
import db, { DATA_DIR } from "../db.js";
import { deleteConversationChecklist, getConversationChecklist } from "../services/checklist.js";
import { deleteCommandRulesByScope } from "../services/commandAllowlist.js";
import { getScratchpadEntries, searchChatHistory, stripInternalMessageTags } from "../services/memory.js";
import { removeConversationSandboxTmpDir } from "../services/sandbox/index.js";
import { subagentManager } from "../services/subagents/subagentManager.js";
import {
  normalizeApprovalMode,
  validateWorkspaceDirectory,
} from "../services/builtinTools/tools/workspaceUtils.js";
import type { AttachmentRow } from "../types.js";
import { resolveContainedPath } from "../utils/pathSafety.js";
import {
  idParamSchema,
  parseWithSchema,
  safeIdParamSchema,
  safeIdSchema,
  samplingOverridesSchema,
  workspaceApprovalModeSchema,
  z,
} from "../utils/validation.js";
import { abortActiveStreamForConversation, activeStreams } from "./chat/streamRegistry.js";
import { registerConversationAutoNameRoute } from "./conversations/autoNameRoute.js";
import {
  deriveTitleFromContent,
  deleteConversation,
  getConversation,
  getConversationMessagesWithAttachments,
  insertConversation,
  listConversations,
  persistChatTurn,
  rowToAttachment,
  rowToSummary,
  updateConversationMeta,
} from "./conversations/helpers.js";
import { registerConversationMessageRoutes } from "./conversations/messageRoutes.js";
import { registerConversationWorkspaceRoutes } from "./conversations/workspaceRoutes.js";
import { removeConversationUploads } from "./uploads.js";

export { deriveTitleFromContent, persistChatTurn };

const convIdParamSchema = idParamSchema("conversation ID");
const safeConvIdParamSchema = safeIdParamSchema("conversation ID");

const searchConversationsQuerySchema = z.object({
  q: z.string().optional(),
  includeArchived: z.string().optional(),
  limit: z.string().optional(),
});

const createConversationBodySchema = z.object({
  title: z.string().optional(),
  model: z.string().nullable().optional(),
  toolsEnabled: z.boolean().optional(),
  folderId: z.string().nullable().optional(),
  workspacePath: z.string().nullable().optional(),
  workspaceWriteEnabled: z.boolean().optional(),
  workspaceApprovalMode: workspaceApprovalModeSchema.optional(),
});

const exportConversationQuerySchema = z.object({
  format: z
    .string()
    .optional()
    .transform((v) => v?.trim().toLowerCase() || "md")
    .pipe(z.enum(["md", "json"])),
});

const patchConversationBodySchema = z.object({
  title: z.string().optional(),
  model: z.string().nullable().optional(),
  excludedMcps: z.array(z.string()).optional(),
  excludedSkills: z.array(z.string()).optional(),
  toolsEnabled: z.boolean().optional(),
  isPinned: z.boolean().optional(),
  isArchived: z.boolean().optional(),
  folder: z.string().nullable().optional(),
  folderId: z.string().nullable().optional(),
  memoryEnabled: z.boolean().nullable().optional(),
  systemPromptOverride: z.string().nullable().optional(),
  samplingOverrides: samplingOverridesSchema.nullable().optional(),
  workspacePath: z.string().nullable().optional(),
  workspaceWriteEnabled: z.boolean().optional(),
  workspaceApprovalMode: workspaceApprovalModeSchema.optional(),
});

const batchConversationsBodySchema = z.object({
  ids: z.array(safeIdSchema("conversation ID in batch request")).min(1, "No conversation IDs provided."),
  action: z.enum(["archive", "unarchive", "delete", "set_folder"]),
  folder: z.string().nullable().optional(),
  folderId: z.string().nullable().optional(),
});

// ---------------------------------------------------------------------------
// Route plugin
// ---------------------------------------------------------------------------

export async function conversationsRoutes(app: FastifyInstance) {
  /** GET /api/conversations: list all, pinned first then most-recently-updated first. */
  app.get("/api/conversations", async () => {
    return listConversations.all().map((r) => {
      const summary = rowToSummary(r);
      const active = activeStreams.get(r.id);
      if (active && !active.isDone) {
        (summary as any).isGenerating = true;
      }
      return summary;
    });
  });

  /** GET /api/conversations/search?q=...&includeArchived=...: full-text search across titles and messages. */
  app.get("/api/conversations/search", async (req: FastifyRequest, reply: FastifyReply) => {
    const query = parseWithSchema(searchConversationsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const q = (query.q ?? "").trim();
    const includeArchived =
      query.includeArchived === "1" || query.includeArchived === "true";
    const limit = Math.max(1, Math.min(50, Number(query.limit) || 20));

    if (!q) {
      return reply.send([]);
    }

    const hits = searchChatHistory({
      query: q,
      excludeConversationId: null,
      includeArchived,
      limit,
    });

    // Also include conversations whose titles match even if they have no messages yet
    const qLower = q.toLowerCase();
    const matchingConvs = listConversations
      .all()
      .filter((c) => {
        if (!includeArchived && c.is_archived) return false;
        return c.title.toLowerCase().includes(qLower);
      });

    const seenConvIds = new Set(hits.map((h) => h.conversationId));
    for (const conv of matchingConvs) {
      if (!seenConvIds.has(conv.id)) {
        hits.push({
          conversationId: conv.id,
          conversationTitle: conv.title,
          isArchived: Boolean(conv.is_archived),
          isPinned: Boolean(conv.is_pinned),
          messageId: "",
          role: "system",
          snippet: conv.title,
          createdAt: conv.updated_at,
          score: 0.9,
        });
      }
    }

    return reply.send(
      hits
        .sort((a, b) => b.score - a.score || b.createdAt - a.createdAt)
        .slice(0, limit),
    );
  });

  /** POST /api/conversations: create a new conversation. */
  app.post("/api/conversations", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = parseWithSchema(
      createConversationBodySchema,
      req.body === undefined ? {} : req.body,
      reply,
    );
    if (!body) return;

    const now = Date.now();
    const id = crypto.randomUUID();
    const toolsEnabled = body.toolsEnabled !== undefined ? (body.toolsEnabled ? 1 : 0) : 1;
    let folderId: string | null = null;
    let folderName: string | null = null;
    if (body.folderId) {
      const folderRow = db
        .prepare<[string], { id: string; name: string }>("SELECT id, name FROM folders WHERE id = ?")
        .get(body.folderId);
      if (folderRow) {
        folderId = folderRow.id;
        folderName = folderRow.name;
      }
    }

    let validatedWorkspacePath: string | null = null;
    let workspaceWriteFlag = 0;
    const workspaceApprovalMode = normalizeApprovalMode(body.workspaceApprovalMode);
    if (typeof body.workspacePath === "string" && body.workspacePath.trim()) {
      const check = validateWorkspaceDirectory(body.workspacePath);
      if (!check.ok) {
        return reply.code(400).send({ error: { message: check.error } });
      }
      validatedWorkspacePath = check.realPath;
      workspaceWriteFlag = body.workspaceWriteEnabled ? 1 : 0;
    }

    insertConversation.run({
      id,
      title: body.title ?? "New conversation",
      model: body.model ?? null,
      createdAt: now,
      updatedAt: now,
      toolsEnabled,
      folderId,
      folder: folderName,
    });
    if (validatedWorkspacePath) {
      db.prepare(
        "UPDATE conversations SET workspace_path = ?, workspace_write_enabled = ?, workspace_approval_mode = ? WHERE id = ?",
      ).run(validatedWorkspacePath, workspaceWriteFlag, workspaceApprovalMode, id);
    } else if (body.workspaceApprovalMode !== undefined) {
      db.prepare(
        "UPDATE conversations SET workspace_approval_mode = ? WHERE id = ?",
      ).run(workspaceApprovalMode, id);
    }
    const row = getConversation.get(id)!;
    return reply.code(201).send(rowToSummary(row));
  });

  /** GET /api/conversations/:id: conversation + all messages. */
  app.get("/api/conversations/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;

    const row = getConversation.get(id);
    if (!row) return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });

    const messages = getConversationMessagesWithAttachments(id);
    const active = activeStreams.get(id);
    if (active && !active.isDone) {
      if (active.userMessageId && !messages.some((m) => m.id === active.userMessageId)) {
        let userAttachments;
        if (active.attachmentIds && active.attachmentIds.length > 0) {
          const placeholders = active.attachmentIds.map(() => "?").join(",");
          const attachRows = db
            .prepare(`SELECT * FROM attachments WHERE id IN (${placeholders})`)
            .all(...active.attachmentIds) as AttachmentRow[];
          userAttachments = attachRows.length > 0 ? attachRows.map(rowToAttachment) : undefined;
        }
        messages.push({
          id: active.userMessageId,
          conversationId: id,
          parentId: active.userParentId,
          role: "user",
          content: active.originalUserContent,
          error: null,
          createdAt: active.startTime - 1,
          attachments: userAttachments,
        });
      }

      const existingAssistant = messages.find((m) => m.id === active.assistantMessageId);
      if (existingAssistant) {
        existingAssistant.content = active.assistantContent;
        existingAssistant.error = active.streamError ?? null;
        if (active.usageStats !== undefined) {
          existingAssistant.stats = active.usageStats;
        }
        (existingAssistant as any).streaming = true;
      } else {
        messages.push({
          id: active.assistantMessageId,
          conversationId: id,
          parentId: active.userMessageId ?? null,
          role: "assistant",
          content: active.assistantContent,
          error: active.streamError ?? null,
          stats: active.usageStats,
          model: active.model,
          createdAt: active.startTime,
          streaming: true,
        });
      }
    }

    const summary = rowToSummary(row);
    const isGenerating = Boolean(active && !active.isDone);
    return reply.send({
      ...summary,
      excludedMcps: (row as any).excluded_mcps ? JSON.parse((row as any).excluded_mcps) : [],
      excludedSkills: (row as any).excluded_skills ? JSON.parse((row as any).excluded_skills) : [],
      scratchpad: getScratchpadEntries(id),
      checklist: getConversationChecklist(id),
      subagents: subagentManager.listByConversation(id),
      messages,
      isGenerating: isGenerating ? true : undefined,
      activeAssistantMessageId: isGenerating ? active!.assistantMessageId : undefined,
    });
  });

  /** DELETE /api/conversations/:id/checklist: clear a conversation's live checklist. */
  app.delete("/api/conversations/:id/checklist", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply);
    if (!params) return;
    deleteConversationChecklist(params.id);
    return reply.send({ ok: true });
  });

  /** GET /api/conversations/:id/export?format=md|json: export single conversation. */
  app.get("/api/conversations/:id/export", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply);
    if (!params) return;
    const query = parseWithSchema(exportConversationQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const { id } = params;
    const format = query.format;
    const row = getConversation.get(id);
    if (!row) {
      return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
    }

    const messages = getConversationMessagesWithAttachments(id);
    const scratchpad = getScratchpadEntries(id);
    const safeTitle =
      (row.title || "conversation")
        .replace(/[^a-zA-Z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 60) || "conversation";

    if (format === "json") {
      reply.header("Content-Type", "application/json; charset=utf-8");
      reply.header("Content-Disposition", `attachment; filename="${safeTitle}.json"`);
      return reply.send(
        JSON.stringify(
          {
            ...rowToSummary(row),
            scratchpad,
            messages,
          },
          null,
          2,
        ),
      );
    }

    const lines: string[] = [
      `# ${row.title}`,
      ``,
      `- **Conversation ID**: \`${row.id}\``,
      `- **Model**: \`${row.model || "default"}\``,
      `- **Created**: ${new Date(row.created_at).toISOString()}`,
      `- **Updated**: ${new Date(row.updated_at).toISOString()}`,
      ``,
      `---`,
      ``,
    ];

    for (const msg of messages) {
      if (msg.role === "tool") continue;
      const sender =
        msg.role === "user"
          ? "User"
          : msg.role === "assistant"
            ? `Assistant (${msg.model || row.model || "AI"})`
            : "System";
      const ts = new Date(msg.createdAt).toISOString();
      const cleanBody =
        msg.role === "assistant" ? stripInternalMessageTags(msg.content) : msg.content;
      lines.push(`### ${sender} (${ts})`);
      lines.push(``);
      if (msg.attachments && msg.attachments.length > 0) {
        lines.push(`*Attachments: ${msg.attachments.map((a) => a.originalName).join(", ")}*`);
        lines.push(``);
      }
      lines.push(cleanBody || "*(empty)*");
      lines.push(``);
    }

    reply.header("Content-Type", "text/markdown; charset=utf-8");
    reply.header("Content-Disposition", `attachment; filename="${safeTitle}.md"`);
    return reply.send(lines.join("\n"));
  });

  /** PATCH /api/conversations/:id: update title, model, excludedMcps, excludedSkills, toolsEnabled, isPinned, isArchived, memoryEnabled, systemPromptOverride, samplingOverrides. */
  app.patch("/api/conversations/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;

    const row = getConversation.get(id);
    if (!row) {
      return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
    }

    const body = parseWithSchema(
      patchConversationBodySchema,
      req.body === undefined ? {} : req.body,
      reply,
    );
    if (!body) return;

    if (body.title !== undefined || body.model !== undefined) {
      updateConversationMeta.run({
        id,
        title: body.title ?? null,
        model: body.model ?? null,
        updatedAt: Date.now(),
      });
    }

    if (body.excludedMcps !== undefined) {
      db.prepare("UPDATE conversations SET excluded_mcps = ? WHERE id = ?").run(
        JSON.stringify(body.excludedMcps),
        id,
      );
    }

    if (body.excludedSkills !== undefined) {
      db.prepare("UPDATE conversations SET excluded_skills = ? WHERE id = ?").run(
        JSON.stringify(body.excludedSkills),
        id,
      );
    }

    if (body.toolsEnabled !== undefined) {
      db.prepare("UPDATE conversations SET tools_enabled = ? WHERE id = ?").run(
        body.toolsEnabled ? 1 : 0,
        id,
      );
    }

    if (body.isPinned !== undefined) {
      db.prepare("UPDATE conversations SET is_pinned = ? WHERE id = ?").run(
        body.isPinned ? 1 : 0,
        id,
      );
    }

    if (body.isArchived !== undefined) {
      db.prepare("UPDATE conversations SET is_archived = ? WHERE id = ?").run(
        body.isArchived ? 1 : 0,
        id,
      );
    }

    if (body.folderId !== undefined) {
      if (body.folderId === null || body.folderId === "") {
        db.prepare("UPDATE conversations SET folder_id = NULL, folder = NULL WHERE id = ?").run(id);
      } else {
        const folderRow = db
          .prepare<[string], { id: string; name: string }>("SELECT id, name FROM folders WHERE id = ?")
          .get(body.folderId);
        if (!folderRow) {
          return reply.code(404).send({ error: { message: `Folder "${body.folderId}" not found.` } });
        }
        db.prepare("UPDATE conversations SET folder_id = ?, folder = ? WHERE id = ?").run(
          folderRow.id,
          folderRow.name,
          id,
        );
      }
    } else if (body.folder !== undefined) {
      const normalized = typeof body.folder === "string" ? body.folder.trim() : "";
      if (!normalized) {
        db.prepare("UPDATE conversations SET folder_id = NULL, folder = NULL WHERE id = ?").run(id);
      } else {
        const existingFolder = db
          .prepare<[string], { id: string; name: string }>(
            "SELECT id, name FROM folders WHERE LOWER(name) = LOWER(?)",
          )
          .get(normalized);
        const targetFolderId = existingFolder?.id ?? crypto.randomUUID();
        const targetFolderName = existingFolder?.name ?? normalized;
        if (!existingFolder) {
          const ts = Date.now();
          db.prepare(
            "INSERT INTO folders (id, name, description, is_expanded, created_at, updated_at) VALUES (?, ?, '', 1, ?, ?)",
          ).run(targetFolderId, targetFolderName, ts, ts);
        }
        db.prepare("UPDATE conversations SET folder_id = ?, folder = ? WHERE id = ?").run(
          targetFolderId,
          targetFolderName,
          id,
        );
      }
    }

    if (body.memoryEnabled !== undefined) {
      db.prepare("UPDATE conversations SET memory_enabled = ? WHERE id = ?").run(
        body.memoryEnabled === null ? null : body.memoryEnabled ? 1 : 0,
        id,
      );
    }

    if (body.systemPromptOverride !== undefined) {
      db.prepare("UPDATE conversations SET system_prompt_override = ? WHERE id = ?").run(
        body.systemPromptOverride ? body.systemPromptOverride.trim() : null,
        id,
      );
    }

    if (body.samplingOverrides !== undefined) {
      db.prepare("UPDATE conversations SET sampling_overrides = ? WHERE id = ?").run(
        body.samplingOverrides ? JSON.stringify(body.samplingOverrides) : null,
        id,
      );
    }

    if (body.workspacePath !== undefined) {
      if (body.workspacePath === null || !String(body.workspacePath).trim()) {
        db.prepare(
          "UPDATE conversations SET workspace_path = NULL, workspace_write_enabled = 0, workspace_approval_mode = ? WHERE id = ?",
        ).run(normalizeApprovalMode(body.workspaceApprovalMode ?? row.workspace_approval_mode), id);
      } else {
        const check = validateWorkspaceDirectory(String(body.workspacePath));
        if (!check.ok) {
          return reply.code(400).send({ error: { message: check.error } });
        }
        const writeFlag =
          body.workspaceWriteEnabled !== undefined
            ? body.workspaceWriteEnabled
              ? 1
              : 0
            : row.workspace_write_enabled ?? 0;
        const approvalMode =
          body.workspaceApprovalMode !== undefined
            ? normalizeApprovalMode(body.workspaceApprovalMode)
            : normalizeApprovalMode(row.workspace_approval_mode);
        db.prepare(
          "UPDATE conversations SET workspace_path = ?, workspace_write_enabled = ?, workspace_approval_mode = ? WHERE id = ?",
        ).run(check.realPath, writeFlag, approvalMode, id);
      }
    } else {
      if (body.workspaceWriteEnabled !== undefined) {
        db.prepare("UPDATE conversations SET workspace_write_enabled = ? WHERE id = ?").run(
          body.workspaceWriteEnabled ? 1 : 0,
          id,
        );
      }
      if (body.workspaceApprovalMode !== undefined) {
        db.prepare("UPDATE conversations SET workspace_approval_mode = ? WHERE id = ?").run(
          normalizeApprovalMode(body.workspaceApprovalMode),
          id,
        );
      }
    }

    return rowToSummary(getConversation.get(id)!);
  });

  /** DELETE /api/conversations/:id: hard delete; cascades to messages. */
  app.delete("/api/conversations/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(safeConvIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;

    const convDir = resolveContainedPath(path.join(DATA_DIR, "uploads"), id);
    const convDirExists = fs.existsSync(convDir);
    const existsInDb = Boolean(getConversation.get(id));
    const hasActiveStream = activeStreams.has(id);

    if (!existsInDb && !convDirExists && !hasActiveStream) {
      return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
    }

    abortActiveStreamForConversation(id);
    removeConversationUploads(id);
    removeConversationSandboxTmpDir(id);
    deleteCommandRulesByScope("conversation", id);
    deleteConversation.run(id);

    return reply.code(204).send();
  });

  /** POST /api/conversations/batch: bulk archive, unarchive, move to folder, or delete conversations. */
  app.post("/api/conversations/batch", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = parseWithSchema(batchConversationsBodySchema, req.body, reply);
    if (!body) return;

    const ids = Array.from(new Set(body.ids));
    const action = body.action;
    if (action === "delete") {
      for (const id of ids) {
        abortActiveStreamForConversation(id);
        removeConversationUploads(id);
        removeConversationSandboxTmpDir(id);
        deleteCommandRulesByScope("conversation", id);
        deleteConversation.run(id);
      }
      return { updated: ids.length };
    }
    const placeholders = ids.map(() => "?").join(",");
    if (action === "archive") {
      db.prepare(`UPDATE conversations SET is_archived = 1 WHERE id IN (${placeholders})`).run(...ids);
      return { updated: ids.length };
    }
    if (action === "unarchive") {
      db.prepare(`UPDATE conversations SET is_archived = 0 WHERE id IN (${placeholders})`).run(...ids);
      return { updated: ids.length };
    }
    if (body.folderId !== undefined) {
      if (!body.folderId) {
        db.prepare(`UPDATE conversations SET folder_id = NULL, folder = NULL WHERE id IN (${placeholders})`).run(...ids);
      } else {
        const folderRow = db
          .prepare<[string], { id: string; name: string }>("SELECT id, name FROM folders WHERE id = ?")
          .get(body.folderId);
        if (!folderRow) {
          return reply.code(404).send({ error: { message: `Folder "${body.folderId}" not found.` } });
        }
        db.prepare(`UPDATE conversations SET folder_id = ?, folder = ? WHERE id IN (${placeholders})`).run(
          folderRow.id,
          folderRow.name,
          ...ids,
        );
      }
      return { updated: ids.length };
    }
    const normalized = typeof body.folder === "string" ? body.folder.trim() : "";
    if (!normalized) {
      db.prepare(`UPDATE conversations SET folder_id = NULL, folder = NULL WHERE id IN (${placeholders})`).run(...ids);
    } else {
      const existingFolder = db
        .prepare<[string], { id: string; name: string }>(
          "SELECT id, name FROM folders WHERE LOWER(name) = LOWER(?)",
        )
        .get(normalized);
      const targetFolderId = existingFolder?.id ?? crypto.randomUUID();
      const targetFolderName = existingFolder?.name ?? normalized;
      if (!existingFolder) {
        const ts = Date.now();
        db.prepare(
          "INSERT INTO folders (id, name, description, is_expanded, created_at, updated_at) VALUES (?, ?, '', 1, ?, ?)",
        ).run(targetFolderId, targetFolderName, ts, ts);
      }
      db.prepare(`UPDATE conversations SET folder_id = ?, folder = ? WHERE id IN (${placeholders})`).run(
        targetFolderId,
        targetFolderName,
        ...ids,
      );
    }
    return { updated: ids.length };
  });

  registerConversationWorkspaceRoutes(app);
  registerConversationMessageRoutes(app);
  registerConversationAutoNameRoute(app);
}

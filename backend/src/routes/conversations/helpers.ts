import crypto from "node:crypto";
import path from "node:path";
import db from "../../db.js";
import {
  normalizeApprovalMode,
  resolveEffectiveWorkspace,
} from "../../services/builtinTools/tools/workspaceUtils.js";
import type {
  AttachmentRow,
  ConversationRow,
  ConversationSummary,
  ConversationSummaryOverrides,
  MessageOut,
  MessageRow,
  WorkspaceApprovalMode,
} from "../../types.js";

export type ConversationWithFolderWorkspaceRow = ConversationRow & {
  folder_workspace_path?: string | null;
  folder_workspace_write_enabled?: number | null;
  folder_workspace_approval_mode?: string | null;
};

// ---------------------------------------------------------------------------
// Prepared statements (created once, reused on every call)
// ---------------------------------------------------------------------------

export const listConversations = db.prepare<[], ConversationWithFolderWorkspaceRow>(
  `SELECT c.*, f.workspace_path AS folder_workspace_path, f.workspace_write_enabled AS folder_workspace_write_enabled, f.workspace_approval_mode AS folder_workspace_approval_mode
   FROM conversations c
   LEFT JOIN folders f ON c.folder_id = f.id
   ORDER BY COALESCE(c.is_pinned, 0) DESC, c.updated_at DESC`,
);

export const getConversation = db.prepare<[string], ConversationWithFolderWorkspaceRow>(
  `SELECT c.*, f.workspace_path AS folder_workspace_path, f.workspace_write_enabled AS folder_workspace_write_enabled, f.workspace_approval_mode AS folder_workspace_approval_mode
   FROM conversations c
   LEFT JOIN folders f ON c.folder_id = f.id
   WHERE c.id = ?`,
);

export const getMessages = db.prepare<[string], MessageRow>(
  "SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC",
);

export const insertConversation = db.prepare(
  `INSERT INTO conversations (id, title, model, created_at, updated_at, tools_enabled, folder_id, folder)
   VALUES (@id, @title, @model, @createdAt, @updatedAt, @toolsEnabled, @folderId, @folder)`,
);

export const updateConversationMeta = db.prepare(
  `UPDATE conversations
   SET title = COALESCE(@title, title),
       model = COALESCE(@model, model),
       updated_at = @updatedAt
   WHERE id = @id`,
);

export const deleteConversation = db.prepare("DELETE FROM conversations WHERE id = ?");

export const insertMessage = db.prepare(
  `INSERT INTO messages (id, conversation_id, parent_id, role, content, error, stats, model, created_at)
   VALUES (@id, @conversationId, @parentId, @role, @content, @error, @stats, @model, @createdAt)`,
);

// ---------------------------------------------------------------------------
// Row Mappers & Helpers
// ---------------------------------------------------------------------------

export function parseSamplingOverrides(
  raw: string | null | undefined,
): ConversationSummaryOverrides | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed;
  } catch { }
  return null;
}

export function inferLanguageFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html": case ".htm": return "html";
    case ".svg": return "svg";
    case ".md": case ".markdown": return "markdown";
    case ".py": return "python";
    case ".js": case ".mjs": case ".cjs": return "javascript";
    case ".ts": case ".mts": case ".cts": return "typescript";
    case ".jsx": return "jsx";
    case ".tsx": return "tsx";
    case ".svelte": return "svelte";
    case ".vue": return "vue";
    case ".json": return "json";
    case ".css": return "css";
    case ".scss": return "scss";
    case ".rs": return "rust";
    case ".go": return "go";
    case ".c": case ".cpp": case ".h": case ".hpp": return "cpp";
    case ".sh": case ".bash": return "bash";
    case ".sql": return "sql";
    case ".yml": case ".yaml": return "yaml";
    case ".toml": return "toml";
    default: return ext.replace(".", "") || "text";
  }
}

export function rowToSummary(row: ConversationWithFolderWorkspaceRow): ConversationSummary {
  let effectivePath: string | null;
  let effectiveWriteEnabled: boolean;
  let effectiveApprovalMode: WorkspaceApprovalMode;
  let workspaceSource: "conversation" | "folder" | null;

  const ownPath = row.workspace_path?.trim() || null;
  const ownApprovalMode = normalizeApprovalMode(row.workspace_approval_mode);
  if (ownPath) {
    effectivePath = ownPath;
    effectiveWriteEnabled = Boolean(row.workspace_write_enabled);
    effectiveApprovalMode = ownApprovalMode;
    workspaceSource = "conversation";
  } else if ("folder_workspace_path" in row) {
    const folderPath = row.folder_workspace_path?.trim() || null;
    if (folderPath) {
      effectivePath = folderPath;
      effectiveWriteEnabled = Boolean(row.folder_workspace_write_enabled);
      effectiveApprovalMode = normalizeApprovalMode(row.folder_workspace_approval_mode, {
        allowNever: false,
      });
      workspaceSource = "folder";
    } else {
      effectivePath = null;
      effectiveWriteEnabled = false;
      effectiveApprovalMode = ownApprovalMode;
      workspaceSource = null;
    }
  } else {
    const eff = resolveEffectiveWorkspace(row.id);
    effectivePath = eff.path;
    effectiveWriteEnabled = eff.writeEnabled;
    effectiveApprovalMode = eff.approvalMode;
    workspaceSource = eff.source;
  }

  return {
    id: row.id,
    title: row.title,
    model: row.model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    toolsEnabled:
      row.tools_enabled !== undefined && row.tools_enabled !== null
        ? Boolean(row.tools_enabled)
        : true,
    isPinned: Boolean(row.is_pinned),
    isArchived: Boolean(row.is_archived),
    folder: row.folder ?? null,
    folderId: row.folder_id ?? null,
    memoryEnabled:
      row.memory_enabled !== undefined && row.memory_enabled !== null
        ? Boolean(row.memory_enabled)
        : null,
    systemPromptOverride: row.system_prompt_override ?? null,
    samplingOverrides: parseSamplingOverrides(row.sampling_overrides),
    workspacePath: ownPath,
    workspaceWriteEnabled: Boolean(row.workspace_write_enabled),
    workspaceApprovalMode: ownApprovalMode,
    effectiveWorkspacePath: effectivePath,
    effectiveWorkspaceWriteEnabled: effectiveWriteEnabled,
    effectiveWorkspaceApprovalMode: effectiveApprovalMode,
    workspaceSource,
  };
}

export function rowToAttachment(a: AttachmentRow) {
  return {
    id: a.id,
    conversationId: a.conversation_id,
    messageId: a.message_id,
    originalName: a.original_name,
    mimeType: a.mime_type,
    sizeBytes: a.size_bytes,
    createdAt: a.created_at,
  };
}

export function rowToMessage(row: MessageRow, preloadedAttachments?: AttachmentRow[]): MessageOut {
  const attachRows =
    preloadedAttachments ??
    (db.prepare(`SELECT * FROM attachments WHERE message_id = ?`).all(row.id) as AttachmentRow[]);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    parentId: row.parent_id ?? null,
    role: row.role,
    content: row.content,
    error: row.error,
    stats: row.stats ? JSON.parse(row.stats) : undefined,
    model: row.model ?? undefined,
    createdAt: row.created_at,
    attachments: attachRows.length > 0 ? attachRows.map(rowToAttachment) : undefined,
  };
}

export function getConversationMessagesWithAttachments(convId: string): MessageOut[] {
  const msgRows = getMessages.all(convId);
  const attachRows = db
    .prepare<[string], AttachmentRow>("SELECT * FROM attachments WHERE conversation_id = ?")
    .all(convId);

  const byMsgId = new Map<string, AttachmentRow[]>();
  for (const att of attachRows) {
    if (!att.message_id) continue;
    const list = byMsgId.get(att.message_id);
    if (list) list.push(att);
    else byMsgId.set(att.message_id, [att]);
  }

  return msgRows.map((r) => rowToMessage(r, byMsgId.get(r.id) ?? []));
}

// ---------------------------------------------------------------------------
// Helpers used by other routes (e.g. chat/turnRunner.ts)
// ---------------------------------------------------------------------------

/** Derive a short title from the first user message (first-words mode). */
export function deriveTitleFromContent(content: string): string {
  const words = content.trim().split(/\s+/);
  const excerpt = words.slice(0, 8).join(" ");
  return excerpt.length > 60 ? excerpt.slice(0, 57) + "…" : excerpt;
}

/**
 * Create a new conversation and save both the user message and (optionally)
 * the assistant message in a single transaction. Returns the conversation id
 * and title.
 */
export function persistChatTurn(opts: {
  conversationId: string | null;
  model: string;
  userMessageId: string | null | undefined;
  userParentId?: string | null;
  userContent: string;
  assistantMessageId: string;
  assistantContent: string;
  assistantError?: string;
  assistantStats?: any;
  toolsEnabled?: boolean;
}): { conversationId: string; title: string; isNew: boolean } {
  const {
    conversationId: incomingId,
    model,
    userMessageId,
    userParentId,
    userContent,
    assistantMessageId,
    assistantContent,
    assistantError,
    assistantStats,
    toolsEnabled = true,
  } = opts;

  const normalizedUserMessageId =
    typeof userMessageId === "string" && userMessageId.trim().length > 0
      ? userMessageId.trim()
      : null;
  const normalizedAssistantMessageId =
    typeof assistantMessageId === "string" && assistantMessageId.trim().length > 0
      ? assistantMessageId.trim()
      : crypto.randomUUID();

  const conversationId = incomingId ?? crypto.randomUUID();
  const isNew = !incomingId || !getConversation.get(conversationId);

  const persist = db.transaction(() => {
    const now = Date.now();

    let title = "New conversation";
    if (isNew) {
      title = deriveTitleFromContent(userContent);
      insertConversation.run({
        id: conversationId,
        title,
        model,
        createdAt: now,
        updatedAt: now,
        toolsEnabled: toolsEnabled ? 1 : 0,
        folderId: null,
        folder: null,
      });
    } else {
      updateConversationMeta.run({ id: conversationId, title: null, model, updatedAt: now });
      db.prepare("UPDATE conversations SET tools_enabled = ? WHERE id = ?").run(
        toolsEnabled ? 1 : 0,
        conversationId,
      );
      const row = getConversation.get(conversationId);
      title = row?.title ?? title;
    }

    if (normalizedUserMessageId) {
      // Determine parentId for userMessage if not specified
      let parentId = userParentId ?? null;
      if (userParentId === undefined && !isNew) {
        const lastMsg = db
          .prepare("SELECT id FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1")
          .get(conversationId) as { id: string } | undefined;
        if (lastMsg && lastMsg.id !== normalizedUserMessageId) {
          parentId = lastMsg.id;
        }
      }

      // Check if userMessageId already exists (e.g. inserted via branch endpoint)
      const existingUserMsg = db
        .prepare("SELECT id FROM messages WHERE id = ?")
        .get(normalizedUserMessageId);
      if (!existingUserMsg) {
        insertMessage.run({
          id: normalizedUserMessageId,
          conversationId,
          parentId,
          role: "user",
          content: userContent,
          error: null,
          stats: null,
          model: null,
          createdAt: now,
        });
      }
    }

    // Check if assistantMessageId already exists (e.g. continuation case)
    const existingAssistantMsg = db
      .prepare("SELECT id FROM messages WHERE id = ?")
      .get(normalizedAssistantMessageId);
    if (!existingAssistantMsg) {
      insertMessage.run({
        id: normalizedAssistantMessageId,
        conversationId,
        parentId: normalizedUserMessageId,
        role: "assistant",
        content: assistantContent,
        error: assistantError ?? null,
        stats: assistantStats ? JSON.stringify(assistantStats) : null,
        model,
        createdAt: now + 1,
      });
    } else {
      // Update existing assistant message (continuation case)
      db.prepare("UPDATE messages SET content = ?, error = ?, stats = ?, model = ? WHERE id = ?").run(
        assistantContent,
        assistantError ?? null,
        assistantStats ? JSON.stringify(assistantStats) : null,
        model,
        normalizedAssistantMessageId,
      );
    }

    return title;
  });

  const title = persist() as string;
  return { conversationId, title, isNew };
}

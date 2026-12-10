import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import db, { DATA_DIR } from "../../../db.js";
import type { BuiltInToolDefinition, BuiltInToolContext } from "../types.js";
import type { ArtifactRow } from "../../../types.js";
import { resolveSandboxedPath } from "./artifactUtils.js";
import {
  getConversationChecklist,
  setConversationChecklist,
  updateConversationChecklist,
  deleteConversationChecklist,
  summarizeChecklistProgress,
  formatChecklistMarkdown,
} from "../../checklist.js";

const IMPLEMENTATION_PLAN_FILENAME = "implementation_plan.md";

function getConvArtifactsDir(ctx: BuiltInToolContext): string {
  const convId = ctx.conversationId || "staging";
  const baseDir = ctx.uploadsDir || path.join(DATA_DIR, "uploads");
  return resolveSandboxedPath(baseDir, convId, "artifacts");
}

// ---------------------------------------------------------------------------
// Implementation Plan Tools (always available, persisted as conversation artifact)
// ---------------------------------------------------------------------------

export const writeImplementationPlanToolDef: BuiltInToolDefinition = {
  name: "write_implementation_plan",
  category: "artifact",
  description:
    "Create or update a structured Markdown implementation plan for the current task (saved as 'implementation_plan.md' in the conversation's Artifacts panel without cluttering the user's git workspace). Use this before complex changes to outline goals, proposed file edits, architecture, and verification steps.",
  parameters: {
    type: "object",
    properties: {
      title: {
        type: "string",
        description: "Human-readable title for the implementation plan (defaults to 'Implementation Plan').",
      },
      content: {
        type: "string",
        description: "Full Markdown content of the implementation plan (Goal, Proposed Changes, Verification Plan, etc.).",
      },
      present: {
        type: "boolean",
        description: "Whether to open and display the implementation plan in the side Artifact panel immediately (default true).",
      },
    },
    required: ["content"],
  },
  execute: async (args: Record<string, any>, ctx: BuiltInToolContext) => {
    const convId = ctx.conversationId;
    if (!convId) return { content: "Error: conversationId is missing.", isError: true };

    const content = String(args.content ?? "").trim();
    if (!content) {
      return { content: "Error: 'content' is required and cannot be empty.", isError: true };
    }
    const title = String(args.title ?? "").trim() || "Implementation Plan";
    const shouldPresent = args.present !== false;

    try {
      const existing = db
        .prepare<[string, string], ArtifactRow>(
          "SELECT * FROM artifacts WHERE conversation_id = ? AND filename = ?"
        )
        .get(convId, IMPLEMENTATION_PLAN_FILENAME);

      const artifactsDir = getConvArtifactsDir(ctx);
      if (!fs.existsSync(artifactsDir)) fs.mkdirSync(artifactsDir, { recursive: true });
      const filePath = resolveSandboxedPath(artifactsDir, IMPLEMENTATION_PLAN_FILENAME);
      fs.writeFileSync(filePath, content, "utf-8");
      const stat = fs.statSync(filePath);
      const now = Date.now();
      const newId = crypto.randomUUID();

      const row = db
        .prepare(
          `INSERT INTO artifacts (id, conversation_id, filename, language, title, disk_path, size_bytes, created_at, updated_at)
           VALUES (?, ?, ?, 'markdown', ?, ?, ?, ?, ?)
           ON CONFLICT(conversation_id, filename) DO UPDATE SET
             title = excluded.title,
             disk_path = excluded.disk_path,
             size_bytes = excluded.size_bytes,
             updated_at = excluded.updated_at
           RETURNING id`
        )
        .get(newId, convId, IMPLEMENTATION_PLAN_FILENAME, title, filePath, stat.size, now, now) as {
        id: string;
      };

      ctx.emitEvent?.(existing ? "artifact_updated" : "artifact_created", {
        artifactId: row.id,
        conversationId: convId,
        filename: IMPLEMENTATION_PLAN_FILENAME,
        title,
        language: "markdown",
        openPanel: shouldPresent,
        includeCard: shouldPresent,
      });

      return {
        content: JSON.stringify(
          {
            action: existing ? "updated" : "created",
            artifactId: row.id,
            filename: IMPLEMENTATION_PLAN_FILENAME,
            title,
            sizeBytes: stat.size,
            presented: shouldPresent,
          },
          null,
          2
        ),
      };
    } catch (err) {
      return {
        content: `Error saving implementation plan: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

export const readImplementationPlanToolDef: BuiltInToolDefinition = {
  name: "read_implementation_plan",
  category: "artifact",
  description:
    "Read the current conversation's implementation plan ('implementation_plan.md') to review agreed design decisions, steps, or verification criteria.",
  parameters: {
    type: "object",
    properties: {},
  },
  execute: async (_args: Record<string, any>, ctx: BuiltInToolContext) => {
    const convId = ctx.conversationId;
    if (!convId) return { content: "Error: conversationId is missing.", isError: true };

    const row = db
      .prepare<[string, string], ArtifactRow>(
        "SELECT * FROM artifacts WHERE conversation_id = ? AND filename = ?"
      )
      .get(convId, IMPLEMENTATION_PLAN_FILENAME);

    if (!row || !fs.existsSync(row.disk_path)) {
      return {
        content: JSON.stringify({
          found: false,
          message: "No implementation plan has been created for this conversation yet.",
        }),
      };
    }

    const content = fs.readFileSync(row.disk_path, "utf-8");
    return {
      content: JSON.stringify(
        {
          found: true,
          title: row.title,
          filename: row.filename,
          updatedAt: row.updated_at,
          content,
        },
        null,
        2
      ),
    };
  },
};

// ---------------------------------------------------------------------------
// Live Task Checklist Tools (persisted per conversation + streamed live to UI)
// ---------------------------------------------------------------------------

export const checklistSetToolDef: BuiltInToolDefinition = {
  name: "checklist_set",
  category: "memory",
  description:
    "Create or replace the live task checklist for the current conversation. Shown directly in the UI so both you and the user can track multi-step progress during a turn. Follow up with checklist_update as you start and finish each item.",
  parameters: {
    type: "object",
    properties: {
      title: {
        type: "string",
        description: "Short title for the checklist (e.g. 'Refactor Auth Flow'). Defaults to 'Task Checklist'.",
      },
      items: {
        type: "array",
        description: "Ordered list of checklist steps.",
        items: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "Optional short ID (e.g. '1', '2', 'tests'). Auto-numbered if omitted.",
            },
            text: {
              type: "string",
              description: "Concise description of the step.",
            },
            status: {
              type: "string",
              enum: ["pending", "in_progress", "completed", "skipped"],
              description: "Step status (defaults to 'pending').",
            },
            note: {
              type: "string",
              description: "Optional brief status note (e.g. '3/3 tests passing').",
            },
          },
          required: ["text"],
        },
      },
    },
    required: ["items"],
  },
  execute: async (args: Record<string, any>, ctx: BuiltInToolContext) => {
    const convId = ctx.conversationId;
    if (!convId) return { content: "Error: conversationId is missing.", isError: true };

    const rawItems = Array.isArray(args.items)
      ? args.items
      : Array.isArray(args.tasks)
        ? args.tasks
        : Array.isArray(args.steps)
          ? args.steps
          : null;

    if (!rawItems || rawItems.length === 0) {
      return { content: "Error: 'items' must be a non-empty array of checklist steps.", isError: true };
    }

    const title = String(args.title ?? "").trim() || "Task Checklist";
    const checklist = setConversationChecklist(convId, title, rawItems);
    const progress = summarizeChecklistProgress(checklist);

    ctx.emitEvent?.("checklist_updated", {
      conversationId: convId,
      checklist,
    });

    return {
      content: JSON.stringify(
        {
          action: "created",
          title: checklist.title,
          summary: progress.label,
          checklist: formatChecklistMarkdown(checklist),
          items: checklist.items,
        },
        null,
        2
      ),
    };
  },
};

export const checklistUpdateToolDef: BuiltInToolDefinition = {
  name: "checklist_update",
  category: "memory",
  description:
    "Update the live task checklist mid-turn as you start, complete, add, or remove steps so both you and the user see real-time progress. Accepts a batch 'updates' (or 'items') array and/or shorthand single-item 'id' + 'status'. You can also attach a concise 'note' (e.g. '14/14 tests pass') to any item.",
  parameters: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "Shorthand: single item ID to update (when updating one item).",
      },
      status: {
        type: "string",
        enum: ["pending", "in_progress", "completed", "skipped"],
        description: "Shorthand: new status for the single item specified by 'id'.",
      },
      text: {
        type: "string",
        description: "Shorthand: updated text for the single item specified by 'id'.",
      },
      note: {
        type: "string",
        description: "Shorthand: optional status note for the single item specified by 'id' (e.g. '14/14 tests pass'). Pass '' to clear.",
      },
      updates: {
        type: "array",
        description: "Batch list of item updates to apply (alias: 'items').",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Existing checklist item ID." },
            status: {
              type: "string",
              enum: ["pending", "in_progress", "completed", "skipped"],
            },
            text: { type: "string" },
            note: {
              type: "string",
              description: "Optional brief status note (e.g. '14/14 tests pass').",
            },
          },
          required: ["id"],
        },
      },
      items: {
        type: "array",
        description: "Alias for 'updates': batch list of item updates to apply.",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Existing checklist item ID." },
            status: {
              type: "string",
              enum: ["pending", "in_progress", "completed", "skipped"],
            },
            text: { type: "string" },
            note: {
              type: "string",
              description: "Optional brief status note (e.g. '14/14 tests pass').",
            },
          },
        },
      },
      add: {
        type: "array",
        description: "Optional new checklist items to append.",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            text: { type: "string" },
            status: {
              type: "string",
              enum: ["pending", "in_progress", "completed", "skipped"],
            },
            note: { type: "string" },
          },
          required: ["text"],
        },
      },
      remove: {
        type: "array",
        description: "Optional array of item IDs to remove.",
        items: { type: "string" },
      },
      title: {
        type: "string",
        description: "Optional updated checklist title.",
      },
      clear: {
        type: "boolean",
        description: "If true, clears/removes the entire checklist for this conversation.",
      },
    },
  },
  execute: async (args: Record<string, any>, ctx: BuiltInToolContext) => {
    const convId = ctx.conversationId;
    if (!convId) return { content: "Error: conversationId is missing.", isError: true };

    if (args.clear === true) {
      const deleted = deleteConversationChecklist(convId);
      ctx.emitEvent?.("checklist_updated", {
        conversationId: convId,
        checklist: null,
      });
      return {
        content: JSON.stringify({ action: "cleared", deleted }, null, 2),
      };
    }

    const extractUpdateEntry = (u: Record<string, any>) => {
      const rawId = u.id ?? u.item_id ?? u.itemId ?? u.step_id ?? u.stepId ?? u.index;
      const rawStatus = u.status ?? u.state;
      const rawText = u.text ?? u.label ?? u.title ?? u.description ?? u.content;
      const rawNote =
        u.note !== undefined
          ? u.note
          : u.notes !== undefined
            ? u.notes
            : u.comment !== undefined
              ? u.comment
              : u.details !== undefined
                ? u.details
                : u.summary;

      const text = typeof rawText === "string" ? rawText : undefined;
      const note =
        rawNote === null
          ? null
          : typeof rawNote === "string"
            ? rawNote
            : undefined;

      return {
        id: rawId !== undefined && rawId !== null ? String(rawId).trim() : "",
        status: rawStatus,
        text,
        note,
      };
    };

    const updates: Array<{ id: string; status?: unknown; text?: string; note?: string | null }> = [];
    const inferredAdds: unknown[] = [];

    const batchSources = [args.updates, args.items, args.tasks, args.steps, args.changes];
    for (const src of batchSources) {
      const list = Array.isArray(src) ? src : src && typeof src === "object" ? [src] : [];
      for (const entry of list) {
        if (typeof entry === "string" && entry.trim()) {
          inferredAdds.push(entry.trim());
          continue;
        }
        if (!entry || typeof entry !== "object") continue;
        const parsed = extractUpdateEntry(entry as Record<string, any>);
        if (parsed.id) {
          updates.push(parsed);
        } else if (parsed.text) {
          inferredAdds.push(entry);
        }
      }
    }

    const topId = args.id ?? args.item_id ?? args.itemId ?? args.step_id ?? args.stepId;
    if (topId !== undefined && topId !== null && String(topId).trim()) {
      const parsed = extractUpdateEntry({
        id: topId,
        status: args.status ?? args.state,
        text: args.text ?? args.label ?? args.description ?? args.content,
        note: args.note ?? args.notes ?? args.comment ?? args.details ?? args.summary,
      });
      if (parsed.id) {
        updates.push(parsed);
      }
    }

    const explicitAdds = Array.isArray(args.add)
      ? args.add
      : args.add !== undefined && args.add !== null
        ? [args.add]
        : [];
    const combinedAdd = [...explicitAdds, ...inferredAdds];
    const hasAdd = combinedAdd.length > 0;

    const normalizedRemove = Array.isArray(args.remove)
      ? args.remove.map((r: unknown) => String(r)).filter(Boolean)
      : typeof args.remove === "string" || typeof args.remove === "number"
        ? [String(args.remove)]
        : [];
    const hasRemove = normalizedRemove.length > 0;
    const hasTitle = typeof args.title === "string" && args.title.trim().length > 0;

    if (updates.length === 0 && !hasAdd && !hasRemove && !hasTitle) {
      return {
        content:
          "Error: Provide 'updates' or 'items' (or shorthand 'id' + 'status'), 'add', 'remove', 'title', or 'clear: true'.",
        isError: true,
      };
    }

    const res = updateConversationChecklist(convId, {
      title: hasTitle ? args.title : undefined,
      updates,
      add: hasAdd ? combinedAdd : undefined,
      remove: hasRemove ? normalizedRemove : undefined,
    });

    if ("error" in res) {
      return { content: `Error: ${res.error}`, isError: true };
    }

    const progress = summarizeChecklistProgress(res.checklist);
    ctx.emitEvent?.("checklist_updated", {
      conversationId: convId,
      checklist: res.checklist,
    });

    return {
      content: JSON.stringify(
        {
          action: "updated",
          title: res.checklist.title,
          summary: progress.label,
          updatedIds: res.updatedIds,
          ...(res.missingIds.length > 0 ? { missingIds: res.missingIds } : {}),
          checklist: formatChecklistMarkdown(res.checklist),
        },
        null,
        2
      ),
    };
  },
};

export const checklistGetToolDef: BuiltInToolDefinition = {
  name: "checklist_get",
  category: "memory",
  description:
    "Read the current conversation's live task checklist and completion progress.",
  parameters: {
    type: "object",
    properties: {},
  },
  execute: async (_args: Record<string, any>, ctx: BuiltInToolContext) => {
    const convId = ctx.conversationId;
    if (!convId) return { content: "Error: conversationId is missing.", isError: true };

    const checklist = getConversationChecklist(convId);
    if (!checklist) {
      return {
        content: JSON.stringify({
          found: false,
          message: "No checklist exists for this conversation yet.",
        }),
      };
    }

    const progress = summarizeChecklistProgress(checklist);
    return {
      content: JSON.stringify(
        {
          found: true,
          title: checklist.title,
          summary: progress.label,
          checklist: formatChecklistMarkdown(checklist),
          items: checklist.items,
        },
        null,
        2
      ),
    };
  },
};

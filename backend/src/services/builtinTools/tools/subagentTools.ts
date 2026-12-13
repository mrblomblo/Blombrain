import type {
  BuiltInToolContext,
  BuiltInToolDefinition,
  BuiltInToolResult,
  SpawnSubagentResult,
} from "../types.js";
import type { ResolvedSandboxKind } from "../../sandbox/types.js";
import { parseBooleanArg } from "./argParsers.js";

export const SUBAGENT_ALWAYS_BLOCKED_TOOLS = new Set<string>([
  "spawn_subagent",
  "checklist_set",
  "checklist_update",
  "checklist_get",
  "write_implementation_plan",
  "memory_set",
  "memory_update",
  "memory_delete",
  "scratchpad_set",
  "scratchpad_update",
  "scratchpad_delete",
  "present_artifact",
]);

export const SUBAGENT_WRITE_ONLY_TOOLS = new Set<string>([
  "workspace_write",
  "workspace_edit",
  "workspace_delete",
  "workspace_rename",
  "create_artifact",
  "write_file",
  "edit_file",
  "execute_skill_script",
]);

export interface SubagentToolFilterOptions {
  allowWrites: boolean;
  allowNetwork: boolean;
  disabledTools?: string[];
  parentHasWritableWorkspace?: boolean;
  sandboxKind?: ResolvedSandboxKind | null;
}

/**
 * Filter built-in tools for a subagent run.
 * Explicitly blocks recursion, parent-owned UI/memory mutation tools, and prevents
 * chat-artifact write tools from leaking when a writable workspace is downgraded to read-only.
 */
export function filterBuiltInToolsForSubagent(
  allTools: BuiltInToolDefinition[],
  subagentCtx: BuiltInToolContext,
  options: SubagentToolFilterOptions
): BuiltInToolDefinition[] {
  const disabledSet = options.disabledTools ? new Set(options.disabledTools) : null;
  return allTools.filter((tool) => {
    if (SUBAGENT_ALWAYS_BLOCKED_TOOLS.has(tool.name)) {
      return false;
    }
    if (disabledSet && disabledSet.has(tool.name)) {
      return false;
    }
    if (tool.requiresNetwork && !options.allowNetwork) {
      return false;
    }
    if (!options.allowWrites && SUBAGENT_WRITE_ONLY_TOOLS.has(tool.name)) {
      return false;
    }
    if (
      !options.allowWrites &&
      tool.name === "workspace_run" &&
      options.sandboxKind !== undefined &&
      (options.sandboxKind === "unsandboxed" || options.sandboxKind === null)
    ) {
      return false;
    }
    if (
      options.allowWrites &&
      options.parentHasWritableWorkspace &&
      (tool.name === "create_artifact" || tool.name === "write_file" || tool.name === "edit_file")
    ) {
      return false;
    }
    return tool.isAvailable ? tool.isAvailable(subagentCtx) : true;
  });
}

function formatDuration(durationMs: number): string {
  const secs = Math.max(0, Math.round(durationMs / 1000));
  if (secs < 1) return "<1s";
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function formatSubagentReport(res: SpawnSubagentResult): string {
  const modeLabel = res.allowWrites ? "read-write" : "read-only";
  const toolCount = res.stats?.toolCallCount ?? 0;
  const toolLabel = `${toolCount} tool call${toolCount === 1 ? "" : "s"}`;
  const durationLabel = formatDuration(res.stats?.durationMs ?? 0);
  const lines: string[] = [
    `[Subagent "${res.title}" | status: ${res.status} | mode: ${modeLabel} | ${toolLabel} | ${durationLabel} | model: ${res.model}]`,
  ];

  if (Array.isArray(res.filesChanged) && res.filesChanged.length > 0) {
    const fileSummaries = res.filesChanged.map((fc) => {
      if (fc.diffStats && (fc.diffStats.added > 0 || fc.diffStats.removed > 0)) {
        return `${fc.path} (+${fc.diffStats.added} -${fc.diffStats.removed})`;
      }
      if (fc.action === "delete") return `${fc.path} (deleted)`;
      if (fc.action === "rename") return `${fc.path} (renamed)`;
      return fc.path;
    });
    lines.push(`Files changed: ${fileSummaries.join(", ")}`);
  }

  if (res.error) {
    lines.push(`Error: ${res.error}`);
  }

  const body = (res.report || "").trim();
  lines.push("");
  if (body) {
    lines.push(body);
  } else {
    lines.push("(Subagent produced no final text report.)");
  }

  return lines.join("\n");
}

export const spawnSubagentToolDef: BuiltInToolDefinition = {
  name: "spawn_subagent",
  category: "agent",
  cacheable: false,
  description:
    "Spawn an independent subagent with a fresh context window to carry out a self-contained subtask and return a concise report.",
  getDescription: (ctx?: BuiltInToolContext) => {
    const allowed = ctx?.subagentAllowedModels ?? [];
    const modelNote =
      allowed.length > 0
        ? ` Optionally pass \`model\` from the approved allowlist (${allowed.join(", ")}), or omit it to use the default model.`
        : "";
    return (
      "Spawn an independent subagent with a fresh context window to execute a self-contained subtask and return a report. " +
      "The subagent does NOT see this conversation, so provide complete instructions (goal, file paths, constraints, and what to report). " +
      "Set `allow_writes` to `false` (default) for research/analysis or `true` when the subagent needs to edit files." +
      modelNote
    );
  },
  isAvailable: (ctx?: BuiltInToolContext) => {
    return Boolean(ctx?.subagentsEnabled && !ctx?.isSubagent);
  },
  parameters: (ctx?: BuiltInToolContext) => {
    const hasWorkspace = Boolean(ctx?.workspacePath);
    const hasWritableWorkspace = Boolean(ctx?.workspacePath && ctx?.workspaceWriteEnabled);
    const allowWritesDesc = hasWritableWorkspace
      ? "Whether this subagent may edit/create/delete project workspace files and run writable commands (subject to the conversation's approval rules). Default false (read-only)."
      : hasWorkspace
        ? "Whether this subagent may create/edit chat artifacts. Note: the attached local workspace is read-only, so project files cannot be modified. Default false (read-only)."
        : "Whether this subagent may create or edit chat artifacts. Default false (read-only).";

    const properties: Record<string, any> = {
      title: {
        type: "string",
        description: "Short, human-readable label for this subtask (e.g., 'Audit auth routes').",
      },
      instructions: {
        type: "string",
        description:
          "Complete, self-contained instructions for the subagent (context, goal, relevant paths, constraints, and expected report).",
      },
      allow_writes: {
        type: "boolean",
        description: allowWritesDesc,
      },
    };

    const allowedModels = ctx?.subagentAllowedModels ?? [];
    if (allowedModels.length > 0) {
      properties.model = {
        type: "string",
        enum: allowedModels,
        description:
          "Optional model override from the user-approved allowlist. Omit to inherit the default model.",
      };
    }

    return {
      type: "object",
      properties,
      required: ["title", "instructions"],
    };
  },
  execute: async (
    args: Record<string, any>,
    ctx: BuiltInToolContext
  ): Promise<BuiltInToolResult> => {
    if (ctx.isSubagent) {
      return {
        content: "Error: Subagents cannot spawn nested subagents.",
        isError: true,
      };
    }
    if (!ctx.subagentsEnabled || !ctx.spawnSubagent) {
      return {
        content: "Error: Subagents are not enabled for this conversation.",
        isError: true,
      };
    }

    const title = typeof args.title === "string" ? args.title.trim() : "";
    const instructions = typeof args.instructions === "string" ? args.instructions.trim() : "";
    if (!title) {
      return { content: "Error: 'title' must be a non-empty string.", isError: true };
    }
    if (!instructions) {
      return { content: "Error: 'instructions' must be a non-empty string.", isError: true };
    }

    const allowWrites = parseBooleanArg(args.allow_writes, false);
    const requestedModel =
      typeof args.model === "string" && args.model.trim() ? args.model.trim() : undefined;

    if (requestedModel !== undefined) {
      const allowed = ctx.subagentAllowedModels ?? [];
      if (allowed.length === 0) {
        return {
          content:
            "Error: Model overrides for subagents are disabled by settings (the allowlist is empty). Omit the 'model' parameter and retry.",
          isError: true,
        };
      }
      if (!allowed.includes(requestedModel)) {
        return {
          content: `Error: Model '${requestedModel}' is not in the approved subagent allowlist. Allowed models: ${allowed.join(", ")}. Omit 'model' to use the default or choose an allowed model.`,
          isError: true,
        };
      }
    }

    try {
      const result = await ctx.spawnSubagent({
        title,
        instructions,
        allowWrites,
        model: requestedModel,
        parentCallId: ctx.callId,
      });

      const formatted = formatSubagentReport(result);
      const isError = result.status === "error";
      return {
        content: formatted,
        isError,
        subagentId: result.runId,
        ...(typeof result.stats?.durationMs === "number" ? { durationMs: result.stats.durationMs } : {}),
      };
    } catch (err) {
      return {
        content: `Error spawning subagent "${title}": ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

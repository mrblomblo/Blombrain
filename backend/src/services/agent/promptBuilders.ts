import type { WorkspaceApprovalMode } from "../../types.js";
import { getSkillFiles, getSkillScripts } from "../skills.js";

export function buildToolUseGuidance(opts: {
  hasAttachedWorkspace: boolean;
  hasWritableWorkspace: boolean;
}): string {
  const inspectGuidance = opts.hasAttachedWorkspace
    ? `- Never assume project workspace filenames or file contents: inspect them first with \`workspace_list\`, \`workspace_search\`, or \`workspace_read\`.`
    : `- Never assume artifact or attachment filenames or file contents: inspect them first with \`list_files\` or \`read_file\`.`;
  const retryGuidance = opts.hasWritableWorkspace
    ? `- If a tool returns an error, read the error message, adjust your arguments or pick a better tool (for example \`workspace_write\` if \`workspace_edit\` fails), and retry.`
    : `- If a tool returns an error, read the error message, adjust your arguments or pick a better tool (for example \`write_file\` if \`edit_file\` fails), and retry.`;

  return (
    `TOOL USE:\n` +
    `- You have access to real tools via native function calling. Whenever a task benefits from exact computation (math, percentages, dates, timezones, unit conversions), file/workspace inspection, memory lookup, or live lookup, call the appropriate tool instead of guessing or doing mental arithmetic.\n` +
    `- Always invoke tools using native tool calls with exact parameter names and types from each tool's schema. Never print pseudo-tool XML, JSON, or shell commands in place of calling a tool.\n` +
    `${inspectGuidance}\n` +
    `${retryGuidance}`
  );
}

export function buildWorkspacePromptBlock(opts: {
  workspacePath: string;
  writeEnabled: boolean;
  approvalMode: WorkspaceApprovalMode;
  source?: "conversation" | "folder" | null;
  isSubagent?: boolean;
}): string {
  const approvalDesc =
    opts.approvalMode === "ask"
      ? "user approval required per write/edit and non-read-only command"
      : opts.approvalMode === "never"
        ? "automatic write/edit and sandboxed commands without prompting"
        : "automatic write/edit; user approval required for non-read-only commands";
  const modeDesc = opts.writeEnabled
    ? `READ-WRITE (${approvalDesc}; you MUST use \`workspace_list\`, \`workspace_search\`, \`workspace_read\`, \`workspace_write\`, \`workspace_edit\`, \`workspace_delete\`, \`workspace_rename\`, and \`workspace_run\` for all project file operations)`
    : "READ-ONLY (you may inspect files using `workspace_list`, `workspace_search`, and `workspace_read`; local workspace file edits and writes are disabled)";
  const writeArtifactNote =
    opts.writeEnabled && !opts.isSubagent
      ? `\n- Files created or modified with \`workspace_write\` or \`workspace_edit\` are written directly to the local project directory and are NOT automatically registered as Artifacts. Call \`present_artifact\` when you want to display a specific workspace file as a View Artifact card and open it in the Artifact side panel.`
      : "";

  return (
    `ATTACHED PROJECT WORKSPACE:\n` +
    `- Active Workspace Root: ${opts.workspacePath} (${opts.source === "folder" ? "inherited from parent chat folder" : "attached to this conversation"})\n` +
    `- Access Mode: ${modeDesc}\n` +
    `- Always use relative file paths inside the workspace when calling \`workspace_*\` tools (subdirectories are created automatically by \`workspace_write\`). Never include \`N | \` line-number prefixes from \`workspace_read\` inside \`workspace_edit\` targets.${writeArtifactNote}`
  );
}

export function buildParentSubagentGuidance(opts: {
  allowedModels: string[];
  maxConcurrent: number;
  hasWritableWorkspace: boolean;
}): string {
  const modelLine =
    opts.allowedModels.length > 0
      ? `- Optional \`model\` parameter: omit it to inherit the default model, or pick one of the allowed models (${opts.allowedModels.join(", ")}) when a specialized model fits the subtask.`
      : `- Model selection is managed automatically by settings (do not pass a model override).`;
  const writeLine = opts.hasWritableWorkspace
    ? `- Set \`allow_writes: false\` (default) for research, exploration, code reading, and analysis. Set \`allow_writes: true\` only when the subagent needs to edit workspace files or run mutating commands.`
    : `- Set \`allow_writes: false\` (default) for read-only analysis and research. Set \`allow_writes: true\` only when the subagent needs to create or edit chat artifacts (no writable local workspace is attached).`;

  return (
    `SUBAGENTS:\n` +
    `- \`spawn_subagent\` launches an independent agent with a fresh context. It does NOT see this conversation; write complete, self-contained instructions (goal, relevant paths, constraints, and what to report back).\n` +
    `${writeLine}\n` +
    `${modelLine}\n` +
    `- Use subagents for broad codebase exploration, independent parallel subtasks, or heavy reading that would flood your context. Do not spawn a subagent for trivial single-file lookups.\n` +
    `- You may emit multiple \`spawn_subagent\` calls in the same response to run them in parallel (up to ${opts.maxConcurrent} concurrently). Avoid assigning overlapping writable files to parallel subagents.\n` +
    `- Treat subagent reports as claims: inspect modified files (for example with \`workspace_read\`) before confirming completion to the user.`
  );
}

export function buildSubagentSystemPrompt(opts: {
  title: string;
  instructions: string;
  allowWrites: boolean;
  workspacePath?: string | null;
  workspaceWriteEnabled: boolean;
  workspaceApprovalMode: WorkspaceApprovalMode;
  workspaceSource?: "conversation" | "folder" | null;
  activeSkills?: Array<{ id: string; name: string; dirPath?: string | null }>;
}): string {
  const blocks: string[] = [
    `You are a subagent working for a coordinating AI assistant, not directly for the user.\n` +
      `Complete the assigned task using your available tools, then end with a concise final message that serves as your report.\n` +
      `Your report must include:\n` +
      `1. Summary of what you did or discovered.\n` +
      `2. Specific file paths, symbols, or concrete evidence found.\n` +
      `3. Files modified (if any) and verification performed.\n` +
      `4. Any blockers, assumptions, or unresolved issues.\n` +
      `Do not ask the user clarifying questions; make reasonable assumptions and state them in your report.\n\n` +
      `TASK: ${opts.title}\n` +
      `MODE: ${opts.allowWrites ? "read-write" : "read-only"}\n\n` +
      `${opts.instructions}`,
  ];

  blocks.push(
    buildToolUseGuidance({
      hasAttachedWorkspace: Boolean(opts.workspacePath),
      hasWritableWorkspace: Boolean(opts.workspacePath && opts.workspaceWriteEnabled),
    })
  );

  blocks.push(
    `WORKING EFFICIENTLY (you have no human watching and a limited context window):\n` +
      `- Be convergent: decide what you need to learn, gather it, then write your report. Do not try to exhaustively enumerate everything.\n` +
      `- Use search to LOCATE things, then read the relevant file or line range ONCE. Never "read" a file by searching for its lines one at a time.\n` +
      `- Never repeat a search or read you already did. Older tool outputs may be compacted to save context; a progress ledger of what you already did is provided when that happens, so trust it instead of redoing the work.\n` +
      `- If several consecutive tool calls have not revealed anything new, stop and report what you have, noting what remains unverified.\n` +
      `- Partial, honest findings delivered on time are better than an endless investigation.`
  );

  if (opts.workspacePath) {
    blocks.push(
      buildWorkspacePromptBlock({
        workspacePath: opts.workspacePath,
        writeEnabled: opts.workspaceWriteEnabled,
        approvalMode: opts.workspaceApprovalMode,
        source: opts.workspaceSource,
        isSubagent: true,
      })
    );
  } else if (opts.allowWrites) {
    blocks.push(
      `CHAT ARTIFACT FILES:\n` +
        `- You may inspect existing chat artifacts and attachments with \`list_files\`, \`read_file\`, and \`find_in_file\`, and create or edit artifacts with \`create_artifact\`, \`write_file\`, and \`edit_file\`. Report exact filenames created or modified.`
    );
  }

  const activeSkills = opts.activeSkills ?? [];
  if (activeSkills.length > 0) {
    const fileLines: string[] = [];
    const scriptLines: string[] = [];
    for (const s of activeSkills) {
      const files = getSkillFiles(s.dirPath ?? null);
      if (files.length > 0) {
        fileLines.push(`Skill "${s.name}" files: ${files.join(", ")}`);
      }
      const scripts = getSkillScripts(s.dirPath ?? null);
      if (scripts.length > 0) {
        scriptLines.push(`Skill "${s.name}" scripts: ${scripts.join(", ")}`);
      }
    }
    const includeScripts = opts.allowWrites && scriptLines.length > 0;
    if (fileLines.length > 0 || includeScripts) {
      const parts: string[] = ["ACTIVE SKILL RESOURCES:"];
      if (fileLines.length > 0) {
        parts.push(`- Read companion skill files using \`read_skill_file\` (with \`skill_name\` and \`path\`):\n  ${fileLines.join("\n  ")}`);
      }
      if (includeScripts) {
        parts.push(`- Execute skill scripts using \`execute_skill_script\` (with \`skill_name\`, \`script_name\`, and \`args\`):\n  ${scriptLines.join("\n  ")}`);
      }
      blocks.push(parts.join("\n"));
    }
  }

  return blocks.join("\n\n");
}

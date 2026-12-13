import type { BuiltInToolDefinition, BuiltInToolContext } from "../types.js";
import { getSkillFiles, resolveSkillFilePath } from "../../skills.js";
import { extractDocumentTextAsync } from "../../documentExtractor.js";

const MAX_SKILL_FILE_BYTES = 200 * 1024;

export function getReadSkillFileParameters(ctx?: BuiltInToolContext): Record<string, any> {
  const activeSkills = ctx?.activeSkills ?? [];
  const skillsWithFiles = activeSkills.filter(
    (s: any) => getSkillFiles(s.dirPath).length > 0
  );
  const names = skillsWithFiles.map((s: any) => s.name);

  return {
    type: "object",
    properties: {
      skill_name: {
        type: "string",
        ...(names.length > 0 ? { enum: names } : {}),
        description: "The name of the active skill that owns the file (optional if path uniquely identifies it).",
      },
      path: {
        type: "string",
        description:
          "Relative path of the companion file inside the skill directory (e.g. 'references/text-to-image-system-prompt.md' or 'scripts/caption_tool.py').",
      },
      start_line: {
        type: "number",
        description: "Optional 1-based starting line number to read a slice of a large file.",
      },
      end_line: {
        type: "number",
        description: "Optional 1-based inclusive ending line number.",
      },
    },
    required: ["path"],
  };
}

export const readSkillFileToolDef: BuiltInToolDefinition = {
  name: "read_skill_file",
  category: "skill",
  description:
    "Read a companion reference, template, example, or script file belonging to an active skill (read-only).",
  parameters: getReadSkillFileParameters,
  cacheable: true,
  isAvailable: (ctx?: BuiltInToolContext) => {
    if (!ctx?.activeSkills || ctx.activeSkills.length === 0) return false;
    return ctx.activeSkills.some((s: any) => getSkillFiles(s.dirPath).length > 0);
  },
  execute: async (args: Record<string, any>, ctx: BuiltInToolContext) => {
    const activeSkills = ctx.activeSkills ?? [];
    if (activeSkills.length === 0) {
      return { content: "Error: No active skills are loaded in this turn.", isError: true };
    }

    const rawPath = String(args.path || args.filename || args.file || "").trim();
    const skillName =
      typeof args.skill_name === "string"
        ? args.skill_name.trim()
        : typeof args.skillName === "string"
          ? args.skillName.trim()
          : typeof args.skill_id === "string"
            ? args.skill_id.trim()
            : undefined;

    if (!rawPath) {
      const listing = activeSkills
        .map((s: any) => {
          const files = getSkillFiles(s.dirPath);
          return files.length > 0
            ? `Skill "${s.name}":\n${files.map((f) => `  - ${f}`).join("\n")}`
            : null;
        })
        .filter(Boolean)
        .join("\n\n");
      return {
        content: `Error: 'path' is required.\n\nAvailable active skill files:\n${listing || "(none)"}`,
        isError: true,
      };
    }

    const resolved = resolveSkillFilePath(activeSkills, rawPath, skillName);
    if (!resolved) {
      const availableList = activeSkills
        .flatMap((s: any) => getSkillFiles(s.dirPath).map((f) => `${s.name}/${f}`))
        .slice(0, 60);
      return {
        content:
          `Error: Skill file '${rawPath}' not found in active skills.` +
          (availableList.length > 0
            ? `\nAvailable skill files:\n${availableList.map((f) => `- ${f}`).join("\n")}`
            : ""),
        isError: true,
      };
    }

    try {
      const extracted = await extractDocumentTextAsync(
        resolved.absPath,
        resolved.relPath,
        "text/plain",
        MAX_SKILL_FILE_BYTES
      );
      if (extracted.isBinary) {
        return {
          content: `Skill file '${resolved.skill.name}/${resolved.relPath}' is a binary file and its text content cannot be displayed directly.`,
          isError: true,
        };
      }

      const text = extracted.text;
      const isTruncated = text.endsWith("[TRUNCATED]");
      const allLines = text.split("\n");
      const totalLines = allLines.length;

      const startLine =
        typeof args.start_line === "number" && Number.isFinite(args.start_line)
          ? Math.max(1, Math.min(totalLines, Math.floor(args.start_line)))
          : 1;
      const endLine =
        typeof args.end_line === "number" && Number.isFinite(args.end_line)
          ? Math.max(startLine, Math.min(totalLines, Math.floor(args.end_line)))
          : totalLines;

      const slice = allLines.slice(startLine - 1, endLine);
      const numbered = slice
        .map((line, i) => `${String(startLine + i).padStart(4)} | ${line}`)
        .join("\n");

      const rangeNote =
        startLine > 1 || endLine < totalLines
          ? ` (lines ${startLine}-${endLine} of ${totalLines})`
          : ` (${totalLines} lines)`;

      return {
        content:
          `--- Skill File: ${resolved.skill.name}/${resolved.relPath}${rangeNote}${isTruncated ? " [TRUNCATED at 200KB]" : ""} ---\n` +
          numbered,
      };
    } catch (err) {
      return {
        content: `Error reading skill file '${rawPath}': ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

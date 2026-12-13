import fs from "node:fs";
import path from "node:path";
import db, { DATA_DIR } from "../../db.js";
import {
  buildParentSubagentGuidance,
  buildToolUseGuidance,
  buildWorkspacePromptBlock,
} from "../../services/agent/promptBuilders.js";
import type { BuiltInToolContext, SpawnSubagentArgs } from "../../services/builtinTools/types.js";
import {
  isLikelyBinaryBuffer,
  listWorkspaceEntries,
  resolveWorkspacePath,
  type EffectiveWorkspaceInfo,
} from "../../services/builtinTools/tools/workspaceUtils.js";
import { formatChecklistMarkdown, getConversationChecklist } from "../../services/checklist.js";
import { extractDocumentTextAsync } from "../../services/documentExtractor.js";
import type { McpToolDefinition } from "../../services/mcp.js";
import { subagentManager } from "../../services/subagents/subagentManager.js";
import type {
  ArtifactRow,
  AttachmentRow,
  ConversationSummaryOverrides,
  ModelSettingRow,
  SlashToolSelection,
  SubagentRunStats,
} from "../../types.js";
import { getAllPromptTemplates } from "../promptTemplates.js";
import { mcpToolsToOpenAIFormat, reconstructToolCalls } from "./historyAndArtifacts.js";

const selectAttachmentById = db.prepare<[string], AttachmentRow>(
  "SELECT * FROM attachments WHERE id = ?",
);
const selectAttachmentsByMessageId = db.prepare<[string], AttachmentRow>(
  "SELECT * FROM attachments WHERE message_id = ? ORDER BY created_at ASC",
);

export function deriveAudioFormat(mimeType: string, originalName: string): string {
  const lowerMime = mimeType.toLowerCase();
  const ext = path.extname(originalName).toLowerCase().replace(".", "");
  if (lowerMime.includes("mp3") || lowerMime.includes("mpeg") || ext === "mp3") return "mp3";
  if (lowerMime.includes("ogg") || ext === "ogg") return "ogg";
  if (lowerMime.includes("flac") || ext === "flac") return "flac";
  if (lowerMime.includes("webm") || ext === "webm") return "webm";
  if (lowerMime.includes("mp4") || lowerMime.includes("m4a") || ext === "m4a") return "m4a";
  return "wav";
}

export async function applyAttachmentsToUserMessage(targetMsg: any, rows: AttachmentRow[]) {
  if (!targetMsg || rows.length === 0) return;

  const parts: any[] = [];
  if (typeof targetMsg.content === "string") {
    parts.push({ type: "text", text: targetMsg.content });
  } else if (Array.isArray(targetMsg.content)) {
    parts.push(...targetMsg.content);
  }

  for (const row of rows) {
    if (!row || !fs.existsSync(row.disk_path)) continue;

    if (row.mime_type.startsWith("image/") || row.mime_type.startsWith("video/")) {
      const base64 = fs.readFileSync(row.disk_path).toString("base64");
      parts.push({ type: "image_url", image_url: { url: `data:${row.mime_type};base64,${base64}` } });
    } else if (row.mime_type.startsWith("audio/")) {
      const base64 = fs.readFileSync(row.disk_path).toString("base64");
      const audioFormat = deriveAudioFormat(row.mime_type, row.original_name);
      parts.push({ type: "input_audio", input_audio: { data: base64, format: audioFormat } });
    } else {
      try {
        const extracted = await extractDocumentTextAsync(row.disk_path, row.original_name, row.mime_type);
        if (extracted.isBinary) {
          parts.push({
            type: "text",
            text: `\n\n--- Attached File: ${row.original_name} (${row.mime_type}, binary file) ---`,
          });
        } else {
          const ext =
            extracted.format === "pdf" || extracted.format === "docx"
              ? "text"
              : path.extname(row.original_name).replace(".", "") || "text";
          parts.push({
            type: "text",
            text: `\n\n--- Attached Document: ${row.original_name} ---\n\`\`\`${ext}\n${extracted.text}\n\`\`\``,
          });
        }
      } catch {
        parts.push({
          type: "text",
          text: `\n\n--- Attached File: ${row.original_name} (binary attachment) ---`,
        });
      }
    }
  }

  if (parts.length === 1 && parts[0].type === "text") {
    targetMsg.content = parts[0].text;
  } else if (parts.length > 0) {
    targetMsg.content = parts;
  }
}

export async function hydrateUserMessageAttachmentsAndMentions(opts: {
  outgoingMessages: any[];
  conversationId: string;
  originalUserContent: string;
  attachmentIds?: string[] | null;
  effectiveWorkspace: EffectiveWorkspaceInfo;
  extractPrefixTokens: (text: string, prefix: "/" | "@") => string[];
}): Promise<void> {
  const {
    outgoingMessages,
    conversationId,
    originalUserContent,
    attachmentIds,
    effectiveWorkspace,
    extractPrefixTokens,
  } = opts;

  const lastOutgoingUserMsg = [...outgoingMessages].reverse().find((m) => m.role === "user");
  for (const msg of outgoingMessages) {
    if (msg.role !== "user") continue;

    const isCurrentUserTurn = msg === lastOutgoingUserMsg;
    const collectedById = new Map<string, AttachmentRow>();

    // 1. If message has a persisted message ID, fetch its attachments from DB
    if (typeof msg.id === "string" && msg.id) {
      for (const r of selectAttachmentsByMessageId.all(msg.id)) {
        collectedById.set(r.id, r);
      }
    }

    // 2. If message carries explicit attachment IDs array
    if (Array.isArray(msg.attachments)) {
      for (const attId of msg.attachments) {
        if (typeof attId === "string" && !collectedById.has(attId)) {
          const r = selectAttachmentById.get(attId);
          if (r) collectedById.set(r.id, r);
        }
      }
    }

    // 3. For the latest user turn, also include top-level body.attachments
    if (isCurrentUserTurn && Array.isArray(attachmentIds)) {
      for (const attId of attachmentIds) {
        if (typeof attId === "string" && !collectedById.has(attId)) {
          const r = selectAttachmentById.get(attId);
          if (r) collectedById.set(r.id, r);
        }
      }
    }

    // 4. Resolve @filename / @"file name" mentions in the latest user turn against session attachments, artifacts, and attached workspace files
    const mentionedArtifacts: ArtifactRow[] = [];
    const mentionedWorkspaceFiles: Array<{ relPath: string; content: string; lang: string }> = [];
    if (isCurrentUserTurn && originalUserContent) {
      const atTokens = extractPrefixTokens(originalUserContent, "@");
      if (atTokens.length > 0) {
        const collectedNames = new Set(
          Array.from(collectedById.values()).map((r) => r.original_name.trim().toLowerCase()),
        );

        const sessionAtts = db
          .prepare<[string], AttachmentRow>(
            `SELECT a.* FROM attachments a
             JOIN messages m ON a.message_id = m.id
             WHERE m.conversation_id = ?
             ORDER BY a.created_at DESC`,
          )
          .all(conversationId);

        const sessionArts = db
          .prepare<[string], ArtifactRow>(
            "SELECT * FROM artifacts WHERE conversation_id = ? ORDER BY updated_at DESC",
          )
          .all(conversationId);

        let cachedWorkspaceFiles: string[] | null = null;

        for (const token of atTokens) {
          const lowerTok = token.toLowerCase();
          if (!collectedNames.has(lowerTok)) {
            const attMatch = sessionAtts.find(
              (a) => a.original_name.trim().toLowerCase() === lowerTok,
            );
            if (attMatch) {
              collectedById.set(attMatch.id, attMatch);
              collectedNames.add(lowerTok);
              continue;
            }
          }
          const artMatch = sessionArts.find(
            (a) => a.filename.trim().toLowerCase() === lowerTok,
          );
          if (artMatch) {
            if (!mentionedArtifacts.some((m) => m.id === artMatch.id)) {
              mentionedArtifacts.push(artMatch);
            }
            continue;
          }

          if (effectiveWorkspace.path) {
            const candidateRel = token.replace(/^workspace:/i, "").trim();
            const isExplicitDir = candidateRel.endsWith("/");
            const cleanRel = candidateRel.replace(/\/+$/, "");
            let resolvedTarget = null;
            let resolvedDirTarget = null;
            try {
              const candidate = resolveWorkspacePath(effectiveWorkspace.path, cleanRel || ".", {
                allowRoot: isExplicitDir && !cleanRel,
              });
              if (fs.existsSync(candidate.realPath)) {
                const st = fs.statSync(candidate.realPath);
                if (st.isDirectory()) {
                  resolvedDirTarget = candidate;
                } else if (st.isFile()) {
                  resolvedTarget = candidate;
                }
              }
            } catch { }

            if (resolvedDirTarget) {
              try {
                const dirRel = resolvedDirTarget.relPath || ".";
                const listed = listWorkspaceEntries(effectiveWorkspace.path, {
                  subPath: dirRel,
                  maxDepth: 4,
                  maxEntries: 200,
                  includeDirs: false,
                });
                const dirFiles = listed.entries.filter((e) => e.type === "file").map((e) => e.path);
                const MAX_DIR_FILES = 12;
                const MAX_DIR_TOTAL_BYTES = 60 * 1024;
                const MAX_FILE_BYTES = 16 * 1024;
                let usedBytes = 0;
                let includedCount = 0;

                const outlineText =
                  dirFiles.length > 0
                    ? `Directory '${dirRel}/' contains ${dirFiles.length} file(s):\n${dirFiles.map((f) => `- ${f}`).join("\n")}`
                    : `Directory '${dirRel}/' has no visible files.`;
                if (!mentionedWorkspaceFiles.some((w) => w.relPath === `${dirRel}/ (outline)`)) {
                  mentionedWorkspaceFiles.push({
                    relPath: `${dirRel}/ (outline)`,
                    content: outlineText,
                    lang: "text",
                  });
                }

                for (const relFile of dirFiles) {
                  if (includedCount >= MAX_DIR_FILES || usedBytes >= MAX_DIR_TOTAL_BYTES) break;
                  if (mentionedWorkspaceFiles.some((w) => w.relPath === relFile)) continue;
                  try {
                    const fTarget = resolveWorkspacePath(effectiveWorkspace.path, relFile);
                    const fStat = fs.statSync(fTarget.realPath);
                    if (!fStat.isFile()) continue;
                    const readLen = Math.min(fStat.size, MAX_FILE_BYTES, MAX_DIR_TOTAL_BYTES - usedBytes);
                    if (readLen <= 0) break;
                    const fd = fs.openSync(fTarget.realPath, "r");
                    let buf: Buffer;
                    try {
                      buf = Buffer.alloc(readLen);
                      fs.readSync(fd, buf, 0, readLen, 0);
                    } finally {
                      fs.closeSync(fd);
                    }
                    if (isLikelyBinaryBuffer(buf)) continue;
                    usedBytes += readLen;
                    includedCount++;
                    const ext = path.extname(fTarget.relPath).replace(".", "") || "text";
                    const suffix =
                      fStat.size > readLen
                        ? `\n... [truncated; use workspace_read for remaining lines]`
                        : "";
                    mentionedWorkspaceFiles.push({
                      relPath: fTarget.relPath,
                      content: buf.toString("utf-8") + suffix,
                      lang: ext,
                    });
                  } catch { }
                }
              } catch { }
              continue;
            }

            if (!resolvedTarget && !candidateRel.includes("/")) {
              try {
                if (!cachedWorkspaceFiles) {
                  const listed = listWorkspaceEntries(effectiveWorkspace.path, {
                    maxDepth: 6,
                    maxEntries: 2000,
                    includeDirs: false,
                  });
                  cachedWorkspaceFiles = listed.entries
                    .filter((e) => e.type === "file")
                    .map((e) => e.path);
                }
                const byBasename = cachedWorkspaceFiles.find(
                  (p) => path.posix.basename(p).toLowerCase() === candidateRel.toLowerCase(),
                );
                if (byBasename) {
                  const candidate = resolveWorkspacePath(effectiveWorkspace.path, byBasename);
                  if (fs.existsSync(candidate.realPath) && fs.statSync(candidate.realPath).isFile()) {
                    resolvedTarget = candidate;
                  }
                }
              } catch { }
            }

            if (
              resolvedTarget &&
              !mentionedWorkspaceFiles.some((w) => w.relPath === resolvedTarget.relPath)
            ) {
              try {
                const stat = fs.statSync(resolvedTarget.realPath);
                const MAX_MENTION_BYTES = 128 * 1024;
                const readLen = Math.min(stat.size, MAX_MENTION_BYTES);
                const fd = fs.openSync(resolvedTarget.realPath, "r");
                let buf: Buffer;
                try {
                  buf = Buffer.alloc(readLen);
                  fs.readSync(fd, buf, 0, readLen, 0);
                } finally {
                  fs.closeSync(fd);
                }
                if (!isLikelyBinaryBuffer(buf)) {
                  const ext = path.extname(resolvedTarget.relPath).replace(".", "") || "text";
                  const suffix =
                    stat.size > MAX_MENTION_BYTES
                      ? `\n... [truncated at 128 KB; use workspace_read for remaining lines]`
                      : "";
                  mentionedWorkspaceFiles.push({
                    relPath: resolvedTarget.relPath,
                    content: buf.toString("utf-8") + suffix,
                    lang: ext,
                  });
                }
              } catch { }
            }
          }
        }
      }
    }

    // Keep msg.id for persisted compaction tracking (sanitizeMessagesForProvider strips it before sending)
    delete msg.attachments;

    if (collectedById.size > 0) {
      await applyAttachmentsToUserMessage(msg, Array.from(collectedById.values()));
    }

    if (mentionedArtifacts.length > 0) {
      const MAX_MENTION_ARTIFACT_BYTES = 128 * 1024;
      const artifactBlocks: string[] = [];
      for (const art of mentionedArtifacts) {
        try {
          if (!art.disk_path || !fs.existsSync(art.disk_path)) continue;
          const stat = fs.statSync(art.disk_path);
          if (!stat.isFile()) continue;
          const readLen = Math.min(stat.size, MAX_MENTION_ARTIFACT_BYTES);
          const fd = fs.openSync(art.disk_path, "r");
          let buf: Buffer;
          try {
            buf = Buffer.alloc(readLen);
            fs.readSync(fd, buf, 0, readLen, 0);
          } finally {
            fs.closeSync(fd);
          }
          if (isLikelyBinaryBuffer(buf)) {
            artifactBlocks.push(
              `\n\n--- Referenced Session Artifact: ${art.filename} (binary file, ${stat.size} bytes; binary content omitted) ---`,
            );
            continue;
          }
          const rawText = buf.toString("utf-8");
          const suffix =
            stat.size > MAX_MENTION_ARTIFACT_BYTES
              ? `\n... [truncated at 128 KB; use read_file for remaining lines]`
              : "";
          const lang = art.language || path.extname(art.filename).replace(".", "") || "text";
          artifactBlocks.push(
            `\n\n--- Referenced Session Artifact: ${art.filename} ---\n\`\`\`${lang}\n${rawText}${suffix}\n\`\`\``,
          );
        } catch { }
      }
      if (artifactBlocks.length > 0) {
        const combined = artifactBlocks.join("");
        if (typeof msg.content === "string") {
          msg.content += combined;
        } else if (Array.isArray(msg.content)) {
          msg.content.push({ type: "text", text: combined });
        }
      }
    }

    if (mentionedWorkspaceFiles.length > 0) {
      const wsBlocks = mentionedWorkspaceFiles.map(
        (w) => `\n\n--- Referenced Workspace File: ${w.relPath} ---\n\`\`\`${w.lang}\n${w.content}\n\`\`\``,
      );
      const combined = wsBlocks.join("");
      if (typeof msg.content === "string") {
        msg.content += combined;
      } else if (Array.isArray(msg.content)) {
        msg.content.push({ type: "text", text: combined });
      }
    }
  }
}

export async function assembleChatSystemPromptsAndTools(opts: {
  model: string;
  messages: any[];
  temperature?: number | null;
  injectedTools?: SlashToolSelection[] | null;
  conversationId: string;
  assistantMessageId: string;
  originalUserContent: string;
  initialAssistantContent: string;
  attachmentIds?: string[] | null;
  isContinue: boolean;
  toolsEnabled: boolean;
  convMemoryEnabled: boolean | null;
  convSystemPromptOverride: string | null;
  convSamplingOverrides: ConversationSummaryOverrides | null;
  settingRow: ModelSettingRow | undefined;
  effectiveWorkspace: EffectiveWorkspaceInfo;
  mcpTools: McpToolDefinition[];
  activeSkills: any[];
  builtInTools: any[];
  slashHasInjections: boolean;
  extractPrefixTokens: (text: string, prefix: "/" | "@") => string[];
  abortSignal: AbortSignal;
  turnSubagentStats: Map<string, SubagentRunStats>;
  artifactFilenamesThisTurn: Set<string>;
  broadcastChunk: (sseChunk: string) => void;
}) {
  const {
    model,
    messages,
    temperature,
    injectedTools,
    conversationId,
    assistantMessageId,
    originalUserContent,
    initialAssistantContent,
    attachmentIds,
    isContinue,
    toolsEnabled,
    convMemoryEnabled,
    convSystemPromptOverride,
    convSamplingOverrides,
    settingRow,
    effectiveWorkspace,
    mcpTools,
    activeSkills,
    builtInTools,
    slashHasInjections,
    extractPrefixTokens,
    abortSignal,
    turnSubagentStats,
    artifactFilenamesThisTurn,
    broadcastChunk,
  } = opts;

  let outgoingMessages = reconstructToolCalls([...messages]);

  if (
    isContinue &&
    outgoingMessages.length > 0 &&
    outgoingMessages[outgoingMessages.length - 1].role === "assistant"
  ) {
    outgoingMessages[outgoingMessages.length - 1].content = initialAssistantContent;
  }

  const globalSettingsRow = db
    .prepare(
      "SELECT ctx_overflow_behavior, reasoning_injection_mode, network_tools_enabled, disabled_builtin_tools, memory_enabled, cross_chat_recall_enabled, cross_chat_include_archived, subagents_enabled, subagent_max_concurrent, subagent_max_tool_rounds, subagent_timeout_sec, subagent_allowed_models, subagent_default_model, subagent_allow_mcp, loop_detection_enabled, loop_detection_sensitivity FROM global_settings WHERE id = 'default'",
    )
    .get() as any;

  const defaultReasoningMode = globalSettingsRow?.reasoning_injection_mode || "all";
  const effectiveReasoningMode = settingRow?.reasoning_injection_mode || defaultReasoningMode;
  const globalMemoryEnabled =
    globalSettingsRow?.memory_enabled !== undefined ? Boolean(globalSettingsRow.memory_enabled) : true;
  const effectiveMemoryEnabled = convMemoryEnabled !== null ? convMemoryEnabled : globalMemoryEnabled;
  const crossChatRecallEnabled =
    globalSettingsRow?.cross_chat_recall_enabled !== undefined
      ? Boolean(globalSettingsRow.cross_chat_recall_enabled)
      : true;
  const crossChatIncludeArchived = Boolean(globalSettingsRow?.cross_chat_include_archived);
  const disabledBuiltInSet = new Set<string>();
  if (globalSettingsRow?.disabled_builtin_tools) {
    try {
      const parsed = JSON.parse(globalSettingsRow.disabled_builtin_tools);
      if (Array.isArray(parsed)) {
        for (const item of parsed) disabledBuiltInSet.add(String(item));
      }
    } catch { }
  }
  let subagentAllowedModels: string[] = [];
  if (globalSettingsRow?.subagent_allowed_models) {
    try {
      const parsed = JSON.parse(globalSettingsRow.subagent_allowed_models);
      if (Array.isArray(parsed)) {
        subagentAllowedModels = parsed.map((m: any) => String(m).trim()).filter(Boolean);
      }
    } catch { }
  }
  const loopDetectionEnabled =
    globalSettingsRow?.loop_detection_enabled !== undefined
      ? Boolean(globalSettingsRow.loop_detection_enabled)
      : true;
  const loopDetectionSensitivity: "relaxed" | "balanced" | "strict" =
    globalSettingsRow?.loop_detection_sensitivity === "strict" ||
    globalSettingsRow?.loop_detection_sensitivity === "relaxed"
      ? globalSettingsRow.loop_detection_sensitivity
      : "balanced";

  const { MAIN_MODEL_MAX_TOOL_ROUNDS } = await import("../../types.js");
  const subagentSettings = {
    enabled: Boolean(globalSettingsRow?.subagents_enabled) && !disabledBuiltInSet.has("spawn_subagent"),
    maxConcurrent: Math.max(1, Math.min(5, Number(globalSettingsRow?.subagent_max_concurrent ?? 2) || 2)),
    maxToolRounds: Math.max(
      5,
      Math.min(MAIN_MODEL_MAX_TOOL_ROUNDS, Number(globalSettingsRow?.subagent_max_tool_rounds ?? 60) || 60),
    ),
    timeoutSec: Math.max(0, Math.min(86400, Number(globalSettingsRow?.subagent_timeout_sec ?? 0) || 0)),
    allowedModels: subagentAllowedModels,
    defaultModel:
      typeof globalSettingsRow?.subagent_default_model === "string" &&
      globalSettingsRow.subagent_default_model.trim()
        ? globalSettingsRow.subagent_default_model.trim()
        : null,
    allowMcp:
      globalSettingsRow?.subagent_allow_mcp !== undefined
        ? Boolean(globalSettingsRow.subagent_allow_mcp)
        : true,
    loopDetectionEnabled,
    loopDetectionSensitivity,
  };

  const { filterReasoningContent } = await import("../../services/contextWindow.js");
  outgoingMessages = filterReasoningContent(outgoingMessages, effectiveReasoningMode as any);

  const effectiveSystemPrompt = [settingRow?.system_prompt, convSystemPromptOverride]
    .filter((p) => typeof p === "string" && p.trim().length > 0)
    .join("\n\n");

  if (effectiveSystemPrompt) {
    if (outgoingMessages.length > 0 && outgoingMessages[0].role === "system") {
      outgoingMessages[0] = { ...outgoingMessages[0], content: effectiveSystemPrompt };
    } else {
      outgoingMessages.unshift({ role: "system", content: effectiveSystemPrompt });
    }
  }

  function appendSystemBlock(block: string) {
    if (!block.trim()) return;
    if (outgoingMessages.length > 0 && outgoingMessages[0].role === "system") {
      outgoingMessages[0] = {
        ...outgoingMessages[0],
        content: outgoingMessages[0].content + "\n\n" + block,
      };
    } else {
      outgoingMessages.unshift({ role: "system", content: block });
    }
  }

  if (toolsEnabled || slashHasInjections) {
    const hasAttachedWorkspace = Boolean(effectiveWorkspace.path);
    const hasWritableWorkspace = Boolean(effectiveWorkspace.path && effectiveWorkspace.writeEnabled);
    appendSystemBlock(buildToolUseGuidance({ hasAttachedWorkspace, hasWritableWorkspace }));
  }

  // Inject conversation scratchpad and top relevant persistent user memories into the system prompt
  if (toolsEnabled || builtInTools.some((t) => t.category === "memory")) {
    const { getScratchpadEntries, searchMemories } = await import("../../services/memory.js");
    const memoryGuideLines: string[] = [];
    if (effectiveMemoryEnabled) {
      memoryGuideLines.push(
        `- Persistent memory (\`memory_set\`, \`memory_search\`, \`memory_update\`, \`memory_delete\`): proactively save durable user preferences, facts, or standing project context when the user shares or asks to remember them, and search memory when prior user context may apply.`,
      );
    }
    if (crossChatRecallEnabled) {
      memoryGuideLines.push(
        `- Past conversations (\`chat_history_search\`): search earlier chats whenever the user refers to prior discussions or decisions.`,
      );
    }
    memoryGuideLines.push(
      `- Conversation scratchpad (\`scratchpad_set\`, \`scratchpad_get\`, \`scratchpad_update\`, \`scratchpad_delete\`): use for temporary working notes or intermediate variables in this chat.`,
    );
    memoryGuideLines.push(
      `- Implementation plan (\`write_implementation_plan\`, \`read_implementation_plan\`): for complex or multi-file tasks, write a clear Markdown implementation plan (saved as 'implementation_plan.md' in Artifacts without cluttering the project workspace).`,
    );
    memoryGuideLines.push(
      `- Live task checklist (\`checklist_set\`, \`checklist_update\`, \`checklist_get\`): for multi-step tasks, create a structured checklist with \`checklist_set\` and update item statuses (\`in_progress\`, \`completed\`, \`skipped\`) repeatedly during the turn via \`checklist_update\` so both you and the user can track progress in real time.`,
    );
    const memoryBlocks: string[] = [`MEMORY, PLANNING & CHECKLIST:\n${memoryGuideLines.join("\n")}`];

    const currentChecklist = getConversationChecklist(conversationId);
    if (currentChecklist && currentChecklist.items.length > 0) {
      memoryBlocks.push(
        `CURRENT TASK CHECKLIST (update progress via checklist_update):\n${formatChecklistMarkdown(currentChecklist)}`,
      );
    }

    const existingPlan = db
      .prepare<[string], { title: string; updated_at: number }>(
        "SELECT title, updated_at FROM artifacts WHERE conversation_id = ? AND filename = 'implementation_plan.md'",
      )
      .get(conversationId);
    if (existingPlan) {
      memoryBlocks.push(
        `IMPLEMENTATION PLAN: An implementation plan ('${existingPlan.title}') exists for this chat. Call read_implementation_plan to review it or write_implementation_plan to update it.`,
      );
    }

    const scratchEntries = getScratchpadEntries(conversationId);
    if (scratchEntries.length > 0) {
      const formattedScratch = scratchEntries.map((e) => `[${e.key}]: ${e.content}`).join("\n");
      memoryBlocks.push(
        `CONVERSATION SCRATCHPAD (current notes for this chat; manage via scratchpad_set / scratchpad_update / scratchpad_delete):\n${formattedScratch}`,
      );
    }

    if (effectiveMemoryEnabled && originalUserContent.trim()) {
      try {
        const relevantMemories = await searchMemories(originalUserContent, 5, true, abortSignal);
        if (relevantMemories.length > 0) {
          const formattedMems = relevantMemories
            .map((m) => `- (${m.category}, id=${m.id}): ${m.content}`)
            .join("\n");
          memoryBlocks.push(
            `RELEVANT PERSISTENT USER MEMORIES (manage via memory_set / memory_update / memory_delete / memory_search):\n${formattedMems}`,
          );
        }
      } catch { }
    }

    appendSystemBlock(memoryBlocks.join("\n\n"));
  }

  // Inject skill instructions into the context if any skills are active.
  if (activeSkills.length > 0) {
    const { getSkillFiles, getSkillScripts } = await import("../../services/skills.js");

    const skillsBlock = activeSkills
      .map((s) => `### Skill: ${s.name}\n${s.description}\n\nInstructions:\n${s.instructions}`)
      .join("\n\n---\n\n");

    let skillFilesInstructions = "";
    const activeSkillsWithFiles = activeSkills.filter((s) => getSkillFiles(s.dirPath).length > 0);
    if (activeSkillsWithFiles.length > 0) {
      const filesBlock = activeSkillsWithFiles
        .map((s) => {
          const files = getSkillFiles(s.dirPath)
            .map((f) => `- ${f}`)
            .join("\n");
          return `Skill Name: "${s.name}" companion files:\n${files}`;
        })
        .join("\n\n");

      skillFilesInstructions =
        `\n\nAVAILABLE SKILL FILES:\n` +
        `If a skill references companion files (such as \`references/*.md\`, templates, examples, or scripts), call the \`read_skill_file\` tool natively with:\n` +
        `- skill_name: "${activeSkillsWithFiles[0].name}"\n` +
        `- path: Relative path listed below (e.g., "${getSkillFiles(activeSkillsWithFiles[0].dirPath)[0]}")\n\n` +
        `${filesBlock}`;
    }

    let scriptInstructions = "";
    const activeSkillsWithScripts = activeSkills.filter((s) => getSkillScripts(s.dirPath).length > 0);
    if (activeSkillsWithScripts.length > 0) {
      const scriptsBlock = activeSkillsWithScripts
        .map((s) => {
          const scripts = getSkillScripts(s.dirPath)
            .map((script) => `- ${script}`)
            .join("\n");
          return `Skill Name: "${s.name}" (ID: "${s.id}") has scripts:\n${scripts}`;
        })
        .join("\n\n");

      scriptInstructions =
        `\n\nAVAILABLE SKILL SCRIPTS:\n` +
        `If a skill instruction directs you to run a script (such as \`scripts/init-artifact.sh <project-name>\` or \`scripts/bundle-artifact.sh\`), you MUST call the \`execute_skill_script\` tool function with:\n` +
        `- skill_name: The name of the skill (e.g., "${activeSkillsWithScripts[0].name}")\n` +
        `- script_name: The script filename (e.g., "${getSkillScripts(activeSkillsWithScripts[0].dirPath)[0]}")\n` +
        `- cwd: (Optional) Subdirectory to run the script in, relative to the workspace root. Useful for running scripts inside generated projects.\n` +
        `- args: Array of string arguments (e.g., ["my-project"])\n\n` +
        `DO NOT output text commands or XML tags like "<execute_skill_script />". Call the tool function natively.\n\n${scriptsBlock}`;
    }

    const skillContent =
      `ACTIVE SKILLS -- apply these instructions directly in your response.\n` +
      `CRITICAL INSTRUCTION: Skills themselves are procedural references, NOT tools or function calls. ` +
      `DO NOT attempt to call them. Follow their instructions and incorporate the behavior directly into your output.` +
      skillFilesInstructions +
      scriptInstructions +
      `\n\n` +
      skillsBlock;

    appendSystemBlock(skillContent);

    // Anchor the model to the actual user request by inserting a reminder system message
    // immediately before the first user message.
    const truncatedRequest =
      originalUserContent.length > 500
        ? originalUserContent.substring(0, 500) + "... [truncated]"
        : originalUserContent;
    const firstUserIdx = outgoingMessages.findIndex((m) => m.role === "user");
    if (firstUserIdx !== -1) {
      outgoingMessages.splice(firstUserIdx, 0, {
        role: "system",
        _isSkillAnchorReminder: true,
        content: `Reminder: the user's actual request for this turn is: "${truncatedRequest}". Apply the skill instructions above to address this request directly.`,
      });
    }
  }

  const { builtInToolRegistry } = await import("../../services/builtinTools/index.js");

  const hasWritableWorkspace = Boolean(effectiveWorkspace.path && effectiveWorkspace.writeEnabled);

  if (!hasWritableWorkspace && (toolsEnabled || builtInTools.some((t) => t.category === "artifact"))) {
    const artifactGuidance =
      `ARTIFACT & CHAT FILE TOOLS${effectiveWorkspace.path ? " (chat-only sandbox, separate from the read-only local project workspace)" : ""}:\n` +
      `- When generating HTML web pages, SVG graphics, scripts, or standalone markdown documents as chat artifacts, call \`create_artifact\` (once per artifact) instead of printing raw standalone HTML or SVG inside markdown code blocks unless explicitly requested.\n` +
      `- CRITICAL: In your visible text response, you MUST include \`[artifact: filename]\` where the newly created artifact card should appear (example: "Here is the chart:\\n[artifact: chart.svg]").\n` +
      `- To open and display an artifact in the side panel for the user, call \`present_artifact\` (creating or editing a file does not automatically open the panel).\n` +
      `- To inspect chat artifacts or user-uploaded attachments, use \`list_files\`, \`read_file\`, and \`find_in_file\`. To update an existing chat artifact, use \`edit_file\` (matching raw content only; NEVER include \`N | \` line-number prefixes from \`read_file\`) or \`write_file\`.`;

    appendSystemBlock(artifactGuidance);
  }

  if (effectiveWorkspace.path && (toolsEnabled || builtInTools.some((t) => t.category === "workspace"))) {
    appendSystemBlock(
      buildWorkspacePromptBlock({
        workspacePath: effectiveWorkspace.path,
        writeEnabled: effectiveWorkspace.writeEnabled,
        approvalMode: effectiveWorkspace.approvalMode,
        source: effectiveWorkspace.source,
      }),
    );
  }

  if (toolsEnabled && subagentSettings.enabled) {
    appendSystemBlock(
      buildParentSubagentGuidance({
        allowedModels: subagentSettings.allowedModels,
        maxConcurrent: subagentSettings.maxConcurrent,
        hasWritableWorkspace,
      }),
    );
  }

  // Resolve reusable slash prompt templates (/review, /tests, /explain, etc.) referenced in the user turn
  if (!isContinue && originalUserContent) {
    const slashTokens = extractPrefixTokens(originalUserContent, "/").map((t) => t.toLowerCase());
    const explicitTemplateIds = new Set(
      (Array.isArray(injectedTools) ? injectedTools : [])
        .filter((sel) => sel && sel.kind === "prompt_template")
        .map((sel) => sel.id),
    );
    if (slashTokens.length > 0 || explicitTemplateIds.size > 0) {
      const allTemplates = getAllPromptTemplates();
      const matchedTemplates = allTemplates.filter(
        (tpl) => slashTokens.includes(tpl.name.toLowerCase()) || explicitTemplateIds.has(tpl.id),
      );
      if (matchedTemplates.length > 0) {
        const tplBlocks = matchedTemplates
          .map((tpl) => `### /${tpl.name}${tpl.description ? ` (${tpl.description})` : ""}\n${tpl.content}`)
          .join("\n\n");
        appendSystemBlock(
          `ACTIVE PROMPT TEMPLATES -- apply these slash template instructions to the user's request:\n${tplBlocks}`,
        );
      }
    }
  }

  let finalTemperature = settingRow?.temperature ?? temperature ?? undefined;

  await hydrateUserMessageAttachmentsAndMentions({
    outgoingMessages,
    conversationId,
    originalUserContent,
    attachmentIds,
    effectiveWorkspace,
    extractPrefixTokens,
  });

  // Build extraParams including MCP and built-in tools in OpenAI tool format
  const extraParams: Record<string, any> = {};
  if (settingRow) {
    if (settingRow.seed !== null && settingRow.seed !== undefined) extraParams.seed = settingRow.seed;
    if (settingRow.max_tokens !== null && settingRow.max_tokens !== undefined) extraParams.max_tokens = settingRow.max_tokens;
    if (settingRow.top_k !== null && settingRow.top_k !== undefined) extraParams.top_k = settingRow.top_k;
    if (settingRow.top_p !== null && settingRow.top_p !== undefined) extraParams.top_p = settingRow.top_p;
    if (settingRow.min_p !== null && settingRow.min_p !== undefined) extraParams.min_p = settingRow.min_p;
    if (settingRow.presence_penalty !== null && settingRow.presence_penalty !== undefined) extraParams.presence_penalty = settingRow.presence_penalty;
    if (settingRow.frequency_penalty !== null && settingRow.frequency_penalty !== undefined) extraParams.frequency_penalty = settingRow.frequency_penalty;
    if (settingRow.repeat_penalty !== null && settingRow.repeat_penalty !== undefined) extraParams.repeat_penalty = settingRow.repeat_penalty;
    if (settingRow.reasoning_effort) extraParams.reasoning_effort = settingRow.reasoning_effort;
    if (settingRow.ctx_length !== null && settingRow.ctx_length !== undefined) {
      extraParams.num_ctx = settingRow.ctx_length;
    }
  }

  if (convSamplingOverrides) {
    if (convSamplingOverrides.maxTokens !== null && convSamplingOverrides.maxTokens !== undefined) {
      extraParams.max_tokens = convSamplingOverrides.maxTokens;
    }
    if (convSamplingOverrides.reasoningEffort) {
      extraParams.reasoning_effort = convSamplingOverrides.reasoningEffort;
    }
    if (convSamplingOverrides.temperature !== null && convSamplingOverrides.temperature !== undefined) {
      finalTemperature = convSamplingOverrides.temperature;
    }
  }

  let toolDefinitions: any[] = [];
  if (mcpTools.length > 0) {
    toolDefinitions.push(...mcpToolsToOpenAIFormat(mcpTools));
  }

  let turnWriteApproved = false;

  const convFolderRow = db
    .prepare<[string], { id: string; name: string }>(
      `SELECT f.id, f.name
       FROM conversations c
       JOIN folders f ON f.id = c.folder_id
       WHERE c.id = ?`,
    )
    .get(conversationId);

  const modelCapabilities = {
    image: Boolean(settingRow?.can_image),
    audio: Boolean(settingRow?.can_audio),
    video: Boolean(settingRow?.can_video),
  };

  const builtInCtx: BuiltInToolContext = {
    conversationId,
    folderId: convFolderRow?.id ?? null,
    folderName: convFolderRow?.name ?? null,
    activeSkillIds: activeSkills.map((s) => s.id),
    activeSkills,
    abortSignal,
    uploadsDir: path.join(DATA_DIR, "uploads"),
    memoryEnabled: effectiveMemoryEnabled,
    crossChatRecallEnabled,
    crossChatIncludeArchived,
    workspacePath: effectiveWorkspace.path,
    workspaceWriteEnabled: effectiveWorkspace.writeEnabled,
    workspaceApprovalMode: effectiveWorkspace.approvalMode,
    autoApproveCommands: effectiveWorkspace.approvalMode === "never",
    networkToolsEnabled: Boolean(globalSettingsRow?.network_tools_enabled),
    modelCapabilities,
    subagentsEnabled: subagentSettings.enabled,
    subagentAllowedModels: subagentSettings.allowedModels,
    spawnSubagent: (spawnArgs: SpawnSubagentArgs) =>
      subagentManager
        .spawn(spawnArgs, {
          conversationId,
          parentMessageId: assistantMessageId,
          parentModel: model,
          folderId: convFolderRow?.id ?? null,
          folderName: convFolderRow?.name ?? null,
          uploadsDir: path.join(DATA_DIR, "uploads"),
          memoryEnabled: effectiveMemoryEnabled,
          crossChatRecallEnabled,
          crossChatIncludeArchived,
          networkToolsEnabled: Boolean(globalSettingsRow?.network_tools_enabled),
          disabledBuiltInTools: Array.from(disabledBuiltInSet),
          workspacePath: effectiveWorkspace.path,
          workspaceWriteEnabled: effectiveWorkspace.writeEnabled,
          workspaceApprovalMode: effectiveWorkspace.approvalMode,
          workspaceSource: effectiveWorkspace.source,
          mcpTools,
          activeSkills,
          overflowBehavior:
            settingRow?.ctx_overflow_behavior ||
            globalSettingsRow?.ctx_overflow_behavior ||
            "truncate_middle",
          samplingOverrides: convSamplingOverrides,
          parentAbortSignal: abortSignal,
          settings: subagentSettings,
          onParentEvent: (type: string, payload: Record<string, any>) => {
            if (type === "subagent_finished" && payload?.runId && payload?.stats) {
              turnSubagentStats.set(String(payload.runId), payload.stats);
            }
            broadcastChunk(JSON.stringify({ type, ...payload }));
          },
        })
        .then((subRes) => {
          if (subRes?.runId && subRes?.stats) {
            turnSubagentStats.set(subRes.runId, subRes.stats);
          }
          return subRes;
        }),
    isTurnWriteApproved: () => turnWriteApproved,
    markTurnWriteApproved: () => {
      turnWriteApproved = true;
    },
    emitEvent: (type: string, payload: Record<string, any>) => {
      if (
        (type === "artifact_created" || type === "artifact_updated") &&
        payload.includeCard === true &&
        typeof payload.filename === "string"
      ) {
        artifactFilenamesThisTurn.add(payload.filename);
      }
      broadcastChunk(JSON.stringify({ type, ...payload }));
    },
  };

  const availableBuiltInTools =
    toolsEnabled || slashHasInjections
      ? builtInTools.filter((t) => (t.isAvailable ? t.isAvailable(builtInCtx) : true))
      : [];

  if (activeSkills.length > 0) {
    for (const skillToolName of ["read_skill_file", "execute_skill_script"]) {
      const skillTool = builtInToolRegistry.getTool(skillToolName);
      if (
        skillTool &&
        !disabledBuiltInSet.has(skillTool.name) &&
        (!skillTool.isAvailable || skillTool.isAvailable(builtInCtx)) &&
        !availableBuiltInTools.some((t) => t.name.trim() === skillTool.name.trim())
      ) {
        availableBuiltInTools.push(skillTool);
      }
    }
  }

  if (toolsEnabled) {
    // Force-include any available non-disabled artifact tools the router might have dropped
    const artifactTools = builtInToolRegistry
      .getAllTools()
      .filter(
        (t) =>
          t.category === "artifact" &&
          !disabledBuiltInSet.has(t.name) &&
          (!t.isAvailable || t.isAvailable(builtInCtx)),
      );
    for (const tool of artifactTools) {
      if (!availableBuiltInTools.some((t) => t.name.trim() === tool.name.trim())) {
        availableBuiltInTools.push(tool);
      }
    }

    // When a workspace is attached, ensure available non-disabled workspace tools are always exposed
    if (effectiveWorkspace.path) {
      const workspaceTools = builtInToolRegistry
        .getAllTools()
        .filter(
          (t) =>
            t.category === "workspace" &&
            !disabledBuiltInSet.has(t.name) &&
            (!t.isAvailable || t.isAvailable(builtInCtx)),
        );
      for (const tool of workspaceTools) {
        if (!availableBuiltInTools.some((t) => t.name.trim() === tool.name.trim())) {
          availableBuiltInTools.push(tool);
        }
      }
    }

    // When subagents are enabled, ensure spawn_subagent is always exposed even if tool router omitted it
    if (subagentSettings.enabled) {
      const spawnTool = builtInToolRegistry.getTool("spawn_subagent");
      if (
        spawnTool &&
        (!spawnTool.isAvailable || spawnTool.isAvailable(builtInCtx)) &&
        !availableBuiltInTools.some((t) => t.name.trim() === spawnTool.name.trim())
      ) {
        availableBuiltInTools.push(spawnTool);
      }
    }
  }

  for (const bTool of availableBuiltInTools) {
    const params = typeof bTool.parameters === "function" ? bTool.parameters(builtInCtx) : bTool.parameters;
    const desc = bTool.getDescription ? bTool.getDescription(builtInCtx) : bTool.description;
    toolDefinitions.push({
      type: "function",
      function: {
        name: bTool.name.trim(),
        description: desc.trim(),
        parameters: params,
      },
    });
  }

  if (toolDefinitions.length > 0) {
    const seen = new Set<string>();
    toolDefinitions = toolDefinitions.filter((t) => {
      const name = t?.function?.name;
      if (!name || seen.has(name)) return false;
      seen.add(name);
      return true;
    });
    extraParams.tools = toolDefinitions;
  }

  const defaultBehavior = globalSettingsRow?.ctx_overflow_behavior || "truncate_middle";
  const effectiveOverflowBehavior = settingRow?.ctx_overflow_behavior || defaultBehavior;
  const completionReserve = settingRow?.max_tokens ?? 2048;

  return {
    outgoingMessages,
    extraParams,
    finalTemperature,
    toolDefinitions,
    builtInCtx,
    builtInToolRegistry,
    subagentSettings,
    effectiveOverflowBehavior,
    completionReserve,
    loopDetectionEnabled,
    loopDetectionSensitivity,
  };
}

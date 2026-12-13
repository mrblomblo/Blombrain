import type { CtxOverflowBehavior, ReasoningInjectionMode } from "../types.js";
import { builtInToolRegistry } from "./builtinTools/index.js";

export interface TokenEstimateBreakdown {
  messagesTokens: number;
  toolSchemasTokens: number;
  systemTokens: number;
  totalTokens: number;
  promptBudget: number;
  contextLimit: number;
}

export type MessageGroupKind = "system" | "first_user_anchor" | "turn" | "tool_round";

export interface MessageGroup {
  id: string;
  kind: MessageGroupKind;
  messages: any[];
  estimatedTokens: number;
  protected: boolean;
}

export interface ContextTrimResult {
  messages: any[];
  trimmed: boolean;
  action: "proceed" | "stop" | "impossible_fit";
  breakdown: TokenEstimateBreakdown;
  droppedMessageCount: number;
  droppedGroupCount: number;
  reason?: string;
  toolDefinitions: any[];
  prunedToolCount: number;
}

export interface ApplyContextOverflowPolicyOptions {
  messages: any[];
  toolDefinitions?: any[];
  contextLimit: number | null | undefined;
  completionReserve?: number | null;
  safetyReserve?: number | null;
  behavior?: CtxOverflowBehavior | null;
  forcedToolNames?: string[];
  /** When true, head+tail truncates oversized protected messages instead of returning impossible_fit. */
  allowHardTruncate?: boolean;
}

/**
 * Conservative token estimator for strings, multimodal content arrays,
 * tool calls, and tool schemas.
 */
export function estimateTokens(content: any): number {
  if (!content) return 0;

  if (typeof content === "string") {
    return Math.ceil(content.length / 4) + 4;
  }

  if (Array.isArray(content)) {
    let tokens = 4;
    for (const item of content) {
      if (typeof item === "string") {
        tokens += Math.ceil(item.length / 4);
      } else if (item && typeof item === "object") {
        if (item.type === "image_url" || item.image_url) {
          const url = item.image_url?.url ?? "";
          if (url.startsWith("data:image/")) {
            tokens += 510; // midpoint of typical 1-2 tile case
          } else if (url.startsWith("data:video/")) {
            tokens += Math.min(4096, Math.max(1024, Math.ceil(url.length / 1024)));
          } else {
            tokens += 765; // unknown remote; assume 3 tiles
          }
        } else if (item.type === "video_url" || item.video_url) {
          const url = typeof item.video_url === "string" ? item.video_url : (item.video_url?.url ?? "");
          tokens += url.startsWith("data:")
            ? Math.min(4096, Math.max(1024, Math.ceil(url.length / 1024)))
            : 2048;
        } else if (item.type === "input_audio" || item.input_audio) {
          const dataLen = typeof item.input_audio?.data === "string" ? item.input_audio.data.length : 0;
          tokens += Math.min(4096, Math.max(256, Math.ceil(dataLen / 512)));
        } else if (item.type === "text" && typeof item.text === "string") {
          tokens += Math.ceil(item.text.length / 4);
        } else {
          tokens += Math.ceil(JSON.stringify(item).length / 4);
        }
      }
    }
    return tokens;
  }

  if (typeof content === "object") {
    return Math.ceil(JSON.stringify(content).length / 4) + 4;
  }

  return 4;
}

/**
 * Estimates tokens for an array of message objects, accounting for role overhead,
 * tool_calls attributes, and attachments.
 */
export function estimateMessagesTokens(messages: any[]): number {
  let total = 0;
  for (const m of messages) {
    total += 4; // Header & role framing overhead
    if (m.role) total += Math.ceil(m.role.length / 4);
    total += estimateTokens(m.content);
    if (m.tool_calls) total += estimateTokens(m.tool_calls);
    if (m.tool_call_id) total += Math.ceil(m.tool_call_id.length / 4) + 2;
    if (m.name) total += Math.ceil(m.name.length / 4) + 2;
  }
  return total;
}

/**
 * Estimates tokens required for tool schema definitions (MCP tools, skill scripts, etc.).
 */
export function estimateToolDefinitionsTokens(toolDefinitions?: any[]): number {
  if (!toolDefinitions || toolDefinitions.length === 0) return 0;
  return Math.ceil(JSON.stringify(toolDefinitions).length / 3) + 16;
}

export const SKILL_ANCHOR_REMINDER_PREFIX = "Reminder:";

function isAnchorReminderMessage(msg: any): boolean {
  if (!msg || msg.role !== "system") return false;
  if (msg._isSkillAnchorReminder) return true;
  return typeof msg.content === "string" && msg.content.startsWith(SKILL_ANCHOR_REMINDER_PREFIX);
}

/**
 * Partitions a list of messages into atomic MessageGroups.
 * Ensures tool-call chains (assistant tool_calls + matching tool results + continuations)
 * and injected system reminders preceding first user requests are kept intact.
 */
export function partitionMessageGroups(messages: any[]): MessageGroup[] {
  if (messages.length === 0) return [];

  const groups: MessageGroup[] = [];
  let i = 0;

  // 1. Extract leading system messages (and skill instructions)
  const systemMsgs: any[] = [];
  while (i < messages.length && messages[i].role === "system") {
    // Stop if this system message is a reminder right before the first user message
    const nextMsg = messages[i + 1];
    if (nextMsg && nextMsg.role === "user" && isAnchorReminderMessage(messages[i])) {
      break;
    }
    systemMsgs.push(messages[i]);
    i++;
  }

  if (systemMsgs.length > 0) {
    groups.push({
      id: `group_system_${groups.length}`,
      kind: "system",
      messages: systemMsgs,
      estimatedTokens: estimateMessagesTokens(systemMsgs),
      protected: true,
    });
  }

  // 2. Identify first user anchor (including any immediately preceding system reminder)
  let foundFirstUser = false;
  while (i < messages.length) {
    const current = messages[i];

    // Check if system reminder + first user message
    if (
      !foundFirstUser &&
      isAnchorReminderMessage(current) &&
      i + 1 < messages.length &&
      messages[i + 1].role === "user"
    ) {
      const anchorMsgs = [current, messages[i + 1]];
      i += 2;
      foundFirstUser = true;
      groups.push({
        id: `group_first_user_${groups.length}`,
        kind: "first_user_anchor",
        messages: anchorMsgs,
        estimatedTokens: estimateMessagesTokens(anchorMsgs),
        protected: false, // Can be trimmed if truncate_middle falls back or rolling is used
      });
      continue;
    }

    if (!foundFirstUser && current.role === "user") {
      const anchorMsgs = [current];
      i++;
      foundFirstUser = true;
      groups.push({
        id: `group_first_user_${groups.length}`,
        kind: "first_user_anchor",
        messages: anchorMsgs,
        estimatedTokens: estimateMessagesTokens(anchorMsgs),
        protected: false,
      });
      continue;
    }

    // 3. Tool round lookahead grouping
    // Keep each individual (assistant tool_calls + matching tool results + ephemeral media + optional
    // non-tool assistant continuation) as its OWN atomic tool_round group so multi-round agentic turns
    // can compact/drop earlier rounds cleanly instead of locking the entire turn into one giant group.
    if (
      current.role === "assistant" &&
      Array.isArray(current.tool_calls) &&
      current.tool_calls.length > 0
    ) {
      const roundMsgs: any[] = [current];
      i++;

      // Consume all tool results and immediately following ephemeral media messages for THIS round
      while (
        i < messages.length &&
        (messages[i].role === "tool" || Boolean(messages[i]._ephemeralToolMedia))
      ) {
        roundMsgs.push(messages[i]);
        i++;
      }

      // If immediately followed by a plain assistant continuation (no tool_calls), include it in this round
      if (
        i < messages.length &&
        messages[i].role === "assistant" &&
        (!Array.isArray(messages[i].tool_calls) || messages[i].tool_calls.length === 0)
      ) {
        roundMsgs.push(messages[i]);
        i++;
      }

      groups.push({
        id: `group_tool_round_${groups.length}`,
        kind: "tool_round",
        messages: roundMsgs,
        estimatedTokens: estimateMessagesTokens(roundMsgs),
        protected: false,
      });
      continue;
    }

    // 4. Standard turn (user message or user + assistant pair)
    const turnMsgs: any[] = [current];
    i++;
    if (i < messages.length && messages[i].role === "assistant") {
      // If assistant has tool calls, let the next loop iteration handle it as a tool round
      if (!Array.isArray(messages[i].tool_calls) || messages[i].tool_calls.length === 0) {
        turnMsgs.push(messages[i]);
        i++;
      }
    }

    groups.push({
      id: `group_turn_${groups.length}`,
      kind: "turn",
      messages: turnMsgs,
      estimatedTokens: estimateMessagesTokens(turnMsgs),
      protected: false,
    });
  }

  // Always mark the very last group as protected so the prompt ends cleanly with the current query/turn
  if (groups.length > 0) {
    const lastGroup = groups[groups.length - 1];
    if (lastGroup.kind !== "system") {
      lastGroup.protected = true;
    }
  }

  return groups;
}

export interface PruneToolDefinitionsResult {
  toolDefinitions: any[];
  toolSchemasTokens: number;
  prunedCount: number;
}

export function pruneToolDefinitionsToFit(
  toolDefinitions: any[],
  availableTokens: number,
  forcedToolNames: string[] = []
): PruneToolDefinitionsResult {
  if (!toolDefinitions || toolDefinitions.length === 0) {
    return { toolDefinitions: [], toolSchemasTokens: 0, prunedCount: 0 };
  }

  const isForced = (t: any) => forcedToolNames.includes(t?.function?.name);
  const isBuiltIn = (t: any) =>
    t?._source === "builtin" ||
    (t?.function?.name && !!builtInToolRegistry.getTool(t.function.name));

  const builtins = toolDefinitions.filter((t) => isBuiltIn(t) && !isForced(t));
  const mcpTools = toolDefinitions.filter((t) => !isBuiltIn(t) && !isForced(t));
  const forcedTools = toolDefinitions.filter(isForced);

  // Order in which candidates get dropped: built-ins first, then MCP tools,
  // forced tools last (only if nothing else is left to cut).
  const removalOrder = [...builtins, ...mcpTools, ...forcedTools];

  const kept = new Set(toolDefinitions);
  let prunedCount = 0;
  let currentTokens = estimateToolDefinitionsTokens(Array.from(kept));

  for (const tool of removalOrder) {
    if (currentTokens <= availableTokens) break;
    if (kept.has(tool)) {
      kept.delete(tool);
      prunedCount++;
      currentTokens = estimateToolDefinitionsTokens(Array.from(kept));
    }
  }

  return {
    toolDefinitions: toolDefinitions.filter((t) => kept.has(t)),
    toolSchemasTokens: currentTokens,
    prunedCount,
  };
}

export interface CompactStaleToolOutputsResult {
  messages: any[];
  compactedCount: number;
  savedTokens: number;
}

/**
 * Layer 1 compaction: replaces bulky tool outputs and raw base64 workspace media from
 * older tool rounds with crisp 1-line stubs while leaving the most recent rounds intact.
 */
export function compactStaleToolOutputs(
  messages: any[],
  opts?: { keepRecentToolRounds?: number; maxStubTriggerChars?: number }
): CompactStaleToolOutputsResult {
  const keepRecent = Math.max(0, opts?.keepRecentToolRounds ?? 3);
  const triggerChars = Math.max(200, opts?.maxStubTriggerChars ?? 1200);

  // Identify indices of assistant messages with tool_calls (each marks a round)
  const roundStartIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      roundStartIndices.push(i);
    }
  }

  if (roundStartIndices.length <= keepRecent) {
    return { messages, compactedCount: 0, savedTokens: 0 };
  }

  const protectedStartIdx =
    keepRecent > 0
      ? roundStartIndices[roundStartIndices.length - keepRecent]
      : messages.length;

  let compactedCount = 0;
  let savedTokens = 0;

  const nextMessages = messages.map((msg, idx) => {
    if (idx >= protectedStartIdx) return msg;

    if (msg?._ephemeralToolMedia && Array.isArray(msg.content)) {
      const paths: string[] = Array.isArray(msg._ephemeralToolMediaPaths)
        ? msg._ephemeralToolMediaPaths
        : [];
      const placeholder = `[Previously inspected workspace media omitted to save context${paths.length > 0 ? `: ${paths.join(", ")}` : ""}]`;
      const before = estimateTokens(msg.content);
      const after = estimateTokens(placeholder);
      if (after < before) {
        compactedCount++;
        savedTokens += before - after;
        return {
          ...msg,
          content: placeholder,
          _ephemeralToolMediaCompacted: true,
        };
      }
      return msg;
    }

    if (msg?.role === "tool" && typeof msg.content === "string" && msg.content.length > triggerChars) {
      const lineCount = msg.content.split(/\r?\n/).length;
      const head = msg.content.slice(0, 240).trimEnd();
      const toolLabel = typeof msg.name === "string" && msg.name ? msg.name : "tool";
      const stub = `${head}\n... [Earlier ${toolLabel} output compacted: ${lineCount} lines / ${msg.content.length} chars omitted to save context]`;
      const before = estimateTokens(msg.content);
      const after = estimateTokens(stub);
      if (after < before) {
        compactedCount++;
        savedTokens += before - after;
        return { ...msg, content: stub };
      }
    }

    return msg;
  });

  return { messages: nextMessages, compactedCount, savedTokens };
}

function truncateTextHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const notice = `\n\n[... ${text.length - maxChars} chars truncated to fit context window ...]\n\n`;
  const budget = Math.max(120, maxChars - notice.length);
  const headLen = Math.ceil(budget * 0.6);
  const tailLen = Math.max(0, budget - headLen);
  return `${text.slice(0, headLen)}${notice}${tailLen > 0 ? text.slice(text.length - tailLen) : ""}`;
}

function hardTruncateMessagesToFit(messages: any[], promptBudget: number): any[] {
  let result = messages.map((m) => ({ ...m }));
  let currentTokens = estimateMessagesTokens(result);
  if (currentTokens <= promptBudget) return result;

  // First shrink bulky non-system messages proportionally (starting from largest)
  const shrinkIndices = (indices: number[]) => {
    for (let pass = 0; pass < 4 && currentTokens > promptBudget; pass++) {
      // Sort descending by token size so the biggest culprit shrinks first
      const ranked = indices
        .map((idx) => ({ idx, tokens: estimateTokens(result[idx].content) }))
        .filter((x) => x.tokens > 80)
        .sort((a, b) => b.tokens - a.tokens);
      if (ranked.length === 0) break;

      for (const item of ranked) {
        if (currentTokens <= promptBudget) break;
        const msg = result[item.idx];
        const excess = currentTokens - promptBudget;
        const targetTokens = Math.max(64, item.tokens - excess - 32);
        const targetChars = Math.max(200, targetTokens * 3);

        if (typeof msg.content === "string" && msg.content.length > targetChars) {
          msg.content = truncateTextHeadTail(msg.content, targetChars);
          currentTokens = estimateMessagesTokens(result);
        } else if (Array.isArray(msg.content)) {
          msg.content = msg.content.map((part: any) => {
            if (part?.type === "text" && typeof part.text === "string" && part.text.length > targetChars) {
              return { ...part, text: truncateTextHeadTail(part.text, targetChars) };
            }
            return part;
          });
          currentTokens = estimateMessagesTokens(result);
        }
      }
    }
  };

  const nonSystemIndices = result
    .map((m, idx) => (m.role !== "system" ? idx : -1))
    .filter((idx) => idx !== -1);
  shrinkIndices(nonSystemIndices);

  if (currentTokens > promptBudget) {
    const systemIndices = result
      .map((m, idx) => (m.role === "system" ? idx : -1))
      .filter((idx) => idx !== -1);
    shrinkIndices(systemIndices);
  }

  return result;
}

/**
 * Main context overflow policy function.
 * Evaluates budget and applies stale tool compaction, truncate_middle, rolling, or stop behavior.
 */
export function applyContextOverflowPolicy(
  opts: ApplyContextOverflowPolicyOptions
): ContextTrimResult {
  const {
    messages: rawMessages,
    toolDefinitions = [],
    contextLimit,
    completionReserve: rawCompletionReserve,
    safetyReserve: rawSafetyReserve,
    behavior = "truncate_middle",
    forcedToolNames = [],
    allowHardTruncate = false,
  } = opts;

  const effectiveBehavior: CtxOverflowBehavior = behavior || "truncate_middle";

  // If no context limit is set or invalid, proceed without trimming
  if (!contextLimit || contextLimit <= 0) {
    const messagesTokens = estimateMessagesTokens(rawMessages);
    const toolSchemasTokens = estimateToolDefinitionsTokens(toolDefinitions);
    return {
      messages: rawMessages,
      trimmed: false,
      action: "proceed",
      breakdown: {
        messagesTokens,
        toolSchemasTokens,
        systemTokens: 0,
        totalTokens: messagesTokens + toolSchemasTokens,
        promptBudget: Infinity,
        contextLimit: Infinity,
      },
      droppedMessageCount: 0,
      droppedGroupCount: 0,
      toolDefinitions,
      prunedToolCount: 0,
    };
  }

  const completionReserve = rawCompletionReserve ?? 2048;
  const safetyReserve =
    rawSafetyReserve ?? Math.max(256, Math.ceil(contextLimit * 0.10));

  const promptBudget = Math.max(256, contextLimit - completionReserve - safetyReserve);

  const initialMessagesTokens = estimateMessagesTokens(rawMessages);
  const toolSchemasTokens = estimateToolDefinitionsTokens(toolDefinitions);
  const initialTotalTokens = initialMessagesTokens + toolSchemasTokens;

  const initialBreakdown: TokenEstimateBreakdown = {
    messagesTokens: initialMessagesTokens,
    toolSchemasTokens,
    systemTokens: 0,
    totalTokens: initialTotalTokens,
    promptBudget,
    contextLimit,
  };

  // If already fits within promptBudget, proceed directly
  if (initialTotalTokens <= promptBudget) {
    return {
      messages: rawMessages,
      trimmed: false,
      action: "proceed",
      breakdown: initialBreakdown,
      droppedMessageCount: 0,
      droppedGroupCount: 0,
      toolDefinitions,
      prunedToolCount: 0,
    };
  }

  // If behavior is stop, reject immediately (no pruning, user asked to stop)
  if (effectiveBehavior === "stop") {
    return {
      messages: rawMessages,
      trimmed: false,
      action: "stop",
      breakdown: initialBreakdown,
      droppedMessageCount: 0,
      droppedGroupCount: 0,
      reason: `Context overflow: total estimated tokens (${initialTotalTokens}) exceeds prompt budget (${promptBudget}).`,
      toolDefinitions,
      prunedToolCount: 0,
    };
  }

  // Layer 1: Compact bulky older tool outputs and stale workspace media first before dropping turns
  const staleCompact = compactStaleToolOutputs(rawMessages);
  const messages = staleCompact.messages;
  const messagesTokens = estimateMessagesTokens(messages);
  const totalTokens = messagesTokens + toolSchemasTokens;

  if (totalTokens <= promptBudget) {
    return {
      messages,
      trimmed: staleCompact.compactedCount > 0,
      action: "proceed",
      breakdown: {
        ...initialBreakdown,
        messagesTokens,
        totalTokens,
      },
      droppedMessageCount: 0,
      droppedGroupCount: 0,
      toolDefinitions,
      prunedToolCount: 0,
    };
  }

  // Partition messages into atomic groups
  const groups = partitionMessageGroups(messages);
  const systemGroup = groups.find((g) => g.kind === "system");
  const systemTokens = systemGroup ? systemGroup.estimatedTokens : 0;
  initialBreakdown.systemTokens = systemTokens;

  // Cap first user anchor if it exceeds anchor budget
  const anchorGroupIndex = groups.findIndex((g) => g.kind === "first_user_anchor");
  if (anchorGroupIndex !== -1 && effectiveBehavior === "truncate_middle") {
    groups[anchorGroupIndex].protected = false;
  }

  // Calculate required protected message tokens (system + latest turn),
  // excluding tool schemas -- those get their own pruning pass below.
  const protectedMessagesTokens = groups
    .filter((g) => g.protected)
    .reduce((acc, g) => acc + g.estimatedTokens, 0);

  let effectiveToolDefinitions = toolDefinitions;
  let effectiveToolSchemasTokens = toolSchemasTokens;
  let prunedToolCount = 0;

  if (protectedMessagesTokens + toolSchemasTokens > promptBudget) {
    const availableForTools = Math.max(0, promptBudget - protectedMessagesTokens);
    const pruneResult = pruneToolDefinitionsToFit(toolDefinitions, availableForTools, forcedToolNames);
    effectiveToolDefinitions = pruneResult.toolDefinitions;
    effectiveToolSchemasTokens = pruneResult.toolSchemasTokens;
    prunedToolCount = pruneResult.prunedCount;
  }

  const protectedTokens = protectedMessagesTokens + effectiveToolSchemasTokens;

  // If system prompt + latest turn alone exceed promptBudget:
  // When allowHardTruncate is enabled, shrink oversized protected messages instead of soft-blocking.
  if (protectedTokens > promptBudget) {
    if (!allowHardTruncate) {
      return {
        messages,
        trimmed: false,
        action: "impossible_fit",
        breakdown: initialBreakdown,
        droppedMessageCount: 0,
        droppedGroupCount: 0,
        reason: `Required system prompt, tools, and current query (${protectedTokens} tokens) exceed prompt budget (${promptBudget}).`,
        toolDefinitions: effectiveToolDefinitions,
        prunedToolCount,
      };
    }

    const protectedOnly = groups.filter((g) => g.protected);
    const droppedGroups = groups.length - protectedOnly.length;
    const droppedMsgs = groups
      .filter((g) => !g.protected)
      .reduce((acc, g) => acc + g.messages.length, 0);
    const hardTrimmed = hardTruncateMessagesToFit(
      protectedOnly.flatMap((g) => g.messages),
      Math.max(256, promptBudget - effectiveToolSchemasTokens)
    );
    const finalMessagesTokens = estimateMessagesTokens(hardTrimmed);
    return {
      messages: hardTrimmed,
      trimmed: true,
      action: "proceed",
      breakdown: {
        messagesTokens: finalMessagesTokens,
        toolSchemasTokens: effectiveToolSchemasTokens,
        systemTokens,
        totalTokens: finalMessagesTokens + effectiveToolSchemasTokens,
        promptBudget,
        contextLimit,
      },
      droppedMessageCount: droppedMsgs,
      droppedGroupCount: droppedGroups,
      toolDefinitions: effectiveToolDefinitions,
      prunedToolCount,
    };
  }

  // Determine candidate message groups to trim
  let currentGroupTokens = messagesTokens + effectiveToolSchemasTokens;
  let droppedGroupCount = 0;
  let droppedMessageCount = 0;

  const activeGroups = [...groups];

  if (effectiveBehavior === "rolling") {
    // Sliding window: drop oldest non-protected groups from top to bottom
    let idx = 0;
    while (idx < activeGroups.length && currentGroupTokens > promptBudget) {
      const g = activeGroups[idx];
      if (!g.protected && g.kind !== "system") {
        currentGroupTokens -= g.estimatedTokens;
        droppedGroupCount++;
        droppedMessageCount += g.messages.length;
        activeGroups.splice(idx, 1);
      } else {
        idx++;
      }
    }
  } else {
    // Truncate middle: drop intermediate groups starting AFTER first_user_anchor
    let startIdx = 0;
    const anchorIdx = activeGroups.findIndex((g) => g.kind === "first_user_anchor");
    if (anchorIdx !== -1) {
      startIdx = anchorIdx + 1;
    } else {
      const sysIdx = activeGroups.findIndex((g) => g.kind === "system");
      if (sysIdx !== -1) startIdx = sysIdx + 1;
    }

    while (startIdx < activeGroups.length - 1 && currentGroupTokens > promptBudget) {
      const g = activeGroups[startIdx];
      if (!g.protected) {
        currentGroupTokens -= g.estimatedTokens;
        droppedGroupCount++;
        droppedMessageCount += g.messages.length;
        activeGroups.splice(startIdx, 1);
      } else {
        startIdx++;
      }
    }

    // If middle truncation wasn't enough (e.g. anchor was too large), drop anchor as fallback
    if (currentGroupTokens > promptBudget && anchorIdx !== -1 && anchorIdx < activeGroups.length) {
      const anchorGroup = activeGroups[anchorIdx];
      if (!anchorGroup.protected) {
        currentGroupTokens -= anchorGroup.estimatedTokens;
        droppedGroupCount++;
        droppedMessageCount += anchorGroup.messages.length;
        activeGroups.splice(anchorIdx, 1);
      }
    }
  }

  const trimmedMessages = activeGroups.flatMap((g) => g.messages);
  const finalMessagesTokens = estimateMessagesTokens(trimmedMessages);

  return {
    messages: trimmedMessages,
    trimmed: true,
    action: "proceed",
    breakdown: {
      messagesTokens: finalMessagesTokens,
      toolSchemasTokens: effectiveToolSchemasTokens,
      systemTokens,
      totalTokens: finalMessagesTokens + effectiveToolSchemasTokens,
      promptBudget,
      contextLimit,
    },
    droppedMessageCount,
    droppedGroupCount,
    toolDefinitions: effectiveToolDefinitions,
    prunedToolCount,
  };
}

/**
 * Filters reasoning tags (<think>...</think> and <thought>...</thought>) from assistant messages based on mode:
 * - 'all': Retains reasoning tags in all messages.
 * - 'latest': Retains reasoning tags in ONLY the most recent assistant message, stripping from prior history.
 * - 'none': Strips reasoning tags from all assistant messages in history.
 */
export function filterReasoningContent(
  messages: any[],
  mode: ReasoningInjectionMode = "all"
): any[] {
  if (mode === "all" || !Array.isArray(messages) || messages.length === 0) {
    return messages;
  }

  let lastAsstIdx = -1;
  if (mode === "latest") {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") {
        lastAsstIdx = i;
        break;
      }
    }
  }

  const stripTags = (str: string): string => {
    return str
      .replace(/<(?:think|thought|reason|reasoning)>[\s\S]*?<\/(?:think|thought|reason|reasoning)>/gi, "")
      .trim();
  };

  return messages.map((msg, idx) => {
    if (msg.role !== "assistant") return msg;
    if (mode === "latest" && idx === lastAsstIdx) return msg;

    if (typeof msg.content === "string") {
      return { ...msg, content: stripTags(msg.content) };
    }

    if (Array.isArray(msg.content)) {
      const newParts = msg.content.map((part: any) => {
        if (part.type === "text" && typeof part.text === "string") {
          return { ...part, text: stripTags(part.text) };
        }
        return part;
      });
      return { ...msg, content: newParts };
    }

    return msg;
  });
}

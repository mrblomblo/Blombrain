import type { ChatMessage, ToolExecutionEvent } from "../types.js";
import { computeCodeRanges, isPosInsideRanges } from "./segmentParser.ts";

export const THINK_TAG_NAMES = ["think", "thought", "reason", "reasoning"] as const;
const OPEN_TAGS = THINK_TAG_NAMES.map((t) => `<${t}>`);
const CLOSE_TAGS = THINK_TAG_NAMES.map((t) => `</${t}>`);

/**
 * Parse thinking blocks from stored or streaming assistant content.
 * Supports all tag variants in THINK_TAG_NAMES (think, thought, reason, reasoning).
 * Uses callback replacers when restoring <tool_execution> blocks so $& / $$ sequences
 * inside tool payloads are preserved verbatim.
 */
export function parseThinking(
  raw: string,
): { content: string; thinkingContent?: string; thinkingDone?: boolean } {
  const toolExecBlocks: string[] = [];
  const sanitizedRaw = raw.replace(/<tool_execution>[\s\S]*?<\/tool_execution>/g, (match) => {
    const idx = toolExecBlocks.length;
    toolExecBlocks.push(match);
    return `__TOOL_EXEC_${idx}__`;
  });

  const hasOpenTag = OPEN_TAGS.some((open) => sanitizedRaw.includes(open));
  if (!hasOpenTag) {
    let content = sanitizedRaw;
    toolExecBlocks.forEach((te, i) => {
      content = content.replace(`__TOOL_EXEC_${i}__`, () => te);
    });
    return { content };
  }

  const thinkBlocks: string[] = [];
  const contentParts: string[] = [];
  const codeRanges = computeCodeRanges(sanitizedRaw);
  let currentlyThinking = false;
  let currentThinkStart = -1;
  let pos = 0;

  const findNextOpen = (startPos: number) => {
    let earliest: { pos: number; len: number } | null = null;
    for (const open of OPEN_TAGS) {
      let searchFrom = startPos;
      while (searchFrom < sanitizedRaw.length) {
        const p = sanitizedRaw.indexOf(open, searchFrom);
        if (p === -1) break;
        if (!isPosInsideRanges(p, codeRanges)) {
          if (!earliest || p < earliest.pos) {
            earliest = { pos: p, len: open.length };
          }
          break;
        }
        searchFrom = p + open.length;
      }
    }
    return earliest;
  };

  const findNextClose = (startPos: number) => {
    let earliest: { pos: number; len: number } | null = null;
    for (const close of CLOSE_TAGS) {
      let searchFrom = startPos;
      while (searchFrom < sanitizedRaw.length) {
        const p = sanitizedRaw.indexOf(close, searchFrom);
        if (p === -1) break;
        if (!isPosInsideRanges(p, codeRanges)) {
          if (!earliest || p < earliest.pos) {
            earliest = { pos: p, len: close.length };
          }
          break;
        }
        searchFrom = p + close.length;
      }
    }
    return earliest;
  };

  while (pos < sanitizedRaw.length) {
    if (!currentlyThinking) {
      const openInfo = findNextOpen(pos);
      if (!openInfo) {
        contentParts.push(sanitizedRaw.slice(pos));
        break;
      } else {
        contentParts.push(sanitizedRaw.slice(pos, openInfo.pos));
        currentlyThinking = true;
        currentThinkStart = openInfo.pos + openInfo.len;
        pos = currentThinkStart;
      }
    } else {
      const closeInfo = findNextClose(pos);
      if (!closeInfo) {
        thinkBlocks.push(sanitizedRaw.slice(currentThinkStart));
        pos = sanitizedRaw.length;
        break;
      } else {
        thinkBlocks.push(sanitizedRaw.slice(currentThinkStart, closeInfo.pos));
        currentlyThinking = false;
        pos = closeInfo.pos + closeInfo.len;
      }
    }
  }

  const thinkingContent = thinkBlocks.length > 0 ? thinkBlocks.join("\n\n---\n\n").trim() : undefined;
  let content = contentParts.join("").trimStart();

  toolExecBlocks.forEach((te, i) => {
    content = content.replace(`__TOOL_EXEC_${i}__`, () => te);
  });

  return {
    content,
    thinkingContent,
    thinkingDone: !currentlyThinking,
  };
}

export function hasUnclosedThinkTag(raw: string): boolean {
  if (!raw) return false;
  const sanitized = raw
    .replace(/<tool_execution>[\s\S]*?<\/tool_execution>/gi, "")
    .replace(/<router_execution>[\s\S]*?<\/router_execution>/gi, "")
    .replace(/<context_notice>[\s\S]*?<\/context_notice>/gi, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "");
  const rx = new RegExp(`<(\\/?)(?:${THINK_TAG_NAMES.join("|")})>`, "gi");
  let inThink = false;
  let match: RegExpExecArray | null;
  while ((match = rx.exec(sanitized)) !== null) {
    inThink = match[1] !== "/";
  }
  return inThink;
}

export function closeUnclosedThinkForCancel(raw: string): string {
  if (!hasUnclosedThinkTag(raw)) return raw;
  return `${raw}\n</think>\n`;
}

export function parseClosedToolExecutionsMap(rawContent: string): Map<string, ToolExecutionEvent> {
  const closed = new Map<string, ToolExecutionEvent>();
  if (!rawContent || !rawContent.includes("<tool_execution>")) return closed;
  const rx = /<tool_execution>([\s\S]*?)<\/tool_execution>/g;
  let match: RegExpExecArray | null;
  while ((match = rx.exec(rawContent)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim()) as ToolExecutionEvent;
      if (parsed?.callId) {
        closed.set(parsed.callId, parsed);
      }
    } catch { }
  }
  return closed;
}

export function finalizeStoppedMessageContent(
  rawContent: string,
  toolExecutions?: ToolExecutionEvent[],
): {
  content: string;
  toolExecutions?: ToolExecutionEvent[];
  thinkingContent?: string;
  thinkingDone?: boolean;
} {
  let content = rawContent || "";
  let nextExecs: ToolExecutionEvent[] | undefined = toolExecutions
    ? [...toolExecutions]
    : undefined;

  if (nextExecs && nextExecs.length > 0) {
    const closedMap = parseClosedToolExecutionsMap(content);
    const cancelTagsToAppend: string[] = [];

    for (let i = 0; i < nextExecs.length; i++) {
      const t = nextExecs[i];
      if (
        t.status === "executing" ||
        t.status === "polling" ||
        t.status === "awaiting_approval"
      ) {
        nextExecs[i] = {
          ...t,
          status: "cancelled",
        };
        if (!closedMap.has(t.callId)) {
          cancelTagsToAppend.push(`<tool_execution>${JSON.stringify(nextExecs[i])}</tool_execution>`);
        }
      }
    }

    if (cancelTagsToAppend.length > 0) {
      content = closeUnclosedThinkForCancel(content);
      for (const cancelTag of cancelTagsToAppend) {
        content += `\n${cancelTag}\n`;
      }
    }
  }

  const parsed = parseThinking(content);
  return {
    content,
    toolExecutions: nextExecs,
    thinkingContent: parsed.thinkingContent,
    thinkingDone: parsed.thinkingDone,
  };
}

export function compactHistoricalAssistantContent(raw: string): string {
  if (!raw || raw.length < 4096) return raw;
  return raw
    .replace(/<context_notice>[\s\S]*?<\/context_notice>/g, "")
    .replace(/<router_execution>[\s\S]*?<\/router_execution>/g, "")
    .replace(/<tool_execution>([\s\S]*?)<\/tool_execution>/g, (full, jsonStr) => {
      try {
        const parsed = JSON.parse(jsonStr);
        if (!parsed || typeof parsed !== "object") return full;
        if (parsed.toolName === "context_compaction") return "";
        const slim: Record<string, unknown> = {
          callId: parsed.callId,
          toolName: parsed.toolName,
          args: parsed.args,
          status: parsed.status,
        };
        if (typeof parsed.result === "string") {
          slim.result =
            parsed.result.length > 3000
              ? `${parsed.result.slice(0, 1500)}\n... [truncated ${parsed.result.length} chars] ...\n${parsed.result.slice(-900)}`
              : parsed.result;
        }
        if (parsed.error !== undefined) slim.error = parsed.error;
        return `<tool_execution>${JSON.stringify(slim)}</tool_execution>`;
      } catch {
        return full;
      }
    });
}

export function buildHistoryForModel(
  activePath: ChatMessage[],
  currentAsstId: string,
  isContinue = false,
): Array<{ id: string; role: ChatMessage["role"]; content: string; attachments?: string[] }> {
  const asstIdxInPath = activePath.findIndex((m) => m.id === currentAsstId);
  const relevantPath =
    isContinue && asstIdxInPath !== -1
      ? activePath.slice(0, asstIdxInPath + 1)
      : activePath;

  return relevantPath
    .filter((m) =>
      isContinue
        ? m.id === currentAsstId || !m.error
        : m.id !== currentAsstId && !m.error,
    )
    .map((m) => ({
      id: m.id,
      role: m.role,
      content:
        m.role === "assistant" && m.id !== currentAsstId
          ? compactHistoricalAssistantContent(m.content)
          : m.content,
      attachments: m.attachments?.map((a) => a.id),
    }));
}

export interface ReconnectTokenState {
  rawBuffer: string;
  insideThink: boolean;
  thinkingStartMs: number;
  thinkingTimeMs: number | undefined;
}

export function createReconnectTokenState(
  initialContent = "",
  existingThinkingTimeMs?: number,
): ReconnectTokenState {
  return {
    rawBuffer: initialContent,
    insideThink: false,
    thinkingStartMs: 0,
    thinkingTimeMs: existingThinkingTimeMs,
  };
}

export function applyReconnectMeta(
  state: ReconnectTokenState,
  meta: { isReconnect?: boolean; stats?: { thinkingTimeMs?: number } },
): ReconnectTokenState {
  const nextThinkingTimeMs =
    meta.stats?.thinkingTimeMs !== undefined
      ? meta.stats.thinkingTimeMs
      : state.thinkingTimeMs;

  if (meta.isReconnect) {
    return {
      rawBuffer: "",
      insideThink: false,
      thinkingStartMs: 0,
      thinkingTimeMs: nextThinkingTimeMs,
    };
  }

  return {
    ...state,
    thinkingTimeMs: nextThinkingTimeMs,
  };
}

export function applyReconnectDelta(
  state: ReconnectTokenState,
  delta: string,
  nowMs: number = Date.now(),
): ReconnectTokenState {
  const nextRaw = state.rawBuffer + delta;
  const currentlyUnclosed = hasUnclosedThinkTag(nextRaw);

  let insideThink = state.insideThink;
  let thinkingStartMs = state.thinkingStartMs;
  let thinkingTimeMs = state.thinkingTimeMs;

  if (!insideThink && currentlyUnclosed) {
    insideThink = true;
    thinkingStartMs = nowMs;
  } else if (insideThink && !currentlyUnclosed) {
    insideThink = false;
    if (thinkingStartMs > 0) {
      const elapsed = Math.max(0, nowMs - thinkingStartMs);
      thinkingTimeMs = thinkingTimeMs !== undefined ? thinkingTimeMs : elapsed;
    }
    thinkingStartMs = 0;
  }

  return {
    rawBuffer: nextRaw,
    insideThink,
    thinkingStartMs,
    thinkingTimeMs,
  };
}

export interface StreamToken {
  readonly id: number;
}

let nextStreamTokenId = 1;

export function createStreamToken(): StreamToken {
  return { id: nextStreamTokenId++ };
}

export function isStreamTokenActive(
  activeToken: StreamToken | null,
  token: StreamToken,
): boolean {
  return activeToken !== null && activeToken.id === token.id;
}

export function findReconnectTargetMessage(
  messages: ChatMessage[],
  detail: { isGenerating?: boolean; activeAssistantMessageId?: string | null },
): ChatMessage | undefined {
  if (detail.activeAssistantMessageId) {
    const byId = messages.find(
      (m) => m.id === detail.activeAssistantMessageId && m.role === "assistant",
    );
    if (byId) return byId;
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" && m.streaming === true) {
      return m;
    }
  }

  if (detail.isGenerating && messages.length > 0) {
    const lastMsg = messages[messages.length - 1];
    if (lastMsg.role === "assistant") {
      return lastMsg;
    }
  }

  return undefined;
}

export function remapBranchSelectionsForUserMeta(
  branchSelections: Record<string, string>,
  oldUserId: string,
  newUserId: string,
  userParentId: string | null | undefined,
): Record<string, string> {
  if (!oldUserId || oldUserId === newUserId) return branchSelections;
  const updated = { ...branchSelections };
  if (updated[oldUserId] !== undefined) {
    updated[newUserId] = updated[oldUserId];
    delete updated[oldUserId];
  }
  const parentKey = userParentId ?? "ROOT";
  if (updated[parentKey] === oldUserId) {
    updated[parentKey] = newUserId;
  }
  return updated;
}

export function remapBranchSelectionsForAssistantMeta(
  branchSelections: Record<string, string>,
  oldAsstId: string,
  newAsstId: string,
  asstParentId: string | null | undefined,
): Record<string, string> {
  if (!oldAsstId || oldAsstId === newAsstId) return branchSelections;
  const parentKey = asstParentId ?? "ROOT";
  if (branchSelections[parentKey] !== oldAsstId) return branchSelections;
  return {
    ...branchSelections,
    [parentKey]: newAsstId,
  };
}

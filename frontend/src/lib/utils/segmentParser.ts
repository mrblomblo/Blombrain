import type { ToolExecutionEvent } from "../types.js";

export interface MessageSegment {
  id: string;
  type: "router" | "think" | "tool" | "notice" | "text";
  content?: string;
  isDone?: boolean;
  execution?: ToolExecutionEvent;
  noticeKind?: "trimmed" | "tools_pruned" | "compacted" | "loop_recovered" | "loop_stopped";
}

/**
 * All opening tag names that are treated as thinking blocks.
 * Any opening tag in this list can be closed by any closing tag in this list.
 * To add new aliases in future, just append to this array.
 */
export const THINK_TAG_NAMES = ["think", "thought", "reason", "reasoning"];

// Pre-compute opening/closing strings from the tag names list.
const OPEN_TAGS = THINK_TAG_NAMES.map((t) => `<${t}>`);
const CLOSE_TAGS = THINK_TAG_NAMES.map((t) => `</${t}>`);

/**
 * Computes [start, end) ranges of CLOSED fenced code blocks and same-line inline code spans
 * so literal think tags in markdown code are ignored.
 * Protects structured transcript tags and raw tool-call payloads so backticks inside
 * their output can never swallow subsequent <think> blocks.
 */
export function computeCodeRanges(
  str: string,
  includeStructuredRanges = true,
): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const structuredTags = [
    ["<tool_execution>", "</tool_execution>"],
    ["<router_execution>", "</router_execution>"],
    ["<context_notice>", "</context_notice>"],
    ["<tool_call>", "</tool_call>"],
    ["<|tool_call|>", "<|tool_call|>"],
    ["<|tool_call>", "<tool_call|>"],
    ["<|tool_call|>", "<|/tool_call|>"],
  ] as const;

  let i = 0;
  const len = str.length;
  while (i < len) {
    if (str[i] === "<") {
      let skipped = false;
      for (const [open, close] of structuredTags) {
        if (str.startsWith(open, i)) {
          const endIdx = str.indexOf(close, i + open.length);
          const end = endIdx === -1 ? len : endIdx + close.length;
          if (includeStructuredRanges) {
            ranges.push([i, end]);
          }
          i = end;
          skipped = true;
          break;
        }
      }
      if (skipped) continue;
    }

    if (str[i] === "`") {
      let ticks = 0;
      while (i + ticks < len && str[i + ticks] === "`") ticks++;
      const start = i;
      if (ticks >= 3) {
        // Only treat ``` at start of a line (optional leading spaces) as a fenced code block
        let lineStart = start;
        while (lineStart > 0 && str[lineStart - 1] !== "\n") lineStart--;
        const isLineStart = str.slice(lineStart, start).trim() === "";
        if (isLineStart) {
          const fence = "`".repeat(ticks);
          const closeFence = str.indexOf(fence, i + ticks);
          if (closeFence !== -1) {
            const nextTool = str.indexOf("<tool_execution>", i + ticks);
            const nextRouter = str.indexOf("<router_execution>", i + ticks);
            const crossesStructured =
              (nextTool !== -1 && nextTool < closeFence) ||
              (nextRouter !== -1 && nextRouter < closeFence);
            if (!crossesStructured) {
              ranges.push([start, closeFence + ticks]);
              i = closeFence + ticks;
              continue;
            }
          }
        }
        // Unclosed fence: never swallow the rest of the message
        i += ticks;
        continue;
      } else {
        // Inline code span (same line only, must be closed)
        const lineEnd = str.indexOf("\n", i + ticks);
        const searchLimit = lineEnd === -1 ? len : lineEnd;
        const closeTick = str.indexOf("`".repeat(ticks), i + ticks);
        if (closeTick !== -1 && closeTick < searchLimit) {
          ranges.push([start, closeTick + ticks]);
          i = closeTick + ticks;
          continue;
        }
        i += ticks;
        continue;
      }
    }
    i++;
  }
  return ranges;
}

export function isPosInsideRanges(pos: number, ranges: Array<[number, number]>): boolean {
  for (const [s, e] of ranges) {
    if (pos < s) return false;
    if (pos >= s && pos < e) return true;
  }
  return false;
}

/** Returns the position and byte-length of the earliest opening think tag at or after startPos (outside code), or null. */
function findNextOpenTag(
  str: string,
  startPos: number,
  codeRanges: Array<[number, number]>,
): { pos: number; len: number } | null {
  let earliest: { pos: number; len: number } | null = null;
  for (const open of OPEN_TAGS) {
    let searchFrom = startPos;
    while (searchFrom < str.length) {
      const p = str.indexOf(open, searchFrom);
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
}

/** Returns the position and byte-length of the earliest closing think tag at or after startPos (outside code), or null. */
function findNextCloseTag(
  str: string,
  startPos: number,
  codeRanges: Array<[number, number]>,
): { pos: number; len: number } | null {
  let earliest: { pos: number; len: number } | null = null;
  for (const close of CLOSE_TAGS) {
    let searchFrom = startPos;
    while (searchFrom < str.length) {
      const p = str.indexOf(close, searchFrom);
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
}

export function parseMessageSegments(
  rawContent: string,
  loadedThinkingContent?: string,
  activeToolExecutions?: ToolExecutionEvent[],
): MessageSegment[] {
  let fullRaw = rawContent || "";

  // If a message has pre-parsed thinking content but no think tags in raw, wrap it
  const hasAnyOpenTag = OPEN_TAGS.some((open) => fullRaw.includes(open));
  if (loadedThinkingContent && !hasAnyOpenTag) {
    fullRaw = `<think>${loadedThinkingContent}</think>\n${fullRaw}`;
  }

  if (!fullRaw.trim() && (!activeToolExecutions || activeToolExecutions.length === 0)) return [];

  const codeRanges = computeCodeRanges(fullRaw);
  const segments: MessageSegment[] = [];
  let pos = 0;
  let segIndex = 0;
  let lastParsedTagType: "router" | "think" | "tool" | "notice" | null = null;

  const ROUTER_OPEN = "<router_execution>";
  const ROUTER_CLOSE = "</router_execution>";
  const TOOL_OPEN = "<tool_execution>";
  const TOOL_CLOSE = "</tool_execution>";
  const NOTICE_OPEN = "<context_notice>";
  const NOTICE_CLOSE = "</context_notice>";

  while (pos < fullRaw.length) {
    const nextRouter = fullRaw.indexOf(ROUTER_OPEN, pos);
    const openThink = findNextOpenTag(fullRaw, pos, codeRanges);
    const nextThink = openThink ? openThink.pos : -1;
    const nextTool = fullRaw.indexOf(TOOL_OPEN, pos);
    const nextNotice = fullRaw.indexOf(NOTICE_OPEN, pos);
    const closeThink = findNextCloseTag(fullRaw, pos, codeRanges);
    const nextEndThink = closeThink ? closeThink.pos : -1;
    const endThinkLen = closeThink ? closeThink.len : 0;

    let firstTagType: "router" | "think" | "endThink" | "tool" | "notice" | null = null;
    let firstTagPos = -1;

    // Find the earliest tag without allocating arrays/sorting
    if (nextRouter !== -1) {
      firstTagType = "router";
      firstTagPos = nextRouter;
    }
    if (nextThink !== -1 && (firstTagPos === -1 || nextThink < firstTagPos)) {
      firstTagType = "think";
      firstTagPos = nextThink;
    }
    if (nextTool !== -1 && (firstTagPos === -1 || nextTool < firstTagPos)) {
      firstTagType = "tool";
      firstTagPos = nextTool;
    }
    if (nextNotice !== -1 && (firstTagPos === -1 || nextNotice < firstTagPos)) {
      firstTagType = "notice";
      firstTagPos = nextNotice;
    }
    // Only consider an orphan closing tag if it appears before the next opening tag
    if (nextEndThink !== -1 && (nextThink === -1 || nextEndThink < nextThink)) {
      if (firstTagPos === -1 || nextEndThink < firstTagPos) {
        firstTagType = "endThink";
        firstTagPos = nextEndThink;
      }
    }

    // No more tags -- emit remainder as text
    if (firstTagPos === -1) {
      const remainingText = fullRaw.slice(pos).trimStart();
      if (remainingText) {
        segments.push({ id: `text_${segIndex++}`, type: "text", content: remainingText });
      }
      break;
    }

    // Emit text for the region before the first tag
    if (firstTagPos > pos) {
      const priorText = fullRaw.slice(pos, firstTagPos).trim();
      if (priorText) {
        if (firstTagType === "endThink") {
          // Only treat an orphan </think> as a completed think block at the very start of
          // a turn (when a chat template pre-filled <think>). After a think or tool block,
          // an orphan </think> is a stray closing tag and must NOT swallow the response text.
          if (lastParsedTagType === null || lastParsedTagType === "router") {
            segments.push({ id: `think_${segIndex++}`, type: "think", content: priorText, isDone: true });
            lastParsedTagType = "think";
          } else {
            segments.push({ id: `text_${segIndex++}`, type: "text", content: priorText });
          }
          pos = firstTagPos + endThinkLen;
          continue;
        } else {
          segments.push({ id: `text_${segIndex++}`, type: "text", content: priorText });
        }
      } else if (firstTagType === "endThink") {
        // Empty orphan close tag: just advance past it
        pos = firstTagPos + endThinkLen;
        continue;
      }
    } else if (firstTagType === "endThink") {
      // Stray closing tag immediately at pos: skip it
      pos = firstTagPos + endThinkLen;
      continue;
    }

    if (firstTagType === "router") {
      const endTag = fullRaw.indexOf(ROUTER_CLOSE, firstTagPos + ROUTER_OPEN.length);
      const contentStart = firstTagPos + ROUTER_OPEN.length;
      if (endTag === -1) {
        const content = fullRaw.slice(contentStart).trim();
        segments.push({ id: `router_${segIndex++}`, type: "router", content });
        pos = fullRaw.length;
        lastParsedTagType = "router";
        break;
      } else {
        const content = fullRaw.slice(contentStart, endTag).trim();
        segments.push({ id: `router_${segIndex++}`, type: "router", content });
        pos = endTag + ROUTER_CLOSE.length;
        lastParsedTagType = "router";
      }
    } else if (firstTagType === "think") {
      const openLen = openThink!.len;
      const contentStart = firstTagPos + openLen;
      const closeInfo = findNextCloseTag(fullRaw, contentStart, codeRanges);

      if (!closeInfo) {
        // Unclosed streaming think block
        const thinkContent = fullRaw.slice(contentStart);
        segments.push({ id: `think_${segIndex++}`, type: "think", content: thinkContent, isDone: false });
        pos = fullRaw.length;
        lastParsedTagType = "think";
        break;
      } else {
        const thinkContent = fullRaw.slice(contentStart, closeInfo.pos).trim();
        segments.push({ id: `think_${segIndex++}`, type: "think", content: thinkContent, isDone: true });
        pos = closeInfo.pos + closeInfo.len;
        lastParsedTagType = "think";
      }
    } else if (firstTagType === "tool") {
      const endTag = fullRaw.indexOf(TOOL_CLOSE, firstTagPos + TOOL_OPEN.length);
      if (endTag === -1) {
        pos = fullRaw.length;
        lastParsedTagType = "tool";
        break;
      } else {
        const jsonStr = fullRaw.slice(firstTagPos + TOOL_OPEN.length, endTag).trim();
        try {
          const exec: ToolExecutionEvent = JSON.parse(jsonStr);
          segments.push({ id: `tool_${exec.callId}_${segIndex++}`, type: "tool", execution: exec });
        } catch { }
        pos = endTag + TOOL_CLOSE.length;
        lastParsedTagType = "tool";
      }
    } else if (firstTagType === "notice") {
      const endTag = fullRaw.indexOf(NOTICE_CLOSE, firstTagPos + NOTICE_OPEN.length);
      if (endTag === -1) {
        pos = fullRaw.length;
        lastParsedTagType = "notice";
        break;
      } else {
        const jsonStr = fullRaw.slice(firstTagPos + NOTICE_OPEN.length, endTag).trim();
        try {
          const parsedNotice = JSON.parse(jsonStr) as {
            kind?: "trimmed" | "tools_pruned" | "compacted" | "loop_recovered" | "loop_stopped";
            message?: string;
          };
          if (parsedNotice.message) {
            segments.push({
              id: `notice_${segIndex++}`,
              type: "notice",
              noticeKind: parsedNotice.kind ?? "trimmed",
              content: parsedNotice.message,
            });
          }
        } catch { }
        pos = endTag + NOTICE_CLOSE.length;
        lastParsedTagType = "notice";
      }
    }
  }

  // Append any live (streaming) tool executions not yet in the raw buffer
  if (activeToolExecutions && activeToolExecutions.length > 0) {
    const closedToolSegments = segments
      .filter((s) => s.type === "tool" && s.execution)
      .map((s) => s.execution!);

    for (const exec of activeToolExecutions) {
      const isActiveStatus =
        exec.status === "executing" ||
        exec.status === "awaiting_approval" ||
        exec.status === "polling";
      const matchingClosed = closedToolSegments.find((c) => c.callId === exec.callId);
      // Skip if this exact callId already closed and either is no longer active or matches the same tool.
      if (matchingClosed && (!isActiveStatus || matchingClosed.toolName === exec.toolName)) {
        continue;
      }
      segments.push({
        id: `tool_live_${exec.callId}_${exec.toolName}`,
        type: "tool",
        execution: exec,
      });
    }
  }

  // Deduplicate tool segments by toolName+args key (suppress duplicate tool calls)
  const seenToolKeys = new Set<string>();
  const dedupedSegments: MessageSegment[] = [];
  for (const seg of segments) {
    if (seg.type === "tool" && seg.execution) {
      const isCacheable = seg.execution.cacheable !== false;
      if (isCacheable) {
        const key = `${seg.execution.toolName}::${JSON.stringify(seg.execution.args || {})}`;
        if (seenToolKeys.has(key)) continue;
        seenToolKeys.add(key);
      }
    }
    dedupedSegments.push(seg);
  }

  return dedupedSegments;
}

export function parseMessageSegmentsForRole(
  role: "user" | "assistant" | "system" | "tool",
  rawContent: string,
  loadedThinkingContent?: string,
  activeToolExecutions?: ToolExecutionEvent[],
): MessageSegment[] {
  if (role !== "assistant") {
    return rawContent
      ? [{ id: "text_user", type: "text", content: rawContent }]
      : [];
  }
  return parseMessageSegments(
    rawContent,
    loadedThinkingContent,
    activeToolExecutions,
  );
}

export function contextNoticeToToolExecution(
  id: string,
  kind: MessageSegment["noticeKind"],
  message: string,
): ToolExecutionEvent {
  return {
    callId: `context_notice_${id}`,
    toolName: "context_notice",
    args: { kind: kind ?? "trimmed" },
    message,
    status: "completed",
    cacheable: false,
  };
}

export type DisplayItem =
  | {
      kind: "segment";
      id: string;
      segment: MessageSegment;
    }
  | {
      kind: "work_group";
      id: string;
      items: MessageSegment[];
      hasTools: boolean;
      hasRouter: boolean;
    };

/**
 * Consolidates work segments (router, think, tool) and intermediate progress notes between the
 * first and last work segment into a single collapsible "Worked for [time]" block, while keeping
 * standalone single thinking blocks un-nested and keeping final prose / context notices outside.
 */
export function groupMessageSegments(
  segments: MessageSegment[],
  opts?: { isRouting?: boolean; routerOutput?: string; streaming?: boolean },
): DisplayItem[] {
  const input: MessageSegment[] = [];
  const hasRouterSegment = segments.some((s) => s.type === "router");
  if (opts?.isRouting && !hasRouterSegment) {
    input.push({
      id: "router_live",
      type: "router",
      content: opts.routerOutput ?? "",
    });
  }
  input.push(...segments);

  const isWorkSeg = (seg: MessageSegment): boolean =>
    seg.type === "router" ||
    seg.type === "think" ||
    (seg.type === "tool" && Boolean(seg.execution));

  let firstWorkIdx = -1;
  let lastWorkIdx = -1;
  for (let i = 0; i < input.length; i++) {
    if (isWorkSeg(input[i])) {
      if (firstWorkIdx === -1) firstWorkIdx = i;
      lastWorkIdx = i;
    }
  }

  // No work segments at all: emit every segment as-is
  if (firstWorkIdx === -1) {
    return input.map((seg) => ({
      kind: "segment" as const,
      id: seg.id,
      segment: seg,
    }));
  }

  // Single standalone thinking or router segment (no tools): keep un-nested
  if (
    firstWorkIdx === lastWorkIdx &&
    (input[firstWorkIdx].type === "think" || input[firstWorkIdx].type === "router")
  ) {
    return input.map((seg) => ({
      kind: "segment" as const,
      id: seg.id,
      segment: seg,
    }));
  }

  // Check whether there is visible prose text after the last work segment.
  const hasTrailingText = input
    .slice(lastWorkIdx + 1)
    .some((s) => s.type === "text" && Boolean(s.content?.trim()));

  // Edge-case guard (completed turns only): if there is NO trailing text after the last work
  // item and the only trailing tool(s) are `present_artifact`, keep the preceding final reply
  // visible outside the collapsed work group so replies never appear empty.
  // Never split while actively streaming so new tool calls after intermediate notes always
  // fold back into the active "Working..." group immediately.
  let effectiveLastWorkIdx = lastWorkIdx;
  if (!hasTrailingText && !opts?.streaming) {
    let lastInnerTextIdx = -1;
    for (let i = lastWorkIdx - 1; i > firstWorkIdx; i--) {
      if (input[i].type === "text" && input[i].content?.trim()) {
        lastInnerTextIdx = i;
        break;
      }
    }
    if (lastInnerTextIdx !== -1) {
      const afterCandidate = input.slice(lastInnerTextIdx + 1, lastWorkIdx + 1);
      const onlyPresentArtifactAfter =
        afterCandidate.length > 0 &&
        afterCandidate.every((s) => {
          if (s.type !== "tool" || !s.execution) return false;
          const rawName = s.execution.toolName || "";
          const shortName = rawName.includes("__") ? rawName.split("__").slice(1).join("__") : rawName;
          return shortName === "present_artifact";
        });
      if (onlyPresentArtifactAfter) {
        let prevWork = -1;
        for (let i = lastInnerTextIdx - 1; i >= firstWorkIdx; i--) {
          if (isWorkSeg(input[i])) {
            prevWork = i;
            break;
          }
        }
        if (prevWork !== -1) {
          effectiveLastWorkIdx = prevWork;
        }
      }
    }
  }

  const result: DisplayItem[] = [];

  // Emit anything before the first work segment
  for (let i = 0; i < firstWorkIdx; i++) {
    result.push({
      kind: "segment",
      id: input[i].id,
      segment: input[i],
    });
  }

  // Lift any <context_notice> inside the consolidated span right above the work group
  // so notices stay visible while work items + intermediate notes fold into one work_group.
  const workItems: MessageSegment[] = [];
  for (let i = firstWorkIdx; i <= effectiveLastWorkIdx; i++) {
    const seg = input[i];
    if (seg.type === "notice") {
      result.push({
        kind: "segment",
        id: seg.id,
        segment: seg,
      });
    } else {
      workItems.push(seg);
    }
  }

  if (workItems.length === 1 && (workItems[0].type === "think" || workItems[0].type === "router")) {
    result.push({
      kind: "segment",
      id: workItems[0].id,
      segment: workItems[0],
    });
  } else if (workItems.length > 0) {
    result.push({
      kind: "work_group",
      id: "work_group_0",
      items: workItems,
      hasTools: workItems.some((s) => s.type === "tool" && Boolean(s.execution)),
      hasRouter: workItems.some((s) => s.type === "router"),
    });
  }

  // Emit everything after effectiveLastWorkIdx (final answer, or preserved final reply + trailing present_artifact)
  for (let i = effectiveLastWorkIdx + 1; i < input.length; i++) {
    result.push({
      kind: "segment",
      id: input[i].id,
      segment: input[i],
    });
  }

  return result;
}

export function formatWorkDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return "<1s";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins >= 10 || secs === 0) return `${mins}m`;
  return `${mins}m ${secs}s`;
}

/**
 * Extracts a clean single-line snippet of the currently generating (trailing) portion
 * of an active thinking trace for collapsed "Thinking" / "Working" headers.
 */
export function extractLiveThinkingPreview(content?: string, maxChars = 220): string {
  if (!content) return "";
  const cleanedSource = content.replace(
    /<artifact-card\s+[^>]*?filename="([^"]*)"[^>]*?>\s*<\/artifact-card>/gi,
    "[artifact: $1]",
  );
  const rawLines = cleanedSource.split(/\r?\n/);

  const normalizeLine = (line: string): string => {
    const trimmed = line.trim();
    if (!trimmed) return "";
    // Skip markdown code fences and horizontal rules
    if (/^`{3,}/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed)) return "";
    return trimmed
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s*/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/\*\*|__|`/g, "")
      .replace(/\s+/g, " ")
      .trim();
  };

  let latest = "";
  let prev = "";
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const norm = normalizeLine(rawLines[i] ?? "");
    if (!norm) continue;
    if (!latest) {
      latest = norm;
      if (latest.length >= 28) break;
    } else {
      prev = norm;
      break;
    }
  }

  let combined = prev ? `${prev} ${latest}` : latest;
  if (!combined) return "";

  if (combined.length > maxChars) {
    let slice = combined.slice(combined.length - maxChars);
    const firstSpace = slice.indexOf(" ");
    if (firstSpace > 0 && firstSpace < 24) {
      slice = slice.slice(firstSpace + 1);
    }
    combined = `… ${slice.trimStart()}`;
  }

  return combined;
}

function normalizeWorkFilePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw.trim().replace(/\\/g, "/");
  while (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  cleaned = cleaned.replace(/\/+$/, "");
  return cleaned || null;
}

export function summarizeWorkItems(items: MessageSegment[]): {
  summary: string;
  errorCount: number;
  toolCount: number;
  thinkCount: number;
} {
  let commands = 0;
  let subagents = 0;
  const readFiles = new Set<string>();
  let listings = 0;
  let searches = 0;
  const editedFiles = new Set<string>();
  const updatedArtifacts = new Set<string>();
  let compactions = 0;
  let otherTools = 0;
  let errorCount = 0;
  let toolCount = 0;
  let thinkCount = 0;
  let hasRouter = false;

  for (const item of items) {
    if (item.type === "router") {
      hasRouter = true;
      continue;
    }
    if (item.type === "think") {
      thinkCount++;
      continue;
    }
    if (item.type === "tool" && item.execution) {
      toolCount++;
      const status = item.execution.status;
      if (status === "error") errorCount++;
      const succeededOrRunning = status !== "error" && status !== "cancelled";
      const appliedEdit =
        status !== "error" && status !== "cancelled" && status !== "awaiting_approval";
      const args = item.execution.args ?? {};
      const rawName = item.execution.toolName || "";
      const name = rawName.includes("__") ? rawName.split("__").slice(1).join("__") : rawName;

      if (name === "spawn_subagent") {
        subagents++;
      } else if (name === "workspace_run" || name === "execute_skill_script") {
        commands++;
      } else if (name === "workspace_read" || name === "read_file" || name === "read_skill_file") {
        if (succeededOrRunning) {
          const key =
            normalizeWorkFilePath(name === "read_file" ? args.filename ?? args.path : args.path) ??
            `__read_${toolCount}`;
          readFiles.add(key);
        }
      } else if (name === "workspace_list" || name === "list_files") {
        listings++;
      } else if (name === "workspace_search" || name === "find_in_file") {
        searches++;
      } else if (
        name === "workspace_edit" ||
        name === "workspace_write" ||
        name === "workspace_delete" ||
        name === "workspace_rename" ||
        name === "write_file" ||
        name === "edit_file"
      ) {
        if (appliedEdit) {
          if (name === "workspace_rename") {
            const fromKey = normalizeWorkFilePath(args.from_path);
            const toKey = normalizeWorkFilePath(args.to_path);
            if (fromKey && editedFiles.has(fromKey)) {
              editedFiles.delete(fromKey);
            }
            editedFiles.add(toKey ?? fromKey ?? `__edit_${toolCount}`);
          } else {
            const key =
              normalizeWorkFilePath(
                name === "write_file" || name === "edit_file"
                  ? args.filename ?? args.path
                  : args.path,
              ) ?? `__edit_${toolCount}`;
            editedFiles.add(key);
          }
        }
      } else if (
        name === "create_artifact" ||
        name === "update_artifact" ||
        name === "present_artifact" ||
        name === "write_implementation_plan"
      ) {
        if (succeededOrRunning) {
          const key =
            normalizeWorkFilePath(
              name === "write_implementation_plan"
                ? "implementation_plan.md"
                : args.filename ?? args.path,
            ) ?? `__artifact_${toolCount}`;
          updatedArtifacts.add(key);
        }
      } else if (
        name === "checklist_set" ||
        name === "checklist_update" ||
        name === "checklist_get"
      ) {
        // Counted as planning/checklist steps
        otherTools++;
      } else if (name === "context_compaction") {
        compactions++;
      } else {
        otherTools++;
      }
    }
  }

  const readCount = readFiles.size;
  const editCount = editedFiles.size;
  const artifactCount = updatedArtifacts.size;

  const phrases: string[] = [];
  if (subagents > 0) phrases.push(`ran ${subagents} ${subagents === 1 ? "subagent" : "subagents"}`);
  if (commands > 0) phrases.push(`ran ${commands} ${commands === 1 ? "command" : "commands"}`);
  if (readCount > 0) phrases.push(`read ${readCount} ${readCount === 1 ? "file" : "files"}`);
  if (searches > 0) phrases.push(`searched ${searches === 1 ? "workspace" : `${searches} times`}`);
  if (listings > 0 && readCount === 0 && searches === 0) {
    phrases.push(listings === 1 ? "listed files" : `listed ${listings} folders`);
  }
  if (editCount > 0) phrases.push(`edited ${editCount} ${editCount === 1 ? "file" : "files"}`);
  if (artifactCount > 0) phrases.push(`updated ${artifactCount} ${artifactCount === 1 ? "artifact" : "artifacts"}`);
  if (compactions > 0) {
    phrases.push(compactions === 1 ? "compacted context" : `compacted context ${compactions} times`);
  }
  if (otherTools > 0) phrases.push(`used ${otherTools} ${otherTools === 1 ? "tool" : "tools"}`);

  if (phrases.length === 0) {
    if (hasRouter && thinkCount > 0) {
      return { summary: "Selected tools & thought", errorCount, toolCount, thinkCount };
    }
    if (thinkCount > 1) {
      return { summary: `${thinkCount} thought steps`, errorCount, toolCount, thinkCount };
    }
    return { summary: "Processed steps", errorCount, toolCount, thinkCount };
  }

  const joined = phrases.join(", ");
  return {
    summary: joined.charAt(0).toUpperCase() + joined.slice(1),
    errorCount,
    toolCount,
    thinkCount,
  };
}

interface RawContentToken {
  kind: "internal" | "text";
  tagType?: "notice" | "router" | "think" | "tool";
  rawText: string;
  innerThinkText?: string;
}

const ARTIFACT_CARD_TAG_RE = /<artifact-card\s+[^>]*?filename="([^"]*)"[^>]*?>\s*<\/artifact-card>/gi;
const ARTIFACT_PLACEHOLDER_RE = /\[artifact:\s*([^\]\n]+)\]/gi;

function findTagOutsideCode(
  str: string,
  tags: readonly string[],
  startPos: number,
  codeRanges: Array<[number, number]>,
): { pos: number; len: number; tag: string } | null {
  let searchFrom = startPos;
  while (searchFrom < str.length) {
    const p = str.indexOf("<", searchFrom);
    if (p === -1) return null;
    if (!isPosInsideRanges(p, codeRanges)) {
      for (const tag of tags) {
        if (str.length - p >= tag.length && str.slice(p, p + tag.length).toLowerCase() === tag) {
          return { pos: p, len: tag.length, tag };
        }
      }
    }
    searchFrom = p + 1;
  }
  return null;
}

function findClosingStructuredTag(str: string, closeTag: string, startPos: number): number {
  let searchFrom = startPos;
  while (searchFrom < str.length) {
    const p = str.indexOf("<", searchFrom);
    if (p === -1) return -1;
    if (str.length - p >= closeTag.length && str.slice(p, p + closeTag.length).toLowerCase() === closeTag) {
      return p;
    }
    searchFrom = p + 1;
  }
  return -1;
}

function tokenizeRawContentForEdit(raw: string): RawContentToken[] {
  if (!raw) return [];
  const codeRanges = computeCodeRanges(raw, false);
  const tokens: RawContentToken[] = [];
  const allOpenTags = [
    "<context_notice>",
    "<router_execution>",
    "<tool_execution>",
    ...OPEN_TAGS,
  ] as const;

  let pos = 0;
  let lastTagType: "notice" | "router" | "think" | "tool" | null = null;

  while (pos < raw.length) {
    const openHit = findTagOutsideCode(raw, allOpenTags, pos, codeRanges);
    const closeThinkHit = findTagOutsideCode(raw, CLOSE_TAGS, pos, codeRanges);

    if (closeThinkHit && (!openHit || closeThinkHit.pos < openHit.pos)) {
      const endOfClose = closeThinkHit.pos + closeThinkHit.len;
      if (lastTagType === null || lastTagType === "router") {
        tokens.push({
          kind: "internal",
          tagType: "think",
          rawText: raw.slice(pos, endOfClose),
          innerThinkText: raw.slice(pos, closeThinkHit.pos).trim(),
        });
        lastTagType = "think";
      } else {
        const priorText = raw.slice(pos, closeThinkHit.pos);
        if (priorText) {
          tokens.push({ kind: "text", rawText: priorText });
        }
      }
      pos = endOfClose;
      continue;
    }

    if (!openHit) {
      const tail = raw.slice(pos);
      if (tail) {
        tokens.push({ kind: "text", rawText: tail });
      }
      break;
    }

    if (openHit.pos > pos) {
      tokens.push({ kind: "text", rawText: raw.slice(pos, openHit.pos) });
    }

    if (
      openHit.tag === "<context_notice>" ||
      openHit.tag === "<router_execution>" ||
      openHit.tag === "<tool_execution>"
    ) {
      const tagType =
        openHit.tag === "<context_notice>"
          ? "notice"
          : openHit.tag === "<router_execution>"
            ? "router"
            : "tool";
      const closeTag =
        tagType === "notice"
          ? "</context_notice>"
          : tagType === "router"
            ? "</router_execution>"
            : "</tool_execution>";
      const endIdx = findClosingStructuredTag(raw, closeTag, openHit.pos + openHit.len);
      if (endIdx === -1) {
        tokens.push({ kind: "internal", tagType, rawText: raw.slice(openHit.pos) });
        pos = raw.length;
        lastTagType = tagType;
        break;
      }
      const blockEnd = endIdx + closeTag.length;
      tokens.push({ kind: "internal", tagType, rawText: raw.slice(openHit.pos, blockEnd) });
      pos = blockEnd;
      lastTagType = tagType;
    } else {
      const contentStart = openHit.pos + openHit.len;
      const closeInfo = findTagOutsideCode(raw, CLOSE_TAGS, contentStart, codeRanges);
      if (!closeInfo) {
        tokens.push({
          kind: "internal",
          tagType: "think",
          rawText: raw.slice(openHit.pos),
          innerThinkText: raw.slice(contentStart).trim(),
        });
        pos = raw.length;
        lastTagType = "think";
        break;
      }
      const blockEnd = closeInfo.pos + closeInfo.len;
      tokens.push({
        kind: "internal",
        tagType: "think",
        rawText: raw.slice(openHit.pos, blockEnd),
        innerThinkText: raw.slice(contentStart, closeInfo.pos).trim(),
      });
      pos = blockEnd;
      lastTagType = "think";
    }
  }

  return tokens;
}

function replaceArtifactCardsOutsideCode(text: string): string {
  if (!text) return text;
  const codeRanges = computeCodeRanges(text);
  return text.replace(ARTIFACT_CARD_TAG_RE, (match, filename: string, offset: number) => {
    if (isPosInsideRanges(offset, codeRanges)) {
      return match;
    }
    return `[artifact: ${filename}]`;
  });
}

function extractArtifactCardsFromTextTokens(tokens: RawContentToken[]): {
  queues: Map<string, string[]>;
  lastByKey: Map<string, string>;
} {
  const queues = new Map<string, string[]>();
  const lastByKey = new Map<string, string>();
  for (const tok of tokens) {
    if (tok.kind !== "text") continue;
    const codeRanges = computeCodeRanges(tok.rawText);
    const re = new RegExp(ARTIFACT_CARD_TAG_RE.source, "gi");
    let m: RegExpExecArray | null;
    while ((m = re.exec(tok.rawText)) !== null) {
      if (isPosInsideRanges(m.index, codeRanges)) continue;
      const key = (m[1] || "").trim().toLowerCase();
      if (!key) continue;
      const list = queues.get(key) ?? [];
      list.push(m[0]);
      queues.set(key, list);
      lastByKey.set(key, m[0]);
    }
  }
  return { queues, lastByKey };
}

function restoreArtifactCardsOutsideCode(
  text: string,
  cards: { queues: Map<string, string[]>; lastByKey: Map<string, string> },
): string {
  if (!text || cards.lastByKey.size === 0) return text;
  const codeRanges = computeCodeRanges(text);
  return text.replace(ARTIFACT_PLACEHOLDER_RE, (match, rawFilename: string, offset: number) => {
    if (isPosInsideRanges(offset, codeRanges)) {
      return match;
    }
    const key = String(rawFilename || "").trim().toLowerCase();
    const queue = cards.queues.get(key);
    if (queue && queue.length > 0) {
      return queue.shift()!;
    }
    return cards.lastByKey.get(key) ?? match;
  });
}

function stripInternalTagsOutsideCode(text: string): string {
  if (!text) return "";
  const tokens = tokenizeRawContentForEdit(text);
  return tokens
    .filter((t) => t.kind === "text")
    .map((t) => t.rawText)
    .join("");
}

/**
 * Strips internal `<router_execution>`, `<think>`, and `<tool_execution>` blocks,
 * converting `<artifact-card>` tags back to `[artifact: filename]` placeholders.
 * Respects fenced code blocks, inline code, and `<tool_execution>` boundaries.
 * Used for clean clipboard copying and message editing.
 */
export function getCleanVisibleText(
  rawContent: string,
  fallbackThinking?: string,
  options?: { includeThinkingFallback?: boolean },
): string {
  const includeThinkingFallback = options?.includeThinkingFallback ?? true;
  if (!rawContent) {
    return includeThinkingFallback ? (fallbackThinking ?? "") : "";
  }

  const visibleRaw = stripInternalTagsOutsideCode(rawContent);
  const cleaned = replaceArtifactCardsOutsideCode(visibleRaw).trim();

  if (!cleaned && fallbackThinking && includeThinkingFallback) {
    return fallbackThinking.trim();
  }
  return cleaned;
}

/**
 * Reconstructs the stored assistant message content after the user edits the visible text,
 * preserving `<router_execution>`, `<think>`, and `<tool_execution>` blocks in their original
 * chronological order without corrupting code blocks, duplicating thinking-only messages,
 * or losing `<artifact-card>` tags.
 */
export function reconstructEditedMessageContent(
  originalRawContent: string,
  newVisibleText: string,
  loadedThinkingContent?: string,
): string {
  const raw = originalRawContent || "";
  const tokens = tokenizeRawContentForEdit(raw);
  const artifactCards = extractArtifactCardsFromTextTokens(tokens);

  // Strip internal tags pasted into newVisibleText only outside code blocks/inline code
  let cleanUserEdit = stripInternalTagsOutsideCode(newVisibleText || "").trim();
  cleanUserEdit = restoreArtifactCardsOutsideCode(cleanUserEdit, artifactCards).trim();

  const textTokenIndices: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind === "text" && tokens[i].rawText.trim().length > 0) {
      textTokenIndices.push(i);
    }
  }
  const hasOriginalVisibleText = textTokenIndices.length > 0;

  // Prevent thinking-only message duplication if a caller passed fallback thinking as newVisibleText
  if (!hasOriginalVisibleText && cleanUserEdit) {
    const thinkTexts = tokens
      .filter((t) => t.kind === "internal" && t.tagType === "think")
      .map((t) => t.innerThinkText ?? "")
      .filter((t) => t.length > 0);
    const combinedThink = thinkTexts.join("\n\n---\n\n").trim();
    const trimmedLoaded = loadedThinkingContent?.trim() ?? "";
    if (
      (trimmedLoaded && cleanUserEdit === trimmedLoaded) ||
      (combinedThink && cleanUserEdit === combinedThink) ||
      (thinkTexts.length === 1 && cleanUserEdit === thinkTexts[0])
    ) {
      cleanUserEdit = "";
    }
  }

  // If no <think> tags exist in raw content, preserve pre-parsed loadedThinkingContent
  // (after leading notice/router blocks, before tool/text blocks) unless user wrote a <think> tag outside code.
  const hasThinkInRaw = tokens.some((t) => t.kind === "internal" && t.tagType === "think");
  const editCodeRanges = computeCodeRanges(newVisibleText || "");
  const userHasThinkTagOutsideCode = Boolean(
    findTagOutsideCode(newVisibleText || "", OPEN_TAGS, 0, editCodeRanges),
  );
  if (!hasThinkInRaw && loadedThinkingContent && !userHasThinkTagOutsideCode) {
    let insertIdx = 0;
    while (
      insertIdx < tokens.length &&
      tokens[insertIdx].kind === "internal" &&
      (tokens[insertIdx].tagType === "notice" || tokens[insertIdx].tagType === "router")
    ) {
      insertIdx++;
    }
    tokens.splice(insertIdx, 0, {
      kind: "internal",
      tagType: "think",
      rawText: `<think>\n${loadedThinkingContent}\n</think>`,
      innerThinkText: loadedThinkingContent.trim(),
    });
    // Adjust indices after insertion
    for (let i = 0; i < textTokenIndices.length; i++) {
      if (textTokenIndices[i] >= insertIdx) {
        textTokenIndices[i]++;
      }
    }
  }

  // Build output chunks in chronological order
  const outputChunks: string[] = [];

  if (!cleanUserEdit) {
    for (const tok of tokens) {
      if (tok.kind === "internal") {
        outputChunks.push(tok.rawText);
      }
    }
    return outputChunks.join("\n");
  }

  if (textTokenIndices.length === 0) {
    for (const tok of tokens) {
      if (tok.kind === "internal") {
        if (
          tok.tagType === "think" &&
          !/<\/(?:think|thought|reason|reasoning)>\s*$/i.test(tok.rawText)
        ) {
          outputChunks.push(`${tok.rawText}\n</think>`);
        } else {
          outputChunks.push(tok.rawText);
        }
      }
    }
    outputChunks.push(cleanUserEdit);
    return outputChunks.join("\n");
  }

  if (textTokenIndices.length === 1) {
    const singleIdx = textTokenIndices[0];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (i === singleIdx) {
        outputChunks.push(cleanUserEdit);
      } else if (tok.kind === "internal") {
        if (
          tok.tagType === "think" &&
          i < singleIdx &&
          !/<\/(?:think|thought|reason|reasoning)>\s*$/i.test(tok.rawText)
        ) {
          outputChunks.push(`${tok.rawText}\n</think>`);
        } else {
          outputChunks.push(tok.rawText);
        }
      }
    }
    return outputChunks.join("\n");
  }

  // Multiple visible text segments (e.g., intermediate notes + final reply):
  // Keep unchanged leading text segments in place; place edited remainder in the last text slot.
  let remaining = cleanUserEdit;
  const keptTextOverrides = new Map<number, string>();
  let prefixMatching = true;

  for (let k = 0; k < textTokenIndices.length - 1; k++) {
    const idx = textTokenIndices[k];
    if (!prefixMatching) continue;
    const origChunk = tokens[idx].rawText.trim();
    if (
      origChunk &&
      remaining.startsWith(origChunk) &&
      (remaining.length === origChunk.length || /\s/.test(remaining[origChunk.length]))
    ) {
      keptTextOverrides.set(idx, origChunk);
      remaining = remaining.slice(origChunk.length).trimStart();
    } else {
      prefixMatching = false;
    }
  }

  const lastTextIdx = textTokenIndices[textTokenIndices.length - 1];
  if (remaining) {
    keptTextOverrides.set(lastTextIdx, remaining);
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "internal") {
      outputChunks.push(tok.rawText);
    } else if (keptTextOverrides.has(i)) {
      outputChunks.push(keptTextOverrides.get(i)!);
    }
  }

  return outputChunks.join("\n");
}

import crypto from "node:crypto";
import db from "../db.js";
import type { ApiAdapter, BuildRequestParams } from "../adapters/types.js";
import {
  estimateMessagesTokens,
  estimateTokens,
  partitionMessageGroups,
} from "./contextWindow.js";

export interface ConversationCompactionRecord {
  id: string;
  conversationId: string;
  throughMessageId: string;
  summary: string;
  originalTokens: number;
  summaryTokens: number;
  createdAt: number;
}

const COMPACTION_SYSTEM_PROMPT = `You are a technical context compaction assistant. Summarize the conversation history and agentic work below into a concise, high-signal checkpoint so the main assistant can continue seamlessly without losing track of work.

Include only concrete, actionable state under these headings:
- **User Goal**: The original request and any updated requirements or constraints.
- **Completed Work & Decisions**: Key architectural choices, implemented changes, and verified facts.
- **Files & Artifacts**: Exact file paths created, modified, or inspected (and current status).
- **Errors & Open Issues**: Unresolved bugs, failed commands, or constraints discovered.
- **Next Steps**: What still remains to be done right now.

Be factual, dense, and concise. Preserve exact file paths, identifiers, and error messages. Do not include conversational filler.`;

export function getLatestConversationCompaction(
  conversationId: string,
  branchMessageIds: string[]
): ConversationCompactionRecord | null {
  if (!conversationId || branchMessageIds.length === 0) return null;
  const branchSet = new Set(branchMessageIds);
  const rows = db
    .prepare<
      [string],
      {
        id: string;
        conversation_id: string;
        through_message_id: string;
        summary: string;
        original_tokens: number;
        summary_tokens: number;
        created_at: number;
      }
    >(
      "SELECT * FROM conversation_compactions WHERE conversation_id = ? ORDER BY created_at DESC"
    )
    .all(conversationId);

  for (const row of rows) {
    if (branchSet.has(row.through_message_id)) {
      return {
        id: row.id,
        conversationId: row.conversation_id,
        throughMessageId: row.through_message_id,
        summary: row.summary,
        originalTokens: row.original_tokens,
        summaryTokens: row.summary_tokens,
        createdAt: row.created_at,
      };
    }
  }
  return null;
}

export function saveConversationCompaction(params: {
  conversationId: string;
  throughMessageId: string;
  summary: string;
  originalTokens: number;
  summaryTokens: number;
}): ConversationCompactionRecord {
  const id = crypto.randomUUID();
  const now = Date.now();
  const row = db.prepare<
    [string, string, string, string, number, number, number],
    { id: string }
  >(
    `INSERT INTO conversation_compactions
      (id, conversation_id, through_message_id, summary, original_tokens, summary_tokens, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id, through_message_id) DO UPDATE SET
      summary = excluded.summary,
      original_tokens = excluded.original_tokens,
      summary_tokens = excluded.summary_tokens,
      created_at = excluded.created_at
     RETURNING id`
  ).get(
    id,
    params.conversationId,
    params.throughMessageId,
    params.summary,
    params.originalTokens,
    params.summaryTokens,
    now
  );

  return {
    id: row?.id ?? id,
    conversationId: params.conversationId,
    throughMessageId: params.throughMessageId,
    summary: params.summary,
    originalTokens: params.originalTokens,
    summaryTokens: params.summaryTokens,
    createdAt: now,
  };
}

export function buildCompactionSummaryMessages(summary: string): any[] {
  return [
    {
      role: "user",
      _isCompactionSummary: true,
      content: `<conversation_compaction_summary>\nThe earlier portion of this conversation was automatically compacted to stay within the context window:\n\n${summary.trim()}\n</conversation_compaction_summary>`,
    },
    {
      role: "assistant",
      _isCompactionSummary: true,
      content: "Understood. I have the compacted context and will continue seamlessly from here.",
    },
  ];
}

/**
 * Replaces messages from the first non-system message through `compaction.throughMessageId`
 * with the persisted compaction summary checkpoint while preserving leading system prompts
 * and all subsequent messages after the checkpoint.
 */
export function applyPersistedCompactionToMessages(
  messages: any[],
  compaction: ConversationCompactionRecord
): { messages: any[]; applied: boolean } {
  const throughIdx = messages.findIndex(
    (m) => typeof m?.id === "string" && m.id === compaction.throughMessageId
  );
  if (throughIdx === -1) {
    return { messages, applied: false };
  }

  // Keep leading system messages intact
  let firstNonSystem = 0;
  while (firstNonSystem < messages.length && messages[firstNonSystem]?.role === "system") {
    firstNonSystem++;
  }
  if (throughIdx < firstNonSystem) {
    return { messages, applied: false };
  }

  // Only replace if there is at least one message after the checkpoint
  // or the compacted span itself is larger than the summary
  const systemPrefix = messages.slice(0, firstNonSystem);
  const tail = messages.slice(throughIdx + 1);
  const summaryMsgs = buildCompactionSummaryMessages(compaction.summary);
  return {
    messages: [...systemPrefix, ...summaryMsgs, ...tail],
    applied: true,
  };
}

export function isUpstreamContextLengthError(status: number, bodyText: string): boolean {
  if (status < 400 || status >= 500 && status !== 500) return false;
  const lower = (bodyText || "").toLowerCase();
  return (
    lower.includes("context_length_exceeded") ||
    lower.includes("maximum context length") ||
    lower.includes("exceeds the context") ||
    lower.includes("context length") ||
    lower.includes("too many tokens") ||
    lower.includes("prompt is too long") ||
    lower.includes("input is too long") ||
    lower.includes("exceeds the available context size") ||
    lower.includes("n_ctx")
  );
}

function serializeMessageForCompaction(msg: any, maxCharsPerMessage = 2400): string {
  const role = String(msg?.role || "unknown").toUpperCase();
  const parts: string[] = [];

  if (typeof msg?.content === "string" && msg.content.trim()) {
    const cleaned = msg.content
      .replace(/<(?:think|thought|reason|reasoning)>[\s\S]*?<\/(?:think|thought|reason|reasoning)>/gi, "")
      .trim();
    if (cleaned) {
      parts.push(
        cleaned.length > maxCharsPerMessage
          ? `${cleaned.slice(0, Math.floor(maxCharsPerMessage * 0.65))}\n...[omitted ${cleaned.length - maxCharsPerMessage} chars]...\n${cleaned.slice(-Math.floor(maxCharsPerMessage * 0.35))}`
          : cleaned
      );
    }
  } else if (Array.isArray(msg?.content)) {
    const textBits: string[] = [];
    let mediaCount = 0;
    for (const item of msg.content) {
      if (item?.type === "text" && typeof item.text === "string" && item.text.trim()) {
        textBits.push(item.text.trim());
      } else if (item?.type === "image_url" || item?.type === "input_audio") {
        mediaCount++;
      }
    }
    const joined = textBits.join("\n");
    if (joined) {
      parts.push(
        joined.length > maxCharsPerMessage ? `${joined.slice(0, maxCharsPerMessage)}...` : joined
      );
    }
    if (mediaCount > 0) {
      parts.push(`[${mediaCount} attached media item(s)]`);
    }
  }

  if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) {
    const calls = msg.tool_calls
      .map((tc: any) => {
        const name = tc?.function?.name || "tool";
        const rawArgs =
          typeof tc?.function?.arguments === "string"
            ? tc.function.arguments
            : JSON.stringify(tc?.function?.arguments || {});
        return `${name}(${rawArgs.length > 200 ? rawArgs.slice(0, 200) + "..." : rawArgs})`;
      })
      .join(", ");
    parts.push(`[Tool calls: ${calls}]`);
  }

  if (msg?.role === "tool" && msg?.name) {
    return `[TOOL RESULT: ${msg.name}]\n${parts.join("\n")}`;
  }

  return `[${role}]\n${parts.join("\n")}`;
}

export interface CompactWithLLMResult {
  summary: string;
  compactedMessages: any[];
  originalTokens: number;
  summaryTokens: number;
  throughMessageId: string | null;
}

/**
 * Summarizes older non-system groups via the active model so a long conversation or
 * multi-round agentic turn can continue cleanly without getting cut short.
 */
export async function compactMessagesWithLLM(opts: {
  messages: any[];
  adapter: ApiAdapter;
  backend: BuildRequestParams["backend"];
  modelId: string;
  extraParams?: Record<string, any>;
  promptBudget: number;
  keepRecentGroups?: number;
  abortSignal?: AbortSignal;
  onStart?: () => void;
}): Promise<CompactWithLLMResult | null> {
  const {
    messages,
    adapter,
    backend,
    modelId,
    extraParams = {},
    promptBudget,
    keepRecentGroups = 2,
    abortSignal,
    onStart,
  } = opts;

  if (abortSignal?.aborted) return null;

  const groups = partitionMessageGroups(messages);
  const systemGroups = groups.filter((g) => g.kind === "system");
  const nonSystemGroups = groups.filter((g) => g.kind !== "system");

  // Need at least 2 non-system groups (something older to summarize + tail to keep)
  const keepCount = Math.min(Math.max(1, keepRecentGroups), Math.max(1, nonSystemGroups.length - 1));
  if (nonSystemGroups.length <= keepCount) {
    return null;
  }

  const groupsToCompact = nonSystemGroups.slice(0, nonSystemGroups.length - keepCount);
  const groupsToKeep = nonSystemGroups.slice(nonSystemGroups.length - keepCount);

  const compactMsgs = groupsToCompact.flatMap((g) => g.messages);
  const originalTokens = estimateMessagesTokens(compactMsgs);
  if (originalTokens < 400) return null;

  // Find the latest persisted DB message ID covered by groupsToCompact (for SQLite checkpointing)
  let throughMessageId: string | null = null;
  for (let i = compactMsgs.length - 1; i >= 0; i--) {
    if (typeof compactMsgs[i]?.id === "string" && compactMsgs[i].id) {
      throughMessageId = compactMsgs[i].id;
      break;
    }
  }

  // Build transcript capped safely inside the active model's prompt budget
  const maxTranscriptChars = Math.max(
    4000,
    Math.min(48_000, Math.floor(promptBudget * 2.2))
  );
  const perMsgCap = Math.max(600, Math.floor(maxTranscriptChars / Math.max(1, compactMsgs.length)));
  const serializedEntries: string[] = [];
  let charTotal = 0;
  for (const m of compactMsgs) {
    const entry = serializeMessageForCompaction(m, perMsgCap);
    if (!entry.trim()) continue;
    if (charTotal + entry.length > maxTranscriptChars) {
      const remaining = maxTranscriptChars - charTotal;
      if (remaining > 200) {
        serializedEntries.push(entry.slice(0, remaining) + "\n...[truncated]");
      }
      break;
    }
    serializedEntries.push(entry);
    charTotal += entry.length + 2;
  }

  const transcript = serializedEntries.join("\n\n");
  if (!transcript.trim()) return null;

  onStart?.();

  // Strip tools & reasoning overrides for a fast, clean summary call
  const summaryExtraParams: Record<string, any> = { ...extraParams };
  delete summaryExtraParams.tools;
  delete summaryExtraParams.tool_choice;
  delete summaryExtraParams.reasoning_effort;
  delete summaryExtraParams.reasoning;
  summaryExtraParams.max_tokens = Math.min(1536, Math.max(512, Math.floor(promptBudget * 0.22)));

  const summaryMessages = [
    { role: "system", content: COMPACTION_SYSTEM_PROMPT },
    {
      role: "user",
      content: `Compact the following conversation/work transcript into a concise structured checkpoint:\n\n${transcript}`,
    },
  ];

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), 45_000);
  const onParentAbort = () => timeoutController.abort();
  abortSignal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const reqConfig = await adapter.buildRequest({
      backend,
      modelId,
      messages: summaryMessages,
      extraParams: summaryExtraParams,
      temperature: 0.2,
    });
    const res = await fetch(reqConfig.url, {
      ...reqConfig.init,
      signal: timeoutController.signal,
    });
    if (!res.ok || !res.body) {
      return null;
    }

    const parser = adapter.createStreamParser();
    const reader = res.body.getReader();
    let collected = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        const tailEvents = parser("", true);
        for (const ev of tailEvents) {
          if (ev.delta) collected += ev.delta;
        }
        break;
      }
      const events = parser(Buffer.from(value));
      for (const ev of events) {
        if (ev.delta) collected += ev.delta;
      }
    }

    const cleanedSummary = collected
      .replace(/<(?:think|thought|reason|reasoning)>[\s\S]*?<\/(?:think|thought|reason|reasoning)>/gi, "")
      .replace(/<(?:think|thought|reason|reasoning)>[\s\S]*$/gi, "")
      .trim();

    if (!cleanedSummary || cleanedSummary.length < 20) {
      return null;
    }

    const summaryMsgs = buildCompactionSummaryMessages(cleanedSummary);
    const summaryTokens = estimateMessagesTokens(summaryMsgs);

    // Ensure compaction actually saved meaningful tokens
    if (summaryTokens >= originalTokens) {
      return null;
    }

    const compactedMessages = [
      ...systemGroups.flatMap((g) => g.messages),
      ...summaryMsgs,
      ...groupsToKeep.flatMap((g) => g.messages),
    ];

    return {
      summary: cleanedSummary,
      compactedMessages,
      originalTokens,
      summaryTokens,
      throughMessageId,
    };
  } catch (err) {
    console.warn("[contextCompaction] LLM compaction call failed, falling back to deterministic trim:", err);
    return null;
  } finally {
    clearTimeout(timer);
    abortSignal?.removeEventListener("abort", onParentAbort);
  }
}

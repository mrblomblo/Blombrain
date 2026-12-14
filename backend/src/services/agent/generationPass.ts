import { Readable } from "node:stream";
import type { ApiAdapter, StreamEvent } from "../../adapters/types.js";
import type { StreamLoopDetection, StreamLoopDetector } from "./loopDetector.js";

export const THINK_TAGS = ["think", "thought", "reason", "reasoning"];

export function closeUnclosedTags(content: string, tags: string[] = THINK_TAGS): string {
  if (!content) return content;
  // Ignore tags inside structured transcript blocks, fenced code blocks, and inline code spans
  const stripped = content
    .replace(/<router_execution>[\s\S]*?<\/router_execution>/gi, "")
    .replace(/<tool_execution>[\s\S]*?<\/tool_execution>/gi, "")
    .replace(/<context_notice>[\s\S]*?<\/context_notice>/gi, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "");

  const tagPattern = new RegExp(`<(\\/?)(?:${tags.join("|")})>`, "gi");
  let inThink = false;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(stripped)) !== null) {
    inThink = match[1] !== "/";
  }
  return inThink ? `${content}\n</think>\n` : content;
}

export function isCompleteJson(text: string): boolean {
  if (!text) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function sanitizeMessagesForProvider(messages: any[]): any[] {
  return messages.map((msg) => {
    if (!msg || typeof msg !== "object") return msg;
    const clean: Record<string, any> = {};
    for (const [k, v] of Object.entries(msg)) {
      if (k.startsWith("_") || k === "id" || k === "attachments") continue;
      clean[k] = v;
    }
    return clean;
  });
}

export function extractTextToolCalls(
  text: string,
  allowedToolNames?: Set<string>
): { cleanContent: string; toolCalls: any[] } {
  let cleanContent = text;
  const toolCalls: any[] = [];

  // Protect fenced code blocks and inline code so tool syntax discussed in prose/code is not executed
  const codePlaceholders: string[] = [];
  cleanContent = cleanContent.replace(/```[\s\S]*?```|`[^`\n]+`/g, (match) => {
    const idx = codePlaceholders.length;
    codePlaceholders.push(match);
    return `__CODE_BLOCK_${idx}__`;
  });

  // Strip common internal junk tokens
  cleanContent = cleanContent.replace(/<\|?channel\|?>/gi, "");

  // 1. Match XML tags like <execute_skill_script ... />
  const xmlRegex = /<execute_skill_script\s+([^>]*?)(?:\/>|>(?:[\s\S]*?<\/execute_skill_script>)?)/gi;
  cleanContent = cleanContent.replace(xmlRegex, (match: string, attrString: string) => {
    try {
      const toolName = "execute_skill_script";
      if (allowedToolNames && !allowedToolNames.has(toolName)) {
        return match;
      }
      const args: any = {};
      const attrRegex = /([a-zA-Z0-9_-]+)=("[^"]*"|'[^']*'|\[[^\]]*\])/g;
      let attrMatch;
      while ((attrMatch = attrRegex.exec(attrString)) !== null) {
        const key = attrMatch[1];
        const valStr = attrMatch[2];
        if (valStr.startsWith('"') || valStr.startsWith("'")) {
          args[key] = valStr.slice(1, -1);
        } else if (valStr.startsWith("[")) {
          args[key] = JSON.parse(valStr.replace(/'/g, '"'));
        }
      }
      if (Object.keys(args).length > 0) {
        toolCalls.push({
          id: `fallback_xml_${Date.now()}_${toolCalls.length}`,
          name: toolName,
          arguments: args,
        });
        return "";
      }
    } catch (e) {
      console.warn("[chat] Failed to parse XML execute_skill_script tag:", e);
    }
    return match;
  });

  // 2. Match standard JSON tool-call blocks emitted by providers as text.
  const jsonToolRegex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  cleanContent = cleanContent.replace(jsonToolRegex, (match: string, jsonText: string) => {
    const trimmedJson = jsonText.trim();
    if (!trimmedJson.startsWith("{") && !trimmedJson.startsWith("[")) {
      return match;
    }
    try {
      const parsed = JSON.parse(trimmedJson);
      const functionCall =
        parsed?.function && typeof parsed.function === "object"
          ? parsed.function
          : parsed;
      const toolName =
        (typeof functionCall?.name === "string" && functionCall.name) ||
        (typeof functionCall?.tool === "string" && functionCall.tool) ||
        (typeof functionCall?.tool_name === "string" && functionCall.tool_name) ||
        (typeof parsed?.tool === "string" && parsed.tool) ||
        (typeof parsed?.tool_name === "string" && parsed.tool_name);
      if (!toolName || (allowedToolNames && !allowedToolNames.has(toolName))) {
        return match;
      }

      const rawArgs =
        functionCall?.arguments ??
        functionCall?.args ??
        functionCall?.parameters ??
        parsed?.arguments ??
        parsed?.args ??
        parsed?.parameters ??
        {};
      const args = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        return match;
      }

      toolCalls.push({
        id: `fallback_json_${Date.now()}_${toolCalls.length}`,
        name: toolName,
        arguments: args,
      });
      return "";
    } catch (e) {
      console.warn("[chat] Failed to parse JSON <tool_call> tag:", e);
    }
    return match;
  });

  // 3. Match raw tool call tags like <|tool_call>call:func{...}<tool_call|> or <|tool_call|>call:func{...}<|tool_call|>
  const rawTagRegex = /<\|?tool_call\|?>\s*call:([a-zA-Z0-9_-]+)\s*(\{[\s\S]*?\})\s*<\|?\/?tool_call\|?>?(?:<\|?tool_response\|?>?)?/gi;
  cleanContent = cleanContent.replace(rawTagRegex, (match: string, toolName: string, jsonArgs: string) => {
    try {
      if (allowedToolNames && !allowedToolNames.has(toolName)) {
        return match;
      }
      let sanitizedJson = jsonArgs;
      const strings: string[] = [];

      // 1. Extract strings, escaping them safely and replacing with placeholders
      sanitizedJson = sanitizedJson.replace(/<\|"\|>([\s\S]*?)<\|"\|>/g, (_m: string, innerText: string) => {
        strings.push(innerText);
        return `"__STR_${strings.length - 1}__"`;
      });

      // 2. Quote structural unquoted keys safely (now that string literals are hidden)
      sanitizedJson = sanitizedJson.replace(/([{,]\s*)([a-zA-Z0-9_-]+)\s*:/g, '$1"$2":');

      // 3. Put strings back with proper JSON escaping
      sanitizedJson = sanitizedJson.replace(/"__STR_(\d+)__"/g, (_m: string, idxStr: string) => {
        const text = strings[parseInt(idxStr, 10)];
        let escaped = text.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
        escaped = escaped.replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
        return '"' + escaped + '"';
      });

      const parsedArgs = JSON.parse(sanitizedJson);
      toolCalls.push({
        id: `fallback_raw_${Date.now()}_${toolCalls.length}`,
        name: toolName,
        arguments: parsedArgs,
      });
      return "";
    } catch (e) {
      console.warn("[chat] Failed to parse raw tool_call tag:", e);
    }
    return match;
  });

  // 4. Match Qwen-style XML tool calls: <tool_call><function=name><parameter=k>v</parameter></function></tool_call>
  const qwenXmlToolRegex = /<tool_call>\s*<function=([a-zA-Z0-9_-]+)>([\s\S]*?)<\/function>\s*<\/tool_call>/gi;
  cleanContent = cleanContent.replace(qwenXmlToolRegex, (match: string, toolName: string, body: string) => {
    try {
      if (allowedToolNames && !allowedToolNames.has(toolName)) {
        return match;
      }
      const args: Record<string, any> = {};
      const paramRegex = /<parameter=([a-zA-Z0-9_-]+)>([\s\S]*?)<\/parameter>/gi;
      let pMatch: RegExpExecArray | null;
      while ((pMatch = paramRegex.exec(body)) !== null) {
        const key = pMatch[1].trim();
        const rawVal = pMatch[2].replace(/^\r?\n/, "").replace(/\r?\n$/, "");
        const trimmed = rawVal.trim();
        if (trimmed === "true") args[key] = true;
        else if (trimmed === "false") args[key] = false;
        else if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) args[key] = Number(trimmed);
        else if (
          (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
          (trimmed.startsWith("[") && trimmed.endsWith("]"))
        ) {
          try {
            args[key] = JSON.parse(trimmed);
          } catch {
            args[key] = rawVal;
          }
        } else {
          args[key] = rawVal;
        }
      }
      toolCalls.push({
        id: `fallback_qwen_xml_${Date.now()}_${toolCalls.length}`,
        name: toolName,
        arguments: args,
      });
      return "";
    } catch (e) {
      console.warn("[chat] Failed to parse Qwen XML tool_call tag:", e);
    }
    return match;
  });

  // Restore protected code blocks
  codePlaceholders.forEach((block, idx) => {
    cleanContent = cleanContent.replace(`__CODE_BLOCK_${idx}__`, () => block);
  });

  return { cleanContent: cleanContent.trim(), toolCalls };
}

export function hasRequiredApprovalToolArgs(name: string, args: Record<string, any>): boolean {
  switch (name) {
    case "workspace_write":
      return typeof args.path === "string" && typeof args.content === "string";
    case "workspace_edit":
      return (
        typeof args.path === "string" &&
        (Array.isArray(args.edits) ||
          (typeof args.old_text === "string" && typeof args.new_text === "string"))
      );
    case "workspace_delete":
      return typeof args.path === "string";
    case "workspace_rename":
      return typeof args.from_path === "string" && typeof args.to_path === "string";
    case "workspace_run":
      return typeof args.command === "string";
    case "spawn_subagent":
      return (
        typeof args.title === "string" &&
        args.title.trim().length > 0 &&
        typeof args.instructions === "string" &&
        args.instructions.trim().length > 0
      );
    default:
      return false;
  }
}

export interface GenerationPassToolCall {
  id?: string;
  name: string;
  arguments: Record<string, any>;
  parseError?: string;
}

export interface GenerationPassResult {
  content: string;
  reasoning: string;
  toolCalls: GenerationPassToolCall[];
  usageStats?: any;
  /** Pure decode / token generation duration in ms (excludes prompt prefill / TTFT). */
  generationMs?: number;
  streamError?: string;
  httpStatus?: number;
  doneReason?: string;
  reasoningMode: "oob" | "inband" | null;
  loopDetected?: StreamLoopDetection;
  /** True when the pass was cut short by a manual "break the loop" request. */
  interrupted?: boolean;
}

export interface RunGenerationPassOptions {
  adapter: ApiAdapter;
  buildParams: any;
  abortController: AbortController;
  onChunk: (sseChunk: string) => void;
  stripPrefix?: string;
  allocateCallId?: (rawId: string | undefined, idx: number) => string;
  loopDetector?: StreamLoopDetector;
  /** Aborting this signal ends only the current pass and flags `interrupted` on the result. */
  interruptSignal?: AbortSignal;
  onToolCallStreaming?: (info: {
    callId: string;
    name: string;
    argsBytes: number;
    partialPath?: string;
  }) => void;
  onToolCallReady?: (info: {
    id: string;
    name: string;
    arguments: Record<string, any>;
  }) => void;
}

/** Run a single streaming generation pass, collecting all content + tool calls. */
export async function runGenerationPass(opts: RunGenerationPassOptions): Promise<GenerationPassResult> {
  const {
    adapter,
    buildParams,
    abortController,
    onChunk,
    stripPrefix,
    allocateCallId,
    loopDetector,
    interruptSignal,
    onToolCallStreaming,
    onToolCallReady,
  } = opts;

  let reqConfig;
  try {
    reqConfig = await adapter.buildRequest({
      ...buildParams,
      messages: sanitizeMessagesForProvider(buildParams.messages),
    });
  } catch (err) {
    return { content: "", reasoning: "", toolCalls: [], streamError: `Adapter failed: ${err instanceof Error ? err.message : err}`, reasoningMode: null };
  }

  // Per-pass child AbortController so a loop abort terminates only this HTTP stream
  // without aborting the parent turn or subagent AbortController.
  const passAbortController = new AbortController();
  let interrupted = false;
  const forwardParentAbort = () => {
    if (!passAbortController.signal.aborted) passAbortController.abort();
  };
  // Manual "break the loop" request: aborts only this pass, never the parent turn/subagent.
  const onInterrupt = () => {
    interrupted = true;
    if (!passAbortController.signal.aborted) passAbortController.abort();
  };
  const detachSignals = () => {
    abortController.signal.removeEventListener("abort", forwardParentAbort);
    interruptSignal?.removeEventListener("abort", onInterrupt);
  };
  if (abortController.signal.aborted) {
    passAbortController.abort();
  } else {
    abortController.signal.addEventListener("abort", forwardParentAbort, { once: true });
  }
  if (interruptSignal) {
    if (interruptSignal.aborted) {
      onInterrupt();
    } else {
      interruptSignal.addEventListener("abort", onInterrupt, { once: true });
    }
  }

  let upstream: Response;
  try {
    upstream = await fetch(reqConfig.url, { ...reqConfig.init, signal: passAbortController.signal });
  } catch (err) {
    detachSignals();
    if ((err as any)?.name === "AbortError") {
      return { content: "", reasoning: "", toolCalls: [], reasoningMode: null, ...(interrupted ? { interrupted: true } : {}) };
    }
    return { content: "", reasoning: "", toolCalls: [], streamError: `Couldn't reach backend: ${err instanceof Error ? err.message : err}`, reasoningMode: null };
  }

  if (!upstream.ok || !upstream.body) {
    detachSignals();
    const text = await upstream.text().catch(() => "");
    return { content: "", reasoning: "", toolCalls: [], streamError: text || upstream.statusText, httpStatus: upstream.status, reasoningMode: null };
  }

  const nodeStream = Readable.fromWeb(upstream.body as import("stream/web").ReadableStream);
  const parser = adapter.createStreamParser(buildParams);

  const passStartAt = Date.now();
  let firstTokenAt: number | null = null;
  let lastTokenAt: number | null = null;
  let content = "";
  let reasoning = "";
  let reasoningMode: "oob" | "inband" | null = null;
  let streamError: string | undefined;
  let doneReason: string | undefined;
  let usageStats: any;
  let streamedChars = 0;
  let loopDetected: StreamLoopDetection | undefined;
  let prefixBuffer = stripPrefix ? "" : undefined;
  const prefixToStrip = stripPrefix || "";

  const pendingToolCalls = new Map<
    number,
    {
      id?: string;
      assignedCallId?: string;
      name?: string;
      argsText: string;
      lastProgressAt: number;
      lastProgressBytes: number;
      readyEmitted?: boolean;
    }
  >();
  const completedToolCalls: GenerationPassToolCall[] = [];

  const tryEmitReady = (entryIdx: number, requireKnownCompleteShape: boolean) => {
    if (!onToolCallReady) return;
    const entry = pendingToolCalls.get(entryIdx);
    if (!entry || entry.readyEmitted || !entry.name) return;
    const trimmed = entry.argsText.trim();
    if (trimmed && !isCompleteJson(trimmed)) return;
    let parsedArgs: Record<string, any> = {};
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        parsedArgs = parsed;
      } catch {
        return;
      }
    }
    if (requireKnownCompleteShape && !hasRequiredApprovalToolArgs(entry.name, parsedArgs)) {
      return;
    }
    const finalId =
      entry.assignedCallId ??
      (allocateCallId ? allocateCallId(entry.id, entryIdx) : entry.id);
    if (!finalId) return;
    entry.assignedCallId = finalId;
    entry.readyEmitted = true;
    onToolCallReady({
      id: finalId,
      name: entry.name,
      arguments: parsedArgs,
    });
  };

  try {
    await new Promise<void>((resolve) => {
      const triggerLoopAbort = (hit: StreamLoopDetection) => {
        if (loopDetected) return;
        loopDetected = hit;
        doneReason = "loop_detected";
        if (!passAbortController.signal.aborted) {
          passAbortController.abort();
        }
        done();
        setImmediate(() => {
          if (!nodeStream.destroyed) nodeStream.destroy();
        });
      };

      let resolved = false;
      const processEvents = (events: StreamEvent[]) => {
        for (const ev of events) {
          if (loopDetected) return;
          if (ev.error) streamError = ev.error;

          if (ev.reasoning || ev.delta || (ev.toolCalls && ev.toolCalls.length > 0)) {
            const nowTok = Date.now();
            if (firstTokenAt === null) firstTokenAt = nowTok;
            lastTokenAt = nowTok;
          }

          if (ev.reasoning) {
            if (!reasoningMode) {
              reasoningMode = "oob";
              content += "<think>\n";
            }
            reasoning += ev.reasoning;
            content += ev.reasoning;
            if (loopDetector) {
              const hit = loopDetector.ingest("reasoning", ev.reasoning);
              if (hit) {
                triggerLoopAbort(hit);
                return;
              }
            }
          }

          if (ev.delta) {
            if (reasoningMode === "oob") {
              reasoningMode = null;
              content += "\n</think>\n";
            }
            const wasInband = reasoningMode === "inband";
            if (ev.delta.includes("<think>")) {
              reasoningMode = "inband";
            }
            if (reasoningMode === "inband" && ev.delta.includes("</think>")) {
              reasoningMode = null;
            }
            content += ev.delta;
            streamedChars += ev.delta.length;

            if (loopDetector) {
              const deltaChannel = wasInband || reasoningMode === "inband" ? "reasoning" : "content";
              const hit = loopDetector.ingest(deltaChannel, ev.delta);
              if (hit) {
                triggerLoopAbort(hit);
                return;
              }
            }

          let deltaToSend = ev.delta;

          // Strip duplicated prefix if continuing
          if (prefixBuffer !== undefined) {
            prefixBuffer += ev.delta;
            if (prefixBuffer.length >= prefixToStrip.length) {
              if (prefixBuffer.startsWith(prefixToStrip)) {
                deltaToSend = prefixBuffer.slice(prefixToStrip.length);
              } else {
                deltaToSend = prefixBuffer;
              }
              prefixBuffer = undefined;
            } else {
              if (prefixToStrip.startsWith(prefixBuffer)) {
                deltaToSend = "";
              } else {
                deltaToSend = prefixBuffer;
                prefixBuffer = undefined;
              }
            }
          }

          if (deltaToSend) {
            onChunk(JSON.stringify({
              id: `chatcmpl-internal`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              choices: [{
                index: 0,
                delta: { content: deltaToSend },
                finish_reason: ev.isDone ? "stop" : null,
              }],
            }));
          }
        }

        // Accumulate tool calls (may stream in pieces)
        if (ev.toolCalls) {
          for (const tc of ev.toolCalls) {
            if (tc.function?.name !== undefined || tc.function?.arguments !== undefined) {
              let idx = tc.index;
              if (idx === undefined && tc.id) {
                const found = Array.from(pendingToolCalls.entries()).find(([, v]) => v.id === tc.id);
                if (found) idx = found[0];
              }
              if (idx === undefined) {
                // Routing tool calls to the last pending slot to prevent duplicate tool calls.
                const lastIdx = pendingToolCalls.size > 0 ? pendingToolCalls.size - 1 : undefined;
                const lastEntry = lastIdx !== undefined ? pendingToolCalls.get(lastIdx) : undefined;

                if (tc.function?.name === undefined) {
                  // Continuation of whatever call is currently being streamed.
                  idx = lastIdx !== undefined ? lastIdx : 0;
                } else if (
                  lastEntry &&
                  lastEntry.name === tc.function.name &&
                  !isCompleteJson(lastEntry.argsText)
                ) {
                  // Re-emission/continuation of the same call, not a new one.
                  idx = lastIdx;
                } else {
                  // Genuinely a new call.
                  idx = pendingToolCalls.size;
                }
              }

              const targetIdx = idx ?? 0;

              // As soon as a later tool call begins streaming, seal any earlier completed calls
              // so approval prompts and execution start immediately instead of waiting for the full chain.
              for (const prevIdx of pendingToolCalls.keys()) {
                if (prevIdx < targetIdx) {
                  tryEmitReady(prevIdx, false);
                }
              }

              const existing = pendingToolCalls.get(targetIdx) ?? {
                argsText: "",
                lastProgressAt: 0,
                lastProgressBytes: 0,
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name !== undefined) existing.name = tc.function.name;
              if (tc.function?.arguments !== undefined) {
                if (typeof tc.function.arguments === "string") {
                  const incoming = tc.function.arguments;
                  let loopChunk = incoming;
                  if (existing.argsText && incoming.length >= existing.argsText.length && incoming.startsWith(existing.argsText)) {
                    loopChunk = incoming.slice(existing.argsText.length);
                    existing.argsText = incoming;
                  } else if (
                    existing.argsText &&
                    incoming.trimStart().startsWith("{") &&
                    isCompleteJson(existing.argsText) &&
                    isCompleteJson(incoming)
                  ) {
                    existing.argsText = incoming;
                  } else {
                    existing.argsText += incoming;
                  }
                  if (loopDetector && loopChunk) {
                    const hit = loopDetector.ingest("tool_args", loopChunk, String(targetIdx));
                    if (hit) {
                      triggerLoopAbort(hit);
                      return;
                    }
                  }
                } else {
                  existing.argsText = JSON.stringify(tc.function.arguments);
                }
              }
              if (existing.name && !existing.assignedCallId && allocateCallId) {
                existing.assignedCallId = allocateCallId(existing.id, targetIdx);
              }
              pendingToolCalls.set(targetIdx, existing);

              // Per-pass tool-call burst guard: abort mid-stream if a single pass tries to spam
              // dozens of calls to the exact same tool (e.g. 50 workspace_search calls in one pass).
              if (loopDetector && pendingToolCalls.size >= 16) {
                const nameCounts = new Map<string, number>();
                for (const pEntry of pendingToolCalls.values()) {
                  if (pEntry.name) {
                    nameCounts.set(pEntry.name, (nameCounts.get(pEntry.name) ?? 0) + 1);
                  }
                }
                const curName = existing.name || "";
                const curCount = curName ? (nameCounts.get(curName) ?? 0) : 0;
                if (curCount >= 16 || pendingToolCalls.size >= 36) {
                  triggerLoopAbort({
                    channel: "tool_args",
                    reason: "exact_repeat",
                    summary:
                      curCount >= 16
                        ? `excessive tool call burst (${curCount}x ${curName} in one pass)`
                        : `excessive tool call burst (${pendingToolCalls.size} calls in one pass)`,
                    sample: curName || "tool_call",
                    repeatCount: Math.max(curCount, pendingToolCalls.size),
                    unitLength: Math.max(1, curName.length),
                  });
                  return;
                }
              }

              // Eagerly trigger approval/execution if a workspace approval or subagent tool's JSON is already complete
              tryEmitReady(targetIdx, true);

              if (!existing.readyEmitted && existing.name && existing.assignedCallId && onToolCallStreaming) {
                const nowMs = Date.now();
                const bytes = Buffer.byteLength(existing.argsText, "utf-8");
                if (
                  existing.lastProgressAt === 0 ||
                  nowMs - existing.lastProgressAt >= 350 ||
                  bytes - existing.lastProgressBytes >= 2048
                ) {
                  existing.lastProgressAt = nowMs;
                  existing.lastProgressBytes = bytes;
                  const pathMatch = existing.argsText.match(/"(?:path|filename|from_path|command|title)"\s*:\s*"([^"\n]{1,140})"/);
                  onToolCallStreaming({
                    callId: existing.assignedCallId,
                    name: existing.name,
                    argsBytes: bytes,
                    partialPath: pathMatch?.[1],
                  });
                }
              }
            }
          }
        }

        if (ev.doneReason) {
          doneReason = ev.doneReason;
        }

        if (ev.usage) {
          usageStats = {
            ...(usageStats ?? {}),
            ...(ev.usage.promptTokens !== undefined ? { promptTokens: ev.usage.promptTokens } : {}),
            ...(ev.usage.completionTokens !== undefined ? { completionTokens: ev.usage.completionTokens } : {}),
            ...(ev.usage.totalTokens !== undefined ? { totalTokens: ev.usage.totalTokens } : {}),
            ...(ev.usage.evalDurationNs !== undefined ? { evalDurationNs: ev.usage.evalDurationNs } : {}),
            ...(ev.usage.promptEvalDurationNs !== undefined ? { promptEvalDurationNs: ev.usage.promptEvalDurationNs } : {}),
            ...(ev.usage.tokensPerSecond !== undefined ? { tokensPerSecond: ev.usage.tokensPerSecond } : {}),
          };
        }

        // Forward content and reasoning chunks to SSE subscribers
        if (ev.reasoning || ev.error) {
          onChunk(JSON.stringify({
            id: `chatcmpl-internal`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            choices: [{
              index: 0,
              delta: {
                ...(ev.reasoning ? { reasoning_content: ev.reasoning } : {}),
              },
              finish_reason: ev.isDone ? "stop" : null,
            }],
          }));
        }

        if (ev.streamEnded) {
          done();
          setImmediate(() => {
            if (!nodeStream.destroyed) nodeStream.destroy();
          });
          return;
        }
      }
      };

    // Guard: `end`, `close`, and `error` can all fire for the same stream.
    // Without this flag we flush pendingToolCalls multiple times, duplicating every tool call.
      const done = (err?: string) => {
        if (resolved) return;
        resolved = true;
        if (err && !loopDetected && !interrupted) streamError = err;

        if (loopDetected || interrupted) {
          resolve();
          return;
        }

        // Flush any partial tool calls
      for (const [entryIdx, entry] of pendingToolCalls) {
        if (entry.name) {
          let args: Record<string, any> = {};
          let parseError: string | undefined;
          if (entry.argsText && entry.argsText.trim()) {
            try {
              const parsed = JSON.parse(entry.argsText);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                args = parsed;
              } else {
                parseError = `Tool arguments must be a JSON object, got ${typeof parsed}.`;
              }
            } catch (parseErr: any) {
              parseError = `Malformed or truncated JSON arguments for '${entry.name}' (${Buffer.byteLength(entry.argsText, "utf-8")} bytes received): ${parseErr?.message || String(parseErr)}. If the output was truncated by max_tokens, write a shorter file or split edits into smaller chunks.`;
            }
          }
          const finalId =
            entry.assignedCallId ??
            (allocateCallId ? allocateCallId(entry.id, entryIdx) : entry.id);
          completedToolCalls.push({
            id: finalId,
            name: entry.name,
            arguments: args,
            ...(parseError ? { parseError } : {}),
          });
        }
      }

      // Deduplicate identical tool calls (same name + same arguments)
      const seenCalls = new Set<string>();
      const deduped: typeof completedToolCalls = [];
      for (const call of completedToolCalls) {
        const key = `${call.name}::${JSON.stringify(call.arguments)}`;
        if (seenCalls.has(key)) continue;
        seenCalls.add(key);
        deduped.push(call);
      }
      completedToolCalls.length = 0;
      completedToolCalls.push(...deduped);

      resolve();
    };

      nodeStream.on("data", (chunk: Buffer) => {
        if (loopDetected || resolved) return;
        processEvents(parser(chunk));
      });
      nodeStream.on("end", () => {
        if (!loopDetected && !resolved) {
          processEvents(parser("", true));
        }
        done();
      });
      nodeStream.on("error", (err) => done(String(err)));
      nodeStream.on("close", () => done());
    });
  } finally {
    detachSignals();
  }

  if (interrupted && !loopDetected && !abortController.signal.aborted) {
    return {
      content,
      reasoning,
      toolCalls: [],
      usageStats,
      generationMs: Math.max(1, Date.now() - passStartAt),
      streamError: undefined,
      doneReason: "interrupted",
      reasoningMode,
      interrupted: true,
    };
  }

  if (loopDetected) {
    const passEndAt = Date.now();
    const generationMs =
      firstTokenAt !== null && lastTokenAt !== null && lastTokenAt > firstTokenAt
        ? lastTokenAt - firstTokenAt
        : Math.max(1, passEndAt - passStartAt);
    return {
      content,
      reasoning,
      toolCalls: [],
      usageStats,
      generationMs,
      streamError: undefined,
      doneReason: "loop_detected",
      reasoningMode,
      loopDetected,
    };
  }

  // If out-of-band reasoning was open when the pass ended (e.g. model transitioned straight
  // into a tool call without emitting content), close it locally for DB persistence without
  // broadcasting a duplicate delta `</think>` chunk (the frontend owns closing its OOB block).
  if (reasoningMode === "oob") {
    content += "\n</think>\n";
    reasoningMode = null;
  }

  const closedContent = closeUnclosedTags(content);
  if (closedContent !== content) {
    const addedSuffix = closedContent.slice(content.length);
    if (addedSuffix) {
      onChunk(JSON.stringify({
        id: `chatcmpl-internal`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        choices: [{
          index: 0,
          delta: { content: addedSuffix },
          finish_reason: null,
        }],
      }));
    }
    content = closedContent;
  }

  if (stripPrefix && content.startsWith(stripPrefix)) {
    content = content.slice(stripPrefix.length);
  }

  if (!usageStats?.completionTokens && streamedChars > 0) {
    usageStats = {
      ...(usageStats ?? {}),
      completionTokens: Math.ceil(streamedChars / 4),
    };
  }

  const passEndAt = Date.now();
  let generationMs: number;
  if (typeof usageStats?.evalDurationNs === "number" && usageStats.evalDurationNs > 0) {
    generationMs = usageStats.evalDurationNs / 1_000_000;
  } else if (firstTokenAt !== null && lastTokenAt !== null && lastTokenAt > firstTokenAt) {
    generationMs = lastTokenAt - firstTokenAt;
  } else if (
    typeof usageStats?.tokensPerSecond === "number" &&
    usageStats.tokensPerSecond > 0 &&
    typeof usageStats?.completionTokens === "number" &&
    usageStats.completionTokens > 0
  ) {
    generationMs = (usageStats.completionTokens / usageStats.tokensPerSecond) * 1000;
  } else {
    generationMs = Math.max(1, passEndAt - passStartAt);
  }

  return { content, reasoning, toolCalls: completedToolCalls, usageStats, generationMs, streamError, doneReason, reasoningMode };
}

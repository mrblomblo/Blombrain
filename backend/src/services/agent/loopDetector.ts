import type { BuildRequestParams } from "../../adapters/types.js";
import type { LoopDetectionSensitivity } from "../../types.js";

export type StreamChannel = "reasoning" | "content" | "tool_args";

export interface StreamLoopDetection {
  channel: StreamChannel;
  reason: "exact_repeat" | "line_cycle" | "ngram_collapse" | "char_flood";
  summary: string;
  sample: string;
  repeatCount: number;
  unitLength: number;
}

export interface ToolLoopCheckResult {
  detected: boolean;
  action?: "warn" | "halt";
  reason?: "repeated_call" | "tool_cycle" | "tool_streak";
  summary?: string;
  feedbackMessage?: string;
}

export const MAX_LOOP_RETRIES_PER_PASS = 3;
export const MAX_LOOP_RECOVERIES_PER_TURN = 8;

interface SensitivityProfile {
  /** Minimum total chars in channel before checking heavy detectors */
  minCheckChars: number;
  /** Consecutive repeats for short units (2..15 chars with alnum) */
  shortUnitRepeats: number;
  shortUnitMinSpan: number;
  /** Consecutive repeats for pure single/punctuation char floods */
  charFloodMinLen: number;
  /** Consecutive repeats for medium units (16..59 chars) */
  mediumUnitRepeats: number;
  mediumUnitMinSpan: number;
  /** Consecutive repeats for sentence/line units (60..199 chars) */
  sentenceUnitRepeats: number;
  /** Consecutive repeats for paragraph/block units (200..2500 chars) */
  blockUnitRepeats: number;
  /** Fractional repeats for very large blocks (>= 500 chars), e.g. 2.4 = 2 full + 40% of 3rd */
  largeBlockRepeatRatio: number;
  /** Repeated normalized sentences within recent lines (reasoning vs prose) */
  lineCycleRepeatsReasoning: number;
  lineCycleRepeatsProse: number;
  /** Rolling 4-gram collapse settings */
  ngramMinChars: number;
  ngramWindowWords: number;
  ngramMaxUniqueRatio: number;
  ngramMinTopFreq: number;
  /** Cross-round tool-call loop thresholds */
  toolIdenticalRepeats: number;
  toolErrorRepeats: number;
  toolCycleMinRepeats: number;
}

const PROFILES: Record<LoopDetectionSensitivity, SensitivityProfile> = {
  strict: {
    minCheckChars: 80,
    shortUnitRepeats: 10,
    shortUnitMinSpan: 80,
    charFloodMinLen: 90,
    mediumUnitRepeats: 5,
    mediumUnitMinSpan: 180,
    sentenceUnitRepeats: 3,
    blockUnitRepeats: 3,
    largeBlockRepeatRatio: 2.25,
    lineCycleRepeatsReasoning: 4,
    lineCycleRepeatsProse: 5,
    ngramMinChars: 1400,
    ngramWindowWords: 220,
    ngramMaxUniqueRatio: 0.28,
    ngramMinTopFreq: 6,
    toolIdenticalRepeats: 3,
    toolErrorRepeats: 2,
    toolCycleMinRepeats: 3,
  },
  balanced: {
    minCheckChars: 120,
    shortUnitRepeats: 14,
    shortUnitMinSpan: 120,
    charFloodMinLen: 140,
    mediumUnitRepeats: 7,
    mediumUnitMinSpan: 260,
    sentenceUnitRepeats: 4,
    blockUnitRepeats: 3,
    largeBlockRepeatRatio: 2.4,
    lineCycleRepeatsReasoning: 5,
    lineCycleRepeatsProse: 7,
    ngramMinChars: 2000,
    ngramWindowWords: 280,
    ngramMaxUniqueRatio: 0.22,
    ngramMinTopFreq: 8,
    toolIdenticalRepeats: 4,
    toolErrorRepeats: 3,
    toolCycleMinRepeats: 3,
  },
  relaxed: {
    minCheckChars: 180,
    shortUnitRepeats: 20,
    shortUnitMinSpan: 180,
    charFloodMinLen: 220,
    mediumUnitRepeats: 10,
    mediumUnitMinSpan: 360,
    sentenceUnitRepeats: 6,
    blockUnitRepeats: 4,
    largeBlockRepeatRatio: 3.0,
    lineCycleRepeatsReasoning: 7,
    lineCycleRepeatsProse: 10,
    ngramMinChars: 2800,
    ngramWindowWords: 360,
    ngramMaxUniqueRatio: 0.16,
    ngramMinTopFreq: 12,
    toolIdenticalRepeats: 5,
    toolErrorRepeats: 4,
    toolCycleMinRepeats: 4,
  },
};

const MAX_BUFFER_CHARS = 9000;
const CHECK_STRIDE_CHARS = 48;
const ANCHOR_LEN = 16;

function channelLabel(channel: StreamChannel): string {
  if (channel === "reasoning") return "reasoning";
  if (channel === "tool_args") return "tool arguments";
  return "output";
}

function truncateSample(text: string, maxLen = 72): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 3)}...`;
}

/** True if a string is purely whitespace or decorative divider chars (---, ===, |||, etc.). */
function isDecorativeOrWhitespace(str: string): boolean {
  return /^[\s\-=_*~#|/.\\+`]+$/.test(str);
}

/** Heuristic to skip code/table/JSON lines when doing fuzzy sentence-cycle or n-gram checks in output. */
function looksLikeCodeOrTableLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (t.startsWith("|") && t.endsWith("|")) return true;
  if (/^[\[\]{}(),;]+$/.test(t)) return true;
  if (/^(import|export|const|let|var|function|class|interface|type|return|case|default|if|else|for|while|switch|try|catch|def|from|pub|fn|struct|enum)\b/.test(t)) {
    return true;
  }
  if (/^"[^"]+"\s*:/.test(t)) return true;
  if (/^<\/?[a-zA-Z0-9_-]+[\s>]/.test(t)) return true;
  return false;
}

/** Returns true if a buffer tail is predominantly inside an open Markdown code fence. */
function isInsideOpenCodeFence(text: string): boolean {
  const matches = text.match(/```/g);
  return Boolean(matches && matches.length % 2 === 1);
}

interface ChannelState {
  buffer: string;
  charsSinceCheck: number;
  inCodeFence: boolean;
}

/**
 * LLM-agnostic, backend-agnostic streaming repetition loop detector.
 * Tracks separate rolling windows for reasoning, visible content, and each active tool-call argument stream.
 */
export class StreamLoopDetector {
  private readonly profile: SensitivityProfile;
  private readonly channels = new Map<string, ChannelState>();
  private detected: StreamLoopDetection | null = null;

  constructor(sensitivity: LoopDetectionSensitivity = "balanced") {
    this.profile = PROFILES[sensitivity] ?? PROFILES.balanced;
  }

  public get lastDetection(): StreamLoopDetection | null {
    return this.detected;
  }

  /**
   * Ingest a new text chunk on the specified channel.
   * For tool arguments, pass a distinct `subKey` (such as tool index) so parallel tool calls don't mix.
   */
  public ingest(channel: StreamChannel, chunk: string, subKey?: string): StreamLoopDetection | null {
    if (this.detected) return this.detected;
    if (!chunk) return null;

    const key = subKey ? `${channel}:${subKey}` : channel;
    let state = this.channels.get(key);
    if (!state) {
      state = { buffer: "", charsSinceCheck: 0, inCodeFence: false };
      this.channels.set(key, state);
    }

    if (channel === "content") {
      // Track cumulative fence parity across trimmed buffer boundaries
      const fenceCount = (chunk.match(/```/g) || []).length;
      if (fenceCount % 2 === 1) {
        state.inCodeFence = !state.inCodeFence;
      }
    }

    state.buffer += chunk;
    state.charsSinceCheck += chunk.length;

    if (state.buffer.length > MAX_BUFFER_CHARS) {
      state.buffer = state.buffer.slice(-MAX_BUFFER_CHARS);
    }

    if (state.buffer.length < this.profile.minCheckChars) {
      return null;
    }

    if (state.charsSinceCheck < CHECK_STRIDE_CHARS && chunk.length < CHECK_STRIDE_CHARS) {
      return null;
    }
    state.charsSinceCheck = 0;

    const hit = this.inspectChannel(channel, state);
    if (hit) {
      this.detected = hit;
    }
    return hit;
  }

  private inspectChannel(channel: StreamChannel, state: ChannelState): StreamLoopDetection | null {
    const buf = state.buffer;

    // 1. Character or short-unit stutter flood
    const floodHit = this.checkCharAndShortUnitFlood(channel, buf);
    if (floodHit) return floodHit;

    // 2. Multi-scale exact consecutive suffix repetition (periods 16..2500)
    const exactHit = this.checkExactSuffixRepeat(channel, buf);
    if (exactHit) return exactHit;

    // Skip fuzzy prose checks on tool_args (JSON/file edits can legitimately share lines/tokens)
    // and skip when inside an open fenced code block in visible content.
    if (channel === "tool_args") return null;
    if (channel === "content" && (state.inCodeFence || isInsideOpenCodeFence(buf))) {
      return null;
    }

    // 3. Near-duplicate sentence/line cycle detection
    const lineHit = this.checkLineCycle(channel, buf);
    if (lineHit) return lineHit;

    // 4. Rolling 4-gram vocabulary collapse (catches paraphrased spirals)
    const ngramHit = this.checkNgramCollapse(channel, buf);
    if (ngramHit) return ngramHit;

    return null;
  }

  private checkCharAndShortUnitFlood(channel: StreamChannel, buf: string): StreamLoopDetection | null {
    const len = buf.length;
    const p = this.profile;

    // 1a. Single-character flood (ignore pure spaces/newlines unless huge)
    const lastCh = buf[len - 1];
    let run = 1;
    while (run < len && buf[len - 1 - run] === lastCh) {
      run++;
    }
    const isWhitespaceOrDivider = /[\s\-=_*~#|/.]/.test(lastCh);
    const singleThreshold = isWhitespaceOrDivider ? Math.max(240, p.charFloodMinLen * 2) : p.charFloodMinLen;
    if (run >= singleThreshold) {
      return {
        channel,
        reason: "char_flood",
        summary: `repeated character in ${channelLabel(channel)} (${run}x)`,
        sample: truncateSample(lastCh.repeat(Math.min(run, 20))),
        repeatCount: run,
        unitLength: 1,
      };
    }

    // 1b. Short repeating units (2..15 chars)
    const maxShortP = Math.min(15, Math.floor(len / p.shortUnitRepeats));
    for (let unitLen = 2; unitLen <= maxShortP; unitLen++) {
      const unit = buf.slice(len - unitLen);
      if (isDecorativeOrWhitespace(unit)) continue;

      let count = 1;
      let cursor = len - unitLen * 2;
      while (cursor >= 0 && buf.startsWith(unit, cursor)) {
        count++;
        cursor -= unitLen;
      }
      if (count >= p.shortUnitRepeats && count * unitLen >= p.shortUnitMinSpan) {
        return {
          channel,
          reason: "char_flood",
          summary: `repeated phrase in ${channelLabel(channel)} (${count}x)`,
          sample: truncateSample(unit),
          repeatCount: count,
          unitLength: unitLen,
        };
      }
    }

    return null;
  }

  private checkExactSuffixRepeat(channel: StreamChannel, buf: string): StreamLoopDetection | null {
    const len = buf.length;
    if (len < ANCHOR_LEN * 3) return null;

    const anchor = buf.slice(len - ANCHOR_LEN);
    // Require meaningful non-whitespace/non-divider chars in the anchor
    const meaningfulChars = anchor.replace(/[\s\-=_*~#|/.\\+`]/g, "");
    if (meaningfulChars.length < 4) return null;

    const p = this.profile;
    const maxPeriod = Math.min(2500, Math.floor(len / 2));
    const minSearchPos = Math.max(0, len - ANCHOR_LEN - maxPeriod);

    let searchPos = len - ANCHOR_LEN - 1;
    let candidatesChecked = 0;

    while (searchPos >= minSearchPos && candidatesChecked < 48) {
      const found = buf.lastIndexOf(anchor, searchPos);
      if (found === -1 || found < minSearchPos) break;
      searchPos = found - 1;
      candidatesChecked++;

      const period = len - ANCHOR_LEN - found;
      if (period < 16 || period > maxPeriod) continue;

      const unit = buf.slice(len - period);
      if (isDecorativeOrWhitespace(unit)) continue;

      // In tool_args or code-like content, skip short purely structural JSON/code indentation repeats
      if (channel === "tool_args" && period < 32 && /^[\s"{}\[\]:,0-9truefalsn.-]+$/.test(unit)) {
        continue;
      }

      // Count exact consecutive full repetitions backwards from the tail
      let fullCount = 1;
      let cursor = len - period * 2;
      while (cursor >= 0 && buf.startsWith(unit, cursor)) {
        fullCount++;
        cursor -= period;
      }

      // Also measure partial match extending immediately before the first full repetition
      let partialMatch = 0;
      if (fullCount >= 2 && period >= 500) {
        const prevStart = len - period * fullCount;
        const maxPartial = Math.min(period, prevStart);
        while (
          partialMatch < maxPartial &&
          buf[prevStart - 1 - partialMatch] === unit[period - 1 - partialMatch]
        ) {
          partialMatch++;
        }
      }
      const effectiveRatio = fullCount + partialMatch / period;

      let triggered = false;
      if (period < 60) {
        triggered = fullCount >= p.mediumUnitRepeats && fullCount * period >= p.mediumUnitMinSpan;
      } else if (period < 200) {
        triggered = fullCount >= p.sentenceUnitRepeats;
      } else if (period < 500) {
        triggered = fullCount >= p.blockUnitRepeats;
      } else {
        triggered = fullCount >= p.blockUnitRepeats || effectiveRatio >= p.largeBlockRepeatRatio;
      }

      if (triggered) {
        const displayCount = Math.max(fullCount, Math.floor(effectiveRatio));
        const unitDesc = period >= 200 ? "block" : period >= 60 ? "sentence" : "phrase";
        return {
          channel,
          reason: "exact_repeat",
          summary: `repeated ${unitDesc} in ${channelLabel(channel)} (${displayCount}x)`,
          sample: truncateSample(unit),
          repeatCount: displayCount,
          unitLength: period,
        };
      }
    }

    return null;
  }

  private checkLineCycle(channel: StreamChannel, buf: string): StreamLoopDetection | null {
    const p = this.profile;
    const windowText = buf.slice(-4500);
    // Split on newlines or sentence boundaries (. ! ?)
    const rawUnits = windowText
      .split(/(?:\r?\n+|(?<=[.!?])\s+)/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 28);

    if (rawUnits.length < 6) return null;

    const recent = rawUnits.slice(-28);
    const normalized: string[] = [];
    for (const u of recent) {
      if (channel === "content" && looksLikeCodeOrTableLine(u)) continue;
      // Normalize whitespace, case, and bare numbers to catch numbered thinking spirals
      const norm = u
        .toLowerCase()
        .replace(/\b\d+(?:\.\d+)?\b/g, "#")
        .replace(/\s+/g, " ")
        .trim();
      const wordCount = norm.split(" ").filter(Boolean).length;
      if (norm.length >= 28 && wordCount >= 5) {
        normalized.push(norm);
      }
    }

    if (normalized.length < 5) return null;

    const threshold = channel === "reasoning" ? p.lineCycleRepeatsReasoning : p.lineCycleRepeatsProse;

    // Count frequency of the most recent few normalized sentences
    const counts = new Map<string, number>();
    for (const s of normalized) {
      counts.set(s, (counts.get(s) ?? 0) + 1);
    }

    // Check if the tail sentence (or one of the last 3) is repeating excessively
    const tailSet = new Set(normalized.slice(-3));
    for (const candidate of tailSet) {
      const cnt = counts.get(candidate) ?? 0;
      if (cnt >= threshold) {
        return {
          channel,
          reason: "line_cycle",
          summary: `repeating thought cycle in ${channelLabel(channel)} (${cnt}x)`,
          sample: truncateSample(candidate),
          repeatCount: cnt,
          unitLength: candidate.length,
        };
      }
    }

    return null;
  }

  private checkNgramCollapse(channel: StreamChannel, buf: string): StreamLoopDetection | null {
    const p = this.profile;
    if (buf.length < p.ngramMinChars) return null;

    const tail = buf.slice(-Math.max(p.ngramMinChars, 3200));

    // In visible content, ignore if the tail looks predominantly like code/tables/JSON
    if (channel === "content") {
      const lines = tail.split("\n").filter((l) => l.trim().length > 0);
      if (lines.length > 0) {
        const codeLines = lines.filter(looksLikeCodeOrTableLine).length;
        if (codeLines / lines.length >= 0.4) return null;
      }
    }

    const words = tail
      .toLowerCase()
      .replace(/[^a-z0-9\s'-]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 0);

    if (words.length < p.ngramWindowWords) return null;

    const slice = words.slice(-p.ngramWindowWords);
    const totalNgrams = slice.length - 3;
    if (totalNgrams <= 0) return null;

    const freq = new Map<string, number>();
    let topFreq = 0;
    let topGram = "";

    for (let i = 0; i < totalNgrams; i++) {
      const gram = `${slice[i]} ${slice[i + 1]} ${slice[i + 2]} ${slice[i + 3]}`;
      const next = (freq.get(gram) ?? 0) + 1;
      freq.set(gram, next);
      if (next > topFreq) {
        topFreq = next;
        topGram = gram;
      }
    }

    const uniqueRatio = freq.size / totalNgrams;
    if (uniqueRatio <= p.ngramMaxUniqueRatio && topFreq >= p.ngramMinTopFreq) {
      return {
        channel,
        reason: "ngram_collapse",
        summary: `repetitive loop in ${channelLabel(channel)} (${Math.round((1 - uniqueRatio) * 100)}% repeated)`,
        sample: truncateSample(topGram),
        repeatCount: topFreq,
        unitLength: topGram.length,
      };
    }

    return null;
  }
}

/** Canonical JSON stringify with sorted keys so logically identical tool arguments hash identically. */
export function canonicalJson(value: any): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

interface ToolCallHistoryEntry {
  toolName: string;
  signature: string;
  isError: boolean;
  outputFingerprint: string;
}

/**
 * Cross-round tool-call loop tracker.
 * Detects identical repeated failing/non-cacheable calls and cyclic A->B / A->B->C tool call patterns.
 */
/**
 * Maximum number of back-to-back calls to the same tool (regardless of arguments) before the
 * run is told to change approach. Catches "runaway exploration" such as 1,600 consecutive
 * `workspace_search` calls that each use a different query and therefore never repeat exactly.
 */
const BASE_TOOL_STREAK_LIMITS: Record<string, number> = {
  workspace_search: 15,
  find_in_file: 20,
  web_search: 12,
  workspace_list: 20,
  list_files: 20,
  workspace_read: 30,
  read_file: 30,
};
const DEFAULT_TOOL_STREAK_LIMIT = 40;
const STREAK_SENSITIVITY_SCALE: Record<LoopDetectionSensitivity, number> = {
  strict: 0.6,
  balanced: 1,
  relaxed: 1.6,
};

export class ToolLoopTracker {
  private readonly profile: SensitivityProfile;
  private readonly streakScale: number;
  private readonly history: ToolCallHistoryEntry[] = [];
  private warningsIssued = 0;
  /** Consecutive blocked calls with no executed call in between; drives warn -> halt escalation. */
  private consecutiveBlocks = 0;
  private readonly maxWarnings = 2;
  private streakTool: string | null = null;
  private streakCount = 0;

  constructor(sensitivity: LoopDetectionSensitivity = "balanced") {
    this.profile = PROFILES[sensitivity] ?? PROFILES.balanced;
    this.streakScale = STREAK_SENSITIVITY_SCALE[sensitivity] ?? 1;
  }

  public get warningCount(): number {
    return this.warningsIssued;
  }

  private streakLimitFor(toolName: string): number {
    const base = BASE_TOOL_STREAK_LIMITS[toolName] ?? DEFAULT_TOOL_STREAK_LIMIT;
    return Math.max(5, Math.round(base * this.streakScale));
  }

  /**
   * Check BEFORE executing a tool call whether it forms a loop with recent history.
   */
  public checkBeforeExecute(toolName: string, args: Record<string, any>): ToolLoopCheckResult {
    const signature = `${toolName}::${canonicalJson(args ?? {})}`;
    const recent = this.history.slice(-16);

    // 0. Runaway same-tool streak (different arguments each time, so exact-repeat checks never fire)
    if (this.streakTool === toolName) {
      const limit = this.streakLimitFor(toolName);
      if (this.streakCount >= limit) {
        return this.buildEscalation(
          "tool_streak",
          `${this.streakCount + 1} consecutive '${toolName}' calls without using any other tool`,
          toolName
        );
      }
    }

    // 1. Identical repeated calls (especially failing calls or non-cacheable loops)
    const sameEntries = recent.filter((e) => e.signature === signature);
    const sameErrorCount = sameEntries.filter((e) => e.isError).length;
    const sameTotalCount = sameEntries.length;

    const repeatedErrorLoop = sameErrorCount >= this.profile.toolErrorRepeats;
    const repeatedIdenticalLoop = sameTotalCount >= this.profile.toolIdenticalRepeats;

    if (repeatedErrorLoop || repeatedIdenticalLoop) {
      return this.buildEscalation(
        "repeated_call",
        repeatedErrorLoop
          ? `repeated failing call to ${toolName} (${sameErrorCount + 1}x)`
          : `repeated identical call to ${toolName} (${sameTotalCount + 1}x)`,
        toolName
      );
    }

    // 2. Cyclic tool patterns of period 2 (A -> B -> A -> B) or period 3 (A -> B -> C -> A -> B -> C)
    const projected = [...recent.map((e) => e.signature), signature];
    for (const period of [2, 3]) {
      const neededLen = period * this.profile.toolCycleMinRepeats;
      if (projected.length < neededLen) continue;

      const tail = projected.slice(-neededLen);
      const pattern = tail.slice(0, period);
      // Ensure the cycle actually alternates between distinct calls (period-1 is handled above)
      if (new Set(pattern).size < 2) continue;

      let matches = true;
      for (let i = period; i < tail.length; i++) {
        if (tail[i] !== pattern[i % period]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        return this.buildEscalation(
          "tool_cycle",
          `cyclic tool loop involving ${toolName} (period ${period}, ${this.profile.toolCycleMinRepeats}x)`,
          toolName
        );
      }
    }

    return { detected: false };
  }

  /** Record a completed tool call so future rounds can detect cycles or repeated failures. */
  public recordResult(
    toolName: string,
    args: Record<string, any>,
    isError: boolean,
    outputContent: string
  ) {
    const signature = `${toolName}::${canonicalJson(args ?? {})}`;
    const outputFingerprint = String(outputContent || "").trim().slice(0, 200);
    this.history.push({ toolName, signature, isError, outputFingerprint });
    if (this.history.length > 40) {
      this.history.shift();
    }
    if (this.streakTool === toolName) {
      this.streakCount++;
    } else {
      this.streakTool = toolName;
      this.streakCount = 1;
    }
    // A call actually executed, so the model is no longer stuck on blocked attempts.
    this.consecutiveBlocks = 0;
  }

  private buildEscalation(
    reason: "repeated_call" | "tool_cycle" | "tool_streak",
    summary: string,
    toolName: string
  ): ToolLoopCheckResult {
    this.warningsIssued++;
    this.consecutiveBlocks++;
    const action: "warn" | "halt" = this.consecutiveBlocks <= this.maxWarnings ? "warn" : "halt";
    const feedbackMessage =
      action === "warn"
        ? reason === "tool_streak"
          ? `[Loop Detected] Blocked '${toolName}' (${summary}). You are exploring without converging. Do NOT run more '${toolName}' calls. Use what you have already learned (see your earlier results) to finish the task, try a different kind of tool only if it is genuinely needed, and otherwise write your final report now.`
          : `[Loop Detected] Blocked '${toolName}' (${summary}). Stop repeating the same tool call or cycle. Analyze why the previous attempt did not make progress, choose a genuinely different strategy, or summarize what is blocking you.`
        : `[Loop Detected] Halting tool use after persistent tool loop (${summary}).`;
    return {
      detected: true,
      action,
      reason,
      summary,
      feedbackMessage,
    };
  }
}

/**
 * Returns a cloned BuildRequestParams with a template-safe transient recovery nudge
 * and (optionally) a safe adapter-aware sampling perturbation to break repetition loops.
 */
export function applyLoopRecoveryToBuildParams(opts: {
  buildParams: BuildRequestParams;
  adapterId: string;
  detection: StreamLoopDetection;
  attempt: number;
  maxAttempts?: number;
  disableSamplingNudge?: boolean;
}): BuildRequestParams {
  const {
    buildParams,
    adapterId,
    detection,
    attempt,
    maxAttempts = MAX_LOOP_RETRIES_PER_PASS,
    disableSamplingNudge = false,
  } = opts;

  const clonedMessages = buildParams.messages.map((m) =>
    m && typeof m === "object" ? { ...m } : m
  );

  const nudgeText =
    `[System recovery note (attempt ${attempt}/${maxAttempts}): Your previous generation pass entered a repetition loop (${detection.summary}) and was cleared. ` +
    `Restart this step cleanly and concisely using different phrasing or a direct tool call. Do not repeat yourself.]`;

  // Inject the transient nudge into the last user or tool message so we NEVER break strict
  // role-alternation templates (e.g. tool -> assistant), falling back to system message if needed.
  let injected = false;
  for (let i = clonedMessages.length - 1; i >= 0; i--) {
    const msg = clonedMessages[i];
    if (!msg || (msg.role !== "user" && msg.role !== "tool")) continue;
    if (typeof msg.content === "string") {
      msg.content = msg.content ? `${msg.content}\n\n${nudgeText}` : nudgeText;
      injected = true;
      break;
    }
    if (Array.isArray(msg.content)) {
      msg.content = [...msg.content, { type: "text", text: `\n\n${nudgeText}` }];
      injected = true;
      break;
    }
  }
  if (!injected) {
    if (clonedMessages[0]?.role === "system" && typeof clonedMessages[0].content === "string") {
      clonedMessages[0].content = `${clonedMessages[0].content}\n\n${nudgeText}`;
    } else {
      clonedMessages.unshift({ role: "system", content: nudgeText });
    }
  }

  const extraParams: Record<string, any> = { ...(buildParams.extraParams ?? {}) };
  let temperature = buildParams.temperature;

  const isReasoningModel = /^(?:o1|o3|o4|gpt-5)/i.test(buildParams.modelId || "");

  if (!disableSamplingNudge && !isReasoningModel) {
    // Gentle temperature perturbation on every retry
    const baseTemp = typeof temperature === "number" && Number.isFinite(temperature) ? temperature : 0.6;
    temperature = Math.min(1.0, Math.max(0.25, Number((baseTemp + 0.1 * attempt).toFixed(2))));

    // Apply backend-appropriate repetition penalties starting on attempt 2 (or attempt 1 for Ollama)
    if (adapterId === "ollama") {
      const basePenalty =
        typeof extraParams.repeat_penalty === "number" && Number.isFinite(extraParams.repeat_penalty)
          ? extraParams.repeat_penalty
          : 1.1;
      extraParams.repeat_penalty = Math.min(1.35, Number((basePenalty + 0.06 * attempt).toFixed(2)));
    } else if (attempt >= 2 && (adapterId === "lmstudio" || adapterId === "openai")) {
      const baseFreq =
        typeof extraParams.frequency_penalty === "number" && Number.isFinite(extraParams.frequency_penalty)
          ? extraParams.frequency_penalty
          : 0;
      const basePres =
        typeof extraParams.presence_penalty === "number" && Number.isFinite(extraParams.presence_penalty)
          ? extraParams.presence_penalty
          : 0;
      extraParams.frequency_penalty = Math.min(0.85, Number((baseFreq + 0.25 * (attempt - 1)).toFixed(2)));
      extraParams.presence_penalty = Math.min(0.85, Number((basePres + 0.2 * (attempt - 1)).toFixed(2)));
    }
  }

  return {
    ...buildParams,
    messages: clonedMessages,
    extraParams,
    ...(temperature !== undefined ? { temperature } : {}),
  };
}

/**
 * Manual loop-recovery handle shared between an HTTP route and a running generation loop.
 * `request()` aborts the in-flight generation pass (via `signal`) so the loop discards that
 * pass and retries with tools enabled and a recovery nudge.
 * The loop calls `consume()` once it has handled the request, which re-arms a fresh signal.
 */
export class RunInterruptHandle {
  private _requested = false;
  private controller = new AbortController();

  public get requested(): boolean {
    return this._requested;
  }

  public get signal(): AbortSignal {
    return this.controller.signal;
  }

  public request(): void {
    this._requested = true;
    if (!this.controller.signal.aborted) this.controller.abort();
  }

  /** Returns true if an interrupt was pending, and re-arms the handle. */
  public consume(): boolean {
    const was = this._requested;
    this._requested = false;
    if (this.controller.signal.aborted) this.controller = new AbortController();
    return was;
  }
}

function summarizeArgsForLedger(args: Record<string, any>): string {
  const preferred = ["query", "pattern", "path", "command", "url", "filename", "from_path", "title", "key"];
  for (const k of preferred) {
    const v = args?.[k];
    if (typeof v === "string" && v.trim()) {
      const flat = v.replace(/\s+/g, " ").trim();
      return flat.length > 70 ? `${flat.slice(0, 67)}...` : flat;
    }
  }
  const json = canonicalJson(args ?? {});
  return json.length > 70 ? `${json.slice(0, 67)}...` : json;
}

/**
 * Compact running record of everything a run has already done. Re-injected whenever older tool
 * outputs have been stubbed out of the context so the model keeps "knowing what it already
 * searched/read" and stops rediscovering the same things.
 */
export class ToolLedger {
  private readonly entries: Array<{ round: number; line: string }> = [];

  public add(round: number, toolName: string, args: Record<string, any>, isError: boolean, content: string): void {
    const argSummary = summarizeArgsForLedger(args);
    const firstLine =
      String(content || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) ?? "";
    const outline = firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine;
    const result = isError ? `ERROR ${outline}` : `${outline || "ok"} (${String(content || "").length} chars)`;
    this.entries.push({ round, line: `r${round} ${toolName} "${argSummary}" -> ${result}` });
    if (this.entries.length > 400) this.entries.shift();
  }

  public get size(): number {
    return this.entries.length;
  }

  /** Render the most recent entries within a rough character budget. */
  public render(maxChars = 5000): string {
    if (this.entries.length === 0) return "";
    const lines: string[] = [];
    let used = 0;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const l = this.entries[i].line;
      if (used + l.length + 1 > maxChars) break;
      lines.push(l);
      used += l.length + 1;
    }
    lines.reverse();
    const omitted = this.entries.length - lines.length;
    return (
      `[Progress ledger: ${this.entries.length} tool call(s) already completed in this run` +
      `${omitted > 0 ? ` (oldest ${omitted} omitted)` : ""}. Older raw outputs were compacted to save context, ` +
      `but the work was done; do NOT repeat these searches/reads, and build on what you already learned.]\n` +
      lines.join("\n")
    );
  }
}

/** True when any tool message has had its output stubbed by `compactStaleToolOutputs`. */
export function hasCompactedToolOutputs(messages: any[]): boolean {
  for (const m of messages) {
    if (m?.role === "tool" && typeof m.content === "string" && m.content.includes("output compacted:")) {
      return true;
    }
  }
  return false;
}

/**
 * Returns a cloned message array with a transient note appended to the last tool/user message
 * (never inserting a new role, so strict chat templates keep a valid role order).
 */
export function appendTransientNote(messages: any[], note: string): any[] {
  const cloned = messages.map((m) => (m && typeof m === "object" ? { ...m } : m));
  for (let i = cloned.length - 1; i >= 0; i--) {
    const msg = cloned[i];
    if (!msg || (msg.role !== "user" && msg.role !== "tool")) continue;
    if (typeof msg.content === "string") {
      msg.content = msg.content ? `${msg.content}\n\n${note}` : note;
      return cloned;
    }
    if (Array.isArray(msg.content)) {
      msg.content = [...msg.content, { type: "text", text: `\n\n${note}` }];
      return cloned;
    }
  }
  cloned.push({ role: "user", content: note });
  return cloned;
}

export type WrapUpCause = "user_interrupt" | "tool_loop" | "round_budget";

/** Instruction for the final tools-disabled pass that turns a stuck run into a useful report. */
export function buildWrapUpNote(cause: WrapUpCause, detail?: string): string {
  const why =
    cause === "user_interrupt"
      ? "The user manually interrupted this run because it appeared to be stuck in a loop."
      : cause === "tool_loop"
        ? `Tool use was stopped because of a repetition loop${detail ? ` (${detail})` : ""}.`
        : "The tool-call budget for this run is exhausted.";
  return (
    `[${why} Tools are now disabled. Do NOT call any tools. Using only the information you have already gathered ` +
    `(see the earlier results and any progress ledger), write your final answer/report now. State clearly what you ` +
    `completed, what you could not finish, and any assumptions.]`
  );
}

/** Message for tool calls that were skipped because the run was interrupted or halted mid-round. */
export const SKIPPED_TOOL_CALL_MESSAGE =
  "[Skipped: this tool call was not executed because the run was interrupted or halted by loop protection.]";

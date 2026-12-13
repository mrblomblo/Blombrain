import type {
  ApiAdapter,
  BuildRequestParams,
  Logprob,
  RequestConfig,
  StreamEvent,
  ToolCall,
} from "./types.js";

/** Reasoning-effort values accepted by the `reasoning_effort` field per the OpenAI docs. */
const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

const LOCAL_ONLY_OPENAI_PARAMS = ["num_ctx", "top_k", "min_p", "repeat_penalty"] as const;

function isOfficialOpenAIEndpoint(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return parsed.hostname.toLowerCase() === "api.openai.com";
  } catch {
    return /(?:^|\/\/)api\.openai\.com(?:[:/]|$)/i.test(baseUrl.trim());
  }
}

function normalizeOpenAIBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
}

export const openAIAdapter: ApiAdapter = {
  id: "openai",
  name: "OpenAI Compatible",
  badgeLabel: "OpenAI",

  buildRequest({ backend, modelId, messages, extraParams, temperature }: BuildRequestParams): RequestConfig {
    const body: Record<string, any> = {
      ...extraParams,
      model: modelId,
      messages,
      ...(temperature !== undefined ? { temperature } : {}),
      stream: true,
      // Preserve any stream_options the caller already set (e.g. include_obfuscation)
      // and just make sure include_usage is always on so we get a final usage chunk.
      stream_options: { include_usage: true, ...(extraParams.stream_options ?? {}) },
    };

    // `max_tokens` is deprecated on official OpenAI reasoning models (o-series, gpt-5.x)
    // in favor of `max_completion_tokens`, whereas local OpenAI-compatible servers
    // (llama.cpp, vLLM, KoboldCpp, etc.) still expect `max_tokens`.
    const isOfficialOpenAI = isOfficialOpenAIEndpoint(backend.baseUrl);
    if (isOfficialOpenAI) {
      for (const param of LOCAL_ONLY_OPENAI_PARAMS) {
        delete body[param];
      }
    }

    const isOpenAIReasoningModel = /^(?:o[134](?:[-_]|$)|gpt-5)/i.test(modelId);
    if (
      (isOfficialOpenAI || isOpenAIReasoningModel) &&
      body.max_tokens !== undefined &&
      body.max_completion_tokens === undefined
    ) {
      body.max_completion_tokens = body.max_tokens;
      delete body.max_tokens;
    }

    if (extraParams.reasoning_effort) {
      const eff = String(extraParams.reasoning_effort).toLowerCase();
      if (eff === "yes") {
        body.reasoning_effort = "medium";
      } else if (eff === "no") {
        body.reasoning_effort = "none";
      } else if (VALID_REASONING_EFFORTS.has(eff)) {
        body.reasoning_effort = eff;
      } else {
        // Not a value the API accepts - drop it rather than risk a 400.
        delete body.reasoning_effort;
      }
    }

    const normalizedBase = normalizeOpenAIBaseUrl(backend.baseUrl);
    return {
      url: `${normalizedBase}/v1/chat/completions`,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(backend.apiKey ? { Authorization: `Bearer ${backend.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
      },
    };
  },

  createStreamParser() {
    const decoder = new TextDecoder();
    let buffer = "";

    const parseRawEvent = (rawEvent: string, events: StreamEvent[]) => {
      for (const line of rawEvent.split(/\r\n|\n|\r/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") {
          events.push({ isDone: true, streamEnded: true });
          continue;
        }

        try {
          const parsed = JSON.parse(payload);
          // The final usage-only chunk (when stream_options.include_usage is set)
          // has an empty `choices` array, so `choice` may legitimately be undefined.
          const choice = parsed?.choices?.[0];
          const delta = choice?.delta;

          const deltaText: string | undefined = delta?.content;
          // reasoning(_content)/thinking(_content) aren't OpenAI fields, but
          // several "OpenAI compatible" backends (vLLM, DeepSeek, etc.) reuse this
          // adapter and emit reasoning under one of these keys.
          const reasoning: string | undefined =
            delta?.reasoning_content || delta?.reasoning || delta?.thinking_content || delta?.thinking;
          const errMsg: string | undefined = parsed?.error?.message;
          const usage = parsed?.usage || parsed?.x_groq?.usage;
          const timings = parsed?.timings;
          const finishReason: string | undefined = choice?.finish_reason;

          let toolCalls: ToolCall[] | undefined;
          if (Array.isArray(delta?.tool_calls)) {
            toolCalls = delta.tool_calls.map((tc: any) => ({
              ...(tc.id ? { id: tc.id } : {}),
              ...(tc.index !== undefined ? { index: tc.index } : {}),
              function: {
                ...(tc.function?.name ? { name: tc.function.name } : {}),
                ...(tc.function?.arguments ? { arguments: tc.function.arguments } : {}),
              }
            }));
          }

          let logprobs: Logprob[] | undefined;
          const rawLogprobs = choice?.logprobs?.content;
          if (Array.isArray(rawLogprobs)) {
            logprobs = rawLogprobs.map(
              (lp: any): Logprob => ({
                token: lp.token,
                logprob: lp.logprob,
                ...(lp.bytes ? { bytes: lp.bytes } : {}),
                ...(Array.isArray(lp.top_logprobs)
                  ? {
                    topLogprobs: lp.top_logprobs.map((tlp: any) => ({
                      token: tlp.token,
                      logprob: tlp.logprob,
                      ...(tlp.bytes ? { bytes: tlp.bytes } : {}),
                    })),
                  }
                  : {}),
              }),
            );
          }

          events.push({
            ...(deltaText ? { delta: deltaText } : {}),
            ...(reasoning ? { reasoning } : {}),
            ...(errMsg ? { error: errMsg } : {}),
            ...(delta?.role ? { role: delta.role } : {}),
            ...(parsed?.model ? { model: parsed.model } : {}),
            ...(parsed?.created ? { createdAt: new Date(parsed.created * 1000).toISOString() } : {}),
            ...(parsed?.id ? { id: parsed.id } : {}),
            ...(toolCalls && toolCalls.length ? { toolCalls } : {}),
            ...(logprobs ? { logprobs } : {}),
            ...(usage || timings
              ? {
                usage: {
                  ...(usage?.prompt_tokens !== undefined ? { promptTokens: usage.prompt_tokens } : timings?.prompt_n !== undefined ? { promptTokens: timings.prompt_n } : {}),
                  ...(usage?.completion_tokens !== undefined ? { completionTokens: usage.completion_tokens } : timings?.predicted_n !== undefined ? { completionTokens: timings.predicted_n } : {}),
                  ...(usage?.total_tokens !== undefined ? { totalTokens: usage.total_tokens } : {}),
                  ...(usage?.completion_tokens_details?.reasoning_tokens !== undefined
                    ? { reasoningTokens: usage.completion_tokens_details.reasoning_tokens }
                    : {}),
                  ...(typeof timings?.predicted_ms === "number" && timings.predicted_ms > 0
                    ? { evalDurationNs: timings.predicted_ms * 1_000_000 }
                    : {}),
                  ...(typeof timings?.prompt_ms === "number" && timings.prompt_ms > 0
                    ? { promptEvalDurationNs: timings.prompt_ms * 1_000_000 }
                    : {}),
                  ...(typeof timings?.predicted_per_second === "number" && timings.predicted_per_second > 0
                    ? { tokensPerSecond: Math.round(timings.predicted_per_second * 100) / 100 }
                    : {}),
                },
              }
              : {}),
            ...(finishReason ? { isDone: true, doneReason: finishReason } : {}),
          });
        } catch {
          // Partial snippet, continue buffering
        }
      }
    };

    return (chunk: Buffer | string, flush = false): StreamEvent[] => {
      const text =
        typeof chunk === "string"
          ? (flush ? decoder.decode() + chunk : chunk)
          : decoder.decode(chunk, { stream: !flush });
      buffer += text;

      const events: StreamEvent[] = [];
      const sepRegex = /\r?\n\r?\n|\r\r/;
      let match: RegExpExecArray | null;

      while ((match = sepRegex.exec(buffer)) !== null) {
        const rawEvent = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        parseRawEvent(rawEvent, events);
      }

      if (flush && buffer.trim().length > 0) {
        parseRawEvent(buffer, events);
        buffer = "";
      }

      return events;
    };
  },
};

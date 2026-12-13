const SSE_FRAME_SEPARATOR_RX = /\r?\n\r?\n/;
const SSE_LINE_SEPARATOR_RX = /\r?\n/;

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== "object") return false;
  return (err as { name?: unknown }).name === "AbortError";
}

export function extractSsePayloads(rawEvent: string): string[] {
  const payloads: string[] = [];
  for (const line of rawEvent.split(SSE_LINE_SEPARATOR_RX)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    payloads.push(payload);
  }
  return payloads;
}

export interface SseFrameDecoder {
  push(chunk: Uint8Array | string): string[];
  flush(): string[];
}

export function createSseFrameDecoder(): SseFrameDecoder {
  const textDecoder = new TextDecoder();
  let buffer = "";

  const drainCompleteFrames = (): string[] => {
    const frames: string[] = [];
    for (;;) {
      const match = SSE_FRAME_SEPARATOR_RX.exec(buffer);
      if (!match) break;
      const rawEvent = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      if (rawEvent.trim().length > 0) {
        frames.push(rawEvent);
      }
    }
    return frames;
  };

  return {
    push(chunk: Uint8Array | string): string[] {
      if (typeof chunk === "string") {
        buffer += chunk;
      } else {
        buffer += textDecoder.decode(chunk, { stream: true });
      }
      return drainCompleteFrames();
    },
    flush(): string[] {
      buffer += textDecoder.decode();
      const frames = drainCompleteFrames();
      if (buffer.trim().length > 0) {
        frames.push(buffer);
      }
      buffer = "";
      return frames;
    },
  };
}

export async function consumeSseBody(
  body: ReadableStream<Uint8Array>,
  onPayload: (payload: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = createSseFrameDecoder();

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        for (const frame of decoder.flush()) {
          for (const payload of extractSsePayloads(frame)) {
            onPayload(payload);
          }
        }
        break;
      }
      if (value) {
        for (const frame of decoder.push(value)) {
          for (const payload of extractSsePayloads(frame)) {
            onPayload(payload);
          }
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch { }
  }
}

export interface SseStreamRequestOptions {
  fetchResponse: () => Promise<Response>;
  signal?: AbortSignal;
  onPayload: (payload: string, reportError: (message: string) => void) => void;
  onBeforeDone?: () => void;
  onDone?: () => void;
  onError?: (message: string) => void;
  formatHttpError?: (res: Response, bodyText: string) => string;
  networkErrorFallback?: string;
  readErrorFallback?: string;
}

export async function runSseStreamRequest(opts: SseStreamRequestOptions): Promise<void> {
  let hasErrored = false;
  const reportError = (message: string) => {
    hasErrored = true;
    opts.onError?.(message);
  };

  let res: Response;
  try {
    res = await opts.fetchResponse();
  } catch (err) {
    if (isAbortError(err, opts.signal)) {
      opts.onDone?.();
      return;
    }
    reportError(
      err instanceof Error
        ? err.message
        : (opts.networkErrorFallback ?? "Network request failed"),
    );
    return;
  }

  if (!res.ok || !res.body) {
    const bodyText = await res.text().catch(() => "");
    const message = opts.formatHttpError
      ? opts.formatHttpError(res, bodyText)
      : `${res.status} ${res.statusText}${bodyText ? `: ${bodyText}` : ""}`;
    reportError(message);
    return;
  }

  try {
    await consumeSseBody(res.body, (payload) => {
      opts.onPayload(payload, reportError);
    });
    opts.onBeforeDone?.();
    if (!hasErrored) {
      opts.onDone?.();
    }
  } catch (err) {
    if (isAbortError(err, opts.signal)) {
      if (!hasErrored) {
        opts.onDone?.();
      }
      return;
    }
    if (!hasErrored) {
      reportError(
        err instanceof Error
          ? err.message
          : (opts.readErrorFallback ?? "Stream reading failed"),
      );
    }
  }
}

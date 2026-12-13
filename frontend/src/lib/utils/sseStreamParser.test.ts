import test from "node:test";
import assert from "node:assert/strict";
import {
  isAbortError,
  extractSsePayloads,
  createSseFrameDecoder,
  consumeSseBody,
  runSseStreamRequest,
} from "./sseStreamParser.ts";

function makeByteStream(chunks: Array<Uint8Array | string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

test("extractSsePayloads and createSseFrameDecoder handle CRLF framing, EOF flush, and split multi-byte UTF-8", () => {
  const rawCrlf =
    "event: message\r\n" +
    "data: {\"text\":\"hello\"}\r\n" +
    "\r\n" +
    ": keepalive\r\n" +
    "data: [DONE]\r\n" +
    "\r\n" +
    "data: {\"text\":\"trailing\"}";

  const decoder = createSseFrameDecoder();
  const frames1 = decoder.push(rawCrlf);
  assert.equal(frames1.length, 2);
  assert.deepEqual(extractSsePayloads(frames1[0]), ['{"text":"hello"}']);
  assert.deepEqual(extractSsePayloads(frames1[1]), []);

  // Trailing frame without trailing blank line is emitted on flush()
  const flushed = decoder.flush();
  assert.equal(flushed.length, 1);
  assert.deepEqual(extractSsePayloads(flushed[0]), ['{"text":"trailing"}']);

  // Multi-byte UTF-8 (CJK Extension B U+20BB7 4 bytes, Euro sign 3 bytes) split across chunk boundaries
  const encoder = new TextEncoder();
  const payloadBytes = encoder.encode('data: {"text":"\u{20BB7} € こんにちは"}\r\n\r\ndata: {"tail":true}');
  const splitIdx1 = 17; // inside 4-byte UTF-8 sequence
  const splitIdx2 = 22; // inside 3-byte euro sign
  const streamDecoder = createSseFrameDecoder();
  const emitted: string[] = [];
  for (const part of [
    payloadBytes.slice(0, splitIdx1),
    payloadBytes.slice(splitIdx1, splitIdx2),
    payloadBytes.slice(splitIdx2),
  ]) {
    for (const frame of streamDecoder.push(part)) {
      emitted.push(...extractSsePayloads(frame));
    }
  }
  for (const frame of streamDecoder.flush()) {
    emitted.push(...extractSsePayloads(frame));
  }
  assert.deepEqual(emitted, ['{"text":"\u{20BB7} € こんにちは"}', '{"tail":true}']);
});

test("consumeSseBody handles CRLF delimiters split across chunks and trailing EOF frame", async () => {
  const body = makeByteStream([
    'data: {"n":1}\r',
    '\n\r\ndata: {"n":2}\n',
    '\ndata: {"n":3}',
  ]);

  const payloads: string[] = [];
  await consumeSseBody(body, (p) => payloads.push(p));
  assert.deepEqual(payloads, ['{"n":1}', '{"n":2}', '{"n":3}']);
});

test("runSseStreamRequest never calls onDone after onError on HTTP errors, network throws, or SSE error payloads", async () => {
  // 1. HTTP error status
  {
    let doneCount = 0;
    let beforeDoneCount = 0;
    const errors: string[] = [];
    await runSseStreamRequest({
      fetchResponse: async () => new Response("Backend exploded", { status: 502, statusText: "Bad Gateway" }),
      onPayload: () => {},
      onBeforeDone: () => {
        beforeDoneCount++;
      },
      onDone: () => {
        doneCount++;
      },
      onError: (msg) => {
        errors.push(msg);
      },
    });
    assert.equal(doneCount, 0);
    assert.equal(beforeDoneCount, 0);
    assert.deepEqual(errors, ["502 Bad Gateway: Backend exploded"]);
  }

  // 2. Network throw
  {
    let doneCount = 0;
    const errors: string[] = [];
    await runSseStreamRequest({
      fetchResponse: async () => {
        throw new TypeError("Failed to fetch");
      },
      onPayload: () => {},
      onDone: () => {
        doneCount++;
      },
      onError: (msg) => {
        errors.push(msg);
      },
    });
    assert.equal(doneCount, 0);
    assert.deepEqual(errors, ["Failed to fetch"]);
  }

  // 3. SSE error payload via reportError (followed by normal EOF)
  {
    let doneCount = 0;
    let beforeDoneCount = 0;
    const errors: string[] = [];
    const seen: string[] = [];
    await runSseStreamRequest({
      fetchResponse: async () =>
        new Response(
          makeByteStream([
            'data: {"type":"token","text":"partial"}\r\n\r\n',
            'data: {"type":"error","error":"Model crashed"}\r\n\r\n',
            "data: [DONE]\r\n\r\n",
          ]),
          { status: 200 },
        ),
      onPayload: (payload, reportError) => {
        const parsed = JSON.parse(payload);
        if (parsed.type === "error") {
          reportError(parsed.error);
          return;
        }
        seen.push(parsed.text);
      },
      onBeforeDone: () => {
        beforeDoneCount++;
      },
      onDone: () => {
        doneCount++;
      },
      onError: (msg) => {
        errors.push(msg);
      },
    });
    assert.deepEqual(seen, ["partial"]);
    assert.equal(beforeDoneCount, 1);
    assert.equal(doneCount, 0);
    assert.deepEqual(errors, ["Model crashed"]);
  }

  // 4. Mid-stream read error (non-abort)
  {
    let doneCount = 0;
    const errors: string[] = [];
    const failingStream = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("Connection reset by peer");
      },
    });
    await runSseStreamRequest({
      fetchResponse: async () => new Response(failingStream, { status: 200 }),
      onPayload: () => {},
      onDone: () => {
        doneCount++;
      },
      onError: (msg) => {
        errors.push(msg);
      },
    });
    assert.equal(doneCount, 0);
    assert.deepEqual(errors, ["Connection reset by peer"]);
  }
});

test("runSseStreamRequest treats both pre-header and post-header aborts as clean aborts without invoking onError", async () => {
  // 1. Pre-header AbortError
  {
    const ac = new AbortController();
    let doneCount = 0;
    const errors: string[] = [];
    await runSseStreamRequest({
      signal: ac.signal,
      fetchResponse: async () => {
        ac.abort();
        throw new DOMException("The operation was aborted.", "AbortError");
      },
      onPayload: () => {},
      onDone: () => {
        doneCount++;
      },
      onError: (msg) => {
        errors.push(msg);
      },
    });
    assert.equal(doneCount, 1);
    assert.equal(errors.length, 0);
  }

  // 2. Pre-header abort where signal.aborted is true even if error name is generic
  {
    const ac = new AbortController();
    let doneCount = 0;
    const errors: string[] = [];
    await runSseStreamRequest({
      signal: ac.signal,
      fetchResponse: async () => {
        ac.abort();
        throw new Error("aborted");
      },
      onPayload: () => {},
      onDone: () => {
        doneCount++;
      },
      onError: (msg) => {
        errors.push(msg);
      },
    });
    assert.equal(doneCount, 1);
    assert.equal(errors.length, 0);
  }

  // 3. Post-header abort during body read
  {
    const ac = new AbortController();
    let doneCount = 0;
    const errors: string[] = [];
    const payloads: string[] = [];
    let chunkIndex = 0;
    const encoder = new TextEncoder();

    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunkIndex === 0) {
          chunkIndex++;
          controller.enqueue(encoder.encode('data: {"ok":true}\r\n\r\n'));
          return;
        }
        ac.abort();
        throw new DOMException("Aborted while reading stream", "AbortError");
      },
    });

    await runSseStreamRequest({
      signal: ac.signal,
      fetchResponse: async () => new Response(body, { status: 200 }),
      onPayload: (payload) => {
        payloads.push(payload);
      },
      onDone: () => {
        doneCount++;
      },
      onError: (msg) => {
        errors.push(msg);
      },
    });

    assert.deepEqual(payloads, ['{"ok":true}']);
    assert.equal(doneCount, 1);
    assert.equal(errors.length, 0);
  }

  // 4. Post-header abort AFTER an SSE error was already reported does NOT call onDone
  {
    const ac = new AbortController();
    let doneCount = 0;
    const errors: string[] = [];
    let chunkIndex = 0;
    const encoder = new TextEncoder();

    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunkIndex === 0) {
          chunkIndex++;
          controller.enqueue(encoder.encode('data: {"type":"error","error":"Quota hit"}\r\n\r\n'));
          return;
        }
        ac.abort();
        throw new DOMException("Aborted", "AbortError");
      },
    });

    await runSseStreamRequest({
      signal: ac.signal,
      fetchResponse: async () => new Response(body, { status: 200 }),
      onPayload: (payload, reportError) => {
        const parsed = JSON.parse(payload);
        if (parsed.type === "error") reportError(parsed.error);
      },
      onDone: () => {
        doneCount++;
      },
      onError: (msg) => {
        errors.push(msg);
      },
    });

    assert.equal(doneCount, 0);
    assert.deepEqual(errors, ["Quota hit"]);
  }

  // Direct isAbortError checks
  const abortedSignal = AbortSignal.abort();
  assert.equal(isAbortError(new Error("anything"), abortedSignal), true);
  assert.equal(isAbortError({ name: "AbortError" }), true);
  assert.equal(isAbortError(new Error("boom")), false);
});

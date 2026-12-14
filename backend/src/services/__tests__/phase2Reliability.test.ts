import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import Fastify from "fastify";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p2-reliability-"));
process.env.BLOMBRAIN_DATA_DIR = tempDataDir;

const { default: db, DATA_DIR } = await import("../../db.js");
const { createBlombrainApp } = await import("../../appFactory.js");
const { backendRegistry } = await import("../../registry.js");
const { backendProcessManager } = await import("../backendProcesses.js");
const { mcpManager } = await import("../mcp.js");
const { webServerManager } = await import("../webServer.js");
const { terminalManager } = await import("../terminalManager.js");
const { speechResourceManager } = await import("../speech.js");
const { openAIAdapter } = await import("../../adapters/openai.js");
const { lmStudioAdapter } = await import("../../adapters/lmstudio.js");
const { ollamaAdapter } = await import("../../adapters/ollama.js");
const { syncSingleBackend } = await import("../modelSync.js");
const { extractTextToolCalls } = await import("../agent/generationPass.js");
const { activeStreams, abortActiveStreamForConversation } = await import("../../routes/chat.js");
const { persistChatTurn } = await import("../../routes/conversations.js");
const { runAttachmentCleanup } = await import("../../routes/uploads.js");
const { SubagentManager, isMcpToolAllowedForReadOnlySubagent } = await import("../subagents/subagentManager.js");
const { estimateTokens } = await import("../contextWindow.js");
const {
  saveConversationCompaction,
  compactMessagesWithLLM,
} = await import("../contextCompaction.js");
const {
  computeLexicalScore,
  updateMemory,
} = await import("../memory.js");
const { streamFileWithRange } = await import("../../utils/mediaTypes.js");
const { extractDocxText } = await import("../documentExtractor.js");
const {
  workspaceWriteToolDef,
  workspaceEditToolDef,
  workspaceRenameToolDef,
} = await import("../builtinTools/tools/workspaceTools.js");
const { revertWorkspaceCheckpoint } = await import("../builtinTools/tools/workspaceUtils.js");
const { mathEvalTool } = await import("../builtinTools/tools/mathEval.js");
const { unitConvertTool } = await import("../builtinTools/tools/unitConvert.js");
const { colorTool } = await import("../builtinTools/tools/colorTool.js");
const { dateMathTool } = await import("../builtinTools/tools/dateMathTool.js");
const { csvTool } = await import("../builtinTools/tools/csvTool.js");

after(async () => {
  try {
    await speechResourceManager.eject("all");
  } catch { }
  try {
    await webServerManager.stop();
  } catch { }
  try {
    await backendProcessManager.stopAll(1500);
  } catch { }
  try {
    mcpManager.stopAllServers();
  } catch { }
  try {
    for (const s of terminalManager.listSessions()) {
      terminalManager.killSession(s.id);
    }
  } catch { }
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch { }
});

function seedConversation(id: string, title = "P2 Reliability Conv", model = "mock:m") {
  const now = Date.now();
  db.prepare(
    "INSERT OR IGNORE INTO conversations (id, title, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
  ).run(id, title, model, now, now);
}

function createStoredZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf-8");
    const compressed = zlib.deflateRawSync(entry.content);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.content.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, bodyText: string) => void | Promise<void>
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf-8");
      Promise.resolve(handler(req, res, bodyText)).catch((err) => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end(String(err));
        }
      });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe("Phase 2.1: Adapters & Model Sync (openai, lmstudio, ollama, modelSync)", () => {
  it("openai.ts strips local-only params for api.openai.com, normalizes trailing /v1, parses CRLF SSE, and flushes EOF", async () => {
    const officialReq = await openAIAdapter.buildRequest({
      backend: {
        id: "b-oai",
        name: "OpenAI",
        baseUrl: "https://api.openai.com/v1/",
        prefix: "oai",
        apiType: "openai",
        apiKey: "sk-test",
        isEnabled: true,
        launchCommand: null,
        stopCommand: null,
        launchCwd: null,
      },
      modelId: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
      extraParams: {
        num_ctx: 8192,
        top_k: 40,
        min_p: 0.05,
        repeat_penalty: 1.1,
        top_p: 0.9,
        max_tokens: 256,
      },
      temperature: 0.5,
    });

    assert.equal(officialReq.url, "https://api.openai.com/v1/chat/completions");
    const officialBody = JSON.parse(String(officialReq.init.body));
    assert.equal("num_ctx" in officialBody, false);
    assert.equal("top_k" in officialBody, false);
    assert.equal("min_p" in officialBody, false);
    assert.equal("repeat_penalty" in officialBody, false);
    assert.equal(officialBody.top_p, 0.9);
    assert.equal(officialBody.max_completion_tokens, 256);
    assert.equal("max_tokens" in officialBody, false);

    const localReq = await openAIAdapter.buildRequest({
      backend: {
        id: "b-local",
        name: "Local",
        baseUrl: "http://127.0.0.1:8080/v1/",
        prefix: "loc",
        apiType: "openai",
        isEnabled: true,
        launchCommand: null,
        stopCommand: null,
        launchCwd: null,
      },
      modelId: "llama-3",
      messages: [{ role: "user", content: "hi" }],
      extraParams: {
        num_ctx: 8192,
        top_k: 40,
        min_p: 0.05,
        repeat_penalty: 1.1,
      },
    });
    assert.equal(localReq.url, "http://127.0.0.1:8080/v1/chat/completions");
    const localBody = JSON.parse(String(localReq.init.body));
    assert.equal(localBody.num_ctx, 8192);
    assert.equal(localBody.top_k, 40);
    assert.equal(localBody.min_p, 0.05);
    assert.equal(localBody.repeat_penalty, 1.1);

    // CRLF SSE framing and trailing EOF flush
    const parser = openAIAdapter.createStreamParser();
    const part1 = parser(
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\r\n\r\ndata: {"choices":[{"delta":{"con'
    );
    assert.equal(part1.length, 1);
    assert.equal(part1[0].delta, "Hel");

    const part2 = parser('tent":"lo"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"!"}}]}');
    assert.equal(part2.length, 1);
    assert.equal(part2[0].delta, "lo");

    // Trailing frame without trailing \r\n\r\n must flush when parser("", true) is called
    const eofEvents = parser("", true);
    assert.equal(eofEvents.length, 1);
    assert.equal(eofEvents[0].delta, "!");
  });

  it("lmstudio.ts JIT cache hits when num_ctx is unset (requestedCtx === null) after detectedCtx is stored", async () => {
    let modelListRequests = 0;
    const { server, baseUrl } = await startMockServer((req, res) => {
      if (req.url === "/api/v1/models") {
        modelListRequests++;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            models: [
              {
                key: "qwen2.5-coder",
                loaded_instances: [{ config: { context_length: 32768 } }],
              },
            ],
          })
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    try {
      const backend = {
        id: "b-lms-jit",
        name: "LMS",
        baseUrl,
        prefix: "lms",
        apiType: "lmstudio" as const,
        isEnabled: true,
        launchCommand: null,
        stopCommand: null,
        launchCwd: null,
      };

      const fixes1: Array<Record<string, any>> = [];
      await lmStudioAdapter.buildRequest({
        backend,
        modelId: "qwen2.5-coder",
        messages: [{ role: "user", content: "hi" }],
        extraParams: {},
        onConfigFix: (fix) => fixes1.push(fix),
      });
      assert.equal(modelListRequests, 1);
      assert.deepEqual(fixes1, [{ ctx_length: 32768 }]);

      // Second call with unset num_ctx (requestedCtx === null) must hit cache
      const fixes2: Array<Record<string, any>> = [];
      await lmStudioAdapter.buildRequest({
        backend,
        modelId: "qwen2.5-coder",
        messages: [{ role: "user", content: "hi again" }],
        extraParams: {},
        onConfigFix: (fix) => fixes2.push(fix),
      });
      assert.equal(modelListRequests, 1, "Second call with unset num_ctx must hit JIT cache");
      assert.deepEqual(fixes2, [{ ctx_length: 32768 }]);

      // Third call with detected num_ctx already applied also hits JIT cache
      await lmStudioAdapter.buildRequest({
        backend,
        modelId: "qwen2.5-coder",
        messages: [{ role: "user", content: "third" }],
        extraParams: { num_ctx: 32768 },
      });
      assert.equal(modelListRequests, 1, "Call matching detectedCtx must also hit JIT cache");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("ollama.ts excludes data:video/... from images[] while keeping data:image/...", async () => {
    const req = await ollamaAdapter.buildRequest({
      backend: {
        id: "b-oll",
        name: "Ollama",
        baseUrl: "http://127.0.0.1:11434",
        prefix: "oll",
        apiType: "ollama",
        isEnabled: true,
        launchCommand: null,
        stopCommand: null,
        launchCwd: null,
      },
      modelId: "llava",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Inspect media" },
            { type: "image_url", image_url: { url: "data:image/png;base64,IMGDATA123" } },
            { type: "image_url", image_url: { url: "data:video/mp4;base64,VIDDATA999" } },
          ],
        },
      ],
      extraParams: {},
    });

    const parsedBody = JSON.parse(String(req.init.body));
    assert.equal(parsedBody.messages[0].content, "Inspect media");
    assert.deepEqual(parsedBody.messages[0].images, ["IMGDATA123"]);
  });

  it("modelSync.ts normalizes trailing /v1 and does not double-append /v1", async () => {
    const seenPaths: string[] = [];
    const { server, baseUrl } = await startMockServer((req, res) => {
      seenPaths.push(req.url || "");
      if (req.url === "/v1/models") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "model-alpha" }] }));
        return;
      }
      if (req.url === "/api/tags") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ models: [{ model: "llama-tag" }] }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    let createdOaiId: string | null = null;
    try {
      const createdOai = backendRegistry.add({
        id: crypto.randomUUID(),
        name: "Sync OAI",
        baseUrl: `${baseUrl}/v1/`,
        prefix: "syncoai",
        apiType: "openai",
        isEnabled: true,
      });
      createdOaiId = createdOai.id;

      const status = await syncSingleBackend(createdOai);
      assert.equal(status, "online");
      assert.deepEqual(seenPaths, ["/v1/models"]);

      // Also verify Ollama fallback strips trailing /v1 before /api/tags
      seenPaths.length = 0;
      const { server: ollServer, baseUrl: ollUrl } = await startMockServer((req, res) => {
        seenPaths.push(req.url || "");
        if (req.url === "/api/tags") {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ models: [{ model: "qwen3:8b" }] }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      let createdOllId: string | null = null;
      try {
        const createdOll = backendRegistry.add({
          id: crypto.randomUUID(),
          name: "Sync Oll",
          baseUrl: `${ollUrl}/v1`,
          prefix: "syncoll",
          apiType: "ollama",
          isEnabled: true,
        });
        createdOllId = createdOll.id;

        const ollStatus = await syncSingleBackend(createdOll);
        assert.equal(ollStatus, "online");
        assert.deepEqual(seenPaths, ["/v1/models", "/api/tags"]);
      } finally {
        if (createdOllId) backendRegistry.remove(createdOllId);
        await new Promise<void>((resolve) => ollServer.close(() => resolve()));
      }
    } finally {
      if (createdOaiId) backendRegistry.remove(createdOaiId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Phase 2.2: generationPass.ts Text Tool Extraction", () => {
  it("extractTextToolCalls parses standard JSON tool-call tags", () => {
    const input = [
      "Before call.",
      '<tool_call>{"name":"workspace_list","arguments":{"path":"."}}</tool_call>',
      "After call.",
    ].join("\n");

    const { cleanContent, toolCalls } = extractTextToolCalls(
      input,
      new Set(["workspace_list"]),
    );

    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].name, "workspace_list");
    assert.deepEqual(toolCalls[0].arguments, { path: "." });
    assert.equal(cleanContent, "Before call.\n\nAfter call.");
  });

  it("extractTextToolCalls parses array attributes and preserves $&, $$, $`, $' in restored code blocks", () => {
    const codeFence = [
      "```js",
      "const replacementPatterns = \"$& $$ $` $'\";",
      "<execute_skill_script skill=\"ignored\" script=\"nope.py\" args=[\"x\"] />",
      "```",
    ].join("\n");
    const inlineCode = "`echo \"$& $$ $` $'\"`";
    const input = [
      "Before call.",
      codeFence,
      "",
      inlineCode,
      "",
      "<execute_skill_script skill=\"data-tools\" script=\"analyze.py\" args=['--limit', '10', '--verbose'] />",
      "After call.",
    ].join("\n");

    const { cleanContent, toolCalls } = extractTextToolCalls(input);
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].name, "execute_skill_script");
    assert.equal(toolCalls[0].arguments.skill, "data-tools");
    assert.equal(toolCalls[0].arguments.script, "analyze.py");
    assert.deepEqual(toolCalls[0].arguments.args, ["--limit", "10", "--verbose"]);

    assert.ok(cleanContent.includes('const replacementPatterns = "$& $$ $` $\'";'));
    assert.ok(cleanContent.includes(inlineCode));
    assert.ok(cleanContent.includes('skill="ignored"'), "Tool syntax inside fenced code block must remain untouched");
    assert.equal(cleanContent.includes("__CODE_BLOCK_"), false);
  });
});

describe("Phase 2.3: Chat Streams, Branch Reconnect, DB Migration V18 & Parentless Continue", () => {
  it("activeStreams identity check keeps newer turn past prior turn 5s cleanup timer", { timeout: 15000 }, async () => {
    let releaseTurn2!: () => void;
    const turn2Gate = new Promise<void>((resolve) => {
      releaseTurn2 = resolve;
    });
    let callNum = 0;

    const { server, baseUrl } = await startMockServer(async (req, res) => {
      if (req.url === "/v1/chat/completions") {
        callNum++;
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });
        if (callNum === 1) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "turn1" }, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "turn2-start" }, finish_reason: null }] })}\n\n`);
        await turn2Gate;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "-end" }, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const backend = backendRegistry.add({
      id: crypto.randomUUID(),
      name: "Identity Mock",
      baseUrl,
      prefix: "idmock",
      apiType: "openai",
      isEnabled: true,
    });
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });
    const convId = crypto.randomUUID();

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      seedConversation(convId, "Identity Conv", "idmock:m");

      const res1 = await fetch(`${address}/api/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: convId,
          model: "idmock:m",
          toolsEnabled: false,
          messages: [{ role: "user", content: "first" }],
        }),
      });
      assert.equal(res1.status, 200);
      await res1.text();
      const stream1 = activeStreams.get(convId);
      assert.ok(stream1, "Turn 1 stream should remain in activeStreams for 5s reconnect window");

      const res2Promise = fetch(`${address}/api/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: convId,
          model: "idmock:m",
          toolsEnabled: false,
          messages: [
            { role: "user", content: "first" },
            { role: "assistant", content: "turn1" },
            { role: "user", content: "second" },
          ],
        }),
      });

      // Wait until Turn 2 registers in activeStreams
      let stream2: any;
      for (let i = 0; i < 50; i++) {
        const cur = activeStreams.get(convId);
        if (cur && cur !== stream1) {
          stream2 = cur;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(stream2, "Turn 2 stream must replace Turn 1 in activeStreams");

      // Wait past Turn 1's 5-second cleanup timer while Turn 2 is still in flight
      await new Promise((r) => setTimeout(r, 5200));
      assert.equal(
        activeStreams.get(convId),
        stream2,
        "Turn 1's 5s cleanup timer must not clobber Turn 2's activeStreams entry"
      );

      releaseTurn2();
      const res2 = await res2Promise;
      assert.equal(res2.status, 200);
      await res2.text();
    } finally {
      abortActiveStreamForConversation(convId);
      await app.close();
      backendRegistry.remove(backend.id);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("deleting a conversation aborts live stream without zombie resurrection", async () => {
    let providerAborted = false;
    let providerStarted!: () => void;
    const providerStartedPromise = new Promise<void>((resolve) => {
      providerStarted = resolve;
    });

    const { server, baseUrl } = await startMockServer((req, res) => {
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" }, finish_reason: null }] })}\n\n`);
        providerStarted();
        req.on("close", () => {
          providerAborted = true;
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const backend = backendRegistry.add({
      id: crypto.randomUUID(),
      name: "Delete Abort Mock",
      baseUrl,
      prefix: "delmock",
      apiType: "openai",
      isEnabled: true,
    });
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });
    const convId = crypto.randomUUID();

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      seedConversation(convId, "Delete Me Live", "delmock:m");

      const chatResPromise = fetch(`${address}/api/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: convId,
          model: "delmock:m",
          toolsEnabled: false,
          messages: [{ role: "user", content: "hello" }],
        }),
      });

      await providerStartedPromise;
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(activeStreams.has(convId));

      const delRes = await app.inject({
        method: "DELETE",
        url: `/api/conversations/${convId}`,
      });
      assert.equal(delRes.statusCode, 204);

      const chatRes = await chatResPromise;
      await chatRes.text();
      await new Promise((r) => setTimeout(r, 150));

      assert.equal(providerAborted, true, "Upstream LLM connection must be aborted on conversation deletion");
      assert.equal(activeStreams.has(convId), false);
      assert.equal(db.prepare("SELECT id FROM conversations WHERE id = ?").get(convId), undefined);
      assert.equal(
        (db.prepare("SELECT COUNT(*) as cnt FROM messages WHERE conversation_id = ?").get(convId) as { cnt: number }).cnt,
        0
      );
    } finally {
      abortActiveStreamForConversation(convId);
      await app.close();
      backendRegistry.remove(backend.id);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("db.ts V18 enforces messages.id NOT NULL and parentless persistChatTurn / isContinue creates no id=NULL ghost row", async () => {
    const version = db.pragma("user_version", { simple: true }) as number;
    assert.ok(version >= 18, `Expected schema user_version >= 18, got ${version}`);

    const convId = crypto.randomUUID();
    seedConversation(convId, "V18 Parentless");

    // 1. Direct INSERT with id = NULL must fail
    assert.throws(
      () => {
        db.prepare(
          "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (NULL, ?, NULL, 'user', 'bad', ?)"
        ).run(convId, Date.now());
      },
      (err: any) => /NOT NULL|PRIMARY KEY/i.test(String(err?.message || err))
    );

    // 2. Seed a parentless assistant message (parent_id = NULL)
    const asstId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, NULL, 'assistant', 'initial part', ?)"
    ).run(asstId, convId, Date.now());

    // persistChatTurn with userMessageId = null must NOT create a ghost user row
    persistChatTurn({
      conversationId: convId,
      model: "mock:m",
      userMessageId: null,
      userContent: "",
      assistantMessageId: asstId,
      assistantContent: "initial part + persisted",
    });

    const rowsAfterPersist = db
      .prepare("SELECT id, role, content FROM messages WHERE conversation_id = ?")
      .all(convId) as Array<{ id: string | null; role: string; content: string }>;
    assert.equal(rowsAfterPersist.length, 1);
    assert.equal(rowsAfterPersist[0].id, asstId);
    assert.equal(rowsAfterPersist[0].role, "assistant");
    assert.equal(rowsAfterPersist[0].content, "initial part + persisted");

    // 3. Real POST /api/chat/completions with isContinue: true on the parentless assistant message
    const { server, baseUrl } = await startMockServer((req, res) => {
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: " continued" }, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const backend = backendRegistry.add({
      id: crypto.randomUUID(),
      name: "Continue Mock",
      baseUrl,
      prefix: "contmock",
      apiType: "openai",
      isEnabled: true,
    });
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const res = await fetch(`${address}/api/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: convId,
          model: "contmock:m",
          toolsEnabled: false,
          isContinue: true,
          assistantMessageId: asstId,
          messages: [{ role: "assistant", content: "initial part + persisted" }],
        }),
      });
      assert.equal(res.status, 200);
      await res.text();

      const nullOrEmptyRows = db
        .prepare("SELECT * FROM messages WHERE conversation_id = ? AND (id IS NULL OR id = '')")
        .all(convId);
      assert.equal(nullOrEmptyRows.length, 0);

      const allMsgs = db
        .prepare("SELECT id, role, content FROM messages WHERE conversation_id = ?")
        .all(convId) as Array<{ id: string; role: string; content: string }>;
      assert.equal(allMsgs.length, 1);
      assert.equal(allMsgs[0].id, asstId);
      assert.equal(allMsgs[0].content, "initial part + persisted continued");
    } finally {
      abortActiveStreamForConversation(convId);
      await app.close();
      backendRegistry.remove(backend.id);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("GET /api/conversations/:id exposes activeAssistantMessageId and streaming: true on non-last-message branch", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    const convId = crypto.randomUUID();
    seedConversation(convId, "Branch Streaming");
    const now = Date.now();
    const u1 = `${convId}-u1`;
    const a1 = `${convId}-a1`;
    const u2 = `${convId}-u2`;
    const a2 = `${convId}-a2`;

    db.prepare(
      "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, NULL, 'user', 'root', ?)"
    ).run(u1, convId, now);
    db.prepare(
      "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, ?, 'assistant', 'older branch', ?)"
    ).run(a1, convId, u1, now + 1);
    db.prepare(
      "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, ?, 'user', 'newer branch', ?)"
    ).run(u2, convId, u1, now + 2);
    db.prepare(
      "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, ?, 'assistant', 'newer answer', ?)"
    ).run(a2, convId, u2, now + 3);

    // Active stream targets older branch message a1 (which is NOT the last message)
    activeStreams.set(convId, {
      conversationId: convId,
      userMessageId: u1,
      userParentId: null,
      assistantMessageId: a1,
      model: "mock:m",
      originalUserContent: "root",
      assistantContent: "older branch live delta",
      toolEvents: new Map(),
      activeSubagentIds: new Set(),
      reasoningMode: null,
      thinkingStartMs: now,
      usageStats: { passes: 1 },
      streamError: null,
      startTime: now + 10,
      isDone: false,
      abortController: new AbortController(),
      interrupt: { forceFinalAnswer: false },
      subscribers: new Set(),
      doSaveTurn: () => {},
    } as any);

    try {
      const res = await app.inject({
        method: "GET",
        url: `/api/conversations/${convId}`,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.isGenerating, true);
      assert.equal(body.activeAssistantMessageId, a1);

      const branchMsg = body.messages.find((m: any) => m.id === a1);
      const lastMsg = body.messages[body.messages.length - 1];
      assert.equal(lastMsg.id, a2);
      assert.equal(lastMsg.streaming, undefined);
      assert.ok(branchMsg);
      assert.equal(branchMsg.streaming, true);
      assert.equal(branchMsg.content, "older branch live delta");
    } finally {
      activeStreams.delete(convId);
      await app.close();
    }
  });
});

describe("Phase 2.4: Uploads Cleanup, Backup Export/Import, and Artifact Workspace Path Sync", () => {
  it("runAttachmentCleanup preserves shared physical files on surviving branches while cleaning unreferenced old avatar/icon uploads", () => {
    const uploadsDir = path.join(DATA_DIR, "uploads");
    const avatarsDir = path.join(uploadsDir, "avatars");
    const sharedDir = path.join(uploadsDir, "shared-branch");
    fs.mkdirSync(avatarsDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });

    const sharedFilePath = path.join(sharedDir, "shared.txt");
    fs.writeFileSync(sharedFilePath, "shared-branch-payload");

    const oldTs = Date.now() - 25 * 3600 * 1000;
    const convLive = crypto.randomUUID();
    const convBranch = crypto.randomUUID();
    seedConversation(convLive, "Surviving Conv");
    seedConversation(convBranch, "Orphan Attachment Conv");

    const msgLive = crypto.randomUUID();
    db.prepare(
      "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, NULL, 'user', 'hi', ?)"
    ).run(msgLive, convLive, oldTs);

    const liveAttId = crypto.randomUUID();
    const orphanSharedAttId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose) VALUES (?, ?, ?, 'shared.txt', 'text/plain', ?, 21, ?, 'attachment')"
    ).run(liveAttId, convLive, msgLive, sharedFilePath, oldTs);
    db.prepare(
      "INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose) VALUES (?, ?, NULL, 'shared.txt', 'text/plain', ?, 21, ?, 'attachment')"
    ).run(orphanSharedAttId, convBranch, sharedFilePath, oldTs);

    // Unreferenced old avatar and icon
    const unrefAvatarId = crypto.randomUUID();
    const unrefAvatarPath = path.join(avatarsDir, `${unrefAvatarId}.png`);
    fs.writeFileSync(unrefAvatarPath, "old-avatar");
    db.prepare(
      "INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose) VALUES (?, NULL, NULL, 'old.png', 'image/png', ?, 10, ?, 'avatar')"
    ).run(unrefAvatarId, unrefAvatarPath, oldTs);

    const unrefIconId = crypto.randomUUID();
    const unrefIconPath = path.join(avatarsDir, `${unrefIconId}.png`);
    fs.writeFileSync(unrefIconPath, "old-icon");
    db.prepare(
      "INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose) VALUES (?, NULL, NULL, 'oldicon.png', 'image/png', ?, 8, ?, 'icon')"
    ).run(unrefIconId, unrefIconPath, oldTs);

    // Referenced old avatar and icon (must be preserved)
    const refAvatarId = crypto.randomUUID();
    const refAvatarPath = path.join(avatarsDir, `${refAvatarId}.png`);
    fs.writeFileSync(refAvatarPath, "active-avatar");
    db.prepare(
      "INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose) VALUES (?, NULL, NULL, 'active.png', 'image/png', ?, 13, ?, 'avatar')"
    ).run(refAvatarId, refAvatarPath, oldTs);
    db.prepare("UPDATE global_settings SET user_avatar = ? WHERE id = 'default'").run(`/api/uploads/${refAvatarId}`);

    const refIconId = crypto.randomUUID();
    const refIconPath = path.join(avatarsDir, `${refIconId}.png`);
    fs.writeFileSync(refIconPath, "active-icon");
    db.prepare(
      "INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose) VALUES (?, NULL, NULL, 'icon.png', 'image/png', ?, 11, ?, 'icon')"
    ).run(refIconId, refIconPath, oldTs);
    db.prepare(
      "INSERT OR REPLACE INTO model_settings (id, is_preset, icon) VALUES ('mock:icon-model', 0, ?)"
    ).run(`/api/uploads/${refIconId}`);

    try {
      runAttachmentCleanup();

      // Shared physical file preserved, orphan row deleted
      assert.equal(fs.existsSync(sharedFilePath), true, "Shared physical file must survive cleanup");
      assert.equal(db.prepare("SELECT id FROM attachments WHERE id = ?").get(orphanSharedAttId), undefined);
      assert.ok(db.prepare("SELECT id FROM attachments WHERE id = ?").get(liveAttId));

      // Unreferenced old avatar & icon deleted from DB and disk
      assert.equal(db.prepare("SELECT id FROM attachments WHERE id = ?").get(unrefAvatarId), undefined);
      assert.equal(fs.existsSync(unrefAvatarPath), false);
      assert.equal(db.prepare("SELECT id FROM attachments WHERE id = ?").get(unrefIconId), undefined);
      assert.equal(fs.existsSync(unrefIconPath), false);

      // Referenced avatar & icon preserved
      assert.ok(db.prepare("SELECT id FROM attachments WHERE id = ?").get(refAvatarId));
      assert.equal(fs.existsSync(refAvatarPath), true);
      assert.ok(db.prepare("SELECT id FROM attachments WHERE id = ?").get(refIconId));
      assert.equal(fs.existsSync(refIconPath), true);
    } finally {
      db.prepare("UPDATE global_settings SET user_avatar = NULL WHERE id = 'default'").run();
      db.prepare("DELETE FROM model_settings WHERE id = 'mock:icon-model'").run();
      db.prepare("DELETE FROM attachments WHERE id IN (?, ?, ?)").run(liveAttId, refAvatarId, refIconId);
      db.prepare("DELETE FROM conversations WHERE id IN (?, ?)").run(convLive, convBranch);
    }
  });

  it("backup export/import round-trips binary artifacts, restores avatars to uploads/avatars/, preserves compactions & sandbox settings, and cleans replace-mode tables and disk orphans", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    const convId = crypto.randomUUID();
    seedConversation(convId, "Backup Conv");
    const now = Date.now();
    const msgId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, NULL, 'user', 'hi', ?)"
    ).run(msgId, convId, now);

    // Binary artifact
    const binaryBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0xff, 0xfe]);
    const artDir = path.join(DATA_DIR, "uploads", convId, "artifacts");
    fs.mkdirSync(artDir, { recursive: true });
    const artDiskPath = path.join(artDir, "chart.bin");
    fs.writeFileSync(artDiskPath, binaryBytes);
    const artId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO artifacts (id, conversation_id, filename, language, title, disk_path, size_bytes, created_at, updated_at) VALUES (?, ?, 'chart.bin', 'binary', 'Chart', ?, ?, ?, ?)"
    ).run(artId, convId, artDiskPath, binaryBytes.length, now, now);

    // Avatar attachment (conversation_id === null)
    const avatarsDir = path.join(DATA_DIR, "uploads", "avatars");
    fs.mkdirSync(avatarsDir, { recursive: true });
    const avatarId = crypto.randomUUID();
    const avatarBytes = Buffer.from([0x50, 0x4e, 0x47, 0x00, 0x42, 0x43]);
    const avatarDiskPath = path.join(avatarsDir, `${avatarId}.png`);
    fs.writeFileSync(avatarDiskPath, avatarBytes);
    db.prepare(
      "INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose) VALUES (?, NULL, NULL, 'me.png', 'image/png', ?, ?, ?, 'avatar')"
    ).run(avatarId, avatarDiskPath, avatarBytes.length, now);
    db.prepare(
      "UPDATE global_settings SET user_avatar = ?, sandbox_provider = 'bwrap', sandbox_docker_image = 'alpine:3.20', sandbox_allow_unsandboxed = 1 WHERE id = 'default'"
    ).run(`/api/uploads/${avatarId}`);

    // Compaction row
    const compactionId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO conversation_compactions (id, conversation_id, through_message_id, summary, original_tokens, summary_tokens, created_at) VALUES (?, ?, ?, 'Compacted summary', 5000, 300, ?)"
    ).run(compactionId, convId, msgId, now);

    // Rule that should only exist before replace-mode wipe
    const oldRuleId = crypto.randomUUID();

    try {
      const exportRes = await app.inject({
        method: "GET",
        url: "/api/backup/export?includeFiles=1&includeSecrets=0",
      });
      assert.equal(exportRes.statusCode, 200);
      const disp = String(exportRes.headers["content-disposition"] || "");
      assert.match(disp, /filename="blombrain-backup-\d{4}-\d{2}-\d{2}\.json"/);

      const bundle = exportRes.json();
      assert.equal(bundle.data.globalSettings.sandbox_provider, "bwrap");
      assert.equal(bundle.data.globalSettings.sandbox_docker_image, "alpine:3.20");
      assert.equal(bundle.data.globalSettings.sandbox_allow_unsandboxed, 1);
      assert.equal(bundle.data.compactions.length, 1);
      assert.equal(bundle.data.compactions[0].id, compactionId);

      const exportedArt = bundle.data.artifacts.find((a: any) => a.id === artId);
      assert.ok(exportedArt);
      assert.equal(exportedArt.base64, binaryBytes.toString("base64"));

      // Mutate state & place orphaned disk files and stale DB rows before replace import
      fs.rmSync(artDiskPath, { force: true });
      fs.rmSync(avatarDiskPath, { force: true });
      db.prepare(
        "UPDATE global_settings SET user_avatar = NULL, sandbox_provider = 'auto', sandbox_docker_image = 'node:20', sandbox_allow_unsandboxed = 0 WHERE id = 'default'"
      ).run();
      db.prepare(
        "INSERT INTO command_approval_rules (id, scope, scope_id, pattern, match_mode, allow_network, is_enabled, created_at, updated_at) VALUES (?, 'global', NULL, 'ls', 'prefix', 0, 1, ?, ?)"
      ).run(oldRuleId, now, now);

      const extraCompConv = crypto.randomUUID();
      seedConversation(extraCompConv, "Extra Conv");
      const extraCompMsg = crypto.randomUUID();
      db.prepare(
        "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, NULL, 'user', 'x', ?)"
      ).run(extraCompMsg, extraCompConv, now);
      const extraCompId = crypto.randomUUID();
      db.prepare(
        "INSERT INTO conversation_compactions (id, conversation_id, through_message_id, summary, original_tokens, summary_tokens, created_at) VALUES (?, ?, ?, 'stale', 100, 20, ?)"
      ).run(extraCompId, extraCompConv, extraCompMsg, now);

      const orphanUploadFile = path.join(DATA_DIR, "uploads", "staging", "stale-orphan.bin");
      fs.mkdirSync(path.dirname(orphanUploadFile), { recursive: true });
      fs.writeFileSync(orphanUploadFile, "orphan-bytes");

      const orphanSkillDir = path.join(DATA_DIR, "skills", "stale-orphan-skill");
      fs.mkdirSync(orphanSkillDir, { recursive: true });
      fs.writeFileSync(path.join(orphanSkillDir, "SKILL.md"), "stale");

      const importRes = await app.inject({
        method: "POST",
        url: "/api/backup/import",
        payload: { bundle, mode: "replace" },
      });
      assert.equal(importRes.statusCode, 200);

      // Binary artifact restored byte-for-byte
      const restoredArtRow = db.prepare("SELECT disk_path FROM artifacts WHERE id = ?").get(artId) as { disk_path: string };
      assert.ok(restoredArtRow);
      assert.equal(Buffer.compare(fs.readFileSync(restoredArtRow.disk_path), binaryBytes), 0);

      // Avatar restored under uploads/avatars/ (not staging)
      const restoredAvatarRow = db.prepare("SELECT disk_path FROM attachments WHERE id = ?").get(avatarId) as { disk_path: string };
      assert.ok(restoredAvatarRow);
      assert.ok(restoredAvatarRow.disk_path.startsWith(path.resolve(DATA_DIR, "uploads", "avatars")));
      assert.equal(Buffer.compare(fs.readFileSync(restoredAvatarRow.disk_path), avatarBytes), 0);

      // Sandbox settings & compactions restored
      const gsAfter = db
        .prepare("SELECT sandbox_provider, sandbox_docker_image, sandbox_allow_unsandboxed FROM global_settings WHERE id = 'default'")
        .get() as any;
      assert.equal(gsAfter.sandbox_provider, "bwrap");
      assert.equal(gsAfter.sandbox_docker_image, "alpine:3.20");
      assert.equal(gsAfter.sandbox_allow_unsandboxed, 1);

      const compactionsAfter = db.prepare("SELECT id FROM conversation_compactions").all() as Array<{ id: string }>;
      assert.deepEqual(compactionsAfter.map((c) => c.id), [compactionId]);

      // Replace mode wiped stale command_approval_rules, stale compactions, and orphaned disk files
      assert.equal(db.prepare("SELECT id FROM command_approval_rules WHERE id = ?").get(oldRuleId), undefined);
      assert.equal(fs.existsSync(orphanUploadFile), false);
      assert.equal(fs.existsSync(orphanSkillDir), false);
    } finally {
      await app.close();
    }
  });

  it("PUT /api/artifacts/:id/content updates disk_path when workspace changed", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-art-ws-"));
    const wsA = path.join(wsRoot, "wsA");
    const wsB = path.join(wsRoot, "wsB");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    const convId = crypto.randomUUID();
    const now = Date.now();
    db.prepare(
      "INSERT INTO conversations (id, title, model, workspace_path, workspace_write_enabled, created_at, updated_at) VALUES (?, 'Art WS Switch', 'mock:m', ?, 1, ?, ?)"
    ).run(convId, wsA, now, now);

    const oldPath = path.join(wsA, "notes.txt");
    fs.writeFileSync(oldPath, "old workspace content", "utf-8");
    const artId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO artifacts (id, conversation_id, filename, language, title, disk_path, size_bytes, created_at, updated_at) VALUES (?, ?, 'notes.txt', 'text', 'notes.txt', ?, 21, ?, ?)"
    ).run(artId, convId, oldPath, now, now);

    // Switch conversation workspace to wsB
    db.prepare("UPDATE conversations SET workspace_path = ? WHERE id = ?").run(wsB, convId);

    try {
      const res = await app.inject({
        method: "PUT",
        url: `/api/artifacts/${artId}/content`,
        payload: { content: "new workspace B content" },
      });
      assert.equal(res.statusCode, 200);

      const expectedNewPath = path.join(fs.realpathSync(wsB), "notes.txt");
      assert.equal(fs.readFileSync(expectedNewPath, "utf-8"), "new workspace B content");
      assert.equal(fs.readFileSync(oldPath, "utf-8"), "old workspace content");

      const updatedRow = db.prepare("SELECT disk_path FROM artifacts WHERE id = ?").get(artId) as { disk_path: string };
      assert.equal(updatedRow.disk_path, expectedNewPath);
    } finally {
      db.prepare("DELETE FROM artifacts WHERE id = ?").run(artId);
      db.prepare("DELETE FROM conversations WHERE id = ?").run(convId);
      fs.rmSync(wsRoot, { recursive: true, force: true });
      await app.close();
    }
  });
});

describe("Phase 2.5: SubagentManager, ContextWindow, ContextCompaction, Registry, Memory", () => {
  it("subagentManager keeps dirty === true Turn 1 runs past 5s until flushPendingForConversation persists them", { timeout: 15000 }, async () => {
    const convId = crypto.randomUUID();
    const manager = new SubagentManager({
      resolveModel: (modelId) => ({
        displayModelId: modelId,
        rawModelId: modelId,
        backend: {},
        adapter: {
          id: "mock",
          name: "mock",
          badgeLabel: "mock",
          buildRequest: async () => ({ url: "http://mock", init: {} }),
          createStreamParser: () => () => [],
        },
      }),
      runLoop: async () => ({
        finalContent: "Turn 1 report",
        transcriptContent: "transcript",
        filesChanged: [],
        stats: { toolCallCount: 1, passes: 1, durationMs: 10 },
        status: "completed",
        error: null,
      }),
    });

    const ac = new AbortController();
    // Note: convId is NOT in conversations table yet (Turn 1 before persistChatTurn)
    const result = await manager.spawn(
      { title: "Turn 1 dirty test", instructions: "inspect", allowWrites: false },
      {
        conversationId: convId,
        parentMessageId: "msg-t1",
        parentModel: "mock:m",
        memoryEnabled: false,
        crossChatRecallEnabled: false,
        crossChatIncludeArchived: false,
        networkToolsEnabled: false,
        disabledBuiltInTools: [],
        workspacePath: null,
        workspaceWriteEnabled: false,
        workspaceApprovalMode: "auto",
        mcpTools: [],
        overflowBehavior: "truncate_middle",
        parentAbortSignal: ac.signal,
        settings: {
          enabled: true,
          maxConcurrent: 2,
          maxToolRounds: 5,
          timeoutSec: 60,
          allowedModels: [],
          defaultModel: null,
          allowMcp: false,
        },
        onParentEvent: () => {},
      }
    );

    assert.equal(result.status, "completed");
    assert.ok(manager.getById(result.runId), "Dirty Turn 1 run must remain in memory immediately");

    // Wait past the 5000ms cleanupTimer
    await new Promise((r) => setTimeout(r, 5200));
    const stillInMemory = manager.getById(result.runId);
    assert.ok(stillInMemory, "Dirty Turn 1 run must NOT be evicted past 5s before conversation row exists");
    assert.equal(stillInMemory.report, "Turn 1 report");

    // Now persist conversation row and flush
    seedConversation(convId, "Turn 1 Persisted");
    manager.flushPendingForConversation(convId);

    const dbRow = db
      .prepare("SELECT status, report FROM subagent_runs WHERE id = ?")
      .get(result.runId) as { status: string; report: string } | undefined;
    assert.ok(dbRow, "flushPendingForConversation must persist the dirty Turn 1 subagent run");
    assert.equal(dbRow.status, "completed");
    assert.equal(dbRow.report, "Turn 1 report");

    db.prepare("DELETE FROM conversations WHERE id = ?").run(convId);
  });

  it("isMcpToolAllowedForReadOnlySubagent handles __ in server names", () => {
    const srvId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO mcp_servers (id, name, type, command_or_url, args, env, headers, is_enabled) VALUES (?, 'corp__wiki_docs', 'http', 'http://127.0.0.1:9999', '[]', '{}', '{}', 1)"
    ).run(srvId);

    try {
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: srvId,
          serverName: "corp__wiki_docs",
          name: "corp__wiki_docs__search_articles",
          inputSchema: {},
        }),
        true
      );
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: srvId,
          serverName: "corp__wiki_docs",
          name: "corp__wiki_docs__delete_article",
          inputSchema: {},
        }),
        false
      );
      // Also test fallback matching via known server names when serverName is omitted
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: srvId,
          serverName: "",
          name: "corp__wiki_docs__get_page",
          inputSchema: {},
        }),
        true
      );
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: srvId,
          serverName: "",
          name: "corp__wiki_docs__update_page",
          inputSchema: {},
        }),
        false
      );
    } finally {
      db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(srvId);
    }
  });

  it("contextWindow.ts bounds input_audio and video_url token estimates instead of raw base64 char/4 blowup", () => {
    const hugeBase64 = "A".repeat(1_000_000);
    const audioTokens = estimateTokens([
      { type: "input_audio", input_audio: { data: hugeBase64, format: "wav" } },
    ]);
    assert.ok(audioTokens <= 4100, `Expected bounded audio tokens <= 4100, got ${audioTokens}`);
    assert.ok(audioTokens >= 260, `Expected non-trivial audio tokens >= 260, got ${audioTokens}`);

    const videoDataTokens = estimateTokens([
      { type: "video_url", video_url: { url: `data:video/mp4;base64,${hugeBase64}` } },
    ]);
    assert.ok(videoDataTokens <= 4100, `Expected bounded video_url data tokens <= 4100, got ${videoDataTokens}`);

    const videoRemoteTokens = estimateTokens([
      { type: "video_url", video_url: { url: "https://example.com/clip.mp4" } },
    ]);
    assert.equal(videoRemoteTokens, 2052);

    const videoViaImageUrlTokens = estimateTokens([
      { type: "image_url", image_url: { url: `data:video/webm;base64,${hugeBase64}` } },
    ]);
    assert.ok(videoViaImageUrlTokens <= 4100);
  });

  it("contextCompaction.ts returns actual existing id on conflict upsert and strips unclosed <think> tags", async () => {
    const convId = crypto.randomUUID();
    seedConversation(convId, "Compaction Test");
    const msgId = crypto.randomUUID();
    const now = Date.now();
    db.prepare(
      "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, NULL, 'user', 'hello', ?)"
    ).run(msgId, convId, now);

    const first = saveConversationCompaction({
      conversationId: convId,
      throughMessageId: msgId,
      summary: "First summary",
      originalTokens: 1000,
      summaryTokens: 100,
    });
    const second = saveConversationCompaction({
      conversationId: convId,
      throughMessageId: msgId,
      summary: "Updated summary",
      originalTokens: 1200,
      summaryTokens: 120,
    });
    assert.equal(second.id, first.id, "Conflict upsert must return existing row id");

    // Test stripping unclosed <think> tag during compactMessagesWithLLM
    const longBody = "X".repeat(2500);
    const messages = [
      { id: "m1", role: "user", content: longBody },
      { id: "m2", role: "assistant", content: longBody },
      { id: "m3", role: "user", content: "recent turn" },
      { id: "m4", role: "assistant", content: "recent reply" },
    ];

    const { server, baseUrl } = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                content:
                  "**User Goal**: Keep this clean summary text intact.\n<think>unclosed internal reasoning that should be stripped",
              },
              finish_reason: "stop",
            },
          ],
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });

    try {
      const compacted = await compactMessagesWithLLM({
        messages,
        promptBudget: 4000,
        keepRecentGroups: 1,
        adapter: openAIAdapter,
        backend: {
          id: "b-cmp",
          name: "Cmp",
          baseUrl,
          prefix: "cmp",
          apiType: "openai",
          isEnabled: true,
          launchCommand: null,
          stopCommand: null,
          launchCwd: null,
        },
        modelId: "gpt-test",
        extraParams: {},
      });

      assert.ok(compacted, "Expected compaction to succeed");
      assert.ok(compacted.summary.includes("**User Goal**: Keep this clean summary text intact."));
      assert.equal(compacted.summary.includes("<think>"), false);
      assert.equal(compacted.summary.includes("unclosed internal reasoning"), false);
    } finally {
      db.prepare("DELETE FROM conversations WHERE id = ?").run(convId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("registry.ts prefix rename updates embedding_model, stt_model, subagent_default_model, subagent_allowed_models, and subagent_runs.model", () => {
    const backend = backendRegistry.add({
      id: crypto.randomUUID(),
      name: "Prefix Rename Backend",
      baseUrl: "http://127.0.0.1:9998",
      prefix: "oldpfx",
      apiType: "openai",
      isEnabled: false,
    });

    const convId = crypto.randomUUID();
    seedConversation(convId, "Prefix Rename Conv", "oldpfx:chat");
    const runId = crypto.randomUUID();
    const now = Date.now();
    db.prepare(
      `INSERT INTO subagent_runs (
         id, conversation_id, parent_message_id, parent_call_id,
         title, instructions, allow_writes, model, status,
         report, transcript, files_changed, stats, error, started_at, finished_at
       ) VALUES (?, ?, NULL, NULL, 't', 'i', 0, 'oldpfx:fast', 'completed', '', '', '[]', NULL, NULL, ?, ?)`
    ).run(runId, convId, now, now);

    db.prepare(
      `UPDATE global_settings SET
         embedding_model = 'oldpfx:embed',
         stt_model = 'oldpfx:whisper',
         subagent_default_model = 'oldpfx:fast',
         subagent_allowed_models = ?
       WHERE id = 'default'`
    ).run(JSON.stringify(["oldpfx:fast", "other:keep"]));

    try {
      backendRegistry.update(backend.id, {
        name: backend.name,
        baseUrl: backend.baseUrl,
        prefix: "newpfx",
        apiType: backend.apiType,
        isEnabled: backend.isEnabled,
      });

      const gs = db
        .prepare(
          "SELECT embedding_model, stt_model, subagent_default_model, subagent_allowed_models FROM global_settings WHERE id = 'default'"
        )
        .get() as any;
      assert.equal(gs.embedding_model, "newpfx:embed");
      assert.equal(gs.stt_model, "newpfx:whisper");
      assert.equal(gs.subagent_default_model, "newpfx:fast");
      assert.deepEqual(JSON.parse(gs.subagent_allowed_models), ["newpfx:fast", "other:keep"]);

      const run = db.prepare("SELECT model FROM subagent_runs WHERE id = ?").get(runId) as { model: string };
      assert.equal(run.model, "newpfx:fast");
    } finally {
      db.prepare(
        "UPDATE global_settings SET embedding_model = NULL, stt_model = NULL, subagent_default_model = NULL, subagent_allowed_models = '[]' WHERE id = 'default'"
      ).run();
      db.prepare("DELETE FROM conversations WHERE id = ?").run(convId);
      backendRegistry.remove(backend.id);
    }
  });

  it("memory.ts avoids 2-char substring false positives and clears stale embeddings when generateEmbedding returns null", async () => {
    // 2-char token must not match substring inside longer word, but must match exact token
    assert.equal(computeLexicalScore("to xyz", "tomato abc"), 0);
    assert.ok(computeLexicalScore("to xyz", "go to sleep") > 0);
    assert.ok(computeLexicalScore("tom xyz", "tomato abc") > 0);

    // Ensure generateEmbedding returns null (no embedding_model configured)
    db.prepare("UPDATE global_settings SET embedding_model = NULL WHERE id = 'default'").run();

    const memId = crypto.randomUUID();
    const now = Date.now();
    const staleVec = Buffer.from(new Float32Array([0.1, 0.2, 0.3, 0.4]).buffer);
    db.prepare(
      "INSERT INTO memories (id, content, category, tags, source_conversation_id, embedding, is_enabled, created_at, updated_at) VALUES (?, 'old text', 'general', '[]', NULL, ?, 1, ?, ?)"
    ).run(memId, staleVec, now, now);

    try {
      const updated = await updateMemory(memId, { content: "brand new text" });
      assert.ok(updated);
      assert.equal(updated.hasEmbedding, false, "Stale embedding must be cleared when generateEmbedding returns null");
      const rawRow = db.prepare("SELECT embedding FROM memories WHERE id = ?").get(memId) as { embedding: Buffer | null };
      assert.equal(rawRow.embedding, null);
    } finally {
      db.prepare("DELETE FROM memories WHERE id = ?").run(memId);
    }
  });
});

describe("Phase 2.6: Range Streams, Document Extraction, MCP, Workspace Tools, Utility Tools & HTTP 400 Guards", () => {
  it("streamFileWithRange handles suffix byte ranges, clamps end >= totalSize, and rejects malformed ranges with 416", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-range-"));
    const filePath = path.join(tmpDir, "data.bin");
    const payload = Buffer.alloc(1000);
    for (let i = 0; i < 1000; i++) payload[i] = i % 251;
    fs.writeFileSync(filePath, payload);

    const miniApp = Fastify({ logger: false });
    miniApp.get("/range", async (req, reply) => {
      return streamFileWithRange(req, reply, filePath, "application/octet-stream", "data.bin");
    });

    try {
      // Suffix byte range: bytes=-500 -> last 500 bytes (500..999)
      const suffixRes = await miniApp.inject({
        method: "GET",
        url: "/range",
        headers: { range: "bytes=-500" },
      });
      assert.equal(suffixRes.statusCode, 206);
      assert.equal(suffixRes.headers["content-range"], "bytes 500-999/1000");
      assert.equal(suffixRes.rawPayload.length, 500);
      assert.equal(Buffer.compare(suffixRes.rawPayload, payload.subarray(500, 1000)), 0);

      // Suffix larger than totalSize clamps to 0..999
      const bigSuffixRes = await miniApp.inject({
        method: "GET",
        url: "/range",
        headers: { range: "bytes=-5000" },
      });
      assert.equal(bigSuffixRes.statusCode, 206);
      assert.equal(bigSuffixRes.headers["content-range"], "bytes 0-999/1000");
      assert.equal(bigSuffixRes.rawPayload.length, 1000);

      // Clamps end >= totalSize
      const clampEndRes = await miniApp.inject({
        method: "GET",
        url: "/range",
        headers: { range: "bytes=900-5000" },
      });
      assert.equal(clampEndRes.statusCode, 206);
      assert.equal(clampEndRes.headers["content-range"], "bytes 900-999/1000");
      assert.equal(clampEndRes.rawPayload.length, 100);

      // Malformed non-numeric or invalid ranges return 416
      for (const badRange of ["bytes=abc-def", "bytes=10px-20", "bytes=-0", "bytes=-", "bytes=100", "bytes=2000-2500"]) {
        const res = await miniApp.inject({
          method: "GET",
          url: "/range",
          headers: { range: badRange },
        });
        assert.equal(res.statusCode, 416, `Expected 416 for Range: ${badRange}, got ${res.statusCode}`);
        assert.equal(res.headers["content-range"], "bytes */1000");
      }
    } finally {
      await miniApp.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("documentExtractor.ts handles out-of-range XML numeric codepoints without throwing RangeError", () => {
    const xml = `<w:document><w:body><w:p><w:r><w:t>Hello &#65; &#9999999999; &#x110000; &#xFFFFFFFF;</w:t></w:r></w:p></w:body></w:document>`;
    const docxBuf = createStoredZip([
      { name: "word/document.xml", content: Buffer.from(xml, "utf-8") },
    ]);

    const extracted = extractDocxText(docxBuf);
    assert.ok(extracted !== null);
    assert.ok(extracted.includes("Hello A"));
    assert.ok(extracted.includes("&#9999999999;"));
    assert.ok(extracted.includes("&#x110000;"));
  });

  it("mcp.ts handles invalid new URL() without sticking in connecting and supports __ in server names", async () => {
    const badSrv = mcpManager.upsertServer({
      name: "bad_url_srv",
      type: "http",
      commandOrUrl: "http://[::invalid-url",
      isEnabled: true,
    });

    const srvWithDunders = mcpManager.upsertServer({
      name: "acme__analytics",
      type: "http",
      commandOrUrl: "http://127.0.0.1:1",
      isEnabled: false,
    });

    try {
      const client = await mcpManager.getClient(badSrv.id);
      assert.equal(client, null);
      const after = mcpManager.getAllServers().find((s) => s.id === badSrv.id);
      assert.ok(after);
      assert.equal(after.status, "error");
      assert.match(after.error || "", /Invalid server URL/i);

      // callTool resolves server "acme__analytics" (not "acme")
      const callRes = await mcpManager.callTool("acme__analytics__run_query", {});
      assert.equal(callRes.isError, true);
      assert.ok(
        callRes.content.includes("acme__analytics"),
        `Expected error referencing 'acme__analytics', got: ${callRes.content}`
      );
    } finally {
      mcpManager.deleteServer(badSrv.id);
      mcpManager.deleteServer(srvWithDunders.id);
    }
  });

  it("workspace_rename overwrite snapshots destination for revertWorkspaceCheckpoint and workspace_write/edit handle binary files safely", async () => {
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p2-ws-"));
    const convId = crypto.randomUUID();
    seedConversation(convId, "WS Rename & Binary");

    const ctx: any = {
      conversationId: convId,
      callId: "call-ws-1",
      workspacePath: wsDir,
      workspaceWriteEnabled: true,
      workspaceApprovalMode: "auto",
      autoApproveCommands: true,
      networkToolsEnabled: false,
    };

    try {
      // 1. workspace_rename with overwrite: true snapshots overwritten destination
      const srcPath = path.join(wsDir, "src.txt");
      const destPath = path.join(wsDir, "dest.txt");
      fs.writeFileSync(srcPath, "source file content", "utf-8");
      fs.writeFileSync(destPath, "original destination content", "utf-8");

      const renameRes = await workspaceRenameToolDef.execute(
        { from_path: "src.txt", to_path: "dest.txt", overwrite: true },
        ctx
      );
      assert.equal(renameRes.isError, undefined);
      assert.ok(renameRes.checkpointId);
      assert.equal(fs.existsSync(srcPath), false);
      assert.equal(fs.readFileSync(destPath, "utf-8"), "source file content");

      revertWorkspaceCheckpoint(convId, renameRes.checkpointId!);
      assert.equal(fs.readFileSync(srcPath, "utf-8"), "source file content");
      assert.equal(fs.readFileSync(destPath, "utf-8"), "original destination content");

      // 2. workspace_write on binary file does not decode binary into checkpoint previous_content
      const binPath = path.join(wsDir, "sample.bin");
      fs.writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]));

      const editBinRes = await workspaceEditToolDef.execute(
        { path: "sample.bin", target: "a", replacement: "b" },
        ctx
      );
      assert.equal(editBinRes.isError, true);
      assert.match(editBinRes.content, /Cannot edit binary file/i);

      const writeBinRes = await workspaceWriteToolDef.execute(
        { path: "sample.bin", content: "replaced text", overwrite: true },
        ctx
      );
      assert.equal(writeBinRes.isError, undefined);
      assert.ok(writeBinRes.content.includes("(binary file"));
      const cpRow = db
        .prepare("SELECT previous_content FROM workspace_checkpoints WHERE id = ?")
        .get(writeBinRes.checkpointId!) as { previous_content: string | null };
      assert.equal(cpRow.previous_content, null);

      // workspace_write rejects existing directory cleanly
      fs.mkdirSync(path.join(wsDir, "subdir"));
      const dirWriteRes = await workspaceWriteToolDef.execute(
        { path: "subdir", content: "nope", overwrite: true },
        ctx
      );
      assert.equal(dirWriteRes.isError, true);
      assert.match(dirWriteRes.content, /existing directory/i);
    } finally {
      db.prepare("DELETE FROM workspace_checkpoints WHERE conversation_id = ?").run(convId);
      db.prepare("DELETE FROM conversations WHERE id = ?").run(convId);
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it("utility tools reject prototype keys, NaN, invalid calendar dates, and unclosed CSV quotes cleanly", async () => {
    const dummyCtx = {} as any;

    // mathEval
    for (const badExpr of ["toString(1)", "constructor(1)", "__proto__(1)"]) {
      const r = await mathEvalTool.execute({ expression: badExpr }, dummyCtx);
      assert.equal(r.isError, true, `Expected math_eval to reject ${badExpr}`);
    }

    // unitConvert
    for (const badArgs of [
      { category: "__proto__", value: 1, from: "m", to: "km" },
      { category: "length", value: 1, from: "constructor", to: "m" },
      { category: "length", value: Number.NaN, from: "m", to: "km" },
    ]) {
      const r = await unitConvertTool.execute(badArgs, dummyCtx);
      assert.equal(r.isError, true);
    }

    // colorTool
    for (const badArgs of [
      { action: "convert", color: "rgb(NaN, 0, 0)" },
      { action: "convert", color: "hsl(Infinity, 50%, 50%)" },
      { action: "convert", color: { r: "bad", g: 0, b: 0 } },
    ]) {
      const r = await colorTool.execute(badArgs, dummyCtx);
      assert.equal(r.isError, true);
    }

    // dateMathTool
    for (const badArgs of [
      { action: "format", date: "2026-02-31" },
      { action: "format", date: "2026-99-99" },
      { action: "add", date: "2026-01-15", unit: "__proto__", amount: 1 },
    ]) {
      const r = await dateMathTool.execute(badArgs, dummyCtx);
      assert.equal(r.isError, true);
    }

    // csvTool
    const unclosedCsv = await csvTool.execute({ action: "parse", text: 'a,"unclosed' }, dummyCtx);
    assert.equal(unclosedCsv.isError, true);
    assert.match(unclosedCsv.content, /unclosed quoted field/i);

    const midQuoteCsv = await csvTool.execute({ action: "parse", text: 'col1,col2\na,foo"bar' }, dummyCtx);
    assert.equal(midQuoteCsv.isError, undefined);
    const parsedMid = JSON.parse(midQuoteCsv.content);
    assert.equal(parsedMid.rows[0].col2, 'foo"bar');

    const protoStringify = await csvTool.execute(
      { action: "stringify", data: [{ name: "Alice" }], columns: ["toString", "name"] },
      dummyCtx
    );
    assert.equal(protoStringify.isError, undefined);
    const parsedOut = JSON.parse(protoStringify.content);
    assert.equal(parsedOut.csv, "toString,name\n,Alice");
  });

  it("route guards return HTTP 400 (not 500) on malformed payloads and bad decodeURIComponent across skills, memories, folders, promptTemplates, settings, models, and speech", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    const folderRes = await app.inject({
      method: "POST",
      url: "/api/folders",
      payload: { name: "Valid Folder" },
    });
    assert.equal(folderRes.statusCode, 201);
    const folderId = folderRes.json().id;

    try {
      const badRequests: Array<{ method: "POST" | "PUT" | "PATCH"; url: string; payload: any }> = [
        // skills
        { method: "POST", url: "/api/skills", payload: { name: 123, description: "d", instructions: "i" } },
        { method: "PUT", url: "/api/skills/valid-skill", payload: { name: "ok", description: "d", instructions: "i", keywords: 99 } },
        { method: "POST", url: "/api/skills/import", payload: { dirPath: 123 } },
        // memories
        { method: "POST", url: "/api/memories", payload: { content: 123 } },
        { method: "POST", url: "/api/memories", payload: { content: "ok", tags: [123] } },
        { method: "PUT", url: "/api/memories/nonexistent", payload: { content: 123 } },
        { method: "PUT", url: "/api/conversations/c1/scratchpad", payload: { key: "k", content: 123 } },
        // folders
        { method: "POST", url: "/api/folders", payload: { name: 123 } },
        { method: "POST", url: "/api/folders", payload: { name: "f", workspaceWriteEnabled: "yes" } },
        { method: "PATCH", url: `/api/folders/${folderId}`, payload: { name: 123 } },
        // promptTemplates
        { method: "POST", url: "/api/prompt-templates", payload: { name: 123, content: "x" } },
        { method: "POST", url: "/api/prompt-templates", payload: { name: "ok", content: "x", description: 42 } },
        // settings
        { method: "PATCH", url: "/api/settings", payload: { theme: 123 } },
        { method: "PATCH", url: "/api/settings", payload: { userAvatar: "/api/uploads/%E0%A4%A" } },
        // models
        { method: "POST", url: "/api/models", payload: { name: 123, baseModelId: "m" } },
        { method: "POST", url: "/api/models", payload: { name: "p", baseModelId: "m", icon: "/api/uploads/%E0%A4%A" } },
        { method: "PUT", url: "/api/models/mock:m", payload: { systemPrompt: 123 } },
        // speech
        { method: "POST", url: "/api/speech/synthesize", payload: { text: 123 } },
        { method: "POST", url: "/api/speech/synthesize", payload: { text: "   " } },
      ];

      for (const reqCase of badRequests) {
        const res = await app.inject({
          method: reqCase.method,
          url: reqCase.url,
          payload: reqCase.payload,
        });
        assert.equal(
          res.statusCode,
          400,
          `Expected 400 for ${reqCase.method} ${reqCase.url} with ${JSON.stringify(reqCase.payload)}, got ${res.statusCode}`
        );
      }
    } finally {
      await app.inject({ method: "DELETE", url: `/api/folders/${folderId}` });
      await app.close();
    }
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { openAIAdapter } from "../../adapters/openai.js";
import {
  applyLoopRecoveryToBuildParams,
  RunInterruptHandle,
  StreamLoopDetector,
  ToolLoopTracker,
} from "../agent/loopDetector.js";
import { runAgentLoop, type SubagentLoopEvent } from "../agent/agentLoop.js";

describe("StreamLoopDetector", () => {
  it("detects single-character and short-phrase floods", () => {
    const det = new StreamLoopDetector("balanced");
    const hit1 = det.ingest("content", "Hello world! " + "a".repeat(160));
    assert.ok(hit1);
    assert.equal(hit1.reason, "char_flood");

    const det2 = new StreamLoopDetector("balanced");
    let hit2 = null;
    for (let i = 0; i < 20; i++) {
      hit2 = det2.ingest("reasoning", "wait no, ");
      if (hit2) break;
    }
    assert.ok(hit2);
    assert.equal(hit2.channel, "reasoning");
  });

  it("detects exact repeating sentences and paragraphs in reasoning and content", () => {
    const det = new StreamLoopDetector("balanced");
    const sentence = "Let me carefully re-verify the boundary condition for the parser before editing anything. ";
    let hit = null;
    for (let i = 0; i < 6; i++) {
      hit = det.ingest("reasoning", sentence);
      if (hit) break;
    }
    assert.ok(hit, "Expected exact sentence loop to be detected");
    assert.equal(hit.reason, "exact_repeat");
    assert.equal(hit.channel, "reasoning");
  });

  it("detects repeating tool argument JSON streams", () => {
    const det = new StreamLoopDetector("balanced");
    const chunk = '  {"item": "duplicate_entry", "value": "still_looping_forever"},\n';
    let hit = null;
    for (let i = 0; i < 8; i++) {
      hit = det.ingest("tool_args", chunk, "0");
      if (hit) break;
    }
    assert.ok(hit, "Expected tool_args loop to be detected");
    assert.equal(hit.channel, "tool_args");
  });

  it("detects numbered reasoning spirals via line_cycle", () => {
    const det = new StreamLoopDetector("balanced");
    let hit = null;
    for (let i = 1; i <= 10; i++) {
      hit = det.ingest(
        "reasoning",
        `Wait, let me double check step ${i} to make sure I didn't miss anything important.\n`
      );
      if (hit) break;
    }
    assert.ok(hit, "Expected numbered reasoning spiral to be detected");
    assert.equal(hit.reason, "line_cycle");
  });

  it("does NOT false-positive on normal Markdown tables, code blocks, or varied prose", () => {
    const det = new StreamLoopDetector("strict");
    const markdownWithCodeAndTable = [
      "Here is a summary of the module architecture and API endpoints across all services.",
      "",
      "| Endpoint | Method | Purpose | Status |",
      "| --- | --- | --- | --- |",
      "| /api/health | GET | Check server health | Active |",
      "| /api/models | GET | List configured models | Active |",
      "| /api/settings | PATCH | Update global settings | Active |",
      "| /api/conversations | GET | List saved chats | Active |",
      "| /api/subagents | GET | Inspect subagent runs | Active |",
      "",
      "```typescript",
      "export function computeTotals(items: Array<{ count: number; weight: number }>) {",
      "  let totalCount = 0;",
      "  let totalWeight = 0;",
      "  for (const item of items) {",
      "    totalCount += item.count;",
      "    totalWeight += item.weight;",
      "  }",
      "  return { totalCount, totalWeight };",
      "}",
      "```",
      "",
      "Each endpoint validates its input payload, executes within a SQLite transaction when mutating state, and returns structured JSON responses.",
    ].join("\n");

    // Feed in realistic small streaming chunks
    for (let i = 0; i < markdownWithCodeAndTable.length; i += 24) {
      const hit = det.ingest("content", markdownWithCodeAndTable.slice(i, i + 24));
      assert.equal(hit, null, `Unexpected false positive at offset ${i}: ${JSON.stringify(hit)}`);
    }
  });
});

describe("ToolLoopTracker", () => {
  it("warns on repeated failing calls and escalates to halt if ignored", () => {
    const tracker = new ToolLoopTracker("balanced");
    const args = { command: "npm test" };

    // First 3 failing executions are recorded
    for (let i = 0; i < 3; i++) {
      assert.equal(tracker.checkBeforeExecute("workspace_run", args).detected, false);
      tracker.recordResult("workspace_run", args, true, "Error: test failed");
    }

    // 4th attempt triggers warning #1
    const c1 = tracker.checkBeforeExecute("workspace_run", args);
    assert.equal(c1.detected, true);
    assert.equal(c1.action, "warn");

    // 5th attempt triggers warning #2
    const c2 = tracker.checkBeforeExecute("workspace_run", args);
    assert.equal(c2.detected, true);
    assert.equal(c2.action, "warn");

    // 6th attempt escalates to halt
    const c3 = tracker.checkBeforeExecute("workspace_run", args);
    assert.equal(c3.detected, true);
    assert.equal(c3.action, "halt");
  });

  it("detects A -> B -> A -> B -> A -> B cyclic tool calls", () => {
    const tracker = new ToolLoopTracker("balanced");
    const a = { path: "a.ts" };
    const b = { path: "b.ts" };

    for (let i = 0; i < 2; i++) {
      assert.equal(tracker.checkBeforeExecute("workspace_read", a).detected, false);
      tracker.recordResult("workspace_read", a, false, "contents A");
      assert.equal(tracker.checkBeforeExecute("workspace_read", b).detected, false);
      tracker.recordResult("workspace_read", b, false, "contents B");
    }

    // 3rd cycle: A is ok, B completes 3 full A->B cycles
    assert.equal(tracker.checkBeforeExecute("workspace_read", a).detected, false);
    tracker.recordResult("workspace_read", a, false, "contents A");

    const cycleHit = tracker.checkBeforeExecute("workspace_read", b);
    assert.equal(cycleHit.detected, true);
    assert.equal(cycleHit.reason, "tool_cycle");
    assert.equal(cycleHit.action, "warn");
  });

  it("detects runaway same-tool streaks even when every call has a different query", () => {
    const tracker = new ToolLoopTracker("balanced");
    // 15 distinct workspace_search queries are allowed under balanced
    for (let i = 1; i <= 15; i++) {
      const args = { query: `0.${String(i).padStart(2, "0")}` };
      assert.equal(tracker.checkBeforeExecute("workspace_search", args).detected, false);
      tracker.recordResult("workspace_search", args, false, `Match line ${i}`);
    }

    // 16th and 17th distinct queries trigger warn; 18th escalates to halt
    const w1 = tracker.checkBeforeExecute("workspace_search", { query: "0.16" });
    assert.equal(w1.detected, true);
    assert.equal(w1.reason, "tool_streak");
    assert.equal(w1.action, "warn");

    const w2 = tracker.checkBeforeExecute("workspace_search", { query: "0.17" });
    assert.equal(w2.detected, true);
    assert.equal(w2.action, "warn");

    const h = tracker.checkBeforeExecute("workspace_search", { query: "0.18" });
    assert.equal(h.detected, true);
    assert.equal(h.action, "halt");

    // Switching to another tool resets both streak and consecutive blocks
    assert.equal(tracker.checkBeforeExecute("workspace_read", { path: "src/app.ts" }).detected, false);
    tracker.recordResult("workspace_read", { path: "src/app.ts" }, false, "file body");
    assert.equal(tracker.checkBeforeExecute("workspace_search", { query: "0.19" }).detected, false);
  });
});

describe("applyLoopRecoveryToBuildParams", () => {
  it("injects transient recovery note into last tool/user message without mutating original", () => {
    const originalMessages = [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "Inspect files" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", name: "read", content: "file data" },
    ];
    const origToolContent = originalMessages[3].content;

    const patched = applyLoopRecoveryToBuildParams({
      buildParams: {
        backend: { id: "b1", name: "Local", baseUrl: "http://localhost:1234/v1", apiKey: "", apiType: "lmstudio", prefix: "lm" },
        modelId: "qwen3-coder",
        messages: originalMessages,
        extraParams: {},
        temperature: 0.4,
      },
      adapterId: "lmstudio",
      detection: {
        channel: "reasoning",
        reason: "exact_repeat",
        summary: "repeated sentence in reasoning (4x)",
        sample: "Let me check again...",
        repeatCount: 4,
        unitLength: 80,
      },
      attempt: 2,
    });

    assert.equal(originalMessages[3].content, origToolContent, "Original message must not be mutated");
    assert.equal(patched.messages.length, originalMessages.length, "Role sequence length preserved");
    assert.match(patched.messages[3].content, /System recovery note \(attempt 2\/3\)/);
    assert.equal(patched.temperature, 0.6);
    assert.ok(patched.extraParams.frequency_penalty > 0);
  });

  it("skips sampling tweaks for reasoning models like o3", () => {
    const patched = applyLoopRecoveryToBuildParams({
      buildParams: {
        backend: { id: "b1", name: "OpenAI", baseUrl: "https://api.openai.com/v1", apiKey: "k", apiType: "openai", prefix: "oa" },
        modelId: "o3-mini",
        messages: [{ role: "user", content: "Hi" }],
        extraParams: {},
      },
      adapterId: "openai",
      detection: {
        channel: "content",
        reason: "exact_repeat",
        summary: "repeated sentence in output (4x)",
        sample: "Loop...",
        repeatCount: 4,
        unitLength: 70,
      },
      attempt: 2,
    });

    assert.equal(patched.temperature, undefined);
    assert.equal(patched.extraParams.frequency_penalty, undefined);
  });
});

describe("runAgentLoop loop recovery & unlimited timeout", () => {
  it("clears ONLY the looped pass, preserves earlier tool work, and succeeds on retry with timeoutMs=0", async () => {
    let callNum = 0;
    const seenBodies: any[] = [];

    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const parsed = JSON.parse(body);
        seenBodies.push(parsed);
        callNum++;

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const writeChunk = (obj: any) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

        if (callNum === 1) {
          // Pass 1: clean tool call
          writeChunk({
            id: "c1",
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [{
                  index: 0,
                  id: "tc_1",
                  type: "function",
                  function: { name: "workspace_list", arguments: JSON.stringify({ path: "." }) },
                }],
              },
              finish_reason: "tool_calls",
            }],
          });
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (callNum === 2) {
          // Pass 2: enters an infinite repetition loop mid-stream
          const repeatedLine = "I should double check the exact directory listing again before writing my final summary report. ";
          for (let i = 0; i < 12; i++) {
            writeChunk({
              id: "c2",
              choices: [{ index: 0, delta: { content: repeatedLine } }],
            });
          }
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        // Pass 3 (retry of pass 2): clean concise answer
        writeChunk({
          id: "c3",
          choices: [{
            index: 0,
            delta: { content: "Recovered cleanly: workspace contains index.ts." },
            finish_reason: "stop",
          }],
        });
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;

    try {
      const events: SubagentLoopEvent[] = [];
      const ac = new AbortController();
      const result = await runAgentLoop({
        runId: "loop-test-1",
        title: "Loop Recovery Test",
        conversationId: "conv-loop-1",
        adapter: openAIAdapter,
        buildParams: {
          backend: { id: "mock", name: "Mock", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "", apiType: "openai", prefix: "mock" },
          modelId: "mock-model",
        },
        initialMessages: [
          { role: "system", content: "You are a subagent." },
          { role: "user", content: "List workspace files." },
        ],
        toolDefinitions: [{ type: "function", function: { name: "workspace_list", parameters: { type: "object", properties: {} } } }],
        allowedBuiltInToolNames: new Set(["workspace_list"]),
        builtInCtx: { conversationId: "conv-loop-1" },
        mcpTools: [],
        contextLimit: null,
        maxToolRounds: 10,
        timeoutMs: 0, // disabled timeout
        loopDetection: { enabled: true, sensitivity: "balanced" },
        abortController: ac,
        onEvent: (ev) => events.push(ev),
        executeBuiltInTool: async () => ({ content: "index.ts\npackage.json", isError: false }),
      });

      assert.equal(result.status, "completed");
      assert.equal(callNum, 3, "Expected pass 1 (tool) + pass 2 (looped) + pass 3 (recovered)");
      assert.equal(result.finalContent, "Recovered cleanly: workspace contains index.ts.");
      // Earlier tool execution from pass 1 MUST still be preserved in transcriptContent!
      assert.ok(result.transcriptContent.includes("<tool_execution>"), "Pass 1 tool execution preserved");
      // Looped sentence MUST be cleared from transcriptContent!
      assert.equal(
        result.transcriptContent.includes("double check the exact directory listing again"),
        false,
        "Looped pass content must be cleared"
      );
      // Inline loop recovery notice and transcript_replace event emitted
      assert.ok(result.transcriptContent.includes('"kind":"loop_recovered"'));
      assert.ok(events.some((e) => e.kind === "transcript_replace"));
      // Recovery prompt injected on pass 3
      const pass3LastMsg = seenBodies[2].messages[seenBodies[2].messages.length - 1];
      assert.match(String(pass3LastMsg.content), /System recovery note/);
    } finally {
      server.close();
    }
  });

  it("halts a runaway distinct-query workspace_search streak and forces a tools-disabled wrap-up report", async () => {
    let reqCount = 0;
    const seenBodies: any[] = [];

    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const parsed = JSON.parse(body);
        seenBodies.push(parsed);
        reqCount++;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const writeChunk = (obj: any) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

        // When tools are removed on the forced wrap-up pass, produce the final summary
        if (!parsed.tools || parsed.tools.length === 0) {
          writeChunk({
            id: `wrap-${reqCount}`,
            choices: [{
              index: 0,
              delta: { content: "Wrapped up after search streak with partial findings." },
              finish_reason: "stop",
            }],
          });
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        // Otherwise keep emitting batches of distinct workspace_search calls
        const base = (reqCount - 1) * 5;
        writeChunk({
          id: `srch-${reqCount}`,
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: Array.from({ length: 5 }, (_, idx) => ({
                index: idx,
                id: `tc_s_${base + idx}`,
                type: "function",
                function: {
                  name: "workspace_search",
                  arguments: JSON.stringify({ query: `0.${base + idx}` }),
                },
              })),
            },
            finish_reason: "tool_calls",
          }],
        });
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;

    try {
      let executedSearches = 0;
      const result = await runAgentLoop({
        runId: "streak-wrap-1",
        title: "Search Streak Test",
        conversationId: "conv-streak-1",
        adapter: openAIAdapter,
        buildParams: {
          backend: { id: "mock", name: "Mock", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "", apiType: "openai", prefix: "mock" },
          modelId: "mock-model",
        },
        initialMessages: [
          { role: "system", content: "You are a subagent." },
          { role: "user", content: "Investigate constants." },
        ],
        toolDefinitions: [{ type: "function", function: { name: "workspace_search", parameters: { type: "object", properties: { query: { type: "string" } } } } }],
        allowedBuiltInToolNames: new Set(["workspace_search"]),
        builtInCtx: { conversationId: "conv-streak-1" },
        mcpTools: [],
        contextLimit: null,
        maxToolRounds: 100,
        timeoutMs: 0,
        loopDetection: { enabled: true, sensitivity: "strict" },
        abortController: new AbortController(),
        executeBuiltInTool: async () => {
          executedSearches++;
          return { content: `Found match #${executedSearches}`, isError: false };
        },
      });

      assert.equal(result.status, "completed");
      assert.equal(result.finalContent, "Wrapped up after search streak with partial findings.");
      // Under strict (0.6 * 15 = 9), execution stops well under 15 searches instead of looping hundreds of times!
      assert.ok(executedSearches <= 12, `Expected runaway search streak to stop early, ran ${executedSearches}`);
      const lastBody = seenBodies[seenBodies.length - 1];
      assert.ok(!lastBody.tools || lastBody.tools.length === 0, "Wrap-up pass must disable tools");
    } finally {
      server.close();
    }
  });

  it("supports manual RunInterruptHandle to break an in-flight pass and force a final report", async () => {
    let reqCount = 0;
    const interrupt = new RunInterruptHandle();

    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const parsed = JSON.parse(body);
        reqCount++;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const writeChunk = (obj: any) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

        if (reqCount === 1) {
          // Stream slowly so manual interrupt fires mid-pass
          writeChunk({
            id: "slow-1",
            choices: [{ index: 0, delta: { content: "Stuck thinking slowly..." } }],
          });
          setTimeout(() => interrupt.request(), 40);
          const keepAlive = setTimeout(() => {
            if (!res.writableEnded) {
              res.write("data: [DONE]\n\n");
              res.end();
            }
          }, 5000);
          res.on("close", () => clearTimeout(keepAlive));
          return;
        }

        // Pass 2: retry pass keeps tools enabled and receives the recovery note
        assert.ok(Array.isArray(parsed.tools) && parsed.tools.length > 0, "Break-loop retry must keep tools enabled");
        const lastMsg = parsed.messages[parsed.messages.length - 1];
        assert.match(String(lastMsg.content), /System recovery note/);
        writeChunk({
          id: "wrap-ok",
          choices: [{
            index: 0,
            delta: { content: "Final report produced after manual loop break." },
            finish_reason: "stop",
          }],
        });
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;

    try {
      const result = await runAgentLoop({
        runId: "manual-int-1",
        title: "Manual Interrupt Test",
        conversationId: "conv-int-1",
        adapter: openAIAdapter,
        buildParams: {
          backend: { id: "mock", name: "Mock", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "", apiType: "openai", prefix: "mock" },
          modelId: "mock-model",
        },
        initialMessages: [
          { role: "system", content: "You are a subagent." },
          { role: "user", content: "Do work." },
        ],
        toolDefinitions: [{ type: "function", function: { name: "workspace_list", parameters: { type: "object", properties: {} } } }],
        allowedBuiltInToolNames: new Set(["workspace_list"]),
        builtInCtx: { conversationId: "conv-int-1" },
        mcpTools: [],
        contextLimit: null,
        maxToolRounds: 20,
        timeoutMs: 0,
        interrupt,
        abortController: new AbortController(),
      });

      assert.equal(result.status, "completed");
      assert.equal(result.finalContent, "Final report produced after manual loop break.");
      assert.equal(reqCount, 2);
      assert.ok(result.transcriptContent.includes("Loop break requested"));
      assert.equal(result.transcriptContent.includes("Stuck thinking slowly..."), false);
    } finally {
      server.close();
    }
  });
});

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApiAdapter, StreamEvent } from "../../adapters/types.js";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-agent-loop-test-"));
process.env.BLOMBRAIN_DATA_DIR = tempDataDir;

const { runAgentLoop } = await import("../agent/agentLoop.js");

after(() => {
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch { }
});

/**
 * Create a mock adapter + global fetch stub that streams scripted StreamEvents per pass.
 */
function createScriptedHarness(passes: StreamEvent[][]) {
  let callIndex = 0;
  const originalFetch = globalThis.fetch;

  const adapter: ApiAdapter = {
    buildRequest: async () => ({
      url: "http://mock-llm.local/v1/chat/completions",
      init: { method: "POST" },
    }),
    createStreamParser: () => {
      const idx = callIndex++;
      const scripted = passes[idx] ?? [{ delta: "Done.", streamEnded: true }];
      let emitted = false;
      return () => {
        if (emitted) return [];
        emitted = true;
        return scripted;
      };
    },
    fetchModels: async () => [],
  };

  globalThis.fetch = (async (_input: any, init?: RequestInit) => {
    if (init?.signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("tick"));
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  }) as typeof fetch;

  return {
    adapter,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

describe("runAgentLoop", () => {
  it("runs multi-round tool calls, tracks filesChanged, and strips thinking from final report", async () => {
    const harness = createScriptedHarness([
      [
        { reasoning: "Checking file first" },
        {
          toolCalls: [
            {
              index: 0,
              id: "call_1",
              function: {
                name: "workspace_edit",
                arguments: JSON.stringify({ path: "src/app.ts", old_text: "a", new_text: "b" }),
              },
            },
          ],
          usage: { promptTokens: 100, completionTokens: 25, totalTokens: 125 },
          streamEnded: true,
        },
      ],
      [
        { reasoning: "Summarizing changes" },
        { delta: "Edited src/app.ts successfully.", streamEnded: true, usage: { promptTokens: 150, completionTokens: 20, totalTokens: 170 } },
      ],
    ]);

    try {
      const events: any[] = [];
      const result = await runAgentLoop({
        runId: "run-multi-1",
        title: "Edit app.ts",
        conversationId: "conv-loop-1",
        adapter: harness.adapter,
        buildParams: { backend: {}, modelId: "mock" },
        initialMessages: [{ role: "user", content: "Edit app.ts" }],
        toolDefinitions: [{ type: "function", function: { name: "workspace_edit", parameters: {} } }],
        allowedBuiltInToolNames: new Set(["workspace_edit"]),
        builtInCtx: { conversationId: "conv-loop-1", workspaceApprovalMode: "never" },
        mcpTools: [],
        contextLimit: 16384,
        maxToolRounds: 5,
        timeoutMs: 30_000,
        abortController: new AbortController(),
        onEvent: (ev) => events.push(ev),
        executeBuiltInTool: async (name, args) => {
          assert.equal(name, "workspace_edit");
          assert.equal(args.path, "src/app.ts");
          return {
            content: "Applied 1 edit to src/app.ts",
            diffStats: { added: 3, removed: 1 },
            checkpointId: "cp-1",
          };
        },
      });

      assert.equal(result.status, "completed");
      assert.equal(result.finalContent, "Edited src/app.ts successfully.");
      assert.equal(result.stats.toolCallCount, 1);
      assert.equal(result.stats.passes, 2);
      assert.equal(result.filesChanged.length, 1);
      assert.deepEqual(result.filesChanged[0], {
        path: "src/app.ts",
        action: "edit",
        diffStats: { added: 3, removed: 1 },
        checkpointId: "cp-1",
      });
      assert.match(result.transcriptContent, /<tool_execution>/);
      assert.ok(events.some((e) => e.kind === "tool_execution" && e.execution.status === "completed"));
    } finally {
      harness.restore();
    }
  });

  it("blocks disallowed tools even if the model attempts to call them", async () => {
    const harness = createScriptedHarness([
      [
        {
          toolCalls: [
            { index: 0, id: "call_blocked", function: { name: "spawn_subagent", arguments: '{"title":"Nested","instructions":"Nope"}' } },
          ],
          streamEnded: true,
        },
      ],
      [{ delta: "Acknowledged tool is blocked.", streamEnded: true }],
    ]);

    let executedAny = false;
    try {
      const result = await runAgentLoop({
        runId: "run-block-1",
        title: "No recursion",
        conversationId: "conv-loop-2",
        adapter: harness.adapter,
        buildParams: { backend: {}, modelId: "mock" },
        initialMessages: [{ role: "user", content: "Try spawning" }],
        toolDefinitions: [],
        allowedBuiltInToolNames: new Set(["workspace_read"]),
        builtInCtx: { conversationId: "conv-loop-2" },
        mcpTools: [],
        contextLimit: 16384,
        maxToolRounds: 3,
        timeoutMs: 30_000,
        abortController: new AbortController(),
        executeBuiltInTool: async () => {
          executedAny = true;
          return { content: "should not execute" };
        },
      });

      assert.equal(executedAny, false);
      assert.equal(result.status, "completed");
      assert.match(result.transcriptContent, /not available to this subagent/);
    } finally {
      harness.restore();
    }
  });

  it("returns round_limit with partial report when maxToolRounds is exceeded", async () => {
    const harness = createScriptedHarness([
      [
        { delta: "Step 1 findings." },
        {
          toolCalls: [{ index: 0, id: "c1", function: { name: "math_eval", arguments: '{"expression":"1+1"}' } }],
          streamEnded: true,
        },
      ],
      [
        { delta: "Step 2 still working." },
        {
          toolCalls: [{ index: 0, id: "c2", function: { name: "math_eval", arguments: '{"expression":"2+2"}' } }],
          streamEnded: true,
        },
      ],
      [
        { delta: "Partial summary after round limit.", streamEnded: true },
      ],
    ]);

    try {
      const result = await runAgentLoop({
        runId: "run-limit-1",
        title: "Round limit test",
        conversationId: "conv-loop-3",
        adapter: harness.adapter,
        buildParams: { backend: {}, modelId: "mock" },
        initialMessages: [{ role: "user", content: "Loop" }],
        toolDefinitions: [{ type: "function", function: { name: "math_eval", parameters: {} } }],
        allowedBuiltInToolNames: new Set(["math_eval"]),
        builtInCtx: { conversationId: "conv-loop-3" },
        mcpTools: [],
        contextLimit: 16384,
        maxToolRounds: 1,
        timeoutMs: 30_000,
        abortController: new AbortController(),
        executeBuiltInTool: async () => ({ content: "4" }),
      });

      assert.equal(result.status, "round_limit");
      assert.equal(result.finalContent, "Partial summary after round limit.");
    } finally {
      harness.restore();
    }
  });

  it("returns cancelled when abortController is aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const harness = createScriptedHarness([]);
    try {
      const result = await runAgentLoop({
        runId: "run-abort-1",
        title: "Aborted run",
        conversationId: "conv-loop-4",
        adapter: harness.adapter,
        buildParams: { backend: {}, modelId: "mock" },
        initialMessages: [{ role: "user", content: "Abort me" }],
        toolDefinitions: [],
        allowedBuiltInToolNames: new Set(),
        builtInCtx: { conversationId: "conv-loop-4" },
        mcpTools: [],
        contextLimit: 16384,
        maxToolRounds: 3,
        timeoutMs: 30_000,
        abortController: ac,
      });
      assert.equal(result.status, "cancelled");
    } finally {
      harness.restore();
    }
  });
});

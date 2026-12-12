import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApiAdapter } from "../../adapters/types.js";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-subagent-mgr-test-"));
process.env.BLOMBRAIN_DATA_DIR = tempDataDir;

const { default: db } = await import("../../db.js");
const { createBlombrainApp } = await import("../../appFactory.js");
const { backendRegistry } = await import("../../registry.js");
const { SubagentManager } = await import("../subagents/subagentManager.js");

after(() => {
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch { }
});

function seedConversation(id: string) {
  const now = Date.now();
  db.prepare(
    `INSERT OR IGNORE INTO conversations (id, title, model, created_at, updated_at)
     VALUES (?, 'Subagent Test', 'mock:default', ?, ?)`
  ).run(id, now, now);
}

const dummyAdapter: ApiAdapter = {
  buildRequest: async () => ({ url: "http://mock", init: {} }),
  createStreamParser: () => () => [],
  fetchModels: async () => [],
};

function makeParentCtx(conversationId: string, overrides: Record<string, any> = {}) {
  const ac = new AbortController();
  const events: Array<{ type: string; payload: any }> = [];
  return {
    ac,
    events,
    ctx: {
      conversationId,
      parentMessageId: "msg-1",
      parentModel: "mock:parent-model",
      memoryEnabled: false,
      crossChatRecallEnabled: false,
      crossChatIncludeArchived: false,
      networkToolsEnabled: false,
      disabledBuiltInTools: [],
      workspacePath: null,
      workspaceWriteEnabled: false,
      workspaceApprovalMode: "auto" as const,
      mcpTools: [],
      overflowBehavior: "truncate_middle",
      parentAbortSignal: ac.signal,
      settings: {
        enabled: true,
        maxConcurrent: 2,
        maxToolRounds: 10,
        timeoutSec: 60,
        allowedModels: ["mock:fast-model"],
        defaultModel: null,
        allowMcp: true,
      },
      onParentEvent: (type: string, payload: Record<string, any>) => {
        events.push({ type, payload });
      },
      ...overrides,
    },
  };
}

describe("SubagentManager", () => {
  it("enforces maxConcurrent semaphore across parallel spawns and persists terminal status", async () => {
    const convId = "conv-mgr-1";
    seedConversation(convId);

    let inFlight = 0;
    let peakInFlight = 0;
    const manager = new SubagentManager({
      resolveModel: (modelId) => ({
        displayModelId: modelId,
        rawModelId: modelId,
        backend: {},
        adapter: dummyAdapter,
      }),
      runLoop: async (opts) => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        opts.onEvent?.({ kind: "delta", text: `Working on ${opts.title}` });
        await new Promise((r) => setTimeout(r, 40));
        inFlight--;
        return {
          finalContent: `Finished ${opts.title}`,
          transcriptContent: `Working on ${opts.title}`,
          filesChanged: [],
          stats: { toolCallCount: 1, passes: 1, durationMs: 40 },
          status: "completed",
          error: null,
        };
      },
    });

    const { ctx, events } = makeParentCtx(convId);
    const results = await Promise.all([
      manager.spawn({ title: "Task A", instructions: "A", allowWrites: false }, ctx),
      manager.spawn({ title: "Task B", instructions: "B", allowWrites: false }, ctx),
      manager.spawn({ title: "Task C", instructions: "C", allowWrites: false, model: "mock:fast-model" }, ctx),
      manager.spawn({ title: "Task D", instructions: "D", allowWrites: false }, ctx),
    ]);

    assert.equal(peakInFlight, 2);
    assert.equal(results.length, 4);
    assert.ok(results.every((r) => r.status === "completed"));
    assert.equal(results[2].model, "mock:fast-model");
    assert.equal(results[0].model, "mock:parent-model");

    const listed = manager.listByConversation(convId);
    assert.equal(listed.length, 4);
    assert.ok(listed.every((r) => r.status === "completed"));

    const detail = manager.getById(results[0].runId);
    assert.ok(detail);
    assert.equal(detail!.transcript, "Working on Task A");
    assert.ok(events.filter((e) => e.type === "subagent_started").length === 4);
    assert.ok(events.filter((e) => e.type === "subagent_finished").length === 4);
  });

  it("stops only the targeted subagent on stop(runId) while letting siblings complete", async () => {
    const convId = "conv-mgr-2";
    seedConversation(convId);

    const startedRunIds: string[] = [];
    const manager = new SubagentManager({
      resolveModel: (modelId) => ({
        displayModelId: modelId,
        rawModelId: modelId,
        backend: {},
        adapter: dummyAdapter,
      }),
      runLoop: async (opts) => {
        startedRunIds.push(opts.runId);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 120);
          opts.abortController.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
        const reason = opts.getAbortReason?.();
        return {
          finalContent: reason === "stopped_by_user" ? "Partial output" : "Complete output",
          transcriptContent: "",
          filesChanged: [],
          stats: { toolCallCount: 0, passes: 1, durationMs: 50 },
          status: reason === "stopped_by_user" ? "stopped_by_user" : "completed",
          error: null,
        };
      },
    });

    const { ctx } = makeParentCtx(convId);
    const p1 = manager.spawn({ title: "Stop me", instructions: "Wait", allowWrites: false }, ctx);
    const p2 = manager.spawn({ title: "Keep running", instructions: "Wait", allowWrites: false }, ctx);

    // Wait briefly until both started
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(startedRunIds.length, 2);
    const stopped = manager.stop(startedRunIds[0]);
    assert.equal(stopped, true);

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, "stopped_by_user");
    assert.equal(r1.report, "Partial output");
    assert.equal(r2.status, "completed");
    assert.equal(r2.report, "Complete output");
  });

  it("cascades parent abort to running and queued subagents", async () => {
    const convId = "conv-mgr-3";
    seedConversation(convId);

    const manager = new SubagentManager({
      resolveModel: (modelId) => ({
        displayModelId: modelId,
        rawModelId: modelId,
        backend: {},
        adapter: dummyAdapter,
      }),
      runLoop: async (opts) => {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000);
          opts.abortController.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
        return {
          finalContent: "",
          transcriptContent: "",
          filesChanged: [],
          stats: { toolCallCount: 0, passes: 0, durationMs: 10 },
          status: opts.abortController.signal.aborted ? "cancelled" : "completed",
          error: null,
        };
      },
    });

    const { ac, ctx } = makeParentCtx(convId, {
      settings: {
        enabled: true,
        maxConcurrent: 1,
        maxToolRounds: 10,
        timeoutSec: 60,
        allowedModels: [],
        defaultModel: null,
        allowMcp: true,
      },
    });

    const p1 = manager.spawn({ title: "Running", instructions: "Wait", allowWrites: false }, ctx);
    const p2 = manager.spawn({ title: "Queued", instructions: "Wait", allowWrites: false }, ctx);
    await new Promise((r) => setTimeout(r, 25));
    ac.abort();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, "cancelled");
    assert.equal(r2.status, "cancelled");
  });

  it("resets startedAt when a queued subagent transitions to running so timer excludes queue wait", async () => {
    const convId = "conv-mgr-queue-timer";
    seedConversation(convId);

    let callIdx = 0;
    const manager = new SubagentManager({
      resolveModel: (modelId) => ({
        displayModelId: modelId,
        rawModelId: modelId,
        backend: {},
        adapter: dummyAdapter,
      }),
      runLoop: async () => {
        const idx = callIdx++;
        const workMs = idx === 0 ? 180 : 30;
        const t0 = Date.now();
        await new Promise((r) => setTimeout(r, workMs));
        return {
          finalContent: `Done ${idx}`,
          transcriptContent: "",
          filesChanged: [],
          stats: { toolCallCount: 0, passes: 1, durationMs: Date.now() - t0 },
          status: "completed",
          error: null,
        };
      },
    });

    const { ctx, events } = makeParentCtx(convId, {
      settings: {
        enabled: true,
        maxConcurrent: 1,
        maxToolRounds: 10,
        timeoutSec: 60,
        allowedModels: [],
        defaultModel: null,
        allowMcp: true,
      },
    });

    const p1 = manager.spawn({ title: "First", instructions: "Work 1", allowWrites: false }, ctx);
    const p2 = manager.spawn({ title: "Second", instructions: "Work 2", allowWrites: false }, ctx);
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(r1.status, "completed");
    assert.equal(r2.status, "completed");

    const startedEv2 = events.find(
      (e) => e.type === "subagent_started" && e.payload.runId === r2.runId
    );
    const runningEv2 = events.find(
      (e) =>
        e.type === "subagent_event" &&
        e.payload.runId === r2.runId &&
        e.payload.event?.kind === "status" &&
        e.payload.event?.status === "running"
    );
    assert.ok(startedEv2, "Expected subagent_started for second run");
    assert.ok(runningEv2, "Expected status=running event for second run");
    assert.equal(startedEv2!.payload.status, "queued");
    assert.equal(typeof runningEv2!.payload.event.startedAt, "number");
    assert.ok(
      runningEv2!.payload.event.startedAt - startedEv2!.payload.startedAt >= 140,
      `Expected active startedAt (${runningEv2!.payload.event.startedAt}) to be at least 140ms after queue time (${startedEv2!.payload.startedAt})`
    );
    assert.ok(
      r2.stats.durationMs < 140,
      `Expected second run durationMs (${r2.stats.durationMs}) to exclude queue wait`
    );

    const persisted2 = manager.getById(r2.runId);
    assert.ok(persisted2);
    assert.equal(persisted2!.startedAt, runningEv2!.payload.event.startedAt);
  });

  it("marks leftover running/queued rows as interrupted on startup", () => {
    const convId = "conv-mgr-4";
    seedConversation(convId);
    const now = Date.now();
    db.prepare(
      `INSERT INTO subagent_runs (
         id, conversation_id, title, instructions, allow_writes, model, status, started_at
       ) VALUES (?, ?, 'Orphan', 'Do work', 0, 'mock:m', 'running', ?)`
    ).run("orphan-run-1", convId, now);

    const manager = new SubagentManager();
    const updated = manager.markInterruptedRunsOnStartup();
    assert.ok(updated >= 1);

    const detail = manager.getById("orphan-run-1");
    assert.ok(detail);
    assert.equal(detail!.status, "error");
    assert.match(detail!.error || "", /Interrupted by server restart/i);
    assert.ok(detail!.finishedAt);
  });

  it("exposes subagent routes, settings persistence, conversation detail hydration, and cascade deletion", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    try {
      // 1. Settings round-trip with clamping and deduplication
      const patchRes = await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: {
          subagentsEnabled: true,
          subagentMaxConcurrent: 9,
          subagentMaxToolRounds: 45,
          subagentTimeoutSec: 600,
          subagentAllowedModels: ["lm:a", "lm:b", "lm:a"],
          subagentDefaultModel: "lm:a",
          subagentAllowMcp: false,
        },
      });
      assert.equal(patchRes.statusCode, 200);
      const patched = patchRes.json();
      assert.equal(patched.subagentsEnabled, true);
      assert.equal(patched.subagentMaxConcurrent, 5);
      assert.equal(patched.subagentMaxToolRounds, 45);
      assert.equal(patched.subagentTimeoutSec, 600);
      assert.deepEqual(patched.subagentAllowedModels, ["lm:a", "lm:b"]);
      assert.equal(patched.subagentDefaultModel, "lm:a");
      assert.equal(patched.subagentAllowMcp, false);
      assert.equal(patched.mainModelMaxToolRounds, 1000);

      // Verify subagentMaxToolRounds pins its ceiling to mainModelMaxToolRounds (1000)
      const capRes = await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { subagentMaxToolRounds: 1500 },
      });
      assert.equal(capRes.statusCode, 200);
      assert.equal(capRes.json().subagentMaxToolRounds, 1000);

      const midRes = await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: {
          subagentMaxToolRounds: 750,
          subagentTimeoutSec: 0,
          loopDetectionEnabled: true,
          loopDetectionSensitivity: "strict",
        },
      });
      assert.equal(midRes.statusCode, 200);
      assert.equal(midRes.json().subagentMaxToolRounds, 750);
      assert.equal(midRes.json().subagentTimeoutSec, 0);
      assert.equal(midRes.json().loopDetectionEnabled, true);
      assert.equal(midRes.json().loopDetectionSensitivity, "strict");

      // 2. Conversation without subagents returns empty subagents array
      const convEmpty = "conv-http-empty";
      const convWith = "conv-http-with";
      seedConversation(convEmpty);
      seedConversation(convWith);

      const emptyConvRes = await app.inject({
        method: "GET",
        url: `/api/conversations/${convEmpty}`,
      });
      assert.equal(emptyConvRes.statusCode, 200);
      assert.deepEqual(emptyConvRes.json().subagents, []);

      // 3. Seed a subagent run and verify /api/conversations/:id, /subagents, /api/subagents/:id, /stop
      const now = Date.now();
      db.prepare(
        `INSERT INTO subagent_runs (
           id, conversation_id, title, instructions, allow_writes, model, status,
           report, transcript, files_changed, stats, started_at, finished_at
         ) VALUES (?, ?, 'Inspect DB', 'Check schema', 0, 'lm:a', 'completed', 'All good', 'Full transcript text', '[]', '{"toolCallCount":2,"passes":2,"durationMs":1200}', ?, ?)`
      ).run("run-http-1", convWith, now, now + 1200);

      const withConvRes = await app.inject({
        method: "GET",
        url: `/api/conversations/${convWith}`,
      });
      assert.equal(withConvRes.statusCode, 200);
      const withConvJson = withConvRes.json();
      assert.equal(withConvJson.subagents.length, 1);
      assert.equal(withConvJson.subagents[0].id, "run-http-1");
      assert.equal("transcript" in withConvJson.subagents[0], false);

      const listRes = await app.inject({
        method: "GET",
        url: `/api/conversations/${convWith}/subagents`,
      });
      assert.equal(listRes.statusCode, 200);
      assert.equal(listRes.json().subagents.length, 1);

      const detailRes = await app.inject({
        method: "GET",
        url: "/api/subagents/run-http-1",
      });
      assert.equal(detailRes.statusCode, 200);
      assert.equal(detailRes.json().transcript, "Full transcript text");

      const missingRes = await app.inject({
        method: "GET",
        url: "/api/subagents/does-not-exist",
      });
      assert.equal(missingRes.statusCode, 404);

      const stopRes = await app.inject({
        method: "POST",
        url: "/api/subagents/run-http-1/stop",
      });
      assert.equal(stopRes.statusCode, 200);
      assert.equal(stopRes.json().ok, true);

      // 4. Deleting conversation cascades to subagent_runs
      const delRes = await app.inject({
        method: "DELETE",
        url: `/api/conversations/${convWith}`,
      });
      assert.equal(delRes.statusCode, 204);
      const afterDel = await app.inject({
        method: "GET",
        url: "/api/subagents/run-http-1",
      });
      assert.equal(afterDel.statusCode, 404);
    } finally {
      await app.close();
    }
  });

  it("exposes spawn_subagent to /api/chat/completions when enabled and runs a real subagent round-trip", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    const originalFetch = globalThis.fetch;
    const capturedRequests: any[] = [];
    let callNum = 0;

    const sseResponse = (chunks: any[]) => {
      const encoder = new TextEncoder();
      const bodyText =
        chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(bodyText));
            controller.close();
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    };

    // Add a mock OpenAI-compatible backend
    const createdBackend = backendRegistry.add({
      id: "mock-subagent-backend",
      name: "MockSubagentBackend",
      baseUrl: "http://mock-subagent.local",
      prefix: "mocksub",
      apiType: "openai",
      isEnabled: true,
    });

    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
      capturedRequests.push(parsedBody);
      callNum++;

      if (callNum === 1) {
        // Call 1 (subagents disabled): plain response
        return sseResponse([
          { choices: [{ index: 0, delta: { content: "No subagents available." }, finish_reason: "stop" }] },
        ]);
      }
      if (callNum === 2) {
        // Call 2 (subagents enabled, parent pass 1): invoke spawn_subagent
        return sseResponse([
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_spawn_1",
                      type: "function",
                      function: {
                        name: "spawn_subagent",
                        arguments: JSON.stringify({
                          title: "Audit module",
                          instructions: "Inspect module and report back",
                          allow_writes: false,
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
            timings: { predicted_ms: 1000, predicted_per_second: 200 },
          },
        ]);
      }
      if (callNum === 3) {
        // Call 3 (subagent pass 1): return concise report with explicit usage & timings
        return sseResponse([
          {
            choices: [{ index: 0, delta: { content: "Audit found 0 critical bugs." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5000, completion_tokens: 400, total_tokens: 5400 },
            timings: { predicted_ms: 2000, predicted_per_second: 200 },
          },
        ]);
      }
      // Call 4 (parent pass 2): synthesize final answer using subagent report
      return sseResponse([
        {
          choices: [{ index: 0, delta: { content: "Subagent confirmed 0 critical bugs." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1500, completion_tokens: 300, total_tokens: 1800 },
          timings: { predicted_ms: 1500, predicted_per_second: 200 },
        },
      ]);
    }) as typeof fetch;

    try {
      // 1. Disabled -> spawn_subagent absent
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { subagentsEnabled: false, toolRoutingMode: "off" },
      });

      const resOff = await app.inject({
        method: "POST",
        url: "/api/chat/completions",
        payload: {
          model: "mocksub:test-model",
          messages: [{ role: "user", content: "Review code with subagents" }],
          toolsEnabled: true,
        },
      });
      assert.equal(resOff.statusCode, 200);
      assert.equal(capturedRequests.length, 1);
      const offTools = (capturedRequests[0].tools ?? []).map((t: any) => t.function?.name);
      assert.equal(offTools.includes("spawn_subagent"), false);

      // 2. Enabled -> spawn_subagent present, subagent runs, report returned to parent
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: {
          subagentsEnabled: true,
          subagentDefaultModel: null,
          subagentAllowedModels: [],
          toolRoutingMode: "off",
        },
      });

      const resOn = await app.inject({
        method: "POST",
        url: "/api/chat/completions",
        payload: {
          model: "mocksub:test-model",
          messages: [{ role: "user", content: "Spawn a subagent to audit the module" }],
          toolsEnabled: true,
        },
      });
      assert.equal(resOn.statusCode, 200);
      assert.equal(capturedRequests.length, 4);

      const parentReq1 = capturedRequests[1];
      const onTools = (parentReq1.tools ?? []).map((t: any) => t.function?.name);
      assert.ok(onTools.includes("spawn_subagent"), "Expected spawn_subagent in parent tools");
      assert.match(parentReq1.messages[0].content, /SUBAGENTS:/);

      // Subagent must NOT receive spawn_subagent
      const subagentReq = capturedRequests[2];
      const subTools = (subagentReq.tools ?? []).map((t: any) => t.function?.name);
      assert.equal(subTools.includes("spawn_subagent"), false);

      // Parent pass 2 must receive the subagent's report as a tool result
      const parentReq2 = capturedRequests[3];
      const toolMsg = parentReq2.messages.find((m: any) => m.role === "tool" && m.name === "spawn_subagent");
      assert.ok(toolMsg);
      assert.match(toolMsg.content, /Audit found 0 critical bugs\./);

      // SSE body must include subagent_started and subagent_finished events
      assert.match(resOn.body, /"type":"subagent_started"/);
      assert.match(resOn.body, /"type":"subagent_finished"/);

      // Completed spawn_subagent tool_execution (with subagentId) must arrive before final summary prose
      const spawnCompletedIdx = resOn.body.search(
        /"type":"tool_execution"[^\n]*"toolName":"spawn_subagent"[^\n]*"status":"completed"/,
      );
      const summaryIdx = resOn.body.indexOf("Subagent confirmed 0 critical bugs.");
      assert.ok(spawnCompletedIdx >= 0, "Expected completed spawn_subagent tool_execution SSE event");
      assert.ok(summaryIdx > spawnCompletedIdx, "Expected completed spawn_subagent before final summary");

      // Verify the turn-1 subagent run was persisted cleanly after doSaveTurn
      const runIdMatch = resOn.body.match(/"type":"subagent_started","runId":"([^"]+)"/);
      assert.ok(runIdMatch, "Expected runId in subagent_started event");
      const persistedRow = db
        .prepare("SELECT status, report, stats FROM subagent_runs WHERE id = ?")
        .get(runIdMatch[1]) as any;
      assert.ok(persistedRow, "Expected subagent_runs row to be persisted");
      assert.equal(persistedRow.status, "completed");
      assert.match(persistedRow.report, /Audit found 0 critical bugs/);

      // Individual subagent stats must include contextTokens, promptTokens, completionTokens, passes, and tokensPerSecond
      const subStats = JSON.parse(persistedRow.stats);
      assert.equal(subStats.contextTokens, 5000);
      assert.equal(subStats.promptTokens, 5000);
      assert.equal(subStats.completionTokens, 400);
      assert.equal(subStats.totalTokens, 5400);
      assert.equal(subStats.passes, 1);
      assert.equal(subStats.tokensPerSecond, 200);

      // Parent meta.stats must aggregate parent + subagent tokens/passes while keeping parent contextTokens & accurate decode speed
      const metaLines = resOn.body
        .split("\n")
        .filter((l) => l.startsWith("data: ") && l.includes('"type":"meta"') && l.includes('"stats":'));
      assert.ok(metaLines.length > 0, "Expected final meta event with stats");
      const finalMeta = JSON.parse(metaLines[metaLines.length - 1].slice(6));
      assert.equal(finalMeta.stats.contextTokens, 1500);
      assert.equal(finalMeta.stats.promptTokens, 1000 + 1500 + 5000);
      assert.equal(finalMeta.stats.completionTokens, 200 + 300 + 400);
      assert.equal(finalMeta.stats.totalTokens, 7500 + 900);
      assert.equal(finalMeta.stats.passes, 3);
      assert.equal(finalMeta.stats.subagentCount, 1);
      assert.equal(finalMeta.stats.subagentTokens, 5400);
      assert.equal(finalMeta.stats.tokensPerSecond, 200);
    } finally {
      globalThis.fetch = originalFetch;
      try {
        backendRegistry.remove(createdBackend.id);
      } catch { }
      await app.close();
    }
  });
});

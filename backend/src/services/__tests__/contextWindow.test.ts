import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  estimateTokens,
  partitionMessageGroups,
  applyContextOverflowPolicy,
  compactStaleToolOutputs,
  filterReasoningContent,
  pruneToolDefinitionsToFit,
} from "../contextWindow.js";
import { buildUnifiedDiffWithStats } from "../builtinTools/tools/workspaceTools.js";
import { detectLlmInspectableMedia, detectMediaFileInfo } from "../../utils/mediaTypes.js";
import { isUpstreamContextLengthError } from "../contextCompaction.js";

describe("contextWindow service", () => {
  describe("pruneToolDefinitionsToFit", () => {
    const makeTool = (name: string) => ({
      type: "function",
      function: { name, description: "x".repeat(200), parameters: { type: "object", properties: {} } },
    });

    it("drops built-in tools before MCP tools", () => {
      const tools = [makeTool("execute_skill_script"), makeTool("mcpserver__search")];
      const result = pruneToolDefinitionsToFit(tools, 20, []);
      assert.equal(result.toolDefinitions.some((t: any) => t.function.name === "execute_skill_script"), false);
    });

    it("never drops forced tools while non-forced tools remain", () => {
      const tools = [makeTool("mcpserver__forced"), makeTool("mcpserver__other")];
      const result = pruneToolDefinitionsToFit(tools, 130, ["mcpserver__forced"]);
      assert.equal(result.toolDefinitions.some((t: any) => t.function.name === "mcpserver__forced"), true);
      assert.equal(result.toolDefinitions.some((t: any) => t.function.name === "mcpserver__other"), false);
    });
  });

  describe("applyContextOverflowPolicy tool pruning fallback", () => {
    it("prunes tool schemas instead of failing when they alone blow the budget", () => {
      const messages = [
        { role: "system", content: "System" },
        { role: "user", content: "Query" },
      ];
      const toolDefinitions = Array.from({ length: 20 }, (_, i) => ({
        type: "function",
        function: { name: `mcpserver__tool_${i}`, description: "x".repeat(500), parameters: {} },
      }));

      const result = applyContextOverflowPolicy({
        messages,
        toolDefinitions,
        contextLimit: 2000,
        completionReserve: 200,
        safetyReserve: 100,
        behavior: "truncate_middle",
      });

      assert.equal(result.action, "proceed");
      assert.ok(result.prunedToolCount > 0);
      assert.ok(result.toolDefinitions.length < toolDefinitions.length);
    });

    it("still returns impossible_fit when system+query alone exceed budget, even with 0 tools", () => {
      const messages = [
        { role: "system", content: "System " + "X".repeat(3000) },
        { role: "user", content: "Query " + "Y".repeat(3000) },
      ];

      const result = applyContextOverflowPolicy({
        messages,
        toolDefinitions: [],
        contextLimit: 500,
        completionReserve: 100,
        safetyReserve: 50,
        behavior: "truncate_middle",
      });

      assert.equal(result.action, "impossible_fit");
    });
  });

  describe("estimateTokens", () => {
    it("estimates simple strings conservatively", () => {
      const text = "Hello world"; // 11 chars -> ceil(11/4) + 4 = 7
      assert.equal(estimateTokens(text), 7);
    });

    it("handles base64 image trap without ballooning token counts", () => {
      const largeBase64 = "A".repeat(100000);
      const multimodalContent = [
        { type: "text", text: "Look at this image:" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${largeBase64}` } },
      ];
      // Should be 4 + ceil(19/4) + 510 = 519 tokens, NOT 33,000+ tokens!
      const tokens = estimateTokens(multimodalContent);
      assert.ok(tokens < 2000);
      assert.ok(tokens > 400);
    });
  });

  describe("partitionMessageGroups", () => {
    it("preserves system prompt and binds injected system reminder to first user anchor", () => {
      const messages = [
        { role: "system", content: "System prompt instructions" },
        { role: "system", content: 'Reminder: the user\'s actual request for this turn is: "Build app"' },
        { role: "user", content: "Build app" },
        { role: "assistant", content: "Sure!" },
        { role: "user", content: "Change color to blue" },
        { role: "assistant", content: "Done!" },
      ];

      const groups = partitionMessageGroups(messages);
      assert.equal(groups.length, 4);
      assert.equal(groups[0].kind, "system");
      assert.equal(groups[1].kind, "first_user_anchor");
      assert.equal(groups[1].messages.length, 2); // Injected reminder + user message!
    });

    it("groups assistant tool_calls with subsequent tool responses atomically", () => {
      const messages = [
        { role: "system", content: "System prompt" },
        { role: "user", content: "Run script" },
        {
          role: "assistant",
          content: "Running...",
          tool_calls: [{ id: "call_1", function: { name: "test", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "call_1", content: "Output 1" },
        { role: "assistant", content: "Finished running tool." },
        { role: "user", content: "What next?" },
      ];

      const groups = partitionMessageGroups(messages);
      assert.equal(groups.some((g) => g.kind === "tool_round"), true);

      const toolRound = groups.find((g) => g.kind === "tool_round")!;
      assert.equal(toolRound.messages.length, 3); // Assistant tool call + Tool result + Assistant continuation!
    });
  });

  describe("applyContextOverflowPolicy", () => {
    it("proceeds without trimming if within prompt budget", () => {
      const messages = [
        { role: "system", content: "System" },
        { role: "user", content: "Hello" },
      ];
      const result = applyContextOverflowPolicy({
        messages,
        contextLimit: 8192,
        completionReserve: 1000,
        behavior: "truncate_middle",
      });

      assert.equal(result.action, "proceed");
      assert.equal(result.trimmed, false);
    });

    it("stops generation if behavior is 'stop' and budget exceeded", () => {
      const messages = [
        { role: "system", content: "A".repeat(3000) },
        { role: "user", content: "B".repeat(3000) },
      ];
      const result = applyContextOverflowPolicy({
        messages,
        contextLimit: 1000,
        completionReserve: 200,
        safetyReserve: 100,
        behavior: "stop",
      });

      assert.equal(result.action, "stop");
      assert.equal(result.trimmed, false);
    });

    it("applies truncate_middle by keeping system + first user anchor + newest query", () => {
      const messages = [
        { role: "system", content: "System prompt" },
        { role: "user", content: "Initial Task: Create website" },
        { role: "assistant", content: "Res 1 " + "X".repeat(2000) },
        { role: "user", content: "Turn 2 " + "Y".repeat(2000) },
        { role: "assistant", content: "Res 2 " + "Z".repeat(2000) },
        { role: "user", content: "Latest Query: Fix navbar" },
      ];

      const result = applyContextOverflowPolicy({
        messages,
        contextLimit: 1000,
        completionReserve: 100,
        safetyReserve: 50,
        behavior: "truncate_middle",
      });

      assert.equal(result.action, "proceed");
      assert.equal(result.trimmed, true);

      const resultContents = result.messages.map((m) => m.content);
      assert.ok(resultContents.includes("System prompt"));
      assert.ok(resultContents.includes("Initial Task: Create website"));
      assert.ok(resultContents.includes("Latest Query: Fix navbar"));
      assert.ok(!resultContents.includes("Res 1 " + "X".repeat(2000)));
    });

    it("triggers impossible_fit when system prompt + query alone exceed prompt budget", () => {
      const messages = [
        { role: "system", content: "System " + "X".repeat(3000) },
        { role: "user", content: "Query " + "Y".repeat(3000) },
      ];

      const result = applyContextOverflowPolicy({
        messages,
        contextLimit: 500,
        completionReserve: 100,
        safetyReserve: 50,
        behavior: "truncate_middle",
      });

      assert.equal(result.action, "impossible_fit");
    });
  });

  describe("filterReasoningContent", () => {
    const messages = [
      { role: "user", content: "Query 1" },
      { role: "assistant", content: "<think>Step 1</think>\nAnswer 1" },
      { role: "user", content: "Query 2" },
      { role: "assistant", content: "<think>Step 2</think>\nAnswer 2" },
    ];

    it("leaves all reasoning tags intact for 'all' mode", () => {
      const res = filterReasoningContent(messages, "all");
      assert.ok(res[1].content.includes("<think>Step 1</think>"));
      assert.ok(res[3].content.includes("<think>Step 2</think>"));
    });

    it("strips past reasoning tags but keeps latest reasoning for 'latest' mode", () => {
      const res = filterReasoningContent(messages, "latest");
      assert.equal(res[1].content, "Answer 1");
      assert.ok(res[3].content.includes("<think>Step 2</think>"));
    });

    it("strips all reasoning tags for 'none' mode", () => {
      const res = filterReasoningContent(messages, "none");
      assert.equal(res[1].content, "Answer 1");
      assert.equal(res[3].content, "Answer 2");
    });
  });

  describe("multi-round tool partitioning, stale tool compaction, and hard-truncate safety net", () => {
    it("splits multi-round tool loops into separate atomic groups so earlier rounds can be trimmed", () => {
      const messages = [
        { role: "system", content: "System" },
        { role: "user", content: "Build feature" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "workspace_read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", name: "workspace_read", content: "A".repeat(4000) },
        { role: "assistant", content: "", tool_calls: [{ id: "c2", function: { name: "workspace_read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c2", name: "workspace_read", content: "B".repeat(4000) },
        { role: "assistant", content: "", tool_calls: [{ id: "c3", function: { name: "workspace_edit", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c3", name: "workspace_edit", content: "Updated" },
      ];

      const groups = partitionMessageGroups(messages);
      const toolRounds = groups.filter((g) => g.kind === "tool_round");
      assert.equal(toolRounds.length, 3);
      assert.equal(toolRounds[0].protected, false);
      assert.equal(toolRounds[1].protected, false);
      assert.equal(toolRounds[2].protected, true);
    });

    it("compacts bulky tool outputs and stale ephemeral media from older rounds while keeping recent rounds intact", () => {
      const messages = [
        { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "workspace_read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", name: "workspace_read", content: "line\n".repeat(600) },
        {
          role: "user",
          content: [
            { type: "text", text: "Attached media" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          ],
          _ephemeralToolMedia: true,
          _ephemeralToolMediaPaths: ["shot.png"],
        },
        { role: "assistant", content: "", tool_calls: [{ id: "c2", function: { name: "workspace_read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c2", name: "workspace_read", content: "recent\n".repeat(400) },
      ];

      const res = compactStaleToolOutputs(messages, { keepRecentToolRounds: 1 });
      assert.equal(res.compactedCount, 2);
      assert.ok(res.savedTokens > 0);
      assert.ok(String(res.messages[1].content).includes("Earlier workspace_read output compacted"));
      assert.ok(String(res.messages[2].content).includes("shot.png"));
      assert.equal(res.messages[4].content, "recent\n".repeat(400));
    });

    it("never soft-blocks with impossible_fit when allowHardTruncate is enabled", () => {
      const messages = [
        { role: "system", content: "System " + "X".repeat(3000) },
        { role: "user", content: "Query " + "Y".repeat(3000) },
      ];

      const result = applyContextOverflowPolicy({
        messages,
        toolDefinitions: [],
        contextLimit: 1000,
        completionReserve: 200,
        safetyReserve: 100,
        behavior: "truncate_middle",
        allowHardTruncate: true,
      });

      assert.equal(result.action, "proceed");
      assert.equal(result.trimmed, true);
      assert.ok(result.breakdown.totalTokens <= result.breakdown.promptBudget);
    });

    it("detects upstream context-length errors across providers", () => {
      assert.equal(isUpstreamContextLengthError(400, '{"error":{"code":"context_length_exceeded"}}'), true);
      assert.equal(isUpstreamContextLengthError(400, "request exceeds the available context size (n_ctx=8192)"), true);
      assert.equal(isUpstreamContextLengthError(400, "invalid JSON syntax"), false);
    });
  });

  describe("diff stats and media helpers", () => {
    it("buildUnifiedDiffWithStats returns exact uncapped line counts even when preview is truncated at 80 lines", () => {
      const content = Array.from({ length: 145 }, (_, i) => `line ${i + 1}`).join("\n");
      const created = buildUnifiedDiffWithStats("big.ts", null, content, 80);
      assert.equal(created.stats.added, 145);
      assert.equal(created.stats.removed, 0);
      assert.ok(created.diff.includes("65 more added lines omitted"));

      const deleted = buildUnifiedDiffWithStats("big.ts", content, null, 60);
      assert.equal(deleted.stats.added, 0);
      assert.equal(deleted.stats.removed, 145);

      const editedBefore = Array.from({ length: 200 }, (_, i) => `old_${i}`).join("\n");
      const editedAfter = Array.from({ length: 220 }, (_, i) => `new_${i}`).join("\n");
      const edited = buildUnifiedDiffWithStats("big.ts", editedBefore, editedAfter, 80);
      assert.equal(edited.stats.added, 220);
      assert.equal(edited.stats.removed, 200);
    });

    it("detects inspectable media and artifact media kinds accurately", () => {
      assert.deepEqual(detectLlmInspectableMedia("assets/ui.png"), { kind: "image", mimeType: "image/png" });
      assert.deepEqual(detectLlmInspectableMedia("clip.mp4"), { kind: "video", mimeType: "video/mp4" });
      assert.deepEqual(detectLlmInspectableMedia("voice.mp3"), { kind: "audio", mimeType: "audio/mpeg", audioFormat: "mp3" });
      assert.equal(detectLlmInspectableMedia("doc.pdf"), null);
      assert.deepEqual(detectMediaFileInfo("doc.pdf"), { kind: "pdf", mimeType: "application/pdf" });
    });
  });
});

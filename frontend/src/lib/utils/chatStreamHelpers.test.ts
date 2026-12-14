import test from "node:test";
import assert from "node:assert/strict";
import {
  parseThinking,
  hasUnclosedThinkTag,
  closeUnclosedThinkForCancel,
  finalizeStoppedMessageContent,
  buildHistoryForModel,
  createReconnectTokenState,
  applyReconnectMeta,
  applyReconnectDelta,
  createStreamToken,
  isStreamTokenActive,
  findReconnectTargetMessage,
  remapBranchSelectionsForUserMeta,
  remapBranchSelectionsForAssistantMeta,
} from "./chatStreamHelpers.ts";
import type { ChatMessage, ToolExecutionEvent } from "../types.ts";

test("applyReconnectMeta resets rawBuffer on meta.isReconnect and preserves thinkingTimeMs", () => {
  const initial = createReconnectTokenState("stale partial content", 2450);

  const afterReconnectMeta = applyReconnectMeta(initial, { isReconnect: true });
  assert.equal(afterReconnectMeta.rawBuffer, "");
  assert.equal(afterReconnectMeta.insideThink, false);
  assert.equal(afterReconnectMeta.thinkingStartMs, 0);
  assert.equal(afterReconnectMeta.thinkingTimeMs, 2450);

  // Single-chunk replay with complete <think>...</think> must not overwrite existing thinkingTimeMs with 0
  const afterSingleChunk = applyReconnectDelta(
    afterReconnectMeta,
    "<think>Step 1</think>\nFinal answer",
    10_000,
  );
  assert.equal(afterSingleChunk.rawBuffer, "<think>Step 1</think>\nFinal answer");
  assert.equal(afterSingleChunk.insideThink, false);
  assert.equal(afterSingleChunk.thinkingTimeMs, 2450);

  // Explicit meta.stats.thinkingTimeMs overrides prior value
  const withServerStats = applyReconnectMeta(afterSingleChunk, {
    isReconnect: true,
    stats: { thinkingTimeMs: 4800 },
  });
  assert.equal(withServerStats.rawBuffer, "");
  assert.equal(withServerStats.thinkingTimeMs, 4800);

  // Non-reconnect meta keeps existing rawBuffer
  const keptBuffer = applyReconnectMeta(afterSingleChunk, {
    isReconnect: false,
    stats: { thinkingTimeMs: 3100 },
  });
  assert.equal(keptBuffer.rawBuffer, "<think>Step 1</think>\nFinal answer");
  assert.equal(keptBuffer.thinkingTimeMs, 3100);
});

test("applyReconnectDelta measures elapsed thinkingTimeMs across split chunks when none existed", () => {
  let state = createReconnectTokenState();
  state = applyReconnectDelta(state, "<think>Analyzing", 1000);
  assert.equal(state.insideThink, true);
  assert.equal(state.thinkingStartMs, 1000);
  assert.equal(state.thinkingTimeMs, undefined);

  state = applyReconnectDelta(state, " still thinking", 2200);
  assert.equal(state.insideThink, true);

  state = applyReconnectDelta(state, "</think>\nDone.", 3650);
  assert.equal(state.insideThink, false);
  assert.equal(state.thinkingStartMs, 0);
  assert.equal(state.thinkingTimeMs, 2650);
});

test("findReconnectTargetMessage targets activeAssistantMessageId across non-last branches and falls back cleanly", () => {
  const messages: ChatMessage[] = [
    { id: "u1", parentId: null, role: "user", content: "Branch A prompt" },
    { id: "a1_branchA", parentId: "u1", role: "assistant", content: "Streaming on branch A", streaming: true },
    { id: "u2", parentId: null, role: "user", content: "Branch B prompt" },
    { id: "a2_branchB", parentId: "u2", role: "assistant", content: "Done on branch B", streaming: false },
  ];

  // Explicit activeAssistantMessageId wins even when it is not the last message
  const byId = findReconnectTargetMessage(messages, {
    isGenerating: true,
    activeAssistantMessageId: "a1_branchA",
  });
  assert.equal(byId?.id, "a1_branchA");

  // Falls back to m.streaming === true when activeAssistantMessageId is absent or missing
  const byStreaming = findReconnectTargetMessage(messages, {
    isGenerating: true,
    activeAssistantMessageId: null,
  });
  assert.equal(byStreaming?.id, "a1_branchA");

  // Falls back to last assistant message when isGenerating is true and no streaming flag is set
  const nonStreamingMsgs: ChatMessage[] = [
    { id: "u1", parentId: null, role: "user", content: "Hi" },
    { id: "a1", parentId: "u1", role: "assistant", content: "Partial" },
  ];
  const byLastAsst = findReconnectTargetMessage(nonStreamingMsgs, { isGenerating: true });
  assert.equal(byLastAsst?.id, "a1");

  // Does not select a trailing user message
  const trailingUser: ChatMessage[] = [
    { id: "u1", parentId: null, role: "user", content: "Hi" },
  ];
  assert.equal(findReconnectTargetMessage(trailingUser, { isGenerating: true }), undefined);
});

test("buildHistoryForModel includes partial aborted/errored assistant message when isContinue is true", () => {
  const longToolResult = "x".repeat(5000);
  const oldTool: ToolExecutionEvent = {
    callId: "c_old",
    toolName: "workspace_read",
    args: { path: "big.txt" },
    result: longToolResult,
    status: "completed",
  };
  const oldAssistantContent = `<tool_execution>${JSON.stringify(oldTool)}</tool_execution>\nPrior answer.`;

  const activePath: ChatMessage[] = [
    { id: "u1", parentId: null, role: "user", content: "Read big.txt" },
    { id: "a_err", parentId: "u1", role: "assistant", content: "Failed turn", error: "500 Error" },
    { id: "a1", parentId: "u1", role: "assistant", content: oldAssistantContent },
    { id: "u2", parentId: "a1", role: "user", content: "Write a long poem", attachments: [{ id: "att_1", conversationId: "c1", messageId: "u2", originalName: "notes.txt", mimeType: "text/plain", sizeBytes: 12, createdAt: 1 }] },
    {
      id: "a2",
      parentId: "u2",
      role: "assistant",
      content: "Verse 1\nVerse 2 partial",
      error: "Stream aborted",
    },
    { id: "u3", parentId: "a2", role: "user", content: "Subsequent unrelated message" },
  ];

  const continueHistory = buildHistoryForModel(activePath, "a2", true);
  assert.deepEqual(
    continueHistory.map((m) => m.id),
    ["u1", "a1", "u2", "a2"],
  );
  // Partial target assistant message keeps exact uncompacted content
  assert.equal(continueHistory[3].content, "Verse 1\nVerse 2 partial");
  // Prior large assistant message gets compacted
  assert.ok(continueHistory[1].content.includes("[truncated 5000 chars]"));
  assert.deepEqual(continueHistory[2].attachments, ["att_1"]);

  // Continue also includes the partial assistant message when error was cleared beforehand
  const clearedErrorPath: ChatMessage[] = activePath.map((m) =>
    m.id === "a2" ? { ...m, error: undefined } : m,
  );
  const clearedContinueHistory = buildHistoryForModel(clearedErrorPath, "a2", true);
  assert.deepEqual(
    clearedContinueHistory.map((m) => m.id),
    ["u1", "a1", "u2", "a2"],
  );
  assert.equal(clearedContinueHistory[3].content, "Verse 1\nVerse 2 partial");

  // Normal non-continue turn excludes the newly created leaf currentAsstId and any errored messages
  const normalPath: ChatMessage[] = [
    ...activePath.slice(0, 4),
    { id: "a_new", parentId: "u2", role: "assistant", content: "" },
  ];
  const normalHistory = buildHistoryForModel(normalPath, "a_new", false);
  assert.deepEqual(
    normalHistory.map((m) => m.id),
    ["u1", "a1", "u2"],
  );
});

test("createStreamToken and isStreamTokenActive prevent stale turn callbacks from clobbering newer turns", () => {
  const turn1 = createStreamToken();
  const turn2 = createStreamToken();
  assert.notEqual(turn1.id, turn2.id);

  let activeToken: ReturnType<typeof createStreamToken> | null = turn1;
  assert.equal(isStreamTokenActive(activeToken, turn1), true);
  assert.equal(isStreamTokenActive(activeToken, turn2), false);

  // User clicks stop() -> clears activeToken; stale turn1 onDone/onError must be ignored
  activeToken = null;
  assert.equal(isStreamTokenActive(activeToken, turn1), false);

  // User starts turn2 -> stale turn1 callback still inactive
  activeToken = turn2;
  assert.equal(isStreamTokenActive(activeToken, turn1), false);
  assert.equal(isStreamTokenActive(activeToken, turn2), true);
});

test("finalizeStoppedMessageContent closes unclosed <think> before appending cancelled <tool_execution> tags", () => {
  const activeExecs: ToolExecutionEvent[] = [
    {
      callId: "c_done",
      toolName: "workspace_list",
      args: { path: "." },
      status: "completed",
      result: "src/",
    },
    {
      callId: "c_exec",
      toolName: "workspace_run",
      args: { command: "npm test" },
      status: "executing",
    },
    {
      callId: "c_approve",
      toolName: "workspace_write",
      args: { path: "out.txt" },
      status: "awaiting_approval",
    },
  ];

  const raw =
    `<tool_execution>${JSON.stringify(activeExecs[0])}</tool_execution>\n` +
    `<think>Deciding next command while tool is pending`;

  assert.equal(hasUnclosedThinkTag(raw), true);

  const finalized = finalizeStoppedMessageContent(raw, activeExecs);
  const closeThinkPos = finalized.content.indexOf("</think>");
  const cancelledRunPos = finalized.content.indexOf('"callId":"c_exec"');
  const cancelledWritePos = finalized.content.indexOf('"callId":"c_approve"');

  assert.ok(closeThinkPos !== -1, "Expected closing </think> tag");
  assert.ok(cancelledRunPos > closeThinkPos, "Cancelled executing tool must come after </think>");
  assert.ok(cancelledWritePos > closeThinkPos, "Cancelled awaiting_approval tool must come after </think>");

  // Already-closed completed tool must not be duplicated
  const cDoneMatches = finalized.content.match(/"callId":"c_done"/g) ?? [];
  assert.equal(cDoneMatches.length, 1);

  assert.equal(finalized.toolExecutions?.[0].status, "completed");
  assert.equal(finalized.toolExecutions?.[1].status, "cancelled");
  assert.equal(finalized.toolExecutions?.[2].status, "cancelled");
  assert.equal(finalized.thinkingDone, true);
  assert.equal(finalized.thinkingContent, "Deciding next command while tool is pending");

  // Think tags inside code fences or tool JSON are not treated as unclosed think tags
  const codeOnly = "```xml\n<think>unclosed inside fence\n```\nDone";
  assert.equal(hasUnclosedThinkTag(codeOnly), false);
  assert.equal(closeUnclosedThinkForCancel(codeOnly), codeOnly);
});

test("parseThinking preserves $&, $$, $`, and $' sequences inside <tool_execution> payloads", () => {
  const specialOutput = "regex replacements: $& $$ $` $' $1 $2";
  const exec: ToolExecutionEvent = {
    callId: "c_dollar",
    toolName: "workspace_read",
    args: { path: "sed.txt" },
    result: specialOutput,
    status: "completed",
  };
  const toolTag = `<tool_execution>${JSON.stringify(exec)}</tool_execution>`;

  // With thinking blocks present
  const withThink = `<think>Reading file</think>\n${toolTag}\nDone.`;
  const parsedWithThink = parseThinking(withThink);
  assert.equal(parsedWithThink.thinkingContent, "Reading file");
  assert.equal(parsedWithThink.thinkingDone, true);
  assert.ok(parsedWithThink.content.includes(toolTag));
  assert.ok(parsedWithThink.content.includes(specialOutput));

  // Without thinking blocks present
  const withoutThink = `${toolTag}\nAll good.`;
  const parsedWithoutThink = parseThinking(withoutThink);
  assert.equal(parsedWithoutThink.thinkingContent, undefined);
  assert.ok(parsedWithoutThink.content.includes(toolTag));
  assert.ok(parsedWithoutThink.content.includes(specialOutput));

  // Unclosed reasoning alias tag
  const unclosedAlias = "<reasoning>Still thinking";
  const parsedAlias = parseThinking(unclosedAlias);
  assert.equal(parsedAlias.thinkingContent, "Still thinking");
  assert.equal(parsedAlias.thinkingDone, false);
  assert.equal(parsedAlias.content, "");
});

test("parseThinking ignores think tags inside code and raw tool-call payloads", () => {
  const codeOnly =
    "```xml\n<think>example</think>\n```\nDone";
  const codeParsed = parseThinking(codeOnly);
  assert.equal(codeParsed.content, codeOnly);
  assert.equal(codeParsed.thinkingContent, undefined);

  const toolCall =
    '<tool_call><function=example><parameter=prompt><think>not reasoning</think></parameter></function></tool_call>\nDone';
  const toolParsed = parseThinking(toolCall);
  assert.equal(toolParsed.content, toolCall);
  assert.equal(toolParsed.thinkingContent, undefined);
});

test("remapBranchSelectionsForUserMeta and remapBranchSelectionsForAssistantMeta update branch selections cleanly", () => {
  const initialSelections: Record<string, string> = {
    ROOT: "temp_u1",
    temp_u1: "temp_a1",
    other_parent: "other_child",
  };

  const afterUserMeta = remapBranchSelectionsForUserMeta(
    initialSelections,
    "temp_u1",
    "db_u1",
    null,
  );
  assert.deepEqual(afterUserMeta, {
    ROOT: "db_u1",
    db_u1: "temp_a1",
    other_parent: "other_child",
  });
  // Does not mutate input object
  assert.equal(initialSelections.temp_u1, "temp_a1");

  const afterAsstMeta = remapBranchSelectionsForAssistantMeta(
    afterUserMeta,
    "temp_a1",
    "db_a1",
    "db_u1",
  );
  assert.deepEqual(afterAsstMeta, {
    ROOT: "db_u1",
    db_u1: "db_a1",
    other_parent: "other_child",
  });

  // Non-matching or identical IDs are clean no-ops
  assert.equal(
    remapBranchSelectionsForAssistantMeta(afterAsstMeta, "db_a1", "db_a1", "db_u1"),
    afterAsstMeta,
  );
  assert.equal(
    remapBranchSelectionsForAssistantMeta(afterAsstMeta, "unrelated", "db_a2", "db_u1"),
    afterAsstMeta,
  );
});

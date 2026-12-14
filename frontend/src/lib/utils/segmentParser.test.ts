import test from "node:test";
import assert from "node:assert/strict";
import {
  parseMessageSegments,
  parseMessageSegmentsForRole,
  groupMessageSegments,
  summarizeWorkItems,
  formatWorkDuration,
  extractLiveThinkingPreview,
  getCleanVisibleText,
  reconstructEditedMessageContent,
} from "./segmentParser.ts";
import type { ToolExecutionEvent } from "../types.ts";

test("renders active awaiting_approval workspace_write even if a prior round reused the same callId", () => {
  const completedRound1 = `<tool_execution>${JSON.stringify({
    callId: "ollama_tc_0",
    toolName: "workspace_list",
    args: { path: "." },
    cacheable: false,
    result: "Workspace entries...",
    status: "completed",
  })}</tool_execution>\n`;

  const liveExecutions: ToolExecutionEvent[] = [
    {
      callId: "ollama_tc_0",
      toolName: "workspace_write",
      args: { path: "newfile.html", content: "<h1>Hi</h1>" },
      cacheable: false,
      status: "awaiting_approval",
      message: "Approve creating 'newfile.html'?",
      diffPreview: "--- /dev/null\n+++ b/newfile.html\n@@ -0,0 +1,1 @@\n+<h1>Hi</h1>",
    },
  ];

  const segments = parseMessageSegments(completedRound1, undefined, liveExecutions);
  const toolSegs = segments.filter((s) => s.type === "tool");
  assert.equal(toolSegs.length, 2);
  assert.equal(toolSegs[0].execution?.toolName, "workspace_list");
  assert.equal(toolSegs[1].execution?.toolName, "workspace_write");
  assert.equal(toolSegs[1].execution?.status, "awaiting_approval");
});

test("does not duplicate a completed tool execution that is already present in rawContent", () => {
  const completed: ToolExecutionEvent = {
    callId: "call_unique_1",
    toolName: "workspace_write",
    args: { path: "app.ts", content: "export {};" },
    cacheable: false,
    result: "Created 'app.ts'",
    status: "completed",
  };
  const raw = `<tool_execution>${JSON.stringify(completed)}</tool_execution>\nDone!`;
  const segments = parseMessageSegments(raw, undefined, [completed]);
  const toolSegs = segments.filter((s) => s.type === "tool");
  assert.equal(toolSegs.length, 1);
  assert.equal(toolSegs[0].execution?.callId, "call_unique_1");
});

test("user messages remain literal text instead of parsing assistant transcript tags", () => {
  const raw =
    "<think>Literal example</think>\n" +
    '<tool_execution>{"callId":"literal","toolName":"workspace_list","args":{},"status":"completed"}</tool_execution>';

  const segments = parseMessageSegmentsForRole("user", raw);

  assert.deepEqual(segments, [
    { id: "text_user", type: "text", content: raw },
  ]);
});

test("parses backend tool_execution transcript payloads as tool rows", () => {
  const raw = [
    "<think>Planning the edit</think>",
    '<tool_execution>{"type":"tool_execution","callId":"call_cc36d9a5daf243f5af25cc78","toolName":"workspace_list","args":{},"cacheable":false,"result":"Workspace entries in .","durationMs":26,"status":"completed"}</tool_execution>',
    "The workspace is ready.",
  ].join("\n");

  const segments = parseMessageSegments(raw);
  const toolSegments = segments.filter((segment) => segment.type === "tool");

  assert.equal(toolSegments.length, 1);
  assert.equal(toolSegments[0].execution?.callId, "call_cc36d9a5daf243f5af25cc78");
  assert.equal(toolSegments[0].execution?.toolName, "workspace_list");
  assert.equal(toolSegments[0].execution?.status, "completed");
});

test("does not swallow final response into Thought process on stray </think> after tool calls", () => {
  const tool: ToolExecutionEvent = {
    callId: "call_1",
    toolName: "workspace_edit",
    args: { path: "index.html" },
    result: "Updated index.html",
    status: "completed",
  };
  const raw = `<think>Planning the edit</think>\n<tool_execution>${JSON.stringify(tool)}</tool_execution>\nThe simulator is updated.\n</think>\n<artifact-card id="a1" filename="index.html" title="index.html" lang="html"></artifact-card>`;
  const segments = parseMessageSegments(raw);

  const thinkSegs = segments.filter((s) => s.type === "think");
  const textSegs = segments.filter((s) => s.type === "text");
  assert.equal(thinkSegs.length, 1);
  assert.equal(thinkSegs[0].content, "Planning the edit");
  assert.ok(textSegs.some((t) => t.content?.includes("The simulator is updated.")));
});

test("ignores <think> tags inside inline backticks and fenced code blocks", () => {
  const raw =
    "Here is how `<think>` and `</think>` work:\n```html\n<think>example</think>\n```\nDone.";
  const segments = parseMessageSegments(raw);
  assert.equal(segments.filter((s) => s.type === "think").length, 0);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].type, "text");
});

test("consolidates intermediate progress notes between first and last work segments into one work_group", () => {
  const t1: ToolExecutionEvent = {
    callId: "c1",
    toolName: "workspace_run",
    args: { command: "npm test" },
    result: "ok",
    status: "completed",
  };
  const t2: ToolExecutionEvent = {
    callId: "c2",
    toolName: "workspace_edit",
    args: { path: "app.js" },
    result: "edited",
    status: "completed",
  };
  const raw =
    `<router_execution>{"tools":["workspace_run"]}</router_execution>\n` +
    `<think>Step 1</think>\n` +
    `Let me run the tests first.\n` +
    `<tool_execution>${JSON.stringify(t1)}</tool_execution>\n` +
    `Now the interface. Writing the document, styles, and UI modules.\n` +
    `<think>Step 2</think>\n` +
    `<tool_execution>${JSON.stringify(t2)}</tool_execution>\n` +
    `All done!`;

  const segments = parseMessageSegments(raw);
  const grouped = groupMessageSegments(segments);

  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].kind, "work_group"); // router + think 1 + note 1 + tool 1 + note 2 + think 2 + tool 2
  assert.equal(grouped[1].kind, "segment"); // "All done!"

  if (grouped[0].kind === "work_group") {
    const info = summarizeWorkItems(grouped[0].items);
    assert.equal(info.summary, "Ran 1 command, edited 1 file");
    assert.equal(info.toolCount, 2);
    const notes = grouped[0].items.filter((it) => it.type === "text");
    assert.equal(notes.length, 2);
  }
  assert.equal(formatWorkDuration(500), "<1s");
  assert.equal(formatWorkDuration(14200), "14s");
  assert.equal(formatWorkDuration(185000), "3m 5s");
});

test("keeps substantial final response visible if present_artifact is called at the very end with no text after", () => {
  const editTool: ToolExecutionEvent = {
    callId: "c1",
    toolName: "workspace_write",
    args: { path: "index.html" },
    result: "created",
    status: "completed",
  };
  const presentTool: ToolExecutionEvent = {
    callId: "c2",
    toolName: "present_artifact",
    args: { filename: "index.html" },
    result: "opened",
    status: "completed",
  };
  const raw =
    `<tool_execution>${JSON.stringify(editTool)}</tool_execution>\n` +
    `Here is your complete interactive simulator.\n- Feature A\n- Feature B\n` +
    `<tool_execution>${JSON.stringify(presentTool)}</tool_execution>`;

  const grouped = groupMessageSegments(parseMessageSegments(raw));
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0].kind, "work_group");
  assert.equal(grouped[1].kind, "segment");
  assert.equal(grouped[2].kind, "segment");
});

test("folds multi-line intermediate note followed by workspace_read calls back into one active work_group", () => {
  const listTool: ToolExecutionEvent = {
    callId: "c_list",
    toolName: "workspace_list",
    args: { path: "." },
    result: "src/\npackage.json",
    status: "completed",
  };
  const read1: ToolExecutionEvent = {
    callId: "c_read1",
    toolName: "workspace_read",
    args: { path: "src/a.ts" },
    result: "export const a = 1;",
    status: "completed",
  };
  const read2: ToolExecutionEvent = {
    callId: "c_read2",
    toolName: "workspace_read",
    args: { path: "src/b.ts" },
    status: "executing",
  };

  const raw =
    `<tool_execution>${JSON.stringify(listTool)}</tool_execution>\n` +
    `I found the repository layout.\nNow I will inspect the main source files to trace the issue:\n` +
    `<tool_execution>${JSON.stringify(read1)}</tool_execution>\n`;

  const segments = parseMessageSegments(raw, [listTool, read1, read2]);
  const groupedStreaming = groupMessageSegments(segments, { streaming: true });
  assert.equal(groupedStreaming.length, 1);
  assert.equal(groupedStreaming[0].kind, "work_group");
  if (groupedStreaming[0].kind === "work_group") {
    assert.equal(groupedStreaming[0].items.length, 4);
  }

  // Even without streaming flag, non-present_artifact trailing reads stay in the single work_group
  const groupedDone = groupMessageSegments(segments, { streaming: false });
  assert.equal(groupedDone.length, 1);
  assert.equal(groupedDone[0].kind, "work_group");
});

test("unclosed code fence inside <tool_execution> output never causes subsequent <think> to spill as text", () => {
  const toolWithUnclosedFence: ToolExecutionEvent = {
    callId: "call_fence_1",
    toolName: "workspace_run",
    args: { command: "npx -y modern-web-guidance@latest retrieve switch" },
    result: "Here is truncated guide output:\n```css\ninput[type=checkbox] {\n  color: red;",
    status: "completed",
    durationMs: 69000,
  };
  const raw =
    `<tool_execution>${JSON.stringify(toolWithUnclosedFence)}</tool_execution>\n` +
    `<think>The retrieve "failed" (exit code 1), regarding \`expose-canvas-content-to-browser-features\`.</think>\n` +
    `Final clean answer.`;

  const segments = parseMessageSegments(raw);
  assert.equal(segments.length, 3);
  assert.equal(segments[0].type, "tool");
  assert.equal(segments[1].type, "think");
  assert.ok(segments[1].content?.includes('The retrieve "failed"'));
  assert.equal(segments[2].type, "text");
  assert.equal(segments[2].content, "Final clean answer.");
});

test("extractLiveThinkingPreview returns the latest streaming portion rather than the beginning", () => {
  const trace = [
    "First I thought about checking the database schema.",
    "Then I checked the migration files.",
    "- Now I am inspecting `workspace_run` in **WorkspacePopover.svelte** to fix scroll_top",
  ].join("\n");
  assert.equal(
    extractLiveThinkingPreview(trace),
    "Now I am inspecting workspace_run in WorkspacePopover.svelte to fix scroll_top",
  );

  // Combines previous line when the newest line only has a few words so far
  assert.equal(
    extractLiveThinkingPreview("Checking tool approval shortcuts.\nTesting"),
    "Checking tool approval shortcuts. Testing",
  );

  // Keeps the tail when a single streaming paragraph exceeds maxChars
  const longLine = "old prefix ".repeat(30) + "currently generating latest tokens here";
  const preview = extractLiveThinkingPreview(longLine, 80);
  assert.ok(preview.endsWith("currently generating latest tokens here"));
  assert.ok(preview.startsWith("… "));
  assert.equal(extractLiveThinkingPreview(""), "");
});

test("summarizeWorkItems counts unique read and edited files rather than raw tool call counts", () => {
  const execs: ToolExecutionEvent[] = [
    { callId: "1", toolName: "workspace_list", args: { path: "." }, status: "completed" },
    { callId: "2", toolName: "workspace_read", args: { path: "src/app.ts", start_line: 1, end_line: 100 }, status: "completed" },
    { callId: "3", toolName: "workspace_read", args: { path: "./src/app.ts", start_line: 101, end_line: 200 }, status: "completed" },
    { callId: "4", toolName: "workspace_read", args: { path: "src/utils.ts" }, status: "completed" },
    { callId: "5", toolName: "workspace_read", args: { path: "src/missing.ts" }, status: "error" },
    { callId: "6", toolName: "workspace_edit", args: { path: "src/app.ts" }, status: "completed" },
    { callId: "7", toolName: "workspace_edit", args: { path: "./src/app.ts" }, status: "completed" },
    { callId: "8", toolName: "workspace_write", args: { path: "src/new.ts" }, status: "completed" },
    { callId: "9", toolName: "workspace_rename", args: { from_path: "src/new.ts", to_path: "src/renamed.ts" }, status: "completed" },
    { callId: "10", toolName: "workspace_edit", args: { path: "src/failed.ts" }, status: "error" },
    { callId: "11", toolName: "workspace_edit", args: { path: "src/pending.ts" }, status: "awaiting_approval" },
    { callId: "12", toolName: "spawn_subagent", args: { title: "Audit routes" }, status: "completed" },
  ];

  const items = execs.map((execution, idx) => ({
    id: `t_${idx}`,
    type: "tool" as const,
    execution,
  }));

  const info = summarizeWorkItems(items);
  assert.equal(info.summary, "Ran 1 subagent, read 2 files, edited 2 files");
  assert.equal(info.errorCount, 2);
  assert.equal(info.toolCount, 12);
});

test("settled spawn_subagent calls with subagentId stay above subsequent work and summary prose", () => {
  const sub1: ToolExecutionEvent = {
    callId: "call_sub_1",
    toolName: "spawn_subagent",
    args: { title: "Audit logic" },
    subagentId: "run_1",
    status: "completed",
    result: "Logic looks clean.",
  };
  const sub2: ToolExecutionEvent = {
    callId: "call_sub_2",
    toolName: "spawn_subagent",
    args: { title: "Audit UI" },
    subagentId: "run_2",
    status: "completed",
    result: "UI looks clean.",
  };
  const followUp: ToolExecutionEvent = {
    callId: "call_check",
    toolName: "workspace_run",
    args: { command: "node --check app.js" },
    status: "completed",
    result: "ok",
  };

  const raw =
    `<think>Spawning parallel audits.</think>\n` +
    `<tool_execution>${JSON.stringify(sub1)}</tool_execution>\n` +
    `<tool_execution>${JSON.stringify(sub2)}</tool_execution>\n` +
    `<think>Audits done, running final syntax check.</think>\n` +
    `<tool_execution>${JSON.stringify(followUp)}</tool_execution>\n` +
    `## Summary\n\nEverything passed.`;

  const segments = parseMessageSegments(raw, [sub1, sub2, followUp]);
  const grouped = groupMessageSegments(segments, { streaming: false });
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].kind, "work_group");
  if (grouped[0].kind === "work_group") {
    assert.equal(grouped[0].items.length, 5);
    assert.equal(grouped[0].items[1].type, "tool");
    assert.equal(grouped[0].items[1].execution?.toolName, "spawn_subagent");
    assert.equal(grouped[0].items[1].execution?.status, "completed");
    assert.equal(grouped[0].items[2].execution?.toolName, "spawn_subagent");
    assert.equal(grouped[0].items[4].execution?.toolName, "workspace_run");
  }
  assert.equal(grouped[1].kind, "segment");
  if (grouped[1].kind === "segment") {
    assert.equal(grouped[1].segment.type, "text");
    assert.match(grouped[1].segment.content, /## Summary/);
  }
});

test("reconstructEditedMessageContent preserves <think> inside fenced code blocks and inline code", () => {
  const raw =
    `<think>Actual internal thought</think>\n` +
    `Use \`<think>\` and \`</think>\` tags in code:\n` +
    "```xml\n<think>literal inside fence</think>\n```\n" +
    `Original ending.`;

  const visible = getCleanVisibleText(raw, undefined, { includeThinkingFallback: false });
  assert.equal(
    visible,
    "Use `<think>` and `</think>` tags in code:\n```xml\n<think>literal inside fence</think>\n```\nOriginal ending.",
  );

  const editedVisible = visible.replace("Original ending.", "Updated ending with `<think>` inline.");
  const reconstructed = reconstructEditedMessageContent(raw, editedVisible);

  assert.ok(reconstructed.startsWith("<think>Actual internal thought</think>\n"));
  assert.ok(reconstructed.includes("Use `<think>` and `</think>` tags in code:"));
  assert.ok(reconstructed.includes("```xml\n<think>literal inside fence</think>\n```"));
  assert.ok(reconstructed.includes("Updated ending with `<think>` inline."));

  const reparsed = parseMessageSegments(reconstructed);
  assert.equal(reparsed.filter((s) => s.type === "think").length, 1);
  assert.equal(reparsed[0].content, "Actual internal thought");
});

test("reconstructEditedMessageContent preserves <think> inside <tool_execution> JSON payloads", () => {
  const toolWithThinkJson: ToolExecutionEvent = {
    callId: "call_json_think",
    toolName: "workspace_read",
    args: { path: "prompt.md" },
    result: "Sample:\n```md\n<think>nested inside json</think>\n```\nand raw <think>inside payload</think>",
    status: "completed",
  };
  const toolTag = `<tool_execution>${JSON.stringify(toolWithThinkJson)}</tool_execution>`;
  const raw = `<think>Real reasoning</think>\n${toolTag}\nInitial explanation.`;

  const visible = getCleanVisibleText(raw, undefined, { includeThinkingFallback: false });
  assert.equal(visible, "Initial explanation.");

  const reconstructed = reconstructEditedMessageContent(raw, "Edited explanation.");
  assert.equal(
    reconstructed,
    `<think>Real reasoning</think>\n${toolTag}\nEdited explanation.`,
  );
  assert.ok(reconstructed.includes(JSON.stringify(toolWithThinkJson)));
});

test("reconstructEditedMessageContent preserves chronological interleaving of multi-step think and tool blocks", () => {
  const tool1: ToolExecutionEvent = {
    callId: "c_step1",
    toolName: "workspace_list",
    args: { path: "." },
    result: "a.ts\nb.ts",
    status: "completed",
  };
  const tool2: ToolExecutionEvent = {
    callId: "c_step2",
    toolName: "workspace_read",
    args: { path: "a.ts" },
    result: "export const a = 1;",
    status: "completed",
  };
  const t1Tag = `<tool_execution>${JSON.stringify(tool1)}</tool_execution>`;
  const t2Tag = `<tool_execution>${JSON.stringify(tool2)}</tool_execution>`;
  const noticeTag = `<context_notice>{"kind":"trimmed","message":"Context trimmed"}</context_notice>`;
  const routerTag = `<router_execution>{"tools":["workspace_list","workspace_read"]}</router_execution>`;

  const raw =
    `${noticeTag}\n` +
    `${routerTag}\n` +
    `<think>Step 1 plan</think>\n` +
    `${t1Tag}\n` +
    `Let me inspect a.ts next.\n` +
    `<think>Step 2 plan</think>\n` +
    `${t2Tag}\n` +
    `Original final answer.`;

  const reconstructed = reconstructEditedMessageContent(
    raw,
    "Let me inspect a.ts next.\nUpdated final answer.",
  );

  const expected =
    `${noticeTag}\n` +
    `${routerTag}\n` +
    `<think>Step 1 plan</think>\n` +
    `${t1Tag}\n` +
    `Let me inspect a.ts next.\n` +
    `<think>Step 2 plan</think>\n` +
    `${t2Tag}\n` +
    `Updated final answer.`;

  assert.equal(reconstructed, expected);
});

test("reconstructEditedMessageContent and getCleanVisibleText with includeThinkingFallback: false do not duplicate thinking-only messages", () => {
  const thinkingOnlyRaw = "<think>Only internal reasoning here</think>";

  // Edit mode uses includeThinkingFallback: false -> empty visible text
  assert.equal(
    getCleanVisibleText(thinkingOnlyRaw, "Only internal reasoning here", {
      includeThinkingFallback: false,
    }),
    "",
  );
  // Copy mode defaults to includeThinkingFallback: true
  assert.equal(
    getCleanVisibleText(thinkingOnlyRaw, "Only internal reasoning here"),
    "Only internal reasoning here",
  );

  // Saving empty edit keeps only the thinking block
  assert.equal(
    reconstructEditedMessageContent(thinkingOnlyRaw, "", "Only internal reasoning here"),
    thinkingOnlyRaw,
  );

  // Even if fallback thinking text was passed as newVisibleText, it must not duplicate outside <think>
  assert.equal(
    reconstructEditedMessageContent(
      thinkingOnlyRaw,
      "Only internal reasoning here",
      "Only internal reasoning here",
    ),
    thinkingOnlyRaw,
  );

  // Pre-parsed thinking without raw <think> tags wraps once without duplicating
  assert.equal(
    reconstructEditedMessageContent("", "Only internal reasoning here", "Only internal reasoning here"),
    "<think>\nOnly internal reasoning here\n</think>",
  );

  // Supplying genuine visible prose appends it after the thinking block
  assert.equal(
    reconstructEditedMessageContent(thinkingOnlyRaw, "Added visible reply.", "Only internal reasoning here"),
    "<think>Only internal reasoning here</think>\nAdded visible reply.",
  );
});

test("reconstructEditedMessageContent restores <artifact-card> tags from originalRawContent when placeholders are saved", () => {
  const card1 = `<artifact-card id="art_1" filename="app.html" title="app.html" lang="html"></artifact-card>`;
  const card2 = `<artifact-card id="art_2" filename="styles.css" title="styles.css" lang="css"></artifact-card>`;
  const raw =
    `<think>Building artifact</think>\n` +
    `Created:\n${card1}\n` +
    `And stylesheet:\n${card2}\n` +
    "Code note: `[artifact: literal.txt]` stays literal.\n" +
    `Enjoy!`;

  const visible = getCleanVisibleText(raw, undefined, { includeThinkingFallback: false });
  assert.equal(
    visible,
    "Created:\n[artifact: app.html]\nAnd stylesheet:\n[artifact: styles.css]\nCode note: `[artifact: literal.txt]` stays literal.\nEnjoy!",
  );

  const editedVisible = visible.replace("Enjoy!", "Updated closing note!");
  const reconstructed = reconstructEditedMessageContent(raw, editedVisible);

  assert.ok(reconstructed.startsWith("<think>Building artifact</think>\n"));
  assert.ok(reconstructed.includes(card1));
  assert.ok(reconstructed.includes(card2));
  assert.ok(reconstructed.includes("`[artifact: literal.txt]` stays literal."));
  assert.ok(reconstructed.includes("Updated closing note!"));
  assert.equal(reconstructed.includes("[artifact: app.html]"), false);
  assert.equal(reconstructed.includes("[artifact: styles.css]"), false);
});


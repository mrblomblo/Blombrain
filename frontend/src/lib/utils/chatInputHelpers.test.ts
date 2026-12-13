import test from "node:test";
import assert from "node:assert/strict";
import {
  formatReasoningLabel,
  getReasoningShortLabel,
  buildSlashCatalog,
  triggerKeyOf,
  filterAtItems,
  filterSlashItems,
  resolveActiveInjectedTools,
  removeSlashSelectionFromText,
  computeAllowedAccepts,
  isFileAllowed,
  getFileRejectionReason,
  decodeBase64ToUint8Array,
} from "./chatInputHelpers.ts";
import type { SessionFileItem, SlashToolSelection } from "../types.ts";

test("formatReasoningLabel and getReasoningShortLabel handle known, unknown, and empty values", () => {
  assert.equal(formatReasoningLabel(undefined), "");
  assert.equal(formatReasoningLabel(null), "");
  assert.equal(formatReasoningLabel(""), "");
  assert.equal(formatReasoningLabel("HIGH"), "High");
  assert.equal(formatReasoningLabel("xhigh"), "Extra High");
  assert.equal(formatReasoningLabel("custom_mode"), "custom_mode");

  assert.equal(getReasoningShortLabel(undefined), "");
  assert.equal(getReasoningShortLabel(""), "");
  assert.equal(getReasoningShortLabel("medium"), "Med");
  assert.equal(getReasoningShortLabel("XHIGH"), "XHigh");
  assert.equal(getReasoningShortLabel("unknown"), "");
});

test("buildSlashCatalog computes disabled flags across tools, skills, MCP servers, and MCP tools", () => {
  const catalog = buildSlashCatalog({
    promptTemplates: [
      {
        id: "tpl-1",
        name: "Review PR",
        description: "Code review checklist",
        content: "Review carefully",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    builtInTools: [
      {
        name: "workspace_read",
        description: "Read files",
        category: "workspace",
        requiresNetwork: false,
      },
      {
        name: "web_search",
        description: "Search web",
        category: "web",
        requiresNetwork: true,
      },
      {
        name: "spawn_subagent",
        description: "Spawn subagent",
        category: "agent",
        requiresNetwork: false,
      },
    ],
    skills: [
      {
        id: "sk-1",
        name: "skill-ok",
        description: "desc",
        instructions: "inst",
        dirPath: null,
        sourceUrl: null,
        contentHash: "abc",
        isEnabled: true,
        createdAt: 1,
        summary: "Summary",
      },
      {
        id: "sk-2",
        name: "skill-excluded",
        description: "desc",
        instructions: "inst",
        dirPath: null,
        sourceUrl: null,
        contentHash: "def",
        isEnabled: true,
        createdAt: 1,
      },
    ],
    mcpServers: [
      {
        id: "srv-1",
        name: "github",
        type: "http",
        commandOrUrl: "https://example.test",
        args: [],
        env: {},
        headers: {},
        isEnabled: true,
      },
      {
        id: "srv-2",
        name: "local-mcp",
        type: "stdio",
        commandOrUrl: "npx local",
        args: [],
        env: {},
        headers: {},
        isEnabled: false,
      },
    ],
    mcpTools: [
      {
        serverId: "srv-1",
        serverName: "github",
        name: "list_issues",
        description: "List issues",
      },
      {
        serverId: "srv-2",
        serverName: "local-mcp",
        name: "run_local",
      },
    ],
    conversationToolsEnabled: true,
    disabledBuiltInTools: [],
    networkToolsEnabled: false,
    subagentsEnabled: false,
    conversationExcludedSkills: ["sk-2"],
    conversationExcludedMcps: [],
  });

  const byKey = new Map(catalog.map((item) => [item.key, item]));
  assert.equal(byKey.get("prompt:tpl-1")?.isDisabled, false);
  assert.equal(byKey.get("builtin:workspace_read")?.isDisabled, false);
  assert.equal(byKey.get("builtin:web_search")?.isDisabled, true);
  assert.equal(byKey.get("builtin:spawn_subagent")?.isDisabled, true);
  assert.equal(byKey.get("skill:sk-1")?.isDisabled, false);
  assert.equal(byKey.get("skill:sk-2")?.isDisabled, true);
  assert.equal(byKey.get("mcp:srv-1")?.isDisabled, false);
  assert.equal(byKey.get("mcp:srv-2")?.isDisabled, true);
  assert.equal(byKey.get("mcptool:list_issues")?.isDisabled, false);
  assert.equal(byKey.get("mcptool:run_local")?.isDisabled, true);
  assert.equal(
    byKey.get("mcptool:run_local")?.description,
    "MCP tool on local-mcp",
  );
});

test("filterAtItems and filterSlashItems filter by query and enforce limits", () => {
  const files: SessionFileItem[] = [
    { id: "1", name: "src/App.svelte", source: "workspace", subtitle: "Workspace file" },
    { id: "2", name: "notes.md", source: "attachment", subtitle: "Session attachment" },
    { id: "3", name: "diagram.png", source: "artifact", subtitle: "Artifact (image)" },
  ];

  assert.equal(filterAtItems(files, "", 2).length, 2);
  assert.deepEqual(
    filterAtItems(files, "  ARTIFACT ").map((f) => f.id),
    ["3"],
  );
  assert.deepEqual(
    filterAtItems(files, "notes").map((f) => f.id),
    ["2"],
  );

  const catalog = buildSlashCatalog({
    promptTemplates: [
      {
        id: "p1",
        name: "Summarize",
        description: "Condense long threads",
        content: "",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    builtInTools: [
      {
        name: "workspace_grep",
        description: "Search text",
        category: "workspace",
        requiresNetwork: false,
      },
    ],
    conversationToolsEnabled: true,
    disabledBuiltInTools: [],
    networkToolsEnabled: true,
    subagentsEnabled: true,
    conversationExcludedSkills: [],
    conversationExcludedMcps: [],
  });

  assert.equal(filterSlashItems(catalog, "").length, 2);
  assert.deepEqual(
    filterSlashItems(catalog, "prompt").map((i) => i.key),
    ["prompt:p1"],
  );
  assert.deepEqual(
    filterSlashItems(catalog, "search text").map((i) => i.key),
    ["builtin:workspace_grep"],
  );
});

test("resolveActiveInjectedTools merges draft selections with catalog matches without duplicates", () => {
  const catalog = buildSlashCatalog({
    promptTemplates: [
      {
        id: "p1",
        name: "Review PR",
        description: "",
        content: "Check diff",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    builtInTools: [
      {
        name: "web_search",
        description: "Search",
        category: "web",
        requiresNetwork: true,
      },
    ],
    conversationToolsEnabled: true,
    disabledBuiltInTools: [],
    networkToolsEnabled: true,
    subagentsEnabled: true,
    conversationExcludedSkills: [],
    conversationExcludedMcps: [],
  });

  const draftSlashTools: SlashToolSelection[] = [
    { kind: "prompt_template", id: "p1", name: "Review PR" },
    { kind: "builtin_tool", id: "stale_removed", name: "stale_removed" },
  ];

  const resolved = resolveActiveInjectedTools(
    ["review pr", "web_search", "unknown_token"],
    draftSlashTools,
    catalog,
  );

  assert.deepEqual(resolved, [
    { kind: "prompt_template", id: "p1", name: "Review PR" },
    { kind: "builtin_tool", id: "web_search", name: "web_search" },
  ]);
});

test("removeSlashSelectionFromText strips plain, quoted, and regex-special slash tokens cleanly", () => {
  assert.equal(
    removeSlashSelectionFromText('/web_search check this', "web_search"),
    "check this",
  );
  assert.equal(
    removeSlashSelectionFromText('Please run /"Review PR" now', "Review PR"),
    "Please run now",
  );
  assert.equal(
    removeSlashSelectionFromText('Use /tool.v1+beta on file', "tool.v1+beta"),
    "Use on file",
  );
  assert.equal(
    removeSlashSelectionFromText("Hello /WEB_SEARCH world", "web_search"),
    "Hello world",
  );
});

test("computeAllowedAccepts, isFileAllowed, and getFileRejectionReason enforce model media capabilities", () => {
  const textOnlyAccepts = computeAllowedAccepts({});
  assert.equal(isFileAllowed({ name: "readme.md", type: "text/markdown" }, textOnlyAccepts), true);
  assert.equal(isFileAllowed({ name: "photo.png", type: "image/png" }, textOnlyAccepts), false);
  assert.equal(
    getFileRejectionReason({ name: "photo.png", type: "image/png" }, {}),
    '"photo.png" rejected (image input is not enabled for the selected model).',
  );
  assert.equal(
    getFileRejectionReason({ name: "clip.mp3", type: "audio/mpeg" }, {}),
    '"clip.mp3" rejected (audio input is not enabled for the selected model).',
  );
  assert.equal(
    getFileRejectionReason({ name: "movie.mp4", type: "video/mp4" }, {}),
    '"movie.mp4" rejected (video input is not enabled for the selected model).',
  );
  assert.equal(
    getFileRejectionReason({ name: "archive.bin", type: "application/octet-stream" }, {}),
    '"archive.bin" has an unsupported file type.',
  );

  const mediaAccepts = computeAllowedAccepts({
    canImage: true,
    canAudio: true,
    canVideo: true,
  });
  assert.equal(isFileAllowed({ name: "photo.png", type: "image/png" }, mediaAccepts), true);
  assert.equal(isFileAllowed({ name: "clip.wav", type: "audio/wav" }, mediaAccepts), true);
  assert.equal(isFileAllowed({ name: "movie.mp4", type: "video/mp4" }, mediaAccepts), true);
  assert.equal(isFileAllowed({ name: "any.txt", type: "text/plain" }, ""), false);
});

test("triggerKeyOf and decodeBase64ToUint8Array produce deterministic outputs", () => {
  assert.equal(triggerKeyOf(null), null);
  assert.equal(
    triggerKeyOf({ from: 3, type: "@", query: "app", quoted: false }),
    "3:@:app:false",
  );
  const bytes = decodeBase64ToUint8Array("SGVsbG8=");
  assert.deepEqual(Array.from(bytes), [72, 101, 108, 108, 111]);
});

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-router-test-"));
process.env.BLOMBRAIN_DATA_DIR = path.join(tmpRoot, "data");

const {
  parseRouterOutput,
  queryMentionsExternalWebTarget,
  applyPostRoutingSafeguards,
} = await import("../toolRouter.js");

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeBuiltIn(name: string, description = "test tool") {
  return {
    name,
    category: name.startsWith("workspace_") ? "workspace" : "utility",
    description,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: "ok" }),
  } as any;
}

describe("toolRouter safeguards and parsing", () => {
  it("parses valid JSON after stripping <think> reasoning blocks", () => {
    const out = parseRouterOutput(
      `<think>Let me analyze tools needed { "ignored": true }</think>\n{"tools": ["workspace_list", "workspace_write"], "skills": ["frontend-design"]}`
    );
    assert.deepEqual(out.tools, ["workspace_list", "workspace_write"]);
    assert.deepEqual(out.skills, ["frontend-design"]);
  });

  it("throws on confused assistant prose so routeToolsAndSkills fails open", () => {
    assert.throws(() => {
      parseRouterOutput("Sure! I will inspect your website and apply the Gruvbox theme right away.");
    });
    assert.throws(() => {
      parseRouterOutput(`Here is the CSS:\nbody { background: #282828; color: #ebdbb2; }`);
    });
  });

  it("detects external domains/URLs without false positives on source filenames", () => {
    assert.equal(queryMentionsExternalWebTarget("Pull my bio from blomblo.com"), true);
    assert.equal(queryMentionsExternalWebTarget("Check https://docs.svelte.dev/docs"), true);
    assert.equal(queryMentionsExternalWebTarget("Edit index.html, styles.css, and script.js"), false);
    assert.equal(queryMentionsExternalWebTarget("Fix App.svelte and package.json"), false);
  });

  it("expands workspace toolkit and adds web tools when router only picks step 1 (workspace_list)", () => {
    const allBuiltInTools = [
      makeBuiltIn("workspace_list"),
      makeBuiltIn("workspace_read"),
      makeBuiltIn("workspace_search"),
      makeBuiltIn("workspace_write"),
      makeBuiltIn("workspace_edit"),
      makeBuiltIn("fetch_url", "Fetch a webpage URL"),
      makeBuiltIn("create_artifact"),
    ];
    const allMcpTools = [
      {
        name: "firecrawl_scrape",
        serverId: "fc",
        serverName: "Firecrawl",
        description: "Scrape a website URL into markdown",
        inputSchema: { type: "object" },
      },
    ] as any[];

    const res = applyPostRoutingSafeguards({
      userQuery: "Fix my website to use the gruvbox theme and have the information come from blomblo.com",
      rawSelectedTools: ["workspace_list"],
      rawSelectedSkills: [],
      allMcpTools,
      allBuiltInTools,
      allSkills: [],
      forceTools: [],
      workspacePath: "/tmp/project",
      workspaceWriteEnabled: true,
    });

    const builtInNames = res.selectedBuiltInTools.map((t) => t.name);
    assert.ok(builtInNames.includes("workspace_list"));
    assert.ok(builtInNames.includes("workspace_read"));
    assert.ok(builtInNames.includes("workspace_search"));
    assert.ok(builtInNames.includes("workspace_write"));
    assert.ok(builtInNames.includes("workspace_edit"));
    assert.ok(builtInNames.includes("fetch_url"));
    assert.ok(res.mcpTools.some((t) => t.name === "firecrawl_scrape"));
    assert.equal(res.failedAllMatch, false);
  });

  it("maps common workspace aliases (write_file -> workspace_write) and expands family", () => {
    const allBuiltInTools = [
      makeBuiltIn("workspace_list"),
      makeBuiltIn("workspace_read"),
      makeBuiltIn("workspace_write"),
    ];
    const res = applyPostRoutingSafeguards({
      userQuery: "Write a portfolio page to the workspace",
      rawSelectedTools: ["write_file"],
      rawSelectedSkills: [],
      allMcpTools: [],
      allBuiltInTools,
      allSkills: [],
      forceTools: [],
      workspacePath: "/tmp/project",
      workspaceWriteEnabled: true,
    });
    const names = res.selectedBuiltInTools.map((t) => t.name);
    assert.ok(names.includes("workspace_write"));
    assert.ok(names.includes("workspace_read"));
    assert.ok(names.includes("workspace_list"));
  });

  it("fails open when router hallucinates only unknown tool names", () => {
    const allBuiltInTools = [makeBuiltIn("workspace_list"), makeBuiltIn("fetch_url")];
    const res = applyPostRoutingSafeguards({
      userQuery: "Do something complex",
      rawSelectedTools: ["totally_fake_tool"],
      rawSelectedSkills: [],
      allMcpTools: [],
      allBuiltInTools,
      allSkills: [],
      forceTools: [],
    });
    assert.equal(res.failedAllMatch, true);
    assert.equal(res.selectedBuiltInTools.length, 2);
  });

  it("keeps empty selection for purely conversational queries", () => {
    const allBuiltInTools = [makeBuiltIn("workspace_list"), makeBuiltIn("fetch_url")];
    const res = applyPostRoutingSafeguards({
      userQuery: "Explain how closures work in JavaScript",
      rawSelectedTools: [],
      rawSelectedSkills: [],
      allMcpTools: [],
      allBuiltInTools,
      allSkills: [],
      forceTools: [],
      workspacePath: "/tmp/project",
      workspaceWriteEnabled: true,
    });
    assert.equal(res.selectedBuiltInTools.length, 0);
    assert.equal(res.mcpTools.length, 0);
    assert.equal(res.failedAllMatch, false);
  });
});

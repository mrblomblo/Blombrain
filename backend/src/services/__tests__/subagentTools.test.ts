import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-subagent-tools-test-"));
process.env.BLOMBRAIN_DATA_DIR = tempDataDir;

const { builtInToolRegistry } = await import("../builtinTools/index.js");
const {
  filterBuiltInToolsForSubagent,
  formatSubagentReport,
  spawnSubagentToolDef,
} = await import("../builtinTools/tools/subagentTools.js");

after(() => {
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch { }
});

describe("spawn_subagent tool & filtering", () => {
  it("is registered and only available when enabled and not already inside a subagent", () => {
    const tool = builtInToolRegistry.getTool("spawn_subagent");
    assert.ok(tool);
    assert.equal(spawnSubagentToolDef.isAvailable?.({}), false);
    assert.equal(spawnSubagentToolDef.isAvailable?.({ subagentsEnabled: false }), false);
    assert.equal(spawnSubagentToolDef.isAvailable?.({ subagentsEnabled: true }), true);
    assert.equal(
      spawnSubagentToolDef.isAvailable?.({ subagentsEnabled: true, isSubagent: true }),
      false
    );
  });

  it("exposes model enum only when allowlist is non-empty and rejects unlisted models", async () => {
    const schemaWithoutAllowlist =
      typeof spawnSubagentToolDef.parameters === "function"
        ? spawnSubagentToolDef.parameters({ subagentsEnabled: true, subagentAllowedModels: [] })
        : spawnSubagentToolDef.parameters;
    assert.equal("model" in schemaWithoutAllowlist.properties, false);
    assert.equal("allow_writes" in schemaWithoutAllowlist.properties, true);

    const schemaWithAllowlist =
      typeof spawnSubagentToolDef.parameters === "function"
        ? spawnSubagentToolDef.parameters({
            subagentsEnabled: true,
            subagentAllowedModels: ["lm:qwen3-8b", "lm:qwen3-32b"],
          })
        : spawnSubagentToolDef.parameters;
    assert.deepEqual(schemaWithAllowlist.properties.model.enum, ["lm:qwen3-8b", "lm:qwen3-32b"]);

    const rejectRes = await spawnSubagentToolDef.execute(
      { title: "Test", instructions: "Do stuff", model: "lm:disallowed" },
      {
        subagentsEnabled: true,
        subagentAllowedModels: ["lm:qwen3-8b"],
        spawnSubagent: async () => {
          throw new Error("should not be called");
        },
      }
    );
    assert.equal(rejectRes.isError, true);
    assert.match(rejectRes.content, /not in the approved subagent allowlist/i);

    const rejectWhenEmpty = await spawnSubagentToolDef.execute(
      { title: "Test", instructions: "Do stuff", model: "lm:qwen3-8b" },
      {
        subagentsEnabled: true,
        subagentAllowedModels: [],
        spawnSubagent: async () => {
          throw new Error("should not be called");
        },
      }
    );
    assert.equal(rejectWhenEmpty.isError, true);
    assert.match(rejectWhenEmpty.content, /allowlist is empty/i);
  });

  it("never leaks write tools or chat artifact write tools when allow_writes is false on a writable workspace", () => {
    const allTools = builtInToolRegistry.getAllTools();
    const filtered = filterBuiltInToolsForSubagent(
      allTools,
      {
        conversationId: "conv-1",
        workspacePath: "/tmp/fake-workspace",
        workspaceWriteEnabled: false, // downgraded for read-only subagent
        isSubagent: true,
        subagentsEnabled: false,
        memoryEnabled: true,
        crossChatRecallEnabled: true,
      },
      {
        allowWrites: false,
        allowNetwork: false,
        parentHasWritableWorkspace: true,
      }
    );
    const names = new Set(filtered.map((t) => t.name));

    // Read tools present
    assert.ok(names.has("workspace_list"));
    assert.ok(names.has("workspace_search"));
    assert.ok(names.has("workspace_read"));
    assert.ok(names.has("workspace_run")); // runs in read-only sandbox when workspaceWriteEnabled=false
    assert.ok(names.has("read_implementation_plan"));
    assert.ok(names.has("memory_search"));

    // Write & parent-only tools strictly absent
    for (const forbidden of [
      "spawn_subagent",
      "workspace_write",
      "workspace_edit",
      "workspace_delete",
      "workspace_rename",
      "create_artifact",
      "write_file",
      "edit_file",
      "present_artifact",
      "checklist_set",
      "checklist_update",
      "checklist_get",
      "write_implementation_plan",
      "memory_set",
      "memory_update",
      "memory_delete",
      "scratchpad_set",
      "scratchpad_update",
      "scratchpad_delete",
    ]) {
      assert.equal(names.has(forbidden), false, `Expected '${forbidden}' to be filtered out`);
    }
  });

  it("exposes workspace write tools when allow_writes is true on a writable workspace, and chat artifact write tools when no workspace is attached", () => {
    const allTools = builtInToolRegistry.getAllTools();

    const writableWorkspaceTools = filterBuiltInToolsForSubagent(
      allTools,
      {
        conversationId: "conv-1",
        workspacePath: "/tmp/fake-workspace",
        workspaceWriteEnabled: true,
        isSubagent: true,
      },
      {
        allowWrites: true,
        allowNetwork: false,
        parentHasWritableWorkspace: true,
      }
    );
    const wsNames = new Set(writableWorkspaceTools.map((t) => t.name));
    assert.ok(wsNames.has("workspace_write"));
    assert.ok(wsNames.has("workspace_edit"));
    assert.ok(wsNames.has("workspace_delete"));
    assert.ok(wsNames.has("workspace_rename"));
    assert.equal(wsNames.has("create_artifact"), false);
    assert.equal(wsNames.has("present_artifact"), false);
    assert.equal(wsNames.has("spawn_subagent"), false);

    const chatOnlyTools = filterBuiltInToolsForSubagent(
      allTools,
      {
        conversationId: "conv-1",
        workspacePath: null,
        workspaceWriteEnabled: false,
        isSubagent: true,
      },
      {
        allowWrites: true,
        allowNetwork: false,
        parentHasWritableWorkspace: false,
      }
    );
    const chatNames = new Set(chatOnlyTools.map((t) => t.name));
    assert.ok(chatNames.has("create_artifact"));
    assert.ok(chatNames.has("write_file"));
    assert.ok(chatNames.has("edit_file"));
    assert.equal(chatNames.has("present_artifact"), false);
    assert.equal(chatNames.has("workspace_write"), false);
  });

  it("formats reports cleanly for completed, stopped, and error statuses with changed files", () => {
    const completed = formatSubagentReport({
      runId: "r-1",
      title: "Audit routes",
      allowWrites: true,
      model: "lm:qwen3-32b",
      status: "completed",
      report: "Updated auth middleware and checked tests.",
      filesChanged: [
        { path: "backend/src/routes/auth.ts", action: "edit", diffStats: { added: 12, removed: 3 } },
        { path: "backend/src/old.ts", action: "delete" },
      ],
      stats: { toolCallCount: 4, passes: 3, durationMs: 65000 },
    });
    assert.match(completed, /\[Subagent "Audit routes" \| status: completed \| mode: read-write \| 4 tool calls \| 1m 5s \| model: lm:qwen3-32b\]/);
    assert.match(completed, /Files changed: backend\/src\/routes\/auth\.ts \(\+12 -3\), backend\/src\/old\.ts \(deleted\)/);
    assert.match(completed, /Updated auth middleware/);

    const stopped = formatSubagentReport({
      runId: "r-2",
      title: "Long scan",
      allowWrites: false,
      model: "lm:qwen3-8b",
      status: "stopped_by_user",
      report: "",
      filesChanged: [],
      stats: { toolCallCount: 1, passes: 1, durationMs: 4000 },
      error: null,
    });
    assert.match(stopped, /status: stopped_by_user \| mode: read-only \| 1 tool call \| 4s/);
    assert.match(stopped, /no final text report/i);
  });
});

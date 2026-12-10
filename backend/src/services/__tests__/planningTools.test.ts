import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-planning-test-"));
process.env.BLOMBRAIN_DATA_DIR = tempDataDir;

const { default: db } = await import("../../db.js");
const { builtInToolRegistry } = await import("../builtinTools/index.js");
const { getConversationChecklist } = await import("../checklist.js");

after(() => {
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch { }
});

function seedConversation(id: string) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO conversations (id, title, model, created_at, updated_at)
     VALUES (?, 'Planning Test', 'mock:m', ?, ?)`,
  ).run(id, now, now);
}

describe("Implementation plan & checklist built-in tools", () => {
  it("registers all 5 planning and checklist tools", () => {
    assert.ok(builtInToolRegistry.getTool("write_implementation_plan"));
    assert.ok(builtInToolRegistry.getTool("read_implementation_plan"));
    assert.ok(builtInToolRegistry.getTool("checklist_set"));
    assert.ok(builtInToolRegistry.getTool("checklist_update"));
    assert.ok(builtInToolRegistry.getTool("checklist_get"));
  });

  it("writes, updates, and reads implementation_plan.md artifact and emits artifact events", async () => {
    const convId = "conv-plan-1";
    seedConversation(convId);

    const emitted: Array<{ type: string; payload: any }> = [];
    const ctx = {
      conversationId: convId,
      emitEvent: (type: string, payload: any) => emitted.push({ type, payload }),
    };

    const writePlan = builtInToolRegistry.getTool("write_implementation_plan")!;
    const readPlan = builtInToolRegistry.getTool("read_implementation_plan")!;

    // Reading before creation reports found: false
    const emptyRead = JSON.parse((await readPlan.execute({}, ctx)).content);
    assert.equal(emptyRead.found, false);

    // Create plan
    const createRes = await writePlan.execute(
      {
        title: "Auth Refactor Plan",
        content: "# Auth Refactor\n\n## Steps\n1. Update middleware\n2. Add tests",
      },
      ctx,
    );
    assert.equal(createRes.isError, undefined);
    const createdData = JSON.parse(createRes.content);
    assert.equal(createdData.filename, "implementation_plan.md");
    assert.equal(createdData.action, "created");
    assert.equal(createdData.presented, true);
    assert.equal(emitted[0].type, "artifact_created");
    assert.equal(emitted[0].payload.filename, "implementation_plan.md");
    assert.equal(emitted[0].payload.openPanel, true);

    // Update plan with present: false
    const updateRes = await writePlan.execute(
      {
        title: "Auth Refactor Plan v2",
        content: "# Auth Refactor v2\n\n- Added token rotation",
        present: false,
      },
      ctx,
    );
    assert.equal(updateRes.isError, undefined);
    const updatedData = JSON.parse(updateRes.content);
    assert.equal(updatedData.action, "updated");
    assert.equal(updatedData.presented, false);
    assert.equal(emitted[1].type, "artifact_updated");
    assert.equal(emitted[1].payload.openPanel, false);

    // Read plan back
    const readBack = JSON.parse((await readPlan.execute({}, ctx)).content);
    assert.equal(readBack.found, true);
    assert.equal(readBack.title, "Auth Refactor Plan v2");
    assert.ok(readBack.content.includes("Added token rotation"));
  });

  it("supports checklist_set, checklist_update (batch, shorthand, add, remove, clear), and checklist_get", async () => {
    const convId = "conv-checklist-1";
    seedConversation(convId);

    const emitted: Array<{ type: string; payload: any }> = [];
    const ctx = {
      conversationId: convId,
      emitEvent: (type: string, payload: any) => emitted.push({ type, payload }),
    };

    const setTool = builtInToolRegistry.getTool("checklist_set")!;
    const updateTool = builtInToolRegistry.getTool("checklist_update")!;
    const getTool = builtInToolRegistry.getTool("checklist_get")!;

    // Initially empty
    const initialGet = JSON.parse((await getTool.execute({}, ctx)).content);
    assert.equal(initialGet.found, false);

    // Set initial checklist
    const setRes = await setTool.execute(
      {
        title: "Feature Delivery",
        items: [
          { text: "Inspect codebase", status: "in_progress" },
          { text: "Implement backend API" },
          { text: "Add frontend UI" },
        ],
      },
      ctx,
    );
    assert.equal(setRes.isError, undefined);
    const setParsed = JSON.parse(setRes.content);
    assert.equal(setParsed.items.length, 3);
    assert.equal(setParsed.items[0].id, "1");
    assert.equal(setParsed.items[0].status, "in_progress");
    assert.equal(emitted.at(-1)?.type, "checklist_updated");
    assert.equal(emitted.at(-1)?.payload.checklist.items.length, 3);

    // Shorthand single-item update (mark 1 completed with note)
    const shortRes = await updateTool.execute(
      { id: "1", status: "completed", note: "Reviewed routes and db" },
      ctx,
    );
    assert.equal(shortRes.isError, undefined);
    const afterShort = getConversationChecklist(convId)!;
    assert.equal(afterShort.items[0].status, "completed");
    assert.equal(afterShort.items[0].note, "Reviewed routes and db");

    // Batch update + add
    const batchRes = await updateTool.execute(
      {
        updates: [
          { id: "2", status: "completed" },
          { id: "3", status: "in_progress" },
        ],
        add: [{ text: "Run E2E verification" }],
      },
      ctx,
    );
    assert.equal(batchRes.isError, undefined);
    const afterBatch = getConversationChecklist(convId)!;
    assert.equal(afterBatch.items.length, 4);
    assert.equal(afterBatch.items[1].status, "completed");
    assert.equal(afterBatch.items[2].status, "in_progress");
    assert.equal(afterBatch.items[3].id, "4");

    // Remove item 3
    const rmRes = await updateTool.execute({ remove: ["3"] }, ctx);
    assert.equal(rmRes.isError, undefined);
    const dbChecklist = getConversationChecklist(convId);
    assert.equal(dbChecklist?.items.length, 3);
    assert.deepEqual(
      dbChecklist?.items.map((i) => i.id),
      ["1", "2", "4"],
    );

    // Get checklist
    const getRes = JSON.parse((await getTool.execute({}, ctx)).content);
    assert.equal(getRes.found, true);
    assert.equal(getRes.items.length, 3);
    assert.ok(getRes.checklist.includes("[x]"));

    // Clear checklist
    const clearRes = await updateTool.execute({ clear: true }, ctx);
    assert.equal(clearRes.isError, undefined);
    assert.equal(getConversationChecklist(convId), null);
    assert.equal(emitted.at(-1)?.payload.checklist, null);
  });

  it("checklist_update leniently accepts 'items' array with notes and status aliases", async () => {
    const convId = "conv-checklist-lenient";
    seedConversation(convId);
    const setTool = builtInToolRegistry.getTool("checklist_set")!;
    const updateTool = builtInToolRegistry.getTool("checklist_update")!;
    const ctx = { conversationId: convId, emitEvent: () => {} };

    await setTool.execute(
      {
        title: "Suite",
        items: [
          { id: "1", text: "Step one" },
          { id: "2", text: "Step two" },
          { id: "3", text: "Step three" },
        ],
      },
      ctx,
    );

    const res = await updateTool.execute(
      {
        items: [
          { id: "1", status: "completed" },
          { id: "2", status: "completed", note: "14/14 tests pass" },
          { id: "3", status: "in_progress" },
        ],
      },
      ctx,
    );
    assert.equal(res.isError, undefined);
    const updated = getConversationChecklist(convId)!;
    assert.equal(updated.items[0].status, "completed");
    assert.equal(updated.items[1].status, "completed");
    assert.equal(updated.items[1].note, "14/14 tests pass");
    assert.equal(updated.items[2].status, "in_progress");

    // Also test alias keys (tasks + item_id + notes + done)
    const aliasRes = await updateTool.execute(
      {
        tasks: [{ item_id: "3", state: "done", notes: "All clean" }],
      },
      ctx,
    );
    assert.equal(aliasRes.isError, undefined);
    const afterAlias = getConversationChecklist(convId)!;
    assert.equal(afterAlias.items[2].status, "completed");
    assert.equal(afterAlias.items[2].note, "All clean");
  });
});

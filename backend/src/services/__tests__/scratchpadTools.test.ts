import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-scratchpad-test-"));
process.env.BLOMBRAIN_DATA_DIR = tempDataDir;

const { default: db } = await import("../../db.js");
const { builtInToolRegistry } = await import("../builtinTools/index.js");
const { getScratchpadEntries } = await import("../memory.js");

after(() => {
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch { }
});

function seedConversation(id: string) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO conversations (id, title, model, created_at, updated_at)
     VALUES (?, 'Test', 'mock:m', ?, ?)`
  ).run(id, now, now);
}

describe("Scratchpad explicit tools (set, get, update, delete)", () => {
  it("registers scratchpad_update and scratchpad_delete in builtInToolRegistry", () => {
    assert.ok(builtInToolRegistry.getTool("scratchpad_set"));
    assert.ok(builtInToolRegistry.getTool("scratchpad_get"));
    assert.ok(builtInToolRegistry.getTool("scratchpad_update"));
    assert.ok(builtInToolRegistry.getTool("scratchpad_delete"));
  });

  it("supports replace, append, and search-and-replace via scratchpad_update and emits scratchpad_updated", async () => {
    const convId = "conv-sp-update";
    seedConversation(convId);

    const emitted: Array<{ type: string; payload: any }> = [];
    const ctx = {
      conversationId: convId,
      emitEvent: (type: string, payload: any) => emitted.push({ type, payload }),
    };

    const setTool = builtInToolRegistry.getTool("scratchpad_set")!;
    const getTool = builtInToolRegistry.getTool("scratchpad_get")!;
    const updateTool = builtInToolRegistry.getTool("scratchpad_update")!;

    // Updating a nonexistent key returns an error
    const missingRes = await updateTool.execute({ key: "plan", content: "hi" }, ctx);
    assert.equal(missingRes.isError, true);

    // Create initial checklist
    await setTool.execute({ key: "plan", content: "- [ ] step 1\n- [ ] step 2" }, ctx);

    // Patch mode (check off step 1)
    const patchRes = await updateTool.execute(
      { key: "plan", old_text: "- [ ] step 1", new_text: "- [x] step 1" },
      ctx
    );
    assert.equal(patchRes.isError, undefined);
    assert.equal(JSON.parse(patchRes.content).mode, "patch");

    // Append mode
    const appendRes = await updateTool.execute({ key: "plan", append: "- [ ] step 3" }, ctx);
    assert.equal(appendRes.isError, undefined);
    assert.equal(JSON.parse(appendRes.content).mode, "append");

    const readAfterAppend = JSON.parse((await getTool.execute({ key: "plan" }, ctx)).content);
    assert.equal(readAfterAppend.content, "- [x] step 1\n- [ ] step 2\n- [ ] step 3");

    // Replace all occurrences
    const replaceAllRes = await updateTool.execute(
      { key: "plan", old_text: "- [ ]", new_text: "- [x]", replace_all: true },
      ctx
    );
    assert.equal(replaceAllRes.isError, undefined);
    const readAfterAll = JSON.parse((await getTool.execute({ key: "plan" }, ctx)).content);
    assert.equal(readAfterAll.content, "- [x] step 1\n- [x] step 2\n- [x] step 3");

    // Full content replace
    const replaceRes = await updateTool.execute({ key: "plan", content: "All steps complete" }, ctx);
    assert.equal(replaceRes.isError, undefined);
    assert.equal(JSON.parse(replaceRes.content).mode, "replace");
    assert.equal(getScratchpadEntries(convId)[0].content, "All steps complete");

    // Error when old_text is not found
    const notFoundPatch = await updateTool.execute(
      { key: "plan", old_text: "does not exist", new_text: "x" },
      ctx
    );
    assert.equal(notFoundPatch.isError, true);

    assert.ok(emitted.filter((e) => e.type === "scratchpad_updated").length >= 5);
  });

  it("supports single-key deletion and clearing all entries via scratchpad_delete", async () => {
    const convId = "conv-sp-delete";
    seedConversation(convId);

    const emitted: Array<{ type: string; payload: any }> = [];
    const ctx = {
      conversationId: convId,
      emitEvent: (type: string, payload: any) => emitted.push({ type, payload }),
    };

    const setTool = builtInToolRegistry.getTool("scratchpad_set")!;
    const deleteTool = builtInToolRegistry.getTool("scratchpad_delete")!;

    await setTool.execute({ key: "a", content: "alpha" }, ctx);
    await setTool.execute({ key: "b", content: "beta" }, ctx);
    await setTool.execute({ key: "c", content: "gamma" }, ctx);

    // Delete single key
    const delOne = await deleteTool.execute({ key: "b" }, ctx);
    assert.equal(delOne.isError, undefined);
    assert.equal(JSON.parse(delOne.content).deleted, true);
    assert.deepEqual(
      getScratchpadEntries(convId).map((e) => e.key),
      ["a", "c"]
    );

    // Deleting missing key reports not_found cleanly
    const delMissing = await deleteTool.execute({ key: "b" }, ctx);
    assert.equal(delMissing.isError, undefined);
    assert.equal(JSON.parse(delMissing.content).action, "not_found");

    // Error when neither key nor all: true is provided
    const delBad = await deleteTool.execute({}, ctx);
    assert.equal(delBad.isError, true);

    // Clear all remaining keys
    const clearRes = await deleteTool.execute({ all: true }, ctx);
    assert.equal(clearRes.isError, undefined);
    assert.deepEqual(JSON.parse(clearRes.content), { action: "cleared", deletedCount: 2 });
    assert.equal(getScratchpadEntries(convId).length, 0);
    assert.deepEqual(emitted[emitted.length - 1].payload.entries, []);
  });
});

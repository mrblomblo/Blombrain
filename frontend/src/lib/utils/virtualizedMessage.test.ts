import test from "node:test";
import assert from "node:assert/strict";
import { shouldUnmountVirtualizedMessage } from "./virtualizedMessage.ts";

test("virtualized messages unmount when streaming ends offscreen", () => {
  assert.equal(shouldUnmountVirtualizedMessage(true, false), false);
  assert.equal(shouldUnmountVirtualizedMessage(false, false), true);
  assert.equal(shouldUnmountVirtualizedMessage(false, true), false);
});

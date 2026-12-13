import test from "node:test";
import assert from "node:assert/strict";
import {
  NEW_DRAFT_KEY,
  DRAFT_STORAGE_PREFIX,
  MAX_CACHED_ATTACHMENT_AGE_MS,
  isDraftEmpty,
  resolveDraftKey,
  loadDraftsFromStorage,
  saveDraftToStorage,
  removeDraftFromStorage,
  buildAutoTitleExcerpt,
  computeActivePath,
  computeDeleteMessageGraph,
  type DraftStorageLike,
  type ChatDraft,
} from "./chatDraftHelpers.ts";
import type { ChatMessage } from "../types.ts";

function createMemoryStorage(initial: Record<string, string> = {}): DraftStorageLike {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

test("isDraftEmpty and resolveDraftKey handle empty drafts and conversation key fallbacks", () => {
  assert.equal(isDraftEmpty(undefined), true);
  assert.equal(isDraftEmpty({ text: "", attachments: [], slashTools: [] }), true);
  assert.equal(isDraftEmpty({ text: "hello", attachments: [], slashTools: [] }), false);

  assert.equal(resolveDraftKey(null), NEW_DRAFT_KEY);
  assert.equal(resolveDraftKey("conv_1"), "conv_1");
  assert.equal(resolveDraftKey("conv_1", null), NEW_DRAFT_KEY);
  assert.equal(resolveDraftKey("conv_1", "conv_2"), "conv_2");
});

test("loadDraftsFromStorage prunes expired attachments, invalid JSON, and empty drafts", () => {
  const now = 1_700_000_000_000;
  const freshAtt = {
    id: "att_fresh",
    conversationId: "c1",
    messageId: null,
    originalName: "fresh.png",
    mimeType: "image/png",
    sizeBytes: 120,
    createdAt: now - 10_000,
  };
  const expiredAtt = {
    ...freshAtt,
    id: "att_old",
    createdAt: now - MAX_CACHED_ATTACHMENT_AGE_MS - 1,
  };

  const storage = createMemoryStorage({
    unrelated_key: "keep",
    [`${DRAFT_STORAGE_PREFIX}c1`]: JSON.stringify({
      text: "working note",
      attachments: [freshAtt, expiredAtt],
      slashTools: [{ id: "t1", name: "workspace_read", kind: "builtin_tool" }, { bad: true }],
    }),
    [`${DRAFT_STORAGE_PREFIX}expired_only`]: JSON.stringify({
      text: "",
      attachments: [expiredAtt],
      slashTools: [],
    }),
    [`${DRAFT_STORAGE_PREFIX}corrupt`]: "{not-valid-json",
    [`${DRAFT_STORAGE_PREFIX}empty`]: "",
  });

  const loaded = loadDraftsFromStorage(storage, now);
  assert.deepEqual(Object.keys(loaded), ["c1"]);
  assert.equal(loaded.c1.text, "working note");
  assert.deepEqual(loaded.c1.attachments.map((a) => a.id), ["att_fresh"]);
  assert.deepEqual(loaded.c1.slashTools.map((t) => t.id), ["t1"]);

  // Pruned entries removed from storage while unrelated key remains untouched
  assert.equal(storage.getItem("unrelated_key"), "keep");
  assert.equal(storage.getItem(`${DRAFT_STORAGE_PREFIX}expired_only`), null);
  assert.equal(storage.getItem(`${DRAFT_STORAGE_PREFIX}corrupt`), null);
  assert.equal(storage.getItem(`${DRAFT_STORAGE_PREFIX}empty`), null);

  const saved: ChatDraft = { text: "saved", attachments: [], slashTools: [] };
  saveDraftToStorage("c2", saved, storage);
  assert.ok(storage.getItem(`${DRAFT_STORAGE_PREFIX}c2`)?.includes("saved"));
  removeDraftFromStorage("c2", storage);
  assert.equal(storage.getItem(`${DRAFT_STORAGE_PREFIX}c2`), null);
});

test("buildAutoTitleExcerpt truncates long messages and falls back to Attachment", () => {
  assert.equal(buildAutoTitleExcerpt(""), "Attachment");
  assert.equal(buildAutoTitleExcerpt("   "), "Attachment");
  assert.equal(buildAutoTitleExcerpt("one two three four five six seven eight nine"), "one two three four five six seven eight");
  const longWords = "supercalifragilisticexpialidocious supercalifragilisticexpialidocious";
  const excerpt = buildAutoTitleExcerpt(longWords);
  assert.equal(excerpt.length, 58);
  assert.ok(excerpt.endsWith("…"));
});

test("computeActivePath follows branchSelections and falls back to latest sibling", () => {
  const messages: ChatMessage[] = [
    { id: "u1", parentId: null, role: "user", content: "hi" },
    { id: "a1", parentId: "u1", role: "assistant", content: "reply 1" },
    { id: "a2", parentId: "u1", role: "assistant", content: "reply 2" },
    { id: "u2_on_a1", parentId: "a1", role: "user", content: "follow up on 1" },
    { id: "u2_on_a2", parentId: "a2", role: "user", content: "follow up on 2" },
  ];

  assert.deepEqual(
    computeActivePath(messages, { u1: "a1" }).map((m) => m.id),
    ["u1", "a1", "u2_on_a1"],
  );

  // Without explicit selection for u1, picks last child a2
  assert.deepEqual(
    computeActivePath(messages, {}).map((m) => m.id),
    ["u1", "a2", "u2_on_a2"],
  );
});

test("computeDeleteMessageGraph lifts continuation children on user delete and preserves branch selection", () => {
  const messages: ChatMessage[] = [
    { id: "u1", parentId: null, role: "user", content: "root prompt" },
    { id: "a1", parentId: "u1", role: "assistant", content: "root answer" },
    { id: "u2", parentId: "a1", role: "user", content: "second prompt" },
    { id: "a2_b1", parentId: "u2", role: "assistant", content: "branch 1" },
    { id: "a2_b2", parentId: "u2", role: "assistant", content: "branch 2" },
    { id: "u3", parentId: "a2_b1", role: "user", content: "follow up on b1" },
    { id: "a3", parentId: "u3", role: "assistant", content: "answer 3" },
  ];
  const branchSelections = {
    ROOT: "u1",
    u1: "a1",
    a1: "u2",
    u2: "a2_b1",
    a2_b1: "u3",
    u3: "a3",
  };
  const priorActivePath = computeActivePath(messages, branchSelections);

  const res = computeDeleteMessageGraph({
    messages,
    branchSelections,
    targetMsgId: "u2",
    priorActivePath,
  });

  assert.ok(res);
  assert.deepEqual(Array.from(res.deletedIds).sort(), ["a2_b1", "a2_b2", "u2"]);
  const liftedU3 = res.messages.find((m) => m.id === "u3");
  assert.equal(liftedU3?.parentId, "a1");
  // Active continuation survivor u3 is bound under a1
  assert.equal(res.branchSelections.a1, "u3");
  assert.equal(res.branchSelections.u2, undefined);
  assert.equal(res.branchSelections.a2_b1, undefined);
  // Input array messages were not mutated in place
  assert.equal(messages.find((m) => m.id === "u3")?.parentId, "a2_b1");
});

test("computeDeleteMessageGraph removes entire subtree when deleting an assistant message", () => {
  const messages: ChatMessage[] = [
    { id: "u1", parentId: null, role: "user", content: "hi" },
    { id: "a1", parentId: "u1", role: "assistant", content: "old branch" },
    { id: "u2", parentId: "a1", role: "user", content: "child prompt" },
    { id: "a2", parentId: "u2", role: "assistant", content: "child answer" },
    { id: "a1_alt", parentId: "u1", role: "assistant", content: "surviving branch" },
  ];
  const branchSelections = {
    ROOT: "u1",
    u1: "a1",
    a1: "u2",
    u2: "a2",
  };
  const priorActivePath = computeActivePath(messages, branchSelections);

  const res = computeDeleteMessageGraph({
    messages,
    branchSelections,
    targetMsgId: "a1",
    priorActivePath,
  });

  assert.ok(res);
  assert.deepEqual(Array.from(res.deletedIds).sort(), ["a1", "a2", "u2"]);
  assert.deepEqual(res.messages.map((m) => m.id), ["u1", "a1_alt"]);
  assert.deepEqual(res.branchSelections, { ROOT: "u1" });
});

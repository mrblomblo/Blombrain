import test from "node:test";
import assert from "node:assert/strict";
import {
  backendProcessLabel,
  sanitizeExportBaseName,
  filterSidebarConversations,
  groupConversationsByFolder,
} from "./sidebarHelpers.ts";
import type { BackendInfo, ConversationSummary } from "../types.ts";

function makeBackend(process: BackendInfo["process"]): BackendInfo {
  return {
    id: "local",
    name: "Local",
    prefix: "local",
    baseUrl: "http://127.0.0.1:8080",
    hasApiKey: false,
    status: "online",
    isEnabled: true,
    launchCommand: "llama-server",
    stopCommand: null,
    launchCwd: null,
    process,
  };
}

function makeConv(
  id: string,
  title: string,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id,
    title,
    model: "local:test",
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

test("backendProcessLabel formats all process states accurately", () => {
  assert.equal(backendProcessLabel(makeBackend(null)), "stopped");
  assert.equal(
    backendProcessLabel(
      makeBackend({ state: "stopped", pid: null, startedAt: null, exitCode: null, signal: null, error: null }),
    ),
    "stopped",
  );
  assert.equal(
    backendProcessLabel(
      makeBackend({ state: "running", pid: 4321, startedAt: 100, exitCode: null, signal: null, error: null }),
    ),
    "running (4321)",
  );
  assert.equal(
    backendProcessLabel(
      makeBackend({ state: "running", pid: null, startedAt: 100, exitCode: null, signal: null, error: null }),
    ),
    "running",
  );
  assert.equal(
    backendProcessLabel(
      makeBackend({ state: "stopping", pid: 4321, startedAt: 100, exitCode: null, signal: null, error: null }),
    ),
    "stopping...",
  );
  assert.equal(
    backendProcessLabel(
      makeBackend({ state: "failed", pid: null, startedAt: 100, exitCode: 1, signal: null, error: "boom" }),
    ),
    "failed",
  );
  assert.equal(
    backendProcessLabel(
      makeBackend({ state: "exited", pid: null, startedAt: 100, exitCode: 0, signal: null, error: null }),
    ),
    "exited (0)",
  );
  assert.equal(
    backendProcessLabel(
      makeBackend({ state: "exited", pid: null, startedAt: 100, exitCode: null, signal: "SIGTERM", error: null }),
    ),
    "exited (SIGTERM)",
  );
  assert.equal(
    backendProcessLabel(
      makeBackend({ state: "exited", pid: null, startedAt: 100, exitCode: null, signal: null, error: null }),
    ),
    "exited",
  );
});

test("sanitizeExportBaseName cleans unsafe characters and falls back to conversation", () => {
  assert.equal(sanitizeExportBaseName("Project Plan: Q4!"), "Project-Plan-Q4");
  assert.equal(sanitizeExportBaseName("  my_notes.v2-final  "), "my_notes.v2-final");
  assert.equal(sanitizeExportBaseName("---!!!---"), "conversation");
  assert.equal(sanitizeExportBaseName(""), "conversation");
  assert.equal(sanitizeExportBaseName("   "), "conversation");
  assert.equal(sanitizeExportBaseName(null), "conversation");
  assert.equal(sanitizeExportBaseName(undefined), "conversation");
});

test("filterSidebarConversations filters by archive status, title query, and search hit IDs", () => {
  const convs: ConversationSummary[] = [
    makeConv("c1", "Active Alpha", { isArchived: false }),
    makeConv("c2", "Active Beta", { isArchived: false }),
    makeConv("c3", "Archived Gamma", { isArchived: true }),
    makeConv("c4", "No Flag Default"),
  ];

  assert.deepEqual(
    filterSidebarConversations(convs, false, "").map((c) => c.id),
    ["c1", "c2", "c4"],
  );
  assert.deepEqual(
    filterSidebarConversations(convs, true, "   ").map((c) => c.id),
    ["c3"],
  );

  // Case-insensitive title match + search hit match, without matching archived conversations
  const hits = [
    { conversationId: "c2" },
    { conversationId: "c3" },
  ];
  assert.deepEqual(
    filterSidebarConversations(convs, false, "  ALPHA ", hits).map((c) => c.id),
    ["c1", "c2"],
  );
  assert.deepEqual(
    filterSidebarConversations(convs, true, "gamma", hits).map((c) => c.id),
    ["c3"],
  );
});

test("groupConversationsByFolder separates folder chats from root chats only when not archived", () => {
  const convs: ConversationSummary[] = [
    makeConv("c1", "Root One", { folderId: null }),
    makeConv("c2", "Folder A Chat 1", { folderId: "f-a" }),
    makeConv("c3", "Folder A Chat 2", { folderId: "f-a" }),
    makeConv("c4", "Folder B Chat", { folderId: "f-b" }),
    makeConv("c5", "Root Two"),
  ];

  const activeGrouped = groupConversationsByFolder(convs, false);
  assert.deepEqual(
    activeGrouped.rootConversations.map((c) => c.id),
    ["c1", "c5"],
  );
  assert.deepEqual(
    activeGrouped.folderConversationsMap.get("f-a")?.map((c) => c.id),
    ["c2", "c3"],
  );
  assert.deepEqual(
    activeGrouped.folderConversationsMap.get("f-b")?.map((c) => c.id),
    ["c4"],
  );

  const archivedGrouped = groupConversationsByFolder(convs, true);
  assert.equal(archivedGrouped.folderConversationsMap.size, 0);
  assert.deepEqual(
    archivedGrouped.rootConversations.map((c) => c.id),
    ["c1", "c2", "c3", "c4", "c5"],
  );
});

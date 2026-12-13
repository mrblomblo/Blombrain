import type {
  BackendInfo,
  ChatHistorySearchHit,
  ConversationSummary,
} from "../types.js";

export function backendProcessLabel(b: BackendInfo): string {
  const p = b.process;
  if (!p) return "stopped";
  if (p.state === "running") return p.pid ? `running (${p.pid})` : "running";
  if (p.state === "stopping") return "stopping...";
  if (p.state === "failed") return "failed";
  if (p.state === "exited") {
    return p.exitCode !== null
      ? `exited (${p.exitCode})`
      : p.signal
        ? `exited (${p.signal})`
        : "exited";
  }
  return "stopped";
}

export function sanitizeExportBaseName(title: string | null | undefined): string {
  return (
    (title || "conversation")
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "conversation"
  );
}

export function filterSidebarConversations(
  conversations: readonly ConversationSummary[],
  showArchived: boolean,
  searchQuery: string,
  searchHits: readonly Pick<ChatHistorySearchHit, "conversationId">[] = [],
): ConversationSummary[] {
  const list = conversations.filter((c) =>
    showArchived ? Boolean(c.isArchived) : !c.isArchived,
  );
  const q = searchQuery.trim().toLowerCase();
  if (!q) return list;
  const hitConvIds = new Set(searchHits.map((h) => h.conversationId));
  return list.filter(
    (c) => c.title.toLowerCase().includes(q) || hitConvIds.has(c.id),
  );
}

export function groupConversationsByFolder(
  conversations: readonly ConversationSummary[],
  showArchived: boolean,
): {
  folderConversationsMap: Map<string, ConversationSummary[]>;
  rootConversations: ConversationSummary[];
} {
  const folderConversationsMap = new Map<string, ConversationSummary[]>();
  const rootConversations: ConversationSummary[] = [];

  for (const c of conversations) {
    if (!showArchived && c.folderId) {
      const arr = folderConversationsMap.get(c.folderId);
      if (arr) arr.push(c);
      else folderConversationsMap.set(c.folderId, [c]);
    } else {
      rootConversations.push(c);
    }
  }

  return { folderConversationsMap, rootConversations };
}

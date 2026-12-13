import type { AttachmentOut, ChatMessage, SlashToolSelection } from "../types.js";

export interface ChatDraft {
  text: string;
  attachments: AttachmentOut[];
  slashTools: SlashToolSelection[];
}

export interface DraftStorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const NEW_DRAFT_KEY = "__new__";
export const DRAFT_STORAGE_PREFIX = "blombrain_draft_";
export const MAX_CACHED_ATTACHMENT_AGE_MS = 23 * 60 * 60 * 1000;

export function isDraftEmpty(draft: ChatDraft | undefined): boolean {
  if (!draft) return true;
  return (
    draft.text.length === 0 &&
    draft.attachments.length === 0 &&
    draft.slashTools.length === 0
  );
}

export function resolveDraftKey(
  activeConversationId: string | null,
  convId?: string | null,
): string {
  return convId === undefined ? (activeConversationId ?? NEW_DRAFT_KEY) : (convId ?? NEW_DRAFT_KEY);
}

export function loadDraftsFromStorage(
  storage: DraftStorageLike | null | undefined =
    typeof localStorage !== "undefined" ? localStorage : undefined,
  nowMs: number = Date.now(),
): Record<string, ChatDraft> {
  if (!storage) return {};
  try {
    const loaded: Record<string, ChatDraft> = {};
    const keysToRemove: string[] = [];

    for (let i = 0; i < storage.length; i++) {
      const storageKey = storage.key(i);
      if (!storageKey || !storageKey.startsWith(DRAFT_STORAGE_PREFIX)) continue;
      const draftKey = storageKey.slice(DRAFT_STORAGE_PREFIX.length);
      if (!draftKey) continue;

      try {
        const raw = storage.getItem(storageKey);
        if (!raw) {
          keysToRemove.push(storageKey);
          continue;
        }
        const parsed = JSON.parse(raw) as Partial<ChatDraft>;
        const text = typeof parsed.text === "string" ? parsed.text : "";
        const attachments = Array.isArray(parsed.attachments)
          ? parsed.attachments.filter(
              (att): att is AttachmentOut =>
                Boolean(att && typeof att.id === "string" && typeof att.createdAt === "number") &&
                nowMs - att.createdAt < MAX_CACHED_ATTACHMENT_AGE_MS,
            )
          : [];
        const slashTools = Array.isArray(parsed.slashTools)
          ? parsed.slashTools.filter(
              (t): t is SlashToolSelection =>
                Boolean(
                  t &&
                    typeof t.id === "string" &&
                    typeof t.name === "string" &&
                    typeof t.kind === "string",
                ),
            )
          : [];

        const draft: ChatDraft = { text, attachments, slashTools };
        if (isDraftEmpty(draft)) {
          keysToRemove.push(storageKey);
        } else {
          loaded[draftKey] = draft;
        }
      } catch {
        keysToRemove.push(storageKey);
      }
    }

    for (const k of keysToRemove) {
      try {
        storage.removeItem(k);
      } catch {}
    }

    return loaded;
  } catch {
    return {};
  }
}

export function saveDraftToStorage(
  key: string,
  draft: ChatDraft,
  storage: DraftStorageLike | null | undefined =
    typeof localStorage !== "undefined" ? localStorage : undefined,
): void {
  if (!storage) return;
  try {
    storage.setItem(`${DRAFT_STORAGE_PREFIX}${key}`, JSON.stringify(draft));
  } catch {}
}

export function removeDraftFromStorage(
  key: string,
  storage: DraftStorageLike | null | undefined =
    typeof localStorage !== "undefined" ? localStorage : undefined,
): void {
  if (!storage) return;
  try {
    storage.removeItem(`${DRAFT_STORAGE_PREFIX}${key}`);
  } catch {}
}

export function buildAutoTitleExcerpt(text: string): string {
  const words = text.trim().split(/\s+/);
  let excerpt = words.slice(0, 8).join(" ");
  if (excerpt.length > 60) excerpt = excerpt.slice(0, 57) + "…";
  if (!excerpt) excerpt = "Attachment";
  return excerpt;
}

export function computeActivePath(
  messages: ChatMessage[],
  branchSelections: Record<string, string>,
): ChatMessage[] {
  if (messages.length === 0) return [];
  const result: ChatMessage[] = [];
  let currentParent: string | null = null;
  let safetyCounter = 0;

  while (safetyCounter < 1000) {
    safetyCounter++;
    const children = messages.filter((m) => (m.parentId ?? null) === currentParent);
    if (children.length === 0) break;

    const pKey: string = currentParent ?? "ROOT";
    const selectedId: string | undefined = branchSelections[pKey];

    let selectedChild: ChatMessage | undefined = children.find((c) => c.id === selectedId);
    if (!selectedChild) {
      selectedChild = children[children.length - 1];
    }

    result.push(selectedChild);
    currentParent = selectedChild.id;
  }
  return result;
}

export function computeDeleteMessageGraph(params: {
  messages: ChatMessage[];
  branchSelections: Record<string, string>;
  targetMsgId: string;
  priorActivePath: ChatMessage[];
}): {
  messages: ChatMessage[];
  branchSelections: Record<string, string>;
  deletedIds: Set<string>;
} | null {
  const { messages, branchSelections, targetMsgId, priorActivePath } = params;
  const target = messages.find((m) => m.id === targetMsgId);
  if (!target) return null;

  const targetIdxInPath = priorActivePath.findIndex((m) => m.id === targetMsgId);
  let activeContinuationSurvivorId: string | undefined;
  if (target.role === "user" && targetIdxInPath !== -1) {
    const nextInPath = priorActivePath[targetIdxInPath + 1];
    if (nextInPath?.role === "assistant") {
      activeContinuationSurvivorId = priorActivePath[targetIdxInPath + 2]?.id;
    } else if (nextInPath) {
      activeContinuationSurvivorId = nextInPath.id;
    }
  }

  const deletedIds = new Set<string>();
  const parentOverrides = new Map<string, string | null>();

  if (target.role === "user") {
    const newParentId = target.parentId ?? null;
    const childAssts = messages.filter(
      (m) => m.parentId === targetMsgId && m.role === "assistant",
    );

    deletedIds.add(targetMsgId);

    if (childAssts.length > 0) {
      for (const asst of childAssts) {
        for (const m of messages) {
          if (m.parentId === asst.id) {
            parentOverrides.set(m.id, newParentId);
          }
        }
        deletedIds.add(asst.id);
      }
    } else {
      for (const m of messages) {
        if (m.parentId === targetMsgId) {
          parentOverrides.set(m.id, newParentId);
        }
      }
    }
  } else {
    deletedIds.add(targetMsgId);
    const queue = [targetMsgId];
    while (queue.length > 0) {
      const parentId = queue.shift()!;
      for (const m of messages) {
        if (m.parentId === parentId && !deletedIds.has(m.id)) {
          deletedIds.add(m.id);
          queue.push(m.id);
        }
      }
    }
  }

  const nextMessages = messages
    .filter((m) => !deletedIds.has(m.id))
    .map((m) =>
      parentOverrides.has(m.id) ? { ...m, parentId: parentOverrides.get(m.id)! } : m,
    );

  const updatedSelections: Record<string, string> = {};
  for (const [pKey, childId] of Object.entries(branchSelections)) {
    if (!deletedIds.has(childId) && !deletedIds.has(pKey)) {
      updatedSelections[pKey] = childId;
    }
  }

  if (
    target.role === "user" &&
    activeContinuationSurvivorId &&
    !deletedIds.has(activeContinuationSurvivorId)
  ) {
    const pKey = target.parentId ?? "ROOT";
    updatedSelections[pKey] = activeContinuationSurvivorId;
  }

  return {
    messages: nextMessages,
    branchSelections: updatedSelections,
    deletedIds,
  };
}

import db from "../db.js";

export type ChecklistItemStatus = "pending" | "in_progress" | "completed" | "skipped";

export interface ChecklistItem {
  id: string;
  text: string;
  status: ChecklistItemStatus;
  note?: string;
}

export interface ConversationChecklist {
  conversationId: string;
  title: string;
  items: ChecklistItem[];
  updatedAt: number;
}

interface ChecklistRow {
  conversation_id: string;
  title: string;
  items_json: string;
  updated_at: number;
}

const VALID_STATUSES = new Set<ChecklistItemStatus>([
  "pending",
  "in_progress",
  "completed",
  "skipped",
]);

export function normalizeChecklistStatus(raw: unknown): ChecklistItemStatus {
  const s = String(raw ?? "pending").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (
    s === "done" ||
    s === "complete" ||
    s === "finished" ||
    s === "checked" ||
    s === "pass" ||
    s === "passed" ||
    s === "ok" ||
    s === "resolved"
  ) {
    return "completed";
  }
  if (
    s === "active" ||
    s === "working" ||
    s === "running" ||
    s === "started" ||
    s === "inprogress" ||
    s === "doing" ||
    s === "wip"
  ) {
    return "in_progress";
  }
  if (s === "todo" || s === "open" || s === "not_started" || s === "queued" || s === "waiting") {
    return "pending";
  }
  if (
    s === "skip" ||
    s === "cancelled" ||
    s === "canceled" ||
    s === "na" ||
    s === "n/a" ||
    s === "omitted" ||
    s === "ignored"
  ) {
    return "skipped";
  }
  return VALID_STATUSES.has(s as ChecklistItemStatus) ? (s as ChecklistItemStatus) : "pending";
}

function parseItemsJson(raw: string): ChecklistItem[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((it) => it && typeof it === "object" && typeof it.text === "string" && it.text.trim())
      .map((it, idx) => ({
        id: typeof it.id === "string" && it.id.trim() ? it.id.trim() : String(idx + 1),
        text: String(it.text).trim(),
        status: normalizeChecklistStatus(it.status),
        ...(typeof it.note === "string" && it.note.trim() ? { note: it.note.trim() } : {}),
      }));
  } catch {
    return [];
  }
}

function allocateNextId(existingIds: Set<string>, preferred?: string): string {
  const clean = typeof preferred === "string" ? preferred.trim() : "";
  if (clean && !existingIds.has(clean)) {
    existingIds.add(clean);
    return clean;
  }
  let n = 1;
  while (existingIds.has(String(n))) n++;
  const next = String(n);
  existingIds.add(next);
  return next;
}

export function normalizeIncomingItems(
  rawItems: unknown[],
  existingIds: Set<string> = new Set()
): ChecklistItem[] {
  const out: ChecklistItem[] = [];
  for (const raw of rawItems) {
    if (typeof raw === "string") {
      const text = raw.trim();
      if (!text) continue;
      out.push({
        id: allocateNextId(existingIds),
        text,
        status: "pending",
      });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const text = String(obj.text ?? obj.label ?? obj.title ?? obj.description ?? obj.content ?? "").trim();
    if (!text) continue;
    const rawId = obj.id ?? obj.item_id ?? obj.itemId ?? obj.step_id ?? obj.stepId;
    const id = allocateNextId(existingIds, typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : undefined);
    const status = normalizeChecklistStatus(obj.status ?? obj.state);
    const rawNote = obj.note ?? obj.notes ?? obj.comment ?? obj.details ?? obj.summary;
    const note = typeof rawNote === "string" && rawNote.trim() ? rawNote.trim() : undefined;
    out.push({ id, text, status, ...(note ? { note } : {}) });
  }
  return out;
}

export function getConversationChecklist(conversationId: string): ConversationChecklist | null {
  const row = db
    .prepare<[string], ChecklistRow>(
      "SELECT conversation_id, title, items_json, updated_at FROM conversation_checklists WHERE conversation_id = ?"
    )
    .get(conversationId);
  if (!row) return null;
  return {
    conversationId: row.conversation_id,
    title: row.title || "Task Checklist",
    items: parseItemsJson(row.items_json),
    updatedAt: row.updated_at,
  };
}

export function setConversationChecklist(
  conversationId: string,
  title: string,
  rawItems: unknown[]
): ConversationChecklist {
  const cleanTitle = (title || "").trim() || "Task Checklist";
  const items = normalizeIncomingItems(rawItems);
  const now = Date.now();
  db.prepare(
    `INSERT INTO conversation_checklists (conversation_id, title, items_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET
       title = excluded.title,
       items_json = excluded.items_json,
       updated_at = excluded.updated_at`
  ).run(conversationId, cleanTitle, JSON.stringify(items), now);

  return {
    conversationId,
    title: cleanTitle,
    items,
    updatedAt: now,
  };
}

export function updateConversationChecklist(
  conversationId: string,
  opts: {
    title?: string;
    updates?: Array<{ id: string; status?: unknown; text?: string; note?: string | null }>;
    add?: unknown[];
    remove?: string[];
  }
): { checklist: ConversationChecklist; updatedIds: string[]; missingIds: string[] } | { error: string } {
  const existing = getConversationChecklist(conversationId);
  if (!existing) {
    // Be lenient: if the model called checklist_update with full items (having text), create it automatically.
    const seedItems: unknown[] = [];
    if (Array.isArray(opts.updates)) {
      for (const u of opts.updates) {
        if (typeof u.text === "string" && u.text.trim()) {
          seedItems.push(u);
        }
      }
    }
    if (Array.isArray(opts.add)) {
      seedItems.push(...opts.add);
    }
    if (seedItems.length > 0) {
      const created = setConversationChecklist(conversationId, opts.title || "Task Checklist", seedItems);
      return {
        checklist: created,
        updatedIds: created.items.map((it) => it.id),
        missingIds: [],
      };
    }
    return {
      error: "No checklist exists for this conversation yet. Create one first with checklist_set.",
    };
  }

  let items = existing.items.map((it) => ({ ...it }));
  const updatedIds: string[] = [];
  const missingIds: string[] = [];

  if (Array.isArray(opts.remove) && opts.remove.length > 0) {
    const removeSet = new Set(opts.remove.map((r) => String(r).trim()).filter(Boolean));
    items = items.filter((it) => !removeSet.has(it.id));
  }

  if (Array.isArray(opts.updates)) {
    for (const u of opts.updates) {
      const targetId = String(u.id ?? "").trim();
      if (!targetId) continue;
      const item = items.find((it) => it.id === targetId);
      if (!item) {
        // If the missing update includes text, append it as a new item rather than dropping it.
        if (typeof u.text === "string" && u.text.trim()) {
          const usedIds = new Set(items.map((it) => it.id));
          const [added] = normalizeIncomingItems([u], usedIds);
          if (added) {
            items.push(added);
            updatedIds.push(added.id);
            continue;
          }
        }
        missingIds.push(targetId);
        continue;
      }
      if (u.status !== undefined) {
        item.status = normalizeChecklistStatus(u.status);
      }
      if (typeof u.text === "string" && u.text.trim()) {
        item.text = u.text.trim();
      }
      if (u.note === null || u.note === "") {
        delete item.note;
      } else if (typeof u.note === "string" && u.note.trim()) {
        item.note = u.note.trim();
      }
      updatedIds.push(item.id);
    }
  }

  if (Array.isArray(opts.add) && opts.add.length > 0) {
    const usedIds = new Set(items.map((it) => it.id));
    const added = normalizeIncomingItems(opts.add, usedIds);
    items.push(...added);
  }

  const nextTitle =
    typeof opts.title === "string" && opts.title.trim() ? opts.title.trim() : existing.title;
  const now = Date.now();
  db.prepare(
    `UPDATE conversation_checklists
     SET title = ?, items_json = ?, updated_at = ?
     WHERE conversation_id = ?`
  ).run(nextTitle, JSON.stringify(items), now, conversationId);

  return {
    checklist: {
      conversationId,
      title: nextTitle,
      items,
      updatedAt: now,
    },
    updatedIds,
    missingIds,
  };
}

export function deleteConversationChecklist(conversationId: string): boolean {
  const res = db
    .prepare("DELETE FROM conversation_checklists WHERE conversation_id = ?")
    .run(conversationId);
  return res.changes > 0;
}

export function summarizeChecklistProgress(checklist: ConversationChecklist): {
  total: number;
  completed: number;
  inProgress: number;
  skipped: number;
  pending: number;
  label: string;
} {
  let completed = 0;
  let inProgress = 0;
  let skipped = 0;
  let pending = 0;
  for (const item of checklist.items) {
    if (item.status === "completed") completed++;
    else if (item.status === "in_progress") inProgress++;
    else if (item.status === "skipped") skipped++;
    else pending++;
  }
  const total = checklist.items.length;
  const label = `${completed}/${total} completed`;
  return { total, completed, inProgress, skipped, pending, label };
}

export function formatChecklistMarkdown(checklist: ConversationChecklist): string {
  const progress = summarizeChecklistProgress(checklist);
  const lines: string[] = [`${checklist.title} (${progress.label}):`];
  for (const item of checklist.items) {
    const box =
      item.status === "completed"
        ? "[x]"
        : item.status === "in_progress"
          ? "[/]"
          : item.status === "skipped"
            ? "[-]"
            : "[ ]";
    const suffix = item.note ? ` (${item.note})` : "";
    lines.push(`${box} ${item.id}. ${item.text}${suffix}`);
  }
  return lines.join("\n");
}

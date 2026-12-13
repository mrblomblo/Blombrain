export type ToastVariant = "info" | "success" | "warning" | "error";

export interface ToastItem {
  id: string;
  message: string;
  variant: ToastVariant;
}

const MAX_TOASTS = 5;
const DEFAULT_DURATIONS: Record<ToastVariant, number> = {
  info: 4000,
  success: 4000,
  warning: 6000,
  error: 6000,
};

interface InternalToastEntry {
  item: ToastItem;
  durationMs: number;
  remainingMs: number;
  startedAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  paused: boolean;
}

let seq = 0;

function generateToastId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  seq += 1;
  return `toast-${Date.now()}-${seq}`;
}

class ToastStore {
  private entries = $state<InternalToastEntry[]>([]);

  get items(): ToastItem[] {
    return this.entries.map((entry) => entry.item);
  }

  private clearTimer(entry: InternalToastEntry) {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private scheduleTimer(entry: InternalToastEntry) {
    this.clearTimer(entry);
    if (entry.paused || !Number.isFinite(entry.remainingMs) || entry.remainingMs <= 0) {
      return;
    }
    entry.startedAt = Date.now();
    entry.timer = setTimeout(() => {
      this.dismiss(entry.item.id);
    }, entry.remainingMs);
  }

  show(
    message: string,
    variant: ToastVariant = "info",
    durationMs?: number,
  ): string {
    const text = String(message ?? "").trim();
    if (!text) return "";

    const effectiveDuration =
      durationMs === undefined ? DEFAULT_DURATIONS[variant] : durationMs;
    const id = generateToastId();

    while (this.entries.length >= MAX_TOASTS) {
      const oldest = this.entries[0];
      if (!oldest) break;
      this.clearTimer(oldest);
      this.entries = this.entries.slice(1);
    }

    const entry: InternalToastEntry = {
      item: { id, message: text, variant },
      durationMs: effectiveDuration,
      remainingMs: effectiveDuration,
      startedAt: null,
      timer: null,
      paused: false,
    };

    this.entries = [...this.entries, entry];
    if (effectiveDuration > 0 && Number.isFinite(effectiveDuration)) {
      this.scheduleTimer(entry);
    }

    return id;
  }

  info(msg: string, durationMs?: number): string {
    return this.show(msg, "info", durationMs);
  }

  success(msg: string, durationMs?: number): string {
    return this.show(msg, "success", durationMs);
  }

  warning(msg: string, durationMs?: number): string {
    return this.show(msg, "warning", durationMs);
  }

  error(msg: string, durationMs?: number): string {
    return this.show(msg, "error", durationMs);
  }

  pause(id: string): void {
    const entry = this.entries.find((e) => e.item.id === id);
    if (!entry || entry.paused) return;
    entry.paused = true;
    if (entry.startedAt !== null) {
      const elapsed = Date.now() - entry.startedAt;
      entry.remainingMs = Math.max(0, entry.remainingMs - elapsed);
      entry.startedAt = null;
    }
    this.clearTimer(entry);
  }

  resume(id: string): void {
    const entry = this.entries.find((e) => e.item.id === id);
    if (!entry || !entry.paused) return;
    entry.paused = false;
    if (entry.durationMs > 0 && Number.isFinite(entry.durationMs)) {
      if (entry.remainingMs <= 0) {
        entry.remainingMs = 1000;
      }
      this.scheduleTimer(entry);
    }
  }

  dismiss(id: string): void {
    const idx = this.entries.findIndex((e) => e.item.id === id);
    if (idx === -1) return;
    this.clearTimer(this.entries[idx]);
    this.entries = [
      ...this.entries.slice(0, idx),
      ...this.entries.slice(idx + 1),
    ];
  }
}

export const toastStore = new ToastStore();

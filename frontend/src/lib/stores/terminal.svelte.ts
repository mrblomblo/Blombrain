import {
  clearTerminalSession,
  createTerminalSession,
  deleteTerminalSession,
  listTerminalSessions,
} from "../api";
import type { TerminalMode, TerminalSessionInfo } from "../types";

const HEIGHT_STORAGE_KEY = "blombrain_terminal_height_px";
const DEFAULT_HEIGHT_PX = 260;
const MIN_HEIGHT_PX = 160;
const MAX_HEIGHT_PX = 900;

function getMaxHeightPx(): number {
  if (typeof window === "undefined") return 650;
  return Math.max(
    MIN_HEIGHT_PX,
    Math.min(MAX_HEIGHT_PX, Math.floor(window.innerHeight * 0.7)),
  );
}

function clampHeightPx(px: number): number {
  return Math.max(MIN_HEIGHT_PX, Math.min(getMaxHeightPx(), Math.round(px)));
}

function loadSavedHeight(): number {
  if (typeof window === "undefined") return DEFAULT_HEIGHT_PX;
  try {
    const raw = window.localStorage.getItem(HEIGHT_STORAGE_KEY);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed >= MIN_HEIGHT_PX && parsed <= MAX_HEIGHT_PX) {
      return clampHeightPx(parsed);
    }
  } catch { }
  return clampHeightPx(DEFAULT_HEIGHT_PX);
}

class TerminalStore {
  isOpen = $state(false);
  heightPx = $state(loadSavedHeight());
  tabsByWorkspace = $state<Record<string, TerminalSessionInfo[]>>({});
  activeTabIdByWorkspace = $state<Record<string, string | null>>({});
  isCreating = $state(false);
  errorMessage = $state<string | null>(null);

  constructor() {
    if (typeof window !== "undefined") {
      window.addEventListener("resize", () => {
        this.heightPx = clampHeightPx(this.heightPx);
      });
    }
  }

  getWorkspaceKey(workspacePath?: string | null): string {
    const trimmed = workspacePath?.trim().replace(/\/+$/, "");
    return trimmed ? trimmed : "__home__";
  }

  getTabs(workspaceKey: string): TerminalSessionInfo[] {
    return this.tabsByWorkspace[workspaceKey] ?? [];
  }

  getActiveTabId(workspaceKey: string): string | null {
    const tabs = this.getTabs(workspaceKey);
    const saved = this.activeTabIdByWorkspace[workspaceKey];
    if (saved && tabs.some((t) => t.id === saved)) return saved;
    return tabs[0]?.id ?? null;
  }

  getAllSessions(): TerminalSessionInfo[] {
    return Object.values(this.tabsByWorkspace).flat();
  }

  setHeight(nextPx: number) {
    const clamped = clampHeightPx(nextPx);
    this.heightPx = clamped;
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(HEIGHT_STORAGE_KEY, String(clamped));
      } catch { }
    }
  }

  async syncWorkspaceSessions(workspacePath?: string | null) {
    const wsKey = this.getWorkspaceKey(workspacePath);
    try {
      const res = await listTerminalSessions(wsKey);
      const sessions = res.sessions ?? [];
      this.tabsByWorkspace = {
        ...this.tabsByWorkspace,
        [wsKey]: sessions,
      };
      if (sessions.length > 0 && !this.getActiveTabId(wsKey)) {
        this.activeTabIdByWorkspace = {
          ...this.activeTabIdByWorkspace,
          [wsKey]: sessions[0].id,
        };
      }
    } catch { }
  }

  async ensureOpen(workspacePath?: string | null, opts?: { readOnly?: boolean; allowNetwork?: boolean }) {
    this.heightPx = clampHeightPx(this.heightPx);
    this.isOpen = true;
    this.errorMessage = null;
    const wsKey = this.getWorkspaceKey(workspacePath);
    if (this.getTabs(wsKey).length === 0) {
      await this.syncWorkspaceSessions(workspacePath);
    }
    if (this.getTabs(wsKey).length === 0) {
      const defaultMode: TerminalMode = wsKey !== "__home__" ? "sandbox" : "host";
      await this.createTab(defaultMode, workspacePath, opts);
    }
  }

  async toggle(workspacePath?: string | null, opts?: { readOnly?: boolean; allowNetwork?: boolean }) {
    if (this.isOpen) {
      this.isOpen = false;
      return;
    }
    await this.ensureOpen(workspacePath, opts);
  }

  closePanel() {
    this.isOpen = false;
  }

  selectTab(workspaceKey: string, id: string) {
    this.activeTabIdByWorkspace = {
      ...this.activeTabIdByWorkspace,
      [workspaceKey]: id,
    };
  }

  async createTab(
    mode: TerminalMode,
    workspacePath?: string | null,
    opts?: { readOnly?: boolean; allowNetwork?: boolean; cols?: number; rows?: number },
  ): Promise<TerminalSessionInfo | null> {
    if (this.isCreating) return null;
    this.isCreating = true;
    this.errorMessage = null;
    try {
      const session = await createTerminalSession({
        workspacePath: workspacePath ?? null,
        mode,
        readOnly: opts?.readOnly,
        allowNetwork: opts?.allowNetwork,
        cols: opts?.cols ?? 100,
        rows: opts?.rows ?? 20,
      });
      const wsKey = session.workspaceKey;
      const existing = this.getTabs(wsKey);
      this.tabsByWorkspace = {
        ...this.tabsByWorkspace,
        [wsKey]: [...existing, session],
      };
      this.activeTabIdByWorkspace = {
        ...this.activeTabIdByWorkspace,
        [wsKey]: session.id,
      };
      return session;
    } catch (err: any) {
      this.errorMessage = err?.message || "Failed to start terminal session.";
      return null;
    } finally {
      this.isCreating = false;
    }
  }

  async closeTab(workspaceKey: string, id: string) {
    try {
      await deleteTerminalSession(id);
    } catch { }
    const remaining = this.getTabs(workspaceKey).filter((t) => t.id !== id);
    this.tabsByWorkspace = {
      ...this.tabsByWorkspace,
      [workspaceKey]: remaining,
    };
    if (this.activeTabIdByWorkspace[workspaceKey] === id) {
      this.activeTabIdByWorkspace = {
        ...this.activeTabIdByWorkspace,
        [workspaceKey]: remaining[remaining.length - 1]?.id ?? null,
      };
    }
  }

  async restartTab(
    workspaceKey: string,
    id: string,
    workspacePath?: string | null,
    opts?: { readOnly?: boolean; allowNetwork?: boolean },
  ) {
    const existing = this.getTabs(workspaceKey).find((t) => t.id === id);
    const mode: TerminalMode = existing?.mode ?? "host";
    await this.closeTab(workspaceKey, id);
    await this.createTab(mode, workspacePath, opts);
  }

  async clearTab(id: string) {
    try {
      await clearTerminalSession(id);
    } catch { }
  }

  markExited(workspaceKey: string, id: string, exitCode: number | null) {
    const tabs = this.getTabs(workspaceKey);
    let changed = false;
    const next = tabs.map((t) => {
      if (t.id === id) {
        changed = true;
        return { ...t, alive: false, exitCode };
      }
      return t;
    });
    if (changed) {
      this.tabsByWorkspace = {
        ...this.tabsByWorkspace,
        [workspaceKey]: next,
      };
    }
  }
}

export const terminalStore = new TerminalStore();

<script lang="ts">
  import {
    Terminal,
    Shield,
    Plus,
    X,
    RotateCw,
    Trash2,
    ChevronDown,
    Folder,
  } from "@lucide/svelte";
  import { chatStore } from "../stores/chat.svelte";
  import { settingsStore } from "../stores/settings.svelte";
  import { terminalStore } from "../stores/terminal.svelte";
  import TerminalInstance from "./TerminalInstance.svelte";

  let isResizing = $state(false);
  let dragStartY = 0;
  let dragStartHeight = 0;
  let instanceRefs = $state<Record<string, any>>({});

  let workspacePath = $derived(chatStore.effectiveWorkspacePath);
  let workspaceKey = $derived(terminalStore.getWorkspaceKey(workspacePath));
  let workspaceLabel = $derived.by(() => {
    if (!workspacePath) return "Home";
    const parts = workspacePath.replace(/\/+$/, "").split("/");
    return parts[parts.length - 1] || workspacePath;
  });

  let activeWorkspaceTabs = $derived(terminalStore.getTabs(workspaceKey));
  let activeTabId = $derived(terminalStore.getActiveTabId(workspaceKey));
  let allSessions = $derived(terminalStore.getAllSessions());

  // When the panel is open and the user switches to a workspace with no tabs yet,
  // auto-sync or spawn a default host terminal tab for that workspace.
  let lastAutoInitKey = $state<string | null>(null);
  $effect(() => {
    if (!terminalStore.isOpen) {
      lastAutoInitKey = null;
      return;
    }
    const key = workspaceKey;
    const tabs = terminalStore.getTabs(key);
    if (tabs.length === 0 && !terminalStore.isCreating && lastAutoInitKey !== key) {
      lastAutoInitKey = key;
      void terminalStore.ensureOpen(workspacePath, {
        readOnly: !chatStore.effectiveWorkspaceWriteEnabled,
        allowNetwork: settingsStore.networkToolsEnabled,
      });
    }
  });

  function onResizePointerDown(e: PointerEvent) {
    e.preventDefault();
    isResizing = true;
    dragStartY = e.clientY;
    dragStartHeight = terminalStore.heightPx;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
  }

  function onResizePointerMove(e: PointerEvent) {
    if (!isResizing) return;
    const delta = dragStartY - e.clientY;
    terminalStore.setHeight(dragStartHeight + delta);
  }

  function onResizePointerUp(e: PointerEvent) {
    if (!isResizing) return;
    isResizing = false;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch { }
  }

  function handleClearActive() {
    if (!activeTabId) return;
    instanceRefs[activeTabId]?.clearView?.();
    void terminalStore.clearTab(activeTabId);
  }

  function handleRestartActive() {
    if (!activeTabId) return;
    void terminalStore.restartTab(workspaceKey, activeTabId, workspacePath, {
      readOnly: !chatStore.effectiveWorkspaceWriteEnabled,
      allowNetwork: settingsStore.networkToolsEnabled,
    });
  }
</script>

<!-- Keep wrapper mounted when sessions exist so live terminals survive panel collapse -->
{#if terminalStore.isOpen || allSessions.length > 0}
  <section
    aria-label="Workspace Terminal"
    data-terminal-panel
    style={terminalStore.isOpen ? `height: ${terminalStore.heightPx}px;` : "height: 0px;"}
    class="relative flex w-full shrink-0 flex-col bg-bg-inset border-t border-line overflow-hidden z-30 {terminalStore.isOpen
      ? ''
      : 'hidden'}"
  >
    <!-- Top Vertical Resize Handle -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize terminal height"
      onpointerdown={onResizePointerDown}
      onpointermove={onResizePointerMove}
      onpointerup={onResizePointerUp}
      onpointercancel={onResizePointerUp}
      class="h-1.5 w-full cursor-ns-resize shrink-0 transition-colors {isResizing
        ? 'bg-accent/70'
        : 'bg-transparent hover:bg-accent/40'}"
    ></div>

    <!-- Header & Per-Workspace Tabs Bar -->
    <div class="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-line bg-bg-elevated px-2 text-xs select-none">
      <div class="flex items-center gap-1.5 min-w-0 overflow-x-auto no-scrollbar">
        <span
          class="inline-flex items-center gap-1 rounded border border-line bg-bg-inset px-1.5 py-0.5 text-[10px] font-mono text-fg-muted shrink-0"
          title={workspacePath || "Home directory"}
        >
          <Folder size={10} class="text-accent shrink-0" />
          <span class="max-w-28 truncate">{workspaceLabel}</span>
        </span>

        {#each activeWorkspaceTabs as tab (tab.id)}
          {@const isActive = tab.id === activeTabId}
          <div
            class="group inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition-colors shrink-0 {isActive
              ? 'border-accent/50 bg-bg text-fg font-medium'
              : 'border-transparent bg-transparent text-fg-muted hover:bg-bg-hover hover:text-fg'}"
          >
            <button
              type="button"
              onclick={() => terminalStore.selectTab(workspaceKey, tab.id)}
              class="inline-flex items-center gap-1.5 cursor-pointer"
            >
              {#if tab.mode === "sandbox"}
                <Shield size={11} class="text-accent shrink-0" />
              {:else}
                <Terminal size={11} class="text-fg-subtle shrink-0" />
              {/if}
              <span class="font-mono text-[11px]">{tab.title}</span>
              <span
                class="h-1.5 w-1.5 rounded-full {tab.alive ? 'bg-success' : 'bg-fg-subtle/50'}"
                title={tab.alive ? "Running" : `Exited (${tab.exitCode ?? 0})`}
              ></span>
            </button>
            <button
              type="button"
              onclick={() => void terminalStore.closeTab(workspaceKey, tab.id)}
              aria-label="Close terminal tab {tab.title}"
              class="ml-0.5 rounded p-0.5 text-fg-subtle hover:bg-danger/15 hover:text-danger transition-colors cursor-pointer"
            >
              <X size={10} />
            </button>
          </div>
        {/each}

        <!-- New Host Tab -->
        <button
          type="button"
          onclick={() =>
            void terminalStore.createTab("host", workspacePath, {
              readOnly: !chatStore.effectiveWorkspaceWriteEnabled,
              allowNetwork: settingsStore.networkToolsEnabled,
            })}
          disabled={terminalStore.isCreating}
          title="New host shell tab"
          aria-label="New host terminal tab"
          class="inline-flex items-center gap-1 rounded-md border border-line/70 bg-bg px-1.5 py-0.5 text-[11px] text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors cursor-pointer disabled:opacity-40 shrink-0"
        >
          <Plus size={11} />
          <span class="hidden sm:inline">Host</span>
        </button>

        <!-- New Sandbox Tab (available when workspace is attached) -->
        {#if workspacePath}
          <button
            type="button"
            onclick={() =>
              void terminalStore.createTab("sandbox", workspacePath, {
                readOnly: !chatStore.effectiveWorkspaceWriteEnabled,
                allowNetwork: settingsStore.networkToolsEnabled,
              })}
            disabled={terminalStore.isCreating}
            title="New sandboxed shell tab inside the attached workspace"
            aria-label="New sandboxed terminal tab"
            class="inline-flex items-center gap-1 rounded-md border border-accent/35 bg-accent/10 px-1.5 py-0.5 text-[11px] text-accent hover:bg-accent/20 transition-colors cursor-pointer disabled:opacity-40 shrink-0"
          >
            <Shield size={11} />
            <span class="hidden sm:inline">Sandbox</span>
          </button>
        {/if}
      </div>

      <!-- Right Toolbar Controls -->
      <div class="flex items-center gap-1 shrink-0">
        {#if activeTabId}
          <button
            type="button"
            onclick={handleClearActive}
            title="Clear terminal screen"
            aria-label="Clear terminal"
            class="rounded p-1 text-fg-subtle hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer"
          >
            <Trash2 size={12} />
          </button>
          <button
            type="button"
            onclick={handleRestartActive}
            title="Restart active terminal session"
            aria-label="Restart terminal"
            class="rounded p-1 text-fg-subtle hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer"
          >
            <RotateCw size={12} />
          </button>
        {/if}
        <button
          type="button"
          onclick={() => terminalStore.closePanel()}
          title="Hide terminal panel (Ctrl+J) - sessions keep running"
          aria-label="Hide terminal panel"
          class="rounded p-1 text-fg-subtle hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer"
        >
          <ChevronDown size={14} />
        </button>
      </div>
    </div>

    {#if terminalStore.errorMessage}
      <div class="flex items-center justify-between gap-2 border-b border-danger/30 bg-danger/10 px-3 py-1 text-[11px] text-danger shrink-0">
        <span class="truncate">{terminalStore.errorMessage}</span>
        <button
          type="button"
          onclick={() => (terminalStore.errorMessage = null)}
          class="rounded p-0.5 hover:bg-danger/20 cursor-pointer"
          aria-label="Dismiss terminal error"
        >
          <X size={11} />
        </button>
      </div>
    {/if}

    <!-- Terminal Instances Viewport (all tabs remain mounted to preserve live state & scrollback) -->
    <div class="relative flex-1 min-h-0 w-full bg-bg-inset overflow-hidden">
      {#if activeWorkspaceTabs.length === 0 && !terminalStore.isCreating}
        <div class="flex h-full items-center justify-center text-xs text-fg-subtle gap-2">
          <span>No active terminal tabs for {workspaceLabel}.</span>
          {#if workspacePath}
            <button
              type="button"
              onclick={() =>
                void terminalStore.createTab("sandbox", workspacePath, {
                  readOnly: !chatStore.effectiveWorkspaceWriteEnabled,
                  allowNetwork: settingsStore.networkToolsEnabled,
                })}
              class="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg hover:opacity-90 cursor-pointer"
            >
              Start Sandbox Shell
            </button>
            <button
              type="button"
              onclick={() => void terminalStore.createTab("host", workspacePath)}
              class="rounded-md border border-line bg-bg-elevated px-2.5 py-1 text-xs font-medium text-fg-muted hover:text-fg hover:bg-bg-hover cursor-pointer"
            >
              Start Host Shell
            </button>
          {:else}
            <button
              type="button"
              onclick={() => void terminalStore.createTab("host", workspacePath)}
              class="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg hover:opacity-90 cursor-pointer"
            >
              Start Shell
            </button>
          {/if}
        </div>
      {/if}

      {#each allSessions as session (session.id)}
        <TerminalInstance
          bind:this={instanceRefs[session.id]}
          {session}
          visible={terminalStore.isOpen &&
            session.workspaceKey === workspaceKey &&
            session.id === activeTabId}
        />
      {/each}
    </div>
  </section>
{/if}

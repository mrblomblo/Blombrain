<script lang="ts">
  import { Bot, Code, Loader2 } from "@lucide/svelte";
  import { artifactStore } from "../stores/artifact.svelte";
  import { sidePanelStore } from "../stores/sidePanel.svelte";
  import { subagentStore } from "../stores/subagents.svelte";
  import { desktopWindow } from "../stores/window.svelte";

  let {
    showLabels = false,
  }: {
    /** When true (e.g. when the switcher has its own compact row on narrow panels), keep text labels visible down to small widths. */
    showLabels?: boolean;
  } = $props();

  let hasArtifacts = $derived(
    artifactStore.conversationArtifacts.length > 0 ||
      (sidePanelStore.activeView === "artifact" && Boolean(artifactStore.activeId)),
  );
  let artifactTabEl = $state<HTMLButtonElement | null>(null);
  let agentsTabEl = $state<HTMLButtonElement | null>(null);

  function selectArtifacts() {
    if (!hasArtifacts) return;
    if (!artifactStore.activeId && artifactStore.conversationArtifacts.length > 0) {
      const first = artifactStore.conversationArtifacts[0];
      void artifactStore.loadArtifact(
        first.id,
        first.conversationId,
        first.filename,
        first.title,
        first.language,
      );
      return;
    }
    sidePanelStore.openArtifactView();
  }

  function selectAgents() {
    sidePanelStore.openSubagentsView();
  }

  function handleTabKeydown(e: KeyboardEvent) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") {
      return;
    }
    e.preventDefault();
    if (e.key === "Home") {
      artifactTabEl?.focus();
      if (hasArtifacts) selectArtifacts();
      return;
    }
    if (e.key === "End") {
      agentsTabEl?.focus();
      selectAgents();
      return;
    }
    if (sidePanelStore.activeView === "artifact") {
      agentsTabEl?.focus();
      selectAgents();
    } else {
      artifactTabEl?.focus();
      if (hasArtifacts) selectArtifacts();
    }
  }
</script>

{#if subagentStore.hasRuns && hasArtifacts}
  <div
    role="tablist"
    aria-label="Side panel views"
    tabindex="-1"
    data-tauri-drag-region={desktopWindow.isTauri ? "false" : undefined}
    class="flex h-8 shrink-0 items-center rounded-lg border border-line bg-bg-inset p-0.5 shadow-xs"
  >
    <button
      bind:this={artifactTabEl}
      type="button"
      role="tab"
      aria-selected={sidePanelStore.activeView === "artifact"}
      tabindex={sidePanelStore.activeView === "artifact" ? 0 : -1}
      onclick={selectArtifacts}
      onkeydown={handleTabKeydown}
      title="Show Artifacts"
      class="flex h-full items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-all cursor-pointer {sidePanelStore.activeView ===
      'artifact'
        ? 'bg-bg-elevated text-fg shadow-xs font-semibold'
        : 'text-fg-muted hover:text-fg'}"
    >
      <Code size={13} aria-hidden="true" />
      <span class={showLabels ? "hidden @[310px]:inline" : "hidden @[500px]:inline"}>Artifacts</span>
      {#if artifactStore.conversationArtifacts.length > 0}
        <span
          class="rounded-full px-1.5 py-0.2 font-mono text-[10px] {sidePanelStore.activeView ===
          'artifact'
            ? 'bg-bg-inset text-fg-muted'
            : 'bg-bg text-fg-subtle'}"
        >
          {artifactStore.conversationArtifacts.length}
        </span>
      {/if}
    </button>

    <button
      bind:this={agentsTabEl}
      type="button"
      role="tab"
      aria-selected={sidePanelStore.activeView === "subagents"}
      tabindex={sidePanelStore.activeView === "subagents" ? 0 : -1}
      onclick={selectAgents}
      onkeydown={handleTabKeydown}
      title="Show Subagents"
      class="flex h-full items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-all cursor-pointer {sidePanelStore.activeView ===
      'subagents'
        ? 'bg-bg-elevated text-fg shadow-xs font-semibold'
        : 'text-fg-muted hover:text-fg'}"
    >
      {#if subagentStore.activeCount > 0}
        <Loader2 size={13} class="animate-spin text-accent" aria-hidden="true" />
      {:else}
        <Bot size={13} aria-hidden="true" />
      {/if}
      <span class={showLabels ? "hidden @[310px]:inline" : "hidden @[500px]:inline"}>Agents</span>
      <span
        class="rounded-full px-1.5 py-0.2 font-mono text-[10px] {subagentStore.activeCount > 0
          ? 'bg-accent/20 text-accent font-semibold'
          : sidePanelStore.activeView === 'subagents'
            ? 'bg-bg-inset text-fg-muted'
            : 'bg-bg text-fg-subtle'}"
      >
        {subagentStore.activeCount > 0
          ? subagentStore.activeCount
          : subagentStore.runs.length}
      </span>
    </button>
  </div>
{/if}

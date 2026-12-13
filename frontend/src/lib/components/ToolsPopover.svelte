<script lang="ts">
  import { createQuery } from "@tanstack/svelte-query";
  import { fetchMcpServers, fetchSkills } from "../api";
  import { chatStore } from "../stores/chat.svelte";
  import { settingsStore } from "../stores/settings.svelte";
  import {
    Server,
    BookOpen,
    Wrench,
    CheckSquare,
    Square,
    Pin,
    Brain,
    Bot,
  } from "@lucide/svelte";
  import { slide } from "svelte/transition";
  import ToggleSwitch from "./ui/ToggleSwitch.svelte";

  let {
    triggerClass = "inline-flex",
  }: {
    triggerClass?: string;
  } = $props();

  let isOpen = $state(false);
  let wrapperEl: HTMLDivElement | undefined = $state();
  let panelEl: HTMLDivElement | undefined = $state();

  const mcpQuery = createQuery(() => ({
    queryKey: ["mcpServers"],
    queryFn: fetchMcpServers,
    staleTime: 30_000,
  }));

  const skillsQuery = createQuery(() => ({
    queryKey: ["skills"],
    queryFn: fetchSkills,
    staleTime: 30_000,
  }));

  /** Globally-enabled MCP servers. */
  let enabledMcps = $derived(
    (mcpQuery.data ?? []).filter((s) => s.isEnabled),
  );

  /** Globally-enabled skills. */
  let enabledSkills = $derived(
    (skillsQuery.data ?? []).filter((s) => s.isEnabled),
  );

  /** Count of items that are active (not excluded) in this conversation. */
  let activeCount = $derived.by(() => {
    const mcpActive = enabledMcps.filter(
      (s) => !chatStore.conversationExcludedMcps.includes(s.id),
    ).length;
    const skillActive = enabledSkills.filter(
      (s) => !chatStore.conversationExcludedSkills.includes(s.id),
    ).length;
    return mcpActive + skillActive;
  });

  let totalCount = $derived(enabledMcps.length + enabledSkills.length);

  function toggleOpen() {
    isOpen = !isOpen;
  }

  export function open() {
    isOpen = true;
  }

  function handleOutsideClick(e: MouseEvent) {
    if (!isOpen) return;
    if (wrapperEl && e.composedPath().includes(wrapperEl)) return;
    isOpen = false;
  }

  function handleKeydown(e: KeyboardEvent) {
    if (isOpen && e.key === "Escape") {
      e.stopPropagation();
      isOpen = false;
    }
  }
</script>

<svelte:document onclick={handleOutsideClick} onkeydown={handleKeydown} />

<div bind:this={wrapperEl} class="@[460px]:relative">
  <!-- Trigger Button (same style as the paperclip) -->
  <div class="relative {triggerClass}">
    <button
      type="button"
      onclick={toggleOpen}
      aria-label="Manage MCP servers & skills"
      aria-haspopup="dialog"
      aria-expanded={isOpen}
      title="Manage tools & skills for this conversation"
      class="inline-flex items-center justify-center rounded-md border text-fg h-8 w-8 text-xs shrink-0 p-0 transition-colors duration-200 cursor-pointer disabled:opacity-40 select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
      class:border-line={!isOpen}
      class:bg-transparent={!isOpen}
      class:hover:bg-bg-hover={!isOpen}
      class:hover:border-line-strong={!isOpen}
      class:border-accent={isOpen}
      class:text-accent={isOpen}
      class:bg-accent={false}
    >
      <Wrench size={15} />
    </button>
    {#if chatStore.conversationToolsEnabled && activeCount > 0}
      <span
        class="pointer-events-none absolute -top-1.5 -right-1.5 min-w-[16px] rounded-full px-1 text-[9px] font-bold leading-none text-center flex items-center justify-center h-4 transition-colors duration-200 border bg-accent text-accent-fg border-accent"
      >{activeCount}</span>
    {/if}
  </div>

  <!-- Panel -->
  {#if isOpen}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <div
      class="fixed inset-0 z-40 @[460px]:hidden"
      onclick={() => (isOpen = false)}
    ></div>
    <div
      bind:this={panelEl}
      data-tools-popover-panel
      transition:slide={{ duration: 180, axis: "y" }}
      class="absolute bottom-full mb-2 left-2 right-2 z-50 @[460px]:left-0 @[460px]:right-auto @[460px]:w-72 rounded-xl border border-line bg-bg-elevated shadow-2xl overflow-hidden"
    >
      <div class="px-3 py-2.5 border-b border-line flex items-center justify-between">
        <div class="flex items-center gap-2">
          <span class="text-xs font-semibold text-fg">Tools &amp; Skills</span>
          <ToggleSwitch
            id="tools-skills-enable-toggle"
            checked={chatStore.conversationToolsEnabled}
            onchange={() => chatStore.toggleToolsEnabled()}
            label="Toggle tools and skills for this conversation"
          />
        </div>
        <span class="text-[10px] text-fg-subtle">
          {#if !chatStore.conversationToolsEnabled}
            Off
          {:else}
            {activeCount} / {totalCount} active
          {/if}
        </span>
      </div>

      <!-- Per-Conversation Persistent Memory Toggle -->
      <div class="px-3 py-2 border-b border-line flex items-center justify-between bg-bg/40">
        <div class="flex items-center gap-2">
          <Brain size={13} class="text-accent shrink-0" />
          <span class="text-xs font-medium text-fg">Persistent Memory</span>
        </div>
        <ToggleSwitch
          id="conv-memory-enable-toggle"
          checked={chatStore.conversationMemoryEnabled ?? settingsStore.memoryEnabled}
          onchange={(checked) => chatStore.setConversationMemoryEnabled(checked)}
          label="Toggle persistent memory for this conversation"
        />
      </div>

      <!-- Global Subagents Quick Toggle -->
      <div class="px-3 py-2 border-b border-line flex items-center justify-between bg-bg/40">
        <div class="flex items-center gap-2">
          <Bot size={13} class="text-accent shrink-0" />
          <span class="text-xs font-medium text-fg">Subagents</span>
          <span
            class="rounded bg-bg-inset px-1.5 py-0.5 text-[10px] font-medium text-fg-subtle border border-line/60"
            title="Applies globally across all conversations"
          >
            Global
          </span>
        </div>
        <ToggleSwitch
          id="popover-subagents-enable-toggle"
          checked={settingsStore.subagentsEnabled}
          onchange={(checked) => void settingsStore.update({ subagentsEnabled: checked })}
          label="Allow the model to spawn subagents (global setting)"
        />
      </div>

      <div class="max-h-64 overflow-y-auto p-2 space-y-1">
        {#if !chatStore.conversationToolsEnabled}
          <div class="px-2 py-1.5 mb-1 rounded bg-bg text-[11px] text-fg-subtle italic border border-line/50 text-center">
            Tools &amp; skills disabled for this chat. Preferences preserved below.
          </div>
        {/if}
        {#if enabledMcps.length > 0}
          <p class="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-fg-subtle">
            MCP Servers
          </p>
          {#each enabledMcps as server (server.id)}
            {@const excluded = chatStore.conversationExcludedMcps.includes(server.id)}
            {@const forced = chatStore.conversationForcedTools.includes(`mcp:${server.id}`)}
            <div
              class="flex items-center gap-1.5 rounded-lg px-2 py-1.5 transition-colors duration-100 select-none"
              class:hover:bg-bg-hover={!excluded}
              class:hover:bg-bg={excluded}
              class:opacity-40={excluded}
            >
              <button
                type="button"
                role="checkbox"
                aria-checked={!excluded}
                aria-label="Enable {server.name} MCP server"
                onclick={() => chatStore.toggleExcludedMcp(server.id)}
                class="flex min-w-0 flex-1 items-center gap-2.5 py-0.5 text-left cursor-pointer"
              >
                <span class="shrink-0 text-fg-subtle" aria-hidden="true">
                  {#if excluded}
                    <Square size={14} />
                  {:else}
                    <CheckSquare size={14} class="text-accent" />
                  {/if}
                </span>
                <Server size={13} class="shrink-0 text-fg-muted" aria-hidden="true" />
                <span class="min-w-0 flex-1 block">
                  <span class="block text-xs font-medium text-fg truncate">{server.name}</span>
                  <span class="block text-[10px] text-fg-subtle font-mono truncate">{server.commandOrUrl}</span>
                </span>
              </button>
              {#if !excluded}
                <button
                  type="button"
                  onclick={() => chatStore.toggleForcedTool(`mcp:${server.id}`)}
                  aria-label={forced
                    ? `Unpin ${server.name}`
                    : `Pin ${server.name} to always include in tool routing`}
                  aria-pressed={forced}
                  title={forced
                    ? "Pinned (always included, bypasses router filter)"
                    : "Pin to always include"}
                  class="flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors cursor-pointer {forced
                    ? 'text-accent bg-accent/15'
                    : 'text-fg-subtle hover:text-fg hover:bg-bg'}"
                >
                  <Pin size={11} />
                </button>
              {:else}
                <span class="h-6 w-6 shrink-0" aria-hidden="true"></span>
              {/if}
              {#if server.status === "connected"}
                <span class="h-1.5 w-1.5 rounded-full bg-success shrink-0" aria-hidden="true"></span>
              {:else if server.status === "error"}
                <span class="h-1.5 w-1.5 rounded-full bg-danger shrink-0" aria-hidden="true"></span>
              {/if}
            </div>
          {/each}
        {/if}

        {#if enabledSkills.length > 0}
          {#if enabledMcps.length > 0}
            <div class="h-px bg-line mx-2 my-1"></div>
          {/if}
          <p class="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-fg-subtle">
            Skills
          </p>
          {#each enabledSkills as skill (skill.id)}
            {@const excluded = chatStore.conversationExcludedSkills.includes(skill.id)}
            {@const forced = chatStore.conversationForcedTools.includes(`skill:${skill.id}`)}
            <div
              class="flex items-center gap-1.5 rounded-lg px-2 py-1.5 transition-colors duration-100 select-none"
              class:hover:bg-bg-hover={!excluded}
              class:hover:bg-bg={excluded}
              class:opacity-40={excluded}
            >
              <button
                type="button"
                role="checkbox"
                aria-checked={!excluded}
                aria-label="Enable {skill.name} skill"
                onclick={() => chatStore.toggleExcludedSkill(skill.id)}
                class="flex min-w-0 flex-1 items-center gap-2.5 py-0.5 text-left cursor-pointer"
              >
                <span class="shrink-0 text-fg-subtle" aria-hidden="true">
                  {#if excluded}
                    <Square size={14} />
                  {:else}
                    <CheckSquare size={14} class="text-accent" />
                  {/if}
                </span>
                <BookOpen size={13} class="shrink-0 text-fg-muted" aria-hidden="true" />
                <span class="min-w-0 flex-1 block">
                  <span class="block text-xs font-medium text-fg truncate">{skill.name}</span>
                  <span class="block text-[10px] text-fg-subtle truncate">{skill.description}</span>
                </span>
              </button>
              {#if !excluded}
                <button
                  type="button"
                  onclick={() => chatStore.toggleForcedTool(`skill:${skill.id}`)}
                  aria-label={forced
                    ? `Unpin ${skill.name}`
                    : `Pin ${skill.name} to always include in tool routing`}
                  aria-pressed={forced}
                  title={forced
                    ? "Pinned (always included, bypasses router filter)"
                    : "Pin to always include"}
                  class="flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors cursor-pointer {forced
                    ? 'text-accent bg-accent/15'
                    : 'text-fg-subtle hover:text-fg hover:bg-bg'}"
                >
                  <Pin size={11} />
                </button>
              {:else}
                <span class="h-6 w-6 shrink-0" aria-hidden="true"></span>
              {/if}
            </div>
          {/each}
        {/if}

        {#if enabledMcps.length === 0 && enabledSkills.length === 0}
          <div class="flex flex-col items-center justify-center py-6 text-fg-subtle gap-1.5">
            <Wrench size={22} class="opacity-40" />
            <p class="text-xs text-center">No MCP servers or skills configured.<br />Add them in Settings.</p>
          </div>
        {/if}
      </div>
    </div>
  {/if}
</div>

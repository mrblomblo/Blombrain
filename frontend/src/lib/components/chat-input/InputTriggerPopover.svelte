<script lang="ts">
  import { FileText, Wrench, Sparkles, Server } from "@lucide/svelte";
  import type { SessionFileItem } from "../../types";
  import type { SlashCatalogItem } from "../../utils/chatInputHelpers";
  import type { EditorTriggerState } from "../MarkdownInput.svelte";

  interface Props {
    trigger: EditorTriggerState;
    filteredAtItems: SessionFileItem[];
    filteredSlashItems: SlashCatalogItem[];
    sessionFilesCount: number;
    highlightedIndex: number;
    onHoverIndex: (index: number) => void;
    onSelectAt: (item: SessionFileItem) => void;
    onSelectSlash: (item: SlashCatalogItem) => void;
    onManagePrompts: () => void;
  }

  let {
    trigger,
    filteredAtItems,
    filteredSlashItems,
    sessionFilesCount,
    highlightedIndex,
    onHoverIndex,
    onSelectAt,
    onSelectSlash,
    onManagePrompts,
  }: Props = $props();

  let popoverListEl: HTMLDivElement | undefined = $state();

  export function scrollHighlightedIntoView() {
    if (!popoverListEl) return;
    const el = popoverListEl.querySelector<HTMLElement>(
      `[data-trigger-index="${highlightedIndex}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }
</script>

<div
  bind:this={popoverListEl}
  class="absolute bottom-full left-0 right-0 z-40 mb-2 max-h-64 overflow-y-auto rounded-xl border border-line bg-bg-elevated p-1.5 shadow-xl"
  role="listbox"
  aria-label={trigger.type === "@"
    ? "Session files"
    : "Tools, skills, and MCP servers"}
>
  <div class="flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-fg-subtle">
    <span>
      {trigger.type === "@"
        ? "Session Files"
        : "Prompts, Tools, Skills & MCPs"}
    </span>
    <div class="flex items-center gap-2">
      {#if trigger.type === "/"}
        <button
          type="button"
          onmousedown={(e) => {
            e.preventDefault();
            onManagePrompts();
          }}
          class="font-semibold normal-case text-accent hover:underline cursor-pointer"
        >
          Manage Prompts
        </button>
      {/if}
      <span class="font-normal normal-case text-fg-subtle">
        {#if trigger.quoted}
          Quoted search (close with ")
        {:else}
          Use {trigger.type}"..." for spaces
        {/if}
      </span>
    </div>
  </div>

  {#if trigger.type === "@"}
    {#if filteredAtItems.length === 0}
      <div class="px-2.5 py-2 text-xs text-fg-subtle">
        {sessionFilesCount === 0
          ? "No files in this session yet."
          : `No session files matching "${trigger.query}"`}
      </div>
    {:else}
      {#each filteredAtItems as item, idx (item.id + ":" + item.name)}
        <button
          type="button"
          role="option"
          aria-selected={idx === highlightedIndex}
          data-trigger-index={idx}
          onmousedown={(e) => {
            e.preventDefault();
            onSelectAt(item);
          }}
          onmouseenter={() => onHoverIndex(idx)}
          class="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer {idx ===
          highlightedIndex
            ? 'bg-accent/15 text-fg'
            : 'text-fg-muted hover:bg-bg-inset'}"
        >
          <div class="flex min-w-0 items-center gap-2">
            <FileText size={13} class="shrink-0 text-accent" />
            <span class="truncate font-medium text-fg">{item.name}</span>
          </div>
          <span class="shrink-0 rounded-sm bg-bg-inset px-1.5 py-0.5 text-[10px] text-fg-subtle">
            {item.subtitle}
          </span>
        </button>
      {/each}
    {/if}
  {:else if trigger.type === "/"}
    {#if filteredSlashItems.length === 0}
      <div class="px-2.5 py-2 text-xs text-fg-subtle">
        No tools, skills, or MCP servers matching "{trigger.query}"
      </div>
    {:else}
      {#each filteredSlashItems as item, idx (item.key)}
        <button
          type="button"
          role="option"
          aria-selected={idx === highlightedIndex}
          data-trigger-index={idx}
          onmousedown={(e) => {
            e.preventDefault();
            onSelectSlash(item);
          }}
          onmouseenter={() => onHoverIndex(idx)}
          class="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer {idx ===
          highlightedIndex
            ? 'bg-accent/15 text-fg'
            : 'text-fg-muted hover:bg-bg-inset'}"
        >
          <div class="flex min-w-0 flex-1 items-center gap-2">
            {#if item.kind === "prompt_template"}
              <FileText size={13} class="shrink-0 text-accent" />
            {:else if item.kind === "skill"}
              <Sparkles size={13} class="shrink-0 text-accent" />
            {:else if item.kind === "mcp_server"}
              <Server size={13} class="shrink-0 text-accent" />
            {:else}
              <Wrench size={13} class="shrink-0 text-accent" />
            {/if}
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5">
                <span class="truncate font-medium text-fg">{item.name}</span>
                {#if item.isDisabled}
                  <span class="shrink-0 rounded-sm bg-bg-inset px-1 py-0.5 text-[9px] text-fg-subtle">
                    off - will force-inject
                  </span>
                {/if}
              </div>
              {#if item.description}
                <p class="truncate text-[10px] text-fg-subtle">
                  {item.description}
                </p>
              {/if}
            </div>
          </div>
          <span class="shrink-0 rounded-sm bg-bg-inset px-1.5 py-0.5 text-[10px] font-medium text-fg-subtle">
            {item.badge}
          </span>
        </button>
      {/each}
    {/if}
  {/if}
</div>

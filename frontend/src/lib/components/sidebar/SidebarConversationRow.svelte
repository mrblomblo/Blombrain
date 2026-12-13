<script module lang="ts">
  export type ConversationRowAction =
    | "select"
    | "pin"
    | "rename"
    | "folder"
    | "archive"
    | "export_md"
    | "export_json"
    | "delete";
</script>

<script lang="ts">
  import {
    Trash2,
    MoreHorizontal,
    Pencil,
    Pin,
    Archive,
    Download,
    Folder,
    CheckSquare,
    Check,
  } from "@lucide/svelte";
  import type { ConversationSummary } from "../../types";
  import Dropdown from "../ui/Dropdown.svelte";

  interface Props {
    conv: ConversationSummary;
    isActive: boolean;
    isMenuOpen: boolean;
    isDisabled: boolean;
    isStreaming: boolean;
    selectionMode: boolean;
    isChecked: boolean;
    searchSnippet?: string;
    showSnippet: boolean;
    alwaysShowActions: boolean;
    isDeleting: boolean;
    ageLabel: string;
    suppressNextClick?: boolean;
    onConsumeSuppressClick?: () => void;
    onSelect: (conv: ConversationSummary) => void;
    onToggleSelect: (id: string) => void;
    onDropdownOpenChange: (id: string, open: boolean) => void;
    onAction: (conv: ConversationSummary, action: ConversationRowAction) => void;
    onDragStart: (e: DragEvent, conv: ConversationSummary) => void;
    onPointerDown: (
      e: PointerEvent,
      conv: ConversationSummary,
      isDisabled: boolean,
    ) => void;
    onPointerMove: (e: PointerEvent) => void;
    onPointerCancelOrUp: () => void;
  }

  const {
    conv,
    isActive,
    isMenuOpen,
    isDisabled,
    isStreaming,
    selectionMode,
    isChecked,
    searchSnippet,
    showSnippet,
    alwaysShowActions,
    isDeleting,
    ageLabel,
    suppressNextClick = false,
    onConsumeSuppressClick,
    onSelect,
    onToggleSelect,
    onDropdownOpenChange,
    onAction,
    onDragStart,
    onPointerDown,
    onPointerMove,
    onPointerCancelOrUp,
  }: Props = $props();
</script>

<li class="list-none">
  <div
    draggable={!isStreaming}
    ondragstart={(e) => {
      onPointerCancelOrUp();
      onDragStart(e, conv);
    }}
    onpointerdown={(e) => onPointerDown(e, conv, isDisabled)}
    onpointermove={onPointerMove}
    onpointerup={onPointerCancelOrUp}
    onpointercancel={onPointerCancelOrUp}
    class="group relative flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs transition-all duration-200"
    class:cursor-pointer={!isDisabled}
    class:cursor-not-allowed={isDisabled}
    class:opacity-40={isDisabled}
    class:pointer-events-none={isDisabled}
    class:bg-bg-elevated={(isActive && !selectionMode) ||
      isMenuOpen ||
      (selectionMode && isChecked)}
    class:text-fg={isActive || isMenuOpen || (selectionMode && isChecked)}
    class:font-medium={isActive}
    class:text-fg-muted={!isActive && !isDisabled && !(selectionMode && isChecked)}
    class:bg-bg={!isActive && !isDisabled && !(selectionMode && isChecked)}
    class:hover:bg-bg-elevated={!isActive && !isDisabled}
    onclick={() => {
      if (suppressNextClick) {
        onConsumeSuppressClick?.();
        return;
      }
      if (isDisabled) return;
      if (selectionMode) onToggleSelect(conv.id);
      else onSelect(conv);
    }}
    tabindex={isDisabled ? -1 : 0}
    role="button"
    onkeydown={(e) => {
      if (isDisabled || e.key !== "Enter") return;
      if (selectionMode) onToggleSelect(conv.id);
      else onSelect(conv);
    }}
  >
    {#if selectionMode}
      <span
        class="flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors {isChecked
          ? 'border-accent bg-accent text-accent-fg'
          : 'border-line bg-bg-inset text-transparent'}"
      >
        <Check size={11} />
      </span>
    {/if}
    <div class="flex flex-col min-w-0 w-full">
      <div class="flex items-center gap-1.5 min-w-0">
        {#if conv.isPinned}
          <Pin size={11} class="shrink-0 text-accent" />
        {/if}
        <span class="w-full truncate">{conv.title}</span>
      </div>
      {#if showSnippet && searchSnippet}
        <span class="truncate text-[10px] text-fg-subtle mt-0.5">
          {searchSnippet}
        </span>
      {/if}
    </div>
    {#if !selectionMode}
      <div
        class="absolute right-0 top-0 bottom-0 flex items-center gap-1.5 pl-1.5 pr-2.5 rounded-r-lg transition-all duration-200 {isActive ||
        isMenuOpen
          ? 'bg-bg-elevated'
          : 'bg-bg group-hover:bg-bg-elevated'} {isMenuOpen || alwaysShowActions
          ? 'opacity-100 pointer-events-auto'
          : 'opacity-0 pointer-events-none [@media(hover:none)]:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(pointer:coarse)]:opacity-100 [@media(pointer:coarse)]:pointer-events-auto group-hover:opacity-100 group-hover:pointer-events-auto'}"
        onclick={(e) => e.stopPropagation()}
        onkeydown={(e) => e.stopPropagation()}
        role="presentation"
      >
        <!-- Gradient for bg-bg (idle unselected) -->
        <div
          class="absolute -left-4 top-0 bottom-0 w-4 bg-gradient-to-r from-transparent to-bg pointer-events-none transition-opacity duration-200 {isActive ||
          isMenuOpen
            ? 'opacity-0'
            : 'opacity-100 group-hover:opacity-0'}"
        ></div>
        <!-- Gradient for bg-bg-elevated (hovered / active) -->
        <div
          class="absolute -left-4 top-0 bottom-0 w-4 bg-gradient-to-r from-transparent to-bg-elevated pointer-events-none transition-opacity duration-200 {isActive ||
          isMenuOpen
            ? 'opacity-100'
            : 'opacity-0 group-hover:opacity-100'}"
        ></div>
        <span class="shrink-0 text-[10px] font-mono text-fg-subtle">
          {ageLabel}
        </span>
        <Dropdown
          onopenchange={(open) => onDropdownOpenChange(conv.id, open)}
          options={[
            {
              label: "Select",
              value: "select",
              icon: CheckSquare,
            },
            {
              label: conv.isPinned ? "Unpin" : "Pin to Top",
              value: "pin",
              icon: Pin,
            },
            { label: "Rename", value: "rename", icon: Pencil },
            {
              label: "Move to Folder…",
              value: "folder",
              icon: Folder,
            },
            {
              label: conv.isArchived ? "Unarchive" : "Archive",
              value: "archive",
              icon: Archive,
            },
            {
              label: "Export Markdown",
              value: "export_md",
              icon: Download,
            },
            {
              label: "Export JSON",
              value: "export_json",
              icon: Download,
            },
            {
              label: "Delete",
              value: "delete",
              icon: Trash2,
              iconClass: "text-danger",
            },
          ]}
          onchange={(val) => onAction(conv, val as ConversationRowAction)}
          align="right"
          resetOnSelect={true}
          showCheckmark={false}
          unstyledTrigger={true}
          ariaLabel="Actions for {conv.title}"
          buttonClass="rounded p-0.5 text-fg-subtle transition-all cursor-pointer hover:text-fg disabled:pointer-events-none disabled:opacity-50"
          disabled={isDeleting || isStreaming}
        >
          {#snippet trigger()}
            <MoreHorizontal size={14} />
          {/snippet}
        </Dropdown>
      </div>
    {/if}
  </div>
</li>

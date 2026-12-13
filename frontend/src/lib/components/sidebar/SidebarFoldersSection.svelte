<script lang="ts">
  import { slide } from "svelte/transition";
  import {
    ChevronRight,
    Plus,
    Folder,
    FolderOpen,
    MoreHorizontal,
    SquarePen,
    Pencil,
    Trash2,
  } from "@lucide/svelte";
  import type { ConversationSummary, FolderInfo } from "../../types";
  import Dropdown from "../ui/Dropdown.svelte";
  import SidebarConversationRow, {
    type ConversationRowAction,
  } from "./SidebarConversationRow.svelte";

  interface Props {
    folders: FolderInfo[];
    folderConversationsMap: Map<string, ConversationSummary[]>;
    searchQuery: string;
    foldersSectionOpen: boolean;
    dragOverTarget: string | null;
    activeFolderId: string | null;
    activeConversationId: string | null;
    isStreaming: boolean;
    selectionMode: boolean;
    selectedIds: Record<string, boolean>;
    openDropdownId: string | null;
    deletingId: string | null;
    snippetByConvId: Map<string, string>;
    alwaysShowActions: boolean;
    suppressNextClickId: string | null;
    formatAge: (ts: number) => string;
    onToggleSection: () => void;
    onCreateFolder: () => void;
    onToggleFolderExpand: (folder: FolderInfo) => void;
    onOpenFolder: (folderId: string) => void;
    onEditFolder: (folder: FolderInfo) => void;
    onDeleteFolder: (folder: FolderInfo) => void;
    onFolderDragOver: (e: DragEvent, targetKey: string) => void;
    onFolderDragLeave: (targetKey: string) => void;
    onFolderDrop: (e: DragEvent, folderId: string | null) => void;
    onConsumeSuppressClick: () => void;
    onSelectConv: (conv: ConversationSummary) => void;
    onToggleSelectConv: (id: string) => void;
    onDropdownOpenChange: (id: string, open: boolean) => void;
    onConvAction: (conv: ConversationSummary, action: ConversationRowAction) => void;
    onConvDragStart: (e: DragEvent, conv: ConversationSummary) => void;
    onConvPointerDown: (
      e: PointerEvent,
      conv: ConversationSummary,
      isDisabled: boolean,
    ) => void;
    onConvPointerMove: (e: PointerEvent) => void;
    onConvPointerCancelOrUp: () => void;
  }

  const {
    folders,
    folderConversationsMap,
    searchQuery,
    foldersSectionOpen,
    dragOverTarget,
    activeFolderId,
    activeConversationId,
    isStreaming,
    selectionMode,
    selectedIds,
    openDropdownId,
    deletingId,
    snippetByConvId,
    alwaysShowActions,
    suppressNextClickId,
    formatAge,
    onToggleSection,
    onCreateFolder,
    onToggleFolderExpand,
    onOpenFolder,
    onEditFolder,
    onDeleteFolder,
    onFolderDragOver,
    onFolderDragLeave,
    onFolderDrop,
    onConsumeSuppressClick,
    onSelectConv,
    onToggleSelectConv,
    onDropdownOpenChange,
    onConvAction,
    onConvDragStart,
    onConvPointerDown,
    onConvPointerMove,
    onConvPointerCancelOrUp,
  }: Props = $props();

  let hasSearchQuery = $derived(searchQuery.trim().length > 0);
  let showSnippet = $derived(searchQuery.trim().length >= 2);
</script>

<div class="mb-2.5">
  <div class="mb-1 flex items-center justify-between gap-1 px-2">
    <button
      type="button"
      onclick={onToggleSection}
      class="flex items-center gap-1 text-[11px] font-semibold tracking-wider text-fg-subtle uppercase hover:text-fg transition-colors cursor-pointer"
    >
      <ChevronRight
        size={11}
        class="shrink-0 transition-transform duration-200 {foldersSectionOpen
          ? 'rotate-90'
          : ''}"
      />
      <span>Folders</span>
      {#if folders.length > 0}
        <span class="ml-0.5 font-mono text-[10px] font-normal">
          {folders.length}
        </span>
      {/if}
    </button>
    <button
      type="button"
      onclick={onCreateFolder}
      disabled={isStreaming}
      aria-label="Create folder"
      title="Create Folder"
      class="flex h-5 w-5 items-center justify-center rounded text-fg-subtle hover:bg-bg-elevated hover:text-fg disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
    >
      <Plus size={13} />
    </button>
  </div>

  {#if foldersSectionOpen && folders.length > 0}
    <ul transition:slide={{ duration: 200 }} class="flex flex-col gap-0.5">
      {#each folders as folder (folder.id)}
        {@const folderConvs = folderConversationsMap.get(folder.id) ?? []}
        {@const isFolderViewActive =
          activeConversationId === null && activeFolderId === folder.id}
        {@const isDropHover = dragOverTarget === folder.id}
        {@const isFolderExpanded = folder.isExpanded || hasSearchQuery}
        <li
          class="list-none"
          ondragover={(e) => onFolderDragOver(e, folder.id)}
          ondragleave={() => onFolderDragLeave(folder.id)}
          ondrop={(e) => onFolderDrop(e, folder.id)}
        >
          <div
            class="group relative flex items-center gap-1 rounded-lg px-1.5 py-1.5 text-xs transition-all border {isDropHover
              ? 'border-accent bg-accent/15 text-fg'
              : isFolderViewActive
                ? 'border-transparent bg-bg-elevated text-fg font-medium'
                : 'border-transparent bg-bg text-fg-muted hover:bg-bg-elevated hover:text-fg'}"
          >
            <button
              type="button"
              data-folder-toggle={folder.id}
              onclick={(e) => {
                e.stopPropagation();
                onToggleFolderExpand(folder);
              }}
              aria-expanded={isFolderExpanded}
              aria-label={folder.isExpanded
                ? `Collapse ${folder.name}`
                : `Expand ${folder.name}`}
              title={folder.isExpanded
                ? `Collapse ${folder.name}`
                : `Expand ${folder.name}`}
              class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-accent/85 hover:text-accent hover:bg-bg-hover/60 transition-colors cursor-pointer"
            >
              <span class="relative flex h-3.5 w-3.5 items-center justify-center">
                <Folder
                  size={14}
                  class="absolute inset-0 m-auto transition-all duration-200 {isFolderExpanded
                    ? 'opacity-0 scale-75 -rotate-6'
                    : 'opacity-100 scale-100 rotate-0'}"
                />
                <FolderOpen
                  size={14}
                  class="absolute inset-0 m-auto transition-all duration-200 {isFolderExpanded
                    ? 'opacity-100 scale-100 rotate-0'
                    : 'opacity-0 scale-75 rotate-6'}"
                />
              </span>
            </button>
            <button
              type="button"
              onclick={() => {
                if (isStreaming) return;
                onOpenFolder(folder.id);
              }}
              disabled={isStreaming}
              title={folder.workspacePath
                ? `${folder.name} -- Workspace: ${folder.workspacePath} (${folder.workspaceWriteEnabled ? "Read-Write" : "Read-Only"})`
                : folder.name}
              class="flex min-w-0 flex-1 items-center gap-1.5 text-left cursor-pointer disabled:pointer-events-none disabled:opacity-50"
            >
              <span class="truncate">{folder.name}</span>
              {#if folder.workspacePath}
                <span
                  class="shrink-0 rounded bg-accent/15 px-1 py-0.5 font-mono text-[9px] font-medium text-accent"
                >
                  {folder.workspaceWriteEnabled ? "WS:RW" : "WS"}
                </span>
              {/if}
            </button>
            <div
              class="flex items-center gap-1 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity"
              onclick={(e) => e.stopPropagation()}
              onkeydown={(e) => e.stopPropagation()}
              role="presentation"
            >
              <Dropdown
                options={[
                  {
                    label: "New Chat in Folder",
                    value: "new_chat",
                    icon: SquarePen,
                  },
                  {
                    label: "Edit Folder",
                    value: "edit",
                    icon: Pencil,
                  },
                  {
                    label: "Delete Folder",
                    value: "delete",
                    icon: Trash2,
                    iconClass: "text-danger",
                  },
                ]}
                onchange={(val) => {
                  if (val === "new_chat") {
                    onOpenFolder(folder.id);
                  } else if (val === "edit") {
                    onEditFolder(folder);
                  } else if (val === "delete") {
                    onDeleteFolder(folder);
                  }
                }}
                align="right"
                resetOnSelect={true}
                showCheckmark={false}
                unstyledTrigger={true}
                ariaLabel="Actions for folder {folder.name}"
                buttonClass="rounded p-0.5 text-fg-subtle hover:text-fg cursor-pointer"
                disabled={isStreaming}
              >
                {#snippet trigger()}
                  <MoreHorizontal size={14} />
                {/snippet}
              </Dropdown>
            </div>
          </div>

          {#if isFolderExpanded}
            <div
              transition:slide={{ duration: 200 }}
              data-folder-children={folder.id}
              class="ml-3.5 mt-0.5 border-l border-line/50 pl-1.5 overflow-hidden"
            >
              {#if folderConvs.length === 0}
                <p class="px-2 py-1 text-[11px] text-fg-subtle/75 select-none">
                  {hasSearchQuery ? "No matching chats" : "No chats"}
                </p>
              {:else}
                <ul class="flex flex-col gap-0.5">
                  {#each folderConvs as conv (conv.id)}
                    {@const isActive = activeConversationId === conv.id}
                    <SidebarConversationRow
                      {conv}
                      {isActive}
                      isMenuOpen={openDropdownId === conv.id}
                      isDisabled={isStreaming && !isActive}
                      {isStreaming}
                      {selectionMode}
                      isChecked={Boolean(selectedIds[conv.id])}
                      searchSnippet={snippetByConvId.get(conv.id)}
                      {showSnippet}
                      {alwaysShowActions}
                      isDeleting={deletingId === conv.id}
                      ageLabel={formatAge(conv.updatedAt)}
                      suppressNextClick={suppressNextClickId === conv.id}
                      {onConsumeSuppressClick}
                      onSelect={onSelectConv}
                      onToggleSelect={onToggleSelectConv}
                      {onDropdownOpenChange}
                      onAction={onConvAction}
                      onDragStart={onConvDragStart}
                      onPointerDown={onConvPointerDown}
                      onPointerMove={onConvPointerMove}
                      onPointerCancelOrUp={onConvPointerCancelOrUp}
                    />
                  {/each}
                </ul>
              {/if}
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

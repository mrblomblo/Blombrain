<script lang="ts">
  import { onMount } from "svelte";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import {
    PanelLeftClose,
    SquarePen,
    Trash2,
    Settings,
    X,
    ChevronRight,
    Search,
    Archive,
    Folder,
  } from "@lucide/svelte";
  import {
    fetchConversations,
    fetchFolders,
    createFolder,
    updateFolder,
    deleteFolder,
    deleteConversation,
    updateConversation,
    batchUpdateConversations,
    searchConversations,
    exportConversationUrl,
    triggerDownload,
  } from "../api";
  import { chatStore } from "../stores/chat.svelte";
  import { confirmStore } from "../stores/confirmStore.svelte";
  import { desktopWindow } from "../stores/window.svelte";
  import type { ConversationSummary, FolderInfo } from "../types";
  import {
    filterSidebarConversations,
    groupConversationsByFolder,
    sanitizeExportBaseName,
  } from "../utils/sidebarHelpers";
  import TextInputModal from "./ui/TextInputModal.svelte";
  import FolderModal from "./FolderModal.svelte";
  import MoveToFolderModal from "./MoveToFolderModal.svelte";
  import Logo from "./Logo.svelte";
  import SidebarConversationRow, {
    type ConversationRowAction,
  } from "./sidebar/SidebarConversationRow.svelte";
  import SidebarFoldersSection from "./sidebar/SidebarFoldersSection.svelte";
  import SidebarBackendsSection from "./sidebar/SidebarBackendsSection.svelte";
  import { slide } from "svelte/transition";

  interface Props {
    onOpenSettings: () => void;
    onCloseMobile?: () => void;
    onToggleSidebar?: () => void;
    collapsed?: boolean;
  }
  const {
    onOpenSettings,
    onCloseMobile,
    onToggleSidebar,
    collapsed = false,
  }: Props = $props();

  const queryClient = useQueryClient();

  const convsQuery = createQuery(() => ({
    queryKey: ["conversations"],
    queryFn: fetchConversations,
    refetchInterval: 30_000,
  }));

  const foldersQuery = createQuery(() => ({
    queryKey: ["folders"],
    queryFn: fetchFolders,
    refetchInterval: 30_000,
  }));

  let deletingId = $state<string | null>(null);
  let foldersSectionOpen = $state(true);
  let chatsSectionOpen = $state(true);
  let renameConv = $state<ConversationSummary | null>(null);
  let renameInputValue = $state("");
  let openDropdownId = $state<string | null>(null);
  let searchQuery = $state("");
  let showArchived = $state(false);
  let selectionMode = $state(false);
  let selectedIds = $state<Record<string, boolean>>({});
  let moveTargetIds = $state<string[] | null>(null);
  let moveCurrentFolderId = $state<string | null>(null);
  let folderModalMode = $state<"create" | "edit" | null>(null);
  let editingFolder = $state<FolderInfo | null>(null);
  let folderFormName = $state("");
  let folderFormDesc = $state("");
  let folderFormWorkspacePath = $state("");
  let folderFormWorkspaceWrite = $state(false);
  let folderFormWorkspaceApproval = $state<import("../types").WorkspaceApprovalMode>("auto");
  let folderFormError = $state<string | null>(null);
  let isSavingFolder = $state(false);
  let dragOverTarget = $state<string | null>(null);
  let isBatchWorking = $state(false);
  let visibleLimit = $state(40);
  let sidebarError = $state<string | null>(null);

  const searchHitsQuery = createQuery(() => ({
    queryKey: ["conversationSearch", searchQuery.trim(), showArchived],
    queryFn: () => searchConversations(searchQuery.trim(), showArchived),
    enabled: searchQuery.trim().length >= 2,
    staleTime: 5_000,
  }));

  let snippetByConvId = $derived.by(() => {
    const map = new Map<string, string>();
    for (const hit of searchHitsQuery.data ?? []) {
      if (!map.has(hit.conversationId) && hit.snippet) {
        map.set(hit.conversationId, hit.snippet);
      }
    }
    return map;
  });

  let archivedCount = $derived(
    (convsQuery.data ?? []).filter((c) => c.isArchived).length,
  );

  let folders = $derived(foldersQuery.data ?? []);

  let filteredAllConversations = $derived(
    filterSidebarConversations(
      convsQuery.data ?? [],
      showArchived,
      searchQuery,
      searchHitsQuery.data ?? [],
    ),
  );

  let groupedConversations = $derived(
    groupConversationsByFolder(filteredAllConversations, showArchived),
  );

  let folderConversationsMap = $derived(
    groupedConversations.folderConversationsMap,
  );

  let rootConversations = $derived(groupedConversations.rootConversations);

  let visibleRootConversations = $derived(
    rootConversations.slice(0, visibleLimit),
  );

  let selectedIdList = $derived(
    Object.keys(selectedIds).filter((id) => selectedIds[id]),
  );

  let longPressTimer: ReturnType<typeof setTimeout> | null = null;
  let longPressOrigin: { x: number; y: number } | null = null;
  let suppressNextClickId = $state<string | null>(null);

  function clearLongPress() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    longPressOrigin = null;
  }

  function handleConvPointerDown(
    e: PointerEvent,
    conv: ConversationSummary,
    isDisabled: boolean,
  ) {
    if (isDisabled || selectionMode || e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest("button, a, input, [role='menu']")) {
      return;
    }
    clearLongPress();
    longPressOrigin = { x: e.clientX, y: e.clientY };
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      longPressOrigin = null;
      suppressNextClickId = conv.id;
      selectionMode = true;
      selectedIds = { [conv.id]: true };
    }, 480);
  }

  function handleConvPointerMove(e: PointerEvent) {
    if (!longPressOrigin) return;
    if (Math.hypot(e.clientX - longPressOrigin.x, e.clientY - longPressOrigin.y) > 8) {
      clearLongPress();
    }
  }

  function toggleSelectConv(id: string) {
    const next = {
      ...selectedIds,
      [id]: !selectedIds[id],
    };
    selectedIds = next;
    if (selectionMode && !Object.values(next).some(Boolean)) {
      selectionMode = false;
    }
  }

  function selectAllFiltered() {
    const next: Record<string, boolean> = {};
    for (const c of filteredAllConversations) {
      next[c.id] = true;
    }
    selectedIds = next;
  }

  function openCreateFolderModal() {
    if (chatStore.isStreaming) return;
    editingFolder = null;
    folderFormName = "";
    folderFormDesc = "";
    folderFormWorkspacePath = "";
    folderFormWorkspaceWrite = false;
    folderFormWorkspaceApproval = "auto";
    folderFormError = null;
    folderModalMode = "create";
  }

  function openEditFolderModal(folder: FolderInfo) {
    if (chatStore.isStreaming) return;
    editingFolder = folder;
    folderFormName = folder.name;
    folderFormDesc = folder.description || "";
    folderFormWorkspacePath = folder.workspacePath ?? "";
    folderFormWorkspaceWrite = Boolean(folder.workspaceWriteEnabled);
    folderFormWorkspaceApproval = folder.workspaceApprovalMode ?? "auto";
    folderFormError = null;
    folderModalMode = "edit";
  }

  async function submitFolderModal(
    name: string,
    description: string,
    workspacePath: string | null = null,
    workspaceWriteEnabled: boolean = false,
    workspaceApprovalMode: import("../types").WorkspaceApprovalMode = "auto",
  ) {
    isSavingFolder = true;
    folderFormError = null;
    try {
      sidebarError = null;
      if (folderModalMode === "create") {
        const created = await createFolder({
          name,
          description,
          workspacePath,
          workspaceWriteEnabled,
          workspaceApprovalMode,
        });
        foldersSectionOpen = true;
        await queryClient.invalidateQueries({ queryKey: ["folders"] });
        chatStore.openFolder(created.id);
        onCloseMobile?.();
      } else if (folderModalMode === "edit" && editingFolder) {
        await updateFolder(editingFolder.id, {
          name,
          description,
          workspacePath,
          workspaceWriteEnabled,
          workspaceApprovalMode,
        });
        await queryClient.invalidateQueries({ queryKey: ["folders"] });
        await queryClient.invalidateQueries({ queryKey: ["conversations"] });
        await chatStore.refreshWorkspaceFiles();
      }
      folderModalMode = null;
      editingFolder = null;
    } catch (err) {
      folderFormError = (err as Error).message || "Failed to save folder.";
    } finally {
      isSavingFolder = false;
    }
  }

  async function handleToggleFolderExpand(folder: FolderInfo) {
    const nextExpanded = !folder.isExpanded;
    const prevFolders = queryClient.getQueryData<FolderInfo[]>(["folders"]);
    queryClient.setQueryData<FolderInfo[]>(["folders"], (old) =>
      old ? old.map((f) => (f.id === folder.id ? { ...f, isExpanded: nextExpanded } : f)) : old,
    );
    try {
      await updateFolder(folder.id, { isExpanded: nextExpanded });
    } catch (err) {
      if (prevFolders) {
        queryClient.setQueryData(["folders"], prevFolders);
      }
      sidebarError = `Failed to toggle folder: ${(err as Error).message || "Unknown error"}`;
    }
  }

  async function handleDeleteFolder(folder: FolderInfo) {
    if (chatStore.isStreaming) return;
    const confirmed = await confirmStore.confirm({
      title: "Delete Folder",
      message: `Delete folder "${folder.name}"? Conversations inside will be kept in Chats.`,
      confirmText: "Delete",
      confirmStyle: "danger",
      cancelText: "Cancel",
      cancelStyle: "ghost",
      cancelOutline: true,
    });
    if (!confirmed) return;
    try {
      sidebarError = null;
      await deleteFolder(folder.id);
      if (chatStore.activeFolderId === folder.id) {
        chatStore.newConversation();
      }
      await queryClient.invalidateQueries({ queryKey: ["folders"] });
      await queryClient.invalidateQueries({ queryKey: ["conversations"] });
      await chatStore.refreshWorkspaceFiles();
    } catch (err) {
      sidebarError = `Failed to delete folder: ${(err as Error).message || "Unknown error"}`;
    }
  }

  function openMoveModal(ids: string[], currentFolderId: string | null = null) {
    if (chatStore.isStreaming || ids.length === 0) return;
    moveTargetIds = ids;
    moveCurrentFolderId = currentFolderId;
  }

  async function moveConversationsToFolder(ids: string[], folderId: string | null) {
    try {
      sidebarError = null;
      if (ids.length === 1) {
        await updateConversation(ids[0], { folderId });
      } else {
        await batchUpdateConversations(ids, "set_folder", folderId);
      }
      if (folderId) {
        const target = folders.find((f) => f.id === folderId);
        if (target && !target.isExpanded) {
          await updateFolder(folderId, { isExpanded: true });
          await queryClient.invalidateQueries({ queryKey: ["folders"] });
        }
      }
      await queryClient.invalidateQueries({ queryKey: ["conversations"] });
      if (chatStore.activeConversationId && ids.includes(chatStore.activeConversationId)) {
        chatStore.conversationFolderId = folderId;
        await chatStore.refreshWorkspaceFiles(chatStore.activeConversationId);
      }
    } catch (err) {
      sidebarError = `Failed to move conversation: ${(err as Error).message || "Unknown error"}`;
    }
  }

  async function submitMoveModal(folderId: string | null) {
    const ids = moveTargetIds;
    moveTargetIds = null;
    if (!ids || ids.length === 0) return;
    await moveConversationsToFolder(ids, folderId);
    if (selectionMode) {
      selectedIds = {};
      selectionMode = false;
    }
  }

  async function handleQuickCreateFolderFromMove(name: string): Promise<FolderInfo | null> {
    try {
      const created = await createFolder({ name, description: "" });
      foldersSectionOpen = true;
      await queryClient.invalidateQueries({ queryKey: ["folders"] });
      return created;
    } catch (err) {
      sidebarError = `Failed to create folder: ${(err as Error).message || "Unknown error"}`;
      return null;
    }
  }

  function handleConvDragStart(e: DragEvent, conv: ConversationSummary) {
    if (chatStore.isStreaming || !e.dataTransfer) return;
    const idsToDrag =
      selectionMode && selectedIds[conv.id] && selectedIdList.length > 0
        ? selectedIdList
        : [conv.id];
    e.dataTransfer.setData("application/x-blombrain-conv", JSON.stringify(idsToDrag));
    e.dataTransfer.effectAllowed = "move";
  }

  function handleFolderDragOver(e: DragEvent, targetKey: string) {
    if (!e.dataTransfer?.types?.includes("application/x-blombrain-conv")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    dragOverTarget = targetKey;
  }

  function handleFolderDragLeave(targetKey: string) {
    if (dragOverTarget === targetKey) {
      dragOverTarget = null;
    }
  }

  async function handleFolderDrop(e: DragEvent, folderId: string | null) {
    dragOverTarget = null;
    const raw = e.dataTransfer?.getData("application/x-blombrain-conv");
    if (!raw) return;
    e.preventDefault();
    try {
      const ids = JSON.parse(raw);
      if (Array.isArray(ids) && ids.length > 0) {
        await moveConversationsToFolder(ids, folderId);
        if (selectionMode) {
          selectedIds = {};
          selectionMode = false;
        }
      }
    } catch { }
  }

  async function handleBatchAction(action: "archive" | "unarchive" | "delete") {
    const ids = selectedIdList;
    if (ids.length === 0 || isBatchWorking || chatStore.isStreaming) return;
    if (action === "delete") {
      const confirmed = await confirmStore.confirm({
        title: `Delete ${ids.length} Conversation${ids.length === 1 ? "" : "s"}`,
        message: `Are you sure you want to permanently delete ${ids.length} selected conversation${ids.length === 1 ? "" : "s"}?`,
        confirmText: "Delete",
        confirmStyle: "danger",
        cancelText: "Cancel",
        cancelStyle: "ghost",
        cancelOutline: true,
      });
      if (!confirmed) return;
    }

    isBatchWorking = true;
    try {
      sidebarError = null;
      await batchUpdateConversations(ids, action);
      if (action === "delete") {
        for (const id of ids) {
          chatStore.clearDraft(id);
          chatStore.clearQueuedMessages(id);
        }
        if (chatStore.activeConversationId && ids.includes(chatStore.activeConversationId)) {
          chatStore.newConversation();
        }
      }
      selectedIds = {};
      selectionMode = false;
      await queryClient.invalidateQueries({ queryKey: ["conversations"] });
    } catch (err) {
      sidebarError = `Batch action failed: ${(err as Error).message || "Unknown error"}`;
    } finally {
      isBatchWorking = false;
    }
  }

  async function handleTogglePin(conv: ConversationSummary) {
    try {
      sidebarError = null;
      await updateConversation(conv.id, { isPinned: !conv.isPinned });
      await queryClient.invalidateQueries({ queryKey: ["conversations"] });
    } catch (err) {
      sidebarError = `Failed to pin conversation: ${(err as Error).message}`;
    }
  }

  async function handleToggleArchive(conv: ConversationSummary) {
    try {
      sidebarError = null;
      await updateConversation(conv.id, { isArchived: !conv.isArchived });
      await queryClient.invalidateQueries({ queryKey: ["conversations"] });
    } catch (err) {
      sidebarError = `Failed to archive conversation: ${(err as Error).message}`;
    }
  }

  async function handleExportConversation(conv: ConversationSummary, format: "md" | "json") {
    try {
      sidebarError = null;
      const base = sanitizeExportBaseName(conv.title);
      await triggerDownload(exportConversationUrl(conv.id, format), `${base}.${format}`);
    } catch (err) {
      sidebarError = `Failed to export conversation: ${(err as Error).message}`;
    }
  }

  function handleConvAction(conv: ConversationSummary, val: ConversationRowAction) {
    if (val === "select") {
      selectionMode = true;
      selectedIds = { [conv.id]: true };
    } else if (val === "pin") handleTogglePin(conv);
    else if (val === "rename") openRenameModal(conv);
    else if (val === "folder") openMoveModal([conv.id], conv.folderId ?? null);
    else if (val === "archive") handleToggleArchive(conv);
    else if (val === "export_md") handleExportConversation(conv, "md");
    else if (val === "export_json") handleExportConversation(conv, "json");
    else if (val === "delete") handleDelete(conv);
  }

  function handleOpenFolder(folderId: string) {
    chatStore.openFolder(folderId);
    onCloseMobile?.();
  }

  function handleDropdownOpenChange(id: string, open: boolean) {
    if (open) openDropdownId = id;
    else if (openDropdownId === id) openDropdownId = null;
  }

  function handleSelectConv(conv: ConversationSummary) {
    if (chatStore.isStreaming) return;
    chatStore.loadConversation(conv);
    onCloseMobile?.();
  }

  function handleNewChat() {
    if (chatStore.isStreaming) return;
    chatStore.newConversation();
    onCloseMobile?.();
  }

  function openRenameModal(conv: ConversationSummary) {
    if (chatStore.isStreaming) return;
    renameConv = conv;
    renameInputValue = conv.title;
  }

  async function submitRename(newTitle: string) {
    if (!renameConv) return;
    const conv = renameConv;
    renameConv = null;

    const trimmed = newTitle.trim();
    if (trimmed && trimmed !== conv.title) {
      try {
        sidebarError = null;
        await updateConversation(conv.id, { title: trimmed });
        if (chatStore.activeConversationId === conv.id) {
          chatStore.activeConversationTitle = trimmed;
        }
        await queryClient.invalidateQueries({ queryKey: ["conversations"] });
      } catch (err) {
        console.error("Failed to rename conversation", err);
        sidebarError = `Failed to rename conversation: ${(err as Error).message || "Unknown error"}`;
      }
    }
  }

  async function handleDelete(conv: ConversationSummary) {
    if (deletingId || chatStore.isStreaming) return;
    const confirmed = await confirmStore.confirm({
      title: "Delete Conversation",
      message: `Are you sure you want to delete "${conv.title}"?`,
      confirmText: "Delete",
      confirmStyle: "danger",
      cancelText: "Cancel",
      cancelStyle: "ghost",
      cancelOutline: true,
    });
    if (!confirmed) return;
    deletingId = conv.id;
    try {
      await deleteConversation(conv.id);
      chatStore.clearDraft(conv.id);
      if (chatStore.activeConversationId === conv.id) {
        chatStore.newConversation();
      }
      await queryClient.invalidateQueries({ queryKey: ["conversations"] });
    } finally {
      deletingId = null;
    }
  }

  let now = $state(Date.now());

  onMount(() => {
    const interval = setInterval(() => {
      now = Date.now();
    }, 10_000);
    return () => clearInterval(interval);
  });

  function formatAge(ts: number): string {
    const diffMs = now - ts;
    const mins = Math.floor(diffMs / 60_000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  }
</script>

<aside
  class="relative flex h-full shrink-0 flex-col border-r border-line bg-bg-inset transition-all duration-300 ease-in-out overflow-hidden {collapsed
    ? 'w-14'
    : 'w-64'}"
>
  <!-- Header -->
  <div
    data-tauri-drag-region={desktopWindow.isTauri ? "deep" : undefined}
    class="flex items-center h-14 shrink-0 px-3 justify-between overflow-hidden"
  >
    <div class="flex items-center overflow-hidden">
      {#if onToggleSidebar && collapsed}
        <button
          onclick={onToggleSidebar}
          aria-label="Expand sidebar"
          title="Expand sidebar"
          class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-fg-muted transition-colors cursor-pointer hover:bg-bg-elevated hover:text-fg"
        >
          <Logo class="h-5 w-5" />
        </button>
      {:else}
        <div
          class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-fg-muted"
        >
          <Logo class="h-5 w-5" />
        </div>
      {/if}
      <div
        inert={collapsed}
        aria-hidden={collapsed}
        class="overflow-hidden transition-all duration-300 ease-in-out {collapsed
          ? 'max-w-0 opacity-0'
          : 'max-w-30 opacity-100'}"
      >
        <span class="text-base font-semibold text-fg whitespace-nowrap pl-1">
          Blombrain
        </span>
      </div>
    </div>

    <div
      inert={collapsed}
      aria-hidden={collapsed}
      class="flex items-center transition-all duration-300 ease-in-out overflow-hidden {collapsed
        ? 'max-w-0 opacity-0'
        : 'max-w-10 opacity-100'}"
    >
      {#if onToggleSidebar}
        <button
          onclick={onToggleSidebar}
          aria-label="Collapse sidebar"
          class="hidden md:flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fg-muted cursor-pointer hover:bg-bg-elevated hover:text-fg ml-1"
        >
          <PanelLeftClose size={16} />
        </button>
      {/if}
      {#if onCloseMobile}
        <button
          onclick={onCloseMobile}
          aria-label="Close sidebar"
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fg-muted md:hidden cursor-pointer hover:bg-bg-elevated hover:text-fg ml-1"
        >
          <X size={15} />
        </button>
      {/if}
    </div>
  </div>

  <!-- New Chat Button -->
  <div class="px-3 mt-1 mb-3 shrink-0">
    <button
      onclick={handleNewChat}
      disabled={chatStore.isStreaming}
      class="flex items-center h-9 w-full rounded-lg transition-all duration-300 cursor-pointer disabled:pointer-events-none disabled:opacity-40 overflow-hidden {collapsed
        ? 'border border-transparent bg-transparent shadow-none'
        : 'border border-line bg-bg-elevated shadow-xs hover:bg-bg-hover hover:border-line-strong'}"
    >
      <div class="w-8 h-full shrink-0 flex items-center justify-center">
        <SquarePen
          size={16}
          class="transition-colors duration-300 {collapsed
            ? 'text-fg hover:text-accent'
            : 'text-accent'}"
        />
      </div>
      <div
        class="overflow-hidden transition-all duration-300 ease-in-out {collapsed
          ? 'max-w-0 opacity-0'
          : 'max-w-30 opacity-100'}"
      >
        <span class="text-xs font-medium text-fg whitespace-nowrap pr-3"
          >New Chat</span
        >
      </div>
    </button>
  </div>

  <!-- Middle Content: Conversations & Backends -->
  <div
    inert={collapsed}
    aria-hidden={collapsed}
    class="flex-1 flex flex-col overflow-hidden transition-opacity duration-300 {collapsed
      ? 'opacity-0 pointer-events-none'
      : 'opacity-100 pointer-events-auto'}"
  >
    <!-- Conversations & Folders -->
    <div class="flex-1 overflow-y-auto overscroll-contain px-2 py-1 w-64">
      {#if sidebarError}
        <div
          role="alert"
          class="mx-1 mb-2 flex items-center justify-between gap-1.5 rounded-md border border-danger/40 bg-danger/10 px-2 py-1 text-[11px] text-danger"
        >
          <span class="truncate">{sidebarError}</span>
          <button
            type="button"
            onclick={() => (sidebarError = null)}
            aria-label="Dismiss error"
            class="shrink-0 hover:opacity-80 cursor-pointer"
          >
            <X size={11} />
          </button>
        </div>
      {/if}

      {#if archivedCount > 0 || showArchived || (convsQuery.data ?? []).length > 0 || searchQuery.trim() !== ""}
        <div class="mx-1 mb-2.5 flex items-center gap-1.5">
          {#if archivedCount > 0 || showArchived}
            <button
              type="button"
              onclick={() => (showArchived = !showArchived)}
              aria-label={showArchived ? "Show active conversations" : "Show archived conversations"}
              aria-pressed={showArchived}
              title={showArchived ? "Show active conversations" : "Show archived conversations"}
              class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition-colors cursor-pointer {showArchived
                ? 'border-accent bg-accent/15 text-accent'
                : 'border-line bg-bg text-fg-muted hover:bg-bg-hover hover:text-fg'}"
            >
              <Archive size={13} />
            </button>
          {/if}
          {#if (convsQuery.data ?? []).length > 0 || searchQuery.trim() !== ""}
            <div class="flex flex-1 min-w-0 items-center gap-1.5 rounded-lg border border-line bg-bg px-2.5 py-1 h-7">
              <Search size={12} class="text-fg-subtle shrink-0" />
              <input
                type="text"
                bind:value={searchQuery}
                placeholder="Filter conversations…"
                aria-label="Filter conversations"
                class="w-full bg-transparent text-xs text-fg placeholder:text-fg-subtle focus:outline-none"
              />
              {#if searchQuery}
                <button
                  type="button"
                  onclick={() => (searchQuery = "")}
                  aria-label="Clear filter"
                  class="text-fg-subtle hover:text-fg cursor-pointer"
                >
                  <X size={11} />
                </button>
              {/if}
            </div>
          {:else}
            <div class="flex-1"></div>
          {/if}
        </div>
      {/if}

      {#if selectionMode}
        <div
          class="mx-1 mb-2 flex items-center justify-between gap-1 rounded-lg border border-accent/35 bg-accent/10 px-2 py-1.5 text-[11px]"
        >
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="font-semibold text-fg tabular-nums">
              {selectedIdList.length} selected
            </span>
            <button
              type="button"
              onclick={selectAllFiltered}
              class="text-[10px] text-accent hover:underline cursor-pointer"
            >
              All
            </button>
            {#if selectedIdList.length > 0}
              <button
                type="button"
                onclick={() => {
                  selectedIds = {};
                  selectionMode = false;
                }}
                class="text-[10px] text-fg-muted hover:underline cursor-pointer"
              >
                Clear
              </button>
            {/if}
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onclick={() => openMoveModal(selectedIdList)}
              disabled={selectedIdList.length === 0 || isBatchWorking}
              aria-label="Move selected to folder"
              title="Move selected to folder"
              class="rounded p-1 text-fg-muted hover:bg-bg-elevated hover:text-fg disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
            >
              <Folder size={12} />
            </button>
            <button
              type="button"
              onclick={() => handleBatchAction(showArchived ? "unarchive" : "archive")}
              disabled={selectedIdList.length === 0 || isBatchWorking}
              aria-label={showArchived ? "Unarchive selected" : "Archive selected"}
              title={showArchived ? "Unarchive selected" : "Archive selected"}
              class="rounded p-1 text-fg-muted hover:bg-bg-elevated hover:text-fg disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
            >
              <Archive size={12} />
            </button>
            <button
              type="button"
              onclick={() => handleBatchAction("delete")}
              disabled={selectedIdList.length === 0 || isBatchWorking}
              aria-label="Delete selected"
              title="Delete selected"
              class="rounded p-1 text-fg-muted hover:bg-danger/15 hover:text-danger disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
            >
              <Trash2 size={12} />
            </button>
          </div>
        </div>
      {/if}

      <!-- Collapsible Folders Section -->
      {#if !showArchived}
        <SidebarFoldersSection
          {folders}
          {folderConversationsMap}
          {searchQuery}
          {foldersSectionOpen}
          {dragOverTarget}
          activeFolderId={chatStore.activeFolderId}
          activeConversationId={chatStore.activeConversationId}
          isStreaming={chatStore.isStreaming}
          {selectionMode}
          {selectedIds}
          {openDropdownId}
          {deletingId}
          {snippetByConvId}
          alwaysShowActions={Boolean(onCloseMobile)}
          {suppressNextClickId}
          {formatAge}
          onToggleSection={() => (foldersSectionOpen = !foldersSectionOpen)}
          onCreateFolder={openCreateFolderModal}
          onToggleFolderExpand={handleToggleFolderExpand}
          onOpenFolder={handleOpenFolder}
          onEditFolder={openEditFolderModal}
          onDeleteFolder={handleDeleteFolder}
          onFolderDragOver={handleFolderDragOver}
          onFolderDragLeave={handleFolderDragLeave}
          onFolderDrop={handleFolderDrop}
          onConsumeSuppressClick={() => (suppressNextClickId = null)}
          onSelectConv={handleSelectConv}
          onToggleSelectConv={toggleSelectConv}
          onDropdownOpenChange={handleDropdownOpenChange}
          onConvAction={handleConvAction}
          onConvDragStart={handleConvDragStart}
          onConvPointerDown={handleConvPointerDown}
          onConvPointerMove={handleConvPointerMove}
          onConvPointerCancelOrUp={clearLongPress}
        />
      {/if}

      <!-- Collapsible Chats Section -->
      <div
        ondragover={(e) => !showArchived && handleFolderDragOver(e, "__unfiled__")}
        ondragleave={() => handleFolderDragLeave("__unfiled__")}
        ondrop={(e) => !showArchived && handleFolderDrop(e, null)}
        role="region"
        aria-label={showArchived ? "Archived Chats" : "Chats"}
        class="rounded-lg transition-colors {dragOverTarget === '__unfiled__'
          ? 'ring-1 ring-accent bg-accent/10'
          : ''}"
      >
        <div class="mb-1 flex items-center justify-between gap-2 px-2">
          <button
            type="button"
            onclick={() => (chatsSectionOpen = !chatsSectionOpen)}
            class="flex items-center gap-1 text-[11px] font-semibold tracking-wider text-fg-subtle uppercase hover:text-fg transition-colors cursor-pointer truncate"
          >
            <ChevronRight
              size={11}
              class="shrink-0 transition-transform duration-200 {chatsSectionOpen ? 'rotate-90' : ''}"
            />
            <span class="truncate">
              {showArchived ? "Archived Chats" : "Chats"}
            </span>
          </button>
          {#if rootConversations.length > 0}
            <span class="text-[10px] font-mono tabular-nums text-fg-subtle shrink-0">
              {rootConversations.length.toLocaleString()}
            </span>
          {/if}
        </div>

        {#if chatsSectionOpen}
          <div transition:slide={{ duration: 200 }}>
          {#if convsQuery.isLoading}
            <p class="px-2 text-xs text-fg-muted">Loading…</p>
          {:else if convsQuery.isError}
            <p class="px-2 text-xs text-danger">Couldn't load conversations.</p>
          {:else if (convsQuery.data ?? []).length === 0}
            <p
              class="rounded-lg border border-dashed border-line px-3 py-3 text-xs text-fg-muted mx-1"
            >
              No conversations yet. Send a message to start one.
            </p>
          {:else if rootConversations.length === 0}
            <p class="px-2 py-2 text-xs text-fg-subtle">
              {searchQuery.trim()
                ? `No matching chats for "${searchQuery}".`
                : showArchived
                  ? "No archived chats."
                  : "All chats are filed in folders."}
            </p>
          {:else}
            <ul class="flex flex-col gap-0.5">
              {#each visibleRootConversations as conv (conv.id)}
                {@const isActive = chatStore.activeConversationId === conv.id}
                <SidebarConversationRow
                  {conv}
                  {isActive}
                  isMenuOpen={openDropdownId === conv.id}
                  isDisabled={chatStore.isStreaming && !isActive}
                  isStreaming={chatStore.isStreaming}
                  {selectionMode}
                  isChecked={Boolean(selectedIds[conv.id])}
                  searchSnippet={snippetByConvId.get(conv.id)}
                  showSnippet={searchQuery.trim().length >= 2}
                  alwaysShowActions={Boolean(onCloseMobile)}
                  isDeleting={deletingId === conv.id}
                  ageLabel={formatAge(conv.updatedAt)}
                  suppressNextClick={suppressNextClickId === conv.id}
                  onConsumeSuppressClick={() => (suppressNextClickId = null)}
                  onSelect={handleSelectConv}
                  onToggleSelect={toggleSelectConv}
                  onDropdownOpenChange={handleDropdownOpenChange}
                  onAction={handleConvAction}
                  onDragStart={handleConvDragStart}
                  onPointerDown={handleConvPointerDown}
                  onPointerMove={handleConvPointerMove}
                  onPointerCancelOrUp={clearLongPress}
                />
              {/each}
            </ul>
            {#if rootConversations.length > visibleLimit}
              <button
                type="button"
                onclick={() => (visibleLimit += 40)}
                class="mt-1.5 w-full rounded-lg border border-line bg-bg py-1.5 text-center text-[11px] font-medium text-fg-muted hover:bg-bg-elevated hover:text-fg transition-colors cursor-pointer"
              >
                Show more ({rootConversations.length - visibleLimit} remaining)
              </button>
            {/if}
          {/if}
          </div>
        {/if}
      </div>
    </div>

    <!-- Collapsible Backends section -->
    <SidebarBackendsSection onError={(msg) => (sidebarError = msg)} />
  </div>

  <!-- Footer -->
  <div class="border-t border-line px-3 py-2.5 shrink-0">
    <button
      onclick={onOpenSettings}
      aria-label="Settings"
      title="Settings"
      class="flex items-center h-8 w-full rounded-md text-xs text-fg-muted transition-colors cursor-pointer hover:bg-bg-elevated hover:text-fg overflow-hidden"
    >
      <div class="w-8 h-full shrink-0 flex items-center justify-center">
        <Settings size={16} />
      </div>
      <div
        class="overflow-hidden transition-all duration-300 ease-in-out {collapsed
          ? 'max-w-0 opacity-0'
          : 'max-w-[120px] opacity-100'}"
      >
        <span class="font-medium whitespace-nowrap pr-2">Settings</span>
      </div>
    </button>
  </div>
</aside>

<TextInputModal
  isOpen={renameConv !== null}
  title="Rename Conversation"
  label="Conversation Name"
  bind:value={renameInputValue}
  onsubmit={submitRename}
  onclose={() => (renameConv = null)}
/>

<FolderModal
  isOpen={folderModalMode !== null}
  mode={folderModalMode ?? "create"}
  folderId={editingFolder?.id ?? null}
  bind:name={folderFormName}
  bind:description={folderFormDesc}
  bind:workspacePath={folderFormWorkspacePath}
  bind:workspaceWriteEnabled={folderFormWorkspaceWrite}
  bind:workspaceApprovalMode={folderFormWorkspaceApproval}
  error={folderFormError}
  isSaving={isSavingFolder}
  onsubmit={submitFolderModal}
  onclose={() => {
    folderModalMode = null;
    editingFolder = null;
    folderFormError = null;
  }}
/>

<MoveToFolderModal
  isOpen={moveTargetIds !== null}
  {folders}
  currentFolderId={moveCurrentFolderId}
  targetCount={moveTargetIds?.length ?? 0}
  onselect={submitMoveModal}
  oncreatefolder={handleQuickCreateFolderFromMove}
  onclose={() => (moveTargetIds = null)}
/>


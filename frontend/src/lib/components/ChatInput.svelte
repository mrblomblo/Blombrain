<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import {
    Send,
    Square,
    Paperclip,
    X,
    Mic,
    FileText,
    Wrench,
    Clock,
    Brain,
    Check,
    ChevronUp,
    ShieldCheck,
    ShieldAlert,
    ShieldOff,
    Plus,
    SlidersHorizontal,
    Loader2,
  } from "@lucide/svelte";
  import { fade, fly } from "svelte/transition";
  import { chatStore } from "../stores/chat.svelte";
  import { settingsStore } from "../stores/settings.svelte";
  import { triggerCatalogStore } from "../stores/triggerCatalog.svelte";
  import { desktopWindow } from "../stores/window.svelte";
  import { VoiceRecorder } from "../stores/voiceRecorder.svelte";
  import Button from "./ui/Button.svelte";
  import {
    fetchModels,
    fetchBuiltInTools,
    fetchMcpServers,
    fetchMcpTools,
    fetchSkills,
    fetchPromptTemplates,
  } from "../api";
  import { createQuery } from "@tanstack/svelte-query";
  import type {
    PromptTemplateInfo,
    SessionFileItem,
    SlashToolSelection,
    WorkspaceApprovalMode,
  } from "../types";
  import {
    extractPrefixTokens,
    formatTriggerToken,
  } from "../utils/inputTriggers";
  import {
    APPROVAL_MODE_OPTIONS,
    REASONING_CAPABLE_API_TYPES,
    REASONING_OPTIONS,
    formatReasoningLabel,
    getReasoningShortLabel,
    buildSlashCatalog,
    triggerKeyOf,
    filterAtItems,
    filterSlashItems,
    resolveActiveInjectedTools,
    removeSlashSelectionFromText,
    computeAllowedAccepts,
    isFileAllowed,
    getFileRejectionReason,
    decodeBase64ToUint8Array,
    type SlashCatalogItem,
  } from "../utils/chatInputHelpers";

  import MarkdownInput, { type EditorTriggerState } from "./MarkdownInput.svelte";
  import ToolsPopover from "./ToolsPopover.svelte";
  import PromptTemplatesModal from "./PromptTemplatesModal.svelte";
  import QueuedMessagesBar from "./chat-input/QueuedMessagesBar.svelte";
  import PendingAttachmentsStrip from "./chat-input/PendingAttachmentsStrip.svelte";
  import InputTriggerPopover from "./chat-input/InputTriggerPopover.svelte";
  import StopSplitButton from "./chat-input/StopSplitButton.svelte";

  let promptTemplatesModalOpen = $state(false);
  let reasoningMenuOpen = $state(false);
  let approvalMenuOpen = $state(false);
  let mobileLeftMenuOpen = $state(false);
  let mobileRightMenuOpen = $state(false);
  let toolsPopoverRef: ToolsPopover | undefined = $state();
  let triggerPopoverRef: InputTriggerPopover | undefined = $state();

  let activeApprovalMode = $derived<WorkspaceApprovalMode>(
    chatStore.effectiveWorkspaceApprovalMode ?? "auto",
  );
  let activeApprovalOption = $derived(
    APPROVAL_MODE_OPTIONS.find((o) => o.value === activeApprovalMode) ??
      APPROVAL_MODE_OPTIONS[1],
  );

  async function selectApprovalMode(mode: WorkspaceApprovalMode) {
    approvalMenuOpen = false;
    try {
      await chatStore.setConversationApprovalMode(mode);
    } catch (err) {
      console.warn("[ChatInput] failed to update per-chat approval mode:", err);
    }
  }

  let fileInput: HTMLInputElement | undefined = $state();
  let isUploading = $derived(chatStore.isUploadingDraft);
  let markdownInputRef:
    | {
        focus: () => void;
        replaceRange: (from: number, to: number, text: string) => void;
      }
    | undefined = $state();

  function handleContainerClick(e: MouseEvent) {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (
      target.closest(
        "button, input, select, textarea, a, label, [role='button'], .markdown-input-editor",
      )
    ) {
      return;
    }
    markdownInputRef?.focus();
  }

  interface Props {
    floating?: boolean;
  }

  let { floating = false }: Props = $props();

  $effect(() => {
    if (
      !mobileLeftMenuOpen &&
      !mobileRightMenuOpen &&
      !reasoningMenuOpen &&
      !approvalMenuOpen
    ) {
      return;
    }
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      mobileLeftMenuOpen = false;
      mobileRightMenuOpen = false;
      reasoningMenuOpen = false;
      approvalMenuOpen = false;
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  });

  const modelsQuery = createQuery(() => ({
    queryKey: ["models"],
    queryFn: fetchModels,
  }));

  const builtInToolsQuery = createQuery(() => ({
    queryKey: ["builtinTools"],
    queryFn: fetchBuiltInTools,
  }));

  const mcpServersQuery = createQuery(() => ({
    queryKey: ["mcpServers"],
    queryFn: fetchMcpServers,
  }));

  const mcpToolsQuery = createQuery(() => ({
    queryKey: ["mcpTools"],
    queryFn: fetchMcpTools,
    refetchInterval: 15000,
  }));

  const skillsQuery = createQuery(() => ({
    queryKey: ["skills"],
    queryFn: fetchSkills,
  }));

  const promptTemplatesQuery = createQuery(() => ({
    queryKey: ["promptTemplates"],
    queryFn: fetchPromptTemplates,
  }));

  let sessionFiles = $derived(triggerCatalogStore.sessionFiles);

  let slashCatalog = $derived.by((): SlashCatalogItem[] =>
    buildSlashCatalog({
      promptTemplates: promptTemplatesQuery.data,
      builtInTools: builtInToolsQuery.data,
      skills: skillsQuery.data,
      mcpServers: mcpServersQuery.data,
      mcpTools: mcpToolsQuery.data,
      conversationToolsEnabled: chatStore.conversationToolsEnabled,
      disabledBuiltInTools: settingsStore.disabledBuiltInTools,
      networkToolsEnabled: settingsStore.networkToolsEnabled,
      subagentsEnabled: settingsStore.subagentsEnabled,
      conversationExcludedSkills: chatStore.conversationExcludedSkills,
      conversationExcludedMcps: chatStore.conversationExcludedMcps,
    }),
  );

  $effect(() => {
    triggerCatalogStore.setSlashNames(slashCatalog.map((s) => s.name));
  });

  let activeTrigger = $state.raw<EditorTriggerState | null>(null);
  let lastTriggerKey: string | null = null;
  let dismissedTriggerKey = $state<string | null>(null);
  let highlightedIndex = $state(0);
  let prevDraftKey = chatStore.currentDraftKey;
  let uploadError = $state<string | null>(null);

  $effect(() => {
    const nextKey = chatStore.currentDraftKey;
    if (nextKey !== prevDraftKey) {
      prevDraftKey = nextKey;
      activeTrigger = null;
      lastTriggerKey = null;
      dismissedTriggerKey = null;
      highlightedIndex = 0;
      uploadError = null;
    }
  });

  let isTriggerVisible = $derived(
    Boolean(activeTrigger) &&
      triggerKeyOf(activeTrigger) !== dismissedTriggerKey,
  );

  let filteredAtItems = $derived.by(() => {
    if (!activeTrigger || activeTrigger.type !== "@") return [];
    return filterAtItems(sessionFiles, activeTrigger.query);
  });

  let filteredSlashItems = $derived.by(() => {
    if (!activeTrigger || activeTrigger.type !== "/") return [];
    return filterSlashItems(slashCatalog, activeTrigger.query);
  });

  let currentItemCount = $derived(
    activeTrigger?.type === "@"
      ? filteredAtItems.length
      : activeTrigger?.type === "/"
        ? filteredSlashItems.length
        : 0,
  );

  $effect(() => {
    // Keep highlight index in bounds whenever results change
    if (currentItemCount <= 0) {
      highlightedIndex = 0;
    } else if (highlightedIndex >= currentItemCount) {
      highlightedIndex = 0;
    }
  });

  let activeInjectedTools = $derived.by((): SlashToolSelection[] => {
    const tokens = extractPrefixTokens(chatStore.draftText, "/");
    return resolveActiveInjectedTools(
      tokens,
      chatStore.draftSlashTools,
      slashCatalog,
    );
  });

  function handleTriggerChange(trigger: EditorTriggerState | null) {
    const nextKey = triggerKeyOf(trigger);
    // Plain (non-reactive) bookkeeping so this handler can never become a
    // dependency of, or re-trigger, an effect.
    if (nextKey === lastTriggerKey) {
      // Same logical trigger; only the (unused) object identity changed.
      return;
    }
    lastTriggerKey = nextKey;
    activeTrigger = trigger;
    highlightedIndex = 0;
    if (dismissedTriggerKey !== null && nextKey !== dismissedTriggerKey) {
      dismissedTriggerKey = null;
    }
  }

  function selectAtItem(item: SessionFileItem) {
    if (!activeTrigger) return;
    const formatted = formatTriggerToken("@", item.name);
    markdownInputRef?.replaceRange(
      activeTrigger.from,
      activeTrigger.to,
      formatted,
    );
    activeTrigger = null;
    lastTriggerKey = null;
  }

  function selectSlashItem(item: SlashCatalogItem) {
    if (!activeTrigger) return;
    const formatted = formatTriggerToken("/", item.name);
    markdownInputRef?.replaceRange(
      activeTrigger.from,
      activeTrigger.to,
      formatted,
    );
    if (
      !chatStore.draftSlashTools.some(
        (s) => s.kind === item.kind && s.id === item.id,
      )
    ) {
      chatStore.draftSlashTools = [
        ...chatStore.draftSlashTools,
        { kind: item.kind, id: item.id, name: item.name },
      ];
    }
    activeTrigger = null;
    lastTriggerKey = null;
  }

  function removeSlashSelection(sel: SlashToolSelection) {
    chatStore.draftSlashTools = chatStore.draftSlashTools.filter(
      (s) => !(s.kind === sel.kind && s.id === sel.id),
    );
    chatStore.draftText = removeSlashSelectionFromText(
      chatStore.draftText,
      sel.name,
    );
  }

  function handleTriggerKeydown(key: string): boolean {
    if (!isTriggerVisible || !activeTrigger) return false;

    if (key === "Escape") {
      dismissedTriggerKey = triggerKeyOf(activeTrigger);
      return true;
    }

    if (currentItemCount === 0) {
      return false;
    }

    if (key === "ArrowDown") {
      highlightedIndex = (highlightedIndex + 1) % currentItemCount;
      queueMicrotask(() => triggerPopoverRef?.scrollHighlightedIntoView());
      return true;
    }

    if (key === "ArrowUp") {
      highlightedIndex =
        (highlightedIndex - 1 + currentItemCount) % currentItemCount;
      queueMicrotask(() => triggerPopoverRef?.scrollHighlightedIntoView());
      return true;
    }

    if (key === "Enter" || key === "Tab") {
      if (activeTrigger.type === "@") {
        const item = filteredAtItems[highlightedIndex];
        if (item) selectAtItem(item);
      } else if (activeTrigger.type === "/") {
        const item = filteredSlashItems[highlightedIndex];
        if (item) selectSlashItem(item);
      }
      return true;
    }

    return false;
  }

  let selectedModelInfo = $derived(
    chatStore.selectedModel && modelsQuery.data
      ? modelsQuery.data.find((m) => m.id === chatStore.selectedModel)
      : undefined,
  );

  let supportsOnFlyReasoning = $derived(
    Boolean(
      selectedModelInfo?.backendApiType &&
        REASONING_CAPABLE_API_TYPES.has(selectedModelInfo.backendApiType),
    ),
  );

  let activeReasoningOverride = $derived(
    chatStore.conversationSamplingOverrides?.reasoningEffort ?? "",
  );

  let activeReasoningShortLabel = $derived(
    getReasoningShortLabel(activeReasoningOverride),
  );

  function selectReasoningEffort(val: string) {
    reasoningMenuOpen = false;
    chatStore.updateSessionOverrides({
      samplingOverrides: {
        ...chatStore.conversationSamplingOverrides,
        reasoningEffort: val || null,
      },
    });
  }

  let allowedAccepts = $derived(computeAllowedAccepts(selectedModelInfo));

  async function handleSend() {
    if (
      (!chatStore.draftText.trim() && chatStore.pendingAttachments.length === 0) ||
      isUploading
    )
      return;
    const toSend = chatStore.draftText;
    const injected =
      activeInjectedTools.length > 0 ? [...activeInjectedTools] : undefined;
    activeTrigger = null;
    lastTriggerKey = null;
    dismissedTriggerKey = null;
    if (chatStore.isStreaming || chatStore.activeEditingQueuedItem) {
      chatStore.enqueueMessage(toSend, injected);
      return;
    }
    await chatStore.send(toSend, injected);
  }

  let isDragging = $state(false);
  let dragCounter = 0;

  function isFileDragEvent(e: DragEvent): boolean {
    const types = e.dataTransfer?.types;
    if (!types) return false;
    return Array.from(types).includes("Files");
  }

  function handleDragEnter(e: DragEvent) {
    if (!isFileDragEvent(e)) return;
    e.preventDefault();
    if (isUploading) return;
    dragCounter++;
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = "copy";
    }
    isDragging = true;
  }

  function handleDragOver(e: DragEvent) {
    if (!isFileDragEvent(e)) return;
    e.preventDefault();
    if (isUploading) return;
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = "copy";
    }
  }

  function handleDragLeave(e: DragEvent) {
    if (!isDragging && dragCounter === 0) return;
    e.preventDefault();
    dragCounter--;
    if (dragCounter <= 0) {
      dragCounter = 0;
      isDragging = false;
    }
  }

  async function processFilesForUpload(allFiles: File[]) {
    if (allFiles.length === 0 || isUploading) return;
    const allowed: File[] = [];
    const rejectedReasons: string[] = [];
    for (const file of allFiles) {
      if (isFileAllowed(file, allowedAccepts)) {
        allowed.push(file);
      } else {
        rejectedReasons.push(getFileRejectionReason(file, selectedModelInfo));
      }
    }

    if (rejectedReasons.length > 0) {
      uploadError = rejectedReasons.join(" ");
    } else {
      uploadError = null;
    }

    if (allowed.length === 0) return;

    const targetKey = chatStore.currentDraftKey;
    const targetConvId = chatStore.activeConversationId;
    for (const file of allowed) {
      try {
        await chatStore.addAttachment(file, targetKey, targetConvId);
      } catch (err) {
        if (chatStore.currentDraftKey === targetKey) {
          uploadError = `Failed to upload "${file.name}": ${(err as Error).message || "Unknown error"}`;
        }
      }
    }
  }

  async function handleDrop(e: DragEvent) {
    e.preventDefault();
    dragCounter = 0;
    isDragging = false;
    if (isUploading) return;
    if (!e.dataTransfer?.files || e.dataTransfer.files.length === 0) return;
    await processFilesForUpload(Array.from(e.dataTransfer.files));
  }

  onMount(() => {
    if (!desktopWindow.isTauri) return;
    const win = window as any;

    const onDragState = (state: "enter" | "leave") => {
      if (isUploading) return;
      isDragging = state === "enter";
      if (state === "leave") dragCounter = 0;
    };

    const onDragDrop = async (paths: string[]) => {
      dragCounter = 0;
      isDragging = false;
      if (!Array.isArray(paths) || paths.length === 0 || isUploading) return;
      const invoke = win.__TAURI_INTERNALS__?.invoke;
      if (!invoke) return;
      try {
        const items = (await invoke("read_dropped_files", { paths })) as Array<{
          name: string;
          mimeType: string;
          base64: string;
        }>;
        const files = (items || []).map(
          (item) =>
            new File(
              [decodeBase64ToUint8Array(item.base64) as BlobPart],
              item.name,
              {
                type: item.mimeType || "application/octet-stream",
              },
            ),
        );
        await processFilesForUpload(files);
      } catch (err) {
        uploadError = `Failed to read dropped files: ${(err as Error)?.message || "Unknown error"}`;
      }
    };

    win.__blombrainDragState = onDragState;
    win.__blombrainDragDrop = onDragDrop;

    return () => {
      if (win.__blombrainDragState === onDragState) delete win.__blombrainDragState;
      if (win.__blombrainDragDrop === onDragDrop) delete win.__blombrainDragDrop;
    };
  });

  async function handleFileSelect(e: Event) {
    const input = e.target as HTMLInputElement;
    if (!input.files || input.files.length === 0) return;
    await processFilesForUpload(Array.from(input.files));
    input.value = "";
  }

  const voiceRecorder = new VoiceRecorder({
    getCurrentDraftKey: () => chatStore.currentDraftKey,
    getSelectedModel: () => chatStore.selectedModel,
    appendDraftText: (key, text) => chatStore.appendDraftText(key, text),
    getSttProvider: () => settingsStore.sttProvider,
    isTauri: () => desktopWindow.isTauri,
    onError: (msg) => {
      uploadError = msg;
    },
  });

  onDestroy(() => {
    voiceRecorder.destroy();
  });
</script>

<div class="relative {floating ? 'w-full sm:px-6' : 'sm:px-6 sm:pb-3'}">
  {#if !floating}
    <div
      class="pointer-events-none absolute inset-x-0 bottom-0 top-20 z-0 bg-linear-to-t from-bg-inset via-bg-inset/85 to-transparent"
    ></div>
  {/if}
  <div
    class="relative z-10 mx-auto flex max-w-3xl lg:max-w-4xl xl:max-w-5xl flex-col gap-2"
  >
    {#if uploadError}
      <div
        role="alert"
        class="flex items-center justify-between gap-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-1.5 text-xs text-danger"
      >
        <span>{uploadError}</span>
        <button
          type="button"
          onclick={() => (uploadError = null)}
          aria-label="Dismiss upload error"
          class="shrink-0 rounded-sm p-0.5 hover:bg-danger/20 cursor-pointer"
        >
          <X size={13} />
        </button>
      </div>
    {/if}

    <!-- Queued Follow-Up Messages -->
    <QueuedMessagesBar
      queuedMessages={chatStore.queuedMessages}
      onClearAll={() => chatStore.clearQueuedMessages()}
      onCancelEdit={() => chatStore.cancelEditQueuedMessage()}
      onEdit={(id) => chatStore.editQueuedMessage(id)}
      onRemove={(id) => chatStore.removeQueuedMessage(id)}
    />

    <!-- Attachment Thumbnails -->
    <PendingAttachmentsStrip
      attachments={chatStore.pendingAttachments}
      {isUploading}
      onSelect={(att) => (chatStore.selectedAttachment = att)}
      onRemove={(id) => chatStore.removeAttachment(id)}
    />

    <!-- Main Input Box -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <div
      ondragenter={handleDragEnter}
      ondragover={handleDragOver}
      ondragleave={handleDragLeave}
      ondrop={handleDrop}
      onclick={handleContainerClick}
      class="input-container @container relative flex flex-col {floating
        ? 'rounded-xl border'
        : 'sm:rounded-xl border-t sm:border'}
     bg-bg-elevated p-2.5 cursor-text hover:border-accent transition-all duration-150
     {isDragging ? 'border-accent!' : ''} {floating
        ? 'shadow-lg'
        : 'shadow-sm'}"
    >
      {#if mobileRightMenuOpen}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <div
          class="fixed inset-0 z-40 @[460px]:hidden"
          onclick={() => (mobileRightMenuOpen = false)}
        ></div>
        <div
          role="menu"
          aria-label="Input controls"
          data-input-right-overflow-menu
          transition:fly={{ y: 6, duration: 140 }}
          class="absolute bottom-full left-2 right-2 mb-2 z-50 max-h-[65dvh] overflow-y-auto rounded-xl border border-line bg-bg-elevated p-2.5 shadow-2xl space-y-2.5 text-xs @[460px]:hidden"
        >
          {#if supportsOnFlyReasoning}
            <div class="space-y-1.5">
              <div class="flex items-center gap-1.5 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-fg-subtle">
                <Brain size={11} />
                <span>Reasoning Effort</span>
              </div>
              <div class="flex flex-wrap gap-1.5 px-1">
                {#each REASONING_OPTIONS as opt (opt.value)}
                  {@const isSelected = activeReasoningOverride === opt.value}
                  <button
                    type="button"
                    onclick={() => {
                      selectReasoningEffort(opt.value);
                      mobileRightMenuOpen = false;
                    }}
                    class="rounded-md border px-2.5 py-1 text-[11px] transition-colors cursor-pointer {isSelected
                      ? 'border-accent bg-accent/15 text-accent font-medium'
                      : 'border-line bg-bg text-fg-muted hover:text-fg hover:bg-bg-hover'}"
                  >
                    {opt.value === "" ? "Default" : opt.label}
                  </button>
                {/each}
              </div>
            </div>
            <div class="h-px bg-line/70"></div>
          {/if}

          <div class="space-y-1">
            <div class="px-1.5 text-[10px] font-semibold uppercase tracking-wider text-fg-subtle">
              Approval Prompts (This Chat)
            </div>
            {#each APPROVAL_MODE_OPTIONS as opt (opt.value)}
              {@const isSelected = activeApprovalMode === opt.value}
              <button
                type="button"
                role="menuitemradio"
                aria-checked={isSelected}
                onclick={() => {
                  selectApprovalMode(opt.value);
                  mobileRightMenuOpen = false;
                }}
                class="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-2 text-left transition-colors cursor-pointer {isSelected
                  ? opt.value === 'never'
                    ? 'bg-warning/15 text-warning font-medium'
                    : 'bg-accent/15 text-accent font-medium'
                  : 'text-fg hover:bg-bg-hover'}"
              >
                <span class="flex items-center gap-2 min-w-0">
                  {#if opt.value === "ask"}
                    <ShieldCheck size={14} class="shrink-0 {isSelected ? 'text-accent' : 'text-fg-muted'}" />
                  {:else if opt.value === "never"}
                    <ShieldOff size={14} class="shrink-0 {isSelected ? 'text-warning' : 'text-warning/80'}" />
                  {:else}
                    <ShieldAlert size={14} class="shrink-0 {isSelected ? 'text-accent' : 'text-fg-muted'}" />
                  {/if}
                  <span class="truncate">{opt.label}</span>
                </span>
                {#if isSelected}
                  <Check size={13} class="shrink-0 {opt.value === 'never' ? 'text-warning' : 'text-accent'}" />
                {/if}
              </button>
            {/each}
          </div>

          <div class="h-px bg-line/70"></div>

          <button
            type="button"
            role="menuitem"
            disabled={voiceRecorder.isTranscribing}
            onclick={() => {
              mobileRightMenuOpen = false;
              void voiceRecorder.toggle();
            }}
            class="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors cursor-pointer {voiceRecorder.isRecording
              ? 'bg-danger/15 text-danger font-medium'
              : 'text-fg hover:bg-bg-hover'} disabled:opacity-40"
          >
            {#if voiceRecorder.isRecording}
              <Square size={13} class="shrink-0" />
              <span>Stop voice recording</span>
            {:else}
              <Mic size={14} class="shrink-0 text-fg-muted" />
              <span>{voiceRecorder.isTranscribing ? "Transcribing..." : "Voice input (STT)"}</span>
            {/if}
          </button>
        </div>
      {/if}
      {#if isTriggerVisible && activeTrigger}
        <InputTriggerPopover
          bind:this={triggerPopoverRef}
          trigger={activeTrigger}
          {filteredAtItems}
          {filteredSlashItems}
          sessionFilesCount={sessionFiles.length}
          {highlightedIndex}
          onHoverIndex={(idx) => (highlightedIndex = idx)}
          onSelectAt={selectAtItem}
          onSelectSlash={selectSlashItem}
          onManagePrompts={() => (promptTemplatesModalOpen = true)}
        />
      {/if}

      {#if activeInjectedTools.length > 0}
        <div class="mb-1.5 flex flex-wrap items-center gap-1 px-1">
          <span class="text-[10px] font-medium text-fg-subtle mr-0.5">
            Direct inject:
          </span>
          {#each activeInjectedTools as sel (sel.kind + ":" + sel.id)}
            <span class="inline-flex items-center gap-1 rounded-md border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-[11px] font-medium text-fg">
              <span>/{sel.name}</span>
              <button
                type="button"
                onclick={(e) => {
                  e.stopPropagation();
                  removeSlashSelection(sel);
                }}
                aria-label="Remove {sel.name}"
                class="rounded-xs p-0.5 text-fg-subtle hover:bg-bg-inset hover:text-fg cursor-pointer"
              >
                <X size={10} />
              </button>
            </span>
          {/each}
        </div>
      {/if}

      {#if isDragging}
        <div
          transition:fade={{ duration: 150 }}
          class="absolute inset-0 z-30 flex flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-accent bg-bg-elevated text-accent shadow-md"
        >
          <Paperclip size={22} class="animate-bounce" />
          <span class="text-xs font-semibold text-fg"
            >Drop file to add as an attachment</span
          >
        </div>
      {/if}
      {#if allowedAccepts}
        <input
          type="file"
          bind:this={fileInput}
          onchange={handleFileSelect}
          accept={desktopWindow.isTauri ? undefined : allowedAccepts}
          multiple
          class="hidden"
        />
      {/if}

      <!-- Textarea Row replaced with MarkdownInput -->
      <MarkdownInput
        bind:this={markdownInputRef}
        bind:value={chatStore.draftText}
        onSubmit={handleSend}
        onPasteFiles={processFilesForUpload}
        onTriggerChange={handleTriggerChange}
        onTriggerKeydown={handleTriggerKeydown}
        validAtNames={sessionFiles.map((f) => f.name)}
        validSlashNames={slashCatalog.map((s) => s.name)}
        disabled={isUploading}
        disableSubmit={false}
        placeholder={chatStore.isStreaming
          ? "Queue follow-up message… (Enter to queue)"
          : "Message Blombrain… (@ files, / tools)"}
      />

      <!-- Bottom Action Bar Row -->
      <div class="pt-1.5">
        <div class="flex items-center justify-between gap-2">
          <!-- Left Side Tools (Attachments, MCP/Skills, Prompt Templates) -->
          <div class="flex items-center gap-1">
            <!-- Compact '+' dropup on narrow displays -->
            <div class="relative flex @[460px]:hidden">
              <button
                type="button"
                data-input-left-overflow-btn
                onclick={() => {
                  mobileRightMenuOpen = false;
                  reasoningMenuOpen = false;
                  approvalMenuOpen = false;
                  mobileLeftMenuOpen = !mobileLeftMenuOpen;
                }}
                aria-label="Attachments, tools & templates"
                aria-haspopup="menu"
                aria-expanded={mobileLeftMenuOpen}
                title="Attachments, tools & templates"
                class="flex h-8 w-8 items-center justify-center rounded-lg border text-xs transition-colors cursor-pointer {mobileLeftMenuOpen
                  ? 'border-accent bg-accent/10 text-accent'
                  : 'border-line bg-bg-elevated text-fg-muted hover:text-fg hover:bg-bg-hover'}"
              >
                <Plus size={15} class="transition-transform duration-150 {mobileLeftMenuOpen ? 'rotate-45' : ''}" />
              </button>

              {#if mobileLeftMenuOpen}
                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <!-- svelte-ignore a11y_click_events_have_key_events -->
                <div
                  class="fixed inset-0 z-40"
                  onclick={() => (mobileLeftMenuOpen = false)}
                ></div>
                <div
                  role="menu"
                  aria-label="Input tools and attachments"
                  data-input-left-overflow-menu
                  transition:fly={{ y: 6, duration: 140 }}
                  class="absolute bottom-full left-0 mb-1.5 z-50 w-52 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-bg-elevated p-1 shadow-2xl space-y-0.5 text-xs"
                >
                  {#if allowedAccepts}
                    <button
                      type="button"
                      role="menuitem"
                      disabled={isUploading}
                      onclick={() => {
                        mobileLeftMenuOpen = false;
                        fileInput?.click();
                      }}
                      class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-fg hover:bg-bg-hover transition-colors cursor-pointer disabled:opacity-40"
                    >
                      <Paperclip size={14} class="shrink-0 text-fg-muted" />
                      <span>Add attachment</span>
                    </button>
                  {/if}
                  <button
                    type="button"
                    role="menuitem"
                    onclick={(e) => {
                      e.stopPropagation();
                      mobileLeftMenuOpen = false;
                      toolsPopoverRef?.open();
                    }}
                    class="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-fg hover:bg-bg-hover transition-colors cursor-pointer"
                  >
                    <span class="flex items-center gap-2 min-w-0">
                      <Wrench size={14} class="shrink-0 text-fg-muted" />
                      <span class="truncate">Tools &amp; Skills</span>
                    </span>
                    {#if !chatStore.conversationToolsEnabled}
                      <span class="rounded bg-bg-inset px-1.5 py-0.5 text-[10px] text-fg-subtle">Off</span>
                    {/if}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onclick={() => {
                      mobileLeftMenuOpen = false;
                      promptTemplatesModalOpen = true;
                    }}
                    class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-fg hover:bg-bg-hover transition-colors cursor-pointer"
                  >
                    <FileText size={14} class="shrink-0 text-fg-muted" />
                    <span>Prompt templates</span>
                  </button>
                </div>
              {/if}
            </div>

            <!-- Inline left buttons on wide displays -->
            {#if allowedAccepts}
              <div class="hidden @[460px]:inline-flex">
                <Button
                  variant="default"
                  outline
                  size="icon"
                  onclick={() => fileInput?.click()}
                  disabled={isUploading}
                  aria-label="Add attachment"
                  title="Add attachment"
                >
                  <Paperclip size={16} />
                </Button>
              </div>
            {/if}
            <ToolsPopover
              bind:this={toolsPopoverRef}
              triggerClass="hidden @[460px]:inline-flex"
            />
            <div class="hidden @[460px]:inline-flex">
              <Button
                variant="default"
                outline
                size="icon"
                onclick={() => (promptTemplatesModalOpen = true)}
                aria-label="Prompt templates"
                title="Reusable slash prompt templates (/commands)"
              >
                <FileText size={15} />
              </Button>
            </div>
          </div>

          <!-- Right Side Actions ([Reasoning], [Approval], [Mic], [Queue / Send / Stop]) -->
          <div class="flex items-center gap-1.5">
            <!-- Compact controls dropup trigger on narrow displays (menu renders centered above .input-container) -->
            <div class="flex @[460px]:hidden">
              <button
                type="button"
                data-input-right-overflow-btn
                onclick={() => {
                  mobileLeftMenuOpen = false;
                  reasoningMenuOpen = false;
                  approvalMenuOpen = false;
                  mobileRightMenuOpen = !mobileRightMenuOpen;
                }}
                aria-label="Chat input options"
                aria-haspopup="menu"
                aria-expanded={mobileRightMenuOpen}
                title="Reasoning effort, approval prompts & voice input"
                class="flex h-8 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition-colors cursor-pointer {activeApprovalMode ===
                'never'
                  ? 'border-warning/60 bg-warning/10 text-warning'
                  : activeReasoningOverride || activeApprovalMode === 'ask' || mobileRightMenuOpen
                    ? 'border-accent bg-accent/10 text-accent'
                    : 'border-line bg-bg-elevated text-fg-muted hover:text-fg hover:bg-bg-hover'}"
              >
                <SlidersHorizontal size={13} class="shrink-0" />
                <ChevronUp
                  size={12}
                  class="shrink-0 opacity-70 transition-transform duration-150 {mobileRightMenuOpen
                    ? 'rotate-180'
                    : ''}"
                />
              </button>
            </div>

            {#if voiceRecorder.isRecording}
              <div class="inline-flex @[460px]:hidden">
                <Button
                  variant="danger"
                  size="icon"
                  onclick={() => void voiceRecorder.toggle()}
                  aria-label="Stop voice input"
                  title="Stop voice recording"
                >
                  <Square size={13} />
                </Button>
              </div>
            {/if}

            <!-- Inline right secondary controls on wide displays -->
            <div class="hidden @[460px]:flex items-center gap-1.5">
              {#if supportsOnFlyReasoning}
                <div class="relative">
                  <button
                    type="button"
                    onclick={() => {
                      approvalMenuOpen = false;
                      reasoningMenuOpen = !reasoningMenuOpen;
                    }}
                    aria-label="Reasoning effort"
                    aria-haspopup="listbox"
                    aria-expanded={reasoningMenuOpen}
                    title={activeReasoningOverride
                      ? `Reasoning effort override: ${formatReasoningLabel(activeReasoningOverride)}`
                      : selectedModelInfo?.reasoningEffort
                        ? `Reasoning effort: Model default (${formatReasoningLabel(selectedModelInfo.reasoningEffort)})`
                        : "Reasoning effort (model default)"}
                    class="flex h-8 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition-colors cursor-pointer {activeReasoningOverride ||
                    reasoningMenuOpen
                      ? 'border-accent bg-accent/10 text-accent'
                      : 'border-line bg-bg-elevated text-fg-muted hover:text-fg hover:bg-bg-hover'}"
                  >
                    <Brain size={14} class="shrink-0" />
                    {#if activeReasoningShortLabel}
                      <span class="font-mono text-[11px]">{activeReasoningShortLabel}</span>
                    {/if}
                    <ChevronUp
                      size={12}
                      class="shrink-0 opacity-70 transition-transform duration-150 {reasoningMenuOpen
                        ? 'rotate-180'
                        : ''}"
                    />
                  </button>

                  {#if reasoningMenuOpen}
                    <!-- svelte-ignore a11y_no_static_element_interactions -->
                    <!-- svelte-ignore a11y_click_events_have_key_events -->
                    <div
                      class="fixed inset-0 z-40"
                      onclick={() => (reasoningMenuOpen = false)}
                    ></div>
                    <div
                      role="listbox"
                      aria-label="Reasoning effort options"
                      transition:fly={{ y: 6, duration: 140 }}
                      class="absolute bottom-full right-0 mb-1.5 z-50 w-44 rounded-xl border border-line bg-bg-elevated p-1 shadow-2xl space-y-0.5 text-xs"
                    >
                      <div class="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-fg-subtle">
                        Reasoning Effort
                      </div>
                      {#each REASONING_OPTIONS as opt (opt.value)}
                        {@const isSelected = activeReasoningOverride === opt.value}
                        <button
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          onclick={() => selectReasoningEffort(opt.value)}
                          class="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors cursor-pointer {isSelected
                            ? 'bg-accent/15 text-accent font-medium'
                            : 'text-fg hover:bg-bg-hover'}"
                        >
                          <span class="truncate">
                            {#if opt.value === "" && selectedModelInfo?.reasoningEffort}
                              Default ({formatReasoningLabel(selectedModelInfo.reasoningEffort)})
                            {:else}
                              {opt.label}
                            {/if}
                          </span>
                          {#if isSelected}
                            <Check size={13} class="shrink-0 text-accent" />
                          {/if}
                        </button>
                      {/each}
                    </div>
                  {/if}
                </div>
              {/if}
              <div class="relative" data-approval-mode-control>
                <button
                  type="button"
                  onclick={() => {
                    reasoningMenuOpen = false;
                    approvalMenuOpen = !approvalMenuOpen;
                  }}
                  aria-label="Approval prompt frequency"
                  aria-haspopup="listbox"
                  aria-expanded={approvalMenuOpen}
                  data-approval-mode-trigger
                  data-approval-mode={activeApprovalMode}
                  title={`Approval prompts (this chat): ${activeApprovalOption.label}: ${activeApprovalOption.description}`}
                  class="flex h-8 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition-colors cursor-pointer {activeApprovalMode ===
                  'never'
                    ? 'border-warning/60 bg-warning/10 text-warning'
                    : activeApprovalMode === 'ask' || approvalMenuOpen
                      ? 'border-accent bg-accent/10 text-accent'
                      : 'border-line bg-bg-elevated text-fg-muted hover:text-fg hover:bg-bg-hover'}"
                >
                  {#if activeApprovalMode === "ask"}
                    <ShieldCheck size={14} class="shrink-0" />
                  {:else if activeApprovalMode === "never"}
                    <ShieldOff size={14} class="shrink-0" />
                  {:else}
                    <ShieldAlert size={14} class="shrink-0" />
                  {/if}
                  <ChevronUp
                    size={12}
                    class="shrink-0 opacity-70 transition-transform duration-150 {approvalMenuOpen
                      ? 'rotate-180'
                      : ''}"
                  />
                </button>

                {#if approvalMenuOpen}
                  <!-- svelte-ignore a11y_no_static_element_interactions -->
                  <!-- svelte-ignore a11y_click_events_have_key_events -->
                  <div
                    class="fixed inset-0 z-40"
                    onclick={() => (approvalMenuOpen = false)}
                  ></div>
                  <div
                    role="listbox"
                    aria-label="Approval prompt frequency options"
                    data-approval-mode-menu
                    transition:fly={{ y: 6, duration: 140 }}
                    class="absolute bottom-full right-0 mb-1.5 z-50 w-64 rounded-xl border border-line bg-bg-elevated p-1 shadow-2xl space-y-0.5 text-xs"
                  >
                    <div class="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-fg-subtle">
                      Approval Prompts (This Chat)
                    </div>
                    {#each APPROVAL_MODE_OPTIONS as opt (opt.value)}
                      {@const isSelected = activeApprovalMode === opt.value}
                      <button
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-approval-option={opt.value}
                        onclick={() => selectApprovalMode(opt.value)}
                        class="flex w-full items-start justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors cursor-pointer {isSelected
                          ? opt.value === 'never'
                            ? 'bg-warning/15 text-warning font-medium'
                            : 'bg-accent/15 text-accent font-medium'
                          : 'text-fg hover:bg-bg-hover'}"
                      >
                        <div class="flex items-start gap-2 min-w-0">
                          {#if opt.value === "ask"}
                            <ShieldCheck size={14} class="mt-0.5 shrink-0 {isSelected ? 'text-accent' : 'text-fg-muted'}" />
                          {:else if opt.value === "never"}
                            <ShieldOff size={14} class="mt-0.5 shrink-0 {isSelected ? 'text-warning' : 'text-warning/80'}" />
                          {:else}
                            <ShieldAlert size={14} class="mt-0.5 shrink-0 {isSelected ? 'text-accent' : 'text-fg-muted'}" />
                          {/if}
                          <div class="min-w-0">
                            <div class="truncate leading-tight">{opt.label}</div>
                            <div class="text-[10px] font-normal text-fg-subtle leading-snug mt-0.5">
                              {opt.description}
                            </div>
                          </div>
                        </div>
                        {#if isSelected}
                          <Check
                            size={13}
                            class="mt-0.5 shrink-0 {opt.value === 'never' ? 'text-warning' : 'text-accent'}"
                          />
                        {/if}
                      </button>
                    {/each}
                  </div>
                {/if}
              </div>
              <Button
                variant={voiceRecorder.isRecording ? "danger" : "default"}
                outline={!voiceRecorder.isRecording}
                size="icon"
                onclick={() => void voiceRecorder.toggle()}
                disabled={voiceRecorder.isTranscribing}
                aria-label={voiceRecorder.isRecording ? "Stop voice input" : "Start voice input (STT)"}
                title={voiceRecorder.isRecording
                  ? "Stop voice recording"
                  : voiceRecorder.isTranscribing
                    ? "Transcribing voice input..."
                    : "Voice input (STT)"}
              >
                {#if voiceRecorder.isTranscribing}
                  <Loader2 size={14} class="animate-spin" />
                {:else if voiceRecorder.isRecording}
                  <Square size={13} />
                {:else}
                  <Mic size={15} />
                {/if}
              </Button>
            </div>
            {#if chatStore.activeEditingQueuedItem}
              {@const editingItem = chatStore.activeEditingQueuedItem}
              <Button
                variant="ghost"
                outline
                onclick={() => chatStore.cancelEditQueuedMessage()}
                class="px-2.5! py-1.5! h-8 text-xs font-medium"
              >
                Cancel
              </Button>
              <Button
                variant="accent"
                onclick={handleSend}
                disabled={(!chatStore.draftText.trim() &&
                  chatStore.pendingAttachments.length === 0) ||
                  isUploading}
                aria-label="Save queued message"
                class="px-3! py-1.5! h-8 text-xs font-semibold"
              >
                Save #{editingItem.index + 1}
              </Button>
              <StopSplitButton
                isStreaming={chatStore.isStreaming}
                onStop={() => chatStore.stop()}
                onInterruptLoop={() => void chatStore.interruptLoop()}
              />
            {:else if chatStore.isStreaming}
              {#if chatStore.draftText.trim() || chatStore.pendingAttachments.length > 0}
                <Button
                  variant="default"
                  outline
                  onclick={handleSend}
                  disabled={isUploading}
                  aria-label="Queue follow-up message"
                  title="Send automatically when current response finishes"
                  class="px-2.5! py-1.5! h-8 text-xs font-medium"
                >
                  <Clock size={12} />
                  Queue
                </Button>
              {/if}
              <StopSplitButton
                isStreaming={chatStore.isStreaming}
                onStop={() => chatStore.stop()}
                onInterruptLoop={() => void chatStore.interruptLoop()}
              />
            {:else}
              <Button
                variant="accent"
                onclick={handleSend}
                disabled={(!chatStore.draftText.trim() &&
                  chatStore.pendingAttachments.length === 0) ||
                  isUploading}
                aria-label="Send message"
                class="px-3! py-1.5! h-8 text-xs font-semibold"
              >
                <Send size={13} />
                Send
              </Button>
            {/if}
          </div>
        </div>
      </div>
    </div>
  </div>
</div>

<PromptTemplatesModal
  isOpen={promptTemplatesModalOpen}
  onclose={() => (promptTemplatesModalOpen = false)}
  onselect={(tpl: PromptTemplateInfo) => {
    const token = formatTriggerToken("/", tpl.name);
    const cur = chatStore.draftText;
    const prefix = cur && !/\s$/.test(cur) ? " " : "";
    chatStore.draftText = `${cur}${prefix}${token}`;
  }}
/>

<style>
  .input-container:focus-within,
  .input-container:focus-within:hover {
    border-color: var(--accent) !important;
    box-shadow: none !important;
  }
</style>

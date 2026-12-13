<script lang="ts">
  import { createQuery } from "@tanstack/svelte-query";
  import { ChevronDown, ChevronUp, Search, Star, Check } from "@lucide/svelte";
  import { fly, fade } from "svelte/transition";
  import { fetchModels } from "../api";
  import { chatStore } from "../stores/chat.svelte";
  import { desktopWindow } from "../stores/window.svelte";
  import { toastStore } from "../stores/toast.svelte";
  import type { ModelInfo } from "../types";

  const modelsQuery = createQuery(() => ({
    queryKey: ["models"],
    queryFn: fetchModels,
    refetchInterval: 10_000,
  }));

  let isOpen = $state(false);
  let searchQuery = $state("");
  let highlightedIndex = $state(0);

  // Visible (non-hidden, non-offline, non-orphaned) models
  const visibleModels = $derived.by(() => {
    const models = modelsQuery.data ?? [];
    return models.filter((m) => !m.isHidden && !m.isOffline && !m.isOrphaned);
  });

  // Orphaned presets (greyed out so user can see them and know their parent model is missing)
  const orphanedPresets = $derived.by(() => {
    const models = modelsQuery.data ?? [];
    return models.filter((m) => m.isPreset && !m.isHidden && m.isOrphaned);
  });

  // Filtered by search query
  const filteredModels = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return visibleModels;
    return visibleModels.filter(
      (m) =>
        (m.name && m.name.toLowerCase().includes(q)) ||
        m.id.toLowerCase().includes(q) ||
        m.rawId.toLowerCase().includes(q) ||
        m.backendName.toLowerCase().includes(q),
    );
  });

  // Auto-select default model only when unset or when the model no longer exists in modelsQuery.data.
  // Keep selectedModel intact if its backend is transiently offline.
  $effect(() => {
    const allModels = modelsQuery.data;
    if (!allModels || visibleModels.length === 0) return;

    const currentId = chatStore.selectedModel;
    if (!currentId) {
      const defaultModel = visibleModels.find((m) => m.isDefault);
      chatStore.setModel(defaultModel ? defaultModel.id : visibleModels[0].id);
      return;
    }

    const stillExists = allModels.some((m) => m.id === currentId);
    if (!stillExists) {
      const defaultModel = visibleModels.find((m) => m.isDefault);
      const nextModel = defaultModel ?? visibleModels[0];
      chatStore.setModel(nextModel.id);
      toastStore.info(
        `Model "${currentId}" is no longer available. Switched to ${nextModel.name || nextModel.id}.`,
      );
    }
  });

  $effect(() => {
    if (isOpen) {
      const idx = filteredModels.findIndex(
        (m) => m.id === chatStore.selectedModel,
      );
      highlightedIndex = idx >= 0 ? idx : 0;
    }
  });

  const selectedModel = $derived.by(() => {
    const models = modelsQuery.data ?? [];
    return models.find((m) => m.id === chatStore.selectedModel);
  });

  function selectModel(modelId: string) {
    chatStore.setModel(modelId);
    isOpen = false;
    searchQuery = "";
  }

  function handleWindowClick(e: MouseEvent) {
    const target = e.target as HTMLElement;
    if (!target.closest(".model-picker-container")) {
      isOpen = false;
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (!isOpen) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      isOpen = false;
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filteredModels.length > 0) {
        highlightedIndex = (highlightedIndex + 1) % filteredModels.length;
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filteredModels.length > 0) {
        highlightedIndex =
          (highlightedIndex - 1 + filteredModels.length) %
          filteredModels.length;
      }
    } else if (
      e.key === "Enter" &&
      highlightedIndex >= 0 &&
      highlightedIndex < filteredModels.length
    ) {
      e.preventDefault();
      selectModel(filteredModels[highlightedIndex].id);
    }
  }

  $effect(() => {
    if (!isOpen || typeof document === "undefined") return;
    document.addEventListener("keydown", handleKeydown);
    return () => document.removeEventListener("keydown", handleKeydown);
  });

  function focusInput(node: HTMLInputElement) {
    node.focus();
  }
</script>

<svelte:window onclick={handleWindowClick} />

<div class="model-picker-container relative z-50 w-full max-w-full min-w-0">
  {#if modelsQuery.isLoading}
    <span class="text-xs text-fg-muted truncate block">Loading models…</span>
  {:else if modelsQuery.isError}
    <span class="text-xs text-danger font-medium truncate block">Failed to load models</span>
  {:else if visibleModels.length === 0 && !selectedModel}
    <span class="text-xs text-fg-muted truncate block">No models available</span>
  {:else}
    <!-- Trigger Button -->
    <button
      type="button"
      aria-haspopup="listbox"
      aria-expanded={isOpen}
      aria-label="Select AI model"
      onclick={() => (isOpen = !isOpen)}
      class="flex h-8 max-w-full min-w-0 items-center gap-1.5 rounded-lg border border-line bg-bg-elevated px-2.5 text-xs text-fg transition-colors cursor-pointer hover:bg-bg-hover hover:border-line-strong"
    >
      {#if selectedModel?.icon}
        <img
          src={selectedModel.icon}
          alt="Icon"
          class="h-4 w-4 rounded-xs object-cover shrink-0"
        />
      {:else}
        <img
          src="/Blombrain.png"
          alt="Blombrain"
          class="h-4 w-4 rounded-xs object-cover shrink-0"
        />
      {/if}

      <span class="font-medium truncate min-w-0 flex-1 text-left">
        {selectedModel?.name || selectedModel?.id || "Select model"}
      </span>

      {#if selectedModel?.isOffline}
        <span class="rounded bg-warning/15 px-1 py-0.5 font-mono text-[9px] font-semibold text-warning shrink-0">
          Offline
        </span>
      {/if}

      {#if selectedModel?.isDefault}
        <Star size={11} class="text-warning fill-warning shrink-0" />
      {/if}

      <ChevronDown
        size={13}
        class="text-fg-subtle shrink-0 ml-0.5 transition-transform duration-200 {isOpen
          ? 'rotate-180'
          : ''}"
      />
    </button>

    <!-- Popover Dropdown -->
    {#if isOpen}
      <div
        data-tauri-drag-region={desktopWindow.isTauri ? "false" : undefined}
        transition:fly={{ y: -6, duration: 150 }}
        class="fixed inset-x-2 top-15 z-[100] w-auto sm:absolute sm:inset-x-auto sm:left-0 sm:top-full sm:mt-1 sm:w-80 max-w-[calc(100vw-1rem)] max-h-[calc(100dvh-5rem)] rounded-xl border border-line bg-bg shadow-2xl overflow-hidden"
      >
        <!-- Search Bar (shown when visible models count > 10) -->
        {#if visibleModels.length > 10}
          <div
            class="flex items-center gap-2 border-b border-line bg-bg-inset px-3 py-2"
          >
            <Search size={13} class="text-fg-subtle shrink-0" />
            <input
              type="text"
              bind:value={searchQuery}
              placeholder="Search models…"
              class="w-full bg-transparent text-xs text-fg placeholder:text-fg-subtle"
              use:focusInput
            />
          </div>
        {/if}

        <!-- Model List -->
        <div
          role="listbox"
          aria-label="Available AI models"
          class="max-h-64 overflow-y-auto p-1.5 space-y-1"
        >
          {#if filteredModels.length === 0}
            <div class="px-3 py-4 text-center text-xs text-fg-subtle">
              No matching models found
            </div>
          {:else}
            {#each filteredModels as model, idx (model.id)}
              <button
                type="button"
                role="option"
                aria-selected={model.id === chatStore.selectedModel}
                onmouseenter={() => (highlightedIndex = idx)}
                onclick={() => selectModel(model.id)}
                class="w-full flex items-center justify-between gap-2.5 rounded-md px-2.5 py-2 text-left text-xs transition-colors cursor-pointer {model.id ===
                chatStore.selectedModel
                  ? 'bg-accent/15 text-accent font-medium hover:bg-accent/20'
                  : idx === highlightedIndex
                    ? 'bg-bg-hover text-fg'
                    : 'hover:bg-bg-hover text-fg'}"
              >
                <div class="flex items-center gap-2.5 min-w-0 flex-1">
                  {#if model.icon}
                    <img
                      src={model.icon}
                      alt="Icon"
                      class="h-5 w-5 rounded-md object-cover border border-line shrink-0"
                    />
                  {:else}
                    <img
                      src="/Blombrain.png"
                      alt="Blombrain"
                      class="h-5 w-5 rounded-md object-cover border border-line shrink-0"
                    />
                  {/if}

                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5">
                      <span class="truncate">{model.name || model.id}</span>
                      {#if model.isPreset}
                        <span
                          class="rounded bg-accent/20 px-1 py-0.5 text-[9px] font-mono text-accent shrink-0"
                          >Preset</span
                        >
                      {/if}
                      {#if model.isDefault}
                        <Star
                          size={11}
                          class="text-warning fill-warning shrink-0"
                        />
                      {/if}
                    </div>
                    <span class="text-[10px] text-fg-subtle truncate block"
                      >{model.backendName}</span
                    >
                  </div>
                </div>

                {#if model.id === chatStore.selectedModel}
                  <Check size={14} class="text-accent shrink-0" />
                {/if}
              </button>
            {/each}
          {/if}

          {#if orphanedPresets.length > 0 && !searchQuery.trim()}
            <div class="pt-1 mt-1 border-t border-line/60">
              <div class="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-fg-subtle">
                Presets Missing Parent Model
              </div>
              {#each orphanedPresets as orphan (orphan.id)}
                <div
                  title="Open Settings > Models & Presets to pick a new parent base model for this preset"
                  class="w-full flex items-center justify-between gap-2.5 rounded-md px-2.5 py-1.5 text-left text-xs opacity-45 cursor-not-allowed select-none"
                >
                  <span class="truncate text-fg-muted">{orphan.name || orphan.id}</span>
                  <span class="rounded bg-danger/15 px-1.5 py-0.5 text-[9px] font-mono text-danger shrink-0">
                    No Parent
                  </span>
                </div>
              {/each}
            </div>
          {/if}
        </div>
      </div>
    {/if}
  {/if}
</div>

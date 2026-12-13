<script lang="ts">
  import { untrack } from "svelte";
  import {
    X,
    GripVertical,
    ArrowUp,
    ArrowDown,
    Check,
    Star,
    EyeOff,
  } from "@lucide/svelte";
  import { fade, fly } from "svelte/transition";
  import { flip } from "svelte/animate";
  import { quintOut } from "svelte/easing";
  import { updateModelOrder } from "../../api";
  import type { ModelInfo } from "../../types";
  import { useQueryClient } from "@tanstack/svelte-query";
  import Button from "../ui/Button.svelte";
  import { desktopWindow } from "../../stores/window.svelte";

  interface Props {
    open: boolean;
    models: ModelInfo[];
    onClose: () => void;
  }

  const { open, models, onClose }: Props = $props();
  const queryClient = useQueryClient();

  let items = $state<ModelInfo[]>([]);
  let isSaving = $state(false);
  let errorMsg = $state<string | null>(null);
  let wasOpen = false;

  // Sync internal state only when modal transitions from closed -> open
  $effect(() => {
    if (open && !wasOpen) {
      items = untrack(() =>
        [...models].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)),
      );
      errorMsg = null;
    }
    wasOpen = open;
  });

  // Drag and drop state
  let draggedIndex = $state<number | null>(null);

  function handleDragStart(index: number, e: DragEvent) {
    draggedIndex = index;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
    }
  }

  function handleDragOver(index: number, e: DragEvent) {
    e.preventDefault();
    if (draggedIndex === null || draggedIndex === index) return;

    const updated = [...items];
    const [moved] = updated.splice(draggedIndex, 1);
    updated.splice(index, 0, moved);
    draggedIndex = index;
    items = updated;
  }

  function handleDragEnd() {
    draggedIndex = null;
  }

  function handleTouchStart(index: number) {
    draggedIndex = index;
  }

  function handleTouchMove(e: TouchEvent) {
    if (draggedIndex === null || e.touches.length === 0) return;
    e.preventDefault();
    const touch = e.touches[0];
    const targetEl = document.elementFromPoint(
      touch.clientX,
      touch.clientY,
    ) as HTMLElement | null;
    const rowEl = targetEl?.closest("[data-reorder-index]") as HTMLElement | null;
    if (!rowEl) return;
    const overIndex = Number(rowEl.dataset.reorderIndex);
    if (Number.isNaN(overIndex) || overIndex === draggedIndex) return;

    const updated = [...items];
    const [moved] = updated.splice(draggedIndex, 1);
    updated.splice(overIndex, 0, moved);
    draggedIndex = overIndex;
    items = updated;
  }

  function handleTouchEnd() {
    draggedIndex = null;
  }

  function moveItem(index: number, direction: "up" | "down") {
    const targetIndex = direction === "up" ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= items.length) return;

    const updated = [...items];
    const [moved] = updated.splice(index, 1);
    updated.splice(targetIndex, 0, moved);
    items = updated;
  }

  async function handleSave() {
    isSaving = true;
    errorMsg = null;

    const payload = items.map((item, index) => ({
      id: item.id,
      sortOrder: index,
      isPreset: item.isPreset,
    }));

    try {
      await updateModelOrder(payload);
      await queryClient.invalidateQueries({ queryKey: ["models"] });
      onClose();
    } catch (err) {
      errorMsg =
        err instanceof Error ? err.message : "Failed to save model order.";
    } finally {
      isSaving = false;
    }
  }

  let modalEl: HTMLDivElement | undefined = $state();

  function getFocusableElements(container: HTMLElement): HTMLElement[] {
    const selector = [
      "a[href]",
      "button:not([disabled])",
      'input:not([disabled]):not([type="hidden"])',
      "select:not([disabled])",
      "textarea:not([disabled])",
      '[tabindex]:not([tabindex="-1"])',
      '[contenteditable="true"]',
    ].join(",");
    return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
      (el) => {
        if (
          el.closest("[inert]") ||
          el.closest("[hidden]") ||
          el.closest('[aria-hidden="true"]')
        ) {
          return false;
        }
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") {
          return false;
        }
        return el.getClientRects().length > 0;
      },
    );
  }

  $effect(() => {
    if (open) {
      const unregisterModal = desktopWindow.registerActiveModal();
      const prevActive = document.activeElement as HTMLElement | null;
      const focusTimer = setTimeout(() => {
        modalEl?.focus();
      }, 0);

      return () => {
        clearTimeout(focusTimer);
        unregisterModal();
        if (prevActive?.isConnected && typeof prevActive.focus === "function") {
          prevActive.focus();
        }
      };
    }
  });

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.stopPropagation();
      e.stopImmediatePropagation();
      onClose();
      return;
    }
    if (e.key === "Tab" && modalEl) {
      e.stopPropagation();
      const focusables = getFocusableElements(modalEl);
      if (focusables.length === 0) {
        e.preventDefault();
        modalEl.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (
          !active ||
          active === modalEl ||
          !modalEl.contains(active) ||
          active === first
        ) {
          e.preventDefault();
          last.focus();
        }
      } else if (!active || !modalEl.contains(active) || active === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }
</script>

{#if open}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    bind:this={modalEl}
    role="dialog"
    aria-modal="true"
    aria-label="Reorder Models"
    tabindex="-1"
    transition:fade={{ duration: 150 }}
    class="fixed inset-0 z-60 flex items-center justify-center bg-overlay backdrop-blur-xs focus:outline-hidden {desktopWindow.isTauri
      ? 'pt-14 pb-4 px-4'
      : 'p-4'}"
    onclick={(e) => {
      if (e.target === e.currentTarget) onClose();
    }}
    onkeydown={handleKeydown}
  >
    <div
      role="presentation"
      transition:fly={{ y: 15, duration: 200 }}
      class="relative flex w-full max-w-lg max-h-full flex-col rounded-xl border border-line bg-bg shadow-2xl overflow-hidden"
      style="max-height: min(85dvh, 100%); height: min(85dvh, 600px);"
      onclick={(e) => e.stopPropagation()}
    >
      <!-- Header -->
      <div
        class="flex items-center justify-between border-b border-line px-5 py-3.5 bg-bg"
      >
        <div>
          <h2 class="text-sm font-semibold text-fg">
            Reorder Models & Presets
          </h2>
          <p class="text-xs text-fg-subtle">
            Drag items or use arrows to change model order
          </p>
        </div>
        <button
          type="button"
          onclick={onClose}
          aria-label="Close"
          class="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-fg-muted transition-colors hover:bg-bg-elevated hover:text-fg"
        >
          <X size={16} />
        </button>
      </div>

      <!-- Item List -->
      <div class="flex-1 overflow-y-auto p-4 space-y-2">
        {#each items as model, index (model.id)}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            animate:flip={{ duration: 250, easing: quintOut }}
            data-reorder-index={index}
            draggable="true"
            ondragstart={(e) => handleDragStart(index, e)}
            ondragover={(e) => handleDragOver(index, e)}
            ondragend={handleDragEnd}
            class="flex items-center justify-between gap-3 rounded-lg border border-line bg-bg-elevated px-3 py-2 text-sm transition-colors hover:border-line-strong select-none {draggedIndex ===
            index
              ? 'opacity-40 border-dashed border-accent'
              : ''} {model.isHidden ? 'opacity-50 bg-bg/50' : ''}"
          >
            <div class="flex items-center gap-3 min-w-0 flex-1">
              <!-- Drag Handle Icon -->
              <div
                ontouchstart={() => handleTouchStart(index)}
                ontouchmove={handleTouchMove}
                ontouchend={handleTouchEnd}
                class="cursor-grab text-fg-subtle hover:text-fg active:cursor-grabbing touch-none"
              >
                <GripVertical size={16} />
              </div>

              <!-- Model Icon -->
              {#if model.icon}
                <img
                  src={model.icon}
                  alt="Icon"
                  class="h-6 w-6 rounded-md object-cover border border-line shrink-0"
                />
              {:else}
                <img
                  src="/Blombrain.png"
                  alt="Blombrain"
                  class="h-6 w-6 rounded-md object-cover border border-line shrink-0"
                />
              {/if}

              <!-- Details -->
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <span class="font-medium text-fg text-xs truncate"
                    >{model.name || model.id}</span
                  >
                  {#if model.isPreset}
                    <span
                      class="rounded bg-accent/20 px-1.5 py-0.5 text-[9px] font-mono text-accent"
                      >Preset</span
                    >
                  {/if}
                  {#if model.isDefault}
                    <Star size={11} class="text-warning fill-warning" />
                  {/if}
                  {#if model.isHidden}
                    <EyeOff size={11} class="text-fg-subtle" />
                  {/if}
                </div>
              </div>
            </div>

            <!-- Up / Down Quick Buttons -->
            <div class="flex items-center gap-1">
              <button
                type="button"
                disabled={index === 0}
                onclick={() => moveItem(index, "up")}
                class="flex h-6 w-6 items-center justify-center rounded text-fg-subtle transition-colors hover:bg-bg hover:text-fg cursor-pointer disabled:cursor-not-allowed disabled:opacity-30"
                title="Move Up"
              >
                <ArrowUp size={13} />
              </button>
              <button
                type="button"
                disabled={index === items.length - 1}
                onclick={() => moveItem(index, "down")}
                class="flex h-6 w-6 items-center justify-center rounded text-fg-subtle transition-colors hover:bg-bg hover:text-fg cursor-pointer disabled:cursor-not-allowed disabled:opacity-30"
                title="Move Down"
              >
                <ArrowDown size={13} />
              </button>
            </div>
          </div>
        {/each}
      </div>

      <!-- Footer Actions -->
      {#if errorMsg}
        <div class="px-4 text-xs text-danger">{errorMsg}</div>
      {/if}

      <div class="flex justify-end gap-2 border-t border-line px-4 py-3 bg-bg">
        <Button
          variant="default"
          outline
          size="sm"
          onclick={onClose}
          disabled={isSaving}
        >
          Cancel
        </Button>
        <Button
          variant="accent"
          size="sm"
          onclick={handleSave}
          disabled={isSaving}
        >
          <Check size={13} />
          <span>{isSaving ? "Saving..." : "Save Order"}</span>
        </Button>
      </div>
    </div>
  </div>
{/if}

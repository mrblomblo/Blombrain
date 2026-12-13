<script lang="ts">
  import { onDestroy } from "svelte";
  import { fade, fly } from "svelte/transition";
  import type { Snippet } from "svelte";
  import { desktopWindow } from "../../stores/window.svelte";

  interface Props {
    isOpen: boolean;
    title?: string;
    onclose: () => void;
    children?: Snippet;
    footer?: Snippet;
    maxWidth?: string;
  }

  let {
    isOpen,
    title,
    onclose,
    children,
    footer,
    maxWidth = "max-w-md",
  }: Props = $props();

  let dialogEl: HTMLDivElement | undefined = $state();
  let previousFocusedElement: HTMLElement | null = null;

  const FOCUSABLE_SELECTOR = [
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled]):not([type='hidden'])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    "[tabindex]:not([tabindex='-1'])",
    "[contenteditable]:not([contenteditable='false'])",
  ].join(", ");

  function getFocusableElements(): HTMLElement[] {
    if (!dialogEl || typeof window === "undefined") return [];
    return Array.from(dialogEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (el) => {
        if (el.closest("[inert]")) return false;
        const style = window.getComputedStyle(el);
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          el.getClientRects().length > 0
        );
      },
    );
  }

  function restoreFocus() {
    if (!previousFocusedElement) return;
    const toRestore = previousFocusedElement;
    previousFocusedElement = null;
    requestAnimationFrame(() => {
      toRestore?.focus?.();
    });
  }

  $effect(() => {
    if (isOpen) {
      return desktopWindow.registerActiveModal();
    }
  });

  $effect(() => {
    if (isOpen) {
      if (typeof document !== "undefined") {
        previousFocusedElement = document.activeElement as HTMLElement | null;
      }
      requestAnimationFrame(() => {
        if (
          dialogEl &&
          typeof document !== "undefined" &&
          !dialogEl.contains(document.activeElement)
        ) {
          dialogEl.focus();
        }
      });
    } else {
      restoreFocus();
    }
  });

  onDestroy(() => {
    restoreFocus();
  });

  function handleBackdropClick(e: MouseEvent) {
    if (e.target === e.currentTarget) {
      onclose();
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onclose();
      return;
    }

    if (e.key === "Tab") {
      const focusables = getFocusableElements();
      if (focusables.length === 0) {
        e.preventDefault();
        dialogEl?.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;

      if (e.shiftKey) {
        if (!active || active === first || active === dialogEl || !dialogEl?.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else {
        if (!active || active === last || !dialogEl?.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    }
  }
</script>

{#if isOpen}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    bind:this={dialogEl}
    role="dialog"
    aria-modal="true"
    aria-label={title || "Modal"}
    tabindex="-1"
    transition:fade={{ duration: 150 }}
    class="fixed inset-0 z-50 flex items-center justify-center bg-overlay backdrop-blur-sm p-4 {desktopWindow.isTauri
      ? 'pt-14'
      : ''}"
    onclick={handleBackdropClick}
    onkeydown={handleKeydown}
  >
    <div
      transition:fly={{ y: 15, duration: 200 }}
      class="relative flex w-full {maxWidth} max-h-[min(90dvh,100%)] flex-col rounded-xl border border-line bg-bg shadow-2xl overflow-hidden p-6 gap-5"
    >
      {#if title || children}
        <div class="flex min-h-0 flex-1 flex-col gap-1.5">
          {#if title}
            <h2 class="shrink-0 text-base font-semibold text-fg">
              {title}
            </h2>
          {/if}
          {#if children}
            <div class="min-h-0 flex-1 overflow-y-auto -mx-1 px-1 py-0.5">
              {@render children()}
            </div>
          {/if}
        </div>
      {/if}

      {#if footer}
        <div class="flex shrink-0 items-center justify-end gap-3 pt-2">
          {@render footer()}
        </div>
      {/if}
    </div>
  </div>
{/if}

<script lang="ts">
  import { fly } from "svelte/transition";
  import { Square, ChevronUp, SkipForward } from "@lucide/svelte";

  interface Props {
    isStreaming: boolean;
    onStop: () => void;
    onInterruptLoop: () => void;
  }

  let { isStreaming, onStop, onInterruptLoop }: Props = $props();

  let showStopMenu = $state(false);
  let stopMenuEl = $state<HTMLDivElement | null>(null);

  $effect(() => {
    if (!isStreaming) {
      showStopMenu = false;
    }
  });

  $effect(() => {
    if (!showStopMenu) return;
    const onDocClick = (e: MouseEvent) => {
      if (stopMenuEl && !stopMenuEl.contains(e.target as Node)) {
        showStopMenu = false;
      }
    };
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      showStopMenu = false;
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onEscape);
    };
  });
</script>

{#if isStreaming}
  <div class="relative inline-flex shrink-0" bind:this={stopMenuEl}>
    <div class="inline-flex h-8 items-stretch rounded-lg overflow-hidden bg-danger text-danger-fg">
      <button
        type="button"
        onclick={() => {
          showStopMenu = false;
          onStop();
        }}
        aria-label="Stop generating"
        class="inline-flex items-center gap-1.5 px-3 text-xs font-semibold hover:bg-danger/90 transition-colors cursor-pointer"
      >
        <Square size={13} />
        <span>Stop</span>
      </button>
      <button
        type="button"
        data-stop-menu-toggle
        onclick={(e) => {
          e.stopPropagation();
          showStopMenu = !showStopMenu;
        }}
        aria-label="More stop options"
        aria-expanded={showStopMenu}
        class="inline-flex items-center justify-center border-l border-danger-fg/20 px-1.5 hover:bg-danger/90 transition-colors cursor-pointer"
      >
        <ChevronUp size={13} />
      </button>
    </div>
    {#if showStopMenu}
      <div
        transition:fly={{ y: 4, duration: 120 }}
        class="absolute bottom-full right-0 mb-1.5 z-50 min-w-[150px] rounded-lg border border-line bg-bg-elevated p-1 shadow-xl"
      >
        <button
          type="button"
          data-interrupt-loop-btn
          onclick={() => {
            showStopMenu = false;
            onInterruptLoop();
          }}
          title="Clear the current stuck pass and restart it cleanly"
          class="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-fg hover:bg-bg-hover transition-colors cursor-pointer"
        >
          <SkipForward size={13} class="text-fg-muted shrink-0" />
          <span>Break loop</span>
        </button>
      </div>
    {/if}
  </div>
{/if}

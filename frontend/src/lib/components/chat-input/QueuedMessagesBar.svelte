<script lang="ts">
  import { fade } from "svelte/transition";
  import { Clock, Pencil, X } from "@lucide/svelte";
  import type { QueuedMessage } from "../../stores/chat.svelte";

  interface Props {
    queuedMessages: QueuedMessage[];
    onClearAll: () => void;
    onCancelEdit: () => void;
    onEdit: (id: string) => void;
    onRemove: (id: string) => void;
  }

  let {
    queuedMessages,
    onClearAll,
    onCancelEdit,
    onEdit,
    onRemove,
  }: Props = $props();
</script>

{#if queuedMessages.length > 0}
  <div class="flex flex-col gap-1 px-1">
    {#if queuedMessages.length > 2}
      <div class="flex items-center justify-between px-1 text-[10px] font-medium text-fg-subtle">
        <span>Queued follow-ups ({queuedMessages.length})</span>
        <button
          type="button"
          onclick={onClearAll}
          class="text-fg-muted hover:text-danger transition-colors cursor-pointer"
        >
          Clear all
        </button>
      </div>
    {/if}
    <div class="flex max-h-32 flex-col gap-1 overflow-y-auto overscroll-contain pr-0.5">
      {#each queuedMessages as qm, qIdx (qm.id)}
        <div
          transition:fade={{ duration: 120 }}
          class="flex shrink-0 items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors {qm.isEditing
            ? 'border-accent bg-accent/20'
            : 'border-accent/35 bg-accent/10'}"
        >
          <div class="flex items-center gap-2 min-w-0">
            <Clock size={12} class="shrink-0 text-accent" />
            <span class="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-accent">
              {qm.isEditing ? "Editing" : "Queued"}{queuedMessages.length > 1 ? ` #${qIdx + 1}` : ""}
            </span>
            <span class="truncate text-fg">
              {qm.text || `${qm.attachments.length} attachment(s)`}
            </span>
            {#if qm.text && qm.attachments.length > 0}
              <span class="shrink-0 rounded bg-bg-elevated px-1.5 py-0.5 text-[10px] text-fg-muted border border-line">
                +{qm.attachments.length} file{qm.attachments.length === 1 ? "" : "s"}
              </span>
            {/if}
          </div>
          <div class="flex items-center gap-1 shrink-0">
            {#if qm.isEditing}
              <button
                type="button"
                onclick={onCancelEdit}
                aria-label="Cancel editing queued message"
                title="Cancel edit"
                class="rounded px-1.5 py-0.5 text-[10px] font-medium text-fg-muted hover:bg-bg-elevated hover:text-fg cursor-pointer"
              >
                Cancel
              </button>
            {:else}
              <button
                type="button"
                onclick={() => onEdit(qm.id)}
                aria-label="Edit queued message"
                title="Edit queued message"
                class="rounded p-1 text-fg-muted hover:bg-bg-elevated hover:text-fg cursor-pointer"
              >
                <Pencil size={11} />
              </button>
            {/if}
            <button
              type="button"
              onclick={() => onRemove(qm.id)}
              aria-label="Cancel queued message"
              title="Cancel queued message"
              class="rounded p-1 text-fg-muted hover:bg-danger/15 hover:text-danger cursor-pointer"
            >
              <X size={11} />
            </button>
          </div>
        </div>
      {/each}
    </div>
  </div>
{/if}

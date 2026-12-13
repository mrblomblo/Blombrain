<script lang="ts">
  import { X, Loader2 } from "@lucide/svelte";
  import { serveUploadUrl } from "../../api";
  import type { AttachmentOut } from "../../types";

  interface Props {
    attachments: AttachmentOut[];
    isUploading: boolean;
    onSelect: (att: AttachmentOut) => void;
    onRemove: (id: string) => void;
  }

  let { attachments, isUploading, onSelect, onRemove }: Props = $props();
</script>

{#if attachments.length > 0 || isUploading}
  <div class="flex flex-wrap gap-2 px-1">
    {#each attachments as att (att.id)}
      <div
        class="group relative flex h-14 w-14 items-center justify-center rounded-lg border border-line bg-bg-elevated overflow-hidden shadow-xs"
      >
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          onclick={() => onSelect(att)}
          class="h-full w-full flex items-center justify-center cursor-pointer hover:opacity-90 transition-opacity"
        >
          {#if att.mimeType.startsWith("image/")}
            <img
              src={serveUploadUrl(att.id)}
              alt={att.originalName}
              class="h-full w-full object-cover"
            />
          {:else if att.mimeType.startsWith("video/")}
            <!-- svelte-ignore a11y_media_has_caption -->
            <video
              src={serveUploadUrl(att.id)}
              class="h-full w-full object-cover pointer-events-none"
              muted
              preload="metadata"
            ></video>
          {:else if att.mimeType.startsWith("audio/")}
            <div class="text-[9px] text-fg-subtle font-mono">Audio</div>
          {:else}
            <div
              class="text-[9px] text-fg-subtle truncate max-w-full px-1 font-mono"
            >
              {att.originalName}
            </div>
          {/if}
        </div>
        <button
          type="button"
          onclick={(e) => {
            e.stopPropagation();
            onRemove(att.id);
          }}
          class="absolute right-0.5 top-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-bg-inset/90 text-fg opacity-0 transition-all duration-150 group-hover:opacity-100 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:opacity-100 hover:bg-danger hover:text-danger-fg z-10 cursor-pointer shadow-xs"
          aria-label="Remove attachment"
          title="Remove attachment"
        >
          <X size={11} />
        </button>
      </div>
    {/each}
    {#if isUploading}
      <div
        class="flex h-14 w-14 items-center justify-center rounded-lg border border-line bg-bg-elevated"
      >
        <Loader2 size={14} class="animate-spin text-fg-subtle" />
      </div>
    {/if}
  </div>
{/if}

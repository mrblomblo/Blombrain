<script lang="ts">
  import { Bot, ExternalLink } from "@lucide/svelte";
  import { slide } from "svelte/transition";
  import { subagentStore } from "../stores/subagents.svelte";
  import ToolTranscriptBlock from "./ToolTranscriptBlock.svelte";
</script>

{#if subagentStore.pendingApprovals.length > 0}
  <div
    transition:slide={{ duration: 160 }}
    class="px-2 sm:px-6 mb-1.5 max-h-[40dvh] overflow-y-auto"
    data-subagent-approval-bar
  >
    <div class="mx-auto max-w-3xl lg:max-w-4xl xl:max-w-5xl flex flex-col gap-2">
      {#each subagentStore.pendingApprovals as approval (approval.callId)}
        <div class="rounded-xl border border-warning/50 bg-bg-elevated/95 backdrop-blur-md shadow-md p-2.5">
          <div class="mb-1 flex items-center justify-between gap-2 text-xs">
            <div class="flex items-center gap-1.5 min-w-0 font-medium text-warning">
              <Bot size={13} class="shrink-0" aria-hidden="true" />
              <span class="truncate">
                Subagent "{approval.subagentTitle || "Subagent"}" needs approval
              </span>
            </div>
            {#if approval.subagentId}
              <button
                type="button"
                onclick={() => subagentStore.openPanel(approval.subagentId)}
                class="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-bg-inset px-2 py-0.5 text-[11px] text-fg-muted hover:text-fg hover:border-line-strong transition-colors cursor-pointer"
              >
                <span>Inspect</span>
                <ExternalLink size={10} aria-hidden="true" />
              </button>
            {/if}
          </div>
          <ToolTranscriptBlock execution={approval} />
        </div>
      {/each}
    </div>
  </div>
{/if}

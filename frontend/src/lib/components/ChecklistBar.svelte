<script lang="ts">
  import { slide } from "svelte/transition";
  import {
    ListChecks,
    CheckCircle2,
    Circle,
    Loader2,
    MinusCircle,
    ChevronUp,
    FileText,
    X,
  } from "@lucide/svelte";
  import { chatStore } from "../stores/chat.svelte";
  import { artifactStore } from "../stores/artifact.svelte";
  import { confirmStore } from "../stores/confirmStore.svelte";
  import ScrollFadeBox from "./ui/ScrollFadeBox.svelte";

  let expanded = $state(false);
  let lastConvId = $state<string | null>(null);

  let checklist = $derived(chatStore.checklist);
  let items = $derived(checklist?.items ?? []);
  let totalCount = $derived(items.length);
  let completedCount = $derived(items.filter((i) => i.status === "completed").length);
  let skippedCount = $derived(items.filter((i) => i.status === "skipped").length);
  let doneCount = $derived(completedCount + skippedCount);
  let inProgressItem = $derived(items.find((i) => i.status === "in_progress") ?? null);
  let nextPendingItem = $derived(items.find((i) => i.status === "pending") ?? null);
  let allDone = $derived(totalCount > 0 && doneCount === totalCount);
  let progressPct = $derived(totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0);

  let planArtifact = $derived(
    artifactStore.conversationArtifacts.find((a) => a.filename === "implementation_plan.md") ?? null,
  );

  // Reset collapsed state when switching conversations
  $effect(() => {
    const cid = chatStore.activeConversationId;
    if (cid !== lastConvId) {
      lastConvId = cid;
      expanded = false;
    }
  });

  function openPlanArtifact(e: MouseEvent) {
    e.stopPropagation();
    if (!planArtifact) return;
    artifactStore.loadArtifact(
      planArtifact.id,
      planArtifact.conversationId,
      planArtifact.filename,
      planArtifact.title,
      planArtifact.language,
    );
  }

  async function handleClear(e: MouseEvent) {
    e.stopPropagation();
    const confirmed = await confirmStore.confirm({
      title: "Clear Checklist",
      message: "Remove the current task checklist from this conversation?",
      confirmText: "Clear",
      confirmStyle: "danger",
      cancelText: "Cancel",
      cancelStyle: "ghost",
      cancelOutline: true,
    });
    if (!confirmed) return;
    expanded = false;
    await chatStore.clearChecklist();
  }
</script>

{#if checklist && totalCount > 0}
  <div class="px-2 sm:px-6 mb-1.5" data-checklist-bar>
    <div class="mx-auto max-w-3xl lg:max-w-4xl xl:max-w-5xl">
      <div
        class="rounded-xl border border-line bg-bg-elevated/95 backdrop-blur-md shadow-sm overflow-hidden transition-colors"
      >
        <div
          class="flex items-center justify-between gap-2 px-3 py-1.5 text-xs select-none"
        >
          <button
            type="button"
            onclick={() => (expanded = !expanded)}
            aria-expanded={expanded}
            data-checklist-toggle
            class="flex flex-1 min-w-0 items-center gap-2 text-left text-fg-muted hover:text-fg transition-colors cursor-pointer"
          >
            {#if inProgressItem}
              <Loader2 size={13} class="shrink-0 animate-spin text-accent" />
            {:else if allDone}
              <CheckCircle2 size={13} class="shrink-0 text-success" />
            {:else}
              <ListChecks size={13} class="shrink-0 text-fg-subtle" />
            {/if}

            <span class="font-medium text-fg truncate max-w-[35%]" data-checklist-title>
              {checklist.title || "Task Checklist"}
            </span>

            {#if !expanded}
              {#if inProgressItem}
                <span class="text-fg-subtle shrink-0">/</span>
                <span class="truncate text-fg-muted" data-checklist-active-step>
                  {inProgressItem.text}
                </span>
              {:else if allDone}
                <span class="text-fg-subtle shrink-0">/</span>
                <span class="truncate text-success/90">All steps complete</span>
              {:else if nextPendingItem}
                <span class="text-fg-subtle shrink-0">/</span>
                <span class="truncate text-fg-subtle">Next: {nextPendingItem.text}</span>
              {/if}
            {/if}
          </button>

          <div class="flex items-center gap-2 shrink-0">
            {#if planArtifact}
              <button
                type="button"
                onclick={openPlanArtifact}
                title="Open Implementation Plan"
                data-open-plan-btn
                class="inline-flex items-center gap-1 rounded-md border border-line bg-bg-inset/70 px-1.5 py-0.5 text-[11px] font-medium text-fg-muted hover:text-fg hover:border-line-strong transition-colors cursor-pointer"
              >
                <FileText size={11} />
                <span>Plan</span>
              </button>
            {/if}

            <div class="flex items-center gap-1.5" data-checklist-progress>
              <div class="hidden sm:block h-1.5 w-16 rounded-full bg-bg-inset overflow-hidden border border-line/60">
                <div
                  class="h-full rounded-full transition-all duration-300 {allDone ? 'bg-success' : 'bg-accent'}"
                  style="width: {progressPct}%"
                ></div>
              </div>
              <span class="font-mono text-[11px] tabular-nums text-fg-subtle" data-checklist-fraction>
                {doneCount}/{totalCount}
              </span>
            </div>

            <button
              type="button"
              onclick={() => (expanded = !expanded)}
              aria-label={expanded ? "Collapse checklist" : "Expand checklist"}
              class="rounded p-0.5 text-fg-subtle hover:text-fg hover:bg-bg-hover transition-colors cursor-pointer"
            >
              <ChevronUp
                size={13}
                class="transition-transform duration-200 {expanded ? 'rotate-180' : ''}"
              />
            </button>

            <button
              type="button"
              onclick={handleClear}
              aria-label="Dismiss checklist"
              title="Clear checklist"
              data-checklist-clear
              class="rounded p-0.5 text-fg-subtle hover:text-danger hover:bg-danger/10 transition-colors cursor-pointer"
            >
              <X size={12} />
            </button>
          </div>
        </div>

        {#if expanded}
          <div
            transition:slide={{ duration: 160 }}
            class="border-t border-line/70 px-3 py-2"
            data-checklist-items
          >
            <ScrollFadeBox scrollClass="max-h-52" fadeTone="elevated">
              <ul class="space-y-1.5 pr-1">
                {#each items as item (item.id)}
                  <li
                    class="flex items-start gap-2 text-xs leading-snug"
                    data-checklist-item={item.id}
                    data-checklist-status={item.status}
                  >
                    <span class="mt-0.5 shrink-0">
                      {#if item.status === "completed"}
                        <CheckCircle2 size={13} class="text-success" />
                      {:else if item.status === "in_progress"}
                        <Loader2 size={13} class="animate-spin text-accent" />
                      {:else if item.status === "skipped"}
                        <MinusCircle size={13} class="text-fg-subtle" />
                      {:else}
                        <Circle size={13} class="text-fg-subtle/70" />
                      {/if}
                    </span>
                    <div class="min-w-0 flex-1">
                      <span
                        class={item.status === "completed" || item.status === "skipped"
                          ? "text-fg-subtle line-through"
                          : item.status === "in_progress"
                            ? "text-fg font-medium"
                            : "text-fg-muted"}
                      >
                        {item.text}
                      </span>
                      {#if item.note}
                        <p
                          class="mt-0.5 pl-2 border-l border-line text-[11px] text-fg-muted/90 whitespace-pre-wrap break-words"
                          data-checklist-note={item.id}
                        >
                          {item.note}
                        </p>
                      {/if}
                    </div>
                  </li>
                {/each}
              </ul>
            </ScrollFadeBox>
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}

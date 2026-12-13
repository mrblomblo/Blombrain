<script lang="ts">
  import { ChevronRight, Loader2, ShieldAlert } from "@lucide/svelte";
  import { slide } from "svelte/transition";
  import type { MessageSegment } from "../utils/segmentParser";
  import {
    formatWorkDuration,
    summarizeWorkItems,
    extractLiveThinkingPreview,
  } from "../utils/segmentParser";
  import ThinkingBlock from "./ThinkingBlock.svelte";
  import ToolTranscriptBlock from "./ToolTranscriptBlock.svelte";
  import LiveThinkingLine from "./LiveThinkingLine.svelte";
  import Markdown from "./Markdown.svelte";
  import ScrollFadeBox from "./ui/ScrollFadeBox.svelte";
  import { subagentStore } from "../stores/subagents.svelte";

  interface Props {
    items: MessageSegment[];
    streaming?: boolean;
    isRouting?: boolean;
    fallbackDurationMs?: number | null;
    isPrimaryGroup?: boolean;
    isTrailing?: boolean;
  }

  const {
    items,
    streaming = false,
    isRouting = false,
    fallbackDurationMs = null,
    isPrimaryGroup = false,
    isTrailing = false,
  }: Props = $props();

  let userOverride = $state<boolean | null>(null);
  let prevWorking: boolean | null = null;
  let accumulatedActiveMs = $state(0);
  let activeSegmentStartMs: number | null = null;
  let nowTick = $state<number>(Date.now());

  let pendingApprovals = $derived(
    items.filter(
      (item) => item.type === "tool" && item.execution?.status === "awaiting_approval",
    ),
  );

  let activeItem = $derived.by(() => {
    if (!streaming) return null;
    let queuedFallback: MessageSegment | null = null;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.type === "tool" && it.execution) {
        if (
          it.execution.status === "awaiting_approval" ||
          it.execution.status === "executing" ||
          it.execution.status === "polling"
        ) {
          const rawName = it.execution.toolName || "";
          const name = rawName.includes("__") ? rawName.split("__").slice(1).join("__") : rawName;
          if (name === "spawn_subagent" && it.execution.status !== "awaiting_approval") {
            const linked = subagentStore.findRun(it.execution.subagentId || it.execution.callId);
            if (linked?.status === "queued") {
              if (!queuedFallback) queuedFallback = it;
              continue;
            }
          }
          return it;
        }
      } else if (it.type === "think" && !it.isDone) {
        return it;
      } else if (it.type === "router" && isRouting) {
        return it;
      }
    }
    return queuedFallback;
  });

  let isWorking = $derived(Boolean(activeItem) || (streaming && isTrailing));
  let isWaitingForApproval = $derived(pendingApprovals.length > 0);
  let isActivelyTiming = $derived(isWorking && !isWaitingForApproval);
  let isOpen = $derived(userOverride !== null ? userOverride : isWorking);

  $effect(() => {
    const working = isWorking;
    if (prevWorking !== null && working !== prevWorking) {
      userOverride = null;
    }
    prevWorking = working;
  });

  // Pauseable stopwatch: counts only active work time and excludes all approval wait intervals
  $effect(() => {
    if (isActivelyTiming) {
      const now = Date.now();
      activeSegmentStartMs = now;
      nowTick = now;
      const timer = setInterval(() => {
        nowTick = Date.now();
      }, 250);
      return () => {
        clearInterval(timer);
        if (activeSegmentStartMs !== null) {
          accumulatedActiveMs += Math.max(0, Date.now() - activeSegmentStartMs);
          activeSegmentStartMs = null;
        }
      };
    }
  });

  let workSummary = $derived(summarizeWorkItems(items));

  let activeStepLabel = $derived.by(() => {
    if (!activeItem) return isWorking ? "Thinking..." : "";
    if (activeItem.type === "router") return "Selecting tools & skills...";
    if (activeItem.type === "think") return "Thinking...";
    if (activeItem.type === "tool" && activeItem.execution) {
      const ex = activeItem.execution;
      if (ex.status === "awaiting_approval") return "Waiting for approval";
      const rawName = ex.toolName || "";
      const name = rawName.includes("__") ? rawName.split("__").slice(1).join("__") : rawName;
      if (name === "context_compaction") {
        return ex.message || "Compacting context...";
      }
      if (name === "write_implementation_plan") {
        return "Writing implementation plan...";
      }
      if (name === "read_implementation_plan") {
        return "Reading implementation plan...";
      }
      if (name === "checklist_set") {
        return "Creating checklist...";
      }
      if (name === "checklist_update") {
        return "Updating checklist...";
      }
      if (name === "checklist_get") {
        return "Reading checklist...";
      }
      if (name === "spawn_subagent") {
        const title = typeof ex.args?.title === "string" ? ex.args.title.trim() : "";
        const linked = subagentStore.findRun(ex.subagentId || ex.callId);
        if (linked?.status === "queued") {
          return title ? `Queued subagent "${title}"...` : "Queued subagent...";
        }
        return title ? `Running subagent "${title}"...` : "Running subagent...";
      }
      if (name === "workspace_run") {
        const cmd = (ex.commandPreview || (typeof ex.args?.command === "string" ? ex.args.command : "")).trim();
        return cmd ? `Running ${cmd}` : "Running command...";
      }
      if (name === "workspace_read" && typeof ex.args?.path === "string") {
        return `Reading ${ex.args.path}`;
      }
      if (name === "read_skill_file" && typeof ex.args?.path === "string") {
        return `Reading skill file ${ex.args.path}`;
      }
      if ((name === "workspace_edit" || name === "workspace_write") && typeof ex.args?.path === "string") {
        return `${name === "workspace_edit" ? "Editing" : "Writing"} ${ex.args.path}`;
      }
      if (ex.message) return ex.message;
      return `Running ${name}...`;
    }
    return "";
  });

  let displayDuration = $derived.by(() => {
    let toolMsSum = 0;
    let hasRecordedToolMs = false;
    for (const it of items) {
      if (it.type === "tool" && typeof it.execution?.durationMs === "number") {
        toolMsSum += it.execution.durationMs;
        hasRecordedToolMs = true;
      }
    }

    const liveWallMs =
      accumulatedActiveMs +
      (isActivelyTiming && activeSegmentStartMs !== null
        ? Math.max(0, nowTick - activeSegmentStartMs)
        : 0);

    if (isWorking) {
      const fallbackActive =
        isPrimaryGroup && typeof fallbackDurationMs === "number" ? fallbackDurationMs : 0;
      const bestActiveMs = Math.max(liveWallMs, toolMsSum, fallbackActive);
      return bestActiveMs >= 1000 ? formatWorkDuration(bestActiveMs) : "";
    }

    // Never under-report below the sum of tool executions inside this group
    const bestMeasuredMs = Math.max(liveWallMs, toolMsSum);
    if (bestMeasuredMs > 0) {
      // For a single-group turn/subagent (or late-mounted/reloaded view), include LLM thinking overhead from run/turn stats
      if (
        isPrimaryGroup &&
        typeof fallbackDurationMs === "number" &&
        fallbackDurationMs > bestMeasuredMs
      ) {
        return formatWorkDuration(fallbackDurationMs);
      }
      return formatWorkDuration(bestMeasuredMs);
    }
    if (isPrimaryGroup && typeof fallbackDurationMs === "number" && fallbackDurationMs > 0) {
      return formatWorkDuration(fallbackDurationMs);
    }
    return hasRecordedToolMs ? "<1s" : "";
  });

  let headerTitle = $derived.by(() => {
    if (isWorking) {
      return displayDuration ? `Working (${displayDuration})` : "Working";
    }
    if (displayDuration) {
      return `Worked for ${displayDuration}`;
    }
    return workSummary.toolCount > 0 ? "Worked" : workSummary.summary;
  });

  let headerSubtitle = $derived.by(() => {
    if (isWorking) return activeStepLabel;
    if (!displayDuration && workSummary.toolCount === 0) return "";
    return workSummary.summary;
  });

  let activeThinkingRaw = $derived.by(() => {
    if (!isWorking || isOpen) return "";
    if (activeItem?.type === "think") {
      return activeItem.content || "";
    }
    return "";
  });

  let activeThinkingPreview = $derived(
    activeThinkingRaw ? extractLiveThinkingPreview(activeThinkingRaw) : "",
  );
</script>

<div class="my-1.5" data-work-activity-group>
  <button
    type="button"
    onclick={() => (userOverride = !isOpen)}
    aria-expanded={isOpen}
    class="group/work flex w-full items-center gap-1.5 rounded-lg px-2 py-1 -mx-1 text-left text-xs text-fg-muted transition-colors hover:bg-bg-inset/70 hover:text-fg cursor-pointer"
  >
    {#if isWorking}
      {#if pendingApprovals.length > 0}
        <ShieldAlert size={13} class="shrink-0 text-warning animate-pulse" />
      {:else}
        <Loader2 size={13} class="shrink-0 animate-spin text-accent" />
      {/if}
    {/if}

    <span class="shrink-0 font-medium {isWorking ? 'text-fg' : 'text-fg-muted group-hover/work:text-fg'}">
      {headerTitle}
    </span>

    {#if activeThinkingPreview}
      <span class="text-fg-subtle/60 shrink-0">·</span>
      <LiveThinkingLine content={activeThinkingRaw} />
    {:else if headerSubtitle}
      <span class="text-fg-subtle/60 shrink-0">·</span>
      <span class="min-w-0 truncate text-[11px] text-fg-subtle" title={headerSubtitle}>
        {headerSubtitle}
      </span>
    {/if}

    {#if !isWorking && workSummary.errorCount > 0}
      <span class="shrink-0 rounded bg-danger/10 border border-danger/25 px-1.5 py-0.5 text-[10px] font-medium text-danger">
        {workSummary.errorCount} {workSummary.errorCount === 1 ? "error" : "errors"}
      </span>
    {/if}

    <ChevronRight
      size={13}
      class="ml-auto shrink-0 text-fg-subtle transition-transform duration-200 {isOpen
        ? 'rotate-90 text-fg'
        : ''}"
    />
  </button>

  <!-- Always surface pending approvals even while the activity group is collapsed -->
  {#if !isOpen && pendingApprovals.length > 0}
    <div class="mt-1 space-y-1.5" data-surfaced-approvals>
      {#each pendingApprovals as approvalSeg (approvalSeg.id)}
        {#if approvalSeg.execution}
          <ToolTranscriptBlock execution={approvalSeg.execution} />
        {/if}
      {/each}
    </div>
  {/if}

  {#if isOpen}
    <div transition:slide={{ duration: 180 }}>
      <ScrollFadeBox
        fadeTone="elevated"
        shadowHeightClass="h-7"
        dataAttr="work-activity-panel"
        autoStickToBottom={isWorking}
        watchKey={`${items.length}:${pendingApprovals.length}:${activeItem?.id ?? ""}`}
        forceScrollKey={pendingApprovals.map((p) => p.id).join(",")}
        wrapperClass="mt-1.5 ml-1.5 border-l-2 border-line/50"
        scrollClass="max-h-[28rem] pl-3 pr-1.5"
        contentClass="py-0.5 space-y-1"
      >
        {#each items as item (item.id)}
          {#if item.type === "router"}
            <ThinkingBlock
              isRouter={true}
              status={isRouting ? "routing" : null}
              routerOutput={item.content}
              compact={true}
            />
          {:else if item.type === "think"}
            <ThinkingBlock
              thinkingContent={item.content}
              thinkingDone={item.isDone}
              streaming={streaming}
              hasMainContent={true}
              compact={true}
            />
          {:else if item.type === "tool" && item.execution}
            <ToolTranscriptBlock execution={item.execution} />
          {:else if item.type === "text" && item.content}
            <div
              data-work-note
              class="py-0.5 text-xs text-fg-muted/90"
            >
              <Markdown content={item.content} streaming={false} class="text-xs" />
            </div>
          {/if}
        {/each}
      </ScrollFadeBox>
    </div>
  {/if}
</div>

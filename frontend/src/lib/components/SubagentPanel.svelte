<script lang="ts">
  import { createQuery } from "@tanstack/svelte-query";
  import {
    AlertTriangle,
    ArrowLeft,
    Bot,
    Check,
    CheckCircle2,
    ChevronDown,
    ChevronRight,
    Clock,
    FileCode2,
    Info,
    Loader2,
    Maximize2,
    Minimize2,
    RotateCcw,
    Scissors,
    ShieldAlert,
    SkipForward,
    Square,
    Wrench,
    X,
    XCircle,
  } from "@lucide/svelte";
  import { fly, slide } from "svelte/transition";
  import {
    fetchConversationWorkspaceFile,
    fetchModels,
    fetchWorkspaceFileByPath,
    workspaceRawUrl,
  } from "../api";
  import { artifactStore } from "../stores/artifact.svelte";
  import { chatStore } from "../stores/chat.svelte";
  import { sidePanelStore } from "../stores/sidePanel.svelte";
  import { subagentStore, type SubagentRunView } from "../stores/subagents.svelte";
  import { desktopWindow } from "../stores/window.svelte";
  import type { SubagentFileChange, SubagentStatus } from "../types";
  import { copyToClipboard } from "../utils/clipboard";
  import { detectClientMediaFile } from "../utils/mediaTypes";
  import { groupMessageSegments, parseMessageSegments } from "../utils/segmentParser";
  import Markdown from "./Markdown.svelte";
  import SidePanelHeaderSwitch from "./SidePanelHeaderSwitch.svelte";
  import ThinkingBlock from "./ThinkingBlock.svelte";
  import ToolTranscriptBlock from "./ToolTranscriptBlock.svelte";
  import WindowControls from "./WindowControls.svelte";
  import WorkActivityGroup from "./WorkActivityGroup.svelte";

  const modelsQuery = createQuery(() => ({
    queryKey: ["models"],
    queryFn: fetchModels,
    staleTime: 30_000,
  }));

  let nowMs = $state(Date.now());
  let showInstructions = $state(false);
  let stoppingIds = $state(new Set<string>());
  let interruptingIds = $state(new Set<string>());
  let openStopMenuId = $state<string | null>(null);

  $effect(() => {
    if (!openStopMenuId) return;
    const onDocClick = () => {
      openStopMenuId = null;
    };
    document.addEventListener("click", onDocClick);
    return () => document.removeEventListener("click", onDocClick);
  });
  let fileOpenError = $state<string | null>(null);
  let showRunStats = $state(false);
  let runStatsOpenedByHover = $state(false);
  let runStatsCopied = $state(false);
  let runStatsCopyTimer: ReturnType<typeof setTimeout> | null = null;
  let runStatsContainerEl = $state<HTMLDivElement | null>(null);

  let hasSwitcher = $derived(
    subagentStore.hasRuns &&
      (artifactStore.conversationArtifacts.length > 0 ||
        (sidePanelStore.activeView === "artifact" && Boolean(artifactStore.activeId))),
  );

  const modelNameMap = $derived.by(() => {
    const map = new Map<string, string>();
    for (const m of modelsQuery.data ?? []) {
      const custom = m.name?.trim();
      if (custom) {
        map.set(m.id, custom);
        if (m.rawId && !map.has(m.rawId)) {
          map.set(m.rawId, custom);
        }
      }
    }
    return map;
  });

  // Tick elapsed timer every second while any subagent is running or queued
  $effect(() => {
    if (subagentStore.activeCount === 0) return;
    nowMs = Date.now();
    const id = setInterval(() => {
      nowMs = Date.now();
    }, 1000);
    return () => clearInterval(id);
  });

  // Collapse instructions and stats popover when switching selected runs
  let lastSelectedId = $state<string | null>(null);
  $effect(() => {
    const sid = subagentStore.selectedRunId;
    if (sid !== lastSelectedId) {
      lastSelectedId = sid;
      showInstructions = false;
      fileOpenError = null;
      showRunStats = false;
      runStatsOpenedByHover = false;
      runStatsCopied = false;
    }
  });

  $effect(() => {
    if (!showRunStats) return;
    const onOutsidePointerDown = (e: PointerEvent) => {
      if (runStatsContainerEl && !runStatsContainerEl.contains(e.target as Node)) {
        showRunStats = false;
        runStatsOpenedByHover = false;
      }
    };
    const onKeydown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector('[role="dialog"]')) return;
        e.preventDefault();
        e.stopPropagation();
        showRunStats = false;
        runStatsOpenedByHover = false;
      }
    };
    document.addEventListener("pointerdown", onOutsidePointerDown, true);
    document.addEventListener("keydown", onKeydown, true);
    return () => {
      document.removeEventListener("pointerdown", onOutsidePointerDown, true);
      document.removeEventListener("keydown", onKeydown, true);
    };
  });

  $effect(() => {
    return () => {
      if (runStatsCopyTimer) clearTimeout(runStatsCopyTimer);
    };
  });

  let sortedRuns = $derived.by(() => {
    const isLive = (s: SubagentStatus) => s === "running" || s === "queued";
    return [...subagentStore.runs].sort((a, b) => {
      const aLive = isLive(a.status);
      const bLive = isLive(b.status);
      if (aLive !== bLive) return aLive ? -1 : 1;
      return b.startedAt - a.startedAt;
    });
  });

  let selectedRun = $derived(subagentStore.selectedRun);
  let isSelectedRunning = $derived(
    Boolean(
      selectedRun &&
        (selectedRun.status === "running" || selectedRun.status === "queued"),
    ),
  );

  let detailDisplayItems = $derived.by(() => {
    if (!selectedRun) return [];
    const segments = parseMessageSegments(
      selectedRun.transcript || "",
      undefined,
      selectedRun.activeToolExecutions,
    );
    return groupMessageSegments(segments, { streaming: isSelectedRunning });
  });

  let soleWorkGroupId = $derived.by(() => {
    const groups = detailDisplayItems.filter((it) => it.kind === "work_group");
    return groups.length === 1 ? groups[0].id : null;
  });

  let selectedRunFallbackDurationMs = $derived.by(() => {
    if (!selectedRun || selectedRun.status === "queued") return null;
    if (selectedRun.status === "running") {
      return Math.max(0, nowMs - selectedRun.startedAt);
    }
    return (
      selectedRun.stats?.durationMs ??
      (selectedRun.finishedAt ? Math.max(0, selectedRun.finishedAt - selectedRun.startedAt) : null)
    );
  });

  function formatDuration(run: SubagentRunView): string {
    if (run.status === "queued") return "";
    const ms =
      run.status === "running"
        ? Math.max(0, nowMs - run.startedAt)
        : (run.stats?.durationMs ??
            (run.finishedAt ? Math.max(0, run.finishedAt - run.startedAt) : 0));
    const secs = Math.floor(ms / 1000);
    if (secs < 1) return "<1s";
    if (secs < 60) return `${secs}s`;
    const mins = Math.floor(secs / 60);
    const rem = secs % 60;
    return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
  }

  function statusLabel(status: SubagentStatus): string {
    switch (status) {
      case "queued":
        return "Queued";
      case "running":
        return "Running";
      case "completed":
        return "Completed";
      case "stopped_by_user":
        return "Stopped";
      case "timeout":
        return "Timed Out";
      case "round_limit":
        return "Round Limit";
      case "cancelled":
        return "Cancelled";
      case "error":
        return "Error";
    }
  }

  function statusBadgeClass(status: SubagentStatus): string {
    switch (status) {
      case "running":
        return "border-accent/40 bg-accent/15 text-accent";
      case "queued":
        return "border-line bg-bg-inset text-fg-muted";
      case "completed":
        return "border-success/40 bg-success/15 text-success";
      case "stopped_by_user":
      case "timeout":
      case "round_limit":
      case "cancelled":
        return "border-warning/40 bg-warning/15 text-warning";
      case "error":
        return "border-danger/40 bg-danger/15 text-danger";
    }
  }

  function displayModelName(run: SubagentRunView): string {
    const live = modelNameMap.get(run.model);
    if (live) return live;
    if (run.modelDisplayName?.trim()) return run.modelDisplayName.trim();
    const idx = run.model.indexOf(":");
    const stripped = idx >= 0 ? run.model.slice(idx + 1) : run.model;
    return modelNameMap.get(stripped) ?? stripped;
  }

  let selectedRunTps = $derived.by(() => {
    const s = selectedRun?.stats;
    if (!s) return null;
    const raw =
      s.tokensPerSecond ??
      (s.generationMs && s.generationMs > 0 && s.completionTokens
        ? s.completionTokens / (s.generationMs / 1000)
        : s.completionTokens && s.durationMs > 0
          ? s.completionTokens / (s.durationMs / 1000)
          : null);
    return raw && raw > 0 ? raw.toFixed(1) : null;
  });

  let selectedRunStatsLines = $derived.by(() => {
    const s = selectedRun?.stats;
    if (!s) return [];
    const lines: string[] = [];
    if (s.contextTokens !== undefined) {
      lines.push(`Context: ${s.contextTokens.toLocaleString()} tok`);
    }
    if (s.promptTokens !== undefined) {
      lines.push(`Input: ${s.promptTokens.toLocaleString()} tok`);
    }
    if (s.completionTokens !== undefined) {
      lines.push(`Output: ${s.completionTokens.toLocaleString()} tok`);
    }
    if (s.totalTokens !== undefined) {
      lines.push(`Total: ${s.totalTokens.toLocaleString()} tok`);
    }
    if (s.passes !== undefined && s.passes > 0) {
      lines.push(`Passes: ${s.passes.toLocaleString()}`);
    }
    if (s.durationMs !== undefined && s.durationMs > 0) {
      lines.push(`Time: ${(s.durationMs / 1000).toFixed(1)}s`);
    }
    if (selectedRunTps) {
      lines.push(`Speed: ${selectedRunTps} tok/s`);
    }
    return lines;
  });

  async function handleCopyRunStats(e: MouseEvent) {
    e.stopPropagation();
    if (showRunStats && !runStatsOpenedByHover) {
      showRunStats = false;
      return;
    }
    showRunStats = true;
    runStatsOpenedByHover = false;
    if (selectedRunStatsLines.length === 0) return;
    const copied = await copyToClipboard(selectedRunStatsLines.join("\n"));
    if (copied) {
      runStatsCopied = true;
      if (runStatsCopyTimer) clearTimeout(runStatsCopyTimer);
      runStatsCopyTimer = setTimeout(() => {
        runStatsCopied = false;
      }, 1600);
    }
  }

  async function handleInterrupt(runId: string) {
    const next = new Set(interruptingIds);
    next.add(runId);
    interruptingIds = next;
    try {
      await subagentStore.interruptRun(runId);
    } finally {
      const after = new Set(interruptingIds);
      after.delete(runId);
      interruptingIds = after;
    }
  }

  async function handleStop(runId: string) {
    const next = new Set(stoppingIds);
    next.add(runId);
    stoppingIds = next;
    try {
      await subagentStore.stopRun(runId);
    } finally {
      const after = new Set(stoppingIds);
      after.delete(runId);
      stoppingIds = after;
    }
  }

  async function handleOpenChangedFile(fc: SubagentFileChange) {
    fileOpenError = null;
    if (fc.action === "delete") return;
    const convId = chatStore.activeConversationId;
    if (fc.action === "artifact") {
      const art = artifactStore.conversationArtifacts.find(
        (a) => a.filename === fc.path,
      );
      if (art) {
        await artifactStore.loadArtifact(
          art.id,
          art.conversationId,
          art.filename,
          art.title,
          art.language,
        );
      }
      return;
    }

    const effectivePath = chatStore.effectiveWorkspacePath;
    if (!effectivePath) return;
    try {
      const media = detectClientMediaFile(fc.path);
      if (media) {
        const ext = fc.path.split(".").pop()?.toLowerCase() || media.kind;
        artifactStore.openArtifact(
          {
            id: `workspace:${fc.path}`,
            filename: fc.path,
            conversationId: convId ?? undefined,
            code: "",
            language: ext,
            title: fc.path,
            mediaKind: media.kind,
            mimeType: media.mimeType,
            rawUrl: workspaceRawUrl({
              conversationId: convId,
              workspacePath: effectivePath,
              relPath: fc.path,
              rev: Date.now(),
            }),
          },
          false,
        );
        return;
      }

      const preview = convId
        ? await fetchConversationWorkspaceFile(convId, fc.path)
        : await fetchWorkspaceFileByPath(effectivePath, fc.path);
      artifactStore.openArtifact(
        {
          id: `workspace:${preview.path}`,
          filename: preview.path,
          conversationId: convId ?? undefined,
          code: preview.content,
          language: preview.language || "text",
          title: preview.path,
        },
        false,
      );
    } catch (err) {
      fileOpenError = (err as Error).message || `Could not open ${fc.path}`;
    }
  }
</script>

<div
  class="@container flex h-full w-full flex-col bg-bg {sidePanelStore.effectiveExpanded
    ? ''
    : 'border-l border-line'} shadow-xl overflow-hidden"
>
  <!-- Top Header Bar matching ArtifactPanel -->
  <div
    data-tauri-drag-region={desktopWindow.isTauri ? "deep" : undefined}
    data-subagent-header
    class="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-line bg-bg-elevated px-2.5 z-30"
  >
    <div class="flex items-center gap-2 min-w-0 flex-1">
      <SidePanelHeaderSwitch showLabels={true} />

      {#if selectedRun}
        <!-- Wide panel: show Back + title inline in the top bar -->
        <div class="hidden @[560px]:flex items-center gap-1.5 min-w-0 flex-1">
          <button
            type="button"
            onclick={() => void subagentStore.selectRun(null)}
            aria-label="Back to subagents list"
            title="Back to all subagents"
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-fg-muted hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer"
          >
            <ArrowLeft size={15} aria-hidden="true" />
          </button>
          <h2 class="text-sm font-semibold text-fg truncate min-w-0">
            {selectedRun.title}
          </h2>
        </div>

        <!-- Narrow panel without switcher: show panel identity in top bar; Back + full title live in dedicated row below -->
        {#if !hasSwitcher}
          <div class="flex @[560px]:hidden items-center gap-1.5 min-w-0">
            <Bot size={15} class="text-accent shrink-0" aria-hidden="true" />
            <span class="text-sm font-semibold text-fg truncate">Subagents</span>
            <span class="rounded-full bg-bg-inset px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle border border-line/60">
              {subagentStore.runs.length}
            </span>
          </div>
        {/if}
      {:else if !hasSwitcher}
        <div class="flex items-center gap-1.5 min-w-0">
          <Bot size={15} class="text-accent shrink-0" aria-hidden="true" />
          <h2 class="text-sm font-semibold text-fg truncate">Subagents</h2>
          <span class="rounded-full bg-bg-inset px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle border border-line/60">
            {subagentStore.runs.length}
          </span>
        </div>
      {:else}
        <div class="hidden @[560px]:flex items-center gap-1.5 min-w-0">
          <Bot size={15} class="text-accent shrink-0" aria-hidden="true" />
          <h2 class="text-sm font-semibold text-fg truncate">Subagents</h2>
        </div>
      {/if}
    </div>

    <div
      class="flex items-center gap-1 shrink-0"
      data-tauri-drag-region={desktopWindow.isTauri ? "false" : undefined}
    >
      {#if selectedRun && isSelectedRunning}
        <div class="relative hidden @[560px]:inline-flex shrink-0">
          <div class="inline-flex h-8 items-stretch rounded-lg overflow-hidden border border-danger/40 bg-danger/10 text-danger">
            <button
              type="button"
              disabled={stoppingIds.has(selectedRun.id)}
              onclick={() => {
                openStopMenuId = null;
                void handleStop(selectedRun.id);
              }}
              aria-label="Stop subagent"
              title="Stop this subagent"
              class="inline-flex items-center gap-1 px-2.5 text-xs font-medium hover:bg-danger/20 transition-colors cursor-pointer disabled:opacity-50"
            >
              <Square size={11} class="fill-current" aria-hidden="true" />
              <span>Stop</span>
            </button>
            {#if selectedRun.status === "running"}
              <button
                type="button"
                data-subagent-stop-menu-toggle
                onclick={(e) => {
                  e.stopPropagation();
                  openStopMenuId = openStopMenuId === selectedRun.id ? null : selectedRun.id;
                }}
                aria-label="More stop options"
                aria-expanded={openStopMenuId === selectedRun.id}
                class="inline-flex items-center justify-center border-l border-danger/30 px-1.5 hover:bg-danger/20 transition-colors cursor-pointer"
              >
                <ChevronDown size={12} aria-hidden="true" />
              </button>
            {/if}
          </div>
          {#if openStopMenuId === selectedRun.id && selectedRun.status === "running"}
            <div
              transition:fly={{ y: -4, duration: 120 }}
              class="absolute top-full right-0 mt-1.5 z-50 min-w-[150px] rounded-lg border border-line bg-bg-elevated p-1 shadow-xl"
            >
              <button
                type="button"
                data-subagent-interrupt
                disabled={interruptingIds.has(selectedRun.id)}
                onclick={() => {
                  openStopMenuId = null;
                  void handleInterrupt(selectedRun.id);
                }}
                title="Clear the current stuck pass and restart it cleanly"
                class="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-fg hover:bg-bg-hover transition-colors cursor-pointer disabled:opacity-50"
              >
                <SkipForward size={12} class="text-fg-muted shrink-0" aria-hidden="true" />
                <span>Break loop</span>
              </button>
            </div>
          {/if}
        </div>
      {/if}

      {#if !sidePanelStore.forceExpanded}
        <button
          type="button"
          onclick={() => sidePanelStore.toggleExpand()}
          aria-label={sidePanelStore.isExpanded
            ? "Collapse subagents panel"
            : "Expand subagents panel"}
          title={sidePanelStore.isExpanded ? "Collapse" : "Expand"}
          class="flex h-8 w-8 items-center justify-center rounded-lg text-fg-muted hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer"
        >
          {#if sidePanelStore.isExpanded}
            <Minimize2 size={15} aria-hidden="true" />
          {:else}
            <Maximize2 size={15} aria-hidden="true" />
          {/if}
        </button>
      {/if}

      <button
        type="button"
        onclick={() => sidePanelStore.close()}
        aria-label="Close side panel"
        title="Close side panel"
        class="flex h-8 w-8 items-center justify-center rounded-lg text-fg-muted hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer"
      >
        <X size={16} aria-hidden="true" />
      </button>

      <WindowControls />
    </div>
  </div>

  <!-- Dedicated Detail Sub-Header on mobile / narrow panels so Back + full title never get cramped -->
  {#if selectedRun}
    <div
      data-subagent-mobile-subheader
      class="flex @[560px]:hidden shrink-0 items-center justify-between gap-2 border-b border-line bg-bg-elevated/60 px-2.5 py-2 min-h-11 z-20"
    >
      <div class="flex items-center gap-1.5 min-w-0 flex-1">
        <button
          type="button"
          onclick={() => void subagentStore.selectRun(null)}
          aria-label="Back to subagents list"
          title="Back to all subagents"
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-fg-muted hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer"
        >
          <ArrowLeft size={15} aria-hidden="true" />
        </button>
        <h2 class="text-sm font-semibold text-fg leading-snug line-clamp-2 min-w-0">
          {selectedRun.title}
        </h2>
      </div>

      {#if isSelectedRunning}
        <div class="relative inline-flex shrink-0">
          <div class="inline-flex h-7 items-stretch rounded-lg overflow-hidden border border-danger/40 bg-danger/10 text-danger">
            <button
              type="button"
              disabled={stoppingIds.has(selectedRun.id)}
              onclick={() => {
                openStopMenuId = null;
                void handleStop(selectedRun.id);
              }}
              aria-label="Stop subagent"
              title="Stop this subagent"
              class="inline-flex items-center gap-1 px-2 text-xs font-medium hover:bg-danger/20 transition-colors cursor-pointer disabled:opacity-50"
            >
              <Square size={10} class="fill-current" aria-hidden="true" />
              <span>Stop</span>
            </button>
            {#if selectedRun.status === "running"}
              <button
                type="button"
                data-subagent-stop-menu-toggle-mobile
                onclick={(e) => {
                  e.stopPropagation();
                  openStopMenuId = openStopMenuId === `${selectedRun.id}-m` ? null : `${selectedRun.id}-m`;
                }}
                aria-label="More stop options"
                aria-expanded={openStopMenuId === `${selectedRun.id}-m`}
                class="inline-flex items-center justify-center border-l border-danger/30 px-1 hover:bg-danger/20 transition-colors cursor-pointer"
              >
                <ChevronDown size={11} aria-hidden="true" />
              </button>
            {/if}
          </div>
          {#if openStopMenuId === `${selectedRun.id}-m` && selectedRun.status === "running"}
            <div
              transition:fly={{ y: -4, duration: 120 }}
              class="absolute top-full right-0 mt-1.5 z-50 min-w-[150px] rounded-lg border border-line bg-bg-elevated p-1 shadow-xl"
            >
              <button
                type="button"
                data-subagent-interrupt-mobile
                disabled={interruptingIds.has(selectedRun.id)}
                onclick={() => {
                  openStopMenuId = null;
                  void handleInterrupt(selectedRun.id);
                }}
                title="Clear the current stuck pass and restart it cleanly"
                class="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-fg hover:bg-bg-hover transition-colors cursor-pointer disabled:opacity-50"
              >
                <SkipForward size={12} class="text-fg-muted shrink-0" aria-hidden="true" />
                <span>Break loop</span>
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/if}

  <!-- Body -->
  <div class="flex-1 overflow-y-auto px-4 py-3">
    {#if !selectedRun}
      <!-- List View -->
      {#if sortedRuns.length === 0}
        <div class="flex h-full flex-col items-center justify-center gap-2 text-center text-fg-subtle py-12">
          <Bot size={28} class="opacity-40" aria-hidden="true" />
          <p class="text-sm font-medium text-fg-muted">No subagents in this chat</p>
          <p class="text-xs max-w-xs">
            Subagents spawned by the assistant will appear here with live progress and reports.
          </p>
        </div>
      {:else}
        <ul class="flex flex-col gap-2.5 list-none p-0 m-0" role="list">
          {#each sortedRuns as run (run.id)}
            {@const isLive = run.status === "running" || run.status === "queued"}
            {@const hasPendingApproval = run.activeToolExecutions.some(
              (t) => t.status === "awaiting_approval",
            )}
            <li
              class="rounded-xl border transition-colors bg-bg-elevated {hasPendingApproval
                ? 'border-warning/60'
                : isLive
                  ? 'border-accent/40'
                  : 'border-line hover:border-line-strong'}"
            >
              <div class="flex items-start gap-2 p-3">
                <button
                  type="button"
                  onclick={() => void subagentStore.selectRun(run.id)}
                  class="flex-1 min-w-0 text-left cursor-pointer group"
                >
                  <div class="text-sm font-semibold text-fg group-hover:text-accent transition-colors leading-snug break-words">
                    {run.title}
                  </div>
                  <div class="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span
                      data-subagent-status-pair
                      class="inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap"
                    >
                      <span
                        class="inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium {statusBadgeClass(
                          run.status,
                        )}"
                      >
                        {#if run.status === "running"}
                          <Loader2 size={10} class="animate-spin" aria-hidden="true" />
                        {:else if run.status === "completed"}
                          <CheckCircle2 size={10} aria-hidden="true" />
                        {:else if run.status === "error"}
                          <XCircle size={10} aria-hidden="true" />
                        {:else if run.status === "queued"}
                          <Clock size={10} aria-hidden="true" />
                        {/if}
                        <span>{statusLabel(run.status)}</span>
                      </span>
                      <span
                        class="rounded border border-line bg-bg-inset px-1.5 py-0.5 text-[10px] text-fg-subtle"
                      >
                        {run.allowWrites ? "Read-write" : "Read-only"}
                      </span>
                    </span>
                    {#if hasPendingApproval}
                      <span
                        class="inline-flex items-center gap-1 rounded border border-warning/50 bg-warning/15 px-1.5 py-0.5 text-[10px] font-semibold text-warning"
                      >
                        <ShieldAlert size={10} aria-hidden="true" />
                        <span>Needs approval</span>
                      </span>
                    {/if}
                  </div>

                  <div class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-subtle">
                    <span class="truncate max-w-[220px] text-fg-muted" title={run.model} data-subagent-model-name>
                      {displayModelName(run)}
                    </span>
                    {#if run.status !== "queued"}
                      <span class="inline-flex items-center gap-1" data-subagent-duration>
                        <Clock size={11} aria-hidden="true" />
                        <span class="tabular-nums">{formatDuration(run)}</span>
                      </span>
                    {/if}
                    <span class="inline-flex items-center gap-1">
                      <Wrench size={11} aria-hidden="true" />
                      <span>{run.stats?.toolCallCount ?? 0} tool{(run.stats?.toolCallCount ?? 0) === 1 ? "" : "s"}</span>
                    </span>
                    {#if run.filesChanged.length > 0}
                      <span class="inline-flex items-center gap-1 text-accent">
                        <FileCode2 size={11} aria-hidden="true" />
                        <span>{run.filesChanged.length} file{run.filesChanged.length === 1 ? "" : "s"}</span>
                      </span>
                    {/if}
                  </div>

                  {#if isLive && run.lastActivity}
                    <p class="mt-2 truncate rounded-md bg-bg-inset/80 px-2 py-1 font-mono text-[11px] text-fg-muted">
                      {run.lastActivity}
                    </p>
                  {:else if !isLive && run.report}
                    <p class="mt-2 line-clamp-2 text-xs text-fg-muted">
                      {run.report}
                    </p>
                  {:else if run.error}
                    <p class="mt-2 line-clamp-2 text-xs text-danger">
                      {run.error}
                    </p>
                  {/if}
                </button>

                {#if isLive}
                  <div class="flex items-center gap-1 shrink-0">
                    {#if run.status === "running"}
                      <button
                        type="button"
                        data-subagent-card-interrupt
                        disabled={interruptingIds.has(run.id)}
                        onclick={() => void handleInterrupt(run.id)}
                        aria-label="Break loop on subagent {run.title}"
                        title="Break loop: clear the current stuck pass and restart it cleanly"
                        class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-line bg-bg-inset text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <SkipForward size={12} aria-hidden="true" />
                      </button>
                    {/if}
                    <button
                      type="button"
                      disabled={stoppingIds.has(run.id)}
                      onclick={() => void handleStop(run.id)}
                      aria-label="Stop subagent {run.title}"
                      title="Stop subagent"
                      class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-danger/30 bg-danger/10 text-danger hover:bg-danger/20 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Square size={11} class="fill-current" aria-hidden="true" />
                    </button>
                  </div>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    {:else}
      <!-- Detail View -->
      <div class="flex flex-col gap-4">
        <!-- Status & Metadata Bar -->
        <div class="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-bg-elevated px-3 py-2 text-xs">
          <span
            data-subagent-status-pair
            class="inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap"
          >
            <span
              class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium {statusBadgeClass(
                selectedRun.status,
              )}"
            >
              {#if selectedRun.status === "running"}
                <Loader2 size={11} class="animate-spin" aria-hidden="true" />
              {:else if selectedRun.status === "completed"}
                <CheckCircle2 size={11} aria-hidden="true" />
              {:else if selectedRun.status === "error"}
                <XCircle size={11} aria-hidden="true" />
              {/if}
              <span>{statusLabel(selectedRun.status)}</span>
            </span>
            <span class="rounded border border-line bg-bg-inset px-1.5 py-0.5 text-[11px] text-fg-muted">
              {selectedRun.allowWrites ? "Read-write" : "Read-only"}
            </span>
          </span>
          <span class="text-[11px] text-fg-muted truncate max-w-[240px]" title={selectedRun.model} data-subagent-detail-model>
            {displayModelName(selectedRun)}
          </span>
          {#if selectedRun.status !== "queued"}
            <span class="text-fg-subtle tabular-nums" data-subagent-detail-duration>{formatDuration(selectedRun)}</span>
          {/if}
          <span class="text-fg-subtle">
            {selectedRun.stats?.toolCallCount ?? 0} tool call{(selectedRun.stats?.toolCallCount ?? 0) === 1 ? "" : "s"}
          </span>
          {#if selectedRun.stats?.totalTokens}
            <span class="text-fg-subtle tabular-nums">
              {selectedRun.stats.totalTokens.toLocaleString()} tok
            </span>
          {/if}
          {#if selectedRunTps}
            <span class="text-fg-subtle tabular-nums font-mono text-[11px]">
              {selectedRunTps} tok/s
            </span>
          {/if}
          {#if selectedRunStatsLines.length > 0}
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div
              bind:this={runStatsContainerEl}
              class="relative ml-auto shrink-0"
              onpointerenter={(e) => {
                if (e.pointerType === "mouse") {
                  showRunStats = true;
                  runStatsOpenedByHover = true;
                }
              }}
              onpointerleave={(e) => {
                if (e.pointerType === "mouse") {
                  showRunStats = false;
                  runStatsOpenedByHover = false;
                }
              }}
            >
              <button
                type="button"
                data-subagent-stats-btn
                aria-label={runStatsCopied ? "Copied subagent stats" : "Copy subagent response stats"}
                aria-expanded={showRunStats}
                title={runStatsCopied ? "Copied stats to clipboard" : "Click to copy subagent response stats"}
                onclick={handleCopyRunStats}
                class="flex h-6 w-6 items-center justify-center rounded transition-colors cursor-pointer {runStatsCopied
                  ? 'text-success'
                  : 'text-fg-subtle hover:text-fg hover:bg-bg-hover'}"
              >
                {#if runStatsCopied}
                  <Check size={12} aria-hidden="true" />
                {:else}
                  <Info size={12} aria-hidden="true" />
                {/if}
              </button>
              {#if showRunStats}
                <div
                  transition:fly={{ y: 4, duration: 140 }}
                  data-subagent-stats-tooltip
                  class="absolute top-full right-0 mt-1.5 z-40 flex flex-col gap-1 whitespace-nowrap rounded-lg border border-line bg-bg-elevated px-3 py-2 shadow-xl text-[11px] font-mono text-fg-muted max-w-[calc(100vw-2rem)]"
                >
                  {#each selectedRunStatsLines as line}
                    <span>{line}</span>
                  {/each}
                </div>
              {/if}
            </div>
          {/if}
        </div>

        <!-- Collapsible Instructions -->
        <div class="rounded-xl border border-line bg-bg-elevated overflow-hidden">
          <button
            type="button"
            aria-expanded={showInstructions}
            onclick={() => (showInstructions = !showInstructions)}
            class="flex w-full items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-fg-muted hover:text-fg hover:bg-bg-hover/60 transition-colors cursor-pointer"
          >
            <span class="flex items-center gap-1.5">
              {#if showInstructions}
                <ChevronDown size={13} aria-hidden="true" />
              {:else}
                <ChevronRight size={13} aria-hidden="true" />
              {/if}
              <span>Instructions from Main Model</span>
            </span>
          </button>
          {#if showInstructions}
            <div
              transition:slide={{ duration: 150 }}
              class="border-t border-line bg-bg-inset/50 px-3 py-2.5 text-xs text-fg whitespace-pre-wrap break-words"
            >
              {selectedRun.instructions}
            </div>
          {/if}
        </div>

        {#if selectedRun.error}
          <div
            role="alert"
            class="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
          >
            {selectedRun.error}
          </div>
        {/if}

        <!-- Files Changed -->
        {#if selectedRun.filesChanged.length > 0}
          <div class="rounded-xl border border-line bg-bg-elevated p-3">
            <h3 class="text-xs font-semibold uppercase tracking-wider text-fg-subtle mb-2">
              Files Changed ({selectedRun.filesChanged.length})
            </h3>
            {#if fileOpenError}
              <p class="mb-2 text-xs text-danger">{fileOpenError}</p>
            {/if}
            <ul class="flex flex-col gap-1 list-none p-0 m-0" role="list">
              {#each selectedRun.filesChanged as fc (fc.path)}
                <li>
                  <button
                    type="button"
                    disabled={fc.action === "delete"}
                    onclick={() => void handleOpenChangedFile(fc)}
                    class="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors {fc.action ===
                    'delete'
                      ? 'text-fg-subtle cursor-default'
                      : 'text-fg hover:bg-bg-hover cursor-pointer'}"
                  >
                    <span class="flex items-center gap-1.5 min-w-0 font-mono truncate">
                      <FileCode2 size={13} class="text-accent shrink-0" aria-hidden="true" />
                      <span class="truncate">{fc.path}</span>
                    </span>
                    <span class="shrink-0 flex items-center gap-1.5 font-mono text-[11px]">
                      {#if fc.diffStats && (fc.diffStats.added > 0 || fc.diffStats.removed > 0)}
                        <span class="text-success">+{fc.diffStats.added}</span>
                        <span class="text-danger">-{fc.diffStats.removed}</span>
                      {:else}
                        <span class="text-fg-subtle uppercase text-[10px]">{fc.action}</span>
                      {/if}
                    </span>
                  </button>
                </li>
              {/each}
            </ul>
          </div>
        {/if}

        <!-- Final Report (when finished) -->
        {#if !isSelectedRunning && selectedRun.report}
          <div class="rounded-xl border border-accent/30 bg-bg-elevated p-3.5">
            <h3 class="text-xs font-semibold uppercase tracking-wider text-accent mb-2">
              Report Returned to Main Model
            </h3>
            <div class="text-sm text-fg">
              <Markdown content={selectedRun.report} streaming={false} />
            </div>
          </div>
        {/if}

        <!-- Live / Full Activity Transcript -->
        <div class="rounded-xl border border-line bg-bg-elevated p-3.5">
          <h3 class="text-xs font-semibold uppercase tracking-wider text-fg-subtle mb-2">
            Activity Transcript
          </h3>
          {#if selectedRun.loadingTranscript}
            <div class="flex items-center gap-2 py-4 text-xs text-fg-subtle">
              <Loader2 size={14} class="animate-spin text-accent" aria-hidden="true" />
              <span>Loading transcript...</span>
            </div>
          {:else if detailDisplayItems.length > 0}
            <div class="flex flex-col gap-1 text-sm">
              {#each detailDisplayItems as item, itemIdx (item.id)}
                {#if item.kind === "work_group"}
                  <WorkActivityGroup
                    items={item.items}
                    streaming={isSelectedRunning}
                    fallbackDurationMs={selectedRunFallbackDurationMs}
                    isPrimaryGroup={item.id === soleWorkGroupId}
                    isTrailing={itemIdx === detailDisplayItems.length - 1}
                  />
                {:else if item.segment.type === "think"}
                  <ThinkingBlock
                    thinkingContent={item.segment.content}
                    thinkingDone={item.segment.isDone}
                    streaming={isSelectedRunning}
                    hasMainContent={true}
                  />
                {:else if item.segment.type === "tool" && item.segment.execution}
                  <ToolTranscriptBlock execution={item.segment.execution} />
                {:else if item.segment.type === "notice" && item.segment.content}
                  <div
                    data-context-notice={item.segment.noticeKind || "trimmed"}
                    class="my-1 flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs select-none {item.segment.noticeKind === 'tools_pruned' || item.segment.noticeKind === 'loop_stopped'
                      ? 'border-warning/35 bg-warning/10 text-warning'
                      : 'border-line/70 bg-bg-inset/70 text-fg-muted'}"
                  >
                    {#if item.segment.noticeKind === "tools_pruned" || item.segment.noticeKind === "loop_stopped"}
                      <AlertTriangle size={12} class="shrink-0" />
                    {:else if item.segment.noticeKind === "loop_recovered"}
                      <RotateCcw size={12} class="shrink-0" />
                    {:else}
                      <Scissors size={12} class="shrink-0" />
                    {/if}
                    <span>{item.segment.content}</span>
                  </div>
                {:else if item.segment.type === "text" && item.segment.content}
                  <Markdown content={item.segment.content} streaming={isSelectedRunning} />
                {/if}
              {/each}
            </div>
          {:else if isSelectedRunning}
            <div class="flex items-center gap-2 py-4 text-xs text-fg-subtle">
              <Loader2 size={14} class="animate-spin text-accent" aria-hidden="true" />
              <span>
                {selectedRun.status === "queued"
                  ? "Waiting for an available subagent slot..."
                  : "Starting subagent..."}
              </span>
            </div>
          {:else}
            <p class="text-xs text-fg-subtle py-2">No transcript recorded.</p>
          {/if}
        </div>
      </div>
    {/if}
  </div>
</div>

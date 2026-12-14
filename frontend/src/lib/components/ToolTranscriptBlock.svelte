<script lang="ts">
  import type { ToolExecutionEvent } from "../types";
  import {
    Wrench,
    ChevronRight,
    Loader2,
    Check,
    XCircle,
    Ban,
    ShieldAlert,
    ShieldCheck,
    RotateCcw,
    Terminal,
    Globe,
    Pencil,
    CornerDownLeft,
    Minimize2,
    Bot,
    ExternalLink,
    Clock,
  } from "@lucide/svelte";
  import { slide } from "svelte/transition";
  import { submitToolApproval } from "../api";
  import { chatStore } from "../stores/chat.svelte";
  import { subagentStore } from "../stores/subagents.svelte";
  import ScrollFadeBox from "./ui/ScrollFadeBox.svelte";

  type CommandOptionKey = "once" | "conversation" | "folder" | "global" | "reject";

  const SUBCOMMAND_CLIS = new Set([
    "git", "npm", "pnpm", "yarn", "cargo", "go", "docker", "podman",
    "kubectl", "pip", "pip3", "uv", "apt", "apt-get", "pacman", "brew", "bun", "deno",
  ]);
  const PACKAGE_RUNNER_CLIS = new Set(["npx", "pnpx", "bunx", "uvx"]);

  function deriveClientSuggestedPattern(command: string): string {
    const trimmed = command.trim();
    if (!trimmed) return "";
    if (/[\r\n\0;|&><`()]|\$\(/.test(trimmed)) return trimmed;
    const tokens = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
    if (tokens.length === 0) return trimmed;
    const bin = tokens[0] ?? trimmed;
    const baseBin = bin.split("/").pop()?.toLowerCase() ?? bin.toLowerCase();
    if (PACKAGE_RUNNER_CLIS.has(baseBin)) {
      const parts = [bin];
      for (let i = 1; i < tokens.length && i <= 4; i++) {
        const tok = tokens[i];
        if (!tok) break;
        parts.push(tok);
        if (!tok.startsWith("-")) break;
      }
      return parts.join(" ");
    }
    const second = tokens[1];
    if (SUBCOMMAND_CLIS.has(baseBin) && second && !second.startsWith("-")) {
      return `${bin} ${second}`;
    }
    return bin;
  }

  let { execution }: { execution: ToolExecutionEvent } = $props();
  let isExpanded = $state(false);
  let isSubmittingDecision = $state(false);
  let approvalError = $state<string | null>(null);
  let isReverting = $state(false);
  let revertError = $state<string | null>(null);
  let editedCommandDraft = $state("");
  let allowNetworkChoice = $state(false);
  let selectedCommandOption = $state<CommandOptionKey>("once");
  let rejectFeedbackDraft = $state("");
  let rejectFeedbackEl = $state<HTMLInputElement | null>(null);
  let approvalCardEl = $state<HTMLDivElement | null>(null);
  let initializedApprovalCallId = $state<string | null>(null);

  $effect(() => {
    if (execution?.status === "awaiting_approval" && execution.callId !== initializedApprovalCallId) {
      initializedApprovalCallId = execution.callId;
      editedCommandDraft = execution.commandPreview || "";
      allowNetworkChoice = Boolean(execution.allowNetworkDefault);
      selectedCommandOption = "once";
      rejectFeedbackDraft = "";
      approvalError = null;
    } else if (execution?.status !== "awaiting_approval" && initializedApprovalCallId === execution?.callId) {
      initializedApprovalCallId = null;
    }
  });

  $effect(() => {
    if (selectedCommandOption === "reject" && rejectFeedbackEl) {
      requestAnimationFrame(() => rejectFeedbackEl?.focus());
    }
  });

  let livePatternPreview = $derived.by(() => {
    if (execution?.editableCommand && editedCommandDraft.trim() !== (execution.commandPreview || "").trim()) {
      return deriveClientSuggestedPattern(editedCommandDraft);
    }
    return execution?.suggestedPattern || deriveClientSuggestedPattern(editedCommandDraft || execution?.commandPreview || "");
  });

  let shortPatternLabel = $derived(
    livePatternPreview.length > 48 ? `${livePatternPreview.slice(0, 45)}...` : livePatternPreview,
  );

  let commandApprovalOptions = $derived.by(() => {
    const opts: Array<{
      key: CommandOptionKey;
      scopePrefix?: string;
      label: string;
      sublabel?: string;
      showNetTag?: boolean;
    }> = [
      { key: "once", label: "Yes, allow this time" },
      {
        key: "conversation",
        scopePrefix: "This chat",
        label: `Always allow '${shortPatternLabel}'`,
        showNetTag: true,
      },
    ];
    if (execution?.folderId) {
      opts.push({
        key: "folder",
        scopePrefix: `Folder: ${execution.folderName || "this folder"}`,
        label: `Always allow '${shortPatternLabel}'`,
        showNetTag: true,
      });
    }
    opts.push(
      {
        key: "global",
        scopePrefix: "Always",
        label: `Allow '${shortPatternLabel}' everywhere`,
        showNetTag: true,
      },
      {
        key: "reject",
        label: "No",
        sublabel: "(tell the agent what to do instead)",
      },
    );
    return opts;
  });

  let isCommandModified = $derived(
    Boolean(
      execution?.editableCommand &&
        editedCommandDraft.trim() !== (execution.commandPreview || "").trim(),
    ),
  );

  let displayName = $derived.by(() => {
    if (!execution?.toolName) return "";
    const parts = execution.toolName.split("__");
    return parts.length > 1 ? parts.slice(1).join("__") : execution.toolName;
  });

  let linkedSubagent = $derived(
    displayName === "spawn_subagent"
      ? subagentStore.findRun(execution?.subagentId || execution?.callId)
      : null,
  );

  let isSubagentQueued = $derived(
    displayName === "spawn_subagent" &&
      (execution?.status === "executing" || execution?.status === "polling") &&
      linkedSubagent?.status === "queued",
  );

  let isSubagentActivelyRunning = $derived(
    displayName === "spawn_subagent" &&
      (execution?.status === "executing" || execution?.status === "polling") &&
      linkedSubagent?.status !== "queued",
  );

  function shortBasename(rawPath: string): string {
    const clean = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!clean || clean === ".") return ".";
    const segs = clean.split("/");
    return segs.length > 2 ? `${segs[segs.length - 2]}/${segs[segs.length - 1]}` : clean;
  }

  let actionSummary = $derived.by((): { verb: string; detail: string; isCode?: boolean } => {
    const name = displayName;
    const args = execution?.args ?? {};
    const active =
      execution?.status === "executing" ||
      execution?.status === "polling" ||
      execution?.status === "awaiting_approval";
    if (name === "context_notice") {
      const kind = typeof args.kind === "string" ? args.kind : "trimmed";
      const rawMsg = typeof execution?.message === "string" ? execution.message.trim() : "";
      switch (kind) {
        case "loop_recovered":
          return {
            verb: "Tool loop detected",
            detail: rawMsg.replace(/^Tool loop detected(?:\s*)/i, ""),
          };
        case "loop_stopped":
          return {
            verb: "Tool use stopped",
            detail: rawMsg.replace(/^Tool use stopped(?:\s*)/i, ""),
          };
        case "tools_pruned":
          return { verb: "Tool outputs pruned", detail: rawMsg };
        case "compacted":
          return { verb: "Compacted", detail: rawMsg };
        default:
          return { verb: "Context trimmed", detail: rawMsg };
      }
    }

    if (name === "spawn_subagent") {
      const title =
        (typeof args.title === "string" && args.title.trim()) ||
        linkedSubagent?.title ||
        "Subtask";
      return {
        verb: active ? "Subagent:" : "Subagent:",
        detail: title,
        isCode: false,
      };
    }
    if (name === "workspace_run") {
      const cmd = (execution?.commandPreview || (typeof args.command === "string" ? args.command : "")).trim();
      return {
        verb: execution?.status === "awaiting_approval" ? "Run" : active ? "Running" : "Ran",
        detail: cmd || "command",
        isCode: true,
      };
    }
    if (name === "workspace_read") {
      const p = typeof args.path === "string" ? shortBasename(args.path) : "";
      return { verb: active ? "Reading" : "Read", detail: p || "file", isCode: true };
    }
    if (name === "workspace_edit") {
      const p = typeof args.path === "string" ? shortBasename(args.path) : "";
      return {
        verb: execution?.status === "awaiting_approval" ? "Edit" : active ? "Editing" : "Edited",
        detail: p || "file",
        isCode: true,
      };
    }
    if (name === "workspace_write") {
      const p = typeof args.path === "string" ? shortBasename(args.path) : "";
      return {
        verb: execution?.status === "awaiting_approval" ? "Write" : active ? "Writing" : "Wrote",
        detail: p || "file",
        isCode: true,
      };
    }
    if (name === "workspace_delete") {
      const p = typeof args.path === "string" ? shortBasename(args.path) : "";
      return {
        verb: execution?.status === "awaiting_approval" ? "Delete" : active ? "Deleting" : "Deleted",
        detail: p || "file",
        isCode: true,
      };
    }
    if (name === "workspace_rename") {
      const from = typeof args.from_path === "string" ? shortBasename(args.from_path) : "";
      const to = typeof args.to_path === "string" ? shortBasename(args.to_path) : "";
      return {
        verb: execution?.status === "awaiting_approval" ? "Rename" : active ? "Renaming" : "Renamed",
        detail: from && to ? `${from} -> ${to}` : from || to || "file",
        isCode: true,
      };
    }
    if (name === "workspace_list") {
      const p = typeof args.path === "string" && args.path.trim() && args.path.trim() !== "." ? shortBasename(args.path) : "workspace";
      return { verb: active ? "Listing" : "Listed", detail: p, isCode: p !== "workspace" };
    }
    if (name === "workspace_search") {
      const q = typeof args.query === "string" ? args.query : typeof args.pattern === "string" ? args.pattern : "";
      return { verb: active ? "Searching" : "Searched", detail: q ? `"${q}"` : "workspace" };
    }
    if (name === "create_artifact" || name === "update_artifact" || name === "present_artifact") {
      const fn = typeof args.filename === "string" ? args.filename : "";
      const verb =
        name === "create_artifact"
          ? active ? "Creating" : "Created"
          : name === "update_artifact"
            ? active ? "Updating" : "Updated"
            : active ? "Presenting" : "Presented";
      return { verb, detail: fn || "artifact", isCode: Boolean(fn) };
    }
    if (name === "execute_skill_script") {
      const sc = typeof args.script === "string" ? args.script : typeof args.script_name === "string" ? args.script_name : "";
      return { verb: active ? "Running script" : "Ran script", detail: sc, isCode: Boolean(sc) };
    }
    if (name === "read_skill_file") {
      const p = typeof args.path === "string" ? args.path : typeof args.filename === "string" ? args.filename : "";
      const detail = typeof args.skill_name === "string" && args.skill_name && p ? `${args.skill_name}/${p}` : p || "skill file";
      return { verb: active ? "Reading skill file" : "Read skill file", detail, isCode: Boolean(p) };
    }
    if (name === "context_compaction") {
      const rawMsg = typeof execution?.message === "string" ? execution.message.trim() : "";
      if (active) {
        const cleaned = rawMsg.replace(/^Compacting\s+/i, "");
        return {
          verb: "Compacting",
          detail: cleaned || "conversation context...",
        };
      }
      return {
        verb: "Compacted",
        detail: rawMsg || "conversation context",
      };
    }
    if (name === "write_implementation_plan" || name === "read_implementation_plan") {
      const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : "implementation_plan.md";
      const verb =
        name === "write_implementation_plan"
          ? active ? "Writing plan" : "Wrote plan"
          : active ? "Reading plan" : "Read plan";
      return { verb, detail: title };
    }
    if (name === "checklist_set" || name === "checklist_update" || name === "checklist_get") {
      let summaryDetail = typeof args.title === "string" ? args.title.trim() : "";
      if (!active && typeof execution?.result === "string") {
        try {
          const parsed = JSON.parse(execution.result);
          if (typeof parsed?.summary === "string" && parsed.summary) {
            summaryDetail = parsed.title ? `${parsed.title} (${parsed.summary})` : parsed.summary;
          } else if (parsed?.action === "cleared") {
            summaryDetail = "cleared";
          }
        } catch { }
      }
      if (!summaryDetail && name === "checklist_set" && Array.isArray(args.items)) {
        summaryDetail = `${args.items.length} ${args.items.length === 1 ? "step" : "steps"}`;
      }
      const verb =
        name === "checklist_set"
          ? active ? "Creating checklist" : "Created checklist"
          : name === "checklist_update"
            ? active ? "Updating checklist" : "Updated checklist"
            : active ? "Reading checklist" : "Read checklist";
      return { verb, detail: summaryDetail };
    }
    if (
      name === "scratchpad_set" ||
      name === "scratchpad_get" ||
      name === "scratchpad_update" ||
      name === "scratchpad_delete"
    ) {
      const k = typeof args.key === "string" ? args.key : "";
      if (name === "scratchpad_delete" && args.all === true) {
        return { verb: active ? "Clearing notes" : "Cleared notes", detail: "scratchpad" };
      }
      const verb =
        name === "scratchpad_set"
          ? active ? "Saving note" : "Saved note"
          : name === "scratchpad_update"
            ? active ? "Updating note" : "Updated note"
            : name === "scratchpad_delete"
              ? active ? "Deleting note" : "Deleted note"
              : active ? "Reading note" : "Read note";
      return { verb, detail: k };
    }
    const hint =
      typeof args.query === "string"
        ? args.query
        : typeof args.url === "string"
          ? args.url
          : typeof args.path === "string"
            ? shortBasename(args.path)
            : typeof args.filename === "string"
              ? args.filename
              : "";
    return { verb: name, detail: hint };
  });

  let diffStats = $derived.by(() => {
    if (execution?.diffStats) {
      const { added, removed } = execution.diffStats;
      if (added === 0 && removed === 0) return null;
      return { added, removed };
    }
    if (!extractedDiffLines) return null;
    let added = 0;
    let removed = 0;
    for (const line of extractedDiffLines) {
      if (line.startsWith("+") && !line.startsWith("+++")) {
        added++;
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        removed++;
      } else {
        // Recover omitted count from older persisted diffs that lacked diffStats
        const omittedAdded = line.match(/^\.\.\.\s*\((\d+)\s+more\s+added\s+lines?\s+omitted\)/i);
        if (omittedAdded) {
          added += Number(omittedAdded[1]) || 0;
          continue;
        }
        const omittedRemoved = line.match(/^\.\.\.\s*\((\d+)\s+more\s+removed\s+lines?\s+omitted\)/i);
        if (omittedRemoved) {
          removed += Number(omittedRemoved[1]) || 0;
        }
      }
    }
    if (added === 0 && removed === 0) return null;
    return { added, removed };
  });

  let formattedToolDuration = $derived.by(() => {
    const ms = execution?.durationMs;
    if (typeof ms !== "number" || ms < 1000) return "";
    const secs = ms / 1000;
    return secs < 60 ? `${secs.toFixed(secs < 10 ? 1 : 0)}s` : `${Math.floor(secs / 60)}m ${Math.round(secs % 60)}s`;
  });

  let statusColorClass = $derived.by(() => {
    if (isSubagentQueued) return "text-fg-subtle";
    if (execution?.status === "completed") return "text-success";
    if (execution?.status === "error") return "text-danger";
    if (execution?.status === "cancelled") return "text-fg-muted";
    if (execution?.status === "awaiting_approval") return "text-warning";
    if (execution?.status === "polling") return "text-info";
    if (execution?.status === "executing") return "text-accent";
    return "text-fg-subtle";
  });

  let extractedDiffLines = $derived.by(() => {
    if (execution?.diffPreview) {
      return execution.diffPreview.split("\n");
    }
    const res = execution?.result || "";
    const match = res.match(/```diff\n([\s\S]*?)\n```/);
    if (match?.[1]) {
      return match[1].split("\n");
    }
    return null;
  });

  let cleanResultText = $derived.by(() => {
    const res = execution?.result || "";
    if (!res) return "";
    return res.replace(/\n```diff\n[\s\S]*?\n```$/, "").trim();
  });

  async function handleApprovalDecision(
    approved: boolean,
    approveAllInTurn = false,
    approvalScope: "once" | "conversation" | "folder" | "global" = "once",
    rejectFeedback?: string,
  ) {
    if (!execution?.callId || isSubmittingDecision) return;
    if (approved && execution.editableCommand && !editedCommandDraft.trim()) {
      approvalError = "Command cannot be empty.";
      return;
    }
    isSubmittingDecision = true;
    approvalError = null;
    try {
      const options: {
        approvalScope?: "once" | "conversation" | "folder" | "global";
        allowNetwork?: boolean;
        editedCommand?: string;
        rejectFeedback?: string;
      } = {};
      if (execution.commandPreview !== undefined) {
        options.allowNetwork = allowNetworkChoice;
        if (approved) {
          options.approvalScope = approvalScope;
        }
      }
      if (approved && execution.editableCommand && editedCommandDraft.trim()) {
        options.editedCommand = editedCommandDraft.trim();
      }
      if (!approved && rejectFeedback && rejectFeedback.trim()) {
        options.rejectFeedback = rejectFeedback.trim();
      }
      const res = await submitToolApproval(
        execution.callId,
        approved,
        chatStore.activeConversationId,
        approveAllInTurn,
        options,
      );
      if (res && res.resolved === false) {
        // Approval was already resolved or expired on the backend; dismiss the stale prompt immediately
        chatStore.markToolApprovalSubmitted(execution.callId, approved, options);
      } else {
        chatStore.markToolApprovalSubmitted(execution.callId, approved, options);
      }
    } catch (err) {
      console.error("Failed to submit tool approval:", err);
      approvalError = (err as Error).message || "Failed to submit approval decision.";
    } finally {
      isSubmittingDecision = false;
    }
  }

  function submitSelectedCommandOption() {
    if (selectedCommandOption === "reject") {
      void handleApprovalDecision(false, false, "once", rejectFeedbackDraft);
    } else {
      void handleApprovalDecision(true, false, selectedCommandOption);
    }
  }

  function isEditableTarget(el: HTMLElement | null): boolean {
    if (!el) return false;
    const tag = el.tagName?.toLowerCase();
    if (tag === "textarea" || tag === "select" || el.isContentEditable) return true;
    if (tag === "input") {
      const inputType = (el as HTMLInputElement).type?.toLowerCase();
      return inputType !== "checkbox" && inputType !== "radio" && inputType !== "button";
    }
    return false;
  }

  function processCommandApprovalKeydown(e: KeyboardEvent, fromGlobal: boolean) {
    if (execution?.status !== "awaiting_approval" || execution.commandPreview === undefined) return;
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;

    const target = (e.target as HTMLElement | null) ?? (document.activeElement as HTMLElement | null);
    if (isEditableTarget(target)) return;

    const isInsideThisCard = Boolean(approvalCardEl && target && approvalCardEl.contains(target));

    if (fromGlobal) {
      if (isInsideThisCard) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (target?.closest("[data-approval-card]")) return;
      if (!approvalCardEl || approvalCardEl.offsetParent === null) return;
      const firstCard = document.querySelector('[data-approval-card][data-command-approval="true"]');
      if (firstCard !== approvalCardEl) return;
    }

    const opts = commandApprovalOptions;
    if (/^[1-9]$/.test(e.key)) {
      const num = Number(e.key);
      if (num <= opts.length) {
        if (e.repeat) return;
        const targetOpt = opts[num - 1];
        if (!targetOpt) return;
        e.preventDefault();
        e.stopPropagation();
        if (selectedCommandOption === targetOpt.key && targetOpt.key !== "reject") {
          submitSelectedCommandOption();
        } else {
          selectedCommandOption = targetOpt.key;
        }
        return;
      }
    }

    const isNeutralFocus =
      isInsideThisCard ||
      target === document.body ||
      target === document.documentElement;
    if (!isNeutralFocus) return;

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const idx = opts.findIndex((o) => o.key === selectedCommandOption);
      const nextIdx =
        e.key === "ArrowDown"
          ? (idx + 1) % opts.length
          : (idx - 1 + opts.length) % opts.length;
      const nextOpt = opts[nextIdx];
      if (nextOpt) selectedCommandOption = nextOpt.key;
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      const focusedButton = target?.closest("button");
      if (focusedButton && !focusedButton.hasAttribute("data-approval-option")) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      submitSelectedCommandOption();
    }
  }

  function handleCommandCardKeydown(e: KeyboardEvent) {
    processCommandApprovalKeydown(e, false);
  }

  $effect(() => {
    if (execution?.status !== "awaiting_approval" || execution.commandPreview === undefined) return;
    const listener = (e: KeyboardEvent) => processCommandApprovalKeydown(e, true);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  });

  async function handleRevert(e: MouseEvent) {
    e.stopPropagation();
    if (!execution?.checkpointId || execution.reverted || isReverting) return;
    isReverting = true;
    revertError = null;
    try {
      await chatStore.revertCheckpoint(execution.checkpointId, execution.callId);
    } catch (err) {
      revertError = (err as Error).message || "Failed to revert edit.";
    } finally {
      isReverting = false;
    }
  }
</script>

{#if execution}
  <div class="my-1 text-xs">
    <div class="flex w-full items-center gap-1">
      <button
        type="button"
        onclick={() => (isExpanded = !isExpanded)}
        aria-expanded={isExpanded}
        class="flex flex-1 min-w-0 items-center gap-1 text-fg-muted transition-colors hover:text-fg font-medium cursor-pointer"
      >
        <ChevronRight
          size={14}
          class="shrink-0 transition-transform duration-200 {isExpanded
            ? 'rotate-90'
            : ''}"
        />
        <div class="flex items-center gap-1.5 min-w-0">
          {#if displayName === "context_compaction" || displayName === "context_notice"}
            <Minimize2
              size={13}
              class="shrink-0 {execution.status === 'polling' ||
              execution.status === 'executing'
                ? 'animate-pulse text-accent'
                : 'text-fg-subtle'}"
            />
          {:else if displayName === "spawn_subagent"}
            <Bot
              size={13}
              data-subagent-icon
              class="shrink-0 {isSubagentActivelyRunning
                ? 'animate-pulse text-accent'
                : 'text-fg-subtle'}"
            />
          {:else}
            <Wrench
              size={13}
              class="shrink-0 {execution.status === 'polling' ||
              execution.status === 'executing' ||
              execution.status === 'awaiting_approval'
                ? 'animate-pulse text-accent'
                : 'text-fg-subtle'}"
            />
          {/if}
          <span class="shrink-0 text-fg-muted">{actionSummary.verb}</span>
          {#if actionSummary.detail}
            <span
              class="truncate {actionSummary.isCode ? 'font-mono text-[11px] text-fg' : 'text-fg'}"
              title={actionSummary.detail}
            >
              {actionSummary.detail}
            </span>
          {/if}
          {#if displayName === "spawn_subagent"}
            <span class="hidden sm:inline-flex shrink-0 items-center rounded border border-line bg-bg-inset px-1.5 py-0.5 text-[10px] text-fg-subtle">
              {execution.args?.allow_writes || linkedSubagent?.allowWrites ? "Read-write" : "Read-only"}
            </span>
          {/if}
          {#if diffStats && execution.status !== "awaiting_approval"}
            <span class="shrink-0 inline-flex items-center gap-1 font-mono text-[10px]">
              <span class="text-success">+{diffStats.added}</span>
              <span class="text-danger">-{diffStats.removed}</span>
            </span>
          {/if}
          {#if execution.commandEdited}
            <span
              class="shrink-0 inline-flex items-center gap-0.5 rounded bg-accent/15 border border-accent/30 px-1.5 py-0.5 text-[10px] font-medium text-accent"
              title={execution.originalCommand ? `Original: ${execution.originalCommand}` : "Command edited before running"}
            >
              <Pencil size={9} />
              <span>Edited</span>
            </span>
          {/if}
          {#if execution.sandboxKind && execution.status !== "awaiting_approval"}
            <span
              class="hidden sm:inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 font-mono text-[10px] {execution.sandboxKind === 'unsandboxed'
                ? 'border-danger/40 bg-danger/10 text-danger'
                : 'border-line bg-bg-inset text-fg-subtle'}"
            >
              {execution.sandboxKind}
            </span>
          {/if}
        </div>

        <span
          data-tool-status
          class="ml-auto shrink-0 flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-fg-subtle"
        >
          {#if formattedToolDuration && (execution.status === "completed" || execution.status === "error")}
            <span class="hidden sm:inline font-mono lowercase text-fg-subtle/80">{formattedToolDuration}</span>
          {/if}
          {#if isSubagentQueued}
            <Clock size={11} class="shrink-0 text-fg-subtle" />
            <span class="hidden sm:inline">Queued</span>
          {:else if execution.status === "completed"}
            {#if displayName === "spawn_subagent" && linkedSubagent?.status === "stopped_by_user"}
              <Ban size={11} class="shrink-0 text-fg-muted" />
              <span class="hidden sm:inline">Stopped</span>
            {:else if displayName === "spawn_subagent" && linkedSubagent?.status === "cancelled"}
              <Ban size={11} class="shrink-0 text-fg-muted" />
              <span class="hidden sm:inline">Cancelled</span>
            {:else if displayName === "spawn_subagent" && linkedSubagent?.status === "timeout"}
              <Clock size={11} class="shrink-0 text-warning" />
              <span class="hidden sm:inline">Timed Out</span>
            {:else if displayName === "spawn_subagent" && linkedSubagent?.status === "round_limit"}
              <ShieldAlert size={11} class="shrink-0 text-warning" />
              <span class="hidden sm:inline">Round Limit</span>
            {:else if displayName === "spawn_subagent" && linkedSubagent?.status === "error"}
              <XCircle size={11} class="shrink-0 text-danger" />
              <span class="hidden sm:inline">Error</span>
            {:else}
              <Check size={11} class="shrink-0 {statusColorClass}" />
              <span class="hidden sm:inline">Done</span>
            {/if}
          {:else if execution.status === "error"}
            <XCircle size={11} class="shrink-0 {statusColorClass}" />
            <span class="hidden sm:inline">Error</span>
          {:else if execution.status === "cancelled"}
            <Ban size={11} class="shrink-0 {statusColorClass}" />
            <span class="hidden sm:inline">Cancelled</span>
          {:else if execution.status === "awaiting_approval"}
            <ShieldAlert size={11} class="shrink-0 {statusColorClass}" />
            <span class="text-warning font-semibold">Approval Required</span>
          {:else if execution.status === "polling" || execution.status === "executing"}
            <Loader2 size={11} class="animate-spin shrink-0 {statusColorClass}" />
            <span class="hidden sm:inline"
              >{execution.status === "polling" ? "Polling" : "Running"}</span
            >
          {/if}
        </span>
      </button>

      {#if displayName === "spawn_subagent" && (linkedSubagent || execution.subagentId)}
        <button
          type="button"
          onclick={() => subagentStore.openPanel(linkedSubagent?.id || execution.subagentId)}
          title="Inspect subagent progress and transcript in the side panel"
          class="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-bg-inset px-2 py-0.5 text-[11px] font-medium text-fg-muted hover:text-fg hover:border-line-strong transition-colors cursor-pointer"
        >
          <span>Inspect</span>
          <ExternalLink size={10} aria-hidden="true" />
        </button>
      {/if}
    </div>

    {#if revertError && !isExpanded}
      <div class="mt-1 pl-5 text-[11px] text-danger">{revertError}</div>
    {/if}

    {#if execution.status === "awaiting_approval"}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        bind:this={approvalCardEl}
        transition:slide={{ duration: 180 }}
        data-approval-card={execution.callId}
        data-command-approval={execution.commandPreview !== undefined ? "true" : undefined}
        onkeydown={handleCommandCardKeydown}
        class="mt-2 ml-4 rounded-xl border {execution.sandboxKind === 'unsandboxed'
          ? 'border-danger/60'
          : 'border-warning/50'} bg-bg p-3 space-y-2.5 shadow-md"
      >
        <!-- Header row: title + sandbox status badges -->
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 text-xs font-semibold text-fg min-w-0">
            {#if execution.commandPreview !== undefined}
              <Terminal
                size={14}
                class="{execution.sandboxKind === 'unsandboxed' ? 'text-danger' : 'text-warning'} shrink-0"
              />
            {:else}
              <ShieldAlert
                size={14}
                class="{execution.sandboxKind === 'unsandboxed' ? 'text-danger' : 'text-warning'} shrink-0"
              />
            {/if}
            <span class="truncate">{execution.message || `Approve ${displayName}?`}</span>
          </div>
          {#if execution.sandboxKind}
            <div class="flex flex-wrap items-center gap-1.5 shrink-0">
              <span
                class="inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] {execution.sandboxKind === 'unsandboxed'
                  ? 'border-danger/50 bg-danger/15 text-danger font-semibold'
                  : 'border-line bg-bg-inset text-fg-muted'}"
              >
                <ShieldCheck size={10} />
                <span>
                  {execution.sandboxKind === "unsandboxed"
                    ? "UNSANDBOXED"
                    : `Sandbox: ${execution.sandboxKind}`}
                </span>
              </span>
              {#if execution.sandboxReadOnly !== undefined}
                <span class="rounded-md border border-line bg-bg-inset px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle">
                  {execution.sandboxReadOnly ? "read-only" : "read-write"}
                </span>
              {/if}
            </div>
          {/if}
        </div>

        {#if approvalError}
          <div class="rounded-md border border-danger/40 bg-danger/10 px-2 py-1 text-[11px] text-danger">
            {approvalError}
          </div>
        {/if}

        <!-- Preview container (Command or Diff) -->
        {#if execution.commandPreview !== undefined}
          <div
            data-approval-preview
            class="rounded-lg border border-line bg-bg-inset p-2 font-mono text-[11px] space-y-1.5"
          >
            <div class="flex items-center justify-between gap-2 text-fg-subtle text-[10px]">
              <div class="flex items-center gap-1.5 min-w-0">
                <Terminal size={11} class="text-accent shrink-0" />
                <span class="truncate">Working directory: {execution.cwd || "."}</span>
              </div>
              {#if execution.editableCommand}
                <div class="flex items-center gap-1.5 shrink-0">
                  {#if isCommandModified}
                    <span class="text-accent font-sans font-medium">Edited</span>
                    <button
                      type="button"
                      onclick={() => (editedCommandDraft = execution.commandPreview || "")}
                      class="font-sans text-[10px] text-fg-subtle hover:text-fg underline cursor-pointer"
                    >
                      Reset
                    </button>
                  {:else}
                    <span class="font-sans text-[10px] text-fg-subtle">Editable before running</span>
                  {/if}
                </div>
              {/if}
            </div>
            {#if execution.editableCommand}
              <div class="flex items-start gap-1.5">
                <span class="text-accent select-none pt-1">$</span>
                <textarea
                  bind:value={editedCommandDraft}
                  rows={Math.min(6, Math.max(1, editedCommandDraft.split("\n").length))}
                  spellcheck={false}
                  aria-label="Edit command before approval"
                  class="w-full resize-y rounded border border-line/70 bg-bg px-2 py-1 font-mono text-[11px] text-fg focus:border-accent focus:outline-none"
                ></textarea>
              </div>
            {:else}
              <div class="text-fg break-all select-all">$ {execution.commandPreview}</div>
            {/if}

            <!-- Allow network switch inside command preview -->
            <div class="flex flex-wrap items-center gap-2 pt-1 border-t border-line/40 font-sans">
              <label
                class="inline-flex items-center gap-1.5 text-[11px] text-fg-muted hover:text-fg cursor-pointer select-none"
              >
                <span class="relative inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                  <input
                    type="checkbox"
                    bind:checked={allowNetworkChoice}
                    aria-label="Allow network access for this command"
                    class="peer sr-only"
                  />
                  <span
                    class="flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-accent/50 {allowNetworkChoice
                      ? 'border-accent bg-accent text-accent-fg'
                      : 'border-line bg-bg text-transparent'}"
                  >
                    <Check size={10} strokeWidth={3} />
                  </span>
                </span>
                <Globe size={12} class={allowNetworkChoice ? "text-accent" : "text-fg-subtle"} />
                <span>Allow network</span>
              </label>
              {#if execution.networkHint && !allowNetworkChoice}
                <span class="rounded bg-warning/15 border border-warning/30 px-1.5 py-0.5 text-[10px] text-warning">
                  Looks network-bound
                </span>
              {/if}
            </div>
          </div>

          <!-- Antigravity-style numbered approval options -->
          <div class="flex flex-col gap-1" role="radiogroup" aria-label="Command approval options">
            {#each commandApprovalOptions as opt, idx (opt.key)}
              {@const isSelected = selectedCommandOption === opt.key}
              <div class="flex flex-col gap-1">
                <button
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  data-approval-option={opt.key}
                  onclick={() => (selectedCommandOption = opt.key)}
                  class="flex w-full items-start sm:items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer {isSelected
                    ? 'border-accent bg-accent/15 text-fg font-medium shadow-xs'
                    : 'border-line/70 bg-bg-elevated text-fg-muted hover:bg-bg-hover/70 hover:border-line hover:text-fg'}"
                >
                  <span
                    class="mt-0.5 sm:mt-0 flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded border font-mono text-[10px] {isSelected
                      ? 'border-accent/60 bg-accent/20 text-accent'
                      : 'border-line bg-bg text-fg-subtle'}"
                  >
                    {idx + 1}
                  </span>
                  <span class="min-w-0 flex-1 whitespace-normal leading-snug [overflow-wrap:anywhere]">
                    {#if opt.scopePrefix}
                      <span
                        class="mr-1.5 inline-block max-w-full truncate align-bottom rounded border border-line/80 bg-bg-inset px-1.5 py-0.5 text-[10px] font-semibold text-fg"
                      >
                        {opt.scopePrefix}
                      </span>
                    {/if}
                    <span>{opt.label}</span>
                    {#if opt.sublabel}
                      <span class="text-fg-subtle font-normal ml-1">{opt.sublabel}</span>
                    {/if}
                  </span>
                  {#if opt.showNetTag}
                    <span
                      class="mt-0.5 sm:mt-0 shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] {allowNetworkChoice
                        ? 'bg-accent/15 text-accent'
                        : 'bg-bg-inset text-fg-subtle'}"
                    >
                      {allowNetworkChoice ? "with network" : "offline"}
                    </span>
                  {/if}
                </button>

                {#if opt.key === "reject" && isSelected}
                  <div class="pl-7 pr-1 pb-0.5">
                    <input
                      bind:this={rejectFeedbackEl}
                      type="text"
                      bind:value={rejectFeedbackDraft}
                      placeholder="Tell the agent what to do instead (optional)..."
                      aria-label="Tell the agent what to do instead"
                      onkeydown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          submitSelectedCommandOption();
                        }
                      }}
                      class="w-full rounded-md border border-accent/50 bg-bg px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-subtle focus:border-accent focus:outline-none"
                    />
                  </div>
                {/if}
              </div>
            {/each}
          </div>

          <!-- Command action footer -->
          <div
            data-approval-actions
            class="flex flex-wrap items-center justify-end gap-2 pt-1.5 border-t border-line/50"
          >
            <button
              type="button"
              onclick={() => handleApprovalDecision(false, false, "once")}
              disabled={isSubmittingDecision}
              class="rounded-lg border border-line/80 bg-bg-elevated px-2.5 py-1 text-xs font-medium text-fg-muted hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer disabled:opacity-40"
            >
              Skip
            </button>
            <button
              type="button"
              onclick={submitSelectedCommandOption}
              disabled={isSubmittingDecision || (selectedCommandOption !== "reject" && Boolean(execution.editableCommand) && !editedCommandDraft.trim())}
              class="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-40"
            >
              <span>Submit</span>
              <CornerDownLeft size={12} />
            </button>
          </div>
        {/if}

        {#if extractedDiffLines}
          <div data-approval-preview class="rounded-lg border border-line bg-bg overflow-hidden">
            <ScrollFadeBox
              fadeTone="bg"
              shadowHeightClass="h-5"
              dataAttr="tool-scroll-box"
              scrollClass="max-h-56 overflow-x-auto font-mono text-[11px]"
              contentClass="p-1.5"
            >
              {#each extractedDiffLines as dLine}
                <div
                  class="whitespace-pre-wrap break-all px-1.5 py-0.5 rounded-xs {dLine.startsWith('+') &&
                  !dLine.startsWith('+++')
                    ? 'bg-success/15 text-success'
                    : dLine.startsWith('-') && !dLine.startsWith('---')
                      ? 'bg-danger/15 text-danger'
                      : dLine.startsWith('@@')
                        ? 'text-accent font-semibold'
                        : 'text-fg-muted'}"
                >
                  {dLine || " "}
                </div>
              {/each}
            </ScrollFadeBox>
          </div>
        {/if}

        <!-- File-edit action bar -->
        {#if execution.commandPreview === undefined}
          <div
            data-approval-actions
            class="flex flex-wrap items-center justify-end gap-1.5 pt-1 border-t border-line/50"
          >
            <button
              type="button"
              onclick={() => handleApprovalDecision(false, false)}
              disabled={isSubmittingDecision}
              class="rounded-lg border border-line bg-bg-elevated px-2.5 py-1 text-xs font-medium text-fg-muted hover:bg-danger/15 hover:border-danger/50 hover:text-danger transition-colors cursor-pointer disabled:opacity-40"
            >
              Reject
            </button>
            <button
              type="button"
              onclick={() => handleApprovalDecision(true, true)}
              disabled={isSubmittingDecision}
              title="Approve this edit and automatically approve remaining file edits in this turn"
              class="rounded-lg border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/20 transition-colors cursor-pointer disabled:opacity-40"
            >
              Approve All (Turn)
            </button>
            <button
              type="button"
              onclick={() => handleApprovalDecision(true, false)}
              disabled={isSubmittingDecision}
              class="rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-40"
            >
              Approve
            </button>
          </div>
        {/if}
      </div>
    {/if}

    {#if execution.status === "executing" && execution.message && displayName !== "context_compaction"}
      <div class="mt-1 pl-5 text-[11px] font-mono text-fg-subtle truncate">
        {execution.message}
      </div>
    {/if}

    {#if execution.status === "executing" && execution.liveOutput}
      <div class="mt-1.5 ml-4 rounded-lg border border-line bg-bg-inset overflow-hidden">
        <ScrollFadeBox
          fadeTone="inset"
          shadowHeightClass="h-5"
          dataAttr="tool-scroll-box"
          autoStickToBottom={true}
          watchKey={execution.liveOutput.length}
          scrollClass="max-h-40 overflow-x-auto font-mono text-[11px] text-fg-muted whitespace-pre-wrap break-all"
          contentClass="p-2"
        >
          {execution.liveOutput}
        </ScrollFadeBox>
      </div>
    {/if}

    {#if execution.status === "polling"}
      <div
        class="mt-1.5 pl-5 flex flex-col sm:flex-row sm:items-center gap-0.5 sm:gap-2 text-[11px] text-fg-muted"
      >
        <span class="truncate"
          >{execution.message ||
            `Polling job ${execution.jobId ?? ""}...`}</span
        >
        {#if execution.attempts || execution.elapsedMs}
          <div
            class="flex items-center gap-1.5 opacity-70 text-[10px] sm:text-[11px]"
          >
            <span class="hidden sm:inline">·</span>
            {#if execution.attempts}
              <span>attempt {execution.attempts}</span>
            {/if}
            {#if execution.attempts && execution.elapsedMs}
              <span>·</span>
            {/if}
            {#if execution.elapsedMs}
              <span>{Math.round(execution.elapsedMs / 1000)}s elapsed</span>
            {/if}
          </div>
        {/if}
      </div>
    {/if}

    {#if isExpanded}
      <div
        transition:slide={{ duration: 200 }}
        data-tool-expanded-panel
        class="mt-1.5 pl-4 text-[11px] leading-relaxed text-fg-muted opacity-90 border-l-2 border-line/50 ml-1.5 py-1 space-y-1.5"
      >
        {#if execution.status === "completed" && execution.checkpointId}
          <div class="flex items-center justify-between gap-2 pb-0.5">
            <span class="text-[10px] text-fg-subtle">Workspace checkpoint</span>
            {#if execution.reverted}
              <span
                class="shrink-0 rounded bg-bg-inset border border-line px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle"
              >
                Reverted
              </span>
            {:else}
              <button
                type="button"
                onclick={handleRevert}
                disabled={isReverting}
                title="Revert this workspace file change"
                aria-label="Revert workspace change"
                class="shrink-0 inline-flex items-center gap-1 rounded border border-danger/40 bg-danger/10 px-2 py-0.5 text-[10px] font-medium text-danger hover:border-danger/70 hover:bg-danger/20 transition-colors cursor-pointer disabled:opacity-40"
              >
                <RotateCcw size={10} />
                <span>{isReverting ? "Reverting..." : "Revert change"}</span>
              </button>
            {/if}
          </div>
          {#if revertError}
            <div class="text-[11px] text-danger">{revertError}</div>
          {/if}
        {/if}
        <div>
          <span class="font-semibold text-fg-subtle">Args:</span>
          <div class="mt-1 rounded bg-bg overflow-hidden">
            <ScrollFadeBox
              fadeTone="bg"
              shadowHeightClass="h-5"
              dataAttr="tool-scroll-box"
              scrollClass="max-h-28 overflow-x-auto"
              contentClass="p-1.5"
            >
              <pre class="whitespace-pre-wrap text-fg font-mono">{JSON.stringify(
                  execution.args,
                  null,
                  2,
                )}</pre>
            </ScrollFadeBox>
          </div>
        </div>
        {#if cleanResultText}
          <div>
            <span class="font-semibold text-fg-subtle">Result:</span>
            <div class="mt-1 rounded bg-bg overflow-hidden">
              <ScrollFadeBox
                fadeTone="bg"
                shadowHeightClass="h-5"
                dataAttr="tool-scroll-box"
                scrollClass="max-h-40 overflow-x-auto"
                contentClass="p-1.5"
              >
                <pre class="whitespace-pre-wrap text-fg font-mono">{cleanResultText}</pre>
              </ScrollFadeBox>
            </div>
          </div>
        {/if}
        {#if extractedDiffLines}
          <div>
            <span class="font-semibold text-fg-subtle">Diff Preview:</span>
            <div class="mt-1 rounded bg-bg border border-line/60 overflow-hidden">
              <ScrollFadeBox
                fadeTone="bg"
                shadowHeightClass="h-5"
                dataAttr="tool-scroll-box"
                scrollClass="max-h-56 overflow-x-auto font-mono text-[11px]"
                contentClass="p-1.5"
              >
                {#each extractedDiffLines as dLine}
                  <div
                    class="whitespace-pre-wrap break-all px-1.5 py-0.5 rounded-xs {dLine.startsWith('+') &&
                    !dLine.startsWith('+++')
                      ? 'bg-success/15 text-success'
                      : dLine.startsWith('-') && !dLine.startsWith('---')
                        ? 'bg-danger/15 text-danger'
                        : dLine.startsWith('@@')
                          ? 'text-accent font-semibold'
                          : 'text-fg-muted'}"
                  >
                    {dLine || " "}
                  </div>
                {/each}
              </ScrollFadeBox>
            </div>
          </div>
        {/if}
        {#if execution.error}
          <div class="text-danger">
            <span class="font-semibold">Error:</span>
            <pre
              class="mt-1 max-h-28 overflow-x-auto whitespace-pre-wrap rounded bg-danger/10 p-1.5 text-danger font-mono">{execution.error}</pre>
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/if}

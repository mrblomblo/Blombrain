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
  } from "@lucide/svelte";
  import { slide } from "svelte/transition";
  import { submitToolApproval } from "../api";
  import { chatStore } from "../stores/chat.svelte";

  let { execution }: { execution: ToolExecutionEvent } = $props();
  let isExpanded = $state(false);
  let isSubmittingDecision = $state(false);
  let approvalError = $state<string | null>(null);
  let isReverting = $state(false);
  let revertError = $state<string | null>(null);
  let editedCommandDraft = $state("");
  let allowNetworkChoice = $state(false);
  let initializedApprovalCallId = $state<string | null>(null);

  $effect(() => {
    if (execution?.status === "awaiting_approval" && execution.callId !== initializedApprovalCallId) {
      initializedApprovalCallId = execution.callId;
      editedCommandDraft = execution.commandPreview || "";
      allowNetworkChoice = Boolean(execution.allowNetworkDefault);
      approvalError = null;
    } else if (execution?.status !== "awaiting_approval" && initializedApprovalCallId === execution?.callId) {
      initializedApprovalCallId = null;
    }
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

  let statusColorClass = $derived.by(() => {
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

  async function handleApprovalDecision(approved: boolean, approveAllInTurn = false) {
    if (!execution?.callId || isSubmittingDecision) return;
    if (approved && execution.editableCommand && !editedCommandDraft.trim()) {
      approvalError = "Command cannot be empty.";
      return;
    }
    isSubmittingDecision = true;
    approvalError = null;
    try {
      const options: { allowNetwork?: boolean; editedCommand?: string } = {};
      if (execution.commandPreview !== undefined) {
        options.allowNetwork = allowNetworkChoice;
      }
      if (approved && execution.editableCommand && editedCommandDraft.trim()) {
        options.editedCommand = editedCommandDraft.trim();
      }
      const res = await submitToolApproval(
        execution.callId,
        approved,
        chatStore.activeConversationId,
        approveAllInTurn,
        options,
      );
      if (res && res.resolved === false) {
        approvalError = "Approval request expired or was already resolved.";
      }
    } catch (err) {
      console.error("Failed to submit tool approval:", err);
      approvalError = (err as Error).message || "Failed to submit approval decision.";
    } finally {
      isSubmittingDecision = false;
    }
  }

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
        class="flex flex-1 min-w-0 items-center gap-1 text-fg-muted transition-colors hover:text-fg font-medium cursor-pointer"
      >
        <ChevronRight
          size={14}
          class="shrink-0 transition-transform duration-200 {isExpanded
            ? 'rotate-90'
            : ''}"
        />
        <div class="flex items-center gap-1.5 min-w-0">
          <Wrench
            size={13}
            class="shrink-0 {execution.status === 'polling' ||
            execution.status === 'executing' ||
            execution.status === 'awaiting_approval'
              ? 'animate-pulse text-accent'
              : 'text-fg-subtle'}"
          />
          <span class="truncate">{displayName}</span>
          {#if execution.commandEdited}
            <span
              class="shrink-0 inline-flex items-center gap-0.5 rounded bg-accent/15 border border-accent/30 px-1.5 py-0.2 text-[10px] font-medium text-accent"
              title={execution.originalCommand ? `Original: ${execution.originalCommand}` : "Command edited before running"}
            >
              <Pencil size={9} />
              <span>Edited</span>
            </span>
          {/if}
          {#if execution.sandboxKind && execution.status !== "awaiting_approval"}
            <span
              class="hidden sm:inline-flex shrink-0 items-center rounded border px-1.5 py-0.2 font-mono text-[10px] {execution.sandboxKind === 'unsandboxed'
                ? 'border-danger/40 bg-danger/10 text-danger'
                : 'border-line bg-bg-inset text-fg-subtle'}"
            >
              {execution.sandboxKind}
            </span>
          {/if}
        </div>

        <span
          class="ml-auto shrink-0 flex items-center gap-1 text-[10px] uppercase tracking-wider text-fg-subtle"
        >
          {#if execution.status === "completed"}
            <Check size={11} class="shrink-0 {statusColorClass}" />
            <span class="hidden sm:inline">Done</span>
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

      {#if execution.status === "completed" && execution.checkpointId}
        {#if execution.reverted}
          <span
            class="ml-1.5 shrink-0 rounded bg-bg-inset border border-line px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle"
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
            class="ml-1.5 shrink-0 inline-flex items-center gap-1 rounded border border-line bg-bg-elevated px-1.5 py-0.5 text-[10px] font-medium text-fg-muted hover:border-accent hover:text-fg transition-colors cursor-pointer disabled:opacity-40"
          >
            <RotateCcw size={10} />
            <span>{isReverting ? "Reverting..." : "Revert"}</span>
          </button>
        {/if}
      {/if}
    </div>

    {#if revertError}
      <div class="mt-1 pl-5 text-[11px] text-danger">{revertError}</div>
    {/if}

    {#if execution.status === "awaiting_approval"}
      <div
        transition:slide={{ duration: 180 }}
        data-approval-card={execution.callId}
        class="mt-2 ml-4 rounded-xl border {execution.sandboxKind === 'unsandboxed'
          ? 'border-danger/60'
          : 'border-warning/40'} bg-bg-elevated p-3 space-y-2.5 shadow-md"
      >
        <!-- Header row: title + sandbox status badges -->
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 text-xs font-semibold text-fg min-w-0">
            <ShieldAlert
              size={14}
              class="{execution.sandboxKind === 'unsandboxed' ? 'text-danger' : 'text-warning'} shrink-0"
            />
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
          </div>
        {/if}

        {#if extractedDiffLines}
          <div
            data-approval-preview
            class="max-h-56 overflow-auto rounded-lg border border-line bg-bg font-mono text-[11px] p-1.5"
          >
            {#each extractedDiffLines as dLine}
              <div
                class="whitespace-pre-wrap break-all px-1.5 py-0.2 rounded-xs {dLine.startsWith('+') &&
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
          </div>
        {/if}

        <!-- Action bar positioned BELOW the diff/command container -->
        <div
          data-approval-actions
          class="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-line/50"
        >
          <div class="flex items-center gap-2 min-w-0">
            {#if execution.commandPreview !== undefined}
              <label
                class="inline-flex items-center gap-1.5 text-[11px] text-fg-muted hover:text-fg cursor-pointer select-none"
              >
                <input
                  type="checkbox"
                  bind:checked={allowNetworkChoice}
                  aria-label="Allow network access for this command"
                  class="rounded border-line accent-accent cursor-pointer"
                />
                <Globe size={12} class={allowNetworkChoice ? "text-accent" : "text-fg-subtle"} />
                <span>Allow network</span>
              </label>
              {#if execution.networkHint && !allowNetworkChoice}
                <span class="rounded bg-warning/15 border border-warning/30 px-1.5 py-0.2 text-[10px] text-warning">
                  Looks network-bound
                </span>
              {/if}
            {/if}
          </div>

          <div class="flex items-center gap-1.5 shrink-0 ml-auto">
            <button
              type="button"
              onclick={() => handleApprovalDecision(false, false)}
              disabled={isSubmittingDecision}
              class="rounded-lg border border-line bg-bg-inset px-2.5 py-1 text-xs font-medium text-fg-muted hover:bg-danger/15 hover:border-danger/50 hover:text-danger transition-colors cursor-pointer disabled:opacity-40"
            >
              Reject
            </button>
            {#if execution.commandPreview === undefined}
              <button
                type="button"
                onclick={() => handleApprovalDecision(true, true)}
                disabled={isSubmittingDecision}
                title="Approve this edit and automatically approve remaining file edits in this turn"
                class="rounded-lg border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/20 transition-colors cursor-pointer disabled:opacity-40"
              >
                Approve All (Turn)
              </button>
            {/if}
            <button
              type="button"
              onclick={() => handleApprovalDecision(true, false)}
              disabled={isSubmittingDecision || (Boolean(execution.editableCommand) && !editedCommandDraft.trim())}
              class="rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-accent-fg hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-40"
            >
              {execution.commandPreview !== undefined
                ? isCommandModified
                  ? "Run Edited Command"
                  : "Approve & Run"
                : "Approve"}
            </button>
          </div>
        </div>
      </div>
    {/if}

    {#if execution.status === "executing" && execution.message}
      <div class="mt-1 pl-5 text-[11px] font-mono text-fg-subtle truncate">
        {execution.message}
      </div>
    {/if}

    {#if execution.status === "executing" && execution.liveOutput}
      <div class="mt-1.5 ml-4 max-h-40 overflow-auto rounded-lg border border-line bg-bg-inset p-2 font-mono text-[11px] text-fg-muted whitespace-pre-wrap break-all">
        {execution.liveOutput}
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
        class="mt-1.5 pl-4 text-[11px] leading-relaxed text-fg-muted opacity-90 border-l-2 border-line/50 ml-1.5 py-1 space-y-1.5"
      >
        <div>
          <span class="font-semibold text-fg-subtle">Args:</span>
          <pre
            class="mt-1 max-h-28 overflow-x-auto whitespace-pre-wrap rounded bg-bg p-1.5 text-fg font-mono">{JSON.stringify(
              execution.args,
              null,
              2,
            )}</pre>
        </div>
        {#if cleanResultText}
          <div>
            <span class="font-semibold text-fg-subtle">Result:</span>
            <pre
              class="mt-1 max-h-40 overflow-x-auto whitespace-pre-wrap rounded bg-bg p-1.5 text-fg font-mono">{cleanResultText}</pre>
          </div>
        {/if}
        {#if extractedDiffLines}
          <div>
            <span class="font-semibold text-fg-subtle">Diff Preview:</span>
            <div class="mt-1 max-h-56 overflow-auto rounded bg-bg font-mono text-[11px] p-1.5 border border-line/60">
              {#each extractedDiffLines as dLine}
                <div
                  class="whitespace-pre-wrap break-all px-1.5 py-0.2 rounded-xs {dLine.startsWith('+') &&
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

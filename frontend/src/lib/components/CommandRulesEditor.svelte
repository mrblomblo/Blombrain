<script lang="ts">
  import { onMount } from "svelte";
  import { Check, Globe, Pencil, Plus, Terminal, Trash2, X } from "@lucide/svelte";
  import {
    createCommandRuleApi,
    deleteCommandRuleApi,
    fetchCommandRules,
    updateCommandRuleApi,
  } from "../api";
  import type {
    CommandApprovalRule,
    CommandApprovalScope,
    CommandMatchMode,
  } from "../types";
  import ToggleSwitch from "./ui/ToggleSwitch.svelte";
  import Button from "./ui/Button.svelte";

  interface Props {
    scope: CommandApprovalScope;
    scopeId?: string | null;
    title?: string;
    description?: string;
    compact?: boolean;
  }

  let {
    scope,
    scopeId = null,
    title = "Always-Allowed Commands",
    description = "Commands matching an enabled rule run automatically without asking for approval, using each rule's saved network setting.",
    compact = false,
  }: Props = $props();

  let rules = $state<CommandApprovalRule[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let busyId = $state<string | null>(null);

  // Inline add form
  let showAddForm = $state(false);
  let newPattern = $state("");
  let newMatchMode = $state<CommandMatchMode>("prefix");
  let newAllowNetwork = $state(false);
  let isAdding = $state(false);

  // Inline edit state
  let editingId = $state<string | null>(null);
  let editPattern = $state("");
  let editMatchMode = $state<CommandMatchMode>("prefix");

  async function loadRules() {
    if (scope !== "global" && !scopeId) {
      rules = [];
      return;
    }
    loading = true;
    error = null;
    try {
      rules = await fetchCommandRules(scope, scopeId);
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to load command rules.";
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void loadRules();
  });

  $effect(() => {
    const _s = scope;
    const _id = scopeId;
    if (_s === "global" || _id) {
      void loadRules();
    } else {
      rules = [];
    }
  });

  function startEdit(rule: CommandApprovalRule) {
    editingId = rule.id;
    editPattern = rule.pattern;
    editMatchMode = rule.matchMode;
    error = null;
  }

  function cancelEdit() {
    editingId = null;
    editPattern = "";
  }

  async function saveEdit(rule: CommandApprovalRule) {
    const trimmed = editPattern.trim();
    if (!trimmed) {
      error = "Command pattern cannot be empty.";
      return;
    }
    busyId = rule.id;
    error = null;
    try {
      const updated = await updateCommandRuleApi(rule.id, {
        pattern: trimmed,
        matchMode: editMatchMode,
      });
      rules = rules.map((r) => (r.id === updated.id ? updated : r));
      editingId = null;
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to update rule.";
    } finally {
      busyId = null;
    }
  }

  async function toggleRuleEnabled(rule: CommandApprovalRule, next: boolean) {
    busyId = rule.id;
    error = null;
    try {
      const updated = await updateCommandRuleApi(rule.id, { isEnabled: next });
      rules = rules.map((r) => (r.id === updated.id ? updated : r));
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to update rule.";
    } finally {
      busyId = null;
    }
  }

  async function toggleRuleNetwork(rule: CommandApprovalRule, next: boolean) {
    busyId = rule.id;
    error = null;
    try {
      const updated = await updateCommandRuleApi(rule.id, { allowNetwork: next });
      rules = rules.map((r) => (r.id === updated.id ? updated : r));
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to update network permission.";
    } finally {
      busyId = null;
    }
  }

  async function removeRule(rule: CommandApprovalRule) {
    busyId = rule.id;
    error = null;
    try {
      await deleteCommandRuleApi(rule.id);
      rules = rules.filter((r) => r.id !== rule.id);
      if (editingId === rule.id) editingId = null;
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to remove rule.";
    } finally {
      busyId = null;
    }
  }

  async function handleAddRule() {
    const trimmed = newPattern.trim();
    if (!trimmed || isAdding) return;
    isAdding = true;
    error = null;
    try {
      const created = await createCommandRuleApi({
        scope,
        scopeId: scope === "global" ? null : scopeId,
        pattern: trimmed,
        matchMode: newMatchMode,
        allowNetwork: newAllowNetwork,
        isEnabled: true,
      });
      rules = [created, ...rules];
      newPattern = "";
      newMatchMode = "prefix";
      newAllowNetwork = false;
      showAddForm = false;
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to add rule.";
    } finally {
      isAdding = false;
    }
  }
</script>

<div class="flex flex-col gap-2.5" data-command-rules-editor={scope}>
  <div class="flex items-start justify-between gap-2">
    <div class="min-w-0">
      <h4 class="text-xs font-semibold text-fg flex items-center gap-1.5">
        <Terminal size={13} class="text-accent shrink-0" />
        <span>{title}</span>
      </h4>
      {#if description}
        <p class="text-[11px] text-fg-subtle mt-0.5 leading-relaxed">
          {description}
        </p>
      {/if}
    </div>
    <Button
      type="button"
      variant="default"
      size="sm"
      class="shrink-0"
      onclick={() => {
        showAddForm = !showAddForm;
        error = null;
      }}
    >
      <Plus size={12} />
      <span>Add Rule</span>
    </Button>
  </div>

  {#if error}
    <div class="rounded-md border border-danger/40 bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger">
      {error}
    </div>
  {/if}

  {#if showAddForm}
    <div class="rounded-lg border border-accent/40 bg-bg-inset/70 p-2.5 flex flex-col gap-2">
      <div class="flex flex-col sm:flex-row gap-2">
        <input
          type="text"
          bind:value={newPattern}
          placeholder="e.g. npm test or npx -y modern-web-guidance@latest"
          aria-label="New command rule pattern"
          onkeydown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void handleAddRule();
            }
          }}
          class="h-8 flex-1 min-w-0 rounded-md border border-line bg-bg px-2.5 font-mono text-xs text-fg placeholder:text-fg-subtle focus:border-accent focus:outline-none"
        />
        <div class="inline-flex shrink-0 rounded-md border border-line bg-bg p-0.5 text-[11px]">
          <button
            type="button"
            onclick={() => (newMatchMode = "prefix")}
            class="rounded px-2 py-1 cursor-pointer transition-colors {newMatchMode === 'prefix'
              ? 'bg-accent/15 text-accent font-medium'
              : 'text-fg-muted hover:text-fg'}"
          >
            Prefix
          </button>
          <button
            type="button"
            onclick={() => (newMatchMode = "exact")}
            class="rounded px-2 py-1 cursor-pointer transition-colors {newMatchMode === 'exact'
              ? 'bg-accent/15 text-accent font-medium'
              : 'text-fg-muted hover:text-fg'}"
          >
            Exact
          </button>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <label class="inline-flex items-center gap-1.5 text-[11px] text-fg-muted hover:text-fg cursor-pointer select-none">
          <span class="relative inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
            <input
              type="checkbox"
              bind:checked={newAllowNetwork}
              aria-label="Allow network for new command rule"
              class="peer sr-only"
            />
            <span
              class="flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-accent/50 {newAllowNetwork
                ? 'border-accent bg-accent text-accent-fg'
                : 'border-line bg-bg text-transparent'}"
            >
              <Check size={10} strokeWidth={3} />
            </span>
          </span>
          <Globe size={12} class={newAllowNetwork ? "text-accent" : "text-fg-subtle"} />
          <span>Allow network</span>
        </label>

        <div class="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onclick={() => {
              showAddForm = false;
              newPattern = "";
            }}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="accent"
            size="sm"
            disabled={!newPattern.trim() || isAdding}
            onclick={() => void handleAddRule()}
          >
            Save Rule
          </Button>
        </div>
      </div>
    </div>
  {/if}

  {#if loading && rules.length === 0}
    <div class="rounded-lg border border-line/60 bg-bg-inset/40 px-3 py-3 text-[11px] text-fg-subtle">
      Loading rules...
    </div>
  {:else if rules.length === 0}
    <div class="rounded-lg border border-dashed border-line/70 bg-bg-inset/30 px-3 py-3 text-[11px] text-fg-subtle">
      No saved command rules yet. Rules created via the command approval prompt will appear here.
    </div>
  {:else}
    <div class="flex flex-col gap-1.5 {compact ? 'max-h-56 overflow-y-auto pr-0.5' : ''}">
      {#each rules as rule (rule.id)}
        {@const isRowBusy = busyId === rule.id}
        <div
          data-command-rule-row={rule.id}
          class="rounded-lg border border-line/70 bg-bg px-2.5 py-2 flex flex-col gap-2 {rule.isEnabled
            ? ''
            : 'opacity-65'}"
        >
          {#if editingId === rule.id}
            <div class="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                bind:value={editPattern}
                aria-label="Edit command pattern"
                onkeydown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void saveEdit(rule);
                  } else if (e.key === "Escape") {
                    cancelEdit();
                  }
                }}
                class="h-7 flex-1 min-w-0 rounded border border-accent bg-bg-inset px-2 font-mono text-xs text-fg focus:outline-none"
              />
              <div class="inline-flex shrink-0 rounded border border-line bg-bg-inset p-0.5 text-[10px]">
                <button
                  type="button"
                  onclick={() => (editMatchMode = "prefix")}
                  class="rounded px-1.5 py-0.5 cursor-pointer {editMatchMode === 'prefix'
                    ? 'bg-accent/15 text-accent font-medium'
                    : 'text-fg-muted'}"
                >
                  Prefix
                </button>
                <button
                  type="button"
                  onclick={() => (editMatchMode = "exact")}
                  class="rounded px-1.5 py-0.5 cursor-pointer {editMatchMode === 'exact'
                    ? 'bg-accent/15 text-accent font-medium'
                    : 'text-fg-muted'}"
                >
                  Exact
                </button>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <Button
                  type="button"
                  variant="accent"
                  size="sm"
                  class="h-7! px-2!"
                  disabled={isRowBusy || !editPattern.trim()}
                  onclick={() => void saveEdit(rule)}
                >
                  Save
                </Button>
                <button
                  type="button"
                  onclick={cancelEdit}
                  aria-label="Cancel edit"
                  class="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted hover:bg-bg-hover hover:text-fg cursor-pointer"
                >
                  <X size={13} />
                </button>
              </div>
            </div>
          {:else}
            <div class="flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-2 gap-y-2">
              <div class="flex w-full sm:w-auto sm:flex-1 min-w-0 items-center gap-2">
                <code
                  class="truncate font-mono text-xs text-fg"
                  title={rule.pattern}
                >
                  {rule.pattern}
                </code>
                <span class="shrink-0 rounded bg-bg-inset border border-line/60 px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle">
                  {rule.matchMode}
                </span>
              </div>

              <div class="flex ml-auto shrink-0 items-center gap-2">
                <label
                  class="inline-flex items-center gap-1 text-[11px] text-fg-muted hover:text-fg cursor-pointer select-none"
                  title="Allow network access when this rule auto-approves a command"
                >
                  <span class="relative inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                    <input
                      type="checkbox"
                      checked={rule.allowNetwork}
                      disabled={isRowBusy}
                      aria-label="Allow network for {rule.pattern}"
                      onchange={(e) =>
                        void toggleRuleNetwork(rule, (e.currentTarget as HTMLInputElement).checked)}
                      class="peer sr-only"
                    />
                    <span
                      class="flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-accent/50 {rule.allowNetwork
                        ? 'border-accent bg-accent text-accent-fg'
                        : 'border-line bg-bg-inset text-transparent'}"
                    >
                      <Check size={10} strokeWidth={3} />
                    </span>
                  </span>
                  <Globe size={11} class={rule.allowNetwork ? "text-accent" : "text-fg-subtle"} />
                  <span>Net</span>
                </label>

                <ToggleSwitch
                  id="cmd-rule-enable-{rule.id}"
                  checked={rule.isEnabled}
                  disabled={isRowBusy}
                  onchange={(checked) => void toggleRuleEnabled(rule, checked)}
                  label="Enable rule {rule.pattern}"
                />

                <button
                  type="button"
                  onclick={() => startEdit(rule)}
                  disabled={isRowBusy}
                  aria-label="Edit rule {rule.pattern}"
                  title="Edit command pattern"
                  class="flex h-6 w-6 items-center justify-center rounded-md text-fg-muted hover:bg-bg-hover hover:text-fg cursor-pointer disabled:opacity-40"
                >
                  <Pencil size={12} />
                </button>

                <button
                  type="button"
                  onclick={() => void removeRule(rule)}
                  disabled={isRowBusy}
                  aria-label="Remove rule {rule.pattern}"
                  title="Remove rule"
                  class="flex h-6 w-6 items-center justify-center rounded-md text-fg-muted hover:bg-bg-hover hover:text-danger cursor-pointer disabled:opacity-40"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</div>

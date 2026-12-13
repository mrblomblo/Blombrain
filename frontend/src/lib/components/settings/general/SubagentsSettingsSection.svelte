<script lang="ts">
  import { createQuery } from "@tanstack/svelte-query";
  import { fetchModels } from "../../../api";
  import { settingsStore } from "../../../stores/settings.svelte";
  import { clampSubagentNumericSettings } from "../../../utils/generalSettingsHelpers";
  import Dropdown, { type DropdownOption } from "../../ui/Dropdown.svelte";
  import ToggleSwitch from "../../ui/ToggleSwitch.svelte";
  import { Bot, Search } from "@lucide/svelte";

  const modelsQuery = createQuery(() => ({
    queryKey: ["models"],
    queryFn: fetchModels,
    staleTime: 30_000,
  }));

  let subagentModelFilter = $state("");

  let availableSubagentModels = $derived.by(() => {
    const allowedSet = new Set(settingsStore.subagentAllowedModels);
    return (modelsQuery.data ?? []).filter((m) => {
      if (
        (m.isHidden || m.isOffline || m.isOrphaned) &&
        !allowedSet.has(m.id) &&
        m.id !== settingsStore.subagentDefaultModel
      ) {
        return false;
      }
      return true;
    });
  });

  let filteredSubagentModels = $derived.by(() => {
    const q = subagentModelFilter.trim().toLowerCase();
    if (!q) return availableSubagentModels;
    return availableSubagentModels.filter(
      (m) =>
        (m.name || "").toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (m.backendName || "").toLowerCase().includes(q),
    );
  });

  let subagentDefaultModelOptions = $derived<DropdownOption[]>([
    { value: "", label: "Inherit from active chat" },
    ...availableSubagentModels.map((m) => ({
      value: m.id,
      label: m.isPreset
        ? `${m.name || m.id} (Preset)`
        : `${m.name || m.id} (${m.backendName || "Model"})`,
    })),
  ]);

  function toggleSubagentAllowedModel(modelId: string, checked: boolean) {
    const next = new Set(settingsStore.subagentAllowedModels);
    if (checked) {
      next.add(modelId);
    } else {
      next.delete(modelId);
    }
    void settingsStore.update({ subagentAllowedModels: Array.from(next) });
  }
</script>

<div
  class="rounded-lg border border-line bg-bg-elevated p-4 flex flex-col gap-5"
>
  <div class="flex items-center justify-between gap-4 border-b border-line pb-3">
    <div class="flex items-center gap-2 min-w-0">
      <Bot size={16} class="text-accent shrink-0" aria-hidden="true" />
      <div class="min-w-0">
        <h3 class="text-sm font-semibold text-fg">Subagents</h3>
        <p class="text-xs text-fg-subtle mt-0.5">
          Allow the main model to spawn isolated subagents with their own context windows to handle parallel research or subtasks.
        </p>
      </div>
    </div>
    <ToggleSwitch
      id="subagents-enable-toggle"
      checked={settingsStore.subagentsEnabled}
      onchange={(checked) =>
        settingsStore.update({ subagentsEnabled: checked })}
      label="Allow the model to spawn subagents"
    />
  </div>

  {#if settingsStore.subagentsEnabled}
    <div class="flex flex-col gap-4">
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div class="flex flex-col gap-1">
          <label
            for="subagent-max-concurrent"
            class="text-xs font-medium text-fg-muted"
          >
            Max Concurrent
          </label>
          <input
            id="subagent-max-concurrent"
            type="number"
            min="1"
            max="5"
            value={settingsStore.subagentMaxConcurrent}
            onchange={(e) => {
              const { subagentMaxConcurrent } = clampSubagentNumericSettings({
                maxConcurrent: (e.currentTarget as HTMLInputElement).value,
              });
              void settingsStore.update({ subagentMaxConcurrent });
            }}
            class="h-9 rounded-lg border border-line bg-bg px-2.5 text-xs text-fg focus:border-accent focus:outline-none"
          />
          <span class="text-[10px] text-fg-subtle">
            1 to 5. Keep low (1-2) on single local GPUs.
          </span>
        </div>

        <div class="flex flex-col gap-1">
          <label
            for="subagent-max-rounds"
            class="text-xs font-medium text-fg-muted"
          >
            Max Tool Rounds
          </label>
          <input
            id="subagent-max-rounds"
            type="number"
            min="5"
            max={settingsStore.mainModelMaxToolRounds}
            value={settingsStore.subagentMaxToolRounds}
            onchange={(e) => {
              const { subagentMaxToolRounds } = clampSubagentNumericSettings({
                maxToolRounds: (e.currentTarget as HTMLInputElement).value,
                mainModelMaxToolRounds: settingsStore.mainModelMaxToolRounds,
              });
              void settingsStore.update({ subagentMaxToolRounds });
            }}
            class="h-9 rounded-lg border border-line bg-bg px-2.5 text-xs text-fg focus:border-accent focus:outline-none"
          />
          <span class="text-[10px] text-fg-subtle">
            Per subagent (5 to {settingsStore.mainModelMaxToolRounds}).
          </span>
        </div>

        <div class="flex flex-col gap-1">
          <label
            for="subagent-timeout-min"
            class="text-xs font-medium text-fg-muted"
          >
            Timeout (minutes)
          </label>
          <input
            id="subagent-timeout-min"
            type="number"
            min="0"
            max="1440"
            value={Math.max(0, Math.round(settingsStore.subagentTimeoutSec / 60))}
            onchange={(e) => {
              const { subagentTimeoutSec } = clampSubagentNumericSettings({
                timeoutMinutes: (e.currentTarget as HTMLInputElement).value,
              });
              void settingsStore.update({ subagentTimeoutSec });
            }}
            class="h-9 rounded-lg border border-line bg-bg px-2.5 text-xs text-fg focus:border-accent focus:outline-none"
          />
          <span class="text-[10px] text-fg-subtle">
            0 = no timeout. Excludes approval wait time.
          </span>
        </div>
      </div>

      <div class="flex flex-col gap-1">
        <label
          for="subagent-default-model-select"
          class="text-xs font-medium text-fg-muted"
        >
          Default Subagent Model
        </label>
        <Dropdown
          id="subagent-default-model-select"
          value={settingsStore.subagentDefaultModel ?? ""}
          options={subagentDefaultModelOptions}
          onchange={(val) =>
            void settingsStore.update({
              subagentDefaultModel: val || null,
            })}
        />
        <p class="text-[11px] text-fg-subtle">
          Used whenever the main model does not request a specific model override.
        </p>
      </div>

      <div class="flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h4 class="text-xs font-semibold text-fg">
              Approved Models for LLM Selection
            </h4>
            <p class="text-[11px] text-fg-subtle mt-0.5">
              Optional allowlist of models the main model may choose when spawning a subagent. Leave empty to prevent model overrides.
            </p>
          </div>
          {#if settingsStore.subagentAllowedModels.length > 0}
            <button
              type="button"
              onclick={() => void settingsStore.update({ subagentAllowedModels: [] })}
              class="shrink-0 rounded-md border border-line bg-bg px-2 py-1 text-[11px] text-fg-muted hover:text-fg hover:bg-bg-hover cursor-pointer"
            >
              Clear ({settingsStore.subagentAllowedModels.length})
            </button>
          {/if}
        </div>

        <div class="relative">
          <Search
            size={13}
            class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-subtle"
            aria-hidden="true"
          />
          <input
            type="text"
            bind:value={subagentModelFilter}
            aria-label="Filter approved subagent models"
            placeholder="Filter models..."
            class="h-8 w-full rounded-lg border border-line bg-bg pl-8 pr-2.5 text-xs text-fg placeholder:text-fg-subtle focus:border-accent focus:outline-none"
          />
        </div>

        <div class="max-h-44 overflow-y-auto rounded-lg border border-line bg-bg p-2 flex flex-col gap-1">
          {#if filteredSubagentModels.length === 0}
            <p class="px-2 py-2 text-xs text-fg-subtle">
              {availableSubagentModels.length === 0
                ? "No models available. Configure a backend first."
                : "No models match your filter."}
            </p>
          {:else}
            {#each filteredSubagentModels as model (model.id)}
              {@const isChecked = settingsStore.subagentAllowedModels.includes(model.id)}
              {@const inputId = `subagent-allow-${model.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`}
              <div class="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-bg-hover/60">
                <input
                  id={inputId}
                  type="checkbox"
                  checked={isChecked}
                  onchange={(e) =>
                    toggleSubagentAllowedModel(
                      model.id,
                      (e.currentTarget as HTMLInputElement).checked,
                    )}
                  class="h-3.5 w-3.5 rounded border-line accent-accent cursor-pointer shrink-0"
                />
                <label
                  for={inputId}
                  class="flex-1 min-w-0 flex items-center justify-between gap-2 text-xs text-fg cursor-pointer select-none"
                >
                  <span class="truncate">{model.name || model.id}</span>
                  <span class="shrink-0 font-mono text-[10px] text-fg-subtle">
                    {model.isPreset ? "Preset" : (model.backendName || "")}
                  </span>
                </label>
              </div>
            {/each}
          {/if}
        </div>
      </div>

      <div class="h-px bg-line/60"></div>

      <div class="flex items-center justify-between gap-4">
        <div>
          <h4 class="text-xs font-semibold text-fg">
            Allow MCP Tools in Subagents
          </h4>
          <p class="text-[11px] text-fg-subtle mt-0.5">
            Expose active conversation MCP server tools to spawned subagents.
          </p>
        </div>
        <ToggleSwitch
          id="subagent-allow-mcp-toggle"
          checked={settingsStore.subagentAllowMcp}
          onchange={(checked) =>
            settingsStore.update({ subagentAllowMcp: checked })}
          label="Allow MCP tools in subagents"
        />
      </div>
    </div>
  {/if}
</div>

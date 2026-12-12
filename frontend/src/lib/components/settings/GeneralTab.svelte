<script lang="ts">
import { onMount } from "svelte";
import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import {
    type AutoNameMode,
    type ToolRoutingMode,
    type CtxOverflowBehavior,
    type ReasoningInjectionMode,
    type WebServerStatus,
    fetchBuiltInTools,
    fetchModels,
    fetchWebServerStatus,
    fetchSandboxStatus,
    exportBackupUrl,
    importBackupBundle,
    triggerDownload,
  } from "../../api";
  import type { SandboxProviderMode, SandboxStatus } from "../../types";
  import { settingsStore } from "../../stores/settings.svelte";
  import { authStore } from "../../stores/auth.svelte";
  import { desktopWindow } from "../../stores/window.svelte";
  import { confirmStore } from "../../stores/confirmStore.svelte";
  import { copyToClipboard } from "../../utils/clipboard";
  import Dropdown, { type DropdownOption } from "../ui/Dropdown.svelte";
  import CommandRulesEditor from "../CommandRulesEditor.svelte";
  import ModelDropdown from "../ui/ModelDropdown.svelte";
  import ToggleSwitch from "../ui/ToggleSwitch.svelte";
  import Button from "../ui/Button.svelte";
  import {
    Download,
    Upload,
    Database,
    Globe,
    Copy,
    Check,
    ExternalLink,
    AlertTriangle,
    Terminal,
    RefreshCw,
    Bot,
    Search,
  } from "@lucide/svelte";

  const queryClient = useQueryClient();

  let backupIncludeSecrets = $state(false);
  let backupImportMode = $state<"merge" | "replace">("merge");
  let backupBusy = $state(false);
  let backupStatusMsg = $state<string | null>(null);
  let backupIsError = $state(false);
  let backupFileInput: HTMLInputElement | undefined = $state();

  let webHostDraft = $state(settingsStore.webHost);
  let webPortDraft = $state(String(settingsStore.webPort));
  let webDirty = $state(false);
  let webSaving = $state(false);
  let webFormError = $state<string | null>(null);
  let webStatus = $state<WebServerStatus | null>(null);
  let copiedUrl = $state<string | null>(null);

  let sandboxStatus = $state<SandboxStatus | null>(null);
  let sandboxLoading = $state(false);
  let sandboxDockerImageDraft = $state(settingsStore.sandboxDockerImage);
  let sandboxDockerDirty = $state(false);

  const sandboxProviderOptions: DropdownOption[] = [
    { value: "auto", label: "Auto (bwrap / Seatbelt / Docker)" },
    { value: "bwrap", label: "Bubblewrap (Linux)" },
    { value: "seatbelt", label: "Seatbelt (macOS sandbox-exec)" },
    { value: "docker", label: "Docker Container" },
  ];

  $effect(() => {
    if (!sandboxDockerDirty) {
      sandboxDockerImageDraft = settingsStore.sandboxDockerImage;
    }
  });

  async function refreshSandboxStatus(force = false) {
    sandboxLoading = true;
    try {
      sandboxStatus = await fetchSandboxStatus(force);
    } catch { } finally {
      sandboxLoading = false;
    }
  }

  async function saveSandboxProvider(next: SandboxProviderMode) {
    await settingsStore.update({ sandboxProvider: next });
    await refreshSandboxStatus(true);
  }

  async function saveSandboxDockerImage() {
    const cleaned = sandboxDockerImageDraft.trim() || "alpine:3.21";
    await settingsStore.update({ sandboxDockerImage: cleaned });
    sandboxDockerDirty = false;
    await refreshSandboxStatus(true);
  }

  $effect(() => {
    if (!webDirty) {
      webHostDraft = settingsStore.webHost;
      webPortDraft = String(settingsStore.webPort);
    }
  });

  async function refreshWebStatus() {
    try {
      webStatus = await fetchWebServerStatus();
    } catch { }
  }

  onMount(() => {
    void refreshWebStatus();
    void refreshSandboxStatus(false);
  });

  function isLoopbackHostStr(raw: string): boolean {
    const clean = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
    return clean === "127.0.0.1" || clean === "localhost" || clean === "::1";
  }

  async function saveWebConfig(nextEnabled = settingsStore.webEnabled) {
    webFormError = null;
    const host = webHostDraft.trim();
    const port = Number(webPortDraft.trim());

    if (!host || /[\s/?#\\]/.test(host) || host.includes("://")) {
      webFormError = "Enter a valid IP or hostname (e.g. 127.0.0.1 or 0.0.0.0), without http:// or port.";
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      webFormError = "Port must be an integer between 1 and 65535.";
      return;
    }

    webSaving = true;
    try {
      await settingsStore.update({
        webEnabled: nextEnabled,
        webHost: host,
        webPort: port,
      });
      webDirty = false;
      await refreshWebStatus();
    } catch (err: any) {
      webFormError = err?.message || "Failed to update web server settings.";
    } finally {
      webSaving = false;
    }
  }

  async function handleCopyUrl(url: string) {
    const ok = await copyToClipboard(url);
    if (ok) {
      copiedUrl = url;
      setTimeout(() => {
        if (copiedUrl === url) copiedUrl = null;
      }, 1500);
    }
  }

  async function handleImportBackupFile(e: Event) {
    const input = e.target as HTMLInputElement;
    if (!input.files || input.files.length === 0) return;
    const file = input.files[0];

    if (backupImportMode === "replace") {
      const confirmed = await confirmStore.confirm({
        title: "Replace Entire Instance Data",
        message:
          "Are you sure you want to replace all current conversations, settings, presets, skills, and memories with this backup file?",
        confirmText: "Replace Instance",
        confirmStyle: "danger",
        cancelText: "Cancel",
        cancelStyle: "ghost",
        cancelOutline: true,
      });
      if (!confirmed) {
        input.value = "";
        return;
      }
    }

    backupBusy = true;
    backupStatusMsg = null;
    backupIsError = false;

    try {
      const text = await file.text();
      const bundle = JSON.parse(text);
      const res = await importBackupBundle(bundle, backupImportMode);
      await settingsStore.init();
      await queryClient.invalidateQueries();
      const c = res.counts || {};
      backupStatusMsg = `Backup restored (${c.conversations ?? 0} chats, ${c.messages ?? 0} messages, ${c.modelSettings ?? 0} model settings, ${c.skills ?? 0} skills, ${c.memories ?? 0} memories).`;
    } catch (err: any) {
      backupIsError = true;
      backupStatusMsg = err?.message || "Failed to import backup file.";
    } finally {
      backupBusy = false;
      input.value = "";
    }
  }

  const builtInToolsQuery = createQuery(() => ({
    queryKey: ["builtinTools"],
    queryFn: fetchBuiltInTools,
    staleTime: 60_000,
  }));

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

  function toggleBuiltInTool(toolName: string, enabled: boolean) {
    const current = new Set(settingsStore.disabledBuiltInTools);
    if (enabled) {
      current.delete(toolName);
    } else {
      current.add(toolName);
    }
    settingsStore.update({ disabledBuiltInTools: Array.from(current) });
  }

  const modeOptions: DropdownOption[] = [
    { label: "First Words (Extract 8 words locally)", value: "first_words" },
    { label: "Active Model (Prompt active chat model)", value: "active_model" },
    {
      label: "Designated Model (Prompt a specific model)",
      value: "designated_model",
    },
  ];

  const toolRoutingModeOptions: DropdownOption[] = [
    { label: "Disabled (Include all non-excluded schemas)", value: "off" },
    {
      label: "Active Model (Pre-pass with active chat model)",
      value: "active_model",
    },
    {
      label: "Designated Model (Pre-pass with specific model)",
      value: "designated_model",
    },
  ];

  const overflowBehaviorOptions: DropdownOption[] = [
    {
      label: "Keep first message + recent history (Recommended)",
      value: "truncate_middle",
    },
    {
      label: "Sliding window (Drop oldest history)",
      value: "rolling",
    },
    {
      label: "Stop generation and show error",
      value: "stop",
    },
  ];

  const reasoningInjectionOptions: DropdownOption[] = [
    {
      label: "Inject all reasoning (Full history)",
      value: "all",
    },
    {
      label: "Inject latest reasoning only (Compact)",
      value: "latest",
    },
    {
      label: "Do not inject reasoning (Minimal)",
      value: "none",
    },
  ];
</script>

<div class="flex flex-col gap-6">
  <!-- Auto Chat Naming Section -->
  <div
    class="rounded-lg border border-line bg-bg-elevated p-4 flex flex-col gap-4"
  >
    <div class="border-b border-line pb-3">
      <h3 class="text-sm font-semibold text-fg">Auto Chat Naming</h3>
      <p class="text-xs text-fg-subtle mt-0.5">
        Choose how new chat conversation titles are generated.
      </p>
    </div>

    <div class="flex flex-col gap-1">
      <label
        for="auto-name-mode-select"
        class="text-xs font-medium text-fg-muted"
      >
        Naming Mode
      </label>
      <Dropdown
        id="auto-name-mode-select"
        value={settingsStore.autoNameMode}
        options={modeOptions}
        onchange={(val) =>
          settingsStore.update({
            autoNameMode: val as AutoNameMode,
          })}
      />
    </div>

    {#if settingsStore.autoNameMode === "designated_model"}
      <div class="flex flex-col gap-1">
        <label
          for="auto-name-model-select"
          class="text-xs font-medium text-fg-muted"
        >
          Designated Model
        </label>
        <ModelDropdown
          id="auto-name-model-select"
          value={settingsStore.autoNameModel ?? undefined}
          placeholder="Select a model..."
          onchange={(val) =>
            settingsStore.update({
              autoNameModel: val || null,
            })}
        />
      </div>
    {/if}
  </div>

  <!-- Context Window & Prompt Management Section -->
  <div
    class="rounded-lg border border-line bg-bg-elevated p-4 flex flex-col gap-5"
  >
    <div class="border-b border-line pb-3">
      <h3 class="text-sm font-semibold text-fg">
        Context Window & Prompt Management
      </h3>
      <p class="text-xs text-fg-subtle mt-0.5">
        Configure how conversation context, reasoning tokens, and pre-pass tool
        routing are managed.
      </p>
    </div>

    <!-- Context-Scoped Tool Routing -->
    <div class="flex flex-col gap-2">
      <div>
        <h4 class="text-xs font-semibold text-fg">
          Context-Scoped Tool Routing
        </h4>
        <p class="text-[11px] text-fg-subtle mt-0.5">
          Run a lightweight pre-pass model to filter out irrelevant tool and
          skill descriptions before sending the prompt to the primary chat
          model. When set to Disabled, the pre-pass is skipped completely and
          all enabled schemas are sent directly.
        </p>
      </div>

      <div class="flex flex-col gap-1">
        <label
          for="tool-routing-mode-select"
          class="text-xs font-medium text-fg-muted"
        >
          Routing Pre-pass Mode
        </label>
        <Dropdown
          id="tool-routing-mode-select"
          value={settingsStore.toolRoutingMode}
          options={toolRoutingModeOptions}
          onchange={(val) =>
            settingsStore.update({
              toolRoutingMode: val as ToolRoutingMode,
            })}
        />
      </div>

      {#if settingsStore.toolRoutingMode === "designated_model"}
        <div class="flex flex-col gap-1 mt-1">
          <label
            for="tool-routing-model-select"
            class="text-xs font-medium text-fg-muted"
          >
            Designated Router Model
          </label>
          <ModelDropdown
            id="tool-routing-model-select"
            value={settingsStore.toolRoutingModel ?? undefined}
            placeholder="Select a fast router model..."
            onchange={(val) =>
              settingsStore.update({
                toolRoutingModel: val || null,
              })}
          />
        </div>
      {/if}
    </div>

    <div class="h-px bg-line/60"></div>

    <!-- Context Overflow Behavior -->
    <div class="flex flex-col gap-2">
      <div>
        <h4 class="text-xs font-semibold text-fg">Context Overflow Behavior</h4>
        <p class="text-[11px] text-fg-subtle mt-0.5">
          Choose default behavior when a conversation exceeds the model's
          maximum context length.
        </p>
      </div>

      <div class="flex flex-col gap-1">
        <label
          for="ctx-overflow-behavior-select"
          class="text-xs font-medium text-fg-muted"
        >
          Default Overflow Strategy
        </label>
        <Dropdown
          id="ctx-overflow-behavior-select"
          value={settingsStore.ctxOverflowBehavior}
          options={overflowBehaviorOptions}
          onchange={(val) =>
            settingsStore.update({
              ctxOverflowBehavior: val as CtxOverflowBehavior,
            })}
        />
      </div>
    </div>

    <div class="h-px bg-line/60"></div>

    <!-- Reasoning Context Injection -->
    <div class="flex flex-col gap-2">
      <div>
        <h4 class="text-xs font-semibold text-fg">
          Reasoning Context Injection
        </h4>
        <p class="text-[11px] text-fg-subtle mt-0.5">
          Control how reasoning blocks (&lt;think&gt;...&lt;/think&gt;) from
          past assistant turns are included in prompt history.
        </p>
      </div>

      <div class="flex flex-col gap-1">
        <label
          for="reasoning-injection-mode-select"
          class="text-xs font-medium text-fg-muted"
        >
          Reasoning Injection Strategy
        </label>
        <Dropdown
          id="reasoning-injection-mode-select"
          value={settingsStore.reasoningInjectionMode}
          options={reasoningInjectionOptions}
          onchange={(val) =>
            settingsStore.update({
              reasoningInjectionMode: val as ReasoningInjectionMode,
            })}
        />
      </div>
    </div>
  </div>

  <!-- Network Connectivity Section -->
  <div
    class="rounded-lg border border-line bg-bg-elevated p-4 flex flex-col gap-5"
  >
    <div class="border-b border-line pb-3">
      <h3 class="text-sm font-semibold text-fg">Network Connectivity</h3>
      <p class="text-xs text-fg-subtle mt-0.5">
        Configure default network access permissions for built-in tools and rendered artifacts.
      </p>
    </div>

    <!-- Built-in Network Tools -->
    <div class="flex flex-col gap-3">
      <div class="flex items-center justify-between gap-4">
        <div>
          <h4 class="text-xs font-semibold text-fg">
            Network-Dependent Built-in Tools
          </h4>
          <p class="text-[11px] text-fg-subtle mt-0.5">
            Allow built-in tools that require network access to be available to
            models. Disabled by default.
          </p>
        </div>
        <ToggleSwitch
          id="network-tools-enable-toggle"
          checked={settingsStore.networkToolsEnabled}
          onchange={(checked) =>
            settingsStore.update({ networkToolsEnabled: checked })}
          label="Toggle network-dependent built-in tools"
        />
      </div>

      {#if settingsStore.networkToolsEnabled && builtInToolsQuery.data}
        {@const networkTools = builtInToolsQuery.data.filter(
          (t) => t.requiresNetwork,
        )}
        {#if networkTools.length > 0}
          <div class="ml-2 flex flex-col gap-2 rounded-lg border border-line bg-bg p-3">
            <span class="text-[10px] font-semibold uppercase tracking-wider text-fg-subtle">
              Individual Network Tools
            </span>
            {#each networkTools as tool (tool.name)}
              {@const isToolEnabled = !settingsStore.disabledBuiltInTools.includes(
                tool.name,
              )}
              <div class="flex items-center justify-between gap-3 py-1">
                <div class="min-w-0">
                  <div class="text-xs font-mono font-medium text-fg">
                    {tool.name}
                  </div>
                  <div class="text-[11px] text-fg-subtle truncate max-w-md">
                    {tool.description}
                  </div>
                </div>
                <ToggleSwitch
                  id="builtin-tool-{tool.name}"
                  checked={isToolEnabled}
                  onchange={(checked) => toggleBuiltInTool(tool.name, checked)}
                  label="Enable {tool.name}"
                />
              </div>
            {/each}
          </div>
        {/if}
      {/if}
    </div>

    <div class="h-px bg-line/60"></div>

    <!-- Default Artifact Network Access -->
    <div class="flex items-center justify-between gap-4">
      <div>
        <h4 class="text-xs font-semibold text-fg">
          Default Artifact Network Access
        </h4>
        <p class="text-[11px] text-fg-subtle mt-0.5">
          Enable network access for rendered artifacts by default in the side panel. Disabled by default.
        </p>
      </div>
      <ToggleSwitch
        id="artifact-network-enable-toggle"
        checked={settingsStore.artifactNetworkEnabled}
        onchange={(checked) =>
          settingsStore.update({ artifactNetworkEnabled: checked })}
        label="Toggle default artifact network access"
      />
    </div>
  </div>

  <!-- Subagents Section -->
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
                const v = Math.max(1, Math.min(5, Math.round(Number((e.currentTarget as HTMLInputElement).value) || 2)));
                void settingsStore.update({ subagentMaxConcurrent: v });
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
                const v = Math.max(5, Math.min(settingsStore.mainModelMaxToolRounds, Math.round(Number((e.currentTarget as HTMLInputElement).value) || 60)));
                void settingsStore.update({ subagentMaxToolRounds: v });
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
                const raw = Number((e.currentTarget as HTMLInputElement).value);
                const mins = Number.isFinite(raw) ? Math.max(0, Math.min(1440, Math.round(raw))) : 0;
                void settingsStore.update({ subagentTimeoutSec: mins * 60 });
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

  <!-- Loop Detection Section -->
  <div
    class="rounded-lg border border-line bg-bg-elevated p-4 flex flex-col gap-4"
  >
    <div class="flex items-center justify-between gap-4 border-b border-line pb-3">
      <div class="flex items-center gap-2 min-w-0">
        <RefreshCw size={16} class="text-accent shrink-0" />
        <div class="min-w-0">
          <h3 class="text-sm font-semibold text-fg">Loop Detection</h3>
          <p class="text-xs text-fg-subtle mt-0.5">
            Automatically catch repetition loops (reasoning, output, tool arguments, and repeated tool cycles), clear the looped pass, and restart cleanly across main chats and subagents.
          </p>
        </div>
      </div>
      <ToggleSwitch
        id="loop-detection-enabled-toggle"
        checked={settingsStore.loopDetectionEnabled}
        onchange={(checked) =>
          settingsStore.update({ loopDetectionEnabled: checked })}
        label="Enable loop detection"
      />
    </div>

    {#if settingsStore.loopDetectionEnabled}
      <div class="flex flex-col gap-1">
        <label
          for="loop-detection-sensitivity"
          class="text-xs font-medium text-fg-muted"
        >
          Sensitivity
        </label>
        <Dropdown
          id="loop-detection-sensitivity"
          value={settingsStore.loopDetectionSensitivity}
          options={[
            { value: "relaxed", label: "Relaxed (fewer interruptions, longer loops before tripping)" },
            { value: "balanced", label: "Balanced (Recommended)" },
            { value: "strict", label: "Strict (catches repetition faster)" },
          ]}
          onchange={(val) =>
            void settingsStore.update({
              loopDetectionSensitivity:
                val === "strict" || val === "relaxed" ? val : "balanced",
            })}
        />
        <p class="text-[11px] text-fg-subtle">
          Retries up to 3 times per pass (8 per turn) before stopping gracefully.
        </p>
      </div>
    {/if}
  </div>

  <!-- Workspace Terminal Sandbox Section -->
  <div
    class="rounded-lg border border-line bg-bg-elevated p-4 flex flex-col gap-4"
  >
    <div class="flex items-center justify-between gap-4 border-b border-line pb-3">
      <div class="flex items-center gap-2 min-w-0">
        <Terminal size={16} class="text-accent shrink-0" />
        <div class="min-w-0">
          <h3 class="text-sm font-semibold text-fg">Workspace Terminal Sandbox</h3>
          <p class="text-xs text-fg-subtle mt-0.5">
            Isolate AI terminal commands (`workspace_run`) and sandboxed terminal tabs to the attached workspace.
          </p>
        </div>
      </div>
      <button
        type="button"
        onclick={() => void refreshSandboxStatus(true)}
        disabled={sandboxLoading}
        title="Re-detect available sandbox providers"
        class="inline-flex items-center gap-1 rounded-md border border-line bg-bg px-2.5 py-1 text-xs text-fg-muted hover:text-fg hover:bg-bg-hover cursor-pointer disabled:opacity-50"
      >
        <RefreshCw size={12} class={sandboxLoading ? "animate-spin" : ""} />
        <span>Probe</span>
      </button>
    </div>

    {#if sandboxStatus}
      <div
        class="rounded-md border px-3 py-2 text-xs flex flex-col gap-1 {sandboxStatus.activeKind === 'unsandboxed'
          ? 'border-danger/40 bg-danger/10 text-danger'
          : sandboxStatus.available
            ? 'border-success/30 bg-success/10 text-fg'
            : 'border-warning/40 bg-warning/10 text-warning'}"
      >
        <div class="flex items-center justify-between gap-2 font-medium">
          <span>
            Active Sandbox:
            <span class="font-mono uppercase">
              {sandboxStatus.activeKind ?? "Unavailable (Fail-Closed)"}
            </span>
          </span>
        </div>
        <p class="text-[11px] opacity-85">{sandboxStatus.detail}</p>
      </div>
    {/if}

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="flex flex-col gap-1">
        <label class="text-xs font-medium text-fg-muted" for="sandbox-provider-select">
          Sandbox Provider
        </label>
        <Dropdown
          id="sandbox-provider-select"
          options={sandboxProviderOptions}
          value={settingsStore.sandboxProvider}
          onchange={(val) => void saveSandboxProvider(val as SandboxProviderMode)}
          class="w-full"
        />
      </div>

      <div class="flex flex-col gap-1">
        <label class="text-xs font-medium text-fg-muted" for="sandbox-docker-image">
          Docker Sandbox Image
        </label>
        <div class="flex gap-1.5">
          <input
            id="sandbox-docker-image"
            type="text"
            value={sandboxDockerImageDraft}
            oninput={(e) => {
              sandboxDockerImageDraft = (e.currentTarget as HTMLInputElement).value;
              sandboxDockerDirty = true;
            }}
            placeholder="alpine:3.21"
            class="h-9 flex-1 min-w-0 rounded-lg border border-line bg-bg px-2.5 font-mono text-xs text-fg focus:border-accent focus:outline-none"
          />
          {#if sandboxDockerDirty}
            <Button size="sm" onclick={() => void saveSandboxDockerImage()}>
              Save
            </Button>
          {/if}
        </div>
      </div>
    </div>

    <div class="h-px bg-line/60"></div>

    <div class="flex items-center justify-between gap-4">
      <div>
        <h4 class="text-xs font-semibold text-fg flex items-center gap-1.5">
          <AlertTriangle size={13} class="text-danger shrink-0" />
          <span>Allow Unsandboxed Fallback (Unsafe)</span>
        </h4>
        <p class="text-[11px] text-fg-subtle mt-0.5">
          Off by default (fail closed). Only enable if no OS/container sandbox is available on this machine and you accept running approved commands directly on the host.
        </p>
      </div>
      <ToggleSwitch
        id="sandbox-allow-unsandboxed-toggle"
        checked={settingsStore.sandboxAllowUnsandboxed}
        onchange={async (checked) => {
          await settingsStore.update({ sandboxAllowUnsandboxed: checked });
          await refreshSandboxStatus(true);
        }}
        label="Allow unsandboxed fallback"
      />
    </div>

    <div class="h-px bg-line/60"></div>

    <CommandRulesEditor
      scope="global"
      title="Always-Allowed Commands"
      description="Global rules for workspace terminal commands. Matching commands run automatically using each rule's remembered network setting."
    />
  </div>

  <!-- Web Browser Access Section -->
  <div
    class="rounded-lg border border-line bg-bg-elevated p-4 flex flex-col gap-4"
  >
    <div class="flex items-center justify-between gap-4 border-b border-line pb-3">
      <div class="flex items-center gap-2 min-w-0">
        <Globe size={16} class="text-accent shrink-0" />
        <div class="min-w-0">
          <h3 class="text-sm font-semibold text-fg">Web Browser Access</h3>
          <p class="text-xs text-fg-subtle mt-0.5">
            Expose the Blombrain web interface on a port and host so you can access it from a web browser.
          </p>
        </div>
      </div>
      <ToggleSwitch
        id="web-access-enable-toggle"
        checked={settingsStore.webEnabled}
        disabled={webSaving}
        onchange={(checked) => void saveWebConfig(checked)}
        label="Toggle web browser access"
      />
    </div>

    <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
      <div class="flex flex-col gap-1 sm:col-span-2">
        <label for="web-access-host" class="text-xs font-medium text-fg-muted">
          Accessible Host (Bind Address)
        </label>
        <input
          id="web-access-host"
          type="text"
          value={webHostDraft}
          oninput={(e) => {
            webHostDraft = (e.currentTarget as HTMLInputElement).value;
            webDirty = true;
            webFormError = null;
          }}
          onkeydown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void saveWebConfig();
            }
          }}
          placeholder="127.0.0.1 or 0.0.0.0"
          class="h-9 w-full rounded-md border border-line bg-bg px-3 font-mono text-xs text-fg transition-colors focus:border-accent"
        />
      </div>

      <div class="flex flex-col gap-1">
        <label for="web-access-port" class="text-xs font-medium text-fg-muted">
          Port
        </label>
        <input
          id="web-access-port"
          type="number"
          min="1"
          max="65535"
          value={webPortDraft}
          oninput={(e) => {
            webPortDraft = (e.currentTarget as HTMLInputElement).value;
            webDirty = true;
            webFormError = null;
          }}
          onkeydown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void saveWebConfig();
            }
          }}
          placeholder="4300"
          class="h-9 w-full rounded-md border border-line bg-bg px-3 font-mono text-xs text-fg transition-colors focus:border-accent"
        />
      </div>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onclick={() => {
            webHostDraft = "127.0.0.1";
            webDirty = webHostDraft !== settingsStore.webHost || Number(webPortDraft) !== settingsStore.webPort;
            webFormError = null;
          }}
          class="rounded-md border px-2 py-1 text-[11px] font-mono transition-colors cursor-pointer {webHostDraft.trim() === '127.0.0.1'
            ? 'border-accent bg-accent/10 text-accent'
            : 'border-line bg-bg text-fg-muted hover:text-fg hover:bg-bg-hover'}"
        >
          127.0.0.1 (Local only)
        </button>
        <button
          type="button"
          onclick={() => {
            webHostDraft = "0.0.0.0";
            webDirty = webHostDraft !== settingsStore.webHost || Number(webPortDraft) !== settingsStore.webPort;
            webFormError = null;
          }}
          class="rounded-md border px-2 py-1 text-[11px] font-mono transition-colors cursor-pointer {webHostDraft.trim() === '0.0.0.0'
            ? 'border-accent bg-accent/10 text-accent'
            : 'border-line bg-bg text-fg-muted hover:text-fg hover:bg-bg-hover'}"
        >
          0.0.0.0 (All / LAN)
        </button>
        {#if webStatus?.interfaces}
          {#each webStatus.interfaces as iface (iface.address + iface.name)}
            <button
              type="button"
              onclick={() => {
                webHostDraft = iface.address;
                webDirty = webHostDraft !== settingsStore.webHost || Number(webPortDraft) !== settingsStore.webPort;
                webFormError = null;
              }}
              class="rounded-md border px-2 py-1 text-[11px] font-mono transition-colors cursor-pointer {webHostDraft.trim() === iface.address
                ? 'border-accent bg-accent/10 text-accent'
                : 'border-line bg-bg text-fg-muted hover:text-fg hover:bg-bg-hover'}"
              title="Bind only to {iface.name} ({iface.address})"
            >
              {iface.address} ({iface.name})
            </button>
          {/each}
        {/if}
      </div>

      <Button
        variant={webDirty ? "accent" : "default"}
        size="sm"
        disabled={webSaving || !webDirty}
        onclick={() => void saveWebConfig()}
      >
        {webSaving ? "Applying..." : "Apply"}
      </Button>
    </div>

    {#if webFormError}
      <div class="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
        {webFormError}
      </div>
    {:else if webStatus?.error}
      <div class="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
        {webStatus.error}
      </div>
    {/if}

    {#if webStatus?.headless}
      <div class="rounded-md border border-accent/35 bg-accent/10 px-3 py-2 text-xs text-fg">
        Running in <strong>headless mode</strong> (browser access is temporarily enabled for this session{settingsStore.webEnabled ? "" : "; your saved toggle above remains off for normal desktop launches"}).
      </div>
    {:else if webStatus?.temporary}
      <div class="rounded-md border border-accent/35 bg-accent/10 px-3 py-2 text-xs text-fg">
        Web browser access is <strong>temporarily enabled</strong> for this session via CLI flag (your saved toggle above remains off).
      </div>
    {/if}

    {#if (settingsStore.webEnabled || webStatus?.listening) && !isLoopbackHostStr(webStatus?.activeHost || settingsStore.webHost) && !authStore.authEnabled}
      <div class="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
        <AlertTriangle size={14} class="shrink-0 mt-0.5" />
        <span>
          Blombrain is exposed on a non-loopback address without an Instance Password. Consider setting one in the <strong>User</strong> tab.
        </span>
      </div>
    {/if}

    {#if webStatus?.listening && webStatus.urls.length > 0}
      <div class="rounded-md border border-line bg-bg px-3 py-2.5 flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2 text-[11px] text-success font-medium">
          <span>
            Listening on {webStatus.activeHost}:{webStatus.activePort}
          </span>
          {#if !webStatus.frontendAvailable}
            <span class="text-warning">Built frontend dist not found (dev API only)</span>
          {/if}
        </div>
        <div class="flex flex-wrap gap-2">
          {#each webStatus.urls as url (url)}
            <div class="inline-flex items-center gap-1 rounded-md border border-line bg-bg-elevated px-2 py-1 text-xs font-mono text-fg">
              <a
                href={url}
                target={desktopWindow.isTauri ? undefined : "_blank"}
                rel="noopener noreferrer"
                class="inline-flex items-center gap-1 hover:text-accent transition-colors"
                title="Open in browser"
              >
                <span>{url}</span>
                <ExternalLink size={11} class="text-fg-subtle" />
              </a>
              <button
                type="button"
                onclick={() => void handleCopyUrl(url)}
                aria-label="Copy URL {url}"
                title="Copy URL"
                class="ml-1 text-fg-subtle hover:text-fg cursor-pointer"
              >
                {#if copiedUrl === url}
                  <Check size={12} class="text-success" />
                {:else}
                  <Copy size={12} />
                {/if}
              </button>
            </div>
          {/each}
        </div>
      </div>
    {/if}
  </div>

  <!-- Instance Backup & Restore Section -->
  <div
    class="rounded-lg border border-line bg-bg-elevated p-4 flex flex-col gap-4"
  >
    <div class="flex items-center gap-2 border-b border-line pb-3">
      <Database size={16} class="text-accent" />
      <div>
        <h3 class="text-sm font-semibold text-fg">Instance Backup &amp; Restore</h3>
        <p class="text-xs text-fg-subtle mt-0.5">
          Export a complete backup of your Blombrain instance (settings, backends, presets, MCP servers, skills, memories, conversations, and artifacts) or restore from a backup file.
        </p>
      </div>
    </div>

    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div class="flex items-center gap-2.5">
        <ToggleSwitch
          id="backup-include-secrets-toggle"
          bind:checked={backupIncludeSecrets}
          label="Include API keys and MCP secrets in export"
        />
        <label
          for="backup-include-secrets-toggle"
          class="text-xs text-fg-muted cursor-pointer"
        >
          Include backend API keys &amp; MCP secrets in export
        </label>
      </div>

      <button
        type="button"
        disabled={backupBusy}
        onclick={async () => {
          backupBusy = true;
          backupStatusMsg = null;
          try {
            const saved = await triggerDownload(
              exportBackupUrl(backupIncludeSecrets, true),
              "blombrain-backup.zip",
            );
            if (saved) {
              backupStatusMsg = "Backup exported.";
            }
          } catch (err) {
            backupStatusMsg = `Export failed: ${(err as Error).message}`;
          } finally {
            backupBusy = false;
          }
        }}
        class="inline-flex h-8 items-center justify-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-accent-fg hover:opacity-90 disabled:opacity-50 transition-opacity shrink-0 cursor-pointer"
      >
        <Download size={13} />
        <span>{backupBusy ? "Exporting..." : "Export Backup"}</span>
      </button>
    </div>

    <div class="h-px bg-line/60"></div>

    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div class="flex items-center gap-2">
        <span class="text-xs font-medium text-fg-muted shrink-0">Restore Mode:</span>
        <div class="w-56">
          <Dropdown
            id="backup-import-mode"
            bind:value={backupImportMode}
            options={[
              { label: "Merge with existing data", value: "merge" },
              { label: "Replace entire instance", value: "replace" },
            ]}
          />
        </div>
      </div>

      <div>
        <input
          bind:this={backupFileInput}
          type="file"
          accept=".json,application/json"
          class="hidden"
          onchange={handleImportBackupFile}
        />
        <Button
          variant="default"
          size="sm"
          onclick={() => backupFileInput?.click()}
          disabled={backupBusy}
        >
          <Upload size={13} />
          <span>{backupBusy ? "Restoring..." : "Import Backup File"}</span>
        </Button>
      </div>
    </div>

    {#if backupStatusMsg}
      <p class="text-xs {backupIsError ? 'text-danger' : 'text-success'}">
        {backupStatusMsg}
      </p>
    {/if}
  </div>
</div>

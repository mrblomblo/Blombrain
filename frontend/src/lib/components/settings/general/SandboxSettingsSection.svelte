<script lang="ts">
  import { onMount } from "svelte";
  import { fetchSandboxStatus } from "../../../api";
  import type { SandboxProviderMode, SandboxStatus } from "../../../types";
  import { settingsStore } from "../../../stores/settings.svelte";
  import { SANDBOX_PROVIDER_OPTIONS } from "../../../utils/generalSettingsHelpers";
  import Dropdown from "../../ui/Dropdown.svelte";
  import CommandRulesEditor from "../../CommandRulesEditor.svelte";
  import ToggleSwitch from "../../ui/ToggleSwitch.svelte";
  import Button from "../../ui/Button.svelte";
  import { AlertTriangle, Terminal, RefreshCw } from "@lucide/svelte";

  let sandboxStatus = $state<SandboxStatus | null>(null);
  let sandboxLoading = $state(false);
  let sandboxDockerImageDraft = $state(settingsStore.sandboxDockerImage);
  let sandboxDockerDirty = $state(false);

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

  onMount(() => {
    void refreshSandboxStatus(false);
  });
</script>

<div
  class="rounded-lg border border-line bg-bg-elevated p-4 flex flex-col gap-4"
>
  <div class="flex items-center justify-between gap-4 border-b border-line pb-3">
    <div class="flex items-center gap-2 min-w-0">
      <Terminal size={16} class="text-accent shrink-0" />
      <div class="min-w-0">
        <h3 class="text-sm font-semibold text-fg">Workspace Terminal Sandbox</h3>
        <p class="text-xs text-fg-subtle mt-0.5">
          Isolate AI terminal commands (<code class="rounded bg-bg-inset border border-line/60 px-1 py-0.5 font-mono text-[11px] text-fg">workspace_run</code>) and sandboxed terminal tabs to the attached workspace.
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
        options={SANDBOX_PROVIDER_OPTIONS}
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

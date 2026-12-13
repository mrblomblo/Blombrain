<script lang="ts">
  import { onMount } from "svelte";
  import { type WebServerStatus, fetchWebServerStatus } from "../../../api";
  import { settingsStore } from "../../../stores/settings.svelte";
  import { authStore } from "../../../stores/auth.svelte";
  import { desktopWindow } from "../../../stores/window.svelte";
  import { copyToClipboard } from "../../../utils/clipboard";
  import {
    isLoopbackHostStr,
    validateWebConfigInput,
  } from "../../../utils/generalSettingsHelpers";
  import ToggleSwitch from "../../ui/ToggleSwitch.svelte";
  import Button from "../../ui/Button.svelte";
  import {
    Globe,
    Copy,
    Check,
    ExternalLink,
    AlertTriangle,
  } from "@lucide/svelte";

  let webHostDraft = $state(settingsStore.webHost);
  let webPortDraft = $state(String(settingsStore.webPort));
  let webDirty = $state(false);
  let webSaving = $state(false);
  let webFormError = $state<string | null>(null);
  let webStatus = $state<WebServerStatus | null>(null);
  let copiedUrl = $state<string | null>(null);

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
  });

  async function saveWebConfig(nextEnabled = settingsStore.webEnabled) {
    webFormError = null;
    const validation = validateWebConfigInput(webHostDraft, webPortDraft);
    if (!validation.ok) {
      webFormError = validation.error;
      return;
    }

    webSaving = true;
    try {
      await settingsStore.update({
        webEnabled: nextEnabled,
        webHost: validation.host,
        webPort: validation.port,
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
</script>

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

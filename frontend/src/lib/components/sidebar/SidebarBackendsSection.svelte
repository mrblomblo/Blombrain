<script lang="ts">
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { slide } from "svelte/transition";
  import { ChevronUp, Play, Square, RotateCw, Terminal } from "@lucide/svelte";
  import {
    fetchBackends,
    controlBackendProcess,
    fetchBackendLogs,
  } from "../../api";
  import type { BackendInfo } from "../../types";
  import { backendProcessLabel } from "../../utils/sidebarHelpers";
  import Modal from "../ui/Modal.svelte";
  import Button from "../ui/Button.svelte";

  interface Props {
    onError?: (message: string | null) => void;
  }

  const { onError }: Props = $props();

  const queryClient = useQueryClient();

  let showBackends = $state(false);
  let busyBackendIds = $state<Record<string, boolean>>({});
  let openBackendLogsId = $state<string | null>(null);

  const backendsQuery = createQuery(() => ({
    queryKey: ["backends"],
    queryFn: fetchBackends,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (
        (showBackends || openBackendLogsId !== null) &&
        Array.isArray(data) &&
        data.some(
          (b) =>
            (b.launchCommand || b.stopCommand) &&
            (b.process?.state === "running" || b.process?.state === "stopping"),
        )
      ) {
        return 3000;
      }
      return 10_000;
    },
  }));

  const backendLogsQuery = createQuery(() => ({
    queryKey: ["backendLogs", openBackendLogsId],
    queryFn: () => fetchBackendLogs(openBackendLogsId!),
    enabled: openBackendLogsId !== null,
    refetchInterval: 2000,
  }));

  let logsBackend = $derived(
    openBackendLogsId
      ? (backendsQuery.data ?? []).find((b) => b.id === openBackendLogsId) ?? null
      : null,
  );

  async function handleBackendProcessAction(
    b: BackendInfo,
    action: "start" | "stop" | "restart",
  ) {
    onError?.(null);
    busyBackendIds = { ...busyBackendIds, [b.id]: true };
    try {
      await controlBackendProcess(b.id, action);
      await queryClient.invalidateQueries({ queryKey: ["backends"] });
      await queryClient.invalidateQueries({ queryKey: ["models"] });
      if (openBackendLogsId === b.id) {
        await queryClient.invalidateQueries({
          queryKey: ["backendLogs", openBackendLogsId],
        });
      }
    } catch (err) {
      onError?.(
        err instanceof Error ? err.message : `Failed to ${action} command.`,
      );
    } finally {
      const next = { ...busyBackendIds };
      delete next[b.id];
      busyBackendIds = next;
    }
  }

  function statusBadgeClass(b: BackendInfo): string {
    if (b.process?.state === "running") return "bg-success/15 text-success";
    if (b.process?.state === "failed" || b.process?.state === "exited") {
      return "bg-danger/15 text-danger";
    }
    return "bg-bg text-fg-subtle";
  }

  function portal(node: HTMLElement) {
    if (typeof document !== "undefined") {
      document.body.appendChild(node);
    }
    return {
      destroy() {
        node.remove();
      },
    };
  }
</script>

{#snippet processControls(backend: BackendInfo, hoverClass: string)}
  {@const rowBusy = Boolean(busyBackendIds[backend.id])}
  {@const procRunning = backend.process?.state === "running"}
  {@const procStopping = backend.process?.state === "stopping"}
  {#if backend.launchCommand && (procRunning || procStopping)}
    <button
      type="button"
      onclick={() => handleBackendProcessAction(backend, "restart")}
      disabled={rowBusy || !backend.isEnabled}
      title="Restart launch command"
      aria-label="Restart {backend.name} process"
      class="flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-fg-muted transition-colors cursor-pointer {hoverClass} hover:text-fg disabled:pointer-events-none disabled:opacity-40"
    >
      <RotateCw size={11} />
    </button>
    <button
      type="button"
      onclick={() => handleBackendProcessAction(backend, "stop")}
      disabled={rowBusy || procStopping}
      title="Stop launch command"
      aria-label="Stop {backend.name} process"
      class="flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-fg-muted transition-colors cursor-pointer {hoverClass} hover:text-danger disabled:pointer-events-none disabled:opacity-40"
    >
      <Square size={11} />
    </button>
  {:else}
    {#if backend.launchCommand}
      <button
        type="button"
        onclick={() => handleBackendProcessAction(backend, "start")}
        disabled={rowBusy || !backend.isEnabled}
        title={backend.isEnabled
          ? "Start launch command"
          : "Enable backend to start its command"}
        aria-label="Start {backend.name} process"
        class="flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-fg-muted transition-colors cursor-pointer {hoverClass} hover:text-success disabled:pointer-events-none disabled:opacity-40"
      >
        <Play size={11} />
      </button>
    {/if}
    {#if backend.stopCommand}
      <button
        type="button"
        onclick={() => handleBackendProcessAction(backend, "stop")}
        disabled={rowBusy || procStopping}
        title="Run stop command"
        aria-label="Stop {backend.name} process"
        class="flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-fg-muted transition-colors cursor-pointer {hoverClass} hover:text-danger disabled:pointer-events-none disabled:opacity-40"
      >
        <Square size={11} />
      </button>
    {/if}
  {/if}
{/snippet}

<div class="border-t border-line/60 px-3 py-2 w-64 shrink-0">
  <button
    type="button"
    onclick={() => (showBackends = !showBackends)}
    class="flex w-full items-center justify-between py-1 text-[11px] font-semibold uppercase tracking-wider text-fg-subtle cursor-pointer hover:text-fg transition-colors duration-200"
  >
    <span>Backends ({backendsQuery.data?.length ?? 0})</span>
    <ChevronUp
      size={12}
      class="shrink-0 transition-transform duration-200 {showBackends
        ? 'rotate-180'
        : ''}"
    />
  </button>

  {#if showBackends}
    <div
      transition:slide={{ duration: 150 }}
      data-sidebar-backends
      class="mt-1 flex flex-col gap-1 max-h-48 overflow-y-auto"
    >
      {#if backendsQuery.isLoading}
        <p class="text-xs text-fg-muted">Loading…</p>
      {:else if backendsQuery.isError}
        <p class="text-xs text-danger">Can't reach backend API.</p>
      {:else if (backendsQuery.data ?? []).length === 0}
        <p class="text-xs text-fg-muted">No backends configured.</p>
      {:else}
        {#each backendsQuery.data ?? [] as backend (backend.id)}
          <div
            data-sidebar-backend={backend.id}
            class="flex flex-col gap-1 rounded-md px-2 py-1 text-xs {backend.launchCommand || backend.stopCommand
              ? 'bg-bg/50 border border-line/50'
              : ''}"
            class:opacity-55={!backend.isEnabled}
            title={backend.status === "disabled" ? "Disabled" : backend.status}
          >
            <div class="flex items-center gap-2 min-w-0">
              <span
                class="h-1.5 w-1.5 shrink-0 rounded-full"
                class:bg-success={backend.status === "online"}
                class:bg-danger={backend.status === "offline"}
                class:bg-fg-subtle={backend.status === "unknown" ||
                  backend.status === "disabled"}
              ></span>
              <span class="flex-1 truncate text-fg-muted">{backend.name}</span>
              {#if !backend.isEnabled}
                <span class="shrink-0 font-mono text-[9px] text-fg-subtle"
                  >off</span
                >
              {/if}
              <span class="shrink-0 font-mono text-[10px] text-fg-subtle"
                >{backend.prefix}</span
              >
            </div>

            {#if backend.launchCommand || backend.stopCommand}
              <div
                class="flex items-center justify-between gap-1 border-t border-line/50 pt-1"
              >
                {#if backend.launchCommand}
                  <span
                    class="truncate rounded px-1 py-0.5 font-mono text-[9px] {statusBadgeClass(
                      backend,
                    )}"
                    title={backend.process?.error || backendProcessLabel(backend)}
                  >
                    {backendProcessLabel(backend)}
                  </span>
                {:else}
                  <span
                    class="rounded bg-bg px-1 py-0.5 font-mono text-[9px] text-fg-subtle"
                  >
                    stop cmd
                  </span>
                {/if}

                <div class="flex shrink-0 items-center gap-0.5">
                  {@render processControls(backend, "hover:bg-bg-elevated")}
                  <button
                    type="button"
                    onclick={() =>
                      (openBackendLogsId =
                        openBackendLogsId === backend.id ? null : backend.id)}
                    title="Toggle process logs"
                    aria-label="Toggle logs for {backend.name}"
                    class="flex h-6 items-center gap-1 rounded px-1.5 text-[11px] transition-colors cursor-pointer hover:bg-bg-elevated {openBackendLogsId ===
                    backend.id
                      ? 'bg-bg-elevated text-accent'
                      : 'text-fg-muted hover:text-fg'}"
                  >
                    <Terminal size={11} />
                    <span>Logs</span>
                  </button>
                </div>
              </div>
            {/if}
          </div>
        {/each}
      {/if}
    </div>
  {/if}
</div>

<div use:portal class="contents">
  <Modal
    isOpen={openBackendLogsId !== null}
    title="{logsBackend?.name ?? 'Backend'} Process Logs"
    maxWidth="max-w-2xl"
    onclose={() => (openBackendLogsId = null)}
  >
    {#if logsBackend}
      <div
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-bg-elevated px-3 py-2 text-xs"
      >
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <span
            class="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] {statusBadgeClass(
              logsBackend,
            )}"
          >
            {backendProcessLabel(logsBackend)}
          </span>
          {#if logsBackend.launchCommand}
            <span
              class="truncate font-mono text-[11px] text-fg-muted"
              title={logsBackend.launchCommand}
            >
              $ {logsBackend.launchCommand}
            </span>
          {:else if logsBackend.stopCommand}
            <span
              class="truncate font-mono text-[11px] text-fg-muted"
              title={logsBackend.stopCommand}
            >
              $ {logsBackend.stopCommand}
            </span>
          {/if}
        </div>
        <div class="flex shrink-0 items-center gap-1">
          {@render processControls(logsBackend, "hover:bg-bg")}
        </div>
      </div>
    {/if}

    <div
      data-sidebar-backend-logs
      class="rounded-md border border-line bg-bg-inset p-3 font-mono text-[11px] text-fg-muted"
    >
      {#if backendLogsQuery.isLoading}
        <p class="text-fg-subtle">Loading logs...</p>
      {:else if (backendLogsQuery.data?.lines ?? []).length === 0}
        <p class="text-fg-subtle">No process output yet.</p>
      {:else}
        <pre class="max-h-80 overflow-auto whitespace-pre-wrap break-all">{(
            backendLogsQuery.data?.lines ?? []
          ).join("\n")}</pre>
      {/if}
    </div>

    {#snippet footer()}
      <Button
        variant="ghost"
        outline
        size="sm"
        onclick={() => (openBackendLogsId = null)}
      >
        Close
      </Button>
    {/snippet}
  </Modal>
</div>

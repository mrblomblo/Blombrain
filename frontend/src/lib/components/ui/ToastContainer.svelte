<script lang="ts">
  import { flip } from "svelte/animate";
  import { fly } from "svelte/transition";
  import {
    AlertCircle,
    AlertTriangle,
    CheckCircle2,
    Info,
    X,
  } from "@lucide/svelte";
  import { toastStore, type ToastVariant } from "../../stores/toast.svelte";

  function variantClasses(variant: ToastVariant): string {
    switch (variant) {
      case "error":
        return "border-danger/50 text-danger";
      case "warning":
        return "border-warning/50 text-warning";
      case "success":
        return "border-success/50 text-success";
      case "info":
      default:
        return "border-line text-info";
    }
  }
</script>

{#if toastStore.items.length > 0}
  <div
    role="region"
    aria-label="Notifications"
    class="pointer-events-none fixed bottom-16 right-4 z-[90] flex w-auto max-w-[calc(100vw-2rem)] flex-col gap-2 sm:bottom-5 sm:right-5 sm:w-96"
  >
    {#each toastStore.items as item (item.id)}
      {@const isUrgent = item.variant === "error" || item.variant === "warning"}
      <div
        animate:flip={{ duration: 200 }}
        transition:fly={{ y: 12, duration: 180 }}
        role={isUrgent ? "alert" : "status"}
        aria-live={isUrgent ? "assertive" : "polite"}
        aria-atomic="true"
        onmouseenter={() => toastStore.pause(item.id)}
        onmouseleave={() => toastStore.resume(item.id)}
        onfocusin={() => toastStore.pause(item.id)}
        onfocusout={() => toastStore.resume(item.id)}
        class="pointer-events-auto flex items-start gap-2.5 rounded-xl border bg-bg-elevated px-3.5 py-2.5 shadow-lg {variantClasses(item.variant)}"
      >
        <span class="mt-0.5 shrink-0" aria-hidden="true">
          {#if item.variant === "error"}
            <AlertCircle size={16} />
          {:else if item.variant === "warning"}
            <AlertTriangle size={16} />
          {:else if item.variant === "success"}
            <CheckCircle2 size={16} />
          {:else}
            <Info size={16} />
          {/if}
        </span>

        <p class="min-w-0 flex-1 break-words text-xs leading-relaxed text-fg">
          {item.message}
        </p>

        <button
          type="button"
          onclick={() => toastStore.dismiss(item.id)}
          aria-label="Dismiss notification"
          class="flex min-h-6 min-w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-fg-muted transition-colors hover:bg-bg-hover hover:text-fg"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    {/each}
  </div>
{/if}

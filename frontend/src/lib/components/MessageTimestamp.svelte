<script lang="ts">
  import { onMount } from "svelte";
  import { clockStore } from "../stores/clock.svelte";
  import { formatMessageTimestamp } from "../utils/timeFormat";

  interface Props {
    timestamp?: number;
  }
  const { timestamp }: Props = $props();

  const formattedTime = $derived(formatMessageTimestamp(timestamp, clockStore.now));

  onMount(() => clockStore.retain());
</script>

{#if formattedTime}
  <span class="text-[11px] font-mono text-fg-subtle opacity-75">
    {formattedTime}
  </span>
{/if}

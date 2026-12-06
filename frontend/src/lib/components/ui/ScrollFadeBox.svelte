<script lang="ts">
  import type { Snippet } from "svelte";

  interface Props {
    children: Snippet;
    /** Background token matching the surface behind the scroll container */
    fadeTone?: "elevated" | "bg" | "inset";
    /** Optional height class for the top/bottom shadow gradient (default: h-6) */
    shadowHeightClass?: string;
    /** Classes applied to the outer relative wrapper */
    wrapperClass?: string;
    /** Classes applied to the scrollable container (including max-h-*) */
    scrollClass?: string;
    /** Classes applied to the inner content wrapper */
    contentClass?: string;
    /** Keep scrolled to bottom while streaming when user hasn't scrolled up */
    autoStickToBottom?: boolean;
    /** Reactive value that triggers re-check / stick-to-bottom when content changes */
    watchKey?: unknown;
    /** Optional data attribute value for testing / styling */
    dataAttr?: "thinking-body" | "work-activity-panel" | "tool-scroll-box";
  }

  const {
    children,
    fadeTone = "elevated",
    shadowHeightClass = "h-6",
    wrapperClass = "",
    scrollClass = "",
    contentClass = "",
    autoStickToBottom = false,
    watchKey = undefined,
    dataAttr = undefined,
  }: Props = $props();

  let scrollEl = $state<HTMLDivElement | null>(null);
  let contentEl = $state<HTMLDivElement | null>(null);
  let canScrollUp = $state(false);
  let canScrollDown = $state(false);
  let stickToBottom = $state(true);

  let topGradientClass = $derived(
    fadeTone === "bg"
      ? "bg-gradient-to-b from-bg via-bg/85 to-transparent"
      : fadeTone === "inset"
        ? "bg-gradient-to-b from-bg-inset via-bg-inset/85 to-transparent"
        : "bg-gradient-to-b from-bg-elevated via-bg-elevated/85 to-transparent",
  );

  let bottomGradientClass = $derived(
    fadeTone === "bg"
      ? "bg-gradient-to-t from-bg via-bg/85 to-transparent"
      : fadeTone === "inset"
        ? "bg-gradient-to-t from-bg-inset via-bg-inset/85 to-transparent"
        : "bg-gradient-to-t from-bg-elevated via-bg-elevated/85 to-transparent",
  );

  function updateScrollState() {
    if (!scrollEl) {
      canScrollUp = false;
      canScrollDown = false;
      return;
    }
    const { scrollTop, scrollHeight, clientHeight } = scrollEl;
    canScrollUp = scrollTop > 2;
    canScrollDown = scrollTop + clientHeight < scrollHeight - 2;
    stickToBottom = scrollHeight - scrollTop - clientHeight <= 28;
  }

  $effect(() => {
    const sEl = scrollEl;
    const cEl = contentEl;
    if (!sEl) return;

    updateScrollState();
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (autoStickToBottom && stickToBottom && scrollEl) {
              scrollEl.scrollTop = scrollEl.scrollHeight;
            }
            updateScrollState();
          })
        : null;
    if (ro) {
      ro.observe(sEl);
      if (cEl) ro.observe(cEl);
    }
    return () => {
      ro?.disconnect();
    };
  });

  $effect(() => {
    const _watch = watchKey;
    const _auto = autoStickToBottom;
    if (!scrollEl) return;
    requestAnimationFrame(() => {
      if (!scrollEl) return;
      if (_auto && stickToBottom) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
      }
      updateScrollState();
    });
  });
</script>

<div class="relative {wrapperClass}">
  <div
    bind:this={scrollEl}
    onscroll={updateScrollState}
    data-thinking-body={dataAttr === "thinking-body" ? "" : undefined}
    data-work-activity-panel={dataAttr === "work-activity-panel" ? "" : undefined}
    data-tool-scroll-box={dataAttr === "tool-scroll-box" ? "" : undefined}
    class="overflow-y-auto overscroll-contain {scrollClass}"
  >
    <div bind:this={contentEl} class={contentClass}>
      {@render children()}
    </div>
  </div>

  <!-- Top scroll shadow when content extends above -->
  <div
    aria-hidden="true"
    data-scroll-shadow="top"
    data-visible={canScrollUp ? "true" : "false"}
    class="pointer-events-none absolute inset-x-0 top-0 z-[5] {shadowHeightClass} {topGradientClass} transition-opacity duration-150 {canScrollUp
      ? 'opacity-100'
      : 'opacity-0'}"
  ></div>

  <!-- Bottom scroll shadow when content extends below -->
  <div
    aria-hidden="true"
    data-scroll-shadow="bottom"
    data-visible={canScrollDown ? "true" : "false"}
    class="pointer-events-none absolute inset-x-0 bottom-0 z-[15] {shadowHeightClass} {bottomGradientClass} transition-opacity duration-150 {canScrollDown
      ? 'opacity-100'
      : 'opacity-0'}"
  ></div>
</div>

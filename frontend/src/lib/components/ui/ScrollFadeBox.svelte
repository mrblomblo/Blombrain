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
    /** Changing to a new truthy value re-attaches stick-to-bottom and scrolls to bottom (e.g. pending approval) */
    forceScrollKey?: unknown;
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
    forceScrollKey = undefined,
    dataAttr = undefined,
  }: Props = $props();

  let scrollEl = $state<HTMLDivElement | null>(null);
  let contentEl = $state<HTMLDivElement | null>(null);
  let canScrollUp = $state(false);
  let canScrollDown = $state(false);
  let stickToBottom = $state(true);

  let lastScrollTop = 0;
  let isProgrammaticScroll = false;
  let isUserInteracting = false;
  let userInteractTimer: ReturnType<typeof setTimeout> | null = null;
  let touchStartY = 0;
  let lastForceScrollKey: unknown = undefined;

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

  function markUserInteraction() {
    isUserInteracting = true;
    if (userInteractTimer) clearTimeout(userInteractTimer);
    userInteractTimer = setTimeout(() => {
      isUserInteracting = false;
    }, 350);
  }

  function updateFadeShadows() {
    if (!scrollEl) {
      canScrollUp = false;
      canScrollDown = false;
      return;
    }
    const { scrollTop, scrollHeight, clientHeight } = scrollEl;
    canScrollUp = scrollTop > 2;
    canScrollDown = scrollTop + clientHeight < scrollHeight - 2;
  }

  function scrollToBottomNow() {
    if (!scrollEl) return;
    isProgrammaticScroll = true;
    scrollEl.scrollTop = scrollEl.scrollHeight;
    lastScrollTop = scrollEl.scrollTop;
    updateFadeShadows();
    requestAnimationFrame(() => {
      isProgrammaticScroll = false;
    });
  }

  function handleWheel(e: WheelEvent) {
    markUserInteraction();
    if (e.deltaY < 0 && scrollEl) {
      const dist = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
      if (dist > 12 || scrollEl.scrollTop > 0) {
        stickToBottom = false;
      }
    }
  }

  function handleTouchStart(e: TouchEvent) {
    markUserInteraction();
    if (e.touches.length > 0) {
      touchStartY = e.touches[0].clientY;
    }
  }

  function handleTouchMove(e: TouchEvent) {
    markUserInteraction();
    if (e.touches.length > 0 && e.touches[0].clientY - touchStartY > 6) {
      stickToBottom = false;
    }
  }

  function handlePointerDown() {
    // Handles dragging the scrollbar thumb directly
    markUserInteraction();
  }

  function handleScroll() {
    if (!scrollEl) return;
    const { scrollTop, scrollHeight, clientHeight } = scrollEl;
    const distFromBottom = scrollHeight - scrollTop - clientHeight;
    const scrolledUpward = scrollTop < lastScrollTop - 2;

    if (!isProgrammaticScroll) {
      if (distFromBottom <= 32) {
        // User scrolled back down to the bottom -> re-attach auto-scroll
        stickToBottom = true;
      } else if (scrolledUpward && isUserInteracting) {
        // Only detach when the user genuinely scrolled upward, never merely because content grew
        stickToBottom = false;
      }
    }

    lastScrollTop = scrollTop;
    updateFadeShadows();
  }

  // Keep scrolled to bottom on content size or DOM mutations while autoStickToBottom && stickToBottom
  $effect(() => {
    const sEl = scrollEl;
    const cEl = contentEl;
    if (!sEl) return;

    const syncOnGrowth = () => {
      if (autoStickToBottom && stickToBottom) {
        scrollToBottomNow();
      } else {
        updateFadeShadows();
      }
    };

    syncOnGrowth();

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            syncOnGrowth();
          })
        : null;
    if (ro) {
      ro.observe(sEl);
      if (cEl) ro.observe(cEl);
    }

    const mo =
      typeof MutationObserver !== "undefined" && cEl
        ? new MutationObserver(() => {
            requestAnimationFrame(syncOnGrowth);
          })
        : null;
    if (mo && cEl) {
      mo.observe(cEl, { childList: true, subtree: true, characterData: true });
    }

    sEl.addEventListener("wheel", handleWheel, { passive: true });
    sEl.addEventListener("touchstart", handleTouchStart, { passive: true });
    sEl.addEventListener("touchmove", handleTouchMove, { passive: true });
    sEl.addEventListener("pointerdown", handlePointerDown, { passive: true });

    return () => {
      ro?.disconnect();
      mo?.disconnect();
      sEl.removeEventListener("wheel", handleWheel);
      sEl.removeEventListener("touchstart", handleTouchStart);
      sEl.removeEventListener("touchmove", handleTouchMove);
      sEl.removeEventListener("pointerdown", handlePointerDown);
      if (userInteractTimer) clearTimeout(userInteractTimer);
    };
  });

  $effect(() => {
    const _watch = watchKey;
    const _auto = autoStickToBottom;
    if (!scrollEl) return;
    requestAnimationFrame(() => {
      if (!scrollEl) return;
      if (_auto && stickToBottom) {
        scrollToBottomNow();
      } else {
        updateFadeShadows();
      }
    });
  });

  // Force-scroll to bottom when a high-priority event arrives (e.g. pending approval prompt)
  $effect(() => {
    const key = forceScrollKey;
    const hasChanged = key !== lastForceScrollKey;
    lastForceScrollKey = key;
    if (!hasChanged || !key || !scrollEl) return;

    stickToBottom = true;
    scrollToBottomNow();
    const raf = requestAnimationFrame(() => scrollToBottomNow());
    const t = setTimeout(() => scrollToBottomNow(), 220);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t);
    };
  });
</script>

<div class="relative {wrapperClass}">
  <div
    bind:this={scrollEl}
    onscroll={handleScroll}
    data-thinking-body={dataAttr === "thinking-body" ? "" : undefined}
    data-work-activity-panel={dataAttr === "work-activity-panel" ? "" : undefined}
    data-tool-scroll-box={dataAttr === "tool-scroll-box" ? "" : undefined}
    data-stick-to-bottom={stickToBottom ? "true" : "false"}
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

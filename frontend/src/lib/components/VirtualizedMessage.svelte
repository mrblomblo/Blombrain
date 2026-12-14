<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import type { Snippet } from "svelte";
  import { shouldUnmountVirtualizedMessage } from "../utils/virtualizedMessage";

  interface Props {
    children: Snippet;
    keepMounted?: boolean;
  }
  const { children, keepMounted = false }: Props = $props();

  let el: HTMLDivElement;
  let isVisible = $state(true);
  let isRendered = $state(true);
  let isIntersecting = $state(true);
  let height = $state(0);
  let observer: IntersectionObserver | null = null;
  let rafId: number | null = null;

  function cancelPendingRaf() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  $effect(() => {
    if (keepMounted && (!isVisible || !isRendered)) {
      cancelPendingRaf();
      isVisible = true;
      isRendered = true;
    }
    if (shouldUnmountVirtualizedMessage(keepMounted, isIntersecting)) {
      cancelPendingRaf();
      isVisible = false;
      isRendered = false;
    }
  });

  function findScrollContainer(start: HTMLElement): HTMLElement {
    let p: HTMLElement | null = start.parentElement;
    while (p && p !== document.documentElement) {
      const { overflowY } = window.getComputedStyle(p);
      if (overflowY === "auto" || overflowY === "scroll") return p;
      p = p.parentElement;
    }
    return document.documentElement;
  }

  onMount(() => {
    if (!el) return;
    const root = findScrollContainer(el);

    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          isIntersecting = entry.isIntersecting;
          if (entry.isIntersecting) {
            if (!isVisible) {
              isVisible = true;
              cancelPendingRaf();
              rafId = requestAnimationFrame(() => {
                rafId = null;
                if (isVisible) {
                  isRendered = true;
                }
              });
            }
          } else {
            if (el) {
              height = el.getBoundingClientRect().height;
            }
            if (isVisible && !keepMounted) {
              cancelPendingRaf();
              isVisible = false;
              isRendered = false;
            }
          }
        }
      },
      {
        root: root === document.documentElement ? null : root,
        rootMargin: "1000px 0px",
      },
    );

    observer.observe(el);
    return () => {
      cancelPendingRaf();
      observer?.disconnect();
    };
  });

  onDestroy(() => {
    cancelPendingRaf();
    observer?.disconnect();
  });
</script>

<div
  bind:this={el}
  style="height: {isRendered ? 'auto' : height + 'px'}; overflow: {isRendered
    ? 'visible'
    : 'hidden'};"
>
  {#if isVisible}
    {@render children()}
  {/if}
</div>

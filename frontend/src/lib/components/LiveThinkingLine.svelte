<script lang="ts">
  import { onDestroy } from "svelte";
  import { extractLiveThinkingPreview } from "../utils/segmentParser";

  interface Props {
    content: string;
  }

  const { content }: Props = $props();

  // Strictly monotonic pixel-cursor glide speeds (px/sec)
  const BASE_PX_PER_SEC = 185;
  const MAX_PX_PER_SEC = 360;
  const MAX_RENDERED_CHARS = 1100;
  const MAX_UNREAD_TAIL_CHARS = 1800;

  let outerEl = $state<HTMLSpanElement | null>(null);
  let innerEl = $state<HTMLSpanElement | null>(null);

  let renderedText = $state("");
  let revealPx = $state(0);
  let outerWidth = $state(0);
  let hasTrailingBacklog = $state(false);

  let scrollOffset = $derived(
    outerWidth > 0 ? Math.max(0, revealPx - outerWidth) : 0,
  );
  let clipWidthPx = $derived(
    outerWidth > 0 ? Math.min(outerWidth, Math.max(0, revealPx)) : 0,
  );
  let hasLeftFade = $derived(scrollOffset > 2);
  let hasRightFade = $derived(hasTrailingBacklog && clipWidthPx > 28);

  let fullNormalized = "";
  let renderedStartOffset = 0;
  let initialized = false;
  let rafId: number | null = null;
  let lastFrameMs = 0;
  let reducedMotionTimer: ReturnType<typeof setTimeout> | null = null;
  let lastReducedUpdateMs = 0;

  function prefersReducedMotion(): boolean {
    if (typeof window === "undefined" || !window.matchMedia) return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function normalizeContinuousStream(raw: string): string {
    if (!raw) return "";
    const cleaned = raw.replace(
      /<artifact-card\s+[^>]*?filename="([^"]*)"[^>]*?>\s*<\/artifact-card>/gi,
      "[artifact: $1]",
    );
    const lines = cleaned.split(/\r?\n/);
    const parts: string[] = [];
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (/^`{3,}/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed)) continue;
      const norm = trimmed
        .replace(/^#{1,6}\s+/, "")
        .replace(/^>\s*/, "")
        .replace(/^[-*+]\s+/, "")
        .replace(/^\d+\.\s+/, "")
        .replace(/\*\*|__|`/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (norm) parts.push(norm);
    }
    return parts.join(" · ");
  }

  function stopLoop() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    lastFrameMs = 0;
  }

  /**
   * Measure the exact sub-pixel width of a prefix in the rendered text node using DOM Range
   * so trimming off-screen left text produces a 0.00px visual shift.
   */
  function measurePrefixWidth(charCount: number): number {
    if (!innerEl || charCount <= 0) return 0;
    const textNode = innerEl.firstChild;
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return 0;
    const len = textNode.textContent?.length ?? 0;
    if (charCount > len) return 0;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, charCount);
    const width = range.getBoundingClientRect().width;
    range.detach?.();
    return Number.isFinite(width) && width > 0 ? width : 0;
  }

  function trimOffscreenPrefix() {
    if (!outerEl || !innerEl) return;
    if (renderedText.length <= MAX_RENDERED_CHARS) return;

    const currentScroll = Math.max(0, revealPx - outerEl.clientWidth);
    if (currentScroll < 220) return;

    const targetTrimChars = Math.floor(renderedText.length * 0.35);
    const nextSpace = renderedText.indexOf(" ", targetTrimChars);
    const trimIdx =
      nextSpace !== -1 && nextSpace < targetTrimChars + 24 ? nextSpace + 1 : targetTrimChars;
    if (trimIdx <= 0 || trimIdx >= renderedText.length - 80) return;

    const removedPx = measurePrefixWidth(trimIdx);
    // Only trim text that is strictly off-screen to the left so visible pixels never shift
    if (removedPx <= 0 || removedPx >= currentScroll - 32) return;

    renderedStartOffset += trimIdx;
    renderedText = renderedText.slice(trimIdx);
    revealPx = Math.max(outerEl.clientWidth, revealPx - removedPx);
  }

  function startLoop() {
    if (rafId !== null || typeof requestAnimationFrame === "undefined") return;
    lastFrameMs = performance.now();

    const tick = (now: number) => {
      const dtSec = Math.min(0.05, Math.max(0.001, (now - lastFrameMs) / 1000));
      lastFrameMs = now;

      if (!outerEl || !innerEl) {
        rafId = null;
        return;
      }

      const w = outerEl.clientWidth;
      if (w > 0 && w !== outerWidth) {
        outerWidth = w;
      }

      const targetPx = innerEl.scrollWidth;
      const backlogPx = targetPx - revealPx;

      if (backlogPx > 0.35) {
        // Speed-limited velocity with gentle bounded acceleration and smooth landing ease-out
        const accelFactor =
          backlogPx > 500
            ? MAX_PX_PER_SEC
            : backlogPx > 180
              ? BASE_PX_PER_SEC + ((backlogPx - 180) / 320) * (MAX_PX_PER_SEC - BASE_PX_PER_SEC)
              : BASE_PX_PER_SEC;
        const speed =
          backlogPx < 42
            ? Math.min(accelFactor, Math.max(48, backlogPx * 5.2))
            : accelFactor;

        // Strictly monotonic advance: never overshoots targetPx and never rebounds backward
        revealPx = Math.min(targetPx, revealPx + speed * dtSec);
        hasTrailingBacklog = targetPx - revealPx > 2;

        trimOffscreenPrefix();
        rafId = requestAnimationFrame(tick);
      } else {
        if (targetPx > revealPx) {
          revealPx = targetPx;
        }
        hasTrailingBacklog = false;
        trimOffscreenPrefix();
        rafId = null;
      }
    };

    rafId = requestAnimationFrame(tick);
  }

  $effect(() => {
    const raw = content || "";
    const normalized = normalizeContinuousStream(raw);

    if (!normalized) {
      stopLoop();
      fullNormalized = "";
      renderedStartOffset = 0;
      renderedText = "";
      revealPx = 0;
      hasTrailingBacklog = false;
      initialized = false;
      return;
    }

    if (prefersReducedMotion()) {
      stopLoop();
      const applyReduced = () => {
        lastReducedUpdateMs = Date.now();
        renderedText = extractLiveThinkingPreview(raw, 220);
        hasTrailingBacklog = false;
        requestAnimationFrame(() => {
          if (outerEl && innerEl) {
            outerWidth = outerEl.clientWidth;
            revealPx = innerEl.scrollWidth;
          }
        });
      };
      const elapsed = Date.now() - lastReducedUpdateMs;
      if (elapsed >= 320 || !renderedText) {
        applyReduced();
      } else {
        if (reducedMotionTimer) clearTimeout(reducedMotionTimer);
        reducedMotionTimer = setTimeout(applyReduced, 320 - elapsed);
      }
      return;
    }

    const prevFull = fullNormalized;
    fullNormalized = normalized;

    // First mount or non-append reset (e.g. collapsed mid-thought):
    // seed near the live tail so the user immediately sees current thinking gliding smoothly forward.
    if (!initialized || !prevFull || !normalized.startsWith(prevFull.slice(0, Math.min(prevFull.length, 40)))) {
      initialized = true;
      const seedChars = Math.min(normalized.length, 260);
      const startAt = Math.max(0, normalized.length - seedChars);
      const nextSpace = startAt > 0 ? normalized.indexOf(" ", startAt) : -1;
      const cleanStart =
        nextSpace !== -1 && nextSpace < startAt + 20 ? nextSpace + 1 : startAt;

      renderedStartOffset = cleanStart;
      renderedText = normalized.slice(cleanStart);
      requestAnimationFrame(() => {
        if (outerEl && innerEl) {
          outerWidth = outerEl.clientWidth;
          const totalW = innerEl.scrollWidth;
          // Start slightly behind the very end (up to 140px) so initial collapse smoothly glides into the live edge
          revealPx = Math.max(0, totalW - Math.min(140, totalW * 0.45));
          startLoop();
        }
      });
      return;
    }

    // Normal streaming append: extend renderedText in-place (strictly at the far right, never shifting visible pixels)
    const nextRendered = normalized.slice(renderedStartOffset);
    if (nextRendered.length > MAX_UNREAD_TAIL_CHARS && outerEl && innerEl) {
      // Only skip far-behind backlog if model outpaced reading by thousands of chars
      const skipStart = Math.max(renderedStartOffset, normalized.length - 500);
      const nextSpace = normalized.indexOf(" ", skipStart);
      const cleanSkip =
        nextSpace !== -1 && nextSpace < skipStart + 24 ? nextSpace + 1 : skipStart;
      renderedStartOffset = cleanSkip;
      renderedText = normalized.slice(cleanSkip);
      requestAnimationFrame(() => {
        if (outerEl && innerEl) {
          outerWidth = outerEl.clientWidth;
          revealPx = Math.max(0, innerEl.scrollWidth - 180);
          startLoop();
        }
      });
      return;
    }

    renderedText = nextRendered;
    startLoop();
  });

  onDestroy(() => {
    stopLoop();
    if (reducedMotionTimer) clearTimeout(reducedMotionTimer);
  });
</script>

<span
  bind:this={outerEl}
  bind:clientWidth={outerWidth}
  data-live-thinking-preview
  title={extractLiveThinkingPreview(content, 220)}
  class="live-thinking-outer relative block min-w-0 flex-1 overflow-hidden text-left text-[11px] font-normal text-fg-subtle {hasLeftFade
    ? 'has-left-fade'
    : ''} {hasRightFade ? 'has-right-fade' : ''}"
>
  <span
    class="block overflow-hidden align-top"
    style="width: {clipWidthPx.toFixed(2)}px;"
  >
    <span
      bind:this={innerEl}
      data-live-thinking-track
      class="inline-block whitespace-nowrap will-change-transform"
      style="transform: translate3d({-scrollOffset.toFixed(2)}px, 0, 0);"
    >
      {renderedText}
    </span>
  </span>
</span>

<style>
  .live-thinking-outer.has-left-fade {
    -webkit-mask-image: linear-gradient(to right, transparent 0px, black 26px, black 100%);
    mask-image: linear-gradient(to right, transparent 0px, black 26px, black 100%);
  }

  .live-thinking-outer.has-right-fade {
    -webkit-mask-image: linear-gradient(to right, black 0%, black calc(100% - 16px), transparent 100%);
    mask-image: linear-gradient(to right, black 0%, black calc(100% - 16px), transparent 100%);
  }

  .live-thinking-outer.has-left-fade.has-right-fade {
    -webkit-mask-image: linear-gradient(
      to right,
      transparent 0px,
      black 26px,
      black calc(100% - 16px),
      transparent 100%
    );
    mask-image: linear-gradient(
      to right,
      transparent 0px,
      black 26px,
      black calc(100% - 16px),
      transparent 100%
    );
  }
</style>

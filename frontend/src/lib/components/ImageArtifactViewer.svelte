<script lang="ts">
  import {
    Hand,
    MessageSquarePlus,
    ZoomIn,
    ZoomOut,
    Send,
    Trash2,
    X,
    Check,
    Pencil,
    ChevronUp,
    CornerDownRight,
  } from "@lucide/svelte";
  import { slide } from "svelte/transition";
  import {
    imageCommentsStore,
    type ImageRegionComment,
  } from "../stores/imageComments.svelte";
  import { chatStore } from "../stores/chat.svelte";
  import { artifactStore } from "../stores/artifact.svelte";
  import { workspaceRawUrl } from "../api";
  import { detectClientMediaFile } from "../utils/mediaTypes";

  interface Props {
    src: string;
    imageKey: string;
    filename: string;
    title: string;
    mimeType?: string | null;
  }

  const { src, imageKey, filename, title, mimeType = null }: Props = $props();

  const MIN_SCALE = 0.1;
  const MAX_SCALE = 16;

  let viewportEl = $state<HTMLDivElement | null>(null);
  let imgEl = $state<HTMLImageElement | null>(null);
  let viewportWidth = $state(0);
  let viewportHeight = $state(0);

  let naturalWidth = $state(0);
  let naturalHeight = $state(0);
  let mediaLoadError = $state<string | null>(null);

  let scale = $state(1);
  let panX = $state(0);
  let panY = $state(0);
  let hasFittedCurrentSrc = $state(false);
  let lastLoadedSrc = $state("");

  let toolMode = $state<"pan" | "comment">("pan");
  let isSpaceHeld = $state(false);

  // Panning gesture state
  let isPanning = $state(false);
  let panPointerId: number | null = null;
  let panStartClientX = 0;
  let panStartClientY = 0;
  let panOriginX = 0;
  let panOriginY = 0;

  // Two-finger touch pinch-to-zoom state
  const activePointers = new Map<number, { x: number; y: number }>();
  let isPinching = $state(false);
  let prevPinchDist = 0;
  let prevPinchMidX = 0;
  let prevPinchMidY = 0;

  // Region selection drag state (in image pixel coordinates)
  interface PixelRect {
    x: number;
    y: number;
    w: number;
    h: number;
    isPoint: boolean;
  }
  let isSelecting = $state(false);
  let selectPointerId: number | null = null;
  let selectAnchorImgX = 0;
  let selectAnchorImgY = 0;
  let selectStartClientX = 0;
  let selectStartClientY = 0;
  let liveSelection = $state<PixelRect | null>(null);

  // Draft composer for a newly selected region
  let draftRegion = $state<PixelRect | null>(null);
  let draftText = $state("");
  let draftTextareaEl = $state<HTMLTextAreaElement | null>(null);

  // Viewing/editing an existing pinned comment
  let activeCommentId = $state<string | null>(null);
  let pendingFocusCommentId = $state<string | null>(null);
  let editingCommentId = $state<string | null>(null);
  let editingCommentDraft = $state("");

  // Collapsible multi-image review drawer at bottom
  let reviewDrawerOpen = $state(false);

  let conversationKey = $derived(chatStore.activeConversationId ?? "__unsaved__");
  let allConversationComments = $derived(
    imageCommentsStore.forConversation(conversationKey),
  );
  let currentImageComments = $derived(
    imageCommentsStore.forImage(conversationKey, imageKey),
  );
  let uniqueCommentedImagesCount = $derived(
    new Set(allConversationComments.map((c) => c.imageKey)).size,
  );
  let activeComment = $derived(
    activeCommentId
      ? currentImageComments.find((c) => c.id === activeCommentId) ?? null
      : null,
  );

  let effectivePanMode = $derived(toolMode === "pan" || isSpaceHeld);
  let zoomPercent = $derived(Math.round(scale * 100));

  function clamp(val: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, val));
  }

  function computeFitScale(): number {
    if (!naturalWidth || !naturalHeight || !viewportWidth || !viewportHeight) return 1;
    const pad = 32;
    const availW = Math.max(40, viewportWidth - pad);
    const availH = Math.max(40, viewportHeight - pad);
    const rawFit = Math.min(availW / naturalWidth, availH / naturalHeight);
    return clamp(rawFit, MIN_SCALE, 4);
  }

  function centerAtScale(nextScale: number) {
    const clamped = clamp(nextScale, MIN_SCALE, MAX_SCALE);
    scale = clamped;
    if (viewportWidth && viewportHeight && naturalWidth && naturalHeight) {
      panX = (viewportWidth - naturalWidth * clamped) / 2;
      panY = (viewportHeight - naturalHeight * clamped) / 2;
    } else {
      panX = 0;
      panY = 0;
    }
  }

  function fitToView() {
    centerAtScale(computeFitScale());
  }

  function zoomTo(nextScale: number, anchorClientX?: number, anchorClientY?: number) {
    const clamped = clamp(nextScale, MIN_SCALE, MAX_SCALE);
    if (!viewportEl) {
      scale = clamped;
      return;
    }
    const rect = viewportEl.getBoundingClientRect();
    const vx =
      anchorClientX !== undefined ? anchorClientX - rect.left : rect.width / 2;
    const vy =
      anchorClientY !== undefined ? anchorClientY - rect.top : rect.height / 2;

    const imgX = (vx - panX) / scale;
    const imgY = (vy - panY) / scale;
    panX = vx - imgX * clamped;
    panY = vy - imgY * clamped;
    scale = clamped;
  }

  function zoomStep(direction: 1 | -1) {
    const factor = direction > 0 ? 1.35 : 1 / 1.35;
    zoomTo(scale * factor);
  }

  function clientToImageCoords(clientX: number, clientY: number): { x: number; y: number } {
    if (!viewportEl) return { x: 0, y: 0 };
    const rect = viewportEl.getBoundingClientRect();
    const vx = clientX - rect.left;
    const vy = clientY - rect.top;
    return {
      x: clamp((vx - panX) / scale, 0, naturalWidth),
      y: clamp((vy - panY) / scale, 0, naturalHeight),
    };
  }

  // Reset image load state when src changes
  $effect(() => {
    const currentSrc = src;
    if (currentSrc !== lastLoadedSrc) {
      lastLoadedSrc = currentSrc;
      naturalWidth = 0;
      naturalHeight = 0;
      mediaLoadError = null;
      hasFittedCurrentSrc = false;
      draftRegion = null;
      draftText = "";
      activeCommentId = null;
      editingCommentId = null;
      liveSelection = null;
      activePointers.clear();
      isPinching = false;
      isPanning = false;
      panPointerId = null;
      isSelecting = false;
      selectPointerId = null;
    }
  });

  // Sync natural dimensions if the browser already had this image cached
  $effect(() => {
    const _src = src;
    const el = imgEl;
    if (el && el.complete && el.naturalWidth > 0 && naturalWidth === 0) {
      naturalWidth = el.naturalWidth;
      naturalHeight = el.naturalHeight;
    }
  });

  // Fit image automatically as soon as both natural dimensions and viewport size are known
  $effect(() => {
    if (!hasFittedCurrentSrc && naturalWidth > 0 && naturalHeight > 0 && viewportWidth > 0 && viewportHeight > 0) {
      fitToView();
      hasFittedCurrentSrc = true;
      if (pendingFocusCommentId) {
        const targetComment = currentImageComments.find((c) => c.id === pendingFocusCommentId);
        pendingFocusCommentId = null;
        if (targetComment) {
          focusRegionInViewport(targetComment);
        }
      }
    }
  });

  $effect(() => {
    if (draftRegion && draftTextareaEl) {
      requestAnimationFrame(() => draftTextareaEl?.focus());
    }
  });

  // Attach non-passive wheel listener so scroll-to-zoom smoothly prevents page scroll
  $effect(() => {
    const el = viewportEl;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      if (!naturalWidth || !naturalHeight) return;
      e.preventDefault();
      // Normalize deltaMode (lines/pages -> pixels)
      const deltaY =
        e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY;
      const factor = Math.exp(-deltaY * 0.0022);
      zoomTo(scale * factor, e.clientX, e.clientY);
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  });

  // Space-to-pan modifier and H/C shortcuts when not typing in a text field
  $effect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const typing = tag === "input" || tag === "textarea" || Boolean(target?.isContentEditable);
      if (typing) return;
      if (e.code === "Space" && viewportEl && viewportEl.matches(":hover")) {
        e.preventDefault();
        isSpaceHeld = true;
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        isSpaceHeld = false;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  });

  function getTwoPointerMetrics() {
    const pts = Array.from(activePointers.values());
    const p1 = pts[0];
    const p2 = pts[1];
    return {
      dist: Math.hypot(p2.x - p1.x, p2.y - p1.y),
      midX: (p1.x + p2.x) / 2,
      midY: (p1.y + p2.y) / 2,
    };
  }

  function handlePointerDown(e: PointerEvent) {
    if (!viewportEl || !naturalWidth || !naturalHeight) return;
    // Ignore clicks on floating popovers or existing comment pins
    const target = e.target as HTMLElement | null;
    if (target?.closest("[data-comment-popover], [data-comment-pin]")) {
      return;
    }

    if (e.pointerType === "touch") {
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activePointers.size >= 2) {
        e.preventDefault();
        isPanning = false;
        panPointerId = null;
        isSelecting = false;
        selectPointerId = null;
        liveSelection = null;
        isPinching = true;
        const { dist, midX, midY } = getTwoPointerMetrics();
        prevPinchDist = dist;
        prevPinchMidX = midX;
        prevPinchMidY = midY;
        try {
          viewportEl.setPointerCapture(e.pointerId);
        } catch { }
        return;
      }
    }

    // Middle mouse button always pans; Shift+drag in Pan mode selects a region for commenting
    const shouldPan = e.button === 1 || (e.button === 0 && effectivePanMode && !e.shiftKey);
    const shouldSelect =
      e.button === 0 && ((toolMode === "comment" && !isSpaceHeld) || (toolMode === "pan" && e.shiftKey));

    if (shouldPan) {
      e.preventDefault();
      activeCommentId = null;
      isPanning = true;
      panPointerId = e.pointerId;
      panStartClientX = e.clientX;
      panStartClientY = e.clientY;
      panOriginX = panX;
      panOriginY = panY;
      try {
        viewportEl.setPointerCapture(e.pointerId);
      } catch { }
      return;
    }

    if (shouldSelect) {
      e.preventDefault();
      activeCommentId = null;
      draftRegion = null;
      draftText = "";
      const pt = clientToImageCoords(e.clientX, e.clientY);
      isSelecting = true;
      selectPointerId = e.pointerId;
      selectAnchorImgX = pt.x;
      selectAnchorImgY = pt.y;
      selectStartClientX = e.clientX;
      selectStartClientY = e.clientY;
      liveSelection = { x: pt.x, y: pt.y, w: 0, h: 0, isPoint: true };
      try {
        viewportEl.setPointerCapture(e.pointerId);
      } catch { }
    }
  }

  function handlePointerMove(e: PointerEvent) {
    if (activePointers.has(e.pointerId)) {
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (isPinching && activePointers.size >= 2) {
      const { dist, midX, midY } = getTwoPointerMetrics();
      panX += midX - prevPinchMidX;
      panY += midY - prevPinchMidY;
      if (prevPinchDist > 4 && dist > 4) {
        zoomTo(scale * (dist / prevPinchDist), midX, midY);
      }
      prevPinchDist = dist;
      prevPinchMidX = midX;
      prevPinchMidY = midY;
      return;
    }

    if (isPanning && e.pointerId === panPointerId) {
      panX = panOriginX + (e.clientX - panStartClientX);
      panY = panOriginY + (e.clientY - panStartClientY);
      return;
    }

    if (isSelecting && e.pointerId === selectPointerId) {
      const pt = clientToImageCoords(e.clientX, e.clientY);
      const distScreen = Math.hypot(
        e.clientX - selectStartClientX,
        e.clientY - selectStartClientY,
      );
      const x1 = Math.min(selectAnchorImgX, pt.x);
      const y1 = Math.min(selectAnchorImgY, pt.y);
      const x2 = Math.max(selectAnchorImgX, pt.x);
      const y2 = Math.max(selectAnchorImgY, pt.y);
      liveSelection = {
        x: x1,
        y: y1,
        w: x2 - x1,
        h: y2 - y1,
        isPoint: distScreen < 6,
      };
    }
  }

  function handlePointerUp(e: PointerEvent) {
    const hadPointer = activePointers.delete(e.pointerId);
    if (hadPointer) {
      try {
        viewportEl?.releasePointerCapture(e.pointerId);
      } catch { }
    }

    if (isPinching) {
      if (activePointers.size < 2) {
        isPinching = false;
        if (activePointers.size === 1 && effectivePanMode) {
          const [remId, remPos] = Array.from(activePointers.entries())[0];
          isPanning = true;
          panPointerId = remId;
          panStartClientX = remPos.x;
          panStartClientY = remPos.y;
          panOriginX = panX;
          panOriginY = panY;
        }
      }
      return;
    }

    if (isPanning && e.pointerId === panPointerId) {
      isPanning = false;
      panPointerId = null;
      try {
        viewportEl?.releasePointerCapture(e.pointerId);
      } catch { }
      return;
    }

    if (isSelecting && e.pointerId === selectPointerId) {
      isSelecting = false;
      selectPointerId = null;
      try {
        viewportEl?.releasePointerCapture(e.pointerId);
      } catch { }

      if (liveSelection) {
        draftRegion = { ...liveSelection };
        draftText = "";
      }
      liveSelection = null;
    }
  }

  function handleDoubleClick(e: MouseEvent) {
    const target = e.target as HTMLElement | null;
    if (target?.closest("[data-comment-popover], [data-comment-pin]")) return;
    if (!effectivePanMode) return;
    const fit = computeFitScale();
    if (Math.abs(scale - fit) < 0.05) {
      zoomTo(Math.max(fit * 2, 1), e.clientX, e.clientY);
    } else {
      fitToView();
    }
  }

  function commitDraftComment() {
    if (!draftRegion || !draftText.trim() || !naturalWidth || !naturalHeight) return;
    const pxX = Math.round(draftRegion.x);
    const pxY = Math.round(draftRegion.y);
    const pxW = draftRegion.isPoint ? 0 : Math.max(1, Math.round(draftRegion.w));
    const pxH = draftRegion.isPoint ? 0 : Math.max(1, Math.round(draftRegion.h));
    imageCommentsStore.addComment({
      conversationKey,
      imageKey,
      filename,
      title,
      naturalWidth,
      naturalHeight,
      x: clamp(draftRegion.x / naturalWidth, 0, 1),
      y: clamp(draftRegion.y / naturalHeight, 0, 1),
      w: draftRegion.isPoint ? 0 : clamp(draftRegion.w / naturalWidth, 0, 1),
      h: draftRegion.isPoint ? 0 : clamp(draftRegion.h / naturalHeight, 0, 1),
      pxX,
      pxY,
      pxW,
      pxH,
      isPoint: draftRegion.isPoint,
      text: draftText.trim(),
    });
    draftRegion = null;
    draftText = "";
  }

  function cancelDraftComment() {
    draftRegion = null;
    draftText = "";
  }

  function focusRegionInViewport(c: ImageRegionComment) {
    if (!naturalWidth || !naturalHeight || !viewportWidth || !viewportHeight) return;
    const centerX = (c.x + c.w / 2) * naturalWidth;
    const centerY = (c.y + c.h / 2) * naturalHeight;
    panX = viewportWidth / 2 - centerX * scale;
    panY = viewportHeight / 2 - centerY * scale;
    activeCommentId = c.id;
  }

  async function jumpToCommentImage(c: ImageRegionComment) {
    if (c.imageKey === imageKey) {
      focusRegionInViewport(c);
      return;
    }
    const target = artifactStore.conversationArtifacts.find((a) => a.id === c.imageKey);
    if (target) {
      pendingFocusCommentId = c.id;
      await artifactStore.loadArtifact(
        target.id,
        target.conversationId,
        target.filename,
        target.title,
        target.language,
      );
      return;
    }
    if (c.imageKey.startsWith("workspace:")) {
      const relPath = c.imageKey.slice("workspace:".length);
      const ext = relPath.split(".").pop()?.toLowerCase() || "";
      const media = detectClientMediaFile(relPath);
      const convId = chatStore.activeConversationId;
      const effectivePath = chatStore.effectiveWorkspacePath;
      if (media && (convId || effectivePath)) {
        pendingFocusCommentId = c.id;
        artifactStore.openArtifact(
          {
            id: c.imageKey,
            filename: relPath,
            conversationId: convId ?? undefined,
            code: "",
            language: ext,
            title: relPath,
            mediaKind: media.kind,
            mimeType: media.mimeType,
            rawUrl: workspaceRawUrl({
              conversationId: convId,
              workspacePath: effectivePath,
              relPath,
              rev: Date.now(),
            }),
          },
          false,
        );
      }
    }
  }

  async function handleSendAllComments() {
    const message = imageCommentsStore.buildMessage(conversationKey);
    if (!message.trim()) return;
    imageCommentsStore.clearConversation(conversationKey);
    reviewDrawerOpen = false;
    activeCommentId = null;
    draftRegion = null;
    if (chatStore.isStreaming || chatStore.activeEditingQueuedItem) {
      chatStore.enqueueMessage(message);
    } else {
      await chatStore.send(message);
    }
  }

  function handleInsertIntoChat() {
    const message = imageCommentsStore.buildMessage(conversationKey);
    if (!message.trim()) return;
    const current = chatStore.draftText.trim();
    chatStore.draftText = current ? `${current}\n\n${message}` : message;
    imageCommentsStore.clearConversation(conversationKey);
    reviewDrawerOpen = false;
    activeCommentId = null;
    draftRegion = null;
  }

  function computePopoverPos(region: PixelRect): { left: number; top: number } {
    const screenX = panX + (region.x + region.w / 2) * scale;
    const screenY = panY + (region.y + region.h) * scale + 12;
    const popoverW = 264;
    const popoverH = 140;
    return {
      left: clamp(screenX - popoverW / 2, 12, Math.max(12, viewportWidth - popoverW - 12)),
      top: clamp(screenY, 12, Math.max(12, viewportHeight - popoverH - 12)),
    };
  }
</script>

<div class="flex h-full w-full flex-col bg-bg" data-artifact-media-viewer="image">
  <!-- Top Viewer Toolbar -->
  <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-bg-inset/80 px-3 py-1.5 text-[11px] text-fg-muted shrink-0 select-none">
    <!-- Left: Pan / Comment Mode Switcher -->
    <div class="flex items-center gap-2">
      <div class="flex items-center rounded-md border border-line bg-bg p-0.5">
        <button
          type="button"
          data-image-tool="pan"
          onclick={() => {
            toolMode = "pan";
            draftRegion = null;
          }}
          title="Pan and zoom (drag to pan, scroll to zoom, Shift+drag to comment)"
          class="flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer {toolMode === 'pan'
            ? 'bg-bg-elevated text-fg shadow-xs'
            : 'text-fg-muted hover:text-fg'}"
        >
          <Hand size={12} />
          <span>Pan</span>
        </button>
        <button
          type="button"
          data-image-tool="comment"
          onclick={() => (toolMode = "comment")}
          title="Select a region or click a point on the image to add a review comment"
          class="flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer {toolMode === 'comment'
            ? 'bg-accent/15 text-accent shadow-xs'
            : 'text-fg-muted hover:text-fg'}"
        >
          <MessageSquarePlus size={12} />
          <span>Comment</span>
        </button>
      </div>

      {#if naturalWidth > 0 && naturalHeight > 0}
        <span class="hidden sm:inline font-mono text-[10px] text-fg-subtle">
          {naturalWidth} x {naturalHeight} px
        </span>
      {:else if mimeType}
        <span class="hidden sm:inline font-mono text-[10px] text-fg-subtle">
          {mimeType}
        </span>
      {/if}
    </div>

    <!-- Right: Zoom Controls -->
    <div class="flex items-center gap-1">
      <button
        type="button"
        data-image-zoom-fit
        onclick={fitToView}
        title="Fit image to panel"
        class="inline-flex min-h-7 items-center justify-center rounded px-2 py-0.5 text-[11px] font-medium text-fg-muted hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer"
      >
        Fit
      </button>
      <button
        type="button"
        data-image-zoom-100
        onclick={() => centerAtScale(1)}
        title="Actual size (100%)"
        class="inline-flex min-h-7 items-center justify-center rounded px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer {zoomPercent === 100
          ? 'bg-accent/15 text-accent'
          : 'text-fg-muted hover:bg-bg-hover hover:text-fg'}"
      >
        100%
      </button>
      <button
        type="button"
        data-image-zoom-out
        onclick={() => zoomStep(-1)}
        disabled={scale <= MIN_SCALE + 0.001}
        aria-label="Zoom out"
        title="Zoom out"
        class="flex h-7 w-7 items-center justify-center rounded text-fg-muted hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer disabled:opacity-35"
      >
        <ZoomOut size={13} />
      </button>
      <span
        data-image-zoom-percent
        class="font-mono text-[10px] tabular-nums text-fg min-w-10 text-center"
      >
        {zoomPercent}%
      </span>
      <button
        type="button"
        data-image-zoom-in
        onclick={() => zoomStep(1)}
        disabled={scale >= MAX_SCALE - 0.01}
        aria-label="Zoom in"
        title="Zoom in (up to 1600%)"
        class="flex h-7 w-7 items-center justify-center rounded text-fg-muted hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer disabled:opacity-35"
      >
        <ZoomIn size={13} />
      </button>
    </div>
  </div>

  <!-- Interactive Pan / Zoom / Annotation Viewport -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={viewportEl}
    bind:clientWidth={viewportWidth}
    bind:clientHeight={viewportHeight}
    data-image-viewport
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={handlePointerUp}
    onpointercancel={handlePointerUp}
    ondblclick={handleDoubleClick}
    class="relative flex-1 min-h-0 overflow-hidden bg-bg-inset/40 select-none touch-none {isPanning
      ? 'cursor-grabbing'
      : effectivePanMode
        ? 'cursor-grab'
        : 'cursor-crosshair'}"
  >
    {#if mediaLoadError}
      <div class="flex h-full w-full items-center justify-center p-4">
        <div class="rounded-lg border border-danger/40 bg-danger/10 px-4 py-3 text-xs text-danger">
          {mediaLoadError}
        </div>
      </div>
    {:else}
      <!-- Transformed Image + Image-Space Annotation Layer -->
      <div
        data-image-stage
        class="absolute left-0 top-0 origin-top-left will-change-transform"
        style="transform: translate3d({panX}px, {panY}px, 0) scale({scale}); width: {naturalWidth || 'auto'}px; height: {naturalHeight || 'auto'}px;"
      >
        <img
          bind:this={imgEl}
          {src}
          alt={title || filename || "Image artifact"}
          draggable="false"
          onload={(e) => {
            const img = e.currentTarget as HTMLImageElement;
            naturalWidth = img.naturalWidth;
            naturalHeight = img.naturalHeight;
            mediaLoadError = null;
          }}
          onerror={() => {
            mediaLoadError = "Failed to load image.";
          }}
          style={scale >= 3 ? "image-rendering: pixelated;" : undefined}
          class="block max-w-none shadow-lg pointer-events-none select-none"
        />

        {#if naturalWidth > 0 && naturalHeight > 0}
          <!-- Existing comments pinned on this image -->
          {#each currentImageComments as comment, idx (comment.id)}
            {@const rx = comment.x * naturalWidth}
            {@const ry = comment.y * naturalHeight}
            {@const rw = comment.w * naturalWidth}
            {@const rh = comment.h * naturalHeight}
            {@const isSelected = activeCommentId === comment.id}
            {#if !comment.isPoint && rw > 0 && rh > 0}
              <button
                type="button"
                data-comment-pin={comment.id}
                onclick={(e) => {
                  e.stopPropagation();
                  activeCommentId = activeCommentId === comment.id ? null : comment.id;
                  editingCommentId = null;
                }}
                aria-label="Image comment {idx + 1}: {comment.text}"
                style="left: {rx}px; top: {ry}px; width: {rw}px; height: {rh}px; border-width: {Math.max(1.5 / scale, 0.5)}px;"
                class="absolute rounded-[2px] border-accent transition-colors cursor-pointer {isSelected
                  ? 'bg-accent/25'
                  : 'bg-accent/12 hover:bg-accent/20'}"
              >
                <span
                  style="transform: scale({1 / scale}); transform-origin: top left;"
                  class="absolute -left-2 -top-2 flex h-5 w-5 items-center justify-center rounded-full bg-accent text-[10px] font-bold text-accent-fg shadow-md ring-2 ring-bg"
                >
                  {idx + 1}
                </span>
              </button>
            {:else}
              <button
                type="button"
                data-comment-pin={comment.id}
                onclick={(e) => {
                  e.stopPropagation();
                  activeCommentId = activeCommentId === comment.id ? null : comment.id;
                  editingCommentId = null;
                }}
                aria-label="Image comment {idx + 1}: {comment.text}"
                style="left: {rx}px; top: {ry}px; transform: translate(-50%, -50%) scale({1 / scale});"
                class="absolute flex h-6 w-6 items-center justify-center rounded-full bg-accent text-[11px] font-bold text-accent-fg shadow-md ring-2 transition-transform cursor-pointer {isSelected
                  ? 'ring-fg scale-110'
                  : 'ring-bg hover:scale-105'}"
              >
                {idx + 1}
              </button>
            {/if}
          {/each}

          <!-- Live drag selection box -->
          {#if liveSelection}
            {#if !liveSelection.isPoint}
              <div
                style="left: {liveSelection.x}px; top: {liveSelection.y}px; width: {liveSelection.w}px; height: {liveSelection.h}px; border-width: {Math.max(1.5 / scale, 0.5)}px;"
                class="pointer-events-none absolute border-dashed border-accent bg-accent/20"
              ></div>
            {:else}
              <div
                style="left: {liveSelection.x}px; top: {liveSelection.y}px; transform: translate(-50%, -50%) scale({1 / scale});"
                class="pointer-events-none absolute h-5 w-5 rounded-full border-2 border-accent bg-accent/30"
              ></div>
            {/if}
          {/if}

          <!-- Active draft selection box awaiting text -->
          {#if draftRegion}
            {#if !draftRegion.isPoint}
              <div
                style="left: {draftRegion.x}px; top: {draftRegion.y}px; width: {draftRegion.w}px; height: {draftRegion.h}px; border-width: {Math.max(2 / scale, 0.75)}px;"
                class="pointer-events-none absolute border-accent bg-accent/20"
              ></div>
            {:else}
              <div
                style="left: {draftRegion.x}px; top: {draftRegion.y}px; transform: translate(-50%, -50%) scale({1 / scale});"
                class="pointer-events-none absolute h-6 w-6 rounded-full border-2 border-accent bg-accent/30"
              ></div>
            {/if}
          {/if}
        {/if}
      </div>

      <!-- Anchored Popover: Add New Region Comment -->
      {#if draftRegion}
        {@const pos = computePopoverPos(draftRegion)}
        <div
          data-comment-popover="draft"
          style="left: {pos.left}px; top: {pos.top}px;"
          class="absolute z-30 w-66 rounded-xl border border-accent/50 bg-bg-elevated p-2.5 shadow-2xl space-y-2 text-xs"
        >
          <div class="flex items-center justify-between gap-2 text-[10px] text-fg-subtle">
            <span class="font-mono">
              {#if draftRegion.isPoint}
                Point ({Math.round(draftRegion.x)}, {Math.round(draftRegion.y)})
              {:else}
                Region {Math.round(draftRegion.w)}x{Math.round(draftRegion.h)} at ({Math.round(draftRegion.x)}, {Math.round(draftRegion.y)})
              {/if}
            </span>
            <button
              type="button"
              onclick={cancelDraftComment}
              aria-label="Cancel comment"
              class="rounded p-0.5 text-fg-subtle hover:text-fg cursor-pointer"
            >
              <X size={12} />
            </button>
          </div>
          <textarea
            bind:this={draftTextareaEl}
            bind:value={draftText}
            rows={2}
            placeholder="Add comment about this area..."
            aria-label="Image region comment"
            onkeydown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                cancelDraftComment();
              } else if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                commitDraftComment();
              }
            }}
            class="w-full resize-none rounded-md border border-line bg-bg px-2 py-1.5 text-xs text-fg placeholder:text-fg-subtle focus:border-accent focus:outline-none"
          ></textarea>
          <div class="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onclick={cancelDraftComment}
              class="rounded-md px-2 py-1 text-[11px] text-fg-muted hover:bg-bg-hover hover:text-fg cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              data-add-image-comment
              onclick={commitDraftComment}
              disabled={!draftText.trim()}
              class="rounded-md bg-accent px-2.5 py-1 text-[11px] font-semibold text-accent-fg hover:opacity-90 cursor-pointer disabled:opacity-40"
            >
              Add Comment
            </button>
          </div>
        </div>
      {/if}

      <!-- Anchored Popover: Inspect / Edit Selected Existing Comment -->
      {#if activeComment && !draftRegion}
        {@const pos = computePopoverPos({
          x: activeComment.x * naturalWidth,
          y: activeComment.y * naturalHeight,
          w: activeComment.w * naturalWidth,
          h: activeComment.h * naturalHeight,
          isPoint: activeComment.isPoint,
        })}
        <div
          data-comment-popover="view"
          style="left: {pos.left}px; top: {pos.top}px;"
          class="absolute z-30 w-66 rounded-xl border border-line bg-bg-elevated p-2.5 shadow-2xl space-y-2 text-xs"
        >
          <div class="flex items-center justify-between gap-2 text-[10px] text-fg-subtle">
            <span class="font-mono">
              {#if activeComment.isPoint}
                Point ({activeComment.pxX}, {activeComment.pxY})
              {:else}
                Region ({activeComment.pxX}, {activeComment.pxY}, {activeComment.pxW}x{activeComment.pxH})
              {/if}
            </span>
            <div class="flex items-center gap-0.5">
              {#if editingCommentId !== activeComment.id}
                <button
                  type="button"
                  onclick={() => {
                    editingCommentId = activeComment.id;
                    editingCommentDraft = activeComment.text;
                  }}
                  aria-label="Edit comment"
                  title="Edit comment"
                  class="rounded p-0.5 text-fg-subtle hover:text-fg cursor-pointer"
                >
                  <Pencil size={11} />
                </button>
              {/if}
              <button
                type="button"
                onclick={() => {
                  imageCommentsStore.removeComment(activeComment.id);
                  activeCommentId = null;
                }}
                aria-label="Delete comment"
                title="Delete comment"
                class="rounded p-0.5 text-fg-subtle hover:text-danger cursor-pointer"
              >
                <Trash2 size={11} />
              </button>
              <button
                type="button"
                onclick={() => {
                  activeCommentId = null;
                  editingCommentId = null;
                }}
                aria-label="Close comment"
                class="rounded p-0.5 text-fg-subtle hover:text-fg cursor-pointer"
              >
                <X size={12} />
              </button>
            </div>
          </div>

          {#if editingCommentId === activeComment.id}
            <textarea
              bind:value={editingCommentDraft}
              rows={2}
              onkeydown={(e) => {
                if (e.key === "Escape") {
                  editingCommentId = null;
                } else if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  imageCommentsStore.updateComment(activeComment.id, editingCommentDraft);
                  editingCommentId = null;
                }
              }}
              class="w-full resize-none rounded-md border border-accent bg-bg px-2 py-1.5 text-xs text-fg focus:outline-none"
            ></textarea>
            <div class="flex justify-end gap-1.5">
              <button
                type="button"
                onclick={() => (editingCommentId = null)}
                class="rounded px-2 py-0.5 text-[11px] text-fg-muted hover:text-fg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onclick={() => {
                  imageCommentsStore.updateComment(activeComment.id, editingCommentDraft);
                  editingCommentId = null;
                }}
                class="inline-flex items-center gap-1 rounded bg-accent px-2 py-0.5 text-[11px] font-semibold text-accent-fg cursor-pointer"
              >
                <Check size={11} />
                <span>Save</span>
              </button>
            </div>
          {:else}
            <p class="whitespace-pre-wrap break-words text-fg leading-snug">
              {activeComment.text}
            </p>
          {/if}
        </div>
      {/if}

      <!-- Subtle hint chip when Comment mode is active and no comments exist yet -->
      {#if toolMode === "comment" && !draftRegion && !isSelecting && currentImageComments.length === 0}
        <div class="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-line bg-bg-elevated/90 px-3 py-1 text-[11px] text-fg-muted shadow-md backdrop-blur-xs">
          Drag to select a region or click to pin a comment
        </div>
      {/if}
    {/if}
  </div>

  <!-- Batched Multi-Image Comments Review Bar -->
  {#if allConversationComments.length > 0}
    <div
      data-image-comments-bar
      class="shrink-0 border-t border-line bg-bg-elevated text-xs"
    >
      {#if reviewDrawerOpen}
        <div
          transition:slide={{ duration: 160 }}
          class="max-h-44 overflow-y-auto border-b border-line/70 bg-bg-inset/70 p-2 space-y-1.5"
        >
          {#each allConversationComments as c, i (c.id)}
            <div class="flex items-start justify-between gap-2 rounded-lg border border-line/70 bg-bg-elevated px-2.5 py-1.5">
              <button
                type="button"
                onclick={() => jumpToCommentImage(c)}
                class="min-w-0 flex-1 text-left cursor-pointer group"
              >
                <div class="flex items-center gap-1.5 text-[10px] text-fg-subtle">
                  <span class="font-mono font-semibold text-accent">#{i + 1}</span>
                  <span class="truncate font-mono group-hover:text-fg">{c.filename}</span>
                  <span class="shrink-0 font-mono">
                    {c.isPoint ? `(${c.pxX},${c.pxY})` : `(${c.pxX},${c.pxY} ${c.pxW}x${c.pxH})`}
                  </span>
                </div>
                <p class="mt-0.5 text-xs text-fg line-clamp-2 break-words">{c.text}</p>
              </button>
              <button
                type="button"
                onclick={() => imageCommentsStore.removeComment(c.id)}
                aria-label="Remove comment #{i + 1}"
                class="shrink-0 rounded p-1 text-fg-subtle hover:bg-danger/10 hover:text-danger cursor-pointer"
              >
                <Trash2 size={12} />
              </button>
            </div>
          {/each}
        </div>
      {/if}

      <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          onclick={() => (reviewDrawerOpen = !reviewDrawerOpen)}
          class="flex items-center gap-1.5 text-xs font-medium text-fg hover:text-accent transition-colors cursor-pointer"
        >
          <ChevronUp
            size={13}
            class="shrink-0 transition-transform duration-200 {reviewDrawerOpen ? 'rotate-180' : ''}"
          />
          <span>
            {allConversationComments.length} {allConversationComments.length === 1 ? "comment" : "comments"}
            {#if uniqueCommentedImagesCount > 1}
              across {uniqueCommentedImagesCount} images
            {/if}
          </span>
        </button>

        <div class="flex items-center gap-1.5">
          <button
            type="button"
            onclick={() => {
              imageCommentsStore.clearConversation(conversationKey);
              reviewDrawerOpen = false;
              activeCommentId = null;
            }}
            class="rounded-md px-2 py-1 text-[11px] text-fg-muted hover:bg-bg-hover hover:text-danger transition-colors cursor-pointer"
          >
            Clear
          </button>
          <button
            type="button"
            data-insert-image-comments
            onclick={handleInsertIntoChat}
            title="Insert all comments into the chat input box without sending yet"
            class="inline-flex items-center gap-1 rounded-md border border-line bg-bg-inset px-2 py-1 text-[11px] font-medium text-fg-muted hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer"
          >
            <CornerDownRight size={11} />
            <span>To Draft</span>
          </button>
          <button
            type="button"
            data-send-image-comments
            onclick={handleSendAllComments}
            class="inline-flex items-center gap-1.5 rounded-md bg-accent px-2.5 py-1 text-[11px] font-semibold text-accent-fg hover:opacity-90 transition-opacity cursor-pointer"
          >
            <Send size={11} />
            <span>Send all ({allConversationComments.length})</span>
          </button>
        </div>
      </div>
    </div>
  {/if}
</div>

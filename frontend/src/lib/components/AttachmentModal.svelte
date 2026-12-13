<script lang="ts">
  import { chatStore } from "../stores/chat.svelte";
  import { desktopWindow } from "../stores/window.svelte";
  import { serveUploadUrl, fetchUploadViewUrl, fetchUploadText, triggerDownload } from "../api";
  import { X, Download, FileText, ExternalLink, Loader2 } from "@lucide/svelte";
  import { fade, scale } from "svelte/transition";
  import hljs from "highlight.js";

  let attachment = $derived(chatStore.selectedAttachment);
  let dialogEl: HTMLDivElement | undefined = $state();
  let previousFocusedElement: HTMLElement | null = null;
  let wasOpen = false;

  let textContent = $state<string | null>(null);
  let highlightedHtml = $state<string | null>(null);
  let isLoadingText = $state(false);
  let isBinary = $state(false);
  let showExtractedPdfText = $state(false);
  let downloadError = $state<string | null>(null);

  let isPdf = $derived(
    Boolean(
      attachment &&
        (attachment.mimeType === "application/pdf" ||
          attachment.originalName.toLowerCase().endsWith(".pdf")),
    ),
  );

  function isCodeFile(filename: string): boolean {
    const lower = filename.toLowerCase();
    const codeExts = [
      ".ts",
      ".tsx",
      ".mts",
      ".cts",
      ".svelte",
      ".vue",
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      ".json",
      ".json5",
      ".css",
      ".scss",
      ".sass",
      ".less",
      ".html",
      ".htm",
      ".xml",
      ".svg",
      ".py",
      ".rb",
      ".php",
      ".java",
      ".c",
      ".cpp",
      ".h",
      ".hpp",
      ".cs",
      ".go",
      ".rs",
      ".swift",
      ".kt",
      ".kts",
      ".sh",
      ".bash",
      ".zsh",
      ".fish",
      ".ps1",
      ".sql",
      ".yaml",
      ".yml",
      ".toml",
      ".ini",
      ".env",
      ".md",
      ".markdown",
      ".dockerfile",
      "dockerfile",
      ".gitignore",
    ];
    return codeExts.some((ext) => lower.endsWith(ext));
  }

  function isMediaAttachment(att: any): boolean {
    return att.mimeType.startsWith("image/") || att.mimeType.startsWith("video/") || att.mimeType.startsWith("audio/");
  }

  let textFetchSeq = 0;

  $effect(() => {
    const att = chatStore.selectedAttachment;
    const reqId = ++textFetchSeq;
    let cancelled = false;

    showExtractedPdfText = false;
    if (!att || isMediaAttachment(att)) {
      textContent = null;
      highlightedHtml = null;
      isLoadingText = false;
      isBinary = false;
      return () => {
        cancelled = true;
      };
    }

    // Fetch extracted text / binary status for non-media files
    textContent = null;
    highlightedHtml = null;
    isLoadingText = true;
    isBinary = false;

    const targetId = att.id;
    const targetName = att.originalName;

    fetchUploadText(targetId)
      .then((res) => {
        if (
          cancelled ||
          reqId !== textFetchSeq ||
          chatStore.selectedAttachment?.id !== targetId
        ) {
          return;
        }
        isBinary = Boolean(res.isBinary);
        textContent = res.text;
        if (res.text && isCodeFile(targetName) && res.text.length < 100_000) {
          try {
            const hl = hljs.highlightAuto(res.text);
            highlightedHtml = hl.value;
          } catch (e) {
            highlightedHtml = null;
          }
        } else {
          highlightedHtml = null;
        }
      })
      .catch((err) => {
        if (
          cancelled ||
          reqId !== textFetchSeq ||
          chatStore.selectedAttachment?.id !== targetId
        ) {
          return;
        }
        console.error("[AttachmentModal] failed to fetch text:", err);
        textContent = "Failed to load attachment content.";
        highlightedHtml = null;
      })
      .finally(() => {
        if (
          cancelled ||
          reqId !== textFetchSeq ||
          chatStore.selectedAttachment?.id !== targetId
        ) {
          return;
        }
        isLoadingText = false;
      });

    return () => {
      cancelled = true;
    };
  });

  function close() {
    chatStore.selectedAttachment = null;
  }

  $effect(() => {
    if (attachment) {
      return desktopWindow.registerActiveModal();
    }
  });

  $effect(() => {
    const isOpen = Boolean(attachment);
    if (isOpen && !wasOpen) {
      wasOpen = true;
      if (typeof document !== "undefined") {
        previousFocusedElement = document.activeElement as HTMLElement | null;
      }
      requestAnimationFrame(() => {
        if (
          dialogEl &&
          typeof document !== "undefined" &&
          !dialogEl.contains(document.activeElement)
        ) {
          dialogEl.focus();
        }
      });
    } else if (!isOpen && wasOpen) {
      wasOpen = false;
      const toRestore = previousFocusedElement;
      previousFocusedElement = null;
      requestAnimationFrame(() => {
        if (toRestore && typeof toRestore.focus === "function" && toRestore.isConnected) {
          toRestore.focus();
        }
      });
    }
  });

  function getFocusableElements(container: HTMLElement): HTMLElement[] {
    const selector = [
      'a[href]',
      'button:not([disabled])',
      'input:not([disabled])',
      'select:not([disabled])',
      'textarea:not([disabled])',
      'iframe',
      'audio[controls]',
      'video[controls]',
      '[tabindex]:not([tabindex="-1"])',
    ].join(", ");
    return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
      (el) => el.offsetParent !== null || el.getClientRects().length > 0,
    );
  }

  $effect(() => {
    if (!attachment) return;
    function handleDocumentKeydown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      if (e.key === "Tab" && dialogEl) {
        const focusable = getFocusableElements(dialogEl);
        if (focusable.length === 0) {
          e.preventDefault();
          dialogEl.focus();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || !dialogEl.contains(active) || active === first || active === dialogEl) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (!active || !dialogEl.contains(active) || active === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    }
    document.addEventListener("keydown", handleDocumentKeydown);
    return () => document.removeEventListener("keydown", handleDocumentKeydown);
  });

  async function handleOpenRawInBrowser() {
    if (!attachment) return;
    try {
      downloadError = null;
      const url = await fetchUploadViewUrl(attachment.id);
      await desktopWindow.openExternal(url);
    } catch (err) {
      console.error("[AttachmentModal] failed to open file in browser:", err);
      downloadError = `Failed to open in browser: ${(err as Error).message}`;
    }
  }
</script>

{#if attachment}
  <!-- Backdrop -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    transition:fade={{ duration: 150 }}
    onclick={close}
    class="fixed inset-0 z-50 flex items-center justify-center bg-overlay backdrop-blur-sm p-4 sm:p-6 {desktopWindow.isTauri
      ? 'pt-14 sm:pt-14'
      : ''}"
  >
    <!-- Modal Card -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <div
      bind:this={dialogEl}
      role="dialog"
      aria-modal="true"
      aria-label={attachment.originalName}
      tabindex="-1"
      transition:scale={{ start: 0.95, duration: 150 }}
      onclick={(e) => e.stopPropagation()}
      class="relative flex flex-col w-full max-w-4xl max-h-[min(90dvh,100%)] rounded-2xl border border-line bg-bg shadow-2xl overflow-hidden focus:outline-none"
    >
      <!-- Header -->
      <div
        class="flex items-center justify-between gap-2 border-b border-line px-5 py-3.5 bg-bg-elevated/80 shrink-0"
      >
        <div class="flex items-center gap-3 min-w-0">
          <div
            class="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-bg text-fg-muted shrink-0"
          >
            <FileText size={16} />
          </div>
          <div class="min-w-0">
            <h3 class="text-sm font-semibold text-fg truncate">
              {attachment.originalName}
            </h3>
            <p class="text-[11px] font-mono text-fg-subtle truncate">
              {attachment.mimeType} • {(attachment.sizeBytes / 1024).toFixed(1)}
              KB
            </p>
          </div>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          {#if isPdf && textContent}
            <button
              type="button"
              onclick={() => (showExtractedPdfText = !showExtractedPdfText)}
              class="rounded-lg border border-line bg-bg px-2.5 py-1.5 text-xs font-medium text-fg-muted hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer"
            >
              {showExtractedPdfText ? "PDF Preview" : "Extracted Text"}
            </button>
          {/if}
          <button
            type="button"
            onclick={() => {
              downloadError = null;
              void triggerDownload(
                serveUploadUrl(attachment.id, true),
                attachment.originalName,
              ).catch((err) => {
                downloadError = `Failed to download file: ${(err as Error).message}`;
              });
            }}
            title="Download file"
            aria-label="Download file"
            class="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-bg text-fg-muted transition-colors hover:bg-bg-hover hover:text-fg cursor-pointer"
          >
            <Download size={14} />
          </button>
          {#if desktopWindow.isTauri}
            <button
              type="button"
              onclick={() => void handleOpenRawInBrowser()}
              title="Open raw file in new tab"
              aria-label="Open raw file in browser"
              class="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-bg text-fg-muted transition-colors hover:bg-bg-hover hover:text-fg cursor-pointer"
            >
              <ExternalLink size={14} />
            </button>
          {:else}
            <a
              href={serveUploadUrl(attachment.id)}
              target="_blank"
              rel="noopener noreferrer"
              title="Open raw file in new tab"
              aria-label="Open raw file in new tab"
              class="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-bg text-fg-muted transition-colors hover:bg-bg-hover hover:text-fg"
            >
              <ExternalLink size={14} />
            </a>
          {/if}
          <button
            type="button"
            onclick={close}
            aria-label="Close modal"
            class="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-bg text-fg-muted transition-colors hover:bg-bg-hover hover:text-fg cursor-pointer"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <!-- Body Content -->
      <div class="modal-body flex-1 overflow-auto bg-bg">
        {#if downloadError}
          <div class="mx-4 mt-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
            {downloadError}
          </div>
        {/if}
        <div class="w-full">
          {#if !isMediaAttachment(attachment)}
            {#if isPdf && !showExtractedPdfText}
              <iframe
                src={serveUploadUrl(attachment.id)}
                title={attachment.originalName}
                class="w-full h-[75dvh] border-0 bg-bg-inset"
              ></iframe>
            {:else if isLoadingText}
              <div
                class="flex h-48 w-full items-center justify-center gap-2 text-xs text-fg-muted font-mono"
              >
                <Loader2 size={16} class="animate-spin text-accent" />
                Loading file contents…
              </div>
            {:else if highlightedHtml}
              <pre
                class="w-full p-5 overflow-x-auto text-xs font-mono leading-relaxed"><code
                  class="hljs bg-transparent">{@html highlightedHtml}</code
                ></pre>
            {:else if textContent !== null}
              <pre
                class="w-full p-5 overflow-x-auto text-xs font-mono leading-relaxed text-fg whitespace-pre-wrap">{textContent}</pre>
            {:else if isBinary}
              <div
                class="flex flex-col items-center justify-center gap-2 py-16 px-6 text-center text-xs text-fg-muted"
              >
                <FileText size={28} class="text-fg-subtle opacity-60" />
                <p class="font-medium text-fg">
                  Preview unavailable for this binary file
                </p>
                <p class="text-fg-subtle max-w-sm">
                  This file format cannot be displayed as plain text. Use the
                  Download button above to open it on your device.
                </p>
              </div>
            {/if}
          {:else if attachment.mimeType.startsWith("image/")}
            <div
              class="flex h-full w-full items-center justify-center min-h-[300px]"
            >
              <img
                src={serveUploadUrl(attachment.id)}
                alt={attachment.originalName}
                class="max-h-[75dvh] max-w-full m-6 rounded-xl object-contain shadow-md border border-line"
              />
            </div>
          {:else if attachment.mimeType.startsWith("video/")}
            <div
              class="flex h-full w-full items-center justify-center min-h-[300px]"
            >
              <!-- svelte-ignore a11y_media_has_caption -->
              <video
                controls
                src={serveUploadUrl(attachment.id)}
                class="max-h-[75dvh] max-w-full m-6 rounded-xl border border-line shadow-md"
              ></video>
            </div>
          {:else if attachment.mimeType.startsWith("audio/")}
            <div
              class="flex h-full w-full flex-col items-center justify-center gap-4 min-h-[200px] py-12"
            >
              <audio
                controls
                src={serveUploadUrl(attachment.id)}
                class="w-full max-w-md"
              ></audio>
            </div>
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}

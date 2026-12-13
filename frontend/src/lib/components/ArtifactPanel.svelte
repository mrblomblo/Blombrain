<script lang="ts">
  import { artifactStore } from "../stores/artifact.svelte";
  import { chatStore } from "../stores/chat.svelte";
  import { sidePanelStore } from "../stores/sidePanel.svelte";
  import { subagentStore } from "../stores/subagents.svelte";
  import { themeStore } from "../theme.svelte";
  import { copyToClipboard } from "../utils/clipboard";
  import hljs from "highlight.js";
  import { fly, slide } from "svelte/transition";
  import {
    X,
    Code,
    Eye,
    Copy,
    Check,
    Maximize2,
    Minimize2,
    ChevronDown,
    Download,
    Globe,
    Trash2,
    Pencil,
    Save,
    GitCompare,
    MoreHorizontal,
    Volume2,
  } from "@lucide/svelte";
  import Markdown from "./Markdown.svelte";
  import ImageArtifactViewer from "./ImageArtifactViewer.svelte";
  import { formatShortLanguageBadge } from "../markdown";
  import ToggleSwitch from "./ui/ToggleSwitch.svelte";
  import Dropdown from "./ui/Dropdown.svelte";
  import WindowControls from "./WindowControls.svelte";
  import SidePanelHeaderSwitch from "./SidePanelHeaderSwitch.svelte";
  import { confirmStore } from "../stores/confirmStore.svelte";
  import { desktopWindow } from "../stores/window.svelte";
  import {
    createArtifactPreviewToken,
    fetchWorkspaceCheckpoints,
    saveBytesDownload,
    saveConversationWorkspaceFile,
    updateArtifactContent,
  } from "../api";
  import type { WorkspaceCheckpointInfo } from "../types";

  let viewMode = $state<"preview" | "code" | "diff">("preview");
  let copied = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  let showDownloadMenu = $state(false);
  let headerWidth = $state(0);

  let hasSwitcher = $derived(
    subagentStore.hasRuns &&
      (artifactStore.conversationArtifacts.length > 0 ||
        (sidePanelStore.activeView === "artifact" && Boolean(artifactStore.activeId))),
  );

  // Progressive header responsiveness:
  // 1. Below 560px (mobile / narrow split panes), move the artifact selector + actions into a dedicated
  //    sub-header bar (matching SubagentPanel) so nothing collides or truncates to 3 letters.
  // 2. Above 560px, progressively switch labels to icon-only or compact `...` menu as needed.
  let isNarrowHeader = $derived(headerWidth > 0 && headerWidth < 560);
  let showViewLabels = $derived(
    headerWidth >= (desktopWindow.isTauri ? 840 : 720),
  );
  let showActionLabels = $derived(
    headerWidth >= (desktopWindow.isTauri ? 740 : 620),
  );
  let isCompactHeader = $derived(
    headerWidth > 0 && headerWidth < (desktopWindow.isTauri ? 620 : 560),
  );
  let isUltraSlimHeader = $derived(
    headerWidth > 0 && headerWidth < (desktopWindow.isTauri ? 560 : 560),
  );

  // Direct inline editing state
  let isEditingCode = $state(false);
  let editDraft = $state("");
  let isSavingEdit = $state(false);
  let editSaveError = $state<string | null>(null);
  let editSavedNotice = $state(false);
  let editSavedTimer: ReturnType<typeof setTimeout> | null = null;

  // Per-file checkpoint diffs for the Diff tab
  let fileCheckpoints = $state<WorkspaceCheckpointInfo[]>([]);
  let isLoadingDiffs = $state(false);

  let debouncedCode = $state(artifactStore.code);

  // Media viewer state (images, video, audio, PDF)
  let isMediaArtifact = $derived(Boolean(artifactStore.mediaKind));
  let mediaKind = $derived(artifactStore.mediaKind);
  let mediaUrl = $derived(artifactStore.rawUrl);

  let hasVisualPreview = $derived(
    isMediaArtifact ||
      ["html", "htm", "svg", "markdown", "md"].includes(
        (artifactStore.language || "").toLowerCase(),
      ),
  );

  let isWorkspacePreview = $derived(
    Boolean(artifactStore.activeId?.startsWith("workspace:")),
  );

  let canSaveDirect = $derived(
    Boolean(
      !isMediaArtifact &&
        artifactStore.activeId &&
        (!isWorkspacePreview ||
          (chatStore.activeConversationId && chatStore.effectiveWorkspaceWriteEnabled)),
    ),
  );

  let isDirty = $derived(isEditingCode && editDraft !== artifactStore.code);

  let isIframeArtifact = $derived(
    !isMediaArtifact &&
      hasVisualPreview &&
      artifactStore.language !== "markdown" &&
      artifactStore.language !== "md",
  );

  async function loadFileCheckpoints() {
    const convId = chatStore.activeConversationId;
    const relPath = artifactStore.filename?.trim();
    if (!convId || !relPath) {
      fileCheckpoints = [];
      return;
    }
    isLoadingDiffs = true;
    try {
      fileCheckpoints = await fetchWorkspaceCheckpoints(convId, {
        relPath,
        includeDiff: true,
      });
    } catch {
      fileCheckpoints = [];
    } finally {
      isLoadingDiffs = false;
    }
  }

  $effect(() => {
    const _id = artifactStore.activeId;
    const _fname = artifactStore.filename;
    const _code = artifactStore.code;
    const _rawUrl = artifactStore.rawUrl;
    isEditingCode = false;
    editSaveError = null;
    if (isMediaArtifact) {
      viewMode = "preview";
      fileCheckpoints = [];
      return;
    }
    if (!hasVisualPreview) {
      viewMode = "code";
    } else if (!isCurrentArtifactGenerating) {
      viewMode = "preview";
    }
    if (chatStore.activeConversationId && _fname) {
      void loadFileCheckpoints();
    } else {
      fileCheckpoints = [];
    }
  });

  function startEditingCode() {
    editDraft = artifactStore.code;
    editSaveError = null;
    isEditingCode = true;
    viewMode = "code";
  }

  function discardEditingCode() {
    isEditingCode = false;
    editDraft = "";
    editSaveError = null;
  }

  async function saveEditedCode() {
    if (!artifactStore.activeId || isSavingEdit) return;
    isSavingEdit = true;
    editSaveError = null;
    try {
      if (isWorkspacePreview) {
        const relPath = artifactStore.activeId.slice("workspace:".length);
        if (!chatStore.activeConversationId) {
          throw new Error("Save the conversation before editing workspace files.");
        }
        const saved = await saveConversationWorkspaceFile(
          chatStore.activeConversationId,
          relPath,
          editDraft,
        );
        artifactStore.code = editDraft;
        if (saved.artifactId) {
          artifactStore.activeId = saved.artifactId;
          artifactStore.artifactId = saved.artifactId;
        }
        await artifactStore.loadConversationArtifacts(chatStore.activeConversationId);
        await chatStore.refreshWorkspaceFiles(chatStore.activeConversationId);
      } else {
        await updateArtifactContent(artifactStore.activeId, editDraft);
        artifactStore.code = editDraft;
        if (chatStore.activeConversationId) {
          await artifactStore.loadConversationArtifacts(chatStore.activeConversationId);
          if (chatStore.effectiveWorkspacePath) {
            await chatStore.refreshWorkspaceFiles(chatStore.activeConversationId);
          }
        }
      }
      isEditingCode = false;
      editSaveCounter += 1;
      editSavedNotice = true;
      if (editSavedTimer) clearTimeout(editSavedTimer);
      editSavedTimer = setTimeout(() => {
        editSavedNotice = false;
      }, 2200);
      await loadFileCheckpoints();
    } catch (err) {
      editSaveError = (err as Error).message || "Failed to save changes.";
    } finally {
      isSavingEdit = false;
    }
  }

  let isCurrentArtifactGenerating = $derived(
    isIframeArtifact &&
      artifactStore.generatingArtifactId !== null &&
      artifactStore.generatingArtifactId === artifactStore.activeId,
  );

  let showPreviewReadyBanner = $state(false);
  let bannerTimer: ReturnType<typeof setTimeout> | null = null;
  let wasCurrentGenerating = false;

  $effect(() => {
    const isGen = isCurrentArtifactGenerating;
    if (isGen) {
      if (viewMode === "preview") {
        viewMode = "code";
      }
      showPreviewReadyBanner = false;
      if (bannerTimer) clearTimeout(bannerTimer);
    } else if (wasCurrentGenerating && !isGen) {
      // Just completed generating current artifact
      showPreviewReadyBanner = true;
      if (bannerTimer) clearTimeout(bannerTimer);
      bannerTimer = setTimeout(() => {
        showPreviewReadyBanner = false;
      }, 5000);
    }
    wasCurrentGenerating = isGen;
  });

  $effect(() => {
    const currentCode = artifactStore.code;
    const timer = setTimeout(() => {
      debouncedCode = currentCode;
    }, 300);

    return () => clearTimeout(timer);
  });

  // Scoped read-only preview token base path (/api/preview/<token>/) so sandboxed HTML/SVG
  // previews can load sibling CSS, JS, JSON, image, and font files from both attached
  // workspaces and regular conversation artifacts without sharing session cookies.
  let previewBasePath = $state<string>("");
  let previewBasePathKey = $state<string>("");
  let editSaveCounter = $state<number>(0);

  $effect(() => {
    const convId = artifactStore.conversationId ?? chatStore.activeConversationId;
    const wsPath = chatStore.effectiveWorkspacePath;
    const _activeId = artifactStore.activeId;
    const nextKey = `${convId || ""}|${wsPath || ""}`;
    if (!convId && !wsPath) {
      previewBasePath = "";
      previewBasePathKey = "";
      return;
    }
    if (previewBasePathKey !== nextKey) {
      previewBasePath = "";
    }
    let cancelled = false;
    createArtifactPreviewToken({
      conversationId: convId,
      workspacePath: wsPath,
    })
      .then((res) => {
        if (!cancelled && res?.basePath) {
          previewBasePath = res.basePath;
          previewBasePathKey = nextKey;
        }
      })
      .catch(() => {
        if (!cancelled) {
          previewBasePath = "";
          previewBasePathKey = "";
        }
      });
    return () => {
      cancelled = true;
    };
  });

  // Track sibling artifact updates so editing styles.css / script.js refreshes an open HTML preview
  let siblingRevisionKey = $derived(
    artifactStore.conversationArtifacts
      .map((a) => `${a.id}:${a.updatedAt}:${a.sizeBytes}`)
      .join("|"),
  );

  let srcDoc = $derived.by(() => {
    const code = debouncedCode;
    const _rev = siblingRevisionKey;
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    const rawFilename = (artifactStore.filename || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const lastSlash = rawFilename.lastIndexOf("/");
    const dirPrefix =
      lastSlash >= 0
        ? `${rawFilename
            .slice(0, lastSlash)
            .split("/")
            .map((seg) => encodeURIComponent(seg))
            .join("/")}/`
        : "";
    const assetBaseHref =
      previewBasePath && origin ? `${origin}${previewBasePath}${dirPrefix}` : "";
    const previewScopeOrigin =
      previewBasePath && origin ? `${origin}${previewBasePath}` : "";
    const BASE_TAG = assetBaseHref ? `<base href="${assetBaseHref}">` : "";
    const scopeAllow = previewScopeOrigin ? ` ${previewScopeOrigin}` : "";

    const CSP_META = artifactStore.networkAccess
      ? `<meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; script-src * 'unsafe-inline' 'unsafe-eval' data: blob:; style-src * 'unsafe-inline' data: blob:; img-src * data: blob:; font-src * data: blob:; media-src * data: blob:; connect-src * data: blob:; base-uri ${assetBaseHref ? origin : "'none'"}; form-action 'none';">`
      : `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'${scopeAllow}; style-src 'unsafe-inline'${scopeAllow}; img-src data: blob:${scopeAllow}; font-src data: blob:${scopeAllow}; media-src data: blob:${scopeAllow}; connect-src ${previewScopeOrigin || "'none'"}; base-uri ${assetBaseHref ? origin : "'none'"}; form-action 'none';">`;
    const INTERCEPTOR_SCRIPT = `<script>
document.addEventListener('click', function(e) {
  const a = e.target.closest('a');
  if (!a) return;
  const href = a.getAttribute('href');
  if (!href) return;
  e.preventDefault();
  if (href.startsWith('#')) {
    const id = href.substring(1);
    if (!id) return;
    const target = document.getElementById(id) || document.getElementsByName(id)[0];
    if (target) {
      target.scrollIntoView({ behavior: 'smooth' });
    }
  }
});
document.addEventListener('submit', function(e) {
  e.preventDefault();
});
<\/script>`;
    const HEAD_INJECTIONS = `${BASE_TAG ? `${BASE_TAG}\n` : ""}${CSP_META}\n${INTERCEPTOR_SCRIPT}`;

    if (artifactStore.language === "svg") {
      themeStore.current;
      let bgColor = "#161210";
      let fgColor = "#ede0d0";
      if (typeof document !== "undefined") {
        const rootStyle = getComputedStyle(document.documentElement);
        bgColor = rootStyle.getPropertyValue("--bg").trim() || bgColor;
        fgColor = rootStyle.getPropertyValue("--fg").trim() || fgColor;
      }
      return `<!DOCTYPE html><html><head><meta charset="utf-8"/>${HEAD_INJECTIONS}<style>body{margin:0;padding:24px;display:flex;align-items:center;justify-content:center;min-height:100dvh;background-color:${bgColor};color:${fgColor};box-sizing:border-box;}svg{max-width:100%;height:auto;}</style></head><body>${code}</body></html>`;
    }

    if (/<head[^>]*>/i.test(code)) {
      return code.replace(/(<head[^>]*>)/i, `$1\n${HEAD_INJECTIONS}\n`);
    }

    if (/<html[^>]*>/i.test(code)) {
      return code.replace(
        /(<html[^>]*>)/i,
        `$1\n<head>\n${HEAD_INJECTIONS}\n</head>\n`,
      );
    }

    if (/<!doctype[^>]*>/i.test(code)) {
      return code.replace(
        /(<!doctype[^>]*>)/i,
        `$1\n<head>\n${HEAD_INJECTIONS}\n</head>\n`,
      );
    }

    return `<!DOCTYPE html>\n<html>\n<head>\n${HEAD_INJECTIONS}\n</head>\n<body>\n${code}\n</body>\n</html>`;
  });

  let previewBlobUrl = $state<string | null>(null);

  let isFileBackedIframe = $derived(
    Boolean(
      isIframeArtifact &&
        artifactStore.filename &&
        !artifactStore.activeId?.startsWith("mermaid-") &&
        (artifactStore.conversationId ||
          chatStore.activeConversationId ||
          chatStore.effectiveWorkspacePath),
    ),
  );

  // Direct HTTP preview URL (/api/preview/<token>/__render__/<relPath>) so WebKitGTK and all
  // browsers resolve relative CSS/JS/JSON/image sibling files natively inside the sandboxed
  // iframe without blob: URL restrictions.
  let previewHttpUrl = $derived.by(() => {
    if (!isFileBackedIframe || !previewBasePath || !artifactStore.filename) return null;
    const rawFilename = artifactStore.filename.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rawFilename) return null;
    const encodedPath = rawFilename
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const params = new URLSearchParams();
    params.set("network", artifactStore.networkAccess ? "1" : "0");
    // Bust iframe cache when code, saves, or sibling artifacts update
    params.set(
      "rev",
      `${artifactStore.activeId || ""}:${debouncedCode.length}:${editSaveCounter}:${siblingRevisionKey}`,
    );
    if (artifactStore.language === "svg" && typeof document !== "undefined") {
      themeStore.current;
      const rootStyle = getComputedStyle(document.documentElement);
      const bg = rootStyle.getPropertyValue("--bg").trim();
      const fg = rootStyle.getPropertyValue("--fg").trim();
      if (bg) params.set("bg", bg);
      if (fg) params.set("fg", fg);
    }
    return `${previewBasePath}__render__/${encodedPath}?${params.toString()}`;
  });

  let activeIframeSrc = $derived(
    isFileBackedIframe ? previewHttpUrl : previewBlobUrl,
  );

  $effect(() => {
    if (isFileBackedIframe) {
      previewBlobUrl = null;
      return;
    }
    const html = srcDoc;
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    previewBlobUrl = url;
    return () => {
      URL.revokeObjectURL(url);
    };
  });

  let highlightedCode = $derived.by(() => {
    if (isMediaArtifact || !artifactStore.code) return "";
    const lang = artifactStore.language || "text";
    const validLang = hljs.getLanguage(lang) ? lang : "";
    if (validLang) {
      return hljs.highlight(artifactStore.code, { language: validLang }).value;
    }
    return hljs.highlightAuto(artifactStore.code).value;
  });

  function preserveLeadingIndent(htmlLine: string): string {
    let result = "";
    let i = 0;
    let inTag = false;

    while (i < htmlLine.length) {
      const char = htmlLine[i];
      if (char === "<") {
        inTag = true;
        result += char;
        i++;
      } else if (char === ">") {
        inTag = false;
        result += char;
        i++;
      } else if (inTag) {
        result += char;
        i++;
      } else if (char === " ") {
        result += "&nbsp;";
        i++;
      } else if (char === "\t") {
        result += "&nbsp;&nbsp;&nbsp;&nbsp;";
        i++;
      } else {
        result += htmlLine.slice(i);
        break;
      }
    }

    return result;
  }

  let formattedCodeLines = $derived.by(() => {
    const rawHtml = highlightedCode;
    const lines = rawHtml.split("\n");
    const openTags: string[] = [];

    return lines.map((line) => {
      const prepended = openTags.join("");
      const tagRegex = /<\/?span[^>]*>/g;
      let match: RegExpExecArray | null;
      while ((match = tagRegex.exec(line)) !== null) {
        if (match[0].startsWith("</")) {
          openTags.pop();
        } else {
          openTags.push(match[0]);
        }
      }
      const appended = openTags.map(() => "</span>").join("");
      const lineWithTags = `${prepended}${line}${appended}`;
      return preserveLeadingIndent(lineWithTags);
    });
  });

  async function handleCopy() {
    if (!artifactStore.code) return;

    const success = await copyToClipboard(artifactStore.code);
    if (success) {
      copied = true;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copied = false;
      }, 2000);
    }
  }

  async function handleDownload() {
    if (!isMediaArtifact && !artifactStore.code) return;
    if (isMediaArtifact && !mediaUrl) return;
    let filename: string;
    const rawName = (artifactStore.filename || "").replace(/\\/g, "/").trim();
    const baseFilename = rawName ? rawName.split("/").pop() || "" : "";

    if (baseFilename && /\.[a-z0-9_-]+$/i.test(baseFilename)) {
      filename = baseFilename;
    } else {
      let ext = (artifactStore.language || "txt").toLowerCase();
      if (ext === "markdown") ext = "md";
      else if (ext === "javascript") ext = "js";
      else if (ext === "typescript") ext = "ts";
      else if (ext === "python") ext = "py";
      else if (ext === "rust") ext = "rs";
      else if (ext === "bash" || ext === "shell") ext = "sh";
      else if (ext === "text" || !/^[a-z0-9]+$/.test(ext)) ext = "txt";

      const baseName =
        baseFilename ||
        artifactStore.title.replace(/[^a-z0-9_-]/gi, "_").toLowerCase() ||
        "artifact";
      filename = `${baseName}.${ext}`;
    }

    showDownloadMenu = false;

    try {
      if (isMediaArtifact && mediaUrl) {
        const res = await fetch(mediaUrl, { credentials: "same-origin" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        await saveBytesDownload(
          bytes,
          filename,
          artifactStore.mimeType || "application/octet-stream",
        );
      } else {
        await saveBytesDownload(
          new TextEncoder().encode(artifactStore.code),
          filename,
          "text/plain;charset=utf-8",
        );
      }
    } catch (err) {
      console.error("Failed to download artifact:", err);
    }
  }
</script>

<div
  class="@container flex h-full w-full flex-col bg-bg {artifactStore.effectiveExpanded
    ? ''
    : 'border-l border-line'} shadow-xl overflow-hidden"
>
  <!-- Top Bar / Header matching Chat header and SubagentPanel height (h-14) -->
  <div
    bind:clientWidth={headerWidth}
    data-tauri-drag-region={desktopWindow.isTauri ? "deep" : undefined}
    data-artifact-header
    class="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-line bg-bg-elevated px-2.5 z-30"
  >
    <!-- Left: Switcher (full labels on narrow top bar) + Wide-only Artifact Badge/Selector -->
    <div class="flex items-center gap-2 min-w-0 flex-1">
      <SidePanelHeaderSwitch showLabels={true} />

      {#if !hasSwitcher}
        <div class="flex @[560px]:hidden items-center gap-1.5 min-w-0">
          <Code size={15} class="text-accent shrink-0" aria-hidden="true" />
          <span class="text-sm font-semibold text-fg truncate">Artifacts</span>
          {#if artifactStore.conversationArtifacts.length > 0}
            <span class="rounded-full bg-bg-inset px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle border border-line/60">
              {artifactStore.conversationArtifacts.length}
            </span>
          {/if}
        </div>
      {/if}

      <div class="hidden @[560px]:flex items-center gap-2 min-w-28 flex-1">
        <span
          title={artifactStore.language}
          class="inline-block shrink-0 whitespace-nowrap text-[11px] font-mono font-bold uppercase px-1.5 py-0.5 rounded bg-bg-inset border border-line text-accent"
        >
          {formatShortLanguageBadge(artifactStore.language)}
        </span>
        {#if artifactStore.conversationArtifacts.length > 1}
          <div
            class="min-w-20 flex-1 max-w-60"
            data-tauri-drag-region={desktopWindow.isTauri ? "false" : undefined}
          >
            <Dropdown
              value={artifactStore.activeId ?? undefined}
              ariaLabel="Switch artifact"
              buttonClass="h-8 bg-bg px-2.5"
              options={artifactStore.conversationArtifacts.map((a) => ({
                label: a.title || a.filename,
                value: a.id,
              }))}
              onchange={(id) => {
                const target = artifactStore.conversationArtifacts.find((a) => a.id === id);
                if (target) {
                  artifactStore.loadArtifact(
                    target.id,
                    target.conversationId,
                    target.filename,
                    target.title,
                    target.language,
                  );
                }
              }}
            />
          </div>
        {:else}
          <h3 class="text-sm font-semibold text-fg truncate min-w-16 flex-1">
            {artifactStore.title}
          </h3>
        {/if}
      </div>
    </div>

    <!-- Toggle View Mode Switcher (wide panels only; narrow panels put view mode in the sub-bar) -->
    {#if !isMediaArtifact && !isEditingCode && !isUltraSlimHeader}
      <div
        class="hidden @[560px]:flex items-center h-8 shrink-0 rounded-lg border border-line bg-bg-inset p-0.5 shadow-xs"
      >
        <button
          type="button"
          disabled={isCurrentArtifactGenerating || !hasVisualPreview}
          onclick={() => (viewMode = "preview")}
          title={isCurrentArtifactGenerating
            ? "Preview is unavailable while artifact is generating"
            : !hasVisualPreview
              ? "Visual preview is only available for HTML, SVG, and Markdown"
              : "Switch to Preview"}
          class="flex items-center justify-center gap-1.5 h-full rounded-md {showViewLabels ? 'px-2.5' : 'px-2'} text-xs font-medium transition-all {isCurrentArtifactGenerating ||
          !hasVisualPreview
            ? 'opacity-40 cursor-not-allowed text-fg-muted'
            : viewMode === 'preview'
              ? 'bg-bg-elevated text-fg shadow-xs font-semibold cursor-pointer'
              : 'text-fg-muted hover:text-fg cursor-pointer'}"
        >
          <Eye size={13} />
          {#if showViewLabels}
            <span>Preview</span>
          {/if}
        </button>
        <button
          type="button"
          onclick={() => (viewMode = "code")}
          title="View Code"
          aria-label="View Code"
          class="flex items-center justify-center gap-1.5 h-full rounded-md {showViewLabels ? 'px-2.5' : 'px-2'} text-xs font-medium transition-all cursor-pointer {viewMode ===
          'code'
            ? 'bg-bg-elevated text-fg shadow-xs font-semibold'
            : 'text-fg-muted hover:text-fg'}"
        >
          <Code size={13} />
          {#if showViewLabels}
            <span>Code</span>
          {/if}
        </button>
        {#if fileCheckpoints.length > 0}
          <button
            type="button"
            onclick={() => {
              viewMode = "diff";
              void loadFileCheckpoints();
            }}
            title="View recorded edits diff for this file"
            aria-label="View Diff"
            class="flex items-center justify-center gap-1.5 h-full rounded-md {showViewLabels ? 'px-2.5' : 'px-2'} text-xs font-medium transition-all cursor-pointer {viewMode ===
            'diff'
              ? 'bg-bg-elevated text-fg shadow-xs font-semibold'
              : 'text-fg-muted hover:text-fg'}"
          >
            <GitCompare size={13} />
            {#if showViewLabels}
              <span>Diff</span>
            {/if}
          </button>
        {/if}
      </div>
    {/if}

    <!-- Action Buttons & Window Controls (wide panels show actions here; narrow panels put actions in sub-bar) -->
    <div class="flex items-center gap-1 shrink-0">
      <div class="hidden @[560px]:flex items-center gap-1 shrink-0">
        {#if isEditingCode}
          <button
            type="button"
            onclick={discardEditingCode}
            disabled={isSavingEdit}
            title="Discard changes (Esc)"
            aria-label="Discard changes"
            class="flex items-center gap-1 h-8 rounded-lg border border-line bg-bg-inset px-2 text-xs font-medium text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors cursor-pointer disabled:opacity-40"
          >
            <X size={13} />
            {#if showActionLabels}
              <span>Discard</span>
            {/if}
          </button>
          <button
            type="button"
            onclick={saveEditedCode}
            disabled={isSavingEdit || !isDirty}
            title="Save changes (Ctrl+S)"
            aria-label="Save changes"
            class="flex items-center gap-1 h-8 rounded-lg bg-accent {showActionLabels ? 'px-2.5' : 'px-2'} text-xs font-semibold text-accent-fg hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-40"
          >
            <Save size={13} />
            {#if showActionLabels}
              <span>{isSavingEdit ? "Saving..." : "Save"}</span>
            {/if}
          </button>
        {:else if !isCompactHeader && canSaveDirect}
          <button
            type="button"
            onclick={startEditingCode}
            title="Edit file directly"
            aria-label="Edit file"
            class="flex items-center gap-1 h-8 rounded-lg border border-line bg-bg-inset px-2 text-xs font-medium text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors cursor-pointer"
          >
            {#if editSavedNotice}
              <Check size={13} class="text-success" />
              {#if showActionLabels}
                <span class="text-success">Saved</span>
              {/if}
            {:else}
              <Pencil size={13} />
              {#if showActionLabels}
                <span>Edit</span>
              {/if}
            {/if}
          </button>
        {/if}

        <!-- Copy / More Options (or Download + Actions menu for media / slim panel) -->
        {#if !isEditingCode}
          <div class="relative flex items-center h-8">
            {#if isMediaArtifact}
              <div class="flex items-center h-8 rounded-lg border border-line bg-bg-inset shadow-xs">
                <button
                  type="button"
                  onclick={handleDownload}
                  aria-label="Download media artifact"
                  title="Download"
                  class="flex items-center gap-1.5 h-full {showActionLabels ? 'px-2.5' : 'px-2'} text-xs font-medium text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors {artifactStore.activeId && !isWorkspacePreview ? 'rounded-l-lg border-r border-line' : 'rounded-lg'} cursor-pointer"
                >
                  <Download class="w-3.5 h-3.5" />
                  {#if showActionLabels}
                    <span>Download</span>
                  {/if}
                </button>
                {#if artifactStore.activeId && !isWorkspacePreview}
                  <button
                    type="button"
                    onclick={() => (showDownloadMenu = !showDownloadMenu)}
                    aria-label="More options"
                    title="More options"
                    class="flex items-center justify-center h-full px-1.5 text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors rounded-r-lg cursor-pointer"
                  >
                    <ChevronDown
                      size={14}
                      class="shrink-0 transition-transform duration-200 {showDownloadMenu
                        ? 'rotate-180'
                        : ''}"
                    />
                  </button>
                {/if}
              </div>
            {:else if isCompactHeader}
              <button
                type="button"
                onclick={() => (showDownloadMenu = !showDownloadMenu)}
                aria-label="Artifact actions"
                title="Artifact actions"
                class="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-bg-inset text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors cursor-pointer"
              >
                <MoreHorizontal size={15} />
              </button>
            {:else}
              <div class="flex items-center h-8 rounded-lg border border-line bg-bg-inset shadow-xs">
                <button
                  type="button"
                  onclick={handleCopy}
                  aria-label="Copy artifact code"
                  title="Copy code"
                  class="flex items-center gap-1.5 h-full {showActionLabels ? 'px-2.5' : 'px-2'} text-xs font-medium text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors rounded-l-lg border-r border-line cursor-pointer"
                >
                  {#if copied}
                    <Check class="w-3.5 h-3.5 text-success" />
                    {#if showActionLabels}
                      <span class="text-success">Copied</span>
                    {/if}
                  {:else}
                    <Copy class="w-3.5 h-3.5" />
                    {#if showActionLabels}
                      <span>Copy</span>
                    {/if}
                  {/if}
                </button>
                <button
                  type="button"
                  onclick={() => (showDownloadMenu = !showDownloadMenu)}
                  aria-label="More options"
                  title="More options"
                  class="flex items-center justify-center h-full px-1.5 text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors rounded-r-lg cursor-pointer"
                >
                  <ChevronDown
                    size={14}
                    class="shrink-0 transition-transform duration-200 {showDownloadMenu
                      ? 'rotate-180'
                      : ''}"
                  />
                </button>
              </div>
            {/if}

            {#if showDownloadMenu && !isNarrowHeader}
              {@render artifactActionsMenu()}
            {/if}
          </div>
        {/if}
      </div>

      {#if !artifactStore.forceExpanded}
        <button
          type="button"
          onclick={() => artifactStore.toggleExpand()}
          aria-label={artifactStore.isExpanded
            ? "Collapse artifact panel"
            : "Expand artifact panel"}
          title={artifactStore.isExpanded ? "Collapse" : "Expand"}
          class="flex h-8 w-8 items-center justify-center rounded-lg text-fg-muted hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer"
        >
          {#if artifactStore.isExpanded}
            <Minimize2 size={15} />
          {:else}
            <Maximize2 size={15} />
          {/if}
        </button>
      {/if}

      <button
        type="button"
        onclick={() => artifactStore.close()}
        aria-label="Close artifact panel"
        title="Close side panel"
        class="flex h-8 w-8 items-center justify-center rounded-lg text-fg-muted hover:bg-bg-hover hover:text-fg transition-colors cursor-pointer"
      >
        <X size={16} />
      </button>

      <WindowControls />
    </div>
  </div>

  <!-- Dedicated Artifact Sub-Header on mobile / narrow panels so selector + actions never crowd or overlap -->
  <div
    data-artifact-mobile-subheader
    class="flex @[560px]:hidden shrink-0 items-center justify-between gap-2 border-b border-line bg-bg-elevated/60 px-2.5 py-2 min-h-11 z-20"
  >
    <div class="flex items-center gap-1.5 min-w-0 flex-1">
      <span
        title={artifactStore.language}
        class="inline-block shrink-0 whitespace-nowrap text-[11px] font-mono font-bold uppercase px-1.5 py-0.5 rounded bg-bg-inset border border-line text-accent"
      >
        {formatShortLanguageBadge(artifactStore.language)}
      </span>
      {#if artifactStore.conversationArtifacts.length > 1}
        <div
          class="min-w-0 flex-1"
          data-tauri-drag-region={desktopWindow.isTauri ? "false" : undefined}
        >
          <Dropdown
            value={artifactStore.activeId ?? undefined}
            ariaLabel="Switch artifact"
            buttonClass="h-8 bg-bg px-2.5"
            options={artifactStore.conversationArtifacts.map((a) => ({
              label: a.title || a.filename,
              value: a.id,
            }))}
            onchange={(id) => {
              const target = artifactStore.conversationArtifacts.find((a) => a.id === id);
              if (target) {
                artifactStore.loadArtifact(
                  target.id,
                  target.conversationId,
                  target.filename,
                  target.title,
                  target.language,
                );
              }
            }}
          />
        </div>
      {:else}
        <h3 class="text-sm font-semibold text-fg truncate min-w-0 flex-1">
          {artifactStore.title}
        </h3>
      {/if}
    </div>

    <div class="flex items-center gap-1 shrink-0">
      {#if isEditingCode}
        <button
          type="button"
          onclick={discardEditingCode}
          disabled={isSavingEdit}
          title="Discard changes (Esc)"
          aria-label="Discard changes"
          class="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-bg-inset text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors cursor-pointer disabled:opacity-40"
        >
          <X size={14} />
        </button>
        <button
          type="button"
          onclick={saveEditedCode}
          disabled={isSavingEdit || !isDirty}
          title="Save changes (Ctrl+S)"
          aria-label="Save changes"
          class="flex items-center gap-1 h-8 rounded-lg bg-accent px-2.5 text-xs font-semibold text-accent-fg hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-40"
        >
          <Save size={13} />
          <span>{isSavingEdit ? "Saving..." : "Save"}</span>
        </button>
      {:else if isMediaArtifact}
        <div class="relative flex items-center gap-1">
          <button
            type="button"
            onclick={handleDownload}
            aria-label="Download media artifact"
            title="Download"
            class="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-bg-inset text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors cursor-pointer"
          >
            <Download class="w-3.5 h-3.5" />
          </button>
          {#if artifactStore.activeId && !isWorkspacePreview}
            <button
              type="button"
              onclick={() => (showDownloadMenu = !showDownloadMenu)}
              aria-label="More options"
              title="More options"
              class="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-bg-inset text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors cursor-pointer"
            >
              <MoreHorizontal size={15} />
            </button>
            {#if showDownloadMenu && isNarrowHeader}
              {@render artifactActionsMenu()}
            {/if}
          {/if}
        </div>
      {:else}
        {#if hasVisualPreview && !isCurrentArtifactGenerating}
          <button
            type="button"
            onclick={() => (viewMode = viewMode === "preview" ? "code" : "preview")}
            aria-label={viewMode === "preview" ? "View code" : "Switch to preview"}
            title={viewMode === "preview" ? "View code" : "Switch to preview"}
            class="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-bg-inset text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors cursor-pointer"
          >
            {#if viewMode === "preview"}
              <Code size={14} />
            {:else}
              <Eye size={14} />
            {/if}
          </button>
        {/if}
        <div class="relative flex items-center">
          <button
            type="button"
            onclick={() => (showDownloadMenu = !showDownloadMenu)}
            aria-label="Artifact actions"
            title="Artifact actions"
            class="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-bg-inset text-fg-muted hover:text-fg hover:bg-bg-hover transition-colors cursor-pointer"
          >
            <MoreHorizontal size={15} />
          </button>
          {#if showDownloadMenu && isNarrowHeader}
            {@render artifactActionsMenu()}
          {/if}
        </div>
      {/if}
    </div>
  </div>

  {#snippet artifactActionsMenu()}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <div
      data-tauri-drag-region={desktopWindow.isTauri ? "false" : undefined}
      class="fixed inset-0 z-40"
      onclick={() => (showDownloadMenu = false)}
    ></div>
    <div
      data-tauri-drag-region={desktopWindow.isTauri ? "false" : undefined}
      transition:fly={{ y: -6, duration: 150 }}
      class="absolute right-0 top-full mt-1 z-50 min-w-44 rounded-lg border border-line bg-bg-elevated p-1 shadow-xl overflow-hidden"
    >
      {#if !isMediaArtifact && (isUltraSlimHeader || isNarrowHeader)}
        <button
          type="button"
          disabled={isCurrentArtifactGenerating || !hasVisualPreview}
          onclick={() => {
            viewMode = "preview";
            showDownloadMenu = false;
          }}
          class="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed {viewMode ===
          'preview'
            ? 'bg-accent/15 text-accent'
            : 'text-fg hover:bg-bg-hover'}"
        >
          <span class="flex items-center gap-2"><Eye size={14} /> Preview</span>
          {#if viewMode === "preview"}<Check size={13} />{/if}
        </button>
        <button
          type="button"
          onclick={() => {
            viewMode = "code";
            showDownloadMenu = false;
          }}
          class="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium transition-colors cursor-pointer {viewMode ===
          'code'
            ? 'bg-accent/15 text-accent'
            : 'text-fg hover:bg-bg-hover'}"
        >
          <span class="flex items-center gap-2"><Code size={14} /> Code</span>
          {#if viewMode === "code"}<Check size={13} />{/if}
        </button>
        {#if fileCheckpoints.length > 0}
          <button
            type="button"
            onclick={() => {
              viewMode = "diff";
              showDownloadMenu = false;
              void loadFileCheckpoints();
            }}
            class="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium transition-colors cursor-pointer {viewMode ===
            'diff'
              ? 'bg-accent/15 text-accent'
              : 'text-fg hover:bg-bg-hover'}"
          >
            <span class="flex items-center gap-2"><GitCompare size={14} /> Diff</span>
            {#if viewMode === "diff"}<Check size={13} />{/if}
          </button>
        {/if}
        <div class="h-px bg-line my-1"></div>
      {/if}

      {#if !isMediaArtifact && (isCompactHeader || isNarrowHeader)}
        {#if canSaveDirect}
          <button
            type="button"
            onclick={() => {
              showDownloadMenu = false;
              startEditingCode();
            }}
            class="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-fg hover:bg-bg-hover transition-colors cursor-pointer"
          >
            <Pencil size={14} class="text-fg-muted" />
            <span>Edit</span>
          </button>
        {/if}
        <button
          type="button"
          onclick={async () => {
            await handleCopy();
            showDownloadMenu = false;
          }}
          class="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-fg hover:bg-bg-hover transition-colors cursor-pointer"
        >
          {#if copied}
            <Check size={14} class="text-success" />
            <span class="text-success">Copied</span>
          {:else}
            <Copy size={14} class="text-fg-muted" />
            <span>Copy Code</span>
          {/if}
        </button>
        <div class="h-px bg-line my-1"></div>
      {/if}

      {#if !isMediaArtifact}
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        onclick={() => {
          artifactStore.networkAccess = !artifactStore.networkAccess;
        }}
        class="flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-fg hover:bg-bg-hover transition-colors cursor-pointer select-none"
      >
        <div class="flex items-center gap-2">
          <Globe
            size={14}
            class={artifactStore.networkAccess
              ? "text-accent"
              : "text-fg-muted"}
          />
          <span>Network</span>
        </div>
        <ToggleSwitch
          id="artifact-network-access-toggle"
          checked={artifactStore.networkAccess}
          class="pointer-events-none"
          label="Toggle Network Access"
        />
      </div>
      <div class="h-px bg-line my-1"></div>
      {/if}
      <button
        type="button"
        onclick={handleDownload}
        class="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-fg hover:bg-bg-hover transition-colors cursor-pointer"
      >
        <Download size={14} class="text-fg-muted" />
        <span>Download</span>
      </button>
      {#if artifactStore.activeId && !isWorkspacePreview}
        <button
          type="button"
          onclick={async () => {
            showDownloadMenu = false;
            if (!artifactStore.activeId) return;
            const confirmed = await confirmStore.confirm({
              title: "Delete Artifact",
              message: `Are you sure you want to delete "${artifactStore.title || artifactStore.filename}"?`,
              confirmText: "Delete",
              confirmStyle: "danger",
              cancelText: "Cancel",
              cancelStyle: "ghost",
              cancelOutline: true,
            });
            if (confirmed && artifactStore.activeId) {
              await artifactStore.removeArtifact(artifactStore.activeId);
            }
          }}
          class="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-danger hover:bg-bg-hover transition-colors cursor-pointer"
        >
          <Trash2 size={14} />
          <span>Delete Artifact</span>
        </button>
      {/if}
    </div>
  {/snippet}

  <!-- Full-width Preview Banner -->
  {#if showPreviewReadyBanner && viewMode === "code"}
    <div
      transition:slide={{ duration: 180 }}
      class="w-full flex items-center justify-between border-b border-accent/30 bg-accent/10 px-4 py-2 text-xs shrink-0 select-none z-30"
    >
      <div class="flex items-center gap-2 min-w-0">
        <Eye size={14} class="text-accent shrink-0" />
        <span class="text-fg font-medium truncate"
          >Preview is now available</span
        >
      </div>
      <div class="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onclick={() => {
            viewMode = "preview";
            showPreviewReadyBanner = false;
          }}
          class="rounded-md px-2.5 py-1 text-xs font-semibold bg-accent text-accent-fg hover:opacity-90 transition-opacity cursor-pointer shadow-xs"
        >
          View Preview
        </button>
        <button
          type="button"
          onclick={() => (showPreviewReadyBanner = false)}
          class="text-fg-muted hover:text-fg p-1 rounded-md hover:bg-bg-hover transition-colors cursor-pointer"
          aria-label="Dismiss notification"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  {/if}

  {#if editSaveError}
    <div class="flex items-center justify-between gap-2 border-b border-danger/30 bg-danger/10 px-4 py-1.5 text-xs text-danger shrink-0">
      <span class="truncate">{editSaveError}</span>
      <button
        type="button"
        onclick={() => (editSaveError = null)}
        class="rounded p-0.5 hover:bg-danger/20 cursor-pointer"
        aria-label="Dismiss save error"
      >
        <X size={13} />
      </button>
    </div>
  {/if}

  <!-- Content Pane -->
  <div class="relative min-h-0 flex-1 w-full overflow-hidden bg-bg">
    {#if isMediaArtifact && mediaUrl}
      {#if mediaKind === "image"}
        <ImageArtifactViewer
          src={mediaUrl}
          imageKey={artifactStore.activeId || artifactStore.filename || mediaUrl}
          filename={artifactStore.filename || artifactStore.title || "image"}
          title={artifactStore.title || artifactStore.filename || "Image"}
          mimeType={artifactStore.mimeType}
        />
      {:else if mediaKind === "video"}
        <div
          data-artifact-media-viewer="video"
          class="flex h-full w-full items-center justify-center bg-bg-inset text-fg p-4"
        >
          <!-- svelte-ignore a11y_media_has_caption -->
          <video
            src={mediaUrl}
            controls
            preload="metadata"
            class="max-h-full max-w-full rounded-lg shadow-xl"
          ></video>
        </div>
      {:else if mediaKind === "audio"}
        <div
          data-artifact-media-viewer="audio"
          class="flex h-full w-full items-center justify-center bg-bg p-6"
        >
          <div class="flex w-full max-w-md flex-col items-center gap-4 rounded-xl border border-line bg-bg-elevated p-6 shadow-md">
            <div class="flex h-14 w-14 items-center justify-center rounded-2xl border border-line bg-bg-inset text-accent">
              <Volume2 size={26} />
            </div>
            <div class="text-center min-w-0 max-w-full">
              <p class="truncate text-sm font-semibold text-fg">
                {artifactStore.filename || artifactStore.title}
              </p>
              <p class="mt-0.5 font-mono text-[11px] text-fg-subtle">
                {artifactStore.mimeType || "audio"}
              </p>
            </div>
            <audio src={mediaUrl} controls preload="metadata" class="w-full"></audio>
          </div>
        </div>
      {:else if mediaKind === "pdf"}
        <div data-artifact-media-viewer="pdf" class="flex h-full w-full flex-col bg-bg">
          <iframe
            src={mediaUrl}
            title={artifactStore.title || artifactStore.filename || "PDF preview"}
            class="h-full w-full border-0 bg-white"
          ></iframe>
        </div>
      {/if}
    {:else if viewMode === "preview"}
      {#if artifactStore.language === "markdown" || artifactStore.language === "md"}
        <div class="h-full w-full overflow-auto bg-bg text-fg">
          <div class="p-6">
            <Markdown content={debouncedCode} isArtifactPreview={true} />
          </div>
        </div>
      {:else if activeIframeSrc}
        <iframe
          title={artifactStore.title}
          src={activeIframeSrc}
          sandbox="allow-scripts allow-forms"
          class="absolute inset-0 h-full w-full border-0 {artifactStore.language === 'svg' ? 'bg-bg' : 'bg-white'}"
        ></iframe>
      {/if}
    {:else if viewMode === "diff"}
      <div class="h-full w-full overflow-auto p-4 bg-bg-elevated space-y-3 font-mono text-xs">
        {#if isLoadingDiffs}
          <div class="py-6 text-center text-fg-subtle">Loading file diffs...</div>
        {:else if fileCheckpoints.length === 0}
          <div class="py-6 text-center text-fg-subtle">No recorded edits for this file in this conversation.</div>
        {:else}
          {#each fileCheckpoints as cp (cp.id)}
            <div class="rounded-lg border border-line bg-bg overflow-hidden">
              <div class="flex items-center justify-between gap-2 border-b border-line bg-bg-inset px-3 py-1.5 text-[11px]">
                <div class="flex items-center gap-2 min-w-0">
                  <span class="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-accent">
                    {cp.action}
                  </span>
                  <span class="text-fg truncate">{cp.toolName}</span>
                  {#if cp.isReverted}
                    <span class="rounded bg-bg-elevated border border-line px-1.5 py-0.5 text-[10px] text-fg-subtle">
                      Reverted
                    </span>
                  {/if}
                </div>
                <span class="text-fg-subtle shrink-0">
                  {new Date(cp.createdAt).toLocaleTimeString()}
                </span>
              </div>
              {#if cp.diffPreview}
                <div class="p-2 overflow-x-auto leading-relaxed">
                  {#each cp.diffPreview.split("\n") as dLine}
                    <div
                      class="whitespace-pre-wrap break-all px-1.5 py-0.5 rounded-xs {dLine.startsWith('+') &&
                      !dLine.startsWith('+++')
                        ? 'bg-success/15 text-success'
                        : dLine.startsWith('-') && !dLine.startsWith('---')
                          ? 'bg-danger/15 text-danger'
                          : dLine.startsWith('@@')
                            ? 'text-accent font-semibold'
                            : 'text-fg-muted'}"
                    >
                      {dLine || " "}
                    </div>
                  {/each}
                </div>
              {/if}
            </div>
          {/each}
        {/if}
      </div>
    {:else if isEditingCode}
      <div class="h-full w-full flex flex-col bg-bg-elevated">
        <textarea
          bind:value={editDraft}
          spellcheck="false"
          onkeydown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              void saveEditedCode();
            } else if (e.key === "Escape") {
              e.preventDefault();
              discardEditingCode();
            }
          }}
          class="flex-1 w-full resize-none bg-bg-elevated p-4 font-mono text-xs leading-relaxed text-fg focus:outline-none"
        ></textarea>
        <div class="flex items-center justify-between border-t border-line bg-bg-inset px-3 py-1.5 text-[11px] text-fg-subtle">
          <span>{isDirty ? "Unsaved changes" : "No changes"}</span>
          <span>Ctrl+S to save, Esc to discard</span>
        </div>
      </div>
    {:else}
      <div
        class="h-full w-full overflow-auto py-4 bg-bg-elevated font-mono text-xs leading-relaxed"
      >
        {#each formattedCodeLines as line, i}
          <div class="flex w-full min-w-full hover:bg-bg-hover/50">
            <span
              class="shrink-0 text-right pr-2 mr-3.5 border-r border-line/50 text-fg-muted/40 select-none w-12 font-mono text-[11px] py-0.5"
              >{i + 1}</span
            >
            <span
              class="flex-1 min-w-0 whitespace-pre-wrap wrap-anywhere pr-4 text-fg font-mono py-0.5"
              >{@html line || " "}</span
            >
          </div>
        {/each}
      </div>
    {/if}
  </div>
</div>

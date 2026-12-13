import { Marked } from "marked";
import hljs from "highlight.js";
import DOMPurify from "dompurify";
import { extractAndRenderMath } from "./utils/mathMarkdown";

export const artifactRegistry = new Map<string, { id: string; title: string; lang: string }>();

export function registerArtifact(filename: string, data: { id: string; title: string; lang: string }) {
  artifactRegistry.set(filename.toLowerCase(), data);
}

export function clearArtifactRegistry() {
  artifactRegistry.clear();
}

export function encodeBase64(str: string): string {
  const gBuf = (globalThis as any).Buffer;
  if (typeof gBuf !== "undefined") {
    return gBuf.from(str, "utf8").toString("base64");
  }
  const bytes = new TextEncoder().encode(str);
  const binString = Array.from(bytes, (byte) => String.fromCodePoint(byte)).join("");
  return btoa(binString);
}

export function decodeBase64(b64: string): string {
  const gBuf = (globalThis as any).Buffer;
  if (typeof gBuf !== "undefined") {
    return gBuf.from(b64, "base64").toString("utf8");
  }
  const binString = atob(b64);
  const bytes = Uint8Array.from(binString, (m) => m.codePointAt(0)!);
  return new TextDecoder().decode(bytes);
}

function hashString(str: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function renderMermaidWrapperHtml(text: string): string {
  const hash = hashString(text);
  const b64 = encodeBase64(text);
  const lineCount = text.split("\n").length;
  let highlightedSource = escapeHtml(text);
  try {
    if (hljs.getLanguage("mermaid")) {
      highlightedSource = hljs.highlight(text, { language: "mermaid" }).value;
    } else if (hljs.getLanguage("markdown")) {
      highlightedSource = hljs.highlight(text, { language: "markdown" }).value;
    }
  } catch {
    highlightedSource = escapeHtml(text);
  }
  const formattedLines = formatCodeLines(highlightedSource);

  return `<div class="mermaid-block-wrapper relative my-4 rounded-md border border-line shadow-sm overflow-hidden" data-code="${b64}" data-mermaid-hash="${hash}" data-mermaid-code="${b64}" data-view="diagram">
  <div class="mermaid-block-header pl-4 pr-1.5 py-1.5 border-b border-line/50 bg-bg text-[11px] font-mono text-fg-muted flex items-center justify-between gap-2">
    <span class="truncate">mermaid <span class="text-fg-subtle/70">(${lineCount} line${lineCount === 1 ? "" : "s"})</span></span>
    <div class="flex items-center gap-1 shrink-0">
      <button
        type="button"
        class="expand-mermaid-btn hidden items-center gap-1 rounded-sm border border-line bg-bg-elevated px-2 py-0.5 text-[11px] font-mono font-medium text-fg-muted transition-all hover:bg-bg-hover hover:text-fg shadow-xs cursor-pointer"
        aria-label="Open diagram in artifact panel"
        title="Open diagram in side panel"
      >
        <span>Expand</span>
      </button>
      <button
        type="button"
        class="toggle-mermaid-view-btn flex items-center gap-1 rounded-sm border border-line bg-bg-elevated px-2 py-0.5 text-[11px] font-mono font-medium text-fg-muted transition-all hover:bg-bg-hover hover:text-fg shadow-xs cursor-pointer"
        aria-label="Toggle Mermaid diagram and source"
        title="Toggle between rendered diagram and Mermaid source"
      >
        <span class="mermaid-view-btn-text">Source</span>
      </button>
      <button
        type="button"
        class="copy-code-btn flex items-center gap-1.5 rounded-sm border border-line bg-bg-elevated px-2 py-0.5 text-[11px] font-mono font-medium text-fg-muted transition-all hover:bg-bg-hover hover:text-fg shadow-xs cursor-pointer"
        aria-label="Copy Mermaid source"
      >
        <svg class="copy-icon w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <rect width="14" height="14" x="8" y="8" rx="2" ry="2"/>
          <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>
        </svg>
        <svg class="check-icon hidden w-3.5 h-3.5 text-success" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        <span class="btn-text">Copy</span>
      </button>
    </div>
  </div>
  <div class="mermaid-diagram-pane bg-bg-elevated p-4 overflow-x-auto">
    <div class="mermaid-diagram-slot flex min-h-16 items-center justify-center text-xs font-mono text-fg-subtle" data-mermaid-hash="${hash}" data-mermaid-code="${b64}">Rendering diagram...</div>
    <div class="mermaid-error-banner hidden mt-2 rounded-md border border-danger/35 bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger"></div>
  </div>
  <div class="mermaid-source-pane hidden code-block-body overflow-x-auto bg-bg-elevated font-mono text-xs leading-relaxed py-2">
    ${formattedLines}
  </div>
</div>`;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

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

function formatCodeLines(highlightedHtml: string): string {
  const lines = highlightedHtml.split("\n");
  const openTags: string[] = [];

  return lines
    .map((line, i) => {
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
      const indented = preserveLeadingIndent(lineWithTags);

      return `<div class="flex w-full min-w-full hover:bg-bg-hover/50"><span class="shrink-0 text-right pr-2 mr-3.5 border-r border-line/50 text-fg-muted/40 select-none w-10 font-mono text-[11px] py-0.5">${i + 1}</span><span class="code-line-text flex-1 min-w-0 whitespace-pre-wrap wrap-anywhere pr-4 text-fg font-mono py-0.5">${indented || " "}</span></div>`;
    })
    .join("\n");
}

export function formatShortLanguageBadge(lang: string): string {
  const normalized = (lang || "").trim().toLowerCase();
  switch (normalized) {
    case "javascript":
    case "ecmascript":
      return "js";
    case "typescript":
      return "ts";
    case "python":
    case "python3":
      return "py";
    case "markdown":
    case "md":
      return "md";
    case "html":
    case "htm":
      return "html";
    case "yaml":
    case "yml":
      return "yml";
    case "rust":
      return "rs";
    case "golang":
    case "go":
      return "go";
    case "bash":
    case "shell":
    case "zsh":
    case "sh":
      return "sh";
    case "powershell":
    case "pwsh":
      return "ps1";
    case "csharp":
    case "c#":
      return "c#";
    case "cpp":
    case "c++":
      return "c++";
    case "kotlin":
      return "kt";
    case "ruby":
      return "rb";
    case "graphql":
      return "gql";
    case "dockerfile":
      return "dock";
    case "plaintext":
    case "text":
    case "txt":
      return "txt";
    default:
      return normalized.length > 6 ? normalized.slice(0, 6) : normalized || "txt";
  }
}

function generateArtifactCardHtml(id: string, filename: string, title: string, lang: string): string {
  let cardTitle = title || filename;
  const shortLang = formatShortLanguageBadge(lang);
  const safeId = escapeHtml(id);
  const safeFilename = escapeHtml(filename);
  const safeLang = escapeHtml(lang);
  const safeCardTitle = escapeHtml(cardTitle);
  const safeShortLang = escapeHtml(shortLang);
  let iconSvg = `<svg class="w-4 h-4 text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`;

  if (lang === "svg") {
    iconSvg = `<svg class="w-4 h-4 text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polygon points="12 8 8 16 16 16"/></svg>`;
  } else if (lang === "markdown" || lang === "md") {
    iconSvg = `<svg class="w-4 h-4 text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>`;
  }

  return `<div class="artifact-card @container relative my-4 rounded-xl border border-line bg-bg-elevated p-3 shadow-sm transition-all hover:border-accent group cursor-pointer flex flex-col gap-2.5" data-artifact-id="${safeId}" data-artifact-filename="${safeFilename}" data-artifact-lang="${safeLang}" data-artifact-title="${safeCardTitle}">
  <div class="flex items-center justify-between w-full gap-2.5">
    <div class="flex items-center gap-2.5 min-w-0 flex-1">
      <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent/10 border border-accent/20">${iconSvg}</div>
      <div class="min-w-0 flex-1">
        <div class="text-sm font-semibold text-fg truncate">${safeCardTitle}</div>
        <div class="flex text-xs text-fg-muted items-center gap-1.5 mt-0.5 min-w-0">
          <span class="shrink-0 whitespace-nowrap font-mono text-[10px] leading-tight uppercase px-1.5 py-0.5 rounded bg-bg-inset border border-line">${safeShortLang}</span>
          <span class="artifact-click-label hidden @[440px]:inline truncate">Open in side panel</span>
        </div>
      </div>
    </div>
    <button type="button" class="open-artifact-btn hidden @[340px]:inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 rounded-lg border border-accent/40 bg-accent/10 px-2.5 @[480px]:px-3 py-1.5 text-xs font-semibold text-accent transition-all hover:bg-accent hover:text-accent-fg shadow-xs">
      <span class="btn-text-full hidden @[480px]:inline">View Artifact</span>
      <span class="btn-text-short @[480px]:hidden">View</span>
      <svg class="btn-icon w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" x2="21" y1="14" y2="3"/></svg>
    </button>
  </div>
  <div class="flex @[340px]:hidden items-center justify-between gap-2 w-full border-t border-line/50 pt-2">
    <span class="text-xs text-fg-muted truncate artifact-mobile-click-label">Open in side panel</span>
    <button type="button" class="open-artifact-btn shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 rounded-lg border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs font-semibold text-accent transition-all hover:bg-accent hover:text-accent-fg shadow-xs">
      <span class="btn-text-short">View</span>
      <svg class="btn-icon w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" x2="21" y1="14" y2="3"/></svg>
    </button>
  </div>
</div>`;
}

const marked = new Marked();

const ALERT_CONFIGS: Record<
  string,
  { title: string; borderStyle: string; textStyle: string; bgStyle: string; iconSvg: string }
> = {
  NOTE: {
    title: "Note",
    borderStyle: "border-left-color: var(--info)",
    textStyle: "color: var(--info)",
    bgStyle: "background-color: color-mix(in srgb, var(--info) 10%, transparent)",
    iconSvg: `<svg class="w-4 h-4 shrink-0" style="color: var(--info)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`,
  },
  TIP: {
    title: "Tip",
    borderStyle: "border-left-color: var(--success)",
    textStyle: "color: var(--success)",
    bgStyle: "background-color: color-mix(in srgb, var(--success) 10%, transparent)",
    iconSvg: `<svg class="w-4 h-4 shrink-0" style="color: var(--success)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/></svg>`,
  },
  IMPORTANT: {
    title: "Important",
    borderStyle: "border-left-color: var(--important)",
    textStyle: "color: var(--important)",
    bgStyle: "background-color: color-mix(in srgb, var(--important) 10%, transparent)",
    iconSvg: `<svg class="w-4 h-4 shrink-0" style="color: var(--important)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>`,
  },
  WARNING: {
    title: "Warning",
    borderStyle: "border-left-color: var(--warning)",
    textStyle: "color: var(--warning)",
    bgStyle: "background-color: color-mix(in srgb, var(--warning) 10%, transparent)",
    iconSvg: `<svg class="w-4 h-4 shrink-0" style="color: var(--warning)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" x2="12" y1="9" y2="13"/><line x1="12" x2="12.01" y1="17" y2="17"/></svg>`,
  },
  CAUTION: {
    title: "Caution",
    borderStyle: "border-left-color: var(--danger)",
    textStyle: "color: var(--danger)",
    bgStyle: "background-color: color-mix(in srgb, var(--danger) 10%, transparent)",
    iconSvg: `<svg class="w-4 h-4 shrink-0" style="color: var(--danger)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>`,
  },
};

function isSafeUrl(url: string, isImage: boolean = false): boolean {
  if (!url) return false;
  const trimmed = url.trim().toLowerCase();

  if (trimmed.startsWith("javascript:") || trimmed.startsWith("vbscript:") || trimmed.startsWith("file:")) {
    return false;
  }

  try {
    const parsed = new URL(url, "http://dummy-base.local");
    const allowedProtocols = isImage
      ? ["http:", "https:", "data:"]
      : ["http:", "https:", "mailto:"];
    return allowedProtocols.includes(parsed.protocol);
  } catch {
    return !trimmed.includes(":");
  }
}

marked.use({
  gfm: true,
  breaks: true,
  renderer: {
    html({ text }: { text: string }) {
      return escapeHtml(text);
    },
    link(this: any, { href, title, tokens }: { href: string; title?: string | null; tokens: any[] }) {
      const text = this.parser.parseInline(tokens);
      if (!isSafeUrl(href, false)) {
        return `<span class="text-danger font-semibold select-none" title="Blocked unsafe link">[blocked unsafe link]</span>`;
      }
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${escapeHtml(href)}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
    },
    image({ href, title, text }: { href: string; title?: string | null; text: string }) {
      if (!isSafeUrl(href, true)) {
        return `<span class="text-danger font-semibold select-none" title="Blocked unsafe image">[blocked unsafe image]</span>`;
      }
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${titleAttr} class="max-w-full rounded-md my-2" />`;
    },
    code(this: any, { text, lang }: { text: string; lang?: string }) {
      const isStreaming = !!(this.options as any)?.isStreaming;
      const rawLang = (lang || "").trim().split(/\s+/)[0].toLowerCase();
      if (rawLang === "mermaid") {
        return renderMermaidWrapperHtml(text);
      }
      const validLang = hljs.getLanguage(rawLang) ? rawLang : "";
      const displayLang = validLang || rawLang || "code";

      let highlightedCode = escapeHtml(text);
      if (validLang) {
        try {
          highlightedCode = hljs.highlight(text, { language: validLang }).value;
        } catch {
          highlightedCode = escapeHtml(text);
        }
      } else if (text && !isStreaming && text.length < 25000) {
        try {
          highlightedCode = hljs.highlightAuto(text).value;
        } catch {
          highlightedCode = escapeHtml(text);
        }
      }

      const formattedLines = formatCodeLines(highlightedCode);
      const lineCount = text.split("\n").length;

      return `<div class="code-block-wrapper relative my-4 rounded-md border border-line shadow-sm group" data-code="${encodeBase64(text)}">
  <div class="code-sticky-sentinel" aria-hidden="true" style="height:1px;margin-bottom:-1px;pointer-events:none;visibility:hidden;"></div>
  <div class="code-block-header sticky -top-px z-10 pl-4 pr-1.5 py-1.5 rounded-t-md border-b border-line/50 bg-bg text-[11px] font-mono text-fg-muted flex items-center justify-between gap-2">
    <span class="truncate">${escapeHtml(displayLang)} <span class="text-fg-subtle/70">(${lineCount} line${lineCount === 1 ? "" : "s"})</span></span>
    <div class="flex items-center gap-1 shrink-0">
      <button
        type="button"
        class="toggle-wrap-code-btn flex items-center gap-1 rounded-sm border border-line bg-bg-elevated px-2 py-0.5 text-[11px] font-mono font-medium text-fg-muted transition-all hover:bg-bg-hover hover:text-fg shadow-xs cursor-pointer"
        aria-label="Toggle line wrap"
        title="Toggle line wrap / horizontal scroll"
      >
        <span class="wrap-btn-text">Scroll</span>
      </button>
      <button
        type="button"
        class="toggle-collapse-code-btn flex items-center gap-1 rounded-sm border border-line bg-bg-elevated px-2 py-0.5 text-[11px] font-mono font-medium text-fg-muted transition-all hover:bg-bg-hover hover:text-fg shadow-xs cursor-pointer"
        aria-label="Collapse or expand code block"
        title="Collapse or expand code block"
      >
        <span class="collapse-btn-text">Collapse</span>
      </button>
      <button
        type="button"
        class="copy-code-btn flex items-center gap-1.5 rounded-sm border border-line bg-bg-elevated px-2 py-0.5 text-[11px] font-mono font-medium text-fg-muted transition-all hover:bg-bg-hover hover:text-fg shadow-xs cursor-pointer"
        aria-label="Copy code block"
      >
        <svg class="copy-icon w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <rect width="14" height="14" x="8" y="8" rx="2" ry="2"/>
          <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>
        </svg>
        <svg class="check-icon hidden w-3.5 h-3.5 text-success" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        <span class="btn-text">Copy</span>
      </button>
    </div>
  </div>
  <div class="code-block-body overflow-x-auto rounded-b-md bg-bg-elevated font-mono text-xs leading-relaxed">
    ${formattedLines}
  </div>
  <div class="code-collapsed-banner hidden px-4 py-2 text-[11px] font-mono text-fg-subtle bg-bg-elevated rounded-b-md">
    Code block collapsed (${lineCount} line${lineCount === 1 ? "" : "s"})
  </div>
</div>`;
    },
    blockquote(this: any, { tokens }: { tokens: any[] }) {
      const innerHtml = this.parser.parse(tokens);
      const alertRegex = /^\s*(?:<p>)?\s*\[\!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:<\/p>|<br\s*\/?>|\n)?\s*/i;
      const match = innerHtml.match(alertRegex);

      if (match) {
        const type = match[1].toUpperCase();
        const config = ALERT_CONFIGS[type] || ALERT_CONFIGS.NOTE;

        let content = innerHtml.replace(alertRegex, "");
        const trimmed = content.trim();
        if (trimmed && !trimmed.startsWith("<")) {
          content = `<p>${content}`;
        }

        return `<div class="my-3 rounded-l-xs rounded-r-md border-l-3 p-4 shadow-xs" style="${config.borderStyle}; ${config.bgStyle}">
  <div class="flex items-center gap-2 font-semibold text-xs mb-1.5 uppercase tracking-wide select-none" style="${config.textStyle}">
    ${config.iconSvg}
    <span>${config.title}</span>
  </div>
  <div class="text-sm leading-relaxed text-fg *:first:mt-0! *:last:mb-0!">
    ${content}
  </div>
</div>`;
      }

      return `<blockquote class="my-3 border-l-3 border-bg-inset bg-bg-inset/45 px-3.5 py-2 rounded-l-xs rounded-r-md text-fg-muted italic *:first:mt-0! *:last:mb-0! [&>blockquote]:my-2 [&>blockquote]:border-bg-inset [&>blockquote]:bg-bg-inset/25">${innerHtml}</blockquote>`;
    },
    codespan({ text }: { text: string }) {
      return `<code class="inline-code cursor-pointer rounded-sm border border-line bg-bg-elevated px-1.5 py-0.5 text-[0.85em] font-mono text-fg transition-colors hover:border-accent/40 hover:bg-bg-hover">${escapeHtml(text)}</code>`;
    },
  },
});

export function renderMarkdown(
  content: string,
  options?: { isArtifactPreview?: boolean; isStreaming?: boolean }
): string {
  if (!content) return "";
  try {
    const isArtifactPreview = !!options?.isArtifactPreview;
    const isStreaming = !!options?.isStreaming;

    // Step 0: Replace text placeholders with <artifact-card> tags
    let processedContent = content.replace(
      /\[(?:artifact|present):\s*([^\]\n]+)\]/gi,
      (_match, rawName) => {
        const filename = String(rawName).trim();
        const meta = artifactRegistry.get(filename.toLowerCase());
        if (meta) {
          const safeTitle = String(meta.title || filename).replace(/"/g, "'");
          return `\n<artifact-card id="${meta.id}" filename="${filename}" title="${safeTitle}" lang="${meta.lang}"></artifact-card>\n`;
        }
        return _match;
      }
    );

    // Step 1: pull <artifact-card> tags out BEFORE Marked can escape them.
    const extractedCards: Array<{ id: string; filename: string; title: string; lang: string }> = [];
    processedContent = processedContent.replace(
      /<artifact-card\s+id="([^"]*)"\s+filename="([^"]*)"\s+title="([^"]*)"\s+lang="([^"]*)"\s*>\s*<\/artifact-card>/gi,
      (_m, id, filename, title, lang) => {
        const idx = extractedCards.length;
        extractedCards.push({ id, filename, title, lang });
        return `\n\nARTIFACTCARDSLOT${idx}END\n\n`;
      }
    );

    // Step 1.5: extract and render LaTeX math outside protected code blocks/spans.
    const { content: mathProcessed, slots: mathSlots } = extractAndRenderMath(processedContent);

    // Step 2: normal markdown pass.
    const rawHtml = (marked.parse(mathProcessed, { isArtifactPreview, isStreaming } as any) as unknown) as string;

    // Step 2.5: wrap rendered HTML tables in a horizontally scrollable container so narrow viewports
    // never squash columns down to 1-character widths.
    let finalHtml = rawHtml
      .replace(/<table(\s[^>]*)?>/gi, '<div class="table-scroll-wrapper"><table$1>')
      .replace(/<\/table>/gi, "</table></div>");
    for (let i = 0; i < extractedCards.length; i++) {
      const card = extractedCards[i];
      const cardHtml = generateArtifactCardHtml(card.id, card.filename, card.title, card.lang);
      const token = `ARTIFACTCARDSLOT${i}END`;
      finalHtml = finalHtml.split(`<p>${token}</p>`).join(cardHtml);
      finalHtml = finalHtml.split(token).join(cardHtml);
    }
    for (let i = 0; i < mathSlots.length; i++) {
      const slot = mathSlots[i];
      if (slot.displayMode) {
        finalHtml = finalHtml.split(`<p>${slot.token}</p>`).join(slot.html);
      }
      finalHtml = finalHtml.split(slot.token).join(slot.html);
    }

    if (typeof window === "undefined") {
      return finalHtml;
    }

    return DOMPurify.sanitize(finalHtml, {
      ADD_TAGS: [
        "math", "semantics", "mrow", "mi", "mo", "mn", "msup", "msub",
        "msubsup", "mfrac", "msqrt", "mroot", "mtext", "mspace", "mtable",
        "mtr", "mtd", "mover", "munder", "munderover", "annotation",
      ],
      ADD_ATTR: [
        "target", "rel", "aria-hidden", "encoding", "xmlns", "style",
        "viewBox", "preserveAspectRatio", "d", "x1", "y1", "x2", "y2",
        "width", "height", "data-code", "data-view",
        "data-mermaid-hash", "data-mermaid-code",
        "data-artifact-id", "data-artifact-filename",
        "data-artifact-lang", "data-artifact-title"
      ],
    });
  } catch (err) {
    console.error("[markdown] parse error:", err);
    return escapeHtml(content);
  }
}

export function markdownToPlainText(markdown: string): string {
  if (!markdown) return "";
  if (typeof document === "undefined") {
    return markdown;
  }
  try {
    const plainMarked = new Marked({ gfm: true, breaks: true });
    const rawHtml = plainMarked.parse(markdown) as string;
    const cleanHtml = DOMPurify.sanitize(rawHtml);
    const container = document.createElement("div");
    container.innerHTML = cleanHtml;
    const text = container.innerText || container.textContent || "";
    return text.replace(/\n{3,}/g, "\n\n").trim();
  } catch {
    return markdown;
  }
}

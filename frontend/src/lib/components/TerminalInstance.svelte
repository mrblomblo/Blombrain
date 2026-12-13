<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import { Terminal } from "@xterm/xterm";
  import { FitAddon } from "@xterm/addon-fit";
  import { WebLinksAddon } from "@xterm/addon-web-links";
  import "@xterm/xterm/css/xterm.css";
  import { getTerminalWsUrl } from "../api";
  import { themeStore } from "../theme.svelte";
  import { terminalStore } from "../stores/terminal.svelte";
  import type { TerminalSessionInfo } from "../types";

  let {
    session,
    visible,
  }: {
    session: TerminalSessionInfo;
    visible: boolean;
  } = $props();

  let hostEl: HTMLDivElement | undefined = $state();
  let term: Terminal | null = null;
  let fitAddon: FitAddon | null = null;
  let ws: WebSocket | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let disposed = false;

  function buildXtermTheme() {
    if (typeof document === "undefined") return {};
    const style = getComputedStyle(document.documentElement);
    const getVar = (name: string, fallback: string) =>
      style.getPropertyValue(name).trim() || fallback;
    const isDark = themeStore.isDark;
    const bgBase = getVar("--bg", isDark ? "#1a1815" : "#dce0e8");
    const bgInset = getVar("--bg-inset", bgBase);
    const fg = getVar("--fg", isDark ? "#ece6d8" : "#4c4f69");
    const fgMuted = getVar("--fg-muted", fg);
    const fgSubtle = getVar("--fg-subtle", fgMuted);
    const accent = getVar("--accent", isDark ? "#d4741a" : "#993600");
    const danger = getVar("--danger", isDark ? "#e06d58" : "#ae0a2d");
    const success = getVar("--success", isDark ? "#879a39" : "#216414");
    const warning = getVar("--warning", isDark ? "#d4741a" : "#993600");
    const info = getVar("--info", isDark ? "#5da0a4" : "#134bbd");
    const important = getVar("--important", isDark ? "#b67eb2" : "#6c24c9");
    const selection = getVar("--bg-hover", isDark ? "#342c27" : "#acb0be");

    return {
      background: bgInset,
      foreground: fg,
      cursor: accent,
      cursorAccent: bgInset,
      selectionBackground: selection,
      selectionForeground: isDark ? undefined : fg,
      black: isDark ? bgBase : fg,
      red: danger,
      green: success,
      yellow: warning,
      blue: info,
      magenta: important,
      cyan: info,
      white: fgMuted,
      brightBlack: fgSubtle,
      brightRed: danger,
      brightGreen: success,
      brightYellow: warning,
      brightBlue: info,
      brightMagenta: important,
      brightCyan: info,
      brightWhite: fg,
    };
  }

  function sendResize() {
    if (!term || !fitAddon || !visible || !hostEl) return;
    if (hostEl.clientWidth < 20 || hostEl.clientHeight < 20) return;
    try {
      fitAddon.fit();
      if (ws && ws.readyState === WebSocket.OPEN && term.cols >= 10 && term.rows >= 2) {
        ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      }
    } catch { }
  }

  export function clearView() {
    term?.clear();
  }

  export function focusTerminal() {
    term?.focus();
  }

  onMount(() => {
    if (!hostEl) return;

    term = new Terminal({
      cursorBlink: true,
      fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: 12.5,
      lineHeight: 1.35,
      scrollback: 5000,
      theme: buildXtermTheme(),
      convertEol: !session.usingPty,
    });

    fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(new WebLinksAddon());

    // Let global app shortcuts (Ctrl+J toggle terminal, Ctrl+K command palette, Ctrl+B sidebar)
    // bubble up to window instead of being swallowed by xterm.
    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
        const k = ev.key.toLowerCase();
        if (k === "j" || k === "k" || k === "b" || k === ",") {
          return false;
        }
      }
      return true;
    });

    term.open(hostEl);

    const dataDisposable = term.onData((data) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    });

    const socket = new WebSocket(getTerminalWsUrl(session.id));
    ws = socket;

    socket.onopen = () => {
      if (disposed) return;
      requestAnimationFrame(() => sendResize());
      setTimeout(() => sendResize(), 80);
    };

    socket.onmessage = (ev) => {
      if (disposed || !term) return;
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === "data" && typeof msg.data === "string") {
          term.write(msg.data);
        } else if (msg.type === "exit") {
          terminalStore.markExited(session.workspaceKey, session.id, msg.exitCode ?? null);
          term.writeln(
            `\r\n\x1b[90m[Process exited with code ${msg.exitCode ?? 0}]\x1b[0m`,
          );
        } else if (msg.type === "error" && msg.message) {
          term.writeln(`\r\n\x1b[31m[Terminal error: ${msg.message}]\x1b[0m`);
        }
      } catch { }
    };

    socket.onerror = () => {
      if (!disposed && term) {
        term.writeln("\r\n\x1b[31m[Terminal connection error]\x1b[0m");
      }
    };

    resizeObserver = new ResizeObserver(() => {
      if (visible) {
        requestAnimationFrame(() => sendResize());
      }
    });
    resizeObserver.observe(hostEl);

    if (visible) {
      requestAnimationFrame(() => {
        sendResize();
        term?.focus();
      });
    }

    return () => {
      dataDisposable.dispose();
    };
  });

  $effect(() => {
    // Re-sync xterm palette whenever app theme changes
    themeStore.current;
    if (term) {
      term.options.theme = buildXtermTheme();
    }
  });

  $effect(() => {
    if (visible && term) {
      requestAnimationFrame(() => {
        sendResize();
        term?.focus();
      });
    }
  });

  onDestroy(() => {
    disposed = true;
    resizeObserver?.disconnect();
    resizeObserver = null;
    try {
      ws?.close();
    } catch { }
    ws = null;
    term?.dispose();
    term = null;
    fitAddon = null;
  });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  bind:this={hostEl}
  onclick={() => term?.focus()}
  class="h-full w-full overflow-hidden p-1.5"
  class:hidden={!visible}
></div>

<script lang="ts">
  import {
    X,
    Layers,
    Server,
    Sliders,
    Cpu,
    BookOpen,
    User,
    Brain,
    Volume2,
    ChevronRight,
    ChevronLeft,
  } from "@lucide/svelte";
  import { fade, fly } from "svelte/transition";
  import GeneralTab from "./settings/GeneralTab.svelte";
  import ModelsTab from "./settings/ModelsTab.svelte";
  import McpTab from "./settings/McpTab.svelte";
  import SkillsTab from "./settings/SkillsTab.svelte";
  import BackendsTab from "./settings/BackendsTab.svelte";
  import MemoryTab from "./settings/MemoryTab.svelte";
  import SpeechTab from "./settings/SpeechTab.svelte";
  import UserTab from "./settings/UserTab.svelte";
  import Button from "./ui/Button.svelte";
  import { desktopWindow } from "../stores/window.svelte";

  type Tab =
    | "general"
    | "models"
    | "memory"
    | "mcp"
    | "skills"
    | "speech"
    | "backends"
    | "user";

  interface Props {
    open: boolean;
    onClose: () => void;
  }
  const appVersion = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.9.0";

  const { open, onClose }: Props = $props();

  let activeTab = $state<Tab>("general");
  let previousTab = $state<Tab>("general");
  const TABS: Tab[] = [
    "general",
    "models",
    "memory",
    "mcp",
    "skills",
    "speech",
    "backends",
    "user",
  ];

  let tabsEl = $state<HTMLDivElement | undefined>();
  let canScrollRight = $state(false);
  let canScrollLeft = $state(false);

  function checkScroll() {
    if (!tabsEl) return;
    const { scrollLeft, scrollWidth, clientWidth } = tabsEl;
    canScrollLeft = scrollLeft > 2;
    canScrollRight = scrollLeft + clientWidth < scrollWidth - 2;
  }

  function scrollRight() {
    tabsEl?.scrollBy({ left: 120, behavior: "smooth" });
  }

  function scrollLeft() {
    tabsEl?.scrollBy({ left: -120, behavior: "smooth" });
  }

  function setTab(tab: Tab) {
    if (tab === activeTab) return;
    previousTab = activeTab;
    activeTab = tab;
  }

  function handleTabKeydown(e: KeyboardEvent, index: number) {
    let nextIndex: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextIndex = (index + 1) % TABS.length;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextIndex = (index - 1 + TABS.length) % TABS.length;
    } else if (e.key === "Home") {
      nextIndex = 0;
    } else if (e.key === "End") {
      nextIndex = TABS.length - 1;
    }
    if (nextIndex === null) return;
    e.preventDefault();
    const nextTab = TABS[nextIndex];
    setTab(nextTab);
    requestAnimationFrame(() => {
      const btn = document.getElementById(`settings-tab-${nextTab}`);
      btn?.focus();
      btn?.scrollIntoView({ block: "nearest", inline: "nearest" });
      checkScroll();
    });
  }

  function getFlyParams(isIncoming: boolean) {
    const currentIndex = TABS.indexOf(activeTab);
    const previousIndex = TABS.indexOf(previousTab);
    const isMovingRight = currentIndex > previousIndex;
    const distance = 40;

    let x = isMovingRight ? distance : -distance;
    if (!isIncoming) x = -x;

    return { x, duration: 300, opacity: 0 };
  }

  let modalEl: HTMLDivElement | undefined = $state();

  function getFocusableElements(container: HTMLElement): HTMLElement[] {
    const selector = [
      "a[href]",
      "button:not([disabled])",
      'input:not([disabled]):not([type="hidden"])',
      "select:not([disabled])",
      "textarea:not([disabled])",
      '[tabindex]:not([tabindex="-1"])',
      '[contenteditable="true"]',
    ].join(",");
    return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
      (el) => {
        if (
          el.closest("[inert]") ||
          el.closest("[hidden]") ||
          el.closest('[aria-hidden="true"]')
        ) {
          return false;
        }
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") {
          return false;
        }
        return el.getClientRects().length > 0;
      },
    );
  }

  $effect(() => {
    if (open) {
      const unregisterModal = desktopWindow.registerActiveModal();
      const prevActive = document.activeElement as HTMLElement | null;
      const focusTimer = setTimeout(() => {
        modalEl?.focus();
        checkScroll();
      }, 50);

      window.addEventListener("resize", checkScroll);

      return () => {
        clearTimeout(focusTimer);
        unregisterModal();
        if (prevActive?.isConnected && typeof prevActive.focus === "function") {
          prevActive.focus();
        }
        window.removeEventListener("resize", checkScroll);
      };
    }
  });

  $effect(() => {
    if (activeTab && open) {
      setTimeout(checkScroll, 50);
    }
  });

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === "Tab" && modalEl) {
      const focusables = getFocusableElements(modalEl);
      if (focusables.length === 0) {
        e.preventDefault();
        modalEl.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (
          !active ||
          active === modalEl ||
          !modalEl.contains(active) ||
          active === first
        ) {
          e.preventDefault();
          last.focus();
        }
      } else if (!active || !modalEl.contains(active) || active === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }
</script>

{#if open}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    bind:this={modalEl}
    role="dialog"
    aria-modal="true"
    aria-label="Settings"
    tabindex="-1"
    transition:fade={{ duration: 150 }}
    class="fixed inset-0 z-50 flex items-center justify-center bg-overlay backdrop-blur-sm focus:outline-hidden {desktopWindow.isTauri
      ? 'pt-14 sm:p-4 sm:pt-14'
      : 'sm:p-4'}"
    onclick={(e) => {
      if (e.target === e.currentTarget) onClose();
    }}
    onkeydown={handleKeydown}
  >
    <div
      transition:fly={{ y: 15, duration: 200 }}
      class="relative flex h-full w-full sm:h-[min(88dvh,740px)] sm:max-h-full max-w-3xl flex-col sm:rounded-xl {desktopWindow.isTauri
        ? 'border-t sm:border'
        : 'border-0 sm:border'} border-line bg-bg shadow-2xl overflow-hidden"
    >
      <!-- Integrated Header & Navigation Tabs -->
      <div
        class="flex flex-col border-b border-line bg-bg pt-4 shrink-0 min-w-0"
      >
        <div class="flex items-center justify-between px-4 sm:px-5">
          <div class="flex items-center gap-2 min-w-0">
            <h2 class="text-base font-semibold text-fg">Settings</h2>
            <span
              data-app-version
              title={`Blombrain v${appVersion}`}
              class="rounded-md border border-line bg-bg-inset px-1.5 py-0.5 font-mono text-[11px] font-medium text-fg-subtle select-all"
            >
              v{appVersion}
            </span>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onclick={onClose}
            aria-label="Close"
          >
            <X size={16} />
          </Button>
        </div>

        <div class="relative flex items-center min-w-0 w-full -mb-px">
          {#if canScrollLeft}
            <button
              type="button"
              onclick={scrollLeft}
              aria-label="Scroll left"
              transition:fly={{ x: -12, duration: 200 }}
              class="absolute left-0 z-10 flex h-full items-center pl-2 pr-4 bg-gradient-to-r from-bg via-bg/90 to-transparent text-fg-muted hover:text-fg cursor-pointer"
            >
              <ChevronLeft size={16} />
            </button>
          {/if}

          <div
            bind:this={tabsEl}
            onscroll={checkScroll}
            role="tablist"
            aria-label="Settings sections"
            class="flex items-center gap-1 sm:gap-2 overflow-x-auto min-w-0 w-full px-4 sm:px-5 no-scrollbar"
          >
            <button
              type="button"
              id="settings-tab-general"
              role="tab"
              aria-selected={activeTab === "general"}
              aria-controls="settings-panel-general"
              tabindex={activeTab === "general" ? 0 : -1}
              onclick={() => setTab("general")}
              onkeydown={(e) => handleTabKeydown(e, 0)}
              class="flex cursor-pointer items-center gap-2 border-b-2 px-3 py-2 text-xs font-semibold transition-colors shrink-0 whitespace-nowrap {activeTab ===
              'general'
                ? 'border-accent text-accent'
                : 'border-transparent text-fg-muted hover:text-fg'}"
            >
              <Sliders size={14} />
              <span>General</span>
            </button>

            <button
              type="button"
              id="settings-tab-models"
              role="tab"
              aria-selected={activeTab === "models"}
              aria-controls="settings-panel-models"
              tabindex={activeTab === "models" ? 0 : -1}
              onclick={() => setTab("models")}
              onkeydown={(e) => handleTabKeydown(e, 1)}
              class="flex cursor-pointer items-center gap-2 border-b-2 px-3 py-2 text-xs font-semibold transition-colors shrink-0 whitespace-nowrap {activeTab ===
              'models'
                ? 'border-accent text-accent'
                : 'border-transparent text-fg-muted hover:text-fg'}"
            >
              <Layers size={14} />
              <span>Models &amp; Presets</span>
            </button>

            <button
              type="button"
              id="settings-tab-memory"
              role="tab"
              aria-selected={activeTab === "memory"}
              aria-controls="settings-panel-memory"
              tabindex={activeTab === "memory" ? 0 : -1}
              onclick={() => setTab("memory")}
              onkeydown={(e) => handleTabKeydown(e, 2)}
              class="flex cursor-pointer items-center gap-2 border-b-2 px-3 py-2 text-xs font-semibold transition-colors shrink-0 whitespace-nowrap {activeTab ===
              'memory'
                ? 'border-accent text-accent'
                : 'border-transparent text-fg-muted hover:text-fg'}"
            >
              <Brain size={14} />
              <span>Memory</span>
            </button>

            <button
              type="button"
              id="settings-tab-mcp"
              role="tab"
              aria-selected={activeTab === "mcp"}
              aria-controls="settings-panel-mcp"
              tabindex={activeTab === "mcp" ? 0 : -1}
              onclick={() => setTab("mcp")}
              onkeydown={(e) => handleTabKeydown(e, 3)}
              class="flex cursor-pointer items-center gap-2 border-b-2 px-3 py-2 text-xs font-semibold transition-colors shrink-0 whitespace-nowrap {activeTab ===
              'mcp'
                ? 'border-accent text-accent'
                : 'border-transparent text-fg-muted hover:text-fg'}"
            >
              <Cpu size={14} />
              <span>MCP Servers</span>
            </button>

            <button
              type="button"
              id="settings-tab-skills"
              role="tab"
              aria-selected={activeTab === "skills"}
              aria-controls="settings-panel-skills"
              tabindex={activeTab === "skills" ? 0 : -1}
              onclick={() => setTab("skills")}
              onkeydown={(e) => handleTabKeydown(e, 4)}
              class="flex cursor-pointer items-center gap-2 border-b-2 px-3 py-2 text-xs font-semibold transition-colors shrink-0 whitespace-nowrap {activeTab ===
              'skills'
                ? 'border-accent text-accent'
                : 'border-transparent text-fg-muted hover:text-fg'}"
            >
              <BookOpen size={14} />
              <span>Skills</span>
            </button>

            <button
              type="button"
              id="settings-tab-speech"
              role="tab"
              aria-selected={activeTab === "speech"}
              aria-controls="settings-panel-speech"
              tabindex={activeTab === "speech" ? 0 : -1}
              onclick={() => setTab("speech")}
              onkeydown={(e) => handleTabKeydown(e, 5)}
              class="flex cursor-pointer items-center gap-2 border-b-2 px-3 py-2 text-xs font-semibold transition-colors shrink-0 whitespace-nowrap {activeTab ===
              'speech'
                ? 'border-accent text-accent'
                : 'border-transparent text-fg-muted hover:text-fg'}"
            >
              <Volume2 size={14} />
              <span>Speech</span>
            </button>

            <button
              type="button"
              id="settings-tab-backends"
              role="tab"
              aria-selected={activeTab === "backends"}
              aria-controls="settings-panel-backends"
              tabindex={activeTab === "backends" ? 0 : -1}
              onclick={() => setTab("backends")}
              onkeydown={(e) => handleTabKeydown(e, 6)}
              class="flex cursor-pointer items-center gap-2 border-b-2 px-3 py-2 text-xs font-semibold transition-colors shrink-0 whitespace-nowrap {activeTab ===
              'backends'
                ? 'border-accent text-accent'
                : 'border-transparent text-fg-muted hover:text-fg'}"
            >
              <Server size={14} />
              <span>Backends</span>
            </button>

            <button
              type="button"
              id="settings-tab-user"
              role="tab"
              aria-selected={activeTab === "user"}
              aria-controls="settings-panel-user"
              tabindex={activeTab === "user" ? 0 : -1}
              onclick={() => setTab("user")}
              onkeydown={(e) => handleTabKeydown(e, 7)}
              class="flex cursor-pointer items-center gap-2 border-b-2 px-3 py-2 text-xs font-semibold transition-colors shrink-0 whitespace-nowrap {activeTab ===
              'user'
                ? 'border-accent text-accent'
                : 'border-transparent text-fg-muted hover:text-fg'}"
            >
              <User size={14} />
              <span>User</span>
            </button>
          </div>

          {#if canScrollRight}
            <button
              type="button"
              onclick={scrollRight}
              aria-label="Scroll right"
              transition:fly={{ x: 12, duration: 200 }}
              class="absolute right-0 z-10 flex h-full items-center pr-2 pl-4 bg-gradient-to-l from-bg via-bg/90 to-transparent text-fg-muted hover:text-fg transition-all duration-200 cursor-pointer"
            >
              <ChevronRight size={16} />
            </button>
          {/if}
        </div>
      </div>

      <!-- Body Content Area -->
      <div class="flex-1 grid overflow-x-hidden relative">
        {#if activeTab === "general"}
          <div
            id="settings-panel-general"
            role="tabpanel"
            aria-labelledby="settings-tab-general"
            class="col-start-1 row-start-1 overflow-y-auto p-5"
            in:fly={getFlyParams(true)}
            out:fly={getFlyParams(false)}
          >
            <GeneralTab />
          </div>
        {:else if activeTab === "models"}
          <div
            id="settings-panel-models"
            role="tabpanel"
            aria-labelledby="settings-tab-models"
            class="col-start-1 row-start-1 overflow-y-auto p-5"
            in:fly={getFlyParams(true)}
            out:fly={getFlyParams(false)}
          >
            <ModelsTab />
          </div>
        {:else if activeTab === "memory"}
          <div
            id="settings-panel-memory"
            role="tabpanel"
            aria-labelledby="settings-tab-memory"
            class="col-start-1 row-start-1 overflow-y-auto p-5"
            in:fly={getFlyParams(true)}
            out:fly={getFlyParams(false)}
          >
            <MemoryTab />
          </div>
        {:else if activeTab === "mcp"}
          <div
            id="settings-panel-mcp"
            role="tabpanel"
            aria-labelledby="settings-tab-mcp"
            class="col-start-1 row-start-1 overflow-y-auto p-5"
            in:fly={getFlyParams(true)}
            out:fly={getFlyParams(false)}
          >
            <McpTab />
          </div>
        {:else if activeTab === "skills"}
          <div
            id="settings-panel-skills"
            role="tabpanel"
            aria-labelledby="settings-tab-skills"
            class="col-start-1 row-start-1 overflow-y-auto p-5"
            in:fly={getFlyParams(true)}
            out:fly={getFlyParams(false)}
          >
            <SkillsTab />
          </div>
        {:else if activeTab === "speech"}
          <div
            id="settings-panel-speech"
            role="tabpanel"
            aria-labelledby="settings-tab-speech"
            class="col-start-1 row-start-1 overflow-y-auto p-5"
            in:fly={getFlyParams(true)}
            out:fly={getFlyParams(false)}
          >
            <SpeechTab />
          </div>
        {:else if activeTab === "backends"}
          <div
            id="settings-panel-backends"
            role="tabpanel"
            aria-labelledby="settings-tab-backends"
            class="col-start-1 row-start-1 overflow-y-auto p-5"
            in:fly={getFlyParams(true)}
            out:fly={getFlyParams(false)}
          >
            <BackendsTab />
          </div>
        {:else if activeTab === "user"}
          <div
            id="settings-panel-user"
            role="tabpanel"
            aria-labelledby="settings-tab-user"
            class="col-start-1 row-start-1 overflow-y-auto p-5"
            in:fly={getFlyParams(true)}
            out:fly={getFlyParams(false)}
          >
            <UserTab />
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}

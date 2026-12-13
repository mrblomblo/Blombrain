<script lang="ts">
  import { ChevronDown, Check } from "@lucide/svelte";
  import { fly } from "svelte/transition";
  import { desktopWindow } from "../../stores/window.svelte";

  export interface DropdownOption {
    label: string;
    value: string;
    icon?: any;
    iconClass?: string;
  }

  interface Props {
    value?: string;
    isOpen?: boolean;
    options: DropdownOption[];
    placeholder?: string;
    disabled?: boolean;
    onchange?: (value: string) => void;
    onopenchange?: (isOpen: boolean) => void;
    id?: string;
    class?: string;
    buttonClass?: string;
    trigger?: import("svelte").Snippet;
    unstyledTrigger?: boolean;
    align?: "left" | "right";
    resetOnSelect?: boolean;
    showCheckmark?: boolean;
    ariaLabel?: string;
  }

  let {
    value = $bindable(undefined),
    isOpen = $bindable(false),
    options,
    placeholder = "Select option",
    disabled = false,
    onchange,
    onopenchange,
    id,
    class: className = "",
    buttonClass = "",
    trigger,
    unstyledTrigger = false,
    align = "left",
    resetOnSelect = false,
    showCheckmark = true,
    ariaLabel,
  }: Props = $props();

  let highlightedIndex = $state(-1);
  let triggerEl = $state<HTMLButtonElement | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);
  let menuStyle = $state("top:-9999px;left:-9999px;");
  let listMaxHeight = $state("calc(100dvh - 16px)");
  let menuPlacement = $state<"bottom" | "top">("bottom");

  const GAP = 4;
  const VIEWPORT_PAD = 8;

  function portal(node: HTMLElement) {
    if (typeof document !== "undefined") {
      document.body.appendChild(node);
    }
    return {
      destroy() {
        node.remove();
      },
    };
  }

  function updatePosition() {
    if (!triggerEl || !menuEl || typeof window === "undefined") return;
    const rect = triggerEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const minW = unstyledTrigger ? 176 : Math.max(rect.width, 160);
    const maxW = Math.max(160, vw - VIEWPORT_PAD * 2);
    const measuredW = Math.max(minW, menuEl.offsetWidth || minW);
    const width = Math.min(measuredW, maxW);

    const spaceBelow = vh - rect.bottom - GAP - VIEWPORT_PAD;
    const spaceAbove = rect.top - GAP - VIEWPORT_PAD;

    const naturalH = (listEl ? listEl.scrollHeight : menuEl.scrollHeight) + 2;
    const openUp = naturalH > spaceBelow && spaceAbove > spaceBelow;
    const availH = Math.max(120, openUp ? spaceAbove : spaceBelow);
    const maxHeight = Math.min(availH, vh - VIEWPORT_PAD * 2);
    const renderedH = Math.min(naturalH, maxHeight);

    const top = openUp
      ? Math.max(VIEWPORT_PAD, rect.top - GAP - renderedH)
      : Math.min(vh - VIEWPORT_PAD - renderedH, rect.bottom + GAP);

    let left = align === "right" ? rect.right - width : rect.left;
    left = Math.max(VIEWPORT_PAD, Math.min(left, vw - VIEWPORT_PAD - width));

    menuPlacement = openUp ? "top" : "bottom";
    menuStyle = `top:${Math.round(top)}px;left:${Math.round(left)}px;min-width:${Math.round(minW)}px;max-width:${Math.round(maxW)}px;`;
    listMaxHeight = `${Math.round(maxHeight)}px`;
  }

  $effect(() => {
    onopenchange?.(isOpen);
    if (isOpen) {
      const idx = options.findIndex((o) => o.value === value);
      highlightedIndex = idx >= 0 ? idx : 0;
    } else {
      highlightedIndex = -1;
    }
  });

  $effect(() => {
    if (!isOpen || typeof window === "undefined") return;
    // Measure immediately once menuEl mounts and again on next frame for exact dimensions
    const _menu = menuEl;
    const _list = listEl;
    const _count = options.length;
    if (_menu) {
      updatePosition();
      requestAnimationFrame(() => updatePosition());
    }

    const handleViewportChange = () => updatePosition();
    const handleOutsideEvent = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerEl?.contains(target) || menuEl?.contains(target)) return;
      isOpen = false;
    };

    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);
    window.addEventListener("keydown", handleKeydown, true);
    document.addEventListener("pointerdown", handleOutsideEvent, true);
    document.addEventListener("click", handleOutsideEvent, true);
    return () => {
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
      window.removeEventListener("keydown", handleKeydown, true);
      document.removeEventListener("pointerdown", handleOutsideEvent, true);
      document.removeEventListener("click", handleOutsideEvent, true);
    };
  });

  let selectedOption = $derived(options.find((o) => o.value === value));

  function handleSelect(val: string) {
    if (resetOnSelect) {
      value = undefined;
    } else {
      value = val;
    }
    isOpen = false;
    onchange?.(val);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (!isOpen) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      isOpen = false;
      triggerEl?.focus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      if (options.length > 0) {
        highlightedIndex = (highlightedIndex + 1) % options.length;
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      if (options.length > 0) {
        highlightedIndex =
          (highlightedIndex - 1 + options.length) % options.length;
      }
    } else if (e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      if (options.length > 0) highlightedIndex = 0;
    } else if (e.key === "End") {
      e.preventDefault();
      e.stopPropagation();
      if (options.length > 0) highlightedIndex = options.length - 1;
    } else if (e.key === "Enter" && highlightedIndex >= 0 && highlightedIndex < options.length) {
      e.preventDefault();
      e.stopPropagation();
      handleSelect(options[highlightedIndex].value);
    }
  }
</script>

<div class="relative inline-block w-full">
  <button
    bind:this={triggerEl}
    {id}
    type="button"
    {disabled}
    aria-haspopup="listbox"
    aria-expanded={isOpen}
    aria-label={ariaLabel}
    onclick={() => (isOpen = !isOpen)}
    class={unstyledTrigger
      ? `${buttonClass || ""} ${className || ""}`
      : `flex w-full items-center justify-between gap-2 rounded-md border border-line text-xs text-fg transition-colors cursor-pointer hover:border-line-strong hover:bg-bg-hover disabled:opacity-50 disabled:cursor-not-allowed ${buttonClass || "h-8 bg-bg px-3"} ${className}`}
  >
    {#if trigger}
      {@render trigger()}
    {:else}
      <span class="truncate">{selectedOption?.label || placeholder}</span>
      <ChevronDown
        size={13}
        class="text-fg-subtle shrink-0 transition-transform duration-200 {isOpen
          ? 'rotate-180'
          : ''}"
      />
    {/if}
  </button>

  {#if isOpen}
    <div
      use:portal
      bind:this={menuEl}
      data-dropdown-menu
      data-placement={menuPlacement}
      data-tauri-drag-region={desktopWindow.isTauri ? "false" : undefined}
      transition:fly={{ y: menuPlacement === "top" ? 4 : -4, duration: 140 }}
      style={menuStyle}
      class="fixed z-[90] rounded-lg border border-line bg-bg shadow-xl overflow-hidden"
    >
      <div
        bind:this={listEl}
        role="listbox"
        aria-label={ariaLabel || placeholder}
        style="max-height:{listMaxHeight};"
        class="overflow-y-auto overscroll-contain p-1 space-y-0.5"
      >
        {#each options as option, idx (option.value)}
          {@const isSelected = !resetOnSelect && value === option.value}
          {@const isHighlighted = idx === highlightedIndex}
          <button
            type="button"
            role="option"
            aria-selected={isSelected}
            onmouseenter={() => (highlightedIndex = idx)}
            onclick={() => handleSelect(option.value)}
            class="w-full flex items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer {isSelected
              ? 'bg-accent/15 text-accent font-medium hover:bg-accent/20'
              : isHighlighted
                ? 'bg-bg-hover text-fg'
                : 'hover:bg-bg-hover text-fg'}"
          >
            <div class="flex items-center gap-2 min-w-0">
              {#if option.icon}
                {@const Icon = option.icon}
                <Icon
                  size={13}
                  class="shrink-0 {option.iconClass || 'text-fg-subtle'}"
                />
              {/if}
              <span class="truncate">{option.label}</span>
            </div>
            {#if showCheckmark && isSelected}
              <Check size={13} class="text-accent shrink-0" />
            {/if}
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>

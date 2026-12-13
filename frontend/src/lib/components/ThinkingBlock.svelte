<script lang="ts">
  import { ChevronRight, Brain, Toolbox } from "@lucide/svelte";
  import { slide } from "svelte/transition";
  import Markdown from "./Markdown.svelte";
  import LiveThinkingLine from "./LiveThinkingLine.svelte";
  import ScrollFadeBox from "./ui/ScrollFadeBox.svelte";
  import { extractLiveThinkingPreview } from "../utils/segmentParser";

  interface Props {
    thinkingContent?: string;
    thinkingDone?: boolean;
    streaming?: boolean;
    hasMainContent?: boolean;
    status?: string | null;
    routerOutput?: string;
    isRouter?: boolean;
    compact?: boolean;
  }
  const {
    thinkingContent,
    thinkingDone,
    streaming,
    hasMainContent = true,
    status = null,
    routerOutput,
    isRouter = false,
    compact = false,
  }: Props = $props();

  let isOpen = $state(false);
  let userInteracted = $state(false);

  function formatToolName(name: string): string {
    if (!name) return "";
    const parts = name.split("__");
    return parts.length > 1 ? parts.slice(1).join("__") : name;
  }

  let displayThinkingContent = $derived.by(() => {
    if (!thinkingContent) return "";
    return thinkingContent.replace(
      /<artifact-card\s+id="[^"]*"\s+filename="([^"]*)"\s+title="[^"]*"\s+lang="[^"]*"\s*>\s*<\/artifact-card>/gi,
      "[artifact: $1]",
    );
  });

  let isActivelyThinking = $derived(
    !isRouter && status !== "routing" && Boolean(streaming) && !thinkingDone,
  );

  let liveThinkingPreview = $derived(
    !isOpen && isActivelyThinking
      ? extractLiveThinkingPreview(displayThinkingContent)
      : "",
  );

  function extractBalancedJsonObjects(source: string): string[] {
    const candidates: string[] = [];
    let depth = 0;
    let startIdx = -1;
    let inString = false;
    let escapeNext = false;

    for (let i = 0; i < source.length; i++) {
      const ch = source[i];
      if (escapeNext) {
        escapeNext = false;
        continue;
      }
      if (ch === "\\" && inString) {
        escapeNext = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;

      if (ch === "{") {
        if (depth === 0) startIdx = i;
        depth++;
      } else if (ch === "}") {
        if (depth > 0) {
          depth--;
          if (depth === 0 && startIdx !== -1) {
            candidates.push(source.slice(startIdx, i + 1));
            startIdx = -1;
          }
        }
      }
    }
    return candidates;
  }

  let parsedRouterInfo = $derived.by(() => {
    if (!routerOutput) return null;

    let text = routerOutput;
    let tools: string[] = [];
    let skills: string[] = [];
    let hasValidJson = false;
    let fallback = false;

    const codeBlockMatch = text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i);
    if (codeBlockMatch) {
      try {
        const parsed = JSON.parse(codeBlockMatch[1]);
        if (Array.isArray(parsed.tools)) tools = parsed.tools.map(String);
        if (Array.isArray(parsed.skills)) skills = parsed.skills.map(String);
        if (parsed.fallback) fallback = true;
        text = text.replace(codeBlockMatch[0], "").trim();
        hasValidJson = true;
      } catch (e) {}
    }

    if (!hasValidJson) {
      const candidates = extractBalancedJsonObjects(text);
      for (let i = candidates.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(candidates[i]);
          if (
            parsed &&
            typeof parsed === "object" &&
            (Array.isArray(parsed.tools) ||
              Array.isArray(parsed.skills) ||
              parsed.fallback)
          ) {
            if (Array.isArray(parsed.tools)) tools = parsed.tools.map(String);
            if (Array.isArray(parsed.skills))
              skills = parsed.skills.map(String);
            if (parsed.fallback) fallback = true;
            text = text.replace(candidates[i], "").trim();
            hasValidJson = true;
            break;
          }
        } catch (e) {}
      }
    }

    if (!hasValidJson) {
      const openCodeBlock = text.match(/```[\s\S]*$/);
      if (openCodeBlock) {
        text = text.replace(openCodeBlock[0], "").trim();
      } else {
        const afterThink = text.lastIndexOf("</think>");
        if (afterThink !== -1) {
          const remainder = text.slice(afterThink + 8).trimStart();
          if (remainder.startsWith("{")) {
            text = text.slice(0, afterThink + 8).trim();
          }
        } else if (text.trimStart().startsWith("{")) {
          text = "";
        }
      }
    }

    text = text
      .replace(/<\/?(?:think|thought|reason|reasoning)>/gi, "")
      .trim();
    return { text, tools, skills, hasValidJson, fallback };
  });

  $effect(() => {
    if (compact) {
      return;
    }
    if (status === "routing") {
      if (!userInteracted) isOpen = true;
      return;
    }
    if (isRouter) {
      if (!userInteracted) isOpen = false;
      return;
    }
    if (streaming && !thinkingDone) {
      if (!userInteracted) isOpen = true;
      return;
    } else if (thinkingDone && streaming) {
      if (!userInteracted && isOpen) {
        isOpen = false;
      }
    } else if (!streaming && (thinkingDone === false || !hasMainContent)) {
      if (!userInteracted) isOpen = true;
    }
  });

  function toggleOpen() {
    userInteracted = true;
    isOpen = !isOpen;
  }
</script>

{#if status === "routing" || isRouter || thinkingContent !== undefined}
  <div class="my-1 text-xs">
    <button
      type="button"
      onclick={toggleOpen}
      aria-expanded={isOpen}
      class="flex w-full items-center gap-1 text-fg-muted transition-colors hover:text-fg font-medium cursor-pointer"
    >
      <ChevronRight
        size={14}
        class="shrink-0 transition-transform duration-200 {isOpen
          ? 'rotate-90'
          : ''}"
      />
      <div class="flex min-w-0 flex-1 items-center gap-1.5">
        {#if status === "routing" || isRouter}
          <Toolbox
            size={13}
            class="shrink-0 {status === 'routing' || (streaming && !thinkingDone)
              ? 'animate-pulse text-accent'
              : 'text-fg-subtle'}"
          />
        {:else}
          <Brain
            size={13}
            class="shrink-0 {status === 'routing' || (streaming && !thinkingDone)
              ? 'animate-pulse text-accent'
              : 'text-fg-subtle'}"
          />
        {/if}
        <span class="shrink-0">
          {#if status === "routing"}
            Selecting tools & skills...
          {:else if isRouter}
            Selected tools & skills
          {:else if streaming && !thinkingDone}
            Thinking
          {:else}
            Thought process {#if thinkingDone === false}
              (interrupted){/if}
          {/if}
        </span>
        {#if liveThinkingPreview}
          <span class="text-fg-subtle/60 shrink-0">·</span>
          <LiveThinkingLine content={displayThinkingContent} />
        {/if}
      </div>
    </button>

    {#if !isOpen && (status === "routing" || isRouter) && parsedRouterInfo && (parsedRouterInfo.tools.length > 0 || parsedRouterInfo.skills.length > 0)}
      <div class="mt-1.5 pl-5 flex flex-wrap items-center gap-1.5">
        {#each parsedRouterInfo.tools as tool}
          <span
            class="inline-flex items-center rounded bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-accent border border-accent/20"
          >
            {formatToolName(tool)}
          </span>
        {/each}
        {#each parsedRouterInfo.skills as skill}
          <span
            class="inline-flex items-center rounded bg-important/10 px-1.5 py-0.5 text-[10px] font-medium text-important border border-important/20"
          >
            {skill}
          </span>
        {/each}
      </div>
    {/if}

    {#if isOpen}
      <div transition:slide={{ duration: 200 }}>
        <ScrollFadeBox
          fadeTone="elevated"
          dataAttr="thinking-body"
          autoStickToBottom={isActivelyThinking || status === "routing"}
          watchKey={displayThinkingContent.length + (routerOutput?.length ?? 0)}
          wrapperClass="mt-1.5 ml-1.5 border-l-2 border-line/50"
          scrollClass="max-h-60 pl-4 pr-2 text-[11px] leading-relaxed text-fg-muted"
          contentClass="py-1"
        >
          {#if status === "routing" || isRouter}
            {#if parsedRouterInfo}
              {#if parsedRouterInfo.fallback}
                <div class="mb-1.5 rounded border border-warning/30 bg-warning/10 px-2 py-1 text-[10px] text-warning">
                  Router pre-pass fell back to all enabled tools and skills.
                </div>
              {/if}
              {#if parsedRouterInfo.text}
                <Markdown
                  content={parsedRouterInfo.text}
                  streaming={status === "routing"}
                  class="text-[11px]"
                />
              {/if}
              {#if parsedRouterInfo.tools.length > 0 || parsedRouterInfo.skills.length > 0}
                <div class="mt-2 flex flex-col gap-1.5">
                  {#if parsedRouterInfo.tools.length > 0}
                    <div class="flex items-center gap-2">
                      <span
                        class="text-[10px] text-fg-muted font-medium uppercase tracking-wider"
                        >Tools:</span
                      >
                      <div class="flex flex-wrap gap-1">
                        {#each parsedRouterInfo.tools as tool}
                          <span
                            class="inline-flex items-center rounded bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-accent border border-accent/20"
                          >
                            {formatToolName(tool)}
                          </span>
                        {/each}
                      </div>
                    </div>
                  {/if}
                  {#if parsedRouterInfo.skills.length > 0}
                    <div class="flex items-center gap-2">
                      <span
                        class="text-[10px] text-fg-muted font-medium uppercase tracking-wider"
                        >Skills:</span
                      >
                      <div class="flex flex-wrap gap-1">
                        {#each parsedRouterInfo.skills as skill}
                          <span
                            class="inline-flex items-center rounded bg-important/10 px-1.5 py-0.5 text-[10px] font-medium text-important border border-important/20"
                          >
                            {skill}
                          </span>
                        {/each}
                      </div>
                    </div>
                  {/if}
                </div>
              {:else if parsedRouterInfo.hasValidJson || status !== "routing"}
                <div class="mt-1 italic text-fg-subtle text-[10px]">
                  No tools or skills selected.
                </div>
              {/if}
            {:else}
              <div class="italic text-fg-subtle">
                Evaluating tools and skills catalog...
              </div>
            {/if}
          {:else}
            <Markdown
              content={displayThinkingContent ?? ""}
              streaming={streaming && !thinkingDone}
              class="text-[11px]"
            />
          {/if}
        </ScrollFadeBox>
      </div>
    {/if}
  </div>
{/if}

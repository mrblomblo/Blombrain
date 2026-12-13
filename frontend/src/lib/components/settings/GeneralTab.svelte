<script lang="ts">
  import type {
    AutoNameMode,
    ToolRoutingMode,
    CtxOverflowBehavior,
    ReasoningInjectionMode,
  } from "../../api";
  import { settingsStore } from "../../stores/settings.svelte";
  import {
    AUTO_NAME_MODE_OPTIONS,
    TOOL_ROUTING_MODE_OPTIONS,
    OVERFLOW_BEHAVIOR_OPTIONS,
    REASONING_INJECTION_OPTIONS,
  } from "../../utils/generalSettingsHelpers";
  import Dropdown from "../ui/Dropdown.svelte";
  import ModelDropdown from "../ui/ModelDropdown.svelte";
  import ToggleSwitch from "../ui/ToggleSwitch.svelte";
  import NetworkSettingsSection from "./general/NetworkSettingsSection.svelte";
  import SubagentsSettingsSection from "./general/SubagentsSettingsSection.svelte";
  import SandboxSettingsSection from "./general/SandboxSettingsSection.svelte";
  import WebAccessSettingsSection from "./general/WebAccessSettingsSection.svelte";
  import BackupRestoreSection from "./general/BackupRestoreSection.svelte";
  import { RefreshCw } from "@lucide/svelte";
</script>

<div class="flex flex-col gap-6">
  <!-- Auto Chat Naming Section -->
  <div
    class="rounded-lg border border-line bg-bg-elevated p-4 flex flex-col gap-4"
  >
    <div class="border-b border-line pb-3">
      <h3 class="text-sm font-semibold text-fg">Auto Chat Naming</h3>
      <p class="text-xs text-fg-subtle mt-0.5">
        Choose how new chat conversation titles are generated.
      </p>
    </div>

    <div class="flex flex-col gap-1">
      <label
        for="auto-name-mode-select"
        class="text-xs font-medium text-fg-muted"
      >
        Naming Mode
      </label>
      <Dropdown
        id="auto-name-mode-select"
        value={settingsStore.autoNameMode}
        options={AUTO_NAME_MODE_OPTIONS}
        onchange={(val) =>
          settingsStore.update({
            autoNameMode: val as AutoNameMode,
          })}
      />
    </div>

    {#if settingsStore.autoNameMode === "designated_model"}
      <div class="flex flex-col gap-1">
        <label
          for="auto-name-model-select"
          class="text-xs font-medium text-fg-muted"
        >
          Designated Model
        </label>
        <ModelDropdown
          id="auto-name-model-select"
          value={settingsStore.autoNameModel ?? undefined}
          placeholder="Select a model..."
          onchange={(val) =>
            settingsStore.update({
              autoNameModel: val || null,
            })}
        />
      </div>
    {/if}
  </div>

  <!-- Context Window & Prompt Management Section -->
  <div
    class="rounded-lg border border-line bg-bg-elevated p-4 flex flex-col gap-5"
  >
    <div class="border-b border-line pb-3">
      <h3 class="text-sm font-semibold text-fg">
        Context Window & Prompt Management
      </h3>
      <p class="text-xs text-fg-subtle mt-0.5">
        Configure how conversation context, reasoning tokens, and pre-pass tool
        routing are managed.
      </p>
    </div>

    <!-- Context-Scoped Tool Routing -->
    <div class="flex flex-col gap-2">
      <div>
        <h4 class="text-xs font-semibold text-fg">
          Context-Scoped Tool Routing
        </h4>
        <p class="text-[11px] text-fg-subtle mt-0.5">
          Run a lightweight pre-pass model to filter out irrelevant tool and
          skill descriptions before sending the prompt to the primary chat
          model. When set to Disabled, the pre-pass is skipped completely and
          all enabled schemas are sent directly.
        </p>
      </div>

      <div class="flex flex-col gap-1">
        <label
          for="tool-routing-mode-select"
          class="text-xs font-medium text-fg-muted"
        >
          Routing Pre-pass Mode
        </label>
        <Dropdown
          id="tool-routing-mode-select"
          value={settingsStore.toolRoutingMode}
          options={TOOL_ROUTING_MODE_OPTIONS}
          onchange={(val) =>
            settingsStore.update({
              toolRoutingMode: val as ToolRoutingMode,
            })}
        />
      </div>

      {#if settingsStore.toolRoutingMode === "designated_model"}
        <div class="flex flex-col gap-1 mt-1">
          <label
            for="tool-routing-model-select"
            class="text-xs font-medium text-fg-muted"
          >
            Designated Router Model
          </label>
          <ModelDropdown
            id="tool-routing-model-select"
            value={settingsStore.toolRoutingModel ?? undefined}
            placeholder="Select a fast router model..."
            onchange={(val) =>
              settingsStore.update({
                toolRoutingModel: val || null,
              })}
          />
        </div>
      {/if}
    </div>

    <div class="h-px bg-line/60"></div>

    <!-- Context Overflow Behavior -->
    <div class="flex flex-col gap-2">
      <div>
        <h4 class="text-xs font-semibold text-fg">Context Overflow Behavior</h4>
        <p class="text-[11px] text-fg-subtle mt-0.5">
          Choose default behavior when a conversation exceeds the model's
          maximum context length.
        </p>
      </div>

      <div class="flex flex-col gap-1">
        <label
          for="ctx-overflow-behavior-select"
          class="text-xs font-medium text-fg-muted"
        >
          Default Overflow Strategy
        </label>
        <Dropdown
          id="ctx-overflow-behavior-select"
          value={settingsStore.ctxOverflowBehavior}
          options={OVERFLOW_BEHAVIOR_OPTIONS}
          onchange={(val) =>
            settingsStore.update({
              ctxOverflowBehavior: val as CtxOverflowBehavior,
            })}
        />
      </div>
    </div>

    <div class="h-px bg-line/60"></div>

    <!-- Reasoning Context Injection -->
    <div class="flex flex-col gap-2">
      <div>
        <h4 class="text-xs font-semibold text-fg">
          Reasoning Context Injection
        </h4>
        <p class="text-[11px] text-fg-subtle mt-0.5">
          Control how reasoning blocks (&lt;think&gt;...&lt;/think&gt;) from
          past assistant turns are included in prompt history.
        </p>
      </div>

      <div class="flex flex-col gap-1">
        <label
          for="reasoning-injection-mode-select"
          class="text-xs font-medium text-fg-muted"
        >
          Reasoning Injection Strategy
        </label>
        <Dropdown
          id="reasoning-injection-mode-select"
          value={settingsStore.reasoningInjectionMode}
          options={REASONING_INJECTION_OPTIONS}
          onchange={(val) =>
            settingsStore.update({
              reasoningInjectionMode: val as ReasoningInjectionMode,
            })}
        />
      </div>
    </div>
  </div>

  <NetworkSettingsSection />

  <SubagentsSettingsSection />

  <!-- Loop Detection Section -->
  <div
    class="rounded-lg border border-line bg-bg-elevated p-4 flex flex-col gap-4"
  >
    <div class="flex items-center justify-between gap-4 border-b border-line pb-3">
      <div class="flex items-center gap-2 min-w-0">
        <RefreshCw size={16} class="text-accent shrink-0" />
        <div class="min-w-0">
          <h3 class="text-sm font-semibold text-fg">Loop Detection</h3>
          <p class="text-xs text-fg-subtle mt-0.5">
            Automatically catch repetition loops (reasoning, output, tool arguments, and repeated tool cycles), clear the looped pass, and restart cleanly across main chats and subagents.
          </p>
        </div>
      </div>
      <ToggleSwitch
        id="loop-detection-enabled-toggle"
        checked={settingsStore.loopDetectionEnabled}
        onchange={(checked) =>
          settingsStore.update({ loopDetectionEnabled: checked })}
        label="Enable loop detection"
      />
    </div>

    {#if settingsStore.loopDetectionEnabled}
      <div class="flex flex-col gap-1">
        <label
          for="loop-detection-sensitivity"
          class="text-xs font-medium text-fg-muted"
        >
          Sensitivity
        </label>
        <Dropdown
          id="loop-detection-sensitivity"
          value={settingsStore.loopDetectionSensitivity}
          options={[
            { value: "relaxed", label: "Relaxed (fewer interruptions, longer loops before tripping)" },
            { value: "balanced", label: "Balanced (Recommended)" },
            { value: "strict", label: "Strict (catches repetition faster)" },
          ]}
          onchange={(val) =>
            void settingsStore.update({
              loopDetectionSensitivity:
                val === "strict" || val === "relaxed" ? val : "balanced",
            })}
        />
        <p class="text-[11px] text-fg-subtle">
          Retries up to 3 times per pass (8 per turn) before stopping gracefully.
        </p>
      </div>
    {/if}
  </div>

  <SandboxSettingsSection />

  <WebAccessSettingsSection />

  <BackupRestoreSection />
</div>

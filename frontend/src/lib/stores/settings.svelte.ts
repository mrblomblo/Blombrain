import {
  fetchGlobalSettings,
  updateGlobalSettings,
  type AutoNameMode,
  type ToolRoutingMode,
  type CtxOverflowBehavior,
  type ReasoningInjectionMode,
  type SpeechProviderType,
  type SpeechDeviceType,
} from "../api";
import type { SandboxProviderMode } from "../types";
import { themeStore, type ThemeName } from "../theme.svelte";

class SettingsStore {
  userName = $state("You");
  userAvatar = $state<string | null>(null);
  theme = $state<ThemeName>("autumn");
  autoNameMode = $state<AutoNameMode>("first_words");
  autoNameModel = $state<string | null>(null);
  toolRoutingMode = $state<ToolRoutingMode>("off");
  toolRoutingModel = $state<string | null>(null);
  ctxOverflowBehavior = $state<CtxOverflowBehavior>("truncate_middle");
  reasoningInjectionMode = $state<ReasoningInjectionMode>("all");
  networkToolsEnabled = $state<boolean>(false);
  artifactNetworkEnabled = $state<boolean>(false);
  disabledBuiltInTools = $state<string[]>([]);
  memoryEnabled = $state<boolean>(true);
  crossChatRecallEnabled = $state<boolean>(true);
  crossChatIncludeArchived = $state<boolean>(false);
  embeddingModel = $state<string | null>(null);
  sttProvider = $state<SpeechProviderType>("browser");
  sttEndpoint = $state<string | null>(null);
  sttModel = $state<string | null>(null);
  sttDevice = $state<SpeechDeviceType>("cpu");
  ttsProvider = $state<SpeechProviderType>("browser");
  ttsEndpoint = $state<string | null>(null);
  ttsModel = $state<string | null>(null);
  ttsVoice = $state<string | null>(null);
  ttsDevice = $state<SpeechDeviceType>("cpu");
  speechIdleTimeoutSec = $state<number>(60);
  webEnabled = $state<boolean>(false);
  webHost = $state<string>("127.0.0.1");
  webPort = $state<number>(4300);
  sandboxProvider = $state<SandboxProviderMode>("auto");
  sandboxDockerImage = $state<string>("alpine:3.21");
  sandboxAllowUnsandboxed = $state<boolean>(false);
  subagentsEnabled = $state<boolean>(false);
  subagentMaxConcurrent = $state<number>(2);
  subagentMaxToolRounds = $state<number>(60);
  mainModelMaxToolRounds = $state<number>(1000);
  subagentTimeoutSec = $state<number>(0);
  subagentAllowedModels = $state<string[]>([]);
  subagentDefaultModel = $state<string | null>(null);
  subagentAllowMcp = $state<boolean>(true);
  loopDetectionEnabled = $state<boolean>(true);
  loopDetectionSensitivity = $state<"relaxed" | "balanced" | "strict">("balanced");
  loaded = $state(false);

  async init() {
    try {
      const data = await fetchGlobalSettings();
      this.userName = data.userName;
      this.userAvatar = data.userAvatar;
      this.theme = data.theme as ThemeName;
      this.autoNameMode = data.autoNameMode ?? "first_words";
      this.autoNameModel = data.autoNameModel ?? null;
      this.toolRoutingMode = data.toolRoutingMode ?? "off";
      this.toolRoutingModel = data.toolRoutingModel ?? null;
      this.ctxOverflowBehavior = data.ctxOverflowBehavior ?? "truncate_middle";
      this.reasoningInjectionMode = data.reasoningInjectionMode ?? "all";
      this.networkToolsEnabled = !!data.networkToolsEnabled;
      this.artifactNetworkEnabled = !!data.artifactNetworkEnabled;
      this.disabledBuiltInTools = Array.isArray(data.disabledBuiltInTools) ? data.disabledBuiltInTools : [];
      this.memoryEnabled = data.memoryEnabled !== undefined ? !!data.memoryEnabled : true;
      this.crossChatRecallEnabled = data.crossChatRecallEnabled !== undefined ? !!data.crossChatRecallEnabled : true;
      this.crossChatIncludeArchived = !!data.crossChatIncludeArchived;
      this.embeddingModel = data.embeddingModel ?? null;
      this.sttProvider = data.sttProvider ?? "browser";
      this.sttEndpoint = data.sttEndpoint ?? null;
      this.sttModel = data.sttModel ?? null;
      this.sttDevice = data.sttDevice ?? "cpu";
      this.ttsProvider = data.ttsProvider ?? "browser";
      this.ttsEndpoint = data.ttsEndpoint ?? null;
      this.ttsModel = data.ttsModel ?? null;
      this.ttsVoice = data.ttsVoice ?? null;
      this.ttsDevice = data.ttsDevice ?? "cpu";
      this.speechIdleTimeoutSec = data.speechIdleTimeoutSec ?? 60;
      this.webEnabled = !!data.webEnabled;
      this.webHost = data.webHost ?? "127.0.0.1";
      this.webPort = data.webPort ?? 4300;
      this.sandboxProvider = data.sandboxProvider ?? "auto";
      this.sandboxDockerImage = data.sandboxDockerImage ?? "alpine:3.21";
      this.sandboxAllowUnsandboxed = !!data.sandboxAllowUnsandboxed;
      this.subagentsEnabled = !!data.subagentsEnabled;
      this.subagentMaxConcurrent = data.subagentMaxConcurrent ?? 2;
      this.subagentMaxToolRounds = data.subagentMaxToolRounds ?? 60;
      this.mainModelMaxToolRounds = data.mainModelMaxToolRounds ?? 1000;
      this.subagentTimeoutSec = data.subagentTimeoutSec ?? 0;
      this.subagentAllowedModels = Array.isArray(data.subagentAllowedModels) ? data.subagentAllowedModels : [];
      this.subagentDefaultModel = data.subagentDefaultModel ?? null;
      this.subagentAllowMcp = data.subagentAllowMcp !== undefined ? !!data.subagentAllowMcp : true;
      this.loopDetectionEnabled = data.loopDetectionEnabled !== undefined ? !!data.loopDetectionEnabled : true;
      this.loopDetectionSensitivity =
        data.loopDetectionSensitivity === "strict" || data.loopDetectionSensitivity === "relaxed"
          ? data.loopDetectionSensitivity
          : "balanced";
      themeStore.set(this.theme);
      this.loaded = true;
    } catch (err) {
      console.error("Failed to load settings from server:", err);
    }
  }

  async update(
    patch: Partial<{
      userName: string;
      userAvatar: string | null;
      theme: ThemeName;
      autoNameMode: AutoNameMode;
      autoNameModel: string | null;
      toolRoutingMode: ToolRoutingMode;
      toolRoutingModel: string | null;
      ctxOverflowBehavior: CtxOverflowBehavior;
      reasoningInjectionMode: ReasoningInjectionMode;
      networkToolsEnabled: boolean;
      artifactNetworkEnabled: boolean;
      disabledBuiltInTools: string[];
      memoryEnabled: boolean;
      crossChatRecallEnabled: boolean;
      crossChatIncludeArchived: boolean;
      embeddingModel: string | null;
      sttProvider: SpeechProviderType;
      sttEndpoint: string | null;
      sttModel: string | null;
      sttDevice: SpeechDeviceType;
      ttsProvider: SpeechProviderType;
      ttsEndpoint: string | null;
      ttsModel: string | null;
      ttsVoice: string | null;
      ttsDevice: SpeechDeviceType;
      speechIdleTimeoutSec: number;
      webEnabled: boolean;
      webHost: string;
      webPort: number;
      sandboxProvider: SandboxProviderMode;
      sandboxDockerImage: string;
      sandboxAllowUnsandboxed: boolean;
      subagentsEnabled: boolean;
      subagentMaxConcurrent: number;
      subagentMaxToolRounds: number;
      subagentTimeoutSec: number;
      subagentAllowedModels: string[];
      subagentDefaultModel: string | null;
      subagentAllowMcp: boolean;
      loopDetectionEnabled: boolean;
      loopDetectionSensitivity: "relaxed" | "balanced" | "strict";
      password?: string;
      currentPassword?: string;
    }>,
  ) {
    const rollbacks: Array<() => void> = [];
    const applyKey = <
      K extends Exclude<keyof typeof patch, "password" | "currentPassword">
    >(
      key: K,
      onApply?: (val: NonNullable<(typeof patch)[K]>) => void,
    ) => {
      const next = patch[key];
      if (next === undefined) return;
      const store = this as Record<string, unknown>;
      const prevRaw = store[key];
      const prevVal = Array.isArray(prevRaw) ? [...prevRaw] : prevRaw;
      const appliedVal = Array.isArray(next) ? [...next] : next;
      store[key] = appliedVal;
      onApply?.(appliedVal as NonNullable<(typeof patch)[K]>);
      rollbacks.push(() => {
        if (store[key] === appliedVal) {
          store[key] = prevVal;
          onApply?.(prevVal as NonNullable<(typeof patch)[K]>);
        }
      });
    };

    applyKey("userName");
    applyKey("userAvatar");
    applyKey("theme", (t) => themeStore.set(t));
    applyKey("autoNameMode");
    applyKey("autoNameModel");
    applyKey("toolRoutingMode");
    applyKey("toolRoutingModel");
    applyKey("ctxOverflowBehavior");
    applyKey("reasoningInjectionMode");
    applyKey("networkToolsEnabled");
    applyKey("artifactNetworkEnabled");
    applyKey("disabledBuiltInTools");
    applyKey("memoryEnabled");
    applyKey("crossChatRecallEnabled");
    applyKey("crossChatIncludeArchived");
    applyKey("embeddingModel");
    applyKey("sttProvider");
    applyKey("sttEndpoint");
    applyKey("sttModel");
    applyKey("sttDevice");
    applyKey("ttsProvider");
    applyKey("ttsEndpoint");
    applyKey("ttsModel");
    applyKey("ttsVoice");
    applyKey("ttsDevice");
    applyKey("speechIdleTimeoutSec");
    applyKey("webEnabled");
    applyKey("webHost");
    applyKey("webPort");
    applyKey("sandboxProvider");
    applyKey("sandboxDockerImage");
    applyKey("sandboxAllowUnsandboxed");
    applyKey("subagentsEnabled");
    applyKey("subagentMaxConcurrent");
    applyKey("subagentMaxToolRounds");
    applyKey("subagentTimeoutSec");
    applyKey("subagentAllowedModels");
    applyKey("subagentDefaultModel");
    applyKey("subagentAllowMcp");
    applyKey("loopDetectionEnabled");
    applyKey("loopDetectionSensitivity");

    try {
      await updateGlobalSettings(patch);
    } catch (err) {
      for (const rollback of rollbacks) {
        rollback();
      }
      console.error("Failed to persist settings to server:", err);
      throw err;
    }
  }
}

export const settingsStore = new SettingsStore();

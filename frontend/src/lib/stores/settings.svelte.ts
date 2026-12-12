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
    }>,
  ) {
    const prev = {
      userName: this.userName,
      userAvatar: this.userAvatar,
      theme: this.theme,
      autoNameMode: this.autoNameMode,
      autoNameModel: this.autoNameModel,
      toolRoutingMode: this.toolRoutingMode,
      toolRoutingModel: this.toolRoutingModel,
      ctxOverflowBehavior: this.ctxOverflowBehavior,
      reasoningInjectionMode: this.reasoningInjectionMode,
      networkToolsEnabled: this.networkToolsEnabled,
      artifactNetworkEnabled: this.artifactNetworkEnabled,
      disabledBuiltInTools: [...this.disabledBuiltInTools],
      memoryEnabled: this.memoryEnabled,
      crossChatRecallEnabled: this.crossChatRecallEnabled,
      crossChatIncludeArchived: this.crossChatIncludeArchived,
      embeddingModel: this.embeddingModel,
      sttProvider: this.sttProvider,
      sttEndpoint: this.sttEndpoint,
      sttModel: this.sttModel,
      sttDevice: this.sttDevice,
      ttsProvider: this.ttsProvider,
      ttsEndpoint: this.ttsEndpoint,
      ttsModel: this.ttsModel,
      ttsVoice: this.ttsVoice,
      ttsDevice: this.ttsDevice,
      speechIdleTimeoutSec: this.speechIdleTimeoutSec,
      webEnabled: this.webEnabled,
      webHost: this.webHost,
      webPort: this.webPort,
      sandboxProvider: this.sandboxProvider,
      sandboxDockerImage: this.sandboxDockerImage,
      sandboxAllowUnsandboxed: this.sandboxAllowUnsandboxed,
      subagentsEnabled: this.subagentsEnabled,
      subagentMaxConcurrent: this.subagentMaxConcurrent,
      subagentMaxToolRounds: this.subagentMaxToolRounds,
      subagentTimeoutSec: this.subagentTimeoutSec,
      subagentAllowedModels: [...this.subagentAllowedModels],
      subagentDefaultModel: this.subagentDefaultModel,
      subagentAllowMcp: this.subagentAllowMcp,
      loopDetectionEnabled: this.loopDetectionEnabled,
      loopDetectionSensitivity: this.loopDetectionSensitivity,
    };

    if (patch.userName !== undefined) this.userName = patch.userName;
    if (patch.userAvatar !== undefined) this.userAvatar = patch.userAvatar;
    if (patch.theme !== undefined) {
      this.theme = patch.theme;
      themeStore.set(patch.theme);
    }
    if (patch.autoNameMode !== undefined) this.autoNameMode = patch.autoNameMode;
    if (patch.autoNameModel !== undefined) this.autoNameModel = patch.autoNameModel;
    if (patch.toolRoutingMode !== undefined) this.toolRoutingMode = patch.toolRoutingMode;
    if (patch.toolRoutingModel !== undefined) this.toolRoutingModel = patch.toolRoutingModel;
    if (patch.ctxOverflowBehavior !== undefined) this.ctxOverflowBehavior = patch.ctxOverflowBehavior;
    if (patch.reasoningInjectionMode !== undefined) this.reasoningInjectionMode = patch.reasoningInjectionMode;
    if (patch.networkToolsEnabled !== undefined) this.networkToolsEnabled = patch.networkToolsEnabled;
    if (patch.artifactNetworkEnabled !== undefined) this.artifactNetworkEnabled = patch.artifactNetworkEnabled;
    if (patch.disabledBuiltInTools !== undefined) this.disabledBuiltInTools = patch.disabledBuiltInTools;
    if (patch.memoryEnabled !== undefined) this.memoryEnabled = patch.memoryEnabled;
    if (patch.crossChatRecallEnabled !== undefined) this.crossChatRecallEnabled = patch.crossChatRecallEnabled;
    if (patch.crossChatIncludeArchived !== undefined) this.crossChatIncludeArchived = patch.crossChatIncludeArchived;
    if (patch.embeddingModel !== undefined) this.embeddingModel = patch.embeddingModel;
    if (patch.sttProvider !== undefined) this.sttProvider = patch.sttProvider;
    if (patch.sttEndpoint !== undefined) this.sttEndpoint = patch.sttEndpoint;
    if (patch.sttModel !== undefined) this.sttModel = patch.sttModel;
    if (patch.sttDevice !== undefined) this.sttDevice = patch.sttDevice;
    if (patch.ttsProvider !== undefined) this.ttsProvider = patch.ttsProvider;
    if (patch.ttsEndpoint !== undefined) this.ttsEndpoint = patch.ttsEndpoint;
    if (patch.ttsModel !== undefined) this.ttsModel = patch.ttsModel;
    if (patch.ttsVoice !== undefined) this.ttsVoice = patch.ttsVoice;
    if (patch.ttsDevice !== undefined) this.ttsDevice = patch.ttsDevice;
    if (patch.speechIdleTimeoutSec !== undefined) this.speechIdleTimeoutSec = patch.speechIdleTimeoutSec;
    if (patch.webEnabled !== undefined) this.webEnabled = patch.webEnabled;
    if (patch.webHost !== undefined) this.webHost = patch.webHost;
    if (patch.webPort !== undefined) this.webPort = patch.webPort;
    if (patch.sandboxProvider !== undefined) this.sandboxProvider = patch.sandboxProvider;
    if (patch.sandboxDockerImage !== undefined) this.sandboxDockerImage = patch.sandboxDockerImage;
    if (patch.sandboxAllowUnsandboxed !== undefined) this.sandboxAllowUnsandboxed = patch.sandboxAllowUnsandboxed;
    if (patch.subagentsEnabled !== undefined) this.subagentsEnabled = patch.subagentsEnabled;
    if (patch.subagentMaxConcurrent !== undefined) this.subagentMaxConcurrent = patch.subagentMaxConcurrent;
    if (patch.subagentMaxToolRounds !== undefined) this.subagentMaxToolRounds = patch.subagentMaxToolRounds;
    if (patch.subagentTimeoutSec !== undefined) this.subagentTimeoutSec = patch.subagentTimeoutSec;
    if (patch.subagentAllowedModels !== undefined) this.subagentAllowedModels = [...patch.subagentAllowedModels];
    if (patch.subagentDefaultModel !== undefined) this.subagentDefaultModel = patch.subagentDefaultModel;
    if (patch.subagentAllowMcp !== undefined) this.subagentAllowMcp = patch.subagentAllowMcp;
    if (patch.loopDetectionEnabled !== undefined) this.loopDetectionEnabled = patch.loopDetectionEnabled;
    if (patch.loopDetectionSensitivity !== undefined) this.loopDetectionSensitivity = patch.loopDetectionSensitivity;

    try {
      await updateGlobalSettings(patch);
    } catch (err) {
      this.userName = prev.userName;
      this.userAvatar = prev.userAvatar;
      this.theme = prev.theme;
      themeStore.set(prev.theme);
      this.autoNameMode = prev.autoNameMode;
      this.autoNameModel = prev.autoNameModel;
      this.toolRoutingMode = prev.toolRoutingMode;
      this.toolRoutingModel = prev.toolRoutingModel;
      this.ctxOverflowBehavior = prev.ctxOverflowBehavior;
      this.reasoningInjectionMode = prev.reasoningInjectionMode;
      this.networkToolsEnabled = prev.networkToolsEnabled;
      this.artifactNetworkEnabled = prev.artifactNetworkEnabled;
      this.disabledBuiltInTools = prev.disabledBuiltInTools;
      this.memoryEnabled = prev.memoryEnabled;
      this.crossChatRecallEnabled = prev.crossChatRecallEnabled;
      this.crossChatIncludeArchived = prev.crossChatIncludeArchived;
      this.embeddingModel = prev.embeddingModel;
      this.sttProvider = prev.sttProvider;
      this.sttEndpoint = prev.sttEndpoint;
      this.sttModel = prev.sttModel;
      this.sttDevice = prev.sttDevice;
      this.ttsProvider = prev.ttsProvider;
      this.ttsEndpoint = prev.ttsEndpoint;
      this.ttsModel = prev.ttsModel;
      this.ttsVoice = prev.ttsVoice;
      this.ttsDevice = prev.ttsDevice;
      this.speechIdleTimeoutSec = prev.speechIdleTimeoutSec;
      this.webEnabled = prev.webEnabled;
      this.webHost = prev.webHost;
      this.webPort = prev.webPort;
      this.sandboxProvider = prev.sandboxProvider;
      this.sandboxDockerImage = prev.sandboxDockerImage;
      this.sandboxAllowUnsandboxed = prev.sandboxAllowUnsandboxed;
      this.subagentsEnabled = prev.subagentsEnabled;
      this.subagentMaxConcurrent = prev.subagentMaxConcurrent;
      this.subagentMaxToolRounds = prev.subagentMaxToolRounds;
      this.subagentTimeoutSec = prev.subagentTimeoutSec;
      this.subagentAllowedModels = prev.subagentAllowedModels;
      this.subagentDefaultModel = prev.subagentDefaultModel;
      this.subagentAllowMcp = prev.subagentAllowMcp;
      this.loopDetectionEnabled = prev.loopDetectionEnabled;
      this.loopDetectionSensitivity = prev.loopDetectionSensitivity;
      console.error("Failed to persist settings to server:", err);
      throw err;
    }
  }
}

export const settingsStore = new SettingsStore();

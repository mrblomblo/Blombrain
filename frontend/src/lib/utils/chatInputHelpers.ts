import type {
  BuiltInToolInfo,
  McpServerInfo,
  McpToolInfo,
  PromptTemplateInfo,
  SessionFileItem,
  SkillInfo,
  SlashToolSelection,
  WorkspaceApprovalMode,
} from "../types.js";

export const APPROVAL_MODE_OPTIONS: ReadonlyArray<{
  value: WorkspaceApprovalMode;
  label: string;
  shortLabel: string;
  description: string;
}> = [
  {
    value: "ask",
    label: "Always Ask",
    shortLabel: "Ask",
    description: "Confirm file edits and shell commands",
  },
  {
    value: "auto",
    label: "Ask for Commands",
    shortLabel: "Commands",
    description: "Auto-approve file edits; ask for commands",
  },
  {
    value: "never",
    label: "Auto-Approve All",
    shortLabel: "Auto All",
    description: "Skip approval prompts in this chat only",
  },
];

export const REASONING_CAPABLE_API_TYPES = new Set([
  "openai",
  "lmstudio",
  "ollama",
]);

export const REASONING_OPTIONS = [
  { value: "", label: "Model Default", shortLabel: "" },
  { value: "no", label: "Off", shortLabel: "Off" },
  { value: "yes", label: "On", shortLabel: "On" },
  { value: "low", label: "Low", shortLabel: "Low" },
  { value: "medium", label: "Medium", shortLabel: "Med" },
  { value: "high", label: "High", shortLabel: "High" },
  { value: "xhigh", label: "Extra High", shortLabel: "XHigh" },
] as const;

export function formatReasoningLabel(val?: string | null): string {
  if (!val) return "";
  const lower = val.toLowerCase();
  const found = REASONING_OPTIONS.find((o) => o.value === lower);
  if (found) return found.label;
  return val;
}

export function getReasoningShortLabel(val?: string | null): string {
  const lower = (val || "").toLowerCase();
  const found = REASONING_OPTIONS.find((o) => o.value === lower);
  return found?.shortLabel ?? "";
}

export type SlashCatalogItem = {
  key: string;
  kind: SlashToolSelection["kind"];
  id: string;
  name: string;
  badge: string;
  description: string;
  isDisabled: boolean;
};

export interface BuildSlashCatalogInput {
  promptTemplates?: PromptTemplateInfo[];
  builtInTools?: BuiltInToolInfo[];
  skills?: SkillInfo[];
  mcpServers?: McpServerInfo[];
  mcpTools?: McpToolInfo[];
  conversationToolsEnabled: boolean;
  disabledBuiltInTools: string[];
  networkToolsEnabled: boolean;
  subagentsEnabled: boolean;
  conversationExcludedSkills: string[];
  conversationExcludedMcps: string[];
}

export function buildSlashCatalog(
  input: BuildSlashCatalogInput,
): SlashCatalogItem[] {
  const items: SlashCatalogItem[] = [];
  const disabledBuiltIn = new Set(input.disabledBuiltInTools);

  for (const tpl of input.promptTemplates ?? []) {
    items.push({
      key: `prompt:${tpl.id}`,
      kind: "prompt_template",
      id: tpl.id,
      name: tpl.name,
      badge: "Prompt",
      description: tpl.description || tpl.content,
      isDisabled: false,
    });
  }

  for (const t of input.builtInTools ?? []) {
    items.push({
      key: `builtin:${t.name}`,
      kind: "builtin_tool",
      id: t.name,
      name: t.name,
      badge: "Tool",
      description: t.description,
      isDisabled:
        !input.conversationToolsEnabled ||
        disabledBuiltIn.has(t.name) ||
        (t.requiresNetwork && !input.networkToolsEnabled) ||
        (t.name === "spawn_subagent" && !input.subagentsEnabled),
    });
  }

  for (const s of input.skills ?? []) {
    const isExcluded = input.conversationExcludedSkills.includes(s.id);
    items.push({
      key: `skill:${s.id}`,
      kind: "skill",
      id: s.id,
      name: s.name,
      badge: "Skill",
      description: s.summary || s.description || "Skill instructions",
      isDisabled: !input.conversationToolsEnabled || !s.isEnabled || isExcluded,
    });
  }

  const serverMap = new Map<string, boolean>();
  for (const srv of input.mcpServers ?? []) {
    const isExcluded = input.conversationExcludedMcps.includes(srv.id);
    const isSrvDisabled =
      !input.conversationToolsEnabled || !srv.isEnabled || isExcluded;
    serverMap.set(srv.id, isSrvDisabled);
    items.push({
      key: `mcp:${srv.id}`,
      kind: "mcp_server",
      id: srv.id,
      name: srv.name,
      badge: "MCP",
      description: srv.summary || srv.commandOrUrl,
      isDisabled: isSrvDisabled,
    });
  }

  for (const mt of input.mcpTools ?? []) {
    items.push({
      key: `mcptool:${mt.name}`,
      kind: "mcp_tool",
      id: mt.name,
      name: mt.name,
      badge: mt.serverName,
      description: mt.description || `MCP tool on ${mt.serverName}`,
      isDisabled:
        serverMap.get(mt.serverId) ?? !input.conversationToolsEnabled,
    });
  }

  return items;
}

export function triggerKeyOf(
  t: { from: number; type: string; query: string; quoted: boolean } | null,
): string | null {
  return t ? `${t.from}:${t.type}:${t.query}:${t.quoted}` : null;
}

export function filterAtItems(
  sessionFiles: SessionFileItem[],
  query: string,
  limit = 80,
): SessionFileItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return sessionFiles.slice(0, limit);
  return sessionFiles
    .filter(
      (f) =>
        f.name.toLowerCase().includes(q) ||
        f.subtitle.toLowerCase().includes(q),
    )
    .slice(0, limit);
}

export function filterSlashItems(
  slashCatalog: SlashCatalogItem[],
  query: string,
): SlashCatalogItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return slashCatalog;
  return slashCatalog.filter(
    (item) =>
      item.name.toLowerCase().includes(q) ||
      item.badge.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q),
  );
}

export function resolveActiveInjectedTools(
  tokens: string[],
  draftSlashTools: SlashToolSelection[],
  slashCatalog: SlashCatalogItem[],
): SlashToolSelection[] {
  const tokenSet = new Set(tokens.map((t) => t.toLowerCase()));
  const result: SlashToolSelection[] = [];
  const seen = new Set<string>();

  for (const sel of draftSlashTools) {
    if (tokenSet.has(sel.name.toLowerCase())) {
      const key = `${sel.kind}:${sel.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        result.push(sel);
      }
    }
  }

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    const match = slashCatalog.find((item) => item.name.toLowerCase() === lower);
    if (match) {
      const key = `${match.kind}:${match.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        result.push({ kind: match.kind, id: match.id, name: match.name });
      }
    }
  }

  return result;
}

export function removeSlashSelectionFromText(
  draftText: string,
  selectionName: string,
): string {
  const escaped = selectionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const quotedRe = new RegExp(`(^|\\s)\\/"${escaped}"\\s?`, "gi");
  const plainRe = new RegExp(`(^|\\s)\\/${escaped}(?=\\s|$)\\s?`, "gi");
  return draftText
    .replace(quotedRe, "$1")
    .replace(plainRe, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trimStart();
}

export interface MediaCapabilityFlags {
  canImage?: boolean;
  canAudio?: boolean;
  canVideo?: boolean;
}

const BASE_ALLOWED_UPLOAD_ACCEPTS: readonly string[] = [
  ".txt",
  ".md",
  ".pdf",
  ".py",
  ".ts",
  ".js",
  ".svelte",
  ".html",
  ".css",
  ".json",
  ".csv",
  ".c",
  ".cpp",
  ".rs",
  ".go",
  ".java",
  ".sh",
  ".yaml",
  ".yml",
  ".xml",
  ".doc",
  ".docx",
];

export function computeAllowedAccepts(caps?: MediaCapabilityFlags): string {
  const types = [...BASE_ALLOWED_UPLOAD_ACCEPTS];
  if (caps?.canImage) types.push("image/*");
  if (caps?.canAudio) types.push("audio/*");
  if (caps?.canVideo) types.push("video/*");
  return types.join(",");
}

export function getFileRejectionReason(
  file: { name: string; type: string },
  caps?: MediaCapabilityFlags,
): string {
  const mimeType = file.type.toLowerCase();
  if (mimeType.startsWith("image/") && !caps?.canImage) {
    return `"${file.name}" rejected (image input is not enabled for the selected model).`;
  }
  if (mimeType.startsWith("audio/") && !caps?.canAudio) {
    return `"${file.name}" rejected (audio input is not enabled for the selected model).`;
  }
  if (mimeType.startsWith("video/") && !caps?.canVideo) {
    return `"${file.name}" rejected (video input is not enabled for the selected model).`;
  }
  return `"${file.name}" has an unsupported file type.`;
}

export function isFileAllowed(
  file: { name: string; type: string },
  allowedAccepts: string,
): boolean {
  if (!allowedAccepts) return false;
  const rules = allowedAccepts.split(",").map((r) => r.trim().toLowerCase());
  const fileName = file.name.toLowerCase();
  const mimeType = file.type.toLowerCase();

  return rules.some((rule) => {
    if (rule.endsWith("/*")) {
      const prefix = rule.slice(0, -1);
      return mimeType.startsWith(prefix);
    } else if (rule.startsWith(".")) {
      return fileName.endsWith(rule);
    } else {
      return mimeType === rule;
    }
  });
}

export function decodeBase64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

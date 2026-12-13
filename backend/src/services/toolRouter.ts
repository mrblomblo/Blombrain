import { mcpManager, type McpToolDefinition } from "./mcp.js";
import { getAllSkills, getSkillFiles, getSkillScripts } from "./skills.js";
import type { SkillOut, SlashToolSelection } from "../types.js";
import db from "../db.js";
import { backendRegistry } from "../registry.js";
import { getAdapter } from "../adapters/index.js";
import { Readable } from "stream";

import { builtInToolRegistry, type BuiltInToolDefinition } from "./builtinTools/index.js";

export interface ToolRoutingResult {
  mcpTools: McpToolDefinition[];
  selectedSkills: SkillOut[];
  selectedBuiltInTools: BuiltInToolDefinition[];
}

/**
 * Extracts balanced `{ ... }` JSON object candidates from a string, ignoring braces inside string literals.
 */
function extractBalancedJsonObjects(str: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escapeNext = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (ch === "\\") {
      if (inString) escapeNext = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start !== -1) {
        results.push(str.slice(start, i + 1));
        start = -1;
      } else if (depth < 0) {
        depth = 0;
        start = -1;
      }
    }
  }
  return results;
}

export function parseRouterOutput(text: string): { tools: string[]; skills: string[] } {
  // 1. Strip any thinking/reasoning blocks first so braces inside <think> never pollute extraction
  let cleaned = text
    .replace(/<(?:think|thought|reason|reasoning)>[\s\S]*?<\/(?:think|thought|reason|reasoning)>/gi, "")
    .replace(/^[\s\S]*?<\/(?:think|thought|reason|reasoning)>/i, "")
    .trim();

  // If an unclosed <think> tag remains with no JSON after it, remove the leading tag line
  cleaned = cleaned.replace(/<(?:think|thought|reason|reasoning)>[\s\S]*$/i, "").trim();

  // 2. Unwrap fenced code blocks
  cleaned = cleaned.replace(/```(?:json)?([\s\S]*?)```/gi, "$1").trim();

  // 3. Try balanced JSON candidates from last to first, requiring array `tools` or `skills`
  const candidates = extractBalancedJsonObjects(cleaned);
  for (let i = candidates.length - 1; i >= 0; i--) {
    const candidate = candidates[i].replace(/,\s*([\]}])/g, "$1");
    try {
      const parsed = JSON.parse(candidate);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (Array.isArray(parsed.tools) || Array.isArray(parsed.skills))
      ) {
        const tools = Array.isArray(parsed.tools)
          ? parsed.tools.filter((t: any) => typeof t === "string" && t.trim()).map((t: string) => t.trim())
          : [];
        const skills = Array.isArray(parsed.skills)
          ? parsed.skills.filter((s: any) => typeof s === "string" && s.trim()).map((s: string) => s.trim())
          : [];
        return { tools, skills };
      }
    } catch { }
  }

  // 4. Fallback direct parse after cleaning trailing commas (still requires array tools or skills)
  const fallbackMatch = cleaned.match(/\{[\s\S]*\}/);
  const rawTarget = (fallbackMatch ? fallbackMatch[0] : cleaned).replace(/,\s*([\]}])/g, "$1");
  const parsed = JSON.parse(rawTarget);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (!Array.isArray(parsed.tools) && !Array.isArray(parsed.skills))
  ) {
    throw new Error("Router output JSON did not contain valid 'tools' or 'skills' arrays");
  }
  const tools = Array.isArray(parsed.tools)
    ? parsed.tools.filter((t: any) => typeof t === "string" && t.trim()).map((t: string) => t.trim())
    : [];
  const skills = Array.isArray(parsed.skills)
    ? parsed.skills.filter((s: any) => typeof s === "string" && s.trim()).map((s: string) => s.trim())
    : [];
  return { tools, skills };
}

const WORKSPACE_TOOL_ALIASES: Record<string, string> = {
  list_files: "workspace_list",
  list_dir: "workspace_list",
  list_directory: "workspace_list",
  read_file: "workspace_read",
  view_file: "workspace_read",
  search_files: "workspace_search",
  grep_files: "workspace_search",
  write_file: "workspace_write",
  create_file: "workspace_write",
  save_file: "workspace_write",
  edit_file: "workspace_edit",
  patch_file: "workspace_edit",
  delete_file: "workspace_delete",
  remove_file: "workspace_delete",
  rename_file: "workspace_rename",
  move_file: "workspace_rename",
  run_command: "workspace_run",
  execute_command: "workspace_run",
};

const WORKSPACE_READ_TOOLS = new Set(["workspace_list", "workspace_read", "workspace_search", "workspace_run"]);
const WORKSPACE_ALL_TOOLS = new Set([
  "workspace_list",
  "workspace_read",
  "workspace_search",
  "workspace_write",
  "workspace_edit",
  "workspace_delete",
  "workspace_rename",
  "workspace_run",
]);

/**
 * Detects explicit URLs (https://...) or bare web domain names (e.g. blomblo.com)
 * while avoiding common source/config filenames like index.html, styles.css, or app.ts.
 */
export function queryMentionsExternalWebTarget(query: string): boolean {
  if (!query) return false;
  if (/https?:\/\/[^\s"'<>]+/i.test(query)) return true;
  const bareDomainRx =
    /(?:^|[\s(["'`])(?:www\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|org|net|io|dev|app|ai|co|edu|gov|gg|me|xyz|info|site|tech|cloud|blog|news|uk|de|fr|se|nl|jp|ca|au)(?:\/[^\s"'<>)]*)?(?=$|[\s.,;:!?)"'`])/i;
  return bareDomainRx.test(query);
}

function isWebFetchOrSearchTool(tool: {
  name: string;
  description?: string | null;
  serverKeywords?: string | null;
}): boolean {
  const haystack = `${tool.name} ${tool.description || ""} ${tool.serverKeywords || ""}`.toLowerCase();
  if (tool.name === "fetch_url" || tool.name === "web_search") return true;
  return /(?:fetch_?url|web_?search|web_?fetch|firecrawl|scrape|crawl|http_?get|search_?web|browse)/i.test(
    haystack
  );
}

export function applyPostRoutingSafeguards(params: {
  userQuery: string;
  rawSelectedTools: string[];
  rawSelectedSkills: string[];
  allMcpTools: McpToolDefinition[];
  allBuiltInTools: BuiltInToolDefinition[];
  allSkills: SkillOut[];
  forceTools: string[];
  workspacePath?: string | null;
  workspaceWriteEnabled?: boolean;
}): {
  mcpTools: McpToolDefinition[];
  selectedBuiltInTools: BuiltInToolDefinition[];
  selectedSkills: SkillOut[];
  autoExpandedNotes: string[];
  failedAllMatch: boolean;
} {
  const {
    userQuery,
    rawSelectedTools,
    rawSelectedSkills,
    allMcpTools,
    allBuiltInTools,
    allSkills,
    forceTools,
    workspacePath,
    workspaceWriteEnabled,
  } = params;

  const autoExpandedNotes: string[] = [];
  const normalizedSelectedToolSet = new Set<string>();

  for (const rawName of rawSelectedTools) {
    const lower = rawName.trim().toLowerCase();
    if (!lower) continue;
    normalizedSelectedToolSet.add(lower);
    const alias = WORKSPACE_TOOL_ALIASES[lower];
    if (alias && workspacePath) {
      normalizedSelectedToolSet.add(alias);
    }
  }

  const normalizedSelectedSkillSet = new Set(
    rawSelectedSkills.map((s) => s.trim().toLowerCase()).filter(Boolean)
  );
  const forceSet = new Set(forceTools);

  const selectedMcpSet = new Map<string, McpToolDefinition>();
  for (const t of allMcpTools) {
    if (
      normalizedSelectedToolSet.has(t.name.toLowerCase()) ||
      forceSet.has(t.name) ||
      forceSet.has(t.serverId) ||
      forceSet.has(`mcp:${t.serverId}`)
    ) {
      selectedMcpSet.set(t.name, t);
    }
  }

  const selectedBuiltInSet = new Map<string, BuiltInToolDefinition>();
  for (const t of allBuiltInTools) {
    if (normalizedSelectedToolSet.has(t.name.toLowerCase()) || forceSet.has(t.name)) {
      selectedBuiltInSet.set(t.name, t);
    }
  }

  const selectedSkillSet = new Map<string, SkillOut>();
  for (const s of allSkills) {
    if (
      normalizedSelectedSkillSet.has(s.name.toLowerCase()) ||
      forceSet.has(s.name) ||
      forceSet.has(s.id) ||
      forceSet.has(`skill:${s.id}`)
    ) {
      selectedSkillSet.set(s.id, s);
    }
  }

  // If the router tried to select tools (non-empty) but NONE matched any real tool,
  // treat it as a hallucinated/confused routing response so caller can fail open.
  const matchedByRouterOnly =
    allMcpTools.some((t) => normalizedSelectedToolSet.has(t.name.toLowerCase())) ||
    allBuiltInTools.some((t) => normalizedSelectedToolSet.has(t.name.toLowerCase()));
  if (rawSelectedTools.length > 0 && !matchedByRouterOnly) {
    return {
      mcpTools: allMcpTools,
      selectedBuiltInTools: allBuiltInTools,
      selectedSkills: allSkills,
      autoExpandedNotes: ["Router returned only unknown tool names; failing open with all tools."],
      failedAllMatch: true,
    };
  }

  // Safeguard 1: Workspace tool-family closure.
  // If a workspace is attached and the router picked ANY workspace_* tool (e.g. only workspace_list),
  // expand to the coherent available workspace toolkit so the assistant isn't stranded after step 1.
  if (workspacePath) {
    const hasAnyWorkspaceTool = Array.from(selectedBuiltInSet.keys()).some((n) =>
      WORKSPACE_ALL_TOOLS.has(n)
    );
    if (hasAnyWorkspaceTool) {
      const targetFamily = workspaceWriteEnabled ? WORKSPACE_ALL_TOOLS : WORKSPACE_READ_TOOLS;
      const added: string[] = [];
      for (const t of allBuiltInTools) {
        if (targetFamily.has(t.name) && !selectedBuiltInSet.has(t.name)) {
          selectedBuiltInSet.set(t.name, t);
          added.push(t.name);
        }
      }
      if (added.length > 0) {
        autoExpandedNotes.push(`Expanded workspace toolkit: +${added.join(", ")}`);
      }
    }
  }

  // Safeguard 2: External URL / domain web-tool safeguard.
  // If the user explicitly references a URL or domain (e.g. blomblo.com) and the router missed
  // web fetch/scrape tools, include available web fetch/scrape/search tools automatically.
  if (queryMentionsExternalWebTarget(userQuery)) {
    const hasAnyWebTool =
      Array.from(selectedBuiltInSet.values()).some((t) => isWebFetchOrSearchTool(t)) ||
      Array.from(selectedMcpSet.values()).some((t) => isWebFetchOrSearchTool(t));
    if (!hasAnyWebTool) {
      const added: string[] = [];
      for (const t of allBuiltInTools) {
        if (isWebFetchOrSearchTool(t) && !selectedBuiltInSet.has(t.name)) {
          selectedBuiltInSet.set(t.name, t);
          added.push(t.name);
        }
      }
      for (const t of allMcpTools) {
        if (isWebFetchOrSearchTool(t) && !selectedMcpSet.has(t.name)) {
          selectedMcpSet.set(t.name, t);
          added.push(t.name);
        }
      }
      if (added.length > 0) {
        autoExpandedNotes.push(`Added web tools for referenced URL/domain: +${added.join(", ")}`);
      }
    }
  }

  // Safeguard 3: Runnable skill scripts and companion skill files always get their tools if available.
  const selectedSkillsArr = Array.from(selectedSkillSet.values());
  if (selectedSkillsArr.some((s) => getSkillScripts(s.dirPath).length > 0)) {
    const execScriptTool = allBuiltInTools.find((t) => t.name === "execute_skill_script");
    if (execScriptTool && !selectedBuiltInSet.has(execScriptTool.name)) {
      selectedBuiltInSet.set(execScriptTool.name, execScriptTool);
      autoExpandedNotes.push("Added execute_skill_script for selected skill");
    }
  }
  if (selectedSkillsArr.some((s) => getSkillFiles(s.dirPath).length > 0)) {
    const readSkillTool = allBuiltInTools.find((t) => t.name === "read_skill_file");
    if (readSkillTool && !selectedBuiltInSet.has(readSkillTool.name)) {
      selectedBuiltInSet.set(readSkillTool.name, readSkillTool);
      autoExpandedNotes.push("Added read_skill_file for selected skill");
    }
  }

  return {
    mcpTools: Array.from(selectedMcpSet.values()),
    selectedBuiltInTools: Array.from(selectedBuiltInSet.values()),
    selectedSkills: selectedSkillsArr,
    autoExpandedNotes,
    failedAllMatch: false,
  };
}

async function queryLLM(
  modelId: string,
  systemPrompt: string,
  userPrompt: string,
  onToken?: (text: string) => void,
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted) {
    throw new Error("Router LLM operation aborted");
  }

  let targetModelId = modelId;
  const settingRow = db.prepare("SELECT * FROM model_settings WHERE id = ?").get(modelId) as any;
  if (settingRow && settingRow.is_preset && settingRow.base_model_id) {
    targetModelId = settingRow.base_model_id;
  }

  const resolved = backendRegistry.resolveModelId(targetModelId);
  if (!resolved) {
    throw new Error(`Model id "${modelId}" doesn't match any configured backend.`);
  }

  const { backend, rawModelId } = resolved;
  const adapter = getAdapter(backend.apiType);

  const extraParams: Record<string, any> = {};
  if (settingRow) {
    if (settingRow.seed !== null && settingRow.seed !== undefined) extraParams.seed = settingRow.seed;
    if (settingRow.max_tokens !== null && settingRow.max_tokens !== undefined) {
      extraParams.max_tokens = Math.min(Number(settingRow.max_tokens), 2048);
    }
    if (settingRow.top_k !== null && settingRow.top_k !== undefined) extraParams.top_k = settingRow.top_k;
    if (settingRow.top_p !== null && settingRow.top_p !== undefined) extraParams.top_p = settingRow.top_p;
    if (settingRow.min_p !== null && settingRow.min_p !== undefined) extraParams.min_p = settingRow.min_p;
    // Cap high chat reasoning efforts so the pre-pass router stays fast and stays in classifier mode
    if (settingRow.reasoning_effort) {
      const eff = String(settingRow.reasoning_effort).toLowerCase();
      extraParams.reasoning_effort =
        eff === "medium" || eff === "high" || eff === "xhigh" ? "low" : eff;
    }
    if (settingRow.ctx_length !== null && settingRow.ctx_length !== undefined) {
      extraParams.num_ctx = settingRow.ctx_length;
    }
  }

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];

  const reqConfig = await adapter.buildRequest({
    backend,
    modelId: rawModelId,
    messages,
    extraParams,
    // Always use low deterministic temperature for JSON classification rather than creative chat temperature
    temperature: 0.1,
  });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 60000); // 60-second timeout for pre-pass

  const onExternalAbort = () => {
    try { controller.abort(); } catch { }
  };
  if (signal) {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const res = await fetch(reqConfig.url, {
      ...reqConfig.init,
      signal: controller.signal,
    });

    if (!res.ok || !res.body) {
      throw new Error(`Router LLM HTTP error ${res.status}: ${res.statusText}`);
    }

    const nodeStream = Readable.fromWeb(res.body as any);
    const parser = adapter.createStreamParser();
    let textResult = "";
    let reasoningMode: "oob" | null = null;

    await new Promise<void>((resolve, reject) => {
      const onStreamAbort = () => {
        try { nodeStream.destroy(); } catch { }
        reject(new Error("Router LLM operation aborted"));
      };
      if (signal) {
        signal.addEventListener("abort", onStreamAbort, { once: true });
      }

      nodeStream.on("data", (chunk: Buffer) => {
        if (signal?.aborted) {
          try { nodeStream.destroy(); } catch { }
          return reject(new Error("Router LLM operation aborted"));
        }
        const events = parser(chunk);
        for (const ev of events) {
          if (ev.reasoning) {
            if (!reasoningMode) {
              reasoningMode = "oob";
              textResult += "<think>\n";
              if (onToken) onToken("<think>\n");
            }
            textResult += ev.reasoning;
            if (onToken) onToken(ev.reasoning);
          }
          if (ev.delta) {
            if (reasoningMode === "oob") {
              reasoningMode = null;
              textResult += "\n</think>\n";
              if (onToken) onToken("\n</think>\n");
            }
            textResult += ev.delta;
            if (onToken) onToken(ev.delta);
          }
        }
      });
      nodeStream.on("end", () => {
        if (reasoningMode === "oob") {
          reasoningMode = null;
          textResult += "\n</think>\n";
          if (onToken) onToken("\n</think>\n");
        }
        if (signal) signal.removeEventListener("abort", onStreamAbort);
        resolve();
      });
      nodeStream.on("error", (err) => {
        if (signal) signal.removeEventListener("abort", onStreamAbort);
        reject(err);
      });
      nodeStream.on("close", () => {
        if (signal) signal.removeEventListener("abort", onStreamAbort);
        resolve();
      });
    });

    return textResult;
  } finally {
    clearTimeout(timeoutId);
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export function buildRecentContext(messages: any[], maxMessages = 4): string {
  if (!Array.isArray(messages) || messages.length <= 1) return "";

  const prior = messages.slice(0, -1);
  const recent = prior.slice(-maxMessages);

  const lines: string[] = [];
  for (const m of recent) {
    if (m.role === "system") continue;

    let text = "";
    if (typeof m.content === "string") {
      text = m.content;
    } else if (Array.isArray(m.content)) {
      text = m.content
        .filter((p: any) => p.type === "text")
        .map((p: any) => p.text)
        .join(" ");
    }

    text = text
      .replace(/<router_execution>[\s\S]*?<\/router_execution>/gi, "")
      .replace(/<tool_execution>[\s\S]*?<\/tool_execution>/gi, "")
      .replace(/<(?:think|thought|reason|reasoning)>[\s\S]*?<\/(?:think|thought|reason|reasoning)>/gi, "")
      .replace(/<artifact-card[^>]*>[\s\S]*?<\/artifact-card>/gi, "")
      .trim();

    if (!text) continue;

    if (text.length > 400) {
      text = text.slice(0, 400) + "... [truncated]";
    }

    const roleName = m.role === "user" ? "User" : m.role === "assistant" ? "Assistant" : m.role;
    lines.push(`${roleName}: ${text}`);
  }

  return lines.join("\n");
}

export async function summarizeMcpServerTools(
  serverName: string,
  tools: Array<{ name: string; description?: string }>,
  requestedModelId?: string
): Promise<{ summary: string; keywords: string }> {
  const fallbackSummary =
    tools.length > 0
      ? `Provides ${tools.length} tools for ${serverName} (${tools.slice(0, 5).map((t) => t.name).join(", ")}${tools.length > 5 ? ", ..." : ""}).`
      : `MCP server ${serverName}.`;
  const fallbackKeywords = [
    serverName.toLowerCase(),
    ...tools.slice(0, 8).flatMap((t) => t.name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2)),
  ]
    .filter((v, i, a) => a.indexOf(v) === i)
    .slice(0, 10)
    .join(", ");

  let modelToUse = requestedModelId;
  if (!modelToUse) {
    const gs = db
      .prepare("SELECT tool_routing_model, auto_name_model FROM global_settings WHERE id = 'default'")
      .get() as any;
    modelToUse = gs?.tool_routing_model || gs?.auto_name_model;
  }
  if (!modelToUse) {
    const defaultRow = db
      .prepare("SELECT id FROM model_settings WHERE is_default = 1 LIMIT 1")
      .get() as any;
    const cachedRow = db
      .prepare("SELECT id FROM cached_models WHERE is_online = 1 LIMIT 1")
      .get() as any;
    modelToUse = defaultRow?.id || cachedRow?.id;
  }

  if (!modelToUse || tools.length === 0) {
    return { summary: fallbackSummary, keywords: fallbackKeywords };
  }

  try {
    const sys = `You generate concise 1-sentence descriptions and keywords for MCP tool servers.
Respond strictly with a raw JSON object:
{
  "summary": "One concise sentence describing what this server and its tools do.",
  "keywords": "comma, separated, keywords"
}`;
    const toolList = tools
      .slice(0, 30)
      .map((t) => `- ${t.name}: ${(t.description || "").slice(0, 160)}`)
      .join("\n");
    const raw = await queryLLM(
      modelToUse,
      sys,
      `Server Name: ${serverName}\nTools:\n${toolList}`
    );
    const cleaned = raw.replace(/<(?:think|thought|reason|reasoning)>[\s\S]*?<\/(?:think|thought|reason|reasoning)>/gi, "");
    const candidates = extractBalancedJsonObjects(cleaned);
    for (let i = candidates.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(candidates[i]);
        if (parsed && typeof parsed.summary === "string") {
          return {
            summary: parsed.summary.trim() || fallbackSummary,
            keywords:
              typeof parsed.keywords === "string"
                ? parsed.keywords.trim()
                : Array.isArray(parsed.keywords)
                  ? parsed.keywords.join(", ")
                  : fallbackKeywords,
          };
        }
      } catch { }
    }
  } catch { }

  return { summary: fallbackSummary, keywords: fallbackKeywords };
}

export async function routeToolsAndSkills(
  userQuery: string,
  excludedMcps: string[] = [],
  excludedSkills: string[] = [],
  forceTools: string[] = [],
  activeModelId?: string,
  contextLimit?: number | null,
  onToken?: (text: string) => void,
  priorContext?: string,
  signal?: AbortSignal,
  conversationMemoryEnabled?: boolean | null,
  workspacePath?: string | null,
  workspaceWriteEnabled?: boolean,
  onRoutingStart?: () => void
): Promise<ToolRoutingResult> {
  // Check global settings for tool_routing_mode, tool_routing_model, network_tools_enabled, disabled_builtin_tools, memory_enabled, cross_chat_recall_enabled, subagents_enabled
  const settingsRow = db.prepare("SELECT tool_routing_mode, tool_routing_model, network_tools_enabled, disabled_builtin_tools, memory_enabled, cross_chat_recall_enabled, cross_chat_include_archived, subagents_enabled FROM global_settings WHERE id = 'default'").get() as any;
  const allowNetwork = !!settingsRow?.network_tools_enabled;
  const subagentsEnabled = !!settingsRow?.subagents_enabled;
  const globalMemoryEnabled = settingsRow?.memory_enabled !== undefined ? !!settingsRow.memory_enabled : true;
  const effectiveMemoryEnabled =
    conversationMemoryEnabled !== undefined && conversationMemoryEnabled !== null
      ? conversationMemoryEnabled
      : globalMemoryEnabled;
  const crossChatRecallEnabled =
    settingsRow?.cross_chat_recall_enabled !== undefined
      ? !!settingsRow.cross_chat_recall_enabled
      : true;
  const crossChatIncludeArchived = !!settingsRow?.cross_chat_include_archived;

  let disabledTools: string[] = [];
  if (settingsRow?.disabled_builtin_tools) {
    try {
      const parsed = JSON.parse(settingsRow.disabled_builtin_tools);
      if (Array.isArray(parsed)) disabledTools = parsed.map(String);
    } catch { }
  }

  const allMcpTools = await mcpManager.getAvailableTools(excludedMcps);
  const allSkills = getAllSkills(excludedSkills).filter((s) => s.isEnabled);
  const allBuiltInTools = builtInToolRegistry.getAvailableTools(
    {
      activeSkills: allSkills,
      memoryEnabled: effectiveMemoryEnabled,
      crossChatRecallEnabled,
      crossChatIncludeArchived,
      workspacePath,
      workspaceWriteEnabled,
      subagentsEnabled,
    },
    { allowNetwork, disabledTools }
  );

  const toolsCatalog = [
    ...allBuiltInTools.map((t) => ({
      name: t.name,
      description: t.description ? t.description.trim().slice(0, 300) : "No description",
    })),
    ...allMcpTools.map((t) => {
      const prefixParts: string[] = [];
      if (t.serverSummary) prefixParts.push(t.serverSummary);
      if (t.serverKeywords) prefixParts.push(`keywords: ${t.serverKeywords}`);
      const prefix = prefixParts.length > 0 ? `[${prefixParts.join(" | ")}] ` : "";
      const baseDesc = t.description ? t.description.trim() : "No description";
      return {
        name: t.name,
        description: (prefix + baseDesc).slice(0, 360),
      };
    }),
  ];

  const skillsCatalog = allSkills.map((s) => {
    const baseDesc = (s.summary || s.description || "No description").trim();
    const kwSuffix = s.keywords ? ` (keywords: ${s.keywords})` : "";
    return {
      name: s.name,
      description: (baseDesc + kwSuffix).slice(0, 320),
    };
  });

  const mode = settingsRow?.tool_routing_mode || "off";
  const designatedModel = settingsRow?.tool_routing_model;

  // Strictly respect disabled pre-pass routing ("off").
  // Context overflow protection in contextWindow.ts handles schema pruning if needed.
  const shouldRoute = mode !== "off";

  if (!shouldRoute || !userQuery.trim() || (allMcpTools.length === 0 && allSkills.length === 0 && allBuiltInTools.length === 0)) {
    return {
      mcpTools: allMcpTools,
      selectedSkills: allSkills,
      selectedBuiltInTools: allBuiltInTools,
    };
  }

  // Determine which model ID to use for the pre-pass
  let modelToUse: string | undefined;
  if (mode === "designated_model" && designatedModel) {
    modelToUse = designatedModel;
  } else {
    modelToUse = activeModelId || designatedModel;
  }

  // Fallback if modelToUse is still not resolved
  if (!modelToUse) {
    const row = db.prepare("SELECT id FROM model_settings LIMIT 1").get() as any;
    if (row?.id) {
      modelToUse = row.id;
    }
  }

  if (!modelToUse) {
    console.warn("[toolRouter] No valid model available for routing pre-pass, skipping routing.");
    return { mcpTools: allMcpTools, selectedSkills: allSkills, selectedBuiltInTools: allBuiltInTools };
  }

  onRoutingStart?.();

  try {
    const sampleWebTool = toolsCatalog.find((t) => isWebFetchOrSearchTool(t))?.name;
    const exampleTools = [
      "workspace_list",
      "workspace_read",
      "workspace_search",
      "workspace_write",
      "workspace_edit",
      ...(sampleWebTool ? [sampleWebTool] : []),
    ];

    const systemPrompt = `You are a headless JSON tool and skill routing classifier. You are NOT the conversational assistant.

CRITICAL RULES:
1. NEVER answer the user's request, NEVER execute steps, and NEVER pick only the first step of a multi-step task.
2. The downstream assistant runs a multi-step loop and will ONLY have access to the tools and skills you list in this single JSON object for the ENTIRE task. It CANNOT request additional tools later.
3. Include ALL tools needed across ALL phases of the task:
   - Discovery (listing/searching workspace files)
   - Reading existing files
   - Fetching external websites, URLs, or searching the web when the user references a domain, URL, or external info
   - Editing, writing, creating, renaming, deleting files, or running commands
   - Relevant skills for design, review, or specialized workflows
4. Prefer recall over omission when a tool may plausibly be needed in a later step. Missing a required tool breaks the entire task. Return empty arrays ONLY when the request is purely conversational or answerable entirely without any tools or skills.
5. Copy exact names from <available_tools> and <available_skills>. Do NOT invent tool names.
6. Output ONLY one raw JSON object and nothing else:
{"tools": ["tool_name_1", "tool_name_2"], "skills": ["skill_name_1"]}

EXAMPLES:
- Request: "Update my site in the workspace to use a gruvbox theme and pull my bio from example.com"
  Output: {"tools": ${JSON.stringify(exampleTools)}, "skills": []}
- Request: "Explain what a closure is in JavaScript"
  Output: {"tools": [], "skills": []}`;

    const contextBlock = priorContext && priorContext.trim()
      ? `<recent_conversation>\n${priorContext.trim()}\n</recent_conversation>\n\n`
      : "";

    const workspaceBlock = workspacePath
      ? `<workspace_context>\nAttached local workspace: ${workspacePath}\nAccess mode: ${
          workspaceWriteEnabled
            ? "read-write (for any task inspecting, creating, or modifying project files, select ALL relevant workspace_* tools needed across discovery, reading, and editing/writing, NOT just workspace_list)"
            : "read-only (select workspace_list, workspace_read, workspace_search as needed to inspect project files)"
        }\n</workspace_context>\n\n`
      : "";

    const userPrompt = `Classify the <user_request> below and return ONLY the JSON routing object {"tools": [...], "skills": [...]}. Do NOT reply to the user.

${workspaceBlock}${contextBlock}<user_request>
${userQuery}
</user_request>

<available_tools>
${JSON.stringify(toolsCatalog, null, 2)}
</available_tools>

<available_skills>
${JSON.stringify(skillsCatalog, null, 2)}
</available_skills>`;

    const rawResponse = await queryLLM(modelToUse, systemPrompt, userPrompt, onToken, signal);
    const { tools: selectedToolNames, skills: selectedSkillNames } = parseRouterOutput(rawResponse);

    const safeguarded = applyPostRoutingSafeguards({
      userQuery,
      rawSelectedTools: selectedToolNames,
      rawSelectedSkills: selectedSkillNames,
      allMcpTools,
      allBuiltInTools,
      allSkills,
      forceTools,
      workspacePath,
      workspaceWriteEnabled,
    });

    if (safeguarded.autoExpandedNotes.length > 0) {
      console.log(`[toolRouter] Safeguards applied: ${safeguarded.autoExpandedNotes.join(" | ")}`);
    }

    console.log(
      `[toolRouter] Pre-pass completed using ${modelToUse}. Selected ${safeguarded.mcpTools.length}/${allMcpTools.length} MCP tools, ${safeguarded.selectedBuiltInTools.length}/${allBuiltInTools.length} built-in tools, and ${safeguarded.selectedSkills.length}/${allSkills.length} skills.`
    );

    return {
      mcpTools: safeguarded.mcpTools,
      selectedSkills: safeguarded.selectedSkills,
      selectedBuiltInTools: safeguarded.selectedBuiltInTools,
    };
  } catch (err) {
    if (signal?.aborted) {
      return {
        mcpTools: [],
        selectedSkills: [],
        selectedBuiltInTools: [],
      };
    }
    console.warn("[toolRouter] LLM pre-pass failed, failing open with all tools/skills:", err);
    onToken?.(`\n${JSON.stringify({ fallback: true, tools: allMcpTools.map((t) => t.name), skills: allSkills.map((s) => s.name) })}`);
    return {
      mcpTools: allMcpTools,
      selectedSkills: allSkills,
      selectedBuiltInTools: allBuiltInTools,
    };
  }
}

/**
 * Extracts `@filename` / `@"file name"` or `/tool` / `/"tool name"` tokens
 * where the trigger character is preceded only by start-of-string or whitespace.
 */
export function extractPrefixTokens(text: string, prefix: "@" | "/"): string[] {
  if (!text) return [];
  const escaped = prefix === "/" ? "\\/" : "@";
  const regex = new RegExp(`(?:^|\\s)${escaped}(?:"([^"\\n]+)"|([^\\s"\\n]+))`, "g");
  const seen = new Set<string>();
  const tokens: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const val = (match[1] ?? match[2] ?? "").replace(/\\([_*[\]])/g, "$1").trim();
    if (!val) continue;
    const key = val.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tokens.push(val);
    }
  }
  return tokens;
}

export interface SlashInjectionResult extends ToolRoutingResult {
  hasInjections: boolean;
}

/**
 * Resolves explicit `/` popover selections and inline `/token` or `/"token with spaces"`
 * directives from user text into concrete tools, skills, and MCP tools.
 * Bypasses disabled flags, exclusions, and network restrictions intentionally,
 * allowing callers to skip the LLM routing pre-pass when `hasInjections` is true.
 */
export async function resolveSlashInjections(
  explicitSelections: SlashToolSelection[] = [],
  userText = ""
): Promise<SlashInjectionResult> {
  const inlineTokens = extractPrefixTokens(userText, "/");
  if (explicitSelections.length === 0 && inlineTokens.length === 0) {
    return {
      hasInjections: false,
      mcpTools: [],
      selectedSkills: [],
      selectedBuiltInTools: [],
    };
  }

  const allBuiltIn = builtInToolRegistry.getAllTools();
  const allSkills = getAllSkills();
  const allMcpServers = mcpManager.getAllServers([], { maskSecrets: true });
  const knownMcpTools = await mcpManager.getKnownTools();

  const builtInMap = new Map<string, BuiltInToolDefinition>();
  const skillMap = new Map<string, SkillOut>();
  const fullMcpServerIds = new Set<string>();
  const specificMcpToolNames = new Set<string>();
  const neededMcpServerIds = new Set<string>();

  const addBuiltIn = (tool: BuiltInToolDefinition) => {
    builtInMap.set(tool.name.trim(), tool);
  };

  const addSkill = (skill: SkillOut) => {
    skillMap.set(skill.id, skill);
  };

  for (const sel of explicitSelections) {
    if (!sel || typeof sel.kind !== "string") continue;
    const targetName = (sel.name || "").trim().toLowerCase();
    const targetId = (sel.id || "").trim();

    if (sel.kind === "builtin_tool") {
      const match = allBuiltIn.find(
        (t) => t.name.trim() === targetId || t.name.trim().toLowerCase() === targetName
      );
      if (match) addBuiltIn(match);
    } else if (sel.kind === "skill") {
      const match = allSkills.find(
        (s) => s.id === targetId || s.name.trim().toLowerCase() === targetName
      );
      if (match) addSkill(match);
    } else if (sel.kind === "mcp_server") {
      const match = allMcpServers.find(
        (s) => s.id === targetId || s.name.trim().toLowerCase() === targetName
      );
      if (match) {
        fullMcpServerIds.add(match.id);
        neededMcpServerIds.add(match.id);
      }
    } else if (sel.kind === "mcp_tool") {
      const knownMatch = knownMcpTools.find(
        (t) => t.name === targetId || t.name.toLowerCase() === targetName
      );
      if (knownMatch) {
        neededMcpServerIds.add(knownMatch.serverId);
        specificMcpToolNames.add(knownMatch.name);
      } else {
        const rawRef = sel.id || sel.name || "";
        const sepIdx = rawRef.indexOf("__");
        if (sepIdx > 0) {
          const srvPrefix = rawRef.slice(0, sepIdx).toLowerCase();
          const srv = allMcpServers.find(
            (s) => s.name.trim().toLowerCase() === srvPrefix || s.id === srvPrefix
          );
          if (srv) {
            neededMcpServerIds.add(srv.id);
            specificMcpToolNames.add(rawRef);
          }
        }
      }
    }
  }

  for (const token of inlineTokens) {
    const lower = token.toLowerCase();

    const builtInMatch = allBuiltIn.find((t) => t.name.trim().toLowerCase() === lower);
    if (builtInMatch) {
      addBuiltIn(builtInMatch);
      continue;
    }

    const skillMatch = allSkills.find((s) => s.name.trim().toLowerCase() === lower);
    if (skillMatch) {
      addSkill(skillMatch);
      continue;
    }

    const serverMatch = allMcpServers.find((s) => s.name.trim().toLowerCase() === lower);
    if (serverMatch) {
      fullMcpServerIds.add(serverMatch.id);
      neededMcpServerIds.add(serverMatch.id);
      continue;
    }

    const knownToolMatch = knownMcpTools.find((t) => t.name.toLowerCase() === lower);
    if (knownToolMatch) {
      neededMcpServerIds.add(knownToolMatch.serverId);
      specificMcpToolNames.add(knownToolMatch.name);
      continue;
    }

    const sepIdx = token.indexOf("__");
    if (sepIdx > 0) {
      const srvPrefix = token.slice(0, sepIdx).toLowerCase();
      const srv = allMcpServers.find((s) => s.name.trim().toLowerCase() === srvPrefix);
      if (srv) {
        neededMcpServerIds.add(srv.id);
        specificMcpToolNames.add(token);
      }
    }
  }

  // If any injected skill has runnable scripts or companion files, automatically provide those tools
  const selectedSkills = Array.from(skillMap.values());
  if (selectedSkills.some((s) => getSkillScripts(s.dirPath).length > 0)) {
    const execScriptTool = allBuiltIn.find((t) => t.name.trim() === "execute_skill_script");
    if (execScriptTool) addBuiltIn(execScriptTool);
  }
  if (selectedSkills.some((s) => getSkillFiles(s.dirPath).length > 0)) {
    const readSkillTool = allBuiltIn.find((t) => t.name.trim() === "read_skill_file");
    if (readSkillTool) addBuiltIn(readSkillTool);
  }

  let mcpTools: McpToolDefinition[] = [];
  if (neededMcpServerIds.size > 0) {
    const fetchedTools = await mcpManager.getToolsForServers(Array.from(neededMcpServerIds), true);
    const specificLower = new Set(Array.from(specificMcpToolNames).map((n) => n.toLowerCase()));
    mcpTools = fetchedTools.filter(
      (t) => fullMcpServerIds.has(t.serverId) || specificLower.has(t.name.toLowerCase())
    );
  }

  const selectedBuiltInTools = Array.from(builtInMap.values());
  const hasInjections =
    selectedBuiltInTools.length > 0 || selectedSkills.length > 0 || mcpTools.length > 0;

  return {
    hasInjections,
    mcpTools,
    selectedSkills,
    selectedBuiltInTools,
  };
}

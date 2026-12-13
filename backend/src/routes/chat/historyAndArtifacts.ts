import db from "../../db.js";
import type { McpToolDefinition } from "../../services/mcp.js";

export function reconstructToolCalls(messages: any[]): any[] {
  const reconstructed: any[] = [];
  const MAX_HISTORICAL_TOOL_CHARS = 1500;
  for (const msg of messages) {
    if (msg.role === "assistant" && typeof msg.content === "string") {
      let newContent = msg.content
        .replace(/<context_notice>[\s\S]*?<\/context_notice>/g, "")
        .replace(/<router_execution>([\s\S]*?)<\/router_execution>/g, "");
      const toolExecRegex = /<tool_execution>([\s\S]*?)<\/tool_execution>/g;
      const toolExecs: any[] = [];
      newContent = newContent.replace(toolExecRegex, (match: string, jsonStr: string) => {
        try {
          const parsed = JSON.parse(jsonStr);
          if (parsed && parsed.toolName !== "context_compaction") {
            toolExecs.push(parsed);
          }
        } catch {
          console.warn("[blombrain] Failed to parse tool_execution JSON in history");
        }
        return "";
      });
      const cleanContent = newContent.trim();

      if (toolExecs.length > 0) {
        reconstructed.push({
          ...msg,
          content: cleanContent,
          tool_calls: toolExecs.map((e) => ({
            id: e.callId || `call_${Date.now()}`,
            type: "function",
            function: {
              name: e.toolName,
              arguments: typeof e.args === "string" ? e.args : JSON.stringify(e.args || {}),
            },
          })),
        });
        for (const e of toolExecs) {
          let finalContent = typeof e.result === "string" ? e.result : "";
          if (e.status === "cancelled") {
            finalContent = "[Tool execution was cancelled by the user.]";
          } else if (e.status === "error") {
            finalContent = `[Error executing tool: ${e.result}]\n\nINSTRUCTION: The tool call failed. Analyze the error carefully. If it is a parameter validation or usage error, try calling the tool again with corrected arguments. If the error is unrecoverable (e.g., API limits, missing credentials), inform the user about the failure.`;
          } else if (finalContent.length > MAX_HISTORICAL_TOOL_CHARS) {
            const head = finalContent.slice(0, 750).trimEnd();
            const tail = finalContent.slice(-450).trimStart();
            finalContent = `${head}\n... [Historical ${e.toolName || "tool"} output compacted: ${finalContent.length} chars] ...\n${tail}`;
          }
          reconstructed.push({
            role: "tool",
            tool_call_id: e.callId || `call_${Date.now()}`,
            name: e.toolName,
            content: finalContent,
          });
        }
        continue;
      } else {
        reconstructed.push({ ...msg, content: cleanContent });
        continue;
      }
    }
    reconstructed.push(msg);
  }
  return reconstructed;
}

/** Convert MCP tool definitions to OpenAI-compatible tool schema format. */
export function mcpToolsToOpenAIFormat(mcpTools: McpToolDefinition[]) {
  return mcpTools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description ?? "",
      parameters: t.inputSchema ?? { type: "object", properties: {} },
    },
  }));
}

/** Helper to run a promise with a timeout, used for MCP and built-in tool calls. */
export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export function buildArtifactCardTag(conversationId: string, filename: string): string | null {
  const row = db
    .prepare("SELECT * FROM artifacts WHERE conversation_id = ? AND filename = ?")
    .get(conversationId, filename) as any;
  if (!row) return null;

  const safeTitle = String(row.title ?? filename).replace(/"/g, "'");
  return `<artifact-card id="${row.id}" filename="${row.filename}" title="${safeTitle}" lang="${row.language}"></artifact-card>`;
}

export function materializeArtifactCards(
  content: string,
  conversationId: string,
  createdFilenames: Set<string>,
): string {
  // Mask internal structured blocks so we never mutate JSON inside <tool_execution>
  // (e.g. create_artifact's own result text mentioning `[artifact: ...]`) or <think> blocks.
  const maskedBlocks: string[] = [];
  let result = content.replace(
    /<tool_execution>[\s\S]*?<\/tool_execution>|<router_execution>[\s\S]*?<\/router_execution>|<context_notice>[\s\S]*?<\/context_notice>|<(think|thought|reason|reasoning)>[\s\S]*?<\/\1>/gi,
    (match) => {
      const idx = maskedBlocks.length;
      maskedBlocks.push(match);
      return `\u0000MASKED_BLOCK_${idx}\u0000`;
    },
  );
  const placed = new Set<string>();

  // Replace every [artifact: x] / [present: x] placeholder in visible prose whose artifact exists.
  result = result.replace(/\[(?:artifact|present):\s*([^\]\n]+)\]/gi, (match, rawName) => {
    const filename = String(rawName).trim();
    const card = buildArtifactCardTag(conversationId, filename);
    if (card) {
      placed.add(filename);
      return `\n${card}\n`;
    }
    return match; // artifact not found -> leave placeholder as-is
  });

  // Append cards for artifacts created/presented this turn that never got a placeholder.
  for (const filename of createdFilenames) {
    if (placed.has(filename)) continue;
    if (result.includes(`filename="${filename}"`)) continue; // already embedded in visible prose
    const card = buildArtifactCardTag(conversationId, filename);
    if (card) {
      result += `\n${card}\n`;
      placed.add(filename);
    }
  }

  for (let i = 0; i < maskedBlocks.length; i++) {
    result = result.replace(`\u0000MASKED_BLOCK_${i}\u0000`, () => maskedBlocks[i]);
  }

  return result;
}

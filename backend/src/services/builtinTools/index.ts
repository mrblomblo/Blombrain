import type { BuiltInToolDefinition, BuiltInToolContext, ToolVisibilityOptions } from "./types.js";
import { getCurrentTimeTool } from "./tools/getCurrentTime.js";
import { executeSkillScriptToolDef } from "./tools/executeSkillScript.js";
import { readSkillFileToolDef } from "./tools/readSkillFile.js";
import { getRandomValueTool } from "./tools/getRandomValue.js";
import { encodeDecodeTool } from "./tools/encodeDecode.js";
import { jsonUtilsTool } from "./tools/jsonUtils.js";
import { textUtilsTool } from "./tools/textUtils.js";
import { mathEvalTool } from "./tools/mathEval.js";
import { unitConvertTool } from "./tools/unitConvert.js";
import { csvTool } from "./tools/csvTool.js";
import { pathTool } from "./tools/pathTool.js";
import { diffTool } from "./tools/diffTool.js";
import { dateMathTool } from "./tools/dateMathTool.js";
import { timezoneTool } from "./tools/timezoneTool.js";
import { percentageTool } from "./tools/percentageTool.js";
import { colorTool } from "./tools/colorTool.js";
import { getWeatherTool } from "./tools/getWeather.js";
import { searchWikipediaTool } from "./tools/searchWikipedia.js";
import {
  createArtifactToolDef,
  listFilesToolDef,
  readFileToolDef,
  writeFileToolDef,
  editFileToolDef,
  findInFileToolDef,
  presentArtifactToolDef
} from "./tools/artifactTools.js";
import {
  scratchpadSetToolDef,
  scratchpadGetToolDef,
  scratchpadUpdateToolDef,
  scratchpadDeleteToolDef,
  memorySearchToolDef,
  memorySetToolDef,
  memoryUpdateToolDef,
  memoryDeleteToolDef,
  chatHistorySearchToolDef,
} from "./tools/memoryTools.js";
import {
  writeImplementationPlanToolDef,
  readImplementationPlanToolDef,
  checklistSetToolDef,
  checklistUpdateToolDef,
  checklistGetToolDef,
} from "./tools/planningTools.js";
import {
  workspaceListToolDef,
  workspaceSearchToolDef,
  workspaceReadToolDef,
  workspaceEditToolDef,
  workspaceWriteToolDef,
  workspaceDeleteToolDef,
  workspaceRenameToolDef,
  workspaceRunToolDef,
} from "./tools/workspaceTools.js";
import { spawnSubagentToolDef } from "./tools/subagentTools.js";

export * from "./types.js";

class BuiltInToolRegistry {
  private tools = new Map<string, BuiltInToolDefinition>();

  constructor() {
    this.register(getCurrentTimeTool);
    this.register(executeSkillScriptToolDef);
    this.register(readSkillFileToolDef);
    this.register(getRandomValueTool);
    this.register(encodeDecodeTool);
    this.register(jsonUtilsTool);
    this.register(textUtilsTool);
    this.register(mathEvalTool);
    this.register(unitConvertTool);
    this.register(csvTool);
    this.register(pathTool);
    this.register(diffTool);
    this.register(dateMathTool);
    this.register(timezoneTool);
    this.register(percentageTool);
    this.register(colorTool);
    this.register(getWeatherTool);
    this.register(searchWikipediaTool);
    this.register(createArtifactToolDef);
    this.register(listFilesToolDef);
    this.register(readFileToolDef);
    this.register(writeFileToolDef);
    this.register(editFileToolDef);
    this.register(findInFileToolDef);
    this.register(presentArtifactToolDef);
    this.register(scratchpadSetToolDef);
    this.register(scratchpadGetToolDef);
    this.register(scratchpadUpdateToolDef);
    this.register(scratchpadDeleteToolDef);
    this.register(memorySearchToolDef);
    this.register(memorySetToolDef);
    this.register(memoryUpdateToolDef);
    this.register(memoryDeleteToolDef);
    this.register(chatHistorySearchToolDef);
    this.register(writeImplementationPlanToolDef);
    this.register(readImplementationPlanToolDef);
    this.register(checklistSetToolDef);
    this.register(checklistUpdateToolDef);
    this.register(checklistGetToolDef);
    this.register(workspaceListToolDef);
    this.register(workspaceSearchToolDef);
    this.register(workspaceReadToolDef);
    this.register(workspaceEditToolDef);
    this.register(workspaceWriteToolDef);
    this.register(workspaceDeleteToolDef);
    this.register(workspaceRenameToolDef);
    this.register(workspaceRunToolDef);
    this.register(spawnSubagentToolDef);
  }

  public register(tool: BuiltInToolDefinition) {
    this.tools.set(tool.name, tool);
  }

  public getTool(name: string): BuiltInToolDefinition | undefined {
    return this.tools.get(name);
  }

  public getAllTools(): BuiltInToolDefinition[] {
    return Array.from(this.tools.values());
  }

  public getAvailableTools(
    ctx: BuiltInToolContext = {},
    options?: ToolVisibilityOptions
  ): BuiltInToolDefinition[] {
    const disabledSet = options?.disabledTools ? new Set(options.disabledTools) : null;
    return this.getAllTools().filter((t) => {
      if (disabledSet && disabledSet.has(t.name)) {
        return false;
      }
      if (t.requiresNetwork && !options?.allowNetwork) {
        return false;
      }
      return t.isAvailable ? t.isAvailable(ctx) : true;
    });
  }

  public getOpenAIToolSchemas(
    ctx: BuiltInToolContext = {},
    options?: ToolVisibilityOptions
  ): any[] {
    return this.getAvailableTools(ctx, options).map((t) => {
      const params = typeof t.parameters === "function" ? t.parameters(ctx) : t.parameters;
      return {
        type: "function" as const,
        function: {
          name: t.name,
          description: t.getDescription ? t.getDescription(ctx) : t.description,
          parameters: params,
        },
      };
    });
  }

  public async executeTool(
    name: string,
    args: Record<string, any>,
    ctx: BuiltInToolContext
  ): Promise<import("./types.js").BuiltInToolResult> {
    const tool = this.getTool(name);
    if (!tool) {
      return { content: `[built-in tool] Tool '${name}' not found`, isError: true };
    }
    return tool.execute(args, ctx);
  }
}

export const builtInToolRegistry = new BuiltInToolRegistry();

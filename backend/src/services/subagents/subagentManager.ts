import crypto from "node:crypto";
import type { FastifyReply } from "fastify";
import db from "../../db.js";
import { backendRegistry } from "../../registry.js";
import { getAdapter } from "../../adapters/index.js";
import type { ApiAdapter } from "../../adapters/types.js";
import type {
  ModelSettingRow,
  SubagentFileChange,
  SubagentRunDetail,
  SubagentRunRow,
  SubagentRunStats,
  SubagentRunSummary,
  SubagentStatus,
  WorkspaceApprovalMode,
} from "../../types.js";
import { builtInToolRegistry } from "../builtinTools/index.js";
import type {
  BuiltInToolContext,
  SpawnSubagentArgs,
  SpawnSubagentResult,
} from "../builtinTools/types.js";
import { filterBuiltInToolsForSubagent } from "../builtinTools/tools/subagentTools.js";
import { parseBooleanArg } from "../builtinTools/tools/argParsers.js";
import { resolveActiveSandbox } from "../sandbox/index.js";
import type { McpToolDefinition } from "../mcp.js";
import {
  runAgentLoop,
  type RunAgentLoopOptions,
  type RunAgentLoopResult,
  type SubagentLoopEvent,
} from "../agent/agentLoop.js";
import { buildSubagentSystemPrompt } from "../agent/promptBuilders.js";
import { RunInterruptHandle } from "../agent/loopDetector.js";

const SSE_FLUSH_PADDING = `: ${" ".repeat(4096)}\n\n`;
const SNAPSHOT_INTERVAL_MS = 2000;

export interface SubagentRuntimeSettings {
  enabled: boolean;
  maxConcurrent: number;
  maxToolRounds: number;
  timeoutSec: number;
  allowedModels: string[];
  defaultModel: string | null;
  allowMcp: boolean;
  loopDetectionEnabled?: boolean;
  loopDetectionSensitivity?: "relaxed" | "balanced" | "strict";
}

export interface SubagentParentContext {
  conversationId: string;
  parentMessageId: string;
  parentModel: string;
  folderId?: string | null;
  folderName?: string | null;
  uploadsDir?: string;
  memoryEnabled: boolean;
  crossChatRecallEnabled: boolean;
  crossChatIncludeArchived: boolean;
  networkToolsEnabled: boolean;
  disabledBuiltInTools: string[];
  workspacePath: string | null;
  workspaceWriteEnabled: boolean;
  workspaceApprovalMode: WorkspaceApprovalMode;
  workspaceSource?: "conversation" | "folder" | null;
  mcpTools: McpToolDefinition[];
  activeSkills?: any[];
  overflowBehavior: string;
  samplingOverrides?: {
    temperature?: number | null;
    maxTokens?: number | null;
    reasoningEffort?: string | null;
  } | null;
  parentAbortSignal: AbortSignal;
  settings: SubagentRuntimeSettings;
  onParentEvent: (type: string, payload: Record<string, any>) => void;
}

interface ActiveSubagentRun {
  summary: SubagentRunSummary;
  liveTranscript: string;
  activeToolExecutions: Map<string, Record<string, any>>;
  abortController: AbortController;
  /** Manual loop-recovery handle: aborts the current pass, discards its output, and retries with tools enabled and a recovery nudge. */
  interrupt: RunInterruptHandle;
  abortReason: "stopped_by_user" | "timeout" | "cancelled" | null;
  subscribers: Set<FastifyReply>;
  isDone: boolean;
  lastDbFlushAt: number;
  dirty: boolean;
  needsParentMessageLink: boolean;
}

interface SemaphoreWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

export interface ResolvedSubagentModel {
  displayModelId: string;
  rawModelId: string;
  backend: any;
  adapter: ApiAdapter;
  settingRow?: ModelSettingRow;
}

export interface SubagentManagerDeps {
  resolveModel?: (requestedModelId: string) => ResolvedSubagentModel;
  runLoop?: (opts: RunAgentLoopOptions) => Promise<RunAgentLoopResult>;
}

function mcpToolsToOpenAIFormat(mcpTools: McpToolDefinition[]) {
  return mcpTools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description ?? "",
      parameters: t.inputSchema ?? { type: "object", properties: {} },
    },
  }));
}

const MUTATING_MCP_NAME_TOKENS = new Set([
  "write",
  "edit",
  "update",
  "patch",
  "create",
  "delete",
  "remove",
  "rm",
  "del",
  "insert",
  "upsert",
  "append",
  "set",
  "put",
  "post",
  "exec",
  "execute",
  "run",
  "eval",
  "shell",
  "bash",
  "cmd",
  "command",
  "kill",
  "stop",
  "restart",
  "deploy",
  "publish",
  "push",
  "commit",
  "merge",
  "send",
  "upload",
  "move",
  "mv",
  "rename",
  "copy",
  "cp",
  "mkdir",
  "rmdir",
  "chmod",
  "chown",
  "drop",
  "truncate",
  "alter",
  "install",
  "uninstall",
  "start",
  "trigger",
  "cancel",
  "abort",
  "save",
  "clear",
  "reset",
  "modify",
  "add",
  "grant",
  "revoke",
  "approve",
  "reject",
  "mutate",
  "destroy",
  "purge",
  "wipe",
  "apply",
]);

const MUTATING_MCP_DESCRIPTION_RX =
  /\b(?:write|writes|writing|overwrite|overwrites|edit|edits|editing|modify|modifies|modifying|mutate|mutates|create|creates|creating|delete|deletes|deleting|remove|removes|removing|destroy|destroys|drop|drops|truncate|alter|insert|upsert|append|update|updates|updating|patch|patches|execute|executes|executing|eval|evaluate|run|runs|running|shell|command|spawn|kill|terminate|restart|deploy|publish|push|commit|merge|upload|send|rename|move|mkdir|rmdir|chmod|chown|install|uninstall|trigger|grant|revoke|wipe|purge)\b/i;

const LOCAL_ORIGIN_REGEX =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$|^tauri:\/\/localhost$|^https?:\/\/tauri\.localhost$/i;

function buildSseCorsHeaders(reply: FastifyReply): Record<string, string> {
  const headers: Record<string, string> = {};
  if (typeof reply.getHeaders === "function") {
    for (const [key, val] of Object.entries(reply.getHeaders())) {
      const lower = key.toLowerCase();
      if (lower.startsWith("access-control-") || lower === "vary") {
        if (typeof val === "string") headers[key] = val;
        else if (Array.isArray(val)) headers[key] = val.join(", ");
      }
    }
  }
  if (!headers["access-control-allow-origin"] && !headers["Access-Control-Allow-Origin"]) {
    const origin =
      typeof reply.request?.headers?.origin === "string"
        ? reply.request.headers.origin
        : undefined;
    if (origin) {
      const envCors = process.env.CORS_ORIGIN?.trim();
      let allowed = false;
      if (envCors) {
        allowed = envCors === "*" || envCors.split(",").map((o) => o.trim()).includes(origin);
      } else if (LOCAL_ORIGIN_REGEX.test(origin)) {
        allowed = true;
      } else {
        const reqHost = reply.request?.headers?.host?.trim().toLowerCase();
        if (reqHost) {
          try {
            if (new URL(origin).host.toLowerCase() === reqHost) allowed = true;
          } catch { }
        }
      }
      if (allowed) {
        headers["Access-Control-Allow-Origin"] = origin;
        headers["Access-Control-Allow-Credentials"] = "true";
        headers["Vary"] = "Origin";
      }
    }
  }
  return headers;
}

function isRawWritable(raw: FastifyReply["raw"]): boolean {
  return !raw.destroyed && !raw.writableEnded && !(raw as any).writableDestroyed;
}

function getKnownMcpServerNames(): string[] {
  try {
    const rows = db.prepare<[], { name: string }>("SELECT name FROM mcp_servers").all();
    return rows
      .map((r) => r.name)
      .filter((n): n is string => typeof n === "string" && n.length > 0)
      .sort((a, b) => b.length - a.length);
  } catch {
    return [];
  }
}

export function isMcpToolAllowedForReadOnlySubagent(tool: McpToolDefinition): boolean {
  if (tool.annotations?.destructiveHint === true) {
    return false;
  }
  if (tool.annotations?.readOnlyHint === false) {
    return false;
  }
  if (tool.annotations?.readOnlyHint === true) {
    return true;
  }

  let rawName = tool.name;
  const prefix = tool.serverName ? `${tool.serverName}__` : "";
  if (prefix && tool.name.startsWith(prefix)) {
    rawName = tool.name.slice(prefix.length);
  } else if (prefix && tool.name.toLowerCase().startsWith(prefix.toLowerCase())) {
    rawName = tool.name.slice(prefix.length);
  } else {
    const knownServers = getKnownMcpServerNames();
    const matchedServer = knownServers.find(
      (srv) =>
        tool.name.startsWith(`${srv}__`) ||
        tool.name.toLowerCase().startsWith(`${srv.toLowerCase()}__`)
    );
    if (matchedServer) {
      rawName = tool.name.slice(matchedServer.length + 2);
    } else if (tool.name.includes("__")) {
      rawName = tool.name.slice(tool.name.indexOf("__") + 2);
    }
  }

  const tokens = rawName
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

  if (tokens.some((tok) => MUTATING_MCP_NAME_TOKENS.has(tok))) {
    return false;
  }
  if (tool.description && MUTATING_MCP_DESCRIPTION_RX.test(tool.description)) {
    return false;
  }
  return true;
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function lookupModelDisplayName(modelId: string): string | undefined {
  if (!modelId) return undefined;
  try {
    const row = db
      .prepare<[string], { name: string | null }>("SELECT name FROM model_settings WHERE id = ?")
      .get(modelId);
    const trimmed = row?.name?.trim();
    return trimmed || undefined;
  } catch {
    return undefined;
  }
}

function rowToSummary(row: SubagentRunRow): SubagentRunSummary {
  const modelDisplayName = lookupModelDisplayName(row.model);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    parentMessageId: row.parent_message_id ?? null,
    parentCallId: row.parent_call_id ?? null,
    title: row.title,
    instructions: row.instructions,
    allowWrites: Boolean(row.allow_writes),
    model: row.model,
    ...(modelDisplayName ? { modelDisplayName } : {}),
    status: row.status as SubagentStatus,
    report: row.report ?? null,
    filesChanged: safeParseJson<SubagentFileChange[]>(row.files_changed, []),
    stats: safeParseJson<SubagentRunStats | null>(row.stats, null),
    error: row.error ?? null,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? null,
  };
}

function rowToDetail(row: SubagentRunRow): SubagentRunDetail {
  return {
    ...rowToSummary(row),
    transcript: row.transcript ?? "",
  };
}

function defaultResolveModel(modelId: string): ResolvedSubagentModel {
  let targetModelId = modelId;
  const settingRow = db
    .prepare<[string], ModelSettingRow>("SELECT * FROM model_settings WHERE id = ?")
    .get(modelId);
  if (settingRow && settingRow.is_preset && settingRow.base_model_id) {
    targetModelId = settingRow.base_model_id;
  }

  const resolved = backendRegistry.resolveModelId(targetModelId);
  if (!resolved) {
    throw new Error(
      `Model "${modelId}" (resolved to "${targetModelId}") does not match any configured backend prefix.`
    );
  }
  const { backend, rawModelId } = resolved;
  if (!backend.isEnabled) {
    throw new Error(`Backend "${backend.name}" is disabled.`);
  }
  const adapter = getAdapter(backend.apiType);
  return {
    displayModelId: modelId,
    rawModelId,
    backend,
    adapter,
    settingRow,
  };
}

export class SubagentManager {
  private activeRuns = new Map<string, ActiveSubagentRun>();
  private runningSlots = 0;
  private waitQueue: SemaphoreWaiter[] = [];
  private resolveModelImpl: (modelId: string) => ResolvedSubagentModel;
  private runLoopImpl: (opts: RunAgentLoopOptions) => Promise<RunAgentLoopResult>;

  constructor(deps: SubagentManagerDeps = {}) {
    this.resolveModelImpl = deps.resolveModel ?? defaultResolveModel;
    this.runLoopImpl = deps.runLoop ?? runAgentLoop;
  }

  private acquireSlot(maxConcurrent: number, signal: AbortSignal): Promise<void> {
    const cap = Math.max(1, Math.min(10, Math.floor(maxConcurrent) || 2));
    if (signal.aborted) {
      const err = new Error("Aborted before acquiring concurrency slot");
      err.name = "AbortError";
      return Promise.reject(err);
    }
    if (this.runningSlots < cap) {
      this.runningSlots++;
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = {
        resolve: () => {
          waiter.cleanup?.();
          resolve();
        },
        reject: (err: Error) => {
          waiter.cleanup?.();
          reject(err);
        },
      };

      const onAbort = () => {
        const idx = this.waitQueue.indexOf(waiter);
        if (idx >= 0) this.waitQueue.splice(idx, 1);
        const err = new Error("Aborted while queued");
        err.name = "AbortError";
        waiter.reject(err);
      };

      waiter.cleanup = () => {
        signal.removeEventListener("abort", onAbort);
      };

      signal.addEventListener("abort", onAbort, { once: true });
      this.waitQueue.push(waiter);
    });
  }

  private releaseSlot() {
    if (this.waitQueue.length > 0) {
      const next = this.waitQueue.shift()!;
      next.resolve();
      return;
    }
    this.runningSlots = Math.max(0, this.runningSlots - 1);
  }

  private writeToSubscribers(active: ActiveSubagentRun, payload: Record<string, any>, flushImmediate = false) {
    if (active.subscribers.size === 0) return;
    const line = flushImmediate
      ? `data: ${JSON.stringify(payload)}\n\n${SSE_FLUSH_PADDING}`
      : `data: ${JSON.stringify(payload)}\n\n`;
    for (const sub of active.subscribers) {
      if (!isRawWritable(sub.raw)) {
        active.subscribers.delete(sub);
        continue;
      }
      try {
        sub.raw.write(line);
      } catch {
        active.subscribers.delete(sub);
      }
    }
  }

  private flushRunSnapshotToDb(active: ActiveSubagentRun, force = false) {
    const now = Date.now();
    if (!force && (!active.dirty || now - active.lastDbFlushAt < SNAPSHOT_INTERVAL_MS)) {
      return;
    }
    try {
      const convExists = db
        .prepare<[string], { id: string }>("SELECT id FROM conversations WHERE id = ?")
        .get(active.summary.conversationId);
      if (!convExists) {
        // Conversation row not yet created (e.g. turn 1 before persistChatTurn); keep dirty so
        // flushPendingForConversation persists it as soon as the conversation row is saved.
        active.dirty = true;
        return;
      }
      const parentMsgExists = active.summary.parentMessageId
        ? Boolean(
            db
              .prepare<[string], { id: string }>("SELECT id FROM messages WHERE id = ?")
              .get(active.summary.parentMessageId)
          )
        : false;
      const effectiveParentMsgId = parentMsgExists ? active.summary.parentMessageId : null;
      db.prepare(
        `INSERT INTO subagent_runs (
           id, conversation_id, parent_message_id, parent_call_id,
           title, instructions, allow_writes, model, status,
           report, transcript, files_changed, stats, error, started_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           parent_message_id = COALESCE(excluded.parent_message_id, subagent_runs.parent_message_id),
           status = excluded.status,
           report = excluded.report,
           transcript = excluded.transcript,
           files_changed = excluded.files_changed,
           stats = excluded.stats,
           error = excluded.error,
           started_at = excluded.started_at,
           finished_at = excluded.finished_at`
      ).run(
        active.summary.id,
        active.summary.conversationId,
        effectiveParentMsgId,
        active.summary.parentCallId,
        active.summary.title,
        active.summary.instructions,
        active.summary.allowWrites ? 1 : 0,
        active.summary.model,
        active.summary.status,
        active.summary.report,
        active.liveTranscript,
        JSON.stringify(active.summary.filesChanged),
        active.summary.stats ? JSON.stringify(active.summary.stats) : null,
        active.summary.error,
        active.summary.startedAt,
        active.summary.finishedAt
      );
      active.lastDbFlushAt = now;
      active.dirty = false;
      active.needsParentMessageLink = Boolean(active.summary.parentMessageId && !parentMsgExists);
    } catch (err) {
      active.dirty = true;
      console.error(`[subagent] Failed to persist snapshot for ${active.summary.id}:`, err);
    }
  }

  public flushPendingForConversation(conversationId: string) {
    for (const [runId, active] of this.activeRuns.entries()) {
      if (active.summary.conversationId === conversationId) {
        if (active.dirty || active.needsParentMessageLink) {
          this.flushRunSnapshotToDb(active, true);
        }
        if (active.isDone && !active.dirty) {
          this.activeRuns.delete(runId);
        }
      }
    }
  }

  public async spawn(
    args: SpawnSubagentArgs,
    parentCtx: SubagentParentContext
  ): Promise<SpawnSubagentResult> {
    const runId = crypto.randomUUID();
    const startedAt = Date.now();

    const chosenModelId =
      args.model ||
      (parentCtx.settings.defaultModel?.trim() || "") ||
      parentCtx.parentModel;

    // Resolve backend & adapter before inserting so invalid model errors fail cleanly
    const resolvedModel = this.resolveModelImpl(chosenModelId);
    const effectiveAllowWrites = parseBooleanArg(args.allowWrites, false);
    const effectiveWorkspaceWriteEnabled = Boolean(
      parentCtx.workspacePath && parentCtx.workspaceWriteEnabled && effectiveAllowWrites
    );

    const modelDisplayName =
      resolvedModel.settingRow?.name?.trim() ||
      lookupModelDisplayName(resolvedModel.displayModelId);

    const summary: SubagentRunSummary = {
      id: runId,
      conversationId: parentCtx.conversationId,
      parentMessageId: parentCtx.parentMessageId || null,
      parentCallId: args.parentCallId ?? null,
      title: args.title,
      instructions: args.instructions,
      allowWrites: effectiveAllowWrites,
      model: resolvedModel.displayModelId,
      ...(modelDisplayName ? { modelDisplayName } : {}),
      status: "queued",
      report: null,
      filesChanged: [],
      stats: { toolCallCount: 0, passes: 0, durationMs: 0 },
      error: null,
      startedAt,
      finishedAt: null,
    };

    const childAbortController = new AbortController();
    const active: ActiveSubagentRun = {
      summary,
      liveTranscript: "",
      activeToolExecutions: new Map(),
      abortController: childAbortController,
      interrupt: new RunInterruptHandle(),
      abortReason: null,
      subscribers: new Set(),
      isDone: false,
      lastDbFlushAt: startedAt,
      dirty: false,
      needsParentMessageLink: false,
    };

    const onParentAbort = () => {
      if (!active.abortReason) {
        active.abortReason = "cancelled";
      }
      if (!childAbortController.signal.aborted) {
        childAbortController.abort();
      }
    };
    if (parentCtx.parentAbortSignal.aborted) {
      onParentAbort();
    } else {
      parentCtx.parentAbortSignal.addEventListener("abort", onParentAbort, { once: true });
    }

    this.activeRuns.set(runId, active);
    active.dirty = true;
    this.flushRunSnapshotToDb(active, true);

    const emitParent = (type: string, payload: Record<string, any>) => {
      try {
        parentCtx.onParentEvent(type, payload);
      } catch { }
    };

    emitParent("subagent_started", {
      runId: summary.id,
      conversationId: summary.conversationId,
      parentCallId: summary.parentCallId,
      title: summary.title,
      instructions: summary.instructions,
      allowWrites: summary.allowWrites,
      model: summary.model,
      ...(summary.modelDisplayName ? { modelDisplayName: summary.modelDisplayName } : {}),
      status: summary.status,
      startedAt: summary.startedAt,
    });

    let acquiredSlot = false;
    let loopResult: RunAgentLoopResult;

    try {
      await this.acquireSlot(parentCtx.settings.maxConcurrent, childAbortController.signal);
      acquiredSlot = true;

      const activeStartedAt = Date.now();
      active.summary.startedAt = activeStartedAt;
      active.summary.status = "running";
      active.dirty = true;
      this.flushRunSnapshotToDb(active, true);

      const statusPayload = {
        type: "subagent_event",
        runId,
        conversationId: parentCtx.conversationId,
        event: { kind: "status", status: "running" as SubagentStatus, startedAt: activeStartedAt },
      };
      emitParent("subagent_event", {
        runId,
        conversationId: parentCtx.conversationId,
        event: statusPayload.event,
      });
      this.writeToSubscribers(active, statusPayload, true);

      // Build subagent BuiltInToolContext and filtered tool definitions
      const modelCapabilities = {
        image: Boolean(resolvedModel.settingRow?.can_image),
        audio: Boolean(resolvedModel.settingRow?.can_audio),
        video: Boolean(resolvedModel.settingRow?.can_video),
      };

      const inheritedSkills = Array.isArray(parentCtx.activeSkills) ? parentCtx.activeSkills : [];

      const subagentBuiltInCtx: BuiltInToolContext & { subagentAllowWrites?: boolean } = {
        conversationId: parentCtx.conversationId,
        folderId: parentCtx.folderId ?? null,
        folderName: parentCtx.folderName ?? null,
        uploadsDir: parentCtx.uploadsDir,
        activeSkillIds: inheritedSkills.map((s: any) => s.id).filter(Boolean),
        activeSkills: inheritedSkills,
        memoryEnabled: parentCtx.memoryEnabled,
        crossChatRecallEnabled: parentCtx.crossChatRecallEnabled,
        crossChatIncludeArchived: parentCtx.crossChatIncludeArchived,
        workspacePath: parentCtx.workspacePath,
        workspaceWriteEnabled: effectiveWorkspaceWriteEnabled,
        workspaceApprovalMode: parentCtx.workspaceApprovalMode,
        autoApproveCommands: parentCtx.workspaceApprovalMode === "never",
        networkToolsEnabled: parentCtx.networkToolsEnabled,
        modelCapabilities,
        isSubagent: true,
        subagentId: runId,
        subagentTitle: args.title,
        subagentsEnabled: false,
        subagentAllowWrites: effectiveAllowWrites,
      };

      const resolvedSandbox = await resolveActiveSandbox();
      const allowedBuiltIns = filterBuiltInToolsForSubagent(
        builtInToolRegistry.getAllTools(),
        subagentBuiltInCtx,
        {
          allowWrites: effectiveAllowWrites,
          allowNetwork: parentCtx.networkToolsEnabled,
          disabledTools: parentCtx.disabledBuiltInTools,
          parentHasWritableWorkspace: Boolean(
            parentCtx.workspacePath && parentCtx.workspaceWriteEnabled
          ),
          sandboxKind: resolvedSandbox.kind,
        }
      );

      const allowedBuiltInNames = new Set(allowedBuiltIns.map((t) => t.name));
      const rawAllowedMcpTools = parentCtx.settings.allowMcp ? parentCtx.mcpTools : [];
      const allowedMcpTools = effectiveAllowWrites
        ? rawAllowedMcpTools
        : rawAllowedMcpTools.filter(isMcpToolAllowedForReadOnlySubagent);

      const toolDefinitions: any[] = [];
      if (allowedMcpTools.length > 0) {
        toolDefinitions.push(...mcpToolsToOpenAIFormat(allowedMcpTools));
      }
      for (const bTool of allowedBuiltIns) {
        const params =
          typeof bTool.parameters === "function"
            ? bTool.parameters(subagentBuiltInCtx)
            : bTool.parameters;
        const desc = bTool.getDescription
          ? bTool.getDescription(subagentBuiltInCtx)
          : bTool.description;
        toolDefinitions.push({
          type: "function",
          function: {
            name: bTool.name.trim(),
            description: desc.trim(),
            parameters: params,
          },
        });
      }

      const systemPrompt = buildSubagentSystemPrompt({
        title: args.title,
        instructions: args.instructions,
        allowWrites: effectiveAllowWrites,
        workspacePath: parentCtx.workspacePath,
        workspaceWriteEnabled: effectiveWorkspaceWriteEnabled,
        workspaceApprovalMode: parentCtx.workspaceApprovalMode,
        workspaceSource: parentCtx.workspaceSource,
        activeSkills: inheritedSkills,
      });

      const initialMessages = [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: `Begin task "${args.title}". Follow your instructions carefully and return a concise final report when finished.`,
        },
      ];

      const extraParams: Record<string, any> = {};
      const sr = resolvedModel.settingRow;
      if (sr) {
        if (sr.seed !== null && sr.seed !== undefined) extraParams.seed = sr.seed;
        if (sr.max_tokens !== null && sr.max_tokens !== undefined) extraParams.max_tokens = sr.max_tokens;
        if (sr.top_k !== null && sr.top_k !== undefined) extraParams.top_k = sr.top_k;
        if (sr.top_p !== null && sr.top_p !== undefined) extraParams.top_p = sr.top_p;
        if (sr.min_p !== null && sr.min_p !== undefined) extraParams.min_p = sr.min_p;
        if (sr.presence_penalty !== null && sr.presence_penalty !== undefined) extraParams.presence_penalty = sr.presence_penalty;
        if (sr.frequency_penalty !== null && sr.frequency_penalty !== undefined) extraParams.frequency_penalty = sr.frequency_penalty;
        if (sr.repeat_penalty !== null && sr.repeat_penalty !== undefined) extraParams.repeat_penalty = sr.repeat_penalty;
        if (sr.reasoning_effort) extraParams.reasoning_effort = sr.reasoning_effort;
        if (sr.ctx_length !== null && sr.ctx_length !== undefined) {
          extraParams.num_ctx = sr.ctx_length;
        }
      }
      let finalSubagentTemperature = sr?.temperature ?? undefined;
      if (parentCtx.samplingOverrides && chosenModelId === parentCtx.parentModel) {
        if (parentCtx.samplingOverrides.maxTokens !== null && parentCtx.samplingOverrides.maxTokens !== undefined) {
          extraParams.max_tokens = parentCtx.samplingOverrides.maxTokens;
        }
        if (parentCtx.samplingOverrides.reasoningEffort) {
          extraParams.reasoning_effort = parentCtx.samplingOverrides.reasoningEffort;
        }
        if (parentCtx.samplingOverrides.temperature !== null && parentCtx.samplingOverrides.temperature !== undefined) {
          finalSubagentTemperature = parentCtx.samplingOverrides.temperature;
        }
      }

      const onEvent = (ev: SubagentLoopEvent) => {
        if (ev.kind === "delta") {
          active.liveTranscript += ev.text;
          active.dirty = true;
          this.flushRunSnapshotToDb(active, false);
          const payload = {
            type: "subagent_event",
            runId,
            conversationId: parentCtx.conversationId,
            event: ev,
          };
          emitParent("subagent_event", {
            runId,
            conversationId: parentCtx.conversationId,
            event: ev,
          });
          this.writeToSubscribers(active, payload, false);
        } else if (ev.kind === "tool_execution") {
          const exec = ev.execution;
          const isTerminal =
            exec.status === "completed" ||
            exec.status === "error" ||
            exec.status === "cancelled";
          if (isTerminal) {
            active.activeToolExecutions.delete(exec.callId);
            active.liveTranscript += `\n<tool_execution>${JSON.stringify(exec)}</tool_execution>\n`;
            if (active.summary.stats) {
              active.summary.stats.toolCallCount += 1;
            }
          } else if (exec.callId) {
            active.activeToolExecutions.set(exec.callId, exec);
          }
          active.dirty = true;
          this.flushRunSnapshotToDb(active, isTerminal || exec.status === "awaiting_approval");

          const payload = {
            type: "subagent_event",
            runId,
            conversationId: parentCtx.conversationId,
            event: ev,
          };
          emitParent("subagent_event", {
            runId,
            conversationId: parentCtx.conversationId,
            event: ev,
          });
          this.writeToSubscribers(
            active,
            payload,
            exec.status === "awaiting_approval" || isTerminal
          );
        } else if (ev.kind === "tool_progress") {
          const prog = ev.progress;
          const prev = prog.callId ? active.activeToolExecutions.get(prog.callId) : undefined;
          if (prev) {
            active.activeToolExecutions.set(prog.callId, {
              ...prev,
              message: prog.message ?? prev.message,
              liveOutput: prog.liveOutput ?? prev.liveOutput,
            });
          }
          const payload = {
            type: "subagent_event",
            runId,
            conversationId: parentCtx.conversationId,
            event: ev,
          };
          emitParent("subagent_event", {
            runId,
            conversationId: parentCtx.conversationId,
            event: ev,
          });
          this.writeToSubscribers(active, payload, false);
        } else if (ev.kind === "transcript_replace") {
          active.liveTranscript = ev.transcript;
          if (Array.isArray(ev.clearCallIds)) {
            for (const cid of ev.clearCallIds) {
              active.activeToolExecutions.delete(cid);
            }
          }
          active.dirty = true;
          this.flushRunSnapshotToDb(active, true);
          const payload = {
            type: "subagent_event",
            runId,
            conversationId: parentCtx.conversationId,
            event: ev,
          };
          emitParent("subagent_event", {
            runId,
            conversationId: parentCtx.conversationId,
            event: ev,
          });
          this.writeToSubscribers(active, payload, true);
        } else if (ev.kind === "passthrough") {
          // Forward artifact creation/update notifications without opening the panel or injecting cards
          if (ev.eventType === "artifact_created" || ev.eventType === "artifact_updated") {
            emitParent(ev.eventType, {
              ...ev.payload,
              openPanel: false,
              includeCard: false,
            });
          }
        }
      };

      let dynamicContextLimit: number | null = resolvedModel.settingRow?.ctx_length ?? null;
      loopResult = await this.runLoopImpl({
        runId,
        title: args.title,
        conversationId: parentCtx.conversationId,
        adapter: resolvedModel.adapter,
        buildParams: {
          backend: resolvedModel.backend,
          modelId: resolvedModel.rawModelId,
          extraParams,
          temperature: finalSubagentTemperature,
          onConfigFix: (fixes: Record<string, any>) => {
            if (typeof fixes.ctx_length === "number" && fixes.ctx_length > 0) {
              dynamicContextLimit = fixes.ctx_length;
            }
          },
        },
        initialMessages,
        toolDefinitions,
        allowedBuiltInToolNames: allowedBuiltInNames,
        builtInCtx: subagentBuiltInCtx,
        mcpTools: allowedMcpTools,
        contextLimit: dynamicContextLimit,
        getContextLimit: () => dynamicContextLimit,
        completionReserve: resolvedModel.settingRow?.max_tokens ?? 2048,
        overflowBehavior: parentCtx.overflowBehavior,
        maxToolRounds: Math.max(1, parentCtx.settings.maxToolRounds),
        timeoutMs: parentCtx.settings.timeoutSec > 0 ? Math.max(5, parentCtx.settings.timeoutSec) * 1000 : 0,
        loopDetection: {
          enabled: parentCtx.settings.loopDetectionEnabled !== false,
          sensitivity: parentCtx.settings.loopDetectionSensitivity ?? "balanced",
        },
        interrupt: active.interrupt,
        abortController: childAbortController,
        getAbortReason: () => active.abortReason,
        onTimeout: () => {
          if (!active.abortReason) active.abortReason = "timeout";
        },
        onEvent,
      });
    } catch (err) {
      const isAbort = (err as any)?.name === "AbortError" || childAbortController.signal.aborted;
      const status: SubagentStatus = isAbort
        ? active.abortReason === "stopped_by_user"
          ? "stopped_by_user"
          : active.abortReason === "timeout"
            ? "timeout"
            : "cancelled"
        : "error";
      loopResult = {
        finalContent: "",
        transcriptContent: active.liveTranscript,
        filesChanged: [],
        stats: {
          ...(active.summary.stats ?? {}),
          toolCallCount: active.summary.stats?.toolCallCount ?? 0,
          passes: active.summary.stats?.passes ?? 0,
          durationMs: Math.max(0, Date.now() - (active.summary.startedAt || startedAt)),
        },
        status,
        error: isAbort ? null : err instanceof Error ? err.message : String(err),
      };
    } finally {
      parentCtx.parentAbortSignal.removeEventListener("abort", onParentAbort);
      if (acquiredSlot) {
        this.releaseSlot();
      }
    }

    const finishedAt = Date.now();
    active.liveTranscript = loopResult.transcriptContent || active.liveTranscript;
    active.activeToolExecutions.clear();
    active.summary.status = loopResult.status;
    active.summary.report = loopResult.finalContent;
    active.summary.filesChanged = loopResult.filesChanged;
    active.summary.stats = loopResult.stats;
    active.summary.error = loopResult.error;
    active.summary.finishedAt = finishedAt;
    active.isDone = true;
    active.dirty = true;

    this.flushRunSnapshotToDb(active, true);

    const finishedPayload = {
      type: "subagent_finished",
      runId,
      conversationId: parentCtx.conversationId,
      status: loopResult.status,
      report: loopResult.finalContent,
      filesChanged: loopResult.filesChanged,
      stats: loopResult.stats,
      error: loopResult.error,
      finishedAt,
    };

    emitParent("subagent_finished", {
      runId,
      conversationId: parentCtx.conversationId,
      status: loopResult.status,
      report: loopResult.finalContent,
      filesChanged: loopResult.filesChanged,
      stats: loopResult.stats,
      error: loopResult.error,
      finishedAt,
    });

    this.writeToSubscribers(active, finishedPayload, true);
    for (const sub of active.subscribers) {
      try {
        if (isRawWritable(sub.raw)) {
          sub.raw.write("data: [DONE]\n\n");
          sub.raw.end();
        }
      } catch { }
    }
    active.subscribers.clear();

    const cleanupTimer = setTimeout(() => {
      const current = this.activeRuns.get(runId);
      if (current === active && !current.dirty && !current.needsParentMessageLink) {
        this.activeRuns.delete(runId);
      }
    }, 5000);
    cleanupTimer.unref?.();

    return {
      runId,
      title: args.title,
      allowWrites: effectiveAllowWrites,
      model: resolvedModel.displayModelId,
      status: loopResult.status,
      report: loopResult.finalContent,
      filesChanged: loopResult.filesChanged,
      stats: loopResult.stats,
      error: loopResult.error,
    };
  }

  public stop(runId: string): boolean {
    const active = this.activeRuns.get(runId);
    if (!active || active.isDone) return false;
    active.abortReason = "stopped_by_user";
    if (!active.abortController.signal.aborted) {
      active.abortController.abort();
    }
    return true;
  }

  /**
   * Manual loop-recovery interrupt: aborts only the current generation pass or tool round, discards
   * that pass, and retries with tools still enabled and a loop-recovery nudge (unlike `stop`, which
   * terminates the subagent). Only valid for a running subagent.
   */
  public interrupt(runId: string): boolean {
    const active = this.activeRuns.get(runId);
    if (!active || active.isDone || active.summary.status !== "running") return false;
    active.interrupt.request();
    return true;
  }

  public interruptAllForConversation(conversationId: string): number {
    let count = 0;
    for (const active of this.activeRuns.values()) {
      if (
        active.summary.conversationId === conversationId &&
        !active.isDone &&
        active.summary.status === "running"
      ) {
        active.interrupt.request();
        count++;
      }
    }
    return count;
  }

  public stopAllForConversation(conversationId: string): number {
    let count = 0;
    for (const active of this.activeRuns.values()) {
      if (active.summary.conversationId === conversationId && !active.isDone) {
        active.abortReason = "cancelled";
        if (!active.abortController.signal.aborted) {
          active.abortController.abort();
        }
        count++;
      }
    }
    return count;
  }

  public stopAll(): void {
    for (const active of this.activeRuns.values()) {
      if (!active.isDone) {
        active.abortReason = "cancelled";
        if (!active.abortController.signal.aborted) {
          active.abortController.abort();
        }
      }
      for (const sub of active.subscribers) {
        try {
          if (isRawWritable(sub.raw)) {
            sub.raw.write("data: [DONE]\n\n");
            sub.raw.end();
          }
        } catch { }
      }
      active.subscribers.clear();
    }
  }

  public listByConversation(conversationId: string): SubagentRunSummary[] {
    const rows = db
      .prepare<[string], SubagentRunRow>(
        `SELECT id, conversation_id, parent_message_id, parent_call_id,
                title, instructions, allow_writes, model, status,
                report, '' AS transcript, files_changed, stats, error, started_at, finished_at
         FROM subagent_runs
         WHERE conversation_id = ?
         ORDER BY started_at ASC`
      )
      .all(conversationId);

    const results = rows.map((row) => {
      const live = this.activeRuns.get(row.id);
      if (live) {
        return { ...live.summary };
      }
      return rowToSummary(row);
    });

    // Include any in-memory run whose DB insert might have been skipped
    for (const live of this.activeRuns.values()) {
      if (
        live.summary.conversationId === conversationId &&
        !results.some((r) => r.id === live.summary.id)
      ) {
        results.push({ ...live.summary });
      }
    }

    return results;
  }

  public getById(runId: string): SubagentRunDetail | null {
    const live = this.activeRuns.get(runId);
    if (live) {
      return {
        ...live.summary,
        transcript: live.liveTranscript,
      };
    }
    const row = db
      .prepare<[string], SubagentRunRow>("SELECT * FROM subagent_runs WHERE id = ?")
      .get(runId);
    if (!row) return null;
    return rowToDetail(row);
  }

  public subscribe(runId: string, reply: FastifyReply): boolean {
    const live = this.activeRuns.get(runId);
    const persisted = live ? null : this.getById(runId);
    if (!live && !persisted) {
      return false;
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      ...buildSseCorsHeaders(reply),
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.flushHeaders?.();

    if (live && !live.isDone) {
      const snapshot = {
        type: "subagent_snapshot",
        run: live.summary,
        transcript: live.liveTranscript,
        activeToolExecutions: Array.from(live.activeToolExecutions.values()),
      };
      try {
        if (isRawWritable(reply.raw)) {
          reply.raw.write(`data: ${JSON.stringify(snapshot)}\n\n${SSE_FLUSH_PADDING}`);
          live.subscribers.add(reply);
        }
      } catch { }
      const onClose = () => {
        live.subscribers.delete(reply);
      };
      reply.raw.on("close", onClose);
      return true;
    }

    const detail = live
      ? { ...live.summary, transcript: live.liveTranscript }
      : persisted!;
    const snapshot = {
      type: "subagent_snapshot",
      run: detail,
      transcript: detail.transcript,
      activeToolExecutions: [],
    };
    try {
      if (isRawWritable(reply.raw)) {
        reply.raw.write(`data: ${JSON.stringify(snapshot)}\n\n`);
        reply.raw.write("data: [DONE]\n\n");
        reply.raw.end();
      }
    } catch { }
    return true;
  }

  public markInterruptedRunsOnStartup(): number {
    const now = Date.now();
    const res = db
      .prepare(
        `UPDATE subagent_runs
         SET status = 'error',
             error = COALESCE(error, 'Interrupted by server restart'),
             finished_at = COALESCE(finished_at, ?)
         WHERE status IN ('running', 'queued')`
      )
      .run(now);
    return res.changes;
  }

  public getRunningCount(): number {
    return this.runningSlots;
  }
}

export const subagentManager = new SubagentManager();

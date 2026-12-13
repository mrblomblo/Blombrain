import type { FastifyInstance, FastifyRequest } from "fastify";
import fs from "node:fs";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import db from "../db.js";
import { webServerManager } from "../services/webServer.js";
import {
  clearSandboxDetectionCache,
  getSandboxStatus,
  normalizeSandboxProviderPreference,
  sanitizeDockerImage,
} from "../services/sandbox/index.js";
import {
  MAIN_MODEL_MAX_TOOL_ROUNDS,
  type GlobalSettingsRow,
  type GlobalSettingsOut,
  type AttachmentRow,
} from "../types.js";
import {
  ctxOverflowBehaviorSchema,
  parseWithSchema,
  reasoningInjectionModeSchema,
  stringArraySchema,
  z,
} from "../utils/validation.js";

const sandboxStatusQuerySchema = z.object({
  refresh: z.string().optional(),
});

const globalSettingsPatchBodySchema = z.object({
  userName: z.string().optional(),
  userAvatar: z.string().nullable().optional(),
  theme: z.string().optional(),
  autoNameMode: z.enum(["first_words", "active_model", "designated_model"]).optional(),
  autoNameModel: z.string().nullable().optional(),
  toolRoutingMode: z.enum(["off", "active_model", "designated_model"]).optional(),
  toolRoutingModel: z.string().nullable().optional(),
  ctxOverflowBehavior: ctxOverflowBehaviorSchema.optional(),
  reasoningInjectionMode: reasoningInjectionModeSchema.optional(),
  networkToolsEnabled: z.boolean().optional(),
  artifactNetworkEnabled: z.boolean().optional(),
  disabledBuiltInTools: stringArraySchema.optional(),
  memoryEnabled: z.boolean().optional(),
  crossChatRecallEnabled: z.boolean().optional(),
  crossChatIncludeArchived: z.boolean().optional(),
  embeddingModel: z.string().nullable().optional(),
  sttProvider: z.enum(["browser", "openai_compatible", "local_cli"]).optional(),
  sttEndpoint: z.string().nullable().optional(),
  sttModel: z.string().nullable().optional(),
  sttDevice: z.enum(["cpu", "gpu"]).optional(),
  ttsProvider: z.enum(["browser", "openai_compatible", "local_cli"]).optional(),
  ttsEndpoint: z.string().nullable().optional(),
  ttsModel: z.string().nullable().optional(),
  ttsVoice: z.string().nullable().optional(),
  ttsDevice: z.enum(["cpu", "gpu"]).optional(),
  speechIdleTimeoutSec: z.number().finite().optional(),
  webEnabled: z.boolean().optional(),
  webHost: z.string().optional(),
  webPort: z.number().int().min(1).max(65535).optional(),
  sandboxProvider: z.enum(["auto", "bwrap", "seatbelt", "docker"]).optional(),
  sandboxDockerImage: z.string().optional(),
  sandboxAllowUnsandboxed: z.boolean().optional(),
  subagentsEnabled: z.boolean().optional(),
  subagentMaxConcurrent: z.number().finite().optional(),
  subagentMaxToolRounds: z.number().finite().optional(),
  subagentTimeoutSec: z.number().finite().optional(),
  subagentAllowedModels: stringArraySchema.optional(),
  subagentDefaultModel: z.string().nullable().optional(),
  subagentAllowMcp: z.boolean().optional(),
  loopDetectionEnabled: z.boolean().optional(),
  loopDetectionSensitivity: z.enum(["relaxed", "balanced", "strict"]).optional(),
  password: z.string().optional(),
  currentPassword: z.string().optional(),
});

function isSecureRequest(req: FastifyRequest): boolean {
  return req.protocol === "https";
}

function rowToSettings(row: GlobalSettingsRow): GlobalSettingsOut {
  let disabledBuiltInTools: string[] = [];
  if (row.disabled_builtin_tools) {
    try {
      const parsed = JSON.parse(row.disabled_builtin_tools);
      if (Array.isArray(parsed)) disabledBuiltInTools = parsed.map(String);
    } catch { }
  }
  let subagentAllowedModels: string[] = [];
  if (row.subagent_allowed_models) {
    try {
      const parsed = JSON.parse(row.subagent_allowed_models);
      if (Array.isArray(parsed)) {
        subagentAllowedModels = parsed
          .map((m) => String(m).trim())
          .filter(Boolean);
      }
    } catch { }
  }
  return {
    id: row.id,
    userName: row.user_name,
    userAvatar: row.user_avatar,
    theme: row.theme,
    autoNameMode: (row.auto_name_mode as any) || "first_words",
    autoNameModel: row.auto_name_model ?? null,
    toolRoutingMode: (row.tool_routing_mode as any) || "off",
    toolRoutingModel: row.tool_routing_model ?? null,
    ctxOverflowBehavior: (row.ctx_overflow_behavior as any) || "truncate_middle",
    reasoningInjectionMode: (row.reasoning_injection_mode as any) || "all",
    networkToolsEnabled: !!row.network_tools_enabled,
    artifactNetworkEnabled: !!row.artifact_network_enabled,
    disabledBuiltInTools,
    memoryEnabled: row.memory_enabled !== undefined ? !!row.memory_enabled : true,
    crossChatRecallEnabled: row.cross_chat_recall_enabled !== undefined ? !!row.cross_chat_recall_enabled : true,
    crossChatIncludeArchived: !!row.cross_chat_include_archived,
    embeddingModel: row.embedding_model ?? null,
    sttProvider: (row.stt_provider as any) || "browser",
    sttEndpoint: row.stt_endpoint ?? null,
    sttModel: row.stt_model ?? null,
    sttDevice: (row.stt_device as any) || "cpu",
    ttsProvider: (row.tts_provider as any) || "browser",
    ttsEndpoint: row.tts_endpoint ?? null,
    ttsModel: row.tts_model ?? null,
    ttsVoice: row.tts_voice ?? null,
    ttsDevice: (row.tts_device as any) || "cpu",
    speechIdleTimeoutSec: row.speech_idle_timeout_sec ?? 60,
    webEnabled: !!row.web_enabled,
    webHost: row.web_host || "127.0.0.1",
    webPort: row.web_port ?? 4300,
    sandboxProvider: normalizeSandboxProviderPreference(row.sandbox_provider),
    sandboxDockerImage: sanitizeDockerImage(row.sandbox_docker_image),
    sandboxAllowUnsandboxed: !!row.sandbox_allow_unsandboxed,
    subagentsEnabled: !!row.subagents_enabled,
    subagentMaxConcurrent: Math.max(1, Math.min(5, Number(row.subagent_max_concurrent ?? 2) || 2)),
    subagentMaxToolRounds: Math.max(5, Math.min(MAIN_MODEL_MAX_TOOL_ROUNDS, Number(row.subagent_max_tool_rounds ?? 60) || 60)),
    mainModelMaxToolRounds: MAIN_MODEL_MAX_TOOL_ROUNDS,
    subagentTimeoutSec: Math.max(0, Math.min(86400, Number(row.subagent_timeout_sec ?? 0) || 0)),
    subagentAllowedModels,
    subagentDefaultModel: row.subagent_default_model ?? null,
    subagentAllowMcp: row.subagent_allow_mcp !== undefined ? !!row.subagent_allow_mcp : true,
    loopDetectionEnabled: row.loop_detection_enabled !== undefined ? !!row.loop_detection_enabled : true,
    loopDetectionSensitivity:
      row.loop_detection_sensitivity === "strict" || row.loop_detection_sensitivity === "relaxed"
        ? row.loop_detection_sensitivity
        : "balanced",
  };
}

function validateWebHost(raw: string): string | null {
  let host = raw.trim();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1).trim();
  }
  if (!host || host.length > 255) return null;
  if (/[\s/?#\\]/.test(host) || host.includes("://")) return null;
  return host;
}

export async function settingsRoutes(app: FastifyInstance) {
  // GET /api/settings/web-status
  app.get("/api/settings/web-status", async (_req, reply) => {
    return reply.send(webServerManager.getStatus());
  });
  // GET /api/settings/sandbox-status
  app.get("/api/settings/sandbox-status", async (req, reply) => {
    const query = parseWithSchema(sandboxStatusQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const forceRefresh = query.refresh === "1" || query.refresh === "true";
    const status = await getSandboxStatus(forceRefresh);
    return reply.send(status);
  });
  // GET /api/instance-info (Public)
  app.get("/api/instance-info", async (_req, reply) => {
    const row = db
      .prepare<[string], { theme: string }>("SELECT theme FROM global_settings WHERE id = ?")
      .get("default");

    return reply.send({
      theme: row?.theme ?? "autumn",
    });
  });

  // GET /api/settings
  app.get("/api/settings", async (_req, reply) => {
    const row = db
      .prepare<[string], GlobalSettingsRow>("SELECT * FROM global_settings WHERE id = ?")
      .get("default");

    if (!row) {
      return reply.code(404).send({ error: { message: "Settings not found" } });
    }

    return reply.send(rowToSettings(row));
  });

  // PATCH /api/settings
  app.patch("/api/settings", async (req, reply) => {
    const body = parseWithSchema(globalSettingsPatchBodySchema, req.body, reply);
    if (!body) return;

    const current = db
      .prepare<[string], GlobalSettingsRow>("SELECT * FROM global_settings WHERE id = ?")
      .get("default");

    if (!current) {
      return reply.code(404).send({ error: { message: "Settings not found" } });
    }

    if (body.password !== undefined) {
      if (current.password_hash) {
        if (
          typeof body.currentPassword !== "string" ||
          !(await bcrypt.compare(body.currentPassword, current.password_hash))
        ) {
          return reply.code(403).send({
            error: { message: "Current password is incorrect" },
          });
        }
      }
    }

    const userName = body.userName !== undefined ? body.userName : current.user_name;
    const userAvatar = body.userAvatar !== undefined ? body.userAvatar : current.user_avatar;
    const theme = body.theme !== undefined ? body.theme : current.theme;
    const autoNameMode = body.autoNameMode !== undefined ? body.autoNameMode : current.auto_name_mode;
    const autoNameModel = body.autoNameModel !== undefined ? body.autoNameModel : current.auto_name_model;
    const toolRoutingMode = body.toolRoutingMode !== undefined ? body.toolRoutingMode : (current.tool_routing_mode || "off");
    const toolRoutingModel = body.toolRoutingModel !== undefined ? body.toolRoutingModel : current.tool_routing_model;
    const ctxOverflowBehavior = body.ctxOverflowBehavior !== undefined ? body.ctxOverflowBehavior : (current.ctx_overflow_behavior || "truncate_middle");
    const reasoningInjectionMode = body.reasoningInjectionMode !== undefined ? body.reasoningInjectionMode : (current.reasoning_injection_mode || "all");
    const networkToolsEnabled = body.networkToolsEnabled !== undefined ? (body.networkToolsEnabled ? 1 : 0) : (current.network_tools_enabled ?? 0);
    const artifactNetworkEnabled = body.artifactNetworkEnabled !== undefined ? (body.artifactNetworkEnabled ? 1 : 0) : (current.artifact_network_enabled ?? 0);
    const disabledBuiltInTools =
      body.disabledBuiltInTools !== undefined
        ? JSON.stringify(body.disabledBuiltInTools)
        : (current.disabled_builtin_tools ?? "[]");
    const memoryEnabled =
      body.memoryEnabled !== undefined
        ? (body.memoryEnabled ? 1 : 0)
        : (current.memory_enabled ?? 1);
    const crossChatRecallEnabled =
      body.crossChatRecallEnabled !== undefined
        ? (body.crossChatRecallEnabled ? 1 : 0)
        : (current.cross_chat_recall_enabled ?? 1);
    const crossChatIncludeArchived =
      body.crossChatIncludeArchived !== undefined
        ? (body.crossChatIncludeArchived ? 1 : 0)
        : (current.cross_chat_include_archived ?? 0);
    const embeddingModel =
      body.embeddingModel !== undefined ? body.embeddingModel : (current.embedding_model ?? null);
    const sttProvider =
      body.sttProvider !== undefined ? body.sttProvider : (current.stt_provider || "browser");
    const sttEndpoint =
      body.sttEndpoint !== undefined ? body.sttEndpoint : (current.stt_endpoint ?? null);
    const sttModel =
      body.sttModel !== undefined ? body.sttModel : (current.stt_model ?? null);
    const sttDevice =
      body.sttDevice !== undefined ? body.sttDevice : (current.stt_device || "cpu");
    const ttsProvider =
      body.ttsProvider !== undefined ? body.ttsProvider : (current.tts_provider || "browser");
    const ttsEndpoint =
      body.ttsEndpoint !== undefined ? body.ttsEndpoint : (current.tts_endpoint ?? null);
    const ttsModel =
      body.ttsModel !== undefined ? body.ttsModel : (current.tts_model ?? null);
    const ttsVoice =
      body.ttsVoice !== undefined ? body.ttsVoice : (current.tts_voice ?? null);
    const ttsDevice =
      body.ttsDevice !== undefined ? body.ttsDevice : (current.tts_device || "cpu");
    const speechIdleTimeoutSec =
      body.speechIdleTimeoutSec !== undefined
        ? Math.max(5, Math.min(3600, Number(body.speechIdleTimeoutSec) || 60))
        : (current.speech_idle_timeout_sec ?? 60);

    const webEnabled =
      body.webEnabled !== undefined
        ? (body.webEnabled ? 1 : 0)
        : (current.web_enabled ?? 0);

    let webHost = current.web_host || "127.0.0.1";
    if (body.webHost !== undefined) {
      const cleaned = validateWebHost(body.webHost);
      if (!cleaned) {
        return reply.code(400).send({
          error: {
            message: "Invalid host address. Enter an IP (e.g. 127.0.0.1 or 0.0.0.0) or hostname without scheme or port.",
          },
        });
      }
      webHost = cleaned;
    }

    let webPort = current.web_port ?? 4300;
    if (body.webPort !== undefined) {
      const parsedPort = Number(body.webPort);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        return reply.code(400).send({
          error: { message: "Invalid port. Must be an integer between 1 and 65535." },
        });
      }
      webPort = parsedPort;
    }

    // Validate new userAvatar URL encoding before mutating DB/filesystem
    let newAvatarId: string | null = null;
    if (body.userAvatar !== undefined && body.userAvatar !== current.user_avatar) {
      if (body.userAvatar && body.userAvatar.startsWith("/api/uploads/")) {
        try {
          newAvatarId = decodeURIComponent(body.userAvatar.replace("/api/uploads/", ""));
        } catch {
          return reply.code(400).send({ error: { message: "Invalid userAvatar URL encoding" } });
        }
      }
    }

    // Mark new avatar attachment as purpose = 'avatar', and clean up old avatar if replaced
    if (body.userAvatar !== undefined && body.userAvatar !== current.user_avatar) {
      if (newAvatarId) {
        db.prepare("UPDATE attachments SET purpose = 'avatar' WHERE id = ?").run(newAvatarId);
      }
      if (current.user_avatar && current.user_avatar.startsWith("/api/uploads/")) {
        let oldAvatarId: string | null = null;
        try {
          oldAvatarId = decodeURIComponent(current.user_avatar.replace("/api/uploads/", ""));
        } catch {
          oldAvatarId = null;
        }
        if (oldAvatarId) {
          const stillUsedByModel = db.prepare("SELECT 1 FROM model_settings WHERE icon = ?").get(current.user_avatar);
          if (!stillUsedByModel) {
            const oldRow = db.prepare("SELECT * FROM attachments WHERE id = ? AND message_id IS NULL").get(oldAvatarId) as AttachmentRow | undefined;
            if (oldRow) {
              try {
                if (fs.existsSync(oldRow.disk_path)) fs.unlinkSync(oldRow.disk_path);
              } catch { }
              db.prepare("DELETE FROM attachments WHERE id = ?").run(oldAvatarId);
            }
          }
        }
      }
    }

    if (body.password !== undefined) {
      if (body.password.trim() === "") {
        db.prepare("UPDATE global_settings SET password_hash = NULL WHERE id = 'default'").run();
        db.prepare("DELETE FROM auth_sessions").run();
        reply.clearCookie("blombrain_token", { path: "/" });
      } else {
        const hash = await bcrypt.hash(body.password, 10);
        db.prepare("UPDATE global_settings SET password_hash = ? WHERE id = 'default'").run(hash);
        db.prepare("DELETE FROM auth_sessions").run();

        // Auto-authenticate current session with the new password
        const token = crypto.randomBytes(32).toString("hex");
        db.prepare("INSERT INTO auth_sessions (token, created_at) VALUES (?, ?)").run(
          token,
          Date.now()
        );

        reply.setCookie("blombrain_token", token, {
          path: "/",
          httpOnly: true,
          secure: isSecureRequest(req),
          sameSite: "lax",
          maxAge: 60 * 60 * 24 * 7,
        });
      }
    }

    const sandboxProvider =
      body.sandboxProvider !== undefined
        ? normalizeSandboxProviderPreference(body.sandboxProvider)
        : normalizeSandboxProviderPreference(current.sandbox_provider);
    const sandboxDockerImage =
      body.sandboxDockerImage !== undefined
        ? sanitizeDockerImage(body.sandboxDockerImage)
        : sanitizeDockerImage(current.sandbox_docker_image);
    const sandboxAllowUnsandboxed =
      body.sandboxAllowUnsandboxed !== undefined
        ? (body.sandboxAllowUnsandboxed ? 1 : 0)
        : (current.sandbox_allow_unsandboxed ?? 0);

    const subagentsEnabled =
      body.subagentsEnabled !== undefined
        ? (body.subagentsEnabled ? 1 : 0)
        : (current.subagents_enabled ?? 0);
    const subagentMaxConcurrent =
      body.subagentMaxConcurrent !== undefined
        ? Math.max(1, Math.min(5, Math.round(Number(body.subagentMaxConcurrent) || 2)))
        : (current.subagent_max_concurrent ?? 2);
    const subagentMaxToolRounds =
      body.subagentMaxToolRounds !== undefined
        ? Math.max(5, Math.min(MAIN_MODEL_MAX_TOOL_ROUNDS, Math.round(Number(body.subagentMaxToolRounds) || 60)))
        : (current.subagent_max_tool_rounds ?? 60);
    const subagentTimeoutSec =
      body.subagentTimeoutSec !== undefined
        ? Math.max(0, Math.min(86400, Math.round(Number(body.subagentTimeoutSec) || 0)))
        : (current.subagent_timeout_sec ?? 0);
    const subagentAllowedModels =
      body.subagentAllowedModels !== undefined
        ? JSON.stringify(
            Array.from(
              new Set(
                (Array.isArray(body.subagentAllowedModels) ? body.subagentAllowedModels : [])
                  .map((m) => String(m).trim())
                  .filter(Boolean)
              )
            )
          )
        : (current.subagent_allowed_models ?? "[]");
    const subagentDefaultModel =
      body.subagentDefaultModel !== undefined
        ? (typeof body.subagentDefaultModel === "string" && body.subagentDefaultModel.trim()
            ? body.subagentDefaultModel.trim()
            : null)
        : (current.subagent_default_model ?? null);
    const subagentAllowMcp =
      body.subagentAllowMcp !== undefined
        ? (body.subagentAllowMcp ? 1 : 0)
        : (current.subagent_allow_mcp ?? 1);
    const loopDetectionEnabled =
      body.loopDetectionEnabled !== undefined
        ? (body.loopDetectionEnabled ? 1 : 0)
        : (current.loop_detection_enabled ?? 1);
    const loopDetectionSensitivity =
      body.loopDetectionSensitivity !== undefined
        ? (body.loopDetectionSensitivity === "strict" || body.loopDetectionSensitivity === "relaxed"
            ? body.loopDetectionSensitivity
            : "balanced")
        : (current.loop_detection_sensitivity ?? "balanced");

    db.prepare(`
      UPDATE global_settings
      SET user_name = ?, user_avatar = ?, theme = ?, auto_name_mode = ?, auto_name_model = ?, tool_routing_mode = ?, tool_routing_model = ?, ctx_overflow_behavior = ?, reasoning_injection_mode = ?, network_tools_enabled = ?, artifact_network_enabled = ?, disabled_builtin_tools = ?, memory_enabled = ?, cross_chat_recall_enabled = ?, cross_chat_include_archived = ?, embedding_model = ?, stt_provider = ?, stt_endpoint = ?, stt_model = ?, stt_device = ?, tts_provider = ?, tts_endpoint = ?, tts_model = ?, tts_voice = ?, tts_device = ?, speech_idle_timeout_sec = ?, web_enabled = ?, web_host = ?, web_port = ?, sandbox_provider = ?, sandbox_docker_image = ?, sandbox_allow_unsandboxed = ?, subagents_enabled = ?, subagent_max_concurrent = ?, subagent_max_tool_rounds = ?, subagent_timeout_sec = ?, subagent_allowed_models = ?, subagent_default_model = ?, subagent_allow_mcp = ?, loop_detection_enabled = ?, loop_detection_sensitivity = ?
      WHERE id = 'default'
    `).run(
      userName,
      userAvatar,
      theme,
      autoNameMode,
      autoNameModel,
      toolRoutingMode,
      toolRoutingModel,
      ctxOverflowBehavior,
      reasoningInjectionMode,
      networkToolsEnabled,
      artifactNetworkEnabled,
      disabledBuiltInTools,
      memoryEnabled,
      crossChatRecallEnabled,
      crossChatIncludeArchived,
      embeddingModel,
      sttProvider,
      sttEndpoint,
      sttModel,
      sttDevice,
      ttsProvider,
      ttsEndpoint,
      ttsModel,
      ttsVoice,
      ttsDevice,
      speechIdleTimeoutSec,
      webEnabled,
      webHost,
      webPort,
      sandboxProvider,
      sandboxDockerImage,
      sandboxAllowUnsandboxed,
      subagentsEnabled,
      subagentMaxConcurrent,
      subagentMaxToolRounds,
      subagentTimeoutSec,
      subagentAllowedModels,
      subagentDefaultModel,
      subagentAllowMcp,
      loopDetectionEnabled,
      loopDetectionSensitivity
    );

    if (
      body.sandboxProvider !== undefined ||
      body.sandboxDockerImage !== undefined ||
      body.sandboxAllowUnsandboxed !== undefined
    ) {
      clearSandboxDetectionCache();
    }

    if (
      body.webEnabled !== undefined ||
      body.webHost !== undefined ||
      body.webPort !== undefined
    ) {
      await webServerManager.applyConfig({
        enabled: Boolean(webEnabled),
        host: webHost,
        port: webPort,
      });
    }

    const updated = db
      .prepare<[string], GlobalSettingsRow>("SELECT * FROM global_settings WHERE id = ?")
      .get("default")!;

    return reply.send(rowToSettings(updated));
  });
}


import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import db, { DATA_DIR } from "../db.js";
import { syncModels } from "../services/modelSync.js";
import { backendProcessManager } from "../services/backendProcesses.js";
import { webServerManager } from "../services/webServer.js";
import {
  assertSafeId,
  isContainedPath,
  resolveContainedPath,
} from "../utils/pathSafety.js";
import { isLikelyBinaryBuffer } from "../services/builtinTools/tools/workspaceUtils.js";
import {
  clearSandboxDetectionCache,
  normalizeSandboxProviderPreference,
  sanitizeDockerImage,
} from "../services/sandbox/index.js";
import { parseWithSchema, z } from "../utils/validation.js";

const backupExportQuerySchema = z.object({
  includeSecrets: z.string().optional(),
  includeFiles: z.string().optional(),
});

const backupImportBodySchema = z.object({
  mode: z.enum(["merge", "replace"]).optional().default("merge"),
  bundle: z.looseObject({
    format: z.literal("blombrain-backup"),
    version: z.number().optional(),
    data: z.looseObject({
      globalSettings: z.looseObject({}).nullable().optional(),
      backends: z.array(z.looseObject({})).optional(),
      modelSettings: z.array(z.looseObject({})).optional(),
      mcpServers: z.array(z.looseObject({})).optional(),
      skills: z.array(z.looseObject({})).optional(),
      memories: z.array(z.looseObject({})).optional(),
      folders: z.array(z.looseObject({})).optional(),
      promptTemplates: z.array(z.looseObject({})).optional(),
      commandRules: z.array(z.looseObject({})).optional(),
      conversations: z.array(z.looseObject({})).optional(),
      messages: z.array(z.looseObject({})).optional(),
      scratchpad: z.array(z.looseObject({})).optional(),
      checklists: z.array(z.looseObject({})).optional(),
      compactions: z.array(z.looseObject({})).optional(),
      conversationCompactions: z.array(z.looseObject({})).optional(),
      subagentRuns: z.array(z.looseObject({})).optional(),
      artifacts: z.array(z.looseObject({})).optional(),
      attachments: z.array(z.looseObject({})).optional(),
    }),
  }),
});

const SECRET_KEY_REGEX = /(key|token|secret|password|auth|credential|bearer|cookie|jwt|private)/i;
const MASKED_VALUE = "••••••••";

function collectReferencedAssetIds(data: any): Set<string> {
  const ids = new Set<string>();
  const addUrl = (url: unknown) => {
    if (typeof url !== "string" || !url.startsWith("/api/uploads/")) return;
    const raw = url.slice("/api/uploads/".length).split(/[?#]/)[0];
    try {
      ids.add(decodeURIComponent(raw));
    } catch {
      ids.add(raw);
    }
  };
  if (data?.globalSettings && typeof data.globalSettings === "object") {
    addUrl(data.globalSettings.user_avatar);
  }
  if (Array.isArray(data?.modelSettings)) {
    for (const m of data.modelSettings) {
      if (m && typeof m === "object") {
        addUrl(m.icon);
      }
    }
  }
  return ids;
}

function resolveBackupAttachmentSubdir(att: any, referencedAssetIds: Set<string>): string {
  if (att.conversation_id !== undefined && att.conversation_id !== null) {
    return assertSafeId(att.conversation_id, "attachment conversation_id");
  }
  if (
    att.purpose === "avatar" ||
    att.purpose === "icon" ||
    !att.purpose ||
    referencedAssetIds.has(String(att.id ?? ""))
  ) {
    return "avatars";
  }
  return "staging";
}

function removeUnreferencedFilesInDir(dirPath: string, keepFiles: Set<string>, preserveDirs: Set<string>, rootDir: string): void {
  if (!fs.existsSync(dirPath)) return;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const absPath = path.join(dirPath, entry.name);
    const resolved = path.resolve(absPath);
    if (!isContainedPath(rootDir, resolved)) continue;
    if (entry.isDirectory()) {
      removeUnreferencedFilesInDir(absPath, keepFiles, preserveDirs, rootDir);
      try {
        if (!preserveDirs.has(resolved) && fs.readdirSync(absPath).length === 0) {
          fs.rmdirSync(absPath);
        }
      } catch { }
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      if (!keepFiles.has(resolved)) {
        try {
          fs.unlinkSync(absPath);
        } catch { }
      }
    }
  }
}

function cleanupOrphanedBackupFilesAfterReplace(writtenSkillFiles: Map<string, Set<string>>): void {
  const uploadsRoot = path.resolve(DATA_DIR, "uploads");
  if (fs.existsSync(uploadsRoot)) {
    const keepUploadFiles = new Set<string>();
    const attRows = db.prepare("SELECT disk_path FROM attachments WHERE disk_path IS NOT NULL").all() as Array<{ disk_path: string }>;
    for (const r of attRows) {
      if (r.disk_path) keepUploadFiles.add(path.resolve(r.disk_path));
    }
    const artRows = db.prepare("SELECT disk_path FROM artifacts WHERE disk_path IS NOT NULL").all() as Array<{ disk_path: string }>;
    for (const r of artRows) {
      if (r.disk_path) keepUploadFiles.add(path.resolve(r.disk_path));
    }
    const preserveDirs = new Set<string>([
      uploadsRoot,
      path.resolve(uploadsRoot, "avatars"),
      path.resolve(uploadsRoot, "staging"),
    ]);
    removeUnreferencedFilesInDir(uploadsRoot, keepUploadFiles, preserveDirs, uploadsRoot);
  }

  const skillsRoot = path.resolve(DATA_DIR, "skills");
  if (fs.existsSync(skillsRoot)) {
    const skillRows = db.prepare("SELECT id, dir_path FROM skills").all() as Array<{ id: string; dir_path: string | null }>;
    const activeSkillIds = new Set(skillRows.map((s) => s.id));
    const activeSkillDirs = new Set(
      skillRows.filter((s) => s.dir_path).map((s) => path.resolve(s.dir_path!))
    );
    const entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
    for (const entry of entries) {
      const absEntry = path.join(skillsRoot, entry.name);
      const resolvedEntry = path.resolve(absEntry);
      if (!isContainedPath(skillsRoot, resolvedEntry)) continue;
      if (!activeSkillIds.has(entry.name) && !activeSkillDirs.has(resolvedEntry)) {
        try {
          fs.rmSync(absEntry, { recursive: true, force: true });
        } catch { }
      } else if (entry.isDirectory() && writtenSkillFiles.has(entry.name)) {
        const expected = writtenSkillFiles.get(entry.name)!;
        removeUnreferencedFilesInDir(absEntry, expected, new Set([resolvedEntry]), skillsRoot);
      }
    }
  }
}

function maskObjectSecrets(obj: Record<string, string>): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v && (SECRET_KEY_REGEX.test(k) || /^(Bearer|Basic|Token)\s+/i.test(v))) {
      masked[k] = MASKED_VALUE;
    } else {
      masked[k] = v;
    }
  }
  return masked;
}

function collectDirectoryFiles(rootDir: string, baseRel = ""): Array<{ relativePath: string; base64: string }> {
  const results: Array<{ relativePath: string; base64: string }> = [];
  if (!fs.existsSync(rootDir)) return results;

  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const absPath = path.join(rootDir, entry.name);
    const relPath = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...collectDirectoryFiles(absPath, relPath));
    } else if (entry.isFile()) {
      try {
        const stat = fs.statSync(absPath);
        if (stat.size <= 5 * 1024 * 1024) {
          const buf = fs.readFileSync(absPath);
          results.push({ relativePath: relPath, base64: buf.toString("base64") });
        }
      } catch { }
    }
  }
  return results;
}

export async function backupRoutes(app: FastifyInstance) {
  // GET /api/backup/export?includeSecrets=0&includeFiles=1
  app.get("/api/backup/export", async (req, reply) => {
    const query = parseWithSchema(backupExportQuerySchema, req.query ?? {}, reply, {
      flatError: true,
    });
    if (!query) return;

    const includeSecrets =
      query.includeSecrets === "1" || query.includeSecrets === "true";
    const includeFiles =
      query.includeFiles !== "0" && query.includeFiles !== "false";

      const globalSettingsRow = db
        .prepare("SELECT * FROM global_settings WHERE id = 'default'")
        .get() as Record<string, any> | undefined;
      const globalSettings = globalSettingsRow ? { ...globalSettingsRow } : null;
      if (globalSettings) {
        delete globalSettings.password_hash;
      }

      const backends = (db.prepare("SELECT * FROM backends").all() as any[]).map((b) => ({
        ...b,
        api_key: includeSecrets ? b.api_key : null,
      }));

      const modelSettings = db.prepare("SELECT * FROM model_settings").all() as any[];

      const mcpServers = (db.prepare("SELECT * FROM mcp_servers").all() as any[]).map((s) => {
        if (includeSecrets) return s;
        let env = {};
        let headers = {};
        try { env = maskObjectSecrets(JSON.parse(s.env || "{}")); } catch { }
        try { headers = maskObjectSecrets(JSON.parse(s.headers || "{}")); } catch { }
        return {
          ...s,
          env: JSON.stringify(env),
          headers: JSON.stringify(headers),
        };
      });

      const skills = (db.prepare("SELECT * FROM skills").all() as any[]).map((sk) => {
        let embeddedFiles: Array<{ relativePath: string; base64: string }> | undefined;
        const managedSkillDir = path.join(DATA_DIR, "skills", sk.id);
        if (includeFiles && fs.existsSync(managedSkillDir)) {
          embeddedFiles = collectDirectoryFiles(managedSkillDir);
        }
        return {
          ...sk,
          embeddedFiles,
        };
      });

      const memories = (db.prepare("SELECT * FROM memories").all() as any[]).map((m) => ({
        ...m,
        embedding:
          m.embedding && Buffer.isBuffer(m.embedding)
            ? m.embedding.toString("base64")
            : null,
      }));

      const folders = db.prepare("SELECT * FROM folders").all() as any[];
      const promptTemplates = db.prepare("SELECT * FROM prompt_templates").all() as any[];
      const commandRules = db.prepare("SELECT * FROM command_approval_rules").all() as any[];
      const conversations = db.prepare("SELECT * FROM conversations").all() as any[];
      const messages = db.prepare("SELECT * FROM messages").all() as any[];
      const scratchpad = db.prepare("SELECT * FROM conversation_scratchpad").all() as any[];
      const checklists = db.prepare("SELECT * FROM conversation_checklists").all() as any[];
      const compactions = db.prepare("SELECT * FROM conversation_compactions").all() as any[];
      const subagentRuns = db.prepare("SELECT * FROM subagent_runs").all() as any[];

      const artifacts = (db.prepare("SELECT * FROM artifacts").all() as any[]).map((art) => {
        let content: string | null = null;
        let base64: string | null = null;
        if (includeFiles && art.disk_path && fs.existsSync(art.disk_path)) {
          try {
            const buf = fs.readFileSync(art.disk_path);
            base64 = buf.toString("base64");
            if (!isLikelyBinaryBuffer(buf)) {
              content = buf.toString("utf-8");
            }
          } catch { }
        }
        return {
          ...art,
          content,
          base64,
        };
      });

      const attachments = (db.prepare("SELECT * FROM attachments").all() as any[]).map((att) => {
        let base64: string | null = null;
        const maxEmbedBytes = att.purpose === "icon" || att.purpose === "avatar" ? 5 * 1024 * 1024 : 2 * 1024 * 1024;
        if (
          includeFiles &&
          att.disk_path &&
          fs.existsSync(att.disk_path) &&
          att.size_bytes <= maxEmbedBytes
        ) {
          try {
            base64 = fs.readFileSync(att.disk_path).toString("base64");
          } catch { }
        }
        return {
          ...att,
          base64,
        };
      });

      const bundle = {
        format: "blombrain-backup",
        version: 1,
        exportedAt: Date.now(),
        includeSecrets,
        includeFiles,
        data: {
          globalSettings,
          backends,
          modelSettings,
          mcpServers,
          skills,
          memories,
          folders,
          promptTemplates,
          commandRules,
          conversations,
          messages,
          scratchpad,
          checklists,
          compactions,
          subagentRuns,
          artifacts,
          attachments,
        },
      };

      const dateStr = new Date().toISOString().slice(0, 10);
      reply.header("Content-Type", "application/json; charset=utf-8");
      reply.header(
        "Content-Disposition",
        `attachment; filename="blombrain-backup-${dateStr}.json"`
      );
      return reply.send(JSON.stringify(bundle, null, 2));
    }
  );

  // POST /api/backup/import
  app.post("/api/backup/import", async (req, reply) => {
    const parsed = parseWithSchema(backupImportBodySchema, req.body, reply, {
      flatError: true,
    });
    if (!parsed) return;
    const { bundle, mode } = parsed;

    const d = bundle.data;
      const referencedAssetIds = collectReferencedAssetIds(d);

      try {
        const skillsRoot = path.join(DATA_DIR, "skills");
        const uploadsRoot = path.join(DATA_DIR, "uploads");

        if (Array.isArray(d.conversations)) {
          for (const c of d.conversations) {
            if (!c || typeof c !== "object") continue;
            if (c.id !== undefined && c.id !== null) {
              assertSafeId(c.id, "conversation ID");
            }
          }
        }

        if (Array.isArray(d.skills)) {
          for (const sk of d.skills) {
            if (!sk || typeof sk !== "object") continue;
            if (sk.id !== undefined && sk.id !== null) {
              assertSafeId(sk.id, "skill ID");
            }
            if (Array.isArray(sk.embeddedFiles) && sk.embeddedFiles.length > 0) {
              const skillId = assertSafeId(sk.id, "skill ID");
              const managedDir = resolveContainedPath(skillsRoot, skillId);
              for (const ef of sk.embeddedFiles) {
                if (!ef || typeof ef !== "object" || !ef.relativePath) continue;
                resolveContainedPath(managedDir, String(ef.relativePath));
              }
            }
          }
        }

        if (Array.isArray(d.artifacts)) {
          for (const art of d.artifacts) {
            if (!art || typeof art !== "object") continue;
            if (art.id !== undefined && art.id !== null) {
              assertSafeId(art.id, "artifact ID");
            }
            if (art.conversation_id !== undefined && art.conversation_id !== null) {
              assertSafeId(art.conversation_id, "artifact conversation_id");
            }
            if (art.id && art.conversation_id && art.filename) {
              const safeFilename = path.basename(String(art.filename));
              const artDir = resolveContainedPath(uploadsRoot, String(art.conversation_id), "artifacts");
              resolveContainedPath(artDir, safeFilename);
            }
          }
        }

        if (Array.isArray(d.attachments)) {
          for (const att of d.attachments) {
            if (!att || typeof att !== "object") continue;
            if (att.id !== undefined && att.id !== null) {
              assertSafeId(att.id, "attachment ID");
            }
            if (att.conversation_id !== undefined && att.conversation_id !== null) {
              assertSafeId(att.conversation_id, "attachment conversation_id");
            }
            if (att.id && att.original_name) {
              const subFolder = resolveBackupAttachmentSubdir(att, referencedAssetIds);
              const targetDir = resolveContainedPath(uploadsRoot, subFolder);
              const rawExt = path.extname(path.basename(String(att.original_name)));
              const ext = /^[.a-zA-Z0-9_-]{0,16}$/.test(rawExt) ? rawExt : "";
              resolveContainedPath(targetDir, `${att.id}${ext}`);
            }
          }
        }
      } catch (err: any) {
        return reply.status(400).send({
          error: err?.message || "Invalid ID or file path in backup bundle.",
        });
      }

      const counts = {
        backends: 0,
        modelSettings: 0,
        mcpServers: 0,
        skills: 0,
        memories: 0,
        folders: 0,
        promptTemplates: 0,
        conversations: 0,
        messages: 0,
        artifacts: 0,
      };

      const writtenSkillFiles = new Map<string, Set<string>>();

      db.pragma("foreign_keys = OFF");
      try {
        const tx = db.transaction(() => {
          if (mode === "replace") {
            db.exec(`
              DELETE FROM workspace_checkpoints;
              DELETE FROM subagent_runs;
              DELETE FROM conversation_compactions;
              DELETE FROM conversation_checklists;
              DELETE FROM conversation_scratchpad;
              DELETE FROM artifacts;
              DELETE FROM attachments;
              DELETE FROM messages;
              DELETE FROM conversations;
              DELETE FROM folders;
              DELETE FROM prompt_templates;
              DELETE FROM command_approval_rules;
              DELETE FROM memories;
              DELETE FROM skills;
              DELETE FROM mcp_servers;
              DELETE FROM model_settings;
              DELETE FROM cached_models;
              DELETE FROM backends;
            `);
          }

          // 1. Global Settings
          if (d.globalSettings && typeof d.globalSettings === "object") {
            const gs = d.globalSettings;
            const currentGs = db
              .prepare("SELECT * FROM global_settings WHERE id = 'default'")
              .get() as any;
            if (currentGs) {
              db.prepare(
                `UPDATE global_settings SET
                  user_name = COALESCE(?, user_name),
                  user_avatar = COALESCE(?, user_avatar),
                  theme = COALESCE(?, theme),
                  auto_name_mode = COALESCE(?, auto_name_mode),
                  auto_name_model = ?,
                  tool_routing_mode = COALESCE(?, tool_routing_mode),
                  tool_routing_model = ?,
                  ctx_overflow_behavior = COALESCE(?, ctx_overflow_behavior),
                  reasoning_injection_mode = COALESCE(?, reasoning_injection_mode),
                  network_tools_enabled = COALESCE(?, network_tools_enabled),
                  artifact_network_enabled = COALESCE(?, artifact_network_enabled),
                  disabled_builtin_tools = COALESCE(?, disabled_builtin_tools),
                  memory_enabled = COALESCE(?, memory_enabled),
                  cross_chat_recall_enabled = COALESCE(?, cross_chat_recall_enabled),
                  cross_chat_include_archived = COALESCE(?, cross_chat_include_archived),
                  embedding_model = ?,
                  stt_provider = COALESCE(?, stt_provider),
                  stt_endpoint = ?,
                  stt_model = ?,
                  stt_device = COALESCE(?, stt_device),
                  tts_provider = COALESCE(?, tts_provider),
                  tts_endpoint = ?,
                  tts_model = ?,
                  tts_voice = ?,
                  tts_device = COALESCE(?, tts_device),
                  speech_idle_timeout_sec = COALESCE(?, speech_idle_timeout_sec),
                  web_enabled = COALESCE(?, web_enabled),
                  web_host = COALESCE(?, web_host),
                  web_port = COALESCE(?, web_port),
                  sandbox_provider = COALESCE(?, sandbox_provider),
                  sandbox_docker_image = COALESCE(?, sandbox_docker_image),
                  sandbox_allow_unsandboxed = COALESCE(?, sandbox_allow_unsandboxed),
                  subagents_enabled = COALESCE(?, subagents_enabled),
                  subagent_max_concurrent = COALESCE(?, subagent_max_concurrent),
                  subagent_max_tool_rounds = COALESCE(?, subagent_max_tool_rounds),
                  subagent_timeout_sec = COALESCE(?, subagent_timeout_sec),
                  subagent_allowed_models = COALESCE(?, subagent_allowed_models),
                  subagent_default_model = ?,
                  subagent_allow_mcp = COALESCE(?, subagent_allow_mcp),
                  loop_detection_enabled = COALESCE(?, loop_detection_enabled),
                  loop_detection_sensitivity = COALESCE(?, loop_detection_sensitivity)
                WHERE id = 'default'`
              ).run(
                gs.user_name ?? null,
                gs.user_avatar ?? null,
                gs.theme ?? null,
                gs.auto_name_mode ?? null,
                gs.auto_name_model ?? null,
                gs.tool_routing_mode ?? null,
                gs.tool_routing_model ?? null,
                gs.ctx_overflow_behavior ?? null,
                gs.reasoning_injection_mode ?? null,
                gs.network_tools_enabled ?? null,
                gs.artifact_network_enabled ?? null,
                gs.disabled_builtin_tools ?? null,
                gs.memory_enabled ?? null,
                gs.cross_chat_recall_enabled ?? null,
                gs.cross_chat_include_archived ?? null,
                gs.embedding_model ?? null,
                gs.stt_provider ?? null,
                gs.stt_endpoint ?? null,
                gs.stt_model ?? null,
                gs.stt_device ?? null,
                gs.tts_provider ?? null,
                gs.tts_endpoint ?? null,
                gs.tts_model ?? null,
                gs.tts_voice ?? null,
                gs.tts_device ?? null,
                gs.speech_idle_timeout_sec ?? null,
                gs.web_enabled ?? null,
                gs.web_host ?? null,
                gs.web_port ?? null,
                gs.sandbox_provider !== undefined && gs.sandbox_provider !== null
                  ? normalizeSandboxProviderPreference(String(gs.sandbox_provider))
                  : null,
                gs.sandbox_docker_image !== undefined && gs.sandbox_docker_image !== null
                  ? sanitizeDockerImage(String(gs.sandbox_docker_image))
                  : null,
                gs.sandbox_allow_unsandboxed !== undefined && gs.sandbox_allow_unsandboxed !== null
                  ? (gs.sandbox_allow_unsandboxed ? 1 : 0)
                  : null,
                gs.subagents_enabled ?? null,
                gs.subagent_max_concurrent ?? null,
                gs.subagent_max_tool_rounds ?? null,
                gs.subagent_timeout_sec ?? null,
                gs.subagent_allowed_models ?? null,
                gs.subagent_default_model ?? null,
                gs.subagent_allow_mcp ?? null,
                gs.loop_detection_enabled ?? null,
                gs.loop_detection_sensitivity ?? null
              );
            }
          }

          // 2. Backends
          if (Array.isArray(d.backends)) {
            // Launch commands are restored but newly imported backends that carry one are
            // inserted DISABLED: a backup file must never make the app run a shell command
            // until the user has reviewed it and explicitly enabled the backend.
            const stmt = db.prepare(
              `INSERT INTO backends (id, name, base_url, prefix, api_key, api_type, is_enabled, launch_command, stop_command, launch_cwd)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 name = excluded.name,
                 base_url = excluded.base_url,
                 prefix = excluded.prefix,
                 api_key = COALESCE(excluded.api_key, backends.api_key),
                 api_type = excluded.api_type`
            );
            for (const b of d.backends) {
              if (!b.id || !b.name || !b.base_url || !b.prefix) continue;
              try {
                const launchCommand =
                  typeof b.launch_command === "string" && b.launch_command.trim() ? b.launch_command.trim() : null;
                const stopCommand =
                  typeof b.stop_command === "string" && b.stop_command.trim() ? b.stop_command.trim() : null;
                const launchCwd =
                  typeof b.launch_cwd === "string" && b.launch_cwd.trim() ? b.launch_cwd.trim() : null;
                stmt.run(
                  b.id,
                  b.name,
                  b.base_url,
                  b.prefix,
                  b.api_key ?? null,
                  b.api_type || "openai",
                  launchCommand || stopCommand || b.is_enabled === 0 ? 0 : 1,
                  launchCommand,
                  stopCommand,
                  launchCwd
                );
                counts.backends++;
              } catch { }
            }
          }

          // 3. Model Settings & Presets
          if (Array.isArray(d.modelSettings)) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO model_settings (
                 id, is_preset, name, base_model_id, system_prompt,
                 can_image, can_audio, can_video, temperature, icon,
                 seed, reasoning_effort, max_tokens, top_k, top_p, min_p,
                 presence_penalty, frequency_penalty, repeat_penalty,
                 ctx_length, ctx_overflow_behavior, reasoning_injection_mode,
                 is_hidden, sort_order, is_default
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            );
            for (const m of d.modelSettings) {
              if (!m.id) continue;
              stmt.run(
                m.id,
                m.is_preset ? 1 : 0,
                m.name ?? null,
                m.base_model_id ?? null,
                m.system_prompt ?? null,
                m.can_image ? 1 : 0,
                m.can_audio ? 1 : 0,
                m.can_video ? 1 : 0,
                m.temperature ?? null,
                m.icon ?? null,
                m.seed ?? null,
                m.reasoning_effort ?? null,
                m.max_tokens ?? null,
                m.top_k ?? null,
                m.top_p ?? null,
                m.min_p ?? null,
                m.presence_penalty ?? null,
                m.frequency_penalty ?? null,
                m.repeat_penalty ?? null,
                m.ctx_length ?? null,
                m.ctx_overflow_behavior ?? null,
                m.reasoning_injection_mode ?? null,
                m.is_hidden ? 1 : 0,
                m.sort_order ?? 0,
                m.is_default ? 1 : 0
              );
              counts.modelSettings++;
            }
          }

          // 4. MCP Servers (imported stdio servers start disabled until reviewed by user)
          if (Array.isArray(d.mcpServers)) {
            const stmt = db.prepare(
              `INSERT INTO mcp_servers (id, name, type, command_or_url, args, env, headers, is_enabled, summary, keywords)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 name = excluded.name,
                 type = excluded.type,
                 command_or_url = excluded.command_or_url,
                 args = excluded.args,
                 is_enabled = excluded.is_enabled,
                 summary = COALESCE(excluded.summary, mcp_servers.summary),
                 keywords = COALESCE(excluded.keywords, mcp_servers.keywords)`
            );
            for (const s of d.mcpServers) {
              if (!s.id || !s.name || !s.command_or_url) continue;
              try {
                const serverType =
                  typeof s.type === "string" && s.type.trim().toLowerCase() === "http"
                    ? "http"
                    : "stdio";
                const isEnabled =
                  serverType === "stdio"
                    ? 0
                    : s.is_enabled !== undefined
                      ? (s.is_enabled ? 1 : 0)
                      : 1;
                stmt.run(
                  s.id,
                  s.name,
                  serverType,
                  s.command_or_url,
                  s.args || "[]",
                  s.env || "{}",
                  s.headers || "{}",
                  isEnabled,
                  s.summary ?? null,
                  s.keywords ?? null
                );
                counts.mcpServers++;
              } catch { }
            }
          }

          // 5. Skills
          if (Array.isArray(d.skills)) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO skills (id, name, description, instructions, dir_path, source_url, content_hash, is_enabled, created_at, summary, keywords)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            );
            const skillsRoot = path.join(DATA_DIR, "skills");
            for (const sk of d.skills) {
              if (!sk.id || !sk.name) continue;
              const skillId = assertSafeId(sk.id, "skill ID");
              let targetDirPath = sk.dir_path ?? null;
              if (Array.isArray(sk.embeddedFiles) && sk.embeddedFiles.length > 0) {
                const managedDir = resolveContainedPath(skillsRoot, skillId);
                fs.mkdirSync(managedDir, { recursive: true });
                const skillFilesSet = new Set<string>();
                for (const ef of sk.embeddedFiles) {
                  if (!ef.relativePath || !ef.base64) continue;
                  const destPath = resolveContainedPath(managedDir, String(ef.relativePath));
                  fs.mkdirSync(path.dirname(destPath), { recursive: true });
                  fs.writeFileSync(destPath, Buffer.from(ef.base64, "base64"));
                  skillFilesSet.add(path.resolve(destPath));
                }
                writtenSkillFiles.set(skillId, skillFilesSet);
                targetDirPath = managedDir;
              }
              stmt.run(
                skillId,
                sk.name,
                sk.description || "",
                sk.instructions || "",
                targetDirPath,
                sk.source_url ?? null,
                sk.content_hash || "",
                sk.is_enabled !== undefined ? (sk.is_enabled ? 1 : 0) : 1,
                sk.created_at || Date.now(),
                sk.summary ?? null,
                sk.keywords ?? null
              );
              counts.skills++;
            }
          }

          // 6. Memories
          if (Array.isArray(d.memories)) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO memories (id, content, category, tags, source_conversation_id, embedding, is_enabled, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            );
            for (const mem of d.memories) {
              if (!mem.id || !mem.content) continue;
              const embBuf =
                typeof mem.embedding === "string" && mem.embedding
                  ? Buffer.from(mem.embedding, "base64")
                  : null;
              stmt.run(
                mem.id,
                mem.content,
                mem.category || "general",
                mem.tags || "[]",
                mem.source_conversation_id ?? null,
                embBuf,
                mem.is_enabled !== undefined ? (mem.is_enabled ? 1 : 0) : 1,
                mem.created_at || Date.now(),
                mem.updated_at || Date.now()
              );
              counts.memories++;
            }
          }

          // 6b. Folders
          if (Array.isArray(d.folders)) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO folders (
                 id, name, description, is_expanded,
                 workspace_path, workspace_write_enabled, workspace_approval_mode,
                 created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            );
            for (const f of d.folders) {
              if (!f.id || !f.name) continue;
              stmt.run(
                f.id,
                f.name,
                f.description ?? "",
                f.is_expanded !== undefined ? (f.is_expanded ? 1 : 0) : 1,
                f.workspace_path ?? null,
                f.workspace_write_enabled ? 1 : 0,
                f.workspace_approval_mode === "ask" ? "ask" : "auto",
                f.created_at || Date.now(),
                f.updated_at || Date.now()
              );
              counts.folders++;
            }
          }

          // 6c. Prompt Templates
          if (Array.isArray(d.promptTemplates)) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO prompt_templates (id, name, description, content, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)`
            );
            for (const pt of d.promptTemplates) {
              if (!pt.id || !pt.name || typeof pt.content !== "string") continue;
              try {
                stmt.run(
                  pt.id,
                  pt.name,
                  pt.description ?? "",
                  pt.content,
                  pt.created_at || Date.now(),
                  pt.updated_at || Date.now()
                );
                counts.promptTemplates++;
              } catch { }
            }
          }

          // 6d. Command Approval Rules (restored disabled by default until reviewed by user)
          if (Array.isArray(d.commandRules)) {
            const stmt = db.prepare(
              `INSERT OR IGNORE INTO command_approval_rules (
                 id, scope, scope_id, pattern, match_mode, allow_network, is_enabled, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
            );
            for (const r of d.commandRules) {
              if (!r.id || !r.pattern) continue;
              const scope = r.scope === "global" || r.scope === "folder" || r.scope === "conversation" ? r.scope : null;
              if (!scope) continue;
              try {
                stmt.run(
                  r.id,
                  scope,
                  scope === "global" ? null : (r.scope_id ?? null),
                  String(r.pattern).trim(),
                  r.match_mode === "exact" ? "exact" : "prefix",
                  r.allow_network ? 1 : 0,
                  r.created_at || Date.now(),
                  r.updated_at || Date.now()
                );
              } catch { }
            }
          }

          // 7. Conversations
          if (Array.isArray(d.conversations)) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO conversations (
                 id, title, model, created_at, updated_at,
                 excluded_mcps, excluded_skills, tools_enabled,
                 is_pinned, is_archived, folder, folder_id, memory_enabled,
                 system_prompt_override, sampling_overrides,
                 workspace_path, workspace_write_enabled, workspace_approval_mode
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            );
            for (const c of d.conversations) {
              if (!c.id) continue;
              stmt.run(
                c.id,
                c.title || "New conversation",
                c.model ?? null,
                c.created_at || Date.now(),
                c.updated_at || Date.now(),
                c.excluded_mcps || "[]",
                c.excluded_skills || "[]",
                c.tools_enabled !== undefined ? (c.tools_enabled ? 1 : 0) : 1,
                c.is_pinned ? 1 : 0,
                c.is_archived ? 1 : 0,
                c.folder ?? null,
                c.folder_id ?? null,
                c.memory_enabled === null || c.memory_enabled === undefined
                  ? null
                  : c.memory_enabled
                    ? 1
                    : 0,
                c.system_prompt_override ?? null,
                c.sampling_overrides ?? null,
                c.workspace_path ?? null,
                c.workspace_write_enabled ? 1 : 0,
                c.workspace_approval_mode === "ask"
                  ? "ask"
                  : c.workspace_approval_mode === "never"
                    ? "never"
                    : "auto"
              );
              counts.conversations++;
            }
          }

          // 8. Messages
          if (Array.isArray(d.messages)) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO messages (
                 id, conversation_id, parent_id, role, content, error, stats, model, tool_calls, tool_call_id, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            );
            for (const msg of d.messages) {
              if (!msg.id || !msg.conversation_id) continue;
              stmt.run(
                msg.id,
                msg.conversation_id,
                msg.parent_id ?? null,
                msg.role || "user",
                msg.content ?? "",
                msg.error ?? null,
                msg.stats ?? null,
                msg.model ?? null,
                msg.tool_calls ?? null,
                msg.tool_call_id ?? null,
                msg.created_at || Date.now()
              );
              counts.messages++;
            }
          }

          // 9. Scratchpad
          if (Array.isArray(d.scratchpad)) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO conversation_scratchpad (conversation_id, key, content, updated_at)
               VALUES (?, ?, ?, ?)`
            );
            for (const sp of d.scratchpad) {
              if (!sp.conversation_id || !sp.key) continue;
              stmt.run(
                sp.conversation_id,
                sp.key,
                sp.content ?? "",
                sp.updated_at || Date.now()
              );
            }
          }

          // 9b. Checklists
          if (Array.isArray(d.checklists)) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO conversation_checklists (conversation_id, title, items_json, updated_at)
               VALUES (?, ?, ?, ?)`
            );
            for (const cl of d.checklists) {
              if (!cl.conversation_id) continue;
              stmt.run(
                cl.conversation_id,
                cl.title ?? "Task Checklist",
                typeof cl.items_json === "string"
                  ? cl.items_json
                  : JSON.stringify(cl.items_json ?? []),
                cl.updated_at || Date.now()
              );
            }
          }

          // 9c. Subagent runs
          if (Array.isArray(d.subagentRuns)) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO subagent_runs (
                 id, conversation_id, parent_message_id, parent_call_id,
                 title, instructions, allow_writes, model, status,
                 report, transcript, files_changed, stats, error, started_at, finished_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            );
            for (const sr of d.subagentRuns) {
              if (!sr.id || !sr.conversation_id) continue;
              stmt.run(
                sr.id,
                sr.conversation_id,
                sr.parent_message_id ?? null,
                sr.parent_call_id ?? null,
                sr.title ?? "Subagent",
                sr.instructions ?? "",
                sr.allow_writes ? 1 : 0,
                sr.model ?? "",
                sr.status === "running" || sr.status === "queued" ? "error" : (sr.status || "completed"),
                sr.report ?? null,
                sr.transcript ?? "",
                typeof sr.files_changed === "string" ? sr.files_changed : JSON.stringify(sr.files_changed ?? []),
                sr.stats === null || sr.stats === undefined
                  ? null
                  : typeof sr.stats === "string"
                    ? sr.stats
                    : JSON.stringify(sr.stats),
                sr.error ?? null,
                sr.started_at || Date.now(),
                sr.finished_at ?? null
              );
            }
          }

          // 9d. Conversation compactions
          const compactionsList = Array.isArray(d.compactions)
            ? d.compactions
            : Array.isArray(d.conversationCompactions)
              ? d.conversationCompactions
              : null;
          if (compactionsList) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO conversation_compactions (
                 id, conversation_id, through_message_id, summary, original_tokens, summary_tokens, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?)`
            );
            for (const cc of compactionsList) {
              if (!cc || !cc.id || !cc.conversation_id || !cc.through_message_id || typeof cc.summary !== "string") continue;
              stmt.run(
                cc.id,
                cc.conversation_id,
                cc.through_message_id,
                cc.summary,
                cc.original_tokens ?? 0,
                cc.summary_tokens ?? 0,
                cc.created_at || Date.now()
              );
            }
          }

          // 10. Artifacts
          if (Array.isArray(d.artifacts)) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO artifacts (
                 id, conversation_id, filename, language, title, disk_path, size_bytes, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            );
            const uploadsRoot = path.join(DATA_DIR, "uploads");
            for (const art of d.artifacts) {
              if (!art.id || !art.conversation_id || !art.filename) continue;
              const artId = assertSafeId(art.id, "artifact ID");
              const convId = assertSafeId(art.conversation_id, "artifact conversation_id");
              const safeFilename = path.basename(String(art.filename));
              const artDir = resolveContainedPath(uploadsRoot, convId, "artifacts");
              const diskPath = resolveContainedPath(artDir, safeFilename);
              const rawBase64 =
                typeof art.base64 === "string" && (art.base64.length > 0 || typeof art.content !== "string")
                  ? art.base64
                  : typeof art.contentBase64 === "string" && (art.contentBase64.length > 0 || typeof art.content !== "string")
                    ? art.contentBase64
                    : null;
              let writtenBytes = 0;
              if (rawBase64 !== null) {
                const buf = Buffer.from(rawBase64, "base64");
                fs.mkdirSync(artDir, { recursive: true });
                fs.writeFileSync(diskPath, buf);
                writtenBytes = buf.byteLength;
              } else if (typeof art.content === "string") {
                const buf = Buffer.from(art.content, "utf-8");
                fs.mkdirSync(artDir, { recursive: true });
                fs.writeFileSync(diskPath, buf);
                writtenBytes = buf.byteLength;
              }
              stmt.run(
                artId,
                convId,
                safeFilename,
                art.language || "html",
                art.title || safeFilename,
                diskPath,
                art.size_bytes ?? writtenBytes,
                art.created_at || Date.now(),
                art.updated_at || Date.now()
              );
              counts.artifacts++;
            }
          }

          // 11. Attachments (icons, avatars, and embedded attachments)
          if (Array.isArray(d.attachments)) {
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO attachments (
                 id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            );
            const uploadsRoot = path.join(DATA_DIR, "uploads");
            for (const att of d.attachments) {
              if (!att.id || !att.original_name) continue;
              const attId = assertSafeId(att.id, "attachment ID");
              const convId =
                att.conversation_id !== undefined && att.conversation_id !== null
                  ? assertSafeId(att.conversation_id, "attachment conversation_id")
                  : null;
              const subFolder = resolveBackupAttachmentSubdir(att, referencedAssetIds);
              const targetDir = resolveContainedPath(uploadsRoot, subFolder);
              const rawExt = path.extname(path.basename(String(att.original_name)));
              const ext = /^[.a-zA-Z0-9_-]{0,16}$/.test(rawExt) ? rawExt : "";
              const diskPath = resolveContainedPath(targetDir, `${attId}${ext}`);
              if (typeof att.base64 === "string" && att.base64) {
                fs.mkdirSync(targetDir, { recursive: true });
                fs.writeFileSync(diskPath, Buffer.from(att.base64, "base64"));
              }
              if (fs.existsSync(diskPath)) {
                stmt.run(
                  attId,
                  convId,
                  att.message_id ?? null,
                  att.original_name,
                  att.mime_type || "application/octet-stream",
                  diskPath,
                  att.size_bytes || 0,
                  att.created_at || Date.now(),
                  att.purpose || "attachment"
                );
              }
            }
          }
        });

        tx();
        clearSandboxDetectionCache();
        if (mode === "replace") {
          cleanupOrphanedBackupFilesAfterReplace(writtenSkillFiles);
        }
        // A replace-import may have removed or disabled backends that have a live launch command.
        await backendProcessManager.reconcile();
        await webServerManager.applyFromDb();
        syncModels().catch(() => {});
      } finally {
        db.pragma("foreign_keys = ON");
      }

      return reply.send({
        success: true,
        counts,
      });
    }
  );
}

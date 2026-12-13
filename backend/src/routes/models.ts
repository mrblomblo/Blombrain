import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import { backendRegistry } from "../registry.js";
import type { ModelInfo, ModelSettingRow, ModelSettingWriteBody, CachedModelRow, AttachmentRow } from "../types.js";
import db from "../db.js";
import { forceSync } from "../services/modelSync.js";
import {
  ctxOverflowBehaviorSchema,
  nonEmptyIdSchema,
  nonEmptyString,
  parseWithSchema,
  reasoningInjectionModeSchema,
  z,
} from "../utils/validation.js";

function safeDecodeUploadId(url: string): string | null {
  try {
    return decodeURIComponent(url.replace("/api/uploads/", ""));
  } catch {
    return null;
  }
}

const modelIconSchema = z
  .string()
  .nullable()
  .optional()
  .refine(
    (v) => !v || !v.startsWith("/api/uploads/") || safeDecodeUploadId(v) !== null,
    "Invalid icon URL encoding"
  );

const modelSettingsFieldsSchema = {
  systemPrompt: z.string().nullable().optional(),
  canImage: z.boolean().optional(),
  canAudio: z.boolean().optional(),
  canVideo: z.boolean().optional(),
  temperature: z.number().finite().nullable().optional(),
  icon: modelIconSchema,
  seed: z.number().finite().nullable().optional(),
  reasoningEffort: z.string().nullable().optional(),
  maxTokens: z.number().finite().nullable().optional(),
  topK: z.number().finite().nullable().optional(),
  topP: z.number().finite().nullable().optional(),
  minP: z.number().finite().nullable().optional(),
  presencePenalty: z.number().finite().nullable().optional(),
  frequencyPenalty: z.number().finite().nullable().optional(),
  repeatPenalty: z.number().finite().nullable().optional(),
  ctxLength: z.number().finite().nullable().optional(),
  ctxOverflowBehavior: ctxOverflowBehaviorSchema.nullable().optional(),
  reasoningInjectionMode: reasoningInjectionModeSchema.nullable().optional(),
  isHidden: z.boolean().optional(),
  sortOrder: z.number().finite().optional(),
  isDefault: z.boolean().optional(),
  isPreset: z.boolean().optional(),
};

const modelCreateBodySchema = z.object({
  name: nonEmptyString("name"),
  baseModelId: nonEmptyString("baseModelId"),
  ...modelSettingsFieldsSchema,
});

const modelUpdateBodySchema = z.object({
  name: z.string().nullable().optional(),
  baseModelId: z.string().nullable().optional(),
  ...modelSettingsFieldsSchema,
});

const modelsOrderBodySchema = z.object({
  orders: z.array(
    z.object({
      id: nonEmptyIdSchema("model ID"),
      sortOrder: z.number().finite(),
      isPreset: z.boolean().optional(),
    })
  ),
});

const wildcardModelParamSchema = z.object({
  "*": nonEmptyIdSchema("model ID"),
});

function markIconPurpose(iconUrl: string | null | undefined) {
  if (typeof iconUrl === "string" && iconUrl.startsWith("/api/uploads/")) {
    const id = safeDecodeUploadId(iconUrl);
    if (id) {
      db.prepare("UPDATE attachments SET purpose = 'icon' WHERE id = ?").run(id);
    }
  }
}

function cleanupOrphanedIcon(oldIconUrl: string | null | undefined) {
  if (typeof oldIconUrl !== "string" || !oldIconUrl.startsWith("/api/uploads/")) return;
  const stillUsed =
    db.prepare("SELECT 1 FROM model_settings WHERE icon = ?").get(oldIconUrl) ||
    db.prepare("SELECT 1 FROM global_settings WHERE user_avatar = ?").get(oldIconUrl);
  if (!stillUsed) {
    const id = safeDecodeUploadId(oldIconUrl);
    if (!id) return;
    const row = db.prepare("SELECT * FROM attachments WHERE id = ? AND message_id IS NULL").get(id) as AttachmentRow | undefined;
    if (row) {
      try {
        if (fs.existsSync(row.disk_path)) fs.unlinkSync(row.disk_path);
      } catch { }
      db.prepare("DELETE FROM attachments WHERE id = ?").run(id);
    }
  }
}

export async function modelsRoutes(app: FastifyInstance) {
  // POST /api/models/sync - Force immediate background sync of cached models
  app.post("/api/models/sync", async () => {
    await forceSync();
    return { success: true };
  });

  // GET /api/models - Unified list of Base Models (with settings) & Presets
  app.get("/api/models", async () => {
    const cachedRows = db.prepare("SELECT * FROM cached_models").all() as CachedModelRow[];
    
    const baseModels: ModelInfo[] = cachedRows.map((row) => {
      const backend = backendRegistry.getById(row.backend_id);
      return {
        id: row.id,
        rawId: row.raw_id,
        backendId: row.backend_id,
        backendName: backend ? backend.name : row.backend_id,
        backendApiType: backend?.apiType,
        isPreset: false,
        isOffline: row.is_online === 0,
      };
    });

    // Fetch all model_settings from SQLite
    const settingsRows = db.prepare("SELECT * FROM model_settings").all() as ModelSettingRow[];
    const settingsMap = new Map<string, ModelSettingRow>();
    const presetRows: ModelSettingRow[] = [];

    for (const row of settingsRows) {
      if (row.is_preset) {
        presetRows.push(row);
      } else {
        settingsMap.set(row.id, row);
      }
    }

    // Fetch global default overflow behavior and reasoning injection mode
    const globalSettingsRow = db.prepare("SELECT ctx_overflow_behavior, reasoning_injection_mode FROM global_settings LIMIT 1").get() as any;
    const globalDefaultBehavior = globalSettingsRow?.ctx_overflow_behavior || "truncate_middle";
    const globalDefaultReasoningMode = globalSettingsRow?.reasoning_injection_mode || "all";

    // Augment Base Models with their settings
    const augmentedBaseModels: ModelInfo[] = baseModels.map((bm) => {
      const setting = settingsMap.get(bm.id);
      if (!setting) {
        return {
          ...bm,
          isHidden: false,
          ctxOverflowBehavior: null,
          effectiveCtxOverflowBehavior: globalDefaultBehavior as any,
          reasoningInjectionMode: null,
          effectiveReasoningInjectionMode: globalDefaultReasoningMode as any,
        };
      }

      const behavior = setting.ctx_overflow_behavior as any;
      const rMode = setting.reasoning_injection_mode as any;
      return {
        ...bm,
        name: setting.name ?? undefined,
        systemPrompt: setting.system_prompt ?? undefined,
        canImage: Boolean(setting.can_image),
        canAudio: Boolean(setting.can_audio),
        canVideo: Boolean(setting.can_video),
        temperature: setting.temperature ?? undefined,
        icon: setting.icon ?? undefined,
        seed: setting.seed ?? undefined,
        reasoningEffort: setting.reasoning_effort ?? undefined,
        maxTokens: setting.max_tokens ?? undefined,
        topK: setting.top_k ?? undefined,
        topP: setting.top_p ?? undefined,
        minP: setting.min_p ?? undefined,
        presencePenalty: setting.presence_penalty ?? undefined,
        frequencyPenalty: setting.frequency_penalty ?? undefined,
        repeatPenalty: setting.repeat_penalty ?? undefined,
        ctxLength: setting.ctx_length ?? undefined,
        ctxOverflowBehavior: behavior ?? null,
        effectiveCtxOverflowBehavior: behavior || globalDefaultBehavior,
        reasoningInjectionMode: rMode ?? null,
        effectiveReasoningInjectionMode: rMode || globalDefaultReasoningMode,
        isHidden: Boolean(setting.is_hidden),
        sortOrder: setting.sort_order ?? 0,
        isDefault: Boolean(setting.is_default),
      };
    });

    // Build Preset ModelInfo entries
    const presetModels: ModelInfo[] = presetRows.map((p) => {
      const parent = augmentedBaseModels.find((bm) => bm.id === p.base_model_id);
      const isOffline = parent ? Boolean(parent.isOffline) : false;
      const behavior = p.ctx_overflow_behavior as any;
      const rMode = p.reasoning_injection_mode as any;
      return {
        id: p.id,
        rawId: parent ? parent.rawId : (p.base_model_id ?? p.id),
        backendId: parent ? parent.backendId : "unknown",
        backendName: parent ? parent.backendName : "Preset",
        backendApiType: parent?.backendApiType,
        isPreset: true,
        isOrphaned: !parent,
        isOffline,
        baseModelId: p.base_model_id ?? undefined,
        name: p.name ?? p.id,
        systemPrompt: p.system_prompt ?? undefined,
        canImage: Boolean(p.can_image),
        canAudio: Boolean(p.can_audio),
        canVideo: Boolean(p.can_video),
        temperature: p.temperature ?? undefined,
        icon: p.icon ?? undefined,
        seed: p.seed ?? undefined,
        reasoningEffort: p.reasoning_effort ?? undefined,
        maxTokens: p.max_tokens ?? undefined,
        topK: p.top_k ?? undefined,
        topP: p.top_p ?? undefined,
        minP: p.min_p ?? undefined,
        presencePenalty: p.presence_penalty ?? undefined,
        frequencyPenalty: p.frequency_penalty ?? undefined,
        repeatPenalty: p.repeat_penalty ?? undefined,
        ctxLength: p.ctx_length ?? undefined,
        ctxOverflowBehavior: behavior ?? null,
        effectiveCtxOverflowBehavior: behavior || globalDefaultBehavior,
        reasoningInjectionMode: rMode ?? null,
        effectiveReasoningInjectionMode: rMode || globalDefaultReasoningMode,
        isHidden: Boolean(p.is_hidden),
        sortOrder: p.sort_order ?? 0,
        isDefault: Boolean(p.is_default),
      };
    });

    const allModels = [...augmentedBaseModels, ...presetModels];
    allModels.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    return allModels;
  });

  // POST /api/models - Create a new Preset
  app.post("/api/models", async (req, reply) => {
    const body = parseWithSchema(modelCreateBodySchema, req.body, reply, {
      flatError: true,
    });
    if (!body) return;

    const {
      name, baseModelId, systemPrompt, canImage, canAudio, canVideo, temperature,
      icon, seed, reasoningEffort, maxTokens, topK, topP, minP,
      presencePenalty, frequencyPenalty, repeatPenalty, ctxLength, ctxOverflowBehavior, reasoningInjectionMode, isHidden, sortOrder, isDefault
    } = body;

    if (isDefault) {
      db.prepare("UPDATE model_settings SET is_default = 0").run();
    }

    const id = `preset_${crypto.randomUUID()}`;
    db.prepare(`
      INSERT INTO model_settings (
        id, is_preset, name, base_model_id, system_prompt, can_image, can_audio, can_video, temperature,
        icon, seed, reasoning_effort, max_tokens, top_k, top_p, min_p,
        presence_penalty, frequency_penalty, repeat_penalty, ctx_length, ctx_overflow_behavior, reasoning_injection_mode,
        is_hidden, sort_order, is_default
      )
      VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      name,
      baseModelId,
      systemPrompt ?? null,
      canImage ? 1 : 0,
      canAudio ? 1 : 0,
      canVideo ? 1 : 0,
      temperature ?? null,
      icon ?? null,
      seed ?? null,
      reasoningEffort ?? null,
      maxTokens ?? null,
      topK ?? null,
      topP ?? null,
      minP ?? null,
      presencePenalty ?? null,
      frequencyPenalty ?? null,
      repeatPenalty ?? null,
      ctxLength ?? null,
      ctxOverflowBehavior ?? null,
      reasoningInjectionMode ?? null,
      isHidden ? 1 : 0,
      sortOrder ?? 0,
      isDefault ? 1 : 0
    );

    markIconPurpose(icon);

    return {
      id,
      isPreset: true,
      name,
      baseModelId,
      systemPrompt,
      canImage: Boolean(canImage),
      canAudio: Boolean(canAudio),
      canVideo: Boolean(canVideo),
      temperature,
      icon,
      seed,
      reasoningEffort,
      maxTokens,
      topK,
      topP,
      minP,
      presencePenalty,
      frequencyPenalty,
      repeatPenalty,
      ctxLength,
      ctxOverflowBehavior: ctxOverflowBehavior ?? null,
      reasoningInjectionMode: reasoningInjectionMode ?? null,
      isHidden: Boolean(isHidden),
      sortOrder: sortOrder ?? 0,
      isDefault: Boolean(isDefault),
    };
  });

  // PUT /api/models/order - Bulk update model sort orders
  app.put("/api/models/order", async (req, reply) => {
    const body = parseWithSchema(modelsOrderBodySchema, req.body, reply, {
      flatError: true,
    });
    if (!body) return;
    const { orders } = body;

      const checkStmt = db.prepare("SELECT id FROM model_settings WHERE id = ?");
      const updateStmt = db.prepare("UPDATE model_settings SET sort_order = ? WHERE id = ?");
      const insertStmt = db.prepare(
        "INSERT INTO model_settings (id, is_preset, sort_order) VALUES (?, ?, ?)"
      );

      const transaction = db.transaction(() => {
        for (const item of orders) {
          const row = checkStmt.get(item.id);
          if (row) {
            updateStmt.run(item.sortOrder, item.id);
          } else {
            insertStmt.run(item.id, item.isPreset ? 1 : 0, item.sortOrder);
          }
        }
      });

      transaction();
      return { ok: true };
  });

  // PUT /api/models/* - Update settings for a Base Model or a Preset
  app.put("/api/models/*", async (req, reply) => {
    const params = parseWithSchema(wildcardModelParamSchema, req.params, reply, {
      flatError: true,
    });
    if (!params) return;
    const modelId = params["*"];

    const body = parseWithSchema(modelUpdateBodySchema, req.body, reply, {
      flatError: true,
    });
    if (!body) return;

    const {
      name, baseModelId, systemPrompt, canImage, canAudio, canVideo, temperature, isPreset,
      icon, seed, reasoningEffort, maxTokens, topK, topP, minP,
      presencePenalty, frequencyPenalty, repeatPenalty, ctxLength, ctxOverflowBehavior, reasoningInjectionMode,
      isHidden, sortOrder, isDefault
    } = body as ModelSettingWriteBody;

    const existing = db.prepare("SELECT * FROM model_settings WHERE id = ?").get(modelId) as ModelSettingRow | undefined;
    const willBeHidden = isHidden !== undefined ? Boolean(isHidden) : (existing ? Boolean(existing.is_hidden) : false);

    if (isDefault === true) {
      if (willBeHidden) {
        return reply.code(400).send({ error: "A hidden model cannot be set as default" });
      }
      db.prepare("UPDATE model_settings SET is_default = 0").run();
    }

    let nextIsDefault: number;
    if (willBeHidden) {
      nextIsDefault = 0;
    } else if (isDefault !== undefined) {
      nextIsDefault = isDefault ? 1 : 0;
    } else {
      nextIsDefault = existing ? existing.is_default : 0;
    }

    if (existing) {
      db.prepare(`
        UPDATE model_settings
        SET name = ?, base_model_id = ?, system_prompt = ?, can_image = ?, can_audio = ?, can_video = ?, temperature = ?,
            icon = ?, seed = ?, reasoning_effort = ?, max_tokens = ?, top_k = ?, top_p = ?, min_p = ?,
            presence_penalty = ?, frequency_penalty = ?, repeat_penalty = ?, ctx_length = ?, ctx_overflow_behavior = ?, reasoning_injection_mode = ?,
            is_hidden = ?, sort_order = ?, is_default = ?
        WHERE id = ?
      `).run(
        name ?? existing.name,
        baseModelId ?? existing.base_model_id,
        systemPrompt !== undefined ? systemPrompt : existing.system_prompt,
        canImage !== undefined ? (canImage ? 1 : 0) : existing.can_image,
        canAudio !== undefined ? (canAudio ? 1 : 0) : existing.can_audio,
        canVideo !== undefined ? (canVideo ? 1 : 0) : existing.can_video,
        temperature !== undefined ? temperature : existing.temperature,
        icon !== undefined ? icon : existing.icon,
        seed !== undefined ? seed : existing.seed,
        reasoningEffort !== undefined ? reasoningEffort : existing.reasoning_effort,
        maxTokens !== undefined ? maxTokens : existing.max_tokens,
        topK !== undefined ? topK : existing.top_k,
        topP !== undefined ? topP : existing.top_p,
        minP !== undefined ? minP : existing.min_p,
        presencePenalty !== undefined ? presencePenalty : existing.presence_penalty,
        frequencyPenalty !== undefined ? frequencyPenalty : existing.frequency_penalty,
        repeatPenalty !== undefined ? repeatPenalty : existing.repeat_penalty,
        ctxLength !== undefined ? ctxLength : existing.ctx_length,
        ctxOverflowBehavior !== undefined ? ctxOverflowBehavior : existing.ctx_overflow_behavior,
        reasoningInjectionMode !== undefined ? reasoningInjectionMode : existing.reasoning_injection_mode,
        isHidden !== undefined ? (isHidden ? 1 : 0) : existing.is_hidden,
        sortOrder !== undefined ? sortOrder : existing.sort_order,
        nextIsDefault,
        modelId
      );
    } else {
      db.prepare(`
        INSERT INTO model_settings (
          id, is_preset, name, base_model_id, system_prompt, can_image, can_audio, can_video, temperature,
          icon, seed, reasoning_effort, max_tokens, top_k, top_p, min_p,
          presence_penalty, frequency_penalty, repeat_penalty, ctx_length, ctx_overflow_behavior, reasoning_injection_mode,
          is_hidden, sort_order, is_default
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        modelId,
        isPreset ? 1 : 0,
        name ?? modelId,
        baseModelId ?? modelId,
        systemPrompt ?? null,
        canImage ? 1 : 0,
        canAudio ? 1 : 0,
        canVideo ? 1 : 0,
        temperature ?? null,
        icon ?? null,
        seed ?? null,
        reasoningEffort ?? null,
        maxTokens ?? null,
        topK ?? null,
        topP ?? null,
        minP ?? null,
        presencePenalty ?? null,
        frequencyPenalty ?? null,
        repeatPenalty ?? null,
        ctxLength ?? null,
        ctxOverflowBehavior ?? null,
        reasoningInjectionMode ?? null,
        isHidden ? 1 : 0,
        sortOrder ?? 0,
        nextIsDefault
      );
      markIconPurpose(icon);
    }

    if (icon !== undefined && existing?.icon && existing.icon !== icon) {
      cleanupOrphanedIcon(existing.icon);
    } else if (icon !== undefined) {
      markIconPurpose(icon);
    }

    return { ok: true };
  });

  // DELETE /api/models/* - Delete a Preset or reset Base Model settings to defaults
  app.delete("/api/models/*", async (req, reply) => {
    const params = parseWithSchema(wildcardModelParamSchema, req.params, reply, {
      flatError: true,
    });
    if (!params) return;
    const modelId = params["*"];

    const existing = db.prepare("SELECT icon FROM model_settings WHERE id = ?").get(modelId) as { icon: string | null } | undefined;
    db.prepare("DELETE FROM model_settings WHERE id = ?").run(modelId);
    if (existing?.icon) {
      cleanupOrphanedIcon(existing.icon);
    }
    return { ok: true };
  });
}

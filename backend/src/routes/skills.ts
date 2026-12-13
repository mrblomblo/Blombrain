import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { DATA_DIR } from "../db.js";
import {
  getAllSkills,
  getSkillById,
  upsertSkill,
  deleteSkill,
  importSkillFromDirectory,
  finalizeUploadedSkillFolder,
} from "../services/skills.js";
import type { SkillWriteBody } from "../types.js";
import {
  idParamSchema,
  nonEmptyString,
  parseWithSchema,
  safeIdParamSchema,
  safeIdSchema,
  z,
} from "../utils/validation.js";

const IGNORED_SKILL_PATH_SEGMENTS = new Set([
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  ".DS_Store",
]);
const MAX_SKILL_FILES = 200;

const skillIdParamSchema = idParamSchema("skill ID");
const safeSkillIdParamSchema = safeIdParamSchema("skill ID");

const skillImportBodySchema = z
  .object({
    dirPath: z.string().optional(),
    sourcePath: z.string().optional(),
  })
  .superRefine((val, ctx) => {
    const target = val.dirPath ?? val.sourcePath;
    if (typeof target !== "string" || !target.trim()) {
      ctx.addIssue({
        code: "custom",
        path: ["dirPath"],
        message: "dirPath must be a non-empty string",
      });
    }
  });

const skillCreateBodySchema = z.object({
  id: safeIdSchema("skill id").optional(),
  name: nonEmptyString("name"),
  description: nonEmptyString("description"),
  instructions: nonEmptyString("instructions"),
  dirPath: z.string().nullable().optional(),
  sourceUrl: z.string().nullable().optional(),
  isEnabled: z.boolean().optional(),
  summary: z.string().nullable().optional(),
  keywords: z.string().nullable().optional(),
});

const skillUpdateBodySchema = z.object({
  id: z.string().nullable().optional(),
  name: nonEmptyString("name"),
  description: nonEmptyString("description"),
  instructions: nonEmptyString("instructions"),
  dirPath: z.string().nullable().optional(),
  sourceUrl: z.string().nullable().optional(),
  isEnabled: z.boolean().optional(),
  summary: z.string().nullable().optional(),
  keywords: z.string().nullable().optional(),
});

export async function skillRoutes(app: FastifyInstance) {
  app.get("/api/skills", async (_req: FastifyRequest, reply: FastifyReply) => {
    const skills = getAllSkills();
    return reply.send(skills);
  });

  app.post("/api/skills/upload", async (req: FastifyRequest, reply: FastifyReply) => {
    const parts = req.parts({ preservePath: true });
    const id = crypto.randomUUID();
    const destDir = path.join(DATA_DIR, "skills", id);

    let fileCount = 0;
    let pendingRelPath: string | null = null;
    try {
      for await (const part of parts) {
        if (part.type === "field") {
          if (part.fieldname === "paths" && typeof part.value === "string") {
            pendingRelPath = part.value;
          }
          continue;
        }
        if (part.type !== "file") continue;

        const rawRel = pendingRelPath || part.filename;
        pendingRelPath = null;
        const relPath = rawRel.replace(/\\/g, "/").replace(/^\/+/, "");
        if (!relPath || relPath.includes("..")) {
          part.file.resume();
          continue;
        }

        const segments = relPath.split("/").filter(Boolean);
        if (segments.some((seg) => IGNORED_SKILL_PATH_SEGMENTS.has(seg))) {
          part.file.resume();
          continue;
        }

        if (fileCount >= MAX_SKILL_FILES) {
          part.file.resume();
          throw new Error(`Skill folder exceeds the maximum limit of ${MAX_SKILL_FILES} files.`);
        }

        const targetFilePath = path.join(destDir, relPath);
        const resolvedDest = path.resolve(destDir);
        const resolvedTarget = path.resolve(targetFilePath);
        if (!resolvedTarget.startsWith(resolvedDest + path.sep)) {
          part.file.resume();
          continue;
        }

        fs.mkdirSync(path.dirname(targetFilePath), { recursive: true });
        await pipeline(part.file, fs.createWriteStream(targetFilePath));
        fileCount++;
      }
    } catch (err: any) {
      fs.rmSync(destDir, { recursive: true, force: true });
      return reply.code(400).send({ error: { message: `Upload failed: ${err?.message || String(err)}` } });
    }

    if (fileCount === 0) {
      fs.rmSync(destDir, { recursive: true, force: true });
      return reply.code(400).send({ error: { message: "No files received in upload." } });
    }

    try {
      const skill = finalizeUploadedSkillFolder(id, destDir);
      return reply.send(skill);
    } catch (err: any) {
      return reply.code(400).send({ error: { message: err?.message || String(err) } });
    }
  });

  app.post("/api/skills/import", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = parseWithSchema(skillImportBodySchema, req.body, reply);
    if (!body) return;
    const targetPath = (body.dirPath ?? body.sourcePath) as string;
    try {
      const imported = importSkillFromDirectory(targetPath);
      return reply.send(imported);
    } catch (err: any) {
      return reply.code(400).send({ error: { message: err?.message || String(err) } });
    }
  });

  app.get("/api/skills/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(skillIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;
    const skill = getSkillById(id);
    if (!skill) return reply.code(404).send({ error: { message: "Skill not found" } });
    return reply.send(skill);
  });

  app.post("/api/skills", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = parseWithSchema(skillCreateBodySchema, req.body, reply);
    if (!body) return;
    const created = upsertSkill(body as SkillWriteBody);
    return reply.send(created);
  });

  app.put("/api/skills/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(safeSkillIdParamSchema, req.params, reply);
    if (!params) return;
    const body = parseWithSchema(skillUpdateBodySchema, req.body, reply);
    if (!body) return;
    const updated = upsertSkill({ ...body, id: params.id } as SkillWriteBody);
    return reply.send(updated);
  });

  app.delete("/api/skills/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(safeSkillIdParamSchema, req.params, reply);
    if (!params) return;
    const success = deleteSkill(params.id);
    return reply.send({ success });
  });
}

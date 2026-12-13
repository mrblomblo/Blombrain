import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import crypto from "node:crypto";
import db from "../db.js";
import type { PromptTemplateOut, PromptTemplateRow } from "../types.js";
import { idParamSchema, parseWithSchema, z } from "../utils/validation.js";

function rowToTemplate(row: PromptTemplateRow): PromptTemplateOut {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? "",
    content: row.content,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeTemplateName(raw: string): string {
  return raw
    .trim()
    .replace(/^\/+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const promptTemplateIdParamSchema = idParamSchema("prompt template ID");

const promptTemplateCreateBodySchema = z.object({
  name: z
    .string()
    .transform(normalizeTemplateName)
    .pipe(
      z
        .string()
        .min(
          1,
          "Template command name is required (letters, numbers, hyphens, underscores)."
        )
    ),
  content: z.string().trim().min(1, "Template content is required."),
  description: z.string().nullable().optional(),
});

const promptTemplateUpdateBodySchema = z.object({
  name: z
    .string()
    .transform(normalizeTemplateName)
    .pipe(z.string().min(1, "Template name cannot be empty."))
    .optional(),
  content: z.string().trim().min(1, "Template content cannot be empty.").optional(),
  description: z.string().nullable().optional(),
});

export function getAllPromptTemplates(): PromptTemplateOut[] {
  const rows = db
    .prepare<[], PromptTemplateRow>(
      "SELECT * FROM prompt_templates ORDER BY LOWER(name) ASC, created_at ASC"
    )
    .all();
  return rows.map(rowToTemplate);
}

export async function promptTemplatesRoutes(app: FastifyInstance) {
  /** GET /api/prompt-templates -- list all reusable slash prompt templates. */
  app.get("/api/prompt-templates", async () => {
    return getAllPromptTemplates();
  });

  /** POST /api/prompt-templates -- create a new reusable slash prompt template. */
  app.post("/api/prompt-templates", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = parseWithSchema(promptTemplateCreateBodySchema, req.body, reply);
    if (!body) return;
    const { name, content } = body;
    const description = typeof body.description === "string" ? body.description.trim() : "";

    const existing = db
      .prepare<[string], { id: string }>(
        "SELECT id FROM prompt_templates WHERE LOWER(name) = LOWER(?)"
      )
      .get(name);
    if (existing) {
      return reply
        .code(409)
        .send({ error: { message: `A prompt template named '/${name}' already exists.` } });
    }

    const now = Date.now();
    const id = crypto.randomUUID();
    db.prepare(
      `INSERT INTO prompt_templates (id, name, description, content, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(id, name, description, content, now, now);

    const row = db
      .prepare<[string], PromptTemplateRow>("SELECT * FROM prompt_templates WHERE id = ?")
      .get(id)!;
    return reply.code(201).send(rowToTemplate(row));
  });

  /** PUT /api/prompt-templates/:id -- update an existing prompt template. */
  app.put("/api/prompt-templates/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(promptTemplateIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;

    const existing = db
      .prepare<[string], PromptTemplateRow>("SELECT * FROM prompt_templates WHERE id = ?")
      .get(id);
    if (!existing) {
      return reply.code(404).send({ error: { message: `Prompt template "${id}" not found.` } });
    }

    const body = parseWithSchema(
      promptTemplateUpdateBodySchema,
      req.body === undefined ? {} : req.body,
      reply
    );
    if (!body) return;

    const nextName = body.name !== undefined ? body.name : existing.name;
    const nextContent = body.content !== undefined ? body.content : existing.content;
    const nextDesc =
      body.description !== undefined
        ? (typeof body.description === "string" ? body.description.trim() : "")
        : existing.description;

    const collision = db
      .prepare<[string, string], { id: string }>(
        "SELECT id FROM prompt_templates WHERE LOWER(name) = LOWER(?) AND id != ?"
      )
      .get(nextName, id);
    if (collision) {
      return reply
        .code(409)
        .send({ error: { message: `A prompt template named '/${nextName}' already exists.` } });
    }

    const now = Date.now();
    db.prepare(
      `UPDATE prompt_templates
       SET name = ?, description = ?, content = ?, updated_at = ?
       WHERE id = ?`
    ).run(nextName, nextDesc, nextContent, now, id);

    const updated = db
      .prepare<[string], PromptTemplateRow>("SELECT * FROM prompt_templates WHERE id = ?")
      .get(id)!;
    return rowToTemplate(updated);
  });

  /** DELETE /api/prompt-templates/:id -- delete a prompt template. */
  app.delete("/api/prompt-templates/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(promptTemplateIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;

    const existing = db
      .prepare<[string], PromptTemplateRow>("SELECT * FROM prompt_templates WHERE id = ?")
      .get(id);
    if (!existing) {
      return reply.code(404).send({ error: { message: `Prompt template "${id}" not found.` } });
    }
    db.prepare("DELETE FROM prompt_templates WHERE id = ?").run(id);
    return reply.code(204).send();
  });
}

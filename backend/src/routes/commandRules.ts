import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  createCommandRule,
  deleteCommandRule,
  listCommandRules,
  updateCommandRule,
} from "../services/commandAllowlist.js";

const scopeSchema = z.enum(["global", "folder", "conversation"]);
const matchModeSchema = z.enum(["prefix", "exact"]);

const ruleIdParamsSchema = z.object({
  id: z.string().trim().min(1, "Command rule ID is required."),
});

const listRulesQuerySchema = z.object({
  scope: z.preprocess(
    (val) => (val === "" ? undefined : val),
    scopeSchema.optional().default("global"),
  ),
  scopeId: z.string().optional(),
});

const createRuleBodySchema = z.object({
  scope: scopeSchema.optional().default("global"),
  scopeId: z.string().nullable().optional(),
  pattern: z.string().trim().min(1, "Command pattern is required."),
  matchMode: matchModeSchema.optional().default("prefix"),
  allowNetwork: z.boolean().optional().default(false),
  isEnabled: z.boolean().optional().default(true),
});

const patchRuleBodySchema = z.object({
  pattern: z.string().trim().min(1, "Command pattern cannot be empty.").optional(),
  matchMode: matchModeSchema.optional(),
  allowNetwork: z.boolean().optional(),
  isEnabled: z.boolean().optional(),
});

function parseWithSchema<T>(
  schema: z.ZodType<T>,
  data: unknown,
  reply: FastifyReply,
): T | null {
  const parsed = schema.safeParse(data);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const pathPrefix = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
  const message = issue ? `${pathPrefix}${issue.message}` : "Invalid request payload.";
  reply.code(400).send({ error: { message } });
  return null;
}

export async function commandRulesRoutes(app: FastifyInstance) {
  /** GET /api/command-rules?scope=global|folder|conversation&scopeId=... */
  app.get("/api/command-rules", async (req: FastifyRequest, reply: FastifyReply) => {
    const query = parseWithSchema(listRulesQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const scopeId = query.scopeId?.trim() || null;
    if (query.scope !== "global" && !scopeId) {
      return reply.code(400).send({ error: { message: `scopeId is required for scope "${query.scope}".` } });
    }
    return {
      rules: listCommandRules(query.scope, scopeId),
    };
  });

  /** POST /api/command-rules - create a new command allowlist rule. */
  app.post("/api/command-rules", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = parseWithSchema(createRuleBodySchema, req.body, reply);
    if (!body) return;

    const scopeId = body.scope === "global"
      ? null
      : (body.scopeId && body.scopeId.trim() ? body.scopeId.trim() : null);
    if (body.scope !== "global" && !scopeId) {
      return reply.code(400).send({ error: { message: `scopeId is required for scope "${body.scope}".` } });
    }

    try {
      const rule = createCommandRule({
        scope: body.scope,
        scopeId,
        pattern: body.pattern,
        matchMode: body.matchMode,
        allowNetwork: body.allowNetwork,
        isEnabled: body.isEnabled,
      });
      return reply.code(201).send(rule);
    } catch (err: any) {
      if (err?.code === "SQLITE_CONSTRAINT_UNIQUE") {
        return reply.code(409).send({ error: { message: "A matching command rule already exists." } });
      }
      throw err;
    }
  });

  /** PATCH /api/command-rules/:id - edit command pattern, matchMode, allowNetwork, or isEnabled. */
  app.patch("/api/command-rules/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(ruleIdParamsSchema, req.params, reply);
    if (!params) return;

    const body = parseWithSchema(patchRuleBodySchema, req.body, reply);
    if (!body) return;

    try {
      const updated = updateCommandRule(params.id, {
        ...(body.pattern !== undefined ? { pattern: body.pattern } : {}),
        ...(body.matchMode !== undefined ? { matchMode: body.matchMode } : {}),
        ...(body.allowNetwork !== undefined ? { allowNetwork: body.allowNetwork } : {}),
        ...(body.isEnabled !== undefined ? { isEnabled: body.isEnabled } : {}),
      });

      if (!updated) {
        return reply.code(404).send({ error: { message: `Command rule "${params.id}" not found.` } });
      }
      return updated;
    } catch (err: any) {
      if (err?.code === "SQLITE_CONSTRAINT_UNIQUE") {
        return reply.code(409).send({ error: { message: "A matching command rule already exists." } });
      }
      throw err;
    }
  });

  /** DELETE /api/command-rules/:id - remove a rule. */
  app.delete("/api/command-rules/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(ruleIdParamsSchema, req.params, reply);
    if (!params) return;

    const removed = deleteCommandRule(params.id);
    if (!removed) {
      return reply.code(404).send({ error: { message: `Command rule "${params.id}" not found.` } });
    }
    return reply.code(204).send();
  });
}

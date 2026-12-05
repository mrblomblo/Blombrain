import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  createCommandRule,
  deleteCommandRule,
  listCommandRules,
  updateCommandRule,
  type CommandApprovalScope,
  type CommandMatchMode,
} from "../services/commandAllowlist.js";

function isValidScope(raw: unknown): raw is CommandApprovalScope {
  return raw === "global" || raw === "folder" || raw === "conversation";
}

function isValidMatchMode(raw: unknown): raw is CommandMatchMode {
  return raw === "prefix" || raw === "exact";
}

export async function commandRulesRoutes(app: FastifyInstance) {
  /** GET /api/command-rules?scope=global|folder|conversation&scopeId=... */
  app.get("/api/command-rules", async (req: FastifyRequest, reply: FastifyReply) => {
    const query = (req.query ?? {}) as { scope?: string; scopeId?: string };
    const scope = query.scope || "global";
    if (!isValidScope(scope)) {
      return reply.code(400).send({ error: { message: "Invalid scope. Must be global, folder, or conversation." } });
    }
    if (scope !== "global" && (!query.scopeId || !query.scopeId.trim())) {
      return reply.code(400).send({ error: { message: `scopeId is required for scope "${scope}".` } });
    }
    return {
      rules: listCommandRules(scope, query.scopeId?.trim() || null),
    };
  });

  /** POST /api/command-rules -- create a new command allowlist rule. */
  app.post("/api/command-rules", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body ?? {}) as {
      scope?: unknown;
      scopeId?: unknown;
      pattern?: unknown;
      matchMode?: unknown;
      allowNetwork?: unknown;
      isEnabled?: unknown;
    };

    const scope = body.scope ?? "global";
    if (!isValidScope(scope)) {
      return reply.code(400).send({ error: { message: "Invalid scope." } });
    }
    const scopeId = typeof body.scopeId === "string" && body.scopeId.trim() ? body.scopeId.trim() : null;
    if (scope !== "global" && !scopeId) {
      return reply.code(400).send({ error: { message: `scopeId is required for scope "${scope}".` } });
    }
    const pattern = typeof body.pattern === "string" ? body.pattern.trim() : "";
    if (!pattern) {
      return reply.code(400).send({ error: { message: "Command pattern is required." } });
    }
    const matchMode: CommandMatchMode = isValidMatchMode(body.matchMode) ? body.matchMode : "prefix";

    const rule = createCommandRule({
      scope,
      scopeId,
      pattern,
      matchMode,
      allowNetwork: Boolean(body.allowNetwork),
      isEnabled: body.isEnabled === undefined ? true : Boolean(body.isEnabled),
    });
    return reply.code(201).send(rule);
  });

  /** PATCH /api/command-rules/:id -- edit command pattern, matchMode, allowNetwork, or isEnabled. */
  app.patch("/api/command-rules/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as {
      pattern?: unknown;
      matchMode?: unknown;
      allowNetwork?: unknown;
      isEnabled?: unknown;
    };

    if (body.pattern !== undefined && (typeof body.pattern !== "string" || !body.pattern.trim())) {
      return reply.code(400).send({ error: { message: "Command pattern cannot be empty." } });
    }
    if (body.matchMode !== undefined && !isValidMatchMode(body.matchMode)) {
      return reply.code(400).send({ error: { message: "Invalid matchMode. Must be prefix or exact." } });
    }

    const updated = updateCommandRule(id, {
      ...(typeof body.pattern === "string" ? { pattern: body.pattern.trim() } : {}),
      ...(isValidMatchMode(body.matchMode) ? { matchMode: body.matchMode } : {}),
      ...(typeof body.allowNetwork === "boolean" ? { allowNetwork: body.allowNetwork } : {}),
      ...(typeof body.isEnabled === "boolean" ? { isEnabled: body.isEnabled } : {}),
    });

    if (!updated) {
      return reply.code(404).send({ error: { message: `Command rule "${id}" not found.` } });
    }
    return updated;
  });

  /** DELETE /api/command-rules/:id -- remove a rule. */
  app.delete("/api/command-rules/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const removed = deleteCommandRule(id);
    if (!removed) {
      return reply.code(404).send({ error: { message: `Command rule "${id}" not found.` } });
    }
    return reply.code(204).send();
  });
}

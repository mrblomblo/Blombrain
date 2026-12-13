import type { FastifyInstance } from "fastify";
import {
  listMemories,
  createMemory,
  updateMemory,
  deleteMemory,
  searchMemories,
  getScratchpadEntries,
  setScratchpadEntry,
  deleteScratchpadEntry,
  clearScratchpad,
} from "../services/memory.js";
import db from "../db.js";
import type { MemoryWriteBody } from "../types.js";
import {
  idParamSchema,
  nonEmptyIdSchema,
  nonEmptyString,
  parseWithSchema,
  stringArraySchema,
  z,
} from "../utils/validation.js";

const memoriesQuerySchema = z.object({
  q: z.string().optional(),
});

const memoryIdParamSchema = idParamSchema("memory ID");
const convIdParamSchema = idParamSchema("conversation ID");
const scratchpadDeleteParamsSchema = z.object({
  id: nonEmptyIdSchema("conversation ID"),
  key: nonEmptyIdSchema("scratchpad key"),
});

const memoryCreateBodySchema = z.object({
  content: nonEmptyString("Memory content"),
  category: z.string().nullable().optional(),
  tags: stringArraySchema.nullable().optional(),
  sourceConversationId: z.string().nullable().optional(),
  isEnabled: z.boolean().optional(),
});

const memoryUpdateBodySchema = z.object({
  content: nonEmptyString("Memory content").optional(),
  category: z.string().optional(),
  tags: stringArraySchema.optional(),
  sourceConversationId: z.string().nullable().optional(),
  isEnabled: z.boolean().optional(),
});

const scratchpadPutBodySchema = z.object({
  key: nonEmptyString("Scratchpad key"),
  content: z.string().nullable().optional(),
});

export async function memoriesRoutes(app: FastifyInstance) {
  // GET /api/memories?q=...
  app.get("/api/memories", async (req, reply) => {
    const query = parseWithSchema(memoriesQuerySchema, req.query ?? {}, reply, {
      flatError: true,
    });
    if (!query) return;
    const q = query.q ? query.q.trim() : "";
    if (q) {
      const results = await searchMemories(q, 50, false);
      return reply.send(results);
    }
    return reply.send(listMemories(false));
  });

  // POST /api/memories
  app.post("/api/memories", async (req, reply) => {
    const body = parseWithSchema(memoryCreateBodySchema, req.body, reply, {
      flatError: true,
    });
    if (!body) return;
    const created = await createMemory({
      ...body,
      category: body.category ?? undefined,
      tags: body.tags ?? undefined,
    } as MemoryWriteBody);
    return reply.status(201).send(created);
  });

  // PUT /api/memories/:id
  app.put("/api/memories/:id", async (req, reply) => {
    const params = parseWithSchema(memoryIdParamSchema, req.params, reply, {
      flatError: true,
    });
    if (!params) return;
    const body = parseWithSchema(memoryUpdateBodySchema, req.body, reply, {
      flatError: true,
    });
    if (!body) return;

    const updated = await updateMemory(params.id, body as Partial<MemoryWriteBody>);
    if (!updated) {
      return reply.status(404).send({ error: "Memory not found." });
    }
    return reply.send(updated);
  });

  // DELETE /api/memories/:id
  app.delete("/api/memories/:id", async (req, reply) => {
    const params = parseWithSchema(memoryIdParamSchema, req.params, reply, {
      flatError: true,
    });
    if (!params) return;
    const deleted = deleteMemory(params.id);
    if (!deleted) {
      return reply.status(404).send({ error: "Memory not found." });
    }
    return reply.send({ success: true });
  });

  // DELETE /api/memories (clear all)
  app.delete("/api/memories", async (_req, reply) => {
    db.prepare("DELETE FROM memories").run();
    return reply.send({ success: true });
  });

  // GET /api/conversations/:id/scratchpad
  app.get("/api/conversations/:id/scratchpad", async (req, reply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply, {
      flatError: true,
    });
    if (!params) return;
    return reply.send(getScratchpadEntries(params.id));
  });

  // PUT /api/conversations/:id/scratchpad
  app.put("/api/conversations/:id/scratchpad", async (req, reply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply, {
      flatError: true,
    });
    if (!params) return;
    const body = parseWithSchema(scratchpadPutBodySchema, req.body, reply, {
      flatError: true,
    });
    if (!body) return;

    const { id } = params;
    const { key, content } = body;
    if (!content || !content.trim()) {
      deleteScratchpadEntry(id, key);
      return reply.send(getScratchpadEntries(id));
    }
    setScratchpadEntry(id, key, content);
    return reply.send(getScratchpadEntries(id));
  });

  // DELETE /api/conversations/:id/scratchpad/:key
  app.delete("/api/conversations/:id/scratchpad/:key", async (req, reply) => {
    const params = parseWithSchema(scratchpadDeleteParamsSchema, req.params, reply, {
      flatError: true,
    });
    if (!params) return;
    const { id, key } = params;
    if (key === "*") {
      clearScratchpad(id);
    } else {
      deleteScratchpadEntry(id, key);
    }
    return reply.send(getScratchpadEntries(id));
  });
}

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { subagentManager } from "../services/subagents/subagentManager.js";

export async function subagentsRoutes(app: FastifyInstance) {
  /** GET /api/conversations/:id/subagents - list subagent run summaries without transcripts */
  app.get<{ Params: { id: string } }>(
    "/api/conversations/:id/subagents",
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const runs = subagentManager.listByConversation(req.params.id);
      return reply.send({ subagents: runs });
    }
  );

  /** GET /api/subagents/:id - fetch a full subagent run including transcript */
  app.get<{ Params: { id: string } }>(
    "/api/subagents/:id",
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const detail = subagentManager.getById(req.params.id);
      if (!detail) {
        return reply.code(404).send({ error: { message: `Subagent run "${req.params.id}" not found.` } });
      }
      return reply.send(detail);
    }
  );

  /** GET /api/subagents/:id/stream - replay current snapshot and stream live updates */
  app.get<{ Params: { id: string } }>(
    "/api/subagents/:id/stream",
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const ok = subagentManager.subscribe(req.params.id, reply);
      if (!ok) {
        return reply.code(404).send({ error: { message: `Subagent run "${req.params.id}" not found.` } });
      }
    }
  );

  /** POST /api/subagents/:id/interrupt - abort and discard the current pass and retry with a loop-recovery nudge (does not kill the run) */
  app.post<{ Params: { id: string } }>(
    "/api/subagents/:id/interrupt",
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const interrupted = subagentManager.interrupt(req.params.id);
      return reply.send({ ok: true, interrupted });
    }
  );

  /** POST /api/subagents/:id/stop - abort a single running or queued subagent */
  app.post<{ Params: { id: string } }>(
    "/api/subagents/:id/stop",
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const stopped = subagentManager.stop(req.params.id);
      return reply.send({ ok: true, stopped });
    }
  );
}

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { backendRegistry } from "../registry.js";
import type { BackendInfo, BackendWriteBody, ResolvedBackend } from "../types.js";
import { getAllAdaptersInfo } from "../adapters/index.js";
import {
  getBackendStatus,
  syncSingleBackend,
  clearBackendStatus,
} from "../services/modelSync.js";
import { backendProcessManager } from "../services/backendProcesses.js";
import {
  idParamSchema,
  nonEmptyIdSchema,
  nonEmptyTrimmedString,
  parseWithSchema,
  z,
} from "../utils/validation.js";

const backendsQuerySchema = z.object({
  refresh: z.string().optional(),
});

const backendIdParamSchema = idParamSchema("backend ID");

const backendProcessParamsSchema = z.object({
  id: nonEmptyIdSchema("backend ID"),
  action: z.enum(["start", "stop", "restart"]),
});

const backendCreateBodySchema = z.object({
  id: nonEmptyTrimmedString("id"),
  name: nonEmptyTrimmedString("name"),
  baseUrl: nonEmptyTrimmedString("baseUrl"),
  prefix: nonEmptyTrimmedString("prefix"),
  apiKey: z.string().nullable().optional(),
  apiType: z.enum(["openai", "ollama", "lmstudio"]).optional(),
  launchCommand: z.string().nullable().optional(),
  stopCommand: z.string().nullable().optional(),
  launchCwd: z.string().nullable().optional(),
  isEnabled: z.boolean().optional(),
});

const backendUpdateBodySchema = z.object({
  id: z.string().optional(),
  name: nonEmptyTrimmedString("name"),
  baseUrl: nonEmptyTrimmedString("baseUrl"),
  prefix: nonEmptyTrimmedString("prefix"),
  apiKey: z.string().nullable().optional(),
  apiType: z.enum(["openai", "ollama", "lmstudio"]).optional(),
  launchCommand: z.string().nullable().optional(),
  stopCommand: z.string().nullable().optional(),
  launchCwd: z.string().nullable().optional(),
  isEnabled: z.boolean().optional(),
});

const backendEnabledBodySchema = z.object({
  enabled: z.boolean(),
});

function toBackendInfo(b: ResolvedBackend, status: BackendInfo["status"] = "unknown"): BackendInfo {
  return {
    id: b.id,
    name: b.name,
    prefix: b.prefix,
    baseUrl: b.baseUrl,
    hasApiKey: Boolean(b.apiKey),
    status,
    apiType: b.apiType ?? "openai",
    isEnabled: b.isEnabled,
    launchCommand: b.launchCommand,
    stopCommand: b.stopCommand,
    launchCwd: b.launchCwd,
    process: b.launchCommand || b.stopCommand ? backendProcessManager.getInfo(b.id) : null,
  };
}

type LifecycleSnapshot = Pick<ResolvedBackend, "isEnabled" | "launchCommand" | "stopCommand" | "launchCwd">;

/**
 * Brings the managed launch/stop commands in line with a backend's new configuration:
 * disabling (or removing the launch command) stops it (running any stopCommand), enabling starts it,
 * and changing the launch command or working directory restarts a running process.
 */
async function applyLifecycle(before: LifecycleSnapshot, after: ResolvedBackend): Promise<void> {
  try {
    if (!after.isEnabled) {
      if (before.isEnabled || backendProcessManager.isRunning(after.id)) {
        await backendProcessManager.stop(after.id, undefined, {
          stopCommand: after.stopCommand ?? before.stopCommand,
          cwd: after.launchCwd ?? before.launchCwd,
        });
      }
      return;
    }
    if (!after.launchCommand) {
      if (before.launchCommand || backendProcessManager.isRunning(after.id)) {
        await backendProcessManager.stop(after.id, undefined, {
          stopCommand: after.stopCommand ?? before.stopCommand,
          cwd: after.launchCwd ?? before.launchCwd,
        });
      }
      return;
    }
    const justEnabled = !before.isEnabled;
    const commandAdded = !before.launchCommand;
    const specChanged =
      before.launchCommand !== after.launchCommand || before.launchCwd !== after.launchCwd;

    if (justEnabled || commandAdded) {
      await backendProcessManager.start(after.id);
    } else if (specChanged && backendProcessManager.isRunning(after.id)) {
      await backendProcessManager.restart(after.id);
    }
  } catch (err) {
    console.error(`[backends] lifecycle update failed for "${after.id}":`, err);
  }
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export async function backendsRoutes(app: FastifyInstance) {
  /** GET /api/backends/protocols -- list supported API adapter protocols. */
  app.get("/api/backends/protocols", async () => {
    return getAllAdaptersInfo();
  });

  /** GET /api/backends -- list all backends using cached sync status (or ping if not yet synced). */
  app.get("/api/backends", async (req: FastifyRequest, reply: FastifyReply) => {
    const query = parseWithSchema(backendsQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const backends = backendRegistry.getAll();
    const forceLive = query.refresh === "1";
    const statuses = await Promise.all(
      backends.map(async (b): Promise<BackendInfo["status"]> => {
        if (!b.isEnabled) return "disabled";
        const cached = getBackendStatus(b.id);
        if (!forceLive && cached !== "unknown" && cached !== "disabled") {
          return cached;
        }
        return syncSingleBackend(b);
      })
    );
    return backends.map((b, i) => toBackendInfo(b, statuses[i]));
  });

  /** POST /api/backends -- create a new backend. */
  app.post("/api/backends", async (req: FastifyRequest, reply: FastifyReply) => {
    const parsed = parseWithSchema(backendCreateBodySchema, req.body, reply);
    if (!parsed) return;
    const body: BackendWriteBody & { id: string } = {
      ...parsed,
      apiKey: parsed.apiKey ?? undefined,
    };

    if (backendRegistry.getById(body.id)) {
      return reply.code(409).send({ error: { message: `A backend with id "${body.id}" already exists.` } });
    }
    if (backendRegistry.getByPrefix(body.prefix)) {
      return reply
        .code(409)
        .send({ error: { message: `A backend with prefix "${body.prefix}" already exists.` } });
    }

    try {
      const created = backendRegistry.add(body);
      await applyLifecycle({ isEnabled: false, launchCommand: null, stopCommand: null, launchCwd: null }, created);
      const status = await syncSingleBackend(created);
      return reply.code(201).send(toBackendInfo(created, status));
    } catch (err) {
      return reply
        .code(500)
        .send({ error: { message: errorMessage(err, "Failed to create backend.") } });
    }
  });

  /** PUT /api/backends/:id -- full replace of an existing backend. */
  app.put("/api/backends/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(backendIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;

    const parsed = parseWithSchema(backendUpdateBodySchema, req.body, reply);
    if (!parsed) return;
    const body: BackendWriteBody = {
      ...parsed,
      apiKey: parsed.apiKey === null ? "" : parsed.apiKey,
    };

    // Check prefix uniqueness -- allow keeping the same prefix.
    const byPrefix = backendRegistry.getByPrefix(body.prefix);
    if (byPrefix && byPrefix.id !== id) {
      return reply
        .code(409)
        .send({ error: { message: `Prefix "${body.prefix}" is already used by backend "${byPrefix.id}".` } });
    }

    const before = backendRegistry.getById(id);
    const updated = backendRegistry.update(id, body);
    if (!before || !updated) {
      return reply.code(404).send({ error: { message: `Backend "${id}" not found.` } });
    }
    await applyLifecycle(before, updated);
    const status = await syncSingleBackend(updated);
    return toBackendInfo(updated, status);
  });

  /** POST /api/backends/:id/enabled -- enable or disable a backend (starts / stops its launch command). */
  app.post("/api/backends/:id/enabled", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(backendIdParamSchema, req.params, reply);
    if (!params) return;
    const body = parseWithSchema(backendEnabledBodySchema, req.body, reply);
    if (!body) return;
    const { id } = params;
    const { enabled } = body;

    const before = backendRegistry.getById(id);
    if (!before) {
      return reply.code(404).send({ error: { message: `Backend "${id}" not found.` } });
    }
    const updated = backendRegistry.setEnabled(id, enabled)!;
    await applyLifecycle(before, updated);
    const status = await syncSingleBackend(updated);
    return toBackendInfo(updated, status);
  });

  /** POST /api/backends/:id/process/:action -- manually start, stop, or restart the launch command. */
  app.post("/api/backends/:id/process/:action", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(backendProcessParamsSchema, req.params, reply);
    if (!params) return;
    const { id, action } = params;

    const backend = backendRegistry.getById(id);
    if (!backend) {
      return reply.code(404).send({ error: { message: `Backend "${id}" not found.` } });
    }
    try {
      if (action === "stop") await backendProcessManager.stop(id);
      else if (action === "start") await backendProcessManager.start(id);
      else await backendProcessManager.restart(id);
    } catch (err) {
      return reply.code(409).send({ error: { message: errorMessage(err, `Failed to ${action} process.`) } });
    }
    return toBackendInfo(backend, getBackendStatus(id));
  });

  /** GET /api/backends/:id/logs -- recent output of the launch command. */
  app.get("/api/backends/:id/logs", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(backendIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;
    if (!backendRegistry.getById(id)) {
      return reply.code(404).send({ error: { message: `Backend "${id}" not found.` } });
    }
    return { lines: backendProcessManager.getLogs(id) };
  });

  /** DELETE /api/backends/:id -- remove a backend (stopping its launch command / running stop command first). */
  app.delete("/api/backends/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(backendIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;
    const existing = backendRegistry.getById(id);
    if (existing && (existing.isEnabled || backendProcessManager.isRunning(id))) {
      await backendProcessManager.stop(id, undefined, {
        stopCommand: existing.stopCommand,
        cwd: existing.launchCwd,
      });
    }
    const removed = backendRegistry.remove(id);
    if (!removed) {
      return reply.code(404).send({ error: { message: `Backend "${id}" not found.` } });
    }
    clearBackendStatus(id);
    return reply.code(204).send();
  });
}

import type { FastifyInstance, FastifyRequest } from "fastify";
import db from "../db.js";
import { terminalManager, type TerminalMode } from "../services/terminalManager.js";

const LOCAL_WS_ORIGIN_REGEX =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$|^tauri:\/\/localhost$|^https?:\/\/tauri\.localhost$/i;

function isLoopbackIp(ip?: string): boolean {
  if (!ip) return false;
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function isRemoteUnauthenticatedHostShellBlocked(req: FastifyRequest): boolean {
  if (isLoopbackIp(req.ip)) return false;
  const authRow = db
    .prepare("SELECT password_hash FROM global_settings WHERE id = 'default'")
    .get() as { password_hash?: string | null } | undefined;
  // Require password auth for non-loopback interactive host shells
  return !authRow?.password_hash;
}

function isAllowedWsOrigin(req: FastifyRequest): boolean {
  const rawOrigin = req.headers.origin;
  if (rawOrigin === undefined) return true;
  if (typeof rawOrigin !== "string" || !rawOrigin.trim()) return false;
  const origin = rawOrigin.trim();
  if (LOCAL_WS_ORIGIN_REGEX.test(origin)) {
    return true;
  }
  const reqHost = req.headers.host?.trim().toLowerCase();
  if (!reqHost) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return parsed.host.toLowerCase() === reqHost;
  } catch {
    return false;
  }
}

export async function terminalRoutes(app: FastifyInstance) {
  // GET /api/terminal/sessions?workspaceKey=...
  app.get<{ Querystring: { workspaceKey?: string } }>(
    "/api/terminal/sessions",
    async (req, reply) => {
      const wsKey =
        typeof req.query?.workspaceKey === "string" && req.query.workspaceKey.trim()
          ? req.query.workspaceKey.trim()
          : undefined;
      return reply.send({ sessions: terminalManager.listSessions(wsKey) });
    }
  );

  // POST /api/terminal/sessions
  app.post("/api/terminal/sessions", async (req, reply) => {
    const body = (req.body ?? {}) as {
      workspacePath?: string | null;
      mode?: TerminalMode;
      readOnly?: boolean;
      allowNetwork?: boolean;
      cols?: number;
      rows?: number;
    };

    const mode: TerminalMode = body.mode === "sandbox" ? "sandbox" : "host";
    if (mode === "host" && isRemoteUnauthenticatedHostShellBlocked(req)) {
      return reply.code(403).send({
        error: {
          message:
            "Host terminal access from a remote network requires setting an app password in Settings first.",
        },
      });
    }

    try {
      const session = await terminalManager.createSession({
        workspacePath: body.workspacePath,
        mode,
        readOnly: body.readOnly,
        allowNetwork: body.allowNetwork,
        cols: body.cols,
        rows: body.rows,
      });
      return reply.code(201).send(session);
    } catch (err: any) {
      return reply.code(400).send({
        error: { message: err?.message || "Failed to start terminal session" },
      });
    }
  });

  // POST /api/terminal/sessions/:id/clear
  app.post<{ Params: { id: string } }>(
    "/api/terminal/sessions/:id/clear",
    async (req, reply) => {
      const ok = terminalManager.clearScrollback(req.params.id);
      if (!ok) {
        return reply.code(404).send({ error: { message: "Terminal session not found" } });
      }
      return reply.send({ ok: true });
    }
  );

  // DELETE /api/terminal/sessions/:id
  app.delete<{ Params: { id: string } }>(
    "/api/terminal/sessions/:id",
    async (req, reply) => {
      const ok = terminalManager.killSession(req.params.id);
      if (!ok) {
        return reply.code(404).send({ error: { message: "Terminal session not found" } });
      }
      return reply.send({ ok: true });
    }
  );

  // GET /api/terminal/:id/ws (WebSocket stream)
  app.get<{ Params: { id: string } }>(
    "/api/terminal/:id/ws",
    {
      websocket: true,
      preHandler: async (req, reply) => {
        if (!isAllowedWsOrigin(req)) {
          return reply.code(403).send({
            error: { message: "Forbidden WebSocket origin" },
          });
        }
        const session = terminalManager.getSession(req.params.id);
        if (session?.mode === "host" && isRemoteUnauthenticatedHostShellBlocked(req)) {
          return reply.code(403).send({
            error: {
              message:
                "Host terminal access from a remote network requires setting an app password in Settings first.",
            },
          });
        }
      },
    },
    (socket, req) => {
      const sessionId = req.params.id;
      const session = terminalManager.getSession(sessionId);
      if (!session) {
        try {
          socket.send(JSON.stringify({ type: "error", message: "Terminal session not found" }));
          socket.close(1008, "Session not found");
        } catch { }
        return;
      }

      // Replay buffered scrollback immediately on attach/reconnect
      const scrollback = terminalManager.getScrollback(sessionId);
      if (scrollback) {
        try {
          socket.send(JSON.stringify({ type: "data", data: scrollback }));
        } catch { }
      }

      if (!session.alive) {
        try {
          socket.send(
            JSON.stringify({ type: "exit", exitCode: session.exitCode, signal: null })
          );
        } catch { }
      }

      const unsubscribe = terminalManager.subscribe(sessionId, (evt) => {
        if (socket.readyState === 1) {
          try {
            socket.send(JSON.stringify(evt));
          } catch { }
        }
      });

      socket.on("message", (raw: any) => {
        try {
          const text = typeof raw === "string" ? raw : raw.toString("utf-8");
          const msg = JSON.parse(text);
          if (msg?.type === "input" && typeof msg.data === "string") {
            terminalManager.writeInput(sessionId, msg.data);
          } else if (
            msg?.type === "resize" &&
            typeof msg.cols === "number" &&
            typeof msg.rows === "number"
          ) {
            terminalManager.resize(sessionId, msg.cols, msg.rows);
          }
        } catch {
          // Ignore malformed control messages
        }
      });

      socket.on("close", () => {
        unsubscribe();
      });

      socket.on("error", () => {
        unsubscribe();
      });
    }
  );
}

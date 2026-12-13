import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { detectMediaFileInfo, streamFileWithRange } from "../../utils/mediaTypes.js";
import {
  getWorkspaceGitDiff,
  getWorkspaceGitStatus,
  isLikelyBinaryBuffer,
  listWorkspaceCheckpoints,
  listWorkspaceEntries,
  recordWorkspaceCheckpoint,
  resolveEffectiveWorkspace,
  resolveWorkspacePath,
  revertWorkspaceCheckpoint,
  syncExistingWorkspaceFileArtifact,
  validateWorkspaceDirectory,
} from "../../services/builtinTools/tools/workspaceUtils.js";
import {
  idParamSchema,
  nonEmptyIdSchema,
  nonEmptyTrimmedString,
  parseWithSchema,
  z,
} from "../../utils/validation.js";
import { getConversation, inferLanguageFromPath } from "./helpers.js";

const convIdParamSchema = idParamSchema("conversation ID");

const checkpointsQuerySchema = z.object({
  relPath: z.string().optional(),
  includeDiff: z.string().optional(),
});

const gitDiffQuerySchema = z.object({
  path: z.string().optional(),
});

const workspacePathQuerySchema = z.object({
  path: nonEmptyTrimmedString("Query parameter 'path'"),
});

const workspaceRootOptionalPathQuerySchema = z.object({
  root: nonEmptyTrimmedString("Query parameter 'root'"),
  path: z.string().optional(),
});

const workspaceRootAndPathQuerySchema = z.object({
  root: nonEmptyTrimmedString("Query parameter 'root'"),
  path: nonEmptyTrimmedString("Query parameter 'path'"),
});

const workspaceFilePutBodySchema = z.object({
  path: nonEmptyTrimmedString("path"),
  content: z.string(),
});

const revertCheckpointParamsSchema = z.object({
  id: nonEmptyIdSchema("conversation ID"),
  checkpointId: nonEmptyIdSchema("checkpoint ID"),
});

const workspaceRawWildcardParamsSchema = z.object({
  id: nonEmptyIdSchema("conversation ID"),
  "*": nonEmptyTrimmedString("Asset path"),
});

export function registerConversationWorkspaceRoutes(app: FastifyInstance) {
  /** GET /api/conversations/:id/workspace/checkpoints: list recent workspace edit checkpoints. */
  app.get("/api/conversations/:id/workspace/checkpoints", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply);
    if (!params) return;
    const query = parseWithSchema(checkpointsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const { id } = params;
    const row = getConversation.get(id);
    if (!row) {
      return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
    }
    const relPath = typeof query.relPath === "string" ? query.relPath.trim() : undefined;
    const includeDiff = query.includeDiff === "1" || query.includeDiff === "true";
    return listWorkspaceCheckpoints(id, { relPath, includeDiff });
  });

  /** GET /api/conversations/:id/workspace/git-status: inspect git branch and dirty files in the effective workspace. */
  app.get("/api/conversations/:id/workspace/git-status", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;
    const row = getConversation.get(id);
    if (!row) {
      return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
    }
    const eff = resolveEffectiveWorkspace(id);
    if (!eff.path) {
      return { isGitRepo: false, branch: null, ahead: 0, behind: 0, files: [] };
    }
    return getWorkspaceGitStatus(eff.path);
  });

  /** GET /api/conversations/:id/workspace/git-diff: inspect uncommitted git diff in the effective workspace. */
  app.get("/api/conversations/:id/workspace/git-diff", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply);
    if (!params) return;
    const query = parseWithSchema(gitDiffQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const { id } = params;
    const row = getConversation.get(id);
    if (!row) {
      return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
    }
    const eff = resolveEffectiveWorkspace(id);
    if (!eff.path) {
      return { isGitRepo: false, diff: "", truncated: false };
    }
    const relPath = typeof query.path === "string" ? query.path.trim() : undefined;
    return getWorkspaceGitDiff(eff.path, relPath);
  });

  /** GET /api/workspace/git-status?path=...: inspect git status for an unsaved conversation workspace. */
  app.get("/api/workspace/git-status", async (req: FastifyRequest, reply: FastifyReply) => {
    const query = parseWithSchema(workspacePathQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    return getWorkspaceGitStatus(query.path);
  });

  /** GET /api/workspace/git-diff?root=...&path=...: inspect git diff for an unsaved conversation workspace. */
  app.get("/api/workspace/git-diff", async (req: FastifyRequest, reply: FastifyReply) => {
    const query = parseWithSchema(workspaceRootOptionalPathQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const relPath = typeof query.path === "string" ? query.path.trim() : undefined;
    return getWorkspaceGitDiff(query.root, relPath);
  });

  /** PUT /api/conversations/:id/workspace/file: save direct user edits to a workspace file from ArtifactPanel. */
  app.put("/api/conversations/:id/workspace/file", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply);
    if (!params) return;
    const body = parseWithSchema(workspaceFilePutBodySchema, req.body, reply);
    if (!body) return;

    const { id } = params;
    const { path: reqPath, content } = body;

    const row = getConversation.get(id);
    if (!row) {
      return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
    }
    const eff = resolveEffectiveWorkspace(id);
    if (!eff.path) {
      return reply.code(400).send({ error: { message: "No workspace is attached to this conversation." } });
    }
    if (!eff.writeEnabled) {
      return reply.code(403).send({
        error: { message: "Workspace is in Read-Only mode. Switch to Ask First or Read-Write to save edits." },
      });
    }
    try {
      const target = resolveWorkspacePath(eff.path, reqPath, { allowMissingLeaf: true });
      const existed = fs.existsSync(target.absPath);
      const previousContent = existed ? fs.readFileSync(target.absPath, "utf-8") : null;
      fs.mkdirSync(path.dirname(target.absPath), { recursive: true });
      fs.writeFileSync(target.absPath, content, "utf-8");

      const checkpointId = recordWorkspaceCheckpoint({
        conversationId: id,
        toolName: "manual_edit",
        workspaceRoot: target.realRoot,
        relPath: target.relPath,
        action: existed ? "edit" : "create",
        previousContent,
        newContent: content,
      });

      const artifactId = syncExistingWorkspaceFileArtifact({
        conversationId: id,
        relPath: target.relPath,
        absPath: target.absPath,
      });

      return {
        path: target.relPath,
        sizeBytes: Buffer.byteLength(content, "utf-8"),
        checkpointId,
        artifactId,
      };
    } catch (err: any) {
      const msg = err?.message || String(err);
      const code = msg.includes("Access denied") ? 403 : 400;
      return reply.code(code).send({ error: { message: msg } });
    }
  });

  /** POST /api/conversations/:id/workspace/checkpoints/:checkpointId/revert: revert a workspace edit checkpoint. */
  app.post(
    "/api/conversations/:id/workspace/checkpoints/:checkpointId/revert",
    async (req: FastifyRequest, reply: FastifyReply) => {
      const params = parseWithSchema(revertCheckpointParamsSchema, req.params, reply);
      if (!params) return;
      const { id, checkpointId } = params;
      const row = getConversation.get(id);
      if (!row) {
        return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
      }
      try {
        const reverted = revertWorkspaceCheckpoint(id, checkpointId);
        return reverted;
      } catch (err: any) {
        const msg = err?.message || String(err);
        const code = msg.includes("not found") ? 404 : 400;
        return reply.code(code).send({ error: { message: msg } });
      }
    },
  );

  /** GET /api/conversations/:id/workspace/files: list filtered relative file paths in the effective workspace. */
  app.get("/api/conversations/:id/workspace/files", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply);
    if (!params) return;
    const { id } = params;
    const row = getConversation.get(id);
    if (!row) {
      return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
    }

    const eff = resolveEffectiveWorkspace(id);
    if (!eff.path) {
      return {
        files: [],
        effectiveWorkspacePath: null,
        workspaceWriteEnabled: false,
        workspaceApprovalMode: eff.approvalMode,
        workspaceSource: null,
      };
    }

    try {
      const { entries } = listWorkspaceEntries(eff.path, {
        maxDepth: 8,
        maxEntries: 2000,
        includeDirs: false,
      });
      return {
        files: entries.filter((e) => e.type === "file").map((e) => e.path),
        effectiveWorkspacePath: eff.path,
        workspaceWriteEnabled: eff.writeEnabled,
        workspaceApprovalMode: eff.approvalMode,
        workspaceSource: eff.source,
      };
    } catch (err: any) {
      return reply.code(400).send({
        error: { message: err?.message || "Failed to list workspace files." },
      });
    }
  });

  /** GET /api/conversations/:id/workspace/file?path=...: read a file from the effective workspace for UI preview. */
  app.get("/api/conversations/:id/workspace/file", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(convIdParamSchema, req.params, reply);
    if (!params) return;
    const query = parseWithSchema(workspacePathQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const { id } = params;
    const reqPath = query.path;

    const row = getConversation.get(id);
    if (!row) {
      return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
    }

    const eff = resolveEffectiveWorkspace(id);
    if (!eff.path) {
      return reply.code(400).send({ error: { message: "No workspace is attached to this conversation." } });
    }

    try {
      const target = resolveWorkspacePath(eff.path, reqPath);
      const stat = fs.statSync(target.realPath);
      if (!stat.isFile()) {
        return reply.code(400).send({ error: { message: `'${target.relPath}' is not a regular file.` } });
      }

      const MAX_PREVIEW_BYTES = 512 * 1024;
      const truncated = stat.size > MAX_PREVIEW_BYTES;
      const fd = fs.openSync(target.realPath, "r");
      let buf: Buffer;
      try {
        const readLen = Math.min(stat.size, MAX_PREVIEW_BYTES);
        buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, 0);
      } finally {
        fs.closeSync(fd);
      }

      if (isLikelyBinaryBuffer(buf)) {
        return reply.code(400).send({ error: { message: `'${target.relPath}' is a binary file.` } });
      }

      return {
        path: target.relPath,
        content: buf.toString("utf-8"),
        sizeBytes: stat.size,
        language: inferLanguageFromPath(target.relPath),
        truncated,
      };
    } catch (err: any) {
      const msg = err?.message || String(err);
      const code = msg.includes("does not exist") ? 404 : msg.includes("Access denied") ? 403 : 400;
      return reply.code(code).send({ error: { message: msg } });
    }
  });

  /** GET /api/conversations/:id/workspace/raw/*: serve raw workspace assets (CSS/JS/images/fonts) for ArtifactPanel HTML preview. */
  app.get("/api/conversations/:id/workspace/raw/*", async (req: FastifyRequest, reply: FastifyReply) => {
    const params = parseWithSchema(workspaceRawWildcardParamsSchema, req.params, reply);
    if (!params) return;
    const id = params.id;
    const wildcardPath = params["*"];

    const row = getConversation.get(id);
    if (!row) {
      return reply.code(404).send({ error: { message: `Conversation "${id}" not found.` } });
    }

    const eff = resolveEffectiveWorkspace(id);
    if (!eff.path) {
      return reply.code(400).send({ error: { message: "No workspace is attached to this conversation." } });
    }

    try {
      const target = resolveWorkspacePath(eff.path, wildcardPath);
      const stat = fs.statSync(target.realPath);
      if (!stat.isFile()) {
        return reply.code(404).send({ error: { message: `'${target.relPath}' is not a regular file.` } });
      }
      if (stat.size > 200 * 1024 * 1024) {
        return reply.code(413).send({ error: { message: "Asset too large." } });
      }

      const ext = path.extname(target.realPath).toLowerCase();
      const media = detectMediaFileInfo(target.realPath);
      const mimeMap: Record<string, string> = {
        ".html": "text/html; charset=utf-8",
        ".htm": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".mjs": "application/javascript; charset=utf-8",
        ".cjs": "application/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml",
        ".woff2": "font/woff2",
        ".woff": "font/woff",
        ".ttf": "font/ttf",
        ".otf": "font/otf",
        ".txt": "text/plain; charset=utf-8",
      };
      const contentType = media?.mimeType || mimeMap[ext] || "application/octet-stream";
      return streamFileWithRange(req, reply, target.realPath, contentType, target.relPath);
    } catch (err: any) {
      const msg = err?.message || String(err);
      const code = msg.includes("does not exist") ? 404 : msg.includes("Access denied") ? 403 : 400;
      return reply.code(code).send({ error: { message: msg } });
    }
  });

  /** GET /api/workspace/files?path=...: validate and list files for a workspace directory (used for unsaved chats). */
  app.get("/api/workspace/files", async (req: FastifyRequest, reply: FastifyReply) => {
    const query = parseWithSchema(workspacePathQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const rawPath = query.path;

    const check = validateWorkspaceDirectory(rawPath);
    if (!check.ok) {
      return reply.code(400).send({ error: { message: check.error } });
    }
    try {
      const { entries } = listWorkspaceEntries(check.realPath, {
        maxDepth: 8,
        maxEntries: 2000,
        includeDirs: false,
      });
      return {
        files: entries.filter((e) => e.type === "file").map((e) => e.path),
        effectiveWorkspacePath: check.realPath,
        workspaceWriteEnabled: false,
        workspaceSource: "conversation" as const,
      };
    } catch (err: any) {
      return reply.code(400).send({
        error: { message: err?.message || "Failed to list workspace files." },
      });
    }
  });

  /** GET /api/workspace/file?root=...&path=...: read a file from a workspace directory for preview (used for unsaved chats). */
  app.get("/api/workspace/file", async (req: FastifyRequest, reply: FastifyReply) => {
    const query = parseWithSchema(workspaceRootAndPathQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const rawRoot = query.root;
    const reqPath = query.path;

    const check = validateWorkspaceDirectory(rawRoot);
    if (!check.ok) {
      return reply.code(400).send({ error: { message: check.error } });
    }
    try {
      const target = resolveWorkspacePath(check.realPath, reqPath);
      const stat = fs.statSync(target.realPath);
      if (!stat.isFile()) {
        return reply.code(400).send({ error: { message: `'${target.relPath}' is not a regular file.` } });
      }

      const MAX_PREVIEW_BYTES = 512 * 1024;
      const truncated = stat.size > MAX_PREVIEW_BYTES;
      const fd = fs.openSync(target.realPath, "r");
      let buf: Buffer;
      try {
        const readLen = Math.min(stat.size, MAX_PREVIEW_BYTES);
        buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, 0);
      } finally {
        fs.closeSync(fd);
      }

      if (isLikelyBinaryBuffer(buf)) {
        return reply.code(400).send({ error: { message: `'${target.relPath}' is a binary file.` } });
      }

      return {
        path: target.relPath,
        content: buf.toString("utf-8"),
        sizeBytes: stat.size,
        language: inferLanguageFromPath(target.relPath),
        truncated,
      };
    } catch (err: any) {
      const msg = err?.message || String(err);
      const code = msg.includes("does not exist") ? 404 : msg.includes("Access denied") ? 403 : 400;
      return reply.code(code).send({ error: { message: msg } });
    }
  });

  /** GET /api/workspace/raw?root=...&path=...: stream raw media file from a workspace directory (used for unsaved chats). */
  app.get("/api/workspace/raw", async (req: FastifyRequest, reply: FastifyReply) => {
    const query = parseWithSchema(workspaceRootAndPathQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const rawRoot = query.root;
    const reqPath = query.path;

    const check = validateWorkspaceDirectory(rawRoot);
    if (!check.ok) {
      return reply.code(400).send({ error: { message: check.error } });
    }
    try {
      const target = resolveWorkspacePath(check.realPath, reqPath);
      const stat = fs.statSync(target.realPath);
      if (!stat.isFile()) {
        return reply.code(404).send({ error: { message: `'${target.relPath}' is not a regular file.` } });
      }
      if (stat.size > 200 * 1024 * 1024) {
        return reply.code(413).send({ error: { message: "Asset too large." } });
      }
      const media = detectMediaFileInfo(target.realPath);
      const contentType = media?.mimeType || "application/octet-stream";
      return streamFileWithRange(req, reply, target.realPath, contentType, target.relPath);
    } catch (err: any) {
      const msg = err?.message || String(err);
      const code = msg.includes("does not exist") ? 404 : msg.includes("Access denied") ? 403 : 400;
      return reply.code(code).send({ error: { message: msg } });
    }
  });
}

import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import db, { DATA_DIR } from "../db.js";
import type { AttachmentOut, AttachmentRow } from "../types.js";
import {
  extractDocumentTextAsync,
  isCodeOrTextFilename,
} from "../services/documentExtractor.js";
import { createUploadViewToken } from "../services/uploadTokens.js";
import {
  assertSafeId,
  isContainedPath,
  isSafeId,
  resolveContainedPath,
} from "../utils/pathSafety.js";
import { parseWithSchema, safeIdParamSchema, z } from "../utils/validation.js";

const uploadQuerySchema = z
  .object({
    purpose: z.enum(["attachment", "avatar", "icon"]).optional().default("attachment"),
    conversationId: z.string().optional(),
  })
  .superRefine((val, ctx) => {
    if (
      val.purpose === "attachment" &&
      val.conversationId !== undefined &&
      val.conversationId !== "" &&
      !isSafeId(val.conversationId)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["conversationId"],
        message: "Invalid conversationId",
      });
    }
  });

const attachmentIdParamSchema = safeIdParamSchema("attachment ID");

const uploadDownloadQuerySchema = z.looseObject({
  download: z.string().optional(),
  token: z.string().optional(),
});

export const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

function rowToOut(row: AttachmentRow): AttachmentOut {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    originalName: row.original_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
    purpose: row.purpose ?? "attachment",
  };
}

function resolveMimeType(filename: string, rawMime: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".docx")) {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  if (lower.endsWith(".doc")) {
    return "application/msword";
  }
  if (lower.endsWith(".svg")) {
    return "image/svg+xml";
  }
  if (isCodeOrTextFilename(lower)) {
    return "text/plain";
  }
  return rawMime || "application/octet-stream";
}

/**
 * Moves any staged attachments into `uploads/<conversationId>/` on disk
 * and links them to the given `conversationId` and `messageId` in SQLite.
 */
export function assignAttachmentsToConversation(
  attachmentIds: string[],
  conversationId: string,
  messageId: string
): void {
  if (!Array.isArray(attachmentIds) || attachmentIds.length === 0) return;

  assertSafeId(conversationId, "conversationId");
  const targetDir = resolveContainedPath(UPLOADS_DIR, conversationId);
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  const selectStmt = db.prepare<[string], AttachmentRow>("SELECT * FROM attachments WHERE id = ?");
  const updateStmt = db.prepare(
    "UPDATE attachments SET message_id = ?, conversation_id = ?, disk_path = ? WHERE id = ?"
  );

  for (const id of attachmentIds) {
    if (!isSafeId(id)) continue;
    const row = selectStmt.get(id);
    if (!row) continue;
    if (!isContainedPath(UPLOADS_DIR, row.disk_path)) continue;

    let nextDiskPath = row.disk_path;
    const currentDir = path.dirname(row.disk_path);

    // Move physical file out of staging directory into the conversation's folder
    if (
      fs.existsSync(row.disk_path) &&
      path.resolve(currentDir) !== path.resolve(targetDir) &&
      path.basename(currentDir) === "staging"
    ) {
      const destPath = resolveContainedPath(targetDir, path.basename(row.disk_path));
      try {
        fs.renameSync(row.disk_path, destPath);
        nextDiskPath = destPath;
      } catch {
        try {
          fs.copyFileSync(row.disk_path, destPath);
          fs.unlinkSync(row.disk_path);
          nextDiskPath = destPath;
        } catch {
          // Keep original path if move failed
        }
      }
    }

    updateStmt.run(messageId, conversationId, nextDiskPath, id);
  }
}

/**
 * Deletes all physical files and DB attachment records belonging to a conversation,
 * including any files that remained in `uploads/staging/`.
 */
export function removeConversationUploads(convId: string): void {
  assertSafeId(convId, "conversationId");
  const convDir = resolveContainedPath(UPLOADS_DIR, convId);

  try {
    const rows = db
      .prepare<[string], AttachmentRow>("SELECT * FROM attachments WHERE conversation_id = ?")
      .all(convId);

    for (const row of rows) {
      if (row.disk_path && isContainedPath(UPLOADS_DIR, row.disk_path) && fs.existsSync(row.disk_path)) {
        const sharedCount =
          (
            db
              .prepare<[string, string], { cnt: number }>(
                "SELECT COUNT(*) as cnt FROM attachments WHERE disk_path = ? AND conversation_id IS NOT ?"
              )
              .get(row.disk_path, convId)?.cnt ?? 0
          );
        if (sharedCount === 0) {
          try {
            fs.unlinkSync(row.disk_path);
          } catch { }
        }
      }
    }
  } catch { }

  try {
    const survivingInsideConvDir = db
      .prepare<[string], { disk_path: string }>(
        "SELECT disk_path FROM attachments WHERE conversation_id IS NOT ?"
      )
      .all(convId)
      .some((other) => other.disk_path && isContainedPath(convDir, other.disk_path));

    if (!survivingInsideConvDir && fs.existsSync(convDir)) {
      fs.rmSync(convDir, { recursive: true, force: true });
    } else if (survivingInsideConvDir) {
      const artifactsDir = resolveContainedPath(convDir, "artifacts");
      if (fs.existsSync(artifactsDir)) {
        fs.rmSync(artifactsDir, { recursive: true, force: true });
      }
    }
  } catch { }

  try {
    db.prepare("DELETE FROM attachments WHERE conversation_id = ?").run(convId);
  } catch { }
}

export async function uploadsRoutes(app: FastifyInstance) {
  // Upload a new file
  app.post("/api/uploads", async (req, reply) => {
    const query = parseWithSchema(uploadQuerySchema, req.query ?? {}, reply, {
      flatError: true,
    });
    if (!query) return;

    const purpose = query.purpose;
    const conversationId =
      purpose === "attachment" && query.conversationId ? query.conversationId : null;

      const data = await req.file();
      if (!data) {
        return reply.status(400).send({ error: "No file uploaded" });
      }

      const subDir =
        purpose === "avatar" || purpose === "icon"
          ? "avatars"
          : conversationId
            ? conversationId
            : "staging";
      const targetDir = resolveContainedPath(UPLOADS_DIR, subDir);
      const targetDirExisted = fs.existsSync(targetDir);
      if (!targetDirExisted) {
        fs.mkdirSync(targetDir, { recursive: true });
      }

      const fileId = crypto.randomUUID();
      const rawExt = path.extname(path.basename(data.filename || "")) || "";
      const ext = /^[.a-zA-Z0-9_-]{0,16}$/.test(rawExt) ? rawExt : "";
      const diskFilename = `${fileId}${ext}`;
      const diskPath = resolveContainedPath(targetDir, diskFilename);

      try {
        const writeStream = fs.createWriteStream(diskPath);
        await pipeline(data.file, writeStream);

        const stat = fs.statSync(diskPath);
        const now = Date.now();

        db.prepare(`
          INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          fileId,
          conversationId,
          null,
          data.filename,
          resolveMimeType(data.filename, data.mimetype),
          diskPath,
          stat.size,
          now,
          purpose
        );
      } catch (err) {
        try {
          if (fs.existsSync(diskPath)) {
            fs.unlinkSync(diskPath);
          }
          if (
            !targetDirExisted &&
            fs.existsSync(targetDir) &&
            fs.readdirSync(targetDir).length === 0 &&
            subDir !== "staging" &&
            subDir !== "avatars"
          ) {
            fs.rmdirSync(targetDir);
          }
        } catch { }
        throw err;
      }

      const row = db.prepare(`SELECT * FROM attachments WHERE id = ?`).get(fileId) as AttachmentRow;
      return rowToOut(row);
    }
  );

  // Extract text preview for an uploaded attachment (supports PDF, DOCX, code, text)
  app.get("/api/uploads/:id/text", async (req, reply) => {
    const params = parseWithSchema(attachmentIdParamSchema, req.params, reply, {
      flatError: true,
    });
    if (!params) return;
    const { id } = params;

    const row = db.prepare(`SELECT * FROM attachments WHERE id = ?`).get(id) as AttachmentRow | undefined;
    if (!row) {
      return reply.status(404).send({ error: "Attachment not found" });
    }
    if (!isContainedPath(UPLOADS_DIR, row.disk_path)) {
      return reply.status(403).send({ error: "Invalid attachment path" });
    }
    if (!fs.existsSync(row.disk_path)) {
      return reply.status(404).send({ error: "File missing on disk" });
    }

    const extracted = await extractDocumentTextAsync(row.disk_path, row.original_name, row.mime_type);
    return reply.send(extracted);
  });

  // Generate a temporary view token to open raw file in external browser
  app.post("/api/uploads/:id/view-token", async (req, reply) => {
    const params = parseWithSchema(attachmentIdParamSchema, req.params, reply, {
      flatError: true,
    });
    if (!params) return;
    const { id } = params;

    const row = db.prepare(`SELECT * FROM attachments WHERE id = ?`).get(id) as AttachmentRow | undefined;
    if (!row) {
      return reply.status(404).send({ error: "Attachment not found" });
    }
    if (!isContainedPath(UPLOADS_DIR, row.disk_path)) {
      return reply.status(403).send({ error: "Invalid attachment path" });
    }
    if (!fs.existsSync(row.disk_path)) {
      return reply.status(404).send({ error: "File missing on disk" });
    }

    const token = createUploadViewToken(id);
    return reply.send({
      token,
      url: `/api/uploads/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`,
    });
  });

  // Serve a file
  app.get("/api/uploads/:id", async (req, reply) => {
    const params = parseWithSchema(attachmentIdParamSchema, req.params, reply, {
      flatError: true,
    });
    if (!params) return;
    const query = parseWithSchema(uploadDownloadQuerySchema, req.query ?? {}, reply, {
      flatError: true,
    });
    if (!query) return;
    const { id } = params;
    const forceDownload = query.download === "1" || query.download === "true";
      const row = db.prepare(`SELECT * FROM attachments WHERE id = ?`).get(id) as AttachmentRow | undefined;
      if (!row) {
        return reply.status(404).send({ error: "Attachment not found" });
      }
      if (!isContainedPath(UPLOADS_DIR, row.disk_path)) {
        return reply.status(403).send({ error: "Invalid attachment path" });
      }

      if (!fs.existsSync(row.disk_path)) {
        return reply.status(404).send({ error: "File missing on disk" });
      }

      const encodedName = encodeURIComponent(row.original_name);
      const safeAsciiName = row.original_name.replace(/["\\\r\n]/g, "_");
      const dispositionType = forceDownload ? "attachment" : "inline";

      reply.header("X-Content-Type-Options", "nosniff");

      const isMedia =
        row.mime_type.startsWith("image/") ||
        row.mime_type.startsWith("audio/") ||
        row.mime_type.startsWith("video/");
      const isPdf =
        row.mime_type === "application/pdf" || row.original_name.toLowerCase().endsWith(".pdf");
      const isTextOrCode =
        row.mime_type.startsWith("text/") || isCodeOrTextFilename(row.original_name);

      if (isMedia) {
        reply.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
        reply.header("Content-Type", row.mime_type);
        if (forceDownload) {
          reply.header(
            "Content-Disposition",
            `attachment; filename="${safeAsciiName}"; filename*=UTF-8''${encodedName}`
          );
        }
      } else if (isPdf) {
        reply.header(
          "Content-Security-Policy",
          "default-src 'none'; object-src 'self'; style-src 'unsafe-inline'"
        );
        reply.header("Content-Type", "application/pdf");
        reply.header(
          "Content-Disposition",
          `${dispositionType}; filename="${safeAsciiName}"; filename*=UTF-8''${encodedName}`
        );
      } else if (isTextOrCode && !forceDownload) {
        reply.header("Content-Security-Policy", "default-src 'none'");
        reply.header("Content-Type", "text/plain; charset=utf-8");
        reply.header(
          "Content-Disposition",
          `inline; filename="${safeAsciiName}"; filename*=UTF-8''${encodedName}`
        );
      } else {
        reply.header("Content-Security-Policy", "default-src 'none'");
        reply.header("Content-Type", row.mime_type || "application/octet-stream");
        reply.header(
          "Content-Disposition",
          `attachment; filename="${safeAsciiName}"; filename*=UTF-8''${encodedName}`
        );
      }

      reply.header("Content-Length", row.size_bytes);

      const readStream = fs.createReadStream(row.disk_path);
      return reply.send(readStream);
    }
  );

  // Delete an upload
  app.delete("/api/uploads/:id", async (req, reply) => {
    const params = parseWithSchema(attachmentIdParamSchema, req.params, reply, {
      flatError: true,
    });
    if (!params) return;
    const { id } = params;
    const row = db.prepare(`SELECT * FROM attachments WHERE id = ?`).get(id) as AttachmentRow | undefined;
    if (!row) {
      return reply.status(200).send({ success: true }); // idempotent
    }

    // Only unlink physical file if no other attachment row shares the same disk_path (e.g. from branching)
    const sharedCount =
      db
        .prepare<[string, string], { cnt: number }>(
          "SELECT COUNT(*) as cnt FROM attachments WHERE disk_path = ? AND id != ?"
        )
        .get(row.disk_path, id)?.cnt ?? 0;

    if (
      sharedCount === 0 &&
      row.disk_path &&
      isContainedPath(UPLOADS_DIR, row.disk_path) &&
      fs.existsSync(row.disk_path)
    ) {
      try {
        fs.unlinkSync(row.disk_path);
      } catch (err) {
        app.log.warn(err, `Failed to delete file ${row.disk_path}:`);
      }
    }

    // Attempt to delete parent dir if empty
    const dir = row.disk_path ? path.dirname(row.disk_path) : "";
    try {
      if (
        dir &&
        isContainedPath(UPLOADS_DIR, dir) &&
        fs.existsSync(dir) &&
        fs.readdirSync(dir).length === 0 &&
        path.resolve(dir) !== path.resolve(UPLOADS_DIR) &&
        path.basename(dir) !== "staging" &&
        path.basename(dir) !== "avatars"
      ) {
        fs.rmdirSync(dir);
      }
    } catch {
      // ignore
    }

    // Delete DB row
    db.prepare(`DELETE FROM attachments WHERE id = ?`).run(id);

    return reply.status(200).send({ success: true });
  });

  // Cleanup job (runs periodically)
  const runCleanup = () => runAttachmentCleanup(app.log);

  const initialCleanupTimer = setTimeout(runCleanup, 1000);
  initialCleanupTimer.unref?.();
  const cleanupInterval = setInterval(runCleanup, 3600 * 1000);
  cleanupInterval.unref?.();

  app.addHook("onClose", async () => {
    clearTimeout(initialCleanupTimer);
    clearInterval(cleanupInterval);
  });
}

/**
 * Deletes uncommitted attachment rows older than 24 hours (including unreferenced icons and avatars),
 * unlinking physical files only when no remaining attachment row references the same disk_path.
 */
export function runAttachmentCleanup(
  log?: { info: (msg: string) => void; error: (err: unknown, msg: string) => void }
): number {
  try {
    const cutoff = Date.now() - 24 * 3600 * 1000;
    const referencedIds = new Set<string>();
    const iconRows = db
      .prepare("SELECT icon FROM model_settings WHERE icon IS NOT NULL")
      .all() as Array<{ icon: string }>;
    for (const r of iconRows) {
      if (r.icon && r.icon.startsWith("/api/uploads/")) {
        const raw = r.icon.slice("/api/uploads/".length).split(/[?#]/)[0];
        try {
          referencedIds.add(decodeURIComponent(raw));
        } catch {
          referencedIds.add(raw);
        }
      }
    }
    const avatarRows = db
      .prepare("SELECT user_avatar FROM global_settings WHERE user_avatar IS NOT NULL")
      .all() as Array<{ user_avatar: string }>;
    for (const r of avatarRows) {
      if (r.user_avatar && r.user_avatar.startsWith("/api/uploads/")) {
        const raw = r.user_avatar.slice("/api/uploads/".length).split(/[?#]/)[0];
        try {
          referencedIds.add(decodeURIComponent(raw));
        } catch {
          referencedIds.add(raw);
        }
      }
    }

    const candidates = db.prepare(`
      SELECT * FROM attachments
      WHERE message_id IS NULL
        AND created_at < ?
    `).all(cutoff) as AttachmentRow[];
    const orphans = candidates.filter((row) => !referencedIds.has(row.id));

    for (const row of orphans) {
      db.prepare(`DELETE FROM attachments WHERE id = ?`).run(row.id);
      const remainingCount = row.disk_path
        ? db
            .prepare<[string], { cnt: number }>(
              "SELECT COUNT(*) as cnt FROM attachments WHERE disk_path = ?"
            )
            .get(row.disk_path)?.cnt ?? 0
        : 0;
      if (
        remainingCount === 0 &&
        row.disk_path &&
        isContainedPath(UPLOADS_DIR, row.disk_path) &&
        fs.existsSync(row.disk_path)
      ) {
        try {
          fs.unlinkSync(row.disk_path);
        } catch { }
      }
      const dir = row.disk_path ? path.dirname(row.disk_path) : "";
      try {
        if (
          dir &&
          isContainedPath(UPLOADS_DIR, dir) &&
          fs.existsSync(dir) &&
          fs.readdirSync(dir).length === 0 &&
          path.resolve(dir) !== path.resolve(UPLOADS_DIR) &&
          path.basename(dir) !== "staging" &&
          path.basename(dir) !== "avatars"
        ) {
          fs.rmdirSync(dir);
        }
      } catch { }
    }
    if (orphans.length > 0) {
      log?.info(`Cleaned up ${orphans.length} orphaned attachments`);
    }
    return orphans.length;
  } catch (err) {
    log?.error(err, "Failed to run attachment cleanup job");
    return 0;
  }
}

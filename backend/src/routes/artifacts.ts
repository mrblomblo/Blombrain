import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import db, { DATA_DIR } from "../db.js";
import type { ArtifactRow, ArtifactOut } from "../types.js";
import {
  recordWorkspaceCheckpoint,
  resolveEffectiveWorkspace,
  resolveWorkspacePath,
  validateWorkspaceDirectory,
} from "../services/builtinTools/tools/workspaceUtils.js";
import { resolveSandboxedPath } from "../services/builtinTools/tools/artifactUtils.js";
import { createPreviewToken, verifyPreviewToken } from "../services/previewTokens.js";
import { detectMediaFileInfo, streamFileWithRange } from "../utils/mediaTypes.js";

const PREVIEW_MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".jsx": "application/javascript; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".tsx": "text/typescript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".wasm": "application/wasm",
  ".xml": "application/xml; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function rowToOut(row: ArtifactRow): ArtifactOut {
  const media = detectMediaFileInfo(row.filename);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    filename: row.filename,
    language: row.language,
    title: row.title,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    mediaKind: media?.kind ?? null,
    mimeType: media?.mimeType ?? null,
  };
}

export async function artifactsRoutes(app: FastifyInstance) {
  // POST /api/artifacts/preview-token -- issue a short-lived, read-only token so sandboxed
  // HTML/SVG previews can load sibling CSS/JS/image/JSON files from workspace or conversation artifacts.
  app.post<{ Body: { conversationId?: string; workspacePath?: string } }>(
    "/api/artifacts/preview-token",
    async (req, reply) => {
      const convId =
        typeof req.body?.conversationId === "string" && req.body.conversationId.trim()
          ? req.body.conversationId.trim()
          : undefined;
      const rawWsPath =
        typeof req.body?.workspacePath === "string" && req.body.workspacePath.trim()
          ? req.body.workspacePath.trim()
          : undefined;

      let workspaceRoot: string | undefined;
      if (convId) {
        const eff = resolveEffectiveWorkspace(convId);
        if (eff.path) {
          const check = validateWorkspaceDirectory(eff.path);
          if (check.ok) workspaceRoot = check.realPath;
        }
      }
      if (!workspaceRoot && rawWsPath) {
        const check = validateWorkspaceDirectory(rawWsPath);
        if (!check.ok) {
          return reply.status(400).send({ error: check.error });
        }
        workspaceRoot = check.realPath;
      }

      if (!convId && !workspaceRoot) {
        return reply.status(400).send({ error: "conversationId or workspacePath is required" });
      }

      const token = createPreviewToken({ conversationId: convId, workspaceRoot });
      return reply.send({ token, basePath: `/api/preview/${token}/` });
    }
  );

  function resolvePreviewAssetPath(
    tokenPayload: { conversationId?: string; workspaceRoot?: string },
    cleanRelPath: string
  ): string | null {
    let resolvedDiskPath: string | null = null;

    // 1. Try attached workspace (if token has workspaceRoot or conversation has an active workspace)
    let workspaceRoot = tokenPayload.workspaceRoot;
    if (!workspaceRoot && tokenPayload.conversationId) {
      const eff = resolveEffectiveWorkspace(tokenPayload.conversationId);
      if (eff.path) workspaceRoot = eff.path;
    }

    if (workspaceRoot) {
      try {
        const target = resolveWorkspacePath(workspaceRoot, cleanRelPath);
        if (fs.existsSync(target.realPath) && fs.statSync(target.realPath).isFile()) {
          resolvedDiskPath = target.realPath;
        }
      } catch {
        // Not found or blocked in workspace; fall through to conversation artifacts if applicable
      }
    }

    // 2. Try conversation sandbox artifacts directory and artifacts DB table
    if (!resolvedDiskPath && tokenPayload.conversationId) {
      const convArtifactsDir = resolveSandboxedPath(
        path.join(DATA_DIR, "uploads"),
        tokenPayload.conversationId,
        "artifacts"
      );
      try {
        const candidate = resolveSandboxedPath(convArtifactsDir, cleanRelPath);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          resolvedDiskPath = candidate;
        }
      } catch {
        // Ignore traversal / missing
      }

      if (!resolvedDiskPath) {
        const row = db
          .prepare<[string, string], Pick<ArtifactRow, "disk_path">>(
            "SELECT disk_path FROM artifacts WHERE conversation_id = ? AND filename = ?"
          )
          .get(tokenPayload.conversationId, cleanRelPath);
        if (row && fs.existsSync(row.disk_path) && fs.statSync(row.disk_path).isFile()) {
          const absDisk = path.resolve(row.disk_path);
          const uploadsRoot = path.resolve(DATA_DIR, "uploads", tokenPayload.conversationId) + path.sep;
          if (absDisk.startsWith(uploadsRoot)) {
            resolvedDiskPath = absDisk;
          } else if (workspaceRoot) {
            try {
              const wsCheck = resolveWorkspacePath(workspaceRoot, cleanRelPath);
              if (path.resolve(wsCheck.realPath) === absDisk) {
                resolvedDiskPath = absDisk;
              }
            } catch {
              // Ignore if outside active workspace or sensitive
            }
          }
        }
      }
    }

    return resolvedDiskPath;
  }

  const VALID_HOST_HEADER_REGEX =
    /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?::\d{1,5})?$|^\[[0-9a-fA-F:]+\](?::\d{1,5})?$/;

  const NETWORK_ON_CSP =
    "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; script-src * 'unsafe-inline' 'unsafe-eval' data: blob:; style-src * 'unsafe-inline' data: blob:; img-src * data: blob:; font-src * data: blob:; media-src * data: blob:; connect-src * data: blob:; base-uri *; form-action 'none';";

  const NETWORK_OFF_FAIL_CLOSED_CSP =
    "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none';";

  function buildRenderedPreviewDocument(opts: {
    rawCode: string;
    relPath: string;
    token: string;
    networkAccess: boolean;
    bgColor?: string;
    fgColor?: string;
  }): string {
    const { rawCode, relPath, token, networkAccess } = opts;
    const isSvg = path.extname(relPath).toLowerCase() === ".svg";
    const lastSlash = relPath.lastIndexOf("/");
    const dirPrefix =
      lastSlash >= 0
        ? `${relPath
            .slice(0, lastSlash)
            .split("/")
            .map((seg) => encodeURIComponent(seg))
            .join("/")}/`
        : "";
    const tokenRootPath = `/api/preview/${encodeURIComponent(token)}/`;
    const baseHref = `${tokenRootPath}${dirPrefix}`;

    // Rewrite root-relative asset references (e.g. href="/styles.css", src="/script.js")
    // so they resolve inside this scoped preview root instead of hitting the app's root.
    const rewrittenCode = isSvg
      ? rawCode
      : rawCode.replace(
          /(\b(?:href|src|poster)\s*=\s*)(["'])\/(?!\/)/gi,
          `$1$2${tokenRootPath}`
        );

    const CSP_META = networkAccess
      ? `<meta http-equiv="Content-Security-Policy" content="${NETWORK_ON_CSP}">`
      : `<meta http-equiv="Content-Security-Policy" content="${NETWORK_OFF_FAIL_CLOSED_CSP}">`;

    // Tighten CSP to ONLY this preview token's origin/path when networkAccess is off.
    // Note: in <meta> CSP, relative path prefixes require a scheme+host or `'self'` --
    // wait: inside sandbox="allow-scripts allow-forms" (opaque null origin), `'self'` does
    // NOT match the server origin, so we use the request's exact host when building CSP below.
    const INTERCEPTOR_SCRIPT = `<script>
document.addEventListener('click', function(e) {
  const a = e.target.closest('a');
  if (!a) return;
  const href = a.getAttribute('href');
  if (!href) return;
  e.preventDefault();
  if (href.startsWith('#')) {
    const id = href.substring(1);
    if (!id) return;
    const target = document.getElementById(id) || document.getElementsByName(id)[0];
    if (target) {
      target.scrollIntoView({ behavior: 'smooth' });
    }
  }
});
document.addEventListener('submit', function(e) {
  e.preventDefault();
});
</script>`;
    const BASE_TAG = `<base href="${baseHref}">`;
    const HEAD_INJECTIONS = `${BASE_TAG}\n${CSP_META}\n${INTERCEPTOR_SCRIPT}`;

    if (isSvg) {
      const safeBg = /^#[0-9a-fA-F]{3,8}$|^rgba?\([\d\s.,%]+\)$/.test(opts.bgColor || "")
        ? opts.bgColor!
        : "#161210";
      const safeFg = /^#[0-9a-fA-F]{3,8}$|^rgba?\([\d\s.,%]+\)$/.test(opts.fgColor || "")
        ? opts.fgColor!
        : "#ede0d0";
      return `<!DOCTYPE html><html><head><meta charset="utf-8"/>${HEAD_INJECTIONS}<style>body{margin:0;padding:24px;display:flex;align-items:center;justify-content:center;min-height:100vh;background-color:${safeBg};color:${safeFg};box-sizing:border-box;}svg{max-width:100%;height:auto;}</style></head><body>${rewrittenCode}</body></html>`;
    }

    if (/<head[^>]*>/i.test(rewrittenCode)) {
      return rewrittenCode.replace(/(<head[^>]*>)/i, `$1\n${HEAD_INJECTIONS}\n`);
    }
    if (/<html[^>]*>/i.test(rewrittenCode)) {
      return rewrittenCode.replace(/(<html[^>]*>)/i, `$1\n<head>\n${HEAD_INJECTIONS}\n</head>\n`);
    }
    if (/<!doctype[^>]*>/i.test(rewrittenCode)) {
      return rewrittenCode.replace(/(<!doctype[^>]*>)/i, `$1\n<head>\n${HEAD_INJECTIONS}\n</head>\n`);
    }
    return `<!DOCTYPE html>\n<html>\n<head>\n${HEAD_INJECTIONS}\n</head>\n<body>\n${rewrittenCode}\n</body>\n</html>`;
  }

  // GET /api/preview/:token/* -- serve rendered HTML/SVG documents (`__render__/<relPath>`)
  // and sibling workspace/conversation assets (`<relPath>`) for sandboxed iframe previews.
  app.get<{
    Params: { token: string; "*": string };
    Querystring: { network?: string; bg?: string; fg?: string };
  }>("/api/preview/:token/*", async (req, reply) => {
    const tokenPayload = verifyPreviewToken(req.params.token);
    if (!tokenPayload) {
      return reply.status(401).send({ error: "Invalid or expired preview token" });
    }

    const rawWildcard = typeof req.params["*"] === "string" ? req.params["*"] : "";
    let decodedWildcard = rawWildcard;
    try {
      decodedWildcard = decodeURIComponent(rawWildcard);
    } catch {
      // Use raw wildcard if malformed percent-encoding
    }
    const normalizedWildcard = decodedWildcard.replace(/^\/+/, "").trim();
    if (!normalizedWildcard) {
      return reply.status(400).send({ error: "Asset path is required" });
    }

    const isRenderRequest = normalizedWildcard.startsWith("__render__/");
    const cleanRelPath = isRenderRequest
      ? normalizedWildcard.slice("__render__/".length).replace(/^\/+/, "").trim()
      : normalizedWildcard;
    if (!cleanRelPath) {
      return reply.status(400).send({ error: "Preview path is required" });
    }

    const resolvedDiskPath = resolvePreviewAssetPath(tokenPayload, cleanRelPath);
    if (!resolvedDiskPath) {
      return reply.status(404).send({
        error: isRenderRequest
          ? `Preview file '${cleanRelPath}' not found`
          : `Preview asset '${cleanRelPath}' not found`,
      });
    }

    const stat = fs.statSync(resolvedDiskPath);
    if (stat.size > 15 * 1024 * 1024) {
      return reply.status(413).send({
        error: isRenderRequest ? "Preview file too large" : "Preview asset too large",
      });
    }

    if (isRenderRequest) {
      const rawHostHeader = req.headers.host;
      let validHost = "";
      if (typeof rawHostHeader === "string" && rawHostHeader.length > 0) {
        const trimmedHost = rawHostHeader.trim();
        if (!VALID_HOST_HEADER_REGEX.test(trimmedHost)) {
          return reply.status(400).send({ error: "Invalid Host header" });
        }
        validHost = trimmedHost;
      }

      const rawCode = fs.readFileSync(resolvedDiskPath, "utf-8");
      const networkAccess = req.query.network === "1" || req.query.network === "true";
      const proto = req.protocol === "https" ? "https" : "http";
      const previewOriginPrefix = validHost
        ? `${proto}://${validHost}/api/preview/${encodeURIComponent(req.params.token)}/`
        : "";

      let htmlDoc = buildRenderedPreviewDocument({
        rawCode,
        relPath: cleanRelPath,
        token: req.params.token,
        networkAccess,
        bgColor: req.query.bg,
        fgColor: req.query.fg,
      });

      let httpPolicy = networkAccess ? NETWORK_ON_CSP : NETWORK_OFF_FAIL_CLOSED_CSP;

      // When networkAccess is OFF and host is known, lock CSP strictly to this preview token's prefix
      if (!networkAccess && previewOriginPrefix) {
        const strictCsp = `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${previewOriginPrefix}; style-src 'unsafe-inline' ${previewOriginPrefix}; img-src data: blob: ${previewOriginPrefix}; font-src data: blob: ${previewOriginPrefix}; media-src data: blob: ${previewOriginPrefix}; connect-src ${previewOriginPrefix}; base-uri ${proto}://${validHost}; form-action 'none';`;
        htmlDoc = htmlDoc.replace(
          /<meta http-equiv="Content-Security-Policy" content="[^"]*">/,
          `<meta http-equiv="Content-Security-Policy" content="${strictCsp}">`
        );
        httpPolicy = strictCsp;
      }

      reply.header("Content-Security-Policy", `sandbox allow-scripts allow-forms; ${httpPolicy}`);
      reply.header("X-Content-Type-Options", "nosniff");

      return reply
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Cache-Control", "no-store")
        .send(htmlDoc);
    }

    const ext = path.extname(resolvedDiskPath).toLowerCase();
    const contentType = PREVIEW_MIME_MAP[ext] || "application/octet-stream";
    const buf = fs.readFileSync(resolvedDiskPath);

    reply
      .header("Content-Type", contentType)
      .header("Cache-Control", "no-store")
      .header("X-Content-Type-Options", "nosniff")
      .header("Access-Control-Allow-Origin", "*")
      .header("Cross-Origin-Resource-Policy", "cross-origin");

    const baseMime = contentType.split(";")[0].trim().toLowerCase();
    if (
      baseMime === "text/html" ||
      baseMime === "application/xhtml+xml" ||
      baseMime === "image/svg+xml" ||
      baseMime === "application/xml" ||
      baseMime === "text/xml" ||
      baseMime === "application/octet-stream" ||
      baseMime.endsWith("+xml")
    ) {
      reply.header("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    }

    return reply.send(buf);
  });

  // GET /api/artifacts?conversationId=...
  app.get<{ Querystring: { conversationId?: string } }>("/api/artifacts", async (req, reply) => {
    const { conversationId } = req.query;
    if (!conversationId) {
      return reply.status(400).send({ error: "conversationId is required" });
    }

    const rows = db.prepare<[string], ArtifactRow>(
      "SELECT * FROM artifacts WHERE conversation_id = ? ORDER BY updated_at DESC"
    ).all(conversationId);

    return reply.send(rows.map(rowToOut));
  });

  // GET /api/artifacts/:id/raw -- stream raw binary media (images, video, audio, PDF) with HTTP Range support
  app.get<{ Params: { id: string } }>("/api/artifacts/:id/raw", async (req, reply) => {
    const { id } = req.params;
    const row = db.prepare<[string], Pick<ArtifactRow, "disk_path" | "filename">>(
      "SELECT disk_path, filename FROM artifacts WHERE id = ?"
    ).get(id);

    if (!row) {
      return reply.status(404).send({ error: "Artifact not found" });
    }
    if (!fs.existsSync(row.disk_path)) {
      return reply.status(404).send({ error: "Artifact file missing on disk" });
    }

    try {
      const stat = fs.statSync(row.disk_path);
      if (stat.size > 200 * 1024 * 1024) {
        return reply.status(413).send({ error: "Media artifact too large (max 200 MB)" });
      }
      const media = detectMediaFileInfo(row.filename);
      const ext = path.extname(row.filename).toLowerCase();
      const contentType = media?.mimeType || PREVIEW_MIME_MAP[ext] || "application/octet-stream";
      return streamFileWithRange(req, reply, row.disk_path, contentType, row.filename);
    } catch (err) {
      app.log.error(err, `Failed to stream artifact file ${row.disk_path}`);
      return reply.status(500).send({ error: "Failed to stream artifact file" });
    }
  });

  // GET /api/artifacts/:id/content
  app.get<{ Params: { id: string } }>("/api/artifacts/:id/content", async (req, reply) => {
    const { id } = req.params;
    const row = db.prepare<[string], Pick<ArtifactRow, "disk_path" | "filename">>(
      "SELECT disk_path, filename FROM artifacts WHERE id = ?"
    ).get(id);

    if (!row) {
      return reply.status(404).send({ error: "Artifact not found" });
    }

    if (!fs.existsSync(row.disk_path)) {
      return reply.status(404).send({ error: "Artifact file missing on disk" });
    }

    if (detectMediaFileInfo(row.filename)) {
      return reply.status(415).send({
        error: "Binary media artifacts should be loaded via /api/artifacts/:id/raw",
      });
    }

    try {
      const content = fs.readFileSync(row.disk_path, "utf-8");

      // Explicitly tell the browser and Vite proxy NOT to cache this response.
      reply.header("Content-Type", "text/plain; charset=utf-8");
      reply.header("Content-Disposition", `inline; filename="${encodeURIComponent(row.filename)}"`);
      reply.header("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      reply.header("Pragma", "no-cache");
      reply.header("Expires", "0");
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Content-Security-Policy", "default-src 'none'");

      // Fastify handles Content-Length automatically for strings/buffers
      return reply.send(content);
    } catch (err) {
      app.log.error(err, `Failed to read artifact file ${row.disk_path}`);
      return reply.status(500).send({ error: "Failed to read artifact file" });
    }
  });

  // PUT /api/artifacts/:id/content -- direct user edit & save from ArtifactPanel
  app.put<{ Params: { id: string }; Body: { content?: string } }>(
    "/api/artifacts/:id/content",
    async (req, reply) => {
      const { id } = req.params;
      const content = req.body?.content;
      if (typeof content !== "string") {
        return reply.status(400).send({ error: "Body must include string `content`" });
      }

      const row = db
        .prepare<[string], ArtifactRow>("SELECT * FROM artifacts WHERE id = ?")
        .get(id);
      if (!row) {
        return reply.status(404).send({ error: "Artifact not found" });
      }

      const uploadsRoot = path.resolve(DATA_DIR, "uploads") + path.sep;
      const resolvedDiskPath = path.resolve(row.disk_path);
      const isUploadedArtifact = resolvedDiskPath.startsWith(uploadsRoot);

      try {
        let nextDiskPath = row.disk_path;
        if (!isUploadedArtifact) {
          const eff = resolveEffectiveWorkspace(row.conversation_id);
          if (!eff.path) {
            return reply.status(403).send({ error: "No workspace is attached to this conversation." });
          }
          if (!eff.writeEnabled) {
            return reply.status(403).send({
              error: "Workspace is in Read-Only mode. Switch to Ask First or Read-Write to save edits.",
            });
          }
          // Re-validate path stays inside the active workspace root
          const target = resolveWorkspacePath(eff.path, row.filename, { allowMissingLeaf: true });
          let previousContent: string | null = null;
          if (fs.existsSync(target.absPath)) {
            previousContent = fs.readFileSync(target.absPath, "utf-8");
          } else if (fs.existsSync(resolvedDiskPath)) {
            previousContent = fs.readFileSync(resolvedDiskPath, "utf-8");
          }
          fs.mkdirSync(path.dirname(target.absPath), { recursive: true });
          fs.writeFileSync(target.absPath, content, "utf-8");
          nextDiskPath = target.absPath;

          recordWorkspaceCheckpoint({
            conversationId: row.conversation_id,
            toolName: "manual_edit",
            workspaceRoot: target.realRoot,
            relPath: target.relPath,
            action: previousContent === null ? "create" : "edit",
            previousContent,
            newContent: content,
          });
        } else {
          fs.mkdirSync(path.dirname(resolvedDiskPath), { recursive: true });
          fs.writeFileSync(resolvedDiskPath, content, "utf-8");
        }

        const sizeBytes = Buffer.byteLength(content, "utf-8");
        const now = Date.now();
        db.prepare("UPDATE artifacts SET disk_path = ?, size_bytes = ?, updated_at = ? WHERE id = ?").run(
          nextDiskPath,
          sizeBytes,
          now,
          id
        );

        const updated = db
          .prepare<[string], ArtifactRow>("SELECT * FROM artifacts WHERE id = ?")
          .get(id)!;
        return reply.send(rowToOut(updated));
      } catch (err: any) {
        app.log.error(err, `Failed to update artifact file ${row.disk_path}`);
        return reply.status(500).send({ error: err?.message || "Failed to save artifact content" });
      }
    }
  );

  // DELETE /api/artifacts/:id
  app.delete<{ Params: { id: string } }>("/api/artifacts/:id", async (req, reply) => {
    const { id } = req.params;
    const row = db.prepare<[string], Pick<ArtifactRow, "disk_path">>(
      "SELECT disk_path FROM artifacts WHERE id = ?"
    ).get(id);

    if (!row) {
      return reply.status(200).send({ success: true });
    }

    const uploadsRoot = path.resolve(DATA_DIR, "uploads") + path.sep;
    const resolvedDiskPath = path.resolve(row.disk_path);
    if (resolvedDiskPath.startsWith(uploadsRoot) && fs.existsSync(resolvedDiskPath)) {
      try {
        fs.unlinkSync(resolvedDiskPath);
      } catch (err) {
        app.log.warn(err, `Failed to delete artifact file ${row.disk_path}`);
      }
    }

    db.prepare("DELETE FROM artifacts WHERE id = ?").run(id);

    return reply.status(200).send({ success: true });
  });
}

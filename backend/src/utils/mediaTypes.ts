import fs from "node:fs";
import path from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { ArtifactMediaKind } from "../types.js";

export interface MediaFileInfo {
  kind: ArtifactMediaKind;
  mimeType: string;
  audioFormat?: string;
}

const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
};

const VIDEO_MIMES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mov": "video/quicktime",
};

const AUDIO_MIMES: Record<string, { mimeType: string; format: string }> = {
  ".mp3": { mimeType: "audio/mpeg", format: "mp3" },
  ".wav": { mimeType: "audio/wav", format: "wav" },
  ".ogg": { mimeType: "audio/ogg", format: "ogg" },
  ".opus": { mimeType: "audio/ogg", format: "ogg" },
  ".flac": { mimeType: "audio/flac", format: "flac" },
  ".m4a": { mimeType: "audio/mp4", format: "m4a" },
  ".aac": { mimeType: "audio/aac", format: "m4a" },
};

export function detectMediaFileInfo(filePathOrName: string): MediaFileInfo | null {
  const ext = path.extname(filePathOrName).toLowerCase();
  if (!ext) return null;
  if (IMAGE_MIMES[ext]) {
    return { kind: "image", mimeType: IMAGE_MIMES[ext] };
  }
  if (VIDEO_MIMES[ext]) {
    return { kind: "video", mimeType: VIDEO_MIMES[ext] };
  }
  if (AUDIO_MIMES[ext]) {
    return {
      kind: "audio",
      mimeType: AUDIO_MIMES[ext].mimeType,
      audioFormat: AUDIO_MIMES[ext].format,
    };
  }
  if (ext === ".pdf") {
    return { kind: "pdf", mimeType: "application/pdf" };
  }
  return null;
}

/**
 * Inspectable multimodal types for LLM vision/audio/video input (excludes PDF, which is text-extracted).
 */
export function detectLlmInspectableMedia(
  filePathOrName: string
): { kind: "image" | "audio" | "video"; mimeType: string; audioFormat?: string } | null {
  const info = detectMediaFileInfo(filePathOrName);
  if (!info || info.kind === "pdf") return null;
  return {
    kind: info.kind,
    mimeType: info.mimeType,
    ...(info.audioFormat ? { audioFormat: info.audioFormat } : {}),
  };
}

function getRawStreamCsp(contentType: string): string {
  const baseMime = contentType.split(";")[0].trim().toLowerCase();
  if (baseMime === "application/pdf") {
    return "default-src 'none'; object-src 'self'; style-src 'unsafe-inline'";
  }
  if (
    baseMime === "text/html" ||
    baseMime === "application/xhtml+xml" ||
    baseMime === "image/svg+xml" ||
    baseMime === "application/xml" ||
    baseMime === "text/xml" ||
    baseMime === "application/octet-stream" ||
    baseMime.endsWith("+xml")
  ) {
    return "sandbox; default-src 'none'; style-src 'unsafe-inline'";
  }
  return "default-src 'none'; style-src 'unsafe-inline'";
}

export function streamFileWithRange(
  req: FastifyRequest,
  reply: FastifyReply,
  diskPath: string,
  contentType: string,
  filename: string
) {
  const stat = fs.statSync(diskPath);
  const totalSize = stat.size;
  const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : "";

  reply.header("Accept-Ranges", "bytes");
  reply.header("Content-Type", contentType);
  reply.header("Content-Disposition", `inline; filename="${encodeURIComponent(path.basename(filename))}"`);
  reply.header("Cache-Control", "no-store");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Content-Security-Policy", getRawStreamCsp(contentType));

  if (rangeHeader && /^bytes=/i.test(rangeHeader) && totalSize > 0) {
    const firstRange = rangeHeader.replace(/^bytes=/i, "").split(",")[0]?.trim() ?? "";
    const parts = firstRange.split("-");
    const isDigits = (s: string) => /^\d+$/.test(s);

    let start = NaN;
    let end = NaN;

    if (parts.length === 2) {
      const rawStart = parts[0].trim();
      const rawEnd = parts[1].trim();

      if (rawStart === "" && rawEnd !== "") {
        // Suffix byte range: bytes=-500 -> last N bytes, clamped to totalSize
        if (isDigits(rawEnd)) {
          const suffixLen = Number.parseInt(rawEnd, 10);
          if (suffixLen > 0) {
            start = Math.max(0, totalSize - suffixLen);
            end = totalSize - 1;
          }
        }
      } else if (rawStart !== "" && rawEnd === "") {
        // Open-ended byte range: bytes=500-
        if (isDigits(rawStart)) {
          start = Number.parseInt(rawStart, 10);
          end = totalSize - 1;
        }
      } else if (rawStart !== "" && rawEnd !== "") {
        // Explicit byte range: bytes=0-499
        if (isDigits(rawStart) && isDigits(rawEnd)) {
          start = Number.parseInt(rawStart, 10);
          end = Number.parseInt(rawEnd, 10);
          if (start < totalSize) {
            end = Math.min(end, totalSize - 1);
          }
        }
      }
    }

    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      start >= totalSize ||
      end >= totalSize ||
      start > end
    ) {
      return reply
        .code(416)
        .header("Content-Range", `bytes */${totalSize}`)
        .send();
    }

    const chunkSize = end - start + 1;
    reply.code(206);
    reply.header("Content-Range", `bytes ${start}-${end}/${totalSize}`);
    reply.header("Content-Length", String(chunkSize));
    return reply.send(fs.createReadStream(diskPath, { start, end }));
  }

  reply.header("Content-Length", String(totalSize));
  return reply.send(fs.createReadStream(diskPath));
}

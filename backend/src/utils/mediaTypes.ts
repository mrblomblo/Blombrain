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

  if (rangeHeader && rangeHeader.startsWith("bytes=") && totalSize > 0) {
    const parts = rangeHeader.slice("bytes=".length).split(",")[0]?.trim().split("-") ?? [];
    let start = parts[0] ? Number.parseInt(parts[0], 10) : 0;
    let end = parts[1] ? Number.parseInt(parts[1], 10) : totalSize - 1;

    if (Number.isNaN(start) && !Number.isNaN(end)) {
      // Suffix byte range: bytes=-500
      start = Math.max(0, totalSize - end);
      end = totalSize - 1;
    } else if (Number.isNaN(end)) {
      end = totalSize - 1;
    }

    if (
      Number.isNaN(start) ||
      Number.isNaN(end) ||
      start < 0 ||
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

import type { ArtifactMediaKind } from "../types";

export interface ClientMediaFileInfo {
  kind: ArtifactMediaKind;
  mimeType: string;
}

const IMAGE_MIMES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
};

const VIDEO_MIMES: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
};

const AUDIO_MIMES: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  aac: "audio/aac",
};

export function detectClientMediaFile(filenameOrLang?: string | null): ClientMediaFileInfo | null {
  if (!filenameOrLang) return null;
  const clean = filenameOrLang.trim().toLowerCase();
  if (!clean) return null;
  const dotIdx = clean.lastIndexOf(".");
  const ext = dotIdx >= 0 ? clean.slice(dotIdx + 1) : clean;
  if (!ext) return null;
  if (IMAGE_MIMES[ext]) return { kind: "image", mimeType: IMAGE_MIMES[ext] };
  if (VIDEO_MIMES[ext]) return { kind: "video", mimeType: VIDEO_MIMES[ext] };
  if (AUDIO_MIMES[ext]) return { kind: "audio", mimeType: AUDIO_MIMES[ext] };
  if (ext === "pdf") return { kind: "pdf", mimeType: "application/pdf" };
  return null;
}

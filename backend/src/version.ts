import { readFileSync } from "node:fs";
import path from "node:path";

declare const __APP_VERSION__: string | undefined;

function resolveAppVersion(): string {
  if (typeof __APP_VERSION__ === "string" && __APP_VERSION__.trim()) {
    return __APP_VERSION__.trim();
  }
  const candidates = [
    path.resolve(process.cwd(), "package.json"),
    path.resolve(process.cwd(), "backend", "package.json"),
    path.resolve(process.cwd(), "..", "package.json"),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf-8"));
      if (typeof parsed?.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch { }
  }
  return "0.8.6";
}

export const APP_VERSION = resolveAppVersion();

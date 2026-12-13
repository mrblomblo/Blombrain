import path from "node:path";

export const RESERVED_UPLOAD_DIR_NAMES: ReadonlySet<string> = new Set([
  "avatars",
  "staging",
]);

const SAFE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface SafeIdOptions {
  reservedNames?: ReadonlySet<string>;
}

/**
 * Validates that an identifier (conversationId, uploadId, skillId, etc.) is safe
 * to use in filesystem paths: no empty strings, dots, slashes, null bytes, traversal
 * segments, or reserved directory names such as `avatars` and `staging`.
 */
export function isSafeId(
  value: unknown,
  options?: SafeIdOptions
): value is string {
  if (typeof value !== "string") return false;
  if (!value || value.length > 128) return false;
  if (value.includes("\0")) return false;
  if (value === "." || value === "..") return false;
  if (value.includes("/") || value.includes("\\")) return false;
  if (!SAFE_ID_REGEX.test(value)) return false;

  const reserved = options?.reservedNames ?? RESERVED_UPLOAD_DIR_NAMES;
  if (reserved.has(value.toLowerCase())) return false;
  return true;
}

export function assertSafeId(
  value: unknown,
  label = "ID",
  options?: SafeIdOptions
): string {
  if (!isSafeId(value, options)) {
    const err = new Error(`Invalid ${label}`);
    (err as any).statusCode = 400;
    throw err;
  }
  return value;
}

/**
 * Resolves `segments` under `baseDir` and verifies the resulting path stays strictly
 * inside `baseDir` using `path.resolve` + `path.sep` containment verification.
 */
export function resolveContainedPath(baseDir: string, ...segments: string[]): string {
  if (!baseDir || typeof baseDir !== "string" || baseDir.includes("\0")) {
    const err = new Error("Invalid base directory");
    (err as any).statusCode = 400;
    throw err;
  }
  if (segments.length === 0) {
    const err = new Error("Path segments must not be empty");
    (err as any).statusCode = 400;
    throw err;
  }

  for (const seg of segments) {
    if (typeof seg !== "string" || !seg || seg.includes("\0")) {
      const err = new Error("Invalid path segment");
      (err as any).statusCode = 400;
      throw err;
    }
    if (path.isAbsolute(seg) || seg.startsWith("/") || seg.startsWith("\\")) {
      const err = new Error("Path segment must be relative");
      (err as any).statusCode = 400;
      throw err;
    }
    const parts = seg.split(/[\\/]/);
    if (parts.some((p) => p === "..")) {
      const err = new Error("Path traversal segment is not allowed");
      (err as any).statusCode = 400;
      throw err;
    }
  }

  const resolvedBase = path.resolve(baseDir);
  const baseWithSep = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
  const resolvedTarget = path.resolve(resolvedBase, ...segments);

  if (!resolvedTarget.startsWith(baseWithSep)) {
    const err = new Error("Resolved path escapes base directory");
    (err as any).statusCode = 400;
    throw err;
  }

  return resolvedTarget;
}

/**
 * Non-throwing check verifying that an existing `targetPath` is strictly inside `baseDir`.
 */
export function isContainedPath(baseDir: string, targetPath: string): boolean {
  if (!baseDir || !targetPath || typeof targetPath !== "string" || targetPath.includes("\0")) {
    return false;
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const baseWithSep = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
  return resolvedTarget.startsWith(baseWithSep);
}

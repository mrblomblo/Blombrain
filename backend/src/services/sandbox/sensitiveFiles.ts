import fs from "node:fs";
import path from "node:path";
import {
  isIgnoredWorkspaceDirName,
  isLikelyBinaryBuffer,
  isSensitiveWorkspacePath,
} from "../builtinTools/tools/workspaceUtils.js";

export interface WorkspaceFileSnap {
  relPath: string;
  absPath: string;
  sizeBytes: number;
  mtimeMs: number;
  content: string;
}

/**
 * Walks the workspace (skipping heavy dependency/build directories) to find
 * sensitive regular files (.env, private keys, credentials) so sandbox providers
 * can mask them with /dev/null or explicit read-deny rules.
 */
export function collectSensitiveWorkspaceFiles(
  workspaceRoot: string,
  maxFiles = 150,
  maxDepth = 5
): string[] {
  const results: string[] = [];
  const rootReal = path.resolve(workspaceRoot);

  function walk(dirAbs: string, relPrefix: string, depth: number) {
    if (results.length >= maxFiles || depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      const name = ent.name;
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const absPath = path.join(dirAbs, name);

      if (ent.isSymbolicLink()) continue;

      if (ent.isDirectory()) {
        if (isIgnoredWorkspaceDirName(name)) continue;
        walk(absPath, relPath, depth + 1);
      } else if (ent.isFile()) {
        if (isSensitiveWorkspacePath(relPath)) {
          results.push(relPath);
        }
      }
    }
  }

  walk(rootReal, "", 0);
  return results;
}

/**
 * Takes a lightweight snapshot of non-ignored, non-sensitive, small text files
 * inside a workspace before/after a mutating command so we can record checkpoints
 * and sync created/modified/deleted files into the conversation Artifacts list.
 */
export function snapshotWorkspaceTextFiles(
  workspaceRoot: string,
  opts?: { maxFiles?: number; maxFileBytes?: number; maxDepth?: number }
): Map<string, WorkspaceFileSnap> {
  const maxFiles = opts?.maxFiles ?? 400;
  const maxFileBytes = opts?.maxFileBytes ?? 512 * 1024;
  const maxDepth = opts?.maxDepth ?? 6;
  const snaps = new Map<string, WorkspaceFileSnap>();
  const rootReal = path.resolve(workspaceRoot);

  function walk(dirAbs: string, relPrefix: string, depth: number) {
    if (snaps.size >= maxFiles || depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (snaps.size >= maxFiles) break;
      const name = ent.name;
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const absPath = path.join(dirAbs, name);

      if (ent.isSymbolicLink()) continue;

      if (ent.isDirectory()) {
        if (isIgnoredWorkspaceDirName(name)) continue;
        walk(absPath, relPath, depth + 1);
      } else if (ent.isFile()) {
        if (isSensitiveWorkspacePath(relPath)) continue;
        try {
          const stat = fs.statSync(absPath);
          if (stat.size > maxFileBytes) continue;
          const buf = fs.readFileSync(absPath);
          if (isLikelyBinaryBuffer(buf)) continue;
          snaps.set(relPath, {
            relPath,
            absPath,
            sizeBytes: stat.size,
            mtimeMs: stat.mtimeMs,
            content: buf.toString("utf-8"),
          });
        } catch {
          // Skip unreadable files
        }
      }
    }
  }

  walk(rootReal, "", 0);
  return snaps;
}

export interface WorkspaceSnapshotDiff {
  created: WorkspaceFileSnap[];
  modified: Array<{ before: WorkspaceFileSnap; after: WorkspaceFileSnap }>;
  deleted: WorkspaceFileSnap[];
}

export function diffWorkspaceSnapshots(
  before: Map<string, WorkspaceFileSnap>,
  after: Map<string, WorkspaceFileSnap>
): WorkspaceSnapshotDiff {
  const created: WorkspaceFileSnap[] = [];
  const modified: Array<{ before: WorkspaceFileSnap; after: WorkspaceFileSnap }> = [];
  const deleted: WorkspaceFileSnap[] = [];

  for (const [relPath, afterSnap] of after) {
    const prevSnap = before.get(relPath);
    if (!prevSnap) {
      created.push(afterSnap);
    } else if (prevSnap.content !== afterSnap.content) {
      modified.push({ before: prevSnap, after: afterSnap });
    }
  }

  for (const [relPath, prevSnap] of before) {
    if (!after.has(relPath)) {
      deleted.push(prevSnap);
    }
  }

  return { created, modified, deleted };
}

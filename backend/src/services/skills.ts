import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import db, { DATA_DIR } from "../db.js";
import type { SkillRow, SkillOut, SkillWriteBody } from "../types.js";
import { parseSkillMarkdown } from "../utils/skillFrontmatter.js";
import { assertSafeId, isContainedPath, resolveContainedPath } from "../utils/pathSafety.js";

export { parseSkillMarkdown };

export function computeContentHash(content: string): string {
  return crypto.createHash("sha256").update(content, "utf-8").digest("hex");
}

/**
 * Locates the `scripts/` directory for a skill, checking:
 * 1. `path.join(skillDirPath, "scripts")`
 * 2. If `skillDirPath` is inside `DATA_DIR/skills/<id>/...`, the top-level `DATA_DIR/skills/<id>/scripts`
 * 3. Any immediate subdirectory containing a `scripts/` folder
 */
export function resolveSkillScriptsDir(skillDirPath: string | null): string | null {
  if (!skillDirPath || !fs.existsSync(skillDirPath)) return null;

  const directScripts = path.join(skillDirPath, "scripts");
  if (fs.existsSync(directScripts) && fs.statSync(directScripts).isDirectory()) {
    return directScripts;
  }

  const managedSkillsRoot = path.resolve(DATA_DIR, "skills");
  const resolvedSkillDir = path.resolve(skillDirPath);
  if (resolvedSkillDir.startsWith(managedSkillsRoot + path.sep)) {
    const rel = path.relative(managedSkillsRoot, resolvedSkillDir);
    const skillRootId = rel.split(path.sep)[0];
    if (skillRootId) {
      const rootScripts = path.join(managedSkillsRoot, skillRootId, "scripts");
      if (fs.existsSync(rootScripts) && fs.statSync(rootScripts).isDirectory()) {
        return rootScripts;
      }
    }
  }

  try {
    const entries = fs.readdirSync(skillDirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        const nestedScripts = path.join(skillDirPath, entry.name, "scripts");
        if (fs.existsSync(nestedScripts) && fs.statSync(nestedScripts).isDirectory()) {
          return nestedScripts;
        }
      }
    }
  } catch { }

  return null;
}

const SCRIPT_EXTENSIONS = new Set([".sh", ".py", ".js", ".mjs", ".cjs"]);
const IGNORED_SKILL_DIRS = new Set(["node_modules", "__pycache__", ".git", ".venv", "venv"]);

/**
 * Resolves the effective root directory containing a skill's companion files.
 */
export function resolveSkillRootDir(skillDirPath: string | null): string | null {
  if (!skillDirPath || !fs.existsSync(skillDirPath)) return null;
  try {
    const stat = fs.statSync(skillDirPath);
    if (!stat.isDirectory()) return null;
    return fs.realpathSync(skillDirPath);
  } catch {
    return null;
  }
}

/**
 * Scans a skill's directory recursively for all companion files (references, examples,
 * resources, scripts, templates, etc.), excluding hidden files/directories, symlinks,
 * and the top-level SKILL.md (which is already injected into the prompt).
 * Returns sorted POSIX-style relative paths (e.g. "references/guide.md", "scripts/tool.py").
 */
export function getSkillFiles(skillDirPath: string | null): string[] {
  const rootDir = resolveSkillRootDir(skillDirPath);
  if (!rootDir) return [];

  const results = new Set<string>();
  const MAX_FILES = 200;
  const MAX_DEPTH = 6;

  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (depth > MAX_DEPTH || results.size >= MAX_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.size >= MAX_FILES) break;
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory() && IGNORED_SKILL_DIRS.has(entry.name)) continue;

      const fullPath = path.join(dir, entry.name);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) continue;

      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (lstat.isDirectory()) {
        walk(fullPath, relPosix, depth + 1);
      } else if (lstat.isFile()) {
        // Skip the root SKILL.md because its contents are already injected directly
        if (depth === 0 && entry.name.toLowerCase() === "skill.md") continue;
        results.add(relPosix);
      }
    }
  };

  walk(rootDir, "", 0);

  // Also include scripts from a parent managed scripts/ folder if resolveSkillScriptsDir finds one outside rootDir
  const scriptsDir = resolveSkillScriptsDir(skillDirPath);
  if (scriptsDir) {
    try {
      const realScripts = fs.realpathSync(scriptsDir);
      if (!realScripts.startsWith(rootDir + path.sep) && realScripts !== rootDir) {
        for (const scriptName of getSkillScripts(skillDirPath)) {
          const normalized = scriptName.startsWith("scripts/") ? scriptName : `scripts/${scriptName}`;
          results.add(normalized);
        }
      }
    } catch { }
  }

  return Array.from(results).sort();
}

/**
 * Scans a skill's directory for executable scripts.
 * - Scans the resolved `scripts/` subdirectory (including nested files) and root-level script files.
 * - Ignores hidden files, directories, and symlinks.
 * - Restricts to known extensions: .sh, .py, .js, .mjs, .cjs
 * - Returns sorted relative filenames (basenames for direct scripts/ entries, POSIX relative paths otherwise).
 */
export function getSkillScripts(skillDirPath: string | null): string[] {
  const results = new Set<string>();
  const scriptsDir = resolveSkillScriptsDir(skillDirPath);

  if (scriptsDir) {
    const walkScripts = (dir: string, relPrefix: string, depth: number) => {
      if (depth > 3) return;
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.startsWith(".")) continue;
          if (entry.isDirectory() && IGNORED_SKILL_DIRS.has(entry.name)) continue;
          const fullPath = path.join(dir, entry.name);
          const lstat = fs.lstatSync(fullPath);
          if (lstat.isSymbolicLink()) continue;
          const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (lstat.isDirectory()) {
            walkScripts(fullPath, relPosix, depth + 1);
          } else if (lstat.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            if (SCRIPT_EXTENSIONS.has(ext)) {
              results.add(relPosix);
            }
          }
        }
      } catch (err) {
        console.error(`[skills] Failed to read scripts dir for ${skillDirPath}:`, err);
      }
    };
    walkScripts(scriptsDir, "", 0);
  }

  // Also check root-level scripts placed directly beside SKILL.md (e.g. caption_tool.py)
  const rootDir = resolveSkillRootDir(skillDirPath);
  if (rootDir) {
    try {
      const entries = fs.readdirSync(rootDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        if (!entry.isFile()) continue;
        const fullPath = path.join(rootDir, entry.name);
        const lstat = fs.lstatSync(fullPath);
        if (lstat.isSymbolicLink()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (SCRIPT_EXTENSIONS.has(ext)) {
          results.add(entry.name);
        }
      }
    } catch { }
  }

  return Array.from(results).sort();
}

function isInsideRoot(realRoot: string, candidatePath: string): string | null {
  try {
    const lstat = fs.lstatSync(candidatePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return null;
    const realTarget = fs.realpathSync(candidatePath);
    const rel = path.relative(realRoot, realTarget);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

/**
 * Securely resolves a runnable script path for an active skill.
 * Accepts "foo.py", "scripts/foo.py", or nested paths under scripts/ or the skill root.
 */
export function resolveSkillScriptPath(
  skillDirPath: string | null,
  rawScriptName: string
): { absPath: string; relPath: string } | null {
  const cleaned = String(rawScriptName || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("..")) return null;

  const scriptsDir = resolveSkillScriptsDir(skillDirPath);
  if (scriptsDir) {
    try {
      const realScriptsDir = fs.realpathSync(scriptsDir);
      const stripped = cleaned.replace(/^scripts\//i, "");
      for (const relCandidate of [cleaned, stripped]) {
        if (!relCandidate || relCandidate.includes("..")) continue;
        const full = path.resolve(realScriptsDir, relCandidate);
        const verified = isInsideRoot(realScriptsDir, full);
        if (verified) {
          return {
            absPath: verified,
            relPath: path.relative(realScriptsDir, verified).replace(/\\/g, "/"),
          };
        }
      }
    } catch { }
  }

  const rootDir = resolveSkillRootDir(skillDirPath);
  if (rootDir) {
    const stripped = cleaned.replace(/^scripts\//i, "");
    for (const relCandidate of [cleaned, stripped]) {
      if (!relCandidate || relCandidate.includes("..")) continue;
      const full = path.resolve(rootDir, relCandidate);
      const verified = isInsideRoot(rootDir, full);
      if (verified) {
        return {
          absPath: verified,
          relPath: path.relative(rootDir, verified).replace(/\\/g, "/"),
        };
      }
    }
  }

  return null;
}

function normalizeSkillMatchKey(s: string): string {
  return s.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

/**
 * Securely resolves a companion file inside one of the currently active skills.
 * Accepts:
 * - explicit `skillNameOrId` + relative path (e.g. "references/text-to-image-system-prompt.md")
 * - prefixed paths LLMs commonly guess (e.g. "ideogram-4-6/references/...", "/skills/ideogram-4-6/references/...")
 * - direct relative paths across active skills (e.g. "references/text-to-image-system-prompt.md")
 */
export function resolveSkillFilePath<T extends { id: string; name: string; dirPath?: string | null }>(
  activeSkills: T[],
  rawPath: string,
  skillNameOrId?: string
): { skill: T; absPath: string; relPath: string } | null {
  if (!activeSkills || activeSkills.length === 0) return null;

  let cleaned = String(rawPath || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("..")) return null;

  // Strip optional leading "skills/" prefix (e.g. "/skills/ideogram-4-6/references/...")
  if (cleaned.toLowerCase().startsWith("skills/")) {
    cleaned = cleaned.slice("skills/".length);
  }

  const tryResolveInSkill = (skill: T, relCandidate: string): { skill: T; absPath: string; relPath: string } | null => {
    if (!relCandidate || relCandidate.includes("..") || !skill.dirPath) return null;
    const rootDir = resolveSkillRootDir(skill.dirPath);
    if (rootDir) {
      const candidate = path.resolve(rootDir, relCandidate);
      const verified = isInsideRoot(rootDir, candidate);
      if (verified) {
        return {
          skill,
          absPath: verified,
          relPath: path.relative(rootDir, verified).replace(/\\/g, "/"),
        };
      }
    }
    // Check sibling managed scripts/ directory if scripts live outside skill.dirPath
    const scriptsDir = resolveSkillScriptsDir(skill.dirPath);
    if (scriptsDir) {
      try {
        const realScripts = fs.realpathSync(scriptsDir);
        const stripped = relCandidate.replace(/^scripts\//i, "");
        const candidate = path.resolve(realScripts, stripped);
        const verified = isInsideRoot(realScripts, candidate);
        if (verified) {
          return {
            skill,
            absPath: verified,
            relPath: `scripts/${path.relative(realScripts, verified).replace(/\\/g, "/")}`,
          };
        }
      } catch { }
    }
    return null;
  };

  // 1. If skillNameOrId was explicitly provided, scope to that skill first
  if (skillNameOrId && skillNameOrId.trim()) {
    const targetKey = normalizeSkillMatchKey(skillNameOrId);
    const matchedSkill = activeSkills.find(
      (s) =>
        s.id === skillNameOrId.trim() ||
        s.name.toLowerCase() === skillNameOrId.trim().toLowerCase() ||
        normalizeSkillMatchKey(s.name) === targetKey
    );
    if (matchedSkill) {
      // Also strip duplicated "<skill-name>/" prefix if the model passed both skill_name and prefixed path
      const firstSlash = cleaned.indexOf("/");
      if (firstSlash > 0) {
        const prefix = cleaned.slice(0, firstSlash);
        if (normalizeSkillMatchKey(prefix) === normalizeSkillMatchKey(matchedSkill.name)) {
          const hit = tryResolveInSkill(matchedSkill, cleaned.slice(firstSlash + 1));
          if (hit) return hit;
        }
      }
      const direct = tryResolveInSkill(matchedSkill, cleaned);
      if (direct) return direct;
      // Fallback: unique basename match inside this skill
      const files = getSkillFiles(matchedSkill.dirPath ?? null);
      const base = path.posix.basename(cleaned).toLowerCase();
      const baseMatches = files.filter((f) => path.posix.basename(f).toLowerCase() === base);
      if (baseMatches.length === 1) {
        const hit = tryResolveInSkill(matchedSkill, baseMatches[0]);
        if (hit) return hit;
      }
      return null;
    }
  }

  // 2. Check if path starts with "<skill-name>/" or "<skill-id>/"
  const slashIdx = cleaned.indexOf("/");
  if (slashIdx > 0) {
    const firstSeg = cleaned.slice(0, slashIdx);
    const rest = cleaned.slice(slashIdx + 1);
    const segKey = normalizeSkillMatchKey(firstSeg);
    for (const skill of activeSkills) {
      if (
        skill.id === firstSeg ||
        skill.name.toLowerCase() === firstSeg.toLowerCase() ||
        normalizeSkillMatchKey(skill.name) === segKey
      ) {
        const hit = tryResolveInSkill(skill, rest);
        if (hit) return hit;
      }
    }
  }

  // 3. Direct relative path across active skills (e.g. "references/text-to-image-system-prompt.md")
  for (const skill of activeSkills) {
    const hit = tryResolveInSkill(skill, cleaned);
    if (hit) return hit;
  }

  // 4. Unique basename fallback across active skills (e.g. "text-to-image-system-prompt.md")
  const targetBase = path.posix.basename(cleaned).toLowerCase();
  const matches: Array<{ skill: T; rel: string }> = [];
  for (const skill of activeSkills) {
    for (const rel of getSkillFiles(skill.dirPath ?? null)) {
      if (path.posix.basename(rel).toLowerCase() === targetBase) {
        matches.push({ skill, rel });
      }
    }
  }
  if (matches.length === 1) {
    return tryResolveInSkill(matches[0].skill, matches[0].rel);
  }

  return null;
}

export function getAllSkills(excludedSkillIds: string[] = []): SkillOut[] {
  const rows = db.prepare("SELECT * FROM skills ORDER BY name ASC").all() as SkillRow[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    instructions: r.instructions,
    dirPath: r.dir_path,
    sourceUrl: r.source_url,
    contentHash: r.content_hash,
    isEnabled: r.is_enabled === 1 && !excludedSkillIds.includes(r.id),
    createdAt: r.created_at,
    summary: r.summary ?? null,
    keywords: r.keywords ?? null,
  }));
}

export function getSkillById(id: string): SkillOut | null {
  const row = db.prepare("SELECT * FROM skills WHERE id = ?").get(id) as SkillRow | undefined;
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    dirPath: row.dir_path,
    sourceUrl: row.source_url,
    contentHash: row.content_hash,
    isEnabled: row.is_enabled === 1,
    createdAt: row.created_at,
    summary: row.summary ?? null,
    keywords: row.keywords ?? null,
  };
}

export function upsertSkill(body: SkillWriteBody): SkillOut {
  const id = body.id ?? crypto.randomUUID();
  const content = body.instructions;
  const hash = computeContentHash(content);
  const now = Date.now();

  const existing = db.prepare("SELECT * FROM skills WHERE id = ?").get(id) as SkillRow | undefined;
  const isEnabled =
    body.isEnabled !== undefined
      ? body.isEnabled
      : existing
        ? existing.is_enabled === 1
        : true;
  const summary =
    body.summary !== undefined
      ? (typeof body.summary === "string" && body.summary.trim() ? body.summary.trim() : null)
      : (existing?.summary ?? null);
  const keywords =
    body.keywords !== undefined
      ? (typeof body.keywords === "string" && body.keywords.trim() ? body.keywords.trim() : null)
      : (existing?.keywords ?? null);

  if (existing) {
    db.prepare(`
      UPDATE skills
      SET name = ?, description = ?, instructions = ?, dir_path = ?, source_url = ?, content_hash = ?, is_enabled = ?, summary = ?, keywords = ?
      WHERE id = ?
    `).run(
      body.name,
      body.description,
      body.instructions,
      body.dirPath !== undefined ? (body.dirPath || null) : existing.dir_path,
      body.sourceUrl !== undefined ? (body.sourceUrl || null) : existing.source_url,
      hash,
      isEnabled ? 1 : 0,
      summary,
      keywords,
      id
    );
  } else {
    db.prepare(`
      INSERT INTO skills (id, name, description, instructions, dir_path, source_url, content_hash, is_enabled, created_at, summary, keywords)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      body.name,
      body.description,
      body.instructions,
      body.dirPath ?? null,
      body.sourceUrl ?? null,
      hash,
      isEnabled ? 1 : 0,
      now,
      summary,
      keywords
    );
  }

  return getSkillById(id)!;
}

export function deleteSkill(id: string): boolean {
  assertSafeId(id, "skill ID");
  const existing = db.prepare("SELECT * FROM skills WHERE id = ?").get(id) as SkillRow | undefined;
  if (!existing) {
    return false;
  }
  const res = db.prepare("DELETE FROM skills WHERE id = ?").run(id);

  // Clean up managed skill directory on disk
  const managedRoot = path.resolve(DATA_DIR, "skills");
  const skillRootDir = resolveContainedPath(managedRoot, id);
  try {
    if (isContainedPath(managedRoot, skillRootDir) && fs.existsSync(skillRootDir)) {
      fs.rmSync(skillRootDir, { recursive: true, force: true });
    }
    if (existing.dir_path) {
      const resolvedDir = path.resolve(existing.dir_path);
      if (isContainedPath(managedRoot, resolvedDir) && fs.existsSync(resolvedDir)) {
        fs.rmSync(resolvedDir, { recursive: true, force: true });
      }
    }
  } catch (err) {
    console.warn(`[skills] Failed to delete disk directory for skill ${id}:`, err);
  }

  return res.changes > 0;
}

const MAX_SKILL_SCAN_DEPTH = 10;
const MAX_SKILL_IMPORT_FILES = 200;
const MAX_SKILL_IMPORT_BYTES = 20 * 1024 * 1024;
const MAX_SKILL_SEARCH_ENTRIES = 5000;

interface CopySkillState {
  fileCount: number;
  totalBytes: number;
}

function copySkillTreeSafely(
  srcDir: string,
  destDir: string,
  depth = 0,
  state: CopySkillState = { fileCount: 0, totalBytes: 0 }
): void {
  if (depth > MAX_SKILL_SCAN_DEPTH) {
    throw new Error(`Skill folder exceeds maximum directory depth (${MAX_SKILL_SCAN_DEPTH}).`);
  }
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_SKILL_DIRS.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(srcPath);
    } catch {
      continue;
    }
    if (lstat.isSymbolicLink()) continue;

    const destPath = path.join(destDir, entry.name);
    if (lstat.isDirectory()) {
      copySkillTreeSafely(srcPath, destPath, depth + 1, state);
    } else if (lstat.isFile()) {
      state.fileCount++;
      if (state.fileCount > MAX_SKILL_IMPORT_FILES) {
        throw new Error(`Skill folder exceeds the maximum limit of ${MAX_SKILL_IMPORT_FILES} files.`);
      }
      state.totalBytes += lstat.size;
      if (state.totalBytes > MAX_SKILL_IMPORT_BYTES) {
        throw new Error(`Skill folder exceeds the maximum total size limit of ${MAX_SKILL_IMPORT_BYTES} bytes.`);
      }
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export function importSkillFromDirectory(sourcePath: string): SkillOut {
  const resolvedPath = path.resolve(sourcePath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Directory does not exist: ${resolvedPath}`);
  }

  const stat = fs.statSync(resolvedPath);
  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${resolvedPath}`);
  }

  let skillMdPath: string | null = path.join(resolvedPath, "SKILL.md");
  try {
    if (!fs.existsSync(skillMdPath) || fs.lstatSync(skillMdPath).isSymbolicLink()) {
      skillMdPath = findSkillMdRecursively(resolvedPath);
    }
  } catch {
    skillMdPath = findSkillMdRecursively(resolvedPath);
  }
  if (!skillMdPath || !fs.existsSync(skillMdPath)) {
    throw new Error(`SKILL.md file not found in ${resolvedPath}`);
  }

  const markdownContent = fs.readFileSync(skillMdPath, "utf-8");
  const parsed = parseSkillMarkdown(markdownContent);

  const skillSourceRoot = path.dirname(skillMdPath);
  const name = parsed.name.trim() || path.basename(skillSourceRoot);
  const description = parsed.description.trim() || `Imported skill from ${path.basename(skillSourceRoot)}`;
  const instructions = parsed.instructions.trim();

  if (!instructions) {
    throw new Error(`SKILL.md in ${resolvedPath} has empty instructions.`);
  }

  const id = crypto.randomUUID();
  const destDir = path.join(DATA_DIR, "skills", id);
  const copyState: CopySkillState = { fileCount: 0, totalBytes: 0 };

  try {
    fs.mkdirSync(destDir, { recursive: true });
    copySkillTreeSafely(skillSourceRoot, destDir, 0, copyState);

    // If scripts/ was at the top of resolvedPath rather than skillSourceRoot, copy it too
    if (skillSourceRoot !== resolvedPath) {
      const outerScripts = path.join(resolvedPath, "scripts");
      const innerScripts = path.join(destDir, "scripts");
      if (fs.existsSync(outerScripts) && !fs.existsSync(innerScripts)) {
        const outerStat = fs.lstatSync(outerScripts);
        if (!outerStat.isSymbolicLink() && outerStat.isDirectory()) {
          copySkillTreeSafely(outerScripts, innerScripts, 1, copyState);
        }
      }
    }

    return upsertSkill({
      id,
      name,
      description,
      instructions,
      dirPath: destDir,
    });
  } catch (err) {
    try {
      fs.rmSync(destDir, { recursive: true, force: true });
    } catch { }
    throw err;
  }
}

export function findSkillMdRecursively(
  dir: string,
  depth = 0,
  state: { entriesScanned: number } = { entriesScanned: 0 }
): string | null {
  if (depth > MAX_SKILL_SCAN_DEPTH || state.entriesScanned >= MAX_SKILL_SEARCH_ENTRIES) {
    return null;
  }
  if (!fs.existsSync(dir)) return null;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  const subDirs: string[] = [];
  for (const entry of entries) {
    if (state.entriesScanned >= MAX_SKILL_SEARCH_ENTRIES) return null;
    state.entriesScanned++;
    if (IGNORED_SKILL_DIRS.has(entry.name)) continue;

    const fullPath = path.join(dir, entry.name);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (lstat.isSymbolicLink()) continue;

    if (lstat.isFile() && entry.name.toLowerCase() === "skill.md") {
      return fullPath;
    }
    if (lstat.isDirectory()) {
      subDirs.push(fullPath);
    }
  }

  for (const subDir of subDirs) {
    const res = findSkillMdRecursively(subDir, depth + 1, state);
    if (res) return res;
  }
  return null;
}

export function finalizeUploadedSkillFolder(id: string, destDir: string): SkillOut {
  try {
    const skillMdPath = findSkillMdRecursively(destDir);
    if (!skillMdPath) {
      throw new Error("SKILL.md not found in uploaded folder.");
    }

    const markdownContent = fs.readFileSync(skillMdPath, "utf-8");
    const parsed = parseSkillMarkdown(markdownContent);

    const name = parsed.name.trim() || path.basename(destDir);
    const description = parsed.description.trim() || `Uploaded skill`;
    const instructions = parsed.instructions.trim();

    if (!instructions) {
      throw new Error("SKILL.md in uploaded folder has empty instructions.");
    }

    const effectiveDirPath = path.dirname(skillMdPath);

    return upsertSkill({
      id,
      name,
      description,
      instructions,
      dirPath: effectiveDirPath,
    });
  } catch (err) {
    try {
      fs.rmSync(destDir, { recursive: true, force: true });
    } catch { }
    throw err;
  }
}

/** Fallback tool declaration for loading a skill when the router is off */
export const LOAD_SKILL_TOOL_DEFINITION = {
  type: "function" as const,
  function: {
    name: "load_skill",
    description: "Load full procedural knowledge and instructions for a specific skill by name.",
    parameters: {
      type: "object",
      properties: {
        skill_name: {
          type: "string",
          description: "Name of the skill to load",
        },
      },
      required: ["skill_name"],
    },
  },
};

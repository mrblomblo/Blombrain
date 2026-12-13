import path from "node:path";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import sea from "node:sea";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { DATA_DIR } from "../db.js";
import { getSkillById, resolveSkillScriptPath } from "./skills.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 100_000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPackagedSeaRuntime(): boolean {
  try {
    if (typeof sea?.isSea === "function" && sea.isSea()) {
      return true;
    }
  } catch { }
  const exeName = path.basename(process.execPath).toLowerCase();
  return exeName.includes("blombrain");
}

function resolveNodeExecutable(): string | null {
  if (!isPackagedSeaRuntime()) {
    return process.execPath;
  }

  const binName = process.platform === "win32" ? "node.exe" : "node";
  const selfReal = (() => {
    try {
      return fsSync.realpathSync(process.execPath);
    } catch {
      return path.resolve(process.execPath);
    }
  })();

  const candidateDirs: string[] = [];
  const pushDir = (dir?: string) => {
    if (!dir) return;
    const trimmed = dir.trim();
    if (!trimmed || candidateDirs.includes(trimmed)) return;
    candidateDirs.push(trimmed);
  };

  pushDir(path.dirname(process.execPath));
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    pushDir(dir);
  }
  if (process.platform === "win32") {
    pushDir(path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs"));
    pushDir(path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "nodejs"));
  } else {
    pushDir("/usr/local/bin");
    pushDir("/usr/bin");
    pushDir("/bin");
    pushDir("/opt/homebrew/bin");
  }

  for (const dir of candidateDirs) {
    const candidate = path.join(dir, binName);
    try {
      const stat = fsSync.statSync(candidate);
      if (!stat.isFile()) continue;
      if (process.platform !== "win32") {
        fsSync.accessSync(candidate, fsSync.constants.X_OK);
      }
      const candidateReal = fsSync.realpathSync(candidate);
      if (candidateReal === selfReal) continue;
      return candidate;
    } catch {
      continue;
    }
  }

  return null;
}

export interface ExecuteSkillScriptContext {
  conversationId: string;
  activeSkillIds: string[];
  abortSignal?: AbortSignal;
  isSubagent?: boolean;
  subagentAllowWrites?: boolean;
}

export async function executeSkillScriptTool(
  args: any,
  ctx: ExecuteSkillScriptContext
): Promise<{ content: string; isError?: boolean }> {
  try {
    if (ctx.isSubagent && !ctx.subagentAllowWrites) {
      return {
        content: JSON.stringify(
          {
            ok: false,
            error: "Read-only subagents are not permitted to execute skill scripts.",
          },
          null,
          2
        ),
        isError: true,
      };
    }

    // 1. Validate conversationId
    if (!ctx.conversationId || !UUID_REGEX.test(ctx.conversationId)) {
      throw new Error(`Invalid conversationId: ${ctx.conversationId}`);
    }

    // 2. Validate args
    if (!args || typeof args !== "object") {
      throw new Error("Arguments must be an object.");
    }
    const skillId = typeof args.skill_id === "string" ? args.skill_id : (typeof args.skillId === "string" ? args.skillId : null);
    const skillName = typeof args.skill_name === "string" ? args.skill_name : (typeof args.skillName === "string" ? args.skillName : (typeof args.scriptId === "string" ? args.scriptId : null));
    let scriptName = typeof args.script_name === "string" ? args.script_name : (typeof args.scriptName === "string" ? args.scriptName : null);
    const argsCwd = typeof args.cwd === "string" ? args.cwd : null;
    let scriptArgs: string[] = [];

    if (Array.isArray(args.args)) {
      scriptArgs = args.args.map((a: any) => String(a));
    } else {
      // Fallback: If model passed named parameters like project_name or name instead of args array
      for (const [k, v] of Object.entries(args)) {
        if (["skill_id", "skillId", "skill_name", "skillName", "script_id", "scriptId", "script_name", "scriptName", "cwd"].includes(k)) continue;
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          scriptArgs.push(String(v));
        }
      }
    }

    if (!scriptName) {
      throw new Error("Missing required parameter: script_name");
    }

    // 3. Resolve Skill
    let activeSkillId = skillId;
    if (!activeSkillId && skillName) {
      // Find skill id by name if skill_id wasn't provided directly (case-insensitive)
      const normTarget = skillName.trim().toLowerCase();
      for (const id of ctx.activeSkillIds) {
        const s = getSkillById(id);
        if (s && (s.name === skillName || s.id === skillName || s.name.trim().toLowerCase() === normTarget)) {
          activeSkillId = s.id;
          break;
        }
      }
    }
    if (!activeSkillId && scriptName) {
      // Fallback: if skill_name was omitted, resolve uniquely by script path across active skills
      const matchingIds: string[] = [];
      for (const id of ctx.activeSkillIds) {
        const s = getSkillById(id);
        if (s?.dirPath && resolveSkillScriptPath(s.dirPath, scriptName)) {
          matchingIds.push(s.id);
        }
      }
      if (matchingIds.length === 1) {
        activeSkillId = matchingIds[0];
      }
    }

    if (!activeSkillId) {
      throw new Error(`Failed to resolve skill matching '${skillName ?? skillId}'. Active skills: ${ctx.activeSkillIds.join(", ")}`);
    }

    if (!ctx.activeSkillIds.includes(activeSkillId)) {
      throw new Error(`Skill ${activeSkillId} is not active in this conversation turn.`);
    }

    const skill = getSkillById(activeSkillId);
    if (!skill || !skill.dirPath) {
      throw new Error(`Failed to load skill directory for skill ${activeSkillId}.`);
    }

    // 4. Resolve and Validate Script Path (supports scripts/<file>, <file> inside scripts/, or root-level skill scripts)
    const normalizedScriptName = path.normalize(scriptName);
    if (
      path.isAbsolute(normalizedScriptName) ||
      normalizedScriptName.startsWith("..") ||
      normalizedScriptName.includes("../") ||
      normalizedScriptName.includes("..\\")
    ) {
      throw new Error("Invalid script name: path traversal is not allowed.");
    }

    const resolvedScript = resolveSkillScriptPath(skill.dirPath, scriptName);
    if (!resolvedScript) {
      throw new Error(`Script not found in skill '${skill.name}': ${scriptName}`);
    }
    const scriptPath = resolvedScript.absPath;

    // 5. Interpreter Routing
    const ext = path.extname(scriptPath).toLowerCase();
    let interpreter = "";
    let spawnArgs = [...scriptArgs];
    let resolvedNodeDir: string | null = null;

    if (ext === ".sh" || ext === ".bash") {
      interpreter = "bash";
      spawnArgs.unshift(scriptPath);
    } else if (ext === ".py") {
      interpreter = "python3";
      spawnArgs.unshift(scriptPath);
    } else if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      const nodeExe = resolveNodeExecutable();
      if (!nodeExe) {
        throw new Error(
          `Cannot execute JavaScript skill script '${resolvedScript.relPath}': packaged runtime cannot invoke itself as 'node', and no external 'node' runtime was found on PATH.`
        );
      }
      interpreter = nodeExe;
      resolvedNodeDir = path.dirname(nodeExe);
      spawnArgs.unshift(scriptPath);
    } else {
      throw new Error(`Unsupported script extension: ${ext}`);
    }

    // 6. Setup Workspace
    const workspaceDir = path.join(DATA_DIR, "uploads", ctx.conversationId);
    await fs.mkdir(workspaceDir, { recursive: true });

    let effectiveCwd = workspaceDir;
    let displayCwd = `data/uploads/${ctx.conversationId}`;
    if (argsCwd) {
      const normalizedCwd = path.normalize(argsCwd).replace(/^[/\\]+/, ""); // remove leading slashes
      if (normalizedCwd !== "" && normalizedCwd !== ".") {
        const resolvedCwd = path.resolve(workspaceDir, normalizedCwd);
        const rel = path.relative(workspaceDir, resolvedCwd);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new Error("Invalid cwd: path escapes the workspace directory.");
        }

        const stat = await fs.stat(resolvedCwd).catch(() => null);
        if (!stat) {
          throw new Error(`Working directory not found: ${argsCwd}`);
        }
        if (!stat.isDirectory()) {
          throw new Error(`Working directory is not a directory: ${argsCwd}`);
        }

        const realCwd = await fs.realpath(resolvedCwd);
        const realRel = path.relative(workspaceDir, realCwd);
        if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
          throw new Error("Invalid cwd: symlink escapes the workspace directory.");
        }

        effectiveCwd = realCwd;
        displayCwd = `data/uploads/${ctx.conversationId}/${normalizedCwd}`;
      }
    }

    // 7. Setup Environment
    const defaultSafePath =
      process.platform === "win32"
        ? process.env.PATH || ""
        : "/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin";
    const effectivePath =
      resolvedNodeDir && !defaultSafePath.split(path.delimiter).includes(resolvedNodeDir)
        ? [resolvedNodeDir, defaultSafePath].filter(Boolean).join(path.delimiter)
        : defaultSafePath;

    const cleanEnv: NodeJS.ProcessEnv = {
      PATH: effectivePath,
      HOME: workspaceDir,
      TMPDIR: path.join(workspaceDir, ".tmp"),
      CONVERSATION_ID: ctx.conversationId,
      SKILL_ID: skill.id,
      SKILL_NAME: skill.name,
      SKILL_DIR: skill.dirPath,
      SCRIPT_NAME: resolvedScript.relPath,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    };
    delete cleanEnv.BLOMBRAIN_LAUNCH_SECRET;

    // Ensure tmp exists
    await fs.mkdir(cleanEnv.TMPDIR!, { recursive: true });

    if (ctx.abortSignal?.aborted) {
      throw new Error("Script execution aborted.");
    }

    // 8. Execute
    return new Promise((resolve) => {
      let stdoutStr = "";
      let stderrStr = "";
      let truncated = false;
      let timedOut = false;
      let hardKillTimer: ReturnType<typeof setTimeout> | null = null;
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");

      const child = spawn(interpreter, spawnArgs, {
        cwd: effectiveCwd,
        env: cleanEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32", // Used for process group killing on POSIX
      });

      function killChildGroup(signal: NodeJS.Signals) {
        if (!child.pid) return;
        if (process.platform === "win32") {
          try {
            const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            });
            killer.on("error", () => {
              try { child.kill(signal); } catch {}
            });
            killer.unref();
          } catch {
            try { child.kill(signal); } catch {}
          }
          return;
        }
        try {
          process.kill(-child.pid, signal);
        } catch {
          try {
            child.kill(signal);
          } catch {}
        }
      }

      const appendText = (text: string, isErr: boolean) => {
        if (!text || truncated) return;
        const currentLen = stdoutStr.length + stderrStr.length;
        if (currentLen + text.length > MAX_OUTPUT_BYTES) {
          truncated = true;
          killChildGroup("SIGTERM");
          if (isErr) stderrStr += text.substring(0, MAX_OUTPUT_BYTES - currentLen) + "\n\n[TRUNCATED: Exceeded 100KB limit]";
          else stdoutStr += text.substring(0, MAX_OUTPUT_BYTES - currentLen) + "\n\n[TRUNCATED: Exceeded 100KB limit]";
        } else {
          if (isErr) stderrStr += text;
          else stdoutStr += text;
        }
      };

      child.stdout.on("data", (chunk: Buffer) => appendText(stdoutDecoder.write(chunk), false));
      child.stderr.on("data", (chunk: Buffer) => appendText(stderrDecoder.write(chunk), true));

      const timer = setTimeout(() => {
        timedOut = true;
        killChildGroup("SIGTERM");
        hardKillTimer = setTimeout(() => killChildGroup("SIGKILL"), 5000);
        hardKillTimer.unref?.();
      }, DEFAULT_TIMEOUT_MS);

      const abortHandler = () => {
        killChildGroup("SIGTERM");
        hardKillTimer = setTimeout(() => killChildGroup("SIGKILL"), 5000);
        hardKillTimer.unref?.();
      };

      if (ctx.abortSignal) {
        ctx.abortSignal.addEventListener("abort", abortHandler, { once: true });
      }

      const cleanupListeners = () => {
        clearTimeout(timer);
        if (hardKillTimer) {
          clearTimeout(hardKillTimer);
          hardKillTimer = null;
        }
        if (ctx.abortSignal) {
          ctx.abortSignal.removeEventListener("abort", abortHandler);
        }
      };

      child.on("close", (code) => {
        cleanupListeners();
        appendText(stdoutDecoder.end(), false);
        appendText(stderrDecoder.end(), true);

        const isError = timedOut || (code !== 0 && code !== null);

        const resultJson = JSON.stringify({
          ok: !isError,
          exitCode: code,
          timedOut,
          truncated,
          workspaceDir: displayCwd,
          stdout: stdoutStr.trim(),
          stderr: stderrStr.trim(),
        }, null, 2);

        resolve({
          content: resultJson,
          isError: isError,
        });
      });

      child.on("error", (err) => {
        cleanupListeners();
        resolve({
          content: JSON.stringify({
            ok: false,
            error: err.message,
            workspaceDir: displayCwd,
          }, null, 2),
          isError: true,
        });
      });
    });

  } catch (err: any) {
    return {
      content: JSON.stringify({
        ok: false,
        error: err.message,
      }, null, 2),
      isError: true,
    };
  }
}

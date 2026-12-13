import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  buildInteractiveSandboxSpec,
  collectSensitiveWorkspaceFiles,
  type ResolvedSandboxKind,
} from "./sandbox/index.js";
import { validateWorkspaceDirectory } from "./builtinTools/tools/workspaceUtils.js";

export type TerminalMode = "host" | "sandbox";

export interface TerminalSessionInfo {
  id: string;
  workspaceKey: string;
  mode: TerminalMode;
  sandboxKind?: ResolvedSandboxKind;
  title: string;
  cwd: string;
  createdAt: number;
  alive: boolean;
  exitCode: number | null;
  cols: number;
  rows: number;
  usingPty: boolean;
}

export type TerminalServerEvent =
  | { type: "data"; data: string }
  | { type: "exit"; exitCode: number | null; signal: string | null }
  | { type: "error"; message: string };

interface InternalTerminalSession {
  info: TerminalSessionInfo;
  proc: ChildProcess;
  scrollback: string;
  listeners: Set<(evt: TerminalServerEvent) => void>;
  cleanup?: () => void;
}

const MAX_SESSIONS = 16;
const MAX_SCROLLBACK_CHARS = 64 * 1024;

// Inline zero-native-addon Python3 PTY bridge (stdlib only: json, fcntl, os, pty, select, signal, struct, sys, termios, time).
// Uses newline-delimited JSON control framing on stdin so Escape, fish/xterm OSC/DA1 replies,
// vim keystrokes, and UTF-8 pastes are 100% transparent without escape-prefix buffering stalls.
const PYTHON_PTY_BRIDGE = `
import fcntl, json, os, pty, select, signal, struct, sys, termios, time

cols = int(sys.argv[1])
rows = int(sys.argv[2])
defer_ctty = sys.argv[3] == "1"
cmd = sys.argv[4:]

def set_winsize(fd, r, c, child_pid=None):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except Exception:
        pass
    if child_pid:
        try:
            os.killpg(child_pid, signal.SIGWINCH)
        except Exception:
            pass

if defer_ctty:
    master_fd, slave_fd = pty.openpty()
    set_winsize(master_fd, rows, cols)
    pid = os.fork()
    if pid == 0:
        os.close(master_fd)
        os.dup2(slave_fd, 0)
        os.dup2(slave_fd, 1)
        os.dup2(slave_fd, 2)
        if slave_fd > 2:
            os.close(slave_fd)
        os.execvpe(cmd[0], cmd, os.environ)
    os.close(slave_fd)
else:
    pid, master_fd = pty.fork()
    if pid == 0:
        os.execvpe(cmd[0], cmd, os.environ)
    set_winsize(master_fd, rows, cols, pid)

def write_all(fd, data):
    view = memoryview(data)
    total = 0
    while total < len(view):
        n = os.write(fd, view[total:])
        if n <= 0:
            break
        total += n

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
line_buf = b""
child_exited = False

def terminate_child():
    global child_exited
    if child_exited:
        return
    try:
        done_pid, _ = os.waitpid(pid, os.WNOHANG)
        if done_pid == pid:
            child_exited = True
            return
    except ChildProcessError:
        child_exited = True
        return
    except Exception:
        pass

    def send_sig(sig):
        try:
            pgid = os.getpgid(pid)
            if pgid != os.getpgrp():
                os.killpg(pgid, sig)
                return
        except Exception:
            pass
        try:
            os.kill(pid, sig)
        except Exception:
            pass

    send_sig(signal.SIGTERM)
    deadline = time.monotonic() + 0.3
    while time.monotonic() < deadline:
        try:
            done_pid, _ = os.waitpid(pid, os.WNOHANG)
            if done_pid == pid:
                child_exited = True
                return
        except ChildProcessError:
            child_exited = True
            return
        except Exception:
            break
        time.sleep(0.02)

    send_sig(signal.SIGKILL)
    try:
        os.waitpid(pid, 0)
    except Exception:
        pass
    child_exited = True

def handle_stdin_chunk(chunk):
    global line_buf
    line_buf += chunk
    while b"\\n" in line_buf:
        raw_line, line_buf = line_buf.split(b"\\n", 1)
        if not raw_line:
            continue
        try:
            msg = json.loads(raw_line.decode("utf-8", errors="ignore"))
        except Exception:
            continue
        t = msg.get("t")
        if t == "i":
            data = msg.get("d", "")
            if isinstance(data, str) and data:
                write_all(master_fd, data.encode("utf-8"))
        elif t == "r":
            try:
                c = max(10, min(500, int(msg.get("c", cols))))
                r = max(4, min(200, int(msg.get("r", rows))))
                set_winsize(master_fd, r, c, None if defer_ctty else pid)
            except Exception:
                pass

try:
    while True:
        rlist, _, _ = select.select([master_fd, stdin_fd], [], [], 0.25)
        if master_fd in rlist:
            try:
                out = os.read(master_fd, 8192)
                if not out:
                    break
                write_all(stdout_fd, out)
            except OSError:
                break
        if stdin_fd in rlist:
            try:
                inp = os.read(stdin_fd, 8192)
                if not inp:
                    break
                handle_stdin_chunk(inp)
            except OSError:
                break
        done_pid, status = os.waitpid(pid, os.WNOHANG)
        if done_pid == pid:
            child_exited = True
            while True:
                r2, _, _ = select.select([master_fd], [], [], 0.05)
                if master_fd not in r2:
                    break
                try:
                    out = os.read(master_fd, 8192)
                    if not out:
                        break
                    write_all(stdout_fd, out)
                except OSError:
                    break
            code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
            sys.exit(code if code >= 0 else 1)
finally:
    try:
        os.close(master_fd)
    except Exception:
        pass
    terminate_child()
`;

const STRIPPED_HOST_ENV_KEYS = new Set([
  "BLOMBRAIN_LAUNCH_SECRET",
  "BLOMBRAIN_DESKTOP",
  "BLOMBRAIN_DATA_DIR",
  "BLOMBRAIN_SQLITE_BINDING",
  "BLOMBRAIN_PARENT_WATCH",
  "BLOMBRAIN_MIGRATE_FROM",
  "FRONTEND_DIST",
  "PORT",
  "HOST",
  "APPDIR",
  "APPIMAGE",
  "ARGV0",
  "OWD",
  "GTK_DATA_PREFIX",
  "GTK_THEME",
  "GSETTINGS_SCHEMA_DIR",
  "GI_TYPELIB_PATH",
  "GIO_MODULE_DIR",
  "GIO_EXTRA_MODULES",
  "GTK_EXE_PREFIX",
  "GTK_PATH",
  "GTK_IM_MODULE_FILE",
  "GDK_PIXBUF_MODULE_FILE",
  "PYTHONHOME",
  "PYTHONPATH",
]);

function sanitizePathEnv(rawPath?: string): string {
  const entries: string[] = [];
  const push = (val?: string) => {
    if (!val) return;
    for (const part of val.split(path.delimiter)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      // Reject corrupted PATH entries containing ANSI escapes or control chars
      if (/[\x00-\x1f\x7f]/.test(trimmed)) continue;
      if (process.platform !== "win32" && !trimmed.startsWith("/")) continue;
      if (!entries.includes(trimmed)) entries.push(trimmed);
    }
  };
  push(rawPath);
  if (process.platform !== "win32") {
    push("/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin");
  }
  return entries.join(path.delimiter);
}

function stripAppDirFromColonList(raw: string, appDir?: string): string {
  const parts = raw.split(":").filter((p) => {
    const trimmed = p.trim();
    if (!trimmed) return false;
    if (appDir && trimmed.startsWith(appDir)) return false;
    if (trimmed.includes("/.mount_")) return false;
    return true;
  });
  return parts.join(":");
}

export function buildCleanHostEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const appDir = sourceEnv.APPDIR?.trim();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (STRIPPED_HOST_ENV_KEYS.has(k)) continue;
    if (k === "LD_LIBRARY_PATH" || k === "XDG_DATA_DIRS") {
      const cleaned = stripAppDirFromColonList(v, appDir);
      if (cleaned) env[k] = cleaned;
      continue;
    }
    if (k === "PATH") continue;
    env[k] = v;
  }
  env.PATH = sanitizePathEnv(sourceEnv.PATH);
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "Blombrain";
  return env;
}

let cachedPython3Path: string | null | undefined = undefined;

function detectPython3(): string | null {
  if (cachedPython3Path !== undefined) return cachedPython3Path;
  if (process.platform === "win32") {
    cachedPython3Path = null;
    return null;
  }
  const cleanEnv = buildCleanHostEnv();
  for (const candidate of ["/usr/bin/python3", "/usr/local/bin/python3", "python3"]) {
    try {
      const res = spawnSync(candidate, ["-c", "import json, pty, fcntl, termios"], {
        timeout: 2000,
        env: cleanEnv,
      });
      if (res.status === 0) {
        cachedPython3Path = candidate;
        return candidate;
      }
    } catch { }
  }
  cachedPython3Path = null;
  return null;
}

function resolveHostShell(): { binary: string; args: string[]; label: string } {
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || "cmd.exe";
    return { binary: comspec, args: [], label: path.basename(comspec) };
  }
  const envShell = process.env.SHELL?.trim();
  if (envShell && fs.existsSync(envShell)) {
    return { binary: envShell, args: ["-i"], label: path.basename(envShell) };
  }
  for (const fallback of ["/bin/bash", "/usr/bin/bash", "/bin/zsh", "/bin/sh"]) {
    if (fs.existsSync(fallback)) {
      return { binary: fallback, args: ["-i"], label: path.basename(fallback) };
    }
  }
  return { binary: "/bin/sh", args: ["-i"], label: "sh" };
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch { }
  }
  try {
    process.kill(pid, signal);
  } catch { }
}

class TerminalManager {
  private sessions = new Map<string, InternalTerminalSession>();

  listSessions(workspaceKey?: string): TerminalSessionInfo[] {
    const out: TerminalSessionInfo[] = [];
    for (const s of this.sessions.values()) {
      if (!workspaceKey || s.info.workspaceKey === workspaceKey) {
        out.push({ ...s.info });
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  getSession(id: string): TerminalSessionInfo | null {
    const s = this.sessions.get(id);
    return s ? { ...s.info } : null;
  }

  getScrollback(id: string): string {
    return this.sessions.get(id)?.scrollback ?? "";
  }

  async createSession(params: {
    workspacePath?: string | null;
    mode?: TerminalMode;
    readOnly?: boolean;
    allowNetwork?: boolean;
    cols?: number;
    rows?: number;
  }): Promise<TerminalSessionInfo> {
    if (this.sessions.size >= MAX_SESSIONS) {
      for (const [sid, s] of this.sessions) {
        if (!s.info.alive) this.sessions.delete(sid);
      }
      if (this.sessions.size >= MAX_SESSIONS) {
        throw new Error(`Maximum of ${MAX_SESSIONS} active terminal sessions reached. Close an existing terminal tab first.`);
      }
    }

    const mode: TerminalMode = params.mode === "sandbox" ? "sandbox" : "host";
    const cols = Math.max(20, Math.min(400, Math.round(Number(params.cols) || 100)));
    const rows = Math.max(5, Math.min(120, Math.round(Number(params.rows) || 24)));

    let targetCwd = os.homedir();
    let workspaceKey = "__home__";

    if (params.workspacePath && params.workspacePath.trim()) {
      const validated = validateWorkspaceDirectory(params.workspacePath);
      if (!validated.ok) {
        throw new Error(validated.error);
      }
      targetCwd = validated.realPath;
      workspaceKey = validated.realPath;
    }

    let spawnBinary: string;
    let spawnArgs: string[];
    let spawnCwd: string;
    let spawnEnv: Record<string, string>;
    let deferCtty = false;
    let cleanup: (() => void) | undefined;
    let title: string;
    let sandboxKind: ResolvedSandboxKind | undefined;

    if (mode === "sandbox") {
      if (workspaceKey === "__home__") {
        throw new Error("Attach a project workspace before launching a sandboxed terminal.");
      }
      const maskedRelPaths = collectSensitiveWorkspaceFiles(targetCwd);
      const built = await buildInteractiveSandboxSpec({
        workspaceRoot: targetCwd,
        readOnly: Boolean(params.readOnly),
        allowNetwork: Boolean(params.allowNetwork),
        maskedRelPaths,
      });
      if ("error" in built) {
        throw new Error(built.error);
      }
      spawnBinary = built.spec.binary;
      spawnArgs = built.spec.args;
      spawnCwd = built.spec.cwd;
      spawnEnv = { ...built.spec.env, TERM: "xterm-256color" };
      deferCtty = Boolean(built.spec.deferCtty);
      cleanup = built.spec.cleanup;
      sandboxKind = built.kind;
      title = `sandbox (${built.kind})`;
    } else {
      const hostShell = resolveHostShell();
      spawnBinary = hostShell.binary;
      spawnArgs = hostShell.args;
      spawnCwd = targetCwd;
      spawnEnv = buildCleanHostEnv();
      title = hostShell.label;
    }

    const python3 = detectPython3();
    const usingPty = Boolean(python3);
    const proc = usingPty
      ? spawn(
          python3!,
          [
            "-u",
            "-c",
            PYTHON_PTY_BRIDGE,
            String(cols),
            String(rows),
            deferCtty ? "1" : "0",
            spawnBinary,
            ...spawnArgs,
          ],
          {
            cwd: spawnCwd,
            env: spawnEnv,
            stdio: ["pipe", "pipe", "pipe"],
            detached: process.platform !== "win32",
          }
        )
      : spawn(spawnBinary, spawnArgs, {
          cwd: spawnCwd,
          env: spawnEnv,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
        });

    const id = crypto.randomUUID();
    const info: TerminalSessionInfo = {
      id,
      workspaceKey,
      mode,
      sandboxKind,
      title,
      cwd: targetCwd,
      createdAt: Date.now(),
      alive: true,
      exitCode: null,
      cols,
      rows,
      usingPty,
    };

    const internal: InternalTerminalSession = {
      info,
      proc,
      scrollback: "",
      listeners: new Set(),
      cleanup,
    };

    const emit = (evt: TerminalServerEvent) => {
      for (const listener of internal.listeners) {
        try {
          listener(evt);
        } catch { }
      }
    };

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const appendText = (text: string) => {
      if (!text) return;
      internal.scrollback += text;
      if (internal.scrollback.length > MAX_SCROLLBACK_CHARS) {
        internal.scrollback = internal.scrollback.slice(-MAX_SCROLLBACK_CHARS);
      }
      emit({ type: "data", data: text });
    };

    proc.stdout?.on("data", (chunk: Buffer) => appendText(stdoutDecoder.write(chunk)));
    proc.stderr?.on("data", (chunk: Buffer) => appendText(stderrDecoder.write(chunk)));

    proc.on("error", (err) => {
      internal.info.alive = false;
      emit({ type: "error", message: err.message });
    });

    proc.on("close", (code, signal) => {
      appendText(stdoutDecoder.end());
      appendText(stderrDecoder.end());
      internal.info.alive = false;
      internal.info.exitCode = code ?? null;
      internal.cleanup?.();
      internal.cleanup = undefined;
      emit({ type: "exit", exitCode: code ?? null, signal: signal ?? null });
    });

    this.sessions.set(id, internal);
    return { ...info };
  }

  subscribe(id: string, listener: (evt: TerminalServerEvent) => void): () => void {
    const s = this.sessions.get(id);
    if (!s) return () => {};
    s.listeners.add(listener);
    return () => {
      s.listeners.delete(listener);
    };
  }

  writeInput(id: string, data: string): boolean {
    const s = this.sessions.get(id);
    if (!s || !s.info.alive || !s.proc.stdin || s.proc.stdin.destroyed) return false;
    try {
      if (s.info.usingPty) {
        s.proc.stdin.write(`${JSON.stringify({ t: "i", d: data })}\n`, "utf-8");
      } else {
        s.proc.stdin.write(data, "utf-8");
      }
      return true;
    } catch {
      return false;
    }
  }

  resize(id: string, cols: number, rows: number): boolean {
    const s = this.sessions.get(id);
    if (!s || !s.info.alive) return false;
    const safeCols = Math.max(10, Math.min(500, Math.round(cols)));
    const safeRows = Math.max(4, Math.min(200, Math.round(rows)));
    s.info.cols = safeCols;
    s.info.rows = safeRows;
    if (s.info.usingPty && s.proc.stdin && !s.proc.stdin.destroyed) {
      try {
        s.proc.stdin.write(`${JSON.stringify({ t: "r", c: safeCols, r: safeRows })}\n`, "utf-8");
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }

  clearScrollback(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    s.scrollback = "";
    return true;
  }

  killSession(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    if (s.info.alive) {
      killProcessGroup(s.proc.pid, "SIGTERM");
      setTimeout(() => {
        if (s.info.alive) {
          killProcessGroup(s.proc.pid, "SIGKILL");
        }
      }, 1200).unref();
    }
    s.cleanup?.();
    s.cleanup = undefined;
    this.sessions.delete(id);
    return true;
  }

  killAllSessions() {
    for (const id of Array.from(this.sessions.keys())) {
      this.killSession(id);
    }
  }
}

export const terminalManager = new TerminalManager();

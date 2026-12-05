import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  SandboxExecOptions,
  SandboxInteractiveShellOptions,
  SandboxProvider,
  SandboxProviderAvailability,
  SandboxSpawnSpec,
} from "./types.js";

function escapeSbString(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildSeatbeltProfile(opts: {
  workspaceRoot: string;
  isolatedTmpDir: string;
  readOnly: boolean;
  allowNetwork: boolean;
  maskedRelPaths: string[];
}): string {
  const ws = escapeSbString(path.resolve(opts.workspaceRoot));
  const tmp = escapeSbString(path.resolve(opts.isolatedTmpDir));

  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec* process-fork sysctl-read mach-lookup signal)",
    "(allow file-read-metadata)",
    `(allow file-read* (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library") (subpath "/private/etc") (subpath "/etc") (subpath "/dev") (subpath "${tmp}") (subpath "${ws}"))`,
    `(allow file-write* (subpath "${tmp}") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty"))`,
  ];

  if (!opts.readOnly) {
    lines.push(`(allow file-write* (subpath "${ws}"))`);
  }

  // Explicitly deny reads and writes on sensitive workspace files (.env, keys, etc.)
  for (const rel of opts.maskedRelPaths) {
    const cleanRel = rel.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleanRel || cleanRel.includes("..")) continue;
    const absTarget = escapeSbString(path.resolve(opts.workspaceRoot, cleanRel));
    lines.push(`(deny file-read* file-write* (literal "${absTarget}"))`);
  }

  if (opts.allowNetwork) {
    lines.push("(allow network*)");
  } else {
    lines.push("(deny network*)");
  }

  return lines.join("\n") + "\n";
}

export class SeatbeltSandboxProvider implements SandboxProvider {
  readonly kind = "seatbelt" as const;

  async detect(): Promise<SandboxProviderAvailability> {
    if (process.platform !== "darwin") {
      return { available: false, detail: "Seatbelt (sandbox-exec) is macOS-only." };
    }
    try {
      fs.accessSync("/usr/bin/sandbox-exec", fs.constants.X_OK);
      return { available: true, detail: "macOS Seatbelt active (/usr/bin/sandbox-exec)" };
    } catch {
      return { available: false, detail: "/usr/bin/sandbox-exec not found." };
    }
  }

  private prepareTempFiles(opts: {
    workspaceRoot: string;
    readOnly: boolean;
    allowNetwork: boolean;
    persistentTmpDir?: string;
    maskedRelPaths: string[];
  }) {
    const isPersistent = Boolean(opts.persistentTmpDir);
    const sessionDir = isPersistent
      ? path.resolve(opts.persistentTmpDir!)
      : fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-sb-"));
    const isolatedTmpDir = isPersistent ? sessionDir : path.join(sessionDir, "tmp");
    const isolatedHomeDir = path.join(sessionDir, "home");
    fs.mkdirSync(isolatedTmpDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(isolatedHomeDir, { recursive: true, mode: 0o700 });

    const profilePath = path.join(
      os.tmpdir(),
      `blombrain-policy-${crypto.randomBytes(6).toString("hex")}.sb`,
    );
    const profile = buildSeatbeltProfile({
      workspaceRoot: opts.workspaceRoot,
      isolatedTmpDir: sessionDir,
      readOnly: opts.readOnly,
      allowNetwork: opts.allowNetwork,
      maskedRelPaths: opts.maskedRelPaths,
    });
    fs.writeFileSync(profilePath, profile, { encoding: "utf-8", mode: 0o600 });

    const cleanup = () => {
      try {
        fs.rmSync(profilePath, { force: true });
      } catch { }
      if (!isPersistent) {
        try {
          fs.rmSync(sessionDir, { recursive: true, force: true });
        } catch { }
      }
    };

    return { profilePath, isolatedTmpDir, isolatedHomeDir, cleanup };
  }

  buildExecSpec(opts: SandboxExecOptions): SandboxSpawnSpec {
    const { profilePath, isolatedTmpDir, isolatedHomeDir, cleanup } = this.prepareTempFiles(opts);
    const targetCwd =
      opts.relCwd && opts.relCwd !== "."
        ? path.resolve(opts.workspaceRoot, opts.relCwd)
        : path.resolve(opts.workspaceRoot);

    const cpuLimit = Math.max(10, Math.min(opts.timeoutSec + 10, 600));
    const shellWrapper = `ulimit -f 204800 2>/dev/null || true; ulimit -n 512 2>/dev/null || true; ulimit -t ${cpuLimit} 2>/dev/null || true; eval "$1"`;

    return {
      binary: "/usr/bin/sandbox-exec",
      args: ["-f", profilePath, "/bin/sh", "-c", shellWrapper, "--", opts.command],
      cwd: targetCwd,
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: isolatedHomeDir,
        TMPDIR: isolatedTmpDir,
        LANG: "C.UTF-8",
        TERM: "dumb",
        CI: "1",
        NO_COLOR: "1",
      },
      cleanup,
    };
  }

  buildInteractiveShellSpec(opts: SandboxInteractiveShellOptions): SandboxSpawnSpec {
    const { profilePath, isolatedTmpDir, isolatedHomeDir, cleanup } = this.prepareTempFiles(opts);
    return {
      binary: "/usr/bin/sandbox-exec",
      args: ["-f", profilePath, "/bin/bash", "--norc", "--noprofile", "-i"],
      cwd: path.resolve(opts.workspaceRoot),
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: isolatedHomeDir,
        TMPDIR: isolatedTmpDir,
        LANG: "C.UTF-8",
        TERM: "xterm-256color",
        PS1: "\\[\\033[1;33m\\]sandbox\\[\\033[0m\\]:\\[\\033[1;34m\\]\\w\\[\\033[0m\\]\\$ ",
      },
      cleanup,
    };
  }
}

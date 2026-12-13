import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  SandboxExecOptions,
  SandboxInteractiveShellOptions,
  SandboxProvider,
  SandboxProviderAvailability,
  SandboxSpawnSpec,
} from "./types.js";

const DEFAULT_DOCKER_IMAGE = "alpine:3.21";
const SAFE_DOCKER_IMAGE_RX = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,180}$/;

export function sanitizeDockerImage(raw?: string | null): string {
  const trimmed = (raw || "").trim();
  if (trimmed && SAFE_DOCKER_IMAGE_RX.test(trimmed)) {
    return trimmed;
  }
  return DEFAULT_DOCKER_IMAGE;
}

function buildCommonDockerArgs(opts: {
  workspaceRoot: string;
  relCwd: string;
  readOnly: boolean;
  allowNetwork: boolean;
  dockerImage?: string;
  persistentTmpDir?: string;
  maskedRelPaths: string[];
  interactive: boolean;
}): string[] {
  const rootReal = path.resolve(opts.workspaceRoot);
  const containerCwd =
    opts.relCwd && opts.relCwd !== "."
      ? path.posix.join("/workspace", opts.relCwd.replace(/\\/g, "/"))
      : "/workspace";

  const tmpArgs: string[] = [];
  if (opts.persistentTmpDir) {
    const resolvedTmp = path.resolve(opts.persistentTmpDir);
    fs.mkdirSync(path.join(resolvedTmp, "home"), { recursive: true, mode: 0o700 });
    tmpArgs.push("-v", `${resolvedTmp}:/tmp:rw`);
  } else {
    tmpArgs.push("--tmpfs", "/tmp:rw,nosuid,size=128m");
  }

  const args: string[] = [
    "run",
    "--rm",
    "--init",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=128",
    "--memory=512m",
    ...tmpArgs,
  ];

  if (opts.interactive) {
    args.push("-i", "-t");
  }

  // Run as current host UID:GID on POSIX so files created in /workspace are owned by the user
  if (typeof process.getuid === "function" && typeof process.getgid === "function") {
    args.push("--user", `${process.getuid()}:${process.getgid()}`);
  }

  if (!opts.allowNetwork) {
    args.push("--network=none");
  }

  args.push("-v", `${rootReal}:/workspace:${opts.readOnly ? "ro" : "rw"}`);

  // Mask sensitive files (.env, private keys, etc.) with /dev/null on POSIX hosts
  if (process.platform !== "win32") {
    for (const rel of opts.maskedRelPaths) {
      const cleanRel = rel.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!cleanRel || cleanRel.includes("..")) continue;
      const containerTarget = path.posix.join("/workspace", cleanRel);
      args.push("-v", `/dev/null:${containerTarget}:ro`);
    }
  }

  args.push(
    "-w",
    containerCwd,
    "-e",
    "HOME=/tmp",
    "-e",
    "TMPDIR=/tmp",
    "-e",
    "LANG=C.UTF-8",
    "-e",
    `TERM=${opts.interactive ? "xterm-256color" : "dumb"}`
  );

  if (!opts.interactive) {
    args.push("-e", "CI=1", "-e", "NO_COLOR=1");
  } else {
    args.push("-e", "PS1=sandbox:\\w$ ");
  }

  args.push(sanitizeDockerImage(opts.dockerImage));
  return args;
}

const PRESERVED_DOCKER_ENV_KEYS = [
  "HOME",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "XDG_RUNTIME_DIR",
] as const;

function buildDockerSpawnEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
  };
  for (const key of PRESERVED_DOCKER_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined && val !== "") {
      env[key] = val;
    }
  }
  return env;
}

export class DockerSandboxProvider implements SandboxProvider {
  readonly kind = "docker" as const;

  async detect(): Promise<SandboxProviderAvailability> {
    return await new Promise<SandboxProviderAvailability>((resolve) => {
      execFile(
        "docker",
        ["info", "--format", "{{.ServerVersion}}"],
        { timeout: 2500 },
        (err, stdout, stderr) => {
          if (err) {
            const msg = (stderr || err.message || "").trim();
            resolve({
              available: false,
              detail: msg
                ? `Docker unavailable: ${msg.slice(0, 160)}`
                : "Docker daemon is not running or docker CLI is not installed.",
            });
          } else {
            const ver = stdout.trim();
            resolve({
              available: true,
              detail: ver ? `Docker daemon active (v${ver})` : "Docker daemon active",
            });
          }
        }
      );
    });
  }

  buildExecSpec(opts: SandboxExecOptions): SandboxSpawnSpec {
    const common = buildCommonDockerArgs({
      workspaceRoot: opts.workspaceRoot,
      relCwd: opts.relCwd,
      readOnly: opts.readOnly,
      allowNetwork: opts.allowNetwork,
      dockerImage: opts.dockerImage,
      persistentTmpDir: opts.persistentTmpDir,
      maskedRelPaths: opts.maskedRelPaths,
      interactive: false,
    });
    return {
      binary: "docker",
      args: [...common, "sh", "-c", opts.command],
      cwd: opts.workspaceRoot,
      env: buildDockerSpawnEnv(),
    };
  }

  buildInteractiveShellSpec(opts: SandboxInteractiveShellOptions): SandboxSpawnSpec {
    const common = buildCommonDockerArgs({
      workspaceRoot: opts.workspaceRoot,
      relCwd: ".",
      readOnly: opts.readOnly,
      allowNetwork: opts.allowNetwork,
      dockerImage: opts.dockerImage,
      persistentTmpDir: opts.persistentTmpDir,
      maskedRelPaths: opts.maskedRelPaths,
      interactive: true,
    });
    return {
      binary: "docker",
      args: [...common, "sh", "-i"],
      cwd: opts.workspaceRoot,
      env: buildDockerSpawnEnv(),
    };
  }
}

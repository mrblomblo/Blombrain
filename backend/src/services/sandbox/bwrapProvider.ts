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

const SYSTEM_TOP_DIRS = ["/usr", "/bin", "/sbin", "/lib", "/lib64"];

const OPTIONAL_RO_ETC_PATHS = [
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/host.conf",
  "/etc/gai.conf",
  "/etc/nsswitch.conf",
  "/etc/alternatives",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/localtime",
  "/etc/passwd",
  "/etc/group",
  "/etc/protocols",
  "/etc/services",
  "/etc/mime.types",
  "/etc/terminfo",
];

function buildOsRootfsArgs(): string[] {
  const args: string[] = [];

  for (const p of SYSTEM_TOP_DIRS) {
    try {
      const lst = fs.lstatSync(p);
      if (lst.isSymbolicLink()) {
        args.push("--symlink", fs.readlinkSync(p), p);
      } else if (lst.isDirectory()) {
        args.push("--ro-bind", p, p);
      }
    } catch {
      // Path not present on this distro
    }
  }

  for (const etcPath of OPTIONAL_RO_ETC_PATHS) {
    try {
      // Resolve symlinks (e.g. /etc/resolv.conf -> /run/systemd/resolve/stub-resolv.conf)
      // so bwrap binds the real target content at the expected /etc path without mounting /run.
      const real = fs.realpathSync(etcPath);
      args.push("--ro-bind", real, etcPath);
    } catch {
      // Optional path missing or dangling symlink
    }
  }

  return args;
}

function findSetsidBinary(): string | null {
  for (const c of ["/usr/bin/setsid", "/bin/setsid"]) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch { }
  }
  return null;
}

function buildCommonBwrapArgs(opts: {
  workspaceRoot: string;
  relCwd: string;
  readOnly: boolean;
  allowNetwork: boolean;
  persistentTmpDir?: string;
  maskedRelPaths: string[];
  interactive: boolean;
  unsharePid?: boolean;
  newSession?: boolean;
}): string[] {
  const rootReal = path.resolve(opts.workspaceRoot);
  const containerCwd =
    opts.relCwd && opts.relCwd !== "."
      ? path.posix.join("/workspace", opts.relCwd.replace(/\\/g, "/"))
      : "/workspace";

  const tmpMountArgs: string[] = [];
  if (opts.persistentTmpDir) {
    const resolvedTmp = path.resolve(opts.persistentTmpDir);
    fs.mkdirSync(path.join(resolvedTmp, "home"), { recursive: true, mode: 0o700 });
    tmpMountArgs.push("--bind", resolvedTmp, "/tmp");
  } else {
    tmpMountArgs.push("--tmpfs", "/tmp", "--dir", "/tmp/home");
  }

  const args: string[] = [
    ...buildOsRootfsArgs(),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    ...tmpMountArgs,
    ...(opts.unsharePid !== false ? ["--unshare-pid"] : []),
    "--unshare-ipc",
    "--unshare-uts",
    "--die-with-parent",
    ...(opts.newSession !== false ? ["--new-session"] : []),
  ];

  if (!opts.allowNetwork) {
    args.push("--unshare-net");
  } else {
    // Allow glibc nss-resolve (used by systemd-resolved on Arch/Fedora/Ubuntu/etc.) to
    // resolve DNS when network access is explicitly enabled, without mounting all of /run.
    // Intentionally omitted when allowNetwork is false to prevent DNS exfiltration over IPC.
    const resolveSocket = "/run/systemd/resolve/io.systemd.Resolve";
    try {
      if (fs.existsSync(resolveSocket)) {
        args.push("--ro-bind", resolveSocket, resolveSocket);
      }
    } catch { }
  }

  // Mount workspace read-write or read-only at /workspace
  args.push(opts.readOnly ? "--ro-bind" : "--bind", rootReal, "/workspace");

  // Mask sensitive workspace files (.env, private keys, etc.) with /dev/null
  for (const rel of opts.maskedRelPaths) {
    const cleanRel = rel.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleanRel || cleanRel.includes("..")) continue;
    const containerTarget = path.posix.join("/workspace", cleanRel);
    args.push("--ro-bind", "/dev/null", containerTarget);
  }

  args.push("--chdir", containerCwd);
  args.push("--clearenv");
  args.push(
    "--setenv",
    "PATH",
    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "--setenv",
    "HOME",
    "/tmp/home",
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "LC_ALL",
    "C.UTF-8",
    "--setenv",
    "TERM",
    opts.interactive ? "xterm-256color" : "dumb"
  );

  if (!opts.interactive) {
    args.push("--setenv", "CI", "1", "--setenv", "NO_COLOR", "1");
  } else {
    args.push("--setenv", "PS1", "\\[\\033[1;33m\\]sandbox\\[\\033[0m\\]:\\[\\033[1;34m\\]\\w\\[\\033[0m\\]\\$ ");
  }

  return args;
}

function findBwrapBinary(): string | null {
  const candidates = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch { }
  }
  return null;
}

export class BwrapSandboxProvider implements SandboxProvider {
  readonly kind = "bwrap" as const;

  async detect(): Promise<SandboxProviderAvailability> {
    if (process.platform !== "linux") {
      return { available: false, detail: "Bubblewrap (bwrap) is Linux-only." };
    }
    const bin = findBwrapBinary();
    if (!bin) {
      return {
        available: false,
        detail: "bwrap binary not found. Install bubblewrap (e.g. pacman -S bubblewrap or apt install bubblewrap).",
      };
    }

    // Run a fast probe to verify unprivileged user namespaces are allowed by kernel/AppArmor
    const probeArgs = [
      ...buildOsRootfsArgs(),
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--unshare-pid",
      "--unshare-net",
      "--die-with-parent",
      "--",
      "/bin/sh",
      "-c",
      "true",
    ];

    return await new Promise<SandboxProviderAvailability>((resolve) => {
      execFile(bin, probeArgs, { timeout: 3000 }, (err, _stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || "").trim();
          resolve({
            available: false,
            detail: `bwrap probe failed (kernel/AppArmor user namespaces may be restricted): ${msg.slice(0, 200)}`,
          });
        } else {
          resolve({ available: true, detail: `Bubblewrap active (${bin})` });
        }
      });
    });
  }

  buildExecSpec(opts: SandboxExecOptions): SandboxSpawnSpec {
    const bin = findBwrapBinary() || "bwrap";
    const commonArgs = buildCommonBwrapArgs({
      workspaceRoot: opts.workspaceRoot,
      relCwd: opts.relCwd,
      readOnly: opts.readOnly,
      allowNetwork: opts.allowNetwork,
      persistentTmpDir: opts.persistentTmpDir,
      maskedRelPaths: opts.maskedRelPaths,
      interactive: false,
    });

    // Apply defensive resource limits inside the sandbox before evaluating user command:
    // -f 204800 (100 MB max file size), -n 1024 (max open fds), -t cpu time limit.
    // Note: intentionally omit `ulimit -u` (RLIMIT_NPROC) because on Linux RLIMIT_NPROC is
    // counted per-UID across the entire host session, so a low limit breaks fork()/threads
    // whenever the user's desktop already has >128 processes/threads.
    const cpuLimit = Math.max(10, Math.min(opts.timeoutSec + 10, 600));
    const shellWrapper = `ulimit -f 204800 2>/dev/null || true; ulimit -n 1024 2>/dev/null || true; ulimit -t ${cpuLimit} 2>/dev/null || true; eval "$1"`;

    const shellBin = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
    return {
      binary: bin,
      args: [...commonArgs, "--", shellBin, "-c", shellWrapper, "--", opts.command],
      cwd: opts.workspaceRoot,
      env: {},
    };
  }

  buildInteractiveShellSpec(opts: SandboxInteractiveShellOptions): SandboxSpawnSpec {
    const bin = findBwrapBinary() || "bwrap";
    const setsidBin = findSetsidBinary();
    const useSetsidInPidNs = Boolean(setsidBin);

    const commonArgs = buildCommonBwrapArgs({
      workspaceRoot: opts.workspaceRoot,
      relCwd: ".",
      readOnly: opts.readOnly,
      allowNetwork: opts.allowNetwork,
      persistentTmpDir: opts.persistentTmpDir,
      maskedRelPaths: opts.maskedRelPaths,
      interactive: true,
      // Omit --new-session for interactive PTYs: bwrap's --new-session detaches the controlling
      // terminal, causing bash to print "cannot set terminal process group: Inappropriate ioctl".
      // When setsid is available, keep --unshare-pid and let `setsid -w -c` claim the PTY ctty
      // cleanly inside the new PID namespace.
      unsharePid: useSetsidInPidNs,
      newSession: false,
    });
    const shellBin = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
    const shellArgs = shellBin.endsWith("bash") ? ["--norc", "--noprofile", "-i"] : ["-i"];
    const innerCmd = useSetsidInPidNs
      ? [setsidBin!, "-w", "-c", shellBin, ...shellArgs]
      : [shellBin, ...shellArgs];

    return {
      binary: bin,
      args: [...commonArgs, "--", ...innerCmd],
      cwd: opts.workspaceRoot,
      env: {},
      deferCtty: useSetsidInPidNs,
    };
  }
}

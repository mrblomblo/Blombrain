import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import db, { DATA_DIR } from "../../db.js";
import { BwrapSandboxProvider } from "./bwrapProvider.js";
import { DockerSandboxProvider, sanitizeDockerImage } from "./dockerProvider.js";
import { SeatbeltSandboxProvider } from "./seatbeltProvider.js";
import type {
  ResolvedSandboxKind,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxInteractiveShellOptions,
  SandboxProvider,
  SandboxProviderAvailability,
  SandboxProviderPreference,
  SandboxSpawnSpec,
  SandboxStatus,
} from "./types.js";

export * from "./types.js";
export * from "./readOnlyClassifier.js";
export * from "./sensitiveFiles.js";
export { sanitizeDockerImage } from "./dockerProvider.js";

const bwrapProvider = new BwrapSandboxProvider();
const seatbeltProvider = new SeatbeltSandboxProvider();
const dockerProvider = new DockerSandboxProvider();

const PROVIDER_MAP: Record<"bwrap" | "seatbelt" | "docker", SandboxProvider> = {
  bwrap: bwrapProvider,
  seatbelt: seatbeltProvider,
  docker: dockerProvider,
};

let cachedDetection:
  | {
      at: number;
      results: {
        bwrap: SandboxProviderAvailability;
        seatbelt: SandboxProviderAvailability;
        docker: SandboxProviderAvailability;
      };
    }
  | null = null;

const DETECT_CACHE_TTL_MS = 30_000;

export function sanitizeSandboxSessionKey(rawKey: string): string {
  const cleaned = rawKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 96);
  return cleaned || "default";
}

function getSandboxTmpBaseDir(): string {
  return path.join(DATA_DIR, "sandbox-tmp");
}

/**
 * Ensures a persistent, conversation-scoped directory to mount as `/tmp` (and `/tmp/home`)
 * inside sandboxed `workspace_run` invocations so temporary files and package caches survive
 * across consecutive commands within the same conversation while remaining isolated from the host.
 */
export function ensureConversationSandboxTmpDir(conversationId?: string | null): string | undefined {
  if (!conversationId || !conversationId.trim()) return undefined;
  const base = getSandboxTmpBaseDir();
  const safeKey = sanitizeSandboxSessionKey(conversationId.trim());
  const dir = path.join(base, safeKey);
  fs.mkdirSync(path.join(dir, "home"), { recursive: true, mode: 0o700 });
  return dir;
}

export function removeConversationSandboxTmpDir(conversationId?: string | null): void {
  if (!conversationId || !conversationId.trim()) return;
  const base = getSandboxTmpBaseDir();
  const safeKey = sanitizeSandboxSessionKey(conversationId.trim());
  const dir = path.join(base, safeKey);
  try {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch { }
}

export function pruneOrphanedSandboxTmpDirs(maxAgeMs: number = 14 * 24 * 60 * 60 * 1000): void {
  const base = getSandboxTmpBaseDir();
  if (!fs.existsSync(base)) return;
  try {
    const existingConvIds = new Set(
      (db.prepare("SELECT id FROM conversations").all() as Array<{ id: string }>).map((r) =>
        sanitizeSandboxSessionKey(r.id),
      ),
    );
    const now = Date.now();
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(base, entry.name);
      try {
        const st = fs.statSync(fullPath);
        const isOrphan = !existingConvIds.has(entry.name);
        const isExpired = now - st.mtimeMs > maxAgeMs;
        if (isOrphan || isExpired) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        }
      } catch { }
    }
  } catch { }
}

export function clearSandboxDetectionCache() {
  cachedDetection = null;
}

export async function detectAllSandboxProviders(forceRefresh = false) {
  if (!forceRefresh && cachedDetection && Date.now() - cachedDetection.at < DETECT_CACHE_TTL_MS) {
    return cachedDetection.results;
  }
  const [bwrap, seatbelt, docker] = await Promise.all([
    bwrapProvider.detect(),
    seatbeltProvider.detect(),
    dockerProvider.detect(),
  ]);
  const results = { bwrap, seatbelt, docker };
  cachedDetection = { at: Date.now(), results };
  return results;
}

export interface SandboxSettings {
  provider: SandboxProviderPreference;
  dockerImage: string;
  allowUnsandboxedFallback: boolean;
}

export function normalizeSandboxProviderPreference(raw?: string | null): SandboxProviderPreference {
  if (raw === "bwrap" || raw === "seatbelt" || raw === "docker") return raw;
  return "auto";
}

export function getSandboxSettingsFromDb(): SandboxSettings {
  try {
    const row = db
      .prepare(
        "SELECT sandbox_provider, sandbox_docker_image, sandbox_allow_unsandboxed FROM global_settings WHERE id = 'default'"
      )
      .get() as any;
    return {
      provider: normalizeSandboxProviderPreference(row?.sandbox_provider),
      dockerImage: sanitizeDockerImage(row?.sandbox_docker_image),
      allowUnsandboxedFallback: Boolean(row?.sandbox_allow_unsandboxed),
    };
  } catch {
    return {
      provider: "auto",
      dockerImage: "alpine:3.21",
      allowUnsandboxedFallback: false,
    };
  }
}

export async function resolveActiveSandbox(
  settingsOverride?: Partial<SandboxSettings>,
  forceRefresh = false
): Promise<{
  provider: SandboxProvider | null;
  kind: ResolvedSandboxKind | null;
  detail: string;
  providers: {
    bwrap: SandboxProviderAvailability;
    seatbelt: SandboxProviderAvailability;
    docker: SandboxProviderAvailability;
  };
}> {
  const dbSettings = getSandboxSettingsFromDb();
  const pref = settingsOverride?.provider ?? dbSettings.provider;
  const allowUnsandboxed =
    settingsOverride?.allowUnsandboxedFallback ?? dbSettings.allowUnsandboxedFallback;

  const providers = await detectAllSandboxProviders(forceRefresh);

  const tryKind = (k: "bwrap" | "seatbelt" | "docker") => {
    if (providers[k].available) {
      return {
        provider: PROVIDER_MAP[k],
        kind: k as ResolvedSandboxKind,
        detail: providers[k].detail,
        providers,
      };
    }
    return null;
  };

  if (pref !== "auto") {
    const picked = tryKind(pref);
    if (picked) return picked;
    if (allowUnsandboxed) {
      return {
        provider: null,
        kind: "unsandboxed",
        detail: `Configured sandbox '${pref}' is unavailable (${providers[pref].detail}); unsandboxed fallback is explicitly enabled.`,
        providers,
      };
    }
    return {
      provider: null,
      kind: null,
      detail: `Configured sandbox '${pref}' is unavailable: ${providers[pref].detail}`,
      providers,
    };
  }

  // Auto priority by OS: Linux -> bwrap then docker; macOS -> seatbelt then docker; Windows -> docker
  const order: Array<"bwrap" | "seatbelt" | "docker"> =
    process.platform === "linux"
      ? ["bwrap", "docker"]
      : process.platform === "darwin"
        ? ["seatbelt", "docker"]
        : ["docker"];

  for (const k of order) {
    const picked = tryKind(k);
    if (picked) return picked;
  }

  const reasons = order.map((k) => `${k}: ${providers[k].detail}`).join("; ");
  if (allowUnsandboxed) {
    return {
      provider: null,
      kind: "unsandboxed",
      detail: `No OS/container sandbox available (${reasons}); unsandboxed fallback is explicitly enabled.`,
      providers,
    };
  }

  return {
    provider: null,
    kind: null,
    detail: `No working sandbox found (${reasons}). Install bubblewrap (Linux), use macOS sandbox-exec, start Docker, or explicitly enable unsandboxed fallback in Settings.`,
    providers,
  };
}

export async function getSandboxStatus(forceRefresh = false): Promise<SandboxStatus> {
  const settings = getSandboxSettingsFromDb();
  const resolved = await resolveActiveSandbox(settings, forceRefresh);
  return {
    platform: process.platform,
    configuredProvider: settings.provider,
    dockerImage: settings.dockerImage,
    allowUnsandboxedFallback: settings.allowUnsandboxedFallback,
    activeKind: resolved.kind,
    available: resolved.kind !== null,
    detail: resolved.detail,
    providers: resolved.providers,
  };
}

function buildUnsandboxedExecSpec(opts: SandboxExecOptions): SandboxSpawnSpec {
  const targetCwd =
    opts.relCwd && opts.relCwd !== "."
      ? path.resolve(opts.workspaceRoot, opts.relCwd)
      : path.resolve(opts.workspaceRoot);

  const safeEnv: Record<string, string> = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME || "/tmp",
    TMPDIR: process.env.TMPDIR || "/tmp",
    LANG: process.env.LANG || "C.UTF-8",
    TERM: "dumb",
    CI: "1",
    NO_COLOR: "1",
  };

  if (process.platform === "win32") {
    return {
      binary: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", opts.command],
      cwd: targetCwd,
      env: safeEnv,
    };
  }
  return {
    binary: "/bin/sh",
    args: ["-c", opts.command],
    cwd: targetCwd,
    env: safeEnv,
  };
}

function killProcessTree(pid: number | undefined, signal: NodeJS.Signals) {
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

export async function buildInteractiveSandboxSpec(
  opts: SandboxInteractiveShellOptions,
  settingsOverride?: Partial<SandboxSettings>
): Promise<{ spec: SandboxSpawnSpec; kind: ResolvedSandboxKind } | { error: string }> {
  const settings = { ...getSandboxSettingsFromDb(), ...settingsOverride };
  const resolved = await resolveActiveSandbox(settings);
  if (!resolved.provider) {
    return { error: resolved.detail };
  }
  const spec = resolved.provider.buildInteractiveShellSpec({
    ...opts,
    dockerImage: opts.dockerImage || settings.dockerImage,
  });
  return { spec, kind: resolved.provider.kind };
}

export async function executeInSandbox(
  opts: SandboxExecOptions,
  settingsOverride?: Partial<SandboxSettings>
): Promise<SandboxExecResult> {
  const settings = { ...getSandboxSettingsFromDb(), ...settingsOverride };
  const resolved = await resolveActiveSandbox(settings);

  if (!resolved.kind) {
    throw new Error(resolved.detail);
  }

  const spawnSpec: SandboxSpawnSpec = resolved.provider
    ? resolved.provider.buildExecSpec({
        ...opts,
        dockerImage: opts.dockerImage || settings.dockerImage,
      })
    : buildUnsandboxedExecSpec(opts);

  const MAX_OUTPUT_BYTES = 64 * 1024;
  let stdout = "";
  let stderr = "";
  let totalBytes = 0;
  let timedOut = false;
  let aborted = false;

  return await new Promise<SandboxExecResult>((resolve, reject) => {
    let settled = false;
    const finish = (res: SandboxExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.abortSignal?.removeEventListener("abort", onAbort);
      spawnSpec.cleanup?.();
      resolve(res);
    };

    const child = spawn(spawnSpec.binary, spawnSpec.args, {
      cwd: spawnSpec.cwd,
      env: spawnSpec.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    const terminateChild = () => {
      killProcessTree(child.pid, "SIGTERM");
      setTimeout(() => {
        killProcessTree(child.pid, "SIGKILL");
      }, 1500).unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, Math.max(1, opts.timeoutSec) * 1000);

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };
    if (opts.abortSignal?.aborted) {
      onAbort();
    } else {
      opts.abortSignal?.addEventListener("abort", onAbort, { once: true });
    }

    const appendOutput = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const str = chunk.toString("utf-8");
      const remaining = MAX_OUTPUT_BYTES - totalBytes;
      if (remaining > 0) {
        const slice = str.slice(0, remaining);
        if (stream === "stdout") stdout += slice;
        else stderr += slice;
        totalBytes += Buffer.byteLength(slice, "utf-8");
        opts.onOutput?.({ stream, text: slice, totalBytes });
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => appendOutput("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => appendOutput("stderr", chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.abortSignal?.removeEventListener("abort", onAbort);
      spawnSpec.cleanup?.();
      reject(err);
    });

    child.on("close", (code, signal) => {
      finish({
        stdout,
        stderr,
        exitCode: code,
        signal: signal ?? null,
        timedOut,
        aborted,
        sandboxKind: resolved.kind!,
      });
    });
  });
}

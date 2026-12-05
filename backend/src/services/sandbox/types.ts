export type SandboxProviderPreference = "auto" | "bwrap" | "seatbelt" | "docker";
export type ResolvedSandboxKind = "bwrap" | "seatbelt" | "docker" | "unsandboxed";

export interface SandboxProviderAvailability {
  available: boolean;
  detail: string;
}

export interface SandboxStatus {
  platform: NodeJS.Platform;
  configuredProvider: SandboxProviderPreference;
  dockerImage: string;
  allowUnsandboxedFallback: boolean;
  activeKind: ResolvedSandboxKind | null;
  available: boolean;
  detail: string;
  providers: {
    bwrap: SandboxProviderAvailability;
    seatbelt: SandboxProviderAvailability;
    docker: SandboxProviderAvailability;
  };
}

export interface SandboxOutputChunk {
  stream: "stdout" | "stderr";
  text: string;
  totalBytes: number;
}

export interface SandboxExecOptions {
  command: string;
  workspaceRoot: string;
  relCwd: string;
  readOnly: boolean;
  allowNetwork: boolean;
  timeoutSec: number;
  dockerImage?: string;
  /** Optional host directory mounted at /tmp so temporary files and caches persist across runs in the same conversation. */
  persistentTmpDir?: string;
  maskedRelPaths: string[];
  abortSignal?: AbortSignal;
  onOutput?: (chunk: SandboxOutputChunk) => void;
}

export interface SandboxInteractiveShellOptions {
  workspaceRoot: string;
  readOnly: boolean;
  allowNetwork: boolean;
  dockerImage?: string;
  persistentTmpDir?: string;
  maskedRelPaths: string[];
}

export interface SandboxSpawnSpec {
  binary: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** When true, PTY bridge opens master/slave without pre-claiming ctty in the parent namespace so setsid -c inside a child PID namespace can claim it cleanly. */
  deferCtty?: boolean;
  cleanup?: () => void;
}

export interface SandboxExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  sandboxKind: ResolvedSandboxKind;
}

export interface SandboxProvider {
  readonly kind: "bwrap" | "seatbelt" | "docker";
  detect(): Promise<SandboxProviderAvailability>;
  buildExecSpec(opts: SandboxExecOptions): SandboxSpawnSpec;
  buildInteractiveShellSpec(opts: SandboxInteractiveShellOptions): SandboxSpawnSpec;
}

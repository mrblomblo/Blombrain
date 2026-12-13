export interface SettingsDropdownOption {
  label: string;
  value: string;
}

export const SANDBOX_PROVIDER_OPTIONS: SettingsDropdownOption[] = [
  { value: "auto", label: "Auto (bwrap / Seatbelt / Docker)" },
  { value: "bwrap", label: "Bubblewrap (Linux)" },
  { value: "seatbelt", label: "Seatbelt (macOS sandbox-exec)" },
  { value: "docker", label: "Docker Container" },
];

export const AUTO_NAME_MODE_OPTIONS: SettingsDropdownOption[] = [
  { label: "First Words (Extract 8 words locally)", value: "first_words" },
  { label: "Active Model (Prompt active chat model)", value: "active_model" },
  {
    label: "Designated Model (Prompt a specific model)",
    value: "designated_model",
  },
];

export const TOOL_ROUTING_MODE_OPTIONS: SettingsDropdownOption[] = [
  { label: "Disabled (Include all non-excluded schemas)", value: "off" },
  {
    label: "Active Model (Pre-pass with active chat model)",
    value: "active_model",
  },
  {
    label: "Designated Model (Pre-pass with specific model)",
    value: "designated_model",
  },
];

export const OVERFLOW_BEHAVIOR_OPTIONS: SettingsDropdownOption[] = [
  {
    label: "Keep first message + recent history (Recommended)",
    value: "truncate_middle",
  },
  {
    label: "Sliding window (Drop oldest history)",
    value: "rolling",
  },
  {
    label: "Stop generation and show error",
    value: "stop",
  },
];

export const REASONING_INJECTION_OPTIONS: SettingsDropdownOption[] = [
  {
    label: "Inject all reasoning (Full history)",
    value: "all",
  },
  {
    label: "Inject latest reasoning only (Compact)",
    value: "latest",
  },
  {
    label: "Do not inject reasoning (Minimal)",
    value: "none",
  },
];

export function isLoopbackHostStr(raw: string): boolean {
  const clean = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return clean === "127.0.0.1" || clean === "localhost" || clean === "::1";
}

export type WebConfigValidationResult =
  | { ok: true; host: string; port: number }
  | { ok: false; error: string };

export function validateWebConfigInput(
  hostRaw: string,
  portRaw: string,
): WebConfigValidationResult {
  const host = hostRaw.trim();
  const portStr = portRaw.trim();
  const port = Number(portStr);

  if (!host || /[\s/?#\\]/.test(host) || host.includes("://")) {
    return {
      ok: false,
      error:
        "Enter a valid IP or hostname (e.g. 127.0.0.1 or 0.0.0.0), without http:// or port.",
    };
  }
  if (!portStr || !Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      error: "Port must be an integer between 1 and 65535.",
    };
  }

  return { ok: true, host, port };
}

export interface SubagentNumericInput {
  maxConcurrent?: string | number;
  maxToolRounds?: string | number;
  timeoutMinutes?: string | number;
  mainModelMaxToolRounds?: number;
}

export interface ClampedSubagentNumericSettings {
  subagentMaxConcurrent: number;
  subagentMaxToolRounds: number;
  subagentTimeoutSec: number;
}

export function clampSubagentNumericSettings(
  input: SubagentNumericInput,
): ClampedSubagentNumericSettings {
  const upperRounds = Number.isFinite(input.mainModelMaxToolRounds)
    ? (input.mainModelMaxToolRounds as number)
    : 1000;

  const subagentMaxConcurrent = Math.max(
    1,
    Math.min(5, Math.round(Number(input.maxConcurrent) || 2)),
  );
  const subagentMaxToolRounds = Math.max(
    5,
    Math.min(upperRounds, Math.round(Number(input.maxToolRounds) || 60)),
  );

  const rawTimeout = Number(input.timeoutMinutes);
  const mins = Number.isFinite(rawTimeout)
    ? Math.max(0, Math.min(1440, Math.round(rawTimeout)))
    : 0;

  return {
    subagentMaxConcurrent,
    subagentMaxToolRounds,
    subagentTimeoutSec: mins * 60,
  };
}

import crypto from "node:crypto";
import path from "node:path";
import db from "../db.js";
import { extractCommandBeforeReadOnlyPipe } from "./sandbox/readOnlyClassifier.js";

export type CommandApprovalScope = "global" | "folder" | "conversation";
export type CommandMatchMode = "prefix" | "exact";

export interface CommandApprovalRuleRow {
  id: string;
  scope: CommandApprovalScope;
  scope_id: string | null;
  pattern: string;
  match_mode: CommandMatchMode;
  allow_network: number;
  is_enabled: number;
  created_at: number;
  updated_at: number;
}

export interface CommandApprovalRule {
  id: string;
  scope: CommandApprovalScope;
  scopeId: string | null;
  pattern: string;
  matchMode: CommandMatchMode;
  allowNetwork: boolean;
  isEnabled: boolean;
  createdAt: number;
  updatedAt: number;
}

const SUBCOMMAND_CLIS = new Set([
  "git",
  "npm",
  "pnpm",
  "yarn",
  "cargo",
  "go",
  "docker",
  "podman",
  "kubectl",
  "pip",
  "pip3",
  "uv",
  "apt",
  "apt-get",
  "pacman",
  "brew",
  "bun",
  "deno",
]);

const PACKAGE_RUNNER_CLIS = new Set(["npx", "pnpx", "bunx", "uvx"]);

function rowToRule(row: CommandApprovalRuleRow): CommandApprovalRule {
  return {
    id: row.id,
    scope: row.scope,
    scopeId: row.scope_id ?? null,
    pattern: row.pattern,
    matchMode: row.match_mode === "exact" ? "exact" : "prefix",
    allowNetwork: Boolean(row.allow_network),
    isEnabled: row.is_enabled !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Returns true if the command contains unquoted shell control operators, chaining,
 * redirections, subshells, command substitutions, or newlines.
 */
export function hasShellChainingOrSubstitution(command: string): boolean {
  if (/[\r\n\0]/.test(command)) return true;
  let inSingle = false;
  let inDouble = false;
  let escapeNext = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1] ?? "";

    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "\\") {
      escapeNext = true;
      continue;
    }
    if (inDouble) {
      if (ch === "`" || (ch === "$" && next === "(")) return true;
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === ">" ||
      ch === "<" ||
      ch === "`" ||
      ch === "(" ||
      ch === ")" ||
      (ch === "$" && next === "(")
    ) {
      return true;
    }
  }
  return inSingle || inDouble || escapeNext;
}

function tokenizeSimpleShellWords(command: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escapeNext = false;
  let hasToken = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escapeNext) {
      cur += ch;
      escapeNext = false;
      hasToken = true;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\") {
      escapeNext = true;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      else cur += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

const UNSAFE_PREFIX_BINARIES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "python",
  "python3",
  "node",
  "deno",
  "bun",
  "ruby",
  "perl",
  "php",
  "pwsh",
  "powershell",
  "cmd",
  "rm",
  "rmdir",
  "find",
  "xargs",
  "dd",
  "mkfs",
  "chmod",
  "chown",
  "kill",
  "pkill",
  "killall",
  "mv",
  "cp",
  "ln",
  "curl",
  "wget",
  "nc",
  "ncat",
  "socat",
  "ssh",
  "scp",
  "rsync",
  "sudo",
  "su",
  "doas",
  "env",
  "awk",
  "sed",
  "tee",
]);

const SUBCOMMAND_VALUE_FLAGS = new Set([
  "-C",
  "--git-dir",
  "--work-tree",
  "--prefix",
  "--dir",
  "--cwd",
  "--context",
  "-H",
  "--host",
  "-n",
  "--namespace",
  "--manifest-path",
  "--python",
]);

const SUBCOMMAND_BOOL_FLAGS = new Set([
  "--no-pager",
  "--literal-pathspecs",
  "--no-optional-locks",
  "--silent",
  "-s",
  "--quiet",
  "-q",
  "--verbose",
  "-v",
]);

const SUBCOMMAND_UNSAFE_FLAG_PREFIXES = [
  "-c",
  "--config",
  "--exec-path",
  "--upload-pack",
  "--receive-pack",
  "--git-common-dir",
  "--registry",
  "--userconfig",
];

function isUnsafePrefixBinary(baseBin: string): boolean {
  return (
    UNSAFE_PREFIX_BINARIES.has(baseBin) ||
    baseBin.startsWith("mkfs.") ||
    /^python\d*(?:\.\d+)*$/.test(baseBin)
  );
}

/**
 * Derives a safe default allowlist pattern and match mode from a command string.
 * - Compound/chained commands default to exact-match so chaining can never piggyback on a prefix rule.
 * - Interpreters and destructive/network/privilege-escalation binaries default to exact-match.
 * - Subcommand CLIs include leading safe flags + the subcommand (e.g. `npm test`, `git -C . status`),
 *   or fall back to exact-match if no safe subcommand can be extracted.
 * - Package runners include the package name (e.g. `npx -y modern-web-guidance@latest`),
 *   or fall back to exact-match if no package name is found.
 * - Other simple binaries default to the binary name (e.g. `touch`).
 */
export function deriveSuggestedRulePattern(command: string): {
  pattern: string;
  matchMode: CommandMatchMode;
} {
  const trimmed = command.trim();
  if (!trimmed) return { pattern: "", matchMode: "exact" };

  let target = trimmed;
  if (hasShellChainingOrSubstitution(trimmed)) {
    const unwrapped = extractCommandBeforeReadOnlyPipe(trimmed);
    if (!unwrapped || hasShellChainingOrSubstitution(unwrapped)) {
      return { pattern: trimmed, matchMode: "exact" };
    }
    target = unwrapped;
  }

  const tokens = tokenizeSimpleShellWords(target);
  if (tokens.length === 0) return { pattern: trimmed, matchMode: "exact" };

  const bin = tokens[0];
  if (bin.includes("=")) {
    return { pattern: target, matchMode: "exact" };
  }
  const baseBin = path.posix.basename(bin.replace(/\\/g, "/")).toLowerCase().replace(/\.exe$/, "");

  if (isUnsafePrefixBinary(baseBin)) {
    return { pattern: target, matchMode: "exact" };
  }

  if (PACKAGE_RUNNER_CLIS.has(baseBin)) {
    if (tokens.some((t, idx) => idx > 0 && (t === "-c" || t === "--call"))) {
      return { pattern: target, matchMode: "exact" };
    }
    const parts = [bin];
    let foundPackage = false;
    for (let i = 1; i < tokens.length && i <= 5; i++) {
      const tok = tokens[i];
      parts.push(tok);
      if (!tok.startsWith("-")) {
        foundPackage = true;
        break;
      }
    }
    if (!foundPackage) {
      return { pattern: target, matchMode: "exact" };
    }
    return { pattern: parts.join(" "), matchMode: "prefix" };
  }

  if (SUBCOMMAND_CLIS.has(baseBin)) {
    let i = 1;
    while (i < tokens.length) {
      const tok = tokens[i];
      if (!tok.startsWith("-")) {
        return { pattern: tokens.slice(0, i + 1).join(" "), matchMode: "prefix" };
      }
      if (
        SUBCOMMAND_UNSAFE_FLAG_PREFIXES.some(
          (p) => tok === p || tok.startsWith(p + "=") || (p === "-c" && tok.startsWith("-c"))
        )
      ) {
        return { pattern: target, matchMode: "exact" };
      }
      if (SUBCOMMAND_BOOL_FLAGS.has(tok)) {
        i += 1;
        continue;
      }
      if (SUBCOMMAND_VALUE_FLAGS.has(tok)) {
        if (i + 1 >= tokens.length) {
          return { pattern: target, matchMode: "exact" };
        }
        i += 2;
        continue;
      }
      if ((tok.startsWith("--") && tok.includes("=")) || /^-C.+/.test(tok)) {
        i += 1;
        continue;
      }
      return { pattern: target, matchMode: "exact" };
    }
    return { pattern: target, matchMode: "exact" };
  }

  return { pattern: bin, matchMode: "prefix" };
}

export function commandMatchesRule(
  command: string,
  rule: Pick<CommandApprovalRule, "pattern" | "matchMode">,
): boolean {
  const cmd = command.trim();
  const pat = rule.pattern.trim();
  if (!cmd || !pat) return false;

  if (rule.matchMode === "exact") {
    if (cmd === pat) return true;
    const unwrapped = extractCommandBeforeReadOnlyPipe(cmd);
    return unwrapped !== null && unwrapped === pat;
  }

  if (cmd === pat) return true;
  // A prefix rule must never auto-approve unsafe chaining, redirections, or non-read-only pipes,
  // but DOES allow benign stderr merges (2>&1 / |&) and piping into strictly read-only filters
  // (e.g. `npm test 2>&1 | tail -n 50` matches prefix rule `npm test`).
  const candidate = hasShellChainingOrSubstitution(cmd)
    ? extractCommandBeforeReadOnlyPipe(cmd)
    : cmd;
  if (!candidate || hasShellChainingOrSubstitution(candidate)) return false;
  return candidate === pat || candidate.startsWith(`${pat} `) || candidate.startsWith(`${pat}\t`);
}

export function listCommandRules(
  scope: CommandApprovalScope,
  scopeId?: string | null,
): CommandApprovalRule[] {
  if (scope === "global") {
    const rows = db
      .prepare("SELECT * FROM command_approval_rules WHERE scope = 'global' ORDER BY created_at DESC")
      .all() as CommandApprovalRuleRow[];
    return rows.map(rowToRule);
  }
  if (!scopeId) return [];
  const rows = db
    .prepare(
      "SELECT * FROM command_approval_rules WHERE scope = ? AND scope_id = ? ORDER BY created_at DESC",
    )
    .all(scope, scopeId) as CommandApprovalRuleRow[];
  return rows.map(rowToRule);
}

export function findMatchingCommandRule(
  command: string,
  ctx: { conversationId?: string | null; folderId?: string | null },
): CommandApprovalRule | null {
  // Precedence: conversation > folder > global (most specific wins)
  const scopes: Array<{ scope: CommandApprovalScope; scopeId: string | null }> = [];
  if (ctx.conversationId) {
    scopes.push({ scope: "conversation", scopeId: ctx.conversationId });
  }
  if (ctx.folderId) {
    scopes.push({ scope: "folder", scopeId: ctx.folderId });
  }
  scopes.push({ scope: "global", scopeId: null });

  for (const s of scopes) {
    const rules = listCommandRules(s.scope, s.scopeId).filter((r) => r.isEnabled);
    // Prefer exact matches and longer prefix patterns first within the same scope
    rules.sort((a, b) => {
      if (a.matchMode !== b.matchMode) return a.matchMode === "exact" ? -1 : 1;
      return b.pattern.length - a.pattern.length;
    });
    for (const rule of rules) {
      if (commandMatchesRule(command, rule)) {
        return rule;
      }
    }
  }
  return null;
}

export function createCommandRule(input: {
  scope: CommandApprovalScope;
  scopeId?: string | null;
  pattern: string;
  matchMode?: CommandMatchMode;
  allowNetwork?: boolean;
  isEnabled?: boolean;
}): CommandApprovalRule {
  const scopeId = input.scope === "global" ? null : (input.scopeId ?? null);
  const pattern = input.pattern.trim();
  const matchMode: CommandMatchMode = input.matchMode === "exact" ? "exact" : "prefix";
  const allowNetwork = input.allowNetwork ? 1 : 0;
  const isEnabled = input.isEnabled === false ? 0 : 1;
  const now = Date.now();
  const id = crypto.randomUUID();

  db.prepare(
    `INSERT INTO command_approval_rules (id, scope, scope_id, pattern, match_mode, allow_network, is_enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.scope, scopeId, pattern, matchMode, allowNetwork, isEnabled, now, now);

  const row = db
    .prepare("SELECT * FROM command_approval_rules WHERE id = ?")
    .get(id) as CommandApprovalRuleRow;
  return rowToRule(row);
}

/**
 * Creates a rule or updates an existing rule with the same (scope, scope_id, pattern, match_mode)
 * so repeated approvals cleanly update `allowNetwork` and re-enable the rule instead of duplicating rows.
 */
export function upsertCommandRule(input: {
  scope: CommandApprovalScope;
  scopeId?: string | null;
  pattern: string;
  matchMode?: CommandMatchMode;
  allowNetwork?: boolean;
  isEnabled?: boolean;
}): CommandApprovalRule {
  const scopeId = input.scope === "global" ? null : (input.scopeId ?? null);
  const pattern = input.pattern.trim();
  const matchMode: CommandMatchMode = input.matchMode === "exact" ? "exact" : "prefix";
  const existing = (
    scopeId === null
      ? db
          .prepare(
            "SELECT * FROM command_approval_rules WHERE scope = ? AND scope_id IS NULL AND pattern = ? AND match_mode = ?",
          )
          .get(input.scope, pattern, matchMode)
      : db
          .prepare(
            "SELECT * FROM command_approval_rules WHERE scope = ? AND scope_id = ? AND pattern = ? AND match_mode = ?",
          )
          .get(input.scope, scopeId, pattern, matchMode)
  ) as CommandApprovalRuleRow | undefined;

  if (existing) {
    return updateCommandRule(existing.id, {
      allowNetwork: Boolean(input.allowNetwork),
      isEnabled: input.isEnabled !== false,
    })!;
  }
  return createCommandRule(input);
}

export function updateCommandRule(
  id: string,
  patch: {
    pattern?: string;
    matchMode?: CommandMatchMode;
    allowNetwork?: boolean;
    isEnabled?: boolean;
  },
): CommandApprovalRule | null {
  const existing = db
    .prepare("SELECT * FROM command_approval_rules WHERE id = ?")
    .get(id) as CommandApprovalRuleRow | undefined;
  if (!existing) return null;

  const nextPattern =
    patch.pattern !== undefined ? patch.pattern.trim() || existing.pattern : existing.pattern;
  const nextMatchMode: CommandMatchMode =
    patch.matchMode !== undefined
      ? patch.matchMode === "exact"
        ? "exact"
        : "prefix"
      : existing.match_mode;
  const nextAllowNetwork =
    patch.allowNetwork !== undefined ? (patch.allowNetwork ? 1 : 0) : existing.allow_network;
  const nextIsEnabled =
    patch.isEnabled !== undefined ? (patch.isEnabled ? 1 : 0) : existing.is_enabled;
  const now = Date.now();

  db.prepare(
    `UPDATE command_approval_rules
     SET pattern = ?, match_mode = ?, allow_network = ?, is_enabled = ?, updated_at = ?
     WHERE id = ?`,
  ).run(nextPattern, nextMatchMode, nextAllowNetwork, nextIsEnabled, now, id);

  const updated = db
    .prepare("SELECT * FROM command_approval_rules WHERE id = ?")
    .get(id) as CommandApprovalRuleRow;
  return rowToRule(updated);
}

export function deleteCommandRule(id: string): boolean {
  const res = db.prepare("DELETE FROM command_approval_rules WHERE id = ?").run(id);
  return res.changes > 0;
}

export function deleteCommandRulesByScope(scope: "folder" | "conversation", scopeId: string): void {
  db.prepare("DELETE FROM command_approval_rules WHERE scope = ? AND scope_id = ?").run(
    scope,
    scopeId,
  );
}

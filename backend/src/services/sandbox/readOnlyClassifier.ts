/**
 * Strict static classifier for clearly read-only, offline shell commands.
 * Any command classified as read-only is STILL executed with kernel-enforced
 * read-only workspace mounts (--ro-bind) and disabled networking (--unshare-net)
 * as defense in depth.
 */

const SAFE_SIMPLE_READONLY_COMMANDS = new Set([
  "ls",
  "dir",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "nl",
  "tac",
  "rev",
  "stat",
  "file",
  "tree",
  "du",
  "df",
  "realpath",
  "readlink",
  "dirname",
  "basename",
  "cut",
  "tr",
  "uniq",
  "fold",
  "fmt",
  "column",
  "expand",
  "unexpand",
  "grep",
  "egrep",
  "fgrep",
  "jq",
  "diff",
  "cmp",
  "comm",
  "md5sum",
  "sha256sum",
  "sha1sum",
  "cksum",
  "strings",
  "hexdump",
  "od",
  "printf",
  "echo",
  "true",
  "false",
  "test",
  "[",
  "which",
  "type",
  "uname",
  "date",
  "cal",
  "env",
  "printenv",
  "id",
  "whoami",
  "hostname",
]);

const SAFE_GIT_READONLY_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "blame",
  "shortlog",
  "describe",
  "grep",
  "cat-file",
  "merge-base",
]);

const FIND_DANGEROUS_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fprintf",
]);

const NETWORK_COMMAND_HINT_RX =
  /(?:^|[|;&\s])(?:curl|wget|http|xh|fetch|npx|pnpx|bunx|uvx|git\s+(?:clone|fetch|pull|push|ls-remote)|npm\s+(?:i|install|ci|update|add|audit|outdated|publish|exec)|pnpm\s+(?:i|install|add|update|dlx)|yarn\s+(?:install|add|upgrade|dlx)|pip3?\s+install|uv\s+(?:pip|sync|add)|cargo\s+(?:add|update|fetch|install)|go\s+(?:get|mod\s+download)|apt(?:-get)?\s+(?:update|install)|apk\s+add)\b/i;

/**
 * Returns true if the command looks like it intends to access the network
 * (used only as a UI hint on the approval prompt, never to auto-grant network).
 */
export function commandLooksNetworkBound(command: string): boolean {
  return NETWORK_COMMAND_HINT_RX.test(command.trim());
}

/**
 * Splits a shell command into pipeline segments on unquoted `|` (or `|&`), allowing
 * benign file-less stderr-to-stdout merges (`2>&1`), while strictly rejecting all
 * file redirections, command substitutions, chaining, subshells, backgrounding, and newlines.
 */
export function splitSafePipeline(command: string): string[] | null {
  if (!command || command.length > 4096) return null;
  if (/[\r\n\0]/.test(command)) return null;

  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escapeNext = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1] ?? "";

    if (escapeNext) {
      current += ch;
      escapeNext = false;
      continue;
    }

    if (inSingle) {
      if (ch === "'") inSingle = false;
      current += ch;
      continue;
    }

    if (ch === "\\") {
      escapeNext = true;
      current += ch;
      continue;
    }

    if (inDouble) {
      // Reject command substitution or backticks even inside double quotes
      if (ch === "`" || (ch === "$" && next === "(")) return null;
      if (ch === '"') inDouble = false;
      current += ch;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }

    // Allow standalone file-less `2>&1` stderr-to-stdout merge
    if (
      ch === "2" &&
      (i === 0 || /\s/.test(command[i - 1])) &&
      command.slice(i, i + 4) === "2>&1" &&
      (i + 4 === command.length || /[\s|]/.test(command[i + 4]))
    ) {
      current += " ";
      i += 3;
      continue;
    }

    // Reject redirections, chaining, backgrounding, subshells, substitutions
    if (
      ch === ">" ||
      ch === "<" ||
      ch === ";" ||
      ch === "&" ||
      ch === "`" ||
      ch === "(" ||
      ch === ")" ||
      (ch === "$" && next === "(")
    ) {
      return null;
    }

    if (ch === "|") {
      // Reject `||` logical OR chaining
      if (next === "|") return null;
      // Support bash `|&` (pipe stdout+stderr) unless followed by another `&` or `|`
      const isPipeStderr = next === "&";
      if (isPipeStderr && (command[i + 2] === "&" || command[i + 2] === "|")) {
        return null;
      }
      const trimmed = current.trim();
      if (!trimmed) return null;
      segments.push(trimmed);
      current = "";
      if (isPipeStderr) i += 1;
      continue;
    }

    current += ch;
  }

  if (inSingle || inDouble || escapeNext) return null;
  const last = current.trim();
  if (!last) return null;
  segments.push(last);
  return segments;
}

function tokenizeSegment(segment: string): string[] | null {
  const tokens: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escapeNext = false;
  let hasToken = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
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

  if (inSingle || inDouble || escapeNext) return null;
  if (hasToken) tokens.push(cur);
  return tokens;
}

function isSafeReadOnlySegment(tokens: string[]): boolean {
  if (tokens.length === 0) return false;

  // Reject inline env var overrides like `FOO=bar cmd` to keep analysis strict
  const rawCmd = tokens[0];
  if (!rawCmd || rawCmd.includes("=")) return false;

  const cmd = rawCmd.includes("/") ? rawCmd.slice(rawCmd.lastIndexOf("/") + 1) : rawCmd;
  const args = tokens.slice(1);

  if (SAFE_SIMPLE_READONLY_COMMANDS.has(cmd)) {
    return true;
  }

  if (cmd === "sort") {
    return !args.some((a) => a === "-o" || a.startsWith("-o") || a === "--output" || a.startsWith("--output="));
  }

  if (cmd === "rg") {
    return !args.some((a) => a === "--pre" || a.startsWith("--pre="));
  }

  if (cmd === "find") {
    return !args.some((a) => FIND_DANGEROUS_FLAGS.has(a));
  }

  if (cmd === "git") {
    // Allow optional read-only global flags like `-C <dir>` or `--no-pager` before subcommand
    let idx = 0;
    while (idx < args.length) {
      const a = args[idx];
      if (a === "--no-pager" || a === "--literal-pathspecs" || a === "--no-optional-locks") {
        idx++;
      } else if (a === "-C" || a === "--git-dir" || a === "--work-tree") {
        idx += 2;
      } else if (a.startsWith("-c")) {
        // Reject `-c` config injection (could override pager/diff external command)
        return false;
      } else {
        break;
      }
    }
    const sub = args[idx];
    if (!sub) return false;
    if (SAFE_GIT_READONLY_SUBCOMMANDS.has(sub)) {
      return !args
        .slice(idx + 1)
        .some((a) => a === "--ext-diff" || a === "--output" || a.startsWith("--output="));
    }
    if (sub === "branch") {
      const rest = args.slice(idx + 1);
      // Only listing flags allowed; reject creating/deleting/renaming branches
      return rest.every((a) => a.startsWith("-") && !/^-[dDmMcCf]/.test(a) && !/^--(?:delete|move|copy|force|set-upstream|unset-upstream|edit-description)/.test(a));
    }
    if (sub === "tag") {
      const rest = args.slice(idx + 1);
      const hasMutatingFlag = rest.some(
        (a) =>
          /^-[a-zA-Z]*[dDfasmuF]/.test(a) ||
          /^--(?:delete|force|annotate|sign|message|file|local-user|create-reflog)(?:=|$)/.test(a)
      );
      if (hasMutatingFlag) {
        return false;
      }
      return (
        rest.length === 0 ||
        rest.some(
          (a) =>
            a === "-l" ||
            a === "--list" ||
            a.startsWith("--list=") ||
            /^-[a-zA-Z]*l[a-zA-Z]*$/.test(a)
        )
      );
    }
    return false;
  }

  return false;
}

/**
 * Returns true if the command is strictly a read-only offline pipeline of safe inspection commands.
 */
export function isClearlyReadOnlyOfflineCommand(command: string): boolean {
  const segments = splitSafePipeline(command.trim());
  if (!segments || segments.length === 0) return false;
  for (const seg of segments) {
    const tokens = tokenizeSegment(seg);
    if (!tokens || !isSafeReadOnlySegment(tokens)) {
      return false;
    }
  }
  return true;
}

/**
 * If `command` is a single safe command (optionally with `2>&1`) or a pipeline whose
 * downstream stages (`segments[1..]`) are ALL strictly safe read-only offline filters
 * (e.g. `head`, `tail`, `grep`, `rg`, `wc`, `sort` without `-o`, `uniq`, `cut`, `tr`),
 * returns the primary leading command (`segments[0]`, with `2>&1` stripped).
 * Otherwise returns `null`.
 */
export function extractCommandBeforeReadOnlyPipe(command: string): string | null {
  const segments = splitSafePipeline(command.trim());
  if (!segments || segments.length === 0) return null;
  for (let i = 1; i < segments.length; i++) {
    const tokens = tokenizeSegment(segments[i]);
    if (!tokens || !isSafeReadOnlySegment(tokens)) {
      return null;
    }
  }
  return segments[0];
}

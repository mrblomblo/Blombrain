export const MAX_REGEX_PATTERN_LENGTH = 500;
export const MAX_REGEX_INPUT_LENGTH = 500_000;
export const MAX_REGEX_LINE_LENGTH = 20_000;
const MAX_QUANTIFIER_BOUND = 1000;
const MAX_GROUP_DEPTH = 12;

/**
 * Strictly parse boolean tool arguments so strings like "false", "0", or "no"
 * never coerce to `true` via `Boolean(value)`.
 */
export function parseBooleanArg(value: unknown, defaultValue: boolean): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (Number.isNaN(value)) return defaultValue;
    return value !== 0;
  }
  if (typeof value === "string") {
    const norm = value.trim().toLowerCase();
    if (norm === "true" || norm === "1" || norm === "yes" || norm === "on") {
      return true;
    }
    if (norm === "false" || norm === "0" || norm === "no" || norm === "off") {
      return false;
    }
    return defaultValue;
  }
  return defaultValue;
}

const MAX_QUANTIFIER_CHOICE_PRODUCT = 10_000;
const LARGE_QUANTIFIER_MAX = 20;
const LARGE_QUANTIFIER_SPAN = 10;

interface QuantifierInfo {
  length: number;
  min: number;
  max: number;
  isRepeating: boolean;
  isUnbounded: boolean;
  isHeavy: boolean;
  choices: number;
}

interface TrailingQuantifier {
  token: string;
  isHeavy: boolean;
  isRepeating: boolean;
  choices: number;
  leadFactors?: Record<string, number>;
}

interface BranchSummary {
  nullable: boolean;
  leadingTokens: string[];
  leadingQuantifiers: TrailingQuantifier[];
  trailingTokens: string[];
  trailingQuantifiers: TrailingQuantifier[];
}

type LookaroundKind = "none" | "ahead" | "behind";

interface GroupFrame {
  hasQuantifier: boolean;
  hasHeavyQuantifier: boolean;
  hasAlternation: boolean;
  hasOverlappingAlternation: boolean;
  branchOverlappingAltScale: number;
  maxBranchOverlappingAltScale: number;
  branches: string[];
  branchStartIndex: number;
  lookaroundKind: LookaroundKind;
  branchAnchored: boolean;
  trailingQuantifiers: TrailingQuantifier[];
  branchNullable: boolean;
  anyBranchNullable: boolean;
  allBranchesTrailingQuantifiers: TrailingQuantifier[];
  branchAtStart: boolean;
  branchLeadingTokens: string[];
  allBranchesLeadingTokens: string[];
  branchTrailingTokens: string[];
  allBranchesTrailingTokens: string[];
  branchLeadingQuantifiers: TrailingQuantifier[];
  allBranchesLeadingQuantifiers: TrailingQuantifier[];
  branchSummaries: BranchSummary[];
}

function readQuantifier(pattern: string, index: number): QuantifierInfo | null {
  const ch = pattern[index];
  if (ch === "*") {
    const len = pattern[index + 1] === "?" ? 2 : 1;
    return {
      length: len,
      min: 0,
      max: Infinity,
      isRepeating: true,
      isUnbounded: true,
      isHeavy: true,
      choices: Infinity,
    };
  }
  if (ch === "+") {
    const len = pattern[index + 1] === "?" ? 2 : 1;
    return {
      length: len,
      min: 1,
      max: Infinity,
      isRepeating: true,
      isUnbounded: true,
      isHeavy: true,
      choices: Infinity,
    };
  }
  if (ch === "?") {
    const len = pattern[index + 1] === "?" ? 2 : 1;
    return {
      length: len,
      min: 0,
      max: 1,
      isRepeating: false,
      isUnbounded: false,
      isHeavy: false,
      choices: 2,
    };
  }
  if (ch === "{") {
    const match = pattern.slice(index).match(/^\{(\d+)(?:,(\d*))?\}(\??)/);
    if (!match) return null;
    const min = Number(match[1]);
    const maxRaw = match[2];
    const hasComma = maxRaw !== undefined;
    const max = hasComma ? (maxRaw === "" ? Infinity : Number(maxRaw)) : min;
    if (min > MAX_QUANTIFIER_BOUND || (Number.isFinite(max) && max > MAX_QUANTIFIER_BOUND)) {
      throw new Error(
        `Unsafe regex: quantifier bound exceeds maximum of ${MAX_QUANTIFIER_BOUND}.`
      );
    }
    if (hasComma && Number.isFinite(max) && max < min) {
      throw new Error("Invalid regex: quantifier minimum exceeds maximum.");
    }
    const span = max === Infinity ? Infinity : max - min;
    const isVariable = max > min;
    const isHeavy =
      max === Infinity ||
      (isVariable && (max > LARGE_QUANTIFIER_MAX || span > LARGE_QUANTIFIER_SPAN));
    return {
      length: match[0].length,
      min,
      max,
      isRepeating: max > 1,
      isUnbounded: max === Infinity,
      isHeavy,
      choices: max === Infinity ? Infinity : span + 1,
    };
  }
  return null;
}

type ShorthandKind = "\\w" | "\\W" | "\\d" | "\\D" | "\\s" | "\\S";

type ClassItem =
  | { type: "char"; ch: string }
  | { type: "range"; from: number; to: number }
  | { type: "shorthand"; sh: ShorthandKind };

interface ParsedCharClass {
  negated: boolean;
  items: ClassItem[];
}

type ParsedCharToken =
  | { kind: "any" }
  | { kind: "char"; ch: string }
  | { kind: "shorthand"; sh: ShorthandKind }
  | { kind: "class"; spec: ParsedCharClass };

const SHORTHAND_SET = new Set<string>(["\\w", "\\W", "\\d", "\\D", "\\s", "\\S"]);

function isWordChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isDigitChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isSpaceChar(ch: string): boolean {
  return /^\s$/.test(ch);
}

function matchesShorthandRaw(sh: ShorthandKind, ch: string): boolean {
  switch (sh) {
    case "\\w":
      return isWordChar(ch);
    case "\\W":
      return !isWordChar(ch);
    case "\\d":
      return isDigitChar(ch);
    case "\\D":
      return !isDigitChar(ch);
    case "\\s":
      return isSpaceChar(ch);
    case "\\S":
      return !isSpaceChar(ch);
  }
}

function matchesShorthand(sh: ShorthandKind, ch: string, caseInsensitive: boolean): boolean {
  if (matchesShorthandRaw(sh, ch)) return true;
  if (!caseInsensitive) return false;
  const lo = ch.toLowerCase();
  if (lo !== ch && matchesShorthandRaw(sh, lo)) return true;
  const up = ch.toUpperCase();
  if (up !== ch && matchesShorthandRaw(sh, up)) return true;
  return false;
}

function shorthandsOverlap(a: ShorthandKind, b: ShorthandKind): boolean {
  if (a === b) return true;
  const pair = new Set<ShorthandKind>([a, b]);
  if (pair.has("\\s") && (pair.has("\\w") || pair.has("\\d") || pair.has("\\S"))) return false;
  if (pair.has("\\w") && pair.has("\\W")) return false;
  if (pair.has("\\d") && (pair.has("\\D") || pair.has("\\W"))) return false;
  return true;
}

function countCapturingGroups(pattern: string, unicodeSetsMode: boolean): number {
  let count = 0;
  let inCharClass = false;
  let charClassDepth = 0;
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) {
      i += 2;
      continue;
    }
    if (inCharClass) {
      if (unicodeSetsMode && ch === "[") {
        charClassDepth++;
      } else if (ch === "]") {
        if (unicodeSetsMode && charClassDepth > 1) {
          charClassDepth--;
        } else {
          inCharClass = false;
          charClassDepth = 0;
        }
      }
      i++;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      charClassDepth = 1;
      i++;
      continue;
    }
    if (ch === "(") {
      if (pattern[i + 1] !== "?") {
        count++;
      } else if (
        pattern[i + 2] === "<" &&
        pattern[i + 3] !== "=" &&
        pattern[i + 3] !== "!"
      ) {
        count++;
      }
    }
    i++;
  }
  return count;
}

function readEscapeUnit(
  src: string,
  index: number,
  inClass: boolean,
  unicodeMode = false,
  totalCapturingGroups = 0
): { length: number; kind: "char" | "shorthand" | "any"; ch?: string; sh?: ShorthandKind } {
  if (index + 1 >= src.length) {
    return { length: 1, kind: "any" };
  }
  const next = src[index + 1];
  const two = src.slice(index, index + 2);
  if (SHORTHAND_SET.has(two)) {
    return { length: 2, kind: "shorthand", sh: two as ShorthandKind };
  }
  if (!inClass && next === "k") {
    if (src[index + 2] === "<") {
      const end = src.indexOf(">", index + 3);
      if (end !== -1) return { length: end - index + 1, kind: "any" };
    }
    return { length: 2, kind: "any" };
  }
  if (!inClass && next >= "1" && next <= "9") {
    const decMatch = src.slice(index + 1).match(/^[1-9][0-9]*/);
    const dec = decMatch ? decMatch[0] : next;
    const num = Number(dec);
    if (num <= totalCapturingGroups) {
      return { length: 1 + dec.length, kind: "any" };
    }
    if (!unicodeMode && next >= "1" && next <= "7") {
      const octMatch =
        next <= "3"
          ? src.slice(index + 1).match(/^[1-3][0-7]{0,2}/)
          : src.slice(index + 1).match(/^[4-7][0-7]{0,1}/);
      const oct = octMatch ? octMatch[0] : next;
      return {
        length: 1 + oct.length,
        kind: "char",
        ch: String.fromCharCode(parseInt(oct, 8)),
      };
    }
    return { length: 2, kind: "char", ch: next };
  }
  if (inClass && !unicodeMode && next >= "0" && next <= "7") {
    const octMatch =
      next <= "3"
        ? src.slice(index + 1).match(/^[0-3][0-7]{0,2}/)
        : src.slice(index + 1).match(/^[4-7][0-7]{0,1}/);
    const oct = octMatch ? octMatch[0] : next;
    return {
      length: 1 + oct.length,
      kind: "char",
      ch: String.fromCharCode(parseInt(oct, 8)),
    };
  }
  if (!inClass && !unicodeMode && next === "0") {
    const octMatch = src.slice(index + 1).match(/^0[0-7]{0,2}/);
    const oct = octMatch ? octMatch[0] : "0";
    return {
      length: 1 + oct.length,
      kind: "char",
      ch: String.fromCharCode(parseInt(oct, 8)),
    };
  }
  if ((next === "p" || next === "P") && src[index + 2] === "{") {
    const end = src.indexOf("}", index + 3);
    return { length: end !== -1 ? end - index + 1 : 2, kind: "any" };
  }
  if (next === "x") {
    const hex = src.slice(index + 2, index + 4);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      return { length: 4, kind: "char", ch: String.fromCharCode(parseInt(hex, 16)) };
    }
  }
  if (next === "u") {
    if (src[index + 2] === "{") {
      const end = src.indexOf("}", index + 3);
      if (end !== -1) {
        const hex = src.slice(index + 3, end);
        if (/^[0-9a-fA-F]+$/.test(hex)) {
          const cp = parseInt(hex, 16);
          if (cp <= 0x10ffff) {
            return { length: end - index + 1, kind: "char", ch: String.fromCodePoint(cp) };
          }
        }
        return { length: end - index + 1, kind: "any" };
      }
    } else {
      const hex = src.slice(index + 2, index + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        return { length: 6, kind: "char", ch: String.fromCharCode(parseInt(hex, 16)) };
      }
    }
  }
  if (next === "c" && index + 2 < src.length) {
    return {
      length: 3,
      kind: "char",
      ch: String.fromCharCode(src.charCodeAt(index + 2) % 32),
    };
  }
  switch (next) {
    case "n":
      return { length: 2, kind: "char", ch: "\n" };
    case "r":
      return { length: 2, kind: "char", ch: "\r" };
    case "t":
      return { length: 2, kind: "char", ch: "\t" };
    case "f":
      return { length: 2, kind: "char", ch: "\f" };
    case "v":
      return { length: 2, kind: "char", ch: "\v" };
    case "0":
      return { length: 2, kind: "char", ch: "\0" };
    case "b":
      return inClass
        ? { length: 2, kind: "char", ch: "\b" }
        : { length: 2, kind: "any" };
    default:
      return { length: 2, kind: "char", ch: next };
  }
}

function parseCharClass(raw: string, unicodeMode = false): ParsedCharClass | null {
  if (!raw.startsWith("[") || !raw.endsWith("]") || raw.length < 2) {
    return null;
  }
  const inner = raw.slice(1, -1);
  let pos = 0;
  let negated = false;
  if (inner[0] === "^") {
    negated = true;
    pos = 1;
  }
  const items: ClassItem[] = [];

  const readItemAtom = (): { item: ClassItem; nextPos: number } | null => {
    if (pos >= inner.length) return null;
    if (inner[pos] === "[") {
      // Nested class (e.g. ES2024 /v set operations): fall back conservatively
      return null;
    }
    if (inner[pos] === "\\") {
      const esc = readEscapeUnit(inner, pos, true, unicodeMode);
      if (esc.kind === "any") return null;
      if (esc.kind === "shorthand" && esc.sh) {
        return { item: { type: "shorthand", sh: esc.sh }, nextPos: pos + esc.length };
      }
      if (esc.kind === "char" && esc.ch !== undefined) {
        return { item: { type: "char", ch: esc.ch }, nextPos: pos + esc.length };
      }
      return null;
    }
    return { item: { type: "char", ch: inner[pos] }, nextPos: pos + 1 };
  };

  while (pos < inner.length) {
    const first = readItemAtom();
    if (!first) return null;
    pos = first.nextPos;

    if (first.item.type === "char" && inner[pos] === "-" && pos + 1 < inner.length) {
      const dashPos = pos;
      pos++;
      const second = readItemAtom();
      if (!second) return null;
      if (second.item.type === "char") {
        const from = first.item.ch.codePointAt(0)!;
        const to = second.item.ch.codePointAt(0)!;
        if (from > to) return null;
        items.push({ type: "range", from, to });
        pos = second.nextPos;
        continue;
      }
      // Rewind to emit literal '-' next iteration
      pos = dashPos;
    }
    items.push(first.item);
  }

  return { negated, items };
}

function matchesParsedClassRaw(spec: ParsedCharClass, ch: string): boolean {
  const cp = ch.codePointAt(0)!;
  for (const item of spec.items) {
    if (item.type === "char" && item.ch === ch) return true;
    if (item.type === "range" && cp >= item.from && cp <= item.to) return true;
    if (item.type === "shorthand" && matchesShorthandRaw(item.sh, ch)) return true;
  }
  return false;
}

function matchesParsedClass(spec: ParsedCharClass, ch: string, caseInsensitive: boolean): boolean {
  let matched = matchesParsedClassRaw(spec, ch);
  if (!matched && caseInsensitive) {
    const lo = ch.toLowerCase();
    const up = ch.toUpperCase();
    if (lo !== ch) matched = matchesParsedClassRaw(spec, lo);
    if (!matched && up !== ch) matched = matchesParsedClassRaw(spec, up);
  }
  return spec.negated ? !matched : matched;
}

function parseCharToken(
  token: string,
  unicodeMode = false,
  totalCapturingGroups = 0
): ParsedCharToken {
  if (
    token === "." ||
    token === "group" ||
    token === "unicodeProp" ||
    token === "backref"
  ) {
    return { kind: "any" };
  }
  if (SHORTHAND_SET.has(token)) {
    return { kind: "shorthand", sh: token as ShorthandKind };
  }
  if (token.startsWith("[")) {
    const spec = parseCharClass(token, unicodeMode);
    return spec ? { kind: "class", spec } : { kind: "any" };
  }
  if (token.startsWith("\\")) {
    const esc = readEscapeUnit(token, 0, false, unicodeMode, totalCapturingGroups);
    if (esc.kind === "char" && esc.ch !== undefined) {
      return { kind: "char", ch: esc.ch };
    }
    if (esc.kind === "shorthand" && esc.sh) {
      return { kind: "shorthand", sh: esc.sh };
    }
    return { kind: "any" };
  }
  if (token.length === 1) {
    return { kind: "char", ch: token };
  }
  return { kind: "any" };
}

function tokenMatchesChar(tok: ParsedCharToken, ch: string, caseInsensitive: boolean): boolean {
  switch (tok.kind) {
    case "any":
      return true;
    case "char":
      if (tok.ch === ch) return true;
      return caseInsensitive && tok.ch.toLowerCase() === ch.toLowerCase();
    case "shorthand":
      return matchesShorthand(tok.sh, ch, caseInsensitive);
    case "class":
      return matchesParsedClass(tok.spec, ch, caseInsensitive);
  }
}

function collectClassProbeChars(spec: ParsedCharClass, out: Set<string>, caseInsensitive: boolean): void {
  const addCp = (cp: number) => {
    if (cp < 0 || cp > 0x10ffff) return;
    if (cp >= 0xd800 && cp <= 0xdfff) return;
    const ch = String.fromCodePoint(cp);
    out.add(ch);
    if (caseInsensitive) {
      out.add(ch.toLowerCase());
      out.add(ch.toUpperCase());
    }
  };
  for (const item of spec.items) {
    if (item.type === "char") {
      const cp = item.ch.codePointAt(0)!;
      addCp(cp - 1);
      addCp(cp);
      addCp(cp + 1);
    } else if (item.type === "range") {
      addCp(item.from - 1);
      addCp(item.from);
      addCp(item.to);
      addCp(item.to + 1);
    }
  }
}

function tokensMayOverlap(
  a: string,
  b: string,
  caseInsensitive = false,
  unicodeMode = false,
  totalCapturingGroups = 0
): boolean {
  if (a === "." || b === "." || a === "group" || b === "group") {
    return true;
  }
  if (a === b) {
    return true;
  }

  const ta = parseCharToken(a, unicodeMode, totalCapturingGroups);
  const tb = parseCharToken(b, unicodeMode, totalCapturingGroups);

  if (ta.kind === "any" || tb.kind === "any") {
    return true;
  }
  if (ta.kind === "char") {
    return tokenMatchesChar(tb, ta.ch, caseInsensitive);
  }
  if (tb.kind === "char") {
    return tokenMatchesChar(ta, tb.ch, caseInsensitive);
  }
  if (ta.kind === "shorthand" && tb.kind === "shorthand") {
    return shorthandsOverlap(ta.sh, tb.sh);
  }

  // At least one is a character class and the other is a shorthand or character class.
  const probes = new Set<string>();
  for (let cp = 0; cp <= 127; cp++) {
    probes.add(String.fromCharCode(cp));
  }
  for (const extra of ["\u00a0", "\u00e9", "\u017f", "\u2003", "\u212a", "\u4e00", "\uffff"]) {
    probes.add(extra);
  }
  if (ta.kind === "class") collectClassProbeChars(ta.spec, probes, caseInsensitive);
  if (tb.kind === "class") collectClassProbeChars(tb.spec, probes, caseInsensitive);

  for (const ch of probes) {
    if (tokenMatchesChar(ta, ch, caseInsensitive) && tokenMatchesChar(tb, ch, caseInsensitive)) {
      return true;
    }
  }
  return false;
}

function addUniqueToken(list: string[], token: string): void {
  if (!list.includes(token)) {
    list.push(token);
  }
}

function mergeUniqueTokens(target: string[], source: string[]): void {
  for (const tok of source) {
    addUniqueToken(target, tok);
  }
}

function mergeLeadFactors(
  target: Record<string, number> | undefined,
  source: Record<string, number> | undefined
): Record<string, number> | undefined {
  if (!source) return target ? { ...target } : undefined;
  const keys = Object.keys(source);
  if (keys.length === 0) return target ? { ...target } : undefined;
  const out: Record<string, number> = target ? { ...target } : {};
  for (const k of keys) {
    out[k] = Math.max(out[k] ?? 0, source[k]);
  }
  return out;
}

function addQuantifierToken(list: TrailingQuantifier[], item: TrailingQuantifier): void {
  const existing = list.find((entry) => entry.token === item.token);
  if (existing) {
    existing.isHeavy = existing.isHeavy || item.isHeavy;
    existing.isRepeating = existing.isRepeating || item.isRepeating;
    existing.choices = Math.max(existing.choices, item.choices);
    existing.leadFactors = mergeLeadFactors(existing.leadFactors, item.leadFactors);
    return;
  }
  list.push({
    ...item,
    leadFactors: item.leadFactors ? { ...item.leadFactors } : undefined,
  });
}

function mergeQuantifierTokens(target: TrailingQuantifier[], source: TrailingQuantifier[]): void {
  for (const item of source) {
    addQuantifierToken(target, item);
  }
}

function cloneQuantifiers(list: TrailingQuantifier[]): TrailingQuantifier[] {
  return list.map((item) => ({
    ...item,
    leadFactors: item.leadFactors ? { ...item.leadFactors } : undefined,
  }));
}

function computeOverlapChoices(
  trailing: TrailingQuantifier[],
  token: string,
  choices: number,
  isHeavy: boolean,
  isRepeating: boolean,
  caseInsensitive: boolean,
  unicodeMode = false,
  totalCapturingGroups = 0
): number {
  let maxChoices = choices;
  for (const prev of trailing) {
    if (!tokensMayOverlap(prev.token, token, caseInsensitive, unicodeMode, totalCapturingGroups)) {
      continue;
    }
    if (isHeavy && prev.isHeavy) {
      throw new Error("Unsafe regex: adjacent unbounded quantifiers detected.");
    }
    if (
      (prev.isHeavy && isRepeating && choices > 1) ||
      (isHeavy && prev.isRepeating && prev.choices > 1)
    ) {
      throw new Error("Unsafe regex: adjacent unbounded quantifiers detected.");
    }
    if (Number.isFinite(prev.choices) && Number.isFinite(choices)) {
      const product = prev.choices * choices;
      if (product > MAX_QUANTIFIER_CHOICE_PRODUCT) {
        throw new Error("Unsafe regex: adjacent unbounded quantifiers detected.");
      }
      if (product > maxChoices) {
        maxChoices = product;
      }
    }
  }
  return maxChoices;
}

function extractBranchLeadingTokens(
  branch: string,
  unicodeSetsMode: boolean,
  unicodeMode = false,
  totalCapturingGroups = 0
): string[] | null {
  if (!branch) {
    return null;
  }
  const tokens: string[] = [];
  let pos = 0;
  while (pos < branch.length) {
    const ch = branch[pos];
    if (ch === "^" || ch === "$") {
      if (readQuantifier(branch, pos + 1)) {
        return null;
      }
      pos++;
      continue;
    }
    if (ch === "(") {
      return null;
    }
    if (
      ch === "*" ||
      ch === "+" ||
      ch === "?" ||
      (ch === "{" && readQuantifier(branch, pos) !== null)
    ) {
      return null;
    }
    if (ch === "[") {
      let end = pos + 1;
      let depth = 1;
      while (end < branch.length) {
        const c = branch[end];
        if (c === "\\" && end + 1 < branch.length) {
          end += 2;
          continue;
        }
        if (unicodeSetsMode && c === "[") {
          depth++;
          end++;
          continue;
        }
        if (c === "]") {
          if (unicodeSetsMode && depth > 1) {
            depth--;
            end++;
            continue;
          }
          break;
        }
        end++;
      }
      if (end >= branch.length) {
        return null;
      }
      const atomToken = branch.slice(pos, end + 1);
      tokens.push(atomToken);
      const q = readQuantifier(branch, end + 1);
      if (!q || q.min > 0) {
        return tokens;
      }
      pos = end + 1 + q.length;
      continue;
    }
    if (ch === "\\") {
      if (pos + 1 >= branch.length) {
        return null;
      }
      const two = branch.slice(pos, pos + 2);
      if (two === "\\b" || two === "\\B") {
        if (readQuantifier(branch, pos + 2)) {
          return null;
        }
        pos += 2;
        continue;
      }
      const esc = readEscapeUnit(branch, pos, false, unicodeMode, totalCapturingGroups);
      if (esc.kind === "any") {
        return null;
      }
      const atomToken =
        esc.kind === "shorthand" && esc.sh ? esc.sh : branch.slice(pos, pos + esc.length);
      tokens.push(atomToken);
      const q = readQuantifier(branch, pos + esc.length);
      if (!q || q.min > 0) {
        return tokens;
      }
      pos += esc.length + q.length;
      continue;
    }
    const atomToken = ch;
    tokens.push(atomToken);
    const q = readQuantifier(branch, pos + 1);
    if (!q || q.min > 0) {
      return tokens;
    }
    pos += 1 + q.length;
  }
  return null;
}

function alternationBranchesMayOverlap(
  branches: string[],
  caseInsensitive: boolean,
  unicodeSetsMode = false,
  unicodeMode = false,
  totalCapturingGroups = 0
): boolean {
  const branchTokenLists: string[][] = [];
  for (const branch of branches) {
    const leading = extractBranchLeadingTokens(
      branch,
      unicodeSetsMode,
      unicodeMode,
      totalCapturingGroups
    );
    if (!leading || leading.length === 0) {
      return true;
    }
    branchTokenLists.push(leading);
  }
  for (let i = 0; i < branchTokenLists.length; i++) {
    for (let j = i + 1; j < branchTokenLists.length; j++) {
      for (const a of branchTokenLists[i]) {
        for (const b of branchTokenLists[j]) {
          if (tokensMayOverlap(a, b, caseInsensitive, unicodeMode, totalCapturingGroups)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function makeGroupFrame(
  branchStartIndex: number,
  lookaroundKind: LookaroundKind = "none"
): GroupFrame {
  return {
    hasQuantifier: false,
    hasHeavyQuantifier: false,
    hasAlternation: false,
    hasOverlappingAlternation: false,
    branchOverlappingAltScale: 1,
    maxBranchOverlappingAltScale: 1,
    branches: [],
    branchStartIndex,
    lookaroundKind,
    branchAnchored: false,
    trailingQuantifiers: [],
    branchNullable: true,
    anyBranchNullable: false,
    allBranchesTrailingQuantifiers: [],
    branchAtStart: true,
    branchLeadingTokens: [],
    allBranchesLeadingTokens: [],
    branchTrailingTokens: [],
    allBranchesTrailingTokens: [],
    branchLeadingQuantifiers: [],
    allBranchesLeadingQuantifiers: [],
    branchSummaries: [],
  };
}

function recordConsumingAtom(
  frame: GroupFrame,
  token: string,
  q: QuantifierInfo | null,
  caseInsensitive: boolean,
  unicodeMode = false,
  totalCapturingGroups = 0
): void {
  if (frame.branchAtStart) {
    addUniqueToken(frame.branchLeadingTokens, token);
  }
  if (q) {
    frame.hasQuantifier = true;
    if (q.isHeavy) {
      frame.hasHeavyQuantifier = true;
    }
    const isVariable = q.choices > 1;
    const isVarRepeating = q.isRepeating && isVariable;
    const maxChoices = isVariable
      ? computeOverlapChoices(
          frame.trailingQuantifiers,
          token,
          q.choices,
          q.isHeavy,
          isVarRepeating,
          caseInsensitive,
          unicodeMode,
          totalCapturingGroups
        )
      : 1;

    let leadFactors: Record<string, number> | undefined;
    if (isVariable) {
      for (const prev of frame.trailingQuantifiers) {
        if (
          prev.leadFactors &&
          tokensMayOverlap(prev.token, token, caseInsensitive, unicodeMode, totalCapturingGroups)
        ) {
          for (const [leadTok, factor] of Object.entries(prev.leadFactors)) {
            if (Number.isFinite(q.choices)) {
              leadFactors = leadFactors ?? {};
              leadFactors[leadTok] = Math.max(leadFactors[leadTok] ?? 0, factor * q.choices);
            }
          }
        }
      }
      if (frame.branchAtStart) {
        leadFactors = leadFactors ?? {};
        leadFactors[token] = Math.max(leadFactors[token] ?? 0, 1);
        addQuantifierToken(frame.branchLeadingQuantifiers, {
          token,
          isHeavy: q.isHeavy,
          isRepeating: isVarRepeating,
          choices: q.choices,
        });
      }
    }

    if (q.min === 0) {
      addUniqueToken(frame.branchTrailingTokens, token);
      if (isVariable) {
        addQuantifierToken(frame.trailingQuantifiers, {
          token,
          isHeavy: q.isHeavy,
          isRepeating: isVarRepeating,
          choices: maxChoices,
          leadFactors,
        });
      }
    } else if (isVariable) {
      frame.branchNullable = false;
      frame.branchAtStart = false;
      frame.branchTrailingTokens = [token];
      frame.trailingQuantifiers = [
        {
          token,
          isHeavy: q.isHeavy,
          isRepeating: isVarRepeating,
          choices: maxChoices,
          leadFactors,
        },
      ];
    } else {
      let carriedHeavy = false;
      let carriedRepeating = false;
      let carriedChoices = 1;
      let carriedLeadFactors: Record<string, number> | undefined;
      for (const prev of frame.trailingQuantifiers) {
        if (!tokensMayOverlap(prev.token, token, caseInsensitive, unicodeMode, totalCapturingGroups)) {
          continue;
        }
        if (prev.isHeavy) carriedHeavy = true;
        if (prev.isRepeating) carriedRepeating = true;
        if (prev.choices > carriedChoices) carriedChoices = prev.choices;
        if (prev.leadFactors) {
          for (const [leadTok, factor] of Object.entries(prev.leadFactors)) {
            carriedLeadFactors = carriedLeadFactors ?? {};
            carriedLeadFactors[leadTok] = Math.max(carriedLeadFactors[leadTok] ?? 0, factor);
          }
        }
      }
      frame.branchNullable = false;
      frame.branchAtStart = false;
      frame.branchTrailingTokens = [token];
      frame.trailingQuantifiers =
        carriedHeavy || carriedChoices > 1
          ? [
              {
                token,
                isHeavy: carriedHeavy,
                isRepeating: carriedRepeating,
                choices: carriedChoices,
                leadFactors: carriedLeadFactors,
              },
            ]
          : [];
    }
  } else {
    let carriedHeavy = false;
    let carriedRepeating = false;
    let carriedChoices = 1;
    let carriedLeadFactors: Record<string, number> | undefined;
    for (const prev of frame.trailingQuantifiers) {
      if (!tokensMayOverlap(prev.token, token, caseInsensitive, unicodeMode, totalCapturingGroups)) {
        continue;
      }
      if (prev.isHeavy) carriedHeavy = true;
      if (prev.isRepeating) carriedRepeating = true;
      if (prev.choices > carriedChoices) carriedChoices = prev.choices;
      if (prev.leadFactors) {
        for (const [leadTok, factor] of Object.entries(prev.leadFactors)) {
          carriedLeadFactors = carriedLeadFactors ?? {};
          carriedLeadFactors[leadTok] = Math.max(carriedLeadFactors[leadTok] ?? 0, factor);
        }
      }
    }
    frame.branchNullable = false;
    frame.branchAtStart = false;
    frame.branchTrailingTokens = [token];
    frame.trailingQuantifiers =
      carriedHeavy || carriedChoices > 1
        ? [
            {
              token,
              isHeavy: carriedHeavy,
              isRepeating: carriedRepeating,
              choices: carriedChoices,
              leadFactors: carriedLeadFactors,
            },
          ]
        : [];
  }
}

/**
 * Validates that a regex pattern does not contain common ReDoS constructs
 * (nested quantifiers, quantified overlapping alternations, huge repetition counts,
 * or adjacent/nullable-bridged unbounded or large-bounded quantifiers) before compiling with `new RegExp`.
 */
export function validateSafeRegexPattern(pattern: string, flags = ""): void {
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new Error("Regex pattern must be a non-empty string.");
  }
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    throw new Error(
      `Regex pattern is too long (${pattern.length} chars; max ${MAX_REGEX_PATTERN_LENGTH}).`
    );
  }

  const caseInsensitive = flags.includes("i");
  const unicodeSetsMode = flags.includes("v");
  const unicodeMode = flags.includes("u") || unicodeSetsMode;
  const totalCapturingGroups = countCapturingGroups(pattern, unicodeSetsMode);
  const stack: GroupFrame[] = [makeGroupFrame(0, "none")];

  let inCharClass = false;
  let charClassStart = -1;
  let charClassDepth = 0;

  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];

    if (inCharClass) {
      if (ch === "\\" && i + 1 < pattern.length) {
        i += 2;
        continue;
      }
      if (unicodeSetsMode && ch === "[") {
        charClassDepth++;
        i++;
        continue;
      }
      if (ch === "]") {
        if (unicodeSetsMode && charClassDepth > 1) {
          charClassDepth--;
          i++;
          continue;
        }
        inCharClass = false;
        charClassDepth = 0;
        const atomToken = pattern.slice(charClassStart, i + 1);
        const q = readQuantifier(pattern, i + 1);
        recordConsumingAtom(
          stack[stack.length - 1],
          atomToken,
          q,
          caseInsensitive,
          unicodeMode,
          totalCapturingGroups
        );
        i += q ? 1 + q.length : 1;
        continue;
      }
      i++;
      continue;
    }

    if (ch === "\\") {
      if (i + 1 >= pattern.length) {
        i++;
        continue;
      }
      const esc = readEscapeUnit(pattern, i, false, unicodeMode, totalCapturingGroups);
      let atomToken: string;
      if (esc.kind === "shorthand" && esc.sh) {
        atomToken = esc.sh;
      } else if (esc.kind === "any") {
        const two = pattern.slice(i, i + 2);
        atomToken = two === "\\b" || two === "\\B" ? two : "unicodeProp";
      } else {
        atomToken = pattern.slice(i, i + esc.length);
      }

      const q = readQuantifier(pattern, i + esc.length);
      if (atomToken === "\\b" || atomToken === "\\B") {
        if (q) {
          stack[stack.length - 1].hasQuantifier = true;
          if (q.isHeavy) {
            stack[stack.length - 1].hasHeavyQuantifier = true;
          }
        }
      } else {
        recordConsumingAtom(
          stack[stack.length - 1],
          atomToken,
          q,
          caseInsensitive,
          unicodeMode,
          totalCapturingGroups
        );
      }
      i += esc.length + (q ? q.length : 0);
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      charClassStart = i;
      charClassDepth = 1;
      i++;
      continue;
    }

    if (ch === "(") {
      if (stack.length >= MAX_GROUP_DEPTH) {
        throw new Error(`Unsafe regex: group nesting exceeds maximum depth of ${MAX_GROUP_DEPTH}.`);
      }
      let nextIdx = i + 1;
      let lookaroundKind: LookaroundKind = "none";
      if (pattern[nextIdx] === "?") {
        if (pattern[nextIdx + 1] === ":") {
          nextIdx += 2;
        } else if (pattern[nextIdx + 1] === "=" || pattern[nextIdx + 1] === "!") {
          nextIdx += 2;
          lookaroundKind = "ahead";
        } else if (
          pattern.slice(nextIdx, nextIdx + 3) === "?<=" ||
          pattern.slice(nextIdx, nextIdx + 3) === "?<!"
        ) {
          nextIdx += 3;
          lookaroundKind = "behind";
        } else if (pattern[nextIdx + 1] === "<") {
          const endName = pattern.indexOf(">", nextIdx + 2);
          if (endName !== -1) nextIdx = endName + 1;
        }
      }
      stack.push(makeGroupFrame(nextIdx, lookaroundKind));
      i = nextIdx;
      continue;
    }

    if (ch === "|") {
      const top = stack[stack.length - 1];
      top.hasAlternation = true;
      top.branches.push(pattern.slice(top.branchStartIndex, i));
      top.branchStartIndex = i + 1;
      if (top.branchNullable) top.anyBranchNullable = true;
      top.branchSummaries.push({
        nullable: top.branchNullable,
        leadingTokens: top.branchLeadingTokens,
        leadingQuantifiers: top.branchLeadingQuantifiers,
        trailingTokens: top.branchTrailingTokens,
        trailingQuantifiers: top.trailingQuantifiers,
      });
      mergeQuantifierTokens(top.allBranchesTrailingQuantifiers, top.trailingQuantifiers);
      mergeQuantifierTokens(top.allBranchesLeadingQuantifiers, top.branchLeadingQuantifiers);
      mergeUniqueTokens(top.allBranchesLeadingTokens, top.branchLeadingTokens);
      mergeUniqueTokens(top.allBranchesTrailingTokens, top.branchTrailingTokens);
      top.trailingQuantifiers = [];
      top.branchNullable = true;
      top.branchAnchored = false;
      top.branchLeadingQuantifiers = [];
      top.branchLeadingTokens = [];
      top.branchTrailingTokens = [];
      top.branchAtStart = true;
      top.maxBranchOverlappingAltScale = Math.max(
        top.maxBranchOverlappingAltScale,
        top.branchOverlappingAltScale
      );
      top.branchOverlappingAltScale = 1;
      i++;
      continue;
    }

    if (ch === ")") {
      if (stack.length > 1) {
        const closed = stack.pop()!;
        closed.branches.push(pattern.slice(closed.branchStartIndex, i));
        const closedNullable = closed.anyBranchNullable || closed.branchNullable;
        closed.branchSummaries.push({
          nullable: closed.branchNullable,
          leadingTokens: closed.branchLeadingTokens,
          leadingQuantifiers: closed.branchLeadingQuantifiers,
          trailingTokens: closed.branchTrailingTokens,
          trailingQuantifiers: closed.trailingQuantifiers,
        });
        mergeQuantifierTokens(closed.allBranchesTrailingQuantifiers, closed.trailingQuantifiers);
        mergeQuantifierTokens(closed.allBranchesLeadingQuantifiers, closed.branchLeadingQuantifiers);
        mergeUniqueTokens(closed.allBranchesLeadingTokens, closed.branchLeadingTokens);
        mergeUniqueTokens(closed.allBranchesTrailingTokens, closed.branchTrailingTokens);

        const parent = stack[stack.length - 1];
        if (closed.hasQuantifier) {
          parent.hasQuantifier = true;
        }
        if (closed.hasHeavyQuantifier) {
          parent.hasHeavyQuantifier = true;
        }

        const q = readQuantifier(pattern, i + 1);
        if (closed.lookaroundKind !== "none") {
          if (q) {
            parent.hasQuantifier = true;
            if (q.isHeavy) {
              parent.hasHeavyQuantifier = true;
            }
            if (q.isRepeating && closed.hasQuantifier) {
              throw new Error(
                "Unsafe regex: nested quantifiers inside a repeated group are not allowed."
              );
            }
          }

          const closedBoundaryTokens =
            closed.lookaroundKind === "ahead"
              ? closed.allBranchesLeadingTokens
              : closed.allBranchesTrailingTokens;
          const closedBoundaryQuantifiers =
            closed.lookaroundKind === "ahead"
              ? closed.allBranchesLeadingQuantifiers
              : closed.allBranchesTrailingQuantifiers;

          if (parent.trailingQuantifiers.length > 0) {
            for (const nextTok of closedBoundaryQuantifiers) {
              computeOverlapChoices(
                parent.trailingQuantifiers,
                nextTok.token,
                nextTok.choices,
                nextTok.isHeavy,
                nextTok.isRepeating,
                caseInsensitive,
                unicodeMode,
                totalCapturingGroups
              );
            }
            if (closed.hasHeavyQuantifier) {
              if (!parent.branchAnchored || closedBoundaryTokens.length === 0) {
                throw new Error("Unsafe regex: adjacent unbounded quantifiers detected.");
              }
              for (const prev of parent.trailingQuantifiers) {
                for (const tok of closedBoundaryTokens) {
                  if (
                    tokensMayOverlap(
                      prev.token,
                      tok,
                      caseInsensitive,
                      unicodeMode,
                      totalCapturingGroups
                    )
                  ) {
                    throw new Error("Unsafe regex: adjacent unbounded quantifiers detected.");
                  }
                }
              }
            }
          }

          if (parent.branchAtStart && parent.branchNullable) {
            mergeUniqueTokens(parent.branchLeadingTokens, closedBoundaryTokens);
            mergeQuantifierTokens(parent.branchLeadingQuantifiers, closedBoundaryQuantifiers);
            if (closed.hasHeavyQuantifier) {
              for (const tok of closedBoundaryTokens) {
                addQuantifierToken(parent.branchLeadingQuantifiers, {
                  token: tok,
                  isHeavy: true,
                  isRepeating: true,
                  choices: Infinity,
                });
              }
            }
          }

          if (closed.lookaroundKind === "behind") {
            mergeQuantifierTokens(
              parent.trailingQuantifiers,
              closed.allBranchesTrailingQuantifiers
            );
            if (!parent.branchAnchored && closed.hasHeavyQuantifier) {
              for (const tok of closed.allBranchesTrailingTokens) {
                addQuantifierToken(parent.trailingQuantifiers, {
                  token: tok,
                  isHeavy: true,
                  isRepeating: true,
                  choices: Infinity,
                });
              }
            }
          } else if (!parent.branchAnchored) {
            mergeQuantifierTokens(
              parent.trailingQuantifiers,
              closed.allBranchesLeadingQuantifiers
            );
            if (closed.hasHeavyQuantifier) {
              for (const tok of closed.allBranchesLeadingTokens) {
                addQuantifierToken(parent.trailingQuantifiers, {
                  token: tok,
                  isHeavy: true,
                  isRepeating: true,
                  choices: Infinity,
                });
              }
            }
          }

          i += q ? 1 + q.length : 1;
          continue;
        }

        const hasDirectOverlappingAlt =
          closed.hasAlternation &&
          closed.branches.length > 1 &&
          alternationBranchesMayOverlap(
            closed.branches,
            caseInsensitive,
            unicodeSetsMode,
            unicodeMode,
            totalCapturingGroups
          );
        const closedHasOverlappingAlt = closed.hasOverlappingAlternation || hasDirectOverlappingAlt;
        const closedNestedAltScale = Math.max(
          closed.maxBranchOverlappingAltScale,
          closed.branchOverlappingAltScale
        );
        const closedAltScale = hasDirectOverlappingAlt
          ? Math.max(closedNestedAltScale, closed.branches.length)
          : closed.hasOverlappingAlternation
            ? Math.max(2, closedNestedAltScale)
            : 1;

        if (q) {
          parent.hasQuantifier = true;
          if (q.isHeavy) {
            parent.hasHeavyQuantifier = true;
          }
          if (q.isRepeating) {
            if (closed.hasQuantifier) {
              throw new Error(
                "Unsafe regex: nested quantifiers inside a repeated group are not allowed."
              );
            }
            if (closedHasOverlappingAlt) {
              throw new Error(
                "Unsafe regex: repeated alternation with overlapping or wildcard branches is not allowed."
              );
            }
          }
        }

        const groupChoices = q ? q.choices : 1;
        const groupHeavy = q ? q.isHeavy : false;
        const groupVarRepeating = q ? q.isRepeating && groupChoices > 1 : false;
        const groupNullable = q ? q.min === 0 || closedNullable : closedNullable;

        if (groupVarRepeating) {
          const maxGroupChoices = computeOverlapChoices(
            parent.trailingQuantifiers,
            "group",
            groupChoices,
            groupHeavy,
            true,
            caseInsensitive,
            unicodeMode,
            totalCapturingGroups
          );

          if (parent.branchAtStart) {
            addUniqueToken(parent.branchLeadingTokens, "group");
            addQuantifierToken(parent.branchLeadingQuantifiers, {
              token: "group",
              isHeavy: groupHeavy,
              isRepeating: true,
              choices: groupChoices,
            });
          }

          const groupItem: TrailingQuantifier = {
            token: "group",
            isHeavy: groupHeavy,
            isRepeating: true,
            choices: maxGroupChoices,
          };
          if (groupNullable) {
            mergeUniqueTokens(parent.branchTrailingTokens, closed.allBranchesTrailingTokens);
            mergeQuantifierTokens(
              parent.trailingQuantifiers,
              closed.allBranchesTrailingQuantifiers
            );
            addQuantifierToken(parent.trailingQuantifiers, groupItem);
          } else {
            parent.branchNullable = false;
            parent.branchAtStart = false;
            parent.branchTrailingTokens = ["group"];
            parent.trailingQuantifiers = [groupItem];
          }
        } else {
          if (closedHasOverlappingAlt) {
            parent.hasOverlappingAlternation = true;
            parent.branchOverlappingAltScale = Math.min(
              MAX_QUANTIFIER_CHOICE_PRODUCT + 1,
              parent.branchOverlappingAltScale * closedAltScale
            );
          }

          const nextTrailingQuantifiers: TrailingQuantifier[] = [];
          const altScale = hasDirectOverlappingAlt ? closed.branches.length : 1;
          const groupQuantScale = groupChoices > 1 ? groupChoices : 1;
          const leadScale = groupQuantScale * altScale;
          const trailingAltScale = closedHasOverlappingAlt
            ? Math.max(leadScale, groupQuantScale * closedAltScale)
            : leadScale;
          const parentWasAtStart = parent.branchAtStart;

          if (parentWasAtStart) {
            mergeUniqueTokens(parent.branchLeadingTokens, closed.allBranchesLeadingTokens);
          }

          for (const branch of closed.branchSummaries) {
            const branchTrailing = cloneQuantifiers(branch.trailingQuantifiers);
            const inheritedLeadFactorsByToken = new Map<string, Record<string, number>>();
            let maxLeadOverlapChoices = trailingAltScale;

            for (const nextTok of branch.leadingQuantifiers) {
              const effectiveChoices = Number.isFinite(nextTok.choices)
                ? nextTok.choices * leadScale
                : nextTok.choices;
              const updatedChoices = computeOverlapChoices(
                parent.trailingQuantifiers,
                nextTok.token,
                effectiveChoices,
                nextTok.isHeavy,
                nextTok.isRepeating,
                caseInsensitive,
                unicodeMode,
                totalCapturingGroups
              );
              if (Number.isFinite(updatedChoices) && updatedChoices > maxLeadOverlapChoices) {
                maxLeadOverlapChoices = updatedChoices;
              }

              if (parentWasAtStart) {
                addQuantifierToken(parent.branchLeadingQuantifiers, {
                  token: nextTok.token,
                  isHeavy: nextTok.isHeavy || groupHeavy,
                  isRepeating: nextTok.isRepeating,
                  choices: effectiveChoices,
                });
              }

              let parentInherited: Record<string, number> | undefined;
              for (const prev of parent.trailingQuantifiers) {
                if (
                  prev.leadFactors &&
                  tokensMayOverlap(
                    prev.token,
                    nextTok.token,
                    caseInsensitive,
                    unicodeMode,
                    totalCapturingGroups
                  )
                ) {
                  for (const [pLead, pFactor] of Object.entries(prev.leadFactors)) {
                    if (Number.isFinite(effectiveChoices)) {
                      parentInherited = parentInherited ?? {};
                      parentInherited[pLead] = Math.max(
                        parentInherited[pLead] ?? 0,
                        pFactor * effectiveChoices
                      );
                    }
                  }
                }
              }
              if (parentInherited) {
                inheritedLeadFactorsByToken.set(nextTok.token, parentInherited);
              }

              for (const t of branchTrailing) {
                const factor = t.leadFactors?.[nextTok.token];
                if (factor !== undefined) {
                  const propagated = Number.isFinite(updatedChoices)
                    ? updatedChoices * factor
                    : updatedChoices;
                  if (Number.isFinite(propagated) && propagated > MAX_QUANTIFIER_CHOICE_PRODUCT) {
                    throw new Error("Unsafe regex: adjacent unbounded quantifiers detected.");
                  }
                  if (propagated > t.choices) {
                    t.choices = propagated;
                  }
                }
              }
            }

            for (const t of branchTrailing) {
              const newFactors: Record<string, number> = {};
              if (t.leadFactors) {
                for (const [k, factor] of Object.entries(t.leadFactors)) {
                  if (parentWasAtStart) {
                    newFactors[k] = Math.max(newFactors[k] ?? 0, factor);
                  }
                  const pInherited = inheritedLeadFactorsByToken.get(k);
                  if (pInherited) {
                    for (const [pLead, pFactor] of Object.entries(pInherited)) {
                      newFactors[pLead] = Math.max(newFactors[pLead] ?? 0, pFactor * factor);
                    }
                  }
                }
              }
              t.leadFactors = Object.keys(newFactors).length > 0 ? newFactors : undefined;
            }

            if (leadScale > 1) {
              for (const leadTok of branch.leadingTokens) {
                if (!branch.leadingQuantifiers.some((lq) => lq.token === leadTok)) {
                  const leadOverlap = computeOverlapChoices(
                    parent.trailingQuantifiers,
                    leadTok,
                    leadScale,
                    groupHeavy,
                    false,
                    caseInsensitive,
                    unicodeMode,
                    totalCapturingGroups
                  );
                  if (leadOverlap > maxLeadOverlapChoices) {
                    maxLeadOverlapChoices = leadOverlap;
                  }
                  if (parentWasAtStart) {
                    addQuantifierToken(parent.branchLeadingQuantifiers, {
                      token: leadTok,
                      isHeavy: groupHeavy,
                      isRepeating: false,
                      choices: leadScale,
                    });
                  }
                }
              }
            }

            if (leadScale > 1 || trailingAltScale > 1) {
              const trailingToks =
                branch.trailingTokens.length > 0 ? branch.trailingTokens : ["group"];
              for (const tok of trailingToks) {
                if (branchTrailing.some((entry) => entry.token === tok)) {
                  continue;
                }
                const updatedChoices = Math.max(
                  maxLeadOverlapChoices,
                  computeOverlapChoices(
                    parent.trailingQuantifiers,
                    tok,
                    trailingAltScale,
                    false,
                    false,
                    caseInsensitive,
                    unicodeMode,
                    totalCapturingGroups
                  )
                );
                let tokFactors: Record<string, number> | undefined;
                if (parentWasAtStart) {
                  tokFactors = { [tok]: 1 };
                }
                for (const prev of parent.trailingQuantifiers) {
                  if (
                    prev.leadFactors &&
                    tokensMayOverlap(
                      prev.token,
                      tok,
                      caseInsensitive,
                      unicodeMode,
                      totalCapturingGroups
                    )
                  ) {
                    for (const [pLead, pFactor] of Object.entries(prev.leadFactors)) {
                      tokFactors = tokFactors ?? {};
                      tokFactors[pLead] = Math.max(
                        tokFactors[pLead] ?? 0,
                        pFactor * trailingAltScale
                      );
                    }
                  }
                }
                addQuantifierToken(branchTrailing, {
                  token: tok,
                  isHeavy: false,
                  isRepeating: false,
                  choices: updatedChoices,
                  leadFactors: tokFactors,
                });
              }
            }

            mergeQuantifierTokens(nextTrailingQuantifiers, branchTrailing);
          }

          if (groupNullable) {
            mergeUniqueTokens(parent.branchTrailingTokens, closed.allBranchesTrailingTokens);
            mergeQuantifierTokens(parent.trailingQuantifiers, nextTrailingQuantifiers);
          } else {
            parent.branchNullable = false;
            parent.branchAtStart = false;
            parent.branchTrailingTokens = [...closed.allBranchesTrailingTokens];
            parent.trailingQuantifiers = nextTrailingQuantifiers;
          }
        }

        i += q ? 1 + q.length : 1;
        continue;
      }
      i++;
      continue;
    }

    if (ch === "^" || ch === "$") {
      const top = stack[stack.length - 1];
      if (ch === "^" && top.branchAtStart && top.branchNullable) {
        top.branchAnchored = true;
      }
      const q = readQuantifier(pattern, i + 1);
      if (q) {
        top.hasQuantifier = true;
        if (q.isHeavy) {
          top.hasHeavyQuantifier = true;
        }
      }
      i += q ? 1 + q.length : 1;
      continue;
    }

    // Standalone atom (literal char or `.`)
    const q = readQuantifier(pattern, i + 1);
    recordConsumingAtom(
      stack[stack.length - 1],
      ch,
      q,
      caseInsensitive,
      unicodeMode,
      totalCapturingGroups
    );
    i += q ? 1 + q.length : 1;
  }
}

export function compileSafeRegex(pattern: string, flags = ""): RegExp {
  const seen = new Set<string>();
  for (const ch of flags) {
    if (!"gimsuvy".includes(ch)) {
      throw new Error(`Invalid regex flag '${ch}'.`);
    }
    if (seen.has(ch)) {
      throw new Error(`Duplicate regex flag '${ch}'.`);
    }
    seen.add(ch);
  }
  validateSafeRegexPattern(pattern, flags);
  return new RegExp(pattern, flags);
}

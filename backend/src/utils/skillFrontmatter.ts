function parseYamlFrontmatterScalars(frontmatter: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = frontmatter.replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) {
      i++;
      continue;
    }

    const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!match) {
      i++;
      continue;
    }

    const key = match[1].trim();
    const rawVal = match[2].trim();
    const blockMatch = rawVal.match(/^([|>])(?:([+-])(\d+)?|(\d+)([+-])?)?(?:\s+#.*)?$/);

    if (blockMatch) {
      const style = blockMatch[1]; // "|" literal or ">" folded
      const chomp = blockMatch[2] || blockMatch[5] || "";
      const indentStr = blockMatch[3] || blockMatch[4];
      const explicitIndent = indentStr ? Number(indentStr) : null;
      i++;

      const rawBlockLines: string[] = [];
      while (i < lines.length) {
        const nextLine = lines[i];
        if (nextLine.trim() === "") {
          rawBlockLines.push("");
          i++;
          continue;
        }
        const indent = nextLine.length - nextLine.trimStart().length;
        if (indent === 0) break;
        rawBlockLines.push(nextLine);
        i++;
      }

      // Compute common minimum indentation across non-empty lines
      let minIndent = explicitIndent ?? Infinity;
      if (explicitIndent === null) {
        for (const bl of rawBlockLines) {
          if (bl.trim() === "") continue;
          const ind = bl.length - bl.trimStart().length;
          if (ind < minIndent) minIndent = ind;
        }
      }
      if (!Number.isFinite(minIndent)) minIndent = 0;

      const dedented = rawBlockLines.map((bl) =>
        bl.trim() === "" ? "" : bl.slice(Math.min(minIndent, bl.length))
      );

      let joined: string;
      if (style === ">") {
        // Fold consecutive single newlines into spaces while keeping blank-line paragraph breaks
        const outParts: string[] = [];
        let paraBuf: string[] = [];
        for (const dl of dedented) {
          if (dl === "") {
            if (paraBuf.length > 0) {
              outParts.push(paraBuf.join(" "));
              paraBuf = [];
            }
            outParts.push("");
          } else {
            paraBuf.push(dl.trim());
          }
        }
        if (paraBuf.length > 0) outParts.push(paraBuf.join(" "));
        joined = outParts.join("\n");
      } else {
        joined = dedented.join("\n");
      }

      if (chomp === "+") {
        result[key] = joined;
      } else {
        result[key] = joined.replace(/\n+$/, "");
      }
      continue;
    }

    // Single-line or plain indented continuation scalar
    i++;
    let val = rawVal;
    const isDoubleQuoted = val.startsWith('"') && val.endsWith('"') && val.length >= 2;
    const isSingleQuoted = val.startsWith("'") && val.endsWith("'") && val.length >= 2;

    if (isDoubleQuoted) {
      val = val
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    } else if (isSingleQuoted) {
      val = val.slice(1, -1).replace(/''/g, "'");
    } else {
      // Collect plain indented continuation lines (if any)
      const contLines: string[] = val ? [val] : [];
      while (i < lines.length) {
        const nextLine = lines[i];
        if (nextLine.trim() === "") {
          // Peek ahead to see if another indented line follows
          let peek = i + 1;
          while (peek < lines.length && lines[peek].trim() === "") peek++;
          if (peek < lines.length && lines[peek].length - lines[peek].trimStart().length > 0) {
            i++;
            continue;
          }
          break;
        }
        const indent = nextLine.length - nextLine.trimStart().length;
        if (indent === 0) break;
        contLines.push(nextLine.trim());
        i++;
      }
      val = contLines.join(" ").trim();
    }

    result[key] = val;
  }

  return result;
}

export function parseSkillMarkdown(markdown: string): { name: string; description: string; instructions: string } {
  let name = "";
  let description = "";
  let instructions = markdown;

  const normalized = markdown.replace(/^\uFEFF/, "");
  const fmMatch = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    const frontmatter = fmMatch[1];
    instructions = normalized.slice(fmMatch[0].length).trim();
    const parsed = parseYamlFrontmatterScalars(frontmatter);
    if (parsed.name) name = parsed.name;
    if (parsed.description) description = parsed.description;
  }

  return { name, description, instructions };
}

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-skills-backends-test-"));
process.env.BLOMBRAIN_DATA_DIR = tempDataDir;

const { parseSkillMarkdown } = await import("../../utils/skillFrontmatter.js");
const { backendRegistry } = await import("../../registry.js");
const { backendProcessManager } = await import("../backendProcesses.js");
const { createBlombrainApp } = await import("../../appFactory.js");
const {
  getSkillFiles,
  getSkillScripts,
  resolveSkillFilePath,
  resolveSkillScriptPath,
  upsertSkill,
  getSkillById,
} = await import("../skills.js");
const { builtInToolRegistry } = await import("../builtinTools/index.js");
const { filterBuiltInToolsForSubagent } = await import("../builtinTools/tools/subagentTools.js");
const { resolveSlashInjections } = await import("../toolRouter.js");

after(async () => {
  try {
    await backendProcessManager.stopAll(1500);
  } catch { }
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch { }
});

describe("parseSkillMarkdown YAML frontmatter", () => {
  it("parses literal block scalar (description: |) from modern-web-guidance example", () => {
    const md = `---
name: modern-web-guidance
description: |
  Search tool for modern web development best practices. MANDATORY: Execute FIRST for all HTML/CSS and clientside JS tasks. Do NOT skip - web APIs evolve rapidly and training weights contain obsolete patterns.
  Trigger immediately for: modals/dialogs/popovers, tables, dark mode, anchor positioning, container queries, view transitions, scroll-driven animations, parallax/reveals, forms, validation, autofill, accessibility, custom selects, scrollbars, CWV (LCP, INP, CLS), content-visibility, fetch priority, image optimization, security, passkeys, HTML sanitization, web components, dates/timezones, built-in AI, WebAssembly, standard HTML/CSS/DOM in frameworks, etc.
  DO NOT trigger for: backend (SQL, ORMs, API routes), infra/scripts (CI/CD, Docker, Actions, Python/Go, Git), or tooling/trivial (Vite, tsconfig, ESLint, tests, copy/renames, 3P docs), etc.
---

# Modern Web Guidance

Search and retrieve standardized modern web best practices.

---

## Section After Rule
Body text here.
`;
    const parsed = parseSkillMarkdown(md);
    assert.equal(parsed.name, "modern-web-guidance");
    assert.notEqual(parsed.description, "|");
    assert.ok(parsed.description.startsWith("Search tool for modern web development best practices."));
    assert.ok(parsed.description.includes("Trigger immediately for: modals/dialogs/popovers"));
    assert.ok(parsed.description.includes("DO NOT trigger for: backend"));
    assert.equal(parsed.description.split("\n").length, 3);
    assert.ok(parsed.instructions.startsWith("# Modern Web Guidance"));
    assert.ok(parsed.instructions.includes("## Section After Rule"));
  });

  it("parses folded block scalars (>, >-) and preserves blank-line paragraph breaks", () => {
    const md = `---
name: folded-skill
description: >-
  First line of paragraph one
  continued on second line.

  Second paragraph starts here.
---

Instructions body.
`;
    const parsed = parseSkillMarkdown(md);
    assert.equal(parsed.name, "folded-skill");
    assert.equal(
      parsed.description,
      "First line of paragraph one continued on second line.\n\nSecond paragraph starts here.",
    );
    assert.equal(parsed.instructions, "Instructions body.");
  });

  it("parses chomp/indent indicators (|-, |2-) and quoted scalars", () => {
    const md = `---
name: "quoted-skill"
description: |2-
    Line A
      Indented Line B
---

Do the thing.
`;
    const parsed = parseSkillMarkdown(md);
    assert.equal(parsed.name, "quoted-skill");
    assert.equal(parsed.description, "  Line A\n    Indented Line B");
    assert.equal(parsed.instructions, "Do the thing.");
  });
});

describe("Backend stopCommand lifecycle", () => {
  it("runs stopCommand on Stop, Restart, Disable, Delete, and stopAll (app close)", async () => {
    const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-stopcmd-"));
    const logFile = path.join(markerDir, "stop-events.log");
    const startFile = path.join(markerDir, "start-events.log");

    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      logLevel: "silent",
      trustProxy: false,
    });

    try {
      const stopCmd = `echo stopped >> "${logFile}"`;
      const launchCmd = `echo started >> "${startFile}"; sleep 30`;

      // 1. Create backend with both launchCommand and stopCommand
      const createRes = await app.inject({
        method: "POST",
        url: "/api/backends",
        payload: {
          id: "stop-test",
          name: "Stop Test Backend",
          baseUrl: "http://127.0.0.1:19999",
          prefix: "stoptest",
          launchCommand: launchCmd,
          stopCommand: stopCmd,
          launchCwd: markerDir,
          isEnabled: true,
        },
      });
      assert.equal(createRes.statusCode, 201);
      const created = createRes.json();
      assert.equal(created.stopCommand, stopCmd);
      assert.equal(created.launchCommand, launchCmd);

      // Give launch command a moment to start
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(backendProcessManager.isRunning("stop-test"), true);

      // 2. Manual Stop button -> runs stopCommand and stops running process
      const stopRes = await app.inject({
        method: "POST",
        url: "/api/backends/stop-test/process/stop",
      });
      assert.equal(stopRes.statusCode, 200);
      assert.equal(backendProcessManager.isRunning("stop-test"), false);
      const afterManualStop = fs.readFileSync(logFile, "utf-8").trim().split("\n");
      assert.equal(afterManualStop.length, 1);

      // Verify logs recorded the stop command
      const logsRes = await app.inject({
        method: "GET",
        url: "/api/backends/stop-test/logs",
      });
      assert.equal(logsRes.statusCode, 200);
      const logsText = (logsRes.json().lines as string[]).join("\n");
      assert.ok(logsText.includes("running stop command:"));

      // 3. Restart button -> runs stopCommand and starts launchCommand again
      const restartRes = await app.inject({
        method: "POST",
        url: "/api/backends/stop-test/process/restart",
      });
      assert.equal(restartRes.statusCode, 200);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(backendProcessManager.isRunning("stop-test"), true);
      const afterRestart = fs.readFileSync(logFile, "utf-8").trim().split("\n");
      assert.equal(afterRestart.length, 2);

      // 4. Disable backend -> runs stopCommand and stops process
      const disableRes = await app.inject({
        method: "POST",
        url: "/api/backends/stop-test/enabled",
        payload: { enabled: false },
      });
      assert.equal(disableRes.statusCode, 200);
      assert.equal(backendProcessManager.isRunning("stop-test"), false);
      const afterDisable = fs.readFileSync(logFile, "utf-8").trim().split("\n");
      assert.equal(afterDisable.length, 3);

      // 5. Re-enable and test stopAll (app shutdown), including a backend with ONLY stopCommand
      const enableRes = await app.inject({
        method: "POST",
        url: "/api/backends/stop-test/enabled",
        payload: { enabled: true },
      });
      assert.equal(enableRes.statusCode, 200);

      const onlyStopFile = path.join(markerDir, "only-stop.log");
      backendRegistry.add({
        id: "stop-only",
        name: "Stop Only Backend",
        baseUrl: "http://127.0.0.1:19998",
        prefix: "stoponly",
        launchCommand: null,
        stopCommand: `echo shutdown >> "${onlyStopFile}"`,
        launchCwd: markerDir,
        isEnabled: true,
      });

      await backendProcessManager.stopAll(3000);
      assert.equal(backendProcessManager.isRunning("stop-test"), false);
      const afterStopAll = fs.readFileSync(logFile, "utf-8").trim().split("\n");
      assert.equal(afterStopAll.length, 4);
      assert.equal(fs.readFileSync(onlyStopFile, "utf-8").trim(), "shutdown");

      // 6. Delete enabled backend -> runs stopCommand before removing
      const delRes = await app.inject({
        method: "DELETE",
        url: "/api/backends/stop-only",
      });
      assert.equal(delRes.statusCode, 204);
      const afterDeleteLines = fs.readFileSync(onlyStopFile, "utf-8").trim().split("\n");
      assert.equal(afterDeleteLines.length, 2);
    } finally {
      await app.close();
      fs.rmSync(markerDir, { recursive: true, force: true });
    }
  });
});

describe("Skill companion files, scripts, subagent access, and folder upload", () => {
  it("discovers, reads, and executes nested and flattened skill files safely", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-skill-files-"));
    try {
      // 1. Standard nested skill directory
      const nestedDir = path.join(tmpRoot, "ideogram-4-6");
      fs.mkdirSync(path.join(nestedDir, "references"), { recursive: true });
      fs.mkdirSync(path.join(nestedDir, "scripts"), { recursive: true });
      fs.mkdirSync(path.join(nestedDir, "node_modules", "ignored-pkg"), { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, "SKILL.md"),
        "---\nname: ideogram-4-6\ndescription: Image prompt helper\n---\nRead references/text-to-image-system-prompt.md and run caption_tool.py.",
        "utf-8"
      );
      fs.writeFileSync(
        path.join(nestedDir, "references", "text-to-image-system-prompt.md"),
        "Line 1: System rules\nLine 2: Keep descriptions vivid\nLine 3: Always specify lighting\n",
        "utf-8"
      );
      fs.writeFileSync(
        path.join(nestedDir, "scripts", "caption_tool.py"),
        "import os, sys\nprint('SKILL_DIR=' + os.environ.get('SKILL_DIR', ''))\nprint('ARGS=' + ','.join(sys.argv[1:]))\n",
        "utf-8"
      );
      fs.writeFileSync(path.join(nestedDir, ".hidden-secret.txt"), "do not expose", "utf-8");
      fs.writeFileSync(path.join(nestedDir, "node_modules", "ignored-pkg", "index.js"), "ignored", "utf-8");

      const outsideFile = path.join(tmpRoot, "outside.txt");
      fs.writeFileSync(outsideFile, "outside secret", "utf-8");
      fs.symlinkSync(outsideFile, path.join(nestedDir, "references", "escape-link.md"));

      const nestedFiles = getSkillFiles(nestedDir);
      assert.deepEqual(nestedFiles, [
        "references/text-to-image-system-prompt.md",
        "scripts/caption_tool.py",
      ]);
      assert.deepEqual(getSkillScripts(nestedDir), ["caption_tool.py"]);

      // 2. Flattened legacy upload directory (no references/ or scripts/ subdirs)
      const flatDir = path.join(tmpRoot, "legacy-flat");
      fs.mkdirSync(flatDir, { recursive: true });
      fs.writeFileSync(
        path.join(flatDir, "SKILL.md"),
        "---\nname: legacy-flat\ndescription: Flattened skill\n---\nLegacy instructions.",
        "utf-8"
      );
      fs.writeFileSync(path.join(flatDir, "guide.md"), "Flattened guide content", "utf-8");
      fs.writeFileSync(
        path.join(flatDir, "helper.js"),
        "console.log('FLAT_OK:' + process.env.SKILL_DIR);",
        "utf-8"
      );

      assert.deepEqual(getSkillFiles(flatDir), ["guide.md", "helper.js"]);
      assert.deepEqual(getSkillScripts(flatDir), ["helper.js"]);

      const nestedSkill = upsertSkill({
        name: "ideogram-4-6",
        description: "Image prompt helper",
        instructions: "Read references/text-to-image-system-prompt.md and run caption_tool.py.",
        dirPath: nestedDir,
        isEnabled: true,
      });
      const flatSkill = upsertSkill({
        name: "legacy-flat",
        description: "Flattened skill",
        instructions: "Legacy instructions.",
        dirPath: flatDir,
        isEnabled: true,
      });

      const activeSkills = [nestedSkill, flatSkill];

      // Path resolution tests (including guessed prefixes and legacy basename fallback)
      assert.equal(
        resolveSkillFilePath(activeSkills, "references/text-to-image-system-prompt.md", "ideogram-4-6")?.relPath,
        "references/text-to-image-system-prompt.md"
      );
      assert.equal(
        resolveSkillFilePath(activeSkills, "ideogram-4-6/references/text-to-image-system-prompt.md")?.relPath,
        "references/text-to-image-system-prompt.md"
      );
      assert.equal(
        resolveSkillFilePath(activeSkills, "/skills/ideogram-4-6/references/text-to-image-system-prompt.md")?.relPath,
        "references/text-to-image-system-prompt.md"
      );
      assert.equal(
        resolveSkillFilePath(activeSkills, "references/guide.md", "legacy-flat")?.relPath,
        "guide.md"
      );

      // Traversal and symlink rejections
      assert.equal(resolveSkillFilePath(activeSkills, "../outside.txt"), null);
      assert.equal(resolveSkillFilePath(activeSkills, "references/escape-link.md", "ideogram-4-6"), null);
      assert.equal(resolveSkillScriptPath(nestedDir, "../outside.txt"), null);
      assert.equal(resolveSkillScriptPath(nestedDir, "scripts/caption_tool.py")?.relPath, "caption_tool.py");
      assert.equal(resolveSkillScriptPath(flatDir, "scripts/helper.js")?.relPath, "helper.js");

      const ctx: any = {
        conversationId: "11111111-1111-4111-8111-111111111111",
        activeSkillIds: activeSkills.map((s) => s.id),
        activeSkills,
      };

      // Tool availability & read_skill_file execution
      const readSkillTool = builtInToolRegistry.getTool("read_skill_file")!;
      assert.ok(readSkillTool);
      assert.equal(readSkillTool.isAvailable?.(ctx), true);

      const directRes = await readSkillTool.execute(
        {
          skill_name: "ideogram-4-6",
          path: "references/text-to-image-system-prompt.md",
          start_line: 2,
          end_line: 3,
        },
        ctx
      );
      assert.equal(directRes.isError, undefined);
      assert.ok(directRes.content.includes("ideogram-4-6/references/text-to-image-system-prompt.md"));
      assert.ok(directRes.content.includes("Keep descriptions vivid"));
      assert.ok(!directRes.content.includes("Line 1: System rules"));

      const prefixedRes = await readSkillTool.execute(
        { path: "/skills/ideogram-4-6/references/text-to-image-system-prompt.md" },
        ctx
      );
      assert.equal(prefixedRes.isError, undefined);
      assert.ok(prefixedRes.content.includes("Line 1: System rules"));

      const traversalRes = await readSkillTool.execute({ path: "../outside.txt" }, ctx);
      assert.equal(traversalRes.isError, true);

      // read_file and list_files fallback support for active skill companion files
      const readFileTool = builtInToolRegistry.getTool("read_file")!;
      const readFileFallback = await readFileTool.execute(
        { filename: "ideogram-4-6/references/text-to-image-system-prompt.md" },
        ctx
      );
      assert.equal(readFileFallback.isError, undefined);
      assert.ok(readFileFallback.content.includes("Always specify lighting"));

      const listFilesTool = builtInToolRegistry.getTool("list_files")!;
      const listRes = await listFilesTool.execute({}, ctx);
      assert.ok(listRes.content.includes("ideogram-4-6/references/text-to-image-system-prompt.md"));
      assert.ok(listRes.content.includes("legacy-flat/guide.md"));

      // execute_skill_script works for both nested scripts/ and flattened root scripts
      const execScriptTool = builtInToolRegistry.getTool("execute_skill_script")!;
      const nestedScriptRes = await execScriptTool.execute(
        { skill_name: "ideogram-4-6", script_name: "scripts/caption_tool.py", args: ["cat", "iss"] },
        ctx
      );
      assert.equal(nestedScriptRes.isError, false, nestedScriptRes.content);
      assert.ok(nestedScriptRes.content.includes(`SKILL_DIR=${nestedDir}`));
      assert.ok(nestedScriptRes.content.includes("ARGS=cat,iss"));

      const flatScriptRes = await execScriptTool.execute(
        { skill_name: "legacy-flat", script_name: "scripts/helper.js" },
        ctx
      );
      assert.equal(flatScriptRes.isError, false, flatScriptRes.content);
      assert.ok(flatScriptRes.content.includes(`FLAT_OK:${flatDir}`));

      // Slash injection auto-includes read_skill_file and execute_skill_script
      const slashResult = await resolveSlashInjections([], "/ideogram-4-6 draw a cat");
      assert.equal(slashResult.hasInjections, true);
      assert.ok(slashResult.selectedSkills.some((s) => s.id === nestedSkill.id));
      assert.ok(slashResult.selectedBuiltInTools.some((t) => t.name === "read_skill_file"));
      assert.ok(slashResult.selectedBuiltInTools.some((t) => t.name === "execute_skill_script"));

      // Subagents (both read-only and read-write) receive read_skill_file and execute_skill_script
      const roSubagentTools = filterBuiltInToolsForSubagent(
        builtInToolRegistry.getAllTools(),
        { ...ctx, isSubagent: true },
        { allowWrites: false, allowNetwork: false }
      ).map((t) => t.name);
      assert.ok(roSubagentTools.includes("read_skill_file"));
      assert.ok(roSubagentTools.includes("execute_skill_script"));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("preserves nested subdirectories on POST /api/skills/upload", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      logLevel: "silent",
      trustProxy: false,
    });

    try {
      const boundary = "----BlombrainSkillUploadTestBoundary";
      const parts: string[] = [];
      const addField = (name: string, value: string) => {
        parts.push(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
            `${value}\r\n`
        );
      };
      const addFile = (filename: string, content: string) => {
        parts.push(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="files"; filename="${filename}"\r\n` +
            `Content-Type: text/plain\r\n\r\n` +
            `${content}\r\n`
        );
      };

      addField("paths", "my-uploaded-skill/SKILL.md");
      addFile(
        "SKILL.md",
        "---\nname: my-uploaded-skill\ndescription: Uploaded nested skill\n---\nUse references/prompt.md."
      );
      addField("paths", "my-uploaded-skill/references/prompt.md");
      addFile("prompt.md", "# Nested Prompt Reference\nHello from references/");
      addField("paths", "my-uploaded-skill/scripts/run_me.py");
      addFile("run_me.py", "print('uploaded script ok')");
      parts.push(`--${boundary}--\r\n`);

      const res = await app.inject({
        method: "POST",
        url: "/api/skills/upload",
        headers: {
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: parts.join(""),
      });

      assert.equal(res.statusCode, 200, res.body);
      const uploaded = res.json();
      assert.equal(uploaded.name, "my-uploaded-skill");
      assert.ok(uploaded.dirPath);

      const savedSkill = getSkillById(uploaded.id);
      assert.ok(savedSkill?.dirPath);
      assert.deepEqual(getSkillFiles(savedSkill.dirPath), [
        "references/prompt.md",
        "scripts/run_me.py",
      ]);
      assert.deepEqual(getSkillScripts(savedSkill.dirPath), ["run_me.py"]);
    } finally {
      await app.close();
    }
  });
});

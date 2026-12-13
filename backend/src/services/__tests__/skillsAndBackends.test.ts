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
const { default: db } = await import("../../db.js");
const { builtInToolRegistry } = await import("../builtinTools/index.js");
const { filterBuiltInToolsForSubagent, spawnSubagentToolDef } = await import("../builtinTools/tools/subagentTools.js");
const { parseBooleanArg, compileSafeRegex } = await import("../builtinTools/tools/argParsers.js");
const { validateWorkspaceDirectory } = await import("../builtinTools/tools/workspaceUtils.js");
const { deriveSuggestedRulePattern } = await import("../commandAllowlist.js");
const { isClearlyReadOnlyOfflineCommand } = await import("../sandbox/readOnlyClassifier.js");
const { extractDocxText, extractDocumentTextAsync } = await import("../documentExtractor.js");
const { buildSubagentSystemPrompt } = await import("../agent/promptBuilders.js");
const { executeSkillScriptTool } = await import("../scriptExecution.js");
const { isMcpToolAllowedForReadOnlySubagent } = await import("../subagents/subagentManager.js");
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

      // Read-only subagents receive read_skill_file but NOT execute_skill_script
      const roSubagentTools = filterBuiltInToolsForSubagent(
        builtInToolRegistry.getAllTools(),
        { ...ctx, isSubagent: true },
        { allowWrites: false, allowNetwork: false }
      ).map((t) => t.name);
      assert.ok(roSubagentTools.includes("read_skill_file"));
      assert.equal(roSubagentTools.includes("execute_skill_script"), false);

      // Read-write subagents receive both read_skill_file and execute_skill_script
      const rwSubagentTools = filterBuiltInToolsForSubagent(
        builtInToolRegistry.getAllTools(),
        { ...ctx, isSubagent: true, subagentAllowWrites: true },
        { allowWrites: true, allowNetwork: false }
      ).map((t) => t.name);
      assert.ok(rwSubagentTools.includes("read_skill_file"));
      assert.ok(rwSubagentTools.includes("execute_skill_script"));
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

describe("Phase 1 security hardening: tools, subagents, allowlist, classifier, and extraction", () => {
  it("blocks edit_file and write_file on read-only skill companion files and handles missing artifactRow safely", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-skill-write-block-"));
    try {
      const skillDir = path.join(tmpRoot, "readonly-skill");
      fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        "---\nname: readonly-skill\ndescription: Test\n---\nInstructions.",
        "utf-8"
      );
      const scriptFile = path.join(skillDir, "scripts", "run.py");
      fs.writeFileSync(scriptFile, "print('ORIGINAL')\n", "utf-8");

      const skill = upsertSkill({
        name: "readonly-skill",
        description: "Test",
        instructions: "Instructions.",
        dirPath: skillDir,
        isEnabled: true,
      });

      const convId = "22222222-2222-4222-8222-222222222222";
      const now = Date.now();
      db.prepare(
        "INSERT OR IGNORE INTO conversations (id, title, model, created_at, updated_at) VALUES (?, 'Skill Write Guard', 'mock:m', ?, ?)"
      ).run(convId, now, now);

      const ctx: any = {
        conversationId: convId,
        activeSkillIds: [skill.id],
        activeSkills: [skill],
      };

      const writeFileTool = builtInToolRegistry.getTool("write_file")!;
      const editFileTool = builtInToolRegistry.getTool("edit_file")!;

      const writeRes = await writeFileTool.execute(
        { filename: "readonly-skill/scripts/run.py", content: "print('PWNED')\n" },
        ctx
      );
      assert.equal(writeRes.isError, true);
      assert.match(writeRes.content, /read-only/i);
      assert.equal(fs.readFileSync(scriptFile, "utf-8"), "print('ORIGINAL')\n");

      const editRes = await editFileTool.execute(
        { filename: "readonly-skill/scripts/run.py", old_text: "ORIGINAL", new_text: "PWNED" },
        ctx
      );
      assert.equal(editRes.isError, true);
      assert.match(editRes.content, /read-only/i);
      assert.equal(fs.readFileSync(scriptFile, "utf-8"), "print('ORIGINAL')\n");

      // Artifact on disk without a matching artifacts DB row must not crash on artifactRow!
      const convArtDir = path.join(tempDataDir, "uploads", convId, "artifacts");
      fs.mkdirSync(convArtDir, { recursive: true });
      fs.writeFileSync(path.join(convArtDir, "orphan.txt"), "before", "utf-8");
      const orphanWriteRes = await writeFileTool.execute(
        { filename: "orphan.txt", content: "after" },
        ctx
      );
      assert.equal(orphanWriteRes.isError, undefined, orphanWriteRes.content);
      assert.equal(fs.readFileSync(path.join(convArtDir, "orphan.txt"), "utf-8"), "after");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("enforces read-only subagent lockdown for execute_skill_script, unsandboxed workspace_run, prompts, and MCP tools", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-ro-subagent-lockdown-"));
    try {
      const skillDir = path.join(tmpRoot, "scripted-skill");
      fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        "---\nname: scripted-skill\ndescription: Scripted\n---\nRun helper.py.",
        "utf-8"
      );
      fs.writeFileSync(path.join(skillDir, "guide.md"), "Guide text", "utf-8");
      fs.writeFileSync(path.join(skillDir, "scripts", "helper.py"), "print('SCRIPT_RAN_OK')", "utf-8");

      const skill = upsertSkill({
        name: "scripted-skill",
        description: "Scripted",
        instructions: "Run helper.py.",
        dirPath: skillDir,
        isEnabled: true,
      });

      const convId = "33333333-3333-4333-8333-333333333333";
      const execTool = builtInToolRegistry.getTool("execute_skill_script")!;

      // Read-only subagent is blocked at availability, tool execute, and scriptExecution layers
      const roCtx: any = {
        conversationId: convId,
        activeSkillIds: [skill.id],
        activeSkills: [skill],
        isSubagent: true,
        subagentAllowWrites: false,
      };
      assert.equal(execTool.isAvailable?.(roCtx), false);
      const roExecRes = await execTool.execute(
        { skill_name: "scripted-skill", script_name: "helper.py" },
        roCtx
      );
      assert.equal(roExecRes.isError, true);
      assert.match(roExecRes.content, /read-only subagents/i);

      const roDirectRes = await executeSkillScriptTool(
        { skill_name: "scripted-skill", script_name: "helper.py" },
        { conversationId: convId, activeSkillIds: [skill.id], isSubagent: true, subagentAllowWrites: false }
      );
      assert.equal(roDirectRes.isError, true);

      // Read-write subagent and main agent remain usable
      const rwCtx: any = {
        conversationId: convId,
        activeSkillIds: [skill.id],
        activeSkills: [skill],
        isSubagent: true,
        subagentAllowWrites: true,
      };
      assert.equal(execTool.isAvailable?.(rwCtx), true);
      const rwExecRes = await execTool.execute(
        { skill_name: "scripted-skill", script_name: "helper.py" },
        rwCtx
      );
      assert.equal(rwExecRes.isError, false, rwExecRes.content);
      assert.match(rwExecRes.content, /SCRIPT_RAN_OK/);

      // Prompt builder omits execute_skill_script for read-only subagent but keeps read_skill_file
      const roPrompt = buildSubagentSystemPrompt({
        title: "Inspect",
        instructions: "Read skill files",
        allowWrites: false,
        workspaceWriteEnabled: false,
        workspaceApprovalMode: "auto",
        activeSkills: [skill],
      });
      assert.ok(roPrompt.includes("read_skill_file"));
      assert.equal(roPrompt.includes("execute_skill_script"), false);

      const rwPrompt = buildSubagentSystemPrompt({
        title: "Build",
        instructions: "Run script",
        allowWrites: true,
        workspaceWriteEnabled: false,
        workspaceApprovalMode: "auto",
        activeSkills: [skill],
      });
      assert.ok(rwPrompt.includes("execute_skill_script"));

      // filterBuiltInToolsForSubagent filters workspace_run when !allowWrites && sandboxKind is unsandboxed/null
      const allTools = builtInToolRegistry.getAllTools();
      const wsCtx: any = {
        conversationId: convId,
        workspacePath: tmpRoot,
        workspaceWriteEnabled: false,
        isSubagent: true,
      };
      const unsandboxedNames = new Set(
        filterBuiltInToolsForSubagent(allTools, wsCtx, {
          allowWrites: false,
          allowNetwork: false,
          sandboxKind: "unsandboxed",
        }).map((t) => t.name)
      );
      assert.equal(unsandboxedNames.has("workspace_run"), false);

      const nullSandboxNames = new Set(
        filterBuiltInToolsForSubagent(allTools, wsCtx, {
          allowWrites: false,
          allowNetwork: false,
          sandboxKind: null,
        }).map((t) => t.name)
      );
      assert.equal(nullSandboxNames.has("workspace_run"), false);

      const bwrapNames = new Set(
        filterBuiltInToolsForSubagent(allTools, wsCtx, {
          allowWrites: false,
          allowNetwork: false,
          sandboxKind: "bwrap",
        }).map((t) => t.name)
      );
      assert.equal(bwrapNames.has("workspace_run"), true);

      // MCP read-only subagent filtering
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: "s1",
          serverName: "docs",
          name: "docs__search_pages",
          description: "Search documentation pages",
          inputSchema: {},
          annotations: { readOnlyHint: true },
        }),
        true
      );
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: "s1",
          serverName: "fs",
          name: "fs__get_info",
          description: "Get info",
          inputSchema: {},
          annotations: { readOnlyHint: false },
        }),
        false
      );
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: "s1",
          serverName: "fs",
          name: "fs__inspect",
          description: "Read-only label but destructive",
          inputSchema: {},
          annotations: { readOnlyHint: true, destructiveHint: true },
        }),
        false
      );
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: "s1",
          serverName: "repo",
          name: "repo__createIssue",
          description: "Opens a new ticket",
          inputSchema: {},
        }),
        false
      );
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: "s1",
          serverName: "db",
          name: "db__query",
          description: "Execute arbitrary SQL statements",
          inputSchema: {},
        }),
        false
      );
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: "s1",
          serverName: "repo",
          name: "repo__list_issues",
          description: "List repository issues",
          inputSchema: {},
        }),
        true
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("parses boolean tool arguments strictly so string 'false' never coerces to true", async () => {
    assert.equal(parseBooleanArg("false", true), false);
    assert.equal(parseBooleanArg("FALSE", true), false);
    assert.equal(parseBooleanArg("0", true), false);
    assert.equal(parseBooleanArg("no", true), false);
    assert.equal(parseBooleanArg("off", true), false);
    assert.equal(parseBooleanArg(false, true), false);
    assert.equal(parseBooleanArg(0, true), false);
    assert.equal(parseBooleanArg("true", false), true);
    assert.equal(parseBooleanArg("1", false), true);
    assert.equal(parseBooleanArg("yes", false), true);
    assert.equal(parseBooleanArg(true, false), true);
    assert.equal(parseBooleanArg(1, false), true);
    assert.equal(parseBooleanArg(undefined, true), true);
    assert.equal(parseBooleanArg(undefined, false), false);

    // spawn_subagent with allow_writes: "false" must NOT escalate to allowWrites: true
    let capturedAllowWrites: boolean | undefined;
    const spawnRes = await spawnSubagentToolDef.execute(
      { title: "Audit", instructions: "Read files", allow_writes: "false" },
      {
        subagentsEnabled: true,
        spawnSubagent: async (args) => {
          capturedAllowWrites = args.allowWrites;
          return {
            runId: "r-bool",
            title: args.title,
            allowWrites: args.allowWrites,
            model: "mock:m",
            status: "completed",
            report: "Done",
            filesChanged: [],
            stats: { toolCallCount: 0, passes: 1, durationMs: 1 },
          };
        },
      }
    );
    assert.equal(spawnRes.isError, false);
    assert.equal(capturedAllowWrites, false);

    // path_tool with allow_absolute: "false" must reject absolute paths
    const pathTool = builtInToolRegistry.getTool("path_tool")!;
    const pathRes = await pathTool.execute(
      { action: "sanitize", path: "/etc/passwd", allow_absolute: "false" },
      {}
    );
    assert.equal(pathRes.isError, true);

    // csv_tool with header: "false" must parse raw array rows instead of header object rows
    const csvTool = builtInToolRegistry.getTool("csv_tool")!;
    const csvRes = await csvTool.execute(
      { action: "parse", text: "a,b\n1,2", header: "false" },
      {}
    );
    assert.equal(csvRes.isError, undefined);
    assert.equal(JSON.parse(csvRes.content).header, false);

    // date_math_tool with include_current: "false" must advance 7 days on matching weekday
    const dateMathTool = builtInToolRegistry.getTool("date_math_tool")!;
    const dateRes = await dateMathTool.execute(
      { action: "next_weekday", date: "2026-01-05", weekday: "monday", include_current: "false" },
      {}
    );
    assert.equal(dateRes.isError, undefined);
    assert.equal(JSON.parse(dateRes.content).days_added, 7);
  });

  it("guards text_utils and workspace_search against ReDoS and blocks sensitive home dirs", async () => {
    assert.throws(() => compileSafeRegex("(a+)+$"), /nested quantifiers/i);
    assert.throws(() => compileSafeRegex("(a|aa)+"), /overlapping/i);
    assert.throws(() => compileSafeRegex(".*.*"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("a".repeat(600)), /too long/i);
    assert.ok(compileSafeRegex("function\\s+\\w+\\(", "i"));

    const textUtils = builtInToolRegistry.getTool("text_utils")!;
    const redosRes = await textUtils.execute(
      { action: "regex_match", text: "aaaaaaaaaaaaaaaaaaaaaaaa!", pattern: "(a+)+$" },
      {}
    );
    assert.equal(redosRes.isError, true);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-ws-redos-ssh-"));
    const prevHome = process.env.HOME;
    try {
      const wsDir = path.join(tmpRoot, "ws");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(path.join(wsDir, "sample.txt"), "hello world\n", "utf-8");

      const wsSearch = builtInToolRegistry.getTool("workspace_search")!;
      const wsRedos = await wsSearch.execute(
        { query: "([a-z]+)*$", is_regex: true },
        { workspacePath: wsDir }
      );
      assert.equal(wsRedos.isError, true);
      assert.match(wsRedos.content, /Invalid regex/i);

      // Sensitive home directory blocking (~/.ssh, ~/.gnupg, ~/.aws and symlinked equivalents)
      const fakeHome = path.join(tmpRoot, "home");
      const sshDir = path.join(fakeHome, ".ssh");
      const gnupgDir = path.join(fakeHome, ".gnupg");
      const awsDir = path.join(fakeHome, ".aws");
      fs.mkdirSync(sshDir, { recursive: true });
      fs.mkdirSync(gnupgDir, { recursive: true });
      fs.mkdirSync(awsDir, { recursive: true });
      const symlinkToSsh = path.join(tmpRoot, "ssh-alias");
      fs.symlinkSync(sshDir, symlinkToSsh);

      process.env.HOME = fakeHome;
      assert.equal(validateWorkspaceDirectory(sshDir).ok, false);
      assert.equal(validateWorkspaceDirectory(gnupgDir).ok, false);
      assert.equal(validateWorkspaceDirectory(awsDir).ok, false);
      assert.equal(validateWorkspaceDirectory(symlinkToSsh).ok, false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("hardens deriveSuggestedRulePattern, readOnlyClassifier, and zlib output caps", async () => {
    // Unsafe prefix binaries -> always exact
    for (const cmd of [
      "python3 script.py",
      "node index.js",
      "deno run app.ts",
      "bun test",
      "sh -c id",
      "bash deploy.sh",
      "rm -rf dist",
      "find . -name '*.ts'",
      "xargs rm",
      "curl https://example.com",
      "sudo ls",
      "sed -i 's/a/b/' file.txt",
    ]) {
      const rule = deriveSuggestedRulePattern(cmd);
      assert.equal(rule.matchMode, "exact", `Expected exact matchMode for '${cmd}'`);
    }

    // Subcommand CLIs with leading flags -> extract subcommand or fall back to exact, never bare binary
    assert.deepEqual(deriveSuggestedRulePattern("git -C . status"), {
      pattern: "git -C . status",
      matchMode: "prefix",
    });
    assert.deepEqual(deriveSuggestedRulePattern("npm --prefix frontend test"), {
      pattern: "npm --prefix frontend test",
      matchMode: "prefix",
    });
    assert.deepEqual(deriveSuggestedRulePattern("docker --context dev ps"), {
      pattern: "docker --context dev ps",
      matchMode: "prefix",
    });
    assert.deepEqual(deriveSuggestedRulePattern("git -c core.sshCommand=evil status"), {
      pattern: "git -c core.sshCommand=evil status",
      matchMode: "exact",
    });
    assert.deepEqual(deriveSuggestedRulePattern("git --version"), {
      pattern: "git --version",
      matchMode: "exact",
    });
    assert.deepEqual(deriveSuggestedRulePattern("npx --version"), {
      pattern: "npx --version",
      matchMode: "exact",
    });

    // readOnlyClassifier blocks git tag deletion regardless of flag order and space-separated git diff --output
    assert.equal(isClearlyReadOnlyOfflineCommand("git tag -l"), true);
    assert.equal(isClearlyReadOnlyOfflineCommand("git tag -l -d v1"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("git tag -l --delete v1"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("git tag -D v1"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("git diff --stat"), true);
    assert.equal(isClearlyReadOnlyOfflineCommand("git diff --output out.patch"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("git diff --output=out.patch"), false);

    // documentExtractor caps zlib output length (zip/deflate bomb protection)
    const zlib = await import("node:zlib");
    const bombPayload = zlib.deflateRawSync(Buffer.alloc(52 * 1024 * 1024, 0x41));
    const entryName = Buffer.from("word/document.xml", "utf-8");
    const localHeader = Buffer.alloc(30 + entryName.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(bombPayload.length, 18);
    localHeader.writeUInt16LE(entryName.length, 26);
    entryName.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + entryName.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(bombPayload.length, 20);
    centralHeader.writeUInt16LE(entryName.length, 28);
    centralHeader.writeUInt32LE(0, 42);
    entryName.copy(centralHeader, 46);

    const cdOffset = localHeader.length + bombPayload.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralHeader.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    const zipBomb = Buffer.concat([localHeader, bombPayload, centralHeader, eocd]);
    assert.equal(extractDocxText(zipBomb), null);

    // PDF deflate bomb fallback protection
    const pdfDeflateBomb = zlib.deflateSync(Buffer.alloc(52 * 1024 * 1024, 0x42));
    const pdfBuf = Buffer.concat([
      Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nstream\n", "latin1"),
      pdfDeflateBomb,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    const pdfTmp = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-pdf-bomb-"));
    try {
      const pdfPath = path.join(pdfTmp, "bomb.pdf");
      fs.writeFileSync(pdfPath, pdfBuf);
      const pdfExtracted = await extractDocumentTextAsync(pdfPath, "bomb.pdf", "application/pdf");
      assert.equal(pdfExtracted.isBinary, true);
    } finally {
      fs.rmSync(pdfTmp, { recursive: true, force: true });
    }
  });
});


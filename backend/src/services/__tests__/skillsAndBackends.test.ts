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

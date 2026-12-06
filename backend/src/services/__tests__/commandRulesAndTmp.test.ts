import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-cmdrules-test-"));
process.env.BLOMBRAIN_DATA_DIR = tempDataDir;

const {
  deriveSuggestedRulePattern,
  commandMatchesRule,
  findMatchingCommandRule,
  upsertCommandRule,
  updateCommandRule,
  listCommandRules,
} = await import("../commandAllowlist.js");
const {
  ensureConversationSandboxTmpDir,
  removeConversationSandboxTmpDir,
} = await import("../sandbox/index.js");
const { BwrapSandboxProvider } = await import("../sandbox/bwrapProvider.js");
const { DockerSandboxProvider } = await import("../sandbox/dockerProvider.js");
const { presentArtifactToolDef } = await import("../builtinTools/tools/artifactTools.js");
const { createBlombrainApp } = await import("../../appFactory.js");

after(() => {
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch { }
});

describe("Persistent sandbox /tmp mounts", () => {
  it("creates, mounts, and cleans up conversation-scoped persistent /tmp dirs", () => {
    const convId = "conv-persist-tmp-1";
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-ws-tmp-"));
    try {
      const tmpDir = ensureConversationSandboxTmpDir(convId)!;
      assert.ok(tmpDir && fs.existsSync(tmpDir));
      assert.ok(fs.existsSync(path.join(tmpDir, "home")));

      const bwrap = new BwrapSandboxProvider();
      const bSpec = bwrap.buildExecSpec({
        command: "ls /tmp",
        workspaceRoot: wsDir,
        relCwd: ".",
        readOnly: false,
        allowNetwork: false,
        timeoutSec: 30,
        persistentTmpDir: tmpDir,
        maskedRelPaths: [],
      });
      const bindIdx = bSpec.args.indexOf("--bind");
      assert.ok(bindIdx >= 0);
      assert.equal(bSpec.args[bindIdx + 1], path.resolve(tmpDir));
      assert.equal(bSpec.args[bindIdx + 2], "/tmp");
      assert.equal(bSpec.args.includes("--tmpfs"), false);

      const docker = new DockerSandboxProvider();
      const dSpec = docker.buildExecSpec({
        command: "ls /tmp",
        workspaceRoot: wsDir,
        relCwd: ".",
        readOnly: false,
        allowNetwork: false,
        timeoutSec: 30,
        persistentTmpDir: tmpDir,
        maskedRelPaths: [],
      });
      assert.ok(dSpec.args.includes(`${path.resolve(tmpDir)}:/tmp:rw`));
      assert.equal(dSpec.args.includes("--tmpfs"), false);

      removeConversationSandboxTmpDir(convId);
      assert.equal(fs.existsSync(tmpDir), false);
    } finally {
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });
});

describe("Command allowlist pattern derivation, matching, and precedence", () => {
  it("derives safe default patterns for simple, subcommand, package runner, and chained commands", () => {
    assert.deepEqual(deriveSuggestedRulePattern("touch /tmp/a.txt"), {
      pattern: "touch",
      matchMode: "prefix",
    });
    assert.deepEqual(deriveSuggestedRulePattern("npm test -- --watch"), {
      pattern: "npm test",
      matchMode: "prefix",
    });
    assert.deepEqual(deriveSuggestedRulePattern('npx -y modern-web-guidance@latest search "slider"'), {
      pattern: "npx -y modern-web-guidance@latest",
      matchMode: "prefix",
    });
    assert.deepEqual(deriveSuggestedRulePattern("echo hi && rm -rf /"), {
      pattern: "echo hi && rm -rf /",
      matchMode: "exact",
    });
    // Safe read-only pipe tails & 2>&1 unwrap to the primary command's prefix pattern
    assert.deepEqual(deriveSuggestedRulePattern("npm test 2>&1 | tail -n 50"), {
      pattern: "npm test",
      matchMode: "prefix",
    });
    assert.deepEqual(deriveSuggestedRulePattern("cargo check |& grep -i error | head -n 30"), {
      pattern: "cargo check",
      matchMode: "prefix",
    });
    // Unsafe pipe targets remain exact-match
    assert.deepEqual(deriveSuggestedRulePattern("npm test | tee out.log"), {
      pattern: "npm test | tee out.log",
      matchMode: "exact",
    });
  });

  it("enforces token boundaries and blocks chaining on prefix rules", () => {
    assert.equal(commandMatchesRule("touch foo.txt", { pattern: "touch", matchMode: "prefix" }), true);
    assert.equal(commandMatchesRule("touch", { pattern: "touch", matchMode: "prefix" }), true);
    assert.equal(commandMatchesRule("touchpad-ctl", { pattern: "touch", matchMode: "prefix" }), false);
    assert.equal(
      commandMatchesRule("touch foo.txt && rm -rf .", { pattern: "touch", matchMode: "prefix" }),
      false,
    );
    assert.equal(
      commandMatchesRule("echo hi > out.txt", { pattern: "echo", matchMode: "prefix" }),
      false,
    );
    assert.equal(
      commandMatchesRule("echo hi > out.txt", { pattern: "echo hi > out.txt", matchMode: "exact" }),
      true,
    );
  });

  it("matches allowlisted commands piped into safe read-only filters (tail, head, grep, wc, etc.) while blocking unsafe pipes", () => {
    const npmTestPrefix = { pattern: "npm test", matchMode: "prefix" as const };
    const npmBuildExact = { pattern: "npm run build", matchMode: "exact" as const };

    // Safe read-only pipe tails & stderr merges match both prefix and exact rules
    assert.equal(commandMatchesRule("npm test | tail -n 50", npmTestPrefix), true);
    assert.equal(commandMatchesRule("npm test -- --reporter=spec | head -n 40", npmTestPrefix), true);
    assert.equal(commandMatchesRule("npm test 2>&1 | tail -n 30", npmTestPrefix), true);
    assert.equal(commandMatchesRule("npm test 2>&1|head -n 20", npmTestPrefix), true);
    assert.equal(commandMatchesRule("npm test |& grep -i fail | wc -l", npmTestPrefix), true);
    assert.equal(commandMatchesRule("npm test 2>&1", npmTestPrefix), true);
    assert.equal(commandMatchesRule("npm run build 2>&1 | tail -n 25", npmBuildExact), true);
    assert.equal(commandMatchesRule("npm run build | grep -i warn | head -n 10", npmBuildExact), true);

    // Unsafe downstream commands, redirections, chaining, and substitutions MUST NOT match
    assert.equal(commandMatchesRule("npm test | rm -rf .", npmTestPrefix), false);
    assert.equal(commandMatchesRule("npm test | tee out.log", npmTestPrefix), false);
    assert.equal(commandMatchesRule("npm test | xargs rm -f", npmTestPrefix), false);
    assert.equal(commandMatchesRule("npm test | sh", npmTestPrefix), false);
    assert.equal(commandMatchesRule("npm test | sort -o out.txt", npmTestPrefix), false);
    assert.equal(commandMatchesRule("npm test | tail -n 20 > out.txt", npmTestPrefix), false);
    assert.equal(commandMatchesRule("npm test 2>&1>out.txt", npmTestPrefix), false);
    assert.equal(commandMatchesRule("npm test 12>&1", npmTestPrefix), false);
    assert.equal(commandMatchesRule("npm test && tail -n 20", npmTestPrefix), false);
    assert.equal(commandMatchesRule("npm test; tail -n 20", npmTestPrefix), false);
    assert.equal(commandMatchesRule("npm test | tail -n $(id)", npmTestPrefix), false);
    assert.equal(commandMatchesRule("npm run build --extra | tail -n 20", npmBuildExact), false);
  });

  it("resolves precedence conversation > folder > global, respects allowNetwork and isEnabled", () => {
    const globalRule = upsertCommandRule({
      scope: "global",
      pattern: "npx -y modern-web-guidance@latest",
      matchMode: "prefix",
      allowNetwork: false,
      isEnabled: true,
    });
    const folderRule = upsertCommandRule({
      scope: "folder",
      scopeId: "folder-1",
      pattern: "npx -y modern-web-guidance@latest",
      matchMode: "prefix",
      allowNetwork: true,
      isEnabled: true,
    });
    const convRule = upsertCommandRule({
      scope: "conversation",
      scopeId: "conv-1",
      pattern: "npx -y modern-web-guidance@latest",
      matchMode: "prefix",
      allowNetwork: false,
      isEnabled: true,
    });

    const cmd = 'npx -y modern-web-guidance@latest search "slider"';
    // Conversation rule wins
    assert.equal(
      findMatchingCommandRule(cmd, { conversationId: "conv-1", folderId: "folder-1" })?.id,
      convRule.id,
    );
    // Disable conversation rule -> folder rule (allowNetwork: true) wins
    updateCommandRule(convRule.id, { isEnabled: false });
    const matchedFolder = findMatchingCommandRule(cmd, { conversationId: "conv-1", folderId: "folder-1" });
    assert.equal(matchedFolder?.id, folderRule.id);
    assert.equal(matchedFolder?.allowNetwork, true);
    // Disable folder rule -> global rule (allowNetwork: false) wins
    updateCommandRule(folderRule.id, { isEnabled: false });
    const matchedGlobal = findMatchingCommandRule(cmd, { conversationId: "conv-1", folderId: "folder-1" });
    assert.equal(matchedGlobal?.id, globalRule.id);
    assert.equal(matchedGlobal?.allowNetwork, false);
  });

  it("supports /api/command-rules CRUD and cascades deletion with folders", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      logLevel: "silent",
      trustProxy: false,
    });

    try {
      const folderRes = await app.inject({
        method: "POST",
        url: "/api/folders",
        payload: { name: "Rules Folder" },
      });
      assert.equal(folderRes.statusCode, 201);
      const folderId = folderRes.json().id;

      const createRes = await app.inject({
        method: "POST",
        url: "/api/command-rules",
        payload: {
          scope: "folder",
          scopeId: folderId,
          pattern: "pytest",
          matchMode: "prefix",
          allowNetwork: true,
        },
      });
      assert.equal(createRes.statusCode, 201);
      const rule = createRes.json();
      assert.equal(rule.pattern, "pytest");
      assert.equal(rule.allowNetwork, true);

      const patchRes = await app.inject({
        method: "PATCH",
        url: `/api/command-rules/${rule.id}`,
        payload: { pattern: "pytest -q", allowNetwork: false, isEnabled: false },
      });
      assert.equal(patchRes.statusCode, 200);
      const patched = patchRes.json();
      assert.equal(patched.pattern, "pytest -q");
      assert.equal(patched.allowNetwork, false);
      assert.equal(patched.isEnabled, false);

      // Deleting folder removes its folder-scoped rules
      const delFolder = await app.inject({
        method: "DELETE",
        url: `/api/folders/${folderId}`,
      });
      assert.equal(delFolder.statusCode, 204);
      assert.equal(listCommandRules("folder", folderId).length, 0);
    } finally {
      await app.close();
    }
  });
});

describe("present_artifact openPanel flag", () => {
  it("emits openPanel: true when present_artifact is called on a workspace file", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      logLevel: "silent",
      trustProxy: false,
    });
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-present-ws-"));
    fs.writeFileSync(path.join(wsDir, "demo.html"), "<h1>Demo</h1>");

    try {
      const convRes = await app.inject({
        method: "POST",
        url: "/api/conversations",
        payload: { title: "Present Test", workspacePath: wsDir, workspaceWriteEnabled: true },
      });
      const convId = convRes.json().id;

      const events: Array<{ type: string; payload: Record<string, any> }> = [];
      const res = await presentArtifactToolDef.execute(
        { filename: "demo.html" },
        {
          conversationId: convId,
          workspacePath: wsDir,
          workspaceWriteEnabled: true,
          emitEvent: (type, payload) => events.push({ type, payload }),
        },
      );
      assert.equal(res.isError, undefined);
      const created = events.find((e) => e.type === "artifact_created");
      assert.ok(created, "Expected artifact_created event");
      assert.equal(created.payload.openPanel, true);
      assert.equal(created.payload.filename, "demo.html");
    } finally {
      await app.close();
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });
});

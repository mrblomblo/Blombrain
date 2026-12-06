import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-sandbox-test-"));
const dataDir = path.join(tmpRoot, "data");
const wsDir = path.join(tmpRoot, "ws");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(wsDir, { recursive: true });
process.env.BLOMBRAIN_DATA_DIR = dataDir;

fs.writeFileSync(path.join(wsDir, "hello.txt"), "hello world\n", "utf-8");
fs.writeFileSync(path.join(wsDir, ".env"), "SUPER_SECRET_TOKEN=do_not_leak\n", "utf-8");
fs.writeFileSync(path.join(wsDir, "example.env"), "EXAMPLE_TOKEN=placeholder\n", "utf-8");

const {
  isClearlyReadOnlyOfflineCommand,
  commandLooksNetworkBound,
  collectSensitiveWorkspaceFiles,
  snapshotWorkspaceTextFiles,
  diffWorkspaceSnapshots,
  executeInSandbox,
  resolveActiveSandbox,
} = await import("../sandbox/index.js");
const { BwrapSandboxProvider } = await import("../sandbox/bwrapProvider.js");
const { DockerSandboxProvider } = await import("../sandbox/dockerProvider.js");
const { terminalManager, buildCleanHostEnv } = await import("../terminalManager.js");

after(() => {
  terminalManager.killAllSessions();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("sandbox classifier, providers, isolation, and terminalManager", () => {
  it("classifies strictly read-only offline commands vs mutating/network commands", () => {
    assert.equal(isClearlyReadOnlyOfflineCommand("ls -la"), true);
    assert.equal(isClearlyReadOnlyOfflineCommand("cat hello.txt | head -n 5 | wc -l"), true);
    assert.equal(isClearlyReadOnlyOfflineCommand("grep -rn hello ."), true);
    assert.equal(isClearlyReadOnlyOfflineCommand("find . -name '*.txt'"), true);
    assert.equal(isClearlyReadOnlyOfflineCommand("git status"), true);
    assert.equal(isClearlyReadOnlyOfflineCommand("git log --oneline -n 10"), true);
    assert.equal(isClearlyReadOnlyOfflineCommand("git log 2>&1 | head -n 10"), true);
    assert.equal(isClearlyReadOnlyOfflineCommand("git status |& tail -n 20"), true);
    assert.equal(isClearlyReadOnlyOfflineCommand("git branch -a"), true);

    assert.equal(isClearlyReadOnlyOfflineCommand("git log 2>&1>out.txt"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("curl https://blomblo.com > out.txt"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("echo hi > out.txt"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("rm hello.txt"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("touch new.txt"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("find . -delete"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("find . -exec rm {} \\;"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("git branch -D main"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("git push origin main"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("sort -o out.txt hello.txt"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("ls && touch x"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("echo $(whoami)"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("echo `id`"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("npm test"), false);

    assert.equal(commandLooksNetworkBound("curl -s https://blomblo.com > out.txt"), true);
    assert.equal(commandLooksNetworkBound("npm install"), true);
    assert.equal(
      commandLooksNetworkBound('npx -y modern-web-guidance@latest search "range input accessibility"'),
      true,
    );
    assert.equal(commandLooksNetworkBound("echo hello > out.txt"), false);
  });

  it("builds locked-down bwrap and docker specs with secret masking and network toggle", () => {
    const masked = collectSensitiveWorkspaceFiles(wsDir);
    assert.deepEqual(masked, [".env"]);

    const bwrap = new BwrapSandboxProvider();
    const roOffline = bwrap.buildExecSpec({
      command: "ls -la",
      workspaceRoot: wsDir,
      relCwd: ".",
      readOnly: true,
      allowNetwork: false,
      timeoutSec: 30,
      maskedRelPaths: masked,
    });
    assert.ok(roOffline.args.includes("--unshare-net"));
    assert.ok(roOffline.args.includes("--unshare-pid"));
    assert.ok(roOffline.args.includes("--clearenv"));
    assert.equal(
      roOffline.args.includes("/run/systemd/resolve/io.systemd.Resolve"),
      false,
      "offline bwrap sandbox must not mount systemd-resolved socket",
    );
    assert.equal(
      roOffline.args.some((a) => a.includes("ulimit -u")),
      false,
      "bwrap exec wrapper must not set host-wide RLIMIT_NPROC via ulimit -u",
    );
    const roBindIdx = roOffline.args.indexOf("--ro-bind");
    assert.ok(roBindIdx >= 0);
    assert.ok(roOffline.args.includes("/dev/null"));
    assert.ok(roOffline.args.includes("/workspace/.env"));

    const rwOnline = bwrap.buildExecSpec({
      command: "curl https://example.com > out.txt",
      workspaceRoot: wsDir,
      relCwd: ".",
      readOnly: false,
      allowNetwork: true,
      timeoutSec: 30,
      maskedRelPaths: masked,
    });
    assert.equal(rwOnline.args.includes("--unshare-net"), false);
    assert.ok(rwOnline.args.includes("--bind"));

    const docker = new DockerSandboxProvider();
    const dockerSpec = docker.buildExecSpec({
      command: "ls",
      workspaceRoot: wsDir,
      relCwd: ".",
      readOnly: true,
      allowNetwork: false,
      timeoutSec: 30,
      dockerImage: "alpine:3.21",
      maskedRelPaths: masked,
    });
    assert.ok(dockerSpec.args.includes("--cap-drop=ALL"));
    assert.ok(dockerSpec.args.includes("--network=none"));
    assert.ok(dockerSpec.args.includes("alpine:3.21"));
    assert.ok(dockerSpec.args.some((a) => a.includes("/dev/null:/workspace/.env:ro")));

    // Interactive bwrap shell must omit --new-session so controlling TTY / job control works
    const bwrapInteractive = bwrap.buildInteractiveShellSpec({
      workspaceRoot: wsDir,
      readOnly: false,
      allowNetwork: false,
      maskedRelPaths: masked,
    });
    assert.equal(bwrapInteractive.args.includes("--new-session"), false);
    if (fs.existsSync("/usr/bin/setsid")) {
      assert.equal(bwrapInteractive.deferCtty, true);
      assert.ok(bwrapInteractive.args.includes("-c"));
    }

    // Host env sanitization must strip AppImage pollution and corrupted ANSI PATH entries
    const cleanedEnv = buildCleanHostEnv({
      HOME: "/home/tester",
      APPDIR: "/tmp/.mount_BlombrainXYZ",
      APPIMAGE: "/opt/Blombrain.AppImage",
      LD_LIBRARY_PATH: "/tmp/.mount_BlombrainXYZ/usr/lib:/usr/local/lib",
      XDG_DATA_DIRS: "/tmp/.mount_BlombrainXYZ/usr/share:/usr/share",
      BLOMBRAIN_LAUNCH_SECRET: "topsecret",
      GTK_PATH: "/tmp/.mount_BlombrainXYZ/usr/lib/gtk-3.0",
      PATH: "\x1b]4;0;#$term0 #\x1b\\\n/custom/bin:/usr/bin",
    });
    assert.equal(cleanedEnv.APPDIR, undefined);
    assert.equal(cleanedEnv.APPIMAGE, undefined);
    assert.equal(cleanedEnv.BLOMBRAIN_LAUNCH_SECRET, undefined);
    assert.equal(cleanedEnv.GTK_PATH, undefined);
    assert.equal(cleanedEnv.LD_LIBRARY_PATH, "/usr/local/lib");
    assert.equal(cleanedEnv.XDG_DATA_DIRS, "/usr/share");
    assert.equal(cleanedEnv.PATH.includes("\x1b"), false);
    assert.ok(cleanedEnv.PATH.includes("/usr/bin"));
  });

  it("fails closed when configured provider is unavailable and unsandboxed fallback is off", async () => {
    const unavailablePref = process.platform === "darwin" ? "bwrap" : "seatbelt";
    await assert.rejects(
      executeInSandbox(
        {
          command: "echo hi",
          workspaceRoot: wsDir,
          relCwd: ".",
          readOnly: true,
          allowNetwork: false,
          timeoutSec: 10,
          maskedRelPaths: [],
        },
        { provider: unavailablePref, allowUnsandboxedFallback: false },
      ),
      /unavailable/i,
    );
  });

  it("executes in active sandbox, masks .env, blocks writes in read-only, and tracks snapshots in read-write", async () => {
    const active = await resolveActiveSandbox({ provider: "auto", allowUnsandboxedFallback: false });
    assert.ok(active.kind && active.kind !== "unsandboxed", `Expected real sandbox, got ${active.detail}`);

    const masked = collectSensitiveWorkspaceFiles(wsDir);
    // 1. Verify .env is masked (/dev/null -> empty) while example.env is readable
    const envCheck = await executeInSandbox({
      command: "cat .env; echo '---'; cat example.env",
      workspaceRoot: wsDir,
      relCwd: ".",
      readOnly: true,
      allowNetwork: false,
      timeoutSec: 20,
      maskedRelPaths: masked,
    });
    assert.equal(envCheck.exitCode, 0, envCheck.stderr);
    assert.equal(envCheck.stdout.includes("SUPER_SECRET_TOKEN"), false, ".env secret must be masked");
    assert.equal(envCheck.stdout.includes("EXAMPLE_TOKEN=placeholder"), true, "example.env must remain readable");

    // 2. Verify read-only mode blocks writing to /workspace at kernel level
    const roWriteAttempt = await executeInSandbox({
      command: "echo nope > blocked.txt",
      workspaceRoot: wsDir,
      relCwd: ".",
      readOnly: true,
      allowNetwork: false,
      timeoutSec: 20,
      maskedRelPaths: masked,
    });
    assert.notEqual(roWriteAttempt.exitCode, 0, "Write must fail in read-only sandbox");
    assert.equal(fs.existsSync(path.join(wsDir, "blocked.txt")), false);

    // 3. Verify read-write mode creates files and snapshot diff tracks created/modified/deleted files
    const before = snapshotWorkspaceTextFiles(wsDir);
    const rwRun = await executeInSandbox({
      command: "echo 'created ok' > created.txt && echo 'updated' > hello.txt",
      workspaceRoot: wsDir,
      relCwd: ".",
      readOnly: false,
      allowNetwork: false,
      timeoutSec: 20,
      maskedRelPaths: masked,
    });
    assert.equal(rwRun.exitCode, 0, rwRun.stderr);
    const after = snapshotWorkspaceTextFiles(wsDir);
    const diff = diffWorkspaceSnapshots(before, after);
    assert.ok(diff.created.some((c) => c.relPath === "created.txt"));
    assert.ok(diff.modified.some((m) => m.after.relPath === "hello.txt" && m.before.content.includes("hello world")));
  });

  it("spawns interactive host PTY session via terminalManager, executes command, resizes, and cleans up", async () => {
    const session = await terminalManager.createSession({
      workspacePath: wsDir,
      mode: "host",
      cols: 80,
      rows: 24,
    });
    assert.equal(session.alive, true);
    assert.equal(session.workspaceKey, fs.realpathSync(wsDir));

    let received = "";
    const unsub = terminalManager.subscribe(session.id, (evt) => {
      if (evt.type === "data") received += evt.data;
    });

    terminalManager.resize(session.id, 100, 30);
    terminalManager.writeInput(session.id, "echo TERMINAL_PTY_VERIFIED_OK\n");

    for (let i = 0; i < 40; i++) {
      if (received.includes("TERMINAL_PTY_VERIFIED_OK") || terminalManager.getScrollback(session.id).includes("TERMINAL_PTY_VERIFIED_OK")) {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    unsub();
    const combined = received + terminalManager.getScrollback(session.id);
    assert.ok(combined.includes("TERMINAL_PTY_VERIFIED_OK"), `Expected PTY output, got: ${combined}`);

    assert.equal(terminalManager.killSession(session.id), true);
    assert.equal(terminalManager.getSession(session.id), null);
  });
});

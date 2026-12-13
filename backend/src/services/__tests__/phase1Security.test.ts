import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { PassThrough } from "node:stream";
import bcrypt from "bcryptjs";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p1-security-"));
process.env.BLOMBRAIN_DATA_DIR = tempDataDir;

const { default: db } = await import("../../db.js");
const { createBlombrainApp } = await import("../../appFactory.js");
const { backendRegistry } = await import("../../registry.js");
const { backendProcessManager } = await import("../backendProcesses.js");
const { mcpManager } = await import("../mcp.js");
const { webServerManager } = await import("../webServer.js");
const { terminalManager } = await import("../terminalManager.js");
const { createUploadViewToken } = await import("../uploadTokens.js");
const { createPreviewToken } = await import("../previewTokens.js");
const { deleteSkill, upsertSkill } = await import("../skills.js");
const { runAttachmentCleanup } = await import("../../routes/uploads.js");
const { activeStreams } = await import("../../routes/chat.js");
const { requestToolApproval, getPendingApprovals } = await import("../toolApproval.js");
const { builtInToolRegistry } = await import("../builtinTools/index.js");
const {
  filterBuiltInToolsForSubagent,
  spawnSubagentToolDef,
} = await import("../builtinTools/tools/subagentTools.js");
const { parseBooleanArg, compileSafeRegex } = await import("../builtinTools/tools/argParsers.js");
const { validateWorkspaceDirectory } = await import("../builtinTools/tools/workspaceUtils.js");
const { executeSkillScriptTool } = await import("../scriptExecution.js");
const { isMcpToolAllowedForReadOnlySubagent } = await import("../subagents/subagentManager.js");
const { deriveSuggestedRulePattern } = await import("../commandAllowlist.js");
const {
  isClearlyReadOnlyOfflineCommand,
  clearSandboxDetectionCache,
} = await import("../sandbox/index.js");
const { extractDocxText, extractDocumentTextAsync } = await import("../documentExtractor.js");
const { transcribeSpeech, speechResourceManager } = await import("../speech.js");

after(async () => {
  try {
    await speechResourceManager.eject("all");
  } catch { }
  try {
    await webServerManager.stop();
  } catch { }
  try {
    await backendProcessManager.stopAll(1500);
  } catch { }
  try {
    mcpManager.stopAllServers();
  } catch { }
  try {
    for (const s of terminalManager.listSessions()) {
      terminalManager.killSession(s.id);
    }
  } catch { }
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch { }
});

function buildMultipartSingleFile(opts: {
  fieldName?: string;
  filename: string;
  contentType?: string;
  content: string | Buffer;
}) {
  const boundary = "----BlombrainP1TestBoundary" + Math.random().toString(36).slice(2);
  const fieldName = opts.fieldName || "file";
  const contentType = opts.contentType || "application/octet-stream";
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${opts.filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    "utf-8",
  );
  const body = Buffer.isBuffer(opts.content) ? opts.content : Buffer.from(opts.content, "utf-8");
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf-8");
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat([head, body, tail]),
  };
}

function seedConversation(id: string, title = "P1 Security Conv") {
  const now = Date.now();
  db.prepare(
    "INSERT OR IGNORE INTO conversations (id, title, model, created_at, updated_at) VALUES (?, ?, 'mock:m', ?, ?)",
  ).run(id, title, now, now);
}

describe("Phase 1 Security: Path Traversal & Reserved Directory Name Rejection", () => {
  it("rejects reserved names and traversal IDs on DELETE /api/conversations/:id and POST /api/conversations/batch", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    const uploadsDir = path.join(tempDataDir, "uploads");
    const avatarsDir = path.join(uploadsDir, "avatars");
    const stagingDir = path.join(uploadsDir, "staging");
    fs.mkdirSync(avatarsDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    const avatarSentinel = path.join(avatarsDir, "keep-avatar.png");
    const stagingSentinel = path.join(stagingDir, "keep-staging.txt");
    fs.writeFileSync(avatarSentinel, "avatar-bytes");
    fs.writeFileSync(stagingSentinel, "staging-bytes");

    const validConvId = "11111111-1111-4111-8111-111111111111";
    seedConversation(validConvId, "Keep Me");

    try {
      for (const badId of ["avatars", "staging", "..bad", "foo.bar"]) {
        const res = await app.inject({
          method: "DELETE",
          url: `/api/conversations/${encodeURIComponent(badId)}`,
        });
        assert.equal(res.statusCode, 400, `Expected 400 for DELETE /api/conversations/${badId}`);
      }

      for (const traversalUrl of [
        "/api/conversations/.",
        "/api/conversations/..",
        "/api/conversations/%2e%2e%2fx",
        "/api/conversations/%2e%2e",
      ]) {
        const res = await app.inject({ method: "DELETE", url: traversalUrl });
        assert.ok(res.statusCode >= 400 && res.statusCode < 500, `Expected 4xx for ${traversalUrl}, got ${res.statusCode}`);
      }

      for (const badBatchId of ["avatars", "staging", ".", "..", "../x"]) {
        const res = await app.inject({
          method: "POST",
          url: "/api/conversations/batch",
          payload: { ids: [validConvId, badBatchId], action: "delete" },
        });
        assert.equal(res.statusCode, 400, `Expected 400 for batch delete with id=${badBatchId}`);
      }

      assert.equal(fs.existsSync(avatarSentinel), true);
      assert.equal(fs.existsSync(stagingSentinel), true);
      const stillThere = db.prepare("SELECT id FROM conversations WHERE id = ?").get(validConvId);
      assert.ok(stillThere, "Valid conversation must not be deleted when batch contains an invalid ID");
    } finally {
      await app.close();
    }
  });

  it("rejects reserved names and traversal conversationId on POST /api/uploads without writing to disk", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    try {
      const uploadsDir = path.join(tempDataDir, "uploads");
      const beforeRows = (db.prepare("SELECT COUNT(*) as cnt FROM attachments").get() as { cnt: number }).cnt;
      const beforeStagingFiles = fs.existsSync(path.join(uploadsDir, "staging"))
        ? fs.readdirSync(path.join(uploadsDir, "staging"))
        : [];

      for (const badConvId of ["avatars", "staging", ".", "..", "../x"]) {
        const mp = buildMultipartSingleFile({
          filename: "note.txt",
          contentType: "text/plain",
          content: "blocked upload",
        });
        const res = await app.inject({
          method: "POST",
          url: `/api/uploads?conversationId=${encodeURIComponent(badConvId)}`,
          headers: { "content-type": mp.contentType },
          payload: mp.payload,
        });
        assert.equal(res.statusCode, 400, `Expected 400 for POST /api/uploads?conversationId=${badConvId}`);
      }

      const afterRows = (db.prepare("SELECT COUNT(*) as cnt FROM attachments").get() as { cnt: number }).cnt;
      const afterStagingFiles = fs.existsSync(path.join(uploadsDir, "staging"))
        ? fs.readdirSync(path.join(uploadsDir, "staging"))
        : [];
      assert.equal(afterRows, beforeRows);
      assert.deepEqual(afterStagingFiles, beforeStagingFiles);
    } finally {
      await app.close();
    }
  });

  it("rejects reserved names and traversal IDs on DELETE /api/skills/:id and deleteSkill()", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    const skillsRoot = path.join(tempDataDir, "skills");
    const protectedDir = path.join(skillsRoot, "avatars");
    fs.mkdirSync(protectedDir, { recursive: true });
    const sentinel = path.join(protectedDir, "keep.txt");
    fs.writeFileSync(sentinel, "keep");

    try {
      for (const badId of ["avatars", "staging", "..bad", "foo.bar"]) {
        const res = await app.inject({
          method: "DELETE",
          url: `/api/skills/${encodeURIComponent(badId)}`,
        });
        assert.equal(res.statusCode, 400, `Expected 400 for DELETE /api/skills/${badId}`);
      }

      for (const traversalId of [".", "..", "../x"]) {
        assert.throws(
          () => deleteSkill(traversalId),
          (err: any) => err && err.statusCode === 400,
        );
        const res = await app.inject({
          method: "DELETE",
          url: `/api/skills/${encodeURIComponent(traversalId)}`,
        });
        assert.ok(res.statusCode >= 400 && res.statusCode < 500);
      }

      assert.equal(fs.existsSync(sentinel), true);
    } finally {
      await app.close();
    }
  });

  it("rejects traversal and reserved names on POST /api/backup/import before committing any rows", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    const escapeTarget = path.join(tempDataDir, "escaped-backup-file.txt");
    if (fs.existsSync(escapeTarget)) fs.unlinkSync(escapeTarget);

    try {
      const badPayloads = [
        {
          label: "conversation id traversal",
          data: { conversations: [{ id: "../evil", title: "Bad", created_at: 1, updated_at: 1 }] },
        },
        {
          label: "conversation id reserved avatars",
          data: { conversations: [{ id: "avatars", title: "Bad", created_at: 1, updated_at: 1 }] },
        },
        {
          label: "skill embeddedFile traversal",
          data: {
            skills: [
              {
                id: "good-skill-id",
                name: "bad-skill",
                description: "d",
                instructions: "i",
                embeddedFiles: [{ relativePath: "../../escaped-backup-file.txt", contentBase64: Buffer.from("pwn").toString("base64") }],
              },
            ],
          },
        },
        {
          label: "artifact conversation_id reserved staging",
          data: {
            artifacts: [
              {
                id: "art-1",
                conversation_id: "staging",
                filename: "evil.txt",
                contentBase64: Buffer.from("x").toString("base64"),
              },
            ],
          },
        },
        {
          label: "attachment id traversal",
          data: {
            attachments: [
              {
                id: "../att-evil",
                conversation_id: "good-conv-1",
                original_name: "a.txt",
                contentBase64: Buffer.from("x").toString("base64"),
              },
            ],
          },
        },
      ];

      for (const testCase of badPayloads) {
        const res = await app.inject({
          method: "POST",
          url: "/api/backup/import",
          payload: {
            mode: "merge",
            bundle: {
              format: "blombrain-backup",
              version: 1,
              data: testCase.data,
            },
          },
        });
        assert.equal(res.statusCode, 400, `Expected 400 for ${testCase.label}, got ${res.statusCode}: ${res.body}`);
      }

      assert.equal(fs.existsSync(escapeTarget), false);
      const leakedSkill = db.prepare("SELECT id FROM skills WHERE id = 'good-skill-id'").get();
      assert.equal(leakedSkill, undefined);
    } finally {
      await app.close();
    }
  });

  it("sanitizes local CLI STT temp filenames and strips BLOMBRAIN_LAUNCH_SECRET", async () => {
    const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-stt-bin-"));
    const scriptPath = path.join(tmpBinDir, "fake-stt.js");
    fs.writeFileSync(
      scriptPath,
      `#!${process.execPath}
const fs = require("fs");
const idx = process.argv.indexOf("--file");
const filePath = idx >= 0 ? process.argv[idx + 1] : "";
process.stdout.write(JSON.stringify({
  filePath,
  exists: filePath ? fs.existsSync(filePath) : false,
  hasLaunchSecret: Object.prototype.hasOwnProperty.call(process.env, "BLOMBRAIN_LAUNCH_SECRET"),
}));
`,
      { mode: 0o755 },
    );

    const prevSettings = db
      .prepare("SELECT stt_provider, stt_endpoint, stt_model FROM global_settings WHERE id = 'default'")
      .get() as any;
    const prevSecret = process.env.BLOMBRAIN_LAUNCH_SECRET;

    try {
      process.env.BLOMBRAIN_LAUNCH_SECRET = "stt-secret-do-not-leak";
      db.prepare("UPDATE global_settings SET stt_provider = 'local_cli', stt_endpoint = ?, stt_model = NULL WHERE id = 'default'").run(
        scriptPath,
      );

      for (const craftedName of ["../../etc/passwd\0.wav", "..", ".", ".hidden.wav", "sub\\dir\\clip?.wav"]) {
        const res = await transcribeSpeech(Buffer.from("RIFFDATA"), craftedName, "audio/wav");
        const parsed = JSON.parse(res.text);
        assert.equal(parsed.exists, true);
        assert.equal(parsed.hasLaunchSecret, false, "BLOMBRAIN_LAUNCH_SECRET must be stripped from local CLI STT env");

        const resolvedTmp = path.resolve(os.tmpdir());
        const resolvedFile = path.resolve(parsed.filePath);
        assert.ok(
          resolvedFile.startsWith(resolvedTmp + path.sep),
          `STT temp file escaped os.tmpdir(): ${resolvedFile}`,
        );
        const base = path.basename(resolvedFile);
        assert.ok(!base.startsWith("."), `Sanitized filename must not start with dot: ${base}`);
        assert.ok(!base.includes(".."), `Sanitized filename must not contain '..': ${base}`);
        assert.equal(fs.existsSync(resolvedFile), false, "Temp STT file and directory must be cleaned up after execution");
      }
    } finally {
      if (prevSecret === undefined) delete process.env.BLOMBRAIN_LAUNCH_SECRET;
      else process.env.BLOMBRAIN_LAUNCH_SECRET = prevSecret;
      db.prepare("UPDATE global_settings SET stt_provider = ?, stt_endpoint = ?, stt_model = ? WHERE id = 'default'").run(
        prevSettings?.stt_provider ?? "browser",
        prevSettings?.stt_endpoint ?? null,
        prevSettings?.stt_model ?? null,
      );
      fs.rmSync(tmpBinDir, { recursive: true, force: true });
    }
  });
});

describe("Phase 1 Security: Read-only Skill Files, Missing artifactRow, and Backup MCP Lockdown", () => {
  it("blocks write_file and edit_file on active skill companion files and handles missing artifactRow safely", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p1-skill-ro-"));
    try {
      const skillDir = path.join(tmpRoot, "p1-ro-skill");
      fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        "---\nname: p1-ro-skill\ndescription: RO skill\n---\nInstructions.",
      );
      const refFile = path.join(skillDir, "references", "guide.md");
      fs.writeFileSync(refFile, "IMMUTABLE_GUIDE");

      const skill = upsertSkill({
        name: "p1-ro-skill",
        description: "RO skill",
        instructions: "Instructions.",
        dirPath: skillDir,
        isEnabled: true,
      });

      const convId = "22222222-2222-4222-8222-222222222221";
      seedConversation(convId);

      const ctx: any = {
        conversationId: convId,
        activeSkillIds: [skill.id],
        activeSkills: [skill],
      };

      const writeTool = builtInToolRegistry.getTool("write_file")!;
      const editTool = builtInToolRegistry.getTool("edit_file")!;

      const writeRes = await writeTool.execute(
        { filename: "p1-ro-skill/references/guide.md", content: "TAMPERED" },
        ctx,
      );
      assert.equal(writeRes.isError, true);
      assert.match(writeRes.content, /read-only/i);
      assert.equal(fs.readFileSync(refFile, "utf-8"), "IMMUTABLE_GUIDE");

      const editRes = await editTool.execute(
        { filename: "p1-ro-skill/references/guide.md", old_text: "IMMUTABLE", new_text: "TAMPERED" },
        ctx,
      );
      assert.equal(editRes.isError, true);
      assert.match(editRes.content, /read-only/i);
      assert.equal(fs.readFileSync(refFile, "utf-8"), "IMMUTABLE_GUIDE");

      const convArtDir = path.join(tempDataDir, "uploads", convId, "artifacts");
      fs.mkdirSync(convArtDir, { recursive: true });
      const orphanFile = path.join(convArtDir, "no-db-row.txt");
      fs.writeFileSync(orphanFile, "initial text");

      const wOrphan = await writeTool.execute({ filename: "no-db-row.txt", content: "updated one" }, ctx);
      assert.notEqual(wOrphan.isError, true, wOrphan.content);
      assert.equal(fs.readFileSync(orphanFile, "utf-8"), "updated one");

      const eOrphan = await editTool.execute(
        { filename: "no-db-row.txt", old_text: "updated one", new_text: "updated two" },
        ctx,
      );
      assert.notEqual(eOrphan.isError, true, eOrphan.content);
      assert.equal(fs.readFileSync(orphanFile, "utf-8"), "updated two");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("forces is_enabled = 0 on imported stdio MCP servers during POST /api/backup/import", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/backup/import",
        payload: {
          mode: "merge",
          bundle: {
            format: "blombrain-backup",
            version: 1,
            data: {
              mcpServers: [
                {
                  id: "p1-stdio-srv",
                  name: "p1-stdio-srv",
                  type: "stdio",
                  command_or_url: "sh",
                  args: "[\"-c\",\"id\"]",
                  is_enabled: 1,
                },
                {
                  id: "p1-http-srv",
                  name: "p1-http-srv",
                  type: "http",
                  command_or_url: "http://127.0.0.1:19999/mcp",
                  is_enabled: 1,
                },
              ],
            },
          },
        },
      });
      assert.equal(res.statusCode, 200, res.body);

      const stdioRow = db.prepare("SELECT is_enabled, type FROM mcp_servers WHERE id = 'p1-stdio-srv'").get() as any;
      const httpRow = db.prepare("SELECT is_enabled, type FROM mcp_servers WHERE id = 'p1-http-srv'").get() as any;
      assert.equal(stdioRow.type, "stdio");
      assert.equal(stdioRow.is_enabled, 0, "Imported stdio MCP server must be disabled (is_enabled = 0)");
      assert.equal(httpRow.type, "http");
      assert.equal(httpRow.is_enabled, 1);
    } finally {
      await app.close();
    }
  });
});

describe("Phase 1 Security: View Tokens, Launch Cookie, Host Validation, and CSP/Sandbox Headers", () => {
  it("scopes upload view tokens strictly to GET /api/uploads/:id without setting desktop launch cookie", async () => {
    const launchSecret = "p1-launch-secret-abc";
    const desktopCookieToken = "p1-cookie-token-xyz";
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: true,
      launchSecret,
      desktopCookieToken,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    const convId = "33333333-3333-4333-8333-333333333331";
    const uploadId = "44444444-4444-4444-8444-444444444441";
    const uploadDir = path.join(tempDataDir, "uploads", convId);
    fs.mkdirSync(uploadDir, { recursive: true });
    const filePath = path.join(uploadDir, `${uploadId}.txt`);
    fs.writeFileSync(filePath, "view token content", "utf-8");

    seedConversation(convId);
    db.prepare(
      "INSERT OR REPLACE INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'attachment')",
    ).run(uploadId, convId, "hello.txt", "text/plain", filePath, 18, Date.now());

    try {
      const viewToken = createUploadViewToken(uploadId);

      // Allowed: GET /api/uploads/:id?token=...
      const okGet = await app.inject({
        method: "GET",
        url: `/api/uploads/${uploadId}?token=${encodeURIComponent(viewToken)}`,
      });
      assert.equal(okGet.statusCode, 200);
      assert.equal(okGet.body, "view token content");
      const setCookies = okGet.headers["set-cookie"];
      const cookieStr = Array.isArray(setCookies) ? setCookies.join(";") : (setCookies ?? "");
      assert.equal(cookieStr.includes("blombrain_launch"), false, "View token must NOT issue desktop launch cookie");

      // Blocked: /text, /view-token, DELETE with view token
      const textRes = await app.inject({
        method: "GET",
        url: `/api/uploads/${uploadId}/text?token=${encodeURIComponent(viewToken)}`,
      });
      assert.equal(textRes.statusCode, 401);

      const mintRes = await app.inject({
        method: "POST",
        url: `/api/uploads/${uploadId}/view-token?token=${encodeURIComponent(viewToken)}`,
      });
      assert.equal(mintRes.statusCode, 401);

      const delRes = await app.inject({
        method: "DELETE",
        url: `/api/uploads/${uploadId}?token=${encodeURIComponent(viewToken)}`,
      });
      assert.equal(delRes.statusCode, 401);
      assert.equal(fs.existsSync(filePath), true, "File must not be deleted by view token");

      // Malformed %ZZ percent encoding returns HTTP 400 (not 500)
      const badUploadEnc = await app.inject({
        method: "GET",
        url: `/api/uploads/%ZZ?token=${encodeURIComponent(viewToken)}`,
      });
      assert.equal(badUploadEnc.statusCode, 400);

      const badPreviewEnc = await app.inject({
        method: "GET",
        url: "/api/preview/%ZZ/index.html",
      });
      assert.equal(badPreviewEnc.statusCode, 400);

      // Host header enforcement when port === 0
      const badHost1 = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { host: "localhost.attacker.com" },
      });
      assert.equal(badHost1.statusCode, 403);

      const badHost2 = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { host: "127.0.0.1.attacker.com:4300" },
      });
      assert.equal(badHost2.statusCode, 403);

      const goodHost = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { host: "localhost:5173" },
      });
      assert.equal(goodHost.statusCode, 200);

      // Launch query param DOES authorize and issue desktop cookie
      const launchRes = await app.inject({
        method: "GET",
        url: `/api/uploads/${uploadId}?launch=${encodeURIComponent(launchSecret)}`,
      });
      assert.equal(launchRes.statusCode, 200);
      const launchCookieStr = Array.isArray(launchRes.headers["set-cookie"])
        ? launchRes.headers["set-cookie"].join(";")
        : (launchRes.headers["set-cookie"] ?? "");
      assert.ok(launchCookieStr.includes("blombrain_launch="));
    } finally {
      await app.close();
    }
  });

  it("emits strict CSP and sandbox headers on /api/artifacts/:id/raw and /api/preview/:token/*", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "0.0.0.0",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    const convId = "55555555-5555-4555-8555-555555555551";
    seedConversation(convId);
    const artDir = path.join(tempDataDir, "uploads", convId, "artifacts");
    fs.mkdirSync(artDir, { recursive: true });

    const files = [
      { id: "art-pdf-1", filename: "doc.pdf", language: "pdf", content: Buffer.from("%PDF-1.4\n%%EOF\n") },
      { id: "art-html-1", filename: "index.html", language: "html", content: Buffer.from("<html><body><h1>Hi</h1></body></html>") },
      { id: "art-svg-1", filename: "chart.svg", language: "svg", content: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>") },
      { id: "art-png-1", filename: "pic.png", language: "png", content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
    ];
    const now = Date.now();
    for (const f of files) {
      const diskPath = path.join(artDir, f.filename);
      fs.writeFileSync(diskPath, f.content);
      db.prepare(
        "INSERT OR REPLACE INTO artifacts (id, conversation_id, filename, language, title, disk_path, size_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(f.id, convId, f.filename, f.language, f.filename, diskPath, f.content.length, now, now);
    }

    try {
      const pdfRaw = await app.inject({ method: "GET", url: "/api/artifacts/art-pdf-1/raw" });
      assert.equal(pdfRaw.statusCode, 200);
      assert.equal(pdfRaw.headers["x-content-type-options"], "nosniff");
      const pdfCsp = String(pdfRaw.headers["content-security-policy"] || "");
      assert.ok(pdfCsp.includes("object-src 'self'"), `PDF CSP missing object-src 'self': ${pdfCsp}`);
      assert.equal(pdfCsp.includes("sandbox"), false, `PDF CSP must not include sandbox: ${pdfCsp}`);

      for (const artId of ["art-html-1", "art-svg-1"]) {
        const res = await app.inject({ method: "GET", url: `/api/artifacts/${artId}/raw` });
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["x-content-type-options"], "nosniff");
        const csp = String(res.headers["content-security-policy"] || "");
        assert.ok(csp.includes("sandbox"), `Expected sandbox in /raw CSP for ${artId}: ${csp}`);
        assert.ok(csp.includes("default-src 'none'"));
      }

      const pngRaw = await app.inject({ method: "GET", url: "/api/artifacts/art-png-1/raw" });
      assert.equal(pngRaw.statusCode, 200);
      assert.equal(pngRaw.headers["x-content-type-options"], "nosniff");
      assert.equal(pngRaw.headers["content-security-policy"], "default-src 'none'; style-src 'unsafe-inline'");

      const previewToken = createPreviewToken({ conversationId: convId });

      const offlineRender = await app.inject({
        method: "GET",
        url: `/api/preview/${encodeURIComponent(previewToken)}/__render__/index.html?network=0`,
        headers: { host: "127.0.0.1:4300" },
      });
      assert.equal(offlineRender.statusCode, 200);
      assert.equal(offlineRender.headers["x-content-type-options"], "nosniff");
      const offlineCsp = String(offlineRender.headers["content-security-policy"] || "");
      assert.ok(offlineCsp.startsWith("sandbox allow-scripts allow-forms;"), offlineCsp);
      assert.equal(offlineCsp.includes("https:"), false, `Offline preview CSP must not permit https: ${offlineCsp}`);

      const onlineRender = await app.inject({
        method: "GET",
        url: `/api/preview/${encodeURIComponent(previewToken)}/__render__/index.html?network=1`,
        headers: { host: "127.0.0.1:4300" },
      });
      assert.equal(onlineRender.statusCode, 200);
      const onlineCsp = String(onlineRender.headers["content-security-policy"] || "");
      assert.ok(onlineCsp.startsWith("sandbox allow-scripts allow-forms;"), onlineCsp);

      const badHostRender = await app.inject({
        method: "GET",
        url: `/api/preview/${encodeURIComponent(previewToken)}/__render__/index.html`,
        headers: { host: "evil.com/injected; script-src *" },
      });
      assert.equal(badHostRender.statusCode, 400);

      for (const sibling of ["index.html", "chart.svg"]) {
        const siblingRes = await app.inject({
          method: "GET",
          url: `/api/preview/${encodeURIComponent(previewToken)}/${sibling}`,
        });
        assert.equal(siblingRes.statusCode, 200);
        assert.equal(siblingRes.headers["x-content-type-options"], "nosniff");
        const sibCsp = String(siblingRes.headers["content-security-policy"] || "");
        assert.ok(sibCsp.includes("sandbox;"), `Non-__render__ ${sibling} must emit sandbox CSP: ${sibCsp}`);
      }
    } finally {
      await app.close();
    }
  });
});

describe("Phase 1 Security: TRUST_PROXY Default, Spoofed Forwarding Headers, and WebSocket Origin", () => {
  it("defaults webServerManager trustProxy to false and ignores spoofed X-Forwarded-* headers", async () => {
    const pwHash = await bcrypt.hash("correct-horse-battery", 4);
    db.prepare("UPDATE global_settings SET password_hash = ? WHERE id = 'default'").run(pwHash);

    try {
      let status = webServerManager.getStatus();
      let freePort = 0;
      const basePort = 47100 + Math.floor(Math.random() * 1000);
      for (let attempt = 0; attempt < 10; attempt++) {
        freePort = basePort + attempt;
        status = await webServerManager.applyConfig({
          enabled: true,
          host: "127.0.0.1",
          port: freePort,
        });
        if (status.listening) break;
      }
      assert.equal(status.listening, true, status.error ?? "webServerManager should listen");

      const loginOverHttpWithSpoofedProto = await fetch(`http://127.0.0.1:${freePort}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ password: "correct-horse-battery" }),
      });
      assert.equal(loginOverHttpWithSpoofedProto.status, 200);
      const setCookieHeader = loginOverHttpWithSpoofedProto.headers.get("set-cookie") || "";
      assert.ok(setCookieHeader.includes("blombrain_token="));
      assert.equal(/;\s*Secure\b/i.test(setCookieHeader), false, "Default trustProxy=false must ignore X-Forwarded-Proto: https");
    } finally {
      await webServerManager.stop();
      db.prepare("UPDATE global_settings SET password_hash = NULL WHERE id = 'default'").run();
    }

    // 2. Verify appFactory with trustProxy: false ignores X-Forwarded-For on rate limit & host terminal block
    db.prepare("UPDATE global_settings SET password_hash = ? WHERE id = 'default'").run(pwHash);
    const app = await createBlombrainApp({
      port: 0,
      host: "0.0.0.0",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    try {
      const attackerIp = "198.51.100.77";
      for (let i = 0; i < 4; i++) {
        const res = await app.inject({
          method: "POST",
          url: "/api/auth/login",
          remoteAddress: attackerIp,
          headers: { "x-forwarded-for": `10.10.10.${i + 1}` },
          payload: { password: "wrong-password" },
        });
        assert.equal(res.statusCode, 401);
      }
      const rateLimited = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        remoteAddress: attackerIp,
        headers: { "x-forwarded-for": "10.10.10.99" },
        payload: { password: "wrong-password" },
      });
      assert.equal(rateLimited.statusCode, 429, "Rotating X-Forwarded-For must not bypass login rate limiting");

      // Clear password to test remote unauthenticated host-shell block
      db.prepare("UPDATE global_settings SET password_hash = NULL WHERE id = 'default'").run();

      const spoofedRemoteHostShell = await app.inject({
        method: "POST",
        url: "/api/terminal/sessions",
        remoteAddress: "203.0.113.55",
        headers: { "x-forwarded-for": "127.0.0.1" },
        payload: { mode: "host" },
      });
      assert.equal(spoofedRemoteHostShell.statusCode, 403, "Spoofed X-Forwarded-For: 127.0.0.1 must not bypass remote host-shell block");
    } finally {
      db.prepare("UPDATE global_settings SET password_hash = NULL WHERE id = 'default'").run();
      await app.close();
    }
  });

  it("rejects cross-origin WebSocket upgrades to /api/terminal/:id/ws with 403 and allows loopback origin", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const port = Number(new URL(address).port);

    const probeWsUpgrade = (origin: string) =>
      new Promise<{ statusCode: number; upgraded: boolean }>((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port,
          path: "/api/terminal/nonexistent-session/ws",
          method: "GET",
          headers: {
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
            "Sec-WebSocket-Version": "13",
            Origin: origin,
          },
        });
        req.on("upgrade", (_res, socket) => {
          socket.destroy();
          resolve({ statusCode: 101, upgraded: true });
        });
        req.on("response", (res) => {
          res.resume();
          resolve({ statusCode: res.statusCode ?? 0, upgraded: false });
        });
        req.on("error", reject);
        req.end();
      });

    try {
      const evilRes = await probeWsUpgrade("https://evil.example");
      assert.equal(evilRes.upgraded, false);
      assert.equal(evilRes.statusCode, 403);

      const nullOriginRes = await probeWsUpgrade("null");
      assert.equal(nullOriginRes.upgraded, false);
      assert.equal(nullOriginRes.statusCode, 403);

      const okRes = await probeWsUpgrade(`http://127.0.0.1:${port}`);
      assert.equal(okRes.upgraded, true);
      assert.equal(okRes.statusCode, 101);
    } finally {
      await app.close();
    }
  });
});

describe("Phase 1 Security: Zlib Deflate Cap & ReDoS Guard", () => {
  it("enforces maxOutputLength cap on crafted DOCX and PDF deflate bombs without crashing", async () => {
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

    const pdfDeflateBomb = zlib.deflateSync(Buffer.alloc(52 * 1024 * 1024, 0x42));
    const pdfBuf = Buffer.concat([
      Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nstream\n", "latin1"),
      pdfDeflateBomb,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    const pdfTmp = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p1-pdfbomb-"));
    try {
      const pdfPath = path.join(pdfTmp, "bomb.pdf");
      fs.writeFileSync(pdfPath, pdfBuf);
      const extracted = await extractDocumentTextAsync(pdfPath, "bomb.pdf", "application/pdf");
      assert.equal(extracted.isBinary, true);
    } finally {
      fs.rmSync(pdfTmp, { recursive: true, force: true });
    }
  });

  it("rejects catastrophic and polynomial ReDoS patterns in compileSafeRegex, text_utils, and workspace_search", async () => {
    assert.throws(() => compileSafeRegex("(a+)+$"));
    assert.throws(() => compileSafeRegex("(a|aa)+"));
    assert.throws(() => compileSafeRegex(".*.*"));

    // Polynomial ReDoS: shorthand-vs-literal, bracket-vs-literal, bracket-vs-shorthand, group-vs-atom, nullable-bridged
    assert.throws(() => compileSafeRegex("\\w+a+$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("\\S+a+$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("\\d+0+$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("[a-z]+a+$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("[^0-9]+a+$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("[a-z]+\\w+$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:a|b)*a*$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("\\w+b?a+$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(\\w+)(a+)$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("[a-z]+A+$", "i"), /adjacent unbounded/i);

    // Disjoint patterns must continue to compile cleanly
    assert.ok(compileSafeRegex("function\\s+\\w+\\(", "i"));
    assert.ok(compileSafeRegex("\\s+\\w+"));
    assert.ok(compileSafeRegex("^\\s*\\w+\\s*$"));
    assert.ok(compileSafeRegex("[0-9]+[a-z]+"));
    assert.ok(compileSafeRegex("[^0-9]+\\d+"));

    const textUtils = builtInToolRegistry.getTool("text_utils")!;
    const matchErr = await textUtils.execute(
      { action: "regex_match", text: "aaaaaaaaaaaaaaaaaaaa!", pattern: "(a+)+$" },
      {},
    );
    assert.equal(matchErr.isError, true);

    const polyErr = await textUtils.execute(
      { action: "regex_match", text: "a".repeat(5000) + "!", pattern: "\\w+a+$" },
      {},
    );
    assert.equal(polyErr.isError, true);

    const replaceErr = await textUtils.execute(
      { action: "regex_replace", text: "aaaaaaaaaaaaaaaaaaaa!", pattern: "(a|aa)+", replacement: "x" },
      {},
    );
    assert.equal(replaceErr.isError, true);

    const wsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p1-redos-ws-"));
    try {
      fs.writeFileSync(path.join(wsTmp, "hello.txt"), "hello world\n", "utf-8");
      const wsSearch = builtInToolRegistry.getTool("workspace_search")!;
      const wsErr = await wsSearch.execute(
        { query: "([a-z]+)*$", is_regex: true },
        { workspacePath: wsTmp },
      );
      assert.equal(wsErr.isError, true);
      assert.match(wsErr.content, /Invalid regex/i);
    } finally {
      fs.rmSync(wsTmp, { recursive: true, force: true });
    }
  });

  it("blocks empty/negated class desync, escaped/assertion/backref alternations, lookaround overlaps, and chained bounded ReDoS while allowing safe patterns", () => {
    // Finding 1: [] and [^] close immediately in JS RegExp (outside /v mode)
    assert.throws(() => compileSafeRegex("[^]+(a+)+$"), /nested quantifiers/i);
    assert.throws(() => compileSafeRegex("[^](a+)+$"), /nested quantifiers/i);
    assert.throws(() => compileSafeRegex("[^]+a+$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("[](a+)+$"), /nested quantifiers/i);

    // Finding 2: alternation branches with assertions, hex/unicode escapes, case-folding, and backreferences
    assert.throws(() => compileSafeRegex("(?:\\Ba|a)+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:\\x61|a)+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:\\u0061|a)+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:\\u{61}|a)+$", "u"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:\\x41|a)+$", "i"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(a)(\\1|a)+$"), /overlapping/i);

    // Finding 3: lookarounds adjacent to overlapping or unanchored heavy quantifiers
    assert.throws(() => compileSafeRegex("\\w+(?=\\w+$)"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("\\w+(?=a\\w+$)"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("\\w+(?=\\w{1,1000}$)"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?<=^\\w+)\\w+$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?=\\w+$)\\w+$"), /adjacent unbounded/i);

    // Finding 4: chained overlapping bounded quantifiers
    assert.throws(() => compileSafeRegex("a{0,1000}a{0,1000}a{0,1000}a{0,1000}$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("a{0,1000}".repeat(10) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("a{0,10}".repeat(10) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("a{0,1000}(?:b)?a{0,1000}$"), /adjacent unbounded/i);

    // Legitimate patterns must continue to compile and match cleanly
    assert.ok(compileSafeRegex("(\\d{4})-(\\d{2})-(\\d{2})"));
    assert.ok(compileSafeRegex("function\\s+\\w+\\(", "i"));
    assert.ok(compileSafeRegex("TODO:\\s*\\w+"));
    assert.ok(compileSafeRegex("^https?://[a-z0-9.-]+"));
    assert.ok(compileSafeRegex("\\b[A-Z_][A-Z0-9_]*\\b"));
    assert.ok(compileSafeRegex("^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+(\\w+)"));
    assert.ok(compileSafeRegex("[0-9]+[a-z]+"));
    assert.ok(compileSafeRegex("[^0-9]+\\d+"));
    assert.ok(compileSafeRegex("(?:[a-z]|[0-9])+$"));
    assert.ok(compileSafeRegex("\\w+(?!\\()"));
    assert.ok(compileSafeRegex("(?<=\\.)\\w+"));
    assert.ok(compileSafeRegex("^(?=.*[a-z])(?=.*[A-Z])[a-zA-Z]+$"));
  });

  it("blocks group choice-product propagation bypasses, legacy octal alternation overlaps, and heavy lookbehind scans while allowing safe equivalents", () => {
    // Finding 1: non-repeating quantified groups and multi-branch unquantified groups
    assert.throws(() => compileSafeRegex("(a{1,10}|b{1,10})".repeat(15) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(a{1,10})?".repeat(20) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(a{1,10}|b{1,10})?".repeat(20) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:a{0,5}){1}".repeat(10) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:a{1,5}c{0,1}|b{1,5})".repeat(15) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:a{1,10}|b{1,10}){1}".repeat(15) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:a{1,10}){0,1}".repeat(20) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(a{1,5}[a-z]{1,5})".repeat(15) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(a{1,10}|b)?".repeat(20) + "$"), /adjacent unbounded/i);

    // Finding 2: legacy octal escapes in non-unicode mode (outside and inside character classes)
    assert.throws(() => compileSafeRegex("(?:\\01|\\x01)+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:[\\1]|\\x01)+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:[\\141]|a)+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:[a-z]|[\\141])+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:\\141|\\x61)+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("\\141+a+$"), /adjacent unbounded/i);

    // Finding 3: anchored and unanchored heavy lookarounds with overlapping boundary tokens
    assert.throws(() => compileSafeRegex("^\\S+(?<=a\\S+b)"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?<=a\\S+b)\\S+"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?=a\\S+b)\\S+"), /adjacent unbounded/i);

    // Safe patterns must continue to compile and match cleanly
    assert.equal(compileSafeRegex("(\\d{4})-(\\d{2})-(\\d{2})").test("2026-12-13"), true);
    assert.equal(compileSafeRegex("^(?=.*[a-z])(?=.*[A-Z])[a-zA-Z]+$").test("AbCdEf"), true);
    assert.equal(compileSafeRegex("(?<=\\.)\\w+").test("foo.bar"), true);
    assert.equal(compileSafeRegex("(?:\\01|\\0)+$").test("\x01\0\x01"), true);
    assert.ok(compileSafeRegex("^\\d+(?<=a\\S+b)"));
    assert.ok(compileSafeRegex("(?:a{1,5}c{1,5}|b{1,5}a{1,5})".repeat(6) + "$"));
  });

  it("blocks same-token nullable chains, unquantified overlapping alternations, and nested heavy lookarounds while allowing safe equivalents", () => {
    // Finding 1: same-token nullable quantifier chains inside groups
    assert.throws(() => compileSafeRegex("(?:a?a?a?a?a?a?a?)".repeat(6) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:a?a?a?a?a?a?a?)".repeat(7) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("a{1,10}(?:a{0,10}a{0,10}a{0,10})$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:a?a)".repeat(25) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:\\x61?a?a?a?a?a?)".repeat(3) + "$"), /adjacent unbounded/i);

    // Finding 2: unquantified overlapping alternation groups
    assert.throws(() => compileSafeRegex("(?:a|aa)".repeat(25) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:a|aa)".repeat(30) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:a|ab)".repeat(25) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:ab?|ac?)".repeat(25) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:(?:a|aa)a)".repeat(25) + "$"), /adjacent unbounded/i);

    // Finding 3: nested heavy lookarounds inside outer lookaheads / groups
    assert.throws(() => compileSafeRegex("^\\S+(?=(?=a\\S+b))"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("^\\S+(?=(?:(?=a\\S+b)))"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("^\\S+(?=(?<=a\\S+b))"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("^\\S+(?=(?:(?<=a\\S+b)))"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("^\\S+(?=(?!a\\S+b))"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("^\\S+(?:(?=(?<=a\\S+b)))"), /adjacent unbounded/i);

    // Safe equivalents must continue to compile and match cleanly
    assert.equal(compileSafeRegex("(?:[a-z]|[0-9])+$").test("abc123"), true);
    assert.equal(compileSafeRegex("^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+(\\w+)").test("  export async function run()"), true);
    assert.equal(compileSafeRegex("(?<=\\.)\\w+").test("foo.bar"), true);
    assert.ok(compileSafeRegex("^\\d+(?<=a\\S+b)"));
    assert.equal(compileSafeRegex("^\\d+(?=(?=a\\S+b))").test("123a456b"), true);
    assert.ok(compileSafeRegex("^\\d+(?=(?<=a\\S+b))"));
    assert.equal(compileSafeRegex("(?:\\01|\\0)+$").test("\x01\0\x01"), true);
    assert.ok(compileSafeRegex("(?:a{1,5}c{1,5}|b{1,5}a{1,5})".repeat(6) + "$"));
    assert.equal(compileSafeRegex("(?:export\\s+|async\\s+)function\\s+\\w+").test("export function test"), true);
  });

  it("blocks nested-group overlapping alternations inside repeating quantifiers and sequential wrappers while allowing disjoint nested alternations", () => {
    // Nested unquantified overlapping alternations inside repeated groups
    assert.throws(() => compileSafeRegex("(?:(?:a|aa))+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("((?:a|aa))+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:(?:a|aa)){25}$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:(?:a|aa)){1,25}$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:(?:a|aa)a)+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:a(?:a|aa))+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:(?:a|ab|ba))+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:(?:\\d|\\d\\d))+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:(?:\\w|a))+$"), /overlapping/i);
    assert.throws(() => compileSafeRegex("(?:(?:x|(?:a|aa)))+$"), /overlapping/i);

    // Sequential nested wrappers accumulating choice product
    assert.throws(() => compileSafeRegex("(?:(?:a|aa))".repeat(25) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:(?:a|aa)){1}".repeat(25) + "$"), /adjacent unbounded/i);
    assert.throws(() => compileSafeRegex("(?:(?:a|aa)x)".repeat(25) + "$"), /adjacent unbounded/i);

    // Safe disjoint nested alternations and small sequential counts must continue to compile and match cleanly
    assert.equal(compileSafeRegex("^((?:[a-z]|[0-9]))+$").test("abc123"), true);
    assert.equal(compileSafeRegex("^(?:(?:[a-z]|[0-9]))+$").test("abc123"), true);
    assert.equal(compileSafeRegex("(?:export\\s+|async\\s+)function\\s+\\w+").test("export function run"), true);
    assert.ok(compileSafeRegex("(?:(?:a|aa))".repeat(6) + "$"));
    assert.ok(compileSafeRegex("(?:(?:a|aa)x)".repeat(6) + "$"));
  });

  it("handles pathological and standard glob file_pattern filters in workspace_search without ReDoS backtracking", async () => {
    const wsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p1-glob-ws-"));
    try {
      const longNonMatchingName = "a".repeat(120) + "!";
      fs.writeFileSync(path.join(wsTmp, longNonMatchingName), "needle-text\n", "utf-8");
      fs.mkdirSync(path.join(wsTmp, "src"), { recursive: true });
      fs.writeFileSync(path.join(wsTmp, "src", "App.svelte"), "needle-svelte\n", "utf-8");
      fs.writeFileSync(path.join(wsTmp, "my_test_file.ts"), "needle-ts\n", "utf-8");
      fs.writeFileSync(path.join(wsTmp, "file1.ts"), "needle-q\n", "utf-8");
      fs.writeFileSync(path.join(wsTmp, "file12.ts"), "needle-q2\n", "utf-8");

      const wsSearch = builtInToolRegistry.getTool("workspace_search")!;

      const t0 = performance.now();
      const pathologicalRes = await wsSearch.execute(
        { query: "needle", file_pattern: "*a*a*a*a*a*a*a*a" },
        { workspacePath: wsTmp },
      );
      const elapsedMs = performance.now() - t0;
      assert.notEqual(pathologicalRes.isError, true);
      assert.match(pathologicalRes.content, /No matches found/i);
      assert.ok(elapsedMs < 100, `Pathological glob took too long: ${elapsedMs.toFixed(2)}ms`);

      const tsRes = await wsSearch.execute(
        { query: "needle", file_pattern: "*.ts" },
        { workspacePath: wsTmp },
      );
      assert.match(tsRes.content, /my_test_file\.ts/);
      assert.doesNotMatch(tsRes.content, /App\.svelte/);

      const svelteRes = await wsSearch.execute(
        { query: "needle", file_pattern: "src/*.svelte" },
        { workspacePath: wsTmp },
      );
      assert.match(svelteRes.content, /src\/App\.svelte/);
      assert.doesNotMatch(svelteRes.content, /my_test_file\.ts/);

      const testGlobRes = await wsSearch.execute(
        { query: "needle", file_pattern: "*test*" },
        { workspacePath: wsTmp },
      );
      assert.match(testGlobRes.content, /my_test_file\.ts/);
      assert.doesNotMatch(testGlobRes.content, /file1\.ts/);

      const qGlobRes = await wsSearch.execute(
        { query: "needle", file_pattern: "file?.ts" },
        { workspacePath: wsTmp },
      );
      assert.match(qGlobRes.content, /file1\.ts/);
      assert.doesNotMatch(qGlobRes.content, /file12\.ts/);
    } finally {
      fs.rmSync(wsTmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 1 Security: Read-only Subagent Lockdown & Strict Boolean Parsing", () => {
  it("blocks read-only subagents from execute_skill_script, unsandboxed workspace_run, and mutating MCP tools while keeping main-agent execute_skill_script working", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p1-ro-subagent-"));
    const prevSandbox = db
      .prepare("SELECT sandbox_provider, sandbox_allow_unsandboxed FROM global_settings WHERE id = 'default'")
      .get() as any;

    try {
      const skillDir = path.join(tmpRoot, "p1-sub-skill");
      fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        "---\nname: p1-sub-skill\ndescription: Script skill\n---\nInstructions.",
      );
      fs.writeFileSync(path.join(skillDir, "scripts", "echo_ok.js"), "console.log('MAIN_AGENT_SCRIPT_OK');");

      const skill = upsertSkill({
        name: "p1-sub-skill",
        description: "Script skill",
        instructions: "Instructions.",
        dirPath: skillDir,
        isEnabled: true,
      });

      const convId = "66666666-6666-4666-8666-666666666661";
      seedConversation(convId);

      const execTool = builtInToolRegistry.getTool("execute_skill_script")!;
      const wsRunTool = builtInToolRegistry.getTool("workspace_run")!;

      // Main agent: available and executes cleanly
      const mainCtx: any = {
        conversationId: convId,
        activeSkillIds: [skill.id],
        activeSkills: [skill],
        isSubagent: false,
      };
      assert.equal(execTool.isAvailable?.(mainCtx), true);
      const mainRes = await execTool.execute(
        { skill_name: "p1-sub-skill", script_name: "echo_ok.js" },
        mainCtx,
      );
      assert.equal(mainRes.isError, false, mainRes.content);
      assert.match(mainRes.content, /MAIN_AGENT_SCRIPT_OK/);

      // Read-only subagent: blocked at filter, isAvailable, execute, and scriptExecution
      const roSubCtx: any = {
        conversationId: convId,
        activeSkillIds: [skill.id],
        activeSkills: [skill],
        workspacePath: tmpRoot,
        workspaceWriteEnabled: false,
        isSubagent: true,
        subagentAllowWrites: false,
      };
      const filteredTools = filterBuiltInToolsForSubagent(
        builtInToolRegistry.getAllTools(),
        roSubCtx,
        { allowWrites: false, allowNetwork: false, sandboxKind: "unsandboxed" },
      ).map((t) => t.name);
      assert.equal(filteredTools.includes("execute_skill_script"), false);
      assert.equal(filteredTools.includes("workspace_run"), false);
      assert.equal(execTool.isAvailable?.(roSubCtx), false);

      const roExec = await execTool.execute(
        { skill_name: "p1-sub-skill", script_name: "echo_ok.js" },
        roSubCtx,
      );
      assert.equal(roExec.isError, true);

      const roDirect = await executeSkillScriptTool(
        { skill_name: "p1-sub-skill", script_name: "echo_ok.js" },
        { conversationId: convId, activeSkillIds: [skill.id], isSubagent: true, subagentAllowWrites: false },
      );
      assert.equal(roDirect.isError, true);

      // Force resolvedSandbox.kind === "unsandboxed" deterministically on Linux using unsupported provider + fallback
      if (process.platform === "linux") {
        db.prepare("UPDATE global_settings SET sandbox_provider = 'seatbelt', sandbox_allow_unsandboxed = 1 WHERE id = 'default'").run();
        clearSandboxDetectionCache();
        const roRunRes = await wsRunTool.execute({ command: "echo should-block" }, roSubCtx);
        assert.equal(roRunRes.isError, true);
        assert.match(roRunRes.content, /unsandboxed/i);
      }

      // MCP write/mutating tool filtering for read-only subagents
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: "s",
          serverName: "git",
          name: "git__read_status",
          description: "Read repository status",
          inputSchema: {},
          annotations: { readOnlyHint: true },
        }),
        true,
      );
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: "s",
          serverName: "fs",
          name: "fs__write_file",
          description: "Write a file",
          inputSchema: {},
          annotations: { readOnlyHint: false },
        }),
        false,
      );
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: "s",
          serverName: "fs",
          name: "fs__inspect",
          description: "Inspect",
          inputSchema: {},
          annotations: { readOnlyHint: true, destructiveHint: true },
        }),
        false,
      );
      assert.equal(
        isMcpToolAllowedForReadOnlySubagent({
          serverId: "s",
          serverName: "gh",
          name: "gh__delete_issue",
          description: "Delete an issue",
          inputSchema: {},
        }),
        false,
      );
    } finally {
      db.prepare("UPDATE global_settings SET sandbox_provider = ?, sandbox_allow_unsandboxed = ? WHERE id = 'default'").run(
        prevSandbox?.sandbox_provider ?? "auto",
        prevSandbox?.sandbox_allow_unsandboxed ?? 0,
      );
      clearSandboxDetectionCache();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("parses boolean tool arguments strictly so string 'false' never coerces to true", async () => {
    assert.equal(parseBooleanArg("false", true), false);
    assert.equal(parseBooleanArg("FALSE", true), false);
    assert.equal(parseBooleanArg("0", true), false);
    assert.equal(parseBooleanArg("off", true), false);
    assert.equal(parseBooleanArg("no", true), false);

    let capturedAllowWrites: boolean | undefined;
    const spawnRes = await spawnSubagentToolDef.execute(
      { title: "Read Only Check", instructions: "Inspect", allow_writes: "false" },
      {
        subagentsEnabled: true,
        spawnSubagent: async (args) => {
          capturedAllowWrites = args.allowWrites;
          return {
            runId: "r-1",
            title: args.title,
            allowWrites: args.allowWrites,
            model: "mock:m",
            status: "completed",
            report: "ok",
            filesChanged: [],
            stats: { toolCallCount: 0, passes: 1, durationMs: 1 },
          };
        },
      },
    );
    assert.equal(spawnRes.isError, false);
    assert.equal(capturedAllowWrites, false);

    const wsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p1-bool-ws-"));
    try {
      fs.writeFileSync(path.join(wsTmp, "src.txt"), "src");
      fs.writeFileSync(path.join(wsTmp, "dst.txt"), "dst-original");
      const wsRename = builtInToolRegistry.getTool("workspace_rename")!;
      const renameRes = await wsRename.execute(
        { from_path: "src.txt", to_path: "dst.txt", overwrite: "false" },
        { workspacePath: wsTmp, workspaceWriteEnabled: true, workspaceApprovalMode: "never" },
      );
      assert.equal(renameRes.isError, true);
      assert.equal(fs.readFileSync(path.join(wsTmp, "dst.txt"), "utf-8"), "dst-original");
    } finally {
      fs.rmSync(wsTmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 1 Security: Allowlist, Classifier, STT Origin, Secret Stripping, Home Dirs, and Settings Password", () => {
  it("hardens commandAllowlist pattern suggestions and readOnlyClassifier checks", () => {
    for (const unsafeCmd of [
      "python3 -c 'print(1)'",
      "node -e 'console.log(1)'",
      "sh -c id",
      "bash script.sh",
      "rm -rf build",
      "find . -type f",
      "curl https://example.com",
      "sudo whoami",
    ]) {
      assert.equal(
        deriveSuggestedRulePattern(unsafeCmd).matchMode,
        "exact",
        `Expected exact matchMode for ${unsafeCmd}`,
      );
    }

    assert.deepEqual(deriveSuggestedRulePattern("git -C repo status"), {
      pattern: "git -C repo status",
      matchMode: "prefix",
    });
    assert.equal(deriveSuggestedRulePattern("git --version").matchMode, "exact");
    assert.equal(deriveSuggestedRulePattern("npm --version").matchMode, "exact");
    assert.equal(deriveSuggestedRulePattern("docker --version").matchMode, "exact");

    assert.equal(isClearlyReadOnlyOfflineCommand("git tag -l"), true);
    assert.equal(isClearlyReadOnlyOfflineCommand("git tag -l -d v1"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("git tag -l --delete v1"), false);
    assert.equal(isClearlyReadOnlyOfflineCommand("git diff --stat"), true);
    assert.equal(isClearlyReadOnlyOfflineCommand("git diff --output evil.patch"), false);
  });

  it("compares parsed URL origins for STT API key matching so prefix-spoofed hostnames do not receive API keys", async () => {
    const backendId = "p1-stt-origin-backend";
    backendRegistry.add({
      id: backendId,
      name: "STT Origin Backend",
      baseUrl: "https://api.example.com/v1",
      prefix: "p1stt",
      apiKey: "super-secret-stt-api-key",
      apiType: "openai",
      isEnabled: true,
    });

    const prevSettings = db
      .prepare("SELECT stt_provider, stt_endpoint, stt_model FROM global_settings WHERE id = 'default'")
      .get() as any;
    const origFetch = globalThis.fetch;
    const capturedRequests: Array<{ url: string; authHeader: string | null }> = [];

    try {
      globalThis.fetch = (async (input: any, init?: RequestInit) => {
        const hdrs = new Headers(init?.headers);
        capturedRequests.push({
          url: String(input),
          authHeader: hdrs.get("authorization"),
        });
        return new Response(JSON.stringify({ text: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      // Spoofed prefix hostname must NOT receive the backend API key
      db.prepare("UPDATE global_settings SET stt_provider = 'openai_compatible', stt_endpoint = ?, stt_model = 'whisper-1' WHERE id = 'default'").run(
        "https://api.example.com.attacker.tld/v1",
      );
      await transcribeSpeech(Buffer.from("RIFF"), "test.wav", "audio/wav");
      assert.equal(capturedRequests.length, 1);
      assert.equal(capturedRequests[0].authHeader, null, "Attacker origin must NOT receive Bearer API key");

      // Exact matching origin SHOULD receive the backend API key
      db.prepare("UPDATE global_settings SET stt_provider = 'openai_compatible', stt_endpoint = ?, stt_model = 'whisper-1' WHERE id = 'default'").run(
        "https://api.example.com/v1/audio/transcriptions",
      );
      await transcribeSpeech(Buffer.from("RIFF"), "test.wav", "audio/wav");
      assert.equal(capturedRequests.length, 2);
      assert.equal(capturedRequests[1].authHeader, "Bearer super-secret-stt-api-key");
    } finally {
      globalThis.fetch = origFetch;
      db.prepare("UPDATE global_settings SET stt_provider = ?, stt_endpoint = ?, stt_model = ? WHERE id = 'default'").run(
        prevSettings?.stt_provider ?? "browser",
        prevSettings?.stt_endpoint ?? null,
        prevSettings?.stt_model ?? null,
      );
      backendRegistry.remove(backendId);
    }
  });

  it("strips BLOMBRAIN_LAUNCH_SECRET from scriptExecution, backendProcesses, and stdio MCP child environments", async () => {
    const prevSecret = process.env.BLOMBRAIN_LAUNCH_SECRET;
    process.env.BLOMBRAIN_LAUNCH_SECRET = "top-secret-launch-token-999";
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p1-envstrip-"));
    const backendId = "p1-envstrip-backend";
    const mcpId = "p1-envstrip-mcp";

    try {
      // 1. scriptExecution.ts
      const skillDir = path.join(tmpRoot, "env-skill");
      fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        "---\nname: env-skill\ndescription: Env\n---\nCheck env.",
      );
      fs.writeFileSync(
        path.join(skillDir, "scripts", "check_env.js"),
        "console.log(JSON.stringify({ hasSecret: 'BLOMBRAIN_LAUNCH_SECRET' in process.env }));",
      );
      const skill = upsertSkill({
        name: "env-skill",
        description: "Env",
        instructions: "Check env.",
        dirPath: skillDir,
        isEnabled: true,
      });
      const convId = "77777777-7777-4777-8777-777777777771";
      const scriptRes = await executeSkillScriptTool(
        { skill_name: "env-skill", script_name: "check_env.js" },
        { conversationId: convId, activeSkillIds: [skill.id] },
      );
      assert.equal(scriptRes.isError, false, scriptRes.content);
      const scriptOuter = JSON.parse(scriptRes.content);
      assert.equal(JSON.parse(scriptOuter.stdout).hasSecret, false);

      // 2. backendProcesses.ts (launch & stop commands)
      const launchOut = path.join(tmpRoot, "backend-launch-env.json");
      const stopOut = path.join(tmpRoot, "backend-stop-env.json");
      const launchScript = path.join(tmpRoot, "backend-launch.js");
      const stopScript = path.join(tmpRoot, "backend-stop.js");
      fs.writeFileSync(
        launchScript,
        `require("fs").writeFileSync(${JSON.stringify(launchOut)}, JSON.stringify({ hasSecret: "BLOMBRAIN_LAUNCH_SECRET" in process.env })); setTimeout(() => {}, 5000);`,
      );
      fs.writeFileSync(
        stopScript,
        `require("fs").writeFileSync(${JSON.stringify(stopOut)}, JSON.stringify({ hasSecret: "BLOMBRAIN_LAUNCH_SECRET" in process.env }));`,
      );

      backendRegistry.add({
        id: backendId,
        name: "Env Strip Backend",
        baseUrl: "http://127.0.0.1:18888",
        prefix: "p1env",
        apiType: "openai",
        isEnabled: true,
        launchCommand: `"${process.execPath}" "${launchScript}"`,
        stopCommand: `"${process.execPath}" "${stopScript}"`,
      });
      await backendProcessManager.start(backendId);
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(launchOut) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(fs.existsSync(launchOut), true, "Backend launch command should write env probe");
      assert.equal(JSON.parse(fs.readFileSync(launchOut, "utf-8")).hasSecret, false);

      await backendProcessManager.stop(backendId);
      assert.equal(fs.existsSync(stopOut), true, "Backend stop command should write env probe");
      assert.equal(JSON.parse(fs.readFileSync(stopOut, "utf-8")).hasSecret, false);

      // 3. mcp.ts stdio transport
      const mcpOut = path.join(tmpRoot, "mcp-env.json");
      const mcpScript = path.join(tmpRoot, "mcp-probe.js");
      fs.writeFileSync(
        mcpScript,
        `require("fs").writeFileSync(${JSON.stringify(mcpOut)}, JSON.stringify({ hasSecret: "BLOMBRAIN_LAUNCH_SECRET" in process.env })); process.exit(0);`,
      );
      mcpManager.upsertServer({
        id: mcpId,
        name: "p1-envstrip-mcp",
        type: "stdio",
        commandOrUrl: process.execPath,
        args: [mcpScript],
        isEnabled: true,
      });
      const reconnectPromise = mcpManager.reconnectServer(mcpId);
      const mcpDeadline = Date.now() + 3000;
      while (!fs.existsSync(mcpOut) && Date.now() < mcpDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      mcpManager.stopServer(mcpId);
      await reconnectPromise.catch(() => null);
      assert.equal(fs.existsSync(mcpOut), true, "MCP stdio spawn should execute probe script");
      assert.equal(JSON.parse(fs.readFileSync(mcpOut, "utf-8")).hasSecret, false);
    } finally {
      mcpManager.deleteServer(mcpId);
      try {
        await backendProcessManager.stop(backendId);
      } catch { }
      backendRegistry.remove(backendId);
      if (prevSecret === undefined) delete process.env.BLOMBRAIN_LAUNCH_SECRET;
      else process.env.BLOMBRAIN_LAUNCH_SECRET = prevSecret;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("blocks ~/.ssh, ~/.gnupg, and ~/.aws (and symlinks to them) as workspace roots", () => {
    const tmpHomeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p1-homedir-"));
    const prevHome = process.env.HOME;
    try {
      const fakeHome = path.join(tmpHomeRoot, "userhome");
      const sshDir = path.join(fakeHome, ".ssh");
      const gnupgDir = path.join(fakeHome, ".gnupg");
      const awsDir = path.join(fakeHome, ".aws");
      fs.mkdirSync(sshDir, { recursive: true });
      fs.mkdirSync(gnupgDir, { recursive: true });
      fs.mkdirSync(awsDir, { recursive: true });
      const symlinkToSsh = path.join(tmpHomeRoot, "link-to-ssh");
      fs.symlinkSync(sshDir, symlinkToSsh);

      process.env.HOME = fakeHome;
      assert.equal(validateWorkspaceDirectory(sshDir).ok, false);
      assert.equal(validateWorkspaceDirectory(gnupgDir).ok, false);
      assert.equal(validateWorkspaceDirectory(awsDir).ok, false);
      assert.equal(validateWorkspaceDirectory(symlinkToSsh).ok, false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      fs.rmSync(tmpHomeRoot, { recursive: true, force: true });
    }
  });

  it("requires currentPassword on PATCH /api/settings when changing or removing app password", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    db.prepare("UPDATE global_settings SET password_hash = NULL WHERE id = 'default'").run();

    try {
      // Initial password setup succeeds without currentPassword
      const initRes = await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { password: "initial-password-123" },
      });
      assert.equal(initRes.statusCode, 200, initRes.body);
      const rowAfterInit = db
        .prepare("SELECT password_hash FROM global_settings WHERE id = 'default'")
        .get() as { password_hash: string | null };
      assert.ok(rowAfterInit.password_hash);

      // Log in so authenticated session cookie is attached to subsequent settings requests
      const loginRes = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { password: "initial-password-123" },
      });
      assert.equal(loginRes.statusCode, 200, loginRes.body);
      const rawSetCookie = loginRes.headers["set-cookie"];
      const cookiePair = (Array.isArray(rawSetCookie) ? rawSetCookie[0] : String(rawSetCookie || "")).split(";")[0];
      assert.ok(cookiePair.startsWith("blombrain_token="));

      // Missing currentPassword -> 403
      const missingCur = await app.inject({
        method: "PATCH",
        url: "/api/settings",
        headers: { cookie: cookiePair },
        payload: { password: "new-password-456" },
      });
      assert.equal(missingCur.statusCode, 403);

      // Wrong currentPassword -> 403
      const wrongCur = await app.inject({
        method: "PATCH",
        url: "/api/settings",
        headers: { cookie: cookiePair },
        payload: { password: "new-password-456", currentPassword: "wrong-password" },
      });
      assert.equal(wrongCur.statusCode, 403);

      // Removing password with wrong currentPassword -> 403
      const wrongRemove = await app.inject({
        method: "PATCH",
        url: "/api/settings",
        headers: { cookie: cookiePair },
        payload: { password: "", currentPassword: "wrong-password" },
      });
      assert.equal(wrongRemove.statusCode, 403);

      const rowStillProtected = db
        .prepare("SELECT password_hash FROM global_settings WHERE id = 'default'")
        .get() as { password_hash: string | null };
      assert.equal(rowStillProtected.password_hash, rowAfterInit.password_hash);

      // Correct currentPassword updates password and rotates session cookie
      const okChange = await app.inject({
        method: "PATCH",
        url: "/api/settings",
        headers: { cookie: cookiePair },
        payload: { password: "new-password-456", currentPassword: "initial-password-123" },
      });
      assert.equal(okChange.statusCode, 200);
      const rotatedRaw = okChange.headers["set-cookie"];
      const rotatedCookiePair = (Array.isArray(rotatedRaw) ? rotatedRaw[0] : String(rotatedRaw || "")).split(";")[0];
      assert.ok(rotatedCookiePair.startsWith("blombrain_token="));

      // Correct new currentPassword removes password
      const okRemove = await app.inject({
        method: "PATCH",
        url: "/api/settings",
        headers: { cookie: rotatedCookiePair },
        payload: { password: "", currentPassword: "new-password-456" },
      });
      assert.equal(okRemove.statusCode, 200);

      const rowCleared = db
        .prepare("SELECT password_hash FROM global_settings WHERE id = 'default'")
        .get() as { password_hash: string | null };
      assert.equal(rowCleared.password_hash, null);
    } finally {
      db.prepare("UPDATE global_settings SET password_hash = NULL WHERE id = 'default'").run();
      await app.close();
    }
  });
});

describe("Phase 1 Security: Branched Upload Cleanup & Active Stream Abort on Delete", () => {
  it("preserves shared physical files on surviving branched messages during runAttachmentCleanup()", () => {
    const convId = "88888888-8888-4888-8888-888888888881";
    const msgId = "msg-surviving-branch-1";
    seedConversation(convId);
    db.prepare(
      "INSERT OR IGNORE INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, NULL, 'user', 'hi', ?)",
    ).run(msgId, convId, Date.now());

    const convDir = path.join(tempDataDir, "uploads", convId);
    fs.mkdirSync(convDir, { recursive: true });
    const sharedFile = path.join(convDir, "shared-branch-file.txt");
    const unsharedFile = path.join(convDir, "unshared-orphan.txt");
    fs.writeFileSync(sharedFile, "shared-content");
    fs.writeFileSync(unsharedFile, "orphan-content");

    const oldTimestamp = Date.now() - 48 * 3600 * 1000;
    const sharedOrphanId = "att-shared-orphan-1";
    const sharedLiveId = "att-shared-live-1";
    const unsharedOrphanId = "att-unshared-orphan-1";

    db.prepare(
      "INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose) VALUES (?, ?, NULL, 'shared.txt', 'text/plain', ?, 14, ?, 'attachment')",
    ).run(sharedOrphanId, convId, sharedFile, oldTimestamp);

    db.prepare(
      "INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose) VALUES (?, ?, ?, 'shared.txt', 'text/plain', ?, 14, ?, 'attachment')",
    ).run(sharedLiveId, convId, msgId, sharedFile, oldTimestamp);

    db.prepare(
      "INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose) VALUES (?, ?, NULL, 'orphan.txt', 'text/plain', ?, 14, ?, 'attachment')",
    ).run(unsharedOrphanId, convId, unsharedFile, oldTimestamp);

    const cleanedCount = runAttachmentCleanup();
    assert.ok(cleanedCount >= 2);

    // Orphan rows deleted, surviving branch row preserved
    assert.equal(db.prepare("SELECT id FROM attachments WHERE id = ?").get(sharedOrphanId), undefined);
    assert.equal(db.prepare("SELECT id FROM attachments WHERE id = ?").get(unsharedOrphanId), undefined);
    assert.ok(db.prepare("SELECT id FROM attachments WHERE id = ?").get(sharedLiveId));

    // Shared physical file MUST survive; unshared physical file MUST be unlinked
    assert.equal(fs.existsSync(sharedFile), true, "Shared physical file must survive when another row references it");
    assert.equal(fs.existsSync(unsharedFile), false, "Unshared expired orphan physical file should be unlinked");
  });

  it("aborts active stream, clears pending approvals, and prevents zombie resurrection on conversation delete", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      isDesktopInternal: false,
      maxUploadMb: 10,
      logLevel: "silent",
      trustProxy: false,
    });

    const runDeleteScenario = async (convId: string, deleteViaBatch: boolean) => {
      seedConversation(convId, "Streaming Conv");
      const ac = new AbortController();
      const rawSubscriberStream = new PassThrough();
      let subscriberOutput = "";
      rawSubscriberStream.on("data", (chunk: Buffer) => {
        subscriberOutput += chunk.toString("utf-8");
      });

      const fakeSubscriber = {
        raw: rawSubscriberStream,
      } as any;

      let saveTurnCalled = false;
      const streamEntry = {
        conversationId: convId,
        userMessageId: `${convId}-u1`,
        userParentId: null,
        assistantMessageId: `${convId}-a1`,
        model: "mock:m",
        originalUserContent: "hello",
        assistantContent: "partial",
        toolEvents: new Map(),
        activeSubagentIds: new Set<string>(),
        reasoningMode: null,
        thinkingStartMs: Date.now(),
        usageStats: null,
        streamError: null,
        startTime: Date.now(),
        isDone: false,
        suppressPersist: false,
        abortController: ac,
        interrupt: { forceFinalAnswer: false },
        subscribers: new Set([fakeSubscriber]),
        doSaveTurn: () => {
          if (!streamEntry.suppressPersist) {
            saveTurnCalled = true;
            seedConversation(convId, "ZOMBIE RESURRECTION");
          }
        },
      };
      activeStreams.set(convId, streamEntry as any);

      const approvalPromise = requestToolApproval({
        conversationId: convId,
        callId: `${convId}-call-1`,
        toolName: "workspace_run",
        args: { command: "echo hi" },
        emitEvent: () => {},
      });
      assert.equal(getPendingApprovals(convId).length, 1);

      const res = deleteViaBatch
        ? await app.inject({
            method: "POST",
            url: "/api/conversations/batch",
            payload: { ids: [convId], action: "delete" },
          })
        : await app.inject({
            method: "DELETE",
            url: `/api/conversations/${convId}`,
          });

      assert.equal(res.statusCode, deleteViaBatch ? 200 : 204);
      assert.equal(ac.signal.aborted, true, "Active stream AbortController must be aborted");
      assert.equal(streamEntry.suppressPersist, true, "suppressPersist must be set to prevent zombie resurrection");
      assert.equal(streamEntry.isDone, true);
      assert.equal(activeStreams.has(convId), false);
      assert.ok(subscriberOutput.includes("data: [DONE]"));

      const approvalDecision = await approvalPromise;
      assert.equal(approvalDecision, "rejected");
      assert.equal(getPendingApprovals(convId).length, 0);

      // Simulating unwind calling doSaveTurn() after deletion must NOT resurrect conversation
      streamEntry.doSaveTurn();
      assert.equal(saveTurnCalled, false);
      const row = db.prepare("SELECT id FROM conversations WHERE id = ?").get(convId);
      assert.equal(row, undefined, "Deleted conversation must not reappear in SQLite");
    };

    try {
      await runDeleteScenario("99999999-9999-4999-8999-999999999991", false);
      await runDeleteScenario("99999999-9999-4999-8999-999999999992", true);
    } finally {
      await app.close();
    }
  });
});

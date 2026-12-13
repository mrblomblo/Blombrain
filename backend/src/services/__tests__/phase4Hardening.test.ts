import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import type { ApiAdapter } from "../../adapters/types.js";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p4-hardening-"));
process.env.BLOMBRAIN_DATA_DIR = tempDataDir;

const { default: db } = await import("../../db.js");
const { createBlombrainApp } = await import("../../appFactory.js");
const { backendProcessManager } = await import("../backendProcesses.js");
const { mcpManager } = await import("../mcp.js");
const { webServerManager } = await import("../webServer.js");
const { terminalManager } = await import("../terminalManager.js");
const { speechResourceManager } = await import("../speech.js");
const { SubagentManager } = await import("../subagents/subagentManager.js");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, "../../..");
const tsxBin = path.join(
  backendRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "tsx.cmd" : "tsx"
);
const dbModuleUrl = pathToFileURL(path.join(backendRoot, "src", "db.ts")).href;

const extraTempDirs: string[] = [];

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
  for (const dir of [tempDataDir, ...extraTempDirs]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { }
  }
});

function runDbInitInChild(dataDir: string) {
  execFileSync(
    tsxBin,
    ["-e", `import(${JSON.stringify(dbModuleUrl)}).then(() => process.exit(0))`],
    {
      cwd: backendRoot,
      env: { ...process.env, BLOMBRAIN_DATA_DIR: dataDir },
      stdio: "pipe",
    }
  );
}

function getAllIndexNames(sqliteDb: Database.Database): Set<string> {
  const rows = sqliteDb
    .prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'"
    )
    .all();
  return new Set(rows.map((r) => r.name));
}

function buildV18PreExistingDb(dbPath: string) {
  const legacyDb = new Database(dbPath);
  legacyDb.pragma("journal_mode = WAL");
  legacyDb.pragma("foreign_keys = OFF");

  legacyDb.exec(`
    CREATE TABLE backends (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      prefix TEXT NOT NULL UNIQUE,
      api_key TEXT,
      api_type TEXT NOT NULL DEFAULT 'openai',
      is_enabled INTEGER NOT NULL DEFAULT 1,
      launch_command TEXT,
      stop_command TEXT,
      launch_cwd TEXT
    );
    CREATE TABLE cached_models (
      id TEXT PRIMARY KEY,
      backend_id TEXT NOT NULL REFERENCES backends(id) ON DELETE CASCADE,
      raw_id TEXT NOT NULL,
      is_online INTEGER NOT NULL DEFAULT 1,
      last_synced INTEGER NOT NULL
    );
    CREATE TABLE folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      is_expanded INTEGER NOT NULL DEFAULT 1,
      workspace_path TEXT,
      workspace_write_enabled INTEGER NOT NULL DEFAULT 0,
      workspace_approval_mode TEXT NOT NULL DEFAULT 'auto',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'New conversation',
      model TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      excluded_mcps TEXT NOT NULL DEFAULT '[]',
      excluded_skills TEXT NOT NULL DEFAULT '[]',
      tools_enabled INTEGER NOT NULL DEFAULT 1,
      is_pinned INTEGER NOT NULL DEFAULT 0,
      is_archived INTEGER NOT NULL DEFAULT 0,
      memory_enabled INTEGER,
      system_prompt_override TEXT,
      sampling_overrides TEXT,
      folder TEXT,
      folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      workspace_path TEXT,
      workspace_write_enabled INTEGER NOT NULL DEFAULT 0,
      workspace_approval_mode TEXT NOT NULL DEFAULT 'auto'
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      parent_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
      role TEXT NOT NULL CHECK(role IN ('system','user','assistant','tool')),
      content TEXT NOT NULL DEFAULT '',
      error TEXT,
      stats TEXT,
      model TEXT,
      tool_calls TEXT,
      tool_call_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE attachments (
      id TEXT PRIMARY KEY,
      conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
      message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      disk_path TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'attachment'
    );
    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      tags TEXT NOT NULL DEFAULT '[]',
      source_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
      embedding BLOB,
      is_enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE artifacts (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      language TEXT NOT NULL,
      title TEXT NOT NULL,
      disk_path TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(conversation_id, filename)
    );
    CREATE TABLE conversation_scratchpad (
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, key)
    );
    CREATE TABLE workspace_checkpoints (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      tool_name TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      action TEXT NOT NULL,
      previous_content TEXT,
      new_content TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE conversation_checklists (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT 'Task Checklist',
      items_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE command_approval_rules (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK(scope IN ('global', 'folder', 'conversation')),
      scope_id TEXT,
      pattern TEXT NOT NULL,
      match_mode TEXT NOT NULL DEFAULT 'prefix' CHECK(match_mode IN ('prefix', 'exact')),
      allow_network INTEGER NOT NULL DEFAULT 0,
      is_enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX idx_cmd_rules_scope ON command_approval_rules(scope, scope_id);
    CREATE TABLE conversation_compactions (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      through_message_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      original_tokens INTEGER NOT NULL DEFAULT 0,
      summary_tokens INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE(conversation_id, through_message_id)
    );
    CREATE INDEX idx_compactions_conv ON conversation_compactions(conversation_id, created_at DESC);
    CREATE TABLE subagent_runs (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      parent_message_id TEXT,
      parent_call_id TEXT,
      title TEXT NOT NULL,
      instructions TEXT NOT NULL,
      allow_writes INTEGER NOT NULL DEFAULT 0,
      model TEXT NOT NULL,
      status TEXT NOT NULL,
      report TEXT,
      transcript TEXT NOT NULL DEFAULT '',
      files_changed TEXT NOT NULL DEFAULT '[]',
      stats TEXT,
      error TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE INDEX idx_subagent_runs_conv ON subagent_runs(conversation_id, started_at);
    CREATE TABLE global_settings (
      id TEXT PRIMARY KEY,
      user_name TEXT NOT NULL DEFAULT 'You',
      user_avatar TEXT,
      theme TEXT NOT NULL DEFAULT 'autumn',
      network_tools_enabled INTEGER NOT NULL DEFAULT 0,
      artifact_network_enabled INTEGER NOT NULL DEFAULT 0,
      password_hash TEXT,
      auto_name_mode TEXT NOT NULL DEFAULT 'first_words',
      auto_name_model TEXT,
      tool_routing_mode TEXT NOT NULL DEFAULT 'off',
      tool_routing_model TEXT,
      ctx_overflow_behavior TEXT NOT NULL DEFAULT 'truncate_middle',
      reasoning_injection_mode TEXT NOT NULL DEFAULT 'all',
      disabled_builtin_tools TEXT NOT NULL DEFAULT '[]',
      memory_enabled INTEGER NOT NULL DEFAULT 1,
      cross_chat_recall_enabled INTEGER NOT NULL DEFAULT 1,
      cross_chat_include_archived INTEGER NOT NULL DEFAULT 0,
      embedding_model TEXT,
      stt_provider TEXT NOT NULL DEFAULT 'browser',
      stt_endpoint TEXT,
      stt_model TEXT,
      stt_device TEXT NOT NULL DEFAULT 'cpu',
      tts_provider TEXT NOT NULL DEFAULT 'browser',
      tts_endpoint TEXT,
      tts_model TEXT,
      tts_voice TEXT,
      tts_device TEXT NOT NULL DEFAULT 'cpu',
      speech_idle_timeout_sec INTEGER NOT NULL DEFAULT 60,
      web_enabled INTEGER NOT NULL DEFAULT 0,
      web_host TEXT NOT NULL DEFAULT '127.0.0.1',
      web_port INTEGER NOT NULL DEFAULT 4300,
      sandbox_provider TEXT NOT NULL DEFAULT 'auto',
      sandbox_docker_image TEXT NOT NULL DEFAULT 'node:22-slim',
      sandbox_allow_unsandboxed INTEGER NOT NULL DEFAULT 0,
      subagents_enabled INTEGER NOT NULL DEFAULT 0,
      subagent_max_concurrent INTEGER NOT NULL DEFAULT 2,
      subagent_max_tool_rounds INTEGER NOT NULL DEFAULT 60,
      subagent_timeout_sec INTEGER NOT NULL DEFAULT 0,
      subagent_allowed_models TEXT NOT NULL DEFAULT '[]',
      subagent_default_model TEXT,
      subagent_allow_mcp INTEGER NOT NULL DEFAULT 1,
      loop_detection_enabled INTEGER NOT NULL DEFAULT 1,
      loop_detection_sensitivity TEXT NOT NULL DEFAULT 'balanced'
    );
    INSERT INTO global_settings (id) VALUES ('default');
    CREATE TABLE model_settings (
      id TEXT PRIMARY KEY,
      is_preset INTEGER NOT NULL DEFAULT 0,
      name TEXT,
      base_model_id TEXT,
      system_prompt TEXT,
      can_image INTEGER NOT NULL DEFAULT 0,
      can_audio INTEGER NOT NULL DEFAULT 0,
      can_video INTEGER NOT NULL DEFAULT 0,
      temperature REAL,
      icon TEXT,
      seed INTEGER,
      reasoning_effort TEXT,
      max_tokens INTEGER,
      top_k INTEGER,
      top_p REAL,
      min_p REAL,
      presence_penalty REAL,
      frequency_penalty REAL,
      repeat_penalty REAL,
      ctx_length INTEGER,
      ctx_overflow_behavior TEXT,
      reasoning_injection_mode TEXT,
      is_hidden INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_default INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL DEFAULT 'stdio',
      command_or_url TEXT NOT NULL,
      args TEXT NOT NULL DEFAULT '[]',
      env TEXT NOT NULL DEFAULT '{}',
      headers TEXT NOT NULL DEFAULT '{}',
      is_enabled INTEGER NOT NULL DEFAULT 1,
      summary TEXT,
      keywords TEXT
    );
    CREATE TABLE skills (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      instructions TEXT NOT NULL,
      dir_path TEXT,
      source_url TEXT,
      content_hash TEXT NOT NULL,
      is_enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      summary TEXT,
      keywords TEXT
    );
    CREATE TABLE auth_sessions (
      token TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE prompt_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  const now = Date.now();

  // Valid parent rows
  legacyDb
    .prepare("INSERT INTO backends (id, name, base_url, prefix) VALUES (?, ?, ?, ?)")
    .run("b-valid", "Valid Backend", "http://127.0.0.1:11434", "val");
  legacyDb
    .prepare("INSERT INTO cached_models (id, backend_id, raw_id, is_online, last_synced) VALUES (?, ?, ?, 1, ?)")
    .run("val:m1", "b-valid", "m1", now);
  legacyDb
    .prepare("INSERT INTO cached_models (id, backend_id, raw_id, is_online, last_synced) VALUES (?, ?, ?, 1, ?)")
    .run("orphan:m2", "b-missing", "m2", now);

  legacyDb
    .prepare("INSERT INTO folders (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run("folder-valid", "Valid Folder", now, now);

  legacyDb
    .prepare("INSERT INTO conversations (id, title, folder, folder_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("conv-valid", "Valid Conv", "Valid Folder", "folder-valid", now, now);
  legacyDb
    .prepare("INSERT INTO conversations (id, title, folder, folder_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("conv-orphan-folder", "Orphan Folder Conv", "Ghost Folder", "folder-missing", now, now);

  legacyDb
    .prepare("INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("msg-valid-1", "conv-valid", null, "user", "hello", now);
  legacyDb
    .prepare("INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("msg-valid-2", "conv-valid", "msg-missing-parent", "assistant", "world", now + 1);
  legacyDb
    .prepare("INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("msg-orphan-conv", "conv-missing", null, "user", "ghost", now + 2);

  // Duplicate command_approval_rules: global (scope_id = NULL), folder, and conversation
  const insertRule = legacyDb.prepare(
    `INSERT INTO command_approval_rules (id, scope, scope_id, pattern, match_mode, allow_network, is_enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  // Global NULL scope_id duplicates: winner has is_enabled = 1 and higher updated_at
  insertRule.run("rule-global-loser-disabled", "global", null, "git status", "prefix", 0, 0, now - 500, now + 500);
  insertRule.run("rule-global-loser-older", "global", null, "git status", "prefix", 0, 1, now - 500, now - 100);
  insertRule.run("rule-global-winner", "global", null, "git status", "prefix", 1, 1, now - 500, now + 100);
  // Folder duplicates
  insertRule.run("rule-folder-loser", "folder", "folder-valid", "npm test", "prefix", 0, 1, now - 200, now - 50);
  insertRule.run("rule-folder-winner", "folder", "folder-valid", "npm test", "prefix", 1, 1, now - 200, now + 50);
  // Conversation duplicates
  insertRule.run("rule-conv-loser", "conversation", "conv-valid", "cargo test", "exact", 0, 0, now - 200, now + 200);
  insertRule.run("rule-conv-winner", "conversation", "conv-valid", "cargo test", "exact", 0, 1, now - 200, now);

  // Compactions: valid + orphaned by conversation + orphaned by message
  const insertCompaction = legacyDb.prepare(
    "INSERT INTO conversation_compactions (id, conversation_id, through_message_id, summary, original_tokens, summary_tokens, created_at) VALUES (?, ?, ?, ?, 100, 20, ?)"
  );
  insertCompaction.run("cmp-valid", "conv-valid", "msg-valid-1", "valid summary", now);
  insertCompaction.run("cmp-orphan-conv", "conv-missing", "msg-valid-1", "orphan conv", now);
  insertCompaction.run("cmp-orphan-msg", "conv-valid", "msg-missing", "orphan msg", now);

  // Subagent runs: valid + orphaned by conversation + orphaned by parent_message_id
  const insertRun = legacyDb.prepare(
    `INSERT INTO subagent_runs (id, conversation_id, parent_message_id, title, instructions, allow_writes, model, status, started_at)
     VALUES (?, ?, ?, ?, ?, 0, 'mock:m', 'completed', ?)`
  );
  insertRun.run("run-valid", "conv-valid", "msg-valid-2", "Valid Run", "Do valid", now);
  insertRun.run("run-orphan-conv", "conv-missing", "msg-valid-2", "Orphan Conv Run", "Delete me", now);
  insertRun.run("run-orphan-msg", "conv-valid", "msg-missing", "Orphan Msg Run", "Nullify parent", now);

  // Memories: valid + orphaned source_conversation_id
  const insertMem = legacyDb.prepare(
    "INSERT INTO memories (id, content, source_conversation_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
  );
  insertMem.run("mem-valid", "valid memory", "conv-valid", now, now);
  insertMem.run("mem-orphan-conv", "orphan source memory", "conv-missing", now, now);

  // Attachments: valid + orphaned message_id + orphaned conversation_id
  const insertAtt = legacyDb.prepare(
    "INSERT INTO attachments (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'attachment')"
  );
  insertAtt.run("att-valid", "conv-valid", "msg-valid-1", "a.txt", "text/plain", "/tmp/a.txt", 10, now);
  insertAtt.run("att-orphan-msg", "conv-valid", "msg-missing", "b.txt", "text/plain", "/tmp/b.txt", 10, now);
  insertAtt.run("att-orphan-conv", "conv-missing", "msg-missing", "c.txt", "text/plain", "/tmp/c.txt", 10, now);

  legacyDb.pragma("user_version = 18");
  legacyDb.close();
}

const dummyAdapter: ApiAdapter = {
  buildRequest: async () => ({ url: "http://mock", init: {} }),
  createStreamParser: () => () => [],
  fetchModels: async () => [],
};

function makeParentCtx(conversationId: string, parentMessageId: string) {
  const ac = new AbortController();
  return {
    ac,
    ctx: {
      conversationId,
      parentMessageId,
      parentModel: "mock:parent-model",
      memoryEnabled: false,
      crossChatRecallEnabled: false,
      crossChatIncludeArchived: false,
      networkToolsEnabled: false,
      disabledBuiltInTools: [],
      workspacePath: null,
      workspaceWriteEnabled: false,
      workspaceApprovalMode: "auto" as const,
      mcpTools: [],
      overflowBehavior: "truncate_middle",
      parentAbortSignal: ac.signal,
      settings: {
        enabled: true,
        maxConcurrent: 2,
        maxToolRounds: 10,
        timeoutSec: 60,
        allowedModels: [],
        defaultModel: null,
        allowMcp: true,
      },
      onParentEvent: () => {},
    },
  };
}

function assertFlatBadRequest(res: { statusCode: number; json: () => any }, label: string) {
  assert.equal(res.statusCode, 400, `Expected HTTP 400 for ${label}, got ${res.statusCode}`);
  const body = res.json();
  assert.equal(typeof body?.error, "string", `Expected { error: string } for ${label}`);
  assert.ok(body.error.length > 0, `Expected non-empty error string for ${label}`);
}

function assertNestedBadRequest(res: { statusCode: number; json: () => any }, label: string) {
  assert.equal(res.statusCode, 400, `Expected HTTP 400 for ${label}, got ${res.statusCode}`);
  const body = res.json();
  assert.equal(
    typeof body?.error?.message,
    "string",
    `Expected { error: { message: string } } for ${label}`
  );
  assert.ok(body.error.message.length > 0, `Expected non-empty error.message for ${label}`);
}

function buildMultipartSingleFile(opts: {
  fieldName?: string;
  filename: string;
  contentType?: string;
  content: string | Buffer;
}) {
  const boundary = "----BlombrainP4TestBoundary" + Math.random().toString(36).slice(2);
  const fieldName = opts.fieldName || "file";
  const contentType = opts.contentType || "text/plain";
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${opts.filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    "utf-8"
  );
  const body = Buffer.isBuffer(opts.content) ? opts.content : Buffer.from(opts.content, "utf-8");
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf-8");
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat([head, body, tail]),
  };
}

describe("Phase 4.1: SQLite Migration V19 & Foreign-Key Safeguards", () => {
  it("initializes a fresh DB at user_version = 19 with zero FK violations and all expected indexes", () => {
    const version = db.pragma("user_version", { simple: true });
    assert.equal(version, 19);

    const fkCheck = db.pragma("foreign_key_check") as unknown[];
    assert.deepEqual(fkCheck, []);

    const expectedIndexes = [
      "idx_cached_models_backend",
      "idx_memories_source_conv",
      "idx_attachments_disk_path",
      "idx_compactions_through_msg",
      "idx_subagent_runs_parent_msg",
      "idx_cmd_rules_unique",
    ];
    const rows = db
      .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all();
    const indexNames = new Set(rows.map((r) => r.name));
    for (const idxName of expectedIndexes) {
      assert.ok(indexNames.has(idxName), `Missing index ${idxName} on fresh DB`);
    }
  });

  it("upgrades a pre-existing v18 DB with duplicates and orphaned FKs cleanly and idempotently", () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-p4-v18-"));
    extraTempDirs.push(legacyDir);
    const legacyDbPath = path.join(legacyDir, "blombrain.db");
    buildV18PreExistingDb(legacyDbPath);

    // Run real db.ts startup migration against v18 DB
    runDbInitInChild(legacyDir);

    const upgraded = new Database(legacyDbPath);
    try {
      upgraded.pragma("foreign_keys = ON");
      assert.equal(upgraded.pragma("user_version", { simple: true }), 19);
      assert.deepEqual(upgraded.pragma("foreign_key_check"), []);

      const indexNames = getAllIndexNames(upgraded);
      for (const expectedIdx of [
        "idx_cached_models_backend",
        "idx_memories_source_conv",
        "idx_attachments_disk_path",
        "idx_compactions_through_msg",
        "idx_subagent_runs_parent_msg",
        "idx_cmd_rules_unique",
      ]) {
        assert.ok(indexNames.has(expectedIdx), `Missing upgraded index ${expectedIdx}`);
      }

      // Winning command_approval_rules preserved across global (NULL scope_id), folder, and conversation
      const rules = upgraded
        .prepare<[], { id: string; scope: string; scope_id: string | null; pattern: string }>(
          "SELECT id, scope, scope_id, pattern FROM command_approval_rules ORDER BY id"
        )
        .all();
      assert.deepEqual(
        rules.map((r) => r.id),
        ["rule-conv-winner", "rule-folder-winner", "rule-global-winner"]
      );

      // Unique index rejects duplicate global (scope_id = NULL) insert
      assert.throws(
        () => {
          upgraded
            .prepare(
              `INSERT INTO command_approval_rules (id, scope, scope_id, pattern, match_mode, allow_network, is_enabled, created_at, updated_at)
               VALUES ('rule-dup', 'global', NULL, 'git status', 'prefix', 0, 1, 1, 1)`
            )
            .run();
        },
        (err: any) => err?.code === "SQLITE_CONSTRAINT_UNIQUE"
      );

      // Orphaned rows cleaned / nullified while valid rows preserved
      const compactions = upgraded
        .prepare<[], { id: string }>("SELECT id FROM conversation_compactions")
        .all();
      assert.deepEqual(compactions.map((c) => c.id), ["cmp-valid"]);

      const runs = upgraded
        .prepare<[], { id: string; parent_message_id: string | null }>(
          "SELECT id, parent_message_id FROM subagent_runs ORDER BY id"
        )
        .all();
      assert.deepEqual(runs, [
        { id: "run-orphan-msg", parent_message_id: null },
        { id: "run-valid", parent_message_id: "msg-valid-2" },
      ]);

      const memories = upgraded
        .prepare<[], { id: string; source_conversation_id: string | null }>(
          "SELECT id, source_conversation_id FROM memories ORDER BY id"
        )
        .all();
      assert.deepEqual(memories, [
        { id: "mem-orphan-conv", source_conversation_id: null },
        { id: "mem-valid", source_conversation_id: "conv-valid" },
      ]);

      const convs = upgraded
        .prepare<[], { id: string; folder_id: string | null; folder: string | null }>(
          "SELECT id, folder_id, folder FROM conversations ORDER BY id"
        )
        .all();
      assert.deepEqual(convs, [
        { id: "conv-orphan-folder", folder_id: null, folder: null },
        { id: "conv-valid", folder_id: "folder-valid", folder: "Valid Folder" },
      ]);

      const atts = upgraded
        .prepare<[], { id: string; conversation_id: string | null; message_id: string | null }>(
          "SELECT id, conversation_id, message_id FROM attachments ORDER BY id"
        )
        .all();
      assert.deepEqual(atts, [
        { id: "att-orphan-conv", conversation_id: null, message_id: null },
        { id: "att-orphan-msg", conversation_id: "conv-valid", message_id: null },
        { id: "att-valid", conversation_id: "conv-valid", message_id: "msg-valid-1" },
      ]);

      const models = upgraded
        .prepare<[], { id: string }>("SELECT id FROM cached_models")
        .all();
      assert.deepEqual(models.map((m) => m.id), ["val:m1"]);

      // Idempotency check: reset user_version to 18 and re-run db.ts init
      upgraded.pragma("user_version = 18");
    } finally {
      upgraded.close();
    }

    runDbInitInChild(legacyDir);

    const rechecked = new Database(legacyDbPath);
    try {
      rechecked.pragma("foreign_keys = ON");
      assert.equal(rechecked.pragma("user_version", { simple: true }), 19);
      assert.deepEqual(rechecked.pragma("foreign_key_check"), []);
      const ruleCount = rechecked
        .prepare<[], { cnt: number }>("SELECT COUNT(*) as cnt FROM command_approval_rules")
        .get()!.cnt;
      assert.equal(ruleCount, 3);
    } finally {
      rechecked.close();
    }
  });

  it("cascades message deletion to conversation_compactions and subagent_runs", () => {
    const now = Date.now();
    const convId = "conv-cascade-p4";
    const userMsgId = "msg-cascade-u1";
    const asstMsgId = "msg-cascade-a1";

    db.prepare(
      "INSERT INTO conversations (id, title, model, created_at, updated_at) VALUES (?, 'Cascade Test', 'mock:m', ?, ?)"
    ).run(convId, now, now);
    db.prepare(
      "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, NULL, 'user', 'hi', ?)"
    ).run(userMsgId, convId, now);
    db.prepare(
      "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, ?, 'assistant', 'hello', ?)"
    ).run(asstMsgId, convId, userMsgId, now + 1);
    db.prepare(
      "INSERT INTO conversation_compactions (id, conversation_id, through_message_id, summary, created_at) VALUES ('cmp-cas', ?, ?, 'sum', ?)"
    ).run(convId, asstMsgId, now);
    db.prepare(
      "INSERT INTO subagent_runs (id, conversation_id, parent_message_id, title, instructions, model, status, started_at) VALUES ('run-cas', ?, ?, 'Cas', 'Inst', 'mock:m', 'completed', ?)"
    ).run(convId, asstMsgId, now);

    db.prepare("DELETE FROM messages WHERE id = ?").run(asstMsgId);

    assert.equal(
      db.prepare("SELECT id FROM conversation_compactions WHERE id = 'cmp-cas'").get(),
      undefined
    );
    assert.equal(
      db.prepare("SELECT id FROM subagent_runs WHERE id = 'run-cas'").get(),
      undefined
    );
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  });

  it("flushes Turn 2+ mid-turn subagent snapshots before parent message exists and links parent_message_id on flushPendingForConversation", async () => {
    const now = Date.now();
    const convId = "conv-turn2-deferred";
    const userMsgId = "msg-turn2-u1";
    const pendingAsstMsgId = "msg-turn2-a1";

    db.prepare(
      "INSERT INTO conversations (id, title, model, created_at, updated_at) VALUES (?, 'Turn 2 Deferred', 'mock:m', ?, ?)"
    ).run(convId, now, now);
    db.prepare(
      "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, NULL, 'user', 'q', ?)"
    ).run(userMsgId, convId, now);

    const manager = new SubagentManager({
      resolveModel: (modelId) => ({
        displayModelId: modelId,
        rawModelId: modelId,
        backend: {},
        adapter: dummyAdapter,
      }),
      runLoop: async (opts) => {
        opts.onEvent?.({ kind: "delta", text: "mid-turn progress" });
        return {
          finalContent: "Done",
          transcriptContent: "mid-turn progress",
          filesChanged: [],
          stats: { toolCallCount: 0, passes: 1, durationMs: 5 },
          status: "completed",
          error: null,
        };
      },
    });

    const { ctx } = makeParentCtx(convId, pendingAsstMsgId);
    const result = await manager.spawn(
      { title: "Deferred Link", instructions: "Run task", allowWrites: false },
      ctx
    );
    assert.equal(result.status, "completed");

    // Before assistant message is persisted, parent_message_id is NULL (no FK violation)
    const rowBefore = db
      .prepare<[string], { parent_message_id: string | null; status: string }>(
        "SELECT parent_message_id, status FROM subagent_runs WHERE id = ?"
      )
      .get(result.runId);
    assert.deepEqual(rowBefore, { parent_message_id: null, status: "completed" });

    // Persist assistant message and flush pending links
    db.prepare(
      "INSERT INTO messages (id, conversation_id, parent_id, role, content, created_at) VALUES (?, ?, ?, 'assistant', 'Done', ?)"
    ).run(pendingAsstMsgId, convId, userMsgId, now + 2);

    manager.flushPendingForConversation(convId);

    const rowAfter = db
      .prepare<[string], { parent_message_id: string | null }>(
        "SELECT parent_message_id FROM subagent_runs WHERE id = ?"
      )
      .get(result.runId);
    assert.equal(rowAfter?.parent_message_id, pendingAsstMsgId);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  });
});

describe("Phase 4.2: Zod v4 Route Boundary Validation (HTTP 400 vs 500)", () => {
  it("validates uploads.ts, backup.ts, memories.ts, speech.ts, and models.ts with { error: string }", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      logLevel: "silent",
      trustProxy: false,
    });

    try {
      // 1. uploads.ts
      assertFlatBadRequest(
        await app.inject({ method: "POST", url: "/api/uploads?purpose=invalid" }),
        "POST /api/uploads invalid purpose"
      );
      assertFlatBadRequest(
        await app.inject({ method: "POST", url: "/api/uploads?purpose=avatar&purpose=icon" }),
        "POST /api/uploads duplicate purpose"
      );
      assertFlatBadRequest(
        await app.inject({ method: "POST", url: "/api/uploads?conversationId=a&conversationId=b" }),
        "POST /api/uploads duplicate conversationId"
      );
      assertFlatBadRequest(
        await app.inject({ method: "GET", url: "/api/uploads/avatars/text" }),
        "GET /api/uploads/:id/text reserved id"
      );
      assertFlatBadRequest(
        await app.inject({ method: "POST", url: "/api/uploads/foo.bar/view-token" }),
        "POST /api/uploads/:id/view-token invalid id"
      );
      assertFlatBadRequest(
        await app.inject({ method: "GET", url: "/api/uploads/avatars?download=1&download=true" }),
        "GET /api/uploads/:id reserved id + duplicate query"
      );
      assertFlatBadRequest(
        await app.inject({ method: "DELETE", url: "/api/uploads/staging" }),
        "DELETE /api/uploads/:id reserved id"
      );

      // Valid upload + download + delete
      const mp = buildMultipartSingleFile({
        filename: "p4-valid.txt",
        contentType: "text/plain",
        content: "hello p4",
      });
      const validUpload = await app.inject({
        method: "POST",
        url: "/api/uploads?purpose=attachment",
        headers: { "content-type": mp.contentType },
        payload: mp.payload,
      });
      assert.equal(validUpload.statusCode, 200);
      const uploadedId = validUpload.json().id;
      const validGetUpload = await app.inject({
        method: "GET",
        url: `/api/uploads/${uploadedId}?download=1`,
      });
      assert.equal(validGetUpload.statusCode, 200);
      assert.equal(validGetUpload.body, "hello p4");
      const validDelUpload = await app.inject({
        method: "DELETE",
        url: `/api/uploads/${uploadedId}`,
      });
      assert.equal(validDelUpload.statusCode, 200);

      // 2. backup.ts
      assertFlatBadRequest(
        await app.inject({ method: "GET", url: "/api/backup/export?includeSecrets=1&includeSecrets=0" }),
        "GET /api/backup/export duplicate query"
      );
      for (const [label, rawPayload] of [
        ["null body", "null"],
        ["primitive body", "123"],
        ["array body", "[]"],
        ["missing bundle", JSON.stringify({})],
        ["invalid mode", JSON.stringify({ mode: "nuke", bundle: { format: "blombrain-backup", data: {} } })],
        ["wrong format", JSON.stringify({ bundle: { format: "other", data: {} } })],
        [
          "bad data fields",
          JSON.stringify({
            bundle: { format: "blombrain-backup", data: { conversations: "bad", globalSettings: [] } },
          }),
        ],
      ] as const) {
        assertFlatBadRequest(
          await app.inject({
            method: "POST",
            url: "/api/backup/import",
            headers: { "content-type": "application/json" },
            payload: rawPayload,
          }),
          `POST /api/backup/import ${label}`
        );
      }
      const validExport = await app.inject({
        method: "GET",
        url: "/api/backup/export?includeSecrets=0&includeFiles=0",
      });
      assert.equal(validExport.statusCode, 200);
      const validImport = await app.inject({
        method: "POST",
        url: "/api/backup/import",
        payload: { mode: "merge", bundle: { format: "blombrain-backup", data: {} } },
      });
      assert.equal(validImport.statusCode, 200);

      // 3. memories.ts
      assertFlatBadRequest(
        await app.inject({ method: "GET", url: "/api/memories?q=a&q=b" }),
        "GET /api/memories duplicate q"
      );
      for (const [label, rawPayload] of [
        ["null body", "null"],
        ["array body", "[]"],
        ["blank content", JSON.stringify({ content: "   " })],
        ["non-string content", JSON.stringify({ content: 123 })],
        ["bad tags", JSON.stringify({ content: "valid", tags: "not-array" })],
        ["bad isEnabled", JSON.stringify({ content: "valid", isEnabled: "true" })],
      ] as const) {
        assertFlatBadRequest(
          await app.inject({
            method: "POST",
            url: "/api/memories",
            headers: { "content-type": "application/json" },
            payload: rawPayload,
          }),
          `POST /api/memories ${label}`
        );
      }
      assertFlatBadRequest(
        await app.inject({
          method: "PUT",
          url: "/api/memories/nonexistent",
          payload: { tags: null },
        }),
        "PUT /api/memories/:id null tags"
      );
      assertFlatBadRequest(
        await app.inject({
          method: "PUT",
          url: "/api/conversations/c1/scratchpad",
          payload: { key: "", content: 123 },
        }),
        "PUT /api/conversations/:id/scratchpad invalid body"
      );
      const validMem = await app.inject({
        method: "POST",
        url: "/api/memories",
        payload: { content: "Remember Phase 4", category: "notes", tags: ["p4"] },
      });
      assert.equal(validMem.statusCode, 201);
      const memId = validMem.json().id;
      assert.equal(
        (await app.inject({ method: "DELETE", url: `/api/memories/${memId}` })).statusCode,
        200
      );

      // 4. speech.ts
      assertFlatBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/speech/eject",
          payload: { target: "invalid" },
        }),
        "POST /api/speech/eject invalid target"
      );
      assertFlatBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/speech/eject",
          payload: [],
        }),
        "POST /api/speech/eject array body"
      );
      assertFlatBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/speech/transcribe?model=a&model=b",
        }),
        "POST /api/speech/transcribe duplicate model"
      );
      assertFlatBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/speech/synthesize",
          headers: { "content-type": "application/json" },
          payload: "null",
        }),
        "POST /api/speech/synthesize null body"
      );
      assertFlatBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/speech/synthesize",
          payload: { text: "   " },
        }),
        "POST /api/speech/synthesize blank text"
      );
      assert.equal(
        (
          await app.inject({
            method: "POST",
            url: "/api/speech/eject",
            payload: { target: "stt" },
          })
        ).statusCode,
        200
      );

      // 5. models.ts
      for (const [label, rawPayload] of [
        ["null body", "null"],
        ["array body", "[]"],
        ["empty name", JSON.stringify({ name: "  ", baseModelId: "m" })],
        ["bad temperature", JSON.stringify({ name: "P", baseModelId: "m", temperature: "hot" })],
        ["bad icon encoding", JSON.stringify({ name: "P", baseModelId: "m", icon: "/api/uploads/%ZZ" })],
        ["bad overflow enum", JSON.stringify({ name: "P", baseModelId: "m", ctxOverflowBehavior: "panic" })],
      ] as const) {
        assertFlatBadRequest(
          await app.inject({
            method: "POST",
            url: "/api/models",
            headers: { "content-type": "application/json" },
            payload: rawPayload,
          }),
          `POST /api/models ${label}`
        );
      }
      assertFlatBadRequest(
        await app.inject({
          method: "PUT",
          url: "/api/models/order",
          payload: { orders: "not-array" },
        }),
        "PUT /api/models/order bad orders"
      );
      assertFlatBadRequest(
        await app.inject({
          method: "PUT",
          url: "/api/models/order",
          payload: { orders: [{ id: "m1", sortOrder: "first" }] },
        }),
        "PUT /api/models/order bad sortOrder"
      );
      assertFlatBadRequest(
        await app.inject({
          method: "PUT",
          url: "/api/models/",
          payload: { isHidden: false },
        }),
        "PUT /api/models/* empty model ID"
      );
      assertFlatBadRequest(
        await app.inject({
          method: "PUT",
          url: "/api/models/mock:m",
          payload: { temperature: "cold", isHidden: "no" },
        }),
        "PUT /api/models/* invalid field types"
      );
      const validPreset = await app.inject({
        method: "POST",
        url: "/api/models",
        payload: { name: "P4 Valid Preset", baseModelId: "mock:m", temperature: 0.4 },
      });
      assert.equal(validPreset.statusCode, 200);
      const presetId = validPreset.json().id;
      assert.equal(
        (
          await app.inject({
            method: "PUT",
            url: "/api/models/order",
            payload: { orders: [{ id: presetId, sortOrder: 1, isPreset: true }] },
          })
        ).statusCode,
        200
      );
      assert.equal(
        (await app.inject({ method: "DELETE", url: `/api/models/${presetId}` })).statusCode,
        200
      );
    } finally {
      await app.close();
    }
  });

  it("validates settings.ts, backends.ts, mcp.ts, skills.ts, folders.ts, and promptTemplates.ts with { error: { message } }", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      logLevel: "silent",
      trustProxy: false,
    });

    try {
      // 1. settings.ts
      assertNestedBadRequest(
        await app.inject({ method: "GET", url: "/api/settings/sandbox-status?refresh=1&refresh=2" }),
        "GET /api/settings/sandbox-status duplicate query"
      );
      for (const [label, rawPayload] of [
        ["null body", "null"],
        ["array body", "[]"],
        ["string boolean coercion", JSON.stringify({ networkToolsEnabled: "false" })],
        ["port 0", JSON.stringify({ webPort: 0 })],
        ["port 70000", JSON.stringify({ webPort: 70000 })],
        ["float port", JSON.stringify({ webPort: 4300.5 })],
        ["invalid enum", JSON.stringify({ sttProvider: "whisper-magic" })],
        ["bad timeout string", JSON.stringify({ speechIdleTimeoutSec: "abc" })],
        ["bad disabledBuiltInTools", JSON.stringify({ disabledBuiltInTools: "run_cmd" })],
      ] as const) {
        assertNestedBadRequest(
          await app.inject({
            method: "PATCH",
            url: "/api/settings",
            headers: { "content-type": "application/json" },
            payload: rawPayload,
          }),
          `PATCH /api/settings ${label}`
        );
      }
      // Verify valid settings update + silent clamping behavior preserved
      const validSettings = await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { subagentMaxConcurrent: 9, subagentMaxToolRounds: 1500, theme: "autumn" },
      });
      assert.equal(validSettings.statusCode, 200);
      assert.equal(validSettings.json().subagentMaxConcurrent, 5);
      assert.equal(validSettings.json().subagentMaxToolRounds, 1000);

      // 2. backends.ts
      assertNestedBadRequest(
        await app.inject({ method: "GET", url: "/api/backends?refresh=1&refresh=2" }),
        "GET /api/backends duplicate query"
      );
      for (const [label, rawPayload] of [
        ["null body", "null"],
        ["array body", "[]"],
        ["numeric baseUrl", JSON.stringify({ id: "b1", name: "B", baseUrl: 123, prefix: "p" })],
        [
          "invalid apiType",
          JSON.stringify({ id: "b1", name: "B", baseUrl: "http://127.0.0.1:9999", prefix: "p", apiType: "grpc" }),
        ],
        ["blank id", JSON.stringify({ id: "  ", name: "B", baseUrl: "http://127.0.0.1:9999", prefix: "p" })],
      ] as const) {
        assertNestedBadRequest(
          await app.inject({
            method: "POST",
            url: "/api/backends",
            headers: { "content-type": "application/json" },
            payload: rawPayload,
          }),
          `POST /api/backends ${label}`
        );
      }
      assertNestedBadRequest(
        await app.inject({
          method: "PUT",
          url: "/api/backends/b1",
          payload: { name: "B", baseUrl: 123, prefix: "p" },
        }),
        "PUT /api/backends/:id numeric baseUrl"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/backends/b1/enabled",
          payload: { enabled: "true" },
        }),
        "POST /api/backends/:id/enabled string boolean"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/backends/b1/process/explode",
        }),
        "POST /api/backends/:id/process/:action invalid action"
      );
      const validBackend = await app.inject({
        method: "POST",
        url: "/api/backends",
        payload: {
          id: "b-p4-valid",
          name: "P4 Disabled Backend",
          baseUrl: "http://127.0.0.1:19999",
          prefix: "p4val",
          apiType: "openai",
          isEnabled: false,
        },
      });
      assert.equal(validBackend.statusCode, 201);
      assert.equal(
        (await app.inject({ method: "DELETE", url: "/api/backends/b-p4-valid" })).statusCode,
        204
      );

      // 3. mcp.ts
      for (const [label, rawPayload] of [
        ["null body", "null"],
        ["array body", "[]"],
        ["invalid type", JSON.stringify({ name: "m", type: "grpc", commandOrUrl: "x" })],
        ["non-array args", JSON.stringify({ name: "m", type: "stdio", commandOrUrl: "echo", args: "hi" })],
        ["non-string env value", JSON.stringify({ name: "m", type: "stdio", commandOrUrl: "echo", env: { A: 123 } })],
      ] as const) {
        assertNestedBadRequest(
          await app.inject({
            method: "POST",
            url: "/api/mcp",
            headers: { "content-type": "application/json" },
            payload: rawPayload,
          }),
          `POST /api/mcp ${label}`
        );
      }
      assertNestedBadRequest(
        await app.inject({
          method: "PUT",
          url: "/api/mcp/m1",
          payload: { headers: { Auth: 123 } },
        }),
        "PUT /api/mcp/:id invalid headers"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/mcp/m1/summarize",
          payload: { modelId: 123 },
        }),
        "POST /api/mcp/:id/summarize numeric modelId"
      );
      const validMcp = await app.inject({
        method: "POST",
        url: "/api/mcp",
        payload: {
          name: "p4-mcp-test",
          type: "stdio",
          commandOrUrl: "echo",
          args: ["ok"],
          isEnabled: false,
        },
      });
      assert.equal(validMcp.statusCode, 200);
      const mcpId = validMcp.json().id;
      assert.equal(
        (await app.inject({ method: "DELETE", url: `/api/mcp/${mcpId}` })).statusCode,
        200
      );

      // 4. skills.ts
      assertNestedBadRequest(
        await app.inject({ method: "POST", url: "/api/skills/import", payload: {} }),
        "POST /api/skills/import empty body"
      );
      assertNestedBadRequest(
        await app.inject({ method: "POST", url: "/api/skills/import", payload: { dirPath: 123 } }),
        "POST /api/skills/import numeric dirPath"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/skills",
          payload: { id: "avatars", name: "S", description: "D", instructions: "I" },
        }),
        "POST /api/skills reserved id"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "PUT",
          url: "/api/skills/staging",
          payload: { name: "S", description: "D", instructions: "I" },
        }),
        "PUT /api/skills/:id reserved id"
      );
      assertNestedBadRequest(
        await app.inject({ method: "DELETE", url: "/api/skills/avatars" }),
        "DELETE /api/skills/:id reserved id"
      );
      const validSkill = await app.inject({
        method: "POST",
        url: "/api/skills",
        payload: {
          id: "skill-p4-valid",
          name: "P4 Skill",
          description: "Valid skill",
          instructions: "Follow rules",
          isEnabled: false,
        },
      });
      assert.equal(validSkill.statusCode, 200);
      assert.equal(
        (await app.inject({ method: "DELETE", url: "/api/skills/skill-p4-valid" })).statusCode,
        200
      );

      // 5. folders.ts
      for (const [label, rawPayload] of [
        ["null body", "null"],
        ["array body", "[]"],
        ["blank name", JSON.stringify({ name: "  " })],
        ["bad workspaceApprovalMode", JSON.stringify({ name: "F", workspaceApprovalMode: 123 })],
        ["string workspaceWriteEnabled", JSON.stringify({ name: "F", workspaceWriteEnabled: "true" })],
      ] as const) {
        assertNestedBadRequest(
          await app.inject({
            method: "POST",
            url: "/api/folders",
            headers: { "content-type": "application/json" },
            payload: rawPayload,
          }),
          `POST /api/folders ${label}`
        );
      }
      const validFolder = await app.inject({
        method: "POST",
        url: "/api/folders",
        payload: { name: "P4 Folder", description: "desc" },
      });
      assert.equal(validFolder.statusCode, 201);
      const folderId = validFolder.json().id;
      assertNestedBadRequest(
        await app.inject({
          method: "PATCH",
          url: `/api/folders/${folderId}`,
          payload: { isExpanded: "no", workspaceApprovalMode: "yolo" },
        }),
        "PATCH /api/folders/:id invalid fields"
      );
      assert.equal(
        (await app.inject({ method: "DELETE", url: `/api/folders/${folderId}` })).statusCode,
        204
      );

      // 6. promptTemplates.ts
      for (const [label, rawPayload] of [
        ["null body", "null"],
        ["array body", "[]"],
        ["non-alnum name", JSON.stringify({ name: "!!!", content: "hi" })],
        ["blank content", JSON.stringify({ name: "valid", content: "  " })],
        ["numeric name", JSON.stringify({ name: 123, content: "hi" })],
      ] as const) {
        assertNestedBadRequest(
          await app.inject({
            method: "POST",
            url: "/api/prompt-templates",
            headers: { "content-type": "application/json" },
            payload: rawPayload,
          }),
          `POST /api/prompt-templates ${label}`
        );
      }
      const validTpl = await app.inject({
        method: "POST",
        url: "/api/prompt-templates",
        payload: { name: "p4-tpl", content: "Run checklist" },
      });
      assert.equal(validTpl.statusCode, 201);
      const tplId = validTpl.json().id;
      assertNestedBadRequest(
        await app.inject({
          method: "PUT",
          url: `/api/prompt-templates/${tplId}`,
          payload: { content: "  ", description: 123 },
        }),
        "PUT /api/prompt-templates/:id invalid fields"
      );
      assert.equal(
        (await app.inject({ method: "DELETE", url: `/api/prompt-templates/${tplId}` })).statusCode,
        204
      );
    } finally {
      await app.close();
    }
  });

  it("validates conversations.ts (and submodules), chat.ts, auth.ts, and commandRules.ts including 409 conflicts", async () => {
    const app = await createBlombrainApp({
      port: 0,
      host: "127.0.0.1",
      logLevel: "silent",
      trustProxy: false,
    });

    try {
      // 1. conversations.ts + workspaceRoutes.ts + messageRoutes.ts + autoNameRoute.ts
      assertNestedBadRequest(
        await app.inject({ method: "GET", url: "/api/conversations/search?q=a&q=b" }),
        "GET /api/conversations/search duplicate q"
      );
      assertNestedBadRequest(
        await app.inject({ method: "POST", url: "/api/conversations", payload: [] }),
        "POST /api/conversations array body"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/conversations",
          payload: { title: 123, toolsEnabled: "true" },
        }),
        "POST /api/conversations wrong types"
      );
      const createdConv = await app.inject({
        method: "POST",
        url: "/api/conversations",
        payload: { title: "P4 Conv Validation" },
      });
      assert.equal(createdConv.statusCode, 201);
      const convId = createdConv.json().id;

      assertNestedBadRequest(
        await app.inject({ method: "GET", url: `/api/conversations/${convId}/export?format=pdf` }),
        "GET /api/conversations/:id/export invalid format"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "PATCH",
          url: `/api/conversations/${convId}`,
          payload: { title: 42, samplingOverrides: { maxTokens: -1 } },
        }),
        "PATCH /api/conversations/:id invalid body"
      );
      assertNestedBadRequest(
        await app.inject({ method: "DELETE", url: "/api/conversations/avatars" }),
        "DELETE /api/conversations/:id reserved id"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/conversations/batch",
          payload: { ids: [convId], action: "bogus" },
        }),
        "POST /api/conversations/batch invalid action"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "GET",
          url: `/api/conversations/${convId}/workspace/checkpoints?relPath=a&relPath=b`,
        }),
        "GET /workspace/checkpoints duplicate query"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "GET",
          url: `/api/conversations/${convId}/workspace/file`,
        }),
        "GET /workspace/file missing path"
      );
      assertNestedBadRequest(
        await app.inject({ method: "GET", url: "/api/workspace/files" }),
        "GET /api/workspace/files missing path"
      );
      assertNestedBadRequest(
        await app.inject({ method: "GET", url: "/api/workspace/file?root=/tmp" }),
        "GET /api/workspace/file missing path"
      );
      assertNestedBadRequest(
        await app.inject({ method: "GET", url: "/api/workspace/raw?path=a.txt" }),
        "GET /api/workspace/raw missing root"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "PUT",
          url: `/api/conversations/${convId}/workspace/file`,
          payload: { path: "", content: 123 },
        }),
        "PUT /workspace/file invalid body"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "GET",
          url: `/api/conversations/${convId}/workspace/raw/`,
        }),
        "GET /workspace/raw/* empty wildcard"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "POST",
          url: `/api/conversations/${convId}/messages`,
          payload: { role: "hacker", content: 123 },
        }),
        "POST /messages invalid role and content"
      );
      const validMsg = await app.inject({
        method: "POST",
        url: `/api/conversations/${convId}/messages`,
        payload: { role: "user", content: "hello" },
      });
      assert.equal(validMsg.statusCode, 201);
      const msgId = validMsg.json().id;
      assertNestedBadRequest(
        await app.inject({
          method: "PATCH",
          url: `/api/conversations/${convId}/messages/${msgId}`,
          payload: { content: 123, attachmentIds: [1] },
        }),
        "PATCH /messages/:msgId invalid types"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "POST",
          url: `/api/conversations/${convId}/messages/${msgId}/branch`,
          payload: { content: 123 },
        }),
        "POST /messages/:msgId/branch invalid content"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "POST",
          url: `/api/conversations/${convId}/auto-name`,
          headers: { "content-type": "application/json" },
          payload: "null",
        }),
        "POST /auto-name null body"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "POST",
          url: `/api/conversations/${convId}/auto-name`,
          payload: { userContent: "", targetModelId: "" },
        }),
        "POST /auto-name empty fields"
      );
      assert.equal(
        (await app.inject({ method: "DELETE", url: `/api/conversations/${convId}` })).statusCode,
        204
      );

      // 2. chat.ts
      for (const endpoint of ["/api/chat/stop", "/api/chat/interrupt"]) {
        for (const [label, rawPayload] of [
          ["null body", "null"],
          ["array body", "[]"],
          ["missing conversationId", JSON.stringify({})],
          ["numeric conversationId", JSON.stringify({ conversationId: 123 })],
        ] as const) {
          assertNestedBadRequest(
            await app.inject({
              method: "POST",
              url: endpoint,
              headers: { "content-type": "application/json" },
              payload: rawPayload,
            }),
            `POST ${endpoint} ${label}`
          );
        }
      }
      assertNestedBadRequest(
        await app.inject({
          method: "GET",
          url: "/api/chat/pending-approvals?conversationId=a&conversationId=b",
        }),
        "GET /api/chat/pending-approvals duplicate query"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/chat/tool-approval",
          payload: { callId: "c1", approvalScope: "planet", approved: "yes" },
        }),
        "POST /api/chat/tool-approval invalid enum and boolean"
      );
      for (const [label, rawPayload] of [
        ["null body", "null"],
        ["array body", "[]"],
        ["empty model", JSON.stringify({ model: "", messages: [] })],
        ["non-array messages", JSON.stringify({ model: "m", messages: "bad" })],
        ["bad message content", JSON.stringify({ model: "m", messages: [{ role: "user", content: 123 }] })],
        ["reserved conversationId", JSON.stringify({ model: "m", messages: [], conversationId: "avatars" })],
        ["string temperature", JSON.stringify({ model: "m", messages: [], temperature: "hot" })],
        [
          "bad injectedTools",
          JSON.stringify({ model: "m", messages: [], injectedTools: [{ kind: "bad", id: "1", name: "x" }] }),
        ],
        [
          "negative samplingOverrides maxTokens",
          JSON.stringify({ model: "m", messages: [], samplingOverrides: { maxTokens: -1 } }),
        ],
      ] as const) {
        assertNestedBadRequest(
          await app.inject({
            method: "POST",
            url: "/api/chat/completions",
            headers: { "content-type": "application/json" },
            payload: rawPayload,
          }),
          `POST /api/chat/completions ${label}`
        );
      }
      assert.equal(
        (
          await app.inject({
            method: "POST",
            url: "/api/chat/stop",
            payload: { conversationId: "nonexistent-conv-p4" },
          })
        ).statusCode,
        200
      );

      // 3. auth.ts (temporarily enable password auth to exercise login schema, then clear)
      const hash = bcrypt.hashSync("p4-secret", 4);
      db.prepare("UPDATE global_settings SET password_hash = ? WHERE id = 'default'").run(hash);
      try {
        assertNestedBadRequest(
          await app.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { password: 123 },
          }),
          "POST /api/auth/login numeric password"
        );
        assertNestedBadRequest(
          await app.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: [],
          }),
          "POST /api/auth/login array body"
        );
        const validLogin = await app.inject({
          method: "POST",
          url: "/api/auth/login",
          payload: { password: "p4-secret" },
        });
        assert.equal(validLogin.statusCode, 200);
        assert.equal(validLogin.json().success, true);
      } finally {
        db.prepare("UPDATE global_settings SET password_hash = NULL WHERE id = 'default'").run();
        db.prepare("DELETE FROM auth_sessions").run();
      }

      // 4. commandRules.ts (validation + 409 duplicate handling)
      assertNestedBadRequest(
        await app.inject({ method: "GET", url: "/api/command-rules?scope=planet" }),
        "GET /api/command-rules invalid scope"
      );
      assertNestedBadRequest(
        await app.inject({ method: "GET", url: "/api/command-rules?scope=folder" }),
        "GET /api/command-rules folder missing scopeId"
      );
      assertNestedBadRequest(
        await app.inject({ method: "GET", url: "/api/command-rules?scopeId=a&scopeId=b" }),
        "GET /api/command-rules duplicate scopeId"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "POST",
          url: "/api/command-rules",
          payload: { scope: "global", pattern: "  ", matchMode: "regex" },
        }),
        "POST /api/command-rules blank pattern and invalid matchMode"
      );
      assertNestedBadRequest(
        await app.inject({
          method: "PATCH",
          url: "/api/command-rules/r1",
          payload: { pattern: " ", isEnabled: 1 },
        }),
        "PATCH /api/command-rules/:id invalid body"
      );

      const rule1Res = await app.inject({
        method: "POST",
        url: "/api/command-rules",
        payload: { scope: "global", pattern: "git log", matchMode: "prefix" },
      });
      assert.equal(rule1Res.statusCode, 201);
      const rule1Id = rule1Res.json().id;

      const dupCreateRes = await app.inject({
        method: "POST",
        url: "/api/command-rules",
        payload: { scope: "global", scopeId: null, pattern: "git log", matchMode: "prefix" },
      });
      assert.equal(dupCreateRes.statusCode, 409);
      assert.equal(typeof dupCreateRes.json()?.error?.message, "string");

      const rule2Res = await app.inject({
        method: "POST",
        url: "/api/command-rules",
        payload: { scope: "global", pattern: "git show", matchMode: "prefix" },
      });
      assert.equal(rule2Res.statusCode, 201);
      const rule2Id = rule2Res.json().id;

      const dupPatchRes = await app.inject({
        method: "PATCH",
        url: `/api/command-rules/${rule2Id}`,
        payload: { pattern: "git log" },
      });
      assert.equal(dupPatchRes.statusCode, 409);
      assert.equal(typeof dupPatchRes.json()?.error?.message, "string");

      assert.equal(
        (await app.inject({ method: "DELETE", url: `/api/command-rules/${rule1Id}` })).statusCode,
        204
      );
      assert.equal(
        (await app.inject({ method: "DELETE", url: `/api/command-rules/${rule2Id}` })).statusCode,
        204
      );
    } finally {
      await app.close();
    }
  });
});

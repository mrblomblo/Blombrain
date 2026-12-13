import Database from "better-sqlite3";
import crypto from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DATA_DIR, MIGRATE_FROM_DIR } from "./paths.js";
import { parseSkillMarkdown } from "./utils/skillFrontmatter.js";

export { DATA_DIR };

mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, "blombrain.db");

function copyLegacyDataIfNeeded(): string | null {
  if (!MIGRATE_FROM_DIR || existsSync(DB_PATH)) {
    return null;
  }
  if (path.resolve(MIGRATE_FROM_DIR) === path.resolve(DATA_DIR)) {
    return null;
  }
  const srcDb = path.join(MIGRATE_FROM_DIR, "blombrain.db");
  if (!existsSync(srcDb)) {
    return null;
  }

  console.log(`[db] Migrating existing data from ${MIGRATE_FROM_DIR} to ${DATA_DIR}...`);
  try {
    copyFileSync(srcDb, DB_PATH);
    for (const suffix of ["-wal", "-shm"]) {
      const srcAux = srcDb + suffix;
      if (existsSync(srcAux)) {
        copyFileSync(srcAux, DB_PATH + suffix);
      }
    }
    for (const dirName of ["uploads", "skills"]) {
      const srcSub = path.join(MIGRATE_FROM_DIR, dirName);
      const destSub = path.join(DATA_DIR, dirName);
      if (existsSync(srcSub) && !existsSync(destSub)) {
        cpSync(srcSub, destSub, { recursive: true });
      }
    }
    return path.resolve(MIGRATE_FROM_DIR);
  } catch (err) {
    console.error("[db] Legacy data migration failed:", err);
    return null;
  }
}

function loadNativeSqliteAddon(): unknown | undefined {
  const explicitBinding = process.env.BLOMBRAIN_SQLITE_BINDING;
  if (!explicitBinding) {
    return undefined;
  }
  const resolved = path.resolve(explicitBinding);
  const addonModule = { exports: {} };
  (process as unknown as { dlopen: (mod: { exports: unknown }, filename: string) => void }).dlopen(
    addonModule,
    resolved
  );
  return addonModule.exports;
}

const migratedFromRoot = copyLegacyDataIfNeeded();
const nativeAddon = loadNativeSqliteAddon();
const db = nativeAddon
  ? new Database(DB_PATH, { nativeBinding: nativeAddon as any })
  : new Database(DB_PATH);

// WAL mode -- better concurrency for reads alongside long writes.
db.pragma("journal_mode = WAL");
// Enforce foreign-key constraints.
db.pragma("foreign_keys = ON");

// ---------------------------------------------------------------------------
// Migration System
// ---------------------------------------------------------------------------

interface Migration {
  version: number;
  description: string;
  run: () => void;
}

// Migration 1: Consolidates all existing schema setup and patches into a single
// baseline. This handles both fresh databases and old databases that were
// created before the versioned migration system existed.
const migration1: Migration = {
  version: 1,
  description: "Baseline schema and legacy ALTER TABLE migrations",
  run: () => {
    db.exec(`
      -- Inference backends (replaces the old config/backends.json)
      CREATE TABLE IF NOT EXISTS backends (
        id        TEXT PRIMARY KEY,
        name      TEXT NOT NULL,
        base_url  TEXT NOT NULL,
        prefix    TEXT NOT NULL UNIQUE,
        api_key   TEXT,
        api_type  TEXT NOT NULL DEFAULT 'openai'
      );

      -- Conversations
      CREATE TABLE IF NOT EXISTS conversations (
        id         TEXT PRIMARY KEY,
        title      TEXT NOT NULL DEFAULT 'New conversation',
        model      TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      -- Messages
      CREATE TABLE IF NOT EXISTS messages (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        parent_id       TEXT REFERENCES messages(id) ON DELETE SET NULL,
        role            TEXT NOT NULL CHECK(role IN ('system','user','assistant','tool')),
        content         TEXT NOT NULL DEFAULT '',
        error           TEXT,
        stats           TEXT,
        model           TEXT,
        created_at      INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_conv
        ON messages(conversation_id, created_at);

      -- Drop old model_configs table if present and replace with model_settings
      DROP TABLE IF EXISTS model_configs;

      CREATE TABLE IF NOT EXISTS model_settings (
        id                TEXT PRIMARY KEY,
        is_preset         INTEGER NOT NULL DEFAULT 0,
        name              TEXT,
        base_model_id     TEXT,
        system_prompt     TEXT,
        can_image         INTEGER NOT NULL DEFAULT 0,
        can_audio         INTEGER NOT NULL DEFAULT 0,
        can_video         INTEGER NOT NULL DEFAULT 0,
        temperature       REAL,
        icon              TEXT,
        seed              INTEGER,
        reasoning_effort  TEXT,
        max_tokens        INTEGER,
        top_k             INTEGER,
        top_p             REAL,
        min_p             REAL,
        presence_penalty  REAL,
        frequency_penalty REAL,
        repeat_penalty    REAL,
        ctx_length        INTEGER,
        is_hidden         INTEGER NOT NULL DEFAULT 0,
        sort_order        INTEGER NOT NULL DEFAULT 0,
        is_default        INTEGER NOT NULL DEFAULT 0
      );

      -- Cached models from external backends
      CREATE TABLE IF NOT EXISTS cached_models (
        id          TEXT PRIMARY KEY,
        backend_id  TEXT NOT NULL REFERENCES backends(id) ON DELETE CASCADE,
        raw_id      TEXT NOT NULL,
        is_online   INTEGER NOT NULL DEFAULT 1,
        last_synced INTEGER NOT NULL
      );

      -- MCP Servers
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id             TEXT PRIMARY KEY,
        name           TEXT NOT NULL,
        type           TEXT NOT NULL DEFAULT 'stdio',
        command_or_url TEXT NOT NULL,
        args           TEXT NOT NULL DEFAULT '[]',
        env            TEXT NOT NULL DEFAULT '{}',
        headers        TEXT NOT NULL DEFAULT '{}',
        is_enabled     INTEGER NOT NULL DEFAULT 1
      );

      -- Skills
      CREATE TABLE IF NOT EXISTS skills (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        description  TEXT NOT NULL,
        instructions TEXT NOT NULL,
        dir_path     TEXT,
        source_url   TEXT,
        content_hash TEXT NOT NULL,
        is_enabled   INTEGER NOT NULL DEFAULT 1,
        created_at   INTEGER NOT NULL
      );

      -- Auth Sessions
      CREATE TABLE IF NOT EXISTS auth_sessions (
        token      TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );

      -- Artifacts
      CREATE TABLE IF NOT EXISTS artifacts (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        filename        TEXT NOT NULL,
        language        TEXT NOT NULL,
        title           TEXT NOT NULL,
        disk_path       TEXT NOT NULL DEFAULT '',
        size_bytes      INTEGER NOT NULL DEFAULT 0,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        UNIQUE(conversation_id, filename)
      );

      CREATE INDEX IF NOT EXISTS idx_artifacts_conv ON artifacts(conversation_id);

      -- Global App / User Settings
      CREATE TABLE IF NOT EXISTS global_settings (
        id            TEXT PRIMARY KEY,
        user_name     TEXT NOT NULL DEFAULT 'You',
        user_avatar   TEXT,
        theme         TEXT NOT NULL DEFAULT 'autumn',
        network_tools_enabled INTEGER NOT NULL DEFAULT 0,
        artifact_network_enabled INTEGER NOT NULL DEFAULT 0,
        password_hash TEXT
      );

      INSERT OR IGNORE INTO global_settings (id, user_name, user_avatar, theme)
      VALUES ('default', 'You', NULL, 'autumn');

      -- Ensure attachments table exists (conversation_id is nullable for staging/icons/avatars)
      CREATE TABLE IF NOT EXISTS attachments (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
        message_id      TEXT REFERENCES messages(id) ON DELETE SET NULL,
        original_name   TEXT NOT NULL,
        mime_type       TEXT NOT NULL,
        disk_path       TEXT NOT NULL,
        size_bytes      INTEGER NOT NULL,
        created_at      INTEGER NOT NULL,
        purpose         TEXT NOT NULL DEFAULT 'attachment'
      );

      CREATE INDEX IF NOT EXISTS idx_attachments_conv ON attachments(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_attachments_msg  ON attachments(message_id);
    `);

    // Add missing columns if upgrading from earlier table definition
    const columnsToAdd = [
      { name: "icon", type: "TEXT" },
      { name: "seed", type: "INTEGER" },
      { name: "reasoning_effort", type: "TEXT" },
      { name: "max_tokens", type: "INTEGER" },
      { name: "top_k", type: "INTEGER" },
      { name: "top_p", type: "REAL" },
      { name: "min_p", type: "REAL" },
      { name: "presence_penalty", type: "REAL" },
      { name: "frequency_penalty", type: "REAL" },
      { name: "repeat_penalty", type: "REAL" },
      { name: "ctx_length", type: "INTEGER" },
      { name: "is_hidden", type: "INTEGER NOT NULL DEFAULT 0" },
      { name: "sort_order", type: "INTEGER NOT NULL DEFAULT 0" },
      { name: "is_default", type: "INTEGER NOT NULL DEFAULT 0" },
      { name: "ctx_overflow_behavior", type: "TEXT" },
      { name: "reasoning_injection_mode", type: "TEXT" },
    ];
    const modelSettingCols = (db.pragma("table_info(model_settings)") as { name: string }[]).map(c => c.name);
    for (const col of columnsToAdd) {
      if (!modelSettingCols.includes(col.name)) {
        try { db.exec(`ALTER TABLE model_settings ADD COLUMN ${col.name} ${col.type}`); } catch (e) { }
      }
    }

    // Migration helper for conversations columns
    const convCols = (db.pragma("table_info(conversations)") as { name: string }[]).map(c => c.name);
    if (!convCols.includes("excluded_mcps")) {
      try { db.exec(`ALTER TABLE conversations ADD COLUMN excluded_mcps TEXT NOT NULL DEFAULT '[]'`); } catch (e) { }
    }
    if (!convCols.includes("excluded_skills")) {
      try { db.exec(`ALTER TABLE conversations ADD COLUMN excluded_skills TEXT NOT NULL DEFAULT '[]'`); } catch (e) { }
    }
    if (!convCols.includes("tools_enabled")) {
      try { db.exec(`ALTER TABLE conversations ADD COLUMN tools_enabled INTEGER NOT NULL DEFAULT 1`); } catch (e) { }
    }

    // Migration helper for mcp_servers columns
    const mcpCols = (db.pragma("table_info(mcp_servers)") as { name: string }[]).map(c => c.name);
    if (!mcpCols.includes("headers")) {
      try { db.exec(`ALTER TABLE mcp_servers ADD COLUMN headers TEXT NOT NULL DEFAULT '{}'`); } catch (e) { }
    }

    // Migration helper for global_settings columns
    const globalSettingsCols = (db.pragma("table_info(global_settings)") as { name: string }[]).map(c => c.name);
    const globalSettingsToAdd = [
      { name: "auto_name_mode", type: "TEXT NOT NULL DEFAULT 'first_words'" },
      { name: "auto_name_model", type: "TEXT" },
      { name: "tool_routing_mode", type: "TEXT NOT NULL DEFAULT 'off'" },
      { name: "tool_routing_model", type: "TEXT" },
      { name: "ctx_overflow_behavior", type: "TEXT NOT NULL DEFAULT 'truncate_middle'" },
      { name: "reasoning_injection_mode", type: "TEXT NOT NULL DEFAULT 'all'" },
      { name: "password_hash", type: "TEXT" },
      { name: "network_tools_enabled", type: "INTEGER NOT NULL DEFAULT 0" },
      { name: "artifact_network_enabled", type: "INTEGER NOT NULL DEFAULT 0" },
    ];
    for (const col of globalSettingsToAdd) {
      if (!globalSettingsCols.includes(col.name)) {
        try { db.exec(`ALTER TABLE global_settings ADD COLUMN ${col.name} ${col.type}`); } catch (e) { }
      }
    }

    // Migration helper for backends.api_type
    const backendCols = (db.pragma("table_info(backends)") as { name: string }[]).map(c => c.name);
    if (!backendCols.includes("api_type")) {
      try { db.exec(`ALTER TABLE backends ADD COLUMN api_type TEXT NOT NULL DEFAULT 'openai'`); } catch (e) { }
    }

    // Migration helper for messages (parent_id, model, tool_calls, tool_call_id)
    const msgCols = (db.pragma("table_info(messages)") as { name: string }[]).map(c => c.name);
    if (!msgCols.includes("parent_id")) {
      try { db.exec(`ALTER TABLE messages ADD COLUMN parent_id TEXT REFERENCES messages(id) ON DELETE SET NULL`); } catch (e) { }
    }
    if (!msgCols.includes("model")) {
      try { db.exec(`ALTER TABLE messages ADD COLUMN model TEXT`); } catch (e) { }
    }
    if (!msgCols.includes("tool_calls")) {
      try { db.exec(`ALTER TABLE messages ADD COLUMN tool_calls TEXT`); } catch (e) { }
    }
    if (!msgCols.includes("tool_call_id")) {
      try { db.exec(`ALTER TABLE messages ADD COLUMN tool_call_id TEXT`); } catch (e) { }
    }

    // Migration helper for artifacts table
    const artifactCols = (db.pragma("table_info(artifacts)") as { name: string }[]).map(c => c.name);
    if (!artifactCols.includes("disk_path")) {
      try { db.exec(`ALTER TABLE artifacts ADD COLUMN disk_path TEXT NOT NULL DEFAULT ''`); } catch (e) { }
    }

    // Backfill legacy assistant messages with conversation model if model is NULL
    try {
      db.exec(`
        UPDATE messages
        SET model = (SELECT model FROM conversations WHERE id = messages.conversation_id)
        WHERE role = 'assistant' AND model IS NULL;
      `);
    } catch (e) { }

    try {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id);`);
    } catch (e) { }

    // Backfill parent_id for existing linear conversations if null
    try {
      const convs = db.prepare("SELECT id FROM conversations").all() as { id: string }[];
      for (const c of convs) {
        const msgs = db.prepare("SELECT id FROM messages WHERE conversation_id = ? ORDER BY created_at ASC").all(c.id) as { id: string }[];
        for (let i = 1; i < msgs.length; i++) {
          db.prepare("UPDATE messages SET parent_id = ? WHERE id = ? AND parent_id IS NULL").run(msgs[i - 1].id, msgs[i].id);
        }
      }
    } catch (e) { }
  }
};

// Migration 2: Enforce uniqueness on mcp_servers.name
const migration2: Migration = {
  version: 2,
  description: "Add UNIQUE constraint to mcp_servers.name",
  run: () => {
    // SQLite doesn't support adding constraints to existing tables directly.
    // We must recreate the table. It has no inbound foreign keys, so this is safe.
    db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_servers_new (
        id             TEXT PRIMARY KEY,
        name           TEXT NOT NULL UNIQUE,
        type           TEXT NOT NULL DEFAULT 'stdio',
        command_or_url TEXT NOT NULL,
        args           TEXT NOT NULL DEFAULT '[]',
        env            TEXT NOT NULL DEFAULT '{}',
        headers        TEXT NOT NULL DEFAULT '{}',
        is_enabled     INTEGER NOT NULL DEFAULT 1
      );
      
      INSERT INTO mcp_servers_new (id, name, type, command_or_url, args, env, headers, is_enabled)
      SELECT id, name, type, command_or_url, args, env, headers, is_enabled FROM mcp_servers;
      
      DROP TABLE mcp_servers;
      ALTER TABLE mcp_servers_new RENAME TO mcp_servers;
    `);
  }
};

const migration3: Migration = {
  version: 3,
  description: "Allow 'tool' role in messages CHECK constraint, drop dead model_settings.thinking column, make attachments.conversation_id nullable with purpose column, and add disabled_builtin_tools",
  run: () => {
    // 1. Recreate messages table with 'tool' included in role CHECK constraint
    db.exec(`
      CREATE TABLE messages_new (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        parent_id       TEXT REFERENCES messages_new(id) ON DELETE SET NULL,
        role            TEXT NOT NULL CHECK(role IN ('system','user','assistant','tool')),
        content         TEXT NOT NULL DEFAULT '',
        error           TEXT,
        stats           TEXT,
        model           TEXT,
        tool_calls      TEXT,
        tool_call_id    TEXT,
        created_at      INTEGER NOT NULL
      );

      INSERT INTO messages_new (id, conversation_id, parent_id, role, content, error, stats, model, tool_calls, tool_call_id, created_at)
      SELECT id, conversation_id, parent_id, role, content, error, stats, model, tool_calls, tool_call_id, created_at FROM messages;

      DROP TABLE messages;
      ALTER TABLE messages_new RENAME TO messages;

      CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id);
    `);

    // 2. Drop dead thinking column from model_settings if present
    const modelCols = (db.pragma("table_info(model_settings)") as { name: string }[]).map((c) => c.name);
    if (modelCols.includes("thinking")) {
      try {
        db.exec("ALTER TABLE model_settings DROP COLUMN thinking");
      } catch {
        // Ignore if SQLite version doesn't support DROP COLUMN
      }
    }

    // 3. Recreate attachments table to ensure conversation_id is nullable and purpose column exists
    const attachCols = (db.pragma("table_info(attachments)") as { name: string }[]).map((c) => c.name);
    const hasPurpose = attachCols.includes("purpose");
    db.exec(`
      CREATE TABLE attachments_new (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
        message_id      TEXT REFERENCES messages(id) ON DELETE SET NULL,
        original_name   TEXT NOT NULL,
        mime_type       TEXT NOT NULL,
        disk_path       TEXT NOT NULL,
        size_bytes      INTEGER NOT NULL,
        created_at      INTEGER NOT NULL,
        purpose         TEXT NOT NULL DEFAULT 'attachment'
      );

      INSERT INTO attachments_new (id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, purpose)
      SELECT id, conversation_id, message_id, original_name, mime_type, disk_path, size_bytes, created_at, ${hasPurpose ? "COALESCE(purpose, 'attachment')" : "'attachment'"} FROM attachments;

      DROP TABLE attachments;
      ALTER TABLE attachments_new RENAME TO attachments;

      CREATE INDEX IF NOT EXISTS idx_attachments_conv ON attachments(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_attachments_msg  ON attachments(message_id);
    `);

    // Backfill purpose for existing model icons and user avatars
    db.exec(`
      UPDATE attachments
      SET purpose = 'icon'
      WHERE id IN (
        SELECT REPLACE(icon, '/api/uploads/', '')
        FROM model_settings
        WHERE icon IS NOT NULL
      );

      UPDATE attachments
      SET purpose = 'avatar'
      WHERE id IN (
        SELECT REPLACE(user_avatar, '/api/uploads/', '')
        FROM global_settings
        WHERE user_avatar IS NOT NULL
      );
    `);

    // 4. Add disabled_builtin_tools to global_settings
    const gsCols = (db.pragma("table_info(global_settings)") as { name: string }[]).map((c) => c.name);
    if (!gsCols.includes("disabled_builtin_tools")) {
      db.exec(`ALTER TABLE global_settings ADD COLUMN disabled_builtin_tools TEXT NOT NULL DEFAULT '[]'`);
    }
  },
};

const migration4: Migration = {
  version: 4,
  description: "Add 3-layer memory tables (conversation_scratchpad, memories), conversation pinning/archiving/session overrides, MCP/skill summaries & keywords, and speech/memory global settings",
  run: () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_scratchpad (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        key             TEXT NOT NULL,
        content         TEXT NOT NULL DEFAULT '',
        updated_at      INTEGER NOT NULL,
        PRIMARY KEY (conversation_id, key)
      );

      CREATE TABLE IF NOT EXISTS memories (
        id                     TEXT PRIMARY KEY,
        content                TEXT NOT NULL,
        category               TEXT NOT NULL DEFAULT 'general',
        tags                   TEXT NOT NULL DEFAULT '[]',
        source_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        embedding              BLOB,
        is_enabled             INTEGER NOT NULL DEFAULT 1,
        created_at             INTEGER NOT NULL,
        updated_at             INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_enabled ON memories(is_enabled, updated_at DESC);
    `);

    const convCols = (db.pragma("table_info(conversations)") as { name: string }[]).map((c) => c.name);
    const convAdditions = [
      { name: "is_pinned", type: "INTEGER NOT NULL DEFAULT 0" },
      { name: "is_archived", type: "INTEGER NOT NULL DEFAULT 0" },
      { name: "memory_enabled", type: "INTEGER" },
      { name: "system_prompt_override", type: "TEXT" },
      { name: "sampling_overrides", type: "TEXT" },
    ];
    for (const col of convAdditions) {
      if (!convCols.includes(col.name)) {
        try {
          db.exec(`ALTER TABLE conversations ADD COLUMN ${col.name} ${col.type}`);
        } catch { }
      }
    }

    const mcpCols = (db.pragma("table_info(mcp_servers)") as { name: string }[]).map((c) => c.name);
    if (!mcpCols.includes("summary")) {
      try { db.exec("ALTER TABLE mcp_servers ADD COLUMN summary TEXT"); } catch { }
    }
    if (!mcpCols.includes("keywords")) {
      try { db.exec("ALTER TABLE mcp_servers ADD COLUMN keywords TEXT"); } catch { }
    }

    const skillCols = (db.pragma("table_info(skills)") as { name: string }[]).map((c) => c.name);
    if (!skillCols.includes("summary")) {
      try { db.exec("ALTER TABLE skills ADD COLUMN summary TEXT"); } catch { }
    }
    if (!skillCols.includes("keywords")) {
      try { db.exec("ALTER TABLE skills ADD COLUMN keywords TEXT"); } catch { }
    }

    const gsCols = (db.pragma("table_info(global_settings)") as { name: string }[]).map((c) => c.name);
    const gsAdditions = [
      { name: "memory_enabled", type: "INTEGER NOT NULL DEFAULT 1" },
      { name: "cross_chat_recall_enabled", type: "INTEGER NOT NULL DEFAULT 1" },
      { name: "cross_chat_include_archived", type: "INTEGER NOT NULL DEFAULT 0" },
      { name: "embedding_model", type: "TEXT" },
      { name: "stt_provider", type: "TEXT NOT NULL DEFAULT 'browser'" },
      { name: "stt_endpoint", type: "TEXT" },
      { name: "stt_model", type: "TEXT" },
      { name: "stt_device", type: "TEXT NOT NULL DEFAULT 'cpu'" },
      { name: "tts_provider", type: "TEXT NOT NULL DEFAULT 'browser'" },
      { name: "tts_endpoint", type: "TEXT" },
      { name: "tts_model", type: "TEXT" },
      { name: "tts_voice", type: "TEXT" },
      { name: "tts_device", type: "TEXT NOT NULL DEFAULT 'cpu'" },
      { name: "speech_idle_timeout_sec", type: "INTEGER NOT NULL DEFAULT 60" },
    ];
    for (const col of gsAdditions) {
      if (!gsCols.includes(col.name)) {
        try {
          db.exec(`ALTER TABLE global_settings ADD COLUMN ${col.name} ${col.type}`);
        } catch { }
      }
    }
  },
};

const migration5: Migration = {
  version: 5,
  description: "Add per-backend enabled flag and managed launch command / working directory",
  run: () => {
    const cols = (db.pragma("table_info(backends)") as { name: string }[]).map((c) => c.name);
    if (!cols.includes("is_enabled")) {
      db.exec(`ALTER TABLE backends ADD COLUMN is_enabled INTEGER NOT NULL DEFAULT 1`);
    }
    if (!cols.includes("launch_command")) {
      db.exec(`ALTER TABLE backends ADD COLUMN launch_command TEXT`);
    }
    if (!cols.includes("launch_cwd")) {
      db.exec(`ALTER TABLE backends ADD COLUMN launch_cwd TEXT`);
    }
  },
};

const migration6: Migration = {
  version: 6,
  description: "Add web browser exposure settings (web_enabled, web_host, web_port) to global_settings",
  run: () => {
    const cols = (db.pragma("table_info(global_settings)") as { name: string }[]).map((c) => c.name);
    if (!cols.includes("web_enabled")) {
      db.exec(`ALTER TABLE global_settings ADD COLUMN web_enabled INTEGER NOT NULL DEFAULT 0`);
    }
    if (!cols.includes("web_host")) {
      db.exec(`ALTER TABLE global_settings ADD COLUMN web_host TEXT NOT NULL DEFAULT '127.0.0.1'`);
    }
    if (!cols.includes("web_port")) {
      db.exec(`ALTER TABLE global_settings ADD COLUMN web_port INTEGER NOT NULL DEFAULT 4300`);
    }
  },
};

const migration7: Migration = {
  version: 7,
  description: "Add folder column to conversations for sidebar organization",
  run: () => {
    const cols = (db.pragma("table_info(conversations)") as { name: string }[]).map((c) => c.name);
    if (!cols.includes("folder")) {
      db.exec(`ALTER TABLE conversations ADD COLUMN folder TEXT`);
    }
  },
};

const migration8: Migration = {
  version: 8,
  description: "Create folders table and migrate conversations.folder to folder_id",
  run: () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS folders (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        is_expanded INTEGER NOT NULL DEFAULT 1,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
    `);

    const convCols = (db.pragma("table_info(conversations)") as { name: string }[]).map((c) => c.name);
    if (!convCols.includes("folder_id")) {
      db.exec(`ALTER TABLE conversations ADD COLUMN folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_conversations_folder ON conversations(folder_id);`);

    if (convCols.includes("folder")) {
      const distinctFolders = db
        .prepare<[], { folder: string }>(
          "SELECT DISTINCT TRIM(folder) as folder FROM conversations WHERE folder IS NOT NULL AND TRIM(folder) != ''"
        )
        .all();
      const now = Date.now();
      const insertFolder = db.prepare(
        "INSERT INTO folders (id, name, description, is_expanded, created_at, updated_at) VALUES (?, ?, '', 1, ?, ?)"
      );
      const linkConvs = db.prepare(
        "UPDATE conversations SET folder_id = ? WHERE TRIM(folder) = ?"
      );
      for (const row of distinctFolders) {
        const existing = db
          .prepare<[string], { id: string }>("SELECT id FROM folders WHERE LOWER(name) = LOWER(?)")
          .get(row.folder);
        const folderId = existing?.id ?? crypto.randomUUID();
        if (!existing) {
          insertFolder.run(folderId, row.folder, now, now);
        }
        linkConvs.run(folderId, row.folder);
      }
    }
  },
};

const migration9: Migration = {
  version: 9,
  description: "Add workspace_path and workspace_write_enabled to conversations and folders",
  run: () => {
    const convCols = (db.pragma("table_info(conversations)") as { name: string }[]).map((c) => c.name);
    if (!convCols.includes("workspace_path")) {
      db.exec(`ALTER TABLE conversations ADD COLUMN workspace_path TEXT`);
    }
    if (!convCols.includes("workspace_write_enabled")) {
      db.exec(`ALTER TABLE conversations ADD COLUMN workspace_write_enabled INTEGER NOT NULL DEFAULT 0`);
    }

    const folderCols = (db.pragma("table_info(folders)") as { name: string }[]).map((c) => c.name);
    if (!folderCols.includes("workspace_path")) {
      db.exec(`ALTER TABLE folders ADD COLUMN workspace_path TEXT`);
    }
    if (!folderCols.includes("workspace_write_enabled")) {
      db.exec(`ALTER TABLE folders ADD COLUMN workspace_write_enabled INTEGER NOT NULL DEFAULT 0`);
    }
  },
};

const migration10: Migration = {
  version: 10,
  description: "Add workspace_approval_mode, workspace_checkpoints table, and prompt_templates table",
  run: () => {
    const convCols = (db.pragma("table_info(conversations)") as { name: string }[]).map((c) => c.name);
    if (!convCols.includes("workspace_approval_mode")) {
      db.exec(`ALTER TABLE conversations ADD COLUMN workspace_approval_mode TEXT NOT NULL DEFAULT 'auto'`);
    }

    const folderCols = (db.pragma("table_info(folders)") as { name: string }[]).map((c) => c.name);
    if (!folderCols.includes("workspace_approval_mode")) {
      db.exec(`ALTER TABLE folders ADD COLUMN workspace_approval_mode TEXT NOT NULL DEFAULT 'auto'`);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_checkpoints (
        id               TEXT PRIMARY KEY,
        conversation_id  TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        tool_call_id     TEXT,
        tool_name        TEXT NOT NULL,
        workspace_root   TEXT NOT NULL,
        rel_path         TEXT NOT NULL,
        dest_rel_path    TEXT,
        action           TEXT NOT NULL,
        previous_content TEXT,
        new_content      TEXT,
        is_reverted      INTEGER NOT NULL DEFAULT 0,
        created_at       INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ws_checkpoints_conv
        ON workspace_checkpoints(conversation_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS prompt_templates (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        content     TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
    `);

    const countRow = db
      .prepare<[], { c: number }>("SELECT COUNT(*) as c FROM prompt_templates")
      .get();
    if (!countRow || countRow.c === 0) {
      const now = Date.now();
      const insertTpl = db.prepare(
        "INSERT INTO prompt_templates (id, name, description, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
      );
      insertTpl.run(
        crypto.randomUUID(),
        "review",
        "Perform a thorough code review for bugs, edge cases, security, and maintainability",
        "Review the target code or recent changes thoroughly. Identify concrete bugs, security vulnerabilities, race conditions, edge cases, and maintainability improvements. Provide actionable fixes with exact file references.",
        now,
        now
      );
      insertTpl.run(
        crypto.randomUUID(),
        "tests",
        "Write comprehensive unit and integration tests for the target module",
        "Write comprehensive, deterministic unit and integration tests covering happy paths, boundary conditions, and error handling for the target code.",
        now,
        now
      );
      insertTpl.run(
        crypto.randomUUID(),
        "explain",
        "Explain how the target code, algorithm, or architecture works step by step",
        "Explain clearly and concisely how the referenced code or architecture works, tracing the data flow, key invariants, and edge cases.",
        now,
        now
      );
    }
  },
};

const migration11: Migration = {
  version: 11,
  description: "Add workspace terminal sandbox settings (sandbox_provider, sandbox_docker_image, sandbox_allow_unsandboxed) to global_settings",
  run: () => {
    const gsCols = (db.pragma("table_info(global_settings)") as { name: string }[]).map((c) => c.name);
    if (!gsCols.includes("sandbox_provider")) {
      db.exec(`ALTER TABLE global_settings ADD COLUMN sandbox_provider TEXT NOT NULL DEFAULT 'auto'`);
    }
    if (!gsCols.includes("sandbox_docker_image")) {
      db.exec(`ALTER TABLE global_settings ADD COLUMN sandbox_docker_image TEXT NOT NULL DEFAULT 'alpine:3.21'`);
    }
    if (!gsCols.includes("sandbox_allow_unsandboxed")) {
      db.exec(`ALTER TABLE global_settings ADD COLUMN sandbox_allow_unsandboxed INTEGER NOT NULL DEFAULT 0`);
    }
  },
};

const migration12: Migration = {
  version: 12,
  description: "Add backends.stop_command and repair multiline YAML skill descriptions",
  run: () => {
    const backendCols = (db.pragma("table_info(backends)") as { name: string }[]).map((c) => c.name);
    if (!backendCols.includes("stop_command")) {
      db.exec(`ALTER TABLE backends ADD COLUMN stop_command TEXT`);
    }

    // Repair any already-imported skills whose description was parsed as a bare YAML block scalar indicator
    try {
      const brokenSkills = db
        .prepare("SELECT id, description, dir_path FROM skills WHERE dir_path IS NOT NULL")
        .all() as Array<{ id: string; description: string; dir_path: string }>;
      const upd = db.prepare("UPDATE skills SET description = ?, instructions = ? WHERE id = ?");
      const blockIndicatorRe = /^[|>](?:[+-]\d*|\d+[+-]?)?$/;
      for (const sk of brokenSkills) {
        if (!blockIndicatorRe.test((sk.description ?? "").trim())) continue;
        const candidates = [
          path.join(sk.dir_path, "SKILL.md"),
          path.join(sk.dir_path, "skill.md"),
        ];
        const skillMdPath = candidates.find((p) => existsSync(p));
        if (!skillMdPath) continue;
        try {
          const raw = readFileSync(skillMdPath, "utf-8");
          const parsed = parseSkillMarkdown(raw);
          if (parsed.description && !blockIndicatorRe.test(parsed.description.trim())) {
            upd.run(parsed.description, parsed.instructions, sk.id);
          }
        } catch { }
      }
    } catch { }
  },
};

const migration13: Migration = {
  version: 13,
  description: "Add command_approval_rules table for global, per-folder, and per-conversation command allowlists",
  run: () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS command_approval_rules (
        id            TEXT PRIMARY KEY,
        scope         TEXT NOT NULL CHECK(scope IN ('global', 'folder', 'conversation')),
        scope_id      TEXT,
        pattern       TEXT NOT NULL,
        match_mode    TEXT NOT NULL DEFAULT 'prefix' CHECK(match_mode IN ('prefix', 'exact')),
        allow_network INTEGER NOT NULL DEFAULT 0,
        is_enabled    INTEGER NOT NULL DEFAULT 1,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cmd_rules_scope ON command_approval_rules(scope, scope_id);
    `);
  },
};

const migration14: Migration = {
  version: 14,
  description: "Add conversation_compactions table for persistent LLM context compaction checkpoints",
  run: () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_compactions (
        id                 TEXT PRIMARY KEY,
        conversation_id    TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        through_message_id TEXT NOT NULL,
        summary            TEXT NOT NULL,
        original_tokens    INTEGER NOT NULL DEFAULT 0,
        summary_tokens     INTEGER NOT NULL DEFAULT 0,
        created_at         INTEGER NOT NULL,
        UNIQUE(conversation_id, through_message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_compactions_conv ON conversation_compactions(conversation_id, created_at DESC);
    `);
  },
};

const migration15: Migration = {
  version: 15,
  description: "Add conversation_checklists table for structured live progress checklists",
  run: () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_checklists (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        title           TEXT NOT NULL DEFAULT 'Task Checklist',
        items_json      TEXT NOT NULL DEFAULT '[]',
        updated_at      INTEGER NOT NULL
      );
    `);
  },
};

const migration16: Migration = {
  version: 16,
  description: "Add subagent_runs table and global subagent settings",
  run: () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS subagent_runs (
        id                TEXT PRIMARY KEY,
        conversation_id   TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        parent_message_id TEXT,
        parent_call_id    TEXT,
        title             TEXT NOT NULL,
        instructions      TEXT NOT NULL,
        allow_writes      INTEGER NOT NULL DEFAULT 0,
        model             TEXT NOT NULL,
        status            TEXT NOT NULL,
        report            TEXT,
        transcript        TEXT NOT NULL DEFAULT '',
        files_changed     TEXT NOT NULL DEFAULT '[]',
        stats             TEXT,
        error             TEXT,
        started_at        INTEGER NOT NULL,
        finished_at       INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_subagent_runs_conv ON subagent_runs(conversation_id, started_at);
    `);
    const subagentCols = [
      { name: "subagents_enabled", type: "INTEGER NOT NULL DEFAULT 0" },
      { name: "subagent_max_concurrent", type: "INTEGER NOT NULL DEFAULT 2" },
      { name: "subagent_max_tool_rounds", type: "INTEGER NOT NULL DEFAULT 60" },
      { name: "subagent_timeout_sec", type: "INTEGER NOT NULL DEFAULT 900" },
      { name: "subagent_allowed_models", type: "TEXT NOT NULL DEFAULT '[]'" },
      { name: "subagent_default_model", type: "TEXT" },
      { name: "subagent_allow_mcp", type: "INTEGER NOT NULL DEFAULT 1" },
    ];
    for (const col of subagentCols) {
      try {
        db.exec(`ALTER TABLE global_settings ADD COLUMN ${col.name} ${col.type}`);
      } catch { }
    }
  },
};

const migration17: Migration = {
  version: 17,
  description: "Add global LLM loop detection settings and default subagent timeout to disabled (0)",
  run: () => {
    const loopCols = [
      { name: "loop_detection_enabled", type: "INTEGER NOT NULL DEFAULT 1" },
      { name: "loop_detection_sensitivity", type: "TEXT NOT NULL DEFAULT 'balanced'" },
    ];
    for (const col of loopCols) {
      try {
        db.exec(`ALTER TABLE global_settings ADD COLUMN ${col.name} ${col.type}`);
      } catch { }
    }
    try {
      db.exec(`UPDATE global_settings SET subagent_timeout_sec = 0 WHERE subagent_timeout_sec = 900`);
    } catch { }
  },
};

const migration18: Migration = {
  version: 18,
  description: "Enforce NOT NULL on messages.id and remove any pre-existing id IS NULL ghost rows",
  run: () => {
    db.exec(`
      DELETE FROM messages WHERE id IS NULL;

      CREATE TABLE messages_new (
        id              TEXT PRIMARY KEY NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        parent_id       TEXT REFERENCES messages_new(id) ON DELETE SET NULL,
        role            TEXT NOT NULL CHECK(role IN ('system','user','assistant','tool')),
        content         TEXT NOT NULL DEFAULT '',
        error           TEXT,
        stats           TEXT,
        model           TEXT,
        tool_calls      TEXT,
        tool_call_id    TEXT,
        created_at      INTEGER NOT NULL
      );

      INSERT INTO messages_new (id, conversation_id, parent_id, role, content, error, stats, model, tool_calls, tool_call_id, created_at)
      SELECT id, conversation_id, parent_id, role, content, error, stats, model, tool_calls, tool_call_id, created_at
      FROM messages
      WHERE id IS NOT NULL;

      DROP TABLE messages;
      ALTER TABLE messages_new RENAME TO messages;

      CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id);
    `);
  },
};

const migration19: Migration = {
  version: 19,
  description: "Deduplicate command_approval_rules with unique index, clean orphaned FKs, add FK cascades to conversation_compactions and subagent_runs, and add missing indexes",
  run: () => {
    db.exec(`
      -- 1. Deduplicate command_approval_rules (keeping enabled, most-recently-updated rule per tuple)
      DELETE FROM command_approval_rules
      WHERE rowid NOT IN (
        SELECT rid FROM (
          SELECT rowid AS rid,
                 ROW_NUMBER() OVER (
                   PARTITION BY scope, COALESCE(scope_id, ''), pattern, match_mode
                   ORDER BY is_enabled DESC, updated_at DESC, created_at DESC, rowid DESC
                 ) AS rn
          FROM command_approval_rules
        )
        WHERE rn = 1
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_cmd_rules_unique
        ON command_approval_rules(scope, COALESCE(scope_id, ''), pattern, match_mode);

      -- 2. Clean up orphaned references across FK tables before rebuilding / enabling FK checks
      DELETE FROM messages
      WHERE conversation_id NOT IN (SELECT id FROM conversations);

      UPDATE messages
      SET parent_id = NULL
      WHERE parent_id IS NOT NULL
        AND parent_id NOT IN (SELECT id FROM messages);

      DELETE FROM cached_models
      WHERE backend_id NOT IN (SELECT id FROM backends);

      DELETE FROM artifacts
      WHERE conversation_id NOT IN (SELECT id FROM conversations);

      DELETE FROM conversation_scratchpad
      WHERE conversation_id NOT IN (SELECT id FROM conversations);

      DELETE FROM workspace_checkpoints
      WHERE conversation_id NOT IN (SELECT id FROM conversations);

      DELETE FROM conversation_checklists
      WHERE conversation_id NOT IN (SELECT id FROM conversations);

      DELETE FROM conversation_compactions
      WHERE conversation_id NOT IN (SELECT id FROM conversations)
         OR through_message_id NOT IN (SELECT id FROM messages);

      DELETE FROM subagent_runs
      WHERE conversation_id NOT IN (SELECT id FROM conversations);

      UPDATE subagent_runs
      SET parent_message_id = NULL
      WHERE parent_message_id IS NOT NULL
        AND parent_message_id NOT IN (SELECT id FROM messages);

      UPDATE memories
      SET source_conversation_id = NULL
      WHERE source_conversation_id IS NOT NULL
        AND source_conversation_id NOT IN (SELECT id FROM conversations);

      UPDATE conversations
      SET folder_id = NULL, folder = NULL
      WHERE folder_id IS NOT NULL
        AND folder_id NOT IN (SELECT id FROM folders);

      UPDATE attachments
      SET conversation_id = NULL
      WHERE conversation_id IS NOT NULL
        AND conversation_id NOT IN (SELECT id FROM conversations);

      UPDATE attachments
      SET message_id = NULL
      WHERE message_id IS NOT NULL
        AND message_id NOT IN (SELECT id FROM messages);

      -- 3. Rebuild conversation_compactions with FK on through_message_id
      DROP TABLE IF EXISTS conversation_compactions_new;
      CREATE TABLE conversation_compactions_new (
        id                 TEXT PRIMARY KEY,
        conversation_id    TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        through_message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        summary            TEXT NOT NULL,
        original_tokens    INTEGER NOT NULL DEFAULT 0,
        summary_tokens     INTEGER NOT NULL DEFAULT 0,
        created_at         INTEGER NOT NULL,
        UNIQUE(conversation_id, through_message_id)
      );

      INSERT INTO conversation_compactions_new (
        id, conversation_id, through_message_id, summary, original_tokens, summary_tokens, created_at
      )
      SELECT id, conversation_id, through_message_id, summary, original_tokens, summary_tokens, created_at
      FROM conversation_compactions;

      DROP TABLE conversation_compactions;
      ALTER TABLE conversation_compactions_new RENAME TO conversation_compactions;

      CREATE INDEX IF NOT EXISTS idx_compactions_conv ON conversation_compactions(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_compactions_through_msg ON conversation_compactions(through_message_id);

      -- 4. Rebuild subagent_runs with FK on parent_message_id
      DROP TABLE IF EXISTS subagent_runs_new;
      CREATE TABLE subagent_runs_new (
        id                TEXT PRIMARY KEY,
        conversation_id   TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        parent_message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
        parent_call_id    TEXT,
        title             TEXT NOT NULL,
        instructions      TEXT NOT NULL,
        allow_writes      INTEGER NOT NULL DEFAULT 0,
        model             TEXT NOT NULL,
        status            TEXT NOT NULL,
        report            TEXT,
        transcript        TEXT NOT NULL DEFAULT '',
        files_changed     TEXT NOT NULL DEFAULT '[]',
        stats             TEXT,
        error             TEXT,
        started_at        INTEGER NOT NULL,
        finished_at       INTEGER
      );

      INSERT INTO subagent_runs_new (
        id, conversation_id, parent_message_id, parent_call_id,
        title, instructions, allow_writes, model, status,
        report, transcript, files_changed, stats, error, started_at, finished_at
      )
      SELECT
        id, conversation_id, parent_message_id, parent_call_id,
        title, instructions, allow_writes, model, status,
        report, transcript, files_changed, stats, error, started_at, finished_at
      FROM subagent_runs;

      DROP TABLE subagent_runs;
      ALTER TABLE subagent_runs_new RENAME TO subagent_runs;

      CREATE INDEX IF NOT EXISTS idx_subagent_runs_conv ON subagent_runs(conversation_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent_msg ON subagent_runs(parent_message_id);

      -- 5. Add missing query indexes
      CREATE INDEX IF NOT EXISTS idx_cached_models_backend ON cached_models(backend_id);
      CREATE INDEX IF NOT EXISTS idx_memories_source_conv ON memories(source_conversation_id);
      CREATE INDEX IF NOT EXISTS idx_attachments_disk_path ON attachments(disk_path);
    `);
  },
};

const migrations: Migration[] = [migration1, migration2, migration3, migration4, migration5, migration6, migration7, migration8, migration9, migration10, migration11, migration12, migration13, migration14, migration15, migration16, migration17, migration18, migration19];

const currentVersion = db.pragma("user_version", { simple: true }) as number;

// Run migrations sequentially within a transaction (with foreign_keys temporarily disabled during table rebuilds)
for (const migration of migrations) {
  if (currentVersion < migration.version) {
    console.log(`[db] Running migration V${migration.version}: ${migration.description}...`);
    db.pragma("foreign_keys = OFF");
    try {
      const tx = db.transaction(() => {
        migration.run();
        db.pragma(`user_version = ${migration.version}`);
      });
      tx();
      console.log(`[db] Migration V${migration.version} complete.`);
    } finally {
      db.pragma("foreign_keys = ON");
    }
  }
}

if (migratedFromRoot) {
  try {
    const oldPrefix = migratedFromRoot.endsWith(path.sep)
      ? migratedFromRoot
      : migratedFromRoot + path.sep;
    const newPrefix = path.resolve(DATA_DIR).endsWith(path.sep)
      ? path.resolve(DATA_DIR)
      : path.resolve(DATA_DIR) + path.sep;

    const rewritePrefix = (p: string | null | undefined): string | null => {
      if (!p) return null;
      if (p === migratedFromRoot) return path.resolve(DATA_DIR);
      if (p.startsWith(oldPrefix)) {
        return newPrefix + p.slice(oldPrefix.length);
      }
      return p;
    };

    const tx = db.transaction(() => {
      const atts = db.prepare("SELECT id, disk_path FROM attachments").all() as Array<{
        id: string;
        disk_path: string;
      }>;
      const updAtt = db.prepare("UPDATE attachments SET disk_path = ? WHERE id = ?");
      for (const a of atts) {
        const next = rewritePrefix(a.disk_path);
        if (next && next !== a.disk_path) updAtt.run(next, a.id);
      }

      const arts = db.prepare("SELECT id, disk_path FROM artifacts").all() as Array<{
        id: string;
        disk_path: string;
      }>;
      const updArt = db.prepare("UPDATE artifacts SET disk_path = ? WHERE id = ?");
      for (const a of arts) {
        const next = rewritePrefix(a.disk_path);
        if (next && next !== a.disk_path) updArt.run(next, a.id);
      }

      const sks = db.prepare("SELECT id, dir_path FROM skills WHERE dir_path IS NOT NULL").all() as Array<{
        id: string;
        dir_path: string;
      }>;
      const updSkill = db.prepare("UPDATE skills SET dir_path = ? WHERE id = ?");
      for (const s of sks) {
        const next = rewritePrefix(s.dir_path);
        if (next && next !== s.dir_path) updSkill.run(next, s.id);
      }
    });
    tx();
    console.log(`[db] Rewrote stored attachment, artifact, and skill paths to ${DATA_DIR}.`);
  } catch (err) {
    console.error("[db] Failed to rewrite migrated file paths:", err);
  }
}

export default db;

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import db from "../db.js";
import type { McpServerRow, McpServerOut, McpServerWriteBody } from "../types.js";

export const MCP_SECRET_MASK = "••••••••";

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  serverId: string;
  serverName: string;
  serverSummary?: string | null;
  serverKeywords?: string | null;
  name: string;
  description?: string;
  inputSchema: Record<string, any>;
  annotations?: McpToolAnnotations;
}

function maskRecord(rec: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = v ? MCP_SECRET_MASK : "";
  }
  return out;
}

class McpManager {
  private clients = new Map<string, { client: Client; transport: any; status: "connected" | "connecting" | "error" | "stopped"; error?: string }>();
  private connectingPromises = new Map<string, Promise<Client | null>>();
  private crashCounts = new Map<string, number>();
  private toolsCache = new Map<string, McpToolDefinition[]>();

  public getAllServers(excludedIds: string[] = [], options?: { maskSecrets?: boolean }): McpServerOut[] {
    const shouldMask = options?.maskSecrets ?? true;
    const rows = db.prepare("SELECT * FROM mcp_servers ORDER BY name ASC").all() as McpServerRow[];
    return rows.map((r) => {
      let args: string[] = [];
      let env: Record<string, string> = {};
      let headers: Record<string, string> = {};
      try { args = JSON.parse(r.args); } catch { }
      try { env = JSON.parse(r.env); } catch { }
      try { headers = JSON.parse(r.headers || "{}"); } catch { }

      const active = this.clients.get(r.id);
      const globallyEnabled = r.is_enabled === 1;
      return {
        id: r.id,
        name: r.name,
        type: r.type as "stdio" | "http",
        commandOrUrl: r.command_or_url,
        args,
        env: shouldMask ? maskRecord(env) : env,
        headers: shouldMask ? maskRecord(headers) : headers,
        isEnabled: globallyEnabled && !excludedIds.includes(r.id),
        summary: r.summary ?? null,
        keywords: r.keywords ?? null,
        status: !globallyEnabled ? "disabled" : (active?.status ?? "stopped"),
        error: active?.error,
      };
    });
  }

  public getRawServerRow(id: string): McpServerRow | undefined {
    return db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id) as McpServerRow | undefined;
  }

  public upsertServer(body: McpServerWriteBody): McpServerOut {
    const id = body.id ?? crypto.randomUUID();
    const existing = this.getRawServerRow(id);

    const name = body.name ?? existing?.name ?? "";
    const type = body.type ?? (existing?.type as "stdio" | "http") ?? "stdio";
    const commandOrUrl = body.commandOrUrl ?? existing?.command_or_url ?? "";

    const collision = db.prepare("SELECT id FROM mcp_servers WHERE name = ? AND id != ?").get(name, id);
    if (collision) {
      throw new Error(`Server name "${name}" is already in use. Please choose a unique name.`);
    }

    let existingArgs: string[] = [];
    let existingEnv: Record<string, string> = {};
    let existingHeaders: Record<string, string> = {};
    if (existing) {
      try { existingArgs = JSON.parse(existing.args); } catch { }
      try { existingEnv = JSON.parse(existing.env); } catch { }
      try { existingHeaders = JSON.parse(existing.headers || "{}"); } catch { }
    }

    const nextArgs = body.args !== undefined ? body.args : existingArgs;

    let nextEnv: Record<string, string> = existingEnv;
    if (body.env !== undefined) {
      nextEnv = {};
      for (const [k, v] of Object.entries(body.env)) {
        if (v === MCP_SECRET_MASK && k in existingEnv) {
          nextEnv[k] = existingEnv[k];
        } else {
          nextEnv[k] = v;
        }
      }
    }

    let nextHeaders: Record<string, string> = existingHeaders;
    if (body.headers !== undefined) {
      nextHeaders = {};
      for (const [k, v] of Object.entries(body.headers)) {
        if (v === MCP_SECRET_MASK && k in existingHeaders) {
          nextHeaders[k] = existingHeaders[k];
        } else {
          nextHeaders[k] = v;
        }
      }
    }

    const argsJson = JSON.stringify(nextArgs);
    const envJson = JSON.stringify(nextEnv);
    const headersJson = JSON.stringify(nextHeaders);
    const isEnabled =
      body.isEnabled !== undefined
        ? body.isEnabled
        : existing
          ? existing.is_enabled === 1
          : true;
    const summary =
      body.summary !== undefined
        ? (body.summary ? body.summary.trim() : null)
        : (existing?.summary ?? null);
    const keywords =
      body.keywords !== undefined
        ? (body.keywords ? body.keywords.trim() : null)
        : (existing?.keywords ?? null);

    if (existing) {
      db.prepare(`
        UPDATE mcp_servers
        SET name = ?, type = ?, command_or_url = ?, args = ?, env = ?, headers = ?, is_enabled = ?, summary = ?, keywords = ?
        WHERE id = ?
      `).run(name, type, commandOrUrl, argsJson, envJson, headersJson, isEnabled ? 1 : 0, summary, keywords, id);
    } else {
      db.prepare(`
        INSERT INTO mcp_servers (id, name, type, command_or_url, args, env, headers, is_enabled, summary, keywords)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, name, type, commandOrUrl, argsJson, envJson, headersJson, isEnabled ? 1 : 0, summary, keywords);
    }

    // Stop client and reset crash counter when config or enabled state changes
    this.stopServer(id);
    return this.getAllServers().find((s) => s.id === id)!;
  }

  public deleteServer(id: string): boolean {
    this.stopServer(id);
    const res = db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(id);
    return res.changes > 0;
  }

  public async getClient(id: string, allowDisabled = false): Promise<Client | null> {
    const active = this.clients.get(id);
    if (active && active.status === "connected") {
      return active.client;
    }

    const row = this.getRawServerRow(id);
    if (!row || (!allowDisabled && row.is_enabled !== 1)) return null;

    return this.connectServer(row);
  }

  private attachConnectionLifecycleHandlers(serverId: string, serverName: string, client: Client, transport: any): void {
    const handleDisconnect = () => {
      const current = this.clients.get(serverId);
      if (!current || current.client !== client) return;
      this.clients.delete(serverId);
    };

    const handleError = (err: unknown) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`[McpManager] Transport error for ${serverName}:`, errMsg);
      const current = this.clients.get(serverId);
      if (!current || current.client !== client) return;
      this.clients.set(serverId, {
        client: null as any,
        transport: null,
        status: "error",
        error: errMsg,
      });
      try {
        if (transport?.close) {
          Promise.resolve(transport.close()).catch(() => {});
        }
      } catch { }
    };

    client.onclose = () => handleDisconnect();
    client.onerror = (err) => handleError(err);

    if (transport && typeof transport === "object") {
      const prevClose = typeof transport.onclose === "function" ? transport.onclose.bind(transport) : null;
      const prevError = typeof transport.onerror === "function" ? transport.onerror.bind(transport) : null;
      transport.onclose = () => {
        try { prevClose?.(); } catch { }
        handleDisconnect();
      };
      transport.onerror = (err: unknown) => {
        try { prevError?.(err); } catch { }
        handleError(err);
      };
    }
  }

  public async connectServer(row: McpServerRow): Promise<Client | null> {
    const inFlight = this.connectingPromises.get(row.id);
    if (inFlight) {
      return inFlight;
    }

    let connectPromise: Promise<Client | null>;
    connectPromise = (async () => {
      const crashes = this.crashCounts.get(row.id) ?? 0;
      if (crashes >= 3) {
        console.error(`[McpManager] Server ${row.name} (${row.id}) exceeded max crash retry limit (3).`);
        this.clients.set(row.id, {
          client: null as any,
          transport: null,
          status: "error",
          error: "Exceeded maximum retry attempts (3 restarts).",
        });
        return null;
      }

      this.clients.set(row.id, { client: null as any, transport: null, status: "connecting" });

      let args: string[] = [];
      let env: Record<string, string> = {};
      let headers: Record<string, string> = {};
      try { args = JSON.parse(row.args); } catch { }
      try { env = JSON.parse(row.env); } catch { }
      try { headers = JSON.parse(row.headers || "{}"); } catch { }

      const isSuperseded = () => this.connectingPromises.get(row.id) !== connectPromise;

      if (row.type === "stdio") {
        let transport: StdioClientTransport | null = null;
        try {
          const cleanProcessEnv: Record<string, string> = {};
          for (const [k, v] of Object.entries(process.env)) {
            if (k === "BLOMBRAIN_LAUNCH_SECRET") continue;
            if (v !== undefined) cleanProcessEnv[k] = v;
          }
          const client = new Client({ name: "blombrain-backend", version: "0.1.0" }, { capabilities: {} });
          transport = new StdioClientTransport({
            command: row.command_or_url,
            args,
            env: { ...cleanProcessEnv, ...env },
          });
          await client.connect(transport);
          if (isSuperseded()) {
            try { await transport.close(); } catch { }
            return null;
          }
          this.attachConnectionLifecycleHandlers(row.id, row.name, client, transport);
          this.clients.set(row.id, { client, transport, status: "connected" });
          this.crashCounts.set(row.id, 0);
          return client;
        } catch (err: any) {
          try { await transport?.close(); } catch { }
          if (isSuperseded()) return null;
          console.error(`[McpManager] Failed to connect stdio server ${row.name}:`, err);
          this.crashCounts.set(row.id, crashes + 1);
          this.clients.set(row.id, {
            client: null as any,
            transport: null,
            status: "error",
            error: err?.message || String(err),
          });
          return null;
        }
      }

      // HTTP server: validate URL before connecting so invalid URLs never stick in "connecting"
      let serverUrl: URL;
      try {
        serverUrl = new URL(row.command_or_url);
      } catch (urlErr: any) {
        if (isSuperseded()) return null;
        const errMsg = urlErr?.message || String(urlErr);
        console.error(`[McpManager] Invalid URL for HTTP server ${row.name}:`, errMsg);
        this.crashCounts.set(row.id, crashes + 1);
        this.clients.set(row.id, {
          client: null as any,
          transport: null,
          status: "error",
          error: `Invalid server URL: ${errMsg}`,
        });
        return null;
      }

      const requestInit: RequestInit = Object.keys(headers).length > 0 ? { headers } : {};

      // --- Attempt 1: StreamableHTTPClientTransport (used by Firecrawl, most modern servers) ---
      let streamTransport: StreamableHTTPClientTransport | null = null;
      try {
        const client = new Client({ name: "blombrain-backend", version: "0.1.0" }, { capabilities: {} });
        streamTransport = new StreamableHTTPClientTransport(serverUrl, {
          requestInit,
        });
        await client.connect(streamTransport);
        if (isSuperseded()) {
          try { await streamTransport.close(); } catch { }
          return null;
        }
        this.attachConnectionLifecycleHandlers(row.id, row.name, client, streamTransport);
        this.clients.set(row.id, { client, transport: streamTransport, status: "connected" });
        this.crashCounts.set(row.id, 0);
        console.log(`[McpManager] Connected to ${row.name} via Streamable HTTP`);
        return client;
      } catch (streamErr: any) {
        try { await streamTransport?.close(); } catch { }
        if (isSuperseded()) return null;
        console.warn(`[McpManager] Streamable HTTP failed for ${row.name}, trying SSE fallback:`, streamErr?.message || streamErr);
      }

      // --- Attempt 2: SSEClientTransport (legacy, for servers that only support SSE) ---
      let sseTransport: SSEClientTransport | null = null;
      try {
        const client = new Client({ name: "blombrain-backend", version: "0.1.0" }, { capabilities: {} });
        sseTransport = new SSEClientTransport(serverUrl, {
          requestInit,
        });
        await client.connect(sseTransport);
        if (isSuperseded()) {
          try { await sseTransport.close(); } catch { }
          return null;
        }
        this.attachConnectionLifecycleHandlers(row.id, row.name, client, sseTransport);
        this.clients.set(row.id, { client, transport: sseTransport, status: "connected" });
        this.crashCounts.set(row.id, 0);
        console.log(`[McpManager] Connected to ${row.name} via SSE (legacy)`);
        return client;
      } catch (sseErr: any) {
        try { await sseTransport?.close(); } catch { }
        if (isSuperseded()) return null;
        const errMsg = sseErr?.message || String(sseErr);
        console.error(`[McpManager] Both Streamable HTTP and SSE failed for ${row.name}:`, errMsg);
        this.crashCounts.set(row.id, crashes + 1);
        this.clients.set(row.id, {
          client: null as any,
          transport: null,
          status: "error",
          error: errMsg,
        });
        return null;
      }
    })().finally(() => {
      if (this.connectingPromises.get(row.id) === connectPromise) {
        this.connectingPromises.delete(row.id);
      }
    });

    this.connectingPromises.set(row.id, connectPromise);
    return connectPromise;
  }

  public stopServer(id: string) {
    this.connectingPromises.delete(id);
    const active = this.clients.get(id);
    if (active) {
      this.clients.delete(id);
      try {
        if (active.transport?.close) active.transport.close();
      } catch { }
    }
    this.crashCounts.delete(id);
    // Config changed or server stopped -- cached tool schemas may now be stale.
    this.toolsCache.delete(id);
  }

  public stopAllServers() {
    for (const id of Array.from(this.clients.keys())) {
      this.stopServer(id);
    }
  }

  public async reconnectServer(id: string): Promise<McpServerOut | null> {
    this.stopServer(id);
    const row = this.getRawServerRow(id);
    if (!row) return null;
    if (row.is_enabled === 1) {
      await this.connectServer(row);
    }
    return this.getAllServers().find((s) => s.id === id) ?? null;
  }

  private mapToolDefinition(
    serverMeta: Pick<McpServerOut, "id" | "name" | "summary" | "keywords">,
    t: { name: string; description?: string; inputSchema: unknown; annotations?: McpToolAnnotations }
  ): McpToolDefinition {
    return {
      serverId: serverMeta.id,
      serverName: serverMeta.name,
      serverSummary: serverMeta.summary ?? null,
      serverKeywords: serverMeta.keywords ?? null,
      name: `${serverMeta.name}__${t.name}`,
      description: t.description,
      inputSchema: t.inputSchema as Record<string, any>,
      ...(t.annotations ? { annotations: t.annotations } : {}),
    };
  }

  public async getAvailableTools(excludedIds: string[] = []): Promise<McpToolDefinition[]> {
    const servers = this.getAllServers(excludedIds).filter((s) => s.isEnabled);
    const tools: McpToolDefinition[] = [];

    for (const serverRow of servers) {
      const client = await this.getClient(serverRow.id);
      if (!client) continue;

      try {
        const res = await client.listTools();
        const serverTools: McpToolDefinition[] = res.tools.map((t) =>
          this.mapToolDefinition(serverRow, t)
        );
        this.toolsCache.set(serverRow.id, serverTools);
        tools.push(...serverTools);
      } catch (err) {
        console.error(`[McpManager] Failed to list tools for ${serverRow.name}:`, err);
        // Keep whatever we last cached rather than dropping it on a transient failure.
        const cached = this.toolsCache.get(serverRow.id);
        if (cached) tools.push(...cached);
      }
    }

    return tools;
  }

  /**
   * Lists tools for a specific set of MCP server IDs, optionally bypassing
   * global isEnabled and per-conversation exclusions (used for explicit / injections).
   */
  public async getToolsForServers(serverIds: string[], allowDisabled = false): Promise<McpToolDefinition[]> {
    const uniqueIds = Array.from(new Set(serverIds));
    const allServers = this.getAllServers([], { maskSecrets: true });
    const tools: McpToolDefinition[] = [];

    for (const id of uniqueIds) {
      const serverMeta = allServers.find((s) => s.id === id);
      if (!serverMeta) continue;
      if (!allowDisabled && !serverMeta.isEnabled) continue;

      const client = await this.getClient(id, allowDisabled);
      if (!client) {
        const cached = this.toolsCache.get(id);
        if (cached) tools.push(...cached);
        continue;
      }

      try {
        const res = await client.listTools();
        const serverTools: McpToolDefinition[] = res.tools.map((t) =>
          this.mapToolDefinition(serverMeta, t)
        );
        this.toolsCache.set(id, serverTools);
        tools.push(...serverTools);
      } catch (err) {
        console.error(`[McpManager] Failed to list tools for ${serverMeta.name}:`, err);
        const cached = this.toolsCache.get(id);
        if (cached) tools.push(...cached);
      }
    }

    return tools;
  }

  /**
   * Returns all known/cached MCP tools across configured servers without
   * spawning disconnected servers; populates any already-connected server cache if missing.
   */
  public async getKnownTools(): Promise<McpToolDefinition[]> {
    const allServers = this.getAllServers([], { maskSecrets: true });
    const tools: McpToolDefinition[] = [];

    for (const server of allServers) {
      let cached = this.toolsCache.get(server.id);
      const active = this.clients.get(server.id);
      if (!cached && active && active.status === "connected" && active.client) {
        try {
          const res = await active.client.listTools();
          cached = res.tools.map((t) => this.mapToolDefinition(server, t));
          this.toolsCache.set(server.id, cached);
        } catch {
          cached = undefined;
        }
      }
      if (cached) tools.push(...cached);
    }

    return tools;
  }

  // ---------------------------------------------------------------------
  // Async job detection & status/cancel tool resolution
  // ---------------------------------------------------------------------

  private tokenize(name: string): string[] {
    return name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  }

  /** Strips the `${serverName}__` prefix off a fully-qualified tool name. */
  private rawToolName(qualifiedName: string, serverName?: string): string {
    if (serverName) {
      const prefix = `${serverName}__`;
      if (qualifiedName.startsWith(prefix)) {
        return qualifiedName.slice(prefix.length);
      }
    }
    const idx = qualifiedName.indexOf("__");
    return idx === -1 ? qualifiedName : qualifiedName.slice(idx + 2);
  }

  private resolveServerAndToolName(
    toolNameWithPrefix: string,
    servers: McpServerOut[]
  ): { server: McpServerOut; actualToolName: string } | { error: string } {
    // 1. Check cached tool definitions first for an exact match
    for (const s of servers) {
      const cached = this.toolsCache.get(s.id);
      if (!cached) continue;
      const found = cached.find((t) => t.name === toolNameWithPrefix);
      if (found && toolNameWithPrefix.startsWith(`${s.name}__`) && toolNameWithPrefix.length > s.name.length + 2) {
        return {
          server: s,
          actualToolName: toolNameWithPrefix.slice(s.name.length + 2),
        };
      }
    }

    // 2. Match against known server name prefixes (longest first to handle __ in server names)
    const sortedByNameLen = [...servers].sort((a, b) => b.name.length - a.name.length);
    for (const s of sortedByNameLen) {
      const prefix = `${s.name}__`;
      if (toolNameWithPrefix.startsWith(prefix) && toolNameWithPrefix.length > prefix.length) {
        return {
          server: s,
          actualToolName: toolNameWithPrefix.slice(prefix.length),
        };
      }
    }

    const sepIdx = toolNameWithPrefix.indexOf("__");
    if (sepIdx === -1 || sepIdx === toolNameWithPrefix.length - 2) {
      return { error: `[mcp-server] Invalid tool name format: ${toolNameWithPrefix}` };
    }
    const guessedServer = toolNameWithPrefix.slice(0, sepIdx);
    return { error: `[mcp-server] Server "${guessedServer}" not found` };
  }

  /**
   * Heuristically detects whether a parsed tool result represents an async job
   * handle rather than a final result: an object carrying an id/job_id AND either
   * an explicit in-progress status or no result payload yet.
   */
  private isAsyncJobResult(parsed: any): { jobId: string; status?: string } | null {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

    const explicitJobId =
      (typeof parsed.job_id === "string" && parsed.job_id) ||
      (typeof parsed.jobId === "string" && parsed.jobId) ||
      null;
    const genericId = typeof parsed.id === "string" && parsed.id ? parsed.id : null;
    const jobId = explicitJobId || genericId;
    if (!jobId) return null;

    const status = typeof parsed.status === "string" ? parsed.status.toLowerCase() : undefined;
    const inProgressStatuses = new Set(["in_progress", "pending", "queued", "running", "processing", "started"]);
    const terminalStatuses = new Set(["completed", "complete", "success", "succeeded", "failed", "error", "cancelled", "canceled"]);

    // Explicit in-progress status -> definitely async.
    if (status && inProgressStatuses.has(status)) {
      return { jobId, status };
    }
    // Explicit terminal status -> NOT async, this is already the final result.
    if (status && terminalStatuses.has(status)) {
      return null;
    }
    // Without an explicit in-progress status, only treat `{ success: true, job_id/jobId: "..." }`
    // as an async job handle (never a generic `{ success: true, id: "..." }` which is standard for CRUD creates).
    if (parsed.success === true && explicitJobId) {
      const otherKeys = Object.keys(parsed).filter((k) => !["success", "job_id", "jobId", "status"].includes(k));
      if (otherKeys.length === 0) return { jobId: explicitJobId, status };
    }

    return null;
  }

  private findLinkedTool(serverId: string, mainToolRawName: string, keywords: string[]): McpToolDefinition | undefined {
    const candidates = this.toolsCache.get(serverId) || [];
    const mainTokens = new Set(this.tokenize(mainToolRawName));

    let best: { tool: McpToolDefinition; score: number } | undefined;
    for (const t of candidates) {
      const rawName = this.rawToolName(t.name, t.serverName);
      if (rawName === mainToolRawName) continue;

      const nameTokens = this.tokenize(rawName);
      const hasNameKeyword = keywords.some((kw) => nameTokens.includes(kw));
      if (!hasNameKeyword) continue;

      const overlap = nameTokens.filter((tok) => mainTokens.has(tok) && !keywords.includes(tok)).length;
      if (overlap < 1) continue;

      if (!best || overlap > best.score) {
        best = { tool: t, score: overlap };
      }
    }
    return best?.tool;
  }

  private findStatusTool(serverId: string, mainToolRawName: string): McpToolDefinition | undefined {
    return this.findLinkedTool(serverId, mainToolRawName, ["status", "check", "poll", "result"]);
  }

  private findCancelTool(serverId: string, mainToolRawName: string): McpToolDefinition | undefined {
    return this.findLinkedTool(serverId, mainToolRawName, ["cancel", "stop", "abort", "kill"]);
  }

  private async invokeRaw(
    client: Client,
    actualToolName: string,
    args: Record<string, any>,
    signal?: AbortSignal
  ): Promise<{ content: string; isError?: boolean }> {
    const res = (await client.callTool(
      { name: actualToolName, arguments: args },
      undefined,
      signal ? { signal } : undefined
    )) as any;
    let textResult = "";
    if (Array.isArray(res.content)) {
      textResult = res.content.map((c: any) => (c.type === "text" ? c.text : JSON.stringify(c))).join("\n");
    } else {
      textResult = JSON.stringify(res.content ?? res);
    }
    return { content: textResult, isError: res.isError };
  }

  public async callTool(
    toolNameWithPrefix: string,
    args: Record<string, any>,
    options: { signal?: AbortSignal; onProgress?: (event: any) => void } = {}
  ): Promise<{ content: string; isError?: boolean }> {
    const HARD_CAP_MS = 300_000; // 5 minutes, covers the initial call + all polling
    const startTime = Date.now();

    const servers = this.getAllServers();
    const resolved = this.resolveServerAndToolName(toolNameWithPrefix, servers);
    if ("error" in resolved) {
      return { content: resolved.error, isError: true };
    }

    const { server, actualToolName } = resolved;

    if (options.signal?.aborted) {
      return { content: `[mcp-server] Tool '${toolNameWithPrefix}' aborted by user`, isError: true };
    }

    const client = await this.getClient(server.id);
    if (!client) {
      return { content: `[mcp-server] Server "${server.name}" failed to connect`, isError: true };
    }

    const withHardCap = <T,>(p: Promise<T>): Promise<T> => {
      if (options.signal?.aborted) {
        return Promise.reject(new Error(`MCP tool '${toolNameWithPrefix}' aborted by user`));
      }
      const remaining = HARD_CAP_MS - (Date.now() - startTime);
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        let onAbort: (() => void) | null = null;
        const cleanup = () => {
          clearTimeout(timer);
          if (onAbort && options.signal) {
            options.signal.removeEventListener("abort", onAbort);
          }
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`MCP tool '${toolNameWithPrefix}' exceeded 5-minute hard cap`));
        }, Math.max(0, remaining));
        if (options.signal) {
          onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error(`MCP tool '${toolNameWithPrefix}' aborted by user`));
          };
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
        p.then(
          (v) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(v);
          },
          (e) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(e);
          }
        );
      });
    };

    let initial: { content: string; isError?: boolean };
    try {
      initial = await withHardCap(this.invokeRaw(client, actualToolName, args, options.signal));
    } catch (err: any) {
      console.error(`[McpManager] Error executing tool ${toolNameWithPrefix}:`, err);
      return { content: `[mcp-server] failed to respond: ${err?.message || String(err)}`, isError: true };
    }

    if (initial.isError) return initial;

    // Detect whether this looks like an async job handle rather than a final result.
    let parsedInitial: any;
    try { parsedInitial = JSON.parse(initial.content); } catch { parsedInitial = null; }
    const job = this.isAsyncJobResult(parsedInitial);
    if (!job) {
      // Not async -- this is already the final result.
      return initial;
    }

    const statusTool = this.findStatusTool(server.id, actualToolName);
    if (!statusTool) {
      // Looked like a job handle but we have no way to poll it -- return as-is
      // rather than silently hanging; the model can see the raw job handle.
      return initial;
    }
    const statusRawName = this.rawToolName(statusTool.name, statusTool.serverName);
    const cancelTool = this.findCancelTool(server.id, actualToolName);

    const fireCancel = () => {
      if (cancelTool) {
        const cancelRawName = this.rawToolName(cancelTool.name, cancelTool.serverName);
        // Fire-and-forget cancellation; don't let it block or throw.
        this.invokeRaw(client, cancelRawName, { id: job.jobId, job_id: job.jobId, jobId: job.jobId }).catch(() => { });
      }
    };

    let delayMs = 1500;
    const MAX_DELAY_MS = 15_000;
    const BACKOFF_FACTOR = 1.5;
    let attempts = 0;

    const inProgressStatuses = new Set(["in_progress", "pending", "queued", "running", "processing", "started"]);
    const failedStatuses = new Set(["failed", "error", "cancelled", "canceled"]);

    while (true) {
      if (options.signal?.aborted) {
        fireCancel();
        return { content: `[mcp-server] Job ${job.jobId} aborted by user`, isError: true };
      }

      if (Date.now() - startTime > HARD_CAP_MS) {
        return { content: `[mcp-server] Job ${job.jobId} polling exceeded 5-minute hard cap`, isError: true };
      }

      attempts++;
      options.onProgress?.({
        status: "polling",
        jobId: job.jobId,
        attempts,
        elapsedMs: Date.now() - startTime,
        message: `Polling job ${job.jobId} (attempt ${attempts})...`,
      });

      // Sleep with abort-awareness and explicit listener cleanup so we never leak abort listeners.
      if (!options.signal?.aborted) {
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            clearTimeout(t);
            resolve();
          };
          const t = setTimeout(() => {
            options.signal?.removeEventListener("abort", onAbort);
            resolve();
          }, delayMs);
          options.signal?.addEventListener("abort", onAbort, { once: true });
        });
      }

      if (options.signal?.aborted) {
        fireCancel();
        return { content: `[mcp-server] Job ${job.jobId} aborted by user`, isError: true };
      }

      delayMs = Math.min(delayMs * BACKOFF_FACTOR, MAX_DELAY_MS);

      let statusResult: { content: string; isError?: boolean };
      try {
        statusResult = await withHardCap(
          this.invokeRaw(client, statusRawName, { id: job.jobId, job_id: job.jobId, jobId: job.jobId }, options.signal)
        );
      } catch (err: any) {
        if (options.signal?.aborted) {
          fireCancel();
          return { content: `[mcp-server] Job ${job.jobId} aborted by user`, isError: true };
        }
        return { content: `[mcp-server] status check failed: ${err?.message || String(err)}`, isError: true };
      }

      if (statusResult.isError) return statusResult;

      let parsedStatus: any;
      try { parsedStatus = JSON.parse(statusResult.content); } catch { parsedStatus = null; }
      const statusVal = parsedStatus && typeof parsedStatus.status === "string" ? parsedStatus.status.toLowerCase() : undefined;

      if (statusVal && inProgressStatuses.has(statusVal)) {
        continue; // still running, keep polling
      }
      if (statusVal && failedStatuses.has(statusVal)) {
        return { content: statusResult.content, isError: true };
      }
      // Anything else (a recognized terminal status, or no status field at all
      // meaning the tool just returned real data) -- treat as done.
      return statusResult;
    }
  }
}

export const mcpManager = new McpManager();

import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { APP_VERSION } from "./version.js";

const VALID_LOG_LEVELS = new Set(["trace", "debug", "info", "warn", "error", "fatal", "silent"]);

interface BackendCliOptions {
  help: boolean;
  version: boolean;
  headless: boolean;
  web: boolean;
  host?: string;
  port?: number;
  dataDir?: string;
  logLevel?: string;
  noAutoBackends: boolean;
}

function formatBackendHelp(): string {
  return [
    `Blombrain Backend Server v${APP_VERSION}`,
    "",
    "Usage: blombrain-backend [OPTIONS]",
    "",
    "Options:",
    "  -h, --help                 Show this help message and exit",
    "  -V, --version              Show version information and exit",
    "      --headless             Serve browser-accessible web UI directly (temporary web access)",
    "      --web                  Temporarily enable web browser access for this session",
    "      --host <ADDRESS>       Bind address for web access (default: Settings value or 127.0.0.1)",
    "  -p, --port <PORT>          HTTP port for web access (default: Settings value or 4300)",
    "      --data-dir <PATH>      Override Blombrain data directory (DB, uploads, logs)",
    "      --log-level <LEVEL>    Log verbosity: trace, debug, info, warn, error, fatal, silent",
    "      --no-auto-backends     Skip auto-launching managed LLM backends on startup",
    "",
  ].join("\n");
}

function parseBackendCliArgs(argv: string[]): BackendCliOptions {
  const opts: BackendCliOptions = {
    help: false,
    version: false,
    headless: false,
    web: false,
    noAutoBackends: false,
  };

  const nextValue = (flag: string, inline: string | undefined, idx: number): { val: string; nextIdx: number } => {
    if (inline !== undefined) return { val: inline, nextIdx: idx };
    if (idx + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { val: argv[idx + 1], nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === "--") break;
    const eqIdx = raw.indexOf("=");
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const inline = eqIdx > 0 ? raw.slice(eqIdx + 1) : undefined;

    switch (flag) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-V":
      case "--version":
        opts.version = true;
        break;
      case "--headless":
        opts.headless = true;
        break;
      case "--web":
        opts.web = true;
        break;
      case "--no-auto-backends":
        opts.noAutoBackends = true;
        break;
      case "--host": {
        const res = nextValue(flag, inline, i);
        i = res.nextIdx;
        if (!res.val.trim()) throw new Error("Value for --host cannot be empty");
        opts.host = res.val.trim();
        break;
      }
      case "-p":
      case "--port": {
        const res = nextValue(flag, inline, i);
        i = res.nextIdx;
        const parsed = Number(res.val);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
          throw new Error(`Invalid port "${res.val}". Expected an integer between 1 and 65535.`);
        }
        opts.port = parsed;
        break;
      }
      case "--data-dir": {
        const res = nextValue(flag, inline, i);
        i = res.nextIdx;
        if (!res.val.trim()) throw new Error("Value for --data-dir cannot be empty");
        opts.dataDir = res.val.trim();
        break;
      }
      case "--log-level": {
        const res = nextValue(flag, inline, i);
        i = res.nextIdx;
        const level = res.val.trim().toLowerCase();
        if (!VALID_LOG_LEVELS.has(level)) {
          throw new Error(
            `Invalid log level "${res.val}". Expected one of: ${Array.from(VALID_LOG_LEVELS).join(", ")}.`,
          );
        }
        opts.logLevel = level;
        break;
      }
      default:
        throw new Error(`Unknown option: ${raw}`);
    }
  }

  return opts;
}

async function main() {
  let cli: BackendCliOptions;
  try {
    cli = parseBackendCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[blombrain] ${err instanceof Error ? err.message : String(err)}`);
    console.error("Run with --help for usage.");
    process.exit(2);
  }

  if (cli.help) {
    process.stdout.write(formatBackendHelp());
    process.exit(0);
  }
  if (cli.version) {
    process.stdout.write(`Blombrain ${APP_VERSION}\n`);
    process.exit(0);
  }

  if (cli.dataDir) {
    process.env.BLOMBRAIN_DATA_DIR = cli.dataDir;
  }

  const IS_HEADLESS = cli.headless || process.env.BLOMBRAIN_HEADLESS === "1";
  const IS_DESKTOP = !IS_HEADLESS && process.env.BLOMBRAIN_DESKTOP === "1";
  const NO_AUTO_BACKENDS = cli.noAutoBackends || process.env.BLOMBRAIN_NO_AUTO_BACKENDS === "1";
  const LOG_LEVEL = cli.logLevel ?? process.env.LOG_LEVEL ?? (IS_HEADLESS ? "warn" : "info");

  const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB ?? 100);
  const rawTrustProxy = process.env.TRUST_PROXY?.trim();
  const TRUST_PROXY: boolean | string = rawTrustProxy
    ? rawTrustProxy === "true" || rawTrustProxy === "1"
      ? true
      : rawTrustProxy === "false" || rawTrustProxy === "0"
        ? false
        : rawTrustProxy
    : false;

  // Dynamic imports so --help/--version exit fast and --data-dir takes effect before db.ts opens SQLite.
  const [
    { FRONTEND_DIST },
    { default: db },
    { createBlombrainApp, isLoopbackHost },
    { initModelSync, stopModelSync },
    { tryLoadSqliteVec },
    { mcpManager },
    { speechResourceManager },
    { backendProcessManager },
    { webServerManager },
    { terminalManager },
    { pruneOrphanedSandboxTmpDirs },
    { subagentManager },
    { abortAllActiveStreams },
  ] = await Promise.all([
    import("./paths.js"),
    import("./db.js"),
    import("./appFactory.js"),
    import("./services/modelSync.js"),
    import("./services/memory.js"),
    import("./services/mcp.js"),
    import("./services/speech.js"),
    import("./services/backendProcesses.js"),
    import("./services/webServer.js"),
    import("./services/terminalManager.js"),
    import("./services/sandbox/index.js"),
    import("./services/subagents/subagentManager.js"),
    import("./routes/chat.js"),
  ]);

  let host: string;
  let port: number;
  let dbWebEnabled = false;
  let hasPassword = false;

  if (IS_HEADLESS) {
    const settingsRow = db
      .prepare<[string], { web_enabled?: number; web_host?: string; web_port?: number; password_hash?: string | null }>(
        "SELECT web_enabled, web_host, web_port, password_hash FROM global_settings WHERE id = ?",
      )
      .get("default");

    dbWebEnabled = Boolean(settingsRow?.web_enabled);
    hasPassword = Boolean(settingsRow?.password_hash);
    host =
      cli.host ??
      process.env.BLOMBRAIN_WEB_HOST?.trim() ??
      process.env.HOST?.trim() ??
      settingsRow?.web_host?.trim() ??
      "127.0.0.1";
    const envWebPort = process.env.BLOMBRAIN_WEB_PORT ? Number(process.env.BLOMBRAIN_WEB_PORT) : undefined;
    const envPort = process.env.PORT ? Number(process.env.PORT) : undefined;
    port = cli.port ?? envWebPort ?? envPort ?? Number(settingsRow?.web_port) ?? 4300;
  } else {
    host = process.env.HOST ?? cli.host ?? "127.0.0.1";
    port = Number(process.env.PORT ?? (!IS_DESKTOP && cli.port ? cli.port : 4300));
  }

  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${port}`);
  }

  const LAUNCH_SECRET = IS_DESKTOP ? process.env.BLOMBRAIN_LAUNCH_SECRET || "" : "";
  const DESKTOP_COOKIE_TOKEN = LAUNCH_SECRET
    ? crypto.randomBytes(32).toString("hex")
    : "";

  const app = await createBlombrainApp({
    port,
    host,
    isDesktopInternal: IS_DESKTOP,
    launchSecret: LAUNCH_SECRET || undefined,
    desktopCookieToken: DESKTOP_COOKIE_TOKEN || undefined,
    corsOriginEnv: process.env.CORS_ORIGIN,
    maxUploadMb: MAX_UPLOAD_MB,
    logLevel: LOG_LEVEL,
    trustProxy: TRUST_PROXY,
  });

  await tryLoadSqliteVec();
  initModelSync();
  pruneOrphanedSandboxTmpDirs();
  subagentManager.markInterruptedRunsOnStartup();

  if (existsSync(FRONTEND_DIST)) {
    app.log.info(`Serving built frontend from ${FRONTEND_DIST}`);
  } else {
    app.log.info(
      "No built frontend found; run the Vite dev server separately (npm run dev in frontend/).",
    );
  }

  let isShuttingDown = false;
  const gracefulShutdown = async (reason: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    app.log.info(`Shutting down Blombrain backend (${reason})...`);

    const forceTimer = setTimeout(() => {
      process.exit(0);
    }, 6000);
    forceTimer.unref();

    try { abortAllActiveStreams(); } catch { }
    try { subagentManager.stopAll(); } catch { }
    try { stopModelSync(); } catch { }
    try { mcpManager.stopAllServers(); } catch { }
    try { terminalManager.killAllSessions(); } catch { }
    try { await speechResourceManager.eject("all"); } catch { }
    try { await backendProcessManager.stopAll(3500); } catch { }
    try { await webServerManager.stop(); } catch { }
    try { await app.close(); } catch { }

    try {
      db.pragma("wal_checkpoint(TRUNCATE)");
      db.close();
    } catch { }

    process.exit(0);
  };

  process.on("SIGTERM", () => { void gracefulShutdown("SIGTERM"); });
  process.on("SIGINT", () => { void gracefulShutdown("SIGINT"); });

  if (process.env.BLOMBRAIN_PARENT_WATCH === "1") {
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      if (chunk.includes("__BLOMBRAIN_SHUTDOWN__")) {
        void gracefulShutdown("parent shutdown command");
      }
    });
    process.stdin.on("end", () => {
      void gracefulShutdown("parent stdin closed");
    });
  }

  webServerManager.setPrimaryEndpoint(host, port, {
    corsOriginEnv: process.env.CORS_ORIGIN,
    maxUploadMb: MAX_UPLOAD_MB,
    logLevel: LOG_LEVEL,
    trustProxy: TRUST_PROXY,
  });

  await app.listen({ port, host });
  process.stdout.write(`BLOMBRAIN_READY port=${port} host=${host}\n`);

  if (IS_HEADLESS) {
    webServerManager.setHeadlessEndpoint(host, port);
    const status = webServerManager.getStatus();
    process.stdout.write("\nBlombrain headless server is running (Ctrl+C to stop):\n");
    for (let idx = 0; idx < status.urls.length; idx++) {
      const label = idx === 0 ? "  Local:  " : "  Network:";
      process.stdout.write(`${label} ${status.urls[idx]}\n`);
    }
    if (!dbWebEnabled) {
      process.stdout.write(
        "  Note:    Browser access is temporarily enabled for this headless session (saved setting unchanged).\n",
      );
    }
    if (!isLoopbackHost(host) && !hasPassword) {
      process.stderr.write(
        "  Warning: Listening on a non-loopback address without an Instance Password configured.\n",
      );
    }
    process.stdout.write("\n");
  } else {
    const tempWebEnabled = cli.web || process.env.BLOMBRAIN_WEB_TEMP_ENABLED === "1";
    const overrideHost = process.env.BLOMBRAIN_WEB_HOST?.trim() || (IS_DESKTOP ? cli.host : undefined);
    const overridePortRaw = process.env.BLOMBRAIN_WEB_PORT ? Number(process.env.BLOMBRAIN_WEB_PORT) : (IS_DESKTOP ? cli.port : undefined);
    const overridePort =
      overridePortRaw && Number.isFinite(overridePortRaw) && overridePortRaw >= 1 && overridePortRaw <= 65535
        ? overridePortRaw
        : undefined;

    if (tempWebEnabled || overrideHost || overridePort) {
      webServerManager.setSessionOverrides({
        ...(tempWebEnabled ? { enabled: true } : {}),
        ...(overrideHost ? { host: overrideHost } : {}),
        ...(overridePort ? { port: overridePort } : {}),
      });
    }

    webServerManager.applyFromDb().catch((err) => {
      console.error("[web-server] Failed to initialize web exposure listener:", err);
    });
  }

  if (NO_AUTO_BACKENDS) {
    app.log.info("[blombrain] Skipping automatic managed backend startup (--no-auto-backends).");
  } else {
    backendProcessManager.init().catch((err) => {
      console.error("[blombrain] backend process startup failed:", err);
    });
  }
}

main().catch((err) => {
  console.error("[blombrain] failed to start:", err);
  process.exit(1);
});

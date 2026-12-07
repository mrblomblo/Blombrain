use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};

const APP_IDENTIFIER: &str = "app.blombrain.desktop";
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

const VALID_LOG_LEVELS: &[&str] = &["trace", "debug", "info", "warn", "error", "fatal", "silent"];

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct CliOptions {
    pub show_help: bool,
    pub show_version: bool,
    pub headless: bool,
    pub web: bool,
    pub open_browser: bool,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub data_dir: Option<PathBuf>,
    pub log_level: Option<String>,
    pub no_auto_backends: bool,
}

pub fn format_help() -> String {
    format!(
        "\
Blombrain v{APP_VERSION} - Local-first LLM desktop & web workspace

Usage: blombrain [OPTIONS]

Options:
  -h, --help                 Show this help message and exit
  -V, --version              Show version information and exit
      --headless             Run without a desktop window, accessible only via web browser
                             (temporarily enables browser access for this session if disabled)
      --web                  Launch the desktop window and temporarily enable web browser access
      --host <ADDRESS>       Bind address for web browser access (default: Settings or 127.0.0.1)
  -p, --port <PORT>          HTTP port for web browser access (default: Settings or 4300)
      --open                 Open the web URL in your default browser once ready (--headless)
      --data-dir <PATH>      Use a custom data directory (database, uploads, artifacts, logs)
      --log-level <LEVEL>    Backend log level: trace, debug, info, warn, error, fatal, silent
      --no-auto-backends     Skip automatically starting managed LLM backends on startup

Examples:
  blombrain --headless
  blombrain --headless --host 0.0.0.0 --port 4300
  blombrain --headless --open
  blombrain --web --port 4305
  blombrain --data-dir /tmp/blombrain-test --no-auto-backends
"
    )
}

pub fn parse_cli_args<I, S>(args: I) -> Result<CliOptions, String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let items: Vec<String> = args.into_iter().map(|s| s.as_ref().to_string()).collect();
    let mut opts = CliOptions::default();

    let mut i = 0;
    while i < items.len() {
        let raw = &items[i];
        if raw == "--" {
            break;
        }
        // Ignore macOS LaunchServices process serial number flag if ever passed
        if raw.starts_with("-psn_") {
            i += 1;
            continue;
        }

        let (flag, inline_val) = match raw.find('=') {
            Some(eq) if eq > 0 => (&raw[..eq], Some(&raw[eq + 1..])),
            _ => (raw.as_str(), None),
        };

        let take_value = |flag_name: &str, inline: Option<&str>, idx: &mut usize| -> Result<String, String> {
            if let Some(v) = inline {
                return Ok(v.to_string());
            }
            if *idx + 1 >= items.len() {
                return Err(format!("Missing value for {flag_name}"));
            }
            *idx += 1;
            Ok(items[*idx].clone())
        };

        match flag {
            "-h" | "--help" => opts.show_help = true,
            "-V" | "--version" => opts.show_version = true,
            "--headless" => opts.headless = true,
            "--web" => opts.web = true,
            "--open" => opts.open_browser = true,
            "--no-auto-backends" => opts.no_auto_backends = true,
            "--host" => {
                let val = take_value(flag, inline_val, &mut i)?;
                let trimmed = val.trim();
                if trimmed.is_empty() {
                    return Err("Value for --host cannot be empty".to_string());
                }
                opts.host = Some(trimmed.to_string());
            }
            "-p" | "--port" => {
                let val = take_value(flag, inline_val, &mut i)?;
                let parsed = val
                    .trim()
                    .parse::<u16>()
                    .map_err(|_| format!("Invalid port \"{val}\". Expected an integer between 1 and 65535."))?;
                if parsed == 0 {
                    return Err("Invalid port \"0\". Expected an integer between 1 and 65535.".to_string());
                }
                opts.port = Some(parsed);
            }
            "--data-dir" => {
                let val = take_value(flag, inline_val, &mut i)?;
                let trimmed = val.trim();
                if trimmed.is_empty() {
                    return Err("Value for --data-dir cannot be empty".to_string());
                }
                opts.data_dir = Some(PathBuf::from(trimmed));
            }
            "--log-level" => {
                let val = take_value(flag, inline_val, &mut i)?;
                let lower = val.trim().to_ascii_lowercase();
                if !VALID_LOG_LEVELS.contains(&lower.as_str()) {
                    return Err(format!(
                        "Invalid log level \"{val}\". Expected one of: {}.",
                        VALID_LOG_LEVELS.join(", ")
                    ));
                }
                opts.log_level = Some(lower);
            }
            _ => {
                return Err(format!("Unknown option: {raw}"));
            }
        }

        i += 1;
    }

    Ok(opts)
}

fn resolve_default_app_data_dir() -> Result<PathBuf, String> {
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_absolute() {
            return Ok(PathBuf::from(trimmed).join(APP_IDENTIFIER));
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed)
                .join(".local")
                .join("share")
                .join(APP_IDENTIFIER));
        }
    }
    Err("Could not determine data directory (HOME is unset). Pass --data-dir <PATH>.".to_string())
}

fn find_sidecar_binary(exe_dir: &Path) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = vec![
        exe_dir.join("blombrain-backend"),
        exe_dir.join("blombrain-backend-x86_64-unknown-linux-gnu"),
        exe_dir.join("blombrain-backend-aarch64-unknown-linux-gnu"),
    ];
    if let Ok(appdir) = std::env::var("APPDIR") {
        candidates.push(PathBuf::from(&appdir).join("usr/bin/blombrain-backend"));
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("src-tauri/binaries/blombrain-backend-x86_64-unknown-linux-gnu"));
        candidates.push(cwd.join("src-tauri/binaries/blombrain-backend-aarch64-unknown-linux-gnu"));
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn find_packaged_resource(exe_dir: &Path, rel_candidates: &[&str]) -> Option<PathBuf> {
    let mut base_dirs: Vec<PathBuf> = vec![exe_dir.to_path_buf()];
    if let Some(parent) = exe_dir.parent() {
        base_dirs.push(parent.join("lib/Blombrain"));
        base_dirs.push(parent.join("lib/blombrain"));
        base_dirs.push(parent.to_path_buf());
    }
    if let Ok(appdir) = std::env::var("APPDIR") {
        base_dirs.push(PathBuf::from(&appdir).join("usr/lib/Blombrain"));
        base_dirs.push(PathBuf::from(&appdir).join("usr/lib/blombrain"));
    }
    if let Ok(cwd) = std::env::current_dir() {
        base_dirs.push(cwd.join("src-tauri"));
    }

    for base in base_dirs {
        for rel in rel_candidates {
            let candidate = base.join(rel);
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    None
}

fn open_url_in_default_browser(url: &str) {
    #[cfg(target_os = "linux")]
    {
        let _ = Command::new("xdg-open")
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open")
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("cmd")
            .args(["/C", "start", "", url])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

#[cfg(unix)]
static HEADLESS_CHILD_PID: AtomicI32 = AtomicI32::new(0);

#[cfg(unix)]
extern "C" {
    fn signal(sig: i32, handler: extern "C" fn(i32)) -> usize;
    fn kill(pid: i32, sig: i32) -> i32;
    #[cfg(target_os = "linux")]
    fn prctl(option: i32, arg2: usize, arg3: usize, arg4: usize, arg5: usize) -> i32;
}

#[cfg(unix)]
extern "C" fn handle_headless_signal(_sig: i32) {
    let pid = HEADLESS_CHILD_PID.load(Ordering::SeqCst);
    if pid > 0 {
        // Forward SIGTERM (15) to backend child so Fastify/SQLite/managed LLM backends shut down gracefully.
        unsafe {
            let _ = kill(pid, 15);
        }
    }
}

#[cfg(unix)]
fn install_signal_forwarders() {
    unsafe {
        let _ = signal(2, handle_headless_signal); // SIGINT
        let _ = signal(15, handle_headless_signal); // SIGTERM
        // Inside an AppImage, the outer runtime wrapper may exit on SIGTERM without forwarding
        // it to usr/bin/blombrain; PR_SET_PDEATHSIG ensures the kernel delivers SIGTERM cleanly.
        #[cfg(target_os = "linux")]
        if std::env::var_os("APPDIR").is_some() {
            const PR_SET_PDEATHSIG: i32 = 1;
            let _ = prctl(PR_SET_PDEATHSIG, 15, 0, 0, 0);
        }
    }
}

fn parse_ready_browser_url(line: &str) -> Option<String> {
    if !line.contains("BLOMBRAIN_READY") {
        return None;
    }
    let mut port: Option<&str> = None;
    let mut host: Option<&str> = None;
    for part in line.split_whitespace() {
        if let Some(p) = part.strip_prefix("port=") {
            port = Some(p);
        } else if let Some(h) = part.strip_prefix("host=") {
            host = Some(h);
        }
    }
    let p = port?;
    let h = match host {
        Some("0.0.0.0") | Some("::") | None => "127.0.0.1",
        Some(other) => other,
    };
    let formatted_host = if h.contains(':') && !h.starts_with('[') {
        format!("[{h}]")
    } else {
        h.to_string()
    };
    Some(format!("http://{formatted_host}:{p}"))
}

pub fn run_headless_mode(cli: &CliOptions, resolved_path: &str) -> i32 {
    let app_data_dir = match &cli.data_dir {
        Some(p) => p.clone(),
        None => match resolve_default_app_data_dir() {
            Ok(p) => p,
            Err(e) => {
                eprintln!("[blombrain] {e}");
                return 1;
            }
        },
    };

    if let Err(e) = fs::create_dir_all(&app_data_dir) {
        eprintln!(
            "[blombrain] Failed to create data directory {}: {e}",
            app_data_dir.display()
        );
        return 1;
    }

    let exe_path = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[blombrain] Failed to locate executable path: {e}");
            return 1;
        }
    };
    let exe_dir = exe_path.parent().unwrap_or_else(|| Path::new("."));

    let Some(sidecar_bin) = find_sidecar_binary(exe_dir) else {
        eprintln!(
            "[blombrain] Could not locate bundled blombrain-backend binary next to {}.",
            exe_path.display()
        );
        return 1;
    };

    let Some(frontend_dist) =
        find_packaged_resource(exe_dir, &["resources/frontend", "frontend"])
    else {
        eprintln!("[blombrain] Could not locate bundled frontend assets for headless mode.");
        return 1;
    };

    let Some(sqlite_binding) = find_packaged_resource(
        exe_dir,
        &["resources/native/better_sqlite3.node", "native/better_sqlite3.node"],
    ) else {
        eprintln!("[blombrain] Could not locate better_sqlite3.node for headless mode.");
        return 1;
    };

    let mut cmd = Command::new(&sidecar_bin);
    cmd.env("BLOMBRAIN_HEADLESS", "1")
        .env("BLOMBRAIN_DESKTOP", "0")
        .env("BLOMBRAIN_DATA_DIR", &app_data_dir)
        .env("BLOMBRAIN_SQLITE_BINDING", &sqlite_binding)
        .env("FRONTEND_DIST", &frontend_dist)
        .env("BLOMBRAIN_PARENT_WATCH", "1")
        .env("PATH", resolved_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());

    if let Some(ref host) = cli.host {
        cmd.env("BLOMBRAIN_WEB_HOST", host);
    }
    if let Some(port) = cli.port {
        cmd.env("BLOMBRAIN_WEB_PORT", port.to_string());
    }
    if let Some(ref level) = cli.log_level {
        cmd.env("LOG_LEVEL", level);
    }
    if cli.no_auto_backends {
        cmd.env("BLOMBRAIN_NO_AUTO_BACKENDS", "1");
    }

    if cli.data_dir.is_none() {
        let legacy_migrate_dir = std::env::current_dir()
            .ok()
            .map(|cwd| cwd.join("backend").join("data"))
            .filter(|p| p.join("blombrain.db").exists())
            .or_else(|| {
                option_env!("BLOMBRAIN_DEFAULT_MIGRATE_DIR")
                    .map(PathBuf::from)
                    .filter(|p| p.join("blombrain.db").exists())
            });
        if let Some(ref legacy_dir) = legacy_migrate_dir {
            cmd.env("BLOMBRAIN_MIGRATE_FROM", legacy_dir);
        }
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!(
                "[blombrain] Failed to start headless backend ({}): {e}",
                sidecar_bin.display()
            );
            return 1;
        }
    };

    // Keep stdin open until this parent exits so BLOMBRAIN_PARENT_WATCH detects unexpected parent exit.
    let _child_stdin = child.stdin.take();

    #[cfg(unix)]
    {
        HEADLESS_CHILD_PID.store(child.id() as i32, Ordering::SeqCst);
        install_signal_forwarders();
    }

    let open_browser = cli.open_browser;
    let stdout_handle = child.stdout.take().map(|out| {
        std::thread::spawn(move || {
            let reader = BufReader::new(out);
            let mut opened = false;
            let mut stdout_out = std::io::stdout();
            for line_res in reader.lines() {
                let Ok(line) = line_res else { break };
                if open_browser && !opened {
                    if let Some(url) = parse_ready_browser_url(&line) {
                        opened = true;
                        open_url_in_default_browser(&url);
                    }
                }
                if !line.starts_with("BLOMBRAIN_READY") {
                    let _ = writeln!(stdout_out, "{line}");
                    let _ = stdout_out.flush();
                }
            }
        })
    });

    let exit_code = match child.wait() {
        Ok(status) => status.code().unwrap_or(0),
        Err(e) => {
            eprintln!("[blombrain] Error waiting for headless backend: {e}");
            1
        }
    };

    #[cfg(unix)]
    HEADLESS_CHILD_PID.store(0, Ordering::SeqCst);

    if let Some(h) = stdout_handle {
        let _ = h.join();
    }

    exit_code
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_help_and_version_flags() {
        assert!(parse_cli_args(["-h"]).unwrap().show_help);
        assert!(parse_cli_args(["--help"]).unwrap().show_help);
        assert!(parse_cli_args(["-V"]).unwrap().show_version);
        assert!(parse_cli_args(["--version"]).unwrap().show_version);
    }

    #[test]
    fn parses_headless_and_override_options() {
        let opts = parse_cli_args([
            "--headless",
            "--host",
            "0.0.0.0",
            "-p",
            "4555",
            "--open",
            "--data-dir=/tmp/bb-data",
            "--log-level=DEBUG",
            "--no-auto-backends",
        ])
        .unwrap();

        assert!(opts.headless);
        assert!(opts.open_browser);
        assert!(opts.no_auto_backends);
        assert_eq!(opts.host.as_deref(), Some("0.0.0.0"));
        assert_eq!(opts.port, Some(4555));
        assert_eq!(opts.data_dir, Some(PathBuf::from("/tmp/bb-data")));
        assert_eq!(opts.log_level.as_deref(), Some("debug"));
    }

    #[test]
    fn rejects_invalid_port_log_level_and_unknown_flags() {
        assert!(parse_cli_args(["--port", "0"]).is_err());
        assert!(parse_cli_args(["--port", "70000"]).is_err());
        assert!(parse_cli_args(["--port", "abc"]).is_err());
        assert!(parse_cli_args(["--log-level", "verbose"]).is_err());
        assert!(parse_cli_args(["--unknown-flag"]).is_err());
    }

    #[test]
    fn extracts_browser_url_from_ready_line() {
        assert_eq!(
            parse_ready_browser_url("BLOMBRAIN_READY port=4300 host=127.0.0.1"),
            Some("http://127.0.0.1:4300".to_string())
        );
        assert_eq!(
            parse_ready_browser_url("BLOMBRAIN_READY port=4500 host=0.0.0.0"),
            Some("http://127.0.0.1:4500".to_string())
        );
        assert_eq!(
            parse_ready_browser_url("BLOMBRAIN_READY port=4300 host=::1"),
            Some("http://[::1]:4300".to_string())
        );
    }
}

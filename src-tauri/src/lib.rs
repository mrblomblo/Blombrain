mod cli;

use std::collections::{HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

const PREFERRED_PORT: u16 = 47300;
const MAX_RECENT_LOGS: usize = 80;

struct SidecarState {
    child: Mutex<Option<CommandChild>>,
    shutting_down: AtomicBool,
}

struct DroppedFilesState {
    allowed: Mutex<HashSet<PathBuf>>,
}

#[cfg(target_os = "linux")]
struct ActiveAudioRecording {
    child: std::process::Child,
    path: PathBuf,
}

#[derive(Default)]
struct AudioRecorderState {
    #[cfg(target_os = "linux")]
    active: Mutex<Option<ActiveAudioRecording>>,
    #[cfg(target_os = "linux")]
    recordings_dir: Mutex<Option<PathBuf>>,
}

#[cfg(target_os = "linux")]
fn select_audio_recording_dir(
    configured: Option<&Path>,
    fallback_base: Option<&Path>,
) -> Result<PathBuf, String> {
    if let Some(dir) = configured {
        return Ok(dir.to_path_buf());
    }
    fallback_base
        .map(|base| base.join("recordings"))
        .ok_or_else(|| {
            "Could not resolve private application directory for audio recording".to_string()
        })
}

#[cfg(target_os = "linux")]
fn ensure_private_recording_dir(dir: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to use symlinked audio recording directory: {}",
                dir.display()
            ));
        }
        if !meta.is_dir() {
            return Err(format!(
                "Audio recording path exists and is not a directory: {}",
                dir.display()
            ));
        }
    }
    fs::create_dir_all(dir)
        .map_err(|e| format!("Failed to create private audio recording directory: {e}"))?;
    let meta = fs::symlink_metadata(dir)
        .map_err(|e| format!("Failed to inspect audio recording directory: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!(
            "Audio recording directory is invalid or symlinked: {}",
            dir.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Failed to secure audio recording directory permissions: {e}"))?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn create_private_recording_file(dir: &Path, filename: &str) -> Result<PathBuf, String> {
    let wav_path = dir.join(filename);
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(&wav_path)
        .map_err(|e| format!("Failed to create private audio recording file: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&wav_path, fs::Permissions::from_mode(0o600)).map_err(|e| {
            let _ = fs::remove_file(&wav_path);
            format!("Failed to secure audio recording file permissions: {e}")
        })?;
    }
    Ok(wav_path)
}

#[cfg(target_os = "linux")]
fn stop_active_recording_process(rec: &mut ActiveAudioRecording) {
    if let Ok(Some(_)) = rec.child.try_wait() {
        return;
    }
    let pid = rec.child.id();
    let _ = Command::new("kill")
        .args(["-INT", &pid.to_string()])
        .status();
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = rec.child.try_wait() {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let _ = rec.child.kill();
    let _ = rec.child.wait();
}

#[cfg(target_os = "linux")]
#[tauri::command]
async fn start_audio_recording(
    app: AppHandle,
    state: tauri::State<'_, AudioRecorderState>,
) -> Result<(), String> {
    let prev_rec = state
        .active
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    let configured_dir = state
        .recordings_dir
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    let fallback_base = app
        .path()
        .app_cache_dir()
        .or_else(|_| app.path().app_data_dir())
        .ok();

    let rec_dir = select_audio_recording_dir(configured_dir.as_deref(), fallback_base.as_deref())?;

    let new_rec = tauri::async_runtime::spawn_blocking(move || -> Result<ActiveAudioRecording, String> {
        if let Some(mut prev) = prev_rec {
            stop_active_recording_process(&mut prev);
            let _ = fs::remove_file(&prev.path);
        }

        ensure_private_recording_dir(&rec_dir)?;
        let wav_name = format!("blombrain-rec-{}.wav", &generate_launch_secret()[..16]);
        let wav_path = create_private_recording_file(&rec_dir, &wav_name)?;
        let path_str = wav_path.to_string_lossy().into_owned();

        let spawn_res = Command::new("pw-record")
            .args(["--format=s16", "--rate=16000", "--channels=1", &path_str])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .or_else(|_| {
                Command::new("arecord")
                    .args(["-q", "-f", "S16_LE", "-r", "16000", "-c", "1", "-t", "wav", &path_str])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn()
            });

        match spawn_res {
            Ok(child) => Ok(ActiveAudioRecording {
                child,
                path: wav_path,
            }),
            Err(e) => {
                let _ = fs::remove_file(&wav_path);
                Err(format!(
                    "Could not start native audio recorder (pw-record / arecord): {e}"
                ))
            }
        }
    })
    .await
    .map_err(|e| format!("Recording startup task failed: {e}"))??;

    let displaced = state
        .active
        .lock()
        .map_err(|_| "Failed to lock audio recorder state".to_string())?
        .replace(new_rec);

    if let Some(mut prev) = displaced {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            stop_active_recording_process(&mut prev);
            let _ = fs::remove_file(&prev.path);
        })
        .await;
    }

    Ok(())
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
async fn start_audio_recording(
    _app: AppHandle,
    _state: tauri::State<'_, AudioRecorderState>,
) -> Result<(), String> {
    Err(
        "Native desktop audio recording is only supported on Linux; use browser microphone capture on this platform."
            .to_string(),
    )
}

#[cfg(target_os = "linux")]
#[tauri::command]
async fn stop_audio_recording(
    state: tauri::State<'_, AudioRecorderState>,
) -> Result<String, String> {
    let active = state
        .active
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());

    let Some(mut rec) = active else {
        return Err("No active audio recording".to_string());
    };

    tauri::async_runtime::spawn_blocking(move || {
        stop_active_recording_process(&mut rec);
        let bytes = fs::read(&rec.path)
            .map_err(|e| format!("Failed to read recorded audio: {e}"))?;
        let _ = fs::remove_file(&rec.path);
        if bytes.len() <= 44 {
            return Err("No audio was captured from the microphone.".to_string());
        }
        Ok(encode_base64(&bytes))
    })
    .await
    .map_err(|e| format!("Recording task failed: {e}"))?
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
async fn stop_audio_recording(
    _state: tauri::State<'_, AudioRecorderState>,
) -> Result<String, String> {
    Err("Native desktop audio recording is only supported on Linux.".to_string())
}

fn handle_drag_drop_event(app: &AppHandle, label: &str, drag_event: &tauri::DragDropEvent) {
    let Some(webview) = app.get_webview_window(label) else {
        return;
    };
    match drag_event {
        tauri::DragDropEvent::Enter { .. } => {
            let _ = webview.eval("window.__blombrainDragState && window.__blombrainDragState('enter');");
        }
        tauri::DragDropEvent::Leave => {
            let _ = webview.eval("window.__blombrainDragState && window.__blombrainDragState('leave');");
        }
        tauri::DragDropEvent::Drop { paths, .. } => {
            let path_strings: Vec<String> = paths
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            if let Some(state) = app.try_state::<DroppedFilesState>() {
                if let Ok(mut guard) = state.allowed.lock() {
                    for p in paths {
                        guard.insert(p.clone());
                    }
                }
            }
            if let Ok(json) = serde_json::to_string(&path_strings) {
                let script = format!(
                    "window.__blombrainDragState && window.__blombrainDragState('leave'); window.__blombrainDragDrop && window.__blombrainDragDrop({json});"
                );
                let _ = webview.eval(&script);
            }
        }
        _ => {}
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DroppedFileData {
    name: String,
    mime_type: String,
    base64: String,
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = chunk.get(1).copied().unwrap_or(0) as usize;
        let b2 = chunk.get(2).copied().unwrap_or(0) as usize;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[(triple >> 18) & 0x3f] as char);
        out.push(TABLE[(triple >> 12) & 0x3f] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(triple >> 6) & 0x3f] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[triple & 0x3f] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn guess_mime_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("txt") | Some("log") => "text/plain",
        Some("md") | Some("markdown") => "text/markdown",
        Some("json") => "application/json",
        Some("csv") => "text/csv",
        Some("html") | Some("htm") => "text/html",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("docx") => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
async fn read_dropped_files(
    state: tauri::State<'_, DroppedFilesState>,
    paths: Vec<String>,
) -> Result<Vec<DroppedFileData>, String> {
    const MAX_DROP_BYTES: u64 = 100 * 1024 * 1024;
    let mut verified: Vec<PathBuf> = Vec::new();
    if let Ok(mut guard) = state.allowed.lock() {
        for raw in paths {
            let p = PathBuf::from(&raw);
            if guard.remove(&p) {
                verified.push(p);
            }
        }
    }

    tauri::async_runtime::spawn_blocking(move || {
        let mut results = Vec::with_capacity(verified.len());
        for path in verified {
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if !meta.is_file() || meta.len() > MAX_DROP_BYTES {
                continue;
            }
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file")
                .to_string();
            results.push(DroppedFileData {
                name,
                mime_type: guess_mime_type(&path).to_string(),
                base64: encode_base64(&bytes),
            });
        }
        results
    })
    .await
    .map_err(|e| format!("Failed to read dropped files: {e}"))
}

fn generate_launch_secret() -> String {
    let mut bytes = [0u8; 32];
    if getrandom::fill(&mut bytes).is_err() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        for (i, b) in bytes.iter_mut().enumerate() {
            *b = ((now >> ((i % 16) * 4)) & 0xff) as u8;
        }
    }
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

fn can_bind_port(port: u16) -> Option<u16> {
    TcpListener::bind(("127.0.0.1", port))
        .ok()
        .and_then(|listener| listener.local_addr().ok())
        .map(|addr| addr.port())
}

fn pick_stable_port(app_data_dir: &Path) -> u16 {
    let port_file = app_data_dir.join("port");
    if let Ok(contents) = fs::read_to_string(&port_file) {
        if let Ok(saved) = contents.trim().parse::<u16>() {
            if saved >= 1024 && can_bind_port(saved).is_some() {
                return saved;
            }
        }
    }

    let chosen = can_bind_port(PREFERRED_PORT)
        .or_else(|| can_bind_port(0))
        .unwrap_or(PREFERRED_PORT);

    let _ = fs::write(&port_file, chosen.to_string());
    chosen
}

fn resolve_login_shell_path() -> String {
    let current = std::env::var("PATH").unwrap_or_default();
    let home = std::env::var("HOME").unwrap_or_default();

    let mut shell_path = String::new();
    if let Ok(shell) = std::env::var("SHELL") {
        if !shell.is_empty() {
            let is_fish = Path::new(&shell)
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n == "fish")
                .unwrap_or(false);
            let probe_cmd = if is_fish {
                "printf '__BLOMBRAIN_PATH_START__%s__BLOMBRAIN_PATH_END__' (string join ':' $PATH)"
            } else {
                "printf '__BLOMBRAIN_PATH_START__%s__BLOMBRAIN_PATH_END__' \"$PATH\""
            };

            if let Ok(mut child) = Command::new(&shell)
                .args(["-lc", probe_cmd])
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
            {
                let deadline = Instant::now() + Duration::from_millis(1500);
                loop {
                    if let Ok(Some(status)) = child.try_wait() {
                        if status.success() {
                            if let Some(mut out) = child.stdout.take() {
                                use std::io::Read as _;
                                let mut raw_out = String::new();
                                let _ = out.read_to_string(&mut raw_out);
                                if let Some(start) = raw_out.find("__BLOMBRAIN_PATH_START__") {
                                    let rest = &raw_out[start + "__BLOMBRAIN_PATH_START__".len()..];
                                    if let Some(end) = rest.find("__BLOMBRAIN_PATH_END__") {
                                        shell_path = rest[..end].to_string();
                                    }
                                }
                            }
                        }
                        break;
                    }
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
            }
        }
    }

    let mut merged: Vec<String> = Vec::new();
    let mut push_entries = |raw: &str| {
        for part in raw.split(':') {
            let trimmed = part.trim();
            if trimmed.is_empty()
                || !trimmed.starts_with('/')
                || trimmed.chars().any(|c| c.is_control())
            {
                continue;
            }
            if !merged.iter().any(|existing| existing == trimmed) {
                merged.push(trimmed.to_string());
            }
        }
    };

    push_entries(&shell_path);
    push_entries(&current);
    if !home.is_empty() {
        push_entries(&format!("{home}/.local/bin:{home}/.cargo/bin"));
    }
    push_entries("/usr/local/bin:/usr/bin:/bin");

    merged.join(":")
}

fn find_resource(resource_dir: &Path, candidates: &[&str]) -> Option<PathBuf> {
    let mut base_dirs: Vec<PathBuf> = vec![resource_dir.to_path_buf()];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent().and_then(|d| d.parent()) {
            base_dirs.push(parent.join("lib/Blombrain"));
            base_dirs.push(parent.join("lib/blombrain"));
        }
    }
    #[cfg(target_os = "linux")]
    {
        base_dirs.push(PathBuf::from("/usr/lib/Blombrain"));
        base_dirs.push(PathBuf::from("/usr/lib/blombrain"));
    }
    for base in base_dirs {
        for rel in candidates {
            let p = base.join(rel);
            if p.exists() {
                return Some(p);
            }
        }
    }
    None
}

fn push_log(log_ring: &Mutex<VecDeque<String>>, log_file: &Mutex<Option<fs::File>>, line: &str) {
    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
    if trimmed.is_empty() {
        return;
    }
    if let Ok(mut ring) = log_ring.lock() {
        if ring.len() >= MAX_RECENT_LOGS {
            ring.pop_front();
        }
        ring.push_back(trimmed.to_string());
    }
    if let Ok(mut guard) = log_file.lock() {
        if let Some(file) = guard.as_mut() {
            let _ = writeln!(file, "{trimmed}");
        }
    }
}

fn collect_logs(log_ring: &Mutex<VecDeque<String>>) -> String {
    log_ring
        .lock()
        .map(|ring| ring.iter().cloned().collect::<Vec<_>>().join("\n"))
        .unwrap_or_default()
}

fn check_health_tcp(port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(250),
    ) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let req = format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    use std::io::Read as _;
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let text = String::from_utf8_lossy(&buf[..n]);
            text.starts_with("HTTP/1.1 200") || text.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

fn shutdown_sidecar(app: &AppHandle) {
    let Some(state) = app.try_state::<SidecarState>() else {
        return;
    };
    if state.shutting_down.swap(true, Ordering::SeqCst) {
        return;
    }
    let child_opt = state.child.lock().ok().and_then(|mut g| g.take());
    let Some(mut child) = child_opt else {
        return;
    };

    // Signal graceful shutdown over stdin first, then SIGTERM as needed.
    let _ = child.write(b"__BLOMBRAIN_SHUTDOWN__\n");
    #[cfg(unix)]
    {
        let pid = child.pid();
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status();

        // Give Fastify/SQLite/MCP and any managed backend processes (llama-server, ollama, ...)
        // up to 8s to shut down before hard kill. The sidecar force-exits after 6s on its own.
        for _ in 0..80 {
            let alive = Command::new("kill")
                .args(["-0", &pid.to_string()])
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if !alive {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    #[cfg(not(unix))]
    {
        std::thread::sleep(Duration::from_millis(500));
    }

    let _ = child.kill();
}

fn show_splash_error(app: &AppHandle, title: &str, msg: &str, logs: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let t = serde_json::to_string(title).unwrap_or_else(|_| "\"Startup failed\"".to_string());
        let m = serde_json::to_string(msg).unwrap_or_else(|_| "\"\"".to_string());
        let l = serde_json::to_string(logs).unwrap_or_else(|_| "\"\"".to_string());
        let script = format!("window.__blombrainShowError && window.__blombrainShowError({t}, {m}, {l});");
        let _ = window.eval(&script);
    }
}

fn is_allowed_app_origin(url: &tauri::Url, allowed_port: u16, is_dev: bool) -> bool {
    let scheme = url.scheme();
    let host = url.host_str().unwrap_or("");
    let port = url.port_or_known_default();

    if scheme == "tauri" || (scheme == "http" && host == "tauri.localhost") {
        return true;
    }
    if url.as_str() == "about:srcdoc" || url.as_str() == "about:blank" {
        return true;
    }
    if scheme == "blob" || scheme == "data" {
        return true;
    }
    if scheme == "http" && (host == "127.0.0.1" || host == "localhost") {
        if port == Some(allowed_port) {
            return true;
        }
        if is_dev && port == Some(5173) {
            return true;
        }
    }
    false
}

fn decode_percent(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn sanitize_download_filename(name: &str) -> String {
    let leaf = Path::new(name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("download")
        .trim();
    if leaf.is_empty() || leaf == "." || leaf == ".." {
        "download".to_string()
    } else {
        leaf.replace(['/', '\\', '\0'], "_")
    }
}

fn unique_download_path(dir: &Path, filename: &str) -> PathBuf {
    let candidate = dir.join(filename);
    if !candidate.exists() {
        return candidate;
    }
    let path = Path::new(filename);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("download");
    let ext = path.extension().and_then(|e| e.to_str());
    for idx in 1..10000u32 {
        let numbered = match ext {
            Some(e) if !e.is_empty() => format!("{stem} ({idx}).{e}"),
            _ => format!("{stem} ({idx})"),
        };
        let next = dir.join(numbered);
        if !next.exists() {
            return next;
        }
    }
    candidate
}

#[tauri::command]
async fn save_download_bytes(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<bool, String> {
    let raw_name = request
        .headers()
        .get("x-filename")
        .and_then(|v| v.to_str().ok())
        .map(decode_percent)
        .unwrap_or_else(|| "download".to_string());
    let filename = sanitize_download_filename(&raw_name);

    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(data) => data.clone(),
        tauri::ipc::InvokeBody::Json(_) => return Err("Expected raw binary payload".to_string()),
    };

    let (tx, mut rx) = tauri::async_runtime::channel(1);
    app.dialog()
        .file()
        .set_file_name(&filename)
        .save_file(move |chosen| {
            let path = chosen.and_then(|fp| fp.into_path().ok());
            let _ = tx.try_send(path);
        });

    let Some(chosen_path) = rx.recv().await.flatten() else {
        return Ok(false);
    };

    tauri::async_runtime::spawn_blocking(move || fs::write(&chosen_path, &bytes))
        .await
        .map_err(|e| format!("Save task failed: {e}"))?
        .map_err(|e| format!("Failed to write file: {e}"))?;

    Ok(true)
}

fn validate_external_url(raw_url: &str) -> Result<tauri::Url, String> {
    let trimmed = raw_url.trim();
    let parsed = tauri::Url::parse(trimmed).map_err(|e| format!("Invalid external URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {
            if !parsed.has_host() {
                return Err("External URL must include a valid host".to_string());
            }
            Ok(parsed)
        }
        "mailto" => Ok(parsed),
        scheme => Err(format!(
            "Blocked external URL with disallowed scheme: {scheme}"
        )),
    }
}

#[tauri::command]
async fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = validate_external_url(&url)?;
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| format!("Failed to open external URL {}: {e}", parsed.as_str()))
}

#[tauri::command]
async fn pick_workspace_directory(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    app.dialog()
        .file()
        .pick_folder(move |chosen| {
            let path = chosen
                .and_then(|fp| fp.into_path().ok())
                .map(|p| p.to_string_lossy().into_owned());
            let _ = tx.try_send(path);
        });

    Ok(rx.recv().await.flatten())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let cli_opts = match cli::parse_cli_args(std::env::args().skip(1)) {
        Ok(opts) => opts,
        Err(err) => {
            eprintln!("Error: {err}");
            eprintln!("Run 'blombrain --help' for usage.");
            std::process::exit(2);
        }
    };

    if cli_opts.show_help {
        print!("{}", cli::format_help());
        std::process::exit(0);
    }

    if cli_opts.show_version {
        println!("Blombrain {}", env!("CARGO_PKG_VERSION"));
        std::process::exit(0);
    }

    if cli_opts.headless {
        let resolved_path = resolve_login_shell_path();
        let code = cli::run_headless_mode(&cli_opts, &resolved_path);
        std::process::exit(code);
    }

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .manage(DroppedFilesState {
            allowed: Mutex::new(HashSet::new()),
        })
        .manage(AudioRecorderState::default())
        // Default Tauri v2 WebviewWindow (WindowContent) dispatches DragDrop via WindowEvent.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(drag_event) = event {
                handle_drag_drop_event(window.app_handle(), window.label(), drag_event);
            }
        })
        .invoke_handler(tauri::generate_handler![
            save_download_bytes,
            read_dropped_files,
            start_audio_recording,
            stop_audio_recording,
            open_external_url,
            pick_workspace_directory
        ]);

    let app = builder
        .setup(move |app| {
            let is_dev = cfg!(debug_assertions) || std::env::var("BLOMBRAIN_DEV_EXTERNAL").is_ok();
            let app_data_dir = match &cli_opts.data_dir {
                Some(custom) => custom.clone(),
                None => app.path().app_data_dir()?,
            };
            fs::create_dir_all(&app_data_dir)?;
            #[cfg(target_os = "linux")]
            if let Some(rec_state) = app.try_state::<AudioRecorderState>() {
                if let Ok(mut guard) = rec_state.recordings_dir.lock() {
                    *guard = Some(app_data_dir.join("recordings"));
                }
            }

            let port = if is_dev {
                4300
            } else {
                pick_stable_port(&app_data_dir)
            };

            let app_for_nav = app.handle().clone();
            let main_url = if is_dev {
                WebviewUrl::External("http://localhost:5173".parse()?)
            } else {
                WebviewUrl::App("index.html".into())
            };

            let app_for_dl = app.handle().clone();
            let window = WebviewWindowBuilder::new(app, "main", main_url)
                .title("Blombrain")
                .inner_size(1280.0, 840.0)
                .min_inner_size(720.0, 540.0)
                .resizable(true)
                .decorations(false)
                .transparent(true)
                .on_permission_request(|_webview, kind| match kind {
                    tauri::webview::PermissionKind::Microphone => {
                        tauri::webview::PermissionResponse::Allow
                    }
                    _ => tauri::webview::PermissionResponse::Default,
                })
                .on_navigation(move |url| {
                    if is_allowed_app_origin(url, port, is_dev) {
                        return true;
                    }
                    let scheme = url.scheme();
                    if scheme == "http" || scheme == "https" || scheme == "mailto" {
                        let _ = app_for_nav.opener().open_url(url.as_str(), None::<&str>);
                    }
                    false
                })
                .on_download(move |_webview, event| {
                    // Never block inside on_download on WebKitGTK; doing a synchronous dialog here deadlocks GTK.
                    if let tauri::webview::DownloadEvent::Requested { url: _, destination } = event {
                        if let Ok(download_dir) = app_for_dl.path().download_dir() {
                            let suggested = destination
                                .file_name()
                                .and_then(|n| n.to_str())
                                .map(sanitize_download_filename)
                                .unwrap_or_else(|| "download".to_string());
                            let _ = fs::create_dir_all(&download_dir);
                            *destination = unique_download_path(&download_dir, &suggested);
                        }
                    }
                    true
                })
                .build()?;

            #[cfg(target_os = "linux")]
            {
                let _ = window.with_webview(|platform_webview| {
                    use webkit2gtk::{SettingsExt, WebViewExt};
                    let webview = platform_webview.inner();
                    if let Some(settings) = WebViewExt::settings(&webview) {
                        settings.set_enable_media(true);
                        settings.set_enable_media_stream(true);
                        settings.set_enable_webrtc(true);
                        settings.set_media_playback_requires_user_gesture(false);
                    }
                });
            }

            if is_dev {
                return Ok(());
            }

            let log_dir = app.path().app_log_dir().unwrap_or_else(|_| app_data_dir.join("logs"));
            let _ = fs::create_dir_all(&log_dir);
            let log_path = log_dir.join("backend.log");
            let file_handle = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&log_path)
                .ok();

            let log_ring = Arc::new(Mutex::new(VecDeque::with_capacity(MAX_RECENT_LOGS)));
            let log_file = Arc::new(Mutex::new(file_handle));

            let resource_dir = app.path().resource_dir()?;
            let Some(frontend_dist) = find_resource(
                &resource_dir,
                &["resources/frontend", "frontend"],
            ) else {
                show_splash_error(
                    app.handle(),
                    "Missing packaged UI assets",
                    &format!("Could not locate bundled frontend assets inside {}", resource_dir.display()),
                    "",
                );
                return Ok(());
            };

            let Some(sqlite_binding) = find_resource(
                &resource_dir,
                &[
                    "resources/native/better_sqlite3.node",
                    "native/better_sqlite3.node",
                ],
            ) else {
                show_splash_error(
                    app.handle(),
                    "Missing SQLite native addon",
                    &format!("Could not locate better_sqlite3.node inside {}", resource_dir.display()),
                    "",
                );
                return Ok(());
            };

            let launch_secret = generate_launch_secret();
            let resolved_path = resolve_login_shell_path();

            let mut cmd = app.shell().sidecar("blombrain-backend")?
                .env("PORT", port.to_string())
                .env("HOST", "127.0.0.1")
                .env("BLOMBRAIN_DESKTOP", "1")
                .env("BLOMBRAIN_DATA_DIR", app_data_dir.to_string_lossy().as_ref())
                .env("BLOMBRAIN_SQLITE_BINDING", sqlite_binding.to_string_lossy().as_ref())
                .env("FRONTEND_DIST", frontend_dist.to_string_lossy().as_ref())
                .env("BLOMBRAIN_LAUNCH_SECRET", &launch_secret)
                .env("BLOMBRAIN_PARENT_WATCH", "1")
                .env("PATH", &resolved_path);

            if cli_opts.web {
                cmd = cmd.env("BLOMBRAIN_WEB_TEMP_ENABLED", "1");
            }
            if let Some(ref host) = cli_opts.host {
                cmd = cmd.env("BLOMBRAIN_WEB_HOST", host);
            }
            if let Some(web_port) = cli_opts.port {
                cmd = cmd.env("BLOMBRAIN_WEB_PORT", web_port.to_string());
            }
            if let Some(ref level) = cli_opts.log_level {
                cmd = cmd.env("LOG_LEVEL", level);
            }
            if cli_opts.no_auto_backends {
                cmd = cmd.env("BLOMBRAIN_NO_AUTO_BACKENDS", "1");
            }

            if cli_opts.data_dir.is_none() {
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
                    cmd = cmd.env("BLOMBRAIN_MIGRATE_FROM", legacy_dir.to_string_lossy().as_ref());
                }
            }

            let (mut rx, child) = cmd.spawn()?;
            app.manage(SidecarState {
                child: Mutex::new(Some(child)),
                shutting_down: AtomicBool::new(false),
            });

            let app_handle = app.handle().clone();
            let ready_flag = Arc::new(AtomicBool::new(false));
            let target_url = format!("http://127.0.0.1:{port}/?launch={launch_secret}");

            let ready_for_events = Arc::clone(&ready_flag);
            let logs_for_events = Arc::clone(&log_ring);
            let file_for_events = Arc::clone(&log_file);
            let app_for_events = app_handle.clone();
            let url_for_events = target_url.clone();

            tauri::async_runtime::spawn(async move {
                while let Some(event) = rx.recv().await {
                    match event {
                        CommandEvent::Stdout(bytes) | CommandEvent::Stderr(bytes) => {
                            let text = String::from_utf8_lossy(&bytes);
                            for line in text.lines() {
                                push_log(&logs_for_events, &file_for_events, line);
                                if line.contains(&format!("BLOMBRAIN_READY port={port}"))
                                    && !ready_for_events.swap(true, Ordering::SeqCst)
                                {
                                    if let Some(win) = app_for_events.get_webview_window("main") {
                                        if let Ok(parsed) = url_for_events.parse::<tauri::Url>() {
                                            let _ = win.navigate(parsed);
                                        }
                                    }
                                }
                            }
                        }
                        CommandEvent::Error(err) => {
                            push_log(&logs_for_events, &file_for_events, &format!("[sidecar error] {err}"));
                        }
                        CommandEvent::Terminated(payload) => {
                            push_log(
                                &logs_for_events,
                                &file_for_events,
                                &format!("[sidecar terminated code={:?} signal={:?}]", payload.code, payload.signal),
                            );
                            if !ready_for_events.swap(true, Ordering::SeqCst) {
                                let logs_text = collect_logs(&logs_for_events);
                                show_splash_error(
                                    &app_for_events,
                                    "Backend exited during startup",
                                    "The local Blombrain backend stopped before becoming ready.",
                                    &logs_text,
                                );
                            }
                            break;
                        }
                        _ => {}
                    }
                }
            });

            // Backup HTTP health poll and 30s timeout guard (runs on blocking pool so async workers never stall)
            let ready_for_poll = Arc::clone(&ready_flag);
            let logs_for_poll = Arc::clone(&log_ring);
            tauri::async_runtime::spawn_blocking(move || {
                let deadline = Instant::now() + Duration::from_secs(30);
                while !ready_for_poll.load(Ordering::SeqCst) {
                    if Instant::now() >= deadline {
                        if !ready_for_poll.swap(true, Ordering::SeqCst) {
                            let logs_text = collect_logs(&logs_for_poll);
                            show_splash_error(
                                &app_handle,
                                "Backend startup timed out",
                                &format!("Timed out waiting 30s for http://127.0.0.1:{port}/api/health."),
                                &logs_text,
                            );
                        }
                        break;
                    }
                    if check_health_tcp(port) && !ready_for_poll.swap(true, Ordering::SeqCst) {
                        if let Some(win) = app_handle.get_webview_window("main") {
                            if let Ok(parsed) = target_url.parse::<tauri::Url>() {
                                let _ = win.navigate(parsed);
                            }
                        }
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Blombrain desktop application");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            #[cfg(target_os = "linux")]
            if let Some(rec_state) = app_handle.try_state::<AudioRecorderState>() {
                if let Ok(mut guard) = rec_state.active.lock() {
                    if let Some(mut rec) = guard.take() {
                        stop_active_recording_process(&mut rec);
                        let _ = fs::remove_file(&rec.path);
                    }
                }
            }
            shutdown_sidecar(app_handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::validate_external_url;

    #[test]
    fn allows_http_https_and_mailto_urls() {
        assert_eq!(
            validate_external_url("https://example.com/path?a=1")
                .unwrap()
                .as_str(),
            "https://example.com/path?a=1"
        );
        assert_eq!(
            validate_external_url("  HTTP://127.0.0.1:8080/test  ")
                .unwrap()
                .scheme(),
            "http"
        );
        assert_eq!(
            validate_external_url("mailto:user@example.com")
                .unwrap()
                .as_str(),
            "mailto:user@example.com"
        );
    }

    #[test]
    fn rejects_disallowed_and_malformed_urls() {
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("smb://evil.local/share").is_err());
        assert!(validate_external_url("data:text/html,<h1>hi</h1>").is_err());
        assert!(validate_external_url("ftp://example.com/file").is_err());
        assert!(validate_external_url("not a url").is_err());
        assert!(validate_external_url("").is_err());
    }

    #[cfg(target_os = "linux")]
    mod linux_audio_recording_tests {
        use super::super::{
            create_private_recording_file, ensure_private_recording_dir,
            generate_launch_secret, select_audio_recording_dir,
        };
        use std::fs;
        use std::os::unix::fs::{symlink, PermissionsExt};
        use std::path::{Path, PathBuf};

        struct TempCleanup(PathBuf);
        impl Drop for TempCleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        fn make_test_root(label: &str) -> TempCleanup {
            let root = std::env::temp_dir().join(format!(
                "blombrain-unit-{label}-{}",
                &generate_launch_secret()[..12]
            ));
            fs::create_dir_all(&root).unwrap();
            TempCleanup(root)
        }

        #[test]
        fn select_audio_recording_dir_prefers_configured_and_requires_private_base() {
            let configured = Path::new("/home/user/.local/share/app.blombrain.desktop/recordings");
            let fallback = Path::new("/home/user/.cache/app.blombrain.desktop");

            assert_eq!(
                select_audio_recording_dir(Some(configured), Some(fallback)).unwrap(),
                configured
            );
            assert_eq!(
                select_audio_recording_dir(None, Some(fallback)).unwrap(),
                fallback.join("recordings")
            );
            assert!(select_audio_recording_dir(None, None).is_err());
        }

        #[test]
        fn ensure_private_recording_dir_enforces_0700_and_rejects_symlinks() {
            let root = make_test_root("dir");
            let rec_dir = root.0.join("nested/recordings");
            ensure_private_recording_dir(&rec_dir).unwrap();

            let mode = fs::metadata(&rec_dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700);

            let real_target = root.0.join("real-target");
            fs::create_dir_all(&real_target).unwrap();
            let link_path = root.0.join("symlink-dir");
            symlink(&real_target, &link_path).unwrap();

            let err = ensure_private_recording_dir(&link_path).unwrap_err();
            assert!(err.contains("symlink"));
        }

        #[test]
        fn create_private_recording_file_enforces_0600_and_blocks_overwrite() {
            let root = make_test_root("file");
            let rec_dir = root.0.join("recordings");
            ensure_private_recording_dir(&rec_dir).unwrap();

            let wav_path = create_private_recording_file(&rec_dir, "sample.wav").unwrap();
            assert_eq!(wav_path.parent(), Some(rec_dir.as_path()));
            assert!(wav_path.is_file());

            let mode = fs::metadata(&wav_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);

            assert!(create_private_recording_file(&rec_dir, "sample.wav").is_err());
        }
    }
}

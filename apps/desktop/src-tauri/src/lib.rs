use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, RunEvent, WindowEvent};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const OVERLAY_WIDTH: f64 = 356.0;
const OVERLAY_COLLAPSED_HEIGHT: f64 = 64.0;
const OVERLAY_EXPANDED_HEIGHT: f64 = 460.0;
const TRAY_ID: &str = "echorelay-tray";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRuntimeConfig {
    pub api_base_url: String,
    pub api_token: Option<String>,
    pub is_desktop: bool,
    pub platform: String,
    pub smoke_test: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadyPayload {
    host: String,
    port: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TraySummaryDto {
    total_active_count: usize,
    l3_pending_count: usize,
    global_kill_switch: bool,
    desktop_overlay_pin_idle: bool,
    should_popup_overlay: bool,
    items: Vec<TraySummaryItemDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TraySummaryItemDto {
    action_id: String,
}

struct ManagedProcess {
    child: Child,
    /// Kept open while parent lives; dropping closes pipe and triggers PARENT_EOF clean exit in Node.
    _stdin_keepalive: Option<ChildStdin>,
}

impl ManagedProcess {
    fn shutdown(&mut self) {
        self._stdin_keepalive.take();
        // Allow the sidecar to persist pending work and close SQLite on EOF.
        for _ in 0..40 {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct AppState {
    api_base_url: String,
    api_token: String,
    #[cfg_attr(not(any(target_os = "macos", target_os = "windows")), allow(dead_code))]
    bridge_token: String,
    server_proc: Mutex<Option<ManagedProcess>>,
    wecom_proc: Mutex<Option<ManagedProcess>>,
    #[cfg(target_os = "macos")]
    wecom_verified_return: AtomicBool,
    overlay_expanded: AtomicBool,
    last_seen_signature: Mutex<String>,
    overlay_dismissed_signature: Mutex<Option<String>>,
    quitting: AtomicBool,
}

pub fn generate_session_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).expect("OS randomness unavailable for desktop session");
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

pub fn parse_ready_line(line: &str) -> Option<(String, u16)> {
    let trimmed = line.trim();
    let json_part = trimmed.strip_prefix("ECHORELAY_READY ")?;
    let parsed: ReadyPayload = serde_json::from_str(json_part).ok()?;
    if parsed.port == 0 {
        return None;
    }
    Some((parsed.host, parsed.port))
}

pub fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| "Only http:// and https:// URLs are allowed".to_string())?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() || host.starts_with('.') {
        return Err("URL must include a valid host".to_string());
    }
    // Codex P1-2: Block whitespace, control chars, and shell metacharacters
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '"' | '\'' | '`' | '|' | '<' | '>' | ';' | '^' | '$')
    }) {
        return Err("URL contains illegal characters".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn compute_overlay_top_right(
    monitor_x: f64,
    monitor_y: f64,
    monitor_w: f64,
    overlay_w: f64,
    top_margin: f64,
    right_margin: f64,
) -> (f64, f64) {
    let x = (monitor_x + monitor_w - overlay_w - right_margin).max(monitor_x + 8.0);
    let y = monitor_y + top_margin;
    (x, y)
}

fn resolve_node_binary(app: &AppHandle) -> Option<PathBuf> {
    let exe_name = if cfg!(target_os = "windows") {
        "echorelay-node.exe"
    } else {
        "echorelay-node"
    };

    if let Ok(curr) = std::env::current_exe() {
        if let Some(dir) = curr.parent() {
            let sibling = dir.join(exe_name);
            if sibling.exists() {
                return Some(sibling);
            }
        }
    }

    if let Ok(res_dir) = app.path().resource_dir() {
        let candidate = res_dir.join(exe_name);
        if candidate.exists() {
            return Some(candidate);
        }
    }

    // Never depend on the builder's filesystem or a system Node in a release.
    #[cfg(debug_assertions)]
    {
        let dev_bin_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries");
        if let Ok(entries) = std::fs::read_dir(&dev_bin_dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with("echorelay-node-") {
                    return Some(entry.path());
                }
            }
        }
        Some(PathBuf::from("node"))
    }
    #[cfg(not(debug_assertions))]
    None
}

fn resolve_resource_file(app: &AppHandle, rel: &str) -> Option<PathBuf> {
    if let Ok(res_dir) = app.path().resource_dir() {
        let direct = res_dir.join(rel);
        if direct.exists() {
            return Some(direct);
        }
        let nested = res_dir.join("resources").join(rel);
        if nested.exists() {
            return Some(nested);
        }
    }
    // Never mask missing installed resources with files from the build machine.
    #[cfg(debug_assertions)]
    {
        let dev_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join(rel);
        if dev_path.exists() {
            return Some(dev_path);
        }
    }
    None
}

fn apply_no_window_flags(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let _ = cmd;
}

fn spawn_sidecar_server(
    app: &AppHandle,
    api_token: &str,
    bridge_token: &str,
) -> Result<(String, ManagedProcess), String> {
    let node_bin = resolve_node_binary(app)
        .ok_or_else(|| "Bundled Node runtime not found. Reinstall EchoRelay.".to_string())?;
    let server_script = resolve_resource_file(app, "server/server.mjs")
        .ok_or_else(|| "Bundled server/server.mjs not found in resources".to_string())?;

    let db_path = if let Ok(explicit) = std::env::var("ECHORELAY_DB_PATH") {
        PathBuf::from(explicit)
    } else {
        let data_dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("Failed to resolve OS app_data_dir: {e}"))?;
        std::fs::create_dir_all(&data_dir)
            .map_err(|e| format!("Failed to create app_data_dir: {e}"))?;
        data_dir.join("agent_relay.db")
    };

    let preferred_port = std::env::var("ECHORELAY_PORT").unwrap_or_else(|_| "4100".to_string());

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&server_script)
        .env("ECHORELAY_DESKTOP_MODE", "true")
        .env("ECHORELAY_ALLOW_DYNAMIC_PORT", "true")
        .env("ECHORELAY_EXIT_ON_PARENT_EOF", "true")
        .env("ECHORELAY_DESKTOP_TOKEN", api_token)
        .env("ECHORELAY_BRIDGE_TOKEN", bridge_token)
        .env("ECHORELAY_DB_PATH", &db_path)
        .env("ECHORELAY_SEED_DEMO", "false")
        .env("HOST", "127.0.0.1")
        .env("PORT", preferred_port)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    apply_no_window_flags(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn echorelay-node ({}): {e}", node_bin.display()))?;

    let stdin_keepalive = child.stdin.take();
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Sidecar stdout unavailable".to_string())?;

    let (tx, rx) = mpsc::channel::<(String, u16)>();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line_res in reader.lines() {
            let Ok(line) = line_res else { break };
            if let Some(ready) = parse_ready_line(&line) {
                let _ = tx.send(ready);
            }
        }
    });

    match rx.recv_timeout(Duration::from_secs(18)) {
        Ok((host, port)) => {
            let base_url = format!("http://{}:{}", host, port);
            Ok((
                base_url,
                ManagedProcess {
                    child,
                    _stdin_keepalive: stdin_keepalive,
                },
            ))
        }
        Err(_) => {
            let mut proc = ManagedProcess {
                child,
                _stdin_keepalive: stdin_keepalive,
            };
            proc.shutdown();
            Err("Timed out waiting for EchoRelay sidecar ECHORELAY_READY handshake".to_string())
        }
    }
}

fn position_overlay_top_right(app: &AppHandle, width: f64, height: f64) {
    let Some(win) = app.get_webview_window("overlay") else {
        return;
    };
    let _ = win.set_size(LogicalSize::new(width, height));

    if let Ok(Some(monitor)) = win.current_monitor().or_else(|_| app.primary_monitor()) {
        let scale = monitor.scale_factor();
        let pos = monitor.position();
        let size = monitor.size();
        let mx = pos.x as f64 / scale;
        let my = pos.y as f64 / scale;
        let mw = size.width as f64 / scale;
        let top_margin = if cfg!(target_os = "macos") { 38.0 } else { 18.0 };
        let (x, y) = compute_overlay_top_right(mx, my, mw, width, top_margin, 16.0);
        let _ = win.set_position(LogicalPosition::new(x, y));
    }
}

fn show_main_window_internal(app: &AppHandle, action_id: Option<String>) {
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
        if let Some(aid) = action_id {
            if let Ok(json_id) = serde_json::to_string(&aid) {
                let js = format!(
                    "window.dispatchEvent(new CustomEvent('echorelay:open-action', {{ detail: {{ actionId: {} }} }}));",
                    json_id
                );
                let _ = main_win.eval(&js);
            }
        }
    }
}

fn show_main_window_quick_draft(app: &AppHandle) {
    show_main_window_internal(app, None);
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.eval(
            "window.dispatchEvent(new CustomEvent('echorelay:open-quick-draft'));",
        );
    }
}

fn open_os_url(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("Failed to open URL: {e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        // Codex P1-2: Invoke Windows URL handler directly without cmd.exe shell parsing
        let mut cmd = Command::new("rundll32");
        cmd.args(["url.dll,FileProtocolHandler", url]);
        apply_no_window_flags(&mut cmd);
        cmd.spawn()
            .map_err(|e| format!("Failed to open URL: {e}"))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("Failed to open URL: {e}"))?;
        return Ok(());
    }
}

fn patch_settings_async(api_base: String, token: String, payload: serde_json::Value) {
    tauri::async_runtime::spawn(async move {
        let client = reqwest::Client::new();
        let _ = client
            .patch(format!("{}/api/v1/settings", api_base))
            .bearer_auth(&token)
            .json(&payload)
            .send()
            .await;
    });
}

fn toggle_kill_switch_async(api_base: String, token: String) {
    tauri::async_runtime::spawn(async move {
        let client = reqwest::Client::new();
        let current = client
            .get(format!("{}/api/v1/tray/summary?limit=1", api_base))
            .bearer_auth(&token)
            .send()
            .await
            .ok();
        let currently_on = if let Some(resp) = current {
            resp.json::<TraySummaryDto>()
                .await
                .map(|s| s.global_kill_switch)
                .unwrap_or(false)
        } else {
            false
        };
        let _ = client
            .post(format!("{}/api/v1/system/kill-switch", api_base))
            .bearer_auth(&token)
            .json(&serde_json::json!({
                "enabled": !currently_on,
                "reason": "桌面托盘菜单一键切换"
            }))
            .send()
            .await;
    });
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn wecom_win_send_opted_in() -> bool {
    std::env::var("ECHORELAY_WECOM_WIN_ALLOW_SEND").unwrap_or_default() == "true"
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn wecom_helper_usable(path: &Path) -> bool {
    let Ok(file) = path.metadata() else {
        return false;
    };
    if !file.is_file() || file.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if file.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    true
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn resolve_wecom_helper(app: &AppHandle) -> Option<PathBuf> {
    let rel = if cfg!(target_os = "windows") {
        "wecom/wecom-uia.exe"
    } else {
        "wecom/wecom-ax"
    };
    resolve_resource_file(app, rel).filter(|path| wecom_helper_usable(path))
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
enum WecomBridgeStatus {
    MissingHelper,
    StartFailed,
    Stopped,
    Running,
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn wecom_toggle_menu_label(
    status: WecomBridgeStatus,
    is_windows: bool,
    win_allow_send: bool,
) -> &'static str {
    use WecomBridgeStatus::*;
    match (status, is_windows && !win_allow_send) {
        (MissingHelper, _) => "企业微信本机桥：原生助手缺失或不可执行，请重新安装",
        (StartFailed, _) => "企业微信本机桥：启动失败（点击重试）",
        (Running, true) => "企业微信本机桥（只读）：运行中（点击停止）",
        (Stopped, true) => "企业微信本机桥（只读）：已停止（点击启动）",
        (Running, false) => "企业微信本机桥：运行中（点击停止）",
        (Stopped, false) => "企业微信本机桥：已停止（点击启动）",
    }
}

// Only change the dispatch mechanism with the bridge stopped. No implicit
// restart, grant, draft modification, system keystroke or preference write.
#[cfg(any(target_os = "macos", test))]
fn mac_return_choice(enabled: bool, running: bool) -> bool {
    if running { enabled } else { !enabled }
}

#[cfg(any(target_os = "macos", test))]
fn mac_send_action(enabled: bool) -> &'static str {
    if enabled { "verified_return" } else { "button" }
}

#[cfg(any(target_os = "macos", test))]
fn mac_return_label(enabled: bool, running: bool) -> &'static str {
    match (enabled, running) {
        (false, true) => "企微仅用发送按钮（先停止本机桥可更改）",
        (true, true) => "企微已允许定向 Return（先停止本机桥可更改）",
        (false, false) => "我已确认企微按 Return 发送，本次允许定向 Return",
        (true, false) => "停用定向 Return，恢复仅用发送按钮",
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn start_wecom_bridge(app: &AppHandle, state: &AppState) -> WecomBridgeStatus {
    let mut guard = state.wecom_proc.lock().unwrap();
    if guard.is_some() {
        return WecomBridgeStatus::Running;
    }
    let Some(ax_bin) = resolve_wecom_helper(app) else {
        return WecomBridgeStatus::MissingHelper;
    };
    let Some(node_bin) = resolve_node_binary(app) else {
        return WecomBridgeStatus::StartFailed;
    };
    let Some(bridge_script) = resolve_resource_file(app, "wecom/wecom-bridge.mjs") else {
        return WecomBridgeStatus::StartFailed;
    };
    let ws_url = format!(
        "{}/ws/bridge/wecom-local",
        state.api_base_url.replace("http://", "ws://")
    );
    // Codex P1-3: Anchor WeCom bridge state DB inside writable OS app_data_dir
    let wecom_state_db = app.path().app_data_dir().ok().map(|dir| {
        let _ = std::fs::create_dir_all(&dir);
        dir.join("wecom_ax_state.db")
    });

    let win_allow_send = cfg!(target_os = "windows") && wecom_win_send_opted_in();
    let dry_run_env = if cfg!(target_os = "windows") && !win_allow_send {
        "true"
    } else {
        "false"
    };

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&bridge_script)
        .env("ECHORELAY_RUN_WECOM_BRIDGE_CLI", "true")
        .env("ECHORELAY_SERVER_URL", ws_url)
        .env("ECHORELAY_BRIDGE_TOKEN", &state.bridge_token)
        .env("ECHORELAY_EXIT_ON_PARENT_EOF", "true")
        .env("WECOM_TRANSPORT", "native_ax")
        .env("WECOM_AX_BIN", ax_bin)
        .env("WECOM_BRIDGE_DRY_RUN", dry_run_env)
        .env("WECOM_LIVE_POLL", "true")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());
    apply_no_window_flags(&mut cmd);

    if win_allow_send {
        cmd.env("WECOM_WIN_ALLOW_SEND", "true");
    }
    #[cfg(target_os = "macos")]
    cmd.env(
        "WECOM_MAC_SEND_ACTION",
        mac_send_action(state.wecom_verified_return.load(Ordering::SeqCst)),
    );

    if let Some(state_db) = wecom_state_db {
        cmd.env("WECOM_AX_STATE_DB", state_db);
    }

    if let Ok(mut child) = cmd.spawn() {
        let stdin_keepalive = child.stdin.take();
        *guard = Some(ManagedProcess {
            child,
            _stdin_keepalive: stdin_keepalive,
        });
        return WecomBridgeStatus::Running;
    }
    WecomBridgeStatus::StartFailed
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn toggle_wecom_bridge(app: &AppHandle, state: &AppState) -> WecomBridgeStatus {
    {
        let mut guard = state.wecom_proc.lock().unwrap();
        if let Some(mut proc) = guard.take() {
            proc.shutdown();
            return WecomBridgeStatus::Stopped;
        }
    }
    start_wecom_bridge(app, state)
}

fn spawn_tray_watcher(app: AppHandle, state: Arc<AppState>) {
    tauri::async_runtime::spawn(async move {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(4))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        let mut last_signature = String::new();

        loop {
            if state.quitting.load(Ordering::Relaxed) {
                break;
            }

            let resp = client
                .get(format!("{}/api/v1/tray/summary?limit=10", state.api_base_url))
                .bearer_auth(&state.api_token)
                .send()
                .await;

            if let Ok(ok_resp) = resp {
                if let Ok(summary) = ok_resp.json::<TraySummaryDto>().await {
                    // 1. Update tray title / tooltip
                    if let Some(tray) = app.tray_by_id(TRAY_ID) {
                        let title = if summary.global_kill_switch {
                            "EchoRelay · 熔断".to_string()
                        } else if summary.l3_pending_count > 0 {
                            format!("EchoRelay · !{}", summary.total_active_count)
                        } else if summary.total_active_count > 0 {
                            format!("EchoRelay · {}", summary.total_active_count)
                        } else {
                            "EchoRelay".to_string()
                        };
                        #[cfg(target_os = "macos")]
                        {
                            let short = if summary.total_active_count > 0 {
                                if summary.l3_pending_count > 0 {
                                    format!("!{}", summary.total_active_count)
                                } else {
                                    summary.total_active_count.to_string()
                                }
                            } else {
                                String::new()
                            };
                            let _ = tray.set_title(Some(&short));
                        }
                        let _ = tray.set_tooltip(Some(&title));
                    }

                    // 2. Drive non-activating floating overlay visibility (NFR-501)
                    let sig = summary
                        .items
                        .iter()
                        .map(|i| i.action_id.as_str())
                        .collect::<Vec<_>>()
                        .join(",");
                    if let Ok(mut seen) = state.last_seen_signature.lock() {
                        *seen = sig.clone();
                    }

                    let dismissed_same = state
                        .overlay_dismissed_signature
                        .lock()
                        .ok()
                        .and_then(|g| g.clone())
                        .map(|d| d == sig)
                        .unwrap_or(false);

                    let is_expanded = state.overlay_expanded.load(Ordering::Relaxed);

                    if let Some(overlay) = app.get_webview_window("overlay") {
                        let was_visible = overlay.is_visible().unwrap_or(false);
                        if summary.should_popup_overlay {
                            if !dismissed_same {
                                if !was_visible || sig != last_signature {
                                    if !is_expanded {
                                        position_overlay_top_right(
                                            &app,
                                            OVERLAY_WIDTH,
                                            OVERLAY_COLLAPSED_HEIGHT,
                                        );
                                    }
                                    // Show WITHOUT calling set_focus() -> preserves active editor focus
                                    let _ = overlay.show();
                                }
                            }
                        } else if summary.total_active_count == 0 {
                            if let Ok(mut g) = state.overlay_dismissed_signature.lock() {
                                *g = None;
                            }
                            if summary.desktop_overlay_pin_idle {
                                if !is_expanded {
                                    position_overlay_top_right(
                                        &app,
                                        OVERLAY_WIDTH,
                                        OVERLAY_COLLAPSED_HEIGHT,
                                    );
                                    let _ = overlay.show();
                                }
                            } else if !is_expanded {
                                let _ = overlay.hide();
                            }
                        } else if !is_expanded {
                            // Suppressed by focus/quiet hours or disabled
                            let _ = overlay.hide();
                        }
                        if sig != last_signature || (!was_visible && overlay.is_visible().unwrap_or(false)) {
                            // Wake suspended webviews without activating them or injecting message data.
                            let _ = overlay.eval("window.dispatchEvent(new Event('echorelay:overlay-refresh'))");
                        }
                    }

                    last_signature = sig;
                }
            }

            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
}

#[tauri::command]
fn get_runtime_config(state: tauri::State<'_, Arc<AppState>>) -> DesktopRuntimeConfig {
    DesktopRuntimeConfig {
        api_base_url: state.api_base_url.clone(),
        api_token: Some(state.api_token.clone()),
        is_desktop: true,
        platform: std::env::consts::OS.to_string(),
        smoke_test: std::env::var_os("ECHORELAY_DESKTOP_SMOKE_FILE").is_some(),
    }
}

// A running sidecar does not prove the packaged WebViews loaded. Only the
// opt-in installer test observes their first authenticated render. Never
// accept a path, label, arbitrary content or session credential from JS.
#[tauri::command]
fn desktop_view_ready(window: tauri::WebviewWindow, pending: u32) {
    let Some(mut path) = std::env::var_os("ECHORELAY_DESKTOP_SMOKE_FILE") else {
        return;
    };
    match window.label() {
        "main" => path.push(".main"),
        "overlay" => path.push(".overlay"),
        _ => return,
    }
    if let Ok(mut file) = std::fs::File::create_new(path) {
        use std::io::Write;
        let _ = writeln!(file, "{pending}");
    }
}

#[tauri::command]
fn overlay_set_expanded(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    expanded: bool,
    height: Option<f64>,
) {
    state.overlay_expanded.store(expanded, Ordering::Relaxed);
    let target_h = if expanded {
        height
            .unwrap_or(OVERLAY_EXPANDED_HEIGHT)
            .clamp(280.0, 540.0)
    } else {
        OVERLAY_COLLAPSED_HEIGHT
    };
    position_overlay_top_right(&app, OVERLAY_WIDTH, target_h);
    if let Some(win) = app.get_webview_window("overlay") {
        let _ = win.show();
        if expanded {
            // Focus only when user actively clicks pill to expand and type/approve
            let _ = win.set_focus();
        }
    }
}

#[tauri::command]
fn overlay_hide(app: AppHandle, state: tauri::State<'_, Arc<AppState>>) {
    state.overlay_expanded.store(false, Ordering::Relaxed);
    if let (Ok(seen), Ok(mut dismissed)) = (
        state.last_seen_signature.lock(),
        state.overlay_dismissed_signature.lock(),
    ) {
        if !seen.is_empty() {
            *dismissed = Some(seen.clone());
        }
    }
    if let Some(win) = app.get_webview_window("overlay") {
        let _ = win.hide();
    }
}

#[tauri::command]
fn open_main_window(app: AppHandle, action_id: Option<String>) {
    show_main_window_internal(&app, action_id);
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let safe_url = validate_external_url(&url)?;
    open_os_url(&safe_url)
}

#[tauri::command]
fn open_accessibility_settings(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if let Some(ax_bin) = resolve_wecom_helper(&app) {
            let _ = Command::new(ax_bin).args(["status", "--prompt"]).status();
        }
        return open_os_url(
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        );
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(())
    }
}

#[tauri::command]
async fn pick_workspace_folders() -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || -> Result<Vec<String>, String> {
        #[cfg(target_os = "macos")]
        {
            let script = concat!(
                "set picked to choose folder with prompt \"选择要登记的本地项目目录（按住 ⌘ 可多选）\" with multiple selections allowed\n",
                "set out to \"\"\n",
                "repeat with f in picked\n",
                "  set out to out & POSIX path of f & linefeed\n",
                "end repeat\n",
                "return out"
            );
            let output = Command::new("/usr/bin/osascript")
                .args(["-e", script])
                .output()
                .map_err(|e| format!("无法拉起系统文件夹选择器: {}", e))?;
            if !output.status.success() {
                // User cancelled dialog (-128) -> return empty list cleanly
                return Ok(Vec::new());
            }
            let stdout = String::from_utf8_lossy(&output.stdout);
            let paths = stdout
                .lines()
                .map(|l| {
                    let trimmed = l.trim();
                    if trimmed.len() > 1 {
                        trimmed.trim_end_matches('/').to_string()
                    } else {
                        trimmed.to_string()
                    }
                })
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>();
            return Ok(paths);
        }

        #[cfg(target_os = "windows")]
        {
            let ps_script = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择要登记的本地项目目录'; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }";
            let mut cmd = Command::new("powershell");
            cmd.args(["-NoProfile", "-STA", "-Command", ps_script]);
            cmd.creation_flags(CREATE_NO_WINDOW);
            let output = cmd
                .output()
                .map_err(|e| format!("无法拉起文件夹选择器: {}", e))?;
            if !output.status.success() {
                return Ok(Vec::new());
            }
            let stdout = String::from_utf8_lossy(&output.stdout);
            let paths = stdout
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>();
            return Ok(paths);
        }

        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let output = Command::new("zenity")
                .args(["--file-selection", "--directory", "--multiple", "--separator=\n"])
                .output()
                .map_err(|e| format!("无法拉起文件夹选择器 (zenity): {}", e))?;
            if !output.status.success() {
                return Ok(Vec::new());
            }
            let stdout = String::from_utf8_lossy(&output.stdout);
            let paths = stdout
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>();
            Ok(paths)
        }
    })
    .await
    .map_err(|e| format!("文件夹选择任务异常: {}", e))?
}

fn shutdown_all_children(state: &AppState) {
    state.quitting.store(true, Ordering::Relaxed);
    if let Ok(mut guard) = state.wecom_proc.lock() {
        if let Some(mut proc) = guard.take() {
            proc.shutdown();
        }
    }
    if let Ok(mut guard) = state.server_proc.lock() {
        if let Some(mut proc) = guard.take() {
            proc.shutdown();
        }
    }
}

fn load_tray_icon(app: &AppHandle) -> Option<tauri::image::Image<'static>> {
    let icon_bytes = include_bytes!("../icons/tray-icon.png");
    tauri::image::Image::from_bytes(icon_bytes)
        .ok()
        .or_else(|| app.default_window_icon().cloned().map(|i| i.to_owned()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window_internal(app, None);
        }))
        .setup(|app| {
            let api_token = generate_session_token();
            let bridge_token =
                std::env::var("ECHORELAY_BRIDGE_TOKEN").ok()
                    .filter(|token| !token.trim().is_empty()).unwrap_or_else(generate_session_token);

            let (api_base_url, server_proc) =
                spawn_sidecar_server(app.handle(), &api_token, &bridge_token)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

            let state = Arc::new(AppState {
                api_base_url: api_base_url.clone(),
                api_token: api_token.clone(),
                bridge_token,
                server_proc: Mutex::new(Some(server_proc)),
                wecom_proc: Mutex::new(None),
                #[cfg(target_os = "macos")]
                wecom_verified_return: AtomicBool::new(
                    std::env::var("WECOM_MAC_SEND_ACTION").as_deref() == Ok("verified_return"),
                ),
                overlay_expanded: AtomicBool::new(false),
                last_seen_signature: Mutex::new(String::new()),
                overlay_dismissed_signature: Mutex::new(None),
                quitting: AtomicBool::new(false),
            });

            app.manage(state.clone());

            // Build system tray menu
            let open_main = MenuItem::with_id(app, "open_main", "打开 EchoRelay 主工作台", true, None::<&str>)?;
            let quick_draft = MenuItem::with_id(
                app,
                "quick_draft",
                "快捷拟稿助手（任意 IM 通用）",
                true,
                None::<&str>,
            )?;
            let toggle_overlay =
                MenuItem::with_id(app, "toggle_overlay", "显示 / 隐藏悬浮审批小图标", true, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let presence_away =
                MenuItem::with_id(app, "presence_away", "状态：离开托管（允许白名单自动发）", true, None::<&str>)?;
            let presence_active =
                MenuItem::with_id(app, "presence_active", "状态：办公在位", true, None::<&str>)?;
            let presence_focus =
                MenuItem::with_id(app, "presence_focus", "状态：专注免打扰（不弹浮标）", true, None::<&str>)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let privacy_sender =
                MenuItem::with_id(app, "privacy_sender", "防窥：仅显示发件人（推荐）", true, None::<&str>)?;
            let privacy_count =
                MenuItem::with_id(app, "privacy_count", "防窥：仅显示红点数字", true, None::<&str>)?;
            let privacy_full =
                MenuItem::with_id(app, "privacy_full", "防窥：显示正文摘要", true, None::<&str>)?;
            let kill_switch =
                MenuItem::with_id(app, "kill_switch", "切换一键全局熔断", true, None::<&str>)?;
            let sep3 = PredefinedMenuItem::separator(app)?;
            let quit = MenuItem::with_id(app, "quit", "退出 EchoRelay", true, None::<&str>)?;

            #[cfg(any(target_os = "macos", target_os = "windows"))]
            let wecom_toggle_item = {
                let auto_start = if cfg!(target_os = "windows") {
                    std::env::var("ECHORELAY_AUTO_START_WECOM").unwrap_or_default() == "true"
                        && std::env::var("ECHORELAY_DESKTOP_SMOKE_FILE").is_err()
                } else {
                    std::env::var("ECHORELAY_AUTO_START_WECOM").unwrap_or_default() != "false"
                        && std::env::var("ECHORELAY_DESKTOP_SMOKE_FILE").is_err()
                };
                let status = if auto_start {
                    start_wecom_bridge(app.handle(), &state)
                } else if resolve_wecom_helper(app.handle()).is_none() {
                    WecomBridgeStatus::MissingHelper
                } else {
                    WecomBridgeStatus::Stopped
                };
                MenuItem::with_id(
                    app,
                    "wecom_toggle",
                    wecom_toggle_menu_label(
                        status,
                        cfg!(target_os = "windows"),
                        wecom_win_send_opted_in(),
                    ),
                    true,
                    None::<&str>,
                )?
            };

            #[cfg(target_os = "macos")]
            let wecom_return_item = {
                let running = state.wecom_proc.lock().unwrap().is_some();
                MenuItem::with_id(
                    app,
                    "wecom_return",
                    mac_return_label(state.wecom_verified_return.load(Ordering::SeqCst), running),
                    !running,
                    None::<&str>,
                )?
            };

            #[cfg(target_os = "macos")]
            let menu = {
                let wecom_ax = MenuItem::with_id(
                    app,
                    "wecom_ax",
                    "打开 macOS 辅助功能权限设置",
                    true,
                    None::<&str>,
                )?;
                let sep_mac = PredefinedMenuItem::separator(app)?;
                Menu::with_items(
                    app,
                    &[
                        &open_main,
                        &quick_draft,
                        &toggle_overlay,
                        &sep1,
                        &presence_away,
                        &presence_active,
                        &presence_focus,
                        &sep2,
                        &privacy_sender,
                        &privacy_count,
                        &privacy_full,
                        &kill_switch,
                        &sep_mac,
                        &wecom_toggle_item,
                        &wecom_return_item,
                        &wecom_ax,
                        &sep3,
                        &quit,
                    ],
                )?
            };

            #[cfg(target_os = "windows")]
            let menu = {
                let sep_win = PredefinedMenuItem::separator(app)?;
                Menu::with_items(
                    app,
                    &[
                        &open_main,
                        &quick_draft,
                        &toggle_overlay,
                        &sep1,
                        &presence_away,
                        &presence_active,
                        &presence_focus,
                        &sep2,
                        &privacy_sender,
                        &privacy_count,
                        &privacy_full,
                        &kill_switch,
                        &sep_win,
                        &wecom_toggle_item,
                        &sep3,
                        &quit,
                    ],
                )?
            };

            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            let menu = Menu::with_items(
                app,
                &[
                    &open_main,
                    &quick_draft,
                    &toggle_overlay,
                    &sep1,
                    &presence_away,
                    &presence_active,
                    &presence_focus,
                    &sep2,
                    &privacy_sender,
                    &privacy_count,
                    &privacy_full,
                    &kill_switch,
                    &sep3,
                    &quit,
                ],
            )?;

            let mut tray_builder = TrayIconBuilder::with_id(TRAY_ID)
                .menu(&menu)
                .tooltip("EchoRelay")
                .on_menu_event({
                    let state_ref = state.clone();
                    move |app, event| match event.id.as_ref() {
                        "open_main" => show_main_window_internal(app, None),
                        "quick_draft" => show_main_window_quick_draft(app),
                        "toggle_overlay" => {
                            if let Some(ov) = app.get_webview_window("overlay") {
                                if ov.is_visible().unwrap_or(false) {
                                    state_ref.overlay_expanded.store(false, Ordering::Relaxed);
                                    let _ = ov.hide();
                                } else {
                                    position_overlay_top_right(
                                        app,
                                        OVERLAY_WIDTH,
                                        OVERLAY_COLLAPSED_HEIGHT,
                                    );
                                    let _ = ov.show();
                                }
                            }
                        }
                        "presence_away" => patch_settings_async(
                            state_ref.api_base_url.clone(),
                            state_ref.api_token.clone(),
                            serde_json::json!({ "presenceMode": "away" }),
                        ),
                        "presence_active" => patch_settings_async(
                            state_ref.api_base_url.clone(),
                            state_ref.api_token.clone(),
                            serde_json::json!({ "presenceMode": "active" }),
                        ),
                        "presence_focus" => patch_settings_async(
                            state_ref.api_base_url.clone(),
                            state_ref.api_token.clone(),
                            serde_json::json!({ "presenceMode": "focus" }),
                        ),
                        "privacy_sender" => patch_settings_async(
                            state_ref.api_base_url.clone(),
                            state_ref.api_token.clone(),
                            serde_json::json!({ "desktopPrivacyMode": "sender_only" }),
                        ),
                        "privacy_count" => patch_settings_async(
                            state_ref.api_base_url.clone(),
                            state_ref.api_token.clone(),
                            serde_json::json!({ "desktopPrivacyMode": "count_only" }),
                        ),
                        "privacy_full" => patch_settings_async(
                            state_ref.api_base_url.clone(),
                            state_ref.api_token.clone(),
                            serde_json::json!({ "desktopPrivacyMode": "full" }),
                        ),
                        "kill_switch" => toggle_kill_switch_async(
                            state_ref.api_base_url.clone(),
                            state_ref.api_token.clone(),
                        ),
                        #[cfg(any(target_os = "macos", target_os = "windows"))]
                        "wecom_toggle" => {
                            let status = toggle_wecom_bridge(app, &state_ref);
                            #[cfg(target_os = "macos")]
                            {
                                let running = matches!(status, WecomBridgeStatus::Running);
                                let enabled = state_ref.wecom_verified_return.load(Ordering::SeqCst);
                                let _ = wecom_return_item.set_text(mac_return_label(enabled, running));
                                let _ = wecom_return_item.set_enabled(!running);
                            }
                            let _ = wecom_toggle_item.set_text(wecom_toggle_menu_label(
                                status,
                                cfg!(target_os = "windows"),
                                wecom_win_send_opted_in(),
                            ));
                        }
                        #[cfg(target_os = "macos")]
                        "wecom_return" => {
                            let guard = state_ref.wecom_proc.lock().unwrap();
                            let running = guard.is_some();
                            let enabled = mac_return_choice(
                                state_ref.wecom_verified_return.load(Ordering::SeqCst),
                                running,
                            );
                            state_ref.wecom_verified_return.store(enabled, Ordering::SeqCst);
                            drop(guard);
                            let _ = wecom_return_item.set_text(mac_return_label(enabled, running));
                            let _ = wecom_return_item.set_enabled(!running);
                        }
                        #[cfg(target_os = "macos")]
                        "wecom_ax" => {
                            let _ = open_accessibility_settings(app.clone());
                        }
                        "quit" => {
                            shutdown_all_children(&state_ref);
                            app.exit(0);
                        }
                        _ => {}
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        #[cfg(not(target_os = "macos"))]
                        show_main_window_internal(tray.app_handle(), None);
                        let _ = tray;
                    }
                });

            if let Some(icon) = load_tray_icon(app.handle()) {
                tray_builder = tray_builder.icon(icon);
            }
            tray_builder.build(app)?;

            position_overlay_top_right(app.handle(), OVERLAY_WIDTH, OVERLAY_COLLAPSED_HEIGHT);
            spawn_tray_watcher(app.handle().clone(), state);

            // On macOS, automatically trigger Apple's official Accessibility TCC registration prompt
            // when not yet trusted so EchoRelay appears directly in System Settings -> Accessibility.
            #[cfg(target_os = "macos")]
            if std::env::var("ECHORELAY_DESKTOP_SMOKE_FILE").is_err() {
                if let Some(ax_bin) = resolve_wecom_helper(app.handle()) {
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(1200));
                        let _ = Command::new(ax_bin).args(["status", "--prompt"]).status();
                    });
                }
            }

            // Optional smoke-test readiness file (never writes session token to disk!)
            if let Ok(path) = std::env::var("ECHORELAY_DESKTOP_SMOKE_FILE") {
                let info = serde_json::json!({
                    "apiBaseUrl": api_base_url,
                    "pid": std::process::id(),
                });
                let _ = std::fs::write(Path::new(&path), info.to_string());
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing main window hides to tray so floating bubble keeps working in background
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.app_handle().state::<Arc<AppState>>();
                    if !state.quitting.load(Ordering::Relaxed) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_runtime_config,
            desktop_view_ready,
            overlay_set_expanded,
            overlay_hide,
            open_main_window,
            open_external_url,
            open_accessibility_settings,
            pick_workspace_folders,
        ])
        .build(tauri::generate_context!())
        .expect("Failed to build EchoRelay Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            let state = app_handle.state::<Arc<AppState>>();
            shutdown_all_children(&state);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_unique_64_hex_session_tokens() {
        let t1 = generate_session_token();
        let t2 = generate_session_token();
        assert_eq!(t1.len(), 64);
        assert_eq!(t2.len(), 64);
        assert_ne!(t1, t2);
        assert!(t1.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn parses_valid_sidecar_ready_handshake() {
        let parsed = parse_ready_line(r#"ECHORELAY_READY {"host":"127.0.0.1","port":45123,"authRequired":true}"#);
        assert_eq!(parsed, Some(("127.0.0.1".to_string(), 45123)));
        assert_eq!(parse_ready_line(r#"ECHORELAY_READY {"host":"127.0.0.1","port":0}"#), None);
        assert_eq!(parse_ready_line("[EchoRelay Server] Listening..."), None);
    }

    #[test]
    fn rejects_non_http_external_urls() {
        assert!(validate_external_url("https://github.com/Zhangpingui/echo-relay").is_ok());
        assert!(validate_external_url("http://127.0.0.1:3100/path?a=1&b=2").is_ok());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("https://example.com\nwhoami").is_err());
        assert!(validate_external_url("https://example.com | calc.exe").is_err());
        assert!(validate_external_url("https://example.com\";whoami").is_err());
        assert!(validate_external_url("https://").is_err());
    }

    #[test]
    fn computes_top_right_overlay_anchor_within_monitor() {
        let (x, y) = compute_overlay_top_right(0.0, 0.0, 1920.0, 356.0, 38.0, 16.0);
        assert_eq!(x, 1548.0);
        assert_eq!(y, 38.0);
    }

    #[test]
    fn rejects_missing_or_unusable_wecom_helper() {
        use std::fs;
        let dir = std::env::temp_dir().join(format!("echorelay-helper-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let helper = dir.join("helper");
        assert!(!wecom_helper_usable(&helper));
        assert!(!wecom_helper_usable(&dir));
        fs::write(&helper, b"").unwrap();
        assert!(!wecom_helper_usable(&helper));
        fs::write(&helper, b"fixture, never executed").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&helper, fs::Permissions::from_mode(0o600)).unwrap();
            assert!(!wecom_helper_usable(&helper));
            fs::set_permissions(&helper, fs::Permissions::from_mode(0o700)).unwrap();
        }
        assert!(wecom_helper_usable(&helper));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn mac_return_is_an_explicit_session_choice_and_requires_a_stopped_bridge() {
        assert_eq!(mac_send_action(false), "button");
        assert_eq!(mac_send_action(true), "verified_return");
        assert!(!mac_return_choice(false, true));
        assert!(mac_return_choice(true, true));
        assert!(mac_return_choice(false, false));
        assert!(!mac_return_choice(true, false));
        assert!(mac_return_label(false, false).contains("已确认"));
        assert!(mac_return_label(false, true).contains("停止本机桥"));
        assert!(mac_return_label(true, false).contains("恢复"));
    }

    #[test]
    fn formats_os_specific_wecom_bridge_tray_labels() {
        use WecomBridgeStatus::*;
        for windows in [false, true] {
            assert!(wecom_toggle_menu_label(MissingHelper, windows, false).contains("请重新安装"));
            assert!(wecom_toggle_menu_label(StartFailed, windows, false).contains("点击重试"));
        }
        assert_eq!(
            wecom_toggle_menu_label(Running, false, false),
            "企业微信本机桥：运行中（点击停止）"
        );
        assert_eq!(
            wecom_toggle_menu_label(Stopped, false, false),
            "企业微信本机桥：已停止（点击启动）"
        );
        assert_eq!(
            wecom_toggle_menu_label(Stopped, true, false),
            "企业微信本机桥（只读）：已停止（点击启动）"
        );
        assert_eq!(
            wecom_toggle_menu_label(Running, true, false),
            "企业微信本机桥（只读）：运行中（点击停止）"
        );
        assert_eq!(
            wecom_toggle_menu_label(Running, true, true),
            "企业微信本机桥：运行中（点击停止）"
        );
    }
}

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "linux")]
mod linux;
mod display;
mod updater;

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::menu::{CheckMenuItem, Menu, MenuBuilder, MenuItem, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::PageLoadEvent;
use tauri::window::Color;
#[cfg(not(target_os = "linux"))]
use tauri::LogicalPosition;
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
use tauri::LogicalSize;
#[cfg(not(target_os = "linux"))]
use tauri::Monitor;
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use url::Url;

const DEFAULT_HUB_URL: &str = "http://127.0.0.1:3847";
const DEFAULT_SHORTCUT: &str = "Alt+P";

pub(crate) const BALL_WIN_SIZE: f64 = 58.0;
pub(crate) const ORB_INSET: f64 = 10.0;
pub(crate) const ORB_DIAMETER: f64 = 38.0;
pub(crate) const ORB_SNAP_THRESHOLD: f64 = 44.0;

pub(crate) const QUICK_BLEED: f64 = 12.0;
pub(crate) const QUICK_GAP: f64 = 8.0;
pub(crate) const QUICK_SIDEBAR_W: f64 = 248.0;
pub(crate) const QUICK_SIDEBAR_H: f64 = 420.0;
pub(crate) const QUICK_DETAIL_W: f64 = 600.0;
pub(crate) const QUICK_DETAIL_H: f64 = 540.0;
pub(crate) const QUICK_W1: f64 = QUICK_SIDEBAR_W + QUICK_BLEED * 2.0; // 272
pub(crate) const QUICK_H1: f64 = QUICK_SIDEBAR_H + QUICK_BLEED * 2.0; // 444
pub(crate) const QUICK_W2: f64 = QUICK_SIDEBAR_W + QUICK_GAP + QUICK_DETAIL_W + QUICK_BLEED * 2.0; // 880
pub(crate) const QUICK_H2: f64 = QUICK_DETAIL_H + QUICK_BLEED * 2.0; // 564
pub(crate) const QUICK_MIN_W2: f64 = 680.0;
pub(crate) const QUICK_MAX_W2: f64 = 1440.0;
pub(crate) const QUICK_MIN_H2: f64 = 440.0;
pub(crate) const QUICK_MAX_H2: f64 = 960.0;
pub(crate) const QUICK_WORKAREA_MARGIN: f64 = 16.0;

const MAIN_W_LOGICAL: f64 = 1280.0;
const MAIN_H_LOGICAL: f64 = 840.0;

#[cfg(target_os = "linux")]
pub(crate) const BLUR_SUPPRESS_RESIZE_MS: u64 = 360;
#[cfg(not(target_os = "linux"))]
pub(crate) const BLUR_SUPPRESS_RESIZE_MS: u64 = 180;
#[cfg(target_os = "linux")]
const BLUR_SUPPRESS_SHOW_MS: u64 = 360;
#[cfg(not(target_os = "linux"))]
const BLUR_SUPPRESS_SHOW_MS: u64 = 220;
const BLUR_ORB_RACE_MS: u64 = 260;
const QUICK_BRIDGE_PREFIX: &str = "__MOYU_IPC__:";

const QUICK_BRIDGE_INIT_SCRIPT: &str = r#"
(function () {
  if (window !== window.top || window.__MOYU_QUICK_BRIDGE__) return;

  var PREFIX = '__MOYU_IPC__:';
  var seq = 0;
  var queue = [];
  var pumpTimer = null;
  var restoreTimer = null;
  var lastSavedTitle = 'moyu';

  function isBridgeTitle(val) {
    return typeof val === 'string' && val.indexOf(PREFIX) === 0;
  }

  function pump() {
    if (queue.length === 0) {
      pumpTimer = null;
      return;
    }
    var msg = queue.shift();
    var currentTitle = typeof document.title === 'string' ? document.title : '';
    if (currentTitle && !isBridgeTitle(currentTitle)) {
      lastSavedTitle = currentTitle;
    }
    var marker = PREFIX + msg.seq + ':' + msg.cmd + ':' + JSON.stringify(msg.args || {});
    document.title = marker;
    if (restoreTimer) clearTimeout(restoreTimer);
    restoreTimer = setTimeout(function () {
      if (document.title === marker) {
        document.title = lastSavedTitle || 'moyu';
      }
    }, 180);

    if (queue.length > 0) {
      pumpTimer = setTimeout(pump, 24);
    } else {
      pumpTimer = null;
    }
  }

  function sendNative(cmd, args) {
    if (!cmd || typeof cmd !== 'string') return;
    seq += 1;
    var cleanArgs = args && typeof args === 'object' ? args : {};
    if (queue.length > 0) {
      var tail = queue[queue.length - 1];
      if (tail && tail.cmd === cmd) {
        if (cmd === 'ball_move_quick_window') {
          tail.args = {
            dx: (Number(tail.args && tail.args.dx) || 0) + (Number(cleanArgs.dx) || 0),
            dy: (Number(tail.args && tail.args.dy) || 0) + (Number(cleanArgs.dy) || 0)
          };
          tail.seq = seq;
          if (!pumpTimer) {
            pump();
          }
          return;
        }
        if (cmd === 'ball_resize_quick_window') {
          tail.args = cleanArgs;
          tail.seq = seq;
          if (!pumpTimer) {
            pump();
          }
          return;
        }
      }
    }
    queue.push({ seq: seq, cmd: cmd, args: cleanArgs });
    if (!pumpTimer) {
      pump();
    }
  }

  var rawInvoke = null;
  function captureRawInvoke() {
    var fn = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
    if (typeof fn === 'function' && !fn.__moyuWrapped) {
      rawInvoke = fn;
    }
    return rawInvoke;
  }

  function isBridgeCmd(cmd) {
    return (
      typeof cmd === 'string' &&
      (cmd.indexOf('ball_') === 0 ||
        cmd === 'get_desktop_display' ||
        cmd === 'set_desktop_ui_scale')
    );
  }

  function bridgeInvoke(cmd, args) {
    var nativeFn = captureRawInvoke();
    if (typeof nativeFn === 'function') {
      try {
        return Promise.resolve(nativeFn(cmd, args)).catch(function () {
          if (isBridgeCmd(cmd)) {
            sendNative(cmd, args || {});
          }
          return null;
        });
      } catch (_err) {
        if (isBridgeCmd(cmd)) {
          sendNative(cmd, args || {});
        }
        return Promise.resolve(null);
      }
    }
    if (isBridgeCmd(cmd)) {
      sendNative(cmd, args || {});
    }
    return Promise.resolve(null);
  }
  bridgeInvoke.__moyuWrapped = true;

  function patchTauriGlobal() {
    var fn = captureRawInvoke();
    if (!fn) return;
    try {
      window.__TAURI__.core.invoke = bridgeInvoke;
    } catch (_err) {
      // Ignore frozen __TAURI__ objects
    }
  }

  patchTauriGlobal();
  if (!rawInvoke) {
    document.addEventListener('DOMContentLoaded', patchTauriGlobal, { once: true });
  }

  window.__MOYU_QUICK_BRIDGE__ = {
    send: sendNative,
    invoke: bridgeInvoke,
    emitFromNative: function (eventName, payload) {
      try {
        window.dispatchEvent(new CustomEvent(eventName, { detail: payload }));
      } catch (_err) {
        // Ignore
      }
    }
  };
})();
"#;

#[cfg(target_os = "macos")]
const MACOS_BALL_LEVEL: isize = 1000;
#[cfg(target_os = "macos")]
const MACOS_QUICK_LEVEL: isize = 1001;

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub(crate) enum QuickStage {
    List,
    Detail,
}

impl QuickStage {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            QuickStage::List => "list",
            QuickStage::Detail => "detail",
        }
    }

    pub(crate) fn from_str(raw: &str) -> Self {
        if raw.trim().eq_ignore_ascii_case("detail") {
            QuickStage::Detail
        } else {
            QuickStage::List
        }
    }
}

#[cfg(not(target_os = "linux"))]
#[derive(Copy, Clone, Debug)]
struct LogicalRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuickLayoutPayload {
    pub(crate) stage: String,
    pub(crate) expand_dir: String,
    pub(crate) anchor_v: String,
}

impl Default for QuickLayoutPayload {
    fn default() -> Self {
        Self {
            stage: "list".to_string(),
            expand_dir: "left".to_string(),
            anchor_v: "below".to_string(),
        }
    }
}

#[cfg(not(target_os = "linux"))]
struct QuickGeometry {
    rect: LogicalRect,
    layout: QuickLayoutPayload,
}

pub(crate) struct BallState {
    pub(crate) hub_url: String,
    shortcut: String,
    pub(crate) pid_file: PathBuf,
    pinned: AtomicBool,
    pub(crate) exiting: AtomicBool,
    pub(crate) pending_restart: AtomicBool,
    pub(crate) pending_restart_binary: Mutex<Option<PathBuf>>,
    last_quick_bridge_seq: AtomicU64,
    pub(crate) quick_stage: Mutex<QuickStage>,
    pub(crate) quick_layout: Mutex<QuickLayoutPayload>,
    blur_suppress_until: Mutex<Option<Instant>>,
    last_blur_hide_at: Mutex<Option<Instant>>,
    #[cfg(target_os = "macos")]
    prev_app_pid: Mutex<Option<i32>>,
    #[cfg(target_os = "linux")]
    pub(crate) quick_anchor_stage1_x: Mutex<Option<i32>>,
    pub(crate) last_ball_pos: Mutex<Option<(f64, f64)>>,
    pub(crate) last_quick_rect: Mutex<Option<(f64, f64, f64, f64)>>,
    pub(crate) display: Mutex<display::DesktopDisplayConfig>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BallRuntimeConfig {
    hub_url: String,
    shortcut: String,
    pinned: bool,
}

pub(crate) fn home_dir_path() -> PathBuf {
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(userprofile) = std::env::var("USERPROFILE") {
        let trimmed = userprofile.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    PathBuf::from(".")
}

fn expand_tilde(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return home_dir_path();
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        return home_dir_path().join(rest);
    }
    PathBuf::from(trimmed)
}

pub(crate) fn resolve_moyu_home() -> PathBuf {
    if let Ok(raw) = std::env::var("MOYU_HOME") {
        if !raw.trim().is_empty() {
            return expand_tilde(&raw);
        }
    }
    home_dir_path().join(".moyu")
}

pub(crate) fn resolve_config_path(moyu_home: &PathBuf) -> PathBuf {
    if let Ok(raw) = std::env::var("MOYU_CONFIG_FILE") {
        if !raw.trim().is_empty() {
            return expand_tilde(&raw);
        }
    }
    moyu_home.join("config.json")
}

pub(crate) fn read_config_json(config_path: &PathBuf) -> Option<Value> {
    let raw = fs::read_to_string(config_path).ok()?;
    serde_json::from_str::<Value>(&raw).ok()
}

fn read_saved_stage2_size() -> Option<(f64, f64)> {
    let config_path = resolve_config_path(&resolve_moyu_home());
    let cfg = read_config_json(&config_path)?;
    let size = cfg.get("ui")?.get("quickStage2Size")?.as_object()?;
    let w = size.get("width")?.as_f64()?;
    let h = size.get("height")?.as_f64()?;
    if w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 {
        Some((w, h))
    } else {
        None
    }
}

#[cfg(test)]
pub(crate) fn clamp_stage2_size(
    desired_w: f64,
    desired_h: f64,
    wa_w: f64,
    wa_h: f64,
) -> (f64, f64) {
    display::scaled_stage2_size(desired_w, desired_h, 1.0, wa_w, wa_h)
}

pub(crate) fn resolve_stage2_size_scaled(wa_w: f64, wa_h: f64, scale: f64) -> (f64, f64) {
    let (desired_w, desired_h) = read_saved_stage2_size().unwrap_or((QUICK_W2, QUICK_H2));
    display::scaled_stage2_size(desired_w, desired_h, scale, wa_w, wa_h)
}

pub(crate) fn short_build_commit(raw_commit: &str) -> String {
    let trimmed = raw_commit.trim();
    if trimmed.is_empty() {
        return "dev".to_string();
    }
    trimmed.chars().take(7).collect()
}

pub(crate) fn build_quick_url(hub_url: &str, build_commit: &str) -> String {
    let short = short_build_commit(build_commit);
    format!(
        "{}/studio/pstack/?mode=quick&shell=tauri&_v={}",
        hub_url.trim_end_matches('/'),
        short
    )
}

pub(crate) fn build_main_url(
    hub_url: &str,
    hash_route: Option<&str>,
    build_commit: &str,
) -> String {
    let short = short_build_commit(build_commit);
    let base = hub_url.trim_end_matches('/');
    let hash = match hash_route {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                "#/vault".to_string()
            } else if trimmed.starts_with('#') {
                trimmed.to_string()
            } else {
                format!("#/{}", trimmed.trim_start_matches('/'))
            }
        }
        None => "#/vault".to_string(),
    };
    format!("{base}/?_v={short}{hash}")
}

pub(crate) fn current_effective_ui_scale(app: &AppHandle) -> f64 {
    let state = app.state::<BallState>();
    state
        .display
        .lock()
        .map(|g| g.effective_scale())
        .unwrap_or(1.0)
}

pub(crate) fn current_display_status(app: &AppHandle) -> display::DesktopDisplayStatus {
    let moyu_home = resolve_moyu_home();
    let state = app.state::<BallState>();
    state
        .display
        .lock()
        .map(|g| g.to_status(&moyu_home))
        .unwrap_or_else(|_| display::DesktopDisplayConfig::default().to_status(&moyu_home))
}

fn reload_display_config_from_disk(app: &AppHandle) -> f64 {
    let moyu_home = resolve_moyu_home();
    if let Some(disk_cfg) = display::read_display_config(&moyu_home) {
        let state = app.state::<BallState>();
        let update = if let Ok(mut guard) = state.display.lock() {
            let prev_ui_scale = guard.ui_scale;
            let prev_effective = guard.effective_scale();
            guard.ui_scale = disk_cfg.ui_scale;
            if disk_cfg.auto_detected_scale > 1.0 {
                guard.auto_detected_scale = disk_cfg.auto_detected_scale;
            }
            let next_effective = guard.effective_scale();
            let changed = prev_ui_scale != guard.ui_scale
                || (prev_effective - next_effective).abs() > 0.001;
            let status = if changed {
                Some(guard.to_status(&moyu_home))
            } else {
                None
            };
            Some((next_effective, status))
        } else {
            None
        };
        if let Some((next_effective, changed_status)) = update {
            if let Some(status) = changed_status {
                emit_display_changed(app, &status);
                refresh_tray_menu_async(app);
            }
            return next_effective;
        }
    }
    current_effective_ui_scale(app)
}

pub(crate) fn apply_webview_zoom(win: &WebviewWindow, scale: f64) {
    let s = display::sanitize_effective_scale(scale);
    let _ = win.set_zoom(s);
}

pub(crate) fn emit_display_changed(app: &AppHandle, status: &display::DesktopDisplayStatus) {
    let payload_json = serde_json::to_string(status).ok();
    for label in ["quick", "main"] {
        let _ = app.emit_to(label, "ball:display-changed", status.clone());
        if let (Some(win), Some(json)) = (app.get_webview_window(label), payload_json.as_ref()) {
            let js = format!(
                "window.__MOYU_QUICK_BRIDGE__?.emitFromNative?.('moyu:display-changed', {json});"
            );
            let _ = win.eval(js);
        }
    }
}

fn refresh_tray_menu_async(app: &AppHandle) {
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let (Some(tray), Ok(menu)) = (
            app_handle.tray_by_id("moyu-tray"),
            build_app_menu(&app_handle),
        ) {
            let _ = tray.set_menu(Some(menu));
        }
    });
}

fn init_desktop_display(app: &AppHandle) {
    #[cfg(target_os = "linux")]
    let detected_auto = display::normalize_auto_scale(linux::detect_recommended_linux_ui_scale(app));
    #[cfg(not(target_os = "linux"))]
    let detected_auto = 1.0_f64;

    let moyu_home = resolve_moyu_home();
    let disk_cfg = display::read_display_config(&moyu_home);
    let needs_write = match &disk_cfg {
        None => true,
        Some(existing) => (existing.auto_detected_scale - detected_auto).abs() > 0.001,
    };

    let next_cfg = display::DesktopDisplayConfig {
        ui_scale: disk_cfg.and_then(|c| c.ui_scale),
        auto_detected_scale: detected_auto,
    };

    {
        let state = app.state::<BallState>();
        if let Ok(mut guard) = state.display.lock() {
            *guard = next_cfg.clone();
        };
    }

    if needs_write {
        let _ = display::write_display_config(&moyu_home, &next_cfg);
    }
}

pub(crate) fn set_desktop_ui_scale_impl(
    app: &AppHandle,
    ui_scale: Option<f64>,
) -> display::DesktopDisplayStatus {
    let normalized = ui_scale.and_then(display::normalize_ui_scale);
    let moyu_home = resolve_moyu_home();
    let (cfg_snapshot, status) = {
        let state = app.state::<BallState>();
        let mut guard = state.display.lock().unwrap_or_else(|e| e.into_inner());
        guard.ui_scale = normalized;
        (guard.clone(), guard.to_status(&moyu_home))
    };
    let _ = display::write_display_config(&moyu_home, &cfg_snapshot);

    let effective = status.effective_scale;
    if let Some(quick) = app.get_webview_window("quick") {
        apply_webview_zoom(&quick, effective);
    }
    if let Some(main_win) = app.get_webview_window("main") {
        apply_webview_zoom(&main_win, effective);
    }

    let current_stage = app
        .state::<BallState>()
        .quick_stage
        .lock()
        .map(|g| *g)
        .unwrap_or(QuickStage::List);
    #[cfg(target_os = "linux")]
    if let Ok(mut g) = app.state::<BallState>().quick_anchor_stage1_x.lock() {
        *g = None;
    };
    let _ = set_quick_stage_impl(app, current_stage.as_str());

    emit_display_changed(app, &status);
    refresh_tray_menu_async(app);
    status
}

pub(crate) fn step_desktop_ui_scale_impl(
    app: &AppHandle,
    delta: f64,
) -> display::DesktopDisplayStatus {
    let base = current_effective_ui_scale(app);
    let target = display::normalize_ui_scale(base + delta).unwrap_or(base);
    set_desktop_ui_scale_impl(app, Some(target))
}

fn clean_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn resolve_runtime_settings() -> (String, String, PathBuf) {
    let moyu_home = resolve_moyu_home();
    let cfg_path = resolve_config_path(&moyu_home);
    let cfg = read_config_json(&cfg_path);

    let hub_url = std::env::var("MOYU_BALL_HUB_URL")
        .ok()
        .and_then(|v| clean_url(&v))
        .or_else(|| {
            cfg.as_ref()
                .and_then(|c| c.get("ball"))
                .and_then(|b| b.get("hubUrl"))
                .and_then(|v| v.as_str())
                .and_then(clean_url)
        })
        .or_else(|| {
            std::env::var("MOYU_REMOTE")
                .ok()
                .and_then(|v| clean_url(&v))
        })
        .or_else(|| {
            cfg.as_ref()
                .and_then(|c| c.get("remote"))
                .and_then(|v| v.as_str())
                .and_then(clean_url)
        })
        .unwrap_or_else(|| DEFAULT_HUB_URL.to_string());

    let shortcut = std::env::var("MOYU_BALL_SHORTCUT")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            cfg.as_ref()
                .and_then(|c| c.get("ball"))
                .and_then(|b| b.get("shortcut"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| DEFAULT_SHORTCUT.to_string());

    let pid_file = moyu_home.join("ball.pid");
    (hub_url, shortcut, pid_file)
}

fn write_pid_file(pid_file: &PathBuf) {
    if let Some(parent) = pid_file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(pid_file, format!("{}\n", std::process::id()));
}

fn cleanup_pid_file(pid_file: &PathBuf) {
    if let Ok(contents) = fs::read_to_string(pid_file) {
        if contents.trim() == std::process::id().to_string() {
            let _ = fs::remove_file(pid_file);
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn safe_scale(scale: f64) -> f64 {
    if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    }
}

#[cfg(not(target_os = "linux"))]
fn clamp_range(val: f64, min: f64, max: f64) -> f64 {
    val.clamp(min, max.max(min))
}

#[cfg(not(target_os = "linux"))]
fn monitor_work_area_logical(mon: &Monitor) -> LogicalRect {
    let scale = safe_scale(mon.scale_factor());
    let wa = mon.work_area();
    LogicalRect {
        x: wa.position.x as f64 / scale,
        y: wa.position.y as f64 / scale,
        w: wa.size.width as f64 / scale,
        h: wa.size.height as f64 / scale,
    }
}

#[cfg(not(target_os = "linux"))]
fn active_monitor_for_ball(app: &AppHandle) -> Option<Monitor> {
    if let Some(ball) = app.get_webview_window("ball") {
        if let Ok(Some(mon)) = ball.current_monitor() {
            return Some(mon);
        }
    }
    if let Some(quick) = app.get_webview_window("quick") {
        if let Ok(Some(mon)) = quick.current_monitor() {
            return Some(mon);
        }
    }
    app.primary_monitor().ok().flatten()
}

#[cfg(not(target_os = "linux"))]
fn ball_pos_logical(app: &AppHandle, mon: Option<&Monitor>) -> (f64, f64) {
    let fallback_scale = mon.map(|m| safe_scale(m.scale_factor())).unwrap_or(1.0);
    if let Some(ball) = app.get_webview_window("ball") {
        if let Ok(pos) = ball.outer_position() {
            let scale = ball
                .scale_factor()
                .map(safe_scale)
                .unwrap_or(fallback_scale);
            return (pos.x as f64 / scale, pos.y as f64 / scale);
        }
    }
    if let Ok(guard) = app.state::<BallState>().last_ball_pos.lock() {
        if let Some(pos) = *guard {
            return pos;
        }
    }
    if let Some(m) = mon {
        let wa = monitor_work_area_logical(m);
        return (
            (wa.x + wa.w - BALL_WIN_SIZE).max(wa.x),
            wa.y + ((wa.h - BALL_WIN_SIZE) * 0.28).max(0.0),
        );
    }
    (100.0, 100.0)
}

#[cfg(not(target_os = "linux"))]
fn apply_ball_position_logical(app: &AppHandle, ball: &WebviewWindow, x: f64, y: f64) {
    if let Ok(mut guard) = app.state::<BallState>().last_ball_pos.lock() {
        *guard = Some((x, y));
    }
    #[cfg(target_os = "macos")]
    {
        macos::set_macos_window_frame(ball, x, y, BALL_WIN_SIZE, BALL_WIN_SIZE);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = ball.set_position(LogicalPosition::new(x, y));
    }
}

fn reassert_ball_overlay(app: &AppHandle) {
    #[cfg(target_os = "linux")]
    {
        linux::reassert_ball_overlay_linux(app);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let Some(ball) = app.get_webview_window("ball") else {
            return;
        };
        #[cfg(target_os = "macos")]
        {
            macos::apply_macos_overlay(&ball, MACOS_BALL_LEVEL, true);
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = ball.set_always_on_top(true);
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn position_ball_initial(app: &AppHandle, ball: &WebviewWindow) {
    let mon = ball
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(mon) = mon else {
        return;
    };
    let wa = monitor_work_area_logical(&mon);
    let x = (wa.x + wa.w - BALL_WIN_SIZE).max(wa.x);
    let y = clamp_range(
        wa.y + (wa.h - BALL_WIN_SIZE) * 0.28,
        wa.y,
        wa.y + wa.h - BALL_WIN_SIZE,
    );
    apply_ball_position_logical(app, ball, x, y);
}

fn snap_ball_to_edge(app: &AppHandle) {
    #[cfg(target_os = "linux")]
    {
        linux::snap_ball_to_edge_linux(app);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let Some(ball) = app.get_webview_window("ball") else {
            return;
        };
        let mon = ball
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| app.primary_monitor().ok().flatten());
        let Some(mon) = mon else {
            return;
        };
        let wa = monitor_work_area_logical(&mon);
        let (ball_x, ball_y) = ball_pos_logical(app, Some(&mon));

        let orb_left = ball_x + ORB_INSET;
        let orb_right = ball_x + ORB_INSET + ORB_DIAMETER;
        let dist_left = orb_left - wa.x;
        let dist_right = (wa.x + wa.w) - orb_right;

        let left_snap_x = wa.x;
        let right_snap_x = (wa.x + wa.w - BALL_WIN_SIZE).max(wa.x);

        let target_x = if dist_left <= ORB_SNAP_THRESHOLD && dist_left <= dist_right {
            left_snap_x
        } else if dist_right <= ORB_SNAP_THRESHOLD {
            right_snap_x
        } else {
            clamp_range(ball_x, left_snap_x, right_snap_x)
        };
        let target_y = clamp_range(ball_y, wa.y, wa.y + wa.h - BALL_WIN_SIZE);

        apply_ball_position_logical(app, &ball, target_x, target_y);
        reassert_ball_overlay(app);
    }
}

#[cfg(not(target_os = "linux"))]
fn compute_quick_geometry_with_size_scaled(
    wa: LogicalRect,
    ball_x: f64,
    ball_y: f64,
    stage: QuickStage,
    stage2_css_size: (f64, f64),
    scale: f64,
) -> QuickGeometry {
    let s = display::sanitize_effective_scale(scale);
    let (w1, h1) = display::scaled_stage1_size(s, wa.w, wa.h);
    let (w2, h2) =
        display::scaled_stage2_size(stage2_css_size.0, stage2_css_size.1, s, wa.w, wa.h);
    let bleed = (QUICK_BLEED * s).round();
    let gap = (QUICK_GAP * s).round();

    let orb_x = ball_x + ORB_INSET;
    let orb_y = ball_y + ORB_INSET;
    let orb_cx = orb_x + ORB_DIAMETER / 2.0;
    let orb_top = orb_y;
    let orb_bottom = orb_y + ORB_DIAMETER;

    let sidebar_win_x = clamp_range(orb_cx - w1 / 2.0, wa.x, wa.x + wa.w - w1);

    let below_top_y = orb_bottom + gap - bleed;
    let fits_below = below_top_y + h1 <= wa.y + wa.h;
    let (anchor_v, stage1_y) = if fits_below {
        (
            "below",
            clamp_range(below_top_y, wa.y, wa.y + wa.h - h1),
        )
    } else {
        let above_y = orb_top - gap + bleed - h1;
        ("above", clamp_range(above_y, wa.y, wa.y + wa.h - h1))
    };

    let right_room = (wa.x + wa.w) - (sidebar_win_x + w1);
    let delta_w = w2 - w1;
    let (expand_dir, stage2_x) = if right_room < delta_w || orb_cx >= wa.x + wa.w / 2.0 {
        let right_edge = sidebar_win_x + w1;
        (
            "left",
            clamp_range(right_edge - w2, wa.x, wa.x + wa.w - w2),
        )
    } else {
        (
            "right",
            clamp_range(sidebar_win_x, wa.x, wa.x + wa.w - w2),
        )
    };

    let stage2_y = if anchor_v == "below" {
        clamp_range(below_top_y, wa.y, wa.y + wa.h - h2)
    } else {
        let above_y2 = orb_top - gap + bleed - h2;
        clamp_range(above_y2, wa.y, wa.y + wa.h - h2)
    };

    let rect = match stage {
        QuickStage::List => LogicalRect {
            x: sidebar_win_x,
            y: stage1_y,
            w: w1,
            h: h1,
        },
        QuickStage::Detail => LogicalRect {
            x: stage2_x,
            y: stage2_y,
            w: w2,
            h: h2,
        },
    };

    QuickGeometry {
        rect,
        layout: QuickLayoutPayload {
            stage: stage.as_str().to_string(),
            expand_dir: expand_dir.to_string(),
            anchor_v: anchor_v.to_string(),
        },
    }
}

#[cfg(all(test, not(target_os = "linux")))]
fn compute_quick_geometry_with_size(
    wa: LogicalRect,
    ball_x: f64,
    ball_y: f64,
    stage: QuickStage,
    stage2_size: (f64, f64),
) -> QuickGeometry {
    compute_quick_geometry_with_size_scaled(wa, ball_x, ball_y, stage, stage2_size, 1.0)
}

#[cfg(not(target_os = "linux"))]
fn compute_quick_geometry_for_app(app: &AppHandle, stage: QuickStage) -> QuickGeometry {
    let scale = current_effective_ui_scale(app);
    let Some(mon) = active_monitor_for_ball(app) else {
        let (w1, h1) = display::scaled_stage1_size(scale, 1440.0, 900.0);
        let (w2, h2) = resolve_stage2_size_scaled(1440.0, 900.0, scale);
        let rect = match stage {
            QuickStage::List => LogicalRect {
                x: 80.0,
                y: 80.0,
                w: w1,
                h: h1,
            },
            QuickStage::Detail => LogicalRect {
                x: 80.0,
                y: 80.0,
                w: w2,
                h: h2,
            },
        };
        return QuickGeometry {
            rect,
            layout: QuickLayoutPayload {
                stage: stage.as_str().to_string(),
                ..QuickLayoutPayload::default()
            },
        };
    };

    let wa = monitor_work_area_logical(&mon);
    let stage2_css = read_saved_stage2_size().unwrap_or((QUICK_W2, QUICK_H2));
    let (ball_x, ball_y) = ball_pos_logical(app, Some(&mon));
    compute_quick_geometry_with_size_scaled(wa, ball_x, ball_y, stage, stage2_css, scale)
}

pub(crate) fn store_last_quick_rect(app: &AppHandle, x: f64, y: f64, w: f64, h: f64) {
    let state = app.state::<BallState>();
    if let Ok(mut guard) = state.last_quick_rect.lock() {
        *guard = Some((x, y, w, h));
    };
}

#[cfg(not(target_os = "linux"))]
fn apply_quick_frame(quick: &WebviewWindow, rect: LogicalRect) {
    #[cfg(target_os = "macos")]
    {
        macos::set_macos_window_frame(quick, rect.x, rect.y, rect.w, rect.h);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = quick.set_size(LogicalSize::new(rect.w, rect.h));
        let _ = quick.set_position(LogicalPosition::new(rect.x, rect.y));
    }
}

#[cfg(not(target_os = "linux"))]
fn current_quick_rect_non_linux(app: &AppHandle, quick: &WebviewWindow) -> LogicalRect {
    let state = app.state::<BallState>();
    if let Ok(guard) = state.last_quick_rect.lock() {
        if let Some((x, y, w, h)) = *guard {
            return LogicalRect { x, y, w, h };
        }
    };
    let scale = quick.scale_factor().map(safe_scale).unwrap_or(1.0);
    if let (Ok(pos), Ok(size)) = (quick.outer_position(), quick.outer_size()) {
        return LogicalRect {
            x: pos.x as f64 / scale,
            y: pos.y as f64 / scale,
            w: size.width as f64 / scale,
            h: size.height as f64 / scale,
        };
    }
    let stage = state
        .quick_stage
        .lock()
        .map(|g| *g)
        .unwrap_or(QuickStage::List);
    compute_quick_geometry_for_app(app, stage).rect
}

#[cfg(not(target_os = "linux"))]
fn quick_work_area_non_linux(app: &AppHandle, quick: &WebviewWindow) -> LogicalRect {
    let mon = quick
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| active_monitor_for_ball(app));
    if let Some(m) = mon {
        monitor_work_area_logical(&m)
    } else {
        LogicalRect {
            x: 0.0,
            y: 0.0,
            w: 1440.0,
            h: 900.0,
        }
    }
}

pub(crate) fn suppress_blur_for(app: &AppHandle, ms: u64) {
    let state = app.state::<BallState>();
    if let Ok(mut guard) = state.blur_suppress_until.lock() {
        *guard = Some(Instant::now() + Duration::from_millis(ms));
    };
}

pub(crate) fn emit_quick_layout(app: &AppHandle, layout: &QuickLayoutPayload) {
    let _ = app.emit_to("quick", "ball:quick-layout", layout.clone());
    if let (Some(quick), Ok(payload_json)) = (
        app.get_webview_window("quick"),
        serde_json::to_string(layout),
    ) {
        let js = format!(
            "window.__MOYU_QUICK_BRIDGE__?.emitFromNative?.('moyu:quick-layout', {});",
            payload_json
        );
        let _ = quick.eval(js);
    }
}

pub(crate) fn emit_quick_reset(app: &AppHandle) {
    let _ = app.emit_to("quick", "ball:quick-reset", ());
    if let Some(quick) = app.get_webview_window("quick") {
        let _ = quick.eval("window.__MOYU_QUICK_BRIDGE__?.emitFromNative?.('moyu:quick-reset', null);");
    }
}

fn set_quick_stage_impl(app: &AppHandle, stage: &str) -> QuickLayoutPayload {
    let next_stage = QuickStage::from_str(stage);
    let state = app.state::<BallState>();
    if let Ok(mut guard) = state.quick_stage.lock() {
        *guard = next_stage;
    }

    suppress_blur_for(app, BLUR_SUPPRESS_RESIZE_MS);

    #[cfg(target_os = "linux")]
    {
        linux::resize_quick_stage_linux(app, next_stage)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let geom = compute_quick_geometry_for_app(app, next_stage);
        if let Ok(mut layout) = state.quick_layout.lock() {
            *layout = geom.layout.clone();
        }
        store_last_quick_rect(app, geom.rect.x, geom.rect.y, geom.rect.w, geom.rect.h);

        if let Some(quick) = app.get_webview_window("quick") {
            apply_quick_frame(&quick, geom.rect);
            #[cfg(target_os = "macos")]
            macos::apply_macos_overlay(&quick, MACOS_QUICK_LEVEL, true);
            #[cfg(not(target_os = "macos"))]
            let _ = quick.set_always_on_top(true);

            emit_quick_layout(app, &geom.layout);
        }

        geom.layout
    }
}

fn get_quick_layout_impl(app: &AppHandle) -> QuickLayoutPayload {
    let state = app.state::<BallState>();
    let current_stage = state
        .quick_stage
        .lock()
        .map(|g| *g)
        .unwrap_or(QuickStage::List);
    #[cfg(target_os = "linux")]
    {
        linux::get_quick_layout_linux(app, current_stage)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let geom = compute_quick_geometry_for_app(app, current_stage);
        if let Ok(mut layout) = state.quick_layout.lock() {
            *layout = geom.layout.clone();
        }
        geom.layout
    }
}

fn notify_copied_impl(app: &AppHandle, pinned: Option<bool>) {
    let state = app.state::<BallState>();
    let _ = app.emit_to("ball", "ball:copied-pulse", ());
    let _ = app.emit_to("ball", "ball:copied", ());
    let keep_open = pinned.unwrap_or_else(|| state.pinned.load(Ordering::SeqCst));
    if !keep_open {
        hide_quick_window(app, true);
    }
}

fn set_pinned_impl(app: &AppHandle, pinned: bool) {
    let state = app.state::<BallState>();
    state.pinned.store(pinned, Ordering::SeqCst);
}

fn move_quick_window_impl(app: &AppHandle, dx: f64, dy: f64) {
    if !dx.is_finite() || !dy.is_finite() {
        return;
    }
    suppress_blur_for(app, BLUR_SUPPRESS_RESIZE_MS);

    #[cfg(target_os = "linux")]
    {
        linux::move_quick_window_linux(app, dx, dy);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let Some(quick) = app.get_webview_window("quick") else {
            return;
        };
        let cur = current_quick_rect_non_linux(app, &quick);
        let wa = quick_work_area_non_linux(app, &quick);
        let next = LogicalRect {
            x: clamp_range(cur.x + dx, wa.x, wa.x + wa.w - cur.w),
            y: clamp_range(cur.y + dy, wa.y, wa.y + wa.h - cur.h),
            w: cur.w,
            h: cur.h,
        };
        store_last_quick_rect(app, next.x, next.y, next.w, next.h);
        apply_quick_frame(&quick, next);
    }
}

fn resize_quick_window_impl(app: &AppHandle, width: f64, height: f64, anchor_right: bool) {
    if !width.is_finite() || !height.is_finite() {
        return;
    }
    suppress_blur_for(app, BLUR_SUPPRESS_RESIZE_MS);

    #[cfg(target_os = "linux")]
    {
        linux::resize_quick_window_linux(app, width, height, anchor_right);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let Some(quick) = app.get_webview_window("quick") else {
            return;
        };
        let cur = current_quick_rect_non_linux(app, &quick);
        let wa = quick_work_area_non_linux(app, &quick);
        let scale = current_effective_ui_scale(app);
        let (new_w, new_h) = display::scaled_stage2_size(width, height, scale, wa.w, wa.h);
        let raw_x = if anchor_right {
            cur.x + cur.w - new_w
        } else {
            cur.x
        };
        let next = LogicalRect {
            x: clamp_range(raw_x, wa.x, wa.x + wa.w - new_w),
            y: clamp_range(cur.y, wa.y, wa.y + wa.h - new_h),
            w: new_w,
            h: new_h,
        };
        store_last_quick_rect(app, next.x, next.y, next.w, next.h);
        apply_quick_frame(&quick, next);
    }
}

fn parse_quick_bridge_title(title: &str) -> Option<(u64, &str, &str)> {
    let rest = title.strip_prefix(QUICK_BRIDGE_PREFIX)?;
    let (seq_raw, after_seq) = rest.split_once(':')?;
    let seq = seq_raw.parse::<u64>().ok()?;
    let (cmd, payload_raw) = after_seq.split_once(':')?;
    Some((seq, cmd, payload_raw))
}

fn handle_quick_bridge_title(webview_win: &WebviewWindow, title: &str) {
    let Some((seq, cmd, payload_raw)) = parse_quick_bridge_title(title) else {
        return;
    };
    let app = webview_win.app_handle();
    let state = app.state::<BallState>();
    if state.last_quick_bridge_seq.swap(seq, Ordering::SeqCst) == seq {
        return;
    }

    let args: Value = serde_json::from_str(payload_raw).unwrap_or(Value::Null);
    match cmd {
        "ball_set_quick_stage" => {
            let stage = args
                .get("stage")
                .and_then(|v| v.as_str())
                .unwrap_or("list");
            let _ = set_quick_stage_impl(app, stage);
        }
        "ball_get_quick_layout" => {
            let layout = get_quick_layout_impl(app);
            emit_quick_layout(app, &layout);
        }
        "ball_notify_copied" => {
            let pinned = args.get("pinned").and_then(|v| v.as_bool());
            notify_copied_impl(app, pinned);
        }
        "ball_set_pinned" => {
            if let Some(pinned) = args.get("pinned").and_then(|v| v.as_bool()) {
                set_pinned_impl(app, pinned);
            }
        }
        "ball_hide_quick" => {
            hide_quick_window(app, true);
        }
        "ball_move_quick_window" => {
            let dx = args.get("dx").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let dy = args.get("dy").and_then(|v| v.as_f64()).unwrap_or(0.0);
            move_quick_window_impl(app, dx, dy);
        }
        "ball_resize_quick_window" => {
            if let (Some(width), Some(height)) = (
                args.get("width").and_then(|v| v.as_f64()),
                args.get("height").and_then(|v| v.as_f64()),
            ) {
                let anchor_right = args
                    .get("anchorRight")
                    .or_else(|| args.get("anchor_right"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                resize_quick_window_impl(app, width, height, anchor_right);
            }
        }
        "get_desktop_display" => {
            let status = current_display_status(app);
            emit_display_changed(app, &status);
        }
        "set_desktop_ui_scale" => {
            if let Some(delta) = args.get("delta").and_then(|v| v.as_f64()) {
                let _ = step_desktop_ui_scale_impl(app, delta);
            } else {
                let ui_scale = args
                    .get("uiScale")
                    .or_else(|| args.get("ui_scale"))
                    .and_then(|v| v.as_f64());
                let _ = set_desktop_ui_scale_impl(app, ui_scale);
            }
        }
        _ => {}
    }
}

fn is_blur_suppressed(app: &AppHandle) -> bool {
    let state = app.state::<BallState>();
    let Ok(guard) = state.blur_suppress_until.lock() else {
        return false;
    };
    matches!(*guard, Some(until) if Instant::now() < until)
}

fn create_ball_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(win) = app.get_webview_window("ball") {
        return Some(win);
    }
    let builder = WebviewWindowBuilder::new(app, "ball", WebviewUrl::App("ball.html".into()))
        .title("moyu")
        .inner_size(BALL_WIN_SIZE, BALL_WIN_SIZE)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .accept_first_mouse(true)
        .background_color(Color(0, 0, 0, 0))
        .focused(false);
    #[cfg(target_os = "linux")]
    let builder = builder.focusable(false).visible(false);
    #[cfg(not(target_os = "linux"))]
    let builder = builder.visible(true);

    let win = builder
        .on_page_load(|webview_win, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                #[cfg(target_os = "macos")]
                macos::apply_macos_overlay(&webview_win, MACOS_BALL_LEVEL, true);
                #[cfg(target_os = "linux")]
                linux::reassert_ball_overlay_linux(webview_win.app_handle());
                #[cfg(not(any(target_os = "macos", target_os = "linux")))]
                let _ = webview_win.set_always_on_top(true);
            }
        })
        .build()
        .ok()?;

    #[cfg(target_os = "macos")]
    {
        position_ball_initial(app, &win);
        macos::apply_macos_overlay(&win, MACOS_BALL_LEVEL, true);
    }
    #[cfg(target_os = "linux")]
    {
        linux::configure_ball_window(app, &win);
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        position_ball_initial(app, &win);
    }
    Some(win)
}

fn ensure_quick_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(win) = app.get_webview_window("quick") {
        return Some(win);
    }
    let state = app.state::<BallState>();
    let target = build_quick_url(&state.hub_url, updater::BUILD_COMMIT);
    let parsed_url = Url::parse(&target).ok()?;
    let scale = current_effective_ui_scale(app);
    let (init_w, init_h) = display::scaled_stage1_size(scale, 0.0, 0.0);

    let win = WebviewWindowBuilder::new(app, "quick", WebviewUrl::External(parsed_url))
        .title("moyu")
        .inner_size(init_w, init_h)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .accept_first_mouse(true)
        .background_color(Color(0, 0, 0, 0))
        .focused(false)
        .visible(false)
        .initialization_script(QUICK_BRIDGE_INIT_SCRIPT)
        .on_document_title_changed(|webview_win, title| {
            handle_quick_bridge_title(&webview_win, &title);
        })
        .on_page_load(|webview_win, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                #[cfg(target_os = "macos")]
                macos::apply_macos_overlay(&webview_win, MACOS_QUICK_LEVEL, true);
                #[cfg(target_os = "linux")]
                linux::reassert_quick_overlay_linux(&webview_win);
                #[cfg(not(any(target_os = "macos", target_os = "linux")))]
                let _ = webview_win.set_always_on_top(true);

                let app_handle = webview_win.app_handle();
                let current_scale = current_effective_ui_scale(app_handle);
                apply_webview_zoom(&webview_win, current_scale);
                if let Ok(layout) = app_handle.state::<BallState>().quick_layout.lock() {
                    emit_quick_layout(app_handle, &layout);
                };
                emit_display_changed(app_handle, &current_display_status(app_handle));
            }
        })
        .build()
        .ok()?;

    apply_webview_zoom(&win, scale);
    #[cfg(target_os = "macos")]
    macos::apply_macos_overlay(&win, MACOS_QUICK_LEVEL, true);
    #[cfg(target_os = "linux")]
    linux::configure_quick_window(app, &win);
    Some(win)
}

fn show_quick_window(app: &AppHandle) {
    let Some(quick) = ensure_quick_window(app) else {
        return;
    };
    let effective_scale = reload_display_config_from_disk(app);
    apply_webview_zoom(&quick, effective_scale);

    #[cfg(target_os = "macos")]
    {
        if let Some(pid) = macos::capture_frontmost_non_self_pid() {
            if let Ok(mut guard) = app.state::<BallState>().prev_app_pid.lock() {
                *guard = Some(pid);
            };
        }
    }

    let state = app.state::<BallState>();
    if let Ok(mut stage) = state.quick_stage.lock() {
        *stage = QuickStage::List;
    }
    if let Ok(mut blur_ts) = state.last_blur_hide_at.lock() {
        *blur_ts = None;
    }

    suppress_blur_for(app, BLUR_SUPPRESS_SHOW_MS);

    #[cfg(target_os = "linux")]
    {
        linux::show_and_position_quick_linux(app, &quick);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let geom = compute_quick_geometry_for_app(app, QuickStage::List);
        if let Ok(mut layout) = state.quick_layout.lock() {
            *layout = geom.layout.clone();
        }
        store_last_quick_rect(app, geom.rect.x, geom.rect.y, geom.rect.w, geom.rect.h);

        apply_quick_frame(&quick, geom.rect);

        #[cfg(target_os = "macos")]
        {
            macos::apply_macos_overlay(&quick, MACOS_QUICK_LEVEL, true);
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = quick.set_always_on_top(true);
        }
        reassert_ball_overlay(app);

        emit_quick_reset(app);
        emit_quick_layout(app, &geom.layout);
        let _ = app.emit_to("ball", "ball:quick-visibility", true);

        let _ = quick.show();
        let _ = quick.set_focus();
    }
}

fn hide_quick_window(app: &AppHandle, restore_focus: bool) {
    #[cfg(target_os = "linux")]
    {
        let _ = restore_focus;
        linux::hide_quick_linux(app);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let state = app.state::<BallState>();
        if let Some(quick) = app.get_webview_window("quick") {
            let _ = quick.hide();
            if let Ok(mut stage) = state.quick_stage.lock() {
                *stage = QuickStage::List;
            }
            let geom = compute_quick_geometry_for_app(app, QuickStage::List);
            if let Ok(mut layout) = state.quick_layout.lock() {
                *layout = geom.layout.clone();
            }
            store_last_quick_rect(app, geom.rect.x, geom.rect.y, geom.rect.w, geom.rect.h);
            apply_quick_frame(&quick, geom.rect);
            emit_quick_reset(app);
            emit_quick_layout(app, &geom.layout);
        }

        let _ = app.emit_to("ball", "ball:quick-visibility", false);

        if restore_focus {
            #[cfg(target_os = "macos")]
            {
                if let Ok(mut guard) = state.prev_app_pid.lock() {
                    if let Some(pid) = guard.take() {
                        macos::activate_pid(app, pid);
                    }
                };
            }
        }

        reassert_ball_overlay(app);
        updater::maybe_apply_pending_restart(app);
    }
}

fn toggle_quick_window(app: &AppHandle) {
    if let Some(quick) = app.get_webview_window("quick") {
        if quick.is_visible().unwrap_or(false) {
            hide_quick_window(app, true);
            return;
        }
    }

    let state = app.state::<BallState>();
    if let Ok(mut guard) = state.last_blur_hide_at.lock() {
        if let Some(ts) = guard.take() {
            if ts.elapsed() < Duration::from_millis(BLUR_ORB_RACE_MS) {
                return;
            }
        }
    }

    show_quick_window(app);
}

fn open_main_window(app: &AppHandle, hash_route: Option<&str>) {
    let state = app.state::<BallState>();
    let target = build_main_url(&state.hub_url, hash_route, updater::BUILD_COMMIT);
    let Ok(parsed_url) = Url::parse(&target) else {
        return;
    };
    let scale = reload_display_config_from_disk(app);

    if let Some(win) = app.get_webview_window("main") {
        if hash_route.is_some() {
            let _ = win.navigate(parsed_url);
        }
        apply_webview_zoom(&win, scale);
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        reassert_ball_overlay(app);
        return;
    }

    if let Ok(win) = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed_url))
        .title("moyu")
        .inner_size(MAIN_W_LOGICAL, MAIN_H_LOGICAL)
        .min_inner_size(920.0, 620.0)
        .decorations(true)
        .resizable(true)
        .center()
        .initialization_script(QUICK_BRIDGE_INIT_SCRIPT)
        .on_document_title_changed(|webview_win, title| {
            handle_quick_bridge_title(&webview_win, &title);
        })
        .on_page_load(|webview_win, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                let app_handle = webview_win.app_handle();
                let current_scale = current_effective_ui_scale(app_handle);
                apply_webview_zoom(&webview_win, current_scale);
                emit_display_changed(app_handle, &current_display_status(app_handle));
            }
        })
        .build()
    {
        apply_webview_zoom(&win, scale);
        let _ = win.show();
        let _ = win.set_focus();
        reassert_ball_overlay(app);
    }
}

fn toggle_ball_visibility(app: &AppHandle) {
    if let Some(ball) = app.get_webview_window("ball") {
        if ball.is_visible().unwrap_or(true) {
            hide_quick_window(app, false);
            let _ = ball.hide();
        } else {
            #[cfg(target_os = "linux")]
            linux::show_ball_linux(app);
            #[cfg(not(target_os = "linux"))]
            {
                let _ = ball.show();
                reassert_ball_overlay(app);
            }
        }
    }
}

fn build_app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let disp = current_display_status(app);
    let eff_pct = (disp.effective_scale * 100.0).round() as i32;
    let auto_pct = (disp.auto_detected_scale * 100.0).round() as i32;

    let open_main = MenuItem::with_id(app, "open_main", "打开主界面", true, None::<&str>)?;
    let quick_copy = MenuItem::with_id(app, "quick_copy", "快速复制 Playbook", true, None::<&str>)?;
    let open_settings = MenuItem::with_id(app, "open_settings", "设置", true, None::<&str>)?;

    let scale_auto = CheckMenuItem::with_id(
        app,
        "scale_auto",
        format!("自动推荐 ({auto_pct}%)"),
        true,
        disp.is_auto,
        None::<&str>,
    )?;
    let scale_up = MenuItem::with_id(app, "scale_up", "界面放大 (+10%)", true, None::<&str>)?;
    let scale_down = MenuItem::with_id(app, "scale_down", "界面缩小 (-10%)", true, None::<&str>)?;
    let scale_100 = CheckMenuItem::with_id(
        app,
        "scale_100",
        "100%",
        true,
        !disp.is_auto && (disp.effective_scale - 1.0).abs() < 0.01,
        None::<&str>,
    )?;
    let scale_115 = CheckMenuItem::with_id(
        app,
        "scale_115",
        "115%",
        true,
        !disp.is_auto && (disp.effective_scale - 1.15).abs() < 0.01,
        None::<&str>,
    )?;
    let scale_125 = CheckMenuItem::with_id(
        app,
        "scale_125",
        "125%",
        true,
        !disp.is_auto && (disp.effective_scale - 1.25).abs() < 0.01,
        None::<&str>,
    )?;
    let scale_150 = CheckMenuItem::with_id(
        app,
        "scale_150",
        "150%",
        true,
        !disp.is_auto && (disp.effective_scale - 1.5).abs() < 0.01,
        None::<&str>,
    )?;
    let scale_175 = CheckMenuItem::with_id(
        app,
        "scale_175",
        "175%",
        true,
        !disp.is_auto && (disp.effective_scale - 1.75).abs() < 0.01,
        None::<&str>,
    )?;
    let scale_submenu = SubmenuBuilder::new(app, format!("界面缩放 ({eff_pct}%)"))
        .item(&scale_auto)
        .separator()
        .item(&scale_up)
        .item(&scale_down)
        .separator()
        .item(&scale_100)
        .item(&scale_115)
        .item(&scale_125)
        .item(&scale_150)
        .item(&scale_175)
        .build()?;

    let check_update = MenuItem::with_id(app, "check_update", "检查更新", true, None::<&str>)?;
    let toggle_ball = MenuItem::with_id(app, "toggle_ball", "显示/隐藏悬浮球", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;

    MenuBuilder::new(app)
        .item(&open_main)
        .item(&quick_copy)
        .item(&open_settings)
        .item(&scale_submenu)
        .item(&check_update)
        .separator()
        .item(&toggle_ball)
        .separator()
        .item(&quit)
        .build()
}

pub(crate) fn handle_menu_action(app: &AppHandle, id: &str) {
    match id {
        "open_main" => {
            hide_quick_window(app, false);
            open_main_window(app, None);
        }
        "quick_copy" => show_quick_window(app),
        "open_settings" => {
            hide_quick_window(app, false);
            open_main_window(app, Some("#/settings"));
        }
        "scale_auto" => {
            let _ = set_desktop_ui_scale_impl(app, None);
        }
        "scale_up" => {
            let _ = step_desktop_ui_scale_impl(app, display::UI_SCALE_STEP);
        }
        "scale_down" => {
            let _ = step_desktop_ui_scale_impl(app, -display::UI_SCALE_STEP);
        }
        "scale_100" => {
            let _ = set_desktop_ui_scale_impl(app, Some(1.0));
        }
        "scale_115" => {
            let _ = set_desktop_ui_scale_impl(app, Some(1.15));
        }
        "scale_125" => {
            let _ = set_desktop_ui_scale_impl(app, Some(1.25));
        }
        "scale_150" => {
            let _ = set_desktop_ui_scale_impl(app, Some(1.5));
        }
        "scale_175" => {
            let _ = set_desktop_ui_scale_impl(app, Some(1.75));
        }
        "check_update" => {
            updater::trigger_manual_update_check(app.clone());
        }
        "hide_ball" => {
            hide_quick_window(app, false);
            if let Some(ball) = app.get_webview_window("ball") {
                let _ = ball.hide();
            }
        }
        "toggle_ball" => toggle_ball_visibility(app),
        "quit" => {
            let state = app.state::<BallState>();
            state.exiting.store(true, Ordering::SeqCst);
            cleanup_pid_file(&state.pid_file);
            app.exit(0);
        }
        _ => {}
    }
}

#[tauri::command]
fn ball_toggle_quick(app: AppHandle) {
    toggle_quick_window(&app);
}

#[tauri::command]
fn ball_hide_quick(app: AppHandle) {
    hide_quick_window(&app, true);
}

#[tauri::command]
fn ball_prepare_drag(app: AppHandle) {
    if let Some(quick) = app.get_webview_window("quick") {
        if quick.is_visible().unwrap_or(false) {
            hide_quick_window(&app, false);
        }
    }
}

#[tauri::command]
fn ball_set_quick_stage(app: AppHandle, stage: String) -> QuickLayoutPayload {
    set_quick_stage_impl(&app, &stage)
}

#[tauri::command]
fn ball_get_quick_layout(app: AppHandle) -> QuickLayoutPayload {
    get_quick_layout_impl(&app)
}

#[tauri::command]
fn ball_open_main(app: AppHandle) {
    hide_quick_window(&app, false);
    open_main_window(&app, None);
}

#[tauri::command]
fn ball_open_settings(app: AppHandle) {
    hide_quick_window(&app, false);
    open_main_window(&app, Some("#/settings"));
}

#[tauri::command]
fn ball_notify_copied(
    app: AppHandle,
    _text: Option<String>,
    _playbook_id: Option<String>,
    _node_id: Option<String>,
    pinned: Option<bool>,
) {
    notify_copied_impl(&app, pinned);
}

#[tauri::command]
fn ball_set_pinned(app: AppHandle, pinned: bool) {
    set_pinned_impl(&app, pinned);
}

#[tauri::command]
fn ball_move_quick_window(app: AppHandle, dx: f64, dy: f64) {
    move_quick_window_impl(&app, dx, dy);
}

#[tauri::command]
fn ball_resize_quick_window(app: AppHandle, width: f64, height: f64, anchor_right: bool) {
    resize_quick_window_impl(&app, width, height, anchor_right);
}

#[tauri::command]
fn ball_start_drag(app: AppHandle) -> bool {
    #[cfg(target_os = "linux")]
    {
        linux::start_ball_drag(&app)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        false
    }
}

#[tauri::command]
fn ball_snap_edge(app: AppHandle) {
    snap_ball_to_edge(&app);
}

#[tauri::command]
fn ball_show_menu(app: AppHandle, x: Option<f64>, y: Option<f64>) {
    #[cfg(target_os = "linux")]
    {
        let _ = (x, y);
        linux::popup_ball_context_menu(&app);
    }
    #[cfg(not(target_os = "linux"))]
    {
        if let Some(ball) = app.get_webview_window("ball") {
            if let Ok(menu) = build_app_menu(&app) {
                let anchor_x = x.unwrap_or(BALL_WIN_SIZE / 2.0);
                let anchor_y = y.unwrap_or(BALL_WIN_SIZE / 2.0);
                let _ = ball.popup_menu_at(&menu, LogicalPosition::new(anchor_x, anchor_y));
            }
        }
    }
}

#[tauri::command]
fn ball_get_config(app: AppHandle) -> BallRuntimeConfig {
    let state = app.state::<BallState>();
    BallRuntimeConfig {
        hub_url: state.hub_url.clone(),
        shortcut: state.shortcut.clone(),
        pinned: state.pinned.load(Ordering::SeqCst),
    }
}

#[tauri::command]
fn get_desktop_display(app: AppHandle) -> display::DesktopDisplayStatus {
    current_display_status(&app)
}

#[tauri::command]
fn set_desktop_ui_scale(
    app: AppHandle,
    ui_scale: Option<f64>,
    delta: Option<f64>,
) -> display::DesktopDisplayStatus {
    if let Some(step) = delta.filter(|d| d.is_finite() && *d != 0.0) {
        step_desktop_ui_scale_impl(&app, step)
    } else {
        set_desktop_ui_scale_impl(&app, ui_scale)
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let (hub_url, shortcut, pid_file) = resolve_runtime_settings();
    let pid_file_for_run = pid_file.clone();
    let initial_display = display::read_display_config(&resolve_moyu_home()).unwrap_or_default();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(BallState {
            hub_url,
            shortcut,
            pid_file,
            pinned: AtomicBool::new(false),
            exiting: AtomicBool::new(false),
            pending_restart: AtomicBool::new(false),
            pending_restart_binary: Mutex::new(None),
            last_quick_bridge_seq: AtomicU64::new(0),
            quick_stage: Mutex::new(QuickStage::List),
            quick_layout: Mutex::new(QuickLayoutPayload::default()),
            blur_suppress_until: Mutex::new(None),
            last_blur_hide_at: Mutex::new(None),
            #[cfg(target_os = "macos")]
            prev_app_pid: Mutex::new(None),
            #[cfg(target_os = "linux")]
            quick_anchor_stage1_x: Mutex::new(None),
            last_ball_pos: Mutex::new(None),
            last_quick_rect: Mutex::new(None),
            display: Mutex::new(initial_display),
        })
        .invoke_handler(tauri::generate_handler![
            ball_toggle_quick,
            ball_hide_quick,
            ball_prepare_drag,
            ball_start_drag,
            ball_set_quick_stage,
            ball_get_quick_layout,
            ball_open_main,
            ball_open_settings,
            ball_notify_copied,
            ball_set_pinned,
            ball_move_quick_window,
            ball_resize_quick_window,
            ball_snap_edge,
            ball_show_menu,
            ball_get_config,
            get_desktop_display,
            set_desktop_ui_scale,
        ])
        .on_window_event(|window, event| {
            let label = window.label();
            match event {
                WindowEvent::Focused(false) if label == "quick" => {
                    let app = window.app_handle();
                    if is_blur_suppressed(app) || !window.is_visible().unwrap_or(false) {
                        return;
                    }
                    let state = app.state::<BallState>();
                    if !state.pinned.load(Ordering::SeqCst) {
                        if let Ok(mut guard) = state.last_blur_hide_at.lock() {
                            *guard = Some(Instant::now());
                        }
                        hide_quick_window(app, false);
                    }
                }
                WindowEvent::CloseRequested { api, .. } if label == "main" || label == "quick" => {
                    let app = window.app_handle();
                    let state = app.state::<BallState>();
                    if !state.exiting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        if label == "quick" {
                            hide_quick_window(app, true);
                        } else {
                            let _ = window.hide();
                            updater::maybe_apply_pending_restart(app);
                        }
                    }
                }
                _ => {}
            }
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }

            let handle = app.handle();
            {
                let state = handle.state::<BallState>();
                write_pid_file(&state.pid_file);
            }

            let _ball = create_ball_window(handle);
            init_desktop_display(handle);
            let _quick = ensure_quick_window(handle);

            let tray_menu = build_app_menu(handle)?;
            let mut tray_builder = TrayIconBuilder::with_id("moyu-tray")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .tooltip("moyu — 单击快速复制 · 右键菜单")
                .on_tray_icon_event(|tray, event| match event {
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } => {
                        toggle_quick_window(tray.app_handle());
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _tray = tray_builder.build(app)?;

            app.on_menu_event(|app_handle, event| {
                handle_menu_action(app_handle, event.id().as_ref());
            });

            let shortcut_str = {
                let state = handle.state::<BallState>();
                state.shortcut.clone()
            };
            if let Err(err) =
                app.global_shortcut()
                    .on_shortcut(shortcut_str.as_str(), |app_handle, _shortcut, event| {
                        if event.state == ShortcutState::Pressed {
                            toggle_quick_window(app_handle);
                        }
                    })
            {
                eprintln!(
                    "[moyu] Warning: failed to register global shortcut '{}': {}",
                    shortcut_str, err
                );
            }

            updater::start_background_updater(handle.clone());

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building moyu application");

    app.run(move |_app_handle, event| match event {
        RunEvent::Exit => {
            cleanup_pid_file(&pid_file_for_run);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::{
        build_main_url, build_quick_url, clamp_stage2_size, parse_quick_bridge_title, QUICK_H2,
        QUICK_W2,
    };
    #[cfg(not(target_os = "linux"))]
    use super::{
        compute_quick_geometry_with_size, compute_quick_geometry_with_size_scaled, LogicalRect,
        QuickStage,
    };
    use serde_json::Value;
    use tauri::utils::url::UrlPattern;

    #[test]
    fn builds_cache_busted_quick_and_main_urls() {
        assert_eq!(
            build_quick_url("http://127.0.0.1:3847/", "abcdef0123456789"),
            "http://127.0.0.1:3847/studio/pstack/?mode=quick&shell=tauri&_v=abcdef0"
        );
        assert_eq!(
            build_main_url("http://127.0.0.1:3847/", None, "abcdef0123456789"),
            "http://127.0.0.1:3847/?_v=abcdef0#/vault"
        );
        assert_eq!(
            build_main_url("https://mac-mini.ts.net:3847", Some("#/settings"), "dev"),
            "https://mac-mini.ts.net:3847/?_v=dev#/settings"
        );
    }

    #[test]
    fn parses_quick_bridge_title_and_ignores_regular_titles() {
        assert_eq!(parse_quick_bridge_title("moyu"), None);
        assert_eq!(parse_quick_bridge_title("__MOYU_IPC__:bad:cmd:{}"), None);
        assert_eq!(
            parse_quick_bridge_title(r#"__MOYU_IPC__:12:ball_set_quick_stage:{"stage":"detail"}"#),
            Some((12, "ball_set_quick_stage", r#"{"stage":"detail"}"#))
        );
        assert_eq!(
            parse_quick_bridge_title(
                r#"__MOYU_IPC__:15:ball_resize_quick_window:{"width":960,"height":620,"anchorRight":true}"#
            ),
            Some((
                15,
                "ball_resize_quick_window",
                r#"{"width":960,"height":620,"anchorRight":true}"#
            ))
        );
        assert_eq!(
            parse_quick_bridge_title(r#"__MOYU_IPC__:16:ball_move_quick_window:{"dx":-20,"dy":12}"#),
            Some((16, "ball_move_quick_window", r#"{"dx":-20,"dy":12}"#))
        );
    }

    #[test]
    fn clamps_stage2_size_to_workarea_and_bounds() {
        assert_eq!(clamp_stage2_size(QUICK_W2, QUICK_H2, 1440.0, 900.0), (880.0, 564.0));
        assert_eq!(clamp_stage2_size(2000.0, 1200.0, 1920.0, 1080.0), (1440.0, 960.0));
        assert_eq!(clamp_stage2_size(400.0, 300.0, 1440.0, 900.0), (680.0, 440.0));
        assert_eq!(clamp_stage2_size(880.0, 564.0, 800.0, 520.0), (784.0, 504.0));
    }

    #[cfg(not(target_os = "linux"))]
    #[test]
    fn compute_quick_geometry_keeps_right_edge_anchored_on_custom_width() {
        let wa = LogicalRect {
            x: 0.0,
            y: 0.0,
            w: 1440.0,
            h: 900.0,
        };
        let list_geom = compute_quick_geometry_with_size(
            wa,
            1380.0,
            250.0,
            QuickStage::List,
            (QUICK_W2, QUICK_H2),
        );
        let default_detail = compute_quick_geometry_with_size(
            wa,
            1380.0,
            250.0,
            QuickStage::Detail,
            (QUICK_W2, QUICK_H2),
        );
        let wide_detail = compute_quick_geometry_with_size(
            wa,
            1380.0,
            250.0,
            QuickStage::Detail,
            (960.0, 620.0),
        );
        assert_eq!(default_detail.layout.expand_dir, "left");
        assert_eq!(default_detail.rect.w, 880.0);
        assert_eq!(default_detail.rect.h, 564.0);
        assert_eq!(
            (default_detail.rect.x + default_detail.rect.w).round(),
            (list_geom.rect.x + list_geom.rect.w).round()
        );
        assert_eq!(
            (wide_detail.rect.x + wide_detail.rect.w).round(),
            (list_geom.rect.x + list_geom.rect.w).round()
        );
    }

    #[cfg(not(target_os = "linux"))]
    #[test]
    fn compute_quick_geometry_scales_stage1_and_stage2_proportionally_and_preserves_right_edge() {
        let wa = LogicalRect {
            x: 0.0,
            y: 0.0,
            w: 2560.0,
            h: 1440.0,
        };
        let list_125 = compute_quick_geometry_with_size_scaled(
            wa,
            2480.0,
            300.0,
            QuickStage::List,
            (QUICK_W2, QUICK_H2),
            1.25,
        );
        let detail_125 = compute_quick_geometry_with_size_scaled(
            wa,
            2480.0,
            300.0,
            QuickStage::Detail,
            (QUICK_W2, QUICK_H2),
            1.25,
        );
        assert_eq!(list_125.rect.w, 340.0);
        assert_eq!(list_125.rect.h, 555.0);
        assert_eq!(detail_125.rect.w, 1100.0);
        assert_eq!(detail_125.rect.h, 705.0);
        assert_eq!(
            (detail_125.rect.x + detail_125.rect.w).round(),
            (list_125.rect.x + list_125.rect.w).round()
        );
    }

    #[test]
    fn remote_capability_patterns_match_local_lan_and_tailscale_origins() {
        let cap: Value = serde_json::from_str(include_str!("../capabilities/default.json"))
            .expect("valid default capability JSON");
        let urls = cap["remote"]["urls"]
            .as_array()
            .expect("remote.urls array");
        let patterns: Vec<UrlPattern> = urls
            .iter()
            .map(|entry| {
                entry
                    .as_str()
                    .expect("string pattern")
                    .parse::<UrlPattern>()
                    .expect("valid UrlPattern")
            })
            .collect();

        let origins = [
            "http://127.0.0.1:3847/studio/pstack/?mode=quick&shell=tauri",
            "http://localhost:3847/studio/pstack/?mode=quick&shell=tauri",
            "http://100.64.0.12:3847/studio/pstack/?mode=quick&shell=tauri",
            "http://mac-mini:3847/studio/pstack/?mode=quick&shell=tauri",
            "https://mac-mini.tail8ad092.ts.net:3847/studio/pstack/?mode=quick&shell=tauri",
            "https://mac-mini.tail8ad092.ts.net/studio/pstack/?mode=quick&shell=tauri",
        ];

        for raw in origins {
            let parsed = url::Url::parse(raw).expect("valid origin url");
            assert!(
                patterns.iter().any(|p| p.test(&parsed)),
                "remote.urls should match {raw}"
            );
        }
    }
}

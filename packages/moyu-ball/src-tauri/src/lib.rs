#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "linux")]
mod linux;

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::menu::{Menu, MenuBuilder, MenuItem};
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
pub(crate) const QUICK_DETAIL_W: f64 = 528.0;
pub(crate) const QUICK_DETAIL_H: f64 = 468.0;
pub(crate) const QUICK_W1: f64 = QUICK_SIDEBAR_W + QUICK_BLEED * 2.0; // 272
pub(crate) const QUICK_H1: f64 = QUICK_SIDEBAR_H + QUICK_BLEED * 2.0; // 444
pub(crate) const QUICK_DELTA_W: f64 = QUICK_GAP + QUICK_DETAIL_W; // 536
pub(crate) const QUICK_W2: f64 = QUICK_SIDEBAR_W + QUICK_GAP + QUICK_DETAIL_W + QUICK_BLEED * 2.0; // 808
pub(crate) const QUICK_H2: f64 = QUICK_DETAIL_H + QUICK_BLEED * 2.0; // 492

const MAIN_W_LOGICAL: f64 = 1280.0;
const MAIN_H_LOGICAL: f64 = 840.0;

#[cfg(target_os = "linux")]
const BLUR_SUPPRESS_RESIZE_MS: u64 = 360;
#[cfg(not(target_os = "linux"))]
const BLUR_SUPPRESS_RESIZE_MS: u64 = 180;
#[cfg(target_os = "linux")]
const BLUR_SUPPRESS_SHOW_MS: u64 = 360;
#[cfg(not(target_os = "linux"))]
const BLUR_SUPPRESS_SHOW_MS: u64 = 220;
const BLUR_ORB_RACE_MS: u64 = 260;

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
    hub_url: String,
    shortcut: String,
    pid_file: PathBuf,
    pinned: AtomicBool,
    exiting: AtomicBool,
    pub(crate) quick_stage: Mutex<QuickStage>,
    pub(crate) quick_layout: Mutex<QuickLayoutPayload>,
    blur_suppress_until: Mutex<Option<Instant>>,
    last_blur_hide_at: Mutex<Option<Instant>>,
    #[cfg(target_os = "macos")]
    prev_app_pid: Mutex<Option<i32>>,
    #[cfg(target_os = "linux")]
    pub(crate) quick_anchor_stage1_x: Mutex<Option<i32>>,
    pub(crate) last_ball_pos: Mutex<Option<(f64, f64)>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BallRuntimeConfig {
    hub_url: String,
    shortcut: String,
    pinned: bool,
}

fn home_dir_path() -> PathBuf {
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

fn resolve_moyu_home() -> PathBuf {
    if let Ok(raw) = std::env::var("MOYU_HOME") {
        if !raw.trim().is_empty() {
            return expand_tilde(&raw);
        }
    }
    home_dir_path().join(".moyu")
}

fn resolve_config_path(moyu_home: &PathBuf) -> PathBuf {
    if let Ok(raw) = std::env::var("MOYU_CONFIG_FILE") {
        if !raw.trim().is_empty() {
            return expand_tilde(&raw);
        }
    }
    moyu_home.join("config.json")
}

fn read_config_json(config_path: &PathBuf) -> Option<Value> {
    let raw = fs::read_to_string(config_path).ok()?;
    serde_json::from_str::<Value>(&raw).ok()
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
fn compute_quick_geometry(
    wa: LogicalRect,
    ball_x: f64,
    ball_y: f64,
    stage: QuickStage,
) -> QuickGeometry {
    let orb_x = ball_x + ORB_INSET;
    let orb_y = ball_y + ORB_INSET;
    let orb_cx = orb_x + ORB_DIAMETER / 2.0;
    let orb_top = orb_y;
    let orb_bottom = orb_y + ORB_DIAMETER;

    let sidebar_win_x = clamp_range(orb_cx - QUICK_W1 / 2.0, wa.x, wa.x + wa.w - QUICK_W1);

    let below_top_y = orb_bottom + QUICK_GAP - QUICK_BLEED;
    let fits_below = below_top_y + QUICK_H1 <= wa.y + wa.h;
    let (anchor_v, stage1_y) = if fits_below {
        (
            "below",
            clamp_range(below_top_y, wa.y, wa.y + wa.h - QUICK_H1),
        )
    } else {
        let above_y = orb_top - QUICK_GAP + QUICK_BLEED - QUICK_H1;
        ("above", clamp_range(above_y, wa.y, wa.y + wa.h - QUICK_H1))
    };

    let right_room = (wa.x + wa.w) - (sidebar_win_x + QUICK_W1);
    let (expand_dir, stage2_x) = if right_room < QUICK_DELTA_W || orb_cx >= wa.x + wa.w / 2.0 {
        (
            "left",
            clamp_range(sidebar_win_x - QUICK_DELTA_W, wa.x, wa.x + wa.w - QUICK_W2),
        )
    } else {
        (
            "right",
            clamp_range(sidebar_win_x, wa.x, wa.x + wa.w - QUICK_W2),
        )
    };

    let stage2_y = if anchor_v == "below" {
        clamp_range(below_top_y, wa.y, wa.y + wa.h - QUICK_H2)
    } else {
        let above_y2 = orb_top - QUICK_GAP + QUICK_BLEED - QUICK_H2;
        clamp_range(above_y2, wa.y, wa.y + wa.h - QUICK_H2)
    };

    let rect = match stage {
        QuickStage::List => LogicalRect {
            x: sidebar_win_x,
            y: stage1_y,
            w: QUICK_W1,
            h: QUICK_H1,
        },
        QuickStage::Detail => LogicalRect {
            x: stage2_x,
            y: stage2_y,
            w: QUICK_W2,
            h: QUICK_H2,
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

#[cfg(not(target_os = "linux"))]
fn compute_quick_geometry_for_app(app: &AppHandle, stage: QuickStage) -> QuickGeometry {
    let Some(mon) = active_monitor_for_ball(app) else {
        let rect = match stage {
            QuickStage::List => LogicalRect {
                x: 80.0,
                y: 80.0,
                w: QUICK_W1,
                h: QUICK_H1,
            },
            QuickStage::Detail => LogicalRect {
                x: 80.0,
                y: 80.0,
                w: QUICK_W2,
                h: QUICK_H2,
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
    let (ball_x, ball_y) = ball_pos_logical(app, Some(&mon));
    compute_quick_geometry(wa, ball_x, ball_y, stage)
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

fn suppress_blur_for(app: &AppHandle, ms: u64) {
    let state = app.state::<BallState>();
    if let Ok(mut guard) = state.blur_suppress_until.lock() {
        *guard = Some(Instant::now() + Duration::from_millis(ms));
    };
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
    let target = format!(
        "{}/studio/pstack/?mode=quick&shell=tauri",
        state.hub_url.trim_end_matches('/')
    );
    let parsed_url = Url::parse(&target).ok()?;

    let win = WebviewWindowBuilder::new(app, "quick", WebviewUrl::External(parsed_url))
        .title("moyu")
        .inner_size(QUICK_W1, QUICK_H1)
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
        .on_page_load(|webview_win, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                #[cfg(target_os = "macos")]
                macos::apply_macos_overlay(&webview_win, MACOS_QUICK_LEVEL, true);
                #[cfg(target_os = "linux")]
                linux::reassert_quick_overlay_linux(&webview_win);
                #[cfg(not(any(target_os = "macos", target_os = "linux")))]
                let _ = webview_win.set_always_on_top(true);

                let app_handle = webview_win.app_handle();
                if let Ok(layout) = app_handle.state::<BallState>().quick_layout.lock() {
                    let _ = app_handle.emit_to("quick", "ball:quick-layout", layout.clone());
                };
            }
        })
        .build()
        .ok()?;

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

        let _ = app.emit_to("quick", "ball:quick-reset", ());
        let _ = app.emit_to("quick", "ball:quick-layout", geom.layout.clone());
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
            apply_quick_frame(&quick, geom.rect);
            let _ = app.emit_to("quick", "ball:quick-reset", ());
            let _ = app.emit_to("quick", "ball:quick-layout", geom.layout.clone());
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
    let base = state.hub_url.trim_end_matches('/');
    let target = match hash_route {
        Some(route) => format!("{}/{}", base, route.trim_start_matches('/')),
        None => format!("{}/", base),
    };
    let Ok(parsed_url) = Url::parse(&target) else {
        return;
    };

    if let Some(win) = app.get_webview_window("main") {
        if hash_route.is_some() {
            let _ = win.navigate(parsed_url);
        }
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
        .build()
    {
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
    let open_main = MenuItem::with_id(app, "open_main", "打开主界面", true, None::<&str>)?;
    let quick_copy = MenuItem::with_id(app, "quick_copy", "快速复制 Playbook", true, None::<&str>)?;
    let open_settings = MenuItem::with_id(app, "open_settings", "设置", true, None::<&str>)?;
    let toggle_ball = MenuItem::with_id(app, "toggle_ball", "显示/隐藏悬浮球", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;

    MenuBuilder::new(app)
        .item(&open_main)
        .item(&quick_copy)
        .item(&open_settings)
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
    let next_stage = QuickStage::from_str(&stage);
    let state = app.state::<BallState>();
    if let Ok(mut guard) = state.quick_stage.lock() {
        *guard = next_stage;
    }

    suppress_blur_for(&app, BLUR_SUPPRESS_RESIZE_MS);

    #[cfg(target_os = "linux")]
    {
        linux::resize_quick_stage_linux(&app, next_stage)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let geom = compute_quick_geometry_for_app(&app, next_stage);
        if let Ok(mut layout) = state.quick_layout.lock() {
            *layout = geom.layout.clone();
        }

        if let Some(quick) = app.get_webview_window("quick") {
            apply_quick_frame(&quick, geom.rect);
            #[cfg(target_os = "macos")]
            macos::apply_macos_overlay(&quick, MACOS_QUICK_LEVEL, true);
            #[cfg(not(target_os = "macos"))]
            let _ = quick.set_always_on_top(true);

            let _ = app.emit_to("quick", "ball:quick-layout", geom.layout.clone());
        }

        geom.layout
    }
}

#[tauri::command]
fn ball_get_quick_layout(app: AppHandle) -> QuickLayoutPayload {
    let state = app.state::<BallState>();
    let current_stage = state
        .quick_stage
        .lock()
        .map(|g| *g)
        .unwrap_or(QuickStage::List);
    #[cfg(target_os = "linux")]
    {
        linux::get_quick_layout_linux(&app, current_stage)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let geom = compute_quick_geometry_for_app(&app, current_stage);
        if let Ok(mut layout) = state.quick_layout.lock() {
            *layout = geom.layout.clone();
        }
        geom.layout
    }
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
    let state = app.state::<BallState>();
    let _ = app.emit_to("ball", "ball:copied-pulse", ());
    let _ = app.emit_to("ball", "ball:copied", ());
    let keep_open = pinned.unwrap_or_else(|| state.pinned.load(Ordering::SeqCst));
    if !keep_open {
        hide_quick_window(&app, true);
    }
}

#[tauri::command]
fn ball_set_pinned(app: AppHandle, pinned: bool) {
    let state = app.state::<BallState>();
    state.pinned.store(pinned, Ordering::SeqCst);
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let (hub_url, shortcut, pid_file) = resolve_runtime_settings();
    let pid_file_for_run = pid_file.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(BallState {
            hub_url,
            shortcut,
            pid_file,
            pinned: AtomicBool::new(false),
            exiting: AtomicBool::new(false),
            quick_stage: Mutex::new(QuickStage::List),
            quick_layout: Mutex::new(QuickLayoutPayload::default()),
            blur_suppress_until: Mutex::new(None),
            last_blur_hide_at: Mutex::new(None),
            #[cfg(target_os = "macos")]
            prev_app_pid: Mutex::new(None),
            #[cfg(target_os = "linux")]
            quick_anchor_stage1_x: Mutex::new(None),
            last_ball_pos: Mutex::new(None),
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
            ball_snap_edge,
            ball_show_menu,
            ball_get_config,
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

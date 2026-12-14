use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use serde_json::Value;
use tauri::menu::{Menu, MenuBuilder, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, RunEvent, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use url::Url;

const DEFAULT_HUB_URL: &str = "http://127.0.0.1:3847";
const DEFAULT_SHORTCUT: &str = "Alt+P";
const BALL_SIZE_LOGICAL: f64 = 56.0;
const QUICK_W_LOGICAL: f64 = 780.0;
const QUICK_H_LOGICAL: f64 = 540.0;
const MAIN_W_LOGICAL: f64 = 1280.0;
const MAIN_H_LOGICAL: f64 = 840.0;
const EDGE_MARGIN_LOGICAL: f64 = 12.0;

struct BallState {
    hub_url: String,
    shortcut: String,
    pid_file: PathBuf,
    pinned: AtomicBool,
    exiting: AtomicBool,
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

fn position_ball_initial(app: &AppHandle) {
    let Some(ball) = app.get_webview_window("ball") else {
        return;
    };
    let monitor = ball
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(mon) = monitor else {
        return;
    };
    let wa = mon.work_area();
    let scale = ball.scale_factor().unwrap_or(1.0);
    let ball_px = (BALL_SIZE_LOGICAL * scale).round() as i32;
    let margin_px = (EDGE_MARGIN_LOGICAL * scale).round() as i32;

    let x = wa.position.x + wa.size.width as i32 - ball_px - margin_px;
    let y = wa.position.y + ((wa.size.height as i32 - ball_px) / 2).max(margin_px);
    let _ = ball.set_position(PhysicalPosition::new(x, y));
}

fn snap_ball_to_edge(app: &AppHandle) {
    let Some(ball) = app.get_webview_window("ball") else {
        return;
    };
    let Ok(pos) = ball.outer_position() else {
        return;
    };
    let monitor = ball
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(mon) = monitor else {
        return;
    };
    let wa = mon.work_area();
    let scale = ball.scale_factor().unwrap_or(1.0);
    let ball_px = (BALL_SIZE_LOGICAL * scale).round() as i32;
    let margin_px = (EDGE_MARGIN_LOGICAL * scale).round() as i32;

    let left_edge = wa.position.x + margin_px;
    let right_edge = (wa.position.x + wa.size.width as i32 - ball_px - margin_px).max(left_edge);
    let center_x = pos.x + ball_px / 2;
    let wa_mid_x = wa.position.x + (wa.size.width as i32) / 2;

    let target_x = if center_x < wa_mid_x { left_edge } else { right_edge };
    let min_y = wa.position.y + margin_px;
    let max_y = (wa.position.y + wa.size.height as i32 - ball_px - margin_px).max(min_y);
    let target_y = pos.y.clamp(min_y, max_y);

    let _ = ball.set_position(PhysicalPosition::new(target_x, target_y));
}

fn position_quick_near_ball(app: &AppHandle, quick: &WebviewWindow) {
    let monitor = app
        .get_webview_window("ball")
        .and_then(|b| b.current_monitor().ok().flatten())
        .or_else(|| quick.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(mon) = monitor else {
        return;
    };
    let wa = mon.work_area();
    let scale = quick.scale_factor().unwrap_or(1.0);
    let qw = (QUICK_W_LOGICAL * scale).round() as i32;
    let qh = (QUICK_H_LOGICAL * scale).round() as i32;
    let gap = (10.0 * scale).round() as i32;
    let margin = (EDGE_MARGIN_LOGICAL * scale).round() as i32;

    let min_x = wa.position.x + margin;
    let max_x = (wa.position.x + wa.size.width as i32 - qw - margin).max(min_x);
    let min_y = wa.position.y + margin;
    let max_y = (wa.position.y + wa.size.height as i32 - qh - margin).max(min_y);

    if let Some(ball) = app.get_webview_window("ball") {
        if let Ok(bpos) = ball.outer_position() {
            let bw = (BALL_SIZE_LOGICAL * scale).round() as i32;
            let bh = bw;
            let prefer_left = bpos.x - gap - qw >= min_x;
            let raw_x = if prefer_left {
                bpos.x - gap - qw
            } else {
                bpos.x + bw + gap
            };
            let raw_y = bpos.y + (bh / 2) - (qh / 2);
            let _ = quick.set_position(PhysicalPosition::new(
                raw_x.clamp(min_x, max_x),
                raw_y.clamp(min_y, max_y),
            ));
            return;
        }
    }

    let cx = wa.position.x + ((wa.size.width as i32 - qw) / 2);
    let cy = wa.position.y + ((wa.size.height as i32 - qh) / 2);
    let _ = quick.set_position(PhysicalPosition::new(cx.clamp(min_x, max_x), cy.clamp(min_y, max_y)));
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

    WebviewWindowBuilder::new(app, "quick", WebviewUrl::External(parsed_url))
        .title("Moyu Quick Copy")
        .inner_size(QUICK_W_LOGICAL, QUICK_H_LOGICAL)
        .min_inner_size(640.0, 420.0)
        .resizable(true)
        .decorations(false)
        .shadow(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .build()
        .ok()
}

fn show_quick_window(app: &AppHandle) {
    let Some(quick) = ensure_quick_window(app) else {
        return;
    };
    position_quick_near_ball(app, &quick);
    let _ = quick.show();
    let _ = quick.set_focus();
}

fn hide_quick_window(app: &AppHandle) {
    if let Some(quick) = app.get_webview_window("quick") {
        let _ = quick.hide();
    }
}

fn toggle_quick_window(app: &AppHandle) {
    if let Some(quick) = app.get_webview_window("quick") {
        if quick.is_visible().unwrap_or(false) {
            let _ = quick.hide();
            return;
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
        return;
    }

    if let Ok(win) = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed_url))
        .title("Moyu Console")
        .inner_size(MAIN_W_LOGICAL, MAIN_H_LOGICAL)
        .min_inner_size(920.0, 620.0)
        .decorations(true)
        .resizable(true)
        .center()
        .build()
    {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn toggle_ball_visibility(app: &AppHandle) {
    if let Some(ball) = app.get_webview_window("ball") {
        if ball.is_visible().unwrap_or(true) {
            let _ = ball.hide();
        } else {
            let _ = ball.show();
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

fn handle_menu_action(app: &AppHandle, id: &str) {
    match id {
        "open_main" => open_main_window(app, None),
        "quick_copy" => show_quick_window(app),
        "open_settings" => open_main_window(app, Some("#/settings")),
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
    hide_quick_window(&app);
}

#[tauri::command]
fn ball_open_main(app: AppHandle) {
    hide_quick_window(&app);
    open_main_window(&app, None);
}

#[tauri::command]
fn ball_open_settings(app: AppHandle) {
    hide_quick_window(&app);
    open_main_window(&app, Some("#/settings"));
}

#[tauri::command]
fn ball_notify_copied(app: AppHandle) {
    let state = app.state::<BallState>();
    let _ = app.emit_to("ball", "ball:copied", ());
    if !state.pinned.load(Ordering::SeqCst) {
        hide_quick_window(&app);
    }
}

#[tauri::command]
fn ball_set_pinned(app: AppHandle, pinned: bool) {
    let state = app.state::<BallState>();
    state.pinned.store(pinned, Ordering::SeqCst);
}

#[tauri::command]
fn ball_snap_edge(app: AppHandle) {
    snap_ball_to_edge(&app);
}

#[tauri::command]
fn ball_show_menu(app: AppHandle) {
    if let Some(ball) = app.get_webview_window("ball") {
        if let Ok(menu) = build_app_menu(&app) {
            let _ = ball.popup_menu(&menu);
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
        })
        .invoke_handler(tauri::generate_handler![
            ball_toggle_quick,
            ball_hide_quick,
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
                    let state = app.state::<BallState>();
                    if !state.pinned.load(Ordering::SeqCst) {
                        let _ = window.hide();
                    }
                }
                WindowEvent::CloseRequested { api, .. } if label == "main" || label == "quick" => {
                    let app = window.app_handle();
                    let state = app.state::<BallState>();
                    if !state.exiting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = window.hide();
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

            position_ball_initial(handle);

            let tray_menu = build_app_menu(handle)?;
            let mut tray_builder = TrayIconBuilder::with_id("moyu-ball-tray")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .tooltip("Moyu Ball — 单击快速复制 · 右键菜单")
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
                    "[moyu-ball] Warning: failed to register global shortcut '{}': {}",
                    shortcut_str, err
                );
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building moyu-ball application");

    app.run(move |_app_handle, event| match event {
        RunEvent::Exit => {
            cleanup_pid_file(&pid_file_for_run);
        }
        _ => {}
    });
}

use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use gtk::gdk;
use gtk::glib;
use gtk::prelude::*;
use tauri::{AppHandle, Emitter, LogicalSize, Manager, Size, WebviewWindow};

use crate::{
    current_effective_ui_scale, emit_quick_layout, emit_quick_reset, handle_menu_action,
    resolve_stage2_size_scaled, store_last_quick_rect, suppress_blur_for, BallState,
    QuickLayoutPayload, QuickStage, BALL_WIN_SIZE, BLUR_SUPPRESS_RESIZE_MS, ORB_DIAMETER,
    ORB_INSET, ORB_SNAP_THRESHOLD, QUICK_BLEED, QUICK_GAP,
};

const BALL_SIZE_I32: i32 = BALL_WIN_SIZE as i32; // 58
const ORB_INSET_I32: i32 = ORB_INSET as i32; // 10
const ORB_DIAMETER_I32: i32 = ORB_DIAMETER as i32; // 38
const ORB_CENTER_OFFSET: i32 = BALL_SIZE_I32 / 2; // 29
const ORB_SNAP_THRESHOLD_I32: i32 = ORB_SNAP_THRESHOLD as i32; // 44
const EDGE_MARGIN_I32: i32 = 4;

static DRAG_ACTIVE: AtomicBool = AtomicBool::new(false);
static QUICK_GEOM_GEN: AtomicU64 = AtomicU64::new(0);
static MENU_GEN: AtomicU64 = AtomicU64::new(0);

thread_local! {
    static ACTIVE_CONTEXT_MENU: RefCell<Option<gtk::Menu>> = const { RefCell::new(None) };
}

fn clamp_i32(val: i32, min: i32, max: i32) -> i32 {
    val.clamp(min, max.max(min))
}

fn run_on_gtk_main<F: FnOnce() + Send + 'static>(app: &AppHandle, f: F) {
    if glib::MainContext::default().is_owner() {
        f();
    } else {
        let _ = app.run_on_main_thread(f);
    }
}

fn run_on_gtk_main_sync<R: Send + 'static, F: FnOnce() -> R + Send + 'static>(
    app: &AppHandle,
    f: F,
) -> Option<R> {
    if glib::MainContext::default().is_owner() {
        Some(f())
    } else {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        if app
            .run_on_main_thread(move || {
                let _ = tx.send(f());
            })
            .is_err()
        {
            return None;
        }
        rx.recv().ok()
    }
}

fn fallback_workarea() -> gdk::Rectangle {
    gdk::Rectangle::new(0, 0, 1440, 900)
}

fn workarea_for_point(x: i32, y: i32) -> gdk::Rectangle {
    let Some(display) = gdk::Display::default() else {
        return fallback_workarea();
    };
    let monitor = display
        .monitor_at_point(x, y)
        .or_else(|| display.primary_monitor())
        .or_else(|| display.monitor(0));
    monitor
        .map(|m| m.workarea())
        .unwrap_or_else(fallback_workarea)
}

fn default_workarea() -> gdk::Rectangle {
    let Some(display) = gdk::Display::default() else {
        return fallback_workarea();
    };
    let monitor = display
        .primary_monitor()
        .or_else(|| display.monitor(0));
    monitor
        .map(|m| m.workarea())
        .unwrap_or_else(fallback_workarea)
}

pub(crate) fn detect_recommended_linux_ui_scale(app: &AppHandle) -> f64 {
    let app_handle = app.clone();
    run_on_gtk_main_sync(app, move || {
        let xft_dpi_raw = gtk::Settings::default().map(|settings| settings.gtk_xft_dpi());
        let ball_pos = read_cached_ball_pos(&app_handle);
        let (scale_factor, wa_width) = if let Some(display) = gdk::Display::default() {
            let monitor = ball_pos
                .and_then(|(bx, by)| display.monitor_at_point(bx + ORB_CENTER_OFFSET, by + ORB_CENTER_OFFSET))
                .or_else(|| display.primary_monitor())
                .or_else(|| display.monitor(0));
            if let Some(m) = monitor {
                (m.scale_factor(), m.workarea().width())
            } else {
                (1, 1440)
            }
        } else {
            (1, 1440)
        };
        crate::display::compute_recommended_linux_ui_scale(xft_dpi_raw, scale_factor, wa_width)
    })
    .unwrap_or(1.0)
}

fn default_ball_coords(wa: gdk::Rectangle) -> (i32, i32) {
    let init_x = (wa.x() + wa.width() - BALL_SIZE_I32).max(wa.x());
    let init_y = clamp_i32(
        wa.y() + (((wa.height() - BALL_SIZE_I32).max(0) as f64) * 0.28).round() as i32,
        wa.y(),
        wa.y() + wa.height() - BALL_SIZE_I32,
    );
    (init_x, init_y)
}

fn read_cached_ball_pos(app: &AppHandle) -> Option<(i32, i32)> {
    let state = app.state::<BallState>();
    let pos = state.last_ball_pos.lock().ok().and_then(|g| *g);
    pos.map(|(x, y)| (x.round() as i32, y.round() as i32))
}

fn write_cached_ball_pos(app: &AppHandle, x: i32, y: i32) {
    let state = app.state::<BallState>();
    if let Ok(mut guard) = state.last_ball_pos.lock() {
        *guard = Some((x as f64, y as f64));
    };
}

fn read_ball_pos_logical(app: &AppHandle, ball_gtk: Option<&gtk::ApplicationWindow>) -> (i32, i32) {
    if let Some(w) = ball_gtk {
        if w.window().is_some() {
            let (bx, by) = w.position();
            write_cached_ball_pos(app, bx, by);
            return (bx, by);
        }
    }
    if let Some(pos) = read_cached_ball_pos(app) {
        return pos;
    }
    default_ball_coords(default_workarea())
}

fn apply_ball_dock_hints(gtk_win: &gtk::ApplicationWindow) {
    if !gtk_win.is_visible() {
        gtk_win.set_decorated(false);
        gtk_win.set_type_hint(gdk::WindowTypeHint::Dock);
    }
    gtk_win.set_accept_focus(false);
    gtk_win.set_focus_on_map(false);
    gtk_win.set_keep_above(true);
    gtk_win.stick();
    gtk_win.set_skip_taskbar_hint(true);
    gtk_win.set_skip_pager_hint(true);
    gtk_win.set_gravity(gdk::Gravity::NorthWest);
}

fn apply_quick_utility_hints(
    quick_gtk: &gtk::ApplicationWindow,
    ball_gtk: Option<&gtk::ApplicationWindow>,
) {
    if !quick_gtk.is_visible() {
        quick_gtk.set_decorated(false);
        quick_gtk.set_type_hint(gdk::WindowTypeHint::Utility);
    }
    if let Some(parent) = ball_gtk {
        quick_gtk.set_transient_for(Some(parent));
    }
    quick_gtk.set_accept_focus(true);
    quick_gtk.set_focus_on_map(true);
    quick_gtk.set_keep_above(true);
    quick_gtk.stick();
    quick_gtk.set_skip_taskbar_hint(true);
    quick_gtk.set_skip_pager_hint(true);
    quick_gtk.set_gravity(gdk::Gravity::NorthWest);
}

pub(crate) fn configure_ball_window(app: &AppHandle, ball: &WebviewWindow) {
    let app_handle = app.clone();
    let ball_win = ball.clone();
    run_on_gtk_main(app, move || {
        let Ok(gtk_win) = ball_win.gtk_window() else {
            return;
        };

        apply_ball_dock_hints(&gtk_win);
        gtk_win.set_size_request(BALL_SIZE_I32, BALL_SIZE_I32);
        gtk_win.set_default_size(BALL_SIZE_I32, BALL_SIZE_I32);

        let (init_x, init_y) = read_cached_ball_pos(&app_handle)
            .unwrap_or_else(|| default_ball_coords(default_workarea()));
        write_cached_ball_pos(&app_handle, init_x, init_y);
        gtk_win.move_(init_x, init_y);

        let app_map = app_handle.clone();
        gtk_win.connect_map_event(move |w, _| {
            apply_ball_dock_hints(w);
            let (bx, by) = read_cached_ball_pos(&app_map).unwrap_or((init_x, init_y));
            w.move_(bx, by);
            glib::Propagation::Proceed
        });

        let last_fix: Cell<Option<Instant>> = Cell::new(None);
        gtk_win.connect_window_state_event(move |w, event| {
            let state = event.new_window_state();
            if w.is_visible()
                && (state.contains(gdk::WindowState::ICONIFIED)
                    || !state.contains(gdk::WindowState::ABOVE))
            {
                let should_fix = last_fix
                    .get()
                    .is_none_or(|ts| ts.elapsed() >= Duration::from_millis(80));
                if should_fix {
                    last_fix.set(Some(Instant::now()));
                    w.deiconify();
                    w.set_keep_above(true);
                    w.stick();
                }
            }
            glib::Propagation::Proceed
        });

        gtk_win.show_all();
        gtk_win.move_(init_x, init_y);
        gtk_win.set_keep_above(true);
        gtk_win.stick();

        let gtk_win_timer = gtk_win.clone();
        let app_timer = app_handle.clone();
        glib::timeout_add_local_once(Duration::from_millis(40), move || {
            if gtk_win_timer.is_visible() {
                let (bx, by) = read_cached_ball_pos(&app_timer).unwrap_or((init_x, init_y));
                apply_ball_dock_hints(&gtk_win_timer);
                gtk_win_timer.move_(bx, by);
            }
        });
    });
}

pub(crate) fn reassert_ball_overlay_linux(app: &AppHandle) {
    let app_handle = app.clone();
    run_on_gtk_main(app, move || {
        let Some(ball) = app_handle.get_webview_window("ball") else {
            return;
        };
        let Ok(gtk_win) = ball.gtk_window() else {
            return;
        };
        apply_ball_dock_hints(&gtk_win);
        if gtk_win.is_visible() {
            gtk_win.deiconify();
        }
    });
}

pub(crate) fn show_ball_linux(app: &AppHandle) {
    let app_handle = app.clone();
    run_on_gtk_main(app, move || {
        let Some(ball) = app_handle.get_webview_window("ball") else {
            return;
        };
        let Ok(gtk_win) = ball.gtk_window() else {
            return;
        };
        let (bx, by) = read_cached_ball_pos(&app_handle)
            .unwrap_or_else(|| default_ball_coords(default_workarea()));
        apply_ball_dock_hints(&gtk_win);
        gtk_win.move_(bx, by);
        gtk_win.show_all();
        gtk_win.move_(bx, by);
        gtk_win.set_keep_above(true);
        gtk_win.stick();
    });
}

fn snap_gtk_ball_to_edge(
    app: &AppHandle,
    gtk_win: &gtk::ApplicationWindow,
    cur_x: i32,
    cur_y: i32,
) {
    let wa = workarea_for_point(cur_x + ORB_CENTER_OFFSET, cur_y + ORB_CENTER_OFFSET);
    let orb_left = cur_x + ORB_INSET_I32;
    let orb_right = cur_x + ORB_INSET_I32 + ORB_DIAMETER_I32;
    let dist_left = orb_left - wa.x();
    let dist_right = (wa.x() + wa.width()) - orb_right;

    let left_snap_x = wa.x();
    let right_snap_x = (wa.x() + wa.width() - BALL_SIZE_I32).max(wa.x());

    let target_x = if dist_left <= ORB_SNAP_THRESHOLD_I32 && dist_left <= dist_right {
        left_snap_x
    } else if dist_right <= ORB_SNAP_THRESHOLD_I32 {
        right_snap_x
    } else {
        clamp_i32(cur_x, left_snap_x, right_snap_x)
    };
    let target_y = clamp_i32(
        cur_y,
        wa.y(),
        (wa.y() + wa.height() - BALL_SIZE_I32).max(wa.y()),
    );

    gtk_win.move_(target_x, target_y);
    gtk_win.set_keep_above(true);
    gtk_win.stick();
    write_cached_ball_pos(app, target_x, target_y);
}

pub(crate) fn snap_ball_to_edge_linux(app: &AppHandle) {
    let app_handle = app.clone();
    run_on_gtk_main(app, move || {
        let Some(ball) = app_handle.get_webview_window("ball") else {
            return;
        };
        let Ok(gtk_win) = ball.gtk_window() else {
            return;
        };
        let (bx, by) = read_ball_pos_logical(&app_handle, Some(&gtk_win));
        snap_gtk_ball_to_edge(&app_handle, &gtk_win, bx, by);
    });
}

pub(crate) fn start_ball_drag(app: &AppHandle) -> bool {
    let app_handle = app.clone();
    run_on_gtk_main_sync(app, move || {
        if DRAG_ACTIVE.swap(true, Ordering::SeqCst) {
            return true;
        }
        let Some(ball) = app_handle.get_webview_window("ball") else {
            DRAG_ACTIVE.store(false, Ordering::SeqCst);
            return false;
        };
        let Ok(gtk_win) = ball.gtk_window() else {
            DRAG_ACTIVE.store(false, Ordering::SeqCst);
            return false;
        };
        let Some(display) = gdk::Display::default() else {
            DRAG_ACTIVE.store(false, Ordering::SeqCst);
            return false;
        };
        let Some(pointer) = display.default_seat().and_then(|s| s.pointer()) else {
            DRAG_ACTIVE.store(false, Ordering::SeqCst);
            return false;
        };

        let (_, start_px, start_py) = pointer.position();
        let (start_wx, start_wy) = read_ball_pos_logical(&app_handle, Some(&gtk_win));
        let offset_x = start_px - start_wx;
        let offset_y = start_py - start_wy;

        let app_drag = app_handle.clone();
        glib::timeout_add_local(Duration::from_millis(12), move || {
            let (screen, px, py) = pointer.position();
            let button1_down = screen
                .root_window()
                .map(|rw| {
                    rw.device_position(&pointer)
                        .3
                        .contains(gdk::ModifierType::BUTTON1_MASK)
                })
                .unwrap_or(false);

            let wa = workarea_for_point(px, py);
            let max_x = (wa.x() + wa.width() - BALL_SIZE_I32).max(wa.x());
            let max_y = (wa.y() + wa.height() - BALL_SIZE_I32).max(wa.y());
            let clamped_x = clamp_i32(px - offset_x, wa.x(), max_x);
            let clamped_y = clamp_i32(py - offset_y, wa.y(), max_y);

            if button1_down && gtk_win.is_visible() {
                gtk_win.move_(clamped_x, clamped_y);
                write_cached_ball_pos(&app_drag, clamped_x, clamped_y);
                glib::ControlFlow::Continue
            } else {
                snap_gtk_ball_to_edge(&app_drag, &gtk_win, clamped_x, clamped_y);
                DRAG_ACTIVE.store(false, Ordering::SeqCst);
                let _ = app_drag.emit_to("ball", "ball:drag-ended", ());
                glib::ControlFlow::Break
            }
        });

        true
    })
    .unwrap_or(false)
}

pub(crate) fn configure_quick_window(app: &AppHandle, quick: &WebviewWindow) {
    let app_handle = app.clone();
    let quick_win = quick.clone();
    run_on_gtk_main(app, move || {
        let Ok(quick_gtk) = quick_win.gtk_window() else {
            return;
        };
        let ball_gtk = app_handle
            .get_webview_window("ball")
            .and_then(|b| b.gtk_window().ok());
        apply_quick_utility_hints(&quick_gtk, ball_gtk.as_ref());

        let app_map = app_handle.clone();
        quick_gtk.connect_map_event(move |w, _| {
            let ball_ref = app_map
                .get_webview_window("ball")
                .and_then(|b| b.gtk_window().ok());
            apply_quick_utility_hints(w, ball_ref.as_ref());
            glib::Propagation::Proceed
        });
    });
}

pub(crate) fn reassert_quick_overlay_linux(quick: &WebviewWindow) {
    let app_handle = quick.app_handle().clone();
    let quick_win = quick.clone();
    run_on_gtk_main(quick.app_handle(), move || {
        let Ok(quick_gtk) = quick_win.gtk_window() else {
            return;
        };
        let ball_gtk = app_handle
            .get_webview_window("ball")
            .and_then(|b| b.gtk_window().ok());
        apply_quick_utility_hints(&quick_gtk, ball_gtk.as_ref());
    });
}

struct LinuxQuickGeom {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    layout: QuickLayoutPayload,
}

fn compute_linux_quick_geom(app: &AppHandle, stage: QuickStage) -> LinuxQuickGeom {
    let ball_gtk = app
        .get_webview_window("ball")
        .and_then(|b| b.gtk_window().ok());
    let (ball_x, ball_y) = read_ball_pos_logical(app, ball_gtk.as_ref());
    let wa = workarea_for_point(ball_x + ORB_CENTER_OFFSET, ball_y + ORB_CENTER_OFFSET);
    let scale = current_effective_ui_scale(app);
    let (w1_f, h1_f) =
        crate::display::scaled_stage1_size(scale, wa.width() as f64, wa.height() as f64);
    let w1 = w1_f.round() as i32;
    let h1 = h1_f.round() as i32;
    let bleed = (QUICK_BLEED * scale).round() as i32;
    let gap = (QUICK_GAP * scale).round() as i32;

    let side = if ball_x + ORB_CENTER_OFFSET > wa.x() + wa.width() / 2 {
        "left"
    } else {
        "right"
    };

    let raw_x1 = if side == "left" {
        ball_x + ORB_INSET_I32 + ORB_DIAMETER_I32 - (w1 - bleed)
    } else {
        ball_x + ORB_INSET_I32 - bleed
    };
    let stage1_x = clamp_i32(
        raw_x1,
        wa.x() + EDGE_MARGIN_I32,
        wa.x() + wa.width() - w1 - EDGE_MARGIN_I32,
    );

    let state = app.state::<BallState>();
    let anchor_stage1_x = if stage == QuickStage::List {
        if let Ok(mut guard) = state.quick_anchor_stage1_x.lock() {
            *guard = Some(stage1_x);
        }
        stage1_x
    } else {
        state
            .quick_anchor_stage1_x
            .lock()
            .ok()
            .and_then(|g| *g)
            .unwrap_or(stage1_x)
    };

    let (w, h, x) = match stage {
        QuickStage::List => (w1, h1, stage1_x),
        QuickStage::Detail => {
            let (w2_f, h2_f) =
                resolve_stage2_size_scaled(wa.width() as f64, wa.height() as f64, scale);
            let w2 = w2_f.round() as i32;
            let h2 = h2_f.round() as i32;
            let raw_x2 = if side == "left" {
                anchor_stage1_x + w1 - w2
            } else {
                anchor_stage1_x
            };
            let stage2_x = clamp_i32(
                raw_x2,
                wa.x() + EDGE_MARGIN_I32,
                wa.x() + wa.width() - w2 - EDGE_MARGIN_I32,
            );
            (w2, h2, stage2_x)
        }
    };

    let below_y = ball_y + ORB_INSET_I32 + ORB_DIAMETER_I32 + gap - bleed;
    let (anchor_v, raw_y) = if below_y + h <= wa.y() + wa.height() - EDGE_MARGIN_I32 {
        ("below", below_y)
    } else {
        let above_y = ball_y + ORB_INSET_I32 - gap - (h - bleed);
        ("above", above_y)
    };
    let y = clamp_i32(
        raw_y,
        wa.y() + EDGE_MARGIN_I32,
        wa.y() + wa.height() - h - EDGE_MARGIN_I32,
    );

    let layout = QuickLayoutPayload {
        stage: stage.as_str().to_string(),
        expand_dir: side.to_string(),
        anchor_v: anchor_v.to_string(),
    };
    if let Ok(mut guard) = state.quick_layout.lock() {
        *guard = layout.clone();
    }

    LinuxQuickGeom { x, y, w, h, layout }
}

fn apply_quick_geometry_linux(quick: &WebviewWindow, x: i32, y: i32, w: i32, h: i32) {
    let Ok(quick_gtk) = quick.gtk_window() else {
        return;
    };

    let geom = gdk::Geometry::new(
        w,
        h,
        w,
        h,
        w,
        h,
        0,
        0,
        0.0,
        0.0,
        gdk::Gravity::NorthWest,
    );
    let geom_mask = gdk::WindowHints::MIN_SIZE
        | gdk::WindowHints::MAX_SIZE
        | gdk::WindowHints::BASE_SIZE
        | gdk::WindowHints::WIN_GRAVITY;

    // Allow programmatic grow and shrink in both directions while keeping WM_NORMAL_HINTS locked to (w, h).
    quick_gtk.set_resizable(true);
    quick_gtk.set_geometry_hints(None::<&gtk::Widget>, Some(&geom), geom_mask);
    quick_gtk.set_size_request(w, h);
    for child in quick_gtk.children() {
        child.set_size_request(w, h);
        if let Ok(container) = child.downcast::<gtk::Container>() {
            for inner in container.children() {
                inner.set_size_request(w, h);
            }
        }
    }
    quick_gtk.set_default_size(w, h);
    quick_gtk.resize(w, h);
    quick_gtk.move_(x, y);
    let _ = quick.set_size(Size::Logical(LogicalSize::new(w as f64, h as f64)));

    if let Some(gdk_win) = quick_gtk.window() {
        // Update GDK/X11 hints before move_resize so X11 delivers an atomic XMoveResizeWindow(x, y, w, h).
        gdk_win.set_geometry_hints(&geom, geom_mask);
        gdk_win.move_resize(x, y, w, h);
    }
    quick_gtk.queue_resize();
}

fn schedule_quick_geometry_reconfirm(quick: &WebviewWindow, gen: u64, x: i32, y: i32, w: i32, h: i32) {
    let quick_timer = quick.clone();
    glib::timeout_add_local_once(Duration::from_millis(24), move || {
        if QUICK_GEOM_GEN.load(Ordering::SeqCst) != gen {
            return;
        }
        let Ok(quick_gtk) = quick_timer.gtk_window() else {
            return;
        };
        if quick_gtk.is_visible() {
            apply_quick_geometry_linux(&quick_timer, x, y, w, h);
            quick_gtk.set_keep_above(true);
            quick_gtk.stick();
        }
    });
}

pub(crate) fn show_and_position_quick_linux(app: &AppHandle, quick: &WebviewWindow) {
    let app_handle = app.clone();
    let quick_win = quick.clone();
    run_on_gtk_main(app, move || {
        let gen = QUICK_GEOM_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let scale = current_effective_ui_scale(&app_handle);
        let _ = quick_win.set_zoom(scale);
        let geom = compute_linux_quick_geom(&app_handle, QuickStage::List);
        store_last_quick_rect(
            &app_handle,
            geom.x as f64,
            geom.y as f64,
            geom.w as f64,
            geom.h as f64,
        );
        emit_quick_reset(&app_handle);
        emit_quick_layout(&app_handle, &geom.layout);
        let _ = app_handle.emit_to("ball", "ball:quick-visibility", true);

        if let Ok(quick_gtk) = quick_win.gtk_window() {
            let ball_gtk = app_handle
                .get_webview_window("ball")
                .and_then(|b| b.gtk_window().ok());
            apply_quick_utility_hints(&quick_gtk, ball_gtk.as_ref());
            apply_quick_geometry_linux(&quick_win, geom.x, geom.y, geom.w, geom.h);
            quick_gtk.show_all();
            apply_quick_utility_hints(&quick_gtk, ball_gtk.as_ref());
            apply_quick_geometry_linux(&quick_win, geom.x, geom.y, geom.w, geom.h);
            quick_gtk.present();
            schedule_quick_geometry_reconfirm(&quick_win, gen, geom.x, geom.y, geom.w, geom.h);
            if let Some(b) = ball_gtk.as_ref() {
                apply_ball_dock_hints(b);
            }
        }
    });
}

pub(crate) fn resize_quick_stage_linux(
    app: &AppHandle,
    stage: QuickStage,
) -> QuickLayoutPayload {
    let app_handle = app.clone();
    run_on_gtk_main_sync(app, move || {
        suppress_blur_for(&app_handle, BLUR_SUPPRESS_RESIZE_MS);
        let gen = QUICK_GEOM_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let geom = compute_linux_quick_geom(&app_handle, stage);
        store_last_quick_rect(
            &app_handle,
            geom.x as f64,
            geom.y as f64,
            geom.w as f64,
            geom.h as f64,
        );
        if let Some(quick_win) = app_handle.get_webview_window("quick") {
            if let Ok(quick_gtk) = quick_win.gtk_window() {
                let ball_gtk = app_handle
                    .get_webview_window("ball")
                    .and_then(|b| b.gtk_window().ok());
                apply_quick_utility_hints(&quick_gtk, ball_gtk.as_ref());
                apply_quick_geometry_linux(&quick_win, geom.x, geom.y, geom.w, geom.h);
                if quick_gtk.is_visible() {
                    quick_gtk.set_keep_above(true);
                    quick_gtk.stick();
                    quick_gtk.present();
                    schedule_quick_geometry_reconfirm(
                        &quick_win, gen, geom.x, geom.y, geom.w, geom.h,
                    );
                }
            }
            emit_quick_layout(&app_handle, &geom.layout);
        }
        geom.layout
    })
    .unwrap_or_else(|| QuickLayoutPayload {
        stage: stage.as_str().to_string(),
        ..QuickLayoutPayload::default()
    })
}

pub(crate) fn get_quick_layout_linux(
    app: &AppHandle,
    stage: QuickStage,
) -> QuickLayoutPayload {
    let app_handle = app.clone();
    run_on_gtk_main_sync(app, move || compute_linux_quick_geom(&app_handle, stage).layout)
        .unwrap_or_else(|| QuickLayoutPayload {
            stage: stage.as_str().to_string(),
            ..QuickLayoutPayload::default()
        })
}

pub(crate) fn hide_quick_linux(app: &AppHandle) {
    let app_handle = app.clone();
    run_on_gtk_main(app, move || {
        QUICK_GEOM_GEN.fetch_add(1, Ordering::SeqCst);
        let state = app_handle.state::<BallState>();
        if let Ok(mut guard) = state.quick_stage.lock() {
            *guard = QuickStage::List;
        }
        if let Some(quick_win) = app_handle.get_webview_window("quick") {
            if let Ok(quick_gtk) = quick_win.gtk_window() {
                quick_gtk.hide();
                let geom = compute_linux_quick_geom(&app_handle, QuickStage::List);
                store_last_quick_rect(
                    &app_handle,
                    geom.x as f64,
                    geom.y as f64,
                    geom.w as f64,
                    geom.h as f64,
                );
                let ball_gtk = app_handle
                    .get_webview_window("ball")
                    .and_then(|b| b.gtk_window().ok());
                apply_quick_utility_hints(&quick_gtk, ball_gtk.as_ref());
                apply_quick_geometry_linux(&quick_win, geom.x, geom.y, geom.w, geom.h);
                emit_quick_reset(&app_handle);
                emit_quick_layout(&app_handle, &geom.layout);
            }
        }
        let _ = app_handle.emit_to("ball", "ball:quick-visibility", false);
        reassert_ball_overlay_linux(&app_handle);
        crate::updater::maybe_apply_pending_restart(&app_handle);
    });
}

fn current_linux_quick_rect(
    app: &AppHandle,
    quick_gtk: &gtk::ApplicationWindow,
) -> (i32, i32, i32, i32) {
    let state = app.state::<BallState>();
    if let Ok(guard) = state.last_quick_rect.lock() {
        if let Some((x, y, w, h)) = *guard {
            return (
                x.round() as i32,
                y.round() as i32,
                w.round() as i32,
                h.round() as i32,
            );
        }
    };
    let (qx, qy) = quick_gtk.position();
    let (qw, qh) = quick_gtk.size();
    if qw > 0 && qh > 0 {
        return (qx, qy, qw, qh);
    }
    let stage = state
        .quick_stage
        .lock()
        .map(|g| *g)
        .unwrap_or(QuickStage::List);
    let geom = compute_linux_quick_geom(app, stage);
    (geom.x, geom.y, geom.w, geom.h)
}

pub(crate) fn move_quick_window_linux(app: &AppHandle, dx: f64, dy: f64) {
    let app_handle = app.clone();
    run_on_gtk_main(app, move || {
        suppress_blur_for(&app_handle, BLUR_SUPPRESS_RESIZE_MS);
        let gen = QUICK_GEOM_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let Some(quick_win) = app_handle.get_webview_window("quick") else {
            return;
        };
        let Ok(quick_gtk) = quick_win.gtk_window() else {
            return;
        };
        let (cur_x, cur_y, cur_w, cur_h) = current_linux_quick_rect(&app_handle, &quick_gtk);
        let wa = workarea_for_point(cur_x + cur_w / 2, cur_y + cur_h / 2);
        let new_x = clamp_i32(
            cur_x + dx.round() as i32,
            wa.x() + EDGE_MARGIN_I32,
            wa.x() + wa.width() - cur_w - EDGE_MARGIN_I32,
        );
        let new_y = clamp_i32(
            cur_y + dy.round() as i32,
            wa.y() + EDGE_MARGIN_I32,
            wa.y() + wa.height() - cur_h - EDGE_MARGIN_I32,
        );
        store_last_quick_rect(
            &app_handle,
            new_x as f64,
            new_y as f64,
            cur_w as f64,
            cur_h as f64,
        );
        let ball_gtk = app_handle
            .get_webview_window("ball")
            .and_then(|b| b.gtk_window().ok());
        apply_quick_utility_hints(&quick_gtk, ball_gtk.as_ref());
        apply_quick_geometry_linux(&quick_win, new_x, new_y, cur_w, cur_h);
        if quick_gtk.is_visible() {
            quick_gtk.set_keep_above(true);
            quick_gtk.stick();
            schedule_quick_geometry_reconfirm(&quick_win, gen, new_x, new_y, cur_w, cur_h);
        }
    });
}

pub(crate) fn resize_quick_window_linux(
    app: &AppHandle,
    width: f64,
    height: f64,
    anchor_right: bool,
) {
    let app_handle = app.clone();
    run_on_gtk_main(app, move || {
        suppress_blur_for(&app_handle, BLUR_SUPPRESS_RESIZE_MS);
        let gen = QUICK_GEOM_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let Some(quick_win) = app_handle.get_webview_window("quick") else {
            return;
        };
        let Ok(quick_gtk) = quick_win.gtk_window() else {
            return;
        };
        let (cur_x, cur_y, cur_w, _cur_h) = current_linux_quick_rect(&app_handle, &quick_gtk);
        let wa = workarea_for_point(cur_x + cur_w / 2, cur_y + 20);
        let scale = current_effective_ui_scale(&app_handle);
        let (w_f, h_f) = crate::display::scaled_stage2_size(
            width,
            height,
            scale,
            wa.width() as f64,
            wa.height() as f64,
        );
        let new_w = w_f.round() as i32;
        let new_h = h_f.round() as i32;
        let raw_x = if anchor_right {
            cur_x + cur_w - new_w
        } else {
            cur_x
        };
        let new_x = clamp_i32(
            raw_x,
            wa.x() + EDGE_MARGIN_I32,
            wa.x() + wa.width() - new_w - EDGE_MARGIN_I32,
        );
        let new_y = clamp_i32(
            cur_y,
            wa.y() + EDGE_MARGIN_I32,
            wa.y() + wa.height() - new_h - EDGE_MARGIN_I32,
        );
        store_last_quick_rect(
            &app_handle,
            new_x as f64,
            new_y as f64,
            new_w as f64,
            new_h as f64,
        );
        let ball_gtk = app_handle
            .get_webview_window("ball")
            .and_then(|b| b.gtk_window().ok());
        apply_quick_utility_hints(&quick_gtk, ball_gtk.as_ref());
        apply_quick_geometry_linux(&quick_win, new_x, new_y, new_w, new_h);
        if quick_gtk.is_visible() {
            quick_gtk.set_keep_above(true);
            quick_gtk.stick();
            schedule_quick_geometry_reconfirm(&quick_win, gen, new_x, new_y, new_w, new_h);
        }
    });
}

pub(crate) fn popup_ball_context_menu(app: &AppHandle) {
    let app_handle = app.clone();
    run_on_gtk_main(app, move || {
        let Some(ball) = app_handle.get_webview_window("ball") else {
            return;
        };
        let Ok(ball_gtk) = ball.gtk_window() else {
            return;
        };
        let Some(gdk_win) = ball_gtk.window() else {
            return;
        };

        let menu = gtk::Menu::new();

        let item_quick = gtk::MenuItem::with_label("快速复制 Playbook");
        let app_quick = app_handle.clone();
        item_quick.connect_activate(move |_| {
            handle_menu_action(&app_quick, "quick_copy");
        });
        menu.append(&item_quick);

        let item_main = gtk::MenuItem::with_label("打开主界面");
        let app_main = app_handle.clone();
        item_main.connect_activate(move |_| {
            handle_menu_action(&app_main, "open_main");
        });
        menu.append(&item_main);

        let item_settings = gtk::MenuItem::with_label("设置");
        let app_settings = app_handle.clone();
        item_settings.connect_activate(move |_| {
            handle_menu_action(&app_settings, "open_settings");
        });
        menu.append(&item_settings);

        let disp = crate::current_display_status(&app_handle);
        let eff_pct = (disp.effective_scale * 100.0).round() as i32;
        let auto_pct = (disp.auto_detected_scale * 100.0).round() as i32;
        let scale_parent = gtk::MenuItem::with_label(&format!("界面缩放 ({eff_pct}%)"));
        let scale_submenu = gtk::Menu::new();

        let auto_prefix = if disp.is_auto { "✓ " } else { "" };
        let item_scale_auto =
            gtk::MenuItem::with_label(&format!("{auto_prefix}自动推荐 ({auto_pct}%)"));
        let app_sauto = app_handle.clone();
        item_scale_auto.connect_activate(move |_| {
            handle_menu_action(&app_sauto, "scale_auto");
        });
        scale_submenu.append(&item_scale_auto);
        scale_submenu.append(&gtk::SeparatorMenuItem::new());

        let item_scale_up = gtk::MenuItem::with_label("界面放大 (+10%)");
        let app_sup = app_handle.clone();
        item_scale_up.connect_activate(move |_| {
            handle_menu_action(&app_sup, "scale_up");
        });
        scale_submenu.append(&item_scale_up);

        let item_scale_down = gtk::MenuItem::with_label("界面缩小 (-10%)");
        let app_sdown = app_handle.clone();
        item_scale_down.connect_activate(move |_| {
            handle_menu_action(&app_sdown, "scale_down");
        });
        scale_submenu.append(&item_scale_down);
        scale_submenu.append(&gtk::SeparatorMenuItem::new());

        for (action_id, preset_val, label) in [
            ("scale_100", 1.0_f64, "100%"),
            ("scale_115", 1.15_f64, "115%"),
            ("scale_125", 1.25_f64, "125%"),
            ("scale_150", 1.5_f64, "150%"),
            ("scale_175", 1.75_f64, "175%"),
        ] {
            let checked = !disp.is_auto && (disp.effective_scale - preset_val).abs() < 0.01;
            let item =
                gtk::MenuItem::with_label(&format!("{}{}", if checked { "✓ " } else { "" }, label));
            let app_preset = app_handle.clone();
            item.connect_activate(move |_| {
                handle_menu_action(&app_preset, action_id);
            });
            scale_submenu.append(&item);
        }

        scale_parent.set_submenu(Some(&scale_submenu));
        menu.append(&scale_parent);

        let item_update = gtk::MenuItem::with_label("检查更新");
        let app_update = app_handle.clone();
        item_update.connect_activate(move |_| {
            handle_menu_action(&app_update, "check_update");
        });
        menu.append(&item_update);

        let sep = gtk::SeparatorMenuItem::new();
        menu.append(&sep);

        let item_hide = gtk::MenuItem::with_label("隐藏悬浮球");
        let app_hide = app_handle.clone();
        item_hide.connect_activate(move |_| {
            handle_menu_action(&app_hide, "hide_ball");
        });
        menu.append(&item_hide);

        let menu_gen = MENU_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        menu.connect_selection_done(move |_| {
            glib::idle_add_local_once(move || {
                if MENU_GEN.load(Ordering::SeqCst) != menu_gen {
                    return;
                }
                ACTIVE_CONTEXT_MENU.with(|slot| {
                    if let Some(m) = slot.borrow_mut().take() {
                        m.detach();
                    }
                });
            });
        });

        ACTIVE_CONTEXT_MENU.with(|slot| {
            if let Some(prev) = slot.borrow_mut().take() {
                prev.popdown();
                prev.detach();
            }
            *slot.borrow_mut() = Some(menu.clone());
        });

        menu.set_attach_widget(Some(&ball_gtk));
        menu.show_all();
        menu.popup_at_rect(
            &gdk_win,
            &gdk::Rectangle::new(
                ORB_INSET_I32,
                ORB_INSET_I32,
                ORB_DIAMETER_I32,
                ORB_DIAMETER_I32,
            ),
            gdk::Gravity::SouthWest,
            gdk::Gravity::NorthWest,
            None,
        );
    });
}

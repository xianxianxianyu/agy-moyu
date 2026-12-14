#![allow(unexpected_cfgs)]

use objc::runtime::{Object, BOOL, NO, YES};
use objc::{class, msg_send, sel, sel_impl, Encode, Encoding};
use tauri::{AppHandle, WebviewWindow};

const NS_WINDOW_COLLECTION_BEHAVIOR_CAN_JOIN_ALL_SPACES: usize = 1 << 0;
const NS_WINDOW_COLLECTION_BEHAVIOR_MOVE_TO_ACTIVE_SPACE: usize = 1 << 1;
const NS_WINDOW_COLLECTION_BEHAVIOR_MANAGED: usize = 1 << 2;
const NS_WINDOW_COLLECTION_BEHAVIOR_TRANSIENT: usize = 1 << 3;
const NS_WINDOW_COLLECTION_BEHAVIOR_STATIONARY: usize = 1 << 4;
const NS_WINDOW_COLLECTION_BEHAVIOR_PARTICIPATES_IN_CYCLE: usize = 1 << 5;
const NS_WINDOW_COLLECTION_BEHAVIOR_IGNORES_CYCLE: usize = 1 << 6;
const NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_PRIMARY: usize = 1 << 7;
const NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_AUXILIARY: usize = 1 << 8;
const NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_NONE: usize = 1 << 9;
const NS_APPLICATION_ACTIVATE_IGNORING_OTHER_APPS: usize = 1 << 1;

#[repr(C)]
#[derive(Copy, Clone, Debug)]
struct NSPoint {
    x: f64,
    y: f64,
}

unsafe impl Encode for NSPoint {
    fn encode() -> Encoding {
        unsafe { Encoding::from_str("{CGPoint=dd}") }
    }
}

#[repr(C)]
#[derive(Copy, Clone, Debug)]
struct NSSize {
    width: f64,
    height: f64,
}

unsafe impl Encode for NSSize {
    fn encode() -> Encoding {
        unsafe { Encoding::from_str("{CGSize=dd}") }
    }
}

#[repr(C)]
#[derive(Copy, Clone, Debug)]
struct NSRect {
    origin: NSPoint,
    size: NSSize,
}

unsafe impl Encode for NSRect {
    fn encode() -> Encoding {
        unsafe { Encoding::from_str("{CGRect={CGPoint=dd}{CGSize=dd}}") }
    }
}

unsafe fn clear_view_backgrounds(view: *mut Object) {
    if view.is_null() {
        return;
    }

    let responds_priv: BOOL = msg_send![view, respondsToSelector: sel!(_setDrawsBackground:)];
    if responds_priv != NO {
        let _: () = msg_send![view, _setDrawsBackground: NO];
    }

    let responds_pub: BOOL = msg_send![view, respondsToSelector: sel!(setDrawsBackground:)];
    if responds_pub != NO {
        let _: () = msg_send![view, setDrawsBackground: NO];
    }

    let responds_subviews: BOOL = msg_send![view, respondsToSelector: sel!(subviews)];
    if responds_subviews != NO {
        let subviews: *mut Object = msg_send![view, subviews];
        if !subviews.is_null() {
            let count: usize = msg_send![subviews, count];
            for idx in 0..count {
                let child: *mut Object = msg_send![subviews, objectAtIndex: idx];
                clear_view_backgrounds(child);
            }
        }
    }
}

unsafe fn primary_screen_height() -> Option<f64> {
    let screens: *mut Object = msg_send![class!(NSScreen), screens];
    let mut screen: *mut Object = std::ptr::null_mut();
    if !screens.is_null() {
        let count: usize = msg_send![screens, count];
        if count > 0 {
            screen = msg_send![screens, objectAtIndex: 0usize];
        }
    }
    if screen.is_null() {
        screen = msg_send![class!(NSScreen), mainScreen];
    }
    if screen.is_null() {
        return None;
    }
    let frame: NSRect = msg_send![screen, frame];
    Some(frame.size.height)
}

pub fn apply_macos_overlay(win: &WebviewWindow, level: isize, make_transparent: bool) {
    let win_clone = win.clone();
    let _ = win.run_on_main_thread(move || {
        let Ok(raw_win) = win_clone.ns_window() else {
            return;
        };
        let ns_win = raw_win as *mut Object;
        if ns_win.is_null() {
            return;
        }

        unsafe {
            let _: () = msg_send![ns_win, setLevel: level];
            let _: () = msg_send![ns_win, setHidesOnDeactivate: NO];

            // Clear mutually-exclusive AppKit collection behavior siblings before setting target bits.
            let existing: usize = msg_send![ns_win, collectionBehavior];
            let cleared_conflicts = NS_WINDOW_COLLECTION_BEHAVIOR_MOVE_TO_ACTIVE_SPACE
                | NS_WINDOW_COLLECTION_BEHAVIOR_MANAGED
                | NS_WINDOW_COLLECTION_BEHAVIOR_TRANSIENT
                | NS_WINDOW_COLLECTION_BEHAVIOR_PARTICIPATES_IN_CYCLE
                | NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_PRIMARY
                | NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_NONE;
            let behavior = (existing & !cleared_conflicts)
                | NS_WINDOW_COLLECTION_BEHAVIOR_CAN_JOIN_ALL_SPACES
                | NS_WINDOW_COLLECTION_BEHAVIOR_STATIONARY
                | NS_WINDOW_COLLECTION_BEHAVIOR_IGNORES_CYCLE
                | NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_AUXILIARY;
            let _: () = msg_send![ns_win, setCollectionBehavior: behavior];

            if make_transparent {
                let _: () = msg_send![ns_win, setOpaque: NO];
                let clear_color: *mut Object = msg_send![class!(NSColor), clearColor];
                if !clear_color.is_null() {
                    let _: () = msg_send![ns_win, setBackgroundColor: clear_color];
                }
                let _: () = msg_send![ns_win, setHasShadow: NO];
                let _: () = msg_send![ns_win, invalidateShadow];

                let content_view: *mut Object = msg_send![ns_win, contentView];
                clear_view_backgrounds(content_view);
            }
        }
    });
}

pub fn set_macos_window_frame(win: &WebviewWindow, x: f64, y: f64, w: f64, h: f64) {
    let win_clone = win.clone();
    let _ = win.run_on_main_thread(move || {
        let Ok(raw_win) = win_clone.ns_window() else {
            return;
        };
        let ns_win = raw_win as *mut Object;
        if ns_win.is_null() {
            return;
        }

        unsafe {
            let Some(primary_h) = primary_screen_height() else {
                return;
            };
            let appkit_y = primary_h - (y + h);
            let rect = NSRect {
                origin: NSPoint { x, y: appkit_y },
                size: NSSize {
                    width: w,
                    height: h,
                },
            };
            let _: () = msg_send![ns_win, setFrame: rect display: YES];
            let _: () = msg_send![ns_win, setHasShadow: NO];
            let _: () = msg_send![ns_win, invalidateShadow];
        }
    });
}

pub fn capture_frontmost_non_self_pid() -> Option<i32> {
    unsafe {
        let workspace: *mut Object = msg_send![class!(NSWorkspace), sharedWorkspace];
        if workspace.is_null() {
            return None;
        }
        let frontmost: *mut Object = msg_send![workspace, frontmostApplication];
        if frontmost.is_null() {
            return None;
        }
        let pid: i32 = msg_send![frontmost, processIdentifier];
        if pid > 0 && pid != std::process::id() as i32 {
            Some(pid)
        } else {
            None
        }
    }
}

pub fn activate_pid(app: &AppHandle, pid: i32) {
    if pid <= 0 || pid == std::process::id() as i32 {
        return;
    }
    let _ = app.run_on_main_thread(move || unsafe {
        let running_app: *mut Object =
            msg_send![class!(NSRunningApplication), runningApplicationWithProcessIdentifier: pid];
        if !running_app.is_null() {
            let _: BOOL = msg_send![
                running_app,
                activateWithOptions: NS_APPLICATION_ACTIVATE_IGNORING_OTHER_APPS
            ];
        }
    });
}

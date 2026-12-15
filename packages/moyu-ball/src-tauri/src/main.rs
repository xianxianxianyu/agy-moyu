// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("MOYU_FORCE_WAYLAND").is_none()
            && std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty())
        {
            std::env::set_var("GDK_BACKEND", "x11");
        }
    }

    moyu_desktop_lib::run();
}

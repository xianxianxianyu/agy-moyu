// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::time::Instant;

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

fn wait_for_old_process_if_restarting() {
    if let Ok(raw_pid) = std::env::var("MOYU_RESTART_WAIT_PID") {
        if let Ok(old_pid) = raw_pid.trim().parse::<u32>() {
            if old_pid != std::process::id() {
                #[cfg(target_os = "linux")]
                {
                    let proc_path = PathBuf::from(format!("/proc/{old_pid}"));
                    let deadline = Instant::now() + Duration::from_millis(2500);
                    while proc_path.exists() && Instant::now() < deadline {
                        std::thread::sleep(Duration::from_millis(40));
                    }
                    std::thread::sleep(Duration::from_millis(150));
                    return;
                }
                #[cfg(target_os = "macos")]
                {
                    use std::process::{Command, Stdio};
                    let pid_str = old_pid.to_string();
                    let deadline = Instant::now() + Duration::from_millis(2500);
                    while Instant::now() < deadline {
                        let alive = Command::new("/bin/kill")
                            .args(["-0", &pid_str])
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status()
                            .is_ok_and(|s| s.success());
                        if !alive {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(40));
                    }
                    std::thread::sleep(Duration::from_millis(150));
                    return;
                }
                #[cfg(target_os = "windows")]
                {
                    std::thread::sleep(Duration::from_millis(450));
                    return;
                }
            }
        }
    }

    if std::env::var_os("MOYU_SELF_RESTART").is_some() {
        std::thread::sleep(Duration::from_millis(400));
    }
}

fn cleanup_startup_leftovers(ball_dir: &Path) {
    let staging_dir = ball_dir.join(".staging");
    if staging_dir.exists() {
        let _ = fs::remove_dir_all(&staging_dir);
    }

    #[cfg(target_os = "windows")]
    {
        let old_exe = ball_dir.join("moyu-desktop.old.exe");
        if old_exe.exists() {
            let _ = fs::remove_file(&old_exe);
        }
    }
}

#[allow(dead_code)]
fn paths_differ(a: &Path, b: &Path) -> bool {
    let ca = fs::canonicalize(a).unwrap_or_else(|_| a.to_path_buf());
    let cb = fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    ca != cb
}

#[allow(dead_code)]
fn is_executable_regular_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[allow(dead_code)]
fn read_installed_commit(meta_path: &Path) -> Option<String> {
    let raw = fs::read_to_string(meta_path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get("commit")?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

#[allow(dead_code)]
fn should_handoff_to_user_binary(
    current_exe: &Path,
    target_bin: &Path,
    meta_commit: Option<&str>,
    build_commit: &str,
) -> bool {
    let Some(installed_commit) = meta_commit.map(str::trim).filter(|c| !c.is_empty()) else {
        return false;
    };
    if installed_commit.eq_ignore_ascii_case("dev") {
        return false;
    }
    if installed_commit.eq_ignore_ascii_case(build_commit.trim()) {
        return false;
    }
    if !is_executable_regular_file(target_bin) {
        return false;
    }
    paths_differ(current_exe, target_bin)
}

#[cfg(target_os = "linux")]
fn maybe_exec_user_updated_binary(ball_dir: &Path) {
    use std::os::unix::process::CommandExt;

    if std::env::var_os("MOYU_EXEC_HANDOFF").is_some()
        || std::env::var_os("MOYU_DISABLE_EXEC_HANDOFF").is_some()
    {
        return;
    }

    let Ok(current_exe) = std::env::current_exe() else {
        return;
    };
    let target_bin = ball_dir.join("moyu-desktop");
    let meta_commit = read_installed_commit(&ball_dir.join("installed-build.json"));
    let build_commit = env!("MOYU_BUILD_COMMIT");

    if !should_handoff_to_user_binary(
        &current_exe,
        &target_bin,
        meta_commit.as_deref(),
        build_commit,
    ) {
        return;
    }

    let err = std::process::Command::new(&target_bin)
        .args(std::env::args_os().skip(1))
        .env("MOYU_EXEC_HANDOFF", "1")
        .exec();
    eprintln!(
        "[moyu] Warning: handoff exec({}) failed: {}",
        target_bin.display(),
        err
    );
}

fn main() {
    wait_for_old_process_if_restarting();

    let ball_dir = resolve_moyu_home().join("ball");
    cleanup_startup_leftovers(&ball_dir);

    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("MOYU_FORCE_WAYLAND").is_none()
            && std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty())
        {
            std::env::set_var("GDK_BACKEND", "x11");
        }
        maybe_exec_user_updated_binary(&ball_dir);
    }

    moyu_desktop_lib::run();
}

#[cfg(test)]
mod tests {
    use super::{read_installed_commit, should_handoff_to_user_binary};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("moyu-main-{label}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn handoff_decision_respects_commit_and_executable_target() {
        let tmp = make_temp_dir("handoff");
        let cur_exe = tmp.join("usr-bin-moyu-desktop");
        let user_bin = tmp.join("moyu-desktop");
        let meta_path = tmp.join("installed-build.json");
        fs::write(&cur_exe, b"old").expect("write cur_exe");
        fs::write(&user_bin, b"new").expect("write user_bin");
        fs::write(&meta_path, r#"{"commit":"abc123456789"}"#).expect("write meta");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&user_bin, fs::Permissions::from_mode(0o644)).expect("chmod 644");
            assert!(!should_handoff_to_user_binary(
                &cur_exe,
                &user_bin,
                read_installed_commit(&meta_path).as_deref(),
                "oldcommit"
            ));
            fs::set_permissions(&user_bin, fs::Permissions::from_mode(0o755)).expect("chmod 755");
        }

        assert!(should_handoff_to_user_binary(
            &cur_exe,
            &user_bin,
            read_installed_commit(&meta_path).as_deref(),
            "oldcommit"
        ));
        assert!(!should_handoff_to_user_binary(
            &cur_exe,
            &user_bin,
            read_installed_commit(&meta_path).as_deref(),
            "abc123456789"
        ));
        assert!(!should_handoff_to_user_binary(
            &user_bin,
            &user_bin,
            read_installed_commit(&meta_path).as_deref(),
            "oldcommit"
        ));
        assert!(!should_handoff_to_user_binary(
            &cur_exe,
            &user_bin,
            Some("dev"),
            "oldcommit"
        ));
        assert!(!should_handoff_to_user_binary(
            &cur_exe,
            &user_bin,
            None,
            "oldcommit"
        ));

        let _ = fs::remove_dir_all(&tmp);
    }
}

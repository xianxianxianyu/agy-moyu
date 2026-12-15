use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tar::Archive;
use tauri::{AppHandle, Emitter, Manager};

use crate::{home_dir_path, read_config_json, resolve_config_path, resolve_moyu_home, BallState};

pub const BUILD_COMMIT: &str = env!("MOYU_BUILD_COMMIT");
#[allow(dead_code)]
pub const BUILD_TIMESTAMP: &str = env!("MOYU_BUILD_TIMESTAMP");
pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/xianxianxianyu/agy-moyu/releases/download/desktop-latest/desktop-manifest.json";

const STARTUP_CHECK_DELAY_SECS: u64 = 20;
const BACKGROUND_CHECK_INTERVAL_SECS: u64 = 30 * 60;

static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static HUB_SYNC_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

struct UpdateInFlightGuard;

impl UpdateInFlightGuard {
    fn try_acquire() -> Option<Self> {
        if UPDATE_IN_PROGRESS
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            Some(Self)
        } else {
            None
        }
    }
}

impl Drop for UpdateInFlightGuard {
    fn drop(&mut self) {
        UPDATE_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestAsset {
    pub url: String,
    pub sha256: String,
    #[serde(default)]
    pub size: Option<u64>,
    #[serde(default)]
    pub binary: Option<String>,
    #[serde(default)]
    pub deb_url: Option<String>,
    #[serde(default)]
    pub app_image_url: Option<String>,
    #[serde(default)]
    pub app_image_sha256: Option<String>,
    #[serde(default)]
    pub dmg_url: Option<String>,
    #[serde(default)]
    pub installer_url: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopManifest {
    pub version: String,
    pub commit: String,
    #[serde(default)]
    pub short_commit: Option<String>,
    #[serde(default)]
    pub built_at: Option<String>,
    pub assets: HashMap<String, ManifestAsset>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledBuildMeta {
    pub version: String,
    pub commit: String,
    pub short_commit: String,
    pub updated_at: String,
    pub binary_path: String,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdateOutcome {
    UpToDate {
        commit: String,
    },
    Installed {
        binary_path: PathBuf,
        commit: String,
        version: String,
    },
}

pub fn platform_key_for(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("linux", "x86_64") => Some("linux-x64"),
        ("macos", "aarch64") => Some("darwin-arm64"),
        ("macos", "x86_64") => Some("darwin-x64"),
        ("windows", "x86_64") => Some("win32-x64"),
        _ => None,
    }
}

pub fn current_platform_key() -> Option<&'static str> {
    platform_key_for(std::env::consts::OS, std::env::consts::ARCH)
}

fn is_auto_update_enabled_with(env_val: Option<&str>, cfg: Option<&serde_json::Value>) -> bool {
    if let Some(raw) = env_val {
        let lower = raw.trim().to_ascii_lowercase();
        if matches!(lower.as_str(), "0" | "false" | "off" | "no") {
            return false;
        }
        if matches!(lower.as_str(), "1" | "true" | "on" | "yes") {
            return true;
        }
    }

    if let Some(flag) = cfg
        .and_then(|c| c.get("ball"))
        .and_then(|b| b.get("autoUpdate"))
        .and_then(|v| v.as_bool())
    {
        return flag;
    }

    true
}

pub fn is_auto_update_enabled() -> bool {
    let env_val = std::env::var("MOYU_BALL_AUTO_UPDATE").ok();
    let cfg_path = resolve_config_path(&resolve_moyu_home());
    let cfg = read_config_json(&cfg_path);
    is_auto_update_enabled_with(env_val.as_deref(), cfg.as_ref())
}

fn is_force_update_check() -> bool {
    std::env::var("MOYU_FORCE_UPDATE_CHECK")
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

pub fn should_apply_update(build_commit: &str, manifest_commit: &str, force_check: bool) -> bool {
    let mc = manifest_commit.trim();
    if mc.is_empty() {
        return false;
    }
    let bc = build_commit.trim();
    if (bc.is_empty() || bc.eq_ignore_ascii_case("dev")) && !force_check {
        return false;
    }
    !bc.eq_ignore_ascii_case(mc)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HubHealthProbe {
    Healthy { commit: Option<String> },
    MissingEndpoint,
    Unreachable,
}

pub fn is_local_hub_url(hub_url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(hub_url.trim()) else {
        return false;
    };
    matches!(
        parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref(),
        Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
    )
}

pub fn hub_needs_sync(build_commit: &str, health_commit: Option<&str>) -> bool {
    let bc = build_commit.trim();
    if bc.is_empty() || bc.eq_ignore_ascii_case("dev") {
        return false;
    }
    let Some(raw_hc) = health_commit else {
        return true;
    };
    let hc = raw_hc.trim();
    if hc.is_empty() {
        return true;
    }
    let bc_low = bc.to_ascii_lowercase();
    let hc_low = hc.to_ascii_lowercase();
    if bc_low == hc_low {
        return false;
    }
    if bc_low.len() >= 7
        && hc_low.len() >= 7
        && (bc_low.starts_with(&hc_low) || hc_low.starts_with(&bc_low))
    {
        return false;
    }
    true
}

pub fn find_moyu_cli(home_dir: &Path) -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("MOYU_CLI_BIN") {
        let p = PathBuf::from(raw.trim());
        if p.is_file() {
            return Some(p);
        }
    }

    #[cfg(target_os = "windows")]
    let bin_names: &[&str] = &["moyu.cmd", "moyu.exe", "moyu"];
    #[cfg(not(target_os = "windows"))]
    let bin_names: &[&str] = &["moyu"];

    if let Ok(path_env) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_env) {
            for name in bin_names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    let mut fallbacks = vec![home_dir.join(".local").join("bin").join("moyu")];
    #[cfg(not(target_os = "windows"))]
    {
        fallbacks.push(PathBuf::from("/usr/local/bin/moyu"));
        fallbacks.push(PathBuf::from("/opt/homebrew/bin/moyu"));
    }
    fallbacks.into_iter().find(|p| p.is_file())
}

pub fn probe_local_hub_health(hub_url: &str, timeout: Duration) -> HubHealthProbe {
    let clean = hub_url.trim().trim_end_matches('/');
    if clean.is_empty() {
        return HubHealthProbe::Unreachable;
    }
    let url = format!("{clean}/api/health");
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(timeout)
        .timeout(timeout)
        .build();
    match agent
        .get(&url)
        .set("Accept", "application/json")
        .set("User-Agent", "moyu-desktop-updater")
        .call()
    {
        Ok(resp) => {
            let commit = resp
                .into_json::<serde_json::Value>()
                .ok()
                .and_then(|val| {
                    val.get("commit")
                        .and_then(|v| v.as_str())
                        .or_else(|| val.get("shortCommit").and_then(|v| v.as_str()))
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                });
            HubHealthProbe::Healthy { commit }
        }
        Err(ureq::Error::Status(404, _)) => HubHealthProbe::MissingEndpoint,
        Err(_) => HubHealthProbe::Unreachable,
    }
}

fn check_hub_reachable(hub_url: &str) -> bool {
    match probe_local_hub_health(hub_url, Duration::from_secs(1)) {
        HubHealthProbe::Healthy { .. } => true,
        HubHealthProbe::MissingEndpoint => {
            let clean = hub_url.trim().trim_end_matches('/');
            let agent = ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(1))
                .timeout(Duration::from_secs(1))
                .build();
            agent.get(&format!("{clean}/api/vaults")).call().is_ok()
        }
        HubHealthProbe::Unreachable => false,
    }
}

struct HubSyncGuard;

impl HubSyncGuard {
    fn try_acquire() -> Option<Self> {
        if HUB_SYNC_IN_PROGRESS
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            Some(Self)
        } else {
            None
        }
    }
}

impl Drop for HubSyncGuard {
    fn drop(&mut self) {
        HUB_SYNC_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

pub(crate) fn sync_local_hub_if_needed(app: &AppHandle, hub_url: &str) {
    if !is_local_hub_url(hub_url) {
        return;
    }
    if BUILD_COMMIT.trim().is_empty() || BUILD_COMMIT.eq_ignore_ascii_case("dev") {
        return;
    }
    let Some(_guard) = HubSyncGuard::try_acquire() else {
        return;
    };

    let probe = probe_local_hub_health(hub_url, Duration::from_secs(2));
    let needs_sync = match probe {
        HubHealthProbe::Unreachable => false,
        HubHealthProbe::MissingEndpoint => true,
        HubHealthProbe::Healthy { commit } => hub_needs_sync(BUILD_COMMIT, commit.as_deref()),
    };
    if !needs_sync {
        return;
    }

    let Some(cli_bin) = find_moyu_cli(&home_dir_path()) else {
        eprintln!("[moyu] Hub sync needed, but local `moyu` CLI was not found on PATH.");
        return;
    };

    eprintln!(
        "[moyu] Local Hub at {hub_url} differs from desktop build {}; running `{} update --no-ball`...",
        &BUILD_COMMIT[..BUILD_COMMIT.len().min(7)],
        cli_bin.display()
    );

    let mut cmd = Command::new(&cli_bin);
    cmd.args(["update", "--no-ball", "--force"])
        .env("MOYU_HOME", resolve_moyu_home())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    match cmd.output() {
        Ok(out) if !out.status.success() => {
            let err_txt = String::from_utf8_lossy(&out.stderr);
            eprintln!(
                "[moyu] Local Hub sync exited with {}: {}",
                out.status,
                err_txt.trim()
            );
        }
        Err(err) => {
            eprintln!("[moyu] Failed to invoke local Hub sync: {err}");
            return;
        }
        Ok(_) => {}
    }

    for _ in 0..20 {
        if check_hub_reachable(hub_url) {
            let app_main = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(quick) = app_main.get_webview_window("quick") {
                    let _ = quick.eval("window.location.reload();");
                }
                if let Some(main_win) = app_main.get_webview_window("main") {
                    let _ = main_win.eval("window.location.reload();");
                }
            });
            return;
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

fn fetch_manifest_from_url(url: &str, total_timeout: Duration) -> Result<DesktopManifest, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(4).min(total_timeout))
        .timeout(total_timeout)
        .build();
    let resp = agent
        .get(url)
        .set("Accept", "application/json")
        .set("User-Agent", "moyu-desktop-updater")
        .call()
        .map_err(|err| format!("GET {url} failed: {err}"))?;
    let manifest: DesktopManifest = resp
        .into_json()
        .map_err(|err| format!("Invalid manifest JSON from {url}: {err}"))?;
    if manifest.commit.trim().is_empty() || manifest.assets.is_empty() {
        return Err(format!("Incomplete manifest payload from {url}"));
    }
    Ok(manifest)
}

pub fn fetch_manifest_with_default(
    hub_url: &str,
    manifest_url_override: Option<&str>,
    fallback_url: &str,
) -> Result<DesktopManifest, String> {
    if let Some(override_url) = manifest_url_override.map(str::trim).filter(|u| !u.is_empty()) {
        return fetch_manifest_from_url(override_url, Duration::from_secs(12));
    }

    let clean_hub = hub_url.trim().trim_end_matches('/');
    if !clean_hub.is_empty() {
        let hub_manifest_url = format!("{clean_hub}/api/ball/release-manifest");
        if let Ok(manifest) = fetch_manifest_from_url(&hub_manifest_url, Duration::from_secs(4)) {
            return Ok(manifest);
        }
    }

    fetch_manifest_from_url(fallback_url, Duration::from_secs(12))
}

#[allow(dead_code)]
pub fn fetch_manifest(
    hub_url: &str,
    manifest_url_override: Option<&str>,
) -> Result<DesktopManifest, String> {
    fetch_manifest_with_default(hub_url, manifest_url_override, DEFAULT_MANIFEST_URL)
}

fn format_hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn cleanup_staging_for_file(dest_path: &Path) {
    let _ = fs::remove_file(dest_path);
    if let Some(parent) = dest_path.parent() {
        if parent.file_name().and_then(|n| n.to_str()) == Some(".staging") {
            let _ = fs::remove_dir_all(parent);
        }
    }
}

pub fn download_and_verify(
    url: &str,
    expected_sha256: &str,
    dest_path: &Path,
) -> Result<String, String> {
    let expected = expected_sha256.trim().to_ascii_lowercase();
    if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("Invalid expected SHA-256 digest: '{expected_sha256}'"));
    }

    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create staging dir {}: {err}", parent.display()))?;
    }

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(180))
        .build();

    let resp = match agent
        .get(url)
        .set("User-Agent", "moyu-desktop-updater")
        .call()
    {
        Ok(r) => r,
        Err(err) => {
            cleanup_staging_for_file(dest_path);
            return Err(format!("Download {url} failed: {err}"));
        }
    };

    let file = match File::create(dest_path) {
        Ok(f) => f,
        Err(err) => {
            cleanup_staging_for_file(dest_path);
            return Err(format!("Failed to create {}: {err}", dest_path.display()));
        }
    };

    let mut writer = BufWriter::new(file);
    let mut reader = resp.into_reader();
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];

    loop {
        let read_n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) => {
                drop(writer);
                cleanup_staging_for_file(dest_path);
                return Err(format!("Stream read error from {url}: {err}"));
            }
        };
        hasher.update(&buf[..read_n]);
        if let Err(err) = writer.write_all(&buf[..read_n]) {
            drop(writer);
            cleanup_staging_for_file(dest_path);
            return Err(format!("Write error to {}: {err}", dest_path.display()));
        }
    }

    if let Err(err) = writer.flush() {
        drop(writer);
        cleanup_staging_for_file(dest_path);
        return Err(format!("Flush error on {}: {err}", dest_path.display()));
    }
    drop(writer);

    let actual = format_hex_lower(&hasher.finalize());
    if actual != expected {
        cleanup_staging_for_file(dest_path);
        return Err(format!(
            "SHA-256 mismatch for {url}: expected {expected}, got {actual}"
        ));
    }

    Ok(actual)
}

fn find_entry_named(root: &Path, target_name: &str, want_dir: bool) -> Option<PathBuf> {
    let entries = fs::read_dir(root).ok()?;
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        let name = entry.file_name();
        let is_dir = p.is_dir();
        if name == target_name && is_dir == want_dir {
            return Some(p);
        }
        if is_dir {
            subdirs.push(p);
        }
    }
    for sub in subdirs {
        if let Some(found) = find_entry_named(&sub, target_name, want_dir) {
            return Some(found);
        }
    }
    None
}

fn unpack_targz_pure_rust(archive_path: &Path, extract_dir: &Path) -> Result<(), String> {
    let file = File::open(archive_path)
        .map_err(|err| format!("Failed to open archive {}: {err}", archive_path.display()))?;
    let gz = GzDecoder::new(file);
    let mut archive = Archive::new(gz);
    archive
        .unpack(extract_dir)
        .map_err(|err| format!("Failed to unpack {}: {err}", archive_path.display()))?;
    Ok(())
}

fn format_desktop_entry(binary_path: &Path) -> String {
    let bin_str = binary_path.to_string_lossy();
    let exec_value = if bin_str.contains(' ') {
        format!("\"{}\"", bin_str.replace('"', "\\\""))
    } else {
        bin_str.to_string()
    };
    format!(
        "[Desktop Entry]\nType=Application\nVersion=1.0\nName=moyu\nComment=moyu desktop companion\nExec={exec_value}\nTerminal=false\nCategories=Utility;Development;\n"
    )
}

fn write_linux_desktop_entry(home_dir: &Path, binary_path: &Path) -> Result<(), String> {
    let apps_dir = home_dir.join(".local").join("share").join("applications");
    fs::create_dir_all(&apps_dir)
        .map_err(|err| format!("Failed to create {}: {err}", apps_dir.display()))?;
    let desktop_file = apps_dir.join("moyu.desktop");
    let content = format_desktop_entry(binary_path);
    fs::write(&desktop_file, content)
        .map_err(|err| format!("Failed to write {}: {err}", desktop_file.display()))?;
    Ok(())
}

pub fn install_archive_into_ball_dir(
    archive_path: &Path,
    ball_dir: &Path,
    platform_key: &str,
    home_dir: &Path,
) -> Result<PathBuf, String> {
    fs::create_dir_all(ball_dir)
        .map_err(|err| format!("Failed to create {}: {err}", ball_dir.display()))?;
    let extract_dir = ball_dir.join(".staging").join("extract");
    if extract_dir.exists() {
        let _ = fs::remove_dir_all(&extract_dir);
    }
    fs::create_dir_all(&extract_dir)
        .map_err(|err| format!("Failed to create {}: {err}", extract_dir.display()))?;

    match platform_key {
        "linux-x64" => {
            unpack_targz_pure_rust(archive_path, &extract_dir)?;
            let src_bin = find_entry_named(&extract_dir, "moyu-desktop", false)
                .ok_or_else(|| "Archive missing moyu-desktop binary".to_string())?;
            let new_bin = ball_dir.join("moyu-desktop.new");
            let final_bin = ball_dir.join("moyu-desktop");
            let _ = fs::remove_file(&new_bin);
            fs::copy(&src_bin, &new_bin)
                .map_err(|err| format!("Failed to stage {}: {err}", new_bin.display()))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&new_bin, fs::Permissions::from_mode(0o755))
                    .map_err(|err| format!("Failed to chmod {}: {err}", new_bin.display()))?;
            }
            fs::rename(&new_bin, &final_bin)
                .map_err(|err| format!("Failed to install {}: {err}", final_bin.display()))?;

            let stale_appimage = ball_dir.join("moyu.AppImage");
            if stale_appimage.exists() {
                let _ = fs::remove_file(&stale_appimage);
            }
            write_linux_desktop_entry(home_dir, &final_bin)?;
            Ok(final_bin)
        }
        "darwin-arm64" | "darwin-x64" => {
            let status = Command::new("/usr/bin/tar")
                .arg("-xzf")
                .arg(archive_path)
                .arg("-C")
                .arg(&extract_dir)
                .status()
                .map_err(|err| format!("Failed to run /usr/bin/tar: {err}"))?;
            if !status.success() {
                return Err(format!("/usr/bin/tar exited with status {status}"));
            }
            let src_app = find_entry_named(&extract_dir, "moyu.app", true)
                .ok_or_else(|| "Archive missing moyu.app bundle".to_string())?;
            let app_new = ball_dir.join("moyu.app.new");
            let app_final = ball_dir.join("moyu.app");
            if app_new.exists() {
                let _ = fs::remove_dir_all(&app_new);
            }
            fs::rename(&src_app, &app_new)
                .map_err(|err| format!("Failed to stage {}: {err}", app_new.display()))?;
            if app_final.exists() {
                fs::remove_dir_all(&app_final)
                    .map_err(|err| format!("Failed to remove old {}: {err}", app_final.display()))?;
            }
            fs::rename(&app_new, &app_final)
                .map_err(|err| format!("Failed to install {}: {err}", app_final.display()))?;

            #[cfg(target_os = "macos")]
            {
                let _ = Command::new("/usr/bin/xattr")
                    .args(["-dr", "com.apple.quarantine"])
                    .arg(&app_final)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }

            let primary_bin = app_final.join("Contents").join("MacOS").join("moyu-desktop");
            if primary_bin.is_file() {
                Ok(primary_bin)
            } else {
                let fallback_bin = app_final.join("Contents").join("MacOS").join("moyu");
                if fallback_bin.is_file() {
                    Ok(fallback_bin)
                } else {
                    Err(format!(
                        "Installed bundle missing executable under {}",
                        app_final.display()
                    ))
                }
            }
        }
        "win32-x64" => {
            unpack_targz_pure_rust(archive_path, &extract_dir)?;
            let src_exe = find_entry_named(&extract_dir, "moyu-desktop.exe", false)
                .ok_or_else(|| "Archive missing moyu-desktop.exe binary".to_string())?;
            let new_exe = ball_dir.join("moyu-desktop.new.exe");
            let final_exe = ball_dir.join("moyu-desktop.exe");
            let old_exe = ball_dir.join("moyu-desktop.old.exe");
            let _ = fs::remove_file(&new_exe);
            fs::copy(&src_exe, &new_exe)
                .map_err(|err| format!("Failed to stage {}: {err}", new_exe.display()))?;
            if final_exe.exists() {
                let _ = fs::remove_file(&old_exe);
                fs::rename(&final_exe, &old_exe).map_err(|err| {
                    format!(
                        "Failed to rotate running {} to {}: {err}",
                        final_exe.display(),
                        old_exe.display()
                    )
                })?;
            }
            fs::rename(&new_exe, &final_exe)
                .map_err(|err| format!("Failed to install {}: {err}", final_exe.display()))?;
            Ok(final_exe)
        }
        other => Err(format!("Unsupported desktop update platform '{other}'")),
    }
}

fn format_utc_iso_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let min = (rem % 3_600) / 60;
    let sec = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

pub fn write_installed_build_meta(ball_dir: &Path, meta: &InstalledBuildMeta) -> Result<(), String> {
    fs::create_dir_all(ball_dir)
        .map_err(|err| format!("Failed to create {}: {err}", ball_dir.display()))?;
    let meta_path = ball_dir.join("installed-build.json");
    let tmp_path = ball_dir.join(format!("installed-build.{}.tmp", std::process::id()));
    let json = serde_json::to_string_pretty(meta)
        .map_err(|err| format!("Failed to serialize build metadata: {err}"))?;
    fs::write(&tmp_path, format!("{json}\n"))
        .map_err(|err| format!("Failed to write {}: {err}", tmp_path.display()))?;
    fs::rename(&tmp_path, &meta_path)
        .map_err(|err| format!("Failed to finalize {}: {err}", meta_path.display()))?;
    Ok(())
}

pub fn perform_update_to_dir(
    hub_url: &str,
    manifest_url_override: Option<&str>,
    fallback_manifest_url: &str,
    platform_key: &str,
    build_commit: &str,
    force_check: bool,
    ball_dir: &Path,
    home_dir: &Path,
    on_update_found: Option<&dyn Fn(&DesktopManifest)>,
) -> Result<UpdateOutcome, String> {
    let manifest = fetch_manifest_with_default(hub_url, manifest_url_override, fallback_manifest_url)?;
    if !should_apply_update(build_commit, &manifest.commit, force_check) {
        return Ok(UpdateOutcome::UpToDate {
            commit: manifest.commit,
        });
    }

    let asset = manifest
        .assets
        .get(platform_key)
        .ok_or_else(|| format!("Manifest missing asset for platform '{platform_key}'"))?;

    if let Some(cb) = on_update_found {
        cb(&manifest);
    }

    let staging_dir = ball_dir.join(".staging");
    if staging_dir.exists() {
        let _ = fs::remove_dir_all(&staging_dir);
    }
    let archive_path = staging_dir.join("update.tar.gz");
    let verified_sha = download_and_verify(&asset.url, &asset.sha256, &archive_path)?;
    let binary_path = match install_archive_into_ball_dir(&archive_path, ball_dir, platform_key, home_dir) {
        Ok(p) => p,
        Err(err) => {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(err);
        }
    };

    let short_commit = manifest
        .short_commit
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| manifest.commit.chars().take(7).collect());
    let meta = InstalledBuildMeta {
        version: manifest.version.clone(),
        commit: manifest.commit.clone(),
        short_commit,
        updated_at: format_utc_iso_now(),
        binary_path: binary_path.to_string_lossy().to_string(),
        sha256: verified_sha,
    };
    if let Err(err) = write_installed_build_meta(ball_dir, &meta) {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(err);
    }
    let _ = fs::remove_dir_all(&staging_dir);

    Ok(UpdateOutcome::Installed {
        binary_path,
        commit: manifest.commit,
        version: manifest.version,
    })
}

fn is_window_visible(app: &AppHandle, label: &str) -> bool {
    let Some(win) = app.get_webview_window(label) else {
        return false;
    };
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::WidgetExt;
        if let Ok(gtk_win) = win.gtk_window() {
            return gtk_win.is_visible();
        }
    }
    win.is_visible().unwrap_or(false)
}

pub(crate) fn spawn_and_exit_for_restart(app: &AppHandle, binary_path: &Path) {
    let state = app.state::<BallState>();
    if state.exiting.swap(true, Ordering::SeqCst) {
        return;
    }

    let mut cmd = Command::new(binary_path);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env("MOYU_SELF_RESTART", "1")
        .env("MOYU_RESTART_WAIT_PID", std::process::id().to_string())
        .env("MOYU_EXEC_HANDOFF", "1");

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x00000008;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW);
    }

    match cmd.spawn() {
        Ok(child) => {
            if let Some(parent) = state.pid_file.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::write(&state.pid_file, format!("{}\n", child.id()));
            app.exit(0);
        }
        Err(err) => {
            state.exiting.store(false, Ordering::SeqCst);
            eprintln!(
                "[moyu] Updater: failed to relaunch {}: {}",
                binary_path.display(),
                err
            );
        }
    }
}

pub(crate) fn maybe_apply_pending_restart(app: &AppHandle) {
    let state = app.state::<BallState>();
    if !state.pending_restart.load(Ordering::SeqCst) {
        return;
    }
    if is_window_visible(app, "quick") || is_window_visible(app, "main") {
        return;
    }
    let bin_opt = state
        .pending_restart_binary
        .lock()
        .ok()
        .and_then(|mut g| g.take());
    state.pending_restart.store(false, Ordering::SeqCst);
    if let Some(binary_path) = bin_opt {
        spawn_and_exit_for_restart(app, &binary_path);
    }
}

fn pulse_orb_for_update(app: &AppHandle) {
    let _ = app.emit_to("ball", "ball:update-pulse", ());
    let _ = app.emit_to("ball", "ball:copied-pulse", ());
}

fn run_update_once(app: &AppHandle, manual: bool) {
    let Some(_guard) = UpdateInFlightGuard::try_acquire() else {
        return;
    };
    let Some(platform_key) = current_platform_key() else {
        return;
    };

    let hub_url = {
        let state = app.state::<BallState>();
        state.hub_url.clone()
    };
    let manifest_override = std::env::var("MOYU_DESKTOP_MANIFEST_URL").ok();
    let force_check = is_force_update_check();
    let ball_dir = resolve_moyu_home().join("ball");
    let home_dir = home_dir_path();

    let app_for_cb = app.clone();
    let on_found_cb = move |_manifest: &DesktopManifest| {
        if manual {
            pulse_orb_for_update(&app_for_cb);
        }
    };
    let cb_ref: Option<&dyn Fn(&DesktopManifest)> = if manual { Some(&on_found_cb) } else { None };

    match perform_update_to_dir(
        &hub_url,
        manifest_override.as_deref(),
        DEFAULT_MANIFEST_URL,
        platform_key,
        BUILD_COMMIT,
        force_check,
        &ball_dir,
        &home_dir,
        cb_ref,
    ) {
        Ok(UpdateOutcome::UpToDate { commit }) => {
            if manual {
                eprintln!("[moyu] Updater: already up to date ({commit})");
            }
            sync_local_hub_if_needed(app, &hub_url);
        }
        Ok(UpdateOutcome::Installed {
            binary_path,
            commit,
            ..
        }) => {
            eprintln!(
                "[moyu] Updater: staged new release {commit} at {}",
                binary_path.display()
            );
            let app_main = app.clone();
            let _ = app.run_on_main_thread(move || {
                if !manual && (is_window_visible(&app_main, "quick") || is_window_visible(&app_main, "main")) {
                    let state = app_main.state::<BallState>();
                    if let Ok(mut guard) = state.pending_restart_binary.lock() {
                        *guard = Some(binary_path);
                    }
                    state.pending_restart.store(true, Ordering::SeqCst);
                } else {
                    spawn_and_exit_for_restart(&app_main, &binary_path);
                }
            });
        }
        Err(err) => {
            eprintln!("[moyu] Updater warning: {err}");
            sync_local_hub_if_needed(app, &hub_url);
        }
    }
}

pub(crate) fn start_background_updater(app: AppHandle) {
    std::thread::Builder::new()
        .name("moyu-bg-updater".to_string())
        .spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            if is_auto_update_enabled() {
                let hub_url = {
                    let state = app.state::<BallState>();
                    state.hub_url.clone()
                };
                sync_local_hub_if_needed(&app, &hub_url);
            }
            std::thread::sleep(Duration::from_secs(STARTUP_CHECK_DELAY_SECS.saturating_sub(2)));
            loop {
                if is_auto_update_enabled() {
                    run_update_once(&app, false);
                }
                std::thread::sleep(Duration::from_secs(BACKGROUND_CHECK_INTERVAL_SECS));
            }
        })
        .ok();
}

pub(crate) fn trigger_manual_update_check(app: AppHandle) {
    std::thread::Builder::new()
        .name("moyu-manual-updater".to_string())
        .spawn(move || {
            run_update_once(&app, true);
        })
        .ok();
}

#[cfg(test)]
mod tests {
    use super::{
        format_desktop_entry, hub_needs_sync, is_auto_update_enabled_with, is_local_hub_url,
        perform_update_to_dir, platform_key_for, probe_local_hub_health, should_apply_update,
        HubHealthProbe, UpdateOutcome,
    };
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use sha2::{Digest, Sha256};
    use std::collections::HashMap;
    use std::fs;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::thread;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use tar::Builder;

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir =
            std::env::temp_dir().join(format!("moyu-updater-{label}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn build_targz_bytes(entries: &[(&str, &[u8], u32)]) -> Vec<u8> {
        let mut gz_buf = Vec::new();
        {
            let encoder = GzEncoder::new(&mut gz_buf, Compression::default());
            let mut tar_builder = Builder::new(encoder);
            for (name, content, mode) in entries {
                let mut header = tar::Header::new_gnu();
                header.set_size(content.len() as u64);
                header.set_mode(*mode);
                header.set_cksum();
                tar_builder
                    .append_data(&mut header, Path::new(name), *content)
                    .expect("append tar entry");
            }
            let encoder = tar_builder.into_inner().expect("finish tar");
            encoder.finish().expect("finish gzip");
        }
        gz_buf
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(bytes);
        super::format_hex_lower(&h.finalize())
    }

    fn spawn_http_server(
        routes: HashMap<String, (u16, &'static str, Vec<u8>)>,
    ) -> (String, Arc<AtomicBool>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test server");
        listener.set_nonblocking(true).expect("set nonblocking");
        let addr = listener.local_addr().expect("local addr");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop);

        let handle = thread::spawn(move || {
            while !stop_clone.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let mut req_buf = [0u8; 4096];
                        let n = stream.read(&mut req_buf).unwrap_or(0);
                        let req_str = String::from_utf8_lossy(&req_buf[..n]);
                        let path = req_str
                            .lines()
                            .next()
                            .and_then(|line| line.split_whitespace().nth(1))
                            .unwrap_or("/");
                        if let Some((status, content_type, body)) = routes.get(path) {
                            let header = format!(
                                "HTTP/1.1 {status} OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                body.len()
                            );
                            let _ = stream.write_all(header.as_bytes());
                            let _ = stream.write_all(body);
                        } else {
                            let body = b"Not Found";
                            let header = format!(
                                "HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                body.len()
                            );
                            let _ = stream.write_all(header.as_bytes());
                            let _ = stream.write_all(body);
                        }
                        let _ = stream.flush();
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        (format!("http://{addr}"), stop, handle)
    }

    #[test]
    fn maps_platform_keys_and_update_decisions() {
        assert_eq!(platform_key_for("linux", "x86_64"), Some("linux-x64"));
        assert_eq!(platform_key_for("macos", "aarch64"), Some("darwin-arm64"));
        assert_eq!(platform_key_for("macos", "x86_64"), Some("darwin-x64"));
        assert_eq!(platform_key_for("windows", "x86_64"), Some("win32-x64"));
        assert_eq!(platform_key_for("linux", "aarch64"), None);

        assert!(!should_apply_update("dev", "abc1234", false));
        assert!(should_apply_update("dev", "abc1234", true));
        assert!(!should_apply_update("AbC1234", "abc1234", true));
        assert!(!should_apply_update("abc1234", "", true));
        assert!(should_apply_update("1111111", "2222222", false));

        assert!(is_auto_update_enabled_with(None, None));
        let disabled_cfg = serde_json::json!({ "ball": { "autoUpdate": false } });
        assert!(!is_auto_update_enabled_with(None, Some(&disabled_cfg)));
        let enabled_cfg = serde_json::json!({ "ball": { "autoUpdate": true } });
        assert!(is_auto_update_enabled_with(None, Some(&enabled_cfg)));
        assert!(!is_auto_update_enabled_with(Some("0"), Some(&enabled_cfg)));
    }

    #[test]
    fn formats_xdg_desktop_entry_cleanly() {
        let entry = format_desktop_entry(Path::new("/home/alice/.moyu/ball/moyu-desktop"));
        assert!(entry.contains("Name=moyu\n"));
        assert!(entry.contains("Exec=/home/alice/.moyu/ball/moyu-desktop\n"));
        assert!(entry.contains("Terminal=false\n"));
        assert!(entry.contains("Type=Application\n"));
    }

    #[test]
    fn downloads_verifies_extracts_linux_and_win32_and_handles_fallback_and_tamper() {
        let tmp = make_temp_dir("http-e2e");
        let home_dir = tmp.join("home");
        let ball_dir = home_dir.join(".moyu").join("ball");
        fs::create_dir_all(&ball_dir).expect("create ball_dir");

        // Pre-populate stale AppImage and pre-existing Linux binary to verify atomic replacement + cleanup
        let stale_appimage = ball_dir.join("moyu.AppImage");
        fs::write(&stale_appimage, b"stale-appimage").expect("write stale appimage");
        let existing_linux = ball_dir.join("moyu-desktop");
        fs::write(&existing_linux, b"old-linux-bin").expect("write old linux bin");

        let new_linux_payload = b"#!/bin/sh\necho moyu-new-linux\n";
        let linux_tgz = build_targz_bytes(&[("moyu-desktop", new_linux_payload, 0o755)]);
        let linux_sha = sha256_hex(&linux_tgz);

        let new_win_payload = b"MZ-new-windows-exe";
        let win_tgz = build_targz_bytes(&[("moyu-desktop.exe", new_win_payload, 0o755)]);
        let win_sha = sha256_hex(&win_tgz);

        let mut routes: HashMap<String, (u16, &'static str, Vec<u8>)> = HashMap::new();
        routes.insert(
            "/moyu-linux-x64.tar.gz".to_string(),
            (200, "application/gzip", linux_tgz.clone()),
        );
        routes.insert(
            "/moyu-windows-x64.tar.gz".to_string(),
            (200, "application/gzip", win_tgz.clone()),
        );
        routes.insert(
            "/tampered.tar.gz".to_string(),
            (200, "application/gzip", b"not-valid-archive".to_vec()),
        );

        let (base_url, stop, server_handle) = spawn_http_server(routes);
        // Second route manifest needs base_url, so let's start a second tiny server for manifest + tampered manifest
        let valid_manifest = serde_json::json!({
            "version": "0.2.0",
            "commit": "deadbeef12345678",
            "shortCommit": "deadbee",
            "assets": {
                "linux-x64": {
                    "url": format!("{base_url}/moyu-linux-x64.tar.gz"),
                    "sha256": linux_sha,
                    "binary": "moyu-desktop"
                },
                "win32-x64": {
                    "url": format!("{base_url}/moyu-windows-x64.tar.gz"),
                    "sha256": win_sha,
                    "binary": "moyu-desktop.exe"
                }
            }
        });
        let tampered_manifest = serde_json::json!({
            "version": "0.2.1",
            "commit": "cafebabe99999999",
            "assets": {
                "linux-x64": {
                    "url": format!("{base_url}/tampered.tar.gz"),
                    "sha256": "0000000000000000000000000000000000000000000000000000000000000000"
                }
            }
        });

        let mut manifest_routes: HashMap<String, (u16, &'static str, Vec<u8>)> = HashMap::new();
        manifest_routes.insert(
            "/desktop-manifest.json".to_string(),
            (
                200,
                "application/json",
                serde_json::to_vec(&valid_manifest).expect("manifest bytes"),
            ),
        );
        manifest_routes.insert(
            "/tampered-manifest.json".to_string(),
            (
                200,
                "application/json",
                serde_json::to_vec(&tampered_manifest).expect("tampered manifest bytes"),
            ),
        );
        let (manifest_base, stop_manifest, manifest_handle) = spawn_http_server(manifest_routes);

        // 1. Dead hub URL falls back to fallback_manifest_url and installs Linux update
        let callback_fired = Arc::new(AtomicBool::new(false));
        let callback_flag = Arc::clone(&callback_fired);
        let cb = move |_m: &super::DesktopManifest| {
            callback_flag.store(true, Ordering::SeqCst);
        };
        let fallback_url = format!("{manifest_base}/desktop-manifest.json");
        let outcome = perform_update_to_dir(
            "http://127.0.0.1:1",
            None,
            &fallback_url,
            "linux-x64",
            "oldcommitaaaa",
            false,
            &ball_dir,
            &home_dir,
            Some(&cb),
        )
        .expect("linux update succeeds via fallback");

        assert!(callback_fired.load(Ordering::SeqCst));
        assert_eq!(
            outcome,
            UpdateOutcome::Installed {
                binary_path: ball_dir.join("moyu-desktop"),
                commit: "deadbeef12345678".to_string(),
                version: "0.2.0".to_string(),
            }
        );
        assert_eq!(fs::read(&existing_linux).expect("read updated bin"), new_linux_payload);
        assert!(!stale_appimage.exists());
        assert!(!ball_dir.join(".staging").exists());
        let desktop_entry =
            fs::read_to_string(home_dir.join(".local/share/applications/moyu.desktop"))
                .expect("read desktop entry");
        assert!(desktop_entry.contains("Name=moyu"));
        assert!(desktop_entry.contains(&existing_linux.to_string_lossy().to_string()));
        let meta_raw =
            fs::read_to_string(ball_dir.join("installed-build.json")).expect("read meta");
        assert!(meta_raw.contains("deadbeef12345678"));
        assert!(meta_raw.contains(&linux_sha));

        // 2. Tampered SHA-256 aborts, deletes staging, and leaves existing binary untouched
        let tampered_url = format!("{manifest_base}/tampered-manifest.json");
        let err = perform_update_to_dir(
            "",
            Some(&tampered_url),
            &fallback_url,
            "linux-x64",
            "deadbeef12345678",
            false,
            &ball_dir,
            &home_dir,
            None,
        )
        .expect_err("tampered download must fail");
        assert!(err.contains("SHA-256 mismatch"), "unexpected err: {err}");
        assert_eq!(fs::read(&existing_linux).expect("binary preserved"), new_linux_payload);
        assert!(!ball_dir.join(".staging").exists());

        // 3. Windows rotation & installation
        let existing_win = ball_dir.join("moyu-desktop.exe");
        fs::write(&existing_win, b"old-win-exe").expect("write old win exe");
        let win_outcome = perform_update_to_dir(
            "",
            Some(&fallback_url),
            &fallback_url,
            "win32-x64",
            "oldcommitaaaa",
            false,
            &ball_dir,
            &home_dir,
            None,
        )
        .expect("win32 update succeeds");
        assert_eq!(
            win_outcome,
            UpdateOutcome::Installed {
                binary_path: ball_dir.join("moyu-desktop.exe"),
                commit: "deadbeef12345678".to_string(),
                version: "0.2.0".to_string(),
            }
        );
        assert_eq!(fs::read(&existing_win).expect("read new win exe"), new_win_payload);
        assert_eq!(
            fs::read(ball_dir.join("moyu-desktop.old.exe")).expect("read rotated old win exe"),
            b"old-win-exe"
        );

        stop.store(true, Ordering::SeqCst);
        stop_manifest.store(true, Ordering::SeqCst);
        let _ = server_handle.join();
        let _ = manifest_handle.join();
        let _ = fs::remove_dir_all(&tmp);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn installs_macos_app_bundle_via_targz() {
        let tmp = make_temp_dir("darwin-bundle");
        let home_dir = tmp.join("home");
        let ball_dir = home_dir.join(".moyu").join("ball");
        fs::create_dir_all(&ball_dir).expect("create ball dir");

        let payload = b"#!/bin/sh\necho macos-moyu\n";
        let mac_tgz = build_targz_bytes(&[(
            "moyu.app/Contents/MacOS/moyu-desktop",
            payload,
            0o755,
        )]);
        let archive_path = tmp.join("moyu-macos-arm64.tar.gz");
        fs::write(&archive_path, &mac_tgz).expect("write mac tgz");

        let bin = super::install_archive_into_ball_dir(
            &archive_path,
            &ball_dir,
            "darwin-arm64",
            &home_dir,
        )
        .expect("install macos app bundle");
        assert_eq!(bin, ball_dir.join("moyu.app/Contents/MacOS/moyu-desktop"));
        assert_eq!(fs::read(&bin).expect("read bundle binary"), payload);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn local_hub_sync_detection_and_health_probe() {
        assert!(is_local_hub_url("http://127.0.0.1:3847"));
        assert!(is_local_hub_url("http://localhost:3847"));
        assert!(!is_local_hub_url("https://mac-mini.tail8ad092.ts.net:3847"));
        assert!(!is_local_hub_url("http://192.168.1.50:3847"));

        assert!(!hub_needs_sync("dev", None));
        assert!(!hub_needs_sync("abcdef0123456789", Some("abcdef0123456789")));
        assert!(!hub_needs_sync("abcdef0123456789", Some("abcdef0")));
        assert!(hub_needs_sync("abcdef0123456789", None));
        assert!(hub_needs_sync("abcdef0123456789", Some("1111111")));

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock health listener");
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            for idx in 0..3 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut req_buf = [0u8; 512];
                    let _ = stream.read(&mut req_buf);
                    let body = match idx {
                        0 => r#"{"ok":true,"commit":"abc12"}"#,
                        1 => r#"{"ok":true}"#,
                        _ => "Not Found",
                    };
                    let resp = if idx == 2 {
                        format!(
                            "HTTP/1.1 404 Not Found\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        )
                    } else {
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        )
                    };
                    let _ = stream.write_all(resp.as_bytes());
                }
            }
        });

        let base = format!("http://127.0.0.1:{port}");
        assert_eq!(
            probe_local_hub_health(&base, Duration::from_secs(2)),
            HubHealthProbe::Healthy {
                commit: Some("abc12".to_string())
            }
        );
        assert_eq!(
            probe_local_hub_health(&base, Duration::from_secs(2)),
            HubHealthProbe::Healthy { commit: None }
        );
        assert_eq!(
            probe_local_hub_health(&base, Duration::from_secs(2)),
            HubHealthProbe::MissingEndpoint
        );
        let _ = handle.join();
    }
}

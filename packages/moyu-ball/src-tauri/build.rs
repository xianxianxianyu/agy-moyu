use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

fn format_utc_iso(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let min = (rem % 3_600) / 60;
    let sec = rem % 60;

    // Civil-from-days algorithm (days since 1970-01-01)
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

fn resolve_build_commit() -> String {
    if let Ok(raw) = std::env::var("MOYU_BUILD_COMMIT") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    if let Ok(output) = Command::new("git").args(["rev-parse", "HEAD"]).output() {
        if output.status.success() {
            let sha = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !sha.is_empty() {
                return sha;
            }
        }
    }

    "dev".to_string()
}

fn resolve_build_timestamp() -> String {
    if let Ok(raw) = std::env::var("MOYU_BUILD_TIMESTAMP") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_utc_iso(secs)
}

fn main() {
    println!("cargo:rerun-if-env-changed=MOYU_BUILD_COMMIT");
    println!("cargo:rerun-if-env-changed=MOYU_BUILD_TIMESTAMP");

    let commit = resolve_build_commit();
    let timestamp = resolve_build_timestamp();
    println!("cargo:rustc-env=MOYU_BUILD_COMMIT={commit}");
    println!("cargo:rustc-env=MOYU_BUILD_TIMESTAMP={timestamp}");

    tauri_build::build();
}

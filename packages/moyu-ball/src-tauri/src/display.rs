use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::{
    QUICK_H1, QUICK_MAX_H2, QUICK_MAX_W2, QUICK_MIN_H2, QUICK_MIN_W2, QUICK_W1,
    QUICK_WORKAREA_MARGIN,
};

pub const MIN_UI_SCALE: f64 = 0.85;
pub const MAX_UI_SCALE: f64 = 2.0;
pub const UI_SCALE_STEP: f64 = 0.10;
pub const UI_SCALE_PRESETS: &[f64] = &[1.0, 1.15, 1.25, 1.5, 1.75];

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDisplayConfig {
    #[serde(default)]
    pub ui_scale: Option<f64>,
    #[serde(default = "default_auto_scale")]
    pub auto_detected_scale: f64,
}

fn default_auto_scale() -> f64 {
    1.0
}

impl Default for DesktopDisplayConfig {
    fn default() -> Self {
        Self {
            ui_scale: None,
            auto_detected_scale: 1.0,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDisplayStatus {
    pub ui_scale: Option<f64>,
    pub auto_detected_scale: f64,
    pub effective_scale: f64,
    pub is_auto: bool,
    pub presets: Vec<f64>,
    pub config_path: String,
}

pub fn round_scale_005(val: f64) -> f64 {
    let stepped = (val * 20.0).round() / 20.0;
    (stepped * 100.0).round() / 100.0
}

pub fn normalize_ui_scale(raw: f64) -> Option<f64> {
    if !raw.is_finite() || raw <= 0.0 {
        return None;
    }
    Some(round_scale_005(raw.clamp(MIN_UI_SCALE, MAX_UI_SCALE)))
}

pub fn normalize_auto_scale(raw: f64) -> f64 {
    if !raw.is_finite() || raw < 1.0 {
        return 1.0;
    }
    round_scale_005(raw.clamp(1.0, MAX_UI_SCALE))
}

pub fn sanitize_effective_scale(scale: f64) -> f64 {
    normalize_ui_scale(scale).unwrap_or(1.0)
}

impl DesktopDisplayConfig {
    pub fn effective_scale(&self) -> f64 {
        self.ui_scale
            .and_then(normalize_ui_scale)
            .unwrap_or_else(|| normalize_auto_scale(self.auto_detected_scale))
    }

    pub fn to_status(&self, moyu_home: &Path) -> DesktopDisplayStatus {
        let ui_scale = self.ui_scale.and_then(normalize_ui_scale);
        let auto_detected_scale = normalize_auto_scale(self.auto_detected_scale);
        let effective_scale = ui_scale.unwrap_or(auto_detected_scale);
        DesktopDisplayStatus {
            ui_scale,
            auto_detected_scale,
            effective_scale,
            is_auto: ui_scale.is_none(),
            presets: UI_SCALE_PRESETS.to_vec(),
            config_path: resolve_display_config_path(moyu_home)
                .to_string_lossy()
                .to_string(),
        }
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn compute_recommended_linux_ui_scale(
    xft_dpi_raw: Option<i32>,
    monitor_scale_factor: i32,
    workarea_width: i32,
) -> f64 {
    if let Some(raw) = xft_dpi_raw {
        if raw > 0 {
            let dpi = raw as f64 / 1024.0;
            if dpi > 104.0 {
                return round_scale_005((dpi / 96.0).clamp(1.0, MAX_UI_SCALE));
            }
        }
    }

    if monitor_scale_factor <= 1 {
        if workarea_width >= 3200 {
            return 1.5;
        }
        if workarea_width >= 2200 {
            return 1.25;
        }
        if workarea_width >= 1850 {
            return 1.15;
        }
    }

    1.0
}

pub fn scaled_stage1_size(scale: f64, wa_w: f64, wa_h: f64) -> (f64, f64) {
    let s = sanitize_effective_scale(scale);
    let raw_w = (QUICK_W1 * s).round();
    let raw_h = (QUICK_H1 * s).round();

    let w = if wa_w.is_finite() && wa_w > 0.0 {
        let max_w = (wa_w - QUICK_WORKAREA_MARGIN).max(QUICK_W1.min(wa_w));
        raw_w.clamp(1.0, max_w)
    } else {
        raw_w
    };
    let h = if wa_h.is_finite() && wa_h > 0.0 {
        let max_h = (wa_h - QUICK_WORKAREA_MARGIN).max(QUICK_H1.min(wa_h));
        raw_h.clamp(1.0, max_h)
    } else {
        raw_h
    };
    (w, h)
}

pub fn scaled_stage2_size(
    css_w: f64,
    css_h: f64,
    scale: f64,
    wa_w: f64,
    wa_h: f64,
) -> (f64, f64) {
    let s = sanitize_effective_scale(scale);
    let clamped_css_w = css_w.round().clamp(QUICK_MIN_W2, QUICK_MAX_W2);
    let clamped_css_h = css_h.round().clamp(QUICK_MIN_H2, QUICK_MAX_H2);

    let desired_w = (clamped_css_w * s).round();
    let desired_h = (clamped_css_h * s).round();

    let max_w = if wa_w.is_finite() && wa_w > 0.0 {
        (wa_w - QUICK_WORKAREA_MARGIN)
            .min((QUICK_MAX_W2 * s).round())
            .max((QUICK_MIN_W2 * s).round().min(wa_w))
    } else {
        (QUICK_MAX_W2 * s).round()
    };
    let max_h = if wa_h.is_finite() && wa_h > 0.0 {
        (wa_h - QUICK_WORKAREA_MARGIN)
            .min((QUICK_MAX_H2 * s).round())
            .max((QUICK_MIN_H2 * s).round().min(wa_h))
    } else {
        (QUICK_MAX_H2 * s).round()
    };

    let min_w = (QUICK_MIN_W2 * s).round().min(max_w);
    let min_h = (QUICK_MIN_H2 * s).round().min(max_h);

    (desired_w.clamp(min_w, max_w), desired_h.clamp(min_h, max_h))
}

pub fn resolve_display_config_path(moyu_home: &Path) -> PathBuf {
    moyu_home.join("desktop-display.json")
}

pub fn read_display_config(moyu_home: &Path) -> Option<DesktopDisplayConfig> {
    let path = resolve_display_config_path(moyu_home);
    let raw = fs::read_to_string(path).ok()?;
    let parsed = serde_json::from_str::<DesktopDisplayConfig>(&raw).ok()?;
    Some(DesktopDisplayConfig {
        ui_scale: parsed.ui_scale.and_then(normalize_ui_scale),
        auto_detected_scale: normalize_auto_scale(parsed.auto_detected_scale),
    })
}

pub fn write_display_config(moyu_home: &Path, cfg: &DesktopDisplayConfig) -> Result<(), String> {
    fs::create_dir_all(moyu_home)
        .map_err(|err| format!("Failed to create {}: {err}", moyu_home.display()))?;
    let clean = DesktopDisplayConfig {
        ui_scale: cfg.ui_scale.and_then(normalize_ui_scale),
        auto_detected_scale: normalize_auto_scale(cfg.auto_detected_scale),
    };
    let path = resolve_display_config_path(moyu_home);
    let tmp = moyu_home.join(format!("desktop-display.{}.tmp", std::process::id()));
    let json = serde_json::to_string_pretty(&clean)
        .map_err(|err| format!("Failed to serialize desktop-display.json: {err}"))?;
    fs::write(&tmp, format!("{json}\n"))
        .map_err(|err| format!("Failed to write {}: {err}", tmp.display()))?;
    fs::rename(&tmp, &path)
        .map_err(|err| format!("Failed to finalize {}: {err}", path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        compute_recommended_linux_ui_scale, normalize_ui_scale, read_display_config,
        scaled_stage1_size, scaled_stage2_size, write_display_config, DesktopDisplayConfig,
    };
    use crate::{QUICK_H2, QUICK_W2};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn linux_recommended_scale_uses_xft_dpi_or_xwayland_resolution_tiers() {
        // Explicit Xft DPI > 104 takes precedence
        assert_eq!(compute_recommended_linux_ui_scale(Some(120 * 1024), 1, 1920), 1.25);
        assert_eq!(compute_recommended_linux_ui_scale(Some(144 * 1024), 1, 2560), 1.5);
        assert_eq!(compute_recommended_linux_ui_scale(Some(192 * 1024), 2, 3840), 2.0);

        // 96 DPI (or unset -1) falls back to XWayland physical workarea heuristic when scale_factor <= 1
        assert_eq!(compute_recommended_linux_ui_scale(Some(96 * 1024), 1, 3840), 1.5);
        assert_eq!(compute_recommended_linux_ui_scale(Some(-1), 1, 2560), 1.25);
        assert_eq!(compute_recommended_linux_ui_scale(None, 1, 1920), 1.15);
        assert_eq!(compute_recommended_linux_ui_scale(None, 1, 1440), 1.0);

        // Native HiDPI scale_factor >= 2 already scales X11/Wayland coordinates cleanly
        assert_eq!(compute_recommended_linux_ui_scale(None, 2, 1920), 1.0);
        assert_eq!(compute_recommended_linux_ui_scale(Some(96 * 1024), 2, 3840), 1.0);
    }

    #[test]
    fn scaled_quick_stage1_and_stage2_geometry_scale_proportionally_and_clamp_to_workarea() {
        assert_eq!(scaled_stage1_size(1.0, 1440.0, 900.0), (272.0, 444.0));
        assert_eq!(scaled_stage1_size(1.25, 2560.0, 1440.0), (340.0, 555.0));
        assert_eq!(scaled_stage1_size(1.5, 3840.0, 2160.0), (408.0, 666.0));

        assert_eq!(
            scaled_stage2_size(QUICK_W2, QUICK_H2, 1.0, 1440.0, 900.0),
            (880.0, 564.0)
        );
        assert_eq!(
            scaled_stage2_size(QUICK_W2, QUICK_H2, 1.25, 2560.0, 1440.0),
            (1100.0, 705.0)
        );
        assert_eq!(
            scaled_stage2_size(QUICK_W2, QUICK_H2, 1.5, 3840.0, 2160.0),
            (1320.0, 846.0)
        );
        // Custom CSS drag resize scales by effective_scale too
        assert_eq!(
            scaled_stage2_size(960.0, 620.0, 1.25, 2560.0, 1440.0),
            (1200.0, 775.0)
        );
        // Workarea clamping protects small screens
        assert_eq!(
            scaled_stage2_size(QUICK_W2, QUICK_H2, 1.5, 1280.0, 760.0),
            (1264.0, 744.0)
        );
    }

    #[test]
    fn display_config_roundtrip_and_normalization() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp = std::env::temp_dir().join(format!("moyu-display-test-{}-{nanos}", std::process::id()));
        let cfg = DesktopDisplayConfig {
            ui_scale: normalize_ui_scale(1.26),
            auto_detected_scale: 1.5,
        };
        assert_eq!(cfg.ui_scale, Some(1.25));
        write_display_config(&tmp, &cfg).expect("write display config");
        let loaded = read_display_config(&tmp).expect("read display config");
        assert_eq!(loaded, cfg);
        assert_eq!(loaded.effective_scale(), 1.25);

        let auto_cfg = DesktopDisplayConfig {
            ui_scale: None,
            auto_detected_scale: 1.5,
        };
        assert_eq!(auto_cfg.effective_scale(), 1.5);
        let _ = fs::remove_dir_all(&tmp);
    }
}

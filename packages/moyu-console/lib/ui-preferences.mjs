import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { resolveConfigFilePath } from "../../../scripts/lib/remote-forward.mjs";

export const MIN_FONT_SIZE = 12;
export const MAX_FONT_SIZE = 22;
export const DEFAULT_FONT_SIZE = 14;

export const VALID_FLOWCHART_VIEWS = ["readable", "fit"];
export const DEFAULT_FLOWCHART_VIEW = "readable";

export const MIN_STAGE2_W = 680;
export const MAX_STAGE2_W = 1440;
export const MIN_STAGE2_H = 440;
export const MAX_STAGE2_H = 960;

function clampInt(val, min, max) {
  return Math.max(min, Math.min(max, Math.round(val)));
}

function readJsonObjectSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data, { mode = null } = {}) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  if (mode !== null) {
    try {
      chmodSync(tmp, mode);
    } catch {
      // ignore chmod failures on unusual filesystems
    }
  }
  renameSync(tmp, filePath);
}

export function normalizeQuickStage2Size(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const w = Number(raw.width);
  const h = Number(raw.height);
  if (!Number.isFinite(w) || !Number.isFinite(h)) {
    return null;
  }
  return {
    width: clampInt(w, MIN_STAGE2_W, MAX_STAGE2_W),
    height: clampInt(h, MIN_STAGE2_H, MAX_STAGE2_H),
  };
}

export function normalizeUiPreferences(raw = {}) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const parsedSize = Number(src.fontSize);
  const fontSize = Number.isFinite(parsedSize)
    ? clampInt(parsedSize, MIN_FONT_SIZE, MAX_FONT_SIZE)
    : DEFAULT_FONT_SIZE;
  const flowchartView = VALID_FLOWCHART_VIEWS.includes(src.flowchartView)
    ? src.flowchartView
    : DEFAULT_FLOWCHART_VIEW;
  const quickStage2Size = normalizeQuickStage2Size(src.quickStage2Size);
  return {
    fontSize,
    flowchartView,
    quickStage2Size,
  };
}

export function readUiPreferences({ env = process.env } = {}) {
  const configPath = resolveConfigFilePath(env);
  const cfg = readJsonObjectSafe(configPath) || {};
  return {
    ...normalizeUiPreferences(cfg.ui),
    configPath,
  };
}

export function updateUiPreferences(patch = {}, { env = process.env } = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Expected JSON object body.");
  }

  const configPath = resolveConfigFilePath(env);
  const existing = readJsonObjectSafe(configPath) || {};
  const current = normalizeUiPreferences(existing.ui);

  let nextFontSize = current.fontSize;
  let nextFlowchartView = current.flowchartView;
  let nextQuickStage2Size = current.quickStage2Size;

  if (patch.reset === true) {
    nextFontSize = DEFAULT_FONT_SIZE;
    nextFlowchartView = DEFAULT_FLOWCHART_VIEW;
    nextQuickStage2Size = null;
  }

  if (patch.fontSize !== undefined) {
    const num = Number(patch.fontSize);
    if (!Number.isInteger(num) || num < MIN_FONT_SIZE || num > MAX_FONT_SIZE) {
      throw new Error(`fontSize must be an integer between ${MIN_FONT_SIZE} and ${MAX_FONT_SIZE}.`);
    }
    nextFontSize = num;
  }

  if (patch.flowchartView !== undefined) {
    if (!VALID_FLOWCHART_VIEWS.includes(patch.flowchartView)) {
      throw new Error(`flowchartView must be one of: ${VALID_FLOWCHART_VIEWS.join(", ")}.`);
    }
    nextFlowchartView = patch.flowchartView;
  }

  if (patch.quickStage2Size !== undefined) {
    if (patch.quickStage2Size === null) {
      nextQuickStage2Size = null;
    } else if (
      typeof patch.quickStage2Size === "object" &&
      !Array.isArray(patch.quickStage2Size)
    ) {
      const w = Number(patch.quickStage2Size.width);
      const h = Number(patch.quickStage2Size.height);
      if (
        !Number.isFinite(w) ||
        !Number.isFinite(h) ||
        w < MIN_STAGE2_W ||
        w > MAX_STAGE2_W ||
        h < MIN_STAGE2_H ||
        h > MAX_STAGE2_H
      ) {
        throw new Error(
          `quickStage2Size must have width in [${MIN_STAGE2_W}, ${MAX_STAGE2_W}] and height in [${MIN_STAGE2_H}, ${MAX_STAGE2_H}].`
        );
      }
      nextQuickStage2Size = {
        width: Math.round(w),
        height: Math.round(h),
      };
    } else {
      throw new Error("quickStage2Size must be null or { width, height }.");
    }
  }

  const nextUi = {
    fontSize: nextFontSize,
    flowchartView: nextFlowchartView,
    ...(nextQuickStage2Size ? { quickStage2Size: nextQuickStage2Size } : {}),
  };

  const nextConfig = {
    ...existing,
    ui: nextUi,
  };
  const mode = typeof nextConfig.token === "string" && nextConfig.token.length > 0 ? 0o600 : null;
  writeJsonAtomic(configPath, nextConfig, { mode });
  return {
    ...normalizeUiPreferences(nextUi),
    configPath,
  };
}

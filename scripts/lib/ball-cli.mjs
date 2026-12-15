#!/usr/bin/env node
/**
 * moyu multi-platform desktop companion CLI & lifecycle manager (`moyu ball`).
 *
 * Subcommands:
 *   moyu ball status [--url <hubUrl>] [--service-dir <dir>] [--json]
 *   moyu ball start [--url <hubUrl>] [--shortcut <key>] [--json]
 *   moyu ball stop [--json]
 *   moyu ball enable [--url <hubUrl>] [--shortcut <key>] [--service-dir <dir>] [--dry-run] [--json]
 *   moyu ball disable [--service-dir <dir>] [--dry-run] [--json]
 *   moyu ball install [--force] [--no-start] [--json]
 *   moyu ball update [--check] [--force] [--no-restart] [--json]
 *   moyu ball auto-update <on|off> [--json]
 *   moyu ball scale [auto|100%|115%|125%|150%|175%|<0.85..2.0>] [--json]
 *   moyu ball build [--dry-run] [--json]
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveConfigFilePath } from './remote-forward.mjs';
import { escapeXml, expandHome } from './service-cli.mjs';
import { resolveMoyuHome } from './updater-cli.mjs';

export const BALL_LAUNCHD_LABEL = 'com.moyu.desktop';
export const LEGACY_BALL_LAUNCHD_LABEL = 'com.moyu.ball';
export const BALL_LINUX_DESKTOP_FILE = 'moyu.desktop';
export const LEGACY_BALL_LINUX_DESKTOP_FILE = 'moyu-ball.desktop';
export const BALL_WINDOWS_STARTUP_FILE = 'moyu.cmd';
export const LEGACY_BALL_WINDOWS_STARTUP_FILE = 'MoyuBall.cmd';
export const DEFAULT_BALL_SHORTCUT = 'Alt+P';
export const DEFAULT_LOCAL_HUB_URL = 'http://127.0.0.1:3847';
export const DESKTOP_DISPLAY_FILE = 'desktop-display.json';
export const MIN_DESKTOP_UI_SCALE = 0.85;
export const MAX_DESKTOP_UI_SCALE = 2.0;
export const DESKTOP_UI_SCALE_PRESETS = Object.freeze([1.0, 1.15, 1.25, 1.5, 1.75]);
export const BALL_RELEASE_URL = 'https://github.com/xianxianxianyu/agy-moyu/releases';
export const BALL_DESKTOP_LATEST_BASE_URL =
  'https://github.com/xianxianxianyu/agy-moyu/releases/download/desktop-latest';
export const BALL_MANIFEST_URL = `${BALL_DESKTOP_LATEST_BASE_URL}/desktop-manifest.json`;
export const BALL_INSTALL_SCRIPT_CMD = `curl -fsSL ${BALL_DESKTOP_LATEST_BASE_URL}/install-desktop.sh | sh`;
export const RUSTUP_INSTALL_CMD = "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

function emitJson(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

function getEffectiveHomeDir(env = process.env, explicitHomeDir = '') {
  if (explicitHomeDir) return path.resolve(explicitHomeDir);
  const envHome = String(env?.HOME || '').trim();
  return envHome ? path.resolve(envHome) : os.homedir();
}

function readJsonObjectSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data, { mode = null } = {}) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  if (mode !== null) {
    try {
      chmodSync(tmp, mode);
    } catch {
      // ignore chmod failures on unusual filesystems
    }
  }
  renameSync(tmp, filePath);
}

export function normalizeBallHubUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: true, url: '' };
  if (!/^https?:\/\//i.test(trimmed)) {
    return { ok: false, error: `Invalid Hub URL "${trimmed}": must start with http:// or https://.` };
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) {
      return { ok: false, error: `Invalid Hub URL "${trimmed}": missing hostname.` };
    }
    return { ok: true, url: trimmed.replace(/\/+$/, '') };
  } catch {
    return { ok: false, error: `Malformed Hub URL "${trimmed}".` };
  }
}

export function resolveBallPaths(env = process.env, explicitHomeDir = '') {
  const homeDir = getEffectiveHomeDir(env, explicitHomeDir);
  const moyuHome = resolveMoyuHome(env, homeDir);
  const configPath = resolveConfigFilePath(
    explicitHomeDir && !env?.HOME ? { ...env, HOME: homeDir } : env
  );
  return {
    homeDir,
    moyuHome,
    configPath,
    ballDir: path.join(moyuHome, 'ball'),
    displayPath: path.join(moyuHome, DESKTOP_DISPLAY_FILE),
    pidFile: path.join(moyuHome, 'ball.pid'),
    logFile: path.join(moyuHome, 'logs', 'ball.log'),
  };
}

export function resolveDesktopDisplayPath(env = process.env) {
  return resolveBallPaths(env).displayPath;
}

export function normalizeDesktopScaleNumber(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  const clamped = Math.max(MIN_DESKTOP_UI_SCALE, Math.min(MAX_DESKTOP_UI_SCALE, num));
  return Number((Math.round(clamped * 20) / 20).toFixed(2));
}

export function parseDesktopScaleArg(raw) {
  if (raw === null || raw === undefined) {
    return { ok: true, uiScale: null };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < MIN_DESKTOP_UI_SCALE || raw > MAX_DESKTOP_UI_SCALE) {
      return {
        ok: false,
        error: `Scale ${raw} is out of range (${MIN_DESKTOP_UI_SCALE}..${MAX_DESKTOP_UI_SCALE}).`,
        fix: 'moyu ball scale auto|100%|115%|125%|150%|175%',
      };
    }
    return { ok: true, uiScale: normalizeDesktopScaleNumber(raw) };
  }

  const trimmed = String(raw).trim().toLowerCase();
  if (!trimmed || trimmed === 'auto' || trimmed === 'default' || trimmed === 'reset') {
    return { ok: true, uiScale: null };
  }

  let parsed = NaN;
  if (trimmed.endsWith('%')) {
    const pctRaw = trimmed.slice(0, -1).trim();
    if (/^\d+(?:\.\d+)?$/.test(pctRaw)) {
      parsed = Number(pctRaw) / 100;
    }
  } else if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    parsed = Number(trimmed);
  }

  if (!Number.isFinite(parsed) || parsed < MIN_DESKTOP_UI_SCALE || parsed > MAX_DESKTOP_UI_SCALE) {
    return {
      ok: false,
      error: `Invalid desktop display scale "${raw}". Expected auto, percentage (85%..200%), or decimal (0.85..2.0).`,
      fix: 'moyu ball scale auto|100%|115%|125%|150%|175%',
    };
  }

  return { ok: true, uiScale: normalizeDesktopScaleNumber(parsed) };
}

export function readDesktopDisplayConfig({ env = process.env } = {}) {
  const configPath = resolveDesktopDisplayPath(env);
  const raw = readJsonObjectSafe(configPath) || {};
  const autoRaw = Number(raw.autoDetectedScale);
  const autoDetectedScale =
    Number.isFinite(autoRaw) && autoRaw >= 1.0 && autoRaw <= MAX_DESKTOP_UI_SCALE
      ? Number((Math.round(autoRaw * 20) / 20).toFixed(2))
      : 1.0;

  let uiScale = null;
  if (raw.uiScale !== null && raw.uiScale !== undefined) {
    const num = Number(raw.uiScale);
    if (Number.isFinite(num) && num >= MIN_DESKTOP_UI_SCALE && num <= MAX_DESKTOP_UI_SCALE) {
      uiScale = normalizeDesktopScaleNumber(num);
    }
  }

  const effectiveScale = uiScale ?? autoDetectedScale;
  return {
    uiScale,
    autoDetectedScale,
    effectiveScale,
    isAuto: uiScale === null,
    presets: [...DESKTOP_UI_SCALE_PRESETS],
    configPath,
  };
}

export function updateDesktopDisplayConfig(patch = {}, { env = process.env } = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Expected display configuration object.');
  }
  const configPath = resolveDesktopDisplayPath(env);
  const current = readDesktopDisplayConfig({ env });

  let nextAuto = current.autoDetectedScale;
  if (patch.autoDetectedScale !== undefined) {
    const autoNum = Number(patch.autoDetectedScale);
    if (!Number.isFinite(autoNum) || autoNum < 1.0 || autoNum > MAX_DESKTOP_UI_SCALE) {
      throw new Error(`autoDetectedScale must be between 1.0 and ${MAX_DESKTOP_UI_SCALE}.`);
    }
    nextAuto = Number((Math.round(autoNum * 20) / 20).toFixed(2));
  }

  let nextUiScale = current.uiScale;
  if (patch.uiScale !== undefined) {
    const parsed = parseDesktopScaleArg(patch.uiScale);
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }
    nextUiScale = parsed.uiScale;
  }

  writeJsonAtomic(configPath, {
    uiScale: nextUiScale,
    autoDetectedScale: nextAuto,
  });

  return readDesktopDisplayConfig({ env });
}

export function readBallConfig(env = process.env) {
  const { configPath } = resolveBallPaths(env);
  const cfg = readJsonObjectSafe(configPath) || {};
  const raw = cfg.ball && typeof cfg.ball === 'object' && !Array.isArray(cfg.ball) ? cfg.ball : {};
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : false;
  const autoStart = typeof raw.autoStart === 'boolean' ? raw.autoStart : false;
  const autoUpdate = typeof raw.autoUpdate === 'boolean' ? raw.autoUpdate : true;
  const shortcut =
    typeof raw.shortcut === 'string' && raw.shortcut.trim()
      ? raw.shortcut.trim()
      : DEFAULT_BALL_SHORTCUT;
  const hubUrl = typeof raw.hubUrl === 'string' ? raw.hubUrl.trim().replace(/\/+$/, '') : '';
  return { enabled, autoStart, autoUpdate, shortcut, hubUrl };
}

export function updateBallConfig(patch = {}, { env = process.env } = {}) {
  const { configPath } = resolveBallPaths(env);
  const existing = readJsonObjectSafe(configPath) || {};
  const current = readBallConfig(env);

  const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled;
  const nextAutoStart = typeof patch.autoStart === 'boolean' ? patch.autoStart : current.autoStart;
  const nextAutoUpdate = typeof patch.autoUpdate === 'boolean' ? patch.autoUpdate : current.autoUpdate;

  let nextShortcut = current.shortcut;
  if (patch.shortcut !== undefined) {
    if (typeof patch.shortcut !== 'string' || !patch.shortcut.trim() || patch.shortcut.trim().length > 40) {
      throw new Error('shortcut must be a non-empty string up to 40 characters.');
    }
    nextShortcut = patch.shortcut.trim();
  }

  let nextHubUrl = current.hubUrl;
  if (patch.hubUrl !== undefined) {
    if (patch.hubUrl === null || String(patch.hubUrl).trim() === '') {
      nextHubUrl = '';
    } else {
      const checked = normalizeBallHubUrl(String(patch.hubUrl));
      if (!checked.ok) {
        throw new Error(checked.error);
      }
      nextHubUrl = checked.url;
    }
  }

  const nextBall = {
    enabled: nextEnabled,
    autoStart: nextAutoStart,
    autoUpdate: nextAutoUpdate,
    shortcut: nextShortcut,
    ...(nextHubUrl ? { hubUrl: nextHubUrl } : {}),
  };

  const nextConfig = {
    ...existing,
    ball: nextBall,
  };
  const mode = typeof nextConfig.token === 'string' && nextConfig.token.length > 0 ? 0o600 : null;
  writeJsonAtomic(configPath, nextConfig, { mode });
  return readBallConfig(env);
}

export function readInstalledBuildMeta(env = process.env) {
  const { ballDir } = resolveBallPaths(env);
  const metaPath = path.join(ballDir, 'installed-build.json');
  const raw = readJsonObjectSafe(metaPath);
  if (!raw) return null;
  const commit = typeof raw.commit === 'string' ? raw.commit.trim() : '';
  const shortCommit =
    typeof raw.shortCommit === 'string' && raw.shortCommit.trim()
      ? raw.shortCommit.trim()
      : commit
        ? commit.slice(0, 7)
        : '';
  return {
    version: typeof raw.version === 'string' ? raw.version.trim() : '',
    commit,
    shortCommit,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt.trim() : '',
    binaryPath: typeof raw.binaryPath === 'string' ? raw.binaryPath.trim() : '',
    sha256: typeof raw.sha256 === 'string' ? raw.sha256.trim() : '',
  };
}

export function getBallPlatformKey(platform = process.platform, arch = process.arch) {
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x64';
  if (platform === 'win32' && arch === 'x64') return 'win32-x64';
  return null;
}

export async function fetchBallReleaseManifest({
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const url = String(env?.MOYU_DESKTOP_MANIFEST_URL || '').trim() || BALL_MANIFEST_URL;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, url, error: 'fetch is not available in this runtime.' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'agy-moyu-ball-cli',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, url, status: res.status, error: `Manifest request returned HTTP ${res.status}` };
    }
    const data = await res.json();
    if (!data || typeof data !== 'object' || !data.commit || !data.assets || typeof data.assets !== 'object') {
      return { ok: false, url, error: 'Malformed desktop-manifest.json payload.' };
    }
    return { ok: true, url, manifest: data };
  } catch (err) {
    return {
      ok: false,
      url,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Precedence: explicit `--url` > MOYU_BALL_HUB_URL > config.ball.hubUrl > MOYU_REMOTE > config.remote > http://127.0.0.1:3847
 */
export function resolveBallHubUrl({ explicitUrl = '', env = process.env } = {}) {
  const cleanExplicit = String(explicitUrl || '').trim().replace(/\/+$/, '');
  if (cleanExplicit) {
    return { hubUrl: cleanExplicit, hubSource: 'flag' };
  }
  const envBall = String(env?.MOYU_BALL_HUB_URL || '').trim().replace(/\/+$/, '');
  if (envBall) {
    return { hubUrl: envBall, hubSource: 'env' };
  }
  const { configPath } = resolveBallPaths(env);
  const cfg = readJsonObjectSafe(configPath) || {};
  const cfgBallUrl =
    cfg.ball && typeof cfg.ball.hubUrl === 'string'
      ? cfg.ball.hubUrl.trim().replace(/\/+$/, '')
      : '';
  if (cfgBallUrl) {
    return { hubUrl: cfgBallUrl, hubSource: 'ball-config' };
  }
  const envRemote = String(env?.MOYU_REMOTE || '').trim().replace(/\/+$/, '');
  if (envRemote) {
    return { hubUrl: envRemote, hubSource: 'remote-env' };
  }
  const cfgRemote = typeof cfg.remote === 'string' ? cfg.remote.trim().replace(/\/+$/, '') : '';
  if (cfgRemote) {
    return { hubUrl: cfgRemote, hubSource: 'remote' };
  }
  return { hubUrl: DEFAULT_LOCAL_HUB_URL, hubSource: 'local-default' };
}

function dedupePaths(list) {
  return Array.from(new Set(list.filter(Boolean)));
}

function findMatchingAppImages(dir, { excludeLegacy = false, onlyLegacy = false } = {}) {
  if (!dir || !existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((name) => {
        const lower = name.toLowerCase();
        if (!lower.endsWith('.appimage') || !lower.startsWith('moyu')) return false;
        const isLegacy = lower.startsWith('moyu-ball');
        if (excludeLegacy && isLegacy) return false;
        if (onlyLegacy && !isLegacy) return false;
        return isRegularFile(path.join(dir, name));
      })
      .sort((a, b) => b.localeCompare(a))
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

export function getPlatformBinaryCandidates({
  platform = process.platform,
  ballDir,
  repoRoot,
  env = process.env,
  homeDir = '',
  includeSystemPaths = true,
}) {
  const effectiveHome = getEffectiveHomeDir(env, homeDir);
  const releaseDir = path.join(repoRoot, 'packages', 'moyu-ball', 'src-tauri', 'target', 'release');
  if (platform === 'darwin') {
    return {
      installed: dedupePaths([
        path.join(ballDir, 'moyu.app', 'Contents', 'MacOS', 'moyu-desktop'),
        path.join(ballDir, 'moyu.app', 'Contents', 'MacOS', 'moyu'),
        path.join(ballDir, 'moyu-desktop'),
        ...(includeSystemPaths
          ? [
              '/Applications/moyu.app/Contents/MacOS/moyu-desktop',
              '/Applications/moyu.app/Contents/MacOS/moyu',
              path.join(effectiveHome, 'Applications', 'moyu.app', 'Contents', 'MacOS', 'moyu-desktop'),
              path.join(effectiveHome, 'Applications', 'moyu.app', 'Contents', 'MacOS', 'moyu'),
            ]
          : []),
        // Legacy MoyuBall fallback paths
        path.join(ballDir, 'MoyuBall.app', 'Contents', 'MacOS', 'moyu-ball'),
        path.join(ballDir, 'Moyu Ball.app', 'Contents', 'MacOS', 'moyu-ball'),
        path.join(ballDir, 'moyu-ball'),
        ...(includeSystemPaths ? ['/Applications/MoyuBall.app/Contents/MacOS/moyu-ball'] : []),
      ]),
      devBuild: dedupePaths([
        path.join(releaseDir, 'bundle', 'macos', 'moyu.app', 'Contents', 'MacOS', 'moyu-desktop'),
        path.join(releaseDir, 'bundle', 'macos', 'moyu.app', 'Contents', 'MacOS', 'moyu'),
        path.join(releaseDir, 'moyu-desktop'),
        // Legacy dev build fallbacks
        path.join(releaseDir, 'bundle', 'macos', 'MoyuBall.app', 'Contents', 'MacOS', 'moyu-ball'),
        path.join(releaseDir, 'bundle', 'macos', 'Moyu Ball.app', 'Contents', 'MacOS', 'moyu-ball'),
        path.join(releaseDir, 'moyu-ball'),
      ]),
    };
  }
  if (platform === 'win32') {
    const localAppData = String(env?.LOCALAPPDATA || '').trim() || path.join(effectiveHome, 'AppData', 'Local');
    const programFiles = String(env?.ProgramFiles || '').trim();
    return {
      installed: dedupePaths([
        path.join(ballDir, 'moyu-desktop.exe'),
        path.join(ballDir, 'moyu.exe'),
        path.join(localAppData, 'moyu', 'moyu-desktop.exe'),
        path.join(localAppData, 'moyu', 'moyu.exe'),
        path.join(localAppData, 'Programs', 'moyu', 'moyu-desktop.exe'),
        path.join(localAppData, 'Programs', 'moyu', 'moyu.exe'),
        ...(includeSystemPaths && programFiles
          ? [
              path.join(programFiles, 'moyu', 'moyu-desktop.exe'),
              path.join(programFiles, 'moyu', 'moyu.exe'),
            ]
          : []),
        // Legacy MoyuBall fallback paths
        path.join(ballDir, 'moyu-ball.exe'),
        path.join(ballDir, 'MoyuBall.exe'),
        path.join(localAppData, 'MoyuBall', 'moyu-ball.exe'),
        path.join(localAppData, 'Programs', 'MoyuBall', 'moyu-ball.exe'),
      ]),
      devBuild: dedupePaths([
        path.join(releaseDir, 'moyu-desktop.exe'),
        path.join(releaseDir, 'moyu.exe'),
        path.join(releaseDir, 'moyu-ball.exe'),
        path.join(releaseDir, 'MoyuBall.exe'),
      ]),
    };
  }
  const devAppImageDir = path.join(releaseDir, 'bundle', 'appimage');
  return {
    installed: dedupePaths([
      path.join(ballDir, 'moyu.AppImage'),
      ...findMatchingAppImages(ballDir, { excludeLegacy: true }),
      path.join(ballDir, 'moyu-desktop'),
      ...(includeSystemPaths ? ['/usr/bin/moyu-desktop', '/usr/local/bin/moyu-desktop'] : []),
      // Legacy MoyuBall fallback paths
      path.join(ballDir, 'moyu-ball.AppImage'),
      ...findMatchingAppImages(ballDir, { onlyLegacy: true }),
      path.join(ballDir, 'moyu-ball'),
      ...(includeSystemPaths ? ['/usr/bin/moyu-ball'] : []),
    ]),
    devBuild: dedupePaths([
      path.join(devAppImageDir, 'moyu.AppImage'),
      ...findMatchingAppImages(devAppImageDir, { excludeLegacy: true }),
      path.join(releaseDir, 'moyu-desktop'),
      path.join(devAppImageDir, 'moyu-ball.AppImage'),
      ...findMatchingAppImages(devAppImageDir, { onlyLegacy: true }),
      path.join(releaseDir, 'moyu-ball'),
    ]),
  };
}

function isRegularFile(filePath) {
  try {
    return Boolean(filePath) && existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function findBallBinary({
  env = process.env,
  platform = process.platform,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const envBin = String(env?.MOYU_BALL_BIN || '').trim();
  if (envBin) {
    const resolvedEnvBin = path.resolve(expandHome(envBin, getEffectiveHomeDir(env)));
    if (isRegularFile(resolvedEnvBin)) {
      return {
        installed: true,
        binaryPath: resolvedEnvBin,
        binarySource: 'env',
        expectedDir: path.dirname(resolvedEnvBin),
      };
    }
  }

  const { ballDir, homeDir } = resolveBallPaths(env);
  const includeSystemPaths = env?.MOYU_BALL_SKIP_SYSTEM_SCAN !== '1';
  const candidates = getPlatformBinaryCandidates({
    platform,
    ballDir,
    repoRoot,
    env,
    homeDir,
    includeSystemPaths,
  });
  for (const cand of candidates.installed) {
    if (isRegularFile(cand)) {
      return { installed: true, binaryPath: cand, binarySource: 'installed', expectedDir: ballDir };
    }
  }
  for (const cand of candidates.devBuild) {
    if (isRegularFile(cand)) {
      return { installed: true, binaryPath: cand, binarySource: 'dev-build', expectedDir: ballDir };
    }
  }

  return {
    installed: false,
    binaryPath: null,
    binarySource: null,
    expectedDir: ballDir,
    defaultInstallTarget: candidates.installed[0],
  };
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readRunningBallPid(pidFile) {
  try {
    if (!existsSync(pidFile)) return null;
    const raw = readFileSync(pidFile, 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return isPidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

export function getBallAutoStartPaths({
  platform = process.platform,
  homeDir = os.homedir(),
  serviceDir = '',
} = {}) {
  const resolvedHome = homeDir || os.homedir();
  if (platform === 'darwin') {
    const dir = serviceDir
      ? expandHome(serviceDir, resolvedHome)
      : path.join(resolvedHome, 'Library', 'LaunchAgents');
    return {
      platform,
      kind: 'launchd',
      serviceDir: dir,
      serviceName: BALL_LAUNCHD_LABEL,
      filePath: path.join(dir, `${BALL_LAUNCHD_LABEL}.plist`),
      legacyServiceName: LEGACY_BALL_LAUNCHD_LABEL,
      legacyFilePath: path.join(dir, `${LEGACY_BALL_LAUNCHD_LABEL}.plist`),
    };
  }
  if (platform === 'win32') {
    const dir = serviceDir
      ? expandHome(serviceDir, resolvedHome)
      : path.join(
          resolvedHome,
          'AppData',
          'Roaming',
          'Microsoft',
          'Windows',
          'Start Menu',
          'Programs',
          'Startup'
        );
    return {
      platform,
      kind: 'windows-startup',
      serviceDir: dir,
      serviceName: BALL_WINDOWS_STARTUP_FILE,
      filePath: path.join(dir, BALL_WINDOWS_STARTUP_FILE),
      legacyServiceName: LEGACY_BALL_WINDOWS_STARTUP_FILE,
      legacyFilePath: path.join(dir, LEGACY_BALL_WINDOWS_STARTUP_FILE),
    };
  }
  const dir = serviceDir
    ? expandHome(serviceDir, resolvedHome)
    : path.join(resolvedHome, '.config', 'autostart');
  return {
    platform,
    kind: 'xdg-autostart',
    serviceDir: dir,
    serviceName: BALL_LINUX_DESKTOP_FILE,
    filePath: path.join(dir, BALL_LINUX_DESKTOP_FILE),
    legacyServiceName: LEGACY_BALL_LINUX_DESKTOP_FILE,
    legacyFilePath: path.join(dir, LEGACY_BALL_LINUX_DESKTOP_FILE),
  };
}

export function buildBallLaunchAgentPlist({
  binaryPath,
  hubUrl = DEFAULT_LOCAL_HUB_URL,
  shortcut = DEFAULT_BALL_SHORTCUT,
  moyuHome,
  logFile,
  homeDir = os.homedir(),
} = {}) {
  const resolvedHome = homeDir || os.homedir();
  const resolvedMoyuHome = moyuHome || path.join(resolvedHome, '.moyu');
  const resolvedLog = logFile || path.join(resolvedMoyuHome, 'logs', 'ball.log');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(BALL_LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(binaryPath)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapeXml(resolvedHome)}</string>
    <key>MOYU_HOME</key>
    <string>${escapeXml(resolvedMoyuHome)}</string>
    <key>MOYU_BALL_HUB_URL</key>
    <string>${escapeXml(hubUrl)}</string>
    <key>MOYU_BALL_SHORTCUT</key>
    <string>${escapeXml(shortcut)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${escapeXml(resolvedLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(resolvedLog)}</string>
</dict>
</plist>
`;
}

export function buildBallLinuxDesktopEntry({
  binaryPath,
  hubUrl = DEFAULT_LOCAL_HUB_URL,
  shortcut = DEFAULT_BALL_SHORTCUT,
  moyuHome,
  env = null,
} = {}) {
  const q = (v) => String(v).replace(/"/g, '\\"');
  const forceWayland = Boolean(env && String(env.MOYU_FORCE_WAYLAND || '').trim());
  const hasDisplay = env ? Boolean(String(env.DISPLAY || '').trim()) : true;
  const gdkBackendPrefix = !forceWayland && hasDisplay ? 'GDK_BACKEND=x11 ' : '';
  const execLine = `env ${gdkBackendPrefix}MOYU_HOME="${q(moyuHome || '~/.moyu')}" MOYU_BALL_HUB_URL="${q(hubUrl)}" MOYU_BALL_SHORTCUT="${q(shortcut)}" "${q(binaryPath)}"`;
  return `[Desktop Entry]
Type=Application
Version=1.0
Name=moyu
Comment=moyu desktop companion for quick Playbook prompts and Moyu Console
Exec=${execLine}
Terminal=false
Categories=Utility;Development;
X-GNOME-Autostart-enabled=true
`;
}

export function buildBallWindowsStartupScript({
  binaryPath,
  hubUrl = DEFAULT_LOCAL_HUB_URL,
  shortcut = DEFAULT_BALL_SHORTCUT,
  moyuHome = '',
} = {}) {
  const lines = [
    '@echo off',
    `set "MOYU_BALL_HUB_URL=${hubUrl}"`,
    `set "MOYU_BALL_SHORTCUT=${shortcut}"`,
  ];
  if (moyuHome) lines.push(`set "MOYU_HOME=${moyuHome}"`);
  lines.push(`start "" "${binaryPath}"`);
  return `${lines.join('\r\n')}\r\n`;
}

export function getBallStatus({
  url = '',
  env = process.env,
  platform = process.platform,
  repoRoot = DEFAULT_REPO_ROOT,
  serviceDir = '',
} = {}) {
  const paths = resolveBallPaths(env);
  const cfg = readBallConfig(env);
  const bin = findBallBinary({ env, platform, repoRoot });
  const pid = readRunningBallPid(paths.pidFile);
  const running = pid !== null;
  const { hubUrl, hubSource } = resolveBallHubUrl({ explicitUrl: url, env });
  const autoStartPaths = getBallAutoStartPaths({ platform, homeDir: paths.homeDir, serviceDir });
  const autoStartInstalled = existsSync(autoStartPaths.filePath);
  const shortcut = String(env?.MOYU_BALL_SHORTCUT || '').trim() || cfg.shortcut || DEFAULT_BALL_SHORTCUT;
  const meta = readInstalledBuildMeta(env);
  const display = readDesktopDisplayConfig({ env });
  const manifestUrl = String(env?.MOYU_DESKTOP_MANIFEST_URL || '').trim() || BALL_MANIFEST_URL;

  return {
    ok: true,
    installed: bin.installed,
    binaryPath: bin.binaryPath,
    binarySource: bin.binarySource,
    expectedDir: bin.expectedDir,
    running,
    pid,
    enabled: cfg.enabled,
    autoStart: cfg.autoStart,
    autoUpdate: cfg.autoUpdate,
    autoStartInstalled,
    autoStartPath: autoStartPaths.filePath,
    autoStartKind: autoStartPaths.kind,
    shortcut,
    hubUrl,
    hubSource,
    configuredHubUrl: cfg.hubUrl || null,
    buildCommit: meta?.commit || null,
    shortCommit: meta?.shortCommit || null,
    installedVersion: meta?.version || null,
    installedAt: meta?.updatedAt || null,
    display: {
      uiScale: display.uiScale,
      autoDetectedScale: display.autoDetectedScale,
      effectiveScale: display.effectiveScale,
      isAuto: display.isAuto,
    },
    manifestUrl,
    installScriptCmd: BALL_INSTALL_SCRIPT_CMD,
    platform,
    releaseUrl: BALL_RELEASE_URL,
    installHint: `Run \`moyu ball install\` or \`${BALL_INSTALL_SCRIPT_CMD}\` (or \`moyu ball build\`).`,
    configPath: paths.configPath,
    pidFile: paths.pidFile,
  };
}

export function getBallSummary({
  env = process.env,
  platform = process.platform,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const st = getBallStatus({ env, platform, repoRoot });
  return {
    installed: st.installed,
    running: st.running,
    pid: st.pid,
    enabled: st.enabled,
    autoStart: st.autoStart,
    shortcut: st.shortcut,
    hubUrl: st.hubUrl,
    hubSource: st.hubSource,
  };
}

export function startBall({
  url = '',
  shortcut = '',
  env = process.env,
  platform = process.platform,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const paths = resolveBallPaths(env);
  if (url) {
    const checked = normalizeBallHubUrl(url);
    if (!checked.ok) {
      return { ok: false, installed: false, running: false, error: checked.error, fix: 'Pass a valid http:// or https:// URL to --url.' };
    }
  }

  const bin = findBallBinary({ env, platform, repoRoot });
  const { hubUrl, hubSource } = resolveBallHubUrl({ explicitUrl: url, env });
  const cfg = readBallConfig(env);
  const effectiveShortcut = String(shortcut || '').trim() || String(env?.MOYU_BALL_SHORTCUT || '').trim() || cfg.shortcut || DEFAULT_BALL_SHORTCUT;

  if (!bin.installed || !bin.binaryPath) {
    return {
      ok: false,
      installed: false,
      running: false,
      hubUrl,
      hubSource,
      expectedDir: bin.expectedDir,
      releaseUrl: BALL_RELEASE_URL,
      error: `moyu desktop binary is not installed (checked ${bin.expectedDir}).`,
      fix: `Download a prebuilt release from ${BALL_RELEASE_URL} or compile locally with \`moyu ball build\` (requires Rust/Tauri toolchain).`,
    };
  }

  const existingPid = readRunningBallPid(paths.pidFile);
  if (existingPid !== null) {
    updateBallConfig(
      {
        enabled: true,
        ...(url ? { hubUrl } : {}),
        ...(shortcut ? { shortcut: effectiveShortcut } : {}),
      },
      { env }
    );
    return {
      ok: true,
      alreadyRunning: true,
      installed: true,
      running: true,
      pid: existingPid,
      hubUrl,
      hubSource,
      shortcut: effectiveShortcut,
      binaryPath: bin.binaryPath,
      pidFile: paths.pidFile,
    };
  }

  mkdirSync(path.dirname(paths.logFile), { recursive: true });
  mkdirSync(path.dirname(paths.pidFile), { recursive: true });
  const childEnv = {
    ...env,
    MOYU_HOME: paths.moyuHome,
    MOYU_BALL_HUB_URL: hubUrl,
    MOYU_BALL_SHORTCUT: effectiveShortcut,
  };
  if (
    platform === 'linux' &&
    String(env?.DISPLAY || '').trim() &&
    !String(env?.MOYU_FORCE_WAYLAND || '').trim()
  ) {
    childEnv.GDK_BACKEND = 'x11';
  }
  const logFd = openSync(paths.logFile, 'a');
  let child;
  try {
    child = spawn(bin.binaryPath, [], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: childEnv,
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }

  if (!child?.pid) {
    return {
      ok: false,
      installed: true,
      running: false,
      binaryPath: bin.binaryPath,
      error: 'Failed to spawn moyu desktop process.',
      fix: `Try launching directly: MOYU_BALL_HUB_URL=${hubUrl} "${bin.binaryPath}"`,
    };
  }

  writeFileSync(paths.pidFile, `${child.pid}\n`, 'utf8');
  updateBallConfig(
    {
      enabled: true,
      ...(url ? { hubUrl } : {}),
      ...(shortcut ? { shortcut: effectiveShortcut } : {}),
    },
    { env }
  );

  return {
    ok: true,
    installed: true,
    running: true,
    pid: child.pid,
    hubUrl,
    hubSource,
    shortcut: effectiveShortcut,
    binaryPath: bin.binaryPath,
    pidFile: paths.pidFile,
  };
}

export function parseLegacyBallProcessPids(psOutput, { excludePids = new Set() } = {}) {
  const pids = [];
  for (const rawLine of String(psOutput || '').split(/\r?\n/)) {
    const match = rawLine.match(/^\s*(\d+)\s+(.+?)\s*$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const args = match[2];
    if (!Number.isInteger(pid) || pid <= 1 || excludePids.has(pid)) continue;

    const isLegacyMacBundle = /^(?:\/|~\/|\.\.?\/)[^"'\n]*?(?:MoyuBall|Moyu Ball)\.app\/Contents\/MacOS\/moyu-ball(?:\s|$)/.test(
      args
    );
    const firstToken = args.match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
    const execPath = firstToken?.[1] || firstToken?.[2] || firstToken?.[3] || '';
    const execBase = execPath.split(/[\\/]/).pop() || '';
    const isLegacyBin = execBase === 'moyu-ball' || execBase === 'moyu-ball.AppImage';

    if (isLegacyMacBundle || isLegacyBin) {
      pids.push(pid);
    }
  }
  return pids;
}

export function parseDesktopProcessPids(psOutput, { excludePids = new Set() } = {}) {
  const legacySet = new Set(parseLegacyBallProcessPids(psOutput, { excludePids }));
  const pids = [...legacySet];
  for (const rawLine of String(psOutput || '').split(/\r?\n/)) {
    const match = rawLine.match(/^\s*(\d+)\s+(.+?)\s*$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const args = match[2];
    if (!Number.isInteger(pid) || pid <= 1 || excludePids.has(pid) || legacySet.has(pid)) continue;

    const isMacBundle = /^(?:\/|~\/|\.\.?\/)[^"'\n]*?moyu\.app\/Contents\/MacOS\/moyu(?:-desktop)?(?:\s|$)/.test(
      args
    );
    const firstToken = args.match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
    const execPath = firstToken?.[1] || firstToken?.[2] || firstToken?.[3] || '';
    const execBase = execPath.split(/[\\/]/).pop() || '';
    const isDesktopBin =
      execBase === 'moyu-desktop' ||
      /^moyu(?:_[^/\\]+)?\.AppImage$/i.test(execBase);

    if (isMacBundle || isDesktopBin) {
      pids.push(pid);
    }
  }
  return pids;
}

export async function stopBall({
  env = process.env,
  platform = process.platform,
  repoRoot = DEFAULT_REPO_ROOT,
  includeDesktop = false,
  updateConfig = true,
} = {}) {
  const paths = resolveBallPaths(env);
  const pid = readRunningBallPid(paths.pidFile);
  let wasRunning = false;

  if (pid !== null) {
    wasRunning = true;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore if already exited
    }
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await new Promise((r) => setTimeout(r, 40));
    }
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  }

  const legacyStoppedPids = [];
  const isDefaultHome =
    path.resolve(paths.moyuHome) === path.resolve(path.join(os.homedir(), '.moyu'));
  if (!env?.MOYU_BALL_BIN && isDefaultHome) {
    if (platform === 'win32') {
      const exeList = includeDesktop
        ? ['moyu-desktop.exe', 'moyu-ball.exe', 'MoyuBall.exe']
        : ['moyu-ball.exe', 'MoyuBall.exe'];
      for (const exeName of exeList) {
        const taskRes = spawnSync('taskkill', ['/IM', exeName, '/F'], { encoding: 'utf8', timeout: 3000 });
        if (includeDesktop && taskRes.status === 0) {
          wasRunning = true;
        }
      }
    } else {
      const psRes = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 3000 });
      if (psRes.status === 0 && psRes.stdout) {
        const excludePids = new Set([process.pid]);
        if (pid !== null) excludePids.add(pid);
        const matchingPids = includeDesktop
          ? parseDesktopProcessPids(psRes.stdout, { excludePids })
          : parseLegacyBallProcessPids(psRes.stdout, { excludePids });
        for (const lpid of matchingPids) {
          try {
            process.kill(lpid, 'SIGTERM');
            legacyStoppedPids.push(lpid);
          } catch {
            // ignore
          }
        }
        if (legacyStoppedPids.length > 0) {
          const deadline = Date.now() + 1500;
          while (Date.now() < deadline && legacyStoppedPids.some((p) => isPidAlive(p))) {
            await new Promise((r) => setTimeout(r, 40));
          }
          for (const lpid of legacyStoppedPids) {
            if (isPidAlive(lpid)) {
              try {
                process.kill(lpid, 'SIGKILL');
              } catch {
                // ignore
              }
            }
          }
        }
      }
    }
  }
  if (legacyStoppedPids.length > 0) {
    wasRunning = true;
  }

  if (existsSync(paths.pidFile)) {
    try {
      rmSync(paths.pidFile, { force: true });
    } catch {
      // ignore
    }
  }

  if (updateConfig) {
    updateBallConfig({ enabled: false }, { env });
  }
  const bin = findBallBinary({ env, platform, repoRoot });

  return {
    ok: true,
    installed: bin.installed,
    running: false,
    wasRunning,
    stoppedPid: wasRunning ? (pid ?? legacyStoppedPids[0] ?? null) : null,
    ...(legacyStoppedPids.length > 0 ? { legacyStoppedPids } : {}),
    pidFile: paths.pidFile,
  };
}

export function enableBallAutoStart({
  url = '',
  shortcut = '',
  serviceDir = '',
  dryRun = false,
  env = process.env,
  platform = process.platform,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const paths = resolveBallPaths(env);
  if (url) {
    const checked = normalizeBallHubUrl(url);
    if (!checked.ok) {
      return { ok: false, error: checked.error, fix: 'Pass a valid http:// or https:// URL to --url.' };
    }
  }

  const bin = findBallBinary({ env, platform, repoRoot });
  const targetBinary = bin.binaryPath || bin.defaultInstallTarget || path.join(paths.ballDir, 'moyu-desktop');
  const { hubUrl, hubSource } = resolveBallHubUrl({ explicitUrl: url, env });
  const cfg = readBallConfig(env);
  const effectiveShortcut = String(shortcut || '').trim() || cfg.shortcut || DEFAULT_BALL_SHORTCUT;
  const autoStartPaths = getBallAutoStartPaths({ platform, homeDir: paths.homeDir, serviceDir });

  let content = '';
  if (platform === 'darwin') {
    content = buildBallLaunchAgentPlist({
      binaryPath: targetBinary,
      hubUrl,
      shortcut: effectiveShortcut,
      moyuHome: paths.moyuHome,
      logFile: paths.logFile,
      homeDir: paths.homeDir,
    });
  } else if (platform === 'win32') {
    content = buildBallWindowsStartupScript({
      binaryPath: targetBinary,
      hubUrl,
      shortcut: effectiveShortcut,
      moyuHome: paths.moyuHome,
    });
  } else {
    content = buildBallLinuxDesktopEntry({
      binaryPath: targetBinary,
      hubUrl,
      shortcut: effectiveShortcut,
      moyuHome: paths.moyuHome,
      env,
    });
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      autoStart: true,
      installed: bin.installed,
      binaryPath: targetBinary,
      hubUrl,
      hubSource,
      shortcut: effectiveShortcut,
      filePath: autoStartPaths.filePath,
      kind: autoStartPaths.kind,
      preview: content,
    };
  }

  mkdirSync(path.dirname(autoStartPaths.filePath), { recursive: true });
  writeFileSync(autoStartPaths.filePath, content, 'utf8');
  if (platform !== 'win32' && platform !== 'darwin') {
    try {
      chmodSync(autoStartPaths.filePath, 0o755);
    } catch {
      // ignore
    }
  }

  // Clean up legacy autostart entries when migrating to moyu
  if (platform === 'darwin' && !serviceDir && typeof process.getuid === 'function') {
    const domain = `gui/${process.getuid()}`;
    if (existsSync(autoStartPaths.legacyFilePath)) {
      spawnSync('launchctl', ['bootout', domain, autoStartPaths.legacyFilePath], { encoding: 'utf8', timeout: 3000 });
    }
    spawnSync('launchctl', ['bootout', `${domain}/${LEGACY_BALL_LAUNCHD_LABEL}`], { encoding: 'utf8', timeout: 3000 });
  }
  if (existsSync(autoStartPaths.legacyFilePath)) {
    rmSync(autoStartPaths.legacyFilePath, { force: true });
  }

  // Only invoke host launchctl when targeting real ~/Library/LaunchAgents (never during isolated --service-dir tests)
  let launchdLoaded = false;
  if (platform === 'darwin' && !serviceDir && bin.installed && typeof process.getuid === 'function') {
    const domain = `gui/${process.getuid()}`;
    spawnSync('launchctl', ['bootout', domain, autoStartPaths.filePath], { encoding: 'utf8', timeout: 3000 });
    const boot = spawnSync('launchctl', ['bootstrap', domain, autoStartPaths.filePath], {
      encoding: 'utf8',
      timeout: 3000,
    });
    launchdLoaded = boot.status === 0;
  }

  updateBallConfig(
    {
      autoStart: true,
      ...(url ? { hubUrl } : {}),
      ...(shortcut ? { shortcut: effectiveShortcut } : {}),
    },
    { env }
  );

  return {
    ok: true,
    autoStart: true,
    installed: bin.installed,
    binaryPath: targetBinary,
    hubUrl,
    hubSource,
    shortcut: effectiveShortcut,
    filePath: autoStartPaths.filePath,
    kind: autoStartPaths.kind,
    launchdLoaded,
    ...(bin.installed ? {} : { warning: `Desktop binary not yet installed at ${targetBinary}; autostart entry prepared.` }),
  };
}

export function disableBallAutoStart({
  serviceDir = '',
  dryRun = false,
  env = process.env,
  platform = process.platform,
} = {}) {
  const paths = resolveBallPaths(env);
  const autoStartPaths = getBallAutoStartPaths({ platform, homeDir: paths.homeDir, serviceDir });

  if (dryRun) {
    const exists = existsSync(autoStartPaths.filePath);
    const legacyExists = existsSync(autoStartPaths.legacyFilePath);
    return {
      ok: true,
      dryRun: true,
      autoStart: false,
      filePath: autoStartPaths.filePath,
      legacyFilePath: autoStartPaths.legacyFilePath,
      kind: autoStartPaths.kind,
      exists: exists || legacyExists,
      legacyExists,
    };
  }

  if (platform === 'darwin' && !serviceDir && typeof process.getuid === 'function') {
    const domain = `gui/${process.getuid()}`;
    spawnSync('launchctl', ['bootout', domain, autoStartPaths.filePath], { encoding: 'utf8', timeout: 3000 });
    if (existsSync(autoStartPaths.legacyFilePath)) {
      spawnSync('launchctl', ['bootout', domain, autoStartPaths.legacyFilePath], { encoding: 'utf8', timeout: 3000 });
    }
    spawnSync('launchctl', ['bootout', `${domain}/${LEGACY_BALL_LAUNCHD_LABEL}`], { encoding: 'utf8', timeout: 3000 });
  }

  let primaryRemoved = false;
  if (existsSync(autoStartPaths.filePath)) {
    rmSync(autoStartPaths.filePath, { force: true });
    primaryRemoved = true;
  }
  let legacyRemoved = false;
  if (existsSync(autoStartPaths.legacyFilePath)) {
    rmSync(autoStartPaths.legacyFilePath, { force: true });
    legacyRemoved = true;
  }
  const removed = primaryRemoved || legacyRemoved;

  updateBallConfig({ autoStart: false }, { env });

  return {
    ok: true,
    autoStart: false,
    removed,
    legacyRemoved,
    filePath: autoStartPaths.filePath,
    kind: autoStartPaths.kind,
  };
}

function checkRustToolchain(env = process.env) {
  const cargoCheck = spawnSync('cargo', ['--version'], { env, encoding: 'utf8', timeout: 3000 });
  const rustcCheck = spawnSync('rustc', ['--version'], { env, encoding: 'utf8', timeout: 3000 });
  return {
    cargoFound: cargoCheck.status === 0,
    rustcFound: rustcCheck.status === 0,
    cargoVersion: cargoCheck.status === 0 ? cargoCheck.stdout.trim() : null,
    rustcVersion: rustcCheck.status === 0 ? rustcCheck.stdout.trim() : null,
  };
}

export function buildBall({
  dryRun = false,
  env = process.env,
  platform = process.platform,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const paths = resolveBallPaths(env);
  const appDir = path.join(repoRoot, 'packages', 'moyu-ball');
  const manifestPath = path.join(appDir, 'src-tauri', 'Cargo.toml');
  const tc = checkRustToolchain(env);

  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      error: `Missing Tauri Cargo manifest: ${manifestPath}`,
      fix: 'Verify your agy-moyu checkout contains packages/moyu-ball/src-tauri/Cargo.toml.',
    };
  }

  if (!tc.cargoFound || !tc.rustcFound) {
    return {
      ok: false,
      toolchainReady: false,
      cargoFound: tc.cargoFound,
      rustcFound: tc.rustcFound,
      releaseUrl: BALL_RELEASE_URL,
      error: 'Rust toolchain (`cargo` / `rustc`) is not installed on this machine.',
      fix: `Install Rust via \`${RUSTUP_INSTALL_CMD}\`, or download prebuilt binaries from ${BALL_RELEASE_URL} into ${paths.ballDir}.`,
    };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      toolchainReady: true,
      ...tc,
      appDir,
      targetDir: paths.ballDir,
      command: 'cargo tauri build (or cargo build --release --manifest-path src-tauri/Cargo.toml)',
    };
  }

  const tauriCli = path.join(appDir, 'node_modules', '.bin', platform === 'win32' ? 'tauri.cmd' : 'tauri');
  let buildRes;
  if (existsSync(tauriCli)) {
    buildRes = spawnSync(tauriCli, ['build'], { cwd: appDir, env, stdio: 'inherit' });
  } else {
    buildRes = spawnSync('cargo', ['build', '--release', '--manifest-path', manifestPath], {
      cwd: appDir,
      env,
      stdio: 'inherit',
    });
  }

  if (buildRes.status !== 0) {
    return {
      ok: false,
      toolchainReady: true,
      error: `moyu desktop build failed with exit code ${buildRes.status ?? 1}.`,
      fix: `Inspect Cargo output above, or run \`cd "${appDir}" && npm install && npm run tauri build\`.`,
    };
  }

  mkdirSync(paths.ballDir, { recursive: true });
  const releaseDir = path.join(appDir, 'src-tauri', 'target', 'release');
  let stagedPath = '';
  if (platform === 'darwin') {
    const appBundle = path.join(releaseDir, 'bundle', 'macos', 'moyu.app');
    const rawBin = path.join(releaseDir, 'moyu-desktop');
    if (existsSync(appBundle)) {
      const bundleDest = path.join(paths.ballDir, 'moyu.app');
      rmSync(bundleDest, { recursive: true, force: true });
      rmSync(path.join(paths.ballDir, 'MoyuBall.app'), { recursive: true, force: true });
      rmSync(path.join(paths.ballDir, 'Moyu Ball.app'), { recursive: true, force: true });
      cpSync(appBundle, bundleDest, { recursive: true });
      const desktopBin = path.join(bundleDest, 'Contents', 'MacOS', 'moyu-desktop');
      const fallbackBin = path.join(bundleDest, 'Contents', 'MacOS', 'moyu');
      stagedPath = existsSync(desktopBin) ? desktopBin : fallbackBin;
    } else if (existsSync(rawBin)) {
      stagedPath = path.join(paths.ballDir, 'moyu-desktop');
      cpSync(rawBin, stagedPath);
    }
  } else if (platform === 'win32') {
    const exe = existsSync(path.join(releaseDir, 'moyu-desktop.exe'))
      ? path.join(releaseDir, 'moyu-desktop.exe')
      : path.join(releaseDir, 'moyu.exe');
    if (existsSync(exe)) {
      stagedPath = path.join(paths.ballDir, path.basename(exe));
      cpSync(exe, stagedPath);
    }
  } else {
    const appImages = findMatchingAppImages(path.join(releaseDir, 'bundle', 'appimage'), { excludeLegacy: true });
    const rawBin = path.join(releaseDir, 'moyu-desktop');
    if (appImages.length > 0) {
      stagedPath = path.join(paths.ballDir, 'moyu.AppImage');
      cpSync(appImages[0], stagedPath);
    } else if (existsSync(rawBin)) {
      stagedPath = path.join(paths.ballDir, 'moyu-desktop');
      cpSync(rawBin, stagedPath);
    }
  }

  return {
    ok: Boolean(stagedPath),
    toolchainReady: true,
    stagedPath: stagedPath || null,
    expectedDir: paths.ballDir,
    ...(stagedPath ? {} : { error: `Build finished, but no binary found in ${releaseDir}.`, fix: 'Run `moyu ball status` to verify binary location.' }),
  };
}

function findEntryRecursive(rootDir, targetName, { wantDir = false } = {}) {
  if (!existsSync(rootDir)) return null;
  const subdirs = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.name === targetName && entry.isDirectory() === wantDir) {
      return full;
    }
    if (entry.isDirectory()) {
      subdirs.push(full);
    }
  }
  for (const sub of subdirs) {
    const found = findEntryRecursive(sub, targetName, { wantDir });
    if (found) return found;
  }
  return null;
}

export function checkLinuxWebkitDependency(
  binaryPath,
  { env = process.env, platform = process.platform, runLdd = null } = {}
) {
  if (String(env?.MOYU_BALL_SIMULATE_MISSING_WEBKIT || '').trim() === '1') {
    return { ok: false, missing: ['libwebkit2gtk'] };
  }
  if (platform !== 'linux' && typeof runLdd !== 'function') {
    return { ok: true, missing: [] };
  }
  const res =
    typeof runLdd === 'function'
      ? runLdd(binaryPath)
      : spawnSync('ldd', [binaryPath], { encoding: 'utf8', timeout: 5000 });
  const combined = `${res?.stdout || ''}\n${res?.stderr || ''}`;
  if (/libwebkit2gtk[^\s]*\s*=>\s*not found/i.test(combined)) {
    return { ok: false, missing: ['libwebkit2gtk'] };
  }
  return { ok: true, missing: [] };
}

export function writeLinuxApplicationDesktopEntry(homeDir, binaryPath) {
  const appsDir = path.join(homeDir, '.local', 'share', 'applications');
  mkdirSync(appsDir, { recursive: true });
  const desktopFile = path.join(appsDir, 'moyu.desktop');
  const execVal = binaryPath.includes(' ') ? `"${binaryPath.replace(/"/g, '\\"')}"` : binaryPath;
  const content = `[Desktop Entry]
Type=Application
Version=1.0
Name=moyu
Comment=moyu desktop companion
Exec=${execVal}
Terminal=false
Categories=Utility;Development;
`;
  writeFileSync(desktopFile, content, 'utf8');
  return desktopFile;
}

async function downloadAndVerifyAsset(
  url,
  expectedSha256,
  destPath,
  { fetchImpl = globalThis.fetch, timeoutMs = 120_000 } = {}
) {
  const expected = String(expectedSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error(`Invalid expected SHA-256 digest "${expectedSha256}".`);
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is not available.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let buf;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { 'User-Agent': 'agy-moyu-ball-cli' },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Download failed (${url}): HTTP ${res.status}`);
    }
    buf = Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }

  const actual = createHash('sha256').update(buf).digest('hex');
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${url}: expected ${expected}, got ${actual}`);
  }

  mkdirSync(path.dirname(destPath), { recursive: true });
  writeFileSync(destPath, buf);
  return { sha256: actual, size: buf.length };
}

function extractTarGzArchive(archivePath, extractDir, { platform = process.platform } = {}) {
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  const tarBin = platform === 'darwin' ? '/usr/bin/tar' : 'tar';
  const res = spawnSync(tarBin, ['-xzf', archivePath, '-C', extractDir], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (res.status !== 0) {
    throw new Error(
      `Failed to extract ${archivePath}: ${res.stderr || res.error?.message || `exit ${res.status}`}`
    );
  }
}

async function stageAndInstallDesktopRelease({
  manifest,
  platformKey,
  paths,
  env,
  platform,
  repoRoot,
  fetchImpl,
  runLdd = null,
}) {
  const asset = manifest.assets?.[platformKey];
  if (!asset || !asset.url || !asset.sha256) {
    throw new Error(`Release manifest missing downloadable asset for "${platformKey}".`);
  }

  const stagingDir = path.join(paths.ballDir, '.staging');
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });

  try {
    const archivePath = path.join(stagingDir, 'update.tar.gz');
    const archiveVerify = await downloadAndVerifyAsset(asset.url, asset.sha256, archivePath, {
      fetchImpl,
    });
    const extractDir = path.join(stagingDir, 'extract');
    extractTarGzArchive(archivePath, extractDir, { platform });

    const stopRes = await stopBall({
      env,
      platform,
      repoRoot,
      includeDesktop: true,
      updateConfig: false,
    });

    mkdirSync(paths.ballDir, { recursive: true });
    let installedBinaryPath = '';
    let installedSha256 = archiveVerify.sha256;
    let usedAppImageFallback = false;

    if (platformKey === 'linux-x64') {
      const extractedBin = findEntryRecursive(extractDir, 'moyu-desktop', { wantDir: false });
      if (!extractedBin) {
        throw new Error('Archive missing moyu-desktop binary.');
      }
      const depCheck = checkLinuxWebkitDependency(extractedBin, { env, platform, runLdd });
      if (!depCheck.ok && asset.appImageUrl && asset.appImageSha256) {
        const appImgStaging = path.join(stagingDir, 'moyu.AppImage.new');
        const appImgVerify = await downloadAndVerifyAsset(
          asset.appImageUrl,
          asset.appImageSha256,
          appImgStaging,
          { fetchImpl }
        );
        chmodSync(appImgStaging, 0o755);
        const appImgTarget = path.join(paths.ballDir, 'moyu.AppImage');
        renameSync(appImgStaging, appImgTarget);
        rmSync(path.join(paths.ballDir, 'moyu-desktop'), { force: true });
        writeLinuxApplicationDesktopEntry(paths.homeDir, appImgTarget);
        installedBinaryPath = appImgTarget;
        installedSha256 = appImgVerify.sha256;
        usedAppImageFallback = true;
      } else {
        const newBin = path.join(paths.ballDir, 'moyu-desktop.new');
        const finalBin = path.join(paths.ballDir, 'moyu-desktop');
        cpSync(extractedBin, newBin);
        chmodSync(newBin, 0o755);
        renameSync(newBin, finalBin);
        rmSync(path.join(paths.ballDir, 'moyu.AppImage'), { force: true });
        writeLinuxApplicationDesktopEntry(paths.homeDir, finalBin);
        installedBinaryPath = finalBin;
      }
    } else if (platformKey === 'darwin-arm64' || platformKey === 'darwin-x64') {
      const extractedApp = findEntryRecursive(extractDir, 'moyu.app', { wantDir: true });
      if (!extractedApp) {
        throw new Error('Archive missing moyu.app bundle.');
      }
      const appNew = path.join(paths.ballDir, 'moyu.app.new');
      const appFinal = path.join(paths.ballDir, 'moyu.app');
      rmSync(appNew, { recursive: true, force: true });
      renameSync(extractedApp, appNew);
      rmSync(appFinal, { recursive: true, force: true });
      renameSync(appNew, appFinal);
      if (platform === 'darwin') {
        spawnSync('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', appFinal], {
          encoding: 'utf8',
          timeout: 5000,
        });
      }
      const primaryBin = path.join(appFinal, 'Contents', 'MacOS', 'moyu-desktop');
      const fallbackBin = path.join(appFinal, 'Contents', 'MacOS', 'moyu');
      installedBinaryPath = existsSync(primaryBin) ? primaryBin : fallbackBin;
    } else if (platformKey === 'win32-x64') {
      const extractedExe = findEntryRecursive(extractDir, 'moyu-desktop.exe', { wantDir: false });
      if (!extractedExe) {
        throw new Error('Archive missing moyu-desktop.exe binary.');
      }
      const newExe = path.join(paths.ballDir, 'moyu-desktop.new.exe');
      const finalExe = path.join(paths.ballDir, 'moyu-desktop.exe');
      const oldExe = path.join(paths.ballDir, 'moyu-desktop.old.exe');
      cpSync(extractedExe, newExe);
      if (existsSync(finalExe)) {
        rmSync(oldExe, { force: true });
        renameSync(finalExe, oldExe);
      }
      renameSync(newExe, finalExe);
      installedBinaryPath = finalExe;
    } else {
      throw new Error(`Unsupported platform key "${platformKey}".`);
    }

    const shortCommit =
      typeof manifest.shortCommit === 'string' && manifest.shortCommit.trim()
        ? manifest.shortCommit.trim()
        : String(manifest.commit).slice(0, 7);
    const meta = {
      version: String(manifest.version || '0.1.0'),
      commit: String(manifest.commit),
      shortCommit,
      updatedAt: new Date().toISOString(),
      binaryPath: installedBinaryPath,
      sha256: installedSha256,
    };
    writeJsonAtomic(path.join(paths.ballDir, 'installed-build.json'), meta);

    return {
      installedBinaryPath,
      meta,
      wasRunning: stopRes.wasRunning,
      usedAppImageFallback,
    };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

export async function installBall({
  force = false,
  noStart = false,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  repoRoot = DEFAULT_REPO_ROOT,
  fetchImpl = globalThis.fetch,
  runLdd = null,
} = {}) {
  const paths = resolveBallPaths(env);
  const platformKey = getBallPlatformKey(platform, arch);
  if (!platformKey) {
    return {
      ok: false,
      error: `Unsupported desktop platform "${platform}/${arch}".`,
      fix: 'moyu ball build',
    };
  }

  const fetched = await fetchBallReleaseManifest({ env, fetchImpl });
  if (!fetched.ok) {
    return {
      ok: false,
      status: 'error',
      manifestUrl: fetched.url,
      error: fetched.error,
      fix: 'Check internet connectivity or run `moyu ball build`.',
    };
  }

  const manifest = fetched.manifest;
  const shortCommit =
    typeof manifest.shortCommit === 'string' && manifest.shortCommit.trim()
      ? manifest.shortCommit.trim()
      : String(manifest.commit).slice(0, 7);
  const existingBin = findBallBinary({ env, platform, repoRoot });
  const existingMeta = readInstalledBuildMeta(env);

  if (
    !force &&
    existingBin.installed &&
    existingMeta?.commit &&
    existingMeta.commit.toLowerCase() === String(manifest.commit).toLowerCase()
  ) {
    let started = false;
    let pid = readRunningBallPid(paths.pidFile);
    if (!noStart && pid === null) {
      const startRes = startBall({ env, platform, repoRoot });
      started = Boolean(startRes.ok);
      pid = startRes.pid ?? null;
    }
    return {
      ok: true,
      status: 'up-to-date',
      installed: true,
      alreadyUpToDate: true,
      version: manifest.version,
      commit: manifest.commit,
      shortCommit,
      binaryPath: existingBin.binaryPath,
      started,
      pid,
      manifestUrl: fetched.url,
    };
  }

  try {
    const installed = await stageAndInstallDesktopRelease({
      manifest,
      platformKey,
      paths,
      env,
      platform,
      repoRoot,
      fetchImpl,
      runLdd,
    });

    let started = false;
    let pid = null;
    if (!noStart) {
      const startRes = startBall({ env, platform, repoRoot });
      started = Boolean(startRes.ok);
      pid = startRes.pid ?? null;
    }

    return {
      ok: true,
      status: 'installed',
      installed: true,
      version: installed.meta.version,
      commit: installed.meta.commit,
      shortCommit: installed.meta.shortCommit,
      binaryPath: installed.installedBinaryPath,
      sha256: installed.meta.sha256,
      usedAppImageFallback: installed.usedAppImageFallback,
      started,
      pid,
      manifestUrl: fetched.url,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'error',
      manifestUrl: fetched.url,
      error: err instanceof Error ? err.message : String(err),
      fix: 'Re-run `moyu ball install` or check `moyu ball status`.',
    };
  }
}

export async function updateBall({
  checkOnly = false,
  force = false,
  noRestart = false,
  installIfMissing = false,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  repoRoot = DEFAULT_REPO_ROOT,
  fetchImpl = globalThis.fetch,
  runLdd = null,
} = {}) {
  const paths = resolveBallPaths(env);
  const platformKey = getBallPlatformKey(platform, arch);
  if (!platformKey) {
    return {
      ok: false,
      error: `Unsupported desktop platform "${platform}/${arch}".`,
      fix: 'moyu ball build',
    };
  }

  const fetched = await fetchBallReleaseManifest({ env, fetchImpl });
  if (!fetched.ok) {
    return {
      ok: false,
      status: 'error',
      manifestUrl: fetched.url,
      error: fetched.error,
      fix: 'Check internet connectivity and retry `moyu ball update`.',
    };
  }

  const manifest = fetched.manifest;
  const shortRemoteCommit =
    typeof manifest.shortCommit === 'string' && manifest.shortCommit.trim()
      ? manifest.shortCommit.trim()
      : String(manifest.commit).slice(0, 7);

  const bin = findBallBinary({ env, platform, repoRoot });
  const existingMeta = readInstalledBuildMeta(env);

  if (!bin.installed && !force && !installIfMissing) {
    return {
      ok: false,
      status: 'not-installed',
      installed: false,
      remoteCommit: manifest.commit,
      shortRemoteCommit,
      remoteVersion: manifest.version,
      manifestUrl: fetched.url,
      error: `moyu desktop binary is not installed (checked ${paths.ballDir}).`,
      fix: 'moyu ball install',
    };
  }

  if (
    !force &&
    bin.installed &&
    existingMeta?.commit &&
    existingMeta.commit.toLowerCase() === String(manifest.commit).toLowerCase()
  ) {
    return {
      ok: true,
      status: 'up-to-date',
      updated: false,
      installed: true,
      commit: manifest.commit,
      shortCommit: shortRemoteCommit,
      version: manifest.version,
      binaryPath: bin.binaryPath,
      manifestUrl: fetched.url,
    };
  }

  if (checkOnly) {
    return {
      ok: true,
      status: 'update-available',
      updated: false,
      installed: bin.installed,
      currentCommit: existingMeta?.commit || null,
      shortCurrentCommit: existingMeta?.shortCommit || null,
      remoteCommit: manifest.commit,
      shortRemoteCommit,
      remoteVersion: manifest.version,
      manifestUrl: fetched.url,
    };
  }

  try {
    const installed = await stageAndInstallDesktopRelease({
      manifest,
      platformKey,
      paths,
      env,
      platform,
      repoRoot,
      fetchImpl,
      runLdd,
    });

    let restarted = false;
    let pid = null;
    if (!noRestart && (installed.wasRunning || (!bin.installed && installIfMissing))) {
      const startRes = startBall({ env, platform, repoRoot });
      restarted = Boolean(startRes.ok);
      pid = startRes.pid ?? null;
    }

    return {
      ok: true,
      status: 'updated',
      updated: true,
      installed: true,
      previousCommit: existingMeta?.commit || null,
      commit: installed.meta.commit,
      shortCommit: installed.meta.shortCommit,
      version: installed.meta.version,
      binaryPath: installed.installedBinaryPath,
      sha256: installed.meta.sha256,
      usedAppImageFallback: installed.usedAppImageFallback,
      restarted,
      pid,
      manifestUrl: fetched.url,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'error',
      manifestUrl: fetched.url,
      error: err instanceof Error ? err.message : String(err),
      fix: 'Check SHA-256 or network and retry `moyu ball update`.',
    };
  }
}

export function setBallAutoUpdate(enabled, { env = process.env } = {}) {
  if (typeof enabled !== 'boolean') {
    throw new Error('autoUpdate must be a boolean.');
  }
  const updated = updateBallConfig({ autoUpdate: enabled }, { env });
  const { configPath } = resolveBallPaths(env);
  return {
    ok: true,
    autoUpdate: updated.autoUpdate,
    configPath,
  };
}

function parseBallFlags(argv) {
  const boolFlags = new Set([
    'json',
    'dry-run',
    'help',
    'force',
    'no-start',
    'check',
    'no-restart',
  ]);
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (tok === '-h' || tok === '--help') {
      flags.help = true;
      continue;
    }
    if (!tok.startsWith('--')) {
      positional.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    if (eq !== -1) {
      flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      continue;
    }
    const key = tok.slice(2);
    if (boolFlags.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { flags, positional };
}

function printBallHelp() {
  console.log(`moyu ball — moyu desktop companion (Tauri v2 macOS/Windows/Linux)

Usage:
  moyu ball status [--url <hubUrl>] [--service-dir <dir>] [--json]
  moyu ball start [--url <hubUrl>] [--shortcut <key>] [--json]
  moyu ball stop [--json]
  moyu ball enable [--url <hubUrl>] [--shortcut <key>] [--service-dir <dir>] [--dry-run] [--json]
  moyu ball disable [--service-dir <dir>] [--dry-run] [--json]
  moyu ball install [--force] [--no-start] [--json]
  moyu ball update [--check] [--force] [--no-restart] [--json]
  moyu ball auto-update <on|off> [--json]
  moyu ball scale [auto|100%|115%|125%|150%|175%|<0.85..2.0>] [--json]
  moyu ball build [--dry-run] [--json]

Hub Resolution:
  --url > MOYU_BALL_HUB_URL > ~/.moyu/config.json ball.hubUrl > MOYU_REMOTE > config.remote > http://127.0.0.1:3847`);
}

export async function runBallCli(
  argv = [],
  { env = process.env, platform = process.platform, repoRoot = DEFAULT_REPO_ROOT } = {}
) {
  const { flags, positional } = parseBallFlags(argv);
  const sub = String(positional[0] || '').trim().toLowerCase();

  if (flags.help || sub === 'help') {
    printBallHelp();
    return 0;
  }

  if (!sub) {
    emitJson({
      ok: false,
      error: 'Missing subcommand for `moyu ball`. Expected: status, start, stop, enable, disable, install, update, auto-update, scale, build.',
      fix: 'moyu ball status --json',
    });
    return 1;
  }

  const urlArg = typeof flags.url === 'string' ? flags.url : '';
  const shortcutArg = typeof flags.shortcut === 'string' ? flags.shortcut : '';
  const serviceDir = typeof flags['service-dir'] === 'string' ? flags['service-dir'] : '';
  const dryRun = Boolean(flags['dry-run']);
  const asJson = Boolean(flags.json);
  const force = Boolean(flags.force);
  const noStart = Boolean(flags['no-start']);
  const checkOnly = Boolean(flags.check);
  const noRestart = Boolean(flags['no-restart']);

  if (sub === 'status') {
    const st = getBallStatus({ url: urlArg, env, platform, repoRoot, serviceDir });
    if (asJson) {
      emitJson(st);
    } else {
      console.log(`[moyu ball] Status: ${st.running ? `running (PID ${st.pid})` : st.installed ? 'stopped' : 'not installed'}`);
      console.log(`  Binary:     ${st.binaryPath || `not found (expected under ${st.expectedDir})`}`);
      if (st.shortCommit) {
        console.log(`  Build:      ${st.installedVersion || '?'} (${st.shortCommit})`);
      }
      console.log(`  Hub URL:    ${st.hubUrl} (${st.hubSource})`);
      console.log(`  Shortcut:   ${st.shortcut}`);
      console.log(`  Auto-start: ${st.autoStart ? 'enabled' : 'disabled'} (${st.autoStartPath})`);
      console.log(`  Auto-update:${st.autoUpdate ? ' enabled' : ' disabled'}`);
      if (!st.installed) {
        console.log(`  Install:    ${st.installHint}`);
      }
    }
    return 0;
  }

  if (sub === 'start') {
    const res = startBall({ url: urlArg, shortcut: shortcutArg, env, platform, repoRoot });
    if (asJson || !res.ok) {
      emitJson(res);
    } else {
      console.log(
        `[moyu ball] ${res.alreadyRunning ? 'Already running' : 'Started'} (PID ${res.pid}) -> ${res.hubUrl} [${res.shortcut}]`
      );
    }
    return res.ok ? 0 : 1;
  }

  if (sub === 'stop') {
    const res = await stopBall({ env, platform, repoRoot });
    if (asJson) {
      emitJson(res);
    } else {
      console.log(
        res.wasRunning
          ? `[moyu ball] Stopped PID ${res.stoppedPid}.`
          : '[moyu ball] Not running (cleaned state).'
      );
    }
    return 0;
  }

  if (sub === 'enable') {
    const res = enableBallAutoStart({
      url: urlArg,
      shortcut: shortcutArg,
      serviceDir,
      dryRun,
      env,
      platform,
      repoRoot,
    });
    if (asJson || !res.ok) {
      emitJson(res);
    } else if (dryRun) {
      console.log(`[moyu ball] Dry-run autostart target: ${res.filePath}`);
      console.log(res.preview);
    } else {
      console.log(`[moyu ball] Auto-start enabled: ${res.filePath} -> ${res.hubUrl}`);
      if (res.warning) console.log(`  Note: ${res.warning}`);
    }
    return res.ok ? 0 : 1;
  }

  if (sub === 'disable') {
    const res = disableBallAutoStart({ serviceDir, dryRun, env, platform });
    if (asJson) {
      emitJson(res);
    } else if (dryRun) {
      console.log(`[moyu ball] Dry-run disable autostart: ${res.filePath} (exists=${res.exists})`);
    } else {
      console.log(`[moyu ball] Auto-start disabled (${res.removed ? 'removed' : 'already absent'}: ${res.filePath}).`);
    }
    return 0;
  }

  if (sub === 'install') {
    const res = await installBall({ force, noStart, env, platform, repoRoot });
    if (asJson || !res.ok) {
      emitJson(res);
    } else if (res.status === 'up-to-date') {
      console.log(`[moyu ball] Already on latest release ${res.version} (${res.shortCommit}) at ${res.binaryPath}.`);
    } else {
      console.log(
        `[moyu ball] Installed ${res.version} (${res.shortCommit}) -> ${res.binaryPath}${res.started ? ` (running PID ${res.pid})` : ''}`
      );
    }
    return res.ok ? 0 : 1;
  }

  if (sub === 'update') {
    const res = await updateBall({ checkOnly, force, noRestart, env, platform, repoRoot });
    if (asJson || !res.ok) {
      emitJson(res);
    } else if (res.status === 'up-to-date') {
      console.log(`[moyu ball] Already up to date (${res.shortCommit}).`);
    } else if (res.status === 'update-available') {
      console.log(
        `[moyu ball] Update available: ${res.shortCurrentCommit || 'untracked'} -> ${res.shortRemoteCommit} (${res.remoteVersion})`
      );
    } else {
      console.log(
        `[moyu ball] Updated to ${res.version} (${res.shortCommit})${res.restarted ? ` (restarted PID ${res.pid})` : ''}.`
      );
    }
    return res.ok ? 0 : 1;
  }

  if (sub === 'auto-update') {
    const rawArg = String(positional[1] || '').trim().toLowerCase();
    let nextEnabled;
    if (['on', 'true', '1', 'enable', 'enabled'].includes(rawArg)) {
      nextEnabled = true;
    } else if (['off', 'false', '0', 'disable', 'disabled'].includes(rawArg)) {
      nextEnabled = false;
    } else {
      emitJson({
        ok: false,
        error: rawArg
          ? `Invalid value "${positional[1]}" for \`moyu ball auto-update\`. Expected: on or off.`
          : 'Missing argument for `moyu ball auto-update`. Expected: on or off.',
        fix: 'moyu ball auto-update on',
      });
      return 1;
    }
    const res = setBallAutoUpdate(nextEnabled, { env });
    if (asJson) {
      emitJson(res);
    } else {
      console.log(`[moyu ball] Desktop auto-update ${res.autoUpdate ? 'enabled' : 'disabled'} (${res.configPath}).`);
    }
    return 0;
  }

  if (sub === 'scale') {
    const rawScale = positional[1];
    if (rawScale === undefined) {
      const current = readDesktopDisplayConfig({ env });
      const payload = { ok: true, ...current };
      if (asJson) {
        emitJson(payload);
      } else {
        const pct = Math.round(current.effectiveScale * 100);
        const modeLabel = current.isAuto
          ? `auto (detected ${Math.round(current.autoDetectedScale * 100)}%)`
          : 'manual';
        console.log(`[moyu ball] Display scale: ${pct}% [${modeLabel}] (${current.configPath})`);
      }
      return 0;
    }

    const parsed = parseDesktopScaleArg(rawScale);
    if (!parsed.ok) {
      emitJson({ ok: false, error: parsed.error, fix: parsed.fix });
      return 1;
    }
    const updated = updateDesktopDisplayConfig({ uiScale: parsed.uiScale }, { env });
    const payload = { ok: true, ...updated };
    if (asJson) {
      emitJson(payload);
    } else {
      const pct = Math.round(updated.effectiveScale * 100);
      const modeLabel = updated.isAuto
        ? `auto (detected ${Math.round(updated.autoDetectedScale * 100)}%)`
        : 'manual';
      console.log(`[moyu ball] Display scale saved: ${pct}% [${modeLabel}] (${updated.configPath})`);
    }
    return 0;
  }

  if (sub === 'build') {
    const res = buildBall({ dryRun, env, platform, repoRoot });
    if (asJson || !res.ok) {
      emitJson(res);
    } else if (dryRun) {
      console.log(`[moyu ball] Build toolchain ready (${res.cargoVersion}; ${res.rustcVersion}) -> ${res.targetDir}`);
    } else {
      console.log(`[moyu ball] Built and staged to ${res.stagedPath}`);
    }
    return res.ok ? 0 : 1;
  }

  emitJson({
    ok: false,
    error: `Unknown \`moyu ball\` subcommand "${sub}". Expected: status, start, stop, enable, disable, install, update, auto-update, scale, build.`,
    fix: 'moyu ball status --json',
  });
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBallCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      emitJson({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        fix: 'moyu ball status --json',
      });
      process.exit(1);
    });
}

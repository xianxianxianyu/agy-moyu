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
 *   moyu ball build [--dry-run] [--json]
 */

import { spawn, spawnSync } from 'node:child_process';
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
export const BALL_RELEASE_URL = 'https://github.com/xianxianxianyu/agy-moyu/releases';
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
    pidFile: path.join(moyuHome, 'ball.pid'),
    logFile: path.join(moyuHome, 'logs', 'ball.log'),
  };
}

export function readBallConfig(env = process.env) {
  const { configPath } = resolveBallPaths(env);
  const cfg = readJsonObjectSafe(configPath) || {};
  const raw = cfg.ball && typeof cfg.ball === 'object' && !Array.isArray(cfg.ball) ? cfg.ball : {};
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : false;
  const autoStart = typeof raw.autoStart === 'boolean' ? raw.autoStart : false;
  const shortcut =
    typeof raw.shortcut === 'string' && raw.shortcut.trim()
      ? raw.shortcut.trim()
      : DEFAULT_BALL_SHORTCUT;
  const hubUrl = typeof raw.hubUrl === 'string' ? raw.hubUrl.trim().replace(/\/+$/, '') : '';
  return { enabled, autoStart, shortcut, hubUrl };
}

export function updateBallConfig(patch = {}, { env = process.env } = {}) {
  const { configPath } = resolveBallPaths(env);
  const existing = readJsonObjectSafe(configPath) || {};
  const current = readBallConfig(env);

  const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled;
  const nextAutoStart = typeof patch.autoStart === 'boolean' ? patch.autoStart : current.autoStart;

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
    autoStartInstalled,
    autoStartPath: autoStartPaths.filePath,
    autoStartKind: autoStartPaths.kind,
    shortcut,
    hubUrl,
    hubSource,
    configuredHubUrl: cfg.hubUrl || null,
    platform,
    releaseUrl: BALL_RELEASE_URL,
    installHint: `Download prebuilt moyu desktop app from ${BALL_RELEASE_URL} into ${paths.ballDir}, or run \`moyu ball build\`.`,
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

export async function stopBall({
  env = process.env,
  platform = process.platform,
  repoRoot = DEFAULT_REPO_ROOT,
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
      for (const exeName of ['moyu-ball.exe', 'MoyuBall.exe']) {
        spawnSync('taskkill', ['/IM', exeName, '/F'], { encoding: 'utf8', timeout: 3000 });
      }
    } else {
      const psRes = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 3000 });
      if (psRes.status === 0 && psRes.stdout) {
        const excludePids = new Set([process.pid]);
        if (pid !== null) excludePids.add(pid);
        const legacyPids = parseLegacyBallProcessPids(psRes.stdout, { excludePids });
        for (const lpid of legacyPids) {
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

  updateBallConfig({ enabled: false }, { env });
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

function parseBallFlags(argv) {
  const boolFlags = new Set(['json', 'dry-run', 'help']);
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
      error: 'Missing subcommand for `moyu ball`. Expected: status, start, stop, enable, disable, build.',
      fix: 'moyu ball status --json',
    });
    return 1;
  }

  const urlArg = typeof flags.url === 'string' ? flags.url : '';
  const shortcutArg = typeof flags.shortcut === 'string' ? flags.shortcut : '';
  const serviceDir = typeof flags['service-dir'] === 'string' ? flags['service-dir'] : '';
  const dryRun = Boolean(flags['dry-run']);
  const asJson = Boolean(flags.json);

  if (sub === 'status') {
    const st = getBallStatus({ url: urlArg, env, platform, repoRoot, serviceDir });
    if (asJson) {
      emitJson(st);
    } else {
      console.log(`[moyu ball] Status: ${st.running ? `running (PID ${st.pid})` : st.installed ? 'stopped' : 'not installed'}`);
      console.log(`  Binary:     ${st.binaryPath || `not found (expected under ${st.expectedDir})`}`);
      console.log(`  Hub URL:    ${st.hubUrl} (${st.hubSource})`);
      console.log(`  Shortcut:   ${st.shortcut}`);
      console.log(`  Auto-start: ${st.autoStart ? 'enabled' : 'disabled'} (${st.autoStartPath})`);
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
    error: `Unknown \`moyu ball\` subcommand "${sub}". Expected: status, start, stop, enable, disable, build.`,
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

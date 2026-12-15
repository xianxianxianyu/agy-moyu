#!/usr/bin/env node
/**
 * Safe auto-update kernel, OS periodic updater daemon & zero-latency CLI background hook (`moyu update`).
 *
 * Subcommands:
 *   moyu update [--check] [--force] [--background] [--no-restart] [--no-ball] [--json]
 *   moyu update auto enable [--interval 1h|6h|24h|<seconds>] [--service-dir <dir>] [--dry-run] [--json]
 *   moyu update auto disable [--service-dir <dir>] [--dry-run] [--json]
 *   moyu update auto config [--enabled true|false] [--interval 1h|6h|24h|<seconds>] [--json]
 *   moyu update auto status [--service-dir <dir>] [--json]
 *   moyu update auto logs [--lines 50]
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveConfigFilePath } from './remote-forward.mjs';
import {
  buildRichPath,
  escapeXml,
  expandHome,
  getGuiDomain,
  inspectServiceStatus,
  isExternalVolumePath,
  parseLaunchctlPid,
  parseSystemctlShow,
  resolveStableNodePath,
  restartServiceDaemon,
  RUNTIME_META_FILE,
} from './service-cli.mjs';

export const UPDATER_LAUNCHD_LABEL = 'com.moyu.updater';
export const UPDATER_SYSTEMD_SERVICE = 'moyu-updater.service';
export const UPDATER_SYSTEMD_TIMER = 'moyu-updater.timer';

export const DEFAULT_AUTO_UPDATE_CONFIG = Object.freeze({
  enabled: true,
  intervalSec: 3600,
});
export const MIN_INTERVAL_SEC = 300;
export const MAX_INTERVAL_SEC = 604800;
export const LOCK_STALE_MS = 15 * 60 * 1000;
export const BACKGROUND_SKIP_COMMANDS = new Set([
  'update',
  'check',
  'release',
  'help',
  'capabilities',
  'service',
  'doctor',
  'test',
  'install',
]);

const GIT_FETCH_TIMEOUT_MS = 15_000;
const GIT_PULL_TIMEOUT_MS = 30_000;
const SMOKE_TEST_TIMEOUT_MS = 10_000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

function emitJson(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

function emitErrorHint(error, fix) {
  emitJson({ ok: false, error, fix });
}

function getEffectiveHomeDir(env = process.env, explicitHomeDir = '') {
  if (explicitHomeDir) return path.resolve(explicitHomeDir);
  const envHome = String(env?.HOME || '').trim();
  return envHome ? path.resolve(envHome) : os.homedir();
}

export function resolveMoyuHome(env = process.env, explicitHomeDir = '') {
  const homeDir = getEffectiveHomeDir(env, explicitHomeDir);
  const raw = String(env?.MOYU_HOME || '').trim();
  if (raw) {
    return path.resolve(expandHome(raw, homeDir));
  }
  return path.join(homeDir, '.moyu');
}

export function resolveUpdaterPaths(env = process.env, explicitHomeDir = '') {
  const homeDir = getEffectiveHomeDir(env, explicitHomeDir);
  const moyuHome = resolveMoyuHome(env, homeDir);
  const configPath = resolveConfigFilePath(
    explicitHomeDir && !env?.HOME ? { ...env, HOME: homeDir } : env
  );
  return {
    homeDir,
    moyuHome,
    configPath,
    lockPath: path.join(moyuHome, 'update.lock'),
    statePath: path.join(moyuHome, 'update-state.json'),
    logPath: path.join(moyuHome, 'logs', 'updater.log'),
  };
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
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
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

export function readAutoUpdateConfig(env = process.env) {
  const { configPath } = resolveUpdaterPaths(env);
  const cfg = readJsonObjectSafe(configPath) || {};
  const raw = cfg.autoUpdate && typeof cfg.autoUpdate === 'object' ? cfg.autoUpdate : {};
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_AUTO_UPDATE_CONFIG.enabled;
  const parsedSec = Number(raw.intervalSec);
  const intervalSec =
    Number.isInteger(parsedSec) && parsedSec >= MIN_INTERVAL_SEC && parsedSec <= MAX_INTERVAL_SEC
      ? parsedSec
      : DEFAULT_AUTO_UPDATE_CONFIG.intervalSec;
  return { enabled, intervalSec };
}

export function updateAutoUpdateConfig(patch = {}, { env = process.env } = {}) {
  const { configPath } = resolveUpdaterPaths(env);
  const existing = readJsonObjectSafe(configPath) || {};
  const current = readAutoUpdateConfig(env);

  const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled;
  let nextIntervalSec = current.intervalSec;
  if (patch.intervalSec !== undefined) {
    const num = Number(patch.intervalSec);
    if (!Number.isInteger(num) || num < MIN_INTERVAL_SEC || num > MAX_INTERVAL_SEC) {
      throw new Error(
        `Invalid intervalSec "${patch.intervalSec}". Expected integer seconds between ${MIN_INTERVAL_SEC} and ${MAX_INTERVAL_SEC}.`
      );
    }
    nextIntervalSec = num;
  }

  const nextConfig = {
    ...existing,
    autoUpdate: {
      enabled: nextEnabled,
      intervalSec: nextIntervalSec,
    },
  };
  const mode = typeof nextConfig.token === 'string' && nextConfig.token.length > 0 ? 0o600 : null;
  writeJsonAtomic(configPath, nextConfig, { mode });
  return nextConfig.autoUpdate;
}

export function parseIntervalSeconds(raw) {
  const str = String(raw ?? '').trim().toLowerCase();
  if (!str) {
    return {
      ok: false,
      error: 'Missing --interval value.',
      fix: 'moyu update auto enable --interval 1h',
    };
  }
  const m = str.match(/^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)?$/);
  if (!m) {
    return {
      ok: false,
      error: `Invalid interval "${raw}". Expected e.g. 30m, 1h, 6h, 24h, or seconds (${MIN_INTERVAL_SEC}-${MAX_INTERVAL_SEC}).`,
      fix: 'moyu update auto enable --interval 1h',
    };
  }
  const num = Number(m[1]);
  const unit = m[2] || 's';
  let mult = 1;
  if (unit.startsWith('m')) mult = 60;
  else if (unit.startsWith('h')) mult = 3600;
  else if (unit.startsWith('d')) mult = 86400;
  const intervalSec = num * mult;
  if (!Number.isInteger(intervalSec) || intervalSec < MIN_INTERVAL_SEC || intervalSec > MAX_INTERVAL_SEC) {
    return {
      ok: false,
      error: `Interval ${intervalSec}s is out of range. Allowed range: ${MIN_INTERVAL_SEC}s (5m) to ${MAX_INTERVAL_SEC}s (7d).`,
      fix: 'moyu update auto enable --interval 1h',
    };
  }
  return { ok: true, intervalSec };
}

function parseBooleanFlag(raw) {
  const str = String(raw ?? '').trim().toLowerCase();
  if (str === 'true' || str === '1' || str === 'yes' || str === 'on') {
    return { ok: true, value: true };
  }
  if (str === 'false' || str === '0' || str === 'no' || str === 'off') {
    return { ok: true, value: false };
  }
  return {
    ok: false,
    error: `Invalid boolean "${raw}" for --enabled. Expected true or false.`,
    fix: 'moyu update auto config --enabled true --interval 1h',
  };
}

export function setAutoUpdateConfig({ enabled, interval, intervalSec } = {}, { env = process.env } = {}) {
  const patch = {};
  if (enabled !== undefined) {
    if (typeof enabled === 'boolean') {
      patch.enabled = enabled;
    } else {
      const parsedBool = parseBooleanFlag(enabled);
      if (!parsedBool.ok) return parsedBool;
      patch.enabled = parsedBool.value;
    }
  }

  if (interval !== undefined) {
    const parsedInt = parseIntervalSeconds(interval);
    if (!parsedInt.ok) return parsedInt;
    patch.intervalSec = parsedInt.intervalSec;
  } else if (intervalSec !== undefined) {
    const num = Number(intervalSec);
    if (!Number.isInteger(num) || num < MIN_INTERVAL_SEC || num > MAX_INTERVAL_SEC) {
      return {
        ok: false,
        error: `Interval ${intervalSec}s is out of range. Allowed range: ${MIN_INTERVAL_SEC}s (5m) to ${MAX_INTERVAL_SEC}s (7d).`,
        fix: 'moyu update auto config --enabled true --interval 1h',
      };
    }
    patch.intervalSec = num;
  }

  const { configPath } = resolveUpdaterPaths(env);
  const result =
    Object.keys(patch).length > 0 ? updateAutoUpdateConfig(patch, { env }) : readAutoUpdateConfig(env);

  return {
    ok: true,
    enabled: result.enabled,
    intervalSec: result.intervalSec,
    configPath,
  };
}

export function readUpdateState(statePath) {
  return readJsonObjectSafe(statePath);
}

export function writeUpdateStateAtomic(statePath, stateObj) {
  writeJsonAtomic(statePath, stateObj);
}

export function appendUpdaterLog(logPath, level, message) {
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    const ts = new Date().toISOString();
    appendFileSync(logPath, `[${ts}] [${String(level || 'INFO').toUpperCase()}] ${message}\n`, 'utf8');
  } catch {
    // Non-fatal in read-only environments
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function inspectExistingLock(lockPath, nowMs = Date.now()) {
  let raw = '';
  let mtimeMs = 0;
  try {
    const st = statSync(lockPath);
    mtimeMs = st.mtimeMs;
    raw = readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { stale: true, holder: null };
    }
    return { stale: false, holder: null };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }

  if (!parsed || typeof parsed !== 'object') {
    const ageMs = nowMs - mtimeMs;
    return { stale: ageMs >= 5000, holder: null };
  }

  const pid = Number(parsed.pid);
  const startedAtMs = Date.parse(parsed.startedAt || '');
  const ageMs = Number.isFinite(startedAtMs) ? nowMs - startedAtMs : nowMs - mtimeMs;
  const expired = ageMs >= LOCK_STALE_MS;
  const dead = Number.isInteger(pid) && pid > 0 ? !isProcessAlive(pid) : true;

  return {
    stale: expired || dead,
    holder: {
      pid: Number.isInteger(pid) ? pid : null,
      startedAt: parsed.startedAt || null,
    },
  };
}

export function acquireUpdateLock(lockPath, { nowMs = Date.now() } = {}) {
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const ownerPid = process.pid;
  const payload = JSON.stringify({ pid: ownerPid, startedAt: new Date(nowMs).toISOString() }) + '\n';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o644);
      try {
        writeSync(fd, payload, 0, 'utf8');
      } finally {
        closeSync(fd);
      }
      return {
        acquired: true,
        release() {
          try {
            const current = readJsonObjectSafe(lockPath);
            if (!current || Number(current.pid) === ownerPid) {
              rmSync(lockPath, { force: true });
            }
          } catch {
            // ignore release errors
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
      const inspection = inspectExistingLock(lockPath, nowMs);
      if (!inspection.stale || attempt === 1) {
        return {
          acquired: false,
          holder: inspection.holder,
        };
      }
      try {
        rmSync(lockPath, { force: true });
      } catch {
        return { acquired: false, holder: inspection.holder };
      }
    }
  }

  return { acquired: false, holder: null };
}

function runGitSync(args, cwd, { timeout = GIT_FETCH_TIMEOUT_MS, env = process.env } = {}) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    env: { ...env, GIT_TERMINAL_PROMPT: '0' },
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
    error: res.error ? res.error.message : null,
  };
}

function buildFixNotGitHint() {
  return 'npm i -g github:xianxianxianyu/agy-moyu';
}

export function readRuntimeMeta(repoRoot = DEFAULT_REPO_ROOT) {
  const metaPath = path.join(path.resolve(repoRoot || DEFAULT_REPO_ROOT), RUNTIME_META_FILE);
  const parsed = readJsonObjectSafe(metaPath);
  if (!parsed) return null;
  return {
    stagedFrom: typeof parsed.stagedFrom === 'string' ? parsed.stagedFrom.trim() : '',
    currentSha: typeof parsed.currentSha === 'string' ? parsed.currentSha.trim() : '',
    branch: typeof parsed.branch === 'string' && parsed.branch.trim() ? parsed.branch.trim() : 'main',
    stagedAt: typeof parsed.stagedAt === 'string' ? parsed.stagedAt.trim() : '',
  };
}

function resolveGithubRepoSlug(repoRoot = DEFAULT_REPO_ROOT) {
  const reg = readJsonObjectSafe(path.join(path.resolve(repoRoot || DEFAULT_REPO_ROOT), 'registry.json'));
  const rawUrl = String(reg?.repository || '').trim();
  const match = rawUrl.match(/github\.com[:/]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i);
  if (match) {
    return { owner: match[1], repo: match[2] };
  }
  return { owner: 'xianxianxianyu', repo: 'agy-moyu' };
}

async function fetchJsonSafe(url, { fetchImpl = globalThis.fetch, timeoutMs = 6000 } = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, status: 0, error: 'fetch is not available' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'agy-moyu-updater',
      },
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function checkGithubCommitStatus({
  owner,
  repo,
  branch = 'main',
  currentSha = '',
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = 6000,
} = {}) {
  const apiBase = String(env?.MOYU_GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
  const headUrl = `${apiBase}/repos/${owner}/${repo}/commits/${encodeURIComponent(branch || 'main')}`;
  const headRes = await fetchJsonSafe(headUrl, { fetchImpl, timeoutMs });
  if (!headRes.ok || !headRes.data?.sha) {
    return {
      ok: false,
      error: headRes.error || `GitHub commits API returned HTTP ${headRes.status || 0}`,
    };
  }

  const remoteFullSha = String(headRes.data.sha).trim();
  const remoteSha = remoteFullSha.slice(0, 7);
  if (!currentSha) {
    return { ok: true, status: 'behind', remoteSha, behind: 1, ahead: 0, commits: [] };
  }

  const curLower = currentSha.toLowerCase();
  const remLower = remoteFullSha.toLowerCase();
  if (remLower.startsWith(curLower) || curLower.startsWith(remoteSha.toLowerCase())) {
    return { ok: true, status: 'up-to-date', remoteSha, behind: 0, ahead: 0, commits: [] };
  }

  const cmpUrl = `${apiBase}/repos/${owner}/${repo}/compare/${encodeURIComponent(currentSha)}...${encodeURIComponent(remoteSha)}`;
  const cmpRes = await fetchJsonSafe(cmpUrl, { fetchImpl, timeoutMs });
  if (cmpRes.status === 404) {
    return { ok: true, status: 'skipped-local-ahead', remoteSha, behind: 0, ahead: 1, commits: [] };
  }
  if (cmpRes.ok && cmpRes.data && typeof cmpRes.data.status === 'string') {
    const cmp = cmpRes.data;
    const commits = Array.isArray(cmp.commits)
      ? cmp.commits
          .slice(-10)
          .reverse()
          .map((c) => ({
            shortSha: String(c.sha || '').slice(0, 7),
            message: String(c.commit?.message || '').split('\n')[0].trim(),
          }))
          .filter((c) => c.shortSha && c.message)
      : [];
    if (cmp.status === 'identical') {
      return { ok: true, status: 'up-to-date', remoteSha, behind: 0, ahead: 0, commits: [] };
    }
    if (cmp.status === 'behind' || cmp.status === 'diverged') {
      return {
        ok: true,
        status: 'skipped-local-ahead',
        remoteSha,
        behind: Number(cmp.ahead_by) || 0,
        ahead: Number(cmp.behind_by) || 1,
        commits: [],
      };
    }
    return {
      ok: true,
      status: 'behind',
      remoteSha,
      behind: Number(cmp.ahead_by) || 1,
      ahead: 0,
      commits,
    };
  }

  return { ok: true, status: 'behind', remoteSha, behind: 1, ahead: 0, commits: [] };
}

function isSavedStateNewerThanRuntime(savedState, runtimeMeta) {
  if (!savedState || !runtimeMeta) return false;
  const stagedMs = Date.parse(runtimeMeta.stagedAt || '');
  if (!Number.isFinite(stagedMs)) return false;
  const checkMs = Date.parse(savedState.lastCheckAt || '');
  const updatedMs = Date.parse(savedState.lastUpdatedAt || '');
  return (
    (Number.isFinite(checkMs) && checkMs >= stagedMs) ||
    (Number.isFinite(updatedMs) && updatedMs >= stagedMs)
  );
}

function buildStateRecord(prevState, fields) {
  return {
    lastCheckAt: fields.lastCheckAt || new Date().toISOString(),
    lastUpdatedAt:
      fields.lastUpdatedAt !== undefined
        ? fields.lastUpdatedAt
        : prevState?.lastUpdatedAt ?? null,
    currentSha: fields.currentSha ?? prevState?.currentSha ?? '',
    remoteSha: fields.remoteSha ?? prevState?.remoteSha ?? '',
    branch: fields.branch ?? prevState?.branch ?? 'main',
    lastStatus: fields.lastStatus,
    lastError: fields.lastError ?? null,
    serviceRestarted: Boolean(fields.serviceRestarted),
  };
}

function runSmokeTest(repoRoot, paths, env) {
  const cliScript = path.join(repoRoot, 'scripts', 'agy-moyu.mjs');
  const smokeConfig = path.join(paths.moyuHome, '.smoke-empty-config.json');
  const res = spawnSync(process.execPath, [cliScript, 'capabilities', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: SMOKE_TEST_TIMEOUT_MS,
    env: {
      ...env,
      MOYU_AUTO_UPDATE: '0',
      MOYU_NO_AUTO_UPDATE: '1',
      MOYU_REMOTE: '',
      MOYU_HUB_TOKEN: '',
      MOYU_CONFIG_FILE: smokeConfig,
    },
  });
  if (res.error) {
    return { ok: false, error: `Smoke test spawn error: ${res.error.message}` };
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim().slice(0, 300);
    return {
      ok: false,
      error: `Smoke test exited with code ${res.status}${detail ? `: ${detail}` : ''}`,
    };
  }
  try {
    const parsed = JSON.parse(String(res.stdout || ''));
    if (!parsed || parsed.ok !== true) {
      return { ok: false, error: 'Smoke test JSON did not return ok === true' };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: `Smoke test emitted invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function syncDesktopBallOnUpdate({
  checkOnly = false,
  force = false,
  noRestart = false,
  env = process.env,
  platform = process.platform,
  repoRoot = DEFAULT_REPO_ROOT,
  fetchImpl = globalThis.fetch,
  logPath = '',
} = {}) {
  if (env?.MOYU_SKIP_BALL_UPDATE === '1') {
    return null;
  }
  if (env?.NODE_TEST_CONTEXT && !String(env?.MOYU_DESKTOP_MANIFEST_URL || '').trim()) {
    return null;
  }
  try {
    const { getBallStatus, updateBall } = await import('./ball-cli.mjs');
    const st = getBallStatus({ env, platform, repoRoot });
    if (!st.installed) {
      return null;
    }
    if (!checkOnly && !force && st.autoUpdate === false) {
      return { ok: true, status: 'skipped-disabled', installed: true };
    }
    const res = await updateBall({
      checkOnly,
      force,
      noRestart,
      env,
      platform,
      repoRoot,
      fetchImpl,
    });
    if (!res.ok) {
      if (logPath) {
        appendUpdaterLog(logPath, 'WARN', `Desktop ball update warning: ${res.error}`);
      }
      return { ok: false, status: 'warning', warning: res.error };
    }
    if (res.status === 'updated' && logPath) {
      appendUpdaterLog(
        logPath,
        'INFO',
        `Desktop ball updated to ${res.version} (${res.shortCommit}), restarted=${res.restarted}`
      );
    }
    return res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (logPath) {
      appendUpdaterLog(logPath, 'WARN', `Desktop ball update check failed: ${msg}`);
    }
    return { ok: false, status: 'warning', warning: msg };
  }
}

function defaultServiceOps({ repoRoot, platform, homeDir, serviceDir }) {
  return {
    async status() {
      return inspectServiceStatus({
        platform,
        homeDir,
        serviceDir,
        checkHealth: false,
      });
    },
    async restart() {
      return restartServiceDaemon({
        repoRoot,
        platform,
        homeDir,
        serviceDir,
        healthTimeoutMs: 5000,
      });
    },
  };
}

export async function runSafeUpdate({
  repoRoot = DEFAULT_REPO_ROOT,
  force = false,
  background = false,
  checkOnly = false,
  noRestart = false,
  noBall = false,
  env = process.env,
  platform = process.platform,
  homeDir = '',
  serviceDir = '',
  targetBranch = '',
  serviceOps = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const paths = resolveUpdaterPaths(env, homeDir);
  const resolvedRepoRoot = path.resolve(repoRoot || DEFAULT_REPO_ROOT);
  const effectiveServiceDir = String(serviceDir || env?.MOYU_SERVICE_DIR || '').trim();
  const prevState = readUpdateState(paths.statePath);
  const config = readAutoUpdateConfig(env);

  // 1. Background cooldown throttle (zero network I/O)
  if (background && !force && prevState?.lastCheckAt) {
    const lastCheckMs = Date.parse(prevState.lastCheckAt);
    if (Number.isFinite(lastCheckMs)) {
      const elapsedMs = Date.now() - lastCheckMs;
      if (elapsedMs >= 0 && elapsedMs < config.intervalSec * 1000) {
        return {
          ok: true,
          status: 'throttled',
          throttled: true,
          intervalSec: config.intervalSec,
          lastCheckAt: prevState.lastCheckAt,
          state: prevState,
        };
      }
    }
  }

  // 2. Single-instance lock
  const lock = acquireUpdateLock(paths.lockPath);
  if (!lock.acquired) {
    appendUpdaterLog(
      paths.logPath,
      'INFO',
      `Skipped update check: lock held by pid=${lock.holder?.pid ?? 'unknown'}`
    );
    return {
      ok: true,
      status: 'locked',
      locked: true,
      holder: lock.holder,
      state: prevState,
    };
  }

  const persist = (fields) => {
    const state = buildStateRecord(prevState, fields);
    writeUpdateStateAtomic(paths.statePath, state);
    return state;
  };

  try {
    const nowIso = new Date().toISOString();

    // 3. Verify git checkout
    const hasGitMarker = existsSync(path.join(resolvedRepoRoot, '.git'));
    const insideWorkTree = hasGitMarker
      ? runGitSync(['rev-parse', '--is-inside-work-tree'], resolvedRepoRoot, { env })
      : { ok: false, stdout: '' };

    if (!hasGitMarker || !insideWorkTree.ok || insideWorkTree.stdout !== 'true') {
      const runtimeMeta = readRuntimeMeta(resolvedRepoRoot);
      if (runtimeMeta) {
        const stateIsNewer = isSavedStateNewerThanRuntime(prevState, runtimeMeta);
        const effectiveSha =
          stateIsNewer && prevState?.currentSha ? prevState.currentSha : runtimeMeta.currentSha;
        const effectiveBranch =
          stateIsNewer && prevState?.branch ? prevState.branch : runtimeMeta.branch || 'main';

        if (checkOnly) {
          const { owner, repo } = resolveGithubRepoSlug(resolvedRepoRoot);
          const gh = await checkGithubCommitStatus({
            owner,
            repo,
            branch: effectiveBranch,
            currentSha: effectiveSha,
            env,
            fetchImpl,
          });
          const desktopUpdate = noBall
            ? null
            : await syncDesktopBallOnUpdate({
                checkOnly: true,
                force,
                noRestart: true,
                env,
                platform,
                repoRoot: resolvedRepoRoot,
                fetchImpl,
                logPath: paths.logPath,
              });
          if (gh.ok) {
            const state = persist({
              lastCheckAt: nowIso,
              currentSha: effectiveSha,
              remoteSha: gh.remoteSha || effectiveSha,
              branch: effectiveBranch,
              lastStatus: gh.status,
              lastError: null,
              serviceRestarted: false,
            });
            appendUpdaterLog(
              paths.logPath,
              'INFO',
              `staged-runtime check (${effectiveBranch}@${effectiveSha}): ${gh.status} (remote=${gh.remoteSha})`
            );
            return {
              ok: true,
              status: gh.status,
              stagedRuntime: true,
              stagedFrom: runtimeMeta.stagedFrom || null,
              branch: effectiveBranch,
              currentSha: effectiveSha,
              remoteSha: gh.remoteSha,
              behind: gh.behind,
              ahead: gh.ahead,
              commits: gh.commits,
              ...(desktopUpdate ? { desktopUpdate } : {}),
              state,
            };
          }

          const fallbackStatus =
            stateIsNewer &&
            prevState?.lastStatus &&
            prevState.lastStatus !== 'skipped-not-git' &&
            prevState.lastStatus !== 'error'
              ? prevState.lastStatus
              : 'ready';
          const fallbackRemote =
            stateIsNewer && prevState?.remoteSha ? prevState.remoteSha : effectiveSha;
          const state = persist({
            lastCheckAt: nowIso,
            currentSha: effectiveSha,
            remoteSha: fallbackRemote,
            branch: effectiveBranch,
            lastStatus: fallbackStatus,
            lastError: null,
            serviceRestarted: false,
          });
          appendUpdaterLog(
            paths.logPath,
            'WARN',
            `staged-runtime GitHub check unavailable (${gh.error}); keeping ${effectiveBranch}@${effectiveSha} (${fallbackStatus})`
          );
          return {
            ok: true,
            status: fallbackStatus,
            stagedRuntime: true,
            stagedFrom: runtimeMeta.stagedFrom || null,
            branch: effectiveBranch,
            currentSha: effectiveSha,
            remoteSha: fallbackRemote,
            warning: gh.error,
            ...(desktopUpdate ? { desktopUpdate } : {}),
            state,
          };
        }

        const fix = 'Run `moyu update` in your terminal to pull & re-stage the Hub service.';
        appendUpdaterLog(
          paths.logPath,
          'INFO',
          `skipped-staged-runtime: ${effectiveBranch}@${effectiveSha} (staged from ${runtimeMeta.stagedFrom || 'repo'})`
        );
        return {
          ok: true,
          status: 'skipped-staged-runtime',
          stagedRuntime: true,
          stagedFrom: runtimeMeta.stagedFrom || null,
          branch: effectiveBranch,
          currentSha: effectiveSha,
          fix,
          state: prevState,
        };
      }

      const fix = buildFixNotGitHint();
      const msg = `Not a git checkout (${resolvedRepoRoot}). Reinstall via: ${fix}`;
      const state = persist({
        lastCheckAt: nowIso,
        currentSha: '',
        remoteSha: '',
        branch: '',
        lastStatus: 'skipped-not-git',
        lastError: msg,
        serviceRestarted: false,
      });
      appendUpdaterLog(paths.logPath, 'WARN', msg);
      return {
        ok: true,
        status: 'skipped-not-git',
        fix,
        state,
      };
    }

    const headRes = runGitSync(['rev-parse', 'HEAD'], resolvedRepoRoot, { env });
    const currentFullSha = headRes.ok ? headRes.stdout : '';
    const currentSha = currentFullSha ? currentFullSha.slice(0, 7) : '';

    // 4. Verify branch is main (or MOYU_UPDATE_BRANCH)
    const expectedBranch = String(targetBranch || env?.MOYU_UPDATE_BRANCH || 'main').trim() || 'main';
    const branchRes = runGitSync(['rev-parse', '--abbrev-ref', 'HEAD'], resolvedRepoRoot, { env });
    const branch = branchRes.ok ? branchRes.stdout : '';

    if (!branch || branch !== expectedBranch) {
      const msg = `Current branch "${branch || 'detached'}" is not "${expectedBranch}"; skipping auto-update.`;
      const state = persist({
        lastCheckAt: nowIso,
        currentSha,
        remoteSha: currentSha,
        branch: branch || 'HEAD',
        lastStatus: 'skipped-non-main',
        lastError: null,
        serviceRestarted: false,
      });
      appendUpdaterLog(paths.logPath, 'INFO', `skipped-non-main: ${msg}`);
      return {
        ok: true,
        status: 'skipped-non-main',
        branch: branch || 'HEAD',
        expectedBranch,
        currentSha,
        state,
      };
    }

    // 5. Verify clean worktree
    const porcelainRes = runGitSync(['status', '--porcelain'], resolvedRepoRoot, { env });
    const dirtyLines = porcelainRes.stdout
      ? porcelainRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0)
      : [];
    if (dirtyLines.length > 0) {
      const state = persist({
        lastCheckAt: nowIso,
        currentSha,
        remoteSha: currentSha,
        branch,
        lastStatus: 'skipped-dirty',
        lastError: null,
        serviceRestarted: false,
      });
      appendUpdaterLog(paths.logPath, 'INFO', `skipped-dirty: ${dirtyLines.length} uncommitted change(s)`);
      return {
        ok: true,
        status: 'skipped-dirty',
        branch,
        currentSha,
        dirtyCount: dirtyLines.length,
        state,
      };
    }

    // 6. Fetch origin/<branch>
    const fetchRes = runGitSync(['fetch', '--quiet', 'origin', expectedBranch], resolvedRepoRoot, {
      timeout: GIT_FETCH_TIMEOUT_MS,
      env,
    });
    if (!fetchRes.ok) {
      const errMsg = fetchRes.stderr || fetchRes.error || `git fetch origin ${expectedBranch} failed`;
      const state = persist({
        lastCheckAt: nowIso,
        currentSha,
        remoteSha: prevState?.remoteSha || currentSha,
        branch,
        lastStatus: 'error',
        lastError: errMsg,
        serviceRestarted: false,
      });
      appendUpdaterLog(paths.logPath, 'ERROR', `fetch failed: ${errMsg}`);
      return {
        ok: false,
        status: 'error',
        branch,
        currentSha,
        error: errMsg,
        state,
      };
    }

    // 7. Compare HEAD vs origin/<branch>
    const remoteRef = `origin/${expectedBranch}`;
    const remoteHeadRes = runGitSync(['rev-parse', remoteRef], resolvedRepoRoot, { env });
    const remoteFullSha = remoteHeadRes.ok ? remoteHeadRes.stdout : '';
    const remoteSha = remoteFullSha ? remoteFullSha.slice(0, 7) : '';

    const countsRes = runGitSync(
      ['rev-list', '--left-right', '--count', `${remoteRef}...HEAD`],
      resolvedRepoRoot,
      { env }
    );
    if (!countsRes.ok || !remoteFullSha) {
      const errMsg = countsRes.stderr || remoteHeadRes.stderr || `Failed to compare HEAD with ${remoteRef}`;
      const state = persist({
        lastCheckAt: nowIso,
        currentSha,
        remoteSha: remoteSha || currentSha,
        branch,
        lastStatus: 'error',
        lastError: errMsg,
        serviceRestarted: false,
      });
      appendUpdaterLog(paths.logPath, 'ERROR', errMsg);
      return { ok: false, status: 'error', branch, currentSha, error: errMsg, state };
    }

    const parts = countsRes.stdout.split(/\s+/);
    const behind = Number(parts[0] || 0);
    const ahead = Number(parts[1] || 0);

    if (ahead > 0) {
      const state = persist({
        lastCheckAt: nowIso,
        currentSha,
        remoteSha,
        branch,
        lastStatus: 'skipped-local-ahead',
        lastError: null,
        serviceRestarted: false,
      });
      appendUpdaterLog(
        paths.logPath,
        'INFO',
        `skipped-local-ahead: local HEAD (${currentSha}) is ahead by ${ahead} commit(s) (behind=${behind})`
      );
      return {
        ok: true,
        status: 'skipped-local-ahead',
        branch,
        currentSha,
        remoteSha,
        ahead,
        behind,
        state,
      };
    }

    if (behind === 0 && ahead === 0) {
      const state = persist({
        lastCheckAt: nowIso,
        currentSha,
        remoteSha,
        branch,
        lastStatus: 'up-to-date',
        lastError: null,
        serviceRestarted: false,
      });
      appendUpdaterLog(paths.logPath, 'INFO', `up-to-date: ${branch}@${currentSha}`);
      const desktopUpdate = noBall
        ? null
        : await syncDesktopBallOnUpdate({
            checkOnly,
            force,
            noRestart,
            env,
            platform,
            repoRoot: resolvedRepoRoot,
            fetchImpl,
            logPath: paths.logPath,
          });
      return {
        ok: true,
        status: 'up-to-date',
        branch,
        currentSha,
        remoteSha,
        ahead: 0,
        behind: 0,
        ...(desktopUpdate ? { desktopUpdate } : {}),
        state,
      };
    }

    // behind > 0 && ahead === 0
    const logOut = runGitSync(
      ['log', '--format=%h %s', `HEAD..${remoteRef}`, '-n', '10'],
      resolvedRepoRoot,
      { env }
    );
    const commits = logOut.ok && logOut.stdout
      ? logOut.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
          const sp = line.indexOf(' ');
          return {
            shortSha: sp > 0 ? line.slice(0, sp) : line,
            message: sp > 0 ? line.slice(sp + 1) : '',
          };
        })
      : [];

    if (checkOnly) {
      const state = persist({
        lastCheckAt: nowIso,
        currentSha,
        remoteSha,
        branch,
        lastStatus: 'behind',
        lastError: null,
        serviceRestarted: false,
      });
      appendUpdaterLog(
        paths.logPath,
        'INFO',
        `behind: ${currentSha} -> ${remoteSha} (${behind} commit(s) behind)`
      );
      const desktopUpdate = noBall
        ? null
        : await syncDesktopBallOnUpdate({
            checkOnly: true,
            force,
            noRestart: true,
            env,
            platform,
            repoRoot: resolvedRepoRoot,
            fetchImpl,
            logPath: paths.logPath,
          });
      return {
        ok: true,
        status: 'behind',
        branch,
        currentSha,
        remoteSha,
        behind,
        ahead: 0,
        commits,
        ...(desktopUpdate ? { desktopUpdate } : {}),
        state,
      };
    }

    // Apply fast-forward update
    const prevFullSha = currentFullSha;
    const prevSha = currentSha;
    const pullRes = runGitSync(['pull', '--ff-only', 'origin', expectedBranch], resolvedRepoRoot, {
      timeout: GIT_PULL_TIMEOUT_MS,
      env,
    });
    if (!pullRes.ok) {
      const errMsg = pullRes.stderr || pullRes.error || `git pull --ff-only origin ${expectedBranch} failed`;
      const state = persist({
        lastCheckAt: nowIso,
        currentSha: prevSha,
        remoteSha,
        branch,
        lastStatus: 'error',
        lastError: errMsg,
        serviceRestarted: false,
      });
      appendUpdaterLog(paths.logPath, 'ERROR', `pull failed: ${errMsg}`);
      return {
        ok: false,
        status: 'error',
        branch,
        currentSha: prevSha,
        remoteSha,
        error: errMsg,
        state,
      };
    }

    const newHeadRes = runGitSync(['rev-parse', 'HEAD'], resolvedRepoRoot, { env });
    const newFullSha = newHeadRes.ok ? newHeadRes.stdout : '';
    const newSha = newFullSha ? newFullSha.slice(0, 7) : remoteSha;

    // Post-update smoke test
    const smoke = runSmokeTest(resolvedRepoRoot, paths, env);
    if (!smoke.ok) {
      runGitSync(['reset', '--hard', prevFullSha], resolvedRepoRoot, { env });
      const errMsg = `Post-update smoke test failed; rolled back ${newSha} -> ${prevSha}: ${smoke.error}`;
      const state = persist({
        lastCheckAt: nowIso,
        currentSha: prevSha,
        remoteSha,
        branch,
        lastStatus: 'rolled-back',
        lastError: errMsg,
        serviceRestarted: false,
      });
      appendUpdaterLog(paths.logPath, 'ERROR', errMsg);
      return {
        ok: false,
        status: 'rolled-back',
        branch,
        previousSha: prevSha,
        failedSha: newSha,
        currentSha: prevSha,
        remoteSha,
        error: errMsg,
        serviceRestarted: false,
        state,
      };
    }

    // Automatic Hub service restart when installed & running
    let serviceRestarted = false;
    if (!noRestart) {
      const ops =
        serviceOps ||
        defaultServiceOps({
          repoRoot: resolvedRepoRoot,
          platform,
          homeDir: paths.homeDir,
          serviceDir: effectiveServiceDir,
        });
      const svcStatus = await ops.status();
      if (svcStatus?.installed && svcStatus?.running) {
        const restartRes = await ops.restart();
        if (!restartRes?.ok || restartRes?.healthy !== true) {
          runGitSync(['reset', '--hard', prevFullSha], resolvedRepoRoot, { env });
          try {
            await ops.restart();
          } catch {
            // best-effort restore of previous healthy Hub process
          }
          const restartErr = restartRes?.error || 'Hub service failed health check after restart';
          const errMsg = `Service restart unhealthy after updating to ${newSha}; rolled back to ${prevSha}: ${restartErr}`;
          const state = persist({
            lastCheckAt: nowIso,
            currentSha: prevSha,
            remoteSha,
            branch,
            lastStatus: 'rolled-back',
            lastError: errMsg,
            serviceRestarted: false,
          });
          appendUpdaterLog(paths.logPath, 'ERROR', errMsg);
          return {
            ok: false,
            status: 'rolled-back',
            branch,
            previousSha: prevSha,
            failedSha: newSha,
            currentSha: prevSha,
            remoteSha,
            error: errMsg,
            serviceRestarted: false,
            state,
          };
        }
        serviceRestarted = true;
      }
    }

    const updatedAt = new Date().toISOString();
    const state = persist({
      lastCheckAt: nowIso,
      lastUpdatedAt: updatedAt,
      currentSha: newSha,
      remoteSha,
      branch,
      lastStatus: 'updated',
      lastError: null,
      serviceRestarted,
    });
    appendUpdaterLog(
      paths.logPath,
      'INFO',
      `updated: ${prevSha} -> ${newSha} (${behind} commit(s), serviceRestarted=${serviceRestarted})`
    );
    const desktopUpdate = noBall
      ? null
      : await syncDesktopBallOnUpdate({
          checkOnly: false,
          force,
          noRestart,
          env,
          platform,
          repoRoot: resolvedRepoRoot,
          fetchImpl,
          logPath: paths.logPath,
        });
    return {
      ok: true,
      status: 'updated',
      branch,
      previousSha: prevSha,
      currentSha: newSha,
      remoteSha,
      behind,
      commits,
      serviceRestarted,
      updatedAt,
      ...(desktopUpdate ? { desktopUpdate } : {}),
      state,
    };
  } finally {
    lock.release();
  }
}

export function getUpdaterServicePaths({
  platform = process.platform,
  homeDir = os.homedir(),
  serviceDir = '',
  moyuHome = '',
} = {}) {
  const resolvedHome = homeDir ? path.resolve(homeDir) : os.homedir();
  const resolvedMoyuHome = moyuHome ? path.resolve(moyuHome) : path.join(resolvedHome, '.moyu');
  const logFile = path.join(resolvedMoyuHome, 'logs', 'updater.log');

  if (platform === 'darwin') {
    const defaultDir = path.join(resolvedHome, 'Library', 'LaunchAgents');
    const dir = serviceDir ? expandHome(serviceDir, resolvedHome) : defaultDir;
    return {
      platform,
      serviceDir: dir,
      isIsolatedDir: Boolean(String(serviceDir || '').trim()) && path.resolve(dir) !== path.resolve(defaultDir),
      serviceName: UPDATER_LAUNCHD_LABEL,
      servicePath: path.join(dir, `${UPDATER_LAUNCHD_LABEL}.plist`),
      timerPath: null,
      logFile,
    };
  }

  const defaultDir = path.join(resolvedHome, '.config', 'systemd', 'user');
  const dir = serviceDir ? expandHome(serviceDir, resolvedHome) : defaultDir;
  return {
    platform,
    serviceDir: dir,
    isIsolatedDir: Boolean(String(serviceDir || '').trim()) && path.resolve(dir) !== path.resolve(defaultDir),
    serviceName: UPDATER_SYSTEMD_SERVICE,
    timerName: UPDATER_SYSTEMD_TIMER,
    servicePath: path.join(dir, UPDATER_SYSTEMD_SERVICE),
    timerPath: path.join(dir, UPDATER_SYSTEMD_TIMER),
    logFile,
  };
}

export function buildUpdaterLaunchAgentPlist({
  nodePath,
  cliPath,
  intervalSec = DEFAULT_AUTO_UPDATE_CONFIG.intervalSec,
  logFile,
  moyuHome,
  envPath = '',
  homeDir = os.homedir(),
} = {}) {
  const resolvedHome = homeDir || os.homedir();
  const resolvedMoyuHome = moyuHome || path.join(resolvedHome, '.moyu');
  const resolvedLog = logFile || path.join(resolvedMoyuHome, 'logs', 'updater.log');
  const richPath = buildRichPath(resolvedHome, envPath, nodePath);
  const programArgs = [nodePath, cliPath, 'update', '--background'];
  const argsXml = programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(UPDATER_LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapeXml(resolvedHome)}</string>
    <key>MOYU_HOME</key>
    <string>${escapeXml(resolvedMoyuHome)}</string>
    <key>PATH</key>
    <string>${escapeXml(richPath)}</string>
  </dict>
  <key>StartInterval</key>
  <integer>${Number(intervalSec) || DEFAULT_AUTO_UPDATE_CONFIG.intervalSec}</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(resolvedLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(resolvedLog)}</string>
</dict>
</plist>
`;
}

function quoteSystemdArg(arg) {
  const str = String(arg);
  if (/^[A-Za-z0-9_./:=,@+-]+$/.test(str)) {
    return str;
  }
  return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

function escapeSystemdEnvValue(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
}

export function buildUpdaterSystemdService({
  nodePath,
  cliPath,
  logFile,
  moyuHome,
  envPath = '',
  homeDir = os.homedir(),
} = {}) {
  const resolvedHome = homeDir || os.homedir();
  const resolvedMoyuHome = moyuHome || path.join(resolvedHome, '.moyu');
  const resolvedLog = logFile || path.join(resolvedMoyuHome, 'logs', 'updater.log');
  const richPath = buildRichPath(resolvedHome, envPath, nodePath);
  const execStart = [nodePath, cliPath, 'update', '--background'].map(quoteSystemdArg).join(' ');

  return `[Unit]
Description=Moyu CLI & Hub Safe Auto-Updater
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=${execStart}
Environment="HOME=${escapeSystemdEnvValue(resolvedHome)}"
Environment="MOYU_HOME=${escapeSystemdEnvValue(resolvedMoyuHome)}"
Environment="PATH=${escapeSystemdEnvValue(richPath)}"
StandardOutput=append:${resolvedLog}
StandardError=append:${resolvedLog}

[Install]
WantedBy=default.target
`;
}

export function buildUpdaterSystemdTimer({
  intervalSec = DEFAULT_AUTO_UPDATE_CONFIG.intervalSec,
} = {}) {
  const sec = Number(intervalSec) || DEFAULT_AUTO_UPDATE_CONFIG.intervalSec;
  return `[Unit]
Description=Periodic timer for Moyu Safe Auto-Updater

[Timer]
OnBootSec=5min
OnUnitActiveSec=${sec}s
Persistent=true
Unit=${UPDATER_SYSTEMD_SERVICE}

[Install]
WantedBy=timers.target
`;
}

export function buildTccWarning(platform = process.platform, repoRoot = DEFAULT_REPO_ROOT) {
  if (platform === 'darwin' && isExternalVolumePath(repoRoot)) {
    return (
      `Repo resides on an external macOS volume (${repoRoot}), so launchd may be blocked from reading it by macOS TCC. ` +
      'CLI background auto-update works seamlessly inside terminal/Orca sessions without TCC restrictions; ' +
      'for native launchd updates, install on internal disk (~/.moyu/repo).'
    );
  }
  return null;
}

export function inspectLocalGitSummary(repoRoot = DEFAULT_REPO_ROOT, env = process.env) {
  const resolvedRepoRoot = path.resolve(repoRoot || DEFAULT_REPO_ROOT);
  if (!existsSync(path.join(resolvedRepoRoot, '.git'))) {
    return {
      isGitRepo: false,
      branch: null,
      currentSha: '',
      isDirty: false,
      dirtyCount: 0,
      ahead: 0,
      behind: 0,
    };
  }

  const branchRes = runGitSync(['rev-parse', '--abbrev-ref', 'HEAD'], resolvedRepoRoot, { timeout: 3000, env });
  const shaRes = runGitSync(['rev-parse', '--short=7', 'HEAD'], resolvedRepoRoot, { timeout: 3000, env });
  const porcelainRes = runGitSync(['status', '--porcelain'], resolvedRepoRoot, { timeout: 3000, env });
  const dirtyLines = porcelainRes.ok && porcelainRes.stdout
    ? porcelainRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0)
    : [];

  const branch = branchRes.ok ? branchRes.stdout : '';
  let ahead = 0;
  let behind = 0;
  if (branch && branch !== 'HEAD') {
    const revRes = runGitSync(
      ['rev-list', '--left-right', '--count', `origin/${branch}...HEAD`],
      resolvedRepoRoot,
      { timeout: 3000, env }
    );
    if (revRes.ok && revRes.stdout) {
      const parts = revRes.stdout.split(/\s+/);
      behind = Number(parts[0] || 0);
      ahead = Number(parts[1] || 0);
    }
  }

  return {
    isGitRepo: Boolean(shaRes.ok && shaRes.stdout),
    branch: branch || null,
    currentSha: shaRes.ok ? shaRes.stdout : '',
    isDirty: dirtyLines.length > 0,
    dirtyCount: dirtyLines.length,
    ahead,
    behind,
  };
}

export function getUpdaterStatus({
  repoRoot = DEFAULT_REPO_ROOT,
  env = process.env,
  platform = process.platform,
  homeDir = '',
  serviceDir = '',
} = {}) {
  const paths = resolveUpdaterPaths(env, homeDir);
  const config = readAutoUpdateConfig(env);
  const savedState = readUpdateState(paths.statePath);
  const repo = inspectLocalGitSummary(repoRoot, env);
  const svcPaths = getUpdaterServicePaths({
    platform,
    homeDir: paths.homeDir,
    serviceDir: serviceDir || env?.MOYU_UPDATER_SERVICE_DIR || '',
    moyuHome: paths.moyuHome,
  });

  const daemonInstalled =
    platform === 'darwin'
      ? existsSync(svcPaths.servicePath)
      : existsSync(svcPaths.servicePath) && existsSync(svcPaths.timerPath);

  let daemonRunning = false;
  if (daemonInstalled && !svcPaths.isIsolatedDir) {
    if (platform === 'darwin') {
      const res = spawnSync('launchctl', ['list', UPDATER_LAUNCHD_LABEL], {
        encoding: 'utf8',
        timeout: 2000,
      });
      if (res.status === 0) {
        const pid = parseLaunchctlPid(res.stdout);
        daemonRunning = pid !== null || res.stdout.includes(UPDATER_LAUNCHD_LABEL);
      }
    } else {
      const res = spawnSync(
        'systemctl',
        ['--user', 'show', UPDATER_SYSTEMD_TIMER, '-p', 'ActiveState', '-p', 'MainPID'],
        { encoding: 'utf8', timeout: 2000 }
      );
      if (res.status === 0) {
        daemonRunning = parseSystemctlShow(res.stdout).running;
      }
    }
  }

  const tccWarning = buildTccWarning(platform, repoRoot);
  const runtimeMeta = !repo.isGitRepo ? readRuntimeMeta(repoRoot) : null;

  if (runtimeMeta) {
    const stateIsNewer = isSavedStateNewerThanRuntime(savedState, runtimeMeta);
    const effectiveSha =
      stateIsNewer && savedState?.currentSha ? savedState.currentSha : runtimeMeta.currentSha;
    const effectiveBranch =
      stateIsNewer && savedState?.branch ? savedState.branch : runtimeMeta.branch || 'main';
    const effectiveRemoteSha =
      stateIsNewer && savedState?.remoteSha ? savedState.remoteSha : effectiveSha;
    const effectiveStatus =
      stateIsNewer && savedState?.lastStatus && savedState.lastStatus !== 'skipped-not-git'
        ? savedState.lastStatus
        : 'ready';
    const effectiveError =
      effectiveStatus === 'ready' && savedState?.lastStatus === 'skipped-not-git'
        ? null
        : savedState?.lastError ?? null;

    return {
      ok: true,
      enabled: config.enabled,
      autoEnabled: config.enabled,
      intervalSec: config.intervalSec,
      platform,
      daemonInstalled,
      daemonRunning,
      servicePath: svcPaths.servicePath,
      ...(svcPaths.timerPath ? { timerPath: svcPaths.timerPath } : {}),
      logFile: paths.logPath,
      configPath: paths.configPath,
      statePath: paths.statePath,
      stagedRuntime: true,
      stagedFrom: runtimeMeta.stagedFrom || null,
      stagedAt: runtimeMeta.stagedAt || null,
      currentSha: effectiveSha,
      remoteSha: effectiveRemoteSha,
      branch: effectiveBranch,
      isGitRepo: false,
      isDirty: false,
      dirtyCount: 0,
      ahead: 0,
      behind: effectiveStatus === 'behind' ? 1 : 0,
      lastCheckAt: savedState?.lastCheckAt || null,
      lastUpdatedAt: savedState?.lastUpdatedAt || null,
      lastStatus: effectiveStatus,
      lastError: effectiveError,
      serviceRestarted: Boolean(savedState?.serviceRestarted),
      ...(tccWarning ? { tccWarning } : {}),
      state: savedState,
      repo: {
        ...repo,
        stagedRuntime: true,
        stagedFrom: runtimeMeta.stagedFrom || null,
        stagedAt: runtimeMeta.stagedAt || null,
        currentSha: effectiveSha,
        branch: effectiveBranch,
      },
    };
  }

  // Derive live status cleanly if repo state contradicts stale state file
  let lastStatus = savedState?.lastStatus || (repo.isGitRepo ? 'ready' : 'skipped-not-git');
  if (!repo.isGitRepo) {
    lastStatus = 'skipped-not-git';
  } else if (repo.isDirty) {
    lastStatus = 'skipped-dirty';
  } else if (repo.branch && repo.branch !== (env?.MOYU_UPDATE_BRANCH || 'main')) {
    lastStatus = 'skipped-non-main';
  } else if (repo.ahead > 0) {
    lastStatus = 'skipped-local-ahead';
  } else if (repo.behind > 0 && lastStatus !== 'rolled-back') {
    lastStatus = 'behind';
  } else if (savedState?.currentSha && repo.currentSha && savedState.currentSha !== repo.currentSha && lastStatus !== 'rolled-back') {
    lastStatus = 'ready';
  }

  return {
    ok: true,
    enabled: config.enabled,
    autoEnabled: config.enabled,
    intervalSec: config.intervalSec,
    platform,
    daemonInstalled,
    daemonRunning,
    servicePath: svcPaths.servicePath,
    ...(svcPaths.timerPath ? { timerPath: svcPaths.timerPath } : {}),
    logFile: paths.logPath,
    configPath: paths.configPath,
    statePath: paths.statePath,
    stagedRuntime: false,
    currentSha: repo.currentSha || savedState?.currentSha || '',
    remoteSha: savedState?.remoteSha || repo.currentSha || '',
    branch: repo.branch || savedState?.branch || 'main',
    isGitRepo: repo.isGitRepo,
    isDirty: repo.isDirty,
    dirtyCount: repo.dirtyCount,
    ahead: repo.ahead,
    behind: repo.behind,
    lastCheckAt: savedState?.lastCheckAt || null,
    lastUpdatedAt: savedState?.lastUpdatedAt || null,
    lastStatus,
    lastError: savedState?.lastError ?? null,
    serviceRestarted: Boolean(savedState?.serviceRestarted),
    ...(tccWarning ? { tccWarning } : {}),
    state: savedState,
    repo,
  };
}

export function getUpdaterSummary({
  repoRoot = DEFAULT_REPO_ROOT,
  env = process.env,
  platform = process.platform,
  homeDir = '',
  serviceDir = '',
} = {}) {
  const st = getUpdaterStatus({ repoRoot, env, platform, homeDir, serviceDir });
  return {
    enabled: st.enabled,
    intervalSec: st.intervalSec,
    currentSha: st.currentSha,
    branch: st.branch,
    lastStatus: st.lastStatus,
    lastCheckAt: st.lastCheckAt,
    lastUpdatedAt: st.lastUpdatedAt,
    daemonInstalled: st.daemonInstalled,
  };
}

export function shouldTriggerBackgroundUpdate(commandName, { env = process.env, nowMs = Date.now() } = {}) {
  if (env?.MOYU_AUTO_UPDATE === '0' || env?.MOYU_NO_AUTO_UPDATE === '1') {
    return { trigger: false, reason: 'env-disabled' };
  }
  if (env?.CI === 'true' || env?.CI === '1') {
    return { trigger: false, reason: 'ci' };
  }
  if (env?.NODE_TEST_CONTEXT) {
    return { trigger: false, reason: 'test-context' };
  }
  const cmd = String(commandName || '').trim().toLowerCase();
  if (!cmd || cmd.startsWith('-') || BACKGROUND_SKIP_COMMANDS.has(cmd)) {
    return { trigger: false, reason: 'skip-command' };
  }

  const config = readAutoUpdateConfig(env);
  if (!config.enabled) {
    return { trigger: false, reason: 'config-disabled' };
  }

  const paths = resolveUpdaterPaths(env);
  const state = readUpdateState(paths.statePath);
  if (state?.lastCheckAt) {
    const lastCheckMs = Date.parse(state.lastCheckAt);
    if (Number.isFinite(lastCheckMs)) {
      const elapsedMs = nowMs - lastCheckMs;
      if (elapsedMs >= 0 && elapsedMs < config.intervalSec * 1000) {
        return { trigger: false, reason: 'cooldown' };
      }
    }
  }

  if (existsSync(paths.lockPath)) {
    const lockInfo = inspectExistingLock(paths.lockPath, nowMs);
    if (!lockInfo.stale) {
      return { trigger: false, reason: 'locked' };
    }
  }

  return { trigger: true, reason: 'eligible' };
}

export function maybeTriggerBackgroundUpdate(commandName, repoRoot = DEFAULT_REPO_ROOT, { env = process.env } = {}) {
  try {
    const decision = shouldTriggerBackgroundUpdate(commandName, { env });
    if (!decision.trigger) return false;
    const entryPath = path.join(repoRoot, 'scripts', 'agy-moyu.mjs');
    if (!existsSync(entryPath)) return false;

    const child = spawn(process.execPath, [entryPath, 'update', '--background'], {
      cwd: repoRoot,
      detached: true,
      stdio: 'ignore',
      env: {
        ...env,
        MOYU_AUTO_UPDATE: '0',
      },
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function resolveEntryCliPath(repoRoot = DEFAULT_REPO_ROOT) {
  const candidate = path.join(repoRoot, 'scripts', 'agy-moyu.mjs');
  try {
    return realpathSync(candidate);
  } catch {
    return candidate;
  }
}

function parseUpdaterFlags(argv) {
  const opts = {
    check: false,
    force: false,
    background: false,
    noRestart: false,
    noBall: false,
    dryRun: false,
    json: false,
    help: false,
    enabled: '',
    hasEnabled: false,
    interval: '',
    hasInterval: false,
    serviceDir: '',
    lines: 50,
  };

  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--check') {
      opts.check = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--background') {
      opts.background = true;
    } else if (arg === '--no-restart') {
      opts.noRestart = true;
    } else if (arg === '--no-ball') {
      opts.noBall = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--enabled') {
      opts.hasEnabled = true;
      if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) {
        opts.enabled = argv[++i];
      }
    } else if (arg.startsWith('--enabled=')) {
      opts.hasEnabled = true;
      opts.enabled = arg.slice('--enabled='.length);
    } else if (arg === '--interval') {
      opts.hasInterval = true;
      if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) {
        opts.interval = argv[++i];
      }
    } else if (arg.startsWith('--interval=')) {
      opts.hasInterval = true;
      opts.interval = arg.slice('--interval='.length);
    } else if (arg === '--service-dir' && argv[i + 1]) {
      opts.serviceDir = argv[++i];
    } else if (arg.startsWith('--service-dir=')) {
      opts.serviceDir = arg.slice('--service-dir='.length);
    } else if (arg === '--lines' && argv[i + 1]) {
      opts.lines = Number(argv[++i]);
    } else if (arg.startsWith('--lines=')) {
      opts.lines = Number(arg.slice('--lines='.length));
    } else if (!arg.startsWith('--')) {
      positional.push(arg);
    }
  }
  return { opts, positional };
}

function printUpdaterHelp() {
  console.log(`moyu update — Safe auto-update kernel & OS periodic daemon

Usage:
  moyu update [--check] [--force] [--no-restart] [--no-ball] [--json]
  moyu update auto enable [--interval 1h|6h|24h|<seconds>] [--service-dir <dir>] [--dry-run] [--json]
  moyu update auto disable [--service-dir <dir>] [--dry-run] [--json]
  moyu update auto config [--enabled true|false] [--interval 1h|6h|24h|<seconds>] [--json]
  moyu update auto status [--service-dir <dir>] [--json]
  moyu update auto logs [--lines 50]`);
}

function cmdAutoEnable(opts, { repoRoot, env, platform, homeDir }) {
  const paths = resolveUpdaterPaths(env, homeDir);
  const effectiveEnv = homeDir && !env?.HOME ? { ...env, HOME: paths.homeDir } : env;
  const currentConfig = readAutoUpdateConfig(effectiveEnv);
  let intervalSec = currentConfig.intervalSec;
  if (opts.hasInterval || opts.interval) {
    const parsed = parseIntervalSeconds(opts.interval);
    if (!parsed.ok) {
      emitErrorHint(parsed.error, parsed.fix);
      return 1;
    }
    intervalSec = parsed.intervalSec;
  }

  const svcPaths = getUpdaterServicePaths({
    platform,
    homeDir: paths.homeDir,
    serviceDir: opts.serviceDir || env?.MOYU_UPDATER_SERVICE_DIR || '',
    moyuHome: paths.moyuHome,
  });
  const nodePath = resolveStableNodePath(process.execPath);
  const cliPath = resolveEntryCliPath(repoRoot);
  const tccWarning = buildTccWarning(platform, repoRoot);

  const content =
    platform === 'darwin'
      ? buildUpdaterLaunchAgentPlist({
          nodePath,
          cliPath,
          intervalSec,
          logFile: svcPaths.logFile,
          moyuHome: paths.moyuHome,
          homeDir: paths.homeDir,
        })
      : buildUpdaterSystemdService({
          nodePath,
          cliPath,
          logFile: svcPaths.logFile,
          moyuHome: paths.moyuHome,
          homeDir: paths.homeDir,
        });
  const timerContent =
    platform === 'darwin' ? null : buildUpdaterSystemdTimer({ intervalSec });

  if (opts.dryRun) {
    const dryPayload = {
      ok: true,
      dryRun: true,
      action: 'enable',
      platform,
      intervalSec,
      servicePath: svcPaths.servicePath,
      ...(svcPaths.timerPath ? { timerPath: svcPaths.timerPath } : {}),
      logFile: svcPaths.logFile,
      content,
      ...(timerContent ? { timerContent } : {}),
      ...(tccWarning ? { tccWarning } : {}),
    };
    if (opts.json) {
      emitJson(dryPayload);
    } else {
      console.log(`[moyu update auto] Dry-run preview (${platform}, every ${intervalSec}s):`);
      console.log(`  Service file: ${svcPaths.servicePath}`);
      if (svcPaths.timerPath) console.log(`  Timer file:   ${svcPaths.timerPath}`);
      if (tccWarning) console.log(`  Warning:      ${tccWarning}`);
    }
    return 0;
  }

  updateAutoUpdateConfig({ enabled: true, intervalSec }, { env: effectiveEnv });
  mkdirSync(svcPaths.serviceDir, { recursive: true });
  mkdirSync(path.dirname(svcPaths.logFile), { recursive: true });
  writeFileSync(svcPaths.servicePath, content, 'utf8');
  if (svcPaths.timerPath && timerContent) {
    writeFileSync(svcPaths.timerPath, timerContent, 'utf8');
  }

  let loaded = false;
  let osLoadSkipped = false;
  let loadWarning = null;

  if (svcPaths.isIsolatedDir) {
    osLoadSkipped = true;
  } else if (platform === 'darwin') {
    const domain = getGuiDomain();
    spawnSync('launchctl', ['bootout', `${domain}/${UPDATER_LAUNCHD_LABEL}`], { encoding: 'utf8' });
    const boot = spawnSync('launchctl', ['bootstrap', domain, svcPaths.servicePath], {
      encoding: 'utf8',
    });
    if (boot.status === 0) {
      loaded = true;
    } else {
      const legacy = spawnSync('launchctl', ['load', '-w', svcPaths.servicePath], {
        encoding: 'utf8',
      });
      if (legacy.status === 0) {
        loaded = true;
      } else {
        loadWarning = (
          boot.stderr ||
          legacy.stderr ||
          boot.error?.message ||
          legacy.error?.message ||
          'launchctl bootstrap/load failed'
        ).trim();
      }
    }
  } else {
    const reload = spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
    const enable = spawnSync('systemctl', ['--user', 'enable', '--now', UPDATER_SYSTEMD_TIMER], {
      encoding: 'utf8',
    });
    if (reload.status === 0 && enable.status === 0) {
      loaded = true;
    } else {
      loadWarning = (
        enable.stderr ||
        reload.stderr ||
        enable.error?.message ||
        reload.error?.message ||
        'systemctl enable failed'
      ).trim();
    }
  }

  const daemonInstalled = Boolean(loaded || osLoadSkipped);
  if (!daemonInstalled) {
    try {
      rmSync(svcPaths.servicePath, { force: true });
      if (svcPaths.timerPath) {
        rmSync(svcPaths.timerPath, { force: true });
      }
    } catch {
      // ignore cleanup errors
    }
  }

  const payload = {
    ok: true,
    action: 'enable',
    enabled: true,
    intervalSec,
    platform,
    daemonInstalled,
    loaded,
    osLoadSkipped,
    servicePath: svcPaths.servicePath,
    ...(svcPaths.timerPath ? { timerPath: svcPaths.timerPath } : {}),
    logFile: svcPaths.logFile,
    ...(tccWarning ? { tccWarning } : {}),
    ...(loadWarning ? { warning: loadWarning } : {}),
  };

  if (opts.json) {
    emitJson(payload);
  } else {
    console.log(`[moyu update auto] Enabled periodic updater (every ${intervalSec}s).`);
    console.log(`  Service: ${svcPaths.servicePath}`);
    if (svcPaths.timerPath) console.log(`  Timer:   ${svcPaths.timerPath}`);
    if (tccWarning) console.log(`  Note:    ${tccWarning}`);
    if (loadWarning) console.error(`  Warning: ${loadWarning}`);
  }
  return 0;
}

function cmdAutoDisable(opts, { env, platform, homeDir }) {
  const paths = resolveUpdaterPaths(env, homeDir);
  const effectiveEnv = homeDir && !env?.HOME ? { ...env, HOME: paths.homeDir } : env;
  const svcPaths = getUpdaterServicePaths({
    platform,
    homeDir: paths.homeDir,
    serviceDir: opts.serviceDir || env?.MOYU_UPDATER_SERVICE_DIR || '',
    moyuHome: paths.moyuHome,
  });

  if (opts.dryRun) {
    const dryPayload = {
      ok: true,
      dryRun: true,
      action: 'disable',
      platform,
      servicePath: svcPaths.servicePath,
      ...(svcPaths.timerPath ? { timerPath: svcPaths.timerPath } : {}),
    };
    if (opts.json) {
      emitJson(dryPayload);
    } else {
      console.log(`[moyu update auto] Dry-run disable would remove ${svcPaths.servicePath}.`);
    }
    return 0;
  }

  let osUnloadSkipped = false;
  if (svcPaths.isIsolatedDir) {
    osUnloadSkipped = true;
  } else if (platform === 'darwin') {
    const domain = getGuiDomain();
    const out = spawnSync('launchctl', ['bootout', `${domain}/${UPDATER_LAUNCHD_LABEL}`], {
      encoding: 'utf8',
    });
    if (out.status !== 0 && existsSync(svcPaths.servicePath)) {
      spawnSync('launchctl', ['unload', '-w', svcPaths.servicePath], { encoding: 'utf8' });
    }
  } else {
    spawnSync('systemctl', ['--user', 'disable', '--now', UPDATER_SYSTEMD_TIMER], {
      encoding: 'utf8',
    });
    spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
  }

  let removed = false;
  if (existsSync(svcPaths.servicePath)) {
    rmSync(svcPaths.servicePath, { force: true });
    removed = true;
  }
  if (svcPaths.timerPath && existsSync(svcPaths.timerPath)) {
    rmSync(svcPaths.timerPath, { force: true });
    removed = true;
  }

  updateAutoUpdateConfig({ enabled: false }, { env: effectiveEnv });

  const payload = {
    ok: true,
    action: 'disable',
    enabled: false,
    platform,
    removed,
    osUnloadSkipped,
    servicePath: svcPaths.servicePath,
    ...(svcPaths.timerPath ? { timerPath: svcPaths.timerPath } : {}),
  };
  if (opts.json) {
    emitJson(payload);
  } else {
    console.log(
      removed
        ? `[moyu update auto] Disabled and removed ${svcPaths.servicePath}.`
        : `[moyu update auto] Disabled auto-update (service file already absent).`
    );
  }
  return 0;
}

function cmdAutoConfig(opts, { env, homeDir }) {
  const paths = resolveUpdaterPaths(env, homeDir);
  const effectiveEnv = homeDir && !env?.HOME ? { ...env, HOME: paths.homeDir } : env;
  const res = setAutoUpdateConfig(
    {
      enabled: opts.hasEnabled ? opts.enabled : undefined,
      interval: opts.hasInterval ? opts.interval : undefined,
    },
    { env: effectiveEnv }
  );
  if (!res.ok) {
    emitErrorHint(res.error, res.fix);
    return 1;
  }
  const payload = {
    ok: true,
    action: 'config',
    enabled: res.enabled,
    intervalSec: res.intervalSec,
    configPath: res.configPath,
  };
  if (opts.json) {
    emitJson(payload);
  } else {
    console.log(
      `[moyu update auto] Config saved: enabled=${res.enabled}, intervalSec=${res.intervalSec} (${res.configPath})`
    );
  }
  return 0;
}

function cmdAutoStatus(opts, { repoRoot, env, platform, homeDir }) {
  const status = getUpdaterStatus({
    repoRoot,
    env,
    platform,
    homeDir,
    serviceDir: opts.serviceDir,
  });

  if (opts.json) {
    emitJson(status);
  } else {
    console.log(`[moyu update auto] Status (${status.platform}):`);
    console.log(`  Auto-check: ${status.enabled ? 'enabled' : 'disabled'} (every ${status.intervalSec}s)`);
    console.log(`  OS daemon:  ${status.daemonInstalled ? (status.daemonRunning ? 'installed & active' : 'installed') : 'not installed'} (${status.servicePath})`);
    console.log(`  Repo:       ${status.branch || '?'}@${status.currentSha || '?'} (lastStatus=${status.lastStatus})`);
    if (status.lastCheckAt) console.log(`  Last check: ${status.lastCheckAt}`);
    if (status.lastUpdatedAt) console.log(`  Updated at: ${status.lastUpdatedAt}`);
    if (status.tccWarning) console.log(`  Warning:    ${status.tccWarning}`);
  }
  return 0;
}

function cmdAutoLogs(opts, { env, homeDir }) {
  const paths = resolveUpdaterPaths(env, homeDir);
  const count = Number.isInteger(opts.lines) && opts.lines > 0 ? opts.lines : 50;
  if (!existsSync(paths.logPath)) {
    if (opts.json) {
      emitJson({ ok: true, logFile: paths.logPath, lines: [] });
    } else {
      console.log(`[moyu update auto] Log file does not exist yet: ${paths.logPath}`);
    }
    return 0;
  }
  const raw = readFileSync(paths.logPath, 'utf8');
  const lines = raw.replace(/\r?\n$/, '').split(/\r?\n/).filter((l) => l.length > 0);
  const tail = lines.slice(-count);
  if (opts.json) {
    emitJson({ ok: true, logFile: paths.logPath, lines: tail });
  } else if (tail.length > 0) {
    console.log(tail.join('\n'));
  }
  return 0;
}

export async function runUpdaterCli(
  argv,
  { repoRoot = DEFAULT_REPO_ROOT, env = process.env, platform = process.platform, homeDir = '' } = {}
) {
  const { opts, positional } = parseUpdaterFlags(argv);
  if (opts.help) {
    printUpdaterHelp();
    return 0;
  }

  if (positional[0] === 'auto') {
    const action = positional[1];
    if (!action || action === 'help') {
      if (!action) {
        emitErrorHint(
          'Missing subcommand for `moyu update auto`. Expected: enable, disable, config, status, logs.',
          'moyu update auto status --json'
        );
        return 1;
      }
      printUpdaterHelp();
      return 0;
    }
    if (action === 'enable') return cmdAutoEnable(opts, { repoRoot, env, platform, homeDir });
    if (action === 'disable') return cmdAutoDisable(opts, { env, platform, homeDir });
    if (action === 'config') return cmdAutoConfig(opts, { env, homeDir });
    if (action === 'status') return cmdAutoStatus(opts, { repoRoot, env, platform, homeDir });
    if (action === 'logs') return cmdAutoLogs(opts, { env, homeDir });

    emitErrorHint(
      `Unknown \`moyu update auto\` subcommand "${action}". Expected: enable, disable, config, status, logs.`,
      'moyu update auto status --json'
    );
    return 1;
  }

  if (positional[0]) {
    emitErrorHint(
      `Unknown \`moyu update\` argument "${positional[0]}".`,
      'moyu update --check --json'
    );
    return 1;
  }

  const res = await runSafeUpdate({
    repoRoot,
    force: opts.force || (opts.check && !opts.background),
    background: opts.background,
    checkOnly: opts.check,
    noRestart: opts.noRestart,
    noBall: opts.noBall,
    env,
    platform,
    homeDir,
    serviceDir: opts.serviceDir,
  });

  if (opts.background) {
    return res.ok ? 0 : 1;
  }

  if (opts.json) {
    emitJson(res);
    return res.ok ? 0 : 1;
  }

  if (res.status === 'up-to-date') {
    console.log(`[moyu update] Already up to date (${res.branch}@${res.currentSha}).`);
  } else if (res.status === 'behind') {
    console.log(
      `[moyu update] Update available on ${res.branch}: ${res.currentSha} -> ${res.remoteSha} (${res.behind} commit(s) behind).`
    );
    for (const c of (res.commits || []).slice(0, 8)) {
      console.log(`  - ${c.shortSha} ${c.message}`);
    }
  } else if (res.status === 'updated') {
    console.log(
      `[moyu update] Updated ${res.previousSha} -> ${res.currentSha}${res.serviceRestarted ? ' (Hub restarted & healthy)' : ''}.`
    );
  } else if (res.status === 'rolled-back') {
    console.error(`[moyu update] Rolled back to ${res.currentSha}: ${res.error}`);
  } else if (res.status === 'skipped-local-ahead') {
    console.log(`[moyu update] Skipped: local branch is ahead by ${res.ahead} commit(s) (${res.currentSha}).`);
  } else if (res.status === 'skipped-dirty') {
    console.log(`[moyu update] Skipped: working tree has ${res.dirtyCount} uncommitted change(s).`);
  } else if (res.status === 'skipped-non-main') {
    console.log(`[moyu update] Skipped: current branch "${res.branch}" is not "${res.expectedBranch}".`);
  } else if (res.status === 'skipped-not-git') {
    console.log(`[moyu update] Skipped: not a git checkout. Reinstall with: ${res.fix}`);
  } else if (res.status === 'locked') {
    console.log(`[moyu update] Another update is already running (pid=${res.holder?.pid ?? '?'}).`);
  } else if (res.status === 'throttled') {
    console.log(`[moyu update] Throttled (last checked at ${res.lastCheckAt}).`);
  } else {
    console.error(`[moyu update] Error: ${res.error}`);
  }

  if (res.desktopUpdate?.status === 'updated') {
    console.log(
      `[moyu ball] Desktop updated to ${res.desktopUpdate.version} (${res.desktopUpdate.shortCommit})${res.desktopUpdate.restarted ? ' (restarted)' : ''}.`
    );
  } else if (res.desktopUpdate?.status === 'update-available') {
    console.log(
      `[moyu ball] Desktop update available: ${res.desktopUpdate.shortCurrentCommit || 'untracked'} -> ${res.desktopUpdate.shortRemoteCommit}`
    );
  } else if (res.desktopUpdate?.status === 'warning' && res.desktopUpdate.warning) {
    console.warn(`[moyu ball] Warning: ${res.desktopUpdate.warning}`);
  }

  return res.ok ? 0 : 1;
}

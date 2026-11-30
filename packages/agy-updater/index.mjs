/**
 * @fileoverview Shared update checker & safe ff-only applier for agy-moyu
 * (Antigravity multi-plugin monorepo) and standalone plugin repos.
 *
 * Capabilities:
 * - Resolves symlinks and walks up to detect monorepo root (`registry.json` + `.git`)
 *   or standalone plugin repo (`.git` + `plugin.json`).
 * - Fast `git ls-remote` check with shared 6-hour cache TTL (never mutates working tree).
 * - GitHub Compare API changelog + `affectedPlugins` detection by changed file prefix.
 * - Safe `git pull --ff-only` ONLY when working tree is clean.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const GIT_QUICK_TIMEOUT_MS = 6000;
const GIT_PULL_TIMEOUT_MS = 20000;
const HTTP_TIMEOUT_MS = 5000;

export function getDefaultSuiteCacheDir() {
  return join(os.homedir(), '.gemini', 'config', 'agy-moyu');
}

export function getUpdateCachePath(cacheDir) {
  return join(cacheDir || getDefaultSuiteCacheDir(), 'update-cache.json');
}

function readUpdateCache(cacheDir) {
  const cachePath = getUpdateCachePath(cacheDir);
  try {
    if (!existsSync(cachePath)) return null;
    return JSON.parse(readFileSync(cachePath, 'utf-8'));
  } catch {
    return null;
  }
}

function writeUpdateCache(payload, cacheDir) {
  const cachePath = getUpdateCachePath(cacheDir);
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
  } catch {
    // Non-fatal in read-only environments
  }
}

export function parseGithubRepo(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return null;
  const match = s.match(/github\.com[:/]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i);
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  return {
    owner,
    repo,
    htmlUrl: `https://github.com/${owner}/${repo}`,
  };
}

export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '0.0.0')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => {
        const num = parseInt(n, 10);
        return Number.isFinite(num) ? num : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

async function runGit(args, cwd, timeout = GIT_QUICK_TIMEOUT_MS) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return String(stdout || '').trim();
}

async function fetchJsonWithTimeout(url, fetchImpl = globalThis.fetch, timeoutMs = HTTP_TIMEOUT_MS) {
  if (typeof fetchImpl !== 'function') return null;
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
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function safeReadJson(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * Resolve whether `targetPath` is inside an agy-moyu suite monorepo
 * (containing `registry.json`) or a standalone plugin directory.
 */
export function resolveRepoContext(targetPath) {
  const resolved = safeRealpath(targetPath || process.cwd());
  let cursor = resolved;
  let suiteRoot = '';
  let gitRoot = '';

  for (let depth = 0; depth < 6; depth++) {
    if (!suiteRoot && existsSync(join(cursor, 'registry.json'))) {
      suiteRoot = cursor;
    }
    if (!gitRoot && existsSync(join(cursor, '.git'))) {
      gitRoot = cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  const isSuite = Boolean(suiteRoot);
  const effectiveRepoRoot = gitRoot || suiteRoot || resolved;
  const registry = suiteRoot ? safeReadJson(join(suiteRoot, 'registry.json')) : null;
  const pluginManifest = safeReadJson(join(resolved, 'plugin.json'));

  let activePluginId = '';
  if (isSuite && Array.isArray(registry?.plugins)) {
    const rel = relative(suiteRoot, resolved).replace(/\\/g, '/');
    const matched = registry.plugins.find((p) => {
      const pRel = String(p.path || '').replace(/\\/g, '/').replace(/\/+$/, '');
      return rel === pRel || rel.startsWith(`${pRel}/`);
    });
    if (matched) activePluginId = matched.id;
  }

  return {
    targetPath: resolved,
    isSuite,
    suiteRoot,
    repoRoot: effectiveRepoRoot,
    hasGitDir: Boolean(gitRoot),
    registry,
    pluginManifest,
    activePluginId,
  };
}

export function detectAffectedPlugins(changedFiles, registry) {
  if (!Array.isArray(changedFiles) || !Array.isArray(registry?.plugins)) return [];
  const affected = new Set();
  for (const file of changedFiles) {
    const norm = String(file || '').replace(/\\/g, '/');
    for (const p of registry.plugins) {
      const prefix = String(p.path || '').replace(/\\/g, '/').replace(/\/+$/, '') + '/';
      if (norm.startsWith(prefix)) {
        affected.add(p.id);
      }
    }
  }
  return Array.from(affected);
}

export async function inspectLocalRepo(targetPath) {
  const ctx = resolveRepoContext(targetPath);
  const manifest = ctx.pluginManifest || {};
  const registry = ctx.registry || {};

  const localVersion = String(
    manifest.version || registry.version || '0.0.0'
  ).trim();
  const fallbackRepoUrl = String(
    (ctx.isSuite ? registry.repository : '') ||
      manifest.repository?.url ||
      manifest.repository ||
      manifest.homepage ||
      ''
  ).trim();

  if (!ctx.hasGitDir) {
    const githubRepo = parseGithubRepo(fallbackRepoUrl);
    return {
      ...ctx,
      isGitRepo: false,
      localVersion,
      suiteVersion: String(registry.version || localVersion).trim(),
      localSha: '',
      localShortSha: '',
      branch: 'main',
      remoteUrl: fallbackRepoUrl,
      githubRepo,
      isDirty: false,
      dirtyFilesCount: 0,
    };
  }

  let localSha = '';
  let branch = 'main';
  let remoteUrl = '';
  let dirtyFilesCount = 0;

  try {
    localSha = await runGit(['rev-parse', 'HEAD'], ctx.repoRoot);
  } catch {
    localSha = '';
  }

  try {
    const rawBranch = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], ctx.repoRoot);
    if (rawBranch && rawBranch !== 'HEAD') branch = rawBranch;
  } catch {
    branch = 'main';
  }

  try {
    remoteUrl = await runGit(['remote', 'get-url', 'origin'], ctx.repoRoot);
  } catch {
    remoteUrl = fallbackRepoUrl;
  }

  try {
    const porcelain = await runGit(['status', '--porcelain'], ctx.repoRoot);
    const lines = porcelain
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => Boolean(l) && !l.endsWith('__pycache__/'));
    dirtyFilesCount = lines.length;
  } catch {
    dirtyFilesCount = 0;
  }

  const githubRepo = parseGithubRepo(remoteUrl) || parseGithubRepo(fallbackRepoUrl);

  return {
    ...ctx,
    isGitRepo: Boolean(localSha),
    localVersion,
    suiteVersion: String(registry.version || localVersion).trim(),
    localSha,
    localShortSha: localSha ? localSha.slice(0, 7) : '',
    branch,
    remoteUrl,
    githubRepo,
    isDirty: dirtyFilesCount > 0,
    dirtyFilesCount,
  };
}

function buildManualCommand(local) {
  if (local.isGitRepo) {
    if (local.isSuite) {
      return `node "${join(local.suiteRoot, 'scripts', 'update.mjs')}"`;
    }
    return `git -C "${local.repoRoot}" pull --ff-only origin ${local.branch || 'main'}`;
  }
  if (local.githubRepo) {
    return `git clone ${local.githubRepo.htmlUrl}.git "${local.repoRoot}"`;
  }
  return '';
}

function isTargetDismissed(dismissedTarget, target) {
  return Boolean(dismissedTarget && target && String(dismissedTarget) === String(target));
}

export async function checkForUpdate({
  targetPath,
  pluginRoot,
  cacheDir,
  userDir,
  force = false,
  intervalMs = DEFAULT_CHECK_INTERVAL_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const effectiveTarget = targetPath || pluginRoot || process.cwd();
  const local = await inspectLocalRepo(effectiveTarget);
  const effectiveCacheDir = cacheDir || userDir || (local.isSuite ? getDefaultSuiteCacheDir() : undefined);

  const effectiveIntervalMs =
    Number.isFinite(Number(intervalMs)) && Number(intervalMs) > 0
      ? Number(intervalMs)
      : DEFAULT_CHECK_INTERVAL_MS;
  const intervalHours = Math.round((effectiveIntervalMs / (60 * 60 * 1000)) * 10) / 10;

  const cached = readUpdateCache(effectiveCacheDir);
  const dismissedTarget = cached?.dismissedTarget || '';
  const nowMs = Date.now();
  const manualCommand = buildManualCommand(local);

  if (!force && cached && cached.checkedAtMs && nowMs - cached.checkedAtMs < effectiveIntervalMs) {
    const sameLocal = local.isGitRepo
      ? cached.localSha === local.localSha && cached.branch === local.branch
      : cached.localVersion === local.localVersion;
    if (sameLocal && cached.status && cached.status !== 'error') {
      const targetId = cached.remoteSha || cached.remoteVersion || '';
      const hasUpdate = Boolean(cached.hasUpdate);
      return {
        ...cached,
        fromCache: true,
        isDirty: local.isDirty,
        dirtyFilesCount: local.dirtyFilesCount,
        canAutoUpdate: local.isGitRepo && hasUpdate && !local.isDirty && cached.status !== 'diverged',
        dismissed: hasUpdate && isTargetDismissed(dismissedTarget, targetId),
        manualCommand,
      };
    }
  }

  const checkedAt = new Date(nowMs).toISOString();
  const nextCheckAt = new Date(nowMs + effectiveIntervalMs).toISOString();
  const basePayload = {
    ok: true,
    isSuite: local.isSuite,
    suiteRoot: local.suiteRoot,
    repoRoot: local.repoRoot,
    activePluginId: local.activePluginId,
    mode: local.isGitRepo ? 'git' : 'version',
    status: 'up-to-date',
    hasUpdate: false,
    dismissed: false,
    fromCache: false,
    checkedAt,
    checkedAtMs: nowMs,
    nextCheckAt,
    intervalHours,
    localVersion: local.localVersion,
    remoteVersion: local.localVersion,
    suiteVersion: local.suiteVersion,
    localSha: local.localSha,
    localShortSha: local.localShortSha,
    remoteSha: local.localSha,
    remoteShortSha: local.localShortSha,
    branch: local.branch,
    aheadBy: 0,
    behindBy: 0,
    isDirty: local.isDirty,
    dirtyFilesCount: local.dirtyFilesCount,
    canAutoUpdate: false,
    commits: [],
    affectedPlugins: [],
    compareUrl: local.githubRepo ? local.githubRepo.htmlUrl : '',
    repoUrl: local.githubRepo ? local.githubRepo.htmlUrl : local.remoteUrl || '',
    manualCommand,
    dismissedTarget,
    error: '',
  };

  if (local.isGitRepo && local.remoteUrl) {
    try {
      let lsOut = '';
      try {
        lsOut = await runGit(['ls-remote', '--heads', 'origin', local.branch], local.repoRoot);
      } catch {
        lsOut = '';
      }
      if (!lsOut) {
        lsOut = await runGit(['ls-remote', 'origin', 'HEAD'], local.repoRoot);
      }
      const remoteSha = (lsOut.split(/\s+/)[0] || '').trim();
      if (!remoteSha || !/^[0-9a-f]{7,40}$/i.test(remoteSha)) {
        throw new Error('无法解析远程仓库最新提交');
      }

      const remoteShortSha = remoteSha.slice(0, 7);
      if (remoteSha === local.localSha) {
        const result = {
          ...basePayload,
          status: 'up-to-date',
          hasUpdate: false,
          remoteSha,
          remoteShortSha,
        };
        writeUpdateCache(result, effectiveCacheDir);
        return result;
      }

      let status = 'update-available';
      let hasUpdate = true;
      let aheadBy = 0;
      let behindBy = 0;
      let commits = [];
      let affectedPlugins = [];
      let compareUrl = local.githubRepo
        ? `${local.githubRepo.htmlUrl}/compare/${local.localShortSha}...${remoteShortSha}`
        : '';

      if (local.githubRepo) {
        const compareApi = `https://api.github.com/repos/${local.githubRepo.owner}/${local.githubRepo.repo}/compare/${local.localSha}...${remoteSha}`;
        const cmp = await fetchJsonWithTimeout(compareApi, fetchImpl);
        if (cmp && typeof cmp === 'object' && typeof cmp.status === 'string') {
          aheadBy = Number(cmp.ahead_by) || 0;
          behindBy = Number(cmp.behind_by) || 0;
          if (cmp.html_url) compareUrl = String(cmp.html_url);
          if (Array.isArray(cmp.commits)) {
            commits = cmp.commits
              .slice(-10)
              .reverse()
              .map((c) => ({
                sha: String(c.sha || ''),
                shortSha: String(c.sha || '').slice(0, 7),
                message: String(c.commit?.message || '').split('\n')[0].trim(),
                author: String(c.author?.login || c.commit?.author?.name || '').trim(),
                date: String(c.commit?.author?.date || ''),
              }))
              .filter((c) => c.shortSha && c.message);
          }
          if (Array.isArray(cmp.files) && local.isSuite) {
            affectedPlugins = detectAffectedPlugins(
              cmp.files.map((f) => f.filename),
              local.registry
            );
          }
          if (cmp.status === 'identical') {
            status = 'up-to-date';
            hasUpdate = false;
          } else if (cmp.status === 'behind') {
            status = 'local-ahead';
            hasUpdate = false;
          } else if (cmp.status === 'diverged') {
            status = 'diverged';
            hasUpdate = aheadBy > 0;
          } else {
            status = 'update-available';
            hasUpdate = aheadBy > 0 || remoteSha !== local.localSha;
          }
        }
      }

      if (hasUpdate && commits.length === 0) {
        try {
          await runGit(['merge-base', '--is-ancestor', remoteSha, local.localSha], local.repoRoot);
          status = 'local-ahead';
          hasUpdate = false;
        } catch {
          // Remote genuinely has commits we don't have locally
        }
      }

      const result = {
        ...basePayload,
        status,
        hasUpdate,
        dismissed: hasUpdate && isTargetDismissed(dismissedTarget, remoteSha),
        remoteSha,
        remoteShortSha,
        aheadBy,
        behindBy,
        canAutoUpdate: hasUpdate && !local.isDirty && status !== 'diverged',
        commits,
        affectedPlugins,
        compareUrl,
      };
      writeUpdateCache(result, effectiveCacheDir);
      return result;
    } catch (err) {
      return {
        ...basePayload,
        ok: false,
        status: 'error',
        error: err?.message || '检查远程更新失败',
      };
    }
  }

  // Non-git fallback: compare remote manifest version
  if (local.githubRepo) {
    try {
      const manifestRel = local.isSuite ? 'registry.json' : 'plugin.json';
      const rawUrl = `https://raw.githubusercontent.com/${local.githubRepo.owner}/${local.githubRepo.repo}/${local.branch || 'main'}/${manifestRel}`;
      const remoteManifest = await fetchJsonWithTimeout(rawUrl, fetchImpl);
      if (!remoteManifest || !remoteManifest.version) {
        throw new Error(`无法读取远程 ${manifestRel} 版本信息`);
      }
      const remoteVersion = String(remoteManifest.version).trim();
      const baseVer = local.isSuite ? local.suiteVersion : local.localVersion;
      const hasUpdate = compareSemver(remoteVersion, baseVer) > 0;
      const result = {
        ...basePayload,
        status: hasUpdate ? 'update-available' : 'up-to-date',
        hasUpdate,
        dismissed: hasUpdate && isTargetDismissed(dismissedTarget, remoteVersion),
        remoteVersion,
        canAutoUpdate: false,
      };
      writeUpdateCache(result, effectiveCacheDir);
      return result;
    } catch (err) {
      return {
        ...basePayload,
        ok: false,
        status: 'error',
        error: err?.message || '检查远程版本失败',
      };
    }
  }

  return {
    ...basePayload,
    ok: false,
    status: 'error',
    error: '未找到可用的远程仓库配置',
  };
}

export function dismissUpdate({ target = '', cacheDir, userDir } = {}) {
  const effectiveCacheDir = cacheDir || userDir || getDefaultSuiteCacheDir();
  const cleanTarget = String(target || '').trim();
  const cached = readUpdateCache(effectiveCacheDir) || {};
  const next = {
    ...cached,
    dismissedTarget: cleanTarget,
    dismissed: Boolean(cleanTarget),
  };
  writeUpdateCache(next, effectiveCacheDir);
  return { ok: true, dismissedTarget: cleanTarget };
}

export async function applyUpdate({
  targetPath,
  pluginRoot,
  cacheDir,
  userDir,
} = {}) {
  const effectiveTarget = targetPath || pluginRoot || process.cwd();
  const local = await inspectLocalRepo(effectiveTarget);
  const effectiveCacheDir = cacheDir || userDir || (local.isSuite ? getDefaultSuiteCacheDir() : undefined);

  if (!local.isGitRepo) {
    throw new Error('当前目录不是 Git 仓库，请手动重新安装最新插件');
  }
  if (local.isDirty) {
    throw new Error(
      `仓库存在 ${local.dirtyFilesCount} 处未提交改动，为避免覆盖本地修改已中止更新，请先手动处理`
    );
  }

  const beforeSha = local.localSha;
  const branch = local.branch || 'main';
  await runGit(['pull', '--ff-only', 'origin', branch], local.repoRoot, GIT_PULL_TIMEOUT_MS);

  const afterLocal = await inspectLocalRepo(effectiveTarget);
  const afterSha = afterLocal.localSha;
  let changedFiles = [];
  if (beforeSha && afterSha && beforeSha !== afterSha) {
    try {
      const diffOut = await runGit(['diff', '--name-only', beforeSha, afterSha], local.repoRoot);
      changedFiles = diffOut
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    } catch {
      changedFiles = [];
    }
  }

  const affectedPlugins = afterLocal.isSuite
    ? detectAffectedPlugins(changedFiles, afterLocal.registry)
    : [];

  const requiresRestart = changedFiles.some(
    (f) =>
      f.endsWith('sidecars/studio/main.mjs') ||
      f.endsWith('sidecars/studio/sidecar.json') ||
      f.endsWith('sidecars/canvas/main.mjs') ||
      f.endsWith('sidecars/canvas/sidecar.json') ||
      f.endsWith('dist/server.mjs') ||
      f.endsWith('mcp_config.json')
  );
  const requiresReload =
    requiresRestart ||
    changedFiles.some(
      (f) =>
        f.includes('sidecars/studio/frontend/') ||
        f.includes('sidecars/studio/shared/') ||
        f.includes('sidecars/canvas/frontend/') ||
        f.endsWith('dist/app.html')
    );

  const nowMs = Date.now();
  const nextCache = {
    ok: true,
    isSuite: afterLocal.isSuite,
    suiteRoot: afterLocal.suiteRoot,
    repoRoot: afterLocal.repoRoot,
    activePluginId: afterLocal.activePluginId,
    mode: 'git',
    status: 'up-to-date',
    hasUpdate: false,
    dismissed: false,
    fromCache: false,
    checkedAt: new Date(nowMs).toISOString(),
    checkedAtMs: nowMs,
    nextCheckAt: new Date(nowMs + DEFAULT_CHECK_INTERVAL_MS).toISOString(),
    intervalHours: 6,
    localVersion: afterLocal.localVersion,
    remoteVersion: afterLocal.localVersion,
    suiteVersion: afterLocal.suiteVersion,
    localSha: afterSha,
    localShortSha: afterLocal.localShortSha,
    remoteSha: afterSha,
    remoteShortSha: afterLocal.localShortSha,
    branch: afterLocal.branch,
    aheadBy: 0,
    behindBy: 0,
    isDirty: afterLocal.isDirty,
    dirtyFilesCount: afterLocal.dirtyFilesCount,
    canAutoUpdate: false,
    commits: [],
    affectedPlugins: [],
    compareUrl: afterLocal.githubRepo ? afterLocal.githubRepo.htmlUrl : '',
    repoUrl: afterLocal.githubRepo ? afterLocal.githubRepo.htmlUrl : afterLocal.remoteUrl || '',
    manualCommand: buildManualCommand(afterLocal),
    dismissedTarget: '',
    error: '',
  };
  writeUpdateCache(nextCache, effectiveCacheDir);

  return {
    ok: true,
    isSuite: afterLocal.isSuite,
    updated: beforeSha !== afterSha,
    beforeSha,
    beforeShortSha: beforeSha ? beforeSha.slice(0, 7) : '',
    afterSha,
    afterShortSha: afterSha ? afterSha.slice(0, 7) : '',
    changedFiles,
    affectedPlugins,
    requiresRestart,
    requiresReload,
    updateInfo: nextCache,
  };
}

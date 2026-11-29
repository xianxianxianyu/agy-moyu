import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  deriveHasRedDot,
  deriveSessionVisualState,
  matchSessionToWorktree,
  normalizePath,
  summarizeTreeCounts,
} from '../shared/domain.mjs';
import { DEFAULT_ROOT_SCAN_DIRS, scanProjectsAndWorktrees } from './workspace-maintainer.mjs';

export function resolveDataDir(overrideDir) {
  if (typeof overrideDir === 'string' && overrideDir.trim()) {
    return overrideDir.trim();
  }
  return process.env.PLUGIN_DATA || join(homedir(), '.gemini/config/plugin-data/focus');
}

export function sanitizeIdForFilename(id) {
  const cleaned = String(id || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid conversationId: ${String(id)}`);
  }
  return cleaned;
}

export function writeJsonAtomic(filePath, payload) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readJsonDirectory(dirPath) {
  const map = new Map();
  if (!existsSync(dirPath)) {
    return map;
  }
  let entries = [];
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      continue;
    }
    const parsed = readJsonSafe(join(dirPath, entry.name));
    if (!parsed) {
      continue;
    }
    const id = typeof parsed.conversationId === 'string' && parsed.conversationId.trim()
      ? parsed.conversationId.trim()
      : entry.name.slice(0, -'.json'.length);
    map.set(id, parsed);
  }
  return map;
}

function canonicalizeIfExists(rawPath) {
  const norm = normalizePath(rawPath);
  if (!norm) {
    return '';
  }
  if (!existsSync(norm)) {
    return norm;
  }
  try {
    return normalizePath(realpathSync(norm));
  } catch {
    return norm;
  }
}

export function readConfig(dataDir) {
  const resolved = resolveDataDir(dataDir);
  const configPath = join(resolved, 'config.json');
  const raw = existsSync(configPath) ? readJsonSafe(configPath) : null;
  const rootScanDirs = Array.isArray(raw?.rootScanDirs)
    ? raw.rootScanDirs.map((d) => String(d || '').trim()).filter(Boolean)
    : [...DEFAULT_ROOT_SCAN_DIRS];
  const extraProjectPaths = Array.isArray(raw?.extraProjectPaths)
    ? raw.extraProjectPaths.map((d) => String(d || '').trim()).filter(Boolean)
    : [];
  return { rootScanDirs, extraProjectPaths };
}

export function writeConfig(dataDir, { rootScanDirs, extraProjectPaths } = {}) {
  const resolved = resolveDataDir(dataDir);
  const prev = readConfig(resolved);
  const nextRoots = Array.isArray(rootScanDirs)
    ? rootScanDirs.map((d) => String(d || '').trim()).filter(Boolean)
    : prev.rootScanDirs;
  const nextExtra = Array.isArray(extraProjectPaths)
    ? extraProjectPaths.map((d) => String(d || '').trim()).filter(Boolean)
    : prev.extraProjectPaths;

  const next = {
    rootScanDirs: nextRoots,
    extraProjectPaths: nextExtra,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(join(resolved, 'config.json'), next);
  return next;
}

export function readSessionSnapshots(dataDir) {
  const resolved = resolveDataDir(dataDir);
  return readJsonDirectory(join(resolved, 'sessions'));
}

export function readReadCursors(dataDir) {
  const resolved = resolveDataDir(dataDir);
  return readJsonDirectory(join(resolved, 'read-cursors'));
}

export function markSessionRead(dataDir, conversationId, readAt = new Date().toISOString()) {
  const id = typeof conversationId === 'string' ? conversationId.trim() : '';
  const safeId = sanitizeIdForFilename(id);
  const resolved = resolveDataDir(dataDir);
  const cursor = {
    conversationId: id,
    lastReadAt: readAt,
  };
  writeJsonAtomic(join(resolved, 'read-cursors', `${safeId}.json`), cursor);
  return cursor;
}

export async function fetchLiveConversations({
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS,
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN,
  timeoutMs = 1500,
  pageSize = 100,
} = {}) {
  const addr = typeof lsAddress === 'string' ? lsAddress.trim() : '';
  if (!addr) {
    return [];
  }
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
  };
  if (typeof csrfToken === 'string' && csrfToken.trim()) {
    headers['x-antigravity-csrf-token'] = csrfToken.trim();
  }

  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/ListConversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ pageSize, includeArchived: false }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return [];
    }
    const json = await res.json();
    return Array.isArray(json?.conversations) ? json.conversations : [];
  } catch {
    return [];
  }
}

function latestTimestamp(...values) {
  let bestStr = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) {
      continue;
    }
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestStr = value;
    }
  }
  return bestStr;
}

function resolveMergedRunState(live, snap) {
  const liveRun = live?.state?.runState;
  if (liveRun === 'RUN_STATE_RUNNING' || liveRun === 'RUN_STATE_CANCELLING') {
    return 'running';
  }
  if (snap?.runState === 'running') {
    if (liveRun === 'RUN_STATE_IDLE') {
      const snapMs = Date.parse(snap.updatedAt || '');
      const liveMs = Date.parse(live?.state?.updateTime || '');
      if (Number.isFinite(liveMs) && (!Number.isFinite(snapMs) || liveMs > snapMs)) {
        return 'idle';
      }
    }
    return 'running';
  }
  if (snap?.runState) {
    return snap.runState;
  }
  if (liveRun === 'RUN_STATE_IDLE') {
    return 'idle';
  }
  return 'idle';
}

const STATE_SORT_RANK = Object.freeze({
  wait: 0,
  running: 1,
  active: 2,
  idle: 3,
});

function sortSessions(sessions) {
  sessions.sort((a, b) => {
    const rankDiff = (STATE_SORT_RANK[a.visualState] ?? 9) - (STATE_SORT_RANK[b.visualState] ?? 9);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    const aMs = Date.parse(a.updatedAt || '') || 0;
    const bMs = Date.parse(b.updatedAt || '') || 0;
    return bMs - aMs;
  });
}

export function buildWorkspaceTree({
  dataDir,
  focusedSessionId = null,
  liveConversations = [],
  projects: injectedProjects,
} = {}) {
  const resolved = resolveDataDir(dataDir);
  const config = readConfig(resolved);
  const projects = (
    Array.isArray(injectedProjects)
      ? injectedProjects
      : scanProjectsAndWorktrees({
          rootScanDirs: config.rootScanDirs,
          extraProjectPaths: config.extraProjectPaths,
        })
  ).map((project) => ({
    ...project,
    worktrees: (project.worktrees || []).map((wt) => ({
      ...wt,
      sessions: [],
    })),
  }));

  const snapshots = readSessionSnapshots(resolved);
  const cursors = readReadCursors(resolved);

  const liveById = new Map();
  for (const conv of Array.isArray(liveConversations) ? liveConversations : []) {
    if (conv && typeof conv.id === 'string' && conv.id.trim()) {
      liveById.set(conv.id.trim(), conv);
    }
  }

  const allIds = new Set([...liveById.keys(), ...snapshots.keys()]);
  const worktreeLookup = new Map();
  for (const project of projects) {
    for (const wt of project.worktrees) {
      worktreeLookup.set(`${project.id}::${wt.id}`, wt);
    }
  }

  const ungroupedSessions = [];
  for (const id of allIds) {
    const live = liveById.get(id) || null;
    const snap = snapshots.get(id) || null;
    const cursor = cursors.get(id) || null;

    const rawCwd = snap?.cwd || live?.cwd || '';
    const rawWorkspaces = Array.isArray(snap?.workspacePaths) && snap.workspacePaths.length > 0
      ? snap.workspacePaths
      : Array.isArray(live?.workspacePaths)
        ? live.workspacePaths
        : [];

    const title =
      live?.annotations?.title ||
      snap?.title ||
      live?.state?.summary ||
      snap?.lastUserInput ||
      id.slice(0, 12);

    const session = {
      id,
      title: String(title).trim() || id,
      summary: live?.state?.summary || '',
      runState: resolveMergedRunState(live, snap),
      cwd: canonicalizeIfExists(rawCwd),
      workspacePaths: rawWorkspaces.map((p) => canonicalizeIfExists(p)).filter(Boolean),
      lastStartedAt: snap?.lastStartedAt || null,
      lastNotifyAt: snap?.lastNotifyAt || null,
      lastReadAt: cursor?.lastReadAt || null,
      terminationReason: snap?.terminationReason || '',
      lastUserInput: snap?.lastUserInput || '',
      modelName: snap?.modelName || '',
      updatedAt: latestTimestamp(
        snap?.updatedAt,
        live?.state?.updateTime,
        snap?.lastNotifyAt,
        snap?.lastStartedAt
      ),
      projectId: live?.metadata?.projectId || null,
      pinned: Boolean(live?.annotations?.pinned),
      starred: Boolean(live?.annotations?.starred),
    };

    session.hasRedDot = deriveHasRedDot(session, focusedSessionId);
    session.visualState = deriveSessionVisualState(session, focusedSessionId);

    const match = matchSessionToWorktree(session, projects);
    if (match) {
      const targetWt = worktreeLookup.get(`${match.projectId}::${match.worktreeId}`);
      if (targetWt) {
        session.boundProjectId = match.projectId;
        session.boundWorktreeId = match.worktreeId;
        targetWt.sessions.push(session);
        continue;
      }
    }
    ungroupedSessions.push(session);
  }

  for (const project of projects) {
    for (const wt of project.worktrees) {
      sortSessions(wt.sessions);
    }
  }
  sortSessions(ungroupedSessions);

  const counts = summarizeTreeCounts(projects, focusedSessionId, ungroupedSessions);

  return {
    rootScanDirs: config.rootScanDirs,
    focusedSessionId: focusedSessionId || null,
    lastSyncedAt: new Date().toISOString(),
    counts,
    projects,
    ungroupedSessions,
  };
}

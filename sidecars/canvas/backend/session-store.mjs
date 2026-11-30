import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  deriveHasRedDot,
  deriveSessionVisualState,
  matchSessionToWorktree,
  normalizePath,
  summarizeTreeCounts,
} from '../shared/domain.mjs';
import {
  DEFAULT_SCAN_INTERVAL_MS,
  expandHomePath,
  getDefaultProjectRoot,
  scanRegisteredProjects,
  validateExistingProjectDir,
} from './workspace-maintainer.mjs';

export function resolveDataDir(overrideDir) {
  if (typeof overrideDir === 'string' && overrideDir.trim()) {
    return overrideDir.trim();
  }
  if (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.trim()) {
    return process.env.PLUGIN_DATA.trim();
  }
  const antigravityDir = join(homedir(), '.gemini/antigravity');
  const antigravityPluginData = join(antigravityDir, 'plugin_data/focus');
  if (existsSync(antigravityPluginData) || existsSync(antigravityDir)) {
    return antigravityPluginData;
  }
  return join(homedir(), '.gemini/config/plugin-data/focus');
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
    const id =
      typeof parsed.conversationId === 'string' && parsed.conversationId.trim()
        ? parsed.conversationId.trim()
        : entry.name.slice(0, -'.json'.length);
    map.set(id, parsed);
  }
  return map;
}

function canonicalizeIfExists(rawPath) {
  const expanded = expandHomePath(rawPath);
  const norm = normalizePath(expanded);
  if (!norm) {
    return '';
  }
  const abs = norm.startsWith('/') ? norm : resolve(norm);
  if (!existsSync(abs)) {
    return norm;
  }
  try {
    return normalizePath(realpathSync(abs));
  } catch {
    return normalizePath(abs);
  }
}

function normalizeProjectList(items) {
  const seen = new Set();
  const result = [];
  for (const raw of Array.isArray(items) ? items : []) {
    if (typeof raw !== 'string' || !raw.trim()) {
      continue;
    }
    const canon = canonicalizeIfExists(raw);
    if (!canon || seen.has(canon)) {
      continue;
    }
    seen.add(canon);
    result.push(canon);
  }
  return result;
}

export function readConfig(dataDir) {
  const resolved = resolveDataDir(dataDir);
  const configPath = join(resolved, 'config.json');
  const raw = existsSync(configPath) ? readJsonSafe(configPath) : null;

  const combinedProjects = [
    ...(Array.isArray(raw?.projects) ? raw.projects : []),
    ...(Array.isArray(raw?.extraProjectPaths) ? raw.extraProjectPaths : []),
  ];
  const projects = normalizeProjectList(combinedProjects);

  const defaultProjectRoot =
    typeof raw?.defaultProjectRoot === 'string' && raw.defaultProjectRoot.trim()
      ? canonicalizeIfExists(raw.defaultProjectRoot)
      : getDefaultProjectRoot();

  const scanIntervalMs =
    Number.isFinite(raw?.scanIntervalMs) && raw.scanIntervalMs >= 1000
      ? Math.round(raw.scanIntervalMs)
      : DEFAULT_SCAN_INTERVAL_MS;

  return {
    projects,
    defaultProjectRoot,
    scanIntervalMs,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

export function writeConfig(dataDir, { projects, defaultProjectRoot, scanIntervalMs } = {}) {
  const resolved = resolveDataDir(dataDir);
  const prev = readConfig(resolved);

  const nextProjects = Array.isArray(projects) ? normalizeProjectList(projects) : prev.projects;
  const nextRoot =
    typeof defaultProjectRoot === 'string' && defaultProjectRoot.trim()
      ? canonicalizeIfExists(defaultProjectRoot)
      : prev.defaultProjectRoot;
  const nextInterval =
    Number.isFinite(scanIntervalMs) && scanIntervalMs >= 1000
      ? Math.round(scanIntervalMs)
      : prev.scanIntervalMs;

  const next = {
    projects: nextProjects,
    defaultProjectRoot: nextRoot,
    scanIntervalMs: nextInterval,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(join(resolved, 'config.json'), next);
  return next;
}

export function addRegisteredProject(dataDir, rawPath) {
  const projectPath = validateExistingProjectDir(rawPath);
  const resolved = resolveDataDir(dataDir);
  const prev = readConfig(resolved);
  const alreadyExists = prev.projects.includes(projectPath);
  const nextProjects = alreadyExists ? prev.projects : [...prev.projects, projectPath];
  const config = writeConfig(resolved, { projects: nextProjects });
  return {
    projectPath,
    added: !alreadyExists,
    config,
  };
}

export function removeRegisteredProject(dataDir, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('projectPath is required');
  }
  const resolved = resolveDataDir(dataDir);
  const prev = readConfig(resolved);
  const normalizedRaw = normalizePath(expandHomePath(rawPath));
  const canonicalTarget = canonicalizeIfExists(rawPath);

  const nextProjects = prev.projects.filter(
    (entry) => entry !== canonicalTarget && entry !== normalizedRaw
  );
  const removed = nextProjects.length !== prev.projects.length;
  const config = writeConfig(resolved, { projects: nextProjects });
  return {
    projectPath: canonicalTarget || normalizedRaw,
    removed,
    config,
  };
}

export function createWorkspaceCache({ dataDir, scanIntervalMs = DEFAULT_SCAN_INTERVAL_MS } = {}) {
  const resolved = resolveDataDir(dataDir);
  let cachedProjects = null;
  let cachedProjectsKey = null;
  let lastWorktreeScanAt = null;
  let scanDurationMs = 0;
  let inFlight = null;
  let generation = 0;
  let timer = null;

  async function getProjects({ forceRefresh = false } = {}) {
    const config = readConfig(resolved);
    const projectsKey = JSON.stringify(config.projects);

    if (!forceRefresh && cachedProjects !== null && cachedProjectsKey === projectsKey) {
      return {
        projects: cachedProjects,
        lastWorktreeScanAt,
        scanDurationMs,
      };
    }

    if (inFlight && inFlight.key === projectsKey && (!forceRefresh || inFlight.isForce)) {
      return inFlight.promise;
    }

    const runGeneration = generation;
    const promise = scanRegisteredProjects(config.projects).then((result) => {
      if (runGeneration === generation) {
        cachedProjects = result.projects;
        cachedProjectsKey = projectsKey;
        lastWorktreeScanAt = result.lastWorktreeScanAt;
        scanDurationMs = result.scanDurationMs;
      }
      return result;
    });

    const entry = { key: projectsKey, isForce: Boolean(forceRefresh), promise };
    inFlight = entry;

    try {
      return await promise;
    } finally {
      if (inFlight === entry) {
        inFlight = null;
      }
    }
  }

  function invalidate() {
    generation += 1;
    cachedProjects = null;
    cachedProjectsKey = null;
    inFlight = null;
  }

  function startTimer() {
    if (timer) {
      return;
    }
    const configuredInterval = readConfig(resolved).scanIntervalMs;
    const interval =
      Number.isFinite(scanIntervalMs) && scanIntervalMs >= 1000
        ? Math.round(scanIntervalMs)
        : configuredInterval || DEFAULT_SCAN_INTERVAL_MS;

    timer = setInterval(() => {
      getProjects({ forceRefresh: true }).catch(() => {
        // Background refresh errors must not crash the sidecar process.
      });
    }, interval);
    timer.unref?.();
  }

  function stopTimer() {
    if (!timer) {
      return;
    }
    clearInterval(timer);
    timer = null;
  }

  return {
    getProjects,
    invalidate,
    startTimer,
    stopTimer,
  };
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

export async function buildWorkspaceTree({
  dataDir,
  focusedSessionId = null,
  liveConversations = [],
  projects: injectedProjects,
  lastWorktreeScanAt = null,
  scanDurationMs = 0,
} = {}) {
  const resolved = resolveDataDir(dataDir);
  const config = readConfig(resolved);

  let sourceProjects = injectedProjects;
  let effectiveLastScanAt = lastWorktreeScanAt;
  let effectiveScanDurationMs = scanDurationMs;

  if (!Array.isArray(sourceProjects)) {
    const scan = await scanRegisteredProjects(config.projects);
    sourceProjects = scan.projects;
    effectiveLastScanAt = scan.lastWorktreeScanAt;
    effectiveScanDurationMs = scan.scanDurationMs;
  }

  const projects = sourceProjects.map((project) => ({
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
    const rawWorkspaces =
      Array.isArray(snap?.workspacePaths) && snap.workspacePaths.length > 0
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
    defaultProjectRoot: config.defaultProjectRoot,
    focusedSessionId: focusedSessionId || null,
    lastSyncedAt: new Date().toISOString(),
    lastWorktreeScanAt: effectiveLastScanAt,
    scanDurationMs: Number.isFinite(effectiveScanDurationMs) ? effectiveScanDurationMs : 0,
    counts,
    projects,
    ungroupedSessions,
  };
}

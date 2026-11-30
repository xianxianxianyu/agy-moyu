import { executeCanvasAction } from './action-executor.mjs';
import {
  addRegisteredProject,
  buildWorkspaceTree,
  createWorkspaceCache,
  fetchLiveConversations,
  markSessionRead,
  removeRegisteredProject,
  resolveDataDir,
} from './session-store.mjs';
import { pickDirectoryNative, removeWorktree } from './workspace-maintainer.mjs';

const workspaceCaches = new Map();

function getOrCreateCache(opts = {}) {
  const resolvedDir = resolveDataDir(opts.dataDir);
  let cache = workspaceCaches.get(resolvedDir);
  if (!cache) {
    cache = createWorkspaceCache({
      dataDir: resolvedDir,
      scanIntervalMs: opts.scanIntervalMs,
    });
    workspaceCaches.set(resolvedDir, cache);
  }
  return cache;
}

async function loadTree(data = {}, opts = {}, { forceRefresh = false } = {}) {
  const cache = getOrCreateCache(opts);
  const fetchLive = opts.fetchLiveConversations || fetchLiveConversations;
  const [scan, liveConversations] = await Promise.all([
    cache.getProjects({ forceRefresh }),
    Array.isArray(data?.liveConversations) ? Promise.resolve(data.liveConversations) : fetchLive(),
  ]);

  return buildWorkspaceTree({
    dataDir: opts.dataDir,
    focusedSessionId: data?.focusedSessionId || null,
    liveConversations,
    projects: scan.projects,
    lastWorktreeScanAt: scan.lastWorktreeScanAt,
    scanDurationMs: scan.scanDurationMs,
  });
}

export async function getTree(data = {}, opts = {}) {
  return loadTree(data, opts, { forceRefresh: false });
}

export async function syncTree(data = {}, opts = {}) {
  return loadTree(data, opts, { forceRefresh: true });
}

export async function addProject(data = {}, opts = {}) {
  const rawPath =
    typeof data?.projectPath === 'string'
      ? data.projectPath
      : typeof data?.path === 'string'
        ? data.path
        : '';
  const { projectPath } = addRegisteredProject(opts.dataDir, rawPath);
  const cache = getOrCreateCache(opts);
  cache.invalidate();
  const tree = await loadTree(
    { focusedSessionId: data?.focusedSessionId || null },
    opts,
    { forceRefresh: true }
  );
  return { ok: true, projectPath, tree };
}

export async function removeProject(data = {}, opts = {}) {
  const rawPath =
    typeof data?.projectPath === 'string'
      ? data.projectPath
      : typeof data?.path === 'string'
        ? data.path
        : '';
  const { projectPath, removed } = removeRegisteredProject(opts.dataDir, rawPath);
  const cache = getOrCreateCache(opts);
  cache.invalidate();
  const tree = await loadTree(
    { focusedSessionId: data?.focusedSessionId || null },
    opts,
    { forceRefresh: true }
  );
  return { ok: true, projectPath, removed, tree };
}

export async function markRead(data = {}, opts = {}) {
  const conversationId =
    typeof data?.conversationId === 'string' ? data.conversationId.trim() : '';
  if (!conversationId) {
    throw new Error('conversationId is required');
  }
  const cursor = markSessionRead(opts.dataDir, conversationId, data?.readAt);
  return { ok: true, cursor };
}

export async function removeWorktreeAction(data = {}, opts = {}) {
  const result = removeWorktree({
    projectPath: data?.projectPath,
    worktreePath: data?.worktreePath,
    force: Boolean(data?.force),
  });
  const cache = getOrCreateCache(opts);
  cache.invalidate();
  const tree = await loadTree(
    { focusedSessionId: data?.focusedSessionId || null },
    opts,
    { forceRefresh: true }
  );
  return { ok: true, ...result, tree };
}

export async function pickDirectory(data = {}, opts = {}) {
  const picker = opts.pickDirectoryNative || pickDirectoryNative;
  return picker({
    initialDir: data?.initialDir,
    title: data?.title,
  });
}

export async function submitAction(data = {}, opts = {}) {
  const result = await executeCanvasAction({
    kind: data?.kind,
    target: data?.target || {},
    intent: data?.intent || '',
    skillMode: data?.skillMode,
    quickResearch: data?.quickResearch !== undefined ? Boolean(data.quickResearch) : undefined,
    model: data?.model,
    dataDir: opts.dataDir,
    dryRun: data?.dryRun !== undefined ? Boolean(data.dryRun) : Boolean(opts.dryRun),
  });

  if (result.kind === 'project' || result.kind === 'worktree') {
    const cache = getOrCreateCache(opts);
    cache.invalidate();
    await cache.getProjects({ forceRefresh: true });
  }

  return result;
}

export function startMaintenanceLoop(opts = {}) {
  const cache = getOrCreateCache(opts);
  cache.startTimer();
  return cache;
}

export function stopMaintenanceLoop(dataDir) {
  const resolvedDir = resolveDataDir(dataDir);
  const cache = workspaceCaches.get(resolvedDir);
  if (cache) {
    cache.stopTimer();
    workspaceCaches.delete(resolvedDir);
  }
}

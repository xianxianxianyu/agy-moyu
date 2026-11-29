import { executeCanvasAction } from './action-executor.mjs';
import {
  buildWorkspaceTree,
  fetchLiveConversations,
  markSessionRead,
  writeConfig,
} from './session-store.mjs';

async function loadTree(data = {}, opts = {}) {
  const fetchLive = opts.fetchLiveConversations || fetchLiveConversations;
  const liveConversations = Array.isArray(data?.liveConversations)
    ? data.liveConversations
    : await fetchLive();
  return buildWorkspaceTree({
    dataDir: opts.dataDir,
    focusedSessionId: data?.focusedSessionId || null,
    liveConversations,
  });
}

export async function getTree(data = {}, opts = {}) {
  return loadTree(data, opts);
}

export async function syncTree(data = {}, opts = {}) {
  return loadTree(data, opts);
}

export async function markRead(data = {}, opts = {}) {
  const conversationId = typeof data?.conversationId === 'string' ? data.conversationId.trim() : '';
  if (!conversationId) {
    throw new Error('conversationId is required');
  }
  const cursor = markSessionRead(opts.dataDir, conversationId, data?.readAt);
  return { ok: true, cursor };
}

export async function submitAction(data = {}, opts = {}) {
  return executeCanvasAction({
    kind: data?.kind,
    target: data?.target || {},
    intent: data?.intent || '',
    quickResearch: data?.quickResearch !== undefined ? Boolean(data.quickResearch) : true,
    model: data?.model,
    dataDir: opts.dataDir,
    dryRun: data?.dryRun !== undefined ? Boolean(data.dryRun) : Boolean(opts.dryRun),
  });
}

export async function updateRoots(data = {}, opts = {}) {
  if (!Array.isArray(data?.rootScanDirs)) {
    throw new Error('rootScanDirs must be an array');
  }
  const config = writeConfig(opts.dataDir, {
    rootScanDirs: data.rootScanDirs,
    extraProjectPaths: Array.isArray(data?.extraProjectPaths) ? data.extraProjectPaths : undefined,
  });
  const tree = await loadTree({ focusedSessionId: data?.focusedSessionId || null }, opts);
  return { ok: true, config, tree };
}

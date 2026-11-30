const RUN_STATE_KIND = Object.freeze({
  running: 'running',
  RUN_STATE_RUNNING: 'running',
  RUN_STATE_CANCELLING: 'running',
  wait: 'wait',
  idle: 'idle',
  RUN_STATE_IDLE: 'idle',
});

export function normalizePath(rawPath) {
  if (typeof rawPath !== 'string') {
    return '';
  }
  let value = rawPath.trim();
  if (!value) {
    return '';
  }
  if (value.startsWith('file://')) {
    value = value.slice('file://'.length);
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep raw path if percent-encoding is malformed.
    }
  }
  value = value.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (value.length > 1 && value.endsWith('/')) {
    value = value.slice(0, -1);
  }
  return value;
}

function parseTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return Number.NaN;
  }
  return Date.parse(value);
}

export function deriveHasRedDot(session, focusedSessionId = null) {
  if (!session || typeof session !== 'object') {
    return false;
  }
  if (focusedSessionId && session.id === focusedSessionId) {
    return false;
  }
  const notifyMs = parseTimestamp(session.lastNotifyAt);
  if (!Number.isFinite(notifyMs)) {
    return false;
  }
  const readMs = parseTimestamp(session.lastReadAt);
  if (!Number.isFinite(readMs)) {
    return true;
  }
  return notifyMs > readMs;
}

export function deriveSessionVisualState(session, focusedSessionId = null) {
  if (!session || typeof session !== 'object') {
    return 'idle';
  }
  const normalizedRun = RUN_STATE_KIND[session.runState] || 'idle';
  if (normalizedRun === 'running') {
    return 'running';
  }
  if (focusedSessionId && session.id === focusedSessionId) {
    return 'active';
  }
  if (deriveHasRedDot(session, focusedSessionId)) {
    return 'wait';
  }
  if (normalizedRun === 'wait' && !Number.isFinite(parseTimestamp(session.lastReadAt))) {
    return 'wait';
  }
  return 'idle';
}

function isPathPrefix(candidatePath, basePath) {
  if (!candidatePath || !basePath) {
    return false;
  }
  if (candidatePath === basePath) {
    return true;
  }
  if (basePath === '/') {
    return candidatePath.startsWith('/');
  }
  return candidatePath.startsWith(`${basePath}/`);
}

function findLongestPrefixMatch(candidatePaths, worktreeEntries) {
  let best = null;
  for (const rawCandidate of candidatePaths) {
    const candidate = normalizePath(rawCandidate);
    if (!candidate) {
      continue;
    }
    for (const entry of worktreeEntries) {
      if (!isPathPrefix(candidate, entry.path)) {
        continue;
      }
      if (!best || entry.path.length > best.length) {
        best = {
          projectId: entry.projectId,
          worktreeId: entry.worktreeId,
          length: entry.path.length,
        };
      }
    }
  }
  return best ? { projectId: best.projectId, worktreeId: best.worktreeId } : null;
}

export function matchSessionToWorktree(session, projects) {
  if (!session || !Array.isArray(projects) || projects.length === 0) {
    return null;
  }
  const worktreeEntries = [];
  for (const project of projects) {
    if (!project || !Array.isArray(project.worktrees)) {
      continue;
    }
    for (const wt of project.worktrees) {
      const wtPath = normalizePath(wt?.path);
      if (!wtPath) {
        continue;
      }
      worktreeEntries.push({
        projectId: project.id,
        worktreeId: wt.id,
        path: wtPath,
      });
    }
  }
  if (worktreeEntries.length === 0) {
    return null;
  }

  if (session.cwd) {
    const cwdMatch = findLongestPrefixMatch([session.cwd], worktreeEntries);
    if (cwdMatch) {
      return cwdMatch;
    }
  }

  if (Array.isArray(session.workspacePaths) && session.workspacePaths.length > 0) {
    return findLongestPrefixMatch(session.workspacePaths, worktreeEntries);
  }

  return null;
}

export function summarizeTreeCounts(projects, focusedSessionId = null, ungroupedSessions = []) {
  const counts = { wait: 0, running: 0, active: 0, unread: 0 };

  const tallySession = (session) => {
    const visualState = deriveSessionVisualState(session, focusedSessionId);
    if (visualState === 'wait') {
      counts.wait += 1;
    } else if (visualState === 'running') {
      counts.running += 1;
    } else if (visualState === 'active') {
      counts.active += 1;
    }
    if (deriveHasRedDot(session, focusedSessionId)) {
      counts.unread += 1;
    }
  };

  if (Array.isArray(projects)) {
    for (const project of projects) {
      if (!project || !Array.isArray(project.worktrees)) {
        continue;
      }
      for (const worktree of project.worktrees) {
        if (!worktree || !Array.isArray(worktree.sessions)) {
          continue;
        }
        for (const session of worktree.sessions) {
          tallySession(session);
        }
      }
    }
  }

  if (Array.isArray(ungroupedSessions)) {
    for (const session of ungroupedSessions) {
      tallySession(session);
    }
  }

  return counts;
}

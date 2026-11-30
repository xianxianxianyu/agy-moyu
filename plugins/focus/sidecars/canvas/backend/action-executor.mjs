import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { buildCreationPrompt, deriveAutoName } from '../shared/prompt-builder.mjs';
import {
  addRegisteredProject,
  readConfig,
  resolveDataDir,
  sanitizeIdForFilename,
  writeJsonAtomic,
} from './session-store.mjs';
import {
  createProjectFolder,
  createWorktree,
  expandHomePath,
  getDefaultProjectRoot,
} from './workspace-maintainer.mjs';

const PATH_PREFIX_RE = /^(?:\/|~(?:\/|$)|\.\.?\/)/;

function detectProjectPathIntent(rawIntent) {
  const trimmed = String(rawIntent || '').trim();
  if (!trimmed || trimmed.includes('\n')) {
    return null;
  }
  if (PATH_PREFIX_RE.test(trimmed)) {
    return expandHomePath(trimmed);
  }
  const absCandidate = resolve(trimmed);
  try {
    if (
      statSync(absCandidate).isDirectory() &&
      (trimmed.includes('/') || existsSync(join(absCandidate, '.git')))
    ) {
      return absCandidate;
    }
  } catch {
    // Treat non-directory strings as natural-language intent.
  }
  return null;
}

function writeLocalRunningSnapshot({ dataDir, conversationId, title, message, worktreePath, source }) {
  const now = new Date().toISOString();
  const resolvedDir = resolveDataDir(dataDir);
  const safeId = sanitizeIdForFilename(conversationId);
  const snapshot = {
    conversationId,
    title: title || deriveAutoName('session', message),
    runState: 'running',
    cwd: worktreePath || '',
    workspacePaths: worktreePath ? [worktreePath] : [],
    lastUserInput: message,
    lastStartedAt: now,
    updatedAt: now,
    lastEvent: 'SessionStart',
    source,
  };
  writeJsonAtomic(join(resolvedDir, 'sessions', `${safeId}.json`), snapshot);
  return snapshot;
}

function tryAgentApiNewConversation({ message, title, model, projectId, worktreePath }) {
  const env = { ...process.env };
  if (projectId) {
    env.ANTIGRAVITY_PROJECT_ID = String(projectId);
  }
  const args = ['new-conversation'];
  if (model) {
    args.push(`--model=${model}`);
  }
  if (title) {
    args.push(`--title=${title}`);
  }
  args.push(message);

  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || 'agentapi';
  const execArgs = exe ? ['agentapi', ...args] : args;

  const execOptions = {
    encoding: 'utf-8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  if (worktreePath && existsSync(worktreePath)) {
    execOptions.cwd = worktreePath;
  }

  const out = execFileSync(file, execArgs, execOptions);
  const raw = out.trim() ? JSON.parse(out) : { ok: true };
  const conversationId =
    raw?.conversationId || raw?.conversation?.id || raw?.id || null;
  return { ok: true, mode: 'agentapi', conversationId, raw };
}

async function tryConversationServiceCreate({ message, title, model, projectId }) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  if (!addr) {
    return null;
  }
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
  };
  if (process.env.ANTIGRAVITY_CSRF_TOKEN) {
    headers['x-antigravity-csrf-token'] = process.env.ANTIGRAVITY_CSRF_TOKEN;
  }

  const body = {
    prompt: [{ text: message }],
  };
  if (title) {
    body.title = title;
  }
  if (model) {
    body.model = model;
  }
  if (projectId) {
    body.projectId = projectId;
  }

  const res = await fetch(`http://${addr}/product.v1.ConversationService/CreateConversation`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`CreateConversation returned HTTP ${res.status}`);
  }
  const raw = await res.json();
  return {
    ok: true,
    mode: 'conversation-service',
    conversationId: raw?.conversation?.id || null,
    raw,
  };
}

export async function launchConversation({
  message,
  title,
  model,
  projectId,
  worktreePath,
  dataDir,
  dryRun = false,
} = {}) {
  const text = String(message || '').trim();
  if (!text) {
    throw new Error('Message cannot be empty');
  }

  if (dryRun) {
    const conversationId = `dryrun-${Date.now()}-${randomBytes(3).toString('hex')}`;
    const snapshot = writeLocalRunningSnapshot({
      dataDir,
      conversationId,
      title,
      message: text,
      worktreePath,
      source: 'dry-run',
    });
    return {
      ok: true,
      mode: 'dry-run',
      conversationId,
      title: snapshot.title,
      worktreePath: snapshot.cwd,
      snapshot,
    };
  }

  try {
    return tryAgentApiNewConversation({ message: text, title, model, projectId, worktreePath });
  } catch {
    // Fall through to ConversationService or offline local fallback.
  }

  if (process.env.ANTIGRAVITY_LS_ADDRESS) {
    try {
      const created = await tryConversationServiceCreate({
        message: text,
        title,
        model,
        projectId,
      });
      if (created) {
        return created;
      }
    } catch {
      // Fall through to offline local fallback below.
    }
  }

  const conversationId = `local-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const snapshot = writeLocalRunningSnapshot({
    dataDir,
    conversationId,
    title,
    message: text,
    worktreePath,
    source: 'local-fallback',
  });
  return {
    ok: true,
    mode: 'local-fallback',
    conversationId,
    title: snapshot.title,
    worktreePath: snapshot.cwd,
    snapshot,
  };
}

const ACTION_RUNNERS = {
  project({ target, generatedName, intent, dataDir }) {
    const rootDir =
      (typeof target.rootDir === 'string' && target.rootDir.trim()) ||
      readConfig(dataDir).defaultProjectRoot ||
      getDefaultProjectRoot();
    const created = createProjectFolder({
      rootDir,
      folderName: generatedName,
    });
    addRegisteredProject(dataDir, created.path);
    return {
      created,
      projectPath: created.path,
      worktreePath: created.path,
      sessionTitle: deriveAutoName('session', intent || generatedName),
    };
  },
  worktree({ target, generatedName, intent }) {
    const created = createWorktree({
      projectPath: target.projectPath || target.path,
      worktreesRoot: target.worktreesDir || target.worktreesRoot,
      defaultBranch: target.baseBranch || target.defaultBranch,
      branchName: generatedName,
    });
    return {
      created,
      projectPath: created.projectPath,
      worktreePath: created.path,
      sessionTitle: deriveAutoName('session', intent || generatedName),
    };
  },
  session({ target, generatedName }) {
    return {
      created: null,
      projectPath: target.projectPath || null,
      worktreePath: target.worktreePath || target.path || '',
      sessionTitle: generatedName,
    };
  },
};

export async function executeCanvasAction({
  kind,
  target = {},
  intent = '',
  quickResearch = true,
  dataDir,
  dryRun = false,
  model,
} = {}) {
  const actionKind = kind || target?.kind;
  const runner = ACTION_RUNNERS[actionKind];
  if (!runner) {
    throw new Error(`Unsupported canvas action kind: ${String(actionKind)}`);
  }

  if (actionKind === 'project') {
    const existingPath = detectProjectPathIntent(intent);
    if (existingPath) {
      const { projectPath } = addRegisteredProject(dataDir, existingPath);
      return {
        ok: true,
        kind: 'project',
        mode: 'registered',
        projectPath,
        generatedName: basename(projectPath),
        conversationId: null,
      };
    }
  }

  const effectiveTarget =
    actionKind === 'project'
      ? {
          ...target,
          kind: actionKind,
          rootDir:
            (typeof target.rootDir === 'string' && target.rootDir.trim()) ||
            readConfig(dataDir).defaultProjectRoot ||
            getDefaultProjectRoot(),
        }
      : { ...target, kind: actionKind };

  const prompt = buildCreationPrompt({
    target: effectiveTarget,
    intent,
    quickResearch,
  });

  const { created, projectPath, worktreePath, sessionTitle } = runner({
    target: effectiveTarget,
    generatedName: prompt.generatedName,
    intent,
    dataDir,
  });

  const launch = await launchConversation({
    message: prompt.finalPrompt,
    title: sessionTitle,
    model,
    projectId: target.antigravityProjectId || target.projectId,
    worktreePath,
    dataDir,
    dryRun,
  });

  return {
    ok: true,
    kind: actionKind,
    mode: actionKind === 'project' ? 'created' : launch.mode,
    projectPath: projectPath || null,
    conversationId: launch.conversationId || null,
    generatedName: prompt.generatedName,
    created,
    prompt,
    launch,
  };
}

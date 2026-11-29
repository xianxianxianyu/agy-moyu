import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { normalizePath } from '../shared/domain.mjs';

export const DEFAULT_ROOT_SCAN_DIRS = Object.freeze(['/Volumes/NVMe2T/project']);

const SAFE_FOLDER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SAFE_BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/;

function canonicalPath(rawPath) {
  const resolved = resolve(String(rawPath || ''));
  try {
    return normalizePath(realpathSync(resolved));
  } catch {
    return normalizePath(resolved);
  }
}

function isDirectory(absPath) {
  try {
    return statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

function runGit(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function parseWorktreePorcelain(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return [];
  }
  const normalized = stdout.replace(/\r\n/g, '\n');
  const blocks = normalized
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean);

  const worktrees = [];
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const lines = blocks[idx].split('\n');
    const entry = {
      path: '',
      head: '',
      branch: null,
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
      isMain: idx === 0,
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      if (line.startsWith('worktree ')) {
        entry.path = normalizePath(line.slice('worktree '.length));
      } else if (line.startsWith('HEAD ')) {
        entry.head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        entry.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (line === 'detached') {
        entry.detached = true;
      } else if (line === 'bare') {
        entry.bare = true;
      } else if (line === 'locked' || line.startsWith('locked ')) {
        entry.locked = true;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        entry.prunable = true;
      }
    }

    if (entry.path) {
      worktrees.push(entry);
    }
  }
  return worktrees;
}

function detectSymbolicBranch(worktreePath) {
  try {
    const branch = runGit(worktreePath, ['symbolic-ref', '--short', 'HEAD']).trim();
    return branch || null;
  } catch {
    return null;
  }
}

function detectDirtyState(worktreePath) {
  try {
    const status = runGit(worktreePath, ['status', '--porcelain', '--untracked-files=no']);
    return status.trim().length > 0;
  } catch {
    return false;
  }
}

function detectDefaultBranch(projectPath, parsedWorktrees) {
  const mainWt = parsedWorktrees.find((wt) => wt.isMain) || parsedWorktrees[0];
  if (mainWt?.branch) {
    return mainWt.branch;
  }
  try {
    const remoteHead = runGit(projectPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim();
    if (remoteHead.includes('/')) {
      return remoteHead.slice(remoteHead.indexOf('/') + 1);
    }
  } catch {
    // No origin/HEAD configured; fall back to local symbolic HEAD or main.
  }
  return detectSymbolicBranch(projectPath) || 'main';
}

function isGitRepoRoot(dirPath) {
  return existsSync(join(dirPath, '.git'));
}

function inspectProject(projectPath) {
  const canonProjectPath = canonicalPath(projectPath);
  let parsed = [];
  try {
    const stdout = runGit(canonProjectPath, ['worktree', 'list', '--porcelain']);
    parsed = parseWorktreePorcelain(stdout);
  } catch {
    return null;
  }

  if (parsed.length === 0) {
    const fallbackBranch = detectSymbolicBranch(canonProjectPath) || 'main';
    parsed = [
      {
        path: canonProjectPath,
        head: '',
        branch: fallbackBranch,
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
        isMain: true,
      },
    ];
  }

  const worktrees = parsed.map((wt, index) => {
    const wtPath = canonicalPath(wt.path);
    const branch = wt.branch || (wt.detached ? 'HEAD' : detectSymbolicBranch(wtPath) || 'HEAD');
    const dirty = wt.bare ? false : detectDirtyState(wtPath);
    return {
      id: wtPath,
      name: basename(wtPath),
      path: wtPath,
      branch,
      head: wt.head,
      detached: wt.detached,
      bare: wt.bare,
      locked: wt.locked,
      prunable: wt.prunable,
      isMain: index === 0,
      dirty,
      sessions: [],
    };
  });

  const projectName = basename(canonProjectPath);
  const rootDir = dirname(canonProjectPath);
  const defaultBranch = detectDefaultBranch(canonProjectPath, worktrees);

  return {
    id: canonProjectPath,
    name: projectName,
    path: canonProjectPath,
    rootDir,
    defaultBranch,
    worktreesDir: normalizePath(join(rootDir, `${projectName}.worktrees`)),
    worktrees,
  };
}

export function scanProjectsAndWorktrees({
  rootScanDirs = DEFAULT_ROOT_SCAN_DIRS,
  extraProjectPaths = [],
} = {}) {
  const candidatePaths = [];
  const seen = new Set();

  const enqueueIfGitRepo = (dirPath) => {
    if (!dirPath || !isDirectory(dirPath) || !isGitRepoRoot(dirPath)) {
      return;
    }
    const canon = canonicalPath(dirPath);
    if (seen.has(canon)) {
      return;
    }
    seen.add(canon);
    candidatePaths.push(canon);
  };

  for (const rawRoot of Array.isArray(rootScanDirs) ? rootScanDirs : []) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) {
      continue;
    }
    const rootDir = resolve(rawRoot.trim());
    if (!isDirectory(rootDir)) {
      continue;
    }
    let entries = [];
    try {
      entries = readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.endsWith('.worktrees')) {
        continue;
      }
      const entryPath = join(rootDir, entry.name);
      if (!entry.isDirectory() && !isDirectory(entryPath)) {
        continue;
      }
      enqueueIfGitRepo(entryPath);
    }
  }

  for (const rawExtra of Array.isArray(extraProjectPaths) ? extraProjectPaths : []) {
    if (typeof rawExtra === 'string' && rawExtra.trim()) {
      enqueueIfGitRepo(resolve(rawExtra.trim()));
    }
  }

  const projects = [];
  for (const projectPath of candidatePaths) {
    const project = inspectProject(projectPath);
    if (project) {
      projects.push(project);
    }
  }

  projects.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return projects;
}

export function createProjectFolder({ rootDir, folderName } = {}) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('rootDir is required');
  }
  const cleanName = typeof folderName === 'string' ? folderName.trim() : '';
  if (!cleanName || cleanName === '.' || cleanName === '..' || !SAFE_FOLDER_RE.test(cleanName)) {
    throw new Error(`Invalid project folder name: ${String(folderName)}`);
  }

  const absRoot = resolve(rootDir.trim());
  if (!isDirectory(absRoot)) {
    throw new Error(`rootDir does not exist: ${absRoot}`);
  }

  const targetPath = resolve(absRoot, cleanName);
  const rel = relative(absRoot, targetPath);
  if (!rel || rel !== cleanName || rel.startsWith('..')) {
    throw new Error(`Refusing path traversal outside rootDir: ${cleanName}`);
  }
  if (existsSync(targetPath)) {
    throw new Error(`Project folder already exists: ${targetPath}`);
  }

  mkdirSync(targetPath, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', targetPath], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const canonTarget = canonicalPath(targetPath);
  const canonRoot = canonicalPath(absRoot);
  return {
    id: canonTarget,
    name: cleanName,
    path: canonTarget,
    rootDir: canonRoot,
    defaultBranch: 'main',
    worktreesDir: normalizePath(join(canonRoot, `${cleanName}.worktrees`)),
  };
}

function assertSafeBranchName(branchName) {
  const clean = typeof branchName === 'string' ? branchName.trim() : '';
  if (
    !clean ||
    !SAFE_BRANCH_RE.test(clean) ||
    clean.includes('..') ||
    clean.includes('//') ||
    clean.includes('/.') ||
    clean.endsWith('/') ||
    clean.endsWith('.') ||
    clean.endsWith('.lock')
  ) {
    throw new Error(`Invalid branch name: ${String(branchName)}`);
  }
  return clean;
}

export function createWorktree({ projectPath, worktreesRoot, defaultBranch, branchName } = {}) {
  if (typeof projectPath !== 'string' || !projectPath.trim()) {
    throw new Error('projectPath is required');
  }
  const absProject = resolve(projectPath.trim());
  if (!isDirectory(absProject)) {
    throw new Error(`projectPath does not exist: ${absProject}`);
  }

  const cleanBranch = assertSafeBranchName(branchName);
  const dirSlug = cleanBranch.replace(/\//g, '-');
  if (!SAFE_FOLDER_RE.test(dirSlug) || dirSlug === '.' || dirSlug === '..') {
    throw new Error(`Invalid worktree directory slug derived from branch: ${cleanBranch}`);
  }

  const canonProject = canonicalPath(absProject);
  const defaultWorktreesRoot = join(dirname(canonProject), `${basename(canonProject)}.worktrees`);
  const absWorktreesRoot = resolve(
    typeof worktreesRoot === 'string' && worktreesRoot.trim() ? worktreesRoot.trim() : defaultWorktreesRoot
  );

  const targetPath = resolve(absWorktreesRoot, dirSlug);
  const rel = relative(absWorktreesRoot, targetPath);
  if (!rel || rel !== dirSlug || rel.startsWith('..')) {
    throw new Error(`Refusing worktree path traversal outside worktreesRoot: ${dirSlug}`);
  }
  if (existsSync(targetPath)) {
    throw new Error(`Worktree path already exists: ${targetPath}`);
  }

  mkdirSync(absWorktreesRoot, { recursive: true });
  const baseBranch =
    (typeof defaultBranch === 'string' && defaultBranch.trim()) ||
    detectSymbolicBranch(canonProject) ||
    'HEAD';

  runGit(canonProject, ['worktree', 'add', '-b', cleanBranch, targetPath, baseBranch]);

  const canonTarget = canonicalPath(targetPath);
  const canonRoot = canonicalPath(absWorktreesRoot);
  return {
    id: canonTarget,
    name: dirSlug,
    path: canonTarget,
    branch: cleanBranch,
    baseBranch,
    projectPath: canonProject,
    worktreesRoot: canonRoot,
  };
}

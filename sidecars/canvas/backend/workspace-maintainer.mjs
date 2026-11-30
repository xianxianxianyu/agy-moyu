import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { normalizePath } from '../shared/domain.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_SCAN_INTERVAL_MS = 20_000;

const SAFE_FOLDER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SAFE_BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/;

export function expandHomePath(rawPath) {
  if (typeof rawPath !== 'string') {
    return '';
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed === '~') {
    return homedir();
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function getDefaultProjectRoot() {
  const envRoot =
    typeof process.env.FOCUS_PROJECT_ROOT === 'string'
      ? process.env.FOCUS_PROJECT_ROOT.trim()
      : '';
  return normalizePath(envRoot ? resolve(expandHomePath(envRoot)) : homedir());
}

function canonicalPath(rawPath) {
  const expanded = expandHomePath(rawPath);
  const resolved = resolve(expanded);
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

function isGitRepoRoot(dirPath) {
  return existsSync(join(dirPath, '.git'));
}

export function validateExistingProjectDir(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('projectPath is required');
  }
  const expanded = expandHomePath(rawPath);
  const absPath = resolve(expanded);
  if (!existsSync(absPath)) {
    throw new Error(`Project directory does not exist: ${absPath}`);
  }
  if (!isDirectory(absPath)) {
    throw new Error(`Invalid project path (not a directory): ${absPath}`);
  }
  const canon = canonicalPath(absPath);
  if (!isGitRepoRoot(canon)) {
    throw new Error(`Invalid git repository (missing .git): ${canon}`);
  }
  return canon;
}

function runGitSync(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function runGitAsync(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    encoding: 'utf-8',
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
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

function detectSymbolicBranchSync(worktreePath) {
  try {
    const branch = runGitSync(worktreePath, ['symbolic-ref', '--short', 'HEAD']).trim();
    return branch || null;
  } catch {
    return null;
  }
}

async function detectSymbolicBranchAsync(worktreePath) {
  try {
    const branch = (await runGitAsync(worktreePath, ['symbolic-ref', '--short', 'HEAD'])).trim();
    return branch || null;
  } catch {
    return null;
  }
}

async function detectDirtyStateAsync(worktreePath) {
  try {
    const status = await runGitAsync(worktreePath, [
      'status',
      '--porcelain',
      '--untracked-files=no',
    ]);
    return status.trim().length > 0;
  } catch {
    return false;
  }
}

async function detectDefaultBranchAsync(projectPath, parsedWorktrees) {
  const mainWt = parsedWorktrees.find((wt) => wt.isMain) || parsedWorktrees[0];
  if (mainWt?.branch) {
    return mainWt.branch;
  }
  try {
    const remoteHead = (
      await runGitAsync(projectPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
    ).trim();
    if (remoteHead.includes('/')) {
      return remoteHead.slice(remoteHead.indexOf('/') + 1);
    }
  } catch {
    // No origin/HEAD configured; fall back to local symbolic HEAD or main.
  }
  return (await detectSymbolicBranchAsync(projectPath)) || 'main';
}

export async function inspectProjectAsync(projectPath) {
  if (typeof projectPath !== 'string' || !projectPath.trim()) {
    return null;
  }
  const canonProjectPath = canonicalPath(projectPath);
  if (!isDirectory(canonProjectPath) || !isGitRepoRoot(canonProjectPath)) {
    return null;
  }

  let parsed = [];
  try {
    const stdout = await runGitAsync(canonProjectPath, ['worktree', 'list', '--porcelain']);
    parsed = parseWorktreePorcelain(stdout);
  } catch {
    return null;
  }

  if (parsed.length === 0) {
    const fallbackBranch = (await detectSymbolicBranchAsync(canonProjectPath)) || 'main';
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

  const worktrees = await Promise.all(
    parsed.map(async (wt, index) => {
      const wtPath = canonicalPath(wt.path);
      const [branch, dirty] = await Promise.all([
        wt.branch
          ? Promise.resolve(wt.branch)
          : wt.detached
            ? Promise.resolve('HEAD')
            : detectSymbolicBranchAsync(wtPath).then((b) => b || 'HEAD'),
        wt.bare ? Promise.resolve(false) : detectDirtyStateAsync(wtPath),
      ]);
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
    })
  );

  const projectName = basename(canonProjectPath);
  const rootDir = dirname(canonProjectPath);
  const defaultBranch = await detectDefaultBranchAsync(canonProjectPath, worktrees);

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

export async function scanRegisteredProjects(projectPaths = []) {
  const startedAt = performance.now();
  const candidatePaths = [];
  const seen = new Set();

  for (const rawPath of Array.isArray(projectPaths) ? projectPaths : []) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      continue;
    }
    const canon = canonicalPath(rawPath);
    if (!canon || seen.has(canon)) {
      continue;
    }
    seen.add(canon);
    candidatePaths.push(canon);
  }

  const inspected = await Promise.all(
    candidatePaths.map((projectPath) => inspectProjectAsync(projectPath))
  );
  const projects = inspected.filter(Boolean);
  projects.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const scanDurationMs = Math.max(0, Math.round(performance.now() - startedAt));
  return {
    projects,
    lastWorktreeScanAt: new Date().toISOString(),
    scanDurationMs,
  };
}

export function createProjectFolder({ rootDir, folderName } = {}) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('rootDir is required');
  }
  const cleanName = typeof folderName === 'string' ? folderName.trim() : '';
  if (!cleanName || cleanName === '.' || cleanName === '..' || !SAFE_FOLDER_RE.test(cleanName)) {
    throw new Error(`Invalid project folder name: ${String(folderName)}`);
  }

  const absRoot = resolve(expandHomePath(rootDir));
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
  const absProject = resolve(expandHomePath(projectPath));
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
    typeof worktreesRoot === 'string' && worktreesRoot.trim()
      ? expandHomePath(worktreesRoot)
      : defaultWorktreesRoot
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
    detectSymbolicBranchSync(canonProject) ||
    'HEAD';

  runGitSync(canonProject, ['worktree', 'add', '-b', cleanBranch, targetPath, baseBranch]);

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

export function removeWorktree({ projectPath, worktreePath, force = false } = {}) {
  if (typeof projectPath !== 'string' || !projectPath.trim()) {
    throw new Error('projectPath is required');
  }
  if (typeof worktreePath !== 'string' || !worktreePath.trim()) {
    throw new Error('worktreePath is required');
  }

  const canonProject = validateExistingProjectDir(projectPath);
  const canonTarget = canonicalPath(worktreePath);
  if (canonTarget === canonProject) {
    throw new Error('Refusing to remove the main repository worktree');
  }

  const listed = parseWorktreePorcelain(runGitSync(canonProject, ['worktree', 'list', '--porcelain']));
  const matched = listed.find((wt) => canonicalPath(wt.path) === canonTarget);
  if (!matched) {
    throw new Error(`Worktree does not belong to project: ${canonTarget}`);
  }
  if (matched.isMain) {
    throw new Error('Refusing to remove the main repository worktree');
  }

  const args = ['worktree', 'remove'];
  if (force) {
    args.push('--force');
  }
  args.push(canonTarget);
  runGitSync(canonProject, args);

  return {
    projectPath: canonProject,
    worktreePath: canonTarget,
    branch: matched.branch || null,
    removed: true,
  };
}

async function runPickerCommand(cmd, args, { timeoutMs = 180_000 } = {}) {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      encoding: 'utf-8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    const selected = stdout.trim();
    if (!selected) {
      return { status: 'cancelled', path: null };
    }
    return { status: 'selected', path: selected };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { status: 'unavailable', error: `${cmd} not found` };
    }
    // zenity / kdialog / osascript return exit code 1 when user cancels the dialog.
    if (err?.code === 1 || err?.code === 5 || /User canceled/i.test(String(err?.stderr || ''))) {
      return { status: 'cancelled', path: null };
    }
    return { status: 'error', error: String(err?.stderr || err?.message || err) };
  }
}

export async function pickDirectoryNative({ initialDir, title = '选择项目文件夹' } = {}) {
  const startDir =
    typeof initialDir === 'string' && initialDir.trim() && isDirectory(resolve(expandHomePath(initialDir)))
      ? canonicalPath(initialDir)
      : getDefaultProjectRoot();
  const safeTitle = String(title || '选择项目文件夹').replace(/[\r\n"]/g, ' ').trim();

  const attempts = [];
  if (process.platform === 'darwin') {
    const script = [
      `set defaultLoc to POSIX file "${startDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
      `POSIX path of (choose folder with prompt "${safeTitle}" default location defaultLoc)`,
    ].join('\n');
    attempts.push({ cmd: 'osascript', args: ['-e', script] });
  } else if (process.platform === 'win32') {
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
      `$d.Description = '${safeTitle.replace(/'/g, "''")}';`,
      `$d.SelectedPath = '${startDir.replace(/'/g, "''")}';`,
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
    ].join(' ');
    attempts.push({ cmd: 'powershell', args: ['-NoProfile', '-Command', psScript] });
  } else {
    const filenameHint = startDir.endsWith('/') ? startDir : `${startDir}/`;
    attempts.push({
      cmd: 'zenity',
      args: ['--file-selection', '--directory', `--title=${safeTitle}`, `--filename=${filenameHint}`],
    });
    attempts.push({
      cmd: 'kdialog',
      args: ['--getexistingdirectory', startDir, '--title', safeTitle],
    });
    attempts.push({
      cmd: 'python3',
      args: [
        '-c',
        'import sys, tkinter as tk; from tkinter import filedialog; r = tk.Tk(); r.withdraw(); p = filedialog.askdirectory(initialdir=sys.argv[1], title=sys.argv[2]); print(p or "")',
        startDir,
        safeTitle,
      ],
    });
  }

  let lastError = 'No native directory picker available';
  for (const attempt of attempts) {
    const result = await runPickerCommand(attempt.cmd, attempt.args);
    if (result.status === 'unavailable') {
      lastError = result.error;
      continue;
    }
    if (result.status === 'cancelled') {
      return { ok: true, cancelled: true, path: null, isGitRepo: false, name: '' };
    }
    if (result.status === 'selected' && result.path) {
      const canon = canonicalPath(result.path);
      return {
        ok: true,
        cancelled: false,
        path: canon,
        isGitRepo: isDirectory(canon) && isGitRepoRoot(canon),
        name: basename(canon),
      };
    }
    lastError = result.error || lastError;
  }

  throw new Error(`无法打开系统文件夹选择器: ${lastError}`);
}

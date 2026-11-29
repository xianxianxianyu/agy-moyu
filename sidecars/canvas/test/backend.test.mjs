import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  deriveHasRedDot,
  deriveSessionVisualState,
  matchSessionToWorktree,
  summarizeTreeCounts,
} from '../shared/domain.mjs';
import {
  buildCreationPrompt,
  CREATE_ACTION_SPECS,
  deriveAutoName,
  PSTACK_QUICK_RESEARCH_PREFIX,
} from '../shared/prompt-builder.mjs';
import {
  createProjectFolder,
  createWorktree,
  parseWorktreePorcelain,
  scanProjectsAndWorktrees,
} from '../backend/workspace-maintainer.mjs';
import {
  buildWorkspaceTree,
  markSessionRead,
  writeConfig,
} from '../backend/session-store.mjs';
import { executeCanvasAction } from '../backend/action-executor.mjs';
import {
  getTree,
  markRead,
  submitAction,
  updateRoots,
} from '../backend/api-handlers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..', '..', '..');
const HOOK_SCRIPT = join(PLUGIN_ROOT, 'hooks', 'track-session.mjs');

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function initGitRepoWithCommit(repoDir, branch = 'main') {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', branch, repoDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Focus Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'focus@test.local'], { stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Test Repo\n', 'utf-8');
  execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

function runHook(payload, dataDir) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return execFileSync('node', [HOOK_SCRIPT], {
    input,
    encoding: 'utf-8',
    env: { ...process.env, PLUGIN_DATA: dataDir },
  });
}

test('parseWorktreePorcelain parses main, branch, detached, and locked worktrees', () => {
  const sample = [
    'worktree /repo/alpha',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree /repo/alpha.worktrees/feat-auth',
    'HEAD 2222222222222222222222222222222222222222',
    'branch refs/heads/feat/auth',
    'locked reason here',
    '',
    'worktree /repo/alpha.worktrees/detached-exp',
    'HEAD 3333333333333333333333333333333333333333',
    'detached',
    '',
  ].join('\n');

  const parsed = parseWorktreePorcelain(sample);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], {
    path: '/repo/alpha',
    head: '1111111111111111111111111111111111111111',
    branch: 'main',
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
    isMain: true,
  });
  assert.equal(parsed[1].branch, 'feat/auth');
  assert.equal(parsed[1].locked, true);
  assert.equal(parsed[1].isMain, false);
  assert.equal(parsed[2].branch, null);
  assert.equal(parsed[2].detached, true);
});

test('scanProjectsAndWorktrees discovers real git repos and worktrees while skipping *.worktrees and hidden dirs', (t) => {
  const rootDir = makeTempDir('focus-scan-');
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  const repoPath = join(rootDir, 'demo-app');
  initGitRepoWithCommit(repoPath, 'main');

  const worktreesDir = join(rootDir, 'demo-app.worktrees');
  mkdirSync(worktreesDir, { recursive: true });
  const wtPath = join(worktreesDir, 'feat-canvas');
  execFileSync('git', ['-C', repoPath, 'worktree', 'add', '-b', 'feat/canvas', wtPath, 'main'], {
    stdio: 'ignore',
  });

  // Dirty tracked file in the linked worktree.
  writeFileSync(join(wtPath, 'README.md'), '# Modified\n', 'utf-8');

  // Noise directories that must be ignored as top-level projects.
  initGitRepoWithCommit(join(rootDir, '.hidden-repo'), 'main');
  mkdirSync(join(rootDir, 'not-a-git-folder'), { recursive: true });

  const projects = scanProjectsAndWorktrees({ rootScanDirs: [rootDir] });
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, 'demo-app');
  assert.equal(projects[0].path, repoPath);
  assert.equal(projects[0].defaultBranch, 'main');
  assert.equal(projects[0].worktreesDir, worktreesDir);
  assert.equal(projects[0].worktrees.length, 2);

  const mainWt = projects[0].worktrees.find((w) => w.path === repoPath);
  const featWt = projects[0].worktrees.find((w) => w.path === wtPath);
  assert.ok(mainWt);
  assert.ok(featWt);
  assert.equal(mainWt.isMain, true);
  assert.equal(mainWt.branch, 'main');
  assert.equal(mainWt.dirty, false);
  assert.equal(featWt.isMain, false);
  assert.equal(featWt.branch, 'feat/canvas');
  assert.equal(featWt.dirty, true);
});

test('track-session.mjs writes atomic per-session snapshots and drives red-dot notifications lock-free', (t) => {
  const rootDir = makeTempDir('focus-hook-');
  const dataDir = join(rootDir, 'plugin-data');
  const repoPath = join(rootDir, 'proj-a');
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  initGitRepoWithCommit(repoPath, 'main');
  writeConfig(dataDir, { rootScanDirs: [rootDir] });

  const convId = 'conv-101';

  // 1. SessionStart -> running, no red dot.
  const out1 = runHook(
    {
      hookEventName: 'SessionStart',
      conversationId: convId,
      cwd: repoPath,
      workspacePaths: [repoPath],
      lastUserInput: 'Investigate build times',
      modelName: 'pro',
    },
    dataDir
  );
  assert.equal(out1.trim(), '{}');

  // Malformed stdin never throws or breaks hook contract.
  const badOut = runHook('{invalid-json', dataDir);
  assert.equal(badOut.trim(), '{}');

  // Verify no shared state.json and no leftover .tmp files.
  assert.equal(existsSync(join(dataDir, 'state.json')), false);
  const sessionFiles = readdirSync(join(dataDir, 'sessions'));
  assert.deepEqual(sessionFiles, [`${convId}.json`]);

  // 2. PreInvocation & PostInvocation keep running state.
  assert.equal(
    runHook(
      { hookEventName: 'PreInvocation', conversationId: convId, cwd: repoPath },
      dataDir
    ).trim(),
    '{}'
  );
  assert.equal(
    runHook(
      { hookEventName: 'PostInvocation', conversationId: convId, cwd: repoPath },
      dataDir
    ).trim(),
    '{}'
  );

  let tree = buildWorkspaceTree({ dataDir, focusedSessionId: 'other-conv' });
  let session = tree.projects[0].worktrees[0].sessions[0];
  assert.equal(session.id, convId);
  assert.equal(session.visualState, 'running');
  assert.equal(session.hasRedDot, false);
  assert.equal(tree.counts.running, 1);
  assert.equal(tree.counts.unread, 0);

  // 3. Stop -> wait + red dot ON when unfocused.
  assert.equal(
    runHook(
      {
        hookEventName: 'Stop',
        conversationId: convId,
        cwd: repoPath,
        terminationReason: 'NO_TOOL_CALL',
      },
      dataDir
    ).trim(),
    '{}'
  );

  const sessionFilePath = join(dataDir, 'sessions', `${convId}.json`);
  const sessionRawBeforeRead = readFileSync(sessionFilePath, 'utf-8');
  const parsedSnap = JSON.parse(sessionRawBeforeRead);
  assert.equal(parsedSnap.runState, 'wait');
  assert.equal(parsedSnap.terminationReason, 'NO_TOOL_CALL');
  assert.ok(parsedSnap.lastNotifyAt);

  tree = buildWorkspaceTree({ dataDir, focusedSessionId: 'other-conv' });
  session = tree.projects[0].worktrees[0].sessions[0];
  assert.equal(session.visualState, 'wait');
  assert.equal(session.hasRedDot, true);
  assert.equal(tree.counts.wait, 1);
  assert.equal(tree.counts.unread, 1);

  // 4. Focusing the session suppresses red dot and shows active.
  tree = buildWorkspaceTree({ dataDir, focusedSessionId: convId });
  session = tree.projects[0].worktrees[0].sessions[0];
  assert.equal(session.visualState, 'active');
  assert.equal(session.hasRedDot, false);
  assert.equal(tree.counts.active, 1);
  assert.equal(tree.counts.unread, 0);

  // 5. markSessionRead writes ONLY read-cursors/<id>.json and turns red dot OFF when unfocused.
  const readTime = new Date(Date.parse(parsedSnap.lastNotifyAt) + 1000).toISOString();
  markSessionRead(dataDir, convId, readTime);
  assert.equal(readFileSync(sessionFilePath, 'utf-8'), sessionRawBeforeRead);
  assert.equal(existsSync(join(dataDir, 'read-cursors', `${convId}.json`)), true);

  tree = buildWorkspaceTree({ dataDir, focusedSessionId: 'other-conv' });
  session = tree.projects[0].worktrees[0].sessions[0];
  assert.equal(session.hasRedDot, false);
  assert.equal(session.visualState, 'idle');
  assert.equal(tree.counts.unread, 0);
});

test('matchSessionToWorktree uses longest path prefix across sibling/nested worktrees and respects path boundaries', () => {
  const projects = [
    {
      id: '/ws/app',
      worktrees: [
        { id: 'wt-main', path: '/ws/app', sessions: [] },
        { id: 'wt-nested', path: '/ws/app/.worktrees/feat-ui', sessions: [] },
        { id: 'wt-sibling', path: '/ws/app.worktrees/fix-race', sessions: [] },
      ],
    },
    {
      id: '/ws/app-v2',
      worktrees: [{ id: 'wt-v2', path: '/ws/app-v2', sessions: [] }],
    },
  ];

  // Longest prefix chooses nested worktree over parent main worktree.
  assert.deepEqual(
    matchSessionToWorktree({ cwd: '/ws/app/.worktrees/feat-ui/src/components' }, projects),
    { projectId: '/ws/app', worktreeId: 'wt-nested' }
  );

  // Sibling worktree matches cleanly.
  assert.deepEqual(
    matchSessionToWorktree({ cwd: '/ws/app.worktrees/fix-race/test' }, projects),
    { projectId: '/ws/app', worktreeId: 'wt-sibling' }
  );

  // Path boundary: /ws/app-v2 must not match /ws/app.
  assert.deepEqual(
    matchSessionToWorktree({ cwd: '/ws/app-v2/packages/core' }, projects),
    { projectId: '/ws/app-v2', worktreeId: 'wt-v2' }
  );

  // Fallback from unmatched cwd to workspacePaths (longest prefix).
  assert.deepEqual(
    matchSessionToWorktree(
      {
        cwd: '/elsewhere',
        workspacePaths: ['/ws/app', '/ws/app/.worktrees/feat-ui'],
      },
      projects
    ),
    { projectId: '/ws/app', worktreeId: 'wt-nested' }
  );

  assert.equal(matchSessionToWorktree({ cwd: '/unmatched/path' }, projects), null);
});

test('deriveSessionVisualState, deriveHasRedDot, and summarizeTreeCounts follow domain rules', () => {
  const waiting = { id: 's1', runState: 'wait', lastNotifyAt: '2026-01-01T00:05:00.000Z' };
  const running = { id: 's2', runState: 'RUN_STATE_RUNNING' };
  const readIdle = {
    id: 's3',
    runState: 'wait',
    lastNotifyAt: '2026-01-01T00:05:00.000Z',
    lastReadAt: '2026-01-01T00:06:00.000Z',
  };
  const active = { id: 's4', runState: 'RUN_STATE_IDLE', lastNotifyAt: '2026-01-01T00:05:00.000Z' };

  assert.equal(deriveHasRedDot(waiting, 's4'), true);
  assert.equal(deriveSessionVisualState(waiting, 's4'), 'wait');
  assert.equal(deriveSessionVisualState(running, 's4'), 'running');
  assert.equal(deriveHasRedDot(readIdle, 's4'), false);
  assert.equal(deriveSessionVisualState(readIdle, 's4'), 'idle');
  assert.equal(deriveHasRedDot(active, 's4'), false);
  assert.equal(deriveSessionVisualState(active, 's4'), 'active');

  const counts = summarizeTreeCounts(
    [{ id: 'p1', worktrees: [{ id: 'w1', sessions: [waiting, running, readIdle, active] }] }],
    's4'
  );
  assert.deepEqual(counts, { wait: 1, running: 1, active: 1, unread: 1 });
});

test('buildCreationPrompt & deriveAutoName handle project, worktree (feat/fix), and session specs with Quick research prefix', () => {
  assert.deepEqual(Object.keys(CREATE_ACTION_SPECS).sort(), ['project', 'session', 'worktree']);

  // Project
  assert.equal(deriveAutoName('project', 'Build Focus Canvas Sidecar!'), 'build-focus-canvas-sidecar');
  const projPrompt = buildCreationPrompt({
    target: { kind: 'project', rootDir: '/Volumes/NVMe2T/project' },
    intent: 'Build Focus Canvas Sidecar',
    quickResearch: true,
  });
  assert.equal(projPrompt.generatedName, 'build-focus-canvas-sidecar');
  assert.ok(projPrompt.contextLines.some((l) => l === 'Root: /Volumes/NVMe2T/project'));
  assert.ok(projPrompt.finalPrompt.startsWith(PSTACK_QUICK_RESEARCH_PREFIX));
  assert.ok(projPrompt.finalPrompt.includes('Root: /Volumes/NVMe2T/project'));

  // Worktree (feat vs fix)
  assert.equal(deriveAutoName('worktree', 'Add keyboard navigation'), 'feat/add-keyboard-navigation');
  assert.equal(deriveAutoName('worktree', 'Fix red dot race condition'), 'fix/red-dot-race-condition');
  assert.match(deriveAutoName('worktree', '修复红点同步延迟'), /^fix\/task-[0-9a-f]{6}$/);

  const wtPrompt = buildCreationPrompt({
    target: {
      kind: 'worktree',
      projectName: 'agy-focus',
      projectPath: '/Volumes/NVMe2T/project/agy-focus',
      baseBranch: 'main',
      worktreesDir: '/Volumes/NVMe2T/project/agy-focus.worktrees',
    },
    intent: 'Add sidebar filter chips',
    quickResearch: false,
  });
  assert.equal(wtPrompt.generatedName, 'feat/add-sidebar-filter-chips');
  assert.ok(wtPrompt.contextLines.includes('Project: agy-focus'));
  assert.ok(wtPrompt.contextLines.includes('Path: /Volumes/NVMe2T/project/agy-focus'));
  assert.ok(wtPrompt.contextLines.includes('BaseBranch: main'));
  assert.ok(wtPrompt.contextLines.includes('WorktreesDir: /Volumes/NVMe2T/project/agy-focus.worktrees'));
  assert.equal(wtPrompt.finalPrompt.includes(PSTACK_QUICK_RESEARCH_PREFIX), false);

  // Session (<= 28 chars)
  const longIntent = 'Investigate why worktree scanning slows down on large monorepos';
  const sessionTitle = deriveAutoName('session', longIntent);
  assert.ok(sessionTitle.length <= 28, `Expected <=28 chars, got ${sessionTitle.length}`);

  const sessPrompt = buildCreationPrompt({
    target: {
      kind: 'session',
      projectName: 'agy-focus',
      worktreeName: 'feat-canvas',
      branch: 'feat/canvas',
    },
    intent: longIntent,
    quickResearch: true,
  });
  assert.ok(sessPrompt.generatedName.length <= 28);
  assert.ok(sessPrompt.contextLines.includes('Project: agy-focus'));
  assert.ok(sessPrompt.contextLines.includes('Worktree: feat-canvas'));
  assert.ok(sessPrompt.contextLines.includes('Branch: feat/canvas'));
  assert.ok(sessPrompt.finalPrompt.startsWith(PSTACK_QUICK_RESEARCH_PREFIX));
});

test('executeCanvasAction in dryRun mode creates a real worktree, builds prompt, and writes a running session bound to it', async (t) => {
  const rootDir = makeTempDir('focus-action-');
  const dataDir = join(rootDir, 'plugin-data');
  const repoPath = join(rootDir, 'my-service');
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  initGitRepoWithCommit(repoPath, 'main');
  await updateRoots({ rootScanDirs: [rootDir] }, { dataDir, fetchLiveConversations: async () => [] });

  const worktreesDir = join(rootDir, 'my-service.worktrees');
  const res = await executeCanvasAction({
    kind: 'worktree',
    target: {
      projectName: 'my-service',
      projectPath: repoPath,
      baseBranch: 'main',
      worktreesDir,
    },
    intent: 'Fix token refresh bug',
    quickResearch: true,
    dataDir,
    dryRun: true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.generatedName, 'fix/token-refresh-bug');
  assert.equal(res.launch.mode, 'dry-run');
  assert.ok(res.prompt.finalPrompt.startsWith(PSTACK_QUICK_RESEARCH_PREFIX));
  assert.ok(existsSync(join(res.created.path, '.git')));

  const tree = await getTree({}, { dataDir, fetchLiveConversations: async () => [] });
  assert.equal(tree.projects.length, 1);
  const newWt = tree.projects[0].worktrees.find((w) => w.path === res.created.path);
  assert.ok(newWt, 'Newly created worktree should be discovered');
  assert.equal(newWt.branch, 'fix/token-refresh-bug');
  assert.equal(newWt.sessions.length, 1);
  assert.equal(newWt.sessions[0].id, res.launch.conversationId);
  assert.equal(newWt.sessions[0].visualState, 'running');

  // Verify api-handlers markRead + submitAction(project) work end-to-end.
  const readRes = await markRead({ conversationId: res.launch.conversationId }, { dataDir });
  assert.equal(readRes.ok, true);

  const projRes = await submitAction(
    {
      kind: 'project',
      target: { rootDir },
      intent: 'New CLI helper',
      quickResearch: true,
      dryRun: true,
    },
    { dataDir }
  );
  assert.equal(projRes.ok, true);
  assert.ok(existsSync(join(projRes.created.path, '.git')));
});

test('workspace-maintainer blocks path traversal and unsafe branch names', (t) => {
  const rootDir = makeTempDir('focus-guard-');
  const repoPath = join(rootDir, 'safe-repo');
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  initGitRepoWithCommit(repoPath, 'main');

  assert.throws(() => createProjectFolder({ rootDir, folderName: '../escape' }));
  assert.throws(() => createProjectFolder({ rootDir, folderName: 'nested/dir' }));
  assert.throws(() =>
    createWorktree({ projectPath: repoPath, branchName: '../bad-branch', defaultBranch: 'main' })
  );
  assert.throws(() =>
    createWorktree({ projectPath: repoPath, branchName: 'feat/bad..name', defaultBranch: 'main' })
  );
});

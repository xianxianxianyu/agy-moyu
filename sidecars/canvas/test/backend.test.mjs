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
import { homedir, tmpdir } from 'node:os';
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
  FOCUS_PROJECT_MANAGER_PREFIX,
  PSTACK_QUICK_RESEARCH_PREFIX,
} from '../shared/prompt-builder.mjs';
import {
  createProjectFolder,
  createWorktree,
  getDefaultProjectRoot,
  inspectProjectAsync,
  parseWorktreePorcelain,
  removeWorktree,
  scanRegisteredProjects,
  validateExistingProjectDir,
} from '../backend/workspace-maintainer.mjs';
import {
  addRegisteredProject,
  buildWorkspaceTree,
  markSessionRead,
  readConfig,
  removeRegisteredProject,
  writeJsonAtomic,
} from '../backend/session-store.mjs';
import { executeCanvasAction } from '../backend/action-executor.mjs';
import {
  addProject,
  getTree,
  markRead,
  removeProject,
  stopMaintenanceLoop,
  submitAction,
  syncTree,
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

test('getDefaultProjectRoot respects FOCUS_PROJECT_ROOT and falls back to homedir', () => {
  const prev = process.env.FOCUS_PROJECT_ROOT;
  try {
    delete process.env.FOCUS_PROJECT_ROOT;
    assert.equal(getDefaultProjectRoot(), homedir());

    process.env.FOCUS_PROJECT_ROOT = '/tmp/custom-focus-root';
    assert.equal(getDefaultProjectRoot(), '/tmp/custom-focus-root');
  } finally {
    if (prev === undefined) {
      delete process.env.FOCUS_PROJECT_ROOT;
    } else {
      process.env.FOCUS_PROJECT_ROOT = prev;
    }
  }
});

test('scanRegisteredProjects inspects only registered repos in parallel and detects worktrees and dirty state', async (t) => {
  const rootDir = makeTempDir('focus-scan-');
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  const repoPath = join(rootDir, 'demo-app');
  const unregisteredPath = join(rootDir, 'unregistered-app');
  initGitRepoWithCommit(repoPath, 'main');
  initGitRepoWithCommit(unregisteredPath, 'main');

  const worktreesDir = join(rootDir, 'demo-app.worktrees');
  mkdirSync(worktreesDir, { recursive: true });
  const wtPath = join(worktreesDir, 'feat-canvas');
  execFileSync('git', ['-C', repoPath, 'worktree', 'add', '-b', 'feat/canvas', wtPath, 'main'], {
    stdio: 'ignore',
  });
  writeFileSync(join(wtPath, 'README.md'), '# Modified\n', 'utf-8');

  const single = await inspectProjectAsync(repoPath);
  assert.ok(single);
  assert.equal(single.worktrees.length, 2);

  const result = await scanRegisteredProjects([repoPath]);
  assert.equal(result.projects.length, 1);
  assert.equal(typeof result.lastWorktreeScanAt, 'string');
  assert.equal(typeof result.scanDurationMs, 'number');
  assert.ok(result.scanDurationMs >= 0);

  const proj = result.projects[0];
  assert.equal(proj.name, 'demo-app');
  assert.equal(proj.path, repoPath);
  assert.equal(proj.defaultBranch, 'main');
  assert.equal(proj.worktreesDir, worktreesDir);
  assert.equal(proj.worktrees.length, 2);

  const mainWt = proj.worktrees.find((w) => w.path === repoPath);
  const featWt = proj.worktrees.find((w) => w.path === wtPath);
  assert.ok(mainWt);
  assert.ok(featWt);
  assert.equal(mainWt.isMain, true);
  assert.equal(mainWt.branch, 'main');
  assert.equal(mainWt.dirty, false);
  assert.equal(featWt.isMain, false);
  assert.equal(featWt.branch, 'feat/canvas');
  assert.equal(featWt.dirty, true);
});

test('addRegisteredProject and removeRegisteredProject update config.json without deleting disk files and migrate legacy extraProjectPaths', (t) => {
  const rootDir = makeTempDir('focus-reg-');
  const dataDir = join(rootDir, 'plugin-data');
  const repoA = join(rootDir, 'repo-a');
  const repoB = join(rootDir, 'repo-b');
  const plainDir = join(rootDir, 'not-a-repo');
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  initGitRepoWithCommit(repoA, 'main');
  initGitRepoWithCommit(repoB, 'main');
  mkdirSync(plainDir, { recursive: true });

  assert.throws(() => validateExistingProjectDir(plainDir), /missing \.git/);
  assert.throws(() => validateExistingProjectDir(join(rootDir, 'missing-dir')), /does not exist/);

  // Legacy extraProjectPaths migrates into projects on readConfig.
  writeJsonAtomic(join(dataDir, 'config.json'), {
    rootScanDirs: [rootDir],
    extraProjectPaths: [repoA],
  });
  const migrated = readConfig(dataDir);
  assert.deepEqual(migrated.projects, [repoA]);
  assert.equal(migrated.scanIntervalMs, 20_000);

  // Adding repoB appends it; re-adding is idempotent.
  const added1 = addRegisteredProject(dataDir, repoB);
  assert.equal(added1.projectPath, repoB);
  assert.equal(added1.added, true);
  assert.deepEqual(readConfig(dataDir).projects, [repoA, repoB]);

  const added2 = addRegisteredProject(dataDir, repoB);
  assert.equal(added2.added, false);
  assert.deepEqual(readConfig(dataDir).projects, [repoA, repoB]);

  // Removing repoA updates config.json ONLY and leaves files on disk intact.
  const removed = removeRegisteredProject(dataDir, repoA);
  assert.equal(removed.removed, true);
  assert.deepEqual(readConfig(dataDir).projects, [repoB]);
  assert.equal(existsSync(repoA), true);
  assert.equal(existsSync(join(repoA, 'README.md')), true);
  assert.equal(existsSync(join(repoA, '.git')), true);
});

test('two-speed cache: getTree reuses cached lastWorktreeScanAt while syncTree rescans and reports scanDurationMs', async (t) => {
  const rootDir = makeTempDir('focus-cache-');
  const dataDir = join(rootDir, 'plugin-data');
  const repoPath = join(rootDir, 'cached-repo');
  t.after(() => {
    stopMaintenanceLoop(dataDir);
    rmSync(rootDir, { recursive: true, force: true });
  });

  initGitRepoWithCommit(repoPath, 'main');
  const opts = { dataDir, fetchLiveConversations: async () => [] };

  const addRes = await addProject({ projectPath: repoPath }, opts);
  assert.equal(addRes.ok, true);
  assert.equal(addRes.projectPath, repoPath);
  assert.equal(addRes.tree.projects.length, 1);

  const tree1 = await getTree({}, opts);
  assert.equal(tree1.projects.length, 1);
  assert.equal(tree1.projects[0].worktrees.length, 1);
  const firstScanAt = tree1.lastWorktreeScanAt;
  assert.ok(firstScanAt);

  // Add a worktree out-of-band on disk; fast getTree must hit cache (0 git calls).
  const wtDir = join(rootDir, 'cached-repo.worktrees', 'feat-out-of-band');
  mkdirSync(dirname(wtDir), { recursive: true });
  execFileSync('git', ['-C', repoPath, 'worktree', 'add', '-b', 'feat/out-of-band', wtDir, 'main'], {
    stdio: 'ignore',
  });

  await new Promise((r) => setTimeout(r, 15));

  const tree2 = await getTree({}, opts);
  assert.equal(tree2.lastWorktreeScanAt, firstScanAt);
  assert.equal(tree2.projects[0].worktrees.length, 1);

  // syncTree forces an async rescan, updates lastWorktreeScanAt, and finds the new worktree.
  const synced = await syncTree({}, opts);
  assert.notEqual(synced.lastWorktreeScanAt, firstScanAt);
  assert.equal(typeof synced.scanDurationMs, 'number');
  assert.ok(synced.scanDurationMs >= 0);
  assert.equal(synced.projects[0].worktrees.length, 2);

  // removeProject unregisters from Canvas without touching disk.
  const remRes = await removeProject({ projectPath: repoPath }, opts);
  assert.equal(remRes.ok, true);
  assert.equal(remRes.tree.projects.length, 0);
  assert.equal(existsSync(repoPath), true);
});

test('track-session.mjs writes atomic per-session snapshots and drives red-dot notifications lock-free', async (t) => {
  const rootDir = makeTempDir('focus-hook-');
  const dataDir = join(rootDir, 'plugin-data');
  const repoPath = join(rootDir, 'proj-a');
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  initGitRepoWithCommit(repoPath, 'main');
  addRegisteredProject(dataDir, repoPath);

  const convId = 'conv-101';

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

  const badOut = runHook('{invalid-json', dataDir);
  assert.equal(badOut.trim(), '{}');

  assert.equal(existsSync(join(dataDir, 'state.json')), false);
  const sessionFiles = readdirSync(join(dataDir, 'sessions'));
  assert.deepEqual(sessionFiles, [`${convId}.json`]);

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

  let tree = await buildWorkspaceTree({ dataDir, focusedSessionId: 'other-conv' });
  let session = tree.projects[0].worktrees[0].sessions[0];
  assert.equal(session.id, convId);
  assert.equal(session.visualState, 'running');
  assert.equal(session.hasRedDot, false);
  assert.equal(tree.counts.running, 1);
  assert.equal(tree.counts.unread, 0);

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

  tree = await buildWorkspaceTree({ dataDir, focusedSessionId: 'other-conv' });
  session = tree.projects[0].worktrees[0].sessions[0];
  assert.equal(session.visualState, 'wait');
  assert.equal(session.hasRedDot, true);
  assert.equal(tree.counts.wait, 1);
  assert.equal(tree.counts.unread, 1);

  tree = await buildWorkspaceTree({ dataDir, focusedSessionId: convId });
  session = tree.projects[0].worktrees[0].sessions[0];
  assert.equal(session.visualState, 'active');
  assert.equal(session.hasRedDot, false);
  assert.equal(tree.counts.active, 1);
  assert.equal(tree.counts.unread, 0);

  const readTime = new Date(Date.parse(parsedSnap.lastNotifyAt) + 1000).toISOString();
  markSessionRead(dataDir, convId, readTime);
  assert.equal(readFileSync(sessionFilePath, 'utf-8'), sessionRawBeforeRead);
  assert.equal(existsSync(join(dataDir, 'read-cursors', `${convId}.json`)), true);

  tree = await buildWorkspaceTree({ dataDir, focusedSessionId: 'other-conv' });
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

  assert.deepEqual(
    matchSessionToWorktree({ cwd: '/ws/app/.worktrees/feat-ui/src/components' }, projects),
    { projectId: '/ws/app', worktreeId: 'wt-nested' }
  );

  assert.deepEqual(
    matchSessionToWorktree({ cwd: '/ws/app.worktrees/fix-race/test' }, projects),
    { projectId: '/ws/app', worktreeId: 'wt-sibling' }
  );

  assert.deepEqual(
    matchSessionToWorktree({ cwd: '/ws/app-v2/packages/core' }, projects),
    { projectId: '/ws/app-v2', worktreeId: 'wt-v2' }
  );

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

  assert.equal(deriveAutoName('project', 'Build Focus Canvas Sidecar!'), 'build-focus-canvas-sidecar');
  const projPrompt = buildCreationPrompt({
    target: { kind: 'project', rootDir: '/workspace/projects' },
    intent: 'Build Focus Canvas Sidecar',
    quickResearch: true,
  });
  assert.equal(projPrompt.generatedName, 'build-focus-canvas-sidecar');
  assert.ok(projPrompt.contextLines.some((l) => l === 'Root: /workspace/projects'));
  assert.ok(projPrompt.finalPrompt.startsWith(PSTACK_QUICK_RESEARCH_PREFIX));
  assert.ok(projPrompt.finalPrompt.includes('Root: /workspace/projects'));

  assert.equal(deriveAutoName('worktree', 'Add keyboard navigation'), 'feat/add-keyboard-navigation');
  assert.equal(deriveAutoName('worktree', 'Fix red dot race condition'), 'fix/red-dot-race-condition');
  assert.match(deriveAutoName('worktree', '修复红点同步延迟'), /^fix\/task-[0-9a-f]{6}$/);

  const wtPrompt = buildCreationPrompt({
    target: {
      kind: 'worktree',
      projectName: 'agy-focus',
      projectPath: '/workspace/projects/agy-focus',
      baseBranch: 'main',
      worktreesDir: '/workspace/projects/agy-focus.worktrees',
    },
    intent: 'Add sidebar filter chips',
    quickResearch: false,
  });
  assert.equal(wtPrompt.generatedName, 'feat/add-sidebar-filter-chips');
  assert.ok(wtPrompt.contextLines.includes('Project: agy-focus'));
  assert.ok(wtPrompt.contextLines.includes('Path: /workspace/projects/agy-focus'));
  assert.ok(wtPrompt.contextLines.includes('BaseBranch: main'));
  assert.ok(wtPrompt.contextLines.includes('WorktreesDir: /workspace/projects/agy-focus.worktrees'));
  assert.equal(wtPrompt.finalPrompt.includes(PSTACK_QUICK_RESEARCH_PREFIX), false);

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

test('smart + project action registers existing git repo without spawning a conversation and creates + registers new repo from intent', async (t) => {
  const rootDir = makeTempDir('focus-smart-project-');
  const dataDir = join(rootDir, 'plugin-data');
  const existingRepo = join(rootDir, 'existing-service');
  t.after(() => {
    stopMaintenanceLoop(dataDir);
    rmSync(rootDir, { recursive: true, force: true });
  });

  initGitRepoWithCommit(existingRepo, 'main');
  const opts = { dataDir, dryRun: true, fetchLiveConversations: async () => [] };

  // 1. Existing git repo path registers directly without creating a folder or launching a conversation.
  const entriesBefore = readdirSync(rootDir).sort();
  const regRes = await submitAction(
    {
      kind: 'project',
      target: { rootDir },
      intent: existingRepo,
      quickResearch: true,
    },
    opts
  );
  assert.equal(regRes.ok, true);
  assert.equal(regRes.kind, 'project');
  assert.equal(regRes.mode, 'registered');
  assert.equal(regRes.projectPath, existingRepo);
  assert.equal(regRes.conversationId, null);
  assert.deepEqual(readdirSync(rootDir).sort(), [...entriesBefore, 'plugin-data'].sort());
  assert.deepEqual(readConfig(dataDir).projects, [existingRepo]);

  const treeAfterReg = await getTree({}, opts);
  assert.equal(treeAfterReg.projects.length, 1);
  assert.equal(treeAfterReg.projects[0].path, existingRepo);

  // 2. Natural-language intent creates a git repo, registers it in config.json, and launches Quick research session.
  const createRes = await submitAction(
    {
      kind: 'project',
      target: { rootDir },
      intent: 'Build CLI timer',
      quickResearch: true,
    },
    opts
  );
  assert.equal(createRes.ok, true);
  assert.equal(createRes.kind, 'project');
  assert.equal(createRes.mode, 'created');
  assert.equal(createRes.generatedName, 'build-cli-timer');
  assert.ok(existsSync(join(createRes.created.path, '.git')));
  assert.ok(createRes.prompt.finalPrompt.startsWith(PSTACK_QUICK_RESEARCH_PREFIX));
  assert.ok(createRes.launch.conversationId);
  assert.ok(readConfig(dataDir).projects.includes(createRes.created.path));

  const treeAfterCreate = await getTree({}, opts);
  assert.equal(treeAfterCreate.projects.length, 2);
  const createdProj = treeAfterCreate.projects.find((p) => p.path === createRes.created.path);
  assert.ok(createdProj);
  assert.equal(createdProj.worktrees[0].sessions.length, 1);
  assert.equal(createdProj.worktrees[0].sessions[0].id, createRes.launch.conversationId);
});

test('executeCanvasAction in dryRun mode creates a real worktree, refreshes cache, and binds running session', async (t) => {
  const rootDir = makeTempDir('focus-action-');
  const dataDir = join(rootDir, 'plugin-data');
  const repoPath = join(rootDir, 'my-service');
  t.after(() => {
    stopMaintenanceLoop(dataDir);
    rmSync(rootDir, { recursive: true, force: true });
  });

  initGitRepoWithCommit(repoPath, 'main');
  const opts = { dataDir, dryRun: true, fetchLiveConversations: async () => [] };
  await addProject({ projectPath: repoPath }, opts);

  const worktreesDir = join(rootDir, 'my-service.worktrees');
  const res = await submitAction(
    {
      kind: 'worktree',
      target: {
        projectName: 'my-service',
        projectPath: repoPath,
        baseBranch: 'main',
        worktreesDir,
      },
      intent: 'Fix token refresh bug',
      quickResearch: true,
    },
    opts
  );

  assert.equal(res.ok, true);
  assert.equal(res.generatedName, 'fix/token-refresh-bug');
  assert.equal(res.launch.mode, 'dry-run');
  assert.ok(res.prompt.finalPrompt.startsWith(PSTACK_QUICK_RESEARCH_PREFIX));
  assert.ok(existsSync(join(res.created.path, '.git')));

  const tree = await getTree({}, opts);
  assert.equal(tree.projects.length, 1);
  const newWt = tree.projects[0].worktrees.find((w) => w.path === res.created.path);
  assert.ok(newWt, 'Newly created worktree should be discovered');
  assert.equal(newWt.branch, 'fix/token-refresh-bug');
  assert.equal(newWt.sessions.length, 1);
  assert.equal(newWt.sessions[0].id, res.launch.conversationId);
  assert.equal(newWt.sessions[0].visualState, 'running');

  const readRes = await markRead({ conversationId: res.launch.conversationId }, { dataDir });
  assert.equal(readRes.ok, true);

  // Direct executeCanvasAction also works for session creation.
  const sessRes = await executeCanvasAction({
    kind: 'session',
    target: {
      projectName: 'my-service',
      worktreeName: newWt.name,
      worktreePath: newWt.path,
      branch: newWt.branch,
    },
    intent: 'Inspect refresh retry timing',
    quickResearch: false,
    dataDir,
    dryRun: true,
  });
  assert.equal(sessRes.ok, true);
  assert.equal(sessRes.launch.mode, 'dry-run');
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

test('project-manager prompt defaults, selectedPath existing project + prompt launch, and removeWorktree guards', async (t) => {
  const rootDir = makeTempDir('focus-pm-');
  const dataDir = join(rootDir, 'plugin-data');
  const existingRepo = join(rootDir, 'picked-repo');
  t.after(() => {
    stopMaintenanceLoop(dataDir);
    rmSync(rootDir, { recursive: true, force: true });
  });

  initGitRepoWithCommit(existingRepo, 'main');
  const opts = { dataDir, dryRun: true, fetchLiveConversations: async () => [] };

  // Default skillMode is project-manager (NOT quick-research)
  const pmPrompt = buildCreationPrompt({
    target: { kind: 'project', selectedPath: existingRepo, projectName: 'picked-repo' },
    intent: '重构认证模块并补单测',
  });
  assert.equal(pmPrompt.skillMode, 'project-manager');
  assert.ok(pmPrompt.finalPrompt.startsWith(FOCUS_PROJECT_MANAGER_PREFIX));
  assert.ok(pmPrompt.finalPrompt.includes(`Path: ${existingRepo}`));
  assert.ok(pmPrompt.finalPrompt.includes('Worktree: main'));

  // Picking an existing git repo with empty intent registers only (no session)
  const regOnly = await submitAction(
    {
      kind: 'project',
      target: { kind: 'project', selectedPath: existingRepo, projectName: 'picked-repo' },
      intent: '',
      skillMode: 'project-manager',
    },
    opts
  );
  assert.equal(regOnly.ok, true);
  assert.equal(regOnly.mode, 'registered');
  assert.equal(regOnly.conversationId, null);

  // Picking an existing git repo WITH prompt registers and launches /project-manager session on main worktree
  const regAndLaunch = await submitAction(
    {
      kind: 'project',
      target: { kind: 'project', selectedPath: existingRepo, projectName: 'picked-repo' },
      intent: '梳理项目结构并规划下一个迭代',
      skillMode: 'project-manager',
    },
    opts
  );
  assert.equal(regAndLaunch.ok, true);
  assert.equal(regAndLaunch.mode, 'registered-and-launched');
  assert.equal(regAndLaunch.worktreePath, existingRepo);
  assert.ok(regAndLaunch.conversationId);
  assert.ok(regAndLaunch.prompt.finalPrompt.startsWith(FOCUS_PROJECT_MANAGER_PREFIX));

  const tree = await getTree({}, opts);
  const mainWt = tree.projects[0].worktrees.find((w) => w.path === existingRepo);
  assert.ok(mainWt);
  assert.ok(mainWt.sessions.some((s) => s.id === regAndLaunch.conversationId));

  // removeWorktree removes linked worktree and refuses main worktree
  const createdWt = createWorktree({
    projectPath: existingRepo,
    branchName: 'feat/temp-wt',
    defaultBranch: 'main',
  });
  assert.ok(existsSync(createdWt.path));
  assert.throws(() => removeWorktree({ projectPath: existingRepo, worktreePath: existingRepo }), /main/);
  const removedWt = removeWorktree({ projectPath: existingRepo, worktreePath: createdWt.path });
  assert.equal(removedWt.removed, true);
  assert.equal(existsSync(createdWt.path), false);
});

test('scripts/focus-ctl.mjs performs full deterministic project, worktree, and session CRUD', (t) => {
  const rootDir = makeTempDir('focus-ctl-');
  const dataDir = join(rootDir, 'plugin-data');
  const ctlScript = join(PLUGIN_ROOT, 'scripts', 'focus-ctl.mjs');
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  const runCtl = (...args) =>
    JSON.parse(
      execFileSync('node', [ctlScript, ...args, '--data-dir', dataDir], {
        encoding: 'utf-8',
      })
    );

  const createdProj = runCtl('project', 'create', 'smart-app', '--root', rootDir);
  assert.equal(createdProj.ok, true);
  assert.equal(createdProj.defaultWorktree, 'main');
  const projPath = createdProj.created.path;
  assert.ok(existsSync(join(projPath, '.git')));

  // Make an initial commit so git worktree add has a base commit
  execFileSync('git', ['-C', projPath, 'config', 'user.name', 'Focus Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', projPath, 'config', 'user.email', 'focus@test.local'], { stdio: 'ignore' });
  writeFileSync(join(projPath, 'README.md'), '# smart-app\n', 'utf-8');
  execFileSync('git', ['-C', projPath, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', projPath, 'commit', '-m', 'init'], { stdio: 'ignore' });

  const projList = runCtl('project', 'list');
  assert.deepEqual(projList.projects, [projPath]);

  const wtAdd = runCtl('worktree', 'add', projPath, 'feat/pm-cli', '--base', 'main');
  assert.equal(wtAdd.ok, true);
  const wtPath = wtAdd.worktree.path;

  const wtList = runCtl('worktree', 'list', projPath);
  assert.equal(wtList.worktrees.length, 2);

  const sessCreate = runCtl(
    'session',
    'create',
    wtPath,
    'Implement CRUD endpoint',
    '--title',
    'CRUD task',
    '--dry-run'
  );
  assert.equal(sessCreate.ok, true);
  assert.ok(sessCreate.launch.conversationId);

  const sessList = runCtl('session', 'list', '--project', projPath);
  assert.equal(sessList.sessions.length, 1);
  assert.equal(sessList.sessions[0].id, sessCreate.launch.conversationId);

  const sessRead = runCtl('session', 'read', sessCreate.launch.conversationId);
  assert.equal(sessRead.ok, true);

  const wtRemove = runCtl('worktree', 'remove', projPath, wtPath);
  assert.equal(wtRemove.ok, true);
  assert.equal(wtRemove.removed, true);

  const projRemove = runCtl('project', 'remove', projPath);
  assert.equal(projRemove.ok, true);
  assert.equal(projRemove.removed, true);
  assert.equal(existsSync(projPath), true);
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import {
  FOCUS_PROJECT_MANAGER_PREFIX,
  PSTACK_QUICK_RESEARCH_PREFIX,
} from '../shared/prompt-builder.mjs';
import { startStandaloneServer } from '../standalone.mjs';

async function postJson(baseUrl, pathname, body) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
}

function initTempGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Focus Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@focus.local'], { stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Extra Repo\n', 'utf-8');
  execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

test('standalone server serves frontend, shared modules, red-dot read flow, project add/remove, sync, and dry-run actions in demo mode', async (t) => {
  const srv = await startStandaloneServer({
    port: 0,
    demo: true,
    dryRun: true,
    pickDirectoryNative: async () => ({
      ok: true,
      cancelled: false,
      path: '/tmp/mock-picked-repo',
      isGitRepo: true,
      name: 'mock-picked-repo',
    }),
  });
  t.after(async () => {
    await srv.close();
  });

  // 1. Static frontend, sidecar preload bridge, classic app bundle & shared ES modules
  const indexRes = await fetch(`${srv.url}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get('content-type') || '', /text\/html/);
  const indexHtml = await indexRes.text();
  assert.ok(indexHtml.includes('<script src="/preload.js"></script>'));
  assert.ok(indexHtml.includes('<script src="/app.js"></script>'));
  assert.ok(!indexHtml.includes('type="module"'));

  const preloadRes = await fetch(`${srv.url}/preload.js`);
  assert.equal(preloadRes.status, 200);
  assert.match(preloadRes.headers.get('content-type') || '', /javascript/);

  const cssRes = await fetch(`${srv.url}/styles.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type') || '', /text\/css/);

  const appRes = await fetch(`${srv.url}/app.js`);
  assert.equal(appRes.status, 200);
  assert.match(appRes.headers.get('content-type') || '', /javascript/);
  const appCode = await appRes.text();
  assert.doesNotThrow(() => new vm.Script(appCode, { filename: 'app.js' }));
  assert.ok(appCode.includes('deriveHasRedDot'));
  assert.ok(appCode.includes('buildCreationPrompt'));

  const domainRes = await fetch(`${srv.url}/shared/domain.mjs`);
  assert.equal(domainRes.status, 200);
  assert.match(domainRes.headers.get('content-type') || '', /javascript/);
  assert.ok((await domainRes.text()).includes('export function deriveHasRedDot'));

  const builderRes = await fetch(`${srv.url}/shared/prompt-builder.mjs`);
  assert.equal(builderRes.status, 200);
  assert.match(builderRes.headers.get('content-type') || '', /javascript/);
  assert.ok((await builderRes.text()).includes('export const PSTACK_QUICK_RESEARCH_PREFIX'));

  // 2. POST /api/tree verifies 3 registered demo repos, 4 worktrees, and waiting session hasRedDot === true
  const tree1 = await postJson(srv.url, '/api/tree', {});
  assert.equal(tree1.status, 200);
  assert.equal(tree1.json.projects.length, 3);
  assert.ok(tree1.json.lastWorktreeScanAt);
  assert.equal(typeof tree1.json.scanDurationMs, 'number');
  const totalWorktrees = tree1.json.projects.reduce((sum, p) => sum + p.worktrees.length, 0);
  assert.equal(totalWorktrees, 4);

  const allSessions1 = tree1.json.projects.flatMap((p) =>
    p.worktrees.flatMap((wt) => wt.sessions.map((s) => ({ project: p, worktree: wt, session: s })))
  );
  const waitingEntry = allSessions1.find(
    (entry) => entry.session.visualState === 'wait' && entry.session.hasRedDot === true
  );
  assert.ok(waitingEntry, 'Demo tree must contain a waiting session with hasRedDot === true');
  assert.ok(tree1.json.counts.unread >= 1);

  // 3. POST /api/sync forces async scan and reports scanDurationMs
  await new Promise((r) => setTimeout(r, 10));
  const syncRes = await postJson(srv.url, '/api/sync', {});
  assert.equal(syncRes.status, 200);
  assert.notEqual(syncRes.json.lastWorktreeScanAt, tree1.json.lastWorktreeScanAt);
  assert.equal(typeof syncRes.json.scanDurationMs, 'number');
  assert.ok(syncRes.json.scanDurationMs >= 0);

  // 4. POST /api/projects/add and /api/projects/remove manage registered repos without touching disk
  const extraRepo = join(srv.projectsRoot, 'extra-cli');
  initTempGitRepo(extraRepo);

  const notGitDir = join(srv.projectsRoot, 'plain-folder');
  mkdirSync(notGitDir, { recursive: true });
  const badAddRes = await postJson(srv.url, '/api/projects/add', { projectPath: notGitDir });
  assert.equal(badAddRes.status, 400);

  const addRes = await postJson(srv.url, '/api/projects/add', { projectPath: extraRepo });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.json.ok, true);
  assert.equal(addRes.json.projectPath, extraRepo);
  assert.equal(addRes.json.tree.projects.length, 4);

  const removeRes = await postJson(srv.url, '/api/projects/remove', { projectPath: extraRepo });
  assert.equal(removeRes.status, 200);
  assert.equal(removeRes.json.ok, true);
  assert.equal(removeRes.json.tree.projects.length, 3);
  assert.equal(existsSync(join(extraRepo, 'README.md')), true);

  // 5. POST /api/actions with kind='project' and existing git repo path registers directly
  const regAction = await postJson(srv.url, '/api/actions', {
    kind: 'project',
    target: { kind: 'project', rootDir: srv.projectsRoot },
    intent: extraRepo,
  });
  assert.equal(regAction.status, 200);
  assert.equal(regAction.json.ok, true);
  assert.equal(regAction.json.mode, 'registered');
  assert.equal(regAction.json.projectPath, extraRepo);
  assert.equal(regAction.json.conversationId, null);

  const afterRegTree = await postJson(srv.url, '/api/tree', {});
  assert.equal(afterRegTree.json.projects.length, 4);

  // Cleanly remove extraRepo again before remaining checks
  await postJson(srv.url, '/api/projects/remove', { projectPath: extraRepo });

  // 6. POST /api/sessions/read clears red dot on next POST /api/tree
  const readRes = await postJson(srv.url, '/api/sessions/read', {
    conversationId: waitingEntry.session.id,
  });
  assert.equal(readRes.status, 200);
  assert.equal(readRes.json.ok, true);
  assert.equal(readRes.json.cursor.conversationId, waitingEntry.session.id);

  const tree2 = await postJson(srv.url, '/api/tree', {});
  assert.equal(tree2.status, 200);
  const refreshedWaiting = tree2.json.projects
    .flatMap((p) => p.worktrees.flatMap((wt) => wt.sessions))
    .find((s) => s.id === waitingEntry.session.id);
  assert.ok(refreshedWaiting);
  assert.equal(refreshedWaiting.hasRedDot, false);

  // 7. POST /api/actions launches a new session with Quick research prefix and appears running in tree
  const targetProject = waitingEntry.project;
  const targetWt = waitingEntry.worktree;
  const actionRes = await postJson(srv.url, '/api/actions', {
    kind: 'session',
    target: {
      kind: 'session',
      projectId: targetProject.id,
      projectName: targetProject.name,
      worktreeId: targetWt.id,
      worktreeName: targetWt.name,
      worktreePath: targetWt.path,
      branch: targetWt.branch,
    },
    intent: 'Verify red-dot hover polish',
    quickResearch: true,
  });
  assert.equal(actionRes.status, 200);
  assert.equal(actionRes.json.ok, true);
  assert.ok(actionRes.json.prompt.finalPrompt.startsWith(PSTACK_QUICK_RESEARCH_PREFIX));
  const createdConvId = actionRes.json.launch.conversationId;
  assert.ok(createdConvId);

  const tree3 = await postJson(srv.url, '/api/tree', {});
  const targetWtAfter = tree3.json.projects
    .find((p) => p.id === targetProject.id)
    ?.worktrees.find((w) => w.id === targetWt.id);
  const newSession = targetWtAfter?.sessions.find((s) => s.id === createdConvId);
  assert.ok(newSession, 'Newly launched session should appear in target worktree');
  assert.equal(newSession.visualState, 'running');
  assert.equal(newSession.hasRedDot, false);

  // 8. POST /api/actions for worktree creates a real temp worktree and running session inside demo dir
  const wtAction = await postJson(srv.url, '/api/actions', {
    kind: 'worktree',
    target: {
      kind: 'worktree',
      projectId: targetProject.id,
      projectName: targetProject.name,
      projectPath: targetProject.path,
      baseBranch: targetProject.defaultBranch,
      worktreesDir: targetProject.worktreesDir,
    },
    intent: 'Fix hover gap alignment',
    quickResearch: true,
  });
  assert.equal(wtAction.status, 200);
  assert.equal(wtAction.json.ok, true);
  assert.equal(wtAction.json.generatedName, 'fix/hover-gap-alignment');
  assert.ok(existsSync(wtAction.json.created.path));

  // 9. Error boundaries: malformed JSON returns 400 and unknown API returns 404
  const badJsonRes = await fetch(`${srv.url}/api/sessions/read`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{bad-json',
  });
  assert.equal(badJsonRes.status, 400);

  const notFoundRes = await fetch(`${srv.url}/api/does-not-exist`, { method: 'POST' });
  assert.equal(notFoundRes.status, 404);

  // 10. POST /api/pick-directory and /api/worktrees/remove + default /project-manager skillMode
  const pickRes = await postJson(srv.url, '/api/pick-directory', {});
  assert.equal(pickRes.status, 200);
  assert.equal(pickRes.json.ok, true);
  assert.equal(pickRes.json.path, '/tmp/mock-picked-repo');
  assert.equal(pickRes.json.isGitRepo, true);

  const pmSessionAction = await postJson(srv.url, '/api/actions', {
    kind: 'session',
    target: {
      kind: 'session',
      projectId: targetProject.id,
      projectName: targetProject.name,
      worktreeId: targetWt.id,
      worktreeName: targetWt.name,
      worktreePath: targetWt.path,
      branch: targetWt.branch,
    },
    intent: 'Scaffold new API router',
    skillMode: 'project-manager',
  });
  assert.equal(pmSessionAction.status, 200);
  assert.ok(pmSessionAction.json.prompt.finalPrompt.startsWith(FOCUS_PROJECT_MANAGER_PREFIX));

  const rmWtRes = await postJson(srv.url, '/api/worktrees/remove', {
    projectPath: targetProject.path,
    worktreePath: wtAction.json.created.path,
  });
  assert.equal(rmWtRes.status, 200);
  assert.equal(rmWtRes.json.ok, true);
  assert.equal(rmWtRes.json.removed, true);
  assert.equal(existsSync(wtAction.json.created.path), false);
});

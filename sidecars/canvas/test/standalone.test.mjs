import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { PSTACK_QUICK_RESEARCH_PREFIX } from '../shared/prompt-builder.mjs';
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

test('standalone server serves frontend, shared modules, red-dot read flow, and dry-run actions in demo mode', async (t) => {
  const srv = await startStandaloneServer({ port: 0, demo: true, dryRun: true });
  t.after(async () => {
    await srv.close();
  });

  // 1. Static frontend & shared ES modules
  const indexRes = await fetch(`${srv.url}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get('content-type') || '', /text\/html/);
  const indexHtml = await indexRes.text();
  assert.ok(indexHtml.includes('<script type="module" src="./app.js">'));

  const cssRes = await fetch(`${srv.url}/styles.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type') || '', /text\/css/);

  const appRes = await fetch(`${srv.url}/app.js`);
  assert.equal(appRes.status, 200);
  assert.match(appRes.headers.get('content-type') || '', /javascript/);

  const domainRes = await fetch(`${srv.url}/shared/domain.mjs`);
  assert.equal(domainRes.status, 200);
  assert.match(domainRes.headers.get('content-type') || '', /javascript/);
  assert.ok((await domainRes.text()).includes('export function deriveHasRedDot'));

  const builderRes = await fetch(`${srv.url}/shared/prompt-builder.mjs`);
  assert.equal(builderRes.status, 200);
  assert.match(builderRes.headers.get('content-type') || '', /javascript/);
  assert.ok((await builderRes.text()).includes('export const PSTACK_QUICK_RESEARCH_PREFIX'));

  // 2. POST /api/tree verifies 3 demo repos, 4 worktrees, and waiting session hasRedDot === true
  const tree1 = await postJson(srv.url, '/api/tree', {});
  assert.equal(tree1.status, 200);
  assert.equal(tree1.json.projects.length, 3);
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

  // 3. POST /api/sessions/read clears red dot on next POST /api/tree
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

  // 4. POST /api/actions launches a new session with Quick research prefix and appears running in tree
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

  // 5. POST /api/actions for worktree creates a real temp worktree and running session inside demo dir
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

  // 6. Error boundaries: malformed JSON returns 400 and unknown API returns 404
  const badJsonRes = await fetch(`${srv.url}/api/sessions/read`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{bad-json',
  });
  assert.equal(badJsonRes.status, 400);

  const notFoundRes = await fetch(`${srv.url}/api/does-not-exist`, { method: 'POST' });
  assert.equal(notFoundRes.status, 404);
});

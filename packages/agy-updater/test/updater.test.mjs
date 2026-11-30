import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  applyUpdate,
  checkForUpdate,
  detectAffectedPlugins,
  dismissUpdate,
  inspectLocalRepo,
  resolveRepoContext,
} from '../index.mjs';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('agy-updater shared monorepo engine', () => {
  let tmpRoot;
  let bareRemote;
  let workCopy;
  let authorCopy;
  let cacheDir;
  let symlinkDir;

  before(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'agy-updater-test-'));
    bareRemote = path.join(tmpRoot, 'remote.git');
    workCopy = path.join(tmpRoot, 'agy-moyu');
    authorCopy = path.join(tmpRoot, 'author');
    cacheDir = path.join(tmpRoot, 'cache');
    symlinkDir = path.join(tmpRoot, 'linked-pstack');

    git(['init', '--bare', '-b', 'main', bareRemote], tmpRoot);
    git(['clone', bareRemote, workCopy], tmpRoot);
    git(['config', 'user.name', 'tester'], workCopy);
    git(['config', 'user.email', 'tester@example.com'], workCopy);

    mkdirSync(path.join(workCopy, 'plugins', 'pstack'), { recursive: true });
    mkdirSync(path.join(workCopy, 'plugins', 'pele'), { recursive: true });
    writeFileSync(
      path.join(workCopy, 'registry.json'),
      JSON.stringify(
        {
          name: 'agy-moyu',
          version: '1.0.0',
          repository: 'https://github.com/xianxianxianyu/agy-moyu',
          plugins: [
            { id: 'pstack', path: 'plugins/pstack', installDir: 'pstack' },
            { id: 'pele', path: 'plugins/pele', installDir: 'pele' },
          ],
        },
        null,
        2
      )
    );
    writeFileSync(
      path.join(workCopy, 'plugins', 'pstack', 'plugin.json'),
      JSON.stringify({ name: 'pstack', version: '1.3.0' })
    );
    writeFileSync(
      path.join(workCopy, 'plugins', 'pele', 'plugin.json'),
      JSON.stringify({ name: 'pele', version: '0.1.0' })
    );
    git(['add', '-A'], workCopy);
    git(['commit', '-m', 'chore: initial suite'], workCopy);
    git(['push', '-u', 'origin', 'main'], workCopy);

    // Symlink simulating ~/.gemini/config/plugins/pstack -> agy-moyu/plugins/pstack
    symlinkSync(path.join(workCopy, 'plugins', 'pstack'), symlinkDir);

    // Separate author clone that pushes an upstream update
    git(['clone', bareRemote, authorCopy], tmpRoot);
    git(['config', 'user.name', 'author'], authorCopy);
    git(['config', 'user.email', 'author@example.com'], authorCopy);
  });

  after(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('resolves monorepo root even through a plugin symlink', async () => {
    const ctx = resolveRepoContext(symlinkDir);
    assert.equal(ctx.isSuite, true);
    assert.equal(ctx.activePluginId, 'pstack');
    assert.equal(ctx.suiteRoot, workCopy);
    assert.equal(ctx.repoRoot, workCopy);

    const local = await inspectLocalRepo(symlinkDir);
    assert.equal(local.isGitRepo, true);
    assert.equal(local.isDirty, false);
    assert.equal(local.localVersion, '1.3.0');
  });

  it('detects affected plugins from changed file paths', () => {
    const registry = {
      plugins: [
        { id: 'focus', path: 'plugins/focus' },
        { id: 'pstack', path: 'plugins/pstack' },
        { id: 'pele', path: 'plugins/pele' },
      ],
    };
    const affected = detectAffectedPlugins(
      ['plugins/pele/dist/app.html', 'plugins/focus/hooks/track.mjs', 'README.md'],
      registry
    );
    assert.deepEqual(affected.sort(), ['focus', 'pele']);
  });

  it('reports up-to-date, detects remote commit, guards dirty tree, and applies ff-only update', async () => {
    const up = await checkForUpdate({ targetPath: symlinkDir, cacheDir, force: true });
    assert.equal(up.status, 'up-to-date');
    assert.equal(up.hasUpdate, false);

    // Author pushes a new commit touching plugins/pele
    writeFileSync(path.join(authorCopy, 'plugins', 'pele', 'dist-note.txt'), 'v2\n');
    git(['add', '-A'], authorCopy);
    git(['commit', '-m', 'feat(pele): update dist'], authorCopy);
    git(['push', 'origin', 'main'], authorCopy);

    const avail = await checkForUpdate({ targetPath: symlinkDir, cacheDir, force: true });
    assert.equal(avail.status, 'update-available');
    assert.equal(avail.hasUpdate, true);
    assert.equal(avail.canAutoUpdate, true);

    // Dismiss works and persists
    dismissUpdate({ target: avail.remoteSha, cacheDir });
    const cached = await checkForUpdate({ targetPath: symlinkDir, cacheDir, force: false });
    assert.equal(cached.fromCache, true);
    assert.equal(cached.dismissed, true);

    // Dirty tree blocks applyUpdate
    writeFileSync(path.join(workCopy, 'dirty.tmp'), 'dirty');
    await assert.rejects(() => applyUpdate({ targetPath: symlinkDir, cacheDir }), /未提交改动/);
    rmSync(path.join(workCopy, 'dirty.tmp'));

    // Clean tree applies ff-only update and identifies affected plugin
    const applied = await applyUpdate({ targetPath: symlinkDir, cacheDir });
    assert.equal(applied.ok, true);
    assert.equal(applied.updated, true);
    assert.deepEqual(applied.affectedPlugins, ['pele']);
  });
});

#!/usr/bin/env node
/**
 * Unified release & push gate for agy-moyu.
 *
 * Usage:
 *   node scripts/release.mjs --dry-run
 *   node scripts/release.mjs --bump=patch [--push]
 *   node scripts/release.mjs --bump=minor --push
 *
 * Workflow:
 * 1. Verifies clean working tree (unless --dry-run).
 * 2. Runs full suite health check & zero-dep tests (`doctor.mjs --test`).
 * 3. Detects plugins modified since the latest `v*` tag (or all if no tag yet).
 * 4. Bumps suite version in `registry.json` & `package.json` plus changed `plugins/<id>/plugin.json`.
 * 5. Creates a release commit + annotated `v<version>` tag and pushes when `--push` is passed.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectAffectedPlugins } from '../packages/agy-updater/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function run(cmd, args, capture = false) {
  return execFileSync(cmd, args, {
    cwd: repoRoot,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

function bumpSemver(version, level) {
  const parts = String(version || '0.0.0')
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  while (parts.length < 3) parts.push(0);
  if (level === 'major') return `${parts[0] + 1}.0.0`;
  if (level === 'minor') return `${parts[0]}.${parts[1] + 1}.0`;
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
}

function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const shouldPush = argv.includes('--push');
  const bumpArg = argv.find((a) => a.startsWith('--bump='));
  const bumpLevel = bumpArg ? bumpArg.slice('--bump='.length) : 'patch';
  if (!['patch', 'minor', 'major'].includes(bumpLevel)) {
    console.error(`Invalid --bump value: ${bumpLevel}. Expected patch | minor | major.`);
    process.exit(1);
  }

  const dirty = run('git', ['status', '--porcelain'], true).trim();
  if (dirty && !dryRun) {
    console.error('[release] Working tree is dirty. Commit or stash changes before releasing.');
    process.exit(1);
  }

  // Guard: ensure pre-bundled pele dist artifacts are not older than pele source commits
  const peleSrcTime = Number(
    run('git', ['log', '-1', '--format=%ct', '--', 'plugins/pele/app', 'plugins/pele/server'], true).trim() || 0
  );
  const peleDistTime = Number(
    run('git', ['log', '-1', '--format=%ct', '--', 'plugins/pele/dist/server.mjs', 'plugins/pele/dist/app.html'], true).trim() || 0
  );
  if (peleSrcTime > peleDistTime) {
    console.error(
      '[release] plugins/pele source has newer commits than plugins/pele/dist/. Run `cd plugins/pele && npm ci && npm run build` and commit dist/ before releasing.'
    );
    process.exit(1);
  }

  console.log('[release] Running doctor + full test suite...');
  run(process.execPath, [path.join(repoRoot, 'scripts', 'doctor.mjs'), '--test']);

  const registryPath = path.join(repoRoot, 'registry.json');
  const pkgPath = path.join(repoRoot, 'package.json');
  const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));

  let lastTag = '';
  try {
    lastTag = run('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'], true).trim();
  } catch {
    lastTag = '';
  }

  let changedFiles = [];
  if (lastTag) {
    const out = run('git', ['diff', '--name-only', `${lastTag}..HEAD`], true).trim();
    changedFiles = out ? out.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  }

  const affectedIds = lastTag
    ? detectAffectedPlugins(changedFiles, registry)
    : registry.plugins.map((p) => p.id);

  const nextSuiteVersion = bumpSemver(registry.version, bumpLevel);
  console.log(`[release] Last tag: ${lastTag || '(none)'}`);
  console.log(`[release] Suite version: ${registry.version} -> ${nextSuiteVersion}`);
  console.log(`[release] Affected plugins: ${affectedIds.length ? affectedIds.join(', ') : '(root/shared only)'}`);

  const updates = [];
  for (const id of affectedIds) {
    const plugin = registry.plugins.find((p) => p.id === id);
    if (!plugin) continue;
    const manifestPath = path.join(repoRoot, plugin.path, 'plugin.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const nextPluginVersion = bumpSemver(manifest.version || '0.1.0', bumpLevel);
    updates.push({ id, manifestPath, manifest, from: manifest.version, to: nextPluginVersion });
    console.log(`  - ${id}: ${manifest.version} -> ${nextPluginVersion}`);
  }

  if (dryRun) {
    console.log('[release] Dry-run complete. No files modified.');
    return;
  }

  registry.version = nextSuiteVersion;
  pkg.version = nextSuiteVersion;
  writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n', 'utf8');
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

  const filesToStage = ['registry.json', 'package.json'];
  for (const u of updates) {
    u.manifest.version = u.to;
    writeFileSync(u.manifestPath, JSON.stringify(u.manifest, null, 2) + '\n', 'utf8');
    filesToStage.push(path.relative(repoRoot, u.manifestPath));
  }

  const tagName = `v${nextSuiteVersion}`;
  const scopeNote = affectedIds.length ? ` (${affectedIds.join(', ')})` : '';
  run('git', ['add', ...filesToStage]);
  run('git', ['commit', '-m', `chore(release): ${tagName}${scopeNote}`]);
  run('git', ['tag', '-a', tagName, '-m', `Release ${tagName}${scopeNote}`]);
  console.log(`[release] Created commit and tag ${tagName}.`);

  if (shouldPush) {
    run('git', ['push', 'origin', registry.branch || 'main', '--follow-tags']);
    console.log(`[release] Pushed ${registry.branch || 'main'} and tag ${tagName} to origin.`);
  } else {
    console.log(`[release] Run \`git push origin ${registry.branch || 'main'} --follow-tags\` (or pass --push) to publish.`);
  }
}

main();

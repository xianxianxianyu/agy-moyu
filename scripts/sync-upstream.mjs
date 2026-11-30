#!/usr/bin/env node
/**
 * Sync one or all plugins from their legacy standalone upstream GitHub repos
 * into agy-moyu/plugins/<id> via `git subtree pull`.
 *
 * Ideal during transition when another machine/agent finishes editing e.g. `agy-focus`
 * and pushes to `https://github.com/xianxianxianyu/agy-focus`:
 *
 *   node scripts/sync-upstream.mjs focus
 *   node scripts/sync-upstream.mjs focus --push
 *   node scripts/sync-upstream.mjs all --push
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: repoRoot,
    stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

function main() {
  const rawArgs = process.argv.slice(2);
  const flags = new Set(rawArgs.filter((a) => a.startsWith('--')));
  const targets = rawArgs.filter((a) => !a.startsWith('--'));
  const shouldPush = flags.has('--push');
  const skipTest = flags.has('--no-test');
  const dryRun = flags.has('--dry-run');

  const registry = JSON.parse(readFileSync(path.join(repoRoot, 'registry.json'), 'utf8'));
  const chosen =
    targets.length === 0 || targets.includes('all')
      ? registry.plugins
      : registry.plugins.filter((p) => targets.includes(p.id));

  if (chosen.length === 0) {
    console.error(`Unknown plugin target(s): ${targets.join(', ')}. Valid: ${registry.plugins.map((p) => p.id).join(', ')}, all`);
    process.exit(1);
  }

  const dirty = run('git', ['status', '--porcelain'], { capture: true }).trim();
  if (dirty && !dryRun) {
    console.error('[sync-upstream] Working tree is dirty. Commit or stash changes before syncing.');
    process.exit(1);
  }

  for (const plugin of chosen) {
    if (!plugin.upstream?.url) {
      console.log(`[sync-upstream] Skipping ${plugin.id} (no upstream configured).`);
      continue;
    }
    const branch = plugin.upstream.branch || 'main';
    const cmdArgs = [
      'subtree',
      'pull',
      `--prefix=${plugin.path}`,
      plugin.upstream.url,
      branch,
      '-m',
      `chore(${plugin.id}): sync latest ${branch} from ${plugin.upstream.url}`,
    ];
    console.log(`[sync-upstream] ${dryRun ? '(dry-run) ' : ''}git ${cmdArgs.join(' ')}`);
    if (!dryRun) {
      run('git', cmdArgs);
    }
  }

  if (!dryRun && !skipTest) {
    console.log('[sync-upstream] Running suite verification tests...');
    run(process.execPath, [path.join(repoRoot, 'scripts', 'doctor.mjs'), '--test']);
  }

  if (!dryRun && shouldPush) {
    console.log('[sync-upstream] Pushing agy-moyu to origin main...');
    run('git', ['push', 'origin', registry.branch || 'main']);
  }
}

main();

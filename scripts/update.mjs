#!/usr/bin/env node
/**
 * Unified CLI update checker & safe ff-only updater for agy-moyu.
 *
 * Usage:
 *   node scripts/update.mjs --check [--force]
 *   node scripts/update.mjs [--apply] [--no-sync]
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyUpdate, checkForUpdate } from '../packages/agy-updater/index.mjs';
import { installSuitePlugins } from './install.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

async function main() {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has('--check');
  const force = args.has('--force') || checkOnly;
  const syncLinks = !args.has('--no-sync');

  const status = await checkForUpdate({ targetPath: repoRoot, force });
  if (!status.ok) {
    console.error(`[agy-moyu update] Check failed: ${status.error}`);
    process.exit(1);
  }

  console.log(
    `[agy-moyu] branch=${status.branch} local=${status.localShortSha || status.suiteVersion} remote=${status.remoteShortSha || status.remoteVersion} status=${status.status}`
  );

  if (status.affectedPlugins?.length) {
    console.log(`  Affected plugins: ${status.affectedPlugins.join(', ')}`);
  }
  if (status.commits?.length) {
    console.log('  Incoming commits:');
    for (const c of status.commits.slice(0, 8)) {
      console.log(`    - ${c.shortSha} ${c.message}`);
    }
  }

  if (checkOnly) {
    return;
  }

  if (!status.hasUpdate) {
    console.log('[agy-moyu update] Already up to date.');
    return;
  }

  if (!status.canAutoUpdate) {
    console.error(
      status.isDirty
        ? `[agy-moyu update] Working tree has ${status.dirtyFilesCount} uncommitted change(s). Commit or stash before updating.`
        : `[agy-moyu update] Cannot fast-forward (status=${status.status}). Resolve manually.`
    );
    process.exit(1);
  }

  const applied = await applyUpdate({ targetPath: repoRoot });
  console.log(
    `[agy-moyu update] Updated ${applied.beforeShortSha} -> ${applied.afterShortSha} (${applied.changedFiles.length} file(s))`
  );
  if (applied.affectedPlugins.length) {
    console.log(`  Updated plugins: ${applied.affectedPlugins.join(', ')}`);
  }
  if (syncLinks) {
    const { actions } = installSuitePlugins({
      dryRun: false,
      force: false,
      sync: true,
      only: null,
      pluginsDir: path.join(process.env.HOME || '', '.gemini', 'config', 'plugins'),
    });
    const linked = actions.filter((a) => a.status === 'linked');
    if (linked.length) {
      console.log(`  Synced new plugin links: ${linked.map((a) => a.id).join(', ')}`);
    }
  }
  if (applied.requiresRestart) {
    console.log('  Note: Sidecar or MCP server files changed — refresh MCP / reload sidecar panel to apply.');
  }
}

main().catch((err) => {
  console.error('[agy-moyu update] Error:', err?.message || err);
  process.exit(1);
});

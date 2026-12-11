#!/usr/bin/env node
/**
 * Link plugins from agy-moyu/plugins/* into ~/.gemini/config/plugins/*.
 *
 * Usage:
 *   node scripts/install.mjs [--dry-run] [--force] [--sync] [--only=focus,pstack,pele] [--plugins-dir=...]
 *
 * Safety:
 * - Never deletes real (non-symlink) directories in ~/.gemini/config/plugins/.
 * - With --sync, only creates missing links and never overwrites existing symlinks pointing elsewhere.
 * - With --force, repoints existing symlinks (e.g. from legacy /data/Project/agy-focus) to agy-moyu/plugins/*.
 */

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    force: false,
    sync: false,
    only: null,
    noBin: false,
    pluginsDir: path.join(os.homedir(), '.gemini', 'config', 'plugins'),
    binDir: path.resolve(process.env.AGY_MOYU_BIN_DIR || path.join(os.homedir(), '.local', 'bin')),
  };
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--sync') opts.sync = true;
    else if (arg === '--no-bin') opts.noBin = true;
    else if (arg.startsWith('--only=')) {
      opts.only = new Set(
        arg
          .slice('--only='.length)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      );
    } else if (arg.startsWith('--plugins-dir=')) {
      opts.pluginsDir = path.resolve(arg.slice('--plugins-dir='.length));
    } else if (arg.startsWith('--bin-dir=')) {
      opts.binDir = path.resolve(arg.slice('--bin-dir='.length));
    }
  }
  return opts;
}

export function installSuitePlugins(opts = parseArgs(process.argv.slice(2))) {
  const registry = JSON.parse(readFileSync(path.join(repoRoot, 'registry.json'), 'utf8'));
  const selected = registry.plugins.filter((p) => !opts.only || opts.only.has(p.id) || opts.only.has(p.installDir));

  if (!opts.dryRun) {
    mkdirSync(opts.pluginsDir, { recursive: true });
  }

  const actions = [];

  for (const plugin of selected) {
    const src = path.join(repoRoot, plugin.path);
    const dest = path.join(opts.pluginsDir, plugin.installDir || plugin.id);

    if (!existsSync(src)) {
      actions.push({ id: plugin.id, status: 'error', message: `Missing source dir: ${src}` });
      continue;
    }

    let stat = null;
    try {
      stat = lstatSync(dest);
    } catch {
      stat = null;
    }

    if (!stat) {
      if (!opts.dryRun) symlinkSync(src, dest);
      actions.push({
        id: plugin.id,
        status: opts.dryRun ? 'would-link' : 'linked',
        message: `${dest} -> ${src}`,
      });
      continue;
    }

    if (!stat.isSymbolicLink()) {
      actions.push({
        id: plugin.id,
        status: 'skipped-dir',
        message: `${dest} is a real directory (not a symlink); left untouched`,
      });
      continue;
    }

    const currentTarget = path.resolve(path.dirname(dest), readlinkSync(dest));
    if (currentTarget === src) {
      actions.push({ id: plugin.id, status: 'ok', message: `Already linked: ${dest} -> ${src}` });
      continue;
    }

    if (opts.force && !opts.sync) {
      if (!opts.dryRun) {
        unlinkSync(dest);
        symlinkSync(src, dest);
      }
      actions.push({
        id: plugin.id,
        status: opts.dryRun ? 'would-relink' : 'relinked',
        message: `${dest}: ${currentTarget} -> ${src}`,
      });
    } else {
      actions.push({
        id: plugin.id,
        status: 'skipped-other-link',
        message: `${dest} currently points to ${currentTarget} (pass --force to switch to agy-moyu)`,
      });
    }
  }

  return { opts, actions };
}

export function installCliBins(opts = {}) {
  const binDir = opts.binDir
    ? path.resolve(opts.binDir)
    : path.resolve(process.env.AGY_MOYU_BIN_DIR || path.join(os.homedir(), '.local', 'bin'));
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);
  const sync = Boolean(opts.sync);
  const cliSrc = path.join(repoRoot, 'scripts', 'agy-moyu.mjs');

  if (!existsSync(cliSrc)) {
    return [{ id: 'cli', status: 'error', message: `Missing CLI entrypoint: ${cliSrc}` }];
  }

  if (!dryRun) {
    mkdirSync(binDir, { recursive: true });
    chmodSync(cliSrc, 0o755);
  }

  const actions = [];
  for (const binName of ['agy-moyu', 'moyu']) {
    const dest = path.join(binDir, binName);
    let stat = null;
    try {
      stat = lstatSync(dest);
    } catch {
      stat = null;
    }

    if (!stat) {
      if (!dryRun) symlinkSync(cliSrc, dest);
      actions.push({
        id: `bin:${binName}`,
        status: dryRun ? 'would-link' : 'linked',
        message: `${dest} -> ${cliSrc}`,
      });
      continue;
    }

    if (!stat.isSymbolicLink()) {
      actions.push({
        id: `bin:${binName}`,
        status: 'skipped-file',
        message: `${dest} is a real file (not a symlink); left untouched`,
      });
      continue;
    }

    const currentTarget = path.resolve(path.dirname(dest), readlinkSync(dest));
    if (currentTarget === cliSrc) {
      actions.push({ id: `bin:${binName}`, status: 'ok', message: `Already linked: ${dest} -> ${cliSrc}` });
      continue;
    }

    if (force && !sync) {
      if (!dryRun) {
        unlinkSync(dest);
        symlinkSync(cliSrc, dest);
      }
      actions.push({
        id: `bin:${binName}`,
        status: dryRun ? 'would-relink' : 'relinked',
        message: `${dest}: ${currentTarget} -> ${cliSrc}`,
      });
    } else {
      actions.push({
        id: `bin:${binName}`,
        status: 'skipped-other-link',
        message: `${dest} currently points to ${currentTarget} (pass --force to switch to agy-moyu)`,
      });
    }
  }

  return actions;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { opts, actions } = installSuitePlugins();
  const binActions = opts.noBin ? [] : installCliBins(opts);
  const allActions = [...actions, ...binActions];
  const header = opts.dryRun ? '[agy-moyu install --dry-run]' : '[agy-moyu install]';
  console.log(`${header} Target: ${opts.pluginsDir}`);
  for (const a of actions) {
    console.log(`  - [${a.status}] ${a.id}: ${a.message}`);
  }
  if (binActions.length > 0) {
    console.log(`${header} CLI bins: ${opts.binDir}`);
    for (const a of binActions) {
      console.log(`  - [${a.status}] ${a.id}: ${a.message}`);
    }
  }
  if (allActions.some((a) => a.status === 'error')) {
    process.exitCode = 1;
  }
}

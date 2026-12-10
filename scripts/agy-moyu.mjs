#!/usr/bin/env node
/**
 * Unified CLI entrypoint for agy-moyu (symlinked to ~/.local/bin/agy-moyu by install.sh).
 *
 * Subcommands:
 *   agy-moyu search <query|--objective ...|read ...>  Fast multi-source hourglass search & evidence drill-down
 *   agy-moyu qgraph <sync|plan|record|index|pivot|merge-pivot|check-report>  Mermaid question-graph vault & pivot engine
 *   agy-moyu update [--check] [--force]               Check or apply ff-only suite update
 *   agy-moyu check                                    Alias for `update --check`
 *   agy-moyu keys [--status|--init]                   Inspect or interactively configure topic-research API keys
 *   agy-moyu doctor [--test]                          Run structural audit (and optional zero-dep test suite)
 *   agy-moyu install [--only=...] [--force]           Link plugins into ~/.gemini/config/plugins/
 *   agy-moyu sync <focus|pstack|pele|all>             Pull latest from legacy upstream repos via git subtree
 *   agy-moyu release [--dry-run|--push]               Run tests, bump changed plugins + registry, tag & push
 */

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const selfPath = realpathSync(fileURLToPath(import.meta.url));
const scriptsDir = path.dirname(selfPath);
const repoRoot = path.resolve(scriptsDir, '..');
const quickSearchScript = path.join(
  repoRoot,
  'plugins',
  'pstack',
  'skills',
  'topic-research',
  'scripts',
  'ops',
  'quick.py'
);
const qgraphScript = path.join(
  repoRoot,
  'plugins',
  'pstack',
  'skills',
  'topic-research',
  'scripts',
  'ops',
  'qgraph.py'
);

const ROUTES = {
  update: { script: 'update.mjs', extra: [] },
  check: { script: 'update.mjs', extra: ['--check'] },
  keys: { script: 'setup-keys.mjs', extra: [] },
  doctor: { script: 'doctor.mjs', extra: [] },
  test: { script: 'doctor.mjs', extra: ['--test'] },
  install: { script: 'install.mjs', extra: [] },
  sync: { script: 'sync-upstream.mjs', extra: [] },
  release: { script: 'release.mjs', extra: [] },
};

function printHelp() {
  console.log(`agy-moyu — Unified Antigravity plugin suite CLI

Usage:
  agy-moyu <command> [options]

Commands:
  search <query|--objective ...> Fast hourglass search across Parallel/Exa/GitHub/HN/arXiv (or \`search read --store ...\`)
  qgraph <subcommand> [...]      Mermaid question-graph vault & pivot engine (sync/plan/record/index/pivot/merge-pivot/check-report)
  update [--check] [--force]     Check remote updates or apply safe ff-only pull
  check                          Check whether new commits are available on GitHub
  keys [--status|--init]         Inspect or interactively configure ~/.config/secrets/keys.env
  doctor [--test]                Audit plugin symlinks & bundles (add --test for full test suite)
  test                           Run all zero-dependency suite & plugin tests
  install [--only=...] [--force] Link plugins into ~/.gemini/config/plugins/
  sync <plugin|all> [--push]     Sync legacy standalone upstream repo via git subtree
  release [--dry-run] [--push]   Run tests, bump versions, tag & publish release`);
}

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
  printHelp();
  process.exit(0);
}

if (cmd === 'search' || cmd === 'qgraph') {
  const targetScript = cmd === 'search' ? quickSearchScript : qgraphScript;
  if (!existsSync(targetScript)) {
    console.error(`[agy-moyu ${cmd}] Missing operator script: ${targetScript}`);
    process.exit(1);
  }
  const pyRes = spawnSync(process.env.PYTHON || 'python3', [targetScript, ...rest], {
    stdio: 'inherit',
  });
  if (pyRes.error) {
    console.error(`[agy-moyu ${cmd}] Failed to invoke python3: ${pyRes.error.message}`);
    process.exit(1);
  }
  process.exit(pyRes.status ?? 1);
}

const route = ROUTES[cmd];
if (!route) {
  console.error(`Unknown command: ${cmd}\n`);
  printHelp();
  process.exit(1);
}

const res = spawnSync(process.execPath, [path.join(scriptsDir, route.script), ...route.extra, ...rest], {
  stdio: 'inherit',
});
process.exit(res.status ?? 1);

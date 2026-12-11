#!/usr/bin/env node
/**
 * Unified CLI entrypoint for `moyu` / `agy-moyu`.
 *
 * Subcommands:
 *   moyu ui [--port 3847] [--vault-root ~/.moyu/vault] [--open]
 *                                                  Launch local web knowledge vault & plugin governance console
 *   moyu search <query|--objective ...|read ...>   Fast multi-source hourglass search & evidence drill-down
 *   moyu qgraph <sync|plan|record|index|pivot|merge-pivot|check-report|vaults|focus|reuse-check>
 *                                                  Mermaid question-graph vault & pivot engine
 *   moyu pele <render|edit|get|list>               Headless obsidianmd/pele SVG/PNG/Orca-HTML renderer & editor
 *   moyu brief render --input <md> ...             Host-adaptive Markdown/vault report renderer (orca-visual|standalone)
 *   moyu orca setup --bot <name> ...               Idempotent Orca bot skill bridge
 *   moyu capabilities [--json]                     Machine-readable CLI capabilities & provider readiness manifest
 *   moyu update [--check] [--force]                Check or apply ff-only suite update
 *   moyu check                                     Alias for `update --check`
 *   moyu keys [--status|--init]                    Inspect or interactively configure topic-research API keys
 *   moyu doctor [--test]                           Run structural audit (and optional zero-dep test suite)
 *   moyu install [--only=...] [--force]            Link plugins into ~/.gemini/config/plugins/
 *   moyu sync <focus|pstack|pele|all>              Pull latest from legacy upstream repos via git subtree
 *   moyu release [--dry-run|--push]                Run tests, bump changed plugins + registry, tag & push
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findChromeBinary, resolvePeleDataDir } from './lib/pele-cli.mjs';
import { runRecallCli } from './lib/recall-cli.mjs';
import { getKeysFilePath, inspectKeysStatus } from './setup-keys.mjs';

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
const peleRenderBundle = path.join(repoRoot, 'plugins', 'pele', 'dist', 'render.mjs');
const consoleServerScript = path.join(repoRoot, 'packages', 'moyu-console', 'server.mjs');

const ROUTES = {
  pele: { script: path.join('lib', 'pele-cli.mjs'), extra: [] },
  brief: { script: path.join('lib', 'brief-cli.mjs'), extra: [] },
  orca: { script: path.join('lib', 'orca-cli.mjs'), extra: [] },
  update: { script: 'update.mjs', extra: [] },
  check: { script: 'update.mjs', extra: ['--check'] },
  keys: { script: 'setup-keys.mjs', extra: [] },
  doctor: { script: 'doctor.mjs', extra: [] },
  test: { script: 'doctor.mjs', extra: ['--test'] },
  install: { script: 'install.mjs', extra: [] },
  sync: { script: 'sync-upstream.mjs', extra: [] },
  release: { script: 'release.mjs', extra: [] },
};

function resolveDefaultVaultRoot(env = process.env) {
  const raw = String(env.MOYU_VAULT_ROOT || '').trim();
  if (raw) {
    const expanded = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
    return {
      path: path.resolve(expanded),
      source: 'env',
    };
  }
  return {
    path: path.join(os.homedir(), '.moyu', 'vault'),
    source: 'default',
  };
}

function buildCapabilitiesManifest(env = process.env) {
  let pkgVersion = '1.0.0';
  try {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    if (pkg?.version) pkgVersion = pkg.version;
  } catch {
    // fallback version
  }

  const vault = resolveDefaultVaultRoot(env);
  const keyStatus = inspectKeysStatus(getKeysFilePath(env), env);
  const keyByName = new Map(keyStatus.items.map((item) => [item.name, item]));

  const providerSpec = [
    { id: 'parallel', key: 'PARALLEL_API_KEY', keylessFallback: true },
    { id: 'exa', key: 'EXA_API_KEY', keylessFallback: true },
    { id: 'alphaxiv', key: 'ALPHAXIV_API_KEY', keylessFallback: true },
    { id: 'openalex', key: 'OPENALEX_API_KEY', keylessFallback: true },
    { id: 'deepseek', key: 'DEEPSEEK_API_KEY', keylessFallback: false },
    { id: 'jina', key: 'JINA_API_KEY', keylessFallback: true },
    { id: 's2', key: 'S2_API_KEY', keylessFallback: true },
    { id: 'github', key: 'GITHUB_TOKEN', keylessFallback: true },
  ];

  const providers = {};
  for (const p of providerSpec) {
    const info = keyByName.get(p.key);
    const keyConfigured = Boolean(info?.configured);
    providers[p.id] = {
      ready: keyConfigured || p.keylessFallback,
      key_configured: keyConfigured,
      keyless_fallback: p.keylessFallback,
      source: info?.source || 'unset',
    };
  }
  providers.hn = { ready: true, key_configured: false, keyless_fallback: true, source: 'keyless' };
  providers.arxiv = { ready: true, key_configured: false, keyless_fallback: true, source: 'keyless' };

  const pyCheck = spawnSync(env.PYTHON || 'python3', ['--version'], { encoding: 'utf8', timeout: 2000 });
  const pythonReady = pyCheck.status === 0;
  const chromeReady = Boolean(findChromeBinary(env));

  return {
    name: 'moyu',
    aliases: ['moyu', 'agy-moyu'],
    version: pkgVersion,
    default_vault_root: vault.path,
    vault_root_source: vault.source,
    pele_data_dir: resolvePeleDataDir('', env),
    commands: {
      recall: {
        description: 'Fast (<100ms) pure-Node local vault recall with causal links & verbatim evidence',
        options: ['--query', '--top', '--vault-root', '--max-chars', '--text'],
      },
      ui: {
        description: 'Launch local web knowledge vault & plugin governance console (moyu-console)',
        options: ['--port', '--host', '--vault-root', '--extra-roots', '--open'],
      },
      search: {
        description: 'Fast hourglass search across Parallel/Exa/GitHub/HN/arXiv with cross-vault reuse & drill-down',
        subcommands: ['search', 'read', 'drill-down'],
      },
      qgraph: {
        description: 'Mermaid question-graph vault, focus scaling, reuse-check, and pivot engine',
        subcommands: [
          'sync',
          'merge-pivot',
          'plan',
          'record',
          'index',
          'pivot',
          'check-report',
          'vaults',
          'focus',
          'reuse-check',
        ],
      },
      pele: {
        description: 'Headless obsidianmd/pele renderer (svg/png/orca-html) and structured flowchart editor',
        subcommands: ['render', 'edit', 'get', 'list'],
      },
      brief: {
        description: 'Host-adaptive Markdown & vault report renderer (orca-visual / standalone)',
        subcommands: ['render'],
      },
      orca: {
        description: 'Cross-engine Orca bot skill symlink bridge',
        subcommands: ['setup'],
      },
      capabilities: {
        description: 'Machine-readable CLI capabilities, vault root, and provider readiness manifest',
      },
      doctor: {
        description: 'Audit plugin symlinks, bundles, and optional zero-dep test suite',
      },
      test: {
        description: 'Run all zero-dependency suite & plugin tests',
      },
      install: {
        description: 'Link plugins into ~/.gemini/config/plugins/',
      },
      keys: {
        description: 'Inspect or configure ~/.config/secrets/keys.env',
      },
      update: {
        description: 'Check remote updates or apply safe ff-only pull',
      },
      check: {
        description: 'Check whether new commits are available on GitHub',
      },
      sync: {
        description: 'Sync legacy standalone upstream repo via git subtree',
      },
      release: {
        description: 'Run tests, bump versions, tag & publish release',
      },
    },
    providers,
    runtime: {
      node: process.version,
      python3: pythonReady,
      pele_headless: existsSync(peleRenderBundle),
      web_console: existsSync(consoleServerScript),
      chrome_png: chromeReady,
    },
  };
}

function printAgentHelp() {
  console.log(`# moyu CLI — Agent Quick Reference (auto-reuses ~/.moyu/vault)
1. Recall local vaults FIRST (<100ms, zero-network):
   moyu recall "<query>" [--top 5] [--max-chars 6000] [--text]
   moyu search read --store <vault_dir> --question-id Q1 --goal "<focus>"
2. Multi-source search (Parallel+Exa+GitHub+HN; auto-reuses cache, --no-reuse to skip):
   moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>" [--entities owner/repo]
   moyu search --objective "<question>" --queries "<en_q1>" --save-store <vault_dir> --question-id Q1
3. Causal question graph (Mermaid vault & O(1) pivot loop):
   moyu qgraph sync --store <vault_dir> --mermaid-file <graph.mmd>
   moyu qgraph plan --store <vault_dir>
   moyu qgraph record --store <vault_dir> --id Q1 --gist "<=120c>" --status verified --evidence E01
   moyu qgraph index --store <vault_dir>  |  moyu qgraph pivot --store <vault_dir> [--node Q2]
4. Headless Pele diagram render & structured flowchart edit:
   moyu pele render --file <graph.mmd> --format orca-html|svg|png --out <path>
   moyu pele edit --file <graph.mmd> --op update|add-up|add-down|delete|pivot --node Q1 --label "<text>"
5. Host-adaptive HTML brief (Orca inline <512KB or standalone):
   moyu brief render --input <report.md> [--store <vault_dir>] --target orca-visual|standalone --out <out.html>
6. Web vault console, Orca bot skills & readiness:
   moyu ui [--port 3847] [--open]  |  moyu orca setup --bot <name>
   moyu capabilities --json`);
}

function emitErrorHint(error, fix) {
  console.log(JSON.stringify({ ok: false, error, fix }, null, 2));
}

function printHelp() {
  console.log(`moyu (agy-moyu) — Unified host-agnostic Antigravity & Orca research/diagram CLI

Usage:
  moyu <command> [options]
  moyu help --agent              Compact Agent cheat sheet (<400 tokens)

Commands:
  recall "<query>" [--top 5]     Fast (<100ms) pure-Node local vault recall with causal links & evidence
  ui [--port 3847] [--vault-root ...] [--open]
                                 Launch local web knowledge vault & plugin governance console
  search <query|--objective ...> Fast hourglass search across Parallel/Exa/GitHub/HN/arXiv (auto-reuses local cache)
  qgraph <subcommand> [...]      Mermaid question-graph vault engine (sync/plan/record/index/pivot/merge-pivot/check-report/vaults/focus/reuse-check)
  pele <render|edit|get|list>    Headless obsidianmd/pele SVG/PNG/Orca-HTML renderer & flowchart editor
  brief render --input <md> ...  Host-adaptive Markdown/vault HTML renderer (orca-visual|standalone)
  orca setup --bot <name> [...]  Idempotently link moyu skills into an Orca bot
  capabilities [--json]          Emit capabilities manifest, default vault root, and provider readiness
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
if (cmd === '--agent-help' || (cmd === 'help' && (rest.includes('--agent') || rest.includes('-a')))) {
  printAgentHelp();
  process.exit(0);
}
if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
  printHelp();
  process.exit(0);
}

if (cmd === 'recall') {
  process.exit(runRecallCli(rest, process.env));
}

if (cmd === 'capabilities') {
  const manifest = buildCapabilitiesManifest(process.env);
  if (rest.includes('--json')) {
    console.log(JSON.stringify(manifest, null, 2));
  } else {
    console.log(`${manifest.name} v${manifest.version} (aliases: ${manifest.aliases.join(', ')})`);
    console.log(`Default vault root: ${manifest.default_vault_root} (${manifest.vault_root_source})`);
    console.log(`Commands: ${Object.keys(manifest.commands).join(', ')}`);
    const readyList = Object.entries(manifest.providers)
      .filter(([, v]) => v.ready)
      .map(([k, v]) => `${k}${v.key_configured ? '(key)' : '(keyless)'}`);
    console.log(`Providers ready: ${readyList.join(', ')}`);
  }
  process.exit(0);
}

if (cmd === 'ui') {
  if (!existsSync(consoleServerScript)) {
    console.error(`[agy-moyu ui] Missing console server script: ${consoleServerScript}`);
    process.exit(1);
  }
  const child = spawn(process.execPath, [consoleServerScript, ...rest], {
    stdio: 'inherit',
  });
  const forward = (sig) => {
    if (!child.killed) {
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    }
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
  child.on('error', (err) => {
    console.error(`[agy-moyu ui] Failed to start console server: ${err.message}`);
    process.exit(1);
  });
} else if (cmd === 'search' || cmd === 'qgraph') {
  if (rest.length === 0) {
    if (cmd === 'search') {
      emitErrorHint(
        'Missing query or --objective for `moyu search`.',
        'moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>"'
      );
    } else {
      emitErrorHint(
        'Missing subcommand for `moyu qgraph`. Expected: sync, plan, record, index, pivot, merge-pivot, check-report, vaults, focus, reuse-check.',
        'moyu qgraph sync --store <vault_dir> --mermaid-file <graph.mmd>'
      );
    }
    process.exit(1);
  }
  const targetScript = cmd === 'search' ? quickSearchScript : qgraphScript;
  if (!existsSync(targetScript)) {
    emitErrorHint(`Missing operator script: ${targetScript}`, 'moyu doctor');
    process.exit(1);
  }
  const pyRes = spawnSync(process.env.PYTHON || 'python3', [targetScript, ...rest], {
    stdio: 'inherit',
  });
  if (pyRes.error) {
    emitErrorHint(`Failed to invoke python3: ${pyRes.error.message}`, 'python3 --version');
    process.exit(1);
  }
  process.exit(pyRes.status ?? 1);
} else {
  const route = ROUTES[cmd];
  if (!route) {
    const validCmds = ['recall', 'search', 'qgraph', 'pele', 'brief', 'orca', 'ui', 'capabilities', ...Object.keys(ROUTES).filter((k) => !['pele', 'brief', 'orca'].includes(k))];
    emitErrorHint(
      `Unknown command: "${cmd}". Expected one of: ${validCmds.join(', ')}.`,
      'moyu help --agent'
    );
    process.exit(1);
  }

  const res = spawnSync(process.execPath, [path.join(scriptsDir, route.script), ...route.extra, ...rest], {
    stdio: 'inherit',
  });
  process.exit(res.status ?? 1);
}

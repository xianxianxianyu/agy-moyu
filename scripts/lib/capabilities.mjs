import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveCorpusRoot } from './corpus-cli.mjs';
import { findChromeBinary, resolvePeleDataDir } from './pele-cli.mjs';
import { getKeysFilePath, inspectKeysStatus } from '../setup-keys.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

export function resolveDefaultVaultRoot(env = process.env) {
  const raw = String(env.MOYU_VAULT_ROOT || '').trim();
  if (raw) {
    const expanded =
      raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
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

export function buildCapabilitiesManifest(env = process.env, { repoRoot = DEFAULT_REPO_ROOT } = {}) {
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
  const peleRenderBundle = path.join(repoRoot, 'plugins', 'pele', 'dist', 'render.mjs');
  const consoleServerScript = path.join(repoRoot, 'packages', 'moyu-console', 'server.mjs');

  return {
    ok: true,
    name: 'moyu',
    aliases: ['moyu', 'agy-moyu'],
    version: pkgVersion,
    default_vault_root: vault.path,
    vault_root_source: vault.source,
    default_corpus_root: resolveCorpusRoot('', env),
    pele_data_dir: resolvePeleDataDir('', env),
    commands: {
      recall: {
        description: 'Fast (<100ms) pure-Node local vault, corpus & read_cache recall with causal links & verbatim evidence',
        options: ['--query', '--top', '--vault-root', '--corpus-root', '--max-chars', '--no-read-cache', '--no-corpus', '--cache-dir', '--text'],
      },
      corpus: {
        description: 'Global content-addressed source corpus (SSOT ~/.moyu/corpus/) with vault backlinks & fulltext',
        subcommands: ['list', 'search', 'show', 'backlinks', 'migrate'],
        options: ['--limit', '--top', '--kind', '--corpus-root', '--vault-root', '--cache-dir'],
      },
      cache: {
        description: 'Indexed local paper/article read_cache manifest & lexical/arXiv-ID search',
        subcommands: ['index', 'search'],
        options: ['--top', '--ttl', '--cache-dir', '--text'],
      },
      ui: {
        description: 'Launch local web knowledge vault & plugin governance console (moyu-console)',
        options: ['--port', '--host', '--vault-root', '--extra-roots', '--token', '--tailscale', '--open'],
      },
      service: {
        description: 'Manage 7x24 OS daemon (launchd / systemd) & optional Tailscale Serve',
        subcommands: ['install', 'status', 'restart', 'logs', 'uninstall'],
        options: ['--port', '--host', '--vault-root', '--token', '--tailscale', '--service-dir', '--runtime-dir', '--stage-dir', '--dry-run', '--lines', '--json'],
      },
      ball: {
        description: 'Manage cross-platform moyu desktop companion (Tauri v2 macOS/Windows/Linux)',
        subcommands: ['status', 'start', 'stop', 'enable', 'disable', 'install', 'update', 'auto-update', 'build'],
        options: ['--url', '--shortcut', '--service-dir', '--dry-run', '--force', '--no-start', '--check', '--no-restart', '--json'],
      },
      search: {
        description: 'Fast hourglass search across Parallel/Exa/GitHub/HN/arXiv with cross-vault reuse & drill-down',
        subcommands: ['search', 'read', 'drill-down'],
      },
      playbook: {
        description: 'Self-serving local Playbook catalog & reader (100% offline)',
        subcommands: ['list', 'get'],
        options: ['--query', '--category', '--text', '--json'],
      },
      connect: {
        description: 'Connect CLI to a remote Tailnet Hub (stores ~/.moyu/config.json)',
        options: ['--token', '--no-verify', '--force', '--status', '--json'],
      },
      disconnect: {
        description: 'Disconnect remote Hub and switch CLI back to local vault mode',
        options: ['--clear-token', '--json'],
      },
      status: {
        description: 'Show current CLI mode (local vs remote), vault root, config path & local Hub service',
        options: ['--json'],
      },
      qgraph: {
        description: 'Mermaid question-graph vault, wave planning, rediscovery prompts, zero-network recompile, focus scaling, reuse-check, and pivot engine',
        subcommands: [
          'sync',
          'merge-pivot',
          'plan',
          'prompt',
          'recompile',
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
        description: 'Safe ff-only updater with smoke-test rollback, CLI background check & OS periodic daemon',
        subcommands: ['auto enable', 'auto disable', 'auto config', 'auto status', 'auto logs'],
        options: [
          '--check',
          '--force',
          '--background',
          '--no-restart',
          '--enabled',
          '--interval',
          '--service-dir',
          '--dry-run',
          '--lines',
          '--json',
        ],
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

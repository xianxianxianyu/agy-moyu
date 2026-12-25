#!/usr/bin/env node
/**
 * Unified CLI entrypoint for `moyu` / `agy-moyu`.
 *
 * Subcommands:
 *   moyu ui [--port 3847] [--vault-root ~/.moyu/vault] [--token <secret>] [--tailscale] [--open]
 *                                                  Launch local web knowledge vault, Tailnet Hub & plugin governance console
 *   moyu service <install|status|restart|logs|uninstall>
 *                                                  Manage 7x24 OS daemon (launchd / systemd) & Tailscale Serve
 *   moyu ball <status|start|stop|enable|disable|install|update|auto-update|scale|build>
 *                                                  Manage cross-platform moyu desktop companion
 *   moyu recall "<query>" [--top 5]                Fast (<100ms) local or remote Hub vault recall
 *   moyu search <query|--objective ...|read ...>   Fast multi-source hourglass search & evidence drill-down
 *   moyu playbook <list|get> [...]                 Self-serving local Playbook catalog & reader (100% offline)
 *   moyu qgraph <sync|plan|record|index|pivot|merge-pivot|check-report|vaults|focus|reuse-check>
 *                                                  Mermaid question-graph vault & pivot engine
 *   moyu pele <render|edit|get|list>               Headless obsidianmd/pele SVG/PNG/Orca-HTML renderer & editor
 *   moyu brief render --input <md> ...             Host-adaptive Markdown/vault report renderer (orca-visual|standalone)
 *   moyu connect <hub-url> [--token <secret>]      Connect CLI to a remote Tailnet Hub
 *   moyu disconnect [--clear-token]                Switch CLI back to local vault mode
 *   moyu status [--json]                           Inspect CLI mode (local vs remote), vault root & local Hub service
 *   moyu orca setup --bot <name> ...               Legacy Orca bot skill bridge helper
 *   moyu capabilities [--json]                     Machine-readable CLI capabilities & provider readiness manifest
 *   moyu update [--check] [--force]                Check or apply ff-only suite update
 *   moyu check                                     Alias for `update --check`
 *   moyu keys [--status|--init]                    Inspect or interactively configure topic-research API keys
 *   moyu doctor [--test]                           Run structural audit (and optional zero-dep test suite)
 *   moyu install [--only=...] [--force]            Link plugins into ~/.gemini/config/plugins/
 *   moyu sync <focus|pstack|pele|all>              Pull latest from legacy upstream repos via git subtree
 *   moyu release [--dry-run|--push]                Run tests, bump changed plugins + registry, tag & push
 *
 * Transparent Remote Forwarding:
 *   Pass `--remote <hub-url>`, set `MOYU_REMOTE`, or configure `~/.moyu/config.json` `"remote"` to forward
 *   `recall`, `search`, `qgraph`, `pele`, `brief`, and `capabilities` transparently to a remote Moyu Tailnet Hub.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildCapabilitiesManifest } from './lib/capabilities.mjs';
import { runBallCli } from './lib/ball-cli.mjs';
import { runCacheCli } from './lib/cache-cli.mjs';
import { runConnectCli } from './lib/connect-cli.mjs';
import { runCorpusCli } from './lib/corpus-cli.mjs';
import { runPlaybookCli } from './lib/playbook-cli.mjs';
import { runRecallCli } from './lib/recall-cli.mjs';
import { runServiceCli } from './lib/service-cli.mjs';
import { maybeTriggerBackgroundUpdate, runUpdaterCli } from './lib/updater-cli.mjs';
import {
  extractRemoteArgs,
  REMOTE_FORWARD_COMMANDS,
  resolveRemoteTarget,
  runRemoteCommand,
} from './lib/remote-forward.mjs';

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
const consoleServerScript = path.join(repoRoot, 'packages', 'moyu-console', 'server.mjs');

const ROUTES = {
  pele: { script: path.join('lib', 'pele-cli.mjs'), extra: [] },
  brief: { script: path.join('lib', 'brief-cli.mjs'), extra: [] },
  orca: { script: path.join('lib', 'orca-cli.mjs'), extra: [] },
  keys: { script: 'setup-keys.mjs', extra: [] },
  doctor: { script: 'doctor.mjs', extra: [] },
  test: { script: 'doctor.mjs', extra: ['--test'] },
  install: { script: 'install.mjs', extra: [] },
  sync: { script: 'sync-upstream.mjs', extra: [] },
  release: { script: 'release.mjs', extra: [] },
};

function printAgentHelp() {
  console.log(`# moyu CLI — Self-Serving Agent Protocol (follow \`next\` in JSON outputs)
1. Recall local/Hub vaults + corpus + read_cache FIRST (<100ms):
   moyu recall "<query>" [--top 5] [--max-chars 6000] [--no-corpus] [--no-read-cache] [--text]
   moyu corpus <list|search|show|backlinks|migrate>  |  moyu cache <index|search> "<query>"
2. Multi-source search (auto-reuses cache & syncs corpus; --reuse-first / --fetch-fulltext / --no-reuse):
   moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>" [--save-store <vault> --question-id Q1]
   moyu search read --store <vault> --question-id Q1 --goal "<focus>"
3. On-demand Playbooks (100% local offline — zero skill copying):
   moyu playbook list [--query "<kw>"] [--category "<cat>"] [--text]
   moyu playbook get <name> [--json]    # e.g. question-graph, quick-research, bug-fix
4. 4-layer question graph (reports/Q*.md), zero-net recompile, Pele & briefs:
   moyu qgraph <sync|plan|prompt|recompile|record|index|pivot|merge-pivot|check-report|vaults|focus|reuse-check>
   moyu qgraph prompt --store <vault> --mode rediscover  |  moyu qgraph recompile --store <vault>
   moyu pele <render|edit|get|list>  |  moyu brief render --input <report.md> --target orca-visual|standalone --out <out.html>
5. Hub connection, 7x24 daemon, desktop ball, auto-update & capabilities:
   moyu connect <hub-url> [--token <secret>]  |  moyu disconnect  |  moyu status [--json]
   moyu ui [--port 3847] [--open]  |  moyu service <install|status|restart|logs|uninstall>  |  moyu capabilities --json
   moyu ball <status|start|stop|enable|disable|install|update|auto-update|scale|build> [--url <hub>] [--json]
   moyu update [--check|--force|--json]  |  moyu update auto <enable|disable|status|logs>`);
}

function emitErrorHint(error, fix) {
  console.log(JSON.stringify({ ok: false, error, fix }, null, 2));
}

function printHelp() {
  console.log(`moyu (agy-moyu) — Unified host-agnostic Antigravity & Orca research/diagram CLI

Usage:
  moyu [--remote <hub-url>] <command> [options]
  moyu help --agent              Compact Agent cheat sheet (<400 tokens)

Commands:
  recall "<query>" [--top 5]     Fast (<100ms) pure-Node local vault, corpus & read_cache recall
  corpus <list|search|show|backlinks|migrate>
                                 Global content-addressed source corpus (SSOT: ~/.moyu/corpus/)
  cache <index|search> [...]     Indexed local paper/article read_cache manifest & search
  search <query|--objective ...> Fast hourglass search across Parallel/Exa/GitHub/HN/arXiv (auto-reuses cache)
  playbook <list|get> [...]      Self-serving local Playbook catalog & reader (100% offline)
  qgraph <subcommand> [...]      Mermaid question-graph vault engine (sync/plan/prompt/recompile/record/index/pivot/merge-pivot/check-report/vaults/focus/reuse-check)
  pele <render|edit|get|list>    Headless obsidianmd/pele SVG/PNG/Orca-HTML renderer & flowchart editor
  brief render --input <md> ...  Host-adaptive Markdown/vault HTML renderer (orca-visual|standalone)
  connect <hub-url> [...]        Connect CLI to a remote Tailnet Hub (stores ~/.moyu/config.json)
  disconnect [--clear-token]     Disconnect remote Hub and switch back to local vault mode
  status [--json]                Show CLI mode (local vs remote), vault root, config path & local Hub service
  ui [--port 3847] [--vault-root ...] [--token <secret>] [--tailscale] [--open]
                                 Launch local web knowledge vault, Tailnet Hub & plugin governance console
  service <install|status|restart|logs|uninstall> [--port 3847] [--tailscale] [--dry-run] [--json]
                                 Manage 7x24 OS daemon (launchd / systemd) & Tailscale Serve
  ball <status|start|stop|enable|disable|install|update|auto-update|scale|build> [--url <hubUrl>] [--json]
                                 Manage moyu desktop companion (Tauri v2)
  orca setup --bot <name> [...]  Legacy helper to link moyu skills into an Orca bot
  capabilities [--json]          Emit capabilities manifest, default vault root, and provider readiness
  update [--check] [--force]     Check/apply rollback-safe ff-only update (\`moyu update auto <enable|disable|status|logs>\`)
  check                          Check whether new commits are available on GitHub
  keys [--status|--init]         Inspect or configure ~/.config/secrets/keys.env
  doctor [--test]                Audit plugin symlinks & bundles (add --test for full test suite)
  test                           Run all zero-dependency suite & plugin tests
  install [--only=...] [--force] Link plugins into ~/.gemini/config/plugins/
  sync <plugin|all> [--push]     Sync legacy standalone upstream repo via git subtree
  release [--dry-run] [--push]   Run tests, bump versions, tag & publish release`);
}

async function main() {
  const rawArgv = process.argv.slice(2);
  // Preserve raw flags (including --token and --tailscale) untouched for local management commands
  const firstRaw = rawArgv[0];
  if (firstRaw === 'service') {
    const exitCode = await runServiceCli(rawArgv.slice(1), { repoRoot });
    process.exit(exitCode);
  }
  if (firstRaw === 'ball') {
    const exitCode = await runBallCli(rawArgv.slice(1), { env: process.env, repoRoot });
    process.exit(exitCode);
  }
  if (firstRaw === 'update' || firstRaw === 'check') {
    const args = firstRaw === 'check' ? ['--check', ...rawArgv.slice(1)] : rawArgv.slice(1);
    const exitCode = await runUpdaterCli(args, { repoRoot });
    process.exit(exitCode);
  }
  if (firstRaw === 'connect' || firstRaw === 'disconnect' || firstRaw === 'status') {
    const exitCode = await runConnectCli(firstRaw, rawArgv.slice(1), { env: process.env, repoRoot });
    process.exit(exitCode);
  }
  if (firstRaw === 'playbook') {
    maybeTriggerBackgroundUpdate('playbook', repoRoot);
    const exitCode = await runPlaybookCli(rawArgv.slice(1), { repoRoot });
    process.exit(exitCode);
  }
  if (firstRaw === 'ui') {
    const uiRest = rawArgv.slice(1);
    if (!existsSync(consoleServerScript)) {
      console.error(`[agy-moyu ui] Missing console server script: ${consoleServerScript}`);
      process.exit(1);
    }
    const child = spawn(process.execPath, [consoleServerScript, ...uiRest], {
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
    return;
  }

  const { remoteArg, tokenArg, rest: cleanedArgv } = extractRemoteArgs(rawArgv);
  const [cmd, ...rest] = cleanedArgv;

  if (cmd === '--agent-help' || (cmd === 'help' && (rest.includes('--agent') || rest.includes('-a')))) {
    printAgentHelp();
    process.exit(0);
  }
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    process.exit(0);
  }

  // Zero-latency (<1ms) background update check hook for foreground agent commands
  maybeTriggerBackgroundUpdate(cmd, repoRoot);

  // Transparent remote Hub forwarding for Hub-supported commands
  if (REMOTE_FORWARD_COMMANDS.has(cmd)) {
    const { remote, token } = resolveRemoteTarget(remoteArg, tokenArg, process.env);
    if (remote) {
      const exitCode = await runRemoteCommand(cmd, rest, { remote, token });
      process.exit(exitCode);
    }
  }

  if (cmd === 'recall') {
    process.exit(runRecallCli(rest, process.env));
  }

  if (cmd === 'corpus') {
    process.exit(runCorpusCli(rest, process.env));
  }

  if (cmd === 'cache') {
    process.exit(runCacheCli(rest, process.env));
  }

  if (cmd === 'capabilities') {
    const manifest = buildCapabilitiesManifest(process.env, { repoRoot });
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

  if (cmd === 'search' || cmd === 'qgraph') {
    if (rest.length === 0) {
      if (cmd === 'search') {
        emitErrorHint(
          'Missing query or --objective for `moyu search`.',
          'moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>"'
        );
      } else {
        emitErrorHint(
          'Missing subcommand for `moyu qgraph`. Expected: sync, plan, prompt, recompile, record, index, pivot, merge-pivot, check-report, vaults, focus, reuse-check.',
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
  }

  const route = ROUTES[cmd];
  if (!route) {
    const validCmds = [
      'recall',
      'corpus',
      'cache',
      'search',
      'playbook',
      'qgraph',
      'pele',
      'brief',
      'connect',
      'disconnect',
      'status',
      'orca',
      'ui',
      'service',
      'ball',
      'capabilities',
      'update',
      'check',
      ...Object.keys(ROUTES).filter((k) => !['pele', 'brief', 'orca'].includes(k)),
    ];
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

main().catch((err) => {
  emitErrorHint(err instanceof Error ? err.message : String(err), 'moyu help --agent');
  process.exit(1);
});

#!/usr/bin/env node
/**
 * Hub connection & CLI runtime mode manager (`moyu connect`, `moyu disconnect`, `moyu status`).
 *
 * Decouples code installation (GitHub / npm) from Hub data connection (Local vs Tailnet):
 *   - `moyu connect <hub-url> [--token <secret>] [--no-verify] [--force] [--json]`
 *   - `moyu disconnect [--clear-token] [--json]`
 *   - `moyu status [--json]` (also `moyu connect --status [--json]`)
 *
 * Respects `MOYU_CONFIG_FILE` for clean unit-test isolation (default: `~/.moyu/config.json`).
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getBallSummary } from './ball-cli.mjs';
import { resolveDefaultVaultRoot } from './capabilities.mjs';
import { resolveConfigFilePath } from './remote-forward.mjs';
import {
  DEFAULT_SERVICE_LABEL,
  DEFAULT_SYSTEMD_UNIT,
  getServicePaths,
  parseLaunchctlPid,
  parseSystemctlShow,
} from './service-cli.mjs';
import { getUpdaterSummary } from './updater-cli.mjs';

const PROBE_TIMEOUT_MS = 5000;

function readConfigSafe(configFile) {
  try {
    if (!existsSync(configFile)) return {};
    const parsed = JSON.parse(readFileSync(configFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeConfigAtomic(configFile, data) {
  const dir = path.dirname(configFile);
  mkdirSync(dir, { recursive: true });
  const tmp = `${configFile}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  if (data && typeof data.token === 'string' && data.token.length > 0) {
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
  }
  renameSync(tmp, configFile);
}

export function normalizeHubUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return {
      ok: false,
      error: 'Missing Hub URL for `moyu connect`.',
      fix: 'moyu connect https://<your-tailnet-host>:3847',
    };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid Hub URL "${trimmed}": must start with http:// or https://.`,
      fix: 'moyu connect https://<your-tailnet-host>:3847',
    };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: `Malformed Hub URL "${trimmed}".`,
      fix: 'moyu connect https://<your-tailnet-host>:3847',
    };
  }
  if (!parsed.hostname) {
    return {
      ok: false,
      error: `Invalid Hub URL "${trimmed}": missing hostname.`,
      fix: 'moyu connect https://<your-tailnet-host>:3847',
    };
  }
  const normalized = trimmed.replace(/\/+$/, '');
  return { ok: true, url: normalized };
}

export async function probeHubCapabilities(hubUrl, { token = '', timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const url = `${hubUrl.replace(/\/+$/, '')}/api/rpc/capabilities`;
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'moyu-connect-probe/1.0',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    let data = null;
    try {
      data = raw.trim() ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }
    if (res.ok && data && data.ok !== false) {
      return { healthy: true, status: res.status, version: data.version || null };
    }
    const reason =
      res.status === 401
        ? 'Unauthorized (401) — Hub requires a Bearer token.'
        : data?.error || `HTTP ${res.status} from ${url}`;
    return { healthy: false, status: res.status, error: reason };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { healthy: false, status: 0, error: `Cannot reach ${url}: ${msg}` };
  }
}

export function inspectLocalServiceSummary({ platform = process.platform, env = process.env } = {}) {
  const homeDir = env.HOME || os.homedir();
  const paths = getServicePaths({ platform, homeDir });
  const installed = existsSync(paths.servicePath);
  if (!installed) {
    return {
      installed: false,
      running: false,
      pid: null,
      serviceName: paths.serviceName,
      servicePath: paths.servicePath,
    };
  }

  let running = false;
  let pid = null;
  try {
    if (platform === 'darwin') {
      const res = spawnSync('launchctl', ['list', DEFAULT_SERVICE_LABEL], { encoding: 'utf8', timeout: 2000 });
      if (res.status === 0) {
        pid = parseLaunchctlPid(res.stdout);
        running = pid !== null;
      }
    } else {
      const res = spawnSync(
        'systemctl',
        ['--user', 'show', DEFAULT_SYSTEMD_UNIT, '-p', 'ActiveState', '-p', 'MainPID'],
        { encoding: 'utf8', timeout: 2000 }
      );
      if (res.status === 0) {
        const parsed = parseSystemctlShow(res.stdout);
        running = parsed.running;
        pid = parsed.pid;
      }
    }
  } catch {
    // Non-fatal: keep running=false
  }

  return {
    installed: true,
    running,
    pid,
    serviceName: paths.serviceName,
    servicePath: paths.servicePath,
  };
}

export async function connectHub(
  rawUrl,
  { token = '', noVerify = false, force = false, env = process.env } = {}
) {
  const checked = normalizeHubUrl(rawUrl);
  if (!checked.ok) {
    return checked;
  }

  const normalizedUrl = checked.url;
  const configFile = resolveConfigFilePath(env);
  const existing = readConfigSafe(configFile);
  const effectiveToken = token || (typeof existing.token === 'string' ? existing.token : '');

  let healthy = null;
  let warning = null;
  if (!noVerify) {
    const probe = await probeHubCapabilities(normalizedUrl, { token: effectiveToken });
    healthy = probe.healthy;
    if (!probe.healthy && !force) {
      return {
        ok: false,
        remote: normalizedUrl,
        healthy: false,
        error: probe.error || `Hub probe failed for ${normalizedUrl}.`,
        fix:
          probe.status === 401
            ? `moyu connect ${normalizedUrl} --token <secret>`
            : `Verify the Hub is running (\`moyu service status\`), or pass --force / --no-verify: moyu connect ${normalizedUrl} --no-verify`,
      };
    }
    if (!probe.healthy && force) {
      warning = probe.error || `Hub probe failed for ${normalizedUrl}; saved due to --force.`;
    }
  }

  const nextConfig = {
    ...existing,
    remote: normalizedUrl,
  };
  if (token) {
    nextConfig.token = token;
  }
  writeConfigAtomic(configFile, nextConfig);

  return {
    ok: true,
    mode: 'remote',
    remote: normalizedUrl,
    healthy,
    ...(warning ? { warning } : {}),
    configFile,
    next: 'Test the Hub connection with: moyu recall "<query>" or moyu status --json',
  };
}

export function disconnectHub({ clearToken = false, env = process.env } = {}) {
  const configFile = resolveConfigFilePath(env);
  const existing = readConfigSafe(configFile);
  const hadRemote = Boolean(existing.remote);

  const nextConfig = { ...existing };
  delete nextConfig.remote;
  if (clearToken) {
    delete nextConfig.token;
  }

  if (existsSync(configFile) || Object.keys(nextConfig).length > 0) {
    writeConfigAtomic(configFile, nextConfig);
  }

  return {
    ok: true,
    mode: 'local',
    disconnected: hadRemote,
    tokenCleared: Boolean(clearToken),
    configFile,
    next: 'CLI now runs against your local vault (`moyu recall "<query>"`). Reconnect anytime with: moyu connect <hub-url>',
  };
}

export function getCliStatus({ env = process.env, platform = process.platform, repoRoot } = {}) {
  const configFile = resolveConfigFilePath(env);
  const cfg = readConfigSafe(configFile);
  const envRemote = String(env.MOYU_REMOTE || '').trim().replace(/\/+$/, '');
  const cfgRemote = String(cfg.remote || '').trim().replace(/\/+$/, '');
  const remote = envRemote || cfgRemote || null;
  const remoteSource = envRemote ? 'env' : cfgRemote ? 'config' : null;
  const mode = remote ? 'remote' : 'local';
  const vault = resolveDefaultVaultRoot(env);
  const service = inspectLocalServiceSummary({ platform, env });
  const updater = getUpdaterSummary({ repoRoot, env, platform });
  const ball = getBallSummary({ env, platform, repoRoot });

  const next =
    mode === 'remote'
      ? 'Run `moyu recall "<query>"` against your connected Hub, or switch back locally with: moyu disconnect'
      : 'Run `moyu recall "<query>"` locally, or connect to a Tailnet Hub with: moyu connect https://<hub-host>:3847';

  return {
    ok: true,
    mode,
    remote,
    ...(remoteSource ? { remoteSource } : {}),
    tokenConfigured: Boolean(String(env.MOYU_HUB_TOKEN || cfg.token || '').trim()),
    defaultVaultRoot: vault.path,
    vaultRootSource: vault.source,
    configFile,
    service,
    updater,
    ball,
    next,
  };
}

function parseFlags(argv, boolFlags = new Set()) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (tok === '-h' || tok === '--help') {
      flags.help = true;
      continue;
    }
    if (!tok.startsWith('--')) {
      positional.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    if (eq !== -1) {
      flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      continue;
    }
    const key = tok.slice(2);
    if (boolFlags.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { flags, positional };
}

function printConnectHelp() {
  console.log(`moyu connect / disconnect / status — Toggle local vs remote Tailnet Hub

Usage:
  moyu connect <hub-url> [--token <secret>] [--no-verify] [--force] [--json]
  moyu connect --status [--json]
  moyu disconnect [--clear-token] [--json]
  moyu status [--json]

Examples:
  moyu connect https://mac-mini.tail8ad092.ts.net:3847
  moyu connect http://127.0.0.1:3847 --no-verify --json
  moyu status --json
  moyu disconnect --json`);
}

function printStatusHuman(status) {
  console.log(`[moyu status] Mode: ${status.mode}${status.remote ? ` (${status.remote})` : ''}`);
  if (status.remote) {
    console.log(`  Remote:      ${status.remote} (${status.remoteSource || 'config'})`);
    console.log(`  Auth token:  ${status.tokenConfigured ? 'configured' : 'none (Tailnet passwordless)'}`);
  }
  console.log(`  Vault root:  ${status.defaultVaultRoot} (${status.vaultRootSource})`);
  console.log(`  Config file: ${status.configFile}`);
  if (status.service?.installed) {
    const state = status.service.running ? `running (PID ${status.service.pid ?? '?'})` : 'installed (stopped)';
    console.log(`  Local Hub:   ${state} [${status.service.serviceName}]`);
  } else {
    console.log('  Local Hub:   not installed (run `moyu service install --tailscale` to host a 7x24 Hub)');
  }
  if (status.updater) {
    const u = status.updater;
    console.log(
      `  Auto-update: ${u.enabled ? `enabled (${u.intervalSec}s)` : 'disabled'} · ${u.branch || '?'}@${u.currentSha || '?'} [${u.lastStatus}]`
    );
  }
  if (status.ball) {
    const b = status.ball;
    const ballState = b.running ? `running (PID ${b.pid})` : b.installed ? 'stopped' : 'not installed';
    console.log(`  Moyu Ball:   ${ballState} · ${b.shortcut} -> ${b.hubUrl}`);
  }
  console.log(`  Next:        ${status.next}`);
}

export async function runConnectCli(command, argv, { env = process.env, platform = process.platform, repoRoot } = {}) {
  const cmd = String(command || '').trim().toLowerCase();

  if (cmd === 'status') {
    const { flags } = parseFlags(argv, new Set(['json', 'help']));
    if (flags.help) {
      printConnectHelp();
      return 0;
    }
    const status = getCliStatus({ env, platform, repoRoot });
    if (flags.json) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      printStatusHuman(status);
    }
    return 0;
  }

  if (cmd === 'disconnect') {
    const { flags } = parseFlags(argv, new Set(['clear-token', 'json', 'help']));
    if (flags.help) {
      printConnectHelp();
      return 0;
    }
    const res = disconnectHub({ clearToken: Boolean(flags['clear-token']), env });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[moyu disconnect] Switched to local mode (${res.configFile}).`);
      console.log(`  Next: ${res.next}`);
    }
    return 0;
  }

  if (cmd === 'connect') {
    const { flags, positional } = parseFlags(
      argv,
      new Set(['no-verify', 'force', 'json', 'status', 'help'])
    );
    if (flags.help) {
      printConnectHelp();
      return 0;
    }
    if (flags.status) {
      const status = getCliStatus({ env, platform, repoRoot });
      if (flags.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        printStatusHuman(status);
      }
      return 0;
    }

    const urlArg = positional[0] || (typeof flags.url === 'string' ? flags.url : '');
    const tokenArg = typeof flags.token === 'string' ? flags.token : '';
    const res = await connectHub(urlArg, {
      token: tokenArg,
      noVerify: Boolean(flags['no-verify']),
      force: Boolean(flags.force),
      env,
    });

    if (!res.ok) {
      console.log(JSON.stringify(res, null, 2));
      return 1;
    }

    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const healthText =
        res.healthy === true ? 'healthy' : res.healthy === false ? 'unverified/unreachable (forced)' : 'probe skipped';
      console.log(`[moyu connect] Connected to ${res.remote} (${healthText}).`);
      console.log(`  Config: ${res.configFile}`);
      if (res.warning) console.log(`  Warning: ${res.warning}`);
      console.log(`  Next:   ${res.next}`);
    }
    return 0;
  }

  console.log(
    JSON.stringify(
      {
        ok: false,
        error: `Unknown connection command "${cmd}". Expected: connect, disconnect, status.`,
        fix: 'moyu status --json',
      },
      null,
      2
    )
  );
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sub, ...rest] = process.argv.slice(2);
  runConnectCli(sub || 'status', rest)
    .then((code) => process.exit(code))
    .catch((err) => {
      console.log(
        JSON.stringify(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            fix: 'moyu status --json',
          },
          null,
          2
        )
      );
      process.exit(1);
    });
}

#!/usr/bin/env node
/**
 * System daemon manager for the Moyu Knowledge Vault & Tailnet Hub (`moyu service`).
 *
 * Subcommands:
 *   moyu service install [--port 3847] [--host 127.0.0.1] [--vault-root ~/.moyu/vault]
 *                        [--token <secret>] [--tailscale] [--service-dir <dir>] [--dry-run] [--json]
 *   moyu service status [--port 3847] [--host 127.0.0.1] [--service-dir <dir>] [--json]
 *   moyu service restart [--service-dir <dir>] [--json]
 *   moyu service logs [--lines 50]
 *   moyu service uninstall [--port 3847] [--tailscale] [--service-dir <dir>] [--json]
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findTailscaleBinary, getTailscaleServeStatus } from './tailscale.mjs';

export const DEFAULT_SERVICE_LABEL = 'com.moyu.hub';
export const DEFAULT_SYSTEMD_UNIT = 'moyu-hub.service';
export const DEFAULT_PORT = 3847;
export const DEFAULT_HOST = '127.0.0.1';
export const RUNTIME_META_FILE = '.moyu-runtime-meta.json';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

function emitJson(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

function emitErrorHint(error, fix) {
  emitJson({ ok: false, error, fix });
}

export function expandHome(inputPath, homeDir = os.homedir()) {
  const raw = String(inputPath || '').trim();
  if (!raw) return '';
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/')) return path.join(homeDir, raw.slice(2));
  return path.resolve(raw);
}

export function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildRichPath(homeDir = os.homedir(), extraPath = '', nodePath = '') {
  const segments = [];
  const seen = new Set();
  const add = (dir) => {
    const clean = String(dir || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    segments.push(clean);
  };

  if (nodePath) {
    add(path.dirname(nodePath));
  }
  add('/opt/homebrew/bin');
  add('/usr/local/bin');
  add(path.join(homeDir, '.local', 'bin'));
  if (extraPath) {
    for (const part of String(extraPath).split(':')) {
      add(part);
    }
  }
  add('/usr/bin');
  add('/bin');
  add('/usr/sbin');
  add('/sbin');

  return segments.join(':');
}

export function getServicePaths({
  platform = process.platform,
  homeDir = os.homedir(),
  serviceDir = '',
  logFile = '',
} = {}) {
  const resolvedLog = logFile
    ? expandHome(logFile, homeDir)
    : path.join(homeDir, '.moyu', 'logs', 'hub.log');

  if (platform === 'darwin') {
    const dir = serviceDir
      ? expandHome(serviceDir, homeDir)
      : path.join(homeDir, 'Library', 'LaunchAgents');
    return {
      platform,
      serviceDir: dir,
      serviceName: DEFAULT_SERVICE_LABEL,
      servicePath: path.join(dir, `${DEFAULT_SERVICE_LABEL}.plist`),
      logFile: resolvedLog,
    };
  }

  const dir = serviceDir
    ? expandHome(serviceDir, homeDir)
    : path.join(homeDir, '.config', 'systemd', 'user');
  return {
    platform,
    serviceDir: dir,
    serviceName: DEFAULT_SYSTEMD_UNIT,
    servicePath: path.join(dir, DEFAULT_SYSTEMD_UNIT),
    logFile: resolvedLog,
  };
}

function buildProgramArgs({ nodePath, cliPath, port, host, vaultRoot, token }) {
  const args = [
    nodePath,
    cliPath,
    'ui',
    '--port',
    String(port),
    '--host',
    String(host),
    '--vault-root',
    String(vaultRoot),
  ];
  if (token) {
    args.push('--token', String(token));
  }
  return args;
}

/**
 * Pure macOS launchd LaunchAgent plist generator.
 */
export function buildLaunchAgentPlist({
  nodePath,
  cliPath,
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  vaultRoot,
  token = '',
  logFile,
  envPath = '',
  homeDir = os.homedir(),
}) {
  const resolvedHome = homeDir || os.homedir();
  const resolvedVault = vaultRoot || path.join(resolvedHome, '.moyu', 'vault');
  const resolvedLog = logFile || path.join(resolvedHome, '.moyu', 'logs', 'hub.log');
  const richPath = buildRichPath(resolvedHome, envPath, nodePath);
  const programArgs = buildProgramArgs({
    nodePath,
    cliPath,
    port,
    host,
    vaultRoot: resolvedVault,
    token,
  });

  const argsXml = programArgs
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(DEFAULT_SERVICE_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapeXml(resolvedHome)}</string>
    <key>PATH</key>
    <string>${escapeXml(richPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(resolvedLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(resolvedLog)}</string>
</dict>
</plist>
`;
}

function quoteSystemdArg(arg) {
  const str = String(arg);
  if (/^[A-Za-z0-9_./:=,@+-]+$/.test(str)) {
    return str;
  }
  return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

function escapeSystemdEnvValue(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
}

/**
 * Pure Linux systemd --user service unit generator.
 */
export function buildSystemdUnit({
  nodePath,
  cliPath,
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  vaultRoot,
  token = '',
  logFile,
  envPath = '',
  homeDir = os.homedir(),
}) {
  const resolvedHome = homeDir || os.homedir();
  const resolvedVault = vaultRoot || path.join(resolvedHome, '.moyu', 'vault');
  const resolvedLog = logFile || path.join(resolvedHome, '.moyu', 'logs', 'hub.log');
  const richPath = buildRichPath(resolvedHome, envPath, nodePath);
  const programArgs = buildProgramArgs({
    nodePath,
    cliPath,
    port,
    host,
    vaultRoot: resolvedVault,
    token,
  });
  const execStart = programArgs.map(quoteSystemdArg).join(' ');

  return `[Unit]
Description=Moyu Knowledge Vault & Tailnet Hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${execStart}
Restart=always
RestartSec=3
Environment="HOME=${escapeSystemdEnvValue(resolvedHome)}"
Environment="PATH=${escapeSystemdEnvValue(richPath)}"
StandardOutput=append:${resolvedLog}
StandardError=append:${resolvedLog}

[Install]
WantedBy=default.target
`;
}

export function parseLaunchctlPid(output) {
  const text = String(output || '');
  const m = text.match(/"PID"\s*=\s*(\d+)\s*;/);
  if (m) {
    const pid = Number(m[1]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }
  return null;
}

export function parseSystemctlShow(output) {
  const text = String(output || '');
  let activeState = '';
  let pid = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('ActiveState=')) {
      activeState = line.slice('ActiveState='.length).trim();
    } else if (line.startsWith('MainPID=')) {
      const n = Number(line.slice('MainPID='.length).trim());
      if (Number.isInteger(n) && n > 0) pid = n;
    }
  }
  return { running: activeState === 'active', activeState, pid };
}

/**
 * Direct localhost HTTP health check (node:http inherently bypasses HTTP_PROXY/HTTPS_PROXY).
 */
export function checkHubHealth(port = DEFAULT_PORT, host = DEFAULT_HOST, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: host === '0.0.0.0' ? '127.0.0.1' : host,
        port: Number(port),
        path: '/api/vaults',
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

/**
 * Poll localhost health endpoint until healthy or timeout expires (default 3s).
 */
export async function waitForHubHealth(
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  { timeoutMs = 3000, intervalMs = 200 } = {}
) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const remaining = deadline - Date.now();
    const probeTimeout = Math.max(150, Math.min(500, remaining > 0 ? remaining : 150));
    if (await checkHubHealth(port, host, probeTimeout)) {
      return true;
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      return false;
    }
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, left)));
  }
}

const RUNTIME_STAGE_ENTRIES = [
  'package.json',
  'registry.json',
  'scripts',
  path.join('packages', 'moyu-console'),
  path.join('packages', 'agy-updater'),
  'plugins',
];

const RUNTIME_EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  'test',
  '.research',
  '__pycache__',
  '.DS_Store',
]);

/**
 * Returns true if `targetPath` (or its resolved realpath) lives on a macOS external volume (/Volumes/...).
 */
export function isExternalVolumePath(targetPath) {
  const raw = String(targetPath || '').trim();
  if (!raw) return false;
  const resolved = path.resolve(raw);
  if (resolved === '/Volumes' || resolved.startsWith('/Volumes/')) {
    return true;
  }
  try {
    const real = realpathSync(resolved);
    return real === '/Volumes' || real.startsWith('/Volumes/');
  } catch {
    return false;
  }
}

/**
 * Filter predicate for staging a clean runtime copy without git metadata, tests, caches, or node_modules.
 */
export function shouldIncludeInRuntimeStage(srcPath, sourceRoot) {
  const rel = path.relative(sourceRoot, srcPath);
  if (!rel || rel === '.') return true;
  const parts = rel.split(path.sep);
  for (const part of parts) {
    if (RUNTIME_EXCLUDED_DIRS.has(part)) return false;
  }
  const base = parts[parts.length - 1];
  if (/\.test\.[^.]+$/i.test(base) || /\.test-helper\.[^.]+$/i.test(base)) {
    return false;
  }
  if (/\.(pyc|tmp|log)$/i.test(base)) {
    return false;
  }
  return true;
}

/**
 * Determine whether the daemon should run from a staged internal-volume runtime copy
 * (required on macOS when repoRoot resides under /Volumes/ due to launchd TCC restrictions).
 */
export function resolveRuntimeStaging({
  platform = process.platform,
  repoRoot = DEFAULT_REPO_ROOT,
  homeDir = os.homedir(),
  runtimeDir = '',
  stageDir = '',
  forceStage = false,
} = {}) {
  const explicitStageDir = String(stageDir || '').trim();
  const explicitRuntimeDir = String(runtimeDir || '').trim();
  const needsStaging = Boolean(forceStage || explicitStageDir) || (platform === 'darwin' && isExternalVolumePath(repoRoot));
  if (!needsStaging) {
    return {
      needsStaging: false,
      runtimeDir: null,
      cliPath: resolveCliPath(repoRoot),
    };
  }
  const targetDir = expandHome(
    explicitStageDir || explicitRuntimeDir || path.join(homeDir, '.moyu', 'runtime'),
    homeDir
  );
  return {
    needsStaging: true,
    runtimeDir: targetDir,
    cliPath: path.join(targetDir, 'scripts', 'agy-moyu.mjs'),
  };
}

function readRepoGitMeta(sourceRoot) {
  let currentSha = '';
  let branch = 'main';
  if (existsSync(path.join(sourceRoot, '.git'))) {
    const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const shaRes = spawnSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: sourceRoot,
      encoding: 'utf8',
      timeout: 3000,
      env: gitEnv,
    });
    if (shaRes.status === 0 && shaRes.stdout) {
      currentSha = String(shaRes.stdout).trim();
    }
    const brRes = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: sourceRoot,
      encoding: 'utf8',
      timeout: 3000,
      env: gitEnv,
    });
    if (brRes.status === 0 && brRes.stdout) {
      const b = String(brRes.stdout).trim();
      if (b) branch = b;
    }
  }
  if (!currentSha) {
    const metaPath = path.join(sourceRoot, RUNTIME_META_FILE);
    try {
      if (existsSync(metaPath)) {
        const parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.currentSha === 'string') currentSha = parsed.currentSha.trim();
          if (typeof parsed.branch === 'string' && parsed.branch.trim()) branch = parsed.branch.trim();
        }
      }
    } catch {
      // ignore malformed fallback metadata
    }
  }
  return { currentSha, branch };
}

/**
 * Stage a clean, self-contained runtime copy of agy-moyu into `runtimeDir` (default ~/.moyu/runtime).
 */
export function stageRuntimeCopy({
  repoRoot = DEFAULT_REPO_ROOT,
  runtimeDir = '',
  homeDir = os.homedir(),
} = {}) {
  const sourceRoot = path.resolve(repoRoot);
  const destDir = expandHome(runtimeDir || path.join(homeDir, '.moyu', 'runtime'), homeDir);
  if (path.resolve(destDir) === sourceRoot) {
    return {
      runtimeDir: destDir,
      cliPath: path.join(destDir, 'scripts', 'agy-moyu.mjs'),
    };
  }

  const parentDir = path.dirname(destDir);
  mkdirSync(parentDir, { recursive: true });
  const stagingTmp = path.join(parentDir, `.${path.basename(destDir)}.staging-${process.pid}-${Date.now()}`);
  const gitMeta = readRepoGitMeta(sourceRoot);
  const meta = {
    stagedFrom: sourceRoot,
    currentSha: gitMeta.currentSha,
    branch: gitMeta.branch,
    stagedAt: new Date().toISOString(),
  };

  try {
    mkdirSync(stagingTmp, { recursive: true });
    for (const relEntry of RUNTIME_STAGE_ENTRIES) {
      const src = path.join(sourceRoot, relEntry);
      if (!existsSync(src)) continue;
      const dst = path.join(stagingTmp, relEntry);
      mkdirSync(path.dirname(dst), { recursive: true });
      cpSync(src, dst, {
        recursive: true,
        force: true,
        filter: (candidate) => shouldIncludeInRuntimeStage(candidate, sourceRoot),
      });
    }
    writeFileSync(path.join(stagingTmp, RUNTIME_META_FILE), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    rmSync(destDir, { recursive: true, force: true });
    renameSync(stagingTmp, destDir);
  } catch (err) {
    rmSync(stagingTmp, { recursive: true, force: true });
    throw err;
  }

  return {
    runtimeDir: destDir,
    cliPath: path.join(destDir, 'scripts', 'agy-moyu.mjs'),
    meta,
  };
}

function parseServiceFlags(argv) {
  const opts = {
    port: DEFAULT_PORT,
    portExplicit: false,
    host: DEFAULT_HOST,
    hostExplicit: false,
    vaultRoot: process.env.MOYU_VAULT_ROOT || path.join(os.homedir(), '.moyu', 'vault'),
    token: process.env.MOYU_HUB_TOKEN || '',
    tailscale: false,
    serviceDir: '',
    runtimeDir: '',
    stageDir: '',
    forceStage: false,
    logFile: '',
    dryRun: false,
    json: false,
    lines: 50,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--tailscale') {
      opts.tailscale = true;
    } else if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]);
      opts.portExplicit = true;
    } else if (arg.startsWith('--port=')) {
      opts.port = Number(arg.slice('--port='.length));
      opts.portExplicit = true;
    } else if (arg === '--host' && argv[i + 1]) {
      opts.host = argv[++i];
      opts.hostExplicit = true;
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length);
      opts.hostExplicit = true;
    } else if (arg === '--vault-root' && argv[i + 1]) {
      opts.vaultRoot = argv[++i];
    } else if (arg.startsWith('--vault-root=')) {
      opts.vaultRoot = arg.slice('--vault-root='.length);
    } else if (arg === '--token' && argv[i + 1]) {
      opts.token = argv[++i];
    } else if (arg.startsWith('--token=')) {
      opts.token = arg.slice('--token='.length);
    } else if (arg === '--service-dir' && argv[i + 1]) {
      opts.serviceDir = argv[++i];
    } else if (arg.startsWith('--service-dir=')) {
      opts.serviceDir = arg.slice('--service-dir='.length);
    } else if (arg === '--runtime-dir' && argv[i + 1]) {
      opts.runtimeDir = argv[++i];
    } else if (arg.startsWith('--runtime-dir=')) {
      opts.runtimeDir = arg.slice('--runtime-dir='.length);
    } else if (arg === '--stage-dir') {
      opts.forceStage = true;
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        opts.stageDir = argv[++i];
      }
    } else if (arg.startsWith('--stage-dir=')) {
      opts.forceStage = true;
      opts.stageDir = arg.slice('--stage-dir='.length);
    } else if (arg === '--log-file' && argv[i + 1]) {
      opts.logFile = argv[++i];
    } else if (arg.startsWith('--log-file=')) {
      opts.logFile = arg.slice('--log-file='.length);
    } else if (arg === '--lines' && argv[i + 1]) {
      opts.lines = Number(argv[++i]);
    } else if (arg.startsWith('--lines=')) {
      opts.lines = Number(arg.slice('--lines='.length));
    }
  }

  return opts;
}

export function resolveStableNodePath(execPath = process.execPath) {
  if (execPath.startsWith('/opt/homebrew/Cellar/node/') && existsSync('/opt/homebrew/bin/node')) {
    return '/opt/homebrew/bin/node';
  }
  if (execPath.startsWith('/usr/local/Cellar/node/') && existsSync('/usr/local/bin/node')) {
    return '/usr/local/bin/node';
  }
  return execPath;
}

function resolveCliPath(repoRoot = DEFAULT_REPO_ROOT) {
  const candidate = path.join(repoRoot, 'scripts', 'agy-moyu.mjs');
  try {
    return realpathSync(candidate);
  } catch {
    return candidate;
  }
}

export function getGuiDomain() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
  return `gui/${uid}`;
}

function unescapeXml(value) {
  return String(value)
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

export function parseServiceEndpointFromDefinition(servicePath) {
  let port = DEFAULT_PORT;
  let host = DEFAULT_HOST;
  if (!servicePath || !existsSync(servicePath)) {
    return { port, host };
  }
  try {
    const content = readFileSync(servicePath, 'utf8');
    if (content.includes('<plist') || content.includes('<dict>')) {
      const tokens = [];
      for (const match of content.matchAll(/<string>([\s\S]*?)<\/string>/g)) {
        tokens.push(unescapeXml(match[1].trim()));
      }
      for (let i = 0; i < tokens.length; i += 1) {
        if (tokens[i] === '--port' && tokens[i + 1]) {
          const p = Number(tokens[i + 1]);
          if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p;
        } else if (tokens[i].startsWith('--port=')) {
          const p = Number(tokens[i].slice('--port='.length));
          if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p;
        } else if (tokens[i] === '--host' && tokens[i + 1]) {
          host = tokens[i + 1];
        } else if (tokens[i].startsWith('--host=')) {
          host = tokens[i].slice('--host='.length);
        }
      }
    } else {
      const portMatch = content.match(/--port(?:=|\s+)(\d+)/);
      if (portMatch) {
        const p = Number(portMatch[1]);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p;
      }
      const hostMatch = content.match(/--host(?:=|\s+)([^\s"']+)/);
      if (hostMatch && hostMatch[1]) {
        host = hostMatch[1];
      }
    }
  } catch {
    // fallback to defaults
  }
  return { port, host };
}

export async function inspectServiceStatus({
  platform = process.platform,
  homeDir = os.homedir(),
  serviceDir = '',
  logFile = '',
  port,
  host,
  checkHealth = true,
} = {}) {
  const paths = getServicePaths({
    platform,
    homeDir,
    serviceDir,
    logFile,
  });
  const installed = existsSync(paths.servicePath);
  const parsed = installed
    ? parseServiceEndpointFromDefinition(paths.servicePath)
    : { port: DEFAULT_PORT, host: DEFAULT_HOST };
  const resolvedPort =
    port !== undefined && port !== null && Number.isInteger(Number(port)) && Number(port) >= 1 && Number(port) <= 65535
      ? Number(port)
      : parsed.port;
  const resolvedHost = host ? String(host) : parsed.host;

  const defaultServiceDir = getServicePaths({ platform, homeDir }).serviceDir;
  const isIsolatedDir =
    Boolean(String(serviceDir || '').trim()) &&
    path.resolve(paths.serviceDir) !== path.resolve(defaultServiceDir);

  let running = false;
  let pid = null;
  if (installed && !isIsolatedDir) {
    if (platform === 'darwin') {
      const res = spawnSync('launchctl', ['list', DEFAULT_SERVICE_LABEL], { encoding: 'utf8', timeout: 3000 });
      if (res.status === 0) {
        pid = parseLaunchctlPid(res.stdout);
        running = pid !== null;
      }
    } else {
      const res = spawnSync(
        'systemctl',
        ['--user', 'show', DEFAULT_SYSTEMD_UNIT, '-p', 'ActiveState', '-p', 'MainPID'],
        { encoding: 'utf8', timeout: 3000 }
      );
      if (res.status === 0) {
        const parsedSys = parseSystemctlShow(res.stdout);
        running = parsedSys.running;
        pid = parsedSys.pid;
      }
    }
  }

  const healthy = checkHealth ? await checkHubHealth(resolvedPort, resolvedHost) : null;
  const localUrl = `http://${resolvedHost === '0.0.0.0' ? '127.0.0.1' : resolvedHost}:${resolvedPort}`;

  return {
    ok: true,
    platform,
    installed,
    running,
    healthy,
    pid,
    port: resolvedPort,
    host: resolvedHost,
    localUrl,
    serviceName: paths.serviceName,
    servicePath: paths.servicePath,
    logFile: paths.logFile,
  };
}

export async function restartServiceDaemon({
  repoRoot = DEFAULT_REPO_ROOT,
  platform = process.platform,
  homeDir = os.homedir(),
  serviceDir = '',
  logFile = '',
  port,
  host,
  runtimeDir = '',
  stageDir = '',
  forceStage = false,
  healthTimeoutMs = 5000,
} = {}) {
  const paths = getServicePaths({
    platform,
    homeDir,
    serviceDir,
    logFile,
  });

  if (!existsSync(paths.servicePath)) {
    return {
      ok: false,
      restarted: false,
      healthy: false,
      staged: false,
      runtimeDir: null,
      servicePath: paths.servicePath,
      serviceName: paths.serviceName,
      error: `Service definition not found at ${paths.servicePath}.`,
    };
  }

  const parsed = parseServiceEndpointFromDefinition(paths.servicePath);
  const resolvedPort =
    port !== undefined && port !== null && Number.isInteger(Number(port)) && Number(port) >= 1 && Number(port) <= 65535
      ? Number(port)
      : parsed.port;
  const resolvedHost = host ? String(host) : parsed.host;

  const staging = resolveRuntimeStaging({
    platform,
    repoRoot,
    homeDir,
    runtimeDir,
    stageDir,
    forceStage,
  });
  if (staging.needsStaging) {
    stageRuntimeCopy({
      repoRoot,
      runtimeDir: staging.runtimeDir,
      homeDir,
    });
  }

  let ok = false;
  let error = null;

  if (platform === 'darwin') {
    const domain = getGuiDomain();
    const kick = spawnSync('launchctl', ['kickstart', '-k', `${domain}/${DEFAULT_SERVICE_LABEL}`], {
      encoding: 'utf8',
    });
    if (kick.status === 0) {
      ok = true;
    } else {
      spawnSync('launchctl', ['bootout', `${domain}/${DEFAULT_SERVICE_LABEL}`], { encoding: 'utf8' });
      const boot = spawnSync('launchctl', ['bootstrap', domain, paths.servicePath], { encoding: 'utf8' });
      if (boot.status === 0) {
        ok = true;
      } else {
        error = (boot.stderr || kick.stderr || 'launchctl restart failed').trim();
      }
    }
  } else {
    const res = spawnSync('systemctl', ['--user', 'restart', DEFAULT_SYSTEMD_UNIT], { encoding: 'utf8' });
    if (res.status === 0) {
      ok = true;
    } else {
      error = (res.stderr || res.stdout || 'systemctl restart failed').trim();
    }
  }

  if (!ok) {
    return {
      ok: false,
      restarted: false,
      healthy: false,
      staged: staging.needsStaging,
      runtimeDir: staging.runtimeDir,
      servicePath: paths.servicePath,
      serviceName: paths.serviceName,
      port: resolvedPort,
      host: resolvedHost,
      error,
    };
  }

  const healthy = await waitForHubHealth(resolvedPort, resolvedHost, { timeoutMs: healthTimeoutMs });

  return {
    ok: true,
    restarted: true,
    healthy,
    staged: staging.needsStaging,
    runtimeDir: staging.runtimeDir,
    servicePath: paths.servicePath,
    serviceName: paths.serviceName,
    port: resolvedPort,
    host: resolvedHost,
  };
}

function printServiceHelp() {
  console.log(`moyu service — Manage 7x24 OS daemon (launchd / systemd) & Tailscale Serve

Usage:
  moyu service install [options]    Install and start 7x24 Moyu Hub OS service
  moyu service status [options]     Check service installation, PID, HTTP health & Tailscale URL
  moyu service restart [options]    Restart running Moyu Hub OS service
  moyu service logs [--lines 50]    Print recent lines of ~/.moyu/logs/hub.log
  moyu service uninstall [options]  Stop and remove the OS service definition

Options:
  --port <num>          HTTP port (default: 3847)
  --host <addr>         Bind host (default: 127.0.0.1)
  --vault-root <dir>    Knowledge vault root (default: ~/.moyu/vault)
  --token <secret>      Optional Bearer token (or MOYU_HUB_TOKEN)
  --tailscale           Configure (install) or disable (uninstall) Tailscale Serve HTTPS proxy
  --service-dir <dir>   Override LaunchAgents / systemd user directory
  --runtime-dir <dir>   Override staged runtime directory (default: ~/.moyu/runtime on macOS /Volumes/*)
  --stage-dir [dir]     Force staging a clean runtime copy (optionally specifying destination dir)
  --dry-run             Preview generated service config & Tailscale command without writing
  --lines <n>           Number of log lines to print for \`logs\` (default: 50)
  --json                Emit machine-readable JSON`);
}

async function cmdInstall(opts, { repoRoot = DEFAULT_REPO_ROOT, platform = process.platform, homeDir = os.homedir(), env = process.env } = {}) {
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    emitErrorHint(`Invalid --port "${opts.port}". Expected 1-65535.`, 'moyu service install --port 3847');
    return 1;
  }

  const paths = getServicePaths({
    platform,
    homeDir,
    serviceDir: opts.serviceDir,
    logFile: opts.logFile,
  });
  const nodePath = resolveStableNodePath(process.execPath);
  const staging = resolveRuntimeStaging({
    platform,
    repoRoot,
    homeDir,
    runtimeDir: opts.runtimeDir,
    stageDir: opts.stageDir,
    forceStage: opts.forceStage,
  });
  const cliPath = staging.cliPath;
  const vaultRoot = expandHome(opts.vaultRoot, homeDir);

  const generatorArgs = {
    nodePath,
    cliPath,
    port: opts.port,
    host: opts.host,
    vaultRoot,
    token: opts.token,
    logFile: paths.logFile,
    envPath: '',
    homeDir,
  };

  const content =
    platform === 'darwin'
      ? buildLaunchAgentPlist(generatorArgs)
      : buildSystemdUnit(generatorArgs);

  const tsBin = findTailscaleBinary({ env, platform });
  const tailscaleCommand = opts.tailscale
    ? `${tsBin || 'tailscale'} serve --bg --https=${opts.port} http://127.0.0.1:${opts.port}`
    : null;

  if (opts.dryRun) {
    emitJson({
      ok: true,
      dryRun: true,
      platform,
      staged: staging.needsStaging,
      runtimeDir: staging.runtimeDir,
      cliPath,
      servicePath: paths.servicePath,
      logFile: paths.logFile,
      content,
      tailscaleCommand,
    });
    return 0;
  }

  if (staging.needsStaging) {
    stageRuntimeCopy({
      repoRoot,
      runtimeDir: staging.runtimeDir,
      homeDir,
    });
  }

  mkdirSync(paths.serviceDir, { recursive: true });
  mkdirSync(path.dirname(paths.logFile), { recursive: true });
  writeFileSync(paths.servicePath, content, 'utf8');
  try {
    chmodSync(paths.servicePath, opts.token ? 0o600 : 0o644);
  } catch {
    // ignore chmod issues on unusual filesystems
  }

  let loaded = false;
  let loadWarning = null;

  if (platform === 'darwin') {
    const domain = getGuiDomain();
    spawnSync('launchctl', ['bootout', `${domain}/${DEFAULT_SERVICE_LABEL}`], { encoding: 'utf8' });
    const boot = spawnSync('launchctl', ['bootstrap', domain, paths.servicePath], { encoding: 'utf8' });
    if (boot.status === 0) {
      loaded = true;
    } else {
      const legacy = spawnSync('launchctl', ['load', '-w', paths.servicePath], { encoding: 'utf8' });
      if (legacy.status === 0) {
        loaded = true;
      } else {
        loadWarning = (boot.stderr || legacy.stderr || 'launchctl bootstrap/load failed').trim();
      }
    }
  } else {
    const reload = spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
    const enable = spawnSync('systemctl', ['--user', 'enable', '--now', DEFAULT_SYSTEMD_UNIT], { encoding: 'utf8' });
    if (reload.status === 0 && enable.status === 0) {
      loaded = true;
    } else {
      loadWarning = (enable.stderr || reload.stderr || 'systemctl enable failed').trim();
    }
  }

  let tailscaleConfigured = false;
  let tailscaleUrl = null;
  let tailscaleWarning = null;

  if (opts.tailscale) {
    if (!tsBin) {
      tailscaleWarning = 'Tailscale binary not found on PATH or /Applications/Tailscale.app.';
    } else {
      const serveRes = spawnSync(
        tsBin,
        ['serve', '--bg', `--https=${opts.port}`, `http://127.0.0.1:${opts.port}`],
        { encoding: 'utf8', timeout: 10000 }
      );
      if (serveRes.status === 0) {
        tailscaleConfigured = true;
        tailscaleUrl = getTailscaleServeStatus(tsBin, opts.port).tailscaleUrl;
      } else {
        tailscaleWarning = (serveRes.stderr || serveRes.stdout || 'tailscale serve failed').trim();
      }
    }
  }

  const healthy = loaded ? await waitForHubHealth(opts.port, opts.host, { timeoutMs: 3000 }) : false;

  const result = {
    ok: loaded,
    platform,
    installed: true,
    loaded,
    healthy,
    staged: staging.needsStaging,
    runtimeDir: staging.runtimeDir,
    cliPath,
    port: opts.port,
    host: opts.host,
    vaultRoot,
    servicePath: paths.servicePath,
    logFile: paths.logFile,
    localUrl: `http://${opts.host === '0.0.0.0' ? '127.0.0.1' : opts.host}:${opts.port}`,
    tailscaleCommand,
    tailscaleConfigured,
    tailscaleUrl,
    ...(loadWarning ? { warning: loadWarning } : {}),
    ...(tailscaleWarning ? { tailscaleWarning } : {}),
  };

  if (opts.json) {
    emitJson(result);
  } else {
    if (staging.needsStaging) {
      console.log(`[moyu service] Staged runtime copy -> ${staging.runtimeDir}`);
    }
    console.log(`[moyu service] Wrote ${paths.servicePath}`);
    console.log(`[moyu service] Logs: ${paths.logFile}`);
    console.log(`[moyu service] Local URL: ${result.localUrl} (healthy: ${healthy ? 'yes' : 'no'})`);
    if (loaded) {
      console.log(`[moyu service] Service loaded (${paths.serviceName}).`);
    } else {
      console.error(`[moyu service] Warning: failed to load service: ${loadWarning}`);
    }
    if (opts.tailscale) {
      if (tailscaleConfigured) {
        console.log(`[moyu service] Tailscale Serve active: ${tailscaleUrl || tailscaleCommand}`);
      } else {
        console.error(`[moyu service] Tailscale Serve warning: ${tailscaleWarning}`);
      }
    }
  }

  return loaded ? 0 : 1;
}

async function cmdStatus(opts, { platform = process.platform, homeDir = os.homedir(), env = process.env } = {}) {
  const status = await inspectServiceStatus({
    platform,
    homeDir,
    serviceDir: opts.serviceDir,
    logFile: opts.logFile,
    port: opts.portExplicit ? opts.port : undefined,
    host: opts.hostExplicit ? opts.host : undefined,
    checkHealth: true,
  });
  const tsBin = findTailscaleBinary({ env, platform });
  const tsServe = getTailscaleServeStatus(tsBin, status.port);

  const payload = {
    ok: true,
    platform: status.platform,
    installed: status.installed,
    running: status.running,
    healthy: status.healthy,
    pid: status.pid,
    port: status.port,
    localUrl: status.localUrl,
    tailscaleUrl: tsServe.tailscaleUrl,
    servicePath: status.servicePath,
    logFile: status.logFile,
  };

  if (opts.json) {
    emitJson(payload);
  } else {
    console.log(`[moyu service] Platform: ${platform} (${status.serviceName})`);
    console.log(`  Installed: ${status.installed ? 'yes' : 'no'} (${status.servicePath})`);
    console.log(`  Running:   ${status.running ? `yes (PID ${status.pid ?? '?'})` : 'no'}`);
    console.log(`  Healthy:   ${status.healthy ? `yes (${status.localUrl})` : `no (${status.localUrl})`}`);
    console.log(`  Tailscale: ${tsServe.tailscaleUrl || 'not configured'}`);
    console.log(`  Log file:  ${status.logFile}`);
  }
  return 0;
}

async function cmdRestart(opts, { repoRoot = DEFAULT_REPO_ROOT, platform = process.platform, homeDir = os.homedir() } = {}) {
  const res = await restartServiceDaemon({
    repoRoot,
    platform,
    homeDir,
    serviceDir: opts.serviceDir,
    logFile: opts.logFile,
    port: opts.portExplicit ? opts.port : undefined,
    host: opts.hostExplicit ? opts.host : undefined,
    runtimeDir: opts.runtimeDir,
    stageDir: opts.stageDir,
    forceStage: opts.forceStage,
    healthTimeoutMs: 3000,
  });

  if (!res.ok) {
    if (!existsSync(res.servicePath)) {
      emitErrorHint(
        res.error || `Service definition not found at ${res.servicePath}.`,
        'moyu service install --tailscale'
      );
    } else {
      emitErrorHint(`Failed to restart ${res.serviceName}: ${res.error}`, 'moyu service status --json');
    }
    return 1;
  }

  if (opts.json) {
    emitJson({
      ok: true,
      platform,
      action: 'restart',
      healthy: res.healthy,
      staged: res.staged,
      runtimeDir: res.runtimeDir,
      servicePath: res.servicePath,
    });
  } else {
    if (res.staged) {
      console.log(`[moyu service] Re-synced runtime copy -> ${res.runtimeDir}`);
    }
    console.log(`[moyu service] Restarted ${res.serviceName} (healthy: ${res.healthy ? 'yes' : 'no'}).`);
  }
  return 0;
}

function cmdLogs(opts, { platform = process.platform, homeDir = os.homedir() } = {}) {
  const paths = getServicePaths({
    platform,
    homeDir,
    serviceDir: opts.serviceDir,
    logFile: opts.logFile,
  });
  const count = Number.isInteger(opts.lines) && opts.lines > 0 ? opts.lines : 50;

  if (!existsSync(paths.logFile)) {
    console.log(`[moyu service] Log file does not exist yet: ${paths.logFile}`);
    return 0;
  }

  const raw = readFileSync(paths.logFile, 'utf8');
  const lines = raw.replace(/\r?\n$/, '').split(/\r?\n/);
  const tail = lines.slice(-count);
  if (tail.length > 0 && !(tail.length === 1 && tail[0] === '')) {
    console.log(tail.join('\n'));
  }
  return 0;
}

function cmdUninstall(opts, { platform = process.platform, homeDir = os.homedir(), env = process.env } = {}) {
  const paths = getServicePaths({
    platform,
    homeDir,
    serviceDir: opts.serviceDir,
    logFile: opts.logFile,
  });

  if (platform === 'darwin') {
    const domain = getGuiDomain();
    const out = spawnSync('launchctl', ['bootout', `${domain}/${DEFAULT_SERVICE_LABEL}`], { encoding: 'utf8' });
    if (out.status !== 0 && existsSync(paths.servicePath)) {
      spawnSync('launchctl', ['unload', '-w', paths.servicePath], { encoding: 'utf8' });
    }
  } else {
    spawnSync('systemctl', ['--user', 'disable', '--now', DEFAULT_SYSTEMD_UNIT], { encoding: 'utf8' });
    spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
  }

  const existed = existsSync(paths.servicePath);
  if (existed) {
    rmSync(paths.servicePath, { force: true });
  }

  let tailscaleOff = false;
  let tailscaleWarning = null;
  if (opts.tailscale) {
    const tsBin = findTailscaleBinary({ env, platform });
    if (!tsBin) {
      tailscaleWarning = 'Tailscale binary not found.';
    } else {
      const offRes = spawnSync(tsBin, ['serve', `--https=${opts.port}`, 'off'], {
        encoding: 'utf8',
        timeout: 10000,
      });
      if (offRes.status === 0) {
        tailscaleOff = true;
      } else {
        tailscaleWarning = (offRes.stderr || offRes.stdout || 'tailscale serve off failed').trim();
      }
    }
  }

  const payload = {
    ok: true,
    platform,
    uninstalled: true,
    removed: existed,
    servicePath: paths.servicePath,
    tailscaleOff,
    ...(tailscaleWarning ? { tailscaleWarning } : {}),
  };

  if (opts.json) {
    emitJson(payload);
  } else {
    console.log(
      existed
        ? `[moyu service] Uninstalled and removed ${paths.servicePath}.`
        : `[moyu service] Service file was already absent (${paths.servicePath}).`
    );
    if (opts.tailscale) {
      console.log(
        tailscaleOff
          ? `[moyu service] Disabled Tailscale Serve for HTTPS port ${opts.port}.`
          : `[moyu service] Tailscale Serve off warning: ${tailscaleWarning}`
      );
    }
  }

  return 0;
}

export async function runServiceCli(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    if (!sub) {
      emitErrorHint(
        'Missing subcommand for `moyu service`. Expected one of: install, status, restart, logs, uninstall.',
        'moyu service status --json'
      );
      return 1;
    }
    printServiceHelp();
    return 0;
  }

  const opts = parseServiceFlags(rest);
  if (opts.help) {
    printServiceHelp();
    return 0;
  }

  if (sub === 'install') return cmdInstall(opts, ctx);
  if (sub === 'status') return cmdStatus(opts, ctx);
  if (sub === 'restart') return cmdRestart(opts, ctx);
  if (sub === 'logs') return cmdLogs(opts, ctx);
  if (sub === 'uninstall') return cmdUninstall(opts, ctx);

  emitErrorHint(
    `Unknown service subcommand: "${sub}". Expected one of: install, status, restart, logs, uninstall.`,
    'moyu service status --json'
  );
  return 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runServiceCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      emitErrorHint(err instanceof Error ? err.message : String(err), 'moyu service status --json');
      process.exit(1);
    });
}

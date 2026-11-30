import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addProject,
  getTree,
  markRead,
  pickDirectory,
  removeProject,
  removeWorktreeAction,
  startMaintenanceLoop,
  stopMaintenanceLoop,
  submitAction,
  syncTree,
} from './backend/api-handlers.mjs';
import { buildClassicAppBundle } from './backend/bundle-frontend.mjs';
import { writeConfig, writeJsonAtomic } from './backend/session-store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const FRONTEND_DIR = join(__dirname, 'frontend');
const SHARED_DIR = join(__dirname, 'shared');
const MAX_BODY_BYTES = 1024 * 1024;

const NO_STORE_HEADERS = Object.freeze({
  'Cache-Control': 'no-store, no-cache, must-revalidate',
});

const STATIC_ROUTES = Object.freeze({
  '/': { path: join(FRONTEND_DIR, 'index.html'), type: 'text/html; charset=utf-8' },
  '/index.html': { path: join(FRONTEND_DIR, 'index.html'), type: 'text/html; charset=utf-8' },
  '/styles.css': { path: join(FRONTEND_DIR, 'styles.css'), type: 'text/css; charset=utf-8' },
  '/app.js': { path: join(FRONTEND_DIR, 'app.js'), type: 'application/javascript; charset=utf-8' },
  '/shared/domain.mjs': {
    path: join(SHARED_DIR, 'domain.mjs'),
    type: 'application/javascript; charset=utf-8',
  },
  '/shared/prompt-builder.mjs': {
    path: join(SHARED_DIR, 'prompt-builder.mjs'),
    type: 'application/javascript; charset=utf-8',
  },
});

function initDemoGitRepo(repoDir, readmeTitle) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Focus Demo'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'demo@focus.local'], {
    stdio: 'ignore',
  });
  writeFileSync(join(repoDir, 'README.md'), `# ${readmeTitle}\n`, 'utf-8');
  execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'chore: initial commit'], {
    stdio: 'ignore',
  });
}

function createDemoWorkspace(explicitDataDir) {
  const demoRoot = realpathSync(mkdtempSync(join(tmpdir(), 'focus-canvas-demo-')));
  const projectsRoot = join(demoRoot, 'projects');
  const dataDir = explicitDataDir ? resolve(explicitDataDir) : join(demoRoot, 'plugin-data');
  mkdirSync(projectsRoot, { recursive: true });

  const focusRepo = join(projectsRoot, 'agy-focus');
  const gatewayRepo = join(projectsRoot, 'api-gateway');
  const tokensRepo = join(projectsRoot, 'design-tokens');

  initDemoGitRepo(focusRepo, 'agy-focus');
  initDemoGitRepo(gatewayRepo, 'api-gateway');
  initDemoGitRepo(tokensRepo, 'design-tokens');

  const focusWorktreesDir = join(projectsRoot, 'agy-focus.worktrees');
  mkdirSync(focusWorktreesDir, { recursive: true });
  const focusFeatWt = join(focusWorktreesDir, 'feat-canvas-ui');
  execFileSync(
    'git',
    ['-C', focusRepo, 'worktree', 'add', '-b', 'feat/canvas-ui', focusFeatWt, 'main'],
    { stdio: 'ignore' }
  );
  writeFileSync(join(focusFeatWt, 'README.md'), '# agy-focus\n\nCanvas UI work in progress.\n', 'utf-8');

  writeConfig(dataDir, {
    projects: [focusRepo, gatewayRepo, tokensRepo],
    defaultProjectRoot: projectsRoot,
  });

  const now = Date.now();
  const isoAgo = (ms) => new Date(now - ms).toISOString();

  const snapshots = [
    {
      conversationId: 'demo-wait-1',
      title: 'Refine red-dot hover transitions',
      runState: 'wait',
      cwd: focusFeatWt,
      workspacePaths: [focusFeatWt],
      lastUserInput: 'Polish Group Canvas hover slots and red-dot clarity',
      lastStartedAt: isoAgo(18 * 60_000),
      lastNotifyAt: isoAgo(2 * 60_000),
      updatedAt: isoAgo(2 * 60_000),
      terminationReason: 'NO_TOOL_CALL',
      lastEvent: 'Stop',
    },
    {
      conversationId: 'demo-run-1',
      title: 'Wire standalone HTTP integration tests',
      runState: 'running',
      cwd: focusFeatWt,
      workspacePaths: [focusFeatWt],
      lastUserInput: 'Verify standalone server API endpoints and demo fixture',
      lastStartedAt: isoAgo(45_000),
      updatedAt: isoAgo(12_000),
      lastEvent: 'PreInvocation',
    },
    {
      conversationId: 'demo-active-1',
      title: 'Audit worktree scanner boundaries',
      runState: 'idle',
      cwd: focusRepo,
      workspacePaths: [focusRepo],
      lastUserInput: 'Confirm path traversal guards in workspace-maintainer',
      lastStartedAt: isoAgo(40 * 60_000),
      lastNotifyAt: isoAgo(25 * 60_000),
      updatedAt: isoAgo(25 * 60_000),
      lastEvent: 'Stop',
    },
    {
      conversationId: 'demo-wait-2',
      title: 'Investigate burst rate-limit spikes',
      runState: 'wait',
      cwd: gatewayRepo,
      workspacePaths: [gatewayRepo],
      lastUserInput: 'Trace 429 bursts on token bucket refill window',
      lastStartedAt: isoAgo(24 * 60_000),
      lastNotifyAt: isoAgo(6 * 60_000),
      updatedAt: isoAgo(6 * 60_000),
      terminationReason: 'NO_TOOL_CALL',
      lastEvent: 'Stop',
    },
    {
      conversationId: 'demo-idle-1',
      title: 'Sync surface elevation tokens',
      runState: 'idle',
      cwd: tokensRepo,
      workspacePaths: [tokensRepo],
      lastUserInput: 'Align dark and light hairline borders',
      lastStartedAt: isoAgo(4 * 3600_000),
      lastNotifyAt: isoAgo(3 * 3600_000),
      updatedAt: isoAgo(3 * 3600_000),
      lastEvent: 'Stop',
    },
  ];

  for (const snap of snapshots) {
    writeJsonAtomic(join(dataDir, 'sessions', `${snap.conversationId}.json`), snap);
  }

  writeJsonAtomic(join(dataDir, 'read-cursors', 'demo-active-1.json'), {
    conversationId: 'demo-active-1',
    lastReadAt: isoAgo(20 * 60_000),
  });
  writeJsonAtomic(join(dataDir, 'read-cursors', 'demo-idle-1.json'), {
    conversationId: 'demo-idle-1',
    lastReadAt: isoAgo(2 * 3600_000),
  });

  return { demoRoot, projectsRoot, dataDir };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...NO_STORE_HEADERS,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        rejectBody(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        resolveBody({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectBody(Object.assign(new Error('JSON body must be an object'), { statusCode: 400 }));
          return;
        }
        resolveBody(parsed);
      } catch {
        rejectBody(Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => rejectBody(err));
  });
}

function isValidationError(err) {
  if (err?.statusCode === 400 || err?.statusCode === 413) {
    return true;
  }
  const msg = String(err?.message || '');
  return (
    msg.includes('is required') ||
    msg.includes('must be an array') ||
    msg.includes('Unsupported') ||
    msg.includes('Invalid ') ||
    msg.includes('Refusing ') ||
    msg.includes('already exists') ||
    msg.includes('does not exist') ||
    msg.includes('not a directory') ||
    msg.includes('cannot be empty')
  );
}

export async function startStandaloneServer({
  port = 4390,
  host = '127.0.0.1',
  dataDir,
  dryRun = false,
  demo = false,
  pickDirectoryNative: injectedPicker,
} = {}) {
  let demoInfo = null;
  let resolvedDataDir = dataDir ? resolve(dataDir) : undefined;

  if (demo) {
    demoInfo = createDemoWorkspace(resolvedDataDir);
    resolvedDataDir = demoInfo.dataDir;
  }

  const handlerOpts = {
    dataDir: resolvedDataDir,
    dryRun: Boolean(dryRun),
    ...(demo ? { fetchLiveConversations: async () => [] } : {}),
    ...(typeof injectedPicker === 'function' ? { pickDirectoryNative: injectedPicker } : {}),
  };

  startMaintenanceLoop(handlerOpts);

  const server = createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;

    if (method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        ...NO_STORE_HEADERS,
      });
      res.end('// Standalone mode: no Antigravity sidecar preload bridge.\n');
      return;
    }

    if (method === 'GET' && pathname === '/app.js') {
      try {
        const content = buildClassicAppBundle(__dirname);
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          ...NO_STORE_HEADERS,
        });
        res.end(content);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    if (method === 'GET' && Object.hasOwn(STATIC_ROUTES, pathname)) {
      try {
        const asset = STATIC_ROUTES[pathname];
        const content = readFileSync(asset.path, 'utf-8');
        res.writeHead(200, {
          'Content-Type': asset.type,
          ...NO_STORE_HEADERS,
        });
        res.end(content);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    try {
      if (pathname === '/api/tree' && method === 'GET') {
        sendJson(res, 200, await getTree({}, handlerOpts));
        return;
      }
      if (pathname === '/api/tree' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await getTree(body, handlerOpts));
        return;
      }
      if (pathname === '/api/sync' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await syncTree(body, handlerOpts));
        return;
      }
      if (pathname === '/api/projects/add' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await addProject(body, handlerOpts));
        return;
      }
      if (pathname === '/api/projects/remove' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await removeProject(body, handlerOpts));
        return;
      }
      if (pathname === '/api/worktrees/remove' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await removeWorktreeAction(body, handlerOpts));
        return;
      }
      if (pathname === '/api/pick-directory' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await pickDirectory(body, handlerOpts));
        return;
      }
      if (pathname === '/api/sessions/read' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await markRead(body, handlerOpts));
        return;
      }
      if (pathname === '/api/actions' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await submitAction(body, handlerOpts));
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, error: `Unknown API endpoint: ${method} ${pathname}` });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE_HEADERS });
      res.end('Not Found');
    } catch (err) {
      const status = err?.statusCode || (isValidationError(err) ? 400 : 500);
      sendJson(res, status, { ok: false, error: err?.message || 'Internal server error' });
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const actualHost = typeof addr === 'object' && addr ? addr.address : host;
  const url = `http://${actualHost}:${actualPort}`;

  let closed = false;
  async function close() {
    if (closed) {
      return;
    }
    closed = true;
    stopMaintenanceLoop(resolvedDataDir);
    await new Promise((resolveClose) => {
      server.close(() => resolveClose());
    });
    if (demoInfo?.demoRoot) {
      rmSync(demoInfo.demoRoot, { recursive: true, force: true });
    }
  }

  return {
    server,
    url,
    host: actualHost,
    port: actualPort,
    dataDir: resolvedDataDir,
    demoRoot: demoInfo?.demoRoot || null,
    projectsRoot: demoInfo?.projectsRoot || null,
    close,
  };
}

function parseCliArgs(argv) {
  const opts = {
    port: 4390,
    host: '127.0.0.1',
    dataDir: undefined,
    dryRun: false,
    demo: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[i + 1], 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        opts.port = parsed;
      }
      i += 1;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number.parseInt(arg.slice('--port='.length), 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        opts.port = parsed;
      }
    } else if (arg === '--host' && argv[i + 1]) {
      opts.host = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      opts.dataDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--demo') {
      opts.demo = true;
    }
  }

  return opts;
}

const isDirectRun =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === resolve(__filename);

if (isDirectRun) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  const handle = await startStandaloneServer(cliOpts);
  const modeLabel = [
    cliOpts.demo ? 'demo' : 'live',
    cliOpts.dryRun ? 'dry-run' : 'exec',
  ].join(', ');
  console.log(`Focus Canvas standalone (${modeLabel}) listening on ${handle.url}`);

  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

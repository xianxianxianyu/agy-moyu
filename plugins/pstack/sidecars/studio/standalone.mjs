#!/usr/bin/env node
/**
 * @fileoverview Standalone HTTP server for pstack Studio preview & automated testing.
 *
 * Usage:
 *   node sidecars/studio/standalone.mjs [--port 8790] [--workspace /path/to/repo]
 */

import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalog, DEFAULT_PLUGIN_ROOT, readCatalogSourceFile } from './backend/catalog-builder.mjs';
import { buildClassicAppBundle } from './backend/bundle-frontend.mjs';
import { applyPluginUpdate, checkForPluginUpdate, dismissPluginUpdate } from './backend/plugin-updater.mjs';
import { checkWorkspaceHealth } from './backend/workspace-health.mjs';
import {
  addSkillDir,
  createUserPrinciple,
  deleteUserItem,
  readUsageStats,
  readUserConfig,
  recordUsage,
  removeSkillDir,
  resetUsageStats,
  updateUiSettings,
} from './backend/user-store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = join(__dirname, 'frontend');
const SHARED_DIR = join(__dirname, 'shared');

function normalizeBasePath(basePath) {
  const raw = String(basePath || '').trim();
  if (!raw || raw === '/') return '';
  const withLead = raw.startsWith('/') ? raw : `/${raw}`;
  return withLead.replace(/\/+$/, '');
}

function buildStandalonePreloadJs(defaultWorkspaceUri, basePath = '') {
  const cleanBase = normalizeBasePath(basePath);
  return `
(function() {
  const BASE = ${JSON.stringify(cleanBase)};
  const withBase = (u) => {
    if (!BASE || typeof u !== 'string' || !u.startsWith('/')) return u;
    if (u === BASE || u.startsWith(BASE + '/')) return u;
    return BASE + u;
  };
  window.__STUDIO_BASE_PATH__ = BASE;

  const wsList = ${JSON.stringify(defaultWorkspaceUri ? [defaultWorkspaceUri] : [])};
  const listeners = new Set();
  window.__standaloneDispatched = [];

  window.sidecar = {
    conversationId: 'standalone-preview-conv',
    isStandalonePreview: true,
    fetch(url, options = {}) {
      const headers = new Headers(options.headers || {});
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      return fetch(withBase(url), { ...options, headers });
    },
    async getWorkspaceUris() {
      return [...wsList];
    },
    onWorkspaceChange(fn) {
      if (typeof fn === 'function') {
        listeners.add(fn);
        queueMicrotask(() => fn([...wsList]));
      }
      return () => listeners.delete(fn);
    },
    agent: {
      async sendMessage(message, convId) {
        const res = await fetch(withBase('/_sidecar/send-message'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: convId || 'standalone-preview-conv', message })
        });
        if (!res.ok) throw new Error(await res.text());
        const json = await res.json();
        window.__standaloneDispatched.push({ action: 'sendMessage', message, json });
        return json;
      },
      async startConversation(message, title) {
        const res = await fetch(withBase('/api/new-conversation'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message, title })
        });
        if (!res.ok) throw new Error(await res.text());
        const json = await res.json();
        window.__standaloneDispatched.push({ action: 'startConversation', message, title, json });
        return json;
      },
      async getConversationMetadata() {
        return { response: { conversationMetadata: { metadata: { projectId: 'standalone-proj' } } } };
      }
    },
    ui: {
      toggleAuxPane() {},
      toggleConversation() {},
      addArtifactComment() {}
    }
  };
})();
`;
}

function rewriteIndexHtmlForBasePath(html, basePath) {
  const cleanBase = normalizeBasePath(basePath);
  if (!cleanBase) return html;
  return html
    .replace('src="/preload.js"', `src="${cleanBase}/preload.js"`)
    .replace('href="/styles.css"', `href="${cleanBase}/styles.css"`)
    .replace('src="/app.js"', `src="${cleanBase}/app.js"`);
}

export function createStudioRequestHandler({
  basePath = '',
  host = '127.0.0.1',
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  workspacePath = DEFAULT_PLUGIN_ROOT,
  userDir,
  geminiConfigDir,
} = {}) {
  const cleanBase = normalizeBasePath(basePath);
  const dispatchedMessages = [];
  const defaultWsUri = workspacePath ? `file://${workspacePath}` : '';
  const buildCatalogOpts = (data = {}) => ({
    ...(userDir ? { userDir } : {}),
    ...(geminiConfigDir ? { geminiConfigDir } : {}),
    workspaceUris: Array.isArray(data?.workspaceUris) ? data.workspaceUris : [],
    fallbackWorkspacePath: workspacePath,
  });

  function handleRequest(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers?.host || host}`);
    let pathname = url.pathname;
    if (cleanBase) {
      if (pathname === cleanBase) {
        pathname = '/';
      } else if (pathname.startsWith(`${cleanBase}/`)) {
        pathname = pathname.slice(cleanBase.length) || '/';
      } else {
        return false;
      }
    }

    const sendJson = (status, payload) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(payload));
    };
    const sendFile = (absPath, contentType, transform) => {
      if (!existsSync(absPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const raw = readFileSync(absPath, 'utf-8');
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      });
      res.end(typeof transform === 'function' ? transform(raw) : raw);
    };

    if (req.method === 'GET') {
      if (pathname === '/') {
        sendFile(join(FRONTEND_DIR, 'index.html'), 'text/html; charset=utf-8', (html) =>
          rewriteIndexHtmlForBasePath(html, cleanBase)
        );
        return true;
      }
      if (pathname === '/styles.css') {
        sendFile(join(FRONTEND_DIR, 'styles.css'), 'text/css; charset=utf-8');
        return true;
      }
      if (pathname === '/avatars/poteto.svg') {
        sendFile(join(FRONTEND_DIR, 'avatars', 'poteto.svg'), 'image/svg+xml; charset=utf-8');
        return true;
      }
      if (pathname === '/avatars/xianxianxianyu.svg') {
        sendFile(join(FRONTEND_DIR, 'avatars', 'xianxianxianyu.svg'), 'image/svg+xml; charset=utf-8');
        return true;
      }
      if (pathname === '/app.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        });
        res.end(buildClassicAppBundle(__dirname));
        return true;
      }
      if (pathname === '/shared/prompt-composer.mjs') {
        sendFile(join(SHARED_DIR, 'prompt-composer.mjs'), 'application/javascript; charset=utf-8');
        return true;
      }
      if (pathname === '/shared/flowchart-svg.mjs') {
        sendFile(join(SHARED_DIR, 'flowchart-svg.mjs'), 'application/javascript; charset=utf-8');
        return true;
      }
      if (pathname === '/shared/markdown-wysiwyg.mjs') {
        sendFile(join(SHARED_DIR, 'markdown-wysiwyg.mjs'), 'application/javascript; charset=utf-8');
        return true;
      }
      if (pathname === '/preload.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        });
        res.end(buildStandalonePreloadJs(defaultWsUri, cleanBase));
        return true;
      }
      if (pathname === '/api/catalog') {
        sendJson(200, buildCatalog(pluginRoot, buildCatalogOpts()));
        return true;
      }
      if (pathname === '/api/debug-dispatched') {
        sendJson(200, { items: dispatchedMessages });
        return true;
      }
    }

    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          const data = body ? JSON.parse(body) : {};
          const opts = buildCatalogOpts(data);
          if (pathname === '/api/catalog') {
            return sendJson(200, buildCatalog(pluginRoot, opts));
          }
          if (pathname === '/api/health') {
            return sendJson(
              200,
              checkWorkspaceHealth({
                workspaceUris: Array.isArray(data.workspaceUris) ? data.workspaceUris : [],
                fallbackWorkspacePath: workspacePath,
              })
            );
          }
          if (pathname === '/api/source') {
            return sendJson(200, readCatalogSourceFile(data.relPath, pluginRoot, opts));
          }
          if (pathname === '/api/settings') {
            return sendJson(200, {
              settings: readUserConfig(userDir),
              usage: readUsageStats(userDir),
            });
          }
          if (pathname === '/api/settings/ui') {
            const settings = updateUiSettings(data || {}, userDir);
            return sendJson(200, {
              ok: true,
              settings,
              catalog: buildCatalog(pluginRoot, opts),
            });
          }
          if (pathname === '/api/settings/skill-dirs/add') {
            const added = addSkillDir({ path: data?.path, label: data?.label }, userDir);
            return sendJson(200, {
              ok: true,
              ...added,
              catalog: buildCatalog(pluginRoot, opts),
            });
          }
          if (pathname === '/api/settings/skill-dirs/remove') {
            const settings = removeSkillDir(data?.path, userDir);
            return sendJson(200, {
              ok: true,
              settings,
              catalog: buildCatalog(pluginRoot, opts),
            });
          }
          if (pathname === '/api/settings/create-principle') {
            const created = createUserPrinciple(data || {}, userDir);
            return sendJson(200, {
              ok: true,
              created,
              catalog: buildCatalog(pluginRoot, opts),
            });
          }
          if (pathname === '/api/settings/delete-item') {
            const removed = deleteUserItem({ kind: data?.kind, id: data?.id }, userDir);
            return sendJson(200, {
              ok: true,
              removed,
              catalog: buildCatalog(pluginRoot, opts),
            });
          }
          if (pathname === '/api/usage/record') {
            const usage = recordUsage(data || {}, userDir);
            return sendJson(200, { ok: true, usage });
          }
          if (pathname === '/api/usage/reset') {
            const usage = resetUsageStats(userDir);
            return sendJson(200, { ok: true, usage });
          }
          if (pathname === '/api/update/check') {
            checkForPluginUpdate({
              pluginRoot,
              userDir,
              force: Boolean(data?.force),
            })
              .then((payload) => sendJson(200, payload))
              .catch((err) => sendJson(500, { error: err.message }));
            return;
          }
          if (pathname === '/api/update/dismiss') {
            return sendJson(200, dismissPluginUpdate({ target: data?.target || '', userDir }));
          }
          if (pathname === '/api/update/apply') {
            applyPluginUpdate({ pluginRoot, userDir })
              .then((result) => {
                const catalog = buildCatalog(pluginRoot, opts);
                sendJson(200, { ...result, catalog });
              })
              .catch((err) => sendJson(500, { error: err.message }));
            return;
          }
          if (pathname === '/_sidecar/send-message') {
            const entry = {
              mode: 'standalone-preview',
              action: 'send-message',
              conversationId: data.conversationId || 'standalone-preview-conv',
              message: data.message || '',
              at: new Date().toISOString(),
            };
            dispatchedMessages.push(entry);
            return sendJson(200, { ok: true, preview: true, entry });
          }
          if (pathname === '/api/new-conversation') {
            const entry = {
              mode: 'standalone-preview',
              action: 'new-conversation',
              conversationId: `preview-new-${dispatchedMessages.length + 1}`,
              title: data.title || '',
              message: data.message || '',
              at: new Date().toISOString(),
            };
            dispatchedMessages.push(entry);
            return sendJson(200, { ok: true, preview: true, conversationId: entry.conversationId, entry });
          }
          return sendJson(404, { error: 'Unknown API route' });
        } catch (err) {
          return sendJson(500, { error: err.message });
        }
      });
      return true;
    }

    res.writeHead(404);
    res.end('Not found');
    return true;
  }

  return { handleRequest, dispatchedMessages };
}

export function createStandaloneStudioServer({
  host = '127.0.0.1',
  port = 0,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  workspacePath = DEFAULT_PLUGIN_ROOT,
  userDir,
  geminiConfigDir,
} = {}) {
  const { handleRequest, dispatchedMessages } = createStudioRequestHandler({
    basePath: '',
    host,
    pluginRoot,
    workspacePath,
    userDir,
    geminiConfigDir,
  });

  const server = createServer((req, res) => {
    handleRequest(req, res);
  });

  return {
    server,
    dispatchedMessages,
    start() {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          const addr = server.address();
          resolve({
            host,
            port: addr.port,
            url: `http://${host}:${addr.port}`,
          });
        });
      });
    },
    stop() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function parseCliArgs(argv) {
  let port = 8790;
  let host = '127.0.0.1';
  let workspacePath = DEFAULT_PLUGIN_ROOT;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) {
      port = parseInt(argv[++i], 10);
    } else if (argv[i] === '--host' && argv[i + 1]) {
      host = argv[++i];
    } else if (argv[i] === '--workspace' && argv[i + 1]) {
      workspacePath = argv[++i];
    }
  }
  return { port, host, workspacePath };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const opts = parseCliArgs(process.argv.slice(2));
  const instance = createStandaloneStudioServer(opts);
  const info = await instance.start();
  console.log(`[pstack-studio] Standalone preview listening at ${info.url}`);
  process.on('SIGINT', async () => {
    await instance.stop();
    process.exit(0);
  });
  process.on('SIGTERM', async () => {
    await instance.stop();
    process.exit(0);
  });
}

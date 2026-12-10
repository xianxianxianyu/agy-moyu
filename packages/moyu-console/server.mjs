#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, watch as fsWatch } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getSystemStatus } from "./lib/system-info.mjs";
import { expandHome, isValidSlug, VaultManager } from "./lib/vault-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..", "..");
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendError(res, err) {
  const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  const message = err instanceof Error ? err.message : String(err || "Internal server error");
  sendJson(res, status, { error: message });
}

async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error("Request body too large.");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          resolve(parsed);
        } else {
          const err = new Error("Expected JSON object body.");
          err.statusCode = 400;
          reject(err);
        }
      } catch {
        const err = new Error("Invalid JSON body.");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

async function serveStatic(res, reqPath) {
  if (reqPath === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  const cleanPath = reqPath === "/" ? "/index.html" : reqPath;
  const normalized = path.posix.normalize(cleanPath);
  if (normalized.includes("..")) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }
  const filePath = path.join(PUBLIC_DIR, normalized);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const content = await readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(content);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    sendError(res, err);
  }
}

export async function createConsoleServer(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const vaultRoot = expandHome(options.vaultRoot || path.join(os.homedir(), ".moyu", "vault"));
  const extraRoots = (options.extraRoots || []).filter(Boolean).map((r) => expandHome(r));
  const host = options.host || "127.0.0.1";
  const requestedPort = options.port !== undefined ? Number(options.port) : 3847;
  const watchEnabled = options.watch !== false;

  const vaults = new VaultManager({ vaultRoot, extraRoots, repoRoot });
  const sseClients = new Set();

  function broadcast(payload) {
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(line);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  // Debounced live file watcher + lightweight fallback polling
  const watchers = [];
  const pendingSlugs = new Map();
  let pollTimer = null;
  let lastSnapshot = "";
  let heartbeatTimer = null;

  function scheduleVaultBroadcast(slug) {
    const key = slug || "*";
    if (pendingSlugs.has(key)) clearTimeout(pendingSlugs.get(key));
    const timer = setTimeout(() => {
      pendingSlugs.delete(key);
      broadcast({
        type: "vault-changed",
        slug: slug || null,
        timestamp: new Date().toISOString(),
      });
    }, 180);
    timer.unref?.();
    pendingSlugs.set(key, timer);
  }

  function setupWatchers() {
    if (!watchEnabled) return;
    const roots = vaults.getAllRoots();
    for (const root of roots) {
      if (!existsSync(root)) continue;
      try {
        const watcher = fsWatch(root, { recursive: true }, (_eventType, filename) => {
          if (!filename) {
            scheduleVaultBroadcast(null);
            return;
          }
          const normalized = String(filename).replace(/\\/g, "/");
          const firstSeg = normalized.split("/")[0];
          if (firstSeg && !firstSeg.startsWith(".") && isValidSlug(firstSeg)) {
            scheduleVaultBroadcast(firstSeg);
          } else {
            scheduleVaultBroadcast(null);
          }
        });
        watcher.on("error", () => {
          // polling fallback covers watcher errors cleanly
        });
        watchers.push(watcher);
      } catch {
        // non-recursive platform fallback handled by poll timer
      }
    }

    // Light polling fallback (also catches roots created after server startup)
    pollTimer = setInterval(async () => {
      if (sseClients.size === 0) return;
      try {
        const list = await vaults.listVaults();
        const snap = list.map((v) => `${v.slug}:${v.updatedAt}:${v.nodesCount}:${v.evidenceCount}`).join("|");
        if (lastSnapshot && snap !== lastSnapshot) {
          broadcast({
            type: "vault-changed",
            slug: null,
            timestamp: new Date().toISOString(),
          });
        }
        lastSnapshot = snap;
      } catch {
        // ignore transient fs errors
      }
    }, 3000);
    pollTimer.unref?.();

    heartbeatTimer = setInterval(() => {
      for (const client of sseClients) {
        try {
          client.write(`: ping ${Date.now()}\n\n`);
        } catch {
          sseClients.delete(client);
        }
      }
    }, 25_000);
    heartbeatTimer.unref?.();
  }

  async function handleApi(req, res, parsedUrl) {
    const pathname = parsedUrl.pathname;
    const method = (req.method || "GET").toUpperCase();

    // SSE stream
    if (method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ type: "connected", timestamp: new Date().toISOString() })}\n\n`);
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    // List vaults
    if (method === "GET" && pathname === "/api/vaults") {
      const list = await vaults.listVaults();
      sendJson(res, 200, { vaults: list, vaultRoot, extraRoots });
      return;
    }

    // Create vault
    if (method === "POST" && pathname === "/api/vaults") {
      const body = await readJsonBody(req);
      const created = await vaults.createVault(body);
      broadcast({ type: "vault-changed", slug: created.slug, timestamp: new Date().toISOString() });
      sendJson(res, 201, created);
      return;
    }

    // Cross-vault search
    if (method === "GET" && pathname === "/api/search") {
      const q = parsedUrl.searchParams.get("q") || "";
      const limit = Math.min(60, Math.max(1, Number(parsedUrl.searchParams.get("limit")) || 30));
      const data = await vaults.searchVaults(q, limit);
      sendJson(res, 200, data);
      return;
    }

    // System / Plugins / Providers / Orca Bridge
    if (method === "GET" && pathname === "/api/system") {
      const info = await getSystemStatus({ repoRoot, vaultRoot, extraRoots });
      sendJson(res, 200, info);
      return;
    }

    // Vault-scoped routes: /api/vaults/:slug[/:action]
    const vaultMatch = pathname.match(/^\/api\/vaults\/([^/]+)(?:\/([^/]+))?$/);
    if (vaultMatch) {
      const slug = decodeURIComponent(vaultMatch[1]);
      const action = vaultMatch[2] || "";

      if (!isValidSlug(slug)) {
        sendJson(res, 400, { error: "Invalid vault slug." });
        return;
      }

      if (method === "GET" && !action) {
        const focus = parsedUrl.searchParams.get("focus") || null;
        const depth = Number(parsedUrl.searchParams.get("depth")) || 1;
        const theme = parsedUrl.searchParams.get("theme") || "paper";
        const detail = await vaults.getVault(slug, { focus, depth, theme });
        if (!detail) {
          sendJson(res, 404, { error: `Vault "${slug}" not found.` });
          return;
        }
        sendJson(res, 200, detail);
        return;
      }

      if (method === "POST" && action === "mutate") {
        const body = await readJsonBody(req);
        const updated = await vaults.mutateVault(slug, body);
        broadcast({ type: "vault-changed", slug, timestamp: new Date().toISOString() });
        sendJson(res, 200, updated);
        return;
      }

      if (method === "POST" && action === "undo") {
        const body = await readJsonBody(req);
        const updated = await vaults.undoVault(slug, {
          focus: body.focus || null,
          depth: body.depth || 1,
          theme: body.theme || "paper",
        });
        broadcast({ type: "vault-changed", slug, timestamp: new Date().toISOString() });
        sendJson(res, 200, updated);
        return;
      }

      if (method === "POST" && action === "pivot-seed") {
        const body = await readJsonBody(req);
        const seed = await vaults.getPivotSeed(slug, body.nodeId || null);
        sendJson(res, 200, seed);
        return;
      }

      if (method === "POST" && action === "hydrate") {
        const body = await readJsonBody(req);
        const result = await vaults.hydrateVault(slug, {
          nodeId: body.nodeId || null,
          sources: body.sources || "web,github,hn",
          theme: body.theme || "paper",
          focus: body.focus || null,
          depth: body.depth || 1,
        });
        broadcast({ type: "vault-changed", slug, timestamp: new Date().toISOString() });
        sendJson(res, 200, result);
        return;
      }
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || `${host}:${requestedPort}`}`);
      if (parsedUrl.pathname.startsWith("/api/")) {
        await handleApi(req, res, parsedUrl);
      } else {
        await serveStatic(res, parsedUrl.pathname);
      }
    } catch (err) {
      if (!res.headersSent) {
        sendError(res, err);
      } else {
        res.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  setupWatchers();

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : requestedPort;
  const url = `http://${host}:${port}`;

  async function close() {
    if (pollTimer) clearInterval(pollTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    for (const timer of pendingSlugs.values()) clearTimeout(timer);
    pendingSlugs.clear();
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    port,
    host,
    url,
    vaultRoot,
    extraRoots,
    broadcast,
    close,
  };
}

function openUrlInBrowser(url) {
  const platform = process.platform;
  const cmd = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    // ignore browser launch errors on headless environments
  }
}

function parseCliArgs(argv) {
  const opts = {
    vaultRoot: process.env.MOYU_VAULT_ROOT || path.join(os.homedir(), ".moyu", "vault"),
    extraRoots: [],
    port: 3847,
    host: "127.0.0.1",
    repoRoot: DEFAULT_REPO_ROOT,
    open: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--vault-root" && argv[i + 1]) {
      opts.vaultRoot = argv[++i];
    } else if (arg.startsWith("--vault-root=")) {
      opts.vaultRoot = arg.slice("--vault-root=".length);
    } else if (arg === "--extra-roots" && argv[i + 1]) {
      const val = argv[++i];
      opts.extraRoots.push(...val.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith("--extra-roots=")) {
      const val = arg.slice("--extra-roots=".length);
      opts.extraRoots.push(...val.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg === "--port" && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (arg.startsWith("--port=")) {
      opts.port = Number(arg.slice("--port=".length));
    } else if (arg === "--host" && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg.startsWith("--host=")) {
      opts.host = arg.slice("--host=".length);
    } else if (arg === "--repo-root" && argv[i + 1]) {
      opts.repoRoot = argv[++i];
    } else if (arg === "--open") {
      opts.open = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`moyu ui — Local Knowledge Vault & Plugin Governance Console

Usage:
  moyu ui [options]
  node packages/moyu-console/server.mjs [options]

Options:
  --vault-root <dir>     Primary knowledge vault root (default: ~/.moyu/vault)
  --extra-roots <dirs>   Comma-separated extra vault roots (e.g. .research)
  --port <num>           HTTP port (default: 3847)
  --host <addr>          Bind address (default: 127.0.0.1)
  --open                 Automatically open the console URL in your browser
  --repo-root <dir>      agy-moyu monorepo root
`);
      process.exit(0);
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  createConsoleServer(opts)
    .then((inst) => {
      console.log(`[moyu-console] listening on ${inst.url}`);
      console.log(`[moyu-console] vault root: ${inst.vaultRoot}`);
      if (inst.extraRoots.length > 0) {
        console.log(`[moyu-console] extra roots: ${inst.extraRoots.join(", ")}`);
      }
      if (opts.open) {
        openUrlInBrowser(inst.url);
      }
      const shutdown = async () => {
        await inst.close();
        process.exit(0);
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error("[moyu-console] fatal:", err);
      process.exit(1);
    });
}

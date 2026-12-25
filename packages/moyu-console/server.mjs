#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, watch as fsWatch } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";

import { createStudioRequestHandler } from "../../plugins/pstack/sidecars/studio/standalone.mjs";
import {
  BALL_MANIFEST_URL,
  fetchBallReleaseManifest,
  getBallStatus,
  parseDesktopScaleArg,
  readDesktopDisplayConfig,
  startBall,
  stopBall,
  updateBall,
  updateBallConfig,
  updateDesktopDisplayConfig,
} from "../../scripts/lib/ball-cli.mjs";
import {
  backlinksCorpusNode,
  listCorpusNode,
  searchCorpusNode,
  showCorpusNode,
} from "../../scripts/lib/corpus-cli.mjs";
import { setupOrcaBot } from "../../scripts/lib/orca-cli.mjs";
import { getMultiStoreRevision, resolvePeleDataDirs } from "../../scripts/lib/pele-cli.mjs";
import {
  findTailscaleBinary,
  getTailscaleServeStatus,
  getTailscaleStatus,
} from "../../scripts/lib/tailscale.mjs";
import {
  getUpdaterStatus,
  MAX_INTERVAL_SEC,
  MIN_INTERVAL_SEC,
  readRuntimeMeta,
  runSafeUpdate,
  updateAutoUpdateConfig,
} from "../../scripts/lib/updater-cli.mjs";
import { createHubRpc } from "./lib/hub-rpc.mjs";
import { createMcpHandler } from "./lib/mcp-handler.mjs";
import {
  getPeleDiagramDetail,
  getPluginDetail,
} from "./lib/plugin-catalog.mjs";
import {
  getProvidersStatus,
  testProviderConnectivity,
  updateProviderConfig,
} from "./lib/provider-config.mjs";
import {
  deriveHubOrigin,
  readClientSkillMarkdown,
  renderInstallScript,
  renderRemoteMoyuScript,
} from "./lib/remote-client.mjs";
import { getSystemStatus, scanOrcaBots } from "./lib/system-info.mjs";
import { readUiPreferences, updateUiPreferences } from "./lib/ui-preferences.mjs";
import { expandHome, isValidSlug, VaultManager } from "./lib/vault-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..", "..");
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const COMPRESSION_MIN_BYTES = 1024;
const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(?:application\/(?:json|javascript|manifest\+json)|text\/(?:html|css|javascript|plain|markdown|x-python|x-sh)|image\/svg\+xml)\b/i;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export function resolveHubBuildMeta(repoRoot = DEFAULT_REPO_ROOT) {
  const root = path.resolve(repoRoot || DEFAULT_REPO_ROOT);
  let version = "1.0.0";
  let pkgGitHead = null;
  try {
    const pkgPath = path.join(root, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (typeof pkg?.version === "string" && pkg.version.trim()) {
        version = pkg.version.trim();
      }
      if (typeof pkg?.gitHead === "string" && pkg.gitHead.trim()) {
        pkgGitHead = pkg.gitHead.trim();
      }
    }
  } catch {
    // ignore malformed package.json
  }

  let commit = null;
  if (existsSync(path.join(root, ".git"))) {
    const res = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      timeout: 2500,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    if (res.status === 0 && typeof res.stdout === "string" && res.stdout.trim()) {
      commit = res.stdout.trim();
    }
  }

  if (!commit) {
    const runtimeMeta = readRuntimeMeta(root);
    if (runtimeMeta?.currentSha) {
      commit = runtimeMeta.currentSha;
    }
  }

  if (!commit && pkgGitHead) {
    commit = pkgGitHead;
  }

  return {
    version,
    commit,
    shortCommit: commit ? commit.slice(0, 7) : null,
  };
}

function negotiateEncoding(acceptEncodingHeader, byteLength) {
  if (byteLength <= COMPRESSION_MIN_BYTES || !acceptEncodingHeader) return null;
  const header = String(acceptEncodingHeader).toLowerCase();
  let brQ = null;
  let gzipQ = null;
  let starQ = null;

  for (const part of header.split(",")) {
    const segs = part.split(";").map((s) => s.trim()).filter(Boolean);
    if (segs.length === 0) continue;
    const token = segs[0];
    let q = 1;
    for (let i = 1; i < segs.length; i += 1) {
      const m = segs[i].match(/^q=([0-9.]+)$/);
      if (m) {
        const parsed = Number(m[1]);
        q = Number.isFinite(parsed) ? parsed : 0;
        break;
      }
    }
    if (token === "br") brQ = q;
    else if (token === "gzip") gzipQ = q;
    else if (token === "*") starQ = q;
  }

  const effectiveBr = brQ !== null ? brQ : starQ !== null ? starQ : 0;
  const effectiveGzip = gzipQ !== null ? gzipQ : starQ !== null ? starQ : 0;
  if (effectiveBr <= 0 && effectiveGzip <= 0) return null;
  if (effectiveBr >= effectiveGzip) return "br";
  return "gzip";
}

function compressBuffer(buf, encoding) {
  if (encoding === "br") {
    return brotliCompressSync(buf, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    });
  }
  if (encoding === "gzip") {
    return gzipSync(buf, { level: 6 });
  }
  return buf;
}

function computeWeakEtag(buf) {
  const digest = createHash("sha1").update(buf).digest("base64url").slice(0, 20);
  return `W/"${buf.length.toString(16)}-${digest}"`;
}

function stripWeakPrefix(tag) {
  return String(tag || "").trim().replace(/^W\//i, "");
}

function matchesIfNoneMatch(headerVal, etag) {
  if (!headerVal || !etag) return false;
  const raw = String(headerVal).trim();
  if (!raw) return false;
  if (raw === "*") return true;
  const target = stripWeakPrefix(etag);
  return raw.split(",").some((candidate) => stripWeakPrefix(candidate) === target);
}

function mergeVary(headers, token) {
  const existingKey = Object.keys(headers).find((k) => k.toLowerCase() === "vary");
  if (!existingKey) {
    headers.Vary = token;
    return;
  }
  const values = String(headers[existingKey] || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!values.some((v) => v.toLowerCase() === token.toLowerCase())) {
    values.push(token);
  }
  headers[existingKey] = values.join(", ");
}

function sendPayload(
  req,
  res,
  { statusCode, contentType, body, cacheControl = "no-store", etag = false, extraHeaders = {} },
) {
  const rawBuf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const compressible = COMPRESSIBLE_CONTENT_TYPE_RE.test(contentType || "");
  const headers = { ...extraHeaders };
  if (contentType) headers["Content-Type"] = contentType;
  if (cacheControl) headers["Cache-Control"] = cacheControl;
  if (compressible) {
    mergeVary(headers, "Accept-Encoding");
  }

  const method = String(req?.method || "GET").toUpperCase();
  if (etag && statusCode === 200 && (method === "GET" || method === "HEAD")) {
    const tag = computeWeakEtag(rawBuf);
    headers.ETag = tag;
    if (matchesIfNoneMatch(req?.headers?.["if-none-match"], tag)) {
      const notModHeaders = { ETag: tag };
      if (cacheControl) notModHeaders["Cache-Control"] = cacheControl;
      const varyKey = Object.keys(headers).find((k) => k.toLowerCase() === "vary");
      if (varyKey) notModHeaders.Vary = headers[varyKey];
      res.writeHead(304, notModHeaders);
      res.end();
      return;
    }
  }

  let outBuf = rawBuf;
  const encoding = compressible
    ? negotiateEncoding(req?.headers?.["accept-encoding"], rawBuf.length)
    : null;
  if (encoding) {
    outBuf = compressBuffer(rawBuf, encoding);
    headers["Content-Encoding"] = encoding;
  }
  headers["Content-Length"] = outBuf.length;
  res.writeHead(statusCode, headers);
  res.end(method === "HEAD" ? "" : outBuf);
}

function sendJson(res, statusCode, data, extraHeaders = {}, opts = {}) {
  const body = JSON.stringify(data);
  const etag = Boolean(opts.etag);
  sendPayload(opts.req || res.req, res, {
    statusCode,
    contentType: "application/json; charset=utf-8",
    body,
    cacheControl: opts.cacheControl ?? (etag ? "no-cache" : "no-store"),
    etag,
    extraHeaders,
  });
}

function sendCacheableJson(req, res, statusCode, data, extraHeaders = {}) {
  sendJson(res, statusCode, data, extraHeaders, {
    req,
    etag: true,
    cacheControl: "no-cache",
  });
}

function safeDecodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function buildUiPrefsCorsHeaders(req) {
  const origin = req.headers?.origin ? String(req.headers.origin) : "*";
  return {
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function sendError(res, err) {
  const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  if (err?.payload && typeof err.payload === "object") {
    sendJson(res, status, err.payload);
    return;
  }
  const message = err instanceof Error ? err.message : String(err || "Internal server error");
  sendJson(res, status, { ok: false, error: message });
}

function verifyBearerToken(req, expectedToken) {
  if (!expectedToken) return true;
  const auth = String(req.headers.authorization || "");
  if (!auth.startsWith("Bearer ")) return false;
  const provided = auth.slice("Bearer ".length).trim();
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

function requiresAuth(method, pathname) {
  if (pathname === "/mcp" || pathname.startsWith("/api/rpc/")) {
    return true;
  }
  if (
    (method === "POST" || method === "PUT" || method === "DELETE") &&
    (pathname === "/api/vaults" ||
      pathname.startsWith("/api/vaults/") ||
      pathname.startsWith("/api/providers/") ||
      pathname.startsWith("/api/updater/") ||
      pathname.startsWith("/api/ball/") ||
      pathname === "/api/orca/setup")
  ) {
    return true;
  }
  return false;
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

async function serveStatic(req, res, reqPath) {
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
    sendPayload(req, res, {
      statusCode: 200,
      contentType: MIME_TYPES[ext] || "application/octet-stream",
      body: content,
      cacheControl: "no-cache, must-revalidate",
      etag: true,
    });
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
  const corpusRoot = options.corpusRoot !== undefined ? String(options.corpusRoot) : "";
  const extraRoots = (options.extraRoots || []).filter(Boolean).map((r) => expandHome(r));
  const peleDataDir = options.peleDataDir ? expandHome(options.peleDataDir) : undefined;
  const peleEnv = options.peleEnv || process.env;
  const secretsFile = options.secretsFile ? expandHome(options.secretsFile) : undefined;
  const botsRoot = options.botsRoot ? expandHome(options.botsRoot) : undefined;
  const updaterEnv = options.updaterEnv || process.env;
  const updaterServiceDir = String(options.updaterServiceDir || "");
  const updaterRepoRoot = options.updaterRepoRoot ? path.resolve(options.updaterRepoRoot) : repoRoot;
  const updaterFetchImpl = options.updaterFetchImpl || globalThis.fetch;
  const ballEnv = options.ballEnv || options.updaterEnv || options.uiEnv || process.env;
  const ballServiceDir = String(options.ballServiceDir || updaterServiceDir || "");
  const ballFetchImpl = options.ballFetchImpl || updaterFetchImpl || globalThis.fetch;
  const uiEnv = options.uiEnv || options.ballEnv || options.updaterEnv || process.env;
  const resolvedHubBuild = options.hubBuild || resolveHubBuildMeta(repoRoot);
  const hubBuild = options.hubCommit
    ? {
        ...resolvedHubBuild,
        commit: String(options.hubCommit).trim(),
        shortCommit: String(options.hubCommit).trim().slice(0, 7),
      }
    : resolvedHubBuild;

  const BALL_MANIFEST_CACHE_TTL_MS = 60_000;
  let ballManifestCache = null;
  const host = options.host || "127.0.0.1";
  const requestedPort = options.port !== undefined ? Number(options.port) : 3847;
  const watchEnabled = options.watch !== false;
  const token = String(
    options.token !== undefined ? options.token : process.env.MOYU_HUB_TOKEN || "",
  ).trim();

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

  const hubRpc = createHubRpc({
    repoRoot,
    vaultRoot,
    corpusRoot: corpusRoot || undefined,
    peleDataDir,
    peleEnv,
    token,
    broadcast,
  });
  const mcpHandler = createMcpHandler(hubRpc);
  const pstackStudio = createStudioRequestHandler({
    basePath: "/studio/pstack",
    host,
    pluginRoot: path.join(repoRoot, "plugins", "pstack"),
    workspacePath: repoRoot,
    ...(options.studioUserDir ? { userDir: expandHome(options.studioUserDir) } : {}),
    ...(options.studioGeminiConfigDir ? { geminiConfigDir: expandHome(options.studioGeminiConfigDir) } : {}),
  });

  // Debounced live file watcher + lightweight fallback polling
  const watchers = [];
  const pendingSlugs = new Map();
  let pendingPeleTimer = null;
  let pollTimer = null;
  let lastSnapshot = "";
  const { dirs: peleDirs } = resolvePeleDataDirs(peleDataDir, peleEnv);
  let lastPeleRevision = getMultiStoreRevision(peleDirs);
  let heartbeatTimer = null;

  function schedulePeleBroadcast() {
    if (pendingPeleTimer) clearTimeout(pendingPeleTimer);
    pendingPeleTimer = setTimeout(() => {
      pendingPeleTimer = null;
      lastPeleRevision = getMultiStoreRevision(peleDirs);
      broadcast({
        type: "pele-changed",
        timestamp: new Date().toISOString(),
      });
    }, 180);
    pendingPeleTimer.unref?.();
  }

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

    for (const peleDir of peleDirs) {
      if (!existsSync(peleDir)) continue;
      try {
        const watcher = fsWatch(peleDir, (_eventType, filename) => {
          if (!filename || String(filename).includes("diagrams.json")) {
            schedulePeleBroadcast();
          }
        });
        watcher.on("error", () => {
          // polling fallback covers watcher errors cleanly
        });
        watchers.push(watcher);
      } catch {
        // polling fallback handles watcher errors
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

        const peleRev = getMultiStoreRevision(peleDirs);
        if (lastPeleRevision && peleRev !== lastPeleRevision) {
          lastPeleRevision = peleRev;
          broadcast({
            type: "pele-changed",
            timestamp: new Date().toISOString(),
          });
        }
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

  let actualPort = requestedPort;

  async function handleClientDistribution(req, res, pathname) {
    const method = (req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }

    const origin = deriveHubOrigin(req, actualPort);
    if (pathname === "/client/moyu") {
      const script = renderRemoteMoyuScript(origin);
      res.writeHead(200, {
        "Content-Type": "text/x-python; charset=utf-8",
        "Content-Disposition": 'inline; filename="moyu"',
        "Cache-Control": "no-store",
      });
      res.end(method === "HEAD" ? "" : script);
      return;
    }

    if (pathname === "/client/SKILL.md") {
      const md = await readClientSkillMarkdown(repoRoot);
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(method === "HEAD" ? "" : md);
      return;
    }

    if (pathname === "/client/install.sh") {
      const script = renderInstallScript(origin);
      res.writeHead(200, {
        "Content-Type": "text/x-sh; charset=utf-8",
        "Content-Disposition": 'inline; filename="install.sh"',
        "Cache-Control": "no-store",
      });
      res.end(method === "HEAD" ? "" : script);
      return;
    }

    sendJson(res, 404, { ok: false, error: `Unknown client distribution path: ${pathname}` });
  }

  async function handleMcpEndpoint(req, res) {
    const method = (req.method || "POST").toUpperCase();
    if (method !== "POST") {
      sendJson(res, 405, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "MCP endpoint accepts POST JSON-RPC 2.0 requests." },
      });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const code = err?.statusCode === 413 ? 413 : 400;
      sendJson(res, code, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" },
      });
      return;
    }

    const result = await mcpHandler.handleRequest(body);
    if (result.body === null) {
      res.writeHead(result.statusCode || 202, { "Cache-Control": "no-store" });
      res.end();
      return;
    }
    sendJson(res, result.statusCode || 200, result.body);
  }

  async function handleRpc(req, res, pathname) {
    const method = (req.method || "GET").toUpperCase();

    if (method === "GET" && pathname === "/api/rpc/capabilities") {
      const out = hubRpc.handleCapabilities();
      sendJson(res, out.statusCode, out.body);
      return;
    }

    if (method === "POST" && pathname === "/api/rpc/recall") {
      const body = await readJsonBody(req);
      const out = hubRpc.handleRecall(body);
      sendJson(res, out.statusCode, out.body);
      return;
    }

    if (method === "POST" && pathname === "/api/rpc/corpus") {
      const body = await readJsonBody(req);
      const out = hubRpc.handleCorpus(body);
      sendJson(res, out.statusCode, out.body);
      return;
    }

    if (method === "POST" && pathname === "/api/rpc/search") {
      const body = await readJsonBody(req);
      const out = await hubRpc.handleSearch(body);
      sendJson(res, out.statusCode, out.body);
      return;
    }

    if (method === "POST" && pathname === "/api/rpc/qgraph") {
      const body = await readJsonBody(req);
      const out = await hubRpc.handleQgraph(body);
      sendJson(res, out.statusCode, out.body);
      return;
    }

    if (method === "POST" && pathname === "/api/rpc/pele") {
      const body = await readJsonBody(req);
      const out = await hubRpc.handlePele(body);
      sendJson(res, out.statusCode, out.body);
      return;
    }

    if (method === "POST" && pathname === "/api/rpc/brief") {
      const body = await readJsonBody(req);
      const out = await hubRpc.handleBrief(body);
      sendJson(res, out.statusCode, out.body);
      return;
    }

    if (method === "POST" && pathname === "/api/rpc/playbook") {
      const body = await readJsonBody(req);
      const out = await hubRpc.handlePlaybook(body);
      sendJson(res, out.statusCode, out.body);
      return;
    }

    sendJson(res, 404, { ok: false, error: `Unknown RPC route: ${method} ${pathname}` });
  }

  async function handleApi(req, res, parsedUrl) {
    const pathname = parsedUrl.pathname;
    const method = (req.method || "GET").toUpperCase();

    if (pathname.startsWith("/api/rpc/")) {
      await handleRpc(req, res, pathname);
      return;
    }

    // Hub health & build commit stamp
    if (method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        service: "moyu-console",
        version: hubBuild.version,
        commit: hubBuild.commit,
        shortCommit: hubBuild.shortCommit,
        uptimeSec: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
      });
      return;
    }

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
      sendCacheableJson(req, res, 200, { vaults: list, vaultRoot, extraRoots });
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

    // Read-only Global Corpus (SSOT) browser & backlinks
    if (method === "GET" && pathname === "/api/corpus") {
      const q = (parsedUrl.searchParams.get("q") || "").trim();
      const kind = (parsedUrl.searchParams.get("kind") || "").trim();
      const limit = Math.min(100, Math.max(1, Number(parsedUrl.searchParams.get("limit")) || 20));
      const env = { ...process.env, MOYU_VAULT_ROOT: vaultRoot };
      const data = q
        ? searchCorpusNode({ query: q, top: limit, kind, corpusRoot, env })
        : listCorpusNode({ limit, kind, corpusRoot, env });
      sendJson(res, data.ok ? 200 : 400, data);
      return;
    }

    const corpusItemMatch = pathname.match(/^\/api\/corpus\/(.+)$/);
    if (method === "GET" && corpusItemMatch) {
      const canonId = decodeURIComponent(corpusItemMatch[1]);
      const env = { ...process.env, MOYU_VAULT_ROOT: vaultRoot };
      const shown = showCorpusNode({ canonId, corpusRoot, env });
      if (!shown.ok) {
        sendJson(res, 404, shown);
        return;
      }
      const bl = backlinksCorpusNode({ canonId: shown.canon_id, corpusRoot, vaultRoot, env });
      sendJson(res, 200, {
        ...shown,
        backlinks: bl.ok ? bl.backlinks : [],
      });
      return;
    }

    // System / Plugins / Providers / Orca Bridge
    if (method === "GET" && pathname === "/api/system") {
      const info = await getSystemStatus({ repoRoot, vaultRoot, extraRoots, secretsFile, botsRoot });
      sendJson(res, 200, {
        ...info,
        hub: {
          authRequired: Boolean(token),
        },
      });
      return;
    }

    // Plugin details: GET /api/plugins/:id
    const pluginMatch = pathname.match(/^\/api\/plugins\/([^/]+)$/);
    if (method === "GET" && pluginMatch) {
      const pluginId = decodeURIComponent(pluginMatch[1]);
      const detail = await getPluginDetail(pluginId, { repoRoot, peleDataDir, env: peleEnv });
      sendCacheableJson(req, res, 200, detail);
      return;
    }

    // Pele saved diagram detail: GET /api/plugins/pele/diagrams/:id
    const peleDiagramMatch = pathname.match(/^\/api\/plugins\/pele\/diagrams\/(.+)$/);
    if (method === "GET" && peleDiagramMatch) {
      const diagramId = decodeURIComponent(peleDiagramMatch[1]);
      const theme = parsedUrl.searchParams.get("theme") || "paper";
      const diagram = await getPeleDiagramDetail(diagramId, { peleDataDir, env: peleEnv, theme });
      sendCacheableJson(req, res, 200, diagram);
      return;
    }

    // Search provider status (NEVER returns raw secrets)
    if (method === "GET" && pathname === "/api/providers") {
      const status = await getProvidersStatus({ secretsFile });
      sendJson(res, 200, {
        ok: true,
        secretsFileExists: status.secretsFileExists,
        providers: status.providers,
      });
      return;
    }

    // Search provider config update & connectivity test
    const providerActionMatch = pathname.match(/^\/api\/providers\/([^/]+)\/(config|test)$/);
    if (method === "POST" && providerActionMatch) {
      const providerId = decodeURIComponent(providerActionMatch[1]);
      const action = providerActionMatch[2];
      if (action === "config") {
        const body = await readJsonBody(req);
        const result = await updateProviderConfig(providerId, body, { secretsFile });
        sendJson(res, 200, result);
        return;
      }
      if (action === "test") {
        const result = await testProviderConnectivity(providerId, { secretsFile });
        sendJson(res, 200, result);
        return;
      }
    }

    // Orca bot one-click setup: POST /api/orca/setup
    if (method === "POST" && pathname === "/api/orca/setup") {
      const body = await readJsonBody(req);
      const bot = String(body?.bot || "").trim();
      if (!bot || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bot) || bot.includes("..")) {
        sendJson(res, 400, { ok: false, error: `Invalid bot name "${bot}".` });
        return;
      }
      const setupRes = setupOrcaBot({
        bot,
        skills: body?.skills,
        repoRoot,
        botsRoot,
      });
      if (!setupRes.ok) {
        sendJson(res, 400, setupRes);
        return;
      }
      const orca = await scanOrcaBots(os.homedir(), botsRoot);
      sendJson(res, 200, { ok: true, result: setupRes, orca });
      return;
    }

    // Auto-updater status, check, apply & config
    if (method === "GET" && pathname === "/api/updater/status") {
      const status = getUpdaterStatus({
        repoRoot: updaterRepoRoot,
        env: updaterEnv,
        serviceDir: updaterServiceDir,
      });
      sendJson(res, 200, status);
      return;
    }

    if (method === "POST" && pathname === "/api/updater/check") {
      const checkResult = await runSafeUpdate({
        repoRoot: updaterRepoRoot,
        checkOnly: true,
        force: true,
        noRestart: true,
        env: updaterEnv,
        serviceDir: updaterServiceDir,
        fetchImpl: updaterFetchImpl,
      });
      const status = getUpdaterStatus({
        repoRoot: updaterRepoRoot,
        env: updaterEnv,
        serviceDir: updaterServiceDir,
      });
      sendJson(res, 200, {
        ...status,
        ok: checkResult.ok,
        checkResult,
        ...(checkResult.error ? { error: checkResult.error } : {}),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/updater/apply") {
      const applyResult = await runSafeUpdate({
        repoRoot: updaterRepoRoot,
        force: true,
        env: updaterEnv,
        serviceDir: updaterServiceDir,
      });
      const status = getUpdaterStatus({
        repoRoot: updaterRepoRoot,
        env: updaterEnv,
        serviceDir: updaterServiceDir,
      });
      sendJson(res, 200, {
        ...status,
        ok: applyResult.ok,
        applyResult,
        ...(applyResult.error ? { error: applyResult.error } : {}),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/updater/config") {
      const body = await readJsonBody(req);
      const rawEnabled = body.enabled !== undefined ? body.enabled : body.autoEnabled;
      const rawInterval = body.intervalSec;
      if (rawEnabled === undefined && rawInterval === undefined) {
        sendJson(res, 400, { ok: false, error: "Expected enabled or intervalSec in request body." });
        return;
      }
      const patch = {};
      if (rawEnabled !== undefined) {
        if (typeof rawEnabled !== "boolean") {
          sendJson(res, 400, { ok: false, error: "enabled must be a boolean." });
          return;
        }
        patch.enabled = rawEnabled;
      }
      if (rawInterval !== undefined) {
        const num = Number(rawInterval);
        if (!Number.isInteger(num) || num < MIN_INTERVAL_SEC || num > MAX_INTERVAL_SEC) {
          sendJson(res, 400, {
            ok: false,
            error: `intervalSec must be an integer between ${MIN_INTERVAL_SEC} and ${MAX_INTERVAL_SEC}.`,
          });
          return;
        }
        patch.intervalSec = num;
      }
      updateAutoUpdateConfig(patch, { env: updaterEnv });
      const status = getUpdaterStatus({
        repoRoot: updaterRepoRoot,
        env: updaterEnv,
        serviceDir: updaterServiceDir,
      });
      sendJson(res, 200, status);
      return;
    }

    // moyu desktop companion status, release-manifest cache, start/stop, update & config
    if (method === "GET" && pathname === "/api/ball/release-manifest") {
      const targetUrl = String(ballEnv?.MOYU_DESKTOP_MANIFEST_URL || "").trim() || BALL_MANIFEST_URL;
      if (
        ballManifestCache &&
        ballManifestCache.expiresAt > Date.now() &&
        ballManifestCache.manifestUrl === targetUrl
      ) {
        sendJson(res, 200, ballManifestCache.manifest, { "X-Moyu-Cache": "HIT" });
        return;
      }
      const fetched = await fetchBallReleaseManifest({
        env: ballEnv,
        fetchImpl: ballFetchImpl,
      });
      if (!fetched.ok) {
        sendJson(res, 502, {
          ok: false,
          manifestUrl: fetched.url,
          error: fetched.error || "Failed to fetch desktop release manifest.",
        });
        return;
      }
      ballManifestCache = {
        expiresAt: Date.now() + BALL_MANIFEST_CACHE_TTL_MS,
        manifestUrl: fetched.url,
        manifest: fetched.manifest,
      };
      sendJson(res, 200, fetched.manifest, { "X-Moyu-Cache": "MISS" });
      return;
    }

    if (method === "GET" && pathname === "/api/ball/status") {
      const status = getBallStatus({
        env: ballEnv,
        repoRoot,
        serviceDir: ballServiceDir,
      });
      sendJson(res, 200, {
        ...status,
        commit: hubBuild.commit,
        shortCommit: status.shortCommit || hubBuild.shortCommit,
        hubCommit: hubBuild.commit,
        hubShortCommit: hubBuild.shortCommit,
      });
      return;
    }

    if (pathname === "/api/ball/display") {
      if (method === "GET") {
        const display = readDesktopDisplayConfig({ env: ballEnv });
        sendJson(res, 200, { ok: true, ...display });
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        if (body.uiScale === undefined) {
          sendJson(res, 400, {
            ok: false,
            error: 'Expected uiScale ("auto", null, or number in 0.85..2.0) in request body.',
          });
          return;
        }
        const parsed = parseDesktopScaleArg(body.uiScale);
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, error: parsed.error });
          return;
        }
        try {
          const updated = updateDesktopDisplayConfig({ uiScale: parsed.uiScale }, { env: ballEnv });
          sendJson(res, 200, { ok: true, ...updated });
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }
      sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` });
      return;
    }

    if (method === "POST" && pathname === "/api/ball/update") {
      const body = await readJsonBody(req);
      const updateResult = await updateBall({
        checkOnly: Boolean(body.checkOnly),
        force: Boolean(body.force),
        noRestart: Boolean(body.noRestart),
        installIfMissing: Boolean(body.installIfMissing),
        env: ballEnv,
        repoRoot,
        fetchImpl: ballFetchImpl,
      });
      const status = getBallStatus({
        env: ballEnv,
        repoRoot,
        serviceDir: ballServiceDir,
      });
      sendJson(res, 200, {
        ...status,
        ok: Boolean(updateResult.ok),
        updateResult,
        ...(updateResult.error ? { error: updateResult.error } : {}),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/ball/auto-update") {
      const body = await readJsonBody(req);
      if (typeof body.enabled !== "boolean") {
        sendJson(res, 400, { ok: false, error: "enabled must be a boolean." });
        return;
      }
      updateBallConfig({ autoUpdate: body.enabled }, { env: ballEnv });
      const status = getBallStatus({
        env: ballEnv,
        repoRoot,
        serviceDir: ballServiceDir,
      });
      sendJson(res, 200, status);
      return;
    }

    if (method === "POST" && pathname === "/api/ball/start") {
      const body = await readJsonBody(req);
      const url = typeof body.url === "string" ? body.url.trim() : "";
      const shortcut = typeof body.shortcut === "string" ? body.shortcut.trim() : "";
      const startRes = startBall({ url, shortcut, env: ballEnv, repoRoot });
      const status = getBallStatus({
        env: ballEnv,
        repoRoot,
        serviceDir: ballServiceDir,
      });
      sendJson(res, 200, {
        ...status,
        ...startRes,
        ok: Boolean(startRes.ok),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/ball/stop") {
      const stopRes = await stopBall({ env: ballEnv, repoRoot });
      const status = getBallStatus({
        env: ballEnv,
        repoRoot,
        serviceDir: ballServiceDir,
      });
      sendJson(res, 200, {
        ...status,
        ...stopRes,
        ok: Boolean(stopRes.ok),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/ball/config") {
      const body = await readJsonBody(req);
      const hasAny =
        body.shortcut !== undefined ||
        body.autoStart !== undefined ||
        body.autoUpdate !== undefined ||
        body.hubUrl !== undefined;
      if (!hasAny) {
        sendJson(res, 400, {
          ok: false,
          error: "Expected shortcut, autoStart, autoUpdate, or hubUrl in request body.",
        });
        return;
      }
      const patch = {};
      if (body.autoStart !== undefined) {
        if (typeof body.autoStart !== "boolean") {
          sendJson(res, 400, { ok: false, error: "autoStart must be a boolean." });
          return;
        }
        patch.autoStart = body.autoStart;
      }
      if (body.autoUpdate !== undefined) {
        if (typeof body.autoUpdate !== "boolean") {
          sendJson(res, 400, { ok: false, error: "autoUpdate must be a boolean." });
          return;
        }
        patch.autoUpdate = body.autoUpdate;
      }
      if (body.shortcut !== undefined) {
        if (typeof body.shortcut !== "string" || !body.shortcut.trim() || body.shortcut.trim().length > 40) {
          sendJson(res, 400, {
            ok: false,
            error: "shortcut must be a non-empty string up to 40 characters.",
          });
          return;
        }
        patch.shortcut = body.shortcut.trim();
      }
      if (body.hubUrl !== undefined) {
        patch.hubUrl = body.hubUrl;
      }
      try {
        updateBallConfig(patch, { env: ballEnv });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      const status = getBallStatus({
        env: ballEnv,
        repoRoot,
        serviceDir: ballServiceDir,
      });
      sendJson(res, 200, status);
      return;
    }

    // Persistent UI & typography preferences (~/.moyu/config.json -> ui)
    if (pathname === "/api/ui/preferences") {
      const corsHeaders = buildUiPrefsCorsHeaders(req);
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Cache-Control": "no-store",
          ...corsHeaders,
        });
        res.end();
        return;
      }
      if (method === "GET") {
        const prefs = readUiPreferences({ env: uiEnv });
        sendJson(res, 200, { ok: true, ...prefs }, corsHeaders);
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const hasAny =
          body.fontSize !== undefined ||
          body.flowchartView !== undefined ||
          body.quickStage2Size !== undefined ||
          body.reset === true;
        if (!hasAny) {
          sendJson(
            res,
            400,
            {
              ok: false,
              error: "Expected fontSize, flowchartView, quickStage2Size, or reset in request body.",
            },
            corsHeaders,
          );
          return;
        }
        try {
          const updated = updateUiPreferences(body, { env: uiEnv });
          broadcast({
            type: "ui-preferences-changed",
            preferences: {
              fontSize: updated.fontSize,
              flowchartView: updated.flowchartView,
              quickStage2Size: updated.quickStage2Size,
            },
            timestamp: new Date().toISOString(),
          });
          sendJson(res, 200, { ok: true, ...updated }, corsHeaders);
        } catch (err) {
          sendJson(
            res,
            400,
            {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            },
            corsHeaders,
          );
        }
        return;
      }
      sendJson(res, 405, { ok: false, error: `Method not allowed: ${method}` }, corsHeaders);
      return;
    }

    // Vault-scoped routes: /api/vaults/:slug[/:action[/:subId]]
    const vaultMatch = pathname.match(/^\/api\/vaults\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?$/);
    if (vaultMatch) {
      const slug = safeDecodeSegment(vaultMatch[1]);
      const action = vaultMatch[2] ? safeDecodeSegment(vaultMatch[2]) : "";
      const subId = vaultMatch[3] ? safeDecodeSegment(vaultMatch[3]) : "";

      if (slug === null || action === null || subId === null) {
        sendJson(res, 400, { error: "Malformed URL path segment." });
        return;
      }

      if (!isValidSlug(slug)) {
        sendJson(res, 400, { error: "Invalid vault slug." });
        return;
      }

      if (method === "GET" && !action && !subId) {
        const focus = parsedUrl.searchParams.get("focus") || null;
        const depth = Number(parsedUrl.searchParams.get("depth")) || 1;
        const theme = parsedUrl.searchParams.get("theme") || "paper";
        const liteParam = parsedUrl.searchParams.get("lite");
        const fullParam = parsedUrl.searchParams.get("full");
        const lite =
          (liteParam === "1" || liteParam === "true") &&
          fullParam !== "1" &&
          fullParam !== "true";
        const detail = await vaults.getVault(slug, { focus, depth, theme, lite });
        if (!detail) {
          sendJson(res, 404, { error: `Vault "${slug}" not found.` });
          return;
        }
        sendCacheableJson(req, res, 200, detail);
        return;
      }

      if (method === "GET" && action === "report" && !subId) {
        const report = await vaults.getVaultReport(slug);
        if (!report) {
          sendJson(res, 404, { error: `Vault "${slug}" not found.` });
          return;
        }
        sendCacheableJson(req, res, 200, report);
        return;
      }

      if (method === "GET" && (action === "reports" || action === "views") && subId) {
        const view = await vaults.getVaultView(slug, subId);
        if (!view) {
          sendJson(res, 404, { error: `Report "${subId}" not found in vault "${slug}".` });
          return;
        }
        sendCacheableJson(req, res, 200, view);
        return;
      }

      if (method === "GET" && action === "evidence" && subId) {
        const item = await vaults.getVaultEvidence(slug, subId);
        if (!item) {
          sendJson(res, 404, { error: `Evidence "${subId}" not found in vault "${slug}".` });
          return;
        }
        sendCacheableJson(req, res, 200, item);
        return;
      }

      if (method === "POST" && action === "mutate" && !subId) {
        const body = await readJsonBody(req);
        const updated = await vaults.mutateVault(slug, body);
        broadcast({ type: "vault-changed", slug, timestamp: new Date().toISOString() });
        sendJson(res, 200, updated);
        return;
      }

      if (method === "POST" && action === "undo" && !subId) {
        const body = await readJsonBody(req);
        const updated = await vaults.undoVault(slug, {
          focus: body.focus || null,
          depth: body.depth || 1,
          theme: body.theme || "paper",
          lite: Boolean(body.lite),
        });
        broadcast({ type: "vault-changed", slug, timestamp: new Date().toISOString() });
        sendJson(res, 200, updated);
        return;
      }

      if (method === "POST" && action === "pivot-seed" && !subId) {
        const body = await readJsonBody(req);
        const seed = await vaults.getPivotSeed(slug, body.nodeId || null);
        sendJson(res, 200, seed);
        return;
      }

      if (method === "POST" && action === "hydrate" && !subId) {
        const body = await readJsonBody(req);
        const result = await vaults.hydrateVault(slug, {
          nodeId: body.nodeId || null,
          sources: body.sources || "web,github,hn",
          theme: body.theme || "paper",
          focus: body.focus || null,
          depth: body.depth || 1,
          lite: Boolean(body.lite),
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
      const pathname = parsedUrl.pathname;
      const method = (req.method || "GET").toUpperCase();

      if (token && requiresAuth(method, pathname) && !verifyBearerToken(req, token)) {
        res.writeHead(401, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "WWW-Authenticate": 'Bearer realm="moyu-hub"',
        });
        res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
        return;
      }

      if (pathname === "/mcp") {
        await handleMcpEndpoint(req, res);
      } else if (pathname === "/studio/pstack" || pathname.startsWith("/studio/pstack/")) {
        pstackStudio.handleRequest(req, res);
      } else if (pathname.startsWith("/client/")) {
        await handleClientDistribution(req, res, pathname);
      } else if (pathname.startsWith("/api/")) {
        await handleApi(req, res, parsedUrl);
      } else {
        await serveStatic(req, res, pathname);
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
  actualPort = port;
  const url = `http://${host}:${port}`;

  async function close() {
    if (pollTimer) clearInterval(pollTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (pendingPeleTimer) {
      clearTimeout(pendingPeleTimer);
      pendingPeleTimer = null;
    }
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
    authRequired: Boolean(token),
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

export function printTailscaleHint(port = 3847) {
  const tsBin = findTailscaleBinary();
  const tsStatus = getTailscaleStatus(tsBin);
  if (!tsStatus.available) {
    console.log("[moyu-console] Tailscale CLI not detected or not logged in.");
    console.log(`[moyu-console] Once Tailscale is active, expose this Hub tailnet-only via:`);
    console.log(`  tailscale serve --bg --https=${port} http://127.0.0.1:${port}`);
    return;
  }

  const serveInfo = getTailscaleServeStatus(tsBin, port);
  const serveStatus = serveInfo.raw;
  const peerUrl = serveInfo.tailscaleUrl || (tsStatus.dnsName ? `https://${tsStatus.dnsName}:${port}` : "");
  if (peerUrl) {
    console.log(`[moyu-console] Tailscale peer: ${peerUrl}`);
    console.log(`[moyu-console] Remote CLI install: curl -fsSL ${peerUrl}/client/install.sh | sh`);
    console.log(`[moyu-console] Remote MCP endpoint: ${peerUrl}/mcp`);
  }
  if (serveStatus && !/No serve config/i.test(serveStatus)) {
    console.log(`[moyu-console] Tailscale Serve status:\n${serveStatus}`);
  } else {
    console.log(`[moyu-console] To expose this Hub tailnet-only via Tailscale Serve, run:`);
    console.log(`  ${tsBin} serve --bg --https=${port} http://127.0.0.1:${port}`);
  }
}

function parseCliArgs(argv) {
  const opts = {
    vaultRoot: process.env.MOYU_VAULT_ROOT || path.join(os.homedir(), ".moyu", "vault"),
    extraRoots: [],
    port: 3847,
    host: "127.0.0.1",
    repoRoot: DEFAULT_REPO_ROOT,
    token: process.env.MOYU_HUB_TOKEN || "",
    tailscale: false,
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
    } else if (arg === "--token" && argv[i + 1]) {
      opts.token = argv[++i];
    } else if (arg.startsWith("--token=")) {
      opts.token = arg.slice("--token=".length);
    } else if (arg === "--tailscale") {
      opts.tailscale = true;
    } else if (arg === "--repo-root" && argv[i + 1]) {
      opts.repoRoot = argv[++i];
    } else if (arg === "--open") {
      opts.open = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`moyu ui — Local Knowledge Vault, Tailnet Hub & Plugin Governance Console

Usage:
  moyu ui [options]
  node packages/moyu-console/server.mjs [options]

Options:
  --vault-root <dir>     Primary knowledge vault root (default: ~/.moyu/vault)
  --extra-roots <dirs>   Comma-separated extra vault roots (e.g. .research)
  --port <num>           HTTP port (default: 3847)
  --host <addr>          Bind address (default: 127.0.0.1)
  --token <secret>       Optional Bearer token protecting /api/rpc/*, /mcp & mutating /api/vaults/* (or MOYU_HUB_TOKEN)
  --tailscale            Print Tailscale Serve status & remote Hub setup hints on startup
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
      console.log(`[moyu-console] hub auth: ${inst.authRequired ? "Bearer token enabled" : "open (personal tailnet mode)"}`);
      if (inst.extraRoots.length > 0) {
        console.log(`[moyu-console] extra roots: ${inst.extraRoots.join(", ")}`);
      }
      if (opts.tailscale) {
        printTailscaleHint(inst.port);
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

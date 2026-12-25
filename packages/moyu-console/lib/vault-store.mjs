import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  addDownstreamNode,
  addUpstreamNode,
  buildFocusedSubgraph,
  deleteNode,
  getPivotNode,
  parseQuestionGraph,
  setPivotNode,
  updateNodeLabel,
} from "./graph-utils.mjs";
import { renderMermaidSvg, validateMermaid } from "./pele-renderer.mjs";

const execFileAsync = promisify(execFile);

const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const VIEW_NODE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_UNDO_HISTORY = 20;
const LITE_SNIPPET_MAX_CHARS = 360;

export function expandHome(inputPath) {
  if (!inputPath) return "";
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/")) return path.join(os.homedir(), inputPath.slice(2));
  return path.resolve(inputPath);
}

export function isValidSlug(slug) {
  return typeof slug === "string" && SLUG_RE.test(slug) && !slug.includes("..");
}

export function sanitizeSlug(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned && isValidSlug(cleaned) ? cleaned : `vault-${Date.now().toString(36)}`;
}

async function readTextIfExists(filePath) {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

async function readJsonIfExists(filePath) {
  const raw = await readTextIfExists(filePath);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readJsonlIfExists(filePath) {
  const raw = await readTextIfExists(filePath);
  if (!raw) return [];
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") rows.push(obj);
    } catch {
      // skip malformed line
    }
  }
  return rows;
}

function extractReusedFrom(ev) {
  if (!ev || typeof ev !== "object") return null;
  const direct =
    ev.reused_from_vault ||
    ev.reused_from ||
    ev.reusedFrom ||
    ev.source_vault ||
    ev.extra?.reused_from_vault ||
    ev.extra?.reused_from ||
    ev.extra?.reusedFrom ||
    ev.extra?.source_vault;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  if (ev.reused === true || ev.extra?.reused === true) return "vault";
  return null;
}

function extractPivotHistory(meta) {
  if (!meta || typeof meta !== "object") return [];
  if (Array.isArray(meta.pivot_history)) {
    return meta.pivot_history.filter((entry) => entry && typeof entry === "object");
  }
  return [];
}

function countMetaPivots(meta) {
  const historyLen = extractPivotHistory(meta).length;
  const legacyLen = Array.isArray(meta?.pivots) ? meta.pivots.length : 0;
  const numericCount = Number(meta?.pivotCount || 0);
  return Math.max(historyLen, legacyLen, Number.isFinite(numericCount) ? numericCount : 0);
}

function extractTitleFromReport(reportMd) {
  if (!reportMd) return null;
  for (const line of reportMd.split(/\r?\n/)) {
    const m = line.match(/^#\s+(.+)$/);
    if (m && m[1].trim()) return m[1].trim();
  }
  return null;
}

function pickCardSubtitle(title, activeNodes, parsed) {
  const norm = (s) => String(s || "").replace(/[\s：:，,。?？!！\-—()（）]/g, "").toLowerCase();
  const titleNorm = norm(title);
  const isNearDup = (text) => {
    const t = norm(text);
    if (!t) return true;
    const prefix = Math.min(10, titleNorm.length, t.length);
    return t === titleNorm || (prefix >= 6 && titleNorm.slice(0, prefix) === t.slice(0, prefix));
  };
  const centerNode =
    activeNodes.find((n) => n.role === "center") ||
    activeNodes.find((n) => n.id === parsed.pivotNode) ||
    activeNodes[0];
  if (centerNode?.answer_gist && !isNearDup(centerNode.answer_gist)) {
    return centerNode.answer_gist.trim();
  }
  const anyGist = activeNodes.find((n) => n.answer_gist && !isNearDup(n.answer_gist));
  if (anyGist) return anyGist.answer_gist.trim();
  const distinctQ = activeNodes.find((n) => n.question && !isNearDup(n.question));
  if (distinctQ) return distinctQ.question.trim();
  return centerNode?.question && centerNode.question !== title ? centerNode.question.trim() : "";
}

function inferVaultTitle(slug, meta, reportMd, parsedGraph) {
  if (meta && typeof meta.title === "string" && meta.title.trim()) {
    return meta.title.trim();
  }
  const reportTitle = extractTitleFromReport(reportMd);
  if (reportTitle) return reportTitle;
  const centerNode = parsedGraph.nodes.find((n) => parsedGraph.roles[n.id] === "center") || parsedGraph.nodes[0];
  if (centerNode && centerNode.question && centerNode.question !== centerNode.id) {
    return centerNode.question.slice(0, 72);
  }
  return slug;
}

function stripYamlFrontmatter(content) {
  return String(content || "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

function summarizeEvidenceForLite(ev) {
  const rawText = typeof ev.raw_text === "string" ? ev.raw_text.trim() : "";
  const readme = typeof ev.readme === "string" ? ev.readme.trim() : "";
  const fullSource = rawText || readme;
  const origSnippet = typeof ev.snippet === "string" ? ev.snippet.trim() : "";
  const snippetSource = origSnippet || fullSource;
  const snippet =
    snippetSource.length <= LITE_SNIPPET_MAX_CHARS
      ? snippetSource
      : `${snippetSource.slice(0, LITE_SNIPPET_MAX_CHARS - 1).trimEnd()}…`;
  const hasRawText = Boolean(rawText || readme);
  const hasLongerRaw = Boolean(
    hasRawText &&
      (fullSource.length > snippet.length ||
        (origSnippet && fullSource !== origSnippet)),
  );
  const rawTextBytes =
    Buffer.byteLength(rawText, "utf8") + Buffer.byteLength(readme, "utf8");
  const reusedFrom = extractReusedFrom(ev);
  const sources = Array.isArray(ev.sources)
    ? ev.sources
    : ev.source
      ? [ev.source]
      : [];
  const questionIds = Array.isArray(ev.question_ids) ? ev.question_ids : [];
  const url = ev.url || "";
  const out = {
    evidence_id: ev.evidence_id || ev.id || "",
    title: ev.title || "",
    url,
    sources,
    question_ids: questionIds,
    reused_from: reusedFrom,
    reused_from_vault: reusedFrom,
    snippet,
    has_raw_text: hasRawText,
    has_longer_raw: hasLongerRaw,
    raw_text_bytes: rawTextBytes,
  };
  if (ev.canonical_url && ev.canonical_url !== url) {
    out.canonical_url = ev.canonical_url;
  }
  if (ev.kind) out.kind = ev.kind;
  if (ev.canon_id) out.canon_id = ev.canon_id;
  if (ev.published) out.published = ev.published;
  if (ev.metrics !== undefined) out.metrics = ev.metrics;
  return out;
}

async function listViewFiles(vaultPath, { includeContent = true, includeTitle = true } = {}) {
  const dirs = ["reports", "nodes", "views"];
  const byNodeId = new Map();
  for (const sourceDir of dirs) {
    const dirPath = path.join(vaultPath, sourceDir);
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const nodeId = entry.name.replace(/\.md$/i, "");
      if (byNodeId.has(nodeId)) continue;
      const fullPath = path.join(dirPath, entry.name);
      const relPath = path.join(sourceDir, entry.name);
      if (!includeContent && !includeTitle) {
        const info = await stat(fullPath);
        byNodeId.set(nodeId, {
          name: entry.name,
          nodeId,
          updatedAt: info.mtime.toISOString(),
          sourceDir,
          source: sourceDir,
          relPath,
          bytes: info.size,
        });
        continue;
      }
      const [rawContent, info] = await Promise.all([readFile(fullPath, "utf8"), stat(fullPath)]);
      const content = stripYamlFrontmatter(rawContent);
      const title = extractTitleFromReport(content) || (sourceDir === "views" ? `${nodeId} 专题视图` : `${nodeId} 节点报告`);
      const item = {
        name: entry.name,
        nodeId,
        title,
        updatedAt: info.mtime.toISOString(),
        sourceDir,
        source: sourceDir,
        relPath,
        bytes: Buffer.byteLength(content, "utf8"),
      };
      if (includeContent) {
        item.content = content;
      }
      byNodeId.set(nodeId, item);
    }
  }
  const views = Array.from(byNodeId.values());
  views.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return views;
}

async function computeLatestMtime(vaultPath, views) {
  const candidates = ["graph.mmd", "nodes.jsonl", "evidence.jsonl", "report.md", "meta.json"];
  let latestMs = 0;
  for (const name of candidates) {
    try {
      const info = await stat(path.join(vaultPath, name));
      if (info.mtimeMs > latestMs) latestMs = info.mtimeMs;
    } catch {
      // missing file is normal
    }
  }
  for (const v of views || []) {
    const ms = Date.parse(v.updatedAt);
    if (Number.isFinite(ms) && ms > latestMs) latestMs = ms;
  }
  if (latestMs === 0) {
    try {
      const info = await stat(vaultPath);
      latestMs = info.mtimeMs;
    } catch {
      latestMs = Date.now();
    }
  }
  return new Date(latestMs).toISOString();
}

export class VaultManager {
  constructor({ vaultRoot, extraRoots = [], repoRoot }) {
    this.vaultRoot = expandHome(vaultRoot || path.join(os.homedir(), ".moyu", "vault"));
    this.extraRoots = (extraRoots || [])
      .filter(Boolean)
      .map((r) => expandHome(r))
      .filter((r, idx, arr) => r !== this.vaultRoot && arr.indexOf(r) === idx);
    this.repoRoot = path.resolve(repoRoot);
    this.qgraphScript = path.join(
      this.repoRoot,
      "plugins",
      "pstack",
      "skills",
      "topic-research",
      "scripts",
      "ops",
      "qgraph.py",
    );
    this.quickScript = path.join(
      this.repoRoot,
      "plugins",
      "pstack",
      "skills",
      "topic-research",
      "scripts",
      "ops",
      "quick.py",
    );
    this.undoStacks = new Map();
    this._quickSupportsReuse = null;
    this._quickSupportsReuseFirst = null;
  }

  getAllRoots() {
    return [this.vaultRoot, ...this.extraRoots];
  }

  pushUndo(slug, prevGraphMmd) {
    if (!this.undoStacks.has(slug)) {
      this.undoStacks.set(slug, []);
    }
    const stack = this.undoStacks.get(slug);
    stack.push(prevGraphMmd);
    if (stack.length > MAX_UNDO_HISTORY) {
      stack.shift();
    }
  }

  popUndo(slug) {
    const stack = this.undoStacks.get(slug);
    if (!stack || stack.length === 0) return null;
    return stack.pop();
  }

  canUndo(slug) {
    const stack = this.undoStacks.get(slug);
    return Boolean(stack && stack.length > 0);
  }

  async discoverVaultDirs() {
    const found = new Map();
    for (const root of this.getAllRoots()) {
      if (!existsSync(root)) continue;
      let entries = [];
      try {
        entries = await readdir(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const slug = entry.name;
        if (!isValidSlug(slug) || found.has(slug)) continue;
        const vaultPath = path.join(root, slug);
        const graphFile = path.join(vaultPath, "graph.mmd");
        if (existsSync(graphFile)) {
          found.set(slug, { slug, vaultPath, root });
        }
      }
    }
    return found;
  }

  async resolveVaultPath(slug) {
    if (!isValidSlug(slug)) return null;
    const discovered = await this.discoverVaultDirs();
    return discovered.get(slug)?.vaultPath || null;
  }

  async summarizeVault(slug, vaultPath) {
    const [graphMmd, nodeRows, evidenceRows, reportMd, meta, views] = await Promise.all([
      readTextIfExists(path.join(vaultPath, "graph.mmd")),
      readJsonlIfExists(path.join(vaultPath, "nodes.jsonl")),
      readJsonlIfExists(path.join(vaultPath, "evidence.jsonl")),
      readTextIfExists(path.join(vaultPath, "report.md")),
      readJsonIfExists(path.join(vaultPath, "meta.json")),
      listViewFiles(vaultPath, { includeContent: false, includeTitle: false }),
    ]);

    const parsed = parseQuestionGraph(graphMmd || "");
    const activeNodes = mergeNodesWithRecords(parsed, nodeRows);

    const verifiedCount = activeNodes.filter((n) => n.status === "verified").length;
    const draftCount = activeNodes.filter((n) => n.status === "draft" || !n.status).length;
    const fringeCount = activeNodes.filter((n) => n.role === "fringe").length;
    const reusedCount = evidenceRows.filter((ev) => Boolean(extractReusedFrom(ev))).length;
    const pivotHistory = extractPivotHistory(meta);
    const metaPivots = countMetaPivots(meta);
    const viewsDirCount = views.filter((v) => v.sourceDir === "views").length;
    const pivotCount = Math.max(viewsDirCount, metaPivots, parsed.pivotNode ? 1 : 0);
    const title = inferVaultTitle(slug, meta, reportMd, parsed);
    const centerQuestion = pickCardSubtitle(title, activeNodes, parsed);
    const updatedAt = await computeLatestMtime(vaultPath, views);

    return {
      slug,
      title,
      centerQuestion,
      vaultPath,
      nodesCount: activeNodes.length,
      verifiedCount,
      draftCount,
      fringeCount,
      evidenceCount: evidenceRows.length,
      reusedCount,
      reused_count: reusedCount,
      pivotCount,
      pivotHistoryCount: pivotHistory.length,
      pivotNode: parsed.pivotNode,
      updatedAt,
    };
  }

  async listVaults() {
    const discovered = await this.discoverVaultDirs();
    const summaries = await Promise.all(
      Array.from(discovered.values()).map(({ slug, vaultPath }) => this.summarizeVault(slug, vaultPath)),
    );
    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  async getVault(slug, options = {}) {
    const vaultPath = await this.resolveVaultPath(slug);
    if (!vaultPath) return null;

    const lite = Boolean(options.lite);
    const [graphMmd, nodeRows, evidenceRows, reportMd, meta, views] = await Promise.all([
      readTextIfExists(path.join(vaultPath, "graph.mmd")),
      readJsonlIfExists(path.join(vaultPath, "nodes.jsonl")),
      readJsonlIfExists(path.join(vaultPath, "evidence.jsonl")),
      readTextIfExists(path.join(vaultPath, "report.md")),
      readJsonIfExists(path.join(vaultPath, "meta.json")),
      listViewFiles(vaultPath, { includeContent: !lite, includeTitle: true }),
    ]);

    const rawMmd = graphMmd || "";
    const parsed = parseQuestionGraph(rawMmd);
    const nodes = mergeNodesWithRecords(parsed, nodeRows);
    const evidence = evidenceRows.map((ev) => {
      if (lite) return summarizeEvidenceForLite(ev);
      const reusedFrom = extractReusedFrom(ev);
      return {
        ...ev,
        evidence_id: ev.evidence_id || ev.id || "",
        reused_from: reusedFrom,
        reused_from_vault: reusedFrom,
      };
    });
    const reusedCount = evidence.filter((ev) => Boolean(ev.reused_from_vault)).length;
    const pivotHistory = extractPivotHistory(meta);
    const viewsDirCount = views.filter((v) => v.sourceDir === "views").length;
    const pivotCount = Math.max(viewsDirCount, countMetaPivots(meta), parsed.pivotNode ? 1 : 0);

    const focusNodeId = options.focus ? String(options.focus).trim() : null;
    const depth = Number(options.depth) === 2 ? 2 : 1;
    const theme = options.theme || "paper";

    let activeMmd = rawMmd;
    let focus = null;
    if (focusNodeId) {
      const focused = buildFocusedSubgraph(rawMmd, focusNodeId, depth);
      activeMmd = focused.activeMmd;
      focus = focused.focus;
    }

    let rendered = { svg: "", width: 0, height: 0, diagramType: "flowchart", theme };
    let renderError = null;
    if (activeMmd.trim()) {
      try {
        rendered = await renderMermaidSvg(activeMmd, { theme, padding: 24 });
      } catch (err) {
        renderError = err instanceof Error ? err.message : String(err);
      }
    }

    const title = inferVaultTitle(slug, meta, reportMd, parsed);
    const centerQuestion = pickCardSubtitle(title, nodes, parsed);
    const updatedAt = await computeLatestMtime(vaultPath, views);
    const reportText = reportMd || "";
    const hasReport = Boolean(reportText.trim());
    const reportBytes = Buffer.byteLength(reportText, "utf8");

    const payload = {
      slug,
      title,
      centerQuestion,
      vaultPath,
      graphMmd: rawMmd,
      activeMmd,
      svg: rendered.svg,
      svgWidth: rendered.width,
      svgHeight: rendered.height,
      theme: rendered.theme,
      renderError,
      focus,
      nodes,
      edges: parsed.edges,
      pivotNode: parsed.pivotNode,
      pivotCount,
      pivotHistory,
      reusedCount,
      reused_count: reusedCount,
      evidence,
      hasReport,
      reportBytes,
      views,
      meta: meta || {},
      canUndo: this.canUndo(slug),
      updatedAt,
    };

    if (lite) {
      payload.lite = true;
    } else {
      payload.reportMd = reportText;
    }

    return payload;
  }

  async getVaultReport(slug) {
    const vaultPath = await this.resolveVaultPath(slug);
    if (!vaultPath) return null;
    const reportMd = (await readTextIfExists(path.join(vaultPath, "report.md"))) || "";
    return {
      ok: true,
      slug,
      reportMd,
      hasReport: Boolean(reportMd.trim()),
      reportBytes: Buffer.byteLength(reportMd, "utf8"),
    };
  }

  async getVaultView(slug, nodeIdOrName) {
    const rawId = String(nodeIdOrName || "").trim().replace(/\.md$/i, "");
    if (
      !rawId ||
      rawId.includes("..") ||
      rawId.includes("/") ||
      rawId.includes("\\") ||
      !VIEW_NODE_ID_RE.test(rawId)
    ) {
      const err = new Error(`Invalid node report id "${nodeIdOrName}".`);
      err.statusCode = 400;
      throw err;
    }
    const vaultPath = await this.resolveVaultPath(slug);
    if (!vaultPath) return null;

    for (const sourceDir of ["reports", "nodes", "views"]) {
      const fullPath = path.join(vaultPath, sourceDir, `${rawId}.md`);
      try {
        const [rawContent, info] = await Promise.all([readFile(fullPath, "utf8"), stat(fullPath)]);
        const content = stripYamlFrontmatter(rawContent);
        const title =
          extractTitleFromReport(content) ||
          (sourceDir === "views" ? `${rawId} 专题视图` : `${rawId} 节点报告`);
        return {
          ok: true,
          slug,
          nodeId: rawId,
          name: `${rawId}.md`,
          title,
          sourceDir,
          source: sourceDir,
          relPath: path.join(sourceDir, `${rawId}.md`),
          bytes: Buffer.byteLength(content, "utf8"),
          updatedAt: info.mtime.toISOString(),
          content,
        };
      } catch (err) {
        if (err && err.code === "ENOENT") continue;
        throw err;
      }
    }
    return null;
  }

  async getVaultEvidence(slug, evidenceId) {
    const targetId = String(evidenceId || "").trim();
    if (!targetId || targetId.length > 128 || /[\u0000-\u001f\u007f]/.test(targetId)) {
      const err = new Error(`Invalid evidence id "${evidenceId}".`);
      err.statusCode = 400;
      throw err;
    }
    const vaultPath = await this.resolveVaultPath(slug);
    if (!vaultPath) return null;

    const evidenceRows = await readJsonlIfExists(path.join(vaultPath, "evidence.jsonl"));
    let match = evidenceRows.find((ev) => String(ev.evidence_id || ev.id || "") === targetId);
    if (!match) {
      const lower = targetId.toLowerCase();
      match = evidenceRows.find((ev) => String(ev.evidence_id || ev.id || "").toLowerCase() === lower);
    }
    if (!match) return null;

    const reusedFrom = extractReusedFrom(match);
    return {
      ok: true,
      slug,
      ...match,
      evidence_id: match.evidence_id || match.id || "",
      reused_from: reusedFrom,
      reused_from_vault: reusedFrom,
      raw_text: typeof match.raw_text === "string" ? match.raw_text : "",
      readme: typeof match.readme === "string" ? match.readme : "",
    };
  }

  async runQgraph(args, stdinText = null) {
    return new Promise((resolve, reject) => {
      const child = execFile(
        "python3",
        [this.qgraphScript, ...args],
        {
          cwd: this.repoRoot,
          maxBuffer: 10 * 1024 * 1024,
          timeout: 30_000,
        },
        (err, stdout, stderr) => {
          const text = String(stdout || "").trim();
          let parsed = null;
          if (text) {
            try {
              parsed = JSON.parse(text);
            } catch {
              // ignore non-JSON
            }
          }
          if (err) {
            const msg = parsed?.error || stderr?.trim() || err.message;
            reject(new Error(`qgraph failed: ${msg}`));
            return;
          }
          resolve(parsed || { ok: true, raw: text });
        },
      );
      if (stdinText !== null && child.stdin) {
        child.stdin.write(stdinText);
        child.stdin.end();
      }
    });
  }

  async syncGraphToVault(vaultPath, mermaidSource) {
    await mkdir(vaultPath, { recursive: true });
    return this.runQgraph(["sync", "--store", vaultPath, "--mermaid-file", "-"], mermaidSource);
  }

  async createVault({ slug, title, mermaid, theme = "paper" }) {
    const cleanSlug = slug ? String(slug).trim() : sanitizeSlug(title || "new-research");
    if (!isValidSlug(cleanSlug)) {
      const err = new Error("Invalid vault slug. Use letters, digits, hyphens, underscores, or dots.");
      err.statusCode = 400;
      throw err;
    }
    const existing = await this.resolveVaultPath(cleanSlug);
    if (existing) {
      const err = new Error(`Vault "${cleanSlug}" already exists.`);
      err.statusCode = 409;
      throw err;
    }

    const trimmedMermaid = String(mermaid || "").trim();
    const check = await validateMermaid(trimmedMermaid);
    if (!check.ok) {
      const err = new Error(check.error);
      err.statusCode = 400;
      throw err;
    }

    const vaultPath = path.join(this.vaultRoot, cleanSlug);
    await mkdir(vaultPath, { recursive: true });
    await this.syncGraphToVault(vaultPath, `${trimmedMermaid}\n`);

    const now = new Date().toISOString();
    const meta = {
      slug: cleanSlug,
      title: String(title || cleanSlug).trim(),
      createdAt: now,
      updatedAt: now,
    };
    await writeFile(path.join(vaultPath, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");

    return this.getVault(cleanSlug, { theme });
  }

  async mutateVault(slug, payload = {}) {
    const vaultPath = await this.resolveVaultPath(slug);
    if (!vaultPath) {
      const err = new Error(`Vault "${slug}" not found.`);
      err.statusCode = 404;
      throw err;
    }

    const currentMmd = (await readTextIfExists(path.join(vaultPath, "graph.mmd"))) || "";
    const { op, nodeId, label, edgeLabel, dashed, mermaid, focus, depth, theme, lite } = payload;

    let nextMmd = currentMmd;
    if (op === "raw") {
      if (typeof mermaid !== "string" || !mermaid.trim()) {
        const err = new Error("Mermaid source is required for raw update.");
        err.statusCode = 400;
        throw err;
      }
      nextMmd = mermaid.trim();
    } else if (op === "update") {
      if (!nodeId || !String(label || "").trim()) {
        const err = new Error("nodeId and label are required for update.");
        err.statusCode = 400;
        throw err;
      }
      nextMmd = updateNodeLabel(currentMmd, nodeId, label);
    } else if (op === "add-up") {
      if (!nodeId || !String(label || "").trim()) {
        const err = new Error("nodeId and label are required for add-up.");
        err.statusCode = 400;
        throw err;
      }
      nextMmd = addUpstreamNode(currentMmd, nodeId, label, edgeLabel || "", Boolean(dashed));
    } else if (op === "add-down") {
      if (!nodeId || !String(label || "").trim()) {
        const err = new Error("nodeId and label are required for add-down.");
        err.statusCode = 400;
        throw err;
      }
      nextMmd = addDownstreamNode(currentMmd, nodeId, label, edgeLabel || "", Boolean(dashed));
    } else if (op === "delete") {
      if (!nodeId) {
        const err = new Error("nodeId is required for delete.");
        err.statusCode = 400;
        throw err;
      }
      nextMmd = deleteNode(currentMmd, nodeId);
    } else if (op === "pivot") {
      const currentPivot = getPivotNode(currentMmd);
      const targetPivot = nodeId === null ? null : currentPivot === nodeId ? null : nodeId;
      nextMmd = setPivotNode(currentMmd, targetPivot);
    } else {
      const err = new Error(`Unsupported mutation op: ${op}`);
      err.statusCode = 400;
      throw err;
    }

    const check = await validateMermaid(nextMmd);
    if (!check.ok) {
      const err = new Error(check.error);
      err.statusCode = 400;
      throw err;
    }

    if (nextMmd.trim() !== currentMmd.trim()) {
      this.pushUndo(slug, currentMmd);
      await this.syncGraphToVault(vaultPath, `${nextMmd.trim()}\n`);
    }

    const effectiveFocus = op === "delete" && focus === nodeId ? null : focus;
    return this.getVault(slug, { focus: effectiveFocus, depth, theme, lite: Boolean(lite) });
  }

  async undoVault(slug, options = {}) {
    const vaultPath = await this.resolveVaultPath(slug);
    if (!vaultPath) {
      const err = new Error(`Vault "${slug}" not found.`);
      err.statusCode = 404;
      throw err;
    }
    const prev = this.popUndo(slug);
    if (prev === null) {
      const err = new Error("Nothing to undo.");
      err.statusCode = 400;
      throw err;
    }
    await this.syncGraphToVault(vaultPath, `${prev.trim()}\n`);
    return this.getVault(slug, options);
  }

  async getPivotSeed(slug, nodeId = null) {
    const vaultPath = await this.resolveVaultPath(slug);
    if (!vaultPath) {
      const err = new Error(`Vault "${slug}" not found.`);
      err.statusCode = 404;
      throw err;
    }
    const args = ["pivot", "--store", vaultPath];
    if (nodeId) args.push("--node", String(nodeId));
    const seed = await this.runQgraph(args);
    const focal = seed.focal_node?.id || nodeId || "";
    const cliCommand = `moyu qgraph pivot --store "${vaultPath}"${focal ? ` --node ${focal}` : ""}`;
    const promptTemplate = focal
      ? `请以知识库 "${slug}" 中的节点 ${focal}（${seed.focal_node?.question || ""}）作为 Pivot 中心展开下一轮研究，先读取 1-hop seed，再围绕该问题生成聚焦子图并合并回主图。`
      : "";
    return {
      ...seed,
      cliCommand,
      promptTemplate,
    };
  }

  async checkQuickSupportsReuse() {
    if (this._quickSupportsReuse !== null) return this._quickSupportsReuse;
    try {
      const { stdout } = await execFileAsync("python3", [this.quickScript, "search", "--help"], {
        cwd: this.repoRoot,
        timeout: 10_000,
      });
      this._quickSupportsReuse = stdout.includes("--reuse-from");
      this._quickSupportsReuseFirst = stdout.includes("--reuse-first");
    } catch {
      this._quickSupportsReuse = false;
      this._quickSupportsReuseFirst = false;
    }
    return this._quickSupportsReuse;
  }

  async hydrateVault(slug, { nodeId = null, sources = "web,github,hn", theme = "paper", focus = null, depth = 1, lite = false } = {}) {
    const vault = await this.getVault(slug, { theme, lite: true });
    if (!vault) {
      const err = new Error(`Vault "${slug}" not found.`);
      err.statusCode = 404;
      throw err;
    }

    const targets = nodeId
      ? vault.nodes.filter((n) => n.id === nodeId)
      : vault.nodes.filter((n) => n.status === "draft" || !n.answer_gist);

    if (targets.length === 0) {
      return {
        vault: lite ? vault : await this.getVault(slug, { focus, depth, theme, lite: false }),
        hydrated: [],
        message: nodeId ? `Node "${nodeId}" not found.` : "No unhydrated nodes remaining.",
      };
    }

    const supportsReuse = await this.checkQuickSupportsReuse();
    const hydrated = [];

    for (const target of targets) {
      const args = [
        this.quickScript,
        "search",
        "--objective",
        target.question || target.label || target.id,
        "--sources",
        String(sources || "web,github,hn"),
        "--top",
        "6",
        "--timeout",
        "12",
        "--save-store",
        vault.vaultPath,
        "--question-id",
        target.id,
      ];
      const reuseRoots = this.getAllRoots().filter((root) => existsSync(root));
      if (supportsReuse && reuseRoots.length > 0) {
        args.push("--reuse-from", reuseRoots.join(","));
      }
      if (this._quickSupportsReuseFirst) {
        args.push("--reuse-first");
      }

      let quickPayload = null;
      let runError = null;
      try {
        const { stdout } = await execFileAsync("python3", args, {
          cwd: this.repoRoot,
          maxBuffer: 10 * 1024 * 1024,
          timeout: 45_000,
        });
        quickPayload = JSON.parse(String(stdout || "{}"));
      } catch (err) {
        // Fallback once without --reuse-from / --reuse-first if rejected
        const errText = String(err?.stderr || err?.message || "");
        const rejectReuseFrom = supportsReuse && errText.includes("--reuse-from");
        const rejectReuseFirst = this._quickSupportsReuseFirst && errText.includes("--reuse-first");
        if (rejectReuseFrom || rejectReuseFirst) {
          if (rejectReuseFrom) this._quickSupportsReuse = false;
          if (rejectReuseFirst) this._quickSupportsReuseFirst = false;
          const retryArgs = args.filter(
            (v, idx) =>
              !(rejectReuseFrom && (v === "--reuse-from" || args[idx - 1] === "--reuse-from")) &&
              !(rejectReuseFirst && v === "--reuse-first"),
          );
          try {
            const { stdout } = await execFileAsync("python3", retryArgs, {
              cwd: this.repoRoot,
              maxBuffer: 10 * 1024 * 1024,
              timeout: 45_000,
            });
            quickPayload = JSON.parse(String(stdout || "{}"));
          } catch (retryErr) {
            runError = retryErr instanceof Error ? retryErr.message : String(retryErr);
          }
        } else {
          runError = err instanceof Error ? err.message : String(err);
        }
      }

      const items = Array.isArray(quickPayload?.items) ? quickPayload.items : [];
      const evidenceIds = items.map((it) => it.evidence_id).filter(Boolean);
      if (items.length > 0) {
        const top = items[0];
        const rawGist = String(top.snippet || top.title || "").replace(/\s+/g, " ").trim();
        const gist = rawGist.length > 118 ? `${rawGist.slice(0, 117)}…` : rawGist || `检索获得 ${items.length} 条一手证据`;
        const recordArgs = [
          "record",
          "--store",
          vault.vaultPath,
          "--id",
          target.id,
          "--gist",
          gist,
          "--status",
          "verified",
        ];
        if (evidenceIds.length > 0) {
          recordArgs.push("--evidence", ...evidenceIds);
        }
        try {
          await this.runQgraph(recordArgs);
        } catch {
          // keep evidence even if record fails
        }
      }

      hydrated.push({
        nodeId: target.id,
        itemsCount: items.length,
        reusedCount: Number(quickPayload?.reuse?.reused_count || 0),
        evidenceIds,
        error: runError,
      });
    }

    const updatedVault = await this.getVault(slug, { focus, depth, theme, lite: Boolean(lite) });
    return {
      vault: updatedVault,
      hydrated,
    };
  }

  async searchVaults(rawQuery, limit = 30) {
    const query = String(rawQuery || "").trim();
    if (!query) return { query: "", results: [] };
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const discovered = await this.discoverVaultDirs();
    const scored = [];

    for (const { slug, vaultPath } of discovered.values()) {
      const [graphMmd, nodeRows, evidenceRows, reportMd, meta] = await Promise.all([
        readTextIfExists(path.join(vaultPath, "graph.mmd")),
        readJsonlIfExists(path.join(vaultPath, "nodes.jsonl")),
        readJsonlIfExists(path.join(vaultPath, "evidence.jsonl")),
        readTextIfExists(path.join(vaultPath, "report.md")),
        readJsonIfExists(path.join(vaultPath, "meta.json")),
      ]);
      const parsed = parseQuestionGraph(graphMmd || "");
      const vaultTitle = inferVaultTitle(slug, meta, reportMd, parsed);
      const nodes = mergeNodesWithRecords(parsed, nodeRows);

      // Search nodes
      for (const n of nodes) {
        const hay = `${n.id} ${n.question} ${n.answer_gist || ""} ${vaultTitle}`.toLowerCase();
        const score = scoreMatch(hay, `${n.id} ${n.question}`.toLowerCase(), terms, query.toLowerCase());
        if (score > 0) {
          scored.push({
            score: score + (n.status === "verified" ? 4 : 0),
            slug,
            vaultTitle,
            kind: "node",
            nodeId: n.id,
            status: n.status,
            title: `${n.id} · ${n.question}`,
            snippet: makeSnippet(n.answer_gist || n.question, query, 150),
          });
        }
      }

      // Search evidence
      for (const ev of evidenceRows) {
        const eid = ev.evidence_id || ev.id || "";
        const text = `${ev.title || ""} ${ev.snippet || ""} ${ev.raw_text || ""} ${ev.url || ""}`;
        const score = scoreMatch(text.toLowerCase(), `${eid} ${ev.title || ""}`.toLowerCase(), terms, query.toLowerCase());
        if (score > 0) {
          scored.push({
            score: score + (extractReusedFrom(ev) ? 2 : 0),
            slug,
            vaultTitle,
            kind: "evidence",
            nodeId: Array.isArray(ev.question_ids) && ev.question_ids[0] ? ev.question_ids[0] : null,
            evidenceId: eid,
            reusedFrom: extractReusedFrom(ev),
            title: `${eid ? `${eid} · ` : ""}${ev.title || ev.url || "Untitled evidence"}`,
            snippet: makeSnippet(ev.snippet || ev.raw_text || ev.title || "", query, 160),
          });
        }
      }

      // Search report
      if (reportMd) {
        const score = scoreMatch(reportMd.toLowerCase(), vaultTitle.toLowerCase(), terms, query.toLowerCase());
        if (score > 0) {
          scored.push({
            score: score + 1,
            slug,
            vaultTitle,
            kind: "report",
            title: `${vaultTitle} · 全景报告`,
            snippet: makeSnippet(reportMd, query, 160),
          });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return {
      query,
      results: scored.slice(0, limit).map(({ score: _score, ...item }) => item),
    };
  }
}

function mergeNodesWithRecords(parsed, nodeRows) {
  const rowMap = new Map();
  for (const row of nodeRows || []) {
    if (row && row.id && !row.removed) {
      rowMap.set(row.id, row);
    }
  }
  return parsed.nodes.map((node) => {
    const rec = rowMap.get(node.id) || {};
    return {
      id: node.id,
      label: node.label,
      question: rec.question || node.question || node.label || node.id,
      shape: node.shape,
      role: rec.role || parsed.roles[node.id] || "down",
      status: rec.status || "draft",
      answer_gist: rec.answer_gist || "",
      evidence_ids: Array.isArray(rec.evidence_ids) ? rec.evidence_ids : [],
      updated_at: rec.updated_at || null,
      isPivot: parsed.pivotNode === node.id,
    };
  });
}

function scoreMatch(haystack, titleHaystack, terms, fullLower) {
  if (!terms.every((t) => haystack.includes(t))) return 0;
  let score = 10;
  if (haystack.includes(fullLower)) score += 12;
  if (titleHaystack.includes(fullLower)) score += 20;
  for (const t of terms) {
    if (titleHaystack.includes(t)) score += 6;
  }
  return score;
}

function makeSnippet(text, query, maxLen = 150) {
  const clean = String(text || "").replace(/[#*`>\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const idx = clean.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return `${clean.slice(0, maxLen - 1)}…`;
  const start = Math.max(0, idx - Math.floor(maxLen / 3));
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

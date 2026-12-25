#!/usr/bin/env node
/**
 * Pure-Node Global Content-Addressed Corpus Engine & CLI (`moyu corpus`).
 *
 * Layer 2 (SSOT) shared with `ops/_core.py`:
 *   ${MOYU_CORPUS_ROOT:-~/.moyu/corpus}/
 *     ├── catalog.jsonl           # Compact atomic index (fast <50ms search)
 *     ├── items/<safe_id>.json    # Full canonical metadata + merged excerpts/README
 *     └── fulltext/<safe_id>.md   # Permanent full-text paper/article text
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseQuestionGraph } from '../../packages/moyu-console/lib/graph-utils.mjs';
import { resolveReadCacheRoot } from './cache-cli.mjs';

const ARXIV_ID_RE = '(?:\\d{4}\\.\\d{4,5}|[a-z][a-z.\\-]*/\\d{7})';
const ARXIV_URL_RE = new RegExp(`(?:arxiv|alphaxiv)\\.org/(?:abs|pdf|html)/(${ARXIV_ID_RE})`, 'i');
const HF_PAPER_RE = /huggingface\.co\/papers\/(\d{4}\.\d{4,5})/i;
const ARXIV_NORM_RE = new RegExp(
  `^(?:arxiv:|https?://(?:arxiv|alphaxiv)\\.org/(?:abs|pdf|html)/)?(${ARXIV_ID_RE})(?:v\\d+)?(?:\\.pdf)?/?$`,
  'i',
);
const DOI_URL_RE = /^https?:\/\/(?:dx\.)?doi\.org\/(10\.\S+)/i;
const GH_URL_RE = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;
const TRACKING_RE = /^(utm_\w+|ref|ref_src|fbclid|gclid)$/;
const CJK_RUN_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9._/-]*/g;

function expandHome(p, env = process.env) {
  if (!p) return '';
  const home = (env && env.HOME) || os.homedir();
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith(`~${path.sep}`)) {
    return path.join(home, p.slice(2));
  }
  return p;
}

/**
 * Resolve global corpus root: explicit > MOYU_CORPUS_ROOT > ~/.moyu/corpus.
 * An explicit empty env var `MOYU_CORPUS_ROOT=""` disables global corpus I/O
 * for hermetic unit tests unless `corpusRootArg` is explicitly passed.
 */
export function resolveCorpusRoot(corpusRootArg = '', env = process.env) {
  const explicit = String(corpusRootArg || '').trim();
  if (explicit) {
    return path.resolve(expandHome(explicit, env));
  }
  if (env && Object.prototype.hasOwnProperty.call(env, 'MOYU_CORPUS_ROOT')) {
    const envRaw = String(env.MOYU_CORPUS_ROOT ?? '').trim();
    if (!envRaw) return null;
    return path.resolve(expandHome(envRaw, env));
  }
  const home = (env && env.HOME) || os.homedir();
  return path.join(home, '.moyu', 'corpus');
}

function resolveVaultRoot(vaultRootArg = '', env = process.env) {
  const raw = String(vaultRootArg || '').trim() || String(env?.MOYU_VAULT_ROOT || '').trim();
  if (raw) {
    return path.resolve(expandHome(raw, env));
  }
  const home = (env && env.HOME) || os.homedir();
  return path.join(home, '.moyu', 'vault');
}

export function canonUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      u.protocol = 'https:';
    }
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    u.pathname = u.pathname.replace(/\/+$/, '');
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (!TRACKING_RE.test(k)) kept.push([k, v]);
    }
    u.search = '';
    for (const [k, v] of kept) u.searchParams.append(k, v);
    u.hash = '';
    return u.toString().replace(/\/$/, u.pathname === '/' ? '/' : '');
  } catch {
    return String(rawUrl || '').trim();
  }
}

function normCanonUrlPyParity(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const scheme = u.protocol === 'http:' || u.protocol === 'https:' ? 'https:' : u.protocol;
    let host = u.hostname.toLowerCase();
    if (host.startsWith('www.')) host = host.slice(4);
    if (u.port && u.port !== '80' && u.port !== '443') {
      host = `${host}:${u.port}`;
    }
    const pathname = u.pathname.replace(/\/+$/, '');
    const params = new URLSearchParams();
    for (const [k, v] of u.searchParams.entries()) {
      if (!TRACKING_RE.test(k)) params.append(k, v);
    }
    const qs = params.toString();
    return `${scheme}//${host}${pathname}${qs ? `?${qs}` : ''}`;
  } catch {
    return String(rawUrl || '').trim();
  }
}

function normArxiv(val) {
  const raw = String(val || '').trim();
  if (!raw) return '';
  const m = raw.match(ARXIV_NORM_RE);
  return m ? m[1].toLowerCase() : '';
}

function normDoi(val) {
  const cleaned = String(val || '')
    .trim()
    .replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:)/i, '')
    .toLowerCase();
  return cleaned.startsWith('10.') ? cleaned : '';
}

function sha12(input) {
  return createHash('sha256').update(String(input), 'utf8').digest('hex').slice(0, 12);
}

/**
 * Compute canonical content-addressed ID matching Python `ops/_core.py:canon_id_for_url`:
 *   arxiv:<id> | doi:<doi> | gh:<owner>/<repo> | url:<sha256[:12]>
 */
export function canonIdForUrl(rawUrl = '', key = '') {
  const cleanKey = String(key || '').trim();
  const cleanUrl = String(rawUrl || '').trim();

  if (cleanKey) {
    const kLow = cleanKey.toLowerCase();
    if (kLow.startsWith('arxiv:')) {
      const aid = normArxiv(cleanKey.slice(6)) || kLow.slice(6).trim();
      if (aid) return `arxiv:${aid}`;
    } else if (kLow.startsWith('doi:')) {
      const d = normDoi(cleanKey.slice(4)) || kLow.slice(4).trim();
      if (d) {
        return d.startsWith('10.48550/arxiv.') ? `arxiv:${d.slice(15)}` : `doi:${d}`;
      }
    } else if (kLow.startsWith('gh:')) {
      const parts = cleanKey.slice(3).trim().replace(/^\/+|\/+$/g, '').toLowerCase();
      if (parts && parts.includes('/')) return `gh:${parts}`;
    } else if (/^url:[0-9a-f]{12}$/.test(kLow)) {
      return kLow;
    }
  }

  if (cleanUrl) {
    const mArxiv = cleanUrl.match(ARXIV_URL_RE) || cleanUrl.match(HF_PAPER_RE);
    if (mArxiv) return `arxiv:${mArxiv[1].toLowerCase()}`;
    const mDoi = cleanUrl.match(DOI_URL_RE);
    if (mDoi) {
      const d = normDoi(mDoi[1]);
      if (d) return d.startsWith('10.48550/arxiv.') ? `arxiv:${d.slice(15)}` : `doi:${d}`;
    }
    const mGh = cleanUrl.match(GH_URL_RE);
    if (mGh) return `gh:${mGh[1]}/${mGh[2]}`.toLowerCase();
    return `url:${sha12(normCanonUrlPyParity(cleanUrl))}`;
  }

  if (cleanKey) {
    if (cleanKey.toLowerCase().startsWith('url:')) {
      const rest = cleanKey.slice(4).trim();
      const norm = /^https?:\/\//i.test(rest) ? normCanonUrlPyParity(rest) : rest;
      return `url:${sha12(norm)}`;
    }
    return `url:${sha12(cleanKey)}`;
  }
  return '';
}

/**
 * Deterministic filesystem-safe stem matching Python `ops/_core.py:corpus_safe_id`.
 */
export function corpusSafeId(canonId) {
  let s = String(canonId || '').trim();
  s = s.replace(/:/g, '__').replace(/\//g, '__').replace(/\\/g, '__');
  s = s.replace(/[^A-Za-z0-9._-]+/g, '_');
  while (s.includes('..')) {
    s = s.replace('..', '_');
  }
  s = s.replace(/^[._]+|[._]+$/g, '');
  return s || 'item';
}

function writeAtomic(filePath, text) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const obj = JSON.parse(readFileSync(filePath, 'utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function readJsonlSafe(filePath) {
  if (!existsSync(filePath)) return [];
  const rows = [];
  try {
    const raw = readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try {
        const obj = JSON.parse(s);
        if (obj && typeof obj === 'object') rows.push(obj);
      } catch {
        // skip malformed line
      }
    }
  } catch {
    return [];
  }
  return rows;
}

function mergeText(existing, incoming) {
  const ex = String(existing || '').trim();
  const inc = String(incoming || '').trim();
  if (!inc) return ex;
  if (!ex) return inc;
  if (ex.includes(inc)) return ex;
  const exNorm = ex.replace(/\s+/g, ' ');
  const extra = [];
  for (const para of inc.split(/\n{2,}/)) {
    const p = para.trim();
    if (p && !exNorm.includes(p.replace(/\s+/g, ' '))) {
      extra.push(p);
    }
  }
  return extra.length > 0 ? `${ex}\n\n${extra.join('\n\n')}` : ex;
}

function mergeDicts(dst, src) {
  const out = { ...(dst && typeof dst === 'object' ? dst : {}) };
  if (src && typeof src === 'object') {
    for (const [k, v] of Object.entries(src)) {
      if (v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) continue;
      if (out[k] === undefined || out[k] === null || out[k] === '' || (Array.isArray(out[k]) && out[k].length === 0)) {
        out[k] = v;
      }
    }
  }
  return out;
}

function uniqueExtend(base, incoming) {
  const out = [];
  for (const x of [...(Array.isArray(base) ? base : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    const s = String(x || '').trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function pruneObj(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined || v === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) continue;
    out[k] = v;
  }
  return out;
}

export function readCatalogRows(corpusRoot) {
  if (!corpusRoot) return [];
  return readJsonlSafe(path.join(corpusRoot, 'catalog.jsonl')).filter((r) => r && r.canon_id);
}

/**
 * Pure-Node atomic upsert into `<corpusRoot>/` (`items/<safe_id>.json`, optional `fulltext/<safe_id>.md`, `catalog.jsonl`).
 */
export function upsertCorpusItemNode(
  corpusRoot,
  item,
  { vaultRef = '', vaultRefs = [], rawText = '', readme = '', fulltext = '', catalogMap = null } = {},
) {
  if (!corpusRoot || !item || typeof item !== 'object') return null;
  const rawUrl = String(item.canonical_url || item.url || '').trim();
  const cu = rawUrl ? normCanonUrlPyParity(rawUrl) : '';
  const cid = String(item.canon_id || '').trim() || canonIdForUrl(cu || rawUrl, item.key || item.id || '');
  if (!cid) return null;

  const safeId = corpusSafeId(cid);
  const itemsDir = path.join(corpusRoot, 'items');
  const fulltextDir = path.join(corpusRoot, 'fulltext');
  const itemPath = path.join(itemsDir, `${safeId}.json`);
  const fulltextPath = path.join(fulltextDir, `${safeId}.md`);
  const now = new Date().toISOString();

  const existing = readJsonSafe(itemPath) || {};
  const mergedRefs = uniqueExtend(existing.vault_refs, [
    ...(vaultRef ? [vaultRef] : []),
    ...vaultRefs,
    ...(Array.isArray(item.vault_refs) ? item.vault_refs : []),
  ]);
  const mergedRaw = mergeText(existing.raw_text, rawText || item.raw_text || item.snippet || '');
  const mergedReadme = mergeText(existing.readme, readme || item.readme || '');
  const sources = uniqueExtend(
    existing.sources,
    Array.isArray(item.sources) ? item.sources : item.source ? [item.source] : [],
  );
  const objectives = uniqueExtend(existing.objectives, item.objectives);

  const cleanFulltext = String(fulltext || '').trim();
  if (cleanFulltext) {
    writeAtomic(fulltextPath, `${cleanFulltext}\n`);
  }
  const hasFulltext = Boolean(cleanFulltext) || existsSync(fulltextPath);

  const prevTitle = String(existing.title || '').trim();
  const newTitle = String(item.title || '').replace(/\s+/g, ' ').trim();
  const title = prevTitle && prevTitle.length >= newTitle.length ? prevTitle : newTitle || prevTitle;

  let kind = String(existing.kind || item.kind || 'web');
  if (kind === 'web' && ['paper', 'repo', 'discussion'].includes(item.kind)) {
    kind = item.kind;
  }

  let updatedVal = item.updated || existing.updated || undefined;
  if (existing.updated && item.updated && String(existing.updated) > String(item.updated)) {
    updatedVal = existing.updated;
  }

  const detail = pruneObj({
    canon_id: cid,
    key: String(item.key || item.id || existing.key || cid),
    url: String(item.url || existing.url || cu),
    canonical_url: cu || String(existing.canonical_url || ''),
    kind,
    title,
    published: existing.published || item.published,
    updated: updatedVal,
    authors: existing.authors || item.authors,
    metrics: mergeDicts(item.metrics, existing.metrics),
    links: mergeDicts(existing.links, item.links),
    sources,
    objectives,
    raw_text: mergedRaw,
    readme: mergedReadme || undefined,
    read_cache_sha256: existing.read_cache_sha256 || item.read_cache_sha256,
    updated_at: item.updated_at || now,
  });
  detail.has_fulltext = hasFulltext;
  if (hasFulltext) detail.fulltext_path = path.resolve(fulltextPath);
  detail.vault_refs = mergedRefs;

  writeAtomic(itemPath, JSON.stringify(detail, null, 1));

  const previewSrc = String(mergedRaw || mergedReadme || cleanFulltext).replace(/\s+/g, ' ').trim();
  const catalogRow = pruneObj({
    canon_id: cid,
    key: detail.key,
    url: detail.url,
    canonical_url: detail.canonical_url,
    kind,
    title,
    published: detail.published,
    authors: detail.authors,
    metrics: detail.metrics,
    links: detail.links,
    preview: previewSrc.slice(0, 300),
    updated_at: detail.updated_at,
  });
  catalogRow.has_fulltext = hasFulltext;
  catalogRow.vault_refs = mergedRefs;

  if (catalogMap) {
    catalogMap.set(cid, catalogRow);
  } else {
    const catalogPath = path.join(corpusRoot, 'catalog.jsonl');
    const rows = readCatalogRows(corpusRoot);
    const idx = rows.findIndex((r) => r.canon_id === cid);
    if (idx >= 0) rows[idx] = catalogRow;
    else rows.push(catalogRow);
    writeAtomic(catalogPath, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : ''));
  }

  return { catalogRow, wroteFulltext: Boolean(cleanFulltext) };
}

function matchTokens(text) {
  const raw = String(text || '').toLowerCase();
  const asciiSet = new Set();
  for (const m of raw.matchAll(ASCII_TOKEN_RE)) {
    const tok = m[0].replace(/^[._/-]+|[._/-]+$/g, '');
    if (tok.length >= 2) asciiSet.add(tok);
  }
  const cjkSet = new Set();
  for (const m of raw.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    if (run.length === 1) {
      cjkSet.add(run);
    } else {
      cjkSet.add(run);
      for (let i = 0; i < run.length - 1; i += 1) {
        cjkSet.add(run.slice(i, i + 2));
      }
    }
  }
  return { ascii: Array.from(asciiSet), cjk: Array.from(cjkSet) };
}

export function listCorpusNode({ corpusRoot = '', limit = 20, kind = '', env = process.env } = {}) {
  const root = resolveCorpusRoot(corpusRoot, env);
  if (!root) {
    return { ok: true, corpus_root: null, total: 0, count: 0, items: [] };
  }
  const filterKind = String(kind || '').trim().toLowerCase();
  let rows = readCatalogRows(root);
  if (filterKind) {
    rows = rows.filter((r) => String(r.kind || '').toLowerCase() === filterKind);
  }
  rows.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')) || String(a.title || '').localeCompare(String(b.title || '')));
  const lim = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(Math.floor(Number(limit)), 500) : 20;
  const items = rows.slice(0, lim);
  return {
    ok: true,
    corpus_root: root,
    total: rows.length,
    count: items.length,
    items,
  };
}

export function searchCorpusNode({ query, top = 8, kind = '', corpusRoot = '', env = process.env } = {}) {
  const cleanQuery = String(query || '').replace(/\s+/g, ' ').trim();
  if (!cleanQuery) {
    return { ok: false, error: 'Missing query for `moyu corpus search`.', fix: 'moyu corpus search "<query>"' };
  }
  const root = resolveCorpusRoot(corpusRoot, env);
  if (!root) {
    return { ok: true, query: cleanQuery, corpus_root: null, scanned: 0, total_hits: 0, hits: [] };
  }
  let rows = readCatalogRows(root);
  const filterKind = String(kind || '').trim().toLowerCase();
  if (filterKind) {
    rows = rows.filter((r) => String(r.kind || '').toLowerCase() === filterKind);
  }
  if (rows.length === 0) {
    return { ok: true, query: cleanQuery, corpus_root: root, scanned: 0, total_hits: 0, hits: [] };
  }

  const qLow = cleanQuery.toLowerCase();
  const qCanon = canonIdForUrl(cleanQuery, cleanQuery).toLowerCase();
  const qUrl = /^https?:\/\//i.test(cleanQuery) ? normCanonUrlPyParity(cleanQuery).toLowerCase() : '';
  const { ascii, cjk } = matchTokens(cleanQuery);
  const embeddedArxiv = new Set();
  for (const rawId of qLow.match(new RegExp(ARXIV_ID_RE, 'gi')) || []) {
    embeddedArxiv.add(rawId.replace(/v\d+$/i, '').toLowerCase());
  }
  const qArxiv = normArxiv(cleanQuery);
  if (qArxiv) embeddedArxiv.add(qArxiv);

  const scored = [];
  for (const row of rows) {
    const cid = String(row.canon_id || '').toLowerCase();
    const title = String(row.title || '').toLowerCase();
    const url = String(row.canonical_url || row.url || '').toLowerCase();
    const preview = String(row.preview || '').toLowerCase();
    const refsStr = Array.isArray(row.vault_refs) ? row.vault_refs.join(' ').toLowerCase() : '';

    let score = 0;
    if (cid === qLow || (qCanon && cid === qCanon && !qCanon.startsWith('url:'))) score += 24;
    if (cid.startsWith('arxiv:') && embeddedArxiv.has(cid.slice(6))) score += 20;
    if (qUrl && url && normCanonUrlPyParity(url).toLowerCase() === qUrl) score += 20;
    if (qLow.length >= 3 && (title.includes(qLow) || preview.includes(qLow))) score += 4;

    for (const tok of ascii) {
      const weight = tok.length >= 5 ? 1.6 : 1.2;
      if (title.includes(tok) || cid.includes(tok)) score += weight * 2.0;
      else if (preview.includes(tok) || url.includes(tok) || refsStr.includes(tok)) score += weight;
    }
    for (const tok of cjk) {
      const weight = tok.length >= 3 ? 2.0 : 1.1;
      if (title.includes(tok)) score += weight * 2.0;
      else if (preview.includes(tok) || refsStr.includes(tok)) score += weight;
    }

    if (score > 0) {
      scored.push({
        canon_id: row.canon_id,
        key: row.key || row.canon_id,
        kind: row.kind || 'web',
        title: row.title || '',
        url: row.url || row.canonical_url || '',
        canonical_url: row.canonical_url || row.url || '',
        preview: row.preview || '',
        has_fulltext: Boolean(row.has_fulltext),
        vault_refs: Array.isArray(row.vault_refs) ? row.vault_refs : [],
        updated_at: row.updated_at || '',
        score: Number(score.toFixed(2)),
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || String(a.title).localeCompare(String(b.title)));
  const lim = Number.isFinite(Number(top)) && Number(top) > 0 ? Math.min(Math.floor(Number(top)), 50) : 8;
  return {
    ok: true,
    query: cleanQuery,
    corpus_root: root,
    scanned: rows.length,
    total_hits: scored.length,
    hits: scored.slice(0, lim),
  };
}

function findCatalogEntry(root, rawId) {
  const rows = readCatalogRows(root);
  const needle = String(rawId || '').trim();
  const needleLow = needle.toLowerCase();
  const norm = canonIdForUrl(needle, needle).toLowerCase();
  return (
    rows.find((r) => String(r.canon_id || '').toLowerCase() === needleLow) ||
    rows.find((r) => String(r.key || '').toLowerCase() === needleLow) ||
    rows.find((r) => norm && String(r.canon_id || '').toLowerCase() === norm) ||
    rows.find((r) => corpusSafeId(r.canon_id).toLowerCase() === needleLow) ||
    null
  );
}

export function showCorpusNode({ canonId, corpusRoot = '', env = process.env } = {}) {
  const raw = String(canonId || '').trim();
  if (!raw) {
    return { ok: false, error: 'Missing canon_id for `moyu corpus show`.', fix: 'moyu corpus list' };
  }
  const root = resolveCorpusRoot(corpusRoot, env);
  if (!root) {
    return { ok: false, error: 'Global corpus is disabled (MOYU_CORPUS_ROOT is empty).', fix: 'moyu corpus list' };
  }
  const catRow = findCatalogEntry(root, raw);
  const resolvedId = catRow?.canon_id || raw;
  const safeId = corpusSafeId(resolvedId);
  const itemPath = path.join(root, 'items', `${safeId}.json`);
  const detail = readJsonSafe(itemPath);

  if (!catRow && !detail) {
    return {
      ok: false,
      error: `Corpus item "${raw}" not found in ${root}.`,
      fix: 'moyu corpus list',
    };
  }

  const fulltextPath = path.join(root, 'fulltext', `${safeId}.md`);
  let hasFulltext = false;
  let fulltextPreview = '';
  if (existsSync(fulltextPath)) {
    hasFulltext = true;
    try {
      fulltextPreview = readFileSync(fulltextPath, 'utf8').slice(0, 1600);
    } catch {
      fulltextPreview = '';
    }
  }

  const merged = detail || catRow;
  const vaultRefs = Array.isArray(merged.vault_refs) ? merged.vault_refs : [];
  return {
    ok: true,
    corpus_root: root,
    canon_id: merged.canon_id || resolvedId,
    item: merged,
    vault_refs: vaultRefs,
    has_fulltext: hasFulltext,
    fulltext_path: hasFulltext ? path.resolve(fulltextPath) : null,
    fulltext_preview: fulltextPreview,
  };
}

function readVaultContext(vaultPath, slug) {
  const meta = readJsonSafe(path.join(vaultPath, 'meta.json')) || {};
  const nodes = readJsonlSafe(path.join(vaultPath, 'nodes.jsonl'));
  const reportPath = path.join(vaultPath, 'report.md');
  let vaultTitle = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : '';
  if (!vaultTitle && existsSync(reportPath)) {
    try {
      const lines = readFileSync(reportPath, 'utf8').split(/\r?\n/, 20);
      for (const line of lines) {
        const m = line.match(/^#\s+(.+)$/);
        if (m && m[1].trim()) {
          vaultTitle = m[1].trim();
          break;
        }
      }
    } catch {
      // ignore
    }
  }
  const graphPath = path.join(vaultPath, 'graph.mmd');
  let parsed = { nodes: [], roles: {} };
  if (existsSync(graphPath)) {
    try {
      parsed = parseQuestionGraph(readFileSync(graphPath, 'utf8'));
    } catch {
      // ignore
    }
  }
  if (!vaultTitle) {
    const center = parsed.nodes.find((n) => parsed.roles[n.id] === 'center') || parsed.nodes[0];
    vaultTitle = center?.question || slug;
  }
  const nodeById = new Map();
  for (const row of nodes) {
    if (row && row.id && !row.removed) nodeById.set(String(row.id), row);
  }
  return { vaultTitle, nodeById };
}

export function backlinksCorpusNode({ canonId, corpusRoot = '', vaultRoot = '', env = process.env } = {}) {
  const raw = String(canonId || '').trim();
  if (!raw) {
    return { ok: false, error: 'Missing canon_id for `moyu corpus backlinks`.', fix: 'moyu corpus list' };
  }
  const root = resolveCorpusRoot(corpusRoot, env);
  if (!root) {
    return { ok: false, error: 'Global corpus is disabled (MOYU_CORPUS_ROOT is empty).', fix: 'moyu corpus list' };
  }
  const catRow = findCatalogEntry(root, raw);
  const resolvedId = catRow?.canon_id || canonIdForUrl(raw, raw);
  if (!catRow && !existsSync(path.join(root, 'items', `${corpusSafeId(resolvedId)}.json`))) {
    return {
      ok: false,
      error: `Corpus item "${raw}" not found in ${root}.`,
      fix: 'moyu corpus list',
    };
  }

  const refSet = new Set(Array.isArray(catRow?.vault_refs) ? catRow.vault_refs.map(String) : []);
  const vRoot = resolveVaultRoot(vaultRoot, env);

  // Fallback scan of vault evidence.jsonl files to catch any unindexed refs
  if (existsSync(vRoot)) {
    let entries = [];
    try {
      entries = readdirSync(vRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const evPath = path.join(vRoot, entry.name, 'evidence.jsonl');
      if (!existsSync(evPath)) continue;
      for (const ev of readJsonlSafe(evPath)) {
        const evCid = ev.canon_id || canonIdForUrl(ev.canonical_url || ev.url || '', ev.key || '');
        if (String(evCid).toLowerCase() === String(resolvedId).toLowerCase()) {
          const qids = Array.isArray(ev.question_ids) && ev.question_ids.length > 0 ? ev.question_ids : [''];
          for (const qid of qids) {
            refSet.add(qid ? `${entry.name}#${qid}` : entry.name);
          }
        }
      }
    }
  }

  const vaultCache = new Map();
  const backlinks = [];
  for (const ref of Array.from(refSet).sort()) {
    const [slug, nodeId = ''] = ref.split('#');
    if (!slug) continue;
    let ctx = vaultCache.get(slug);
    const vPath = path.join(vRoot, slug);
    if (!ctx) {
      ctx = existsSync(vPath) ? readVaultContext(vPath, slug) : { vaultTitle: slug, nodeById: new Map() };
      vaultCache.set(slug, ctx);
    }
    const node = nodeId ? ctx.nodeById.get(nodeId) : null;
    let reportRef = null;
    if (node?.report_ref) {
      reportRef = node.report_ref;
    } else if (nodeId) {
      for (const candidate of [
        path.join('reports', `${nodeId}.md`),
        path.join('nodes', `${nodeId}.md`),
        path.join('views', `${nodeId}.md`),
      ]) {
        if (existsSync(path.join(vPath, candidate))) {
          reportRef = candidate;
          break;
        }
      }
    }
    backlinks.push({
      vault_ref: ref,
      vault_slug: slug,
      vault_title: ctx.vaultTitle,
      node_id: nodeId || null,
      question: node?.question || null,
      status: node?.status || null,
      answer_gist: node?.answer_gist || null,
      report_ref: reportRef,
    });
  }

  return {
    ok: true,
    corpus_root: root,
    canon_id: resolvedId,
    title: catRow?.title || '',
    url: catRow?.url || catRow?.canonical_url || '',
    total: backlinks.length,
    backlinks,
  };
}

function cleanCachePdfTitle(rawTitle, snippet, arxivId) {
  const t = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  if (/^[\w./:-]+\s+p\.\d+$/i.test(t) || !t) {
    for (const line of String(snippet || '').split(/\r?\n/)) {
      const clean = line.replace(/^[#>*`\-\s]+/, '').replace(/<[^>]+>/g, '').trim();
      if (clean.length >= 10 && clean.length <= 140 && !clean.startsWith('http')) {
        return arxivId && !clean.includes(arxivId) ? `${arxivId}: ${clean}` : clean;
      }
    }
  }
  return t || arxivId;
}

/**
 * Idempotent one-shot migration ingesting existing vaults' `evidence.jsonl` and
 * `read_cache/{pdf,fetch}/*.json` into `<corpusRoot>` without modifying or deleting sources.
 */
export function migrateToCorpusNode({ vaultRoot = '', cacheDir = '', corpusRoot = '', env = process.env } = {}) {
  const root = resolveCorpusRoot(corpusRoot, env);
  if (!root) {
    return {
      ok: false,
      error: 'Global corpus is disabled (MOYU_CORPUS_ROOT is empty).',
      fix: 'moyu corpus migrate --corpus-root <dir>',
    };
  }
  mkdirSync(path.join(root, 'items'), { recursive: true });
  const existingCatalog = readCatalogRows(root);
  const catalogMap = new Map(existingCatalog.map((r) => [r.canon_id, r]));

  const vRoot = resolveVaultRoot(vaultRoot, env);
  let vaultsScanned = 0;
  let evidenceIngested = 0;

  if (existsSync(vRoot)) {
    const entries = readdirSync(vRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const evPath = path.join(vRoot, entry.name, 'evidence.jsonl');
      if (!existsSync(evPath)) continue;
      vaultsScanned += 1;
      for (const ev of readJsonlSafe(evPath)) {
        const qids = Array.isArray(ev.question_ids) ? ev.question_ids.filter(Boolean) : [];
        const refs = qids.length > 0 ? qids.map((qid) => `${entry.name}#${qid}`) : [entry.name];
        const res = upsertCorpusItemNode(root, ev, {
          vaultRefs: refs,
          rawText: ev.raw_text || ev.snippet || '',
          readme: ev.readme || '',
          catalogMap,
        });
        if (res) evidenceIngested += 1;
      }
    }
  }

  const rcRoot = resolveReadCacheRoot(cacheDir, env);
  let cacheFilesScanned = 0;
  let fulltextPromoted = 0;

  for (const ns of ['pdf', 'fetch']) {
    const nsDir = path.join(rcRoot, ns);
    if (!existsSync(nsDir)) continue;
    let names = [];
    try {
      names = readdirSync(nsDir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const sha = name.slice(0, -5);
      if (sha.length < 8) continue;
      const fp = path.join(nsDir, name);
      const payload = readJsonSafe(fp);
      if (!payload || !Array.isArray(payload.items) || payload.items.length === 0) continue;
      let mtimeIso = new Date().toISOString();
      try {
        mtimeIso = statSync(fp).mtime.toISOString();
      } catch {
        // ignore
      }
      cacheFilesScanned += 1;

      const first = payload.items[0] || {};
      const aid = normArxiv(payload.paper) || normArxiv(first.url) || normArxiv(String(first.id || '').split('#')[0]);
      let url = String(first.url || '').trim();
      const rawQ = Array.isArray(payload.query) ? payload.query : typeof payload.query === 'string' ? [payload.query] : [];
      if (!url) {
        url = rawQ.find((c) => typeof c === 'string' && /^https?:\/\//i.test(c.trim())) || '';
      }
      if (!url && aid) url = `https://www.alphaxiv.org/abs/${aid}`;
      if (!url) continue;

      const cid = aid ? `arxiv:${aid}` : canonIdForUrl(url, '');
      const fulltext = payload.items
        .map((it) => String(it?.snippet || '').trim())
        .filter(Boolean)
        .join('\n\n');
      const title =
        ns === 'pdf'
          ? cleanCachePdfTitle(first.title, first.snippet, aid)
          : String(first.title || url).replace(/\s+/g, ' ').trim();

      const res = upsertCorpusItemNode(
        root,
        {
          canon_id: cid,
          key: cid,
          url,
          canonical_url: normCanonUrlPyParity(url),
          kind: ns === 'pdf' || aid ? 'paper' : 'web',
          title,
          sources: [`read_cache:${ns}`],
          read_cache_sha256: sha,
          updated_at: mtimeIso,
        },
        {
          rawText: fulltext.slice(0, 4000),
          fulltext,
          catalogMap,
        },
      );
      if (res?.wroteFulltext) fulltextPromoted += 1;
    }
  }

  const finalRows = Array.from(catalogMap.values());
  writeAtomic(
    path.join(root, 'catalog.jsonl'),
    finalRows.map((r) => JSON.stringify(r)).join('\n') + (finalRows.length > 0 ? '\n' : ''),
  );

  return {
    ok: true,
    corpus_root: root,
    vault_root: vRoot,
    cache_root: rcRoot,
    vaults_scanned: vaultsScanned,
    evidence_ingested: evidenceIngested,
    cache_files_scanned: cacheFilesScanned,
    fulltext_promoted: fulltextPromoted,
    catalog_total: finalRows.length,
  };
}

function parseFlags(argv) {
  const flags = { limit: 20, top: 8, kind: '', corpusRoot: '', vaultRoot: '', cacheDir: '', help: false };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help' || tok === 'help') {
      flags.help = true;
      continue;
    }
    if (tok === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const key = eq !== -1 ? tok.slice(2, eq) : tok.slice(2);
      const val = eq !== -1 ? tok.slice(eq + 1) : argv[++i];
      if (val === undefined && eq === -1) {
        return { error: `Flag --${key} requires a value.` };
      }
      if (key === 'limit') flags.limit = Number(val);
      else if (key === 'top') flags.top = Number(val);
      else if (key === 'kind') flags.kind = val;
      else if (key === 'corpus-root') flags.corpusRoot = val;
      else if (key === 'vault-root') flags.vaultRoot = val;
      else if (key === 'cache-dir') flags.cacheDir = val;
      else return { error: `Unknown flag for corpus: --${key}` };
      continue;
    }
    positional.push(tok);
  }
  return { flags, positional };
}

function printHelp() {
  console.log(`moyu corpus — Global content-addressed source corpus (SSOT: ~/.moyu/corpus/)

Usage:
  moyu corpus list [--limit 20] [--kind paper|repo|web|discussion] [--corpus-root <dir>]
  moyu corpus search "<query>" [--top 8] [--kind ...] [--corpus-root <dir>]
  moyu corpus show <canon_id> [--corpus-root <dir>]
  moyu corpus backlinks <canon_id> [--vault-root <dir>] [--corpus-root <dir>]
  moyu corpus migrate [--vault-root <dir>] [--cache-dir <dir>] [--corpus-root <dir>]`);
}

export function runCorpusCli(argv, env = process.env) {
  if (!argv || argv.length === 0) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: 'Missing subcommand for `moyu corpus`. Expected: list, search, show, backlinks, migrate.',
          fix: 'moyu corpus list [--limit 20]',
        },
        null,
        2,
      ),
    );
    return 1;
  }

  const sub = argv[0];
  if (sub === '-h' || sub === '--help' || sub === 'help') {
    printHelp();
    return 0;
  }

  const parsed = parseFlags(argv.slice(1));
  if (parsed.error) {
    console.log(
      JSON.stringify(
        { ok: false, error: parsed.error, fix: 'moyu corpus list [--limit 20]' },
        null,
        2,
      ),
    );
    return 1;
  }
  const { flags, positional } = parsed;
  if (flags.help) {
    printHelp();
    return 0;
  }

  let res;
  if (sub === 'list') {
    res = listCorpusNode({ corpusRoot: flags.corpusRoot, limit: flags.limit, kind: flags.kind, env });
  } else if (sub === 'search') {
    res = searchCorpusNode({
      query: positional.join(' '),
      top: flags.top,
      kind: flags.kind,
      corpusRoot: flags.corpusRoot,
      env,
    });
  } else if (sub === 'show') {
    res = showCorpusNode({ canonId: positional[0] || '', corpusRoot: flags.corpusRoot, env });
  } else if (sub === 'backlinks') {
    res = backlinksCorpusNode({
      canonId: positional[0] || '',
      corpusRoot: flags.corpusRoot,
      vaultRoot: flags.vaultRoot,
      env,
    });
  } else if (sub === 'migrate') {
    res = migrateToCorpusNode({
      vaultRoot: flags.vaultRoot,
      cacheDir: flags.cacheDir,
      corpusRoot: flags.corpusRoot,
      env,
    });
  } else {
    res = {
      ok: false,
      error: `Unknown corpus subcommand "${sub}". Expected: list, search, show, backlinks, migrate.`,
      fix: 'moyu corpus list [--limit 20]',
    };
  }

  console.log(JSON.stringify(res, null, 2));
  return res.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runCorpusCli(process.argv.slice(2)));
}

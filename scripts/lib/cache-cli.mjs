#!/usr/bin/env node
/**
 * Pure-Node indexed `read_cache` helper & CLI (`moyu cache index|search`).
 *
 * Shares the exact on-disk manifest schema with `ops/_core.py`:
 *   `${XDG_CACHE_HOME:-~/.cache}/topic-research/read_cache/index.jsonl`
 *   Each line: { sha256, namespace, title, url, arxiv_id, preview, updated_at, path, [queries] }
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ARXIV_ID_RE = /(\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(?:v\d+)?/i;
const ARXIV_NORM_RE = /^(?:arxiv:|https?:\/\/(?:arxiv|alphaxiv)\.org\/(?:abs|pdf|html)\/)?(\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(?:v\d+)?(?:\.pdf)?\/?$/i;
const CJK_RUN_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9._/-]*/g;
const TRACKING_RE = /^(utm_\w+|ref|ref_src|fbclid|gclid)$/;

export function resolveReadCacheRoot(cacheDirArg = '', env = process.env) {
  const raw = String(cacheDirArg || '').trim();
  if (raw) {
    if (raw === '~') return os.homedir();
    if (raw.startsWith('~/') || raw.startsWith(`~${path.sep}`)) {
      return path.resolve(path.join(os.homedir(), raw.slice(2)));
    }
    return path.resolve(raw);
  }
  const xdg = String(env.XDG_CACHE_HOME || '').trim();
  const base = xdg || path.join(os.homedir(), '.cache');
  return path.join(base, 'topic-research', 'read_cache');
}

function normArxiv(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const m = raw.match(ARXIV_NORM_RE);
  return m ? m[1].toLowerCase() : '';
}

function canonUrl(rawUrl) {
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
    return u.toString();
  } catch {
    return String(rawUrl || '').trim();
  }
}

function cleanPdfTitle(rawTitle, snippet, arxivId) {
  const t = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  const isPageLabel = /^[\w./:-]+\s+p\.\d+$/i.test(t);
  if (isPageLabel || !t) {
    for (const line of String(snippet || '').split(/\r?\n/)) {
      const clean = line.replace(/^[#>*`\-\s]+/, '').replace(/<[^>]+>/g, '').trim();
      if (clean.length >= 10 && clean.length <= 140 && !clean.startsWith('http')) {
        return arxivId && !clean.includes(arxivId) ? `${arxivId}: ${clean}` : clean;
      }
    }
  }
  return t || arxivId;
}

function extractEntryFromPayload(namespace, sha256, filePath, payload, mtimeIso) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const first = items[0] && typeof items[0] === 'object' ? items[0] : {};
  const rawId = String(first.id || '').split('#')[0];
  const arxivId = normArxiv(payload?.paper) || normArxiv(first.url) || normArxiv(rawId) || '';

  let url = String(first.url || '').trim();
  const rawQuery = payload?.query;
  const queryList = Array.isArray(rawQuery) ? rawQuery : typeof rawQuery === 'string' ? [rawQuery] : [];
  if (!url) {
    for (const cand of queryList) {
      if (typeof cand === 'string' && /^https?:\/\//i.test(cand.trim())) {
        url = cand.trim();
        break;
      }
    }
  }
  if (!url && arxivId) {
    url = `https://www.alphaxiv.org/abs/${arxivId}`;
  }

  const firstSnippet = String(first.snippet || '');
  const rawTitle = String(first.title || '').trim();
  const title =
    namespace === 'pdf'
      ? cleanPdfTitle(rawTitle, firstSnippet, arxivId) || String(payload?.paper || sha256.slice(0, 12))
      : rawTitle || url || sha256.slice(0, 12);

  const queries = [];
  for (const qItem of queryList) {
    if (typeof qItem !== 'string') continue;
    const qs = qItem.replace(/\s+/g, ' ').trim();
    if (qs && !/^https?:\/\//i.test(qs)) {
      queries.push(qs.slice(0, 200));
    }
  }

  const previewParts = [];
  for (const it of items.slice(0, 3)) {
    if (it && typeof it === 'object' && it.snippet) {
      previewParts.push(String(it.snippet).replace(/\s+/g, ' ').trim());
    }
  }
  let previewRaw = previewParts.join(' ').trim();
  if (previewRaw.length < 120 && queries.length > 0) {
    previewRaw = previewRaw ? `${previewRaw} ${queries.join(' ; ')}` : queries.join(' ; ');
  }

  const entry = {
    sha256,
    namespace,
    title: String(title).replace(/\s+/g, ' ').trim().slice(0, 200),
    url,
    arxiv_id: arxivId,
    preview: previewRaw.slice(0, 300),
    updated_at: mtimeIso,
    path: path.resolve(filePath),
  };
  if (queries.length > 0) {
    entry.queries = queries.slice(0, 4);
  }
  return entry;
}

function readIndexRows(indexPath) {
  if (!existsSync(indexPath)) return [];
  const rows = [];
  try {
    const raw = readFileSync(indexPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try {
        const obj = JSON.parse(s);
        if (obj && typeof obj === 'object' && obj.sha256 && obj.namespace) {
          rows.push(obj);
        }
      } catch {
        // skip malformed line
      }
    }
  } catch {
    return [];
  }
  return rows;
}

function writeIndexRowsAtomic(indexPath, rows) {
  mkdirSync(path.dirname(indexPath), { recursive: true });
  const tmp = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
  const content = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, indexPath);
}

export function ensureReadCacheIndexNode({ cacheDir = '', env = process.env, write = true } = {}) {
  const root = resolveReadCacheRoot(cacheDir, env);
  const indexPath = path.join(root, 'index.jsonl');
  if (!existsSync(root)) {
    return { ok: true, cache_root: root, index_path: indexPath, total: 0, indexed_new: 0, pruned: 0, entries: [] };
  }

  const existing = readIndexRows(indexPath);
  const byKey = new Map(existing.map((r) => [`${r.namespace}:${r.sha256}`, r]));
  const seenKeys = new Set();
  const nextRows = [];
  let indexedNew = 0;
  let pruned = 0;
  let dirty = !existsSync(indexPath);

  for (const ns of ['pdf', 'fetch']) {
    const nsDir = path.join(root, ns);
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
      const filePath = path.resolve(nsDir, name);
      const key = `${ns}:${sha}`;
      seenKeys.add(key);

      let st;
      try {
        st = statSync(filePath);
        if (!st.isFile()) continue;
      } catch {
        continue;
      }

      const prev = byKey.get(key);
      if (prev && path.resolve(prev.path || '') === filePath) {
        const prevTs = Date.parse(prev.updated_at || '');
        if (Number.isFinite(prevTs) && prevTs + 1000 >= st.mtimeMs) {
          nextRows.push(prev);
          continue;
        }
      }

      try {
        const payload = JSON.parse(readFileSync(filePath, 'utf8'));
        if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items) || payload.items.length === 0) {
          continue;
        }
        const entry = extractEntryFromPayload(ns, sha, filePath, payload, st.mtime.toISOString());
        nextRows.push(entry);
        indexedNew += 1;
        dirty = true;
      } catch {
        // skip unreadable/corrupt file
      }
    }
  }

  for (const key of byKey.keys()) {
    if (!seenKeys.has(key)) {
      pruned += 1;
      dirty = true;
    }
  }

  if (write && dirty && (nextRows.length > 0 || existsSync(indexPath))) {
    try {
      writeIndexRowsAtomic(indexPath, nextRows);
    } catch {
      // non-fatal on read-only cache fs
    }
  }

  return {
    ok: true,
    cache_root: root,
    index_path: indexPath,
    total: nextRows.length,
    indexed_new: indexedNew,
    pruned,
    entries: nextRows,
  };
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

export function searchReadCacheNode({ query, top = 8, ttl = null, cacheDir = '', env = process.env, writeIndex = false } = {}) {
  const cleanQuery = String(query || '').replace(/\s+/g, ' ').trim();
  const root = resolveReadCacheRoot(cacheDir, env);
  if (!cleanQuery) {
    return { ok: false, error: 'Missing query for `moyu cache search`.', fix: 'moyu cache search "<query>"' };
  }

  const idx = ensureReadCacheIndexNode({ cacheDir: root, env, write: writeIndex });
  const rows = idx.entries;
  if (rows.length === 0) {
    return {
      ok: true,
      query: cleanQuery,
      cache_root: root,
      scanned: 0,
      total_hits: 0,
      hits: [],
    };
  }

  const ttlMs = ttl !== null && ttl !== undefined && Number.isFinite(Number(ttl)) ? Number(ttl) * 1000 : null;
  const nowMs = Date.now();
  const qLow = cleanQuery.toLowerCase();
  const qArxiv = normArxiv(cleanQuery);
  const qUrl = /^https?:\/\//i.test(cleanQuery) ? canonUrl(cleanQuery) : '';
  const { ascii, cjk } = matchTokens(cleanQuery);
  const embeddedArxiv = new Set();
  const mEmb = qLow.match(new RegExp(ARXIV_ID_RE.source, 'gi')) || [];
  for (const rawId of mEmb) embeddedArxiv.add(rawId.replace(/v\d+$/i, '').toLowerCase());
  if (qArxiv) embeddedArxiv.add(qArxiv);

  const scored = [];
  for (const row of rows) {
    if (ttlMs !== null) {
      let rowMs = Date.parse(row.updated_at || '');
      if (!Number.isFinite(rowMs)) {
        try {
          rowMs = statSync(row.path || '').mtimeMs;
        } catch {
          rowMs = NaN;
        }
      }
      if (!Number.isFinite(rowMs) || nowMs - rowMs > ttlMs) continue;
    }

    const title = String(row.title || '').toLowerCase();
    const url = String(row.url || '').toLowerCase();
    const aid = String(row.arxiv_id || '').toLowerCase();
    const preview = String(row.preview || '').toLowerCase();
    const queries = Array.isArray(row.queries) ? row.queries.join(' ').toLowerCase() : '';

    let score = 0;
    if (aid && embeddedArxiv.has(aid)) score += 20;
    if (qUrl && url && canonUrl(url) === qUrl) score += 20;
    if (qLow.length >= 3 && (title.includes(qLow) || preview.includes(qLow) || queries.includes(qLow))) score += 4;

    for (const tok of ascii) {
      const weight = tok.length >= 5 ? 1.6 : 1.2;
      if (title.includes(tok) || aid.includes(tok)) score += weight * 2.0;
      else if (queries.includes(tok)) score += weight * 1.4;
      else if (preview.includes(tok) || url.includes(tok)) score += weight;
    }
    for (const tok of cjk) {
      const weight = tok.length >= 3 ? 2.0 : 1.1;
      if (title.includes(tok)) score += weight * 2.0;
      else if (queries.includes(tok)) score += weight * 1.4;
      else if (preview.includes(tok)) score += weight;
    }

    if (score > 0) {
      const cleanRow = {
        sha256: row.sha256,
        namespace: row.namespace,
        title: row.title || '',
        url: row.url || '',
        arxiv_id: row.arxiv_id || '',
        preview: row.preview || '',
        updated_at: row.updated_at || '',
        path: row.path || '',
        score: Number(score.toFixed(2)),
      };
      scored.push(cleanRow);
    }
  }

  scored.sort((a, b) => b.score - a.score || String(a.title).localeCompare(String(b.title)));
  const limit = Number.isFinite(Number(top)) && Number(top) > 0 ? Math.min(Math.floor(Number(top)), 50) : 8;
  return {
    ok: true,
    query: cleanQuery,
    cache_root: root,
    scanned: rows.length,
    total_hits: scored.length,
    hits: scored.slice(0, limit),
  };
}

function formatCacheText(result) {
  const lines = [`# moyu cache search: "${result.query}" (${result.total_hits} hits / ${result.scanned} cached)`, ''];
  if (!result.hits.length) {
    lines.push('No matching cached papers or articles.');
    return lines.join('\n');
  }
  for (let i = 0; i < result.hits.length; i += 1) {
    const h = result.hits[i];
    const tag = h.arxiv_id ? ` [arXiv:${h.arxiv_id}]` : '';
    lines.push(`${i + 1}. [${h.namespace}] ${h.title}${tag} (score: ${h.score}, sha256: ${h.sha256.slice(0, 12)})`);
    if (h.url) lines.push(`   URL: ${h.url}`);
    if (h.preview) lines.push(`   > ${h.preview}`);
  }
  return lines.join('\n');
}

function parseFlags(argv) {
  const flags = { top: 8, ttl: null, cacheDir: '', text: false, help: false, query: '' };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help' || tok === 'help') {
      flags.help = true;
      continue;
    }
    if (tok === '--text') {
      flags.text = true;
      continue;
    }
    if (tok === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const key = eq !== -1 ? tok.slice(2, eq) : tok.slice(2);
      const val = eq !== -1 ? tok.slice(eq + 1) : argv[i + 1];
      if (!['top', 'ttl', 'cache-dir', 'query'].includes(key)) {
        return { error: `Unknown flag for cache: --${key}` };
      }
      if (eq === -1) {
        if (val === undefined || val.startsWith('--')) return { error: `Flag --${key} requires a value.` };
        i += 1;
      }
      if (key === 'top') flags.top = val;
      else if (key === 'ttl') flags.ttl = val;
      else if (key === 'cache-dir') flags.cacheDir = val;
      else if (key === 'query') flags.query = val;
      continue;
    }
    positional.push(tok);
  }
  if (!flags.query && positional.length > 0) flags.query = positional.join(' ');
  return { flags };
}

function printHelp() {
  console.log(`moyu cache — Indexed local paper/article read_cache manifest & search

Usage:
  moyu cache index [--cache-dir <dir>]
  moyu cache search "<query>" [--top 8] [--ttl <seconds>] [--cache-dir <dir>] [--text]`);
}

export function runCacheCli(argv, env = process.env) {
  const [sub, ...rest] = argv || [];
  if (!sub) {
    console.log(JSON.stringify({ ok: false, error: 'Missing subcommand for `moyu cache`. Expected: index, search.', fix: 'moyu cache search "<query>"' }, null, 2));
    return 1;
  }
  if (sub === '-h' || sub === '--help' || sub === 'help') {
    printHelp();
    return 0;
  }
  const parsed = parseFlags(rest);
  if (parsed.error) {
    console.log(JSON.stringify({ ok: false, error: parsed.error, fix: 'moyu cache search "<query>"' }, null, 2));
    return 1;
  }
  const { flags } = parsed;
  if (flags.help) {
    printHelp();
    return 0;
  }

  if (sub === 'index') {
    const res = ensureReadCacheIndexNode({ cacheDir: flags.cacheDir, env, write: true });
    const { entries: _omit, ...receipt } = res;
    console.log(JSON.stringify({ ...receipt, next: 'Run `moyu cache search "<query>"` or `moyu recall "<query>"`.' }, null, 2));
    return 0;
  }

  if (sub === 'search') {
    if (!String(flags.query || '').trim()) {
      console.log(JSON.stringify({ ok: false, error: 'Missing search query for `moyu cache search`.', fix: 'moyu cache search "<query>"' }, null, 2));
      return 1;
    }
    const ttlNum = flags.ttl === null ? null : Number(flags.ttl);
    if (ttlNum !== null && (!Number.isFinite(ttlNum) || ttlNum < 0)) {
      console.log(JSON.stringify({ ok: false, error: `Invalid --ttl value "${flags.ttl}".`, fix: 'moyu cache search "<query>" --ttl 86400' }, null, 2));
      return 1;
    }
    const res = searchReadCacheNode({ query: flags.query, top: flags.top, ttl: ttlNum, cacheDir: flags.cacheDir, env, writeIndex: false });
    if (!res.ok) {
      console.log(JSON.stringify(res, null, 2));
      return 1;
    }
    if (flags.text) {
      console.log(formatCacheText(res));
    } else {
      console.log(JSON.stringify(res, null, 2));
    }
    return 0;
  }

  console.log(JSON.stringify({ ok: false, error: `Unknown cache subcommand "${sub}". Expected: index, search.`, fix: 'moyu cache search "<query>"' }, null, 2));
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runCacheCli(process.argv.slice(2)));
}

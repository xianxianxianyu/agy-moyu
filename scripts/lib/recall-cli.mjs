#!/usr/bin/env node
/**
 * Fast pure-Node local knowledge vault recall (`moyu recall "<query>"`).
 *
 * Zero Python spawn overhead: scans `<vault-root>/<slug>/{graph.mmd,nodes.jsonl,evidence.jsonl,meta.json,report.md}`
 * directly in memory, scores bilingual CJK + English queries, extracts causal links from `graph.mmd`,
 * returns top verbatim evidence snippets and a copyable `moyu search read` drill-down command,
 * and strictly enforces `--max-chars` so stdout stays compact for Agent CoT.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseQuestionGraph } from '../../packages/moyu-console/lib/graph-utils.mjs';
import { searchReadCacheNode } from './cache-cli.mjs';
import { canonUrl as corpusCanonUrl, searchCorpusNode } from './corpus-cli.mjs';

export const DEFAULT_TOP = 5;
export const DEFAULT_MAX_CHARS = 6000;

const ASCII_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'of', 'in', 'on', 'to', 'with', 'from',
  'by', 'at', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it',
  'its', 'this', 'that', 'these', 'those', 'how', 'what', 'why', 'when', 'where',
  'who', 'which', 'into', 'onto', 'about', 'over', 'under', 'does', 'do', 'did',
  'can', 'could', 'will', 'would', 'should', 'may', 'might', 'not', 'no', 'but',
  'if', 'then', 'than', 'so', 'such', 'via', 'use', 'using', 'used', 'between',
]);

const CJK_RUN_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9._/-]*/g;
const SENTENCE_SPLIT_RE = /(?<=[。！？.!?\n])\s+|\n+/;

function expandHome(p) {
  if (!p) return '';
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function resolveVaultRoot(vaultRootArg = '', env = process.env) {
  const raw = String(vaultRootArg || '').trim() || String(env.MOYU_VAULT_ROOT || '').trim();
  if (raw) {
    return path.resolve(expandHome(raw));
  }
  return path.join(os.homedir(), '.moyu', 'vault');
}

function readTextSafe(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function readJsonSafe(filePath) {
  const raw = readTextSafe(filePath);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readJsonlSafe(filePath) {
  const raw = readTextSafe(filePath);
  if (!raw) return [];
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') rows.push(obj);
    } catch {
      // skip malformed line
    }
  }
  return rows;
}

function extractTitleFromReport(reportMd) {
  if (!reportMd) return null;
  const lines = reportMd.split(/\r?\n/, 20);
  for (const line of lines) {
    const m = line.match(/^#\s+(.+)$/);
    if (m && m[1].trim()) return m[1].trim();
  }
  return null;
}

function inferVaultTitle(slug, meta, reportMd, parsedGraph, nodesList) {
  if (meta && typeof meta.title === 'string' && meta.title.trim()) {
    return meta.title.trim();
  }
  const reportTitle = extractTitleFromReport(reportMd);
  if (reportTitle) return reportTitle;
  const centerNode =
    nodesList.find((n) => n.role === 'center') ||
    parsedGraph.nodes.find((n) => parsedGraph.roles[n.id] === 'center') ||
    nodesList[0] ||
    parsedGraph.nodes[0];
  if (centerNode && centerNode.question && centerNode.question !== centerNode.id) {
    return centerNode.question.slice(0, 80);
  }
  return slug;
}

/**
 * Bilingual CJK + English query representation for fast scoring and snippet extraction.
 */
export function analyzeQuery(query) {
  const raw = String(query || '').trim();
  const lower = raw.toLowerCase();

  const asciiTerms = new Set();
  const cjkPhrases = new Set();
  const cjkBigrams = new Set();
  const cjkUnigrams = new Set();

  for (const m of lower.matchAll(ASCII_TOKEN_RE)) {
    const tok = m[0].replace(/^[._/-]+|[._/-]+$/g, '');
    if (tok.length >= 2 && !ASCII_STOPWORDS.has(tok)) {
      asciiTerms.add(tok);
      if (tok.includes('/') || tok.includes('-') || tok.includes('_') || tok.includes('.')) {
        for (const sub of tok.split(/[/_.-]+/)) {
          if (sub.length >= 2 && !ASCII_STOPWORDS.has(sub)) {
            asciiTerms.add(sub);
          }
        }
      }
    }
  }

  for (const m of lower.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    if (run.length === 1) {
      cjkUnigrams.add(run);
    } else {
      cjkPhrases.add(run);
      for (let i = 0; i < run.length - 1; i += 1) {
        cjkBigrams.add(run.slice(i, i + 2));
      }
    }
  }

  // Distinct whitespace/punctuation clauses (used to reward multi-concept coverage)
  const clauseSet = new Set();
  for (const seg of lower.split(/[\s,，、;；:：|/+()（）\[\]【】"'“”‘’?!？！]+/)) {
    const s = seg.trim();
    if (!s) continue;
    if (/^[a-z0-9._-]+$/.test(s)) {
      if (s.length >= 2 && !ASCII_STOPWORDS.has(s)) clauseSet.add(s);
    } else if (s.length >= 2) {
      clauseSet.add(s);
    } else if (/[\u4e00-\u9fff]/.test(s)) {
      clauseSet.add(s);
    }
  }

  const phrases = lower.length >= 2 ? [lower] : [];

  return {
    raw,
    lower,
    asciiTerms: Array.from(asciiTerms),
    cjkPhrases: Array.from(cjkPhrases),
    cjkBigrams: Array.from(cjkBigrams),
    cjkUnigrams: Array.from(cjkUnigrams),
    clauses: Array.from(clauseSet),
    phrases,
  };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasAsciiWord(textLower, term) {
  if (!textLower || !term) return false;
  if (!textLower.includes(term)) return false;
  // For very short ASCII terms (2-3 chars like "ai", "mcp", "cli"), require word boundaries to reduce false matches
  if (term.length <= 3 && /^[a-z0-9]+$/.test(term)) {
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(term)}(?:$|[^a-z0-9])`);
    return re.test(textLower);
  }
  return true;
}

function scoreField(textLower, q) {
  if (!textLower) return { score: 0, matchedUnits: 0 };
  let score = 0;
  let matchedUnits = 0;

  // Full query substring bonus
  if (q.lower.length >= 3 && textLower.includes(q.lower)) {
    score += 4.0;
  }

  // ASCII terms
  for (const term of q.asciiTerms) {
    if (hasAsciiWord(textLower, term)) {
      score += term.length >= 5 ? 1.8 : 1.4;
      matchedUnits += 1;
    }
  }

  // Exact CJK phrase matches (e.g. "上下文", "长期记忆", "遗忘", "污染")
  for (const phrase of q.cjkPhrases) {
    if (textLower.includes(phrase)) {
      score += phrase.length >= 3 ? 2.8 : 2.0;
      matchedUnits += 1;
    }
  }

  // CJK bigram matches (catches partial / morphological CJK matches)
  let bigramHits = 0;
  for (const bg of q.cjkBigrams) {
    if (textLower.includes(bg)) {
      bigramHits += 1;
    }
  }
  if (bigramHits > 0) {
    score += Math.min(bigramHits, 8) * 0.9;
    matchedUnits += bigramHits;
  }

  for (const ug of q.cjkUnigrams) {
    if (textLower.includes(ug)) {
      score += 0.6;
      matchedUnits += 1;
    }
  }

  return { score, matchedUnits };
}

function clauseMatchesText(clause, textLower) {
  if (!textLower || !clause) return false;
  if (/^[a-z0-9._-]+$/.test(clause)) {
    return hasAsciiWord(textLower, clause);
  }
  if (textLower.includes(clause)) return true;
  // For longer CJK clause (len >= 3), match if >=50% of its bigrams appear
  if (clause.length >= 3 && /^[\u4e00-\u9fff]+$/.test(clause)) {
    const total = clause.length - 1;
    let hits = 0;
    for (let i = 0; i < total; i += 1) {
      if (textLower.includes(clause.slice(i, i + 2))) hits += 1;
    }
    return hits / total >= 0.5;
  }
  return false;
}

function trimVerbatim(text, maxChars) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (maxChars <= 0) return '';
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 4) return clean.slice(0, maxChars);
  let cut = clean.slice(0, maxChars - 1);
  // Prefer breaking on sentence/word boundary near the end
  const lastBreak = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('。'), cut.lastIndexOf('，'), cut.lastIndexOf(';'));
  if (lastBreak > maxChars * 0.6) {
    cut = cut.slice(0, lastBreak);
  }
  return `${cut.trimEnd()}…`;
}

function extractVerbatimSnippet(rawText, q, maxChars = 260) {
  const clean = String(rawText || '').trim();
  if (!clean) return '';
  const sentences = clean
    .split(SENTENCE_SPLIT_RE)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 12);

  if (sentences.length === 0) {
    return trimVerbatim(clean, maxChars);
  }

  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < sentences.length; i += 1) {
    const sLower = sentences[i].toLowerCase();
    const { score } = scoreField(sLower, q);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestScore <= 0) {
    return trimVerbatim(sentences.slice(0, 2).join(' '), maxChars);
  }

  // Take best sentence and append next sentence if budget allows
  let snippet = sentences[bestIdx];
  if (snippet.length < maxChars - 40 && bestIdx + 1 < sentences.length) {
    const candidate = `${snippet} ${sentences[bestIdx + 1]}`;
    if (candidate.length <= maxChars) {
      snippet = candidate;
    }
  }
  return trimVerbatim(snippet, maxChars);
}

function extractReusedFrom(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const direct =
    ev.reused_from_vault ||
    ev.reused_from ||
    ev.reusedFrom ||
    ev.source_vault ||
    ev.extra?.reused_from_vault ||
    ev.extra?.reused_from;
  return typeof direct === 'string' && direct.trim() ? direct.trim() : null;
}

function scoreEvidenceRecord(ev, q) {
  const title = String(ev.title || '');
  const objs = Array.isArray(ev.objectives) ? ev.objectives.join(' ') : '';
  const rawSlice = String(ev.raw_text || ev.snippet || '').slice(0, 2400);
  const titleRes = scoreField(title.toLowerCase(), q);
  const objRes = scoreField(objs.toLowerCase(), q);
  const bodyRes = scoreField(rawSlice.toLowerCase(), q);
  const multiBoost = Math.min(Number(ev.multi_source_hits || (ev.sources || []).length || 1), 4) * 0.15;
  return titleRes.score * 2.2 + objRes.score * 1.4 + bodyRes.score * 1.0 + multiBoost;
}

function buildDrillDownCommand(vaultPath, nodeId, query) {
  const safeStore = /\s/.test(vaultPath) ? `"${vaultPath}"` : vaultPath;
  const safeGoal = String(query || '').replace(/"/g, '\\"');
  return `moyu search read --store ${safeStore} --question-id ${nodeId} --goal "${safeGoal}"`;
}

function buildRecallNext(query, hits, readCacheHits = [], corpusHits = []) {
  const safeQuery = String(query || '').replace(/"/g, '\\"');
  if (Array.isArray(hits) && hits.length > 0 && hits[0]?.drill_down) {
    return `Drill down top hit: ${hits[0].drill_down} — or if coverage is insufficient, run: moyu search --objective "${safeQuery}" --queries "<en_q1>" "<en_q2>"`;
  }
  if (Array.isArray(corpusHits) && corpusHits.length > 0) {
    return `No vault node hit, but ${corpusHits.length} global corpus match(es) (top: ${corpusHits[0].canon_id}). Inspect with: moyu corpus show ${corpusHits[0].canon_id}`;
  }
  if (Array.isArray(readCacheHits) && readCacheHits.length > 0) {
    return `No vault hit, but ${readCacheHits.length} cached paper/article match(es) in read_cache (top: "${trimVerbatim(readCacheHits[0].title, 60)}"). Inspect its path or run: moyu search --objective "${safeQuery}" --queries "<en_q1>" "<en_q2>"`;
  }
  return `No local vault hit. For quick lookup run: moyu search --objective "${safeQuery}" --queries "<en_q1>" "<en_q2>" ; for complex/multi-angle problems run: moyu playbook get question-graph`;
}

function loadVault(vaultPath, slug) {
  const graphMmd = readTextSafe(path.join(vaultPath, 'graph.mmd')) || '';
  const nodesRows = readJsonlSafe(path.join(vaultPath, 'nodes.jsonl'));
  const evidenceRows = readJsonlSafe(path.join(vaultPath, 'evidence.jsonl'));
  const meta = readJsonSafe(path.join(vaultPath, 'meta.json'));
  const reportMd = readTextSafe(path.join(vaultPath, 'report.md'));

  if (!graphMmd && nodesRows.length === 0 && evidenceRows.length === 0) {
    return null;
  }

  const parsedGraph = graphMmd ? parseQuestionGraph(graphMmd) : { nodes: [], edges: [], roles: {}, pivotNode: null };
  const graphNodeById = new Map(parsedGraph.nodes.map((n) => [n.id, n]));

  // Merge active nodes from nodes.jsonl and graph.mmd
  const nodeMap = new Map();
  for (const row of nodesRows) {
    if (!row || !row.id || row.removed) continue;
    const gNode = graphNodeById.get(row.id);
    nodeMap.set(row.id, {
      id: row.id,
      question: String(row.question || gNode?.question || row.id).trim(),
      answer_gist: String(row.answer_gist || '').trim(),
      status: String(row.status || 'unverified'),
      role: String(row.role || parsedGraph.roles[row.id] || 'down'),
      evidence_ids: Array.isArray(row.evidence_ids) ? row.evidence_ids.map(String) : [],
    });
  }
  for (const gNode of parsedGraph.nodes) {
    if (nodeMap.has(gNode.id)) continue;
    // Skip nodes explicitly marked removed in nodes.jsonl
    const wasRemoved = nodesRows.some((r) => r && r.id === gNode.id && r.removed);
    if (wasRemoved) continue;
    nodeMap.set(gNode.id, {
      id: gNode.id,
      question: String(gNode.question || gNode.id).trim(),
      answer_gist: '',
      status: 'unverified',
      role: parsedGraph.roles[gNode.id] || 'down',
      evidence_ids: [],
    });
  }

  const nodesList = Array.from(nodeMap.values());
  const vaultTitle = inferVaultTitle(slug, meta, reportMd, parsedGraph, nodesList);

  if (nodesList.length === 0 && evidenceRows.length > 0) {
    nodesList.push({
      id: 'Q0',
      question: vaultTitle,
      answer_gist: '',
      status: 'unverified',
      role: 'center',
      evidence_ids: evidenceRows.map((e) => e.evidence_id).filter(Boolean),
    });
    nodeMap.set('Q0', nodesList[0]);
  }

  // Build adjacency from graph.mmd
  const upstreamById = new Map();
  const downstreamById = new Map();
  for (const e of parsedGraph.edges) {
    const fromQ = nodeMap.get(e.from)?.question || graphNodeById.get(e.from)?.question || e.from;
    const toQ = nodeMap.get(e.to)?.question || graphNodeById.get(e.to)?.question || e.to;
    if (!upstreamById.has(e.to)) upstreamById.set(e.to, []);
    if (!downstreamById.has(e.from)) downstreamById.set(e.from, []);

    const upEntry = { id: e.from, question: fromQ };
    if (e.label) upEntry.edge_label = e.label;
    if (e.dashed) upEntry.dashed = true;
    upstreamById.get(e.to).push(upEntry);

    const dnEntry = { id: e.to, question: toQ };
    if (e.label) dnEntry.edge_label = e.label;
    if (e.dashed) dnEntry.dashed = true;
    downstreamById.get(e.from).push(dnEntry);
  }

  // Index evidence by evidence_id and by question_id
  const evById = new Map();
  const evByQid = new Map();
  for (const ev of evidenceRows) {
    const eid = String(ev.evidence_id || '').trim();
    if (eid) evById.set(eid, ev);
    if (Array.isArray(ev.question_ids)) {
      for (const qid of ev.question_ids) {
        const key = String(qid || '').trim();
        if (!key) continue;
        if (!evByQid.has(key)) evByQid.set(key, []);
        evByQid.get(key).push(ev);
      }
    }
  }

  return {
    slug,
    vaultPath,
    title: vaultTitle,
    nodes: nodesList,
    evidenceRows,
    evById,
    evByQid,
    upstreamById,
    downstreamById,
  };
}

function getNodeEvidence(vault, node) {
  const seen = new Set();
  const linked = [];
  for (const eid of node.evidence_ids || []) {
    const ev = vault.evById.get(eid);
    if (ev && !seen.has(ev)) {
      seen.add(ev);
      linked.push(ev);
    }
  }
  for (const ev of vault.evByQid.get(node.id) || []) {
    if (!seen.has(ev)) {
      seen.add(ev);
      linked.push(ev);
    }
  }
  return linked;
}

function formatEvidenceItem(ev, q, snippetCap = 260) {
  const item = {
    ...(ev.evidence_id ? { evidence_id: ev.evidence_id } : {}),
    title: String(ev.title || '').trim(),
    url: String(ev.canonical_url || ev.url || '').trim(),
    sources: Array.isArray(ev.sources) ? ev.sources : [],
    snippet: extractVerbatimSnippet(ev.raw_text || ev.snippet || ev.readme || '', q, snippetCap),
  };
  const reused = extractReusedFrom(ev);
  if (reused) {
    item.reused_from_vault = reused;
  }
  return item;
}

function enforceJsonBudget(payload, maxChars) {
  if (!maxChars || maxChars <= 0) return payload;
  const measure = (obj) => JSON.stringify(obj, null, 2).length;
  if (measure(payload) <= maxChars) return payload;

  const out = structuredClone(payload);

  // Pass 0a: compact/drop optional read_cache_hits before corpus_hits & primary vault hits
  if (Array.isArray(out.read_cache_hits) && out.read_cache_hits.length > 0) {
    for (const cap of [180, 100, 60]) {
      for (const ch of out.read_cache_hits) {
        if (ch.preview && ch.preview.length > cap) {
          ch.preview = trimVerbatim(ch.preview, cap);
        }
      }
      if (measure(out) <= maxChars) return out;
    }
    while (out.read_cache_hits.length > 0 && measure(out) > maxChars) {
      out.read_cache_hits.pop();
    }
    if (measure(out) <= maxChars) return out;
  }

  // Pass 0b: compact/drop optional corpus_hits before touching primary vault hits
  if (Array.isArray(out.corpus_hits) && out.corpus_hits.length > 0) {
    for (const cap of [180, 100, 60]) {
      for (const ch of out.corpus_hits) {
        if (ch.preview && ch.preview.length > cap) {
          ch.preview = trimVerbatim(ch.preview, cap);
        }
      }
      if (measure(out) <= maxChars) return out;
    }
    while (out.corpus_hits.length > 0 && measure(out) > maxChars) {
      out.corpus_hits.pop();
    }
    if (measure(out) <= maxChars) return out;
  }

  if (measure(out) > maxChars && Array.isArray(out.read_cache_hits) && out.read_cache_hits.length === 0) {
    delete out.read_cache_hits;
    delete out.read_cache_scanned;
  }
  if (measure(out) > maxChars && Array.isArray(out.corpus_hits) && out.corpus_hits.length === 0) {
    delete out.corpus_hits;
    delete out.corpus_scanned;
  }
  if (measure(out) <= maxChars) return out;

  // Pass 1: progressively shrink evidence snippets
  for (const cap of [180, 120, 72]) {
    for (const hit of out.hits) {
      for (const ev of hit.top_evidence || []) {
        if (ev.snippet && ev.snippet.length > cap) {
          ev.snippet = trimVerbatim(ev.snippet, cap);
        }
      }
    }
    if (measure(out) <= maxChars) return out;
  }

  // Pass 2: compact causal link labels & cap to 2 per side
  for (const hit of out.hits) {
    if (hit.causal_links) {
      hit.causal_links.upstream = (hit.causal_links.upstream || []).slice(0, 2).map((l) => ({
        ...l,
        question: trimVerbatim(l.question, 64),
      }));
      hit.causal_links.downstream = (hit.causal_links.downstream || []).slice(0, 2).map((l) => ({
        ...l,
        question: trimVerbatim(l.question, 64),
      }));
    }
  }
  if (measure(out) <= maxChars) return out;

  // Pass 3: keep at most 1 top_evidence per hit
  for (const hit of out.hits) {
    if (Array.isArray(hit.top_evidence) && hit.top_evidence.length > 1) {
      hit.top_evidence = hit.top_evidence.slice(0, 1);
    }
  }
  if (measure(out) <= maxChars) return out;

  // Pass 4: trim answer_gist & drop trailing hits until within budget
  for (const hit of out.hits) {
    if (hit.answer_gist && hit.answer_gist.length > 110) {
      hit.answer_gist = trimVerbatim(hit.answer_gist, 110);
    }
  }
  if (measure(out) <= maxChars) return out;

  while (out.hits.length > 1 && measure(out) > maxChars) {
    out.hits.pop();
  }
  if (measure(out) <= maxChars) return out;

  // Extreme small budget fallback on single remaining hit
  if (out.hits.length === 1) {
    const h = out.hits[0];
    h.top_evidence = [];
    if (measure(out) > maxChars) {
      h.causal_links = { upstream: [], downstream: [] };
    }
    if (measure(out) > maxChars && h.answer_gist) {
      h.answer_gist = trimVerbatim(h.answer_gist, 60);
    }
    if (measure(out) > maxChars && h.question) {
      h.question = trimVerbatim(h.question, 60);
    }
    if (measure(out) > maxChars && out.next) {
      const excess = measure(out) - maxChars;
      out.next = trimVerbatim(out.next, Math.max(48, out.next.length - excess - 8));
    }
  }

  return out;
}

export function formatRecallText(result, maxChars = DEFAULT_MAX_CHARS) {
  const lines = [
    `# moyu recall: "${result.query}" (${result.total_hits} hits across ${result.vaults_scanned} vaults in ${result.elapsed_ms}ms)`,
    '',
  ];
  if (!result.hits.length) {
    lines.push('No matching vault nodes found.');
  }
  for (let i = 0; i < result.hits.length; i += 1) {
    const h = result.hits[i];
    lines.push(`## ${i + 1}. [${h.vault_slug} / ${h.node_id}] ${h.question} (score: ${h.score})`);
    if (h.answer_gist) lines.push(`- Gist: ${h.answer_gist}`);
    const up = (h.causal_links?.upstream || []).map((l) => `${l.id}${l.edge_label ? `(${l.edge_label})` : ''}: ${trimVerbatim(l.question, 48)}`);
    const dn = (h.causal_links?.downstream || []).map((l) => `${l.id}${l.edge_label ? `(${l.edge_label})` : ''}: ${trimVerbatim(l.question, 48)}`);
    if (up.length) lines.push(`- Upstream: ${up.join(' ; ')}`);
    if (dn.length) lines.push(`- Downstream: ${dn.join(' ; ')}`);
    for (const ev of h.top_evidence || []) {
      const tag = ev.reused_from_vault ? ` [reused:${ev.reused_from_vault}]` : '';
      lines.push(`- Evidence: ${ev.title} (${ev.url})${tag}`);
      if (ev.snippet) lines.push(`  > ${ev.snippet}`);
    }
    lines.push(`- Drill-down: \`${h.drill_down}\``);
    lines.push('');
  }
  if (Array.isArray(result.corpus_hits) && result.corpus_hits.length > 0) {
    lines.push('## Global Corpus (SSOT)');
    for (const ch of result.corpus_hits) {
      const refs = Array.isArray(ch.vault_refs) && ch.vault_refs.length > 0 ? ` [refs: ${ch.vault_refs.slice(0, 3).join(', ')}]` : '';
      const ft = ch.has_fulltext ? ' [fulltext]' : '';
      lines.push(`- [${ch.canon_id}] ${ch.title}${ft}${refs} (${ch.url || ''}, score: ${ch.score})`);
      if (ch.preview) lines.push(`  > ${ch.preview}`);
    }
    lines.push('');
  }
  if (Array.isArray(result.read_cache_hits) && result.read_cache_hits.length > 0) {
    lines.push('## Cached Papers & Articles (read_cache)');
    for (const ch of result.read_cache_hits) {
      const aid = ch.arxiv_id ? ` [arXiv:${ch.arxiv_id}]` : '';
      lines.push(`- [${ch.namespace}] ${ch.title}${aid} (${ch.url || ch.path}, score: ${ch.score})`);
      if (ch.preview) lines.push(`  > ${ch.preview}`);
    }
    lines.push('');
  }
  if (result.next) {
    lines.push(`Next: ${result.next}`);
  } else if (!result.hits.length) {
    lines.push('Try `moyu search --objective "<query>"`.');
  }
  const full = lines.join('\n').trim();
  if (maxChars > 0 && full.length > maxChars) {
    return `${full.slice(0, Math.max(0, maxChars - 16)).trimEnd()}\n…[truncated]`;
  }
  return full;
}

export function recallVaults({
  query,
  top = DEFAULT_TOP,
  vaultRoot = '',
  maxChars = DEFAULT_MAX_CHARS,
  includeReadCache = true,
  includeCorpus = true,
  corpusRoot = '',
  cacheDir = '',
  env = process.env,
} = {}) {
  const t0 = performance.now();
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    return {
      ok: false,
      error: 'Missing search query for `moyu recall`.',
      fix: 'moyu recall "<query>" [--top 5] [--max-chars 6000]',
    };
  }

  const topN = Number.isFinite(Number(top)) && Number(top) > 0 ? Math.min(Math.floor(Number(top)), 50) : DEFAULT_TOP;
  const maxC = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : DEFAULT_MAX_CHARS;
  const resolvedRoot = resolveVaultRoot(vaultRoot, env);

  const corpusRes = includeCorpus
    ? searchCorpusNode({ query: cleanQuery, top: Math.min(topN, 6), corpusRoot, env })
    : { ok: true, corpus_root: null, scanned: 0, hits: [] };
  const corpusEnabled = includeCorpus && corpusRes?.corpus_root !== null;
  const corpusHits = corpusEnabled && Array.isArray(corpusRes?.hits) ? corpusRes.hits : [];
  const corpusScanned = corpusEnabled ? Number(corpusRes?.scanned || 0) : 0;

  const corpusUrlSet = new Set();
  const corpusArxivSet = new Set();
  for (const ch of corpusHits) {
    const cu = corpusCanonUrl(ch.canonical_url || ch.url || '').toLowerCase();
    if (cu) corpusUrlSet.add(cu);
    if (String(ch.canon_id || '').startsWith('arxiv:')) {
      corpusArxivSet.add(String(ch.canon_id).slice(6).toLowerCase());
    }
  }

  const readCacheRes = includeReadCache
    ? searchReadCacheNode({ query: cleanQuery, top: Math.min(topN, 6), cacheDir, env, writeIndex: false })
    : { ok: true, scanned: 0, hits: [] };
  const rawReadCacheHits = readCacheRes?.ok && Array.isArray(readCacheRes.hits) ? readCacheRes.hits : [];
  const readCacheHits = rawReadCacheHits.filter((ch) => {
    const aid = String(ch.arxiv_id || '').toLowerCase();
    if (aid && corpusArxivSet.has(aid)) return false;
    const cu = ch.url ? corpusCanonUrl(ch.url).toLowerCase() : '';
    if (cu && corpusUrlSet.has(cu)) return false;
    return true;
  });
  const readCacheScanned = readCacheRes?.ok ? Number(readCacheRes.scanned || 0) : 0;

  if (!existsSync(resolvedRoot)) {
    const emptyPayload = {
      ok: true,
      query: cleanQuery,
      vault_root: resolvedRoot,
      elapsed_ms: Math.max(0, Math.round(performance.now() - t0)),
      vaults_scanned: 0,
      total_hits: 0,
      hits: [],
      ...(corpusEnabled ? { corpus_scanned: corpusScanned, corpus_hits: corpusHits } : {}),
      ...(includeReadCache ? { read_cache_scanned: readCacheScanned, read_cache_hits: readCacheHits } : {}),
      next: buildRecallNext(cleanQuery, [], readCacheHits, corpusHits),
    };
    return enforceJsonBudget(emptyPayload, maxC);
  }

  // Discover vaults: either resolvedRoot itself is a vault, or immediate subdirectories are vaults
  const vaultDirs = [];
  if (
    existsSync(path.join(resolvedRoot, 'graph.mmd')) ||
    existsSync(path.join(resolvedRoot, 'nodes.jsonl')) ||
    existsSync(path.join(resolvedRoot, 'evidence.jsonl'))
  ) {
    vaultDirs.push({ slug: path.basename(resolvedRoot), vaultPath: resolvedRoot });
  }

  let entries = [];
  try {
    entries = readdirSync(resolvedRoot, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    vaultDirs.push({ slug: entry.name, vaultPath: path.join(resolvedRoot, entry.name) });
  }

  const q = analyzeQuery(cleanQuery);
  const scoredHits = [];
  let vaultsScanned = 0;

  for (const { slug, vaultPath } of vaultDirs) {
    const vault = loadVault(vaultPath, slug);
    if (!vault) continue;
    vaultsScanned += 1;

    const vaultHeaderLower = `${vault.slug.replace(/[-_]+/g, ' ')} ${vault.title}`.toLowerCase();
    const vaultHeaderScore = scoreField(vaultHeaderLower, q).score;

    for (const node of vault.nodes) {
      const qLower = node.question.toLowerCase();
      const gistLower = node.answer_gist.toLowerCase();
      const linkedEv = getNodeEvidence(vault, node);

      // Build compact evidence text for node relevance scoring
      const evTitleText = linkedEv.map((e) => `${e.title || ''} ${(e.objectives || []).join(' ')}`).join(' ').toLowerCase();
      const evBodyText = linkedEv.slice(0, 6).map((e) => String(e.raw_text || e.snippet || '').slice(0, 600)).join(' ').toLowerCase();

      const qRes = scoreField(qLower, q);
      const gistRes = scoreField(gistLower, q);
      const evTitleRes = scoreField(evTitleText, q);
      const evBodyRes = scoreField(evBodyText, q);

      const directHit = qRes.matchedUnits + gistRes.matchedUnits + evTitleRes.matchedUnits + evBodyRes.matchedUnits;
      if (directHit === 0 && vaultHeaderScore === 0) continue;

      // Require at least some direct signal on node or its evidence unless vault title strongly matches AND node is center
      if (directHit === 0 && node.role !== 'center') continue;

      // Clause coverage across combined node context (question + gist + vault header + evidence titles/body)
      const combinedNodeLower = `${qLower}\n${gistLower}\n${vaultHeaderLower}\n${evTitleText}\n${evBodyText}`;
      const primaryNodeLower = `${qLower}\n${gistLower}`;
      let clausesMatchedAny = 0;
      let clausesMatchedPrimary = 0;
      for (const clause of q.clauses) {
        if (clauseMatchesText(clause, primaryNodeLower)) {
          clausesMatchedPrimary += 1;
          clausesMatchedAny += 1;
        } else if (clauseMatchesText(clause, combinedNodeLower)) {
          clausesMatchedAny += 1;
        }
      }

      const clauseRatio = q.clauses.length > 0 ? clausesMatchedAny / q.clauses.length : 0;
      const primaryClauseRatio = q.clauses.length > 0 ? clausesMatchedPrimary / q.clauses.length : 0;

      let totalScore =
        qRes.score * 3.0 +
        gistRes.score * 2.4 +
        evTitleRes.score * 1.4 +
        evBodyRes.score * 0.7 +
        vaultHeaderScore * 0.85 +
        clausesMatchedPrimary * 2.2 +
        clausesMatchedAny * 1.2;

      if (q.clauses.length >= 2) {
        totalScore += clauseRatio * 4.5 + primaryClauseRatio * 3.0;
      }
      if (node.status === 'verified' && node.answer_gist) {
        totalScore += 0.35;
      }

      if (totalScore <= 0.5) continue;

      // Rank top 2 matching verbatim evidence items for this node
      const evCandidates = linkedEv.length > 0 ? linkedEv : [];
      const rankedEv = evCandidates
        .map((ev) => ({ ev, s: scoreEvidenceRecord(ev, q) }))
        .sort((a, b) => b.s - a.s)
        .slice(0, 2)
        .map(({ ev }) => formatEvidenceItem(ev, q, 260));

      scoredHits.push({
        vault_slug: vault.slug,
        vault_title: vault.title,
        node_id: node.id,
        question: node.question,
        answer_gist: node.answer_gist,
        score: Number(totalScore.toFixed(2)),
        causal_links: {
          upstream: vault.upstreamById.get(node.id) || [],
          downstream: vault.downstreamById.get(node.id) || [],
        },
        top_evidence: rankedEv,
        drill_down: buildDrillDownCommand(vault.vaultPath, node.id, cleanQuery),
      });
    }
  }

  scoredHits.sort((a, b) => b.score - a.score || a.vault_slug.localeCompare(b.vault_slug) || a.node_id.localeCompare(b.node_id));

  const elapsedMs = Math.max(0, Math.round(performance.now() - t0));
  const topHits = scoredHits.slice(0, topN);
  const rawPayload = {
    ok: true,
    query: cleanQuery,
    vault_root: resolvedRoot,
    elapsed_ms: elapsedMs,
    vaults_scanned: vaultsScanned,
    total_hits: scoredHits.length,
    hits: topHits,
    ...(corpusEnabled ? { corpus_scanned: corpusScanned, corpus_hits: corpusHits } : {}),
    ...(includeReadCache ? { read_cache_scanned: readCacheScanned, read_cache_hits: readCacheHits } : {}),
    next: buildRecallNext(cleanQuery, topHits, readCacheHits, corpusHits),
  };

  return enforceJsonBudget(rawPayload, maxC);
}

function parseArgs(argv) {
  const flags = {
    query: '',
    top: DEFAULT_TOP,
    vaultRoot: '',
    maxChars: DEFAULT_MAX_CHARS,
    noReadCache: false,
    noCorpus: false,
    corpusRoot: '',
    cacheDir: '',
    text: false,
    help: false,
  };
  const positional = [];
  const unknownFlags = [];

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
    if (tok === '--no-read-cache') {
      flags.noReadCache = true;
      continue;
    }
    if (tok === '--no-corpus') {
      flags.noCorpus = true;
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
      if (!['query', 'top', 'vault-root', 'max-chars', 'cache-dir', 'corpus-root'].includes(key)) {
        unknownFlags.push(`--${key}`);
        continue;
      }
      if (eq === -1) {
        if (val === undefined || val.startsWith('--')) {
          return { error: `Flag --${key} requires a value.` };
        }
        i += 1;
      }
      if (key === 'query') flags.query = val;
      else if (key === 'top') flags.top = val;
      else if (key === 'vault-root') flags.vaultRoot = val;
      else if (key === 'max-chars') flags.maxChars = val;
      else if (key === 'cache-dir') flags.cacheDir = val;
      else if (key === 'corpus-root') flags.corpusRoot = val;
      continue;
    }
    positional.push(tok);
  }

  if (unknownFlags.length > 0) {
    return { error: `Unknown flag(s) for recall: ${unknownFlags.join(', ')}` };
  }

  if (!flags.query && positional.length > 0) {
    flags.query = positional.join(' ');
  }

  return { flags };
}

function printHelp() {
  console.log(`moyu recall — Fast (<100ms) pure-Node local vault & read_cache recall

Usage:
  moyu recall "<query>" [--top 5] [--vault-root <dir>] [--max-chars 6000] [--no-read-cache] [--cache-dir <dir>] [--text]
  moyu recall --query "<query>" [--top 5] [--vault-root <dir>] [--max-chars 6000] [--no-read-cache] [--text]`);
}

export function runRecallCli(argv, env = process.env) {
  if (!argv || argv.length === 0) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: 'Missing search query for `moyu recall`.',
          fix: 'moyu recall "<query>" [--top 5] [--max-chars 6000]',
        },
        null,
        2
      )
    );
    return 1;
  }

  const parsed = parseArgs(argv);
  if (parsed.error) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: parsed.error,
          fix: 'moyu recall "<query>" [--top 5] [--vault-root <dir>] [--max-chars 6000] [--text]',
        },
        null,
        2
      )
    );
    return 1;
  }

  const { flags } = parsed;
  if (flags.help) {
    printHelp();
    return 0;
  }

  if (!String(flags.query || '').trim()) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: 'Missing search query for `moyu recall`.',
          fix: 'moyu recall "<query>" [--top 5] [--max-chars 6000]',
        },
        null,
        2
      )
    );
    return 1;
  }

  const topNum = Number(flags.top);
  if (!Number.isFinite(topNum) || topNum <= 0) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: `Invalid --top value "${flags.top}". Expected a positive integer.`,
          fix: `moyu recall "${String(flags.query).replace(/"/g, '\\"')}" --top 5`,
        },
        null,
        2
      )
    );
    return 1;
  }

  const maxCharsNum = Number(flags.maxChars);
  if (!Number.isFinite(maxCharsNum) || maxCharsNum < 200) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: `Invalid --max-chars value "${flags.maxChars}". Expected an integer >= 200.`,
          fix: `moyu recall "${String(flags.query).replace(/"/g, '\\"')}" --max-chars 6000`,
        },
        null,
        2
      )
    );
    return 1;
  }

  const result = recallVaults({
    query: flags.query,
    top: topNum,
    vaultRoot: flags.vaultRoot,
    maxChars: maxCharsNum,
    includeReadCache: !flags.noReadCache,
    includeCorpus: !flags.noCorpus,
    corpusRoot: flags.corpusRoot,
    cacheDir: flags.cacheDir,
    env,
  });

  if (!result.ok) {
    console.log(JSON.stringify(result, null, 2));
    return 1;
  }

  if (flags.text) {
    console.log(formatRecallText(result, maxCharsNum));
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runRecallCli(process.argv.slice(2)));
}

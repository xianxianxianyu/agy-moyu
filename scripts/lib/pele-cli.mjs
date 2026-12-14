#!/usr/bin/env node
/**
 * Headless Pele CLI kernel (`moyu pele render|edit|get|list`).
 *
 * Zero runtime npm dependencies: uses the pre-bundled `plugins/pele/dist/render.mjs`
 * (obsidianmd/pele) and `plugins/pele/shared/flowchart-editor.mjs` directly.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PELE_THEME_PRESETS,
  renderMermaidSvg,
  validateMermaid,
} from '../../plugins/pele/dist/render.mjs';
import {
  addDownstreamNode,
  addUpstreamNode,
  deleteNode,
  generateNextNodeId,
  getPivotNode,
  isFlowchart,
  parseFlowchartNodes,
  setPivotNode,
  updateNodeLabel,
} from '../../plugins/pele/shared/flowchart-editor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

const MAX_HISTORY = 50;
const ORCA_HTML_MAX_BYTES = 512 * 1024;
const PRESETS = ['auto', 'paper', 'obsidian', 'dark'];
const VALID_FORMATS = ['svg', 'png', 'orca-html'];
const VALID_EDIT_OPS = ['update', 'add-up', 'add-down', 'delete', 'pivot'];
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function getHomeDir(env = process.env) {
  const envHome = env && typeof env.HOME === 'string' ? env.HOME.trim() : '';
  return envHome ? path.resolve(envHome) : os.homedir();
}

export function getDefaultPeleDataDirs(homeDir = os.homedir()) {
  const home = homeDir ? path.resolve(homeDir) : os.homedir();
  return [
    path.join(home, '.cache', 'agy-pele'),
    path.join(home, '.gemini', 'antigravity-cli', 'plugin_data', 'agy-pele'),
    path.join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-pele'),
  ];
}

export function resolvePeleDataDirs(explicitDir, env = process.env) {
  const raw = String(explicitDir || env?.PELE_DATA_DIR || '').trim();
  if (raw && !raw.includes('${PLUGIN_DATA}')) {
    const resolved = path.resolve(expandHome(raw, env));
    return { primaryDir: resolved, dirs: [resolved], explicit: true };
  }
  const defaults = Array.from(new Set(getDefaultPeleDataDirs(getHomeDir(env)).map((d) => path.resolve(d))));
  return { primaryDir: defaults[0], dirs: defaults, explicit: false };
}

export function resolvePeleDataDir(explicitDir, env = process.env) {
  return resolvePeleDataDirs(explicitDir, env).primaryDir;
}

function expandHome(p, env = process.env) {
  if (!p) return '';
  const home = getHomeDir(env);
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith(`~${path.sep}`)) {
    return path.join(home, p.slice(2));
  }
  return p;
}

function makeId() {
  return `d_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
}

function inferTitle(mermaid, diagramType) {
  for (const raw of String(mermaid || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('%%')) continue;
    const m = line.match(/^title\s*:\s*(.+)$/i) || line.match(/^title\s+(.+)$/i);
    if (m && m[1].trim()) return m[1].trim().slice(0, 80);
    const acc = line.match(/^accTitle\s*:\s*(.+)$/i);
    if (acc && acc[1].trim()) return acc[1].trim().slice(0, 80);
  }
  const pretty = diagramType ? diagramType.replace(/[-_]/g, ' ') : 'diagram';
  return `Untitled ${pretty}`;
}

function normalizeDiagramEntries(rawEntries) {
  return rawEntries
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item) && typeof item.mermaid === 'string')
    .map((item) => {
      const id = String(item.id || '').trim();
      return id ? { ...item, id } : null;
    })
    .filter(Boolean);
}

export function readDiagramStore(dataDir) {
  const filePath = path.join(dataDir, 'diagrams.json');
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.diagrams)) return normalizeDiagramEntries(parsed.diagrams);
    if (Array.isArray(parsed)) return normalizeDiagramEntries(parsed);
    if (parsed?.diagrams && typeof parsed.diagrams === 'object') {
      const entries = Object.entries(parsed.diagrams).map(([key, val]) =>
        val && typeof val === 'object' && !Array.isArray(val) ? { ...val, id: val.id || key } : null
      );
      return normalizeDiagramEntries(entries);
    }
    if (parsed && typeof parsed === 'object') {
      const entries = Object.entries(parsed).map(([key, val]) =>
        val && typeof val === 'object' && !Array.isArray(val) ? { ...val, id: val.id || key } : null
      );
      return normalizeDiagramEntries(entries);
    }
    return [];
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.name === 'SyntaxError')) return [];
    throw err;
  }
}

export function writeDiagramStore(dataDir, diagrams) {
  mkdirSync(dataDir, { recursive: true });
  const filePath = path.join(dataDir, 'diagrams.json');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify({ version: 1, diagrams }, null, 2), 'utf8');
  renameSync(tmpPath, filePath);
}

export function getStoreRevision(dataDir) {
  const filePath = path.join(dataDir, 'diagrams.json');
  try {
    const info = statSync(filePath, { bigint: true });
    return `${info.ino}:${info.size}:${info.mtimeNs}`;
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'empty';
    throw err;
  }
}

export function getMultiStoreRevision(dirs) {
  return (dirs || []).map((d) => `${d}:${getStoreRevision(d)}`).join('|');
}

function getDiagramTimestampMs(entry) {
  const raw = entry?.updatedAt ?? entry?.createdAt ?? '';
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  const text = String(raw || '').trim();
  if (!text) return 0;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isNewerDiagramEntry(candidate, existing) {
  const candMs = getDiagramTimestampMs(candidate);
  const prevMs = getDiagramTimestampMs(existing);
  if (candMs !== prevMs) return candMs > prevMs;
  const candStr = String(candidate?.updatedAt || candidate?.createdAt || '');
  const prevStr = String(existing?.updatedAt || existing?.createdAt || '');
  return candStr.localeCompare(prevStr) > 0;
}

export function readMergedDiagramStores(explicitDir, env = process.env) {
  const { primaryDir, dirs, explicit } = resolvePeleDataDirs(explicitDir, env);
  const byId = new Map();
  const sourceById = new Map();
  const activeDataDirs = [];

  for (const dir of dirs) {
    const entries = readDiagramStore(dir);
    if (entries.length > 0) {
      activeDataDirs.push(dir);
    }
    for (const entry of entries) {
      const existing = byId.get(entry.id);
      if (!existing || isNewerDiagramEntry(entry, existing)) {
        byId.set(entry.id, entry);
        sourceById.set(entry.id, dir);
      }
    }
  }

  const diagrams = Array.from(byId.values()).sort((a, b) => {
    const ta = getDiagramTimestampMs(a);
    const tb = getDiagramTimestampMs(b);
    if (tb !== ta) return tb - ta;
    const sa = String(a?.updatedAt || a?.createdAt || '');
    const sb = String(b?.updatedAt || b?.createdAt || '');
    if (sb !== sa) return sb.localeCompare(sa);
    return String(a.id).localeCompare(String(b.id));
  });

  return {
    primaryDir,
    dirs,
    activeDataDirs,
    explicit,
    diagrams,
    sourceById,
  };
}

export function upsertDiagramInStore(
  dataDir,
  { id, title, mermaid, preset, diagramType, width, height, deduplicateByContent = false, createdAt }
) {
  const diagrams = readDiagramStore(dataDir);
  const now = new Date().toISOString();
  const trimmedMermaid = String(mermaid || '').trim();
  const existingById = id && id !== 'welcome' ? diagrams.find((d) => d.id === id) || null : null;
  const resolvedTitle =
    (title && title.trim()) || existingById?.title || inferTitle(trimmedMermaid, diagramType);
  const existingByContent =
    !existingById && deduplicateByContent
      ? diagrams.find(
          (d) =>
            String(d.title || '').trim() === resolvedTitle &&
            String(d.mermaid || '').trim() === trimmedMermaid
        ) || null
      : null;
  const existing = existingById || existingByContent || null;

  const entry = {
    id: existing ? existing.id : id && id !== 'welcome' ? id : makeId(),
    title: resolvedTitle,
    mermaid: trimmedMermaid,
    preset: PRESETS.includes(preset) ? preset : existing?.preset || 'auto',
    diagramType,
    width,
    height,
    createdAt: existing?.createdAt || createdAt || now,
    updatedAt: now,
  };

  const next = diagrams.filter((d) => d.id !== entry.id);
  next.unshift(entry);
  const trimmed = next.slice(0, MAX_HISTORY);
  writeDiagramStore(dataDir, trimmed);
  return { entry, diagrams: trimmed };
}

export function findChromeBinary(env = process.env) {
  const candidates = [
    env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }

  for (const name of ['google-chrome', 'chromium', 'chromium-browser']) {
    const res = spawnSync('which', [name], { encoding: 'utf8' });
    if (res.status === 0 && res.stdout.trim()) {
      return res.stdout.trim().split(/\r?\n/)[0];
    }
  }
  return null;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Build a self-contained, zero-network, Orca-theme-compliant HTML page wrapping a Pele SVG.
 * Strictly adheres to Orca inline visual constraints:
 *   - < 512 KB, zero external http(s):// links/scripts
 *   - Uses Orca tokens (--background, --foreground, --card, --primary, --border, --muted, --radius)
 *     with paired fallbacks and NEVER redefines Orca tokens on :root
 *   - No 100vh, no outer card border or side padding on html/body/outermost wrapper
 */
export function buildOrcaHtml({ svg, mermaid, title, theme = 'auto', pivotNode = null, nodes = [], diagramId = null }) {
  const safeTitle = escapeHtml(title || 'Pele Diagram');
  const preset = PELE_THEME_PRESETS[theme] || null;
  const stageVars = preset
    ? Object.entries(preset)
        .map(([k, v]) => `${k}:${v};`)
        .join('')
    : [
        '--pele-bg:var(--card,#ffffff);',
        '--pele-fg:var(--foreground,#171717);',
        '--pele-muted:var(--muted-foreground,#64748b);',
        '--pele-line:var(--muted-foreground,#475569);',
        '--pele-surface:var(--muted,#f4f4f5);',
        '--pele-surface-alt:var(--accent,#e4e4e7);',
        '--pele-border:var(--border,#d4d4d8);',
        '--pele-accent:var(--primary,#2563eb);',
        '--pele-radius:var(--radius,6px);',
        '--pele-font:var(--font-sans,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Noto Sans CJK SC",sans-serif);',
        '--pele-font-mono:var(--font-mono,ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace);',
      ].join('');

  const stageBg = preset ? preset['--pele-bg'] : 'var(--card,#ffffff)';
  const metaPayload = safeJsonForScript({
    title: title || 'Pele Diagram',
    diagramId: diagramId || null,
    pivotNode: pivotNode || null,
    mermaid: String(mermaid || ''),
    nodes: (nodes || []).map((n) => ({ id: n.id, label: n.label, shape: n.shape })),
  });

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeTitle}</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--background,#ffffff);color:var(--foreground,#171717);font-family:var(--font-sans,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Noto Sans CJK SC",sans-serif);font-size:13px;line-height:1.5;-webkit-font-smoothing:antialiased}
.pele-wrap{width:100%;display:flex;flex-direction:column;gap:8px}
.pele-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:8px 12px;background:var(--card,#f8fafc);border:1px solid var(--border,#e2e8f0);border-radius:var(--radius,8px)}
.pele-bar-left{display:flex;align-items:center;gap:8px;min-width:0}
.pele-title{font-weight:600;font-size:13px;color:var(--foreground,#171717);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pele-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:500;background:var(--muted,#f1f5f9);color:var(--muted-foreground,#475569);border:1px solid var(--border,#e2e8f0)}
.pele-pill-pivot{background:color-mix(in srgb,var(--primary,#d97706) 14%,transparent);color:var(--primary,#b45309);border-color:color-mix(in srgb,var(--primary,#d97706) 35%,transparent)}
.pele-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.pele-btn{appearance:none;border:1px solid var(--border,#d4d4d8);background:var(--background,#ffffff);color:var(--foreground,#171717);border-radius:var(--radius,6px);padding:4px 9px;font-size:12px;font-family:inherit;cursor:pointer;transition:background .12s,border-color .12s}
.pele-btn:hover{background:var(--accent,#f1f5f9);color:var(--accent-foreground,#0f172a)}
.pele-btn-primary{background:var(--primary,#2563eb);color:var(--primary-foreground,#ffffff);border-color:var(--primary,#2563eb)}
.pele-btn-primary:hover{opacity:.92}
.pele-viewport{position:relative;width:100%;height:420px;min-height:260px;overflow:hidden;border:1px solid var(--border,#e2e8f0);border-radius:var(--radius,8px);background:${stageBg};cursor:grab;user-select:none;${stageVars}}
.pele-viewport.dragging{cursor:grabbing}
.pele-stage{position:absolute;left:0;top:0;transform-origin:0 0;padding:16px}
.pele-stage svg{display:block;max-width:none !important;height:auto !important}
.pele-stage .pele-node{cursor:pointer;transition:filter .12s}
.pele-stage .pele-node:hover{filter:brightness(.96)}
.pele-stage .pele-node.is-selected rect,.pele-stage .pele-node.is-selected circle,.pele-stage .pele-node.is-selected polygon,.pele-stage .pele-node.is-selected path{stroke:var(--primary,#2563eb) !important;stroke-width:2.4px !important}
.pele-stage .pele-node.is-pivot rect,.pele-stage .pele-node.is-pivot circle,.pele-stage .pele-node.is-pivot polygon,.pele-stage .pele-node.is-pivot path{stroke:#d97706 !important;stroke-width:2.4px !important}
.pele-zoom-hud{position:absolute;right:10px;bottom:10px;display:flex;align-items:center;gap:4px;padding:4px 6px;border-radius:var(--radius,6px);background:var(--card,#ffffff);border:1px solid var(--border,#e2e8f0);box-shadow:0 1px 4px rgba(0,0,0,.08)}
.pele-zoom-val{min-width:40px;text-align:center;font-size:11px;font-family:var(--font-mono,monospace);color:var(--muted-foreground,#64748b)}
.pele-inspector{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:10px 12px;border-radius:var(--radius,8px);background:var(--muted,#f8fafc);border:1px solid var(--border,#e2e8f0)}
.pele-insp-text{display:flex;align-items:center;gap:8px;min-width:0;flex:1}
.pele-insp-id{font-family:var(--font-mono,monospace);font-size:11px;font-weight:600;padding:2px 6px;border-radius:4px;background:var(--card,#ffffff);border:1px solid var(--border,#e2e8f0);color:var(--primary,#2563eb);flex-shrink:0}
.pele-insp-label{color:var(--foreground,#171717);word-break:break-word}
.pele-toast{font-size:11px;color:var(--primary,#2563eb);min-height:16px}
</style>
</head>
<body>
<div class="pele-wrap">
  <div class="pele-bar">
    <div class="pele-bar-left">
      <span class="pele-title">${safeTitle}</span>
      <span class="pele-pill" id="pele-node-count">${(nodes || []).length} 节点</span>
      ${pivotNode ? `<span class="pele-pill pele-pill-pivot">★ Pivot: ${escapeHtml(pivotNode)}</span>` : ''}
    </div>
    <div class="pele-actions">
      <button type="button" class="pele-btn pele-btn-primary" id="btn-copy-edit">复制修改指令</button>
      <button type="button" class="pele-btn" id="btn-copy-mmd">复制 Mermaid 源码</button>
    </div>
  </div>
  <div class="pele-viewport" id="pele-viewport" aria-label="Interactive diagram canvas">
    <div class="pele-stage" id="pele-stage">${svg}</div>
    <div class="pele-zoom-hud">
      <button type="button" class="pele-btn" id="btn-z-out" title="缩小">−</button>
      <span class="pele-zoom-val" id="zoom-val">100%</span>
      <button type="button" class="pele-btn" id="btn-z-in" title="放大">+</button>
      <button type="button" class="pele-btn" id="btn-z-fit" title="适配画布">适配</button>
    </div>
  </div>
  <div class="pele-inspector" id="pele-inspector">
    <div class="pele-insp-text">
      <span class="pele-insp-id" id="insp-id">提示</span>
      <span class="pele-insp-label" id="insp-label">点击图中任意节点查看详情与生成修改指令；滚轮缩放，拖拽平移。</span>
    </div>
    <span class="pele-toast" id="pele-toast" role="status" aria-live="polite"></span>
  </div>
</div>
<script type="application/json" id="pele-meta">${metaPayload}</script>
<script>
(function(){
  var meta = JSON.parse(document.getElementById('pele-meta').textContent || '{}');
  var nodeMap = {};
  (meta.nodes || []).forEach(function(n){ nodeMap[n.id] = n; });
  var vp = document.getElementById('pele-viewport');
  var stage = document.getElementById('pele-stage');
  var zoomVal = document.getElementById('zoom-val');
  var inspId = document.getElementById('insp-id');
  var inspLabel = document.getElementById('insp-label');
  var toast = document.getElementById('pele-toast');
  var selectedId = null;
  var scale = 1, tx = 0, ty = 0;

  function applyTransform(){
    stage.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
    zoomVal.textContent = Math.round(scale * 100) + '%';
  }
  function fitToViewport(){
    var svg = stage.querySelector('svg');
    if(!svg) return;
    var vb = svg.viewBox && svg.viewBox.baseVal;
    var sw = (vb && vb.width ? vb.width : parseFloat(svg.getAttribute('width')) || 400) + 32;
    var sh = (vb && vb.height ? vb.height : parseFloat(svg.getAttribute('height')) || 300) + 32;
    var vw = vp.clientWidth || 640;
    var vh = vp.clientHeight || 420;
    scale = Math.max(0.25, Math.min(1.35, Math.min((vw - 16) / sw, (vh - 16) / sh)));
    tx = Math.round((vw - sw * scale) / 2);
    ty = Math.round((vh - sh * scale) / 2);
    applyTransform();
  }
  function showToast(msg){
    toast.textContent = msg;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(function(){ toast.textContent = ''; }, 2400);
  }
  function copyText(text, okMsg){
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(function(){ showToast(okMsg); }, function(){ fallbackCopy(text, okMsg); });
    } else { fallbackCopy(text, okMsg); }
  }
  function fallbackCopy(text, okMsg){
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); showToast(okMsg); } catch(e){ showToast('请手动复制'); }
    document.body.removeChild(ta);
  }

  if(meta.pivotNode){
    var pivEl = stage.querySelector('.pele-node[data-id="' + CSS.escape(meta.pivotNode) + '"]');
    if(pivEl) pivEl.classList.add('is-pivot');
  }

  stage.addEventListener('click', function(e){
    var g = e.target.closest ? e.target.closest('.pele-node') : null;
    if(!g) return;
    e.stopPropagation();
    var id = g.getAttribute('data-id');
    if(!id) return;
    stage.querySelectorAll('.pele-node.is-selected').forEach(function(el){ el.classList.remove('is-selected'); });
    g.classList.add('is-selected');
    selectedId = id;
    var info = nodeMap[id];
    var label = (info && info.label) || (g.textContent || '').trim() || id;
    inspId.textContent = id + (meta.pivotNode === id ? ' ★' : '');
    inspLabel.textContent = label.replace(/<br\\s*\\/?>/gi, ' ');
  });

  vp.addEventListener('wheel', function(e){
    e.preventDefault();
    var rect = vp.getBoundingClientRect();
    var mx = e.clientX - rect.left;
    var my = e.clientY - rect.top;
    var factor = e.deltaY < 0 ? 1.12 : 0.89;
    var next = Math.max(0.2, Math.min(4, scale * factor));
    tx = mx - (mx - tx) * (next / scale);
    ty = my - (my - ty) * (next / scale);
    scale = next;
    applyTransform();
  }, { passive: false });

  var dragging = false, sx = 0, sy = 0, stx = 0, sty = 0;
  vp.addEventListener('pointerdown', function(e){
    if(e.target.closest && (e.target.closest('.pele-zoom-hud') || e.target.closest('.pele-node'))) return;
    dragging = true; sx = e.clientX; sy = e.clientY; stx = tx; sty = ty;
    vp.classList.add('dragging');
    vp.setPointerCapture(e.pointerId);
  });
  vp.addEventListener('pointermove', function(e){
    if(!dragging) return;
    tx = stx + (e.clientX - sx);
    ty = sty + (e.clientY - sy);
    applyTransform();
  });
  vp.addEventListener('pointerup', function(){ dragging = false; vp.classList.remove('dragging'); });
  vp.addEventListener('pointercancel', function(){ dragging = false; vp.classList.remove('dragging'); });

  document.getElementById('btn-z-in').addEventListener('click', function(){ scale = Math.min(4, scale * 1.2); applyTransform(); });
  document.getElementById('btn-z-out').addEventListener('click', function(){ scale = Math.max(0.2, scale / 1.2); applyTransform(); });
  document.getElementById('btn-z-fit').addEventListener('click', fitToViewport);

  document.getElementById('btn-copy-mmd').addEventListener('click', function(){
    copyText(meta.mermaid || '', '已复制 Mermaid 源码');
  });
  document.getElementById('btn-copy-edit').addEventListener('click', function(){
    var target = selectedId || meta.pivotNode || (meta.nodes && meta.nodes[0] && meta.nodes[0].id) || 'Q0';
    var lbl = (nodeMap[target] && nodeMap[target].label) ? nodeMap[target].label.replace(/<br\\s*\\/?>/gi, ' ') : '';
    var targetFlag = meta.diagramId ? '--id ' + meta.diagramId : '--file graph.mmd';
    var cmd = '请编辑节点 ' + target + (lbl ? '（' + lbl + '）' : '') + '：moyu pele edit ' + targetFlag + ' --op update --node ' + target + ' --label "<新问题>"';
    copyText(cmd, '已复制节点 ' + target + ' 修改指令');
  });

  fitToViewport();
})();
</script>
</body>
</html>`;
}

function renderPngWithChrome({ svg, width, height, theme, outPath }) {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    return {
      ok: false,
      error: 'No headless Chrome or Chromium binary found for PNG rendering.',
      hint: 'Install Google Chrome or set CHROME_BIN, or use --format svg / --format orca-html.',
    };
  }
  const preset = PELE_THEME_PRESETS[theme] || PELE_THEME_PRESETS.paper;
  const bg = preset['--pele-bg'] || '#ffffff';
  const pad = 24;
  const rawW = Math.max(240, Math.ceil((width || 640) + pad * 2));
  const rawH = Math.max(180, Math.ceil((height || 400) + pad * 2));
  const maxRetinaLogical = 8192;
  const scaleFactor = rawW > maxRetinaLogical || rawH > maxRetinaLogical ? 1 : 2;
  const maxDim = scaleFactor === 2 ? maxRetinaLogical : 16384;
  const winW = Math.min(maxDim, rawW);
  const winH = Math.min(maxDim, rawH);
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'moyu-pele-png-'));
  const htmlFile = path.join(tmpDir, 'render.html');
  const absOut = path.resolve(expandHome(outPath));
  mkdirSync(path.dirname(absOut), { recursive: true });

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:${bg};display:flex;align-items:center;justify-content:center;width:${winW}px;height:${winH}px;overflow:hidden}
svg{display:block;max-width:none !important;height:auto !important}
</style></head><body>${svg}</body></html>`;

  try {
    writeFileSync(htmlFile, html, 'utf8');
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      `--force-device-scale-factor=${scaleFactor}`,
      `--window-size=${winW},${winH}`,
      `--screenshot=${absOut}`,
      `file://${htmlFile}`,
    ];
    const res = spawnSync(chromeBin, args, { encoding: 'utf8', timeout: 25_000 });
    if (res.status !== 0 || !existsSync(absOut)) {
      return {
        ok: false,
        error: `Headless Chrome PNG render failed (exit ${res.status}): ${(res.stderr || res.error?.message || '').trim().slice(0, 300)}`,
        hint: 'Try --format svg or --format orca-html for zero-browser rendering.',
      };
    }
    const buf = readFileSync(absOut);
    if (buf.byteLength < PNG_MAGIC.byteLength || !buf.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC)) {
      return {
        ok: false,
        error: 'Headless Chrome output is not a valid PNG file.',
      };
    }
    return { ok: true, out: absOut, bytes: buf.byteLength };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function renderDiagram(opts) {
  const format = String(opts.format || 'svg').trim().toLowerCase();
  if (!VALID_FORMATS.includes(format)) {
    return {
      ok: false,
      error: `Invalid --format "${format}". Expected one of: ${VALID_FORMATS.join(', ')}`,
    };
  }
  const theme = String(opts.theme || 'auto').trim().toLowerCase();
  if (!PRESETS.includes(theme)) {
    return {
      ok: false,
      error: `Invalid --theme "${theme}". Expected one of: ${PRESETS.join(', ')}`,
    };
  }
  if (!opts.out) {
    return { ok: false, error: '--out <path> is required for `moyu pele render`.' };
  }

  const store = readMergedDiagramStores(opts.dataDir, opts.env);
  let mermaid = '';
  let resolvedTitle = opts.title || '';
  let diagramId = null;

  const sourceModes = [Boolean(opts.file), Boolean(opts.id), Boolean(opts.mermaid)].filter(Boolean).length;
  if (sourceModes !== 1) {
    return {
      ok: false,
      error: 'Provide exactly one of --file <graph.mmd>, --id <diagram-id>, or --mermaid "<str>".',
    };
  }

  if (opts.file) {
    if (opts.file === '-') {
      mermaid = readFileSync(0, 'utf8');
    } else {
      const absFile = path.resolve(expandHome(opts.file, opts.env));
      if (!existsSync(absFile)) {
        return { ok: false, error: `Mermaid file not found: ${absFile}` };
      }
      mermaid = readFileSync(absFile, 'utf8');
      if (!resolvedTitle) resolvedTitle = path.basename(absFile, path.extname(absFile));
    }
  } else if (opts.id) {
    const found = store.diagrams.find((d) => d.id === opts.id);
    if (!found) {
      const searched = store.dirs.map((d) => path.join(d, 'diagrams.json')).join(', ');
      return { ok: false, error: `Diagram "${opts.id}" not found in: ${searched}.` };
    }
    mermaid = found.mermaid;
    diagramId = found.id;
    if (!resolvedTitle) resolvedTitle = found.title;
  } else {
    mermaid = String(opts.mermaid);
  }

  const renderTheme = format === 'png' && theme === 'auto' ? 'paper' : theme;
  const rendered = renderMermaidSvg(mermaid, {
    theme: renderTheme,
    padding: 16,
    withBackground: format === 'svg' && renderTheme !== 'auto',
  });
  if (!rendered.ok) {
    return { ok: false, error: rendered.error };
  }

  const absOut = path.resolve(expandHome(opts.out, opts.env));
  const trimmedMermaid = mermaid.trim();
  const finalTitle = (resolvedTitle && resolvedTitle.trim()) || inferTitle(trimmedMermaid, rendered.diagramType);
  let outBytes = 0;

  if (format === 'svg') {
    mkdirSync(path.dirname(absOut), { recursive: true });
    const payload = `<?xml version="1.0" encoding="UTF-8"?>\n${rendered.svg}\n`;
    writeFileSync(absOut, payload, 'utf8');
    outBytes = Buffer.byteLength(payload, 'utf8');
  } else if (format === 'orca-html') {
    const html = buildOrcaHtml({
      svg: rendered.svg,
      mermaid: trimmedMermaid,
      title: finalTitle,
      theme,
      pivotNode: rendered.pivotNode,
      nodes: rendered.nodes,
      diagramId,
    });
    const bytes = Buffer.byteLength(html, 'utf8');
    if (bytes >= ORCA_HTML_MAX_BYTES) {
      return {
        ok: false,
        error: `Generated orca-html exceeds 512 KB Orca inline visual limit (${bytes} bytes).`,
        hint: 'Use `moyu qgraph focus --depth 1` to narrow large graphs before rendering.',
      };
    }
    mkdirSync(path.dirname(absOut), { recursive: true });
    writeFileSync(absOut, html, 'utf8');
    outBytes = bytes;
  } else {
    // png
    const pngRes = renderPngWithChrome({
      svg: rendered.svg,
      width: rendered.width,
      height: rendered.height,
      theme: renderTheme,
      outPath: absOut,
    });
    if (!pngRes.ok) return pngRes;
    outBytes = pngRes.bytes;
  }

  const shouldSave = !opts.id && opts.save !== false && !opts.noSave;
  let savedEntry = null;
  if (shouldSave) {
    const crossMatch = !store.explicit
      ? store.diagrams.find(
          (d) =>
            String(d.title || '').trim() === finalTitle &&
            String(d.mermaid || '').trim() === trimmedMermaid
        ) || null
      : null;
    const { entry } = upsertDiagramInStore(store.primaryDir, {
      id: crossMatch?.id,
      createdAt: crossMatch?.createdAt,
      title: finalTitle,
      mermaid: trimmedMermaid,
      preset: theme,
      diagramType: rendered.diagramType,
      width: rendered.width,
      height: rendered.height,
      deduplicateByContent: true,
    });
    savedEntry = entry;
  }

  return {
    ok: true,
    format,
    out: absOut,
    bytes: outBytes,
    nodeCount: rendered.nodeCount,
    pivotNode: rendered.pivotNode,
    diagramType: rendered.diagramType,
    width: rendered.width,
    height: rendered.height,
    ...(savedEntry
      ? { saved: true, id: savedEntry.id, dataDir: store.primaryDir }
      : { ...(diagramId ? { id: diagramId } : {}), saved: false }),
  };
}

export function editDiagram(opts) {
  const op = String(opts.op || '').trim().toLowerCase();
  if (!VALID_EDIT_OPS.includes(op)) {
    return {
      ok: false,
      error: `Invalid --op "${op}". Expected one of: ${VALID_EDIT_OPS.join(', ')}`,
    };
  }
  const hasId = Boolean(opts.id);
  const hasFile = Boolean(opts.file);
  if (hasId === hasFile) {
    return { ok: false, error: 'Provide exactly one of --id <diagram-id> or --file <graph.mmd>.' };
  }

  const store = readMergedDiagramStores(opts.dataDir, opts.env);
  let source = '';
  let existingEntry = null;
  let absFile = null;

  if (hasId) {
    existingEntry = store.diagrams.find((d) => d.id === opts.id);
    if (!existingEntry) {
      const searched = store.dirs.map((d) => path.join(d, 'diagrams.json')).join(', ');
      return { ok: false, error: `Diagram "${opts.id}" not found in: ${searched}.` };
    }
    source = existingEntry.mermaid;
  } else {
    absFile = path.resolve(expandHome(opts.file, opts.env));
    if (!existsSync(absFile)) {
      return { ok: false, error: `Mermaid file not found: ${absFile}` };
    }
    source = readFileSync(absFile, 'utf8');
  }

  if (!isFlowchart(source)) {
    return {
      ok: false,
      error: 'Target diagram is not a Mermaid flowchart/graph; structured node edits require flowchart syntax.',
    };
  }

  let updated = source;
  let addedNodeId;
  const node = opts.node ? String(opts.node).trim() : '';

  if (op === 'update') {
    if (!node) return { ok: false, error: '--node <id> is required for --op update.' };
    if (opts.label === undefined || opts.label === null || String(opts.label).trim() === '') {
      return { ok: false, error: '--label "<text>" is required for --op update.' };
    }
    updated = updateNodeLabel(source, node, String(opts.label));
  } else if (op === 'add-up') {
    if (!node) return { ok: false, error: '--node <id> is required for --op add-up.' };
    if (!opts.label || !String(opts.label).trim()) {
      return { ok: false, error: '--label "<text>" is required for --op add-up.' };
    }
    addedNodeId = generateNextNodeId(source);
    updated = addUpstreamNode(source, node, String(opts.label), opts.edgeLabel || '', Boolean(opts.dashed));
  } else if (op === 'add-down') {
    if (!node) return { ok: false, error: '--node <id> is required for --op add-down.' };
    if (!opts.label || !String(opts.label).trim()) {
      return { ok: false, error: '--label "<text>" is required for --op add-down.' };
    }
    addedNodeId = generateNextNodeId(source);
    updated = addDownstreamNode(source, node, String(opts.label), opts.edgeLabel || '', Boolean(opts.dashed));
  } else if (op === 'delete') {
    if (!node) return { ok: false, error: '--node <id> is required for --op delete.' };
    updated = deleteNode(source, node);
  } else if (op === 'pivot') {
    const targetPivot = opts.clear || !node ? null : node;
    updated = setPivotNode(source, targetPivot);
  }

  const check = validateMermaid(updated);
  if (!check.ok) {
    return {
      ok: false,
      error: `Edited Mermaid failed obsidianmd/pele validation: ${check.error}`,
    };
  }

  let savedId = null;
  let savedDataDir = null;
  if (hasId) {
    const targetDir = store.sourceById.get(existingEntry.id) || store.primaryDir;
    const { entry } = upsertDiagramInStore(targetDir, {
      id: existingEntry.id,
      title: existingEntry.title,
      mermaid: updated,
      preset: existingEntry.preset,
      diagramType: check.diagramType,
      width: check.width,
      height: check.height,
      createdAt: existingEntry.createdAt,
    });
    savedId = entry.id;
    savedDataDir = targetDir;
  } else {
    const tmp = `${absFile}.${process.pid}.tmp`;
    writeFileSync(tmp, updated.endsWith('\n') ? updated : `${updated}\n`, 'utf8');
    renameSync(tmp, absFile);
  }

  const receipt = {
    ok: true,
    id: savedId,
    ...(savedDataDir ? { dataDir: savedDataDir } : {}),
    ...(absFile ? { file: absFile } : {}),
    op,
    mermaid: updated.trim(),
    pivotNode: getPivotNode(updated),
    nodeCount: parseFlowchartNodes(updated).length,
    ...(addedNodeId ? { addedNodeId } : {}),
  };
  return receipt;
}

export function getDiagram(opts = {}) {
  const store = readMergedDiagramStores(opts.dataDir, opts.env);
  const id = opts.id ? String(opts.id).trim() : '';
  const found = id ? store.diagrams.find((d) => d.id === id) : store.diagrams[0];
  if (!found) {
    return {
      ok: false,
      error: id ? `Diagram "${id}" not found.` : 'No saved diagrams yet.',
      dataDir: store.primaryDir,
      dataDirs: store.dirs,
    };
  }
  const foundDir = store.sourceById.get(found.id) || store.primaryDir;
  const pivot = getPivotNode(found.mermaid);
  return {
    ok: true,
    dataDir: foundDir,
    dataDirs: store.dirs,
    activeDataDirs: store.activeDataDirs,
    revision: getStoreRevision(foundDir),
    pivot,
    diagram: {
      ...found,
      sourceDir: foundDir,
      pivot,
    },
  };
}

export function listDiagrams(opts = {}) {
  const store = readMergedDiagramStores(opts.dataDir, opts.env);
  const maxAllowed = Math.max(MAX_HISTORY, store.diagrams.length);
  const rawLimit = Number.parseInt(String(opts.limit ?? 20), 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, maxAllowed) : 20;
  const items = store.diagrams.slice(0, limit).map((d) => ({
    id: d.id,
    title: d.title,
    diagramType: d.diagramType,
    preset: d.preset,
    width: d.width,
    height: d.height,
    pivot: getPivotNode(d.mermaid),
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    sourceDir: store.sourceById.get(d.id) || store.primaryDir,
  }));
  return {
    ok: true,
    dataDir: store.primaryDir,
    dataDirs: store.dirs,
    activeDataDirs: store.activeDataDirs,
    totalCount: store.diagrams.length,
    count: items.length,
    diagrams: items,
  };
}

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!tok.startsWith('--')) {
      positional.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    if (eq !== -1) {
      const k = tok.slice(2, eq);
      flags[k] = tok.slice(eq + 1);
      continue;
    }
    const k = tok.slice(2);
    if (['json', 'dashed', 'clear', 'help', 'save', 'no-save'].includes(k)) {
      flags[k] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[k] = next;
      i += 1;
    } else {
      flags[k] = true;
    }
  }
  return { flags, positional };
}

function printHelp() {
  console.log(`moyu pele — Headless obsidianmd/pele Mermaid renderer & flowchart editor

Usage:
  moyu pele render (--file <graph.mmd> | --id <id> | --mermaid "<str>") --format svg|png|orca-html [--theme auto|paper|obsidian|dark] [--title "..."] [--no-save] --out <path>
  moyu pele edit   (--id <id> | --file <graph.mmd>) --op update|add-up|add-down|delete|pivot [--node Q1] [--label "..."] [--edge-label "..."] [--dashed] [--json]
  moyu pele get    [--id <id>] [--json]
  moyu pele list   [--limit 20] [--json]

Options:
  --no-save          Do not auto-save rendered --file/--mermaid diagrams into the gallery store
  --data-dir <dir>   Override Pele diagram store directory (default merges ~/.cache/agy-pele + Antigravity plugin_data/agy-pele)`);
}

const PELE_RENDER_FIX = 'moyu pele render --file <graph.mmd> --format orca-html --out <out.html>';
const PELE_EDIT_FIX = 'moyu pele edit --file <graph.mmd> --op update --node Q1 --label "<text>"';

export function runPeleCli(argv) {
  const [sub, ...rest] = argv;
  if (!sub) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: 'Missing pele subcommand. Expected one of: render, edit, get, list.',
          fix: PELE_RENDER_FIX,
        },
        null,
        2
      )
    );
    return 1;
  }
  if (sub === '-h' || sub === '--help' || sub === 'help') {
    printHelp();
    return 0;
  }

  const { flags } = parseFlags(rest);
  if (flags.help) {
    printHelp();
    return 0;
  }

  let res;
  if (sub === 'render') {
    const noSave = Boolean(flags['no-save']) || flags.save === 'false' || flags.save === '0';
    res = renderDiagram({
      file: flags.file,
      id: flags.id,
      mermaid: flags.mermaid,
      format: flags.format,
      theme: flags.theme,
      title: flags.title,
      out: flags.out,
      save: !noSave,
      dataDir: flags['data-dir'],
    });
    if (!res.ok && !res.fix) res.fix = PELE_RENDER_FIX;
  } else if (sub === 'edit') {
    res = editDiagram({
      id: flags.id,
      file: flags.file,
      op: flags.op,
      node: flags.node,
      label: flags.label,
      edgeLabel: flags['edge-label'],
      dashed: Boolean(flags.dashed),
      clear: Boolean(flags.clear),
      dataDir: flags['data-dir'],
    });
    if (!res.ok && !res.fix) res.fix = PELE_EDIT_FIX;
  } else if (sub === 'get') {
    res = getDiagram({
      id: flags.id,
      dataDir: flags['data-dir'],
    });
    if (!res.ok && !res.fix) res.fix = 'moyu pele list --json';
  } else if (sub === 'list') {
    res = listDiagrams({
      limit: flags.limit,
      dataDir: flags['data-dir'],
    });
  } else {
    res = {
      ok: false,
      error: `Unknown pele subcommand: ${sub}. Expected: render, edit, get, list`,
      fix: PELE_RENDER_FIX,
    };
  }

  console.log(JSON.stringify(res, null, 2));
  return res.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runPeleCli(process.argv.slice(2)));
}

#!/usr/bin/env node
/**
 * Host-Adaptive Report Renderer (`moyu brief render`).
 *
 * Converts Markdown reports (plus optional question-graph vault `graph.mmd`,
 * `nodes.jsonl`, and `evidence.jsonl`) into self-contained, zero-network HTML
 * targeting either:
 *   - `orca-visual`: Orca inline chat visual (< 512 KB, Orca CSS vars with paired
 *     fallbacks, never redefining :root tokens, no 100vh, no outer side padding/border)
 *   - `standalone`: Full standalone HTML report for Orca Items, Slack, or browser
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderMermaidSvg } from '../../plugins/pele/dist/render.mjs';

const VALID_TARGETS = ['orca-visual', 'standalone'];
const ORCA_VISUAL_MAX_BYTES = 512 * 1024;

function expandHome(p) {
  if (!p) return '';
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '#';
  if (/^(?:https?:|mailto:|\/|#|\.\.?\/)/i.test(s)) return s;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
  return '#';
}

function readJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  const rows = [];
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object') rows.push(parsed);
    } catch {
      // skip malformed line
    }
  }
  return rows;
}

function renderInlineMarkdown(text) {
  // Protect inline code spans first
  const codeSlots = [];
  let s = String(text ?? '').replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Escape HTML before replacing Markdown inline syntax
  s = escapeHtml(s);

  // Links [label](url)
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\)/g, (_, label, url) => {
    const href = escapeHtml(sanitizeUrl(url.replace(/&amp;/g, '&')));
    const ext = /^https?:/i.test(href) ? ' target="_blank" rel="noopener noreferrer"' : '';
    return `<a href="${href}"${ext}>${label}</a>`;
  });

  // Bold, italic, strikethrough
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');

  // Restore inline code
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)] || '');
  return s;
}

function isTableSeparator(line) {
  return /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((c) => c.trim());
}

/**
 * Render Markdown to clean semantic HTML, automatically rendering fenced `mermaid`
 * blocks via obsidianmd/pele into inline SVG.
 */
export function markdownToHtml(markdown, { theme = 'auto' } = {}) {
  const lines = String(markdown ?? '').split(/\r?\n/);
  const out = [];
  const renderedMermaidBlocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code / mermaid block
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)\s*$/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = (fenceMatch[2] || '').toLowerCase();
      const buf = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) {
        buf.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeText = buf.join('\n');

      if (lang === 'mermaid') {
        const svgRes = renderMermaidSvg(codeText, { theme, padding: 16 });
        if (svgRes.ok) {
          renderedMermaidBlocks.push(codeText.trim());
          out.push(`<figure class="brief-mermaid-figure">${svgRes.svg}</figure>`);
          continue;
        }
      }
      const cls = lang ? ` class="lang-${escapeHtml(lang)}"` : '';
      out.push(`<pre class="brief-code"><code${cls}>${escapeHtml(codeText)}</code></pre>`);
      continue;
    }

    // Passthrough safe <details> / <summary> blocks if authored in report.md
    if (/^<details\b/i.test(trimmed)) {
      const detailLines = [];
      while (i < lines.length) {
        detailLines.push(lines[i]);
        if (/<\/details>/i.test(lines[i])) {
          i += 1;
          break;
        }
        i += 1;
      }
      const block = detailLines.join('\n');
      const sumMatch = block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
      const summaryText = sumMatch ? sumMatch[1].trim() : '展开详情';
      const innerRaw = block
        .replace(/^[\s\S]*?<summary[^>]*>[\s\S]*?<\/summary>/i, '')
        .replace(/<\/details>\s*$/i, '')
        .trim();
      out.push(
        `<details class="brief-details"><summary>${renderInlineMarkdown(summaryText)}</summary><div class="brief-details-body">${markdownToHtml(innerRaw, { theme }).html}</div></details>`,
      );
      continue;
    }

    // Headings
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const text = hMatch[2].replace(/\s+#+$/, '').trim();
      out.push(`<h${level}>${renderInlineMarkdown(text)}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      out.push('<hr />');
      i += 1;
      continue;
    }

    // Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map(
          (r) =>
            `<tr>${headers.map((_, idx) => `<td>${renderInlineMarkdown(r[idx] ?? '')}</td>`).join('')}</tr>`,
        )
        .join('')}</tbody>`;
      out.push(`<div class="brief-table-wrap"><table class="brief-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${qLines.map((l) => `<p>${renderInlineMarkdown(l)}</p>`).join('')}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, '').trim());
        i += 1;
      }
      out.push(`<ul>${items.map((it) => `<li>${renderInlineMarkdown(it)}</li>`).join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, '').trim());
        i += 1;
      }
      out.push(`<ol>${items.map((it) => `<li>${renderInlineMarkdown(it)}</li>`).join('')}</ol>`);
      continue;
    }

    // Paragraph
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4}\s+|```|~~~|>|[-*+]\s+|\d+[.)]\s+|---+|\*\*\*+|<details\b)/i.test(lines[i].trim()) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      pLines.push(lines[i].trim());
      i += 1;
    }
    if (pLines.length) {
      out.push(`<p>${renderInlineMarkdown(pLines.join(' '))}</p>`);
    } else {
      i += 1;
    }
  }

  return {
    html: out.join('\n'),
    renderedMermaidBlocks,
  };
}

function extractTitle(markdown, fallback) {
  for (const line of String(markdown ?? '').split(/\r?\n/)) {
    const m = line.trim().match(/^#\s+(.+)$/);
    if (m && m[1].trim()) return m[1].trim();
  }
  return fallback || 'Research Brief';
}

function trimText(text, maxChars) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function buildEvidenceDrawerHtml(evidenceRows, maxExcerptChars = 480) {
  if (!evidenceRows.length) return '';
  const cards = evidenceRows
    .map((ev, idx) => {
      const title = escapeHtml(ev.title || ev.canonical_url || ev.url || `参考来源 ${idx + 1}`);
      const url = escapeHtml(sanitizeUrl(ev.canonical_url || ev.url || ''));
      const sources = Array.isArray(ev.sources) ? ev.sources : [];
      const sourceBadges = sources.map((s) => `<span class="ev-badge">${escapeHtml(s)}</span>`).join('');
      const reuseBadge = ev.reused_from_vault
        ? `<span class="ev-badge ev-badge-reuse">复用自 ${escapeHtml(ev.reused_from_vault)}</span>`
        : '';
      const rawText = trimText(ev.raw_text || ev.snippet || '', maxExcerptChars);
      const published = ev.published ? `<span class="ev-date">${escapeHtml(ev.published)}</span>` : '';
      const searchBlob = escapeHtml(`${ev.title || ''} ${ev.canonical_url || ''} ${sources.join(' ')} ${rawText.slice(0, 160)}`.toLowerCase());
      const qAttr = escapeHtml((ev.question_ids || []).join(','));
      const evAttr = escapeHtml(ev.evidence_id || '');
      return `<details class="ev-item" data-search="${searchBlob}" data-qids="${qAttr}" data-ev="${evAttr}">
  <summary class="ev-summary">
    <span class="ev-title">${title}</span>
    <span class="ev-meta">${sourceBadges}${reuseBadge}${published}</span>
  </summary>
  <div class="ev-body">
    ${url && url !== '#' ? `<div class="ev-link-row"><a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a></div>` : ''}
    ${rawText ? `<p class="ev-excerpt">${escapeHtml(rawText)}</p>` : ''}
  </div>
</details>`;
    })
    .join('\n');

  return `<section class="brief-evidence" id="brief-evidence" aria-label="来源证据抽屉">
  <div class="ev-header">
    <div class="ev-heading-group">
      <h2 class="ev-heading">原始证据与来源抽屉</h2>
      <span class="ev-count" id="ev-count">${evidenceRows.length} 条一手来源</span>
    </div>
    <input type="search" id="ev-filter" class="ev-filter" placeholder="筛选来源、标题或关键词…" aria-label="筛选来源" />
  </div>
  <div class="ev-list" id="ev-list">
${cards}
  </div>
</section>`;
}

function buildGraphSectionHtml({ svg, nodesSummary, pivotNode }) {
  if (!svg) return '';
  const stats = nodesSummary
    ? `<span class="brief-pill">${nodesSummary.total} 个问题</span><span class="brief-pill">${nodesSummary.verified} 已验证</span>${nodesSummary.fringe ? `<span class="brief-pill">${nodesSummary.fringe} 边缘待探</span>` : ''}`
    : '';
  const pivotPill = pivotNode
    ? `<span class="brief-pill brief-pill-accent">★ 当前焦点</span>`
    : '';
  return `<section class="brief-graph-panel" aria-label="问题图谱">
  <div class="brief-graph-bar">
    <span class="brief-graph-title">问题演化图谱</span>
    <div class="brief-graph-pills">${stats}${pivotPill}</div>
  </div>
  <div class="brief-graph-canvas">${svg}</div>
</section>`;
}

function assembleBriefHtml({
  target,
  title,
  bodyHtml,
  graphSectionHtml,
  evidenceHtml,
  evidenceCount,
}) {
  const safeTitle = escapeHtml(title);
  const isOrca = target === 'orca-visual';

  const sharedCss = `
*{box-sizing:border-box}
.brief-article h1{font-size:1.45em;line-height:1.3;margin:0 0 12px;font-weight:700}
.brief-article h2{font-size:1.18em;line-height:1.35;margin:22px 0 10px;padding-bottom:6px;border-bottom:1px solid var(--border,#e2e8f0);font-weight:650}
.brief-article h3{font-size:1.04em;margin:16px 0 8px;font-weight:600}
.brief-article h4{font-size:.96em;margin:12px 0 6px;font-weight:600}
.brief-article p{margin:0 0 12px}
.brief-article ul,.brief-article ol{margin:0 0 12px;padding-left:22px}
.brief-article li{margin:4px 0}
.brief-article a{color:var(--primary,#2563eb);text-decoration:underline;text-underline-offset:2px}
.brief-article blockquote{margin:12px 0;padding:8px 14px;border-left:3px solid var(--primary,#2563eb);background:var(--muted,#f8fafc);border-radius:0 var(--radius,6px) var(--radius,6px) 0;color:var(--muted-foreground,#475569)}
.brief-article blockquote p:last-child{margin-bottom:0}
.brief-article code{font-family:var(--font-mono,ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace);font-size:.88em;padding:1px 5px;border-radius:4px;background:var(--muted,#f1f5f9)}
.brief-code{margin:12px 0;padding:12px 14px;overflow-x:auto;border-radius:var(--radius,8px);background:var(--muted,#f1f5f9);border:1px solid var(--border,#e2e8f0)}
.brief-code code{background:transparent;padding:0;font-size:.86em}
.brief-table-wrap{margin:14px 0;overflow-x:auto;border:1px solid var(--border,#e2e8f0);border-radius:var(--radius,8px)}
.brief-table{width:100%;border-collapse:collapse;font-size:.93em}
.brief-table th,.brief-table td{padding:9px 12px;text-align:left;border-bottom:1px solid var(--border,#e2e8f0);vertical-align:top}
.brief-table th{background:var(--muted,#f8fafc);font-weight:600;color:var(--foreground,#171717)}
.brief-table tr:last-child td{border-bottom:none}
.brief-details{margin:10px 0;padding:10px 14px;border:1px solid var(--border,#e2e8f0);border-radius:var(--radius,8px);background:var(--card,#ffffff)}
.brief-details summary{cursor:pointer;font-weight:600}
.brief-details-body{margin-top:8px}
.brief-mermaid-figure,.brief-graph-canvas{margin:12px 0;padding:16px;overflow-x:auto;border:1px solid var(--border,#e2e8f0);border-radius:var(--radius,8px);background:var(--card,#ffffff);--pele-bg:var(--card,#ffffff);--pele-fg:var(--foreground,#171717);--pele-muted:var(--muted-foreground,#64748b);--pele-line:var(--muted-foreground,#475569);--pele-surface:var(--muted,#f4f4f5);--pele-surface-alt:var(--accent,#e4e4e7);--pele-border:var(--border,#cbd5e1);--pele-accent:var(--primary,#2563eb);--pele-radius:var(--radius,6px)}
.brief-mermaid-figure svg,.brief-graph-canvas svg{display:block;margin:0 auto;max-width:100%;height:auto}
.brief-graph-panel{margin:0 0 18px;padding:16px;border:1px solid var(--border,#e2e8f0);border-radius:var(--radius,8px);background:var(--card,#f8fafc)}
.brief-graph-panel .brief-graph-canvas{margin:10px 0 0;border:none;padding:8px 0 0;background:transparent}
.brief-graph-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}
.brief-graph-title{font-weight:650;font-size:.95em}
.brief-graph-pills{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.brief-pill{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11px;background:var(--muted,#f1f5f9);color:var(--muted-foreground,#475569);border:1px solid var(--border,#e2e8f0)}
.brief-pill-accent{background:color-mix(in srgb,var(--primary,#2563eb) 14%,transparent);color:var(--primary,#2563eb);border-color:color-mix(in srgb,var(--primary,#2563eb) 35%,transparent)}
.brief-evidence{margin-top:22px;padding:16px;border:1px solid var(--border,#e2e8f0);border-radius:var(--radius,8px);background:var(--card,#f8fafc)}
.ev-header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:12px}
.ev-heading-group{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ev-heading{margin:0;font-size:1.05em;font-weight:650}
.ev-count{font-size:12px;color:var(--muted-foreground,#64748b)}
.ev-filter{padding:5px 10px;font-size:12px;border-radius:var(--radius,6px);border:1px solid var(--border,#cbd5e1);background:var(--background,#ffffff);color:var(--foreground,#171717);min-width:200px;font-family:inherit}
.ev-list{display:flex;flex-direction:column;gap:8px}
.ev-item{border:1px solid var(--border,#e2e8f0);border-radius:var(--radius,6px);background:var(--background,#ffffff);padding:8px 12px}
.ev-item.is-hidden{display:none}
.ev-summary{display:flex;align-items:center;justify-content:space-between;gap:8px;cursor:pointer;list-style:none;flex-wrap:wrap}
.ev-summary::-webkit-details-marker{display:none}
.ev-title{font-weight:600;font-size:.93em}
.ev-meta{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.ev-badge{font-size:11px;padding:1px 6px;border-radius:999px;background:var(--muted,#f1f5f9);color:var(--muted-foreground,#475569);border:1px solid var(--border,#e2e8f0)}
.ev-badge-reuse{color:var(--primary,#2563eb);border-color:color-mix(in srgb,var(--primary,#2563eb) 35%,transparent)}
.ev-date{font-size:11px;color:var(--muted-foreground,#64748b)}
.ev-body{margin-top:8px;padding-top:8px;border-top:1px solid var(--border,#e2e8f0);font-size:.9em}
.ev-link-row{margin-bottom:6px;word-break:break-all}
.ev-excerpt{margin:0;color:var(--muted-foreground,#475569);line-height:1.55}
`;

  const hostCss = isOrca
    ? `
html,body{margin:0;padding:0;background:var(--background,#ffffff);color:var(--foreground,#171717);font-family:var(--font-sans,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Noto Sans CJK SC",sans-serif);font-size:14px;line-height:1.65;-webkit-font-smoothing:antialiased}
.brief-root{width:100%}
`
    : `
:root{color-scheme:light dark;--bg:#ffffff;--fg:#171717;--card-bg:#f8fafc;--muted-bg:#f1f5f9;--muted-fg:#475569;--bd:#e2e8f0;--accent-c:#2563eb;--accent-fg:#ffffff;--rad:8px}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--bg:#0f1117;--fg:#e5e7eb;--card-bg:#161b26;--muted-bg:#1e2534;--muted-fg:#94a3b8;--bd:#2c3548;--accent-c:#60a5fa;--accent-fg:#0f1117}}
:root[data-theme="dark"]{--bg:#0f1117;--fg:#e5e7eb;--card-bg:#161b26;--muted-bg:#1e2534;--muted-fg:#94a3b8;--bd:#2c3548;--accent-c:#60a5fa;--accent-fg:#0f1117}
html,body{margin:0;padding:0;background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Noto Sans CJK SC",sans-serif;font-size:15px;line-height:1.7;-webkit-font-smoothing:antialiased;--background:var(--bg);--foreground:var(--fg);--card:var(--card-bg);--muted:var(--muted-bg);--muted-foreground:var(--muted-fg);--border:var(--bd);--primary:var(--accent-c);--primary-foreground:var(--accent-fg);--radius:var(--rad)}
.brief-root{max-width:960px;margin:0 auto;padding:28px 24px 56px}
.brief-standalone-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px;padding-bottom:12px;border-bottom:1px solid var(--border)}
.brief-standalone-tag{font-size:12px;color:var(--muted-foreground)}
.brief-theme-btn{appearance:none;border:1px solid var(--border);background:var(--card);color:var(--foreground);border-radius:var(--radius);padding:5px 11px;font-size:12px;cursor:pointer;font-family:inherit}
@media print{.brief-standalone-bar,.ev-filter{display:none !important}.brief-root{max-width:none;padding:0}}
`;

  const standaloneBar = isOrca
    ? ''
    : `<div class="brief-standalone-bar">
  <span class="brief-standalone-tag">离线交互简报${evidenceCount ? ` · 附 ${evidenceCount} 条原始来源` : ''}</span>
  <button type="button" class="brief-theme-btn" id="btn-toggle-theme">切换深浅色</button>
</div>`;

  const inlineScript = `<script>
(function(){
  var filter = document.getElementById('ev-filter');
  var list = document.getElementById('ev-list');
  var countEl = document.getElementById('ev-count');
  if(filter && list){
    var items = Array.prototype.slice.call(list.querySelectorAll('.ev-item'));
    filter.addEventListener('input', function(){
      var q = (filter.value || '').trim().toLowerCase();
      var shown = 0;
      items.forEach(function(el){
        var hay = el.getAttribute('data-search') || '';
        var match = !q || hay.indexOf(q) !== -1;
        el.classList.toggle('is-hidden', !match);
        if(match) shown += 1;
      });
      if(countEl) countEl.textContent = shown + ' / ' + items.length + ' 条来源';
    });
  }
  var themeBtn = document.getElementById('btn-toggle-theme');
  if(themeBtn){
    themeBtn.addEventListener('click', function(){
      var root = document.documentElement;
      var cur = root.getAttribute('data-theme');
      if(!cur){
        var dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        root.setAttribute('data-theme', dark ? 'light' : 'dark');
      } else {
        root.setAttribute('data-theme', cur === 'dark' ? 'light' : 'dark');
      }
    });
  }
})();
</script>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeTitle}</title>
<style>${hostCss}${sharedCss}</style>
</head>
<body>
<div class="brief-root">
${standaloneBar}
${graphSectionHtml}
<article class="brief-article">
${bodyHtml}
</article>
${evidenceHtml}
</div>
${inlineScript}
</body>
</html>`;
}

export function renderBrief(opts) {
  const target = String(opts.target || 'standalone').trim().toLowerCase();
  if (!VALID_TARGETS.includes(target)) {
    return {
      ok: false,
      error: `Invalid --target "${target}". Expected one of: ${VALID_TARGETS.join(', ')}`,
    };
  }
  if (!opts.input) {
    return { ok: false, error: '--input <report.md> is required.' };
  }
  if (!opts.out) {
    return { ok: false, error: '--out <path> is required.' };
  }

  const absInput = path.resolve(expandHome(opts.input));
  if (!existsSync(absInput)) {
    return { ok: false, error: `Input report not found: ${absInput}` };
  }
  const markdown = readFileSync(absInput, 'utf8');
  const title = (opts.title && String(opts.title).trim()) || extractTitle(markdown, path.basename(absInput, path.extname(absInput)));

  const { html: bodyHtml, renderedMermaidBlocks } = markdownToHtml(markdown, { theme: 'auto' });

  let storeDir = null;
  let graphSectionHtml = '';
  let hasGraphSvg = renderedMermaidBlocks.length > 0;
  let evidenceRows = [];

  if (opts.store) {
    storeDir = path.resolve(expandHome(opts.store));
    const graphPath = path.join(storeDir, 'graph.mmd');
    const nodesPath = path.join(storeDir, 'nodes.jsonl');
    const evPath = path.join(storeDir, 'evidence.jsonl');

    const activeNodes = readJsonl(nodesPath).filter((r) => r && !r.removed);
    const nodesSummary = activeNodes.length
      ? {
          total: activeNodes.length,
          verified: activeNodes.filter((r) => r.status === 'verified').length,
          fringe: activeNodes.filter((r) => r.role === 'fringe').length,
        }
      : null;

    if (existsSync(graphPath)) {
      const mmd = readFileSync(graphPath, 'utf8').trim();
      const alreadyEmbedded = renderedMermaidBlocks.some((b) => b === mmd);
      if (mmd && !alreadyEmbedded) {
        const svgRes = renderMermaidSvg(mmd, { theme: 'auto', padding: 16 });
        if (svgRes.ok) {
          hasGraphSvg = true;
          graphSectionHtml = buildGraphSectionHtml({
            svg: svgRes.svg,
            nodesSummary,
            pivotNode: svgRes.pivotNode,
          });
        }
      }
    }

    evidenceRows = readJsonl(evPath);
  }

  let html = '';
  for (const excerptCap of [480, 240, 120, 0]) {
    const evidenceHtml = buildEvidenceDrawerHtml(evidenceRows, excerptCap);
    html = assembleBriefHtml({
      target,
      title,
      bodyHtml,
      graphSectionHtml,
      evidenceHtml,
      evidenceCount: evidenceRows.length,
    });
    if (target !== 'orca-visual' || Buffer.byteLength(html, 'utf8') < ORCA_VISUAL_MAX_BYTES) {
      break;
    }
  }

  const bytes = Buffer.byteLength(html, 'utf8');
  if (target === 'orca-visual' && bytes >= ORCA_VISUAL_MAX_BYTES) {
    return {
      ok: false,
      error: `Rendered orca-visual HTML exceeds 512 KB limit (${bytes} bytes).`,
      hint: 'Use --target standalone for very large reports, or narrow the embedded graph.',
    };
  }

  const absOut = path.resolve(expandHome(opts.out));
  mkdirSync(path.dirname(absOut), { recursive: true });
  writeFileSync(absOut, html, 'utf8');

  return {
    ok: true,
    target,
    input: absInput,
    store: storeDir,
    out: absOut,
    bytes,
    hasGraphSvg,
    evidenceCount: evidenceRows.length,
    title,
  };
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('--')) continue;
    const eq = tok.indexOf('=');
    if (eq !== -1) {
      flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      continue;
    }
    const k = tok.slice(2);
    if (['help', 'json'].includes(k)) {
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
  return flags;
}

function printHelp() {
  console.log(`moyu brief — Host-adaptive Markdown report renderer

Usage:
  moyu brief render --input <report.md> [--store <vault-dir>] --target orca-visual|standalone --out <path> [--title "..."]`);
}

const BRIEF_RENDER_FIX = 'moyu brief render --input <report.md> --target orca-visual --out <brief.html>';

export function runBriefCli(argv) {
  const [sub, ...rest] = argv;
  if (!sub) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: 'Missing brief subcommand. Expected: render.',
          fix: BRIEF_RENDER_FIX,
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
  const flags = parseFlags(rest);
  if (flags.help) {
    printHelp();
    return 0;
  }
  if (sub !== 'render') {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: `Unknown brief subcommand: ${sub}. Expected: render`,
          fix: BRIEF_RENDER_FIX,
        },
        null,
        2
      )
    );
    return 1;
  }

  const res = renderBrief({
    input: flags.input,
    store: flags.store,
    target: flags.target,
    out: flags.out,
    title: flags.title,
  });
  if (!res.ok && !res.fix) {
    res.fix = BRIEF_RENDER_FIX;
  }
  console.log(JSON.stringify(res, null, 2));
  return res.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runBriefCli(process.argv.slice(2)));
}

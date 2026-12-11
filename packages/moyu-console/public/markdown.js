/**
 * Zero-dependency, XSS-safe Editorial Markdown renderer for moyu-console.
 * Handles headings, GFM tables (horizontally scrollable), blockquotes,
 * fenced code blocks, nested/ordered/unordered lists, horizontal rules,
 * inline code, bold, italic, strikethrough, and clickable links.
 */

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeUrl(url) {
  const decoded = String(url || "")
    .replace(/&amp;/g, "&")
    .replace(/[\u0000-\u001f\u007f]+/g, "")
    .trim();
  if (/^(https?:\/\/|mailto:|\/|#)/i.test(decoded)) return decoded;
  return null;
}

function formatCompactUrlLabel(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./i, "");
    const pathPart = `${u.pathname || ""}${u.search || ""}`.replace(/\/+$/, "");
    if (!pathPart || pathPart === "/") return host;
    const combined = `${host}${pathPart}`;
    if (combined.length <= 42) return combined;
    return `${combined.slice(0, 39)}…`;
  } catch {
    return rawUrl.length > 42 ? `${rawUrl.slice(0, 39)}…` : rawUrl;
  }
}

function renderInline(raw, options = {}) {
  const compactLinks = Boolean(options.compactLinks);
  const linkClassAttr = options.linkClass ? ` class="${escapeHtml(options.linkClass)}"` : "";
  let text = escapeHtml(raw);

  // Stash inline code spans first so formatting inside backticks is untouched
  const codeSpans = [];
  text = text.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Stash rendered anchor tags so bare URL auto-linking & emphasis never mangle URLs
  const linkSpans = [];
  const stashLink = (html) => {
    const idx = linkSpans.length;
    linkSpans.push(html);
    return `\u0000LINK${idx}\u0000`;
  };

  // Markdown links: [label](url) — supports balanced parens in URLs (e.g. Wikipedia links)
  text = text.replace(
    /\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)(?:\s+&quot;[^&]*&quot;)?\)/g,
    (_m, label, url) => {
    const safeUrl = sanitizeUrl(url);
    if (!safeUrl) {
      return label;
    }
    const isExternal = /^https?:\/\//i.test(safeUrl);
    const attrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : "";
    let displayLabel = label;
    let titleAttr = "";
    if (compactLinks && /^https?:\/\//i.test(label) && label.length > 42) {
      displayLabel = escapeHtml(formatCompactUrlLabel(label.replace(/&amp;/g, "&")));
      titleAttr = ` title="${escapeHtml(safeUrl)}"`;
    }
    return stashLink(`<a href="${escapeHtml(safeUrl)}"${linkClassAttr}${attrs}${titleAttr}>${displayLabel}</a>`);
  });

  // Auto-link bare URLs not already inside an anchor tag
  text = text.replace(/(^|[\s(（])((?:https?:\/\/)[^\s<)）]+)/g, (_m, pre, url) => {
    const cleanUrl = url.replace(/[.,;:!?。，；：！？]+$/, "");
    const trailing = url.slice(cleanUrl.length);
    const safeUrl = sanitizeUrl(cleanUrl);
    if (!safeUrl) return `${pre}${url}`;
    const displayLabel = compactLinks ? escapeHtml(formatCompactUrlLabel(safeUrl)) : escapeHtml(safeUrl);
    const titleAttr = compactLinks ? ` title="${escapeHtml(safeUrl)}"` : "";
    return `${pre}${stashLink(`<a href="${escapeHtml(safeUrl)}"${linkClassAttr} target="_blank" rel="noopener noreferrer"${titleAttr}>${displayLabel}</a>`)}${trailing}`;
  });

  // Bold + Italic, Bold, Italic, Strikethrough
  text = text.replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>");
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  text = text.replace(/(^|[\s(（[【「『"'])_([^_\n]+?)_(?=$|[\s.,;:!?。，；：！？)）\]】」』"'])/g, "$1<em>$2</em>");
  text = text.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");

  // Restore stashed links and inline code spans
  text = text.replace(/\u0000LINK(\d+)\u0000/g, (_m, idx) => linkSpans[Number(idx)] || "");
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeSpans[Number(idx)] || "");
  return text;
}

export function renderInlineMarkdown(source) {
  const cleaned = String(source ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\s*\n+\s*/g, " ")
    .trim();
  if (!cleaned) return "";
  return renderInline(cleaned, { compactLinks: true, linkClass: "ev-link" });
}

function isTableSeparator(line) {
  return /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
    } else if (trimmed[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(sepLine) {
  return splitTableRow(sepLine).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

export function renderMarkdown(source) {
  const raw = String(source ?? "").replace(/\r\n/g, "\n");
  if (!raw.trim()) {
    return '<div class="md-empty">暂无报告内容。可先在图谱中检索节点或通过 CLI 生成报告。</div>';
  }

  const lines = raw.split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = trimmed.match(/^```([A-Za-z0-9_-]*)/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || "";
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      if (lang.toLowerCase() === "mermaid") {
        const lineCount = codeLines.filter((l) => l.trim()).length;
        out.push(
          `<details class="md-mermaid-folded"><summary><span class="md-mermaid-badge">Mermaid</span><span>问题图谱已在左侧画布渲染（${lineCount} 行源码）</span></summary><pre class="md-pre" data-lang="mermaid"><code>${escapeHtml(codeLines.join("\n"))}</code></pre></details>`,
        );
      } else {
        const langAttr = lang ? ` data-lang="${escapeHtml(lang)}"` : "";
        out.push(`<pre class="md-pre"${langAttr}><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      }
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed)) {
      out.push("<hr />");
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      out.push(`<h${level}>${renderInline(headingMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      const aligns = parseTableAlignments(lines[i + 1]);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thHtml = headers
        .map((h, idx) => `<th style="text-align:${aligns[idx] || "left"}">${renderInline(h)}</th>`)
        .join("");
      const tbHtml = bodyRows
        .map((row) => {
          const tds = headers
            .map((_h, idx) => `<td style="text-align:${aligns[idx] || "left"}">${renderInline(row[idx] ?? "")}</td>`)
            .join("");
          return `<tr>${tds}</tr>`;
        })
        .join("");
      out.push(
        `<div class="md-table-wrap"><table class="md-table"><thead><tr>${thHtml}</tr></thead><tbody>${tbHtml}</tbody></table></div>`,
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      out.push(`<blockquote>${renderMarkdown(quoteLines.join("\n"))}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        let itemText = lines[i].replace(/^\s*[-*+]\s+/, "");
        i += 1;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*[-*+]\s+/.test(lines[i])) {
          itemText += ` ${lines[i].trim()}`;
          i += 1;
        }
        items.push(`<li>${renderInline(itemText)}</li>`);
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        let itemText = lines[i].replace(/^\s*\d+[.)]\s+/, "");
        i += 1;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i])) {
          itemText += ` ${lines[i].trim()}`;
          i += 1;
        }
        items.push(`<li>${renderInline(itemText)}</li>`);
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith("#") &&
      !lines[i].trim().startsWith("```") &&
      !lines[i].trim().startsWith(">") &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    if (paraLines.length > 0) {
      out.push(`<p>${renderInline(paraLines.join(" "))}</p>`);
    } else {
      i += 1;
    }
  }

  return out.join("\n");
}

const EVIDENCE_BOILERPLATE_HEAD_RE = /^(?:#{1,6}\s*)?(?:abstract|summary|readme\.md)\s*:?\s*$/i;
const EVIDENCE_ELLIPSIS_LINE_RE = /^(?:\.{3,}|…+|⋯+)$/;

function precleanEvidenceText(rawText, { nested = false } = {}) {
  let text = String(rawText ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");

  // Strip benign scraped CDN <img> tags (only https:// src and no on*= handlers) & markdown badge images
  text = text.replace(/<img\b[^>]*>/gi, (tag) => {
    if (/\bon[a-z]+\s*=/i.test(tag)) return tag;
    if (!/\bsrc\s*=\s*["']https?:\/\//i.test(tag)) return tag;
    return "";
  });
  text = text.replace(/\[!\[[^\]]*\]\(https?:\/\/[^)\s]+\)\]\(https?:\/\/[^)\s]+\)/g, "");
  text = text.replace(/!\[[^\]]*\]\(https?:\/\/[^)\s]+\)/g, "");

  text = text.replace(/\n{3,}/g, "\n\n").trim();

  if (!text) return "";

  if (!nested) {
    const lines = text.split("\n");
    let start = 0;
    while (start < lines.length) {
      const cur = lines[start].trim();
      if (!cur) {
        start += 1;
        continue;
      }
      if (EVIDENCE_BOILERPLATE_HEAD_RE.test(cur)) {
        const hasMore = lines.slice(start + 1).some((l) => l.trim().length > 0);
        if (hasMore) {
          start += 1;
          continue;
        }
      }
      break;
    }
    text = lines.slice(start).join("\n").trim();
  }

  return text;
}

export function renderEvidenceMarkdown(rawText, options = {}) {
  const nested = Boolean(options.nested);
  const cleaned = precleanEvidenceText(rawText, { nested });
  if (!cleaned) return "";

  const inlineOpts = { compactLinks: true, linkClass: "ev-link" };
  const lines = cleaned.split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Standalone scraped excerpt ellipsis separator ("...", "…")
    if (EVIDENCE_ELLIPSIS_LINE_RE.test(trimmed)) {
      const hasRemaining = lines.slice(i + 1).some((l) => {
        const t = l.trim();
        return t && !EVIDENCE_ELLIPSIS_LINE_RE.test(t);
      });
      const prevIsEllipsis = out.length > 0 && out[out.length - 1].includes('class="ev-ellipsis"');
      if (out.length > 0 && hasRemaining && !prevIsEllipsis) {
        out.push('<div class="ev-ellipsis" aria-hidden="true"><span>•••</span></div>');
      }
      i += 1;
      continue;
    }

    // Fenced code block (skip stray orphan closing fence from mid-document scrapes)
    const fenceMatch = trimmed.match(/^```([A-Za-z0-9_-]*)/);
    if (fenceMatch) {
      let closingIdx = -1;
      for (let k = i + 1; k < lines.length; k += 1) {
        if (lines[k].trim().startsWith("```")) {
          closingIdx = k;
          break;
        }
      }
      if (closingIdx === -1) {
        i += 1;
        continue;
      }
      const lang = fenceMatch[1] || "";
      const codeLines = lines.slice(i + 1, closingIdx);
      i = closingIdx + 1;
      const langAttr = lang ? ` data-lang="${escapeHtml(lang)}"` : "";
      out.push(`<pre class="ev-pre"${langAttr}><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed)) {
      out.push('<hr class="ev-hr" />');
      i += 1;
      continue;
    }

    // Compact inline subheading (NEVER giant <h1> inside an evidence card)
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length, 3);
      out.push(`<div class="ev-h ev-h-${level}">${renderInline(headingMatch[2], inlineOpts)}</div>`);
      i += 1;
      continue;
    }

    // Compact GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      const aligns = parseTableAlignments(lines[i + 1]);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thHtml = headers
        .map((h, idx) => `<th style="text-align:${aligns[idx] || "left"}">${renderInline(h, inlineOpts)}</th>`)
        .join("");
      const tbHtml = bodyRows
        .map((row) => {
          const tds = headers
            .map(
              (_h, idx) =>
                `<td style="text-align:${aligns[idx] || "left"}">${renderInline(row[idx] ?? "", inlineOpts)}</td>`,
            )
            .join("");
          return `<tr>${tds}</tr>`;
        })
        .join("");
      out.push(
        `<div class="ev-table-wrap"><table class="ev-table"><thead><tr>${thHtml}</tr></thead><tbody>${tbHtml}</tbody></table></div>`,
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      out.push(`<blockquote class="ev-quote">${renderEvidenceMarkdown(quoteLines.join("\n"), { nested: true })}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        let itemText = lines[i].replace(/^\s*[-*+]\s+/, "");
        i += 1;
        while (
          i < lines.length &&
          /^\s{2,}\S/.test(lines[i]) &&
          !/^\s*[-*+]\s+/.test(lines[i]) &&
          !/^\s*\d+[.)]\s+/.test(lines[i])
        ) {
          itemText += ` ${lines[i].trim()}`;
          i += 1;
        }
        items.push(`<li>${renderInline(itemText, inlineOpts)}</li>`);
      }
      out.push(`<ul class="ev-list">${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        let itemText = lines[i].replace(/^\s*\d+[.)]\s+/, "");
        i += 1;
        while (
          i < lines.length &&
          /^\s{2,}\S/.test(lines[i]) &&
          !/^\s*\d+[.)]\s+/.test(lines[i]) &&
          !/^\s*[-*+]\s+/.test(lines[i])
        ) {
          itemText += ` ${lines[i].trim()}`;
          i += 1;
        }
        items.push(`<li>${renderInline(itemText, inlineOpts)}</li>`);
      }
      out.push(`<ol class="ev-list">${items.join("")}</ol>`);
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !EVIDENCE_ELLIPSIS_LINE_RE.test(lines[i].trim()) &&
      !lines[i].trim().startsWith("#") &&
      !lines[i].trim().startsWith("```") &&
      !lines[i].trim().startsWith(">") &&
      !/^(?:---+|___+|\*\*\*+)$/.test(lines[i].trim()) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    if (paraLines.length > 0) {
      out.push(`<p>${renderInline(paraLines.join(" "), inlineOpts)}</p>`);
    } else {
      i += 1;
    }
  }

  return out.join("\n");
}

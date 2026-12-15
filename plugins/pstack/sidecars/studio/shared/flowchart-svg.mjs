/**
 * @fileoverview Studio-grade Mermaid-standard Adaptive SVG Flowchart Engine & Exporter.
 *
 * Key geometric guarantees:
 * - Scales all typography, padding, line heights, node widths, badge pills, and
 *   decision diamonds proportionally from `fontSize` (12..22, default 14px)
 * - Greedy pixel-width multi-line wrapping for both titles and subtitles so
 *   CJK & English text never overflows rectangles, diamonds, or pills at any size
 * - Mathematically exact chord sizing for softly rounded decision diamonds
 * - Renders `<svg>` at intrinsic pixel dimensions (`width` × `height`) so
 *   `14px` in SVG equals true `14px` on screen at `zoom = 1.0`
 */

const FC_MIN_FONT_SIZE = 12;
const FC_MAX_FONT_SIZE = 22;
const FC_DEFAULT_FONT_SIZE = 14;

function fcClampFontSize(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return FC_DEFAULT_FONT_SIZE;
  return Math.max(FC_MIN_FONT_SIZE, Math.min(FC_MAX_FONT_SIZE, Math.round(n)));
}

function fcMeasureMetrics(rawFontSize) {
  const fontSize = fcClampFontSize(rawFontSize);
  const scale = fontSize / 14;
  const titleFont = +(15 * scale).toFixed(1);
  const decisionFont = +(14.5 * scale).toFixed(1);
  const subFont = +(14 * scale).toFixed(1);
  const badgeFont = fontSize === 14 ? 12.5 : +(12.5 * scale).toFixed(1);
  const copiedFont = Math.round(11.5 * scale);
  return {
    fontSize,
    scale,
    titleFont,
    decisionFont,
    subFont,
    badgeFont,
    copiedFont,
    titleLineH: Math.round(21 * scale),
    decisionLineH: Math.round(20 * scale),
    subLineH: Math.round(20 * scale),
    chipH: Math.round(24 * scale),
    chipGap: Math.round(7 * scale),
    chipRowGap: Math.round(6 * scale),
    chipPadX: Math.round(18 * scale),
    padY: Math.round(14 * scale),
  };
}

function escXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fcCharUnit(ch) {
  const code = ch.charCodeAt(0);
  if (code > 127) return 1.04;
  if ('MW@%#&QGOD'.includes(ch)) return 0.78;
  if ('ilIjtfr.,:;!|()[]{}/\\ '.includes(ch)) return 0.44;
  if ((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) return 0.66;
  return 0.6;
}

function estimateTextWidth(text, fontSize = 14) {
  let units = 0;
  for (const ch of String(text || '')) {
    units += fcCharUnit(ch);
  }
  return Math.ceil(units * fontSize);
}

function fcWrapTextToWidth(text, maxPixelWidth, fontSizePx) {
  const s = String(text || '').trim().replace(/\s+/g, ' ');
  if (!s) return [];
  if (estimateTextWidth(s, fontSizePx) <= maxPixelWidth) return [s];

  // Prefer a balanced two-line split at natural delimiters when it fits cleanly in 2 lines.
  if (estimateTextWidth(s, fontSizePx) <= maxPixelWidth * 1.88) {
    const mid = Math.floor(s.length / 2);
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 2; i < s.length - 2; i++) {
      if (' /、·，,：:？?→—-'.includes(s[i])) {
        const splitAt = s[i] === ' ' ? i : i + 1;
        const l1 = s.slice(0, splitAt).trim();
        const l2 = s.slice(splitAt).trim();
        if (
          l1 &&
          l2 &&
          estimateTextWidth(l1, fontSizePx) <= maxPixelWidth &&
          estimateTextWidth(l2, fontSizePx) <= maxPixelWidth
        ) {
          const d = Math.abs(i - mid);
          if (d < bestDist) {
            bestDist = d;
            bestIdx = splitAt;
          }
        }
      }
    }
    if (bestIdx !== -1) {
      return [s.slice(0, bestIdx).trim(), s.slice(bestIdx).trim()];
    }
  }

  // Greedy pixel-bounded multi-line wrapping so no line ever exceeds maxPixelWidth.
  const lines = [];
  let start = 0;
  while (start < s.length) {
    while (start < s.length && s[start] === ' ') start += 1;
    if (start >= s.length) break;

    let end = start;
    let lastBreak = -1;
    let units = 0;
    while (end < s.length) {
      const ch = s[end];
      const nextUnits = units + fcCharUnit(ch);
      if (Math.ceil(nextUnits * fontSizePx) > maxPixelWidth && end > start) {
        break;
      }
      units = nextUnits;
      if (' /、·，,：:？?→—-'.includes(ch)) {
        lastBreak = ch === ' ' ? end : end + 1;
      }
      end += 1;
    }

    if (end < s.length && lastBreak > start + 1) {
      const candidate = s.slice(start, lastBreak).trim();
      if (candidate) {
        lines.push(candidate);
        start = lastBreak;
        continue;
      }
    }

    const slice = s.slice(start, end).trim();
    if (slice) lines.push(slice);
    start = end;
  }

  return lines.length > 0 ? lines : [s];
}

function fcPackChipsIntoRows(mounts, maxRowWidth, badgeFont, chipPadX, chipGap) {
  if (!Array.isArray(mounts) || mounts.length === 0) return [];
  const specs = mounts.map((tok) => ({
    tok,
    w: estimateTextWidth(tok, badgeFont) + chipPadX,
  }));
  const rows = [];
  let cur = [];
  let curW = 0;

  for (const spec of specs) {
    const nextW = cur.length === 0 ? spec.w : curW + chipGap + spec.w;
    if (cur.length > 0 && nextW > maxRowWidth) {
      rows.push({ items: cur, totalW: curW });
      cur = [spec];
      curW = spec.w;
    } else {
      cur.push(spec);
      curW = nextW;
    }
  }
  if (cur.length > 0) {
    rows.push({ items: cur, totalW: curW });
  }
  return rows;
}

/**
 * Generates an SVG path for a diamond with softly rounded corners.
 */
function roundedDiamondPath(cx, cy, w, h, fillet = 6) {
  const hw = w / 2;
  const hh = h / 2;
  const len = Math.hypot(hw, hh);
  const t = Math.min(0.14, fillet / len);

  const top = [cx, cy - hh];
  const right = [cx + hw, cy];
  const bottom = [cx, cy + hh];
  const left = [cx - hw, cy];

  const lerp = (a, b, f) => [
    +(a[0] + (b[0] - a[0]) * f).toFixed(1),
    +(a[1] + (b[1] - a[1]) * f).toFixed(1),
  ];

  const t1 = lerp(top, left, t);
  const t2 = lerp(top, right, t);
  const r1 = lerp(right, top, t);
  const r2 = lerp(right, bottom, t);
  const b1 = lerp(bottom, right, t);
  const b2 = lerp(bottom, left, t);
  const l1 = lerp(left, bottom, t);
  const l2 = lerp(left, top, t);

  return (
    `M ${t2[0]} ${t2[1]} L ${r1[0]} ${r1[1]} Q ${right[0]} ${right[1]} ${r2[0]} ${r2[1]} ` +
    `L ${b1[0]} ${b1[1]} Q ${bottom[0]} ${bottom[1]} ${b2[0]} ${b2[1]} ` +
    `L ${l1[0]} ${l1[1]} Q ${left[0]} ${left[1]} ${l2[0]} ${l2[1]} ` +
    `L ${t1[0]} ${t1[1]} Q ${top[0]} ${top[1]} ${t2[0]} ${t2[1]} Z`
  );
}

/**
 * Computes initial viewport placement for a rendered flowchart SVG.
 *
 * `readable` (1:1) mode strictly enforces `zoom = 1.0` so typography never
 * auto-shrinks below 100%, while `fit` scales the entire diagram to fit.
 */
export function computeFlowchartPlacement({
  mode = 'readable',
  viewportW = 0,
  viewportH = 0,
  svgW = 0,
  svgH = 0,
} = {}) {
  if (viewportW <= 0 || viewportH <= 0 || svgW <= 0 || svgH <= 0) {
    return { zoom: 1.0, panX: 0, panY: 16 };
  }
  if (mode === 'fit') {
    const zoom = Math.min(
      1.2,
      Math.max(0.35, Math.min((viewportW - 32) / svgW, (viewportH - 32) / svgH))
    );
    return {
      zoom,
      panX: Math.round((viewportW - svgW * zoom) / 2),
      panY: Math.max(12, Math.round((viewportH - svgH * zoom) / 2)),
    };
  }
  return {
    zoom: 1.0,
    panX: Math.round((viewportW - svgW) / 2),
    panY: 16,
  };
}

/**
 * Computes spacious deterministic layout for a Playbook graph spec (or Playbook object).
 */
export function layoutFlowchart(graphOrPlaybook, options = {}) {
  const graph = graphOrPlaybook?.rows ? graphOrPlaybook : graphOrPlaybook?.graph || {};
  const rows = Array.isArray(graph?.rows) ? graph.rows : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const subgraphs = Array.isArray(graph?.subgraphs) ? graph.subgraphs : [];

  const metrics = fcMeasureMetrics(options.fontSize);
  const {
    scale,
    titleFont,
    decisionFont,
    subFont,
    badgeFont,
    titleLineH,
    decisionLineH,
    subLineH,
    chipH,
    chipGap,
    chipRowGap,
    chipPadX,
    padY,
  } = metrics;

  const hasSubgraphs = subgraphs.length > 0;

  // Pass 1: Measure each row's nodes from the active fontSize so boxes always contain text & pills.
  const measuredRows = rows.map((rowItems) => {
    const count = rowItems.length;
    const colGap = Math.round((count >= 3 ? 22 : 28) * scale);
    const targetMaxW =
      count === 1
        ? Math.round(420 * scale)
        : count === 2
          ? Math.round(316 * scale)
          : Math.round(244 * scale);
    const targetMinW =
      count === 1
        ? Math.round(336 * scale)
        : count === 2
          ? Math.round(216 * scale)
          : Math.round(188 * scale);

    const measuredItems = rowItems.map((item) => {
      const type = item.type || 'step';
      const mounts = Array.isArray(item.mounts) ? item.mounts : [];

      if (type === 'decision') {
        const decTargetW = Math.round((count > 1 ? 188 : 268) * scale);
        const rawLines = fcWrapTextToWidth(item.label, decTargetW, decisionFont);
        const lines = rawLines.length > 0 ? rawLines : [''];
        const h = Math.max(
          Math.round(78 * scale),
          Math.round((lines.length * decisionLineH + 46 * scale) * 1.16)
        );
        let reqW = Math.max(200, Math.round(220 * scale));
        lines.forEach((line, idx) => {
          const textW = estimateTextWidth(line, decisionFont);
          const dy = (idx - (lines.length - 1) / 2) * decisionLineH;
          const yEdge = Math.abs(dy) + decisionLineH * 0.56;
          const chordRatio = Math.max(0.36, 1 - (2 * yEdge) / h);
          const needed = Math.ceil((textW + Math.round(44 * scale)) / chordRatio);
          if (needed > reqW) reqW = needed;
        });
        return {
          item,
          type,
          lines,
          subLines: [],
          mounts,
          chipRows: [],
          w: reqW,
          h: Math.max(70, h),
        };
      }

      const horizPad = Math.round((type === 'subroutine' ? 60 : 44) * scale);
      const innerMaxW = Math.max(Math.round(140 * scale), targetMaxW - horizPad);

      const rawLines = fcWrapTextToWidth(item.label, innerMaxW, titleFont);
      const lines = rawLines.length > 0 ? rawLines : [''];
      const subLines = item.sub ? fcWrapTextToWidth(item.sub, innerMaxW, subFont) : [];
      const chipRows = fcPackChipsIntoRows(mounts, innerMaxW, badgeFont, chipPadX, chipGap);

      const labelW = Math.max(0, ...lines.map((l) => estimateTextWidth(l, titleFont)));
      const subW = subLines.length > 0 ? Math.max(...subLines.map((l) => estimateTextWidth(l, subFont))) : 0;
      const chipsMaxW = chipRows.length > 0 ? Math.max(...chipRows.map((cr) => cr.totalW)) : 0;

      const contentW = Math.max(labelW, subW, chipsMaxW);
      const minW = type === 'subroutine' ? Math.max(targetMinW, Math.round(300 * scale)) : targetMinW;
      const w = Math.max(minW, Math.ceil(contentW + horizPad));

      const titleBlockH = lines.length * titleLineH;
      const subGap = subLines.length > 0 ? Math.round(6 * scale) : 0;
      const subBlockH = subLines.length * subLineH;
      const chipGapTop = chipRows.length > 0 ? Math.round(10 * scale) : 0;
      const chipsBlockH =
        chipRows.length > 0
          ? chipRows.length * chipH + (chipRows.length - 1) * chipRowGap
          : 0;
      const totalContentH = titleBlockH + subGap + subBlockH + chipGapTop + chipsBlockH;
      const h = Math.max(Math.round(54 * scale), Math.ceil(totalContentH + padY * 2));

      return {
        item,
        type,
        lines,
        subLines,
        mounts,
        chipRows,
        w,
        h,
      };
    });

    const totalRowW =
      measuredItems.reduce((acc, m) => acc + m.w, 0) + colGap * Math.max(0, count - 1);
    return {
      count,
      colGap,
      rowItems,
      measuredItems,
      totalRowW,
    };
  });

  // Pass 2: Size canvas to contain every measured row cleanly.
  const maxRowW = measuredRows.length > 0 ? Math.max(...measuredRows.map((r) => r.totalRowW)) : Math.round(480 * scale);

  const padLeft = Math.round((hasSubgraphs ? 20 : 16) * scale);
  const usableWidth = Math.max(Math.round(348 * scale), maxRowW + Math.round(12 * scale));
  const centerX = padLeft + usableWidth / 2;

  const subgraphPadTop = Math.round(36 * scale);
  const subgraphPadBottom = Math.round(22 * scale);

  const sgStartRows = new Map();
  const sgEndRows = new Map();
  for (const sg of subgraphs) {
    sgStartRows.set(sg.fromRow, sg);
    sgEndRows.set(sg.toRow, sg);
  }

  const nodeMap = new Map();
  const rowBounds = [];

  let cursorY = Math.round(24 * scale);

  for (let r = 0; r < measuredRows.length; r++) {
    if (sgStartRows.has(r)) {
      cursorY += subgraphPadTop;
    }

    const rowSpec = measuredRows[r];
    const { count, colGap, rowItems, measuredItems, totalRowW } = rowSpec;
    const rowHeight = Math.max(...measuredItems.map((m) => m.h));
    let startX = centerX - totalRowW / 2;

    for (let c = 0; c < measuredItems.length; c++) {
      const m = measuredItems[c];
      const x = Math.round(startX);
      const y = Math.round(cursorY + (rowHeight - m.h) / 2);
      nodeMap.set(m.item.id, {
        ...m.item,
        type: m.type,
        lines: m.lines,
        subLines: m.subLines,
        mounts: m.mounts,
        chipRows: m.chipRows,
        row: r,
        col: c,
        rowCount: count,
        x,
        y,
        w: Math.round(m.w),
        h: Math.round(m.h),
        cx: Math.round(x + m.w / 2),
        cy: Math.round(y + m.h / 2),
      });
      startX += m.w + colGap;
    }

    rowBounds.push({ top: cursorY, bottom: cursorY + rowHeight });
    cursorY += rowHeight;

    if (sgEndRows.has(r)) {
      cursorY += subgraphPadBottom;
    }
    if (r < measuredRows.length - 1) {
      const nextCount = measuredRows[r + 1].count;
      const hasDecision = rowItems.some((it) => it.type === 'decision');
      const gap = Math.round((hasDecision || nextCount > count ? 64 : 50) * scale);
      cursorY += gap;
    }
  }

  const totalHeight = Math.round(cursorY + 26 * scale);

  const sgPadX = Math.round(12 * scale);
  const sgTitlePad = Math.round(28 * scale);
  const layoutSubgraphs = subgraphs.map((sg) => {
    const startBound = rowBounds[sg.fromRow] || { top: Math.round(24 * scale) };
    const endBound = rowBounds[sg.toRow] || { bottom: totalHeight - Math.round(24 * scale) };
    const memberNodes = [...nodeMap.values()].filter(
      (n) => n.row >= sg.fromRow && n.row <= sg.toRow
    );
    const minNodeX =
      memberNodes.length > 0 ? Math.min(...memberNodes.map((n) => n.x)) : padLeft;
    const maxNodeRight =
      memberNodes.length > 0
        ? Math.max(...memberNodes.map((n) => n.x + n.w))
        : padLeft + usableWidth;
    const titleW = estimateTextWidth(sg.label, badgeFont) + sgTitlePad;
    const rawW = Math.max(maxNodeRight - minNodeX + sgPadX * 2, titleW);
    const boxCenter = (minNodeX + maxNodeRight) / 2;
    const sgX = Math.max(Math.round(8 * scale), Math.round(boxCenter - rawW / 2));
    return {
      ...sg,
      x: sgX,
      y: Math.round(startBound.top - subgraphPadTop + 6 * scale),
      w: Math.round(rawW),
      h: Math.round(endBound.bottom - startBound.top + subgraphPadTop + subgraphPadBottom - 6 * scale),
    };
  });

  let maxVisualRight = Math.max(
    padLeft + maxRowW + Math.round(16 * scale),
    ...layoutSubgraphs.map((sg) => {
      const labelW = estimateTextWidth(sg.label, badgeFont) + Math.round(18 * scale);
      return Math.max(sg.x + sg.w, sg.x + Math.round(12 * scale) + labelW) + Math.round(10 * scale);
    })
  );

  const maxSideLabelW = Math.round(108 * scale);
  let loopLaneIdx = 0;
  const loopEdgeGutters = new Map();
  for (let ei = 0; ei < edges.length; ei += 1) {
    const edge = edges[ei];
    const src = nodeMap.get(edge.from);
    const dst = nodeMap.get(edge.to);
    if (!src || !dst) continue;
    const isLoop = edge.style === 'loop' || dst.row <= src.row;
    if (isLoop) {
      const rMin = Math.min(src.row, dst.row);
      const rMax = Math.max(src.row, dst.row);
      let spanRight = Math.max(src.x + src.w, dst.x + dst.w);
      for (const n of nodeMap.values()) {
        if (n.row >= rMin && n.row <= rMax) {
          spanRight = Math.max(spanRight, n.x + n.w);
        }
      }
      for (const sg of layoutSubgraphs) {
        if (!(sg.toRow < rMin || sg.fromRow > rMax)) {
          spanRight = Math.max(spanRight, sg.x + sg.w);
        }
      }
      const gutterX = Math.round(spanRight + 22 * scale + loopLaneIdx * Math.round(24 * scale));
      loopLaneIdx += 1;
      loopEdgeGutters.set(ei, gutterX);
      const sideLines = edge.label ? fcWrapTextToWidth(edge.label, maxSideLabelW, badgeFont) : [];
      const sideTextW =
        sideLines.length > 0 ? Math.max(...sideLines.map((l) => estimateTextWidth(l, badgeFont))) : 0;
      const labelHalf = edge.label
        ? Math.ceil((sideTextW + Math.round(14 * scale)) / 2)
        : Math.round(12 * scale);
      maxVisualRight = Math.max(
        maxVisualRight,
        gutterX + Math.max(Math.round(16 * scale), labelHalf) + Math.round(10 * scale)
      );
    } else if (dst.row > src.row + 1 && Math.abs(src.cx - dst.cx) < Math.round(12 * scale)) {
      const bypassX = Math.max(src.x + src.w, dst.x + dst.w) + Math.round(20 * scale);
      const sideLines = edge.label ? fcWrapTextToWidth(edge.label, maxSideLabelW, badgeFont) : [];
      const sideTextW =
        sideLines.length > 0 ? Math.max(...sideLines.map((l) => estimateTextWidth(l, badgeFont))) : 0;
      const labelHalf = edge.label
        ? Math.ceil((sideTextW + Math.round(14 * scale)) / 2)
        : Math.round(12 * scale);
      maxVisualRight = Math.max(
        maxVisualRight,
        bypassX + Math.max(Math.round(16 * scale), labelHalf) + Math.round(10 * scale)
      );
    }
  }

  const minCanvasWidth = Math.round(Math.max(maxVisualRight, padLeft + usableWidth + Math.round(16 * scale)));
  const canvasWidth = options.width ? Math.max(Math.round(options.width), minCanvasWidth) : minCanvasWidth;

  return {
    width: canvasWidth,
    height: totalHeight,
    usableRight: padLeft + usableWidth,
    loopEdgeGutters,
    metrics,
    nodeMap,
    nodes: [...nodeMap.values()],
    subgraphs: layoutSubgraphs,
    edges,
  };
}

/**
 * Renders the Playbook control-flow graph to crisp interactive SVG at intrinsic size.
 */
export function renderFlowchartSvg(graphOrPlaybook, opts = {}) {
  const graph = graphOrPlaybook?.rows ? graphOrPlaybook : graphOrPlaybook?.graph || {};
  const activeTokens = opts.activeTokens instanceof Set ? opts.activeTokens : new Set();
  const activeNodeId = opts.activeNodeId || '';
  const quickCopy = Boolean(opts.quickCopy);
  const copiedNodeId = opts.copiedNodeId || '';
  const layout = layoutFlowchart(graph, {
    width: opts.width,
    fontSize: opts.fontSize,
  });
  const { width, height, usableRight, loopEdgeGutters, metrics, nodeMap, nodes, subgraphs, edges } = layout;
  const {
    fontSize,
    scale,
    titleFont,
    decisionFont,
    subFont,
    badgeFont,
    copiedFont,
    titleLineH,
    decisionLineH,
    subLineH,
    chipH,
    chipGap,
    chipRowGap,
  } = metrics;

  const parts = [];
  parts.push(
    `<svg class="fc-svg" data-font-size="${fontSize}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="--fc-title-size:${titleFont}px;--fc-decision-size:${decisionFont}px;--fc-sub-size:${subFont}px;--fc-badge-size:${badgeFont}px;--fc-copied-size:${copiedFont}px;" role="img" aria-label="${escXml(graph?.topologyLabel || 'Playbook 流程图')}">`
  );

  parts.push(`
    <defs>
      <filter id="fc-shadow" x="-8%" y="-8%" width="116%" height="122%">
        <feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#000000" flood-opacity="0.06"></feDropShadow>
      </filter>
      <marker id="fc-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" class="fc-arrow-head"></path>
      </marker>
      <marker id="fc-arrow-accent" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" class="fc-arrow-head-accent"></path>
      </marker>
    </defs>
  `);

  // 1. Subgraph dashed containers (behind edges)
  for (const sg of subgraphs) {
    parts.push(`
      <g class="fc-subgraph">
        <rect x="${sg.x}" y="${sg.y}" width="${sg.w}" height="${sg.h}" rx="${Math.round(12 * scale)}" class="fc-subgraph-box"></rect>
      </g>
    `);
  }

  // 2. Edges
  for (let ei = 0; ei < edges.length; ei += 1) {
    const edge = edges[ei];
    const src = nodeMap.get(edge.from);
    const dst = nodeMap.get(edge.to);
    if (!src || !dst) continue;

    const isLoop = edge.style === 'loop' || dst.row <= src.row;
    const isDashed = edge.style === 'dashed';

    let d = '';
    let labelX = 0;
    let labelY = 0;

    let isSideChannel = false;
    if (isLoop) {
      isSideChannel = true;
      const gutterX = Math.min(
        width - Math.round(14 * scale),
        loopEdgeGutters?.get(ei) ?? Math.round(usableRight + 22 * scale)
      );
      const sx = src.x + src.w;
      const sy = src.cy;
      const tx = dst.x + dst.w;
      const ty = dst.cy;
      const r = Math.round(11 * scale);
      d = `M ${sx} ${sy} L ${gutterX - r} ${sy} Q ${gutterX} ${sy} ${gutterX} ${sy - r} L ${gutterX} ${ty + r} Q ${gutterX} ${ty} ${gutterX - r} ${ty} L ${tx + 2} ${ty}`;
      labelX = gutterX;
      labelY = Math.round((sy + ty) / 2);
    } else if (src.cx === dst.cx && dst.row === src.row + 1) {
      const sy = src.y + src.h;
      const ty = dst.y - 2;
      d = `M ${src.cx} ${sy} L ${dst.cx} ${ty}`;
      labelX = src.cx;
      labelY = Math.round((sy + ty) / 2);
    } else if (dst.row > src.row + 1 && Math.abs(src.cx - dst.cx) < Math.round(12 * scale)) {
      isSideChannel = true;
      const bypassX = Math.max(src.x + src.w, dst.x + dst.w) + Math.round(20 * scale);
      const sy = src.cy;
      const ty = dst.cy;
      const br = Math.round(8 * scale);
      d = `M ${src.x + src.w} ${sy} L ${bypassX - br} ${sy} Q ${bypassX} ${sy} ${bypassX} ${sy + br} L ${bypassX} ${ty - br} Q ${bypassX} ${ty} ${bypassX - br} ${ty} L ${dst.x + dst.w + 2} ${ty}`;
      labelX = bypassX;
      labelY = Math.round((sy + ty) / 2);
    } else {
      const sy = src.y + src.h;
      const ty = dst.y - 2;
      const isForking = src.rowCount < dst.rowCount;
      const midY = isForking
        ? Math.round(sy + (ty - sy) * 0.36)
        : Math.round(sy + (ty - sy) * 0.62);
      const dx = dst.cx - src.cx;
      const dir = dx >= 0 ? 1 : -1;
      const r = Math.min(
        Math.round(11 * scale),
        Math.abs(dx) / 2,
        Math.abs(midY - sy) / 2,
        Math.abs(ty - midY) / 2
      );

      if (Math.abs(dx) < 4) {
        d = `M ${src.cx} ${sy} L ${dst.cx} ${ty}`;
      } else {
        d =
          `M ${src.cx} ${sy} ` +
          `L ${src.cx} ${midY - r} ` +
          `Q ${src.cx} ${midY} ${src.cx + dir * r} ${midY} ` +
          `L ${dst.cx - dir * r} ${midY} ` +
          `Q ${dst.cx} ${midY} ${dst.cx} ${midY + r} ` +
          `L ${dst.cx} ${ty}`;
      }
      labelX = isForking ? dst.cx : Math.round((src.cx + dst.cx) / 2);
      labelY = isForking ? Math.round((midY + ty) / 2) : midY;
    }

    const edgeClass = isLoop
      ? 'fc-edge fc-edge-loop'
      : isDashed
        ? 'fc-edge fc-edge-dashed'
        : 'fc-edge';
    const marker = isLoop ? 'url(#fc-arrow-accent)' : 'url(#fc-arrow)';
    parts.push(`<path d="${d}" class="${edgeClass}" marker-end="${marker}"></path>`);

    if (edge.label) {
      const labelLines = isSideChannel
        ? fcWrapTextToWidth(edge.label, Math.round(108 * scale), badgeFont)
        : [edge.label];
      const maxLineW =
        labelLines.length > 0
          ? Math.max(...labelLines.map((l) => estimateTextWidth(l, badgeFont)))
          : 0;
      const lw = maxLineW + Math.round((isSideChannel ? 14 : 18) * scale);
      const lineH = Math.round(16 * scale);
      const lh =
        labelLines.length > 1
          ? labelLines.length * lineH + Math.round(8 * scale)
          : Math.round(23 * scale);
      const clampedLx = isSideChannel
        ? Math.min(width - lw / 2 - 6, Math.max(lw / 2 + 6, labelX))
        : labelX;
      const firstLineCenterY = labelY - ((labelLines.length - 1) * lineH) / 2;
      const textEls = labelLines
        .map((line, li) => {
          const ly = +(firstLineCenterY + li * lineH + badgeFont * 0.34).toFixed(1);
          return `<text x="${Math.round(clampedLx)}" y="${ly}" font-size="${badgeFont}" text-anchor="middle" class="fc-edge-text ${isLoop ? 'fc-edge-text-loop' : ''}">${escXml(line)}</text>`;
        })
        .join('');
      parts.push(`
        <g class="fc-edge-label-group">
          <rect x="${Math.round(clampedLx - lw / 2)}" y="${Math.round(labelY - lh / 2)}" width="${lw}" height="${lh}" rx="${Math.round(6 * scale)}" class="fc-edge-pill ${isLoop ? 'fc-edge-pill-loop' : ''}"></rect>
          ${textEls}
        </g>
      `);
    }
  }

  // 2.5. Subgraph floating title pills on top border
  for (const sg of subgraphs) {
    const labelW = estimateTextWidth(sg.label, badgeFont) + Math.round(20 * scale);
    const labelH = Math.round(22 * scale);
    const lx = Math.round(sg.x + 14 * scale);
    const ly = Math.round(sg.y - labelH / 2);
    const textBaseY = +(ly + labelH / 2 + badgeFont * 0.34).toFixed(1);
    parts.push(`
      <g class="fc-subgraph-title-group">
        <rect x="${lx}" y="${ly}" width="${labelW}" height="${labelH}" rx="${Math.round(6 * scale)}" class="fc-edge-pill"></rect>
        <text x="${lx + Math.round(10 * scale)}" y="${textBaseY}" font-size="${badgeFont}" class="fc-subgraph-label">${escXml(sg.label)}</text>
      </g>
    `);
  }

  // 3. Nodes
  const badgeBoxW = Math.round(68 * scale);
  const badgeBoxH = Math.round(22 * scale);

  for (const n of nodes) {
    const isFocused = Boolean(activeNodeId && n.id === activeNodeId);
    const isCopied = Boolean(copiedNodeId && n.id === copiedNodeId);

    if (n.type === 'decision') {
      const diamondD = roundedDiamondPath(n.cx, n.cy, n.w, n.h, Math.round(7 * scale));
      parts.push(
        `<g class="fc-node fc-node-decision ${isFocused ? 'fc-node-active' : ''} ${isCopied ? 'fc-node-copied' : ''}" data-action="select-graph-node" data-node-id="${escXml(n.id)}" style="cursor:pointer;" filter="url(#fc-shadow)">`
      );
      parts.push(`<path d="${diamondD}" class="fc-shape fc-shape-decision"></path>`);
      const firstLineCenterY = n.cy - ((n.lines.length - 1) * decisionLineH) / 2;
      const baseY = +(firstLineCenterY + decisionFont * 0.35).toFixed(1);
      n.lines.forEach((line, idx) => {
        parts.push(
          `<text x="${n.cx}" y="${+(baseY + idx * decisionLineH).toFixed(1)}" font-size="${decisionFont}" text-anchor="middle" class="fc-label fc-label-decision">${escXml(line)}</text>`
        );
      });
      if (isCopied) {
        const bx = Math.round(n.x + n.w - badgeBoxW);
        const by = Math.round(n.y - Math.round(6 * scale));
        const bTextY = +(by + badgeBoxH / 2 + copiedFont * 0.34).toFixed(1);
        parts.push(`
          <g class="fc-copied-badge">
            <rect x="${bx}" y="${by}" width="${badgeBoxW}" height="${badgeBoxH}" rx="${Math.round(badgeBoxH / 2)}" class="fc-copied-badge-bg"></rect>
            <text x="${Math.round(bx + badgeBoxW / 2)}" y="${bTextY}" font-size="${copiedFont}" text-anchor="middle" class="fc-copied-badge-text">✓ 已复制</text>
          </g>
        `);
      }
      parts.push(`</g>`);
      continue;
    }

    const isSubroutine = n.type === 'subroutine';
    const nodeActionAttrs = quickCopy
      ? ` data-action="select-graph-node" data-node-id="${escXml(n.id)}" style="cursor:pointer;"`
      : isSubroutine && n.targetPlaybook
        ? ` data-action="select-playbook" data-id="${escXml(n.targetPlaybook)}" style="cursor:pointer;"`
        : !isSubroutine
          ? ` data-action="select-graph-node" data-node-id="${escXml(n.id)}" style="cursor:pointer;"`
          : '';

    parts.push(
      `<g class="fc-node ${isSubroutine ? 'fc-node-subroutine' : 'fc-node-step'} ${isFocused ? 'fc-node-active' : ''} ${isCopied ? 'fc-node-copied' : ''}" filter="url(#fc-shadow)"${nodeActionAttrs}>`
    );
    parts.push(
      `<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="${Math.round((isSubroutine ? 8 : 10) * scale)}" class="fc-shape ${isSubroutine ? 'fc-shape-subroutine' : 'fc-shape-step'}"></rect>`
    );

    if (isSubroutine) {
      const barInset = Math.round(10 * scale);
      parts.push(`<line x1="${n.x + barInset}" y1="${n.y}" x2="${n.x + barInset}" y2="${n.y + n.h}" class="fc-subroutine-bar"></line>`);
      parts.push(`<line x1="${n.x + n.w - barInset}" y1="${n.y}" x2="${n.x + n.w - barInset}" y2="${n.y + n.h}" class="fc-subroutine-bar"></line>`);
    }

    const subLines = Array.isArray(n.subLines) ? n.subLines : n.sub ? [n.sub] : [];
    const titleBlockH = n.lines.length * titleLineH;
    const subGap = subLines.length > 0 ? Math.round(6 * scale) : 0;
    const subBlockH = subLines.length * subLineH;
    const chipGapTop = n.chipRows.length > 0 ? Math.round(10 * scale) : 0;
    const chipsBlockH =
      n.chipRows.length > 0
        ? n.chipRows.length * chipH + (n.chipRows.length - 1) * chipRowGap
        : 0;
    const totalContentH = titleBlockH + subGap + subBlockH + chipGapTop + chipsBlockH;
    const contentTopY = n.y + (n.h - totalContentH) / 2;

    n.lines.forEach((line, idx) => {
      const yPos = +(contentTopY + idx * titleLineH + titleLineH * 0.5 + titleFont * 0.34).toFixed(1);
      parts.push(
        `<text x="${n.cx}" y="${yPos}" font-size="${titleFont}" text-anchor="middle" class="fc-label ${isSubroutine ? 'fc-label-subroutine' : ''}">${escXml(line)}</text>`
      );
    });

    subLines.forEach((line, idx) => {
      const yPos = +(
        contentTopY +
        titleBlockH +
        subGap +
        idx * subLineH +
        subLineH * 0.5 +
        subFont * 0.34
      ).toFixed(1);
      parts.push(
        `<text x="${n.cx}" y="${yPos}" font-size="${subFont}" text-anchor="middle" class="fc-sub">${escXml(line)}</text>`
      );
    });

    // Multi-row wrapped interactive mount chips (guaranteed inside node box)
    if (n.chipRows.length > 0) {
      let cy = Math.round(contentTopY + titleBlockH + subGap + subBlockH + chipGapTop);
      const chipRadius = Math.round(5 * scale);
      for (const row of n.chipRows) {
        let cx = Math.round(n.cx - row.totalW / 2);
        for (const cs of row.items) {
          const isActive = activeTokens.has(cs.tok);
          const toggleAttrs = quickCopy ? '' : ` data-action="toggle-graph-mount" data-token="${escXml(cs.tok)}"`;
          const chipTextY = +(cy + chipH / 2 + badgeFont * 0.34).toFixed(1);
          parts.push(`
            <g class="fc-mount ${isActive ? 'fc-mount-active' : ''}"${toggleAttrs} style="cursor:pointer;">
              <rect x="${cx}" y="${cy}" width="${cs.w}" height="${chipH}" rx="${chipRadius}" class="fc-mount-box"></rect>
              <text x="${Math.round(cx + cs.w / 2)}" y="${chipTextY}" font-size="${badgeFont}" text-anchor="middle" class="fc-mount-text">${escXml(cs.tok)}</text>
            </g>
          `);
          cx += cs.w + chipGap;
        }
        cy += chipH + chipRowGap;
      }
    }

    if (isCopied) {
      const bx = Math.round(n.x + n.w - badgeBoxW - Math.round(4 * scale));
      const by = Math.round(n.y - Math.round(8 * scale));
      const bTextY = +(by + badgeBoxH / 2 + copiedFont * 0.34).toFixed(1);
      parts.push(`
        <g class="fc-copied-badge">
          <rect x="${bx}" y="${by}" width="${badgeBoxW}" height="${badgeBoxH}" rx="${Math.round(badgeBoxH / 2)}" class="fc-copied-badge-bg"></rect>
          <text x="${Math.round(bx + badgeBoxW / 2)}" y="${bTextY}" font-size="${copiedFont}" text-anchor="middle" class="fc-copied-badge-text">✓ 已复制</text>
        </g>
      `);
    }

    parts.push(`</g>`);
  }

  parts.push(`</svg>`);
  return parts.join('');
}

/**
 * Exports the graph spec as standard copyable Mermaid `flowchart TD` syntax.
 */
export function toMermaidCode(graph) {
  const rows = Array.isArray(graph?.rows) ? graph.rows : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const subgraphs = Array.isArray(graph?.subgraphs) ? graph.subgraphs : [];

  const sgStart = new Map(subgraphs.map((s) => [s.fromRow, s]));
  const sgEnd = new Map(subgraphs.map((s) => [s.toRow, s]));

  const lines = ['flowchart TD'];
  const cleanLabel = (txt) => String(txt || '').replace(/"/g, "'");

  rows.forEach((rowItems, rIdx) => {
    const startSg = sgStart.get(rIdx);
    if (startSg) {
      lines.push(`  subgraph ${startSg.id}["${cleanLabel(startSg.label)}"]`);
    }
    const indent = startSg || subgraphs.some((s) => rIdx >= s.fromRow && rIdx <= s.toRow) ? '    ' : '  ';
    for (const n of rowItems) {
      const mountSuffix =
        Array.isArray(n.mounts) && n.mounts.length > 0 ? ` (${n.mounts.join(', ')})` : '';
      const fullText = cleanLabel(`${n.label}${mountSuffix}`);
      if (n.type === 'decision') {
        lines.push(`${indent}${n.id}{"${fullText}"}`);
      } else if (n.type === 'subroutine') {
        lines.push(`${indent}${n.id}[["${fullText}"]]`);
      } else {
        lines.push(`${indent}${n.id}("${fullText}")`);
      }
    }
    if (sgEnd.has(rIdx)) {
      lines.push('  end');
    }
  });

  for (const e of edges) {
    const arrow = e.style === 'dashed' || e.style === 'loop' ? '-.->' : '-->';
    if (e.label) {
      lines.push(`  ${e.from} ${arrow}|"${cleanLabel(e.label)}"| ${e.to}`);
    } else {
      lines.push(`  ${e.from} ${arrow} ${e.to}`);
    }
  }

  return lines.join('\n');
}

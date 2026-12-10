/**
 * Pure, deterministic Mermaid flowchart source manipulator.
 * Zero DOM or runtime npm dependencies — shared by the Pele UI bundle,
 * the MCP server, and Node unit tests.
 */

const FLOWCHART_HEADER_RE = /^(?:flowchart|graph)(?:\s+(?:TB|TD|BT|RL|LR))?\s*;?\s*$/i;
const PIVOT_COMMENT_RE = /^\s*%%\s*PIVOT\s*:\s*(\S+)\s*$/i;
const PIVOT_ANY_RE = /^\s*%%\s*PIVOT\s*:.*$/i;

const NODE_ID_RE = /^[\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+)*/u;
const CLASS_SUFFIX_RE = /^:::[A-Za-z0-9_-]+/;

// Ordered longest-opener-first so ((())) matches before (()), ([]) before (), etc.
const SHAPE_SPECS = [
  { name: "double-circle", open: "(((", closers: [")))"] },
  { name: "stadium", open: "([", closers: ["])"] },
  { name: "subroutine", open: "[[", closers: ["]]"] },
  { name: "cylinder", open: "[(", closers: [")]"] },
  { name: "circle", open: "((", closers: ["))"] },
  { name: "hexagon", open: "{{", closers: ["}}"] },
  { name: "trapezoid", open: "[/", closers: ["\\]", "/]"] },
  { name: "trapezoid-alt", open: "[\\", closers: ["/]", "\\]"] },
  { name: "rect", open: "[", closers: ["]"] },
  { name: "rounded", open: "(", closers: [")"] },
  { name: "diamond", open: "{", closers: ["}"] },
  { name: "asymmetric", open: ">", closers: ["]"] },
];

const SINGLE_CHAR_PAIRS = {
  "[": "]",
  "(": ")",
  "{": "}",
};

const STANDARD_ARROW_RE =
  /^(?:<)?(?:-\.+-[>ox]?|={2,}[>ox]?|-{2,}[>ox]?|->|~{3,}|[ox](?:-\.+-|={2,}|-{2,})[ox])/;

function detectEol(source) {
  return source.includes("\r\n") ? "\r\n" : "\n";
}

function splitLines(source) {
  return source.split(/\r?\n/);
}

/**
 * Find the line index of the first diagram directive, skipping YAML frontmatter,
 * blank lines, and %% comments. Returns -1 if none found.
 */
function findHeaderLineIndex(lines) {
  let i = 0;
  // Skip leading blank lines
  while (i < lines.length && lines[i].trim() === "") i += 1;

  // Skip optional YAML frontmatter
  if (i < lines.length && lines[i].trim() === "---") {
    i += 1;
    while (i < lines.length && lines[i].trim() !== "---") i += 1;
    if (i < lines.length && lines[i].trim() === "---") i += 1;
  }

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("%%")) {
      i += 1;
      continue;
    }
    return i;
  }
  return -1;
}

/**
 * Return true iff `source` is a Mermaid `flowchart` or `graph` diagram.
 */
export function isFlowchart(source) {
  if (typeof source !== "string") return false;
  const lines = splitLines(source);
  const idx = findHeaderLineIndex(lines);
  if (idx < 0) return false;
  return FLOWCHART_HEADER_RE.test(lines[idx].trim());
}

/**
 * Encode a human-readable label as a safely quoted Mermaid label string `"..."`.
 * Preserves `<br/>`, normalizes raw newlines to `<br/>`, and escapes `"` via `#quot;`
 * so obsidianmd/pele parses Chinese punctuation, colons, parentheses, and brackets cleanly.
 */
export function encodeLabel(label) {
  const normalized = String(label ?? "")
    .trim()
    .replace(/\r?\n/g, "<br/>")
    .replace(/"/g, "#quot;");
  return `"${normalized}"`;
}

/**
 * Decode a raw Mermaid node/edge label (quoted or unquoted) back to plain editable text.
 */
export function decodeLabel(raw) {
  const trimmed = String(raw ?? "").trim();
  const unwrapped =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1)
      : trimmed;
  return unwrapped.replace(/#quot;|&quot;/gi, '"');
}

/**
 * Read the canonical `%% PIVOT: <nodeId>` comment marker, or null if absent.
 */
export function getPivotNode(source) {
  if (typeof source !== "string") return null;
  const lines = splitLines(source);
  for (const line of lines) {
    const m = line.match(PIVOT_COMMENT_RE);
    if (m && m[1]) {
      return m[1].trim();
    }
  }
  return null;
}

function detectIndent(lines, headerIdx) {
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const m = line.match(/^([ \t]+)/);
    if (m) return m[1];
  }
  return "  ";
}

/**
 * Set or clear the single canonical `%% PIVOT: <nodeId>` directive.
 * Replaces any existing `%% PIVOT:` lines so at most one active marker exists.
 */
export function setPivotNode(source, nodeId) {
  if (!isFlowchart(source)) return source;
  const eol = detectEol(source);
  const lines = splitLines(source);

  // Strip all existing %% PIVOT: lines
  const cleaned = lines.filter((line) => !PIVOT_ANY_RE.test(line));
  const target = nodeId === null || nodeId === undefined ? "" : String(nodeId).trim();
  if (!target) {
    return cleaned.join(eol);
  }

  const headerIdx = findHeaderLineIndex(cleaned);
  if (headerIdx < 0) return source;
  const indent = detectIndent(cleaned, headerIdx);
  cleaned.splice(headerIdx + 1, 0, `${indent}%% PIVOT: ${target}`);
  return cleaned.join(eol);
}

/**
 * Classify a flowchart line outside frontmatter.
 */
function classifyLine(line, lineIndex, headerIdx) {
  const trimmed = line.trim();
  if (!trimmed) return { kind: "blank" };
  if (lineIndex === headerIdx) return { kind: "header" };
  if (trimmed.startsWith("%%")) {
    const m = trimmed.match(PIVOT_COMMENT_RE);
    return m ? { kind: "pivot", nodeId: m[1] } : { kind: "comment" };
  }
  if (/^subgraph\b/i.test(trimmed)) {
    // Extract optional subgraph id so next-id generator avoids colliding with cluster IDs
    const rest = trimmed.slice("subgraph".length).trim();
    let subgraphId = null;
    if (rest && !rest.startsWith('"')) {
      const m = rest.match(NODE_ID_RE);
      if (m) subgraphId = m[0];
    }
    return { kind: "subgraph", subgraphId };
  }
  if (/^end\s*;?$/i.test(trimmed)) return { kind: "end" };
  if (/^direction\s+(?:TB|TD|BT|RL|LR)\s*;?$/i.test(trimmed)) return { kind: "direction" };
  if (/^classDef\b/i.test(trimmed)) return { kind: "classDef" };
  if (/^linkStyle\b/i.test(trimmed)) return { kind: "linkStyle" };
  if (/^(?:accTitle|accDescr|title)\b/i.test(trimmed)) return { kind: "meta" };

  const styleMatch = trimmed.match(/^style\s+([^\s,;]+)\b/i);
  if (styleMatch) {
    return { kind: "style", nodeId: styleMatch[1] };
  }

  const classMatch = trimmed.match(/^class\s+([^\s]+)\s+(.+)$/i);
  if (classMatch) {
    const ids = classMatch[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return { kind: "class", ids, rest: classMatch[2] };
  }

  const clickMatch = trimmed.match(/^click\s+([^\s,;]+)\b/i);
  if (clickMatch) {
    return { kind: "click", nodeId: clickMatch[1] };
  }

  return { kind: "statement" };
}

function skipSpaces(str, pos) {
  let i = pos;
  while (i < str.length && (str[i] === " " || str[i] === "\t")) i += 1;
  return i;
}

/**
 * Scan a node shape starting immediately at `pos` (after the node ID).
 * Returns null if no shape starts at `pos`.
 */
function scanShape(line, pos) {
  for (const spec of SHAPE_SPECS) {
    if (!line.startsWith(spec.open, pos)) continue;
    const contentStart = pos + spec.open.length;
    let i = contentStart;
    let inQuote = false;
    let depth = 0;
    const allSameOpen = spec.open.split("").every((c) => c === spec.open[0]);
    const nestOpen = allSameOpen && SINGLE_CHAR_PAIRS[spec.open[0]] ? spec.open[0] : null;
    const nestClose = nestOpen ? SINGLE_CHAR_PAIRS[nestOpen] : null;

    while (i < line.length) {
      const ch = line[i];
      if (ch === '"') {
        inQuote = !inQuote;
        i += 1;
        continue;
      }
      if (!inQuote) {
        if (nestOpen && ch === nestOpen) {
          depth += 1;
          i += 1;
          continue;
        }
        if (depth > 0 && nestClose && ch === nestClose) {
          depth -= 1;
          i += 1;
          continue;
        }
        if (depth === 0) {
          let matchedClose = null;
          for (const closer of spec.closers) {
            if (line.startsWith(closer, i)) {
              matchedClose = closer;
              break;
            }
          }
          if (matchedClose) {
            const rawInner = line.slice(contentStart, i);
            let shapeName = spec.name;
            if (spec.open === "[/" && matchedClose === "/]") shapeName = "parallelogram";
            if (spec.open === "[\\" && matchedClose === "\\]") shapeName = "parallelogram-alt";
            return {
              shape: shapeName,
              open: spec.open,
              close: matchedClose,
              rawInner,
              label: decodeLabel(rawInner),
              end: i + matchedClose.length,
            };
          }
        }
      }
      i += 1;
    }
    // Unclosed delimiter for this spec — do not match a shorter opener erroneously
    return null;
  }
  return null;
}

/**
 * Scan a single node token (id + optional shape + optional :::class) at `pos`.
 */
function scanNodeToken(line, pos) {
  const idMatch = line.slice(pos).match(NODE_ID_RE);
  if (!idMatch) return null;
  const id = idMatch[0];
  let cursor = pos + id.length;

  const shapeInfo = scanShape(line, cursor);
  if (shapeInfo) {
    cursor = shapeInfo.end;
  }

  let classSuffix = "";
  const clsMatch = line.slice(cursor).match(CLASS_SUFFIX_RE);
  if (clsMatch) {
    classSuffix = clsMatch[0];
    cursor += classSuffix.length;
  }

  return {
    id,
    start: pos,
    end: cursor,
    raw: line.slice(pos, cursor),
    shape: shapeInfo ? shapeInfo.shape : null,
    open: shapeInfo ? shapeInfo.open : null,
    close: shapeInfo ? shapeInfo.close : null,
    label: shapeInfo ? shapeInfo.label : null,
    classSuffix,
  };
}

/**
 * Scan an inline-text edge operator like `-- label -->`, `-. label .->`, `== label ==>`.
 */
function scanInlineTextEdge(line, pos) {
  const pairs = [
    { prefix: "-.", closers: [".->", ".-"] },
    { prefix: "==", closers: ["==>", "==="] },
    { prefix: "--", closers: ["-->", "---"] },
  ];
  for (const { prefix, closers } of pairs) {
    if (!line.startsWith(prefix, pos)) continue;
    const afterPrefix = line[pos + prefix.length];
    if (afterPrefix !== " " && afterPrefix !== "\t") continue;

    let i = pos + prefix.length + 1;
    let inQuote = false;
    while (i < line.length) {
      if (line[i] === '"') {
        inQuote = !inQuote;
        i += 1;
        continue;
      }
      if (!inQuote) {
        for (const closer of closers) {
          if (line.startsWith(closer, i)) {
            let end = i + closer.length;
            while (end < line.length && (line[end] === ">" || line[end] === "o" || line[end] === "x")) {
              end += 1;
            }
            return {
              start: pos,
              end,
              raw: line.slice(pos, end),
            };
          }
        }
      }
      i += 1;
    }
  }
  return null;
}

/**
 * Scan an edge operator (arrow + optional |label|) at `pos`.
 */
function scanEdgeOp(line, pos) {
  const inlineEdge = scanInlineTextEdge(line, pos);
  if (inlineEdge) return inlineEdge;

  const arrowMatch = line.slice(pos).match(STANDARD_ARROW_RE);
  if (!arrowMatch) return null;
  let cursor = pos + arrowMatch[0].length;

  const afterArrow = skipSpaces(line, cursor);
  if (line[afterArrow] === "|") {
    let i = afterArrow + 1;
    let inQuote = false;
    while (i < line.length) {
      if (line[i] === '"') {
        inQuote = !inQuote;
      } else if (!inQuote && line[i] === "|") {
        cursor = i + 1;
        break;
      }
      i += 1;
    }
  }

  return {
    start: pos,
    end: cursor,
    raw: line.slice(pos, cursor),
  };
}

/**
 * Parse a flowchart statement line into alternating node groups and edge operators.
 * Returns null if the line cannot be parsed as a valid node/edge statement.
 */
function parseStatementLine(line) {
  const indentMatch = line.match(/^([ \t]*)/);
  const indent = indentMatch ? indentMatch[1] : "";
  let body = line.slice(indent.length);
  let trailingSemi = "";
  const trimmedRight = body.trimEnd();
  if (trimmedRight.endsWith(";")) {
    body = trimmedRight.slice(0, -1).trimEnd();
    trailingSemi = ";";
  } else {
    body = trimmedRight;
  }

  if (!body) return null;

  const groups = [];
  const edges = [];
  let pos = 0;

  while (pos < body.length) {
    pos = skipSpaces(body, pos);
    const group = [];
    const first = scanNodeToken(body, pos);
    if (!first) return null;
    group.push(first);
    pos = first.end;

    // Handle ampersand multi-node groups: A & B --> C
    while (true) {
      const nextPos = skipSpaces(body, pos);
      if (body[nextPos] !== "&") break;
      const afterAmp = skipSpaces(body, nextPos + 1);
      const nextNode = scanNodeToken(body, afterAmp);
      if (!nextNode) return null;
      group.push(nextNode);
      pos = nextNode.end;
    }

    groups.push(group);
    pos = skipSpaces(body, pos);
    if (pos >= body.length) break;

    const edge = scanEdgeOp(body, pos);
    if (!edge) return null;
    edges.push(edge);
    pos = edge.end;
  }

  if (groups.length === 0 || edges.length !== groups.length - 1) {
    return null;
  }

  return {
    indent,
    body,
    trailingSemi,
    groups,
    edges,
  };
}

/**
 * Parse all nodes present in a Mermaid flowchart source.
 * Returns an ordered array of unique node descriptors:
 *   { id, label, shape, open, close, hasDeclaration }
 */
export function parseFlowchartNodes(source) {
  if (!isFlowchart(source)) return [];
  const lines = splitLines(source);
  const headerIdx = findHeaderLineIndex(lines);
  if (headerIdx < 0) return [];

  const nodeMap = new Map();

  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const info = classifyLine(lines[i], i, headerIdx);
    if (info.kind !== "statement") continue;
    const parsed = parseStatementLine(lines[i]);
    if (!parsed) continue;

    for (const group of parsed.groups) {
      for (const token of group) {
        const existing = nodeMap.get(token.id);
        if (!existing) {
          nodeMap.set(token.id, {
            id: token.id,
            label: token.label ?? token.id,
            shape: token.shape,
            open: token.open,
            close: token.close,
            hasDeclaration: token.shape !== null,
          });
        } else if (!existing.hasDeclaration && token.shape !== null) {
          existing.label = token.label ?? token.id;
          existing.shape = token.shape;
          existing.open = token.open;
          existing.close = token.close;
          existing.hasDeclaration = true;
        }
      }
    }
  }

  return Array.from(nodeMap.values());
}

/**
 * Look up metadata for a single node ID, or null if not found.
 */
export function getNodeInfo(source, nodeId) {
  if (!nodeId) return null;
  return parseFlowchartNodes(source).find((n) => n.id === nodeId) || null;
}

/**
 * Generate a collision-free next node ID.
 * If existing nodes follow `Q<n>`, generates `Q<max+1>`; otherwise `N<max+1>`.
 */
export function generateNextNodeId(source) {
  const allIds = new Set();
  const nodeIds = [];

  if (isFlowchart(source)) {
    const lines = splitLines(source);
    const headerIdx = findHeaderLineIndex(lines);
    for (let i = headerIdx + 1; i < lines.length; i += 1) {
      const info = classifyLine(lines[i], i, headerIdx);
      if (info.kind === "subgraph" && info.subgraphId) {
        allIds.add(info.subgraphId);
      } else if (info.kind === "statement") {
        const parsed = parseStatementLine(lines[i]);
        if (!parsed) continue;
        for (const group of parsed.groups) {
          for (const token of group) {
            if (!allIds.has(token.id)) {
              nodeIds.push(token.id);
            }
            allIds.add(token.id);
          }
        }
      }
    }
  }

  let maxQ = -1;
  let maxN = 0;
  for (const id of nodeIds) {
    const qm = id.match(/^Q(\d+)$/);
    if (qm) {
      maxQ = Math.max(maxQ, Number(qm[1]));
      continue;
    }
    const nm = id.match(/^N(\d+)$/);
    if (nm) {
      maxN = Math.max(maxN, Number(nm[1]));
    }
  }

  const prefix = maxQ >= 0 ? "Q" : "N";
  let num = maxQ >= 0 ? maxQ + 1 : maxN + 1;
  while (allIds.has(`${prefix}${num}`)) {
    num += 1;
  }
  return `${prefix}${num}`;
}

/**
 * Update the label of `nodeId` in place, preserving its exact flowchart shape.
 * Works whether `nodeId` is declared standalone or inline inside an edge statement.
 */
export function updateNodeLabel(source, nodeId, newLabel) {
  if (!isFlowchart(source) || !nodeId) return source;
  const trimmedLabel = String(newLabel ?? "").trim();
  if (!trimmedLabel) return source;

  const encoded = encodeLabel(trimmedLabel);
  const eol = detectEol(source);
  const lines = splitLines(source);
  const headerIdx = findHeaderLineIndex(lines);
  if (headerIdx < 0) return source;

  // Pass 1: find all matching tokens across statement lines
  const lineMatches = [];
  let hasShapedOccurrence = false;

  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const info = classifyLine(lines[i], i, headerIdx);
    if (info.kind !== "statement") continue;
    const parsed = parseStatementLine(lines[i]);
    if (!parsed) continue;

    const tokens = [];
    for (const group of parsed.groups) {
      for (const token of group) {
        if (token.id === nodeId) {
          tokens.push(token);
          if (token.shape !== null) hasShapedOccurrence = true;
        }
      }
    }
    if (tokens.length > 0) {
      lineMatches.push({ lineIndex: i, parsed, tokens });
    }
  }

  if (lineMatches.length === 0) return source;

  // Pass 2: replace shaped occurrences (or first bare occurrence if none is shaped)
  let upgradedBare = false;
  for (const { lineIndex, parsed, tokens } of lineMatches) {
    const targets = hasShapedOccurrence
      ? tokens.filter((t) => t.shape !== null)
      : upgradedBare
        ? []
        : [tokens[0]];

    if (targets.length === 0) continue;

    let updatedBody = parsed.body;
    // Apply right-to-left so character offsets remain valid
    const sorted = [...targets].sort((a, b) => b.start - a.start);
    for (const token of sorted) {
      const open = token.open ?? "[";
      const close = token.close ?? "]";
      const replacement = `${token.id}${open}${encoded}${close}${token.classSuffix}`;
      updatedBody = updatedBody.slice(0, token.start) + replacement + updatedBody.slice(token.end);
      if (!hasShapedOccurrence) {
        upgradedBare = true;
      }
    }
    lines[lineIndex] = `${parsed.indent}${updatedBody}${parsed.trailingSemi}`;
  }

  return lines.join(eol);
}

/**
 * Find the best insertion index for appending a new top-level node + edge:
 * right before any trailing style/classDef/class/linkStyle/click footer block.
 */
function findBodyInsertionIndex(lines, headerIdx) {
  let idx = lines.length;
  // Skip trailing blank lines
  while (idx > headerIdx + 1 && lines[idx - 1].trim() === "") {
    idx -= 1;
  }
  // Walk back over trailing footer directives
  let candidate = idx;
  while (candidate > headerIdx + 1) {
    const info = classifyLine(lines[candidate - 1], candidate - 1, headerIdx);
    if (
      info.kind === "style" ||
      info.kind === "classDef" ||
      info.kind === "class" ||
      info.kind === "linkStyle" ||
      info.kind === "click" ||
      info.kind === "blank"
    ) {
      candidate -= 1;
    } else {
      break;
    }
  }
  // Keep any blank separator before the footer block after our insertion point
  while (candidate < idx && lines[candidate].trim() === "") {
    return candidate;
  }
  return candidate;
}

function buildEdgeSegment(edgeLabel, dashed) {
  const arrow = dashed ? "-.->" : "-->";
  const trimmedEdge = String(edgeLabel ?? "").trim();
  if (!trimmedEdge) return arrow;
  return `${arrow}|${encodeLabel(trimmedEdge)}|`;
}

function insertLinkedNode(source, anchorNodeId, direction, label, edgeLabel = "", dashed = false) {
  if (!isFlowchart(source) || !anchorNodeId) return source;
  const anchor = String(anchorNodeId).trim();
  if (!anchor) return source;

  const newId = generateNextNodeId(source);
  const safeLabel = String(label ?? "").trim() || newId;
  const eol = detectEol(source);
  const lines = splitLines(source);
  const headerIdx = findHeaderLineIndex(lines);
  if (headerIdx < 0) return source;

  const indent = detectIndent(lines, headerIdx);
  const edgeOp = buildEdgeSegment(edgeLabel, Boolean(dashed));
  const declLine = `${indent}${newId}[${encodeLabel(safeLabel)}]`;
  const edgeLine =
    direction === "upstream"
      ? `${indent}${newId} ${edgeOp} ${anchor}`
      : `${indent}${anchor} ${edgeOp} ${newId}`;

  const insertAt = findBodyInsertionIndex(lines, headerIdx);
  lines.splice(insertAt, 0, declLine, edgeLine);
  return lines.join(eol);
}

/**
 * Add a new upstream node linked into `targetNodeId`:
 *   NEW["label"]
 *   NEW -->|"edgeLabel"| targetNodeId   (or -.-> when dashed is true)
 */
export function addUpstreamNode(source, targetNodeId, label, edgeLabel = "", dashed = false) {
  return insertLinkedNode(source, targetNodeId, "upstream", label, edgeLabel, dashed);
}

/**
 * Add a new downstream node linked from `sourceNodeId`:
 *   NEW["label"]
 *   sourceNodeId -->|"edgeLabel"| NEW   (or -.-> when dashed is true)
 */
export function addDownstreamNode(source, sourceNodeId, label, edgeLabel = "", dashed = false) {
  return insertLinkedNode(source, sourceNodeId, "downstream", label, edgeLabel, dashed);
}

function formatGroup(group) {
  return group.map((t) => t.raw).join(" & ");
}

/**
 * Delete `nodeId`'s standalone declaration(s), all incident edges, style/class/click
 * directives referencing `nodeId`, and clear `%% PIVOT: <nodeId>` if it was pivoted.
 * Preserves surviving nodes' inline declarations if they are not declared elsewhere.
 */
export function deleteNode(source, nodeId) {
  if (!isFlowchart(source) || !nodeId) return source;
  const target = String(nodeId).trim();
  if (!target) return source;

  const eol = detectEol(source);
  const lines = splitLines(source);
  const headerIdx = findHeaderLineIndex(lines);
  if (headerIdx < 0) return source;

  // Analyze every line first so we know which surviving nodes are already declared/present elsewhere
  const analyzed = lines.map((line, idx) => {
    if (idx <= headerIdx) return { idx, line, info: { kind: "other" }, parsed: null };
    const info = classifyLine(line, idx, headerIdx);
    const parsed = info.kind === "statement" ? parseStatementLine(line) : null;
    return { idx, line, info, parsed };
  });

  // Track which lines are kept untouched vs affected by deleting `target`
  const affectedLines = new Set();
  for (const entry of analyzed) {
    if (!entry.parsed) continue;
    const touchesTarget = entry.parsed.groups.some((g) => g.some((t) => t.id === target));
    if (touchesTarget) affectedLines.add(entry.idx);
  }

  // Count remaining shaped declarations and total references on untouched lines
  const shapedElsewhere = new Set();
  const referencedElsewhere = new Set();
  for (const entry of analyzed) {
    if (!entry.parsed || affectedLines.has(entry.idx)) continue;
    for (const g of entry.parsed.groups) {
      for (const t of g) {
        referencedElsewhere.add(t.id);
        if (t.shape !== null) shapedElsewhere.add(t.id);
      }
    }
  }

  // Also pre-register surviving tokens emitted from partially surviving chains/ampersand groups
  const plannedReplacements = new Map();
  const orphanedTokens = [];

  for (const entry of analyzed) {
    if (!affectedLines.has(entry.idx) || !entry.parsed) continue;
    const { indent, trailingSemi, groups, edges } = entry.parsed;

    // Standalone node(s) with no edges
    if (edges.length === 0) {
      const remaining = groups[0].filter((t) => t.id !== target);
      if (remaining.length === 0) {
        plannedReplacements.set(entry.idx, []);
      } else {
        plannedReplacements.set(entry.idx, [`${indent}${formatGroup(remaining)}${trailingSemi}`]);
        for (const t of remaining) {
          referencedElsewhere.add(t.id);
          if (t.shape !== null) shapedElsewhere.add(t.id);
        }
      }
      continue;
    }

    // Edge statement (binary, ampersand, or chain):
    // Filter target out of every group; split chain wherever a group becomes empty.
    const filteredGroups = groups.map((g) => g.filter((t) => t.id !== target));
    const segments = [];
    let currentGroups = [];
    let currentEdges = [];

    for (let gIdx = 0; gIdx < filteredGroups.length; gIdx += 1) {
      const fg = filteredGroups[gIdx];
      if (fg.length > 0) {
        if (currentGroups.length > 0) {
          currentEdges.push(edges[gIdx - 1]);
        }
        currentGroups.push(fg);
      } else {
        if (currentGroups.length > 0) {
          segments.push({ groups: currentGroups, edges: currentEdges });
          currentGroups = [];
          currentEdges = [];
        }
      }
    }
    if (currentGroups.length > 0) {
      segments.push({ groups: currentGroups, edges: currentEdges });
    }

    const emittedLines = [];
    const deferredSingletons = [];

    for (const seg of segments) {
      if (seg.groups.length >= 2) {
        // Multi-node edge segment survives intact
        let out = formatGroup(seg.groups[0]);
        for (let k = 0; k < seg.edges.length; k += 1) {
          out += ` ${seg.edges[k].raw} ${formatGroup(seg.groups[k + 1])}`;
        }
        emittedLines.push(`${indent}${out}${trailingSemi}`);
        for (const g of seg.groups) {
          for (const t of g) {
            referencedElsewhere.add(t.id);
            if (t.shape !== null) shapedElsewhere.add(t.id);
          }
        }
      } else {
        // Singleton group left behind when its incident edge was removed
        for (const t of seg.groups[0]) {
          deferredSingletons.push({ lineIdx: entry.idx, indent, trailingSemi, token: t });
        }
      }
    }

    plannedReplacements.set(entry.idx, emittedLines);
    orphanedTokens.push(...deferredSingletons);
  }

  // Preserve any orphaned surviving node declaration if it isn't declared/referenced elsewhere
  for (const item of orphanedTokens) {
    const { lineIdx, indent, trailingSemi, token } = item;
    const needsShapePreserved = token.shape !== null && !shapedElsewhere.has(token.id);
    const needsBarePreserved = token.shape === null && !referencedElsewhere.has(token.id);
    if (needsShapePreserved || needsBarePreserved) {
      const arr = plannedReplacements.get(lineIdx) || [];
      arr.push(`${indent}${token.raw}${trailingSemi}`);
      plannedReplacements.set(lineIdx, arr);
      referencedElsewhere.add(token.id);
      if (token.shape !== null) shapedElsewhere.add(token.id);
    }
  }

  // Assemble final output lines
  const nextLines = [];
  for (const entry of analyzed) {
    if (plannedReplacements.has(entry.idx)) {
      nextLines.push(...plannedReplacements.get(entry.idx));
      continue;
    }

    const { info, line } = entry;
    if (info.kind === "pivot" && info.nodeId === target) {
      continue;
    }
    if (info.kind === "style" && info.nodeId === target) {
      continue;
    }
    if (info.kind === "click" && info.nodeId === target) {
      continue;
    }
    if (info.kind === "class" && info.ids.includes(target)) {
      const remainingIds = info.ids.filter((id) => id !== target);
      if (remainingIds.length > 0) {
        const indent = line.match(/^([ \t]*)/)?.[1] || "";
        nextLines.push(`${indent}class ${remainingIds.join(",")} ${info.rest}`);
      }
      continue;
    }

    nextLines.push(line);
  }

  return nextLines.join(eol);
}

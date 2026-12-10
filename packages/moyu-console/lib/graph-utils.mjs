import {
  addDownstreamNode,
  addUpstreamNode,
  decodeLabel,
  deleteNode,
  encodeLabel,
  getPivotNode,
  isFlowchart,
  parseFlowchartNodes,
  setPivotNode,
  updateNodeLabel,
} from "../../../plugins/pele/shared/flowchart-editor.mjs";

export {
  addDownstreamNode,
  addUpstreamNode,
  decodeLabel,
  deleteNode,
  encodeLabel,
  getPivotNode,
  isFlowchart,
  parseFlowchartNodes,
  setPivotNode,
  updateNodeLabel,
};

const FLOWCHART_HEADER_RE = /^(?:flowchart|graph)(?:\s+(TB|TD|BT|RL|LR))?\s*;?\s*$/i;
const NODE_ID_RE = /^[\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+)*/u;
const CLASS_SUFFIX_RE = /^:::[A-Za-z0-9_-]+/;
const STANDARD_ARROW_RE =
  /^(?:<)?(?:-\.+-[>ox]?|={2,}[>ox]?|-{2,}[>ox]?|->|~{3,}|[ox](?:-\.+-|={2,}|-{2,})[ox])/;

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

const SINGLE_CHAR_PAIRS = { "[": "]", "(": ")", "{": "}" };

export function normalizeQuestion(label) {
  return decodeLabel(label)
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function findHeaderLineIndex(lines) {
  let i = 0;
  while (i < lines.length && lines[i].trim() === "") i += 1;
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

function isDirectiveLine(trimmed) {
  return (
    !trimmed ||
    trimmed.startsWith("%%") ||
    /^subgraph\b/i.test(trimmed) ||
    /^end\s*;?$/i.test(trimmed) ||
    /^direction\s+(?:TB|TD|BT|RL|LR)\s*;?$/i.test(trimmed) ||
    /^(?:classDef|linkStyle|style|class|click|accTitle|accDescr|title)\b/i.test(trimmed)
  );
}

function skipSpaces(str, pos) {
  let i = pos;
  while (i < str.length && (str[i] === " " || str[i] === "\t")) i += 1;
  return i;
}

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
              label: decodeLabel(rawInner),
              end: i + matchedClose.length,
            };
          }
        }
      }
      i += 1;
    }
    return null;
  }
  return null;
}

function scanNodeToken(line, pos) {
  const idMatch = line.slice(pos).match(NODE_ID_RE);
  if (!idMatch) return null;
  const id = idMatch[0];
  let cursor = pos + id.length;
  const shapeInfo = scanShape(line, cursor);
  if (shapeInfo) cursor = shapeInfo.end;
  const clsMatch = line.slice(cursor).match(CLASS_SUFFIX_RE);
  if (clsMatch) cursor += clsMatch[0].length;
  return {
    id,
    end: cursor,
    shape: shapeInfo ? shapeInfo.shape : null,
    open: shapeInfo ? shapeInfo.open : null,
    close: shapeInfo ? shapeInfo.close : null,
    label: shapeInfo ? shapeInfo.label : null,
  };
}

function scanInlineTextEdge(line, pos) {
  const pairs = [
    { prefix: "-.", closers: [".->", ".-"], dashed: true },
    { prefix: "==", closers: ["==>", "==="], dashed: false },
    { prefix: "--", closers: ["-->", "---"], dashed: false },
  ];
  for (const { prefix, closers, dashed } of pairs) {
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
              end,
              dashed,
              label: decodeLabel(line.slice(pos + prefix.length + 1, i).trim()),
            };
          }
        }
      }
      i += 1;
    }
  }
  return null;
}

function scanEdgeOp(line, pos) {
  const inline = scanInlineTextEdge(line, pos);
  if (inline) return inline;
  const arrowMatch = line.slice(pos).match(STANDARD_ARROW_RE);
  if (!arrowMatch) return null;
  const arrow = arrowMatch[0];
  let cursor = pos + arrow.length;
  let label = "";
  const afterArrow = skipSpaces(line, cursor);
  if (line[afterArrow] === "|") {
    let i = afterArrow + 1;
    let inQuote = false;
    while (i < line.length) {
      if (line[i] === '"') {
        inQuote = !inQuote;
      } else if (!inQuote && line[i] === "|") {
        label = decodeLabel(line.slice(afterArrow + 1, i));
        cursor = i + 1;
        break;
      }
      i += 1;
    }
  }
  return {
    end: cursor,
    dashed: arrow.includes("."),
    label,
  };
}

function parseStatementLine(line) {
  let body = line.trim();
  if (body.endsWith(";")) body = body.slice(0, -1).trimEnd();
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

    while (true) {
      const nextPos = skipSpaces(body, pos);
      if (body[nextPos] !== "&") break;
      const nextNode = scanNodeToken(body, skipSpaces(body, nextPos + 1));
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

  if (groups.length === 0 || edges.length !== groups.length - 1) return null;
  return { groups, edges };
}

/**
 * Parse a Mermaid flowchart into direction, ordered nodes, edges, pivotNode, and inferred roles.
 */
export function parseQuestionGraph(source) {
  const raw = String(source ?? "");
  if (!isFlowchart(raw)) {
    return {
      direction: "TD",
      nodes: [],
      edges: [],
      pivotNode: getPivotNode(raw),
      roles: {},
    };
  }

  const lines = raw.split(/\r?\n/);
  const headerIdx = findHeaderLineIndex(lines);
  const headerMatch = headerIdx >= 0 ? lines[headerIdx].trim().match(FLOWCHART_HEADER_RE) : null;
  const direction = (headerMatch?.[1] || "TD").toUpperCase();
  const pivotNode = getPivotNode(raw);

  const nodeMap = new Map();
  const edges = [];

  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (isDirectiveLine(trimmed)) continue;
    const parsed = parseStatementLine(lines[i]);
    if (!parsed) continue;

    for (const group of parsed.groups) {
      for (const token of group) {
        const existing = nodeMap.get(token.id);
        if (!existing) {
          nodeMap.set(token.id, {
            id: token.id,
            label: token.label ?? token.id,
            question: normalizeQuestion(token.label ?? token.id),
            shape: token.shape,
            open: token.open,
            close: token.close,
            hasDeclaration: token.shape !== null,
          });
        } else if (!existing.hasDeclaration && token.shape !== null) {
          existing.label = token.label ?? token.id;
          existing.question = normalizeQuestion(existing.label);
          existing.shape = token.shape;
          existing.open = token.open;
          existing.close = token.close;
          existing.hasDeclaration = true;
        }
      }
    }

    for (let eIdx = 0; eIdx < parsed.edges.length; eIdx += 1) {
      const edge = parsed.edges[eIdx];
      const srcGroup = parsed.groups[eIdx];
      const dstGroup = parsed.groups[eIdx + 1];
      for (const sTok of srcGroup) {
        for (const dTok of dstGroup) {
          edges.push({
            from: sTok.id,
            to: dTok.id,
            label: normalizeQuestion(edge.label),
            dashed: Boolean(edge.dashed),
          });
        }
      }
    }
  }

  const nodes = Array.from(nodeMap.values());
  const roles = inferNodeRoles(nodes, edges);
  return { direction, nodes, edges, pivotNode, roles };
}

/**
 * Infer up | center | down | fringe roles (parity with qgraph.py).
 */
export function inferNodeRoles(nodes, edges, priorRoles = {}) {
  const activeIds = nodes.map((n) => n.id);
  const activeSet = new Set(activeIds);
  if (activeIds.length === 0) return {};

  const incoming = new Map(activeIds.map((id) => [id, []]));
  const outgoing = new Map(activeIds.map((id) => [id, []]));
  for (const e of edges) {
    if (activeSet.has(e.from) && activeSet.has(e.to)) {
      outgoing.get(e.from).push(e);
      incoming.get(e.to).push(e);
    }
  }

  let centers = new Set(
    nodes.filter((n) => n.shape === "circle" || n.shape === "double-circle").map((n) => n.id),
  );
  if (centers.size === 0 && activeSet.has("Q0")) {
    centers = new Set(["Q0"]);
  }
  if (centers.size === 0) {
    const mid = activeIds.filter((id) => incoming.get(id).length > 0 && outgoing.get(id).length > 0);
    if (mid.length > 0) {
      let best = mid[0];
      let bestDeg = -1;
      for (const id of mid) {
        const deg = incoming.get(id).length + outgoing.get(id).length;
        if (deg > bestDeg) {
          bestDeg = deg;
          best = id;
        }
      }
      centers = new Set([best]);
    } else {
      centers = new Set([activeIds[0]]);
    }
  }

  const upstream = new Set();
  const upQueue = [...centers];
  const visitedUp = new Set(centers);
  while (upQueue.length > 0) {
    const cur = upQueue.shift();
    for (const e of incoming.get(cur) || []) {
      if (!visitedUp.has(e.from)) {
        visitedUp.add(e.from);
        upstream.add(e.from);
        upQueue.push(e.from);
      }
    }
  }

  const downstream = new Set();
  const dnQueue = [...centers];
  const visitedDn = new Set(centers);
  while (dnQueue.length > 0) {
    const cur = dnQueue.shift();
    for (const e of outgoing.get(cur) || []) {
      if (!visitedDn.has(e.to)) {
        visitedDn.add(e.to);
        if (!upstream.has(e.to)) downstream.add(e.to);
        dnQueue.push(e.to);
      }
    }
  }

  const roles = {};
  for (const id of activeIds) {
    if (centers.has(id)) {
      roles[id] = "center";
    } else if (upstream.has(id)) {
      roles[id] = "up";
    } else {
      const inEdges = incoming.get(id) || [];
      const outSolid = (outgoing.get(id) || []).filter((e) => !e.dashed);
      const onlyDashedIn = inEdges.length > 0 && inEdges.every((e) => e.dashed);
      if ((onlyDashedIn && outSolid.length === 0) || (priorRoles[id] === "fringe" && outSolid.length === 0)) {
        roles[id] = "fringe";
      } else if (downstream.has(id)) {
        roles[id] = "down";
      } else if (["up", "center", "down", "fringe"].includes(priorRoles[id])) {
        roles[id] = priorRoles[id];
      } else {
        roles[id] = "down";
      }
    }
  }

  return roles;
}

/**
 * Compute an undirected 1-hop or 2-hop focused subgraph Mermaid around `focusNodeId`
 * so large scaled graphs (15-30+ nodes) stay focused and crystal clear.
 */
export function buildFocusedSubgraph(graphMmd, focusNodeId, depth = 1) {
  const parsed = parseQuestionGraph(graphMmd);
  const totalNodes = parsed.nodes.length;
  const nodeById = new Map(parsed.nodes.map((n) => [n.id, n]));

  if (!focusNodeId || !nodeById.has(focusNodeId)) {
    return {
      activeMmd: graphMmd,
      focus: null,
      includedIds: parsed.nodes.map((n) => n.id),
      hiddenCount: 0,
      totalNodes,
    };
  }

  const maxDepth = depth === 2 ? 2 : 1;
  const adj = new Map(parsed.nodes.map((n) => [n.id, new Set()]));
  for (const e of parsed.edges) {
    if (adj.has(e.from) && adj.has(e.to)) {
      adj.get(e.from).add(e.to);
      adj.get(e.to).add(e.from);
    }
  }

  const included = new Set([focusNodeId]);
  const dist = new Map([[focusNodeId, 0]]);
  const queue = [focusNodeId];

  while (queue.length > 0) {
    const cur = queue.shift();
    const d = dist.get(cur) || 0;
    if (d >= maxDepth) continue;
    for (const nbr of adj.get(cur) || []) {
      if (!included.has(nbr)) {
        included.add(nbr);
        dist.set(nbr, d + 1);
        queue.push(nbr);
      }
    }
  }

  const lines = [`flowchart ${parsed.direction || "TD"}`];
  if (parsed.pivotNode && included.has(parsed.pivotNode)) {
    lines.push(`  %% PIVOT: ${parsed.pivotNode}`);
  }

  const includedOrdered = parsed.nodes.filter((n) => included.has(n.id));
  for (const node of includedOrdered) {
    const open = node.open || "[";
    const close = node.close || "]";
    const encoded = encodeLabel(node.label || node.question || node.id);
    lines.push(`  ${node.id}${open}${encoded}${close}`);
  }

  const seenEdges = new Set();
  for (const e of parsed.edges) {
    if (!included.has(e.from) || !included.has(e.to)) continue;
    const key = `${e.from}|${e.to}|${e.dashed ? 1 : 0}|${e.label}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    const arrow = e.dashed ? "-.->" : "-->";
    const op = e.label ? `${arrow}|${encodeLabel(e.label)}|` : arrow;
    lines.push(`  ${e.from} ${op} ${e.to}`);
  }

  return {
    activeMmd: `${lines.join("\n")}\n`,
    focus: {
      nodeId: focusNodeId,
      depth: maxDepth,
      shownCount: includedOrdered.length,
      hiddenCount: Math.max(0, totalNodes - includedOrdered.length),
      totalNodes,
    },
    includedIds: includedOrdered.map((n) => n.id),
    hiddenCount: Math.max(0, totalNodes - includedOrdered.length),
    totalNodes,
  };
}

#!/usr/bin/env python3
"""Mermaid Question-Graph Vault & Pivot Engine (`ops/qgraph.py`).

Pure Python standard library (Python >= 3.9, zero third-party deps, zero LLM calls).
Manages the persistent `.research/<slug>/` vault:
  - graph.mmd       Canonical Mermaid flowchart TD (+ optional `%% PIVOT: <nodeId>`)
  - nodes.jsonl     Per-question hydration state (id, question, role, status, answer_gist, evidence_ids, updated_at)
  - evidence.jsonl  Append-only verbatim store written/read by ops/quick.py
  - report.md       Human-facing report compiled along topological flow
  - views/          Linked local Markdown reports spawned from edge-node Pivots

Subcommands:
  sync          Parse Mermaid flowchart into graph.mmd + nodes.jsonl (preserves hydrated answers; --merge for Pivots)
  plan          Topological execution plan (up -> center -> down -> fringe) over unhydrated questions
  record        Save concise answer gist/status/evidence_ids and optionally append a discovered fringe question
  index         Emit compact Agent-facing long-term retrieval index (graph + 1-line gist table, <= max-chars)
  pivot         Emit O(1) 1-hop seed context for --node or auto-detected `%% PIVOT: <nodeId>`
  merge-pivot   Merge a Pivot subgraph into master graph.mmd (clearing consumed `%% PIVOT:` marker)
  check-report  Deterministic hygiene check on human-facing report.md / views/*.md
"""
from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import fcntl
import heapq
import json
import os
import re
import sys
from collections import deque

_OPS_DIR = os.path.dirname(os.path.abspath(__file__))
if _OPS_DIR not in sys.path:
    sys.path.insert(0, _OPS_DIR)

import _core as core  # noqa: E402

GRAPH_FILE = "graph.mmd"
NODES_FILE = "nodes.jsonl"
EVIDENCE_FILE = "evidence.jsonl"
REPORT_FILE = "report.md"
VIEWS_DIR = "views"

VALID_STATUSES = ("draft", "verified", "contested", "gap")
VALID_ROLES = ("up", "center", "down", "fringe")
ROLE_ORDER = {"up": 0, "center": 1, "down": 2, "fringe": 3}

DEFAULT_INDEX_MAX_CHARS = 6000
DEFAULT_PIVOT_MAX_CHARS = 3600

# ---------------------------------------------------------------- Mermaid flowchart parser (parity with plugins/pele/shared/flowchart-editor.mjs)

FLOWCHART_HEADER_RE = re.compile(r"^(?:flowchart|graph)(?:\s+(?:TB|TD|BT|RL|LR))?\s*;?\s*$", re.I)
PIVOT_COMMENT_RE = re.compile(r"^\s*%%\s*PIVOT\s*:\s*(\S+)\s*$", re.I)
PIVOT_ANY_RE = re.compile(r"^\s*%%\s*PIVOT\s*:.*$", re.I)
NODE_ID_RE = re.compile(r"^[\w]+(?:-[\w]+)*", re.U)
CLASS_SUFFIX_RE = re.compile(r"^:::[A-Za-z0-9_-]+")
STANDARD_ARROW_RE = re.compile(
    r"^(?:<)?(?:-\.+-[>ox]?|={2,}[>ox]?|-{2,}[>ox]?|->|~{3,}|[ox](?:-\.+-|={2,}|-{2,})[ox])"
)

# Ordered longest-opener-first to match plugins/pele/shared/flowchart-editor.mjs exactly
SHAPE_SPECS = (
    ("double-circle", "(((", (")))",)),
    ("stadium", "([", ("])",)),
    ("subroutine", "[[", ("]]",)),
    ("cylinder", "[(", (")]",)),
    ("circle", "((", ("))",)),
    ("hexagon", "{{", ("}}",)),
    ("trapezoid", "[/", ("\\]", "/]")),
    ("trapezoid-alt", "[\\", ("/]", "\\]")),
    ("rect", "[", ("]",)),
    ("rounded", "(", (")",)),
    ("diamond", "{", ("}",)),
    ("asymmetric", ">", ("]",)),
)

SINGLE_CHAR_PAIRS = {"[": "]", "(": ")", "{": "}"}

# Hygiene check patterns (aligned with report.py)
TABLE_SEP_RE = re.compile(r"^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$")
WWHR_SLOT_PATTERNS = (
    ("what", re.compile(r"^(?:what|是什么)(?:\s*[\(（][^\)）]{1,24}[\)）])?$", re.I)),
    ("why", re.compile(r"^(?:why|为什么)(?:\s*[\(（][^\)）]{1,24}[\)）])?$", re.I)),
    ("how", re.compile(r"^(?:how|怎么做|如何做|如何实现)(?:\s*[\(（][^\)）]{1,24}[\)）])?$", re.I)),
    ("result", re.compile(r"^(?:results?|结果|效果)(?:\s*[\(（][^\)）]{1,24}[\)）])?$", re.I)),
)
WWHR_BULLET_RE = re.compile(
    r"^\s*(?:[-*+]|\d+[.)])\s*(?:\*\*|__)?\s*"
    r"(what|why|how|results?|是什么|为什么|怎么做|如何做|如何实现|结果|效果)"
    r"(?:\s*[\(（][^\)）]{1,20}[\)）])?"
    r"\s*(?:[:：]\s*(?:\*\*|__)?|(?:\*\*|__)?\s*[:：])",
    re.I,
)
LEAKED_Q_ID_RE = re.compile(r"(?<![A-Za-z0-9_])Q\d+(?![A-Za-z0-9_])")
LEAKED_E_ID_RE = re.compile(r"(?<![A-Za-z0-9_])E\d{1,4}(?![A-Za-z0-9_])")
MD_LINK_TARGET_RE = re.compile(r"\]\([^)\n]+\)")
HTML_ATTR_RE = re.compile(r"""\b(?:href|src|id|data-[a-z0-9_-]+)\s*=\s*(?:"[^"]*"|'[^']*')""", re.I)

ASCII_TOK_RE = re.compile(r"[a-z0-9][a-z0-9_.+#/-]{2,}", re.I)
CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")
GENERIC_STOPWORDS = frozenset({
    "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
    "have", "has", "not", "but", "can", "will", "how", "what", "why", "when",
    "where", "which", "who", "into", "about", "does", "using", "used", "use",
    "什么", "如何", "怎么", "为什么", "是否", "哪些", "哪个", "问题", "核心", "前置", "衍生", "以及", "还是",
})


def now_iso() -> str:
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def detect_eol(source: str) -> str:
    return "\r\n" if "\r\n" in source else "\n"


def encode_label(label: str) -> str:
    normalized = re.sub(r"\r?\n", "<br/>", str(label or "").strip()).replace('"', "#quot;")
    return f'"{normalized}"'


def decode_label(raw: str) -> str:
    trimmed = str(raw or "").strip()
    if len(trimmed) >= 2 and trimmed.startswith('"') and trimmed.endswith('"'):
        trimmed = trimmed[1:-1]
    return re.sub(r"#quot;|&quot;", '"', trimmed, flags=re.I)


def normalize_question(label: str) -> str:
    text = re.sub(r"<br\s*/?>", " ", decode_label(label), flags=re.I)
    return " ".join(text.split()).strip()


def trim_text(text: str, cap: int) -> str:
    clean = " ".join(str(text or "").split()).strip()
    if len(clean) <= cap:
        return clean
    if cap <= 3:
        return clean[:cap]
    return clean[: cap - 1].rstrip(" ,;:") + "…"


def find_header_line_index(lines: list[str]) -> int:
    i = 0
    while i < len(lines) and not lines[i].strip():
        i += 1
    if i < len(lines) and lines[i].strip() == "---":
        i += 1
        while i < len(lines) and lines[i].strip() != "---":
            i += 1
        if i < len(lines) and lines[i].strip() == "---":
            i += 1
    while i < len(lines):
        trimmed = lines[i].strip()
        if not trimmed or trimmed.startswith("%%"):
            i += 1
            continue
        return i
    return -1


def is_flowchart(source: str) -> bool:
    if not isinstance(source, str):
        return False
    lines = source.splitlines()
    idx = find_header_line_index(lines)
    if idx < 0:
        return False
    return bool(FLOWCHART_HEADER_RE.match(lines[idx].strip()))


def get_pivot_node(source: str) -> str | None:
    if not isinstance(source, str):
        return None
    for line in source.splitlines():
        m = PIVOT_COMMENT_RE.match(line)
        if m and m.group(1):
            return m.group(1).strip()
    return None


def strip_pivot_lines(source: str) -> str:
    eol = detect_eol(source)
    cleaned = [ln for ln in source.splitlines() if not PIVOT_ANY_RE.match(ln)]
    return eol.join(cleaned)


def detect_indent(lines: list[str], header_idx: int) -> str:
    for i in range(header_idx + 1, len(lines)):
        line = lines[i]
        if not line.strip():
            continue
        m = re.match(r"^([ \t]+)", line)
        if m:
            return m.group(1)
    return "  "


def classify_line(line: str, line_index: int, header_idx: int) -> dict:
    trimmed = line.strip()
    if not trimmed:
        return {"kind": "blank"}
    if line_index == header_idx:
        return {"kind": "header"}
    if trimmed.startswith("%%"):
        m = PIVOT_COMMENT_RE.match(trimmed)
        return {"kind": "pivot", "node_id": m.group(1)} if m else {"kind": "comment"}
    if re.match(r"^subgraph\b", trimmed, re.I):
        rest = trimmed[len("subgraph"):].strip()
        sg_id = None
        if rest and not rest.startswith('"'):
            m = NODE_ID_RE.match(rest)
            if m:
                sg_id = m.group(0)
        return {"kind": "subgraph", "subgraph_id": sg_id}
    if re.match(r"^end\s*;?$", trimmed, re.I):
        return {"kind": "end"}
    if re.match(r"^direction\s+(?:TB|TD|BT|RL|LR)\s*;?$", trimmed, re.I):
        return {"kind": "direction"}
    if re.match(r"^classDef\b", trimmed, re.I):
        return {"kind": "classDef"}
    if re.match(r"^linkStyle\b", trimmed, re.I):
        return {"kind": "linkStyle"}
    if re.match(r"^(?:accTitle|accDescr|title)\b", trimmed, re.I):
        return {"kind": "meta"}
    m = re.match(r"^style\s+([^\s,;]+)\b", trimmed, re.I)
    if m:
        return {"kind": "style", "node_id": m.group(1)}
    m = re.match(r"^class\s+([^\s]+)\s+(.+)$", trimmed, re.I)
    if m:
        ids = [s.strip() for s in m.group(1).split(",") if s.strip()]
        return {"kind": "class", "ids": ids, "rest": m.group(2)}
    m = re.match(r"^click\s+([^\s,;]+)\b", trimmed, re.I)
    if m:
        return {"kind": "click", "node_id": m.group(1)}
    return {"kind": "statement"}


def _skip_spaces(text: str, pos: int) -> int:
    while pos < len(text) and text[pos] in (" ", "\t"):
        pos += 1
    return pos


def _scan_shape(line: str, pos: int) -> dict | None:
    for shape_name, opener, closers in SHAPE_SPECS:
        if not line.startswith(opener, pos):
            continue
        content_start = pos + len(opener)
        i = content_start
        in_quote = False
        depth = 0
        all_same = all(c == opener[0] for c in opener)
        nest_open = opener[0] if (all_same and opener[0] in SINGLE_CHAR_PAIRS) else None
        nest_close = SINGLE_CHAR_PAIRS[nest_open] if nest_open else None

        while i < len(line):
            ch = line[i]
            if ch == '"':
                in_quote = not in_quote
                i += 1
                continue
            if not in_quote:
                if nest_open and ch == nest_open:
                    depth += 1
                    i += 1
                    continue
                if depth > 0 and nest_close and ch == nest_close:
                    depth -= 1
                    i += 1
                    continue
                if depth == 0:
                    matched_close = None
                    for closer in closers:
                        if line.startswith(closer, i):
                            matched_close = closer
                            break
                    if matched_close:
                        raw_inner = line[content_start:i]
                        final_name = shape_name
                        if opener == "[/" and matched_close == "/]":
                            final_name = "parallelogram"
                        elif opener == "[\\" and matched_close == "\\]":
                            final_name = "parallelogram-alt"
                        return {
                            "shape": final_name,
                            "open": opener,
                            "close": matched_close,
                            "raw_inner": raw_inner,
                            "label": decode_label(raw_inner),
                            "end": i + len(matched_close),
                        }
            i += 1
        return None
    return None


def _scan_node_token(line: str, pos: int) -> dict | None:
    m = NODE_ID_RE.match(line[pos:])
    if not m:
        return None
    node_id = m.group(0)
    cursor = pos + len(node_id)
    shape_info = _scan_shape(line, cursor)
    if shape_info:
        cursor = shape_info["end"]
    class_suffix = ""
    cm = CLASS_SUFFIX_RE.match(line[cursor:])
    if cm:
        class_suffix = cm.group(0)
        cursor += len(class_suffix)
    return {
        "id": node_id,
        "start": pos,
        "end": cursor,
        "raw": line[pos:cursor],
        "shape": shape_info["shape"] if shape_info else None,
        "open": shape_info["open"] if shape_info else None,
        "close": shape_info["close"] if shape_info else None,
        "label": shape_info["label"] if shape_info else None,
        "class_suffix": class_suffix,
    }


def _scan_inline_text_edge(line: str, pos: int) -> dict | None:
    pairs = (
        ("-.", (".->", ".-"), True),
        ("==", ("==>", "==="), False),
        ("--", ("-->", "---"), False),
    )
    for prefix, closers, dashed in pairs:
        if not line.startswith(prefix, pos):
            continue
        after = pos + len(prefix)
        if after >= len(line) or line[after] not in (" ", "\t"):
            continue
        i = after + 1
        in_quote = False
        while i < len(line):
            if line[i] == '"':
                in_quote = not in_quote
                i += 1
                continue
            if not in_quote:
                for closer in closers:
                    if line.startswith(closer, i):
                        end = i + len(closer)
                        while end < len(line) and line[end] in (">", "o", "x"):
                            end += 1
                        label = decode_label(line[after + 1 : i].strip())
                        return {
                            "start": pos,
                            "end": end,
                            "raw": line[pos:end],
                            "dashed": dashed,
                            "label": label,
                        }
            i += 1
    return None


def _scan_edge_op(line: str, pos: int) -> dict | None:
    inline = _scan_inline_text_edge(line, pos)
    if inline:
        return inline
    m = STANDARD_ARROW_RE.match(line[pos:])
    if not m:
        return None
    arrow = m.group(0)
    cursor = pos + len(arrow)
    label = ""
    after_arrow = _skip_spaces(line, cursor)
    if after_arrow < len(line) and line[after_arrow] == "|":
        i = after_arrow + 1
        in_quote = False
        while i < len(line):
            if line[i] == '"':
                in_quote = not in_quote
            elif not in_quote and line[i] == "|":
                label = decode_label(line[after_arrow + 1 : i])
                cursor = i + 1
                break
            i += 1
    return {
        "start": pos,
        "end": cursor,
        "raw": line[pos:cursor],
        "dashed": "." in arrow,
        "label": label,
    }


def _parse_statement_line(line: str) -> dict | None:
    indent_m = re.match(r"^([ \t]*)", line)
    indent = indent_m.group(1) if indent_m else ""
    body = line[len(indent):].rstrip()
    trailing_semi = ""
    if body.endswith(";"):
        body = body[:-1].rstrip()
        trailing_semi = ";"
    if not body:
        return None

    groups: list[list[dict]] = []
    edges: list[dict] = []
    pos = 0
    while pos < len(body):
        pos = _skip_spaces(body, pos)
        group: list[dict] = []
        first = _scan_node_token(body, pos)
        if not first:
            return None
        group.append(first)
        pos = first["end"]

        while True:
            nxt = _skip_spaces(body, pos)
            if nxt >= len(body) or body[nxt] != "&":
                break
            after_amp = _skip_spaces(body, nxt + 1)
            tok = _scan_node_token(body, after_amp)
            if not tok:
                return None
            group.append(tok)
            pos = tok["end"]

        groups.append(group)
        pos = _skip_spaces(body, pos)
        if pos >= len(body):
            break
        edge = _scan_edge_op(body, pos)
        if not edge:
            return None
        edges.append(edge)
        pos = edge["end"]

    if not groups or len(edges) != len(groups) - 1:
        return None
    return {
        "indent": indent,
        "body": body,
        "trailing_semi": trailing_semi,
        "groups": groups,
        "edges": edges,
    }


def parse_flowchart(source: str) -> dict:
    """Parse Mermaid flowchart nodes, directed edges, subgraph IDs, and %% PIVOT marker."""
    if not is_flowchart(source):
        raise core.Fail(
            "invalid Mermaid flowchart: expected `flowchart TD/TB/LR` or `graph ...` header",
            hint="ensure the Mermaid source starts with e.g. `flowchart TD`",
        )
    lines = source.splitlines()
    header_idx = find_header_line_index(lines)
    pivot_node = get_pivot_node(source)

    nodes: dict[str, dict] = {}
    node_order: list[str] = []
    edges: list[dict] = []
    subgraph_ids: set[str] = set()

    for idx in range(header_idx + 1, len(lines)):
        info = classify_line(lines[idx], idx, header_idx)
        if info["kind"] == "subgraph" and info.get("subgraph_id"):
            subgraph_ids.add(info["subgraph_id"])
            continue
        if info["kind"] != "statement":
            continue
        parsed = _parse_statement_line(lines[idx])
        if not parsed:
            continue

        for group in parsed["groups"]:
            for tok in group:
                nid = tok["id"]
                if nid not in nodes:
                    node_order.append(nid)
                    nodes[nid] = {
                        "id": nid,
                        "label": tok["label"] if tok["label"] is not None else nid,
                        "question": normalize_question(tok["label"] if tok["label"] is not None else nid),
                        "shape": tok["shape"],
                        "open": tok["open"],
                        "close": tok["close"],
                        "has_declaration": tok["shape"] is not None,
                    }
                elif not nodes[nid]["has_declaration"] and tok["shape"] is not None:
                    nodes[nid]["label"] = tok["label"] if tok["label"] is not None else nid
                    nodes[nid]["question"] = normalize_question(nodes[nid]["label"])
                    nodes[nid]["shape"] = tok["shape"]
                    nodes[nid]["open"] = tok["open"]
                    nodes[nid]["close"] = tok["close"]
                    nodes[nid]["has_declaration"] = True

        for e_idx, edge in enumerate(parsed["edges"]):
            src_group = parsed["groups"][e_idx]
            dst_group = parsed["groups"][e_idx + 1]
            for s_tok in src_group:
                for d_tok in dst_group:
                    edges.append({
                        "from": s_tok["id"],
                        "to": d_tok["id"],
                        "label": normalize_question(edge["label"]),
                        "dashed": bool(edge["dashed"]),
                    })

    ordered_nodes = [nodes[nid] for nid in node_order]
    return {
        "nodes": ordered_nodes,
        "node_map": nodes,
        "edges": edges,
        "pivot": pivot_node,
        "subgraph_ids": subgraph_ids,
    }


def infer_node_roles(parsed: dict, prior_roles: dict[str, str] | None = None) -> dict[str, str]:
    """Infer up | center | down | fringe roles from node shapes and directed edge topology."""
    prior_roles = prior_roles or {}
    nodes = parsed["nodes"]
    edges = parsed["edges"]
    active_ids = [n["id"] for n in nodes]
    active_set = set(active_ids)

    if not active_ids:
        return {}

    incoming: dict[str, list[dict]] = {nid: [] for nid in active_ids}
    outgoing: dict[str, list[dict]] = {nid: [] for nid in active_ids}
    for e in edges:
        if e["from"] in active_set and e["to"] in active_set:
            outgoing[e["from"]].append(e)
            incoming[e["to"]].append(e)

    # 1. Identify center anchor(s): explicit circle/double-circle shapes, else Q0, else highest-centrality hub
    centers = {n["id"] for n in nodes if n.get("shape") in ("circle", "double-circle")}
    if not centers and "Q0" in active_set:
        centers = {"Q0"}
    if not centers:
        mid_nodes = [nid for nid in active_ids if incoming[nid] and outgoing[nid]]
        if mid_nodes:
            best = max(mid_nodes, key=lambda nid: len(incoming[nid]) + len(outgoing[nid]))
            centers = {best}
        else:
            centers = {active_ids[0]}

    # 2. Backward BFS from centers -> upstream prerequisites (only via solid or non-center edges)
    upstream: set[str] = set()
    q = deque(centers)
    visited_up = set(centers)
    while q:
        cur = q.popleft()
        for e in incoming[cur]:
            src = e["from"]
            if src not in visited_up:
                visited_up.add(src)
                upstream.add(src)
                q.append(src)

    # 3. Forward BFS from centers -> downstream consequences / fringe leads
    downstream: set[str] = set()
    q = deque(centers)
    visited_dn = set(centers)
    while q:
        cur = q.popleft()
        for e in outgoing[cur]:
            dst = e["to"]
            if dst not in visited_dn:
                visited_dn.add(dst)
                if dst not in upstream:
                    downstream.add(dst)
                q.append(dst)

    roles: dict[str, str] = {}
    for nid in active_ids:
        if nid in centers:
            roles[nid] = "center"
        elif nid in upstream:
            roles[nid] = "up"
        else:
            in_edges = incoming[nid]
            out_solid = [e for e in outgoing[nid] if not e["dashed"]]
            only_dashed_in = bool(in_edges) and all(e["dashed"] for e in in_edges)
            if (only_dashed_in and not out_solid) or (prior_roles.get(nid) == "fringe" and not out_solid):
                roles[nid] = "fringe"
            elif nid in downstream:
                roles[nid] = "down"
            elif prior_roles.get(nid) in VALID_ROLES:
                roles[nid] = prior_roles[nid]
            else:
                roles[nid] = "down"
    return roles


def topological_order(parsed: dict, roles: dict[str, str]) -> list[str]:
    """Deterministic topological order: up -> center -> down -> fringe, cycle-safe."""
    nodes = parsed["nodes"]
    edges = parsed["edges"]
    order_idx = {n["id"]: i for i, n in enumerate(nodes)}
    active_ids = [n["id"] for n in nodes]
    active_set = set(active_ids)

    adj: dict[str, list[str]] = {nid: [] for nid in active_ids}
    in_deg: dict[str, int] = {nid: 0 for nid in active_ids}
    seen_pairs: set[tuple[str, str]] = set()
    for e in edges:
        u, v = e["from"], e["to"]
        if u in active_set and v in active_set and u != v and (u, v) not in seen_pairs:
            seen_pairs.add((u, v))
            adj[u].append(v)
            in_deg[v] += 1

    heap: list[tuple[int, int, str]] = []
    for nid in active_ids:
        if in_deg[nid] == 0:
            heapq.heappush(heap, (ROLE_ORDER.get(roles.get(nid, "down"), 2), order_idx[nid], nid))

    result: list[str] = []
    emitted: set[str] = set()

    while len(result) < len(active_ids):
        if not heap:
            # Break any cycle deterministically by (role_rank, remaining in_deg, appearance order)
            remaining = [nid for nid in active_ids if nid not in emitted]
            pick = min(
                remaining,
                key=lambda nid: (ROLE_ORDER.get(roles.get(nid, "down"), 2), in_deg[nid], order_idx[nid]),
            )
            heapq.heappush(heap, (ROLE_ORDER.get(roles.get(pick, "down"), 2), order_idx[pick], pick))

        _, _, u = heapq.heappop(heap)
        if u in emitted:
            continue
        emitted.add(u)
        result.append(u)
        for v in adj[u]:
            if v in emitted:
                continue
            in_deg[v] -= 1
            if in_deg[v] <= 0:
                heapq.heappush(heap, (ROLE_ORDER.get(roles.get(v, "down"), 2), order_idx[v], v))

    return result


def find_body_insertion_index(lines: list[str], header_idx: int) -> int:
    idx = len(lines)
    while idx > header_idx + 1 and not lines[idx - 1].strip():
        idx -= 1
    candidate = idx
    while candidate > header_idx + 1:
        info = classify_line(lines[candidate - 1], candidate - 1, header_idx)
        if info["kind"] in ("style", "classDef", "class", "linkStyle", "click", "blank"):
            candidate -= 1
        else:
            break
    return candidate


def generate_next_q_id(existing_ids: set[str]) -> str:
    max_q = -1
    for nid in existing_ids:
        m = re.fullmatch(r"Q(\d+)", str(nid))
        if m:
            max_q = max(max_q, int(m.group(1)))
    num = max_q + 1 if max_q >= 0 else 1
    while f"Q{num}" in existing_ids:
        num += 1
    return f"Q{num}"


def append_fringe_node_to_mermaid(source: str, parent_id: str, new_id: str, question: str, edge_label: str) -> str:
    eol = detect_eol(source)
    lines = source.splitlines()
    header_idx = find_header_line_index(lines)
    if header_idx < 0:
        raise core.Fail("graph.mmd has no valid flowchart header")
    indent = detect_indent(lines, header_idx)
    decl_line = f"{indent}{new_id}[{encode_label(question)}]"
    edge_lbl = str(edge_label or "").strip()
    edge_op = f"-.->|{encode_label(edge_lbl)}|" if edge_lbl else "-.->"
    edge_line = f"{indent}{parent_id} {edge_op} {new_id}"
    insert_at = find_body_insertion_index(lines, header_idx)
    lines[insert_at:insert_at] = [decl_line, edge_line]
    return eol.join(lines) + eol


def merge_pivot_mermaid(master_source: str, sub_source: str) -> tuple[str, dict]:
    """Merge a Pivot subgraph into master graph.mmd, clearing consumed %% PIVOT: markers."""
    cleared_pivot = get_pivot_node(master_source)
    master_clean = strip_pivot_lines(master_source)
    sub_clean = strip_pivot_lines(sub_source)

    master_parsed = parse_flowchart(master_clean)
    sub_parsed = parse_flowchart(sub_clean)

    master_nodes = master_parsed["node_map"]
    used_ids: set[str] = set(master_nodes.keys()) | set(master_parsed["subgraph_ids"])
    existing_edges = {
        (e["from"], e["to"], bool(e["dashed"]), e["label"])
        for e in master_parsed["edges"]
    }

    # Remap any colliding non-matching node IDs in sub_source so master nodes are never overwritten
    id_map: dict[str, str] = {}
    new_node_decls: list[tuple[str, dict]] = []
    for n in sub_parsed["nodes"]:
        sid = n["id"]
        if sid in master_nodes:
            # Reuse focal node or identical-question node directly; remap unrelated collisions
            same_text = master_nodes[sid]["question"] == n["question"]
            is_focal = (cleared_pivot and sid == cleared_pivot) or (n.get("shape") in ("circle", "double-circle"))
            if same_text or is_focal or not n["has_declaration"]:
                id_map[sid] = sid
            else:
                fresh = generate_next_q_id(used_ids)
                used_ids.add(fresh)
                id_map[sid] = fresh
                new_node_decls.append((fresh, n))
        else:
            used_ids.add(sid)
            id_map[sid] = sid
            new_node_decls.append((sid, n))

    eol = detect_eol(master_clean)
    lines = master_clean.splitlines()
    header_idx = find_header_line_index(lines)
    indent = detect_indent(lines, header_idx)

    append_lines: list[str] = []
    added_node_ids: list[str] = []
    for final_id, n in new_node_decls:
        opener = n.get("open") or "["
        closer = n.get("close") or "]"
        # Downgrade secondary circle nodes in subgraphs to rect so master's primary center stays unambiguous
        if n.get("shape") in ("circle", "double-circle"):
            opener, closer = "[", "]"
        append_lines.append(f"{indent}{final_id}{opener}{encode_label(n['label'])}{closer}")
        added_node_ids.append(final_id)

    added_edges = 0
    for e in sub_parsed["edges"]:
        u = id_map.get(e["from"], e["from"])
        v = id_map.get(e["to"], e["to"])
        key = (u, v, bool(e["dashed"]), e["label"])
        if key in existing_edges:
            continue
        existing_edges.add(key)
        arrow = "-.->" if e["dashed"] else "-->"
        edge_op = f"{arrow}|{encode_label(e['label'])}|" if e["label"] else arrow
        append_lines.append(f"{indent}{u} {edge_op} {v}")
        added_edges += 1

    if append_lines:
        insert_at = find_body_insertion_index(lines, header_idx)
        lines[insert_at:insert_at] = append_lines

    merged_source = eol.join(lines).rstrip() + "\n"
    return merged_source, {
        "cleared_pivot": cleared_pivot,
        "added_node_ids": added_node_ids,
        "added_edges": added_edges,
        "remapped_ids": {k: v for k, v in id_map.items() if k != v},
    }


# ---------------------------------------------------------------- vault persistence

def resolve_store_dir(store_arg: str) -> str:
    return os.path.abspath(os.path.expanduser(store_arg))


@contextlib.contextmanager
def store_lock(store_dir: str):
    os.makedirs(store_dir, exist_ok=True)
    lock_path = os.path.join(store_dir, ".qgraph.lock")
    with open(lock_path, "a+", encoding="utf-8") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def write_atomic(path: str, text: str) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def read_jsonl(path: str) -> list[dict]:
    if not os.path.isfile(path):
        return []
    rows: list[dict] = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            s = line.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
                if isinstance(obj, dict):
                    rows.append(obj)
            except json.JSONDecodeError:
                continue
    return rows


def write_jsonl(path: str, rows: list[dict]) -> None:
    content = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
    write_atomic(path, content)


def read_graph_and_nodes(store_dir: str) -> tuple[str, dict, list[dict]]:
    graph_path = os.path.join(store_dir, GRAPH_FILE)
    if not os.path.isfile(graph_path):
        raise core.Fail(
            f"question graph not found: {graph_path}",
            hint="run `qgraph.py sync --store <dir> --mermaid-file <path>` first",
        )
    with open(graph_path, encoding="utf-8") as f:
        mermaid_src = f.read()
    parsed = parse_flowchart(mermaid_src)
    nodes = read_jsonl(os.path.join(store_dir, NODES_FILE))
    return mermaid_src, parsed, nodes


def load_mermaid_input(mermaid_file: str | None, mermaid_str: str | None) -> str:
    if mermaid_file and mermaid_str:
        raise core.Fail("provide either --mermaid-file or --mermaid, not both")
    if mermaid_file:
        if mermaid_file == "-":
            return sys.stdin.read()
        p = os.path.abspath(os.path.expanduser(mermaid_file))
        if not os.path.isfile(p):
            raise core.Fail(f"mermaid file not found: {p}")
        with open(p, encoding="utf-8") as f:
            return f.read()
    if mermaid_str:
        return mermaid_str
    raise core.Fail("provide --mermaid-file <path> or --mermaid \"<str>\"")


def sync_nodes_table(
    parsed: dict,
    existing_rows: list[dict],
) -> tuple[list[dict], dict]:
    """Merge parsed graph nodes with existing nodes.jsonl, preserving hydrated answers."""
    now = now_iso()
    by_id: dict[str, dict] = {r["id"]: dict(r) for r in existing_rows if r.get("id")}
    prior_roles = {nid: r.get("role", "") for nid, r in by_id.items()}
    inferred_roles = infer_node_roles(parsed, prior_roles=prior_roles)

    active_ids = [n["id"] for n in parsed["nodes"]]
    active_set = set(active_ids)

    added_ids: list[str] = []
    changed_ids: list[str] = []
    removed_ids: list[str] = []
    merged_rows: list[dict] = []

    for n in parsed["nodes"]:
        nid = n["id"]
        q_text = n["question"]
        role = inferred_roles.get(nid, "down")
        prev = by_id.get(nid)

        if prev is None:
            added_ids.append(nid)
            changed_ids.append(nid)
            merged_rows.append({
                "id": nid,
                "question": q_text,
                "role": role,
                "status": "draft",
                "answer_gist": "",
                "evidence_ids": [],
                "updated_at": now,
                "removed": False,
            })
        else:
            prev_q = " ".join(str(prev.get("question") or "").split()).strip()
            was_removed = bool(prev.get("removed", False))
            if prev_q != q_text:
                changed_ids.append(nid)
                merged_rows.append({
                    "id": nid,
                    "question": q_text,
                    "role": role,
                    "status": "draft",
                    "answer_gist": "",
                    "evidence_ids": [],
                    "updated_at": now,
                    "removed": False,
                })
            else:
                if was_removed:
                    changed_ids.append(nid)
                merged_rows.append({
                    "id": nid,
                    "question": q_text,
                    "role": role,
                    "status": prev.get("status") if prev.get("status") in VALID_STATUSES else "draft",
                    "answer_gist": str(prev.get("answer_gist") or ""),
                    "evidence_ids": list(prev.get("evidence_ids") or []),
                    "updated_at": now if was_removed else (prev.get("updated_at") or now),
                    "removed": False,
                })

    # Keep removed nodes cleanly marked in nodes.jsonl (preserving prior answers/evidence links)
    for r in existing_rows:
        nid = r.get("id")
        if not nid or nid in active_set:
            continue
        was_removed = bool(r.get("removed", False))
        if not was_removed:
            removed_ids.append(nid)
        merged_rows.append({
            "id": nid,
            "question": str(r.get("question") or ""),
            "role": r.get("role") if r.get("role") in VALID_ROLES else "down",
            "status": r.get("status") if r.get("status") in VALID_STATUSES else "draft",
            "answer_gist": str(r.get("answer_gist") or ""),
            "evidence_ids": list(r.get("evidence_ids") or []),
            "updated_at": now if not was_removed else (r.get("updated_at") or now),
            "removed": True,
        })

    unhydrated_ids = [
        r["id"] for r in merged_rows
        if not r.get("removed") and (r.get("status") == "draft" or not r.get("answer_gist"))
    ]
    return merged_rows, {
        "nodes_total": len(active_ids),
        "active_nodes": len(active_ids),
        "removed_nodes": sum(1 for r in merged_rows if r.get("removed")),
        "unhydrated_ids": unhydrated_ids,
        "pivot_node": parsed.get("pivot"),
        "added_ids": added_ids,
        "changed_ids": changed_ids,
        "removed_ids": removed_ids,
    }


# ---------------------------------------------------------------- commands

def _do_sync(store_dir: str, raw_mermaid: str, *, merge: bool) -> dict:
    with store_lock(store_dir):
        graph_path = os.path.join(store_dir, GRAPH_FILE)
        nodes_path = os.path.join(store_dir, NODES_FILE)
        merge_info: dict = {}

        if merge and os.path.isfile(graph_path):
            with open(graph_path, encoding="utf-8") as f:
                master_src = f.read()
            final_mermaid, merge_info = merge_pivot_mermaid(master_src, raw_mermaid)
        else:
            parse_flowchart(raw_mermaid)  # validate before writing
            final_mermaid = raw_mermaid.rstrip() + "\n"

        parsed = parse_flowchart(final_mermaid)
        existing_rows = read_jsonl(nodes_path)
        merged_rows, summary = sync_nodes_table(parsed, existing_rows)

        write_atomic(graph_path, final_mermaid)
        write_jsonl(nodes_path, merged_rows)

    out = {
        "store": store_dir,
        "graph_file": graph_path,
        "nodes_file": nodes_path,
        **summary,
    }
    if merge:
        out["merged"] = True
        out.update(merge_info)
    return out


def cmd_sync(a) -> dict:
    store_dir = resolve_store_dir(a.store)
    raw_mermaid = load_mermaid_input(a.mermaid_file, a.mermaid)
    return _do_sync(store_dir, raw_mermaid, merge=bool(a.merge))


def cmd_merge_pivot(a) -> dict:
    store_dir = resolve_store_dir(a.store)
    raw_mermaid = load_mermaid_input(a.mermaid_file, a.mermaid)
    return _do_sync(store_dir, raw_mermaid, merge=True)


def cmd_plan(a) -> dict:
    store_dir = resolve_store_dir(a.store)
    _, parsed, rows = read_graph_and_nodes(store_dir)
    by_id = {r["id"]: r for r in rows if r.get("id") and not r.get("removed")}
    roles = {nid: by_id[nid]["role"] for nid in by_id if by_id[nid].get("role") in VALID_ROLES}
    if len(roles) < len(parsed["nodes"]):
        roles = infer_node_roles(parsed, prior_roles=roles)

    topo = topological_order(parsed, roles)
    incoming_map: dict[str, list[dict]] = {n["id"]: [] for n in parsed["nodes"]}
    outgoing_map: dict[str, list[dict]] = {n["id"]: [] for n in parsed["nodes"]}
    for e in parsed["edges"]:
        if e["from"] in outgoing_map and e["to"] in incoming_map:
            outgoing_map[e["from"]].append({"to": e["to"], "relation": e["label"], "dashed": e["dashed"]})
            incoming_map[e["to"]].append({"from": e["from"], "relation": e["label"], "dashed": e["dashed"]})

    targets: list[dict] = []
    hydrated_ids: list[str] = []
    for nid in topo:
        rec = by_id.get(nid)
        node_meta = parsed["node_map"][nid]
        status = rec.get("status", "draft") if rec else "draft"
        gist = rec.get("answer_gist", "") if rec else ""
        is_pending = (status == "draft") or (not gist)
        if not is_pending:
            hydrated_ids.append(nid)
        if is_pending or a.include_all:
            question = rec["question"] if rec and rec.get("question") else node_meta["question"]
            targets.append({
                "id": nid,
                "role": roles.get(nid, "down"),
                "status": status,
                "question": question,
                "incoming": incoming_map.get(nid, []),
                "outgoing": outgoing_map.get(nid, []),
                "quick_hint": f'ops/quick.py --objective "{question}" --save-store "{store_dir}" --question-id {nid}',
            })

    return {
        "store": store_dir,
        "topo_order": topo,
        "hydrated_ids": hydrated_ids,
        "pending_count": sum(1 for t in targets if t["status"] == "draft" or t["id"] not in hydrated_ids),
        "pivot_node": parsed.get("pivot"),
        "targets": targets,
    }


def cmd_record(a) -> dict:
    store_dir = resolve_store_dir(a.store)
    target_id = str(a.id or "").strip()
    if not target_id:
        raise core.Fail("--id is required")
    gist = " ".join(str(a.gist or "").split()).strip()
    if not gist:
        raise core.Fail("--gist must be non-empty")
    if len(gist) > 160:
        core.warn(f"--gist for {target_id} is {len(gist)} chars; aim for <=120 chars to keep index compact")

    ev_ids: list[str] = []
    for raw_ev in (a.evidence or []):
        for part in str(raw_ev).split(","):
            tok = part.strip().upper()
            if tok and tok not in ev_ids:
                ev_ids.append(tok)

    discover_list = [d.strip() for d in (a.discover or []) if d and d.strip()]
    discover_edge = (a.discover_edge or "检索新发现").strip() or "检索新发现"

    with store_lock(store_dir):
        mermaid_src, parsed, rows = read_graph_and_nodes(store_dir)
        active_ids = {n["id"] for n in parsed["nodes"]}
        if target_id not in active_ids:
            raise core.Fail(
                f"question node {target_id!r} not found in {GRAPH_FILE}",
                hint=f"active nodes: {sorted(active_ids)}",
            )

        now = now_iso()
        by_id = {r["id"]: r for r in rows if r.get("id")}
        if target_id not in by_id:
            roles = infer_node_roles(parsed)
            rec = {
                "id": target_id,
                "question": parsed["node_map"][target_id]["question"],
                "role": roles.get(target_id, "down"),
                "status": a.status,
                "answer_gist": gist,
                "evidence_ids": ev_ids,
                "updated_at": now,
                "removed": False,
            }
            rows.append(rec)
            by_id[target_id] = rec
        else:
            rec = by_id[target_id]
            rec["status"] = a.status
            rec["answer_gist"] = gist
            if ev_ids:
                existing_ev = list(rec.get("evidence_ids") or [])
                for eid in ev_ids:
                    if eid not in existing_ev:
                        existing_ev.append(eid)
                rec["evidence_ids"] = existing_ev
            rec["updated_at"] = now
            rec["removed"] = False

        discovered_nodes: list[dict] = []
        if discover_list:
            used_ids = set(active_ids) | set(by_id.keys()) | set(parsed["subgraph_ids"])
            updated_mermaid = mermaid_src
            for q_text in discover_list:
                new_id = generate_next_q_id(used_ids)
                used_ids.add(new_id)
                updated_mermaid = append_fringe_node_to_mermaid(
                    updated_mermaid, target_id, new_id, q_text, discover_edge
                )
                new_rec = {
                    "id": new_id,
                    "question": normalize_question(q_text),
                    "role": "fringe",
                    "status": "draft",
                    "answer_gist": "",
                    "evidence_ids": [],
                    "updated_at": now,
                    "removed": False,
                }
                rows.append(new_rec)
                by_id[new_id] = new_rec
                discovered_nodes.append({
                    "id": new_id,
                    "question": new_rec["question"],
                    "from": target_id,
                    "edge_label": discover_edge,
                })
            write_atomic(os.path.join(store_dir, GRAPH_FILE), updated_mermaid)

        write_jsonl(os.path.join(store_dir, NODES_FILE), rows)

    return {
        "store": store_dir,
        "node": by_id[target_id],
        "discovered_nodes": discovered_nodes,
    }


def cmd_index(a) -> dict:
    store_dir = resolve_store_dir(a.store)
    max_chars = max(600, int(a.max_chars))
    mermaid_src, parsed, rows = read_graph_and_nodes(store_dir)
    by_id = {r["id"]: r for r in rows if r.get("id") and not r.get("removed")}
    roles = {nid: by_id[nid]["role"] for nid in by_id if by_id[nid].get("role") in VALID_ROLES}
    if len(roles) < len(parsed["nodes"]):
        roles = infer_node_roles(parsed, prior_roles=roles)
    topo = topological_order(parsed, roles)

    evidence_count = len(read_jsonl(os.path.join(store_dir, EVIDENCE_FILE)))

    summary_rows: list[dict] = []
    compact_lines: list[str] = []
    for nid in topo:
        rec = by_id.get(nid)
        q_text = rec["question"] if rec and rec.get("question") else parsed["node_map"][nid]["question"]
        status = rec.get("status", "draft") if rec else "draft"
        gist = rec.get("answer_gist", "") if rec else ""
        ev_ids = list(rec.get("evidence_ids") or []) if rec else []
        role = roles.get(nid, "down")
        summary_rows.append({
            "id": nid,
            "role": role,
            "status": status,
            "question": q_text,
            "answer_gist": gist,
            "evidence_ids": ev_ids,
        })
        if gist:
            ev_suffix = f" (evidence: {', '.join(ev_ids)})" if ev_ids else ""
            compact_lines.append(f"[{nid} | {status}] {gist}{ev_suffix}")
        else:
            compact_lines.append(f"[{nid} | {status}] {q_text} (unhydrated)")

    drill_hint = f'Drill-down: ops/quick.py read --store "{store_dir}" --question-id <Q_id> --goal "<goal>"'
    graph_block = f"```mermaid\n{mermaid_src.strip()}\n```"

    def render_index(lines_list: list[str]) -> str:
        return f"{graph_block}\n\n" + "\n".join(lines_list) + f"\n\n{drill_hint}"

    index_text = render_index(compact_lines)
    if len(index_text) > max_chars:
        # Progressively shorten gist lines while keeping graph + all node IDs intact
        for cap in (110, 80, 56, 36):
            shortened = []
            for row in summary_rows:
                body = row["answer_gist"] or row["question"]
                ev_suffix = f" (evidence: {', '.join(row['evidence_ids'])})" if row["evidence_ids"] else ""
                shortened.append(f"[{row['id']} | {row['status']}] {trim_text(body, cap)}{ev_suffix}")
            index_text = render_index(shortened)
            if len(index_text) <= max_chars:
                compact_lines = shortened
                break
        if len(index_text) > max_chars:
            index_text = trim_text(index_text, max_chars)

    return {
        "store": store_dir,
        "pivot_node": parsed.get("pivot"),
        "nodes_total": len(summary_rows),
        "evidence_count": evidence_count,
        "chars": len(index_text),
        "max_chars": max_chars,
        "graph_mermaid": mermaid_src.strip(),
        "summary_lines": compact_lines,
        "nodes": summary_rows,
        "index_markdown": index_text,
    }


def cmd_pivot(a) -> dict:
    store_dir = resolve_store_dir(a.store)
    max_chars = max(600, int(a.max_chars))
    _, parsed, rows = read_graph_and_nodes(store_dir)
    by_id = {r["id"]: r for r in rows if r.get("id") and not r.get("removed")}
    roles = {nid: by_id[nid]["role"] for nid in by_id if by_id[nid].get("role") in VALID_ROLES}
    if len(roles) < len(parsed["nodes"]):
        roles = infer_node_roles(parsed, prior_roles=roles)

    focal_id = (a.node or "").strip() or parsed.get("pivot")
    if not focal_id:
        raise core.Fail(
            "no pivot node specified and no `%% PIVOT: <nodeId>` marker found in graph.mmd",
            hint="pass --node <Q_id> or mark a node with `★ 设为 Pivot 中心` in Pele",
        )
    if focal_id not in parsed["node_map"]:
        raise core.Fail(
            f"pivot node {focal_id!r} not found in graph.mmd",
            hint=f"available nodes: {[n['id'] for n in parsed['nodes']]}",
        )

    focal_rec = by_id.get(focal_id) or {}
    focal_node = {
        "id": focal_id,
        "question": focal_rec.get("question") or parsed["node_map"][focal_id]["question"],
        "role": roles.get(focal_id, "fringe"),
        "status": focal_rec.get("status", "draft"),
        "answer_gist": focal_rec.get("answer_gist", ""),
        "evidence_ids": list(focal_rec.get("evidence_ids") or []),
    }

    bridge_edges: list[dict] = []
    for e in parsed["edges"]:
        if e["to"] == focal_id:
            nbr_id = e["from"]
            nbr_rec = by_id.get(nbr_id) or {}
            bridge_edges.append({
                "direction": "in",
                "from": nbr_id,
                "to": focal_id,
                "label": e["label"],
                "dashed": e["dashed"],
                "neighbor": {
                    "id": nbr_id,
                    "question": trim_text(nbr_rec.get("question") or parsed["node_map"][nbr_id]["question"], 80),
                    "role": roles.get(nbr_id, "down"),
                    "status": nbr_rec.get("status", "draft"),
                    "answer_gist": trim_text(nbr_rec.get("answer_gist", ""), 120),
                },
            })
        elif e["from"] == focal_id:
            nbr_id = e["to"]
            nbr_rec = by_id.get(nbr_id) or {}
            bridge_edges.append({
                "direction": "out",
                "from": focal_id,
                "to": nbr_id,
                "label": e["label"],
                "dashed": e["dashed"],
                "neighbor": {
                    "id": nbr_id,
                    "question": trim_text(nbr_rec.get("question") or parsed["node_map"][nbr_id]["question"], 80),
                    "role": roles.get(nbr_id, "down"),
                    "status": nbr_rec.get("status", "draft"),
                    "answer_gist": trim_text(nbr_rec.get("answer_gist", ""), 120),
                },
            })

    answered_questions: list[dict] = []
    for n in parsed["nodes"]:
        nid = n["id"]
        if nid == focal_id:
            continue
        rec = by_id.get(nid)
        if rec and rec.get("status") in ("verified", "contested"):
            answered_questions.append({
                "id": nid,
                "status": rec["status"],
                "title": trim_text(rec.get("question") or n["question"], 48),
            })

    view_rel = os.path.join(VIEWS_DIR, f"{focal_id}.md")
    view_abs = os.path.join(store_dir, view_rel)

    # Render compact O(1) seed markdown capped at max_chars
    seed_lines = [
        f"## Pivot Focal Question: {focal_node['id']} ({focal_node['status']})",
        f"- Question: {focal_node['question']}",
    ]
    if focal_node["answer_gist"]:
        seed_lines.append(f"- Current gist: {focal_node['answer_gist']}")
    if focal_node["evidence_ids"]:
        seed_lines.append(f"- Evidence IDs: {', '.join(focal_node['evidence_ids'])}")
    seed_lines.append(f"- View report path: {view_rel}")
    seed_lines.append("")
    seed_lines.append("### 1-Hop Causal Bridge")
    if bridge_edges:
        for b in bridge_edges:
            arrow = "-.->" if b["dashed"] else "-->"
            rel = f"|{b['label']}|" if b["label"] else ""
            nbr = b["neighbor"]
            gist_part = f" — {nbr['answer_gist']}" if nbr["answer_gist"] else ""
            seed_lines.append(f"- {b['from']} {arrow}{rel} {b['to']} ({nbr['id']} [{nbr['status']}]: {nbr['question']}{gist_part})")
    else:
        seed_lines.append("- (no 1-hop bridge edges)")
    seed_lines.append("")
    seed_lines.append("### Already Answered in Vault (Do Not Re-Ask)")
    if answered_questions:
        for aq in answered_questions:
            seed_lines.append(f"- {aq['id']} [{aq['status']}]: {aq['title']}")
    else:
        seed_lines.append("- (none yet)")

    seed_markdown = "\n".join(seed_lines)
    if len(seed_markdown) > max_chars:
        seed_markdown = trim_text(seed_markdown, max_chars)

    return {
        "store": store_dir,
        "focal_node": focal_node,
        "bridge_edges": bridge_edges,
        "answered_questions": answered_questions,
        "view_path": view_rel,
        "view_abs_path": view_abs,
        "chars": len(seed_markdown),
        "max_chars": max_chars,
        "seed_markdown": seed_markdown,
    }


# ---------------------------------------------------------------- report hygiene check

def _wwhr_slot(label: str) -> str | None:
    cleaned = re.sub(r"[*_`]", "", (label or "")).strip()
    for slot, pat in WWHR_SLOT_PATTERNS:
        if pat.match(cleaned):
            return slot
    return None


def _strip_non_prose_refs(line: str) -> str:
    """Remove Markdown link destinations (e.g. `(views/Q5.md)`) and HTML attributes before ID-leak checks."""
    cleaned = MD_LINK_TARGET_RE.sub("]()", line)
    cleaned = HTML_ATTR_RE.sub("", cleaned)
    return cleaned


def _concept_tokens(text: str) -> set[str]:
    raw = str(text or "")
    tokens: set[str] = set()
    for m in ASCII_TOK_RE.finditer(raw.lower()):
        tok = m.group(0).strip("._/-")
        if len(tok) >= 3 and tok not in GENERIC_STOPWORDS:
            tokens.add(tok)
    for run in CJK_RUN_RE.findall(raw):
        if len(run) == 2 and run not in GENERIC_STOPWORDS:
            tokens.add(run)
        elif len(run) > 2:
            for i in range(len(run) - 1):
                bg = run[i : i + 2]
                if bg not in GENERIC_STOPWORDS:
                    tokens.add(bg)
    return tokens


def check_report(store_dir: str, report_path: str) -> dict:
    if not os.path.isfile(report_path):
        raise core.Fail(f"report file not found: {report_path}")
    with open(report_path, encoding="utf-8") as f:
        text = f.read()

    errors: list[str] = []
    warnings: list[str] = []

    leaked_q_count = 0
    leaked_e_count = 0
    wwhr_tables = 0
    wwhr_bullets = 0

    scanned: list[tuple[int, str, bool]] = []
    in_code = False
    for line_no, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith("```"):
            in_code = not in_code
            scanned.append((line_no, line, True))
            continue
        scanned.append((line_no, line, in_code))

    prose_chunks: list[str] = []
    for line_no, line, code in scanned:
        if code:
            continue
        prose_chunks.append(line)
        check_line = _strip_non_prose_refs(line)
        q_hits = LEAKED_Q_ID_RE.findall(check_line)
        if q_hits:
            leaked_q_count += len(q_hits)
            errors.append(
                f"line {line_no}: leaked internal question ID(s) {', '.join(sorted(set(q_hits)))} in human-facing prose"
            )
        e_hits = LEAKED_E_ID_RE.findall(check_line)
        if e_hits:
            leaked_e_count += len(e_hits)
            errors.append(
                f"line {line_no}: leaked internal evidence ID(s) {', '.join(sorted(set(e_hits)))} in human-facing prose"
            )

    # Check rigid WWHR table headers (error)
    for idx, (line_no, line, code) in enumerate(scanned):
        if code or "|" not in line or idx + 1 >= len(scanned):
            continue
        next_line, next_code = scanned[idx + 1][1], scanned[idx + 1][2]
        if next_code or not TABLE_SEP_RE.match(next_line):
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        slots = {s for c in cells if (s := _wwhr_slot(c))}
        if len(slots) >= 3:
            wwhr_tables += 1
            errors.append(
                f"line {line_no}: rigid What/Why/How/Result table header ({line.strip()[:100]}); "
                "use dynamic high-differentiation columns instead"
            )

    # Check explicit WWHR bullet checklists (warning)
    run_start: int | None = None
    run_slots: set[str] = set()
    run_reported = False

    def reset_run():
        nonlocal run_start, run_slots, run_reported
        run_start, run_slots, run_reported = None, set(), False

    for line_no, line, code in scanned:
        if code:
            reset_run()
            continue
        if not line.strip():
            continue
        m = WWHR_BULLET_RE.match(line)
        if m:
            slot = _wwhr_slot(m.group(1))
            if slot:
                if run_start is None:
                    run_start = line_no
                run_slots.add(slot)
                if len(run_slots) >= 3 and not run_reported:
                    wwhr_bullets += 1
                    ordered = [s for s in ("what", "why", "how", "result") if s in run_slots]
                    warnings.append(
                        f"line {run_start}: explicit What/Why/How/Result bullet template ({'/'.join(ordered)}); "
                        "weave What/Why/How/Result implicitly in cohesive prose"
                    )
                    run_reported = True
                continue
        if line.startswith(("  ", "\t")) and run_start is not None:
            continue
        if re.match(r"^\s*(?:[-*+]|\d+[.)])\s+", line):
            continue
        reset_run()

    # Check coverage of verified nodes from nodes.jsonl (only for full reports, not focal views/)
    nodes_path = os.path.join(store_dir, NODES_FILE)
    verified_nodes: list[dict] = []
    skipped_nodes: list[str] = []
    is_view_file = os.path.basename(os.path.dirname(os.path.abspath(report_path))) == VIEWS_DIR
    if os.path.isfile(nodes_path):
        rows = read_jsonl(nodes_path)
        verified_nodes = [
            r for r in rows
            if not r.get("removed") and r.get("status") == "verified"
        ]
        if verified_nodes and not is_view_file:
            report_tokens = _concept_tokens("\n".join(prose_chunks))
            for node in verified_nodes:
                node_tokens = _concept_tokens(f"{node.get('question', '')} {node.get('answer_gist', '')}")
                if not node_tokens:
                    continue
                overlap = len(node_tokens & report_tokens) / len(node_tokens)
                if overlap < 0.15:
                    skipped_nodes.append(node["id"])
                    warnings.append(
                        f"verified node {node['id']} (\"{trim_text(node.get('question', ''), 48)}\") "
                        "appears uncovered in report prose"
                    )

    return {
        "store": store_dir,
        "report": os.path.abspath(report_path),
        "ok": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
        "stats": {
            "leaked_q_ids": leaked_q_count,
            "leaked_e_ids": leaked_e_count,
            "wwhr_tables": wwhr_tables,
            "wwhr_bullets": wwhr_bullets,
            "verified_nodes": len(verified_nodes),
            "potentially_skipped_nodes": len(skipped_nodes),
        },
    }


def cmd_check_report(a) -> dict:
    store_dir = resolve_store_dir(a.store)
    report_path = (
        os.path.abspath(os.path.expanduser(a.report))
        if a.report
        else os.path.join(store_dir, REPORT_FILE)
    )
    return check_report(store_dir, report_path)


# ---------------------------------------------------------------- CLI

def build_parser() -> argparse.ArgumentParser:
    p = core.JsonArgParser(
        prog="ops/qgraph.py",
        description="Mermaid Question-Graph Vault & Pivot Engine (pure stdlib, zero LLM calls).",
        epilog=(
            "Examples:\n"
            "  qgraph.py sync --store .research/kv-cache --mermaid-file draft.mmd\n"
            "  qgraph.py plan --store .research/kv-cache\n"
            '  qgraph.py record --store .research/kv-cache --id Q1 --gist "HBM bandwidth saturates past 64K" --status verified --evidence E01 E02\n'
            "  qgraph.py index --store .research/kv-cache --max-chars 6000\n"
            "  qgraph.py pivot --store .research/kv-cache\n"
            "  qgraph.py sync --store .research/kv-cache --mermaid-file pivot_sub.mmd --merge\n"
            "  qgraph.py check-report --store .research/kv-cache --report .research/kv-cache/report.md"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = p.add_subparsers(dest="command", required=True)

    s = sub.add_parser("sync", help="sync Mermaid flowchart into graph.mmd + nodes.jsonl (use --merge for Pivot subgraphs)")
    s.add_argument("--store", required=True, help="vault directory (e.g. .research/<slug>)")
    s.add_argument("--mermaid-file", help="path to Mermaid flowchart file (`-` for stdin)")
    s.add_argument("--mermaid", help="inline Mermaid flowchart string")
    s.add_argument("--merge", action="store_true", help="merge a Pivot subgraph into master graph.mmd and clear %%%% PIVOT:")

    mp = sub.add_parser("merge-pivot", help="merge a Pivot subgraph into master graph.mmd (alias for `sync --merge`)")
    mp.add_argument("--store", required=True, help="vault directory")
    mp.add_argument("--mermaid-file", help="path to Pivot subgraph Mermaid file (`-` for stdin)")
    mp.add_argument("--mermaid", help="inline Pivot subgraph Mermaid string")

    pl = sub.add_parser("plan", help="compute topological execution plan over unhydrated question nodes")
    pl.add_argument("--store", required=True, help="vault directory")
    pl.add_argument("--include-all", action="store_true", help="include already hydrated nodes in targets")

    rc = sub.add_parser("record", help="record concise gist, status, evidence_ids, and optional discovered fringe question")
    rc.add_argument("--store", required=True, help="vault directory")
    rc.add_argument("--id", required=True, help="question node ID (e.g. Q1)")
    rc.add_argument("--gist", required=True, help="concise core conclusion (<=120 chars recommended)")
    rc.add_argument("--status", required=True, choices=VALID_STATUSES[1:], help="verified | contested | gap")
    rc.add_argument("--evidence", nargs="+", action="extend", default=[], help="evidence IDs from evidence.jsonl (e.g. E01 E02)")
    rc.add_argument("--discover", action="append", default=[], help="append newly discovered fringe question node")
    rc.add_argument("--discover-edge", default="检索新发现", help="dashed edge label for --discover node")

    ix = sub.add_parser("index", help="emit compact Agent-facing long-term retrieval index")
    ix.add_argument("--store", required=True, help="vault directory")
    ix.add_argument("--max-chars", type=int, default=DEFAULT_INDEX_MAX_CHARS, help=f"max index char budget (default: {DEFAULT_INDEX_MAX_CHARS})")

    pv = sub.add_parser("pivot", help="emit O(1) 1-hop seed payload for --node or auto-detected %%%% PIVOT:")
    pv.add_argument("--store", required=True, help="vault directory")
    pv.add_argument("--node", help="explicit focal node ID (defaults to %%%% PIVOT: marker in graph.mmd)")
    pv.add_argument("--max-chars", type=int, default=DEFAULT_PIVOT_MAX_CHARS, help=f"max seed markdown char budget (default: {DEFAULT_PIVOT_MAX_CHARS})")

    cr = sub.add_parser("check-report", help="hygiene check on report.md or views/*.md (no leaked Q#/E# or rigid WWHR tables)")
    cr.add_argument("--store", required=True, help="vault directory")
    cr.add_argument("--report", help="path to Markdown report (default: <store>/report.md)")

    return p


COMMANDS = {
    "sync": cmd_sync,
    "merge-pivot": cmd_merge_pivot,
    "plan": cmd_plan,
    "record": cmd_record,
    "index": cmd_index,
    "pivot": cmd_pivot,
    "check-report": cmd_check_report,
}


def main(argv: list[str] | None = None) -> int:
    core.WARNINGS.clear()
    raw_argv = sys.argv[1:] if argv is None else list(argv)
    if not raw_argv:
        raw_argv = ["--help"]
    command = next((x for x in raw_argv if not x.startswith("-")), None)
    a = None
    try:
        a = build_parser().parse_args(raw_argv)
        payload = COMMANDS[a.command](a)
        out = {"command": a.command, **payload}
        if core.WARNINGS:
            out["warnings"] = list(core.WARNINGS)
        code = 1 if (a.command == "check-report" and payload.get("errors")) else 0
    except core.Fail as e:
        out = {"command": getattr(a, "command", command), "error": str(e), "hint": e.hint}
        code = 2
    except Exception as e:  # noqa: BLE001
        out = {
            "command": getattr(a, "command", command),
            "error": f"{type(e).__name__}: {e}",
            "hint": "unexpected failure in ops/qgraph.py",
        }
        code = 2

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return code


if __name__ == "__main__":
    sys.exit(main())

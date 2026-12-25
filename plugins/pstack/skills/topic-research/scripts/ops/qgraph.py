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
META_FILE = "meta.json"
VIEWS_DIR = "views"
REPORTS_DIR = "reports"
NODES_DIR = "nodes"
DEFAULT_VAULT_ROOT_PATH = os.path.join("~", ".moyu", "vault")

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

DOMAIN_DAMPEN_TOKENS = frozenset({
    "agent", "agents", "llm", "llms", "ai", "system", "systems", "method", "methods",
    "model", "models", "framework", "approach", "architecture", "mechanism", "optimization",
    "长程", "系统", "问题", "方法", "模型", "架构", "机制", "优化", "方案", "策略", "技术",
    "研究", "设计", "实现", "智能", "智能体", "框架", "流程", "任务", "场景", "通用",
})

BILINGUAL_CONCEPT_MAP: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("memory", ("记忆", "memory", "episodic", "working memory", "long-term memory")),
    ("retrieval", ("检索", "召回", "retrieval", "retriever", "rag", "bm25")),
    ("compression", ("压缩", "compaction", "compression", "condensation", "summarization", "eviction")),
    ("credit_assignment", ("信用分配", "credit assignment", "process reward", "prm", "advantage")),
    ("reward", ("奖励", "reward", "rlhf", "grpo", "ppo", "reinforcement learning", "强化学习")),
    ("multi_agent", ("多智能体", "多agent", "multi-agent", "multiagent", "swarm", "subagent", "子代理")),
    ("continual", ("演化", "持续学习", "自进化", "continual learning", "self-evolving", "lifelong", "evolution")),
    ("tool", ("工具", "tool", "tools", "mcp", "cli", "function calling")),
    ("cache", ("缓存", "cache", "caching", "kv cache", "prefix cache", "radixattention", "pagedattention")),
    ("sandbox", ("沙盒", "沙箱", "sandbox", "isolation", "container")),
    ("hallucination", ("幻觉", "hallucination", "fabrication", "grounding", "失真")),
    ("reasoning", ("推理", "reasoning", "inference", "decoding", "cot")),
    ("planning", ("规划", "planning", "planner", "decomposition", "问题树", "question graph")),
    ("context", ("上下文", "context", "context window", "long-context", "context rot")),
    ("skill", ("技能", "skill", "skills", "playbook", "procedural")),
    ("benchmark", ("评测", "基准", "benchmark", "evaluation", "eval", "metric")),
    ("security", ("安全", "注入", "security", "prompt injection", "attack", "vulnerability")),
    ("distillation", ("蒸馏", "distillation", "distill", "teacher-student")),
    ("routing", ("路由", "routing", "router", "dispatch", "调度")),
)

NO_CITE_SECTION_RE = re.compile(r"方法|花费|附录|method|cost|appendix|run metrics", re.I)
PROSE_URL_RE = re.compile(r"https?://[^\s<>()\[\]{}\"'`“”‘’、，。；（）]+", re.I)
QUANT_METRIC_RE = re.compile(
    r"(?:\b\d+(?:\.\d+)?\s*%|\b\d+(?:\.\d+)?\s*(?:x|×|倍)\b|\b\d+(?:\.\d+)?\s*(?:ms|μs|us|ns|秒|tokens?|tok/s|tps|qps|gb|mb|tb)\b)",
    re.I,
)
SIM_CLAIM_RE = re.compile(
    r"(?:合成仿真|模拟实验|toy simulation|synthetic experiment|synthetic simulation|monte carlo script|python\s*模拟|脚本模拟)",
    re.I,
)
SIM_LABEL_RE = re.compile(r"\[Synthetic Simulation\]", re.I)
TRIAGE_THEORY_RE = re.compile(r"理论局限|theoretical limit|information[- ]theoretic|fundamental bound", re.I)
TRIAGE_ENG_RE = re.compile(r"工程问题|工程约束|engineering issue|engineering bottleneck|implementation bug|systems? bottleneck", re.I)
TRIAGE_EXP_RE = re.compile(r"实验缺陷|实验局限|experimental flaw|evaluation flaw|benchmark gap|confound|methodology flaw", re.I)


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


def _wave_sort_ids(adj: dict[str, list[str]], in_deg: dict[str, int], ids: list[str], roles: dict[str, str], order_idx: dict[str, int]) -> list[list[str]]:
    """Level-by-level topological wave grouping over `ids` (cycle-safe)."""
    if not ids:
        return []
    remaining = set(ids)
    cur_in = {nid: in_deg.get(nid, 0) for nid in ids}
    waves: list[list[str]] = []
    while remaining:
        ready = sorted(
            [nid for nid in remaining if cur_in[nid] <= 0],
            key=lambda nid: (ROLE_ORDER.get(roles.get(nid, "down"), 2), order_idx.get(nid, 0), nid),
        )
        if not ready:
            pick = min(
                remaining,
                key=lambda nid: (ROLE_ORDER.get(roles.get(nid, "down"), 2), cur_in[nid], order_idx.get(nid, 0), nid),
            )
            ready = [pick]
        waves.append(ready)
        for u in ready:
            remaining.remove(u)
            for v in adj.get(u, []):
                if v in remaining:
                    cur_in[v] -= 1
    return waves


def compute_execution_waves(parsed: dict, roles: dict[str, str], target_ids: list[str]) -> tuple[list[list[str]], list[list[str]]]:
    """Return `(waves, rediscover_waves)` for parallel DAG scheduling.

    - `waves`: standard topological level waves over `target_ids`.
    - `rediscover_waves`: upstream + downstream + fringe leaves first (respecting leaf dependencies),
      with `center` synthesis node(s) scheduled LAST as First-Author synthesis wave.
    """
    if not target_ids:
        return [], []
    order_idx = {n["id"]: i for i, n in enumerate(parsed["nodes"])}
    target_set = set(target_ids)

    def build_subgraph(node_set: set[str]):
        adj: dict[str, list[str]] = {nid: [] for nid in node_set}
        in_deg: dict[str, int] = {nid: 0 for nid in node_set}
        seen: set[tuple[str, str]] = set()
        for e in parsed["edges"]:
            u, v = e["from"], e["to"]
            if u in node_set and v in node_set and u != v and (u, v) not in seen:
                seen.add((u, v))
                adj[u].append(v)
                in_deg[v] += 1
        return adj, in_deg

    full_adj, full_in = build_subgraph(target_set)
    waves = _wave_sort_ids(full_adj, full_in, list(target_ids), roles, order_idx)

    centers = sorted(
        [nid for nid in target_ids if roles.get(nid) == "center"],
        key=lambda nid: (order_idx.get(nid, 0), nid),
    )
    leaves = [nid for nid in target_ids if roles.get(nid) != "center"]
    leaf_adj, leaf_in = build_subgraph(set(leaves))
    rediscover_waves = _wave_sort_ids(leaf_adj, leaf_in, leaves, roles, order_idx)
    if centers:
        rediscover_waves.append(centers)
    return waves, rediscover_waves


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
    inferred_pivot = cleared_pivot
    if not inferred_pivot:
        for n in sub_parsed["nodes"]:
            if n["id"] in master_nodes and n.get("shape") in ("circle", "double-circle"):
                inferred_pivot = n["id"]
                break
    if not inferred_pivot:
        for n in sub_parsed["nodes"]:
            if n["id"] in master_nodes:
                inferred_pivot = n["id"]
                break
    if not inferred_pivot and sub_parsed["nodes"]:
        inferred_pivot = sub_parsed["nodes"][0]["id"]

    return merged_source, {
        "cleared_pivot": cleared_pivot,
        "merged_pivot_node": inferred_pivot,
        "added_node_ids": added_node_ids,
        "added_edges": added_edges,
        "remapped_ids": {k: v for k, v in id_map.items() if k != v},
    }


# ---------------------------------------------------------------- vault persistence

def default_vault_root(vault_root_arg: str | None = None) -> str:
    raw = (vault_root_arg or "").strip() or os.environ.get("MOYU_VAULT_ROOT", "").strip()
    if not raw:
        raw = DEFAULT_VAULT_ROOT_PATH
    return os.path.abspath(os.path.expanduser(raw))


def resolve_store_dir(store_arg: str) -> str:
    return os.path.abspath(os.path.expanduser(store_arg))


def read_meta(store_dir: str) -> dict:
    meta_path = os.path.join(store_dir, META_FILE)
    if not os.path.isfile(meta_path):
        return {}
    try:
        with open(meta_path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def write_meta(store_dir: str, meta: dict) -> str:
    meta_path = os.path.join(store_dir, META_FILE)
    write_atomic(meta_path, json.dumps(meta, ensure_ascii=False, indent=2) + "\n")
    return meta_path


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
                row_obj = {
                    "id": nid,
                    "question": q_text,
                    "role": role,
                    "status": prev.get("status") if prev.get("status") in VALID_STATUSES else "draft",
                    "answer_gist": str(prev.get("answer_gist") or ""),
                    "evidence_ids": list(prev.get("evidence_ids") or []),
                    "updated_at": now if was_removed else (prev.get("updated_at") or now),
                    "removed": False,
                }
                if prev.get("source_refs"):
                    row_obj["source_refs"] = list(prev["source_refs"])
                if prev.get("report_ref"):
                    row_obj["report_ref"] = str(prev["report_ref"])
                merged_rows.append(row_obj)

    # Keep removed nodes cleanly marked in nodes.jsonl (preserving prior answers/evidence links)
    for r in existing_rows:
        nid = r.get("id")
        if not nid or nid in active_set:
            continue
        was_removed = bool(r.get("removed", False))
        if not was_removed:
            removed_ids.append(nid)
        rem_obj = {
            "id": nid,
            "question": str(r.get("question") or ""),
            "role": r.get("role") if r.get("role") in VALID_ROLES else "down",
            "status": r.get("status") if r.get("status") in VALID_STATUSES else "draft",
            "answer_gist": str(r.get("answer_gist") or ""),
            "evidence_ids": list(r.get("evidence_ids") or []),
            "updated_at": now if not was_removed else (r.get("updated_at") or now),
            "removed": True,
        }
        if r.get("source_refs"):
            rem_obj["source_refs"] = list(r["source_refs"])
        if r.get("report_ref"):
            rem_obj["report_ref"] = str(r["report_ref"])
        merged_rows.append(rem_obj)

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

def _fmt_cli_path(p: str) -> str:
    s = str(p or "")
    return f'"{s}"' if any(ch.isspace() for ch in s) else s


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

        meta_path: str | None = None
        pivot_history_count: int | None = None
        if merge:
            now = now_iso()
            meta = read_meta(store_dir)
            history = list(meta.get("pivot_history") or [])
            pivot_node_id = merge_info.get("cleared_pivot") or merge_info.get("merged_pivot_node") or ""
            view_rel = os.path.join(VIEWS_DIR, f"{pivot_node_id}.md") if pivot_node_id else ""
            history.append({
                "pivot_node": pivot_node_id,
                "merged_at": now,
                "added_nodes": list(merge_info.get("added_node_ids") or []),
                "view_path": view_rel,
            })
            meta["pivot_history"] = history
            meta["updated_at"] = now
            meta_path = write_meta(store_dir, meta)
            pivot_history_count = len(history)

    store_ref = _fmt_cli_path(store_dir)
    if summary.get("unhydrated_ids"):
        next_hint = f"Compute topological execution plan: moyu qgraph plan --store {store_ref}"
    else:
        next_hint = f"All nodes hydrated. Emit compact vault index: moyu qgraph index --store {store_ref}"

    out = {
        "store": store_dir,
        "graph_file": graph_path,
        "nodes_file": nodes_path,
        **summary,
        "next": next_hint,
    }
    if merge:
        out["merged"] = True
        out.update(merge_info)
        out["meta_file"] = meta_path
        out["pivot_history_count"] = pivot_history_count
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

    target_ids = [t["id"] for t in targets]
    waves, rediscover_waves = compute_execution_waves(parsed, roles, target_ids)

    store_ref = _fmt_cli_path(store_dir)
    pending_targets = [t for t in targets if t["status"] == "draft" or t["id"] not in hydrated_ids]
    if pending_targets:
        first_wave = rediscover_waves[0] if rediscover_waves else [pending_targets[0]["id"]]
        first_id = first_wave[0]
        first_obj = next((t for t in targets if t["id"] == first_id), pending_targets[0])
        safe_q = str(first_obj["question"]).replace('"', '\\"')
        next_hint = (
            f"Run rediscovery leaf wave {first_wave} via `moyu qgraph prompt --store {store_ref} --node {first_id} --mode rediscover` "
            f'or search directly: moyu search --objective "{safe_q}" --queries "<en_q1>" "<en_q2>" --save-store {store_ref} --question-id {first_id}'
        )
    else:
        next_hint = f"All nodes hydrated. Emit vault index or synthesize report: moyu qgraph prompt --store {store_ref} --mode rediscover"

    return {
        "store": store_dir,
        "topo_order": topo,
        "waves": waves,
        "rediscover_waves": rediscover_waves,
        "hydrated_ids": hydrated_ids,
        "pending_count": len(pending_targets),
        "pivot_node": parsed.get("pivot"),
        "targets": targets,
        "next": next_hint,
    }


def _render_node_prompt(
    *,
    store_dir: str,
    node_id: str,
    question: str,
    role: str,
    mode: str,
    budget_min: int,
    allow_sim: bool,
    sibling_ids: list[str],
    incoming: list[dict],
    outgoing: list[dict],
) -> tuple[str, dict]:
    store_ref = _fmt_cli_path(store_dir)
    safe_q = str(question).replace('"', '\\"')
    retrieval_min = max(2, round(budget_min * 0.25))
    analysis_min = max(2, round(budget_min * 0.55))
    write_min = max(1, budget_min - retrieval_min - analysis_min)
    timebox = {
        "budget_min": budget_min,
        "retrieval_min": retrieval_min,
        "analysis_min": analysis_min,
        "write_freeze_min": write_min,
    }
    rel_up = ", ".join(f"{e['from']}({e['relation'] or '前置'})" for e in incoming) or "无"
    rel_dn = ", ".join(f"{e['to']}({e['relation'] or '下游'})" for e in outgoing) or "无"
    graph_slug = os.path.basename(os.path.abspath(store_dir))
    compiled_at = now_iso()
    report_rel = os.path.join(REPORTS_DIR, f"{node_id}.md")
    node_md_path = os.path.join(store_dir, report_rel)
    report_md_path = os.path.join(store_dir, REPORT_FILE)
    frontmatter_block = "\n".join([
        "---",
        "compile_meta:",
        f"  graph_slug: {graph_slug}",
        f"  node_id: {node_id}",
        f"  mode: {mode}",
        f"  prompt_version: v2-{mode}",
        f"  compiled_at: {compiled_at}",
        "---",
    ])

    sim_rule = (
        "- **仿真隔离要求（已开启 `--allow-sim`）**：仅在数学/算法机制无法仅靠文献裁决时允许编写轻量验证脚本；"
        "所有脚本产出数字必须显式标注 `[Synthetic Simulation]`，与一手论文实测 `[Empirical Paper]` 严格隔离。"
        if allow_sim
        else "- **仿真禁令（默认关闭 `--allow-sim`）**：禁止编写玩具 Python 仿真脚本替代真实文献核证；聚焦一手论文、开源代码与实测基准。"
    )

    if role == "center":
        sib_str = ", ".join(sibling_ids) if sibling_ids else "（无子节点）"
        reports_glob = os.path.join(store_dir, REPORTS_DIR, "*.md")
        legacy_glob = f"{os.path.join(store_dir, NODES_DIR, '*.md')} / {os.path.join(store_dir, VIEWS_DIR, '*.md')}"
        if mode == "fast":
            prompt = "\n".join([
                f"# Center Synthesis Prompt ({node_id} · fast)",
                f"核心问题：{question}",
                f"上游输入：{rel_up} ｜ 下游分支：{rel_dn}",
                "",
                "## 执行契约",
                f"1. 先运行 `moyu qgraph index --store {store_ref}`，通读 `{reports_glob}`（若为空再回退读取 `{legacy_glob}`）。",
                f"2. 按需运行 `moyu search read --store {store_ref} --question-id <Q#> --goal \"<focus>\"` 提取原文证据，禁止重跑已水合子节点（{sib_str}）的全量检索。",
                f"3. 编译最终报告 `{report_md_path}` 并同步镜像到 `{node_md_path}`（结论先行、动态对比表、正文禁泄 Q#/E#），然后运行：",
                f"   `moyu qgraph check-report --store {store_ref} --report {_fmt_cli_path(report_md_path)}`",
                f"4. 回写核心结论：`moyu qgraph record --store {store_ref} --id {node_id} --gist '<=120字结论' --status verified --evidence E... --report-ref {report_rel}`",
            ])
        else:
            prompt = "\n".join([
                f"# First-Author Rediscovery Synthesis ({node_id} · rediscover)",
                f"这是一个研究重发现任务：假设刚刚有人发表了一篇突破性论文，探讨「{question}」。",
                "你是这篇论文的一作，拥有完整的研究自主权。请从第一性原理出发，结合已有文献建立系统性理论；"
                "严格区分「理论局限」「工程问题」和「实验缺陷」；相信问题可解，怀疑每一种解法。",
                "",
                f"## DAG 位置与时间盒（总预算 {budget_min}m：读库/补缺 {retrieval_min}m / 综合建模 {analysis_min}m / 硬冻结成稿 {write_min}m）",
                f"- 中心问题：{node_id} — {question}",
                f"- 上游前置：{rel_up}",
                f"- 下游衍生：{rel_dn}",
                f"- 已分工子节点：{sib_str}",
                "",
                "## 硬性检索与防重复规则",
                f"1. **先读共享树索引与节点报告**：第一步运行 `moyu qgraph index --store {store_ref}` 并读取 `{reports_glob}`（兼容回退 `{legacy_glob}`）。",
                f"2. **零网络深挖证据**：需要精确数字或原话时运行 `moyu search read --store {store_ref} --question-id <Q#> --goal \"<focus>\"` 或 `moyu corpus show <canon_id>`。"
                f"严禁重新对子节点（{sib_str}）执行全量文献检索；仅在明确标注的证据空白处补查 1–2 次 `moyu search --save-store {store_ref} --question-id {node_id}`。",
                "3. **严禁裸扫缓存文件**：禁止对 `~/.cache/topic-research/read_cache` 执行 `ls`/`glob`；需要查历史缓存请用 `moyu recall`、`moyu corpus search` 或 `moyu cache search`。",
                "4. **扇出上限**：最多派 0–1 个专项核查辅助代理，禁止再递归分裂 4–6 个子代理。",
                sim_rule,
                "",
                "## 交付与校验门禁",
                f"1. 沿因果拓扑流写出 `{report_md_path}`，并同步镜像到 `{node_md_path}`（头部可附 `compile_meta` frontmatter），必须包含：",
                "   - 核心结论与第一性原理问题定义；",
                "   - 严格三分类审计：**理论局限** / **工程问题** / **实验缺陷**；",
                "   - 动态高差异对比表（禁用固定 `What | Why | How | Result` 列头）；",
                "   - 每条量化数据绑定 `evidence.jsonl` 或全局 `~/.moyu/corpus/` 中真实可点击 URL（或显式标注 `[Synthetic Simulation]`）；",
                "   - 正文零内部 `Q#/E#` ID 泄漏。",
                f"2. 运行门禁直到通过：`moyu qgraph check-report --store {store_ref} --report {_fmt_cli_path(report_md_path)} --mode rediscover`",
                f"3. 回写中心节点：`moyu qgraph record --store {store_ref} --id {node_id} --gist '<=120字核心结论' --status verified --evidence E... --report-ref {report_rel}`",
                f"4. 按需渲染 HTML 简报：`moyu brief render --input {_fmt_cli_path(report_md_path)} --store {store_ref} --target standalone --out <brief.html>`",
            ])
        return prompt, timebox

    # Leaf / Up / Down / Fringe Investigator prompt
    if mode == "fast":
        prompt = "\n".join([
            f"# Node Investigator Prompt ({node_id} · {role} · fast)",
            f"子问题：{question}",
            f"上游：{rel_up} ｜ 下游：{rel_dn}",
            "",
            "## 执行契约",
            f'1. `moyu recall "{safe_q}"`（查本地 vault + 全局 `~/.moyu/corpus/` + `read_cache/index.jsonl`，禁止 `ls`/`glob` 原始缓存目录）。',
            f'2. 若不足，运行 `moyu search --objective "{safe_q}" --queries "<en_q1>" "<en_q2>" --sources web,github,hn,arxiv --save-store {store_ref} --question-id {node_id}`。',
            "3. 禁止递归分裂多个子代理（最多 0–1 个）。" + (" 如运行仿真须标 `[Synthetic Simulation]`。" if allow_sim else " 禁止写玩具仿真脚本。"),
            f"4. 写入简明结论到 `{node_md_path}`（头部附 `compile_meta` frontmatter）并调用 `moyu qgraph record --store {store_ref} --id {node_id} --gist '<=120字核心结论' --status verified --evidence E... --report-ref {report_rel}`。",
            "```yaml",
            frontmatter_block,
            "```",
        ])
    else:
        prompt = "\n".join([
            f"# Leaf Investigator Prompt ({node_id} · {role} · rediscover)",
            f"你负责问题树中的独立研究分支 **{node_id}**（角色：`{role}`）：「{question}」。",
            "请以第一性原理拆解该问题，严格区分「理论局限」「工程问题」和「实验缺陷」，并保持批判性视角（**相信问题可解，怀疑每一种解法**）。",
            "",
            f"## DAG 上下文与时间盒（总预算 {budget_min}m：检索 {retrieval_min}m / 批判分析 {analysis_min}m / 最后硬冻结写盘 {write_min}m）",
            f"- 上游依赖：{rel_up}",
            f"- 下游去向：{rel_dn}",
            "",
            "## 硬性检索与防爆炸契约",
            f'1. **Step 1（<100ms 复用本地知识与全局语料库）**：先运行 `moyu recall "{safe_q}"`（已同时覆盖 `~/.moyu/vault`、全局 `~/.moyu/corpus/` 与 `read_cache/index.jsonl`）。'
            "如查指定论文可运行 `moyu corpus search \"<arxiv_id or keyword>\"` 或 `moyu cache search \"<keyword>\"`；**严禁对 `read_cache/*.json` 执行 `ls`/`glob` 扫描！**",
            f'2. **Step 2（共享取证落盘）**：通过 `moyu search --objective "{safe_q}" --queries "<en_q1>" "<en_q2>" "<en_q3>" --sources web,github,hn,arxiv --save-store {store_ref} --question-id {node_id}` 检索并写回共享 `evidence.jsonl` 与全局 `~/.moyu/corpus/`（按需加 `--reuse-first` / `--fetch-fulltext`）；禁止绕过共享库裸调外部 `search_web`。',
            "3. **扇出上限**：当前节点本身已是并行问题树的一个分支——**禁止再递归派生 4–6 个子代理**（最多 0–1 个定向辅助代理）。",
            sim_rule,
            f"4. **硬冻结收束（最后 {write_min} 分钟立即停搜写盘）**：",
            f"   - 将本节点批判性分析写入 `{node_md_path}`（头部附下方 `compile_meta` frontmatter，正文包含：核心结论、第一性原理机制、`理论局限 / 工程问题 / 实验缺陷` 三分类、关键证据 URL 及待解分歧）。",
            "```yaml",
            frontmatter_block,
            "```",
            f"   - 执行 `moyu qgraph record --store {store_ref} --id {node_id} --gist '<=120字核心结论' --status verified --evidence E... --report-ref {report_rel}`（可选 `--discover` 挂载边缘问题）。",
        ])
    return prompt, timebox


def cmd_prompt(a) -> dict:
    store_dir = resolve_store_dir(a.store)
    _, parsed, rows = read_graph_and_nodes(store_dir)
    by_id = {r["id"]: r for r in rows if r.get("id") and not r.get("removed")}
    roles = {nid: by_id[nid]["role"] for nid in by_id if by_id[nid].get("role") in VALID_ROLES}
    if len(roles) < len(parsed["nodes"]):
        roles = infer_node_roles(parsed, prior_roles=roles)

    active_ids = [n["id"] for n in parsed["nodes"]]
    _, rediscover_waves = compute_execution_waves(parsed, roles, active_ids)
    flat_order = [nid for wave in rediscover_waves for nid in wave]

    incoming_map: dict[str, list[dict]] = {nid: [] for nid in active_ids}
    outgoing_map: dict[str, list[dict]] = {nid: [] for nid in active_ids}
    for e in parsed["edges"]:
        if e["from"] in outgoing_map and e["to"] in incoming_map:
            outgoing_map[e["from"]].append({"to": e["to"], "relation": e["label"], "dashed": e["dashed"]})
            incoming_map[e["to"]].append({"from": e["from"], "relation": e["label"], "dashed": e["dashed"]})

    node_arg = (a.node or "").strip()
    if node_arg:
        if node_arg not in parsed["node_map"]:
            raise core.Fail(
                f"question node {node_arg!r} not found in {GRAPH_FILE}",
                hint=f"available nodes: {active_ids}",
            )
        selected_ids = [node_arg]
    else:
        selected_ids = flat_order

    mode = a.mode or "rediscover"
    budget_min = max(5, int(a.budget_min))
    allow_sim = bool(a.allow_sim)

    prompts: list[dict] = []
    for nid in selected_ids:
        rec = by_id.get(nid) or {}
        question = rec.get("question") or parsed["node_map"][nid]["question"]
        role = roles.get(nid, "down")
        siblings = [x for x in active_ids if x != nid]
        text, timebox = _render_node_prompt(
            store_dir=store_dir,
            node_id=nid,
            question=question,
            role=role,
            mode=mode,
            budget_min=budget_min,
            allow_sim=allow_sim,
            sibling_ids=siblings,
            incoming=incoming_map.get(nid, []),
            outgoing=outgoing_map.get(nid, []),
        )
        prompts.append({
            "id": nid,
            "role": role,
            "question": question,
            "status": rec.get("status", "draft"),
            "mode": mode,
            "allow_sim": allow_sim,
            "timebox": timebox,
            "prompt": text,
        })

    store_ref = _fmt_cli_path(store_dir)
    if node_arg:
        return {
            "store": store_dir,
            "mode": mode,
            "allow_sim": allow_sim,
            "budget_min": budget_min,
            "rediscover_waves": rediscover_waves,
            "node": prompts[0],
            "prompt": prompts[0]["prompt"],
            "next": f"Execute prompt above, then record results with `moyu qgraph record --store {store_ref} --id {node_arg} ...`.",
        }

    return {
        "store": store_dir,
        "mode": mode,
        "allow_sim": allow_sim,
        "budget_min": budget_min,
        "rediscover_waves": rediscover_waves,
        "count": len(prompts),
        "prompts": prompts,
        "next": f"Run leaf waves in parallel first, then center synthesis last; gate report with `moyu qgraph check-report --store {store_ref} --mode {mode}`.",
    }


def _render_recompile_prompt(
    *,
    store_dir: str,
    node_id: str,
    question: str,
    role: str,
    mode: str,
    budget_min: int,
    sibling_ids: list[str],
    corpus_refs: list[str],
    existing_reports: list[str],
    incoming: list[dict],
    outgoing: list[dict],
) -> tuple[str, dict]:
    store_ref = _fmt_cli_path(store_dir)
    graph_slug = os.path.basename(os.path.abspath(store_dir))
    compiled_at = now_iso()
    report_rel = os.path.join(REPORTS_DIR, f"{node_id}.md")
    node_md_path = os.path.join(store_dir, report_rel)
    report_md_path = os.path.join(store_dir, REPORT_FILE)
    rel_up = ", ".join(f"{e['from']}({e['relation'] or '前置'})" for e in incoming) or "无"
    rel_dn = ", ".join(f"{e['to']}({e['relation'] or '下游'})" for e in outgoing) or "无"
    timebox = {
        "budget_min": budget_min,
        "retrieval_min": 0,
        "analysis_min": max(2, round(budget_min * 0.65)),
        "write_freeze_min": max(1, budget_min - max(2, round(budget_min * 0.65))),
    }
    frontmatter_block = "\n".join([
        "---",
        "compile_meta:",
        f"  graph_slug: {graph_slug}",
        f"  node_id: {node_id}",
        f"  mode: {mode}",
        f"  prompt_version: v2-recompile-{mode}",
        f"  compiled_at: {compiled_at}",
        "---",
    ])
    refs_str = ", ".join(corpus_refs[:16]) if corpus_refs else "（见 evidence.jsonl）"
    existing_str = ", ".join(existing_reports[:12]) if existing_reports else "（暂无）"
    triage_rule = (
        "严格区分「理论局限」「工程问题」和「实验缺陷」；保持「相信问题可解，怀疑每一种解法」的第一性原理批判视角。"
        if mode == "rediscover"
        else "结构清晰、结论先行、事实与推断分离。"
    )

    if role == "center":
        sib_str = ", ".join(sibling_ids) if sibling_ids else "（无子节点）"
        prompt = "\n".join([
            f"# Zero-Network Recompile Synthesis ({node_id} · {mode})",
            f"这是一个**零网络重编译**任务：严格基于既有问题树、证据库与全局语料库，重新编译「{question}」的最终研究报告。",
            triage_rule,
            "",
            "## 硬性零网络禁令",
            "- **严禁**调用 `moyu search`、`search_web` 或任何外部网络抓页接口！所有引用必须来自既有本地证据。",
            f"- 锚点输入：`graph.mmd`、`nodes.jsonl`、`evidence.jsonl`、既有节点报告（{existing_str}）以及全局 `~/.moyu/corpus/`（关联 `canon_id`：{refs_str}）。",
            f"- 取证命令仅限零网络：`moyu qgraph index --store {store_ref}`、`moyu search read --store {store_ref} --question-id <Q#> --goal \"<focus>\"`、`moyu corpus show <canon_id>`、`moyu corpus search \"<keyword>\"`。",
            "",
            "## DAG 上下文",
            f"- 中心问题：{node_id} — {question}（上游：{rel_up} ｜ 下游：{rel_dn} ｜ 子节点：{sib_str}）",
            "",
            "## 交付与校验门禁",
            f"1. 覆盖重写 `{report_md_path}` 并同步镜像到 `{node_md_path}`（可附 `compile_meta` frontmatter）。",
            "2. 要求：动态高差异对比表（禁用固定 `What | Why | How | Result` 列头）、正文零 `Q#/E#` ID 泄漏、所有数字与 URL 均在 `evidence.jsonl` 或 `~/.moyu/corpus/` 中可溯源。",
            f"3. 运行严格门禁：`moyu qgraph check-report --store {store_ref} --report {_fmt_cli_path(report_md_path)} --mode {mode} --strict-grounding`",
            f"4. 回写索引：`moyu qgraph record --store {store_ref} --id {node_id} --gist '<=120字结论' --status verified --report-ref {report_rel}`",
        ])
    else:
        prompt = "\n".join([
            f"# Zero-Network Node Recompile ({node_id} · {role} · {mode})",
            f"这是一个**零网络重编译**任务：严格基于既有本地证据重新编译分支 **{node_id}**（「{question}」）。",
            triage_rule,
            "",
            "## 硬性零网络禁令",
            "- **严禁**调用 `moyu search`、`search_web` 或任何外部网络抓页接口！",
            f"- 仅使用既有本地资产：`graph.mmd`、`nodes.jsonl`、`evidence.jsonl`（通过 `moyu search read --store {store_ref} --question-id {node_id} --goal \"<focus>\"`）、"
            f"以及全局 `~/.moyu/corpus/`（关联 `canon_id`：{refs_str}；用 `moyu corpus show <canon_id>` 读全文）。",
            f"- 上游依赖：{rel_up} ｜ 下游去向：{rel_dn}",
            "",
            "## 交付",
            f"1. 重写 `{node_md_path}`（头部附下方 `compile_meta` frontmatter，正文零 `Q#/E#` ID 泄漏，URL 仅引用既有证据）。",
            "```yaml",
            frontmatter_block,
            "```",
            f"2. 回写索引：`moyu qgraph record --store {store_ref} --id {node_id} --gist '<=120字结论' --status verified --report-ref {report_rel}`",
        ])
    return prompt, timebox


def _discover_existing_node_reports(store_dir: str) -> dict[str, str]:
    found: dict[str, str] = {}
    for subdir in (REPORTS_DIR, NODES_DIR, VIEWS_DIR):
        full_dir = os.path.join(store_dir, subdir)
        if not os.path.isdir(full_dir):
            continue
        try:
            names = sorted(os.listdir(full_dir))
        except OSError:
            continue
        for name in names:
            if not name.endswith(".md"):
                continue
            nid = name[:-3]
            if nid not in found:
                found[nid] = os.path.join(subdir, name)
    return found


def cmd_recompile(a) -> dict:
    store_dir = resolve_store_dir(a.store)
    _, parsed, rows = read_graph_and_nodes(store_dir)
    by_id = {r["id"]: r for r in rows if r.get("id") and not r.get("removed")}
    roles = {nid: by_id[nid]["role"] for nid in by_id if by_id[nid].get("role") in VALID_ROLES}
    if len(roles) < len(parsed["nodes"]):
        roles = infer_node_roles(parsed, prior_roles=roles)

    active_ids = [n["id"] for n in parsed["nodes"]]
    _, rediscover_waves = compute_execution_waves(parsed, roles, active_ids)
    flat_order = [nid for wave in rediscover_waves for nid in wave]

    incoming_map: dict[str, list[dict]] = {nid: [] for nid in active_ids}
    outgoing_map: dict[str, list[dict]] = {nid: [] for nid in active_ids}
    for e in parsed["edges"]:
        if e["from"] in outgoing_map and e["to"] in incoming_map:
            outgoing_map[e["from"]].append({"to": e["to"], "relation": e["label"], "dashed": e["dashed"]})
            incoming_map[e["to"]].append({"from": e["from"], "relation": e["label"], "dashed": e["dashed"]})

    ev_rows = read_jsonl(os.path.join(store_dir, EVIDENCE_FILE))
    ev_by_qid: dict[str, list[str]] = {}
    all_corpus_refs: list[str] = []
    for ev in ev_rows:
        cid = str(ev.get("canon_id") or "").strip() or core.canon_id_for_url(
            str(ev.get("canonical_url") or ev.get("url") or ""),
            key=str(ev.get("key") or ""),
        )
        if cid and cid not in all_corpus_refs:
            all_corpus_refs.append(cid)
        for qid in (ev.get("question_ids") or []):
            qkey = str(qid).strip()
            if qkey and cid:
                ev_by_qid.setdefault(qkey, [])
                if cid not in ev_by_qid[qkey]:
                    ev_by_qid[qkey].append(cid)

    existing_reports_map = _discover_existing_node_reports(store_dir)
    node_arg = (a.node or "").strip()
    if node_arg:
        if node_arg not in parsed["node_map"]:
            raise core.Fail(
                f"question node {node_arg!r} not found in {GRAPH_FILE}",
                hint=f"available nodes: {active_ids}",
            )
        selected_ids = [node_arg]
    else:
        selected_ids = flat_order

    mode = a.mode or "rediscover"
    budget_min = max(5, int(a.budget_min))

    prompts: list[dict] = []
    for nid in selected_ids:
        rec = by_id.get(nid) or {}
        question = rec.get("question") or parsed["node_map"][nid]["question"]
        role = roles.get(nid, "down")
        siblings = [x for x in active_ids if x != nid]
        node_refs = list(rec.get("source_refs") or [])
        for cid in (all_corpus_refs if role == "center" else ev_by_qid.get(nid, [])):
            if cid and cid not in node_refs:
                node_refs.append(cid)
        text, timebox = _render_recompile_prompt(
            store_dir=store_dir,
            node_id=nid,
            question=question,
            role=role,
            mode=mode,
            budget_min=budget_min,
            sibling_ids=siblings,
            corpus_refs=node_refs,
            existing_reports=sorted(existing_reports_map.values()),
            incoming=incoming_map.get(nid, []),
            outgoing=outgoing_map.get(nid, []),
        )
        prompts.append({
            "id": nid,
            "role": role,
            "question": question,
            "status": rec.get("status", "draft"),
            "mode": mode,
            "zero_network": True,
            "report_path": os.path.join(REPORTS_DIR, f"{nid}.md"),
            "corpus_refs": node_refs,
            "timebox": timebox,
            "prompt": text,
        })

    store_ref = _fmt_cli_path(store_dir)
    if node_arg:
        return {
            "store": store_dir,
            "mode": mode,
            "zero_network": True,
            "budget_min": budget_min,
            "rediscover_waves": rediscover_waves,
            "evidence_count": len(ev_rows),
            "corpus_refs": prompts[0]["corpus_refs"],
            "existing_reports": sorted(existing_reports_map.values()),
            "node": prompts[0],
            "prompt": prompts[0]["prompt"],
            "next": f"Execute zero-network recompile above and gate with `moyu qgraph check-report --store {store_ref} --mode {mode} --strict-grounding`.",
        }

    return {
        "store": store_dir,
        "mode": mode,
        "zero_network": True,
        "budget_min": budget_min,
        "rediscover_waves": rediscover_waves,
        "evidence_count": len(ev_rows),
        "corpus_refs": all_corpus_refs,
        "existing_reports": sorted(existing_reports_map.values()),
        "count": len(prompts),
        "prompts": prompts,
        "next": f"Recompile leaf reports into reports/<Q#>.md first, then center Q0 into report.md + reports/Q0.md, and verify with `moyu qgraph check-report --store {store_ref} --mode {mode} --strict-grounding`.",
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

    source_refs_in: list[str] = []
    for raw_ref in (getattr(a, "source_ref", None) or []):
        for part in str(raw_ref).split(","):
            tok = part.strip()
            if tok and tok not in source_refs_in:
                source_refs_in.append(tok)

    explicit_report_ref = (getattr(a, "report_ref", None) or "").strip()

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

        # Auto-resolve canonical source_refs from matched evidence.jsonl rows
        auto_source_refs: list[str] = list(source_refs_in)
        if ev_ids:
            ev_path = os.path.join(store_dir, EVIDENCE_FILE)
            ev_map = {
                str(er.get("evidence_id") or "").upper(): er
                for er in read_jsonl(ev_path)
                if er.get("evidence_id")
            }
            for eid in ev_ids:
                er = ev_map.get(eid)
                if not er:
                    continue
                cid = str(er.get("canon_id") or "").strip() or core.canon_id_for_url(
                    str(er.get("canonical_url") or er.get("url") or ""),
                    key=str(er.get("key") or ""),
                )
                if cid and cid not in auto_source_refs:
                    auto_source_refs.append(cid)

        default_report_rel = os.path.join(REPORTS_DIR, f"{target_id}.md")
        resolved_report_ref = explicit_report_ref or (
            default_report_rel if os.path.isfile(os.path.join(store_dir, default_report_rel)) else ""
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
            if auto_source_refs:
                rec["source_refs"] = auto_source_refs
            if resolved_report_ref:
                rec["report_ref"] = resolved_report_ref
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
            if auto_source_refs:
                existing_sr = list(rec.get("source_refs") or [])
                for sr in auto_source_refs:
                    if sr not in existing_sr:
                        existing_sr.append(sr)
                rec["source_refs"] = existing_sr
            if resolved_report_ref:
                rec["report_ref"] = resolved_report_ref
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

    remaining_pending = [
        r["id"] for r in rows
        if not r.get("removed") and (r.get("status") == "draft" or not r.get("answer_gist"))
    ]
    store_ref = _fmt_cli_path(store_dir)
    if remaining_pending:
        next_hint = f"Hydrate remaining {len(remaining_pending)} pending node(s): moyu qgraph plan --store {store_ref}"
    else:
        next_hint = f"All nodes hydrated. Emit vault index or verify report: moyu qgraph index --store {store_ref}"

    return {
        "store": store_dir,
        "node": by_id[target_id],
        "discovered_nodes": discovered_nodes,
        "next": next_hint,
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
        row_summary = {
            "id": nid,
            "role": role,
            "status": status,
            "question": q_text,
            "answer_gist": gist,
            "evidence_ids": ev_ids,
        }
        if rec and rec.get("source_refs"):
            row_summary["source_refs"] = list(rec["source_refs"])
        if rec and rec.get("report_ref"):
            row_summary["report_ref"] = str(rec["report_ref"])
        summary_rows.append(row_summary)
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

    store_ref = _fmt_cli_path(store_dir)
    pivot_id = parsed.get("pivot")
    if pivot_id:
        next_hint = (
            f'Drill down evidence: moyu search read --store {store_ref} --question-id <Q_id> --goal "<focus>" '
            f"or pivot on {pivot_id}: moyu qgraph pivot --store {store_ref} --node {pivot_id}"
        )
    else:
        next_hint = (
            f'Drill down evidence: moyu search read --store {store_ref} --question-id <Q_id> --goal "<focus>" '
            f"or verify report: moyu qgraph check-report --store {store_ref}"
        )

    return {
        "store": store_dir,
        "pivot_node": pivot_id,
        "nodes_total": len(summary_rows),
        "evidence_count": evidence_count,
        "chars": len(index_text),
        "max_chars": max_chars,
        "graph_mermaid": mermaid_src.strip(),
        "summary_lines": compact_lines,
        "nodes": summary_rows,
        "index_markdown": index_text,
        "next": next_hint,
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
    report_rel = os.path.join(REPORTS_DIR, f"{focal_id}.md")
    report_abs = os.path.join(store_dir, report_rel)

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

    store_ref = _fmt_cli_path(store_dir)
    return {
        "store": store_dir,
        "focal_node": focal_node,
        "bridge_edges": bridge_edges,
        "answered_questions": answered_questions,
        "view_path": view_rel,
        "view_abs_path": view_abs,
        "report_path": report_rel,
        "report_abs_path": report_abs,
        "chars": len(seed_markdown),
        "max_chars": max_chars,
        "seed_markdown": seed_markdown,
        "next": (
            f"Draft a focused local Mermaid subgraph around {focal_id} and merge back: "
            f"moyu qgraph merge-pivot --store {store_ref} --mermaid-file <pivot_sub.mmd>"
        ),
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


def _bilingual_concept_tokens(text: str) -> tuple[set[str], set[str]]:
    """Split text into `(specific_tokens, dampened_tokens)` with CN<->EN concept canonicalization."""
    raw = str(text or "")
    raw_lower = raw.lower()
    specific: set[str] = set()
    dampened: set[str] = set()

    for concept, triggers in BILINGUAL_CONCEPT_MAP:
        for trig in triggers:
            if trig in raw_lower:
                specific.add(f"c:{concept}")
                break

    # Mask generic CJK domain phrases before bigramming so boundary bigrams (e.g. 通用+优化 -> 用优) do not leak
    masked_cjk = raw
    cjk_dampen_phrases = sorted(
        (t for t in (DOMAIN_DAMPEN_TOKENS | GENERIC_STOPWORDS) if CJK_RUN_RE.search(t)),
        key=len,
        reverse=True,
    )
    for phrase in cjk_dampen_phrases:
        if phrase in masked_cjk:
            dampened.add(phrase)
            masked_cjk = masked_cjk.replace(phrase, " ")

    for tok in _concept_tokens(masked_cjk):
        if tok in DOMAIN_DAMPEN_TOKENS:
            dampened.add(tok)
        else:
            specific.add(tok)

    return specific, dampened


def _load_grounded_url_sets(store_dir: str, corpus_root_arg: str | None = None) -> tuple[set[str], set[str], int, int]:
    """Return `(canonical_urls, url_keys, evidence_count, corpus_count)` from vault `evidence.jsonl` + global corpus."""
    ev_path = os.path.join(store_dir, EVIDENCE_FILE)
    canon_urls: set[str] = set()
    url_keys: set[str] = set()
    rows = read_jsonl(ev_path) if os.path.isfile(ev_path) else []
    for rec in rows:
        for fld in ("canonical_url", "url"):
            val = str(rec.get(fld) or "").strip()
            if val:
                canon_urls.add(core.canon_url(val).lower())
                url_keys.add(core.url_id(val))
        for fld in ("key", "canon_id"):
            k = str(rec.get(fld) or "").strip()
            if k:
                url_keys.add(k)
        links = rec.get("links") if isinstance(rec.get("links"), dict) else {}
        for lval in links.values():
            vals = lval if isinstance(lval, list) else [lval]
            for lv in vals:
                if isinstance(lv, str) and lv.startswith("http"):
                    canon_urls.add(core.canon_url(lv).lower())
                    url_keys.add(core.url_id(lv))
    c_urls, c_keys, c_count = core.load_corpus_grounded_urls(corpus_root_arg)
    canon_urls.update(c_urls)
    url_keys.update(c_keys)
    return canon_urls, url_keys, len(rows), c_count


def _group_prose_units(scanned: list[tuple[int, str, bool]]) -> list[tuple[int, str, bool]]:
    """Group non-code Markdown lines into `(start_line, text, exempt)` units."""
    has_h2 = any((not code and line.startswith("## ")) for _, line, code in scanned)
    seen_h2 = False
    exempt_section = False
    units: list[tuple[int, str, bool]] = []
    buf: list[str] = []
    buf_start = 0
    buf_exempt = False

    def flush():
        nonlocal buf, buf_start, buf_exempt
        if buf:
            units.append((buf_start, " ".join(x.strip() for x in buf if x.strip()), buf_exempt))
            buf = []

    for line_no, line, code in scanned:
        if code:
            flush()
            continue
        stripped = line.strip()
        hm = re.match(r"^(#{1,6})\s+(.*)", line)
        if hm:
            flush()
            level = len(hm.group(1))
            if level >= 2:
                seen_h2 = True
            if level == 1:
                exempt_section = True
            else:
                exempt_section = bool(NO_CITE_SECTION_RE.search(hm.group(2)))
            continue
        if not stripped:
            flush()
            continue
        if TABLE_SEP_RE.match(line):
            flush()
            continue
        is_exempt_now = exempt_section or (has_h2 and not seen_h2)
        starts_unit = bool(re.match(r"^\s*(\||[-*+]\s|\d+[.)]\s)", line))
        if starts_unit:
            flush()
            buf = [line]
            buf_start = line_no
            buf_exempt = is_exempt_now
            if line.lstrip().startswith("|"):
                flush()
        else:
            if not buf:
                buf_start = line_no
                buf_exempt = is_exempt_now
            buf.append(line)
    flush()
    return units


def check_report(
    store_dir: str,
    report_path: str,
    *,
    strict_grounding: bool = False,
    mode: str = "standard",
    corpus_root_arg: str | None = None,
) -> dict:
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
    ungrounded_urls: list[str] = []
    uncited_numeric_units = 0
    unisolated_sim_units = 0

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

    # 1. URL Grounding Check against <store>/evidence.jsonl + global ~/.moyu/corpus/catalog.jsonl
    grounded_urls, grounded_keys, ev_count, corpus_count = _load_grounded_url_sets(store_dir, corpus_root_arg)
    if ev_count > 0 or corpus_count > 0 or strict_grounding:
        seen_ungrounded: set[str] = set()
        for line_no, line, code in scanned:
            if code:
                continue
            for raw_u in PROSE_URL_RE.findall(line):
                clean_u = raw_u.rstrip(".,;:!?，。；：！？\"'`”’」』】》）)")
                if not clean_u:
                    continue
                cu = core.canon_url(clean_u).lower()
                uk = core.url_id(clean_u)
                cid = core.canon_id_for_url(clean_u)
                if cu in grounded_urls or uk in grounded_keys or (cid and cid in grounded_keys):
                    continue
                if cu not in seen_ungrounded:
                    seen_ungrounded.add(cu)
                    ungrounded_urls.append(clean_u)
                    msg = f"line {line_no}: ungrounded URL not found in evidence.jsonl or global corpus: {clean_u}"
                    if strict_grounding:
                        errors.append(msg)
                    else:
                        warnings.append(msg)

    # 2. Uncited Numeric Claim Check & 3. Simulation Isolation Check
    prose_units = _group_prose_units(scanned)
    for start_line, unit_text, exempt in prose_units:
        has_sim_label = bool(SIM_LABEL_RE.search(unit_text))
        if SIM_CLAIM_RE.search(unit_text) and not has_sim_label:
            unisolated_sim_units += 1
            warnings.append(
                f"line {start_line}: simulation claim without [Synthetic Simulation] isolation label"
            )
        if exempt:
            continue
        if QUANT_METRIC_RE.search(unit_text):
            has_citation_link = bool(PROSE_URL_RE.search(unit_text) or "](" in unit_text)
            if not has_citation_link and not has_sim_label:
                uncited_numeric_units += 1
                warnings.append(
                    f"line {start_line}: uncited quantitative claim (add source URL or [Synthetic Simulation]): "
                    f"{trim_text(unit_text, 90)}"
                )

    # 4. Rediscovery Triage Advisory (--mode rediscover)
    prose_joined = "\n".join(prose_chunks)
    rediscovery_triage: dict | None = None
    if mode == "rediscover":
        t_ok = bool(TRIAGE_THEORY_RE.search(prose_joined))
        e_ok = bool(TRIAGE_ENG_RE.search(prose_joined))
        x_ok = bool(TRIAGE_EXP_RE.search(prose_joined))
        covered = sum((t_ok, e_ok, x_ok))
        rediscovery_triage = {
            "theoretical_limits": t_ok,
            "engineering_issues": e_ok,
            "experimental_flaws": x_ok,
            "covered": covered,
            "total": 3,
        }
        missing_labels = [
            label
            for flag, label in (
                (t_ok, "理论局限"),
                (e_ok, "工程问题"),
                (x_ok, "实验缺陷"),
            )
            if not flag
        ]
        if missing_labels:
            warnings.append(
                f"rediscover triage missing: {', '.join(missing_labels)} "
                "(explicitly separate 理论局限 / 工程问题 / 实验缺陷)"
            )

    # Check coverage of verified nodes from nodes.jsonl (only for full reports, not focal views/ or leaf reports/)
    nodes_path = os.path.join(store_dir, NODES_FILE)
    verified_nodes: list[dict] = []
    skipped_nodes: list[str] = []
    abs_report = os.path.abspath(report_path)
    parent_dir_name = os.path.basename(os.path.dirname(abs_report))
    report_stem = os.path.splitext(os.path.basename(abs_report))[0]
    rows_for_role = read_jsonl(nodes_path) if os.path.isfile(nodes_path) else []
    center_node_ids = {
        str(r.get("id")) for r in rows_for_role
        if not r.get("removed") and r.get("role") == "center" and r.get("id")
    }
    is_view_file = (
        parent_dir_name in (VIEWS_DIR, NODES_DIR)
        or (parent_dir_name == REPORTS_DIR and report_stem not in center_node_ids and report_stem != "Q0")
    )
    if os.path.isfile(nodes_path):
        rows = rows_for_role
        verified_nodes = [
            r for r in rows
            if not r.get("removed") and r.get("status") == "verified"
        ]
        if verified_nodes and not is_view_file:
            report_tokens = _concept_tokens(prose_joined)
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

    store_ref = _fmt_cli_path(store_dir)
    abs_report = os.path.abspath(report_path)
    report_ref = _fmt_cli_path(abs_report)
    if errors:
        next_hint = f"Fix the {len(errors)} hygiene error(s) above and re-run: moyu qgraph check-report --store {store_ref} --report {report_ref}"
    else:
        next_hint = (
            f"Report passed hygiene checks. Render HTML brief: "
            f"moyu brief render --input {report_ref} --store {store_ref} --target standalone --out <brief.html>"
        )

    out = {
        "store": store_dir,
        "report": abs_report,
        "mode": mode,
        "strict_grounding": strict_grounding,
        "ok": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
        "stats": {
            "leaked_q_ids": leaked_q_count,
            "leaked_e_ids": leaked_e_count,
            "wwhr_tables": wwhr_tables,
            "wwhr_bullets": wwhr_bullets,
            "ungrounded_urls": len(ungrounded_urls),
            "uncited_numeric_units": uncited_numeric_units,
            "unisolated_simulation_units": unisolated_sim_units,
            "verified_nodes": len(verified_nodes),
            "potentially_skipped_nodes": len(skipped_nodes),
        },
        "next": next_hint,
    }
    if ungrounded_urls:
        out["ungrounded_urls"] = ungrounded_urls[:20]
    if rediscovery_triage is not None:
        out["rediscovery_triage"] = rediscovery_triage
    return out


def cmd_check_report(a) -> dict:
    store_dir = resolve_store_dir(a.store)
    report_path = (
        os.path.abspath(os.path.expanduser(a.report))
        if a.report
        else os.path.join(store_dir, REPORT_FILE)
    )
    return check_report(
        store_dir,
        report_path,
        strict_grounding=bool(getattr(a, "strict_grounding", False)),
        mode=getattr(a, "mode", "standard") or "standard",
        corpus_root_arg=getattr(a, "corpus_root", None),
    )


# ---------------------------------------------------------------- vaults, focus & cross-vault reuse-check

def _iso_from_mtime(path: str) -> str:
    try:
        ts = os.path.getmtime(path)
        return dt.datetime.fromtimestamp(ts).astimezone().isoformat(timespec="seconds")
    except OSError:
        return ""


def extract_vault_title(store_dir: str, parsed: dict | None = None, rows: list[dict] | None = None) -> str:
    report_path = os.path.join(store_dir, REPORT_FILE)
    if os.path.isfile(report_path):
        try:
            with open(report_path, encoding="utf-8") as f:
                for line in f:
                    s = line.strip()
                    if s.startswith("# ") and len(s) > 2:
                        return s[2:].strip()
        except OSError:
            pass

    if parsed:
        roles = infer_node_roles(parsed)
        by_id = {r["id"]: r for r in (rows or []) if r.get("id") and not r.get("removed")}
        for n in parsed.get("nodes") or []:
            if roles.get(n["id"]) == "center":
                rec = by_id.get(n["id"])
                return (rec.get("question") if rec and rec.get("question") else n["question"]).strip()
        if parsed.get("nodes"):
            first = parsed["nodes"][0]
            rec = by_id.get(first["id"])
            return (rec.get("question") if rec and rec.get("question") else first["question"]).strip()

    return os.path.basename(os.path.abspath(store_dir))


def discover_vault_dirs(vault_root: str) -> list[str]:
    root = os.path.abspath(os.path.expanduser(vault_root))
    if not os.path.isdir(root):
        return []
    found: list[str] = []
    try:
        entries = sorted(os.listdir(root))
    except OSError:
        return []
    for name in entries:
        if name.startswith("."):
            continue
        candidate = os.path.join(root, name)
        if os.path.isdir(candidate) and os.path.isfile(os.path.join(candidate, GRAPH_FILE)):
            found.append(os.path.abspath(candidate))
    return found


def summarize_vault(vault_dir: str) -> dict:
    slug = os.path.basename(vault_dir)
    graph_path = os.path.join(vault_dir, GRAPH_FILE)
    nodes_path = os.path.join(vault_dir, NODES_FILE)
    ev_path = os.path.join(vault_dir, EVIDENCE_FILE)
    meta_path = os.path.join(vault_dir, META_FILE)
    report_path = os.path.join(vault_dir, REPORT_FILE)

    parsed = None
    try:
        with open(graph_path, encoding="utf-8") as f:
            parsed = parse_flowchart(f.read())
    except Exception as e:  # noqa: BLE001
        core.warn(f"vault {slug}: failed to parse {GRAPH_FILE}: {e}")

    rows = read_jsonl(nodes_path)
    active_rows = [r for r in rows if r.get("id") and not r.get("removed")]
    by_id = {r["id"]: r for r in active_rows}

    if parsed:
        prior_roles = {nid: r.get("role", "") for nid, r in by_id.items()}
        roles = infer_node_roles(parsed, prior_roles=prior_roles)
        active_ids = [n["id"] for n in parsed["nodes"]]
        nodes_count = len(active_ids)
        verified_count = sum(1 for nid in active_ids if (by_id.get(nid) or {}).get("status") == "verified")
        fringe_count = sum(1 for nid in active_ids if roles.get(nid) == "fringe")
    else:
        nodes_count = len(active_rows)
        verified_count = sum(1 for r in active_rows if r.get("status") == "verified")
        fringe_count = sum(1 for r in active_rows if r.get("role") == "fringe")

    evidence_rows = read_jsonl(ev_path)
    evidence_count = len(evidence_rows)
    reused_count = sum(1 for r in evidence_rows if r.get("reused_from_vault"))

    meta = read_meta(vault_dir)
    pivot_history = meta.get("pivot_history") if isinstance(meta.get("pivot_history"), list) else []
    pivot_count = len(pivot_history)

    timestamps: list[str] = []
    if isinstance(meta.get("updated_at"), str) and meta["updated_at"]:
        timestamps.append(meta["updated_at"])
    for ph in pivot_history:
        if isinstance(ph, dict) and ph.get("merged_at"):
            timestamps.append(str(ph["merged_at"]))
    for r in active_rows:
        if r.get("updated_at"):
            timestamps.append(str(r["updated_at"]))
    for ev in evidence_rows:
        if ev.get("last_seen"):
            timestamps.append(str(ev["last_seen"]))
    for fp in (graph_path, nodes_path, ev_path, meta_path, report_path):
        if os.path.isfile(fp):
            mt = _iso_from_mtime(fp)
            if mt:
                timestamps.append(mt)
    updated_at = max(timestamps) if timestamps else ""

    return {
        "slug": slug,
        "title": extract_vault_title(vault_dir, parsed=parsed, rows=active_rows),
        "nodes_count": nodes_count,
        "verified_count": verified_count,
        "fringe_count": fringe_count,
        "evidence_count": evidence_count,
        "reused_count": reused_count,
        "pivot_count": pivot_count,
        "updated_at": updated_at,
        "path": os.path.abspath(vault_dir),
    }


def cmd_vaults(a) -> dict:
    vault_root = default_vault_root(getattr(a, "vault_root", None))
    dirs = discover_vault_dirs(vault_root)
    vaults = [summarize_vault(d) for d in dirs]
    vaults.sort(key=lambda v: (v.get("updated_at") or "", v.get("slug") or ""), reverse=True)
    if vaults:
        top_ref = _fmt_cli_path(vaults[0]["path"])
        next_hint = f'Recall across vaults with `moyu recall "<query>"` or inspect latest vault: moyu qgraph index --store {top_ref}'
    else:
        next_hint = "No vaults found yet. Load the question-graph playbook: moyu playbook get question-graph"

    return {
        "vault_root": vault_root,
        "count": len(vaults),
        "vaults": vaults,
        "next": next_hint,
    }


def build_focused_mermaid(parsed: dict, focal_id: str, depth: int = 1) -> dict:
    node_map = parsed["node_map"]
    if focal_id not in node_map:
        raise core.Fail(
            f"focus node {focal_id!r} not found in {GRAPH_FILE}",
            hint=f"available nodes: {[n['id'] for n in parsed['nodes']]}",
        )
    hops = max(1, min(2, int(depth)))

    adj: dict[str, set[str]] = {n["id"]: set() for n in parsed["nodes"]}
    for e in parsed["edges"]:
        u, v = e["from"], e["to"]
        if u in adj and v in adj:
            adj[u].add(v)
            adj[v].add(u)

    visited: set[str] = {focal_id}
    frontier: deque[tuple[str, int]] = deque([(focal_id, 0)])
    while frontier:
        cur, dist = frontier.popleft()
        if dist >= hops:
            continue
        for nxt in adj.get(cur, ()):
            if nxt not in visited:
                visited.add(nxt)
                frontier.append((nxt, dist + 1))

    focused_nodes = [n for n in parsed["nodes"] if n["id"] in visited]
    focused_ids = [n["id"] for n in focused_nodes]

    lines: list[str] = ["flowchart TD"]
    pivot_id = parsed.get("pivot")
    included_pivot = pivot_id if (pivot_id and pivot_id in visited) else None
    if included_pivot:
        lines.append(f"  %% PIVOT: {included_pivot}")

    for n in focused_nodes:
        opener = n.get("open") or "["
        closer = n.get("close") or "]"
        lines.append(f"  {n['id']}{opener}{encode_label(n['label'])}{closer}")

    seen_edges: set[tuple[str, str, bool, str]] = set()
    for e in parsed["edges"]:
        u, v = e["from"], e["to"]
        if u in visited and v in visited:
            key = (u, v, bool(e["dashed"]), e["label"])
            if key in seen_edges:
                continue
            seen_edges.add(key)
            arrow = "-.->" if e["dashed"] else "-->"
            edge_op = f"{arrow}|{encode_label(e['label'])}|" if e["label"] else arrow
            lines.append(f"  {u} {edge_op} {v}")

    focused_mermaid = "\n".join(lines) + "\n"
    # Self-verify generated Mermaid is valid
    parse_flowchart(focused_mermaid)

    total_nodes = len(parsed["nodes"])
    return {
        "focal_node": focal_id,
        "depth": hops,
        "focused_node_ids": focused_ids,
        "focused_count": len(focused_ids),
        "total_nodes": total_nodes,
        "hidden_nodes_count": total_nodes - len(focused_ids),
        "pivot_node": included_pivot,
        "mermaid": focused_mermaid,
    }


def cmd_focus(a) -> dict:
    store_dir = resolve_store_dir(a.store)
    _, parsed, _ = read_graph_and_nodes(store_dir)
    focal_id = (a.node or "").strip() or parsed.get("pivot")
    if not focal_id:
        raise core.Fail(
            "no focus node specified and no `%% PIVOT: <nodeId>` marker found in graph.mmd",
            hint="pass --node <Q_id>",
        )
    res = build_focused_mermaid(parsed, focal_id, depth=a.depth)
    return {
        "store": store_dir,
        **res,
        "next": "Render this focused subgraph via `moyu pele render --file <focused.mmd> --format orca-html --out <out.html>`.",
    }


def _reuse_overlap_score(query_text: str, doc_text: str, title: str = "") -> tuple[float, int, float]:
    q_spec, q_damp = _bilingual_concept_tokens(query_text)
    if not q_spec:
        return 0.0, 0, 0.0
    d_spec, d_damp = _bilingual_concept_tokens(doc_text)
    if not d_spec:
        return 0.0, 0, 0.0
    spec_overlap = q_spec & d_spec
    if not spec_overlap:
        return 0.0, 0, 0.0
    damp_hits = len(q_damp & d_damp)
    coverage = len(spec_overlap) / max(1, len(q_spec))
    t_spec, _ = _bilingual_concept_tokens(title) if title else (set(), set())
    title_hits = len(q_spec & t_spec)
    score = (
        len(spec_overlap) * 1.4
        + coverage * 4.5
        + title_hits * 1.5
        + min(damp_hits, 3) * 0.15
    )
    return round(score, 3), len(spec_overlap), round(coverage, 3)


def cmd_reuse_check(a) -> dict:
    store_dir = resolve_store_dir(a.store)
    vault_root = default_vault_root(getattr(a, "vault_root", None))
    _, parsed, rows = read_graph_and_nodes(store_dir)
    by_id = {r["id"]: r for r in rows if r.get("id") and not r.get("removed")}

    wanted_qids: set[str] = set()
    for raw_q in (getattr(a, "question_id", None) or []):
        for part in str(raw_q).split(","):
            p = part.strip()
            if p:
                wanted_qids.add(p)

    target_questions: list[dict] = []
    for n in parsed["nodes"]:
        nid = n["id"]
        if wanted_qids and nid not in wanted_qids:
            continue
        rec = by_id.get(nid) or {}
        target_questions.append({
            "id": nid,
            "question": rec.get("question") or n["question"],
            "status": rec.get("status", "draft"),
        })

    if wanted_qids and not target_questions:
        raise core.Fail(
            f"question_id(s) {sorted(wanted_qids)} not found in {GRAPH_FILE}",
            hint=f"available nodes: {[n['id'] for n in parsed['nodes']]}",
        )

    existing_urls: set[str] = set()
    for rec in read_jsonl(os.path.join(store_dir, EVIDENCE_FILE)):
        cu = (rec.get("canonical_url") or rec.get("url") or "").strip().lower()
        if cu:
            existing_urls.add(cu)

    target_real = os.path.realpath(store_dir)
    other_vaults = [
        d for d in discover_vault_dirs(vault_root)
        if os.path.realpath(d) != target_real
    ]

    reusable_questions: list[dict] = []
    ev_best_by_key: dict[tuple[str, str, str], dict] = {}

    def _upsert_reusable_ev(entry: dict) -> None:
        key = (
            entry["target_question_id"],
            entry["source_vault"],
            str(entry.get("source_evidence_id") or entry.get("canonical_url") or ""),
        )
        prev = ev_best_by_key.get(key)
        if prev is None or entry["score"] > prev["score"]:
            ev_best_by_key[key] = entry

    for vdir in other_vaults:
        slug = os.path.basename(vdir)
        prior_nodes = [
            r for r in read_jsonl(os.path.join(vdir, NODES_FILE))
            if not r.get("removed") and r.get("status") in ("verified", "contested") and r.get("answer_gist")
        ]
        prior_evidence = read_jsonl(os.path.join(vdir, EVIDENCE_FILE))
        ev_by_id = {
            str(pev.get("evidence_id") or "").upper(): pev
            for pev in prior_evidence
            if pev.get("evidence_id")
        }

        for tq in target_questions:
            q_text = tq["question"]
            q_spec, _ = _bilingual_concept_tokens(q_text)
            min_hits = 1 if len(q_spec) <= 2 else 2

            for pn in prior_nodes:
                doc = f"{pn.get('question', '')} {pn.get('answer_gist', '')}"
                score, hits, cov = _reuse_overlap_score(q_text, doc, title=pn.get("question", ""))
                passes_node = (
                    (hits >= 2 and (cov >= 0.25 or hits >= 3) and score >= 3.2)
                    or (min_hits == 1 and hits >= 1 and cov >= 0.5 and score >= 3.2)
                )
                if passes_node:
                    reusable_questions.append({
                        "target_question_id": tq["id"],
                        "target_question": q_text,
                        "source_vault": slug,
                        "source_question_id": pn.get("id"),
                        "source_question": pn.get("question", ""),
                        "status": pn.get("status"),
                        "answer_gist": pn.get("answer_gist", ""),
                        "evidence_ids": list(pn.get("evidence_ids") or []),
                        "score": score,
                        "coverage": cov,
                    })
                    # Follow matched node -> linked evidence_ids so CN questions surface linked EN papers
                    for eid in (pn.get("evidence_ids") or []):
                        linked_ev = ev_by_id.get(str(eid).upper())
                        if not linked_ev:
                            continue
                        cu = (linked_ev.get("canonical_url") or linked_ev.get("url") or "").strip()
                        _upsert_reusable_ev({
                            "target_question_id": tq["id"],
                            "source_vault": slug,
                            "source_evidence_id": linked_ev.get("evidence_id"),
                            "linked_via_question_id": pn.get("id"),
                            "title": str(linked_ev.get("title") or ""),
                            "canonical_url": cu,
                            "already_in_store": cu.lower() in existing_urls,
                            "score": round(score * 0.95, 3),
                            "coverage": cov,
                            "snippet": trim_text(str(linked_ev.get("raw_text") or ""), 220),
                        })

            for pev in prior_evidence:
                title = str(pev.get("title") or "")
                raw_text = str(pev.get("raw_text") or "")
                objs = " ".join(str(x) for x in (pev.get("objectives") or []))
                doc = f"{title} {objs} {raw_text[:1500]}"
                score, hits, cov = _reuse_overlap_score(q_text, doc, title=title)
                passes_ev = (
                    (hits >= 2 and (cov >= 0.25 or hits >= 3) and score >= 3.2)
                    or (min_hits == 1 and hits >= 1 and cov >= 0.5 and score >= 3.2)
                )
                if passes_ev:
                    cu = (pev.get("canonical_url") or pev.get("url") or "").strip()
                    _upsert_reusable_ev({
                        "target_question_id": tq["id"],
                        "source_vault": slug,
                        "source_evidence_id": pev.get("evidence_id"),
                        "title": title,
                        "canonical_url": cu,
                        "already_in_store": cu.lower() in existing_urls,
                        "score": score,
                        "coverage": cov,
                        "snippet": trim_text(raw_text, 220),
                    })

    reusable_evidence = list(ev_best_by_key.values())
    reusable_questions.sort(key=lambda x: (-x["score"], x["source_vault"], x["source_question_id"] or ""))
    reusable_evidence.sort(key=lambda x: (-x["score"], x["source_vault"], x["source_evidence_id"] or ""))

    store_ref = _fmt_cli_path(store_dir)
    if reusable_questions or reusable_evidence:
        next_hint = f"Reuse matching findings above, then hydrate remaining gaps: moyu qgraph plan --store {store_ref}"
    else:
        next_hint = f"No cross-vault overlap found; hydrate nodes via: moyu qgraph plan --store {store_ref}"

    return {
        "store": store_dir,
        "vault_root": vault_root,
        "scanned_vaults": [os.path.basename(d) for d in other_vaults],
        "checked_questions": [tq["id"] for tq in target_questions],
        "reusable_questions": reusable_questions[:20],
        "reusable_evidence": reusable_evidence[:25],
        "summary": {
            "scanned_vaults_count": len(other_vaults),
            "reusable_questions_count": len(reusable_questions),
            "reusable_evidence_count": len(reusable_evidence),
        },
        "next": next_hint,
    }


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

    pl = sub.add_parser("plan", help="compute topological execution plan & parallel waves over unhydrated question nodes")
    pl.add_argument("--store", required=True, help="vault directory")
    pl.add_argument("--include-all", action="store_true", help="include already hydrated nodes in targets")

    pr = sub.add_parser("prompt", help="emit DAG-scoped rediscovery or fast prompts for leaf/center nodes")
    pr.add_argument("--store", required=True, help="vault directory")
    pr.add_argument("--node", help="single target question node ID (e.g. Q0 or Q1)")
    pr.add_argument("--all", action="store_true", help="emit prompts for all active nodes in rediscover_waves order")
    pr.add_argument("--mode", choices=("rediscover", "fast"), default="rediscover", help="prompt mode (default: rediscover)")
    pr.add_argument("--budget-min", type=int, default=35, help="node timebox budget in minutes (default: 35)")
    pr.add_argument("--allow-sim", action="store_true", help="allow isolated [Synthetic Simulation] scripts")
    pr.add_argument("--json", action="store_true", help="explicit JSON output (stdout is JSON by default)")

    rp = sub.add_parser("recompile", help="emit zero-network recompilation prompt anchored on vault + global corpus")
    rp.add_argument("--store", required=True, help="vault directory")
    rp.add_argument("--node", help="single target question node ID (e.g. Q0 or Q1)")
    rp.add_argument("--all", action="store_true", help="emit recompile prompts for all active nodes in rediscover_waves order")
    rp.add_argument("--mode", choices=("rediscover", "fast"), default="rediscover", help="recompile mode (default: rediscover)")
    rp.add_argument("--budget-min", type=int, default=35, help="node timebox budget in minutes (default: 35)")
    rp.add_argument("--corpus-root", help="global corpus root override (default: MOYU_CORPUS_ROOT or ~/.moyu/corpus)")
    rp.add_argument("--json", action="store_true", help="explicit JSON output (stdout is JSON by default)")

    rc = sub.add_parser("record", help="record concise gist, status, evidence_ids, optional source_refs/report_ref, and fringe question")
    rc.add_argument("--store", required=True, help="vault directory")
    rc.add_argument("--id", required=True, help="question node ID (e.g. Q1)")
    rc.add_argument("--gist", required=True, help="concise core conclusion (<=120 chars recommended)")
    rc.add_argument("--status", required=True, choices=VALID_STATUSES[1:], help="verified | contested | gap")
    rc.add_argument("--evidence", nargs="+", action="extend", default=[], help="evidence IDs from evidence.jsonl (e.g. E01 E02)")
    rc.add_argument("--source-ref", nargs="+", action="extend", default=[], help="canonical corpus IDs (e.g. arxiv:2606.26479)")
    rc.add_argument("--report-ref", help="relative node report path (e.g. reports/Q1.md)")
    rc.add_argument("--discover", action="append", default=[], help="append newly discovered fringe question node")
    rc.add_argument("--discover-edge", default="检索新发现", help="dashed edge label for --discover node")

    ix = sub.add_parser("index", help="emit compact Agent-facing long-term retrieval index")
    ix.add_argument("--store", required=True, help="vault directory")
    ix.add_argument("--max-chars", type=int, default=DEFAULT_INDEX_MAX_CHARS, help=f"max index char budget (default: {DEFAULT_INDEX_MAX_CHARS})")

    pv = sub.add_parser("pivot", help="emit O(1) 1-hop seed payload for --node or auto-detected %%%% PIVOT:")
    pv.add_argument("--store", required=True, help="vault directory")
    pv.add_argument("--node", help="explicit focal node ID (defaults to %%%% PIVOT: marker in graph.mmd)")
    pv.add_argument("--max-chars", type=int, default=DEFAULT_PIVOT_MAX_CHARS, help=f"max seed markdown char budget (default: {DEFAULT_PIVOT_MAX_CHARS})")

    cr = sub.add_parser("check-report", help="hygiene, URL-grounding, numeric-claim & triage check on report.md or views/*.md")
    cr.add_argument("--store", required=True, help="vault directory")
    cr.add_argument("--report", help="path to Markdown report (default: <store>/report.md)")
    cr.add_argument("--strict-grounding", action="store_true", help="promote ungrounded URLs from warnings to hard errors")
    cr.add_argument("--mode", choices=("standard", "rediscover"), default="standard", help="enable rediscovery 3-way triage advisory")
    cr.add_argument("--corpus-root", help="global corpus root override (default: MOYU_CORPUS_ROOT or ~/.moyu/corpus)")

    vl = sub.add_parser("vaults", help="list all question-graph vaults under --vault-root (default: MOYU_VAULT_ROOT or ~/.moyu/vault)")
    vl.add_argument("--vault-root", help="root directory containing vault subdirectories (default: MOYU_VAULT_ROOT or ~/.moyu/vault)")

    fc = sub.add_parser("focus", help="extract a standalone N-hop focused flowchart TD subgraph around --node")
    fc.add_argument("--store", required=True, help="vault directory")
    fc.add_argument("--node", help="focal node ID (defaults to %%%% PIVOT: marker in graph.mmd)")
    fc.add_argument("--depth", type=int, default=1, choices=[1, 2], help="hop radius around --node (1 or 2; default: 1)")

    rc_chk = sub.add_parser("reuse-check", help="zero-network preview of reusable prior questions & evidence across vaults")
    rc_chk.add_argument("--store", required=True, help="target vault directory")
    rc_chk.add_argument("--vault-root", help="root directory containing prior vaults (default: MOYU_VAULT_ROOT or ~/.moyu/vault)")
    rc_chk.add_argument("--question-id", nargs="+", action="extend", default=[], help="optional question ID(s) to check (e.g. Q1)")

    return p


COMMANDS = {
    "sync": cmd_sync,
    "merge-pivot": cmd_merge_pivot,
    "plan": cmd_plan,
    "prompt": cmd_prompt,
    "recompile": cmd_recompile,
    "record": cmd_record,
    "index": cmd_index,
    "pivot": cmd_pivot,
    "check-report": cmd_check_report,
    "vaults": cmd_vaults,
    "focus": cmd_focus,
    "reuse-check": cmd_reuse_check,
}


def _qgraph_fix_hint(command: str | None) -> str:
    fixes = {
        "sync": "moyu qgraph sync --store <vault_dir> --mermaid-file <graph.mmd>",
        "merge-pivot": "moyu qgraph merge-pivot --store <vault_dir> --mermaid-file <sub.mmd>",
        "plan": "moyu qgraph plan --store <vault_dir>",
        "prompt": "moyu qgraph prompt --store <vault_dir> --mode rediscover",
        "recompile": "moyu qgraph recompile --store <vault_dir> --mode rediscover",
        "record": 'moyu qgraph record --store <vault_dir> --id Q1 --gist "<=120c>" --status verified --evidence E01',
        "index": "moyu qgraph index --store <vault_dir>",
        "pivot": "moyu qgraph pivot --store <vault_dir> [--node Q2]",
        "check-report": "moyu qgraph check-report --store <vault_dir> --report <vault_dir>/report.md",
        "vaults": "moyu qgraph vaults [--vault-root ~/.moyu/vault]",
        "focus": "moyu qgraph focus --store <vault_dir> --node Q1 --depth 1",
        "reuse-check": "moyu qgraph reuse-check --store <vault_dir>",
    }
    return fixes.get(command or "", "moyu qgraph sync --store <vault_dir> --mermaid-file <graph.mmd>")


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
        cmd_name = getattr(a, "command", command)
        out = {
            "ok": False,
            "command": cmd_name,
            "error": str(e),
            "hint": e.hint,
            "fix": e.fix or _qgraph_fix_hint(cmd_name),
        }
        code = 2
    except Exception as e:  # noqa: BLE001
        cmd_name = getattr(a, "command", command)
        out = {
            "ok": False,
            "command": cmd_name,
            "error": f"{type(e).__name__}: {e}",
            "hint": "unexpected failure in ops/qgraph.py",
            "fix": _qgraph_fix_hint(cmd_name),
        }
        code = 2

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return code


if __name__ == "__main__":
    sys.exit(main())

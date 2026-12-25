#!/usr/bin/env python3
"""Hourglass Multi-Source Quick Research operator (`search` & `read` / `drill-down`).

Single-command concurrent retrieval across Parallel, Exa, GitHub, Hacker News,
and optional arXiv/alphaXiv using stdlib ThreadPoolExecutor (zero LLM calls).
Provides:
- Per-channel hard timeout circuit-breaker (degrades timed-out channels to warnings)
- URL canonicalization, cross-source deduplication, and Reciprocal Rank Fusion (RRF)
- Objective-anchored verbatim extractive snippet trimming (never LLM-rewritten)
- Top-3 GitHub live metadata + README auto-verification via ops/eng.py logic
- Strict stdout character budget cap (~10,000 chars / ~2,500 tokens default)
- Persistent deduplicated JSONL evidence store (--save-store / --question-id)
- Zero-network verbatim drill-down (`read` / `drill-down --store ...`)
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import datetime as dt
import fcntl
import functools
import html
import json
import os
import re
import sys
import time
import urllib.parse
import xml.etree.ElementTree as ET
from types import SimpleNamespace

_OPS_DIR = os.path.dirname(os.path.abspath(__file__))
if _OPS_DIR not in sys.path:
    sys.path.insert(0, _OPS_DIR)

import _core as core
import alphaxiv as alphaxiv_op
import eng as eng_op
import web as web_op

for _reuse_field in ("reused_from_vault", "reused_from_evidence_id", "cache_hit", "read_cache_sha256"):
    if _reuse_field not in core.ITEM_ORDER:
        core.ITEM_ORDER = (*core.ITEM_ORDER, _reuse_field)

DEFAULT_SOURCES = "web,github,hn"
DEFAULT_TIMEOUT = 8.0
DEFAULT_TOP = 10
DEFAULT_MAX_CHARS = 10000
DEFAULT_READ_MAX_CHARS = 4000
DEFAULT_REUSE_THRESHOLD = 4.0
MAX_QUERIES = 4
RRF_K = 60
ARXIV_API = "https://export.arxiv.org/api/query"
DEFAULT_VAULT_ROOT_PATH = os.path.join("~", ".moyu", "vault")
MAX_REUSED_SEMANTIC = 5

EXTRA_TRACKING = re.compile(
    r"^(utm_\w+|ref|ref_src|ref_url|fbclid|gclid|msclkid|yclid|mc_cid|mc_eid|igshid|si|spm|source)$",
    re.I,
)
GITHUB_REPO_RE = re.compile(
    r"^https?://(?:www\.)?github\.com/([\w.-]+)/([\w.-]+?)(?:\.git)?/?$",
    re.I,
)
CJK_RE = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
ASCII_TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9_.+#/-]{1,}", re.I)
SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?。！？])\s+|\n+")

STOPWORDS = frozenset({
    "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
    "have", "has", "had", "not", "but", "you", "your", "can", "will", "how",
    "what", "why", "when", "where", "which", "who", "into", "about", "over",
    "under", "between", "through", "does", "did", "using", "used", "use",
    "best", "compare", "comparison", "versus", "vs", "than", "then", "also",
    "more", "most", "some", "such", "only", "very", "just", "all", "any",
    "its", "their", "our", "out", "off", "per", "via", "new", "top",
})

VALID_SOURCES = frozenset({"web", "parallel", "exa", "github", "hn", "arxiv", "alphaxiv", "hf"})
_HAD_TIMEOUT = False


# ---------------------------------------------------------------- canonicalization & tokenization

def canonicalize_url(url: str) -> str:
    """Normalize scheme, host, trailing slash, tracking params, and GitHub repo casing."""
    raw = (url or "").strip()
    if not raw:
        return ""
    if not re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", raw):
        raw = "https://" + raw
    s = urllib.parse.urlsplit(raw)
    host = (s.hostname or "").lower()
    if host.startswith("www."):
        host = host[4:]
    if s.port and s.port not in (80, 443):
        host = f"{host}:{s.port}"
    scheme = "https" if s.scheme.lower() in ("http", "https") else s.scheme.lower()
    path = s.path.rstrip("/")

    # Normalize GitHub root repository URLs (case-insensitive owner/repo + strip .git)
    if host == "github.com":
        m = re.fullmatch(r"/([\w.-]+)/([\w.-]+?)(?:\.git)?", path)
        if m:
            path = f"/{m.group(1).lower()}/{m.group(2).lower()}"

    pairs = [
        (k, v)
        for k, v in urllib.parse.parse_qsl(s.query, keep_blank_values=True)
        if not EXTRA_TRACKING.match(k)
    ]
    pairs.sort(key=lambda kv: (kv[0].lower(), kv[1]))
    query = urllib.parse.urlencode(pairs)
    return urllib.parse.urlunsplit((scheme, host, path, query, ""))


def dedup_key(url: str) -> str:
    """Canonical deduplication key bridging arXiv/alphaXiv/HF papers, DOIs, GitHub repos, and URLs."""
    canon = canonicalize_url(url)
    if not canon:
        return ""
    return core.url_id(canon)


def parse_github_repo_url(url: str) -> tuple[str, str] | None:
    m = GITHUB_REPO_RE.match((url or "").strip())
    if not m:
        return None
    owner, repo = m.group(1), m.group(2)
    # Exclude GitHub non-repo pseudo-owners
    if owner.lower() in {"topics", "explore", "marketplace", "sponsors", "orgs", "features", "pricing", "about", "settings", "notifications", "login", "signup", "search"}:
        return None
    return owner, repo


def tokenize_for_matching(text: str) -> set[str]:
    """Bilingual (ASCII/English + CJK bigram) tokenizer for objective-anchored extractive scoring."""
    raw = (text or "").strip()
    if not raw:
        return set()
    tokens: set[str] = set()
    for m in ASCII_TOKEN_RE.finditer(raw.lower()):
        tok = m.group(0).strip("._/-")
        if len(tok) >= 2 and tok not in STOPWORDS:
            tokens.add(tok)
            if "/" in tok or "-" in tok:
                for sub in re.split(r"[/-]+", tok):
                    if len(sub) >= 2 and sub not in STOPWORDS:
                        tokens.add(sub)
    # Extract CJK character bigrams (and singletons for very short CJK spans)
    cjk_runs = re.findall(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+", raw)
    for run in cjk_runs:
        if len(run) == 1:
            tokens.add(run)
        else:
            for i in range(len(run) - 1):
                tokens.add(run[i : i + 2])
    return tokens


def _bigrams(text: str) -> set[tuple[str, str]]:
    words = [
        m.group(0).lower().strip("._/-")
        for m in ASCII_TOKEN_RE.finditer(text or "")
        if len(m.group(0).strip("._/-")) >= 2 and m.group(0).lower().strip("._/-") not in STOPWORDS
    ]
    return {(words[i], words[i + 1]) for i in range(len(words) - 1)}


def split_sentences(text: str) -> list[str]:
    """Split text into clean verbatim sentences without paraphrasing or rewriting."""
    if not text:
        return []
    out: list[str] = []
    for chunk in SENTENCE_SPLIT_RE.split(text.strip()):
        cleaned = re.sub(r"[ \t]+", " ", chunk).strip()
        if not cleaned:
            continue
        out.append(cleaned)
    return out


def score_sentence(sentence: str, goal_tokens: set[str], goal_bigrams: set[tuple[str, str]]) -> float:
    """Score a verbatim sentence strictly against goal/objective tokens."""
    if not sentence:
        return 0.0
    sent_tokens = tokenize_for_matching(sentence)
    if not sent_tokens:
        return 0.0
    overlap = goal_tokens & sent_tokens
    if not overlap:
        return 0.0
    coverage = len(overlap) / max(1, len(goal_tokens))
    # Bonus for multi-term exact phrase continuity
    bigram_hits = len(goal_bigrams & _bigrams(sentence)) if goal_bigrams else 0
    # Mild preference for dense, substantive sentences (with numbers/benchmarks) over 3-word nav labels
    numeric_bonus = 0.08 if re.search(r"\b\d+(?:\.\d+)?(?:%|ms|s|x|k|gb|mb|tb|tok)?\b", sentence, re.I) else 0.0
    length_penalty = 0.25 if len(sentence) < 24 else (0.85 if len(sentence) > 600 else 1.0)
    return (len(overlap) * 1.5 + coverage * 4.0 + bigram_hits * 1.2 + numeric_bonus) * length_penalty


def extract_verbatim_snippet(text: str, objective: str, max_chars: int = 420) -> tuple[str, float]:
    """Extract highest-scoring verbatim sentences anchored strictly to `objective`.

    Returns `(snippet_text, best_relevance_score)`. Never generates or paraphrases text.
    """
    if not text or max_chars <= 0:
        return "", 0.0
    sentences = split_sentences(text)
    if not sentences:
        return core.clip(text, max_chars), 0.0

    goal_tokens = tokenize_for_matching(objective)
    goal_bigrams = _bigrams(objective)

    scored = [
        (score_sentence(sent, goal_tokens, goal_bigrams), idx, sent)
        for idx, sent in enumerate(sentences)
    ]
    best_score = max((s for s, _, _ in scored), default=0.0)

    selected_indices: list[int] = []
    used = 0
    sep_len = 5  # " ... "

    if best_score > 0:
        ranked_sents = sorted(scored, key=lambda x: (-x[0], x[1]))
        for sc, idx, sent in ranked_sents:
            if sc <= 0 and selected_indices:
                break
            piece_len = len(sent) + (sep_len if selected_indices else 0)
            if used + piece_len <= max_chars:
                selected_indices.append(idx)
                used += piece_len
            elif not selected_indices:
                # Even the single best sentence exceeds budget -> take clean verbatim prefix
                return _trim_verbatim(sent, max_chars), best_score
    else:
        # Zero lexical overlap (e.g. cross-lingual): keep leading substantive verbatim sentences
        for idx, sent in enumerate(sentences):
            if len(sent) < 20 and len(sentences) > 1 and not selected_indices:
                continue
            piece_len = len(sent) + (sep_len if selected_indices else 0)
            if used + piece_len <= max_chars:
                selected_indices.append(idx)
                used += piece_len
            elif not selected_indices:
                return _trim_verbatim(sent, max_chars), 0.0
            else:
                break
        if not selected_indices:
            return _trim_verbatim(sentences[0], max_chars), 0.0

    selected_indices.sort()
    parts: list[str] = []
    prev_idx: int | None = None
    for idx in selected_indices:
        if prev_idx is not None and idx > prev_idx + 1:
            parts.append("...")
        parts.append(sentences[idx])
        prev_idx = idx
    joined = " ".join(parts)
    if len(joined) > max_chars:
        joined = _trim_verbatim(joined, max_chars)
    return joined, best_score


def extract_context_windows(text: str, goal: str, max_chars: int = 1800, window: int = 1) -> list[str]:
    """Extract top verbatim sentences matching `goal` together with +-`window` neighbor sentences."""
    if not text or max_chars <= 0:
        return []
    sentences = split_sentences(text)
    if not sentences:
        return [_trim_verbatim(text, max_chars)]

    goal_tokens = tokenize_for_matching(goal)
    goal_bigrams = _bigrams(goal)
    scored = [
        (score_sentence(sent, goal_tokens, goal_bigrams), idx)
        for idx, sent in enumerate(sentences)
    ]
    ranked = sorted(scored, key=lambda x: (-x[0], x[1]))

    # Pick top seed indices that fit within character budget when expanded by +-window
    chosen_ranges: list[tuple[int, int]] = []
    if ranked and ranked[0][0] > 0:
        for sc, idx in ranked:
            if sc <= 0:
                break
            lo = max(0, idx - window)
            hi = min(len(sentences) - 1, idx + window)
            candidate = _merge_ranges(chosen_ranges + [(lo, hi)])
            rendered = [_render_range(sentences, a, b) for a, b in candidate]
            total_len = sum(len(r) for r in rendered)
            if total_len <= max_chars:
                chosen_ranges = candidate
            elif not chosen_ranges:
                # Single window exceeds max_chars: try just the anchor sentence
                anchor_only = sentences[idx]
                return [_trim_verbatim(anchor_only, max_chars)]
            if total_len >= int(max_chars * 0.85):
                break
    else:
        # Fallback: opening sentences up to max_chars
        acc: list[str] = []
        used = 0
        for s in sentences:
            if used + len(s) + (1 if acc else 0) > max_chars:
                if not acc:
                    acc.append(_trim_verbatim(s, max_chars))
                break
            acc.append(s)
            used += len(s) + 1
        return [" ".join(acc)] if acc else []

    excerpts = [_render_range(sentences, a, b) for a, b in chosen_ranges]
    return [e for e in excerpts if e]


def _merge_ranges(ranges: list[tuple[int, int]]) -> list[tuple[int, int]]:
    if not ranges:
        return []
    ordered = sorted(ranges)
    merged = [ordered[0]]
    for lo, hi in ordered[1:]:
        prev_lo, prev_hi = merged[-1]
        if lo <= prev_hi + 1:
            merged[-1] = (prev_lo, max(prev_hi, hi))
        else:
            merged.append((lo, hi))
    return merged


def _render_range(sentences: list[str], lo: int, hi: int) -> str:
    return " ".join(sentences[lo : hi + 1]).strip()


def _trim_verbatim(text: str, cap: int) -> str:
    text = (text or "").strip()
    if len(text) <= cap:
        return text
    if cap <= 4:
        return text[:cap]
    cut = text[: cap - 1]
    # Prefer breaking on whitespace so we don't slice mid-word
    last_space = cut.rfind(" ")
    if last_space > cap * 0.6:
        cut = cut[:last_space]
    return cut.rstrip(" ,;:") + "…"


# ---------------------------------------------------------------- query projection

def _strip_cjk(text: str) -> str:
    cleaned = CJK_RE.sub(" ", text or "")
    cleaned = re.sub(r"[^\w.+/#:\-\s]", " ", cleaned)
    return " ".join(cleaned.split()).strip()


def _is_mostly_english(text: str) -> bool:
    raw = (text or "").strip()
    if not raw:
        return False
    cjk_count = len(CJK_RE.findall(raw))
    ascii_count = len(re.findall(r"[A-Za-z0-9]", raw))
    return ascii_count >= 2 and cjk_count <= ascii_count // 3


def project_english_terms(objective: str, queries: list[str], entities: list[str]) -> list[str]:
    """Project concise English terms for GitHub/HN/arXiv (never raw long Chinese sentences)."""
    terms: list[str] = []
    seen: set[str] = set()

    def push(val: str) -> None:
        cleaned = " ".join((val or "").split()).strip()
        if not cleaned:
            return
        if len(cleaned) > 96:
            cleaned = " ".join(cleaned.split()[:10])
        key = cleaned.lower()
        if key not in seen:
            seen.add(key)
            terms.append(cleaned)

    for ent in entities:
        e = _strip_cjk(ent) if CJK_RE.search(ent) else ent.strip()
        if e:
            push(e)

    for q in queries:
        if _is_mostly_english(q):
            push(q)
        else:
            stripped = _strip_cjk(q)
            if len(stripped) >= 3:
                push(stripped)

    if not terms:
        stripped_obj = _strip_cjk(objective)
        if len(stripped_obj) >= 2:
            tokens = [
                t for t in stripped_obj.split()
                if len(t) >= 2 and t.lower() not in STOPWORDS
            ]
            if tokens:
                push(" ".join(tokens[:8]))
            else:
                push(stripped_obj[:80])

    return terms[:4]


def expand_sources(sources_csv: str) -> list[str]:
    """Parse --sources CSV into concrete channel names in deterministic order."""
    tokens = [s.strip().lower() for s in (sources_csv or DEFAULT_SOURCES).split(",") if s.strip()]
    if not tokens:
        raise core.Fail("--sources must list at least one source", hint="e.g. --sources web,github,hn,arxiv")
    invalid = [t for t in tokens if t not in VALID_SOURCES]
    if invalid:
        raise core.Fail(
            f"unknown --sources value(s): {', '.join(invalid)}",
            hint="valid values: web, parallel, exa, github, hn, arxiv (or alphaxiv, hf)",
        )
    channels: list[str] = []
    for tok in tokens:
        if tok == "web":
            for sub in ("parallel", "exa"):
                if sub not in channels:
                    channels.append(sub)
        elif tok in ("arxiv", "alphaxiv", "hf"):
            if "arxiv" not in channels:
                channels.append("arxiv")
        else:
            if tok not in channels:
                channels.append(tok)
    return channels


# ---------------------------------------------------------------- channel adapters

def fetch_parallel(intent: SimpleNamespace, timeout: float) -> list[dict]:
    """Single Parallel request passing objective + full queries list (native multi-query fan-out)."""
    queries = intent.queries or [intent.objective]
    per_n = min(max(intent.top, 8), 15)
    key = core.secret("PARALLEL_API_KEY")
    if key:
        body = core.prune({
            "objective": intent.objective,
            "search_queries": queries,
            "mode": "fast",
            "max_chars_total": core.SNIPPET_CAP * per_n,
            "advanced_settings": {"max_results": per_n},
        })
        data = core.post_json(
            f"{web_op.PARALLEL_API}/v1/search",
            body,
            headers={"x-api-key": key},
            timeout=timeout,
            retries=0,
        )
        core.account(price="parallel/search-fast", n=len(queries))
        for w in data.get("warnings") or []:
            core.warn(f"parallel: {w.get('message')}")
        return [web_op.parallel_item(r, "web", core.SNIPPET_CAP) for r in data.get("results") or []]

    # Keyless Parallel MCP fallback (single multi-query request)
    result = core.mcp_tool(
        web_op.PARALLEL_MCP,
        "web_search",
        {"objective": intent.objective, "search_queries": queries, "session_id": core.SESSION},
        timeout=timeout,
        retries=0,
    )
    data = result.get("structuredContent") or json.loads(core.mcp_text(result) or "{}")
    return [web_op.parallel_item(r, "web", core.SNIPPET_CAP) for r in data.get("results") or []]


def fetch_exa(intent: SimpleNamespace, timeout: float) -> list[dict]:
    """Single fast Exa `auto` request on objective (or `deep` when --deep is set)."""
    exa_type = "deep" if intent.deep else "auto"
    per_n = min(max(intent.top, 8), 15)
    key = core.secret("EXA_API_KEY")
    if key:
        body = core.prune({
            "query": intent.objective,
            "type": exa_type,
            "numResults": per_n,
            "objective": intent.objective,
            "contents": {"highlights": {"maxCharacters": core.SNIPPET_CAP, "query": intent.objective}},
        })
        data = core.post_json(
            f"{web_op.EXA_API}/search",
            body,
            headers={"x-api-key": key},
            timeout=timeout,
            retries=0,
        )
        price_key = "exa/search-deep" if intent.deep else "exa/search-auto"
        core.account(price=price_key, usd=(data.get("costDollars") or {}).get("total"))
        return [web_op.exa_item(r, "web", core.SNIPPET_CAP) for r in data.get("results") or []]

    # Keyless Exa MCP fallback
    result = core.mcp_tool(
        web_op.EXA_MCP,
        "web_search_exa",
        {"query": intent.objective, "numResults": per_n, "objective": intent.objective},
        timeout=timeout,
        retries=0,
    )
    return web_op.parse_exa_text(core.mcp_text(result), "web", core.SNIPPET_CAP)


def _gh_http_get(path: str, *, params=None, accept="application/vnd.github+json", timeout: float = DEFAULT_TIMEOUT) -> core.Resp:
    token = core.secret("GITHUB_TOKEN")
    resp = core.http(
        eng_op.GITHUB_API + path,
        params=params,
        accept=accept,
        headers={"Authorization": f"Bearer {token}"} if token else None,
        timeout=timeout,
        retries=0,
    )
    left, limit = resp.headers.get("x-ratelimit-remaining"), resp.headers.get("x-ratelimit-limit")
    if left and limit and int(left) <= int(limit) // 10:
        core.warn(f"github {resp.headers.get('x-ratelimit-resource') or 'api'}: {left}/{limit} requests left")
    return resp


def fetch_github(intent: SimpleNamespace, timeout: float) -> list[dict]:
    """Search GitHub repositories using projected English terms and explicit entities."""
    terms = intent.english_terms
    if not terms:
        core.warn("github: skipped (no English queries or entities available)")
        return []

    items: list[dict] = []
    seen_ids: set[str] = set()
    search_terms: list[str] = []

    # Direct lookup for explicit owner/repo entities
    for ent in intent.entities:
        m = re.fullmatch(r"(?:https?://(?:www\.)?github\.com/)?([\w.-]+)/([\w.-]+?)(?:\.git)?/?", ent.strip())
        if m:
            try:
                repo = _gh_http_get(f"/repos/{m.group(1)}/{m.group(2)}", timeout=timeout).json()
                if isinstance(repo, dict) and repo.get("full_name"):
                    it = eng_op.repo_item(repo)
                    seen_ids.add(it["id"])
                    items.append(it)
            except core.HttpFail as e:
                if e.status in (403, 429):
                    raise
                core.warn(f"github entity {ent}: {e}")
            except core.Fail as e:
                core.warn(f"github entity {ent}: {e}")
        else:
            search_terms.append(ent)

    for t in terms:
        if t not in search_terms:
            search_terms.append(t)

    # Query top 1-2 concise English search terms
    per_page = min(max(intent.top, 6), 10)
    for q in search_terms[:2]:
        data = _gh_http_get(
            "/search/repositories",
            params={"q": q, "sort": "stars", "order": "desc", "per_page": per_page},
            timeout=timeout,
        ).json()
        for r in (data or {}).get("items") or []:
            it = eng_op.repo_item(r)
            if it["id"] not in seen_ids:
                seen_ids.add(it["id"])
                items.append(it)
    return items


def fetch_hn(intent: SimpleNamespace, timeout: float) -> list[dict]:
    """Search Hacker News stories via Algolia using projected English terms."""
    terms = intent.english_terms
    if not terms:
        core.warn("hn: skipped (no English queries or entities available)")
        return []

    items: list[dict] = []
    seen_ids: set[str] = set()
    per_page = min(max(intent.top, 6), 10)

    for q in terms[:2]:
        data = core.get_json(
            eng_op.HN,
            params={"query": q, "tags": "story", "hitsPerPage": per_page},
            timeout=timeout,
            retries=0,
        )
        for h in (data or {}).get("hits") or []:
            oid = h.get("objectID")
            thread = f"https://news.ycombinator.com/item?id={oid}" if oid else ""
            story_url = (h.get("url") or "").strip()
            primary_url = story_url or thread
            if not primary_url:
                continue
            key = dedup_key(primary_url)
            if key in seen_ids:
                continue
            seen_ids.add(key)
            story_text = html.unescape(re.sub(r"<[^>]+>", " ", h.get("story_text") or ""))
            snippet = core.clip(" ".join(story_text.split()), core.SNIPPET_CAP)
            if not snippet:
                snippet = f"HN discussion ({h.get('points') or 0} pts, {h.get('num_comments') or 0} comments): {h.get('title') or ''}"
            items.append({
                "kind": "discussion" if not story_url else "web",
                "id": key,
                "title": h.get("title") or "",
                "url": primary_url,
                "published": core.day(h.get("created_at")),
                "source": "hn",
                "snippet": snippet,
                "authors": [h.get("author")] if h.get("author") else None,
                "metrics": {"hn_points": h.get("points"), "comments": h.get("num_comments")},
                "links": {"hn": thread} if thread else None,
                "extra": {"hn_thread": thread, "story_url": story_url or None},
            })
    return items


def _parse_arxiv_atom(xml_text: str) -> list[dict]:
    ns = {"a": "http://www.w3.org/2005/Atom"}
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return []
    items: list[dict] = []
    for entry in root.findall("a:entry", ns):
        raw_id = (entry.findtext("a:id", default="", namespaces=ns) or "").strip()
        aid = core.norm_arxiv(raw_id)
        url = f"https://arxiv.org/abs/{aid}" if aid else raw_id
        title = " ".join((entry.findtext("a:title", default="", namespaces=ns) or "").split())
        summary = " ".join((entry.findtext("a:summary", default="", namespaces=ns) or "").split())
        published = core.day(entry.findtext("a:published", default="", namespaces=ns))
        authors = [
            " ".join((a.findtext("a:name", default="", namespaces=ns) or "").split())
            for a in entry.findall("a:author", ns)
        ]
        authors = [a for a in authors if a]
        if not url or not title:
            continue
        items.append({
            "kind": "paper",
            "id": f"arxiv:{aid}" if aid else dedup_key(url),
            "title": title,
            "url": url,
            "published": published,
            "source": "arxiv",
            "snippet": core.clip(summary, core.SNIPPET_CAP),
            "authors": authors[:6] or None,
            "links": {"pdf": f"https://arxiv.org/pdf/{aid}.pdf"} if aid else None,
            "extra": {"ids": {"arxiv": aid}} if aid else None,
        })
    return items


def fetch_arxiv(intent: SimpleNamespace, timeout: float) -> list[dict]:
    """Search arXiv / alphaXiv / Hugging Face Papers with concise English terms."""
    terms = intent.english_terms
    query = terms[0] if terms else _strip_cjk(intent.objective) or intent.objective
    if not query:
        return []
    per_n = min(max(intent.top, 6), 12)

    # Prefer alphaXiv if key is configured and caller allows enough timeout, else fall back to HF + arXiv Atom API
    if core.secret("ALPHAXIV_API_KEY"):
        try:
            text = alphaxiv_op.alphaxiv_call(
                "discover_papers",
                {
                    "keywords": terms[:4] if len(terms) > 1 else [query],
                    "question": intent.objective,
                    "difficulty": 3,
                },
                timeout=timeout,
                retries=0,
            )
            ax_items = alphaxiv_op._ax_items(text)
            if ax_items:
                return ax_items[:per_n]
        except core.Fail as e:
            core.warn(f"alphaxiv fell back to arxiv/hf: {e}")

    # Fast keyless fallback: Hugging Face Papers API -> arXiv Atom API
    items: list[dict] = []
    seen: set[str] = set()
    try:
        rows = core.get_json(
            f"{alphaxiv_op.HF}/api/papers/search",
            params={"q": query, "limit": per_n},
            timeout=timeout,
            retries=0,
        ) or []
        for row in rows:
            it = alphaxiv_op._hf_item(row)
            if it["id"] not in seen:
                seen.add(it["id"])
                items.append(it)
    except core.Fail as e:
        core.warn(f"hf papers fallback: {e}")

    if len(items) < max(3, per_n // 2):
        resp = core.http(
            ARXIV_API,
            params={"search_query": f"all:{query}", "start": 0, "max_results": per_n},
            accept="application/atom+xml",
            timeout=timeout,
            retries=0,
        )
        for it in _parse_arxiv_atom(resp.text):
            if it["id"] not in seen:
                seen.add(it["id"])
                items.append(it)
    return items[:per_n]


def verify_github_repo(owner: str, repo: str, timeout: float) -> dict:
    """Fetch live stars, pushed_at, and README text for one GitHub repository via eng.py logic."""
    base = f"/repos/{owner}/{repo}"
    repo_data = _gh_http_get(base, timeout=timeout).json()
    if not isinstance(repo_data, dict) or not repo_data.get("full_name"):
        raise core.Fail(f"github repo metadata unavailable for {owner}/{repo}")
    item = eng_op.repo_item(repo_data)
    readme_text = ""
    try:
        readme_text = _gh_http_get(f"{base}/readme", accept="application/vnd.github.raw", timeout=timeout).text
    except core.Fail as e:
        if e.status != 404:
            core.warn(f"github readme {owner}/{repo}: {e}")
    return {
        "item": item,
        "readme": core.clip(readme_text, core.README_CAP),
    }


CHANNEL_RUNNERS = {
    "parallel": fetch_parallel,
    "exa": fetch_exa,
    "github": fetch_github,
    "hn": fetch_hn,
    "arxiv": fetch_arxiv,
}


# ---------------------------------------------------------------- concurrent hourglass funnel

def run_channels_concurrently(
    channels: list[str],
    intent: SimpleNamespace,
    timeout: float,
    runners: dict | None = None,
) -> tuple[dict[str, list[dict]], dict[str, dict]]:
    """Fan out across channels with hard wall-clock timeout circuit-breaker (never blocks on hung threads)."""
    active_runners = runners or CHANNEL_RUNNERS
    results_by_channel: dict[str, list[dict]] = {}
    channel_status: dict[str, dict] = {}
    if not channels:
        return results_by_channel, channel_status

    started = time.monotonic()
    pool = cf.ThreadPoolExecutor(max_workers=len(channels))
    try:
        futures: dict[cf.Future, tuple[str, float]] = {}
        for name in channels:
            fn = active_runners[name]
            futures[pool.submit(fn, intent, timeout)] = (name, time.monotonic())

        done, not_done = cf.wait(futures.keys(), timeout=timeout)
        now = time.monotonic()

        for fut in done:
            name, t0 = futures[fut]
            elapsed_ms = int((now - t0) * 1000)
            try:
                rows = fut.result() or []
                results_by_channel[name] = rows
                channel_status[name] = {"status": "ok", "count": len(rows), "ms": elapsed_ms}
            except core.HttpFail as e:
                if e.status == 429 or (name == "github" and e.status == 403):
                    core.warn(f"channel {name} rate-limited (HTTP {e.status}): {e}")
                    channel_status[name] = {
                        "status": "rate_limited",
                        "rate_limited": True,
                        "http_status": e.status,
                        "error": str(e),
                        "ms": elapsed_ms,
                    }
                else:
                    core.warn(f"channel {name} failed: {e}")
                    channel_status[name] = {"status": "error", "error": str(e), "ms": elapsed_ms}
            except core.Fail as e:
                core.warn(f"channel {name} failed: {e}")
                channel_status[name] = {"status": "error", "error": str(e), "ms": elapsed_ms}
            except Exception as e:  # noqa: BLE001
                core.warn(f"channel {name} failed: {type(e).__name__}: {e}")
                channel_status[name] = {"status": "error", "error": f"{type(e).__name__}: {e}", "ms": elapsed_ms}

        for fut in not_done:
            fut.cancel()
            name, t0 = futures[fut]
            elapsed_ms = int((time.monotonic() - started) * 1000)
            core.warn(f"channel {name} timed out after {timeout:.2f}s")
            channel_status[name] = {"status": "timeout", "ms": elapsed_ms}
            _mark_timeout()
    finally:
        # Critical: wait=False prevents a hung provider thread from stalling the CLI past `timeout`
        pool.shutdown(wait=False, cancel_futures=True)

    return results_by_channel, channel_status


def _merge_dicts(dst: dict | None, src: dict | None) -> dict:
    out = dict(dst or {})
    for k, v in (src or {}).items():
        if v is None or v == "" or v == [] or v == {}:
            continue
        if k not in out or out[k] in (None, "", [], {}):
            out[k] = v
    return out


def _append_unique_text(blocks: list[str], text: str) -> None:
    clean = (text or "").strip()
    if not clean:
        return
    norm = " ".join(clean.split())
    for existing in blocks:
        ex_norm = " ".join(existing.split())
        if norm == ex_norm or norm in ex_norm:
            return
    blocks.append(clean)


def merge_and_rank(
    results_by_channel: dict[str, list[dict]],
    objective: str,
    *,
    rrf_k: int = RRF_K,
) -> list[dict]:
    """Deduplicate by canonical URL/ID across channels, compute RRF consensus rank, and retain raw text."""
    merged: dict[str, dict] = {}
    channel_ranks: dict[str, dict[str, int]] = {}

    for channel, rows in results_by_channel.items():
        seen_in_channel: set[str] = set()
        rank = 0
        for row in rows:
            raw_url = (row.get("url") or "").strip()
            if not raw_url:
                continue
            canon = canonicalize_url(raw_url)
            key = dedup_key(canon)
            if not key or key in seen_in_channel:
                continue
            seen_in_channel.add(key)
            rank += 1

            src_name = row.get("source") or channel
            snippet = (row.get("snippet") or "").strip()

            if key not in merged:
                merged[key] = {
                    "kind": row.get("kind") or "web",
                    "id": key,
                    "title": " ".join(str(row.get("title") or "").split()),
                    "url": canon,
                    "canonical_url": canon,
                    "published": row.get("published"),
                    "updated": row.get("updated"),
                    "source": src_name,
                    "sources": [channel],
                    "authors": list(row["authors"]) if row.get("authors") else None,
                    "metrics": dict(row.get("metrics") or {}),
                    "links": dict(row.get("links") or {}),
                    "extra": dict(row.get("extra") or {}),
                    "_raw_blocks": [],
                }
                channel_ranks[key] = {channel: rank}
            else:
                entry = merged[key]
                if channel not in entry["sources"]:
                    entry["sources"].append(channel)
                channel_ranks[key].setdefault(channel, rank)
                # Prefer repo/paper kind over generic web when corroborated
                if entry["kind"] == "web" and row.get("kind") in ("repo", "paper"):
                    entry["kind"] = row["kind"]
                # Prefer more descriptive title when initial title is missing or terse
                cand_title = " ".join(str(row.get("title") or "").split())
                if not entry["title"] or (len(cand_title) > len(entry["title"]) and len(entry["title"]) < 24):
                    entry["title"] = cand_title
                elif entry["kind"] == "repo" and "/" in cand_title and "/" not in entry["title"]:
                    entry["title"] = cand_title
                if not entry.get("published") and row.get("published"):
                    entry["published"] = row["published"]
                if row.get("updated") and (not entry.get("updated") or row["updated"] > entry["updated"]):
                    entry["updated"] = row["updated"]
                if not entry.get("authors") and row.get("authors"):
                    entry["authors"] = list(row["authors"])
                entry["metrics"] = _merge_dicts(entry.get("metrics"), row.get("metrics"))
                entry["links"] = _merge_dicts(entry.get("links"), row.get("links"))
                entry["extra"] = _merge_dicts(entry.get("extra"), row.get("extra"))

            _append_unique_text(merged[key]["_raw_blocks"], snippet)

    ranked: list[dict] = []
    for key, entry in merged.items():
        ranks = channel_ranks[key]
        rrf = sum(1.0 / (rrf_k + r) for r in ranks.values())
        raw_text = "\n\n".join(entry.pop("_raw_blocks"))
        snippet, obj_score = extract_verbatim_snippet(raw_text, objective, max_chars=480)
        entry["rrf_score"] = round(rrf, 6)
        entry["multi_source_hits"] = len(entry["sources"])
        entry["snippet"] = snippet
        entry["_raw_text"] = raw_text
        entry["_obj_score"] = obj_score
        ranked.append(entry)

    def sort_key(it: dict):
        metrics = it.get("metrics") or {}
        signal = (metrics.get("stars") or 0) + (metrics.get("hn_points") or 0) * 5
        return (
            -it["rrf_score"],
            -it["multi_source_hits"],
            -it.get("_obj_score", 0.0),
            -signal,
            it["canonical_url"],
        )

    ranked.sort(key=sort_key)
    return ranked


def enrich_top_github_repos(
    items: list[dict],
    objective: str,
    timeout: float,
    *,
    verifier=None,
) -> None:
    """Concurrently verify live stars, updated date, and README excerpt for top-3 GitHub repos."""
    verify_fn = verifier or verify_github_repo
    targets: list[tuple[dict, str, str]] = []
    for it in items[:3]:
        parsed = parse_github_repo_url(it.get("canonical_url") or it.get("url") or "")
        if not parsed:
            continue
        metrics = it.get("metrics") or {}
        needs_meta = (
            metrics.get("stars") is None
            or not it.get("updated")
            or not it.get("_readme")
        )
        if needs_meta:
            targets.append((it, parsed[0], parsed[1]))

    if not targets:
        return

    pool = cf.ThreadPoolExecutor(max_workers=len(targets))
    try:
        futures = {
            pool.submit(verify_fn, owner, repo, timeout): (it, owner, repo)
            for it, owner, repo in targets
        }
        done, not_done = cf.wait(futures.keys(), timeout=timeout)
        for fut in done:
            it, owner, repo = futures[fut]
            try:
                res = fut.result()
            except core.Fail as e:
                core.warn(f"github auto-verify {owner}/{repo} failed: {e}")
                continue
            except Exception as e:  # noqa: BLE001
                core.warn(f"github auto-verify {owner}/{repo} failed: {type(e).__name__}: {e}")
                continue
            live_item = (res or {}).get("item") or {}
            readme = (res or {}).get("readme") or ""
            it["kind"] = "repo"
            if live_item.get("title") and not it.get("title"):
                it["title"] = live_item["title"]
            if live_item.get("updated"):
                it["updated"] = live_item["updated"]
            if live_item.get("published") and not it.get("published"):
                it["published"] = live_item["published"]
            it["metrics"] = _merge_dicts(live_item.get("metrics"), it.get("metrics"))
            it["links"] = _merge_dicts(it.get("links"), live_item.get("links"))
            it["extra"] = _merge_dicts(it.get("extra"), live_item.get("extra"))
            it["extra"]["github_verified"] = True
            if live_item.get("snippet") and not it.get("snippet"):
                it["snippet"] = live_item["snippet"]
            if readme:
                it["_readme"] = readme
                readme_excerpt, _ = extract_verbatim_snippet(readme, objective, max_chars=360)
                if readme_excerpt:
                    it["readme_excerpt"] = readme_excerpt
                if it.get("_raw_text"):
                    if readme[:120] not in it["_raw_text"]:
                        it["_raw_text"] = it["_raw_text"] + "\n\n" + readme
                else:
                    it["_raw_text"] = readme

        for fut in not_done:
            fut.cancel()
            _, owner, repo = futures[fut]
            core.warn(f"github auto-verify {owner}/{repo} timed out after {timeout:.2f}s")
            _mark_timeout()
    finally:
        pool.shutdown(wait=False, cancel_futures=True)


# ---------------------------------------------------------------- persistent evidence store & drill-down

def default_vault_root(vault_root_arg: str | None = None) -> str:
    raw = (vault_root_arg or "").strip() or os.environ.get("MOYU_VAULT_ROOT", "").strip()
    if not raw:
        raw = DEFAULT_VAULT_ROOT_PATH
    return os.path.abspath(os.path.expanduser(raw))


def _resolve_store_path(store_arg: str) -> str:
    p = os.path.abspath(os.path.expanduser(store_arg))
    if p.endswith(".jsonl"):
        return p
    return os.path.join(p, "evidence.jsonl")


def discover_reuse_vaults(reuse_spec: str, *, exclude_store: str | None = None, vault_root: str | None = None) -> list[tuple[str, str]]:
    """Resolve --reuse-from (vault root, specific vault dir, or comma-separated dirs) to [(slug, evidence_jsonl_path)]."""
    if not reuse_spec or not reuse_spec.strip():
        return []
    exclude_real = ""
    if exclude_store:
        ex_path = _resolve_store_path(exclude_store)
        exclude_real = os.path.realpath(os.path.dirname(ex_path))

    tokens = [t.strip() for t in reuse_spec.split(",") if t.strip()]
    seen_real: set[str] = set()
    vaults: list[tuple[str, str]] = []

    def _add_vault(vdir: str) -> None:
        ev_file = os.path.join(vdir, "evidence.jsonl")
        if not os.path.isfile(ev_file):
            return
        real_dir = os.path.realpath(vdir)
        if exclude_real and real_dir == exclude_real:
            return
        if real_dir in seen_real:
            return
        seen_real.add(real_dir)
        vaults.append((os.path.basename(os.path.abspath(vdir)), ev_file))

    for tok in tokens:
        raw_dir = default_vault_root(vault_root) if tok.lower() == "auto" else os.path.abspath(os.path.expanduser(tok))
        if not os.path.isdir(raw_dir):
            continue
        # If this dir itself has evidence.jsonl, treat it as a vault dir
        if os.path.isfile(os.path.join(raw_dir, "evidence.jsonl")):
            _add_vault(raw_dir)
        # Also scan immediate subdirectories for multi-vault roots
        try:
            entries = sorted(os.listdir(raw_dir))
        except OSError:
            entries = []
        for name in entries:
            if name.startswith("."):
                continue
            sub = os.path.join(raw_dir, name)
            if os.path.isdir(sub):
                _add_vault(sub)

    return vaults


def _is_record_fresh(rec: dict, ttl_seconds: float | None, now_ts: float | None = None) -> bool:
    """Return True when ttl_seconds is None or record timestamp is within ttl_seconds."""
    if ttl_seconds is None:
        return True
    ref_ts = now_ts if now_ts is not None else time.time()
    raw_ts = rec.get("last_seen") or rec.get("first_seen") or rec.get("updated_at")
    parsed_ts = core._parse_iso_ts(raw_ts if isinstance(raw_ts, str) else None)
    if parsed_ts is None:
        return False
    return (ref_ts - parsed_ts) <= ttl_seconds


def load_prior_vault_evidence(
    reuse_spec: str,
    *,
    exclude_store: str | None = None,
    vault_root: str | None = None,
    ttl: float | None = None,
) -> list[tuple[str, dict]]:
    """Load prior evidence records from resolved reuse vaults as [(prior_slug, record)], optionally filtered by TTL."""
    now_ts = time.time()
    loaded: list[tuple[str, dict]] = []
    for slug, ev_file in discover_reuse_vaults(reuse_spec, exclude_store=exclude_store, vault_root=vault_root):
        for rec in _read_jsonl(ev_file):
            if ttl is not None and not _is_record_fresh(rec, ttl, now_ts):
                continue
            loaded.append((slug, rec))
    return loaded


def _load_read_cache_candidates(
    query_text: str,
    objective: str,
    top_n: int,
    ttl: float | None = None,
) -> list[dict]:
    """Query indexed `read_cache/index.jsonl` and convert matches to quick.py item candidates."""
    rows = core.search_read_cache(query_text, limit=max(8, top_n), ttl=ttl)
    items: list[dict] = []
    for row in rows:
        raw_text = str(row.get("preview") or "")
        cached_path = row.get("path") or ""
        if cached_path and os.path.isfile(cached_path):
            try:
                with open(cached_path, encoding="utf-8") as f:
                    payload = json.load(f)
                c_items = payload.get("items") if isinstance(payload, dict) else None
                if isinstance(c_items, list):
                    joined = "\n\n".join(str(x.get("snippet") or "") for x in c_items if isinstance(x, dict) and x.get("snippet"))
                    if joined.strip():
                        raw_text = joined.strip()
            except (OSError, json.JSONDecodeError):
                pass
        url = str(row.get("url") or "").strip()
        aid = str(row.get("arxiv_id") or "").strip()
        if not url and aid:
            url = f"https://www.alphaxiv.org/abs/{aid}"
        canon = canonicalize_url(url) if url else ""
        key = f"arxiv:{aid}" if aid else (dedup_key(canon) if canon else f"cache:{row.get('sha256', '')[:16]}")
        snippet, obj_score = extract_verbatim_snippet(raw_text, objective, max_chars=480)
        ns = str(row.get("namespace") or "cache")
        score = float(row.get("score") or 0.0)
        items.append({
            "kind": "paper" if ns == "pdf" or aid else "web",
            "id": key,
            "title": str(row.get("title") or aid or canon),
            "url": canon or url,
            "canonical_url": canon or url,
            "source": f"read_cache:{ns}",
            "sources": [f"read_cache:{ns}"],
            "multi_source_hits": 1,
            "metrics": {},
            "links": {"pdf": f"https://arxiv.org/pdf/{aid}.pdf"} if aid else {},
            "extra": {"reuse_score": round(score, 4), "cache_namespace": ns},
            "rrf_score": round(min(0.03, 0.01 + score * 0.001), 6),
            "snippet": snippet,
            "reused_from_vault": "read_cache",
            "read_cache_sha256": row.get("sha256"),
            "cache_hit": True,
            "_raw_text": raw_text,
            "_obj_score": obj_score,
        })
    return items


def enrich_fulltext_to_cache(items: list[dict], objective: str, *, max_items: int = 2) -> None:
    """Fetch full text for up to `max_items` top arXiv/web hits lacking rich text and persist in `read_cache`."""
    fetched = 0
    for it in items:
        if fetched >= max_items:
            break
        url = str(it.get("canonical_url") or it.get("url") or "").strip()
        if not url or parse_github_repo_url(url):
            continue
        if it.get("read_cache_sha256"):
            continue
        if it.get("kind") not in ("paper", "web"):
            continue
        if len(str(it.get("_raw_text") or "")) >= 2500:
            continue

        aid = core.norm_arxiv(url)
        if not aid and str(it.get("id") or "").startswith("arxiv:"):
            aid = core.norm_arxiv(str(it["id"]).split(":", 1)[1])

        try:
            if aid and core.secret("ALPHAXIV_API_KEY"):
                pdf_args = SimpleNamespace(
                    paper=aid,
                    question=[objective],
                    max_chars=20000,
                    no_cache=False,
                )
                res = alphaxiv_op.cmd_pdf(pdf_args)
                sha = core.cache_digest({"paper": aid, "questions": [objective], "max_chars": 20000})
            else:
                target_url = f"https://arxiv.org/html/{aid}" if aid else url
                fetch_args = SimpleNamespace(
                    url=[target_url],
                    objective=objective,
                    provider="auto",
                    max_chars=20000,
                    no_cache=False,
                )
                res = web_op.cmd_fetch(fetch_args)
                sha = core.cache_digest({
                    "urls": [core.canon_url(target_url)],
                    "objective": objective or "",
                    "max_chars": 20000,
                    "provider": "auto",
                })
        except core.Fail as e:
            core.warn(f"fetch-fulltext skipped for {url}: {e}")
            continue
        except Exception as e:  # noqa: BLE001
            core.warn(f"fetch-fulltext skipped for {url}: {type(e).__name__}: {e}")
            continue

        blocks = [str(x.get("snippet") or "") for x in (res.get("items") or []) if isinstance(x, dict) and x.get("snippet")]
        full_text = "\n\n".join(b for b in blocks if b.strip())
        if full_text:
            it["_raw_text"] = _merge_raw_text(it.get("_raw_text") or "", full_text)
            it["_fulltext"] = _merge_raw_text(it.get("_fulltext") or "", full_text)
            snippet, _ = extract_verbatim_snippet(it["_raw_text"], objective, max_chars=480)
            if snippet:
                it["snippet"] = snippet
            it["read_cache_sha256"] = sha
            fetched += 1


def _record_richness(rec: dict) -> int:
    score = len(str(rec.get("raw_text") or "")) + len(str(rec.get("readme") or "")) * 2
    metrics = rec.get("metrics") or {}
    if metrics.get("stars") is not None:
        score += 500
    if (rec.get("extra") or {}).get("github_verified"):
        score += 500
    return score


def _score_prior_relevance(
    rec: dict,
    goal_tokens: set[str],
    goal_bigrams: set[tuple[str, str]],
    entities: list[str],
) -> tuple[float, int, float, int]:
    if not goal_tokens and not entities:
        return 0.0, 0, 0.0, 0
    title = str(rec.get("title") or "")
    raw_text = str(rec.get("raw_text") or "")
    readme = str(rec.get("readme") or "")
    objs = " ".join(str(x) for x in (rec.get("objectives") or []))
    doc_text = f"{title} {objs} {raw_text[:1800]} {readme[:600]}"
    doc_tokens = tokenize_for_matching(doc_text)
    if not doc_tokens:
        return 0.0, 0, 0.0, 0
    overlap = goal_tokens & doc_tokens
    doc_lower = doc_text.lower()
    entity_hits = 0
    for ent in entities:
        e_low = ent.strip().lower()
        if e_low and e_low in doc_lower:
            entity_hits += 1
    if not overlap and entity_hits == 0:
        return 0.0, 0, 0.0, 0
    coverage = len(overlap) / max(1, len(goal_tokens))
    title_overlap = len(goal_tokens & tokenize_for_matching(title))
    bigram_hits = len(goal_bigrams & _bigrams(f"{title} {raw_text[:1500]}")) if goal_bigrams else 0
    score = (
        len(overlap) * 1.2
        + coverage * 4.5
        + title_overlap * 1.5
        + entity_hits * 2.5
        + bigram_hits * 1.4
    )
    return round(score, 4), len(overlap), round(coverage, 4), entity_hits


def apply_cross_vault_reuse(
    ranked: list[dict],
    prior_entries: list[tuple[str, dict]],
    *,
    objective: str,
    queries: list[str],
    entities: list[str],
    max_semantic: int = MAX_REUSED_SEMANTIC,
) -> tuple[list[dict], dict]:
    """Hydrate exact-URL live hits from prior vaults (skipping refetches) and find high-relevance prior items."""
    if not prior_entries:
        return [], {
            "reused_count": 0,
            "reused_from_vaults": [],
            "skipped_refetches": 0,
            "reused_ids": [],
        }

    # Build richest-record index by dedup key & canonical URL
    prior_by_key: dict[str, tuple[str, dict]] = {}
    prior_by_url: dict[str, tuple[str, dict]] = {}
    for slug, rec in prior_entries:
        cu = canonicalize_url(rec.get("canonical_url") or rec.get("url") or "")
        key = rec.get("key") or dedup_key(cu)
        richness = _record_richness(rec)
        if key:
            prev = prior_by_key.get(key)
            if prev is None or richness > _record_richness(prev[1]):
                prior_by_key[key] = (slug, rec)
        if cu:
            prev = prior_by_url.get(cu)
            if prev is None or richness > _record_richness(prev[1]):
                prior_by_url[cu] = (slug, rec)

    live_keys: set[str] = set()
    live_urls: set[str] = set()
    reused_vaults: list[str] = []
    skipped_refetches = 0
    exact_reused_count = 0

    def _note_vault(slug: str) -> None:
        if slug and slug not in reused_vaults:
            reused_vaults.append(slug)

    # 1. Exact canonical URL / key matches against live hits
    for it in ranked:
        cu = it.get("canonical_url") or canonicalize_url(it.get("url") or "")
        key = it.get("id") or dedup_key(cu)
        if key:
            live_keys.add(key)
        if cu:
            live_urls.add(cu)

        hit = prior_by_key.get(key) if key else None
        if hit is None and cu:
            hit = prior_by_url.get(cu)
        if hit is None:
            continue

        prior_slug, prec = hit
        prior_raw = str(prec.get("raw_text") or "")
        prior_readme = str(prec.get("readme") or "")
        prior_metrics = prec.get("metrics") or {}
        prior_extra = prec.get("extra") or {}

        # Merge richer cached text & metadata so downstream enrichment skips redundant fetches
        if prior_raw:
            it["_raw_text"] = _merge_raw_text(prior_raw, it.get("_raw_text") or it.get("snippet") or "")
        if prior_readme and not it.get("_readme"):
            it["_readme"] = prior_readme
            readme_excerpt, _ = extract_verbatim_snippet(prior_readme, objective, max_chars=360)
            if readme_excerpt:
                it["readme_excerpt"] = readme_excerpt
        it["metrics"] = _merge_dicts(it.get("metrics"), prior_metrics)
        it["links"] = _merge_dicts(it.get("links"), prec.get("links"))
        it["extra"] = _merge_dicts(it.get("extra"), prior_extra)
        if prec.get("updated") and (not it.get("updated") or prec["updated"] > it["updated"]):
            it["updated"] = prec["updated"]
        if prec.get("published") and not it.get("published"):
            it["published"] = prec["published"]
        if prec.get("authors") and not it.get("authors"):
            it["authors"] = list(prec["authors"])
        if prec.get("kind") in ("repo", "paper") and it.get("kind") == "web":
            it["kind"] = prec["kind"]

        it["reused_from_vault"] = prior_slug
        it["cache_hit"] = True
        if prec.get("evidence_id"):
            it["reused_from_evidence_id"] = prec["evidence_id"]
        _note_vault(prior_slug)
        exact_reused_count += 1
        # Count as skipped refetch when cached content/GitHub metadata satisfies enrichment/body reuse
        if prior_raw or prior_readme or prior_metrics.get("stars") is not None or prior_extra.get("github_verified"):
            skipped_refetches += 1

    # 2. High-relevance semantic/token prior evidence matches (not already in live hits)
    query_text = " ".join([objective, *queries, *entities]).strip()
    goal_tokens = tokenize_for_matching(query_text)
    goal_bigrams = _bigrams(query_text)

    scored_candidates: list[tuple[float, str, dict, str, str]] = []
    seen_prior_keys: set[str] = set()
    for slug, prec in prior_entries:
        cu = canonicalize_url(prec.get("canonical_url") or prec.get("url") or "")
        key = prec.get("key") or dedup_key(cu)
        if not cu:
            continue
        if (key and key in live_keys) or cu in live_urls:
            continue
        dedup_marker = key or cu
        if dedup_marker in seen_prior_keys:
            continue
        score, overlap_n, cov, ent_hits = _score_prior_relevance(prec, goal_tokens, goal_bigrams, entities)
        passes = (
            (overlap_n >= 2 and (cov >= 0.25 or overlap_n >= 3) and score >= 3.2)
            or (ent_hits >= 1 and overlap_n >= 1 and score >= 3.2)
        )
        if not passes:
            continue
        seen_prior_keys.add(dedup_marker)
        scored_candidates.append((score, slug, prec, cu, key))

    scored_candidates.sort(key=lambda x: (-x[0], x[1], x[3]))
    semantic_items: list[dict] = []
    for score, prior_slug, prec, cu, key in scored_candidates[:max_semantic]:
        raw_text = str(prec.get("raw_text") or "")
        readme = str(prec.get("readme") or "")
        snippet, obj_score = extract_verbatim_snippet(
            _merge_raw_text(raw_text, readme),
            objective,
            max_chars=480,
        )
        sources = list(prec.get("sources") or ["vault_reuse"])
        item = {
            "kind": prec.get("kind") or "web",
            "id": key,
            "title": str(prec.get("title") or ""),
            "url": cu,
            "canonical_url": cu,
            "published": prec.get("published"),
            "updated": prec.get("updated"),
            "source": sources[0] if sources else "vault_reuse",
            "sources": sources,
            "multi_source_hits": len(sources),
            "authors": list(prec["authors"]) if prec.get("authors") else None,
            "metrics": dict(prec.get("metrics") or {}),
            "links": dict(prec.get("links") or {}),
            "extra": {
                **dict(prec.get("extra") or {}),
                "reuse_score": score,
            },
            "rrf_score": round(min(0.03, 0.01 + score * 0.001), 6),
            "snippet": snippet,
            "reused_from_vault": prior_slug,
            "reused_from_evidence_id": prec.get("evidence_id"),
            "cache_hit": True,
            "_raw_text": raw_text,
            "_readme": readme,
            "_obj_score": obj_score,
        }
        if readme:
            rm_ex, _ = extract_verbatim_snippet(readme, objective, max_chars=360)
            if rm_ex:
                item["readme_excerpt"] = rm_ex
        semantic_items.append(item)
        _note_vault(prior_slug)

    meta = {
        "reused_count": exact_reused_count + len(semantic_items),
        "reused_from_vaults": reused_vaults,
        "skipped_refetches": skipped_refetches,
        "reused_ids": [],
    }
    return semantic_items, meta


def _next_evidence_num(records: list[dict]) -> int:
    highest = 0
    for rec in records:
        eid = str(rec.get("evidence_id") or "")
        m = re.fullmatch(r"E(\d+)", eid)
        if m:
            highest = max(highest, int(m.group(1)))
    return highest + 1


def _format_evidence_id(num: int) -> str:
    return f"E{num:02d}"


def _read_jsonl(path: str) -> list[dict]:
    if not os.path.isfile(path):
        return []
    records: list[dict] = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
                if isinstance(obj, dict):
                    records.append(obj)
            except json.JSONDecodeError:
                continue
    return records


def _merge_raw_text(existing: str, incoming: str) -> str:
    existing = (existing or "").strip()
    incoming = (incoming or "").strip()
    if not incoming:
        return existing
    if not existing:
        return incoming
    if incoming in existing:
        return existing
    # Append only paragraphs not already present in existing raw_text
    existing_norm = " ".join(existing.split())
    new_paras = []
    for para in re.split(r"\n{2,}", incoming):
        p = para.strip()
        if p and " ".join(p.split()) not in existing_norm:
            new_paras.append(p)
    if not new_paras:
        return existing
    return existing + "\n\n" + "\n\n".join(new_paras)


def _unique_extend(dst: list[str], items: list[str]) -> list[str]:
    out = list(dst)
    for x in items:
        if x and x not in out:
            out.append(x)
    return out


def save_evidence_store(
    store_arg: str,
    items: list[dict],
    *,
    objective: str,
    question_id: str | None = None,
    corpus_root_arg: str | None = None,
) -> tuple[str, int]:
    """Persist normalized multi-source records into `<dir>/evidence.jsonl` with canonical-URL dedup.

    Assigns stable IDs (`E01`, `E02`, ...), writes `canon_id` + `evidence_id` (and `question_ids`)
    onto each item, and atomically upserts each source into the global `~/.moyu/corpus/` SSOT.
    """
    store_path = _resolve_store_path(store_arg)
    store_dir = os.path.dirname(store_path)
    vault_slug = os.path.basename(os.path.abspath(store_dir))
    vault_ref = f"{vault_slug}#{question_id}" if (vault_slug and question_id) else (vault_slug or None)
    os.makedirs(store_dir, exist_ok=True)
    lock_path = os.path.join(store_dir, ".evidence.lock")
    now = dt.datetime.now().astimezone().isoformat(timespec="seconds")
    corpus_queue: list[tuple[dict, str]] = []

    with open(lock_path, "a+", encoding="utf-8") as lock_f:
        fcntl.flock(lock_f, fcntl.LOCK_EX)
        records = _read_jsonl(store_path)
        by_key: dict[str, int] = {}
        for idx, rec in enumerate(records):
            k = rec.get("key") or dedup_key(rec.get("canonical_url") or rec.get("url") or "")
            if k:
                by_key[k] = idx
            cu = canonicalize_url(rec.get("canonical_url") or rec.get("url") or "")
            if cu:
                by_key.setdefault(f"canon:{cu}", idx)

        next_num = _next_evidence_num(records)
        modified_existing = False
        new_records: list[dict] = []

        for it in items:
            canon = it.get("canonical_url") or canonicalize_url(it.get("url") or "")
            key = it.get("id") or dedup_key(canon)
            canon_id = it.get("canon_id") or core.canon_id_for_url(canon or it.get("url") or "", key=key)
            existing_idx = by_key.get(key)
            if existing_idx is None and canon:
                existing_idx = by_key.get(f"canon:{canon}")

            raw_text = it.get("_raw_text") or it.get("snippet") or ""
            readme = it.get("_readme") or ""
            fulltext = it.get("_fulltext") or ""
            qids = [question_id] if question_id else []
            sources = list(it.get("sources") or ([it["source"]] if it.get("source") else []))

            if existing_idx is not None:
                rec = records[existing_idx]
                if canon_id and not rec.get("canon_id"):
                    rec["canon_id"] = canon_id
                rec["sources"] = _unique_extend(rec.get("sources") or [], sources)
                rec["multi_source_hits"] = len(rec["sources"])
                rec["question_ids"] = _unique_extend(rec.get("question_ids") or [], qids)
                rec["objectives"] = _unique_extend(rec.get("objectives") or [], [objective])
                rec["metrics"] = _merge_dicts(it.get("metrics"), rec.get("metrics"))
                rec["links"] = _merge_dicts(rec.get("links"), it.get("links"))
                rec["extra"] = _merge_dicts(rec.get("extra"), it.get("extra"))
                if it.get("updated") and (not rec.get("updated") or it["updated"] > rec["updated"]):
                    rec["updated"] = it["updated"]
                if not rec.get("published") and it.get("published"):
                    rec["published"] = it["published"]
                if len(it.get("title") or "") > len(rec.get("title") or "") and not rec.get("title"):
                    rec["title"] = it["title"]
                rec["raw_text"] = _merge_raw_text(rec.get("raw_text") or "", raw_text)
                if readme:
                    rec["readme"] = _merge_raw_text(rec.get("readme") or "", readme)
                if it.get("reused_from_vault") and not rec.get("reused_from_vault"):
                    rec["reused_from_vault"] = it["reused_from_vault"]
                if it.get("reused_from_evidence_id") and not rec.get("reused_from_evidence_id"):
                    rec["reused_from_evidence_id"] = it["reused_from_evidence_id"]
                if it.get("read_cache_sha256") and not rec.get("read_cache_sha256"):
                    rec["read_cache_sha256"] = it["read_cache_sha256"]
                rec["last_seen"] = now
                modified_existing = True
                it["evidence_id"] = rec["evidence_id"]
                if rec.get("canon_id"):
                    it["canon_id"] = rec["canon_id"]
                if rec["question_ids"]:
                    it["question_ids"] = list(rec["question_ids"])
                corpus_queue.append((dict(rec), fulltext))
            else:
                eid = _format_evidence_id(next_num)
                next_num += 1
                rec = core.prune({
                    "evidence_id": eid,
                    "canon_id": canon_id or None,
                    "key": key,
                    "canonical_url": canon,
                    "url": it.get("url") or canon,
                    "kind": it.get("kind") or "web",
                    "title": it.get("title") or "",
                    "published": it.get("published"),
                    "updated": it.get("updated"),
                    "sources": sources,
                    "multi_source_hits": len(sources),
                    "question_ids": qids,
                    "objectives": [objective] if objective else [],
                    "authors": it.get("authors"),
                    "metrics": it.get("metrics"),
                    "links": it.get("links"),
                    "extra": it.get("extra"),
                    "raw_text": raw_text,
                    "readme": readme or None,
                    "reused_from_vault": it.get("reused_from_vault"),
                    "reused_from_evidence_id": it.get("reused_from_evidence_id"),
                    "read_cache_sha256": it.get("read_cache_sha256"),
                    "first_seen": now,
                    "last_seen": now,
                })
                idx = len(records)
                records.append(rec)
                new_records.append(rec)
                if key:
                    by_key[key] = idx
                if canon:
                    by_key[f"canon:{canon}"] = idx
                it["evidence_id"] = eid
                if canon_id:
                    it["canon_id"] = canon_id
                if qids:
                    it["question_ids"] = list(qids)
                corpus_queue.append((dict(rec), fulltext))

        if modified_existing:
            tmp = f"{store_path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                for rec in records:
                    f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            os.replace(tmp, store_path)
        elif new_records:
            with open(store_path, "a", encoding="utf-8") as f:
                for rec in new_records:
                    f.write(json.dumps(rec, ensure_ascii=False) + "\n")

    for rec, ft in corpus_queue:
        try:
            core.upsert_corpus_item(
                rec,
                vault_ref=vault_ref,
                raw_text=rec.get("raw_text") or "",
                readme=rec.get("readme") or "",
                fulltext=ft,
                corpus_root_arg=corpus_root_arg,
            )
        except OSError as e:
            core.warn(f"corpus upsert skipped: {e}")

    return store_path, len(records)


# ---------------------------------------------------------------- stdout budget enforcement

def _strip_internal_fields(items: list[dict]) -> list[dict]:
    cleaned: list[dict] = []
    for it in items:
        row = {k: v for k, v in it.items() if not k.startswith("_")}
        finished = core.finish_item(row)
        if it.get("reused_from_vault"):
            finished["reused_from_vault"] = it["reused_from_vault"]
        if it.get("reused_from_evidence_id"):
            finished["reused_from_evidence_id"] = it["reused_from_evidence_id"]
        if it.get("cache_hit"):
            finished["cache_hit"] = True
        if it.get("canon_id"):
            finished["canon_id"] = it["canon_id"]
        if it.get("read_cache_sha256"):
            finished["read_cache_sha256"] = it["read_cache_sha256"]
        cleaned.append(finished)
    return cleaned


def enforce_stdout_budget(payload: dict, max_chars: int, *, warnings: list[str] | None = None) -> dict:
    """Strictly cap final serialized stdout JSON to `max_chars` without corrupting JSON structure."""
    if max_chars <= 0:
        return payload

    def measure(obj: dict) -> int:
        envelope = {
            "command": obj.get("command") or "search",
            **obj,
            "warnings": list(warnings or core.WARNINGS),
            "cost_usd": 0.000001,
        }
        return len(json.dumps(envelope, ensure_ascii=False, indent=1))

    items = [dict(it) for it in (payload.get("items") or [])]
    out = {**payload, "items": items}
    if measure(out) <= max_chars:
        return out

    # Pass 1: tighten readme_excerpt first
    for cap in (220, 120, 0):
        for it in items:
            if "readme_excerpt" in it:
                if cap == 0:
                    del it["readme_excerpt"]
                else:
                    it["readme_excerpt"] = _trim_verbatim(it["readme_excerpt"], cap)
        if measure(out) <= max_chars:
            return out

    # Pass 2: trim snippets proportionally
    for cap in (320, 220, 150, 100, 60):
        for it in items:
            if it.get("snippet") and len(it["snippet"]) > cap:
                it["snippet"] = _trim_verbatim(it["snippet"], cap)
            if it.get("excerpts"):
                trimmed = []
                rem = cap
                for ex in it["excerpts"]:
                    if rem <= 20:
                        break
                    piece = _trim_verbatim(ex, rem)
                    trimmed.append(piece)
                    rem -= len(piece)
                it["excerpts"] = trimmed
        if measure(out) <= max_chars:
            return out

    # Pass 3: drop verbose optional fields (extra/authors/links)
    for field in ("extra", "authors", "links"):
        for it in items:
            it.pop(field, None)
        if measure(out) <= max_chars:
            return out

    # Pass 4: drop trailing items only if still over budget (leave room for drop warning)
    dropped = 0
    warn_reserve = 110
    while len(items) > 1 and measure(out) + warn_reserve > max_chars:
        items.pop()
        dropped += 1
    if dropped:
        core.warn(f"--max-chars {max_chars}: dropped {dropped} trailing item(s) to fit stdout budget")
    return out


# ---------------------------------------------------------------- commands

def resolve_effective_reuse_spec(a) -> tuple[str | None, bool]:
    """Resolve cross-vault reuse source. Auto-enables default vault root unless --no-reuse or MOYU_VAULT_ROOT=''."""
    if getattr(a, "no_reuse", False):
        return None, False
    explicit = (getattr(a, "reuse_from", None) or "").strip()
    if explicit:
        return explicit, False

    vault_root_arg = (getattr(a, "vault_root", None) or "").strip()
    if vault_root_arg:
        candidate_root = os.path.abspath(os.path.expanduser(vault_root_arg))
    elif "MOYU_VAULT_ROOT" in os.environ:
        env_root = os.environ.get("MOYU_VAULT_ROOT", "").strip()
        if not env_root:
            # Explicit empty MOYU_VAULT_ROOT disables auto-reuse (clean test isolation).
            return None, False
        candidate_root = os.path.abspath(os.path.expanduser(env_root))
    else:
        candidate_root = os.path.abspath(os.path.expanduser(DEFAULT_VAULT_ROOT_PATH))

    if not os.path.isdir(candidate_root):
        return None, False
    vaults = discover_reuse_vaults(candidate_root, exclude_store=getattr(a, "save_store", None))
    if not vaults:
        return None, False
    return candidate_root, True


def cmd_search(a):
    positional = " ".join(a.query or []).strip()
    objective = (a.objective or "").strip() or positional
    raw_queries = list(a.queries or [])
    if not objective and raw_queries:
        objective = "; ".join(raw_queries)
    if not objective:
        raise core.Fail(
            "provide --objective or a positional query",
            hint='example: quick.py --objective "compare vLLM vs SGLang throughput" --queries "vllm sglang benchmark" "sglang radix attention"',
            fix='moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>"',
        )

    if len(raw_queries) > MAX_QUERIES:
        core.warn(f"--queries accepts at most {MAX_QUERIES} orthogonal queries; capped from {len(raw_queries)} to {MAX_QUERIES}")
        raw_queries = raw_queries[:MAX_QUERIES]

    entities = [e.strip() for e in (a.entities or []) if e.strip()]
    channels = expand_sources(a.sources)
    timeout = max(0.05, float(a.timeout))
    top_n = max(1, int(a.top))
    max_chars = max(500, int(a.max_chars))

    english_terms = project_english_terms(objective, raw_queries, entities)
    intent = SimpleNamespace(
        objective=objective,
        queries=raw_queries,
        entities=entities,
        english_terms=english_terms,
        deep=bool(a.deep),
        top=top_n,
    )

    t0 = time.monotonic()
    reuse_ttl = float(a.reuse_ttl) if getattr(a, "reuse_ttl", None) is not None else None
    reuse_first = bool(getattr(a, "reuse_first", False))
    reuse_threshold = float(getattr(a, "reuse_threshold", DEFAULT_REUSE_THRESHOLD))
    fetch_fulltext = bool(getattr(a, "fetch_fulltext", False))

    reuse_spec, is_auto_reuse = resolve_effective_reuse_spec(a)
    prior_entries: list[tuple[str, dict]] = []
    if reuse_spec:
        prior_entries = load_prior_vault_evidence(
            reuse_spec,
            exclude_store=a.save_store,
            vault_root=getattr(a, "vault_root", None),
            ttl=reuse_ttl,
        )

    cache_short_circuit = False
    ranked: list[dict] = []
    channel_status: dict[str, dict] = {}
    reuse_meta: dict | None = None
    semantic_reused: list[dict] = []

    if reuse_first and not getattr(a, "no_reuse", False):
        query_text = " ".join([objective, *raw_queries, *entities]).strip()
        vault_sem, pre_meta = apply_cross_vault_reuse(
            [],
            prior_entries,
            objective=objective,
            queries=raw_queries,
            entities=entities,
            max_semantic=max(MAX_REUSED_SEMANTIC, top_n),
        )
        rc_cands = _load_read_cache_candidates(query_text, objective, top_n, ttl=reuse_ttl)
        merged_local: list[dict] = []
        seen_local: set[str] = set()
        for cand in [*vault_sem, *rc_cands]:
            key = cand.get("id") or cand.get("canonical_url") or cand.get("url")
            if not key or key in seen_local:
                continue
            seen_local.add(key)
            merged_local.append(cand)
        merged_local.sort(key=lambda it: -float((it.get("extra") or {}).get("reuse_score") or 0.0))
        high_conf = [it for it in merged_local if float((it.get("extra") or {}).get("reuse_score") or 0.0) >= reuse_threshold]
        need_count = max(3, top_n // 2)
        if len(high_conf) >= need_count:
            cache_short_circuit = True
            ranked = high_conf
            selected = high_conf[:top_n]
            channel_status = {ch: {"status": "skipped_cache", "count": 0, "ms": 0} for ch in channels}
            reuse_meta = {
                **pre_meta,
                "mode": "cache_first",
                "short_circuit": True,
                "threshold": reuse_threshold,
            }

    if not cache_short_circuit:
        results_by_channel, channel_status = run_channels_concurrently(channels, intent, timeout)
        ranked = merge_and_rank(results_by_channel, objective)

        if reuse_spec:
            semantic_reused, reuse_meta = apply_cross_vault_reuse(
                ranked,
                prior_entries,
                objective=objective,
                queries=raw_queries,
                entities=entities,
            )
            reuse_meta["mode"] = "auto" if is_auto_reuse else "explicit"
            if reuse_first:
                reuse_meta["short_circuit"] = False

        # Top-3 GitHub Auto-Verification (live stars, updated date, concise README excerpt)
        # Skip when GitHub channel hit HTTP 403/429 rate-limit to avoid wasting quota.
        if (channel_status.get("github") or {}).get("rate_limited"):
            core.warn("github auto-verify skipped: github channel rate-limited")
        else:
            enrich_top_github_repos(ranked, objective, timeout)

        if semantic_reused:
            if len(ranked) + len(semantic_reused) <= top_n:
                selected = ranked + semantic_reused
            else:
                reuse_slots = min(len(semantic_reused), max(1, top_n // 3))
                selected = ranked[: max(0, top_n - reuse_slots)] + semantic_reused[:reuse_slots]
        else:
            selected = ranked[:top_n]

        if fetch_fulltext:
            enrich_fulltext_to_cache(selected, objective, max_items=2)

    # Allocate snippet budget cleanly per returned item before formatting
    per_item_snippet = max(160, min(520, (max_chars - 1600) // max(1, len(selected))))
    for it in selected:
        raw_text = it.get("_raw_text") or it.get("snippet") or ""
        if raw_text:
            snippet, _ = extract_verbatim_snippet(raw_text, objective, max_chars=per_item_snippet)
            it["snippet"] = snippet

    store_meta: dict = {}
    if a.save_store:
        store_path, total_stored = save_evidence_store(
            a.save_store,
            selected,
            objective=objective,
            question_id=a.question_id,
            corpus_root_arg=getattr(a, "corpus_root", None),
        )
        store_meta = {"store": store_path, "store_count": total_stored}
        if a.question_id:
            store_meta["question_id"] = a.question_id

    if reuse_meta is not None:
        reused_selected = [it for it in selected if it.get("reused_from_vault")]
        reused_vaults = []
        reused_ids = []
        for it in reused_selected:
            v = it.get("reused_from_vault")
            if v and v not in reused_vaults:
                reused_vaults.append(v)
            rid = it.get("evidence_id") or it.get("reused_from_evidence_id") or it.get("id")
            if rid and rid not in reused_ids:
                reused_ids.append(rid)
        reuse_meta["reused_count"] = len(reused_selected)
        reuse_meta["reused_from_vaults"] = reused_vaults
        reuse_meta["reused_ids"] = reused_ids

    public_items = _strip_internal_fields(selected)
    if a.save_store and a.question_id:
        top_eids = [str(it["evidence_id"]) for it in public_items if it.get("evidence_id")][:3]
        ev_arg = " ".join(top_eids) if top_eids else "E01"
        store_ref = f'"{a.save_store}"' if any(ch.isspace() for ch in str(a.save_store)) else str(a.save_store)
        next_hint = (
            f"Record this node's conclusion: moyu qgraph record --store {store_ref} "
            f"--id {a.question_id} --gist '<=120c>' --status verified --evidence {ev_arg}"
        )
    else:
        next_hint = (
            "Synthesize answer from verbatim snippets above with clickable source URLs; "
            "for deeper question-tree rediscovery run: moyu playbook get question-graph "
            "(or moyu qgraph prompt --store <vault> --mode rediscover)"
        )
    payload = {
        "objective": objective,
        "queries": raw_queries,
        "entities": entities,
        "sources": channels,
        "mode": "deep" if a.deep else "fast",
        "elapsed_ms": int((time.monotonic() - t0) * 1000),
        "channels": channel_status,
        "total_merged": len(ranked) + len(semantic_reused),
        **({"cache_short_circuit": True} if cache_short_circuit else {}),
        **store_meta,
        **({"reuse": reuse_meta} if reuse_meta is not None else {}),
        "items": public_items,
        "next": next_hint,
    }
    return enforce_stdout_budget(payload, max_chars)


def cmd_read(a):
    """Zero-network verbatim drill-down over `<dir>/evidence.jsonl`."""
    store_path = _resolve_store_path(a.store)
    if not os.path.isfile(store_path):
        raise core.Fail(
            f"evidence store not found: {store_path}",
            hint="run search with --save-store <dir> first",
        )
    records = _read_jsonl(store_path)
    if not records:
        raise core.Fail(f"evidence store is empty: {store_path}")

    wanted_ids: set[str] = set()
    for raw_id in (a.id or []):
        for part in raw_id.split(","):
            p = part.strip().upper()
            if p:
                wanted_ids.add(p)

    wanted_qids: set[str] = set()
    for raw_q in (a.question_id or []):
        for part in raw_q.split(","):
            p = part.strip()
            if p:
                wanted_qids.add(p)

    if not wanted_ids and not wanted_qids:
        raise core.Fail(
            "provide --id (e.g. E01) and/or --question-id (e.g. Q3)",
            hint="example: quick.py read --store ./ev --id E01 --goal \"latency benchmarks\"",
            fix='moyu search read --store <vault_dir> --id E01 --goal "<focus>"',
        )

    matched: list[dict] = []
    for rec in records:
        rec_id = str(rec.get("evidence_id") or "").upper()
        rec_qids = set(rec.get("question_ids") or [])
        id_ok = (not wanted_ids) or (rec_id in wanted_ids)
        qid_ok = (not wanted_qids) or bool(rec_qids & wanted_qids)
        if id_ok and qid_ok:
            matched.append(rec)

    if not matched:
        avail_ids = [r.get("evidence_id") for r in records[:12]]
        avail_qids = sorted({q for r in records for q in (r.get("question_ids") or [])})
        raise core.Fail(
            "no evidence records matched filters",
            hint=f"available ids: {avail_ids}; question_ids: {avail_qids}",
        )

    goal = (a.goal or "").strip()
    max_chars = max(400, int(a.max_chars))
    window = max(0, int(a.window))
    per_item_budget = max(240, (max_chars - 700) // max(1, len(matched)))

    items: list[dict] = []
    for rec in matched:
        combined_text = _merge_raw_text(rec.get("raw_text") or "", rec.get("readme") or "")
        excerpts = extract_context_windows(combined_text, goal, max_chars=per_item_budget, window=window)
        snippet = "\n---\n".join(excerpts)
        items.append(core.finish_item({
            "evidence_id": rec.get("evidence_id"),
            "kind": rec.get("kind") or "web",
            "id": rec.get("key") or dedup_key(rec.get("canonical_url") or rec.get("url") or ""),
            "title": rec.get("title") or "",
            "url": rec.get("canonical_url") or rec.get("url") or "",
            "published": rec.get("published"),
            "updated": rec.get("updated"),
            "sources": rec.get("sources"),
            "multi_source_hits": rec.get("multi_source_hits"),
            "question_ids": rec.get("question_ids"),
            "excerpts": excerpts,
            "snippet": snippet,
            "metrics": rec.get("metrics"),
            "extra": {
                "total_raw_chars": len(combined_text),
                "returned_chars": len(snippet),
            },
        }))

    payload = {
        "store": store_path,
        "goal": goal,
        "matched": len(items),
        "items": items,
        "next": "Use verbatim quotes above directly; cite source URL without paraphrasing numbers.",
    }
    return enforce_stdout_budget(payload, max_chars)


# ---------------------------------------------------------------- CLI

def _normalize_argv(argv: list[str]) -> list[str]:
    """Allow ad-hoc `quick.py "query"` and `quick.py --objective ...` without typing `search`."""
    if not argv:
        return ["--help"]
    first = argv[0]
    if first in ("-h", "--help", "search", "read", "drill-down"):
        return argv
    return ["search", *argv]


def build_parser():
    p = core.JsonArgParser(
        prog="ops/quick.py",
        description=(
            "Hourglass multi-source quick research aggregator (Parallel + Exa + GitHub + HN + optional arXiv). "
            "Invoke directly with a query or --objective, or use `read` / `drill-down` to inspect saved evidence."
        ),
        epilog=(
            "Examples:\n"
            '  quick.py "vllm vs sglang latency"\n'
            '  quick.py --objective "compare vLLM vs SGLang" --queries "vllm sglang benchmark" "sglang radix attention" --entities vllm-project/vllm sgl-project/sglang --save-store /tmp/ev --question-id Q1\n'
            '  quick.py read --store /tmp/ev --id E01 --goal "KV cache memory savings"'
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    common = core.make_common_parser(p)
    sub = p.add_subparsers(dest="command", required=True)
    add = functools.partial(sub.add_parser, parents=[common])

    s = add("search", help="concurrent multi-source hourglass search (default when omitted)")
    s.add_argument("query", nargs="*", help="optional positional query fallback when --objective is omitted")
    s.add_argument("--objective", help="natural language research goal or question (anchors verbatim snippets)")
    s.add_argument("--queries", nargs="+", action="extend", default=[], help="1-4 orthogonal short English queries")
    s.add_argument("--entities", nargs="+", action="extend", default=[], help="explicit entities or owner/repo names for GitHub/HN")
    s.add_argument("--sources", default=DEFAULT_SOURCES, help="comma-separated channels (web,github,hn,arxiv; default: web,github,hn)")
    s.add_argument("--deep", action="store_true", help="opt into Exa deep search mode (default: fast auto)")
    s.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT, help=f"per-channel hard timeout in seconds (default: {DEFAULT_TIMEOUT})")
    s.add_argument("--top", type=int, default=DEFAULT_TOP, help=f"max ranked items returned (default: {DEFAULT_TOP})")
    s.add_argument("--max-chars", type=int, default=DEFAULT_MAX_CHARS, help=f"strict stdout JSON character budget (default: {DEFAULT_MAX_CHARS})")
    s.add_argument("--save-store", metavar="DIR", help="persist deduplicated evidence into <DIR>/evidence.jsonl")
    s.add_argument("--question-id", help="optional question ID tag (e.g. Q3) saved with evidence records")
    s.add_argument("--reuse-from", metavar="DIRS", help="vault root or comma-separated vault dirs to reuse cached evidence from (auto-enabled from default vault root unless --no-reuse)")
    s.add_argument("--no-reuse", action="store_true", help="disable automatic local vault cache reuse")
    s.add_argument("--reuse-ttl", type=float, default=None, help="ignore cached vault/read_cache evidence older than N seconds")
    s.add_argument("--reuse-first", action="store_true", help="check local vault + read_cache first and short-circuit live search when coverage suffices")
    s.add_argument("--reuse-threshold", type=float, default=DEFAULT_REUSE_THRESHOLD, help=f"min relevance score for --reuse-first short-circuit (default: {DEFAULT_REUSE_THRESHOLD})")
    s.add_argument("--fetch-fulltext", action="store_true", help="fetch & cache full text via alphaXiv/web.py into read_cache for top-2 arXiv/web hits")
    s.add_argument("--vault-root", metavar="DIR", help="default permanent vault root (default: MOYU_VAULT_ROOT or ~/.moyu/vault)")
    s.add_argument("--corpus-root", metavar="DIR", help="global content-addressed corpus root (default: MOYU_CORPUS_ROOT or ~/.moyu/corpus)")

    r = add("read", aliases=["drill-down"], help="zero-network verbatim drill-down from saved evidence.jsonl")
    r.add_argument("--store", required=True, help="evidence store directory or evidence.jsonl path")
    r.add_argument("--id", nargs="+", action="extend", default=[], help="evidence ID(s) to read (e.g. E01 E02)")
    r.add_argument("--question-id", nargs="+", action="extend", default=[], help="question ID(s) to filter (e.g. Q3)")
    r.add_argument("--goal", required=True, help="extraction goal anchoring verbatim sentence selection")
    r.add_argument("--max-chars", type=int, default=DEFAULT_READ_MAX_CHARS, help=f"strict stdout JSON character budget (default: {DEFAULT_READ_MAX_CHARS})")
    r.add_argument("--window", type=int, default=1, help="surrounding sentence context window +-N (default: 1)")

    return p


COMMANDS = {"search": cmd_search, "read": cmd_read, "drill-down": cmd_read}
KINDS = {"search": "search", "read": "read", "drill-down": "read"}


def _mark_timeout() -> None:
    global _HAD_TIMEOUT
    _HAD_TIMEOUT = True


def _quick_fix_hint(command: str | None, _err: str = "") -> str:
    if command in ("read", "drill-down"):
        return 'moyu search read --store <vault_dir> --question-id Q1 --goal "<focus>"'
    return 'moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>"'


def main(argv: list[str] | None = None) -> int:
    global _HAD_TIMEOUT
    _HAD_TIMEOUT = False
    raw_argv = sys.argv[1:] if argv is None else list(argv)
    return core.run_cli(build_parser, COMMANDS, KINDS, "ops/quick.py", argv=_normalize_argv(raw_argv), fix_fn=_quick_fix_hint)


if __name__ == "__main__":
    exit_code = main()
    if _HAD_TIMEOUT:
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(exit_code)
    sys.exit(exit_code)

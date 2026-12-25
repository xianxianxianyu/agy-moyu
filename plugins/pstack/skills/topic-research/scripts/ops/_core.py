"""Shared zero-dependency runtime for topic-research operator scripts (`scripts/ops/*.py`).

Stdlib only (Python >= 3.9). Provides:
- Secret resolution (env > ~/.config/secrets/keys.env > `gh auth token` for GITHUB_TOKEN)
- HTTP / streamable-HTTP MCP transport with per-host rate limiting and 429/5xx retry
- 24h local read cache and locked append-only call/cost ledger
- Item normalization, URL canonicalization, deduplication, and unified JSON CLI runner
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import contextlib
import datetime as dt
import email.utils
import fcntl
import functools
import hashlib
import itertools
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from types import SimpleNamespace

UA = "topic-research/2.0 (+https://github.com/xianxianxianyu/agy-moyu)"
SNIPPET_CAP = 4000
README_CAP = 12000
BRIEF_CAP = 300
FIRST_WEB_DATE = "1991-01-01"
TIMEOUT, FETCH_TIMEOUT = 30, 60
MAX_RETRIES = 2
MAX_RETRY_WAIT = 60
POOL = 4
MIN_INTERVAL: dict[str, float] = {
    "api.github.com": 0.4,
    "export.arxiv.org": 1.0,
    "api.alphaxiv.org": 0.35,
    "huggingface.co": 0.3,
}

PRICES = {
    "parallel/search-fast": 0.001,
    "parallel/search-advanced": 0.005,
    "parallel/extract": 0.001,
    "exa/search-lite": 0.004,
    "exa/search-auto": 0.007,
    "exa/search-deep": 0.015,
    "exa/contents": 0.001,
    "deepseek/search": 0.00075,
    "jina/search": 0.05e-6,
    "jina/read": 0.05e-6,
}

HOST_PROVIDER = {
    "api.parallel.ai": "parallel",
    "search.parallel.ai": "parallel",
    "api.exa.ai": "exa",
    "mcp.exa.ai": "exa",
    "api.deepseek.com": "deepseek",
    "s.jina.ai": "jina",
    "r.jina.ai": "jina",
    "huggingface.co": "hf",
    "api.github.com": "github",
    "mcp.grep.app": "grepapp",
    "hn.algolia.com": "hn",
    "api.alphaxiv.org": "alphaxiv",
}
AUTH_HEADERS = {"authorization", "x-api-key"}
LEDGER_BUCKETS = {"search": "searches", "read": "reads", "enrich": "enrich"}

KEY_HELP = {
    "PARALLEL_API_KEY": "https://platform.parallel.ai",
    "EXA_API_KEY": "https://dashboard.exa.ai/api-keys",
    "DEEPSEEK_API_KEY": "https://platform.deepseek.com/api_keys",
    "JINA_API_KEY": "https://jina.ai/api-dashboard/key-manager",
    "GITHUB_TOKEN": "or run `gh auth login`",
    "ALPHAXIV_API_KEY": "https://www.alphaxiv.org → Settings → API Keys",
}

SESSION = uuid.uuid4().hex
RUN = SimpleNamespace(command=None)
WARNINGS: list[str] = []
CALLS: list[dict] = []
_lock = threading.Lock()
_local = threading.local()

ARXIV_ID = r"(?:\d{4}\.\d{4,5}|[a-z][a-z.\-]*/\d{7})"
TRACKING = re.compile(r"^(utm_\w+|ref|ref_src|fbclid|gclid)$")
ITEM_ORDER = (
    "evidence_id", "canon_id", "kind", "id", "title", "url", "canonical_url", "published", "updated",
    "source", "sources", "multi_source_hits", "rrf_score", "question_ids",
    "snippet", "readme_excerpt", "excerpts", "authors", "venue", "metrics", "links", "extra",
)


# ---------------------------------------------------------------- keys, cache, ledger, errors

def keys_file() -> str:
    return os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "secrets", "keys.env")


@functools.lru_cache(maxsize=1)
def _file_keys() -> dict[str, str]:
    try:
        with open(keys_file(), encoding="utf-8") as f:
            lines = f.read().splitlines()
    except OSError:
        return {}
    out: dict[str, str] = {}
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, value = line.removeprefix("export ").split("=", 1)
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        out[name.strip()] = value
    return out


@functools.lru_cache(maxsize=None)
def secret(name: str) -> str | None:
    value = os.environ.get(name, "").strip() or _file_keys().get(name, "").strip()
    if value or name != "GITHUB_TOKEN" or not shutil.which("gh"):
        return value or None
    try:
        out = subprocess.run(["gh", "auth", "token"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    token = out.stdout.strip()
    return token if out.returncode == 0 and token else None


class Fail(Exception):
    """User-facing failure. Messages never contain key values."""

    def __init__(self, message: str, hint: str = "", status: int | None = None, fix: str = ""):
        super().__init__(message)
        self.hint, self.status, self.fix = hint, status, fix


class HttpFail(Fail):
    pass


def need(name: str) -> str:
    key = secret(name)
    if not key:
        help_url = KEY_HELP.get(name, "")
        suffix = f" ({help_url})" if help_url else ""
        raise Fail(f"{name} is not set", hint=f"add {name}=<key> to {keys_file()} or export it{suffix}")
    return key


def warn(message: str) -> None:
    with _lock:
        if message not in WARNINGS:
            WARNINGS.append(message)


def cache_dir() -> str:
    return os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "topic-research")


def _cache_ttl() -> int:
    try:
        return max(0, int(os.environ.get("TOPIC_RESEARCH_CACHE_TTL", "86400")))
    except ValueError:
        return 86400


def cache_digest(key_obj) -> str:
    raw = json.dumps(key_obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def read_cache_root(cache_root: str | None = None) -> str:
    if cache_root:
        return os.path.abspath(os.path.expanduser(cache_root))
    return os.path.join(cache_dir(), "read_cache")


def read_cache_index_path(cache_root: str | None = None) -> str:
    return os.path.join(read_cache_root(cache_root), "index.jsonl")


def _cache_path(namespace: str, key_obj) -> str:
    return os.path.join(read_cache_root(), namespace, f"{cache_digest(key_obj)}.json")


def _iso_mtime(path: str) -> str:
    try:
        return dt.datetime.fromtimestamp(os.path.getmtime(path)).astimezone().isoformat(timespec="seconds")
    except OSError:
        return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def _parse_iso_ts(value: str | None) -> float | None:
    if not value or not isinstance(value, str):
        return None
    s = value.strip()
    if not s:
        return None
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(s)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.datetime.now().astimezone().tzinfo)
        return parsed.timestamp()
    except ValueError:
        return None


def _clean_pdf_title(raw_title: str, snippet: str, arxiv_id: str) -> str:
    t = " ".join(str(raw_title or "").split()).strip()
    is_page_label = bool(re.fullmatch(r"[\w./:-]+\s+p\.\d+", t, re.I))
    if is_page_label or not t:
        for line in str(snippet or "").splitlines():
            clean = re.sub(r"^[#>*`\-\s]+", "", line).strip()
            clean = re.sub(r"<[^>]+>", "", clean).strip()
            if 10 <= len(clean) <= 140 and not clean.startswith("http"):
                return f"{arxiv_id}: {clean}" if arxiv_id and arxiv_id not in clean else clean
    return t or arxiv_id


def _extract_read_cache_entry(
    namespace: str,
    sha256: str,
    file_path: str,
    payload: dict,
    key_obj=None,
    updated_at: str | None = None,
) -> dict:
    items = payload.get("items") if isinstance(payload.get("items"), list) else []
    first = items[0] if items and isinstance(items[0], dict) else {}
    key_dict = key_obj if isinstance(key_obj, dict) else {}

    raw_id = str(first.get("id") or "").split("#", 1)[0]
    arxiv_id = (
        norm_arxiv(payload.get("paper"))
        or norm_arxiv(key_dict.get("paper"))
        or norm_arxiv(first.get("url"))
        or norm_arxiv(raw_id)
        or ""
    )

    url = str(first.get("url") or "").strip()
    if not url:
        key_urls = key_dict.get("urls") if isinstance(key_dict.get("urls"), list) else []
        if key_urls and isinstance(key_urls[0], str):
            url = key_urls[0].strip()
    if not url:
        q = payload.get("query")
        q_list = q if isinstance(q, list) else ([q] if isinstance(q, str) else [])
        for cand in q_list:
            if isinstance(cand, str) and re.match(r"^https?://", cand.strip(), re.I):
                url = cand.strip()
                break
    if not url and arxiv_id:
        url = f"https://www.alphaxiv.org/abs/{arxiv_id}"

    first_snippet = str(first.get("snippet") or "")
    raw_title = str(first.get("title") or "").strip()
    if namespace == "pdf":
        title = _clean_pdf_title(raw_title, first_snippet, arxiv_id) or payload.get("paper") or sha256[:12]
    else:
        title = raw_title or url or sha256[:12]

    queries: list[str] = []
    raw_q = payload.get("query")
    q_candidates = raw_q if isinstance(raw_q, list) else ([raw_q] if isinstance(raw_q, str) else [])
    for q_item in q_candidates:
        if not isinstance(q_item, str):
            continue
        qs = " ".join(q_item.split()).strip()
        if qs and not re.match(r"^https?://", qs, re.I):
            queries.append(qs[:200])

    preview_parts = []
    for it in items[:3]:
        if isinstance(it, dict) and it.get("snippet"):
            preview_parts.append(" ".join(str(it["snippet"]).split()))
    preview_raw = " ".join(preview_parts).strip()
    if len(preview_raw) < 120 and queries:
        preview_raw = (preview_raw + " " + " ; ".join(queries)).strip() if preview_raw else " ; ".join(queries)
    preview = preview_raw[:300]

    entry: dict = {
        "sha256": sha256,
        "namespace": namespace,
        "title": " ".join(str(title).split())[:200],
        "url": url,
        "arxiv_id": arxiv_id,
        "preview": preview,
        "updated_at": updated_at or _iso_mtime(file_path),
        "path": os.path.abspath(file_path),
    }
    if queries:
        entry["queries"] = queries[:4]
    return entry


def _read_index_rows_unlocked(index_path: str) -> list[dict]:
    if not os.path.isfile(index_path):
        return []
    rows: list[dict] = []
    try:
        with open(index_path, encoding="utf-8") as f:
            for line in f:
                s = line.strip()
                if not s:
                    continue
                try:
                    obj = json.loads(s)
                    if isinstance(obj, dict) and obj.get("sha256") and obj.get("namespace"):
                        rows.append(obj)
                except json.JSONDecodeError:
                    continue
    except OSError:
        return []
    return rows


def _write_index_rows_unlocked(index_path: str, rows: list[dict]) -> None:
    os.makedirs(os.path.dirname(index_path), exist_ok=True)
    tmp = f"{index_path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
    os.replace(tmp, index_path)


def _upsert_read_cache_index(entry: dict, cache_root: str | None = None) -> None:
    root = read_cache_root(cache_root)
    os.makedirs(root, exist_ok=True)
    lock_path = os.path.join(root, ".index.lock")
    index_path = os.path.join(root, "index.jsonl")
    key = (entry["namespace"], entry["sha256"])
    with open(lock_path, "a+", encoding="utf-8") as lock_f:
        fcntl.flock(lock_f, fcntl.LOCK_EX)
        rows = _read_index_rows_unlocked(index_path)
        updated = False
        for i, row in enumerate(rows):
            if (row.get("namespace"), row.get("sha256")) == key:
                rows[i] = entry
                updated = True
                break
        if not updated:
            rows.append(entry)
        _write_index_rows_unlocked(index_path, rows)


def ensure_read_cache_index(cache_root: str | None = None) -> dict:
    """Lazily backfill/sync `read_cache/index.jsonl` for existing `{pdf,fetch}/*.json` files."""
    root = read_cache_root(cache_root)
    index_path = os.path.join(root, "index.jsonl")
    if not os.path.isdir(root):
        return {"index_path": index_path, "total": 0, "indexed_new": 0, "pruned": 0}
    os.makedirs(root, exist_ok=True)
    lock_path = os.path.join(root, ".index.lock")
    indexed_new = 0
    pruned = 0
    dirty = not os.path.isfile(index_path)

    with open(lock_path, "a+", encoding="utf-8") as lock_f:
        fcntl.flock(lock_f, fcntl.LOCK_EX)
        existing_rows = _read_index_rows_unlocked(index_path)
        by_key: dict[tuple[str, str], dict] = {
            (r["namespace"], r["sha256"]): r for r in existing_rows
        }
        seen_keys: set[tuple[str, str]] = set()
        next_rows: list[dict] = []

        for ns in ("pdf", "fetch"):
            ns_dir = os.path.join(root, ns)
            if not os.path.isdir(ns_dir):
                continue
            try:
                names = sorted(os.listdir(ns_dir))
            except OSError:
                continue
            for name in names:
                if not name.endswith(".json"):
                    continue
                sha = name[:-5]
                if len(sha) < 8:
                    continue
                file_path = os.path.abspath(os.path.join(ns_dir, name))
                key = (ns, sha)
                seen_keys.add(key)
                prev = by_key.get(key)
                file_mtime = None
                try:
                    file_mtime = os.path.getmtime(file_path)
                except OSError:
                    continue
                if prev and os.path.abspath(prev.get("path") or "") == file_path:
                    prev_ts = _parse_iso_ts(prev.get("updated_at"))
                    if prev_ts is not None and prev_ts + 1.0 >= file_mtime:
                        next_rows.append(prev)
                        continue
                try:
                    with open(file_path, encoding="utf-8") as f:
                        payload = json.load(f)
                    if not isinstance(payload, dict) or not payload.get("items"):
                        continue
                except (OSError, json.JSONDecodeError):
                    continue
                entry = _extract_read_cache_entry(ns, sha, file_path, payload, updated_at=_iso_mtime(file_path))
                next_rows.append(entry)
                indexed_new += 1
                dirty = True

        for key in by_key:
            if key not in seen_keys:
                pruned += 1
                dirty = True

        if dirty and (next_rows or os.path.isfile(index_path)):
            _write_index_rows_unlocked(index_path, next_rows)

    return {
        "index_path": index_path,
        "total": len(next_rows),
        "indexed_new": indexed_new,
        "pruned": pruned,
    }


def _cache_match_tokens(text: str) -> tuple[list[str], list[str]]:
    raw = str(text or "").lower()
    ascii_toks = list(dict.fromkeys(
        t.strip("._/-")
        for t in re.findall(r"[a-z0-9][a-z0-9._/-]*", raw)
        if len(t.strip("._/-")) >= 2
    ))
    cjk_toks: list[str] = []
    for run in re.findall(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+", raw):
        if len(run) == 1:
            cjk_toks.append(run)
        else:
            cjk_toks.append(run)
            for i in range(len(run) - 1):
                cjk_toks.append(run[i : i + 2])
    return ascii_toks, list(dict.fromkeys(cjk_toks))


def search_read_cache(
    query: str,
    limit: int = 8,
    ttl: float | None = None,
    cache_root: str | None = None,
) -> list[dict]:
    """Lexical + arXiv-ID/URL search over indexed `read_cache/index.jsonl` (pure stdlib)."""
    clean_q = " ".join(str(query or "").split()).strip()
    if not clean_q:
        return []
    info = ensure_read_cache_index(cache_root)
    rows = _read_index_rows_unlocked(info["index_path"])
    if not rows:
        return []

    now_ts = time.time()
    q_low = clean_q.lower()
    q_arxiv = norm_arxiv(clean_q)
    q_url = canon_url(clean_q) if re.match(r"^https?://", clean_q, re.I) else ""
    ascii_toks, cjk_toks = _cache_match_tokens(clean_q)
    # Extract arXiv IDs embedded inside natural-language query strings
    embedded_arxiv = {m.lower() for m in re.findall(ARXIV_ID, q_low)}
    if q_arxiv:
        embedded_arxiv.add(q_arxiv)

    scored: list[tuple[float, dict]] = []
    for row in rows:
        if ttl is not None:
            row_ts = _parse_iso_ts(row.get("updated_at"))
            if row_ts is None:
                try:
                    row_ts = os.path.getmtime(row.get("path") or "")
                except OSError:
                    row_ts = None
            if row_ts is None or (now_ts - row_ts) > ttl:
                continue

        title = str(row.get("title") or "").lower()
        url = str(row.get("url") or "").lower()
        aid = str(row.get("arxiv_id") or "").lower()
        preview = str(row.get("preview") or "").lower()
        queries = " ".join(str(x) for x in (row.get("queries") or [])).lower()

        score = 0.0
        if aid and aid in embedded_arxiv:
            score += 20.0
        if q_url and url and canon_url(url) == q_url:
            score += 20.0
        if len(q_low) >= 3 and (q_low in title or q_low in preview or q_low in queries):
            score += 4.0

        for tok in ascii_toks:
            weight = 1.6 if len(tok) >= 5 else 1.2
            if tok in title or tok in aid:
                score += weight * 2.0
            elif tok in queries:
                score += weight * 1.4
            elif tok in preview or tok in url:
                score += weight * 1.0

        for tok in cjk_toks:
            weight = 2.0 if len(tok) >= 3 else 1.1
            if tok in title:
                score += weight * 2.0
            elif tok in queries:
                score += weight * 1.4
            elif tok in preview:
                score += weight * 1.0

        if score > 0:
            scored.append((round(score, 3), {**row, "score": round(score, 3)}))

    scored.sort(key=lambda pair: (-pair[0], str(pair[1].get("title") or "")))
    return [row for _, row in scored[: max(1, int(limit))]]


def cache_get(namespace: str, key_obj, *, enabled: bool = True) -> dict | None:
    ttl = _cache_ttl()
    if not enabled or ttl <= 0:
        return None
    path = _cache_path(namespace, key_obj)
    try:
        if not os.path.isfile(path) or (time.time() - os.path.getmtime(path)) > ttl:
            return None
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict) and data.get("items"):
            return data
    except (OSError, json.JSONDecodeError):
        return None
    return None


def cache_put(namespace: str, key_obj, payload: dict, *, enabled: bool = True) -> str | None:
    if not enabled or _cache_ttl() <= 0 or not payload.get("items"):
        return None
    digest = cache_digest(key_obj)
    path = os.path.join(read_cache_root(), namespace, f"{digest}.json")
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        os.replace(tmp, path)
        entry = _extract_read_cache_entry(
            namespace, digest, path, payload, key_obj=key_obj, updated_at=_iso_mtime(path)
        )
        _upsert_read_cache_index(entry)
        return digest
    except OSError:
        return None


# ---------------------------------------------------------------- global content-addressed corpus (SSOT)

def corpus_root(explicit: str | None = None) -> str | None:
    """Resolve global corpus root: explicit > MOYU_CORPUS_ROOT > ~/.moyu/corpus.

    An explicit empty env var `MOYU_CORPUS_ROOT=""` disables global corpus I/O
    for hermetic unit tests unless `explicit` is supplied.
    """
    raw_explicit = (explicit or "").strip()
    if raw_explicit:
        return os.path.abspath(os.path.expanduser(raw_explicit))
    if "MOYU_CORPUS_ROOT" in os.environ:
        env_raw = os.environ.get("MOYU_CORPUS_ROOT", "").strip()
        if not env_raw:
            return None
        return os.path.abspath(os.path.expanduser(env_raw))
    return os.path.abspath(os.path.expanduser("~/.moyu/corpus"))


def canon_id_for_url(url: str, key: str | None = None) -> str:
    """Compute canonical content-addressed ID (`arxiv:*`, `doi:*`, `gh:*/*`, or `url:<sha12>`)."""
    raw_key = str(key or "").strip()
    raw_url = str(url or "").strip()

    if raw_key:
        k_low = raw_key.lower()
        if k_low.startswith("arxiv:"):
            aid = norm_arxiv(raw_key[6:]) or k_low[6:].strip()
            if aid:
                return f"arxiv:{aid}"
        elif k_low.startswith("doi:"):
            d = norm_doi(raw_key[4:]) or k_low[4:].strip()
            if d:
                return f"arxiv:{d[15:]}" if d.startswith("10.48550/arxiv.") else f"doi:{d}"
        elif k_low.startswith("gh:"):
            parts = raw_key[3:].strip().strip("/").lower()
            if parts and "/" in parts:
                return f"gh:{parts}"
        elif re.fullmatch(r"url:[0-9a-f]{12}", k_low):
            return k_low

    if raw_url:
        uid = url_id(raw_url)
        if uid.startswith(("arxiv:", "doi:", "gh:")):
            return uid
        cu = canon_url(raw_url)
        digest = hashlib.sha256(cu.encode("utf-8")).hexdigest()[:12]
        return f"url:{digest}"

    if raw_key:
        if raw_key.lower().startswith("url:"):
            rest = raw_key[4:].strip()
            norm_rest = canon_url(rest) if re.match(r"^https?://", rest, re.I) else rest
            return "url:" + hashlib.sha256(norm_rest.encode("utf-8")).hexdigest()[:12]
        return "url:" + hashlib.sha256(raw_key.encode("utf-8")).hexdigest()[:12]
    return ""


def corpus_safe_id(canon_id: str) -> str:
    """Deterministically convert a `canon_id` into a filesystem-safe filename stem."""
    raw = str(canon_id or "").strip()
    s = raw.replace(":", "__").replace("/", "__").replace("\\", "__")
    s = re.sub(r"[^A-Za-z0-9._-]+", "_", s)
    while ".." in s:
        s = s.replace("..", "_")
    s = s.strip("._")
    return s or "item"


def _merge_corpus_text(existing: str, incoming: str) -> str:
    ex = (existing or "").strip()
    inc = (incoming or "").strip()
    if not inc:
        return ex
    if not ex:
        return inc
    if inc in ex:
        return ex
    ex_norm = " ".join(ex.split())
    extra_paras = []
    for para in re.split(r"\n{2,}", inc):
        p = para.strip()
        if p and " ".join(p.split()) not in ex_norm:
            extra_paras.append(p)
    if not extra_paras:
        return ex
    return ex + "\n\n" + "\n\n".join(extra_paras)


def _merge_corpus_dicts(dst: dict | None, src: dict | None) -> dict:
    out = dict(dst or {})
    for k, v in (src or {}).items():
        if v in (None, "", [], {}):
            continue
        if k not in out or out[k] in (None, "", [], {}):
            out[k] = v
    return out


def _unique_list_extend(base: list, extra: list) -> list:
    out = [x for x in (base or []) if x]
    for x in (extra or []):
        if x and x not in out:
            out.append(x)
    return out


def _read_catalog_rows_unlocked(catalog_path: str) -> list[dict]:
    if not os.path.isfile(catalog_path):
        return []
    rows: list[dict] = []
    try:
        with open(catalog_path, encoding="utf-8") as f:
            for line in f:
                s = line.strip()
                if not s:
                    continue
                try:
                    obj = json.loads(s)
                    if isinstance(obj, dict) and obj.get("canon_id"):
                        rows.append(obj)
                except json.JSONDecodeError:
                    continue
    except OSError:
        return []
    return rows


def _write_json_atomic(path: str, data: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def _write_text_atomic(path: str, text: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def upsert_corpus_item(
    item: dict,
    *,
    vault_ref: str | None = None,
    raw_text: str = "",
    readme: str = "",
    fulltext: str = "",
    corpus_root_arg: str | None = None,
) -> dict | None:
    """Atomically upsert a canonical source into `~/.moyu/corpus/` with `vault_refs` backlinks."""
    root = corpus_root(corpus_root_arg)
    if root is None:
        return None
    raw_url = str(item.get("canonical_url") or item.get("url") or "").strip()
    cu = canon_url(raw_url) if raw_url else ""
    cid = str(item.get("canon_id") or "").strip() or canon_id_for_url(cu or raw_url, key=item.get("key") or item.get("id"))
    if not cid:
        return None

    safe_id = corpus_safe_id(cid)
    items_dir = os.path.join(root, "items")
    fulltext_dir = os.path.join(root, "fulltext")
    item_path = os.path.join(items_dir, f"{safe_id}.json")
    fulltext_path = os.path.join(fulltext_dir, f"{safe_id}.md")
    catalog_path = os.path.join(root, "catalog.jsonl")
    lock_path = os.path.join(root, ".corpus.lock")
    now = dt.datetime.now().astimezone().isoformat(timespec="seconds")

    os.makedirs(items_dir, exist_ok=True)
    with open(lock_path, "a+", encoding="utf-8") as lock_f:
        fcntl.flock(lock_f, fcntl.LOCK_EX)
        existing: dict = {}
        if os.path.isfile(item_path):
            try:
                with open(item_path, encoding="utf-8") as f:
                    loaded = json.load(f)
                if isinstance(loaded, dict):
                    existing = loaded
            except (OSError, json.JSONDecodeError):
                existing = {}

        incoming_refs = [vault_ref] if vault_ref else []
        if isinstance(item.get("vault_refs"), list):
            incoming_refs.extend(str(r).strip() for r in item["vault_refs"] if str(r).strip())
        vault_refs = _unique_list_extend(existing.get("vault_refs") or [], incoming_refs)

        merged_raw = _merge_corpus_text(existing.get("raw_text") or "", raw_text or item.get("raw_text") or item.get("snippet") or "")
        merged_readme = _merge_corpus_text(existing.get("readme") or "", readme or item.get("readme") or "")
        sources = _unique_list_extend(
            existing.get("sources") or [],
            list(item.get("sources") or ([item["source"]] if item.get("source") else [])),
        )
        objectives = _unique_list_extend(existing.get("objectives") or [], list(item.get("objectives") or []))

        clean_fulltext = (fulltext or "").strip()
        if clean_fulltext:
            _write_text_atomic(fulltext_path, clean_fulltext + "\n")
        has_fulltext = bool(clean_fulltext) or os.path.isfile(fulltext_path)

        prev_title = str(existing.get("title") or "").strip()
        new_title = " ".join(str(item.get("title") or "").split()).strip()
        title = prev_title if (prev_title and len(prev_title) >= len(new_title)) else (new_title or prev_title)

        kind = str(existing.get("kind") or item.get("kind") or "web")
        if kind == "web" and item.get("kind") in ("paper", "repo", "discussion"):
            kind = str(item["kind"])

        updated_val = item.get("updated") or existing.get("updated")
        if existing.get("updated") and item.get("updated") and str(existing["updated"]) > str(item["updated"]):
            updated_val = existing["updated"]

        detail_record = prune({
            "canon_id": cid,
            "key": str(item.get("key") or item.get("id") or existing.get("key") or cid),
            "url": str(item.get("url") or existing.get("url") or cu),
            "canonical_url": cu or str(existing.get("canonical_url") or ""),
            "kind": kind,
            "title": title,
            "published": existing.get("published") or item.get("published"),
            "updated": updated_val,
            "authors": existing.get("authors") or item.get("authors"),
            "metrics": _merge_corpus_dicts(item.get("metrics"), existing.get("metrics")),
            "links": _merge_corpus_dicts(existing.get("links"), item.get("links")),
            "sources": sources,
            "objectives": objectives,
            "raw_text": merged_raw,
            "readme": merged_readme or None,
            "has_fulltext": has_fulltext,
            "fulltext_path": os.path.abspath(fulltext_path) if has_fulltext else None,
            "read_cache_sha256": existing.get("read_cache_sha256") or item.get("read_cache_sha256"),
            "updated_at": now,
            "vault_refs": vault_refs,
        })
        detail_record["has_fulltext"] = has_fulltext
        detail_record["vault_refs"] = vault_refs
        _write_json_atomic(item_path, detail_record)

        preview_src = " ".join((merged_raw or merged_readme or clean_fulltext).split()).strip()
        catalog_row = prune({
            "canon_id": cid,
            "key": detail_record.get("key"),
            "url": detail_record.get("url"),
            "canonical_url": detail_record.get("canonical_url"),
            "kind": kind,
            "title": title,
            "published": detail_record.get("published"),
            "authors": detail_record.get("authors"),
            "metrics": detail_record.get("metrics"),
            "links": detail_record.get("links"),
            "preview": preview_src[:300],
            "updated_at": now,
        })
        catalog_row["has_fulltext"] = has_fulltext
        catalog_row["vault_refs"] = vault_refs

        rows = _read_catalog_rows_unlocked(catalog_path)
        replaced = False
        for i, row in enumerate(rows):
            if row.get("canon_id") == cid:
                rows[i] = catalog_row
                replaced = True
                break
        if not replaced:
            rows.append(catalog_row)
        _write_index_rows_unlocked(catalog_path, rows)

    return catalog_row


def load_corpus_catalog(corpus_root_arg: str | None = None) -> list[dict]:
    """Load all rows from global corpus `catalog.jsonl` (returns [] if disabled or absent)."""
    root = corpus_root(corpus_root_arg)
    if root is None:
        return []
    return _read_catalog_rows_unlocked(os.path.join(root, "catalog.jsonl"))


def load_corpus_grounded_urls(corpus_root_arg: str | None = None) -> tuple[set[str], set[str], int]:
    """Return `(canonical_urls, url_keys, catalog_count)` from global corpus `catalog.jsonl`."""
    rows = load_corpus_catalog(corpus_root_arg)
    canon_urls: set[str] = set()
    url_keys: set[str] = set()
    for row in rows:
        for fld in ("canonical_url", "url"):
            val = str(row.get(fld) or "").strip()
            if val:
                canon_urls.add(canon_url(val).lower())
                url_keys.add(url_id(val))
        for fld in ("canon_id", "key"):
            k = str(row.get(fld) or "").strip()
            if k:
                url_keys.add(k)
        links = row.get("links") if isinstance(row.get("links"), dict) else {}
        for lval in links.values():
            vals = lval if isinstance(lval, list) else [lval]
            for lv in vals:
                if isinstance(lv, str) and lv.startswith("http"):
                    canon_urls.add(canon_url(lv).lower())
                    url_keys.add(url_id(lv))
    return canon_urls, url_keys, len(rows)


def ledger_path() -> str:
    return os.path.join(cache_dir(), "ledger.jsonl")


def _log_call(url: str, headers: dict, status) -> None:
    s = urllib.parse.urlsplit(url)
    row = {
        "ts": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        "command": RUN.command,
        "provider": HOST_PROVIDER.get(s.hostname, s.hostname),
        "endpoint": s.path[:80] or "/",
        "keyless": not any(h.lower() in AUTH_HEADERS for h in headers),
        "status": status,
        "n": 1,
        "est_usd": 0.0,
    }
    _local.row = row
    with _lock:
        CALLS.append(row)


def account(*, price: str | None = None, units: float = 1, usd=None, n: int | None = None,
            endpoint: str | None = None) -> None:
    row = _local.row
    if usd is not None or price:
        row["units"] = units
        row["est_usd"] = round(float(usd) if usd is not None else PRICES[price] * units, 8)
    if n is not None:
        row["n"] = n
    if endpoint:
        row["endpoint"] = endpoint


def flush_ledger() -> None:
    if not CALLS:
        return
    try:
        os.makedirs(cache_dir(), exist_ok=True)
        with open(ledger_path(), "a", encoding="utf-8") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            f.write("".join(json.dumps(r) + "\n" for r in CALLS))
    except OSError as e:
        warn(f"ledger not written: {e}")


# ---------------------------------------------------------------- HTTP & MCP

class Resp:
    def __init__(self, status, headers, body: bytes):
        self.status, self.headers, self.body = status, headers, body

    def json(self):
        return json.loads(self.body.decode("utf-8")) if self.body.strip() else None

    @property
    def text(self) -> str:
        return self.body.decode("utf-8", "replace")


@contextlib.contextmanager
def host_slot(host: str):
    gap = MIN_INTERVAL.get(host)
    if not gap or os.environ.get("TOPIC_RESEARCH_DISABLE_RATELIMIT") == "1":
        yield
        return
    folder = os.path.join(cache_dir(), "ratelimit")
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, host), "a+") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        f.seek(0)
        try:
            last = float(f.read().strip() or 0)
        except ValueError:
            last = 0.0
        time.sleep(max(0.0, last + gap - time.time()))
        try:
            yield
        finally:
            f.seek(0)
            f.truncate()
            f.write(f"{time.time():.3f}")
            f.flush()


def _retry_after(headers) -> float | None:
    value = headers.get("Retry-After") if headers else None
    if not value:
        return None
    try:
        return max(0.0, float(value))
    except ValueError:
        try:
            return max(0.0, email.utils.parsedate_to_datetime(value).timestamp() - time.time())
        except (TypeError, ValueError):
            return None


def _error_text(raw: bytes) -> str:
    text = raw.decode("utf-8", "replace").strip()
    try:
        data = json.loads(text)
    except ValueError:
        data = None
    if isinstance(data, dict):
        err = data.get("error")
        for candidate in (err.get("message") if isinstance(err, dict) else err, data.get("message"),
                          data.get("detail"), data.get("readableMessage")):
            if isinstance(candidate, str) and candidate:
                return candidate[:300]
    title = re.search(r"<title>(.*?)</title>", text, re.S | re.I)
    if title:
        return " ".join(title.group(1).split())[:200]
    return " ".join(text.split())[:300]


def http(url: str, *, method="GET", params=None, headers=None, body=None, timeout=TIMEOUT,
         accept="application/json", retries: int | None = None) -> Resp:
    if params:
        query = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
        url = f"{url}{'&' if '?' in url else '?'}{query}"
    data = None if body is None else json.dumps(body).encode("utf-8")
    hdrs = {"User-Agent": UA, "Accept": accept}
    if data is not None:
        hdrs["Content-Type"] = "application/json"
    hdrs.update(headers or {})
    host = urllib.parse.urlsplit(url).hostname or url
    max_retries = MAX_RETRIES if retries is None else max(0, retries)
    for attempt in range(max_retries + 1):
        request = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        try:
            with host_slot(host), urllib.request.urlopen(request, timeout=timeout) as r:
                resp = Resp(r.status, r.headers, r.read())
            _log_call(url, hdrs, resp.status)
            return resp
        except urllib.error.HTTPError as e:
            raw = e.read() or b""
            if (e.code == 429 or e.code >= 500) and attempt < max_retries:
                wait = _retry_after(e.headers)
                wait = 2.0 * (attempt + 1) if wait is None else wait
                if wait <= MAX_RETRY_WAIT:
                    time.sleep(wait)
                    continue
            _log_call(url, hdrs, e.code)
            raise HttpFail(f"{host}: HTTP {e.code}: {_error_text(raw)}", status=e.code) from None
        except (urllib.error.URLError, OSError) as e:
            _log_call(url, hdrs, None)
            raise Fail(f"{host}: {getattr(e, 'reason', None) or e}") from None
    raise AssertionError("unreachable")


def get_json(url, **kw):
    return http(url, **kw).json()


def post_json(url, body, **kw):
    return http(url, method="POST", body=body, **kw).json()


def optional(fn, *args):
    try:
        return fn(*args)
    except HttpFail as e:
        if e.status == 404:
            return None
        raise


def pmap(fn, xs, workers=POOL):
    xs = list(xs)
    if len(xs) <= 1:
        return [fn(x) for x in xs]
    with cf.ThreadPoolExecutor(max_workers=min(workers, len(xs))) as pool:
        return list(pool.map(fn, xs))


def mcp_text(result: dict) -> str:
    return "\n".join(c.get("text", "") for c in result.get("content") or [] if c.get("type") == "text")


def mcp(endpoint: str, method: str, params: dict | None = None, timeout=TIMEOUT, headers=None,
        retries: int | None = None) -> dict:
    message = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}
    resp = http(endpoint, method="POST", body=message, timeout=timeout, headers=headers,
                accept="application/json, text/event-stream", retries=retries)
    account(endpoint=f"mcp:{(params or {}).get('name') or method}")
    if "text/event-stream" in (resp.headers.get("Content-Type") or ""):
        events = [json.loads(line[5:]) for line in resp.text.splitlines()
                  if line.startswith("data:") and line[5:].strip()]
        reply = next((m for m in reversed(events) if "result" in m or "error" in m), {})
    else:
        reply = resp.json() or {}
    host = urllib.parse.urlsplit(endpoint).hostname
    if reply.get("error"):
        raise Fail(f"{host}: {method}: {reply['error'].get('message')}")
    result = reply.get("result") or {}
    if result.get("isError"):
        raise Fail(f"{host}: {params.get('name') if params else method}: {mcp_text(result)[:300]}")
    return result


def mcp_tool(endpoint: str, tool: str, args: dict, timeout=TIMEOUT, headers=None,
             retries: int | None = None) -> dict:
    return mcp(endpoint, "tools/call", {"name": tool, "arguments": args}, timeout, headers, retries=retries)


def run_chain(choice: str, backends, spec):
    """auto: every keyed backend in order, then keyless ones; explicit: keyed, else keyless, else a key error."""
    plan = [(name, False, keyed) for name, env, keyed, _ in backends if choice in ("auto", name) and secret(env)]
    if choice == "auto":
        plan += [(name, True, keyless) for name, _, _, keyless in backends if keyless]
    elif not plan:
        name, env, _, keyless = next(b for b in backends if b[0] == choice)
        if not keyless:
            need(env)
        plan = [(name, True, keyless)]
    errors = []
    for name, keyless, fn in plan:
        try:
            items = fn(spec)
        except Fail as e:
            errors.append(f"{name}{' (keyless)' if keyless else ''}: {e}")
            continue
        for e in errors:
            warn(f"fell back after {e}")
        return items, name, keyless
    envs = ", ".join(env for name, env, _, _ in backends if choice in ("auto", name))
    raise Fail("; ".join(errors), hint=f"keyless endpoints failed or were rate-limited; set one of {envs}")


# ---------------------------------------------------------------- normalization

def prune(value):
    if isinstance(value, dict):
        value = {k: prune(v) for k, v in value.items()}
        return {k: v for k, v in value.items() if v not in (None, "", [], {})}
    if isinstance(value, list):
        return [v for v in (prune(v) for v in value) if v not in (None, "", [], {})]
    return value


def day(value) -> str | None:
    m = re.match(r"[12]\d{3}(?:-\d{2}-\d{2})?", str(value or "").strip())
    return m.group(0) if m else None


def is_before(date: str | None, after: str | None) -> bool:
    return bool(date and after and date < after[: len(date)])


def clip(text, cap: int) -> str:
    return (text or "").strip()[:cap]


def canon_url(url: str) -> str:
    s = urllib.parse.urlsplit(url.strip())
    host = (s.hostname or "").lower()
    host = host[4:] if host.startswith("www.") else host
    if s.port and s.port not in (80, 443):
        host = f"{host}:{s.port}"
    query = urllib.parse.urlencode([(k, v) for k, v in urllib.parse.parse_qsl(s.query, keep_blank_values=True)
                                    if not TRACKING.match(k)])
    scheme = "https" if s.scheme in ("http", "https") else s.scheme
    return urllib.parse.urlunsplit((scheme, host, s.path.rstrip("/"), query, ""))


def norm_doi(doi) -> str | None:
    doi = re.sub(r"^(?:https?://(?:dx\.)?doi\.org/|doi:)", "", str(doi or "").strip(), flags=re.I).lower()
    return doi if doi.startswith("10.") else None


def norm_arxiv(value) -> str | None:
    value = re.sub(r"^(?:arxiv:|https?://(?:arxiv|alphaxiv)\.org/(?:abs|pdf|html)/)", "", str(value or "").strip(), flags=re.I)
    m = re.fullmatch(rf"({ARXIV_ID})(?:v\d+)?(?:\.pdf)?/?", value, re.I)
    return m.group(1).lower() if m else None


def url_id(url: str) -> str:
    m = (re.search(rf"(?:arxiv|alphaxiv)\.org/(?:abs|pdf|html)/({ARXIV_ID})", url, re.I)
         or re.search(r"huggingface\.co/papers/(\d{4}\.\d{4,5})", url))
    if m:
        return f"arxiv:{m.group(1).lower()}"
    m = re.match(r"https?://(?:dx\.)?doi\.org/(10\.\S+)", url, re.I)
    if m:
        doi = norm_doi(m.group(1))
        return f"arxiv:{doi[15:]}" if doi and doi.startswith("10.48550/arxiv.") else f"doi:{doi}"
    m = re.match(r"https?://(?:www\.)?github\.com/([\w.-]+)/([\w.-]+?)(?:\.git)?/?$", url, re.I)
    if m:
        return f"gh:{m.group(1)}/{m.group(2)}".lower()
    return "url:" + canon_url(url)


def web_item(kind, source, url, title, snippet, published=None, authors=None, extra=None) -> dict:
    date = day(published)
    if is_before(date, FIRST_WEB_DATE):
        date, extra = None, {**(extra or {}), "date_invalid": True}
    return {
        "kind": kind,
        "id": url_id(url or ""),
        "title": " ".join(str(title or "").split()),
        "url": url,
        "published": date,
        "source": source,
        "snippet": (snippet or "").strip(),
        "authors": authors,
        "extra": extra,
    }


def dedupe(items):
    seen, out = set(), []
    for it in items:
        if it["id"] not in seen:
            seen.add(it["id"])
            out.append(it)
    return out


def take_per_group(groups, quota: int) -> list:
    seen, taken, out = set(), [0] * len(groups), []
    for row in itertools.zip_longest(*groups):
        for i, it in enumerate(row):
            if it is not None and taken[i] < quota and it["id"] not in seen:
                seen.add(it["id"])
                taken[i] += 1
                out.append(it)
    return out


def mark_undated(items, after: str | None) -> None:
    undated = [it for it in items if after and not it.get("published")]
    for it in undated:
        it["extra"] = {**(it.get("extra") or {}), "undated": True}
    if undated:
        warn(f"--after {after}: kept {len(undated)} undated item(s), marked extra.undated")


def clamp_n(label: str, n: int, maximum: int) -> int:
    if n > maximum:
        warn(f"{label}: -n {n} is above its max of {maximum} per request; using {maximum}")
    return min(n, maximum)


def domain_match(url: str, entries) -> bool:
    s = urllib.parse.urlsplit(url or "")
    host = (s.hostname or "").lower()
    host = host[4:] if host.startswith("www.") else host
    for entry in entries:
        domain, _, path = entry.lower().strip().removeprefix("www.").partition("/")
        hit = host.endswith(domain) if domain.startswith(".") else host == domain or host.endswith("." + domain)
        if hit and (not path or s.path.lstrip("/").startswith(path.rstrip("/"))):
            return True
    return False


# ---------------------------------------------------------------- CLI runner

class JsonArgParser(argparse.ArgumentParser):
    def error(self, message):
        raise Fail(message, hint=self.format_usage().strip())


def date_arg(value: str) -> str:
    try:
        dt.datetime.strptime(value, "%Y-%m-%d")
    except ValueError:
        raise argparse.ArgumentTypeError(f"expected YYYY-MM-DD, got {value!r}") from None
    return value


def since_arg(value: str) -> str:
    try:
        dt.datetime.fromisoformat(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"expected YYYY-MM-DD or an ISO timestamp, got {value!r}") from None
    return value


def make_common_parser(top_parser: argparse.ArgumentParser) -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    for parser, save, brief in ((top_parser, None, False), (common, argparse.SUPPRESS, argparse.SUPPRESS)):
        parser.add_argument("--save", metavar="FILE", default=save, help="also write the full JSON to FILE")
        parser.add_argument("--brief", action="store_true", default=brief,
                            help="stdout: snippets cut to 300 chars; no extra; links only pdf/code")
    return common


def finish_item(it: dict) -> dict:
    it = {k: it[k] for k in ITEM_ORDER if k in it}
    if len(it.get("published") or "") == 4:
        it["extra"] = {**(it.get("extra") or {}), "date_precision": "year"}
    return prune(it)


def brief_item(it: dict) -> dict:
    out = {}
    for k, v in it.items():
        if k == "extra":
            continue
        if k == "snippet":
            v = v[:BRIEF_CAP]
        elif k == "links":
            v = {lk: lv for lk, lv in v.items() if lk in ("pdf", "code")}
        if v:
            out[k] = v
    return out


def save_json(path: str, obj: dict) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def run_cli(build_parser, commands: dict, kinds: dict, prog_name: str,
            *, budget_n_fn=None, argv=None, fix_fn=None) -> int:
    WARNINGS.clear()
    CALLS.clear()
    argv = sys.argv[1:] if argv is None else argv
    command, a = next((x for x in argv if not x.startswith("-")), None), None
    try:
        a = build_parser().parse_args(argv)
        RUN.command = a.command
        payload = commands[a.command](a)
        if "items" in payload:
            payload["items"] = [finish_item(it) for it in payload["items"]]
        out, code = {"command": a.command, **payload}, 0
    except Fail as e:
        cmd_name = getattr(a, "command", command)
        fix = e.fix or (fix_fn(cmd_name, str(e)) if fix_fn else "")
        out = {"ok": False, "command": cmd_name, "error": str(e), "hint": e.hint}
        if fix:
            out["fix"] = fix
        code = 2
    except Exception as e:  # noqa: BLE001
        cmd_name = getattr(a, "command", command)
        fix = fix_fn(cmd_name, str(e)) if fix_fn else ""
        out = {"ok": False, "command": cmd_name, "error": f"{type(e).__name__}: {e}",
               "hint": f"unexpected failure in {prog_name}"}
        if fix:
            out["fix"] = fix
        code = 2

    cmd = getattr(a, "command", None) or ""
    kind = kinds.get(cmd)
    if CALLS and kind in LEDGER_BUCKETS:
        n_units = budget_n_fn(a) if budget_n_fn else 1
        CALLS.append({
            "ts": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
            "command": cmd,
            "kind": kind,
            "budget": True,
            "est_usd": 0.0,
            "n": n_units,
        })
    flush_ledger()

    if code == 0:
        out.update(warnings=list(WARNINGS), cost_usd=round(sum(r["est_usd"] for r in CALLS), 6))
    save, brief = getattr(a, "save", None), getattr(a, "brief", False)
    if save:
        out["saved"] = os.path.abspath(save)
        try:
            save_json(save, out)
        except OSError as e:
            del out["saved"]
            out.setdefault("warnings", []).append(f"--save failed: {e}")
            brief = False
    if brief and "items" in out:
        out = {**out, "items": [brief_item(it) for it in out["items"]]}
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return code

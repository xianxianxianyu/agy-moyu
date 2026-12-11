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
MIN_INTERVAL: dict[str, float] = {}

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
    "evidence_id", "kind", "id", "title", "url", "canonical_url", "published", "updated",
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


def _cache_path(namespace: str, key_obj) -> str:
    raw = json.dumps(key_obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    return os.path.join(cache_dir(), "read_cache", namespace, f"{digest}.json")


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


def cache_put(namespace: str, key_obj, payload: dict, *, enabled: bool = True) -> None:
    if not enabled or _cache_ttl() <= 0 or not payload.get("items"):
        return
    path = _cache_path(namespace, key_obj)
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        os.replace(tmp, path)
    except OSError:
        pass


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
    if not gap:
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

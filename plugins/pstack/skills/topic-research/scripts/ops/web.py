#!/usr/bin/env python3
"""Professional Web Search Cluster operator (`search` / `web` and `fetch`).

Backends: Parallel (default, keyless MCP fallback), Exa (keyless MCP fallback),
DeepSeek (Chinese/affordable backstop), and Jina (reader works keyless).
"""
from __future__ import annotations

import functools
import json
import re
import sys
from types import SimpleNamespace

import _core as core

PARALLEL_API = "https://api.parallel.ai"
PARALLEL_MCP = "https://search.parallel.ai/mcp"
EXA_API = "https://api.exa.ai"
EXA_MCP = "https://mcp.exa.ai/mcp"
DEEPSEEK_API = "https://api.deepseek.com"
JINA_SEARCH = "https://s.jina.ai/search"
JINA_READER = "https://r.jina.ai/"

CATEGORY_HINT = {
    "paper": "Prefer research papers and technical reports.",
    "news": "Prefer news coverage.",
    "github": "Prefer GitHub repositories.",
}
EXA_CATEGORY = {"paper": "publication", "news": "news"}
WEB_NATIVE = {
    "parallel": {"mode", "after", "domains"},
    "exa": {"mode", "after", "domains", "paper", "news"},
    "deepseek": {"after", "domains"},
    "jina": {"domains"},
}
WEB_OBJECTIVE = {"parallel", "exa", "deepseek"}
EXA_RECORD = re.compile(r"^(?:Title: |# )(.*)\nURL: (\S+)\n", re.M)
FETCH_OBJECTIVE = {("parallel", False), ("parallel", True), ("exa", False)}
MD_LINK = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")


# ---------------------------------------------------------------- search

def web_spec(a) -> SimpleNamespace:
    include = list(a.include_domain)
    if a.category == "github" and "github.com" not in include:
        include.append("github.com")
    hints = [CATEGORY_HINT[a.category]] if a.category else []
    if include:
        hints.append("Only use sources from: " + ", ".join(include) + ".")
    if a.exclude_domain:
        hints.append("Exclude sources from: " + ", ".join(a.exclude_domain) + ".")
    if a.after:
        hints.append(f"Only content published on or after {a.after}.")
    objective = a.objective or "Find material about: " + "; ".join(a.query)
    return SimpleNamespace(
        queries=a.query,
        objective=" ".join([objective, *hints]),
        mode=a.mode or "fast",
        explicit_mode=a.mode is not None,
        n=a.n,
        include=include,
        exclude=list(a.exclude_domain),
        after=a.after,
        category=a.category,
    )


def web_flag_warnings(name: str, keyless: bool, spec) -> None:
    native = set() if keyless else WEB_NATIVE[name]
    label = f"{name} (keyless)" if keyless else name
    how = "only hinted in the objective" if name in WEB_OBJECTIVE else "not supported server-side"
    if spec.explicit_mode and "mode" not in native:
        core.warn(f"{label}: --mode is not supported; ignored")
    if spec.category in ("paper", "news") and spec.category not in native:
        core.warn(f"{label}: --category {spec.category} is {how}")
    if spec.category == "github" and "domains" not in native:
        core.warn(f"{label}: --category github is {how}; results are post-filtered to github.com")
    if spec.after and "after" not in native:
        core.warn(f"{label}: --after is {how}; results are post-filtered on known dates")


def parallel_item(r: dict, kind: str, cap: int) -> dict:
    text = r.get("full_content") or "\n\n".join(r.get("excerpts") or [])
    return core.web_item(kind, "parallel", r.get("url"), r.get("title"), core.clip(text, cap),
                         published=r.get("publish_date"))


def web_parallel(spec):
    total = spec.n * len(spec.queries)
    body = core.prune({
        "objective": spec.objective,
        "search_queries": spec.queries,
        "mode": spec.mode,
        "max_chars_total": core.SNIPPET_CAP * total,
        "advanced_settings": {
            "max_results": total,
            "source_policy": {
                "include_domains": spec.include,
                "exclude_domains": spec.exclude,
                "after_date": spec.after,
            },
        },
    })
    data = core.post_json(f"{PARALLEL_API}/v1/search", body, headers={"x-api-key": core.need("PARALLEL_API_KEY")})
    core.account(price=f"parallel/search-{spec.mode}", n=len(spec.queries))
    for w in data.get("warnings") or []:
        core.warn(f"parallel: {w.get('message')}")
    results = data.get("results") or []
    if len(results) < total and len(spec.queries) > 1:
        core.warn(f"parallel: asked for {total} results over {len(spec.queries)} query strings, got {len(results)}; "
                  "split query strings across calls when you need more")
    return [[parallel_item(r, "web", core.SNIPPET_CAP) for r in results]]


def web_parallel_mcp(spec):
    core.clamp_n("parallel (keyless)", spec.n, 10)
    site = f" site:{spec.include[0]}" if len(spec.include) == 1 and "/" not in spec.include[0] else ""

    def one(query):
        result = core.mcp_tool(PARALLEL_MCP, "web_search",
                               {"objective": spec.objective, "search_queries": [query + site], "session_id": core.SESSION})
        data = result.get("structuredContent") or json.loads(core.mcp_text(result) or "{}")
        return [parallel_item(r, "web", core.SNIPPET_CAP) for r in data.get("results") or []]

    return core.pmap(one, spec.queries)


def exa_item(r: dict, kind: str, cap: int) -> dict:
    text = "\n\n".join(r.get("highlights") or []) or r.get("text") or r.get("summary")
    author = r.get("author")
    return core.web_item(kind, "exa", r.get("url"), r.get("title"), core.clip(text, cap),
                         published=r.get("publishedDate"), authors=[author] if author else None)


def web_exa(spec):
    key = core.need("EXA_API_KEY")
    kind = "lite" if spec.mode == "fast" else "auto"
    n = core.clamp_n("exa", spec.n, 100)

    def one(query):
        body = core.prune({
            "query": query,
            "type": kind,
            "numResults": n,
            "objective": spec.objective,
            "category": EXA_CATEGORY.get(spec.category),
            "includeDomains": spec.include,
            "excludeDomains": spec.exclude,
            "startPublishedDate": f"{spec.after}T00:00:00.000Z" if spec.after else None,
            "contents": {"highlights": {"maxCharacters": core.SNIPPET_CAP, "query": spec.objective}},
        })
        data = core.post_json(f"{EXA_API}/search", body, headers={"x-api-key": key})
        core.account(price=f"exa/search-{kind}", usd=(data.get("costDollars") or {}).get("total"))
        return [exa_item(r, "web", core.SNIPPET_CAP) for r in data.get("results") or []]

    return core.pmap(one, spec.queries)


def parse_exa_text(text: str, kind: str, cap: int):
    records, items = list(EXA_RECORD.finditer(text or "")), []
    for i, m in enumerate(records):
        body = text[m.end(): records[i + 1].start() if i + 1 < len(records) else len(text)]
        meta = {}
        while True:
            line = re.match(r"(Published|Author|Highlights|Text):[ \t]*(.*)(?:\n|$)", body)
            if not line:
                break
            meta[line.group(1)] = line.group(2).strip()
            body = body[line.end():]
        body = re.sub(r"\n-{3,}\s*$", "", body.strip()).strip()
        author = meta.get("Author")
        items.append(core.web_item(kind, "exa", m.group(2), m.group(1), core.clip(body, cap),
                                   published=meta.get("Published"),
                                   authors=[author] if author and author != "N/A" else None))
    return items


def web_exa_mcp(spec):
    n = core.clamp_n("exa (keyless)", spec.n, 100)

    def one(query):
        result = core.mcp_tool(EXA_MCP, "web_search_exa", {"query": query, "numResults": n, "objective": spec.objective})
        return parse_exa_text(core.mcp_text(result), "web", core.SNIPPET_CAP)

    return core.pmap(one, spec.queries)


def web_deepseek(spec):
    key = core.need("DEEPSEEK_API_KEY")
    ops = [" OR ".join(f"site:{d}" for d in spec.include)] if spec.include else []
    ops += [f"-site:{d}" for d in spec.exclude] + ([f"after:{spec.after}"] if spec.after else [])
    suffix = " ".join(ops)
    room = 128 - len(suffix) - 1
    if room < 8:
        raise core.Fail("deepseek: domain/date operators exceed the 128-char query limit",
                        hint="pass fewer --include-domain/--exclude-domain values")
    n = core.clamp_n("deepseek", spec.n, 50)

    def one(query):
        if len(query) > room:
            core.warn(f"deepseek: query clipped to {room} chars to fit the 128-char limit")
        body = {"query": f"{query[:room].strip()} {suffix}".strip(), "count": n, "need_content": True,
                "ori_question": spec.objective[:128]}
        data = core.post_json(f"{DEEPSEEK_API}/v1/tools/search", body, headers={"Authorization": f"Bearer {key}"})
        rows = data.get("results") or []
        if rows:
            core.account(price="deepseek/search")
        return [
            core.web_item("web", "deepseek", r.get("url"), r.get("title"),
                          core.clip("\n\n".join(x for x in (r.get("summary"), r.get("content")) if x), core.SNIPPET_CAP),
                          published=r.get("date"),
                          extra={"site": r.get("site_name"), "rerank_score": r.get("rerank_score"),
                                 "authority": r.get("authority")})
            for r in rows
        ]

    return core.pmap(one, spec.queries)


def _jina_tokens(data: dict, rows) -> int:
    meta = ((data.get("meta") or {}).get("usage") or {}).get("tokens")
    return meta or sum(((r.get("usage") or {}).get("tokens") or 0) for r in rows)


def web_jina(spec):
    key = core.need("JINA_API_KEY")
    sites = " ".join(f"site:{d}" for d in spec.include)

    def one(query):
        data = core.post_json(JINA_SEARCH, {"q": f"{query} {sites}".strip(), "num": spec.n},
                              headers={"Authorization": f"Bearer {key}"})
        rows = data.get("data") or []
        core.account(price="jina/search", units=_jina_tokens(data, rows) or 10000)
        return [
            core.web_item("web", "jina", r.get("url"), r.get("title"),
                          core.clip(r.get("content") or r.get("description"), core.SNIPPET_CAP),
                          published=r.get("date") or r.get("publishedTime"))
            for r in rows
        ]

    return core.pmap(one, spec.queries)


WEB_BACKENDS = [
    ("parallel", "PARALLEL_API_KEY", web_parallel, web_parallel_mcp),
    ("exa", "EXA_API_KEY", web_exa, web_exa_mcp),
    ("deepseek", "DEEPSEEK_API_KEY", web_deepseek, None),
    ("jina", "JINA_API_KEY", web_jina, None),
]


def cmd_search(a):
    spec = web_spec(a)
    groups, provider, keyless = core.run_chain(a.provider, WEB_BACKENDS, spec)
    web_flag_warnings(provider, keyless, spec)

    def keep(it):
        if spec.include and not core.domain_match(it["url"], spec.include):
            return False
        if spec.exclude and core.domain_match(it["url"], spec.exclude):
            return False
        return not core.is_before(it.get("published"), spec.after)

    quota = a.n if len(groups) == len(spec.queries) else a.n * len(spec.queries)
    items = core.take_per_group([[it for it in g if keep(it)] for g in groups], quota)
    core.mark_undated(items, spec.after)
    return {"query": a.query, "provider": provider, "keyless": keyless, "items": items}


# ---------------------------------------------------------------- fetch

def _chunks(xs, size):
    return [xs[i:i + size] for i in range(0, len(xs), size)]


def fetch_parallel(spec):
    key, items = core.need("PARALLEL_API_KEY"), []
    settings = ({"excerpt_settings": {"max_chars_per_result": spec.max_chars}} if spec.objective
                else {"full_content": {"max_chars_per_result": spec.max_chars}})
    for batch in _chunks(spec.urls, 20):
        body = core.prune({"urls": batch, "objective": spec.objective, "advanced_settings": settings})
        data = core.post_json(f"{PARALLEL_API}/v1/extract", body, headers={"x-api-key": key}, timeout=core.FETCH_TIMEOUT)
        core.account(price="parallel/extract", units=len(batch), n=len(batch))
        items += [parallel_item(r, "page", spec.max_chars) for r in data.get("results") or []]
        for e in data.get("errors") or []:
            core.warn(f"parallel: {e.get('url')}: {e.get('error_type')} {e.get('http_status_code') or ''}".strip())
    return items


def fetch_parallel_mcp(spec):
    items = []
    for batch in _chunks(spec.urls, 20):
        args = core.prune({"urls": batch, "objective": spec.objective, "session_id": core.SESSION,
                           "full_content": None if spec.objective else True})
        result = core.mcp_tool(PARALLEL_MCP, "web_fetch", args, timeout=core.FETCH_TIMEOUT)
        core.account(n=len(batch))
        data = result.get("structuredContent") or json.loads(core.mcp_text(result) or "{}")
        items += [parallel_item(r, "page", spec.max_chars) for r in data.get("results") or []]
        for e in data.get("errors") or []:
            core.warn(f"parallel: {e.get('url')}: {e.get('error_type')} {e.get('http_status_code') or ''}".strip())
    return items


def fetch_exa(spec):
    key, items = core.need("EXA_API_KEY"), []
    content = ({"highlights": {"query": spec.objective, "maxCharacters": spec.max_chars}} if spec.objective
               else {"text": {"maxCharacters": spec.max_chars}})
    for batch in _chunks(spec.urls, 100):
        data = core.post_json(f"{EXA_API}/contents", {"urls": batch, **content}, headers={"x-api-key": key},
                              timeout=core.FETCH_TIMEOUT)
        rows = data.get("results") or []
        core.account(price="exa/contents", units=len(rows), usd=(data.get("costDollars") or {}).get("total"), n=len(batch))
        items += [exa_item(r, "page", spec.max_chars) for r in rows]
        for s in data.get("statuses") or []:
            if s.get("status") == "error":
                core.warn(f"exa: {s.get('id')}: {(s.get('error') or {}).get('tag') or 'error'}")
    return items


def fetch_exa_mcp(spec):
    result = core.mcp_tool(EXA_MCP, "web_fetch_exa", {"urls": spec.urls, "maxCharacters": spec.max_chars},
                           timeout=core.FETCH_TIMEOUT)
    core.account(n=len(spec.urls))
    return parse_exa_text(core.mcp_text(result), "page", spec.max_chars)


def _jina_read(spec, key):
    def one(url):
        try:
            data = core.get_json(JINA_READER + url, headers={"Authorization": f"Bearer {key}"} if key else None,
                                 timeout=core.FETCH_TIMEOUT)
        except core.Fail as e:
            core.warn(f"jina: {url}: {e}")
            return None
        d = (data or {}).get("data") or {}
        if key:
            core.account(price="jina/read", units=(d.get("usage") or {}).get("tokens") or 0)
        return core.web_item("page", "jina", d.get("url") or url, d.get("title"), core.clip(d.get("content"), spec.max_chars),
                             published=d.get("publishedTime"))

    return [x for x in core.pmap(one, spec.urls) if x]


FETCH_BACKENDS = [
    ("parallel", "PARALLEL_API_KEY", fetch_parallel, fetch_parallel_mcp),
    ("exa", "EXA_API_KEY", fetch_exa, fetch_exa_mcp),
    ("jina", "JINA_API_KEY", lambda s: _jina_read(s, core.need("JINA_API_KEY")), lambda s: _jina_read(s, None)),
]


def looks_like_navigation(text: str) -> bool:
    lines = [" ".join(line.split()) for line in MD_LINK.sub(r"\1", text).splitlines()]
    prose = [line for line in lines if len(line) >= 120 and not line.startswith("|")]
    return max(map(len, prose), default=0) < 200 or sum(map(len, prose)) < 0.1 * len(text)


def cmd_fetch(a):
    urls = [u if re.match(r"https?://", u) else f"https://{u}" for u in a.url]
    cache_key = {"urls": [core.canon_url(u) for u in urls], "objective": a.objective or "",
                 "max_chars": a.max_chars, "provider": a.provider}
    cached = core.cache_get("fetch", cache_key, enabled=not getattr(a, "no_cache", False))
    if cached is not None:
        return {**cached, "cached": True}
    spec = SimpleNamespace(urls=urls, objective=a.objective, max_chars=a.max_chars)

    def nonempty(fn):
        def run(s):
            items = [it for it in fn(s) if it["snippet"]]
            if not items:
                raise core.Fail("no content returned")
            return items
        return run

    backends = [(n, env, nonempty(k), nonempty(kl)) for n, env, k, kl in FETCH_BACKENDS]
    items, provider, keyless = core.run_chain(a.provider, backends, spec)
    label = f"{provider} (keyless)" if keyless else provider
    if a.objective and (provider, keyless) not in FETCH_OBJECTIVE:
        core.warn(f"{label}: no objective-focused excerpts; returned the page text from the top")
    got = {it["id"] for it in items}
    for url in urls:
        if core.url_id(url) not in got and not any(url in w for w in core.WARNINGS):
            core.warn(f"{label}: no content for {url}")
    for it in items:
        if looks_like_navigation(it["snippet"]):
            core.warn(f"{it['url']}: mostly navigation (low text density); content may be missing or behind JS")
    result = {"query": urls, "provider": provider, "keyless": keyless, "items": core.dedupe(items)}
    core.cache_put("fetch", cache_key, result, enabled=not getattr(a, "no_cache", False))
    return result


# ---------------------------------------------------------------- CLI

def build_parser():
    p = core.JsonArgParser(prog="ops/web.py", description="Professional web search & page fetch operator")
    common = core.make_common_parser(p)
    sub = p.add_subparsers(dest="command", required=True)
    add = functools.partial(sub.add_parser, parents=[common])

    w = add("search", aliases=["web"], help="web search (Parallel / Exa / DeepSeek / Jina)")
    w.add_argument("query", nargs="+")
    w.add_argument("--objective")
    w.add_argument("--provider", choices=["auto", "parallel", "exa", "deepseek", "jina"], default="auto")
    w.add_argument("--mode", choices=["fast", "advanced"], help="default fast")
    w.add_argument("--after", type=core.date_arg)
    w.add_argument("--include-domain", action="append", default=[])
    w.add_argument("--exclude-domain", action="append", default=[])
    w.add_argument("--category", choices=["paper", "github", "news"])
    w.add_argument("-n", type=int, default=10, help="results per query string")

    f = add("fetch", help="read web pages (24h local cache; --no-cache to bypass)")
    f.add_argument("url", nargs="+")
    f.add_argument("--objective", help="return excerpts focused on this instead of full page")
    f.add_argument("--provider", choices=["auto", "parallel", "exa", "jina"], default="auto")
    f.add_argument("--max-chars", type=int, default=20000)
    f.add_argument("--no-cache", action="store_true", help="bypass 24h local read cache")
    return p


COMMANDS = {"search": cmd_search, "web": cmd_search, "fetch": cmd_fetch}
KINDS = {"search": "search", "web": "search", "fetch": "read"}


def _budget_n(a) -> int:
    return len(a.query) if a.command in ("search", "web") else len(a.url)


if __name__ == "__main__":
    sys.exit(core.run_cli(build_parser, COMMANDS, KINDS, "ops/web.py", budget_n_fn=_budget_n))

#!/usr/bin/env python3
"""AI Papers Frontier & Page-Cited PDF Reader operator (`search`, `pdf`, `hf`, `hf-paper`).

Complements the `scientific-literature` academic cluster (arXiv / OpenAlex / PubMed / bioRxiv / Europe PMC)
with alphaXiv recency discovery + page-cited PDF Q&A and Hugging Face Papers community/model signals.
"""
from __future__ import annotations

import functools
import re
import sys

import _core as core

ALPHAXIV_MCP = "https://api.alphaxiv.org/mcp/v1"
HF = "https://huggingface.co"

AX_ENTRY = re.compile(
    r"^\d+\. \[ID=(?P<id>[^\]]+)\] \*\*(?P<title>.+?)\*\* \((?P<url>[^)\s]+)\)\.\s*"
    r"(?:Published (?P<date>\d{4}-\d{2}-\d{2}))?(?: by (?P<orgs>.*?))?"
    r"(?: · (?P<votes>\d+) votes?)?(?: · (?P<views>\d+) views?)?:\s*(?P<abstract>.*)$",
    re.S,
)
PDF_PAGE = re.compile(r'<page num="(\d+)">(.*?)</page>', re.S)


def alphaxiv_call(tool: str, args: dict, timeout=core.FETCH_TIMEOUT, retries: int | None = None) -> str:
    headers = {"Authorization": f"Bearer {core.need('ALPHAXIV_API_KEY')}"}
    return core.mcp_text(core.mcp_tool(ALPHAXIV_MCP, tool, core.prune(args), timeout, headers, retries=retries))


def _ax_items(text: str) -> list[dict]:
    items = []
    for entry in re.split(r"\n(?=\d+\. \[ID=)", "\n" + text):
        m = AX_ENTRY.match(entry.strip())
        if not m:
            continue
        pid = m["id"]
        aid = core.norm_arxiv(pid)
        orgs = [o.strip() for o in (m["orgs"] or "").split(",") if o.strip()]
        items.append({
            "kind": "paper",
            "id": f"arxiv:{aid}" if aid else core.url_id(m["url"]),
            "title": " ".join(m["title"].split()),
            "url": m["url"],
            "published": m["date"],
            "source": "alphaxiv",
            "snippet": " ".join(m["abstract"].split()).removesuffix("..."),
            "metrics": {
                "alphaxiv_votes": int(m["votes"]) if m["votes"] else None,
                "alphaxiv_views": int(m["views"]) if m["views"] else None,
            },
            "extra": {"organizations": orgs, "alphaxiv_id": pid, "ids": {"arxiv": aid} if aid else None},
        })
    return items


def cmd_search(a):
    words = [w for w in re.split(r"\s*(?:,|;| OR )\s*", a.query) if w] or [a.query]
    text = alphaxiv_call(
        "discover_papers",
        {
            "keywords": words[:4] if len(words) > 1 else [a.query],
            "question": a.objective or a.query,
            "difficulty": a.difficulty,
            "published_after": a.after,
            "prioritize": "recency" if a.sort == "date" else None,
        },
        timeout=180,
    )
    items = _ax_items(text)
    if text.strip() and not items:
        core.warn("alphaxiv: reply did not match the expected list format; nothing parsed")
    if a.sort == "date":
        items.sort(key=lambda it: it.get("published") or "", reverse=True)
    top = items[: a.n]
    core.mark_undated(top, a.after)
    return {"query": a.query, "provider": "alphaxiv", "keyless": False, "items": top}


def cmd_pdf(a):
    cache_key = {"paper": core.norm_arxiv(a.paper) or a.paper.strip(), "questions": list(a.question), "max_chars": a.max_chars}
    cached = core.cache_get("pdf", cache_key, enabled=not getattr(a, "no_cache", False))
    if cached is not None:
        return {**cached, "cached": True}
    text = alphaxiv_call("answer_pdf_queries", {"paper": a.paper, "queries": a.question}, timeout=180)
    m = re.search(r'<paper id="([^"]+)"', text)
    paper_id = m.group(1) if m else a.paper
    pages = PDF_PAGE.findall(text)
    if not pages:
        raise core.Fail(f"alphaxiv: no pages returned for {a.paper}", hint="check the arXiv id or exact title")
    budget, items = a.max_chars, []
    for num, body in pages:
        body = body.strip()
        if budget <= 0:
            core.warn(f"--max-chars {a.max_chars} reached; pages after {items[-1]['extra']['page']} dropped")
            break
        items.append({
            "kind": "page",
            "id": f"arxiv:{paper_id}#p{num}" if re.match(core.ARXIV_ID, paper_id) else f"{paper_id}#p{num}",
            "title": f"{paper_id} p.{num}",
            "url": f"https://www.alphaxiv.org/abs/{paper_id}",
            "source": "alphaxiv",
            "snippet": core.clip(body, budget),
            "extra": {"page": int(num)},
        })
        budget -= len(body)
    result = {"query": a.question, "provider": "alphaxiv", "keyless": False, "paper": paper_id, "items": items}
    core.cache_put("pdf", cache_key, result, enabled=not getattr(a, "no_cache", False))
    return result


def _hf_item(row: dict, extra_metrics=None) -> dict:
    p = row.get("paper") or row
    aid = core.norm_arxiv(p.get("id"))
    page = f"{HF}/papers/{p.get('id')}"
    return {
        "kind": "paper",
        "id": f"arxiv:{aid}" if aid else core.url_id(page),
        "title": " ".join(str(p.get("title") or row.get("title") or "").split()),
        "url": page,
        "published": core.day(p.get("publishedAt")),
        "source": "hf",
        "snippet": (p.get("summary") or row.get("summary") or "").strip(),
        "authors": [x.get("name") for x in p.get("authors") or [] if x.get("name")],
        "metrics": {"hf_upvotes": p.get("upvotes"), "comments": row.get("numComments"), **(extra_metrics or {})},
        "links": {
            "hf": page,
            "code": [p["githubRepo"]] if p.get("githubRepo") else None,
            "project": p.get("projectPage"),
        },
        "extra": {
            "ai_summary": p.get("ai_summary"),
            "code_stars": p.get("githubStars"),
            "ids": {"arxiv": aid} if aid else None,
        },
    }


def cmd_hf(a):
    rows = core.get_json(f"{HF}/api/papers/search", params={"q": a.query, "limit": core.clamp_n("hf", a.n, 120)}) or []
    items = [it for it in map(_hf_item, rows) if not core.is_before(it.get("published"), a.after)]
    if a.sort == "date":
        items.sort(key=lambda it: it.get("published") or "", reverse=True)
    top = items[: a.n]
    core.mark_undated(top, a.after)
    return {"query": a.query, "provider": "hf", "keyless": True, "items": top}


def cmd_hf_paper(a):
    aid = core.norm_arxiv(a.arxiv_id)
    if not aid:
        raise core.Fail(f"not an arXiv id or URL: {a.arxiv_id}", hint="pass e.g. 2401.12345 or https://arxiv.org/abs/2401.12345")
    page, repos = core.pmap(lambda path: core.optional(core.get_json, f"{HF}{path}"),
                            [f"/api/papers/{aid}", f"/api/arxiv/{aid}/repos"])
    if not page and not repos:
        raise core.Fail(f"hf: paper {aid} not indexed on Hugging Face Papers")
    repos = repos or {}
    models = sorted(repos.get("models") or [], key=lambda m: -(m.get("downloads") or 0))
    spaces = sorted(repos.get("spaces") or [], key=lambda s: -(s.get("likes") or 0))
    it = _hf_item(page or {"id": aid}, {"downloads_30d": sum(m.get("downloads") or 0 for m in models) if models else None})
    it["links"].update({
        "models": [f"{HF}/{m['id']}" for m in models[:10]],
        "spaces": [f"{HF}/spaces/{s['id']}" for s in spaces[:10]],
    })
    it["extra"].update({"hf_models": len(models), "hf_spaces": len(spaces), "hf_datasets": len(repos.get("datasets") or [])})
    return {"query": a.arxiv_id, "provider": "hf", "keyless": True, "items": [it]}


def build_parser():
    p = core.JsonArgParser(prog="ops/alphaxiv.py", description="alphaXiv discovery/PDF Q&A and Hugging Face Papers operator")
    common = core.make_common_parser(p)
    sub = p.add_subparsers(dest="command", required=True)
    add = functools.partial(sub.add_parser, parents=[common])

    s = add("search", aliases=["discover"], help="discover recent arXiv papers via alphaXiv MCP")
    s.add_argument("query")
    s.add_argument("--after", type=core.date_arg)
    s.add_argument("-n", type=int, default=15)
    s.add_argument("--sort", choices=["relevance", "date"], default="relevance")
    s.add_argument("--objective", help="research question the qualifying paper should answer")
    s.add_argument("--difficulty", type=int, choices=range(1, 11), default=3, metavar="1-10")

    pq = add("pdf", help="page-cited PDF Q&A via alphaXiv (24h local cache)")
    pq.add_argument("paper", help="arXiv id, arXiv/alphaXiv/PDF URL, or exact title")
    pq.add_argument("question", nargs="+", help="batch all questions about this paper into one call")
    pq.add_argument("--max-chars", type=int, default=60000)
    pq.add_argument("--no-cache", action="store_true", help="bypass 24h local read cache")

    hf = add("hf", help="search Hugging Face Papers")
    hf.add_argument("query")
    hf.add_argument("--after", type=core.date_arg)
    hf.add_argument("-n", type=int, default=15)
    hf.add_argument("--sort", choices=["relevance", "date"], default="relevance")

    hfp = add("hf-paper", help="inspect Hugging Face models/spaces/upvotes linked to one arXiv paper")
    hfp.add_argument("arxiv_id")
    return p


COMMANDS = {"search": cmd_search, "discover": cmd_search, "pdf": cmd_pdf, "hf": cmd_hf, "hf-paper": cmd_hf_paper}
KINDS = {"search": "search", "discover": "search", "pdf": "read", "hf": "search", "hf-paper": "enrich"}

if __name__ == "__main__":
    sys.exit(core.run_cli(build_parser, COMMANDS, KINDS, "ops/alphaxiv.py"))

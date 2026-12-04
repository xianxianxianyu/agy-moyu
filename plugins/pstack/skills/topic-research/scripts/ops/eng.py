#!/usr/bin/env python3
"""Engineering & Community Signal operator (`repos`, `repo`, `usage`, `hn`).

Covers GitHub repositories, downstream code adoption via grep.app MCP, and Hacker News threads.
"""
from __future__ import annotations

import datetime as dt
import functools
import html
import re
import sys
import time

import _core as core

GITHUB_API = "https://api.github.com"
GREP_MCP = "https://mcp.grep.app"
HN = "https://hn.algolia.com/api/v1/search"


def gh_get(path: str, params=None, accept="application/vnd.github+json") -> core.Resp:
    token = core.secret("GITHUB_TOKEN")
    resp = core.http(GITHUB_API + path, params=params, accept=accept,
                     headers={"Authorization": f"Bearer {token}"} if token else None)
    left, limit = resp.headers.get("x-ratelimit-remaining"), resp.headers.get("x-ratelimit-limit")
    if left and limit and int(left) <= int(limit) // 10:
        core.warn(f"github {resp.headers.get('x-ratelimit-resource') or 'api'}: {left}/{limit} requests left")
    return resp


def _gh_keyless_note():
    if not core.secret("GITHUB_TOKEN"):
        core.warn("GITHUB_TOKEN unset and `gh auth token` unavailable: keyless GitHub allows 60 requests/hour")


def repo_item(r: dict) -> dict:
    license_id = (r.get("license") or {}).get("spdx_id")
    return {
        "kind": "repo",
        "id": f"gh:{r['full_name'].lower()}",
        "title": r["full_name"],
        "url": r.get("html_url"),
        "source": "github",
        "snippet": r.get("description"),
        "published": core.day(r.get("created_at")),
        "updated": core.day(r.get("pushed_at")),
        "metrics": {"stars": r.get("stargazers_count"), "forks": r.get("forks_count")},
        "links": {"project": r.get("homepage")},
        "extra": {
            "language": r.get("language"),
            "license": None if license_id == "NOASSERTION" else license_id,
            "topics": r.get("topics"),
            "open_issues": r.get("open_issues_count"),
            "archived": r.get("archived"),
            "pushed_at": r.get("pushed_at"),
            "created_at": r.get("created_at"),
        },
    }


def cmd_repos(a):
    _gh_keyless_note()
    q = " ".join(
        [a.query]
        + ([f"pushed:>={a.pushed_after}"] if a.pushed_after else [])
        + ([f"language:{a.language}"] if a.language else [])
    )
    sort = {"stars": "stars", "updated": "updated"}.get(a.sort)
    try:
        data = gh_get("/search/repositories", params={
            "q": q, "sort": sort, "order": "desc" if sort else None,
            "per_page": core.clamp_n("github", a.n, 100),
        }).json()
    except core.HttpFail as e:
        raise core.Fail(str(e), hint="set GITHUB_TOKEN or run `gh auth login`" if not core.secret("GITHUB_TOKEN") else "") from None
    if data.get("incomplete_results"):
        core.warn("github: search timed out server-side; results may be incomplete")
    return {
        "query": q,
        "provider": "github",
        "keyless": not core.secret("GITHUB_TOKEN"),
        "items": [repo_item(r) for r in data.get("items") or []][: a.n],
    }


def _stars_last_30d(weeks) -> int:
    cutoff = time.time() - 30 * 86400
    return sum(count for w in weeks for i, count in enumerate(w.get("days") or []) if w["week"] + i * 86400 >= cutoff)


def cmd_repo(a):
    m = re.match(r"^(?:https?://)?(?:www\.)?(?:github\.com/)?([\w.-]+)/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$", a.repo.strip())
    if not m:
        raise core.Fail(f"not a GitHub repo: {a.repo}", hint="use OWNER/NAME or https://github.com/OWNER/NAME")
    base = f"/repos/{m.group(1)}/{m.group(2)}"
    _gh_keyless_note()
    calls = {
        "repo": (base, None, "application/vnd.github+json"),
        "release": (f"{base}/releases/latest", None, "application/vnd.github+json"),
        "readme": (f"{base}/readme", None, "application/vnd.github.raw"),
        "history": (f"{base}/stargazers/history", {"per_page": 6}, "application/vnd.github+json"),
    }

    def get(name):
        path, params, accept = calls[name]
        try:
            resp = gh_get(path, params, accept)
            return resp.text if name == "readme" else resp.json()
        except core.Fail as e:
            if name == "repo":
                raise core.Fail(str(e), hint="check OWNER/NAME; set GITHUB_TOKEN if rate-limited") from None
            if e.status != 404:
                core.warn(f"github {name}: {e}")
            return None

    repo, release, readme, history = core.pmap(get, list(calls))
    it = repo_item(repo)
    if isinstance(history, list):
        it["metrics"]["stars_30d"] = _stars_last_30d(history)
    it["links"]["code"] = [repo.get("html_url")]
    if not it["extra"].get("license"):
        core.warn(f"{repo.get('full_name')}: license not detected; check the LICENSE file / model card")
    it["extra"].update({
        "homepage": repo.get("homepage"),
        "default_branch": repo.get("default_branch"),
        "readme": core.clip(readme, a.max_chars),
        "latest_release": release and {
            "tag": release.get("tag_name"),
            "date": core.day(release.get("published_at")),
            "url": release.get("html_url"),
        },
    })
    return {"query": a.repo, "provider": "github", "keyless": not core.secret("GITHUB_TOKEN"), "items": [it]}


def _usage_item(text: str) -> dict | None:
    m = re.match(r"Repository: (.+)\nPath: (.+)\nURL: (\S+)\n(?:License: (.*)\n)?", text)
    if not m:
        return None
    repo, path, url, license_id = m.groups()
    snippets = re.sub(r"^\s*Snippets:\s*\n", "", text[m.end():]).strip()
    return {
        "kind": "usage",
        "id": "url:" + core.canon_url(url),
        "title": f"{repo}: {path}",
        "url": url,
        "source": "grepapp",
        "snippet": core.clip(snippets, core.SNIPPET_CAP),
        "extra": {"repo": repo, "path": path, "license": license_id},
    }


def cmd_usage(a):
    args = {"query": a.pattern, "language": [a.lang] if a.lang else None}
    result = core.mcp_tool(GREP_MCP, "searchGitHub", core.prune(args))
    blocks = [c.get("text", "") for c in result.get("content") or [] if c.get("type") == "text"]
    items = [it for it in map(_usage_item, blocks) if it]
    if not items and blocks:
        core.warn(f"grepapp: {blocks[0][:200]}")
    return {"query": a.pattern, "provider": "grepapp", "keyless": True, "items": items[: core.clamp_n("grepapp", a.n, 10)]}


def cmd_hn(a):
    since = int(dt.datetime.strptime(a.after, "%Y-%m-%d").replace(tzinfo=dt.timezone.utc).timestamp()) if a.after else None
    data = core.get_json(HN, params={
        "query": a.query, "tags": "story", "hitsPerPage": core.clamp_n("hn", a.n, 1000),
        "numericFilters": f"created_at_i>{since}" if since else None,
    })
    items = []
    for h in data.get("hits") or []:
        thread = f"https://news.ycombinator.com/item?id={h.get('objectID')}"
        story = html.unescape(re.sub(r"<[^>]+>", " ", h.get("story_text") or ""))
        items.append({
            "kind": "discussion",
            "id": f"url:{core.canon_url(thread)}",
            "title": h.get("title"),
            "url": thread,
            "published": core.day(h.get("created_at")),
            "source": "hn",
            "snippet": core.clip(" ".join(story.split()), core.SNIPPET_CAP),
            "authors": [h.get("author")],
            "metrics": {"hn_points": h.get("points"), "comments": h.get("num_comments")},
            "extra": {"story_url": h.get("url")},
        })
    return {"query": a.query, "provider": "hn", "keyless": True, "items": items}


def build_parser():
    p = core.JsonArgParser(prog="ops/eng.py", description="GitHub, grep.app usage, and HN signal operator")
    common = core.make_common_parser(p)
    sub = p.add_subparsers(dest="command", required=True)
    add = functools.partial(sub.add_parser, parents=[common])

    rs = add("repos", help="search GitHub repositories")
    rs.add_argument("query")
    rs.add_argument("--pushed-after", type=core.date_arg)
    rs.add_argument("--language")
    rs.add_argument("-n", type=int, default=10)
    rs.add_argument("--sort", choices=["stars", "updated", "best"], default="stars")

    r = add("repo", help="inspect one GitHub repository in depth")
    r.add_argument("repo")
    r.add_argument("--max-chars", type=int, default=core.README_CAP)

    u = add("usage", help="real-world code usage via grep.app")
    u.add_argument("pattern")
    u.add_argument("--lang")
    u.add_argument("-n", type=int, default=10)

    h = add("hn", help="Hacker News stories")
    h.add_argument("query")
    h.add_argument("--after", type=core.date_arg)
    h.add_argument("-n", type=int, default=10)
    return p


COMMANDS = {"repos": cmd_repos, "repo": cmd_repo, "usage": cmd_usage, "hn": cmd_hn}
KINDS = {"repos": "search", "repo": "read", "usage": "enrich", "hn": "search"}

if __name__ == "__main__":
    sys.exit(core.run_cli(build_parser, COMMANDS, KINDS, "ops/eng.py"))

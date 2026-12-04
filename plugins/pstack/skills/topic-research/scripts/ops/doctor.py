#!/usr/bin/env python3
"""Health check & ledger operator (`check` / `doctor`, `prereqs`, `ledger`).

Checks:
1. Prerequisite `scientific-literature` plugin (academic search cluster: arXiv / OpenAlex / PubMed / bioRxiv / Europe PMC)
   plus `uv` and `agy` CLI availability with actionable install guidance.
2. Live reachability & key status of self-hosted operator backends (Parallel, Exa, DeepSeek, Jina, GitHub, grep.app, HN, alphaXiv, HF).
3. Spend & budget ledger summary (`--since YYYY-MM-DD | ISO`).
"""
from __future__ import annotations

import datetime as dt
import functools
import json
import os
import shutil
import sys
import time

import _core as core
import alphaxiv as op_ax
import eng as op_eng
import web as op_web

SCI_LIT_CATALOG_ID = "antigravity-plugins-official/plugin/scientific-literature"
SCI_LIT_CLI_CMD = "agy plugin install scientific-literature@antigravity-plugins-official"
SCI_LIT_SKILLS = [
    "literature-search-arxiv",
    "literature-search-openalex",
    "pubmed-database",
    "literature-search-biorxiv",
    "literature-search-europepmc",
]


def _plugins_root() -> str:
    return os.environ.get("AGY_PLUGINS_DIR") or os.path.expanduser("~/.gemini/config/plugins")


def check_scientific_literature() -> dict:
    """Detect whether the `scientific-literature` plugin is installed on disk and how to install it."""
    plugin_dir = os.path.join(_plugins_root(), "scientific-literature")
    manifest = os.path.join(plugin_dir, "plugin.json")
    installed = os.path.isfile(manifest)
    skills_dir = os.path.join(plugin_dir, "skills")
    found_skills = []
    if os.path.isdir(skills_dir):
        for entry in sorted(os.listdir(skills_dir)):
            if os.path.isfile(os.path.join(skills_dir, entry, "SKILL.md")):
                found_skills.append(entry)

    # Check ~/.gemini/config/config.json (read-only) to see if explicitly disabled
    disabled = False
    cfg_path = os.path.expanduser("~/.gemini/config/config.json")
    if installed and os.path.isfile(cfg_path):
        try:
            with open(cfg_path, encoding="utf-8") as f:
                cfg = json.load(f)
            disabled_list = (
                cfg.get("disabledPlugins")
                or (cfg.get("plugins") or {}).get("disabled")
                or []
            )
            if isinstance(disabled_list, list) and "scientific-literature" in disabled_list:
                disabled = True
        except (OSError, json.JSONDecodeError):
            pass

    has_agy = bool(shutil.which("agy"))
    has_uv = bool(shutil.which("uv"))
    if installed and not disabled:
        status = "ready"
        install_method = None
    elif installed and disabled:
        status = "disabled"
        install_method = "enable_ui"
    else:
        status = "missing"
        install_method = "agy_cli" if has_agy else "marketplace_card"

    return {
        "plugin": "scientific-literature",
        "catalog_id": SCI_LIT_CATALOG_ID,
        "status": status,
        "installed": installed,
        "disabled": disabled,
        "plugin_dir": plugin_dir,
        "skills_count": len(found_skills),
        "has_agy_cli": has_agy,
        "has_uv": has_uv,
        "install_method": install_method,
        "cli_command": SCI_LIT_CLI_CMD,
        "enable_link": "[Scientific Literature](customization://scientific-literature)",
        "marketplace_card": f'<plugin-card catalog-id="{SCI_LIT_CATALOG_ID}"></plugin-card>',
        "expected_academic_skills": SCI_LIT_SKILLS,
    }


def cmd_prereqs(_a):
    return {"academic_cluster": check_scientific_literature()}


def _doctor_checks():
    def parallel_keyed():
        core.post_json(
            f"{op_web.PARALLEL_API}/v1/search",
            {"objective": "health check", "search_queries": ["parallel web search"],
             "mode": "fast", "advanced_settings": {"max_results": 1}},
            headers={"x-api-key": core.need("PARALLEL_API_KEY")},
        )
        core.account(price="parallel/search-fast")
        return "search ok"

    def exa_keyed():
        data = core.post_json(
            f"{op_web.EXA_API}/search",
            {"query": "exa search api", "type": "lite", "numResults": 1},
            headers={"x-api-key": core.need("EXA_API_KEY")},
        )
        core.account(price="exa/search-lite", usd=(data.get("costDollars") or {}).get("total"))
        return "search ok"

    def deepseek_keyed():
        data = core.get_json(f"{op_web.DEEPSEEK_API}/user/balance",
                             headers={"Authorization": f"Bearer {core.need('DEEPSEEK_API_KEY')}"})
        return f"balance available: {data.get('is_available')}"

    def jina(key):
        data = core.get_json(op_web.JINA_READER + "https://example.com",
                             headers={"Authorization": f"Bearer {key}"} if key else None)
        if key:
            core.account(price="jina/read", units=((data.get("data") or {}).get("usage") or {}).get("tokens") or 0)
        return "reader ok"

    def tools(endpoint):
        return lambda: f"{len(core.mcp(endpoint, 'tools/list').get('tools') or [])} MCP tools"

    def ok(url, params=None):
        return lambda: (core.http(url, params=params), "ok")[1]

    def github():
        rem = op_eng.gh_get("/rate_limit").json()["resources"]["core"]
        return f"core {rem['remaining']}/{rem['limit']} left"

    def ax_check():
        papers = json.loads(op_ax.alphaxiv_call("get_hot_feed", {"limit": 1})).get("papers") or []
        return f"{len(papers)} hot paper(s); feeds use no quota"

    return [
        ("parallel", "PARALLEL_API_KEY", parallel_keyed, tools(op_web.PARALLEL_MCP)),
        ("exa", "EXA_API_KEY", exa_keyed, tools(op_web.EXA_MCP)),
        ("deepseek", "DEEPSEEK_API_KEY", deepseek_keyed, None),
        ("jina", "JINA_API_KEY", lambda: jina(core.need("JINA_API_KEY")), lambda: jina(None)),
        ("github", "GITHUB_TOKEN", github, github),
        ("grepapp", None, None, tools(op_eng.GREP_MCP)),
        ("hn", None, None, ok(op_eng.HN, params={"query": "llm", "hitsPerPage": 1})),
        ("alphaxiv", "ALPHAXIV_API_KEY", ax_check, None),
        ("hf", None, None, ok(f"{op_ax.HF}/api/papers/1706.03762")),
    ]


def cmd_check(a):
    academic = check_scientific_literature()
    if getattr(a, "offline", False):
        checks = [
            core.prune({
                "provider": name,
                "env": env,
                "key_present": bool(env and core.secret(env)) if env else None,
                "mode": "keyed" if (env and core.secret(env)) else ("keyless" if keyless else None),
            })
            for name, env, _keyed, keyless in _doctor_checks()
        ]
    else:
        def run_one(row):
            name, env, keyed, keyless = row
            present = bool(env and core.secret(env))
            fn = keyed if present else keyless
            out = {"provider": name, "env": env, "key_present": present if env else None,
                   "mode": "keyed" if present else "keyless"}
            if fn is None:
                return {**out, "mode": None, "ok": False, "note": f"no keyless path; add {env} to keys.env"}
            start = time.monotonic()
            try:
                note, good = fn(), True
            except core.Fail as e:
                note, good = str(e), False
            return {**out, "ok": good, "latency_ms": round((time.monotonic() - start) * 1000), "note": note}

        checks = [core.prune(c) for c in core.pmap(run_one, _doctor_checks(), workers=9)]

    path = core.keys_file()
    return {
        "provider": "all",
        "academic_cluster": academic,
        "checks": checks,
        "keys_file": path,
        "keys_file_found": os.path.exists(path),
        "ledger": core.ledger_path(),
    }


def _local_day(ts: str) -> str:
    try:
        return dt.datetime.fromisoformat(ts).astimezone().date().isoformat()
    except (TypeError, ValueError):
        return (ts or "")[:10]


def _on_or_after(ts: str, since: str) -> bool:
    if len(since) == 10:
        return _local_day(ts) >= since
    try:
        return dt.datetime.fromisoformat(ts).astimezone() >= dt.datetime.fromisoformat(since).astimezone()
    except (TypeError, ValueError):
        return False


def cmd_ledger(a):
    path, providers = core.ledger_path(), {}
    budget = dict.fromkeys(core.LEDGER_BUCKETS.values(), 0)
    try:
        with open(path, encoding="utf-8") as f:
            rows = [json.loads(line) for line in f if line.strip()]
    except FileNotFoundError:
        rows = []
    for r in rows:
        if a.since and not _on_or_after(r.get("ts"), a.since):
            continue
        bucket = core.LEDGER_BUCKETS.get(r.get("kind"))
        if r.get("budget"):
            budget[bucket] += r.get("n") or 1
            continue
        if bucket:
            budget[bucket] += r.get("n") or 1
        t = providers.setdefault(r.get("provider"), {"calls": 0, "keyless_calls": 0, "est_usd": 0.0})
        t["calls"] += 1
        t["keyless_calls"] += bool(r.get("keyless"))
        t["est_usd"] = round(t["est_usd"] + (r.get("est_usd") or 0), 8)
    return {
        "path": path,
        "since": a.since,
        "providers": providers,
        "calls": sum(t["calls"] for t in providers.values()),
        **budget,
        "total_usd": round(sum(t["est_usd"] for t in providers.values()), 6),
    }


def build_parser():
    p = core.JsonArgParser(prog="ops/doctor.py", description="Check search clusters, prerequisites, and spend ledger")
    common = core.make_common_parser(p)
    sub = p.add_subparsers(dest="command", required=True)
    add = functools.partial(sub.add_parser, parents=[common])

    c = add("check", aliases=["doctor"], help="check scientific-literature prerequisite, keys, and endpoints")
    c.add_argument("--offline", action="store_true", help="skip live network probes; check local prereqs and keys only")

    add("prereqs", help="fast offline check for scientific-literature plugin, uv, and agy CLI")

    lg = add("ledger", help="summarize call counts and estimated spend")
    lg.add_argument("--since", type=core.since_arg, help="local date (YYYY-MM-DD) or ISO timestamp from `report.py init`")
    return p


COMMANDS = {"check": cmd_check, "doctor": cmd_check, "prereqs": cmd_prereqs, "ledger": cmd_ledger}
KINDS = {"check": "check", "doctor": "check", "prereqs": "check", "ledger": "check"}

if __name__ == "__main__":
    argv = sys.argv[1:] or ["check"]
    sys.exit(core.run_cli(build_parser, COMMANDS, KINDS, "ops/doctor.py", argv=argv))

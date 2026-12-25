import { readFile } from "node:fs/promises";
import path from "node:path";

const SAFE_HOST_RE = /^[A-Za-z0-9.\-:\[\]]+$/;

/**
 * Derive a clean, injection-safe Hub origin from reverse-proxy or Host headers.
 */
export function deriveHubOrigin(req, fallbackPort = 3847) {
  const rawProto = String(req?.headers?.["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const proto = rawProto === "https" || rawProto === "http" ? rawProto : "http";

  const rawHost = String(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "")
    .split(",")[0]
    .trim();
  const host = rawHost && SAFE_HOST_RE.test(rawHost) ? rawHost : `127.0.0.1:${fallbackPort}`;
  return `${proto}://${host}`;
}

export async function readClientSkillMarkdown(repoRoot) {
  const skillPath = path.join(repoRoot, "scripts", "lib", "orca-skills", "moyu-cli", "SKILL.md");
  return readFile(skillPath, "utf8");
}

export function renderRemoteMoyuScript(origin) {
  const bakedOrigin = JSON.stringify(String(origin || "http://127.0.0.1:3847").replace(/\/+$/, ""));
  return `#!/usr/bin/env python3
"""
Zero-dependency remote CLI client for the Moyu Tailnet Hub.
Uses only Python 3 standard library (no Node, no pip packages, no local API keys).

Hub URL resolution order:
  1. --remote <url>
  2. MOYU_REMOTE environment variable
  3. ~/.moyu/config.json ("remote")
  4. Baked-in Hub origin (${bakedOrigin})
"""

import base64
import json
import os
import pathlib
import py_compile
import ssl
import sys
import tempfile
import urllib.error
import urllib.request

DEFAULT_REMOTE = ${bakedOrigin}
CONFIG_PATH = pathlib.Path.home() / ".moyu" / "config.json"


def load_config() -> dict:
    try:
        if CONFIG_PATH.is_file():
            data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def emit_json(obj: dict) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def emit_error(error: str, fix: str = "") -> int:
    payload = {"ok": False, "error": error}
    if fix:
        payload["fix"] = fix
    emit_json(payload)
    return 1


def extract_global_flags(argv: list[str]) -> tuple[str, str, list[str]]:
    remote_arg = ""
    token_arg = ""
    rest: list[str] = []
    i = 0
    passthrough = False
    while i < len(argv):
        tok = argv[i]
        if passthrough:
            rest.append(tok)
            i += 1
            continue
        if tok == "--":
            passthrough = True
            rest.append(tok)
            i += 1
            continue
        if tok == "--remote" and i + 1 < len(argv):
            remote_arg = argv[i + 1].strip()
            i += 2
            continue
        if tok.startswith("--remote="):
            remote_arg = tok[len("--remote="):].strip()
            i += 1
            continue
        if tok == "--token" and i + 1 < len(argv):
            token_arg = argv[i + 1].strip()
            i += 2
            continue
        if tok.startswith("--token="):
            token_arg = tok[len("--token="):].strip()
            i += 1
            continue
        rest.append(tok)
        i += 1
    return remote_arg, token_arg, rest


def resolve_connection(remote_arg: str, token_arg: str) -> tuple[str, str]:
    cfg = load_config()
    remote = (
        remote_arg
        or os.environ.get("MOYU_REMOTE", "").strip()
        or str(cfg.get("remote") or "").strip()
        or DEFAULT_REMOTE
    ).rstrip("/")
    token = (
        token_arg
        or os.environ.get("MOYU_HUB_TOKEN", "").strip()
        or str(cfg.get("token") or "").strip()
    )
    return remote, token


def normalize_slug(raw: str) -> str:
    val = str(raw or "").strip().rstrip("/\\\\")
    if not val:
        return ""
    if ".." in val:
        return val
    if "/" in val or "\\\\" in val:
        parts = [p for p in val.replace("\\\\", "/").split("/") if p]
        return parts[-1] if parts else val
    return val


def hub_request(remote: str, method: str, endpoint: str, payload: dict | None = None, token: str = "", timeout: int = 120) -> tuple[int, dict]:
    url = f"{remote}{endpoint}"
    headers = {
        "Accept": "application/json",
        "User-Agent": "moyu-remote-cli/1.0",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data_bytes = None
    if payload is not None:
        data_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"

    req = urllib.request.Request(url, data=data_bytes, headers=headers, method=method)
    ctx = ssl.create_default_context() if url.startswith("https://") else None
    handlers: list = []
    if not os.environ.get("MOYU_USE_PROXY"):
        handlers.append(urllib.request.ProxyHandler({}))
    if ctx is not None:
        handlers.append(urllib.request.HTTPSHandler(context=ctx))
    opener = urllib.request.build_opener(*handlers)
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw) if raw.strip() else {"ok": True}
            except json.JSONDecodeError:
                parsed = {"ok": False, "error": f"Non-JSON response from Hub ({resp.status}): {raw[:240]}"}
            return resp.status, parsed
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw) if raw.strip() else {"ok": False, "error": f"HTTP {err.code}"}
        except json.JSONDecodeError:
            parsed = {"ok": False, "error": f"HTTP {err.code}: {raw[:240]}"}
        if isinstance(parsed, dict) and "ok" not in parsed:
            parsed["ok"] = False
        if err.code == 401 and "fix" not in parsed:
            parsed["fix"] = "Set MOYU_HUB_TOKEN or add \\"token\\" to ~/.moyu/config.json."
        return err.code, parsed
    except urllib.error.URLError as err:
        return 0, {
            "ok": False,
            "error": f"Cannot reach Moyu Hub at {remote}: {err.reason}",
            "fix": "Verify MOYU_REMOTE / ~/.moyu/config.json and confirm the Moyu Hub is running.",
        }
    except Exception as err:
        return 0, {
            "ok": False,
            "error": f"Hub request failed: {err}",
            "fix": "moyu capabilities --json",
        }


def hub_fetch_text(remote: str, endpoint: str, token: str = "", timeout: int = 30) -> tuple[int, str, str]:
    url = f"{remote}{endpoint}"
    headers = {
        "User-Agent": "moyu-remote-cli/1.0",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"

    req = urllib.request.Request(url, headers=headers, method="GET")
    ctx = ssl.create_default_context() if url.startswith("https://") else None
    handlers: list = []
    if not os.environ.get("MOYU_USE_PROXY"):
        handlers.append(urllib.request.ProxyHandler({}))
    if ctx is not None:
        handlers.append(urllib.request.HTTPSHandler(context=ctx))
    opener = urllib.request.build_opener(*handlers)
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace"), ""
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        return err.code, "", f"HTTP {err.code}: {raw[:240]}"
    except urllib.error.URLError as err:
        return 0, "", f"Cannot reach Moyu Hub at {remote}: {err.reason}"
    except Exception as err:
        return 0, "", f"Hub download failed: {err}"


def parse_cli_flags(argv: list[str], bool_flags: set[str], multi_flags: set[str] | None = None) -> tuple[dict, list[str]]:
    multi = multi_flags or set()
    flags: dict = {}
    positional: list[str] = []
    i = 0
    while i < len(argv):
        tok = argv[i]
        if tok == "--":
            positional.extend(argv[i + 1:])
            break
        if not tok.startswith("--"):
            positional.append(tok)
            i += 1
            continue
        if "=" in tok:
            k, v = tok[2:].split("=", 1)
            if k in multi:
                flags.setdefault(k, []).append(v)
            else:
                flags[k] = v
            i += 1
            continue
        k = tok[2:]
        if k in bool_flags:
            flags[k] = True
            i += 1
            continue
        if k in multi:
            vals = flags.setdefault(k, [])
            i += 1
            while i < len(argv) and not argv[i].startswith("--"):
                vals.append(argv[i])
                i += 1
            continue
        if i + 1 < len(argv) and not argv[i + 1].startswith("--"):
            flags[k] = argv[i + 1]
            i += 2
        else:
            flags[k] = True
            i += 1
    return flags, positional


def print_agent_help(remote: str) -> None:
    print(f"""# moyu CLI — Agent Quick Reference (remote Hub: {remote})
1. Recall central Hub vaults FIRST (<20ms, zero external API calls):
   moyu recall "<query>" [--top 5] [--max-chars 6000] [--text]
   moyu search read --store <slug> --question-id Q1 --goal "<focus>"
2. Multi-source search via Hub API keys (auto-reuses cache, --no-reuse to skip):
   moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>" [--entities owner/repo]
   moyu search --objective "<question>" --queries "<en_q1>" --save-store <slug> --question-id Q1
3. Causal question graph (Mermaid vault & O(1) pivot loop on Hub):
   moyu qgraph sync --store <slug> --mermaid-file <graph.mmd>
   moyu qgraph plan --store <slug>
   moyu qgraph record --store <slug> --id Q1 --gist "<=120c>" --status verified --evidence E01
   moyu qgraph index --store <slug>  |  moyu qgraph pivot --store <slug> [--node Q2]
4. Headless Pele diagram render & structured flowchart edit:
   moyu pele render --file <graph.mmd> --format orca-html|svg|png --out <path>
   moyu pele edit --file <graph.mmd> --op update|add-up|add-down|delete|pivot --node Q1 --label "<text>"
5. Host-adaptive HTML brief (Orca inline <512KB or standalone):
   moyu brief render --input <report.md> [--store <slug>] --target orca-visual|standalone --out <out.html>
6. Hub readiness, capabilities & self-update:
   moyu capabilities --json  |  moyu self-update""")


def print_help(remote: str) -> None:
    print(f"""moyu (remote Tailnet client) — Connected Hub: {remote}

Usage:
  moyu [--remote <url>] <command> [options]
  moyu help --agent              Compact Agent cheat sheet (<400 tokens)

Commands:
  recall "<query>" [--top 5]     Fast central vault recall with causal links & evidence
  search <query|--objective ...> Multi-source hourglass search via Hub API keys
  search read --store <slug> ... Verbatim drill-down from saved Hub evidence
  qgraph <subcommand> [...]      Mermaid question-graph vault engine on Hub
  pele <render|edit|get|list>    Headless obsidianmd/pele renderer & flowchart editor
  brief render --input <md> ...  Host-adaptive HTML brief renderer (orca-visual|standalone)
  capabilities [--json]          Hub capabilities, endpoints, and provider readiness
  self-update                    Update remote moyu CLI and SKILL.md from the connected Hub""")


def read_local_text(file_arg: str) -> tuple[str | None, str | None]:
    if file_arg == "-":
        return sys.stdin.read(), None
    p = pathlib.Path(file_arg).expanduser().resolve()
    if not p.is_file():
        return None, f"Local file not found: {p}"
    return p.read_text(encoding="utf-8"), None


def write_local_file(out_arg: str, content: str, encoding: str = "utf8") -> tuple[str, int]:
    p = pathlib.Path(out_arg).expanduser().resolve()
    p.parent.mkdir(parents=True, exist_ok=True)
    if encoding == "base64":
        raw = base64.b64decode(content)
        p.write_bytes(raw)
        return str(p), len(raw)
    raw = content.encode("utf-8")
    p.write_bytes(raw)
    return str(p), len(raw)


def cmd_capabilities(remote: str, token: str, args: list[str]) -> int:
    status, data = hub_request(remote, "GET", "/api/rpc/capabilities", token=token)
    if status < 200 or status >= 300 or data.get("ok") is False:
        emit_json(data)
        return 1
    if "--json" in args:
        emit_json(data)
        return 0
    print(f"{data.get('name', 'moyu')} v{data.get('version', '1.0.0')} (Hub: {remote})")
    print(f"Hub vault root: {data.get('default_vault_root', '')}")
    endpoints = data.get("endpoints") or []
    print(f"Endpoints: {', '.join(endpoints)}")
    providers = data.get("providers") or {}
    ready = [
        f"{k}({'key' if v.get('key_configured') else 'keyless'})"
        for k, v in providers.items()
        if isinstance(v, dict) and v.get("ready")
    ]
    print(f"Providers ready: {', '.join(ready)}")
    return 0


def cmd_recall(remote: str, token: str, args: list[str]) -> int:
    if not args:
        return emit_error(
            "Missing search query for \`moyu recall\`.",
            'moyu recall "<query>" [--top 5] [--max-chars 6000]',
        )
    flags, pos = parse_cli_flags(args, bool_flags={"text", "no-read-cache", "no-corpus", "help"})
    if flags.get("help"):
        print('Usage: moyu recall "<query>" [--top 5] [--max-chars 6000] [--no-corpus] [--no-read-cache] [--text]')
        return 0
    query = str(flags.get("query") or " ".join(pos)).strip()
    if not query:
        return emit_error(
            "Missing search query for \`moyu recall\`.",
            'moyu recall "<query>" [--top 5] [--max-chars 6000]',
        )
    payload: dict = {"query": query}
    if "top" in flags:
        try:
            payload["top"] = int(flags["top"])
        except ValueError:
            return emit_error(f'Invalid --top value "{flags["top"]}". Expected a positive integer.', f'moyu recall "{query}" --top 5')
    if "max-chars" in flags:
        try:
            payload["maxChars"] = int(flags["max-chars"])
        except ValueError:
            return emit_error(f'Invalid --max-chars value "{flags["max-chars"]}". Expected an integer >= 200.', f'moyu recall "{query}" --max-chars 6000')
    if flags.get("no-read-cache"):
        payload["noReadCache"] = True
    if flags.get("no-corpus"):
        payload["noCorpus"] = True
    if flags.get("text"):
        payload["text"] = True

    status, data = hub_request(remote, "POST", "/api/rpc/recall", payload=payload, token=token)
    if status < 200 or status >= 300 or data.get("ok") is False:
        emit_json(data)
        return 1
    if flags.get("text") and isinstance(data.get("text"), str):
        print(data["text"])
        return 0
    emit_json(data)
    return 0


def cmd_corpus(remote: str, token: str, args: list[str]) -> int:
    if not args:
        return emit_error(
            "Missing subcommand for \`moyu corpus\`. Expected: list, search, show, backlinks, migrate.",
            "moyu corpus list [--limit 20]",
        )
    sub = args[0]
    if sub in ("-h", "--help", "help"):
        print("Usage: moyu corpus <list|search|show|backlinks|migrate> [options]")
        return 0
    flags, pos = parse_cli_flags(args[1:], bool_flags={"help"})
    payload: dict = {"subcommand": sub}
    if "limit" in flags:
        payload["limit"] = int(flags["limit"])
    if "top" in flags:
        payload["top"] = int(flags["top"])
    if flags.get("kind"):
        payload["kind"] = str(flags["kind"])
    if sub == "search":
        payload["query"] = " ".join(pos)
    elif sub in ("show", "backlinks"):
        payload["canonId"] = pos[0] if pos else ""
    status, data = hub_request(remote, "POST", "/api/rpc/corpus", payload=payload, token=token)
    emit_json(data)
    return 0 if (200 <= status < 300 and data.get("ok") is not False) else 1


def cmd_search(remote: str, token: str, args: list[str]) -> int:
    if not args:
        return emit_error(
            "Missing query or --objective for \`moyu search\`.",
            'moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>"',
        )
    if args[0] in ("-h", "--help", "help"):
        print('Usage: moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>" [--entities owner/repo] [--save-store <slug>]')
        print('       moyu search read --store <slug> [--id E01 | --question-id Q1] --goal "<focus>"')
        return 0

    if args[0] in ("read", "drill-down"):
        flags, _ = parse_cli_flags(args[1:], bool_flags={"help"}, multi_flags={"id", "question-id"})
        if flags.get("help"):
            print('Usage: moyu search read --store <slug> [--id E01 | --question-id Q1] --goal "<focus>" [--max-chars N]')
            return 0
        slug = normalize_slug(flags.get("store") or flags.get("slug") or "")
        goal = str(flags.get("goal") or "").strip()
        if not slug:
            return emit_error("Missing --store <slug> for \`moyu search read\`.", 'moyu search read --store <slug> --question-id Q1 --goal "<focus>"')
        if not goal:
            return emit_error("Missing --goal for \`moyu search read\`.", 'moyu search read --store <slug> --question-id Q1 --goal "<focus>"')
        payload: dict = {"subcommand": "read", "slug": slug, "goal": goal}
        if flags.get("id"):
            payload["id"] = flags["id"]
        if flags.get("question-id"):
            payload["questionId"] = flags["question-id"]
        if "max-chars" in flags:
            payload["maxChars"] = int(flags["max-chars"])
        if "window" in flags:
            payload["window"] = int(flags["window"])
        status, data = hub_request(remote, "POST", "/api/rpc/search", payload=payload, token=token)
        emit_json(data)
        return 0 if (200 <= status < 300 and data.get("ok") is not False) else 1

    search_args = args[1:] if args[0] == "search" else args
    flags, pos = parse_cli_flags(
        search_args,
        bool_flags={"deep", "no-reuse", "reuse-first", "fetch-fulltext", "help"},
        multi_flags={"queries", "entities"},
    )
    if flags.get("help"):
        print('Usage: moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>" [--entities owner/repo]')
        return 0
    payload = {"subcommand": "search"}
    if flags.get("objective"):
        payload["objective"] = str(flags["objective"])
    if pos:
        payload["query"] = " ".join(pos)
    if flags.get("queries"):
        payload["queries"] = flags["queries"]
    if flags.get("entities"):
        payload["entities"] = flags["entities"]
    if flags.get("sources"):
        payload["sources"] = str(flags["sources"])
    if "top" in flags:
        payload["top"] = int(flags["top"])
    if "timeout" in flags:
        payload["timeout"] = float(flags["timeout"])
    if "max-chars" in flags:
        payload["maxChars"] = int(flags["max-chars"])
    if flags.get("deep"):
        payload["deep"] = True
    if flags.get("no-reuse"):
        payload["noReuse"] = True
    if "reuse-ttl" in flags:
        payload["reuseTtl"] = float(flags["reuse-ttl"])
    if flags.get("reuse-first"):
        payload["reuseFirst"] = True
    if "reuse-threshold" in flags:
        payload["reuseThreshold"] = float(flags["reuse-threshold"])
    if flags.get("fetch-fulltext"):
        payload["fetchFulltext"] = True
    if flags.get("save-store"):
        payload["saveSlug"] = normalize_slug(str(flags["save-store"]))
    if flags.get("question-id"):
        payload["questionId"] = str(flags["question-id"])

    status, data = hub_request(remote, "POST", "/api/rpc/search", payload=payload, token=token, timeout=180)
    emit_json(data)
    return 0 if (200 <= status < 300 and data.get("ok") is not False) else 1


def cmd_qgraph(remote: str, token: str, args: list[str]) -> int:
    if not args:
        return emit_error(
            "Missing subcommand for \`moyu qgraph\`. Expected: sync, plan, prompt, recompile, record, index, pivot, merge-pivot, check-report, vaults, focus, reuse-check.",
            "moyu qgraph sync --store <slug> --mermaid-file <graph.mmd>",
        )
    sub = args[0]
    if sub in ("-h", "--help", "help"):
        print("Usage: moyu qgraph <vaults|index|plan|prompt|recompile|pivot|sync|merge-pivot|record|focus|reuse-check|check-report> [options]")
        return 0

    flags, _ = parse_cli_flags(
        args[1:],
        bool_flags={"merge", "include-all", "all", "allow-sim", "strict-grounding", "json", "help"},
        multi_flags={"evidence", "source-ref", "discover", "question-id"},
    )
    if flags.get("help"):
        print(f"Usage: moyu qgraph {sub} --store <slug> [options]")
        return 0

    payload: dict = {"subcommand": sub}
    if flags.get("store") or flags.get("slug"):
        payload["slug"] = normalize_slug(str(flags.get("store") or flags.get("slug")))

    if flags.get("mermaid-file"):
        text, err = read_local_text(str(flags["mermaid-file"]))
        if err:
            return emit_error(err, f"moyu qgraph {sub} --store <slug> --mermaid-file <graph.mmd>")
        payload["mermaid"] = text
    elif flags.get("mermaid"):
        payload["mermaid"] = str(flags["mermaid"])

    if flags.get("merge"):
        payload["merge"] = True
    if flags.get("include-all"):
        payload["includeAll"] = True
    if flags.get("all"):
        payload["all"] = True
    if flags.get("mode"):
        payload["mode"] = str(flags["mode"])
    if "budget-min" in flags:
        payload["budgetMin"] = int(flags["budget-min"])
    if flags.get("allow-sim"):
        payload["allowSim"] = True
    if flags.get("strict-grounding"):
        payload["strictGrounding"] = True
    if flags.get("id"):
        payload["id"] = str(flags["id"])
    if flags.get("gist"):
        payload["gist"] = str(flags["gist"])
    if flags.get("status"):
        payload["status"] = str(flags["status"])
    if flags.get("evidence"):
        payload["evidence"] = flags["evidence"]
    if flags.get("source-ref"):
        payload["sourceRefs"] = flags["source-ref"]
    if flags.get("report-ref"):
        payload["reportRef"] = str(flags["report-ref"])
    if flags.get("discover"):
        payload["discover"] = flags["discover"]
    if flags.get("discover-edge"):
        payload["discoverEdge"] = str(flags["discover-edge"])
    if flags.get("node"):
        payload["node"] = str(flags["node"])
    if "depth" in flags:
        payload["depth"] = int(flags["depth"])
    if "max-chars" in flags:
        payload["maxChars"] = int(flags["max-chars"])
    if flags.get("question-id"):
        payload["questionId"] = flags["question-id"]
    if flags.get("report"):
        rep_path = pathlib.Path(str(flags["report"])).expanduser().resolve()
        if rep_path.is_file():
            payload["reportMd"] = rep_path.read_text(encoding="utf-8")
        else:
            return emit_error(f"Local report file not found: {rep_path}", "moyu qgraph check-report --store <slug> --report <report.md>")

    status, data = hub_request(remote, "POST", "/api/rpc/qgraph", payload=payload, token=token)
    emit_json(data)
    return 0 if (200 <= status < 300 and data.get("ok") is not False) else 1


def cmd_pele(remote: str, token: str, args: list[str]) -> int:
    if not args:
        return emit_error(
            "Missing pele subcommand. Expected one of: render, edit, get, list.",
            "moyu pele render --file <graph.mmd> --format orca-html --out <out.html>",
        )
    sub = args[0]
    if sub in ("-h", "--help", "help"):
        print("Usage: moyu pele <render|edit|get|list> [options]")
        return 0

    flags, _ = parse_cli_flags(args[1:], bool_flags={"dashed", "clear", "json", "help", "save", "no-save"})
    if flags.get("help"):
        print(f"Usage: moyu pele {sub} [options]")
        return 0

    payload: dict = {"subcommand": sub}
    if sub == "render":
        out_arg = flags.get("out")
        if not out_arg or out_arg is True:
            return emit_error("--out <path> is required.", "moyu pele render --file <graph.mmd> --format orca-html --out <out.html>")
        if flags.get("file"):
            text, err = read_local_text(str(flags["file"]))
            if err:
                return emit_error(err, "moyu pele render --file <graph.mmd> --format orca-html --out <out.html>")
            payload["mermaid"] = text
            if not flags.get("title") and str(flags["file"]) != "-":
                payload["title"] = pathlib.Path(str(flags["file"])).stem
        elif flags.get("mermaid"):
            payload["mermaid"] = str(flags["mermaid"])
        elif flags.get("id"):
            payload["id"] = str(flags["id"])
        else:
            return emit_error(
                'Provide exactly one of --file <graph.mmd>, --id <diagram-id>, or --mermaid "<str>".',
                "moyu pele render --file <graph.mmd> --format orca-html --out <out.html>",
            )
        if flags.get("format"):
            payload["format"] = str(flags["format"])
        if flags.get("theme"):
            payload["theme"] = str(flags["theme"])
        if flags.get("title"):
            payload["title"] = str(flags["title"])
        if flags.get("no-save") or str(flags.get("save", "")).lower() in ("false", "0"):
            payload["save"] = False
        elif flags.get("save"):
            payload["save"] = True

        status, data = hub_request(remote, "POST", "/api/rpc/pele", payload=payload, token=token)
        if status < 200 or status >= 300 or data.get("ok") is False:
            emit_json(data)
            return 1
        out_path, written = write_local_file(str(out_arg), str(data.get("content", "")), str(data.get("encoding", "utf8")))
        receipt = {k: v for k, v in data.items() if k not in ("content", "encoding")}
        receipt["out"] = out_path
        receipt["bytes"] = written
        emit_json(receipt)
        return 0

    if sub == "edit":
        local_file = flags.get("file")
        if local_file:
            text, err = read_local_text(str(local_file))
            if err:
                return emit_error(err, 'moyu pele edit --file <graph.mmd> --op update --node Q1 --label "<text>"')
            payload["mermaid"] = text
        elif flags.get("id"):
            payload["id"] = str(flags["id"])
        else:
            return emit_error(
                "Provide exactly one of --id <diagram-id> or --file <graph.mmd>.",
                'moyu pele edit --file <graph.mmd> --op update --node Q1 --label "<text>"',
            )
        for k, dst in (("op", "op"), ("node", "node"), ("label", "label"), ("edge-label", "edgeLabel")):
            if k in flags:
                payload[dst] = str(flags[k])
        if flags.get("dashed"):
            payload["dashed"] = True
        if flags.get("clear"):
            payload["clear"] = True

        status, data = hub_request(remote, "POST", "/api/rpc/pele", payload=payload, token=token)
        if status < 200 or status >= 300 or data.get("ok") is False:
            emit_json(data)
            return 1
        if local_file and isinstance(data.get("mermaid"), str):
            target = pathlib.Path(str(local_file)).expanduser().resolve()
            content = data["mermaid"] if data["mermaid"].endswith("\\n") else data["mermaid"] + "\\n"
            tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
            tmp.write_text(content, encoding="utf-8")
            tmp.replace(target)
            data["file"] = str(target)
        emit_json(data)
        return 0

    if sub == "get":
        if flags.get("id"):
            payload["id"] = str(flags["id"])
        status, data = hub_request(remote, "POST", "/api/rpc/pele", payload=payload, token=token)
        emit_json(data)
        return 0 if (200 <= status < 300 and data.get("ok") is not False) else 1

    if sub == "list":
        if "limit" in flags:
            payload["limit"] = int(flags["limit"])
        status, data = hub_request(remote, "POST", "/api/rpc/pele", payload=payload, token=token)
        emit_json(data)
        return 0 if (200 <= status < 300 and data.get("ok") is not False) else 1

    return emit_error(
        f"Unknown pele subcommand: {sub}. Expected: render, edit, get, list",
        "moyu pele render --file <graph.mmd> --format orca-html --out <out.html>",
    )


def cmd_brief(remote: str, token: str, args: list[str]) -> int:
    if not args:
        return emit_error(
            "Missing brief subcommand. Expected: render.",
            "moyu brief render --input <report.md> --target orca-visual --out <brief.html>",
        )
    sub = args[0]
    if sub in ("-h", "--help", "help"):
        print("Usage: moyu brief render --input <report.md> [--store <slug>] --target orca-visual|standalone --out <out.html>")
        return 0
    if sub != "render":
        return emit_error(
            f"Unknown brief subcommand: {sub}. Expected: render",
            "moyu brief render --input <report.md> --target orca-visual --out <brief.html>",
        )
    flags, _ = parse_cli_flags(args[1:], bool_flags={"help", "json"})
    if flags.get("help"):
        print("Usage: moyu brief render --input <report.md> [--store <slug>] --target orca-visual|standalone --out <out.html>")
        return 0
    out_arg = flags.get("out")
    if not out_arg or out_arg is True:
        return emit_error("--out <path> is required.", "moyu brief render --input <report.md> --target orca-visual --out <brief.html>")

    payload: dict = {
        "target": str(flags.get("target") or "standalone"),
    }
    if flags.get("title"):
        payload["title"] = str(flags["title"])
    if flags.get("store") or flags.get("slug"):
        payload["slug"] = normalize_slug(str(flags.get("store") or flags.get("slug")))
    if flags.get("input"):
        text, err = read_local_text(str(flags["input"]))
        if err:
            return emit_error(err, "moyu brief render --input <report.md> --target orca-visual --out <brief.html>")
        payload["reportMd"] = text
    elif "slug" not in payload:
        return emit_error("--input <report.md> or --store <slug> is required.", "moyu brief render --input <report.md> --target orca-visual --out <brief.html>")

    status, data = hub_request(remote, "POST", "/api/rpc/brief", payload=payload, token=token)
    if status < 200 or status >= 300 or data.get("ok") is False:
        emit_json(data)
        return 1
    out_path, written = write_local_file(str(out_arg), str(data.get("html", "")), "utf8")
    receipt = {k: v for k, v in data.items() if k != "html"}
    receipt["out"] = out_path
    receipt["bytes"] = written
    emit_json(receipt)
    return 0


def cmd_self_update(remote: str, token: str, args: list[str]) -> int:
    if args and args[0] in ("-h", "--help", "help"):
        print("Usage: moyu [--remote <url>] self-update")
        return 0

    status, script_text, err = hub_fetch_text(remote, "/client/moyu", token=token, timeout=30)
    if status != 200 or not script_text.strip():
        return emit_error(
            err or f"Failed to download remote CLI from {remote}/client/moyu (HTTP {status}).",
            "moyu capabilities --json",
        )
    if not script_text.startswith("#!"):
        return emit_error(
            f"Downloaded script from {remote}/client/moyu is missing a shebang line.",
            "moyu capabilities --json",
        )

    script_path = pathlib.Path(__file__).resolve()
    script_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = ""
    pyc_path = ""
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=str(script_path.parent),
            prefix=".moyu-self-update-",
            suffix=".py.tmp",
            delete=False,
        ) as tf:
            tf.write(script_text)
            tmp_path = tf.name
        pyc_path = f"{tmp_path}c"
        py_compile.compile(tmp_path, cfile=pyc_path, doraise=True)
        os.chmod(tmp_path, 0o755)
        os.replace(tmp_path, script_path)
        tmp_path = ""
    except py_compile.PyCompileError as comp_err:
        return emit_error(
            f"Downloaded CLI failed Python syntax validation: {comp_err}",
            "moyu capabilities --json",
        )
    except Exception as exc:
        return emit_error(
            f"Failed to replace {script_path}: {exc}",
            "moyu self-update",
        )
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        if pyc_path:
            try:
                os.unlink(pyc_path)
            except OSError:
                pass

    skill_updated = False
    skill_status, skill_text, _ = hub_fetch_text(remote, "/client/SKILL.md", token=token, timeout=30)
    if skill_status == 200 and skill_text.strip():
        skill_path = pathlib.Path.home() / ".moyu" / "skills" / "moyu-cli" / "SKILL.md"
        skill_path.parent.mkdir(parents=True, exist_ok=True)
        skill_tmp = ""
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=str(skill_path.parent),
                prefix=".moyu-skill-",
                suffix=".md.tmp",
                delete=False,
            ) as stf:
                stf.write(skill_text)
                skill_tmp = stf.name
            os.replace(skill_tmp, skill_path)
            skill_tmp = ""
            skill_updated = True
        except Exception:
            skill_updated = False
        finally:
            if skill_tmp:
                try:
                    os.unlink(skill_tmp)
                except OSError:
                    pass

    emit_json({
        "ok": True,
        "updated": str(script_path),
        "remote": remote,
        "skillUpdated": skill_updated,
    })
    return 0


def main(argv: list[str] | None = None) -> int:
    raw = sys.argv[1:] if argv is None else list(argv)
    remote_arg, token_arg, rest = extract_global_flags(raw)
    remote, token = resolve_connection(remote_arg, token_arg)

    if not rest or rest[0] in ("-h", "--help"):
        print_help(remote)
        return 0
    if rest[0] == "--agent-help" or (rest[0] == "help" and ("--agent" in rest[1:] or "-a" in rest[1:])):
        print_agent_help(remote)
        return 0
    if rest[0] == "help":
        print_help(remote)
        return 0

    cmd = rest[0]
    sub_args = rest[1:]

    if cmd == "capabilities":
        return cmd_capabilities(remote, token, sub_args)
    if cmd == "recall":
        return cmd_recall(remote, token, sub_args)
    if cmd == "corpus":
        return cmd_corpus(remote, token, sub_args)
    if cmd == "search":
        return cmd_search(remote, token, sub_args)
    if cmd == "qgraph":
        return cmd_qgraph(remote, token, sub_args)
    if cmd == "pele":
        return cmd_pele(remote, token, sub_args)
    if cmd == "brief":
        return cmd_brief(remote, token, sub_args)
    if cmd == "self-update":
        return cmd_self_update(remote, token, sub_args)

    return emit_error(
        f'Unknown command: "{cmd}". Expected one of: recall, corpus, search, qgraph, pele, brief, capabilities, self-update, help.',
        "moyu help --agent",
    )


if __name__ == "__main__":
    sys.exit(main())
`;
}

export function renderInstallScript(origin) {
  const safeOrigin = String(origin || "http://127.0.0.1:3847").replace(/\/+$/, "");
  return `#!/bin/sh
set -eu

HUB_ORIGIN='${safeOrigin}'
BIN_DIR="\${HOME}/.local/bin"
MOYU_BIN="\${BIN_DIR}/moyu"
CONFIG_DIR="\${HOME}/.moyu"
CONFIG_FILE="\${CONFIG_DIR}/config.json"
SKILL_DIR="\${CONFIG_DIR}/skills/moyu-cli"
SKILL_FILE="\${SKILL_DIR}/SKILL.md"

echo "[moyu-install] Connecting to Moyu Hub: \${HUB_ORIGIN}"

if ! command -v python3 >/dev/null 2>&1; then
  echo "[moyu-install] Error: python3 is required to run the remote moyu CLI." >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "[moyu-install] Error: curl is required for installation." >&2
  exit 1
fi

mkdir -p "\${BIN_DIR}" "\${SKILL_DIR}"

# 1. Install zero-dependency remote moyu CLI
curl --noproxy '127.0.0.1,localhost,*.ts.net' -fsSL "\${HUB_ORIGIN}/client/moyu" -o "\${MOYU_BIN}.tmp"
chmod +x "\${MOYU_BIN}.tmp"
mv "\${MOYU_BIN}.tmp" "\${MOYU_BIN}"
echo "[moyu-install] Installed CLI -> \${MOYU_BIN}"

# 2. Write ~/.moyu/config.json preserving any existing token or custom fields
python3 - "\${CONFIG_FILE}" "\${HUB_ORIGIN}" <<'PYEOF'
import json
import os
import pathlib
import sys

cfg_path = pathlib.Path(sys.argv[1])
origin = sys.argv[2]
data = {}
if cfg_path.is_file():
    try:
        loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            data = loaded
    except Exception:
        data = {}

data["remote"] = origin
env_token = os.environ.get("MOYU_HUB_TOKEN", "").strip()
if env_token:
    data["token"] = env_token

cfg_path.parent.mkdir(parents=True, exist_ok=True)
tmp = cfg_path.with_suffix(".json.tmp")
tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\\n", encoding="utf-8")
os.chmod(tmp, 0o600)
tmp.replace(cfg_path)
PYEOF
echo "[moyu-install] Updated config -> \${CONFIG_FILE}"

# 3. Install SKILL.md and non-destructively link into existing Agent skill directories
curl --noproxy '127.0.0.1,localhost,*.ts.net' -fsSL "\${HUB_ORIGIN}/client/SKILL.md" -o "\${SKILL_FILE}.tmp"
mv "\${SKILL_FILE}.tmp" "\${SKILL_FILE}"
echo "[moyu-install] Installed skill -> \${SKILL_FILE}"

link_skill_dir() {
  target_parent="$1"
  if [ -d "\${target_parent}" ]; then
    dest="\${target_parent}/moyu-cli"
    if [ -L "\${dest}" ]; then
      current="$(readlink "\${dest}" 2>/dev/null || true)"
      if [ "\${current}" = "\${SKILL_DIR}" ]; then
        return 0
      fi
      echo "[moyu-install] Skipped existing symlink: \${dest} -> \${current}"
      return 0
    fi
    if [ -e "\${dest}" ]; then
      echo "[moyu-install] Skipped existing path (non-destructive): \${dest}"
      return 0
    fi
    ln -s "\${SKILL_DIR}" "\${dest}"
    echo "[moyu-install] Linked skill -> \${dest}"
  fi
}

link_skill_dir "\${HOME}/.claude/skills"
link_skill_dir "\${HOME}/.gemini/skills"

if [ -d "\${HOME}/.orca/bots" ]; then
  for bot_skills in "\${HOME}/.orca/bots"/*/skills; do
    if [ -d "\${bot_skills}" ]; then
      link_skill_dir "\${bot_skills}"
    fi
  done
fi

# 4. Quick live smoke check
echo "[moyu-install] Running live Hub smoke check..."
if "\${MOYU_BIN}" capabilities --json >/dev/null 2>&1 && "\${MOYU_BIN}" recall "smoke" >/dev/null 2>&1; then
  echo "[moyu-install] Smoke check passed!"
else
  echo "[moyu-install] Warning: smoke check did not return 200 (if Bearer auth is enabled on the Hub, set MOYU_HUB_TOKEN or add \\"token\\" to ~/.moyu/config.json)." >&2
fi

# 5. PATH hint
case ":\${PATH}:" in
  *":\${BIN_DIR}:"*) ;;
  *)
    echo ""
    echo "[moyu-install] Note: \${BIN_DIR} is not in your PATH. Add this to your shell profile:"
    echo '  export PATH="$HOME/.local/bin:$PATH"'
    ;;
esac
`;
}

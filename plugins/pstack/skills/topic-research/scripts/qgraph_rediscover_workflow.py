"""Antigravity `run_workflow` script for Default Rediscovery Question-Tree Pipeline:
Reads `moyu qgraph plan` (`rediscover_waves`) ->
Runs upstream + downstream + fringe leaf waves concurrently in bounded batches using `qgraph.py prompt`
  (with per-node exception/BudgetExceeded isolation so one node never cancels siblings) ->
Runs Center (`Q0`) First-Author Rediscovery Synthesis last ->
Gates `<vault_dir>/report.md` with `qgraph.py check-report --mode rediscover` (+ 1 repair pass if needed) ->
Writes `<vault_dir>/run_metrics.json`.

Invoke via Antigravity's `run_workflow` tool:
    run_workflow(
        ScriptPath="/path/to/topic-research/scripts/qgraph_rediscover_workflow.py",
        Description="Rediscovery question-tree -> shared retrieval -> report generation",
        Args={
            "vault_dir": "/abs/path/to/vault",
            # optional overrides:
            # "budget_min": 35,
            # "allow_sim": False,
            # "max_concurrency": 4,
            # "leaf_model": "flash",       # flash | inherit | pro
            # "center_model": "inherit",
            # "mode": "rediscover",        # rediscover | fast
            # "strict_grounding": False,
            # "skill_dir": "/abs/path/to/topic-research",
        },
    )
"""
from __future__ import annotations

import json
import os
import subprocess
import time


# ---------------------------------------------------------------- helpers

def _run_qgraph_json(qgraph_script: str, cli_args: list[str]) -> dict:
    proc = subprocess.run(["python3", qgraph_script, *cli_args], capture_output=True, text=True)
    raw = (proc.stdout or "").strip()
    try:
        data = json.loads(raw) if raw else {}
    except json.JSONDecodeError:
        data = {"ok": False, "error": f"qgraph non-JSON (exit {proc.returncode}): {raw[:300]} {proc.stderr[:200]}"}
    data["returncode"] = proc.returncode
    return data


def _count_evidence(vault_dir: str) -> int:
    ev_path = os.path.join(vault_dir, "evidence.jsonl")
    if not os.path.isfile(ev_path):
        return 0
    count = 0
    with open(ev_path, encoding="utf-8") as f:
        for line in f:
            if line.strip():
                count += 1
    return count


def _chunks(items: list, size: int) -> list[list]:
    step = max(1, int(size))
    return [items[i : i + step] for i in range(0, len(items), step)]


NODE_SCHEMA = {
    "type": "object",
    "properties": {
        "node_id": {"type": "string"},
        "status": {"type": "string"},
        "gist": {"type": "string"},
        "evidence_ids": {"type": "array", "items": {"type": "string"}},
        "report_path": {"type": "string"},
        "tokens_used": {"type": "integer"},
        "notes": {"type": "string"},
    },
    "required": ["node_id", "status"],
}

REPAIR_SCHEMA = {
    "type": "object",
    "properties": {
        "report_path": {"type": "string"},
        "fixes_applied": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["report_path", "fixes_applied"],
}


# ---------------------------------------------------------------- configuration

_vault_arg = args.get("vault_dir")
if not _vault_arg:
    raise ValueError("Args must provide `vault_dir` pointing to a synced question-graph vault.")

vault_dir = os.path.abspath(os.path.expanduser(_vault_arg))
graph_path = os.path.join(vault_dir, "graph.mmd")
if not os.path.isfile(graph_path):
    raise FileNotFoundError(f"graph.mmd not found in vault_dir: {vault_dir}")

_script_file = globals().get("__file__")
_default_skill = (
    os.path.dirname(os.path.dirname(os.path.abspath(_script_file)))
    if _script_file
    else os.path.expanduser("~/.gemini/config/skills/topic-research")
)
skill_dir = os.path.abspath(os.path.expanduser(args.get("skill_dir") or _default_skill))
qgraph_script = os.path.join(skill_dir, "scripts", "ops", "qgraph.py")

budget_min = max(5, int(args.get("budget_min", 35)))
allow_sim = bool(args.get("allow_sim", False))
max_concurrency = max(1, int(args.get("max_concurrency", 4)))
leaf_model = args.get("leaf_model") or "flash"
center_model = args.get("center_model") or "inherit"
mode = (args.get("mode") or "rediscover").strip().lower()
if mode not in ("rediscover", "fast"):
    mode = "rediscover"
strict_grounding = bool(args.get("strict_grounding", False))

run_started = time.monotonic()
ev_before = _count_evidence(vault_dir)
node_metrics: list[dict] = []

log(
    f"Rediscovery workflow start | mode={mode} | budget_min={budget_min} | "
    f"allow_sim={allow_sim} | max_concurrency={max_concurrency} | vault={vault_dir}"
)


# ---------------------------------------------------------------- Phase 1: Plan DAG waves

phase("1. DAG 波次规划 (rediscover_waves)")
plan = _run_qgraph_json(qgraph_script, ["plan", "--store", vault_dir])
if plan.get("ok") is False or plan.get("returncode", 0) != 0:
    raise RuntimeError(f"qgraph plan failed: {plan.get('error')}")

rediscover_waves = plan.get("rediscover_waves") or []
targets_by_id = {t["id"]: t for t in (plan.get("targets") or [])}
log(f"Planned {len(rediscover_waves)} rediscovery wave(s): {rediscover_waves}")


# ---------------------------------------------------------------- Phase 2: Leaf investigator waves

async def _run_single_node(node_id: str, model_name: str) -> dict:
    prompt_args = [
        "prompt",
        "--store", vault_dir,
        "--node", node_id,
        "--mode", mode,
        "--budget-min", str(budget_min),
    ]
    if allow_sim:
        prompt_args.append("--allow-sim")
    p_data = _run_qgraph_json(qgraph_script, prompt_args)
    if p_data.get("ok") is False or not p_data.get("prompt"):
        return {
            "node_id": node_id,
            "role": (targets_by_id.get(node_id) or {}).get("role", "down"),
            "status": "error",
            "duration_sec": 0.0,
            "tokens_used": 0,
            "error": p_data.get("error") or "failed to render node prompt",
        }

    role = (p_data.get("node") or {}).get("role", "down")
    t0 = time.monotonic()
    try:
        res = await agent(
            p_data["prompt"],
            schema=NODE_SCHEMA,
            role=f"QGraph {role}: {node_id}",
            type_name="self",
            model=model_name,
        )
        dur = round(time.monotonic() - t0, 2)
        return {
            "node_id": node_id,
            "role": role,
            "status": res.get("status") or "verified",
            "duration_sec": dur,
            "tokens_used": int(res.get("tokens_used") or 0),
            "evidence_ids": res.get("evidence_ids") or [],
            "gist": res.get("gist") or "",
        }
    except Exception as exc:  # isolate BudgetExceeded / transient failures from siblings
        dur = round(time.monotonic() - t0, 2)
        err_kind = type(exc).__name__
        log(f"Node {node_id} isolated failure ({err_kind}): {exc}")
        return {
            "node_id": node_id,
            "role": role,
            "status": "budget_exceeded" if "Budget" in err_kind else "error",
            "duration_sec": dur,
            "tokens_used": 0,
            "error": f"{err_kind}: {exc}",
        }


for w_idx, wave in enumerate(rediscover_waves, 1):
    # Detect whether this wave contains center synthesis node(s)
    is_center_wave = any((targets_by_id.get(nid) or {}).get("role") == "center" for nid in wave)
    if is_center_wave:
        phase(f"3. 一作重发现综合成稿 (Wave {w_idx}: {wave})")
        chosen_model = center_model
    else:
        phase(f"2.{w_idx} 叶子分支并行取证 (Wave {w_idx}: {wave})")
        chosen_model = leaf_model

    for batch in _chunks(wave, max_concurrency):
        batch_results = await parallel(batch, lambda nid, m=chosen_model: _run_single_node(nid, m))
        node_metrics.extend(batch_results)


def _mirror_center_report(vault_dir: str, report_path: str, center_id: str) -> str | None:
    if not os.path.isfile(report_path):
        return None
    reports_dir = os.path.join(vault_dir, "reports")
    os.makedirs(reports_dir, exist_ok=True)
    target = os.path.join(reports_dir, f"{center_id}.md")
    with open(report_path, encoding="utf-8") as src:
        content = src.read()
    tmp = f"{target}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as dst:
        dst.write(content)
    os.replace(tmp, target)
    return target


# ---------------------------------------------------------------- Phase 4: Report Gate & Repair

phase("4. 报告质量门禁 (check-report)")
report_path = os.path.join(vault_dir, "report.md")
center_ids = [nid for nid, t in targets_by_id.items() if t.get("role") == "center"]
center_id = center_ids[0] if center_ids else "Q0"
check_args = ["check-report", "--store", vault_dir, "--report", report_path, "--mode", mode]
if strict_grounding:
    check_args.append("--strict-grounding")

check_res = {}
if os.path.isfile(report_path):
    _mirror_center_report(vault_dir, report_path, center_id)
    check_res = _run_qgraph_json(qgraph_script, check_args)
    if check_res.get("errors"):
        log(f"check-report found {len(check_res['errors'])} error(s); running 1 targeted repair turn.")
        err_list = "\n".join(f"- {e}" for e in check_res["errors"])
        repair_prompt = (
            f"Fix ONLY the following `moyu qgraph check-report` errors in `{report_path}` "
            f"(do NOT rewrite passing sections or invent ungrounded URLs):\n{err_list}\n"
            "Preserve all valid citations and dynamic table columns. Return summary via `finish`."
        )
        try:
            await agent(repair_prompt, schema=REPAIR_SCHEMA, role="Report Gate Repair", type_name="self", model=center_model)
            _mirror_center_report(vault_dir, report_path, center_id)
            check_res = _run_qgraph_json(qgraph_script, check_args)
        except Exception as exc:
            log(f"Repair turn failed: {exc}")
else:
    check_res = {"ok": False, "errors": [f"report.md not found at {report_path}"], "warnings": []}


# ---------------------------------------------------------------- Phase 5: Persist Telemetry

ev_after = _count_evidence(vault_dir)
metrics_payload = {
    "vault_dir": vault_dir,
    "mode": mode,
    "budget_min": budget_min,
    "allow_sim": allow_sim,
    "max_concurrency": max_concurrency,
    "leaf_model": leaf_model,
    "center_model": center_model,
    "elapsed_sec": round(time.monotonic() - run_started, 2),
    "evidence_before": ev_before,
    "evidence_after": ev_after,
    "evidence_delta": max(0, ev_after - ev_before),
    "total_tokens_reported": sum(int(m.get("tokens_used") or 0) for m in node_metrics),
    "nodes": node_metrics,
    "check_report": {
        "ok": bool(check_res.get("ok")),
        "errors": check_res.get("errors") or [],
        "warnings": check_res.get("warnings") or [],
        "stats": check_res.get("stats") or {},
        **({"rediscovery_triage": check_res["rediscovery_triage"]} if "rediscovery_triage" in check_res else {}),
    },
}

metrics_path = os.path.join(vault_dir, "run_metrics.json")
tmp_path = f"{metrics_path}.{os.getpid()}.tmp"
with open(tmp_path, "w", encoding="utf-8") as f:
    json.dump(metrics_payload, f, ensure_ascii=False, indent=2)
    f.write("\n")
os.replace(tmp_path, metrics_path)

log(f"Metrics written: {metrics_path} | check_report.ok={metrics_payload['check_report']['ok']}")
print(json.dumps(metrics_payload, ensure_ascii=False, indent=2))

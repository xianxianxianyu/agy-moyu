---
name: question-graph
description: Interactive Mermaid question-graph research vault and pivot loop backed by `moyu qgraph`, `moyu search`, and `moyu pele`. Use when a research question is fuzzy, multi-angled, needs human scoping before searching, or should persist as a reusable cross-session vault.
---

# Question Graph (`moyu qgraph` + `moyu search` + `moyu pele`)

Host-agnostic skill wrapper for the `agy-moyu` Question-Graph playbook (`plugins/pstack/skills/poteto-mode/playbooks/question-graph.md`).

## Core Workflow (Default Rediscovery Pipeline)

1. **Draft & Render (7–11 nodes):** Draft a balanced `flowchart TD` where every node is a concrete search question (`Q_up --> Q0(("Center")) --> Q_down`, dashed `-.->` for fringe leads), with 3–5 decision-pivotal upstream prerequisite questions (including 2-layer causal chains when needed) instead of thin 1–2 background nodes.
   - Render interactively via Pele MCP (`render_mermaid`) or headlessly via `moyu pele render --file <vault>/graph.mmd --format orca-html --out <visual.html>`.
2. **Sync, Reuse Preview & Wave Plan:**
   - `moyu qgraph sync --store <vault> --mermaid-file <graph.mmd>`
   - `moyu qgraph reuse-check --store <vault>` (zero-network bilingual CN↔EN check with stopword dampening)
   - `moyu qgraph plan --store <vault>` (returns `waves` + `rediscover_waves` with leaves first, center synthesis last)
3. **Hydrate via DAG-Scoped Rediscovery Prompts:**
   - `moyu qgraph prompt --store <vault> --node Q1 --mode rediscover --budget-min 35`
   - Leaf Step 1: `moyu recall "<question>"` (vaults + `read_cache/index.jsonl`; never `ls`/`glob` raw `read_cache/*.json`; use `moyu cache search` for paper lookup).
   - Leaf Step 2: `moyu search --objective "<question>" --queries "<q1>" "<q2>" --sources web,github,hn,arxiv --save-store <vault> --question-id Q1 --reuse-first --fetch-fulltext`
   - Record leaf brief in `<vault>/nodes/<Q_id>.md` + `moyu qgraph record --store <vault> --id Q1 --gist "<=120 char conclusion>" --status verified --evidence E01`
   - Respect fan-out cap (0–1 helper) and simulation gate (off unless `--allow-sim`, isolated under `[Synthetic Simulation]`).
4. **First-Author Synthesis & Upgraded Gate:**
   - Center `Q0` reads `moyu qgraph index --store <vault>`, `<vault>/nodes/*.md`, and `moyu search read` (no re-researching leaf siblings), then writes `<vault>/report.md` with zero leaked `Q#/E#` IDs, dynamic comparison columns (no rigid `What | Why | How | Result` headers), URL-grounded metrics, and `理论局限 / 工程问题 / 实验缺陷` triage.
   - Verify: `moyu qgraph check-report --store <vault> --report <vault>/report.md --mode rediscover` (add `--strict-grounding` to hard-fail ungrounded URLs).
   - Render HTML brief: `moyu brief render --input <vault>/report.md --store <vault> --target orca-visual --out <brief.html>`
5. **Pivot & Graph Scaling:**
   - `moyu qgraph pivot --store <vault>` (O(1) 1-hop seed from `%% PIVOT: <Q_id>`)
   - `moyu qgraph focus --store <vault> --node <Q_id> --depth 1` (focused subgraph for large graphs)
   - `moyu qgraph merge-pivot --store <vault> --mermaid-file <sub.mmd>` (merges and logs `pivot_history` in `meta.json`)

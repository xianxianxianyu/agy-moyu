---
name: question-graph
description: Interactive Mermaid question-graph research vault and pivot loop backed by `moyu qgraph`, `moyu search`, and `moyu pele`. Use when a research question is fuzzy, multi-angled, needs human scoping before searching, or should persist as a reusable cross-session vault.
---

# Question Graph (`moyu qgraph` + `moyu search` + `moyu pele`)

Host-agnostic skill wrapper for the `agy-moyu` Question-Graph playbook (`plugins/pstack/skills/poteto-mode/playbooks/question-graph.md`).

## Core Workflow

1. **Draft & Render (7–11 nodes):** Draft a balanced `flowchart TD` where every node is a concrete search question (`Q_up --> Q0(("Center")) --> Q_down`, dashed `-.->` for fringe leads), with 3–5 decision-pivotal upstream prerequisite questions (including 2-layer causal chains when needed) instead of thin 1–2 background nodes.
   - Render interactively via Pele MCP (`render_mermaid`) or headlessly via `moyu pele render --file <vault>/graph.mmd --format orca-html --out <visual.html>`.
2. **Sync & Hydrate Delta:**
   - `moyu qgraph sync --store <vault> --mermaid-file <graph.mmd>`
   - `moyu qgraph reuse-check --store <vault>` (zero-network check across prior vaults)
   - `moyu qgraph plan --store <vault>`
   - `moyu search --objective "<question>" --queries "<q1>" "<q2>" --save-store <vault> --reuse-from auto --question-id Q1`
   - `moyu qgraph record --store <vault> --id Q1 --gist "<=120 char conclusion>" --status verified --evidence E01`
3. **Compile & Gate Report:**
   - Write `<vault>/report.md` with zero leaked internal `Q#/E#` IDs and dynamic comparison columns (no rigid `What | Why | How | Result` headers).
   - Verify: `moyu qgraph check-report --store <vault> --report <vault>/report.md`
   - Render HTML brief: `moyu brief render --input <vault>/report.md --store <vault> --target orca-visual --out <brief.html>`
4. **Pivot & Graph Scaling:**
   - `moyu qgraph pivot --store <vault>` (O(1) 1-hop seed from `%% PIVOT: <Q_id>`)
   - `moyu qgraph focus --store <vault> --node <Q_id> --depth 1` (focused subgraph for large graphs)
   - `moyu qgraph merge-pivot --store <vault> --mermaid-file <sub.mmd>` (merges and logs `pivot_history` in `meta.json`)

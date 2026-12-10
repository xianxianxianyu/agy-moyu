### Question graph

Interactive Mermaid question-graph retrieval loop backed by a plain-file persistent vault (`.research/<slug>/`), Pele visual node editing (`agy-pele`), multi-source hourglass search (`ops/quick.py`), and pure-stdlib graph state (`ops/qgraph.py` / `agy-moyu qgraph`). Use when a research question is fuzzy, multi-angled, needs human scoping before searching, or should persist as a long-term reusable vault across sessions.

## Core Paradigm & 4-Shape Anchor Rule

- **Question nodes, logical edges:** Every Mermaid `flowchart TD` node is one concrete, self-contained search question (never a vague noun topic); edges encode causal/prerequisite/contrast/consequence links: `Q_up -->|"前提/原因"| Q0(("中心原问")) -->|"方案/后果/排雷"| Q_down`, with `-.->` for lateral contrast or unverified fringe leads.
- **First-draft cap:** Strictly **6–9 nodes** so the user can scan and edit in one glance.
- **Adapt the anchor shape to the prompt:**
  - *Single clear question:* One `Q0(("..."))` center + 1–2 upstream constraint/premise questions + 3–4 downstream mechanism, tradeoff, and pitfall questions.
  - *Multi-object comparison:* 2–3 parallel `Q0a(("..."))` / `Q0b(("..."))` centers connected by `-.->|"核心差异"|`, sharing upstream constraints and downstream failure modes.
  - *Tangled multi-question ask:* Split into separate centers linked by explicit dependency/ordering edges instead of stuffing multiple questions into one node.
  - *Fuzzy / exploratory ask ("I don't quite know what I want yet"):* Place 1–2 upstream pain-point hypotheses feeding into 3 diverging downstream exploration questions so the user can prune directly in Pele via click/delete.

## Vault Layout (`.research/<slug>/`)

```text
.research/<slug>/
├── graph.mmd         # Canonical Mermaid flowchart TD (+ optional %% PIVOT: <nodeId>)
├── nodes.jsonl       # Per-question hydration state (role, status, answer_gist, evidence_ids)
├── evidence.jsonl    # Append-only verbatim store written/read by ops/quick.py
├── report.md         # Human-facing Markdown compiled along topological flow
└── views/<Q_id>.md   # Linked local Markdown reports spawned from edge-node Pivots
```

## Execution Loop

1. **Draft & Show in Pele:** Draft the 6–9 node `flowchart TD` and call `agy-pele` `render_mermaid(title="Question Graph — <slug>", mermaid="...")` (save the returned `id`; if the Pele side pane is unavailable, fall back cleanly to a fenced ```` ```mermaid ```` block in chat).
2. **Human Edit Gate:** Pause briefly for user edits—clicking nodes in Pele to edit labels, add upstream/downstream questions, delete irrelevant branches, or mark `★ 设为 Pivot 中心`, or replying in chat. Once confirmed, read back the latest edited Mermaid via `agy-pele` `get_diagram({ id })` (or `{}` for latest) and sync it into the vault:
   ```bash
   agy-moyu qgraph sync --store .research/<slug> --mermaid-file /tmp/graph.mmd
   ```
   `sync` preserves previously hydrated answers for unchanged nodes and resets only modified/new nodes to `draft`.
3. **Delta Multi-Source Hydration:** Compute topological order (`up → center → down → fringe`) and hydrate only unhydrated nodes via `ops/quick.py` (following `/quick-research` query formulation; keep raw sources in `evidence.jsonl`, never dump raw payloads into CoT, per `principle-guard-the-context-window`):
   ```bash
   agy-moyu qgraph plan --store .research/<slug>
   agy-moyu search --objective "<question>" --queries "<q1>" "<q2>" --save-store .research/<slug> --question-id Q1
   agy-moyu qgraph record --store .research/<slug> --id Q1 --gist "<=120字核心结论>" --status verified --evidence E01 E02 --discover "<optional fringe question>"
   ```
   If `--discover` appended fringe questions, call `render_mermaid` again with the updated `.research/<slug>/graph.mmd` so Pele reflects them live.
4. **Dual-Surface Output & Long-Term Retrieval:**
   - *Human-facing report (`.research/<slug>/report.md`):* Walk the Mermaid topological flow (upstream framing → center synthesis with a **dynamic high-differentiation comparison table** → downstream tradeoffs/pitfalls with verbatim source links → open fringe leads). Keep the top fenced ```` ```mermaid ```` graph, but emit **zero internal `Q0/E01` IDs in body prose** and **never fixed `What | Why | How | Result` table columns** (weave What, Why, How, and Result implicitly in cohesive prose; apply `/unslop`). Gate with:
     ```bash
     agy-moyu qgraph check-report --store .research/<slug> --report .research/<slug>/report.md
     ```
   - *Agent long-term recall (future sessions):* Load the compact question-relation index (~1k tokens) instead of rereading full reports, reason over edges, then pull verbatim quotes zero-network:
     ```bash
     agy-moyu qgraph index --store .research/<slug> --max-chars 6000
     agy-moyu search read --store .research/<slug> --question-id Q3 --goal "<specific sub-question>"
     ```
5. **Edge-Node Pivot Expansion:** When the user marks a fringe node `★ Pivot` in Pele (`%% PIVOT: <Q_id>`) or asks to pivot on a fringe question, call `get_diagram` → `agy-moyu qgraph sync` → extract an O(1) 1-hop context seed (no full old report loaded):
   ```bash
   agy-moyu qgraph pivot --store .research/<slug>
   ```
   Draft a focused 4–6 node local subgraph centered on `<Q_id>`, render in Pele for confirmation, merge it into the master vault (clearing `%% PIVOT:`), run delta `agy-moyu search` (auto-deduping URLs against existing `evidence.jsonl`), and compile linked `.research/<slug>/views/<Q_id>.md` verified with `check-report`:
   ```bash
   agy-moyu qgraph sync --store .research/<slug> --mermaid-file /tmp/pivot.mmd --merge
   ```

**Reply:** vault path (`.research/<slug>/report.md` or `views/<Q_id>.md`), 3-sentence takeaway answering the center question(s), any open fringe leads the user can click `★ Pivot` on in Pele, and `check-report` pass status (`principle-prove-it-works`).

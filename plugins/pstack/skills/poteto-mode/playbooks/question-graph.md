### Question graph

Interactive Mermaid question-graph retrieval loop backed by a plain-file persistent vault (`.research/<slug>/`), Pele visual node editing (`agy-pele`), multi-source hourglass search (`ops/quick.py`), and pure-stdlib graph state (`ops/qgraph.py` / `agy-moyu qgraph`). Use when a research question is fuzzy, multi-angled, needs human scoping before searching, or should persist as a long-term reusable vault across sessions.

## Core Paradigm & 4-Shape Anchor Rule

- **Question nodes, logical edges:** Every Mermaid `flowchart TD` node is one concrete, self-contained search question (never a vague noun topic); edges encode causal/prerequisite/contrast/consequence links: `Q_up -->|"前提/原因"| Q0(("中心原问")) -->|"方案/后果/排雷"| Q_down`, with `-.->` for lateral contrast or unverified fringe leads.
- **Balanced first-draft budget:** **7–11 nodes** so the user can scan and edit in one glance — reserve **3–5 upstream prerequisite questions** whenever the problem has non-trivial premises, hidden constraints, or causal dependencies (avoid lopsided 2-up / 7-down drafts).
- **Adapt the anchor shape to the prompt:**
  - *Single clear question:* One `Q0(("..."))` center + 3–5 decision-pivotal upstream premise/constraint/causal questions (including 2-layer upstream chains where warranted) + 3–5 downstream mechanism, tradeoff, and pitfall questions.
  - *Multi-object comparison:* 2–3 parallel `Q0a(("..."))` / `Q0b(("..."))` centers connected by `-.->|"核心差异"|`, sharing upstream decision criteria/hard constraints and downstream failure modes.
  - *Tangled multi-question ask:* Split into separate centers linked by explicit dependency/ordering edges instead of stuffing multiple questions into one node.
  - *Fuzzy / exploratory ask ("I don't quite know what I want yet"):* Place 2–4 upstream true-goal / premise-testing questions feeding into 3 diverging downstream exploration questions so the user can prune directly in Pele via click/delete.

## 如何深挖前置问题（反逻辑惯性 · 非固定模板）

- **打破逻辑惯性（Logical Inertia）：** 模型起草问题图时极易直奔下游方案与实现细节，只在上游随手敷衍 1–2 个平淡的背景科普节点，导致整张图头轻脚重、建立在未经检验的假设上。
- **核心原则 — 倒推否决法（Reverse Decision-Pivotal Probing）：** 不要顺着问“有哪些背景知识”，而要从中心问题往回倒推：**“哪条未经证实的前提、隐性硬约束或前置因果机制——一旦答案反转——会直接推翻或改写我们的下游选型？”** 只有具备**决策翻转力**的问题才配进入上游。
- **5 个可选上游探针透镜（非固定模板，按具体问题动态挑选最锋利的 2–4 个，严禁机械凑齐 5 个）：**
  1. **拆前提（隐含假设检验）：** 原问题是否暗含未经证实的前提、过时默认或伪二分法？
  2. **挖真动机（表层症状 vs 真实目标）：** 用户提的是手段或表象，背后真正要解的根目标或瓶颈是什么？
  3. **探硬边界（运行条件与一票否决红线）：** 规模、延迟、沙盒/权限限制、维护成本中哪条硬约束会直接淘汰主流方案？
  4. **溯前置因果（机制与历史依赖）：** 要看懂中心问题，必须先弄清哪一层底层机制或演化根因？**明确允许前因本身长成 2 层因果链**（`深层根因 --> 直接诱因 --> 中心问题`），打破“前因永远只并列放 2 个扁平节点”的毛病。
  5. **定裁决标尺（判胜负的观测标准）：** 拿什么可实测指标、真实负载或反例来区分下游方案优劣，而不是停留在口头定性？

## 4-Layer Isolated & Linked Architecture (`Skills` / `Corpus` / `Graphs` / `Reports`)

```text
Layer 1 (Skills)   playbooks/question-graph.md & ops/*.py       # Reusable workflows (zero state)
Layer 2 (Corpus)   ~/.moyu/corpus/                              # Global SSOT (content-addressed)
                   ├── catalog.jsonl                            # Fast <50ms index + vault_refs backlinks
                   ├── items/<safe_id>.json                     # Merged metadata + excerpts/README
                   └── fulltext/<safe_id>.md                    # Permanent full-text papers/articles
Layer 3 (Graphs)   .research/<slug>/                            # Question DAG & local links
                   ├── graph.mmd                                # Canonical Mermaid flowchart TD (+ %% PIVOT:)
                   ├── nodes.jsonl                              # Hydration state (+ optional source_refs, report_ref)
                   └── evidence.jsonl                           # Vault evidence linked via canon_id FK
Layer 4 (Reports)  .research/<slug>/report.md                   # Final Center synthesis (mirrored to reports/Q0.md)
                   .research/<slug>/reports/<Q_id>.md           # Unified per-node reports (compile_meta frontmatter)
                   .research/<slug>/views/<Q_id>.md             # Legacy Pivot view reports (still supported)
```

## Execution Loop (Default Rediscovery Pipeline)

1. **Draft & Show in Pele:** Draft the balanced 7–11 node `flowchart TD` (after applying Reverse Decision-Pivotal Probing above) and call `agy-pele` `render_mermaid(title="Question Graph — <slug>", mermaid="...")` (save the returned `id`; if the Pele side pane is unavailable, fall back cleanly to a fenced ```` ```mermaid ```` block in chat).
2. **Human Edit Gate & Cross-Vault Reuse Preview:** Pause briefly for user edits—clicking nodes in Pele to edit labels, add upstream/downstream questions, delete irrelevant branches, or mark `★ 设为 Pivot 中心`, or replying in chat. Once confirmed, read back the latest edited Mermaid via `agy-pele` `get_diagram({ id })` (or `{}` for latest), sync it into the vault, and check reusable prior findings (bilingual CN↔EN concept matching + domain-stopword dampening):
   ```bash
   moyu qgraph sync --store .research/<slug> --mermaid-file /tmp/graph.mmd
   moyu qgraph reuse-check --store .research/<slug>
   ```
   `sync` preserves previously hydrated answers for unchanged nodes and resets only modified/new nodes to `draft`.
3. **Rediscovery Waves & DAG-Scoped Prompts (Leaves First → First-Author Center Last):**
   Compute `rediscover_waves` (upstream/downstream/fringe leaf investigators run concurrently FIRST into shared `evidence.jsonl`; `center` `Q0` runs LAST as First-Author synthesizing the report without re-researching siblings). Generate scoped prompts preserving First-Principles Theory, `理论局限 / 工程问题 / 实验缺陷` triage, and Critical Cache Audit (`相信问题可解，怀疑每一种解法`):
   ```bash
   moyu qgraph plan --store .research/<slug>
   moyu qgraph prompt --store .research/<slug> --node Q1 --mode rediscover --budget-min 35
   ```
   Each leaf investigator runs:
   - `moyu recall "<question>"` first (covers `~/.moyu/vault`, global `~/.moyu/corpus/`, and indexed `read_cache/index.jsonl` in <100ms — never `ls`/`glob` raw `read_cache/*.json`; use `moyu corpus search "<kw>"` or `moyu cache search "<kw>"` for targeted paper lookup).
   - `moyu search --objective "<question>" --queries "<q1>" "<q2>" --sources web,github,hn,arxiv --save-store .research/<slug> --question-id Q1 --reuse-first --fetch-fulltext` (shared writeback to `evidence.jsonl` + global `~/.moyu/corpus/` via `canon_id`, cache-first short-circuit, rate-paced GitHub/arXiv).
   - Hard fan-out cap (max 0–1 helper), simulation off by default (`--allow-sim` opt-in with `[Synthetic Simulation]` isolation), 25%/55%/20% timebox freeze -> `<vault>/reports/<Q_id>.md` (with `compile_meta` frontmatter) + `moyu qgraph record`:
   ```bash
   moyu qgraph record --store .research/<slug> --id Q1 --gist "<=120字核心结论>" --status verified --evidence E01 E02 --report-ref reports/Q1.md --discover "<optional fringe question>"
   ```
   For Antigravity automated runs, invoke `plugins/pstack/skills/topic-research/scripts/qgraph_rediscover_workflow.py` via `run_workflow` (writes `<vault>/run_metrics.json`). If `--discover` appended fringe questions, call `render_mermaid` again with updated `graph.mmd`.
4. **Dual-Surface Output, Zero-Network Recompile, Quality Gate & Long-Term Retrieval:**
   - *Human-facing report (`.research/<slug>/report.md` mirrored to `reports/Q0.md`):* Center `Q0` loads `moyu qgraph index`, reads `<vault>/reports/*.md` (falling back to legacy `nodes/*.md` / `views/*.md`), and drills into `evidence.jsonl` via `moyu search read` or global corpus via `moyu corpus show <canon_id>` — synthesizing along the causal topological flow (dynamic high-differentiation comparison table, explicit `理论局限 / 工程问题 / 实验缺陷` triage, URL-grounded metrics or `[Synthetic Simulation]`). Keep the top fenced ```` ```mermaid ```` graph, emit **zero internal `Q0/E01` IDs in body prose**, and **never fixed `What | Why | How | Result` table columns** (weave What, Why, How, and Result implicitly in cohesive prose; apply `/unslop`). Gate with:
     ```bash
     moyu qgraph check-report --store .research/<slug> --report .research/<slug>/report.md --mode rediscover
     ```
     (Pass `--strict-grounding` to promote ungrounded URLs to hard errors; URLs in either `evidence.jsonl` or global `~/.moyu/corpus/catalog.jsonl` are accepted.)
   - *Zero-network recompilation:* Upgrade prompt style or re-synthesize without re-scraping via `moyu qgraph recompile --store .research/<slug> [--node Q1 | --all] --mode rediscover`.
   - *Agent long-term recall (future sessions):* Load the compact question-relation index (~1k tokens) instead of rereading full reports, reason over edges, then pull verbatim quotes zero-network:
     ```bash
     moyu qgraph index --store .research/<slug> --max-chars 6000
     moyu search read --store .research/<slug> --question-id Q3 --goal "<specific sub-question>"
     ```
5. **Edge-Node Pivot Expansion:** When the user marks a fringe node `★ Pivot` in Pele (`%% PIVOT: <Q_id>`) or asks to pivot on a fringe question, call `get_diagram` → `moyu qgraph sync` → extract an O(1) 1-hop context seed (no full old report loaded):
   ```bash
   moyu qgraph pivot --store .research/<slug>
   ```
   Draft a focused 4–6 node local subgraph centered on `<Q_id>`, render in Pele for confirmation, merge it into the master vault (clearing `%% PIVOT:`), run delta `moyu search` (auto-deduping URLs against existing `evidence.jsonl`), and compile linked `.research/<slug>/views/<Q_id>.md` verified with `check-report`:
   ```bash
   moyu qgraph sync --store .research/<slug> --mermaid-file /tmp/pivot.mmd --merge
   ```

**Reply:** vault path (`.research/<slug>/report.md` or `views/<Q_id>.md`), 3-sentence takeaway answering the center question(s), any open fringe leads the user can click `★ Pivot` on in Pele, and `check-report` pass status (`principle-prove-it-works`).

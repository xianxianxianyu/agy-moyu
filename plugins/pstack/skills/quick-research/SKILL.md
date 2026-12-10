---
name: quick-research
titleZh: 轻量联网速查
shortDesc: 单命令沙漏多源并行速查，一手核实并输出动态对比表
author: xianxianxianyu
description: "Fast single-command multi-source research across Parallel, Exa, GitHub, Hacker News, and optional arXiv via ops/quick.py (`agy-moyu search`). Formulates one structured intent (--objective + 2-4 orthogonal English --queries + --entities), ranks cross-source consensus via RRF, auto-verifies top-3 GitHub repos, enforces compact verbatim stdout budgets, and answers directly in chat with a dynamic differentiating comparison table. Use for /quick-research, fast tool/library/skill selection, or grounded external lookups when full topic-research is overkill."
---

# Quick Research

Fast, read-only external lookup for tool, library, skill, or approach selection when a full Double-Diamond `topic-research` report is overkill. One command (`ops/quick.py` / `agy-moyu search`) replaces four separate search calls, keeps stdout compact (~10,000 chars / ~2,500 tokens), and never pollutes the workspace.

## 1. Choose Context Protection Mode First

- **Direct fast mode (standalone Q&A or fresh chat):** Run `ops/quick.py` directly in the current thread. Compact objective-anchored verbatim snippets and strict `--max-chars` keep CoT clean.
- **Isolated subagent mode (mid-coding, debugging, or long sessions):** Offload `/quick-research` to a lightweight read-only subagent (`invoke_subagent`, `Model: "flash"` or `"inherit"`) so raw search output never crowds active code context. Return **only** a compact comparison table, 2–3 key pitfalls/gotchas, and primary source links to the main thread (`principle-guard-the-context-window`).

## 2. Academic Prerequisite Gate (Only When Papers Matter)

For purely engineering, library, or open-source tool lookups, skip straight to Step 3 (`--sources web,github,hn`).

When the question requires peer-reviewed papers or deep arXiv coverage, add `,arxiv` to `--sources` and check whether the official `scientific-literature` plugin is installed (`python3 ../topic-research/scripts/ops/doctor.py prereqs`):
- **Installed but disabled:** show `[Scientific Literature](customization://scientific-literature)` so the user can enable it.
- **Not installed + `agy` CLI present:** ask permission to run `agy plugin install scientific-literature@antigravity-plugins-official`.
- **Not installed + no `agy` CLI (App/IDE):** show `<plugin-card catalog-id="antigravity-plugins-official/plugin/scientific-literature"></plugin-card>` on its own line (and let the user reply to skip for web/GitHub/HN-only lookup).

## 3. Single-Turn Structured Intent (`ops/quick.py` / `agy-moyu search`)

Translate the user's question into one structured call instead of issuing serial searches:
- `--objective`: the exact natural-language question and user constraints (anchors verbatim snippet extraction — never rewritten away).
- `--queries`: **2–4 orthogonal short English queries** covering distinct angles (capped at 4):
  1. Official / primary docs & core mechanism
  2. Benchmarks / real-world head-to-head comparisons
  3. Pitfalls, limitations, failure modes, or counter-evidence
  4. *(Optional)* Ecosystem adoption or alternatives
- `--entities`: explicit `owner/repo` slugs or tool names projected cleanly to GitHub and HN (never pass raw long Chinese sentences to GitHub/HN).
- `--sources`: default `web,github,hn`; append `,arxiv` for paper-heavy topics.
- `--deep`: omit by default (fast Exa `auto`); pass `--deep` only when fast results are too shallow.
- `--timeout`: per-channel hard circuit-breaker (default `2.5`s; timed-out channels degrade cleanly into `warnings` without blocking surviving channels).

```bash
python3 ../topic-research/scripts/ops/quick.py \
  --objective "<user question and key constraints>" \
  --queries \
    "<official docs and core mechanism>" \
    "<benchmark comparison real-world throughput>" \
    "<known limitations pitfalls production issues>" \
  --entities "<owner/repo-a>" "<owner/repo-b>" \
  --sources web,github,hn \
  --top 10 --max-chars 10000
```

Ad-hoc terminal equivalent via root CLI:

```bash
agy-moyu search "<short query>"
```

## 4. Verify Primary Evidence & Drill Down on Demand

`ops/quick.py` automatically verifies live GitHub metadata (stars, last pushed date, concise objective-anchored README excerpt) for any GitHub repository landing in the top 3 RRF consensus results.

- **Non-GitHub top picks or conflicting claims:** run one targeted `python3 ../topic-research/scripts/ops/web.py fetch <url> --objective "<question>" --brief`.
- **Multi-hop / persistent evidence store (zero-network drill-down):** pass `--save-store <scratch-dir> --question-id <Q#>` during search to persist deduplicated records (`E01`, `E02`, ...) into `<scratch-dir>/evidence.jsonl`, then drill into full verbatim context without extra network calls:

```bash
python3 ../topic-research/scripts/ops/quick.py read \
  --store <scratch-dir> --id E01 --goal "<specific sub-question>" --max-chars 4000
```

Keep any `--save-store` or `--save` directory inside session scratch storage; never leave scratch files in the user's repository.

## 5. Synthesize Comparison Table & Verdict

- **Dynamic differentiating columns:** Present a compact comparison table (linking every candidate) whose columns expose the widest differentiating axes for this specific topic (mechanism split, latency/cost, real constraints, failure boundary, standout strength). **Never** lock columns to `What | Why | How | Result` or generic boilerplate where rows read alike; cut undifferentiated columns.
- **Implicit narrative flow:** In detailed prose explanations, weave What, Why, How, and Result only as an implicit narrative flow rather than explicit labeled 4-bullet checklists. Apply `/unslop`.
- **Pitfalls & recommendation:** Call out 2–3 non-obvious gotchas or counter-evidence from primary sources, and give 1–2 concrete recommendations tailored to the user's constraints.
- **Escalate only when needed:** Keep the answer in chat for single-shot lookups. When the query is fuzzy, multi-angled, needs interactive question-graph planning/editing in Pele, or should persist as a long-term reusable vault across sessions, escalate to the **Question graph** playbook (`../poteto-mode/playbooks/question-graph.md`, powered by `ops/qgraph.py` / `agy-moyu qgraph`). Recommend upgrading to `/topic-research` (`../poteto-mode/playbooks/topic-research.md`) only if sources directly conflict on a high-stakes decision, full paper PDF reading is needed, or a citation-audited `report.md` artifact is required.

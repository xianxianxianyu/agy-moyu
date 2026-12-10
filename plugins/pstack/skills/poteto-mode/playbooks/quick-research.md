### Quick research

**Thin playbook pointer to [`/quick-research`](../../quick-research/SKILL.md).** Read and execute `skills/quick-research/SKILL.md` as the single source of truth for fast multi-source external lookup (`ops/quick.py` / `agy-moyu search`) without creating `brief.md`, `outline.md`, or a report directory.

1. **Context mode & single-command search (`/quick-research`):** Pick direct fast mode (standalone Q&A) or lightweight isolated subagent mode (mid-coding / long sessions). For academic paper lookups, check the `scientific-literature` prerequisite (`antigravity-plugins-official/plugin/scientific-literature` / `agy plugin install scientific-literature@antigravity-plugins-official`). Run one structured `ops/quick.py` (or `agy-moyu search`) call with `--objective`, 2–4 orthogonal English `--queries`, and `--entities`.
2. **Primary check & optional drill-down:** Rely on top-3 GitHub auto-verification from `ops/quick.py`, plus at most one targeted `ops/web.py fetch --brief` or zero-network `ops/quick.py read --store <dir> --id <E#> --goal "..."` when conflicts remain.
3. **Deliver dynamic comparison & verdict:** Output a compact comparison table with **dynamically chosen differentiating columns** (never fixed `What | Why | How | Result` columns; weave What, Why, How, and Result implicitly in prose), 2–3 primary-source pitfalls, and 1–2 tailored recommendations. Apply `/unslop`; suggest `playbooks/topic-research.md` only if full PDF reading or citation-audited artifacts are needed.

**Reply:** dynamic differentiating comparison table with links, 2–3 key tradeoffs or gotchas, and a clear recommendation (plus an upgrade note to Topic Research only if material gaps remain).

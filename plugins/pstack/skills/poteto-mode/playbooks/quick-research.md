### Quick research

**You own a fast, grounded comparison table. Parallel search across clusters, verify top picks against primary sources, answer directly in chat.**

Read-only external lookup for tool, library, skill, or approach selection when a full Double-Diamond report is overkill. Reuse the modular operator scripts under `skills/topic-research/scripts/ops/` directly without creating `brief.md`, `outline.md`, or a report directory. Keep any saved `--save` JSON inside the session scratch directory; never pollute the workspace.

0. **Prerequisite gate (`scientific-literature`):** Before running searches, check whether the official `scientific-literature` plugin (providing the academic search cluster: `literature-search-arxiv`, `literature-search-openalex`, `pubmed-database`, `literature-search-biorxiv`, `literature-search-europepmc`) is installed and enabled (verify active skills or run `python3 skills/topic-research/scripts/ops/doctor.py prereqs`):
   - **Installed but disabled:** stop and give `[Scientific Literature](customization://scientific-literature)` so the user can enable it in one click.
   - **Not installed + `agy` CLI present (`has_agy_cli: true`):** ask the user whether they authorize running `agy plugin install scientific-literature@antigravity-plugins-official` automatically; if they agree, run it, verify `ops/doctor.py prereqs` reports `status: "ready"`, and proceed.
   - **Not installed + no `agy` CLI (App/IDE):** show the Marketplace install card on its own line:
     `<plugin-card catalog-id="antigravity-plugins-official/plugin/scientific-literature"></plugin-card>`
     and pause so the user can install it (for purely engineering / open-source tool lookups that need no academic papers, tell the user they may also reply to skip and continue with web/engineering clusters only).
1. **Parallel search by cluster:**
   - **Professional Web cluster (`ops/web.py`):** Run `ops/web.py search --provider parallel --brief` (broad comparisons, recent reviews, Chinese/English community context) and `ops/web.py search --provider exa --brief` (technical docs, primary sites, repos) in parallel in the same turn.
   - **Engineering cluster (`ops/eng.py`):** For open-source tools, libraries, or skills, add `ops/eng.py repos --sort stars --brief` (and `ops/eng.py hn --brief` when community signal matters) in the same batch.
   - **Academic cluster (`scientific-literature` + `ops/alphaxiv.py`):** When the lookup involves papers or research methods, also invoke `literature-search-openalex` / `literature-search-arxiv` (or `pubmed-database` / `literature-search-biorxiv` / `literature-search-europepmc` for biomedical topics) alongside `ops/alphaxiv.py hf` / `search` for recent AI preprints.
2. **One-hop primary check:** Never conclude from search snippets alone. For the top 3–5 candidates, run one parallel pass of `ops/eng.py repo <owner/repo> --brief` (real stars, recent activity, README scope) and/or `ops/web.py fetch --brief` on 1–2 recent benchmarks or official docs.
3. **Compare and judge:** Present a compact comparison table (candidate with link, real metric/positioning, core mechanism, pros/cons and best-fit scenario), call out 2–3 non-obvious gotchas or counter-evidence found in primary sources, and give 1–2 concrete recommendations tailored to the user's constraints. Apply **unslop**.
4. **Escalate only when needed:** Keep the deliverable in chat. If sources directly conflict on a high-stakes decision, require full paper PDF reading, or need a citation-audited artifact, state the gap and recommend switching to **Topic Research** (`playbooks/topic-research.md`).

**Reply:** comparison table with links, 2–3 key tradeoffs or gotchas, and a clear recommendation (plus an upgrade note to Topic Research only if material gaps remain).

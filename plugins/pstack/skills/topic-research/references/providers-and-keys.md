# Search Clusters, Operators & API Keys Reference

`topic-research` uses a **Markdown-orchestrated, operator-backed** architecture: Skills and Playbooks decide which search cluster to invoke and how to converge results, while lightweight Python operators under [`scripts/ops/`](../scripts/ops/) handle deterministic I/O, rate limits, 24h caching, and spend logging.

---

## Cluster A: Academic Search Cluster (`scientific-literature` plugin)

Academic bibliography search is delegated to Google's official **`scientific-literature`** plugin (`antigravity-plugins-official/plugin/scientific-literature`), replacing self-maintained arXiv / OpenAlex / S2 / PwC code:

| Skill | Coverage | When to use |
|---|---|---|
| `literature-search-openalex` | Broad scholarly recall, citation counts, `counts_by_year` trends, DOIs | Consensus fallback, high-citation filtering, bibliometric mapping |
| `literature-search-arxiv` | arXiv preprints, exact submission dates (`submittedDate`), categories | CS / AI / Math / Physics primary preprints and surveys |
| `pubmed-database` | PubMed / MEDLINE biomedical literature & clinical studies | Life sciences, medicine, clinical research |
| `literature-search-biorxiv` | bioRxiv & medRxiv life-science preprints (use narrow 1–4 week ranges) | Fresh biology / medical preprints |
| `literature-search-europepmc` | Europe PMC open-access literature, PMCIDs, citation lists | Biomedical full-text XML & open-access search |

**Prerequisite check:** Run `python3 scripts/ops/doctor.py prereqs` (offline, instant):
- `status: "disabled"` → link `[Scientific Literature](customization://scientific-literature)` for one-click enable.
- `status: "missing"` + `has_agy_cli: true` → ask user consent before running `agy plugin install scientific-literature@antigravity-plugins-official`.
- `status: "missing"` + `has_agy_cli: false` → render `<plugin-card catalog-id="antigravity-plugins-official/plugin/scientific-literature"></plugin-card>` so the user can install via Marketplace card.

> Note: `scientific-literature` scripts run via `uv run` and read `OPENALEX_API_KEY` from the plugin's **Accounts** tab or `~/.env`.

---

## Cluster B: Professional Web Search Cluster (`scripts/ops/web.py`)

```bash
python3 scripts/ops/web.py search "<query>" [--provider auto|parallel|exa|deepseek|jina] [--category paper|github|news] [--after YYYY-MM-DD] --save <file> --brief
python3 scripts/ops/web.py fetch <url...> [--objective "<focus>"] [--provider auto|parallel|exa|jina] [--max-chars 20000] [--no-cache] --save <file>
```

| Provider | Use for | Notes |
|---|---|---|
| `parallel` (default) | General & technical web, official tech reports | Ranked first on independent search benchmarks. `fast` \$1 / 1k, `advanced` \$5 / 1k. Keyless MCP fallback. |
| `exa` | Papers, GitHub repos, API docs (`--category`) | Strong index for GitHub, docs, and papers. Keyless MCP fallback. |
| `deepseek` | Chinese sources; cheapest backstop | \$0.75 / 1k. Queries capped at 128 chars. |
| `jina` | `fetch` fallback only | Reader works keyless at a low rate. |

---

## Cluster C: Engineering & AI Frontier Operators

### Engineering & Community (`scripts/ops/eng.py`)
```bash
python3 scripts/ops/eng.py repos "<query>" [--sort stars|updated|best] [--language ...] [--pushed-after YYYY-MM-DD] --save <file> --brief
python3 scripts/ops/eng.py repo OWNER/NAME [--max-chars 12000] --save <file>
python3 scripts/ops/eng.py usage "<pattern>" [--lang ...] --save <file> --brief
python3 scripts/ops/eng.py hn "<query>" [--after YYYY-MM-DD] --save <file> --brief
```
- **GitHub** (`repos`, `repo`): artifact facts, 30-day star velocity, latest release, README, license warning.
- **grep.app** (`usage`): independent downstream code adoption via keyless MCP.
- **Hacker News** (`hn`): practitioner debates, failure reports, counter-evidence.

### AI Preprint Recency & Page-Cited PDF (`scripts/ops/alphaxiv.py`)
```bash
python3 scripts/ops/alphaxiv.py search "<query>" [--after YYYY-MM-DD] [--sort relevance|date] [--difficulty 1-10] --save <file> --brief
python3 scripts/ops/alphaxiv.py pdf <arxiv_id> "<q1>" "<q2>" ... [--max-chars 60000] [--no-cache] --save <file>
python3 scripts/ops/alphaxiv.py hf "<query>" [--after YYYY-MM-DD] --save <file> --brief
python3 scripts/ops/alphaxiv.py hf-paper <arxiv_id> --save <file>
```
- **alphaXiv** (requires `ALPHAXIV_API_KEY`): recent arXiv discovery + page-cited PDF Q&A (`pdf` has a 24h local cache).
- **Hugging Face Papers** (`hf`, `hf-paper`, keyless): AI frontier upvotes, linked models, Spaces, and 30d downloads.

---

## Health Check & Ledger (`scripts/ops/doctor.py`)

```bash
python3 scripts/ops/doctor.py prereqs                 # fast offline check for scientific-literature + uv + agy
python3 scripts/ops/doctor.py check [--offline]       # check all operators, keys, and academic cluster
python3 scripts/ops/doctor.py ledger --since <date|iso>
```

---

## API Keys (All Optional)

Self-hosted operators (`ops/web.py`, `ops/eng.py`, `ops/alphaxiv.py`) read keys in order: environment variable → `~/.config/secrets/keys.env` (`chmod 600`; honors `$XDG_CONFIG_HOME`) → `gh auth token` (for `GITHUB_TOKEN` only).

Key names: `PARALLEL_API_KEY`, `EXA_API_KEY`, `ALPHAXIV_API_KEY`, `DEEPSEEK_API_KEY`, `JINA_API_KEY`, `GITHUB_TOKEN`. (`OPENALEX_API_KEY` is configured in `scientific-literature`'s Accounts tab or `~/.env`.)

- Console URLs and key names are listed in [`.env.example`](../.env.example).
- **Security rule**: Never print key values, `cat` the keys file, ask the user to paste a key into the chat, or paste keys into reports. If a key appears in the conversation, instruct the user to rotate it at the provider.

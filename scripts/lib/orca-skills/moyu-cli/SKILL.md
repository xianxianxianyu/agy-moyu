---
name: moyu-cli
description: Fast local knowledge recall (`moyu recall`), multi-source web/GitHub/HN search with auto-cache reuse (`moyu search`), causal question graphs (`moyu qgraph`), and Pele diagrams (`moyu pele`). Use before re-searching external docs or when solving fuzzy multi-angle technical questions.
---

# moyu CLI Routing

1. **Recall prior research first (<100ms, zero-network):**
   Before searching the web, check `~/.moyu/vault` for existing conclusions, causal links, and verbatim evidence:
   `moyu recall "<query>"`
   Drill into exact stored paragraphs when a hit matches:
   `moyu search read --store <vault_dir> --question-id Q1 --goal "<focus>"`

2. **Search external APIs, libraries, benchmarks, and pitfalls:**
   `moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>" [--entities owner/repo]`
   Auto-reuses cached evidence from `~/.moyu/vault` (pass `--no-reuse` to bypass).

3. **Decompose fuzzy or multi-angle problems:**
   Use `moyu qgraph` (`sync`, `plan`, `record`, `pivot`) + `moyu pele` (`render`, `edit`) to map upstream causes and downstream tradeoffs, then compile a visual brief with `moyu brief render`.

4. **Check flags in 1 command:**
   Run `moyu help --agent` for the full copy-pasteable 1-liner cheat sheet.

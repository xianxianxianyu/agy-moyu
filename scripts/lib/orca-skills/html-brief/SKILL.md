---
name: html-brief
description: Host-adaptive plain-language HTML decision brief generator powered by `moyu brief render`. Use when turning long research reports, architecture comparisons, or PRDs into crisp self-contained interactive HTML briefs.
---

# HTML Brief (`moyu brief render`)

Host-agnostic skill wrapper for the `agy-moyu` HTML Brief playbook (`plugins/pstack/skills/poteto-mode/playbooks/html-brief.md`).

## Core Rules

1. **Cold-start ramp:** Open with plain-language framing (what is stuck, why there is a real tradeoff, and the recommended path with its single strongest reason).
2. **Dynamic orthogonal comparison table:** Choose 4–5 high-differentiation columns tailored to the decision; never use rigid `What | Why | How | Result` columns or hollow ratings.
3. **Zero internal scaffolding leaks:** Keep internal IDs (`Q1`, `E01`, `L0–L3`, `mod:`) out of human-facing prose; attach evidence inline via `<details>` or the vault evidence drawer.
4. **Render host-adaptively:**
   - For Orca inline chat visuals (`< 512 KB`, zero network, Orca CSS vars):
     `moyu brief render --input <report.md> [--store <vault>] --target orca-visual --out <brief.html>`
   - For standalone sharing (Orca Items, Slack, browser):
     `moyu brief render --input <report.md> [--store <vault>] --target standalone --out <brief.html>`

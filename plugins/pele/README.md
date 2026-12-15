# agy-pele (Pele Diagrams for Antigravity)

An Antigravity **MCP App** plugin powered by [`obsidianmd/pele`](https://github.com/obsidianmd/pele) (`pele@1.13.0`). Whenever an agent generates a Mermaid diagram (architecture, pipeline, flowchart, sequence, statechart, class, ER), it follows the bundled `pele-diagram` skill and rule and calls `render_mermaid`, opening an interactive, themeable SVG viewer directly in Antigravity's **side pane (`aux_pane`)** and **global sidebar (`global`)**.

## Features

- **Native Antigravity MCP App**: Auto-opens and updates in-place in the right side pane (`aux_pane`), and stays accessible from the left sidebar (`global`).
- **Millisecond `obsidianmd/pele` Rendering**: Pure SVG layout with zero Mermaid DOM or CDN overhead, crisp typography, and server-side syntax validation (`PeleError`).
- **Live Theme Sync and 4 Presets**:
  - `Auto`: Follows Antigravity's active light/dark theme tokens (`--color-*`, `--font-sans`).
  - `Paper`: Clean white academic style for docs and slides.
  - `Obsidian`: Classic Obsidian charcoal and violet accent.
  - `Dark`: High-contrast slate dark mode.
- **Interactive Canvas and Editor**: Cursor-centered wheel zoom, pointer drag pan, double-click fit-to-view, collapsible live Mermaid source editor with local persistence (`${PLUGIN_DATA}/diagrams.json`), searchable history drawer, copy Mermaid, and standalone theme-baked **SVG** and **2× PNG** export.
- **Zero External Requests**: Single self-contained `dist/app.html` compliant with Antigravity's strict `default-src 'none'` CSP.

## Headless CLI and History Gallery

Through the `agy-moyu` CLI (`moyu`), external agents can render and edit diagrams without running Antigravity's MCP host:

```bash
moyu pele render --file graph.mmd --format png --theme paper --out diagram.png
moyu pele render --file graph.mmd --format svg --out diagram.svg
moyu pele render --file graph.mmd --format orca-html --out diagram.html
moyu pele edit --file graph.mmd --op update --node Q1 --label "Updated label"
moyu pele list --limit 20 --json
moyu pele get --id <diagram-id> --json
```

Unless `--no-save` is passed, `moyu pele render` automatically backs up rendered diagrams (including PNG exports) into `~/.cache/agy-pele/diagrams.json`. The Web Console (`moyu ui`, route `#/pele`) merges that cache with Antigravity `plugin_data/agy-pele/diagrams.json` and refreshes live via SSE.

## Install and Develop

Install via `agy-moyu` (recommended):

```bash
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh -s -- --only=pele
```

Or develop locally and symlink into Antigravity's plugin directory:

```bash
cd plugins/pele
npm install
npm run build
npm test
ln -s /path/to/agy-moyu/plugins/pele ~/.gemini/config/plugins/agy-pele
```

Then enable **Pele Diagrams (`agy-pele`)** in Antigravity's Plugins Manager.

## Structure

- `plugin.json`: Plugin manifest (`agy-pele` / `Pele Diagrams`).
- `mcp_config.json`: Launches `node ${PLUGIN_ROOT}/server/index.mjs --data-dir=${PLUGIN_DATA}`.
- `server/index.mjs`: Stdio MCP server serving `ui://pele/app.html`, `render_mermaid`, `list_diagrams`, and app-only persistence tools (`app_list_diagrams`, `app_get_diagram`, `app_save_diagram`, `app_delete_diagram`).
- `app/src/main.ts` and `app/src/styles.css`: Interactive MCP App UI bundled via `scripts/build-app.mjs` into `dist/app.html`.
- `skills/pele-diagram/SKILL.md` and `rules/AGENTS.md`: Anti-slop Mermaid layout guidelines and automatic side-pane routing rule.

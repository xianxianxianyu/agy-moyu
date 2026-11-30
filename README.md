# agy-pele (Pele Diagrams for Antigravity)

An Antigravity **MCP App** plugin powered by [`obsidianmd/pele`](https://github.com/obsidianmd/pele) (`pele@1.13.0`). Whenever an agent generates a Mermaid diagram (architecture, pipeline, flowchart, sequence, statechart, class, ER, etc.), it follows the bundled `pele-diagram` skill & rule and calls `render_mermaid`, opening an interactive, themeable SVG viewer directly in Antigravity's **side pane (`aux_pane`)** and **global sidebar (`global`)**.

## Features

- **Native Antigravity MCP App**: Auto-opens and updates in-place in the right side pane (`aux_pane`), and stays accessible from the left sidebar (`global`).
- **Millisecond `obsidianmd/pele` Rendering**: Pure SVG layout with zero Mermaid DOM/CDN overhead, crisp typography, and server-side syntax validation (`PeleError`).
- **Live Theme Sync + 4 Presets**:
  - `Auto`: Follows Antigravity's active light/dark theme tokens (`--color-*`, `--font-sans`).
  - `Paper`: Clean white academic/publication look for docs & slides.
  - `Obsidian`: Classic Obsidian charcoal & violet accent.
  - `Dark`: High-contrast slate dark mode.
- **Interactive Canvas & Editor**: Cursor-centered wheel zoom, pointer drag pan, double-click fit-to-view, collapsible live Mermaid source editor with eager local persistence (`${PLUGIN_DATA}/diagrams.json`), searchable history drawer, copy Mermaid, and standalone theme-baked **SVG** / **2× PNG** export.
- **Zero External Requests**: Single self-contained `dist/app.html` compliant with Antigravity's strict `default-src 'none'` CSP.

## Install & Develop

```bash
npm install
npm run build
npm test
```

Link into Antigravity's plugin directory:

```bash
ln -s /data/Project/agy-pele ~/.gemini/config/plugins/agy-pele
```

Then enable **Pele Diagrams (`agy-pele`)** in Antigravity's Plugins Manager.

## Structure

- `plugin.json` — Plugin manifest (`agy-pele` / `Pele Diagrams`).
- `mcp_config.json` — Launches `node ${PLUGIN_ROOT}/server/index.mjs --data-dir=${PLUGIN_DATA}`.
- `server/index.mjs` — Stdio MCP server serving `ui://pele/app.html`, `render_mermaid`, `list_diagrams`, and app-only persistence tools (`app_list_diagrams`, `app_get_diagram`, `app_save_diagram`, `app_delete_diagram`).
- `app/src/main.ts` & `app/src/styles.css` — Interactive MCP App UI bundled via `scripts/build-app.mjs` into `dist/app.html`.
- `skills/pele-diagram/SKILL.md` & `rules/AGENTS.md` — Anti-slop Mermaid layout guidelines and automatic side-pane routing rule.

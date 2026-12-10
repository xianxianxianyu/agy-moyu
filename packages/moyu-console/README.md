# `packages/moyu-console` — Local Knowledge Vault & Plugin Governance Console (`moyu ui`)

Self-contained, zero-npm-install local web workbench for navigating persistent Mermaid Question-Graph vaults (`~/.moyu/vault` & `.research`), inspecting verbatim evidence & Pivot专题 reports, editing question graphs live via `obsidianmd/pele`, and monitoring `agy-moyu` plugins, search providers, and Orca Bot bridges.

## Quick Start

```bash
node packages/moyu-console/server.mjs \
  --vault-root ~/.moyu/vault \
  --extra-roots .research \
  --port 3847 \
  --host 127.0.0.1
```

Then open `http://127.0.0.1:3847` in your browser.

### Programmatic API

```js
import { createConsoleServer } from "./packages/moyu-console/server.mjs";

const consoleServer = await createConsoleServer({
  vaultRoot: "~/.moyu/vault",
  extraRoots: [".research"],
  port: 0, // ephemeral port
  host: "127.0.0.1",
});

console.log(consoleServer.url);
// ...
await consoleServer.close();
```

## Architecture

- `server.mjs` — Pure Node HTTP + SSE server with live file watcher (`fs.watch` + polling fallback) and REST API.
- `lib/pele-renderer.mjs` — Server-side SVG rendering & syntax validation via `obsidianmd/pele@1.13.0` (prefers `plugins/pele/node_modules/pele` when installed, falls back to vendored MIT ESM `vendor/pele.mjs`).
- `lib/graph-utils.mjs` — Flowchart parser, role inference, and 1-hop / 2-hop focused subgraph builder for scaled graphs (15–30+ nodes).
- `lib/vault-store.mjs` — Multi-root vault discovery, cross-vault full-text search, undo stack, `qgraph.py` sync/pivot integration, and `quick.py` node hydration.
- `lib/system-info.mjs` — Live plugin matrix (`pstack`, `pele`, `focus`), boolean-only search provider health check (never exposes secret values), and `~/.orca/bots/*` skill bridge inspector.
- `public/` — Zero-build editorial web UI (`index.html`, `styles.css`, `app.js`, `markdown.js`) with Paper Light & Obsidian Dark themes, Raycast-style `⌘K` global search, interactive pan/zoom Pele graph canvas, viewport-clamped node popover, and resizable editorial inspector.

## Tests

```bash
node --test packages/moyu-console/test/console.test.mjs
```

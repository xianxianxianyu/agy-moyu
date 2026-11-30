# agy-moyu

Unified **Google Antigravity** plugin suite monorepo (`focus`, `pstack`, `pele`) with **zero runtime `npm install` dependencies**, a shared 6-hour update checker, safe fast-forward auto-updates, and one-command installation.

## Included Plugins

Each plugin lives under `plugins/<id>/` with its own `plugin.json` so you can enable or disable each one independently in Antigravity's Plugins Manager:

| Plugin | Path | Install Dir | Kind | Runtime Deps | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Focus Canvas** | `plugins/focus` | `focus` | Sidecar UI + Hooks | Zero | Group Canvas + Zen Tree workspace, git worktree, and session manager |
| **pstack** | `plugins/pstack` | `pstack` | Sidecar Studio + Skills + Agents | Zero | Rigorous engineering playbooks, principles, arenas, deep research & Studio panel |
| **Pele Diagrams** | `plugins/pele` | `agy-pele` | MCP App + Skill + Rule | Zero (`dist/server.mjs` + `dist/app.html`) | Millisecond `obsidianmd/pele` Mermaid architecture & pipeline viewer in side pane |

## Quick Install (New Machine)

```bash
git clone https://github.com/xianxianxianyu/agy-moyu.git
cd agy-moyu
node scripts/install.mjs
```

- Preview without touching `~/.gemini/config/plugins/`: `node scripts/install.mjs --dry-run`
- Switch existing legacy symlinks (`/data/Project/agy-*`) to `agy-moyu`: `node scripts/install.mjs --force`
- Install only specific plugins: `node scripts/install.mjs --only=pstack,pele`

## Unified Update & Release Workflow

### 1. Pull Updates (Client / Other Machines)
- **Automatic in UI**: `pstack Studio` uses the shared `packages/agy-updater/index.mjs` engine pointing at the `agy-moyu` monorepo root (`~/.gemini/config/agy-moyu/update-cache.json`, 6-hour TTL, dirty-tree protection, safe `git pull --ff-only`, and per-plugin change detection).
- **CLI**:
  ```bash
  node scripts/update.mjs --check   # Check remote commits & affected plugins
  node scripts/update.mjs           # Safe ff-only pull + auto-link any newly added plugins
  ```

### 2. Sync Changes from Legacy Standalone Repos (Transition Helper)
When updates land on one of the original standalone repositories (e.g. `xianxianxianyu/agy-focus`), pull them cleanly with full history via `git subtree`:

```bash
node scripts/sync-upstream.mjs focus          # Pull agy-focus main & run all tests
node scripts/sync-upstream.mjs focus --push   # Pull, verify, and push agy-moyu main
```

### 3. Publish a Release (Maintainer Push Gate)
```bash
node scripts/release.mjs --dry-run            # Verify tests & preview version bumps
node scripts/release.mjs --bump=patch --push  # Run tests, bump changed plugins + registry, tag & push
```

## Verification & Health Check

```bash
node scripts/doctor.mjs --test
```

Runs structural & CSP checks plus all test suites (`packages/agy-updater`, `plugins/focus`, `plugins/pstack`, `plugins/pele`) using pure Node.js — zero `node_modules` required.

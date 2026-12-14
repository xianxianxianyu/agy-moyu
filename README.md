# agy-moyu

Unified **Google Antigravity** plugin suite (`focus`, `pstack`, `pele`) — **one-line install, zero runtime `npm install` dependencies, default 1h background auto-updates with smoke-test rollback, and safe fast-forward updates**.

---

## One-Line Install (macOS / Linux)

Requires `git` and `Node.js >= 20`. Running the same command again safely fast-forwards an existing clean install without touching your keys, vaults, or plugin data.

```bash
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh
```

By default, the installer enables **background long-term auto-update (`1h`)**: safe `git pull --ff-only`, clean-worktree and local-ahead protection, post-update smoke-check auto-rollback, and automatic fallback to silent CLI background checks inside containers or macOS `/Volumes/*`.

Optional flags:

```bash
# Also link Antigravity plugins (or selected plugins) into ~/.gemini/config/plugins/
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh -s -- --plugins
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh -s -- --only=pstack,pele

# Customize auto-update mode / cadence, launch key wizard, or use a custom directory
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh -s -- --auto-update=cli --update-interval=6h
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh -s -- --no-auto-update
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh -s -- --keys
AGY_MOYU_DIR=/data/Project/agy-moyu curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh
```

`install.sh` automatically:
1. Clones (or fast-forwards) `agy-moyu` into `~/.moyu/repo` (override with `MOYU_HOME` or `AGY_MOYU_DIR`);
2. Links `moyu` and `agy-moyu` into `~/.local/bin/`;
3. Enables 1h background auto-update (`daemon` with graceful fallback to `cli`);
4. Optionally links `plugins/*` into `~/.gemini/config/plugins/` (`--plugins` / `--only=...`) and launches `setup-keys.mjs` (`--keys`).

### Auto-Update Modes & Services

| Flag / Mode | Behavior |
| :--- | :--- |
| `--auto-update=daemon` *(default)* | OS timer (`LaunchAgent` on macOS, `systemd --user` on Linux); falls back to `cli` in containers or `/Volumes/*` |
| `--auto-update=cli` | Short-lived silent background check triggered on CLI use (zero daemon) |
| `--auto-update=off` / `--no-auto-update` | Manual `moyu update` only |

Manage auto-updates anytime with: `moyu update auto status | enable | disable | logs` (plus `--update-interval=<1h|6h|24h|sec>` at install time).

- **Auto-Update Daemon** *(default ON)*: keeps `moyu` current on every machine with **0 idle RAM** (wakes briefly each hour).
- **Web / Tailnet Hub Service** *(optional, distinct)*: only for always-on host machines — run `moyu service install --tailscale` on the Hub host, and `moyu connect https://<hub-host>:3847` on client machines.

---

## Included Plugins

| Plugin | Install Dir | Kind | API Key Needed? | What It Does |
| :--- | :--- | :--- | :--- | :--- |
| **Focus Canvas** (`plugins/focus`) | `focus` | Sidecar UI + Hooks + Skill | **None (0 key)** | Multi-project git worktree canvas, `/project-manager` CRUD & routing, lock-free red-dot notifications |
| **pstack** (`plugins/pstack`) | `pstack` | Sidecar Studio + 61 Skills + Agents | **Core: None** (`quick-research` / `topic-research` optional) | Playbooks, engineering principles, arenas, adversarial reviews, Studio panel, `/quick-research` & double-diamond deep research |
| **Pele Diagrams** (`plugins/pele`) | `agy-pele` | MCP App + Skill + Rule | **None (0 key)** | Millisecond `obsidianmd/pele` Mermaid architecture & pipeline viewer in Antigravity's side pane (`aux_pane` + `global`) |

---

## Optional API Keys (`quick-research` / `topic-research` Only)

**Focus Canvas**, **Pele Diagrams**, and **pstack Core** work with **zero API keys**.

Only the research skills (`quick-research` / `topic-research` and `agy-moyu search`) optionally use external search/paper keys stored outside git in **`~/.config/secrets/keys.env`** (`chmod 600`, environment variables take precedence, and keyless fallbacks exist if unset).

Run fast multi-source search, manage question-graph vaults, render Pele diagrams, or launch the local Web Console anytime:

```bash
moyu ui --open                                              # Launch local Knowledge Vault & Plugin Governance Web Console (:3847)
moyu search "vllm vs sglang latency"                        # Fast hourglass search across Parallel/Exa/GitHub/HN/arXiv
moyu search read --store ~/.moyu/vault/demo --id E01        # Zero-network verbatim drill-down from saved evidence
moyu qgraph vaults --vault-root ~/.moyu/vault               # List persistent problem vaults with Pivot & cross-vault reuse stats
moyu qgraph index --store ~/.moyu/vault/demo                # Compact long-term question-graph vault index (~1k tokens)
moyu pele render --file graph.mmd --format svg              # Headless obsidianmd/pele SVG / PNG / Orca-HTML rendering
moyu brief render --input ~/.moyu/vault/demo/report.md --store ~/.moyu/vault/demo --target orca-visual
moyu capabilities --json                                    # Machine-readable CLI manifest & provider readiness
moyu keys [--status]                                        # Interactive key wizard or masked status check
```

| Tier | Key Name | Purpose & Free Quota | Where to Get |
| :--- | :--- | :--- | :--- |
| Recommended | `EXA_API_KEY` | Papers / GitHub / docs search (\$10/mo free credit) | https://dashboard.exa.ai/api-keys |
| Recommended | `PARALLEL_API_KEY` | Web search + page extraction (free tier) | https://platform.parallel.ai |
| Recommended | `ALPHAXIV_API_KEY` | arXiv search + page-cited PDF reading (free quota) | https://www.alphaxiv.org (Settings → API Keys) |
| Recommended | `OPENALEX_API_KEY` | Academic paper recall (free key, \$1/day budget) | https://openalex.org/settings/api |
| Optional | `DEEPSEEK_API_KEY` | Chinese source search & affordable backstop | https://platform.deepseek.com/api_keys |
| Optional | `JINA_API_KEY` | High-rate web search/reader fallback | https://jina.ai/api-dashboard/key-manager |
| Optional | `S2_API_KEY` | Semantic Scholar citations | https://www.semanticscholar.org/product/api |
| Optional | `GITHUB_TOKEN` | GitHub code/repo search (auto-reuses `gh auth login`) | https://github.com/settings/tokens |

> Optional model-tier rule for pstack: run `/setup-pstack` inside Antigravity chat to generate `~/.gemini/config/rules/pstack-models.md`.

---

## Unified Push & Update Workflow

### Pull Updates (Users / Other Machines)
- **Background Auto-Update (Default)**: Installed machines check `origin/main` hourly via `moyu update auto` (safe `ff-only` + smoke-test rollback). Inspect or trigger manually anytime:
  ```bash
  moyu check                # Check remote commits & status
  moyu update               # Safe ff-only pull + smoke check + Hub restart if running
  moyu update auto status   # Inspect active daemon / CLI cadence & last update result
  ```
- **In UI**: **pstack Studio** and **moyu-console** (`#/settings`) also surface update status and trigger one-click safe updates.
- **Re-run `install.sh`**: Re-running the one-line `curl` installer also fast-forwards an existing clean clone without touching your `keys.env`, vaults, or `plugin_data/`.

### Publish a Release (Maintainer Push Gate)
```bash
agy-moyu doctor --test               # Run structural audit + all zero-dep tests
agy-moyu release --dry-run           # Preview version bumps & checks
agy-moyu release --bump=patch --push # Run tests, check pele dist freshness, bump versions, tag v* & push
```

Pushing a `v*` tag triggers [`.github/workflows/release.yml`](.github/workflows/release.yml) to verify all tests and automatically publish a GitHub Release with generated notes.

> When modifying `plugins/pele/app/` or `plugins/pele/server/`, rebuild its zero-dep bundles before releasing:
> ```bash
> cd plugins/pele && npm ci && npm run build
> ```

# Focus Canvas

Focus Canvas is an Antigravity sidecar plugin that tracks multiple git repositories, linked worktrees, and active agent conversations in one auxiliary pane.

## Problem solved

Working across several repositories and git worktrees scatters agent conversations across tabs. You lose track of which session finished and waits for input, and creating a new worktree or project forces repeated shell commands. Focus Canvas groups conversations under their real git worktrees, shows one red dot for unread waiting sessions, and launches new projects, worktrees, or sessions from a single bottom composer.

## Interface design

Focus Canvas combines two visual layers and one notification rule.

- Group Canvas renders each registered git repository as a card. Hovering the right side of a card header reveals `+ worktree` and a non-destructive `×` button that removes the project from the canvas without touching files on disk.
- Zen Tree renders git worktrees and their matched sessions inside each project card. Hovering between worktrees reveals `+ session`, and hovering below all cards reveals `+ project`.
- Single red dot marks unread `Stop` notifications. Hooks in `hooks/track-session.mjs` write atomic per-session files in `sessions/<id>.json`. Clicking a session writes `read-cursors/<id>.json` without touching `sessions/<id>.json`, so hooks and UI reads stay lock-free.

## Two-speed async maintenance

Focus Canvas never scans your filesystem root. You register only the git repositories you care about in `config.json`.

- Fast path runs every 3 seconds from the UI (`POST /api/tree`). It serves cached project and worktree lists with zero git subprocesses while reading fresh `sessions/*.json`, `read-cursors/*.json`, and live conversations from `ConversationService/ListConversations`.
- Background maintenance runs every 20 seconds (`scanIntervalMs` in `config.json`) via an async timer. It runs `git worktree list --porcelain` and `git status --porcelain --untracked-files=no` in parallel across registered projects only.
- Manual sync (`POST /api/sync` or the **Sync** button) triggers an immediate async scan and reports project count and scan duration in milliseconds.

## Smart project composer and Quick research

Binding `+ project` in the bottom composer accepts two input modes.

- Existing path input (starting with `/`, `~/`, `./`, or `../`) validates that the directory contains `.git` and registers it in `config.json` without creating a folder or starting a conversation.
- Natural-language intent initializes a new git repository under `defaultProjectRoot` (configured by `FOCUS_PROJECT_ROOT`, defaulting to your home directory), registers it in `config.json`, and starts a conversation.

When `/quick-research` is enabled in the composer, Focus Canvas prepends `/poteto-mode` with the `pstack` Quick research playbook (`skills/poteto-mode/playbooks/quick-research.md`) plus structured `[Context]` and `[Intent]` blocks.

## Installation

Install via `agy-moyu` (recommended):

```bash
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh -s -- --only=focus
```

Or clone the standalone repository directly into `~/.gemini/config/plugins/focus`:

```bash
git clone https://github.com/xianxianxianyu/agy-focus.git ~/.gemini/config/plugins/focus
```

To link an existing local checkout instead, create a symlink:

```bash
ln -s /path/to/agy-moyu/plugins/focus ~/.gemini/config/plugins/focus
```

Restart Antigravity to load `plugin.json`, `hooks.json`, and the `sidecars/canvas` web UI.

## Standalone CLI usage

You can run the canvas server outside Antigravity with Node.js 20 or later.

```bash
cd sidecars/canvas
npm run standalone
```

Common flags and environment variables:

- `--demo` creates three temporary git repositories with sample worktrees and sessions, registers them in a temporary `config.json`, and cleans them up on exit.
- `--dry-run` records launched sessions locally in `sessions/*.json` without calling `agentapi`.
- `--port <number>` sets the HTTP port (default `4390`).
- `--host <address>` sets the bind host (default `127.0.0.1`).
- `--data-dir <path>` overrides the `PLUGIN_DATA` directory (default `~/.gemini/config/plugin-data/focus`).
- `FOCUS_PROJECT_ROOT` sets the default parent directory when creating new projects from natural-language intent.

Example demo launch:

```bash
node sidecars/canvas/standalone.mjs --demo --dry-run --port 4390
```

## Verification

Run the test suite from the repository root.

```bash
node --test sidecars/canvas/test/*.test.mjs
```

## Roadmap

- [RFC-001: Infinite Canvas & Worktree Tag-Driven Research Graph](docs/RFC-001-infinite-canvas-research-graph.md): design spec for panning and zooming infinite canvas, worktree task tags, automated blog and paper collection, and graph node rendering with one-click session context injection.

## License

MIT. See `LICENSE`.

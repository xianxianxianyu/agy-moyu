#!/bin/sh
set -eu

# Standalone GitHub installer & updater for `moyu` (agy-moyu CLI).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh
#   sh ./install.sh                        # Link directly from a local agy-moyu checkout
#   sh ./install.sh --plugins              # Also link Antigravity plugins into ~/.gemini/config/plugins
#
# Environment overrides:
#   MOYU_HOME          Base home directory (default: ~/.moyu; repo clones into $MOYU_HOME/repo)
#   AGY_MOYU_DIR       Explicit target checkout path (overrides $MOYU_HOME/repo)
#   AGY_MOYU_BIN_DIR   CLI shim directory (default: ~/.local/bin)
#   AGY_MOYU_REPO_URL  Git clone URL (default: https://github.com/xianxianxianyu/agy-moyu.git)
#   AGY_MOYU_BRANCH    Git branch (default: main)

REPO_URL="${AGY_MOYU_REPO_URL:-https://github.com/xianxianxianyu/agy-moyu.git}"
BRANCH="${AGY_MOYU_BRANCH:-main}"
MOYU_HOME_DIR="${MOYU_HOME:-$HOME/.moyu}"
DEFAULT_INSTALL_DIR="${AGY_MOYU_DIR:-$MOYU_HOME_DIR/repo}"
BIN_DIR="${AGY_MOYU_BIN_DIR:-$HOME/.local/bin}"

INSTALL_PLUGINS=0
ONLY_ARG=""
RUN_KEYS=0
INSTALL_BIN=1
FORCE_LINK=1
NON_INTERACTIVE=0

for arg in "$@"; do
  case "$arg" in
    --plugins) INSTALL_PLUGINS=1 ;;
    --only=*) INSTALL_PLUGINS=1; ONLY_ARG="$arg" ;;
    --keys|--configure-keys) RUN_KEYS=1 ;;
    --no-bin) INSTALL_BIN=0 ;;
    --no-force) FORCE_LINK=0 ;;
    --yes|-y|--non-interactive) NON_INTERACTIVE=1 ;;
    -h|--help)
      cat <<'EOF'
moyu (agy-moyu) standalone installer

Usage:
  curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh

Options:
  --plugins                  Also link Antigravity plugins into ~/.gemini/config/plugins/
  --only=focus,pstack,pele   Link only selected Antigravity plugins (implies --plugins)
  --keys                     Launch interactive topic-research API key wizard after install
  --no-bin                   Skip linking ~/.local/bin/moyu and ~/.local/bin/agy-moyu
  --no-force                 Do not repoint existing plugin symlinks pointing elsewhere
  --non-interactive          Skip interactive prompts

Environment overrides:
  MOYU_HOME                  Default base dir (~/.moyu; repo goes to $MOYU_HOME/repo)
  AGY_MOYU_DIR               Explicit repo path (overrides $MOYU_HOME/repo)
  AGY_MOYU_BIN_DIR           Target bin dir (default: ~/.local/bin)
  AGY_MOYU_REPO_URL          Git clone URL (default: https://github.com/xianxianxianyu/agy-moyu.git)
  AGY_MOYU_BRANCH            Branch name (default: main)
EOF
      exit 0
      ;;
    *)
      printf '[moyu] Unknown option: %s\n' "$arg" >&2
      exit 1
      ;;
  esac
done

log() {
  printf '[moyu] %s\n' "$*"
}

warn() {
  printf '[moyu] WARN: %s\n' "$*" >&2
}

fail() {
  printf '[moyu] ERROR: %s\n' "$*" >&2
  exit 1
}

# 1. Check prerequisites (Node.js >= 20; git required when cloning/updating)
command -v node >/dev/null 2>&1 || fail "Node.js >= 20 is required. Install from https://nodejs.org/ and re-run."

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "${NODE_MAJOR:-0}" -lt 20 ]; then
  fail "Node.js >= 20 is required (found $(node -v)). Please upgrade Node.js and re-run."
fi

# 2. Detect local checkout (when run as a file inside agy-moyu) or clone/update into $MOYU_HOME/repo
LOCAL_REPO=""
if [ -n "${0:-}" ] && [ -f "$0" ]; then
  SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
  if [ -f "$SCRIPT_DIR/scripts/agy-moyu.mjs" ]; then
    LOCAL_REPO="$SCRIPT_DIR"
  fi
fi

if [ -n "$LOCAL_REPO" ]; then
  INSTALL_DIR="$LOCAL_REPO"
  log "Using local agy-moyu checkout at $INSTALL_DIR"
else
  command -v git >/dev/null 2>&1 || fail "git is required for standalone install. Install git and re-run."
  INSTALL_DIR="$DEFAULT_INSTALL_DIR"
  if [ -d "$INSTALL_DIR/.git" ]; then
    log "Updating existing checkout at $INSTALL_DIR..."
    if [ -n "$(git -C "$INSTALL_DIR" status --porcelain)" ]; then
      warn "Local uncommitted changes detected in $INSTALL_DIR; skipping git pull."
    else
      git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH"
    fi
  elif [ -e "$INSTALL_DIR" ]; then
    fail "$INSTALL_DIR already exists and is not a git repo. Set MOYU_HOME or AGY_MOYU_DIR to a clean path."
  else
    log "Cloning agy-moyu ($BRANCH) into $INSTALL_DIR..."
    mkdir -p "$(dirname -- "$INSTALL_DIR")"
    git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
  fi
fi

# 3. Install executable CLI symlinks (~/.local/bin/moyu and ~/.local/bin/agy-moyu)
CLI_ENTRY="$INSTALL_DIR/scripts/agy-moyu.mjs"
[ -f "$CLI_ENTRY" ] || fail "Missing CLI entrypoint: $CLI_ENTRY"
chmod +x "$CLI_ENTRY"

if [ "$INSTALL_BIN" -eq 1 ]; then
  mkdir -p "$BIN_DIR"
  ln -sfn "$CLI_ENTRY" "$BIN_DIR/moyu"
  ln -sfn "$CLI_ENTRY" "$BIN_DIR/agy-moyu"
  log "Linked $BIN_DIR/moyu and $BIN_DIR/agy-moyu -> $CLI_ENTRY"
  case ":${PATH:-}:" in
    *":$BIN_DIR:"*) ;;
    *) warn "Add $BIN_DIR to your PATH: export PATH=\"$BIN_DIR:\$PATH\"" ;;
  esac
fi

# 4. Optional Antigravity plugin linking & API key wizard
if [ "$INSTALL_PLUGINS" -eq 1 ]; then
  log "Linking Antigravity plugins..."
  if [ "$FORCE_LINK" -eq 1 ] && [ -n "$ONLY_ARG" ]; then
    node "$INSTALL_DIR/scripts/install.mjs" --force "$ONLY_ARG"
  elif [ "$FORCE_LINK" -eq 1 ]; then
    node "$INSTALL_DIR/scripts/install.mjs" --force
  elif [ -n "$ONLY_ARG" ]; then
    node "$INSTALL_DIR/scripts/install.mjs" "$ONLY_ARG"
  else
    node "$INSTALL_DIR/scripts/install.mjs"
  fi
fi

if [ "$RUN_KEYS" -eq 1 ] && [ "$NON_INTERACTIVE" -eq 0 ]; then
  node "$INSTALL_DIR/scripts/setup-keys.mjs"
fi

cat <<'EOF'

moyu installed!
  1. Agent quick reference:  moyu help --agent
  2. Connect to a Hub:       moyu connect https://<hub>:3847   (optional)
  3. Host 7x24 Hub daemon:   moyu service install --tailscale  (optional)
EOF

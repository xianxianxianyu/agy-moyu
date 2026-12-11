#!/usr/bin/env bash
set -euo pipefail

# One-line idempotent installer & updater for agy-moyu (Antigravity plugin suite).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | bash -s -- --only=pstack,pele
#   curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | bash -s -- --keys
#   AGY_MOYU_DIR=/data/Project/agy-moyu curl -fsSL .../install.sh | bash

REPO_URL="${AGY_MOYU_REPO_URL:-https://github.com/xianxianxianyu/agy-moyu.git}"
BRANCH="${AGY_MOYU_BRANCH:-main}"
INSTALL_DIR="${AGY_MOYU_DIR:-$HOME/.local/share/agy-moyu}"
BIN_DIR="${AGY_MOYU_BIN_DIR:-$HOME/.local/bin}"

ONLY_ARG=""
RUN_KEYS=0
INSTALL_BIN=1
FORCE_LINK=1
NON_INTERACTIVE=0

for arg in "$@"; do
  case "$arg" in
    --only=*) ONLY_ARG="$arg" ;;
    --keys|--configure-keys) RUN_KEYS=1 ;;
    --no-bin) INSTALL_BIN=0 ;;
    --no-force) FORCE_LINK=0 ;;
    --yes|-y|--non-interactive) NON_INTERACTIVE=1 ;;
    -h|--help)
      cat <<'EOF'
agy-moyu installer

Options:
  --only=focus,pstack,pele   Install only selected plugins
  --keys                     Launch interactive topic-research API key wizard after install
  --no-bin                   Skip linking ~/.local/bin/agy-moyu CLI shortcut
  --no-force                 Do not repoint existing symlinks pointing elsewhere
  --non-interactive          Skip interactive prompts

Environment overrides:
  AGY_MOYU_DIR               Target clone path (default: ~/.local/share/agy-moyu)
  AGY_MOYU_REPO_URL          Git clone URL (default: https://github.com/xianxianxianyu/agy-moyu.git)
  AGY_MOYU_BRANCH            Branch name (default: main)
EOF
      exit 0
      ;;
    *)
      echo "[agy-moyu] Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

log() {
  printf '\033[1;34m[agy-moyu]\033[0m %s\n' "$*"
}

warn() {
  printf '\033[1;33m[agy-moyu]\033[0m %s\n' "$*" >&2
}

fail() {
  printf '\033[1;31m[agy-moyu]\033[0m %s\n' "$*" >&2
  exit 1
}

# 1. Check prerequisites (git + Node.js >= 20)
command -v git >/dev/null 2>&1 || fail "git is required. Install git and re-run."
command -v node >/dev/null 2>&1 || fail "Node.js >= 20 is required. Install from https://nodejs.org/ and re-run."

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "${NODE_MAJOR:-0}" -lt 20 ]; then
  fail "Node.js >= 20 is required (found $(node -v)). Please upgrade Node.js and re-run."
fi

# 2. Clone or safely fast-forward update
if [ -d "$INSTALL_DIR/.git" ]; then
  log "Found existing installation at $INSTALL_DIR — checking for updates..."
  if [ -n "$(git -C "$INSTALL_DIR" status --porcelain)" ]; then
    warn "Local uncommitted changes detected in $INSTALL_DIR; skipping git pull to protect your work."
  else
    git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH"
  fi
elif [ -e "$INSTALL_DIR" ]; then
  fail "$INSTALL_DIR already exists and is not a git repo. Set AGY_MOYU_DIR to a clean path."
else
  log "Cloning agy-moyu into $INSTALL_DIR..."
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi

# 3. Link plugins into ~/.gemini/config/plugins/ (zero npm install required!)
INSTALL_FLAGS=()
if [ "$FORCE_LINK" -eq 1 ]; then
  INSTALL_FLAGS+=("--force")
fi
if [ -n "$ONLY_ARG" ]; then
  INSTALL_FLAGS+=("$ONLY_ARG")
fi

log "Linking Antigravity plugins (zero runtime npm dependencies)..."
node "$INSTALL_DIR/scripts/install.mjs" "${INSTALL_FLAGS[@]}"

# 4. Install lightweight CLI shims (~/.local/bin/agy-moyu and ~/.local/bin/moyu)
if [ "$INSTALL_BIN" -eq 1 ]; then
  mkdir -p "$BIN_DIR"
  chmod +x "$INSTALL_DIR/scripts/agy-moyu.mjs"
  ln -sfn "$INSTALL_DIR/scripts/agy-moyu.mjs" "$BIN_DIR/agy-moyu"
  ln -sfn "$INSTALL_DIR/scripts/agy-moyu.mjs" "$BIN_DIR/moyu"
  log "Installed CLI commands: $BIN_DIR/moyu, $BIN_DIR/agy-moyu"
  case ":${PATH:-}:" in
    *":$BIN_DIR:"*) ;;
    *) warn "Add $BIN_DIR to your PATH to run 'moyu' / 'agy-moyu' directly (e.g. export PATH=\"$BIN_DIR:\$PATH\")." ;;
  esac
fi

# 5. Initialize ~/.config/secrets/keys.env template (never overwrites existing keys)
node "$INSTALL_DIR/scripts/setup-keys.mjs" --init

# 6. Optional interactive API key setup (only for topic-research; focus/pele/pstack core need 0 keys)
if [ "$RUN_KEYS" -eq 1 ] && [ "$NON_INTERACTIVE" -eq 0 ]; then
  node "$INSTALL_DIR/scripts/setup-keys.mjs"
fi

# 7. Structural verification
echo ""
node "$INSTALL_DIR/scripts/doctor.mjs"

cat <<EOF

Done! Next steps:
  1. Open or reload Antigravity — Focus Canvas, pstack, and Pele Diagrams are ready with 0 API keys.
  2. (Optional) Configure deep-research API keys (~/.config/secrets/keys.env, chmod 600):
       agy-moyu keys          # or: node "$INSTALL_DIR/scripts/setup-keys.mjs"
  3. (Optional) Configure pstack model tiers inside Antigravity chat:
       /setup-pstack
  4. Update anytime:
       agy-moyu update        # or click "Update" in pstack Studio, or re-run this curl command
EOF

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
#   MOYU_HOME                Base home directory (default: ~/.moyu; repo clones into $MOYU_HOME/repo)
#   AGY_MOYU_DIR             Explicit target checkout path (overrides $MOYU_HOME/repo)
#   AGY_MOYU_BIN_DIR         CLI shim directory (default: ~/.local/bin)
#   AGY_MOYU_REPO_URL        Git clone URL (default: https://github.com/xianxianxianyu/agy-moyu.git)
#   AGY_MOYU_BRANCH          Git branch (default: main)
#   MOYU_INSTALL_AUTO_UPDATE Auto-update mode: daemon|cli|off (default: daemon)
#   MOYU_UPDATE_INTERVAL     Auto-update interval: 1h|6h|24h|<seconds> (default: 1h)
#   MOYU_UPDATER_SERVICE_DIR Optional daemon directory override (for isolated testing)

REPO_URL="${AGY_MOYU_REPO_URL:-https://github.com/xianxianxianyu/agy-moyu.git}"
BRANCH="${AGY_MOYU_BRANCH:-main}"
MOYU_HOME_DIR="${MOYU_HOME:-$HOME/.moyu}"
DEFAULT_INSTALL_DIR="${AGY_MOYU_DIR:-$MOYU_HOME_DIR/repo}"
BIN_DIR="${AGY_MOYU_BIN_DIR:-$HOME/.local/bin}"
AUTO_UPDATE_MODE="${MOYU_INSTALL_AUTO_UPDATE:-daemon}"
UPDATE_INTERVAL="${MOYU_UPDATE_INTERVAL:-1h}"
UPDATER_SERVICE_DIR="${MOYU_UPDATER_SERVICE_DIR:-}"

INSTALL_PLUGINS=0
ONLY_ARG=""
RUN_KEYS=0
INSTALL_BIN=1
FORCE_LINK=1
NON_INTERACTIVE=0

while [ "$#" -gt 0 ]; do
  arg="$1"
  case "$arg" in
    --plugins) INSTALL_PLUGINS=1 ;;
    --only=*) INSTALL_PLUGINS=1; ONLY_ARG="$arg" ;;
    --keys|--configure-keys) RUN_KEYS=1 ;;
    --no-bin) INSTALL_BIN=0 ;;
    --no-force) FORCE_LINK=0 ;;
    --yes|-y|--non-interactive) NON_INTERACTIVE=1 ;;
    --auto-update=*) AUTO_UPDATE_MODE="${arg#--auto-update=}" ;;
    --auto-update)
      if [ "$#" -lt 2 ]; then
        printf '[moyu] ERROR: Option %s requires a value (daemon|cli|off).\n' "$arg" >&2
        exit 1
      fi
      shift
      AUTO_UPDATE_MODE="$1"
      ;;
    --no-auto-update) AUTO_UPDATE_MODE="off" ;;
    --update-interval=*) UPDATE_INTERVAL="${arg#--update-interval=}" ;;
    --update-interval)
      if [ "$#" -lt 2 ]; then
        printf '[moyu] ERROR: Option %s requires a value (e.g. 1h, 6h, 24h).\n' "$arg" >&2
        exit 1
      fi
      shift
      UPDATE_INTERVAL="$1"
      ;;
    -h|--help)
      cat <<'EOF'
moyu (agy-moyu) standalone installer

Usage:
  curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh

Options:
  --plugins                      Also link Antigravity plugins into ~/.gemini/config/plugins/
  --only=focus,pstack,pele       Link only selected Antigravity plugins (implies --plugins)
  --auto-update=daemon|cli|off   Auto-update mode (default: daemon)
  --no-auto-update               Disable auto-update (alias for --auto-update=off)
  --update-interval=<interval>   Auto-update cadence: 1h, 6h, 24h, or seconds (default: 1h)
  --keys                         Launch interactive topic-research API key wizard after install
  --no-bin                       Skip linking ~/.local/bin/moyu and ~/.local/bin/agy-moyu
  --no-force                     Do not repoint existing plugin symlinks pointing elsewhere
  --non-interactive              Skip interactive prompts

Environment overrides:
  MOYU_HOME                      Default base dir (~/.moyu; repo goes to $MOYU_HOME/repo)
  AGY_MOYU_DIR                   Explicit repo path (overrides $MOYU_HOME/repo)
  AGY_MOYU_BIN_DIR               Target bin dir (default: ~/.local/bin)
  AGY_MOYU_REPO_URL              Git clone URL (default: https://github.com/xianxianxianyu/agy-moyu.git)
  AGY_MOYU_BRANCH                Branch name (default: main)
  MOYU_INSTALL_AUTO_UPDATE       Default auto-update mode (daemon|cli|off, default: daemon)
  MOYU_UPDATE_INTERVAL           Default auto-update interval (default: 1h)
  MOYU_UPDATER_SERVICE_DIR       Optional daemon service dir override (for isolated testing)
EOF
      exit 0
      ;;
    *)
      printf '[moyu] Unknown option: %s\n' "$arg" >&2
      exit 1
      ;;
  esac
  shift
done

case "$AUTO_UPDATE_MODE" in
  daemon|cli|off) ;;
  *)
    printf '[moyu] ERROR: Invalid --auto-update mode "%s". Expected: daemon, cli, or off.\n' "$AUTO_UPDATE_MODE" >&2
    exit 1
    ;;
esac

if [ -z "$UPDATE_INTERVAL" ]; then
  printf '[moyu] ERROR: --update-interval cannot be empty.\n' >&2
  exit 1
fi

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

configure_auto_update() {
  _cfg_enabled="$1"
  _cfg_interval="${2:-}"
  if [ -n "$_cfg_interval" ]; then
    _cfg_out="$(MOYU_HOME="$MOYU_HOME_DIR" MOYU_AUTO_UPDATE=0 node "$CLI_ENTRY" update auto config --enabled "$_cfg_enabled" --interval "$_cfg_interval" --json 2>&1)" || {
      printf '%s\n' "$_cfg_out" >&2
      fail "Failed to configure auto-update."
    }
  else
    _cfg_out="$(MOYU_HOME="$MOYU_HOME_DIR" MOYU_AUTO_UPDATE=0 node "$CLI_ENTRY" update auto config --enabled "$_cfg_enabled" --json 2>&1)" || {
      printf '%s\n' "$_cfg_out" >&2
      fail "Failed to configure auto-update."
    }
  fi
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

# 4. Configure background auto-update (default: daemon with graceful fallback)
OS_NAME="$(uname -s 2>/dev/null || printf 'unknown')"
IS_MACOS_EXTERNAL_VOLUME=0
if [ "$OS_NAME" = "Darwin" ]; then
  RESOLVED_INSTALL_DIR="$(CDPATH= cd -- "$INSTALL_DIR" 2>/dev/null && pwd -P || printf '%s' "$INSTALL_DIR")"
  case "$INSTALL_DIR" in
    /Volumes|/Volumes/*) IS_MACOS_EXTERNAL_VOLUME=1 ;;
  esac
  case "$RESOLVED_INSTALL_DIR" in
    /Volumes|/Volumes/*) IS_MACOS_EXTERNAL_VOLUME=1 ;;
  esac
fi

AUTO_UPDATE_SUMMARY=""
case "$AUTO_UPDATE_MODE" in
  daemon)
    if [ "$IS_MACOS_EXTERNAL_VOLUME" -eq 1 ]; then
      configure_auto_update true "$UPDATE_INTERVAL"
      log "Auto-update: CLI background mode (macOS external volume detected; launchd skipped to avoid TCC)"
      AUTO_UPDATE_SUMMARY="CLI background fallback (every $UPDATE_INTERVAL; macOS /Volumes/* skipped launchd)"
    else
      ENABLE_RC=0
      if [ -n "$UPDATER_SERVICE_DIR" ]; then
        ENABLE_OUT="$(MOYU_HOME="$MOYU_HOME_DIR" MOYU_AUTO_UPDATE=0 node "$CLI_ENTRY" update auto enable --interval "$UPDATE_INTERVAL" --service-dir "$UPDATER_SERVICE_DIR" --json 2>/dev/null)" || ENABLE_RC=$?
      else
        ENABLE_OUT="$(MOYU_HOME="$MOYU_HOME_DIR" MOYU_AUTO_UPDATE=0 node "$CLI_ENTRY" update auto enable --interval "$UPDATE_INTERVAL" --json 2>/dev/null)" || ENABLE_RC=$?
      fi

      DAEMON_OK=0
      if [ "$ENABLE_RC" -eq 0 ]; then
        case "$ENABLE_OUT" in
          *'"daemonInstalled": true'*|*'"daemonInstalled":true'*) DAEMON_OK=1 ;;
        esac
      fi

      if [ "$DAEMON_OK" -eq 1 ]; then
        log "Auto-update: background OS daemon enabled (every $UPDATE_INTERVAL)"
        AUTO_UPDATE_SUMMARY="background OS daemon (every $UPDATE_INTERVAL)"
      else
        configure_auto_update true "$UPDATE_INTERVAL"
        log "Auto-update: CLI background mode (OS timer unavailable; falls back to silent background check on CLI use)"
        AUTO_UPDATE_SUMMARY="CLI background fallback (every $UPDATE_INTERVAL; OS timer unavailable)"
      fi
    fi
    ;;
  cli)
    configure_auto_update true "$UPDATE_INTERVAL"
    log "Auto-update: CLI background mode (every $UPDATE_INTERVAL)"
    AUTO_UPDATE_SUMMARY="CLI background mode (every $UPDATE_INTERVAL)"
    ;;
  off)
    configure_auto_update false
    log "Auto-update: disabled (run 'moyu update auto enable' anytime)"
    AUTO_UPDATE_SUMMARY="disabled (run 'moyu update auto enable' anytime)"
    ;;
esac

# 5. Optional Antigravity plugin linking & API key wizard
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

if [ "$INSTALL_BIN" -eq 1 ]; then
  CLI_PATH_DISPLAY="$BIN_DIR/moyu"
else
  CLI_PATH_DISPLAY="$CLI_ENTRY"
fi

if [ "$AUTO_UPDATE_MODE" = "off" ]; then
  AUTO_UPDATE_TOGGLE_CMD="moyu update auto enable"
else
  AUTO_UPDATE_TOGGLE_CMD="moyu update auto disable"
fi

cat <<EOF

moyu installed!
  Repo:        $INSTALL_DIR
  CLI:         $CLI_PATH_DISPLAY
  Auto-update: $AUTO_UPDATE_SUMMARY
               Inspect/change: moyu update auto status | $AUTO_UPDATE_TOGGLE_CMD

Next steps:
  - Agent quick reference:  moyu help --agent
  - Client machine:         moyu connect https://<hub-host>:3847
  - Host 7x24 Hub machine:  moyu service install --tailscale
EOF

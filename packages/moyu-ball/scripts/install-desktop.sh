#!/bin/sh
set -eu

# Zero-sudo desktop companion installer & repair script for moyu.
#
# Usage:
#   curl -fsSL https://github.com/xianxianxianyu/agy-moyu/releases/download/desktop-latest/install-desktop.sh | sh
#
# Environment overrides:
#   MOYU_HOME                      Base state dir (default: $HOME/.moyu; installs into $MOYU_HOME/ball)
#   MOYU_DESKTOP_RELEASE_BASE      Release asset base URL (default: GitHub desktop-latest download URL)
#   MOYU_DESKTOP_NO_START          Set to 1 to install without launching the desktop app
#   MOYU_DESKTOP_FORCE_OS          Optional uname -s override (for testing)
#   MOYU_DESKTOP_FORCE_ARCH        Optional uname -m override (for testing)
#   MOYU_BALL_SIMULATE_MISSING_WEBKIT  Set to 1 to force Linux AppImage fallback (for testing)

MOYU_HOME_DIR="${MOYU_HOME:-$HOME/.moyu}"
BALL_DIR="$MOYU_HOME_DIR/ball"
RELEASE_BASE="${MOYU_DESKTOP_RELEASE_BASE:-https://github.com/xianxianxianyu/agy-moyu/releases/download/desktop-latest}"
RELEASE_BASE="${RELEASE_BASE%/}"
NO_START="${MOYU_DESKTOP_NO_START:-0}"
FORCE_OS="${MOYU_DESKTOP_FORCE_OS:-}"
FORCE_ARCH="${MOYU_DESKTOP_FORCE_ARCH:-}"
SIMULATE_MISSING_WEBKIT="${MOYU_BALL_SIMULATE_MISSING_WEBKIT:-0}"

log() {
  printf '[moyu desktop] %s\n' "$*"
}

warn() {
  printf '[moyu desktop] WARN: %s\n' "$*" >&2
}

fail() {
  printf '[moyu desktop] ERROR: %s\n' "$*" >&2
  exit 1
}

download_file() {
  _url="$1"
  _out="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$_url" -o "$_out"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$_out" "$_url"
  else
    fail "Either curl or wget is required to download moyu desktop assets."
  fi
}

compute_sha256() {
  _file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$_file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$_file" | awk '{print tolower($1)}'
  else
    fail "Neither sha256sum nor shasum is available to verify downloads."
  fi
}

expected_hash_for() {
  _sums_file="$1"
  _target_name="$2"
  awk -v target="$_target_name" '
    {
      h = $1
      f = $2
      sub(/^\*/, "", f)
      sub(/^.*\//, "", f)
      if (f == target) {
        print tolower(h)
        exit
      }
    }
  ' "$_sums_file"
}

verify_sha256() {
  _file="$1"
  _sums_file="$2"
  _asset_name="$3"
  _expected="$(expected_hash_for "$_sums_file" "$_asset_name")"
  [ -n "$_expected" ] || fail "SHA256SUMS.txt does not contain an entry for $_asset_name."
  _actual="$(compute_sha256 "$_file")"
  if [ "$_actual" != "$_expected" ]; then
    fail "SHA-256 mismatch for $_asset_name (expected $_expected, got $_actual)."
  fi
  printf '%s' "$_actual"
}

stop_running_desktop() {
  if [ -f "$MOYU_HOME_DIR/ball.pid" ]; then
    _old_pid="$(tr -d ' \t\r\n' < "$MOYU_HOME_DIR/ball.pid" || true)"
    case "$_old_pid" in
      ''|*[!0-9]*) ;;
      *)
        kill "$_old_pid" >/dev/null 2>&1 || true
        sleep 1
        kill -9 "$_old_pid" >/dev/null 2>&1 || true
        ;;
    esac
    rm -f "$MOYU_HOME_DIR/ball.pid"
  fi
  if command -v pkill >/dev/null 2>&1; then
    pkill -x moyu-desktop >/dev/null 2>&1 || pkill -f '/moyu-desktop$' >/dev/null 2>&1 || true
    pkill -f 'moyu\.app/Contents/MacOS/moyu' >/dev/null 2>&1 || true
  fi
}

OS_RAW="${FORCE_OS:-$(uname -s 2>/dev/null || printf 'unknown')}"
ARCH_RAW="${FORCE_ARCH:-$(uname -m 2>/dev/null || printf 'unknown')}"

case "$OS_RAW" in
  Linux|linux) OS_KEY="linux" ;;
  Darwin|darwin) OS_KEY="darwin" ;;
  *)
    fail "Unsupported OS '$OS_RAW'. Windows users can run \`moyu ball install\` or download moyu-windows-x64-setup.exe."
    ;;
esac

case "$ARCH_RAW" in
  x86_64|amd64) ARCH_KEY="x64" ;;
  arm64|aarch64) ARCH_KEY="arm64" ;;
  *) fail "Unsupported CPU architecture '$ARCH_RAW'." ;;
esac

if [ "$OS_KEY" = "linux" ] && [ "$ARCH_KEY" = "x64" ]; then
  PLATFORM_KEY="linux-x64"
  ARCHIVE_NAME="moyu-linux-x64.tar.gz"
elif [ "$OS_KEY" = "darwin" ] && [ "$ARCH_KEY" = "arm64" ]; then
  PLATFORM_KEY="darwin-arm64"
  ARCHIVE_NAME="moyu-macos-arm64.tar.gz"
elif [ "$OS_KEY" = "darwin" ] && [ "$ARCH_KEY" = "x64" ]; then
  PLATFORM_KEY="darwin-x64"
  ARCHIVE_NAME="moyu-macos-x64.tar.gz"
else
  fail "No prebuilt moyu desktop archive for ${OS_KEY}-${ARCH_KEY}."
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

log "Downloading $ARCHIVE_NAME and SHA256SUMS.txt ($PLATFORM_KEY)..."
download_file "$RELEASE_BASE/SHA256SUMS.txt" "$TMP_DIR/SHA256SUMS.txt"
download_file "$RELEASE_BASE/$ARCHIVE_NAME" "$TMP_DIR/$ARCHIVE_NAME"
download_file "$RELEASE_BASE/desktop-manifest.json" "$TMP_DIR/desktop-manifest.json" >/dev/null 2>&1 || true

FINAL_SHA="$(verify_sha256 "$TMP_DIR/$ARCHIVE_NAME" "$TMP_DIR/SHA256SUMS.txt" "$ARCHIVE_NAME")"

mkdir -p "$TMP_DIR/extract" "$BALL_DIR"
tar -xzf "$TMP_DIR/$ARCHIVE_NAME" -C "$TMP_DIR/extract"

stop_running_desktop

FINAL_BIN=""
if [ "$OS_KEY" = "linux" ]; then
  EXTRACTED_BIN="$TMP_DIR/extract/moyu-desktop"
  if [ ! -f "$EXTRACTED_BIN" ]; then
    EXTRACTED_BIN="$(find "$TMP_DIR/extract" -type f -name 'moyu-desktop' | head -n 1 || true)"
  fi
  [ -n "$EXTRACTED_BIN" ] && [ -f "$EXTRACTED_BIN" ] || fail "Archive $ARCHIVE_NAME missing moyu-desktop."

  NEED_APPIMAGE=0
  if [ "$SIMULATE_MISSING_WEBKIT" = "1" ]; then
    NEED_APPIMAGE=1
  elif command -v ldd >/dev/null 2>&1; then
    LDD_OUT="$(ldd "$EXTRACTED_BIN" 2>&1 || true)"
    if printf '%s\n' "$LDD_OUT" | grep -Eiq 'libwebkit2gtk[^[:space:]]*[[:space:]]*=>[[:space:]]*not found'; then
      NEED_APPIMAGE=1
    fi
  fi

  if [ "$NEED_APPIMAGE" -eq 1 ]; then
    log "libwebkit2gtk not found on host; falling back to AppImage..."
    APPIMG_NAME="moyu-linux-x64.AppImage"
    download_file "$RELEASE_BASE/$APPIMG_NAME" "$TMP_DIR/$APPIMG_NAME"
    FINAL_SHA="$(verify_sha256 "$TMP_DIR/$APPIMG_NAME" "$TMP_DIR/SHA256SUMS.txt" "$APPIMG_NAME")"
    cp "$TMP_DIR/$APPIMG_NAME" "$BALL_DIR/moyu.AppImage.new"
    chmod 0755 "$BALL_DIR/moyu.AppImage.new"
    mv -f "$BALL_DIR/moyu.AppImage.new" "$BALL_DIR/moyu.AppImage"
    rm -f "$BALL_DIR/moyu-desktop"
    FINAL_BIN="$BALL_DIR/moyu.AppImage"
  else
    cp "$EXTRACTED_BIN" "$BALL_DIR/moyu-desktop.new"
    chmod 0755 "$BALL_DIR/moyu-desktop.new"
    mv -f "$BALL_DIR/moyu-desktop.new" "$BALL_DIR/moyu-desktop"
    rm -f "$BALL_DIR/moyu.AppImage"
    FINAL_BIN="$BALL_DIR/moyu-desktop"
  fi

  APPS_DIR="$HOME/.local/share/applications"
  mkdir -p "$APPS_DIR"
  case "$FINAL_BIN" in
    *" "*) DESKTOP_EXEC="\"$FINAL_BIN\"" ;;
    *) DESKTOP_EXEC="$FINAL_BIN" ;;
  esac
  cat >"$APPS_DIR/moyu.desktop" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=moyu
Comment=moyu desktop companion
Exec=$DESKTOP_EXEC
Terminal=false
Categories=Utility;Development;
EOF
else
  EXTRACTED_APP="$TMP_DIR/extract/moyu.app"
  if [ ! -d "$EXTRACTED_APP" ]; then
    EXTRACTED_APP="$(find "$TMP_DIR/extract" -type d -name 'moyu.app' | head -n 1 || true)"
  fi
  [ -n "$EXTRACTED_APP" ] && [ -d "$EXTRACTED_APP" ] || fail "Archive $ARCHIVE_NAME missing moyu.app."

  rm -rf "$BALL_DIR/moyu.app.new"
  mv "$EXTRACTED_APP" "$BALL_DIR/moyu.app.new"
  rm -rf "$BALL_DIR/moyu.app"
  mv "$BALL_DIR/moyu.app.new" "$BALL_DIR/moyu.app"
  if command -v xattr >/dev/null 2>&1; then
    xattr -dr com.apple.quarantine "$BALL_DIR/moyu.app" >/dev/null 2>&1 || true
  fi
  if [ -f "$BALL_DIR/moyu.app/Contents/MacOS/moyu-desktop" ]; then
    FINAL_BIN="$BALL_DIR/moyu.app/Contents/MacOS/moyu-desktop"
  else
    FINAL_BIN="$BALL_DIR/moyu.app/Contents/MacOS/moyu"
  fi
fi

MANIFEST_VERSION="0.1.0"
MANIFEST_COMMIT="unknown"
if [ -f "$TMP_DIR/desktop-manifest.json" ]; then
  _parsed_ver="$(tr '{},' '\n' < "$TMP_DIR/desktop-manifest.json" | sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 || true)"
  _parsed_sha="$(tr '{},' '\n' < "$TMP_DIR/desktop-manifest.json" | sed -n 's/^[[:space:]]*"commit"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 || true)"
  if [ -n "$_parsed_ver" ]; then MANIFEST_VERSION="$_parsed_ver"; fi
  if [ -n "$_parsed_sha" ]; then MANIFEST_COMMIT="$_parsed_sha"; fi
fi
SHORT_COMMIT="$(printf '%s' "$MANIFEST_COMMIT" | cut -c1-7)"
UPDATED_AT="$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || printf 'unknown')"

cat >"$BALL_DIR/installed-build.json.tmp" <<EOF
{
  "version": "$MANIFEST_VERSION",
  "commit": "$MANIFEST_COMMIT",
  "shortCommit": "$SHORT_COMMIT",
  "updatedAt": "$UPDATED_AT",
  "binaryPath": "$FINAL_BIN",
  "sha256": "$FINAL_SHA"
}
EOF
mv -f "$BALL_DIR/installed-build.json.tmp" "$BALL_DIR/installed-build.json"

sync_local_cli_hub() {
  _moyu_cli="${MOYU_CLI_BIN:-}"
  if [ -n "$_moyu_cli" ] && [ -x "$_moyu_cli" ]; then
    :
  elif command -v moyu >/dev/null 2>&1; then
    _moyu_cli="$(command -v moyu)"
  elif [ -x "$HOME/.local/bin/moyu" ]; then
    _moyu_cli="$HOME/.local/bin/moyu"
  elif [ -x "/usr/local/bin/moyu" ]; then
    _moyu_cli="/usr/local/bin/moyu"
  else
    _moyu_cli=""
  fi

  if [ -n "$_moyu_cli" ]; then
    log "Syncing local moyu CLI & Hub via $_moyu_cli update --no-ball..."
    if ! MOYU_HOME="$MOYU_HOME_DIR" "$_moyu_cli" update --no-ball >/dev/null 2>&1; then
      warn "Local moyu CLI/Hub sync skipped or failed; continuing desktop launch."
    fi
  fi
}

if [ "$NO_START" != "1" ]; then
  sync_local_cli_hub
  mkdir -p "$MOYU_HOME_DIR/logs"
  if [ "$OS_KEY" = "linux" ]; then
    if [ -n "${DISPLAY:-}" ] && [ -z "${MOYU_FORCE_WAYLAND:-}" ]; then
      GDK_BACKEND=x11 MOYU_HOME="$MOYU_HOME_DIR" nohup "$FINAL_BIN" >"$MOYU_HOME_DIR/logs/ball.log" 2>&1 &
    else
      MOYU_HOME="$MOYU_HOME_DIR" nohup "$FINAL_BIN" >"$MOYU_HOME_DIR/logs/ball.log" 2>&1 &
    fi
  elif [ -d "$BALL_DIR/moyu.app" ] && command -v open >/dev/null 2>&1; then
    MOYU_HOME="$MOYU_HOME_DIR" open "$BALL_DIR/moyu.app" >/dev/null 2>&1 || MOYU_HOME="$MOYU_HOME_DIR" nohup "$FINAL_BIN" >"$MOYU_HOME_DIR/logs/ball.log" 2>&1 &
  else
    MOYU_HOME="$MOYU_HOME_DIR" nohup "$FINAL_BIN" >"$MOYU_HOME_DIR/logs/ball.log" 2>&1 &
  fi
elif [ "${MOYU_DESKTOP_FORCE_HUB_SYNC:-0}" = "1" ]; then
  sync_local_cli_hub
fi

log "Installed moyu v${MANIFEST_VERSION} (${SHORT_COMMIT}) -> $FINAL_BIN"

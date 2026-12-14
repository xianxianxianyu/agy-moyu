# Moyu Ball (Tauri v2 Desktop Companion)

Cross-platform floating-ball companion (`macOS`, `Windows`, `Linux`) for **agy-moyu**.

## Interaction Model
- **Zero-box transparent orb**: `38px` Obsidian Jewel orb centered in a `58×58` true-transparent canvas (no Dock / `Cmd+Tab` / taskbar entry; stays permanently above fullscreen Spaces on macOS via `LSUIElement`, `ActivationPolicy::Accessory`, `NSWindow` level `1000`, `CanJoinAllSpaces | Stationary | IgnoresCycle | FullScreenAuxiliary`, and `WKWebView` `_setDrawsBackground: NO`).
- **2-Stage Progressive Cascade** (single-click orb or `Alt+P` / `⌥P`):
  - **Stage 1**: opens only the compact Playbook Sidebar (`248×420` visual card inside `272×444` shadow-bleed canvas) directly below/above the orb.
  - **Stage 2**: clicking a Playbook unfurls its Flowchart Detail Panel (`528×468` card, `808×492` total canvas) to the left or right depending on screen half. Clicking any flowchart node copies a concise paste-ready Prompt, pulses the orb emerald `✓`, and auto-hides while restoring focus to your previous app.
- **Double-click orb** / **Right-click → 打开主界面**: opens full `moyu ui` (`<hubUrl>/`) inside a native desktop window (closing hides back to the orb).
- **Drag orb**: moves smoothly across screen and snaps magnetically to the nearest left/right `work_area` edge (`10px` visual margin).
- **Tray & Context Menu**: `打开主界面`, `快速复制 Playbook`, `设置`, `显示/隐藏悬浮球`, `退出`.

## Hub URL & Shortcut Resolution
1. `MOYU_BALL_HUB_URL` environment variable
2. `~/.moyu/config.json` -> `ball.hubUrl`
3. `MOYU_REMOTE` environment variable
4. `~/.moyu/config.json` -> `remote` (configured via `moyu connect <hub-url>`)
5. Default: `http://127.0.0.1:3847`

Global shortcut defaults to `Alt+P` (override via `MOYU_BALL_SHORTCUT` or `ball.shortcut` in `~/.moyu/config.json`).

## Local Build Prerequisites

### macOS
- Xcode Command Line Tools (`xcode-select --install`)
- Rust (`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`)
- Node.js >= 20

### Windows
- Microsoft C++ Build Tools + WebView2 Runtime
- Rust (`rustup-init.exe`)
- Node.js >= 20

### Linux (Ubuntu / Debian)
```sh
sudo apt-get update && sudo apt-get install -y \
  libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libssl-dev build-essential
```

## Build & Stage via `moyu` CLI
```sh
cd packages/moyu-ball && npm install
moyu ball build
moyu ball start
```

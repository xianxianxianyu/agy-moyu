# moyu 桌面伴侣（Tauri v2）

`moyu` 是 `agy-moyu` 的跨平台原生桌面客户端（支持 macOS、Windows 与 Linux），用于在任意全屏或桌面应用前方快速呼出 Playbook 流程图、一键复制步骤 Prompt，并在独立窗口中打开完整 `moyu ui` 控制台。

> 命名与 `PATH` 隔离说明：面向用户的桌面应用名称统一为 **`moyu`**（macOS 包名为 `moyu.app`，Linux 桌面入口名称为 `moyu`）；底层可执行文件名固定为 **`moyu-desktop`**（Windows 为 `moyu-desktop.exe`），避免在系统 `PATH` 上与同名的 `moyu` CLI 命令冲突。

## 交互与跨平台原生窗口架构

### 无框透明悬浮球

- **纯透明画布**：`38px` 墨玉悬浮球位于 `58×58`（四周 `10px` 边距）无边框透明画布中，拖拽后以 `44px` 阈值自动磁吸到当前工作区左/右边缘。
- **macOS 原生层级**：通过 `Info.plist` 的 `LSUIElement` 与 `ActivationPolicy::Accessory` 隐藏 Dock 和 `Cmd+Tab` 图标；悬浮球与快选面板分别设置 `NSWindow` 层级为 `1000` 和 `1001`，配合 `CanJoinAllSpaces | Stationary | IgnoresCycle | FullScreenAuxiliary` 驻留全屏桌面之上，并对 `WKWebView` 执行 `_setDrawsBackground: NO` 与去阴影处理实现真正透明。
- **Linux X11/XWayland 适配**：当检测到 `DISPLAY` 时默认设置 `GDK_BACKEND=x11`（可设 `MOYU_FORCE_WAYLAND=1` 覆盖）；使用原生 GTK3 `WindowTypeHint::Dock`（悬浮球）与 `WindowTypeHint::Utility`（快选面板），开启 `keep_above`、`stick`、`skip_taskbar_hint` 与 `skip_pager_hint`，右键菜单使用 GTK 原生 `popup_at_rect`。仓库内的 `packages/moyu-ball/scripts/verify-linux-x11-wm.sh` 在 CI 中通过 `xvfb` 与 `openbox` 验证 EWMH 置顶与堆栈顺序。
- **Windows**：使用无边框透明 Tauri v2 窗口并启用 `skipTaskbar` 与 `alwaysOnTop`。

### 两段式渐进面板与流程图操作

1. **Stage 1（侧栏速览）**：单击悬浮球、左键托盘图标或按下全局快捷键 `⌥P` / `Alt+P`，在悬浮球上方或下方展开 `248×420` Playbook 侧栏（外包 `272×444` 阴影画布），位置按屏幕工作区自动避让裁切。
2. **Stage 2（流程图展开、移动与缩放）**：在侧栏点击任意 Playbook 后，向屏幕内侧展开详情面板（默认总画布 `880×564`，由 `248px` 侧栏 + `8px` 间距 + `600×540` 详情区及四周 `12px` 阴影边距组成）。
   - **移动窗口**：拖拽侧栏或详情页顶栏可整窗拖动。
   - **自由缩放**：拖拽外边框或底角可调整 Stage 2 尺寸（范围 `680×440` 到 `1440×960`），缩放过程保持侧栏固定不动，并将新尺寸持久保存到 `~/.moyu/config.json` 的 `ui.quickStage2Size`。
3. **点击节点即复制**：流程图支持默认 `14px` 自适应排版（`12px` 到 `22px`）、`>5px` 拖拽平移防误触、光标中心缩放及右下角悬浮 HUD（`A- / 14px / A+`、`− / % / +`、`1:1`、`全览`）。点击任意步骤节点直接复制对应 Prompt，悬浮球闪烁绿色 `✓`，随后自动收起面板并将焦点归还到切换前的应用。
4. **独立主窗口与菜单**：双击悬浮球或在托盘/右键菜单点击「打开主界面」，在 `1280×840` 原生窗口中加载完整 `moyu ui`（关闭窗口仅隐藏，保留悬浮球常驻）。完整菜单项包括：`打开主界面`、`快速复制 Playbook`、`设置`、`检查更新`、`显示/隐藏悬浮球`（Linux 悬浮球右键菜单为 `隐藏悬浮球`）与 `退出`。

## 零权限安装与 `desktop-latest` 自动更新

GitHub Actions 工作流 [`.github/workflows/release-ball.yml`](../../.github/workflows/release-ball.yml) 为 macOS（`arm64` / `x64`）、Linux（`x64`）与 Windows（`x64`）构建产物，并发布到滚动标签 [`desktop-latest`](https://github.com/xianxianxianyu/agy-moyu/releases/tag/desktop-latest)，同时生成 `desktop-manifest.json`、`SHA256SUMS.txt` 与 `install-desktop.sh`。

### 安装方式

- **macOS / Linux 一键零权限安装或修复**（无需 `sudo`，安装到 `~/.moyu/ball/`）：
  ```sh
  curl -fsSL https://github.com/xianxianxianyu/agy-moyu/releases/download/desktop-latest/install-desktop.sh | sh
  ```
  脚本会下载对应平台压缩包与 `SHA256SUMS.txt`，校验 `SHA-256` 后解包到 `~/.moyu/ball/`（macOS 自动移除 quarantine 扩展属性；Linux 用 `ldd` 检查宿主 `libwebkit2gtk`，缺失时自动下载 `moyu-linux-x64.AppImage` 兜底并生成 `~/.local/share/applications/moyu.desktop`），记录 `installed-build.json` 后立即启动。
- **Windows**：从 [`desktop-latest` Release](https://github.com/xianxianxianyu/agy-moyu/releases/tag/desktop-latest) 下载 `moyu-windows-x64-setup.exe` 安装，或在终端运行 `moyu ball install`。
- **CLI 安装或更新（全平台）**：
  ```sh
  moyu ball install
  moyu ball update
  ```

### 自动更新链路

| 触发途径 | 机制说明 |
| :--- | :--- |
| **桌面端后台自更新器**（默认开启） | `src-tauri/src/updater.rs` 在启动 `20` 秒后及每 `30` 分钟检查更新（优先请求已连接 Hub 的 `/api/ball/release-manifest`，不可达时回退到 GitHub `desktop-latest/desktop-manifest.json`），校验 `SHA-256` 后无 `sudo` 原子替换 `~/.moyu/ball/`；若用户正打开 `quick` 或 `main` 窗口则等待关闭后再热重启。Linux 系统包 `/usr/bin/moyu-desktop` 启动时若检测到 `~/.moyu/ball/moyu-desktop` 提交更新，会自动 `exec()` 切换到用户态新版二进制。 |
| **右键 / 托盘手动检查** | 点击菜单「检查更新」立即触发一次校验与热更新。 |
| **Web 控制台设置页** | 打开 `#/settings` 的「moyu 桌面悬浮球」卡片，可开关「自动更新桌面端」或点击「检查并更新」（不存在时自动安装）。 |
| **CLI 与定时更新同步** | 运行 `moyu update` 或 `moyu update auto` 定时任务在更新仓库后，若检测到本地已安装桌面端，会自动检查并同步 `desktop-latest`。 |

通过 CLI 随时控制桌面自动更新开关：

```sh
moyu ball auto-update on
moyu ball auto-update off
```

## `moyu ball` CLI 命令与配置解析

```sh
moyu ball status [--url <hubUrl>] [--service-dir <dir>] [--json]
moyu ball start [--url <hubUrl>] [--shortcut <key>] [--json]
moyu ball stop [--json]
moyu ball enable [--url <hubUrl>] [--shortcut <key>] [--service-dir <dir>] [--dry-run] [--json]
moyu ball disable [--service-dir <dir>] [--dry-run] [--json]
moyu ball install [--force] [--no-start] [--json]
moyu ball update [--check] [--force] [--no-restart] [--json]
moyu ball auto-update <on|off> [--json]
moyu ball build [--dry-run] [--json]
```

### Hub 地址与快捷键优先级

连接目标 Hub URL 按以下顺序解析：

1. `--url` 命令行参数
2. `MOYU_BALL_HUB_URL` 环境变量
3. `~/.moyu/config.json` 中的 `ball.hubUrl`
4. `MOYU_REMOTE` 环境变量
5. `~/.moyu/config.json` 中的 `remote`（由 `moyu connect <hub-url>` 写入）
6. 默认值 `http://127.0.0.1:3847`

全局快捷键默认为 `Alt+P`（macOS 上显示为 `⌥P`），可通过 `--shortcut`、`MOYU_BALL_SHORTCUT` 或 `~/.moyu/config.json` 中的 `ball.shortcut` 覆盖。环境变量 `MOYU_DESKTOP_MANIFEST_URL` 可用于替换清单地址，`MOYU_BALL_AUTO_UPDATE=0|1` 可覆盖自动更新开关。

## 本地源码构建

### 构建前置依赖

- **macOS**：Xcode Command Line Tools（`xcode-select --install`）、Rust（`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`）、`Node.js >= 20`
- **Windows**：Microsoft C++ Build Tools、WebView2 Runtime、Rust（`rustup-init.exe`）、`Node.js >= 20`
- **Linux（Ubuntu / Debian）**：
  ```sh
  sudo apt-get update && sudo apt-get install -y \
    libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libssl-dev build-essential
  ```

### 编译与本地验证

```sh
cd packages/moyu-ball && npm install
moyu ball build
moyu ball start
```

在 Linux X11 环境下验证悬浮球堆栈与面板定位：

```sh
bash packages/moyu-ball/scripts/verify-linux-x11-wm.sh
```
